import { BASALT, LUMEN, QUARTZ } from '../recipes/fixtures';
import { AGENT_DEFAULTS, goalForm, parseGoals, recipeRequest, tokenLabel, tokens } from './goals';

describe('coding context budgets', () => {
  it('plans for at most eight agents and reserves replies within the window', () => {
    expect(AGENT_DEFAULTS).toEqual({ max_agents: 8, min_context: 131072, goal_context: 262144, reply_tokens: 8192 });
    expect(goalForm()).toEqual({ max_agents: '8', min_context: '128K', goal_context: '256K', reply_tokens: '8K' });
    expect(parseGoals(goalForm())).toEqual(AGENT_DEFAULTS);
  });

  it.each([1, 1023, 1024, 1025, 131072, 262144, 1000000, 1048576, 16777216])('round trips %d tokens without rounding up', (n) => {
    expect(tokens(tokenLabel(n))).toBe(n);
  });

  it('accepts exact whole counts and binary K for any budget, including a one-agent plan', () => {
    const form = { max_agents: '1', min_context: ' 128k ', goal_context: '180,273', reply_tokens: '4 K' };
    expect(parseGoals(form)).toEqual({ max_agents: 1, min_context: 131072, goal_context: 180273, reply_tokens: 4096 });
    expect(parseGoals({ ...form, goal_context: '131072', reply_tokens: '131071' })).toBeTruthy();
  });

  it.each(['', '0', '-1', '128.1K', '16,38', '1,,024', '2e5', '1 M', '16385k', '16,777,217', 'Infinity'])('rejects token text %j', (value) => {
    expect(tokens(value)).toBe(0);
  });

  it.each([
    { max_agents: '0' }, { max_agents: '9' }, { max_agents: '2.5' },
    { min_context: '1023' }, { goal_context: '131071' }, { min_context: '257K' },
    { reply_tokens: '0' }, { reply_tokens: '128K' }, { reply_tokens: '256K' },
  ])('rejects impossible or unsupported goals %j', (override) => {
    expect(parseGoals({ ...goalForm(), ...override })).toBeNull();
  });
});

describe('recipe plans', () => {
  const capacity = {
    ranks: 2, bytes_per_rank: 80 * 2 ** 30, context_tokens: 327680, max_sequences: 2,
    pool_tokens: 372877, partitions: 1, block_tokens: 16,
  };

  it('passes the whole cache once with the raw per-node minimum and the ranks in assignment order', () => {
    expect(recipeRequest({ ...QUARTZ, capacity }, ['z', 'a'])).toEqual({
      ...AGENT_DEFAULTS, profile: capacity, placement: 'tp2', recipe_min_bytes: 100 * 2 ** 30, node_ids: ['z', 'a'],
    });
  });

  it('does not silently model extra replicas for a one-node recipe', () => {
    const request = recipeRequest({ ...LUMEN, capacity: { ...capacity, ranks: 1, bytes_per_rank: 48 * 2 ** 30 } });
    expect(request?.placement).toBe('single');
    expect(request).not.toHaveProperty('node_ids');
  });

  it('requires a servable recipe with a capacity profile and every assigned rank', () => {
    expect(recipeRequest(QUARTZ)).toBeNull();
    expect(recipeRequest({ ...BASALT, capacity })).toBeNull();
    for (const ranks of [[], ['a'], ['a', 'a'], ['a', 'b', 'c']]) {
      expect(recipeRequest({ ...QUARTZ, capacity }, ranks)).toBeNull();
    }
  });
});
