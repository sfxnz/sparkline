import { llmLevels, type FormValues, type ParamValues } from './model/params';

export const QUICK_REQUESTS = 8;
export const VALIDATION_REQUESTS = 128;
export const VALIDATION_MIN = 100;

/** UI shortcuts only. The agent and the baseline key see the same parameters as a hand-edited run. */
export const WORKLOADS = [
  { id: 'chat', label: 'Interactive chat', prompt_tokens: 512, max_tokens: 128, concurrency: 8 },
  { id: 'coding', label: 'Short code prompt', prompt_tokens: 4096, max_tokens: 512, concurrency: 4 },
  { id: 'long', label: 'Long context', prompt_tokens: 16384, max_tokens: 128, concurrency: 4 },
  { id: 'batch', label: 'Batch', prompt_tokens: 512, max_tokens: 256, concurrency: 32 },
] as const;

export function workloadFields(w: (typeof WORKLOADS)[number]): FormValues {
  return {
    prompt_tokens: String(w.prompt_tokens),
    max_tokens: String(w.max_tokens),
    concurrency: String(w.concurrency),
    sweep: true,
  };
}

// Config forms store typed strings. Saved runs store the same quantities as numbers.
const matches = (value: unknown, n: number) => value === n || value === String(n);

/** Never label custom settings as a preset on the form or in history. */
export function workloadFor(values: Record<string, unknown>) {
  if (values.sweep !== true) return undefined;
  return WORKLOADS.find((w) => matches(values.prompt_tokens, w.prompt_tokens)
    && matches(values.max_tokens, w.max_tokens) && matches(values.concurrency, w.concurrency));
}

export function runModeFor(requests: unknown) {
  if (matches(requests, QUICK_REQUESTS)) return 'Quick estimate';
  if (matches(requests, VALIDATION_REQUESTS)) return 'Validation';
  return null;
}

/** Each level sends at least one full wave. These counts exclude the /v1/models lookup. */
export function requestPlan(values: ParamValues) {
  const { requests, concurrency, sweep, prompt_tokens, max_tokens } = values;
  if (typeof requests !== 'number' || typeof concurrency !== 'number' || typeof sweep !== 'boolean'
      || typeof prompt_tokens !== 'number' || typeof max_tokens !== 'number') return null;
  const levels = llmLevels(concurrency, sweep);
  const counts = levels.map((level) => Math.max(requests, level));
  const total = counts.reduce((sum, count) => sum + count, 0);
  return {
    levels,
    total,
    maxOutput: total * max_tokens,
    prompt: prompt_tokens,
    output: max_tokens,
    extraWave: concurrency > requests,
    limited: counts.some((n) => n < VALIDATION_MIN),
  };
}
