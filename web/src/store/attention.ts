// What a node's status pill says: console status, raised by open alerts AND by live conditions the screen is already
// flagging, so a pill is never green beside a red flag.
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { nodeDisplayStatus, type Status } from '../design/components/StatusPill';
import { nodeCondition, nodeConditions, quietAfterS, quietGpus, sameCondition, sameNodeConditions, type LiveCondition, type NodeConditions } from '../lib/condition';
import type { SilentFor } from '../lib/gpu';
import { isNewNode } from '../lib/onboarding';
import type { NodeInfo, NodeStatus, Sample } from '../lib/types';
import { useCluster } from './cluster';
import { useConnection } from './connection';
import { eventsWithOpen, openAlertLevel, useEvents } from './events';
import { liveStore, useLatest } from './live';

type Level = 'warning' | 'critical' | null;

/** The more severe of two levels. */
export const worstLevel = (a: Level, b: Level): Level => (a === 'critical' || b === 'critical' ? 'critical' : (a ?? b));

const staleAfterS = () => useCluster.getState().cluster?.settings.stale_after_s;

/** quietGpus for node `id`. */
export const quietGpusOf = (id: string, info: NodeInfo | null | undefined, staleS = staleAfterS()) =>
  quietGpus(info, staleS, (index, gapS) => liveStore.gpuSilentFor(id, index, gapS));

export const gpuSilentForOf = (id: string, info: NodeInfo | null | undefined, index: number, staleS = staleAfterS()) =>
  liveStore.gpuSilentFor(id, index, quietAfterS(info, staleS), Infinity);

export const silentForOf = (id: string, info: NodeInfo | null | undefined): SilentFor => (index) => gpuSilentForOf(id, info, index);

/** Live condition of one node's GPUs; null unless the node is online (stale values never raise a pill). */
export function useLiveCondition(id: string): LiveCondition | null {
  const info = useCluster((s) => s.nodes[id]?.info);
  const online = useCluster((s) => s.nodes[id]?.status === 'online');
  const staleS = useCluster((s) => s.cluster?.settings.stale_after_s);
  const select = useCallback((s: Sample | null) => nodeCondition(info, s, quietGpusOf(id, info, staleS)), [id, info, staleS]);
  const c = useLatest(id, select, sameCondition);
  return online ? c : null;
}

/** Status pill for a node in any chrome (sidebar, card, header, wall, interconnect). */
export function useNodeDisplayStatus(id: string): Status {
  const status = useCluster((s) => s.nodes[id]?.status);
  const isNew = useCluster((s) => isNewNode(s.nodes[id]));
  const alert = useEvents((s) => openAlertLevel(eventsWithOpen(s), id));
  const consoleLive = useConnection((s) => s.status === 'live');
  const condition = useLiveCondition(id);
  return nodeDisplayStatus(status, worstLevel(alert, condition?.level ?? null), consoleLive, isNew);
}

interface PerNodeCache {
  revision: number;
  info: NodeInfo | null | undefined;
  status: NodeStatus | undefined;
  staleS: number | undefined;
  cond: NodeConditions | null;
}

/** Live conditions of several nodes, GPU by GPU (for the cluster sentence). Re-renders only when one of them changes,
 *  and recomputes only the specific node(s) whose live revision or metadata actually changed. */
export function useLiveConditions(ids: readonly string[]): Record<string, NodeConditions | null> {
  const nodes = useCluster((s) => s.nodes);
  const staleS = useCluster((s) => s.cluster?.settings.stale_after_s);
  const idsKey = ids.join('\u0000');
  const perNode = useRef(new Map<string, PerNodeCache>());
  const cache = useRef<{ sig: string; value: Record<string, NodeConditions | null> }>({ sig: '', value: {} });
  const subscribe = useCallback(
    (cb: () => void) => {
      const offs = (idsKey ? idsKey.split('\u0000') : []).map((id) => liveStore.subscribeSample(id, cb));
      return () => { offs.forEach((off) => { off(); }); };
    },
    [idsKey],
  );
  const get = () => {
    const prevMap = perNode.current;
    const prevValue = cache.current.value;
    let changed = cache.current.sig !== idsKey;
    const value: Record<string, NodeConditions | null> = {};
    for (const id of ids) {
      const n = nodes[id];
      const rev = liveStore.revision(id);
      const cached = prevMap.get(id);
      let cond: NodeConditions | null;
      if (cached && cached.revision === rev && cached.info === n?.info && cached.status === n?.status && cached.staleS === staleS) {
        cond = cached.cond;
      } else {
        cond = n?.status === 'online' ? nodeConditions(n.info, liveStore.latest(id), quietGpusOf(id, n.info, staleS)) : null;
        prevMap.set(id, { revision: rev, info: n?.info, status: n?.status, staleS, cond });
      }
      value[id] = cond;
      if (!changed && !sameNodeConditions(prevValue[id] ?? null, cond)) changed = true;
    }
    if (!changed) return prevValue;
    cache.current = { sig: idsKey, value };
    return value;
  };
  return useSyncExternalStore(subscribe, get, get);
}
