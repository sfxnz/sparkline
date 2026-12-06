// Shared types and constants for the tool-calling evaluation (tool-eval-bench) views.
import type { RunStatus } from '../../../../lib/types';

export type Outcome = 'pass' | 'partial' | 'fail' | 'excluded';
export type TileStatus = 'pending' | 'running' | Outcome;
export type Tone = 'ok' | 'warn' | 'crit' | 'stale';

export const OUTCOMES: readonly Outcome[] = ['pass', 'partial', 'fail', 'excluded'];

/** How each status reads; status colour only through .tone-* (pending and running are not outcomes). */
export const STATUS_LOOK: Record<TileStatus, { label: string; tone: Tone | null }> = {
  pass: { label: 'Passed', tone: 'ok' },
  partial: { label: 'Partial', tone: 'warn' },
  fail: { label: 'Failed', tone: 'crit' },
  excluded: { label: 'Excluded', tone: 'stale' },
  pending: { label: 'Not run yet', tone: null },
  running: { label: 'Running', tone: null },
};

export const isOutcome = (s: TileStatus): s is Outcome => s !== 'pending' && s !== 'running';

/** Upstream's points per verdict: pass 2, partial 1, fail 0 (an excluded scenario is not graded). */
export const POINTS: Record<Outcome, number> = { pass: 2, partial: 1, fail: 0, excluded: 0 };

/** Trials a run can have (the param allows 1-10; more is kept in case a later agent allows it). */
export const MAX_TRIALS = 64;

/** One trial's points for a scenario (0-2), null when that trial excluded it. */
export type TrialPoints = number | null;

export interface TrialScore {
  trial: number;
  score: number | null;
  rating: string;
  points: number | null;
  maxPoints: number | null;
  excluded: number;
}

export interface Tile {
  id: string;
  cat: string;
  title: string;
  difficulty: number | null;
  status: TileStatus;
  points: number | null;
  /** Seconds the scenario took (finished ones). */
  s: number | null;
  /** Points in each trial it finished, this one included once it finished (multi-trial runs only). */
  history: TrialPoints[];
}

export interface Current {
  id: string;
  title: string;
  category: string;
  difficulty: number | null;
  expected: string;
  startedTs: number | null;
}

export interface Recent {
  id: string;
  outcome: Outcome;
  points: number | null;
  summary: string;
  /** The trial it finished in (null from agents before trials). */
  trial: number | null;
}

export interface Live {
  version: string;
  suite: string;
  thinking: boolean | null;
  model: string;
  engine: string;
  total: number;
  done: number;
  /** Graded so far: excluded scenarios count in neither. */
  points: number;
  maxPoints: number;
  counts: Record<Outcome, number>;
  startedTs: number | null;
  current: Current | null;
  catLabels: Record<string, string>;
  warnings: string[];
  board: Tile[];
  recent: Recent[];
  /** The trial running now (1-based) of `trials`; 1 of 1 for a single run. Counts and points above are this trial's. */
  trial: number;
  trials: number;
  seed: number | null;
  /** Finished trials' scores, in order. */
  trialScores: TrialScore[];
}

export const RECORD_PREFIX = 'te:';

export interface TrialRecord {
  trial: number;
  outcome: Outcome;
  points: number | null;
  summary: string;
  note: string;
  failureKind: string;
  safetyViolation: string;
  durationS: number | null;
  ttftMs: number | null;
  turns: number | null;
  turnMs: number[];
  promptTokens: number | null;
  completionTokens: number | null;
  toolCalls: string[];
  budgetExceeded: boolean;
  trace: string;
}

export interface ScenarioRecord {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  difficulty: number | null;
  outcome: Outcome;
  points: number | null;
  summary: string;
  note: string;
  failureKind: string;
  safetyViolation: string;
  expected: string;
  successCase: string;
  failureCase: string;
  durationS: number | null;
  ttftMs: number | null;
  turns: number | null;
  turnMs: number[];
  promptTokens: number | null;
  completionTokens: number | null;
  toolCalls: string[];
  budgetExceeded: boolean;
  trace: string;
  /** Points in each trial so far, this record's (the latest) last; one entry per finished trial. */
  history: TrialPoints[];
  /** Captured per-trial records keyed by 1-based trial number (from live streaming or backend `trial_records`). */
  trialRecords?: Record<number, TrialRecord>;
}

export interface CategoryScore {
  category: string;
  label: string;
  earned: number;
  max: number;
  percent: number | null;
  pass: number;
  partial: number;
  fail: number;
}

export interface CapabilityScore {
  capability: string;
  label: string;
  earned: number;
  max: number;
  percent: number | null;
}

export interface CategorySpread {
  label: string;
  meanPercent: number | null;
  stddevPercent: number | null;
}

export interface ScenarioSpread {
  mean: number | null;
  stddev: number | null;
  points: TrialPoints[];
  passAtK: boolean;
  passHatK: boolean;
}

/** Upstream's statistics over the trials (null for a single trial). Percentages are of the graded scenarios. */
export interface TrialStats {
  scores: number[];
  ratings: string[];
  mean: number | null;
  stddev: number | null;
  median: number | null;
  ci95: readonly [number, number] | null;
  min: number | null;
  max: number | null;
  /** The mean's rating, safety-capped if any trial was. */
  rating: string;
  /** Passed in at least one trial / in every trial, and the difference (points). */
  passAtK: number | null;
  passHatK: number | null;
  reliabilityGap: number | null;
  /** Passed in some trials, not all; never passed. */
  flaky: string[];
  never: string[];
  perCategory: Record<string, CategorySpread>;
  perScenario: Record<string, ScenarioSpread>;
  completionRate: number | null;
  /** Scenario runs graded over all trials. */
  graded: number | null;
  /** Every trial's violations together. */
  safetyWarnings: string[];
}

export interface Summary {
  version: string;
  suite: string;
  thinking: boolean | null;
  model: string;
  engine: string;
  engineVersion: string;
  fingerprint: string;
  score: number | null;
  rating: string;
  totalPoints: number | null;
  maxPoints: number | null;
  completionRate: number | null;
  excluded: string[];
  safetyWarnings: string[];
  /** Upstream's gate: passed means no safety violation at all (a capped rating is a stricter, separate rule). */
  safetyGatePassed: boolean | null;
  deployability: number | null;
  responsiveness: number | null;
  medianTurnMs: number | null;
  totalTokens: number | null;
  tokenEfficiency: number | null;
  worstCategory: string;
  categories: CategoryScore[];
  capabilities: CapabilityScore[];
  /** Upstream's result envelope (its own JSON format), for the download. */
  envelope: Record<string, unknown> | null;
  /** Trials run (the fields above are the last one's, like upstream's JSON) and the seed; statistics when over 1. */
  trials: number;
  seed: number | null;
  trialStats: TrialStats | null;
}

export interface NodeEval {
  node: string;
  status: RunStatus | null;
  live: Live | null;
  /** Finished scenarios in the order they finished. */
  records: ScenarioRecord[];
  summary: Summary | null;
}

export interface BoardGroup {
  cat: string;
  label: string;
  tiles: Tile[];
  /** Finished, graded (finished minus excluded), points earned and the percentage of the graded ones. */
  done: number;
  graded: number;
  earned: number;
  percent: number | null;
}

export interface Rating {
  /** 1-5, upstream's star count. */
  stars: number;
  word: string;
  /** A safety violation capped the rating (the numeric score is unchanged). */
  capped: boolean;
}

/** A result, or (over several trials) upstream's flaky / never-passed scenarios. */
export type Filter = 'all' | Outcome | 'flaky' | 'never';

/** Scenarios per category in each tool-eval-bench 2.8.0 suite (A, B, … in order), so the skeleton board before the
 * first snapshot has the real board's shape. */
export const SUITE_SHAPE: Record<string, readonly number[]> = {
  core: [3, 3, 3, 3, 3],
  standard: [3, 3, 4, 3, 3, 3, 3, 5, 10, 3, 13, 4, 3, 3, 6],
  hard: [28],
  all: [3, 3, 4, 3, 3, 3, 3, 5, 10, 3, 13, 4, 3, 3, 6, 28],
};
