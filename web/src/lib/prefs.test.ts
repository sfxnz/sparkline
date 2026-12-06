import { usePrefs } from '../store/prefs';
import { applyPrefsToDocument, DEFAULT_PREFS, loadPrefs, nextTheme, parseTimeRange, PREFS_KEY, savePrefs, updateSearchParams } from './prefs';

describe('prefs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('round-trips and validates', () => {
    savePrefs({ theme: 'light', reduceTransparency: true, sidebarCollapsed: true, timeRange: '24h', singleKeyShortcuts: false, guideOpen: false });
    expect(loadPrefs()).toEqual({ theme: 'light', reduceTransparency: true, sidebarCollapsed: true, timeRange: '24h', singleKeyShortcuts: false, guideOpen: false });
    localStorage.setItem(PREFS_KEY, JSON.stringify({ theme: 'neon', timeRange: '3y', reduceTransparency: 'yes', guideOpen: 'yes' }));
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
  });

  it('survives corrupt or unavailable storage', () => {
    localStorage.setItem(PREFS_KEY, '{oops');
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceeded'); });
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    expect(() => { savePrefs(DEFAULT_PREFS); }).not.toThrow();
  });
});

describe('nextTheme', () => {
  it('flips the visible appearance on every press and returns to following the system', () => {
    expect(nextTheme('system', 'dark')).toBe('light');
    expect(nextTheme('light', 'dark')).toBe('system');
    expect(nextTheme('system', 'light')).toBe('dark');
    expect(nextTheme('dark', 'light')).toBe('system');
    expect(nextTheme('dark', 'dark')).toBe('light'); // explicit override equal to system
  });
});

describe('cross-tab prefs storage sync, dir, and URL helpers', () => {
  afterEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('dir');
    document.documentElement.removeAttribute('data-reduce-transparency');
    usePrefs.setState({ ...DEFAULT_PREFS, dir: undefined });
  });

  it('syncs store state and document attributes when another tab updates localStorage', () => {
    savePrefs({
      theme: 'light',
      reduceTransparency: true,
      sidebarCollapsed: true,
      timeRange: '24h',
      singleKeyShortcuts: false,
      guideOpen: false,
      dir: 'rtl',
    });
    window.dispatchEvent(new StorageEvent('storage', { key: PREFS_KEY }));
    expect(usePrefs.getState()).toMatchObject({
      theme: 'light',
      reduceTransparency: true,
      sidebarCollapsed: true,
      timeRange: '24h',
      singleKeyShortcuts: false,
      guideOpen: false,
      dir: 'rtl',
    });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.hasAttribute('data-reduce-transparency')).toBe(true);
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');
  });

  it('parses valid time ranges and updates URL search params without clobbering siblings', () => {
    expect(parseTimeRange('24h')).toBe('24h');
    expect(parseTimeRange('bogus')).toBeNull();
    expect(updateSearchParams({ range: '1h', status: null }, '?node=spark1&status=failed')).toBe('?node=spark1&range=1h');
    applyPrefsToDocument({ ...DEFAULT_PREFS, theme: 'dark', dir: 'ltr' });
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
  });
});
