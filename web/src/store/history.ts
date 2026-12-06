// History loader: /api/v1/live seeds the LiveStore on connect; /api/v1/history serves the fixed ranges.
import { api } from '../lib/api';
import type { TimeRange } from '../lib/prefs';
import type { HistoryResponse } from '../lib/types';
import { useConnection } from './connection';
import { liveStore, type LiveStore } from './live';

export type HistoryRange = Exclude<TimeRange, 'live'>;

export const RANGE_SECONDS: Record<HistoryRange, number> = { '5m': 300, '1h': 3600, '24h': 86400, '7d': 604800 };
/** How long a cached response stays fresh (roughly one bucket of the downsampled series). */
const CACHE_TTL_MS: Record<HistoryRange, number> = { '5m': 5_000, '1h': 30_000, '24h': 300_000, '7d': 900_000 };
const MAX_ENTRIES = 64;

/** How often a view showing a fixed range re-fetches it: about 30 times per range, at most every 10 s. */
export const historyRefreshMs = (range: HistoryRange) => Math.max(10_000, (RANGE_SECONDS[range] / 30) * 1000);

const tickers = new Map<HistoryRange, { timer: ReturnType<typeof setInterval>; views: Set<() => void> }>();

function canRefreshNow(): boolean {
  if (typeof document !== 'undefined' && document.hidden) return false;
  const st = useConnection.getState().status;
  return st !== 'offline' && st !== 'unauthorized' && st !== 'reconnecting';
}

function flushTickers(): void {
  if (!canRefreshNow()) return;
  const callbacks: (() => void)[] = [];
  for (const t of tickers.values()) {
    for (const f of t.views) callbacks.push(f);
  }
  for (const f of callbacks) f();
}

let recoveryActive = false;
let offConnRecovery: (() => void) | null = null;
let wasHidden = false;

const onVisibilityRecovery = () => {
  if (typeof document === 'undefined') return;
  const hidden = document.hidden;
  if (wasHidden && !hidden) flushTickers();
  wasHidden = hidden;
};

function syncRecoveryListeners(): void {
  const need = tickers.size > 0;
  if (need && !recoveryActive) {
    recoveryActive = true;
    wasHidden = typeof document !== 'undefined' && document.hidden;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityRecovery);
    let prevStatus = useConnection.getState().status;
    offConnRecovery = useConnection.subscribe((s) => {
      const next = s.status;
      const wasDown = prevStatus === 'offline' || prevStatus === 'reconnecting' || prevStatus === 'unauthorized';
      prevStatus = next;
      if (wasDown && next === 'live') flushTickers();
    });
  } else if (!need && recoveryActive) {
    recoveryActive = false;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityRecovery);
    offConnRecovery?.();
    offConnRecovery = null;
  }
}

export function joinHistoryRefresh(range: HistoryRange, refresh: () => void): () => void {
  let ticker = tickers.get(range);
  if (!ticker) {
    const views = new Set<() => void>();
    ticker = {
      views,
      timer: setInterval(() => {
        if (!canRefreshNow()) return;
        for (const f of [...views]) f();
      }, historyRefreshMs(range)),
    };
    tickers.set(range, ticker);
  }
  const { views, timer } = ticker;
  views.add(refresh);
  syncRecoveryListeners();
  return () => {
    if (!views.delete(refresh)) return;
    if (views.size) return;
    clearInterval(timer);
    if (tickers.get(range) === ticker) tickers.delete(range);
    syncRecoveryListeners();
  };
}

type Fetcher = (node: string, keys: readonly string[], from: number, to: number) => Promise<HistoryResponse>;

type HistoryEntry =
  | { state: 'collecting'; node: string; range: HistoryRange; keys: Set<string>; at: number; response: Promise<HistoryResponse> }
  | { state: 'inflight'; node: string; range: HistoryRange; keys: ReadonlySet<string>; at: number; response: Promise<HistoryResponse> }
  | { state: 'settled'; node: string; range: HistoryRange; keys: ReadonlySet<string>; at: number; data: HistoryResponse; response: Promise<HistoryResponse> };

function only<T>(byKey: Record<string, T>, keys: readonly string[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of keys) {
    const v = byKey[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export class HistoryCache {
  private entries: HistoryEntry[] = [];
  /** loadSpan's responses (views/shared/live.ts), held here so clear() drops them too. */
  readonly spans = new Map<string, { at: number; promise: Promise<HistoryResponse> }>();

  constructor(
    private readonly fetcher: Fetcher = (n, k, f, t) => api.history(n, k, f, t),
    private readonly now: () => number = Date.now,
  ) {}

  load(node: string, keys: readonly string[], range: HistoryRange, serverNow = this.now() / 1000): Promise<HistoryResponse> {
    const now = this.now();
    this.entries = this.entries.filter((r) => now - r.at < CACHE_TTL_MS[r.range]);
    let entry: HistoryEntry | undefined;
    // Prefer an open collecting batch first, otherwise the newest entry covering all requested keys.
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const r = this.entries[i];
      if (!r || r.node !== node || r.range !== range) continue;
      if (r.state === 'collecting') {
        entry = r;
        break;
      }
      if (!entry && keys.every((k) => r.keys.has(k))) entry = r;
    }
    if (!entry) entry = this.openUntilNextMicrotask(node, range, serverNow, now);
    if (entry.state === 'collecting') for (const k of keys) entry.keys.add(k);
    return entry.response.then((r) => ({ ...r, series: only(r.series, keys), min: only(r.min, keys), max: only(r.max, keys) }));
  }

  private openUntilNextMicrotask(node: string, range: HistoryRange, serverNow: number, now: number): HistoryEntry {
    let entry: HistoryEntry;
    const response = new Promise<HistoryResponse>((resolve, reject) => {
      queueMicrotask(() => {
        const reqKeys = [...entry.keys];
        const inflight: HistoryEntry = { state: 'inflight', node, range, keys: new Set(reqKeys), at: now, response };
        const idx = this.entries.indexOf(entry);
        if (idx >= 0) this.entries[idx] = inflight;
        entry = inflight;
        let fetched: Promise<HistoryResponse>;
        try {
          fetched = this.fetcher(node, reqKeys, serverNow - RANGE_SECONDS[range], serverNow);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        fetched.then(
          (data) => {
            const settled: HistoryEntry = { state: 'settled', node, range, keys: inflight.keys, at: now, data, response };
            const curIdx = this.entries.indexOf(entry);
            if (curIdx >= 0) this.entries[curIdx] = settled;
            entry = settled;
            resolve(data);
          },
          (err: unknown) => { reject(err instanceof Error ? err : new Error(String(err))); },
        );
      });
    });
    entry = { state: 'collecting', node, range, keys: new Set(), at: now, response };
    response.catch(() => {
      this.entries = this.entries.filter((r) => r.response !== response);
    });
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
    return entry;
  }

  /** Drop cached entries for one node (optionally one range), e.g. on single-chart Retry. */
  invalidate(node: string, range?: HistoryRange): void {
    this.entries = this.entries.filter((r) => r.node !== node || (range !== undefined && r.range !== range));
    if (range === undefined) {
      for (const id of this.spans.keys()) if (id.startsWith(`${node}|`)) this.spans.delete(id);
    }
  }

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries = [];
    this.spans.clear();
  }
}

export const historyCache = new HistoryCache();

/** Fill each node's ring buffer with the console's recent in-memory history (fast bootstrap after connect). */
export async function seedLive(
  nodes: readonly string[],
  store: LiveStore = liveStore,
  seconds = 900,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  await Promise.all(
    nodes.map(async (n) => {
      try {
        const resp = await api.live(n, seconds);
        if (isCurrent()) store.seed(resp);
      } catch {
        /* optional: live samples still stream in */
      }
    }),
  );
}
