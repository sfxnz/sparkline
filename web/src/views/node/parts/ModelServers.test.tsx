import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ModelServerSample, NodeInfo, NodeState, Sample } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { useConnection } from '../../../store/connection';
import { liveStore } from '../../../store/live';
import sampleJson from '../../../test/fixtures/sample.json';
import gb10Info from '../../../test/fixtures/platforms/gb10/info.json';
import { ModelServersPanel } from './ModelServers';

const NODE = 'mtest';
const TS = sampleJson.ts;
const base = sampleJson as unknown as Sample;
const [vllm] = base.llm as [ModelServerSample, ModelServerSample];
const legacyModel = { name: 'model.gguf', context_len: null, size_bytes: null, vram_bytes: null, expires_ts: null };
const pathModel = { ...legacyModel, name: 'weights.gguf', id_shortened: true };
const info = (p: Partial<NodeInfo> = {}): NodeInfo => ({ ...(gb10Info as unknown as NodeInfo), node_id: NODE, ...p });

const open = (sample: Partial<Sample> | null, p: Partial<NodeState> = {}) => {
  const node: NodeState = { node_id: NODE, url: 'http://x:9750', status: 'online', since: 0, last_sample_ts: TS, error: null, info: info(), next_retry_ts: null, ...p };
  useCluster.setState({ clockOffset: 0, nodes: { [NODE]: node } });
  if (sample) {
    act(() => {
      liveStore.pushSample({ ...base, ...sample, node_id: NODE, ts: TS });
      liveStore.flush();
    });
  }
  render(<ModelServersPanel nodeId={NODE} />);
  return screen.queryByRole('region', { name: 'Model servers' });
};
const stat = (within_: HTMLElement, label: string) => within(within_).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;

beforeEach(() => {
  liveStore.removeNode(NODE);
  useConnection.setState({ status: 'live', everLive: true });
  vi.useFakeTimers({ now: (vllm.started_ts ?? 0) * 1000 + 3 * 3600_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ModelServersPanel', () => {
  it('is where "Model servers" in the getting-started guide lands: brought into view, its title focused', () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    window.history.replaceState(null, '', '/node/mtest#model-servers');
    try {
      const panel = open({});
      expect(panel).toHaveAttribute('id', 'model-servers');
      expect(scrolled).toEqual([panel]);
      expect(within(panel as HTMLElement).getByRole('heading', { level: 2, name: 'Model servers' })).toHaveFocus();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('stays where the person is when the page was opened without the hash', () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    const panel = open({});
    expect(scrolled).toEqual([]);
    expect(within(panel as HTMLElement).getByRole('heading', { level: 2, name: 'Model servers' })).not.toHaveFocus();
  });

  it('shows each server with its model, what it is, and where it runs', () => {
    open({});
    const card = screen.getByRole('region', { name: 'Model server on port 8000' });
    expect(within(card).getByRole('heading', { name: 'Qwen3-32B' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Ready');
    expect(card).toHaveTextContent('vLLM 0.11.0 · port 8000 · container vllm-qwen3 · pid 4242 · up 3 h 00 min');
    expect(card).toHaveTextContent('32,768 token context');
  });

  it('renders a value, a field with nothing to say now, and a field the server does not report differently', () => {
    open({});
    const card = screen.getByRole('region', { name: 'Model server on port 8000' });
    expect(stat(card, 'Requests waiting')).toHaveTextContent('0');
    expect(stat(card, 'Generation')).toHaveTextContent('212');
    expect(stat(card, 'First token, median')).toHaveTextContent('—');
    expect(stat(card, 'First token, median')).toHaveTextContent('Waiting for first-token timing samples');
    expect(stat(card, 'KV cache used')).toHaveTextContent('Not reported by this server');
    expect(stat(card, 'KV cache used')).not.toHaveTextContent(/\d/);
    expect(stat(card, 'Memory held')).toHaveTextContent('20.0GiB');
    expect(stat(card, 'Memory held')).toHaveTextContent('GPU memory of its process');
  });

  it('shows a server that stopped answering as down, with no readings and no uptime', () => {
    open({});
    const card = screen.getByRole('region', { name: 'Model server on port 9931' });
    expect(within(card).getByRole('heading', { name: 'Port 9931' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Down');
    expect(card).not.toHaveTextContent('up ');
    expect(stat(card, 'Requests running')).toHaveTextContent('No reading from this server');
    expect(stat(card, 'Requests running')).not.toHaveTextContent(/\d/);
  });

  it('shows the problem the agent reports for a server', () => {
    open({ llm: [{ ...vllm, problem: 'llama.cpp serves no metrics: start it with --metrics' }] });
    expect(screen.getByText('llama.cpp serves no metrics: start it with --metrics')).toBeInTheDocument();
  });

  it('says where it looked when the node runs no model server', () => {
    expect(open({ llm: [] })).toHaveTextContent('No model server found on this node. Sparkline asks ports 8000, 8080, 9931, 30000, any port a process names with --port, and ports Docker publishes. List another under [[model_servers]] in agent.toml.');
  });

  it('asks for an agent update when the agent predates model servers', () => {
    expect(open({ llm: undefined })).toHaveTextContent(`Update the agent on ${NODE} to see model servers.`);
    expect(screen.queryByText(/No model server found/)).not.toBeInTheDocument();
  });

  it("gives the agent's own reason when it does not look for model servers", () => {
    const reason = 'Model server discovery is off in agent.toml and no [[model_servers]] are listed';
    const panel = open({ llm: null }, { info: info({ unsupported: [{ metric: 'llm', reason, kind: 'agent' }] }) });
    expect(panel).toHaveTextContent('Not collected yet');
    expect(panel).not.toHaveTextContent('Update the agent');
  });

  it('is a busy placeholder until the first sample', () => {
    expect(open(null)).toHaveAttribute('aria-busy', 'true');
  });

  it('is absent for a silent node that never sent a sample', () => {
    expect(open(null, { status: 'offline' })).toBeNull();
  });

  it('links the exact ready model to inference, fit and scoped alerts, omitting stopped servers', () => {
    open({});
    const readyCard = screen.getByRole('region', { name: 'Model server on port 8000' });
    const benchLink = within(readyCard).getByRole('link', { name: 'Benchmark this model' });
    expect(benchLink).toHaveAttribute('href', `/benchmarks?configure=llm-inference&node=${NODE}&port=8000&model=Qwen3-32B`);
    expect(within(readyCard).getByRole('link', { name: 'Set alerts' })).toHaveAttribute('href', `/alerts?alertNode=${NODE}&alertPort=8000`);
    const fitLink = within(readyCard).getByRole('link', { name: 'Check fit' });
    expect(fitLink).toHaveAttribute('href', `/fit?repo=Qwen3-32B&node=${NODE}`);

    const downCard = screen.getByRole('region', { name: 'Model server on port 9931' });
    expect(within(downCard).queryByRole('link', { name: /Benchmark/ })).not.toBeInTheDocument();
    expect(within(downCard).queryByRole('link', { name: 'Check fit' })).not.toBeInTheDocument();
  });

  it('requires an explicit model on a shared port and updates fit and inference links together', () => {
    const models = ['lab/first', 'lab/second:Q4'].map((name) => ({ ...legacyModel, name, id_shortened: false }));
    open({ llm: [vllm, { ...vllm, models, port: 8123, connect_host: '::1', values: { failures_per_s: 0.25 } }] });
    const card = screen.getByRole('region', { name: 'Model server on port 8123' });
    expect(stat(card, 'Failed requests')).toHaveTextContent('0.25/s');
    expect(within(card).queryByRole('link', { name: /Benchmark/ })).toBeNull();
    fireEvent.change(within(card).getByRole('combobox', { name: /Model to benchmark/ }), { target: { value: 'lab/second:Q4' } });
    expect(within(card).getByRole('link', { name: 'Benchmark this model' })).toHaveAttribute('href',
      `/benchmarks?configure=llm-inference&node=${NODE}&port=8123&model=lab%2Fsecond%3AQ4&host=%3A%3A1`);
    expect(within(card).getByRole('link', { name: 'Check fit' })).toHaveAttribute('href', `/fit?repo=lab%2Fsecond%3AQ4&node=${NODE}`);
  });

  it.each([legacyModel, { ...legacyModel, id_shortened: null }, pathModel])('asks the server for the full ID when a single label is unverified (%j)', (model) => {
    open({ llm: [{ ...vllm, models: [model] }] });
    expect(screen.getByRole('link', { name: 'Benchmark this server' })).toHaveAttribute('href',
      `/benchmarks?configure=llm-inference&node=${NODE}&port=8000`);
    expect(screen.getByText(/read the full model ID/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Check fit' })).toBeNull();
  });

  it('passes an explicitly verified Unicode ID unchanged to the benchmark form', () => {
    const name = 'org/千问-3';
    open({ llm: [{ ...vllm, models: [{ ...legacyModel, name, id_shortened: false }] }] });
    const href = screen.getByRole('link', { name: 'Benchmark this model' }).getAttribute('href');
    expect(new URL(href ?? '', 'http://localhost').searchParams.get('model')).toBe(name);
  });

  it('never collapses duplicate legacy labels into one selectable model on a shared port', () => {
    open({ llm: [{ ...vllm, models: [legacyModel, legacyModel] }] });
    expect(screen.getByText(/multiple models without usable IDs/)).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('link', { name: /Benchmark|Check fit/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Set alerts' })).toBeVisible();
  });

  it('requires an explicit selection even when only one of several IDs can be prefilled', () => {
    open({ llm: [{ ...vllm, models: [legacyModel, pathModel, ...vllm.models] }] });
    expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
    expect(screen.getByText(/Some IDs cannot be prefilled/)).toBeVisible();
    expect(screen.queryByRole('option', { name: 'model.gguf' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'weights.gguf' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Qwen3-32B' } });
    expect(screen.getByRole('link', { name: 'Benchmark this model' })).toHaveAttribute('href',
      `/benchmarks?configure=llm-inference&node=${NODE}&port=8000&model=Qwen3-32B`);
  });

  it('keeps non-ready and unsupported endpoints out of the benchmark workflow', () => {
    open({ llm: [
      { ...vllm, state: 'loading' },
      { ...vllm, port: 8190, state: 'sleeping' },
      { ...vllm, port: 8111, connect_host: null },
    ] });
    expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
    expect(screen.getByText('No supported benchmark address for this port.')).toBeInTheDocument();
  });

  it('does not offer a benchmark using stale server data', () => {
    open({}, { status: 'stale' });
    expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Check fit' })).toBeInTheDocument();
  });

  it('hides a frozen poll and its benchmark, keeps other ports visible and recovers on a fresh poll', () => {
    const frozen = { ...vllm, scraped_ts: TS - 11 };
    const panel = open({ llm: [frozen, { ...frozen, state: 'loading', port: 9912 }] });
    expect(panel).toHaveTextContent('Waiting for fresh model server readings.');
    expect(panel).toHaveTextContent('Loading');
    expect(panel).not.toHaveTextContent('Ready');
    expect(panel).not.toHaveTextContent('212');
    expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
    act(() => {
      liveStore.pushSample({ ...base, node_id: NODE, ts: TS + 1 });
      liveStore.flush();
    });
    expect(panel).not.toHaveTextContent('Waiting for fresh model server readings.');
    expect(panel).toHaveTextContent('Ready');
    expect(screen.getByRole('link', { name: /Benchmark/ })).toBeVisible();
  });

  it('does not describe a failed collector as an empty or ready server list', () => {
    const panel = open({ errors: { llm: 'Timeout' } });
    expect(panel).toHaveTextContent('Waiting for fresh model server readings.');
    expect(panel).not.toHaveTextContent(/Ready|No model server found/);
    expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
  });
});
