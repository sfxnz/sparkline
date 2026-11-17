import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import sampleJson from '../test/fixtures/sample.json';
import { ApiError } from '../lib/api';
import type { ClusterState, Event, NodeInfo, NodeState, Sample } from '../lib/types';
import { announcer } from '../design/components/LiveAnnouncer';
import { useCluster } from '../store/cluster';
import { useEvents } from '../store/events';
import { useServes } from '../store/serve';
import { liveStore } from '../store/live';
import { dispatch } from '../store/session';
import { useUi } from '../store/ui';
import { serve } from '../views/recipes/fixtures';
import { CommandPalette } from './CommandPalette';
import { connectionLabel } from './ConnectionIndicator';
import { problemCopy } from './ConnectionProblem';
import { loginErrorCopy } from './Login';
import { documentTitle, pageTitle } from './routes';

const cluster: ClusterState = {
  nodes: ['spark1', 'spark2'].map((id) => ({ node_id: id, url: `http://${id}:9750`, status: 'online', since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null })),
  settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
  demo: true,
  version: '0.1.0',
  server_time: Date.now() / 1000,
};

describe('connection copy', () => {
  it('labels each connection state with text', () => {
    expect(connectionLabel({ status: 'live', retryAt: null }, 0).text).toBe('Live');
    expect(connectionLabel({ status: 'reconnecting', retryAt: 4000 }, 0).text).toBe('Reconnecting in 4 s');
    expect(connectionLabel({ status: 'reconnecting', retryAt: 100 }, 200).text).toBe('Reconnecting…');
    expect(connectionLabel({ status: 'offline', retryAt: null }, 0).text).toBe('Offline');
  });
  it('explains the no-backend state with a concrete fix', () => {
    expect(problemCopy({ status: 'reconnecting', lastError: 'unreachable' })).toMatchObject({ title: 'Can’t reach Sparkline' });
    expect(problemCopy({ status: 'reconnecting', lastError: 'unreachable' }).fix).toContain('`sparkline --demo`');
    expect(problemCopy({ status: 'offline', lastError: null }).title).toMatch(/offline/);
  });
  it('explains a wrong token', () => {
    expect(loginErrorCopy(new ApiError('unauthorized', 401, '')).title).toMatch(/wasn’t accepted/);
    expect(loginErrorCopy(new ApiError('unreachable', 0, '')).title).toMatch(/Can’t reach/);
  });
  it('titles pages', () => {
    expect(pageTitle('/')).toBe('Overview');
    expect(pageTitle('/node/spark2/gpu')).toBe('spark2');
    expect(pageTitle('/benchmarks/compare')).toBe('Benchmarks');
    expect(pageTitle('/fit')).toBe('Will it fit?');
    expect(documentTitle('/fit')).toBe('Will it fit? · Sparkline');
    expect(pageTitle('/recipes')).toBe('Recipes');
    expect(documentTitle('/recipes')).toBe('Recipes · Sparkline');
    expect(documentTitle('/alerts')).toBe('Alerts · Sparkline');
    expect(documentTitle('/node/spark2/gpu')).toBe('GPU · spark2 · Sparkline'); // each tab its own title
    expect(documentTitle('/node/spark2/thermals')).toBe('Thermals & Power · spark2 · Sparkline');
    expect(documentTitle('/node/spark2')).toBe('spark2 · Sparkline');
    expect(documentTitle('/wall')).toBe('Wall mode · Sparkline');
    expect(documentTitle('/login')).toBe('Sign in · Sparkline');
    expect(documentTitle('/nowhere')).toBe('Sparkline');
  });
});

describe('message dispatch', () => {
  it('routes hello, samples, node status and events into the stores; announces only warning/critical', () => {
    const spy = vi.spyOn(announcer, 'announce');
    dispatch({ type: 'hello', cluster });
    expect(useCluster.getState().order).toEqual(['spark1', 'spark2']);
    dispatch({ type: 'sample', node_id: 'spark1', sample: { ...(sampleJson as unknown as Sample), ts: 123 } });
    expect(liveStore.lastTs('spark1')).toBe(123);
    dispatch({ type: 'node_status', node: { ...(cluster.nodes[1] as NodeState), status: 'offline' } });
    expect(useCluster.getState().nodes.spark2?.status).toBe('offline');
    const ev = (id: number, severity: Event['severity']): Event => ({ id, ts: id, node_id: 'spark2', severity, kind: 'node', rule_id: null, title: `t${id}`, detail: '', metric: null, value: null, resolved_ts: null, acked: false });
    dispatch({ type: 'event', event: ev(1, 'info') });
    dispatch({ type: 'event', event: ev(2, 'critical') });
    expect(useEvents.getState().events.map((e) => e.id)).toEqual([2, 1]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('Critical: t2', 'critical');
    spy.mockRestore();
  });
  it('routes a serve into its store', () => {
    dispatch({ type: 'serve', serve: serve({ status: 'serving' }) });
    expect(useServes.getState().serves.sv1?.status).toBe('serving');
    useServes.setState({ serves: {} });
  });
});

describe('CommandPalette', () => {
  it('is a combobox over a grouped listbox; filters fuzzily and runs with Enter', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    expect(input).toHaveFocus();
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-labelledby') && g.textContent ? true : false)).not.toContain(false);
    for (const name of ['Go to', 'Nodes', 'Actions']) expect(screen.getByRole('group', { name })).toBeInTheDocument();
    await user.type(input, 'sp2 gpu');
    const active = screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true');
    expect(active).toHaveTextContent('spark2 › GPU');
    expect(input).toHaveAttribute('aria-activedescendant', active?.id);
    await user.keyboard('{Enter}');
    expect(loc.history).toContain('/node/spark2/gpu');
    expect(useUi.getState().paletteOpen).toBe(false);
  });

  it('opens the fit estimator from a search for what it answers', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'model memory');
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Will it fit?');
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/fit');
  });

  it('goes to the recipes page', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'recipes');
    expect(screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')).toHaveTextContent('Recipes');
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/recipes');
  });

  it('finds metrics and individual benchmarks by name, and nothing unrelated', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const spec = { id: 'gpu-matmul', name: 'GPU matmul throughput', category: 'compute', description: '', est_duration_s: 30, impact: {}, params: [], min_nodes: 1, max_nodes: 1, requires: [], availability: {} };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([spec]), { status: 200, headers: { 'content-type': 'application/json' } }));
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
    await user.type(input, 'nccl');
    expect(options()).toEqual([]);
    await user.clear(input);
    await user.type(input, 'swap');
    expect(options()[0]).toBe('spark1 › Swap');
    expect(options().some((o) => o.includes('appearance'))).toBe(false);
    await user.clear(input);
    await user.type(input, 'unified memory');
    expect(options()[0]).toBe('spark1 › Unified memory');
    await user.clear(input);
    await user.type(input, 'matmul');
    expect(options()).toEqual(['GPU matmul throughput…']);
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/benchmarks?configure=gpu-matmul');
    fetchSpy.mockRestore();
  });

  it("names each node's memory by its layout, and finds the VRAM of a node whose GPUs keep their own", async () => {
    const user = userEvent.setup();
    const ws1 = { node_id: 'ws1', gpus: [0, 1].map((index) => ({ index, name: 'RTX', memory: 'dedicated', vram_total: 48 * 1024 ** 3 })), unsupported: [] } as unknown as NodeInfo;
    useCluster.getState().setHello({ ...cluster, nodes: [...cluster.nodes, { ...(cluster.nodes[0] as NodeState), node_id: 'ws1', info: ws1 }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
    await user.type(input, 'vram');
    expect(options()).toEqual(['ws1 › GPU memory']);
    await user.clear(input);
    await user.type(input, 'ws1 memory');
    expect(options()).toContain('ws1 › System memory');
    expect(options()).not.toContain('ws1 › Unified memory');
  });
});
