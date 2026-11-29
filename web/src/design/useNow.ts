import { useCallback, useState, useSyncExternalStore } from 'react';

/**
 * Shared visibility-aware clock per cadence: N components calling `useNow(1000)` share ONE `setInterval` and ONE
 * `visibilitychange` listener, pause while `document.hidden` is true, and tick immediately on becoming visible.
 * Every timer and listener is released as soon as the last subscriber unmounts.
 */
class SharedClock {
  private now = Date.now();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly intervalMs: number) {}

  readonly subscribe = (cb: () => void): (() => void) => {
    const first = this.listeners.size === 0;
    this.listeners.add(cb);
    if (first) {
      this.now = Date.now();
      ensureVisibilityListener();
      this.startTimer();
    }
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) {
        this.stopTimer();
        if (clocks.get(this.intervalMs) === this) clocks.delete(this.intervalMs);
        releaseVisibilityListenerIfIdle();
      }
    };
  };

  readonly get = (): number => this.now;

  refreshIfIdle(): void {
    if (this.listeners.size === 0) {
      this.now = Date.now();
    }
  }

  private tick(): void {
    this.now = Date.now();
    this.listeners.forEach((l) => { l(); });
  }

  startTimer(): void {
    if (this.timer !== null) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      this.tick();
    }, this.intervalMs);
  }

  stopTimer(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  onVisible(): void {
    this.tick();
    this.startTimer();
  }
}

const clocks = new Map<number, SharedClock>();
let visibilityAttached = false;

function handleVisibilityChange(): void {
  if (typeof document === 'undefined') return;
  if (document.hidden) {
    for (const c of clocks.values()) c.stopTimer();
  } else {
    for (const c of clocks.values()) c.onVisible();
  }
}

function ensureVisibilityListener(): void {
  if (visibilityAttached || typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', handleVisibilityChange);
  visibilityAttached = true;
}

function releaseVisibilityListenerIfIdle(): void {
  if (!visibilityAttached || clocks.size > 0 || typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  visibilityAttached = false;
}

function clockFor(intervalMs: number): SharedClock {
  let c = clocks.get(intervalMs);
  if (!c) {
    c = new SharedClock(intervalMs);
    clocks.set(intervalMs, c);
  } else {
    c.refreshIfIdle();
  }
  return c;
}

const noopSubscribe = () => () => undefined;

/**
 * Current time in epoch ms, refreshed every `intervalMs` through a shared visibility-aware clock.
 * Pass `enabled = false` when a component is idle/static to avoid subscribing or re-rendering.
 */
export function useNow(intervalMs = 1000, enabled = true): number {
  const [staticNow] = useState(() => Date.now());
  const clock = enabled ? clockFor(intervalMs) : null;
  const subscribe = clock ? clock.subscribe : noopSubscribe;
  const getStatic = useCallback(() => staticNow, [staticNow]);
  const get = clock ? clock.get : getStatic;
  return useSyncExternalStore(subscribe, get, get);
}
