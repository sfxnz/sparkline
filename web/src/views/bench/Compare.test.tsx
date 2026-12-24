import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { benchApi } from '../../lib/api';
import type { BenchCompare, BenchRun } from '../../lib/types';
import { usePrefs } from '../../store/prefs';
import { Compare } from './Compare';
import { LLM, MATMUL, result, run } from './fixtures';
import { History } from './History';
import { compareMatrix, comparisonContext, filterRuns, inferenceClients, inferenceCoverageText, inferenceRecipeText, servedModel, servedParts } from './model';

const metric = 'decode_tok_s';
const facts = { metric, label: 'Decode tokens/s', unit: 'tok/s', better: 'higher' as const, node_id: 'spark1' };

function measured(id: string, model: string, engine = 'vLLM', successful = 128): BenchRun {
  const extras = { model, engine, requests: 128, failed: 128 - successful, concurrency: 2 };
  return run({
    id,
    bench_id: LLM.id,
    params: { base_url: 'http://127.0.0.1:8000', model: '', concurrency: 2, requests: 128 },
    params_key: JSON.stringify({ model, engine }),
    metadata: {
      inference_coverage: { successful, planned: 128 },
      recipe: { owner: 'owner', repo: 'chat', sha: '7654321fedba' },
    },
    results: [result({ ...facts, value: id === 'a' ? 100 : 50, extras })],
  });
}

const reference = measured('a', 'org/A');
const comparison = (candidate: BenchRun, issues: string[] = []): BenchCompare => ({
  runs: [reference, candidate],
  metrics: [{ ...facts, values: { a: 100, b: 50 } }],
  comparison_issues: issues,
});

async function showComparison(response: BenchCompare) {
  window.history.replaceState(null, '', '/benchmarks/compare?ids=a,b');
  vi.spyOn(benchApi, 'catalog').mockResolvedValue([LLM]);
  vi.spyOn(benchApi, 'compare').mockResolvedValue(response);
  render(<Compare />);
  return screen.findByRole('table');
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  act(() => { usePrefs.setState({ capacityTargets: undefined }); });
  vi.restoreAllMocks();
});

describe('inference comparisons', () => {
  it('compares single-level prompt usage and context separately for each client, including older results', async () => {
    const cmp = comparison({ ...measured('b', 'org/A'), nodes: ['spark1', 'spark2'] });
    const level = {
      level: 2, requests: 128, ok: 128, failed: 0, prompt_tokens_source: 'simulated',
      prompt_tokens_min: 120000, prompt_tokens_max: 120000, served_context_tokens: 131072,
    };
    cmp.inference_levels = {
      b: {
        spark1: [level],
        spark2: [{ ...level, prompt_tokens_source: 'mixed', served_context_tokens: 262144 }],
      },
    };
    const table = await showComparison(cmp);
    const row = within(table).getByRole('row', { name: /Context per request/ });
    expect(within(row).getByText('Unknown')).toBeVisible();
    expect(within(row).getByText('spark1').parentElement).toHaveTextContent('Simulated · Prompts 120,000 tokens');
    expect(within(row).getByText('spark1').parentElement).toHaveTextContent('11,072 tokens to the limit');
    expect(within(row).getByText('spark2').parentElement).toHaveTextContent('Prompt range unknown');
    expect(within(row).getByText('spark2').parentElement).toHaveTextContent('Server limit 262,144 per request');
    expect(row).not.toHaveTextContent('142,144');
    expect(table).not.toHaveTextContent('Highest match');
  });

  it('shows the reported model behind each request alias without changing the model used for actions', async () => {
    const a = measured('a', 'chat');
    const b = measured('b', 'chat');
    for (const r of [a, b]) {
      r.results = r.results.map((m) => ({ ...m, extras: { ...m.extras, response_model: `org/${r.id}` } }));
    }
    const cmp = { ...comparison(b, ['Runs use different response models.']), runs: [a, b] };
    const table = await showComparison(cmp);
    expect(table).toHaveTextContent('vLLM · org/a (requested chat)');
    expect(table).toHaveTextContent('vLLM · org/b (requested chat)');
    expect(table).not.toHaveTextContent('Regression');
    expect(servedParts(a.results)).toEqual(['vLLM', 'org/a (requested chat)']);
    expect(inferenceClients(a)[0]?.model).toBe('chat');
  });

  it('marks inconsistent responses without selecting a name and avoids duplicating an unchanged name', () => {
    const r = measured('a', 'chat');
    const extras = { model: 'chat', engine: 'vLLM', requests: 128, response_model: 'org/A', response_model_inconsistent: true };
    r.results = [result({ ...facts, value: 50, extras })];
    expect(servedParts(r.results)).toEqual(['vLLM', 'chat (inconsistent response models)']);
    expect(inferenceClients(r)[0]?.responseModel).toBeUndefined();
    expect(filterRuns([r], { bench: LLM.id, node: '', status: '', servedModel: 'org/A' })).toHaveLength(0);
    expect(servedParts([result({ ...facts, value: 50, extras: { model: 'chat', response_model: 'chat' } })])).toEqual(['chat']);
  });

  it('shows the models a shared endpoint actually served and neutral deltas for an intentional comparison', async () => {
    const cmp = comparison(measured('b', 'org/B', 'SGLang'), ['Runs use different models.', 'Runs use different engines.']);
    const table = await showComparison(cmp);
    expect(screen.getByText(/Runs use different models\. Runs use different engines\./)).toBeInTheDocument();
    expect(table).toHaveTextContent('vLLM · org/A');
    expect(table).toHaveTextContent('SGLang · org/B');
    expect(table).toHaveTextContent('owner/chat@7654321');
    expect(table).not.toHaveTextContent('First served model');
    expect(table).not.toHaveTextContent('Regression');
    expect(table).not.toHaveTextContent(', worse');
    expect(within(table).getByText('−50.0%').closest('.tone-warn, .tone-crit')).toBeNull();
  });

  it('preserves coverage and suppresses regression judgements when only a subset succeeded', async () => {
    const cmp = comparison(measured('b', 'org/A', 'vLLM', 9), ['Only 9 of 128 requests succeeded.']);
    const table = await showComparison(cmp);
    expect(table).toHaveTextContent('9 of 128 requests succeeded');
    expect(table).toHaveTextContent('128 of 128 requests succeeded');
    expect(compareMatrix(cmp, 5)[0]?.cells[1]?.delta?.regression).toBe(false);
    expect(table).not.toHaveTextContent('Regression');
  });

  it('still flags regressions for the same effective setup, including explicit and automatic model selection', async () => {
    const candidate = measured('b', 'org/A');
    candidate.params.model = 'org/A';
    const table = await showComparison(comparison(candidate));
    expect(table).toHaveTextContent('Regression');
  });

  it('highlights changed parameters and keeps deltas neutral', async () => {
    const candidate = measured('b', 'org/A');
    candidate.params.temperature = 1;
    candidate.params_key = 'modified';
    const table = await showComparison(comparison(candidate));
    expect(screen.getByText(/Settings that changed include Temperature/)).toBeInTheDocument();
    expect(within(table).getByText('Temperature 1')).toHaveClass('is-diff');
    expect(table).not.toHaveTextContent('Regression');
  });

  it('aligns identical metrics measured from different clients while keeping distinct units separate', () => {
    const candidate = { ...measured('b', 'org/A'), nodes: ['spark2'] };
    const cmp = comparison(candidate);
    cmp.metrics = [
      { ...facts, values: { a: 100 } },
      { ...facts, node_id: 'spark2', values: { b: 50 } },
      { ...facts, node_id: 'spark2', unit: 'tok/min', values: { b: 3000 } },
    ];
    const rows = compareMatrix(cmp, 5);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.cells[1]?.delta).toMatchObject({ text: '−50.0%', regression: false });
    expect(rows[1]?.cells[1]?.delta).toBeNull();
    expect(cmp.metrics[0]?.values).toEqual({ a: 100 });
    const multi = { ...candidate, nodes: ['spark1', 'spark2'] };
    expect(compareMatrix({ ...cmp, runs: [reference, multi] }, 5)).toHaveLength(3);
  });

  it('handles comparisons from older consoles and unfinished runs conservatively', () => {
    const cmp = comparison(measured('b', 'org/A'));
    const legacy = { runs: cmp.runs, metrics: cmp.metrics };
    expect(comparisonContext(legacy).comparable).toBe(false);
    expect(compareMatrix(legacy, 5)[0]?.cells[1]?.delta?.regression).toBe(false);
    expect(comparisonContext({ ...cmp, runs: [reference, { ...reference, status: 'failed' }] }).comparable).toBe(false);
    expect(comparisonContext({ ...cmp, comparison_issues: ['Runs use different measurement methods.'] }).comparable).toBe(false);
  });

  it('does not invent coverage or recipe details from absent or malformed metadata', () => {
    for (const successful of [-1, 1.5, 129, '128', Infinity, null]) {
      const metadata = { inference_coverage: { successful, planned: 128 } };
      expect(inferenceCoverageText({ ...reference, metadata })).toBeNull();
    }
    expect(inferenceCoverageText({ ...reference, metadata: {} })).toBeNull();
    expect(inferenceRecipeText({ ...reference, metadata: { recipe: { repo: 'chat' } } })).toBeNull();
  });

  it('keeps each client’s model, engine and recipe together, including in combined model and node filters', async () => {
    const r = measured('b', 'org/B', 'SGLang');
    r.nodes = ['spark2', 'spark1'];
    r.results = [...reference.results, ...r.results.map((m) => ({ ...m, node_id: 'spark2' }))];
    r.metadata = {
      recipes: { spark2: { owner: 'owner', repo: 'batch', sha: '123abcdef456' }, spark1: reference.metadata.recipe },
      inference_coverage: { planned: 256, successful: 256 },
    };
    expect(inferenceClients(r)).toEqual([
      { node: 'spark2', engine: 'SGLang', model: 'org/B' },
      { node: 'spark1', engine: 'vLLM', model: 'org/A' },
    ]);
    expect(servedModel(r.results)).toBe('spark1 · vLLM · org/A / spark2 · SGLang · org/B');
    expect(inferenceClients({ ...r, results: reference.results })[0]).toEqual({ node: 'spark2', engine: null, model: null });
    expect(filterRuns([r], { bench: LLM.id, node: 'spark2', status: '', servedModel: 'org/A' })).toHaveLength(0);
    expect(filterRuns([r], { bench: LLM.id, node: 'spark2', status: '', servedModel: 'org/B' })).toHaveLength(1);
    const table = await showComparison(comparison(r, ['Runs use different benchmark nodes.']));
    expect(within(table).getByText('spark2 · SGLang · org/B')).toHaveTextContent('owner/batch@123abcd');
    expect(within(table).getByText('spark1 · vLLM · org/A')).toHaveTextContent('owner/chat@7654321');
    expect(table).toHaveTextContent('256 of 256 requests succeeded');
  });
});

describe('comparing sweep capacity', () => {
  function sweeps(): BenchCompare {
    const cmp = comparison(measured('b', 'org/B'), ['Runs use different models.']);
    cmp.runs = cmp.runs.map((r) => ({
      ...r, params: { ...r.params, sweep: true }, metadata: { inference_coverage: { planned: 256, successful: 256 } },
    }));
    const level = { level: 1, ttft_p95_ms: 300, decode_tok_s_p10: 30, requests: 128, ok: 128, failed: 0, decode_samples: 128, completion_tokens_source: 'usage' };
    cmp.inference_levels = {
      a: { spark1: [level, { ...level, level: 2, ttft_p95_ms: 900 }] },
      b: { spark1: [level, { ...level, level: 2, ttft_p95_ms: 600, completion_tokens_source: 'simulated' }] },
    };
    return cmp;
  }

  it('checks all sweeps with one set of targets, responds to edits and leaves original measurements intact', async () => {
    const table = await showComparison(sweeps());
    const row = within(table).getByRole('row', { name: /Highest match/ });
    expect(within(row).getByText('1 stream')).toBeInTheDocument();
    expect(within(row).getByText('2 streams')).toBeInTheDocument();
    expect(row).toHaveTextContent('Simulated');
    fireEvent.click(screen.getByText('Capacity targets'));
    const latency = screen.getByLabelText(/First token p95, max/);
    fireEvent.change(latency, { target: { value: '900' } });
    expect(within(row).getAllByText('2 streams')).toHaveLength(2);
    expect(usePrefs.getState().capacityTargets).toBeUndefined();
    fireEvent.blur(latency);
    expect(usePrefs.getState().capacityTargets?.firstTokenMs).toBe(900);
    fireEvent.change(latency, { target: { value: '0' } });
    expect(within(row).getAllByText('Check targets')).toHaveLength(2);
    fireEvent.blur(latency);
    expect(usePrefs.getState().capacityTargets?.firstTokenMs).toBe(900);
    fireEvent.change(latency, { target: { value: '100' } });
    expect(within(row).getAllByText('No match')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Reset targets' }));
    expect(within(row).getByText('1 stream')).toBeInTheDocument();
    expect(table).toHaveTextContent('−50.0%');
    expect(benchApi.compare).toHaveBeenCalledTimes(1);
  });

  it('never treats missing or duplicate levels as a capacity estimate', async () => {
    const cmp = sweeps();
    const first = cmp.inference_levels?.a?.spark1?.[0];
    cmp.inference_levels = { a: { spark1: [first] }, b: { spark1: [first, first] } };
    const table = await showComparison(cmp);
    expect(within(table).getAllByText('Insufficient data')).toHaveLength(2);
  });

  it('handles old consoles lacking compact summaries and mixed single-level runs', async () => {
    const cmp = sweeps();
    delete cmp.inference_levels;
    cmp.runs[1] = measured('b', 'org/B');
    const table = await showComparison(cmp);
    expect(within(table).getByText('Insufficient data')).toBeInTheDocument();
    expect(within(table).getByText('Single level')).toBeInTheDocument();
    expect(screen.queryByText('Capacity targets')).toBeNull();
  });

  it('assesses each client separately and never recommends a cancelled sweep', async () => {
    const cmp = sweeps();
    cmp.runs = cmp.runs.map((r) => r.id === 'a' ? { ...r, status: 'cancelled' } : { ...r, nodes: ['spark1', 'spark2'] });
    if (cmp.inference_levels?.b) cmp.inference_levels.b.spark2 = cmp.inference_levels.a?.spark1 ?? [];
    const table = await showComparison(cmp);
    expect(within(table).getByText('Sweep incomplete')).toBeInTheDocument();
    const row = within(table).getByRole('row', { name: /Highest match/ });
    expect(within(row).getByText('spark1').parentElement).toHaveTextContent('2 streams');
    expect(within(row).getByText('spark2').parentElement).toHaveTextContent('1 stream');
  });

  it('withholds the match for an alias whose response model changed, including across separate results', async () => {
    const cmp = sweeps();
    cmp.runs = cmp.runs.map((r) => r.id !== 'b' ? r : {
      ...r, nodes: ['spark1', 'spark2', 'spark3'],
      results: [
        ...r.results,
        result({ ...facts, node_id: 'spark2', value: 30, extras: { model: 'chat', requests: 128, response_model_inconsistent: true } }),
        ...['v1', 'v2'].map((name) => result({ ...facts, node_id: 'spark3', value: 30, extras: { model: 'chat', requests: 128, response_model: name } })),
      ],
    });
    if (cmp.inference_levels?.b) {
      cmp.inference_levels.b.spark2 = cmp.inference_levels.b.spark1 ?? [];
      cmp.inference_levels.b.spark3 = cmp.inference_levels.b.spark1 ?? [];
    }
    const row = within(await showComparison(cmp)).getByRole('row', { name: /Highest match/ });
    expect(within(row).getByText('spark1').parentElement).toHaveTextContent('2 streams');
    for (const id of ['spark2', 'spark3']) {
      expect(within(row).getByText(id).parentElement).toHaveTextContent('Mixed response models');
      expect(within(row).getByText(id).parentElement).not.toHaveTextContent('streams');
    }
  });
});

describe('inference history', () => {
  it('finds both aliases and response names and preserves different responses on different clients', () => {
    const r = measured('a', 'chat');
    r.nodes = ['spark1', 'spark2'];
    r.results = r.nodes.map((node_id) => result({
      ...facts, node_id, value: 100, extras: { model: 'chat', engine: 'vLLM', response_model: `org/${node_id}`, requests: 128 },
    }));
    render(<History runs={[r, reference]} specs={[LLM]} load={{ state: 'ready', problem: null, reload: vi.fn() }} onFirstBaseline={vi.fn()} />);
    const models = screen.getByRole('combobox', { name: 'Filter by served model' });
    const table = screen.getByRole('table');
    for (const value of ['org/spark2', 'chat']) {
      fireEvent.change(models, { target: { value } });
      expect(models).toHaveValue(value);
      expect(table).toHaveTextContent('spark1 · vLLM · org/spark1 (requested chat)');
      expect(table).toHaveTextContent('spark2 · vLLM · org/spark2 (requested chat)');
      expect(table).not.toHaveTextContent('org/A');
    }
    expect(filterRuns([r], { bench: LLM.id, node: 'spark2', status: '', servedModel: 'org/spark1' })).toHaveLength(0);
  });

  it('keeps comparable regressions visible when other metrics use different methods', () => {
    const partial = measured('b', 'org/A');
    partial.metadata.comparison_issue = 'Skipped metrics whose measurement methods differ.';
    partial.results = partial.results.map((r) => ({ ...r, regression: true, baseline: 100 }));
    render(<History runs={[partial]} specs={[LLM]} load={{ state: 'ready', problem: null, reload: vi.fn() }} onFirstBaseline={vi.fn()} />);
    expect(screen.getByText(/Skipped metrics/)).toBeInTheDocument();
    expect(screen.getByText('Regression')).toBeInTheDocument();
    expect(screen.getByText('−50.0%')).toBeInTheDocument();
  });

  it('narrows by measured model across engines, persists the filter and clears it for other benchmarks', () => {
    const partial = measured('c', 'org/A', 'SGLang', 90);
    partial.metadata.baseline_issue = 'Incomplete request coverage.';
    const runs = [reference, measured('b', 'org/B'), partial, run({ id: 'd' })];
    window.history.replaceState(null, '', '/benchmarks?status=succeeded');
    render(<History runs={runs} specs={[LLM, MATMUL]} load={{ state: 'ready', problem: null, reload: vi.fn() }} onFirstBaseline={vi.fn()} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by served model' }), { target: { value: 'org/A' } });
    expect(new URLSearchParams(window.location.search).get('servedModel')).toBe('org/A');
    const table = screen.getByRole('table');
    expect(table).toHaveTextContent('vLLM · org/A');
    expect(table).toHaveTextContent('SGLang · org/A');
    expect(table).toHaveTextContent('Incomplete request coverage.');
    expect(table).not.toHaveTextContent('org/B');
    const checkboxes = within(table).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    for (const checkbox of checkboxes) fireEvent.click(checkbox);
    expect(screen.getByRole('button', { name: 'Compare 2' })).toBeEnabled();
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by benchmark' }), { target: { value: MATMUL.id } });
    expect(window.location.search).not.toContain('servedModel');
    expect(window.location.search).toContain('status=succeeded');
    expect(table).toHaveTextContent(MATMUL.name);
    expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();
  });
});
