// Per-core CPU utilisation over time. Rows are grouped performance first, then efficiency, with a separator.
// Colour is the sequential --heat ramp: one hue, lightness ordered by value, legible on the panel in both themes
// (status colours are reserved for status). Redraws once per sample while visible.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { CoreInfo } from '../lib/types';
import { serverNow, useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { liveStore, type LiveStore } from '../store/live';
import { coreLayout, type CoreGroup } from '../lib/cores';
import { formatTableTime, isMultiDaySpan } from './ChartDataTable';
import { fontScale, heatLut, readChartTheme, setupCanvas, useThemeVersion, withAlpha } from './theme';
import './chart.css';

export interface HeatmapData {
  ts: readonly number[];
  /** Aligned to the ordered core rows (or keyed by `cpu.core<id>.util` when `byKey` is supplied). */
  values?: readonly (readonly (number | null)[])[];
  byKey?: Readonly<Record<string, readonly (number | null)[]>>;
  /** Width of one sample / bucket in seconds. */
  stepS: number;
}

interface Props {
  node: string;
  cores: readonly CoreInfo[];
  cpuModel?: string;
  windowS?: number;
  rowHeight?: number;
  store?: LiveStore;
  /** Optional direct data for history ranges (avoids subclassing LiveStore). */
  data?: HeatmapData;
  /** Where a point sits in its cell: 'end' for live samples (each covers the interval before it), 'center' for
   *  history buckets (stamped at their middle). */
  cellAlign?: 'end' | 'center';
  note?: ReactNode;
}

const BASE_LABEL_W = 92;
const GROUP_GAP = 10;

export interface HeatmapLabelLayout {
  labelW: number;
  stackedGroups: boolean;
  rowYs: number[];
  separatorYs: number[];
  headerYs: { name: string; y: number }[];
  height: number;
}

/**
 * Compute row Y coordinates and a label column width that never overlaps 3-digit core IDs ("128") with group
 * names ("Performance"). On narrow viewports (e.g. 390px mobile or 200% zoom), group headers stack above each
 * group's rows so the plot area stays wide.
 */
export function computeHeatmapLayout(
  rows: readonly { core: CoreInfo; group: Pick<CoreGroup, 'name'> }[],
  rowHeight: number,
  scale: number,
  canvasWidth: number,
  measureText?: (s: string) => number,
): HeatmapLabelLayout {
  const measure = measureText ?? ((s: string) => s.length * 6.5 * scale);
  let maxGroupW = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    if (!seen.has(r.group.name)) {
      seen.add(r.group.name);
      maxGroupW = Math.max(maxGroupW, measure(r.group.name));
    }
  }
  let maxIdW = 0;
  for (const r of rows) maxIdW = Math.max(maxIdW, measure(String(r.core.id)));

  const minGap = Math.round(12 * scale);
  const padEnd = Math.round(8 * scale);
  const inlineLabelW = Math.max(Math.round(BASE_LABEL_W * scale), Math.ceil(maxGroupW + minGap + maxIdW + padEnd));
  const stackedGroups = canvasWidth > 0 && inlineLabelW > canvasWidth * 0.42;
  const labelW = stackedGroups
    ? Math.max(Math.round(36 * scale), Math.ceil(maxIdW + padEnd + 4 * scale))
    : inlineLabelW;

  const rowYs = new Array<number>(rows.length);
  const separatorYs: number[] = [];
  const headerYs: { name: string; y: number }[] = [];
  let y = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const isNewGroup = i === 0 || rows[i - 1]?.group !== r.group;
    if (i > 0 && isNewGroup) {
      separatorYs.push(y + GROUP_GAP / 2);
      y += GROUP_GAP;
    }
    if (isNewGroup && stackedGroups) {
      headerYs.push({ name: r.group.name, y });
      y += rowHeight;
    }
    rowYs[i] = y;
    y += rowHeight;
  }
  return { labelW, stackedGroups, rowYs, separatorYs, headerYs, height: y };
}

export function formatWindowSpan(windowS: number): string {
  if (windowS >= 86400 && windowS % 86400 === 0) return `${windowS / 86400} d ago`;
  if (windowS >= 3600 && windowS % 3600 === 0) return `${windowS / 3600} h ago`;
  return `${Math.round(windowS / 60)} min ago`;
}

/**
 * Integer x edges [x0, x1] of each cell (flat array, two per point). Each cell starts exactly where its neighbour
 * ended: sample times jitter by a few ms, so edges rounded independently leave 1 px seams or overlaps (alpha would
 * double). A real gap in the data (more than 1.5 steps) stays a gap. Clamped to [minX, maxX].
 */
export function cellEdges(ts: ArrayLike<number>, step: number, align: 'end' | 'center', xAt: (t: number) => number, minX: number, maxX: number): number[] {
  const offset = align === 'center' ? step / 2 : 0;
  const out = new Array<number>(ts.length * 2);
  let prevT: number | null = null;
  let prevX1 = minX;
  for (let j = 0; j < ts.length; j++) {
    const t = ts[j] ?? 0;
    const x1 = Math.min(maxX, Math.round(xAt(t + offset)));
    const x0 = Math.max(minX, prevT !== null && t - prevT <= 1.5 * step ? prevX1 : Math.round(xAt(t + offset - step)));
    out[2 * j] = x0;
    out[2 * j + 1] = x1;
    prevT = t;
    prevX1 = x1;
  }
  return out;
}

interface DrawnGeometry {
  ts: readonly number[];
  values: readonly (readonly (number | null)[])[];
  edges: number[];
  labelW: number;
  plotW: number;
  rowYs: number[];
  rowHeight: number;
}

export function Heatmap({ node, cores, cpuModel, windowS = 180, rowHeight: baseRowHeight = 13, store = liveStore, data, cellAlign = 'end', note }: Props) {
  // Rows and the label column grow with the user's font size so the canvas labels stay legible and unclipped.
  const scale = fontScale();
  const rowHeight = Math.round(baseRowHeight * scale);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const width = useRef(0);
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const focusRowRef = useRef<number | null>(null);
  const hoverCellRef = useRef<{ row: number; col: number } | null>(null);
  const selectedCellRef = useRef<{ row: number; col: number } | null>(null);
  const geomRef = useRef<DrawnGeometry | null>(null);
  const [summary, setSummary] = useState('Per-core CPU utilisation');
  const [readout, setReadout] = useState('');
  const [hoverReadout, setHoverReadout] = useState('');
  const themeVersion = useThemeVersion();
  const nodeStatus = useCluster((s) => s.nodes[node]?.status);
  const connStatus = useConnection((s) => s.status);
  const notNow = nodeStatus === 'stale' || nodeStatus === 'offline' || nodeStatus === 'error' || connStatus !== 'live';

  const rows = useMemo(() => coreLayout(cores, cpuModel ?? null).groups.flatMap((group) => group.cores.map((core) => ({ core, group }))), [cores, cpuModel]);
  const keys = useMemo(() => rows.map((r) => `cpu.core${r.core.id}.util`), [rows]);

  const layout = useMemo(() => {
    const theme = readChartTheme();
    const labelFont = `500 ${Math.round((theme.fontPx * 10) / 11)}px ${theme.fontFamily}`;
    let measureFn: ((s: string) => number) | undefined;
    if (typeof document !== 'undefined') {
      const probe = document.createElement('canvas').getContext('2d');
      if (probe && typeof probe.measureText === 'function') {
        probe.font = labelFont;
        measureFn = (s: string) => {
          const m = probe.measureText(s) as TextMetrics | undefined;
          return m ? m.width : s.length * 6.5 * scale;
        };
      }
    }
    return computeHeatmapLayout(rows, rowHeight, scale, canvasWidth, measureFn);
  }, [rows, rowHeight, scale, canvasWidth]);
  const { labelW, stackedGroups, rowYs, separatorYs, headerYs, height } = layout;

  const anchorNow = useCallback(() => {
    if (data) {
      return notNow && data.ts.length ? (data.ts[data.ts.length - 1] ?? serverNow()) : serverNow();
    }
    return notNow ? (store.lastTs(node) ?? serverNow()) : serverNow();
  }, [data, notNow, store, node]);

  const readWindow = useCallback(() => {
    const now = anchorNow();
    if (data) {
      const vals = keys.map((k, i) => data.byKey?.[k] ?? data.values?.[i] ?? []);
      return { now, ts: data.ts, values: vals, step: data.stepS };
    }
    const win = store.window(node, keys, now - windowS);
    const step = (store.latest(node)?.interval_ms ?? 1000) / 1000;
    return { now, ts: win.ts, values: win.values, step };
  }, [anchorNow, data, store, node, keys, windowS]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const w = width.current;
    if (!canvas || !w) return;
    const ctx = setupCanvas(canvas, w, height);
    if (!ctx) return;
    const theme = readChartTheme();
    const { now, ts, values, step } = readWindow();
    const n = ts.length;
    const plotW = Math.max(1, w - labelW);
    const colW = plotW / Math.max(1, windowS);
    const heat = heatLut(theme.heat);
    // Hoisted out of the per-core loop: computed once per draw with one consistent `now`.
    const edges = n ? cellEdges(ts, step, cellAlign, (t) => labelW + plotW - (now - t) * colW, labelW, labelW + plotW) : [];
    geomRef.current = { ts, values, edges, labelW, plotW, rowYs, rowHeight };

    const focused = focusRowRef.current;
    const activeCell = selectedCellRef.current ?? hoverCellRef.current;

    ctx.font = `500 ${Math.round((theme.fontPx * 10) / 11)}px ${theme.fontFamily}`;
    ctx.textBaseline = 'middle';

    if (stackedGroups) {
      ctx.fillStyle = theme.axis;
      ctx.textAlign = 'left';
      for (const h of headerYs) ctx.fillText(h.name, 0, h.y + rowHeight / 2);
    }

    const trackFill = theme.forcedColors ? theme.surface : withAlpha(theme.axis, 0.08);
    const hairline = typeof window !== 'undefined' && (window.devicePixelRatio || 1) >= 2 ? 0.5 : 1;
    const padEnd = Math.round(8 * scale);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r) continue;
      const y = rowYs[i] ?? 0;
      const first = i === 0 || rows[i - 1]?.group !== r.group;
      ctx.fillStyle = theme.axis;
      if (first && !stackedGroups) {
        ctx.textAlign = 'left';
        ctx.fillText(r.group.name, 0, y + rowHeight / 2);
      }
      ctx.textAlign = 'right';
      ctx.fillText(String(r.core.id), labelW - padEnd, y + rowHeight / 2);
      // Track (no data) then cells.
      ctx.fillStyle = trackFill;
      ctx.fillRect(labelW, y + 1, plotW, rowHeight - 2);
      if (theme.forcedColors) {
        ctx.strokeStyle = theme.grid;
        ctx.lineWidth = 1;
        ctx.strokeRect(labelW + 0.5, y + 1.5, Math.max(1, plotW - 1), Math.max(1, rowHeight - 3));
      }
      const vs = values[i] ?? [];
      for (let j = 0; j < n; j++) {
        const v = vs[j];
        const x0 = edges[2 * j] ?? 0;
        const x1 = edges[2 * j + 1] ?? 0;
        if (v == null || x1 <= x0) continue;
        const pct = Math.min(100, Math.max(0, Math.round(v)));
        ctx.fillStyle = heat[pct] ?? '';
        ctx.fillRect(x0, y + 1, x1 - x0, rowHeight - 2);
        if ((pct === 0 || theme.forcedColors) && x1 - x0 >= 3) {
          ctx.strokeStyle = theme.forcedColors ? theme.axis : theme.border;
          ctx.lineWidth = theme.forcedColors ? 1 : hairline;
          ctx.strokeRect(x0 + 0.5, y + 1.5, Math.max(1, x1 - x0 - 1), Math.max(1, rowHeight - 3));
        }
      }
      if (focused === i) {
        ctx.strokeStyle = theme.text;
        ctx.lineWidth = 1;
        ctx.strokeRect(labelW + 0.5, y + 0.5, plotW - 1, rowHeight - 1);
      }
      if (activeCell && activeCell.row === i) {
        const cx0 = edges[2 * activeCell.col];
        const cx1 = edges[2 * activeCell.col + 1];
        if (cx0 !== undefined && cx1 !== undefined && cx1 > cx0) {
          ctx.strokeStyle = theme.text;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(cx0 + 0.5, y + 0.5, Math.max(2, cx1 - cx0 - 1), Math.max(2, rowHeight - 1));
        }
      }
    }
    // Group separators.
    ctx.fillStyle = theme.separator;
    for (const sepY of separatorYs) ctx.fillRect(0, sepY, w, 1);
  }, [rows, rowYs, separatorYs, headerYs, stackedGroups, rowHeight, labelW, scale, height, windowS, readWindow, cellAlign]);

  // Keep focusRowRef synced and redraw on keyboard focus changes without tearing down observers or store subscriptions.
  useEffect(() => {
    focusRowRef.current = focusRow;
    draw();
  }, [focusRow, draw]);

  const summarizeLatest = useCallback(
    (latest: (number | null)[]) => {
      const avg = (kind: CoreInfo['kind']) => {
        const v = rows.map((r, i) => (r.group.kind === kind ? latest[i] : null)).filter((x): x is number => x != null);
        return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
      };
      let hot = -1;
      latest.forEach((v, i) => { if (v != null && (hot < 0 || v > (latest[hot] ?? -1))) hot = i; });
      const perf = avg('performance');
      const eff = avg('efficiency');
      const hotRow = rows[hot];
      return [
        'Per-core CPU utilisation',
        perf !== null ? `performance cores average ${perf}%` : null,
        eff !== null ? `efficiency cores average ${eff}%` : null,
        hotRow ? `busiest core ${hotRow.core.id} at ${Math.round(latest[hot] ?? 0)}%` : 'no data yet',
      ].filter(Boolean).join(', ');
    },
    [rows],
  );

  const directSummary = useMemo(() => {
    if (!data) return null;
    const latest = keys.map((k, i) => {
      const arr = data.byKey?.[k] ?? data.values?.[i] ?? [];
      for (let j = arr.length - 1; j >= 0; j--) {
        const v = arr[j];
        if (v != null && !Number.isNaN(v)) return v;
      }
      return null;
    });
    return summarizeLatest(latest);
  }, [data, keys, summarizeLatest]);

  const describe = useCallback(() => {
    setSummary(summarizeLatest(keys.map((k) => store.latestValue(node, k))));
  }, [keys, node, store, summarizeLatest]);

  useEffect(() => {
    if (data) {
      draw();
      return;
    }
    let last = 0;
    let visible = true;
    let dirty = true;

    const paint = () => {
      dirty = false;
      draw();
      const t = performance.now();
      // The summary is the focused element's name: keep it still while focused (it updates again after blur).
      if (t - last > 5000 && document.activeElement !== wrapRef.current) {
        last = t;
        describe();
      }
    };

    const onSample = () => {
      dirty = true;
      if (visible && !document.hidden) paint();
    };

    const el = wrapRef.current;
    const io =
      el && typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1];
            visible = entry ? entry.isIntersecting : true;
            if (visible && dirty && !document.hidden) paint();
          })
        : null;
    if (el && io) io.observe(el);

    const onVis = () => {
      if (!document.hidden && visible && dirty) paint();
    };
    document.addEventListener('visibilitychange', onVis);

    paint();
    const unsub = store.subscribeSample(node, onSample);
    return () => {
      unsub();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [data, node, store, draw, describe]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      width.current = w;
      setCanvasWidth((prev) => (prev === w ? prev : w));
      draw();
    });
    ro.observe(el);
    return () => { ro.disconnect(); };
  }, [draw]);

  useEffect(() => { draw(); }, [themeVersion, notNow, draw]);

  const formatCellReadout = (row: number, col: number): string => {
    const g = geomRef.current;
    const r = rows[row];
    if (!g || !r) return '';
    const tsVal = g.ts[col];
    if (tsVal === undefined) return '';
    const v = g.values[row]?.[col];
    const timeStr = formatTableTime(tsVal, isMultiDaySpan(g.ts));
    const valStr = v == null || Number.isNaN(v) ? 'no data' : `${Math.round(v)}%`;
    return `Core ${r.core.id} · ${r.group.name} · ${timeStr} · ${valStr}`;
  };

  const hitTestCell = (clientX: number, clientY: number): { row: number; col: number } | null => {
    const canvas = canvasRef.current;
    const g = geomRef.current;
    if (!canvas || !g || !g.ts.length) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < g.labelW || x > g.labelW + g.plotW) return null;
    let row = -1;
    for (let i = 0; i < g.rowYs.length; i++) {
      const ry = g.rowYs[i] ?? 0;
      if (y >= ry && y < ry + g.rowHeight) {
        row = i;
        break;
      }
    }
    if (row < 0) return null;
    for (let j = 0; j < g.ts.length; j++) {
      const x0 = g.edges[2 * j] ?? 0;
      const x1 = g.edges[2 * j + 1] ?? 0;
      if (x1 > x0 && x >= x0 && x <= x1) return { row, col: j };
    }
    return null;
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    const hit = hitTestCell(e.clientX, e.clientY);
    const prev = hoverCellRef.current;
    if (prev?.row === hit?.row && prev?.col === hit?.col) return;
    hoverCellRef.current = hit;
    setHoverReadout(hit ? formatCellReadout(hit.row, hit.col) : '');
    draw();
  };

  const onPointerLeave = () => {
    if (!hoverCellRef.current) return;
    hoverCellRef.current = null;
    setHoverReadout('');
    draw();
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const hit = hitTestCell(e.clientX, e.clientY);
    if (!hit) {
      if (selectedCellRef.current) {
        selectedCellRef.current = null;
        setReadout('');
        draw();
      }
      return;
    }
    const prev = selectedCellRef.current;
    if (prev && prev.row === hit.row && prev.col === hit.col) {
      selectedCellRef.current = null;
      setFocusRow(null);
      setReadout('');
    } else {
      selectedCellRef.current = hit;
      setFocusRow(hit.row);
      setReadout(formatCellReadout(hit.row, hit.col));
    }
    draw();
  };

  // Computed only on arrow keys or tap/click, so the polite live region speaks in response to the user, never on its own.
  const readoutFor = (i: number) => {
    const r = rows[i];
    const key = keys[i];
    if (!r || !key) return '';
    const anchor = anchorNow();
    const rawVals = data
      ? (data.byKey?.[key] ?? data.values?.[i] ?? [])
      : (store.window(node, [key], anchor - windowS).values[0] ?? []);
    const vals = rawVals.filter((v): v is number => v != null && !Number.isNaN(v));
    const now = data ? (vals[vals.length - 1] ?? null) : store.latestValue(node, key);
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    return `Core ${r.core.id} · ${r.group.name}${r.core.model ? ` (${r.core.model})` : ''}: ${now === null ? 'no data' : `${Math.round(now)}% now`}${avg === null ? '' : `, ${Math.round(avg)}% average`}`;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!rows.length) return;
    const cur = focusRow ?? -1;
    const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, cur + 1) : e.key === 'ArrowUp' ? Math.max(0, cur - 1) : e.key === 'Escape' ? null : undefined;
    if (next === undefined) return;
    e.preventDefault();
    selectedCellRef.current = null;
    setFocusRow(next);
    setReadout(next === null ? '' : readoutFor(next));
  };

  return (
    <div className="heatmap">
      {/* A focusable image: arrow keys, pointer hover, and tap/click inspect cores and samples in the readout below. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={wrapRef}
        className="heatmap__canvas-wrap"
        dir="ltr"
        style={{ height }}
        role="img"
        aria-label={`${directSummary ?? summary}. Use the up and down arrow keys or click cells to read individual cores.`}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
        onBlur={() => {
          selectedCellRef.current = null;
          hoverCellRef.current = null;
          setHoverReadout('');
          setFocusRow(null);
          setReadout('');
        }}
      >
        <canvas ref={canvasRef} className="heatmap__canvas" style={{ height }} />
      </div>
      <div className="heatmap__time" dir="ltr" style={{ paddingInlineStart: labelW }} aria-hidden="true">
        <span>{formatWindowSpan(windowS)}</span>
        <span>Now</span>
      </div>
      <div className="heatmap__foot">
        <span className="heatmap__readout num">{hoverReadout || readout}</span>
        <span aria-live="polite" className="visually-hidden">{readout}</span>
        <span className="heatmap__foot-end">
          {note}
          <span className="heatmap__scale" aria-hidden="true">
            0% <span className="heatmap__ramp" /> 100%
          </span>
        </span>
      </div>
    </div>
  );
}
