// uPlot time series bound to the LiveStore (live) or the history loader (5m/1h/24h/7d).
// Live mode scrolls continuously: the x scale moves to [now - window, now] in the animation frame after the scroll
// has moved half a pixel or new data arrived (sleeping in between), and stops entirely while offscreen or while
// the tab is hidden. Data is copied from the ring buffers once per sample, never through React state.
import { Table2, Undo2 } from 'lucide-react';
import { Tooltip } from '../design/components/Tooltip';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { Button, IconButton } from '../design/components/Button';
import { HistoryUnavailable } from './HistoryUnavailable';
import { NoDataInRange } from './NoDataInRange';
import { RefreshFailed } from './RefreshFailed';
import { Skeleton } from '../design/components/Skeleton';
import { Unsupported } from '../design/components/Unsupported';
import { useNow } from '../design/useNow';
import { notReported, type NotReported } from '../lib/capabilities';
import { formatAgo } from '../lib/format';
import { dataOf, useLoadable } from '../lib/loadable';
import type { TimeRange } from '../lib/prefs';
import { serverNow, useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { joinHistoryRefresh, historyCache, RANGE_SECONDS } from '../store/history';
import { liveStore, type LiveStore } from '../store/live';
import { usePrefs } from '../store/prefs';
import { ChartDataTable } from './ChartDataTable';
import { insertGaps } from './gaps';
import { stackedSeries } from './stack';
import { axisLabels, crispOffset, gpuColor, readChartTheme, seriesDash, seriesDashVariant, seriesNeedsMarkers, summarize, useThemeVersion, withAlpha } from './theme';
import { prefersReducedMotion } from '../design/motion';
import './chart.css';

const anyValue = (columns: readonly (readonly (number | null)[])[]) => columns.some((c) => c.some((v) => v !== null && !Number.isNaN(v)));

export interface SeriesSpec {
  key: string;
  label: string;
  /** Draw in this GPU index's palette colour, the same on every chart. */
  gpu?: number;
}

export interface StackLayer extends SeriesSpec {
  /** Class that sets the layer's colour (--seg), shared with its legend swatch. */
  className: string;
  hatched?: boolean;
}

export interface Threshold {
  value: number;
  label: string;
  tone: 'warn' | 'crit';
}

interface BaseProps {
  node: string;
  /** Accessible name and data-table caption: "GPU temperature". */
  title: string;
  /** Value -> text with unit ("72 °C"). Used for axis, legend, summary and table. */
  format: (n: number) => string;
  /** Defaults to the global time-range preference. */
  range?: TimeRange;
  liveWindowS?: number;
  height?: number;
  /** Always include these in the y range (e.g. 0 and 100 for percentages). */
  yMin?: number;
  yMax?: number;
  /** Y-axis steps, e.g. BYTE_INCRS (from ./theme) for byte values. */
  yIncrs?: readonly number[];
  thresholds?: readonly Threshold[];
  /** Charts with the same group share one y ceiling (the highest visible value among them), so small multiples
   *  compare by eye: equal heights mean equal values. */
  yGroup?: string;
  /** Force the unsupported state (otherwise derived from NodeInfo.unsupported). */
  unsupported?: NotReported | null;
  /** 'hover': in Live mode the legend shows values only under the cursor, for panels whose stats already show the
   *  current values right above the chart (the same number twice, a frame apart, reads as two numbers). */
  legendValues?: 'always' | 'hover';
  store?: LiveStore;
}

type Props = BaseProps &
  (
    | { stack?: false; series: readonly SeriesSpec[] }
    | {
        /** Layers sum bottom-up, each filled down to the one below it (bottom layer first). The legend, data table and
         *  summary keep each layer's own value. */
        stack: true;
        series: readonly StackLayer[];
      }
  );

type Plotted = 'points' | 'empty';

export const LIVE_WINDOW_S = 180;
const SYNC_KEY = 'spark';

const RANGE_LABEL: Record<TimeRange, string> = {
  live: 'live',
  '5m': 'last 5 minutes',
  '1h': 'last hour',
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
};

const fmtLegendTime = uPlot.fmtDate('{HH}:{mm}');
const fmtLegendDay = uPlot.fmtDate('{D} {MMM} {HH}:{mm}');
/** "16:20", or "3 Oct 16:20" for a moment that is not today. */
function legendTime(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toDateString() === new Date().toDateString() ? fmtLegendTime(d) : fmtLegendDay(d);
}

/** Per y group: each chart's highest visible value and redraw notifier (keyed by a token per plot). */
const yGroups = new Map<string, Map<object, number>>();
const yGroupPeers = new Map<string, Map<object, () => void>>();
const yGroupTops = new Map<string, number>();

function computeGroupTop(g: Map<object, number> | undefined): number | undefined {
  if (!g || g.size === 0) return undefined;
  let top = -Infinity;
  for (const v of g.values()) {
    if (Number.isFinite(v)) top = Math.max(top, v);
  }
  return Number.isFinite(top) ? top : undefined;
}

function notifyYGroupPeers(group: string, exclude?: object) {
  const peers = yGroupPeers.get(group);
  if (!peers || peers.size === 0) return;
  queueMicrotask(() => {
    for (const [peer, notify] of peers) {
      if (peer !== exclude) notify();
    }
  });
}

function registerYGroupPeer(group: string, token: object, notify: () => void): () => void {
  let peers = yGroupPeers.get(group);
  if (!peers) yGroupPeers.set(group, (peers = new Map<object, () => void>()));
  peers.set(token, notify);
  return () => {
    const g = yGroups.get(group);
    g?.delete(token);
    const p = yGroupPeers.get(group);
    p?.delete(token);
    if (p && p.size === 0) {
      yGroupPeers.delete(group);
      yGroups.delete(group);
      yGroupTops.delete(group);
      return;
    }
    const prevTop = yGroupTops.get(group);
    const nextTop = computeGroupTop(g);
    if (nextTop !== prevTop) {
      if (nextTop === undefined) yGroupTops.delete(group);
      else yGroupTops.set(group, nextTop);
      notifyYGroupPeers(group, token);
    }
  };
}

/** Record `self`'s visible maximum in `group`, notify sibling charts if the ceiling changed (grew or shrank), and return the group's max. */
export function sharedYMax(group: string | undefined, self: object, dmax: number): number {
  if (!group) return dmax;
  let g = yGroups.get(group);
  if (!g) yGroups.set(group, (g = new Map<object, number>()));
  if (Number.isFinite(dmax)) g.set(self, dmax);
  else g.delete(self);
  const nextTop = computeGroupTop(g);
  const top = nextTop ?? dmax;
  const prevTop = yGroupTops.get(group);
  if (nextTop !== undefined && prevTop !== undefined && nextTop !== prevTop) {
    yGroupTops.set(group, nextTop);
    const peers = yGroupPeers.get(group);
    if (peers && peers.size > 1) notifyYGroupPeers(group, self);
  } else if (nextTop !== undefined) {
    yGroupTops.set(group, nextTop);
  } else {
    yGroupTops.delete(group);
  }
  return top;
}

/** Time-axis steps per range: the format and density follow the range, never the chart's width, so neighbouring
 *  charts of one screen tick alike (Live/5m every minute or more, as HH:MM; 7 d by day). */
export const TIME_INCRS: Record<TimeRange, number[]> = {
  live: [60, 120, 300, 600, 900, 1800],
  '5m': [60, 120, 300, 600, 900, 1800],
  '1h': [300, 600, 900, 1800, 3600],
  '24h': [3600, 7200, 10800, 21600, 43200, 86400],
  '7d': [86400, 172800, 345600, 604800],
};

const fmtHm = uPlot.fmtDate('{HH}:{mm}');
const fmtDay = uPlot.fmtDate('{D} {MMM}');

/** uPlot x-axis options for a range: its steps, its one label format, and no label so close to the plot's left edge
 *  that it would run into the y-axis labels. `k` scales the spacing with the user's font size. */
export function timeAxis(range: TimeRange, k: number): Pick<uPlot.Axis, 'incrs' | 'values' | 'space'> {
  const fmt = range === '7d' ? fmtDay : fmtHm;
  const edge = Math.round(22 * k);
  return {
    incrs: TIME_INCRS[range],
    space: Math.round(72 * k),
    values: (u, splits) => splits.map((v) => (u.valToPos(v, 'x') < edge ? '' : fmt(new Date(v * 1000)))),
  };
}

export function TimeSeriesChart({
  node,
  title,
  series,
  stack,
  format,
  range: rangeProp,
  liveWindowS = LIVE_WINDOW_S,
  height = 200,
  yMin,
  yMax,
  yIncrs,
  thresholds,
  yGroup,
  unsupported: unsupportedProp,
  legendValues = 'always',
  store = liveStore,
}: Props) {
  const prefRange = usePrefs((s) => s.timeRange);
  const range = rangeProp ?? prefRange;
  const live = range === 'live';
  const info = useCluster((s) => s.nodes[node]?.info);
  const nodeStatus = useCluster((s) => s.nodes[node]?.status);
  const connStatus = useConnection((s) => s.status);
  const themeVersion = useThemeVersion();

  const plotRef = useRef<HTMLDivElement>(null);
  const legendRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const legendTimeRef = useRef<HTMLSpanElement>(null);
  const liveRef = useRef(live);
  const nodeStale = nodeStatus === 'stale' || nodeStatus === 'offline' || nodeStatus === 'error';
  /** The node stopped reporting (or the browser lost the console): its latest point is not "now". */
  const notNow = nodeStale || connStatus !== 'live';
  const isStale = nodeStale && live;
  const staleRef = useRef(notNow);
  const isStaleRef = useRef(isStale);
  /** The "Last updated N s ago" badge is showing: it already dates the idle legend, so the time is left out. */
  const badgeRef = useRef(isStale);
  const hoverOnlyRef = useRef(legendValues === 'hover');
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const reducedMotionRef = useRef(reducedMotion);
  const uRef = useRef<uPlot | null>(null);
  const dataRef = useRef<uPlot.AlignedData>([[]]);
  const alignedScratchRef = useRef<(number[] | (number | null)[])[]>([[]]);
  const stackedScratchRef = useRef<(number | null)[][]>([]);
  const plottedScratchRef = useRef<(uPlot.TypedArray | (number | null)[])[]>([[]]);
  const applyStaleRef = useRef<(stale: boolean) => void>(() => undefined);
  const formatRef = useRef(format);
  const pausedRef = useRef(false);
  const [paused, setPaused] = useState(false);
  /** The data identity dataRef holds, so a rebuilt plot (theme, size) keeps its history if the refetch fails. */
  const dataIdRef = useRef('');
  const [summary, setSummary] = useState(title);
  const [showTable, setShowTable] = useState(false);
  const [tableData, setTableData] = useState<{ ts: number[]; values: (number | null)[][] } | null>(null);
  const tableId = useId();
  /** Set by the plot/data effects: return to live / the full range. */
  const resetRef = useRef<() => void>(() => undefined);
  /** Set by the live data effect so ResizeObserver can wake a loop paused at width 0. */
  const wakeRef = useRef<() => void>(() => undefined);
  const programmaticRef = useRef(false);

  const [reloadKey, setReloadKey] = useState(0);
  // Keyed by content, not identity: callers pass fresh literals on every render, and a new array identity would
  // otherwise destroy and rebuild the plot on every sample.
  const keysId = JSON.stringify(series.map((s) => s.key));
  const keys = useMemo(() => JSON.parse(keysId) as string[], [keysId]);
  const dataId = `${node}|${keysId}|${range}|${reloadKey}`;
  const [load, updateLoad] = useLoadable<Plotted>(dataId);
  const labelsId = JSON.stringify(series.map((s) => s.label));
  const labels = useMemo(() => JSON.parse(labelsId) as string[], [labelsId]);
  const seriesGpuId = JSON.stringify(series.map((s) => s.gpu ?? null));
  const seriesGpu = useMemo(() => JSON.parse(seriesGpuId) as (number | null)[], [seriesGpuId]);
  const yIncrsId = JSON.stringify(yIncrs ?? null);
  const yIncrsStable = useMemo(() => JSON.parse(yIncrsId) as number[] | null, [yIncrsId]);
  const thresholdsId = JSON.stringify(thresholds ?? []);
  const layersId = stack ? JSON.stringify(series) : '';
  const seriesGapsAll = useMemo(() => series.map((s) => notReported(info, s.key)), [info, series]);
  const unsupported =
    unsupportedProp ?? (keys.length && seriesGapsAll.every(Boolean) ? (seriesGapsAll[0] ?? null) : null);
  const isUnsupported = unsupported !== null;
  const seriesGaps = isUnsupported ? [] : seriesGapsAll;

  useEffect(() => {
    formatRef.current = format;
  }, [format]);
  useEffect(() => {
    liveRef.current = live;
    hoverOnlyRef.current = legendValues === 'hover';
  }, [live, legendValues]);

  /** Legend values: at the cursor, or the latest point when the cursor is idle. */
  const paintLegend = useCallback((idx: number | null | undefined) => {
    const d = dataRef.current;
    const xs = d[0];
    const i = idx ?? (xs.length ? xs.length - 1 : null);
    const blank = liveRef.current && idx == null && hoverOnlyRef.current;
    legendRefs.current.forEach((el, k) => {
      if (!el) return;
      const v = i === null ? null : d[k + 1]?.[i];
      el.textContent = blank ? '' : v == null || Number.isNaN(v) ? '—' : formatRef.current(v);
    });
    // Always say which moment the values are: "now" when live and idle, else the time under the cursor (or of the
    // last bucket), so a latest sample is never read as an average shown nearby and the last bucket of a 24 h chart is
    // never mistaken for the live value.
    const t = legendTimeRef.current;
    const ts = i === null ? undefined : xs[i];
    if (t) t.textContent = blank || ts === undefined || (idx == null && badgeRef.current) ? '' : liveRef.current && idx == null && !staleRef.current ? 'now' : `at ${legendTime(ts)}`;
  }, []);

  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const mql = matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => {
      const next = mql.matches;
      reducedMotionRef.current = next;
      setReducedMotion(next);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => { mql.removeEventListener('change', onChange); };
    }
    return undefined;
  }, []);

  useEffect(() => {
    staleRef.current = notNow;
    badgeRef.current = isStale;
    isStaleRef.current = isStale;
    applyStaleRef.current(isStale);
    paintLegend(null);
    wakeRef.current();
  }, [notNow, isStale, paintLegend]);

  const updateSummary = useCallback(() => {
    const d = dataRef.current;
    const parts = labels.map((label, k) => {
      const s = summarize((d[k + 1] ?? []) as ArrayLike<number | null>);
      const f = formatRef.current;
      return s.latest === null ? `${label}: no data` : `${label} latest ${f(s.latest)}, min ${f(s.min ?? 0)}, max ${f(s.max ?? 0)}`;
    });
    setSummary(`${title}, ${live ? `last ${Math.round(liveWindowS / 60)} minutes` : RANGE_LABEL[range]}. ${parts.join('; ')}.`);
  }, [labels, title, live, liveWindowS, range]);
  const updateSummaryRef = useRef(updateSummary);
  useEffect(() => {
    updateSummaryRef.current = updateSummary;
  }, [updateSummary]);

  const snapshotTable = useCallback(() => {
    const u = uRef.current;
    const d = dataRef.current;
    const xs = Array.from(d[0]);
    const min = u?.scales.x?.min ?? -Infinity;
    const max = u?.scales.x?.max ?? Infinity;
    const idx = xs.map((t, i) => (t >= min && t <= max ? i : -1)).filter((i) => i >= 0);
    setTableData({
      ts: idx.map((i) => xs[i] ?? 0),
      values: keys.map((_, k) => idx.map((i) => {
        const v = d[k + 1]?.[i];
        return v == null || Number.isNaN(v) ? null : v;
      })),
    });
  }, [keys]);
  const snapshotTableRef = useRef(snapshotTable);
  useEffect(() => {
    snapshotTableRef.current = snapshotTable;
  }, [snapshotTable]);

  const showTableRef = useRef(showTable);
  useEffect(() => {
    showTableRef.current = showTable;
  }, [showTable]);

  const plotted = useCallback((): uPlot.AlignedData => {
    const d = dataRef.current;
    if (!layersId) return d;
    const numLayers = d.length - 1;
    const scratch = stackedScratchRef.current;
    scratch.length = numLayers;
    const out = plottedScratchRef.current;
    out.length = d.length;
    out[0] = d[0];
    for (let k = 0; k < numLayers; k++) {
      const layer = d[k + 1] as ArrayLike<number | null | undefined>;
      const len = layer.length;
      let dst = scratch[k];
      if (!dst) {
        dst = new Array<number | null>(len);
        scratch[k] = dst;
      } else {
        dst.length = len;
      }
      const below = k > 0 ? scratch[k - 1] : undefined;
      for (let i = 0; i < len; i++) {
        const v = layer[i];
        const b = below ? (below[i] ?? null) : null;
        dst[i] = v == null ? b : (b ?? 0) + v;
      }
      out[k + 1] = dst;
    }
    return out as uPlot.AlignedData;
  }, [layersId]);

  // Effect 1: Create / destroy the uPlot instance (decoupled from title/summary/reloadKey/yIncrs/isStale identity).
  useEffect(() => {
    const el = plotRef.current;
    if (!el || isUnsupported) return;
    const theme = readChartTheme();
    const lineColor = (i: number, stale = isStaleRef.current) => {
      if (stale) return theme.stale;
      const gpu = seriesGpu[i];
      return (gpu == null ? theme.series[i % theme.series.length] : theme.gpuColors[gpu]) ?? theme.axis;
    };
    const k = theme.fontPx / 11; // axis room grows with the user's font size
    const thresholdList: Threshold[] = JSON.parse(thresholdsId) as Threshold[];
    const layers = layersId ? (JSON.parse(layersId) as StackLayer[]) : null;
    const stacked = layers && stackedSeries(layers, el, theme.surface);

    // Cache the primary-series gradient across redraws instead of allocating a CanvasGradient every frame.
    let cachedGrad: { ctx: CanvasRenderingContext2D; top: number; height: number; stale: boolean; grad: CanvasGradient } | null = null;

    let lastDmin = yMin ?? 0;
    let lastDmax = yMax ?? 1;
    let hasObservedY = false;
    const computeYBounds = (dmin: number, dmax: number): uPlot.Range.MinMax => {
      const lo = Math.min(dmin, yMin ?? dmin);
      const hi = Math.max(dmax, yMax ?? dmax);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [yMin ?? 0, yMax ?? 1];
      if (yMin !== undefined && yMax !== undefined && dmin >= yMin && dmax <= yMax) return [yMin, yMax];
      return uPlot.rangeNum(lo, hi === lo ? lo + 1 : hi, 0.1, true);
    };
    const yToken = {};
    const yRange: uPlot.Range.Function = (_u, dmin, dataMax) => {
      lastDmin = dmin;
      lastDmax = dataMax;
      hasObservedY = true;
      const dmax = sharedYMax(yGroup, yToken, dataMax);
      return computeYBounds(dmin, dmax);
    };

    let dragging = false;
    let dragCancelled = false;
    let lastTouchAt = 0;

    const opts: uPlot.Options = {
      width: Math.max(100, el.clientWidth),
      height,
      pxAlign: live && !reducedMotion ? 0 : 1,
      scales: { x: { time: true }, y: { range: yRange } },
      legend: { show: false },
      padding: [8, Math.round(28 * k), 0, 0], // room for the newest time label, centred on the right edge
      axes: [
        {
          stroke: theme.axis,
          font: theme.font,
          grid: { stroke: theme.grid, width: 1 },
          ticks: { show: false },
          gap: 6,
          size: Math.round(28 * k),
          ...timeAxis(range, k),
        },
        {
          stroke: theme.axis,
          font: theme.font,
          grid: { stroke: theme.grid, width: 1 },
          ticks: { show: false },
          gap: 8,
          size: Math.round(64 * k),
          space: Math.round(32 * k),
          ...(yIncrsStable ? { incrs: [...yIncrsStable] } : {}),
          values: (_u, splits) => axisLabels(splits, formatRef.current),
        },
      ],
      series: [
        {},
        ...(stacked?.series ?? labels.map((label, i): uPlot.Series => {
          const color = lineColor(i);
          const dash = seriesDash(i, labels.length, seriesGpu[i], theme.forcedColors);
          const markers = seriesNeedsMarkers(i, labels.length, seriesGpu[i]);
          return {
            label,
            stroke: color,
            width: 1.75,
            ...(dash.length ? { dash: dash.map((d) => d * uPlot.pxRatio) } : {}),
            points: markers
              ? {
                  show: true,
                  size: 5,
                  width: 1.5,
                  stroke: color,
                  fill: theme.surface,
                  filter: (u, si) => {
                    const len = u.data[si]?.length ?? 0;
                    if (!len) return null;
                    const step = Math.max(1, Math.floor(len / 8));
                    const out: number[] = [];
                    for (let idx = (si * 2) % step; idx < len; idx += step) {
                      if (u.data[si]?.[idx] != null) out.push(idx);
                    }
                    return out;
                  },
                }
              : { show: false },
            spanGaps: false,
            fill:
              i === 0 && seriesGpu[0] == null
                ? (u) => {
                    const staleNow = isStaleRef.current;
                    if (
                      cachedGrad &&
                      cachedGrad.ctx === u.ctx &&
                      cachedGrad.top === u.bbox.top &&
                      cachedGrad.height === u.bbox.height &&
                      cachedGrad.stale === staleNow
                    ) {
                      return cachedGrad.grad;
                    }
                    const fillColor = lineColor(0, staleNow);
                    const g = u.ctx.createLinearGradient(0, u.bbox.top, 0, u.bbox.top + u.bbox.height);
                    g.addColorStop(0, withAlpha(fillColor, staleNow ? 0.12 : 0.2));
                    g.addColorStop(1, withAlpha(fillColor, 0));
                    cachedGrad = { ctx: u.ctx, top: u.bbox.top, height: u.bbox.height, stale: staleNow, grad: g };
                    return g;
                  }
                : undefined,
          };
        })),
      ],
      bands: stacked?.bands,
      cursor: {
        // The crosshair is synced; drag-zoom is not (mousedown/mouseup stay local), so zoom and its reset
        // (double-click, "Back to live") always apply to the same single chart.
        sync: { key: SYNC_KEY, setSeries: false, filters: { pub: (type) => type !== 'mousedown' && type !== 'mouseup' } },
        drag: { x: true, y: false, setScale: true, dist: 6 },
        y: false,
        points: {
          ...(stacked && { show: false }),
          size: 8,
          width: 2,
          fill: (_u, si) => lineColor(si - 1, isStaleRef.current),
          stroke: () => theme.surface,
        },
        bind: {
          mousedown: (_self, _targ, fn) => (e) => {
            if (performance.now() - lastTouchAt < 500) return null;
            if (e.button === 0) {
              dragging = true;
              dragCancelled = false;
            }
            fn(e);
            return null;
          },
          mousemove: (_self, _targ, fn) => (e) => {
            if (dragCancelled) return null;
            fn(e);
            return null;
          },
          mouseup: (self, _targ, fn) => (e) => {
            if (dragCancelled) {
              dragCancelled = false;
              dragging = false;
              const drag = self.cursor.drag;
              const prevSetScale = drag?.setScale;
              const prevX = drag?.x;
              if (drag) {
                drag.setScale = false;
                drag.x = false;
              }
              fn(e);
              if (drag) {
                drag.setScale = prevSetScale;
                drag.x = prevX;
              }
              self.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
              return null;
            }
            dragging = false;
            fn(e);
            return null;
          },
          // Double-click: back to live (or to the full range), instead of uPlot's autoscale.
          dblclick: () => () => {
            resetRef.current();
            return null;
          },
        },
      },
      hooks: {
        setCursor: [(u) => { paintLegend(u.cursor.idx); }],
        // A drag selection is the only user zoom; it pauses live scrolling until "Back to live" / double-click.
        setSelect: [
          (u) => {
            if (!dragCancelled && u.select.width > 0 && !pausedRef.current) {
              pausedRef.current = true;
              setPaused(true);
            }
          },
        ],
        setScale: [
          (_u, key) => {
            if (key === 'x' && showTableRef.current && !programmaticRef.current) snapshotTableRef.current();
          },
        ],
        // Threshold lines only: their labels sit in the legend row (a reserved gutter), so the data line never
        // crosses the text and two close thresholds never collide.
        draw: [
          (u) => {
            if (!thresholdList.length) return;
            const ctx = u.ctx;
            const { left, top, width, height: h } = u.bbox;
            const dpr = uPlot.pxRatio;
            const off = crispOffset(dpr);
            ctx.save();
            for (const t of thresholdList) {
              const y = Math.round(u.valToPos(t.value, 'y', true)) + off;
              if (y < top || y > top + h) continue;
              ctx.strokeStyle = t.tone === 'crit' ? theme.crit : theme.warn;
              ctx.lineWidth = Math.max(1, Math.round(dpr));
              ctx.setLineDash([4 * dpr, 4 * dpr]);
              ctx.beginPath();
              ctx.moveTo(left, y);
              ctx.lineTo(left + width, y);
              ctx.stroke();
            }
            ctx.restore();
          },
        ],
      },
    };

    const u = new uPlot(opts, plotted(), el);
    uRef.current = u;

    // Apply live <-> stale stroke/fill styling in-place without destroying/recreating the uPlot instance.
    applyStaleRef.current = (stale: boolean) => {
      if (uRef.current !== u) return;
      if (!stacked && Array.isArray(u.series)) {
        for (let i = 0; i < labels.length; i++) {
          const s = u.series[i + 1];
          if (!s) continue;
          const c = lineColor(i, stale);
          s.stroke = () => c;
          (s as uPlot.Series & { _stroke?: string })._stroke = c;
          if (s.points && s.points.show) {
            s.points.stroke = () => c;
          }
        }
      }
      cachedGrad = null;
      if (typeof u.redraw === 'function') u.redraw(false, false);
    };

    // Reset any active drag-zoom cleanly when the plot rebuilds (e.g. range switch or theme toggle).
    if (pausedRef.current) {
      pausedRef.current = false;
      setPaused(false);
    }

    const unregYGroup = yGroup
      ? registerYGroupPeer(yGroup, yToken, () => {
          if (uRef.current !== u) return;
          const groupMax = yGroupTops.get(yGroup);
          const ownMax = hasObservedY ? lastDmax : -Infinity;
          const dmax = groupMax !== undefined ? groupMax : ownMax;
          const [lo, hi] = computeYBounds(hasObservedY ? lastDmin : (yMin ?? 0), dmax);
          if (lo != null && hi != null) u.setScale('y', { min: lo, max: hi });
        })
      : null;

    const cancelDrag = () => {
      if (!dragging) return;
      dragCancelled = true;
      dragging = false;
      u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelDrag();
    };
    const onBlur = () => { cancelDrag(); };
    const onPointerCancel = () => { cancelDrag(); };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointercancel', onPointerCancel);

    // Single-finger horizontal touch scrubbing on .u-over (touch-action: pan-y lets vertical scroll pass through).
    const over = u.over as HTMLElement | undefined;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchScrubbing = false;
    let touchDismissed = false;
    const scrubTo = (clientX: number, clientY: number) => {
      if (!over) return;
      const rect = over.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
      const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
      u.setCursor({ left: x, top: y });
    };
    const onTouchStart = (e: TouchEvent) => {
      lastTouchAt = performance.now();
      if (e.touches.length !== 1) {
        touchDismissed = true;
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchScrubbing = false;
      touchDismissed = false;
      scrubTo(t.clientX, t.clientY);
    };
    const onTouchMove = (e: TouchEvent) => {
      lastTouchAt = performance.now();
      if (touchDismissed || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = Math.abs(t.clientX - touchStartX);
      const dy = Math.abs(t.clientY - touchStartY);
      if (!touchScrubbing) {
        if (dy > dx && dy > 6) {
          touchDismissed = true;
          u.setCursor({ left: -10, top: -10 });
          return;
        }
        if (dx >= 4 && dx >= dy) touchScrubbing = true;
      }
      if (touchScrubbing || dx >= dy) scrubTo(t.clientX, t.clientY);
    };
    const onTouchCancel = () => {
      touchDismissed = true;
      touchScrubbing = false;
      u.setCursor({ left: -10, top: -10 });
    };
    if (over) {
      over.addEventListener('pointercancel', onPointerCancel);
      over.addEventListener('touchstart', onTouchStart, { passive: true });
      over.addEventListener('touchmove', onTouchMove, { passive: true });
      over.addEventListener('touchcancel', onTouchCancel);
    }

    // A cached uPlot callback must not keep the plot's former page alive through this scope.
    const ro = new ResizeObserver(() => {
      const target = plotRef.current;
      if (!target || uRef.current !== u) return;
      u.setSize({ width: Math.max(100, target.clientWidth), height });
      wakeRef.current();
    });
    ro.observe(el);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointercancel', onPointerCancel);
      if (over) {
        over.removeEventListener('pointercancel', onPointerCancel);
        over.removeEventListener('touchstart', onTouchStart);
        over.removeEventListener('touchmove', onTouchMove);
        over.removeEventListener('touchcancel', onTouchCancel);
      }
      applyStaleRef.current = () => undefined;
      unregYGroup?.();
      ro.disconnect();
      u.destroy();
      uRef.current = null;
    };
  }, [keys, labels, seriesGpu, range, live, height, yMin, yMax, yIncrsStable, yGroup, thresholdsId, layersId, themeVersion, isUnsupported, reducedMotion, plotted, paintLegend]);

  // Effect 2: Data binding, continuous live scroll, and history refresh. Rebind whenever
  // effect 1 replaces the plot (e.g. range, series, theme, or reduced motion change).
  useEffect(() => {
    const el = plotRef.current;
    const u = uRef.current;
    if (!el || !u || isUnsupported) return;

    const setLoad = (state: 'loading' | Plotted) => { updateLoad(state === 'loading' ? state : { data: state }); };
    const sameData = dataIdRef.current === dataId;
    dataIdRef.current = dataId;

    // Switching range/node/keys resets zoom so history ranges never render frozen on an old zoomed scale.
    if (!sameData && pausedRef.current) {
      pausedRef.current = false;
      setPaused(false);
    }

    const anchorNow = () => (staleRef.current ? (store.lastTs(node) ?? serverNow()) : serverNow());
    const setX = (min: number, max: number) => {
      programmaticRef.current = true;
      u.setScale('x', { min, max });
      programmaticRef.current = false;
    };
    const resetView = () => {
      const now = anchorNow();
      const span = live ? liveWindowS : RANGE_SECONDS[range];
      setX(now - span, now);
    };

    let resume: () => void = () => undefined;
    resetRef.current = () => {
      pausedRef.current = false;
      setPaused(false);
      resetView();
      if (showTableRef.current) snapshotTableRef.current();
      resume();
    };

    if (live) {
      let active = true;
      let dirty = true;
      let lastNow = 0;
      let raf = 0;
      let timer = 0;
      let visible = true;
      let lastSummary = 0;
      let state: 'loading' | Plotted = 'loading';
      const pull = () => {
        const anchor = anchorNow();
        const raw = store.window(node, keys, anchor - liveWindowS - 5);
        const w = insertGaps(raw.ts, raw.values, (store.latest(node)?.interval_ms ?? 1000) / 1000, 3);
        const aligned = alignedScratchRef.current;
        aligned.length = 1 + w.values.length;
        aligned[0] = w.ts;
        for (let i = 0; i < w.values.length; i++) aligned[i + 1] = w.values[i] ?? [];
        dataRef.current = aligned as uPlot.AlignedData;
        // Nothing buffered for an online node yet (the bootstrap or first sample is on its way) is loading, not
        // empty: "No data in this range" only when the node has data but not for these keys, or is not online.
        const online = useCluster.getState().nodes[node]?.status === 'online';
        state = anyValue(w.values) ? 'points' : store.lastTs(node) !== null || !online ? 'empty' : 'loading';
        setLoad(state);
        return state;
      };
      // The loop sleeps between redraws instead of polling every frame: wake-ups sit on a shared grid so charts
      // redraw in the same frame, and new data wakes it at once. Halts completely when offline/stale (notNow).
      const sleep = (pxPerSec: number) => {
        if (pxPerSec <= 0 || staleRef.current) return; // plot has 0 width or is frozen offline
        const baseStep = Math.max(16, 500 / pxPerSec);
        const step = reducedMotionRef.current ? Math.max(1000, baseStep) : baseStep;
        const t = performance.now();
        timer = window.setTimeout(() => {
          timer = 0;
          start();
        }, Math.ceil((t + 1) / step) * step - t);
      };
      const frame = () => {
        raf = 0;
        if (!active || !visible || document.hidden || pausedRef.current) return;
        const frozen = staleRef.current;
        const rawNow = frozen ? anchorNow() : serverNow();
        const pxPerSec = u.bbox.width / uPlot.pxRatio / liveWindowS;
        if (!frozen) sleep(pxPerSec);
        const reduced = reducedMotionRef.current;
        if (!frozen && !dirty && (reduced ? rawNow - lastNow < 1 : (rawNow - lastNow) * pxPerSec < 0.5)) return;
        if (dirty) {
          pull();
          u.setData(plotted(), false);
          if (u.cursor.idx == null) paintLegend(null);
          const t = performance.now();
          if (t - lastSummary > 5000) {
            lastSummary = t;
            updateSummaryRef.current();
          }
          if (showTableRef.current) snapshotTableRef.current();
          dirty = false;
        }
        const edge = !frozen && reduced ? Math.floor(rawNow) : rawNow;
        lastNow = rawNow;
        setX(edge - liveWindowS, edge);
      };
      const start = () => {
        if (active && !raf && !timer && visible && !document.hidden) raf = requestAnimationFrame(frame);
      };
      const wake = () => {
        if (timer) clearTimeout(timer);
        timer = 0;
        start();
      };
      resume = wake;
      wakeRef.current = wake;
      const io = new IntersectionObserver((entries) => {
        const last = entries[entries.length - 1];
        visible = last ? last.isIntersecting : true;
        if (visible) start();
      });
      io.observe(el);
      const onVis = () => {
        if (!document.hidden) start();
      };
      document.addEventListener('visibilitychange', onVis);
      const unsub = store.subscribeSample(node, () => {
        dirty = true;
        // Offscreen charts do not draw, but their overlay and summary must not keep saying "no data" once data
        // has arrived: a cheap pull settles the state, and the plot draws on intersect.
        if (!visible && state !== 'points' && pull() === 'points') updateSummaryRef.current();
        wake();
      });
      pull();
      u.setData(plotted(), false);
      resetView();
      paintLegend(null);
      updateSummaryRef.current();
      start();
      return () => {
        active = false;
        wakeRef.current = () => undefined;
        if (raf) cancelAnimationFrame(raf);
        if (timer) clearTimeout(timer);
        io.disconnect();
        document.removeEventListener('visibilitychange', onVis);
        unsub();
      };
    }

    let cancelled = false;
    const fetchOnce = () => {
      historyCache
        .load(node, keys, range, serverNow())
        .then((resp) => {
          if (cancelled) return;
          const w = insertGaps(resp.ts, keys.map((k) => resp.series[k] ?? resp.ts.map(() => null)));
          dataRef.current = [w.ts, ...w.values];
          u.setData(plotted(), false);
          if (!pausedRef.current) resetView();
          paintLegend(null);
          updateSummaryRef.current();
          if (showTableRef.current) snapshotTableRef.current();
          setLoad(anyValue(w.values) ? 'points' : 'empty');
        })
        .catch((error: unknown) => {
          if (!cancelled) updateLoad({ error });
        });
    };
    // The summary names the new range at once (no longer "last 3 minutes" while the history loads).
    if (!sameData) dataRef.current = [[]];
    updateSummaryRef.current();
    fetchOnce();
    const stop = joinHistoryRefresh(range, fetchOnce);
    return () => {
      cancelled = true;
      stop();
    };
  }, [node, keys, labels, seriesGpu, range, live, liveWindowS, height, yMin, yMax, yIncrsStable, yGroup, thresholdsId, layersId, themeVersion, store, reloadKey, dataId, isUnsupported, reducedMotion, plotted, updateLoad, paintLegend]);

  const forcedColors = readChartTheme().forcedColors;
  const swatches = stack
    ? series.map((s) => `tschart__swatch--area ${s.className}${s.hatched ? ' tschart__swatch--hatched' : ''}`)
    : series.map((s, i) => {
        const dash = seriesDash(i, series.length, s.gpu, forcedColors);
        const variant = seriesDashVariant(dash);
        const dashCls = variant ? ` tschart__swatch--dash-${variant}` : '';
        return `tschart__swatch--${i % 4}${dashCls}`;
      });
  const legend = (
    <ul className="tschart__legend" aria-label={`${title} series`}>
      {series.map((s, i) => (
        <li key={s.key} className="tschart__legend-item">
          <span
            className={`tschart__swatch ${swatches[i] ?? ''}`}
            style={isStale ? { background: 'var(--chart-stale)' } : s.gpu === undefined ? undefined : { background: gpuColor(s.gpu) }}
            aria-hidden="true"
          />
          <span className="tschart__legend-label">{s.label}</span>
          {seriesGaps[i] ? (
            <Unsupported gap={seriesGaps[i]} />
          ) : (
            <span className="tschart__legend-value num" ref={isUnsupported ? undefined : (r) => { legendRefs.current[i] = r; }}>—</span>
          )}
        </li>
      ))}
      {thresholds?.map((t) => (
        <li key={`${t.label}${t.value}`} className={`tschart__legend-item tschart__threshold tone-${t.tone}`}>
          <span className="tschart__swatch tschart__swatch--dashed" aria-hidden="true" />
          <span className="tschart__legend-label">{t.label}</span>
        </li>
      ))}
    </ul>
  );

  if (unsupported) {
    return (
      <figure className="tschart" aria-label={title}>
        <figcaption className="tschart__head">{legend}</figcaption>
        <div className="tschart__plot tschart__plot--empty" style={{ height }}>
          <Unsupported gap={unsupported} block />
        </div>
      </figure>
    );
  }

  const plottedNow = dataOf(load);
  const waiting = load.state === 'loading' || (live && plottedNow === 'empty' && (connStatus !== 'live' || nodeStatus === 'connecting' || !nodeStatus));
  const overlay = waiting ? 'loading' : plottedNow === 'empty' ? 'empty' : load.state === 'error' ? 'error' : null;

  return (
    <figure className={`tschart${isStale ? ' tschart--stale' : ''}`}>
      <figcaption className="tschart__head">
        {legend}
        <div className="tschart__actions">
          {/* Which moment the legend values are ("now", or the time under the cursor): at the row's end, so it never
              wraps the legend onto a second line. */}
          <span className="tschart__legend-time num" aria-hidden="true"><span ref={legendTimeRef} /></span>
          {isStale ? <StaleBadge node={node} store={store} /> : null}
          {load.state === 'refresh-failed' ? <RefreshFailed error={load.error} /> : null}
          {paused ? (
            <Button size="sm" variant="secondary" icon={<Undo2 />} onClick={() => { resetRef.current(); }} className="tschart__chip">
              {live ? 'Back to live' : 'Reset zoom'}
            </Button>
          ) : null}
          <Tooltip content={showTable ? 'Hide data table' : 'Show data table'} placement="bottom">
            <IconButton
              size="sm"
              aria-label={`${title}: data table`}
              aria-expanded={showTable}
              aria-controls={tableId}
              icon={<Table2 />}
              className={showTable ? 'is-pressed' : undefined}
              onClick={() => {
                if (!showTable) snapshotTable();
                setShowTable(!showTable);
              }}
            />
          </Tooltip>
        </div>
      </figcaption>
      <div className="tschart__plot-wrap" dir="ltr" style={{ height }}>
        <div ref={plotRef} className={`tschart__plot${overlay ? ' tschart__plot--hidden' : ''}`} role="img" aria-label={summary} />
        {overlay === 'loading' ? (
          <div className="tschart__overlay" aria-hidden="true">
            <Skeleton height={height - 36} radius={10} />
          </div>
        ) : overlay === 'empty' ? (
          <div className="tschart__overlay">
            <NoDataInRange node={node} offerLive={rangeProp === undefined} />
          </div>
        ) : load.state === 'error' ? (
          <div className="tschart__overlay">
            <HistoryUnavailable
              node={node}
              error={load.error}
              offerLive={rangeProp === undefined}
              onRetry={() => {
                if (!live) historyCache.invalidate(node, range);
                setReloadKey((k) => k + 1);
              }}
            />
          </div>
        ) : null}
      </div>
      {showTable && tableData ? (
        <ChartDataTable
          id={tableId}
          caption={`${title} — ${live ? 'visible window' : RANGE_LABEL[range]}`}
          ts={tableData.ts}
          series={series.map((s, k) => ({ label: s.label, values: tableData.values[k] ?? [] }))}
          format={format}
        />
      ) : null}
    </figure>
  );
}

function StaleBadge({ node, store }: { node: string; store: LiveStore }) {
  const now = useNow(1000);
  const clockOffset = useCluster((s) => s.clockOffset);
  const last = store.lastTs(node);
  return (
    <span className="tschart__stale num">
      {last ? `Last updated ${formatAgo(last, now / 1000 + clockOffset)}` : 'No recent data'}
    </span>
  );
}
