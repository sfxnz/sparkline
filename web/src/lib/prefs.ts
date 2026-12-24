// Local preferences. Storage can be unavailable (private mode, blocked site data), so every access is guarded.
// The storage key and theme fields are also read by the inline script in index.html.

export type ThemePref = 'system' | 'dark' | 'light';
export type TimeRange = 'live' | '5m' | '1h' | '24h' | '7d';
export type TextDir = 'ltr' | 'rtl';

export interface CapacityTargets {
  firstTokenMs: number;
  decodeRate: number;
  failurePct: number;
}

export const CAPACITY_LIMITS = {
  firstTokenMs: [1, 600_000],
  decodeRate: [0, 1_000_000],
  failurePct: [0, 100],
} as const;

export function validCapacityValue(key: keyof CapacityTargets, value: unknown): value is number {
  const [min, max] = CAPACITY_LIMITS[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export interface Prefs {
  theme: ThemePref;
  reduceTransparency: boolean;
  sidebarCollapsed: boolean;
  timeRange: TimeRange;
  /** Shortcuts without a modifier (G O, 1–9, T, W, ?). Can be turned off (WCAG 2.1.4). */
  singleKeyShortcuts: boolean;
  /** Getting started on the overview: true shows every row, false one line. null follows how far the person is
   *  (the console's Onboarding): every row on a first visit, one line once they have opened something. */
  guideOpen: boolean | null;
  /** Shared across sweep results and new model-server alert suggestions in this browser. */
  capacityTargets?: CapacityTargets;
  /** Optional explicit text direction override for RTL testing/switching. */
  dir?: TextDir;
}

export const PREFS_KEY = 'sparkline.prefs';
export const DEFAULT_PREFS: Prefs = { theme: 'system', reduceTransparency: false, sidebarCollapsed: false, timeRange: 'live', singleKeyShortcuts: true, guideOpen: null };

const THEMES: readonly ThemePref[] = ['system', 'dark', 'light'];
export const TIME_RANGES: readonly TimeRange[] = ['live', '5m', '1h', '24h', '7d'];

export const isTimeRange = (x: string | null | undefined): x is TimeRange => TIME_RANGES.includes(x as TimeRange);

export function parseTimeRange(x: string | null | undefined): TimeRange | null {
  return isTimeRange(x) ? x : null;
}

/** Merge query-string parameter updates onto `currentSearch` without clobbering sibling params. */
export function updateSearchParams(
  patch: Readonly<Record<string, string | null | undefined>>,
  currentSearch: string = typeof window !== 'undefined' ? window.location.search : '',
): string {
  const params = new URLSearchParams(currentSearch);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === '') params.delete(k);
    else params.set(k, v);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export function loadPrefs(): Prefs {
  let raw: unknown = null;
  try {
    raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null');
  } catch {
    /* storage unavailable or corrupt: use defaults */
  }
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Prefs, unknown>>;
  const out: Prefs = {
    theme: THEMES.includes(p.theme as ThemePref) ? (p.theme as ThemePref) : DEFAULT_PREFS.theme,
    reduceTransparency: p.reduceTransparency === true,
    sidebarCollapsed: p.sidebarCollapsed === true,
    timeRange: TIME_RANGES.includes(p.timeRange as TimeRange) ? (p.timeRange as TimeRange) : DEFAULT_PREFS.timeRange,
    singleKeyShortcuts: p.singleKeyShortcuts !== false,
    guideOpen: typeof p.guideOpen === 'boolean' ? p.guideOpen : null,
  };
  if (p.dir === 'ltr' || p.dir === 'rtl') out.dir = p.dir;
  if (p.capacityTargets && typeof p.capacityTargets === 'object') {
    const { firstTokenMs, decodeRate, failurePct } = p.capacityTargets as Partial<CapacityTargets>;
    if (validCapacityValue('firstTokenMs', firstTokenMs) && validCapacityValue('decodeRate', decodeRate) && validCapacityValue('failurePct', failurePct)) {
      out.capacityTargets = { firstTokenMs, decodeRate, failurePct };
    }
  }
  return out;
}

export function savePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: preferences last for this session only */
  }
}

export function resolveTheme(pref: ThemePref): 'dark' | 'light' {
  if (pref !== 'system') return pref;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

/**
 * The theme a "toggle theme" action moves to. Every press flips the visible appearance; an override that would
 * match the system appearance becomes 'system' again, so the app goes back to following the OS.
 */
export function nextTheme(pref: ThemePref, systemTheme: 'dark' | 'light' = resolveTheme('system')): ThemePref {
  const shown = pref === 'system' ? systemTheme : pref;
  const flipped = shown === 'dark' ? 'light' : 'dark';
  return flipped === systemTheme ? 'system' : flipped;
}

/** Apply theme + transparency (and explicit dir override if configured) to <html>. */
export function applyPrefsToDocument(prefs: Prefs): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', resolveTheme(prefs.theme));
  root.toggleAttribute('data-reduce-transparency', prefs.reduceTransparency);
  if (prefs.dir === 'ltr' || prefs.dir === 'rtl') {
    root.setAttribute('dir', prefs.dir);
  }
}
