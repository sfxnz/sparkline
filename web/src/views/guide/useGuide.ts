import { useSyncExternalStore } from 'react';
import { serverTitle } from '../../lib/llm';
import { guideStage, guideView, type GuideStage, type GuideView } from '../../lib/onboarding';
import type { NodeState, Onboarding } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { loadGuideFacts, useGuideFacts } from '../../store/guide';
import { liveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { buildGuide, type Guide } from './items';

export interface GuideSnapshot {
  stage: GuideStage;
  view: GuideView;
  guide: Guide;
  ready: boolean;
}

/** Narrow stage-only selector so finished users pay zero live/bench/node subscriptions. */
export function useGuideStage(): GuideStage {
  return useCluster((s) => guideStage(s.onboarding));
}

function countKeys(obj: Record<string, unknown>): number {
  let n = 0;
  for (const k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) n++;
  }
  return n;
}

function readServersKey(order: readonly string[]): string {
  const parts: string[] = [];
  for (const id of order) {
    const llm = liveStore.latest(id)?.llm;
    if (!llm) continue;
    for (const s of llm) parts.push(`${id}\u0001${serverTitle(s)}`);
  }
  return parts.join('\u0000');
}

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

interface Inputs {
  onboarding: Onboarding | null;
  order: readonly string[];
  nodes: Readonly<Record<string, NodeState>>;
  open: boolean | null;
  notifyChannels: number | null;
  benchRuns: number | null;
  streamedRuns: number;
  serversKey: string;
}

function readInputs(): Inputs {
  const cluster = useCluster.getState();
  const facts = useGuideFacts.getState();
  return {
    onboarding: cluster.onboarding,
    order: cluster.order,
    nodes: cluster.nodes,
    open: usePrefs.getState().guideOpen,
    notifyChannels: facts.notifyChannels,
    benchRuns: facts.benchRuns,
    streamedRuns: countKeys(useBench.getState().runs),
    serversKey: readServersKey(cluster.order),
  };
}

function sameInputs(a: Inputs, b: Inputs): boolean {
  return (
    a.onboarding === b.onboarding &&
    a.order === b.order &&
    a.nodes === b.nodes &&
    a.open === b.open &&
    a.notifyChannels === b.notifyChannels &&
    a.benchRuns === b.benchRuns &&
    a.streamedRuns === b.streamedRuns &&
    a.serversKey === b.serversKey
  );
}

function computeSnapshot(inp: Inputs): GuideSnapshot {
  const stage = guideStage(inp.onboarding);
  const guide = buildGuide({
    nodes: inp.order.flatMap((id) => inp.nodes[id] ?? []),
    servers: inp.serversKey
      ? inp.serversKey.split('\u0000').map((s) => {
          const [node = '', name = ''] = s.split('\u0001');
          return { node, name };
        })
      : [],
    notifyChannels: inp.notifyChannels,
    benchRuns: inp.benchRuns === null && !inp.streamedRuns ? null : Math.max(inp.benchRuns ?? 0, inp.streamedRuns),
    seen: new Set(inp.onboarding?.seen),
  });
  return {
    stage,
    view: guideView(inp.onboarding, inp.open),
    guide,
    ready: inp.notifyChannels !== null && inp.benchRuns !== null,
  };
}

// Single shared ref-counted subscription so Guide, GuideEntry and GuideChip share ONE set of
// store/liveStore subscriptions and ONE buildGuide() derivation while active, and ZERO when idle.
class SharedGuideStore {
  private readonly listeners = new Set<() => void>();
  private lastInputs: Inputs | null = null;
  private snapshot: GuideSnapshot | null = null;
  private storeUnsubs: (() => void)[] = [];
  private readonly liveUnsubs = new Map<string, () => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private retryActive = false;
  private connUnsub: (() => void) | null = null;
  private visBound = false;

  readonly subscribe = (cb: () => void): (() => void) => {
    const first = this.listeners.size === 0;
    this.listeners.add(cb);
    if (first) this.start();
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) this.stop();
    };
  };

  readonly getSnapshot = (): GuideSnapshot => {
    const inp = readInputs();
    if (!this.snapshot || !this.lastInputs || !sameInputs(this.lastInputs, inp)) {
      this.lastInputs = inp;
      this.snapshot = computeSnapshot(inp);
    }
    return this.snapshot;
  };

  private start(): void {
    this.syncLiveSubs(useCluster.getState().order);
    this.storeUnsubs = [
      useCluster.subscribe((s, prev) => {
        if (s.order !== prev.order) this.syncLiveSubs(s.order);
        this.notify();
        if (guideStage(s.onboarding) !== 'finished') this.ensureFacts();
        else this.clearRetry();
      }),
      usePrefs.subscribe(() => { this.notify(); }),
      useGuideFacts.subscribe(() => {
        this.notify();
        if (this.factsReady()) this.clearRetry();
      }),
      useBench.subscribe(() => { this.notify(); }),
    ];
    this.notify();
    if (guideStage(useCluster.getState().onboarding) !== 'finished') {
      this.ensureFacts();
    }
  }

  private stop(): void {
    for (const u of this.storeUnsubs) u();
    this.storeUnsubs = [];
    for (const u of this.liveUnsubs.values()) u();
    this.liveUnsubs.clear();
    this.clearRetry();
  }

  private syncLiveSubs(order: readonly string[]): void {
    const wanted = new Set(order);
    for (const [id, unsub] of this.liveUnsubs) {
      if (!wanted.has(id)) {
        unsub();
        this.liveUnsubs.delete(id);
      }
    }
    for (const id of order) {
      if (!this.liveUnsubs.has(id)) {
        this.liveUnsubs.set(id, liveStore.subscribeSample(id, () => { this.notify(); }));
      }
    }
  }

  private notify(): void {
    const inp = readInputs();
    if (this.snapshot && this.lastInputs && sameInputs(this.lastInputs, inp)) return;
    this.lastInputs = inp;
    this.snapshot = computeSnapshot(inp);
    this.listeners.forEach((l) => { l(); });
  }

  private factsReady(): boolean {
    const f = useGuideFacts.getState();
    return f.notifyChannels !== null && f.benchRuns !== null;
  }

  private canFetchNow(): boolean {
    if (typeof document !== 'undefined' && document.hidden) return false;
    const st = useConnection.getState().status;
    return st !== 'offline' && st !== 'unauthorized' && st !== 'reconnecting';
  }

  private ensureFacts(): void {
    if (this.listeners.size === 0 || this.factsReady()) {
      this.clearRetry();
      return;
    }
    if (guideStage(useCluster.getState().onboarding) === 'finished') {
      this.clearRetry();
      return;
    }
    if (this.retryActive) return;
    this.retryActive = true;
    void loadGuideFacts().finally(() => {
      this.retryActive = false;
      if (this.listeners.size === 0 || this.factsReady()) {
        this.clearRetry();
        return;
      }
      if (guideStage(useCluster.getState().onboarding) === 'finished') {
        this.clearRetry();
        return;
      }
      this.scheduleRetry();
    });
  }

  private readonly onVis = (): void => {
    if (this.listeners.size === 0 || this.factsReady()) return;
    if (this.canFetchNow()) {
      this.clearRetryTimer();
      this.ensureFacts();
    } else {
      this.clearRetryTimer();
    }
  };

  private scheduleRetry(): void {
    this.attachRetryWatchers();
    this.clearRetryTimer();
    if (!this.canFetchNow()) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.retryAttempt, RETRY_DELAYS_MS.length - 1)] ?? 30_000;
    this.retryAttempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.ensureFacts();
    }, delay);
  }

  private attachRetryWatchers(): void {
    if (!this.connUnsub) {
      let wasLive = this.canFetchNow();
      this.connUnsub = useConnection.subscribe(() => {
        const liveNow = this.canFetchNow();
        if (liveNow === wasLive) return;
        wasLive = liveNow;
        if (liveNow) {
          this.retryAttempt = 0;
          this.clearRetryTimer();
          this.ensureFacts();
        } else {
          this.clearRetryTimer();
        }
      });
    }
    if (!this.visBound && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVis);
      this.visBound = true;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearRetry(): void {
    this.clearRetryTimer();
    this.retryAttempt = 0;
    this.connUnsub?.();
    this.connUnsub = null;
    if (this.visBound && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVis);
      this.visBound = false;
    }
  }
}

const sharedGuide = new SharedGuideStore();

/** The guide as every surface draws it (the overview panel, the sidebar entry, the phone chip): where the person is,
 *  how to show it, and the rows with what is done. Call only when `useGuideStage() !== 'finished'`. */
export function useGuide(): GuideSnapshot {
  return useSyncExternalStore(sharedGuide.subscribe, sharedGuide.getSnapshot, sharedGuide.getSnapshot);
}
