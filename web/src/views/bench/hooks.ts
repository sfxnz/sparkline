// Data for the benchmark screens: the catalog, the run list, a single run (stream first, REST to fill in and as a
// fallback while the stream is quiet), and the optimistic start of a run.
import { useCallback, useEffect, useState } from 'react';
import { ApiError, benchApi, problemOf } from '../../lib/api';
import type { BenchRun, BenchSpec, Problem } from '../../lib/types';
import { MAX_RUNS, useBench } from '../../store/bench';
import { serverNow } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { onSessionChange } from '../../store/session';
import { isActive, type GpuIndex } from './model';

export type Load<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; problem: Problem };

const isDisconnected = () => {
  const st = useConnection.getState().status;
  return st === 'offline' || st === 'unauthorized' || st === 'reconnecting';
};

const canPollNow = () => (typeof document === 'undefined' || !document.hidden) && !isDisconnected();

// ------------------------------------------------------------------------------------------------ catalog

const CATALOG_REFRESH_MS = 15_000; // availability follows nodes going offline and coming back
let catalogCache: BenchSpec[] | null = null;
let listLoaded = false;

onSessionChange(() => {
  catalogCache = null;
  listLoaded = false;
});

/** Benchmark catalog. Pass `poll: true` on the home/catalog view to keep node availability fresh. */
export function useCatalog(options?: { poll?: boolean }): { load: Load<BenchSpec[]>; reload: () => void } {
  const poll = options?.poll ?? false;
  const [load, setLoad] = useState<Load<BenchSpec[]>>(() => (catalogCache ? { state: 'ready', data: catalogCache } : { state: 'loading' }));
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const fetchOnce = () => {
      benchApi.catalog().then(
        (data) => {
          if (cancelled) return;
          catalogCache = data;
          setLoad({ state: 'ready', data });
        },
        (e: unknown) => {
          if (cancelled) return;
          // A failed background refresh keeps the catalog on screen; a first load or manual reload shows the problem.
          setLoad((prev) => (prev.state === 'ready' ? prev : { state: 'error', problem: problemOf(e, 'load the benchmark catalog') }));
        },
      );
    };

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const syncTimer = () => {
      stopTimer();
      if (poll && canPollNow()) {
        timer = setInterval(() => {
          if (canPollNow()) fetchOnce();
        }, CATALOG_REFRESH_MS);
      }
    };

    // Always run on manual reload or initial uncached load; skip doomed fetches if already offline with cache.
    if (nonce > 0 || !catalogCache || canPollNow()) {
      fetchOnce();
    }
    syncTimer();

    // Pause polling while disconnected or hidden; refresh once on reconnect/return without firing on live -> offline.
    let wasDisconnected = isDisconnected();
    const unsubConn = useConnection.subscribe(() => {
      const disconnected = isDisconnected();
      if (disconnected === wasDisconnected) return;
      wasDisconnected = disconnected;
      if (!disconnected) {
        if (typeof document === 'undefined' || !document.hidden) fetchOnce();
        syncTimer();
      } else {
        stopTimer();
      }
    });

    const onVis = () => {
      if (!poll) return;
      if (canPollNow()) {
        fetchOnce();
        syncTimer();
      } else {
        stopTimer();
      }
    };
    if (poll && typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);

    return () => {
      cancelled = true;
      stopTimer();
      unsubConn();
      if (poll && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [nonce, poll]);

  const reload = useCallback(() => {
    setLoad({ state: 'loading' });
    setNonce((n) => n + 1);
  }, []);

  return { load, reload };
}

// ------------------------------------------------------------------------------------------------ run list

/** Fill the bench store from GET /api/v1/bench/runs (again after every reconnect). */
export function useRunList(): { state: 'loading' | 'ready' | 'error'; problem: Problem | null; reload: () => void } {
  const [state, setState] = useState<{ state: 'loading' | 'ready' | 'error'; problem: Problem | null }>(() => ({
    state: listLoaded ? 'ready' : 'loading',
    problem: null,
  }));
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const fetchOnce = () => {
      benchApi.runs({ limit: MAX_RUNS }).then(
        (runs) => {
          if (cancelled) return;
          useBench.getState().upsertMany(runs);
          listLoaded = true;
          setState({ state: 'ready', problem: null });
        },
        (e: unknown) => {
          if (cancelled) return;
          setState((prev) =>
            !listLoaded || prev.state === 'loading'
              ? { state: 'error', problem: problemOf(e, 'load benchmark history') }
              : prev,
          );
        },
      );
    };

    // Fetch on manual reload, initial uncached mount, or while live. Never leave reload() stuck in 'loading'.
    if (nonce > 0 || !listLoaded || !isDisconnected()) {
      fetchOnce();
    }

    // Re-fetch when connection recovers to live; do NOT fire a doomed fetch on live -> disconnected.
    let wasLive = useConnection.getState().status === 'live';
    const unsubConn = useConnection.subscribe((s) => {
      const nowLive = s.status === 'live';
      if (nowLive === wasLive) return;
      wasLive = nowLive;
      if (nowLive) fetchOnce();
    });

    return () => {
      cancelled = true;
      unsubConn();
    };
  }, [nonce]);

  const reload = useCallback(() => {
    setState({ state: 'loading', problem: null });
    setNonce((n) => n + 1);
  }, []);

  return { ...state, reload };
}

// ------------------------------------------------------------------------------------------------ one run

const POLL_MS = 3_000;

/**
 * A run from the store, fetched in full on open (the list omits per-node states) and polled while it is active
 * and the stream has said nothing for a while (a dropped socket must not freeze the progress bar).
 */
export function useRun(id: string): { run: BenchRun | undefined; missing: Problem | null; gone: boolean; refetch: () => void } {
  const run = useBench((s) => s.runs[id]);
  const [errState, setErrState] = useState<{ id: string; missing: Problem | null; gone: boolean }>({ id, missing: null, gone: false });
  const [nonce, setNonce] = useState(0);

  const missing = errState.id === id ? errState.missing : null;
  const gone = errState.id === id ? errState.gone : false;
  const pending = id.startsWith(PENDING_PREFIX);
  // Stop polling immediately once the console reports 404 (gone).
  const active = !gone && (run ? isActive(run.status) : true);

  useEffect(() => {
    if (pending || gone) return;
    let cancelled = false;
    let lastSeen = Date.now();
    let lastRun = useBench.getState().runs[id];
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const fetchOnce = () => {
      benchApi.run(id).then(
        (r) => {
          if (cancelled) return;
          setErrState({ id, missing: null, gone: false });
          useBench.getState().upsert(r);
        },
        (e: unknown) => {
          if (cancelled) return;
          if (e instanceof ApiError && e.status === 404) {
            stopTimer();
            useBench.getState().remove(id);
            setErrState({
              id,
              gone: true,
              missing: {
                message: 'This benchmark run no longer exists',
                cause: 'It was deleted, or the link is from another console.',
                fix: 'Open the history to pick another run.',
              },
            });
          } else if (!useBench.getState().runs[id]) {
            setErrState({ id, gone: false, missing: problemOf(e, 'load this benchmark run') });
          }
        },
      );
    };

    fetchOnce();
    if (!active) return () => { cancelled = true; };

    const unsub = useBench.subscribe((s) => {
      if (s.runs[id] !== lastRun) {
        lastRun = s.runs[id];
        lastSeen = Date.now();
      }
    });

    timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const st = useConnection.getState().status;
      if (st === 'offline' || st === 'unauthorized') return;
      if (Date.now() - lastSeen >= POLL_MS) fetchOnce();
    }, POLL_MS);

    return () => {
      cancelled = true;
      stopTimer();
      unsub();
    };
  }, [id, pending, active, gone, nonce]);

  const refetch = useCallback(() => {
    setErrState({ id, missing: null, gone: false });
    setNonce((n) => n + 1);
  }, [id]);

  return { run, missing: run ? null : missing, gone: !run && (gone || pending), refetch };
}

// ------------------------------------------------------------------------------------------------ start a run

export const PENDING_PREFIX = 'pending-';
let pendingSeq = 0;

export const runPath = (id: string) => `/benchmarks/runs/${encodeURIComponent(id)}`;

/**
 * Optimistic start: a placeholder run appears at once (the caller navigates to it), the POST follows, and the
 * placeholder is swapped for the console's run, or turned into a failed run that says why.
 */
export function startRun(spec: BenchSpec, nodes: string[], params: Record<string, unknown>, gpuIndex: GpuIndex, onCreated: (pendingId: string, run: BenchRun) => void): string {
  const id = `${PENDING_PREFIX}${Date.now().toString(36)}${(pendingSeq++).toString(36)}`;
  const now = serverNow();
  const pinned = Object.keys(gpuIndex).length ? { gpu_index: { ...gpuIndex } } : {};
  const placeholder: BenchRun = {
    id,
    bench_id: spec.id,
    params,
    nodes,
    status: 'queued',
    created_ts: now,
    started_ts: null,
    finished_ts: null,
    progress: 0,
    phase: 'Starting…',
    results: [],
    series: {},
    metadata: {},
    error: null,
    log_tail: [],
    baseline_for: false,
    params_key: '',
    baseline_run_id: null,
    ...pinned,
  };
  useBench.getState().upsert(placeholder);
  benchApi.create({ bench_id: spec.id, nodes, params, confirm: true, ...pinned }).then(
    (run) => {
      useBench.getState().upsert(run);
      onCreated(id, run);
      useBench.getState().remove(id);
    },
    (e: unknown) => {
      const finished = serverNow();
      useBench.getState().upsert({
        ...placeholder,
        status: 'failed',
        finished_ts: finished,
        phase: '',
        error: problemOf(e, `start ${spec.name}`),
      });
    },
  );
  return id;
}
