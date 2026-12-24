import { FlaskConical } from 'lucide-react';
import { buildGuide, GUIDE_GROUPS, GUIDE_ITEMS, type GuideContext, type GuideItem } from './items';

const live = (id: string) => ({ node_id: id, status: 'online' as const, first_seen: 100 });
const refused = (id: string) => ({ node_id: id, status: 'offline' as const, first_seen: null });
const connecting = (id: string) => ({ node_id: id, status: 'connecting' as const, first_seen: null });
const empty = { notify_channels: 0, tested_channels: 0, success_id: null, baseline_id: null };
const verified = { notify_channels: 2, tested_channels: 1, success_id: 'r2', baseline_id: 'r1' };
const ctx = (p: Partial<GuideContext> = {}): GuideContext => ({ nodes: [live('spark1')], servers: [], facts: empty, seen: new Set(), ...p });
const row = (id: string, c: GuideContext) => {
  const found = buildGuide(c).rows.find((r) => r.item.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

/** Rows as another feature would add them: each is one object, as it would be written in GUIDE_ITEMS. */
const FAKE: readonly GuideItem[] = [
  { id: 'fake-row-a', group: 'try', title: 'Fake row A', blurb: 'Not a feature.', icon: FlaskConical, to: () => '/fake-a' },
  { id: 'fake-row-b', group: 'setup', title: 'Fake row B', blurb: 'Not a feature either.', icon: FlaskConical, to: () => '/fake-b' },
];
const EVERY_ROW = GUIDE_ITEMS.map((i) => i.id);

describe('the guide table', () => {
  it('has unique kebab-case ids and a real route for every row', () => {
    const ids = GUIDE_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of GUIDE_ITEMS) {
      expect(item.id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
      expect(item.to(ctx({ nodes: [refused('spark1')] }))).toMatch(/^\//);
      expect(GUIDE_GROUPS.map((g) => g.id)).toContain(item.group);
    }
  });

  it('draws every row once, in the groups’ order, and starts with connecting the nodes', () => {
    const g = buildGuide(ctx());
    expect(g.total).toBe(GUIDE_ITEMS.length);
    expect([...g.rows.map((r) => r.item.id)].sort()).toEqual([...EVERY_ROW].sort());
    const order = GUIDE_GROUPS.map((group) => group.id);
    expect(g.sections.map((s) => s.id)).toEqual(order.filter((id) => GUIDE_ITEMS.some((i) => i.group === id)));
    expect(g.rows[0]?.item.id).toBe('connect-nodes');
  });

  it('takes a new row as one object: it is drawn in its group after the rows above it, counted, and done once opened', () => {
    const items = [...GUIDE_ITEMS, ...FAKE];
    const g = buildGuide(ctx(), items);
    expect(g.total).toBe(GUIDE_ITEMS.length + FAKE.length);
    expect(g.sections.find((s) => s.id === 'try')?.rows.at(-1)).toMatchObject({ item: { id: 'fake-row-a' }, done: false, to: '/fake-a', blurb: 'Not a feature.', tag: null });
    expect(g.sections.find((s) => s.id === 'setup')?.rows.at(-1)?.item.id).toBe('fake-row-b');
    // With nothing to derive it from, a row is done once the person has opened it.
    const opened = buildGuide(ctx({ seen: new Set(['fake-row-a']) }), items);
    expect(opened.rows.find((r) => r.item.id === 'fake-row-a')?.done).toBe(true);
    expect(opened.done).toBe(g.done + 1);
    // The guide is not complete until the new rows are done too.
    expect(buildGuide(ctx({ facts: verified, seen: new Set(EVERY_ROW) }), items).next?.item.id).toBe('fake-row-b');
    expect(buildGuide(ctx({ facts: verified, seen: new Set([...EVERY_ROW, 'fake-row-a', 'fake-row-b']) }), items).next).toBeNull();
  });

  it('does not draw a group that has no rows', () => {
    const g = buildGuide(ctx(), GUIDE_ITEMS.filter((i) => i.group !== 'measure'));
    expect(g.sections.map((s) => s.label)).toEqual(['Set up', 'Try it']);
  });
});

describe('a row is done when the person has opened it or the cluster’s own state shows it', () => {
  it('holds for every row except those that ask for something to happen', () => {
    const nothingYet = ctx({ nodes: [refused('spark1')] });
    const opened = (id: string) => ctx({ nodes: [refused('spark1')], seen: new Set([id]) });
    for (const item of GUIDE_ITEMS) {
      expect(row(item.id, nothingYet).done, item.id).toBe(false);
      expect(row(item.id, opened(item.id)).done, item.id).toBe(!item.stateOnly);
    }
    // Shown by the cluster, never opened.
    const shown = ctx({ servers: [{ node: 'spark1', name: 'm' }], facts: verified });
    for (const id of ['connect-nodes', 'notifications', 'model-servers', 'benchmarks', 'baseline']) expect(row(id, shown).done, id).toBe(true);
    expect(row('prometheus', shown).done).toBe(false);
    expect(row('fit', shown).done).toBe(false);
    expect(row('recommendations', shown).done).toBe(false);
    expect(row('recipes', shown).done).toBe(false);
  });

  it('connect-nodes: done when every node has reported; until then it says who is missing and links to their fix', () => {
    // Done: the nodes are on the page the guide is on, so there is nothing to open.
    expect(row('connect-nodes', ctx())).toMatchObject({ done: true, tag: null, to: null, blurb: 'spark1 is live. More nodes go in `console.toml`.' });
    expect(row('connect-nodes', ctx({ nodes: [live('spark1'), live('spark2')] })).blurb).toBe('All 2 nodes are live.');
    expect(row('connect-nodes', ctx({ nodes: [connecting('spark1')] }))).toMatchObject({ done: false, blurb: 'Waiting for the first reading from spark1.', to: '/node/spark1' });
    expect(row('connect-nodes', ctx({ nodes: [live('spark1'), refused('spark2'), refused('spark3')] }))).toMatchObject({
      done: false, tag: '1 of 3', to: '/node/spark2', blurb: 'Waiting for spark2 and spark3. Their cards say what to do.',
    });
    expect(row('connect-nodes', ctx({ nodes: [refused('spark1')] }))).toMatchObject({ tag: null, blurb: 'Waiting for spark1. Its card says what to do.' });
    // Opening the row does not tick it: the node still has to answer.
    expect(row('connect-nodes', ctx({ nodes: [refused('spark1')], seen: new Set(['connect-nodes']) })).done).toBe(false);
  });

  it('notifications: only an accepted test counts, even if previously opened', () => {
    expect(row('notifications', ctx())).toMatchObject({ done: false, tag: null, to: '/alerts#notifications' });
    expect(row('notifications', ctx({ facts: null })).done).toBe(false);
    expect(row('notifications', ctx({ facts: verified }))).toMatchObject({ done: true, tag: '1 tested' });
    const untested = ctx({ facts: { ...empty, notify_channels: 2 }, seen: new Set(['notifications']) });
    expect(row('notifications', untested)).toMatchObject({ done: false, tag: 'Opened' });
    expect(row('notifications', untested).blurb).toContain('Send test');
  });

  it('model-servers: done when an agent found one, named from what it found, or once opened', () => {
    expect(row('model-servers', ctx())).toMatchObject({ done: false, tag: null, to: '/node/spark1#model-servers' });
    const found = row('model-servers', ctx({ nodes: [live('spark1'), live('spark2')], servers: [{ node: 'spark2', name: 'Qwen3-32B-AWQ' }] }));
    expect(found).toMatchObject({ done: true, tag: '1 found', to: '/node/spark2#model-servers', blurb: 'Qwen3-32B-AWQ on spark2. Requests and speed are on the node’s page.' });
    expect(row('model-servers', ctx({ seen: new Set(['model-servers']) })).done).toBe(true);
  });

  it('prometheus: nothing to derive, so done once opened', () => {
    expect(row('prometheus', ctx())).toMatchObject({ done: false, to: '/settings#prometheus' });
    expect(row('prometheus', ctx({ seen: new Set(['prometheus']) })).done).toBe(true);
  });

  it('separates a successful benchmark from its saved baseline and links directly to the result', () => {
    const opened = ctx({ seen: new Set(['benchmarks', 'baseline']) });
    expect(row('benchmarks', opened).done).toBe(false);
    expect(row('baseline', opened)).toMatchObject({ done: false, to: '/benchmarks' });
    const successful = ctx({ facts: { ...empty, success_id: 'r2' } });
    expect(row('benchmarks', successful).done).toBe(true);
    expect(row('baseline', successful)).toMatchObject({ done: false, to: '/benchmarks/runs/r2#benchmark-results' });
    expect(row('baseline', ctx({ facts: verified }))).toMatchObject({ done: true, to: '/benchmarks/runs/r1#benchmark-results' });
  });

  it('fit: nothing to derive, so done once opened', () => {
    expect(row('fit', ctx())).toMatchObject({ done: false, to: '/fit' });
    expect(row('fit', ctx({ seen: new Set(['fit']) })).done).toBe(true);
  });

  it('recommendations: nothing to derive, so done once opened', () => {
    expect(row('recommendations', ctx())).toMatchObject({ done: false, to: '/recommendations' });
    expect(row('recommendations', ctx({ seen: new Set(['recommendations']) })).done).toBe(true);
  });

  it('recipes: nothing to derive, so done once opened', () => {
    expect(row('recipes', ctx())).toMatchObject({ done: false, to: '/recipes' });
    expect(row('recipes', ctx({ seen: new Set(['recipes']) })).done).toBe(true);
  });

  it('counts what is done and names the next row, which moves on as rows are opened', () => {
    const g = buildGuide(ctx({ servers: [{ node: 'spark1', name: 'm' }] }));
    expect([g.done, g.next?.item.id]).toEqual([2, 'notifications']);
    const afterAlerts = buildGuide(ctx({ servers: [{ node: 'spark1', name: 'm' }], seen: new Set(['notifications']) }));
    expect([afterAlerts.done, afterAlerts.next?.item.id]).toEqual([2, 'prometheus']);
    const explored = buildGuide(ctx({ seen: new Set(EVERY_ROW) }));
    expect([explored.done, explored.next?.item.id]).toEqual([explored.total - 3, 'notifications']);
    const all = buildGuide(ctx({ facts: verified, seen: new Set(EVERY_ROW) }));
    expect([all.done, all.next]).toEqual([all.total, null]);
  });
});
