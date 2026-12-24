import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import type { Event, NodeInfo, NodeState, Sample } from '../lib/types';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { MAX_EVENTS, useEvents } from '../store/events';
import { liveStore } from '../store/live';
import { usePrefs } from '../store/prefs';
import gb10Info from '../test/fixtures/platforms/gb10/info.json';
import gb10Sample from '../test/fixtures/platforms/gb10/sample.json';
import wsInfo from '../test/fixtures/platforms/workstation/info.json';
import wsSample from '../test/fixtures/platforms/workstation/sample.json';
import Wall from './Wall';

const now = Date.now() / 1000;
const LOST = 'NVML could not open GPU 0 (NVML: GPU is lost)';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLCanvasElement.prototype.getContext = () => null;
});

afterEach(() => {
  cleanup();
  useEvents.getState().replace([]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  usePrefs.setState({ timeRange: 'live' });
});

const state = (info: NodeInfo, over: Partial<NodeState> = {}): NodeState => ({
  node_id: info.node_id,
  url: '',
  status: 'online',
  since: now,
  last_sample_ts: now,
  error: null,
  info,
  next_retry_ts: null,
  ...over,
});

it("names a four-GPU node beside the wall's GPU power while its GPU 0 is lost, and counts the GPUs its utilisation reads", () => {
  const ws = wsInfo as unknown as NodeInfo;
  const lost = { ...ws, unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }, { metric: 'gpu.power_w', reason: `GPU 0: ${LOST}`, kind: 'hardware' }] } as NodeInfo;
  const spark1 = gb10Info as unknown as NodeInfo;
  useConnection.setState({ status: 'live', everLive: true });
  useEvents.setState({ events: [] });
  useCluster.setState({ clockOffset: 0, order: ['spark1', 'ws1'], nodes: { spark1: state(spark1), ws1: state(lost) } });
  const reading = wsSample as unknown as Sample;
  act(() => {
    for (const id of ['spark1', 'ws1']) liveStore.removeNode(id);
    liveStore.pushSample({ ...(gb10Sample as unknown as Sample), node_id: 'spark1', ts: now });
    liveStore.pushSample({ ...reading, ts: now, gpu: reading.gpu.map((g) => (g.index === 0 ? { index: 0 } : g)) } as Sample);
    liveStore.flush();
  });
  render(<Wall />);
  expect(document.querySelector('.wall-hero__line')).toHaveTextContent(/ W GPU power · excl\. ws1$/);
  expect(document.querySelector('.wall-hero__line')).toHaveTextContent(/^GPU \d+% across 2 live nodes \(4 of 5 GPUs\)·/);
});

it("counts the GPUs under the wall's utilisation while every GPU of the second workstation is silent", () => {
  const ws = wsInfo as unknown as NodeInfo;
  const reading = wsSample as unknown as Sample;
  useConnection.setState({ status: 'live', everLive: true });
  useEvents.setState({ events: [] });
  useCluster.setState({ clockOffset: 0, order: ['ws1', 'ws2'], nodes: { ws1: state(ws), ws2: state({ ...ws, node_id: 'ws2' }) } });
  act(() => {
    for (const id of ['ws1', 'ws2']) liveStore.removeNode(id);
    liveStore.pushSample({ ...reading, ts: now });
    liveStore.pushSample({ ...reading, node_id: 'ws2', ts: now, gpu: reading.gpu.map((g) => ({ index: g.index })) } as Sample);
    liveStore.flush();
  });
  render(<Wall />);
  expect(document.querySelector('.wall-hero__line')).toHaveTextContent(/^GPU 86% across 1 of 2 live nodes \(4 of 8 GPUs\)·1069 W GPU power · excl\. ws2$/);
});

describe('the wall says why it cannot read a node', () => {
  const NVML_DOWN = 'NVMLError_Unknown: Unknown Error';
  const gb10 = (id: string) => ({ ...(gb10Info as unknown as NodeInfo), node_id: id, hostname: id });
  const gb10Reading = (id: string, over: Partial<Sample> = {}): Sample => ({ ...(gb10Sample as unknown as Sample), node_id: id, ts: now, ...over });
  const backendDown = (s: Sample, error = NVML_DOWN): Sample => ({ ...s, gpu: [], errors: { ...s.errors, gpu: `nvml: ${error}` } });
  const NO_NVML = 'Install nvidia-ml-py to read NVIDIA GPU metrics';
  const noNvml = (id: string) =>
    ({
      ...(gb10Info as unknown as NodeInfo), node_id: id, hostname: id, gpus: [],
      unsupported: [{ metric: 'gpu*', reason: NO_NVML, kind: 'dependency' }, { metric: 'mem.gpu', reason: NO_NVML, kind: 'dependency' }],
    }) as NodeInfo;
  const line = () => document.querySelector('.wall-hero__line');
  const show = (nodes: readonly (readonly [NodeInfo, Sample])[]) => {
    useConnection.setState({ status: 'live', everLive: true });
    useEvents.setState({ events: [] });
    useCluster.setState({ clockOffset: 0, order: nodes.map(([info]) => info.node_id), nodes: Object.fromEntries(nodes.map(([info]) => [info.node_id, state(info)])) });
    act(() => {
      for (const [info, s] of nodes) {
        liveStore.removeNode(info.node_id);
        liveStore.pushSample(s);
      }
      liveStore.flush();
    });
    render(<Wall />);
  };
  const value = (id: string, label: string) => within(screen.getByRole('region', { name: `Node ${id}` })).getByText(label, { selector: '.wall-label' }).parentElement as HTMLElement;

  it('reads Not responding on the tile of a GB10 whose GPU sends nothing', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    for (const label of ['GPU utilisation', 'GPU temperature', 'GPU power']) expect(value('spark2', label)).toHaveTextContent('Not responding');
  });

  it('names a GB10 whose GPU sends nothing beside the GPU power', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    expect(document.querySelector('.wall-hero__line')).toHaveTextContent(/·24\.5 W GPU power · excl\. spark2$/);
  });

  it('averages utilisation over GPUs, so a GB10 at 0 % beside ws1 at 100 % on four GPUs reads 80 %', () => {
    const reading = wsSample as unknown as Sample;
    show([
      [gb10('spark1'), gb10Reading('spark1', { gpu: (gb10Sample as unknown as Sample).gpu.map((g) => ({ ...g, util: 0 })) })],
      [wsInfo as unknown as NodeInfo, { ...reading, ts: now, gpu: reading.gpu.map((g) => ({ ...g, util: 100 })) }],
    ]);
    expect(document.querySelector('.wall-hero__line')).toHaveTextContent(/^GPU 80% across 2 live nodes·/);
  });

  it('counts only the live nodes with a GPU utilisation beside a node without NVML', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [noNvml('n1'), gb10Reading('n1', { gpu: [] })]]);
    expect(line()).toHaveTextContent(/^GPU 62% across 1 of 2 live nodes·24\.5 W GPU power · excl\. n1$/);
  });

  it('says why there is no GPU utilisation or power, not "— W", while the only live node sends no GPU reading', () => {
    show([[gb10('spark1'), backendDown(gb10Reading('spark1'))]]);
    expect(line()).toHaveTextContent(/^GPU utilisation: Not responding·GPU power: Not responding$/);
  });

  it('says Not responding while every live node is silent, each for its own reason', () => {
    show([
      [gb10('spark1'), backendDown(gb10Reading('spark1'), 'NVMLError_GpuIsLost: GPU is lost')],
      [gb10('spark2'), backendDown(gb10Reading('spark2'))],
    ]);
    expect(line()).toHaveTextContent(/^GPU utilisation: Not responding·GPU power: Not responding$/);
  });

  it('keeps "excl." on the line of the first node the GPU power leaves out', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [noNvml('n1'), gb10Reading('n1', { gpu: [] })]]);
    expect(line()?.textContent).toContain('excl. n1');
  });
});

describe('Wall landmarks, interactive AlertTicker, URL sync, and offline/stale tiles', () => {
  const gb10 = (id: string) => ({ ...(gb10Info as unknown as NodeInfo), node_id: id, hostname: id });
  const gb10Reading = (id: string, ts = now): Sample => ({ ...(gb10Sample as unknown as Sample), node_id: id, ts });
  const alertEvent = (id: number, over: Partial<Event> = {}): Event => ({
    id,
    ts: now - 30,
    node_id: 'spark1',
    severity: 'critical',
    kind: 'alert',
    rule_id: 'gpu_temp_critical',
    title: `Alert ${id}`,
    detail: `Detail ${id}`,
    metric: 'gpu0.temp_c',
    value: 92,
    resolved_ts: null,
    acked: false,
    ...over,
  });

  function setupTwoNodes(over: { spark2?: Partial<NodeState>; events?: Event[] } = {}) {
    useConnection.setState({ status: 'live', everLive: true });
    useEvents.setState({ events: over.events ?? [] });
    const s1 = gb10('spark1');
    const s2 = gb10('spark2');
    useCluster.setState({
      clockOffset: 0,
      order: ['spark1', 'spark2'],
      nodes: {
        spark1: state(s1),
        spark2: state(s2, over.spark2),
      },
    });
    act(() => {
      for (const id of ['spark1', 'spark2']) liveStore.removeNode(id);
      liveStore.pushSample(gb10Reading('spark1'));
      liveStore.pushSample(gb10Reading('spark2', over.spark2?.last_sample_ts ?? now));
      liveStore.flush();
    });
  }

  it('renders a semantic <h1>, Exit wall <Link> to /, and exits on Escape', () => {
    setupTwoNodes();
    const loc = memoryLocation({ path: '/wall', record: true });
    render(
      <Router hook={loc.hook}>
        <Wall />
      </Router>,
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/healthy/i);
    const exitLink = screen.getByRole('link', { name: 'Exit wall mode' });
    expect(exitLink).toHaveAttribute('href', '/');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(loc.history.at(-1)).toBe('/');
  });

  it('links QuietTicker to /alerts when there are no open alerts', () => {
    setupTwoNodes({ events: [] });
    render(
      <Router hook={memoryLocation({ path: '/wall' }).hook}>
        <Wall />
      </Router>,
    );
    expect(screen.getByText('No open alerts')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View alerts' })).toHaveAttribute('href', '/alerts');
  });

  it('keeps the wall warning and ticker live when a queue alert leaves recent history', () => {
    setupTwoNodes();
    const waiting = alertEvent(1, { metric: 'llm.8000.waiting', title: 'Requests waiting on spark1' });
    const recent = Array.from({ length: MAX_EVENTS }, (_, i) =>
      alertEvent(i + 2, { ts: now, severity: 'info', kind: 'bench' }));
    useEvents.getState().replace([...recent, waiting]);
    render(<Router hook={memoryLocation({ path: '/wall' }).hook}><Wall /></Router>);
    expect(screen.getByRole('link', { name: /Requests waiting on spark1/ })).toHaveAttribute('href', '/alerts?event=1');
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent(/healthy/i);
    act(() => { useEvents.getState().receive({ ...waiting, resolved_ts: now }); });
    expect(screen.getByText('No open alerts')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/healthy/i);
  });

  it('supports interactive Prev/Next/Pause controls and /alerts?event= link in AlertTicker', async () => {
    const user = userEvent.setup();
    setupTwoNodes({
      events: [
        alertEvent(101, { severity: 'critical', title: 'GPU hot on spark1', ts: now - 20 }),
        alertEvent(102, { severity: 'warning', title: 'High memory on spark2', node_id: 'spark2', ts: now - 10 }),
      ],
    });
    render(
      <Router hook={memoryLocation({ path: '/wall' }).hook}>
        <Wall />
      </Router>,
    );

    const ticker = screen.getByRole('contentinfo', { name: 'Open alerts ticker' });
    expect(within(ticker).getByText('2 open alerts')).toBeInTheDocument();
    expect(within(ticker).getByText('· 1 of 2')).toBeInTheDocument();
    expect(within(ticker).getByRole('link', { name: /GPU hot on spark1/ })).toHaveAttribute('href', '/alerts?event=101');

    await user.click(within(ticker).getByRole('button', { name: 'Next alert' }));
    expect(within(ticker).getByText('· 2 of 2')).toBeInTheDocument();
    expect(within(ticker).getByRole('link', { name: /High memory on spark2/ })).toHaveAttribute('href', '/alerts?event=102');

    await user.click(within(ticker).getByRole('button', { name: 'Previous alert' }));
    expect(within(ticker).getByText('· 1 of 2')).toBeInTheDocument();

    const pauseBtn = within(ticker).getByRole('button', { name: 'Pause alert rotation' });
    expect(pauseBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(pauseBtn);
    const resumeBtn = within(ticker).getByRole('button', { name: 'Resume alert rotation' });
    expect(resumeBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('auto-pauses AlertTicker rotation when prefers-reduced-motion is reduce', () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));
    setupTwoNodes({
      events: [
        alertEvent(201, { severity: 'critical', title: 'Critical overheat', ts: now - 20 }),
        alertEvent(202, { severity: 'warning', title: 'Warning fan speed', ts: now - 10 }),
      ],
    });
    render(
      <Router hook={memoryLocation({ path: '/wall' }).hook}>
        <Wall />
      </Router>,
    );

    const ticker = screen.getByRole('contentinfo', { name: 'Open alerts ticker' });
    const btn = within(ticker).getByRole('button', { name: 'Resume alert rotation' });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(within(ticker).getByText('· 1 of 2')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    expect(within(ticker).getByText('· 1 of 2')).toBeInTheDocument();
  });

  it('syncs ?range=, ?sort=, and ?filter= from and to the URL without clobbering sibling params', () => {
    usePrefs.setState({ timeRange: 'live' });
    setupTwoNodes({
      spark2: { status: 'offline', first_seen: now - 120, last_sample_ts: now - 60, error: { message: 'Agent unreachable on spark2', cause: 'Connection refused', fix: 'Restart agent' } },
    });
    const loc = memoryLocation({ path: '/wall', searchPath: 'range=1h&sort=status&filter=issues&foo=bar', record: true });
    render(
      <Router hook={loc.hook}>
        <Wall />
      </Router>,
    );

    // Initialized from URL: only spark2 has an issue, and prefs timeRange synced to 1h.
    expect(usePrefs.getState().timeRange).toBe('1h');
    expect(screen.queryByRole('region', { name: 'Node spark1' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Node spark2' })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter nodes' }), { target: { value: 'all' } });
    expect(loc.history.at(-1)).toBe('/wall?range=1h&sort=status&foo=bar');
    expect(screen.getByRole('region', { name: 'Node spark1' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Node spark2' })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Sort nodes' }), { target: { value: 'name' } });
    expect(loc.history.at(-1)).toBe('/wall?range=1h&sort=name&foo=bar');

    fireEvent.change(screen.getByRole('combobox', { name: 'Time range' }), { target: { value: '24h' } });
    expect(usePrefs.getState().timeRange).toBe('24h');
    expect(loc.history.at(-1)).toBe('/wall?range=24h&sort=name&foo=bar');
    const sparkImg = within(screen.getByRole('region', { name: 'Node spark1' })).getByRole('img', { name: /spark1 GPU utilisation/ });
    expect(sparkImg).toHaveAccessibleName(/last 24 hours/);
  });

  it('renders offline and stale tiles with semantic dim/down classes and status pills', () => {
    setupTwoNodes({
      spark2: {
        status: 'offline',
        first_seen: now - 120,
        last_sample_ts: now - 60,
        error: { message: 'Agent unreachable on spark2', cause: 'Connection refused', fix: 'Check agent' },
      },
    });
    useCluster.setState((s) => ({
      nodes: {
        ...s.nodes,
        spark1: state(gb10('spark1'), { status: 'stale', last_sample_ts: now - 15 }),
      },
    }));
    render(
      <Router hook={memoryLocation({ path: '/wall' }).hook}>
        <Wall />
      </Router>,
    );

    const staleTile = screen.getByRole('region', { name: 'Node spark1' });
    expect(staleTile).toHaveClass('wall-tile', 'is-dim');
    expect(staleTile).not.toHaveClass('is-down');
    expect(within(staleTile).getByText('Not reporting')).toBeInTheDocument();

    const downTile = screen.getByRole('region', { name: 'Node spark2' });
    expect(downTile).toHaveClass('wall-tile', 'is-dim', 'is-down');
    expect(within(downTile).getByText('Offline')).toBeInTheDocument();
    expect(within(downTile).getByText(/Agent unreachable on spark2/)).toBeInTheDocument();
  });
});
