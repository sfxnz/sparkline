// Side-by-side run comparison matrix and parameter diffing.
import type { BenchCompare, BenchRun } from '../../../lib/types';
import { deltaLook, type DeltaLook } from './format';

/** Stable JSON (sorted keys) so two param objects compare by content. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return v === undefined ? 'null' : JSON.stringify(v);
}

const paramsId = (r: BenchRun) => r.params_key || stableJson(r.params);

/** Parameter names whose values differ between runs (empty: directly comparable). Different benches count too. */
export function differingParams(runs: readonly BenchRun[]): string[] {
  if (runs.length < 2) return [];
  const first = runs[0];
  if (!first) return [];
  if (runs.every((r) => r.bench_id === first.bench_id && paramsId(r) === paramsId(first))) return [];
  const names = new Set(runs.flatMap((r) => Object.keys(r.params)));
  const out = [...names].filter((n) => runs.some((r) => stableJson(r.params[n]) !== stableJson(first.params[n])));
  if (runs.some((r) => r.bench_id !== first.bench_id)) out.unshift('benchmark');
  return out.length ? out : ['parameters'];
}

export interface CompareCell {
  runId: string;
  value: number | null;
  /** Vs the first run (null for the first run itself and for missing values). */
  delta: DeltaLook | null;
}

export interface CompareRow {
  key: string;
  label: string;
  unit: string;
  better: 'higher' | 'lower';
  node_id: string | null;
  cells: CompareCell[];
}

/**
 * Metric rows x run columns, each delta against the first run (the reference column). Runs of different
 * benchmarks get no deltas at all; runs with different parameters get deltas but never a regression flag (the
 * console never compares them either).
 */
export function compareMatrix(cmp: BenchCompare, regressionPct: number): CompareRow[] {
  const ids = cmp.runs.map((r) => r.id);
  const mixed = new Set(cmp.runs.map((r) => r.bench_id)).size > 1;
  const comparable = differingParams(cmp.runs).length === 0;
  const ref = ids[0];
  return cmp.metrics.map((m) => {
    const base = ref ? (m.values[ref] ?? null) : null;
    return {
      key: `${m.metric}|${m.node_id ?? ''}`,
      label: m.label,
      unit: m.unit,
      better: m.better,
      node_id: m.node_id,
      cells: ids.map((id, i) => {
        const value = m.values[id] ?? null;
        if (mixed) return { runId: id, value, delta: null };
        return { runId: id, value, delta: i === 0 ? null : deltaLook(value, base, m.better, regressionPct, comparable ? undefined : false, m.unit) };
      }),
    };
  });
}

export const MAX_COMPARE = 4;

/** ids from "?ids=a,b,c": de-duplicated, at most MAX_COMPARE. */
export function parseCompareIds(search: string): string[] {
  const raw = new URLSearchParams(search).get('ids') ?? '';
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, MAX_COMPARE);
}
