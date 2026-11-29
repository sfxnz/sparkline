// Parameter defaults, form conversion, validation, duration estimates and GPU selection.
import type { BenchParam, BenchRun, BenchSpec, GpuOption } from '../../../lib/types';
import { formatValue, listNodes } from './format';
import { nodeMeta } from './meta';

export type ParamValue = number | string | boolean | string[];
export type ParamValues = Record<string, ParamValue>;
/** What the form holds: numbers as typed text, so a half-typed value is never coerced. */
export type FormValue = string | boolean | string[];
export type FormValues = Record<string, FormValue>;

export const MODEL_RE = /^[\w.\-/:]{1,200}$/;

function defaultOf(p: BenchParam): ParamValue {
  const d = p.default;
  switch (p.type) {
    case 'int':
    case 'float':
      return typeof d === 'number' ? d : (p.min ?? 0);
    case 'bool':
      return d === true;
    case 'multi':
      return Array.isArray(d) ? d.filter((x): x is string => typeof x === 'string') : [];
    case 'enum':
      return typeof d === 'string' ? d : (p.choices?.[0] ?? '');
    default:
      return typeof d === 'string' ? d : d == null ? '' : JSON.stringify(d);
  }
}

export function defaultParams(spec: BenchSpec): ParamValues {
  return Object.fromEntries(spec.params.map((p) => [p.name, defaultOf(p)]));
}

export function toForm(spec: BenchSpec, values: ParamValues = defaultParams(spec)): FormValues {
  return Object.fromEntries(
    spec.params.map((p) => {
      const v = values[p.name] ?? defaultOf(p);
      return [p.name, typeof v === 'number' ? String(v) : v];
    }),
  );
}

const isUrlParam = (p: BenchParam) => /url/i.test(p.name);

/** Mirrors the agent's check: an IP literal on the LAN (RFC 1918, IPv6 ULA) or loopback, or "localhost". Link-local,
 * CGNAT/Tailscale (100.64/10), public addresses and DNS names are refused. */
export function isLanHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (v4.slice(1).some((x) => Number(x) > 255)) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (h.includes(':')) return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h); // loopback, ULA fc00::/7
  return false;
}

export const isModelParam = (p: BenchParam) => /^model(_name)?$/i.test(p.name);

const formatParamRange = (p: BenchParam) => {
  const u = p.unit ? ` ${p.unit}` : '';
  if (p.min != null && p.max != null) return `between ${p.min} and ${p.max}${u}`;
  if (p.min != null) return `at least ${p.min}${u}`;
  return `at most ${p.max ?? ''}${u}`;
};

/** Validate the form against each BenchParam. Returns parsed values when every field is valid, plus `partial` with
 * defaults substituted for any invalid/half-typed field (for live duration estimation without O(P²) re-validation). */
export function validateParams(
  spec: BenchSpec,
  form: FormValues,
): { values: ParamValues | null; partial: ParamValues; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const values: ParamValues = {};
  const partial: ParamValues = {};
  // Compute defaults once outside the loop (avoids O(P²) toForm calls).
  const defaults = toForm(spec);
  for (const p of spec.params) {
    const raw = form[p.name] ?? defaults[p.name];
    const fallback = defaultOf(p);
    switch (p.type) {
      case 'int':
      case 'float': {
        const text = typeof raw === 'string' ? raw.trim().replace(',', '.') : '';
        const n = Number(text);
        if (!text || !Number.isFinite(n)) {
          errors[p.name] = p.type === 'int' ? 'Enter a whole number' : 'Enter a number';
          partial[p.name] = fallback;
        } else if (p.type === 'int' && !Number.isInteger(n)) {
          errors[p.name] = 'Enter a whole number';
          partial[p.name] = fallback;
        } else if ((p.min != null && n < p.min) || (p.max != null && n > p.max)) {
          errors[p.name] = `Must be ${formatParamRange(p)}`;
          partial[p.name] = fallback;
        } else {
          values[p.name] = n;
          partial[p.name] = n;
        }
        break;
      }
      case 'bool': {
        const b = raw === true;
        values[p.name] = b;
        partial[p.name] = b;
        break;
      }
      case 'enum':
        if (typeof raw === 'string' && (p.choices ?? []).includes(raw)) {
          values[p.name] = raw;
          partial[p.name] = raw;
        } else {
          errors[p.name] = 'Choose one of the options';
          partial[p.name] = fallback;
        }
        break;
      case 'multi': {
        const list = Array.isArray(raw) ? raw.filter((x) => (p.choices ?? []).includes(x)) : [];
        if (!list.length) {
          errors[p.name] = 'Choose at least one';
          partial[p.name] = fallback;
        } else {
          // Keep the catalog's order, whatever order they were ticked in.
          const ordered = (p.choices ?? []).filter((c) => list.includes(c));
          values[p.name] = ordered;
          partial[p.name] = ordered;
        }
        break;
      }
      default: {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (isUrlParam(p)) {
          let url: URL | null = null;
          try {
            url = new URL(text);
          } catch {
            url = null;
          }
          if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
            errors[p.name] = 'Enter an http:// or https:// address';
            partial[p.name] = fallback;
          } else if (!isLanHost(url.hostname)) {
            errors[p.name] = 'Use a LAN or loopback IP address (like http://192.168.1.11:8000) or localhost';
            partial[p.name] = fallback;
          } else {
            values[p.name] = text;
            partial[p.name] = text;
          }
        } else if (isModelParam(p) && text && !MODEL_RE.test(text)) { // empty: the agent picks the first served model
          errors[p.name] = 'Letters, digits and . _ - / : only (up to 200)';
          partial[p.name] = fallback;
        } else if (text.length > 200) {
          errors[p.name] = 'At most 200 characters';
          partial[p.name] = fallback;
        } else {
          values[p.name] = text;
          partial[p.name] = text;
        }
      }
    }
  }
  return { values: Object.keys(errors).length ? null : values, partial, errors };
}

const DURATION_NAME = /(duration|seconds|minutes|_s$|_min$|^time$|soak)/i;
const COUNT_NAME = /(iter|repeat|runs|count|trials|samples|requests|prompts|max_tokens|output_tokens|passes)/i;

function secondsOf(value: number, p: BenchParam): number {
  const u = (p.unit ?? '').toLowerCase();
  if (u === 'min' || u === 'minutes' || /min/i.test(p.name)) return value * 60;
  if (u === 'h' || u === 'hours') return value * 3600;
  return value;
}

const isDurationParam = (p: BenchParam) => /^(s|sec|seconds|min|minutes|h|hours)$/i.test(p.unit ?? '') || DURATION_NAME.test(p.name);

/** Concurrency levels of an llm-inference run, like the agent: [concurrency], or when sweeping the powers of two
 * below it followed by concurrency itself (32 -> 1, 2, 4, 8, 16, 32; 24 -> 1, 2, 4, 8, 16, 24). */
export function llmLevels(concurrency: number, sweep: boolean): number[] {
  const c = Math.max(1, Math.floor(concurrency));
  const below: number[] = [];
  if (sweep) for (let l = 1; l < c; l *= 2) below.push(l);
  return [...below, c];
}

/** The agent's llm-inference estimate (est_llm), term for term: 5 s, plus for every request wave (each level runs
 * max(requests, level) requests, `level` at a time) 0.5 s, the prompt at 2000 tokens/s and the output at 20 tokens/s. */
function llmSeconds(v: Partial<ParamValues>): number {
  const n = (k: string, d: number) => {
    const x = v[k];
    return typeof x === 'number' ? x : d;
  };
  const requests = n('requests', 8);
  const waves = llmLevels(n('concurrency', 1), v.sweep === true).reduce((sum, l) => sum + Math.ceil(Math.max(requests, l) / l), 0);
  return 5 + waves * (0.5 + n('prompt_tokens', 512) / 2000 + n('max_tokens', 128) / 20);
}

/** The agent's llm-showcase estimate (est_showcase), term for term: 5 s, plus the output at 20 tokens/s for every
 * wave of 4 streams. */
function showcaseSeconds(v: Partial<ParamValues>): number {
  const n = (k: string, d: number) => {
    const x = v[k];
    return typeof x === 'number' ? x : d;
  };
  return 5.0 + (n('max_tokens', 512) / 20) * Math.ceil(n('streams', 4) / 4);
}

/** tool-eval-bench scenarios per suite: [standard, Hard Mode]. On a Spark a standard scenario takes about 24 s and a
 * Hard Mode one about 36 s, after about 10 s of preflight. */
const TOOL_EVAL_SUITES: Record<string, readonly [number, number]> = { core: [15, 0], standard: [69, 0], hard: [0, 28], all: [69, 28] };
const toolEvalSeconds = (suite: ParamValue | undefined) => {
  const [standard, hard] = TOOL_EVAL_SUITES[String(suite)] ?? [0, 0];
  return 10 + standard * 24 + hard * 36;
};

/**
 * Live duration estimate for the chosen parameters, from the catalog's estimate for the defaults: a duration
 * parameter adds its difference from the default; a count parameter, or a multi-select, scales the rest.
 * llm-inference and llm-showcase use the agent's own formulas (their job timeouts are based on them); tool-eval scales
 * by its suite.
 */
export function estimateDuration(spec: BenchSpec, values: Partial<ParamValues>): number {
  if (spec.id === 'llm-inference') return llmSeconds({ ...defaultParams(spec), ...values });
  if (spec.id === 'llm-showcase') return showcaseSeconds({ ...defaultParams(spec), ...values });
  let extra = 0;
  let factor = 1;
  for (const p of spec.params) {
    const v = values[p.name];
    const d = defaultOf(p);
    if ((p.type === 'int' || p.type === 'float') && typeof v === 'number' && typeof d === 'number') {
      if (isDurationParam(p)) extra += secondsOf(v, p) - secondsOf(d, p);
      else if (COUNT_NAME.test(p.name) && d > 0) factor *= v / d;
    } else if (p.type === 'multi' && Array.isArray(v) && Array.isArray(d)) {
      factor *= Math.max(1, v.length) / Math.max(1, d.length);
    }
  }
  if (spec.id === 'tool-eval') {
    const suite = defaultParams(spec).suite;
    factor *= toolEvalSeconds(values.suite ?? suite) / toolEvalSeconds(suite);
  }
  return Math.max(1, (spec.est_duration_s + extra) * factor);
}

export const unestimated = (spec: Pick<BenchSpec, 'no_estimate'>, nodes: readonly string[]): string[] => nodes.filter((n) => spec.no_estimate?.includes(n));

export const estimateOn = (spec: BenchSpec, nodes: readonly string[], values: Partial<ParamValues>): number | null =>
  unestimated(spec, nodes).length ? null : estimateDuration(spec, values);

export const notDgxSpark = (nodes: readonly string[]) => `${listNodes(nodes)} ${nodes.length === 1 ? 'is not a DGX Spark' : 'are not DGX Sparks'}`;

const CHOICE_TEXT: Record<string, string> = {
  both: 'Both',
  gpu: 'GPU',
  cpu: 'CPU',
  tensor: 'Per-tensor',
  row: 'Per-row',
  bw: 'Bandwidth',
  lat: 'Latency',
  chat: 'Chat',
  completions: 'Completions',
  seq_write: 'Sequential write',
  seq_read: 'Sequential read',
  rand_read: 'Random read',
  rand_write: 'Random write',
  core: 'Core 15',
  standard: 'Standard 69',
  hard: 'Hard Mode 28',
  all: 'All 97',
  text: 'Text',
  structural: 'Structural',
  mixed: 'Mixed',
};

/** 4096 -> "4 KiB", 1048576 -> "1 MiB". */
const binaryBytes = (n: number) => (n >= 2 ** 20 && n % 2 ** 20 === 0 ? `${n / 2 ** 20} MiB` : n >= 1024 && n % 1024 === 0 ? `${n / 1024} KiB` : `${n} B`);

/** An enum/multi choice as people read it: "BF16", "Per-tensor", "Rail A", "64 KiB", "1024 MiB". */
export function choiceLabel(c: string, p?: BenchParam): string {
  if (p?.unit === 'B' && /^\d+$/.test(c)) return binaryBytes(Number(c));
  if (p && /^rails?$/.test(p.name) && /^[A-Z]$/.test(c)) return `Rail ${c}`;
  const known = CHOICE_TEXT[c];
  if (known) return known;
  if (/^[a-z]+\d+$/.test(c)) return c.toUpperCase(); // short codes read in capitals: "bf16" -> "BF16"
  const text = c.replaceAll('_', ' ');
  return p?.unit ? `${text} ${p.unit}` : text;
}

/** "BF16, FP8", "16384", "on" — a parameter value as people read it. */
export function paramText(p: BenchParam | undefined, v: unknown): string {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? choiceLabel(x, p) : String(x))).join(', ');
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (v === '' && p && isModelParam(p)) return 'First served model';
  if (typeof v === 'string' && p?.type === 'enum') return choiceLabel(v, p);
  if (v == null || v === '') return '—';
  const s = typeof v === 'number' ? (Number.isInteger(v) ? v.toLocaleString('en-US') : formatValue(v)) : typeof v === 'string' ? v : JSON.stringify(v);
  return p?.unit ? `${s} ${p.unit}` : s;
}

export function paramParts(spec: BenchSpec | undefined, params: Record<string, unknown>, max = 3): string[] {
  if (!spec) {
    const raw = Object.entries(params).slice(0, max).map(([k, v]) => `${k} ${paramText(undefined, v)}`);
    return raw.length ? raw : ['Default parameters'];
  }
  const defaults = defaultParams(spec);
  const changed = spec.params.filter((p) => p.name in params && JSON.stringify(params[p.name]) !== JSON.stringify(defaults[p.name]));
  if (!changed.length) return ['Default parameters'];
  return changed.slice(0, max).map((p) => {
    const text = paramText(p, params[p.name]);
    // A value that already names itself ("Rail B") is not prefixed with its label again ("Rail Rail B").
    return text.toLowerCase().startsWith(`${p.label.toLowerCase()} `) ? text : `${p.label} ${text}`;
  });
}

/** Short summary of the params that differ from the defaults ("BF16, FP8 · 16384"), or "Default parameters". */
export const paramsSummary = (spec: BenchSpec | undefined, params: Record<string, unknown>, max = 3): string => paramParts(spec, params, max).join(' · ');

export type GpuIndex = Readonly<Record<string, number>>;

export const gpuOptions = (spec: Pick<BenchSpec, 'gpu_options'>, node: string): readonly GpuOption[] => spec.gpu_options?.[node] ?? [];

export const usesGpu = (spec: Pick<BenchSpec, 'id'>, values: Partial<ParamValues>): boolean => spec.id !== 'mem-bandwidth' || values.side !== 'cpu';

export function gpuPick(spec: Pick<BenchSpec, 'gpu_options'>, nodes: readonly string[], prev: GpuIndex = {}): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of nodes) {
    const usable = gpuOptions(spec, n).filter((o) => !o.problem);
    const pick = usable.find((o) => o.index === prev[n]) ?? usable[0];
    if (pick) out[n] = pick.index;
  }
  return out;
}

export const runGpu = (run: Pick<BenchRun, 'gpu_index'>, node: string): number | undefined => run.gpu_index?.[node];

export function runGpuParts(run: Pick<BenchRun, 'gpu_index' | 'nodes' | 'metadata' | 'node_states'>): string[] {
  const meta = nodeMeta(run);
  return run.nodes.flatMap((n) => {
    const index = runGpu(run, n);
    if (index === undefined) return [];
    const name = meta[n]?.gpu_name;
    const gpu = run.nodes.length > 1 ? `${n} GPU ${index}` : `GPU ${index}`;
    return typeof name === 'string' && name ? [gpu, name] : [gpu];
  });
}
