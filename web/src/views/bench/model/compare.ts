// Side-by-side run comparison matrix and parameter diffing.
import type { BenchCompare, BenchCompareMetric, BenchRun } from '../../../lib/types';
import { deltaLook, type DeltaLook } from './format';
import { isObj, num, str } from './json';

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

/** Parameter names whose values differ between runs. Effective keys include the resolved inference model. */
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

/** Count each request once, including levels with no successful measurement in the planned total. */
export function inferenceCoverageText(run: Pick<BenchRun, 'bench_id' | 'metadata'>): string | null {
  const counts = run.metadata.inference_coverage;
  if (run.bench_id !== 'llm-inference' || !isObj(counts)) return null;
  const ok = num(counts.successful);
  const planned = num(counts.planned);
  if (ok === null || planned === null || !Number.isSafeInteger(ok) || !Number.isSafeInteger(planned) || planned <= 0 || ok < 0 || ok > planned) return null;
  return `${ok} of ${planned} ${planned === 1 ? 'request' : 'requests'} succeeded`;
}

/** A short revision like the one the operator confirmed when starting a managed recipe. */
export function inferenceRecipeText(run: Pick<BenchRun, 'bench_id' | 'metadata'>, node?: string): string | null {
  const recipes = run.metadata.recipes;
  const recipe = node && isObj(recipes) ? recipes[node] : run.metadata.recipe;
  if (run.bench_id !== 'llm-inference' || !isObj(recipe)) return null;
  const owner = str(recipe.owner);
  const repo = str(recipe.repo);
  const sha = str(recipe.sha);
  return owner && repo && sha ? `${owner}/${repo}@${sha.slice(0, 7)}` : null;
}

/** One decision for both the comparison banner and all metric cells. The console checks measured identity,
 * method and coverage, which cannot be inferred from the requested parameters alone. */
export function comparisonContext(cmp: BenchCompare) {
  const differ = differingParams(cmp.runs);
  const mixed = new Set(cmp.runs.map((r) => r.bench_id)).size > 1;
  const issues = new Set(cmp.comparison_issues);
  if (cmp.runs.some((r) => r.status !== 'succeeded')) issues.add('Some runs did not finish successfully.');
  const crossNode = cmp.runs.every((r) => r.bench_id === 'llm-inference' && r.nodes.length === 1)
    && new Set(cmp.runs.map((r) => r.nodes[0])).size > 1;
  if (crossNode) issues.add('Runs use different benchmark nodes.');
  if (!cmp.comparison_issues && cmp.runs.some((r) => r.bench_id === 'llm-inference')) {
    issues.add('This console could not verify the served models and request coverage.');
  }
  return { mixed, differ, issues: [...issues], crossNode, comparable: !mixed && !differ.length && !issues.size };
}

/** The API keys every metric by node. For inference, the column already identifies the sole client.
 * Align its measurements with other clients for reference, preserving missing values and distinct units. */
function alignClients(cmp: BenchCompare): BenchCompareMetric[] {
  const metrics = new Map<string, BenchCompareMetric>();
  for (const row of cmp.metrics) {
    if (row.node_id === null) return cmp.metrics;
    const key = JSON.stringify([row.metric, row.label, row.unit, row.better]);
    const target: BenchCompareMetric = metrics.get(key) ?? { ...row, node_id: null, values: {} };
    for (const run of cmp.runs) {
      if (run.nodes[0] === row.node_id) target.values[run.id] = row.values[run.id] ?? null;
    }
    metrics.set(key, target);
  }
  return [...metrics.values()];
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
export function compareMatrix(cmp: BenchCompare, regressionPct: number, { mixed, comparable, crossNode } = comparisonContext(cmp)): CompareRow[] {
  const ids = cmp.runs.map((r) => r.id);
  const ref = ids[0];
  const metrics = crossNode ? alignClients(cmp) : cmp.metrics;
  return metrics.map((m) => {
    const base = ref ? (m.values[ref] ?? null) : null;
    return {
      key: JSON.stringify([m.metric, m.label, m.node_id, m.unit, m.better]),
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
