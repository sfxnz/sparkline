import { useCallback, useEffect, useRef, useState } from 'react';
import { api, problemOf } from '../../lib/api';
import type { Event, Problem } from '../../lib/types';
import { eventsWithOpen, mergeEvent, useEvents } from '../../store/events';

const current = (id: number) => eventsWithOpen(useEvents.getState()).find((e) => e.id === id);

/**
 * Acknowledge with optimistic UI: the store flips to acked immediately; on failure it rolls back to the prior
 * `acked` value and keeps the error scoped per event row so acking another row does not wipe it.
 */
export function useAck() {
  const [failed, setFailed] = useState<Readonly<Record<number, Problem>>>({});
  const inFlight = useRef<Set<number>>(new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const dismiss = useCallback((id: number) => {
    setFailed((prev) => {
      if (!(id in prev)) return prev;
      const next: Record<number, Problem> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (Number(k) !== id) next[Number(k)] = v;
      }
      return next;
    });
  }, []);

  const ack = useCallback(async (e: Event) => {
    if (inFlight.current.has(e.id)) return;
    const before = current(e.id);
    if (!before) return;
    inFlight.current.add(e.id);
    dismiss(e.id);
    const prevAcked = before.acked;
    useEvents.getState().upsert({ ...before, acked: true });
    try {
      const updated = await api.ack(e.id);
      const now = current(e.id);
      // A recovery can remove an older alert entirely while the ack is in flight.
      if (now) useEvents.getState().upsert(mergeEvent(now, updated));
    } catch (err) {
      const now = current(e.id);
      if (now) useEvents.getState().upsert({ ...now, acked: prevAcked });
      if (mounted.current) {
        const problem = problemOf(err, 'acknowledge this alert');
        setFailed((prev) => ({ ...prev, [e.id]: problem }));
      }
    } finally {
      inFlight.current.delete(e.id);
    }
  }, [dismiss]);

  return { ack, failed, dismiss };
}
