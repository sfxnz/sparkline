// Unified node-page hooks: freshness, flattened-key derivations, counter totals, alert rules, and range aggregates.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../../../lib/api';
import { dataOf, useLoadable } from '../../../lib/loadable';
import type { TimeRange } from '../../../lib/prefs';
import type { AlertRule, NodeInfo } from '../../../lib/types';
import { serverNow, useCluster } from '../../../store/cluster';
import { useConnection } from '../../../store/connection';
import { historyCache, joinHistoryRefresh } from '../../../store/history';
import { liveStore, type LiveStore } from '../../../store/live';
import { usePrefs } from '../../../store/prefs';
import { onSessionChange } from '../../../store/session';
import {
  lastKnown,
  sumWindow,
  useHasData,
  useLiveDerived,
  useNodeFreshness,
  useNodeStale,
  useRangeHistory,
  useSpanEnergy,
  useSpanHistory,
  type Freshness,
  type NodeFreshness,
} from '../../shared/live';
import { counterTotal } from './net';

export {
  useHasData,
  useLiveDerived,
  useNodeFreshness,
  useNodeFreshness as useFreshness,
  useNodeStale,
  useRangeHistory,
  useSpanEnergy,
  useSpanHistory,
  type Freshness,
  type NodeFreshness,
};

/** In Live mode, range aggregates (peak, energy, counters) cover the 15 minutes seeded into the browser. */
export const LIVE_AGG_S = 900;
export const LIVE_COUNTER_WINDOW_S = LIVE_AGG_S;

export function useNodeInfo(node: string): NodeInfo | null {
  return useCluster((s) => s.nodes[node]?.info ?? null);
}

/** Whether a node's numbers are not live, and the time of its newest data (for "Updated 12 s ago"). */
export function useStaleSince(node: string): { stale: boolean; updatedAt: number | null } {
  const stale = useNodeStale(node);
  const lastSample = useCluster((s) => s.nodes[node]?.last_sample_ts ?? null);
  return { stale, updatedAt: liveStore.lastTs(node) ?? lastSample };
}

export type KeyGetter = (key: string) => number | null;

/**
 * A value derived from last known values of flattened keys (see lastKnown). Works for live samples, seeded
 * history of an offline node, and while one collector fails. Re-renders only when the result changes.
 */
export function useDerived<T extends number | string | boolean | null>(
  node: string,
  derive: (get: KeyGetter) => T,
  store: LiveStore = liveStore,
): T {
  const cache = useRef<{ store: LiveStore; node: string; revision: number; derive: (get: KeyGetter) => T; value: T } | null>(null);
  const sub = useCallback((cb: () => void) => store.subscribeSample(node, cb), [store, node]);
  const keyGetter = useCallback<KeyGetter>((key) => lastKnown(store, node, key)?.value ?? null, [store, node]);
  const get = () => {
    const revision = store.revision(node);
    const prev = cache.current;
    if (prev && prev.store === store && prev.node === node && prev.revision === revision && prev.derive === derive) {
      return prev.value;
    }
    const next = derive(keyGetter);
    const value = prev && Object.is(prev.value, next) ? prev.value : next;
    cache.current = { store, node, revision, derive, value };
    return value;
  };
  return useSyncExternalStore(sub, get, get);
}

/** Last known value of a flattened key, optionally rounded to `step` (fewer re-renders for coarse displays). */
export function useLastKnown(node: string, key: string, step = 0, store: LiveStore = liveStore): number | null {
  const derive = useCallback(
    (get: KeyGetter) => {
      const v = get(key);
      return v === null || !step ? v : Math.round(v / step) * step;
    },
    [key, step],
  );
  return useDerived(node, derive, store);
}

const noop = () => () => undefined;

export function useRerenderOnBufferWrite(nodeId: string, enabled: boolean): void {
  const subscribe = useCallback((cb: () => void) => liveStore.subscribeSample(nodeId, cb), [nodeId]);
  const get = () => (enabled ? liveStore.revision(nodeId) : null);
  useSyncExternalStore(enabled ? subscribe : noop, get, get);
}

// ---------------------------------------------------------------- shared 5s live aggregate ticker

const liveAggListeners = new Set<() => void>();
let liveAggTimer: ReturnType<typeof setInterval> | null = null;

function joinLiveAggRefresh(cb: () => void): () => void {
  liveAggListeners.add(cb);
  if (liveAggTimer === null) {
    liveAggTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const st = useConnection.getState().status;
      if (st === 'offline' || st === 'unauthorized') return;
      liveAggListeners.forEach((fn) => { fn(); });
    }, 5_000);
  }
  return () => {
    liveAggListeners.delete(cb);
    if (liveAggListeners.size === 0 && liveAggTimer !== null) {
      clearInterval(liveAggTimer);
      liveAggTimer = null;
    }
  };
}

export interface RangeData {
  ts: number[];
  series: Record<string, (number | null)[]>;
  /** Per-bucket minima/maxima from history rollups (empty in live mode, where every sample is kept). */
  min: Record<string, (number | null)[]>;
  max: Record<string, (number | null)[]>;
}

/**
 * Aggregatable series for the global time range. Live: copied from the LiveStore through ONE shared 5 s ticker
 * (never N timers per GPU). Fixed ranges: the cached history loader, refreshed about 30 times per range.
 */
export function useRangeData(nodeId: string, keys: readonly string[]): { range: TimeRange; data: RangeData | null; error: boolean } {
  const range = usePrefs((s) => s.timeRange);
  const keysId = keys.filter(Boolean).join('|');
  const [value, update] = useLoadable<RangeData>(`${nodeId}|${keysId}|${range}`);

  useEffect(() => {
    if (!keysId) return;
    const ks = keysId.split('|');
    let cancelled = false;
    const done = (outcome: { data: RangeData } | { error: unknown }) => {
      if (!cancelled) update(outcome);
    };
    let tick: () => void;
    let stop: () => void;
    if (range === 'live') {
      tick = () => {
        const w = liveStore.window(nodeId, ks, serverNow() - LIVE_AGG_S);
        done({ data: { ts: w.ts, series: Object.fromEntries(ks.map((k, i) => [k, w.values[i] ?? []])), min: {}, max: {} } });
      };
      stop = joinLiveAggRefresh(tick);
    } else {
      tick = () => {
        historyCache
          .load(nodeId, ks, range, serverNow())
          .then((r) => { done({ data: { ts: r.ts, series: r.series, min: r.min, max: r.max } }); })
          .catch((error: unknown) => { done({ error }); });
      };
      stop = joinHistoryRefresh(range, tick);
    }
    tick();
    return () => {
      cancelled = true;
      stop();
    };
  }, [nodeId, keysId, range, update]);

  return { range, data: dataOf(value), error: value.state === 'error' };
}

// ---------------------------------------------------------------- counter totals (snapshot-safe)

/**
 * Totals of per-interval counters (e.g. net.X.errors) over the selected time range: the ring buffer in Live mode,
 * downsampled history otherwise. Returns null per key until known.
 *
 * Anchors the live window to `store.lastTs(node)` and caches by `store.revision(node)` so `getSnapshot` is
 * pure and never drifts between consecutive React reads without a store update.
 */
export function useCounterTotals(
  node: string,
  keys: readonly string[],
  range: TimeRange,
  store: LiveStore = liveStore,
): { totals: (number | null)[]; oldest: number | null } {
  const keysId = keys.filter(Boolean).join('|');
  const liveCache = useRef<{ store: LiveStore; node: string; keysId: string; revision: number; snap: string } | null>(null);
  const sub = useCallback(
    (cb: () => void) => (range === 'live' && keysId ? store.subscribeSample(node, cb) : () => undefined),
    [store, node, range, keysId],
  );
  const liveSnap = () => {
    if (range !== 'live' || !keysId) return '';
    const revision = store.revision(node);
    const prev = liveCache.current;
    if (prev && prev.store === store && prev.node === node && prev.keysId === keysId && prev.revision === revision) {
      return prev.snap;
    }
    const end = store.lastTs(node);
    if (end === null) {
      liveCache.current = { store, node, keysId, revision, snap: '' };
      return '';
    }
    const ks = keysId.split('|');
    const w = sumWindow(store, node, ks, end - LIVE_COUNTER_WINDOW_S);
    const snap = w.count === 0 ? '' : `${Math.floor((w.oldest ?? 0) / 60) * 60}|${w.sums.map((s) => Math.round(s)).join('|')}`;
    liveCache.current = { store, node, keysId, revision, snap };
    return snap;
  };
  const live = useSyncExternalStore(sub, liveSnap, liveSnap);

  const hist = useRangeHistory(node, keys, range === 'live' ? null : range);

  if (range === 'live') {
    if (!live) return { totals: keys.map(() => null), oldest: null };
    const [oldest, ...totals] = live.split('|').map(Number);
    return { totals, oldest: oldest ?? null };
  }
  const data = dataOf(hist);
  if (!data) return { totals: keys.map(() => null), oldest: null };
  return {
    totals: keys.map((k) => {
      const v = data.series[k];
      return v ? counterTotal(v) : null;
    }),
    oldest: data.ts[0] ?? null,
  };
}

// ---------------------------------------------------------------- alert rules (read-only, shared)

let rulesCache: { at: number; promise: Promise<AlertRule[]> } | null = null;
const RULES_TTL_MS = 30_000;
onSessionChange(() => { rulesCache = null; });

export function clearAlertRulesCacheForTests(): void {
  rulesCache = null;
}

/** The console's alert rules, fetched once per 30 s across components. null while loading or unavailable. */
export function useAlertRules(): AlertRule[] | null | 'error' {
  const [rules, setRules] = useState<AlertRule[] | null | 'error'>(null);
  useEffect(() => {
    let cancelled = false;
    if (!rulesCache || Date.now() - rulesCache.at > RULES_TTL_MS) {
      const promise = api.rules();
      promise.catch(() => { rulesCache = null; });
      rulesCache = { at: Date.now(), promise };
    }
    rulesCache.promise.then((r) => { if (!cancelled) setRules(r); }).catch(() => { if (!cancelled) setRules('error'); });
    return () => { cancelled = true; };
  }, []);
  return rules;
}
