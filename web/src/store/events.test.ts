import type { Event } from '../lib/types';
import { eventsWithOpen, MAX_EVENTS, mergeEvent, mergeEvents, openAlertCount, openAlertLevel, useEvents } from './events';

const ev = (id: number, patch: Partial<Event> = {}): Event => ({
  id, ts: id, node_id: 'spark1', severity: 'warning', kind: 'alert', rule_id: null, title: `e${id}`, detail: '', metric: null, value: null, resolved_ts: null, acked: false, ...patch,
});

const recent = () => Array.from({ length: MAX_EVENTS }, (_, i) => ev(1000 + i, { kind: 'bench', severity: 'info' }));

describe('events store', () => {
  beforeEach(() => { useEvents.getState().replace([]); });

  it('keeps at most MAX_EVENTS, newest first, and upserts by id', () => {
    for (let i = 1; i <= MAX_EVENTS + 50; i++) useEvents.getState().upsert(ev(i));
    const { events } = useEvents.getState();
    expect(events).toHaveLength(MAX_EVENTS);
    expect(events[0]?.id).toBe(MAX_EVENTS + 50);
    useEvents.getState().upsert(ev(MAX_EVENTS + 50, { resolved_ts: 9999 }));
    expect(useEvents.getState().events).toHaveLength(MAX_EVENTS);
    expect(useEvents.getState().events[0]?.resolved_ts).toBe(9999);
  });

  it('counts open warning/critical alerts only', () => {
    expect(openAlertCount([ev(1), ev(2, { resolved_ts: 5 }), ev(3, { severity: 'info' }), ev(4, { kind: 'node' }), ev(5, { severity: 'critical' })])).toBe(2);
  });

  it('retains firing alerts independently of the timeline and drops them on recovery', () => {
    const { receive } = useEvents.getState();
    const queue = ev(1, { severity: 'critical', metric: 'llm.8000.waiting' });
    receive(queue);
    receive(ev(2, { severity: 'info' }));
    receive(ev(3, { resolved_ts: 5 }));
    for (const row of recent()) receive(row);
    const state = useEvents.getState();
    expect(state.events).toHaveLength(MAX_EVENTS);
    expect(state.events.at(-1)?.id).toBe(1000);
    expect(state.olderOpen).toEqual([queue]);
    expect(openAlertCount(eventsWithOpen(state))).toBe(1);
    expect(openAlertLevel(eventsWithOpen(state), 'spark1')).toBe('critical');
    receive({ ...queue, acked: true });
    receive(queue);
    expect(useEvents.getState().olderOpen).toEqual([{ ...queue, acked: true }]);
    receive({ ...queue, resolved_ts: 1500 });
    expect(useEvents.getState().olderOpen).toEqual([]);
    expect(useEvents.getState().events).toEqual(state.events);
    expect(openAlertCount(eventsWithOpen(useEvents.getState()))).toBe(0);
  });

  it('recovers alerts that cleared offline while keeping newer stream updates during a snapshot', () => {
    const { beginBackfill, finishBackfill, replace, receive } = useEvents.getState();
    replace([...recent(), ev(1), ev(2), ev(3)]);
    beginBackfill();
    receive(ev(2, { resolved_ts: 1600 }));
    receive(ev(3, { acked: true }));
    receive(ev(4, { resolved_ts: 1600 })); // resolved before the snapshot first shows it
    receive(ev(5)); // newer stream frame with an older agent clock
    receive(ev(1601));
    finishBackfill([...recent(), ev(2), ev(3), ev(4)]);
    const { events, olderOpen } = useEvents.getState();
    expect(olderOpen).toEqual([ev(5), ev(3, { acked: true })]);
    expect(events).toHaveLength(MAX_EVENTS);
    expect(events[0]).toEqual(ev(1601));
    expect(openAlertCount(eventsWithOpen(useEvents.getState()))).toBe(3);
  });

  it('keeps a resolved recent alert closed if REST and stream arrive in either order', () => {
    const { beginBackfill, finishBackfill, receive } = useEvents.getState();
    beginBackfill();
    receive(ev(8));
    receive(ev(9, { resolved_ts: 20 }));
    finishBackfill([ev(8, { resolved_ts: 15 }), ev(9)]);
    expect(useEvents.getState().events).toEqual([ev(9, { resolved_ts: 20 }), ev(8, { resolved_ts: 15 })]);
  });

  it('openAlertLevel is the worst open alert on that node only', () => {
    expect(openAlertLevel([], 'spark1')).toBeNull();
    expect(openAlertLevel([ev(1, { severity: 'info' }), ev(2, { resolved_ts: 5, severity: 'critical' })], 'spark1')).toBeNull();
    expect(openAlertLevel([ev(1), ev(2, { node_id: 'spark2', severity: 'critical' })], 'spark1')).toBe('warning');
    expect(openAlertLevel([ev(1), ev(2, { severity: 'critical' })], 'spark1')).toBe('critical');
    expect(openAlertLevel([ev(1, { kind: 'recovered', severity: 'critical' })], 'spark1')).toBeNull();
  });
});

describe('mergeEvents', () => {
  it('unions by id, newest first, and never moves acked/resolved backwards', () => {
    const streamed = [ev(3, { acked: true }), ev(2)];
    const fetched = [ev(2, { resolved_ts: 1_010 }), ev(3), ev(1)];
    const out = mergeEvents(streamed, fetched);
    expect(out.map((e) => e.id)).toEqual([3, 2, 1]);
    expect(out[0]?.acked).toBe(true);
    expect(out[1]?.resolved_ts).toBe(1_010);
  });
  it('mergeEvent keeps the newer copy fields but monotonic flags', () => {
    expect(mergeEvent(ev(1, { acked: true, resolved_ts: 5 }), ev(1, { detail: 'new' }))).toMatchObject({ acked: true, resolved_ts: 5, detail: 'new' });
  });

  it('mergeEvents lets newer REST fetched metadata win over stale current metadata while preserving monotonic flags', () => {
    const current = [ev(10, { acked: true, detail: 'stale', title: 'Old title', severity: 'warning' })];
    const fetched = [ev(10, { acked: false, resolved_ts: 200, detail: 'updated', title: 'New title', severity: 'critical' })];
    const out = mergeEvents(current, fetched);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 10,
      acked: true,
      resolved_ts: 200,
      detail: 'updated',
      title: 'New title',
      severity: 'critical',
    });
  });
});
