import { create } from 'zustand';
import { applyPrefsToDocument, loadPrefs, nextTheme, PREFS_KEY, savePrefs, type Prefs } from '../lib/prefs';

interface PrefsStore extends Prefs {
  set: (patch: Partial<Prefs>) => void;
  cycleTheme: () => void;
}

const pick = (s: PrefsStore): Prefs => ({
  theme: s.theme,
  reduceTransparency: s.reduceTransparency,
  sidebarCollapsed: s.sidebarCollapsed,
  timeRange: s.timeRange,
  singleKeyShortcuts: s.singleKeyShortcuts,
  guideOpen: s.guideOpen,
  ...(s.capacityTargets ? { capacityTargets: s.capacityTargets } : {}),
  ...(s.dir ? { dir: s.dir } : {}),
});

export const usePrefs = create<PrefsStore>()((set, get) => ({
  ...loadPrefs(),
  set: (patch) => {
    const prevDir = get().dir;
    set(patch);
    const prefs = pick(get());
    savePrefs(prefs);
    if ('dir' in patch && !prefs.dir && prevDir && typeof document !== 'undefined') {
      document.documentElement.removeAttribute('dir');
    }
    applyPrefsToDocument(prefs);
  },
  cycleTheme: () => {
    get().set({ theme: nextTheme(get().theme) });
  },
}));

/** Reload persisted preferences from localStorage and sync store + <html> attributes. */
export function syncPrefsFromStorage(): void {
  const prevDir = usePrefs.getState().dir;
  const next = loadPrefs();
  usePrefs.setState({ ...next, dir: next.dir, capacityTargets: next.capacityTargets });
  if (typeof document !== 'undefined') {
    if (prevDir && !next.dir) document.documentElement.removeAttribute('dir');
    applyPrefsToDocument(next);
  }
}

function handleStorageSync(ev: StorageEvent): void {
  if (ev.key !== null && ev.key !== PREFS_KEY) return;
  syncPrefsFromStorage();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', handleStorageSync);
}

/** Keep data-theme in sync with the OS while the preference is 'system'. Returns an unsubscribe function. */
export function watchSystemTheme(): () => void {
  if (typeof matchMedia !== 'function') return () => undefined;
  const mq = matchMedia('(prefers-color-scheme: light)');
  const onChange = () => {
    applyPrefsToDocument(pick(usePrefs.getState()));
  };
  mq.addEventListener('change', onChange);
  return () => {
    mq.removeEventListener('change', onChange);
  };
}
