import { describe, expect, it } from 'vitest';
import type { BenchRun } from '../../lib/types';
import { LLM, result, run } from './fixtures';
import { CARD_H, drawShareCard } from './ShareCard';
import { shareClient, shareSummary } from './shareSummary';
import { DEFAULT_CAPACITY_TARGETS as targets } from './streams/capacityTargets';
import { nodeState } from './streams/fixtures';

const UI_FONT_CHAR_EM = 0.5;

function recorder() {
  const drawn: { text: string; y: number }[] = [];
  const state: Record<string | symbol, unknown> = { font: '' };
  const px = () => Number(/(\d+)px/.exec(String(state.font))?.[1] ?? 10);
  const ctx = new Proxy(state, {
    get: (t, k) => {
      if (k === 'fillText') return (text: string, _x: number, y: number) => drawn.push({ text, y });
      if (k === 'measureText') return (text: string) => ({ width: text.length * px() * UI_FONT_CHAR_EM });
      if (k === 'createRadialGradient') return () => ({ addColorStop: () => undefined });
      return k in t ? t[k] : () => undefined;
    },
    set: (t, k, v) => {
      t[k] = v;
      return true;
    },
  });
  return { canvas: { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement, drawn };
}

const llm = (node: string, gpu: string, extras: Record<string, unknown>): BenchRun =>
  run({
    id: '0123abcd-run',
    bench_id: 'llm-inference',
    nodes: [node],
    metadata: { nodes: { [node]: { gpu_name: gpu, driver: '580.95.05', cuda: '13.0', ...extras } } },
    results: [result({ metric: 'decode_tok_s', label: 'Decode tokens/s per request', value: 46.5, unit: 'tok/s', node_id: node, extras: { headline: true, ...extras } })],
  });

const NOTE = 'For ws1, figures marked † are modelled on GB10, not measured.';

describe('share card footer', () => {
  it('keeps the environment line beside a modelled note, each whole and on its own line inside the card', () => {
    const { canvas, drawn } = recorder();
    drawShareCard(canvas, llm('ws1', 'NVIDIA RTX 6000 Ada Generation', { modelled_on: 'GB10' }), undefined, 5);
    const env = drawn.find((d) => d.text === 'Client NVIDIA RTX 6000 Ada Generation  ·  Driver 580.95.05  ·  CUDA 13.0');
    const note = drawn.find((d) => d.text === NOTE);
    expect(env).toBeDefined();
    expect(note).toBeDefined();
    expect(Math.abs((note?.y ?? 0) - (env?.y ?? 0))).toBeGreaterThanOrEqual(16);
    expect(Math.max(note?.y ?? 0, env?.y ?? 0)).toBeLessThanOrEqual(CARD_H - 28);
  });

  it('identifies the benchmark client without claiming to know which GPU served the model', () => {
    const { canvas, drawn } = recorder();
    drawShareCard(canvas, llm('spark1', 'NVIDIA GB10', {}), undefined, 5);
    expect(drawn.filter((d) => d.y === 306).map((d) => d.text)).toEqual(['Client NVIDIA GB10  ·  Driver 580.95.05  ·  CUDA 13.0', 'Run 0123abcd']);
    expect(drawn.some((d) => d.text.includes('modelled') || d.text.includes('†'))).toBe(false);
  });

  it('marks simulated output on the image, names the model once and omits the server URL', () => {
    const { canvas, drawn } = recorder();
    const test = llm('spark1', 'NVIDIA GB10', { model: 'acme-chat', engine: 'vLLM', simulated: true });
    test.params = { model: 'acme-chat', base_url: 'http://127.0.0.1:8001', stream: true };
    drawShareCard(canvas, test, LLM, 5);
    const text = drawn.map((d) => d.text).join(' ');
    expect(text).toContain('Simulated');
    expect(text.match(/acme-chat/g)).toHaveLength(1);
    expect(text).not.toContain('127.0.0.1');
  });
});

describe('inference share cards', () => {
  const base = llm('spark1', 'GB10', { model: 'chat', engine: 'vLLM', response_model: 'revision-a', requests: 8, completion_tokens_source: 'usage' });
  const level = { level: 1, ok: 8, failed: 0, requests: 8, decode_samples: 7, out_tok_s: 45, ttft_p95_ms: 300, decode_tok_s_p10: 28, completion_tokens_source: 'usage' };
  const two = { ...level, level: 2, out_tok_s: 55, ttft_p95_ms: 805 };
  const sweep: BenchRun = {
    ...base,
    params: { sweep: true, concurrency: 2, requests: 8, model: 'chat', base_url: 'http://127.0.0.1:8000' },
    node_states: { spark1: nodeState({ status: 'succeeded', detail: { llm: { levels: [level, two] } } }) },
  };

  it('checks saved targets and shows the same evidence on the image and in the accessible summary', () => {
    const { canvas, drawn } = recorder();
    const content = shareSummary(sweep, LLM, targets);
    drawShareCard(canvas, sweep, LLM, 5, content);
    expect(content.text).toContain('revision-a (requested chat)');
    expect(content.text).not.toContain('127.0.0.1');
    expect(content.text).toContain('Highest match · 1 stream');
    expect(content.text).toContain('Quick estimate');
    expect(content.text).toContain('8/8 succeeded');
    expect(content.text).toContain('7 decode samples');
    expect(content.text).toContain('First token p95 ≤ 750 ms');
    for (const line of content.lines) expect(drawn.some((d) => d.text === line)).toBe(true);
    expect(canvas.height).toBeGreaterThan(CARD_H * 2);
    expect(shareSummary(sweep, LLM, { ...targets, firstTokenMs: 850 }).text).toContain('Highest match · 2 streams');
    expect(shareSummary(sweep, LLM, { ...targets, failurePct: 2, decodeRate: 35 }).text).toContain('No recorded match');
  });

  it('withholds a capacity verdict for an incomplete sweep or a changing model', () => {
    const broken = shareSummary({ ...sweep, node_states: {} }, LLM, targets);
    expect(broken.text).toContain('complete, successful sweep');
    const mixed = shareSummary({ ...sweep, results: llm('spark1', 'GB10', { model: 'chat', response_model_inconsistent: true }).results }, LLM, targets);
    expect(mixed.text).toContain('Mixed response models');
    expect(mixed.text).not.toContain('Highest match');
  });

  it('scopes the measurements, provenance and hardware to the chosen benchmark client', () => {
    const other = llm('spark2', 'GPU B', { model: 'b', requests: 8, completion_tokens_source: 'estimate' });
    const both = { ...sweep, nodes: ['spark1', 'spark2'], results: [...base.results, ...other.results],
      metadata: { nodes: { spark1: { gpu_name: 'GB10', driver: '580' }, spark2: { gpu_name: 'GPU B' } } } };
    const selected = shareClient(both, 'spark2');
    const content = shareSummary(selected, LLM, targets);
    expect(content.text).toContain('spark2  ·  b');
    expect(content.text).toContain('Estimated token counts');
    expect(content.text).not.toMatch(/spark1|revision-a|Highest match/);
    const { canvas, drawn } = recorder();
    drawShareCard(canvas, selected, LLM, 5, content);
    expect(drawn.map((d) => d.text)).toContain('Client GPU B');
    expect(shareSummary(shareClient(both, 'spark1'), LLM, targets).text).not.toMatch(/spark2|Estimated token counts/);
  });

  it('labels the peak level and keeps unknown token sources distinct from simulated data', () => {
    const peak = result({ metric: 'peak_output_tok_s', label: 'Peak output tokens/s', unit: 'tok/s', value: 55, extras: { level: 2, requests: 8 } });
    const content = shareSummary({ ...sweep, results: [peak] }, LLM, targets);
    expect(content.text).toContain('Peak output · 2 streams');
    expect(content.text).toContain('Token source unknown');
    expect(content.text).not.toContain('Simulated');
    expect(shareSummary({ ...sweep, results: [{ ...peak, extras: { completion_tokens_source: 'simulated' } }] }, LLM, targets).text).toContain('Simulated');
  });
});
