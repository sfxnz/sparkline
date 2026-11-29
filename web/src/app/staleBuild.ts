const FRESH_MS = 10_000;
const RELOAD_COOLDOWN_MS = 60_000;
const RELOAD_KEY = 'sparkline.staleReloadAt';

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

/** A tab opened before an update still runs the old build, whose lazy chunks the new build no longer has. Vite reports
 *  each failed chunk or CSS load as `vite:preloadError`: reload onto the new build. Guards against offline failures,
 *  fresh loads (< FRESH_MS), and reload loops via sessionStorage. */
export function reloadOnStaleBuild(reload = () => { window.location.reload(); }): () => void {
  let reloading = false;
  const onPreloadError = (ev: Event) => {
    if (reloading) return;
    if (performance.now() < FRESH_MS) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (recentlyReloaded()) return;
    reloading = true;
    ev.preventDefault();
    recordReload();
    reload();
  };
  window.addEventListener('vite:preloadError', onPreloadError);
  return () => { window.removeEventListener('vite:preloadError', onPreloadError); };
}
