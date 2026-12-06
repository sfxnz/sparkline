// Bootstrap: auth check -> WebSocket -> dispatch messages into the stores.
import { create } from 'zustand';
import { ApiError, api, benchApi, onUnauthorized, recipesApi, streamUrl } from '../lib/api';
import { INITIAL_CONN_STATE, ReconnectingSocket, type AuthResult } from '../lib/ws';
import type { WsMessage } from '../lib/types';
import { announce } from '../design/components/LiveAnnouncer';
import { useBench } from './bench';
import { receiveHelloOnboarding, receiveOnboarding } from './onboarding';
import { useCluster } from './cluster';
import { useConnection } from './connection';
import { MAX_EVENTS, mergeEvents, useEvents } from './events';
import { historyCache, seedLive } from './history';
import { liveStore } from './live';
import { useServes } from './serve';

/** What /auth/me last said about this console. `firstRun`: nobody has signed in to it yet. */
export const useAuthInfo = create<{ firstRun: boolean }>()(() => ({ firstRun: false }));

const sessionChangeListeners = new Set<() => void>();

/** Subscribe to session resets/reconnects (e.g. to invalidate lazy caches like the command palette's bench catalog). */
export function onSessionChange(cb: () => void): () => void {
  sessionChangeListeners.add(cb);
  return () => { sessionChangeListeners.delete(cb); };
}

function notifySessionChange(): void {
  for (const cb of sessionChangeListeners) cb();
}

export async function checkAuth(): Promise<AuthResult> {
  try {
    const me = await api.me();
    useAuthInfo.setState({ firstRun: me.first_run === true });
    return me.authenticated === false ? 'unauthorized' : 'ok';
  } catch (e) {
    if (e instanceof ApiError) return e.kind === 'unauthorized' ? 'unauthorized' : e.kind === 'unreachable' ? 'unreachable' : 'server';
    return 'unreachable';
  }
}

let sessionGeneration = 0;

export function dispatch(msg: WsMessage): void {
  switch (msg.type) {
    case 'hello': {
      const gen = ++sessionGeneration;
      const known = new Set(msg.cluster.nodes.map((n) => n.node_id));
      for (const id of useCluster.getState().order) if (!known.has(id)) liveStore.removeNode(id);
      for (const n of msg.cluster.nodes) if (n.status !== 'online') liveStore.endRun(n.node_id);
      useCluster.getState().setHello(msg.cluster);
      receiveHelloOnboarding(msg.cluster.onboarding ?? null);
      historyCache.clear();
      notifySessionChange();
      void seedLive([...known], liveStore, 900, () => sessionGeneration === gen);
      void loadEvents(); // every (re)connect: events raised while disconnected are back-filled too
      // Reconcile bench/serve stores on reconnect if already populated (avoids extra boot fetches when empty).
      const benchRuns = useBench.getState().runs;
      if (Object.keys(benchRuns).length > 0) {
        const prevActiveIds = new Set(
          Object.values(benchRuns)
            .filter((r) => r.status === 'queued' || r.status === 'running')
            .map((r) => r.id),
        );
        void benchApi.runs().then((runs) => {
          if (sessionGeneration !== gen) return;
          useBench.getState().upsertMany(runs);
          const curRuns = useBench.getState().runs;
          const toRefresh = new Set<string>(prevActiveIds);
          for (const r of Object.values(curRuns)) {
            if (r.status === 'queued' || r.status === 'running') toRefresh.add(r.id);
          }
          for (const id of toRefresh) {
            void benchApi.run(id).then((detail) => {
              if (sessionGeneration === gen) useBench.getState().upsert(detail);
            }, () => undefined);
          }
        }, () => undefined);
      }
      if (Object.keys(useServes.getState().serves).length > 0) {
        void recipesApi.serves().then((serves) => { if (sessionGeneration === gen) useServes.getState().upsert(serves); }, () => undefined);
      }
      break;
    }
    case 'sample':
      liveStore.pushSample(msg.sample);
      break;
    case 'node_status':
      if (msg.node.status !== 'online') liveStore.endRun(msg.node.node_id);
      useCluster.getState().setNode(msg.node);
      break;
    case 'event':
      useEvents.getState().receive(msg.event);
      if (msg.event.severity !== 'info' && msg.event.kind !== 'recovered') {
        announce(`${msg.event.severity === 'critical' ? 'Critical' : 'Warning'}: ${msg.event.title}`, msg.event.severity);
      }
      break;
    case 'bench':
      useBench.getState().upsert(msg.run);
      break;
    case 'serve':
      useServes.getState().upsert([msg.serve]);
      break;
    case 'settings':
      useCluster.getState().setSettings(msg.settings);
      break;
    case 'onboarding':
      receiveOnboarding(msg.onboarding);
      break;
    case 'ping':
      break;
  }
}

const EVENTS_RETRY_MS = 10_000;
let eventsRequest = 0;
let eventsRetry: ReturnType<typeof setTimeout> | null = null;

/**
 * Back-fill the events store from /api/v1/events, merged under whatever the stream already delivered. A refetch
 * after a reconnect keeps the timeline on screen ('ready' stays 'ready'); a failure is retried after 10 s.
 */
export function loadEvents(): Promise<void> {
  const id = ++eventsRequest;
  const gen = sessionGeneration;
  if (eventsRetry) clearTimeout(eventsRetry);
  eventsRetry = null;
  const st = useEvents.getState();
  if (st.load.status !== 'ready') useEvents.setState({ load: { status: 'loading' } });
  return api.events(MAX_EVENTS).then(
    (fetched) => {
      if (id !== eventsRequest || gen !== sessionGeneration) return;
      useEvents.setState((s) => ({ events: mergeEvents(s.events, fetched).slice(0, MAX_EVENTS), load: { status: 'ready' } }));
    },
    (error: unknown) => {
      if (id !== eventsRequest || gen !== sessionGeneration) return;
      if (useEvents.getState().load.status !== 'ready') useEvents.setState({ load: { status: 'error', error } });
      eventsRetry = setTimeout(() => {
        if (id === eventsRequest && gen === sessionGeneration) void loadEvents();
      }, EVENTS_RETRY_MS);
    },
  );
}

export const AUTH_CHANNEL_NAME = 'sparkline.auth';

const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

type AuthSyncEvent = { type: 'signed-in' | 'signed-out'; tabId?: string; ts?: number; nonce?: number };

let socket: ReconnectingSocket | null = null;
let offUnauthorized: (() => void) | null = null;
let authChannel: BroadcastChannel | null = null;
let authStorageFallbackActive = false;
let wasUnauthorized = false;

const handleOffline = () => {
  socket?.markOffline();
};

function handleAuthSyncMessage(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as Partial<AuthSyncEvent>;
  if (msg.tabId && msg.tabId === TAB_ID) return;
  if (msg.type === 'signed-out') {
    if (socket) {
      socket.markUnauthorized();
    } else {
      wasUnauthorized = true;
      useConnection.setState({
        status: 'unauthorized',
        everLive: useConnection.getState().everLive,
        retryAt: null,
        attempts: 0,
        lastError: null,
      });
    }
    notifySessionChange();
  } else if (msg.type === 'signed-in') {
    if (socket?.getState().status === 'unauthorized' || useConnection.getState().status === 'unauthorized') {
      wasUnauthorized = false;
      retryConnection();
    }
  }
}

function onAuthStorage(ev: StorageEvent): void {
  if (ev.key !== AUTH_CHANNEL_NAME || !ev.newValue) return;
  try {
    handleAuthSyncMessage(JSON.parse(ev.newValue));
  } catch {
    /* ignore malformed storage payload */
  }
}

function stopAuthSync(): void {
  if (authChannel) {
    try {
      authChannel.close();
    } catch {
      /* already closed */
    }
    authChannel = null;
  }
  if (authStorageFallbackActive && typeof window !== 'undefined') {
    window.removeEventListener('storage', onAuthStorage);
    authStorageFallbackActive = false;
  }
}

function startAuthSync(): void {
  stopAuthSync();
  if (typeof BroadcastChannel === 'function') {
    try {
      const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
      ch.onmessage = (ev) => { handleAuthSyncMessage(ev.data); };
      authChannel = ch;
      return;
    } catch {
      /* fall through to localStorage fallback */
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onAuthStorage);
    authStorageFallbackActive = true;
  }
}

export function broadcastAuth(type: 'signed-in' | 'signed-out'): void {
  const payload: AuthSyncEvent = { type, tabId: TAB_ID, ts: Date.now(), nonce: Math.random() };
  if (authChannel) {
    try {
      authChannel.postMessage(payload);
      return;
    } catch {
      /* fall through */
    }
  }
  if (typeof BroadcastChannel === 'function') {
    try {
      const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
      ch.postMessage(payload);
      ch.close();
      return;
    } catch {
      /* fall through to localStorage fallback */
    }
  }
  try {
    localStorage.setItem(AUTH_CHANNEL_NAME, JSON.stringify(payload));
  } catch {
    /* private mode / blocked storage */
  }
}

export function startSession(): ReconnectingSocket {
  if (socket) return socket;
  const s = new ReconnectingSocket({ url: () => streamUrl(), checkAuth, onMessage: dispatch });
  let lost = false;
  wasUnauthorized = s.getState().status === 'unauthorized';
  s.subscribe((state) => {
    // Announce the live -> lost transition and the recovery once each; the countdown itself stays silent.
    if (!lost && useConnection.getState().status === 'live' && (state.status === 'reconnecting' || state.status === 'offline')) {
      lost = true;
      announce('Connection to Sparkline lost. Reconnecting…', 'warning');
    } else if (lost && state.status === 'live') {
      lost = false;
      announce('Reconnected to Sparkline.', 'warning'); // 'info' is filtered by the announcer
    }
    if (state.status === 'unauthorized') {
      wasUnauthorized = true;
    } else if (state.status === 'live' && wasUnauthorized) {
      wasUnauthorized = false;
      broadcastAuth('signed-in');
    }
    useConnection.setState(state);
  });
  socket = s;
  offUnauthorized = onUnauthorized(() => { s.markUnauthorized(); });
  startAuthSync();
  window.addEventListener('online', retryConnection);
  window.addEventListener('offline', handleOffline);
  s.start();
  return s;
}

export function retryConnection(): void {
  socket?.retry();
}

export function stopSession(): void {
  wasUnauthorized = false;
  broadcastAuth('signed-out');
  stopAuthSync();
  sessionGeneration++;
  eventsRequest++;
  if (eventsRetry) {
    clearTimeout(eventsRetry);
    eventsRetry = null;
  }
  offUnauthorized?.();
  offUnauthorized = null;
  socket?.stop();
  socket = null;
  window.removeEventListener('online', retryConnection);
  window.removeEventListener('offline', handleOffline);
  useConnection.setState(INITIAL_CONN_STATE);
  notifySessionChange();
}
