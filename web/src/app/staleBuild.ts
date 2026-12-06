import { create } from 'zustand';

/** Minimum uptime before auto-reloading on a failed lazy chunk, so a broken initial load never loops. */
export const FRESH_MS = 10_000;
export const RELOAD_COOLDOWN_MS = 60_000;
const RELOAD_KEY = 'sparkline.staleReloadAt';

export type StaleBuildReason = 'fresh' | 'offline' | 'cooldown';

export interface StaleBuildState {
  /** True when a lazy chunk/CSS failed to load and automatic reload was suppressed (surfaces recoverable UI). */
  staleDetected: boolean;
  reason: StaleBuildReason | null;
  failures: number;
}

const INITIAL_STALE_STATE: StaleBuildState = { staleDetected: false, reason: null, failures: 0 };

export const useStaleBuild = create<StaleBuildState>()(() => INITIAL_STALE_STATE);

function recentlyReloaded(): boolean {
  try {
    const raw = sessionStorage.getItem(RELOAD_KEY);
    if (!raw) return false;
    const at = Number(raw);
    return Number.isFinite(at) && Date.now() - at < RELOAD_COOLDOWN_MS;
  } catch {
    return false;
  }
}

function recordReload(): void {
  try {
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch {
    /* private mode / blocked storage */
  }
}

/** Trigger an explicit user-initiated reload onto the latest build. */
export function reloadForNewBuild(reload = () => { window.location.reload(); }): void {
  recordReload();
  useStaleBuild.setState(INITIAL_STALE_STATE);
  reload();
}

export function dismissStaleBuild(): void {
  useStaleBuild.setState((s) => (s.staleDetected ? { ...s, staleDetected: false } : s));
}

/** A tab opened before an update still runs the old build, whose lazy chunks the new build no longer has. Vite reports
 *  each failed chunk or CSS load as `vite:preloadError`: reload onto the new build. Guards against offline failures,
 *  fresh loads (< FRESH_MS), and reload loops via sessionStorage, surfacing recoverable state when auto-reload is skipped. */
export function reloadOnStaleBuild(reload = () => { window.location.reload(); }): () => void {
  let reloading = false;
  useStaleBuild.setState(INITIAL_STALE_STATE);
  const onPreloadError = (ev: Event) => {
    if (reloading) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      useStaleBuild.setState((s) => ({ staleDetected: true, reason: 'offline', failures: s.failures + 1 }));
      return;
    }
    if (performance.now() < FRESH_MS) {
      useStaleBuild.setState((s) => ({ staleDetected: true, reason: 'fresh', failures: s.failures + 1 }));
      return;
    }
    if (recentlyReloaded()) {
      useStaleBuild.setState((s) => ({ staleDetected: true, reason: 'cooldown', failures: s.failures + 1 }));
      return;
    }
    reloading = true;
    ev.preventDefault();
    recordReload();
    reload();
  };
  window.addEventListener('vite:preloadError', onPreloadError);
  return () => { window.removeEventListener('vite:preloadError', onPreloadError); };
}
