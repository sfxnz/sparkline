// Run metadata ordering, labels, value formatting and log assembly.
import { formatBytes, formatDuration, formatFreq, formatPercent, formatTemp, formatWatts } from '../../../lib/format';
import { decodeThrottle } from '../../../lib/throttle';
import type { BenchRun } from '../../../lib/types';
import { formatDateTime, formatValue } from './format';
import { isObj, type JsonObj } from './json';

const META_WORDS: Record<string, string> = { cuda: 'CUDA', gpu: 'GPU', nvml: 'NVML', sm: 'SM', mhz: 'MHz', sha: 'SHA', git: 'Git', id: 'ID', uuid: 'UUID', ts: 'time', os: 'OS', cpu: 'CPU', ip: 'IP', url: 'URL', tflops: 'TFLOPS' };

/** Labels for the telemetry snapshot keys agents record at the start and end of a run. */
const META_LABELS: Record<string, string> = {
  suite_git: 'Suite commit',
  suite_git_dirty: 'Suite has local changes',
  suite_sha256: 'Suite checksum (SHA-256)',
  gpu_cc: 'GPU compute capability',
  role: 'Role',
  start: 'At start',
  end: 'At end',
  est_duration_s: 'Estimated duration',
  timeout_s: 'Timeout',
  started_ts: 'Started',
  finished_ts: 'Finished',
  ts: 'Time',
  mem_used: 'Memory used',
  mem_gpu: 'GPU memory',
  sm_mhz: 'SM clock',
  temp_c: 'GPU temp',
  gpu_c: 'GPU temp',
  power_w: 'GPU power',
  util: 'GPU util',
  throttle_mask: 'Throttling',
};

/** "sm_mhz_start" -> "SM MHz start"; "suite_git" -> "Suite Git". */
export function metaLabel(key: string): string {
  const known = META_LABELS[key];
  if (known) return known;
  const words = key.split(/[_\s.]+/).filter(Boolean).map((w) => META_WORDS[w.toLowerCase()] ?? w);
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Known metadata first (driver, CUDA, GPU, image, suite), then the rest in their own order. */
export const META_ORDER = ['hostname', 'driver', 'cuda', 'nvml', 'gpu', 'gpu_index', 'gpu_name', 'gpu_uuid', 'image', 'suite_git', 'suite_sha', 'git_sha', 'agent_version', 'engine', 'runner'];

export function orderedMeta(meta: Record<string, unknown>): [string, unknown][] {
  const rank = (k: string) => {
    const i = META_ORDER.indexOf(k);
    return i < 0 ? META_ORDER.length : i;
  };
  return Object.entries(meta).sort((a, b) => rank(a[0]) - rank(b[0]));
}

/** Metadata per node: the console's run.metadata.nodes, else each agent's own, else the flat metadata. */
export function nodeMeta(run: Pick<BenchRun, 'metadata' | 'nodes' | 'node_states'>): Record<string, JsonObj> {
  // In the run's node order: a live run's node_states arrive in whatever order the agents first reported.
  const rank = (n: string) => (run.nodes.includes(n) ? run.nodes.indexOf(n) : run.nodes.length);
  const inRunOrder = (entries: [string, JsonObj][]) => Object.fromEntries(entries.sort((a, b) => rank(a[0]) - rank(b[0])));
  const nodes = run.metadata.nodes;
  if (isObj(nodes) && Object.values(nodes).some(isObj)) return inRunOrder(Object.entries(nodes).filter((e): e is [string, JsonObj] => isObj(e[1])));
  const fromAgents = Object.entries(run.node_states ?? {}).filter(([, st]) => Object.keys(st.metadata).length);
  if (fromAgents.length) return inRunOrder(fromAgents.map(([n, st]) => [n, st.metadata]));
  const flat = Object.fromEntries(Object.entries(run.metadata).filter(([k]) => k !== 'nodes' && k !== 'bench_name'));
  return Object.keys(flat).length ? Object.fromEntries(run.nodes.slice(0, 1).map((n) => [n, flat])) : {};
}

/** The run's log: the console saves it when the run ends; until then, each agent's live tail, prefixed the same way. */
export function runLog(run: Pick<BenchRun, 'log_tail' | 'nodes' | 'node_states'>): string[] {
  if (run.log_tail.length) return run.log_tail;
  return run.nodes.flatMap((n) => (run.node_states?.[n]?.log_tail ?? []).map((line) => `[${n}] ${line}`));
}

/** Driver / CUDA / GPU of a run (the first node that reports each). */
export function runFacts(run: Pick<BenchRun, 'metadata' | 'nodes' | 'node_states'>): { driver?: string; cuda?: string; gpu?: string } {
  const all = Object.values(nodeMeta(run));
  const get = (...keys: string[]) => {
    for (const m of all) for (const k of keys) if (typeof m[k] === 'string' || typeof m[k] === 'number') return String(m[k]);
    return undefined;
  };
  return { driver: get('driver', 'driver_version'), cuda: get('cuda', 'cuda_version'), gpu: get('gpu', 'gpu_name') };
}

/** A metadata value as text, with units read from its key ("sm_mhz" -> "2.10 GHz", "gpu_c" -> "61 °C"). */
const ROLE_TEXT: Record<string, string> = { single: 'Single node', rank: 'NCCL rank', server: 'Server', client: 'Client' };

export function metaText(key: string, value: unknown): string {
  if (value == null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (key === 'role' && typeof value === 'string') return ROLE_TEXT[value] ?? value;
  if (typeof value === 'number') {
    if (/_s$/.test(key)) return formatDuration(value);
    if (key === 'ts' || key.endsWith('_ts')) {
      if (!Number.isFinite(value)) return '—';
      const d = new Date(value * 1000);
      if (!Number.isFinite(d.getTime())) return '—';
      return `${formatDateTime(value)}:${String(d.getSeconds()).padStart(2, '0')}`;
    }
    if (/^mem|bytes$/i.test(key)) return formatBytes(value);
    if (/(_w|power)$/i.test(key)) return formatWatts(value);
    if (key === 'util' || key.endsWith('_pct')) return formatPercent(value);
    if (key === 'throttle_mask') return decodeThrottle(value).map((r) => r.title).join(', ') || 'None';
    if (/mhz/i.test(key)) return formatFreq(value);
    if (/(_c|temp)$/i.test(key) || /temp_c/i.test(key)) return formatTemp(value);
    return Number.isInteger(value) ? value.toLocaleString('en-US') : formatValue(value); // counts stay whole
  }
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((v) => metaText(key, v)).join(', ');
  if (isObj(value)) {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0]) return metaText(entries[0][0], entries[0][1]);
    return entries.map(([k, v]) => `${metaLabel(k)} ${metaText(k, v)}`).join(' · ');
  }
  return JSON.stringify(value);
}
