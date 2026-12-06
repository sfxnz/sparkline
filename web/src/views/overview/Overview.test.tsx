import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import type { ClusterState, NodeInfo, NodeState, Sample } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { useEvents } from '../../store/events';
import { historyCache } from '../../store/history';
import { liveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { dispatch } from '../../store/session';
import sampleJson from '../../test/fixtures/sample.json';
import gb10Info from '../../test/fixtures/platforms/gb10/info.json';
import gb10Sample from '../../test/fixtures/platforms/gb10/sample.json';
import wsInfo from '../../test/fixtures/platforms/workstation/info.json';
import wsSample from '../../test/fixtures/platforms/workstation/sample.json';
import { preloadSummary } from '../node/tabs';
import Overview from '../Overview';

// uPlot needs a real canvas; the charts have their own tests.
vi.mock('../../charts/TimeSeriesChart', async (importActual) => ({
  ...(await importActual<typeof import('../../charts/TimeSeriesChart')>()),
  TimeSeriesChart: () => null,
}));

const now = Date.now() / 1000;
const node = (id: string, p: Partial<NodeState> = {}): NodeState => ({
  node_id: id, url: `http://${id}:9750`, status: 'online', since: now, last_sample_ts: now, error: null, info: null, next_retry_ts: null, ...p,
});
const cluster = (nodes: NodeState[]): ClusterState => ({
  nodes,
  settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
  demo: true,
  version: 'test',
  server_time: now,
});

beforeAll(() => {
  // jsdom: no layout observers.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  HTMLCanvasElement.prototype.getContext = () => null;
});

beforeEach(() => {
  useConnection.setState({ status: 'live', everLive: true });
  useEvents.setState({ events: [] });
  // History/events requests: empty answers.
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
// A card's hover or focus starts importing the node page chunk. An import still in flight when the environment
// tears down fails the run with an EnvironmentTeardownError, though every test passed.
afterAll(() => preloadSummary());

describe('Overview', () => {
  it('shows a layout skeleton before the console says hello', () => {
    useCluster.setState({ cluster: null, order: [], nodes: {} });
    const { container } = render(<Overview />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelectorAll('.ov-card')).toHaveLength(2);
  });

  it('explains how to add nodes when none are configured', () => {
    useCluster.getState().setHello(cluster([]));
    render(<Overview />);
    expect(screen.getByText('No nodes configured')).toBeInTheDocument();
    expect(screen.getAllByText('console.toml').length).toBeGreaterThan(0);
  });

  it('answers the health question and offers a retry for an offline node', async () => {
    useCluster.getState().setHello(
      cluster([
        node('spark1'),
        node('spark2', {
          status: 'offline',
          error: { message: 'Agent unreachable on spark2', cause: 'Connection refused', fix: 'Check `systemctl status sparkline-agent` on spark2' },
        }),
      ]),
    );
    const sample = { ...(sampleJson as unknown as Sample), node_id: 'spark1', ts: now };
    act(() => {
      liveStore.pushSample(sample);
      liveStore.flush();
    });
    render(<Overview />);
    expect(screen.getByRole('heading', { name: 'spark2 is offline' })).toBeInTheDocument();
    expect(screen.getByText('Agent unreachable on spark2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fetch).toHaveBeenCalledWith('/api/v1/nodes/spark2/retry', expect.objectContaining({ method: 'POST' }));
    // Each card links to its node page.
    expect(screen.getByRole('link', { name: /spark1, open node details/ })).toHaveAttribute('href', '/node/spark1');
  });

  it('lists the model servers on a node card: what each serves and how busy it is', () => {
    useCluster.getState().setHello(cluster([node('llm1'), node('llm2'), node('llm3')]));
    const full = sampleJson as unknown as Sample;
    const [vllm, down] = full.llm ?? [];
    if (!vllm || !down) throw new Error('fixture has two model servers');
    act(() => {
      liveStore.pushSample({ ...full, node_id: 'llm1', ts: now });
      liveStore.pushSample({ ...full, node_id: 'llm2', ts: now, llm: [] });
      liveStore.pushSample({ ...full, node_id: 'llm3', ts: now, llm: [vllm, down, { ...down, port: 9932 }, { ...down, port: 9933 }] });
      liveStore.flush();
    });
    render(<Overview />);
    const servers = (id: string) => within(screen.getByRole('region', { name: `Node ${id}` })).queryByRole('list', { name: 'Model servers' });
    const [first, second] = within(servers('llm1') as HTMLElement).getAllByRole('listitem');
    expect(first).toHaveTextContent('Qwen3-32B');
    expect(first).toHaveTextContent('3 running · 0 waiting · 212');
    expect(second).toHaveTextContent('Port 9931');
    expect(second).toHaveTextContent('Down');
    expect(servers('llm2')).toBeNull();
    expect(within(servers('llm3') as HTMLElement).getAllByRole('listitem')).toHaveLength(3);
    expect(servers('llm3')).toHaveTextContent('and 2 more');
  });

  it('shows the quiet empty state when there are no events', () => {
    useCluster.getState().setHello(cluster([node('spark1')]));
    render(<Overview />);
    expect(screen.getByText('No alerts. Everything’s quiet.')).toBeInTheDocument();
  });

  describe('unified memory tile', () => {
    const reason = 'The memory collector could not start: /proc/meminfo: No such file or directory';
    const info = (id: string, memTotal: number, unsupported: NodeInfo['unsupported'] = []) =>
      ({ node_id: id, hostname: id, gpus: [], net: [], cores: [], disks: [], sensors: [], mem_total: memTotal, unsupported }) as unknown as NodeInfo;
    const placeholder = { total: 0, available: 0, used: 0, free: 0, anon: 0, cache: 0, shmem: 0, kernel: 0, other: 0, swap_total: 0, swap_used: 0 } as Sample['mem'];
    const push = (id: string, mem?: Sample['mem']) => {
      liveStore.removeNode(id);
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: id, ts: now, ...(mem ? { mem } : {}) });
    };
    const tile = () => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText('Unified memory in use').closest('.stat');

    it('says memory is not reported, not that every node is reporting, when the only node has no memory reading', () => {
      useCluster.getState().setHello(cluster([node('mem1', { info: info('mem1', 0, [{ metric: 'mem', reason, kind: 'hardware' }]) })]));
      act(() => {
        push('mem1', placeholder);
        liveStore.flush();
      });
      render(<Overview />);
      expect(tile()).toHaveTextContent('Not reported by this hardware');
      expect(tile()).not.toHaveTextContent('reporting');
    });

    it('names the node it leaves out of the total', () => {
      const memTotal = (sampleJson as unknown as Sample).mem.total;
      useCluster.getState().setHello(
        cluster([node('mem1', { info: info('mem1', memTotal) }), node('mem2', { info: info('mem2', 0, [{ metric: 'mem', reason, kind: 'hardware' }]) })]),
      );
      act(() => {
        push('mem1');
        push('mem2', placeholder);
        liveStore.flush();
      });
      render(<Overview />);
      expect(tile()).toHaveTextContent('of 121.7 GiB');
      expect(tile()).toHaveTextContent('excl. mem2');
    });
  });

  describe('GPU totals without NVML', () => {
    const reason = 'Install nvidia-ml-py to read NVIDIA GPU metrics';
    const gaps = [{ metric: 'gpu*', reason, kind: 'dependency' }, { metric: 'mem.gpu', reason, kind: 'dependency' }];
    const info = (id: string, unsupported: unknown[] = []) =>
      ({ node_id: id, hostname: id, gpus: [], net: [], cores: [], disks: [], sensors: [], mem_total: (sampleJson as unknown as Sample).mem.total, unsupported }) as unknown as NodeInfo;
    const full = sampleJson as unknown as Sample;
    const push = (id: string, nvml: boolean) => {
      liveStore.removeNode(id);
      const procs = [
        { pid: 41, name: 'python3', user: 'u', cmdline: 'python3 serve.py', state: 'S', cpu_pct: 3, rss: 2e9, gpu_mem: nvml ? 8e9 : null, gpu_util: null, container: 'vllm', model: null },
        { pid: 42, name: 'bash', user: 'u', cmdline: 'bash', state: 'S', cpu_pct: 0, rss: 4e6, gpu_mem: null, gpu_util: null, container: null, model: null },
      ];
      liveStore.pushSample({ ...full, node_id: id, ts: now, gpu: nvml ? full.gpu : [], procs });
    };
    const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat');

    it('says the GPU totals are not reported, not that every node is reporting, when the only node lacks NVML', () => {
      useCluster.getState().setHello(cluster([node('amd1', { info: info('amd1', gaps) })]));
      act(() => {
        push('amd1', false);
        liveStore.flush();
      });
      render(<Overview />);
      for (const label of ['Cluster compute', 'GPU power', 'Active GPU processes']) {
        expect(tile(label)).toHaveTextContent('Helper tool missing');
        expect(tile(label)).not.toHaveTextContent('reporting');
        expect(within(tile(label) as HTMLElement).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(reason);
      }
    });

    it('names the node without NVML that the GPU totals leave out', async () => {
      vi.mocked(globalThis.fetch).mockImplementation((url) => {
        const spark1 = typeof url === 'string' && new URL(url, 'http://x').searchParams.get('node') === 'spark1';
        const series = spark1 ? { 'gpu0.energy_j': [123_000_000, 123_100_000] } : {};
        return Promise.resolve(Response.json({ node_id: 'n', resolution_s: 60, ts: spark1 ? [now - 120, now - 60] : [], series, min: {}, max: {} }));
      });
      useCluster.getState().setHello(cluster([node('spark1', { info: info('spark1') }), node('amd1', { info: info('amd1', gaps) })]));
      act(() => {
        push('spark1', true);
        push('amd1', false);
        liveStore.flush();
      });
      render(<Overview />);
      expect(tile('Cluster compute')).toHaveTextContent('91%');
      expect(tile('Cluster compute')).toHaveTextContent('Mean GPU utilisation · excl. amd1');
      expect(tile('Active GPU processes')).toHaveTextContent(/^Active GPU processes1In 1 container · excl\. amd1$/);
      expect(tile('GPU power')).toHaveTextContent('32.4');
      expect(await within(tile('GPU power') as HTMLElement).findByText(/excl\. amd1/)).toBeInTheDocument();
    });

    const gpuGap = (reason: string, kind: string) => [{ metric: 'gpu*', reason, kind }, { metric: 'mem.gpu', reason, kind }];
    const showAll = (nodes: [string, unknown[]][]) => {
      useCluster.getState().setHello(cluster(nodes.map(([id, u]) => node(id, { info: info(id, u) }))));
      act(() => {
        for (const [id] of nodes) push(id, false);
        liveStore.flush();
      });
      render(<Overview />);
    };
    const why = (label: string) => within(tile(label) as HTMLElement).getByRole('button', { name: 'Why is this not reported?' });
    const lines: Record<string, string> = { nogpu: 'nogpu: NVML found no NVIDIA GPU', gpuaccess: 'gpuaccess: Needs permission to open /dev/nvidiactl' };
    const reasons: Record<string, unknown[]> = {
      nogpu: gpuGap('NVML found no NVIDIA GPU', 'hardware'),
      gpuaccess: gpuGap('Needs permission to open /dev/nvidiactl', 'access'),
    };

    it.each([
      ['nogpu', 'gpuaccess'],
      ['gpuaccess', 'nogpu'],
    ])('says what is true of both nodes when %s and %s lack the GPU totals for different reasons', (a, b) => {
      showAll([a, b].map((id) => [id, reasons[id] ?? []]));
      for (const label of ['Cluster compute', 'GPU power', 'Active GPU processes']) {
        expect(tile(label)).toHaveTextContent('Not reported on any node');
        expect(tile(label)).not.toHaveTextContent(/by this hardware|No access/);
        expect(why(label)).toHaveAccessibleDescription(`${lines[a] ?? ''}\n${lines[b] ?? ''}`);
      }
    });

    it('keeps the one shared gap when every node lacks the GPU totals for the same reason', () => {
      showAll([
        ['amd1', gaps],
        ['amd2', gaps],
      ]);
      for (const label of ['Cluster compute', 'GPU power', 'Active GPU processes']) {
        expect(tile(label)).toHaveTextContent('Helper tool missing');
        expect(why(label)).toHaveAccessibleDescription(reason);
      }
    });

    it('keeps the shared kind and names each node when the nodes share a kind but not a reason', () => {
      showAll([
        ['mac1', gpuGap('No NVIDIA GPU on Apple silicon', 'hardware')],
        ['nogpu', reasons.nogpu ?? []],
      ]);
      expect(tile('Cluster compute')).toHaveTextContent('Not reported by this hardware');
      expect(why('Cluster compute')).toHaveAccessibleDescription(`mac1: No NVIDIA GPU on Apple silicon\n${lines.nogpu ?? ''}`);
    });
  });

  it('reads a lost GPU as not responding in its ring, like the stats beside it', () => {
    const lost = 'NVML could not open GPU 0 (NVML: GPU is lost)';
    const gaps = ['gpu0', 'gpu0.util', 'gpu0.temp_c', 'gpu0.power_w'].map((metric) => ({ metric, reason: lost, kind: 'hardware' }));
    const info = { node_id: 'lost1', hostname: 'lost1', gpus: [{ index: 0, name: 'GPU 0', vendor: 'nvidia', backend: 'nvml' }], net: [], cores: [], disks: [], sensors: [], mem_total: 0, unsupported: gaps } as unknown as NodeInfo;
    useCluster.getState().setHello(cluster([node('lost1', { info })]));
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: 'lost1', ts: now, gpu: [{ index: 0 }] as Sample['gpu'] });
      liveStore.flush();
    });
    render(<Overview />);
    const card = screen.getByRole('region', { name: 'Node lost1' });
    const ring = within(card).getByRole('img', { name: /^GPU utilisation/ });
    expect(ring).toHaveAccessibleName('GPU utilisation not responding');
    expect(ring).toHaveTextContent('Not responding');
    expect(within(card).getByText('GPU temp').parentElement).toHaveTextContent('Not responding');
  });

  it('says a Wi-Fi-only node has no direct link, not that ConnectX-7 is not collected yet', () => {
    const reason = 'Only Wi-Fi or virtual interfaces (wlp2s0), which Sparkline skips unless include_virtual = true';
    const wifi = { name: 'wlp2s0', role: 'wireless', label: 'Wi-Fi', mac: null, ipv4: [], speed_mbps: null, rdma_device: null, counter_source: 'netdev', peer: null };
    const info = { node_id: 'wifi1', hostname: 'wifi1', gpus: [], net: [wifi], cores: [], disks: [], sensors: [], mem_total: 0, unsupported: [{ metric: 'net', reason, kind: 'agent' }] } as unknown as NodeInfo;
    useCluster.getState().setHello(cluster([node('wifi1', { info })]));
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: 'wifi1', ts: now, net: [] });
      liveStore.flush();
    });
    const { container } = render(<Overview />);
    const row = container.querySelector('.ov-cx');
    expect(row).toHaveTextContent('No direct link');
    expect(row).not.toHaveTextContent('Not collected yet');
  });
});

describe('a four-GPU workstation on the Overview (ws1, slowdown 93 °C)', () => {
  const ws1 = wsInfo as unknown as NodeInfo;
  const reading = wsSample as unknown as Sample;
  const withGpus = (over: Record<number, Partial<Sample['gpu'][number]>>): Sample => ({ ...reading, gpu: reading.gpu.map((g) => ({ ...g, ...over[g.index] })) });
  const show = (sample: Sample, info: NodeInfo = ws1) => {
    useCluster.getState().setHello(cluster([node('ws1', { info })]));
    act(() => {
      liveStore.removeNode('ws1');
      liveStore.pushSample({ ...sample, ts: now });
      liveStore.flush();
    });
    render(<Overview />);
    return screen.getByRole('region', { name: 'Node ws1' });
  };
  const pill = (scope: HTMLElement) => scope.querySelector('[data-status]')?.getAttribute('data-status');
  const stat = (scope: HTMLElement, label: string) => within(scope).getByText(label, { selector: '.ov-stat__label' }).parentElement as HTMLElement;
  const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;
  const why = (scope: HTMLElement) => within(scope).getByRole('button', { name: 'Why is this not reported?' });
  const LOST = 'NVML could not open GPU 0 (NVML: GPU is lost)';
  const withSpark1 = (sample: Sample, info: NodeInfo = ws1) => {
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10Info as unknown as NodeInfo }), node('ws1', { info })]));
    act(() => {
      for (const s of [{ ...(gb10Sample as unknown as Sample), ts: now }, { ...sample, ts: now }]) {
        liveStore.removeNode(s.node_id);
        liveStore.pushSample(s);
      }
      liveStore.flush();
    });
    render(<Overview />);
  };

  it('shows the node totals on the card, the hero and the cluster totals: mean utilisation, the hottest GPU, the four powers summed', () => {
    const card = show(reading);
    expect(within(card).getByRole('img', { name: /^GPU utilisation/ })).toHaveAccessibleName('GPU utilisation 86%');
    expect(stat(card, 'GPU temp')).toHaveTextContent(/^GPU temp77°C16\s°C headroom to the 93 °C slowdown threshold$/);
    expect(stat(card, 'GPU power')).toHaveTextContent(/^GPU power1069W/);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/GPU 86% avg · 1069 W total$/);
    expect(tile('Cluster compute')).toHaveTextContent(/^Cluster compute86%Mean GPU utilisation · /);
    expect(tile('GPU power')).toHaveTextContent(/^GPU power1069W/);
  });

  it("says why there is no power total while GPU 2 sends no power reading, and leaves ws1 out of the cluster's", async () => {
    const counters = Object.fromEntries([0, 1, 2, 3].map((i) => [`gpu${i}.energy_j`, [40_000_000, 40_100_000]]));
    vi.mocked(globalThis.fetch).mockImplementation(() => Promise.resolve(Response.json({ node_id: 'n', resolution_s: 60, ts: [now - 120, now - 60], series: counters, min: {}, max: {} })));
    historyCache.clear();
    withSpark1(withGpus({ 2: { power_w: null } }));
    const card = screen.getByRole('region', { name: 'Node ws1' });
    expect(stat(card, 'GPU power')).toHaveTextContent('No total');
    expect(why(stat(card, 'GPU power'))).toHaveAccessibleDescription('GPU 2 sent no power reading this tick, so a sum would understate.');
    expect(stat(card, 'GPU temp')).toHaveTextContent(/^GPU temp77°C/);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/GPU 82% avg · 24\.5 W total · excl\. ws1$/);
    expect(tile('GPU power')).toHaveTextContent(/^GPU power24\.5W/);
    expect(await within(tile('GPU power')).findByText(/^Now excl\. ws1 · Today \d/)).not.toHaveTextContent(/Today.*excl\./);
    expect(tile('Cluster compute')).not.toHaveTextContent('excl.');
  });

  it("reads utilisation and temperature from GPUs 1 to 3 while GPU 0 is lost, counts ws1's processes without GPU 0 and gives the lost GPU as the power gap", () => {
    const lost = { ...ws1, unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }, { metric: 'gpu.power_w', reason: `GPU 0: ${LOST}`, kind: 'hardware' }] } as NodeInfo;
    const card = show(withGpus({ 0: { util: null, temp_c: null, power_w: null, energy_j: null, sm_mhz: null, throttle_mask: null } }), lost);
    expect(within(card).getByRole('img', { name: /^GPU utilisation/ })).toHaveAccessibleName('GPU utilisation 87%, from 3 of 4 GPUs');
    expect(stat(card, 'GPU temp')).toHaveTextContent(/^GPU temp77°C/);
    expect(stat(card, 'GPU power')).toHaveTextContent('No total');
    expect(why(stat(card, 'GPU power'))).toHaveAccessibleDescription(`GPU 0: ${LOST}`);
    expect(tile('Active GPU processes')).toHaveTextContent(/^Active GPU processes4In 1 container · excl\. ws1: GPU 0$/);
  });

  it("names ws1 beside the hero's GPU power while GPU 0 is lost and ws1 has no power total", () => {
    const lost = { ...ws1, unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }, { metric: 'gpu.power_w', reason: `GPU 0: ${LOST}`, kind: 'hardware' }] } as NodeInfo;
    withSpark1(withGpus({ 0: { util: null, temp_c: null, power_w: null, energy_j: null, sm_mhz: null, throttle_mask: null } }), lost);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/ · 24\.5 W total · excl\. ws1$/);
  });

  it('marks what it reads from 3 of 4 GPUs while GPU 0 is lost, and raises the pill and the cluster sentence', () => {
    const lost = { ...ws1, unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }, { metric: 'gpu.power_w', reason: `GPU 0: ${LOST}`, kind: 'hardware' }] } as NodeInfo;
    withSpark1(withGpus({ 0: { util: null, temp_c: null, power_w: null, energy_j: null, sm_mhz: null, throttle_mask: null } }), lost);
    const card = screen.getByRole('region', { name: 'Node ws1' });
    expect(pill(card)).toBe('warning');
    expect(screen.getByRole('heading', { name: 'ws1 has GPU 0 not responding' })).toBeInTheDocument();
    expect(within(card).getByRole('img', { name: /^GPU utilisation/ })).toHaveAccessibleName('GPU utilisation 87%, from 3 of 4 GPUs');
    expect(within(card).getByRole('img', { name: /^ws1 GPU utilisation/ })).toHaveAccessibleName(/^ws1 GPU utilisation \(3 of 4 GPUs\)/);
    expect(stat(card, 'GPU temp')).toHaveTextContent(/headroom to the 93 °C slowdown threshold3 of 4 GPUs$/);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/GPU \d+% avg \(4 of 5 GPUs\) · 24\.5 W total · excl\. ws1$/);
    expect(tile('Cluster compute')).toHaveTextContent('Mean GPU utilisation (4 of 5 GPUs) · ');
  });

  it('still counts the GPUs under the temperature of a node whose GPUs declare no slowdown', () => {
    const lost = { ...ws1, gpus: ws1.gpus.map((g) => ({ ...g, temp_slowdown_c: null })), unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }] } as NodeInfo;
    const card = show(withGpus({ 0: { util: null, temp_c: null, power_w: null, throttle_mask: null } }), lost);
    expect(stat(card, 'GPU temp')).toHaveTextContent(/^GPU temp77°C3 of 4 GPUs$/);
  });

  const ws2Lost = {
    ...ws1,
    node_id: 'ws2',
    unsupported: [
      ...[0, 1, 2, 3].map((i) => ({ metric: `gpu${String(i)}`, reason: LOST, kind: 'hardware' })),
      ...['util', 'temp_c', 'power_w'].map((f) => ({ metric: `gpu.${f}`, reason: `GPU 0: ${LOST}`, kind: 'hardware' })),
    ],
  } as NodeInfo;
  const silent = { ...reading, gpu: reading.gpu.map((g) => ({ index: g.index })) } as Sample;
  const failed: Sample = { ...reading, gpu: [], errors: { ...reading.errors, gpu: 'nvml: Unknown Error' } };
  it.each([
    ['sends no reading from any of its GPUs', silent, { ...ws1, node_id: 'ws2' }],
    ['has every GPU lost', silent, ws2Lost],
    ['has its GPU backend fail the tick', failed, { ...ws1, node_id: 'ws2' }],
  ])('counts the GPUs under the hero and the cluster compute total while ws2 %s', (_, b, info) => {
    useCluster.getState().setHello(cluster([node('ws1', { info: ws1 }), node('ws2', { info })]));
    act(() => {
      for (const s of [{ ...reading, ts: now }, { ...b, node_id: 'ws2', ts: now }]) {
        liveStore.removeNode(s.node_id);
        liveStore.pushSample(s);
      }
      liveStore.flush();
    });
    render(<Overview />);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/GPU 86% avg \(4 of 8 GPUs\) · 1069 W total · excl\. ws2$/);
    expect(tile('Cluster compute')).toHaveTextContent(/^Cluster compute86%Mean GPU utilisation \(4 of 8 GPUs\) · excl\. ws2$/);
  });

  it('marks nothing on a calm ws1 beside a GB10', () => {
    withSpark1(reading);
    expect(document.querySelector('.ov-hero__numbers')).not.toHaveTextContent('GPUs');
    expect(tile('Cluster compute')).not.toHaveTextContent('GPUs');
    expect(within(screen.getByRole('region', { name: 'Node ws1' })).getByRole('img', { name: /^GPU utilisation/ })).toHaveAccessibleName('GPU utilisation 86%');
  });

  it.each([
    ['only GPU 3 is at its slowdown temperature', { 3: { temp_c: 94 } }, 'ws1 has GPU 3 at its slowdown temperature'],
    ['only GPU 3 has its clocks cut by overheating', { 3: { throttle_mask: 0x40 } }, 'ws1 has GPU 3 clocks limited by overheating'],
  ])('raises the card pill to critical and names ws1 in the cluster sentence when %s', (_, over, sentence) => {
    const card = show(withGpus(over));
    expect(pill(card)).toBe('critical');
    expect(screen.getByRole('heading', { name: sentence })).toBeInTheDocument();
  });

  it('flags the hottest GPU on the card and names it under the flag', () => {
    const card = show(withGpus({ 3: { temp_c: 94 } }));
    expect(stat(card, 'GPU temp')).toHaveTextContent(/^GPU temp94°CAt slowdown to the 93 °C slowdown thresholdGPU 3$/);
  });

  it('keeps the card pill healthy while every GPU is calm', () => {
    expect(pill(show(reading))).toBe('healthy');
    expect(screen.getByRole('heading', { name: 'ws1 is healthy' })).toBeInTheDocument();
  });

  it('still names GPU 3 at slowdown while GPU 0 has an open warning alert', () => {
    useEvents.setState({
      events: [{ id: 1, ts: now, node_id: 'ws1', severity: 'warning', kind: 'alert', rule_id: 'gpu_temp_high', title: 'GPU temperature high on ws1 · GPU 0', detail: '', metric: 'gpu0.temp_c', value: 88, resolved_ts: null, acked: false }],
    });
    show(withGpus({ 0: { temp_c: 88 }, 3: { temp_c: 94 } }));
    expect(screen.getByRole('heading', { name: 'ws1 has GPU 3 at its slowdown temperature · 1 warning' })).toBeInTheDocument();
  });

  const alert = (severity: 'warning' | 'critical', rule_id: string, metric: string) => ({
    id: 1, ts: now, node_id: 'ws1', severity, kind: 'alert' as const, rule_id, title: rule_id, detail: '', metric, value: 95, resolved_ts: null, acked: false,
  });
  const lostGpu0 = { ...ws1, unsupported: [{ metric: 'gpu0', reason: LOST, kind: 'hardware' }] } as NodeInfo;
  const gpu0Silent = { 0: { util: null, temp_c: null, power_w: null, throttle_mask: null } };

  it('still says GPU 0 is not responding while an unrelated warning is open on ws1', () => {
    useEvents.setState({ events: [alert('warning', 'disk_full', 'fs.root.used_pct')] });
    show(withGpus(gpu0Silent), lostGpu0);
    expect(screen.getByRole('heading', { name: 'ws1 has GPU 0 not responding · 1 warning' })).toBeInTheDocument();
  });

  it("still says GPU 0 is not responding while GPU 3's critical temperature alert is open", () => {
    useEvents.setState({ events: [alert('critical', 'gpu_temp_critical', 'gpu3.temp_c')] });
    show(withGpus({ ...gpu0Silent, 3: { temp_c: 94 } }), lostGpu0);
    expect(screen.getByRole('heading', { name: 'ws1 has GPU 0 not responding · 1 critical alert' })).toBeInTheDocument();
  });

  describe('memory, once the GPUs say they keep their own', () => {
    const olderAgent = { ...ws1, gpus: ws1.gpus.map((g) => Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'memory' && k !== 'vram_total'))) } as unknown as NodeInfo;
    const memRow = (card: HTMLElement, label: string) => within(card).getByText(label, { selector: '.ov-label' }).closest('.ov-mem') as HTMLElement;

    it('shows system memory with no GPU segment, and a GPU memory row of the summed VRAM', () => {
      const card = show(reading);
      expect(within(memRow(card, 'System memory')).getByRole('img')).toHaveAccessibleName(/^System memory: .* in use \(\d+%\), .* available$/);
      expect(memRow(card, 'System memory')).not.toHaveTextContent('GPU');
      expect(within(memRow(card, 'GPU memory')).getByRole('img')).toHaveAccessibleName(/^GPU memory: 163\.8\sGiB of 192\.0\sGiB in use \(85%\)$/);
      expect(tile('System memory in use')).toBeInTheDocument();
    });

    it('says why there is no GPU memory total while GPU 2 sends no VRAM reading', () => {
      const card = show(withGpus({ 2: { vram_used: null } }));
      expect(memRow(card, 'GPU memory')).toHaveTextContent('No total');
      expect(why(memRow(card, 'GPU memory'))).toHaveAccessibleDescription('GPU 2 sent no memory reading this tick, so a sum would understate.');
    });

    it('keeps a GB10 beside it as unified memory, and calls the cluster total system memory', () => {
      withSpark1(reading);
      const spark1 = screen.getByRole('region', { name: 'Node spark1' });
      expect(within(memRow(spark1, 'Unified memory')).getByRole('img')).toHaveAccessibleName(/^Unified memory: .*, .* GPU-allocated, .* available$/);
      expect(within(spark1).queryByText('GPU memory', { selector: '.ov-label' })).not.toBeInTheDocument();
      expect(tile('System memory in use')).toBeInTheDocument();
    });

    it('calls the cluster total unified memory while every node is unified, as with an older ws1 agent', () => {
      withSpark1(reading, olderAgent);
      expect(tile('Unified memory in use')).toBeInTheDocument();
      expect(within(screen.getByRole('region', { name: 'Node ws1' })).queryByText('GPU memory', { selector: '.ov-label' })).not.toBeInTheDocument();
    });
  });
});

describe('GPU processes a node cannot tell, on the Overview', () => {
  const NO_NVML = 'Install nvidia-ml-py to read NVIDIA GPU metrics';
  const NV_ERROR = 'RuntimeError: synthesized NVML read failure';
  const gb10 = gb10Sample as unknown as Sample;
  const amd1 = {
    node_id: 'amd1', hostname: 'amd1', gpus: [], net: [], cores: [], disks: [], sensors: [], mem_total: gb10.mem.total,
    unsupported: [{ metric: 'gpu*', reason: NO_NVML, kind: 'dependency' }, { metric: 'mem.gpu', reason: NO_NVML, kind: 'dependency' }],
  } as unknown as NodeInfo;
  const idle = gb10.procs?.filter((p) => !p.gpu_mem) ?? [];
  const show = (nodes: [NodeInfo, Partial<Sample>][], ticks = 1) => {
    useCluster.getState().setHello(cluster(nodes.map(([info]) => node(info.node_id, { info }))));
    act(() => {
      for (const [info, over] of nodes) {
        liveStore.removeNode(info.node_id);
        for (let i = 0; i < ticks; i++) liveStore.pushSample({ ...gb10, node_id: info.node_id, ts: now - ticks + 1 + i, ...over });
      }
      liveStore.flush();
    });
    render(<Overview />);
  };
  const subtitle = (id: string) => within(screen.getByRole('region', { name: `Node ${id}` })).getByText(/GPU processes$/).closest('p') as HTMLElement;
  const activity = () => document.querySelector('.ov-hero__activity') as HTMLElement;
  const workload = () => document.querySelector('.ov-hero__workload');

  it("says spark1 runs no GPU workload and amd1 cannot tell its GPU processes, when amd1 has no NVML", () => {
    show([[gb10Info as unknown as NodeInfo, { procs: idle }], [amd1, { gpu: [], procs: idle }]]);
    expect(workload()).toHaveTextContent(/^No GPU workloads on spark1$/);
    expect(subtitle('spark1')).toHaveTextContent(/^No GPU processes$/);
    expect(subtitle('amd1')).toHaveTextContent(/^GPU processes Helper tool missing/);
    expect(within(subtitle('amd1')).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(NO_NVML);
  });

  it.each([
    ['its process list', idle],
    ['its first process list arrives', null],
  ])('says GPU workloads are not reported, not a skeleton, when the only node has no NVML, before and after %s', (_, procs) => {
    show([[amd1, { gpu: [], procs }]]);
    expect(activity()).not.toHaveAttribute('aria-hidden');
    expect(workload()).toHaveTextContent(/^GPU workloads not reported$/);
    expect(subtitle('amd1')).toHaveTextContent(/^GPU processes Helper tool missing/);
  });

  it('says the GPU processes of a GB10 whose GPU has been missing from the samples for 5 s are not responding, not that it runs none', () => {
    show([[gb10Info as unknown as NodeInfo, { gpu: [], procs: idle, errors: { gpu: `nvml: ${NV_ERROR}` } }]], 6);
    expect(within(screen.getByRole('region', { name: 'Node spark1' })).queryByText('No GPU processes')).not.toBeInTheDocument();
    expect(subtitle('spark1')).toHaveTextContent(/^GPU processes Not responding/);
    expect(within(subtitle('spark1')).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(`GPU 0 not responding for 5\u00a0s (${NV_ERROR}).`);
    expect(workload()).toHaveTextContent(/^GPU workloads not reported$/);
  });

  it('says the GPU processes are not known, not a skeleton forever, on a node whose process collector could not start', () => {
    const why = 'The procs collector could not start: /proc: No such file or directory';
    const info = { ...(gb10Info as unknown as NodeInfo), unsupported: [...(gb10Info as unknown as NodeInfo).unsupported, { metric: 'procs', reason: why, kind: 'hardware' as const }] };
    show([[info, { procs: null }]]);
    expect(subtitle('spark1')).toHaveTextContent(/^GPU processes Not reported by this hardware/);
    expect(within(subtitle('spark1')).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(why);
    expect(workload()).toHaveTextContent(/^GPU workloads not reported$/);
  });

  it('keeps a healthy GB10 serving its model as before', () => {
    show([[gb10Info as unknown as NodeInfo, {}]]);
    expect(within(screen.getByRole('region', { name: 'Node spark1' })).getByText('DeepSeek-V4.1-Flash-EXL3 · c5-2B-r0')).toBeInTheDocument();
    expect(workload()).toHaveTextContent(/^Serving DeepSeek-V4\.1-Flash-EXL3 on spark1$/);
    expect(document.querySelector('.ov-hero__numbers')).toHaveTextContent(/^· GPU 62% avg · 24\.5 W total$/);
  });
});

describe('the pill and the cluster sentence while GPUs send nothing', () => {
  const LOST = 'NVML could not open GPU 0 (NVML: GPU is lost)';
  const gb10 = gb10Info as unknown as NodeInfo;
  const gb10Reading = gb10Sample as unknown as Sample;
  const show = (info: NodeInfo, samples: Sample[]) => {
    useCluster.getState().setHello(cluster([node(info.node_id, { info })]));
    act(() => {
      liveStore.removeNode(info.node_id);
      samples.forEach((s, i) => { liveStore.pushSample({ ...s, node_id: info.node_id, ts: now - samples.length + 1 + i }); });
      liveStore.flush();
    });
    render(<Overview />);
  };
  const pill = (scope: Element | null) => scope?.querySelector('[data-status]');
  const heroPill = () => pill(document.querySelector('.ov-hero'));
  const cardPill = (id: string) => pill(screen.getByRole('region', { name: `Node ${id}` }));

  it('raises the pill and names a one-GPU node whose GPU is lost, at once', () => {
    show({ ...gb10, unsupported: [...gb10.unsupported, { metric: 'gpu0', reason: LOST, kind: 'hardware' }] }, [{ ...gb10Reading, gpu: [{ index: 0 }] as Sample['gpu'] }]);
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(heroPill()).toHaveTextContent('Needs attention');
    expect(cardPill('spark1')).toHaveAttribute('data-status', 'warning');
  });

  const ws1 = wsInfo as unknown as NodeInfo;
  const wsReading = wsSample as unknown as Sample;
  const gpu3At = (temp_c: number): Sample => ({ ...wsReading, gpu: wsReading.gpu.map((g) => (g.index === 3 ? { ...g, temp_c } : g)) });
  const openAlert = (node_id: string, severity: 'warning' | 'critical', rule_id: string, metric: string) => ({
    id: 1, ts: now, node_id, severity, kind: 'alert' as const, rule_id, title: rule_id, detail: '', metric, value: null, resolved_ts: null, acked: false,
  });

  it.each([
    ['memory', 'mem_low', 'mem.available'],
    ['GPU 0', 'gpu_temp_high', 'gpu0.temp_c'],
  ])('still says ws1 has GPU 3 heating up while a warning on %s is open', (_, rule, metric) => {
    useEvents.setState({ events: [openAlert('ws1', 'warning', rule, metric)] });
    show(ws1, [gpu3At(89)]);
    expect(screen.getByRole('heading', { name: 'ws1 has GPU 3 heating up · 1 warning' })).toBeInTheDocument();
  });

  it("lets GPU 3's own temperature warning say it is heating up, and still counts the warning", () => {
    useEvents.setState({ events: [openAlert('ws1', 'warning', 'gpu_temp_high', 'gpu3.temp_c')] });
    show(ws1, [gpu3At(89)]);
    expect(screen.getByRole('heading', { name: 'ws1 is online · 1 warning' })).toBeInTheDocument();
    expect(cardPill('ws1')).toHaveAttribute('data-status', 'warning');
  });

  it('lets a critical temperature alert say a GB10 is at its slowdown temperature, as before', () => {
    useEvents.setState({ events: [openAlert('spark1', 'critical', 'gpu_temp_critical', 'gpu0.temp_c')] });
    show(gb10, [{ ...gb10Reading, gpu: gb10Reading.gpu.map((g) => ({ ...g, temp_c: 87 })) }]);
    expect(screen.getByRole('heading', { name: 'spark1 is online · 1 critical alert' })).toBeInTheDocument();
    expect(heroPill()).toHaveAttribute('data-status', 'critical');
  });

  const nvmlFails = (s: Sample): Sample => ({ ...s, gpu: [], errors: { ...s.errors, gpu: 'nvml: Unknown Error' } });
  const failingFor = (seconds: number, s: Sample) => [s, ...Array.from({ length: seconds }, () => nvmlFails(s))];

  it.each([
    ['for 5 s after its last reading', failingFor(5, gb10Reading)],
    ['on all 6 samples this browser received', Array.from({ length: 6 }, () => nvmlFails(gb10Reading))],
  ])('says a GB10 whose NVML failed every tick %s has a GPU not responding', (_, samples) => {
    show(gb10, samples);
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(heroPill()).toHaveTextContent('Needs attention');
    expect(cardPill('spark1')).toHaveAttribute('data-status', 'warning');
  });

  it('keeps a GB10 healthy after one tick its NVML failed', () => {
    show(gb10, failingFor(1, gb10Reading));
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
    expect(cardPill('spark1')).toHaveAttribute('data-status', 'healthy');
  });

  it('names all four GPUs of ws1 once its NVML has failed for 5 s', () => {
    show(ws1, failingFor(5, wsReading));
    expect(screen.getByRole('heading', { name: 'ws1 has GPUs 0, 1, 2 and 3 not responding' })).toBeInTheDocument();
    expect(cardPill('ws1')).toHaveAttribute('data-status', 'warning');
  });

  const pushAt = (info: NodeInfo, samples: [number, Sample][]) => {
    useCluster.getState().setHello(cluster([node(info.node_id, { info })]));
    act(() => {
      liveStore.removeNode(info.node_id);
      for (const [ago, s] of samples) liveStore.pushSample({ ...s, node_id: info.node_id, ts: now - ago });
      liveStore.flush();
    });
    render(<Overview />);
  };

  it('keeps a GB10 healthy on its first sample back after 11 s without samples, though its GPU last reported before the gap', () => {
    pushAt(gb10, [[11, gb10Reading], [0, nvmlFails(gb10Reading)]]);
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
    expect(cardPill('spark1')).toHaveAttribute('data-status', 'healthy');
  });

  const seeded = (info: NodeInfo, gpuUntil: number | null, live: Sample) => {
    useCluster.getState().setHello(cluster([node(info.node_id, { info })]));
    const ts = Array.from({ length: 8 }, (_, i) => now - 8 + i);
    act(() => {
      liveStore.removeNode(info.node_id);
      liveStore.seed({ node_id: info.node_id, resolution_s: 1, ts, series: { 'cpu.util': ts.map(() => 5), 'gpu0.util': ts.map((t) => (gpuUntil !== null && t <= now - gpuUntil ? 40 : null)) }, min: {}, max: {} });
      liveStore.pushSample({ ...live, node_id: info.node_id, ts: now });
      liveStore.flush();
    });
    render(<Overview />);
  };

  it('raises the pill at once when the page opens on a GB10 whose history shows its GPU silent for 5 s', () => {
    seeded(gb10, null, nvmlFails(gb10Reading));
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(cardPill('spark1')).toHaveAttribute('data-status', 'warning');
  });

  it('keeps the pill healthy when the page opens on a GB10 whose history shows its GPU reporting 2 s ago', () => {
    seeded(gb10, 2, nvmlFails(gb10Reading));
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
  });

  it("says a GB10's GPU processes are not known only once its NVML has failed as long as the pill waits", () => {
    const idle = gb10Reading.procs?.filter((p) => !p.gpu_mem) ?? [];
    const card = () => screen.getByRole('region', { name: 'Node spark1' });
    show(gb10, failingFor(1, { ...gb10Reading, procs: idle }));
    expect(within(card()).getByText('No GPU processes')).toBeInTheDocument();
    expect(document.querySelector('.ov-hero__workload')).toHaveTextContent(/^No GPU workloads$/);
    cleanup();
    show(gb10, failingFor(5, { ...gb10Reading, procs: idle }));
    expect(within(card()).queryByText('No GPU processes')).not.toBeInTheDocument();
    expect(within(card()).getByText(/^GPU processes/)).toHaveTextContent(/^GPU processes Not responding/);
    expect(document.querySelector('.ov-hero__workload')).toHaveTextContent(/^GPU workloads not reported$/);
  });
});

describe('node stats and cluster sums say why a node reads less than its GPUs', () => {
  const NVML_DOWN = 'NVMLError_Unknown: Unknown Error';
  const NO_NVML = 'Install nvidia-ml-py to read NVIDIA GPU metrics';
  const gb10 = (id: string) => ({ ...(gb10Info as unknown as NodeInfo), node_id: id, hostname: id });
  const gb10Reading = (id: string, over: Partial<Sample> = {}): Sample => ({ ...(gb10Sample as unknown as Sample), node_id: id, ts: now, ...over });
  const backendDown = (s: Sample, error = NVML_DOWN): Sample => ({ ...s, gpu: [], errors: { ...s.errors, gpu: `nvml: ${error}` } });
  const noNvml = (id: string, reason = NO_NVML) =>
    ({
      node_id: id, hostname: id, gpus: [], net: [], cores: [], disks: [], sensors: [], mem_total: (sampleJson as unknown as Sample).mem.total,
      unsupported: [{ metric: 'gpu*', reason, kind: 'dependency' }, { metric: 'mem.gpu', reason, kind: 'dependency' }],
    }) as unknown as NodeInfo;
  const noNvmlReading = (id: string): Sample => ({ ...(sampleJson as unknown as Sample), node_id: id, ts: now, gpu: [] });
  const show = (nodes: readonly (readonly [NodeInfo, Sample | null])[], status: Record<string, NodeState['status']> = {}) => {
    useCluster.getState().setHello(cluster(nodes.map(([info]) => node(info.node_id, { info, status: status[info.node_id] ?? 'online' }))));
    act(() => {
      for (const [info, s] of nodes) {
        liveStore.removeNode(info.node_id);
        if (s) liveStore.pushSample(s);
      }
      liveStore.flush();
    });
    render(<Overview />);
  };
  const card = (id: string) => screen.getByRole('region', { name: `Node ${id}` });
  const ring = (scope: HTMLElement) => within(scope).getByRole('img', { name: /^GPU utilisation/ });
  const stat = (scope: HTMLElement, label: string) => within(scope).getByText(label, { selector: '.ov-stat__label' }).parentElement as HTMLElement;
  const why = (scope: HTMLElement) => within(scope).getByRole('button', { name: 'Why is this not reported?' });
  const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;
  const hero = () => document.querySelector('.ov-hero__numbers');
  const energyHistory = () => {
    vi.mocked(globalThis.fetch).mockImplementation(() => Promise.resolve(Response.json({ node_id: 'n', resolution_s: 60, ts: [now - 120, now - 60], series: { 'gpu0.energy_j': [7_000_000, 7_010_000] }, min: {}, max: {} })));
    historyCache.clear();
  };

  it('reads Not responding in the ring, the temperature and the power of a GB10 whose GPU sends nothing', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    const c = card('spark2');
    expect(ring(c)).toHaveAccessibleName('GPU utilisation not responding');
    expect(ring(c)).toHaveTextContent('Not responding');
    for (const label of ['GPU temp', 'GPU power']) {
      expect(stat(c, label)).toHaveTextContent('Not responding');
      expect(why(stat(c, label))).toHaveAccessibleDescription(`GPU 0 not responding (${NVML_DOWN}).`);
    }
  });

  it('says the helper tool is missing in the ring of a node without NVML, as the stats beside it do', () => {
    show([[noNvml('n1'), noNvmlReading('n1')]]);
    expect(ring(card('n1'))).toHaveAccessibleName('GPU utilisation helper tool missing');
    expect(ring(card('n1'))).toHaveTextContent('Helper tool missing');
  });

  it("names a GB10 whose GPU sends nothing beside the hero's and the cluster totals' GPU numbers", async () => {
    energyHistory();
    show([[gb10('spark1'), gb10Reading('spark1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    expect(hero()).toHaveTextContent(/GPU 62% avg \(1 of 2 GPUs\) · 24\.5 W total · excl\. spark2$/);
    expect(tile('Cluster compute')).toHaveTextContent('Mean GPU utilisation (1 of 2 GPUs) · excl. spark2');
    expect(await within(tile('GPU power')).findByText(/^Now excl\. spark2 · Today \d/)).toBeInTheDocument();
  });

  it('reads Not responding, not No total, on ws1 while none of its four GPUs is in the sample', () => {
    show([[wsInfo as unknown as NodeInfo, backendDown({ ...(wsSample as unknown as Sample), ts: now })]]);
    const c = card('ws1');
    expect(ring(c)).toHaveAccessibleName('GPU utilisation not responding');
    for (const label of ['GPU temp', 'GPU power']) {
      expect(stat(c, label)).toHaveTextContent('Not responding');
      expect(why(stat(c, label))).toHaveAccessibleDescription(`GPUs 0, 1, 2 and 3 not responding (${NVML_DOWN}).`);
    }
  });

  it('averages utilisation over GPUs, so a GB10 at 0 % beside ws1 at 100 % on four GPUs reads 80 %', () => {
    const idle = gb10Reading('spark1', { gpu: (gb10Sample as unknown as Sample).gpu.map((g) => ({ ...g, util: 0 })) });
    const busy = { ...(wsSample as unknown as Sample), ts: now, gpu: (wsSample as unknown as Sample).gpu.map((g) => ({ ...g, util: 100 })) };
    show([[gb10('spark1'), idle], [wsInfo as unknown as NodeInfo, busy]]);
    expect(tile('Cluster compute')).toHaveTextContent(/^Cluster compute80%/);
    expect(hero()).toHaveTextContent(/GPU 80% avg · /);
  });

  it('drops "All 2 nodes reporting" beside the node the cluster compute leaves out', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [noNvml('n1'), noNvmlReading('n1')]]);
    expect(tile('Cluster compute').querySelector('.stat__footer')).toHaveTextContent(/^Mean GPU utilisation · excl\. n1$/);
  });

  it('keeps how many nodes report beside the node the cluster compute leaves out while another is offline', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [noNvml('n1'), noNvmlReading('n1')], [gb10('spark3'), null]], { spark3: 'offline' });
    expect(tile('Cluster compute').querySelector('.stat__footer')).toHaveTextContent(/^Mean GPU utilisation · excl\. n1 · 2 of 3 nodes reporting$/);
  });

  it('says the totals are not responding while every node is silent, each for its own reason', () => {
    show([
      [gb10('spark1'), backendDown(gb10Reading('spark1'), 'NVMLError_GpuIsLost: GPU is lost')],
      [gb10('spark2'), backendDown(gb10Reading('spark2'))],
    ]);
    for (const label of ['Cluster compute', 'GPU power']) {
      expect(tile(label)).toHaveTextContent('Not responding');
      expect(why(tile(label))).toHaveAccessibleDescription(`spark1: GPU 0 not responding (NVMLError_GpuIsLost: GPU is lost).\nspark2: GPU 0 not responding (${NVML_DOWN}).`);
    }
  });

  it('keeps "excl." on the line of the first node each total leaves out', async () => {
    energyHistory();
    show([[gb10('spark1'), gb10Reading('spark1')], [noNvml('n1'), noNvmlReading('n1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    const footer = (label: string) => tile(label).querySelector('.stat__footer')?.textContent ?? '';
    expect(footer('Cluster compute')).toContain('excl. n1 and spark2');
    expect(footer('Active GPU processes')).toContain('excl. n1');
    expect(await within(tile('GPU power')).findByText(/^Now excl\. spark2 · Today \d/)).toHaveTextContent(/Today .* excl\. n1/);
    expect(footer('GPU power')).toContain('Now excl. spark2');
    expect(footer('GPU power')).toContain('excl. n1');
  });

  it('lists five nodes and how many more in a tooltip over seven nodes, while its description names all seven', () => {
    const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
    const reason = (id: string) => `NVIDIA driver library (NVML) not found on ${id}`;
    show(ids.map((id) => [noNvml(id, reason(id)), noNvmlReading(id)] as const));
    const compute = tile('Cluster compute');
    expect(compute).toHaveTextContent('Helper tool missing');
    expect(within(compute).getByRole('tooltip')).toHaveTextContent('and 2 more nodes');
    expect(why(compute)).toHaveAccessibleDescription(ids.map((id) => `${id}: ${reason(id)}`).join('\n'));
  });

  it('lists every node in a tooltip over six nodes', () => {
    const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    const reason = (id: string) => `NVIDIA driver library (NVML) not found on ${id}`;
    show(ids.map((id) => [noNvml(id, reason(id)), noNvmlReading(id)] as const));
    expect(within(tile('Cluster compute')).getByRole('tooltip')).not.toHaveTextContent('more nodes');
    expect(why(tile('Cluster compute'))).toHaveAccessibleDescription(ids.map((id) => `${id}: ${reason(id)}`).join('\n'));
  });

  it('counts the GPUs in the utilisation sparkline caption while the total reads only some of them', () => {
    const LOST = 'NVML could not open GPU 0 (NVML: GPU is lost)';
    const ws1 = wsInfo as unknown as NodeInfo;
    const lost = { ...ws1, unsupported: [...ws1.unsupported, { metric: 'gpu0', reason: LOST, kind: 'hardware' as const }] };
    const reading = wsSample as unknown as Sample;
    show([[gb10('spark1'), gb10Reading('spark1')], [lost, { ...reading, ts: now, gpu: reading.gpu.map((g) => (g.index === 0 ? ({ index: 0 } as Sample['gpu'][number]) : g)) }]]);
    const captions = (id: string) => [...card(id).querySelectorAll('.ov-spark__label')].map((el) => el.textContent.replace(/\s+/g, ' '));
    expect(captions('ws1')).toEqual(['GPU utilisation · 3 of 4 GPUs · 3 min', 'GPU power · 3 min']);
    expect(captions('spark1')).toEqual(['GPU utilisation · 3 min', 'GPU power · 3 min']);
  });

  it('keeps "excl." on the hero line of the first node the GPU power leaves out', () => {
    show([[gb10('spark1'), gb10Reading('spark1')], [gb10('spark2'), backendDown(gb10Reading('spark2'))]]);
    expect(document.querySelector('.ov-hero__numbers')?.textContent).toContain('excl.\u00a0spark2');
  });

  it("leaves a GB10 whose GPU has been quiet for 5 s out of the active GPU processes, and names it", () => {
    const idle = (gb10Sample as unknown as Sample).procs?.filter((p) => !p.gpu_mem) ?? [];
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10('spark1') }), node('spark2', { info: gb10('spark2') })]));
    act(() => {
      for (const id of ['spark1', 'spark2']) liveStore.removeNode(id);
      liveStore.pushSample(gb10Reading('spark1', { procs: idle }));
      for (let ago = 5; ago >= 0; ago--) liveStore.pushSample(backendDown(gb10Reading('spark2', { ts: now - ago, procs: idle })));
      liveStore.flush();
    });
    render(<Overview />);
    expect(tile('Active GPU processes').querySelector('.stat__footer')?.textContent).toBe('No containers\u00a0· excl.\u00a0spark2');
  });
});

describe('a GB10 whose GPU stays in the sample with every fresh reading empty, as NVML sends it when its reads fail', () => {
  const gb10 = gb10Info as unknown as NodeInfo;
  const reading = gb10Sample as unknown as Sample;
  const idle = reading.procs?.filter((p) => !p.gpu_mem) ?? [];
  const empty = (s: Sample): Sample => ({
    ...s,
    procs: idle,
    gpu: s.gpu.map((g) => ({ ...g, util: null, sm_mhz: null, gr_mhz: null, video_mhz: null, temp_c: null, power_w: null, pstate: null, throttle_mask: null, vram_used: null, shared_used: null })),
  });
  const failingFor = (seconds: number) => [{ ...reading, procs: idle }, ...Array.from({ length: seconds }, () => empty(reading))];
  const show = (samples: Sample[]) => {
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10 })]));
    act(() => {
      liveStore.removeNode('spark1');
      samples.forEach((s, i) => { liveStore.pushSample({ ...s, node_id: 'spark1', ts: now - samples.length + 1 + i }); });
      liveStore.flush();
    });
    render(<Overview />);
  };
  const card = () => screen.getByRole('region', { name: 'Node spark1' });
  const stat = (label: string) => within(card()).getByText(label, { selector: '.ov-stat__label' }).parentElement as HTMLElement;

  it('reads Not responding in the ring and the stats from the first such sample', () => {
    show(failingFor(1));
    expect(within(card()).getByRole('img', { name: /^GPU utilisation/ })).toHaveAccessibleName('GPU utilisation not responding');
    for (const label of ['GPU temp', 'GPU power']) expect(stat(label)).toHaveTextContent('Not responding');
  });

  it('keeps the pill healthy after one such sample', () => {
    show(failingFor(1));
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
    expect(card().querySelector('[data-status]')).toHaveAttribute('data-status', 'healthy');
  });

  it('raises the pill, names the GPU and cannot tell the GPU processes once it has sent nothing for 5 s', () => {
    show(failingFor(5));
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(card().querySelector('[data-status]')).toHaveAttribute('data-status', 'warning');
    expect(within(card()).queryByText('No GPU processes')).not.toBeInTheDocument();
    expect(document.querySelector('.ov-hero__workload')).toHaveTextContent(/^GPU workloads not reported$/);
  });

  it('raises the pill with the sentence as soon as the history the page seeds shows the GPU silent, before the next sample', () => {
    show([empty(reading)]);
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
    const ts = Array.from({ length: 8 }, (_, i) => now - 8 + i);
    act(() => {
      liveStore.seed({ node_id: 'spark1', resolution_s: 1, ts, series: { 'cpu.util': ts.map(() => 5), 'gpu0.energy_j': ts.map(() => 7_000_000) }, min: {}, max: {} });
      liveStore.flush();
    });
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(card().querySelector('[data-status]')).toHaveAttribute('data-status', 'warning');
    expect(document.querySelector('.ov-hero [data-status]')).toHaveAttribute('data-status', 'warning');
  });
});

describe('a GB10 whose GPU was quiet when it went offline, coming back online', () => {
  const gb10 = gb10Info as unknown as NodeInfo;
  const reading = gb10Sample as unknown as Sample;
  const empty: Sample = { ...reading, node_id: 'spark1', gpu: reading.gpu.map((g) => ({ ...g, util: null, sm_mhz: null, gr_mhz: null, video_mhz: null, temp_c: null, power_w: null, pstate: null, throttle_mask: null, vram_used: null, shared_used: null })) };
  const status = (s: NodeState['status']) => {
    act(() => { dispatch({ type: 'node_status', node: node('spark1', { info: gb10, status: s }) }); });
  };
  const push = (from: number, to: number) => {
    act(() => {
      for (let t = from; t <= to; t++) liveStore.pushSample({ ...empty, ts: now + t });
      liveStore.flush();
    });
  };
  const pill = () => screen.getByRole('region', { name: 'Node spark1' }).querySelector('[data-status]');

  it('keeps the pill healthy until a sample arrives after the return, then counts again', () => {
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10 })]));
    act(() => { liveStore.removeNode('spark1'); });
    push(-6, 0);
    render(<Overview />);
    expect(pill()).toHaveAttribute('data-status', 'warning');

    status('offline');
    status('online');
    expect(screen.getByRole('heading', { name: 'spark1 is healthy' })).toBeInTheDocument();
    expect(pill()).toHaveAttribute('data-status', 'healthy');

    push(20, 20);
    expect(pill()).toHaveAttribute('data-status', 'healthy');
    push(21, 25);
    expect(screen.getByRole('heading', { name: 'spark1 has a GPU not responding' })).toBeInTheDocument();
    expect(pill()).toHaveAttribute('data-status', 'warning');
  });
});

describe('the not-responding reasons of several nodes', () => {
  it("names the GPUs on every line, where one node's backend raised and all four GPUs of the other send nothing", () => {
    const gb10 = gb10Info as unknown as NodeInfo;
    const ws1 = wsInfo as unknown as NodeInfo;
    const ws = wsSample as unknown as Sample;
    const raised: Sample = { ...(gb10Sample as unknown as Sample), node_id: 'spark1', ts: now, gpu: [], errors: { gpu: 'nvml: RuntimeError: boom' } };
    const silent: Sample = { ...ws, ts: now, gpu: ws.gpu.map((g) => ({ ...g, util: null, sm_mhz: null, gr_mhz: null, video_mhz: null, temp_c: null, power_w: null, pstate: null, throttle_mask: null, vram_used: null, shared_used: null })) };
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10 }), node('ws1', { info: ws1 })]));
    act(() => {
      for (const s of [raised, silent]) {
        liveStore.removeNode(s.node_id);
        liveStore.pushSample(s);
      }
      liveStore.flush();
    });
    render(<Overview />);
    const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;
    for (const label of ['Cluster compute', 'GPU power']) {
      expect(within(tile(label)).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(
        'spark1: GPU 0 not responding (RuntimeError: boom).\nws1: GPUs 0, 1, 2 and 3 sent no reading this tick.',
      );
    }
  });
});

describe("GPU processes while some or all of a node's GPUs send nothing", () => {
  const UNKNOWN = 'NVMLError_Unknown: Unknown Error';
  const gb10 = gb10Info as unknown as NodeInfo;
  const ws4 = { ...(wsInfo as unknown as NodeInfo), node_id: 'ws4', hostname: 'ws4' };
  const reading = (info: NodeInfo, over: Partial<Sample> = {}): Sample => ({
    ...((info.gpus.length > 1 ? wsSample : gb10Sample) as unknown as Sample), node_id: info.node_id, ...over,
  });
  const failing = (s: Sample, error: string): Sample => ({ ...s, gpu: [], errors: { ...s.errors, gpu: `nvml: ${error}` } });
  const show = (nodes: readonly (readonly [NodeInfo, Sample])[]) => {
    useCluster.getState().setHello(cluster(nodes.map(([info]) => node(info.node_id, { info }))));
    act(() => {
      for (const [info, s] of nodes) {
        liveStore.removeNode(info.node_id);
        for (let ago = 5; ago >= 0; ago--) liveStore.pushSample({ ...s, ts: now - ago });
      }
      liveStore.flush();
    });
    render(<Overview />);
  };
  const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;
  const why = (scope: HTMLElement) => within(scope).getByRole('button', { name: 'Why is this not reported?' });
  const workloadLine = (id: string) => within(screen.getByRole('region', { name: `Node ${id}` })).getByText(/^GPU processes/).closest('p') as HTMLElement;

  it('names every GPU of ws4 in why the active GPU processes are not known, once all four have sent nothing for 5 s', () => {
    show([[gb10, failing(reading(gb10), 'NVMLError_GpuIsLost: GPU is lost')], [ws4, failing(reading(ws4), UNKNOWN)]]);
    const ws4Why = `GPUs 0, 1, 2 and 3 not responding for 5\u00a0s (${UNKNOWN}).`;
    expect(why(tile('Active GPU processes'))).toHaveAccessibleDescription(`spark1: GPU 0 not responding for 5\u00a0s (NVMLError_GpuIsLost: GPU is lost).\nws4: ${ws4Why}`);
    expect(why(workloadLine('ws4'))).toHaveAccessibleDescription(ws4Why);
  });

  const LOST = 'NVML could not open GPU 0 (NVML: GPU is lost)';
  const ws4Lost = { ...ws4, unsupported: [...ws4.unsupported, { metric: 'gpu0', reason: LOST, kind: 'hardware' as const }] };
  const gpu0Lost = (s: Sample): Sample => ({ ...s, gpu: s.gpu.map((g) => (g.index === 0 ? ({ index: 0 } as Sample['gpu'][number]) : g)) });
  const idle = (s: Sample): Sample => ({ ...s, procs: s.procs?.filter((p) => !p.gpu_mem && !p.gpu_util) ?? [] });
  const workload = () => document.querySelector('.ov-hero__workload');
  const footer = (label: string) => tile(label).querySelector('.stat__footer')?.textContent;

  it('says what ws4 serves from 3 of 4 GPUs while GPU 0 is lost', () => {
    show([[ws4Lost, gpu0Lost(reading(ws4))]]);
    expect(workload()).toHaveTextContent(/^Serving vllm-llama70b on ws4 \(3 of 4 GPUs\)$/);
  });

  it('counts the GPUs of the nodes it names under "No GPU workloads", and leaves the GPU out of the active processes by name', () => {
    const spark2 = { ...gb10, node_id: 'spark2', hostname: 'spark2' };
    show([[gb10, idle(reading(gb10))], [spark2, failing(idle(reading(spark2)), UNKNOWN)], [ws4Lost, idle(gpu0Lost(reading(ws4)))]]);
    expect(workload()).toHaveTextContent(/^No GPU workloads on spark1 and ws4 \(4 of 5 GPUs\)$/);
    expect(footer('Active GPU processes')).toBe('No containers\u00a0· excl.\u00a0spark2 and ws4: GPU 0');
  });
});

describe("the cluster's GPU energy today names each node it cannot count", () => {
  const gb10 = (id: string) => ({ ...(gb10Info as unknown as NodeInfo), node_id: id, hostname: id });
  const tile = (label: string) => within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(label, { selector: '.stat__label' }).closest('.stat') as HTMLElement;
  const show = (spark2: NodeState['status']) => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const spark1 = typeof url === 'string' && new URL(url, 'http://x').searchParams.get('node') === 'spark1';
      const series = spark1 ? { 'gpu0.energy_j': [7_000_000, 7_010_000] } : {};
      return Promise.resolve(Response.json({ node_id: 'n', resolution_s: 60, ts: spark1 ? [now - 120, now - 60] : [], series, min: {}, max: {} }));
    });
    historyCache.clear();
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10('spark1') }), node('spark2', { info: gb10('spark2'), status: spark2 })]));
    act(() => {
      for (const id of ['spark1', 'spark2']) {
        liveStore.removeNode(id);
        liveStore.pushSample({ ...(gb10Sample as unknown as Sample), node_id: id, ts: now });
      }
      liveStore.flush();
    });
    render(<Overview />);
  };

  it('names a node whose history since midnight holds no energy reading, and says why', async () => {
    show('online');
    expect(await within(tile('GPU power')).findByText(/^Today/)).toHaveTextContent(/^Today [\d.]+ kWh · excl\. spark2 \(no energy reading today\) · £/);
  });

  it('names an offline node whose history holds no energy reading as left out, not as counted until it went offline', async () => {
    show('offline');
    const today = await within(tile('GPU power')).findByText(/^Today/);
    expect(today).toHaveTextContent(/^Today [\d.]+ kWh · excl\. spark2 \(no energy reading today\) · £[\d.]+$/);
  });

  const gb10Reading = gb10Sample as unknown as Sample;
  const ws1 = wsInfo as unknown as NodeInfo;
  const wsReading = wsSample as unknown as Sample;
  const hm = (ts: number) => {
    const d = new Date(ts * 1000);
    return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  };
  const showQuiet = (nodes: readonly (readonly [NodeInfo, Sample, number | null])[], quietAs: 'dropped' | 'readsFail' = 'dropped') => {
    const series = (s: Sample) => Object.fromEntries(s.gpu.map((g) => [`gpu${String(g.index)}.energy_j`, [(g.energy_j ?? 0) - 360_000, g.energy_j]]));
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const id = typeof url === 'string' ? new URL(url, 'http://x').searchParams.get('node') : null;
      const reading = nodes.find(([info]) => info.node_id === id)?.[1];
      return Promise.resolve(Response.json({ node_id: 'n', resolution_s: 60, ts: [now - 180, now - 120], series: reading ? series(reading) : {}, min: {}, max: {} }));
    });
    historyCache.clear();
    useCluster.getState().setHello(cluster(nodes.map(([info]) => node(info.node_id, { info }))));
    act(() => {
      for (const [info, reading, quiet] of nodes) {
        liveStore.removeNode(info.node_id);
        const moved = (j: number) => reading.gpu.map((g) => (g.index === quiet ? { ...g, energy_j: (g.energy_j ?? 0) + j } : g));
        const silent = reading.gpu.flatMap((g) => (g.index !== quiet ? [g] : quietAs === 'readsFail' ? [{ ...g, energy_j: (g.energy_j ?? 0) + 7200, util: null, sm_mhz: null, gr_mhz: null, video_mhz: null, temp_c: null, power_w: null, pstate: null, throttle_mask: null, vram_used: null, shared_used: null }] : []));
        const ticks = [moved(3600), moved(7200), ...Array.from({ length: 5 }, () => silent)];
        ticks.forEach((gpu, i) => { liveStore.pushSample({ ...reading, node_id: info.node_id, gpu, ts: now - ticks.length + 1 + i }); });
      }
      liveStore.flush();
    });
    render(<Overview />);
    return now - 5;
  };

  it("says until when the cluster's energy today counts a quiet GPU of a node that still reports", async () => {
    const last = showQuiet([[gb10('spark1'), gb10Reading, null], [ws1, wsReading, 2]]);
    const today = await within(tile('GPU power')).findByText(/Today/);
    expect(today).toHaveTextContent(new RegExp(`(^|· )Today [\\d.]+ kWh · £[\\d.]+ · ws1 GPU 2 until ${hm(last)}$`));
  });

  it("says until when it counts a GB10 whose GPU is quiet, as it says for a node that went offline", async () => {
    const last = showQuiet([[gb10('spark1'), gb10Reading, null], [gb10('spark2'), gb10Reading, 0]]);
    const today = await within(tile('GPU power')).findByText(/Today/);
    expect(today).toHaveTextContent(new RegExp(`^Now excl\\. spark2 · Today [\\d.]+ kWh · £[\\d.]+ · spark2 until ${hm(last)}$`));
  });

  const why = (scope: HTMLElement) => within(scope).getByRole('button', { name: 'Why is this not reported?' });

  it("says the cluster's GPU power is not responding, naming each node's reason, while a GB10 and a GPU of ws1 have sent nothing for 5 s", () => {
    showQuiet([[gb10('spark1'), gb10Reading, 0], [ws1, wsReading, 2]], 'readsFail');
    expect(tile('GPU power')).toHaveTextContent(/^GPU powerNot responding/);
    expect(why(tile('GPU power'))).toHaveAccessibleDescription('spark1: GPU 0 has sent no reading for 5\u00a0s.\nws1: GPU 2 has sent no reading for 5\u00a0s, so a sum would understate.');
  });

  it("keeps the cluster's energy today, and until when it counts each quiet GPU, under the GPU power that is not responding", async () => {
    const last = showQuiet([[gb10('spark1'), gb10Reading, 0], [ws1, wsReading, 2]], 'readsFail');
    const today = await within(tile('GPU power')).findByText(/Today/);
    expect(today).toHaveTextContent(new RegExp(`^Today [\\d.]+ kWh · £[\\d.]+ · spark1 until ${hm(last)} · ws1 GPU 2 until ${hm(last)}$`));
  });

  it('keeps the energy today of a lone GB10 whose GPU has sent nothing for 5 s, under its Not responding', async () => {
    const last = showQuiet([[gb10('spark1'), gb10Reading, 0]]);
    expect(tile('GPU power')).toHaveTextContent(/^GPU powerNot responding/);
    const today = await within(tile('GPU power')).findByText(/Today/);
    expect(today).toHaveTextContent(new RegExp(`^Today [\\d.]+ kWh · £[\\d.]+ · spark1 until ${hm(last)}$`));
  });

  it('leaves the energy today of two healthy GB10s unmarked', async () => {
    showQuiet([[gb10('spark1'), gb10Reading, null], [gb10('spark2'), gb10Reading, null]]);
    expect(await within(tile('GPU power')).findByText(/Today/)).toHaveTextContent(/^Today [\d.]+ kWh · £[\d.]+$/);
  });

  it('names a node whose energy history fails (502) even when info.gpus is empty and GPUs come from live samples', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const id = typeof url === 'string' ? new URL(url, 'http://x').searchParams.get('node') : null;
      return id === 'spark1'
        ? Promise.resolve(Response.json({ node_id: 'spark1', resolution_s: 60, ts: [now - 120, now - 60], series: { 'gpu0.energy_j': [123_000_000, 123_100_000] }, min: {}, max: {} }))
        : Promise.resolve(new Response('', { status: 502 }));
    });
    historyCache.clear();
    const bare = (id: string): NodeInfo => ({ ...(gb10(id)), gpus: [] });
    useCluster.getState().setHello(cluster([node('spark1', { info: bare('spark1') }), node('spark2', { info: bare('spark2') })]));
    act(() => {
      for (const id of ['spark1', 'spark2']) {
        liveStore.removeNode(id);
        liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: id, ts: now });
      }
      liveStore.flush();
    });
    render(<Overview />);
    const footer = await within(tile('GPU power')).findByText(/^Today/);
    expect(footer).toHaveTextContent(/^Today [\d.]+ kWh · excl\. spark2 · £/);
  });

  it('preserves Now excl. <node> when energy today is unavailable for every node and one node lacks live GPU power', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(() => Promise.resolve(new Response('', { status: 502 })));
    historyCache.clear();
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10('spark1') }), node('spark2', { info: gb10('spark2') })]));
    act(() => {
      liveStore.removeNode('spark1');
      liveStore.removeNode('spark2');
      liveStore.pushSample({ ...gb10Reading, node_id: 'spark1', ts: now });
      liveStore.pushSample({ ...gb10Reading, node_id: 'spark2', ts: now, gpu: gb10Reading.gpu.map((g) => ({ ...g, power_w: null })) });
      liveStore.flush();
    });
    render(<Overview />);
    expect(await within(tile('GPU power')).findByText(/Energy today unavailable/)).toHaveTextContent(/^Now excl\. spark2 · Energy today unavailable$/);
  });
});

describe('a GPU that has sent nothing for 40 s', () => {
  it('says how long on the card and in the cluster totals, as the GPU tab banner does, as the silence goes on', () => {
    const ws1 = wsInfo as unknown as NodeInfo;
    const ws = wsSample as unknown as Sample;
    const quiet: Sample = { ...ws, gpu: ws.gpu.map((g) => (g.index === 2 ? { ...g, util: null, sm_mhz: null, gr_mhz: null, video_mhz: null, temp_c: null, power_w: null, pstate: null, throttle_mask: null, vram_used: null, shared_used: null } : g)) };
    const silentUntil = (from: number, to: number) => {
      act(() => {
        for (let t = from; t <= to; t++) liveStore.pushSample({ ...quiet, ts: now - 40 + t });
        liveStore.flush();
      });
    };
    useCluster.getState().setHello(cluster([node('ws1', { info: ws1 })]));
    act(() => {
      liveStore.removeNode('ws1');
      liveStore.pushSample({ ...ws, ts: now - 40 });
    });
    silentUntil(1, 5);
    render(<Overview />);
    silentUntil(6, 40);
    const why = (scope: HTMLElement) => within(scope).getByRole('button', { name: 'Why is this not reported?' });
    const cardStat = within(screen.getByRole('region', { name: 'Node ws1' })).getByText('GPU power', { selector: '.ov-stat__label' }).parentElement as HTMLElement;
    const totalsTile = within(screen.getByRole('region', { name: 'Cluster totals' })).getByText('GPU power', { selector: '.stat__label' }).closest('.stat') as HTMLElement;
    for (const scope of [cardStat, totalsTile]) {
      expect(why(scope)).toHaveAccessibleDescription('GPU 2 has sent no reading for 40\u00a0s, so a sum would understate.');
    }
  });
});

describe('cluster memory unit preservation across IEC scales (>1 TiB)', () => {
  it('keeps GiB on used memory when total memory is in TiB (512.0 GiB of 1.0 TiB)', () => {
    const GiB = 1024 ** 3;
    const TiB = 1024 ** 4;
    const bigInfo = { ...(wsInfo as unknown as NodeInfo), node_id: 'big1', hostname: 'big1', mem_total: TiB };
    useCluster.getState().setHello(cluster([node('big1', { info: bigInfo })]));
    act(() => {
      liveStore.removeNode('big1');
      liveStore.pushSample({
        ...(sampleJson as unknown as Sample),
        node_id: 'big1',
        ts: now,
        mem: { ...(sampleJson as unknown as Sample).mem, total: TiB, used: 512 * GiB, available: 512 * GiB },
      });
      liveStore.flush();
    });
    render(<Overview />);
    const memTile = within(screen.getByRole('region', { name: 'Cluster totals' })).getByText(/memory in use/i).closest('.stat');
    expect(memTile).toHaveTextContent(/512\.0\sGiB of 1\.0\sTiB/);
  });
});

describe('Overview landmarks, event deep-links, ?range= sync, and stale NodeCard behavior', () => {
  it('promotes the Hero sentence to an <h1> landmark', () => {
    useCluster.getState().setHello(cluster([node('spark1')]));
    render(<Overview />);
    expect(screen.getByRole('heading', { level: 1, name: 'spark1 is healthy' })).toBeInTheDocument();
  });

  it('links RecentEvents rows directly to /alerts?event=<id>', () => {
    useCluster.getState().setHello(cluster([node('spark1')]));
    useEvents.setState({
      events: [
        { id: 42, ts: now - 10, node_id: 'spark1', severity: 'critical', kind: 'alert', rule_id: 'gpu_temp_critical', title: 'GPU hot on spark1', detail: '91 °C', metric: 'gpu0.temp_c', value: 91, resolved_ts: null, acked: false },
        { id: 41, ts: now - 120, node_id: 'spark1', severity: 'warning', kind: 'alert', rule_id: 'gpu_temp_high', title: 'GPU warm on spark1', detail: '82 °C', metric: 'gpu0.temp_c', value: 82, resolved_ts: now - 60, acked: false },
      ],
    });
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <Overview />
      </Router>,
    );
    const eventsRegion = screen.getByRole('region', { name: 'Recent events' });
    const links = within(eventsRegion).getAllByRole('link');
    expect(links.some((a) => a.getAttribute('href') === '/alerts?event=42')).toBe(true);
    expect(links.some((a) => a.getAttribute('href') === '/alerts?event=41')).toBe(true);
  });

  it('syncs ?range= from the URL into usePrefs without clobbering sibling params', () => {
    usePrefs.setState({ timeRange: 'live' });
    useCluster.getState().setHello(cluster([node('spark1')]));
    const loc = memoryLocation({ path: '/', searchPath: 'range=1h&foo=bar', record: true });
    render(
      <Router hook={loc.hook}>
        <Overview />
      </Router>,
    );
    expect(usePrefs.getState().timeRange).toBe('1h');
    act(() => {
      usePrefs.getState().set({ timeRange: '24h' });
    });
    expect(loc.history.at(-1)).toBe('/?range=24h&foo=bar');
    usePrefs.setState({ timeRange: 'live' });
  });

  it('keeps .ov-notice in flow and preserves .tone-crit / .status on stale dimmed NodeCards', () => {
    const gb10 = gb10Info as unknown as NodeInfo;
    const sample = gb10Sample as unknown as Sample;
    useCluster.getState().setHello(cluster([node('spark1', { info: gb10, status: 'stale', last_sample_ts: now - 12 })]));
    act(() => {
      liveStore.removeNode('spark1');
      liveStore.pushSample({
        ...sample,
        node_id: 'spark1',
        ts: now - 12,
        gpu: sample.gpu.map((g) => ({ ...g, temp_c: 94 })),
      });
      liveStore.flush();
    });
    render(<Overview />);
    const card = screen.getByRole('region', { name: 'Node spark1' }).closest('.ov-card') as HTMLElement;
    expect(card).toHaveClass('ov-card--dim');
    expect(card.querySelector('.ov-notice--stale')).toHaveTextContent('spark1 is not reporting');
    expect(card.querySelector('.ov-flag.tone-crit')).toHaveTextContent(/At slowdown/);
    expect(card.querySelector('.status')).toHaveTextContent('Not reporting');
  });
});
