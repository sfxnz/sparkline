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

export const useBench = create<BenchStore>()((set) => ({
  runs: {},
  trialSnapshots: {},
  upsert: (run) => {
    set((s) => {
      const existed = run.id in s.runs;
      const merged = mergeRun(s.runs[run.id], run);
      const next = { ...s.runs, [run.id]: merged };
      // Skip Object.values() allocation on updates to existing runs or while under cap.
      const bounded = existed || Object.keys(next).length <= MAX_RUNS ? next : boundRuns(next);
      const captured = captureRunTrials(s.trialSnapshots, merged);
      const trialSnapshots = pruneTrialSnapshots(captured, bounded);
      return trialSnapshots === s.trialSnapshots
        ? { runs: bounded }
        : { runs: bounded, trialSnapshots };
    });
  },
  upsertMany: (list) => {
    set((s) => {
      const runs = { ...s.runs };
      let captured = s.trialSnapshots;
      for (const r of list) {
        const merged = mergeRun(runs[r.id], r);
        runs[r.id] = merged;
        captured = captureRunTrials(captured, merged);
      }
      const bounded = Object.keys(runs).length <= MAX_RUNS ? runs : boundRuns(runs);
      const trialSnapshots = pruneTrialSnapshots(captured, bounded);
      return trialSnapshots === s.trialSnapshots
        ? { runs: bounded }
        : { runs: bounded, trialSnapshots };
    });
  },
  remove: (id) => {
    set((s) => {
      if (!(id in s.runs) && !(id in s.trialSnapshots)) return s;
      const runs = Object.fromEntries(Object.entries(s.runs).filter(([k]) => k !== id));
      const trialSnapshots = pruneTrialSnapshots(s.trialSnapshots, runs);
      return { runs, trialSnapshots };
    });
  },
}));
