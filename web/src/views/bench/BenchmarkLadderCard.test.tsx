import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { benchApi } from '../../lib/api';
import type { BenchRun } from '../../lib/types';
import { useBench } from '../../store/bench';
import BenchmarkCardPage from './BenchmarkCardPage';
import { BenchmarkLadderCard } from './BenchmarkLadderCard';
import { run } from './fixtures';
import { extractLadderCard } from './ladderModel';
import { drawShareCard, LADDER_CARD_W, shareCardDimensions } from './ShareCard';
import { nodeState } from './streams/fixtures';

function recorder() {
  const drawn: { text: string; y: number }[] = [];
  const state: Record<string | symbol, unknown> = { font: '' };
  const px = () => Number(/(\d+)px/.exec(String(state.font))?.[1] ?? 10);
  const ctx = new Proxy(state, {
    get(target, prop) {
      if (prop === 'fillText') return (text: string, _x: number, y: number) => { drawn.push({ text, y }); };
      if (prop === 'measureText') return (text: string) => ({ width: text.length * px() * 0.5 });
      if (prop === 'createRadialGradient' || prop === 'createLinearGradient') return () => ({ addColorStop: () => undefined });
      return target[prop] ?? (() => undefined);
    },
  });
  return { canvas: { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement, drawn };
}

const sampleDecode = (): BenchRun =>
  run({
    id: 'dec-run-1',
    bench_id: 'llm-decode',
    nodes: ['spark1'],
    status: 'succeeded',
    created_ts: 1797897600,
    started_ts: 1797897600,
    finished_ts: 1797897620.6,
    metadata: {
      telemetry_trust: {
        cluster_label: '2x DGX Spark · GB10',
        steady_clocks: true,
        zero_swap: true,
        peak_gpu_temp_c: 74,
        peak_gpu_power_w: 118.5,
        samples: 24,
      },
    },
    node_states: {
      spark1: nodeState({
        node_id: 'spark1',
        status: 'succeeded',
        detail: {
          decode: {
            model: 'deepseek-ai/DeepSeek-V4.1-Flash',
            engine: 'vLLM',
            port: 8000,
            exposure: 'LAN',
            tags: ['vLLM'],
            prompt_type: 'prose',
            max_tokens: 256,
            temperature: 0.7,
            thinking: true,
            warmup_done: true,
            duration_s: 20.6,
            levels: [
              { level: 1, streams_ok: 1, streams_total: 1, aggregate_tok_s: 70.6, stream_tok_s: 70.6, ttft_ms: 53 },
              { level: 2, streams_ok: 2, streams_total: 2, aggregate_tok_s: 111.6, stream_tok_s: 56.3, ttft_ms: 227 },
              { level: 4, streams_ok: 4, streams_total: 4, aggregate_tok_s: 170.6, stream_tok_s: 43.5, ttft_ms: 260, spec_acceptance: 2.31 },
            ],
          },
        },
      }),
    },
  });

describe('BenchmarkLadderCard & ShareCard Option A oscilloscope poster', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useBench.setState({ runs: {} });
    delete document.documentElement.dataset.theme;
  });

  it('renders Option A with asymmetric peak header, oscilloscope meter rows, cursor ticks on non-peak rows, and telemetry rail', () => {
    const card = extractLadderCard(sampleDecode());
    if (!card) throw new Error('expected decode card');
    const { container } = render(<BenchmarkLadderCard card={card} standalone ready />);

    const article = screen.getByRole('article');
    expect(article).toHaveAttribute('data-bench-kind', 'decode');
    expect(article).toHaveAttribute('data-card-ready', 'true');
    expect(screen.getByText('DECODE BENCHMARK')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'deepseek-ai/DeepSeek-V4.1-Flash' })).toBeInTheDocument();
    expect(screen.getByText('2x DGX Spark · GB10')).toBeInTheDocument();
    expect(screen.getByText('COMPLETED')).toBeInTheDocument();
    expect(screen.getByText('PEAK TOK/S')).toBeInTheDocument();
    expect(screen.getByText(':8000 · vLLM · Prose · 256 tok · t=0.7 · thinking on · 20.6s')).toBeInTheDocument();
    // 2 non-peak rows get the 2px leading cursor tick; the 100% peak row skips it so it never collides with the right edge.
    expect(container.querySelectorAll('.spark-meter__cursor')).toHaveLength(2);
    expect(container.querySelectorAll('.spark-meter.is-peak')).toHaveLength(1);
    expect(screen.getByText('Steady clocks')).toBeInTheDocument();
    expect(screen.getByText('0 swap')).toBeInTheDocument();
    expect(screen.getByText('Warmup excluded')).toBeInTheDocument();
    expect(screen.getByText('github.com/sfxnz/sparkline')).toBeInTheDocument();
    expect(screen.getByText('2026-12-22')).toBeInTheDocument();
  });

  it('draws the 2x PNG Option A ShareCard at LADDER_CARD_W with meter rows and rail inside bounds', () => {
    const r = sampleDecode();
    const { canvas, drawn } = recorder();
    const dims = shareCardDimensions(r, undefined);
    expect(dims.width).toBe(LADDER_CARD_W);
    expect(drawShareCard(canvas, r, undefined, 5)).toBe(true);
    expect(canvas.width).toBe(LADDER_CARD_W * 2);
    expect(canvas.height).toBe(dims.height * 2);
    const texts = drawn.map((d) => d.text);
    expect(texts).toContain('DECODE BENCHMARK');
    expect(texts).toContain('deepseek-ai/DeepSeek-V4.1-Flash');
    expect(texts).toContain('PEAK TOK/S');
    expect(texts).toContain('x4');
    expect(texts).toContain('170.6');
    expect(texts).toContain('Steady clocks');
    expect(texts).toContain('github.com/sfxnz/sparkline');
    expect(texts).toContain('2026-12-22');
    for (const d of drawn) {
      expect(d.y).toBeGreaterThan(0);
      expect(d.y).toBeLessThan(dims.height);
    }
  });

  it('BenchmarkCardPage applies ?theme=light, calls only bench endpoints, and sets data-card-ready="true"', async () => {
    const r = sampleDecode();
    const runSpy = vi.spyOn(benchApi, 'run').mockResolvedValue(r);
    const catalogSpy = vi.spyOn(benchApi, 'catalog').mockResolvedValue([]);
    document.documentElement.dataset.theme = 'dark';

    const { hook, searchHook } = memoryLocation({ path: '/benchmarks/runs/dec-run-1/card?theme=light' });
    const { unmount } = render(
      <Router hook={hook} searchHook={searchHook}>
        <BenchmarkCardPage />
      </Router>,
    );

    expect(document.documentElement.dataset.theme).toBe('light');
    await waitFor(() => {
      expect(screen.getByRole('article')).toHaveAttribute('data-card-ready', 'true');
    });
    expect(runSpy).toHaveBeenCalledWith('dec-run-1', expect.any(AbortSignal));
    expect(catalogSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
