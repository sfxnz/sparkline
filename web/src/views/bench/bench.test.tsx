import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { hasUnsavedChanges } from '../../store/ui';
import Benchmarks from '../Benchmarks';
import { Compare } from './Compare';
import { ConfigureDialog } from './ConfigureDialog';
import { LLM, MATMUL, RDMA, result, run } from './fixtures';
import { History } from './History';
import { Availability, DeltaBadge } from './parts';
import { deltaLook } from './model';

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  useBench.setState({ runs: {}, trialSnapshots: {} });
  useCluster.setState({ order: ['spark1', 'spark2', 'spark3'], nodes: {} });
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  useBench.setState({ runs: {}, trialSnapshots: {} });
  vi.unstubAllGlobals();
});

describe('ConfigureDialog', () => {
  it('validates inline, then confirms with the consequences and runs with parsed params', () => {
    const onRun = vi.fn();
    render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={onRun} />);
    const iterations = screen.getByLabelText('Iterations');
    fireEvent.change(iterations, { target: { value: '9999' } });
    expect(screen.getByText('Must be between 5 and 500')).toBeInTheDocument();
    expect(iterations).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Review & run/ }));
    expect(screen.queryByRole('button', { name: 'Run benchmark' })).toBeNull();

    fireEvent.change(iterations, { target: { value: '100' } });
    expect(screen.getByText(/≈ 3\smin/)).toBeInTheDocument(); // live estimate: 90 s x 2
    // spark3 is unavailable: disabled, with its problem shown.
    expect(screen.getByRole('checkbox', { name: /spark3/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Review & run/ }));

    expect(screen.getByText('Runs GPU matmul on spark1.')).toBeInTheDocument();
    expect(screen.getByText('You can cancel at any time; cancelling cleans up containers and temp files.')).toBeInTheDocument();
    expect(screen.getByText('Disrupts running workloads')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(onRun).toHaveBeenCalledWith(['spark1'], { dtypes: ['bf16', 'fp16', 'fp8'], size: '8192', iterations: 100 }, {});
  });

  it('offers choices too long for equal segments on a phone as a select', () => {
    const choice = (name: string, label: string, choices: string[]) => ({ name, label, type: 'enum' as const, default: choices[0], min: null, max: null, choices, unit: null, help: null });
    const spec = { ...LLM, params: [choice('api', 'API', ['chat', 'completions']), choice('suite', 'Scenarios', ['standard', 'core', 'hard', 'all'])] };
    render(<ConfigureDialog spec={spec} open onClose={() => undefined} onRun={() => undefined} />);
    expect(screen.getByRole('radiogroup', { name: 'API' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Scenarios' })).toHaveDisplayValue('Standard 69');
  });

  it('picks a source and a target for two-node benches, with the rail next to them', () => {
    const onRun = vi.fn();
    render(<ConfigureDialog spec={RDMA} open onClose={() => undefined} onRun={onRun} />);
    expect(screen.getByLabelText('Source')).toHaveValue('spark1');
    expect(screen.getByLabelText('Target')).toHaveValue('spark2');
    // Choosing the other side's node swaps them, so the pair stays valid.
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'spark2' } });
    expect(screen.getByLabelText('Target')).toHaveValue('spark1');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Rail' })).getByRole('radio', { name: 'Rail B' }));
    fireEvent.click(screen.getByRole('button', { name: /Review & run/ }));
    expect(screen.getByText('Runs RDMA bandwidth & latency between spark2 (source) and spark1 (target).')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(onRun).toHaveBeenCalledWith(['spark2', 'spark1'], { rail: 'B', duration_s: 10 }, {});
  });
});

describe('review fixes', () => {
  it('moves focus to the first invalid field and announces how many to fix', () => {
    render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />);
    fireEvent.change(screen.getByLabelText('Iterations'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Review & run/ }));
    expect(screen.getByLabelText('Iterations')).toHaveFocus();
    expect(screen.getByText('Fix 1 field to continue.')).toBeInTheDocument();
  });
  it('returns focus to the opener when a conditionally mounted dialog unmounts', () => {
    const { rerender } = render(<button type="button">Configure</button>);
    const opener = screen.getByRole('button', { name: 'Configure' });
    opener.focus();
    rerender(
      <>
        <button type="button">Configure</button>
        <ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />
      </>,
    );
    screen.getByLabelText('Iterations').focus(); // focus is inside the dialog
    expect(opener).not.toHaveFocus();
    rerender(<button type="button">Configure</button>);
    expect(screen.getByRole('button', { name: 'Configure' })).toHaveFocus();
  });
  it('keeps the node picker free of list items under a group role (axe listitem)', () => {
    const { container } = render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />);
    expect(container.ownerDocument.querySelector('.bench-nodes li')).toBeNull();
  });
  it('shows a node that is not reporting as such, even when the catalog says it can run', () => {
    render(<ul><Availability node="spark3" problem={null} state={{ status: 'stale', first_seen: 1 }} /></ul>);
    expect(screen.getByText('Not reporting')).toBeInTheDocument();
    expect(screen.queryByText('Ready')).toBeNull();
  });
  it('says "Not connected yet" of a node that has never answered, as every other screen does, and "Offline" only of one that has', () => {
    const never = { message: 'spark3 is not connected yet', cause: 'Agent unreachable on spark3: Connection refused at 198.51.100.13:9750', fix: 'Start the agent on spark3: `sudo systemctl start sparkline-agent`.' };
    const { rerender } = render(<ul><Availability node="spark3" problem={never} state={{ status: 'offline', first_seen: null }} /></ul>);
    const pill = () => document.querySelector('.bench-avail .status');
    expect(pill()).toHaveTextContent('Not connected yet');
    expect(pill()).toHaveClass('tone-setup');
    expect(screen.queryByText(/Offline|Unreachable/)).toBeNull();
    // An agent that turned the console away (a wrong token) on its first try is being set up too.
    rerender(<ul><Availability node="spark3" problem={never} state={{ status: 'error', first_seen: null }} /></ul>);
    expect(pill()).toHaveTextContent('Not connected yet');
    // The console has only just started and is still on its first try.
    rerender(<ul><Availability node="spark3" problem={never} state={{ status: 'connecting', first_seen: null }} /></ul>);
    expect(pill()).toHaveTextContent('Connecting');
    // A node that has answered before is down, and says so.
    rerender(<ul><Availability node="spark3" problem={never} state={{ status: 'offline', first_seen: 100 }} /></ul>);
    expect(pill()).toHaveTextContent('Offline');
    rerender(<ul><Availability node="spark3" problem={never} state={{ status: 'error', first_seen: 100 }} /></ul>);
    expect(pill()).toHaveTextContent('Unreachable');
    expect(pill()).toHaveClass('tone-stale');
  });
  it('words a node in the node picker as its status pill does, never with the raw status', () => {
    const state = (first_seen: number | null) => ({ node_id: 'spark2', url: '', status: 'offline' as const, since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null, first_seen });
    useConnection.setState({ status: 'live', everLive: true });
    // The catalog was fetched before the node's state changed, so it still says spark2 can run.
    useCluster.setState({ nodes: { spark2: state(null) } });
    const { unmount } = render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />);
    expect(screen.getByText('not connected yet')).toHaveClass('bench-node__load');
    expect(screen.queryByText('offline')).toBeNull();
    unmount();
    useCluster.setState({ nodes: { spark2: state(100) } });
    render(<ConfigureDialog spec={MATMUL} open onClose={() => undefined} onRun={() => undefined} />);
    expect(screen.getByText('offline')).toHaveClass('bench-node__load');
  });
  it('allows ticking only runs of one benchmark for comparison', () => {
    const a = { id: 'r1', bench_id: 'gpu-matmul', params: {}, nodes: ['spark1'], status: 'succeeded' as const, created_ts: 2, started_ts: 2, finished_ts: 3, progress: 1, phase: '', results: [], series: {}, metadata: {}, error: null, log_tail: [], baseline_for: false, params_key: 'k', baseline_run_id: null };
    const b = { ...a, id: 'r2', bench_id: 'rdma-bw-lat', created_ts: 1 };
    render(<History runs={[a, b]} specs={[MATMUL, RDMA]} load={{ state: 'ready', problem: null, reload: () => undefined }} onFirstBaseline={() => undefined} />);
    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0] as HTMLElement);
    expect(screen.getAllByRole('checkbox').filter((x) => (x as HTMLInputElement).disabled)).toHaveLength(1);
  });
});

describe('History', () => {
  it('shows the first-baseline empty state with an action', () => {
    const first = vi.fn();
    render(<History runs={[]} specs={[MATMUL]} load={{ state: 'ready', problem: null, reload: () => undefined }} onFirstBaseline={first} />);
    expect(screen.getByText('No benchmark runs yet. Run your first baseline.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Configure GPU matmul…' }));
    expect(first).toHaveBeenCalled();
  });
});

describe('DeltaBadge', () => {
  it('flags a regression with an icon, the word and the delta (never colour alone)', () => {
    render(<DeltaBadge delta={deltaLook(80, 100, 'higher', 5)} />);
    expect(screen.getByText('Regression')).toBeInTheDocument();
    expect(screen.getByText('−20.0%')).toBeInTheDocument();
    expect(screen.getByText(', worse')).toBeInTheDocument();
  });
  it('reads an improvement as better', () => {
    const r = result({ metric: 'lat', value: 1.5, baseline: 2, better: 'lower' });
    render(<DeltaBadge delta={deltaLook(r.value, r.baseline, r.better, 5)} />);
    expect(screen.queryByText('Regression')).toBeNull();
    expect(screen.getByText(', better')).toBeInTheDocument();
  });
});

describe('M10 landmarks, URL deep-linking, and ConfigureDialog dirty guard', () => {
  it('renders semantic <h1> landmarks on /benchmarks and /benchmarks/compare', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          new Response(JSON.stringify(url.includes('/catalog') ? [MATMUL] : []), { status: 200, headers: { 'content-type': 'application/json' } }),
        ),
      ),
    );
    const home = render(<Benchmarks />);
    expect(screen.getByRole('heading', { level: 1, name: 'Benchmarks' })).toBeInTheDocument();
    home.unmount();

    window.history.replaceState(null, '', '/benchmarks/compare?ids=r1');
    const few = render(<Compare />);
    expect(screen.getByRole('heading', { level: 1, name: 'Compare benchmark runs' })).toBeInTheDocument();
    few.unmount();

    window.history.replaceState(null, '', '/benchmarks/compare?ids=r1,r2');
    render(<Compare />);
    expect(screen.getByRole('heading', { level: 1, name: 'Compare 2 runs' })).toBeInTheDocument();
  });

  it('opens ConfigureDialog from ?configure=1&node=spark2 and opens RunView from ?run=<id>', async () => {
    const r = run({ id: 'r-deep', bench_id: 'gpu-matmul', status: 'succeeded' });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/catalog')) {
          return Promise.resolve(Response.json([MATMUL]));
        }
        if (url.endsWith('/bench/runs/r-deep')) return Promise.resolve(Response.json({ ...r, baseline_for: true }));
        return Promise.resolve(Response.json([]));
      }),
    );
    window.history.replaceState(null, '', '/benchmarks?configure=1&node=spark2');
    const view = render(<Benchmarks />);
    await waitFor(() => { expect(screen.getByRole('dialog', { name: 'Configure GPU matmul' })).toBeInTheDocument(); });
    expect(screen.getByRole('checkbox', { name: /spark2/ })).toBeChecked();
    view.unmount();

    useBench.setState({ runs: { 'r-deep': r } });
    window.history.replaceState(null, '', '/benchmarks?run=r-deep');
    render(<Benchmarks />);
    expect(screen.getByRole('heading', { level: 1, name: /GPU matmul|gpu-matmul/ })).toBeInTheDocument();
    await waitFor(() => { expect(useBench.getState().runs['r-deep']?.baseline_for).toBe(true); });
  });

  it('warns before discarding modified or step-2 edits and shows visible validation without .is-soft-disabled', () => {
    const onClose = vi.fn();
    render(<ConfigureDialog spec={MATMUL} open onClose={onClose} onRun={() => undefined} />);

    // Unedited Cancel closes immediately without a discard confirmation.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Invalid input does not apply .is-soft-disabled and renders visible validation feedback.
    const iterations = screen.getByLabelText('Iterations');
    fireEvent.change(iterations, { target: { value: '9999' } });
    const reviewBtn = screen.getByRole('button', { name: /Review & run/ });
    expect(reviewBtn).toHaveAttribute('aria-disabled', 'true');
    expect(reviewBtn).not.toHaveClass('is-soft-disabled');
    fireEvent.click(reviewBtn);
    expect(screen.getByText('Fix 1 field to continue.')).toHaveClass('bench-config__err');

    // Dirty guard is registered; closing prompts Discard benchmark changes?.
    expect(hasUnsavedChanges()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const confirm = screen.getByRole('dialog', { name: 'Discard benchmark changes?' });
    expect(confirm).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Dismissing confirmation keeps editing; confirming discards.
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Discard benchmark changes?' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
