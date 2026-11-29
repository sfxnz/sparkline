import { act, render, screen, waitFor, within } from '@testing-library/react';
import sampleJson from '../../../test/fixtures/sample.json';
import { api } from '../../../lib/api';
import wsInfo from '../../../test/fixtures/platforms/workstation/info.json';
import wsSample from '../../../test/fixtures/platforms/workstation/sample.json';
import type { GpuInfo, NodeInfo, NodeState, Sample } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { useConnection } from '../../../store/connection';
import { historyCache } from '../../../store/history';
import { liveStore } from '../../../store/live';
import { usePrefs } from '../../../store/prefs';
import Thermals from '../Thermals';
import { gpuAt } from '../../../lib/gpu';

vi.mock('../../../charts/TimeSeriesChart', async (importActual) => ({
  ...(await importActual<typeof import('../../../charts/TimeSeriesChart')>()),
  TimeSeriesChart: () => null,
}));

const NODE = 'ttest';
const info = {
  node_id: NODE,
  gpus: [{ index: 0, name: 'NVIDIA GB10', temp_slowdown_c: 86, temp_shutdown_c: 90, power_limit_w: null }],
  sensors: [
    { id: 'acpitz.0', label: 'ACPI zone 0', group: 'soc', crit_c: null },
    { id: 'nvme.composite', label: 'NVMe Composite', group: 'nvme', crit_c: 84.85 },
    { id: 'mlx5.0', label: 'ConnectX-7 ASIC', group: 'nic', crit_c: 105 },
  ],
  unsupported: [
    { metric: 'fan', reason: 'No fan sensors exposed by this hardware (hwmon)' },
    { metric: 'system.power_w', reason: 'Whole-system power is not exposed; only the GPU rail (NVML) is' },
    { metric: 'gpu0.power_limit_w', reason: 'Power limit not reported by NVIDIA GB10 (NVML: Not Supported)' },
  ],
} as unknown as NodeInfo;
const state = (status: NodeState['status']): NodeState => ({ node_id: NODE, url: 'http://x:9750', status, since: 0, last_sample_ts: 1_800_000_000, error: null, info, next_retry_ts: null });
const hm = (ts: number) => {
  const d = new Date(ts * 1000);
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
};

describe('Thermals tab', () => {
  beforeEach(() => {
    // jsdom has no ResizeObserver (used by the sparklines) or canvas; neither matters for these assertions.
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    liveStore.removeNode(NODE);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ node_id: NODE, resolution_s: 10, ts: [], series: {}, min: {}, max: {} }), { status: 200, headers: { 'content-type': 'application/json' } })));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('groups sensors, shows headroom, and states what the hardware does not report', () => {
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('online') } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    for (const name of ['GPU', 'SoC · ACPI zones', 'NVMe', 'ConnectX-7', 'GPU power', 'GPU energy']) expect(screen.getByRole('region', { name })).toBeInTheDocument();

    const gpu = within(screen.getByRole('region', { name: 'GPU' }));
    expect(gpu.getByRole('rowheader', { name: 'NVIDIA GB10' }).closest('tr')).toHaveTextContent(/15\s°C to slowdown/); // 86 - 71
    // A sensor with no reading shows a dash, never 0.
    expect(within(screen.getByRole('region', { name: 'NVMe' })).getByRole('rowheader', { name: 'NVMe Composite' }).closest('tr')).not.toHaveTextContent(/\b0\s°C/);

    expect(screen.getByText('Fans')).toBeInTheDocument();
    expect(screen.getByText('Whole-system power')).toBeInTheDocument();
    expect(screen.getByText(/GPU rail only, measured by NVML/)).toBeInTheDocument();
    expect(screen.getByText('Power limit')).toBeInTheDocument();
    expect(screen.getAllByText('Not reported by this hardware').length).toBeGreaterThanOrEqual(3);
  });

  it('shows the GPU power limit whenever the GPU reports one', () => {
    const withLimit = { ...info, gpus: [{ ...(gpuAt(info.gpus, 0) as GpuInfo), power_limit_w: 140 }], unsupported: info.unsupported.filter((u) => u.metric !== 'gpu0.power_limit_w') } as NodeInfo;
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: withLimit } } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    const limit = within(screen.getByRole('region', { name: 'GPU power' })).getByText('Power limit').closest('.stat');
    expect(limit).toHaveTextContent('140');
    expect(limit).not.toHaveTextContent('Not reported');
  });

  it('says "No data" for fans and whole-system power from an agent that declares neither', () => {
    const older = { ...info, unsupported: [] };
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: older } } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    expect(screen.getByText('Fans').closest('.stat')).toHaveTextContent('No data');
    expect(screen.getByText('Whole-system power').parentElement).toHaveTextContent('No data');
    expect(screen.queryByText('Not reported by this hardware')).not.toBeInTheDocument();
  });

  it('counts a reconnect gap fill in the live peak and average before the next sample', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: q.includes('reduce'), media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false }));
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('online') } });
    const T = 1_800_000_000;
    const sample = sampleJson as unknown as Sample;
    const at = (ts: number): Sample => ({ ...sample, node_id: NODE, ts, gpu: [{ ...(gpuAt(sample.gpu, 0) as Sample['gpu'][number]), power_w: 50 }] });
    act(() => {
      liveStore.pushSample(at(T));
      liveStore.pushSample(at(T + 10));
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    const power = within(screen.getByRole('region', { name: 'GPU power' }));
    expect(power.getByText(/^Peak/).closest('.stat')).toHaveTextContent(/min\s*50\.0\s*W$/);

    act(() => {
      liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [T + 5], series: { 'gpu0.power_w': [250] }, min: {}, max: {} });
      liveStore.flush();
    });
    expect(liveStore.lastTs(NODE)).toBe(T + 10);
    expect(power.getByText(/^Peak/).closest('.stat')).toHaveTextContent(/min\s*250(\.0)?\s*W$/);
    expect(power.getByText(/^Average/).closest('.stat')).toHaveTextContent(/min\s*117(\.0)?\s*W$/);
  });

  it('keeps last known values when the node is offline, from history seeded into the buffer', () => {
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('offline') } });
    act(() => {
      liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [1_799_999_999], series: { 'gpu0.temp_c': [74], 'temp.acpitz.0': [66] }, min: {}, max: {} });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    expect(screen.getByRole('region', { name: 'GPU' })).toHaveClass('is-stale');
    expect(within(screen.getByRole('region', { name: 'GPU' })).getByRole('rowheader', { name: 'NVIDIA GB10' }).closest('tr')).toHaveTextContent('74');
  });

  it('keeps the GPU temperature, power and energy from NVML when the board sensors could not be read', () => {
    const reason = 'The thermal collector could not start: /sys/class/hwmon: No such file or directory';
    const failed = { ...info, sensors: [], unsupported: ['temp', 'cpu.temp', 'fan', 'system.power_w'].map((metric) => ({ metric, reason, kind: 'hardware' })) } as unknown as NodeInfo;
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: failed } } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000, temps: [] });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);

    expect(within(screen.getByRole('region', { name: 'GPU' })).getByRole('rowheader', { name: 'NVIDIA GB10' }).closest('tr')).toHaveTextContent(/15\s°C to slowdown/);
    expect(screen.getByText('GPU temperature').closest('.stat')).toHaveTextContent('71');
    expect(screen.getByText('GPU power', { selector: '.stat__label' }).closest('.stat')).toHaveTextContent('32.4');
    for (const name of ['GPU power', 'GPU energy']) expect(screen.getByRole('region', { name })).toBeInTheDocument();

    expect(screen.getByRole('region', { name: 'Board sensors' })).toHaveTextContent(reason);
    expect(screen.getByText('Hottest sensor').closest('.stat')).toHaveTextContent(/71\s?°C\s*NVIDIA GB10/);
    expect(screen.getByText('Hottest sensor').closest('.stat')).not.toHaveTextContent('Not reported');
    expect(screen.queryByRole('region', { name: 'SoC · ACPI zones' })).not.toBeInTheDocument();
  });

  it('says the hottest sensor is not reported when neither hwmon nor NVML reads a temperature', () => {
    const reason = 'No temperature sensors exposed (hwmon)';
    const nothing = {
      ...info,
      gpus: [],
      sensors: [],
      unsupported: [
        { metric: 'gpu*', reason: 'NVIDIA driver library (NVML) not found', kind: 'dependency' },
        ...['temp', 'cpu.temp'].map((metric) => ({ metric, reason, kind: 'hardware' })),
      ],
    } as unknown as NodeInfo;
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: nothing } } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000, gpu: [], temps: [] });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    const hot = screen.getByText('Hottest sensor').closest('.stat');
    expect(hot).toHaveTextContent('Not reported by this hardware');
    expect(within(hot as HTMLElement).getByRole('button', { name: 'Why is this not reported?' })).toBeInTheDocument();
  });

  it('never shows an earlier visit’s range figures after a detour through Live, when the return fetch fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    historyCache.clear();
    let failing = false;
    vi.spyOn(api, 'history').mockImplementation((node, keys) =>
      failing
        ? Promise.reject(new Error('timed out'))
        : Promise.resolve({ node_id: node, resolution_s: 60, ts: [1_799_999_880, 1_799_999_940], series: Object.fromEntries(keys.map((k) => [k, [40, 60]])), min: {}, max: {} }),
    );
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('online') } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    usePrefs.setState({ timeRange: '24h' });
    render(<Thermals nodeId={NODE} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const average = () => screen.getByText('Average · 24 h').closest('.stat');
    expect(average()).toHaveTextContent('50');

    act(() => { usePrefs.setState({ timeRange: 'live' }); });
    historyCache.clear();
    failing = true;
    act(() => { usePrefs.setState({ timeRange: '24h' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(average()).not.toHaveTextContent('50');
    expect(average()).toHaveTextContent('History unavailable');
    expect(screen.getByText('Peak · 24 h').closest('.stat')).toHaveTextContent('History unavailable');
    vi.useRealTimers();
  });
});

describe('Thermals tab while the GPU backend fails a tick', () => {
  const NV_ERROR = 'RuntimeError: synthesized NVML read failure';
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json({ node_id: NODE, resolution_s: 10, ts: [], series: {}, min: {}, max: {} })));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const show = (sample: Partial<Sample>, nodeInfo: NodeInfo = info) => {
    liveStore.removeNode(nodeInfo.node_id);
    useCluster.setState({ clockOffset: 0, nodes: { [nodeInfo.node_id]: { ...state('online'), node_id: nodeInfo.node_id, info: nodeInfo } } });
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: nodeInfo.node_id, ts: 1_800_000_000, ...sample });
      liveStore.flush();
    });
    render(<Thermals nodeId={nodeInfo.node_id} />);
  };
  const energy = () => screen.getByText('GPU energy today').closest('.stat') as HTMLElement;
  const notes = () => screen.getByRole('list', { name: 'Metrics unavailable' });

  it("says today's GPU energy is not responding, like the temperature and power beside it, and names the silent GPU, when today's history holds no energy reading", async () => {
    show({ gpu: [], errors: { gpu: `nvml: ${NV_ERROR}` } });
    await waitFor(() => { expect(energy()).toHaveTextContent(/^GPU energy todayNot responding/); });
    expect(energy()).not.toHaveTextContent('kWh');
    expect(within(energy()).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(`GPU 0 not responding (${NV_ERROR}).`);
    expect(notes()).toHaveTextContent(`GPU 0 (NVIDIA GB10) not responding: ${NV_ERROR}.`);
  });

  it('names every silent GPU in the energy gap on a node with several, as the temperature beside it does', async () => {
    const gpus = [0, 1].map((index) => ({ ...(gpuAt(info.gpus, 0) as GpuInfo), index, name: 'NVIDIA RTX 6000 Ada Generation' }));
    show({ gpu: [], errors: { gpu: `nvml: ${NV_ERROR}` } }, { ...info, node_id: 'ttest2', gpus });
    await waitFor(() => { expect(energy()).toHaveTextContent(/^GPU energy todayNot responding/); });
    const temperature = screen.getByText('GPU temperature', { selector: '.stat__label' }).closest('.stat') as HTMLElement;
    const why = (stat: HTMLElement) => within(stat).getByRole('button', { name: 'Why is this not reported?' });
    const described = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(why(energy())).toHaveAccessibleDescription(/GPUs 0 and 1/);
    expect(described(why(energy()))).toBe(described(why(temperature)));
    expect(notes()).toHaveTextContent('GPUs 0 and 1 (NVIDIA RTX 6000 Ada Generation) not responding');
  });

  it('says when the temperature sensors fail a tick', () => {
    show({ errors: { thermal: 'OSError: hwmon vanished' } });
    expect(notes()).toHaveTextContent('Temperature sensors unavailable: OSError: hwmon vanished. Other panels are unaffected.');
  });

  it('shows no notice and no energy gap on a healthy GB10', () => {
    show({});
    expect(screen.queryByRole('list', { name: 'Metrics unavailable' })).not.toBeInTheDocument();
    expect(energy()).not.toHaveTextContent('Not responding');
  });
});

describe('GPU energy on a four-GPU workstation while GPU 2 sends nothing', () => {
  const ws1 = wsInfo as unknown as NodeInfo;
  const reading = wsSample as unknown as Sample;
  const gpu2 = gpuAt(reading.gpu, 2)?.energy_j ?? 0;
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const show = (readings: readonly number[], silent: number) => {
    const now = Date.now() / 1000;
    const series = Object.fromEntries(reading.gpu.map((g) => [`gpu${String(g.index)}.energy_j`, [(g.energy_j ?? 0) - 360_000, g.energy_j]]));
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json({ node_id: 'ws1', resolution_s: 60, ts: [now - 180, now - 120], series, min: {}, max: {} })));
    historyCache.clear();
    useCluster.setState({ clockOffset: 0, nodes: { ws1: { ...state('online'), node_id: 'ws1', info: ws1 } } });
    const ticks = [
      ...readings.map((energy_j) => reading.gpu.map((g) => (g.index === 2 ? { ...g, energy_j } : g))),
      ...Array.from({ length: silent }, () => reading.gpu.filter((g) => g.index !== 2)),
    ];
    act(() => {
      liveStore.removeNode('ws1');
      ticks.forEach((gpu, i) => { liveStore.pushSample({ ...reading, gpu, ts: now - ticks.length + 1 + i }); });
      liveStore.flush();
    });
    render(<Thermals nodeId="ws1" />);
    return now - silent;
  };
  const header = () => within(screen.getByRole('region', { name: 'ws1 thermals and power summary' }));
  const energy = () => header().getByText('GPU energy today').closest('.stat') as HTMLElement;

  it("counts today's GPU energy with GPU 2 up to its last reading, and says so, once GPU 2 has been quiet for 5 s", async () => {
    const last = show([gpu2 + 3600, gpu2 + 7200], 5);
    await header().findByText('0.402');
    expect(energy()).toHaveTextContent(new RegExp(`^GPU energy today0\\.402kWhGPU 2 until ${hm(last)}$`));
  });

  it("says GPU 2 counts until its last reading when the browser never saw its counter move", async () => {
    show([gpu2 + 7200], 5);
    await header().findByText('0.402');
    expect(energy()).toHaveTextContent(/^GPU energy today0\.402kWhGPU 2 until its last reading$/);
  });

  it("shows today's GPU energy unmarked while GPU 2 has missed one tick", async () => {
    show([gpu2 + 3600, gpu2 + 7200], 1);
    await header().findByText('0.402');
    expect(energy()).toHaveTextContent(/^GPU energy today0\.402kWh$/);
  });

  const panel = () => within(screen.getByRole('region', { name: 'GPU energy' }));
  const row = (label: string) => panel().getByText(label).closest('.tp-energy__row') as HTMLElement;

  it('says under the GPU energy totals that they count GPU 2 until its last reading while it is quiet', async () => {
    const last = show([gpu2 + 3600, gpu2 + 7200], 5);
    await waitFor(() => { expect(row('Today')).toHaveTextContent(/^Today0\.402\skWh/); });
    expect(panel().getByText(`These totals count GPU 2 until ${hm(last)}, as it is not responding.`)).toBeInTheDocument();
  });

  it('leaves the GPU energy totals unmarked while GPU 2 has missed one tick', async () => {
    show([gpu2 + 3600, gpu2 + 7200], 1);
    await waitFor(() => { expect(row('Today')).toHaveTextContent(/^Today0\.402\skWh/); });
    expect(panel().queryByText(/^These totals count/)).not.toBeInTheDocument();
  });

  it('leaves the GPU energy totals of a healthy GB10 unmarked', async () => {
    const now = Date.now() / 1000;
    const counter = gpuAt((sampleJson as unknown as Sample).gpu, 0)?.energy_j ?? 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json({ node_id: NODE, resolution_s: 60, ts: [now - 180, now - 120], series: { 'gpu0.energy_j': [counter - 360_000, counter] }, min: {}, max: {} })));
    historyCache.clear();
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('online') } });
    act(() => {
      liveStore.removeNode(NODE);
      for (let ago = 6; ago >= 0; ago--) liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: now - ago });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    await waitFor(() => { expect(row('Today')).toHaveTextContent(/^Today0\.100\skWh/); });
    expect(panel().queryByText(/^These totals count/)).not.toBeInTheDocument();
  });
});

describe("Today's GPU energy on a GB10 whose GPU has sent nothing for 5 s", () => {
  const reading = sampleJson as unknown as Sample;
  const counter = gpuAt(reading.gpu, 0)?.energy_j ?? 0;
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const show = (series: Record<string, (number | null)[]>, readings: readonly number[], silent: number) => {
    const now = Date.now() / 1000;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(Response.json({ node_id: NODE, resolution_s: 60, ts: [now - 180, now - 120], series, min: {}, max: {} })));
    historyCache.clear();
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: state('online') } });
    const ticks: Partial<Sample>[] = [
      ...readings.map((energy_j) => ({ gpu: reading.gpu.map((g) => ({ ...g, energy_j })) })),
      ...Array.from({ length: silent }, () => ({ gpu: [], errors: { gpu: 'nvml: RuntimeError: synthesized NVML read failure' } })),
    ];
    act(() => {
      liveStore.removeNode(NODE);
      ticks.forEach((tick, i) => { liveStore.pushSample({ ...reading, node_id: NODE, ts: now - ticks.length + 1 + i, ...tick }); });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    return now - silent;
  };
  const header = () => within(screen.getByRole('region', { name: `${NODE} thermals and power summary` }));
  const energy = () => header().getByText('GPU energy today').closest('.stat') as HTMLElement;
  const history = { 'gpu0.energy_j': [counter - 360_000, counter] };

  it("shows today's GPU energy, counted until the GPU's last reading, instead of saying it is not responding", async () => {
    const last = show(history, [counter + 3600, counter + 7200], 5);
    await waitFor(() => { expect(energy()).toHaveTextContent(new RegExp(`^GPU energy today0\\.102kWhGPU 0 until ${hm(last)}$`)); });
  });

  it("says today's GPU energy is not responding when today's history holds no energy reading", async () => {
    show({}, [counter + 3600, counter + 7200], 5);
    await waitFor(() => { expect(energy()).toHaveTextContent(/^GPU energy todayNot responding/); });
    expect(energy()).not.toHaveTextContent('kWh');
  });

  it("shows today's GPU energy unmarked on a healthy GB10", async () => {
    show(history, [counter, counter, counter], 0);
    await waitFor(() => { expect(energy()).toHaveTextContent(/^GPU energy today0\.100kWh$/); });
  });
});

describe('Thermals F2 regressions: Fans RPM, empty-key energy guard and dynamic NIC heading', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    liveStore.removeNode(NODE);
    historyCache.clear();
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('displays live fan RPM when fan.* readings are present instead of hardcoded null watts', () => {
    const withFan: NodeInfo = { ...info, unsupported: info.unsupported.filter((u) => u.metric !== 'fan') };
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: withFan } } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ node_id: NODE, resolution_s: 60, ts: [], series: {}, min: {}, max: {} }));
    act(() => {
      liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [1_799_999_999], series: { 'fan.0.rpm': [2400], 'fan.1.rpm': [3150] }, min: {}, max: {} });
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    const fans = screen.getByText('Fans').closest('.stat');
    expect(fans).toHaveTextContent(/3150\s*RPM/);
    expect(fans).toHaveTextContent('Fastest of 2 fans');
  });

  it('never sends empty metric keys or polls energy history on a 0-GPU node', () => {
    const zeroGpu = { ...info, gpus: [], sensors: [{ id: 'acpitz.0', label: 'ACPI zone 0', group: 'soc', crit_c: null }], unsupported: [] } as unknown as NodeInfo;
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: zeroGpu } } });
    const historySpy = vi.spyOn(api, 'history');
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000, gpu: [] });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    expect(historySpy).not.toHaveBeenCalled();
  });

  it('titles the NIC sensor group from nic_model instead of hardcoding ConnectX-7', () => {
    const intel = {
      ...info,
      net: [{ name: 'ens1f0', role: 'interconnect', label: 'Interconnect A', nic_model: 'Intel E810-C', mac: null, ipv4: [], speed_mbps: 100_000, rdma_device: null, counter_source: 'netdev', peer: 'n2' }],
      sensors: [{ id: 'ice.0', label: 'NIC temp', group: 'nic', crit_c: 105 }],
    } as unknown as NodeInfo;
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { ...state('online'), info: intel } } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ node_id: NODE, resolution_s: 60, ts: [], series: {}, min: {}, max: {} }));
    act(() => {
      liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: NODE, ts: 1_800_000_000 });
      liveStore.flush();
    });
    render(<Thermals nodeId={NODE} />);
    expect(screen.getByRole('region', { name: 'Intel E810-C' })).toBeInTheDocument();
  });
});
