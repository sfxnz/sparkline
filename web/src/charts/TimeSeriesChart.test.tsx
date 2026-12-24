import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { api } from '../lib/api';
import type { NodeInfo, NodeState } from '../lib/types';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { historyCache, historyRefreshMs } from '../store/history';
import { liveStore, LiveStore } from '../store/live';
import { usePrefs } from '../store/prefs';
import { sharedYMax, TimeSeriesChart } from './TimeSeriesChart';

interface PlotStandIn {
  opts: {
    cursor: {
      drag: { x: boolean; y: boolean; setScale: boolean; dist?: number };
      bind: Record<string, (u: PlotStandIn, targ: EventTarget, fn: (e: Event) => void) => (e: Event) => void>;
    };
    scales: { y?: { range?: (u: PlotStandIn, min: number, max: number) => [number, number] } };
    hooks: {
      setSelect: ((u: PlotStandIn) => void)[];
      setScale: ((u: PlotStandIn, key: string) => void)[];
    };
    series: { stroke?: string; dash?: number[]; fill?: unknown }[];
  };
  data: (number | null)[][];
  select: { left?: number; top?: number; width: number; height?: number };
  scales: Record<string, { min: number; max: number }>;
  over: HTMLDivElement;
  setScaleCalls: { key: string; s: { min: number; max: number } }[];
  setDataCalls: { resetScales?: boolean }[];
  setSelectCalls: { sel: { left: number; width: number; top: number; height: number }; fireHook?: boolean }[];
  setData: (d: (number | null)[][], resetScales?: boolean) => void;
  setScale: (key: string, s: { min: number; max: number }) => void;
}

// uPlot needs a real canvas.
const plots = { created: 0, destroyed: 0 };
const setSize = vi.fn();
const newest: { plot?: PlotStandIn; all: PlotStandIn[] } = { all: [] };
vi.mock('uplot', () => {
  class FakePlot {
    static pxRatio = 1;
    static fmtDate = () => () => '';
    static rangeNum = (lo: number, hi: number) => [lo, hi];
    bbox = { left: 0, top: 0, width: 600, height: 200 };
    cursor = { idx: null };
    scales: Record<string, { min: number; max: number }> = { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } };
    select: { left?: number; top?: number; width: number; height?: number } = { width: 0 };
    over = document.createElement('div');
    setScaleCalls: { key: string; s: { min: number; max: number } }[] = [];
    setDataCalls: { resetScales?: boolean }[] = [];
    setSelectCalls: { sel: { left: number; width: number; top: number; height: number }; fireHook?: boolean }[] = [];
    constructor(readonly opts: PlotStandIn['opts'], public data: (number | null)[][]) {
      plots.created++;
      newest.plot = this;
      newest.all.push(this);
      this.evaluateY(data);
    }
    private evaluateY(d: (number | null)[][]) {
      const vals = d.slice(1).flat().filter((v): v is number => v != null && Number.isFinite(v));
      if (vals.length && this.opts.scales.y?.range) {
        const [min, max] = this.opts.scales.y.range(this, Math.min(...vals), Math.max(...vals));
        this.scales.y = { min, max };
      }
    }
    setData(d: (number | null)[][], resetScales?: boolean) {
      this.data = d;
      this.setDataCalls.push({ resetScales });
      this.evaluateY(d);
    }
    setScale(key: string, s: { min: number; max: number }) {
      this.scales[key] = s;
      this.setScaleCalls.push({ key, s });
      this.opts.hooks.setScale.forEach((h) => { h(this, key); });
    }
    setSelect(sel: { left: number; width: number; top: number; height: number }, fireHook?: boolean) {
      this.select = sel;
      this.setSelectCalls.push({ sel, fireHook });
    }
    setSize = setSize;
    valToPos() { return 0; }
    destroy() { plots.destroyed++; }
  }
  return { default: FakePlot };
});

let frames: FrameRequestCallback[] = [];
let framesRequested = 0;
let resizePlot: () => void;
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resizePlot = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb);
    return ++framesRequested;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
});
afterAll(() => { vi.unstubAllGlobals(); });

describe('TimeSeriesChart', () => {
  it('keeps one plot across re-renders that pass an equal series array (no rebuild on every sample)', () => {
    const store = new LiveStore(16, () => undefined);
    const fmt = (n: number) => `${n}`;
    // Callers write the series inline, so every render passes a new array with the same contents.
    const series = () => [{ key: 'net.eth0.rx_bps', label: 'Receive' }, { key: 'net.eth0.tx_bps', label: 'Transmit' }];
    const { rerender, unmount } = render(<TimeSeriesChart node="spark1" title="eth0 throughput" series={series()} format={fmt} range="live" store={store} />);
    for (let i = 0; i < 5; i++) rerender(<TimeSeriesChart node="spark1" title="eth0 throughput" series={series()} format={fmt} range="live" store={store} />);
    expect(plots).toEqual({ created: 1, destroyed: 0 });
    const firstResize = resizePlot;
    firstResize();
    expect(setSize).toHaveBeenCalledOnce();
    // A real change of series does rebuild it.
    rerender(<TimeSeriesChart node="spark1" title="eth0 throughput" series={[{ key: 'net.eth0.rx_bps', label: 'Receive' }]} format={fmt} range="live" store={store} />);
    expect(plots).toEqual({ created: 2, destroyed: 1 });
    firstResize();
    unmount();
    resizePlot();
    expect(setSize).toHaveBeenCalledOnce();
    expect(plots.destroyed).toBe(2);
  });
});

describe('GPU series colours', () => {
  it('draws a GPU series line and legend swatch in its index colour, past the eighth GPU in the neutral axis colour; other series keep their position colour', () => {
    const store = new LiveStore(16, () => undefined);
    const series = [
      { key: 'gpu2.util', label: 'GPU 2', gpu: 2 },
      { key: 'gpu0.util', label: 'GPU 0', gpu: 0 },
      { key: 'gpu9.util', label: 'GPU 9', gpu: 9 },
      { key: 'cpu.util', label: 'CPU' },
    ];
    const { container, unmount } = render(<TimeSeriesChart node="spark1" title="Utilisation" series={series} format={String} range="live" store={store} />);
    const opts = newest.plot?.opts as unknown as { series: { stroke?: string }[] };
    expect(opts.series.slice(1).map((s) => s.stroke)).toEqual(['#c116bb', '#0365fd', '#8b8f99', '#d888d0']);
    const swatches = [...container.querySelectorAll<HTMLElement>('.tschart__legend-item .tschart__swatch')].map((el) => el.style.background);
    expect(swatches).toEqual(['var(--gpu-2)', 'var(--gpu-0)', 'var(--chart-axis)', '']);
    unmount();
  });

  it('fills no GPU series, so no GPU looks primary on a comparison chart', () => {
    const store = new LiveStore(16, () => undefined);
    const gpus = [0, 1].map((i) => ({ key: `gpu${i}.util`, label: `GPU ${i}`, gpu: i }));
    const { unmount } = render(<TimeSeriesChart node="spark1" title="Utilisation" series={gpus} format={String} range="live" store={store} />);
    const opts = newest.plot?.opts as unknown as { series: { fill?: unknown }[] };
    expect(opts.series.slice(1).map((s) => s.fill)).toEqual([undefined, undefined]);
    unmount();
  });
});

describe('live chart, as lines or as stacked layers', () => {
  const NODE = 'mtest';
  const LAYERS = [
    { key: 'mem.gpu', label: 'GPU', className: 'mem-c-gpu' },
    { key: 'mem.anon', label: 'Processes', className: 'mem-c-anon' },
    { key: 'mem.cache', label: 'Page cache', className: 'mem-c-cache', hatched: true },
  ];
  const fmt = (n: number) => `${n} B`;
  const charts = {
    lines: () => render(<TimeSeriesChart node={NODE} title="Memory" series={LAYERS} format={fmt} />),
    stacked: () => render(<TimeSeriesChart node={NODE} title="Memory" stack series={LAYERS} format={fmt} />),
  };
  const node = (status: NodeState['status']): NodeState => ({ node_id: NODE, url: '', status, since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null });
  const seed = (ts: number[], values: number[][]) => {
    liveStore.seed({ node_id: NODE, resolution_s: 1, ts, series: Object.fromEntries(LAYERS.map((l, k) => [l.key, values[k] ?? []])), min: {}, max: {} });
    liveStore.flush();
  };
  const runFrames = (n: number) => {
    for (let i = 0; i < n; i++) {
      act(() => {
        vi.advanceTimersByTime(1000 / 60);
        const due = frames;
        frames = [];
        due.forEach((cb) => { cb(performance.now()); });
      });
    }
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    frames = [];
    framesRequested = 0;
    liveStore.removeNode(NODE);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: node('online') } });
  });
  afterEach(() => { vi.useRealTimers(); });

  describe.each(['lines', 'stacked'] as const)('%s', (mode) => {
    it('feeds new samples to the replacement plot after a node recovers', () => {
      const now = Date.now() / 1000;
      seed([now - 2], [[1], [2], [3]]);
      charts[mode]();
      runFrames(2);
      const initial = newest.plot;
      const draws = initial?.setDataCalls.length;
      act(() => { useCluster.setState({ nodes: { [NODE]: node('stale') } }); });
      const stale = newest.plot;
      expect(stale).not.toBe(initial);
      act(() => { useCluster.setState({ nodes: { [NODE]: node('online') } }); });
      expect(newest.plot).not.toBe(stale);
      act(() => { seed([now - 1], [[7], [8], [9]]); });
      runFrames(2);
      expect(newest.plot?.data[1]?.at(-1)).toBe(7);
      expect(initial?.setDataCalls).toHaveLength(draws ?? 0);
    });

    it('reconnects the live feed when the motion preference changes', () => {
      const original = window.matchMedia.bind(window);
      const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
      vi.stubGlobal('matchMedia', (q: string) => q.includes('prefers-reduced-motion') ? media : original(q));
      try {
        const now = Date.now() / 1000;
        seed([now - 2], [[1], [2], [3]]);
        const { unmount } = charts[mode]();
        const initial = newest.plot;
        const change = media.addEventListener.mock.calls[0]?.[1] as () => void;
        act(() => { media.matches = true; change(); });
        expect(newest.plot).not.toBe(initial);
        act(() => { seed([now - 1], [[7], [8], [9]]); });
        runFrames(2);
        expect(newest.plot?.data[1]?.at(-1)).toBe(7);
        unmount();
        expect(media.removeEventListener).toHaveBeenCalledWith('change', change);
      } finally {
        vi.stubGlobal('matchMedia', original);
      }
    });

    it('sleeps between half-pixel scroll steps instead of requesting every display frame', () => {
      const now = Date.now() / 1000;
      seed([now - 2, now - 1], [[1, 1], [2, 2], [3, 3]]);
      framesRequested = 0;
      charts[mode]();
      runFrames(60);
      expect(framesRequested, 'animation frames requested over one idle second').toBeLessThan(10);
    });

    it('requests no more frames once a drag-zoom has paused it', () => {
      const now = Date.now() / 1000;
      seed([now - 2, now - 1], [[1, 1], [2, 2], [3, 3]]);
      charts[mode]();
      runFrames(2);
      act(() => {
        const plot = newest.plot;
        if (!plot) throw new Error('no plot');
        plot.select.width = 120;
        plot.opts.hooks.setSelect.forEach((h) => { h(plot); });
      });
      expect(screen.getByRole('button', { name: 'Back to live' })).toBeInTheDocument();
      framesRequested = 0;
      runFrames(60);
      expect(framesRequested, 'animation frames requested over one paused second').toBeLessThanOrEqual(1);
    });

    it('breaks the plot across an outage instead of drawing straight over it', () => {
      const now = Date.now() / 1000;
      seed([now - 100, now - 99, now - 98, now - 2, now - 1], [[1, 1, 1, 2, 2], [1, 1, 1, 2, 2], [1, 1, 1, 2, 2]]);
      charts[mode]();
      runFrames(2);
      const drawn = newest.plot?.data ?? [];
      expect(drawn[0]).toHaveLength(6);
      for (const layer of drawn.slice(1)) expect(layer[3]).toBeNull();
    });

    it('says "No data in this range", not a blank plot, when samples arrive without the chart\'s keys', () => {
      const now = Date.now() / 1000;
      liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [now - 2, now - 1], series: { 'cpu.util': [5, 6] }, min: {}, max: {} });
      liveStore.flush();
      const { container } = charts[mode]();
      runFrames(2);
      expect(screen.getByText('No data in this range')).toBeInTheDocument();
      expect(container.querySelector('.skeleton')).not.toBeInTheDocument();
    });

    it('shows the loading skeleton, not "No data in this range", while an online node has sent nothing yet', () => {
      const { container } = charts[mode]();
      runFrames(2);
      expect(screen.queryByText('No data in this range')).not.toBeInTheDocument();
      expect(container.querySelector('.skeleton')).toBeInTheDocument();
    });
  });

  it('stacked: plots running totals, while the legend, summary and data table keep each layer\'s own value', () => {
    seed([Date.now() / 1000 - 1], [[1], [10], [100]]);
    charts.stacked();
    runFrames(2);
    expect(newest.plot?.data.slice(1)).toEqual([[1], [11], [111]]);
    expect(within(screen.getByRole('list')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['GPU1 B', 'Processes10 B', 'Page cache100 B']);
    expect(screen.getByRole('img').getAttribute('aria-label')).toContain('Page cache latest 100 B');
    act(() => { screen.getByRole('button', { name: 'Memory: data table' }).click(); });
    const row = within(screen.getByRole('table')).getAllByRole('row')[1];
    expect(row && within(row).getAllByRole('cell').map((c) => c.textContent)).toEqual(['1 B', '10 B', '100 B']);
  });
});

describe('not-reported chart', () => {
  it('still names its series and thresholds, with the gap and its reason in the plot area', () => {
    const info = { unsupported: [{ metric: 'gpu*', kind: 'access', reason: 'Permission denied to the agent\'s user (NVML: Insufficient Permissions)' }] } as unknown as NodeInfo;
    useCluster.setState({ nodes: { noperm: { node_id: 'noperm', url: '', status: 'online', since: 0, last_sample_ts: null, error: null, info, next_retry_ts: null } } });
    render(<TimeSeriesChart node="noperm" title="noperm GPU temperature" series={[{ key: 'gpu0.temp_c', label: 'noperm' }]} format={(n) => `${n} °C`} range="live" legendValues="hover" thresholds={[{ value: 86, label: 'Slowdown 86 °C', tone: 'warn' }]} />);
    const legend = screen.getByRole('list', { name: 'noperm GPU temperature series' });
    expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['noperm—', 'Slowdown 86 °C']);
    expect(screen.getByText('No access')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Why is this not reported?' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /data table/ })).not.toBeInTheDocument();
  });

  it('marks a series the agent declares not reported in the legend, and still plots the others', () => {
    const reason = 'Install nvidia-ml-py to read NVIDIA GPU metrics';
    const info = { unsupported: [{ metric: 'mem.gpu', kind: 'dependency', reason }] } as unknown as NodeInfo;
    useCluster.setState({ nodes: { nonvml: { node_id: 'nonvml', url: '', status: 'online', since: 0, last_sample_ts: null, error: null, info, next_retry_ts: null } } });
    render(<TimeSeriesChart node="nonvml" title="Unified memory used" series={[{ key: 'mem.used', label: 'Used' }, { key: 'mem.gpu', label: 'GPU-allocated' }]} format={(n) => `${n} B`} range="live" />);
    const [used, gpu] = within(screen.getByRole('list', { name: 'Unified memory used series' })).getAllByRole('listitem');
    expect(gpu).toHaveTextContent('GPU-allocatedHelper tool missing');
    expect(within(gpu as HTMLElement).getByRole('button', { name: 'Why is this not reported?' })).toHaveAccessibleDescription(reason);
    expect(used).toHaveTextContent('Used—');
    expect(screen.getByRole('button', { name: 'Unified memory used: data table' })).toBeInTheDocument();
  });
});

describe('sharedYMax', () => {
  it('gives every chart of a group the highest visible value, and forgets a chart that has no data', () => {
    const a = {};
    const b = {};
    expect(sharedYMax('g', a, 40)).toBe(40);
    expect(sharedYMax('g', b, 18)).toBe(40);
    expect(sharedYMax('g', a, 12)).toBe(18);
    expect(sharedYMax('g', a, -Infinity)).toBe(18);
    expect(sharedYMax(undefined, a, 7)).toBe(7);
  });
});

describe('history chart whose refresh fails', () => {
  const NODE = 'rtest';
  const KEY = 'gpu0.util_pct';
  const fmt = (n: number) => `${n}%`;
  const now = 1_800_000_000;
  const resp = (v: number) => ({ node_id: NODE, resolution_s: 60, ts: [now - 120, now - 60], series: { [KEY]: [v, v] }, min: {}, max: {} });
  const chart = () => render(<TimeSeriesChart node={NODE} title="Utilisation" series={[{ key: KEY, label: 'Utilisation' }]} format={fmt} range="24h" />);
  const plotted = () => newest.plot?.data[1];
  const nextRefresh = async () => {
    historyCache.clear(); // the cached response has expired by the next refresh
    await act(async () => { await vi.advanceTimersByTimeAsync(historyRefreshMs('24h')); });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    historyCache.clear();
    useConnection.setState({ status: 'live', everLive: true });
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: { node_id: NODE, url: '', status: 'online', since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null } } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the plotted history and shows a quiet note instead of Retry, until a refresh succeeds', async () => {
    vi.spyOn(api, 'history').mockResolvedValueOnce(resp(40)).mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce(resp(70));
    const { container } = chart();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(plotted()).toEqual([40, 40]);

    await nextRefresh();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(container.querySelector('.tschart__plot--hidden')).toBeNull();
    expect(plotted()).toEqual([40, 40]);
    expect(screen.getByRole('button', { name: /Couldn’t refresh/ })).toBeInTheDocument();

    await nextRefresh();
    expect(plotted()).toEqual([70, 70]);
    expect(screen.queryByRole('button', { name: /Couldn’t refresh/ })).toBeNull();
  });

  it('keeps the history when the plot is rebuilt and the refetch fails', async () => {
    vi.spyOn(api, 'history').mockResolvedValueOnce(resp(40)).mockRejectedValueOnce(new Error('timed out'));
    const { rerender } = chart();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    historyCache.clear();
    rerender(<TimeSeriesChart node={NODE} title="Utilisation" series={[{ key: KEY, label: 'Utilisation' }]} format={fmt} range="24h" height={300} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(plotted()).toEqual([40, 40]);
    expect(screen.getByRole('img', { name: /Utilisation latest 40%/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Couldn’t refresh/ })).toBeInTheDocument();
  });

  it('offers Retry, not a note over an empty plot, when it returns to a range before the other range loaded', async () => {
    vi.spyOn(api, 'history')
      .mockResolvedValueOnce(resp(40))
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockRejectedValueOnce(new Error('timed out'));
    const at = (range: '24h' | '1h') => <TimeSeriesChart node={NODE} title="Utilisation" series={[{ key: KEY, label: 'Utilisation' }]} format={fmt} range={range} />;
    const { rerender } = render(at('24h'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(plotted()).toEqual([40, 40]);
    rerender(at('1h'));
    historyCache.clear();
    rerender(at('24h'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Couldn’t refresh/ })).toBeNull();
  });

  it('still offers Retry when the first load fails, with nothing to show', async () => {
    vi.spyOn(api, 'history').mockRejectedValue(new Error('timed out'));
    const { container } = chart();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(container.querySelector('.tschart__plot--hidden')).not.toBeNull();
  });
});

describe('M4 chart precision, yGroup sync, offline freeze, reduced-motion & table sync', () => {
  const NODE = 'm4test';
  const KEY = 'gpu0.util';
  const node = (status: NodeState['status']): NodeState => ({
    node_id: NODE, url: '', status, since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null,
  });

  beforeEach(() => {
    newest.all.length = 0;
    frames = [];
    framesRequested = 0;
    historyCache.clear();
    liveStore.removeNode(NODE);
    usePrefs.setState({ timeRange: 'live' });
    useConnection.setState({ status: 'live', everLive: true });
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: node('online') } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sets drag.dist = 6 and cancels active drag cleanly on Escape without zooming', () => {
    const store = new LiveStore(16, () => undefined);
    const { unmount } = render(
      <TimeSeriesChart node={NODE} title="Drag" series={[{ key: KEY, label: 'GPU' }]} format={String} range="live" store={store} />,
    );
    const plot = newest.plot;
    expect(plot?.opts.cursor.drag).toEqual({ x: true, y: false, setScale: true, dist: 6 });

    // Start dragging via cursor.bind.mousedown
    const uPlotFn = vi.fn();
    const downHandler = plot?.opts.cursor.bind.mousedown?.(plot, plot.over, uPlotFn);
    const upHandler = plot?.opts.cursor.bind.mouseup?.(plot, plot.over, uPlotFn);
    act(() => {
      downHandler?.(new MouseEvent('mousedown', { button: 0 }));
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(plot?.setSelectCalls).toContainEqual({ sel: { left: 0, width: 0, top: 0, height: 0 }, fireHook: false });
    act(() => {
      upHandler?.(new MouseEvent('mouseup', { button: 0 }));
    });
    expect(plot?.opts.cursor.drag.setScale).toBe(true);
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull();
    unmount();
  });

  it('yGroup syncs shrink and peer unmount via setScale(y) only, preserving sibling x zoom', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = Date.now() / 1000;
    const storeA = new LiveStore(16, () => undefined);
    const storeB = new LiveStore(16, () => undefined);
    storeA.seed({ node_id: 'na', resolution_s: 1, ts: [now - 2, now - 1], series: { [KEY]: [80, 80] }, min: {}, max: {} });
    storeA.flush();
    storeB.seed({ node_id: 'nb', resolution_s: 1, ts: [now - 2, now - 1], series: { [KEY]: [10, 20] }, min: {}, max: {} });
    storeB.flush();
    useCluster.setState({
      clockOffset: 0,
      nodes: { na: { ...node('online'), node_id: 'na' }, nb: { ...node('online'), node_id: 'nb' } },
    });

    const aView = render(<TimeSeriesChart node="na" title="A" series={[{ key: KEY, label: 'A' }]} format={String} range="live" yGroup="grp1" store={storeA} />);
    const bView = render(<TimeSeriesChart node="nb" title="B" series={[{ key: KEY, label: 'B' }]} format={String} range="live" yGroup="grp1" store={storeB} />);
    const plotA = newest.all[0];
    const plotB = newest.all[1];
    expect(plotA).toBeDefined();
    expect(plotB).toBeDefined();
    if (!plotA || !plotB) return;

    // Simulate user zooming chart B on x-axis
    const zoomedX = { min: now - 30, max: now - 10 };
    plotB.scales.x = zoomedX;
    plotB.setDataCalls.length = 0;
    plotB.setScaleCalls.length = 0;

    // Shrink A from 80 -> 10
    act(() => {
      plotA.setData([[now - 1], [10]], false);
    });
    await act(async () => { await Promise.resolve(); });

    // Sibling B must update y scale to 20 (own max), never call setData(..., true), and preserve zoomed x!
    expect(plotB.setScaleCalls.some((c) => c.key === 'y' && c.s.max === 20)).toBe(true);
    expect(plotB.setDataCalls.some((c) => c.resetScales === true)).toBe(false);
    expect(plotB.scales.x).toEqual(zoomedX);

    // Raise A to 95, then unmount A -> B must shrink back to 20 on unmount!
    act(() => {
      plotA.setData([[now], [95]], false);
    });
    await act(async () => { await Promise.resolve(); });
    expect(plotB.scales.y?.max).toBe(95);

    plotB.setScaleCalls.length = 0;
    aView.unmount();
    await act(async () => { await Promise.resolve(); });
    expect(plotB.setScaleCalls.some((c) => c.key === 'y' && c.s.max === 20)).toBe(true);
    expect(plotB.scales.x).toEqual(zoomedX);
    bView.unmount();
  });

  it('freezes live scroll and anchors right edge at store.lastTs(node) when offline (notNow)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const sampleTs = Date.now() / 1000 - 300;
    liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [sampleTs - 1, sampleTs], series: { [KEY]: [55, 65] }, min: {}, max: {} });
    liveStore.flush();
    useCluster.setState({ clockOffset: 0, nodes: { [NODE]: node('offline') } });

    render(<TimeSeriesChart node={NODE} title="Offline Freeze" series={[{ key: KEY, label: 'GPU' }]} format={(n) => `${n}%`} range="live" />);
    framesRequested = 0;
    for (let i = 0; i < 60; i++) {
      act(() => {
        vi.advanceTimersByTime(1000 / 60);
        const due = frames;
        frames = [];
        due.forEach((cb) => { cb(performance.now()); });
      });
    }
    // Right edge anchored at sampleTs, waveform visible (no "No data in this range"), and no scroll loop running
    expect(newest.plot?.scales.x?.max).toBeCloseTo(sampleTs, 3);
    expect(screen.queryByText('No data in this range')).toBeNull();
    expect(framesRequested).toBeLessThanOrEqual(1);
  });

  it('steps live scrolling at <= 1 Hz under prefers-reduced-motion: reduce', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const origMatchMedia = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('prefers-reduced-motion'),
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const now = Date.now() / 1000;
    liveStore.seed({ node_id: NODE, resolution_s: 1, ts: [now - 2, now - 1], series: { [KEY]: [20, 30] }, min: {}, max: {} });
    liveStore.flush();

    const { unmount } = render(<TimeSeriesChart node={NODE} title="Reduced Motion" series={[{ key: KEY, label: 'GPU' }]} format={String} range="live" />);
    framesRequested = 0;
    for (let i = 0; i < 60; i++) {
      act(() => {
        vi.advanceTimersByTime(1000 / 60);
        const due = frames;
        frames = [];
        due.forEach((cb) => { cb(performance.now()); });
      });
    }
    expect(framesRequested).toBeLessThanOrEqual(2);
    unmount();
    vi.stubGlobal('matchMedia', origMatchMedia);
  });

  it('syncs ChartDataTable on Reset zoom and history refresh without stale rows', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Math.floor(Date.now() / 1000);
    const r1 = { node_id: NODE, resolution_s: 60, ts: [now - 180, now - 120, now - 60], series: { [KEY]: [11, 22, 33] }, min: {}, max: {} };
    const r2 = { node_id: NODE, resolution_s: 60, ts: [now - 180, now - 120, now - 60], series: { [KEY]: [44, 55, 66] }, min: {}, max: {} };
    vi.spyOn(api, 'history').mockResolvedValueOnce(r1).mockResolvedValueOnce(r2);

    render(<TimeSeriesChart node={NODE} title="Table Sync" series={[{ key: KEY, label: 'GPU' }]} format={(n) => `${n}%`} range="24h" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Open table -> shows initial rows
    fireEvent.click(screen.getByRole('button', { name: 'Table Sync: data table' }));
    const table = () => within(screen.getByRole('table'));
    expect(table().getByText('11%')).toBeInTheDocument();
    expect(table().getByText('33%')).toBeInTheDocument();

    // Simulate zoom to middle point and click Reset zoom -> table restores full range
    const plot = newest.plot;
    expect(plot).toBeDefined();
    if (!plot) return;
    act(() => {
      plot.setScale('x', { min: now - 130, max: now - 110 });
      plot.select.width = 80;
      plot.opts.hooks.setSelect.forEach((h) => { h(plot); });
    });
    expect(table().queryByText('11%')).toBeNull();
    expect(table().getByText('22%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(table().getByText('11%')).toBeInTheDocument();
    expect(table().getByText('33%')).toBeInTheDocument();

    // Trigger history refresh -> table updates to r2 values
    historyCache.clear();
    await act(async () => { await vi.advanceTimersByTimeAsync(historyRefreshMs('24h')); });
    expect(table().getByText('44%')).toBeInTheDocument();
    expect(table().getByText('66%')).toBeInTheDocument();
    expect(table().queryByText('11%')).toBeNull();
  });

  it('matches legend swatch dash classes to seriesDash for gpu >= 8 and forced-colors', () => {
    const store = new LiveStore(16, () => undefined);
    const { container, unmount } = render(
      <TimeSeriesChart
        node={NODE}
        title="Extra GPUs"
        series={[
          { key: 'gpu9.util', label: 'GPU 9', gpu: 9 },
          { key: 'gpu8.util', label: 'GPU 8', gpu: 8 },
          { key: 'gpu11.util', label: 'GPU 11', gpu: 11 },
        ]}
        format={String}
        range="live"
        store={store}
      />,
    );
    const swatches = [...container.querySelectorAll<HTMLElement>('.tschart__legend-item .tschart__swatch')];
    // gpu 9 -> EXTRA_GPU_DASHES[1] ([2,3] -> dash-2), gpu 8 -> EXTRA_GPU_DASHES[0] ([6,4] -> dash-1), gpu 11 -> dash-4
    expect(swatches[0]?.className).toContain('tschart__swatch--dash-2');
    expect(swatches[1]?.className).toContain('tschart__swatch--dash-1');
    expect(swatches[2]?.className).toContain('tschart__swatch--dash-4');
    unmount();

    const origMatchMedia = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('forced-colors'),
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const fc = render(
      <TimeSeriesChart
        node={NODE}
        title="Forced Colors"
        series={[
          { key: 'cpu.util', label: 'CPU' },
          { key: 'mem.used', label: 'Mem' },
        ]}
        format={String}
        range="live"
        store={store}
      />,
    );
    const fcSwatches = [...fc.container.querySelectorAll<HTMLElement>('.tschart__legend-item .tschart__swatch')];
    expect(fcSwatches[0]?.className).not.toContain('tschart__swatch--dash-');
    expect(fcSwatches[1]?.className).toContain('tschart__swatch--dash-1');
    fc.unmount();
    vi.stubGlobal('matchMedia', origMatchMedia);
  });
});
