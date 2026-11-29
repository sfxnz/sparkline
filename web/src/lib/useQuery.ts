// Cancellation-safe, visibility-aware data query hook built on Loadable<T>.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useConnection } from '../store/connection';
import { useLoadable, type Loadable } from './loadable';

export interface QueryOptions {
  /** False disables fetching (stays in loading state without issuing a request). Defaults to true. */
  enabled?: boolean;
  /** Optional polling interval in ms. Paused while document.hidden or disconnected. */
  pollMs?: number;
  /** Pause polling while the console connection is offline/reconnecting/unauthorized. Defaults to true. */
  pauseWhenDisconnected?: boolean;
}

export interface QueryResult<T> {
  load: Loadable<T>;
  /** Trigger an immediate refetch (cancelling any in-flight request). */
  reload: () => void;
}

const isAbortError = (err: unknown): boolean =>
  (err instanceof DOMException && err.name === 'AbortError') ||
  (err instanceof Error && err.name === 'AbortError');

/**
 * Fetch async data identified by `key`, automatically cancelling superseded or unmounted requests via
 * AbortController + request-id, and pausing optional polling while the tab is hidden or disconnected.
 */
export function useQuery<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: QueryOptions = {},
): QueryResult<T> {
  const { enabled = true, pollMs, pauseWhenDisconnected = true } = options;
  const [load, update] = useLoadable<T>(key);
  const [nonce, setNonce] = useState(0);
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

    const canPoll = (): boolean => {
      if (typeof document !== 'undefined' && document.hidden) return false;
      if (!pauseWhenDisconnected) return true;
      const st = useConnection.getState().status;
      return st !== 'offline' && st !== 'unauthorized' && st !== 'reconnecting';
    };

    const run = () => {
      const id = ++reqId;
      controller?.abort();
      const next = new AbortController();
      controller = next;
      fetcherRef.current(next.signal).then(
        (data) => {
          if (!active || id !== reqId) return;
          update({ data });
        },
        (error: unknown) => {
          if (!active || id !== reqId || (next.signal.aborted && isAbortError(error))) return;
          update({ error });
        },
      );
    };

    run();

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
      if (pauseWhenDisconnected) {
        let wasPaused = !canPoll();
        unsubConn = useConnection.subscribe(() => {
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
  }, [key, enabled, pollMs, pauseWhenDisconnected, nonce, update]);

  return { load, reload };
}
