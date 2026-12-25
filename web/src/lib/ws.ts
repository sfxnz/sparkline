// Reconnecting WebSocket client for /api/v1/stream.
// - Before every connection attempt it asks GET /api/v1/auth/me (a WebSocket cannot see an HTTP 401), so an expired
//   session lands on 'unauthorized' instead of looping.
// - Exponential backoff with full jitter: delay = random() * min(30 s, 1 s * 2^(attempt-1)); reset by a 'hello'.
// - Heartbeat: no message for 35 s (the console pings) => the socket is considered dead and replaced.
import type { WsMessage } from './types';
import { decodeSpk1, MetricRegistryClient, type DecodedBatchSample } from './wire';

export type ConnStatus = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'unauthorized';
export type ConnError = 'unreachable' | 'server' | 'socket' | null;
export type ReconnectPhase = { kind: 'trying' } | { kind: 'backoff'; retryAt: number };

export type ConnState =
  | { status: 'connecting'; everLive: false; retryAt: null; attempts: 0; lastError: null }
  | { status: 'live'; everLive: true; retryAt: null; attempts: 0; lastError: null }
  | {
      status: 'reconnecting';
      everLive: boolean;
      attempts: number;
      lastError: ConnError;
      phase: ReconnectPhase;
      /** Epoch ms of the next scheduled attempt when in backoff, else null. */
      retryAt: number | null;
    }
  | { status: 'offline'; everLive: boolean; retryAt: null; attempts: number; lastError: ConnError }
  | { status: 'unauthorized'; everLive: boolean; retryAt: null; attempts: 0; lastError: null };

export const INITIAL_CONN_STATE: ConnState = {
  status: 'connecting',
  everLive: false,
  retryAt: null,
  attempts: 0,
  lastError: null,
};

export type AuthResult = 'ok' | 'unauthorized' | 'unreachable' | 'server';

export interface SocketLike {
  readyState?: number;
  binaryType?: BinaryType;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface SocketOptions {
  url: () => string;
  checkAuth: () => Promise<AuthResult>;
  onMessage: (msg: WsMessage) => void;
  onBatch?: (samples: DecodedBatchSample[]) => void;
  createSocket?: (url: string) => SocketLike;
  now?: () => number;
  random?: () => number;
  isOnline?: () => boolean;
}

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 30_000;
export const HELLO_TIMEOUT_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 35_000;
export const HEARTBEAT_CHECK_INTERVAL_MS = 1000;

/** Append SPK1 binary stream query parameters while preserving any existing query string. */
export function appendBinaryStreamParams(rawUrl: string): string {
  const params: string[] = [];
  if (!/[?&]proto=/.test(rawUrl)) params.push('proto=bin');
  if (!/[?&]batch_ms=/.test(rawUrl)) params.push('batch_ms=250');
  if (!params.length) return rawUrl;
  return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}${params.join('&')}`;
}

/** Full-jitter backoff for the n-th consecutive failure (n >= 1). */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(random() * ceiling);
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export function isWsMessage(x: unknown): x is WsMessage {
  if (!isRecord(x) || typeof x.type !== 'string') return false;
  switch (x.type) {
    case 'hello':
      return isRecord(x.cluster) && Array.isArray(x.cluster.nodes);
    case 'sample':
      return isRecord(x.sample) && typeof x.sample.node_id === 'string' && typeof x.sample.ts === 'number';
    case 'node_status':
      return isRecord(x.node) && typeof x.node.node_id === 'string';
    case 'event':
      return isRecord(x.event) && typeof x.event.id === 'number';
    case 'bench':
      return isRecord(x.run) && typeof x.run.id === 'string';
    case 'serve':
      return isRecord(x.serve) && typeof x.serve.id === 'string';
    case 'settings':
      return isRecord(x.settings);
    case 'onboarding':
      return isRecord(x.onboarding);
    case 'guide_changed':
      return true;
    case 'ping':
      return typeof x.ts === 'number';
    default:
      return false;
  }
}

export class ReconnectingSocket {
  private state: ConnState = INITIAL_CONN_STATE;
  private readonly listeners = new Set<(s: ConnState) => void>();
  private socket: SocketLike | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private readonly registry = new MetricRegistryClient();
  /** Incremented on every attempt/stop so late async results from an older attempt are ignored. */
  private generation = 0;
  private running = false;
  private gotHello = false;
  private lastMessageAt = 0;
  private domListenersAttached = false;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly isOnline: () => boolean;

  constructor(private readonly opts: SocketOptions) {
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.isOnline = opts.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine);
  }

  private readonly onVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden) this.checkFreshness();
  };

  private readonly onOnline = () => {
    this.checkFreshness();
  };

  private attachDomListeners(): void {
    if (this.domListenersAttached) return;
    this.domListenersAttached = true;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibilityChange);
    if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline);
  }

  private detachDomListeners(): void {
    if (!this.domListenersAttached) return;
    this.domListenersAttached = false;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
  }

  getState = (): ConnState => this.state;

  subscribe = (fn: (s: ConnState) => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attachDomListeners();
    void this.attempt();
  }

  /** Try now, cancelling any scheduled attempt (Retry button, browser came back online). */
  retry(): void {
    if (!this.running) {
      this.start();
      return;
    }
    if (this.state.status === 'live') {
      this.checkFreshness();
      return;
    }
    void this.attempt();
  }

  /** Verify socket freshness on tab resume / online recovery and reconnect immediately if stale or backing off. */
  checkFreshness(): void {
    if (!this.running) return;
    if (this.state.status === 'live') {
      const closed = typeof this.socket?.readyState === 'number' && this.socket.readyState >= 2;
      const stale = this.now() - this.lastMessageAt >= HEARTBEAT_TIMEOUT_MS;
      if (closed || stale) this.drop();
      return;
    }
    if (this.state.status === 'reconnecting' || (this.state.status === 'offline' && this.isOnline())) {
      void this.attempt();
    }
  }

  /** Immediately transition to 'offline' when the browser fires its offline event. */
  markOffline(): void {
    if (!this.running || this.state.status === 'offline' || this.state.status === 'unauthorized') return;
    this.generation++;
    this.clearTimers();
    this.closeSocket();
    this.transition({
      status: 'offline',
      everLive: this.state.everLive,
      retryAt: null,
      attempts: this.state.attempts,
      lastError: this.state.lastError,
    });
  }

  /** Transition to 'unauthorized' when a REST call returns HTTP 401 while the stream is open. */
  markUnauthorized(): void {
    if (!this.running || this.state.status === 'unauthorized') return;
    this.generation++;
    this.clearTimers();
    this.closeSocket();
    this.transition({
      status: 'unauthorized',
      everLive: this.state.everLive,
      retryAt: null,
      attempts: 0,
      lastError: null,
    });
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.detachDomListeners();
    this.clearTimers();
    this.closeSocket();
  }

  private transition(next: ConnState): void {
    this.state = next;
    for (const fn of this.listeners) fn(this.state);
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer ?? undefined);
    clearTimeout(this.helloTimer ?? undefined);
    clearInterval(this.heartbeatInterval ?? undefined);
    this.retryTimer = this.helloTimer = this.heartbeatInterval = null;
  }

  private closeSocket(): void {
    const ws = this.socket;
    this.socket = null;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  private async attempt(): Promise<void> {
    const gen = ++this.generation;
    this.clearTimers();
    this.closeSocket();
    if (!this.isOnline()) {
      this.transition({
        status: 'offline',
        everLive: this.state.everLive,
        retryAt: null,
        attempts: this.state.attempts,
        lastError: this.state.lastError,
      });
      return; // the owner calls retry() on the browser 'online' event
    }
    if (this.state.attempts > 0 || this.state.everLive) {
      this.transition({
        status: 'reconnecting',
        everLive: this.state.everLive,
        attempts: this.state.attempts,
        lastError: this.state.lastError,
        phase: { kind: 'trying' },
        retryAt: null,
      });
    } else {
      this.transition(INITIAL_CONN_STATE);
    }

    let auth: AuthResult;
    try {
      auth = await this.opts.checkAuth();
    } catch {
      auth = 'unreachable';
    }
    if (gen !== this.generation) return;
    if (auth === 'unauthorized') {
      this.transition({
        status: 'unauthorized',
        everLive: this.state.everLive,
        retryAt: null,
        attempts: 0,
        lastError: null,
      });
      return;
    }
    if (auth !== 'ok') {
      this.scheduleRetry(auth);
      return;
    }

    let ws: SocketLike;
    try {
      ws = this.createSocket(appendBinaryStreamParams(this.opts.url()));
      ws.binaryType = 'arraybuffer';
    } catch {
      this.scheduleRetry('socket');
      return;
    }
    this.socket = ws;
    this.registry.clear();
    this.gotHello = false;
    this.lastMessageAt = this.now();
    this.helloTimer = setTimeout(() => {
      if (gen === this.generation && !this.gotHello) this.drop();
    }, HELLO_TIMEOUT_MS);
    ws.onmessage = (ev) => {
      if (gen !== this.generation) return;
      this.lastMessageAt = this.now();
      if (ev.data instanceof ArrayBuffer) {
        try {
          const frame = decodeSpk1(ev.data, this.registry);
          if (frame.kind === 'batch' && frame.samples.length > 0) {
            this.opts.onBatch?.(frame.samples);
          }
        } catch (err) {
          console.error('[ws] failed to decode binary stream frame', err);
        }
        return;
      }
      let msg: unknown;
      try {
        msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
      } catch {
        return; // malformed frame: ignore, the stream continues
      }
      if (!isWsMessage(msg)) return;
      try {
        this.opts.onMessage(msg);
      } catch (err) {
        console.error('[ws] failed to handle stream message', msg.type, err);
        return;
      }
      if (msg.type === 'hello') {
        this.gotHello = true;
        if (this.helloTimer) {
          clearTimeout(this.helloTimer);
          this.helloTimer = null;
        }
        this.startHeartbeatWatchdog(gen);
        this.transition({ status: 'live', everLive: true, retryAt: null, attempts: 0, lastError: null });
      }
    };
    ws.onclose = () => {
      if (gen === this.generation) this.drop();
    };
    ws.onerror = () => {
      /* a close event always follows */
    };
  }

  private startHeartbeatWatchdog(gen: number): void {
    clearInterval(this.heartbeatInterval ?? undefined);
    this.heartbeatInterval = setInterval(() => {
      if (gen !== this.generation) return;
      if (this.now() - this.lastMessageAt >= HEARTBEAT_TIMEOUT_MS) {
        this.drop();
      }
    }, HEARTBEAT_CHECK_INTERVAL_MS);
  }

  private drop(): void {
    this.closeSocket();
    if (!this.isOnline()) {
      this.clearTimers();
      this.transition({
        status: 'offline',
        everLive: this.state.everLive,
        retryAt: null,
        attempts: this.state.attempts,
        lastError: 'socket',
      });
      return;
    }
    this.scheduleRetry('socket');
  }

  private scheduleRetry(error: Exclude<ConnError, null>): void {
    this.clearTimers();
    const attempts = this.state.attempts + 1;
    const delay = backoffDelay(attempts, this.random);
    const retryAt = this.now() + delay;
    const gen = this.generation;
    this.transition({
      status: 'reconnecting',
      everLive: this.state.everLive,
      attempts,
      lastError: error,
      phase: { kind: 'backoff', retryAt },
      retryAt,
    });
    this.retryTimer = setTimeout(() => {
      if (gen === this.generation) void this.attempt();
    }, delay);
  }
}
