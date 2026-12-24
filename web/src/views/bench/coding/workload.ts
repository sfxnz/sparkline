import type { CapacityTargets } from '../../../lib/prefs';
import type { BenchRun, BenchSpec, CodingGoals } from '../../../lib/types';
import { K, tokenLabel } from '../../fit/goals';
import { perAgent, type CacheLimits } from '../../fit/profile';
import { estimateOn, llmLevels, toForm, validateParams, type ParamValues } from '../model';
import { checkLevel } from '../streams/capacity';
import { parseDetail, type LevelStats } from '../streams/model';
import type { PackedCache } from './usePackedCache';
import { codingUrl } from './url';

export interface Endpoint {
  node: string;
  url: string;
  model: string;
  limit: number | null;
  profile?: CacheLimits | null;
  suppliedLimits?: boolean;
  // Equivalent cache at the server's configured window, across all cache groups.
  cacheAtLimit?: number | null;
  // A plan can limit a test before the running server's scheduler is verified.
  plannedSlots?: number;
  packed?: PackedCache;
}

export interface Trial {
  window: number;
  agents: number;
  job: ParamValues;
  levels: number[];
  count: number;
  duration: number | null;
}

export interface TestPlan {
  target: Endpoint;
  goals: CodingGoals;
  trials: Trial[];
  guard: number;
  demo: boolean;
}

export interface TestConfig {
  target: Endpoint;
  goals: CodingGoals;
  spec: BenchSpec;
  api: 'chat' | 'completions';
  compare: boolean;
  ramp?: boolean;
  sample?: number;
  demo: boolean;
}

export { perAgent } from '../../fit/profile';

export function availableWindow(target: Endpoint, agents: number) {
  const { profile, limit, cacheAtLimit, packed } = target;
  if (target.plannedSlots !== undefined && agents > target.plannedSlots) return 0;
  if (packed) {
    // A verified boot explains the equivalent count. A changed live report invalidates it.
    if (!profile?.whole_windows || profile.pool_tokens !== packed.equivalent ||
        profile.context_tokens !== 500000 || profile.max_sequences !== packed.slots || agents > packed.slots ||
        (limit != null && limit !== profile.context_tokens) ||
        (cacheAtLimit != null && cacheAtLimit !== packed.equivalent)) return 0;
    return Math.min(profile.context_tokens, packed.windows[agents - 1] ?? 0);
  }
  if (cacheAtLimit != null && limit && agents * limit > cacheAtLimit) return 0;
  return Math.min(limit ?? Infinity, profile ? perAgent(profile, agents) : Infinity);
}

function distance(goals: CodingGoals, agents: number, window: number) {
  return ((goals.max_agents - agents) * goals.goal_context) ** 2 +
    ((goals.goal_context - window) * goals.max_agents) ** 2;
}

/** The cache already belongs to the active server. Never charge its memory as a fresh load. */
export function provisionedBalance(target: Endpoint, goals: CodingGoals) {
  if (!target.profile && !target.cacheAtLimit) return;
  const candidates = [];
  for (let agents = 1; agents <= goals.max_agents; agents++) {
    const capacity = availableWindow(target, agents);
    if (capacity < goals.min_context) break;
    const window = target.packed && capacity < goals.goal_context
      ? Math.max(goals.min_context, Math.floor(capacity / K) * K)
      : Math.min(goals.goal_context, capacity);
    candidates.push({ agents, window, cost: distance(goals, agents, window) });
  }
  return candidates.sort((a, b) => a.cost - b.cost || b.window - a.window || b.agents - a.agents)[0];
}

/** For a measured packed layout, the next loss of one stream can be well away from the
 * midpoint. Test up to four different frontier points, retaining the workload goal and best
 * compromise. Fill remaining room with the minimum and midpoint for latency comparisons. */
function testWindows(target: Endpoint, goals: CodingGoals, high: number) {
  const low = goals.min_context;
  const mid = Math.floor((low + high) / (2 * K)) * K;
  const balanced = provisionedBalance(target, goals);
  const points = new Set([high, balanced?.window ?? high]);
  if (target.packed) {
    for (let n = goals.max_agents; n > 0 && points.size < 4; n--) {
      const available = availableWindow(target, n);
      if (available >= low && available < high) points.add(Math.max(low, Math.floor(available / K) * K));
    }
  }
  for (const window of [low, mid]) {
    if (window >= low && points.size < 4) points.add(window);
  }
  return [...points].sort((a, b) => a - b);
}

export function buildTrials({
  target, goals, api, spec, compare, demo, ramp = true, sample = 128,
}: TestConfig): TestPlan | string {
  const { node } = target;
  const model = target.model.trim();
  const url = codingUrl(target.url);
  if (spec.availability[node] !== null) return spec.availability[node]?.message ?? 'This client is unavailable.';
  if (!target.url.trim() || !model) return 'Choose an endpoint and a specific served model.';
  if (!url) return 'Use an HTTP or HTTPS endpoint on a LAN or loopback address without credentials, a query, a fragment or a reserved port.';
  const { min_context: low, goal_context: goal, reply_tokens: reply, max_agents: agents } = goals;
  const cap = Math.min(goal, availableWindow(target, 1));
  if (cap === 0) return 'No agent fits within the reported cache at the configured window.';
  if (cap < low) return `This server allows at most ${tokenLabel(cap)} per agent. It cannot meet your ${tokenLabel(low)} minimum.`;
  if (goal > 256 * K) return 'The coding load test supports targets up to 256K.';
  const high = Math.min(goal, cap);
  const windows = compare ? testWindows(target, goals, high) : [high];
  if (!Number.isSafeInteger(sample) || sample < 2 || sample > 4096) return 'Choose a reply sample of 2–4,096 tokens.';
  // A trial measures a short sample of decode. Leave headroom for chat wrapping and tokenizer variance.
  const guard = Math.min(2 * K, Math.floor((low - reply) / 8));
  if (low - reply - guard < 16 || reply < 2) return 'Allow at least 16 input tokens and two reply tokens for a decode sample.';
  const inputCap = spec.prompt_tokens_max?.[node] ?? spec.params.find((p) => p.name === 'prompt_tokens')?.max ?? 65536;
  const trials: Trial[] = [];
  for (const window of windows) {
    const prompt = window - reply - guard;
    if (prompt > inputCap) return `${node} accepts up to ${tokenLabel(inputCap)} input tokens. Check the agent version for long prompts.`;
    let concurrency = agents;
    while (concurrency > 0 && availableWindow(target, concurrency) < window) concurrency--;
    if (concurrency === 0) return 'No agent fits this window in the reported KV pool.';
    const job: ParamValues = {
      base_url: url, model, api, prompt_tokens: prompt, max_tokens: Math.min(reply, sample),
      concurrency, requests: 1, sweep: ramp,
    };
    const checked = validateParams(spec, toForm(spec, job));
    if (!checked.values) return Object.values(checked.errors).join(' ');
    const levels = llmLevels(concurrency, ramp);
    const count = levels.reduce((n, k) => n + k, 0);
    trials.push({ window, agents: concurrency, job, levels, count, duration: estimateOn(spec, [node], job) });
  }
  return { target: { ...target, url, model }, goals, trials, guard, demo };
}

export interface CodingReading {
  run: string;
  window: number;
  row: LevelStats;
  issue: string | null;
}

function evidence(row: LevelStats, plan: TestPlan, trial: Trial, targets: CapacityTargets): string | null {
  const performance = checkLevel(row, 1, { ...targets, failurePct: 0 });
  if (performance.state !== 'match') return performance.reason;
  const source = plan.demo ? 'simulated' : 'usage';
  const { prompt_tokens_min: min, prompt_tokens_max: max } = row;
  if (row.prompt_tokens_source !== source || !min || !max || min > max) return 'Prompt usage missing';
  // At least one response hit each reported bound. Check the sum as well so estimates or
  // partial token usage cannot stand in for a full wave of long prompts.
  const count = row.level;
  const input = row.prompt_tokens;
  const output = row.completion_tokens;
  if (!input || !Number.isSafeInteger(input) || input < min * (count - 1) + max ||
      input > max * (count - 1) + min) return 'Prompt usage inconsistent';
  if (row.completion_tokens_source !== source || row.decode_samples !== row.ok || !output ||
      !Number.isSafeInteger(output) || output < 2 * count || output > Number(trial.job.max_tokens) * count) {
    return 'Decode sample incomplete';
  }
  // A queue can finish every request quickly while serving fewer agents together.
  if (count > 1 && row.overlap_streams !== count) {
    if (row.overlap_streams == null) return 'Decode overlap unknown';
    return row.overlap_streams < 2 ? 'No decode overlap' : 'Partial decode overlap';
  }
  if (plan.target.packed && row.served_context_tokens !== plan.target.profile?.context_tokens) {
    return 'Startup window unconfirmed';
  }
  const server = Math.min(row.served_context_tokens ?? Infinity, availableWindow(plan.target, count));
  if (!Number.isSafeInteger(server)) return 'Server limit unknown';
  if (server < trial.window || max + plan.goals.reply_tokens > trial.window) return 'Insufficient reply room';
  // The planned guard allows variation in either direction. A much shorter prompt is not evidence
  // for this particular workload, even if its speed looks excellent.
  if (min < Number(trial.job.prompt_tokens) - plan.guard) return 'Prompt shorter than planned';
  return null;
}

/** Apply the same normalized goal distance as the memory planner, but only at measured levels. */
export function report(plan: TestPlan, runs: BenchRun[], targets: CapacityTargets) {
  const readings: CodingReading[] = [];
  for (const [index, run] of runs.entries()) {
    const trial = plan.trials[index];
    const rows = parseDetail(run.node_states?.[plan.target.node]?.detail)?.levels;
    if (!trial || run.status !== 'succeeded' || rows?.length !== trial.levels.length ||
        rows.some((row, i) => row.level !== trial.levels[i])) continue;
    for (const row of rows) {
      readings.push({ run: run.id, row, window: trial.window, issue: evidence(row, plan, trial, targets) });
    }
  }
  const cost = (r: CodingReading) => distance(plan.goals, r.row.level, r.window);
  const complete = runs.length === plan.trials.length &&
    readings.length === plan.trials.reduce((n, t) => n + t.levels.length, 0);
  const best = complete ? readings.filter((r) => r.issue === null).sort((a, b) =>
    cost(a) - cost(b) || b.window - a.window || b.row.level - a.row.level)[0] : undefined;
  return { readings, best };
}
