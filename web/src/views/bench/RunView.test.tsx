import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearToasts, ToastProvider } from '../../design/components/Toast';
import type { BenchResult, BenchRun, NodeBenchState, Sample } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import sampleJson from '../../test/fixtures/sample.json';
import { result, run as benchRun } from './fixtures';
import { RunView } from './RunView';
import { LIVE_4, llmRun, nodeState, showcaseDetail, showcaseRun, simulate } from './streams/fixtures';
import { evalRun, FIXTURES } from './tooleval/fixtures';

vi.mock('./RunChart', () => ({ RunChart: () => null }));

beforeEach(() => {
  clearToasts();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(() => {
  clearToasts();
  vi.unstubAllGlobals();
  useBench.setState({ runs: {}, trialSnapshots: {} });
});

const show = (run: BenchRun) => {
  useBench.setState({ runs: { [run.id]: run } });
  return render(<RunView id={run.id} />);
};

describe('inference follow-up', () => {
  const node = 'inference-test';
  const measurement = { metric: 'decode_tok_s', value: 12, node_id: node };
  const params = { ...llmRun().params, base_url: 'http://127.0.0.1:8000' };
  const success = (changes: Partial<BenchRun> = {}) => llmRun({
    status: 'succeeded', params, nodes: [node],
    results: [result({ ...measurement, extras: { model: 'Qwen3-32B', engine: 'vLLM' } })],
    ...changes,
  });

  beforeEach(() => {
    useCluster.setState({ nodes: { [node]: {
      node_id: node, status: 'online', url: '', since: 0, last_sample_ts: null,
      next_retry_ts: null, info: null, error: null,
    } } });
    useConnection.setState({ status: 'live' });
    liveStore.pushSample({ ...(sampleJson as unknown as Sample), node_id: node });
    liveStore.flush();
  });

  afterEach(() => {
    liveStore.removeNode(node);
    localStorage.clear();
    useCluster.setState({ nodes: {} });
    useConnection.setState(useConnection.getInitialState());
    usePrefs.setState({ capacityTargets: undefined });
  });

  it('links a matching live endpoint with the saved latency target and offers the result actions', () => {
    usePrefs.setState({ capacityTargets: { firstTokenMs: 375, decodeRate: 16, failurePct: 0 } });
    show(success({ metadata: {
      recipe: { owner: 'owner', repo: 'recipe', sha: 'abcdef123456' },
      inference_coverage: { successful: 16, planned: 16 },
    } }));
    expect(screen.getByText('owner/recipe@abcdef1')).toBeVisible();
    expect(screen.getByText('16 of 16 requests succeeded')).toBeVisible();
    const link = screen.getByRole('link', { name: 'Configure alerts for inference-test port 8000' });
    expect(link).toHaveAttribute('href', '/alerts?alertNode=inference-test&alertPort=8000&firstTokenMs=375');
    expect(screen.getByRole('link', { name: 'Results and baseline' })).toHaveAttribute('href', '#benchmark-results');
  });

  it('prefills the alert only from completed latency edits, never from a partial or out-of-range number', async () => {
    const user = userEvent.setup();
    const detail = simulate({ concurrency: 8, sweep: true, requests: 8, maxTokens: 128 }).detail();
    show(success({
      params: { ...params, sweep: true },
      node_states: { [node]: nodeState({ node_id: node, status: 'succeeded', detail }) },
    }));
    const field = screen.getByRole('textbox', { name: /First token p95, max/ });
    const link = screen.getByRole('link', { name: /Configure alerts for inference-test/ });
    await user.clear(field);
    await user.keyboard('850');
    expect(link).toHaveAttribute('href', '/alerts?alertNode=inference-test&alertPort=8000&firstTokenMs=750');
    await user.tab();
    expect(link).toHaveAttribute('href', '/alerts?alertNode=inference-test&alertPort=8000&firstTokenMs=850');
    await user.clear(field);
    await user.keyboard('600001');
    await user.tab();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(link).toHaveAttribute('href', '/alerts?alertNode=inference-test&alertPort=8000&firstTokenMs=850');
  });

  it.each(['/', '/v1', '/v1/'])('recognizes the agent’s equivalent endpoint suffix %s', (suffix) => {
    show(success({ params: { ...params, base_url: params.base_url + suffix } }));
    expect(screen.getByRole('link', { name: /Configure alerts for inference-test/ })).toBeVisible();
  });

  it.each([undefined, null, true])('does not link alerts from an unverified matching discovery label (%s)', (shortened) => {
    const frame = sampleJson as unknown as Sample;
    liveStore.pushSample({
      ...frame, node_id: node, ts: frame.ts + 1,
      llm: frame.llm?.map((server) => ({
        ...server, models: server.models.map((model) => ({ ...model, id_shortened: shortened })),
      })),
    });
    liveStore.flush();
    show(success());
    expect(screen.queryByRole('link', { name: /Configure alerts/ })).toBeNull();
  });

  it('never offers an alert for a different host on the same port, another model or stale telemetry', () => {
    const noLink = () => { expect(screen.queryByRole('link', { name: /Configure alerts/ })).toBeNull(); };
    const remote = show(success({ params: { ...params, base_url: 'http://192.0.2.1:8000' } }));
    noLink();
    remote.unmount();
    const prefixed = show(success({ params: { ...params, base_url: params.base_url + '/other/v1' } }));
    noLink();
    prefixed.unmount();
    const different = show(success({ results: [result({ ...measurement, extras: { model: 'Another model' } })] }));
    noLink();
    different.unmount();
    useConnection.setState({ status: 'connecting' });
    show(success());
    noLink();
  });

  it('explains why partial results cannot be a baseline and marks estimated counts', () => {
    const reason = 'Only 7 of 8 requests succeeded across the planned levels.';
    show(success({ metadata: { baseline_issue: reason }, results: [result({ ...measurement, extras: { completion_tokens_source: 'estimate' } })] }));
    expect(screen.getByRole('region', { name: 'Result' })).toHaveTextContent(reason);
    expect(screen.getByText(/Some token counts are estimates/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set as baseline' })).toBeNull();
    expect(screen.queryByText(/No baseline yet for these parameters/)).toBeNull();
  });

  it('uses observed prompt bounds on a single-level run without subtracting a requested reply', () => {
    const level = {
      level: 8, requests: 8, ok: 7, failed: 1, prompt_tokens: 860181,
      prompt_tokens_min: 122880, prompt_tokens_max: 122894, prompt_tokens_source: 'usage', served_context_tokens: 131072,
    };
    show(success({
      params: { ...params, prompt_tokens: 122880, max_tokens: 128 },
      node_states: { [node]: nodeState({ node_id: node, status: 'succeeded', detail: { llm: { levels: [level] } } }) },
    }));
    const done = screen.getByRole('region', { name: 'Result' });
    expect(done).toHaveTextContent('Successful prompts 122,880–122,894 tokens');
    expect(done).toHaveTextContent('Server limit 131,072 per request');
    expect(done).toHaveTextContent('8,178 tokens to the limit after the longest prompt. Shared cache unverified.');
    expect(done).not.toHaveTextContent('860,181');
  });

  it('keeps verified latency regressions visible when token rates cannot be compared', () => {
    const note = 'Token counts used different methods.';
    const latency = result({ ...measurement, metric: 'ttft_p95_ms', better: 'lower', baseline: 8, regression: true });
    show(success({ metadata: { comparison_issue: note }, results: [latency] }));
    const done = screen.getByRole('region', { name: 'Result' });
    expect(done).toHaveTextContent(note);
    expect(done).toHaveTextContent('1 result is worse than the baseline');
    expect(screen.getByRole('button', { name: 'Set as baseline' })).toBeVisible();
  });

  it('keeps each client paired with its own model and offers alerts only on the matching node', () => {
    show(success({ nodes: ['other', node], results: [
      result({ ...measurement, node_id: 'other', extras: { model: 'Other model' } }),
      result({ ...measurement, extras: { model: 'Qwen3-32B' } }),
    ] }));
    expect(screen.getByText('Other model').closest('.bench-run__item')).toHaveTextContent('other');
    expect(screen.getByText('Qwen3-32B').closest('.bench-run__item')).toHaveTextContent(node);
    expect(screen.getByRole('link', { name: /Configure alerts/ })).toHaveTextContent(node);
  });
});

const GB10 = { modelled_on: 'GB10' };
const STREAMS_NOTE = 'For ws1, token rates and timings are modelled on GB10, not measured.';
const TOOL_EVAL_NOTE = 'For ws1, timings and the Responsiveness and Deployability scores are modelled on GB10, not measured.';
const FOOTNOTE = 'For ws1, figures marked † are modelled on GB10, not measured.';
const SCENARIO_NOTE = 'For ws1, timings are modelled on GB10, not measured.';

const row = (metric: string, label: string, unit: string, extras: Record<string, unknown>, better: BenchResult['better'] = 'higher') => result({ metric, label, value: 46.2, unit, better, node_id: 'ws1', extras });
const WS1_RESULTS = [
  row('decode_tok_s', 'Decode tokens/s per request', 'tok/s', { headline: true, ...GB10 }),
  row('ttft_p95_ms', 'Time to first token p95', 'ms', GB10, 'lower'),
  row('mem_used_delta_gib', 'System memory growth during run', 'GiB', {}, 'lower'),
];
const ws1State = (p: Partial<NodeBenchState>) => nodeState({ node_id: 'ws1', metadata: GB10, ...p });
const ws1Llm = (status: BenchRun['status']) =>
  llmRun({ status, nodes: ['ws1'], node_states: { ws1: ws1State({ status, live: LIVE_4 }) }, results: status === 'succeeded' ? WS1_RESULTS : [] });
function ws1Eval(): BenchRun {
  const r = evalRun({ id: 'te-ws1', status: 'succeeded', nodes: ['ws1'] });
  const st = r.node_states?.ws1 as NodeBenchState;
  return { ...r, node_states: { ws1: { ...st, metadata: GB10 } } };
}

const openStream = () => { fireEvent.click(within(screen.getByRole('list', { name: /^Streams:|^Final outputs$/ })).getAllByRole('button')[0] as HTMLElement); };
const openScenario = () => {
  const [, first] = within(screen.getByRole('table', { name: 'Scenario results' })).getAllByRole('row');
  fireEvent.click(within(first as HTMLElement).getByRole('button'));
};

const markedLabels = () =>
  within(screen.getByRole('region', { name: 'Results' }))
    .getAllByRole('row')
    .slice(1)
    .filter((tr) => tr.textContent.includes('†'))
    .map((tr) => tr.querySelector('.bench-res__metric > span')?.firstChild?.textContent);

describe('figures modelled on other hardware', () => {
  it('says so once above the streams while ws1 runs, and nowhere else yet', () => {
    show(ws1Llm('running'));
    expect(screen.getByText(STREAMS_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(FOOTNOTE)).toBeNull();
    expect(screen.getAllByText(/modelled on/)).toHaveLength(1);
  });

  it('notes the streams, marks exactly the modelled rows and headlines, and footnotes the mark on a finished ws1 run', () => {
    show(ws1Llm('succeeded'));
    expect(screen.getByText(STREAMS_NOTE)).toBeInTheDocument();
    const done = screen.getByRole('region', { name: 'Result' });
    expect(within(done).getByText(FOOTNOTE)).toBeInTheDocument();
    expect(within(done).getByText('Decode tokens/s per request', { exact: false })).toHaveTextContent(/^Decode tokens\/s per request†, modelled on GB10$/);
    const results = screen.getByRole('region', { name: 'Results' });
    expect(within(results).getByText(FOOTNOTE)).toBeInTheDocument();
    expect(markedLabels()).toEqual(['Decode tokens/s per request', 'Time to first token p95']);
    expect(within(results).getByRole('cell', { name: /^System memory growth during run/ })).not.toHaveTextContent('modelled');
    const meta = screen.getByRole('region', { name: 'Metadata' });
    expect(within(meta).getByText('Modelled on').nextElementSibling).toHaveTextContent('GB10');
  });

  it('describes every † by the footnote it points to, and hides none from assistive tech', () => {
    show(ws1Llm('succeeded'));
    for (const name of ['Result', 'Results']) {
      const marks = within(screen.getByRole('region', { name })).getAllByText('†');
      expect(marks.length, name).toBeGreaterThan(0);
      for (const mark of marks) {
        expect(mark.closest('[aria-hidden="true"]'), name).toBeNull();
        expect(mark, name).toHaveAccessibleDescription(FOOTNOTE);
      }
    }
  });

  it('says so inside a ws1 stream dialog, live and finished, though the page note sits behind it', async () => {
    const live = show(ws1Llm('running'));
    openStream();
    expect(within(screen.getByRole('dialog')).getByText(STREAMS_NOTE)).toBeInTheDocument();
    live.unmount();

    show(ws1Llm('succeeded'));
    fireEvent.click(screen.getByText(/^Show \d+ streams$/));
    await waitFor(() => { expect(screen.getByText(/^Hide \d+ streams$/)).toBeInTheDocument(); });
    openStream();
    expect(within(screen.getByRole('dialog')).getByText(STREAMS_NOTE)).toBeInTheDocument();
  });

  it('says which figures are modelled inside a ws1 scenario dialog', () => {
    show(ws1Eval());
    openScenario();
    expect(within(screen.getByRole('dialog')).getByText(SCENARIO_NOTE)).toBeInTheDocument();
  });

  it('adds nothing to a spark1 stream or scenario dialog', () => {
    const live = show(llmRun({ live: LIVE_4 }));
    openStream();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/modelled/i);
    live.unmount();
    show(FIXTURES.done());
    openScenario();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/modelled/i);
  });

  it('notes the tool-calling evaluation on ws1', () => {
    show(ws1Eval());
    expect(screen.getByText(TOOL_EVAL_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(STREAMS_NOTE)).toBeNull();
  });

  it('keeps the note on a ws1 run cancelled before it had results', () => {
    show(ws1Llm('cancelled'));
    expect(screen.getByText(STREAMS_NOTE)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Results' })).toBeNull();
  });

  it.each([
    ['a live sweep', () => llmRun({ live: LIVE_4 })],
    ['a finished run', () => llmRun({ status: 'succeeded', live: LIVE_4, results: WS1_RESULTS.map((r) => ({ ...r, node_id: 'spark1', extras: {} })) })],
    ['a showcase', () => showcaseRun({ status: 'succeeded', live: LIVE_4, detail: showcaseDetail(4) })],
    ['a tool-calling evaluation', () => FIXTURES.done()],
    ['a cancelled evaluation', () => FIXTURES.cancelled()],
  ])('adds nothing to %s on spark1', (_, make) => {
    const { container } = show(make());
    expect(screen.queryByText(/modelled/i)).toBeNull();
    expect(container.textContent).not.toContain('†');
  });
});

describe('M10 RunView landmarks, Compare with baseline, and export error handling', () => {
  it('renders an <h1> landmark alongside the <h2> benchmark title and a 1-click Compare with baseline link', () => {
    const baseline = benchRun({
      id: 'base-1',
      bench_id: 'gpu-matmul',
      params_key: 'p1',
      baseline_for: true,
      status: 'succeeded',
      results: [result({ metric: 'tflops', label: 'BF16 TFLOPS', value: 100 })],
    });
    const current = benchRun({
      id: 'cur-1',
      bench_id: 'gpu-matmul',
      params_key: 'p1',
      baseline_for: false,
      status: 'succeeded',
      results: [result({ metric: 'tflops', label: 'BF16 TFLOPS', value: 110, baseline: 100 })],
    });
    useBench.setState({ runs: { [baseline.id]: baseline, [current.id]: current } });

    render(<RunView id={current.id} />);
    expect(screen.getByRole('heading', { level: 1, name: /gpu-matmul/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /gpu-matmul/i })).toBeInTheDocument();

    const compareLink = screen.getByRole('link', { name: 'Compare with baseline' });
    expect(compareLink).toHaveAttribute('href', '/benchmarks/compare?ids=base-1,cur-1');
  });

  it('surfaces fetch/Blob export errors via ProblemBanner and Toast without silent download failures', async () => {
    const r = benchRun({
      id: 'exp-1',
      bench_id: 'gpu-matmul',
      status: 'succeeded',
      results: [result({ metric: 'tflops', label: 'BF16 TFLOPS', value: 100 })],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/export')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ problem: { message: 'Export store offline', cause: 'Disk read error', fix: 'Retry shortly.' } }),
              { status: 500, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return new Promise(() => {});
      }),
    );

    useBench.setState({ runs: { [r.id]: r } });
    render(
      <ToastProvider>
        <RunView id={r.id} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'JSON' }));
    await waitFor(() => { expect(screen.getByLabelText('Notifications')).toHaveTextContent('Export store offline'); });
    expect(within(screen.getByRole('region', { name: 'Results' })).getByRole('alert')).toHaveTextContent('Export store offline');
  });
});
