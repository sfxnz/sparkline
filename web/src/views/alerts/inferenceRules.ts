import { paths } from '../../app/routes';
import type { AlertRule } from '../../lib/types';

export function eventNodeHref(node: string, metric: string | null) {
  return paths.node(node) + (metric?.startsWith('llm.') ? '#model-servers' : '');
}

/** Separate parameters from Timeline filters. A port is always on one specific node. */
export function inferenceAlertsHref(node: string, port: number, firstTokenMs?: number): string {
  const q = new URLSearchParams({ alertNode: node, alertPort: String(port) });
  if (firstTokenMs !== undefined) q.set('firstTokenMs', String(firstTokenMs));
  return `${paths.alerts}?${q.toString()}`;
}

export interface Scope {
  node: string | null;
  port: number | null;
}

/** Never turn a malformed scoped URL into a cluster-wide rule. A link itself never creates a rule. */
export function inferenceLink(search: string) {
  const q = new URLSearchParams(search);
  if (!q.has('alertNode') && !q.has('alertPort')) return null;
  const node = q.get('alertNode');
  const rawPort = q.get('alertPort') ?? '';
  const port = Number(rawPort);
  const valid = node && /^\d{1,5}$/.test(rawPort) && port >= 1 && port <= 65535;
  const ms = Number(q.get('firstTokenMs'));
  return {
    scope: valid ? { node, port } : null,
    firstTokenMs: ms >= 1 && ms <= 600_000 ? ms : null,
  };
}

export const INFERENCE_RULES = [
  { field: 'ttft_p95_s', label: 'First token, p95', name: 'Slow first token (p95)', for_s: 15 },
  { field: 'waiting', label: 'Queue depth', name: 'Requests waiting', for_s: 30 },
  { field: 'failures_per_s', label: 'Failure rate', name: 'Failed requests', for_s: 0 },
] as const;
export type InferenceRule = (typeof INFERENCE_RULES)[number];

export function inferenceMetric(metric: string | null) {
  const match = /^llm\.(\*|\d+)\.([^.]*)$/.exec(metric ?? '');
  const spec = match && INFERENCE_RULES.find((r) => r.field === match[2]);
  return spec ? { ...spec, port: match[1] } : null;
}

export function matchingRule(rules: readonly AlertRule[], spec: InferenceRule, scope: Scope) {
  return rules.find((r) =>
    r.kind === 'threshold' &&
    r.metric === `llm.${scope.port ?? '*'}.${spec.field}` &&
    (scope.node === null ? r.nodes === null : r.nodes?.length === 1 && r.nodes[0] === scope.node));
}

export function newInferenceRule(spec: InferenceRule, scope: Scope, firstTokenMs: number, reserved: readonly AlertRule[]): AlertRule {
  const { node, port } = scope;
  const base = `llm_${spec.field}_${port ?? 'all'}`;
  const ids = new Set(reserved.map((rule) => rule.id));
  let id = base;
  for (let i = 2; ids.has(id); i++) id = `${base}_${i}`;
  return {
    id, name: spec.name, kind: 'threshold', enabled: true, severity: 'warning',
    metric: `llm.${port ?? '*'}.${spec.field}`, op: '>', nodes: node === null ? null : [node],
    threshold: spec.field === 'ttft_p95_s' ? firstTokenMs / 1000 : 0, for_s: spec.for_s,
  };
}
