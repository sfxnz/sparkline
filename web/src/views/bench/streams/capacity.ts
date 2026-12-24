import type { CapacityTargets } from '../../../lib/prefs';
import type { RunStatus } from '../../../lib/types';
import { VALIDATION_MIN } from '../llmWorkload';
import type { LevelStats } from './model';

export function smallSample(row: LevelStats): boolean {
  return (row.ok !== null && row.ok < VALIDATION_MIN) ||
    (row.decode_samples !== null && row.decode_samples < VALIDATION_MIN);
}

/** Badges shared by run and comparison views. No sample count implies statistical confidence. */
export function capacityEvidence(row: LevelStats): string[] {
  const labels = [];
  if (smallSample(row)) labels.push('Quick estimate');
  if (row.decode_samples === null) labels.push('Unknown sample count');
  if (row.completion_tokens_source === 'simulated') labels.push('Simulated');
  else if (row.completion_tokens_source !== 'usage') labels.push('Estimated rate');
  return labels;
}

/** Each level is independent. Never interpolate between measurements or assume a monotonic curve. */
export interface LevelCheck {
  state: 'match' | 'miss' | 'unknown';
  reason: string;
}

export function checkLevel(row: LevelStats, requestsPerLevel: number, targets: CapacityTargets): LevelCheck {
  const { ok, failed, requests, ttft_p95_ms: latency, decode_tok_s_p10: rate, decode_samples: samples } = row;
  if (requests !== Math.max(requestsPerLevel, row.level) ||
      ok === null || failed === null || !Number.isSafeInteger(ok) || !Number.isSafeInteger(failed) ||
      ok < 0 || failed < 0 || ok + failed !== requests) {
    return { state: 'unknown', reason: 'Incomplete request counts' };
  }
  if (!ok) return { state: 'miss', reason: 'All requests failed' };
  if (latency === null || latency < 0 || !Number.isFinite(latency)) return { state: 'unknown', reason: 'No p95 first-token time' };
  if (rate === null || rate < 0 || !Number.isFinite(rate) ||
      (samples !== null && (!Number.isSafeInteger(samples) || samples < 1 || samples > ok))) {
    return { state: 'unknown', reason: 'No reliable p10 decode rate' };
  }
  const missed = [];
  if (latency > targets.firstTokenMs) missed.push('Late first token');
  if (rate < targets.decodeRate) missed.push('Slow decode');
  if (100 * failed / requests > targets.failurePct) missed.push('Too many failures');
  return missed.length
    ? { state: 'miss', reason: missed.join(' · ') }
    : { state: 'match', reason: 'Met targets' };
}

export interface CapacityPlan {
  issue: string | null;
  checks: Map<number, LevelCheck>;
  highest: LevelStats | null;
}

/** A cancelled run can still contain good-looking completed levels. Never offer a verdict from one. */
export function assessCapacity(
  rows: readonly LevelStats[],
  planned: readonly number[],
  requests: number,
  status: RunStatus,
  targets: CapacityTargets | null,
  mixedModels = false,
): CapacityPlan {
  const checks = new Map<number, LevelCheck>();
  let highest: LevelStats | null = null;
  if (status !== 'succeeded' || planned.length < 2 || planned.length !== rows.length ||
      !Number.isSafeInteger(requests) || requests < 1 || rows.some((r, i) => r.level !== planned[i])) {
    return { issue: 'Capacity needs a complete, successful sweep.', checks, highest };
  }
  if (mixedModels) {
    return { issue: 'The endpoint reported different models during this sweep. Repeat it with one model to check capacity.', checks, highest };
  }
  if (!targets) return { issue: 'Correct the targets to check capacity.', checks, highest };
  for (const row of rows) {
    const check = checkLevel(row, requests, targets);
    checks.set(row.level, check);
    if (check.state === 'match' && (!highest || row.level > highest.level)) highest = row;
  }
  return { checks, highest, issue: null };
}
