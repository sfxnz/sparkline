// Recipe serves from the stream ('serve' messages) and REST, merged by id. Bounded to MAX_SERVES (active serves are
// never evicted). In the main bundle because the session dispatches stream messages into it; everything else about
// recipes lives in the lazy recipes chunk.
import { create } from 'zustand';
import type { Serve, ServeStatus } from '../lib/types';

export const MAX_SERVES = 200;

const RANK: Record<ServeStatus, number> = { starting: 0, serving: 1, stopping: 2, stopped: 3, failed: 3 };

function mergeServe(prev: Serve | undefined, next: Serve): Serve {
  if (!prev) return next;
  if (RANK[next.status] < RANK[prev.status]) return prev;
  if (RANK[next.status] === RANK[prev.status]) {
    // Do not let a stale REST copy drop finished_ts or node detail already received from the stream.
    if (prev.finished_ts != null && next.finished_ts == null) return prev;
    if (Object.keys(prev.nodes).length > 0 && Object.keys(next.nodes).length === 0) {
      return { ...next, nodes: prev.nodes };
    }
  }
  return next;
}

export function boundServes(serves: Record<string, Serve>, max = MAX_SERVES): Record<string, Serve> {
  const all = Object.values(serves);
  if (all.length <= max) return serves;
  const done = all.filter((r) => RANK[r.status] === 3).sort((a, b) => a.created_ts - b.created_ts);
  const drop = new Set(done.slice(0, all.length - max).map((r) => r.id));
  return Object.fromEntries(all.filter((r) => !drop.has(r.id)).map((r) => [r.id, r]));
}

interface ServeStore {
  serves: Record<string, Serve>;
  /** On reconnect pass the snapshot taken before requesting the full list, to reconcile missing active ids. */
  upsert: (serves: readonly Serve[], beforeRefresh?: Readonly<Record<string, Serve>>) => void;
}

export const useServes = create<ServeStore>()((set) => ({
  serves: {},
  upsert: (list, beforeRefresh) => {
    set((s) => {
      let serves: Record<string, Serve>;
      if (beforeRefresh) {
        // The console lists every active serve but only recent terminal ones. A missing old active
        // id has ended. Preserve newer stream changes that arrived while this list was in flight.
        const listed = new Set(list.map((r) => r.id));
        serves = Object.fromEntries(Object.entries(s.serves).filter(([id, current]) =>
          RANK[current.status] === 3 || beforeRefresh[id] !== current || listed.has(id)));
      } else {
        serves = { ...s.serves };
      }
      for (const next of list) serves[next.id] = mergeServe(serves[next.id], next);
      return { serves: Object.keys(serves).length <= MAX_SERVES ? serves : boundServes(serves) };
    });
  },
}));
