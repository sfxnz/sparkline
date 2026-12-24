import type { CapacityTargets } from '../../lib/prefs';
import type { BenchRun, BenchSpec } from '../../lib/types';
import {
  headlineResults, inferenceClients, inferenceModelLabel, llmLevels, modelledOn, nodeMeta,
  nodesText, paramsSummary, servedModel, signedFormat, unitText,
} from './model';
import { assessCapacity, capacityEvidence } from './streams/capacity';
import { formatTokS, parseDetail, parseLive, recordedLevels } from './streams/model';

/** A client can reach a different model on the same loopback URL. Keep its hardware,
 * measurement and identity together, including when the other client has more results. */
export function shareClient(run: BenchRun, node: string): BenchRun {
  if (run.bench_id !== 'llm-inference' || run.nodes.length <= 1) return run;
  const state = run.node_states?.[node];
  return {
    ...run,
    nodes: [node],
    results: run.results.filter((r) => r.node_id === node),
    metadata: { nodes: { [node]: nodeMeta(run)[node] ?? {} } },
    node_states: state ? { [node]: state } : {},
  };
}

const streams = (n: number) => `${n} ${n === 1 ? 'stream' : 'streams'}`;

/** The card uses the same saved targets and measured levels as the planner. No traffic is sent. */
function capacityLines(run: BenchRun, targets: CapacityTargets, mixed: boolean) {
  const { sweep, concurrency, requests } = run.params;
  const node = run.nodes[0];
  if (mixed) return ['Mixed response models', 'Repeat with one model to measure capacity'];
  if (sweep !== true || concurrency === 1 || !node) return [];
  if (typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || typeof requests !== 'number') {
    return ['Insufficient data to check capacity'];
  }
  const state = run.node_states?.[node];
  const levels = recordedLevels(parseDetail(state?.detail), parseLive(state?.live));
  const { highest, issue, checks } = assessCapacity(levels, llmLevels(concurrency, true), requests, run.status, targets);
  if (issue) return [issue.replace(/\.$/, '')];
  const limits = `Saved targets   ·   First token p95 ≤ ${targets.firstTokenMs} ms   ·   Decode p10 ≥ ${targets.decodeRate} tok/s   ·   Failures ≤ ${targets.failurePct}%`;
  const partial = [...checks.values()].some((c) => c.state === 'unknown');
  if (!highest) return [partial ? 'Insufficient data to confirm a match' : 'No recorded match', limits];
  const notes = capacityEvidence(highest).filter((s) => s !== 'Simulated');
  if (partial) notes.push('Some levels lack data');
  const heading = [`Highest match · ${streams(highest.level)}`, ...notes].join('   ·   ');
  const numbers = [
    highest.out_tok_s === null ? null : `${formatTokS(highest.out_tok_s)} tok/s total`,
    `${highest.ttft_p95_ms} ms p95`,
    `${highest.decode_tok_s_p10} tok/s p10`,
    `${highest.ok}/${highest.requests} succeeded`,
    highest.decode_samples === null ? null : `${highest.decode_samples} decode samples`,
  ];
  return [heading, numbers.filter(Boolean).join('   ·   '), limits];
}

/** A single description for the PNG, its alternative text and the clipboard fallback. */
export function shareSummary(run: BenchRun, spec: BenchSpec | undefined, targets: CapacityTargets) {
  const client = inferenceClients(run)[0];
  const names = nodesText(run.bench_id, run.nodes);
  // Do not export an inference URL or repeat the requested model in a parameter summary.
  const context = client
    ? [client.node, client.engine, client.inconsistent ? client.model : inferenceModelLabel(client)]
    : [names, servedModel(run.results), paramsSummary(spec, run.params, 2)];
  const sub = context.filter(Boolean).join('  ·  ');
  const { prompt_tokens: prompt, max_tokens: output, concurrency, sweep } = run.params;
  const workload = client ? [
    typeof prompt === 'number' ? `~${prompt} in` : null,
    typeof output === 'number' ? `≤${output} out` : null,
    typeof concurrency === 'number' ? `${sweep === true ? 'Up to ' : ''}${streams(concurrency)}` : null,
  ].filter(Boolean).join(' · ') : '';
  const lines = client ? capacityLines(run, targets, client.inconsistent === true) : [];
  const simulated = run.results.some(({ extras: e }) => e.simulated === true || e.completion_tokens_source === 'simulated')
    || Object.values(nodeMeta(run)).some((m) => m.suite_git === 'demo' || m.simulated === true);
  const rates = client ? run.results.filter((r) => r.extras.requests !== undefined) : [];
  const source = simulated ? 'Simulated'
    : rates.some(({ extras: e }) => e.completion_tokens_source === 'estimate' || e.prompt_tokens_source === 'estimate') ? 'Estimated token counts'
      : rates.some((r) => !r.extras.completion_tokens_source) ? 'Token source unknown' : '';
  const heads = headlineResults(run.results, 3).map((r) => {
    const size = r.extras.level;
    return client && r.metric === 'peak_output_tok_s' && typeof size === 'number'
      ? { ...r, label: `Peak output · ${streams(size)}` } : r;
  });
  const metrics = heads.map((r) => {
    const on = modelledOn(r.extras);
    return `${r.label} ${signedFormat(r)(r.value)} ${unitText(r.unit)}${on ? ` (modelled on ${on})` : ''}`;
  });
  const text = [`${spec?.name ?? run.bench_id} on ${client ? sub : names}`, source, workload, ...lines, metrics.join(', ')].filter(Boolean).join('. ');
  return { sub, source, workload, lines, heads, text };
}
