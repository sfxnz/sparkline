// Per-run series parsing, thermal soak statistics and multi-node time alignment.
import { decodeThrottle } from '../../../lib/throttle';
import type { BenchResult, BenchRun } from '../../../lib/types';
import { deltaPct } from './format';

export type SeriesKind = 'sm_mhz' | 'temp_c' | 'power_w' | 'util' | 'throttle_mask' | 'tflops';

const KIND_RE: readonly [SeriesKind, RegExp][] = [
  ['throttle_mask', /throttle/i],
  ['tflops', /tflops/i],
  ['sm_mhz', /(sm_mhz|sm_clock|clock_mhz|clocks?$)/i],
  ['temp_c', /temp/i],
  ['power_w', /power(_w)?$/i],
  ['util', /util/i],
];

export function seriesKind(key: string): SeriesKind | null {
  for (const [kind, re] of KIND_RE) if (re.test(key)) return kind;
  return null;
}

const TS_KEYS = new Set(['ts', 't', 'time', 't_s', 'elapsed_s']);

export interface ParsedSeries {
  /** Epoch seconds per node (nodes can be sampled separately). */
  ts: Record<string, number[]>;
  /** node -> kind -> values aligned with ts[node]. */
  byNode: Record<string, Partial<Record<SeriesKind, number[]>>>;
}

export const TELEMETRY_PREFIX = 'telemetry.';

/**
 * Read BenchRun.series into per-node, per-kind arrays. `source` picks the console's recorded GPU telemetry
 * ("telemetry.<node>.<key>") or the benchmark's own series (everything else). Keys may be node-prefixed
 * ("spark1.sm_mhz", "spark1:temp_c") or bare (single-node runs). Time comes from a ts/t/t_s key (epoch, or
 * seconds from the start when small); without one, samples are spread evenly over the run.
 */
export function parseRunSeries(run: Pick<BenchRun, 'series' | 'nodes' | 'started_ts' | 'finished_ts' | 'created_ts'>, source: 'bench' | 'telemetry' = 'bench'): ParsedSeries {
  const out: ParsedSeries = { ts: {}, byNode: {} };
  const rawTs: Record<string, number[]> = {};
  const fallbackNode = run.nodes[0] ?? '';
  for (const [fullKey, values] of Object.entries(run.series)) {
    if (!Array.isArray(values)) continue;
    const isTelemetry = fullKey.startsWith(TELEMETRY_PREFIX);
    if (isTelemetry !== (source === 'telemetry')) continue;
    const key = isTelemetry ? fullKey.slice(TELEMETRY_PREFIX.length) : fullKey;
    let node = fallbackNode;
    let rest = key;
    for (const n of run.nodes) {
      if (key.startsWith(`${n}.`) || key.startsWith(`${n}:`) || key.startsWith(`${n}/`)) {
        node = n;
        rest = key.slice(n.length + 1);
        break;
      }
    }
    if (TS_KEYS.has(rest)) {
      rawTs[node] = values;
      continue;
    }
    const kind = seriesKind(rest);
    if (!kind) continue;
    const slot = (out.byNode[node] ??= {});
    slot[kind] ??= values;
  }
  const start = run.started_ts ?? run.created_ts;
  for (const node of Object.keys(out.byNode)) {
    const shared = rawTs[node] ?? rawTs[fallbackNode];
    const len = Math.max(0, ...Object.values(out.byNode[node] ?? {}).map((v) => v.length));
    if (shared?.length) {
      const relative = (shared[0] ?? 0) < 1e9;
      out.ts[node] = shared.map((t) => (relative ? start + t : t));
    } else {
      const span = Math.max(1, (run.finished_ts ?? start + len) - start);
      out.ts[node] = Array.from({ length: len }, (_, i) => start + (len > 1 ? (i * span) / (len - 1) : 0));
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ soak statistics

export interface SoakStats {
  clockMean: number | null;
  /** Coefficient of variation of the SM clock, % (lower = steadier). */
  clockCvPct: number | null;
  maxTemp: number | null;
  /** Share of samples with each throttle reason set, % (info-level "Idle" excluded). */
  throttled: { title: string; pct: number; severity: 'info' | 'warning' | 'critical' }[];
  /** Thermal or hardware limits (warning/critical reasons), % of samples: power capping is routine under load. */
  throttledAnyPct: number | null;
  /** At the power cap, % of samples. */
  powerCappedPct: number | null;
  /** The run recorded throughput at all. */
  hasTflops: boolean;
  firstMinuteTflops: number | null;
  lastMinuteTflops: number | null;
  /** Last vs first minute, % (positive: faster at the end). Null until the run is long enough for two minutes. */
  tflopsChangePct: number | null;
  /** Length of the first/last windows when the payload used shorter ones than a minute (a third of a short run). */
  tflopsWindowS?: number;
}

/** First- and last-minute throughput need two separate minutes of data. */
export const SOAK_MIN_SPAN_S = 120;

const finite = (xs: readonly number[] | undefined) => (xs ?? []).filter((x) => Number.isFinite(x));
const meanOf = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function soakStats(ts: readonly number[], s: Partial<Record<SeriesKind, number[]>>): SoakStats {
  const clocks = finite(s.sm_mhz);
  const clockMean = meanOf(clocks);
  let clockCvPct: number | null = null;
  if (clockMean && clocks.length > 1) {
    const variance = clocks.reduce((a, c) => a + (c - clockMean) ** 2, 0) / clocks.length;
    clockCvPct = (Math.sqrt(variance) / clockMean) * 100;
  }
  const temps = finite(s.temp_c);
  const maxTemp = temps.length ? Math.max(...temps) : null;

  const masks = finite(s.throttle_mask);
  const counts = new Map<string, { title: string; n: number; severity: 'info' | 'warning' | 'critical' }>();
  let any = 0;
  let capped = 0;
  for (const m of masks) {
    const reasons = decodeThrottle(m).filter((r) => r.code !== 'gpu_idle');
    if (reasons.some((r) => r.severity !== 'info')) any++;
    if (reasons.some((r) => r.code === 'sw_power_cap')) capped++;
    for (const r of reasons) {
      const c = counts.get(r.code) ?? { title: r.title, n: 0, severity: r.severity };
      c.n++;
      counts.set(r.code, c);
    }
  }
  const throttled = [...counts.values()].map((c) => ({ title: c.title, severity: c.severity, pct: (c.n / masks.length) * 100 })).sort((a, b) => b.pct - a.pct);

  const tf = s.tflops ?? [];
  const t0 = ts[0];
  const tEnd = ts[ts.length - 1];
  const window = (from: number, to: number) => meanOf(tf.filter((v, i) => Number.isFinite(v) && (ts[i] ?? NaN) >= from && (ts[i] ?? NaN) <= to));
  const longEnough = t0 !== undefined && tEnd !== undefined && tEnd - t0 >= SOAK_MIN_SPAN_S; // windows must not overlap
  const firstMinuteTflops = longEnough ? window(t0, t0 + 60) : null;
  const lastMinuteTflops = longEnough ? window(tEnd - 60, tEnd) : null;
  return {
    clockMean,
    clockCvPct,
    maxTemp,
    throttled,
    throttledAnyPct: masks.length ? (any / masks.length) * 100 : null,
    powerCappedPct: masks.length ? (capped / masks.length) * 100 : null,
    hasTflops: tf.some((v) => Number.isFinite(v)),
    firstMinuteTflops,
    lastMinuteTflops,
    tflopsChangePct: deltaPct(lastMinuteTflops, firstMinuteTflops),
  };
}

/**
 * First/last-minute throughput from the payload's own results when the run has them. The payload averages every
 * timed GEMM window (about 0.5 s each); the series only holds the latest window once a second, and on GB10 that
 * 1 Hz sampling aliases with a periodic dip (measured: 0.3-0.5% high), so the panel would disagree with the results
 * table. The series stay the fallback while the run is live.
 */
export function withSoakResults(stats: SoakStats, results: readonly BenchResult[], node: string): SoakStats {
  const find = (metric: string) => results.find((r) => r.node_id === node && r.metric === metric);
  const first = find('tflops_first')?.value ?? null;
  const last = find('tflops_last')?.value ?? null;
  if (first === null || last === null) return stats;
  const w = find('tflops_first')?.extras.window_s;
  const windowS = typeof w === 'number' && w < 60 ? w : undefined;
  return { ...stats, hasTflops: true, firstMinuteTflops: first, lastMinuteTflops: last, tflopsChangePct: find('tflops_change_pct')?.value ?? deltaPct(last, first), ...(windowS ? { tflopsWindowS: windowS } : {}) };
}

// ------------------------------------------------------------------------------------------------ telemetry overlay

export interface NodeSeries {
  node: string;
  ts: readonly number[];
  /** key -> values aligned with ts. */
  values: Readonly<Record<string, readonly (number | null)[]>>;
}

/**
 * Put several nodes' series on one time axis (uPlot needs a shared x): timestamps are rounded to `stepS` and merged;
 * a node with no sample at a step is a gap there. Returns ts plus, per key, one value array per node (input order).
 */
export function alignByNode(nodes: readonly NodeSeries[], keys: readonly string[], stepS = 1): { ts: number[]; byKey: Record<string, (number | null)[][]> } {
  const slot = (t: number) => Math.round(t / stepS) * stepS;
  const all = new Set<number>();
  for (const n of nodes) for (const t of n.ts) all.add(slot(t));
  const ts = [...all].sort((a, b) => a - b);
  const index = new Map(ts.map((t, i) => [t, i]));
  const byKey: Record<string, (number | null)[][]> = {};
  for (const k of keys) {
    byKey[k] = nodes.map((n) => {
      const out = new Array<number | null>(ts.length).fill(null);
      const vals = n.values[k];
      if (!vals) return out;
      n.ts.forEach((t, i) => {
        const j = index.get(slot(t));
        const v = vals[i];
        if (j !== undefined && v != null && Number.isFinite(v)) out[j] = v;
      });
      return out;
    });
  }
  return { ts, byKey };
}
