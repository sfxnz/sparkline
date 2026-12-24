import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { api } from '../../lib/api';
import type { CacheMode, CapacityOption, CodingPlan, LaunchEstimate } from '../../lib/types';
import { useConnection } from '../../store/connection';
import { DeepSeekModel } from './DeepSeekModel';
import { AGENT_DEFAULTS, K } from './goals';

const GiB = 2 ** 30;
const modes = [
  // Configuration, cache GiB, prefill, rank GiB, equivalent tokens, best count and window in K.
  ['6g-8192', 6, 8192, 116, 2_278_965, 7, 220],
  ['6g-4096', 6, 4096, 115.5, 2_777_314, 8, 256],
  ['5g-4096', 5, 4096, 114.5, 2_314_421, 7, 256],
  ['4g-4096', 4, 4096, 113.5, 1_851_529, 6, 247],
] as const;
const windows: Record<CacheMode, number[]> = {
  '6g-8192': [500000, 500000, 500000, 500000, 430575, 311279, 226031, 162159],
  '6g-4096': [500000, 500000, 500000, 500000, 500000, 452207, 366959, 303087],
  '5g-4096': [500000, 500000, 500000, 500000, 452207, 352751, 281711, 228463],
  '4g-4096': [500000, 500000, 500000, 452207, 332911, 253295, 196527, 153903],
};

// The console returns the full comparison even when no launch can use the current pair.
function plan(selected: CacheMode, free: number | null = 120): CodingPlan {
  const devices: CodingPlan['devices'] = [120, free ?? 120].map((available, i) => ({
    node_id: 'spark' + String(i + 1), excluded: null,
    budget: { kind: 'unified', bytes: (available - 4) * GiB, available: available * GiB, headroom: 4 * GiB, gpu_vendor: 'nvidia' },
  }));
  const launch_options: LaunchEstimate[] = modes.map(([configuration, cache, prefill_tokens, rank, equivalent_at_limit, agents, window]) => ({
    scheduler_slots: 16, configuration, cache_bytes: cache * GiB, prefill_tokens, rank_bytes: rank * GiB, equivalent_at_limit,
    agents, context_tokens: window * K, windows: windows[configuration], fits_memory: free !== null && free >= rank + 4,
    short_bytes: free === null ? null : Math.max(0, rank + 4 - free) * GiB,
  }));
  const chosen = launch_options.find((p) => p.configuration === selected);
  if (!chosen?.agents || !chosen.context_tokens) throw Error('Missing launch fixture');
  const option = (agents: number, context_tokens: number): CapacityOption => ({
    agents, context_tokens, input_tokens: context_tokens - 8 * K, placement: 'tp2',
    allocations: devices.map(({ node_id, budget }) => ({
      node_id, agents, required_bytes: chosen.rank_bytes,
      spare_bytes: budget.kind === 'unified' ? budget.bytes - chosen.rank_bytes : 0,
    })),
  });
  const recommended = chosen.fits_memory ? option(chosen.agents, chosen.context_tokens) : null;
  const tp2_issue = free === null ? 'No matching active RDMA rail and reciprocal peer IDs' : null;
  return {
    devices, selected_configuration: selected, launch_options, context_limit: 500000,
    kv_bytes_per_token: null, single_min_bytes: null, tp2_min_bytes: chosen.rank_bytes, tp2_issue,
    recommended, options: recommended ? [recommended, option(4, 256 * K)] : [],
    issue: tp2_issue ?? (recommended ? null : 'The selected launch needs more available memory on at least one Spark.'),
  };
}

const choose = () => screen.getByRole('combobox', { name: /Cache and prefill per Spark/ });
const comparison = () => screen.getByRole('region', { name: 'Compare cache configurations' });
const planner = () => screen.getByRole('region', { name: 'Coding agent plan' });
const review = () => screen.queryByRole('link', { name: 'Review test after launch' });
function handoff() {
  const url = new URL(review()?.getAttribute('href') ?? '', window.location.href);
  expect(url.pathname).toBe('/benchmarks/coding');
  return Object.fromEntries(url.searchParams);
}
async function tick() {
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
}

beforeEach(() => {
  vi.useFakeTimers();
  useConnection.setState({ status: 'live', everLive: true });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
});

afterEach(() => {
  cleanup();
  const requests = vi.mocked(globalThis.fetch).mock.calls;
  vi.restoreAllMocks();
  vi.useRealTimers();
  useConnection.setState(useConnection.getInitialState());
  expect(requests).toEqual([]);
});

describe('DeepSeek 1214 vLLM pre-launch comparison', () => {
  it('separates missing topology from a real pair short of memory and keeps projections read-only', async () => {
    vi.spyOn(api, 'fitPlan').mockResolvedValueOnce(plan('4g-4096', null)).mockResolvedValue(plan('4g-4096', 114));
    render(<DeepSeekModel />);
    await tick();
    expect(planner()).toHaveTextContent('No matching plan');
    expect(planner()).toHaveTextContent('No matching active RDMA rail');
    expect(within(comparison()).getAllByRole('cell', { name: 'No pair' })).toHaveLength(4);
    expect(within(comparison()).getByRole('cell', { name: '8 × 256K' })).toBeVisible();
    expect(comparison()).toHaveTextContent('4 GiB OS reserve');
    expect(review()).toBeNull();
    expect(screen.queryByRole('group', { name: 'Compare agent counts' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh memory' }));
    await tick();
    expect(planner()).toHaveTextContent('more available memory on at least one Spark');
    expect(planner()).toHaveTextContent('Reference KV per Spark 4.0 GiB');
    expect(planner()).toHaveTextContent('114.0 GiB available, 4.0 GiB kept free · 3.5 GiB short for a rank');
    expect(within(comparison()).getByRole('row', { name: /120 GiB 7 × 220K 6\.0\sGiB short/ })).toBeVisible();
    expect(within(comparison()).getByRole('row', { name: /117\.5 GiB 6 × 247K 3\.5\sGiB short/ })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Compare agent counts' })).toBeNull();
    expect(review()).toBeNull();
    expect(screen.getByRole('link', { name: 'Check the running server' })).toHaveAttribute('href', '/benchmarks/coding');
  });

  it('uses the automatic winner for both ranks and carries that exact configuration into review', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan('6g-4096'));
    render(<DeepSeekModel />);
    await tick();
    expect(choose()).toHaveValue('auto');
    expect(request.mock.calls[0]?.[0]).toEqual({
      ...AGENT_DEFAULTS, placement: 'tp2',
      launch: { model: 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3', engine: 'vllm-e23-1214', configuration: 'auto' },
    });
    expect(screen.queryByLabelText(/Deployment|Eligible nodes|KV cache dtype|Model limit/)).toBeNull();
    expect(planner()).toHaveTextContent('248K for code, history and tools · 8K for the reply');
    expect(planner()).toHaveTextContent('Two-node split · spark1 + spark2');
    expect(planner()).toHaveTextContent('Each rank stores its own copy of the cache');
    expect(planner()).toHaveTextContent('43 sliding groups');
    expect(planner()).not.toHaveTextContent(/KV per token|20% runtime overhead|split weights evenly|One shared cache budget/);
    expect(within(comparison()).getByRole('row', { name: /6\.0\sGiB · 4,096 119\.5 GiB 8 × 256K Fits/ })).toHaveClass('is-selected');
    expect(handoff()).toEqual({ node: 'spark1', agents: '8', context: '262144', min: '131072', reply: '8192', deepseek: '6g-4096', slots: '16' });
    fireEvent.click(screen.getByRole('button', { name: /4 agents.*256K/ }));
    expect(handoff()).toMatchObject({ agents: '4', context: '262144', deepseek: '6g-4096' });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(modes)('pins %s and replaces the previous settings and handoff', async (configuration, cache, prefill, _rank, equivalent, agents, window) => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValueOnce(plan('4g-4096', 117.5)).mockResolvedValue(plan(configuration));
    render(<DeepSeekModel />);
    await tick();
    expect(handoff()).toMatchObject({ deepseek: '4g-4096', agents: '6', context: '252928' });
    fireEvent.change(choose(), { target: { value: configuration } });
    expect(review()).toBeNull();
    await tick();
    expect(request.mock.calls[1]?.[0]).toMatchObject({ placement: 'tp2', launch: { configuration } });
    expect(handoff()).toMatchObject({ deepseek: configuration, agents: String(agents), context: String(window * K) });
    fireEvent.click(within(comparison()).getByText(/Reference settings for/));
    expect(comparison()).toHaveTextContent('MAX_MODEL_LEN=500000 MAX_NUM_SEQS=16');
    expect(comparison()).toHaveTextContent('KV_CACHE_MEMORY=' + String(cache * GiB));
    expect(comparison()).toHaveTextContent('MAX_NUM_BATCHED_TOKENS=' + String(prefill));
    expect(comparison()).toHaveTextContent(equivalent.toLocaleString('en') + ' equivalent cache tokens');
    expect(comparison()).toHaveTextContent('DSV41_PREFILL_EMPTY_CACHE_TOKENS=0 WARMUP=0');
  });

  it('passes the four-slot limit independently of the agent goal', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan('6g-8192'));
    render(<DeepSeekModel />);
    await tick();
    fireEvent.change(screen.getByLabelText('Scheduler slots'), { target: { value: '4' } });
    expect(review()).toBeNull();
    await tick();
    expect(request.mock.calls[1]?.[0]).toMatchObject({ max_agents: 8, launch: { scheduler_slots: 4 } });
    expect(handoff()).toMatchObject({ slots: '4' });
    fireEvent.change(screen.getByLabelText('Scheduler slots'), { target: { value: '16' } });
    await tick();
    expect(request.mock.calls[2]?.[0]).toEqual(request.mock.calls[0]?.[0]);
  });

  it('never substitutes a smaller fitting launch for a pinned configuration', async () => {
    vi.spyOn(api, 'fitPlan').mockResolvedValueOnce(plan('4g-4096', 117.5)).mockResolvedValue(plan('6g-8192', 117.5));
    render(<DeepSeekModel />);
    await tick();
    expect(handoff().deepseek).toBe('4g-4096');
    fireEvent.change(choose(), { target: { value: '6g-8192' } });
    await tick();
    expect(within(comparison()).getByRole('row', { name: /117\.5 GiB 6 × 247K Fits/ })).not.toHaveClass('is-selected');
    expect(planner()).toHaveTextContent('No matching plan');
    expect(planner()).toHaveTextContent('2.5 GiB short for a rank');
    expect(review()).toBeNull();
  });

  it('withdraws the recommendation when all launches fit memory but fall below the minimum window', async () => {
    const before = plan('6g-4096');
    const denied = plan('4g-4096');
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValueOnce(before).mockResolvedValue({
      ...denied, recommended: null, options: [], issue: 'The 500,000-token launch limit falls below your minimum per agent.',
      launch_options: denied.launch_options?.map((p) => ({ ...p, agents: null, context_tokens: null })),
    });
    render(<DeepSeekModel />);
    await tick();
    expect(review()).toBeVisible();
    for (const field of ['Target context', 'Minimum context']) {
      fireEvent.change(screen.getByLabelText(field), { target: { value: '512K' } });
    }
    expect(review()).toBeNull();
    await tick();
    expect(request.mock.calls[1]?.[0]).toMatchObject({ min_context: 524288, goal_context: 524288 });
    expect(planner()).toHaveTextContent('500,000-token launch limit falls below your minimum');
    expect(within(comparison()).getByRole('columnheader', { name: 'Pair memory' })).toBeVisible();
    expect(within(comparison()).getAllByRole('cell', { name: 'Below minimum' })).toHaveLength(4);
    expect(within(comparison()).getAllByRole('cell', { name: 'Fits' })).toHaveLength(4);
    expect(review()).toBeNull();
  });
});
