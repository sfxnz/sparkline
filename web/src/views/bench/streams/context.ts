import type { BenchRun } from '../../../lib/types';
import { inferenceClients, llmLevels, obj } from '../model';
import { parseLevels, type LevelStats } from './model';

const tokens = (n: number) => n.toLocaleString('en-US');

/** Use the longest prompt across successful requests. This is a gap to a per-request
 * limit before generation, never a claim that the server reserved enough cache. */
function contextLines(rows: LevelStats[], mixedModels: boolean): string[] | null {
  const successful = rows.filter((r) => r.ok);
  const first = successful[0];
  if (!first || !successful.some((r) => r.prompt_tokens_source || r.served_context_tokens)) return null;
  if (mixedModels) return ['Context unknown across different response models'];

  const simulated = successful.some((r) => r.prompt_tokens_source === 'simulated');
  const prefix = simulated ? 'Simulated · ' : '';
  const limit = first.served_context_tokens;
  const cap = limit && rows.every((r) => r.served_context_tokens === limit) ? limit : null;
  const server = cap ? `Server limit ${tokens(cap)} per request` : 'Server limit unknown';
  let shortest = Infinity;
  let longest = 0;
  for (const r of successful) {
    const { prompt_tokens_min: min, prompt_tokens_max: max } = r;
    if (!min || !max || r.prompt_tokens_source !== first.prompt_tokens_source || (r.ok === 1 && min !== max)) {
      return [`${prefix}Prompt range unknown`, server];
    }
    shortest = Math.min(shortest, min);
    longest = Math.max(longest, max);
  }
  const range = shortest === longest ? tokens(longest) : `${tokens(shortest)}–${tokens(longest)}`;
  const label = rows.some((r) => r.failed) ? 'Successful prompts' : 'Prompts';
  const lines = [`${prefix}${label} ${range} tokens`, server];
  if (cap) {
    lines.push(longest > cap ? 'Prompt exceeds reported limit' : `${tokens(cap - longest)} tokens to the limit after the longest prompt. Shared cache unverified.`);
  }
  return lines;
}

/** Each benchmark client may have a separate server. Reject incomplete sweeps, including
 * duplicate and malformed levels that the chart parser would otherwise skip. */
export function recordedContexts(run: BenchRun, compact?: Record<string, unknown[]>) {
  const { concurrency, requests, sweep } = run.params;
  if (run.status !== 'succeeded' || run.bench_id !== 'llm-inference' ||
      typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || concurrency < 1 ||
      typeof requests !== 'number' || !Number.isSafeInteger(requests) || requests < 1) return [];
  const planned = llmLevels(concurrency, sweep === true);
  const clients = inferenceClients(run).map(({ node, inconsistent }) => {
    const raw = compact ? compact[node] : obj(run.node_states?.[node]?.detail?.llm)?.levels;
    const rows = parseLevels(raw);
    const complete = Array.isArray(raw) && rows.length === raw.length && rows.length === planned.length &&
      rows.every(({ level, requests: n, ok, failed }, i) =>
        level === planned[i] && n === Math.max(requests, level) &&
        ok !== null && failed !== null && Number.isSafeInteger(ok) && Number.isSafeInteger(failed) &&
        ok >= 0 && failed >= 0 && ok + failed === n);
    return { node, lines: complete ? contextLines(rows, inconsistent === true) : null };
  });
  return clients.some((c) => c.lines) ? clients : [];
}
