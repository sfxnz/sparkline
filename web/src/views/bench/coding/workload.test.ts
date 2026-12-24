import type { BenchRun, ServingProfile } from '../../../lib/types';
import { AGENT_DEFAULTS, K } from '../../fit/goals';
import { llmRun, LLM_SPEC, nodeState } from '../streams/fixtures';
import type { LevelStats } from '../streams/model';
import { buildTrials, perAgent, provisionedBalance, report, type TestConfig, type TestPlan, type Trial } from './workload';

const profile: ServingProfile = {
  ranks: 2, bytes_per_rank: 80 * 2 ** 30, pool_tokens: 1152 * K, partitions: 1,
  block_tokens: 16, max_sequences: 8, context_tokens: 256 * K,
};
const target = { node: 'spark1', url: 'http://127.0.0.1:8000', model: 'example/coder', limit: 256 * K };
const config: TestConfig = {
  target, goals: AGENT_DEFAULTS, api: 'chat', spec: LLM_SPEC, compare: true, demo: false,
};

function plan(overrides: Partial<TestConfig> = {}): TestPlan {
  const result = buildTrials({ ...config, ...overrides });
  if (typeof result === 'string') throw Error(result);
  return result;
}

describe('coding workload', () => {
  it('counts the pool once across ranks and honors the per-request and sequence limits', () => {
    expect([0, 4, 6, 8, 9].map((agents) => perAgent(profile, agents))).toEqual([0, 256 * K, 192 * K, 144 * K, 0]);
  });

  it('fits whole blocks in the busiest partition even when agents split unevenly', () => {
    const split = { ...profile, partitions: 2, pool_tokens: 1024 * K + 1, block_tokens: 512 };
    expect([4, 5, 6, 7, 8].map((agents) => perAgent(split, agents)))
      .toEqual([256 * K, 174592, 174592, 128 * K, 128 * K]);
  });

  it('does not split whole-window cache groups into more agents at smaller contexts', () => {
    const whole = { ...profile, whole_windows: true, block_tokens: 1 };
    const p = plan({ target: { ...target, profile: whole } });
    expect(p.trials.map((t) => t.agents)).toEqual([4, 4, 4]);
    const partial = { ...whole, pool_tokens: target.limit - 1 };
    expect(buildTrials({ ...config, target: { ...target, profile: partial } })).toBeTypeOf('string');
  });

  it('applies the live cache ceiling at the served limit alongside the profile and request goal', () => {
    const agents = (cacheAtLimit: number) =>
      plan({ target: { ...target, profile, cacheAtLimit } }).trials.map((t) => t.agents);
    expect(agents(5 * target.limit)).toEqual([5, 5, 5, 4]);
    expect(agents(3 * target.limit - 1)).toEqual([2, 2, 2]);
    expect(buildTrials({ ...config, target: { ...target, cacheAtLimit: target.limit - 1 } })).toBeTypeOf('string');
  });

  it.each([[2777314, 4], [1851529, 3]])('limits jobs by planned slots and the live cache of %i equivalent tokens', (cacheAtLimit, agents) => {
    const server = { ...target, limit: 500000, plannedSlots: 4, cacheAtLimit };
    expect(provisionedBalance(server, AGENT_DEFAULTS)).toMatchObject({ agents, window: 256 * K });
    const result = plan({ target: server, ramp: false });
    expect(result.goals).toEqual(AGENT_DEFAULTS);
    expect(result.trials.map((t) => t.job.concurrency)).toEqual([agents, agents, agents]);
  });

  it('plans one wave per measured concurrency and reserves the full reply plus tokenizer headroom', () => {
    const p = plan({ target: { ...target, profile } });
    expect(p.guard).toBe(2 * K);
    expect(p.trials).toMatchObject([
      { window: 128 * K, agents: 8, levels: [1, 2, 4, 8], count: 15 },
      { window: 192 * K, agents: 6, levels: [1, 2, 4, 6], count: 13 },
      { window: 256 * K, agents: 4, levels: [1, 2, 4], count: 7 },
    ]);
    for (const { job, window, agents, duration } of p.trials) {
      expect(job).toEqual({
        base_url: target.url, model: target.model, api: 'chat', prompt_tokens: window - 10 * K,
        max_tokens: 128, concurrency: agents, requests: 1, sweep: true,
      });
      expect(duration).toBeGreaterThan(0);
    }
  });

  it('adds the exact best provisioned point between test windows and targets its agent count', () => {
    const server = { ...target, profile: { ...profile, pool_tokens: 1200 * K } };
    expect(provisionedBalance(server, AGENT_DEFAULTS)).toMatchObject({ agents: 6, window: 200 * K });
    const p = plan({ target: server });
    expect(p.trials.map((t) => [t.window / K, t.agents])).toEqual([[128, 8], [192, 6], [200, 6], [256, 4]]);
    expect(plan({ target: server, compare: false }).trials).toHaveLength(1);
    expect(provisionedBalance(target, AGENT_DEFAULTS)).toBeUndefined();
  });

  it('deduplicates windows at the minimum and preserves exact non-K server limits', () => {
    const windows = (limit: number) => plan({ target: { ...target, limit } }).trials.map((t) => t.window);
    expect(windows(128 * K)).toEqual([128 * K]);
    expect(windows(128 * K + 1)).toEqual([128 * K, 128 * K + 1]);
    expect(windows(150123)).toEqual([128 * K, 137 * K, 150123]);
  });

  it('canonicalizes a manual URL and model in the plan and job, respecting the smaller launched limit', () => {
    const p = plan({
      target: { ...target, profile: { ...profile, context_tokens: 150123 }, url: ' ' + target.url + '/v1/', model: ' example/coder ' },
      spec: { ...LLM_SPEC, no_estimate: ['spark1'] }, api: 'completions', compare: false,
    });
    expect(p.target).toMatchObject(target);
    expect(p.trials).toMatchObject([{
      window: 150123, duration: null, job: { api: 'completions', base_url: target.url, model: target.model },
    }]);
  });

  it('limits the guard on tiny inputs and samples no more decode tokens than requested', () => {
    const p = plan({ goals: { max_agents: 1, min_context: K, goal_context: K, reply_tokens: K - 18 } });
    expect(p.guard).toBe(2);
    expect(p.trials).toMatchObject([{ levels: [1], count: 1, job: { prompt_tokens: 16 } }]);
    expect(plan({ goals: { ...AGENT_DEFAULTS, reply_tokens: 2 } }).trials[0]?.job.max_tokens).toBe(2);
  });

  it('checks each window against the selected client’s input budget before offering the sequence', () => {
    const spec = (max: number) => ({ ...LLM_SPEC, prompt_tokens_max: { spark1: max, spark2: 64 * K } });
    expect(plan({ spec: spec(246 * K) }).trials).toHaveLength(3);
    expect(buildTrials({ ...config, spec: spec(246 * K - 1) })).toMatch(/spark1/);
    expect(buildTrials({ ...config, spec: { ...LLM_SPEC, params: [] } })).toMatch(/65,536|64K/);
  });

  it('exposes the selected client’s availability problem before scheduling', () => {
    const problem = { message: 'Agent is still connecting', cause: '', fix: '' };
    const spec = { ...LLM_SPEC, availability: { spark1: problem, spark2: null } };
    expect(buildTrials({ ...config, spec })).toBe(problem.message);
  });

  it.each([
    { node: 'missing' }, { url: '' }, { url: 'http://127.0.0.1:9750' }, { model: '  ' },
    { model: 'bad model' }, { limit: 128 * K - 1 }, { profile: { ...profile, pool_tokens: 128 * K - 1 } },
  ])('rejects unavailable or unsupported endpoints %o', (patch) => {
    expect(buildTrials({ ...config, target: { ...target, ...patch } })).toBeTypeOf('string');
  });

  it.each([{ goal_context: 256 * K + 1 }, { reply_tokens: 1 }, { reply_tokens: 128 * K - 15 }])(
    'rejects unsupported workload goals %o', (patch) => {
      expect(buildTrials({ ...config, goals: { ...AGENT_DEFAULTS, ...patch } })).toBeTypeOf('string');
    },
  );
});

const targets = { firstTokenMs: 120000, decodeRate: 15, failurePct: 0 };

function result(trial: Trial, override: Partial<LevelStats> = {}): BenchRun {
  const id = 'r' + String(trial.window);
  const prompt = Number(trial.job.prompt_tokens);
  const levels = trial.levels.map((level) => ({
    level, requests: level, ok: level, failed: 0, ttft_p95_ms: 120000, decode_tok_s_p10: 15, decode_samples: level,
    overlap_streams: level,
    prompt_tokens_min: prompt, prompt_tokens_max: prompt, prompt_tokens_source: 'usage', prompt_tokens: prompt * level,
    completion_tokens_source: 'usage', completion_tokens: 128 * level, served_context_tokens: 256 * K,
    ...override,
  }));
  return llmRun({
    id, nodes: ['spark1'], status: 'succeeded', params: trial.job,
    node_states: { spark1: nodeState({ run_id: id, status: 'succeeded', detail: { llm: { levels } } }) },
  });
}

describe('coding workload evidence', () => {
  const p = plan({ target: { ...target, profile } });

  it('confirms the extra block-aligned balance point under a five-agent live cache limit', () => {
    const selected = { ...target, profile, cacheAtLimit: 5 * target.limit };
    const test = plan({ target: selected });
    expect(test.trials.map((t) => t.window)).toEqual([128 * K, 192 * K, 235920, 256 * K]);
    const measured = report(test, test.trials.map((t) => result(t)), targets);
    expect(measured.best).toMatchObject({ window: 235920, row: { level: 5 } });
  });

  it('balances both goals at measured levels, preferring a longer window on equal distances', () => {
    const good = report(p, p.trials.map((t) => result(t)), targets);
    expect(good.readings).toHaveLength(11);
    expect(good.best).toMatchObject({ window: 192 * K, row: { level: 6 } });
    const tied = p.trials.map((t) => result(t, t.window === 192 * K ? { decode_tok_s_p10: 14 } : {}));
    expect(report(p, tied, targets).best).toMatchObject({ window: 256 * K, row: { level: 4 } });
  });

  it('withholds a recommendation across incomplete runs, cancelled jobs, missing or unplanned levels', () => {
    const all = p.trials.map((t) => result(t));
    expect(report(p, all.slice(0, 2), targets).best).toBeUndefined();
    expect(report(p, all.map((r, i) => i === 0 ? { ...r, status: 'cancelled' } : r), targets).best).toBeUndefined();
    for (const levels of [[1, 2], [1, 2, 3]]) {
      const runs = p.trials.map((t) => result(t.window === 256 * K ? { ...t, levels } : t));
      expect(report(p, runs, targets).best).toBeUndefined();
    }
  });

  const single = plan({ target: { ...target, limit: null }, goals: { ...AGENT_DEFAULTS, max_agents: 1 }, compare: false });
  const prompt = 246 * K;
  const measure = (patch: Partial<LevelStats>, test = single) =>
    report(test, test.trials.map((t) => result(t, patch)), targets);

  it.each([
    [null, 'Decode overlap unknown', 1],
    [0, 'No decode overlap', 1],
    [1, 'No decode overlap', 1],
    [2, 'Partial decode overlap', 2],
    [4, null, 4],
  ] as const)('checks peak overlap %s against each multi-agent level independently', (peak, issue, best) => {
    const test = plan({ goals: { ...AGENT_DEFAULTS, max_agents: 4 }, compare: false });
    const measured = measure({ overlap_streams: peak }, test);
    expect(measured.readings.find((r) => r.row.level === 4)?.issue).toBe(issue);
    expect(measured.best?.row.level).toBe(best);
  });

  it.each([
    { ttft_p95_ms: 120001 }, { decode_tok_s_p10: 14.9 }, { requests: 2 }, { decode_samples: null },
    { prompt_tokens_source: 'mixed' }, { completion_tokens_source: 'estimate' }, { prompt_tokens_min: null },
    { prompt_tokens: null }, { prompt_tokens: prompt - 1 }, { prompt_tokens: prompt + 1 },
    { completion_tokens: null }, { completion_tokens: 1 }, { completion_tokens: 2.5 }, { completion_tokens: 129 },
    { served_context_tokens: null }, { served_context_tokens: 256 * K - 1 },
  ] satisfies Partial<LevelStats>[])('withholds a recommendation for unreliable or insufficient measurements %o', (patch) => {
    const { best, readings } = measure(patch);
    expect(best).toBeUndefined();
    expect(readings[0]?.issue).toBeTruthy();
  });

  it('qualifies only prompts within the guard and leaving room for the complete reply', () => {
    for (const delta of [-2049, -2048, 2048, 2049]) {
      const n = prompt + delta;
      const r = measure({ prompt_tokens_min: n, prompt_tokens_max: n, prompt_tokens: n, completion_tokens: 2 });
      expect(!!r.best).toBe(Math.abs(delta) <= 2048);
    }
  });

  it('uses confirmed server or profile limits when an older agent omits the measured limit', () => {
    for (const t of [target, { ...target, profile, limit: null }]) {
      expect(measure({ served_context_tokens: null }, { ...single, target: t }).best).toBeDefined();
    }
  });

  it('checks a measured window against discovery, the live cache and the launched profile', () => {
    for (const t of [
      { ...target, limit: 128 * K }, { ...target, cacheAtLimit: target.limit - 1 },
      { ...target, profile: { ...profile, pool_tokens: 128 * K } },
    ]) {
      expect(measure({}, { ...single, target: t }).best).toBeUndefined();
    }
  });

  it('requires a total that includes both reported extremes in a multi-agent wave', () => {
    const test = plan({ goals: { ...AGENT_DEFAULTS, max_agents: 4 }, compare: false });
    for (const delta of [9, 10, 15.5, 30, 31]) {
      const { readings } = measure({
        prompt_tokens_min: prompt, prompt_tokens_max: prompt + 10, prompt_tokens: 4 * prompt + delta,
      }, test);
      const wave = readings.find((r) => r.row.level === 4);
      expect(wave?.issue === null).toBe(delta === 10 || delta === 30);
    }
  });

  it('requires zero failures even when the performance preference tolerates them', () => {
    const test = plan({ goals: { ...AGENT_DEFAULTS, max_agents: 2 }, compare: false });
    const runs = test.trials.map((t) => result(t, {
      ok: 1, failed: 1, decode_samples: 1, prompt_tokens: prompt, completion_tokens: 128,
    }));
    const { best, readings } = report(test, runs, { ...targets, failurePct: 50 });
    expect(best).toBeUndefined();
    expect(readings.find((r) => r.row.level === 2)?.issue).toMatch(/failures/i);
  });

  it('separates simulated evidence from server-reported usage', () => {
    const demo = { ...single, demo: true };
    const simulated = { prompt_tokens_source: 'simulated', completion_tokens_source: 'simulated' } as const;
    expect(measure(simulated, demo).best).toBeDefined();
    expect(measure({}, demo).best).toBeUndefined();
    expect(measure(simulated).best).toBeUndefined();
  });
});
