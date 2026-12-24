import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, benchApi } from '../../../lib/api';
import type { BenchSpec, CodingPlan, LoadedModel, ModelServerSample, NodeState, Sample } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { useConnection } from '../../../store/connection';
import { liveStore } from '../../../store/live';
import { useServes } from '../../../store/serve';
import { stopSession } from '../../../store/session';
import sample from '../../../test/fixtures/sample.json';
import { AGENT_DEFAULTS, K } from '../../fit/goals';
import { serve } from '../../recipes/fixtures';
import { ModelBenchmarkLink } from '../../shared/ModelBenchmarkLink';
import { llmRun, LLM_SPEC } from '../streams/fixtures';
import { CodingTest } from './CodingTest';
import { TestResults } from './TestResults';
import { buildTrials } from './workload';

const frame = sample as unknown as Sample;
const coder: LoadedModel = {
  name: 'org/coder:Q4', id_shortened: false, served_context_tokens: 256 * K, context_len: 1024 * K,
  size_bytes: null, expires_ts: null, vram_bytes: null,
};
const direct = 'node=spark1&port=8000&model=org%2Fcoder%3AQ4';
const liveCache = { ...coder, cache_tokens_at_limit: 896 * K };
const boot = [
  "non-default args: {'max_num_seqs': 8, 'tensor_parallel_size': 2}",
  'GPU KV cache size: 917,504 tokens, Maximum concurrency for 262,144 tokens per request: 3.50x',
  'Unrelated message from /private/weights',
].join('\n');

function publish(models = [coder], changes: Partial<ModelServerSample> = {}) {
  const server = frame.llm?.[0];
  if (!server) throw Error('Missing vLLM fixture');
  const ts = (liveStore.latest('spark1')?.ts ?? frame.ts) + 1;
  const current = { ...server, scraped_ts: ts, models, ...changes };
  act(() => {
    liveStore.pushSample({ ...frame, ts, node_id: 'spark1', llm: [current] });
    liveStore.flush();
  });
  return current;
}

async function open(query = direct, spec: BenchSpec = LLM_SPEC) {
  window.history.replaceState(null, '', '/benchmarks/coding?' + query);
  vi.spyOn(benchApi, 'catalog').mockResolvedValue([spec]);
  render(<CodingTest />);
  return screen.findByRole('combobox', { name: 'Model' });
}

const startup = () => screen.getByRole('checkbox', { name: /use startup limits/i });
const compare = () => screen.getByRole('checkbox', { name: /compare windows/i });
const consent = () => screen.getByRole('checkbox', { name: /from spark[12]/i });
const start = () => screen.getByRole('button', { name: /start coding test/i });
const noReview = () => {
  expect(screen.queryByRole('button', { name: /start coding test/i })).not.toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: /from spark[12]/i })).not.toBeInTheDocument();
};
const edit = (label: string, value: string) => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const windows = () => screen.queryAllByText(/^[\d,K]+ window$/).map((e) => e.textContent);
const upload = (file: File) => {
  fireEvent.change(screen.getByLabelText('Engine startup report'), { target: { files: [file] } });
};

const node = (node_id: string): NodeState => ({
  node_id, status: 'online', info: null, url: '', since: 0, last_sample_ts: null, error: null, next_retry_ts: null,
});

beforeEach(() => {
  vi.spyOn(benchApi, 'create').mockRejectedValue(new Error('Unexpected load test'));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')));
  useConnection.setState({ status: 'live', everLive: true });
  for (const id of ['spark1', 'spark2']) useCluster.getState().setNode(node(id));
});

afterEach(() => {
  cleanup();
  stopSession();
  liveStore.removeNode('spark1');
  useCluster.setState(useCluster.getInitialState());
  useServes.setState(useServes.getInitialState());
  window.history.replaceState(null, '', '/');
  expect(benchApi.create).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('startup limits on a running model', () => {
  it('imports locally, budgets full windows and requires fresh consent after clearing the report', async () => {
    publish();
    await open();
    expect(screen.getByText(/shared cache capacity is unknown/i)).toBeInTheDocument();
    fireEvent.click(consent());
    expect(start()).toBeEnabled();
    fireEvent.click(startup());
    noReview();
    upload(new File([boot], 'private-launch.log'));
    expect(await screen.findByText(/read vLLM startup values/i)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/private-launch|private\/weights/);
    expect(window.location.search).toBe('?' + direct);
    expect(screen.getByLabelText('Cache accounting')).toHaveDisplayValue('Full windows');
    expect(screen.getByLabelText('Total KV tokens')).toHaveValue('917504');
    expect(screen.getByLabelText('Per-request limit')).toHaveValue('262144');
    expect(screen.getByLabelText('Max sequences')).toHaveValue('8');
    expect(screen.queryByLabelText('Reserved GiB per rank')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Cache block tokens')).not.toBeInTheDocument();
    expect(screen.getByText('3 agents × 256K')).toBeInTheDocument();
    expect(screen.getAllByText('1 → 2 → 3 streams')).toHaveLength(3);
    expect(start()).toBeDisabled();
    fireEvent.click(consent());
    fireEvent.click(screen.getByRole('button', { name: /clear limits/i }));
    expect(screen.getByLabelText('Per-request limit')).toHaveValue('');
    expect(screen.getByLabelText('Total KV tokens')).toHaveValue('');
    expect(screen.queryByText('3 agents × 256K')).not.toBeInTheDocument();
    noReview();
    fireEvent.click(startup());
    expect(screen.getAllByText('1 → 2 → 4 → 8 streams')).toHaveLength(3);
    expect(start()).toBeDisabled();
  });

  it('requires missing scheduler limits and forgets the prior numbers after a rejected replacement', async () => {
    publish([liveCache]);
    await open();
    fireEvent.click(startup());
    upload(new File([boot.split('\n').slice(1).join('\n')], 'partial.txt'));
    await screen.findByText(/read vLLM startup values/i);
    expect(screen.getByLabelText('Max sequences')).toHaveValue('');
    noReview();
    edit('Max sequences', '2');
    expect(screen.getByText('2 agents × 256K')).toBeInTheDocument();
    edit('Max sequences', '8');
    edit('Total KV tokens', '2048K');
    expect(screen.getByText('3 agents × 256K')).toBeInTheDocument();
    upload(new File([boot, '\n', boot], 'two-boots.log'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/single supported startup/i);
    expect(screen.getByLabelText('Max sequences')).toHaveValue('');
    expect(screen.getByLabelText('Total KV tokens')).toHaveValue('');
    noReview();
  });

  it('adds a measured balance point for divisible blocks and recalculates for full windows', async () => {
    publish();
    await open();
    fireEvent.click(startup());
    edit('Per-request limit', '256K');
    edit('Total KV tokens', '1200K');
    edit('Max sequences', '8');
    edit('Cache block tokens', '16');
    expect(screen.getByText('6 agents × 200K')).toBeInTheDocument();
    expect(windows()).toEqual(['128K window', '192K window', '200K window', '256K window']);
    fireEvent.click(consent());
    edit('Cache accounting', 'windows');
    expect(screen.getByLabelText('Total KV tokens')).toHaveValue('');
    noReview();
    edit('Total KV tokens', '1200K');
    expect(screen.getByText('4 agents × 256K')).toBeInTheDocument();
    expect(windows()).toEqual(['128K window', '192K window', '256K window']);
    expect(start()).toBeDisabled();
  });

  it('binds imported limits to the observed process even if a replacement serves the same URL and ID', async () => {
    const select = await open();
    expect(select).toHaveValue('');
    noReview();
    publish([coder], { pid: 832 });
    fireEvent.click(startup());
    upload(new File([boot], 'startup.log'));
    await screen.findByText('3 agents × 256K');
    fireEvent.click(consent());
    expect(start()).toBeEnabled();
    publish([coder], { pid: 914 });
    expect(startup()).not.toBeChecked();
    expect(screen.queryByText('3 agents × 256K')).not.toBeInTheDocument();
    expect(screen.getByText(/shared cache capacity is unknown/i)).toBeInTheDocument();
    expect(start()).toBeDisabled();
    publish([{ ...coder, name: 'replacement' }]);
    expect(select).toHaveValue('');
    noReview();
  });

  it('discards an in-flight log when the user opts out of its limits', async () => {
    publish();
    await open();
    fireEvent.click(startup());
    const file = new File([boot], 'startup.log');
    const chunk = file.slice();
    const bytes = await chunk.arrayBuffer();
    let finish: (bytes: ArrayBuffer) => void = () => undefined;
    const pending = new Promise<ArrayBuffer>((resolve) => { finish = resolve; });
    const read = vi.spyOn(chunk, 'arrayBuffer').mockReturnValue(pending);
    vi.spyOn(file, 'slice').mockReturnValue(chunk);
    upload(file);
    await waitFor(() => { expect(read).toHaveBeenCalledOnce(); });
    expect(screen.getByLabelText('Max sequences')).toBeDisabled();
    fireEvent.click(startup());
    await act(async () => { finish(bytes); await pending; });
    expect(startup()).not.toBeChecked();
    expect(screen.queryByLabelText('Max sequences')).not.toBeInTheDocument();
  });
});

describe('live targets and workload review', () => {
  it('follows the actual server link, using the full-window cache ratio for every sweep and estimate', async () => {
    const server = publish([liveCache], { connect_host: 'fd00::5' });
    const card = render(<ModelBenchmarkLink node="spark1" port={server.port} server={server} />);
    const href = screen.getByRole('link', { name: /test coding agents/i }).getAttribute('href');
    const link = new URL(href ?? '', window.location.href);
    expect(link.pathname).toBe('/benchmarks/coding');
    card.unmount();
    const select = await open(link.search.slice(1));
    expect(select).toHaveDisplayValue(/org\/coder:Q4.*spark1 port 8000/);
    expect(screen.getByRole('link', { name: /plan a model load/i })).toHaveAttribute('href', '/fit');
    expect(screen.getByRole('link', { name: /all benchmarks/i })).toHaveAttribute('href', '/benchmarks');
    expect(screen.getByText(/http:\/\/\[fd00::5\]:8000/)).toHaveTextContent('256K per request');
    expect(screen.getByText(/live cache report/i)).toHaveTextContent('896K equivalent tokens');
    expect(screen.getByRole('status')).toHaveTextContent('3 agents × 256K · 248K input and 8K reply each');
    expect(screen.getByRole('status')).toHaveTextContent(/advertised cache/i);
    expect(screen.getByLabelText('Agent limit')).toHaveValue('8');
    expect(compare()).toBeChecked();
    expect(windows()).toEqual(['128K window', '192K window', '256K window']);
    expect(screen.getAllByText('1 → 2 → 3 streams')).toHaveLength(3);
    expect(screen.getByText('18 requests · ~3,354,624 input tokens')).toBeInTheDocument();
    expect(screen.getByText(/roughly 29 min/)).toBeInTheDocument();
    expect(consent()).not.toBeChecked();
    expect(start()).toBeDisabled();
  });

  it('uses a Fit recipe link to test just the selected window with the launched limits', async () => {
    const launch = serve({ status: 'serving', capacity: {
      ranks: 2, bytes_per_rank: 80 * 2 ** 30, pool_tokens: 1200 * K, partitions: 1,
      block_tokens: 16, context_tokens: 256 * K, max_sequences: 8,
    } });
    useServes.getState().upsert([launch]);
    publish();
    const query = new URLSearchParams({
      recipe: launch.repo, node: launch.head, agents: '6', min: '131072', context: '204800', reply: '16384',
    });
    await open(query.toString(), { ...LLM_SPEC, no_estimate: ['spark1'] });
    expect(screen.getByLabelText('Minimum context')).toHaveValue('128K');
    expect(screen.getByLabelText('Target context')).toHaveValue('200K');
    expect(screen.getByLabelText('Reply reserve')).toHaveValue('16K');
    expect(screen.getByLabelText('Agent limit')).toHaveValue('6');
    expect(screen.queryByRole('checkbox', { name: /use startup limits/i })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('6 agents × 200K · 184K input and 16K reply each');
    expect(screen.getByRole('status')).toHaveTextContent(/launched recipe/i);
    expect(compare()).not.toBeChecked();
    expect(windows()).toEqual(['200K window']);
    expect(screen.getByText('1 → 2 → 4 → 6 streams')).toBeInTheDocument();
    expect(screen.getByText('13 requests · ~2,422,784 input tokens')).toBeInTheDocument();
    expect(screen.queryByText(/roughly/)).not.toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it('keeps consent for a rate update and revokes it for a cache, API, goal or sweep change', async () => {
    publish([liveCache]);
    await open();
    fireEvent.click(consent());
    publish([liveCache], { values: { running: 2 } });
    expect(start()).toBeEnabled();
    publish([{ ...liveCache, cache_tokens_at_limit: 512 * K }]);
    expect(screen.getByText('2 agents × 256K')).toBeInTheDocument();
    expect(start()).toBeDisabled();
    for (const change of [
      () => { edit('Inference API', 'completions'); },
      () => { edit('Reply reserve', '16K'); },
      () => { fireEvent.click(compare()); },
    ]) {
      fireEvent.click(consent());
      expect(start()).toBeEnabled();
      change();
      expect(consent()).not.toBeChecked();
      expect(start()).toBeDisabled();
    }
    expect(windows()).toEqual(['256K window']);
    expect(screen.getByText('~243,712 input each')).toBeInTheDocument();
  });

  it('requires a fresh selection after an explicitly chosen server restarts', async () => {
    const user = userEvent.setup();
    publish([coder, { ...coder, name: 'unverified', id_shortened: true }, { ...coder, name: 'bad id' }]);
    const select = await open('node=spark1&port=8000&model=unverified');
    expect(select).toHaveValue('');
    expect(screen.queryByRole('option', { name: /unverified|bad id/ })).not.toBeInTheDocument();
    noReview();
    await user.selectOptions(select, screen.getByRole('option', { name: /org\/coder:Q4/ }));
    fireEvent.click(consent());
    expect(start()).toBeEnabled();
    publish([coder], { pid: 937 });
    expect(screen.getByRole('alert')).toHaveTextContent(/server changed/i);
    expect(select).toHaveValue('');
    noReview();
    await user.selectOptions(select, screen.getByRole('option', { name: /org\/coder:Q4/ }));
    expect(start()).toBeDisabled();
  });

  it('matches manual /v1 entries to discovery, while rejecting invalid addresses and IDs', async () => {
    publish([liveCache]);
    const select = await open('node=spark1');
    expect(select).toHaveValue('');
    edit('Model', 'manual');
    expect(screen.getByLabelText('Client node')).toHaveValue('spark1');
    edit('Endpoint', 'http://127.0.0.1:9750');
    edit('Exact model ID', coder.name);
    noReview();
    edit('Endpoint', ' http://127.0.0.1:8000/v1/ ');
    edit('Exact model ID', 'bad model');
    noReview();
    edit('Exact model ID', ' org/coder:Q4 ');
    expect(screen.getByText('3 agents × 256K')).toBeInTheDocument();
    expect(screen.getAllByText('1 → 2 → 3 streams')).toHaveLength(3);
    fireEvent.click(startup());
    edit('Max sequences', '3');
    edit('Client node', 'spark2');
    expect(startup()).not.toBeChecked();
    expect(screen.queryByText(/live cache report/i)).not.toBeInTheDocument();
    expect(screen.getByText(/window is unverified/i)).toBeInTheDocument();
    expect(start()).toBeDisabled();
    fireEvent.click(consent());
    edit('Exact model ID', 'another/model');
    expect(start()).toBeDisabled();
    expect(location.search).toBe('?node=spark1');
  });
});

it('shows measured overlap beside agent count and keeps queued replies out of the recommendation', () => {
  const plan = buildTrials({
    target: { node: 'spark1', url: 'http://127.0.0.1:8000', model: coder.name, limit: 256 * K },
    goals: AGENT_DEFAULTS, api: 'chat', spec: LLM_SPEC, compare: false, demo: false,
  });
  if (typeof plan === 'string') throw Error(plan);
  const trial = plan.trials[0];
  if (!trial) throw Error('Missing trial');
  const prompt = Number(trial.job.prompt_tokens);
  const levels = trial.levels.map((level, i) => ({
    level, requests: level, ok: level, failed: 0, ttft_p95_ms: 1000, decode_tok_s_p10: 20, decode_samples: level,
    overlap_streams: [1, undefined, 1, 4][i], completion_tokens_source: 'usage', completion_tokens: level * 128,
    prompt_tokens_source: 'usage', prompt_tokens: level * prompt, prompt_tokens_min: prompt, prompt_tokens_max: prompt,
  }));
  const run = llmRun({ status: 'succeeded', params: trial.job, detail: { llm: { levels } } });
  render(<TestResults plan={plan} state={{ phase: 'complete', index: 0, runs: [run] }} onStop={vi.fn()} onReset={vi.fn()} />);
  expect(screen.getByRole('columnheader', { name: 'Peak overlap' })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /256K 2 — .*Decode overlap unknown/ })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /256K 4 1 .*No decode overlap/ })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: /256K 8 4 .*Partial decode overlap/ })).toBeInTheDocument();
  edit('Decode p10, min (tok/s)', '0');
  expect(screen.getByRole('heading', { name: '1 agent × 256K' })).toBeInTheDocument();
});

describe('setup validity', () => {
  it('rejects invalid linked goals and resets the form on a different handoff', async () => {
    publish([liveCache]);
    await open(direct + '&agents=32&context=64K');
    expect(screen.getByLabelText('Agent limit')).toHaveValue('32');
    noReview();
    edit('Agent limit', '3');
    noReview();
    edit('Target context', '192K');
    expect(windows()).toEqual(['192K window']);
    fireEvent.click(consent());
    act(() => { window.history.replaceState(null, '', '/benchmarks/coding?' + direct); });
    expect(screen.getByLabelText('Agent limit')).toHaveValue('8');
    expect(screen.getByLabelText('Minimum context')).toHaveValue('128K');
    expect(screen.getByLabelText('Target context')).toHaveValue('256K');
    expect(screen.getByLabelText('Reply reserve')).toHaveValue('8K');
    expect(compare()).toBeChecked();
    expect(start()).toBeDisabled();
  });

  it('blocks windows below the minimum or without one complete cache allocation', async () => {
    publish([{ ...coder, served_context_tokens: 64 * K }]);
    await open();
    expect(screen.getByRole('status')).toHaveTextContent(/64K.+128K/);
    noReview();
    publish([{ ...coder, cache_tokens_at_limit: 256 * K - 1 }]);
    expect(screen.getByRole('status')).toHaveTextContent(/no agent fits/i);
    noReview();
  });

  it('drops consent on disconnect and requires a fresh review after reconnecting', async () => {
    publish([liveCache]);
    await open();
    fireEvent.click(consent());
    expect(start()).toBeEnabled();
    act(() => { useConnection.setState({ status: 'reconnecting' }); });
    noReview();
    expect(screen.getByText(/reconnect to the console/i)).toBeInTheDocument();
    expect(screen.queryByText(/live cache report/i)).not.toBeInTheDocument();
    expect(screen.queryByText('3 agents × 256K')).not.toBeInTheDocument();
    await act(async () => {
      useConnection.setState({ status: 'live', everLive: true });
      await Promise.resolve();
    });
    expect(screen.getByText(/live cache report/i)).toBeInTheDocument();
    expect(screen.getByText('3 agents × 256K')).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it('marks simulated loads without offering a hardware time estimate', async () => {
    useCluster.getState().setHello({
      nodes: [node('spark1')], demo: true, server_time: frame.ts, version: '0.6.0',
      settings: { energy_rate_per_kwh: 0.2, currency: 'USD', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
    });
    publish([liveCache]);
    await open();
    expect(screen.getByText('Simulated')).toBeInTheDocument();
    expect(screen.queryByText(/roughly/)).not.toBeInTheDocument();
    expect(consent()).toHaveAccessibleName(/run this demo/i);
    expect(start()).toBeDisabled();
  });
});

const servingID = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
const layoutID = 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3';
const packedServer = { ...coder, name: servingID, served_context_tokens: 500000, cache_tokens_at_limit: 2278965 };
const packedQuery = 'node=spark1&port=8000&model=' + encodeURIComponent(servingID);
const packedBoot = [
  "non-default args: {'model': '" + layoutID + "', 'served_model_name': ['" + servingID + "'], " +
    "'tensor_parallel_size': 2, 'nnodes': 2, 'max_num_seqs': 16, 'kv_cache_memory_bytes': 6442450944, " +
    "'max_model_len': 500000, 'max_num_batched_tokens': 8192, 'kv_cache_dtype': 'fp8', 'quantization': 'exl3', " +
    "'speculative_config': {'method': 'dspark', 'num_speculative_tokens': 5}}",
  'GPU KV cache size: 2,278,965 tokens, Maximum concurrency for 500,000 tokens per request: 4.56x',
].join('\n');
const verifyBoot = () => screen.queryByRole('checkbox', { name: /verified this 1214/ });
const referencePlan = (): CodingPlan => ({
  devices: [], context_limit: 500000, kv_bytes_per_token: null, single_min_bytes: null, tp2_min_bytes: 113.5 * 2 ** 30,
  tp2_issue: null, options: [], recommended: null, issue: 'No spare memory for another load',
  launch_options: [{
    configuration: '6g-8192', prefill_tokens: 8192, cache_bytes: 6 * 2 ** 30, rank_bytes: 116 * 2 ** 30,
    scheduler_slots: 16, equivalent_at_limit: 2278965, windows: [500000, 500000, 500000, 500000, 430575, 311279, 226031, 162159],
    agents: 7, context_tokens: 220 * K, fits_memory: false, short_bytes: 115 * 2 ** 30,
  }],
});

describe('matching the running 1214 profile', () => {
  it('keeps the four-slot plan through the full comparison and a conflicting 16-slot startup', async () => {
    publish([{ ...packedServer, cache_tokens_at_limit: 2777314 }]);
    const response = referencePlan();
    const layout = response.launch_options?.[0];
    if (!layout) throw Error('Missing launch fixture');
    Object.assign(layout, {
      configuration: '6g-4096', prefill_tokens: 4096, equivalent_at_limit: 2777314,
      windows: [500000, 500000, 500000, 500000, 500000, 452207, 366959, 303087],
    });
    const lookup = vi.spyOn(api, 'fitPlan').mockResolvedValue(response);
    const select = await open('node=spark1&deepseek=6g-4096&slots=4&context=262144&min=131072&reply=8192&agents=8&compare=1');
    await userEvent.setup().selectOptions(select, screen.getByRole('option', { name: /DeepSeek-V4/ }));
    expect(screen.getByLabelText('Agent limit')).toHaveValue('8');
    expect(screen.getByText(/1214 plan uses 4 scheduler slots/i)).toBeVisible();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(screen.getAllByText('1 → 2 → 4 streams')).toHaveLength(3);
    expect(lookup).not.toHaveBeenCalled();

    fireEvent.click(startup());
    const log = packedBoot.replace('8192', '4096').replace('2,278,965', '2,777,314').replace('4.56x', '5.55x');
    upload(new File([log], 'sixteen.log'));
    await screen.findByText(/Startup settings differ/);
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(screen.getAllByText('1 → 2 → 4 streams')).toHaveLength(3);
    edit('Max sequences', '2');
    expect(screen.getByText('2 agents × 256K')).toBeVisible();
    expect(screen.getAllByText('1 → 2 streams')).toHaveLength(3);
  });

  it('caps a manual 1214 load without inferring capacity or restricting a different model', async () => {
    await open('node=spark1&deepseek=6g-4096&slots=4');
    edit('Model', 'manual');
    edit('Endpoint', 'http://127.0.0.1:8000');
    edit('Exact model ID', servingID);
    expect(screen.getByText(/shared cache capacity is unknown/i)).toBeVisible();
    expect(screen.queryByText('4 agents × 256K')).toBeNull();
    expect(screen.getAllByText('1 → 2 → 4 streams')).toHaveLength(3);
    edit('Exact model ID', coder.name);
    expect(screen.queryByText(/1214 plan uses 4 scheduler slots/i)).toBeNull();
    expect(screen.getAllByText('1 → 2 → 4 → 8 streams')).toHaveLength(3);
  });

  it('requires a corroborating startup log and fresh consent for both the projection and load', async () => {
    publish([packedServer]);
    const plan = vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery + '&deepseek=6g-8192');
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(plan).not.toHaveBeenCalled();
    fireEvent.click(startup());
    upload(new File([packedBoot], 'sensitive-launch-details.log'));
    const verify = await screen.findByRole('checkbox', { name: /verified this 1214/ });
    expect(verify).not.toBeChecked();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(plan.mock.calls[0]?.[0]).toEqual({
      ...AGENT_DEFAULTS, placement: 'tp2', launch: { model: layoutID, engine: 'vllm-e23-1214', configuration: 'auto' },
    });
    fireEvent.click(consent());
    fireEvent.click(verify);
    expect(screen.getByText('7 agents × 220K')).toBeVisible();
    expect(windows()).toEqual(['128K window', '158K window', '220K window', '256K window']);
    expect(screen.getByText(/57 requests ·/)).toBeVisible();
    expect(screen.getByLabelText('Cache accounting')).toHaveDisplayValue('1214 packed cache');
    expect(start()).toBeDisabled();
    fireEvent.click(consent());
    edit('Max sequences', '4');
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(start()).toBeDisabled();
    edit('Max sequences', '16');
    expect(verifyBoot()).toBeNull();
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['6g-8192', 2278964],
    ['5g-4096', 2278965],
  ] as const)('retains the tighter full-window estimate for conflicting %s and %i', async (mode, cache) => {
    publish([{ ...packedServer, cache_tokens_at_limit: cache }]);
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery + '&deepseek=' + mode);
    fireEvent.click(startup());
    upload(new File([packedBoot], 'conflict.log'));
    await screen.findByText(/Startup settings differ/);
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(screen.getByLabelText('Cache accounting')).toHaveDisplayValue('Full windows');
  });

  it('withdraws confirmed limits when the reported cache or process identity changes', async () => {
    publish([packedServer]);
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery);
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /verified this 1214/ }));
    expect(screen.getByText('7 agents × 220K')).toBeVisible();
    fireEvent.click(consent());
    publish([{ ...packedServer, cache_tokens_at_limit: 1851529 }], { pid: 1749 });
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('3 agents × 256K')).toBeVisible();
    expect(start()).toBeDisabled();
  });

  it('can verify the 4 GiB four-slot variant that fits three entire windows or four shorter ones', async () => {
    publish([{ ...packedServer, cache_tokens_at_limit: 1851529 }]);
    const response = referencePlan();
    const layout = response.launch_options?.[0];
    if (!layout) throw Error('Missing launch fixture');
    Object.assign(layout, {
      configuration: '4g-4096', cache_bytes: 4 * 2 ** 30, prefill_tokens: 4096, equivalent_at_limit: 1851529,
      scheduler_slots: 4, windows: [500000, 500000, 500000, 452207, 0, 0, 0, 0],
    });
    const plan = vi.spyOn(api, 'fitPlan').mockResolvedValue(response);
    await open(packedQuery + '&deepseek=4g-4096&slots=4');
    fireEvent.click(startup());
    const log = packedBoot.replace("'max_num_seqs': 16", "'max_num_seqs': 4").replace('8192', '4096')
      .replace('6442450944', '4294967296').replace('2,278,965', '1,851,529').replace('4.56x', '3.70x');
    upload(new File([log], 'four.log'));
    const opt = await screen.findByRole('checkbox', { name: /verified this 1214.*4 slots/ });
    expect(plan.mock.calls[0]?.[0]).toMatchObject({ launch: { scheduler_slots: 4 } });
    expect(screen.getByText('3 agents × 256K')).toBeVisible();
    fireEvent.click(opt);
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(screen.getAllByText('1 → 2 → 4 streams')).toHaveLength(3);
  });

  it.each(['&slots=4', '&slots=128'])('retains conservative accounting on a scheduler mismatch %s', async (slots) => {
    publish([packedServer]);
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery + '&deepseek=6g-8192' + slots);
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    await screen.findByText(/Startup settings differ/);
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
  });

  it('requires fresh confirmation after cache telemetry returns to its previous value', async () => {
    publish([packedServer]);
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery);
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /verified this 1214/ }));
    fireEvent.click(consent());
    publish([{ ...packedServer, cache_tokens_at_limit: 1800000 }]);
    publish([packedServer]);
    expect(startup()).not.toBeChecked();
    expect(verifyBoot()).toBeNull();
    expect(screen.getByText('4 agents × 256K')).toBeVisible();
    expect(start()).toBeDisabled();
  });

  it.each(['manual', 'detected'])('forgets a confirmed log on reconnect for a %s target', async (method) => {
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    if (method === 'detected') publish([packedServer]);
    const select = await open(packedQuery);
    if (method === 'manual') {
      fireEvent.change(select, { target: { value: 'manual' } });
      edit('Endpoint', 'http://127.0.0.1:8000');
      edit('Exact model ID', servingID);
    }
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /verified this 1214/ }));
    fireEvent.click(consent());
    act(() => { useConnection.setState({ status: 'reconnecting' }); });
    noReview();
    act(() => { useConnection.setState({ status: 'live' }); });
    expect(startup()).not.toBeChecked();
    expect(verifyBoot()).toBeNull();
    expect(start()).toBeDisabled();
  });

  it('requires a new token pool when changing how an imported report is charged', async () => {
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    const select = await open(packedQuery);
    fireEvent.change(select, { target: { value: 'manual' } });
    edit('Endpoint', 'http://127.0.0.1:8000');
    edit('Exact model ID', servingID);
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /verified this 1214/ }));
    edit('Cache accounting', 'blocks');
    expect(screen.getByLabelText('Total KV tokens')).toHaveValue('');
    expect(verifyBoot()).toBeNull();
    noReview();
  });

  it('preserves the original goals and resets load consent on a shorter run or a longer decode sample', async () => {
    publish([packedServer]);
    vi.spyOn(api, 'fitPlan').mockResolvedValue(referencePlan());
    await open(packedQuery + '&deepseek=6g-8192&slots=16&context=262144&min=131072&reply=8192&agents=8&compare=1');
    expect(compare()).toBeChecked();
    fireEvent.click(startup());
    upload(new File([packedBoot], 'launch.log'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /verified this 1214/ }));
    expect(screen.getByText(/57 requests ·/)).toBeVisible();
    fireEvent.click(consent());
    edit('Stream counts', 'one');
    expect(start()).toBeDisabled();
    expect(screen.getByText(/29 requests ·/)).toBeVisible();
    expect(screen.getByText('7 streams')).toBeVisible();
    fireEvent.click(consent());
    edit('Reply sample', '512');
    expect(screen.getByText(/samples up to 512 reply tokens/)).toBeVisible();
    expect(start()).toBeDisabled();
    fireEvent.click(compare());
    expect(screen.getByText(/6 requests ·/)).toBeVisible();
  });
});
