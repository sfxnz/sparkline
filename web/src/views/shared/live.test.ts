import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { api } from '../../lib/api';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { historyCache, historyRefreshMs } from '../../store/history';
import { LiveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { useRangeData } from '../node/parts/hooks';
import { useEnergyToday } from '../overview/hooks';
import { UpdatedAgo } from './UpdatedAgo';
import { joinSpanRefresh, lastKnown, lastKnownValue, notLive, spanPhrase, useRangeHistory, useSpanHistory } from './live';

describe('notLive', () => {
  it('is true for stale/offline/error nodes and whenever the console is lost', () => {
    expect(notLive('online', true)).toBe(false);
    expect(notLive('connecting', true)).toBe(false);
    expect(notLive('stale', true)).toBe(true);
    expect(notLive('offline', true)).toBe(true);
    expect(notLive('error', true)).toBe(true);
    expect(notLive('online', false)).toBe(true);
  });
});

describe('lastKnown', () => {
  it('returns the newest value of a key even after it stops being reported', () => {
    const store = new LiveStore(16, () => undefined);
    store.seed({ node_id: 'n', resolution_s: 1, ts: [1, 2, 3, 4], series: { 'disk.x.busy_pct': [10, 12, null, null], other: [1, 1, 1, 1] }, min: {}, max: {} });
    expect(lastKnown(store, 'n', 'disk.x.busy_pct')).toEqual({ value: 12, ts: 2 });
    expect(lastKnown(store, 'n', 'disk.x.busy_pct', 2)).toBeNull(); // only looks this far back
    expect(lastKnown(store, 'n', 'missing')).toBeNull();
    expect(lastKnown(store, 'nope', 'disk.x.busy_pct')).toBeNull();
  });

  it('lastKnownValue looks back past trailing gaps and sums several keys', () => {
    const store = new LiveStore(16, () => undefined);
    store.seed({ node_id: 'n', resolution_s: 1, ts: [1, 2, 3, 4], series: { 'net.a.rx_bps': [10, 20, null, null], 'net.b.rx_bps': [1, 2, 3, null] }, min: {}, max: {} });
    expect(lastKnownValue('n', 'net.a.rx_bps', store)).toBe(20);
    expect(lastKnownValue('n', ['net.a.rx_bps', 'net.b.rx_bps'], store)).toBe(23);
    expect(lastKnownValue('n', ['net.a.rx_bps', 'missing'], store)).toBeNull();
    expect(lastKnownValue('nope', 'net.a.rx_bps', store)).toBeNull();
  });
});

describe('spanPhrase', () => {
  const now = 1_800_000_000;
  it('uses the range wording when the data covers the range', () => {
    expect(spanPhrase('live', now - 900, now)).toBe('last 15 min');
    expect(spanPhrase('5m', now - 290, now)).toBe('last 5 min');
    expect(spanPhrase('1h', null, now)).toBe('last hour');
  });
  it('says the real span when the data is shorter (a console or agent that just started)', () => {
    expect(spanPhrase('live', now - 155, now)).toBe('last 3 min');
    expect(spanPhrase('5m', now - 88, now)).toBe('last 1 min');
    expect(spanPhrase('24h', now - 2 * 3600, now)).toMatch(/^since \d\d:\d\d$/);
  });
});

describe('energy since midnight', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is fetched once for the Overview total and the Thermals tab', async () => {
    const history = vi.spyOn(api, 'history').mockResolvedValue({ node_id: 'spark1', resolution_s: 60, ts: [1], series: { 'gpu0.energy_j': [1] }, min: {}, max: {} });
    renderHook(() => useEnergyToday(['spark1']));
    const thermals = renderHook(() => useSpanHistory('spark1', 'gpu0.energy_j', 'today'));
    await waitFor(() => { expect(thermals.result.current.state).toBe('ready'); });
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('is fetched anew after the history is cleared', async () => {
    const before = { node_id: 'spark2', resolution_s: 60, ts: [1], series: { 'gpu0.energy_j': [5] }, min: {}, max: {} };
    const after = { node_id: 'spark2', resolution_s: 60, ts: [], series: {}, min: {}, max: {} };
    const history = vi.spyOn(api, 'history').mockResolvedValueOnce(before).mockResolvedValue(after);
    renderHook(() => useEnergyToday(['spark2']));
    await waitFor(() => { expect(history).toHaveBeenCalledTimes(1); });
    historyCache.clear();
    const thermals = renderHook(() => useSpanHistory('spark2', 'gpu0.energy_j', 'today'));
    await waitFor(() => { expect(thermals.result.current.state).toBe('ready'); });
    expect(thermals.result.current).toEqual({ state: 'ready', data: after });
  });
});

describe('range figures whose refresh fails', () => {
  const resp = (node: string, v: number) => ({ node_id: node, resolution_s: 60, ts: [1, 2], series: { 'gpu0.energy_j': [v, v + 10] }, min: {}, max: {} });
  const refresh = async () => {
    historyCache.clear(); // the cached response has expired by the next refresh
    await act(async () => { await vi.advanceTimersByTimeAsync(historyRefreshMs('24h')); });
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    historyCache.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    usePrefs.setState({ timeRange: 'live' });
  });

  it('keep the last good history, marked as not refreshed, until a refresh succeeds', async () => {
    vi.spyOn(api, 'history').mockResolvedValueOnce(resp('r1', 5)).mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce(resp('r1', 7));
    const hist = renderHook(() => useRangeHistory('r1', ['gpu0.energy_j'], '24h'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(hist.result.current).toEqual({ state: 'ready', data: resp('r1', 5) });
    await refresh();
    expect(hist.result.current).toMatchObject({ state: 'refresh-failed', data: resp('r1', 5) });
    await refresh();
    expect(hist.result.current).toEqual({ state: 'ready', data: resp('r1', 7) });
  });

  it('keep the GPU tab range total instead of "unavailable", until a refresh succeeds', async () => {
    usePrefs.setState({ timeRange: '24h' });
    vi.spyOn(api, 'history').mockResolvedValueOnce(resp('r2', 5)).mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce(resp('r2', 7));
    const range = renderHook(() => useRangeData('r2', ['gpu0.energy_j']));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(range.result.current.data?.series['gpu0.energy_j']).toEqual([5, 15]);
    await refresh();
    expect(range.result.current.error).toBe(false);
    expect(range.result.current.data?.series['gpu0.energy_j']).toEqual([5, 15]);
    await refresh();
    expect(range.result.current.data?.series['gpu0.energy_j']).toEqual([7, 17]);
  });

  it('start over when the range changes and comes back before the other range loaded', async () => {
    usePrefs.setState({ timeRange: '24h' });
    vi.spyOn(api, 'history')
      .mockResolvedValueOnce(resp('r3', 5))
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockRejectedValueOnce(new Error('timed out'));
    const range = renderHook(() => useRangeData('r3', ['gpu0.energy_j']));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(range.result.current.data?.series['gpu0.energy_j']).toEqual([5, 15]);
    act(() => { usePrefs.setState({ timeRange: '1h' }); });
    historyCache.clear();
    act(() => { usePrefs.setState({ timeRange: '24h' }); });
    expect(range.result.current).toEqual({ range: '24h', data: null, error: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(range.result.current).toEqual({ range: '24h', data: null, error: true });
  });
});

describe('joinSpanRefresh recovery, offline energy 503 skip, and reactive UpdatedAgo', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useCluster.setState({ clockOffset: 0, order: [], nodes: {}, cluster: null });
    useConnection.setState({ status: 'connecting', everLive: false, retryAt: null, attempts: 0, lastError: null });
  });

  it('refreshes joinSpanRefresh subscribers on visibilitychange resume and connection recovery', () => {
    vi.useFakeTimers();
    useConnection.setState({ status: 'live', everLive: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const refresh = vi.fn();
    const stop = joinSpanRefresh('today', refresh);

    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(refresh).toHaveBeenCalledTimes(1);

    useConnection.setState({ status: 'offline', everLive: true, attempts: 1, lastError: 'socket', retryAt: null });
    useConnection.setState({ status: 'live', everLive: true, attempts: 0, lastError: null, retryAt: null });
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it('skips offline and error nodes in useEnergyToday without issuing history requests while listing them in empty', async () => {
    useCluster.setState({
      order: ['spark1', 'spark3'],
      nodes: {
        spark1: { node_id: 'spark1', url: 'http://spark1:9750', status: 'online', since: 0, last_sample_ts: 100, error: null, info: null, next_retry_ts: null },
        spark3: { node_id: 'spark3', url: 'http://spark3:9750', status: 'offline', since: 0, last_sample_ts: 100, error: null, info: null, next_retry_ts: null },
      },
    });
    const history = vi.spyOn(api, 'history').mockResolvedValue({
      node_id: 'spark1',
      resolution_s: 60,
      ts: [10, 20],
      series: { 'gpu0.energy_j': [1000, 3_601_000] },
      min: {},
      max: {},
    });

    const { result } = renderHook(() => useEnergyToday(['spark1', 'spark3']));
    await waitFor(() => { expect(result.current.loading).toBe(false); });
    expect(history).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledWith('spark1', ['gpu0.energy_j'], expect.any(Number), expect.any(Number), 600);
    expect(result.current.empty).toEqual(['spark3']);
    expect(result.current.missing).toEqual([]);
  });

  it('UpdatedAgo subscribes reactively to cluster clockOffset', () => {
    const nowSec = 1_700_000_000;
    vi.useFakeTimers({ now: nowSec * 1000 });
    useCluster.setState({ clockOffset: 0 });
    render(createElement(UpdatedAgo, { ts: nowSec - 10 }));
    expect(screen.getByText(/Updated 10\s*s ago/)).toBeInTheDocument();

    act(() => {
      useCluster.setState({ clockOffset: 50 });
    });
    expect(screen.getByText(/Updated 1\s*min ago/)).toBeInTheDocument();
  });
});
