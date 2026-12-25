// Energy from NVML's cumulative counters (gpu<i>.energy_j) and its display, shared by the Overview, GPU and
// Thermals & Power screens so every screen totals and formats energy the same way. Unit-tested in energy.test.ts.
import { andList, DASH, type Formatter } from '../../lib/format';
import { gpuIndexes, gpuList } from '../../lib/gpu';
import { gpuKey } from '../../lib/metrics';
import type { NodeInfo, Sample } from '../../lib/types';
import type { LiveStore, NodeBuffer } from '../../store/live';

const J_PER_KWH = 3.6e6;
const NBSP = '\u00a0';

/**
 * Increase of a cumulative counter over readings, oldest first: every forward step adds; a backward step is a
 * counter reset (driver reload, reboot), after which the counter restarted from zero, so the new reading itself is
 * the energy since the reset. Missing and non-finite readings are skipped.
 */
export function counterIncrease(values: ArrayLike<number | null | undefined>): { joules: number; first: number | null; last: number | null; steps: number } {
  let prev: number | null = null;
  let first: number | null = null;
  let joules = 0;
  let steps = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || !Number.isFinite(v)) continue;
    if (prev === null) first = v;
    else {
      joules += v >= prev ? v - prev : v;
      steps++;
    }
    prev = v;
  }
  return { joules, first, last: prev, steps };
}

/** Energy (J) over a series of counter readings, or null when fewer than two readings exist (no interval). */
export function counterDelta(values: ArrayLike<number | null | undefined>): number | null {
  const r = counterIncrease(values);
  return r.steps ? r.joules : null;
}

/**
 * Energy over a history response for a counter key. Rollups store the counter's last value per bucket, so the
 * first bucket's own increase is recovered from its minimum (the reading nearest the range start) when present.
 */
export function historyEnergy(series: readonly (number | null)[] | undefined, min?: readonly (number | null)[]): number | null {
  if (!series?.length) return null;
  const firstIdx = series.findIndex((v) => v != null);
  const start = firstIdx >= 0 ? min?.[firstIdx] : null;
  return counterDelta(start != null ? [start, ...series.slice(firstIdx)] : series);
}

/**
 * Extend a history total with newer live readings of the same counter. The live window may overlap the last history
 * bucket (bucket timestamps are centres or means, not ends), so leading readings at or below the last history reading
 * are already counted and are skipped: the counter only grows, so they precede it. From the first reading above it,
 * increases count as usual (restarts within the live readings included).
 */
export function extendCounter(lastHistory: number | null, liveValues: readonly (number | null)[]): number {
  let start = 0;
  if (lastHistory != null) {
    while (start < liveValues.length && (liveValues[start] == null || (liveValues[start] ?? 0) <= lastHistory)) start++;
  }
  const rest = liveValues.slice(start);
  const inc = counterIncrease(rest);
  const seam = lastHistory != null && inc.first != null ? inc.first - lastHistory : 0;
  return inc.joules + seam;
}

/** Energy over a counter's history plus the live readings after it (see extendCounter): totals that are as fresh as
 *  the live view, not as old as the last closed history bucket. `liveAfter` reads live values newer than a time. */
export function historyPlusLive(resp: { ts: readonly number[]; resolution_s: number; series: Record<string, readonly (number | null)[]>; min: Record<string, readonly (number | null)[]> }, key: string, liveAfter: (ts: number) => readonly (number | null)[]): number | null {
  const values = resp.series[key] ?? [];
  const base = historyEnergy(values, resp.min[key]);
  let i = values.length - 1;
  while (i >= 0 && values[i] == null) i--;
  if (i < 0) return base;
  // Live readings from the start of the last bucket on: extendCounter skips the ones that bucket already counted.
  const extra = extendCounter(values[i] ?? null, liveAfter((resp.ts[i] ?? 0) - resp.resolution_s));
  return (base ?? 0) + extra;
}

/** Energy counter keys for a node's GPUs. Empty when NodeInfo explicitly reports 0 GPUs and the latest sample has none
 *  either; defaults to gpu0 before NodeInfo arrives. */
export const energyKeys = (info: NodeInfo | null | undefined, sample?: Sample | null) => {
  if (info && info.gpus.length === 0) {
    return sample?.gpu.length ? sample.gpu.map((g) => gpuKey(g.index, 'energy_j')) : [];
  }
  return gpuIndexes(info).map((i) => gpuKey(i, 'energy_j'));
};

/** historyPlusLive summed over several counters (one per GPU), or null when none of them has a reading. */
export function sumCounters(resp: Parameters<typeof historyPlusLive>[0], keys: readonly string[], liveAfter: (key: string, ts: number) => readonly (number | null)[]): number | null {
  let sum: number | null = null;
  for (const k of keys) {
    const j = historyPlusLive(resp, k, (t) => liveAfter(k, t));
    if (j !== null) sum = (sum ?? 0) + j;
  }
  return sum;
}

export interface GpuStop {
  index: number;
  at: number | null;
}

export function lastMove(ts: readonly number[], values: readonly (number | null)[]): number | null {
  let held: number | null = null;
  let since: number | null = null;
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v == null) continue;
    if (held === null) held = v;
    else if (v !== held) return since;
    since = ts[i] ?? null;
  }
  return null;
}

function lastMoveInRing(b: NodeBuffer, key: string, lo: number): number | null {
  const ring = b.values.get(key);
  if (!ring || lo >= b.length) return null;
  let held: number | null = null;
  let since: number | null = null;
  for (let n = b.length - 1; n >= lo; n--) {
    const i = b.index(n);
    const v = ring[i];
    if (v === undefined || Number.isNaN(v)) continue;
    if (held === null) held = v;
    else if (v !== held) return since;
    since = b.ts[i] ?? null;
  }
  return null;
}

const GPU_STOPS_FALLBACK_WINDOW_S = 900;

export function gpuStops(
  store: Pick<LiveStore, 'window'> & Partial<Pick<LiveStore, 'buffer' | 'lastTs'>>,
  node: string,
  quiet: readonly number[],
  fromTs?: number,
): GpuStop[] {
  if (store.buffer) {
    const b = store.buffer(node);
    if (!b || b.length === 0) return quiet.map((index) => ({ index, at: null }));
    const lo = fromTs !== undefined ? b.lowerBound(fromTs) : 0;
    return quiet.map((index) => ({ index, at: lastMoveInRing(b, gpuKey(index, 'energy_j'), lo) }));
  }
  const last = store.lastTs?.(node);
  const bound = fromTs ?? (last != null ? last - GPU_STOPS_FALLBACK_WINDOW_S : undefined);
  return quiet.map((index) => {
    const w = store.window(node, [gpuKey(index, 'energy_j')], bound);
    return { index, at: lastMove(w.ts, w.values[0] ?? []) };
  });
}

export const sameStops = (a: readonly GpuStop[], b: readonly GpuStop[]) =>
  a.length === b.length && a.every((s, i) => s.index === b[i]?.index && s.at === b[i].at);

export const formatHm = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

export const untilText = (at: number | null, many = false) => `until ${at === null ? (many ? 'their last readings' : 'its last reading') : formatHm(at)}`;

export function stopsText(stops: readonly GpuStop[]): string {
  const byMinute = new Map<string, GpuStop[]>();
  for (const s of stops) {
    const hm = s.at === null ? '' : formatHm(s.at);
    byMinute.set(hm, [...(byMinute.get(hm) ?? []), s]);
  }
  return andList([...byMinute.values()].map((g) => `${gpuList(g.map((s) => s.index))} ${untilText(g[0]?.at ?? null, g.length > 1)}`));
}

export const joulesToKwh = (j: number) => j / J_PER_KWH;

/** Energy for display: Wh below 1 kWh (a 3-minute window is a few Wh), kWh with 2 decimals above. */
export function formatEnergyAuto(joules: number | null | undefined): string {
  if (joules == null || !Number.isFinite(joules)) return DASH;
  const kwh = joulesToKwh(Math.max(0, joules));
  if (kwh >= 0.9995) return `${kwh.toFixed(kwh >= 100 ? 0 : 2)}${NBSP}kWh`;
  const wh = kwh * 1000;
  return `${wh.toFixed(wh >= 100 ? 0 : wh >= 10 ? 1 : 2)}${NBSP}Wh`;
}

/** kWh in, always shown in kWh (3 significant figures): one unit for a figure that grows all day. */
export const kwhParts: Formatter = (kwh) => {
  if (!Number.isFinite(kwh)) return { value: DASH, unit: '' };
  const v = Math.max(0, kwh);
  return { value: v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : v >= 1 ? 2 : 3), unit: 'kWh' };
};

/** Energy in kWh with 3 significant figures ("0.812 kWh", "1.22 kWh"): one unit for a figure that grows all day,
 *  so it never appears to drop when it crosses from Wh to kWh. */
export function formatKwh(joules: number | null | undefined): string {
  if (joules == null || !Number.isFinite(joules)) return DASH;
  const p = kwhParts(joulesToKwh(joules));
  return `${p.value}${NBSP}${p.unit}`;
}

/** Cost of `joules` at `ratePerKwh`, e.g. "£0.42"; amounts that round to zero read "< £0.01" rather than "£0.00". */
export function formatEnergyCost(joules: number | null | undefined, ratePerKwh: number, currency: string): string {
  if (joules == null || !Number.isFinite(joules) || !Number.isFinite(ratePerKwh)) return DASH;
  const amount = joulesToKwh(Math.max(0, joules)) * ratePerKwh;
  if (amount > 0 && amount < 0.005) return `<${NBSP}${currency}0.01`;
  return `${currency}${amount.toFixed(2)}`;
}

/** Local midnight (epoch seconds) of the day containing `nowS`. */
export function startOfDay(nowS: number): number {
  const d = new Date(nowS * 1000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000;
}
