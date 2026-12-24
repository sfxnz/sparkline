// Run status, elapsed/ETA math, result formatting, baseline deltas, modelled notes and history filtering.
import type { Status } from '../../../design/components/StatusPill';
import { DASH } from '../../../lib/format';
import type { BenchResult, BenchRun, BenchSpec, RunStatus } from '../../../lib/types';
import { listNodes } from '../../shared/live';
import { nodeMeta } from './meta';
import { estimateDuration, unestimated, type ParamValues } from './params';

export { listNodes };

const RATE_UNITS = ['B/s', 'kB/s', 'MB/s', 'GB/s', 'TB/s'] as const;
/** Bytes per second, SI (like drive datasheets), 3 significant figures: "412 MB/s", "2.05 GB/s". */
export function formatBytesRate(n: number): string {
  if (!Number.isFinite(n)) return DASH;
  let i = 0;
  while (i < RATE_UNITS.length - 1 && Math.abs(n) >= 1000 ** (i + 1) * 0.9995) i++;
  const v = n / 1000 ** i;
  const a = Math.abs(v);
  const val = i === 0 ? v.toFixed(0) : v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2);
  return `${val} ${RATE_UNITS[i] ?? 'B/s'}`;
}

// ------------------------------------------------------------------------------------------------ run state

export const isActive = (s: RunStatus) => s === 'queued' || s === 'running';

export const STATUS_LOOK: Record<RunStatus, { status: Status; label: string }> = {
  queued: { status: 'connecting', label: 'Queued' },
  running: { status: 'connecting', label: 'Running' },
  succeeded: { status: 'healthy', label: 'Succeeded' },
  failed: { status: 'critical', label: 'Failed' },
  cancelled: { status: 'offline', label: 'Cancelled' },
};

/** Seconds since the run started (or was created, while queued), up to now or its finish. */
export function elapsed(run: Pick<BenchRun, 'created_ts' | 'started_ts' | 'finished_ts'>, now: number): number {
  const from = run.started_ts ?? run.created_ts;
  return Math.max(0, (run.finished_ts ?? now) - from);
}

/** Expected total duration: the estimate, or elapsed + remaining once progress is reported. */
export function projectedTotal(run: Pick<BenchRun, 'created_ts' | 'started_ts' | 'finished_ts' | 'progress'>, now: number, estimate: number): number {
  return elapsed(run, now) + (eta(run, now, estimate) ?? 0);
}

export function unestimatedRunNodes(run: Pick<BenchRun, 'metadata' | 'nodes' | 'node_states'>, spec: Pick<BenchSpec, 'no_estimate'> | undefined): string[] {
  const meta = nodeMeta(run);
  const none = new Set([...Object.keys(meta).filter((n) => meta[n]?.est_duration_s === null), ...(spec ? unestimated(spec, run.nodes) : [])]);
  return run.nodes.filter((n) => none.has(n));
}

export function runEstimate(run: Pick<BenchRun, 'metadata' | 'nodes' | 'node_states' | 'params'>, spec: BenchSpec | undefined): number | null {
  const metas = Object.values(nodeMeta(run));
  if (unestimatedRunNodes(run, spec).length) return null;
  const agent = Math.max(0, ...metas.map((m) => (typeof m.est_duration_s === 'number' ? m.est_duration_s : 0)));
  return agent > 0 ? agent : spec ? estimateDuration(spec, run.params as Partial<ParamValues>) : 60;
}

/**
 * Seconds remaining. Early on, the catalog estimate (progress is too small to extrapolate); once real progress is
 * reported, extrapolated from it, blended so the number does not jump at the switch-over.
 */
export function eta(run: Pick<BenchRun, 'created_ts' | 'started_ts' | 'finished_ts' | 'progress'>, now: number, estimate: number): number | null {
  if (run.finished_ts != null) return 0;
  const e = elapsed(run, now);
  const p = Math.min(1, Math.max(0, run.progress));
  const fromEstimate = Math.max(0, estimate - e);
  if (p <= 0.02) return fromEstimate;
  const fromProgress = Math.max(0, e / p - e);
  const w = Math.min(1, (p - 0.02) / 0.18); // fully trust progress from 20 %
  return fromEstimate * (1 - w) + fromProgress * w;
}

// ------------------------------------------------------------------------------------------------ values & deltas

/** 3 significant figures (412 / 41.2 / 4.12), thousands grouped from 10 000 ("12,480"). */
export function formatValue(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const text = a >= 10_000 ? Math.round(a).toLocaleString('en-US') : a >= 100 ? a.toFixed(0) : a >= 10 ? a.toFixed(1) : a >= 1 || a === 0 ? a.toFixed(2) : a.toPrecision(3);
  return v < 0 && Number(text.replaceAll(',', '')) !== 0 ? `−${text}` : text; // a true minus sign
}

/** Units as people write them: "us" -> "µs". */
export const unitText = (unit: string) => (unit === 'us' ? 'µs' : unit);

/** A result that is a whole number by definition (`extras.whole`, such as a tool-eval score) reads "89%", not "89.0%". */
const isWhole = (r: Pick<BenchResult, 'extras'>) => r.extras.whole === true;
const formatWhole = (v: number) => (Math.round(v) < 0 ? `−${-Math.round(v)}` : String(Math.round(v)));

/** "412 TFLOPS", "1.92 µs". Clocks and temperatures read as on the live screens: "1.88 GHz", "88 °C"; a count (no
 * unit, a whole number, such as tool-eval's safety violations) as "0". */
export function valueWithUnit(v: number | null | undefined, unit: string): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (unit === 'MHz' && Math.abs(v) >= 1000) return `${(v / 1000).toFixed(2)} GHz`;
  if (unit === '°C') return `${Math.round(v)} °C`;
  if (!unit && Number.isInteger(v)) return String(v);
  return `${formatValue(v)}${!unit ? '' : unit === '%' ? '%' : ` ${unitText(unit)}`}`;
}

/** valueWithUnit for a result, honouring `extras.whole`. */
function resultValue(r: BenchResult): string {
  if (!isWhole(r) || !Number.isFinite(r.value)) return valueWithUnit(r.value, r.unit);
  return `${formatWhole(r.value)}${!r.unit ? '' : r.unit === '%' ? '%' : ` ${unitText(r.unit)}`}`;
}

export function deltaPct(value: number | null | undefined, ref: number | null | undefined): number | null {
  if (value == null || ref == null || !Number.isFinite(value) || !Number.isFinite(ref) || ref === 0) return null;
  return ((value - ref) / Math.abs(ref)) * 100;
}

export type DeltaTone = 'better' | 'worse' | 'same';

export interface DeltaLook {
  /** Signed change: % of the reference, or percentage points for a result that is itself a percentage. */
  pct: number;
  /** "+3.2%", "−12.0%" (true minus sign), "+0.5 pts" for a percentage result. */
  text: string;
  tone: DeltaTone;
  /** Worse than the reference by more than the regression threshold. */
  regression: boolean;
}

/**
 * Delta of `value` vs `ref`, read in the metric's better direction. Non-regressions under 0.5 read as "same". A result that is
 * itself a percentage (unit "%") changes in percentage points, like the console's regression check: 0.5 % -> 1 %
 * throttled is +0.5 pts, not +100 %, and a 0 % reference still compares.
 */
export function deltaLook(value: number | null | undefined, ref: number | null | undefined, better: 'higher' | 'lower', regressionPct: number, flagged?: boolean, unit?: string): DeltaLook | null {
  const points = unit === '%';
  const pct = points ? (value == null || ref == null || !Number.isFinite(value) || !Number.isFinite(ref) ? null : value - ref) : deltaPct(value, ref);
  if (pct === null) return null;
  const worse = better === 'higher' ? -pct : pct;
  const regression = flagged ?? (worse > regressionPct);
  const tone: DeltaTone = !regression && Math.abs(pct) < 0.5 ? 'same' : worse < 0 ? 'better' : 'worse';
  const sign = pct > 0 ? '+' : pct < 0 ? '−' : '±';
  return { pct, text: `${sign}${Math.abs(pct).toFixed(1)}${points ? ' pts' : '%'}`, tone, regression };
}

/** Delta of a result vs its baseline; the console's own regression flag wins over local arithmetic. */
export const resultDelta = (r: BenchResult, regressionPct: number) => deltaLook(r.value, r.baseline, r.better, regressionPct, r.baseline != null ? r.regression : undefined, r.unit);

/** A precision/feature the node cannot run (value 0 with `extras.unsupported`): never shown as a number. */
export const isUnsupported = (r: BenchResult) => r.extras.unsupported === true;

/** A code-path smoke run (GPU payload on the CPU, agent bench_payload_device = "cpu"): not a GPU measurement. */
export const isSmoke = (results: readonly BenchResult[]) => results.some((r) => r.extras.smoke === true);

/** A signed change ("tflops_change_pct"): positive values carry a "+" so a gain never reads as a loss. A whole
 * result stays whole while it counts up, so the number doesn't change width when it lands. */
export const signedFormat = (r: Pick<BenchResult, 'metric' | 'extras'>) => {
  const format = isWhole(r) ? formatWhole : formatValue;
  return (v: number) => (/_change_pct$/.test(r.metric) && v > 0 && Number(format(v)) !== 0 ? `+${format(v)}` : format(v));
};

/** "412 TFLOPS", "+27.3%", or "Unsupported" for a result the node could not measure. */
export function resultText(r: BenchResult): string {
  if (isUnsupported(r)) return 'Unsupported';
  const text = resultValue(r); // clocks and temperatures are rewritten ("2.15 GHz", "81 °C")
  return signedFormat(r)(r.value).startsWith('+') ? `+${text}` : text;
}

/** The results to emphasise: those flagged `extras.headline`, else the first result of each node (up to `max`). */
export function headlineResults(all: readonly BenchResult[], max = 3): BenchResult[] {
  const results = all.filter((r) => !isUnsupported(r));
  const flagged = results.filter((r) => r.extras.headline === true);
  if (flagged.length) return flagged.slice(0, max);
  const first = results[0];
  if (!first) return [];
  const sameMetric = results.filter((r) => r.metric === first.metric);
  return (sameMetric.length > 1 ? sameMetric : results).slice(0, max);
}

/** The results a one-line headline shows: the flagged (else first) metric, one per node, up to three. */
function headlineSet(all: readonly BenchResult[]): BenchResult[] {
  const results = all.filter((r) => !isUnsupported(r));
  const first = results.find((r) => r.extras.headline === true) ?? results[0];
  if (!first) return [];
  return results.filter((r) => r.metric === first.metric && r.unit === first.unit).slice(0, 3);
}

/** One-line headline for tables and cards: the first metric, "412 TFLOPS", or per node "93.6 / 90.4 TFLOPS". */
export function headlineText(all: readonly BenchResult[]): string {
  const same = headlineSet(all);
  const first = same[0];
  if (!first) return '—';
  if (same.length < 2) return resultValue(first);
  return `${same.map((r) => (isWhole(r) ? formatWhole(r.value) : formatValue(r.value))).join(' / ')} ${first.unit}`;
}

/** What the headline number is, with its nodes in the same order: "Single core (Cortex-X925) · spark1 / spark2". */
export function headlineCaption(all: readonly BenchResult[]): string {
  const same = headlineSet(all);
  const first = same[0];
  if (!first) return '';
  const nodes = same.map((r) => r.node_id).filter((n): n is string => !!n);
  const m = modelledResults(same);
  const note = m ? `${m.nodes.length < same.length ? `${listNodes(m.nodes)} ` : ''}modelled on ${m.on}` : '';
  return [first.label, nodes.join(' / '), note].filter(Boolean).join(' · ');
}

/** Hover detail: each node's value, and the work unit when the payload names one ("sha256 + zlib …"). */
export function headlineDetail(all: readonly BenchResult[]): string {
  const same = headlineSet(all);
  const first = same[0];
  if (!first) return '';
  const values = same
    .map((r) => {
      const on = modelledOn(r.extras);
      return `${r.node_id ? `${r.node_id}: ` : ''}${valueWithUnit(r.value, r.unit)}${on ? ` (modelled on ${on})` : ''}`;
    })
    .join(', ');
  const work = typeof first.extras.workload === 'string' ? ` ${first.unit} = input bytes processed per second by ${first.extras.workload}.` : '';
  return `${first.label}. ${values}.${work}`;
}

export const MODELLED_MARK = '†';

/** Figures the demo modelled on other hardware instead of measuring them. */
export interface Modelled {
  /** The hardware they follow, as the demo names it: "GB10". */
  on: string;
  /** The nodes they were shown for, in run order. Never empty. */
  nodes: string[];
}

/** The demo's `modelled_on` key in a result's extras or a node's metadata; null means measured. */
export function modelledOn(bag: Record<string, unknown> | undefined): string | null {
  const on = bag?.modelled_on;
  return typeof on === 'string' ? on : null;
}

function modelledAmong(pairs: readonly (readonly [string, string | null])[]): Modelled | null {
  const hits = pairs.filter((p): p is readonly [string, string] => p[1] !== null);
  const first = hits[0];
  return first ? { on: first[1], nodes: [...new Set(hits.map(([n]) => n))] } : null;
}

/** The modelled rows among these, or null when every row was measured. */
export const modelledResults = (results: readonly BenchResult[]) => modelledAmong(results.map((r) => [r.node_id ?? 'cluster', modelledOn(r.extras)] as const));

/** Nodes whose state says their figures are modelled; null on run-list rows, which carry no states. */
export const modelledNodes = (run: Pick<BenchRun, 'nodes' | 'node_states'>) => modelledAmong(run.nodes.map((n) => [n, modelledOn(run.node_states?.[n]?.metadata)] as const));

/** "For ws1, token rates and timings are modelled on GB10, not measured." */
export const modelledNote = (m: Modelled, figures: string) => `For ${listNodes(m.nodes)}, ${figures} are modelled on ${m.on}, not measured.`;

export const MODELLED_FIGURES = {
  streams: 'token rates and timings',
  toolEval: 'timings and the Responsiveness and Deployability scores',
  scenario: 'timings',
} as const;

/** Which nodes' results had a baseline to compare with, and which had none ("cluster" for cluster-wide results). */
export function baselineCoverage(results: readonly BenchResult[]): { with: string[]; without: string[] } {
  const by = new Map<string, boolean>();
  for (const r of results) {
    if (isUnsupported(r)) continue;
    const n = r.node_id ?? 'cluster';
    by.set(n, (by.get(n) ?? false) || r.baseline != null);
  }
  const all = [...by.entries()];
  return { with: all.filter(([, b]) => b).map(([n]) => n), without: all.filter(([, b]) => !b).map(([n]) => n) };
}

/** "OpenAI-compatible · Qwen3-8B": the engine and model an LLM run measured, from its results' extras. */
export function servedModel(results: readonly BenchResult[]): string | null {
  // Two loopback clients can intentionally run different models. Each identity is
  // checked within its client before the share card combines their labels.
  const nodes = [...new Set(results.flatMap((r) => r.node_id && r.extras.model ? [r.node_id] : []))];
  if (nodes.length > 1) {
    const names = nodes.map((node) => servedParts(results.filter((r) => r.node_id === node)).join(' · '));
    if (new Set(names).size > 1) return names.map((name, i) => `${nodes[i]} · ${name}`).join(' / ');
    return names[0] || null;
  }
  const parts = servedParts(results);
  return parts.length ? parts.join(' · ') : null;
}

export function servedParts(results: readonly BenchResult[]): string[] {
  const client = measuredIdentity(results);
  if (!client.model) return [];
  return [client.engine, inferenceModelLabel(client)].filter((x): x is string => !!x);
}

interface InferenceModel {
  /** The actual request ID, retained for reruns and matching discovery even if the reply names another model. */
  model: string | null;
  engine: string | null;
  responseModel?: string;
  inconsistent?: boolean;
}

function measuredIdentity(results: readonly BenchResult[]): InferenceModel {
  const ex = results.find((r) => r.extras.requests !== undefined && typeof r.extras.model === 'string')?.extras
    ?? results.find((r) => typeof r.extras.model === 'string' && r.extras.model)?.extras;
  const model = typeof ex?.model === 'string' && ex.model.trim() ? ex.model : null;
  const engine = typeof ex?.engine === 'string' && ex.engine.trim() ? ex.engine : null;
  const response = ex?.response_model;
  // Current agents flag a change within a stream or sweep. Also check the identities on
  // separate level results so one good row cannot hide a different model on a later level.
  const inconsistent = results.some(({ extras: row }) => {
    if (row.response_model_inconsistent === true) return true;
    if (row.requests === undefined || typeof row.model !== 'string' || !row.model.trim()) return false;
    return row.model !== model || (row.response_model ?? row.model) !== (response ?? model);
  });
  if (inconsistent) return { model, engine, inconsistent: true };
  if (typeof response === 'string' && response.trim() && response !== model) return { model, engine, responseModel: response };
  return { model, engine };
}

/** Display only. The response name may be a model behind a request alias. */
export function inferenceModelLabel({ model, responseModel, inconsistent }: InferenceModel): string {
  if (!model) return 'Served model unavailable';
  if (inconsistent) return `${model} (inconsistent response models)`;
  return responseModel ? `${responseModel} (requested ${model})` : model;
}

/** A loopback URL can resolve to a different server and model on each benchmark client.
 * Preserve missing identities rather than assigning the first response to all the clients. */
export function inferenceClients(run: Pick<BenchRun, 'bench_id' | 'nodes' | 'results'>) {
  if (run.bench_id !== 'llm-inference') return [];
  return run.nodes.map((node) => {
    const results = run.results.filter((r) => r.node_id === node || (r.node_id === null && run.nodes.length === 1));
    return { node, ...measuredIdentity(results) };
  });
}

/** Benchmarks where one node acts on the other (source → target); the rest are symmetric. */
const DIRECTIONAL = new Set(['rdma-bw-lat']);

/** "spark1 → spark2" for a directional pair, else "spark1, spark2". */
export const nodesText = (benchId: string, nodes: readonly string[]) => nodes.join(DIRECTIONAL.has(benchId) && nodes.length === 2 ? ' → ' : ', ');

/** Worst delta vs baseline over the run's results, for the history table. */
export function baselineSummary(results: readonly BenchResult[], regressionPct: number): DeltaLook | null {
  let worst: DeltaLook | null = null;
  for (const r of results) {
    const d = resultDelta(r, regressionPct);
    if (!d) continue;
    const score = (x: DeltaLook) => (x.regression ? 2 : 0) + (x.tone === 'worse' ? 1 : 0) + Math.abs(x.pct) / 1000;
    if (!worst || score(d) > score(worst)) worst = d;
  }
  return worst;
}

// ------------------------------------------------------------------------------------------------ history & time

export interface HistoryFilters {
  bench: string;
  node: string;
  status: RunStatus | '';
  servedModel?: string;
}
export const NO_HISTORY_FILTERS: HistoryFilters = { bench: '', node: '', status: '' };

export function filterRuns(runs: readonly BenchRun[], f: HistoryFilters): BenchRun[] {
  return runs
    .filter((r) => (!f.bench || r.bench_id === f.bench) && (!f.node || r.nodes.includes(f.node))
      && (!f.status || r.status === f.status)
      && (!f.servedModel || inferenceClients(r).some((client) =>
        (client.model === f.servedModel || client.responseModel === f.servedModel) && (!f.node || client.node === f.node))))
    .sort((a, b) => b.created_ts - a.created_ts);
}

export const runDuration = (r: BenchRun): number | null => (r.started_ts != null && r.finished_ts != null ? Math.max(0, r.finished_ts - r.started_ts) : null);

/** "Tue 6 Oct, 14:20". */
export function formatDateTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const d = new Date(ts * 1000);
  if (!Number.isFinite(d.getTime())) return '—';
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Stopwatch style: "0:42", "12:05", "1:02:03". */
export function stopwatch(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
