// Overview data hooks. Live values are read from the LiveStore's flattened rings (which also hold the history seeded
// on connect), so an offline node still shows its last known values after a reload. Re-exports shared live primitives
// for compatibility with guide/ and tests while narrowing cluster subscriptions to primitive keys.
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { gapAcross, type NotReported } from '../../lib/capabilities';
import { gpuCountText, gpuSetGap, nodeGpuKey, nodeTotalGap, totalFrom } from '../../lib/gpu';
import { guideStage, isNewNode } from '../../lib/onboarding';
import type { HistoryResponse, NodeInfo, NodeState } from '../../lib/types';
import { quietGpusOf, silentForOf, useLiveConditions } from '../../store/attention';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { openAlerts, useEvents } from '../../store/events';
import { liveStore } from '../../store/live';
import { energyKeys, gpuStops, sameStops, sumCounters, type GpuStop } from '../shared/energy';
import {
  joinSpanRefresh,
  loadSpan,
  shallowEqual,
  useAcross,
  useLiveValue,
  useNodeFreshness,
  type Freshness,
} from '../shared/live';
import { breathLevel, clusterHealth, clusterTotals, openAlertCounts, welcomeSentence, type Health, type NodeNumbers } from './model';

export {
  shallowEqual,
  useAcross,
  useLiveValue,
  useNodeFreshness as useFreshness,
  type Freshness,
};

export interface ClusterGpuNow {
  util: number | null;
  power: number | null;
  /** Nodes left out of `power` because `nodeTotalGap` explains their missing power, one per line. */
  dropped: string;
  utilFrom: string;
  /** How many of the nodes `util` averages. */
  utilNodes: number;
  /** Why there is no `util` or no `power` (gapAcross over the nodes' gaps), while no node has one. */
  utilGap: NotReported | null;
  powerGap: NotReported | null;
}

/** "4 of 5 GPUs": the GPUs the nodes' utilisation totals read, out of every GPU the nodes list, while any of them is
 *  missing (a node reads only some of its GPUs, or has no utilisation at all); '' when every GPU is read. */
export function utilGpusRead(ids: readonly string[], nodes: Readonly<Record<string, NodeState | undefined>>): string {
  let from = 0;
  let of = 0;
  for (const id of ids) {
    const info = nodes[id]?.info;
    const listed = info?.gpus.length ?? 0;
    const read = liveStore.latestValue(id, nodeGpuKey(info, 'util')) !== null;
    from += read ? (totalFrom(info, liveStore.latest(id), 'util')?.from ?? listed) : 0;
    of += listed;
  }
  return from < of ? gpuCountText({ from, of }) : '';
}

/** The node's GPU utilisation and how many GPUs it is the mean of. */
export function nodeUtil(id: string, info: NodeInfo | null | undefined): Pick<NodeNumbers, 'util' | 'utilGpus'> {
  return {
    util: liveStore.latestValue(id, nodeGpuKey(info, 'util')),
    utilGpus: totalFrom(info, liveStore.latest(id), 'util')?.from ?? Math.max(1, info?.gpus.length ?? 0),
  };
}

/** The live nodes' GPU load and power from each node's totals: utilisation averaged over GPUs, and summed power. */
export function clusterGpuNow(ids: readonly string[], nodes: Readonly<Record<string, NodeState | undefined>>): ClusterGpuNow {
  const utilGaps: [string, NotReported][] = [];
  const powerGaps: [string, NotReported][] = [];
  const numbers = ids.map((id) => {
    const info = nodes[id]?.info;
    const util = nodeUtil(id, info);
    const power = liveStore.latestValue(id, nodeGpuKey(info, 'power_w'));
    const utilGap = util.util === null ? nodeTotalGap(info, liveStore.latest(id), 'util', silentForOf(id, info)) : null;
    const powerGap = power === null ? nodeTotalGap(info, liveStore.latest(id), 'power_w', silentForOf(id, info)) : null;
    if (utilGap) utilGaps.push([id, utilGap]);
    if (powerGap) powerGaps.push([id, powerGap]);
    return { ...util, power, memUsed: null, memTotal: null, psi: null };
  });
  const t = clusterTotals(numbers);
  return {
    util: t.util,
    power: t.power,
    dropped: powerGaps.map(([id]) => id).join('\n'),
    utilFrom: utilGpusRead(ids, nodes),
    utilNodes: numbers.filter((n) => n.util !== null).length,
    utilGap: t.util === null ? gapAcross(utilGaps) : null,
    powerGap: t.power === null ? gapAcross(powerGaps) : null,
  };
}

/** Ids of the nodes whose data is current (online, and the browser is connected to the console). */
export function useOnlineIds(): string[] {
  const consoleLive = useConnection((s) => s.status === 'live');
  const key = useCluster((s) => (consoleLive ? s.order.filter((id) => s.nodes[id]?.status === 'online').join('\u0000') : ''));
  return useMemo(() => (key ? key.split('\u0000') : []), [key]);
}

/** The cluster sentence and pill (Overview hero, Wall): node states, live GPU flags and open alerts. */
export function useClusterHealth(): Health & { welcome: string | null } {
  const order = useCluster((s) => s.order);
  // Narrow subscription: re-render only when any node's status or first_seen state changes, not on unrelated fields.
  const stateKey = useCluster((s) =>
    s.order.map((id) => `${id}:${s.nodes[id]?.status ?? ''}:${isNewNode(s.nodes[id]) ? '1' : '0'}`).join('\u0000'),
  );
  const consoleLive = useConnection((s) => s.status === 'live');
  const notLiveIds = useMemo(() => {
    const nodes = useCluster.getState().nodes;
    return order.filter((id) => nodes[id]?.status !== 'online');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, stateKey]);
  const alerts = useEvents(useShallow((s) => openAlertCounts(s.events, notLiveIds)));
  const open = useEvents(useShallow((s) => openAlerts(s.events)));
  const conditions = useLiveConditions(order);
  const firstVisit = useCluster((s) => guideStage(s.onboarding) === 'first');
  const nodes = useCluster.getState().nodes;
  const inputs = order.map((id) => ({
    id,
    status: nodes[id]?.status,
    conditions: conditions[id] ?? null,
    alerts: open.filter((e) => e.node_id === id),
    isNew: isNewNode(nodes[id]),
  }));
  const health = clusterHealth(inputs, alerts, consoleLive);
  return { ...health, welcome: consoleLive ? welcomeSentence(inputs, health, firstVisit) : null };
}

// ------------------------------------------------------------------------------------------------ energy today

export interface EnergyToday {
  joules: number | null;
  /** Nodes whose history never loaded (left out of the total). */
  missing: string[];
  empty: string[];
  /** Nodes counted up to their last reading because they are not reporting now: id -> time of that reading. */
  until: Record<string, number>;
  stops: Record<string, GpuStop[]>;
  loading: boolean;
}

const sameNodeStops = (a: Record<string, GpuStop[]>, b: Record<string, GpuStop[]>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([id, s]) => sameStops(s, b[id] ?? []));

/**
 * GPU (rail) energy since local midnight, summed over `ids` and each node's GPUs, computed exactly as the Thermals
 * tab does (sumCounters). Skips nodes whose `energy_j` is unsupported or that have 0 GPUs so empty-key history
 * requests are never sent.
 */
export function useEnergyToday(ids: readonly string[]): EnergyToday {
  const idsListKey = ids.join('\u0000');
  // Observe live GPU indexes so nodes with empty info.gpus that still send GPU samples (minimal info / older agents)
  // poll energy history as soon as their first sample arrives, while genuinely 0-GPU nodes stay silent.
  const sampleGpuKey = useAcross(
    ids,
    () =>
      ids
        .map((id) => {
          const g = liveStore.latest(id)?.gpu;
          return g?.length ? g.map((x) => x.index).join(',') : '';
        })
        .join('\u0000'),
    Object.is,
  );
  // Narrow subscription: only re-render when energy keys, support flags, or node online status change.
  const metaKey = useCluster((s) =>
    ids
      .map((id) => {
        const n = s.nodes[id];
        const info = n?.info;
        const unsupported = gpuSetGap(info, 'energy_j', 'every') !== null;
        const keys = unsupported ? [] : energyKeys(info).filter(Boolean);
        return `${id}\u0001${n?.status ?? ''}\u0001${String(n?.last_sample_ts ?? '')}\u0001${unsupported ? '1' : '0'}\u0001${keys.join(',')}`;
      })
      .join('\u0000'),
  );
  const currentNodes = useCluster.getState().nodes;
  const fetchEntries: [string, string][] = [];
  const skippedOfflineIds: string[] = [];
  for (const id of ids) {
    const info = currentNodes[id]?.info;
    if (gpuSetGap(info, 'energy_j', 'every') !== null) continue;
    const keys = energyKeys(info, liveStore.latest(id)).filter(Boolean);
    if (!keys.length) continue;
    const st = currentNodes[id]?.status;
    if (st === 'offline' || st === 'error') {
      skippedOfflineIds.push(id);
      continue;
    }
    fetchEntries.push([id, keys.join('\u0001')]);
  }
  const fetchKey = fetchEntries.map(([id, k]) => `${id}\u0001${k}`).join('\u0000');
  const skippedOfflineKey = skippedOfflineIds.join('\u0000');

  // Per node: undefined = not loaded yet, null = history unavailable and nothing loaded before.
  const [bases, setBases] = useState<{
    at: number;
    data: Record<string, { keysSig: string; resp: HistoryResponse | null } | undefined>;
  }>({ at: 0, data: {} });

  useEffect(() => {
    if (!fetchKey) return;
    const list = fetchKey.split('\u0000').map((entry) => entry.split('\u0001'));
    let cancelled = false;
    const put = (id: string, keysSig: string, v: HistoryResponse | null) => {
      if (cancelled) return;
      setBases((prev) => {
        const existing = prev.data[id];
        // A failed refresh keeps the last good history: energy already used does not disappear.
        if (v === null && existing?.keysSig === keysSig && existing.resp) return prev;
        return { at: Date.now(), data: { ...prev.data, [id]: { keysSig, resp: v } } };
      });
    };
    const load = () => {
      for (const [id = '', ...keys] of list) {
        if (!id || !keys.length) continue;
        const keysSig = keys.join('\u0001');
        loadSpan(id, keys, 'today')
          .then((r) => { put(id, keysSig, Array.isArray(r.ts) && typeof r.series === 'object' ? r : null); })
          .catch(() => { put(id, keysSig, null); });
      }
    };
    load();
    const stop = joinSpanRefresh('today', load);
    return () => {
      cancelled = true;
      stop();
    };
  }, [fetchKey]);

  const data = useMemo(() => {
    const out: Record<string, HistoryResponse | null | undefined> = {};
    for (const id of ids) {
      const info = currentNodes[id]?.info;
      const keysSig = energyKeys(info, liveStore.latest(id)).filter(Boolean).join('\u0001');
      const entry = bases.data[id];
      if (entry && entry.keysSig === keysSig) out[id] = entry.resp;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsListKey, sampleGpuKey, metaKey, bases]);

  const fetchableIds = useMemo(
    () => (fetchKey ? fetchKey.split('\u0000').map((entry) => entry.split('\u0001')[0] ?? '').filter(Boolean) : []),
    [fetchKey],
  );
  const loaded = fetchableIds.length === 0 || fetchableIds.some((id) => data[id] !== undefined);

  const sums = useAcross(
    ids,
    () => {
      const nodes = useCluster.getState().nodes;
      let sum: number | null = null;
      const empty: string[] = [];
      const stops: Record<string, GpuStop[]> = {};
      for (const id of ids) {
        const info = nodes[id]?.info;
        if (gpuSetGap(info, 'energy_j', 'every')) continue;
        const keys = energyKeys(info, liveStore.latest(id)).filter(Boolean);
        if (!keys.length) continue;
        const r = data[id];
        if (!r) {
          const st = nodes[id]?.status;
          if (st === 'offline' || st === 'error') empty.push(id);
          continue;
        }
        const j = sumCounters(r, keys, (k, t) => liveStore.window(id, [k], t).values[0] ?? []);
        if (j === null) {
          empty.push(id);
          continue;
        }
        sum = (sum ?? 0) + j;
        const quiet = quietGpusOf(id, info);
        if (quiet.length) stops[id] = gpuStops(liveStore, id, quiet);
      }
      // 0.0001 kWh steps: the display has 3 significant figures, so finer changes are invisible.
      return { joules: sum === null ? null : Math.round(sum / 360) * 360, empty: empty.join('\n'), stops };
    },
    (a, b) => a.joules === b.joules && a.empty === b.empty && sameNodeStops(a.stops, b.stops),
    `${idsListKey}|${sampleGpuKey}|${metaKey}|${skippedOfflineKey}|${String(bases.at)}`,
  );

  const nodes = useCluster.getState().nodes;
  const missing = fetchableIds.filter((id) => data[id] === null);
  const empty = sums.empty ? sums.empty.split('\n') : [];
  const until: Record<string, number> = {};
  for (const id of ids) {
    const st = nodes[id]?.status;
    if (!data[id] || empty.includes(id) || st === 'online' || st === 'connecting' || st === undefined) continue;
    const last = liveStore.lastTs(id) ?? nodes[id]?.last_sample_ts ?? null;
    if (last !== null) until[id] = last;
  }
  const stops = Object.fromEntries(Object.entries(sums.stops).filter(([id]) => nodes[id]?.status === 'online'));
  return { joules: sums.joules, missing, empty, until, stops, loading: !loaded };
}

// ------------------------------------------------------------------------------------------------ breathing glow

/**
 * Drive a card's ambient glow from GPU load without React renders: at most once a second, write `--glow` (0..1)
 * and `data-breath` (period bucket) on the element. CSS does the animation (and drops it under reduced motion).
 */
export function useBreath(ref: RefObject<HTMLElement | null>, node: string, active: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      const util = active ? liveStore.latestValue(node, nodeGpuKey(useCluster.getState().nodes[node]?.info, 'util')) : null;
      el.style.setProperty('--glow', util === null ? '0' : (Math.round(Math.min(100, Math.max(0, util)) / 5) / 20).toFixed(2));
      el.dataset.breath = String(active ? breathLevel(util) : 0);
    };
    apply();
    if (!active) return;
    let last = performance.now();
    let pending: ReturnType<typeof setTimeout> | null = null;
    const off = liveStore.subscribeSample(node, () => {
      const wait = 1000 - (performance.now() - last);
      if (wait <= 0) {
        last = performance.now();
        apply();
      } else {
        pending ??= setTimeout(() => {
          pending = null;
          last = performance.now();
          apply();
        }, wait);
      }
    });
    return () => {
      off();
      if (pending) clearTimeout(pending);
    };
  }, [ref, node, active]);
}
