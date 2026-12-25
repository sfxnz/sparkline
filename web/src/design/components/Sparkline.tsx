import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { readChartTheme, setupCanvas, summarize, useThemeVersion, withAlpha } from '../../charts/theme';
import { formatAgo } from '../../lib/format';
import { liveStore, type LiveStore } from '../../store/live';
import { serverNow } from '../../store/cluster';
import './Sparkline.css';

interface Props {
  /** What the line shows, used in the accessible summary: "GPU utilisation". */
  label: string;
  /** Full display text for a value including unit: n => "91%". */
  format: (n: number) => string;
  /** Static data… */
  values?: readonly (number | null)[];
  ts?: readonly number[];
  /** …or live data from the LiveStore (redraws once per animation frame at most, without React renders). */
  source?: { node: string; metric: string; windowS?: number };
  store?: LiveStore;
  height?: number;
  /** Fixed y domain (e.g. 0–100 for percentages); otherwise fitted to the data. */
  min?: number;
  max?: number;
}

interface Data {
  ts: readonly number[];
  values: readonly (number | null)[];
  /** Live data: the fixed time window [from, to] the x axis spans, so a partly filled window looks partial. */
  from?: number;
  to?: number;
}

const PAD_Y = 3;

/** x of point i: by its time within [from, to] when the data has a time window, else spread by index. */
export function sparkX(d: Data, i: number, w: number): number {
  const n = d.values.length;
  const { from, to } = d;
  const t = d.ts[i];
  if (from !== undefined && to !== undefined && to > from && t !== undefined && d.ts.length === n) {
    return ((t - from) / (to - from)) * (w - 2) + 1;
  }
  return (i / Math.max(1, n - 1)) * (w - 2) + 1;
}

/** Small canvas line chart: DPR-aware, tactile hover readout, keyboard focusable with a text summary and SR scrub readout. */
export function Sparkline({ label, format, values, ts, source, store = liveStore, height = 40, min, max }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLDivElement>(null);
  const data = useRef<Data>({ ts: [], values: [] });
  const cursor = useRef<number | null>(null);
  /** Timestamp pinned by the cursor so live window shifts keep the cursor on the same sample. */
  const cursorTs = useRef<number | null>(null);
  const width = useRef(0);
  const rectRef = useRef<DOMRect | null>(null);
  const gradCacheRef = useRef<{ ctx: CanvasRenderingContext2D; width: number; height: number; color: string; grad: CanvasGradient } | null>(null);
  const runBufRef = useRef<Float64Array>(new Float64Array(512));
  const formatRef = useRef(format);
  const [summary, setSummary] = useState('');
  const [scrubAnnouncement, setScrubAnnouncement] = useState<{ text: string; n: number }>({ text: '', n: 0 });
  const themeVersion = useThemeVersion();

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const w = width.current;
    const readout = readoutRef.current;
    const { values: vs } = data.current;
    const c = cursor.current;
    const cv = c === null ? null : vs[c];

    if (readout) {
      if (c !== null && cv != null) {
        const t = data.current.ts[c];
        readout.textContent = t !== undefined ? `${formatRef.current(cv)} · ${formatAgo(t, serverNow())}` : formatRef.current(cv);
        readout.dataset.visible = 'true';
      } else {
        delete readout.dataset.visible;
      }
    }

    if (!canvas || !w) return;
    const ctx = setupCanvas(canvas, w, height);
    if (!ctx) return;
    const theme = readChartTheme();
    const color = theme.series[0] ?? '#7286ff';
    const n = vs.length;
    const s = summarize(vs);
    if (n < 2 || s.min === null || s.max === null) return;
    let lo = min ?? s.min;
    let hi = max ?? s.max;
    if (hi - lo < 1e-9) {
      lo -= 1;
      hi += 1;
    }
    const x = (i: number) => sparkX(data.current, i, w);
    const y = (v: number) => PAD_Y + (1 - (v - lo) / (hi - lo)) * (height - PAD_Y * 2);

    // Area + line, broken at gaps.
    let grad: CanvasGradient;
    const cachedGrad = gradCacheRef.current;
    if (cachedGrad && cachedGrad.ctx === ctx && cachedGrad.width === w && cachedGrad.height === height && cachedGrad.color === color) {
      grad = cachedGrad.grad;
    } else {
      grad = ctx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, withAlpha(color, 0.22));
      grad.addColorStop(1, withAlpha(color, 0));
      gradCacheRef.current = { ctx, width: w, height, color, grad };
    }
    let runBuf = runBufRef.current;
    if (runBuf.length < n * 2) {
      runBuf = new Float64Array(Math.max(n * 2, runBuf.length * 2));
      runBufRef.current = runBuf;
    }
    let runLen = 0;
    const flush = () => {
      if (runLen > 1) {
        const end = runLen * 2;
        const firstX = runBuf[0] ?? 0;
        const firstY = runBuf[1] ?? 0;
        const lastX = runBuf[end - 2] ?? 0;
        ctx.beginPath();
        ctx.moveTo(firstX, height);
        for (let k = 0; k < end; k += 2) ctx.lineTo(runBuf[k] ?? 0, runBuf[k + 1] ?? 0);
        ctx.lineTo(lastX, height);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(firstX, firstY);
        for (let k = 2; k < end; k += 2) ctx.lineTo(runBuf[k] ?? 0, runBuf[k + 1] ?? 0);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      runLen = 0;
    };
    for (let i = 0; i < n; i++) {
      const v = vs[i];
      if (v == null || Number.isNaN(v)) {
        flush();
      } else {
        const off = runLen * 2;
        runBuf[off] = x(i);
        runBuf[off + 1] = y(v);
        runLen++;
      }
    }
    flush();

    if (c !== null && cv != null) {
      const px = x(c);
      ctx.strokeStyle = theme.separator;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, 0);
      ctx.lineTo(Math.round(px) + 0.5, height);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(px, y(cv), 3.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = theme.surface;
      ctx.stroke();
    }
  }, [height, min, max]);

  const updateSummary = useCallback(() => {
    const s = summarize(data.current.values);
    const f = formatRef.current;
    setSummary(
      s.latest === null
        ? `${label}: no data`
        : `${label}: latest ${f(s.latest)}, range ${f(s.min ?? s.latest)} to ${f(s.max ?? s.latest)}`,
    );
  }, [label]);

  useEffect(() => {
    formatRef.current = format;
  }, [format]);

  // Static data.
  useEffect(() => {
    if (source || !values) return;
    data.current = { ts: ts ?? [], values };
    draw();
    updateSummary();
  }, [values, ts, source, draw, updateSummary]);

  // Live data: subscribe to this single key, and pause canvas redraws while offscreen or in a hidden tab.
  const node = source?.node;
  const metric = source?.metric;
  const windowS = source?.windowS ?? 180;
  useEffect(() => {
    if (!node || !metric) return;
    let lastSummary = 0;
    let visible = true;
    let dirty = true;

    const reconcileCursor = (nextTs: readonly number[]) => {
      const pinned = cursorTs.current;
      if (pinned === null) return;
      // Binary search for the pinned timestamp so live shifts do not drift the hover readout.
      let lo = 0;
      let hi = nextTs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const t = nextTs[mid] ?? 0;
        if (t === pinned) {
          cursor.current = mid;
          return;
        }
        if (t < pinned) lo = mid + 1;
        else hi = mid - 1;
      }
      cursor.current = null;
      cursorTs.current = null;
    };

    const pull = () => {
      const now = serverNow();
      const w = store.window(node, [metric], now - windowS);
      data.current = { ts: w.ts, values: w.values[0] ?? [], from: now - windowS, to: now };
      reconcileCursor(w.ts);
      dirty = false;
      draw();
      const t = performance.now();
      if (t - lastSummary > 5000) {
        lastSummary = t; // the aria-label does not need per-second churn
        updateSummary();
      }
    };

    const onUpdate = () => {
      dirty = true;
      if (visible && !document.hidden) pull();
    };

    const el = wrapRef.current;
    const io =
      el && typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            const last = entries[entries.length - 1];
            visible = last ? last.isIntersecting : true;
            if (visible && dirty && !document.hidden) pull();
          })
        : null;
    if (el && io) io.observe(el);

    const onVis = () => {
      if (!document.hidden && visible && dirty) pull();
    };
    document.addEventListener('visibilitychange', onVis);

    pull();
    const unsub = store.subscribe(node, metric, onUpdate);
    return () => {
      unsub();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [node, metric, windowS, store, draw, updateSummary]);

  // Size + DPR.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver((entries) => {
      width.current = entries[0]?.contentRect.width ?? el.clientWidth;
      rectRef.current = null;
      draw();
    });
    ro.observe(el);
    return () => { ro.disconnect(); };
  }, [draw]);

  useEffect(() => { draw(); }, [themeVersion, draw]);

  const setCursorAt = (idx: number | null) => {
    cursor.current = idx;
    cursorTs.current = idx === null ? null : (data.current.ts[idx] ?? null);
  };

  const indexAt = (clientX: number) => {
    const el = wrapRef.current;
    const n = data.current.values.length;
    if (!el || n < 2) return null;
    const r = rectRef.current ?? (rectRef.current = el.getBoundingClientRect());
    // The point drawn nearest the pointer (points sit by time in a live window, not evenly).
    let best = 0;
    let bestDist = Math.abs(sparkX(data.current, 0, r.width) + r.left - clientX);
    for (let i = 1; i < n; i++) {
      const dist = Math.abs(sparkX(data.current, i, r.width) + r.left - clientX);
      if (dist < bestDist) {
        best = i;
        bestDist = dist;
      }
    }
    return best;
  };

  const onPointerEnter = () => {
    const el = wrapRef.current;
    if (el) rectRef.current = el.getBoundingClientRect();
  };
  const onPointerMove = (e: PointerEvent) => {
    setCursorAt(indexAt(e.clientX));
    draw();
  };
  const onLeave = () => {
    rectRef.current = null;
    setCursorAt(null);
    setScrubAnnouncement((s) => (s.text ? { text: '', n: s.n } : s));
    draw();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const n = data.current.values.length;
    if (!n) return;
    const c = cursor.current ?? n - 1;
    const rtl = wrapRef.current ? getComputedStyle(wrapRef.current).direction === 'rtl' : false;
    const stepLeft = rtl ? Math.min(n - 1, c + 1) : Math.max(0, c - 1);
    const stepRight = rtl ? Math.max(0, c - 1) : Math.min(n - 1, c + 1);
    const next =
      e.key === 'ArrowLeft' ? stepLeft
      : e.key === 'ArrowRight' ? stepRight
      : e.key === 'Home' ? 0
      : e.key === 'End' ? n - 1
      : e.key === 'Escape' ? null
      : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setCursorAt(next);
    draw();
    if (next === null) {
      setScrubAnnouncement((s) => (s.text ? { text: '', n: s.n } : s));
      return;
    }
    const v = data.current.values[next];
    const t = data.current.ts[next];
    const valueText = v != null && !Number.isNaN(v) ? formatRef.current(v) : 'No data';
    const liveText = t !== undefined ? `${valueText}, ${formatAgo(t, serverNow())}` : valueText;
    setScrubAnnouncement((s) => ({ text: liveText, n: s.n + 1 }));
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- see tabIndex note below
    <div
      ref={wrapRef}
      className="sparkline"
      style={{ height }}
      role="img"
      aria-label={summary || label}
      // A focusable image: the summary is its name, and arrow keys scrub the visual readout. No ARIA widget role
      // fits a scrubbable chart better, so the non-interactive role keeps screen readers on the summary.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onPointerEnter={onPointerEnter}
      onPointerMove={onPointerMove}
      onPointerLeave={onLeave}
      onFocus={() => { setCursorAt(data.current.values.length ? data.current.values.length - 1 : null); draw(); }}
      onBlur={onLeave}
      onKeyDown={onKeyDown}
    >
      <canvas ref={canvasRef} className="sparkline__canvas" style={{ height }} />
      <div ref={readoutRef} className="sparkline__readout" aria-hidden="true" />
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        <span key={scrubAnnouncement.n}>{scrubAnnouncement.text}</span>
      </div>
    </div>
  );
}
