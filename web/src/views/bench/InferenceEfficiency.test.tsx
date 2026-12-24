import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BenchResult, BenchRun } from '../../lib/types';
import { result } from './fixtures';
import { InferenceEfficiency } from './InferenceEfficiency';
import { llmRun } from './streams/fixtures';

const measurement = result({
  metric: 'output_tok_per_joule',
  unit: 'tok/J',
  value: 2.5,
  extras: {
    method: 'gpu_power_trapezoid_v1',
    power_scope: 'gpu_rail',
    duration_s: 10,
    samples: 12,
    energy_j: 400,
    completion_tokens: 1000,
    completion_tokens_source: 'usage',
  },
});

function show(patch: Partial<BenchRun> = {}, row: BenchResult = measurement) {
  return render(<InferenceEfficiency run={llmRun({ status: 'succeeded', results: [row], ...patch })} />);
}

describe('inference efficiency', () => {
  it('names the scope, estimate, source and sample window', () => {
    show();
    const panel = screen.getByRole('region', { name: 'GPU rail efficiency' });
    expect(panel).toHaveTextContent('spark1 · 12 power samples over 10.0 s');
    expect(panel).toHaveTextContent('2.50 tok/J');
    expect(panel).toHaveTextContent('Output tokens1,000');
    expect(panel).toHaveTextContent('400 J');
    expect(panel).toHaveTextContent('any other GPU activity');
    expect(panel).toHaveTextContent('excludes the rest of the system');
  });

  it.each<Partial<BenchRun>>([
    { bench_id: 'llm-showcase' },
    { status: 'running' },
    { status: 'failed' },
    { status: 'cancelled' },
    { nodes: ['spark2'] },
    { nodes: ['spark1', 'spark2'] },
    { results: [], series: { 'telemetry.spark1.power_w': [10, 10, 10] } },
  ])('skips runs without an eligible result (%o)', (patch) => {
    expect(show(patch).container).toBeEmptyDOMElement();
  });

  it.each([
    { simulated: true },
    { modelled_on: 'GB10' },
    { completion_tokens_source: 'estimate' },
    { completion_tokens: null },
    { energy_j: Number.NaN },
    { duration_s: 0 },
    { samples: 1 },
    { method: 'other' },
    { power_scope: 'board' },
  ])('declines invalid or unverified data (%o)', (patch) => {
    const row = { ...measurement, extras: { ...measurement.extras, ...patch } };
    expect(show({}, row).container).toBeEmptyDOMElement();
  });
});
