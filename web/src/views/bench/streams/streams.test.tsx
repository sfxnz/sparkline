import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { announcer } from '../../../design/components/LiveAnnouncer';
import type { BenchRun } from '../../../lib/types';
import { LIVE_12, LIVE_32, LIVE_4, llmRun, nodeState, SHOWCASE_LIVE_4, showcaseDetail, showcaseParams, showcaseRun, simulate, snapshot, stream, type StreamInit } from './fixtures';
import { parseShowcase, showcaseMarkdown, streamMarkdown } from './model';
import { StreamsSection } from './StreamsSection';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

const params = (concurrency: number, sweep = false) => ({ base_url: 'http://10.0.0.48:8000', model: '', api: 'chat', prompt_tokens: 512, max_tokens: 128, concurrency, requests: 8, sweep });
const show = (run: BenchRun) => render(<StreamsSection run={run} />);
const cards = () => within(screen.getByRole('list', { name: /^Streams:/ })).getAllByRole('button');

describe('StreamsSection', () => {
  it('renders nothing for runs without stream data (older runs, a failure before streaming)', () => {
    expect(show(llmRun({ status: 'succeeded' })).container).toBeEmptyDOMElement();
    expect(show(llmRun({ status: 'failed' })).container).toBeEmptyDOMElement();
    expect(show(llmRun({ status: 'succeeded', live: { kind: 'tool-eval' } })).container).toBeEmptyDOMElement();
  });

  it('shows the planned grid as placeholders until the first snapshot, never an empty box', () => {
    const { container, unmount } = show(llmRun({ params: params(8), progress: 0.02 }));
    const panel = screen.getByRole('region', { name: 'Concurrency streams' });
    expect(panel).toHaveAttribute('aria-busy', 'true');
    expect(within(panel).getByText('Connecting to http://10.0.0.48:8000…')).toBeInTheDocument();
    expect(container.querySelectorAll('.strm-card.is-skeleton')).toHaveLength(8);
    unmount();
    // A sweep starts with one stream, and every level is already on the rail.
    const sweep = show(llmRun({ params: params(24, true), progress: 0 }));
    expect(sweep.container.querySelectorAll('.strm-card.is-skeleton')).toHaveLength(1);
    expect(within(screen.getByRole('list', { name: 'Concurrency levels' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'To come: 1 stream8 requests',
      'To come: 2 streams8 requests',
      'To come: 4 streams8 requests',
      'To come: 8 streams8 requests',
      'To come: 16 streams16 requests',
      'To come: 24 streams24 requests',
    ]);
  });

  it('drops the placeholders once the run is past start-up without streams (an agent that never sends them)', () => {
    expect(show(llmRun({ params: params(8), progress: 0.6 })).container).toBeEmptyDOMElement();
  });

  it('shows every stream as a labelled card: state as icon and word, live rate, text, tokens', () => {
    const { container, rerender } = show(llmRun({ params: params(4), live: LIVE_4 }));
    expect(screen.getByRole('region', { name: 'Concurrency streams' })).toHaveTextContent('4 streams in flight');
    const list = cards();
    const names = ['Stream #01: decoding, request 1 of 8', 'Stream #02: decoding, request 2 of 8', 'Stream #03: waiting, request 5 of 8', 'Stream #04: done, request 4 of 8'];
    expect(list.map((b) => b.getAttribute('aria-label'))).toEqual(names);
    // The live numbers are visible text; the name stays put as they change, so a focused card is not re-read.
    expect(list[0]).toHaveTextContent('46.8');
    expect(list[0]).toHaveTextContent('61 / 128');
    const next = { ...LIVE_4, streams: (LIVE_4.streams as Record<string, unknown>[]).map((x, i) => (i === 0 ? { ...x, tokens: 70, tok_s: 45.2 } : x)) };
    rerender(<StreamsSection run={llmRun({ params: params(4), live: next })} />);
    expect(cards()[0]).toHaveTextContent('70 / 128');
    expect(cards().map((b) => b.getAttribute('aria-label'))).toEqual(names);
    expect(within(list[0] as HTMLElement).getByText('Decoding')).toBeInTheDocument();
    expect(within(list[0] as HTMLElement).getByText('Thinking')).toBeInTheDocument();
    expect(within(list[2] as HTMLElement).getByText(/Waiting for first token/)).toBeInTheDocument();
    expect(within(list[3] as HTMLElement).getByText('Done')).toBeInTheDocument();
    for (const body of container.querySelectorAll('.strm-body:not(.strm-body--wait)')) expect(body).toHaveAttribute('aria-live', 'off');
    expect(container.querySelector('.strm-card--large')).not.toBeNull();
    // The aggregate output leads, with what it measures; requests count finished ones, failed or not.
    expect(screen.getByText('Aggregate output')).toBeInTheDocument();
    expect(screen.getByText(/All streams over the last 2 s/)).toBeInTheDocument();
    expect(screen.getByText('2 decoding, 1 waiting, 1 done')).toBeInTheDocument();
  });

  it('shows a failed stream’s message, and sizes cards by the stream count unless the viewer picks', () => {
    const r12 = show(llmRun({ params: params(12), live: LIVE_12 }));
    expect(screen.getByText('HTTP 503: the engine is overloaded, try again later')).toBeInTheDocument();
    expect(screen.getByText('1 failed')).toBeInTheDocument();
    expect(r12.container.querySelectorAll('.strm-card--medium')).toHaveLength(12);
    fireEvent.click(screen.getByRole('radio', { name: /^Compact/ }));
    expect(r12.container.querySelectorAll('.strm-card--compact')).toHaveLength(12);
    r12.unmount();
    const r32 = show(llmRun({ params: params(32), live: LIVE_32 }));
    expect(r32.container.querySelectorAll('.strm-card--compact')).toHaveLength(32);
    expect(screen.getAllByText(/^Waiting ·/)).toHaveLength(3); // one line: the short form
    expect(screen.getByRole('radio', { name: /^Compact/ })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: /^Text/ }));
    expect(r32.container.querySelectorAll('.strm-card--medium')).toHaveLength(32);
    r32.unmount();
    // A one-line card whose request failed before any text shows the failure itself.
    show(llmRun({ params: params(16), live: snapshot(Array.from({ length: 16 }, (_, i) => stream(i, i === 0 ? { state: 'error', error: 'HTTP 404: model not found' } : { state: 'decode', tokens: 9 }))) }));
    expect(cards()[0]).toHaveTextContent('HTTP 404: model not found');
  });

  it('shows the measured rates and counts together as soon as a snapshot arrives', async () => {
    // Exercise the usual motion-enabled path even if this test runs first.
    await import('../../../design/animate');
    const view = show(showcaseRun({ live: SHOWCASE_LIVE_4 }));
    const values = () => Array.from(view.container.querySelectorAll('.strm-hero__num, .strm-stats .stat__number'), (e) => e.textContent);
    const next = {
      ...SHOWCASE_LIVE_4,
      streams: Array.from({ length: 4 }, (_, i) => stream(i, { state: i === 0 ? 'decode' : 'done', tokens: 80 })),
      tok_s: 108, done: 3, ttft_p50_ms: 485, server_tok_s: 119,
    };
    view.rerender(<StreamsSection run={showcaseRun({ live: next })} />);
    expect(values()).toEqual(['108', '1', '3', '485', '119']);
    view.rerender(<StreamsSection run={showcaseRun({ live: { ...next, tok_s: null, ttft_p50_ms: null, server_tok_s: null } })} />);
    expect(values()).toEqual(['—', '1', '3', '—']);
  });

  it('types exactly the characters each snapshot appends', async () => {
    const at = (chars: number) => snapshot([stream(0, { state: 'decode', tokens: 20, chars })]);
    const { container, rerender } = show(llmRun({ params: params(1), live: at(60) }));
    const answer = () => container.querySelector('.strm-answer')?.textContent ?? '';
    const before = answer();
    expect(before).toHaveLength(60);
    rerender(<StreamsSection run={llmRun({ params: params(1), live: at(90) })} />);
    expect(answer().length).toBeLessThan(90); // still typing
    await waitFor(() => { expect(answer()).toHaveLength(90); }, { timeout: 3000 });
    expect(answer().startsWith(before)).toBe(true);
  });

  it('types a request’s first characters too: when it starts decoding, and when its answer starts after reasoning', async () => {
    const at = (p: StreamInit) => llmRun({ params: params(1), live: snapshot([stream(0, p)]) });
    const { container, rerender } = show(at({ state: 'wait', req: 1, elapsed_ms: 300 }));
    rerender(<StreamsSection run={at({ state: 'decode', req: 1, tokens: 15, chars: 60 })} />);
    const answer = () => container.querySelector('.strm-answer')?.textContent ?? '';
    expect(answer().length).toBeLessThan(60); // typing in, not all at once
    await waitFor(() => { expect(answer()).toHaveLength(60); }, { timeout: 3000 });

    rerender(<StreamsSection run={at({ state: 'decode', req: 2, tokens: 12, think_chars: 50, chars: 0 })} />);
    await waitFor(() => { expect(container.querySelector('.strm-think')).toHaveTextContent(/.{50}$/); }, { timeout: 3000 });
    expect(container.querySelector('.strm-answer')).toBeNull();
    rerender(<StreamsSection run={at({ state: 'decode', req: 2, tokens: 20, think_chars: 50, chars: 40 })} />);
    expect(answer().length).toBeLessThan(40);
    await waitFor(() => { expect(answer()).toHaveLength(40); }, { timeout: 3000 });
  });

  it('opens a stream large in a dialog that stays live', () => {
    const { rerender } = show(llmRun({ params: params(4), live: LIVE_4 }));
    fireEvent.click(cards()[0] as HTMLElement);
    const dialog = screen.getByRole('dialog', { name: 'Stream #01' });
    expect(dialog).toHaveTextContent('Request 1 of 8 · 4 streams');
    expect(dialog).toHaveTextContent('61 of 128');
    const next = { ...LIVE_4, streams: (LIVE_4.streams as Record<string, unknown>[]).map((s, i) => (i === 0 ? { ...s, tokens: 70 } : s)) };
    rerender(<StreamsSection run={llmRun({ params: params(4), live: next })} />);
    expect(screen.getByRole('dialog', { name: 'Stream #01' })).toHaveTextContent('70 of 128');
  });

  it('puts every level of a sweep on a rail and announces a new level once', () => {
    const spy = vi.spyOn(announcer, 'announce').mockImplementation(() => undefined);
    const sim = simulate({ concurrency: 8, sweep: true, requests: 8, maxTokens: 64 });
    const run = (t: number) => llmRun({ params: params(8, true), live: sim.liveAt(t) });
    const { rerender } = show(run((sim.starts[2] ?? 0) + 0.6));
    const steps = within(screen.getByRole('list', { name: 'Concurrency levels' })).getAllByRole('listitem');
    expect(steps.map((s) => s.getAttribute('aria-current'))).toEqual([null, null, 'step', null]);
    expect(steps[0]).toHaveTextContent(/^Finished: 1 stream[\d.]+ tok\/s$/);
    expect(steps[3]).toHaveTextContent('To come: 8 streams8 requests');
    expect(screen.getByRole('region', { name: 'Concurrency streams' })).toHaveTextContent('4 streams in flight · level 3 of 4');
    expect(spy).not.toHaveBeenCalled(); // not on first sight
    rerender(<StreamsSection run={run((sim.starts[3] ?? 0) + 0.6)} />);
    rerender(<StreamsSection run={run((sim.starts[3] ?? 0) + 1.1)} />);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('Level 4 of 4: 8 streams', 'warning');
    spy.mockRestore();
  });

  it('marks a level where every request failed as failed on the rail, not finished', () => {
    const live = snapshot([stream(0, { state: 'decode', tokens: 5 }), stream(1, { state: 'wait' })], {
      level: 2,
      levels: [1, 2, 4],
      level_index: 1,
      completed_levels: [{ level: 1, requests: 8, ok: 0, failed: 8, out_tok_s: null }],
    });
    show(llmRun({ params: params(4, true), live }));
    const [first] = within(screen.getByRole('list', { name: 'Concurrency levels' })).getAllByRole('listitem');
    expect(first).toHaveTextContent('Failed: 1 stream8 failed');
    expect(first).toHaveClass('tone-crit');
  });

  it('lets the viewer pick the node when several stream', () => {
    const base = llmRun({ params: params(4), live: LIVE_4 });
    const two: BenchRun = { ...base, nodes: ['spark1', 'spark2'], node_states: { ...base.node_states, spark2: nodeState({ node_id: 'spark2', live: LIVE_12 }) } };
    show(two);
    expect(cards()).toHaveLength(4);
    fireEvent.click(screen.getByRole('radio', { name: 'spark2' }));
    expect(cards()).toHaveLength(12);
  });
});

describe('after the run', () => {
  const sim = simulate({ concurrency: 32, sweep: true, requests: 8, maxTokens: 64, seed: 11 });

  it('compares the sweep’s levels in small multiples and a table, the peak level marked', () => {
    show(llmRun({ status: 'succeeded', params: params(32, true), live: sim.liveAt(sim.duration), detail: sim.detail() }));
    expect(screen.queryByRole('region', { name: 'Concurrency streams' })).toBeNull();
    const sweep = screen.getByRole('region', { name: 'Concurrency sweep' });
    expect(within(sweep).getAllByRole('img').map((c) => c.getAttribute('aria-label')?.split(':')[0])).toEqual(['Output tokens/s', 'Decode tokens/s per request', 'Time to first token']);
    const table = within(sweep).getByRole('table', { name: 'Concurrency sweep, one row per level' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[0]?.textContent.replace('Peak', ''))).toEqual(['1', '2', '4', '8', '16', '32']);
    expect(within(table).getAllByText('Peak')).toHaveLength(1);
    expect(within(table).getByRole('columnheader', { name: /Scaling efficiency/ })).toBeInTheDocument();
    expect(sweep).toHaveTextContent(/6 levels · output peaked at \d+ streams/);
  });

  it('draws every request of a level on a lane per stream, with a level picker and a data table', () => {
    show(llmRun({ status: 'succeeded', params: params(32, true), live: sim.liveAt(sim.duration), detail: sim.detail() }));
    const tl = screen.getByRole('region', { name: 'Stream timeline' });
    expect(within(tl).getByRole('img', { name: /^Stream timeline, 32 streams, 32 requests/ })).toBeInTheDocument();
    fireEvent.click(within(tl).getByRole('radio', { name: '8 streams' }));
    expect(within(tl).getByRole('img', { name: /^Stream timeline, 8 streams, 8 requests/ })).toBeInTheDocument();
    fireEvent.click(within(tl).getByRole('button', { name: 'Stream timeline: data table' }));
    expect(within(within(tl).getByRole('table', { name: 'Requests at 8 streams' })).getAllByRole('row')).toHaveLength(9);
  });

  it('shows agent decode rates in both timeline readouts, leaves unmeasurable and failed rows blank and marks older estimates', () => {
    const cols = ['slot', 'req', 'sent', 'first', 'end', 'tokens', 'ok', 'decode_tok_s'];
    const rows = [
      [0, 1, 0, 0.25, 1.25, 51, 1, 80.5],
      [0, 2, 2, 2.25, 3.25, 51, 1, null],
      [0, 3, 4, 4.25, 5.25, 51, 0, 200],
    ];
    const run = (columns: string[]) => llmRun({
      status: 'succeeded', params: params(1), detail: { llm: { timeline: { 1: { cols: columns, rows } } } },
    });
    const { rerender } = show(run(cols));
    const timeline = within(screen.getByRole('region', { name: 'Stream timeline' }));
    const plot = timeline.getByRole('img');
    fireEvent.focus(plot);
    const tip = plot.querySelector('.strm-tip');
    expect(tip).toHaveTextContent('80.5 tok/s');
    fireEvent.keyDown(plot, { key: 'ArrowRight' });
    expect(tip).not.toHaveTextContent('tok/s');
    fireEvent.keyDown(plot, { key: 'ArrowRight' });
    expect(tip).toHaveTextContent('failed after');
    expect(tip).not.toHaveTextContent('tok/s');
    fireEvent.click(timeline.getByRole('button', { name: 'Stream timeline: data table' }));
    const values = () => within(timeline.getByRole('table')).getAllByRole('row').slice(1)
      .map((row) => within(row).getAllByRole('cell')[6]?.textContent);
    expect(values()).toEqual(['80.5', '—', '—']);
    expect(timeline.queryByText(/≈ marks estimates/)).toBeNull();
    rerender(<StreamsSection run={run(cols.slice(0, -1))} />);
    expect(values()).toEqual(['≈50.0', '≈50.0', '—']);
    expect(timeline.getByText(/≈ marks estimates/)).toBeVisible();
  });

  it('keeps the final outputs behind a disclosure; a cancelled run’s streams read as stopped', async () => {
    show(llmRun({ status: 'cancelled', params: params(32, true), live: sim.liveAt((sim.starts[3] ?? 0) + 0.8), detail: sim.detail(3) }));
    expect(screen.getByRole('region', { name: 'Concurrency sweep' })).toHaveTextContent('Stopped during level 4 of 6 · 3 levels recorded');
    expect(screen.queryByRole('region', { name: 'Capacity planner' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Review validation run' })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Stream timeline' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['1', '2', '4']);
    const outputs = screen.getByRole('region', { name: 'Final outputs' });
    expect(outputs).toHaveTextContent('The last text of each stream when the run was cancelled');
    expect(within(outputs).queryAllByRole('button')).toHaveLength(0);
    fireEvent.click(within(outputs).getByText('Show 8 streams'));
    await waitFor(() => { expect(within(outputs).getByText('Hide 8 streams')).toBeInTheDocument(); }); // the toggle event is async
    const stopped = within(outputs).getAllByRole('button').filter((b) => /: stopped/.test(b.getAttribute('aria-label') ?? ''));
    expect(stopped.length).toBeGreaterThan(0);
    expect(within(outputs).getAllByText('Stopped').length).toBe(stopped.length);
    // A stream stopped while it waited says so, rather than showing an empty box.
    const waited = stopped.find((card) => !card.querySelector('.strm-flow'));
    if (waited) expect(waited).toHaveTextContent('Stopped before the first token');
    fireEvent.click(stopped[0] as HTMLElement);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Last speed');
    expect(dialog).not.toHaveTextContent('Speed now');
  });

  it('says when every request of a sweep failed, instead of drawing empty charts', () => {
    const levels = [1, 2, 4, 8].map((level) => ({ level, requests: Math.max(8, level), ok: 0, failed: Math.max(8, level), out_tok_s: null, decode_tok_s_p50: null, ttft_p50_ms: null, ttft_p95_ms: null }));
    const live = snapshot([stream(0, { state: 'error', error: 'HTTP 404: model not found' })], { level: 8, levels: [1, 2, 4, 8], level_index: 3 });
    show(llmRun({ status: 'failed', params: params(8, true), live, detail: { llm: { levels, timeline: {} } } }));
    const sweep = screen.getByRole('region', { name: 'Concurrency sweep' });
    expect(sweep).toHaveTextContent('4 levels · every request failed');
    expect(sweep).toHaveTextContent('Capacity needs a complete, successful sweep.');
    expect(within(sweep).queryByText(/Highest match/)).toBeNull();
    expect(sweep).not.toHaveTextContent('Stopped during');
    expect(within(sweep).queryAllByRole('img')).toHaveLength(0);
    expect(sweep).toHaveTextContent('No request at any level produced a token, so there are no speeds or times to chart.');
    expect(within(sweep).getAllByText(/· 8 failed/)).toHaveLength(4);
  });

  it('shows a single-level run’s timeline and outputs, without a sweep panel', () => {
    const one = simulate({ concurrency: 4, sweep: false, requests: 8, maxTokens: 64 });
    show(llmRun({ status: 'succeeded', params: params(4), live: one.liveAt(one.duration), detail: one.detail() }));
    expect(screen.queryByRole('region', { name: 'Concurrency sweep' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Stream timeline' })).toHaveTextContent('8 requests at 4 streams');
    expect(screen.queryByRole('radiogroup', { name: 'Level' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Final outputs' })).toHaveTextContent('when the run finished');
  });

  it('renders exactly one Stream timeline landmark across updates and node switches (no duplicate keys)', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const sim2 = simulate({ concurrency: 16, sweep: true, requests: 8, maxTokens: 64, seed: 23 });
      const makeRun = (progress: number): BenchRun => {
        const base = llmRun({ status: 'succeeded', progress, params: params(32, true), live: sim.liveAt(sim.duration), detail: sim.detail() });
        return {
          ...base,
          nodes: ['spark1', 'ws1'],
          node_states: {
            ...base.node_states,
            ws1: nodeState({ node_id: 'ws1', status: 'succeeded', live: sim2.liveAt(sim2.duration), detail: sim2.detail() }),
          },
        };
      };
      const { rerender } = show(makeRun(1));
      expect(screen.getAllByRole('region', { name: 'Concurrency sweep' })).toHaveLength(1);
      expect(screen.getAllByRole('region', { name: 'Stream timeline' })).toHaveLength(1);
      expect(screen.getAllByRole('region', { name: 'Final outputs' })).toHaveLength(1);

      // Re-render with updated run props and switch nodes back and forth.
      rerender(<StreamsSection run={makeRun(1)} />);
      expect(screen.getAllByRole('region', { name: 'Stream timeline' })).toHaveLength(1);

      fireEvent.click(screen.getByRole('radio', { name: 'ws1' }));
      expect(screen.getAllByRole('region', { name: 'Concurrency sweep' })).toHaveLength(1);
      expect(screen.getAllByRole('region', { name: 'Stream timeline' })).toHaveLength(1);
      expect(screen.getAllByRole('region', { name: 'Final outputs' })).toHaveLength(1);

      fireEvent.click(screen.getByRole('radio', { name: 'spark1' }));
      expect(screen.getAllByRole('region', { name: 'Stream timeline' })).toHaveLength(1);

      const dupKeyWarnings = errSpy.mock.calls.filter((args) => args.some((a) => typeof a === 'string' && a.includes('same key')));
      expect(dupKeyWarnings).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('llm-showcase', () => {
  const showSc = (run: BenchRun) => render(<StreamsSection run={run} />);

  it('titles the live panel "Streams" and shows each stream’s prompt, and the server’s own tokens/s', () => {
    showSc(showcaseRun({ live: SHOWCASE_LIVE_4 }));
    const panel = screen.getByRole('region', { name: 'Streams' });
    expect(screen.queryByRole('region', { name: 'Concurrency streams' })).toBeNull();
    const list = cards();
    expect(list[0]).toHaveAttribute('aria-label', expect.stringMatching(/^Stream #01: decoding, Summarise a short article about a coastal town/) as string);
    expect(list[0]?.querySelector('.strm-card__prompt')).toHaveTextContent(/^Summarise a short article/);
    for (const card of list) expect(card).not.toHaveTextContent(/Request \d/); // one request per stream: no request numbers
    expect(within(panel).getByText('Server tok/s')).toBeInTheDocument();
    expect(within(panel).getByText('The server’s own count')).toBeInTheDocument();
    expect(within(panel).getByText(/^Sum of the decoding streams/)).toBeInTheDocument();
    fireEvent.click(list[0] as HTMLElement);
    expect(screen.getByRole('dialog', { name: 'Stream #01' })).toHaveTextContent(/Summarise a short article about a coastal town.* · 4 streams/);
  });

  it('leaves out the server’s rate when it reports none, and llm-inference cards keep their request numbers', () => {
    const { unmount } = showSc(showcaseRun({ live: { ...SHOWCASE_LIVE_4, server_tok_s: null } }));
    expect(screen.queryByText('Server tok/s')).toBeNull();
    unmount();
    show(llmRun({ params: { ...showcaseParams(4), concurrency: 4, requests: 8 }, live: LIVE_4 }));
    expect(screen.queryByText('Server tok/s')).toBeNull();
    expect(cards()[0]).toHaveTextContent('Request 1 of 8');
    expect(document.querySelector('.strm-card__prompt')).toBeNull();
  });

  it('shows a placeholder per stream until the first snapshot', () => {
    const { container } = showSc(showcaseRun({ params: showcaseParams(6), progress: 0.02 }));
    expect(screen.getByRole('region', { name: 'Streams' })).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelectorAll('.strm-card.is-skeleton')).toHaveLength(6);
    expect(screen.queryByRole('list', { name: 'Concurrency levels' })).toBeNull();
  });

  describe('after the run', () => {
    let writeText: Mock<(text: string) => Promise<void>>;
    beforeEach(() => {
      writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });

    it('shows every stream’s whole text, open and scrollable, with no sweep or timeline', () => {
      const detail = showcaseDetail(4, { each: (slot) => (slot === 0 ? { think_chars: 300 } : {}) });
      showSc(showcaseRun({ status: 'succeeded', live: SHOWCASE_LIVE_4, detail }));
      expect(screen.queryByRole('region', { name: 'Concurrency sweep' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Stream timeline' })).toBeNull();
      const outputs = screen.getByRole('region', { name: 'Final outputs' });
      expect(outputs).toHaveTextContent('4 streams · the whole text each wrote');
      const items = within(within(outputs).getByRole('list', { name: 'Final outputs' })).getAllByRole('listitem');
      expect(items).toHaveLength(4);
      const full = parseShowcase(detail)?.streams[1]?.text ?? '';
      expect(full.length).toBeGreaterThan(1000);
      const text = within(outputs).getByRole('region', { name: 'Text of stream #02' });
      expect(text).toHaveAttribute('tabindex', '0');
      expect(text).toHaveTextContent(full.slice(-80));
      expect(within(items[0] as HTMLElement).getByText('Thinking')).toBeInTheDocument();
      expect(within(items[0] as HTMLElement).getByText(/^Summarise a short article about a coastal town/)).toBeInTheDocument();
      expect(within(items[0] as HTMLElement).getByRole('article', { name: 'Stream #01: done' })).toBeInTheDocument();
      expect(within(outputs).queryByText(/fill-to-length|shortened/)).toBeNull();
    });

    it('copies one stream, or all of them, as Markdown', async () => {
      const detail = showcaseDetail(3);
      const streams = parseShowcase(detail)?.streams ?? [];
      showSc(showcaseRun({ status: 'succeeded', params: showcaseParams(3), detail }));
      const outputs = screen.getByRole('region', { name: 'Final outputs' });
      fireEvent.click(within(outputs).getByRole('button', { name: 'Copy stream #02' }));
      await waitFor(() => { expect(within(outputs).getByRole('button', { name: 'Copied stream #02' })).toBeInTheDocument(); });
      expect(writeText).toHaveBeenLastCalledWith(streams[1] && streamMarkdown(streams[1]));
      expect(within(outputs).getByRole('status')).toHaveTextContent('Copied stream #02');
      fireEvent.click(within(outputs).getByRole('button', { name: 'Copy all' }));
      await waitFor(() => { expect(within(outputs).getByRole('status')).toHaveTextContent('Copied all 3 streams as Markdown'); });
      expect(writeText).toHaveBeenLastCalledWith(showcaseMarkdown(streams));
      expect(writeText.mock.lastCall?.[0]).toMatch(/^## Stream #01\n\n> Summarise/);
    });

    it('says when the clipboard is blocked', async () => {
      writeText.mockImplementation(() => Promise.reject(new Error('denied')));
      const exec = vi.fn(() => false);
      Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
      try {
        showSc(showcaseRun({ status: 'succeeded', detail: showcaseDetail(2) }));
        fireEvent.click(screen.getByRole('button', { name: 'Copy all' }));
        await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('The browser blocked the clipboard'); });
        expect(exec).toHaveBeenCalledWith('copy'); // the fallback for plain-http consoles was tried
      } finally {
        Reflect.deleteProperty(document, 'execCommand');
      }
    });

    it('shows a failed stream’s message, and says when fill to length was rejected or texts were shortened', () => {
      const detail = showcaseDetail(4, { each: (slot) => (slot === 2 ? { state: 'error', error: 'HTTP 503: overloaded' } : {}), fill: { requested: true, applied: false }, truncated: true });
      showSc(showcaseRun({ status: 'succeeded', detail }));
      const outputs = screen.getByRole('region', { name: 'Final outputs' });
      expect(within(outputs).getByRole('article', { name: 'Stream #03: failed, HTTP 503: overloaded' })).toHaveTextContent('Failed before the first token.');
      expect(outputs).toHaveTextContent('The server rejected the fill-to-length options, so each stream ended when the model did. The longest outputs were shortened to keep the run record small.');
    });

    it('falls back to the last snapshot when the run recorded no outputs (cancelled)', async () => {
      showSc(showcaseRun({ status: 'cancelled', live: SHOWCASE_LIVE_4 }));
      const outputs = screen.getByRole('region', { name: 'Final outputs' });
      expect(outputs).toHaveTextContent('The last text of each stream when the run was cancelled');
      expect(within(outputs).queryByRole('button', { name: 'Copy all' })).toBeNull();
      fireEvent.click(within(outputs).getByText('Show 4 streams'));
      await waitFor(() => { expect(within(outputs).getByText('Hide 4 streams')).toBeInTheDocument(); });
      const stopped = within(outputs).getAllByRole('button', { name: /^Stream #01: stopped, Summarise/ });
      expect(stopped).toHaveLength(1);
      // M10: inside expanded <details>, Copy copies the fallback snapshot as Markdown.
      fireEvent.click(within(outputs).getByRole('button', { name: 'Copy' }));
      await waitFor(() => { expect(within(outputs).getByRole('status')).toHaveTextContent('Copied'); });
    });

    it('renders nothing when a showcase run has neither outputs nor a snapshot', () => {
      expect(showSc(showcaseRun({ status: 'failed' })).container).toBeEmptyDOMElement();
    });
  });

  describe('M10 StreamDialog Copy/Pause follow and touch plot pinning', () => {
    let writeText: Mock;
    beforeEach(() => {
      writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });

    it('bounds compact previews without losing earlier text, a Unicode boundary, or the latest request', async () => {
      const at = (answer: string, req = 1) => llmRun({
        params: params(32),
        live: snapshot(Array.from({ length: 32 }, (_, i) => ({
          ...stream(i, { state: 'decode', req: i ? i + 1 : req, tokens: 80, chars: Array.from(answer).length }),
          text: Array.from(answer).slice(-280).join(''),
        }))),
      });
      const first = 'a'.repeat(240);
      const full = first + '🌱' + 'b'.repeat(159);
      const { rerender } = show(at(first));
      const card = cards()[0] as HTMLElement;
      const name = card.getAttribute('aria-label');
      rerender(<StreamsSection run={at(full)} />);
      expect(card.querySelector('.strm-line__inner')?.textContent).toBe('b'.repeat(159));
      expect(card.getAttribute('aria-label')).toBe(name);
      fireEvent.click(card);
      const dialog = screen.getByRole('dialog', { name: 'Stream #01' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Pause follow' }));
      rerender(<StreamsSection run={at('next request', 33)} />);
      expect(card.querySelector('.strm-line__inner')?.textContent).toBe('next request');
      expect(dialog.querySelector('.strm-answer')?.textContent).toBe(full);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
      await waitFor(() => { expect(writeText).toHaveBeenCalledWith(full); });
    });

    it('copies stream output and pauses/resumes live follow in StreamDialog', async () => {
      const s1 = stream(0, { state: 'decode', tokens: 10, chars: 30 });
      const s2 = stream(0, { state: 'decode', tokens: 20, chars: 90 });
      const text1 = typeof s1.text === 'string' ? s1.text : '';
      const text2 = typeof s2.text === 'string' ? s2.text : '';
      const r1 = llmRun({ params: params(1), live: snapshot([s1]) });
      const { rerender } = show(r1);
      fireEvent.click(cards()[0] as HTMLElement);
      const dlg = screen.getByRole('dialog', { name: 'Stream #01' });

      const pauseBtn = within(dlg).getByRole('button', { name: 'Pause follow' });
      expect(pauseBtn).toHaveAttribute('aria-pressed', 'false');
      expect(within(dlg).getByText(text1)).toBeInTheDocument();

      fireEvent.click(pauseBtn);
      expect(within(dlg).getByRole('button', { name: 'Pause follow' })).toHaveAttribute('aria-pressed', 'true');
      expect(within(dlg).getByText('Paused')).toBeInTheDocument();
      expect(dlg.querySelector('.strm-dialog__scroll')).toHaveClass('is-paused');

      // While paused, incoming tokens do not move the frozen view.
      const r2 = llmRun({ params: params(1), live: snapshot([s2]) });
      rerender(<StreamsSection run={r2} />);
      expect(within(dlg).queryByText(text2)).toBeNull();

      // Copy copies the currently viewed frozen text, then resuming catches up to latest tokens.
      fireEvent.click(within(dlg).getByRole('button', { name: 'Copy' }));
      await waitFor(() => { expect(within(dlg).getByRole('status')).toHaveTextContent('Copied stream #01'); });
      expect(writeText).toHaveBeenCalledWith(text1);

      fireEvent.click(within(dlg).getByRole('button', { name: 'Pause follow' }));
      expect(within(dlg).getByRole('button', { name: 'Pause follow' })).toHaveAttribute('aria-pressed', 'false');
      await waitFor(() => { expect(within(dlg).getByText(text2)).toBeInTheDocument(); });
    });

    it('pins sweep and timeline readouts on touch pointerDown', () => {
      const levels = [
        { level: 1, requests: 8, ok: 8, failed: 0, out_tok_s: 30, decode_tok_s_p50: 30, ttft_p50_ms: 40, ttft_p95_ms: 60 },
        { level: 4, requests: 8, ok: 8, failed: 0, out_tok_s: 80, decode_tok_s_p50: 25, ttft_p50_ms: 55, ttft_p95_ms: 80 },
      ];
      const one = simulate({ concurrency: 2, sweep: false, requests: 4, maxTokens: 32 });
      const timeline = (one.detail() as { llm: { timeline: Record<string, unknown> } }).llm.timeline;
      const r = llmRun({ status: 'succeeded', params: params(4, true), detail: { llm: { levels, timeline } } });
      show(r);
      const sweep = screen.getByRole('region', { name: 'Concurrency sweep' });
      const sweepPlot = sweep.querySelector('.strm-chart__plot') as HTMLElement;
      vi.spyOn(sweepPlot, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 200, width: 200, top: 0, bottom: 100, height: 100, x: 0, y: 0, toJSON: () => ({}) });
      fireEvent.pointerDown(sweepPlot, { pointerType: 'touch', clientX: 10 });
      expect(sweep.querySelector('.strm-chart__readout')).toHaveTextContent('1 stream');
      fireEvent.pointerDown(document.body, { pointerType: 'touch' });
      expect(sweep.querySelector('.strm-chart__readout')).toBeNull();

      const tl = screen.getByRole('region', { name: 'Stream timeline' });
      const lanes = tl.querySelector('.strm-lanes') as HTMLElement;
      vi.spyOn(lanes, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 640, width: 640, top: 0, bottom: 100, height: 100, x: 0, y: 0, toJSON: () => ({}) });
      fireEvent.pointerDown(lanes, { pointerType: 'touch', clientX: 80, clientY: 10 });
      expect(tl.querySelector('.strm-tip--lanes')).not.toBeNull();
      fireEvent.pointerDown(document.body, { pointerType: 'touch' });
      expect(tl.querySelector('.strm-tip--lanes')).toBeNull();
    });
  });
});

describe('typewriter', () => {
  it('reveals instantly under reduced motion', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false }));
    try {
      const at = (chars: number) => snapshot([stream(0, { state: 'decode', tokens: 20, chars })]);
      const { container, rerender } = show(llmRun({ params: params(1), live: at(60) }));
      act(() => { rerender(<StreamsSection run={llmRun({ params: params(1), live: at(90) })} />); });
      expect(container.querySelector('.strm-answer')?.textContent).toHaveLength(90);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
