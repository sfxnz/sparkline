import type { LaunchEstimate } from '../../../lib/types';
import { EXL3, NATIVE } from '../../fit/deepseekSource';
import type { EngineReport } from '../../fit/engineReport';
import { AGENT_DEFAULTS, K } from '../../fit/goals';
import { LLM_SPEC } from '../streams/fixtures';
import { confirmedLayout } from './usePackedCache';
import { availableWindow, buildTrials, provisionedBalance, type Endpoint } from './workload';

const boot: EngineReport = {
  engine: 'vLLM', wholeWindows: true, ranks: 2, context: 500000, sequences: 16, pool: 2278965,
  packed1214: { prefill: 8192, cacheBytes: 6 * 2 ** 30 },
};
const profile = {
  whole_windows: true, max_sequences: 16, pool_tokens: 2278965, partitions: 1, block_tokens: 1, context_tokens: 500000,
};
const layout: LaunchEstimate = {
  configuration: '6g-8192', equivalent_at_limit: 2278965, prefill_tokens: 8192, cache_bytes: 6 * 2 ** 30,
  windows: [500000, 500000, 500000, 500000, 430575, 311279, 226031, 162159],
  scheduler_slots: 16, rank_bytes: 116 * 2 ** 30, agents: 7, context_tokens: 220 * K, fits_memory: false, short_bytes: 84 * 2 ** 30,
};
const server: Endpoint = {
  model: NATIVE, node: 'spark1', url: 'http://127.0.0.1:8000', limit: 500000, cacheAtLimit: 2278965,
};
const target = { ...server, profile, packed: confirmedLayout(server, boot, [layout], '6g-8192') };

describe('projecting a running e23 text server', () => {
  it('requires matching startup evidence before sizing shorter windows', () => {
    expect(provisionedBalance(server, AGENT_DEFAULTS)).toMatchObject({ agents: 4, window: 256 * K });
    expect(provisionedBalance({ ...server, profile }, AGENT_DEFAULTS)).toMatchObject({ agents: 4, window: 256 * K });
    expect(provisionedBalance(target, AGENT_DEFAULTS)).toMatchObject({ agents: 7, window: 220 * K });
    expect(availableWindow(target, 8)).toBe(162159);
    expect(availableWindow(target, 9)).toBe(0);
    expect(provisionedBalance(target, { ...AGENT_DEFAULTS, min_context: 226000 }))
      .toMatchObject({ agents: 7, window: 226000 });
    const plan = buildTrials({ target, goals: AGENT_DEFAULTS, api: 'chat', spec: LLM_SPEC, compare: true, demo: false });
    if (typeof plan === 'string') throw Error(plan);
    expect(plan.trials.map((t) => [t.window / K, t.agents])).toEqual([[128, 8], [158, 8], [220, 7], [256, 6]]);
  });

  it('can check a local log against the manual endpoint with no live counter, never against a different counter', () => {
    expect(confirmedLayout({ ...server, limit: null, cacheAtLimit: null }, boot, [layout], null)).toEqual(target.packed);
    expect(confirmedLayout({ ...server, model: EXL3 }, boot, [layout], null)).toBeUndefined();
    expect(confirmedLayout({ ...server, model: 'another/1214' }, boot, [layout], null)).toBeUndefined();
    expect(confirmedLayout({ ...server, limit: 400000 }, boot, [layout], null)).toBeUndefined();
    expect(confirmedLayout({ ...server, cacheAtLimit: 2278964 }, boot, [layout], null)).toBeUndefined();
    expect(confirmedLayout(server, boot, [layout], '4g-4096')).toBeUndefined();
    expect(confirmedLayout(server, boot, [layout, layout], null)).toBeUndefined();
  });

  it.each<Partial<EngineReport>>([
    { engine: 'llama.cpp' }, { wholeWindows: false }, { ranks: 1 }, { context: 499999 }, { pool: 2777314 },
    { sequences: 4 }, { sequences: 128 }, { packed1214: undefined },
    { packed1214: { prefill: 4096, cacheBytes: 6 * 2 ** 30 } },
    { packed1214: { prefill: 8192, cacheBytes: 5 * 2 ** 30 } },
  ])('a conflicting or incomplete log disables packed accounting, case %#', (changes) => {
    expect(confirmedLayout(server, { ...boot, ...changes }, [layout], null)).toBeUndefined();
  });

  it.each([[], [1,2,3,4,5,6,7,8], [500001,7,6,5,4,3,2,1], [8,7,6,5,4,3,2,0]])(
    'rejects invalid window lists, case %#', (...windows: number[]) => {
      expect(confirmedLayout(server, boot, [{ ...layout, windows }], null)).toBeUndefined();
    },
  );

  it('refuses a changed cache, window or scheduler after selection', () => {
    expect(availableWindow({ ...target, cacheAtLimit: 2278964 }, 1)).toBe(0);
    expect(availableWindow({ ...target, limit: 499999 }, 1)).toBe(0);
    expect(availableWindow({ ...target, profile: { ...profile, max_sequences: 4 } }, 1)).toBe(0);
    expect(availableWindow({ ...target, profile: undefined }, 1)).toBe(0);
  });

  it('tests all four useful cache limits under the 4 GiB setting, including 7 agents', () => {
    const small: Endpoint = {
      ...target, cacheAtLimit: 1851529, profile: { ...profile, pool_tokens: 1851529 },
      packed: {
        configuration: '4g-4096', slots: 16, equivalent: 1851529,
        windows: [500000, 500000, 500000, 452207, 332911, 253295, 196527, 153903],
      },
    };
    const plan = buildTrials({
      target: small,
      goals: AGENT_DEFAULTS, api: 'chat', spec: LLM_SPEC, compare: true, demo: false, ramp: false, sample: 512,
    });
    if (typeof plan === 'string') throw Error(plan);
    expect(plan.trials.map((t) => [t.window / K, t.agents])).toEqual([[150, 8], [191, 7], [247, 6], [256, 5]]);
    for (const t of plan.trials) {
      expect(t.count).toBe(t.agents);
      expect(t.levels).toEqual([t.agents]);
      expect(t.job).toMatchObject({ requests: 1, sweep: false, max_tokens: 512, concurrency: t.agents });
    }
  });
});
