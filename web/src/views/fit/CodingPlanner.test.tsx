import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, recipesApi } from '../../lib/api';
import type { CapacityOption, CodingPlan, ModelFacts, NodeState, ServingProfile } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import Fit from '../Fit';
import { QUARTZ, RATE_LIMITED, VIEW } from '../recipes/fixtures';
import { CodingPlanner } from './CodingPlanner';
import { AGENT_DEFAULTS, K } from './goals';
import { RecipeCapacity } from './RecipeCapacity';

const GiB = 2 ** 30;
const facts: ModelFacts = {
  repo: 'example/coder', num_layers: 32, num_kv_heads: 4, head_dim: 128, head_dim_worked_out: false,
  weights_bytes: 8 * GiB, weights_upper_bound: false, max_context: 256 * K,
};
const profile: ServingProfile = {
  ranks: 2, bytes_per_rank: 80 * GiB, context_tokens: 256 * K, max_sequences: 6,
  pool_tokens: 1152 * K, partitions: 1, block_tokens: 16,
};
const recipe = { ...QUARTZ, capacity: profile };
const rank = (node_id: string, agents: number) => ({ node_id, agents, required_bytes: 80 * GiB, spare_bytes: 24 * GiB });
const split = (agents: number, windowK: number): CapacityOption => ({
  placement: 'tp2', agents, context_tokens: windowK * K, input_tokens: (windowK - 8) * K,
  allocations: [rank('spark1', agents), rank('spark2', agents)],
});
const best = split(6, 192);
const plan: CodingPlan = {
  context_limit: 256 * K, kv_bytes_per_token: null, single_min_bytes: null, tp2_min_bytes: 80 * GiB,
  tp2_issue: null, devices: [], issue: null, recommended: best, options: [best, split(4, 256)],
};
const denied: CodingPlan = { ...plan, issue: 'No memory on the pair', recommended: null, options: [] };

const node = (node_id: string, status: NodeState['status'] = 'online'): NodeState => ({
  node_id, status, info: null, url: '', since: 0, last_sample_ts: null, error: null, next_retry_ts: null,
});
const planner = (model = facts) => <CodingPlanner label="Coder" source={{ facts: model, kv_dtype: 'bf16' }} />;
const edit = (label: string, value: string) => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const refresh = () => screen.getByRole('button', { name: /refresh memory/i });
const chart = () => screen.queryByRole('group', { name: 'Compare agent counts' });
const testLinks = () => screen.queryAllByRole('link').map((link) => new URL(link.getAttribute('href') ?? '', window.location.href))
  .filter((url) => url.pathname === '/benchmarks/coding' && !url.searchParams.has('compare')).map((url) => Object.fromEntries(url.searchParams));

async function tick(ms = 250) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/fit');
  useConnection.setState({ status: 'live', everLive: true });
  for (const id of ['spark1', 'spark2']) useCluster.getState().setNode(node(id));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  useCluster.setState(useCluster.getInitialState());
  useConnection.setState(useConnection.getInitialState());
  window.history.replaceState(null, '', '/');
});

describe('coding agent plans', () => {
  it('links a shared pool once, keeps the recipe identity and allows a larger window on fewer streams', async () => {
    window.history.replaceState(null, '', '/fit?recipe=' + recipe.repo + '&repo=ignore/this');
    vi.spyOn(recipesApi, 'list').mockResolvedValue({ ...VIEW, recipes: [recipe] });
    const lookup = vi.spyOn(api, 'fitLookup');
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan);
    render(<Fit />);
    await tick(0);
    await tick();
    expect(lookup).not.toHaveBeenCalled();
    expect(request.mock.calls[0]?.[0]).toEqual({
      ...AGENT_DEFAULTS, profile, recipe_min_bytes: 100 * GiB, placement: 'tp2',
    });
    expect(screen.getByLabelText('Agent limit')).toHaveValue('8');
    expect(screen.getByText(/184K for code/)).toHaveTextContent('8K');
    expect(testLinks()).toEqual([{ node: 'spark1', agents: '6', context: '196608', min: '131072', reply: '8192', recipe: recipe.repo }]);
    expect(screen.getByRole('button', { name: /8 agents/ })).toBeDisabled();
    const all = screen.getByRole('link', { name: /Compare full plan/ });
    const goals = new URL(all.getAttribute('href') ?? '', window.location.href);
    expect(Object.fromEntries(goals.searchParams)).toEqual({
      node: 'spark1', agents: '8', context: '262144', min: '131072', reply: '8192', recipe: recipe.repo, compare: '1',
    });
    const choice = screen.getByRole('button', { name: /4 agents.*256K/ });
    fireEvent.click(choice);
    expect(choice).toHaveAttribute('aria-pressed', 'true');
    expect(testLinks()).toEqual([expect.objectContaining({ agents: '4', context: '262144' })]);
    expect(request).toHaveBeenCalledTimes(1);

    // This cluster lost the selected option on the next reading. No action can target the old choice.
    request.mockResolvedValue({ ...plan, options: [best] });
    await tick(10_000);
    expect(testLinks()).toEqual([expect.objectContaining({ agents: '6', context: '196608' })]);
  });

  it('pins each independent test to the number of streams assigned to that endpoint', async () => {
    const replicas: CapacityOption = {
      ...best, placement: 'replicas', allocations: [rank('spark2', 4), rank('spark1', 2)],
    };
    vi.spyOn(api, 'fitPlan').mockResolvedValue({ ...plan, recommended: replicas, options: [replicas] });
    render(planner());
    await tick();
    expect(testLinks()).toEqual([
      { node: 'spark2', agents: '4', context: '196608', min: '131072', reply: '8192' },
      { node: 'spark1', agents: '2', context: '196608', min: '131072', reply: '8192' },
    ]);
  });

  it('requires a confirmed cap and never links to provisional options or a below-minimum model', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValueOnce({
      ...plan, context_limit: null, recommended: null, issue: 'Confirm model limit',
    }).mockResolvedValueOnce(plan).mockResolvedValue({ ...denied, context_limit: 16 * K, issue: 'Model context too short' });
    const { rerender } = render(planner({ ...facts, max_context: null }));
    await tick();
    expect(chart()).toBeNull();
    expect(testLinks()).toEqual([]);
    edit('Model limit', '256K');
    await tick();
    expect(request.mock.calls[1]?.[0]).toMatchObject({ facts });
    expect(chart()).toBeInTheDocument();
    rerender(planner({ ...facts, max_context: 16 * K }));
    expect(chart()).toBeNull();
    await tick();
    expect(screen.getByText('Model context too short')).toBeInTheDocument();
    expect(testLinks()).toEqual([]);
  });

  it('drops invalid plans immediately and debounces corrected goals and deployment changes together', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan);
    render(planner());
    await tick();
    expect(request.mock.calls[0]?.[0]).toEqual({ ...AGENT_DEFAULTS, facts, placement: 'auto', kv_dtype: 'bf16' });
    edit('Reply reserve', '128K');
    expect(screen.getByRole('alert')).toBeVisible();
    expect(refresh()).toBeDisabled();
    expect(testLinks()).toEqual([]);
    await tick(12_000);
    expect(request).toHaveBeenCalledTimes(1);
    edit('Reply reserve', '16K');
    edit('Agent limit', '4');
    edit('Eligible nodes', 'spark2');
    edit('Deployment', 'single');
    await tick();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toMatchObject({ node_ids: ['spark2'], placement: 'single', reply_tokens: 16384, max_agents: 4 });
    edit('Deployment', 'tp2');
    await tick();
    expect(request.mock.calls[2]?.[0]).not.toHaveProperty('node_ids');
  });

  it('ignores a late response when new model facts supersede its request', async () => {
    let answer: (value: CodingPlan) => void = () => undefined;
    const request = vi.spyOn(api, 'fitPlan')
      .mockImplementationOnce(() => new Promise<CodingPlan>((resolve) => { answer = resolve; }))
      .mockResolvedValue(denied);
    const { rerender } = render(planner());
    await tick();
    rerender(planner({ ...facts, weights_bytes: 300 * GiB }));
    expect(request.mock.calls[0]?.[1]?.aborted).toBe(true);
    await tick();
    await act(async () => { answer(plan); await Promise.resolve(); });
    expect(screen.getByText('No memory on the pair')).toBeInTheDocument();
    expect(chart()).toBeNull();
  });

  it('invalidates displayed results on disconnect, stale nodes and failed refresh, then recovers', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan);
    render(planner());
    await tick();
    expect(chart()).toBeInTheDocument();
    act(() => { useConnection.setState({ status: 'offline' }); });
    expect(chart()).toBeNull();
    expect(refresh()).toBeDisabled();
    await tick(11_000);
    expect(request).toHaveBeenCalledTimes(1);
    act(() => { useConnection.setState({ status: 'live' }); });
    await tick();
    expect(chart()).toBeInTheDocument();
    request.mockResolvedValueOnce({
      ...denied, devices: [{ node_id: 'spark2', budget: { kind: 'unknown', reason: 'Stale sample' }, excluded: null }],
    });
    act(() => { useCluster.getState().setNode(node('spark2', 'stale')); });
    expect(chart()).toBeNull();
    await tick();
    expect(screen.getByText('Stale sample')).toBeVisible();
    act(() => { useCluster.getState().setNode(node('spark2')); });
    await tick();
    expect(chart()).toBeInTheDocument();
    request.mockRejectedValueOnce(new Error('Disconnected from console'));
    fireEvent.click(refresh());
    await tick();
    expect(screen.getByRole('alert')).toHaveTextContent('Disconnected from console');
    expect(testLinks()).toEqual([]);
    fireEvent.click(refresh());
    await tick();
    expect(chart()).toBeInTheDocument();
  });
});

describe('saved engine startup logs', () => {
  const pool = 'GPU KV cache size: 1,572,864 tokens';
  const capacity = 'Maximum concurrency for 262,144 tokens per request: 6.00x';
  const vllm = [
    "non-default args: {'model': '/private/local-only-model', 'tensor_parallel_size': 2, 'max_num_seqs': 6, 'block_size': 16}",
    pool, capacity,
  ].join('\n');
  const llama = [
    'load_model: /private/local-only-model.gguf',
    'llama_context: n_seq_max = 4',
    'llama_context: n_ctx = 1048576',
    'llama_context: n_ctx_per_seq = 262144',
  ].join('\n');

  function openProfile() {
    vi.useRealTimers();
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/fit?profile=1');
    vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json(plan)));
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    render(<Fit />);
    const fields = within(screen.getByRole('region', { name: 'Engine limits' }));
    const picker = fields.getByLabelText('Engine startup report');
    const upload = (source: string | File, ext = 'log') => user.upload(picker,
      typeof source === 'string' ? new File([source], 'local-only-boot.' + ext, { type: 'text/plain' }) : source);
    const expectPrivate = () => {
      expect(picker).toHaveValue('');
      expect(document.body.innerHTML).not.toContain('local-only-');
      expect(window.location.href).not.toContain('local-only-');
      expect(JSON.stringify(storage.mock.calls)).not.toContain('local-only-');
      expect(JSON.stringify(network.mock.calls)).not.toContain('local-only-');
    };
    const payload = () => {
      expect(network).toHaveBeenCalledTimes(1);
      const [url, options] = network.mock.calls[0] ?? [];
      expect(url).toBe('/api/v1/fit/plan');
      expect(options?.method).toBe('POST');
      if (typeof options?.body !== 'string') throw new Error('Expected a JSON plan request');
      return JSON.parse(options.body) as unknown;
    };
    return { fields, upload, network, expectPrivate, payload };
  }

  it('imports one vLLM pool for both ranks and clears the previous memory measurement and plan', async () => {
    const { fields, upload, network, expectPrivate, payload } = openProfile();
    edit('Reserved GiB per rank', '40');
    await upload(vllm);
    expect(await fields.findByText(/Read vLLM startup values/)).toHaveTextContent(/peak memory/);
    expect(fields.getByLabelText('Deployment')).toHaveValue('2');
    expect(fields.getByLabelText('Reserved GiB per rank')).toHaveValue('');
    expect(fields.getByLabelText('Cache accounting')).toHaveValue('windows');
    expect(fields.queryByLabelText('Cache block tokens')).toBeNull();
    expect(fields.getByLabelText('Total KV tokens')).toHaveValue('1572864');
    expect(fields.getByLabelText('Per-request limit')).toHaveValue('262144');
    expect(fields.getByLabelText('Max sequences')).toHaveValue('6');
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    expect(network).not.toHaveBeenCalled();

    edit('Reserved GiB per rank', '80');
    await screen.findByRole('group', { name: 'Compare agent counts' });
    expect(payload()).toEqual({
      ...AGENT_DEFAULTS, placement: 'tp2',
      profile: { ...profile, pool_tokens: 1536 * K, block_tokens: 1, whole_windows: true },
    });
    expectPrivate();
    fireEvent.click(fields.getByRole('button', { name: 'Clear limits' }));
    expect(testLinks()).toEqual([]);
    expect(chart()).toBeNull();
    for (const label of ['Reserved GiB per rank', 'Total KV tokens', 'Max sequences', 'Per-request limit']) {
      expect(fields.getByLabelText(label)).toHaveValue('');
    }
    expect(fields.getByLabelText('Cache accounting')).toHaveValue('blocks');
    expect(fields.queryByText(/Read vLLM startup values/)).toBeNull();
    expect(fields.queryByRole('button', { name: 'Clear limits' })).toBeNull();
  });

  it('never reuses a full-window equivalent at a different request limit', async () => {
    const { fields, upload, network } = openProfile();
    await upload(vllm);
    await fields.findByText(/Read vLLM startup values/);
    edit('Reserved GiB per rank', '80');
    await screen.findByRole('group', { name: 'Compare agent counts' });
    network.mockClear();
    edit('Per-request limit', '128K');
    expect(fields.getByLabelText('Total KV tokens')).toHaveValue('');
    expect(chart()).toBeNull();
    expect(testLinks()).toEqual([]);
    expect(network).not.toHaveBeenCalled();
    edit('Total KV tokens', '786432');
    await screen.findByRole('group', { name: 'Compare agent counts' });
    edit('Per-request limit', '256K');
    expect(fields.getByLabelText('Total KV tokens')).toHaveValue('');
    expect(chart()).toBeNull();
  });

  it('replaces vLLM with llama.cpp fixed slots and asks for the unreported deployment before planning', async () => {
    const { fields, upload, network, expectPrivate, payload } = openProfile();
    await upload(vllm);
    await fields.findByText(/Read vLLM startup values/);
    await upload(llama, 'txt');
    expect(await fields.findByText(/Read llama\.cpp startup values/)).toBeVisible();
    expect(fields.getByLabelText('Deployment')).toHaveValue('');
    expect(fields.getByLabelText('Cache accounting')).toHaveValue('blocks');
    expect(fields.getByLabelText('Equal partitions')).toHaveValue('4');
    expect(fields.getByLabelText('Cache block tokens')).toHaveValue('1');
    edit('Reserved GiB per rank', '48');
    expect(network).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    fireEvent.change(fields.getByLabelText('Deployment'), { target: { value: '1' } });
    await screen.findByRole('group', { name: 'Compare agent counts' });
    expect(payload()).toEqual({
      ...AGENT_DEFAULTS, placement: 'auto',
      profile: {
        ranks: 1, bytes_per_rank: 48 * GiB, context_tokens: 256 * K, max_sequences: 4,
        pool_tokens: 1024 * K, partitions: 4, block_tokens: 1,
      },
    });
    expectPrivate();
  });

  it('keeps the newer startup and its memory measurement when an earlier file finishes late', async () => {
    const { fields, upload, network, expectPrivate } = openProfile();
    const file = new File([vllm], 'local-only-slow.log', { type: 'text/plain' });
    const part = file.slice();
    const bytes = await part.arrayBuffer();
    let finish: (data: ArrayBuffer) => void = () => undefined;
    const pending = new Promise<ArrayBuffer>((resolve) => { finish = resolve; });
    const read = vi.spyOn(part, 'arrayBuffer').mockReturnValue(pending);
    vi.spyOn(file, 'slice').mockReturnValue(part);
    await upload(file);
    await waitFor(() => { expect(read).toHaveBeenCalledOnce(); });
    expect(fields.getByLabelText('Reserved GiB per rank')).toBeDisabled();
    await upload(llama, 'txt');
    await fields.findByText(/Read llama\.cpp startup values/);
    edit('Reserved GiB per rank', '48');
    await act(async () => { finish(bytes); await pending; });
    expect(fields.getByText(/Read llama\.cpp startup values/)).toBeVisible();
    expect(fields.getByLabelText('Reserved GiB per rank')).toHaveValue('48');
    expect(fields.getByLabelText('Max sequences')).toHaveValue('4');
    expect(network).not.toHaveBeenCalled();
    expectPrivate();
  });

  it('drops the previous plan on an incomplete log and leaves missing values blank on a partial report', async () => {
    const { fields, upload, network, expectPrivate } = openProfile();
    await upload(vllm);
    await fields.findByText(/Read vLLM startup values/);
    edit('Reserved GiB per rank', '80');
    await screen.findByRole('group', { name: 'Compare agent counts' });

    await upload('local-only-diagnostic\n' + pool);
    expect(await fields.findByRole('alert')).toHaveTextContent(/verify a single supported startup/);
    expect(chart()).toBeNull();
    expect(testLinks()).toEqual([]);
    for (const label of ['Reserved GiB per rank', 'Total KV tokens', 'Max sequences', 'Per-request limit']) {
      expect(fields.getByLabelText(label)).toHaveValue('');
    }
    expectPrivate();
    fireEvent.click(fields.getByRole('button', { name: 'Clear limits' }));
    expect(fields.queryByRole('alert')).toBeNull();

    await upload(pool + '\n' + capacity);
    await fields.findByText(/Read vLLM startup values/);
    expect(fields.getByLabelText('Deployment')).toHaveValue('');
    expect(fields.getByLabelText('Max sequences')).toHaveValue('');
    expect(fields.getByLabelText('Per-request limit')).toHaveValue('262144');
    expect(fields.getByLabelText('Total KV tokens')).toHaveValue('1572864');
    edit('Reserved GiB per rank', '80');
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    expect(network).toHaveBeenCalledTimes(1);
  });
});

describe('model sources and assignments', () => {
  it('passes Qwen hybrid KV and state sizing through lookup and dtype changes until the shape is edited', async () => {
    const qwen = {
      ...facts, repo: 'Qwen/Qwen3.5-0.8B', num_layers: 24, num_kv_heads: 2, head_dim: 256,
      hybrid: { attention_layers: 6, state_bytes_per_stream: 20_201_472 },
    };
    window.history.replaceState(null, '', '/fit?repo=' + encodeURIComponent(qwen.repo));
    vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
    const lookup = vi.spyOn(api, 'fitLookup').mockResolvedValue(qwen);
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValueOnce({ ...plan, kv_bytes_per_token: 12 * K })
      .mockResolvedValue({ ...plan, kv_bytes_per_token: 6 * K });
    render(<Fit />);
    await tick(0);
    await tick();
    expect(lookup).toHaveBeenCalledWith(qwen.repo);
    expect(request.mock.calls[0]?.[0]).toEqual({ ...AGENT_DEFAULTS, facts: qwen, kv_dtype: 'bf16', placement: 'auto' });
    const summary = screen.getByRole('region', { name: 'Coding agent plan' });
    expect(summary).toHaveTextContent('6 of 24 layers store KV');
    expect(summary).toHaveTextContent('19.3 MiB recurrent state per agent');
    edit('KV cache dtype', 'fp8');
    await tick();
    expect(request.mock.calls[1]?.[0]).toEqual({ ...AGENT_DEFAULTS, facts: qwen, kv_dtype: 'fp8', placement: 'auto' });
    expect(summary).toHaveTextContent('19.3 MiB recurrent state per agent');
    edit('Layers', '28');
    await tick();
    expect(request.mock.calls[2]?.[0]).toMatchObject({ facts: { repo: null, num_layers: 28, max_context: null } });
    expect(request.mock.calls[2]?.[0]).not.toHaveProperty('facts.hybrid');
    expect(screen.queryByText(/recurrent state per agent/)).toBeNull();
  });

  it('plans automatically from a looked-up model without inheriting a short, high-stream estimate', async () => {
    window.history.replaceState(null, '', '/fit?repo=example%2Fcoder&context=16384&streams=32');
    vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
    const lookup = vi.spyOn(api, 'fitLookup').mockResolvedValue(facts);
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan);
    render(<Fit />);
    await tick(0);
    await tick();
    expect(request.mock.calls[0]?.[0]).toEqual({ ...AGENT_DEFAULTS, facts, kv_dtype: 'bf16', placement: 'auto' });
    expect(chart()).toBeInTheDocument();
    edit('KV cache dtype', 'fp8');
    expect(chart()).toBeNull();
    await tick();
    expect(request.mock.calls[1]?.[0]).toMatchObject({ facts, kv_dtype: 'fp8' });
    edit('Hugging Face repo', 'example/new-model');
    expect(testLinks()).toEqual([]);
    await tick(12_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('uses the pinned profile and replans immediately when assigned nodes change', async () => {
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValueOnce(plan).mockResolvedValue(denied);
    const { rerender } = render(<RecipeCapacity recipe={recipe} assigned={['spark1', 'spark2']} />);
    await tick();
    expect(request.mock.calls[0]?.[0]).toEqual({
      ...AGENT_DEFAULTS, profile, recipe_min_bytes: 100 * GiB, placement: 'tp2', node_ids: ['spark1', 'spark2'],
    });
    expect(screen.getByText('6 agents × 192K')).toBeVisible();
    rerender(<RecipeCapacity recipe={recipe} assigned={['spark1', 'spark3']} />);
    expect(screen.queryByText('6 agents × 192K')).toBeNull();
    await tick();
    expect(request.mock.calls[1]?.[0].node_ids).toEqual(['spark1', 'spark3']);
    expect(screen.getByText(/No memory on the pair/)).toBeVisible();
    rerender(<RecipeCapacity recipe={recipe} assigned={['spark1']} />);
    await tick();
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/No memory on the pair/)).toBeNull();
  });

  it('never uses a stale catalog profile or falls through to an unrelated lookup', async () => {
    window.history.replaceState(null, '', '/fit?recipe=' + recipe.repo + '&repo=other/weights');
    vi.spyOn(recipesApi, 'list').mockResolvedValue({ ...VIEW, recipes: [recipe], problem: RATE_LIMITED });
    const request = vi.spyOn(api, 'fitPlan');
    const lookup = vi.spyOn(api, 'fitLookup');
    render(<Fit />);
    await tick(0);
    await tick();
    expect(screen.getByRole('alert')).toBeVisible();
    expect(request).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('takes fixed per-rank memory and one pool even for two ranks, and rejects bad grouping', async () => {
    window.history.replaceState(null, '', '/fit?profile=1');
    vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
    const request = vi.spyOn(api, 'fitPlan').mockResolvedValue(plan);
    render(<Fit />);
    const controls = within(screen.getByRole('region', { name: 'Engine limits' }));
    fireEvent.change(controls.getByLabelText('Deployment'), { target: { value: '2' } });
    edit('Reserved GiB per rank', '80');
    edit('Per-request limit', '256K');
    edit('Max sequences', '6');
    edit('Cache block tokens', '16');
    edit('Total KV tokens', '1,1,79,648');
    await tick();
    expect(request).not.toHaveBeenCalled();
    edit('Total KV tokens', '1,179,648');
    await tick();
    expect(request.mock.calls[0]?.[0]).toEqual({ ...AGENT_DEFAULTS, profile, placement: 'tp2' });
    expect(screen.queryByLabelText('Eligible nodes')).toBeNull();
    edit('Equal partitions', '0');
    expect(testLinks()).toEqual([]);
  });

  it('sends only numeric sizing facts from local files and discards the old plan on a failed selection', async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/fit?local=1&repo=unused/lookup');
    vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json(plan)));
    const config = new File([JSON.stringify({
      _name_or_path: 'private/model', model_type: 'llama', architectures: ['LlamaForCausalLM'],
      num_hidden_layers: 32, num_attention_heads: 16, num_key_value_heads: 4, head_dim: 128, max_position_embeddings: 262144,
    })], 'config.json');
    const header = JSON.stringify({ model: { dtype: 'F32', shape: [4], data_offsets: [0, 16] } });
    const size = new DataView(new ArrayBuffer(8));
    size.setBigUint64(0, BigInt(header.length), true);
    const model = new File([size.buffer, header, new Uint8Array(16)], 'private-file.safetensors');
    const index = new File([JSON.stringify({ weight_map: { model: model.name } })], 'model.safetensors.index.json');
    render(<Fit />);
    const picker = screen.getByLabelText('Local model files');
    await user.upload(picker, [model, config, index]);
    await screen.findByRole('group', { name: 'Compare agent counts' });
    expect(network).toHaveBeenCalledTimes(1);
    const [url, options] = network.mock.calls[0] ?? [];
    expect(url).toBe('/api/v1/fit/plan');
    expect(options?.method).toBe('POST');
    if (typeof options?.body !== 'string') throw new Error('Expected a JSON plan request');
    expect(JSON.parse(options.body)).toEqual({
      ...AGENT_DEFAULTS, facts: { ...facts, repo: null, weights_bytes: model.size }, kv_dtype: 'bf16', placement: 'auto',
    });
    expect(window.location.href).not.toContain('private');
    await user.upload(picker, [config, index]);
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(chart()).toBeNull();
    expect(network).toHaveBeenCalledTimes(1);
  });
});
