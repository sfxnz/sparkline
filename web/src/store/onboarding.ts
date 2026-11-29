import { api } from '../lib/api';
import { mergeOnboarding } from '../lib/onboarding';
import type { Onboarding, OnboardingPatch } from '../lib/types';
import { serverNow, useCluster } from './cluster';

interface PendingPatch {
  id: number;
  patch: OnboardingPatch;
  at: number;
}

/** Explicit confirmed + pending patch queue so failed patches roll back cleanly without losing other patches or
 *  replaying uncommitted optimistic states. */
let confirmed: Onboarding | null = null;
let pending: PendingPatch[] = [];
let nextId = 0;
let queue: Promise<unknown> = Promise.resolve();

function applyDisplayed(): void {
  const { setOnboarding } = useCluster.getState();
  if (!confirmed) {
    setOnboarding(null);
    return;
  }
  const displayed = pending.reduce((acc, item) => mergeOnboarding(acc, item.patch, item.at), confirmed);
  setOnboarding(displayed);
}

/**
 * Tell the console how far the person has come (an item opened, the guide dismissed or reopened). The result shows
 * at once, and the console's answer to each patch advances `confirmed`. If a patch fails, only that patch is removed
 * from `pending`, restoring the true confirmed + remaining-pending view.
 */
export function patchOnboarding(patch: OnboardingPatch): Promise<void> {
  const current = useCluster.getState().onboarding;
  if (!current) return Promise.resolve();
  if (!pending.length) confirmed = current;
  const item: PendingPatch = { id: ++nextId, patch, at: serverNow() };
  pending = [...pending, item];
  applyDisplayed();

  const sent = queue.then(() => api.updateOnboarding(patch));
  queue = sent.catch(() => undefined);
  return sent.then(
    (row) => {
      confirmed = row;
      pending = pending.filter((p) => p.id !== item.id);
      applyDisplayed();
    },
    () => {
      pending = pending.filter((p) => p.id !== item.id);
      applyDisplayed();
    },
  );
}

/** The console's broadcast after a change, from this tab or another. */
export function receiveOnboarding(row: Onboarding): void {
  confirmed = row;
  if (!pending.length) useCluster.getState().setOnboarding(row);
}

/** Called when a WS `hello` arrives: updates confirmed state without clobbering in-flight local patches. */
export function receiveHelloOnboarding(row: Onboarding | null): void {
  confirmed = row;
  if (!row) {
    pending = [];
    useCluster.getState().setOnboarding(null);
    return;
  }
  if (pending.length) applyDisplayed();
}
