import { describe, expect, it } from 'vitest';
import { result } from '../fixtures';
import { recordedContexts } from './context';
import { llmRun } from './fixtures';
import { parseLevels } from './model';

const run = llmRun({ status: 'succeeded', params: { sweep: true, concurrency: 2, requests: 2 } });
const one = {
  level: 1, requests: 2, ok: 2, failed: 0, prompt_tokens_source: 'usage',
  prompt_tokens_min: 122884, prompt_tokens_max: 122890, served_context_tokens: 131072,
};
const two = { ...one, level: 2, prompt_tokens_min: 122880, prompt_tokens_max: 122885 };
const context = (...levels: unknown[]) => recordedContexts(run, { spark1: levels })[0]?.lines?.join(' · ');

describe('recorded request context', () => {
  it('uses every successful level and the actual longest prompt across the sweep', () => {
    expect(context(two, one)).toBe('Prompts 122,880–122,890 tokens · Server limit 131,072 per request · 8,182 tokens to the limit after the longest prompt. Shared cache unverified.');
    const failed = { ...two, ok: 0, failed: 2, prompt_tokens_source: 'estimate' };
    expect(context(one, failed)).toContain('122,884–122,890 tokens');
    expect(context(one, { ...two, served_context_tokens: 262144 })).toContain('Server limit unknown');
    expect(context(one, { ...two, prompt_tokens_max: 131073 })).toContain('Prompt exceeds reported limit');
    expect(context(one, { ...two, prompt_tokens_max: 131072 })).toContain(' · 0 tokens to the limit');
  });

  it('does not infer a window from requested input, aggregate token counts, or the first response', () => {
    const old = { requests: 2, ok: 2, failed: 0, prompt_tokens: 245760 };
    expect(context({ ...old, level: 1 }, { ...old, level: 2 })).toBeUndefined();
    for (const source of ['mixed', 'estimate', 'simulated', 'invalid', undefined]) {
      expect(context(one, { ...two, prompt_tokens_source: source })).toContain('Prompt range unknown · Server limit 131,072 per request');
    }
    const mixed = { ...run, results: [result({ node_id: 'spark1', metric: 'decode_tok_s', value: 10, extras: { model: 'foo', response_model_inconsistent: true } })] };
    expect(recordedContexts(mixed, { spark1: [one, two] })[0]?.lines).toEqual(['Context unknown across different response models']);
  });

  it('requires positive integer counts, ordered bounds and a recognized source', () => {
    for (const bad of [0, -1, true, '10', 3.5, NaN, Infinity, null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseLevels([{ ...one, prompt_tokens_min: bad, served_context_tokens: bad }])[0]).toMatchObject({
        prompt_tokens_min: null, prompt_tokens_max: null, served_context_tokens: null,
      });
      expect(context(one, { ...two, prompt_tokens_max: bad })).toContain('Prompt range unknown');
    }
    expect(context(one, { ...two, prompt_tokens_min: 122886 })).toContain('Prompt range unknown');
    expect(parseLevels([{ ...one, prompt_tokens_source: 'unexpected' }])[0]).toMatchObject({
      prompt_tokens_source: null, prompt_tokens_min: null, prompt_tokens_max: null,
    });
  });

  it('suppresses stale, incomplete and duplicate level summaries', () => {
    for (const levels of [[one], [one, one, two], [one, two, null], [one, { ...two, ok: 1 }], [one, { ...two, level: 4 }]]) {
      expect(context(...levels)).toBeUndefined();
    }
    expect(recordedContexts({ ...run, status: 'cancelled' }, { spark1: [one, two] })).toEqual([]);
  });
});
