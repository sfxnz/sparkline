// Cancellation-safe, visibility-aware data query hook built on Loadable<T>.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useConnection } from '../store/connection';
import { useLoadable, type Loadable } from './loadable';

export interface QueryOptions {
  /** False disables fetching (stays in loading state without issuing a request). Defaults to true. */
  enabled?: boolean;
  /** Optional polling interval in ms. Paused while document.hidden or disconnected. */
  pollMs?: number;
  /** Pause polling and gate offline mount fetches while the console connection is disconnected. Defaults to true. */
  pauseWhenDisconnected?: boolean;
  /** Gate mount/poll fetches while connection is 'unauthorized'. Defaults to true. */
  authGated?: boolean;
}

export interface QueryResult<T> {
  load: Loadable<T>;
  /** Trigger an immediate refetch (cancelling any in-flight request). */
  reload: () => void;
  /** True only during initial load before any data or error has arrived. */
  isLoading: boolean;
  /** True whenever a fetch (initial or background refresh) is currently in flight. */
  isFetching: boolean;
}

const isAbortError = (err: unknown): boolean =>
  (err instanceof DOMException && err.name === 'AbortError') ||
  (err instanceof Error && err.name === 'AbortError');

/**
 * Fetch async data identified by `key`, automatically cancelling superseded or unmounted requests via
 * AbortController + request-id, gating offline/unauthorized mounts, and pausing optional polling while the tab
 * is hidden or disconnected.
 */
export function useQuery<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: QueryOptions = {},
): QueryResult<T> {
  const { enabled = true, pollMs, pauseWhenDisconnected = true, authGated = true } = options;
  const [load, update] = useLoadable<T>(key);
  const [nonce, setNonce] = useState(0);
  const [fetching, setFetching] = useState<{ key: string; active: boolean }>({ key, active: false });
  if (fetching.key !== key) setFetching({ key, active: false });
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  }, [fetcher]);

  const reload = useCallback(() => {
    setNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let reqId = 0;
    let controller: AbortController | null = null;
    let fetchedOnce = false;

    const canFetchInitial = (): boolean => {
      const st = useConnection.getState().status;
      if (authGated && st === 'unauthorized') return false;
      if (pauseWhenDisconnected && st === 'offline') return false;
      return true;
    };

    const canPoll = (): boolean => {
      if (typeof document !== 'undefined' && document.hidden) return false;
      const st = useConnection.getState().status;
      if (authGated && st === 'unauthorized') return false;
      if (!pauseWhenDisconnected) return true;
      return st !== 'offline' && st !== 'reconnecting';
    };

    const run = () => {
      fetchedOnce = true;
      const id = ++reqId;
      controller?.abort();
      const next = new AbortController();
      controller = next;
      setFetching({ key, active: true });
      fetcherRef.current(next.signal).then(
        (data) => {
          if (!active || id !== reqId) return;
          setFetching({ key, active: false });
          update({ data });
        },
        (error: unknown) => {
          if (!active || id !== reqId || (next.signal.aborted && isAbortError(error))) return;
          setFetching({ key, active: false });
          update({ error });
        },
      );
    };

    if (canFetchInitial()) {
      run();
    }

    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const syncTimer = () => {
      stopTimer();
      if (pollMs && pollMs > 0 && canPoll()) {
        timer = setInterval(() => {
          if (canPoll()) run();
        }, pollMs);
      }
    };

    let unsubConn: (() => void) | null = null;
    const onVis = () => {
      if (!pollMs || pollMs <= 0) return;
      if (canPoll()) {
        run();
        syncTimer();
      } else {
        stopTimer();
      }
    };

    if (pollMs && pollMs > 0) {
      syncTimer();
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    }

    if (pauseWhenDisconnected || authGated) {
      let wasPaused = !canPoll();
      unsubConn = useConnection.subscribe(() => {
        if (!fetchedOnce && canFetchInitial()) {
          run();
          syncTimer();
          wasPaused = !canPoll();
          return;
        }
        if (!pollMs || pollMs <= 0) return;
        const paused = !canPoll();
        if (paused === wasPaused) return;
        wasPaused = paused;
        if (!paused) {
          run();
          syncTimer();
        } else {
          stopTimer();
        }
      });
    }

    return () => {
      active = false;
      controller?.abort();
      stopTimer();
      unsubConn?.();
      if (pollMs && pollMs > 0 && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVis);
      }
    };
  }, [key, enabled, pollMs, pauseWhenDisconnected, authGated, nonce, update]);

  return {
    load,
    reload,
    isLoading: load.state === 'loading',
    isFetching: enabled && fetching.key === key && fetching.active,
  };
}
