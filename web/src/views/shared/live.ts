// Unified freshness, live-buffer, range-wording and history helpers shared by Overview, Node tabs and Wall mode,
// so every screen agrees on freshness state, last-known readings, range labels, and shared refresh timers.
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '../../lib/api';
import { andList } from '../../lib/format';
import { dataOf, mapLoadable, useLoadable, type Loadable } from '../../lib/loadable';
import type { TimeRange } from '../../lib/prefs';
import type { HistoryResponse, NetIfInfo, NodeInfo, NodeStatus } from '../../lib/types';
import { serverNow, useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { historyCache, joinHistoryRefresh, type HistoryRange } from '../../store/history';
import { liveStore, type LiveStore } from '../../store/live';
import { startOfDay, sumCounters } from './energy';

// ------------------------------------------------------------------------------------------------ freshness

/** Values on screen are not live: the node is stale/offline/errored, or the browser lost the console. */
export const notLive = (status: NodeStatus | undefined, consoleLive: boolean): boolean =>
  !consoleLive || status === 'stale' || status === 'offline' || status === 'error';

/**
 * Discriminated freshness state for a node:
 *  - waiting: nothing received yet, expected soon (show skeletons)
 *  - live:    current live data
 *  - stale:   not live (console disconnected, node stale, or connecting with seeded data); show last values dimmed
 *  - down:    node offline or error; show last values dimmed if any, never infinite skeletons
 */
export type Freshness = 'waiting' | 'live' | 'stale' | 'down';

export interface NodeFreshness {
  freshness: Freshness;
  status: NodeStatus | undefined;
  hasData: boolean;
  stale: boolean;
  waiting: boolean;
}

/** True once the browser holds any data for this node (live sample or seeded history). */
export function useHasData(node: string, store: LiveStore = liveStore): boolean {
  const sub = useCallback((cb: () => void) => store.subscribeSample(node, cb), [store, node]);
  const get = () => store.lastTs(node) !== null;
  return useSyncExternalStore(sub, get, get);
}

/** True while a node's values are not live (see notLive). */
export function useNodeStale(node: string): boolean {
  const status = useCluster((s) => s.nodes[node]?.status);
  const consoleLive = useConnection((s) => s.status === 'live');
  return notLive(status, consoleLive);
}

/** Unified node freshness hook shared by Overview, Wall and all Node tabs. */
export function useNodeFreshness(node: string, store: LiveStore = liveStore): NodeFreshness {
  const status = useCluster((s) => s.nodes[node]?.status);
  const consoleLive = useConnection((s) => s.status === 'live');
  const hasData = useHasData(node, store);
  let freshness: Freshness;
  if (status === 'offline' || status === 'error') freshness = 'down';
  else if (!consoleLive || status === 'stale') freshness = 'stale';
  else if (!hasData) freshness = 'waiting';
  else freshness = status === 'online' ? 'live' : 'stale';
  return {
    freshness,
    status,
    hasData,
    stale: freshness === 'stale' || freshness === 'down',
    waiting: freshness === 'waiting',
  };
}

// ------------------------------------------------------------------------------------------------ live subscriptions

const noopSubscribe = () => () => undefined;
const quantise = (v: number | null, q: number | undefined) => (v === null || !q ? v : Math.round(v / q) * q);

/** Latest value of one flattened metric key, optionally rounded to `quantum` (fewer renders for jittery values). */
export function useLiveValue(node: string, key: string, quantum?: number, store: LiveStore = liveStore): number | null {
  const subscribe = useCallback((cb: () => void) => store.subscribe(node, key, cb), [store, node, key]);
  const get = () => quantise(store.latestValue(node, key), quantum);
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * A value derived from a node's LiveStore buffers (e.g. min/max over the live window). Recomputed once per
 * sample notification; the component re-renders only when `isEqual` says the derived value changed.
 * Pass `enabled = false` when showing fixed history ranges so no live ring reads or subscriptions happen.
 */
export function useLiveDerived<T>(
  node: string,
  compute: (store: LiveStore) => T,
  isEqual: (a: T, b: T) => boolean,
  store: LiveStore = liveStore,
  enabled = true,
): T {
  const cache = useRef<{ store: LiveStore; node: string; revision: number; compute: (s: LiveStore) => T; enabled: boolean; value: T } | null>(null);
  const subscribe = useCallback((cb: () => void) => (enabled ? store.subscribeSample(node, cb) : () => undefined), [store, node, enabled]);
  const get = () => {
    const revision = enabled ? store.revision(node) : -1;
    const prev = cache.current;
    if (prev && prev.store === store && prev.node === node && prev.enabled === enabled && prev.revision === revision && prev.compute === compute) {
      return prev.value;
    }
    const next = compute(store);
    const value = prev && isEqual(prev.value, next) ? prev.value : next;
    cache.current = { store, node, revision, compute, enabled, value };
    return value;
  };
  return useSyncExternalStore(enabled ? subscribe : noopSubscribe, get, get);
}

/**
 * A value derived from several nodes' live data. Tracks `liveStore.revision(id)` directly so store writes occurring
 * between render and subscribe are never missed; keeps the previous result while `isEqual` says nothing changed.
 */
export function useAcross<T>(ids: readonly string[], compute: () => T, isEqual: (a: T, b: T) => boolean, depsKey = ''): T {
  const cache = useRef<{ revs: number[]; idsKey: string; depsKey: string; value: T } | null>(null);
  const idsKey = ids.join('\u0000');
  const subscribe = useCallback(
    (cb: () => void) => {
      const list = idsKey ? idsKey.split('\u0000').filter(Boolean) : [];
      const offs = list.map((id) => liveStore.subscribeSample(id, cb));
      return () => { offs.forEach((off) => { off(); }); };
    },
    [idsKey],
  );
  const get = () => {
    const c = cache.current;
    if (c && c.idsKey === idsKey && c.depsKey === depsKey && c.revs.length === ids.length) {
      let same = true;
      for (let i = 0; i < ids.length; i++) {
        if (c.revs[i] !== liveStore.revision(ids[i] ?? '')) {
          same = false;
          break;
        }
      }
      if (same) return c.value;
    }
    const next = compute();
    const value = c && isEqual(c.value, next) ? c.value : next;
    if (c) {
      if (c.revs.length !== ids.length) c.revs = new Array<number>(ids.length);
      for (let i = 0; i < ids.length; i++) c.revs[i] = liveStore.revision(ids[i] ?? '');
      c.idsKey = idsKey;
      c.depsKey = depsKey;
      c.value = value;
    } else {
      const revs = new Array<number>(ids.length);
      for (let i = 0; i < ids.length; i++) revs[i] = liveStore.revision(ids[i] ?? '');
      cache.current = { revs, idsKey, depsKey, value };
    }
    return value;
  };
  return useSyncExternalStore(subscribe, get, get);
}

/** Shallow equality for plain objects of primitives. */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  const ka = Object.keys(a) as (keyof T)[];
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
}

// ------------------------------------------------------------------------------------------------ ring-buffer readers

/**
 * Newest non-missing value of a flattened key and its timestamp, searching back through the ring buffer. The newest
 * ticks can be gaps (a node going quiet, one collector failing), so this looks back past them.
 */
export function lastKnown(store: LiveStore, node: string, key: string, maxBack = Infinity): { value: number; ts: number } | null {
  const b = store.buffer(node);
  if (!b) return null;
  const i = b.lastKnownIndex(key, maxBack);
  if (i < 0) return null;
  const ring = b.values.get(key);
  const v = ring?.[i];
  if (v === undefined || Number.isNaN(v)) return null;
  return { value: v, ts: b.ts[i] ?? 0 };
}

/** Last known value of one key, or the sum over several (null if any of them has none). */
export function lastKnownValue(node: string, metric: string | readonly string[], store: LiveStore = liveStore): number | null {
  const keys = typeof metric === 'string' ? [metric] : metric;
  if (!keys.length) return null;
  let total = 0;
  for (const k of keys) {
    const v = lastKnown(store, node, k)?.value;
    if (v === undefined) return null;
    total += v;
  }
  return total;
}

/** Zero-allocation scan over a node's ring buffer from `fromTs`: returns peak value and oldest timestamp in window. */
export function peakWindow(store: LiveStore, node: string, key: string, fromTs: number): { peak: number | null; oldest: number | null } {
  const b = store.buffer(node);
  if (!b || b.length === 0) return { peak: null, oldest: null };
  const lo = b.lowerBound(fromTs);
  if (lo >= b.length) return { peak: null, oldest: null };
  const oldest = b.ts[b.index(lo)] ?? 0;
  const ring = b.values.get(key);
  if (!ring) return { peak: null, oldest };
  let best: number | null = null;
  for (let n = lo; n < b.length; n++) {
    const v = ring[b.index(n)];
    if (v !== undefined && !Number.isNaN(v) && (best === null || v > best)) best = v;
  }
  return { peak: best, oldest };
}

/** Zero-allocation scan over a node's ring buffer from `fromTs`: sums each key and reports the oldest timestamp. */
export function sumWindow(store: LiveStore, node: string, keys: readonly string[], fromTs: number): { sums: number[]; oldest: number | null; count: number } {
  const sums = keys.map(() => 0);
  const b = store.buffer(node);
  if (!b || b.length === 0 || !keys.length) return { sums, oldest: null, count: 0 };
  const lo = b.lowerBound(fromTs);
  const count = b.length - lo;
  if (count <= 0) return { sums, oldest: null, count: 0 };
  const oldest = b.ts[b.index(lo)] ?? 0;
  for (let k = 0; k < keys.length; k++) {
    const key = keys[k];
    const ring = key !== undefined ? b.values.get(key) : undefined;
    if (!ring) continue;
    let total = 0;
    for (let n = lo; n < b.length; n++) {
      const v = ring[b.index(n)];
      if (v !== undefined && !Number.isNaN(v)) total += v;
    }
    sums[k] = total;
  }
  return { sums, oldest, count };
}

// ------------------------------------------------------------------------------------------------ shared stats & domain helpers

/** Largest finite value across one or more series. */
export function peak(...series: readonly (ArrayLike<number | null | undefined> | undefined)[]): number | null {
  let best: number | null = null;
  for (const s of series) {
    if (!s) continue;
    for (let i = 0; i < s.length; i++) {
      const v = s[i];
      if (v != null && Number.isFinite(v) && (best === null || v > best)) best = v;
    }
  }
  return best;
}

/** Mean of the finite non-null values; null when none have data. */
export function mean(values: ArrayLike<number | null | undefined> | undefined): number | null {
  if (!values) return null;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || !Number.isFinite(v)) continue;
    sum += v;
    n++;
  }
  return n ? sum / n : null;
}

/** Interconnect rails cabled to a peer node: one rule shared by Overview, Node Summary, and Wall mode. */
export function cabledRails(info: NodeInfo | null | undefined): NetIfInfo[] {
  return (info?.net ?? []).filter((n) => n.role === 'interconnect' && n.peer);
}

/** "spark1", "spark1 and spark2", "spark1, spark2 and spark3", "4 nodes". */
export function listNodes(ids: readonly string[]): string {
  if (ids.length > 3) return `${ids.length} nodes`;
  return andList(ids);
}

// ------------------------------------------------------------------------------------------------ time ranges

export interface RangeMeta {
  /** Wording next to a figure ("Peak 41 W · last hour"). */
  phrase: string;
  /** Span in seconds for range aggregates (Live: 15 min seeded into browser). */
  windowS: number;
  /** Short duration ("3 min", "5 min", "1 h", "24 h", "7 d"). */
  short: string;
  /** Left-axis caption ("3 min ago", "5 min ago", "1 h ago", "24 h ago", "7 d ago"). */
  ago: string;
  /** Panel subtitle ("Live · last 3 minutes", "Last 5 minutes", ...). */
  title: string;
}

/** Live chart window (3 min = 180 s, matching charts/TimeSeriesChart LIVE_WINDOW_S without pulling uPlot into startup). */
const LIVE_MIN = 3;

export const RANGE_META: Record<TimeRange, RangeMeta> = {
  live: { phrase: 'last 15 min', windowS: 900, short: `${LIVE_MIN} min`, ago: `${LIVE_MIN} min ago`, title: `Live · last ${LIVE_MIN} minutes` },
  '5m': { phrase: 'last 5 min', windowS: 300, short: '5 min', ago: '5 min ago', title: 'Last 5 minutes' },
  '1h': { phrase: 'last hour', windowS: 3600, short: '1 h', ago: '1 h ago', title: 'Last hour' },
  '24h': { phrase: 'last 24 h', windowS: 86400, short: '24 h', ago: '24 h ago', title: 'Last 24 hours' },
  '7d': { phrase: 'last 7 days', windowS: 604800, short: '7 d', ago: '7 d ago', title: 'Last 7 days' },
};

/** How a range is worded next to a figure that covers it ("Peak 41 W · last hour"). */
export const RANGE_PHRASE: Record<TimeRange, string> = {
  live: RANGE_META.live.phrase,
  '5m': RANGE_META['5m'].phrase,
  '1h': RANGE_META['1h'].phrase,
  '24h': RANGE_META['24h'].phrase,
  '7d': RANGE_META['7d'].phrase,
};

/** The span each range's figures are meant to cover (Live: the 15 minutes seeded into the browser). */
export const RANGE_WINDOW_S: Record<TimeRange, number> = {
  live: RANGE_META.live.windowS,
  '5m': RANGE_META['5m'].windowS,
  '1h': RANGE_META['1h'].windowS,
  '24h': RANGE_META['24h'].windowS,
  '7d': RANGE_META['7d'].windowS,
};

export const RANGE_SHORT: Record<TimeRange, string> = {
  live: RANGE_META.live.short,
  '5m': RANGE_META['5m'].short,
  '1h': RANGE_META['1h'].short,
  '24h': RANGE_META['24h'].short,
  '7d': RANGE_META['7d'].short,
};

export const RANGE_AGO: Record<TimeRange, string> = {
  live: RANGE_META.live.ago,
  '5m': RANGE_META['5m'].ago,
  '1h': RANGE_META['1h'].ago,
  '24h': RANGE_META['24h'].ago,
  '7d': RANGE_META['7d'].ago,
};

export const RANGE_TITLE: Record<TimeRange, string> = {
  live: RANGE_META.live.title,
  '5m': RANGE_META['5m'].title,
  '1h': RANGE_META['1h'].title,
  '24h': RANGE_META['24h'].title,
  '7d': RANGE_META['7d'].title,
};

/**
 * How a range figure is worded from the data actually held: RANGE_PHRASE when the data covers (90% of) the range,
 * else the real span ("last 3 min", "since 09:12"), so a peak over 3 minutes of data never claims 15.
 */
export function spanPhrase(range: TimeRange, oldestTs: number | null | undefined, now: number): string {
  if (oldestTs == null || !Number.isFinite(oldestTs)) return RANGE_PHRASE[range];
  const span = Math.max(0, now - oldestTs);
  if (span >= 0.9 * RANGE_WINDOW_S[range]) return RANGE_PHRASE[range];
  if (span < 3600) return `last ${Math.max(1, Math.round(span / 60))} min`;
  const d = new Date(oldestTs * 1000);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date(now * 1000).toDateString() ? `since ${hm}` : `since ${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${hm}`;
}

// ------------------------------------------------------------------------------------------------ history & span loaders

export type Span = 'today' | '7d';
export const SPAN_REFRESH_MS: Record<Span, number> = { today: 60_000, '7d': 300_000 };
const spanFrom = (span: Span, now: number) => (span === 'today' ? startOfDay(now) : now - 7 * 86400);
const spanCache = historyCache.spans;

const spanTickers = new Map<Span, { timer: ReturnType<typeof setInterval>; views: Set<() => void> }>();

function canPollNow(): boolean {
  if (typeof document !== 'undefined' && document.hidden) return false;
  const st = useConnection.getState().status;
  return st !== 'offline' && st !== 'unauthorized' && st !== 'reconnecting';
}

function flushSpanTickers(): void {
  if (!canPollNow()) return;
  const callbacks: (() => void)[] = [];
  for (const t of spanTickers.values()) {
    for (const f of t.views) callbacks.push(f);
  }
  for (const f of callbacks) f();
}

let spanRecoveryActive = false;
let offSpanConnRecovery: (() => void) | null = null;
let spanWasHidden = false;

const onSpanVisibilityRecovery = () => {
  if (typeof document === 'undefined') return;
  const hidden = document.hidden;
  if (spanWasHidden && !hidden) flushSpanTickers();
  spanWasHidden = hidden;
};

function syncSpanRecoveryListeners(): void {
  const need = spanTickers.size > 0;
  if (need && !spanRecoveryActive) {
    spanRecoveryActive = true;
    spanWasHidden = typeof document !== 'undefined' && document.hidden;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onSpanVisibilityRecovery);
    let prevStatus = useConnection.getState().status;
    offSpanConnRecovery = useConnection.subscribe((s) => {
      const next = s.status;
      const wasDown = prevStatus === 'offline' || prevStatus === 'reconnecting' || prevStatus === 'unauthorized';
      prevStatus = next;
      if (wasDown && next === 'live') flushSpanTickers();
    });
  } else if (!need && spanRecoveryActive) {
    spanRecoveryActive = false;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onSpanVisibilityRecovery);
    offSpanConnRecovery?.();
    offSpanConnRecovery = null;
  }
}

/** Shared visibility- and connection-aware refresh ticker for `today` / `7d` spans (deduplicates timers across tabs). */
export function joinSpanRefresh(span: Span, refresh: () => void): () => void {
  let ticker = spanTickers.get(span);
  if (!ticker) {
    const views = new Set<() => void>();
    ticker = {
      views,
      timer: setInterval(() => {
        if (!canPollNow()) return;
        for (const f of [...views]) f();
      }, SPAN_REFRESH_MS[span]),
    };
    spanTickers.set(span, ticker);
  }
  const { views, timer } = ticker;
  views.add(refresh);
  syncSpanRecoveryListeners();
  return () => {
    if (!views.delete(refresh)) return;
    if (views.size) return;
    clearInterval(timer);
    if (spanTickers.get(span) === ticker) spanTickers.delete(span);
    syncSpanRecoveryListeners();
  };
}

export function loadSpan(node: string, keys: readonly string[], span: Span): Promise<HistoryResponse> {
  const valid = keys.filter(Boolean);
  if (!node || !valid.length) {
    return Promise.resolve({ node_id: node, resolution_s: 60, ts: [], series: {}, min: {}, max: {} });
  }
  const id = `${node}|${valid.join('|')}|${span}`;
  const hit = spanCache.get(id);
  if (hit && Date.now() - hit.at < SPAN_REFRESH_MS[span] / 2) return hit.promise;
  const now = serverNow();
  const promise = api.history(node, valid, spanFrom(span, now), now, 600);
  promise.catch(() => spanCache.delete(id));
  spanCache.set(id, { at: Date.now(), promise });
  if (spanCache.size > 32) spanCache.delete(spanCache.keys().next().value ?? '');
  return promise;
}

/** History for `keys` over a fixed range (the cache the charts share), refreshed as often as the charts refresh.
 *  `range` null or empty keys = not needed (e.g. Live mode): stays 'loading' and fetches nothing. */
export function useRangeHistory(node: string, keys: readonly string[], range: HistoryRange | null): Loadable<HistoryResponse> {
  const keysId = keys.filter(Boolean).join('|');
  const [value, update] = useLoadable<HistoryResponse>(`${node}|${keysId}|${range ?? ''}`);
  useEffect(() => {
    if (!range || !keysId) return;
    let cancelled = false;
    const list = keysId.split('|');
    const fetchOnce = () => {
      historyCache
        .load(node, list, range, serverNow())
        .then((data) => { if (!cancelled) update({ data }); })
        .catch((error: unknown) => { if (!cancelled) update({ error }); });
    };
    fetchOnce();
    const stop = joinHistoryRefresh(range, fetchOnce);
    return () => {
      cancelled = true;
      stop();
    };
  }, [node, keysId, range, update]);
  return value;
}

const keyList = (key: string | readonly string[]) => (typeof key === 'string' ? [key] : key).filter(Boolean);

/** History for one key or several from local midnight (or 7 days ago) to now, refreshed on a shared ticker. */
export function useSpanHistory(node: string, key: string | readonly string[], span: Span, enabled = true): Loadable<HistoryResponse> {
  const keysId = keyList(key).join('|');
  const [value, update] = useLoadable<HistoryResponse>(`${node}|${keysId}|${span}|${String(enabled)}`);
  useEffect(() => {
    if (!enabled || !keysId) return;
    let cancelled = false;
    const list = keysId.split('|');
    const fetchOnce = () => {
      loadSpan(node, list, span)
        .then((data) => { if (!cancelled) update({ data }); })
        .catch((error: unknown) => { if (!cancelled) update({ error }); });
    };
    fetchOnce();
    const stop = joinSpanRefresh(span, fetchOnce);
    return () => {
      cancelled = true;
      stop();
    };
  }, [node, keysId, span, enabled, update]);
  return value;
}

/** GPU energy over a span (today / 7 days), summed over the counters in `key`: the span's history extended with the
 *  live readings after it, so it never trails the live view by a history bucket. Re-renders when the total changes
 *  by 0.01 Wh or more. Pass `enabled = false` when energy_j is unsupported or the node has 0 GPUs. */
export function useSpanEnergy(
  node: string,
  key: string | readonly string[],
  span: Span,
  store: LiveStore = liveStore,
  enabled = true,
): Loadable<number | null> {
  const keysId = keyList(key).join('|');
  const active = enabled && keysId.length > 0;
  const hist = useSpanHistory(node, key, span, active);
  const data = dataOf(hist);
  const compute = useCallback(
    (st: LiveStore) => {
      if (!active || !data) return null;
      const list = keysId.split('|');
      return sumCounters(data, list, (k, t) => st.window(node, [k], t).values[0] ?? []);
    },
    [active, data, node, keysId],
  );
  const joules = useLiveDerived(
    node,
    compute,
    (a, b) => (a === null ? b === null : b !== null && Math.round(a / 36) === Math.round(b / 36)),
    store,
    active && data !== null,
  );
  return mapLoadable(hist, () => joules);
}
