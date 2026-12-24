import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCallback, useRef, type ComponentType } from 'react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import sampleJson from '../test/fixtures/sample.json';
import { ApiError } from '../lib/api';
import type { ClusterState, Event, NodeInfo, NodeState, Sample } from '../lib/types';
import { announcer } from '../design/components/LiveAnnouncer';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { useEvents } from '../store/events';
import { usePrefs } from '../store/prefs';
import { useServes } from '../store/serve';
import { liveStore } from '../store/live';
import { dispatch } from '../store/session';
import { registerDirtyGuard, resolveDirtyPrompt, useUi } from '../store/ui';
import { serve } from '../views/recipes/fixtures';
import { CommandPaletteSlot, useGlobalShortcuts } from './App';
import { CommandPalette } from './CommandPalette';
import { ConnectionIndicator, connectionLabel } from './ConnectionIndicator';
import { problemCopy } from './ConnectionProblem';
import { loginErrorCopy } from './Login';
import { Shell, clearScrollHistoryForTests } from './Shell';
import { ShortcutsHelp } from './ShortcutsHelp';
import { useStaleBuild } from './staleBuild';
import { documentTitle, isNodeRouteActive, pageKey, pageTitle } from './routes';

const cluster: ClusterState = {
  nodes: ['spark1', 'spark2'].map((id) => ({ node_id: id, url: `http://${id}:9750`, status: 'online', since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null })),
  settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
  demo: true,
  version: '0.1.0',
  server_time: Date.now() / 1000,
};

describe('connection copy', () => {
  it('labels each connection state with text', () => {
    expect(connectionLabel({ status: 'live', retryAt: null }, 0).text).toBe('Live');
    expect(connectionLabel({ status: 'reconnecting', retryAt: 4000 }, 0).text).toBe('Reconnecting in 4 s');
    expect(connectionLabel({ status: 'reconnecting', retryAt: 100 }, 200).text).toBe('Reconnecting…');
    expect(connectionLabel({ status: 'offline', retryAt: null }, 0).text).toBe('Offline');
  });
  it('says "Connected", in the neutral tone, until a node has answered this console, and "Live" from then on', () => {
    const fresh = (id: string, first_seen: number | null): NodeState => ({ node_id: id, url: `http://${id}:9750`, status: 'offline', since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null, first_seen });
    useConnection.setState({ status: 'live', everLive: true });
    useCluster.getState().setHello({ ...cluster, demo: false, nodes: [fresh('spark1', null), fresh('spark2', null)] });
    render(<ConnectionIndicator />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent(/^Connected$/);
    expect(pill).toHaveClass('tone-stale');
    expect(pill.querySelector('.conn__dot--live')).toBeNull();
    // One node has answered, even if it is down now: the page has live data to show, as in 0.2.0.
    act(() => { useCluster.getState().setHello({ ...cluster, demo: false, nodes: [fresh('spark1', null), fresh('spark2', 1)] }); });
    expect(pill).toHaveTextContent(/^Live$/);
    expect(pill).toHaveClass('tone-ok');
    expect(pill.querySelector('.conn__dot--live')).not.toBeNull();
    // A console from before 0.3.0 sends no first_seen: its nodes have answered.
    act(() => { useCluster.getState().setHello(cluster); });
    expect(pill).toHaveTextContent(/^Live$/);
    // An empty live cluster (0 configured nodes) also reads "Live", not "Connected".
    act(() => { useCluster.getState().setHello({ ...cluster, demo: false, nodes: [] }); });
    expect(pill).toHaveTextContent(/^Live$/);
  });
  it('explains the no-backend state with a concrete fix', () => {
    expect(problemCopy({ status: 'reconnecting', lastError: 'unreachable' })).toMatchObject({ title: 'Can’t reach Sparkline' });
    expect(problemCopy({ status: 'reconnecting', lastError: 'unreachable' }).fix).toContain('`sparkline --demo`');
    expect(problemCopy({ status: 'offline', lastError: null }).title).toMatch(/offline/);
  });
  it('explains a wrong token', () => {
    expect(loginErrorCopy(new ApiError('unauthorized', 401, '')).title).toMatch(/wasn’t accepted/);
    expect(loginErrorCopy(new ApiError('unreachable', 0, '')).title).toMatch(/Can’t reach/);
  });
  it('titles pages', () => {
    expect(pageTitle('/')).toBe('Overview');
    expect(pageTitle('/node/spark2/gpu')).toBe('spark2');
    expect(pageTitle('/benchmarks/compare')).toBe('Benchmarks');
    expect(documentTitle('/recommendations')).toBe('Recommendations · Sparkline');
    expect(pageTitle('/fit')).toBe('Will it fit?');
    expect(documentTitle('/fit')).toBe('Will it fit? · Sparkline');
    expect(pageTitle('/recipes')).toBe('Recipes');
    expect(documentTitle('/recipes')).toBe('Recipes · Sparkline');
    expect(documentTitle('/alerts')).toBe('Alerts · Sparkline');
    expect(documentTitle('/node/spark2/gpu')).toBe('GPU · spark2 · Sparkline'); // each tab its own title
    expect(documentTitle('/node/spark2/thermals')).toBe('Thermals & Power · spark2 · Sparkline');
    expect(documentTitle('/node/spark2')).toBe('spark2 · Sparkline');
    expect(documentTitle('/wall')).toBe('Wall mode · Sparkline');
    expect(documentTitle('/login')).toBe('Sign in · Sparkline');
    expect(documentTitle('/nowhere')).toBe('Sparkline');
    expect(pageTitle('/node/%E0%A4%A')).toBe('%E0%A4%A');
    expect(isNodeRouteActive('/node/spark10', 'spark1')).toBe(false);
    expect(isNodeRouteActive('/node/spark1/gpu', 'spark1')).toBe(true);
    expect(pageKey('/benchmarks/runs/abc')).toBe('/benchmarks');
  });
});

describe('message dispatch', () => {
  it('routes hello, samples, node status and events into the stores; announces only warning/critical', () => {
    const spy = vi.spyOn(announcer, 'announce');
    dispatch({ type: 'hello', cluster });
    expect(useCluster.getState().order).toEqual(['spark1', 'spark2']);
    dispatch({ type: 'sample', node_id: 'spark1', sample: { ...(sampleJson as unknown as Sample), ts: 123 } });
    expect(liveStore.lastTs('spark1')).toBe(123);
    dispatch({ type: 'node_status', node: { ...(cluster.nodes[1] as NodeState), status: 'offline' } });
    expect(useCluster.getState().nodes.spark2?.status).toBe('offline');
    const ev = (id: number, severity: Event['severity']): Event => ({ id, ts: id, node_id: 'spark2', severity, kind: 'node', rule_id: null, title: `t${id}`, detail: '', metric: null, value: null, resolved_ts: null, acked: false });
    dispatch({ type: 'event', event: ev(1, 'info') });
    dispatch({ type: 'event', event: ev(2, 'critical') });
    expect(useEvents.getState().events.map((e) => e.id)).toEqual([2, 1]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('Critical: t2', 'critical');
    spy.mockRestore();
  });
  it('routes a serve into its store', () => {
    dispatch({ type: 'serve', serve: serve({ status: 'serving' }) });
    expect(useServes.getState().serves.sv1?.status).toBe('serving');
    useServes.setState({ serves: {} });
  });
});

describe('CommandPalette', () => {
  it('lets focus leave the search input before a shortcut removes the palette', () => {
    const { container } = render(<Router hook={memoryLocation({ path: '/' }).hook}><CommandPalette /></Router>);
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    expect(input).toHaveFocus();
    const focusOut = vi.fn();
    container.addEventListener('focusout', focusOut);
    act(() => { useUi.getState().setPalette(false); });
    expect(focusOut).toHaveBeenCalledOnce();
    expect(input).not.toBeInTheDocument();
  });

  it('is a combobox over a grouped listbox; filters fuzzily and runs with Enter', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    expect(input).toHaveFocus();
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-labelledby') && g.textContent ? true : false)).not.toContain(false);
    for (const name of ['Go to', 'Nodes', 'Actions']) expect(screen.getByRole('group', { name })).toBeInTheDocument();
    await user.type(input, 'sp2 gpu');
    const active = screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true');
    expect(active).toHaveTextContent('spark2 › GPU');
    expect(input).toHaveAttribute('aria-activedescendant', active?.id);
    await user.keyboard('{Enter}');
    expect(loc.history).toContain('/node/spark2/gpu');
    expect(useUi.getState().paletteOpen).toBe(false);
  });

  it('opens the fit estimator from a search for what it answers', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'model memory');
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Will it fit?');
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/fit');
  });

  it('goes to the recipes page', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'recipes');
    expect(screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')).toHaveTextContent('Recipes');
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/recipes');
  });

  it('finds metrics and individual benchmarks by name, and nothing unrelated', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    const spec = { id: 'gpu-matmul', name: 'GPU matmul throughput', category: 'compute', description: '', est_duration_s: 30, impact: {}, params: [], min_nodes: 1, max_nodes: 1, requires: [], availability: {} };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([spec]), { status: 200, headers: { 'content-type': 'application/json' } }));
    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
    await user.type(input, 'nccl');
    expect(options()).toEqual([]);
    await user.clear(input);
    await user.type(input, 'swap');
    expect(options()[0]).toBe('spark1 › Swap');
    expect(options().some((o) => o.includes('appearance'))).toBe(false);
    await user.clear(input);
    await user.type(input, 'unified memory');
    expect(options()[0]).toBe('spark1 › Unified memory');
    await user.clear(input);
    await user.type(input, 'matmul');
    expect(options()).toEqual(['GPU matmul throughput…']);
    await user.keyboard('{Enter}');
    expect(loc.history.at(-1)).toBe('/benchmarks?configure=gpu-matmul');
    fetchSpy.mockRestore();
  });

  it("names each node's memory by its layout, and finds the VRAM of a node whose GPUs keep their own", async () => {
    const user = userEvent.setup();
    const ws1 = { node_id: 'ws1', gpus: [0, 1].map((index) => ({ index, name: 'RTX', memory: 'dedicated', vram_total: 48 * 1024 ** 3 })), unsupported: [] } as unknown as NodeInfo;
    useCluster.getState().setHello({ ...cluster, nodes: [...cluster.nodes, { ...(cluster.nodes[0] as NodeState), node_id: 'ws1', info: ws1 }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
    await user.type(input, 'vram');
    expect(options()).toEqual(['ws1 › GPU memory']);
    await user.clear(input);
    await user.type(input, 'ws1 memory');
    expect(options()).toContain('ws1 › System memory');
    expect(options()).not.toContain('ws1 › Unified memory');
  });

  it('opens the getting-started guide again: tells the console and goes to the overview', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(new Response(JSON.stringify(url === '/api/v1/onboarding' ? { started: 1, finished: null, reopened: true, seen: [] } : []), { status: 200, headers: { 'content-type': 'application/json' } })));
    useCluster.getState().setHello({ ...cluster, onboarding: { started: 1, finished: 2, reopened: false, seen: [] } });
    const loc = memoryLocation({ path: '/settings', record: true });
    render(<Router hook={loc.hook}><CommandPalette /></Router>);
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'getting started');
    await user.keyboard('{Enter}');
    expect(fetchSpy).toHaveBeenCalledWith('/api/v1/onboarding', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ finished: false }) }));
    expect(loc.history.at(-1)).toBe('/');
    expect(useUi.getState()).toMatchObject({ paletteOpen: false, guideWanted: true });
    fetchSpy.mockRestore();
    useUi.setState({ guideWanted: false });
  });

  it('has no guide command on a console that does not keep onboarding (before 0.3.0)', async () => {
    const user = userEvent.setup();
    useCluster.getState().setHello(cluster);
    render(<Router hook={memoryLocation({ path: '/' }).hook}><CommandPalette /></Router>);
    act(() => { useUi.getState().setPalette(true); });
    await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'getting started');
    expect(screen.queryByRole('option', { name: /Open getting started/ })).toBeNull();
    act(() => { useUi.getState().setPalette(false); });
  });
});

describe('CommandPaletteSlot', () => {
  it('warms the palette chunk on mount so opening it is synchronous', async () => {
    useUi.getState().setPalette(false);
    useCluster.getState().setHello(cluster);
    const load = vi.fn(() => Promise.resolve(CommandPalette));
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPaletteSlot load={load} />
      </Router>,
    );
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => { await Promise.resolve(); });
    act(() => { useUi.getState().setPalette(true); });
    expect(screen.getByRole('combobox', { name: /Search views/ })).toHaveFocus();
    act(() => { useUi.getState().setPalette(false); });
  });

  it('resets modal state on chunk error and retries cleanly on the next open', async () => {
    useUi.getState().setPalette(false);
    useCluster.getState().setHello(cluster);
    let attempt = 0;
    const load = vi.fn(() => {
      attempt++;
      return attempt < 3 ? Promise.reject(new Error('chunk failed')) : Promise.resolve(CommandPalette);
    });
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPaletteSlot load={load} />
      </Router>,
    );
    // Initial mount attempt fails once and does not loop while closed.
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1); });
    expect(useUi.getState().modal).toBe('none');

    // First Ctrl+K retries, fails again, and closes the modal so shortcuts stay unblocked.
    act(() => { useUi.getState().setPalette(true); });
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2); });
    await waitFor(() => { expect(useUi.getState().modal).toBe('none'); });

    // Second Ctrl+K retries once network recovers and opens the palette.
    act(() => { useUi.getState().setPalette(true); });
    expect(await screen.findByRole('combobox', { name: /Search views/ })).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(3);
    act(() => { useUi.getState().setPalette(false); });
  });

  it('keeps global shortcuts unblocked while a palette chunk retry is pending, and blocks them once loaded', async () => {
    const user = userEvent.setup();
    useUi.getState().setPalette(false);
    useCluster.getState().setHello(cluster);
    usePrefs.getState().set({ theme: 'dark', singleKeyShortcuts: true });

    let rejectPendingRetry!: (err: Error) => void;
    let attempt = 0;
    const load = vi.fn<() => Promise<ComponentType>>(() => {
      attempt++;
      if (attempt === 1) return Promise.reject(new Error('initial preload failed'));
      if (attempt === 2) {
        return new Promise<ComponentType>((_resolve, reject) => {
          rejectPendingRetry = reject;
        });
      }
      return Promise.resolve(CommandPalette);
    });

    function Harness() {
      const readyRef = useRef(false);
      const isReady = useCallback(() => readyRef.current, []);
      const onReadyChange = useCallback((ready: boolean) => { readyRef.current = ready; }, []);
      useGlobalShortcuts(isReady);
      return <CommandPaletteSlot load={load} onReadyChange={onReadyChange} />;
    }

    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <Harness />
      </Router>,
    );

    // Wait for initial mount preload to fail.
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1); });

    // Press Ctrl+K: sets modal='palette' and kicks off an in-flight retry that has NOT settled yet.
    await user.keyboard('{Control>}k{/Control}');
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2); });
    expect(useUi.getState().modal).toBe('palette');
    expect(screen.queryByRole('combobox', { name: /Search views/ })).toBeNull();

    // Immediately pressing 't' and '2' while retry is still pending must NOT be swallowed.
    await user.keyboard('t');
    expect(usePrefs.getState().theme).toBe('light');
    await user.keyboard('2');
    expect(loc.history.at(-1)).toBe('/node/spark2');

    // Now the pending retry fails and clears modal state.
    act(() => { rejectPendingRetry(new Error('retry failed')); });
    await waitFor(() => { expect(useUi.getState().modal).toBe('none'); });

    // Once the chunk recovers and loads, pressing Ctrl+K opens the palette and blocks single-key shortcuts.
    await user.keyboard('{Control>}k{/Control}');
    expect(await screen.findByRole('combobox', { name: /Search views/ })).toBeInTheDocument();
    const themeBefore = usePrefs.getState().theme;
    // Dispatch directly on window (even before focus moves to the input) to verify modalOpen() blocks 't'.
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true })); });
    expect(usePrefs.getState().theme).toBe(themeBefore);

    act(() => { useUi.getState().setPalette(false); });
  });

  it('updates aria-expanded, skips the listbox on Tab, closes via Cancel, and shows a recoverable Banner on chunk error', async () => {
    const user = userEvent.setup();
    useUi.getState().setPalette(false);
    useCluster.getState().setHello(cluster);
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPalette />
      </Router>,
    );
    act(() => { useUi.getState().setPalette(true); });
    const input = screen.getByRole('combobox', { name: /Search views/ });
    expect(input).toHaveAttribute('aria-expanded', 'true');

    const listbox = screen.getByRole('listbox', { name: 'Results' });
    expect(listbox).toHaveAttribute('tabindex', '-1');

    // Tab moves straight from input to Cancel button without stopping on the listbox.
    await user.tab();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();

    // Typing a non-matching query sets aria-expanded="false".
    await user.click(input);
    await user.type(input, 'zzzznotfound');
    expect(input).toHaveAttribute('aria-expanded', 'false');

    // Clicking Cancel closes the palette.
    await user.click(cancel);
    expect(useUi.getState().paletteOpen).toBe(false);
  });

  it('surfaces a recoverable Banner when user-initiated palette load fails and retries cleanly', async () => {
    const user = userEvent.setup();
    useUi.getState().setPalette(false);
    useCluster.getState().setHello(cluster);
    let attempt = 0;
    const load = vi.fn(() => {
      attempt++;
      return attempt < 3 ? Promise.reject(new Error('network error')) : Promise.resolve(CommandPalette);
    });
    render(
      <Router hook={memoryLocation({ path: '/' }).hook}>
        <CommandPaletteSlot load={load} />
      </Router>,
    );
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(1); });
    // Initial background preload failure must not flash an error banner.
    expect(screen.queryByText('Couldn’t open command palette')).toBeNull();

    // User opens palette and chunk fails: banner appears.
    act(() => { useUi.getState().setPalette(true); });
    expect(await screen.findByText('Couldn’t open command palette')).toBeInTheDocument();

    // Retry succeeds and clears the error banner.
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: /Search views/ })).toBeInTheDocument();
    expect(screen.queryByText('Couldn’t open command palette')).toBeNull();
    act(() => { useUi.getState().setPalette(false); });
  });

  it('guards both go() and act-guide navigation with confirmDiscardIfDirty when dirty', async () => {
    const user = userEvent.setup();
    useUi.getState().setPalette(false);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ started: 1, finished: null, reopened: true, seen: [] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    useCluster.getState().setHello({ ...cluster, onboarding: { started: 1, finished: 2, reopened: false, seen: [] } });
    const loc = memoryLocation({ path: '/settings', record: true });

    render(
      <Router hook={loc.hook}>
        <CommandPalette />
      </Router>,
    );

    const unregister = registerDirtyGuard({ id: 'palette-dirty', isDirty: () => true, label: 'Settings' });
    try {
      // go() route command is gated by dirty prompt.
      act(() => { useUi.getState().setPalette(true); });
      await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'alerts');
      await user.keyboard('{Enter}');
      expect(loc.history.at(-1)).toBe('/settings');
      expect(useUi.getState().dirtyPrompt.open).toBe(true);
      act(() => { resolveDirtyPrompt(false); });
      expect(loc.history.at(-1)).toBe('/settings');

      // act-guide is also gated by dirty prompt until confirmed.
      act(() => { useUi.getState().setPalette(true); });
      await user.type(screen.getByRole('combobox', { name: /Search views/ }), 'getting started');
      await user.keyboard('{Enter}');
      expect(loc.history.at(-1)).toBe('/settings');
      expect(useUi.getState().dirtyPrompt.open).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      act(() => { resolveDirtyPrompt(true); });
      expect(loc.history.at(-1)).toBe('/');
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith('/api/v1/onboarding', expect.objectContaining({ method: 'PUT' }));
      });
    } finally {
      unregister();
      fetchSpy.mockRestore();
      useUi.setState({ guideWanted: false });
    }
  });
});

describe('global shortcuts and dirty guard', () => {
  it('supports g c, g f, /, armedChord feedback, and dirty-guard confirmation', async () => {
    const user = userEvent.setup();
    useUi.getState().setPalette(false);
    useUi.getState().setHelp(false);
    usePrefs.getState().set({ singleKeyShortcuts: true });
    useCluster.getState().setHello(cluster);

    function Harness() {
      useGlobalShortcuts();
      return <ShortcutsHelp />;
    }

    const loc = memoryLocation({ path: '/', record: true });
    render(
      <Router hook={loc.hook}>
        <Harness />
      </Router>,
    );

    await user.keyboard('g');
    expect(useUi.getState().armedChord).toBe('g');
    await user.keyboard('c');
    expect(useUi.getState().armedChord).toBeNull();
    expect(loc.history.at(-1)).toBe('/recommendations');

    await user.keyboard('gf');
    expect(loc.history.at(-1)).toBe('/fit');

    await user.keyboard('/');
    expect(useUi.getState().modal).toBe('palette');
    act(() => { useUi.getState().setPalette(false); });

    await user.keyboard('?');
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(screen.getByText('Go to Recommendations')).toBeInTheDocument();
    expect(screen.getByText('Go to Will it fit?')).toBeInTheDocument();
    act(() => { useUi.getState().setHelp(false); });

    const unregister = registerDirtyGuard({ id: 'test-dirty', isDirty: () => true, label: 'Alert rules' });
    await user.keyboard('go');
    // Blocked while dirtyPrompt is open.
    expect(loc.history.at(-1)).toBe('/fit');
    expect(useUi.getState().dirtyPrompt.open).toBe(true);
    act(() => { resolveDirtyPrompt(true); });
    expect(loc.history.at(-1)).toBe('/');
    unregister();
  });
});

describe('Shell', () => {
  afterEach(() => {
    clearScrollHistoryForTests();
    useStaleBuild.setState({ staleDetected: false, reason: null, failures: 0 });
    vi.restoreAllMocks();
  });

  it('uses <Link> for brand and Wall mode, omits <h1> from toolbar, renders <h1> on ConnectionProblem, and guards dirty link clicks', async () => {
    const user = userEvent.setup();
    useConnection.setState({ status: 'reconnecting', everLive: false, retryAt: null, attempts: 1, lastError: 'unreachable' });
    useCluster.getState().setHello(cluster);
    const loc = memoryLocation({ path: '/settings', record: true });

    render(
      <Router hook={loc.hook}>
        <Shell />
      </Router>,
    );

    // Brand and Wall mode are genuine navigation links.
    expect(screen.getByRole('link', { name: /Sparkline/ })).toHaveAttribute('href', '/');
    expect(screen.getByRole('link', { name: 'Wall mode' })).toHaveAttribute('href', '/wall');

    // Toolbar displays title visually without emitting <h1>; ConnectionProblem owns the page <h1>.
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent('Can’t reach Sparkline');

    // Armed chord hint and stale-build recovery banner render cleanly.
    act(() => {
      useUi.getState().setArmedChord('g');
      useStaleBuild.setState({ staleDetected: true, reason: 'fresh', failures: 1 });
    });
    expect(screen.getByText(/then o · a · b · c · f · r · s/)).toBeInTheDocument();
    expect(screen.getByText('A newer version of Sparkline is available')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('A newer version of Sparkline is available')).toBeNull();
    act(() => { useUi.getState().setArmedChord(null); });

    // Clicking sidebar link while dirty opens ConfirmDialog and waits for confirmation.
    const unregister = registerDirtyGuard({ id: 'settings-dirty', isDirty: () => true, label: 'Settings' });
    await user.click(screen.getByRole('link', { name: 'Alerts' }));
    expect(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeInTheDocument();
    expect(loc.history.at(-1)).toBe('/settings');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(loc.history.at(-1)).toBe('/settings');

    await user.click(screen.getByRole('link', { name: 'Alerts' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(loc.history.at(-1)).toBe('/alerts');
    unregister();
  });

  it('restores scroll position on popstate Back and resets scroll on push navigation', () => {
    useConnection.setState({ status: 'reconnecting', everLive: false, retryAt: null, attempts: 1, lastError: 'unreachable' });
    useCluster.getState().setHello(cluster);
    let scrollYValue = 0;
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollYValue });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation((_x, y) => {
      if (typeof y === 'number') scrollYValue = y;
    });
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    try {
      const loc = memoryLocation({ path: '/', record: true });
      const view = render(
        <Router hook={loc.hook}>
          <Shell />
        </Router>,
      );

      // Simulate scrolling down on '/'.
      scrollYValue = 420;
      act(() => { window.dispatchEvent(new Event('scroll')); });

      // Forward push navigation to '/alerts' resets scroll to 0.
      act(() => { loc.navigate('/alerts'); });
      view.rerender(
        <Router hook={loc.hook}>
          <Shell />
        </Router>,
      );
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
      expect(scrollYValue).toBe(0);

      // Simulate Back (popstate) returning to '/' -> restores 420.
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        loc.navigate('/');
      });
      view.rerender(
        <Router hook={loc.hook}>
          <Shell />
        </Router>,
      );
      expect(scrollToSpy).toHaveBeenCalledWith(0, 420);
      expect(scrollYValue).toBe(420);
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('measures rem changes without observing page growth, and tracks the toolbar only on desktop', () => {
    useConnection.setState({ status: 'reconnecting', everLive: false });
    useCluster.getState().setHello(cluster);
    const active = new Set<Element>();
    vi.stubGlobal('ResizeObserver', class {
      private targets = new Set<Element>();
      observe(el: Element) { this.targets.add(el); active.add(el); }
      disconnect() { this.targets.forEach((el) => active.delete(el)); }
    });
    const origWidth = window.innerWidth;
    const resize = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      act(() => { window.dispatchEvent(new Event('resize')); });
    };
    try {
      resize(320);
      const { container, unmount } = render(
        <Router hook={memoryLocation({ path: '/' }).hook}>
          <Shell />
        </Router>,
      );
      const toolbar = container.querySelector('.toolbar');
      expect(active).toContain(container.querySelector('.shell__rem-probe'));
      expect(active).not.toContain(document.documentElement);
      expect(active).not.toContain(toolbar);
      resize(1440);
      expect(active).toContain(toolbar);
      resize(390);
      expect(active).not.toContain(toolbar);
      expect(document.documentElement.style.getPropertyValue('--toolbar-offset')).toBe('0px');
      unmount();
      expect(active.size).toBe(0);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth });
      vi.unstubAllGlobals();
    }
  });

  it('auto-collapses sidebar at 200% root font scaling on 1440x900 and switches to mobile drawer at 1280x800', () => {
    useConnection.setState({ status: 'reconnecting', everLive: false, retryAt: null, attempts: 1, lastError: 'unreachable' });
    useCluster.getState().setHello(cluster);
    usePrefs.getState().set({ sidebarCollapsed: false });
    const origWidth = window.innerWidth;
    const origFontSize = document.documentElement.style.fontSize;

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
      document.documentElement.style.fontSize = '100%';
      const { container } = render(
        <Router hook={memoryLocation({ path: '/' }).hook}>
          <Shell />
        </Router>,
      );

      const shellEl = container.querySelector('.shell');
      expect(shellEl).not.toHaveClass('shell--collapsed');
      expect(shellEl).not.toHaveClass('shell--mobile');

      // 1440px / 32px (200% root font) = 45rem <= 61.5rem -> collapses sidebar without mobile drawer.
      act(() => {
        document.documentElement.style.fontSize = '200%';
        window.dispatchEvent(new Event('resize'));
      });
      expect(shellEl).toHaveClass('shell--collapsed');
      expect(shellEl).toHaveClass('shell--compact');
      expect(shellEl).not.toHaveClass('shell--mobile');

      // 1280px / 32px (200% root font) = 40rem <= 40rem -> mobile drawer + menu toggle.
      act(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
        window.dispatchEvent(new Event('resize'));
      });
      expect(shellEl).toHaveClass('shell--mobile');
      expect(screen.getByRole('button', { name: 'Open navigation menu' })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth });
      document.documentElement.style.fontSize = origFontSize;
    }
  });
});
