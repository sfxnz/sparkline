import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, benchApi } from '../../lib/api';
import type { BenchRun } from '../../lib/types';
import { MAX_RUNS, useBench } from '../../store/bench';
import { useConnection } from '../../store/connection';
import { MATMUL, result as measurement, run } from './fixtures';
import { useRun } from './hooks';
import { RunView } from './RunView';

vi.mock('./RunChart', () => ({ RunChart: () => null }));

const old = run({ id: 'old', created_ts: 1, series: { 'telemetry.power': [10, 15] } });
const newer = Array.from({ length: MAX_RUNS }, (_, i) => run({ id: `recent-${i}`, created_ts: i + 2 }));
const fill = () => { useBench.getState().upsertMany(newer); };
const open = () => renderHook((id) => useRun(id), { initialProps: old.id });

function pendingRun() {
  let resolve: (detail: BenchRun) => void = () => undefined;
  const promise = new Promise<BenchRun>((done) => { resolve = done; });
  return { promise, resolve };
}

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  useConnection.setState({ status: 'live' });
});

afterEach(() => {
  cleanup();
  useBench.setState({ runs: {}, trialSnapshots: {} });
  useConnection.setState(useConnection.getInitialState());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('saved benchmark details outside recent history', () => {
  it.each(['list', 'detail'])('keeps the full result when the %s request finishes first', async (first) => {
    const get = vi.spyOn(benchApi, 'run').mockResolvedValue(old);
    if (first === 'list') fill();
    const { result } = open();
    await tick();
    if (first === 'detail') act(fill);
    expect(result.current.run).toMatchObject(old);
    expect(useBench.getState().runs[old.id]).toBeUndefined();
    expect(Object.keys(useBench.getState().runs)).toHaveLength(MAX_RUNS);
    act(() => { useBench.getState().upsert(run({ id: 'unrelated' })); });
    await tick(30_000);
    expect(result.current.run).toMatchObject(old);
    expect(get).toHaveBeenCalledExactlyOnceWith(old.id);
  });

  it('receives a baseline change even when immediately evicted and can refetch the saved detail', async () => {
    fill();
    const changed = { ...old, baseline_for: true };
    const get = vi.spyOn(benchApi, 'run').mockResolvedValueOnce(old).mockResolvedValue(changed);
    const { result } = open();
    await tick();
    act(() => { useBench.getState().upsert({ ...changed, series: {} }); });
    expect(result.current.run).toMatchObject(changed);
    act(() => { result.current.refetch(); });
    expect(result.current.run).toMatchObject(changed);
    await tick(30_000);
    expect(result.current.run).toMatchObject(changed);
    expect(get).toHaveBeenCalledTimes(2);
    expect(useBench.getState().runs[old.id]).toBeUndefined();
  });

  it('updates the open detail after Set as baseline even when the response falls outside the list', async () => {
    const saved = { ...old, started_ts: null, results: [measurement({ metric: 'bf16', value: 89 })] };
    vi.spyOn(benchApi, 'catalog').mockResolvedValue([MATMUL]);
    vi.spyOn(benchApi, 'runs').mockResolvedValue(newer);
    const get = vi.spyOn(benchApi, 'run').mockResolvedValue(saved);
    const save = vi.spyOn(benchApi, 'setBaseline').mockResolvedValue({ ...saved, baseline_for: true });
    render(<RunView id={saved.id} />);
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Set as baseline' }));
    await tick();
    expect(save).toHaveBeenCalledExactlyOnceWith(saved.bench_id, saved.id);
    expect(screen.getByText('This run is the baseline')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set as baseline' })).toBeNull();
    expect(useBench.getState().runs[saved.id]).toBeUndefined();
    expect(get).toHaveBeenCalledOnce();
  });

  it('keeps a newer streamed baseline flag when a stale full response arrives', async () => {
    fill();
    const pending = pendingRun();
    vi.spyOn(benchApi, 'run').mockReturnValue(pending.promise);
    const { result } = open();
    act(() => { useBench.getState().upsert({ ...old, baseline_for: true, series: {} }); });
    pending.resolve(old);
    await tick();
    expect(result.current.run).toMatchObject({ ...old, baseline_for: true });
  });

  it('clears the detail on 404 and ignores a stale history result for that id', async () => {
    fill();
    const get = vi.spyOn(benchApi, 'run').mockResolvedValueOnce(old).mockRejectedValue(new ApiError('client', 404, 'gone'));
    const { result } = open();
    await tick();
    act(() => { result.current.refetch(); });
    await tick();
    act(() => { useBench.getState().upsertMany([old]); });
    await tick(30_000);
    expect(result.current.run).toBeUndefined();
    expect(result.current.gone).toBe(true);
    expect(result.current.missing?.message).toContain('no longer exists');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('ignores a late response when an evicted run is deleted during a refresh', async () => {
    fill();
    const pending = pendingRun();
    vi.spyOn(benchApi, 'run').mockResolvedValueOnce(old).mockReturnValue(pending.promise);
    const { result } = open();
    await tick();
    act(() => { result.current.refetch(); });
    act(() => { useBench.getState().remove(old.id); });
    pending.resolve(old);
    await tick();
    expect(result.current.run).toBeUndefined();
    expect(result.current.gone).toBe(true);
  });

  it('forgets the previous detail immediately on navigation and drops out-of-order results', async () => {
    fill();
    const pending = pendingRun();
    const other = { ...old, id: 'other' };
    const get = vi.spyOn(benchApi, 'run').mockResolvedValueOnce(old).mockReturnValueOnce(pending.promise).mockResolvedValue(other);
    const { result, rerender } = open();
    await tick();
    expect(result.current.run?.id).toBe(old.id);
    act(() => { result.current.refetch(); });
    rerender(other.id);
    expect(result.current.run).toBeUndefined();
    await tick();
    pending.resolve(old);
    await tick();
    expect(result.current.run?.id).toBe(other.id);
    get.mockResolvedValue(old);
    rerender(old.id);
    expect(result.current.run).toBeUndefined();
    await tick();
    expect(result.current.run?.id).toBe(old.id);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('preserves live progress, fetches final telemetry on stream completion and stops polling', async () => {
    const running = run({ id: old.id, status: 'running', progress: 0.2, finished_ts: null });
    const pending = pendingRun();
    const get = vi.spyOn(benchApi, 'run').mockReturnValueOnce(pending.promise).mockResolvedValue(old);
    const { result } = open();
    act(() => { useBench.getState().upsert({ ...running, progress: 0.8 }); });
    pending.resolve(running);
    await tick();
    expect(result.current.run?.progress).toBe(0.8);
    act(() => { useBench.getState().upsert({ ...old, series: {} }); });
    await tick(30_000);
    expect(result.current.run).toMatchObject(old);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not overlap slow polls and reads final telemetry if a completion overtakes the first GET', async () => {
    const pending = pendingRun();
    const get = vi.spyOn(benchApi, 'run').mockReturnValueOnce(pending.promise).mockResolvedValue(old);
    const { result } = open();
    await tick(12_000);
    expect(get).toHaveBeenCalledOnce();
    act(() => { useBench.getState().upsert({ ...old, series: {} }); });
    pending.resolve({ ...old, status: 'running', finished_ts: null, series: {} });
    await tick(30_000);
    expect(result.current.run).toMatchObject(old);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
