// Benchmark runs from the stream ('bench' messages) and REST, merged by id. Bounded: the newest MAX_RUNS are kept
// (queued/running runs are never evicted). Kept small: this module is in the main bundle because the session
// dispatches stream messages into it; everything else bench-related lives in the lazy benchmarks chunk.
import { create } from 'zustand';
import type { BenchRun, RunStatus } from '../lib/types';

export const MAX_RUNS = 200;

const RANK: Record<RunStatus, number> = { queued: 0, running: 1, succeeded: 2, failed: 2, cancelled: 2 };

const hasNodeStates = (r: BenchRun): boolean => !!r.node_states && Object.keys(r.node_states).length > 0;

/** Per-run -> per-node -> per-scenario -> 1-based trial number -> raw `te:<id>` payload snapshot. */
export type TrialSnapshotsMap = Record<string, Record<string, Record<string, Record<number, unknown>>>>;

function isRecordObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Capture observed `te:<id>` snapshots per trial before later trials overwrite `detail["te:<id>"]`. */
function captureRunTrials(
  prev: TrialSnapshotsMap,
  run: BenchRun,
): TrialSnapshotsMap {
  if (!run.node_states) return prev;
  let nextAll = prev;
  for (const [nodeId, st] of Object.entries(run.node_states)) {
    const detail = st.detail;
    if (!detail) continue;
    const liveTrial = isRecordObj(st.live) && typeof st.live.trial === 'number' && Number.isFinite(st.live.trial) && st.live.trial >= 1
      ? Math.floor(st.live.trial)
      : 1;
    for (const [key, val] of Object.entries(detail)) {
      if (!key.startsWith('te:') || !isRecordObj(val)) continue;
      const scenId = typeof val.id === 'string' && val.id ? val.id : key.slice(3);
      if (!scenId) continue;
      const histLen = Array.isArray(val.history) ? val.history.length : 0;
      const trial = histLen >= 1 ? histLen : liveTrial;
      const existing = nextAll[run.id]?.[nodeId]?.[scenId]?.[trial];
      if (existing === val) continue;
      if (nextAll === prev) nextAll = { ...prev };
      const byNode = nextAll[run.id] ? { ...nextAll[run.id] } : {};
      const byScen = byNode[nodeId] ? { ...byNode[nodeId] } : {};
      const byTrial = byScen[scenId] ? { ...byScen[scenId] } : {};
      byTrial[trial] = val;
      byScen[scenId] = byTrial;
      byNode[nodeId] = byScen;
      nextAll[run.id] = byNode;
    }
  }
  return nextAll;
}

function pruneTrialSnapshots(snapshots: TrialSnapshotsMap, runs: Record<string, BenchRun>): TrialSnapshotsMap {
  const keys = Object.keys(snapshots);
  if (!keys.some((k) => !(k in runs))) return snapshots;
  return Object.fromEntries(Object.entries(snapshots).filter(([k]) => k in runs));
}

/**
 * Merge an incoming copy of a run over the one held. A copy that is behind (a REST list fetched before the stream
 * reported the run finished or advanced progress) never moves a run backwards, and a list copy (no node_states)
 * keeps the known ones.
 */
export function mergeRun(prev: BenchRun | undefined, next: BenchRun): BenchRun {
  if (!prev) return next;
  if (RANK[next.status] < RANK[prev.status]) return prev;
  // Equal-rank stale REST copy while running: do not move progress/phase/logs backwards.
  const sameRunning = prev.status === 'running' && next.status === 'running';
  const staleProgress = sameRunning && (next.progress < prev.progress || (next.progress === prev.progress && !hasNodeStates(next) && hasNodeStates(prev) && next.log_tail.length < prev.log_tail.length));
  // Equal-rank terminal copy: keep existing terminal status unless incoming brings finished_ts that prev lacked.
  const terminalStatus = RANK[prev.status] === 2 && RANK[next.status] === 2 && prev.status !== next.status && prev.finished_ts != null ? prev.status : next.status;
  const states = hasNodeStates(next) ? next.node_states : prev.node_states;
  // Lists and live updates leave out the recorded telemetry ("telemetry.*" series): keep what a full copy brought.
  const keys = Object.keys(next.series);
  const series = keys.some((k) => k.startsWith('telemetry.'))
    ? next.series
    : { ...Object.fromEntries(Object.entries(prev.series).filter(([k]) => k.startsWith('telemetry.'))), ...next.series };
  return {
    ...next,
    status: terminalStatus,
    progress: staleProgress ? prev.progress : next.progress,
    phase: staleProgress ? prev.phase : next.phase,
    log_tail: staleProgress && prev.log_tail.length >= next.log_tail.length ? prev.log_tail : next.log_tail,
    node_states: states,
    series,
  };
}

export function boundRuns(runs: Record<string, BenchRun>, max = MAX_RUNS): Record<string, BenchRun> {
  const all = Object.values(runs);
  if (all.length <= max) return runs;
  const done = all.filter((r) => RANK[r.status] === 2).sort((a, b) => a.created_ts - b.created_ts);
  const drop = new Set(done.slice(0, all.length - max).map((r) => r.id));
  return Object.fromEntries(all.filter((r) => !drop.has(r.id)).map((r) => [r.id, r]));
}

interface BenchStore {
  runs: Record<string, BenchRun>;
  trialSnapshots: TrialSnapshotsMap;
  upsert: (run: BenchRun) => void;
  upsertMany: (runs: readonly BenchRun[]) => void;
  remove: (id: string) => void;
}

// A detail page can be open for an id older than the history window. Forward updates
// dropped by the cap to that page, without keeping a second history in the store.
type DetailListener = { id: string; update: (run: BenchRun | undefined) => void };
const details = new Set<DetailListener>();

export function onRunEvicted(id: string, update: DetailListener['update']): () => void {
  const listener = { id, update };
  details.add(listener);
  return () => { details.delete(listener); };
}

export const useBench = create<BenchStore>()((set, get) => {
  function publish(runs: Record<string, BenchRun>, captured: TrialSnapshotsMap, checkLimit: boolean) {
    const bounded = checkLimit && Object.keys(runs).length > MAX_RUNS ? boundRuns(runs) : runs;
    set({ runs: bounded, trialSnapshots: pruneTrialSnapshots(captured, bounded) });
    if (bounded !== runs) {
      for (const { id, update } of details) {
        if (runs[id] && !bounded[id]) update(runs[id]);
      }
    }
  }

  return {
    runs: {},
    trialSnapshots: {},
    upsert: (run) => {
      const s = get();
      const merged = mergeRun(s.runs[run.id], run);
      const next = { ...s.runs, [run.id]: merged };
      publish(next, captureRunTrials(s.trialSnapshots, merged), !(run.id in s.runs));
    },
    upsertMany: (list) => {
      const s = get();
      const runs = { ...s.runs };
      let captured = s.trialSnapshots;
      for (const r of list) {
        const merged = mergeRun(runs[r.id], r);
        runs[r.id] = merged;
        captured = captureRunTrials(captured, merged);
      }
      publish(runs, captured, true);
    },
    remove: (id) => {
      const s = get();
      if (id in s.runs || id in s.trialSnapshots) {
        const runs = Object.fromEntries(Object.entries(s.runs).filter(([k]) => k !== id));
        publish(runs, s.trialSnapshots, false);
      }
      // Explicit deletion is authoritative even for an already evicted run.
      for (const listener of details) if (listener.id === id) listener.update(undefined);
    },
  };
});
