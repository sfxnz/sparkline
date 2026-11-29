// Scenario board ordering, tile merging, category grouping and verdict tallies.
import { scorePct } from './stats';
import { isOutcome, POINTS, type BoardGroup, type Live, type Outcome, type ScenarioRecord, type Tile } from './types';

/** "TC-07" -> 7, for ordering scenarios the way upstream numbers them. */
export const scenarioNumber = (id: string): number => Number(/\d+/.exec(id)?.[0] ?? Number.MAX_SAFE_INTEGER);

export const byScenario = (a: { id: string }, b: { id: string }) => scenarioNumber(a.id) - scenarioNumber(b.id) || a.id.localeCompare(b.id);

const fromRecord = (r: ScenarioRecord): Tile => ({ id: r.id, cat: r.category, title: r.title, difficulty: r.difficulty, status: r.outcome, points: r.points, s: r.durationS, history: r.history });

/**
 * The records of the trial running now. Every trial replaces a scenario's record, so while trial 3 runs one not yet
 * re-run still holds trial 2's (its history is a trial short): that one is not this trial's verdict.
 */
export function trialRecords(live: Live | null, records: readonly ScenarioRecord[]): readonly ScenarioRecord[] {
  if (!live || live.trials <= 1) return records;
  return records.filter((r) => r.history.length >= live.trial);
}

/**
 * Every scenario of the run in run order: the live board with finished scenarios taken from their records (which
 * survive a cancel), or, without a snapshot, the records alone. Once the run has ended nothing is "running".
 */
export function boardTiles(live: Live | null, records: readonly ScenarioRecord[], active: boolean): Tile[] {
  if (!live?.board.length) return [...records].sort(byScenario).map(fromRecord);
  const byId = new Map(records.map((r) => [r.id, r]));
  return live.board.map((t) => {
    const r = byId.get(t.id);
    if (r) return { ...fromRecord(r), cat: t.cat || r.category, title: t.title || r.title };
    return !active && t.status === 'running' ? { ...t, status: 'pending' } : t;
  });
}

/** Tiles grouped by category, A to P, each with its score so far. */
export function boardGroups(tiles: readonly Tile[], catLabels: Record<string, string>): BoardGroup[] {
  const by = new Map<string, Tile[]>();
  for (const t of tiles) {
    const g = by.get(t.cat);
    if (g) g.push(t);
    else by.set(t.cat, [t]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cat, ts]) => {
      let done = 0;
      let graded = 0;
      let earned = 0;
      for (const t of ts) {
        if (!isOutcome(t.status)) continue;
        done++;
        if (t.status === 'excluded') continue;
        graded++;
        earned += t.points ?? POINTS[t.status];
      }
      return { cat, label: catLabels[cat] ?? '', tiles: ts, done, graded, earned, percent: scorePct(earned, graded * 2) };
    });
}

/** Category labels from whatever the run has: the snapshot's map, else each record's own label. */
export function categoryLabels(live: Live | null, records: readonly ScenarioRecord[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of records) if (r.category && r.categoryLabel) out[r.category] = r.categoryLabel;
  return { ...out, ...live?.catLabels };
}

/** Outcome counts and points over finished tiles (for a run that stopped early, where no snapshot counts them). */
export function tally(tiles: readonly Tile[]): { counts: Record<Outcome, number>; done: number; points: number; maxPoints: number } {
  const counts: Record<Outcome, number> = { pass: 0, partial: 0, fail: 0, excluded: 0 };
  let points = 0;
  for (const t of tiles) {
    if (!isOutcome(t.status)) continue;
    counts[t.status]++;
    if (t.status !== 'excluded') points += t.points ?? POINTS[t.status];
  }
  const done = counts.pass + counts.partial + counts.fail + counts.excluded;
  return { counts, done, points, maxPoints: (done - counts.excluded) * 2 };
}
