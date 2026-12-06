import type { BenchRun, ClusterState } from '../lib/types';
import { useBench } from './bench';
import { useConnection } from './connection';
import { AUTH_CHANNEL_NAME, checkAuth, dispatch, retryConnection, startSession, stopSession } from './session';

const reply = (status: number, body: unknown = {}) =>
  vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));

describe('checkAuth', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the 200 body of /auth/me: signed out is not an HTTP error', async () => {
    vi.stubGlobal('fetch', reply(200, { authenticated: false, auth_required: true, demo: false }));
    expect(await checkAuth()).toBe('unauthorized');
    vi.stubGlobal('fetch', reply(200, { authenticated: true, auth_required: true, demo: false }));
    expect(await checkAuth()).toBe('ok');
  });

  it('still maps a 401 (older consoles), server errors and network failures', async () => {
    vi.stubGlobal('fetch', reply(401));
    expect(await checkAuth()).toBe('unauthorized');
    vi.stubGlobal('fetch', reply(500, { problem: { message: 'x', cause: '', fix: '' } }));
    expect(await checkAuth()).toBe('server');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    expect(await checkAuth()).toBe('unreachable');
  });
});

describe('multi-tab auth sync and reconnect reconciliation', () => {
  afterEach(() => {
    stopSession();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useBench.setState({ runs: {} });
    useConnection.setState({ status: 'connecting', everLive: false, retryAt: null, attempts: 0, lastError: null });
  });

  it('propagates sign-out via BroadcastChannel("sparkline.auth") and transitions sibling tab to unauthorized', () => {
    const channels: { name: string; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; onmessage: ((ev: { data: unknown }) => void) | null }[] = [];
    class FakeBroadcastChannel {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      postMessage = vi.fn();
      close = vi.fn();
      constructor(readonly name: string) {
        channels.push(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('fetch', reply(200, { authenticated: true }));

    const sock = startSession();
    expect(channels.some((c) => c.name === AUTH_CHANNEL_NAME)).toBe(true);
    const sub = channels.find((c) => c.name === AUTH_CHANNEL_NAME);
    sub?.onmessage?.({ data: { type: 'signed-out' } });

    expect(sock.getState().status).toBe('unauthorized');
    expect(useConnection.getState().status).toBe('unauthorized');

    stopSession();
    expect(sub?.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'signed-out' }));
  });

  it('falls back to localStorage storage events when BroadcastChannel is unavailable', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('fetch', reply(200, { authenticated: true }));
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    const sock = startSession();
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_CHANNEL_NAME, newValue: JSON.stringify({ type: 'signed-out' }) }));
    expect(sock.getState().status).toBe('unauthorized');

    stopSession();
    expect(setItem).toHaveBeenCalledWith(AUTH_CHANNEL_NAME, expect.stringContaining('"signed-out"'));
  });

  it('broadcasts signed-in across unauthorized -> connecting -> live transition, and avoids echoing remote signed-in', async () => {
    const channels: { name: string; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; onmessage: ((ev: { data: unknown }) => void) | null }[] = [];
    class FakeBroadcastChannel {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      postMessage = vi.fn();
      close = vi.fn();
      constructor(readonly name: string) {
        channels.push(this);
      }
    }
    const sockets: { onopen: ((ev: unknown) => void) | null; onmessage: ((ev: { data: unknown }) => void) | null; onclose: ((ev: unknown) => void) | null; onerror: ((ev: unknown) => void) | null; close: () => void }[] = [];
    class FakeWebSocket {
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      close = vi.fn();
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('WebSocket', FakeWebSocket);

    let authenticated = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/v1/auth/me') {
          return Promise.resolve(new Response(JSON.stringify({ authenticated, auth_required: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return Promise.resolve(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }),
    );

    const cluster: ClusterState = {
      nodes: [],
      settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
      demo: true,
      version: '0.5.0',
      server_time: 200,
    };

    const sock = startSession();
    await vi.waitFor(() => {
      expect(sock.getState().status).toBe('unauthorized');
    });

    // Tab A signs in: retryConnection() transitions unauthorized -> connecting -> live.
    authenticated = true;
    retryConnection();
    expect(sock.getState().status).toBe('connecting');

    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    sockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'hello', cluster }) });
    expect(sock.getState().status).toBe('live');

    const ch = channels.find((c) => c.name === AUTH_CHANNEL_NAME);
    expect(ch?.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'signed-in' }));
    ch?.postMessage.mockClear();

    // Remote sign-out -> unauthorized, then remote signed-in resumes without echoing signed-in back.
    ch?.onmessage?.({ data: { type: 'signed-out', tabId: 'other-tab' } });
    expect(sock.getState().status).toBe('unauthorized');

    ch?.onmessage?.({ data: { type: 'signed-in', tabId: 'other-tab' } });
    expect(sock.getState().status).toBe('reconnecting');
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    sockets[1]?.onmessage?.({ data: JSON.stringify({ type: 'hello', cluster }) });
    expect(sock.getState().status).toBe('live');
    expect(ch?.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'signed-in' }));
  });

  it('refreshes active benchmark run node_states on WS hello reconnect', async () => {
    const runningSummary: BenchRun = {
      id: 'run-active',
      bench_id: 'gpu-matmul',
      params: {},
      nodes: ['spark1'],
      status: 'running',
      created_ts: 100,
      started_ts: 100,
      finished_ts: null,
      progress: 0.4,
      phase: 'running',
      results: [],
      series: {},
      metadata: {},
      error: null,
      log_tail: [],
      baseline_for: false,
      params_key: '{}',
      baseline_run_id: null,
    };
    const nodeState = {
      run_id: 'run-active',
      bench_id: 'gpu-matmul',
      node_id: 'spark1',
      role: 'worker',
      status: 'running' as const,
      progress: 0.7,
      phase: 'compute',
      ready: true,
      started_ts: 100,
      finished_ts: null,
      results: [],
      series: {},
      metadata: {},
      error: null,
      log_tail: [],
    };
    const runningDetail: BenchRun = {
      ...runningSummary,
      progress: 0.7,
      node_states: { spark1: nodeState },
    };
    useBench.setState({ runs: { 'run-active': runningSummary } });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/v1/bench/runs') {
          return Promise.resolve(new Response(JSON.stringify([runningSummary]), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (url === '/api/v1/bench/runs/run-active') {
          return Promise.resolve(new Response(JSON.stringify(runningDetail), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return Promise.resolve(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }),
    );

    const cluster: ClusterState = {
      nodes: [],
      settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
      demo: true,
      version: '0.5.0',
      server_time: 200,
    };
    dispatch({ type: 'hello', cluster });

    await vi.waitFor(() => {
      expect(useBench.getState().runs['run-active']?.node_states).toEqual({ spark1: nodeState });
    });
  });
});
