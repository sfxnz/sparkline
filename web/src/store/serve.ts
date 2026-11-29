// Recipe serves from the stream ('serve' messages) and REST, merged by id. In the main bundle because the session
// dispatches stream messages into it; everything else about recipes lives in the lazy recipes chunk.
import { create } from 'zustand';
import type { Serve, ServeStatus } from '../lib/types';

const RANK: Record<ServeStatus, number> = { starting: 0, serving: 1, stopping: 2, stopped: 3, failed: 3 };

interface ServeStore {
  serves: Record<string, Serve>;
  /** A copy that is behind (a REST list fetched before the stream reported a change) never moves a serve backwards. */
  upsert: (serves: readonly Serve[]) => void;
}

export const useServes = create<ServeStore>()((set) => ({
  serves: {},
  upsert: (list) => {
    set((s) => {
      const serves = { ...s.serves };
      for (const next of list) {
        const prev = serves[next.id];
        if (!prev || RANK[next.status] >= RANK[prev.status]) serves[next.id] = next;
      }
      return { serves };
    });
  },
}));
