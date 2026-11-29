// Per-core CPU utilisation over time. Rows are grouped performance first, then efficiency, with a separator.
// Colour is the sequential --heat ramp: one hue, lightness ordered by value, legible on the panel in both themes
// (status colours are reserved for status). Redraws once per sample while visible.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CoreInfo } from '../lib/types';
import { serverNow } from '../store/cluster';
import { liveStore, type LiveStore } from '../store/live';
import { coreLayout } from '../lib/cores';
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

const LABEL_W = 92;
const GROUP_GAP = 10;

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

export function Heatmap({ node, cores, cpuModel, windowS = 180, rowHeight: baseRowHeight = 13, store = liveStore, data, cellAlign = 'end', note }: Props) {
  // Rows and the label column grow with the user's font size so the canvas labels stay legible and unclipped.
  const scale = fontScale();
  const rowHeight = Math.round(baseRowHeight * scale);
  const labelW = Math.round(LABEL_W * scale);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const width = useRef(0);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const focusRowRef = useRef<number | null>(null);
  const [summary, setSummary] = useState('Per-core CPU utilisation');
  const themeVersion = useThemeVersion();
  const rows = useMemo(() => coreLayout(cores, cpuModel ?? null).groups.flatMap((group) => group.cores.map((core) => ({ core, group }))), [cores, cpuModel]);
  const keys = useMemo(() => rows.map((r) => `cpu.core${r.core.id}.util`), [rows]);

  // Precompute Y positions & group-break positions in O(N) once per layout change (instead of O(N^2) per draw).
  const layout = useMemo(() => {
    const rowYs = new Array<number>(rows.length);
    const separatorYs: number[] = [];
    let breaks = 0;
    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && rows[i - 1]?.group !== rows[i]?.group) {
        breaks++;
        separatorYs.push(i * rowHeight + breaks * GROUP_GAP - GROUP_GAP / 2);
      }
      rowYs[i] = i * rowHeight + breaks * GROUP_GAP;
    }
    const height = rows.length * rowHeight + breaks * GROUP_GAP;
    return { rowYs, separatorYs, height };
  }, [rows, rowHeight]);
  const { rowYs, separatorYs, height } = layout;

  const readWindow = useCallback(() => {
    const now = serverNow();
    if (data) {
      const vals = keys.map((k, i) => data.byKey?.[k] ?? data.values?.[i] ?? []);
      return { now, ts: data.ts, values: vals, step: data.stepS };
    }
    const win = store.window(node, keys, now - windowS);
    const step = (store.latest(node)?.interval_ms ?? 1000) / 1000;
    return { now, ts: win.ts, values: win.values, step };
  }, [data, store, node, keys, windowS]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const w = width.current;
    if (!canvas || !w) return;
    const ctx = setupCanvas(canvas, w, height);
    if (!ctx) return;
    const theme = readChartTheme();
    const { now, ts, values, step } = readWindow();
    const n = ts.length;
    const plotW = w - labelW;
    const colW = plotW / Math.max(1, windowS);
    const heat = heatLut(theme.heat);
    // Hoisted out of the per-core loop: computed once per draw with one consistent `now`.
    const edges = n ? cellEdges(ts, step, cellAlign, (t) => labelW + plotW - (now - t) * colW, labelW, labelW + plotW) : [];
    const focused = focusRowRef.current;

    ctx.font = `500 ${Math.round((theme.fontPx * 10) / 11)}px ${theme.fontFamily}`;
    ctx.textBaseline = 'middle';
    const trackFill = withAlpha(theme.axis, 0.08);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r) continue;
      const y = rowYs[i] ?? 0;
      const first = i === 0 || rows[i - 1]?.group !== r.group;
      ctx.fillStyle = theme.axis;
      ctx.textAlign = 'left';
      if (first) ctx.fillText(r.group.name, 0, y + rowHeight / 2);
      ctx.textAlign = 'right';
      ctx.fillText(String(r.core.id), labelW - 8, y + rowHeight / 2);
      // Track (no data) then cells.
      ctx.fillStyle = trackFill;
      ctx.fillRect(labelW, y + 1, plotW, rowHeight - 2);
      const vs = values[i] ?? [];
      for (let j = 0; j < n; j++) {
        const v = vs[j];
        const x0 = edges[2 * j] ?? 0;
        const x1 = edges[2 * j + 1] ?? 0;
        if (v == null || x1 <= x0) continue;
        ctx.fillStyle = heat[Math.min(100, Math.max(0, Math.round(v)))] ?? '';
        ctx.fillRect(x0, y + 1, x1 - x0, rowHeight - 2);
      }
      if (focused === i) {
        ctx.strokeStyle = theme.text;
        ctx.lineWidth = 1;
        ctx.strokeRect(labelW + 0.5, y + 0.5, plotW - 1, rowHeight - 1);
      }
    }
    // Group separators.
    ctx.fillStyle = theme.separator;
    for (const sepY of separatorYs) ctx.fillRect(0, sepY, w, 1);
  }, [rows, rowYs, separatorYs, rowHeight, labelW, height, windowS, readWindow, cellAlign]);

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
      width.current = entries[0]?.contentRect.width ?? el.clientWidth;
      draw();
    });
    ro.observe(el);
    return () => { ro.disconnect(); };
  }, [draw]);

  useEffect(() => { draw(); }, [themeVersion, draw]);

  // Computed only on arrow keys, so the polite live region speaks in response to the user, never on its own.
  const [readout, setReadout] = useState('');
  const readoutFor = (i: number) => {
    const r = rows[i];
    const key = keys[i];
    if (!r || !key) return '';
    const rawVals = data
      ? (data.byKey?.[key] ?? data.values?.[i] ?? [])
      : (store.window(node, [key], serverNow() - windowS).values[0] ?? []);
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
    setFocusRow(next);
    setReadout(next === null ? '' : readoutFor(next));
  };

  return (
    <div className="heatmap">
      {/* A focusable image: arrow keys move a row readout announced in the polite region below. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={wrapRef}
        className="heatmap__canvas-wrap"
        style={{ height }}
        role="img"
        aria-label={`${directSummary ?? summary}. Use the up and down arrow keys to read individual cores.`}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlur={() => { setFocusRow(null); setReadout(''); }}
      >
        <canvas ref={canvasRef} className="heatmap__canvas" style={{ height }} />
      </div>
      <div className="heatmap__time" style={{ paddingLeft: labelW }} aria-hidden="true">
        <span>{formatWindowSpan(windowS)}</span>
        <span>Now</span>
      </div>
      <div className="heatmap__foot">
        <span aria-live="polite" className="num">{readout}</span>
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
