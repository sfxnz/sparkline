import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BenchSpec, ConsoleSettings } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { ConfigureDialog } from './ConfigureDialog';
import { MATMUL, RDMA, result, run } from './fixtures';
import { History } from './History';
import { useRun, useRunList } from './hooks';
import { RunTelemetry } from './RunTelemetry';
import { ShareCardDialog } from './ShareCard';
import { useCountUp } from './streams/typewriter';
import { Board } from './tooleval/Board';
import { boardGroups, type Tile } from './tooleval/model';

vi.mock('./RunChart', () => ({
  RunChart: ({ title }: { title: string }) => <div data-testid={`chart-${title}`} />,
}));

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  useBench.setState({ runs: {}, trialSnapshots: {} });
  useCluster.setState({ cluster: null, order: ['spark1', 'spark2'], nodes: {}, clockOffset: 0 });
  useConnection.setState({ status: 'live', everLive: true });
  liveStore.removeNode('spark1');
  liveStore.removeNode('spark2');
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('bench hooks state machines', () => {
  it('stops polling immediately on 404 and resets gone/missing when id changes', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        calls.push(url);
        if (url.includes('/runs/deleted-1')) {
          return Promise.resolve(new Response(JSON.stringify({ detail: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } }));
        }
        const ok = run({ id: 'valid-2', status: 'succeeded' });
        return Promise.resolve(new Response(JSON.stringify(ok), { status: 200, headers: { 'content-type': 'application/json' } }));
      }),
    );

    function Probe({ id }: { id: string }) {
      const { run: r, missing, gone } = useRun(id);
      return <div data-testid="probe">{r ? `run:${r.id}` : gone ? 'gone' : missing ? 'err' : 'loading'}</div>;
    }

    const { rerender } = render(<Probe id="deleted-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId('probe')).toHaveTextContent('gone');
    const callsAfter404 = calls.length;

    // Advance several 3s poll intervals: must NOT keep polling the 404 run.
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(calls.length).toBe(callsAfter404);

    // Switching id resets stale gone immediately (shows loading, not stale "gone") and loads the new run.
    rerender(<Probe id="valid-2" />);
    expect(screen.getByTestId('probe')).toHaveTextContent('loading');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByTestId('probe')).toHaveTextContent('run:valid-2');
  });

  it('resolves useRunList().reload() to error cleanly even after listLoaded=true and offline', async () => {
    let fail = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        if (fail) return Promise.reject(new TypeError('network down'));
        return Promise.resolve(new Response(JSON.stringify([run({ id: 'r1' })]), { status: 200, headers: { 'content-type': 'application/json' } }));
      }),
    );

    function Probe() {
      const list = useRunList();
      return (
        <div>
          <span data-testid="state">{list.state}</span>
          <button type="button" onClick={list.reload}>Reload</button>
        </div>
      );
    }

    render(<Probe />);
    await waitFor(() => { expect(screen.getByTestId('state')).toHaveTextContent('ready'); });

    fail = true;
    act(() => { useConnection.setState({ status: 'offline' }); });
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => { expect(screen.getByTestId('state')).toHaveTextContent('error'); });
  });
});

describe('RunTelemetry error and offline handling', () => {
  const T0 = 1_759_750_000;
  const cpuRun = run({ id: 'cpu-1', bench_id: 'cpu-bench', nodes: ['spark1'], started_ts: T0, finished_ts: T0 + 30 });

  it('surfaces api.history errors with a Retry button instead of silently showing empty charts', async () => {
    let fail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        if (fail) return Promise.resolve(new Response(JSON.stringify({ message: 'History DB unavailable' }), { status: 500, headers: { 'content-type': 'application/json' } }));
        const body = { node_id: 'spark1', resolution_s: 30, ts: [T0, T0 + 30], series: { 'cpu.util': [40, 80] }, min: {}, max: {} };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
      }),
    );
    useCluster.setState({
      cluster: { nodes: [], settings: { regression_pct: 5 } as ConsoleSettings, demo: false, version: '', server_time: T0 },
      order: ['spark1'],
      nodes: { spark1: { node_id: 'spark1', url: '', status: 'online', since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null } },
    });

    render(<RunTelemetry run={cpuRun} category="cpu" expected={30} />);
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument(); });

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => { expect(screen.getByTestId('chart-CPU utilisation')).toBeInTheDocument(); });
  });

  it('does not hang in infinite skeleton when offline before hello arrives', async () => {
    useConnection.setState({ status: 'offline' });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ node_id: 'spark1', resolution_s: 30, ts: [], series: {}, min: {}, max: {} }), { status: 200, headers: { 'content-type': 'application/json' } }))),
    );
    render(<RunTelemetry run={cpuRun} category="storage" expected={30} />);
    await waitFor(() => { expect(screen.getByTestId('chart-Disk read')).toBeInTheDocument(); });
  });
});

describe('ConfigureDialog validation and StrictMode fixes', () => {
  it('blocks submission and allows unchecking when a selected node becomes unavailable', () => {
    const onRun = vi.fn();
    const { rerender } = render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={onRun} />);
    const updatedSpec: BenchSpec = {
      ...MATMUL,
      availability: { ...MATMUL.availability, spark1: { message: 'Node went offline', cause: '', fix: '' } },
    };
    rerender(<ConfigureDialog spec={updatedSpec} open onClose={() => undefined} onRun={onRun} />);
    expect(screen.getByRole('alert')).toHaveTextContent('spark1 is no longer available');
    const spark1Box = screen.getByRole('checkbox', { name: /spark1/ });
    expect(spark1Box).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Review & run…' }));
    expect(screen.queryByRole('button', { name: 'Run benchmark' })).toBeNull();
    // Unchecking the unavailable node removes the error cleanly.
    fireEvent.click(spark1Box);
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('shows a placeholder in PairPicker when fewer than two nodes are runnable', () => {
    const oneRunnable: BenchSpec = {
      ...RDMA,
      availability: { spark1: null, spark2: { message: 'Offline', cause: '', fix: '' } },
    };
    render(<ConfigureDialog spec={oneRunnable} open onClose={() => undefined} onRun={() => undefined} />);
    const target = screen.getByLabelText<HTMLSelectElement>('Target');
    expect(target.value).toBe('');
    expect(screen.getByRole('option', { name: 'Choose a node…' })).toBeInTheDocument();
  });

  it('does not steal focus to Review & run under StrictMode', () => {
    render(
      <StrictMode>
        <ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />
      </StrictMode>,
    );
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Review & run…' }));
  });
});

describe('History selection and safe dates', () => {
  it('drops filtered-out runs from active selection and handles non-finite timestamps safely', () => {
    const r1 = run({ id: 'r1', bench_id: 'gpu-matmul', nodes: ['spark1'], status: 'succeeded', created_ts: 100 });
    const r2 = run({ id: 'r2', bench_id: 'rdma-bw-lat', nodes: ['spark2'], status: 'succeeded', created_ts: Number.NaN, started_ts: null });
    render(<History runs={[r1, r2]} specs={[MATMUL, RDMA]} load={{ state: 'ready', problem: null, reload: () => undefined }} onFirstBaseline={() => undefined} />);
    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0] as HTMLElement); // select r1 (gpu-matmul)
    expect(boxes[1]).toBeDisabled(); // r2 (rdma-bw-lat) disabled while r1 is selected

    // Filter to rdma-bw-lat: r1 is now hidden so r2's checkbox becomes enabled again.
    fireEvent.change(screen.getByLabelText('Filter by benchmark'), { target: { value: 'rdma-bw-lat' } });
    expect(screen.getByRole('checkbox')).not.toBeDisabled();
  });

  it('paginates long run histories and syncs bench/node/status filters with the URL', () => {
    const runs = Array.from({ length: 25 }, (_, i) =>
      run({
        id: `run-${i + 1}`,
        bench_id: i % 2 === 0 ? 'gpu-matmul' : 'rdma-bw-lat',
        nodes: [i % 2 === 0 ? 'spark1' : 'spark2'],
        status: 'succeeded',
        created_ts: 1000 - i,
        started_ts: 1000 - i,
      }),
    );

    render(<History runs={runs} specs={[MATMUL, RDMA]} load={{ state: 'ready', problem: null, reload: () => undefined }} onFirstBaseline={() => undefined} />);
    expect(screen.getByText('Showing 1–20 of 25 runs')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Showing 21–25 of 25 runs')).toBeInTheDocument();
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Runs per page'), { target: { value: '10' } });
    expect(screen.getByText('Showing 1–10 of 25 runs')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by node'), { target: { value: 'spark2' } });
    expect(window.location.search).toContain('node=spark2');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(window.location.search).toBe('');
  });
});

describe('tooleval Board shared tooltip and sameTile history fix', () => {
  const mkTiles = (n: number, firstHistory: (number | null)[] = []): Tile[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `TC-${String(i + 1).padStart(2, '0')}`,
      cat: 'A',
      title: `Scenario ${i + 1}`,
      difficulty: 2,
      status: i === 0 ? 'pass' : 'pending',
      points: i === 0 ? 2 : null,
      s: i === 0 ? 4.2 : null,
      history: i === 0 ? firstHistory : [],
    }));

  it('mounts 0 tooltips across 97 tiles initially and renders ONE shared tooltip on focus', () => {
    const tiles = mkTiles(97);
    const groups = boardGroups(tiles, { A: 'Core' });
    const summaries = new Map([['TC-01', 'All criteria met']]);
    render(<Board groups={groups} summaries={summaries} onOpen={() => undefined} label="Scenario board" />);

    expect(screen.queryAllByRole('tooltip')).toHaveLength(0);
    const tile1 = screen.getByRole('button', { name: /TC-01/ });
    fireEvent.focus(tile1);
    const tips = screen.getAllByRole('tooltip');
    expect(tips).toHaveLength(1);
    expect(tips[0]).toHaveTextContent('TC-01 · Scenario 1');
    expect(tips[0]).toHaveTextContent('All criteria met');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryAllByRole('tooltip')).toHaveLength(0);
  });

  it('re-renders a tile when history changes from [] to [null] (excluded first trial)', () => {
    const g1 = boardGroups(mkTiles(2, []), { A: 'Core' });
    const g2 = boardGroups(mkTiles(2, [null]), { A: 'Core' });
    const { rerender } = render(<Board groups={g1} summaries={new Map()} onOpen={() => undefined} trials={3} label="Board" />);
    expect(screen.getByRole('button', { name: /TC-01/ })).not.toHaveAttribute('aria-label', expect.stringContaining('excluded'));

    rerender(<Board groups={g2} summaries={new Map()} onOpen={() => undefined} trials={3} label="Board" />);
    expect(screen.getByRole('button', { name: /TC-01/ })).toHaveAttribute('aria-label', expect.stringContaining('1 excluded'));
  });

  it('allows non-mouse touch tap inspection on pending tiles and dismisses on outside tap', () => {
    const groups = boardGroups(mkTiles(3), { A: 'Core' });
    render(<Board groups={groups} summaries={new Map()} onOpen={() => undefined} label="Board" />);
    const pendingTile = screen.getByRole('button', { name: /TC-02/ });
    expect(pendingTile).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(pendingTile);
    expect(screen.getByRole('tooltip')).toHaveTextContent('TC-02 · Scenario 2');

    fireEvent.pointerDown(document.body, { pointerType: 'touch' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('streams/typewriter useCountUp fixes', () => {
  it('clears text when ms transitions to null and uses a timer instead of RAF under reduced motion', () => {
    vi.useFakeTimers();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));

    function Counter({ ms }: { ms: number | null }) {
      const ref = useCountUp(ms, 'req-1', (v) => `${Math.round(v)} ms`);
      return <span ref={ref} data-testid="counter" />;
    }

    const { rerender } = render(<Counter ms={500} />);
    expect(screen.getByTestId('counter')).toHaveTextContent('500 ms');
    expect(rafSpy).not.toHaveBeenCalled();

    rerender(<Counter ms={null} />);
    expect(screen.getByTestId('counter')).toHaveTextContent('');
  });
});

describe('ShareCardDialog error state', () => {
  it('shows an error state with Retry when canvas 2d context is unavailable', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
    const r = run({ id: 'r-share', status: 'succeeded', results: [result({ metric: 'tflops', value: 42 })], metadata: { regression_pct: 8 } });
    render(<ShareCardDialog run={r} spec={MATMUL} onClose={() => undefined} />);
    await waitFor(() => { expect(screen.getByText('Couldn’t render the share card')).toBeInTheDocument(); });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
