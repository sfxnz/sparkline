import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import gb10Info from '../../test/fixtures/platforms/gb10/info.json';
import type { ConsoleSettings, NodeInfo } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { liveStore } from '../../store/live';
import { run } from './fixtures';
import type { ChartSeries, Marker } from './RunChart';
import { RunTelemetry } from './RunTelemetry';

interface Shown {
  title: string;
  series: readonly ChartSeries[];
  xRange: readonly [number, number];
  markers: readonly Marker[];
  loading?: boolean;
}
const shown = new Map<string, Shown>();
vi.mock('./RunChart', () => ({
  RunChart: (p: Shown) => {
    shown.set(p.title, p);
    return null;
  },
}));

const SPARK1 = gb10Info as unknown as NodeInfo;
const T0 = 1_759_750_000;
const READ = [1e9, 2e9, 1e9];
const asked: string[][] = [];

beforeEach(() => {
  shown.clear();
  asked.length = 0;
  useCluster.setState({ cluster: null, order: [], nodes: {}, clockOffset: 0 });
  liveStore.removeNode('spark1');
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const keys = (new URLSearchParams(url.split('?')[1]).get('keys') ?? '').split(',').filter(Boolean);
      asked.push(keys);
      const body = { node_id: 'spark1', resolution_s: 30, ts: [T0, T0 + 30, T0 + 60], series: Object.fromEntries(keys.map((k) => [k, READ])), min: {}, max: {} };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const hello = () => {
  act(() => {
    useCluster.getState().setHello({
      nodes: [{ node_id: 'spark1', url: '', status: 'online', since: 0, last_sample_ts: null, error: null, info: SPARK1, next_retry_ts: null }],
      settings: {} as ConsoleSettings,
      demo: true,
      version: '',
      server_time: Date.now() / 1000,
    });
  });
};

it('skips chart renders between ETA steps and updates all four axes when the projection changes', () => {
  vi.useFakeTimers({ now: (T0 + 30) * 1000 });
  try {
    const snapshot = (progress: number) => {
      const live = run({
        id: 'inference', status: 'running', bench_id: 'llm-inference', nodes: ['spark1'],
        gpu_index: { spark1: 0 }, progress, started_ts: T0, finished_ts: null,
      });
      return <RunTelemetry run={live} category="compute" estimate={60} />;
    };
    const view = render(snapshot(0.5));
    const initial = shown.get('GPU utilisation');
    expect(initial?.xRange).toEqual([T0 - 30, T0 + 70]);
    shown.clear();
    view.rerender(snapshot(0.51));
    expect(shown.size).toBe(0);
    view.rerender(snapshot(0.75));
    expect(shown.size).toBe(4);
    for (const chart of shown.values()) expect(chart.xRange).toEqual([T0 - 30, T0 + 50]);
    expect(shown.get('GPU utilisation')?.series).toBe(initial?.series);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes telemetry on the sample clock and target changes, independent of stream progress', () => {
  vi.useFakeTimers();
  try {
    const live = (progress: number, gpu = 0) => run({
      id: 'inference', status: 'running', bench_id: 'llm-inference', nodes: ['spark1'],
      gpu_index: { spark1: gpu }, progress, started_ts: T0, finished_ts: null,
    });
    const series = () => shown.get('GPU utilisation')?.series;
    const view = render(<RunTelemetry run={live(0.1)} category="compute" expected={60} />);
    const initial = series();
    expect(initial?.[0]?.label).toBe('spark1');
    view.rerender(<RunTelemetry run={live(0.2)} category="compute" expected={60} />);
    expect(series()).toBe(initial);
    act(() => { vi.advanceTimersByTime(1100); });
    const tick = series();
    expect(tick).not.toBe(initial);
    view.rerender(<RunTelemetry run={live(0.3, 1)} category="compute" expected={60} />);
    expect(series()).not.toBe(tick);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it('updates markers when a queued run starts and switches to recorded telemetry on completion', () => {
  const queued = run({ id: 'inference', status: 'queued', bench_id: 'llm-inference', created_ts: T0, started_ts: null, finished_ts: null });
  const chart = () => shown.get('GPU utilisation');
  const view = render(<RunTelemetry run={queued} category="compute" expected={60} />);
  const samples = chart()?.series;
  expect(chart()?.markers).toEqual([]);

  const live = run({ ...queued, status: 'running', started_ts: T0 });
  view.rerender(<RunTelemetry run={live} category="compute" expected={60} />);
  expect(chart()?.series).toBe(samples);
  expect(chart()?.markers).toEqual([{ ts: T0, label: 'Start' }]);

  const done = run({ ...live, status: 'succeeded', finished_ts: T0 + 60, series: { 'telemetry.spark1.util': [4, 90] } });
  view.rerender(<RunTelemetry run={done} category="compute" expected={60} />);
  expect(chart()?.markers).toEqual([{ ts: T0, label: 'Start' }, { ts: T0 + 60, label: 'Done' }]);
  expect(chart()?.series[0]?.values).toEqual([4, 90]);
  expect(asked).toHaveLength(0);
});

describe('telemetry of a finished run opened before the console has sent its nodes', () => {
  const fio = run({ id: 'fio', bench_id: 'storage-fio', nodes: ['spark1'], started_ts: T0, finished_ts: T0 + 60 });
  const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

  it('shows the charts loading, not empty, until the node is known', async () => {
    render(<RunTelemetry run={fio} category="storage" expected={60} />);
    await settled();
    expect([...shown.values()].map((c) => [c.title, c.loading])).toEqual([['Disk read', true], ['Disk write', true], ['Disk busy', true]]);
  });

  it("asks the history for the node's disks once it is known, and charts them", async () => {
    render(<RunTelemetry run={fio} category="storage" expected={60} />);
    await settled();
    hello();
    await waitFor(() => { expect(shown.get('Disk read')?.series[0]?.values).toEqual(READ); });
    expect([...shown.values()].map((c) => c.loading)).toEqual([false, false, false]);
    expect(asked.at(-1)).toEqual(['disk.nvme0n1.read_bps', 'disk.nvme0n1.write_bps', 'disk.nvme0n1.busy_pct']);
  });
});
