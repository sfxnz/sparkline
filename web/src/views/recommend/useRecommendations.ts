// Data for the Recommendations page: the console's answer, refreshed every 15 s (paused while hidden or
// disconnected), and one click's journey (the request, then a cancellable 1 s poll until the node's state changes
// or its helper reports a failure).
import { useCallback, useEffect, useRef, useState } from 'react';
import { problemOf, recommendApi } from '../../lib/api';
import { dataOf } from '../../lib/loadable';
import type { NodeRecState, Problem, Recommendation, RecommendationsView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { settled, type Verb } from './model';

const POLL_MS = 15_000;
const SETTLE_POLL_MS = 1_000;
const SETTLE_TRIES = 30;

/** What a click is doing on one row, or why it did not work. */
export type RowStatus = { pending: Verb } | { problem: Problem };

export type RecommendationsLoad =
  | { state: 'loading' }
  | { state: 'error'; problem: Problem }
  | { state: 'ready'; data: RecommendationsView; refreshProblem: Problem | null };

export const rowKey = (node: string, id: string) => `${node}\n${id}`;

interface SettleHandle {
  cancel: () => void;
}

export function useRecommendations() {
  const { load: query, reload: queryReload } = useQuery(
    'recommendations',
    () => recommendApi.view(),
    { pollMs: POLL_MS },
  );
  const baseData = dataOf(query);
  const baseDataRef = useRef(baseData);
  useEffect(() => {
    baseDataRef.current = baseData;
  }, [baseData]);
  const [settledData, setSettledData] = useState<{ forBase: RecommendationsView | null; data: RecommendationsView } | null>(null);
  const [rows, setRows] = useState<Record<string, RowStatus | null>>({});

  const mountedRef = useRef(true);
  const settlesRef = useRef<Map<string, SettleHandle>>(new Map());
  const settleGenRef = useRef(0);

  // Cancel every active settle sleep & ignore late settle responses on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const active = settlesRef.current;
    const genRef = settleGenRef;
    return () => {
      mountedRef.current = false;
      genRef.current++;
      for (const handle of active.values()) handle.cancel();
      active.clear();
    };
  }, []);

  const reload = useCallback(() => {
    setSettledData(null);
    queryReload();
  }, [queryReload]);

  const dismissRowError = useCallback((node: string, id: string) => {
    const key = rowKey(node, id);
    setRows((prev) => {
      const cur = prev[key];
      if (!cur || 'pending' in cur) return prev;
      return { ...prev, [key]: null };
    });
  }, []);

  /** `before` is the row as the reader saw it when they confirmed. */
  const change = useCallback(
    async (rec: Recommendation, node: string, before: NodeRecState, verb: Verb) => {
      const key = rowKey(node, rec.id);
      // Prevent parallel settle loops on rapid clicks for the same row.
      if (settlesRef.current.has(key)) return;

      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let wakeSleep: (() => void) | null = null;
      const myGen = settleGenRef.current;

      const handle: SettleHandle = {
        cancel: () => {
          cancelled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          wakeSleep?.();
          wakeSleep = null;
        },
      };
      settlesRef.current.set(key, handle);

      const isActive = () => mountedRef.current && !cancelled && myGen === settleGenRef.current;
      const set = (status: RowStatus | null) => {
        if (mountedRef.current) setRows((r) => ({ ...r, [key]: status }));
      };

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          wakeSleep = resolve;
          timer = setTimeout(() => {
            timer = null;
            wakeSleep = null;
            resolve();
          }, ms);
        });

      set({ pending: verb });
      try {
        try {
          await recommendApi.change(rec.id, verb, node);
        } catch (e) {
          if (isActive()) set({ problem: problemOf(e, `${verb} ${rec.title} on ${node}`) });
          return;
        }

        for (let i = 0; i < SETTLE_TRIES; i++) {
          await sleep(SETTLE_POLL_MS);
          if (!isActive()) return;
          let view: RecommendationsView | null = null;
          try {
            view = await recommendApi.view();
          } catch {
            // Keep waiting during transient poll error.
          }
          if (!isActive()) return;
          if (view) {
            setSettledData({ forBase: baseDataRef.current, data: view });
            if (settled(before, view.nodes[node]?.items.find((item) => item.id === rec.id))) {
              set(null);
              return;
            }
          }
        }

        if (isActive()) {
          set({
            problem: {
              message: `${node} has not reported a change after ${SETTLE_TRIES} seconds`,
              cause: 'The node accepted the request, and the setting still reads as it did before.',
              fix: `Check \`journalctl -u sparkline-tune\` on ${node}`,
            },
          });
        }
      } finally {
        if (settlesRef.current.get(key) === handle) {
          settlesRef.current.delete(key);
        }
      }
    },
    [],
  );

  const currentData = settledData && settledData.forBase === baseData ? settledData.data : baseData;

  const load: RecommendationsLoad = currentData
    ? {
        state: 'ready',
        data: currentData,
        refreshProblem: query.state === 'refresh-failed' ? problemOf(query.error, 'refresh the recommendations') : null,
      }
    : query.state === 'error'
      ? { state: 'error', problem: problemOf(query.error, 'load the recommendations') }
      : { state: 'loading' };

  return { load, reload, rows, change, dismissRowError };
}
