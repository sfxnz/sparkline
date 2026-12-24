import { describe, expect, it } from 'vitest';
import type { BenchRun } from '../../lib/types';
import { run } from './fixtures';
import {
  extractLadderCard,
  formatDurationCompact,
  formatTtft,
  isLadderBench,
  ladderNodes,
  parseDecodeDetail,
  parsePrefillDetail,
  parseTelemetryTrust,
} from './ladderModel';
import { nodeState } from './streams/fixtures';

const decodeRun = (overrides: Partial<BenchRun> = {}): BenchRun =>
  run({
    id: 'decode-001',
    bench_id: 'llm-decode',
    nodes: ['spark1'],
    status: 'succeeded',
    created_ts: 1797897600, // 2026-12-22T00:00:00Z
    started_ts: 1797897600,
    finished_ts: 1797897620.6,
    params: { base_url: 'http://192.168.1.50:8000', prompt_type: 'prose', max_tokens: 256 },
    metadata: {
      telemetry_trust: {
        cluster_label: '2x DGX Spark · GB10',
        steady_clocks: true,
        zero_swap: true,
        peak_gpu_temp_c: 74.2,
        peak_gpu_power_w: 118.5,
        samples: 42,
      },
      nodes: { spark1: { gpu_name: 'NVIDIA GB10' } },
    },
    node_states: {
      spark1: nodeState({
        node_id: 'spark1',
        status: 'succeeded',
        detail: {
          decode: {
            model: 'deepseek-ai/DeepSeek-V4.1-Flash',
            requested_model: '',
            engine: 'vLLM',
            port: 8000,
            exposure: 'LAN',
            tags: ['vLLM', '2x DGX Spark · GB10', 'MTP'],
            prompt_type: 'prose',
            max_tokens: 256,
            temperature: 0.7,
            thinking: true,
            fill_to_max: false,
            warmup_done: true,
            duration_s: 20.6,
            levels: [
              { level: 4, streams_ok: 4, streams_total: 4, aggregate_tok_s: 170.6, stream_tok_s: 43.5, ttft_ms: 260, spec_acceptance: 2.18 },
              { level: 1, streams_ok: 1, streams_total: 1, aggregate_tok_s: 70.6, stream_tok_s: 70.6, ttft_ms: 53, spec_acceptance: 2.34 },
              { level: 2, streams_ok: 2, streams_total: 2, aggregate_tok_s: 111.6, stream_tok_s: 56.3, ttft_ms: 227, spec_acceptance: 2.25 },
            ],
          },
        },
      }),
    },
    ...overrides,
  });

const prefillRun = (overrides: Partial<BenchRun> = {}): BenchRun =>
  run({
    id: 'prefill-001',
    bench_id: 'llm-prefill',
    nodes: ['spark1'],
    status: 'succeeded',
    created_ts: 1797897600,
    started_ts: 1797897600,
    finished_ts: 1797897802,
    params: { base_url: 'http://192.168.1.50:8000' },
    metadata: {
      telemetry_trust: {
        cluster_label: '2x DGX Spark · GB10',
        steady_clocks: true,
        zero_swap: true,
        peak_gpu_temp_c: 76.0,
        peak_gpu_power_w: 121.0,
        samples: 200,
      },
      nodes: { spark1: { gpu_name: 'NVIDIA GB10' } },
    },
    node_states: {
      spark1: nodeState({
        node_id: 'spark1',
        status: 'succeeded',
        detail: {
          prefill: {
            model: 'meta-models/Example-30B',
            requested_model: '',
            engine: 'vLLM',
            port: 8888,
            exposure: 'LAN',
            tags: ['vLLM', 'FP8'],
            max_model_len: 131072,
            overhead_ms: 18.4,
            warmup_done: true,
            duration_s: 202.0,
            timing_source: 'overhead_adjusted',
            skipped_contexts: ['256k'],
            levels: [
              { context: '4k', target_tokens: 4096, prompt_tokens: 4269, cached_tokens: 0, cache_hit: false, prefill_tok_s: 5390.4, ttft_ms: 914, timing_source: 'overhead_adjusted', ok: true, error: null },
              { context: '8k', target_tokens: 8192, prompt_tokens: 8363, cached_tokens: 8000, cache_hit: true, prefill_tok_s: 42000.0, ttft_ms: 210, timing_source: 'overhead_adjusted', ok: true, error: null },
              { context: '16k', target_tokens: 16384, prompt_tokens: 16553, cached_tokens: 0, cache_hit: false, prefill_tok_s: 5262.2, ttft_ms: 3270, timing_source: 'overhead_adjusted', ok: true, error: null },
            ],
          },
        },
      }),
    },
    ...overrides,
  });

describe('ladderModel helpers', () => {
  it('formats durations and TTFT cleanly across ms/s/min scales', () => {
    expect(formatTtft(53)).toBe('53ms');
    expect(formatTtft(914.4)).toBe('914ms');
    expect(formatTtft(1690)).toBe('1.69s');
    expect(formatTtft(72970)).toBe('72.97s');
    expect(formatDurationCompact(20.6)).toBe('20.6s');
    expect(formatDurationCompact(202)).toBe('3m 22s');
    expect(isLadderBench('llm-decode')).toBe(true);
    expect(isLadderBench('llm-prefill')).toBe(true);
    expect(isLadderBench('llm-inference')).toBe(false);
  });

  it('extracts sorted decode meter rows, micro-sparkline, peak readout, telemetry rail, and never leaks endpoint URLs', () => {
    const r = decodeRun();
    const card = extractLadderCard(r);
    expect(card).not.toBeNull();
    expect(card?.kind).toBe('decode');
    expect(card?.categoryLabel).toBe('DECODE BENCHMARK');
    expect(card?.modelName).toBe('deepseek-ai/DeepSeek-V4.1-Flash');
    expect(card?.clusterLabel).toBe('2x DGX Spark · GB10');
    expect(card?.statusLabel).toBe('COMPLETED');
    expect(card?.peakText).toBe('170.6');
    expect(card?.peakCaption).toBe('PEAK TOK/S');
    expect(card?.metaLine).toBe(':8000 · vLLM · Prose · 256 tok · t=0.7 · thinking on · 20.6s');
    expect(card?.metaLine).not.toContain('192.168.1.50');
    expect(card?.summaryText).not.toContain('192.168.1.50');

    expect(card?.columns).toEqual(['LOAD', 'AGGREGATE', 'STREAM']);
    expect(card?.sparkPoints).toHaveLength(3);
    expect(card?.sparkPoints[2]).toBe(1);
    expect(card?.rows.map((row) => row.step)).toEqual(['x1', 'x2', 'x4']);
    expect(card?.rows[0]?.subline).toBe('TTFT 53ms · 1/1 · 2.34x acc');
    expect(card?.rows[0]?.barRatio).toBeCloseTo(70.6 / 170.6, 4);
    expect(card?.rows[2]?.isPeak).toBe(true);
    expect(card?.rows[2]?.barRatio).toBeCloseTo(1, 5);
    expect(card?.rows[2]?.secondaryText).toBe('43.5');
    expect(card?.rows[2]?.secondaryUnit).toBe('tok/s');

    expect(card?.rail.map((item) => item.label)).toEqual([
      'Steady clocks',
      '0 swap',
      'Peak 74°C · 119W',
      'Warmup excluded',
    ]);
    expect(card?.dateIso).toBe('2026-12-22');
  });

  it('excludes prefill cache hits from micro-sparkline, meter ratios and peak, and flags them as CACHE HIT', () => {
    const r = prefillRun();
    const card = extractLadderCard(r);
    expect(card).not.toBeNull();
    expect(card?.kind).toBe('prefill');
    expect(card?.categoryLabel).toBe('PREFILL BENCHMARK');
    expect(card?.columns).toEqual(['CONTEXT', 'PREFILL', 'TTFT']);
    expect(card?.metaLine).toContain('4k → 16k ctx');
    expect(card?.metaLine).toContain('capped 131,072');
    expect(card?.peakText).toBe('5,390');
    expect(card?.sparkPoints).toHaveLength(2);

    // The 8k cache-hit row had raw prefill_tok_s=42000, which MUST be excluded from peak & bar scaling.
    const row4k = card?.rows[0];
    const row8k = card?.rows[1];
    const row16k = card?.rows[2];
    expect(row4k?.isPeak).toBe(true);
    expect(row4k?.barRatio).toBeCloseTo(1, 5);
    expect(row4k?.primaryText).toBe('5,390.4');
    expect(row4k?.subline).toBe('4,269 tokens · 0 cached');
    expect(row4k?.secondaryText).toBe('914ms');

    expect(row8k?.state).toBe('excluded');
    expect(row8k?.primaryValue).toBeNull();
    expect(row8k?.primaryText).toBe('CACHE HIT');
    expect(row8k?.primaryUnit).toBe('');
    expect(row8k?.barRatio).toBe(0);
    expect(row8k?.isPeak).toBe(false);
    expect(row8k?.subline).toBe('8,363 tokens · 8,000 cached · excluded');

    expect(row16k?.barRatio).toBeCloseTo(5262.2 / 5390.4, 4);
    expect(row16k?.secondaryText).toBe('3.27s');

    expect(card?.rail.some((item) => item.label === '1 cache hit excluded' && item.tone === 'warn')).toBe(true);
  });

  it('falls back to live snapshots while running and parses telemetry trust safely', () => {
    const liveOnly = decodeRun({
      status: 'running',
      node_states: {
        spark1: nodeState({
          node_id: 'spark1',
          status: 'running',
          detail: {},
          live: {
            decode: {
              model: 'org/live-model',
              engine: 'vLLM',
              port: 8000,
              temperature: 0.7,
              thinking: true,
              current_level: 2,
              levels: [
                { level: 1, streams_ok: 1, streams_total: 1, aggregate_tok_s: 64.2, stream_tok_s: 64.2, ttft_ms: 48 },
              ],
            },
          },
        }),
      },
    });
    expect(ladderNodes(liveOnly)).toEqual(['spark1']);
    const card = extractLadderCard(liveOnly);
    expect(card?.statusLabel).toBe('RUNNING');
    expect(card?.metaLine).toContain('Prose · t=0.7 · thinking on');
    expect(card?.rows).toHaveLength(1);
    expect(parseDecodeDetail(null)).toBeNull();
    expect(parsePrefillDetail({})).toBeNull();
    expect(parseTelemetryTrust(liveOnly)?.samples).toBe(42);
  });
});
