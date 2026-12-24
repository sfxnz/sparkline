import type { ServingProfile } from '../../lib/types';
import type { EngineReport } from './engineReport';
import { tokens } from './goals';
import { parseSize } from './model';

export type CacheLimits = Omit<ServingProfile, 'ranks' | 'bytes_per_rank'>;

export const EMPTY_ENGINE = {
  memory: '', context: '', sequences: '', pool: '', partitions: '1', block: '1', ranks: '1', whole: false,
};
export type EngineForm = typeof EMPTY_ENGINE;

export function fromEngineReport(report: EngineReport): EngineForm {
  // A different boot invalidates every previously entered number, especially the per-rank reserve.
  const value = (n?: number) => n === undefined ? '' : String(n);
  return {
    memory: '', ranks: value(report.ranks), context: value(report.context), sequences: value(report.sequences),
    pool: value(report.pool), whole: report.wholeWindows,
    partitions: report.wholeWindows ? '1' : value(report.partitions), block: report.wholeWindows ? '1' : value(report.block),
  };
}

export function cacheLimits(form: EngineForm): CacheLimits | null {
  const integer = (text: string) => /^\d+$/.test(text.trim()) && Number(text) <= 65536 ? Number(text) : 0;
  const limits = {
    context_tokens: tokens(form.context), max_sequences: integer(form.sequences),
    pool_tokens: tokens(form.pool, 2 ** 40), partitions: form.whole ? 1 : integer(form.partitions),
    block_tokens: form.whole ? 1 : integer(form.block),
  };
  if (!Object.values(limits).every((n) => n > 0)) return null;
  return form.whole ? { ...limits, whole_windows: true } : limits;
}

export function servingProfile(form: EngineForm): ServingProfile | null {
  const cache = cacheLimits(form);
  const ranks = Number(form.ranks);
  const bytes = parseSize(form.memory, 'GiB');
  if (!cache || (ranks !== 1 && ranks !== 2) || !bytes) return null;
  return { ...cache, ranks, bytes_per_rank: bytes };
}

/** Mirror ServingProfile.window for an existing, already allocated pool. */
export function perAgent(p: CacheLimits, agents: number) {
  if (agents > p.max_sequences || agents <= 0) return 0;
  if (p.whole_windows) return agents * p.context_tokens <= p.pool_tokens ? p.context_tokens : 0;
  const blocks = Math.floor(p.pool_tokens / p.partitions / p.block_tokens);
  return Math.min(p.context_tokens, Math.floor(blocks / Math.ceil(agents / p.partitions)) * p.block_tokens);
}
