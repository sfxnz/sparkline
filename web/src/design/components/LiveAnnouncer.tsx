import { useEffect, useState } from 'react';
import type { Severity } from '../../lib/types';

export type AnnouncerPoliteness = 'polite' | 'assertive';
export type AnnouncerListener = (message: string, politeness?: AnnouncerPoliteness) => void;

// Polite screen-reader announcements for alerts and recovery/info notices. Identical messages within DEDUPE_MS
// are dropped and announcements are at least MIN_GAP_MS apart; a burst collapses into one summary sentence.
export const DEDUPE_MS = 30_000;
export const MIN_GAP_MS = 4_000;

export class Announcer {
  private queue: { text: string; politeness: AnnouncerPoliteness }[] = [];
  private readonly recent = new Map<string, number>();
  private lastAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<AnnouncerListener>();

  constructor(private readonly now: () => number = Date.now) {}

  subscribe(listener: AnnouncerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  announce(text: string, severity: Severity = 'info'): void {
    const t = this.now();
    for (const [k, at] of this.recent) if (t - at >= DEDUPE_MS) this.recent.delete(k);
    if (this.recent.has(text)) return;
    this.recent.set(text, t);
    const politeness: AnnouncerPoliteness = severity === 'critical' ? 'assertive' : 'polite';
    this.queue.push({ text, politeness });
    this.pump();
  }

  private pump(): void {
    if (this.timer) return;
    const wait = Math.max(0, this.lastAt + MIN_GAP_MS - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      const q = this.queue;
      this.queue = [];
      if (!q.length) return;
      this.lastAt = this.now();
      const latest = q[q.length - 1];
      const msg = q.length === 1 ? (latest?.text ?? '') : `${q.length} new alerts. Latest: ${latest?.text ?? ''}`;
      const politeness: AnnouncerPoliteness = q.some((item) => item.politeness === 'assertive') ? 'assertive' : 'polite';
      for (const listener of this.listeners) listener(msg, politeness);
    }, wait);
  }
}

export const announcer = new Announcer();
export const announce = (text: string, severity: Severity) => { announcer.announce(text, severity); };

/** Mount once near the root. */
export function LiveAnnouncer() {
  const [message, setMessage] = useState({ text: '', n: 0 });
  useEffect(() => announcer.subscribe((text) => { setMessage((m) => ({ text, n: m.n + 1 })); }), []);
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">
      <span key={message.n}>{message.text}</span>
    </div>
  );
}
