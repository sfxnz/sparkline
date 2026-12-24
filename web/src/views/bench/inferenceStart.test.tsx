import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, benchApi, recipesApi } from '../../lib/api';
import type { BenchRun, BenchSpec, ModelServerSample, Sample, Serve } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { useServes } from '../../store/serve';
import { dispatch, stopSession } from '../../store/session';
import sample from '../../test/fixtures/sample.json';
import { serve } from '../recipes/fixtures';
import { ServePanel } from '../recipes/ServePanel';
import { MATMUL, result, run } from './fixtures';
import { Home } from './Home';
import { LLM_SPEC } from './streams/fixtures';

const link = '/benchmarks?configure=llm-inference';
const source = (requests = 8, model = 'lab/first'): BenchRun => run({
  id: 'original', bench_id: 'llm-inference', nodes: ['spark2'],
  params: { base_url: 'http://127.0.0.1:8123', model: '', prompt_tokens: 1024, max_tokens: 64, sweep: true, concurrency: 4, requests },
  results: [result({ node_id: 'spark2', metric: 'peak_output_tok_s', value: 181, extras: { model, engine: 'vllm' } })],
});

const multi = (): BenchRun => {
  const original = source();
  original.nodes.push('spark1');
  original.results.push(result({ node_id: 'spark1', metric: 'peak_output_tok_s', value: 134, extras: { model: 'lab/other' } }));
  original.metadata.recipes = {
    spark1: { owner: 'lab', repo: 'other', sha: 'aa000011' },
    spark2: { owner: 'lab', repo: 'first', sha: 'bb000022' },
  };
  return original;
};

function pendingServeList() {
  let resolve: (list: Serve[]) => void = () => undefined;
  const promise = new Promise<Serve[]>((done) => { resolve = done; });
  return { promise, resolve };
}

function reconnect() {
  vi.spyOn(api, 'events').mockResolvedValue([]);
  act(() => { useConnection.setState({ status: 'reconnecting' }); });
  act(() => {
    useConnection.setState({ status: 'live', everLive: true });
    dispatch({ type: 'hello', cluster: {
      nodes: [], demo: true, version: '0.6.0', server_time: Date.now() / 1000,
      settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
    } });
  });
}

function open(path: string, specs: BenchSpec[] = [MATMUL, LLM_SPEC]) {
  window.history.replaceState(null, '', path);
  vi.spyOn(benchApi, 'catalog').mockResolvedValue(specs);
  vi.spyOn(benchApi, 'runs').mockResolvedValue([]);
  const create = vi.spyOn(benchApi, 'create').mockReturnValue(new Promise<BenchRun>(() => undefined));
  render(<Home />);
  return create;
}

const configure = () => screen.findByRole('dialog', { name: 'Configure LLM inference' });

beforeEach(() => {
  useConnection.setState({ status: 'live', everLive: true });
  useCluster.setState({ order: ['spark1', 'spark2'], nodes: {} });
});

afterEach(() => {
  cleanup();
  stopSession();
  liveStore.removeNode('spark2');
  useBench.setState({ runs: {}, trialSnapshots: {} });
  useServes.setState({ serves: {} });
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('inference benchmark handoff', () => {
  it('opens a quick sweep for the exact model and port, with a separate confirmation before any load', async () => {
    const create = open(`${link}&node=spark2&port=8123&host=%3A%3A1&model=org%2Fmodel%3AQ4`);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Endpoint')).toHaveValue('http://[::1]:8123');
    expect(dialog.getByLabelText('Model')).toHaveValue('org/model:Q4');
    expect(dialog.getByText(/Discovery can shorten file paths/)).toBeInTheDocument();
    expect(dialog.getByLabelText('Workload preset')).toHaveDisplayValue('Interactive chat');
    expect(dialog.getByRole('radio', { name: /spark2/ })).toBeChecked();
    expect(dialog.getByRole('switch', { name: 'Sweep concurrency' })).toBeChecked();
    expect(dialog.getByLabelText('Concurrency')).toHaveValue('8');
    expect(dialog.getByLabelText('Requests')).toHaveValue('8');
    fireEvent.click(dialog.getByRole('button', { name: /Review & run/ }));
    expect(screen.getByText('http://[::1]:8123')).toBeInTheDocument();
    expect(screen.getByText('org/model:Q4')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(create).toHaveBeenCalledExactlyOnceWith({
      bench_id: 'llm-inference', nodes: ['spark2'], confirm: true,
      params: { base_url: 'http://[::1]:8123', model: 'org/model:Q4', prompt_tokens: 512, max_tokens: 128, sweep: true, concurrency: 8, requests: 8 },
    });
  });

  it('uses the matching live model, head and revision when coming from a serving recipe', async () => {
    const recipe = serve({ head: 'spark2', port: 8123, status: 'serving' });
    const frame = sample as unknown as Sample;
    const primary = frame.llm?.[0] as ModelServerSample;
    const other = { ...primary, port: 8123, models: [{ name: 'lab/target', id_shortened: false, context_len: null, size_bytes: null, vram_bytes: null, expires_ts: null }] };
    liveStore.pushSample({ ...frame, node_id: recipe.head, llm: [primary, other] });
    liveStore.flush();
    const card = render(<ServePanel serve={recipe} />);
    const path = screen.getByRole('link', { name: 'Benchmark this model' }).getAttribute('href') ?? '';
    card.unmount();
    vi.spyOn(recipesApi, 'serves').mockResolvedValue([recipe]);
    const create = open(path);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:8123');
    expect(dialog.getByLabelText('Model')).toHaveValue('lab/target');
    expect(dialog.getByText(/Quartz-70B-2x-vLLM at commit 3f9c2ab on spark2/)).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: /spark2/ })).toBeChecked();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(window.location.search).toBe('?node=spark2');
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an ended serve instead of reusing its port', async () => {
    useServes.setState({ serves: { sv1: serve({ status: 'stopped' }) } });
    open(`${link}&node=spark1&port=8000&serve=sv1`);
    expect(await screen.findByText(/no longer serving/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['stopped', 'absent'] as const)('reconciles a fresh-tab recipe link when the original serve is %s on reconnect', async (status) => {
    const active = serve({ status: 'serving' });
    const next = serve({ status: 'serving', id: 'replacement' });
    const list = vi.spyOn(recipesApi, 'serves')
      .mockResolvedValueOnce([active])
      .mockResolvedValueOnce(status === 'absent' ? [next] : [next, serve({ status: 'stopped' })]);
    const create = open(`${link}&node=spark1&port=8000&serve=sv1`);
    await configure();
    expect(useServes.getState().serves.sv1?.status).toBe('serving');
    reconnect();
    expect(await screen.findByText(/no longer serving/)).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
    expect(useServes.getState().serves.sv1?.status).toBe(status === 'absent' ? undefined : 'stopped');
    expect(useServes.getState().serves.replacement?.status).toBe('serving');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps newer stream data when a reconnect list omits that id', async () => {
    const active = serve({ status: 'serving' });
    const refresh = pendingServeList();
    vi.spyOn(recipesApi, 'serves').mockResolvedValueOnce([active]).mockReturnValueOnce(refresh.promise);
    open(`${link}&node=spark1&port=8000&serve=sv1`);
    await configure();
    reconnect();
    act(() => { dispatch({ type: 'serve', serve: { ...active, phase: 'ready' } }); });
    await act(async () => { refresh.resolve([]); await refresh.promise; });
    expect(useServes.getState().serves.sv1?.phase).toBe('ready');
    expect(await configure()).toBeInTheDocument();
  });

  it('ignores a late recipe response after leaving the benchmark page', async () => {
    const pending = pendingServeList();
    const list = vi.spyOn(recipesApi, 'serves').mockReturnValue(pending.promise);
    open(`${link}&node=spark1&port=8000&serve=sv1`);
    await waitFor(() => { expect(list).toHaveBeenCalledOnce(); });
    cleanup();
    await act(async () => { pending.resolve([serve({ status: 'serving' })]); await pending.promise; });
    expect(useServes.getState().serves).toEqual({});
  });

  it('ignores an older list arriving after a fresh-tab reconnect finds no active recipe', async () => {
    const pending = pendingServeList();
    const list = vi.spyOn(recipesApi, 'serves').mockReturnValueOnce(pending.promise).mockResolvedValueOnce([]);
    const create = open(`${link}&node=spark1&port=8000&serve=sv1`);
    await waitFor(() => { expect(list).toHaveBeenCalledOnce(); });
    reconnect();
    expect(await screen.findByText(/no longer serving/)).toBeInTheDocument();
    await act(async () => { pending.resolve([serve({ status: 'serving' })]); await pending.promise; });
    expect(list).toHaveBeenCalledTimes(2);
    expect(useServes.getState().serves).toEqual({});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('shows a missing model explicitly when a recipe has no discovery data', async () => {
    useServes.setState({ serves: { sv1: serve({ status: 'serving' }) } });
    open(`${link}&node=spark1&port=8000&serve=sv1`);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Model')).toHaveValue('');
    expect(dialog.getByText(/No exact model ID was provided/)).toBeInTheDocument();
  });

  it.each([[8, 128], [256, 256]])('validates the resolved id from a %i-request sweep with %i requests per level', async (before, expected) => {
    const original = source(before);
    vi.spyOn(benchApi, 'run').mockResolvedValue(original);
    open(`${link}&from=original&validation=1`);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:8123');
    expect(dialog.getByLabelText('Model')).toHaveValue('lab/first');
    expect(dialog.getByLabelText('Requests')).toHaveValue(String(expected));
    expect(dialog.getByLabelText('Prompt length')).toHaveValue('1024');
    expect(dialog.getByLabelText('Output length')).toHaveValue('64');
    expect(dialog.getByLabelText('Concurrency')).toHaveValue('4');
    expect(dialog.getByRole('switch', { name: 'Sweep concurrency' })).toBeChecked();
    expect(dialog.getByRole('radio', { name: /spark2/ })).toBeChecked();
    expect(original.params.model).toBe('');
    expect(original.params.requests).toBe(before);
  });

  it('keeps the original request count on ordinary Run again', async () => {
    useBench.setState({ runs: { original: source(12) } });
    open(`${link}&from=original`);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Requests')).toHaveValue('12');
    expect(dialog.getByLabelText('Model')).toHaveValue('lab/first');
  });

  it('keeps the first-served choice with a warning when a discovered ID cannot be entered on Run again', async () => {
    const original = source(8, '/models/My Model/movie.gguf');
    useBench.setState({ runs: { original } });
    const create = open(`${link}&from=original`);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Model')).toHaveValue('');
    fireEvent.click(dialog.getByRole('button', { name: /Review & run/ }));
    const review = within(screen.getByRole('region', { name: 'Benchmark review' }));
    expect(review.getByText(/first model the server lists/)).toBeVisible();
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ nodes: original.nodes, params: original.params }));
  });

  it.each(['/models/My Model/movie.gguf', 'org/chat+tools', 'a'.repeat(201)])(
    'never silently validates a different model when the ID cannot be entered (case %#)', async (model) => {
      const original = source(8, model);
      useBench.setState({ runs: { original } });
      const create = open(`${link}&from=original&validation=1`);
      const problem = await screen.findByRole('alert');
      expect(problem).toHaveTextContent(/model ID cannot be sent explicitly/);
      expect(problem).toHaveTextContent(/model alias/);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(create).not.toHaveBeenCalled();
    });

  it('pins the same Unicode model ID the agent accepts for validation', async () => {
    const original = source(8, 'org/千问-3');
    useBench.setState({ runs: { original } });
    const create = open(`${link}&from=original&validation=1`);
    const dialog = within(await configure());
    fireEvent.click(dialog.getByRole('button', { name: /Review & run/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      nodes: original.nodes, params: { ...original.params, model: 'org/千问-3', requests: 128 },
    }));
  });

  it.each([true, false])('a mixed alias only permits an ordinary repeat (validation %s)', async (validation) => {
    const original = source();
    original.results = original.results.map((r) => ({ ...r, extras: { ...r.extras, response_model_inconsistent: true } }));
    useBench.setState({ runs: { original } });
    const create = open(`${link}&from=original${validation ? '&validation=1' : ''}`);
    if (validation) {
      expect(await screen.findByRole('alert')).toHaveTextContent('one consistent model');
      expect(screen.queryByRole('dialog')).toBeNull();
    } else {
      expect(within(await configure()).getByLabelText('Model')).toHaveValue('lab/first');
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('preserves the blank first-served choice for an ordinary multi-client repeat', async () => {
    useBench.setState({ runs: { original: multi() } });
    open(`${link}&from=original`, [{ ...LLM_SPEC, max_nodes: null }]);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Model')).toHaveValue('');
    expect(dialog.getByRole('checkbox', { name: /spark1/ })).toBeChecked();
    expect(dialog.getByRole('checkbox', { name: /spark2/ })).toBeChecked();
  });

  it.each([['spark1', 'lab/other'], ['spark2', 'lab/first']])('validates only %s with its measured model %s', async (client, model) => {
    useBench.setState({ runs: { original: multi() } });
    const create = open(`${link}&from=original&validation=1&validateNode=${client}`, [{ ...LLM_SPEC, max_nodes: null }]);
    const dialog = within(await configure());
    expect(dialog.getByLabelText('Model')).toHaveValue(model);
    expect(dialog.getByText(/validating .* only/)).toHaveTextContent(client === 'spark1' ? 'lab/other@aa00001' : 'lab/first@bb00002');
    expect(dialog.getByLabelText('Requests')).toHaveValue('128');
    expect(dialog.getByRole('checkbox', { name: new RegExp(client) })).toBeChecked();
    expect(dialog.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(window.location.search).toBe('');
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['', '&validateNode=spark3', '&validateNode=spark1'])(
    'rejects missing, unrecognized or unmeasured validation clients (%s)', async (selector) => {
      const original = multi();
      original.results.pop();
      useBench.setState({ runs: { original } });
      open(`${link}&from=original&validation=1${selector}`);
      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t open this inference benchmark');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

  it('refuses to validate a missing run and allows dismissing the problem', async () => {
    vi.spyOn(benchApi, 'run').mockRejectedValue(new Error('The saved run has been deleted.'));
    const create = open(`${link}&from=original&validation=1`);
    expect(await screen.findByRole('alert')).toHaveTextContent('The saved run has been deleted.');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(window.location.search).toBe('');
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['port=90000&node=spark2', 'host=8.8.8.8&port=8000&node=spark2', 'port=8000', 'validation=1', 'from=other&validation=1'])(
    'does not substitute another job, node or endpoint for %s', async (search) => {
      useBench.setState({ runs: { other: run({ id: 'other' }) } });
      const create = open(`${link}&${search}`);
      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t open this inference benchmark');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(create).not.toHaveBeenCalled();
    });

  it.each([link, '/benchmarks?configure=1&bench=llm-inference'])('explains a missing inference benchmark for %s', async (path) => {
    open(`${path}&node=spark1&port=8123`, [MATMUL]);
    expect(await screen.findByRole('alert')).toHaveTextContent('LLM inference is unavailable');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
