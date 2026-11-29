// Catalog grouping, descriptions, availability and impact labels.
import { formatDuration } from '../../../lib/format';
import type { BenchSpec } from '../../../lib/types';

export type Category = BenchSpec['category'];

export const CATEGORY_ORDER: readonly Category[] = ['compute', 'memory', 'cpu', 'interconnect', 'storage', 'inference', 'soak'];
export const CATEGORY_LABEL: Record<Category, string> = {
  compute: 'Compute',
  memory: 'Memory',
  cpu: 'CPU',
  interconnect: 'Interconnect',
  storage: 'Storage',
  inference: 'Inference',
  soak: 'Soak',
};

export function groupCatalog(specs: readonly BenchSpec[]): { category: Category; label: string; specs: BenchSpec[] }[] {
  return CATEGORY_ORDER.map((category) => ({ category, label: CATEGORY_LABEL[category], specs: specs.filter((s) => s.category === category) })).filter(
    (g) => g.specs.length > 0,
  );
}

/** A catalog description as a plain one-sentence summary plus the method that follows it (may be empty). */
export function splitDescription(text: string): { summary: string; method: string } {
  const m = /^(.+?[.!?])\s+([\s\S]+)$/.exec(text.trim());
  return m ? { summary: m[1] ?? '', method: m[2] ?? '' } : { summary: text.trim(), method: '' };
}

/** Nodes a bench can run on now (availability null), in the given order. */
export const runnableNodes = (spec: BenchSpec, order: readonly string[]): string[] =>
  order.filter((id) => id in spec.availability && spec.availability[id] === null);

/** Human estimate: "≈ 3 s", "≈ 45 s", "≈ 2 min", "≈ 1 h 05 min". Whole seconds under a minute (so elapsed +
 * remaining adds up to the total on a short run), coarser above so it never pretends to be precise. */
export function aboutDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(1, seconds);
  const rounded = s < 60 ? Math.round(s) : s < 3600 ? Math.round(s / 60) * 60 : Math.round(s / 300) * 300;
  return `≈ ${formatDuration(rounded)}`;
}

export const IMPACT_LABEL = { low: 'Low', medium: 'Medium', high: 'High' } as const;
