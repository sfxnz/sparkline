// Defensive parsing of tool-eval-bench live snapshots, per-scenario records, summaries, and ratings.
import type { BenchRun, NodeBenchState, RunStatus } from '../../../../lib/types';
import { bool, count, isActive, isObj, num, nums, str, strs, type JsonObj } from '../../model';
import { scorePct } from './stats';
import {
  MAX_TRIALS,
  RECORD_PREFIX,
  type CapabilityScore,
  type CategoryScore,
  type Live,
  type NodeEval,
  type Outcome,
  type Rating,
  type Recent,
  type ScenarioRecord,
  type Summary,
  type Tile,
  type TileStatus,
  type TrialPoints,
  type TrialRecord,
  type TrialScore,
  type TrialStats,
} from './types';

/** A scenario's points in each trial: 0-2, null when that trial excluded it (anything else is dropped). */
const trialPoints = (v: unknown): TrialPoints[] =>
  Array.isArray(v) ? v.filter((x): x is TrialPoints => x === null || (typeof x === 'number' && Number.isFinite(x))).slice(0, MAX_TRIALS) : [];

/** The sampling seed: a non-negative whole number, else none. */
const seedOf = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
};

const labels = (v: unknown): Record<string, string> =>
  isObj(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};

function outcomeOf(status: unknown, excluded?: unknown): Outcome | null {
  if (excluded === true || status === 'excluded') return 'excluded';
  return status === 'pass' || status === 'partial' || status === 'fail' ? status : null;
}

const tileStatusOf = (v: unknown): TileStatus =>
  v === 'running' || v === 'pass' || v === 'partial' || v === 'fail' || v === 'excluded' ? v : 'pending';

/** The payload's live snapshot (`kind: "tool-eval"`), or null for anything else. */
export function parseLive(v: unknown): Live | null {
  if (!isObj(v) || v.kind !== 'tool-eval') return null;
  const board = (Array.isArray(v.board) ? v.board : []).flatMap((t): Tile[] =>
    isObj(t) && str(t.id)
      ? [{ id: str(t.id), cat: str(t.cat), title: str(t.title), difficulty: num(t.difficulty), status: tileStatusOf(t.status), points: num(t.points), s: num(t.s), history: trialPoints(t.history) }]
      : [],
  );
  const recent = (Array.isArray(v.recent) ? v.recent : []).flatMap((r): Recent[] => {
    const outcome = isObj(r) ? outcomeOf(r.status, r.excluded) : null;
    return isObj(r) && str(r.id) && outcome ? [{ id: str(r.id), outcome, points: num(r.points), summary: str(r.summary), trial: num(r.trial) }] : [];
  });
  const trialScores = (Array.isArray(v.trial_scores) ? v.trial_scores : []).slice(0, MAX_TRIALS).flatMap((t, i): TrialScore[] =>
    isObj(t) ? [{ trial: count(t.trial) || i + 1, score: num(t.score), rating: str(t.rating), points: num(t.points), maxPoints: num(t.max_points), excluded: count(t.excluded) }] : [],
  );
  const trials = Math.max(1, count(v.trials), trialScores.length);
  const c = isObj(v.counts) ? v.counts : {};
  const cur = v.current;
  return {
    version: str(v.version),
    suite: str(v.suite),
    thinking: bool(v.thinking),
    model: str(v.model),
    engine: str(v.engine),
    total: Math.max(count(v.total), board.length),
    done: count(v.done),
    points: count(v.points),
    maxPoints: count(v.max_points),
    counts: { pass: count(c.pass), partial: count(c.partial), fail: count(c.fail), excluded: count(c.excluded) },
    startedTs: num(v.started_ts),
    current: isObj(cur) && str(cur.id)
      ? { id: str(cur.id), title: str(cur.title), category: str(cur.category), difficulty: num(cur.difficulty), expected: str(cur.expected), startedTs: num(cur.started_ts) }
      : null,
    catLabels: labels(v.cat_labels),
    warnings: strs(v.warnings, 20),
    board,
    recent: recent.slice(0, 5),
    trial: Math.min(trials, Math.max(1, count(v.trial))),
    trials,
    seed: seedOf(v.seed),
    trialScores,
  };
}

/** One trial's snapshot of a scenario (from live observation or optional backend `trial_records`). */
export function parseTrialRecord(v: unknown, fallbackTrial: number): TrialRecord | null {
  if (!isObj(v)) return null;
  const outcome = outcomeOf(v.status ?? v.outcome ?? v.verdict, v.excluded);
  if (!outcome) return null;
  const rawTrial = num(v.trial);
  const trial = rawTrial !== null && Number.isInteger(rawTrial) && rawTrial >= 1 ? rawTrial : fallbackTrial;
  if (trial < 1 || trial > MAX_TRIALS) return null;
  return {
    trial,
    outcome,
    points: num(v.points),
    summary: str(v.summary),
    note: str(v.note),
    failureKind: str(v.failure_kind),
    safetyViolation: str(v.safety_violation),
    durationS: num(v.duration_s),
    ttftMs: num(v.ttft_ms),
    turns: num(v.turns),
    turnMs: nums(v.turn_ms, 64),
    promptTokens: num(v.prompt_tokens),
    completionTokens: num(v.completion_tokens),
    toolCalls: strs(v.tool_calls, 64),
    budgetExceeded: v.budget_exceeded === true,
    trace: str(v.trace),
  };
}

function parseTrialRecordsBag(v: unknown): Record<number, TrialRecord> | undefined {
  const out: Record<number, TrialRecord> = {};
  if (Array.isArray(v)) {
    v.slice(0, MAX_TRIALS).forEach((item, i) => {
      const parsed = parseTrialRecord(item, i + 1);
      if (parsed) out[parsed.trial] = parsed;
    });
  } else if (isObj(v)) {
    for (const [k, item] of Object.entries(v)) {
      const n = Number(k);
      const fallback = Number.isInteger(n) && n >= 1 ? n : 1;
      const parsed = parseTrialRecord(item, fallback);
      if (parsed) out[parsed.trial] = parsed;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** One finished scenario (`detail["te:<ID>"]`), or null when it is not one. */
export function parseRecord(v: unknown): ScenarioRecord | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const outcome = outcomeOf(v.status, v.excluded);
  if (!id || !outcome) return null;
  const trialRecords = parseTrialRecordsBag(v.trial_records);
  return {
    id,
    title: str(v.title),
    category: str(v.category),
    categoryLabel: str(v.category_label),
    difficulty: num(v.difficulty),
    outcome,
    points: num(v.points),
    summary: str(v.summary),
    note: str(v.note),
    failureKind: str(v.failure_kind),
    safetyViolation: str(v.safety_violation),
    expected: str(v.expected),
    successCase: str(v.success_case),
    failureCase: str(v.failure_case),
    durationS: num(v.duration_s),
    ttftMs: num(v.ttft_ms),
    turns: num(v.turns),
    turnMs: nums(v.turn_ms, 64),
    promptTokens: num(v.prompt_tokens),
    completionTokens: num(v.completion_tokens),
    toolCalls: strs(v.tool_calls, 64),
    budgetExceeded: v.budget_exceeded === true,
    trace: str(v.trace),
    history: trialPoints(v.history),
    ...(trialRecords ? { trialRecords } : {}),
  };
}

/** Merge live-captured raw `te:<id>` trial snapshots onto parsed `ScenarioRecord`s (without overwriting backend `trialRecords`). */
export function mergeTrialSnapshots(
  records: readonly ScenarioRecord[],
  observed: Record<string, Record<number, unknown>> | undefined,
): ScenarioRecord[] {
  if (!observed) return [...records];
  return records.map((r) => {
    const byTrial = observed[r.id];
    if (!byTrial) return r;
    const merged: Record<number, TrialRecord> = { ...(r.trialRecords ?? {}) };
    let changed = false;
    for (const [k, raw] of Object.entries(byTrial)) {
      const t = Number(k);
      if (!Number.isInteger(t) || t < 1 || t in merged) continue;
      const parsed = parseTrialRecord(raw, t);
      if (parsed) {
        merged[t] = parsed;
        changed = true;
      }
    }
    return changed ? { ...r, trialRecords: merged } : r;
  });
}

export function parseTrialStats(v: unknown): TrialStats | null {
  if (!isObj(v)) return null;
  const ci = nums(v.ci95, 2);
  const lo = ci[0];
  const hi = ci[1];
  return {
    scores: nums(v.scores, MAX_TRIALS),
    ratings: strs(v.ratings, MAX_TRIALS),
    mean: num(v.mean),
    stddev: num(v.stddev),
    median: num(v.median),
    ci95: lo !== undefined && hi !== undefined ? [lo, hi] : null,
    min: num(v.min),
    max: num(v.max),
    rating: str(v.rating),
    passAtK: num(v.pass_at_k),
    passHatK: num(v.pass_hat_k),
    reliabilityGap: num(v.reliability_gap),
    flaky: strs(v.flaky, 200),
    never: strs(v.never, 200),
    perCategory: isObj(v.per_category)
      ? Object.fromEntries(Object.entries(v.per_category).flatMap(([k, c]) => (isObj(c) ? [[k, { label: str(c.label), meanPercent: num(c.mean_percent), stddevPercent: num(c.stddev_percent) }]] : [])))
      : {},
    perScenario: isObj(v.per_scenario)
      ? Object.fromEntries(
          Object.entries(v.per_scenario).flatMap(([k, s]) =>
            isObj(s) ? [[k, { mean: num(s.mean), stddev: num(s.stddev), points: trialPoints(s.points), passAtK: s.pass_at_k === true, passHatK: s.pass_hat_k === true }]] : [],
          ),
        )
      : {},
    completionRate: num(v.completion_rate),
    graded: num(v.graded),
    safetyWarnings: strs(v.safety_warnings, 200),
  };
}

/** The run summary (`detail.tool_eval`), or null. */
export function parseSummary(v: unknown): Summary | null {
  if (!isObj(v)) return null;
  const pct = (o: JsonObj) => num(o.percent) ?? scorePct(count(o.earned), count(o.max));
  return {
    version: str(v.version),
    suite: str(v.suite),
    thinking: bool(v.thinking),
    model: str(v.model),
    engine: str(v.engine),
    engineVersion: str(v.engine_version),
    fingerprint: str(v.fingerprint),
    score: num(v.final_score),
    rating: str(v.rating),
    totalPoints: num(v.total_points),
    maxPoints: num(v.max_points),
    completionRate: num(v.completion_rate),
    excluded: strs(v.excluded, 200),
    safetyWarnings: strs(v.safety_warnings, 200),
    safetyGatePassed: bool(v.safety_gate_passed),
    deployability: num(v.deployability),
    responsiveness: num(v.responsiveness),
    medianTurnMs: num(v.median_turn_ms),
    totalTokens: num(v.total_tokens),
    tokenEfficiency: num(v.token_efficiency),
    worstCategory: str(v.worst_category),
    categories: (Array.isArray(v.categories) ? v.categories : []).flatMap((c): CategoryScore[] =>
      isObj(c) && str(c.category)
        ? [{ category: str(c.category), label: str(c.label), earned: count(c.earned), max: count(c.max), percent: pct(c), pass: count(c.pass), partial: count(c.partial), fail: count(c.fail) }]
        : [],
    ),
    capabilities: (Array.isArray(v.capabilities) ? v.capabilities : []).flatMap((c): CapabilityScore[] =>
      isObj(c) && str(c.capability) ? [{ capability: str(c.capability), label: str(c.label), earned: count(c.earned), max: count(c.max), percent: pct(c) }] : [],
    ),
    envelope: isObj(v.envelope) ? v.envelope : null,
    trials: Math.max(1, count(v.trials)),
    seed: seedOf(v.seed),
    trialStats: parseTrialStats(v.trial_stats),
  };
}

export function nodeEval(node: string, st: NodeBenchState | undefined): NodeEval {
  const detail = st?.detail ?? {};
  const records = Object.entries(detail).flatMap(([k, v]) => {
    const r = k.startsWith(RECORD_PREFIX) ? parseRecord(v) : null;
    return r ? [r] : [];
  });
  return { node, status: st?.status ?? null, live: parseLive(st?.live), records, summary: parseSummary(detail.tool_eval) };
}

/** The run's nodes that have tool-eval data, in the run's node order (none for old runs and list copies). */
export function evalNodes(run: Pick<BenchRun, 'nodes' | 'node_states'>): NodeEval[] {
  return run.nodes.map((n) => nodeEval(n, run.node_states?.[n])).filter((e) => e.live !== null || e.summary !== null || e.records.length > 0);
}

/**
 * What a node's evaluation shows: 'live' while it runs, 'done' once it finished with a summary, 'stopped' for an
 * evaluation that ended early (cancelled, failed, or finished without a summary) but graded something; else null.
 */
export function viewKind(runStatus: RunStatus, e: NodeEval): 'live' | 'done' | 'stopped' | null {
  const ended = e.status === 'failed' || e.status === 'cancelled' || e.status === 'succeeded' || !isActive(runStatus);
  if (e.summary && (e.status === 'succeeded' || runStatus === 'succeeded') && e.status !== 'failed') return 'done';
  if (!ended) return 'live';
  return e.records.length || (e.live?.done ?? 0) > 0 ? 'stopped' : null;
}

/** "★★★ Adequate (safety-capped)" -> { stars: 3, word: "Adequate", capped: true }. */
export function parseRating(text: string): Rating | null {
  const t = text.trim();
  if (!t) return null;
  const stars = (t.match(/★/g) ?? []).length;
  const word = t.replace(/[★☆]/g, '').replace(/\(\s*safety-capped\s*\)/i, '').trim();
  return { stars: Math.min(5, stars), word, capped: /safety-capped/i.test(t) };
}
