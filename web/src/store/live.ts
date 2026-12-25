// High-frequency telemetry lives here, outside React.
// Per node: one shared timestamp ring plus one Float64Array value ring per flattened metric key, all with the same
// capacity and write head, so every series of a node is aligned by construction (NaN = no value at that tick).
// Memory is strictly bounded: capacity x (1 + keys) x 8 bytes per node.
// Subscribers are notified at most once per animation frame, however many samples arrived.
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { answeredIndexes, HELD_READINGS } from '../lib/gpu';
import { flatten, gpuKey } from '../lib/metrics';
import type { HistoryResponse, Sample } from '../lib/types';
import type { DecodedBatchSample } from '../lib/wire';

export const DEFAULT_CAPACITY = 3600;
export const KEY_CAP_FLOOR = 512;

type Listener = () => void;

export class NodeBuffer {
  readonly ts: Float64Array;
  readonly values = new Map<string, Float64Array>();
  /** Last timestamp at which each key had a non-NaN value, for evicting stale ephemeral keys at keyCap. */
  private readonly keyLastSeen = new Map<string, number>();
  /** Index of the oldest element. */
  start = 0;
  length = 0;
  latest: Sample | null = null;
  largestTick = 0;
  /** From one counter shared by all nodes, so a node removed and added again never repeats a revision. */
  revision = 0;
  /** The node left online and has sent no live sample since. Until it does, its GPUs' silence is unknown. */
  runEnded = false;
  /** Ts of the last live sample each GPU answered in. The rings alone cannot tell, as pstate and the graphics and
   *  video clocks answer but have no ring. */
  readonly gpuSeen = new Map<number, number>();
  /** Consecutive strictly-increasing samples behind lastTs(), used to detect NTP backward clock jumps. */
  backwardStreak: Sample[] = [];

  constructor(readonly capacity: number) {
    this.ts = new Float64Array(capacity);
  }

  /** Rewind the ring buffer to drop any ticks at or after `ts` (for NTP backward clock jumps). */
  rewindBefore(ts: number): void {
    const keep = this.lowerBound(ts);
    this.length = keep;
    const lastKeptTs = keep > 0 ? (this.ts[this.index(keep - 1)] ?? -Infinity) : -Infinity;
    for (const [key, seen] of this.keyLastSeen) {
      if (seen >= ts) {
        if (keep > 0) this.keyLastSeen.set(key, lastKeptTs);
        else this.keyLastSeen.delete(key);
      }
    }
    for (const [idx, seen] of this.gpuSeen) {
      if (seen >= ts) this.gpuSeen.delete(idx);
    }
    if (keep === 0) {
      this.latest = null;
    } else if (this.latest && this.latest.ts >= ts) {
      this.latest = { ...this.latest, ts: lastKeptTs, procs: null };
    }
  }

  /** Evict one dead key whose values have all rolled out of the ring, returning its cleared Float64Array for reuse. */
  evictDeadKey(oldestTs: number, incomingHas: (key: string) => boolean): Float64Array | null {
    let victim: string | null = null;
    let victimTs = Infinity;
    for (const key of this.values.keys()) {
      if (incomingHas(key)) continue;
      const seen = this.keyLastSeen.get(key) ?? -Infinity;
      if (seen < oldestTs && seen < victimTs) {
        victim = key;
        victimTs = seen;
      }
    }
    if (!victim) return null;
    const reused = this.values.get(victim);
    if (!reused) return null;
    this.values.delete(victim);
    this.keyLastSeen.delete(victim);
    reused.fill(NaN);
    return reused;
  }

  /** Record keyLastSeen for a key (used by column-wise seed). */
  setKeyLastSeen(key: string, ts: number): void {
    this.keyLastSeen.set(key, ts);
  }

  getKeyLastSeen(key: string): number | undefined {
    return this.keyLastSeen.get(key);
  }

  /** Append one tick. Returns false if rejected as out-of-order or duplicate. */
  push(ts: number, flat: ReadonlyMap<string, number>): boolean {
    if (this.length > 0 && ts <= this.lastTs()) return false; // out-of-order or duplicate tick
    const i = (this.start + this.length) % this.capacity;
    if (this.length < this.capacity) this.length++;
    else this.start = (this.start + 1) % this.capacity;
    this.ts[i] = ts;
    this.largestTick = Math.max(this.largestTick, flat.size);
    const keyCap = Math.max(KEY_CAP_FLOOR, 2 * this.largestTick);
    for (const [key, ring] of this.values) {
      const v = flat.get(key);
      if (v === undefined) {
        ring[i] = NaN;
      } else {
        ring[i] = v;
        this.keyLastSeen.set(key, ts);
      }
    }
    const oldestTs = this.ts[this.start] ?? -Infinity;
    for (const [key, v] of flat) {
      if (this.values.has(key)) continue;
      let ring: Float64Array;
      if (this.values.size >= keyCap) {
        const victim = this.findDeadKey(oldestTs, flat);
        const reused = victim ? this.values.get(victim) : undefined;
        if (!victim || !reused) continue;
        this.values.delete(victim);
        this.keyLastSeen.delete(victim);
        reused.fill(NaN);
        ring = reused;
      } else {
        ring = new Float64Array(this.capacity).fill(NaN);
      }
      ring[i] = v;
      this.values.set(key, ring);
      this.keyLastSeen.set(key, ts);
    }
    return true;
  }

  /** Append one pre-flattened tick directly from parallel key/value arrays without allocating a Map. */
  pushFlat(ts: number, keys: readonly string[], values: Float64Array, count: number): boolean {
    if (this.length > 0 && ts <= this.lastTs()) return false; // out-of-order or duplicate tick
    const i = (this.start + this.length) % this.capacity;
    if (this.length < this.capacity) this.length++;
    else this.start = (this.start + 1) % this.capacity;
    this.ts[i] = ts;
    this.largestTick = Math.max(this.largestTick, count);
    const keyCap = Math.max(KEY_CAP_FLOOR, 2 * this.largestTick);
    for (const ring of this.values.values()) {
      ring[i] = NaN;
    }
    let incomingSet: Set<string> | null = null;
    const oldestTs = this.ts[this.start] ?? -Infinity;
    for (let j = 0; j < count; j++) {
      const key = keys[j];
      const v = values[j];
      if (key === undefined || v === undefined || !Number.isFinite(v)) continue;
      let ring = this.values.get(key);
      if (ring !== undefined) {
        ring[i] = v;
        this.keyLastSeen.set(key, ts);
        continue;
      }
      if (this.values.size >= keyCap) {
        const incoming = (incomingSet ??= new Set(keys.slice(0, count)));
        const reused = this.evictDeadKey(oldestTs, (k) => incoming.has(k));
        if (!reused) continue;
        ring = reused;
      } else {
        ring = new Float64Array(this.capacity).fill(NaN);
      }
      ring[i] = v;
      this.values.set(key, ring);
      this.keyLastSeen.set(key, ts);
    }
    return true;
  }

  /** Find the oldest key whose values have all rolled out of the ring (strictly older than `oldestTs`). */
  private findDeadKey(oldestTs: number, incoming: ReadonlyMap<string, number>): string | null {
    let victim: string | null = null;
    let victimTs = Infinity;
    for (const key of this.values.keys()) {
      if (incoming.has(key)) continue;
      const seen = this.keyLastSeen.get(key) ?? -Infinity;
      if (seen < oldestTs && seen < victimTs) {
        victim = key;
        victimTs = seen;
      }
    }
    return victim;
  }

  lastTs(): number {
    return this.length ? (this.ts[(this.start + this.length - 1) % this.capacity] ?? NaN) : NaN;
  }

  /** Physical index of the logical position `n` (0 = oldest). */
  index(n: number): number {
    return (this.start + n) % this.capacity;
  }

  /** First logical position with ts >= from (binary search; the ring is sorted by time). */
  lowerBound(from: number): number {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.ts[this.index(mid)] ?? 0) < from) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Physical index of the newest non-NaN value of `key` within the last `maxBack` ticks, or -1 if none.
   * Uses an O(1) latest-tick fast path and jumps past trailing gaps via `keyLastSeen` + `lowerBound`.
   */
  lastKnownIndex(key: string, maxBack = Infinity): number {
    const ring = this.values.get(key);
    if (!ring || this.length === 0 || maxBack <= 0) return -1;
    const last = this.length - 1;
    const lastIdx = this.index(last);
    const lastVal = ring[lastIdx];
    if (lastVal !== undefined && !Number.isNaN(lastVal)) return lastIdx;
    const minN = maxBack >= this.length ? 0 : Math.max(0, this.length - maxBack);
    if (last <= minN) return -1;
    const seen = this.keyLastSeen.get(key);
    let n = last - 1;
    if (seen !== undefined) {
      if (seen < (this.ts[this.index(minN)] ?? -Infinity)) return -1;
      n = Math.min(last - 1, this.lowerBound(seen));
    }
    for (; n >= minN; n--) {
      const i = this.index(n);
      const v = ring[i];
      if (v !== undefined && !Number.isNaN(v)) return i;
    }
    return -1;
  }
}

/** Aligned arrays for charts. `values[k][i]` is null where there is no data (uPlot gap). */
export interface Window {
  ts: number[];
  values: (number | null)[][];
}

/** Caller-owned target buffers for zero-allocation `windowInto` reads. */
export interface WindowIntoTarget {
  ts: number[] | Float64Array;
  values: ((number | null)[] | Float64Array)[];
}

export class LiveStore {
  private readonly nodes = new Map<string, NodeBuffer>();
  private readonly sampleListeners = new Map<string, Set<Listener>>();
  private readonly keyListeners = new Map<string, Map<string, Set<Listener>>>();
  private readonly dirtyNodes = new Set<string>();
  private readonly dirtyKeys = new Map<string, Set<string>>();
  private scheduled = false;
  private visibilityListening = false;
  private readonly schedule: (cb: () => void) => void;
  private revisions = 0;

  constructor(
    readonly capacity: number = DEFAULT_CAPACITY,
    schedule?: (cb: () => void) => void,
  ) {
    this.schedule =
      schedule ??
      ((cb) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(cb);
        else setTimeout(cb, 16);
      });
  }

  private readonly onVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      this.unlistenVisibility();
      if (this.dirtyNodes.size || this.dirtyKeys.size) this.flush();
    }
  };

  private listenVisibility(): void {
    if (this.visibilityListening || typeof document === 'undefined') return;
    this.visibilityListening = true;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  private unlistenVisibility(): void {
    if (!this.visibilityListening || typeof document === 'undefined') return;
    this.visibilityListening = false;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  buffer(node: string): NodeBuffer | undefined {
    return this.nodes.get(node);
  }

  private ensure(node: string): NodeBuffer {
    let b = this.nodes.get(node);
    if (!b) {
      b = new NodeBuffer(this.capacity);
      this.nodes.set(node, b);
    }
    return b;
  }

  pushSample(sample: Sample): void {
    const b = this.ensure(sample.node_id);
    if (b.length > 0 && sample.ts <= b.lastTs()) {
      if (sample.ts < b.lastTs()) {
        const streak = b.backwardStreak;
        const prev = streak[streak.length - 1];
        if (!prev || sample.ts > prev.ts) streak.push(sample);
        else b.backwardStreak = [sample];
        if (b.backwardStreak.length >= 3) {
          const jumped = b.backwardStreak;
          b.backwardStreak = [];
          const first = jumped[0];
          if (first) {
            b.rewindBefore(first.ts);
            for (const s of jumped) this.applySample(b, s);
          }
        }
      }
      return;
    }
    b.backwardStreak = [];
    this.applySample(b, sample);
  }

  private applySample(b: NodeBuffer, sample: Sample): void {
    const flat = flatten(sample);
    // Reject out-of-order or duplicate ticks before mutating latest / gpuSeen / revision.
    if (!b.push(sample.ts, flat)) return;
    // procs is null on ticks between process refreshes: keep the last known list.
    b.latest = sample.procs == null && b.latest?.procs ? { ...sample, procs: b.latest.procs } : sample;
    for (const i of answeredIndexes(sample)) b.gpuSeen.set(i, sample.ts);
    b.runEnded = false;
    b.revision = ++this.revisions;
    this.markDirty(sample.node_id, flat.keys());
  }

  /** Ingest a coalesced SPK1 binary batch directly into node rings (zero flatten() calls, single rAF flush). */
  pushBinaryBatch(items: readonly DecodedBatchSample[]): void {
    if (!items.length) return;
    let anyDirty = false;
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item) continue;
      const b = this.ensure(item.node_id);
      if (b.length > 0 && item.ts <= b.lastTs()) {
        if (item.sample && item.ts < b.lastTs()) {
          const streak = b.backwardStreak;
          const prev = streak[streak.length - 1];
          if (!prev || item.ts > prev.ts) streak.push(item.sample);
          else b.backwardStreak = [item.sample];
          if (b.backwardStreak.length >= 3) {
            const jumped = b.backwardStreak;
            b.backwardStreak = [];
            const first = jumped[0];
            if (first) {
              b.rewindBefore(first.ts);
              for (const s of jumped) this.applySample(b, s);
            }
          }
        }
        continue;
      }
      b.backwardStreak = [];
      const { keys, values, length } = item.metrics;
      if (!b.pushFlat(item.ts, keys, values, length)) continue;
      if (item.sample) {
        const sample = item.sample;
        b.latest = sample.procs == null && b.latest?.procs ? { ...sample, procs: b.latest.procs } : sample;
        for (const gpuIdx of answeredIndexes(sample)) b.gpuSeen.set(gpuIdx, sample.ts);
      }
      b.runEnded = false;
      b.revision = ++this.revisions;
      this.recordDirty(item.node_id, keys, length);
      anyDirty = true;
    }
    if (anyDirty) this.scheduleFlush();
  }

  /** Back-fill a node from a HistoryResponse, merged column-wise by timestamp without per-tick Map allocations:
   *  ticks the buffer doesn't hold are added, held ticks keep their values, and the newest `capacity` ticks are kept. */
  seed(resp: HistoryResponse): void {
    const respLen = resp.ts.length;
    if (!respLen) return;
    const b = this.ensure(resp.node_id);
    const keys = Object.keys(resp.series);

    const addedIdx: number[] = [];
    const seenTs = new Set<number>();
    let firstAdded = Infinity;
    let sorted = true;
    let prevT = -Infinity;
    for (let i = 0; i < respLen; i++) {
      const t = resp.ts[i];
      if (t === undefined || !Number.isFinite(t)) continue;
      const n = b.lowerBound(t);
      if (n < b.length && b.ts[b.index(n)] === t) continue;
      if (seenTs.has(t)) continue;
      seenTs.add(t);
      if (t < firstAdded) firstAdded = t;
      if (t < prevT) sorted = false;
      prevT = t;
      addedIdx.push(i);
    }
    const addedCount = addedIdx.length;
    if (!addedCount) return;

    if (!sorted) {
      addedIdx.sort((ia, ib) => (resp.ts[ia] ?? 0) - (resp.ts[ib] ?? 0));
    }

    const oldStart = b.start;
    const keep = b.lowerBound(firstAdded);
    const oldTailLen = b.length - keep;
    const tailLen = oldTailLen + addedCount;
    const totalLen = Math.min(b.capacity, keep + tailLen);
    const startInCombined = keep + tailLen - totalLen;
    const tailSkip = Math.max(0, startInCombined - keep);
    const tailOutLen = tailLen - tailSkip;
    const newKeep = Math.max(0, keep - startInCombined);
    const newStart = startInCombined < keep ? (oldStart + startInCombined) % b.capacity : oldStart;

    const tailSrc = new Int32Array(tailOutLen);
    const tailTs = new Float64Array(tailOutLen);
    let pOld = 0;
    let pNew = 0;
    let outPos = 0;
    for (let step = 0; step < tailLen; step++) {
      const nextNewIdx = addedIdx[pNew];
      const nextNewTs = nextNewIdx !== undefined ? (resp.ts[nextNewIdx] ?? 0) : Infinity;
      const takeOld =
        pOld < oldTailLen &&
        (nextNewIdx === undefined || (b.ts[(oldStart + keep + pOld) % b.capacity] ?? 0) <= nextNewTs);
      if (takeOld) {
        if (step >= tailSkip) {
          tailSrc[outPos] = ~pOld;
          tailTs[outPos] = b.ts[(oldStart + keep + pOld) % b.capacity] ?? 0;
          outPos++;
        }
        pOld++;
      } else if (nextNewIdx !== undefined) {
        pNew++;
        if (step >= tailSkip) {
          tailSrc[outPos] = nextNewIdx;
          tailTs[outPos] = resp.ts[nextNewIdx] ?? 0;
          outPos++;
        }
      }
    }

    for (let j = 0; j < tailOutLen; j++) {
      b.ts[(newStart + newKeep + j) % b.capacity] = tailTs[j] ?? 0;
    }
    b.start = newStart;
    b.length = totalLen;
    const oldestTs = b.length > 0 ? (b.ts[b.start] ?? -Infinity) : -Infinity;

    const scratch = oldTailLen > 0 ? new Float64Array(oldTailLen) : null;
    const tickCounts = new Int32Array(tailOutLen);

    for (const [key, ring] of b.values) {
      const col = resp.series[key];
      if (scratch) {
        for (let m = 0; m < oldTailLen; m++) {
          scratch[m] = ring[(oldStart + keep + m) % b.capacity] ?? NaN;
        }
      }
      let lastSeen = b.getKeyLastSeen(key) ?? -Infinity;
      for (let j = 0; j < tailOutLen; j++) {
        const src = tailSrc[j] ?? 0;
        let v: number;
        if (src < 0) {
          v = scratch ? (scratch[~src] ?? NaN) : NaN;
        } else {
          const raw = col?.[src];
          v = raw == null ? NaN : raw;
        }
        ring[(newStart + newKeep + j) % b.capacity] = v;
        if (!Number.isNaN(v)) {
          tickCounts[j] = (tickCounts[j] ?? 0) + 1;
          const t = tailTs[j] ?? -Infinity;
          if (t > lastSeen) lastSeen = t;
        }
      }
      if (lastSeen > -Infinity) b.setKeyLastSeen(key, lastSeen);
    }

    const newCols: { key: string; col: readonly (number | null)[]; lastSeen: number }[] = [];
    for (const key of keys) {
      if (b.values.has(key)) continue;
      const col = resp.series[key];
      if (!col) continue;
      let lastSeen = -Infinity;
      for (let j = 0; j < tailOutLen; j++) {
        const src = tailSrc[j] ?? -1;
        if (src < 0) continue;
        const raw = col[src];
        if (raw != null && !Number.isNaN(raw)) {
          tickCounts[j] = (tickCounts[j] ?? 0) + 1;
          const t = tailTs[j] ?? -Infinity;
          if (t > lastSeen) lastSeen = t;
        }
      }
      if (lastSeen > -Infinity) newCols.push({ key, col, lastSeen });
    }

    for (let j = 0; j < tailOutLen; j++) {
      const tc = tickCounts[j] ?? 0;
      if (tc > b.largestTick) b.largestTick = tc;
    }
    const keyCap = Math.max(KEY_CAP_FLOOR, 2 * b.largestTick);
    const respKeySet = newCols.length > 0 ? new Set(keys) : null;

    for (const { key, col, lastSeen } of newCols) {
      let ring: Float64Array;
      if (b.values.size >= keyCap) {
        const reused = b.evictDeadKey(oldestTs, (k) => respKeySet?.has(k) ?? false);
        if (!reused) continue;
        ring = reused;
      } else {
        ring = new Float64Array(b.capacity).fill(NaN);
      }
      for (let j = 0; j < tailOutLen; j++) {
        const src = tailSrc[j] ?? -1;
        if (src < 0) continue;
        const raw = col[src];
        if (raw != null) ring[(newStart + newKeep + j) % b.capacity] = raw;
      }
      b.values.set(key, ring);
      b.setKeyLastSeen(key, lastSeen);
    }

    b.revision = ++this.revisions;
    this.markDirty(resp.node_id, keys);
  }

  endRun(node: string): void {
    const b = this.nodes.get(node);
    if (!b || b.runEnded) return;
    b.runEnded = true;
    if (b.latest?.procs) {
      b.latest = { ...b.latest, procs: null };
    }
    b.revision = ++this.revisions;
    this.markDirty(node, []);
  }

  removeNode(node: string): void {
    const prev = this.nodes.get(node);
    if (!prev) return;
    this.nodes.delete(node);
    this.markDirty(node, prev.values.keys());
  }

  latest(node: string): Sample | null {
    return this.nodes.get(node)?.latest ?? null;
  }

  revision(node: string): number {
    return this.nodes.get(node)?.revision ?? 0;
  }

  /** Seconds GPU `index` has sent nothing, up to the latest live sample. HELD_READINGS do not count as readings, a
   *  gap of `gapS` or more between ticks starts the count again, and the walk stops once the silence reaches
   *  `atMost`. Null from endRun until the next live sample. */
  gpuSilentFor(node: string, index: number, gapS = Infinity, atMost = gapS): number | null {
    const b = this.nodes.get(node);
    if (!b?.latest || b.runEnded) return null;
    const seen = b.gpuSeen.get(index) ?? -Infinity;
    const end = b.latest.ts;
    // O(1) fast path: GPU answered on (or after) the latest tick.
    if (seen >= end) return 0;
    const prefix = `gpu${String(index)}.`;
    const held = new Set(HELD_READINGS.map((f) => gpuKey(index, f)));
    const rings: Float64Array[] = [];
    for (const [k, ring] of b.values) {
      if (k.startsWith(prefix) && !held.has(k)) rings.push(ring);
    }
    for (let n = b.length - 1; n >= 0; n--) {
      const i = b.index(n);
      const t = b.ts[i] ?? 0;
      if (t <= seen || rings.some((ring) => !Number.isNaN(ring[i] ?? NaN))) return end - Math.max(t, seen);
      if (end - t >= atMost || (n > 0 && t - (b.ts[b.index(n - 1)] ?? 0) >= gapS)) return end - t;
    }
    return end - (b.ts[b.index(0)] ?? end);
  }

  lastTs(node: string): number | null {
    const t = this.nodes.get(node)?.lastTs();
    return t === undefined || Number.isNaN(t) ? null : t;
  }

  /** Most recent value of a key, or null if the key has no value at the latest tick. */
  latestValue(node: string, key: string): number | null {
    const b = this.nodes.get(node);
    const ring = b?.values.get(key);
    if (!b || !ring || !b.length) return null;
    const v = ring[b.index(b.length - 1)];
    return v === undefined || Number.isNaN(v) ? null : v;
  }

  hasKey(node: string, key: string): boolean {
    return this.nodes.get(node)?.values.has(key) ?? false;
  }

  keys(node: string): string[] {
    return [...(this.nodes.get(node)?.values.keys() ?? [])];
  }

  /** Copy the ticks with ts >= from for `keys` into chart-ready aligned arrays. */
  window(node: string, keys: readonly string[], from = -Infinity): Window {
    const b = this.nodes.get(node);
    if (!b?.length) return { ts: [], values: keys.map(() => []) };
    const lo = b.lowerBound(from);
    const n = b.length - lo;
    const ts = new Array<number>(n);
    const rings = keys.map((k) => b.values.get(k));
    const values = keys.map(() => new Array<number | null>(n));
    for (let j = 0; j < n; j++) {
      const i = b.index(lo + j);
      ts[j] = b.ts[i] ?? 0;
      for (let k = 0; k < rings.length; k++) {
        const v = rings[k]?.[i];
        (values[k] as (number | null)[])[j] = v === undefined || Number.isNaN(v) ? null : v;
      }
    }
    return { ts, values };
  }

  /**
   * Fill caller-owned `out.ts` and `out.values` buffers in-place with ticks where ts >= from, returning the number
   * of ticks written. Missing values are written as `NaN` for Float64Array columns and `null` for plain array columns.
   */
  windowInto(node: string, keys: readonly string[], from: number, out: WindowIntoTarget): number {
    const b = this.nodes.get(node);
    const kLen = Math.min(keys.length, out.values.length);
    if (!b?.length) {
      if (Array.isArray(out.ts)) out.ts.length = 0;
      for (let k = 0; k < kLen; k++) {
        const col = out.values[k];
        if (Array.isArray(col)) col.length = 0;
      }
      return 0;
    }
    const lo = b.lowerBound(from);
    const n = b.length - lo;
    const maxLen = Array.isArray(out.ts) ? n : Math.min(n, out.ts.length);
    if (Array.isArray(out.ts)) out.ts.length = maxLen;
    for (let j = 0; j < maxLen; j++) {
      out.ts[j] = b.ts[b.index(lo + j)] ?? 0;
    }
    for (let k = 0; k < kLen; k++) {
      const col = out.values[k];
      if (!col) continue;
      const key = keys[k];
      const ring = key !== undefined ? b.values.get(key) : undefined;
      if (col instanceof Float64Array) {
        const colLen = Math.min(maxLen, col.length);
        if (!ring) {
          col.fill(NaN, 0, colLen);
        } else {
          for (let j = 0; j < colLen; j++) {
            const v = ring[b.index(lo + j)];
            col[j] = v === undefined ? NaN : v;
          }
        }
      } else {
        col.length = maxLen;
        if (!ring) {
          for (let j = 0; j < maxLen; j++) col[j] = null;
        } else {
          for (let j = 0; j < maxLen; j++) {
            const v = ring[b.index(lo + j)];
            col[j] = v === undefined || Number.isNaN(v) ? null : v;
          }
        }
      }
    }
    return maxLen;
  }

  subscribeSample(node: string, cb: Listener): () => void {
    return this.add(this.sampleListeners, node, cb);
  }

  subscribe(node: string, key: string, cb: Listener): () => void {
    let nodeMap = this.keyListeners.get(node);
    if (!nodeMap) {
      nodeMap = new Map();
      this.keyListeners.set(node, nodeMap);
    }
    let set = nodeMap.get(key);
    if (!set) {
      set = new Set();
      nodeMap.set(key, set);
    }
    set.add(cb);
    return () => {
      if (!set.delete(cb)) return;
      if (!set.size) {
        nodeMap.delete(key);
        if (!nodeMap.size) this.keyListeners.delete(node);
      }
    };
  }

  private add(map: Map<string, Set<Listener>>, id: string, cb: Listener): () => void {
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) map.delete(id);
    };
  }

  private recordDirty(node: string, keys: Iterable<string>, limit?: number): void {
    this.dirtyNodes.add(node);
    const nodeKeyListeners = this.keyListeners.get(node);
    if (nodeKeyListeners?.size) {
      let dirty = this.dirtyKeys.get(node);
      if (Array.isArray(keys) && limit !== undefined) {
        for (let j = 0; j < limit; j++) {
          const k = keys[j] as string | undefined;
          if (k === undefined || !nodeKeyListeners.has(k)) continue;
          if (!dirty) {
            dirty = new Set();
            this.dirtyKeys.set(node, dirty);
          }
          dirty.add(k);
        }
      } else {
        for (const k of keys) {
          if (!nodeKeyListeners.has(k)) continue;
          if (!dirty) {
            dirty = new Set();
            this.dirtyKeys.set(node, dirty);
          }
          dirty.add(k);
        }
      }
    }
  }

  private scheduleFlush(): void {
    if (typeof document !== 'undefined' && document.hidden) {
      this.listenVisibility();
      return;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => {
      if (typeof document !== 'undefined' && document.hidden) {
        this.scheduled = false;
        this.listenVisibility();
        return;
      }
      this.flush();
    });
  }

  private markDirty(node: string, keys: Iterable<string>): void {
    this.recordDirty(node, keys);
    this.scheduleFlush();
  }

  /** Deliver pending notifications now (normally called once per animation frame). */
  flush(): void {
    this.scheduled = false;
    this.unlistenVisibility();
    const nodes = [...this.dirtyNodes];
    this.dirtyNodes.clear();
    const dirtyKeyEntries: [string, string[]][] = [];
    for (const [node, set] of this.dirtyKeys) {
      if (set.size) dirtyKeyEntries.push([node, [...set]]);
    }
    this.dirtyKeys.clear();
    for (const n of nodes) this.sampleListeners.get(n)?.forEach((cb) => { cb(); });
    for (const [node, keys] of dirtyKeyEntries) {
      const nodeMap = this.keyListeners.get(node);
      if (!nodeMap) continue;
      for (const k of keys) nodeMap.get(k)?.forEach((cb) => { cb(); });
    }
  }

  /** Active subscriptions (sample + key), for the leak tests. */
  listenerCount(): number {
    let n = 0;
    for (const set of this.sampleListeners.values()) n += set.size;
    for (const nodeMap of this.keyListeners.values()) {
      for (const set of nodeMap.values()) n += set.size;
    }
    return n;
  }

  /** Approximate bytes held by typed arrays (used by the memory-bound test). */
  byteSize(): number {
    let total = 0;
    for (const b of this.nodes.values()) {
      total += b.ts.byteLength;
      for (const r of b.values.values()) total += r.byteLength;
    }
    return total;
  }
}

export const liveStore = new LiveStore();

/**
 * Subscribe a component to a derived value of a node's latest Sample. The component re-renders only when
 * `isEqual(previous, next)` is false, so a Stat showing GPU temperature ignores ticks where the temperature
 * did not change. The selector runs again after a seed too, since it may read the node's history.
 */
export function useLatest<T>(
  node: string,
  selector: (s: Sample | null) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
  store: LiveStore = liveStore,
): T {
  const cache = useRef<{ store: LiveStore; node: string; revision: number; selector: (s: Sample | null) => T; value: T } | null>(null);
  const subscribe = useCallback((cb: Listener) => store.subscribeSample(node, cb), [store, node]);
  const getSnapshot = () => {
    const revision = store.revision(node);
    const prev = cache.current;
    if (prev && prev.store === store && prev.node === node && prev.revision === revision && prev.selector === selector) {
      return prev.value;
    }
    const next = selector(store.latest(node));
    if (prev && prev.store === store && prev.node === node && isEqual(prev.value, next)) {
      cache.current = { store, node, revision, selector, value: prev.value };
      return prev.value;
    }
    cache.current = { store, node, revision, selector, value: next };
    return next;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
