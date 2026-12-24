// Data for the benchmark screens: the catalog, the run list, a single run (stream first, REST to fill in and as a
// fallback while the stream is quiet), and the optimistic start of a run.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, benchApi, problemOf } from '../../lib/api';
import type { BenchRun, BenchSpec, Problem } from '../../lib/types';
import { MAX_RUNS, mergeRun, onRunEvicted, useBench } from '../../store/bench';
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
type RunDetail = { id: string; evicted?: BenchRun; missing?: Problem; gone?: boolean };

/**
 * A run from the store, fetched in full on open (the list omits per-node states) and polled while it is active
 * and the stream has said nothing for a while (a dropped socket must not freeze the progress bar).
 */
export function useRun(id: string): { run: BenchRun | undefined; missing: Problem | null; gone: boolean; refetch: () => void } {
  const cached = useBench((s) => s.runs[id]);
  const [loaded, setDetail] = useState<RunDetail>({ id });
  const detail: RunDetail = loaded.id === id ? loaded : { id };
  if (detail !== loaded) setDetail(detail);
  const run = detail.gone ? undefined : cached ?? detail.evicted;
  const reload = useRef<() => void>(undefined);
  const pending = id.startsWith(PENDING_PREFIX);

  useEffect(() => {
    if (pending) return;
    let cancelled = false;
    let request = 0;
    let fetching = false;
    let lastSeen = Date.now();
    let current = useBench.getState().runs[id];
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const fetchOnce = () => {
      if (cancelled) return;
      const token = ++request;
      fetching = true;
      const before = current;
      benchApi.run(id).then(
        (r) => {
          if (cancelled || request !== token) return;
          fetching = false;
          // A terminal frame may be the first update we see, overtaking a GET for the still
          // running benchmark. Read the recorded telemetry once it is available.
          if (current && current !== before && !isActive(current.status) && isActive(r.status)) {
            fetchOnce();
            return;
          }
          // An intervening stream frame may include a new baseline flag. Keep its newer
          // values, filling in the full response's node state and recorded telemetry.
          const next = current && current !== before ? mergeRun(r, current) : mergeRun(current, r);
          current = next;
          useBench.getState().upsert(next);
        },
        (e: unknown) => {
          if (cancelled || request !== token) return;
          fetching = false;
          if (e instanceof ApiError && e.status === 404) {
            useBench.getState().remove(id);
          } else if (!current) {
            setDetail({ id, missing: problemOf(e, 'load this benchmark run') });
          }
        },
      );
    };

    const receive = (next: BenchRun) => {
      const wasActive = current && isActive(current.status);
      current = next;
      lastSeen = Date.now();
      if (!isActive(next.status)) {
        stopTimer();
        // A stream completion needs a final full read. A completed GET already has it.
        if (wasActive) fetchOnce();
      }
    };
    const unsub = useBench.subscribe((s, prev) => {
      const next = s.runs[id];
      if (!cancelled && next && next !== prev.runs[id]) receive(next);
    });
    const unwatch = onRunEvicted(id, (next) => {
      if (cancelled) return;
      if (next) {
        const evicted = current === next ? next : mergeRun(current, next);
        receive(evicted);
        setDetail({ id, evicted });
      } else {
        cancelled = true;
        stopTimer();
        setDetail({ id, gone: true, missing: {
          message: 'This benchmark run no longer exists',
          cause: 'It was deleted, or the link is from another console.',
          fix: 'Open the history to pick another run.',
        } });
      }
    });

    reload.current = fetchOnce;
    fetchOnce();
    if (!current || isActive(current.status)) {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        const st = useConnection.getState().status;
        if (st === 'offline' || st === 'unauthorized') return;
        if (!fetching && Date.now() - lastSeen >= POLL_MS) fetchOnce();
      }, POLL_MS);
    }

    return () => {
      cancelled = true;
      reload.current = undefined;
      stopTimer();
      unsub();
      unwatch();
    };
  }, [id, pending]);

  const refetch = useCallback(() => {
    setDetail((prev) => prev.missing && !prev.gone ? { id: prev.id } : prev);
    reload.current?.();
  }, []);

  return { run, missing: run ? null : detail.missing ?? null, gone: !run && (!!detail.gone || pending), refetch };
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
