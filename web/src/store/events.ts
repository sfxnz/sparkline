import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { Event } from '../lib/types';

export const MAX_EVENTS = 500;

/** Back-fill of the timeline from /api/v1/events (the stream only carries events raised from now on). */
export type EventsLoad = { status: 'idle' | 'loading' | 'ready' } | { status: 'error'; error: unknown };

interface EventWindows {
  /** Newest first, at most MAX_EVENTS. */
  events: Event[];
  /** Only still-firing warning/critical alerts older than the timeline. */
  olderOpen: Event[];
}

interface EventsStore extends EventWindows {
  load: EventsLoad;
  /** Insert or replace an event (pass `merge: true` to keep monotonic acked/resolved flags). */
  upsert: (e: Event, opts?: { merge?: boolean }) => void;
  /** Receive an event from the live stream: merges monotonically with any held copy so stale frames never regress acked/resolved. */
  receive: (e: Event) => void;
  replace: (events: Event[]) => void;
  beginBackfill: () => void;
  finishBackfill: (fetched?: Event[]) => void;
}

const sortNewest = (a: Event, b: Event) => b.ts - a.ts || b.id - a.id;

/** Two copies of one event: `incoming` updates fields over `existing`, while `acked` and `resolved_ts` move forward monotonically. */
export function mergeEvent(existing: Event, incoming: Event): Event {
  const resolved_ts =
    existing.resolved_ts != null && incoming.resolved_ts != null
      ? Math.max(existing.resolved_ts, incoming.resolved_ts)
      : (incoming.resolved_ts ?? existing.resolved_ts);
  return { ...existing, ...incoming, acked: existing.acked || incoming.acked, resolved_ts };
}

/** Union by id (newest first): /api/v1/events can arrive after the stream already delivered some events. */
export function mergeEvents(current: readonly Event[], fetched: readonly Event[]): Event[] {
  const byId = new Map<number, Event>();
  for (const f of fetched) byId.set(f.id, f);
  for (const e of current) {
    const f = byId.get(e.id);
    byId.set(e.id, f ? mergeEvent(e, f) : e);
  }
  return [...byId.values()].sort(sortNewest);
}

/** O(N) insertion into a newest-first list, replacing any existing entry with the same id. */
function insertSorted(list: readonly Event[], incoming: Event, merge: boolean): Event[] {
  let item = incoming;
  const out: Event[] = [];
  for (const x of list) {
    if (x.id === incoming.id) {
      item = merge ? mergeEvent(x, incoming) : incoming;
      continue;
    }
    out.push(x);
  }
  let idx = 0;
  while (idx < out.length) {
    const cur = out[idx];
    if (!cur || sortNewest(cur, item) > 0) break;
    idx++;
  }
  out.splice(idx, 0, item);
  return out;
}

/** Warning and critical alerts that are still firing (not resolved). */
export const openAlerts = (events: readonly Event[]) => events.filter((e) => e.kind === 'alert' && e.resolved_ts == null && e.severity !== 'info');

function windows(sorted: Event[]): EventWindows {
  if (sorted.length <= MAX_EVENTS) return { events: sorted, olderOpen: [] };
  return { events: sorted.slice(0, MAX_EVENTS), olderOpen: openAlerts(sorted.slice(MAX_EVENTS)) };
}

export function eventsWithOpen({ events, olderOpen }: EventWindows): Event[] {
  return olderOpen.length ? events.concat(olderOpen) : events;
}

export const useEvents = create<EventsStore>()((set) => {
  // Track only IDs and only while the current GET is in flight. A streamed resolution
  // can remove an older row from both windows before the snapshot arrives.
  let changed: Set<number> | null = null;
  const write = (e: Event, merge: boolean) => {
    if (merge || e.resolved_ts != null) changed?.add(e.id);
    set((s) => windows(insertSorted(eventsWithOpen(s), e, merge)));
  };
  return {
    events: [],
    olderOpen: [],
    load: { status: 'idle' },
    upsert: (e, opts) => { write(e, opts?.merge === true); },
    receive: (e) => { write(e, true); },
    replace: (events) => { set(windows([...events].sort(sortNewest))); },
    beginBackfill: () => { changed = new Set(); },
    finishBackfill: (fetched) => {
      const streamed = changed;
      changed = null;
      if (!fetched || !streamed) return;
      set((s) => {
        // The snapshot includes every open alert, so an old alert missing from it
        // cleared while offline. Keep changes received since this request began.
        const current = eventsWithOpen(s);
        const present = new Set(current.map((e) => e.id));
        const snapshot = fetched.filter((e) => !streamed.has(e.id) || present.has(e.id));
        const ids = new Set(snapshot.map((e) => e.id));
        const live = current.filter((e) => streamed.has(e.id) || ids.has(e.id));
        return { ...windows(mergeEvents(live, snapshot)), load: { status: 'ready' } };
      });
    },
  };
});

export function useOpenAlerts(): Event[] {
  return useEvents(useShallow((s) => openAlerts(s.events).concat(s.olderOpen)));
}

export const openAlertCount = (events: readonly Event[]) => {
  let count = 0;
  for (const e of events) {
    if (e.kind === 'alert' && e.resolved_ts == null && e.severity !== 'info') count++;
  }
  return count;
};

/** Highest severity among the open warning/critical alerts on one node, or null when none is open. */
export function openAlertLevel(events: readonly Event[], nodeId: string): 'warning' | 'critical' | null {
  let level: 'warning' | null = null;
  for (const e of events) {
    if (e.kind !== 'alert' || e.resolved_ts != null || e.node_id !== nodeId) continue;
    if (e.severity === 'critical') return 'critical';
    if (e.severity === 'warning') level = 'warning';
  }
  return level;
}
