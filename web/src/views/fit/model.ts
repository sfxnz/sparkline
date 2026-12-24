import type { Status } from '../../design/components/StatusPill';
import { DASH, formatBytes } from '../../lib/format';
import { ApiError } from '../../lib/api';
import { currentModelServers } from '../../lib/metrics';
import type { FitEstimate, FitRequest, FitVerdict, KvDtype, LookupFailure, ModelFacts, ModelShape, NodeBudget, NodeFit, Recipe, Sample, Serve } from '../../lib/types';
import { K } from './goals';

/** Bytes in the units a size is typed in: GiB as this page shows sizes, GB as Hugging Face lists a file's size. */
export const SIZE_UNITS = { GiB: 2 ** 30, GB: 1e9 } as const;
export type SizeUnit = keyof typeof SIZE_UNITS;

export const KV_DTYPES: readonly { value: KvDtype; label: string }[] = [
  { value: 'bf16', label: 'bf16 (2 bytes)' },
  { value: 'fp16', label: 'fp16 (2 bytes)' },
  { value: 'fp8', label: 'fp8 (1 byte)' },
];

export const VERDICTS: Record<FitVerdict, { status: Status; label: string }> = {
  fits: { status: 'healthy', label: 'Fits' },
  tight: { status: 'warning', label: 'Tight' },
  no: { status: 'critical', label: 'Does not fit' },
  unknown: { status: 'unknown', label: 'Unknown' },
};

/**
 * The size of the model's weight files. A size a lookup read carries the repo it was read from, so it cannot
 * exist apart from that repo: nothing holds a `repo` to put beside a size the user typed. A parameter count is
 * not a size: a quantised model keeps some layers at 16 bits, so its files are larger than its count times its
 * bits.
 */
export type DraftWeights = { from: 'lookup'; repo: string; bytes: number; upperBound: boolean } | { from: 'hand'; size: string; unit: SizeUnit };

/**
 * What sizes the KV cache, under the same rule: a shape a lookup read carries its repo, a typed one has none.
 * A looked-up shape also says whether its head size was read or worked out, which a typed one cannot be asked.
 */
export type DraftShape =
  | { from: 'lookup'; repo: string; layers: string; kvHeads: string; headDim: string; maxContext: number | null; headDimWorkedOut: boolean; hybrid?: ModelShape['hybrid'] }
  | { from: 'hand'; layers: string; kvHeads: string; headDim: string };

export interface Draft {
  repo: string;
  weights: DraftWeights;
  shape: DraftShape;
  context: string;
  streams: string;
  kvDtype: KvDtype;
}

export const EMPTY_DRAFT: Draft = {
  repo: '',
  weights: { from: 'hand', size: '', unit: 'GiB' },
  shape: { from: 'hand', layers: '', kvHeads: '', headDim: '' },
  context: '32768',
  streams: '1',
  kvDtype: 'bf16',
};

/**
 * Fill the form with what a lookup of `repo` read: the whole model, the shape alone, or nothing. Both the
 * size and the shape are replaced by what this lookup read, or by nothing: no value of an earlier lookup and
 * nothing typed before can stay under the new repo's name. A size comes only with the shape it belongs to,
 * because only a full answer holds one. The context length is the user's and is left alone.
 */
export function fromLookup(draft: Draft, repo: string, read: ModelFacts | ModelShape | null): Draft {
  return {
    ...draft,
    weights: read && 'weights_bytes' in read ? { from: 'lookup', repo, bytes: read.weights_bytes, upperBound: read.weights_upper_bound } : EMPTY_DRAFT.weights,
    shape: read
      ? { from: 'lookup', repo, layers: String(read.num_layers), kvHeads: String(read.num_kv_heads), headDim: String(read.head_dim), maxContext: read.max_context, headDimWorkedOut: read.head_dim_worked_out, ...(read.hybrid ? { hybrid: read.hybrid } : {}) }
      : EMPTY_DRAFT.shape,
  };
}

/**
 * The repo each part of the model was read from, or null for a part typed by hand. Each part answers for
 * itself: retyping the shape does not make a size the console read a typed one, and the other way round.
 */
export interface ReadFrom {
  size: string | null;
  shape: string | null;
}

export const readFrom = ({ weights, shape }: Draft): ReadFrom => ({
  size: weights.from === 'lookup' ? weights.repo : null,
  shape: shape.from === 'lookup' ? shape.repo : null,
});

/** The longest context the looked-up model supports, when a lookup read the shape. */
export const maxContextOf = (draft: Draft) => (draft.shape.from === 'lookup' ? draft.shape.maxContext : null);

/** Whether the head size on the form is one a lookup worked out, as hidden_size divided by num_attention_heads, and did not read. */
export const headDimWorkedOut = (draft: Draft) => draft.shape.from === 'lookup' && draft.shape.headDimWorkedOut;

export const WORKED_OUT = 'worked out as hidden_size divided by num_attention_heads';

/**
 * What a lookup the console made and refused still read: its shape, or none. Null when the error is no refusal
 * of a lookup, because none was made: the lookup is turned off, the text is not of the form owner/name, or the
 * console did not answer. The console answers a lookup it refused with 502 and a problem, and nothing else that way.
 */
export function refusalOf(err: unknown): { shape: ModelShape | null } | null {
  if (!(err instanceof ApiError) || err.status !== 502) return null;
  try {
    const body = JSON.parse(err.body) as Partial<LookupFailure> | null;
    return body?.problem ? { shape: body.shape ?? null } : null;
  } catch {
    return null;
  }
}

const SUFFIX = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };
const CONTEXT_SUFFIX = { ...SUFFIX, k: K };

function scaledCount(text: string, suffix: Record<string, number>): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmbt])?$/i.exec(text.trim().replace(/[,_]/g, ''));
  if (!m) return null;
  const raw = Number(m[1]) * (suffix[m[2]?.toLowerCase() ?? ''] ?? 1);
  if (!Number.isFinite(raw) || Math.abs(raw - Math.round(raw)) > 1e-6) return null;
  const n = Math.round(raw);
  return n > 0 && Number.isSafeInteger(n) ? n : null;
}

/** Model card counts use decimal suffixes. Context K matches the coding plan and presets. */
export const parseCount = (text: string) => scaledCount(text, SUFFIX);
export const parseContext = (text: string) => scaledCount(text, CONTEXT_SUFFIX);

/** A size as typed, in bytes: a plain number above 0 such as "9.98". A unit in the text is refused, so it cannot disagree with the one chosen. */
export function parseSize(text: string, unit: SizeUnit): number | null {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const bytes = Math.round(Number(t) * SIZE_UNITS[unit]);
  return bytes > 0 && Number.isSafeInteger(bytes) ? bytes : null;
}

export function parseStreams(text: string): number | null {
  const n = Number(text);
  return /^\d+$/.test(text.trim()) && n >= 1 && n <= 32 ? n : null;
}

export type DraftErrors = Partial<Record<'layers' | 'kvHeads' | 'headDim' | 'context' | 'streams' | 'size', string>>;

export function toRequest(draft: Draft): { ok: true; request: FitRequest } | { ok: false; errors: DraftErrors } {
  const errors: DraftErrors = {};
  const need = (key: keyof DraftErrors, text: string): number => {
    const n = key === 'context' ? parseContext(text) : parseCount(text);
    if (n === null) errors[key] = 'Enter a whole number above 0';
    return n ?? 0;
  };
  const w = draft.weights;
  const typed = w.from === 'hand' ? parseSize(w.size, w.unit) : null;
  if (w.from === 'hand' && typed === null) errors.size = 'Enter a size above 0, for example 9.98';
  const streams = parseStreams(draft.streams);
  if (streams === null) errors.streams = 'Enter a whole number from 1 to 32';
  const context = need('context', draft.context);
  if (streams !== null && !Number.isSafeInteger(context * streams)) errors.context = 'Enter a smaller context length';
  const from = readFrom(draft);
  const request: FitRequest = {
    facts: {
      // Both parts come from one lookup when both are a lookup's, because a lookup replaces both.
      repo: from.shape !== null ? from.size : null,
      weights_bytes: w.from === 'lookup' ? w.bytes : (typed ?? 0),
      weights_upper_bound: w.from === 'lookup' && w.upperBound,
      num_layers: need('layers', draft.shape.layers),
      num_kv_heads: need('kvHeads', draft.shape.kvHeads),
      head_dim: need('headDim', draft.shape.headDim),
      max_context: maxContextOf(draft),
      head_dim_worked_out: headDimWorkedOut(draft),
      ...(draft.shape.from === 'lookup' && draft.shape.hybrid ? { hybrid: draft.shape.hybrid } : {}),
    },
    context_tokens: context,
    ...(streams !== null && streams > 1 ? { streams } : {}),
    kv_dtype: draft.kvDtype,
  };
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, request };
}

export const rangeText = (est: FitEstimate) => `${formatBytes(est.total_low)} to ${formatBytes(est.total_high)}`;

export function budgetText(b: NodeBudget): { value: string; detail: string } {
  switch (b.kind) {
    case 'unified':
      return { value: formatBytes(b.bytes), detail: `${formatBytes(b.available)} available, ${formatBytes(b.headroom)} kept free` };
    case 'gpu':
      return { value: formatBytes(b.bytes), detail: `Free on GPU ${b.gpu_index} (${b.gpu_name}). Single-GPU fit` };
    case 'unknown':
      return { value: DASH, detail: b.reason };
  }
}

export const hasNvidiaUnifiedMemory = (nodes: readonly NodeFit[]) => nodes.some((n) => n.budget.kind === 'unified' && n.budget.gpu_vendor === 'nvidia');

export interface HeadroomBar {
  /** Percentage of node budget consumed at total_high, clamped 4..100 for bar width. */
  pct: number;
  /** Unclamped percentage of node budget needed (e.g. 42 or 198). */
  usedPct: number;
  tone: 'ok' | 'warn' | 'crit';
}

export function headroomBar(budget: NodeBudget, estimate: FitEstimate, verdict: FitVerdict): HeadroomBar | null {
  if (budget.kind === 'unknown' || budget.bytes <= 0) return null;
  const usedPct = Math.round((estimate.total_high / budget.bytes) * 100);
  const pct = Math.min(100, Math.max(4, usedPct));
  const tone = verdict === 'fits' ? 'ok' : verdict === 'tight' ? 'warn' : 'crit';
  return { pct, usedPct, tone };
}

export interface FitPreset {
  repo: string;
  source: string;
  nodeId: string | null;
  contextLen: number | null;
}

const HF_REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const ACTIVE_SERVE = new Set(['starting', 'serving', 'stopping']);

export function collectFitPresets(input: {
  order: readonly string[];
  latestByNode: (nodeId: string) => Sample | null;
  serves: Readonly<Record<string, Serve>>;
  recipes: readonly Recipe[];
  focusNode?: string | null;
}): FitPreset[] {
  const byRepo = new Map<string, FitPreset>();
  const orderedNodes = input.focusNode
    ? [input.focusNode, ...input.order.filter((id) => id !== input.focusNode)]
    : input.order;

  for (const nodeId of orderedNodes) {
    const sample = input.latestByNode(nodeId);
    for (const srv of currentModelServers(sample)) {
      if (srv.state === 'down') continue;
      for (const m of srv.models) {
        if (m.id_shortened !== false) continue;
        const repo = m.name;
        if (!HF_REPO_RE.test(repo) || byRepo.has(repo)) continue;
        byRepo.set(repo, {
          repo,
          source: `Running on ${nodeId}`,
          nodeId,
          contextLen: m.context_len ?? null,
        });
      }
    }
  }

  const activeRecipeRepos = new Set<string>();
  for (const s of Object.values(input.serves)) {
    if (ACTIVE_SERVE.has(s.status)) activeRecipeRepos.add(s.repo);
  }
  const sortedRecipes = [...input.recipes].sort((a, b) => {
    const aActive = activeRecipeRepos.has(a.repo) ? 0 : 1;
    const bActive = activeRecipeRepos.has(b.repo) ? 0 : 1;
    return aActive - bActive;
  });

  for (const r of sortedRecipes) {
    const isServing = activeRecipeRepos.has(r.repo);
    for (const model of r.models) {
      const repo = model.trim();
      if (!HF_REPO_RE.test(repo) || byRepo.has(repo)) continue;
      byRepo.set(repo, {
        repo,
        source: isServing ? `Serving: ${r.name ?? r.repo}` : `Recipe: ${r.name ?? r.repo}`,
        nodeId: null,
        contextLen: null,
      });
    }
  }

  return [...byRepo.values()].slice(0, 8);
}

/** True when two parsed FitRequests ask the console for the exact same calculation. */
export function sameRequest(a: FitRequest, b: FitRequest): boolean {
  return (
    a.context_tokens === b.context_tokens &&
    (a.streams ?? 1) === (b.streams ?? 1) &&
    a.kv_dtype === b.kv_dtype &&
    a.facts.repo === b.facts.repo &&
    a.facts.weights_bytes === b.facts.weights_bytes &&
    a.facts.weights_upper_bound === b.facts.weights_upper_bound &&
    a.facts.num_layers === b.facts.num_layers &&
    a.facts.num_kv_heads === b.facts.num_kv_heads &&
    a.facts.head_dim === b.facts.head_dim &&
    a.facts.hybrid?.attention_layers === b.facts.hybrid?.attention_layers &&
    a.facts.hybrid?.state_bytes_per_stream === b.facts.hybrid?.state_bytes_per_stream &&
    a.facts.max_context === b.facts.max_context &&
    a.facts.head_dim_worked_out === b.facts.head_dim_worked_out
  );
}
