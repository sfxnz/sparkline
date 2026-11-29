import { reloadOnStaleBuild } from './staleBuild';

const chunkFailed = () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));

describe('reloadOnStaleBuild', () => {
  const reload = vi.fn();
  let stop: () => void = () => undefined;

  beforeEach(() => {
    sessionStorage.clear();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    vi.useFakeTimers({ toFake: ['performance'] });
    reload.mockClear();
    stop = reloadOnStaleBuild(reload);
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it('reloads onto the new build when a lazy chunk fails in a tab open since before an update', () => {
    vi.advanceTimersByTime(30 * 60_000);
    const ev = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(ev);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('leaves a failure on a page loaded seconds ago, such as right after that reload, to the error UI', () => {
    vi.advanceTimersByTime(3_000);
    chunkFailed();
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload while offline or repeatedly within the sessionStorage cooldown', () => {
    vi.advanceTimersByTime(30 * 60_000);
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    chunkFailed();
    expect(reload).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    chunkFailed();
    expect(reload).toHaveBeenCalledTimes(1);
    // Re-mounting after a reload within the cooldown window must not loop.
    stop();
    stop = reloadOnStaleBuild(reload);
    chunkFailed();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
