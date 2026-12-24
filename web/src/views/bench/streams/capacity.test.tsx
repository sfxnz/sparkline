import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { loadPrefs, PREFS_KEY, savePrefs } from '../../../lib/prefs';
import { usePrefs } from '../../../store/prefs';
import { result } from '../fixtures';
import { assessCapacity } from './capacity';
import { DEFAULT_CAPACITY_TARGETS as defaults } from './capacityTargets';
import { llmRun, nodeState, simulate } from './fixtures';
import { parseDetail, type LevelStats } from './model';
import { StreamsSection } from './StreamsSection';

const makeRow = (level: number, change: Partial<LevelStats> = {}): LevelStats => ({
  level, requests: 128, ok: 128, failed: 0, out_tok_s: level * 20, wall_s: 5,
  ttft_p95_ms: 500, decode_tok_s_p10: 25, decode_samples: 128, completion_tokens_source: 'usage',
  decode_tok_s_p50: 26, ttft_p50_ms: 410, itl_p50_ms: null, prefill_tok_s_p50: null,
  prompt_tokens: 128, completion_tokens: 1024,
  ...change,
});

describe('concurrency within targets', () => {
  const levels = [1, 2, 4, 8];
  const rows = [
    makeRow(1),
    makeRow(2, { ttft_p95_ms: 800 }),
    makeRow(4, { ttft_p95_ms: 750, decode_tok_s_p10: 20 }),
    makeRow(8, { ok: 127, decode_samples: 127, failed: 1 }),
  ];

  it('uses inclusive thresholds and the highest passing level, even if lower levels missed', () => {
    const plan = assessCapacity(rows, levels, 128, 'succeeded', defaults);
    expect(plan.highest?.level).toBe(4);
    expect(plan.checks.get(2)?.reason).toBe('Late first token');
    expect(plan.checks.get(8)?.reason).toBe('Too many failures');
    expect(assessCapacity(rows, levels, 128, 'succeeded', { ...defaults, failurePct: 0.78 }).highest?.level).toBe(4);
    expect(assessCapacity(rows, levels, 128, 'succeeded', { ...defaults, failurePct: 0.78125 }).highest?.level).toBe(8);
    expect(assessCapacity(rows, levels, 128, 'succeeded', { ...defaults, decodeRate: 26 }).highest).toBeNull();
  });

  it('evaluates a non-power-of-two cap and at least one full wave per level', () => {
    const planned = [1, 2, 4, 8, 16, 24];
    const data = planned.map((n) => makeRow(n, { requests: Math.max(8, n), ok: Math.max(8, n), decode_samples: Math.max(8, n) }));
    expect(assessCapacity(data, planned, 8, 'succeeded', defaults).highest?.level).toBe(24);
  });

  it('never recommends from a stopped or incomplete sweep, nor from invalid controls', () => {
    for (const status of ['failed', 'cancelled'] as const) {
      const plan = assessCapacity(rows, levels, 128, status, defaults);
      expect(plan.highest).toBeNull();
      expect(plan.issue).toMatch(/complete, successful sweep/);
    }
    for (const data of [rows.slice(0, 3), [...rows.slice(0, 3), makeRow(16)], []]) {
      expect(assessCapacity(data, levels, 128, 'succeeded', defaults).highest).toBeNull();
    }
    expect(assessCapacity(rows, levels, 128, 'succeeded', null).checks.size).toBe(0);
  });

  it('requires successful requests, complete counts, a p95 latency and an actual p10 rate', () => {
    for (const patch of [
      { requests: null }, { requests: 127, ok: 127, decode_samples: 127 }, { failed: null }, { failed: -1 },
      { ok: 0, failed: 128 }, { ok: 99 }, { ok: 127.5, failed: 0.5 }, { ttft_p95_ms: null },
      { ttft_p95_ms: -1 }, { decode_tok_s_p10: null }, { decode_tok_s_p10: Number.NaN },
      { decode_samples: 0 }, { decode_samples: 129 },
    ]) {
      const plan = assessCapacity([makeRow(1), makeRow(2, patch)], [1, 2], 128, 'succeeded', { ...defaults, failurePct: 100 });
      expect(plan.highest?.level).toBe(1);
    }
  });

  it('reads the token source and conservatively handles unfamiliar reports', () => {
    const detail = parseDetail({ llm: { levels: [
      makeRow(1), { ...makeRow(2), completion_tokens_source: 'future', decode_samples: 'n/a' },
      makeRow(3.5), makeRow(4, { completion_tokens_source: 'estimate' }),
    ] } });
    expect(detail?.levels.map((r) => [r.level, r.completion_tokens_source, r.decode_samples])).toEqual([
      [1, 'usage', 128], [2, null, null], [4, 'estimate', 128],
    ]);
  });
});

describe('capacity planner', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });
  afterEach(() => {
    localStorage.clear();
    act(() => { usePrefs.setState({ capacityTargets: undefined }); });
    vi.unstubAllGlobals();
  });
  const planner = () => within(screen.getByRole('region', { name: 'Capacity planner' }));
  const params = { sweep: true, concurrency: 4, requests: 128 };
  const runFor = (rows: LevelStats[]) => llmRun({ id: 'abc123', params, status: 'succeeded', detail: { llm: { levels: rows } } });

  it('shows peak separately from the target choice and links to a review preserving the exact run ID', () => {
    const sim = simulate({ concurrency: 32, sweep: true, requests: 8, maxTokens: 128, seed: 11 });
    render(<StreamsSection run={llmRun({
      id: 'run&1', params: { concurrency: 32, sweep: true, requests: 8 },
      status: 'succeeded', live: sim.liveAt(sim.duration), detail: sim.detail(),
    })} />);
    expect(screen.getByText(/output peaked at 32 streams/)).toBeInTheDocument();
    expect(planner().getByRole('heading')).toHaveTextContent('Highest match · 8 streams');
    expect(planner().getByText('Quick estimate')).toBeVisible();
    expect(planner().getByText('Simulated')).toBeVisible();
    expect(planner().getByText(/8 of 8 requests succeeded/)).toHaveTextContent('8 decode samples');
    expect(planner().getByRole('link', { name: 'Review validation run' })).toHaveAttribute('href', '/benchmarks?configure=llm-inference&from=run%261&validation=1');
    expect(screen.getByRole('columnheader', { name: /Decode p10/ })).toBeVisible();
    expect(screen.getByText('Peak').closest('tr')).toHaveTextContent('Late first token · Slow decode · Too many failures');
    const plot = screen.getByRole('img', { name: /^Output tokens\/s/ });
    expect(plot).toHaveAccessibleName(/Peak output at 32 streams. Highest match at 8 streams/);
    fireEvent.focus(plot);
    expect(screen.getByText('Output tokens/s').parentElement).toHaveTextContent('8 streams');
    fireEvent.keyDown(plot, { key: 'End' });
    expect(screen.getByText('Output tokens/s').parentElement).toHaveTextContent('32 streams');
    fireEvent.keyDown(plot, { key: 'Escape' });
    expect(screen.getByText('Output tokens/s').parentElement).not.toHaveTextContent('32 streams');
  });

  it('charts the same tail values used for capacity and moves targets without rescaling measurements', () => {
    vi.stubGlobal('ResizeObserver', undefined); // Use the chart's fixed-width layout in jsdom.
    render(<StreamsSection run={runFor([makeRow(1), makeRow(2), makeRow(4, { ttft_p95_ms: 900 })])} />);
    const decode = screen.getByRole('img', { name: /^Decode tokens/ });
    const latency = screen.getByRole('img', { name: /^Time to first token/ });
    expect(screen.getByText('50% of peak at 2 streams')).toBeInTheDocument();
    expect(decode).toHaveAccessibleName(/p10 25.*p50 26.*p10 ≥ 20 tok\/s/);
    expect(latency).toHaveAccessibleName(/p95 ≤ 750 ms/);
    expect(latency.querySelector('.strm-chart__target')).toBeInTheDocument();
    const bar = () => decode.querySelector('.strm-chart__bar')?.getAttribute('d');
    const before = bar();
    const targetY = () => decode.querySelector('.strm-chart__target')?.getAttribute('y1');
    const y = Number(targetY());
    const field = planner().getByRole('textbox', { name: /Decode p10/ });
    fireEvent.change(field, { target: { value: '21' } });
    expect(Number(targetY())).toBeLessThan(y);
    fireEvent.change(field, { target: { value: '950' } });
    expect(bar()).toEqual(before);
    expect(screen.queryByText(/of peak at/)).toBeNull();
    expect(targetY()).toBeUndefined();
    expect(screen.getByText('p10 ≥ 950 tok/s · above scale')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '' } });
    expect(screen.queryByText(/above scale/)).toBeNull();
    expect(latency.querySelector('.strm-chart__target')).toBeNull();
  });

  it('shows historical medians without implying a missing p10 was measured', () => {
    render(<StreamsSection run={runFor([1, 2, 4].map((n) => makeRow(n, { decode_tok_s_p10: null })))} />);
    const plot = screen.getByRole('img', { name: /^Decode tokens/ });
    expect(plot).toHaveAccessibleName(/p50 26/);
    expect(plot).not.toHaveAccessibleName(/p10/);
    expect(plot.querySelector('.strm-chart__target')).toBeNull();
  });

  it('uses keyboard edits, including decimal commas, without saving invalid values or showing a stale match', async () => {
    const user = userEvent.setup();
    render(<StreamsSection run={runFor([makeRow(1), makeRow(2), makeRow(4, { decode_tok_s_p10: 18.5 })])} />);
    expect(planner().getByRole('heading')).toHaveTextContent('2 streams');
    const decode = planner().getByRole('textbox', { name: /Decode p10/ });
    await user.click(decode);
    await user.keyboard('{Control>}a{/Control}18,5');
    expect(decode).toHaveFocus();
    expect(planner().getByRole('heading')).toHaveTextContent('4 streams');
    expect(loadPrefs().capacityTargets).toBeUndefined();
    await user.tab();
    expect(decode).toHaveValue('18.5');
    expect(loadPrefs().capacityTargets).toEqual({ ...defaults, decodeRate: 18.5 });
    const failures = planner().getByRole('textbox', { name: /Failed requests/ });
    expect(failures).toHaveFocus();
    await user.keyboard('{Control>}a{/Control}101');
    expect(failures).toHaveAccessibleDescription(/Enter a value from 0 to 100/);
    expect(failures).toHaveAttribute('aria-invalid', 'true');
    expect(loadPrefs().capacityTargets?.failurePct).toBe(0);
    expect(planner().getByRole('heading')).toHaveTextContent('Correct the targets');
    expect(screen.queryByText('Highest match')).toBeNull();
    fireEvent.change(failures, { target: { value: '0' } });
    expect(loadPrefs().capacityTargets).toEqual({ ...defaults, decodeRate: 18.5 });
    await user.click(planner().getByRole('button', { name: 'Reset targets' }));
    expect(loadPrefs().capacityTargets).toEqual(defaults);
    expect(planner().getByRole('heading')).toHaveTextContent('2 streams');
  });

  it('previews valid prefixes while typing 101% but never saves them when the field is invalid', async () => {
    const user = userEvent.setup();
    usePrefs.getState().set({ capacityTargets: defaults });
    const run = runFor([makeRow(1), makeRow(2), makeRow(4, { ok: 127, failed: 1, decode_samples: 127 })]);
    const { unmount } = render(<StreamsSection run={run} />);
    const failures = planner().getByRole('textbox', { name: /Failed requests/ });
    await user.clear(failures);
    await user.keyboard('10');
    expect(planner().getByRole('heading')).toHaveTextContent('4 streams');
    expect(loadPrefs().capacityTargets?.failurePct).toBe(0);
    await user.keyboard('1{Enter}');
    expect(failures).toHaveValue('101');
    expect(failures).toHaveAttribute('aria-invalid', 'true');
    await user.tab();
    expect(loadPrefs().capacityTargets?.failurePct).toBe(0);
    expect(usePrefs.getState().capacityTargets?.failurePct).toBe(0);
    unmount();
    render(<StreamsSection run={run} />);
    expect(planner().getByRole('textbox', { name: /Failed requests/ })).toHaveValue('0');
    expect(planner().getByRole('heading')).toHaveTextContent('2 streams');
  });

  it('commits on Enter, restores the last completed edit on Escape and resets invalid drafts', async () => {
    const user = userEvent.setup();
    render(<StreamsSection run={runFor([makeRow(1), makeRow(2), makeRow(4)])} />);
    const latency = planner().getByRole('textbox', { name: /First token/ });
    await user.clear(latency);
    await user.keyboard('850{Enter}');
    expect(loadPrefs().capacityTargets?.firstTokenMs).toBe(850);
    expect(latency).toHaveFocus();
    await user.keyboard('{Control>}a{/Control}250');
    expect(planner().getByRole('heading')).toHaveTextContent('No recorded match');
    await user.keyboard('{Escape}');
    expect(latency).toHaveValue('850');
    expect(loadPrefs().capacityTargets?.firstTokenMs).toBe(850);
    expect(planner().getByRole('heading')).toHaveTextContent('4 streams');
    await user.clear(latency);
    await user.keyboard('{Escape}');
    expect(latency).toHaveValue('850');
    await user.clear(latency);
    await user.click(planner().getByRole('button', { name: 'Reset targets' }));
    expect(latency).toHaveValue('750');
    expect(loadPrefs().capacityTargets).toEqual(defaults);
  });

  it('keeps raw measurements but withholds a recommendation from only the client that received mixed models', () => {
    const base = runFor([makeRow(1), makeRow(2), makeRow(4)]);
    const other = nodeState({ node_id: 'spark2', status: 'succeeded', detail: base.node_states?.spark1?.detail });
    const results = ['spark1', 'spark2'].map((node) => result({
      node_id: node, metric: 'out_tok_s_c1', value: 20,
      extras: { model: 'chat', requests: 128, response_model_inconsistent: node === 'spark1' },
    }));
    render(<StreamsSection run={{ ...base, results, nodes: ['spark1', 'spark2'], node_states: { ...base.node_states, spark2: other } }} />);
    expect(screen.getByText(/different models during this sweep/)).toBeInTheDocument();
    expect(screen.queryByText(/Highest match/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Review validation run' })).toBeNull();
    expect(screen.getByRole('table', { name: /Concurrency sweep/ })).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'spark2' }));
    expect(planner().getByRole('heading')).toHaveTextContent('Highest match · 4 streams');
  });

  it('validates only the selected benchmark client when loopback resolves differently by node', () => {
    const base = runFor([makeRow(1), makeRow(2), makeRow(4)]);
    const detail = { llm: { levels: [makeRow(1), makeRow(2), makeRow(4, { ttft_p95_ms: 900 })] } };
    const other = nodeState({ node_id: 'spark2', status: 'succeeded', detail });
    render(<StreamsSection run={{ ...base, nodes: ['spark1', 'spark2'], node_states: { ...base.node_states, spark2: other } }} />);
    const link = () => planner().getByRole('link', { name: 'Review validation run' });
    expect(planner().getByRole('heading')).toHaveTextContent('4 streams');
    expect(link()).toHaveAttribute('href', '/benchmarks?configure=llm-inference&from=abc123&validation=1&validateNode=spark1');
    fireEvent.click(screen.getByRole('radio', { name: 'spark2' }));
    expect(planner().getByRole('heading')).toHaveTextContent('2 streams');
    expect(link()).toHaveAttribute('href', '/benchmarks?configure=llm-inference&from=abc123&validation=1&validateNode=spark2');
  });

  it('preserves a change from the comparison tab while editing a different target', async () => {
    const user = userEvent.setup();
    render(<StreamsSection run={runFor([makeRow(1), makeRow(2), makeRow(4)])} />);
    const field = planner().getByRole('textbox', { name: /First token/ });
    await user.clear(field);
    await user.keyboard('900');
    act(() => {
      savePrefs({ ...loadPrefs(), capacityTargets: { ...defaults, decodeRate: 35 } });
      window.dispatchEvent(new StorageEvent('storage', { key: PREFS_KEY }));
    });
    expect(field).toHaveValue('900');
    expect(planner().getByRole('heading')).toHaveTextContent('No recorded match');
    await user.tab();
    expect(loadPrefs().capacityTargets).toEqual({ firstTokenMs: 900, decodeRate: 35, failurePct: 0 });
  });

  it('responds to persisted preferences and distinguishes estimated, limited and missing data', () => {
    const rows = [makeRow(1), makeRow(2), makeRow(4, { completion_tokens_source: 'estimate', decode_samples: 4 })];
    const { rerender } = render(<StreamsSection run={runFor(rows)} />);
    expect(planner().getByText(/estimates from streamed chunks/)).toBeVisible();
    expect(planner().getByText('Quick estimate')).toBeVisible();
    expect(planner().getByText(/128 of 128 requests succeeded/)).toHaveTextContent('4 decode samples');
    act(() => {
      savePrefs({ ...loadPrefs(), capacityTargets: { ...defaults, firstTokenMs: 400 } });
      window.dispatchEvent(new StorageEvent('storage', { key: PREFS_KEY }));
    });
    expect(planner().getByRole('heading')).toHaveTextContent('No recorded match');
    rerender(<StreamsSection run={runFor(rows.map((r) => ({ ...r, decode_tok_s_p10: null })))} />);
    expect(planner().getByRole('heading')).toHaveTextContent('Insufficient data');
    rerender(<StreamsSection run={runFor(rows.map((r) => ({ ...r, ttft_p95_ms: 300, completion_tokens_source: null, decode_samples: null })))} />);
    expect(planner().getByText(/decode sample count unavailable/)).toBeVisible();
    expect(planner().getByText(/Token counts may be estimates/)).toBeVisible();
  });

  it('distinguishes unavailable measurements from failed requests', () => {
    const rows = [1, 2, 4].map((level) => makeRow(level, { ok: null, failed: null, decode_tok_s_p10: null }));
    render(<StreamsSection run={runFor(rows)} />);
    expect(planner().getByRole('heading')).toHaveTextContent('Insufficient data');
    expect(screen.getByRole('region', { name: 'Concurrency sweep' })).not.toHaveTextContent('every request failed');
  });
});
