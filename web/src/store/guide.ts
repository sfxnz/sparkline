// The getting-started guide's facts and actions. What is done is derived (views/guide/items.ts) from the cluster and
// from verified outcomes fetched here while the guide is unfinished. The only
// state the guide writes is the console's Onboarding (store/onboarding.ts) and one per-browser preference.
import { create } from 'zustand';
import { api } from '../lib/api';
import { guideView } from '../lib/onboarding';
import type { GuideFacts } from '../lib/types';
import { useCluster } from './cluster';
import { patchOnboarding } from './onboarding';
import { usePrefs } from './prefs';
import { useUi } from './ui';

export const useGuideFacts = create<{ facts: GuideFacts | null }>()(() => ({ facts: null }));

let loading: Promise<void> | null = null;
let revision = 0;

/** Reconnects, saved runs, deletions and test deliveries can invalidate a request already in flight. */
export function invalidateGuideFacts(): void {
  revision++;
  useGuideFacts.setState({ facts: null });
}

async function readFacts(): Promise<void> {
  for (;;) {
    const before = revision;
    const facts = await api.guideFacts().catch(() => null);
    if (before !== revision) continue;
    if (facts) useGuideFacts.setState({ facts });
    return;
  }
}

/** The overview, sidebar and phone chip share one request. */
export function loadGuideFacts(): Promise<void> {
  loading ??= readFacts().finally(() => { loading = null; });
  return loading;
}

export const markGuideItem = (id: string) => patchOnboarding({ seen: [id] });

let guideEpoch = 0;

export async function finishGuide(how: 'dismissed' | 'complete'): Promise<void> {
  const epoch = ++guideEpoch;
  const prevLeft = useUi.getState().guideLeft;
  useUi.setState({ guideLeft: how });
  await patchOnboarding({ finished: true });
  if (epoch !== guideEpoch) return;
  if (useCluster.getState().onboarding?.finished == null) {
    useUi.setState({ guideLeft: prevLeft });
  }
}

export const setGuideOpen = (open: boolean) => { usePrefs.getState().set({ guideOpen: open }); };

/** Bring the guide to the person: the overview scrolls to it (the caller navigates there). One line becomes every
 *  row, since they asked for it; a guide already shown in full leaves this browser's preference alone. */
export function wantGuide(): void {
  guideEpoch++;
  const view = guideView(useCluster.getState().onboarding, usePrefs.getState().guideOpen);
  if (view === 'strip') setGuideOpen(true);
  useUi.setState({ guideWanted: true, guideLeft: null });
}

/** "Open getting started" and "Bring it back". A guide still in progress is only brought into view: reopening it
 *  would stop it from putting itself away when its last row is done. */
export function reopenGuide(): Promise<void> {
  guideEpoch++;
  setGuideOpen(true);
  useUi.setState({ guideWanted: true, guideLeft: null });
  if (useCluster.getState().onboarding?.finished == null) return Promise.resolve();
  return patchOnboarding({ finished: false });
}
