import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, benchApi } from '../../../lib/api';
import type { BenchRun, Problem } from '../../../lib/types';
import { useBench } from '../../../store/bench';
import { useConnection } from '../../../store/connection';
import { stopSession } from '../../../store/session';
import { result as measurement } from '../fixtures';
import { llmLevels, type ParamValues } from '../model';
import { llmRun, nodeState } from '../streams/fixtures';
import { useCodingSequence } from './useCodingSequence';

const node = 'spark1';
const job = (prompt_tokens: number, concurrency = 4) => ({
  base_url: 'http://127.0.0.1:8000', api: 'chat', model: 'qwen', requests: 2, max_tokens: 512,
  sweep: true, prompt_tokens, concurrency,
});
const jobs = [job(4096), job(16384, 2), job(65536, 1), job(262144, 1)];
const plan = jobs.slice(0, 2);
const error: Problem = { message: 'The server rejected the prompt', cause: 'Context full', fix: 'Try fewer tokens.' };
const running = (i = 0) => llmRun({ id: `r${i}`, params: jobs[i] });

type Fields = Record<string, unknown>;

function saved(i = 0, extras: Fields = {}, row: Fields | ((level: number) => Fields) = {}) {
  const params = jobs[i];
  if (!params) throw new Error('Invalid test index');
  const run = running(i);
  const levels = llmLevels(params.concurrency, true).map((level) => {
    const requests = Math.max(level, params.requests);
    return { level, requests, ok: requests, failed: 0, ttft_p95_ms: 700, decode_tok_s_p10: 24,
      ...(typeof row === 'function' ? row(level) : row) };
  });
  return llmRun({
    ...run, status: 'succeeded', progress: 1, finished_ts: 1759750092,
    results: levels.map(({ level, requests }) => measurement({
      metric: `ttft_p95_ms_c${level}`, value: 700,
      extras: { model: 'qwen', engine: 'vLLM', level, requests, failed: 0, ...extras },
    })),
    node_states: { [node]: nodeState({ run_id: run.id, status: 'succeeded', detail: { llm: { levels } } }) },
  });
}

function pending() {
  let resolve: (run: BenchRun) => void = () => undefined;
  const promise = new Promise<BenchRun>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const create = vi.spyOn(benchApi, 'create').mockImplementation(({ params }) =>
    Promise.resolve(running(jobs.findIndex(({ prompt_tokens }) => prompt_tokens === params.prompt_tokens))));
  const read = vi.spyOn(benchApi, 'run').mockImplementation((id) => Promise.resolve(saved(Number(id.slice(1)))));
  const cancel = vi.spyOn(benchApi, 'cancel').mockResolvedValue(undefined);
  const view = renderHook(useCodingSequence, { wrapper: StrictMode });
  const start = (rows: readonly ParamValues[] = plan, guard?: Parameters<typeof view.result.current.start>[2]) => {
    act(() => { view.result.current.start(node, rows, guard); });
  };
  const stop = () => { act(() => { view.result.current.stop(); }); };
  const reset = () => { act(() => { view.result.current.reset(); }); };
  return { ...view, create, read, cancel, start, stop, reset };
}

const frame = (run: BenchRun) => { act(() => { useBench.getState().upsert(run); }); };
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

describe('confirmed coding sweeps', () => {
  it('runs an immutable plan once, in order, including a one-stream sweep and upgraded context limits', async () => {
    const { create, read, result, start, reset, rerender } = setup();
    expect(result.current.state.phase).toBe('idle');
    const input = structuredClone(jobs);
    start(input);
    start();
    reset();
    rerender();
    expect(result.current.state).toMatchObject({ phase: 'starting', index: 0, runs: [] });
    input.splice(1);
    await tick();
    expect(result.current.state).toMatchObject({ phase: 'running', runs: [running()] });
    for (const [i, params] of jobs.entries()) {
      expect(create).toHaveBeenCalledTimes(i + 1);
      expect(create).toHaveBeenNthCalledWith(i + 1, { bench_id: 'llm-inference', nodes: [node], params, confirm: true });
      expect(result.current.state.index).toBe(i);
      await tick(2000);
      expect(read).toHaveBeenNthCalledWith(i + 1, `r${i}`);
    }
    expect(result.current.state).toMatchObject({ phase: 'complete', index: 3, runs: jobs.map((_, i) => saved(i)) });
    expect(Object.keys(useBench.getState().runs)).toEqual(['r0', 'r1', 'r2', 'r3']);
    reset();
    expect(result.current.state).toEqual({ phase: 'idle', index: 0, runs: [] });
    await tick(20_000);
    expect(create).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('displays socket progress, never regresses or advances from a stale GET, and keeps one read in flight', async () => {
    const { result, create, read, start } = setup();
    const deferred = pending();
    read.mockReturnValueOnce(deferred.promise);
    start();
    await tick();
    frame({ ...running(), progress: 0.9 });
    expect(result.current.state.runs[0]?.progress).toBe(0.9);
    await tick(1999);
    expect(read).not.toHaveBeenCalled();
    await tick(1);
    frame(saved());
    await tick(12_000);
    expect(read).toHaveBeenCalledOnce();
    deferred.resolve(running());
    await tick();
    expect(result.current.state.runs[0]).toMatchObject({ status: 'succeeded', progress: 1 });
    expect(create).toHaveBeenCalledOnce();
    await tick(2000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.current.state.index).toBe(1);
  });

  it('requires full detail when the start response is already terminal and accepts older measurements', async () => {
    const { result, create, read, start } = setup();
    create.mockResolvedValueOnce({ ...saved(), node_states: {} });
    start(jobs.slice(0, 1));
    await tick();
    expect(read).toHaveBeenCalledExactlyOnceWith('r0');
    expect(result.current.state).toMatchObject({ phase: 'complete', index: 0, runs: [saved()] });
  });

  it.each(['level', 'result'])('checks the output reserve against a reported %s context limit before the next POST', async (source) => {
    const { result, read, start, create } = setup();
    const limit = { served_context_tokens: 16384 };
    const run = source === 'level' ? saved(0, {}, limit) : saved(0, limit);
    read.mockResolvedValueOnce(run);
    start();
    await tick(20_000);
    expect(create).toHaveBeenCalledOnce();
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 0, runs: [run] });
    expect(result.current.state.problem?.cause).toContain('16,384-token context window');
  });

  it('allows an exact fit and remembers the earlier limit if the next sweep omits it', async () => {
    const { result, read, start, create } = setup();
    const limit = { served_context_tokens: 16384 + 512 };
    read.mockResolvedValueOnce(saved(0, limit, limit));
    start(jobs);
    await tick(20_000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 1 });
    expect(result.current.state.problem?.cause).toContain('16,896-token context window');
  });

  it('accepts complete samples from the same response model behind an explicit alias', async () => {
    const { result, read, start } = setup();
    const extras = { response_model: 'revision1', served_context_tokens: 131072, decode_samples: 2 };
    const row = { served_context_tokens: 131072, decode_samples: 2, prompt_tokens_source: 'usage' };
    const first = saved(1, extras, row);
    const second = saved(2, extras, row);
    read.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    start(jobs.slice(1, 3));
    await tick(20_000);
    expect(result.current.state).toMatchObject({ phase: 'complete', runs: [first, second] });
  });

  it('keeps current and previous runs when a request alias resolves to a different response model', async () => {
    const { result, read, start, create } = setup();
    read.mockResolvedValueOnce(saved(0, { response_model: 'revision1' }))
      .mockResolvedValueOnce(saved(1, { response_model: 'revision2' }));
    start(jobs);
    await tick(20_000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 1 });
    expect(result.current.state.runs.map((r) => r.id)).toEqual(['r0', 'r1']);
    expect(result.current.state.problem?.cause).toContain('model');
  });

  it.each([
    ['partial failure', saved(0, {}, { failed: 1, ok: 1 })],
    ['failed request in results', saved(0, { failed: 1 })],
    ['missing request counts', saved(0, {}, { requests: null })],
    ['missing decode', saved(0, {}, { decode_tok_s_p10: null })],
    ['missing latency', saved(0, {}, { ttft_p95_ms: null })],
    ['no samples', saved(0, {}, { decode_samples: 0 })],
    ['partial decode samples', saved(0, {}, { decode_samples: 1 })],
    ['partial result samples', saved(0, { decode_samples: 1 })],
    ['missing detail', { ...saved(), node_states: {} }],
    ['partial measurements', { ...saved(), results: saved().results.slice(1) }],
    ['mismatched request counts', saved(0, { requests: 11 })],
    ['mismatched levels', saved(0, { concurrency: 3 })],
    ['conflicting context limits', saved(0, { served_context_tokens: 32000 }, { served_context_tokens: 64000 })],
    ['missing model', { ...saved(), results: [] }],
    ['different model', saved(0, { model: 'different' })],
    ['inconsistent replies', saved(0, { response_model_inconsistent: true })],
    ['failed coverage', { ...saved(), metadata: { inference_coverage: { successful: 4, planned: 8 } } }],
    ['agent failure', { ...saved(), status: 'failed' as const, error }],
  ] satisfies [string, BenchRun][])('halts and keeps the result on %s', async (_, run) => {
    const { result, create, read, start, cancel } = setup();
    read.mockResolvedValueOnce(run);
    start();
    await tick(20_000);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 0, runs: [run] });
    expect(result.current.state.problem).toBeTruthy();
    expect(create).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([
    [], Array.from({ length: 5 }, (_, i) => job(1024 + i)), [job(262145)], [job(16, 0)],
    [job(16), job(16)], [{ ...job(16), model: '' }], [{ ...job(16), sweep: false }],
    [job(16), { ...job(17), model: 'other' }], [job(16), { ...job(17), requests: 4 }],
  ].map((rows) => ({ rows })))('rejects an invalid plan before any requests ($#)', ({ rows }) => {
    const { start, create, result } = setup();
    start(rows);
    expect(result.current.state.phase).toBe('failed');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('confirmed context windows and live serving identity', () => {
  const windows = [8192, 20480] as const;

  it.each([
    [], [8192], [8192, 20480, 32768], [4607, 20480], [8192, 16895], [8192, NaN],
    [8192, 20480.5], [8192, Number.MAX_SAFE_INTEGER + 1], new Array<number>(2),
  ].map((values) => ({ values })))('blocks an incomplete or undersized window plan before any traffic ($#)', ({ values }) => {
    const { start, create, read, result } = setup();
    start(plan, { current: () => true, windows: values });
    expect(result.current.state).toMatchObject({ phase: 'failed', runs: [] });
    expect(result.current.state.problem?.cause).toContain('context window');
    expect(create).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the reviewed full reply reserve even when edited and the short decode sample would fit', async () => {
    const { start, create, read, result } = setup();
    const reviewed = [...windows];
    const first = saved(0, { served_context_tokens: 20479 });
    read.mockResolvedValueOnce(first);
    start(plan, { current: () => true, windows: reviewed });
    reviewed.splice(1);
    await tick(20_000);
    expect(create).toHaveBeenCalledOnce();
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 0, runs: [first] });
    expect(result.current.state.problem?.cause).toContain('20,480 tokens');
    expect(result.current.state.problem?.cause).toContain('20,479-token context window');
  });

  it('allows an exact fit and checks the current target only at each start and final verification', async () => {
    const { start, create, read, result } = setup();
    const current = vi.fn(() => true);
    read.mockResolvedValueOnce(running()).mockResolvedValueOnce(saved(0, {}, { served_context_tokens: 20480 }));
    start(plan, { windows, current });
    await tick(2000);
    expect(current).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    await tick(2000);
    expect(current).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(2);
    await tick(2000);
    expect(current).toHaveBeenCalledTimes(3);
    expect(result.current.state.phase).toBe('complete');
  });

  it('requires a new confirmation if the recipe disappeared between review and start', async () => {
    const { start, create, result, reset } = setup();
    const current = vi.fn(() => false);
    start(plan, { windows, current });
    expect(result.current.state).toMatchObject({ phase: 'failed', runs: [] });
    expect(result.current.state.problem?.cause).toContain('model server');
    current.mockReturnValue(true);
    start(plan, { windows, current });
    expect(create).not.toHaveBeenCalled();
    reset();
    start(plan, { windows, current });
    await tick();
    expect(create).toHaveBeenCalledOnce();
    expect(result.current.state.phase).toBe('running');
  });

  it.each(['next start', 'final verdict'])('blocks the %s if a recipe changes while the full result is pending', async (point) => {
    const { start, create, read, result, cancel, rerender } = setup();
    const deferred = pending();
    const current = vi.fn(() => true);
    const count = point === 'next start' ? 2 : 1;
    const guard = { current, windows: windows.slice(0, count) };
    read.mockReturnValueOnce(deferred.promise);
    start(plan.slice(0, count), guard);
    await tick(2000);
    frame(saved());
    current.mockReturnValue(false);
    guard.current = vi.fn(() => true); // A replacement selection cannot authorize the original plan.
    rerender();
    deferred.resolve(saved());
    await tick(20_000);
    expect(current).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'failed', runs: [saved()] });
    expect(result.current.state.problem?.cause).toContain('model server');
    expect(useBench.getState().runs.r0?.status).toBe('succeeded');
  });

  it.each(['stop', 'pagehide', 'unmount'])('ignores a stale confirmation after %s and a recipe refresh', async (reason) => {
    const { start, stop, create, cancel, unmount, result } = setup();
    const current = vi.fn(() => true);
    const confirm = () => { start(plan, { windows, current }); };
    const deferred = pending();
    create.mockReturnValueOnce(deferred.promise);
    confirm();
    current.mockReturnValue(false);
    if (reason === 'stop') stop();
    else if (reason === 'pagehide') act(() => { window.dispatchEvent(new Event('pagehide')); });
    else unmount();
    deferred.resolve(running());
    await tick(10_000);
    current.mockReturnValue(true);
    confirm();
    await tick(10_000);
    expect(create).toHaveBeenCalledOnce();
    expect(current).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledTimes(reason === 'stop' ? 1 : 0);
    if (reason !== 'unmount') expect(result.current.state.phase).toBe('stopped');
  });

  it.each(['stop', 'pagehide'])('does not send another start if %s interrupts a recipe recheck', async (reason) => {
    const { start, create, cancel, result } = setup();
    const current = vi.fn().mockReturnValueOnce(true).mockImplementationOnce(() => {
      if (reason === 'stop') result.current.stop();
      else window.dispatchEvent(new Event('pagehide'));
      return true;
    });
    start(plan, { windows, current });
    await tick(20_000);
    expect(create).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'stopped', runs: [saved()] });
  });
});

describe('confirmed startup settings for packed caches', () => {
  const exact = { served_context_tokens: 500_000 };
  const stale = { served_context_tokens: 499_999 };
  const guard = () => ({
    current: vi.fn(() => true), windows: [131_072, 262_144], expectedBoot: { engine: 'vLLM', context: 500_000 },
  });

  function oneChangedResult(patch: Fields) {
    const run = saved(0, exact, exact);
    const second = run.results[1];
    if (!second) throw Error('Missing second measurement');
    Object.assign(second.extras, patch);
    return run;
  }

  const wave = (prompt: number, streams: number) => ({
    ...job(prompt, streams), requests: 1, sweep: false, model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
  });
  const small = wave(120_832, 8);
  const large = wave(251_904, 6);
  function direct(i: number, params: typeof small, level = params.concurrency, reported = exact) {
    const id = 'r' + String(i);
    const row = {
      level, requests: level, ok: level, failed: 0, decode_samples: level, ttft_p95_ms: 900, decode_tok_s_p10: 22, ...exact,
    };
    const extras = { model: params.model, engine: 'vLLM', level, requests: level, failed: 0, ...reported };
    return llmRun({
      id, status: 'succeeded', params,
      node_states: { [node]: nodeState({ run_id: id, status: 'succeeded', detail: { llm: { levels: [row] } } }) },
      results: [measurement({ metric: 'ttft_p95_ms', value: 900, extras })],
    });
  }

  it('runs only the selected waves at 128K and 256K with one request per stream', async () => {
    const { start, create, read, result, cancel } = setup();
    const first = direct(0, small);
    const second = direct(1, large);
    create.mockResolvedValueOnce({ ...running(0), params: small }).mockResolvedValueOnce({ ...running(1), params: large });
    read.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    start([small, large], guard());
    await tick(20_000);
    expect(create.mock.calls.map(([body]) => body.params)).toEqual([small, large]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current.state).toMatchObject({ phase: 'complete', runs: [first, second] });
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong stream count', direct(0, small, 4)],
    ['changed startup limit', direct(0, small, 8, stale)],
  ] satisfies [string, BenchRun][])('blocks a second direct wave after a %s', async (_, run) => {
    const { start, create, read, result, cancel } = setup();
    create.mockResolvedValueOnce({ ...running(), params: small });
    read.mockResolvedValueOnce(run);
    start([small, large], guard());
    await tick(20_000);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 0, runs: [run] });
    expect(create).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('advances and completes with fresh matching rows and request metrics, ignoring unrelated telemetry', async () => {
    const { start, create, read, result, cancel } = setup();
    const first = saved(0, { ...exact, engine: 'VLLM', response_model: 'qwen' }, exact);
    first.results.push(measurement({ metric: 'telemetry.power_w', value: 77 }));
    const final = saved(1, exact, exact);
    read.mockResolvedValueOnce(first).mockResolvedValueOnce(final);
    const reviewed = guard();
    start(plan, reviewed);
    reviewed.expectedBoot.context = 262_144;
    reviewed.expectedBoot.engine = 'changed';
    await tick(2000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.current.state).toMatchObject({ phase: 'running', index: 1, runs: [first, running(1)] });
    await tick(2000);
    expect(result.current.state).toMatchObject({ phase: 'complete', index: 1, runs: [first, final] });
    expect(reviewed.current).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([
    ['a smaller limit that still covers both windows', saved(0, stale, stale)],
    ['a larger limit', saved(0, { served_context_tokens: 500_001 }, { served_context_tokens: 500_001 })],
    ['missing context everywhere', saved()],
    ['one missing level limit', saved(0, exact, (level) => level === 2 ? {} : exact)],
    ['one stale level limit', saved(0, exact, (level) => level === 2 ? stale : exact)],
    ['one missing result limit', oneChangedResult({ served_context_tokens: undefined })],
    ['one stale result limit', oneChangedResult(stale)],
    ['one result with an untyped limit', oneChangedResult({ served_context_tokens: '500000' })],
    ['missing engine', saved(0, { ...exact, engine: undefined }, exact)],
    ['one missing engine', oneChangedResult({ engine: undefined })],
    ['another engine', saved(0, { ...exact, engine: 'llama.cpp' }, exact)],
    ['a consistent response alias', saved(0, { ...exact, response_model: 'other' }, exact)],
  ] satisfies [string, BenchRun][])('withholds the next start for %s', async (_, run) => {
    const { start, create, read, result, cancel } = setup();
    read.mockResolvedValueOnce(run);
    start(plan, guard());
    await tick(20_000);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 0, runs: [run] });
    expect(result.current.state.problem?.cause).toContain('startup settings');
    expect(create).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith('r0');
    expect(cancel).not.toHaveBeenCalled();
  });

  it.each([['stale', stale], ['missing', {}]])('withholds the final verdict for %s startup evidence even after a valid socket frame', async (_, evidence) => {
    const { start, create, read, result, cancel } = setup();
    const first = saved(0, exact, exact);
    const final = saved(1, evidence, evidence);
    read.mockResolvedValueOnce(first).mockResolvedValueOnce(final);
    start(plan, guard());
    await tick(2000);
    frame(saved(1, exact, exact));
    expect(result.current.state.phase).toBe('running');
    await tick(20_000);
    expect(result.current.state).toMatchObject({ phase: 'failed', index: 1, runs: [first, final] });
    expect(result.current.state.problem?.cause).toContain('startup settings');
    expect(create).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('stopping and losing a sequence', () => {
  it.each([true, false])('latches Stop while creating, including after leaving the view (%s)', async (leave) => {
    const { start, stop, reset, result, create, cancel, read, unmount } = setup();
    const deferred = pending();
    create.mockReturnValueOnce(deferred.promise);
    start();
    stop();
    stop();
    reset();
    start();
    expect(result.current.state.phase).toBe('stopping');
    expect(cancel).not.toHaveBeenCalled();
    if (leave) unmount();
    deferred.resolve(running());
    await tick(20_000);
    expect(cancel).toHaveBeenCalledExactlyOnceWith('r0');
    expect(create).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(leave ? 0 : 1);
    if (!leave) expect(result.current.state.phase).toBe('stopped');
  });

  it('stops the second job exactly once even if its pending detail read reports success', async () => {
    const { start, stop, result, create, cancel, read } = setup();
    const deferred = pending();
    read.mockResolvedValueOnce(saved()).mockReturnValueOnce(deferred.promise);
    start(jobs);
    await tick(4000);
    stop();
    stop();
    expect(cancel).toHaveBeenCalledExactlyOnceWith('r1');
    expect(result.current.state.phase).toBe('stopping');
    deferred.resolve(saved(1));
    await tick(30_000);
    expect(result.current.state).toMatchObject({ phase: 'stopped', index: 1, runs: [saved(), saved(1)] });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not issue another cancel when completion overtakes the create response', async () => {
    const { start, stop, result, create, cancel, read } = setup();
    const deferred = pending();
    create.mockReturnValueOnce(deferred.promise);
    const cancelled = { ...saved(), status: 'cancelled' as const };
    read.mockResolvedValueOnce(cancelled);
    start();
    frame(cancelled);
    stop();
    deferred.resolve(running());
    await tick(10_000);
    expect(cancel).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
    expect(result.current.state).toMatchObject({ phase: 'stopped', runs: [cancelled] });
  });

  it('stops on cancellation from another tab without sending another cancel', async () => {
    const { start, result, create, cancel, read } = setup();
    read.mockResolvedValueOnce({ ...saved(), status: 'cancelled' });
    start();
    await tick(20_000);
    expect(create).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe('stopped');
  });

  it('never cancels a mismatched create response', async () => {
    const { start, stop, result, create, cancel } = setup();
    create.mockResolvedValueOnce({ ...running(), nodes: ['other'] });
    start();
    stop();
    await tick();
    expect(cancel).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'failed', runs: [] });
  });

  it.each(['create', 'conflict', 'read', 'cancel', 'wrongId', 'wrongParams', 'deleted'])('does not retry after %s', async (failure) => {
    const { start, stop, result, create, cancel, read } = setup();
    const timeout = new ApiError('unreachable', 0, 'Timed out');
    if (failure === 'create') create.mockRejectedValueOnce(timeout);
    if (failure === 'conflict') create.mockRejectedValueOnce(new ApiError('client', 409, 'Node busy', JSON.stringify({ problem: error })));
    if (failure === 'read') read.mockRejectedValueOnce(timeout);
    if (failure === 'wrongId') read.mockResolvedValueOnce({ ...saved(), id: 'other' });
    if (failure === 'wrongParams') read.mockResolvedValueOnce({ ...saved(), params: job(123) });
    if (failure === 'cancel') cancel.mockRejectedValueOnce(timeout);
    start();
    await tick();
    if (failure === 'cancel') stop();
    if (failure === 'deleted') act(() => { useBench.getState().remove('r0'); });
    await tick(30_000);
    expect(result.current.state.phase).toBe('failed');
    if (failure === 'conflict') expect(result.current.state.problem).toEqual(error);
    if (['create', 'read', 'cancel'].includes(failure)) {
      expect(result.current.state.problem?.fix).toContain('benchmark history');
    }
    expect(create).toHaveBeenCalledOnce();
    expect(read.mock.calls.length).toBeLessThanOrEqual(1);
    expect(cancel).toHaveBeenCalledTimes(failure === 'cancel' ? 1 : 0);
  });

  it.each(['disconnect', 'session', 'pagehide', 'unmount'])('ignores late reads on %s and never resumes', async (why) => {
    const { start, unmount, create, read, result, cancel } = setup();
    const deferred = pending();
    read.mockReturnValueOnce(deferred.promise);
    start();
    await tick(2000);
    if (why === 'unmount') unmount();
    else {
      act(() => {
        if (why === 'session') stopSession();
        else if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'));
        else useConnection.setState({ status: 'reconnecting' });
        useConnection.setState({ status: 'live' });
      });
      expect(result.current.state).toMatchObject({ phase: 'stopped', runs: [running()] });
    }
    const fresh = renderHook(useCodingSequence);
    deferred.resolve(saved());
    await tick(20_000);
    expect(create).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(fresh.result.current.state.phase).toBe('idle');
    expect(useBench.getState().runs.r0?.status).toBe('running');
  });

  it('rejects a start while offline and ignores a late response from a disconnected sequence after reset', async () => {
    const { start, reset, create, read, result, cancel } = setup();
    useConnection.setState({ status: 'offline' });
    start();
    expect(create).not.toHaveBeenCalled();
    useConnection.setState({ status: 'live' });
    const deferred = pending();
    create.mockReturnValueOnce(deferred.promise);
    start();
    act(() => { useConnection.setState({ status: 'offline' }); });
    useConnection.setState({ status: 'live' });
    reset();
    start(jobs.slice(1, 2));
    deferred.resolve(running());
    await tick(20_000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledExactlyOnceWith('r1');
    expect(cancel).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'complete', runs: [saved(1)] });
  });
});
