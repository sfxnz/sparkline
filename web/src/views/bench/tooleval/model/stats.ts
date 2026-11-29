// Score rounding, trial statistics, plot domain, category ranking and scenario filtering.
import { failureKindText } from './format';
import { OUTCOMES, type CategoryScore, type Filter, type Outcome, type ScenarioRecord, type Summary, type TrialPoints } from './types';

/** Python's round() (half to even), so a score computed here matches upstream's to the point: 12.5 -> 12. */
export function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** Points earned ÷ points possible × 100, rounded like upstream; null before anything was graded. */
export const scorePct = (points: number, max: number): number | null => (max > 0 ? pyRound((points / max) * 100) : null);

/** A trial's points as its verdict: 2 a pass, 1 a partial, 0 a fail, null excluded. */
export const trialOutcome = (p: TrialPoints): Outcome => (p === null ? 'excluded' : p >= 2 ? 'pass' : p >= 1 ? 'partial' : 'fail');

/** Verdicts over the trials, worst last: "6 passed, 1 partial, 1 excluded" (zero counts left out). */
export function historyText(h: readonly TrialPoints[]): string {
  const c: Record<Outcome, number> = { pass: 0, partial: 0, fail: 0, excluded: 0 };
  for (const p of h) c[trialOutcome(p)]++;
  const words: Record<Outcome, string> = { pass: 'passed', partial: 'partial', fail: 'failed', excluded: 'excluded' };
  return OUTCOMES.filter((o) => c[o]).map((o) => `${c[o]} ${words[o]}`).join(', ');
}

/** Mean points of the graded trials, for sorting scenarios by how reliably they pass; null when none was graded. */
export function historyMean(h: readonly TrialPoints[]): number | null {
  const graded = h.filter((p): p is number => p !== null);
  return graded.length ? graded.reduce((a, b) => a + b, 0) / graded.length : null;
}

/** Mean and sample standard deviation (like Python's statistics.stdev) of finished trials' scores; the spread needs
 * two. */
export function spread(xs: readonly number[]): { mean: number | null; stddev: number | null } {
  if (!xs.length) return { mean: null, stddev: null };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (xs.length < 2) return { mean, stddev: null };
  return { mean, stddev: Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1)) };
}

/** One decimal, as upstream reports trial statistics: "87.4", "90.0". */
export const oneDecimal = (n: number): string => n.toFixed(1);

/**
 * The axis of the per-trial score plot: the scores (and their interval) with a little room, on round numbers, at
 * least 10 points wide and inside 0-100, with a tick every 5, 10 or 20 points.
 */
export function plotDomain(values: readonly number[]): { lo: number; hi: number; ticks: number[] } {
  const xs = values.filter((v) => Number.isFinite(v));
  if (!xs.length) return { lo: 0, hi: 100, ticks: [0, 20, 40, 60, 80, 100] };
  let lo = Math.max(0, Math.floor((Math.min(...xs) - 2) / 5) * 5);
  let hi = Math.min(100, Math.ceil((Math.max(...xs) + 2) / 5) * 5);
  if (hi - lo < 10) {
    hi = Math.min(100, lo + 10);
    lo = Math.max(0, hi - 10);
  }
  const step = hi - lo <= 20 ? 5 : hi - lo <= 50 ? 10 : 20;
  const ticks: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t);
  return { lo, hi, ticks };
}

/** 0-4: which quarter of the scenarios is done (announced once each while the run is on screen). */
export const quarter = (done: number, total: number): number => (total > 0 ? Math.min(4, Math.floor((done / total) * 4)) : 0);

/**
 * The weakest category's letter: upstream's own pick ("K Safety & Boundaries (62%)"), else the lowest percent; ''
 * when every category scored the same (upstream still names one then, which would mark a perfect category).
 */
export function weakestCategory(s: Summary): string {
  const pcts = s.categories.flatMap((c) => (c.percent === null ? [] : [c.percent]));
  if (!pcts.length || Math.min(...pcts) === Math.max(...pcts)) return '';
  const named = /^([A-Z])\s/.exec(s.worstCategory)?.[1];
  if (named && s.categories.some((c) => c.category === named)) return named;
  let worst: CategoryScore | null = null;
  for (const c of s.categories) if (c.percent !== null && (worst?.percent == null || c.percent < worst.percent)) worst = c;
  return worst?.category ?? '';
}

/** Records matching the result filter and a free-text search over id, title, category, summary and failure kind. */
export function filterRecords(
  records: readonly ScenarioRecord[],
  filter: Filter,
  query: string,
  consistency: { flaky: readonly string[]; never: readonly string[] } = { flaky: [], never: [] },
): ScenarioRecord[] {
  const q = query.trim().toLowerCase();
  const match = (r: ScenarioRecord) => (filter === 'all' ? true : filter === 'flaky' || filter === 'never' ? consistency[filter].includes(r.id) : r.outcome === filter);
  return records.filter((r) => match(r) && (!q || [r.id, r.title, r.categoryLabel, r.summary, failureKindText(r.failureKind)].some((s) => s.toLowerCase().includes(q))));
}
