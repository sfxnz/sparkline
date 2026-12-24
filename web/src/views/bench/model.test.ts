import { describe, expect, it } from 'vitest';
import type { BenchCompare, BenchParam, BenchSpec, NetIfInfo, NodeStatus, Sample } from '../../lib/types';
import { boundRuns, mergeRun } from '../../store/bench';
import { CATALOG, LLM, MATMUL, RDMA, SOAK, WS_MATMUL, WS_MEMBW, result, run, wsGpuOptions } from './fixtures';
import { LIVE_4, llmRun, nodeState } from './streams/fixtures';
import {
  aboutDuration,
  baselineCoverage,
  baselineSummary,
  choiceLabel,
  compareMatrix,
  competition,
  defaultParams,
  deltaLook,
  differingParams,
  estimateDuration,
  eta,
  filterRuns,
  formatValue,
  gpuPick,
  groupCatalog,
  headlineCaption,
  headlineDetail,
  headlineResults,
  headlineText,
  isLanHost,
  llmLevels,
  MODELLED_MARK,
  modelledNodes,
  modelledNote,
  modelledOn,
  modelledResults,
  nodesText,
  orderedMeta,
  paramText,
  paramsSummary,
  parseCompareIds,
  parseRunSeries,
  resultDelta,
  resultText,
  runEstimate,
  runGpuParts,
  runnableNodes,
  runSentence,
  signedFormat,
  soakStats,
  splitDescription,
  toForm,
  unestimatedRunNodes,
  unitText,
  validateParams,
  valueWithUnit,
} from './model';

describe('review fixes', () => {
  it('accepts only LAN or loopback LLM endpoints, like the agent', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.48', '172.16.0.1', '192.168.1.5', '[::1]', '[fd00::5]']) expect(isLanHost(h)).toBe(true);
    for (const h of ['api.openai.com', '8.8.8.8', '169.254.169.254', '100.100.100.100', '100.100.1.2', '[fe80::1]', '172.32.0.1', '[fc::1]']) expect(isLanHost(h)).toBe(false);
    expect(validateParams(LLM, { ...toForm(LLM), base_url: 'https://api.openai.com' }).errors.base_url).toMatch(/LAN or loopback/);
    expect(validateParams(LLM, { ...toForm(LLM), base_url: 'http://169.254.169.254' }).errors.base_url).toMatch(/LAN or loopback/);
  });
  it('labels choices and units as people read them', () => {
    const p = (name: string, unit: string | null = null) => ({ name, label: name, type: 'enum' as const, default: null, unit, min: null, max: null, choices: [], help: null });
    expect(['both', 'gpu', 'cpu'].map((c) => choiceLabel(c, p('side')))).toEqual(['Both', 'GPU', 'CPU']);
    expect(['tensor', 'row'].map((c) => choiceLabel(c))).toEqual(['Per-tensor', 'Per-row']);
    expect(['both', 'A', 'B'].map((c) => choiceLabel(c, p('rails')))).toEqual(['Both', 'Rail A', 'Rail B']);
    expect(['4096', '65536', '1048576'].map((c) => choiceLabel(c, p('msg_size', 'B')))).toEqual(['4 KiB', '64 KiB', '1 MiB']);
    expect(choiceLabel('1024', p('max_size_mib', 'MiB'))).toBe('1024 MiB');
    expect(paramText({ ...p('model'), type: 'string' }, '')).toBe('First served model');
    expect(paramText(p('side'), 'both')).toBe('Both');
    expect(unitText('us')).toBe('µs');
    expect(valueWithUnit(1.71, 'us')).toBe('1.71 µs');
    expect(formatValue(-29.5)).toBe('−29.5');
    expect(resultText(result({ metric: 'tflops_change_pct', value: 27.3, unit: '%' }))).toBe('+27.3%');
    expect(resultText(result({ metric: 'tflops_change_pct', value: -12, unit: '%' }))).toBe('−12.0%');
    // real thermal-soak results: SM clocks in MHz and the peak temperature read as on the live screens
    expect(resultText(result({ metric: 'sm_mhz_mean', value: 2148.626, unit: 'MHz' })).replace(/\u00a0/g, ' ')).toBe('2.15 GHz');
    expect(resultText(result({ metric: 'sm_mhz_min', value: 2093, unit: 'MHz' }))).toBe('2.09 GHz');
    expect(resultText(result({ metric: 'temp_max_c', value: 81.0, unit: '°C' }))).toBe('81 °C');
    expect(resultText(result({ metric: 'sm_clock_cv_pct', value: 0.5277, unit: '%' }))).toBe('0.528%');
  });
  it('compares percentages in points, and never flags runs whose params differ', () => {
    expect(deltaLook(1.0, 0.5, 'lower', 5, undefined, '%')).toMatchObject({ text: '+0.5 pts', regression: false });
    expect(deltaLook(100, 0, 'lower', 5, undefined, '%')).toMatchObject({ text: '+100.0 pts', regression: true });
    const a = run({ id: 'a' });
    const c = run({ id: 'c', params: { ...a.params, size: '16384' }, params_key: 'other' });
    const cmp: BenchCompare = { runs: [a, c], metrics: [{ metric: 'bf16', label: 'BF16', unit: 'TFLOPS', better: 'higher', node_id: 'spark1', values: { a: 400, c: 300 } }] };
    expect(compareMatrix(cmp, 5)[0]?.cells[1]?.delta).toMatchObject({ tone: 'worse', regression: false });
    const mixed: BenchCompare = { ...cmp, runs: [a, run({ id: 'c', bench_id: 'nccl-allreduce' })] };
    expect(compareMatrix(mixed, 5)[0]?.cells[1]?.delta).toBeNull();
  });
  it('says which nodes had a baseline, names the served model once and reads pairs by direction', () => {
    const cov = baselineCoverage([result({ metric: 'm', value: 1, node_id: 'spark1', baseline: 1 }), result({ metric: 'm', value: 1, node_id: 'spark2' })]);
    expect(cov).toEqual({ with: ['spark1'], without: ['spark2'] });
    expect(nodesText('rdma-bw-lat', ['spark1', 'spark2'])).toBe('spark1 → spark2');
    expect(nodesText('nccl-allreduce', ['spark1', 'spark2'])).toBe('spark1, spark2');
    expect(splitDescription('How fast it is. Method: GEMMs, timed.')).toEqual({ summary: 'How fast it is.', method: 'Method: GEMMs, timed.' });
  });
  it('leaves first/last minute empty until two minutes of load exist', () => {
    const ts = Array.from({ length: 7 }, (_, i) => i);
    const s = soakStats(ts, { sm_mhz: ts.map(() => 2000), tflops: ts.map(() => 90) });
    expect(s.firstMinuteTflops).toBeNull();
    expect(s.tflopsChangePct).toBeNull();
    expect(s.hasTflops).toBe(true);
  });
  it('shows short remaining times in whole seconds', () => {
    expect(aboutDuration(1.9).replace(/\u00a0/g, ' ')).toBe('≈ 2 s');
  });
});

describe('catalog', () => {
  it('groups by category in the fixed order and drops empty groups', () => {
    expect(groupCatalog(CATALOG).map((g) => g.label)).toEqual(['Compute', 'Interconnect', 'Inference', 'Soak']);
  });
  it('lists runnable nodes only', () => {
    expect(runnableNodes(MATMUL, ['spark1', 'spark2', 'spark3', 'spark4'])).toEqual(['spark1', 'spark2']);
  });
  it('rounds estimates so they never look precise', () => {
    const sp = (t: string) => t.replace(/\u00a0/g, ' ');
    expect(sp(aboutDuration(42))).toBe('≈ 42 s');
    expect(sp(aboutDuration(1.9))).toBe('≈ 2 s'); // whole seconds: elapsed + remaining adds up to the total
    expect(sp(aboutDuration(95))).toBe('≈ 2 min');
    expect(sp(aboutDuration(4000))).toBe('≈ 1 h 05 min');
    expect(aboutDuration(null)).toBe('—');
  });
});

describe('params form', () => {
  it('starts from the catalog defaults', () => {
    expect(defaultParams(MATMUL)).toEqual({ dtypes: ['bf16', 'fp16', 'fp8'], size: '8192', iterations: 50 });
    expect(toForm(MATMUL)).toEqual({ dtypes: ['bf16', 'fp16', 'fp8'], size: '8192', iterations: '50' });
  });

  it('accepts valid values and parses numbers', () => {
    const { values, errors } = validateParams(MATMUL, { dtypes: ['fp8', 'bf16'], size: '16384', iterations: ' 120 ' });
    expect(errors).toEqual({});
    expect(values).toEqual({ dtypes: ['bf16', 'fp8'], size: '16384', iterations: 120 }); // catalog order kept
  });

  it('rejects out-of-range, fractional, empty and non-numeric ints with a reason', () => {
    expect(validateParams(MATMUL, { ...toForm(MATMUL), iterations: '501' }).errors.iterations).toBe('Must be between 5 and 500');
    expect(validateParams(MATMUL, { ...toForm(MATMUL), iterations: '7.5' }).errors.iterations).toBe('Enter a whole number');
    expect(validateParams(MATMUL, { ...toForm(MATMUL), iterations: '' }).errors.iterations).toBe('Enter a whole number');
    expect(validateParams(MATMUL, { ...toForm(MATMUL), iterations: '1e9' }).errors.iterations).toBe('Must be between 5 and 500');
    expect(validateParams(RDMA, { ...toForm(RDMA), duration_s: '1' }).errors.duration_s).toBe('Must be between 2 and 60 s');
  });

  it('rejects enum values outside the choices and an empty multi-select', () => {
    const r = validateParams(MATMUL, { dtypes: [], size: '1234', iterations: '50' });
    expect(r.values).toBeNull();
    expect(r.errors).toEqual({ dtypes: 'Choose at least one', size: 'Choose one of the options' });
  });

  it('validates floats with a decimal comma and bools', () => {
    const r = validateParams(LLM, { ...toForm(LLM), temperature: '0,7', stream: false });
    expect(r.values?.temperature).toBe(0.7);
    expect(r.values?.stream).toBe(false);
    expect(validateParams(LLM, { ...toForm(LLM), temperature: '2.5' }).errors.temperature).toBe('Must be between 0 and 2');
  });

  it('only accepts http(s) endpoints and safe model names', () => {
    expect(validateParams(LLM, { ...toForm(LLM), base_url: 'file:///etc/passwd' }).errors.base_url).toMatch(/http/);
    expect(validateParams(LLM, { ...toForm(LLM), base_url: 'not a url' }).errors.base_url).toMatch(/http/);
    expect(validateParams(LLM, { ...toForm(LLM), base_url: 'http://10.0.0.48:8000/v1' }).errors).toEqual({});
    expect(validateParams(LLM, { ...toForm(LLM), model: 'x; rm -rf /' }).errors.model).toBeDefined();
    expect(validateParams(LLM, { ...toForm(LLM), model: 'deepseek-ai/DeepSeek-V4.1:flash' }).errors).toEqual({});
    expect(validateParams(LLM, { ...toForm(LLM), model: '' }).errors).toEqual({}); // the agent picks the first served model
  });

  it('uses the agent’s 200-character limit and Unicode letters and numbers for model IDs', () => {
    const check = (model: string) => validateParams(LLM, { ...toForm(LLM), model });
    const full = '𠮷'.repeat(200);
    expect(check(full).values?.model).toBe(full);
    for (const invalid of [full + 'a', 'org/chat+tools', 'org/weights file', 'org/🤖']) {
      expect(check(invalid).errors.model).toBeDefined();
    }
  });
});

describe('duration estimate', () => {
  it('is the catalog estimate for the defaults', () => {
    expect(estimateDuration(MATMUL, defaultParams(MATMUL))).toBe(90);
  });
  it('scales with counts and multi-selects', () => {
    expect(estimateDuration(MATMUL, { ...defaultParams(MATMUL), iterations: 100 })).toBe(180);
    expect(estimateDuration(MATMUL, { ...defaultParams(MATMUL), dtypes: ['bf16'] })).toBe(30);
  });
  it('adds the difference of a duration parameter, in its unit', () => {
    expect(estimateDuration(RDMA, { rail: 'A', duration_s: 30 })).toBe(60);
    expect(estimateDuration(SOAK, { minutes: 30 })).toBe(1800);
  });

  const param = (name: string, type: BenchParam['type'], d: unknown, choices: string[] | null = null): BenchParam => ({ name, label: name, type, default: d, min: null, max: null, choices, unit: null, help: null });
  it('is the agent’s own llm-inference estimate, over every level of a sweep', () => {
    expect(llmLevels(32, true)).toEqual([1, 2, 4, 8, 16, 32]);
    expect(llmLevels(24, true)).toEqual([1, 2, 4, 8, 16, 24]);
    expect(llmLevels(1, true)).toEqual([1]);
    expect(llmLevels(8, false)).toEqual([8]);
    const spec: BenchSpec = {
      ...LLM,
      est_duration_s: 62.2,
      params: [param('prompt_tokens', 'int', 512), param('max_tokens', 'int', 128), param('concurrency', 'int', 1), param('requests', 'int', 8), param('sweep', 'bool', false)],
    };
    const d = defaultParams(spec);
    // Expected values from server/sparkline/agent/bench/specs.py est_llm for the same parameters.
    expect(estimateDuration(spec, d)).toBeCloseTo(62.248, 6);
    expect(estimateDuration(spec, { ...d, prompt_tokens: 65536 })).toBeCloseTo(322.344, 6);
    expect(estimateDuration(spec, { ...d, concurrency: 8 })).toBeCloseTo(12.156, 6);
    expect(estimateDuration(spec, { ...d, max_tokens: 16, concurrency: 32, requests: 32 })).toBeCloseTo(6.556, 6);
    expect(estimateDuration(spec, { ...d, concurrency: 32, sweep: true })).toBeCloseTo(126.652, 6);
    expect(estimateDuration(spec, { ...d, concurrency: 24, requests: 16, sweep: true, max_tokens: 256 })).toBeCloseTo(438.792, 6);
  });
  it.each([
    [65536, 1, 8, false, 1, 1],
    [65537, 1, 8, false, 8, 1],
    [131072, 1, 8, true, 15, 4],
    [262144, 5, 6, true, 21, 11],
  ] as const)('matches the agent’s prefill and decode budgets at %i input tokens', (prompt_tokens, requests, concurrency, sweep, prompts, waves) => {
    const seconds = estimateDuration(LLM, { prompt_tokens, requests, concurrency, sweep, max_tokens: 128 });
    expect(seconds).toBeCloseTo(5 + prompts * prompt_tokens / 2000 + waves * (0.5 + 128 / 20), 6);
  });
  it('is the agent’s own llm-showcase estimate: the output at 20 tokens/s per wave of 4 streams', () => {
    const spec: BenchSpec = { ...LLM, id: 'llm-showcase', est_duration_s: 30.6, params: [param('streams', 'int', 4), param('max_tokens', 'int', 512), param('temperature', 'float', 0.7), param('fill_to_max', 'bool', true)] };
    const d = defaultParams(spec);
    // Expected values from server/sparkline/agent/bench/specs.py est_showcase for the same parameters.
    expect(estimateDuration(spec, d)).toBeCloseTo(30.6, 6);
    expect(estimateDuration(spec, { ...d, streams: 32, max_tokens: 2048 })).toBeCloseTo(824.2, 6);
    expect(estimateDuration(spec, { ...d, streams: 5, max_tokens: 64 })).toBeCloseTo(11.4, 6);
    expect(estimateDuration(spec, { ...d, streams: 1, max_tokens: 1000 })).toBeCloseTo(55, 6);
    expect(estimateDuration(spec, { ...d, temperature: 1.5, fill_to_max: false })).toBeCloseTo(30.6, 6); // neither takes time
    expect(['text', 'structural', 'mixed'].map((c) => choiceLabel(c))).toEqual(['Text', 'Structural', 'Mixed']);
  });
  it('follows the tool-eval suite, Hard Mode scenarios taking longer', () => {
    const suite = param('suite', 'enum', 'standard', ['core', 'standard', 'hard', 'all']);
    const spec: BenchSpec = { ...LLM, id: 'tool-eval', est_duration_s: 1666, params: [param('base_url', 'string', 'http://127.0.0.1:8000'), param('model', 'string', ''), suite, param('thinking', 'bool', true)] };
    const d = defaultParams(spec);
    expect(estimateDuration(spec, d)).toBe(1666);
    expect(['core', 'hard', 'all'].map((s) => Math.round(estimateDuration(spec, { ...d, suite: s })))).toEqual([370, 1018, 2674]);
    expect(suite.choices?.map((c) => choiceLabel(c, suite))).toEqual(['Core 15', 'Standard 69', 'Hard Mode 28', 'All 97']);
  });
  it('runs the tool-eval suite once per trial; the seed takes no time', () => {
    const suite = param('suite', 'enum', 'standard', ['core', 'standard', 'hard', 'all']);
    const spec: BenchSpec = { ...LLM, id: 'tool-eval', est_duration_s: 1666, params: [suite, param('trials', 'int', 1), param('seed', 'string', '')] };
    const d = defaultParams(spec);
    expect(estimateDuration(spec, d)).toBe(1666);
    expect(estimateDuration(spec, { ...d, trials: 8, seed: '42' })).toBe(1666 * 8);
    expect(Math.round(estimateDuration(spec, { ...d, suite: 'core', trials: 3 }))).toBe(370 * 3);
  });
});

describe('progress', () => {
  const r = { created_ts: 100, started_ts: 100, finished_ts: null };
  it('uses the estimate before progress is meaningful', () => {
    expect(eta({ ...r, progress: 0 }, 130, 90)).toBe(60);
  });
  it('extrapolates from progress once it is reported', () => {
    expect(eta({ ...r, progress: 0.5 }, 160, 90)).toBeCloseTo(60);
  });
  it('is zero when finished', () => {
    expect(eta({ ...r, finished_ts: 150, progress: 1 }, 200, 90)).toBe(0);
  });
});

describe('values and deltas', () => {
  it('formats with three significant figures and groups large numbers', () => {
    expect(formatValue(412.4)).toBe('412');
    expect(formatValue(41.23)).toBe('41.2');
    expect(formatValue(4.123)).toBe('4.12');
    expect(formatValue(0.0123)).toBe('0.0123');
    expect(formatValue(12480)).toBe('12,480');
    expect(formatValue(null)).toBe('—');
  });

  it('reads deltas in the metric’s better direction', () => {
    expect(deltaLook(110, 100, 'higher', 5)).toEqual({ pct: 10, text: '+10.0%', tone: 'better', regression: false });
    expect(deltaLook(90, 100, 'higher', 5)).toMatchObject({ text: '−10.0%', tone: 'worse', regression: true });
    expect(deltaLook(96, 100, 'higher', 5)).toMatchObject({ tone: 'worse', regression: false });
    expect(deltaLook(1.2, 1.0, 'lower', 5)).toMatchObject({ tone: 'worse', regression: true }); // latency went up
    expect(deltaLook(100.2, 100, 'higher', 5)).toMatchObject({ tone: 'same' });
    expect(deltaLook(5, null, 'higher', 5)).toBeNull();
    expect(deltaLook(5, 0, 'higher', 5)).toBeNull();
  });

  it('trusts the console’s regression flag when a baseline exists', () => {
    expect(resultDelta(result({ metric: 'a', value: 97, baseline: 100, regression: true }), 5)?.regression).toBe(true);
    expect(resultDelta(result({ metric: 'a', value: 80, baseline: 100, regression: false }), 5)?.regression).toBe(false);
    expect(resultDelta(result({ metric: 'a', value: 80 }), 5)).toBeNull();
  });

  it('honours small regression thresholds in comparisons and saved deltas', () => {
    const metric = { metric: 'ttft_p95_ms_c4', label: 'p95', unit: 'ms', better: 'lower' as const, node_id: 'spark1' };
    const cmp: BenchCompare = {
      runs: ['a', 'b'].map((id) => run({ id, bench_id: 'llm-inference' })),
      metrics: [{ ...metric, values: { a: 100, b: 100.3 } }], comparison_issues: [],
    };
    const saved = resultDelta(result({ ...metric, value: 100.3, baseline: 100, regression: true }), 0.2);
    expect(saved).toMatchObject({ tone: 'worse', regression: true });
    expect(compareMatrix(cmp, 0.2)[0]?.cells[1]?.delta).toEqual(saved);
    expect(deltaLook(99.75, 100, 'higher', 0.2)).toMatchObject({ tone: 'worse', regression: true });
    expect(deltaLook(99.75, 100, 'lower', 0.2)?.regression).toBe(false);
    expect(deltaLook(99.75, 100, 'higher', 0.25)?.regression).toBe(false);
    expect(deltaLook(0.25, 0, 'lower', 0.2, undefined, '%')?.regression).toBe(true);
    expect(deltaLook(100.3, 100, 'lower', 0.2, false)?.regression).toBe(false);
  });

  it('summarises the worst delta for the history table', () => {
    const rs = [result({ metric: 'a', value: 110, baseline: 100 }), result({ metric: 'b', value: 80, baseline: 100, regression: true })];
    expect(baselineSummary(rs, 5)).toMatchObject({ text: '−20.0%', regression: true });
    expect(baselineSummary([result({ metric: 'a', value: 1 })], 5)).toBeNull();
  });

  it('picks headline results: flagged ones, else the first metric across nodes', () => {
    const a = result({ metric: 'bf16', value: 400, node_id: 'spark1' });
    const b = result({ metric: 'bf16', value: 398, node_id: 'spark2' });
    const c = result({ metric: 'fp8', value: 800, node_id: 'spark1', extras: { headline: true } });
    expect(headlineResults([a, b])).toEqual([a, b]);
    expect(headlineResults([a, b, c])).toEqual([c]);
    expect(headlineText([a, b])).toBe('400 / 398 TFLOPS');
    expect(headlineText([a, c])).toBe('800 TFLOPS'); // flagged headline first
    expect(headlineText([a])).toBe('400 TFLOPS');
    expect(headlineText([])).toBe('—');
    // The caption names the metric and the nodes, in the order of the values.
    expect(headlineCaption([a, b])).toBe(`${a.label} · ${a.node_id} / ${b.node_id}`);
    expect(headlineCaption([])).toBe('');
    const cpu = result({ metric: 'single_perf_mbps', label: 'Single core (Cortex-X925)', value: 201, unit: 'MB/s', node_id: 'spark1', extras: { workload: 'sha256+zlib' } });
    expect(headlineDetail([cpu])).toBe('Single core (Cortex-X925). spark1: 201 MB/s. MB/s = input bytes processed per second by sha256+zlib.');
  });

  it('never shows an unsupported precision as a number', () => {
    const fp4 = result({ metric: 'fp4', value: 0, extras: { unsupported: true, reason: 'no FP4' } });
    const bf16 = result({ metric: 'bf16', value: 95 });
    expect(resultText(fp4)).toBe('Unsupported');
    expect(resultText(bf16)).toBe('95.0 TFLOPS');
    expect(headlineResults([fp4, bf16])).toEqual([bf16]);
    expect(headlineText([fp4, bf16])).toBe('95.0 TFLOPS');
  });
});

describe('figures modelled on other hardware', () => {
  const GB10 = { modelled_on: 'GB10' };
  const decode = (node: string, value: number, extras: Record<string, unknown>) => result({ metric: 'decode_tok_s', label: 'Decode tokens/s per request', value, unit: 'tok/s', node_id: node, extras: { headline: true, ...extras } });
  const ws1 = decode('ws1', 46.2, GB10);
  const spark1 = decode('spark1', 44.1, {});
  const memory = result({ metric: 'mem_used_delta_gib', label: 'System memory growth during run', value: 0.4, unit: 'GiB', better: 'lower', node_id: 'ws1' });

  it('reads the demo key only where it names the hardware', () => {
    expect(modelledOn(GB10)).toBe('GB10');
    expect(modelledOn({})).toBeNull();
    expect(modelledOn({ modelled_on: 1 })).toBeNull();
    expect(modelledOn(undefined)).toBeNull();
  });

  it('finds none on GB10 runs, live or finished, nor on run-list rows', () => {
    expect(modelledResults([spark1, result({ metric: 'bf16_tflops', value: 94 })])).toBeNull();
    expect(modelledNodes(llmRun({ live: LIVE_4 }))).toBeNull();
    expect(modelledNodes(llmRun({ status: 'succeeded', live: LIVE_4 }))).toBeNull();
    expect(modelledNodes(run({ id: 'listed', nodes: ['ws1'], node_states: {}, results: [ws1] }))).toBeNull();
    expect(modelledNodes(run({ id: 'old', nodes: ['ws1'] }))).toBeNull();
  });

  it('names the modelled nodes in run order and the hardware they follow', () => {
    const states = { ws1: nodeState({ node_id: 'ws1', metadata: GB10 }), spark1: nodeState() };
    expect(modelledNodes(run({ id: 'mixed', nodes: ['spark1', 'ws1'], node_states: states }))).toEqual({ on: 'GB10', nodes: ['ws1'] });
    expect(modelledResults([spark1, ws1, memory])).toEqual({ on: 'GB10', nodes: ['ws1'] });
  });

  it('says once which figures are modelled, for one node and for two', () => {
    expect(modelledNote({ on: 'GB10', nodes: ['ws1'] }, 'token rates and timings')).toBe('For ws1, token rates and timings are modelled on GB10, not measured.');
    expect(modelledNote({ on: 'GB10', nodes: ['ws1', 'ws2'] }, `figures marked ${MODELLED_MARK}`)).toBe('For ws1 and ws2, figures marked † are modelled on GB10, not measured.');
  });

  it('keeps the words in History and Catalog captions, which have no note beside them', () => {
    expect(headlineCaption([ws1, memory])).toBe('Decode tokens/s per request · ws1 · modelled on GB10');
    expect(headlineDetail([ws1, memory])).toBe('Decode tokens/s per request. ws1: 46.2 tok/s (modelled on GB10).');
    expect(headlineCaption([ws1, spark1])).toBe('Decode tokens/s per request · ws1 / spark1 · ws1 modelled on GB10');
    expect(headlineDetail([ws1, spark1])).toBe('Decode tokens/s per request. ws1: 46.2 tok/s (modelled on GB10), spark1: 44.1 tok/s.');
    expect(headlineCaption([spark1])).toBe('Decode tokens/s per request · spark1');
    expect(headlineDetail([spark1])).toBe('Decode tokens/s per request. spark1: 44.1 tok/s.');
  });
});

describe('history', () => {
  const runs = [
    run({ id: 'a', created_ts: 1, nodes: ['spark1'], status: 'succeeded' }),
    run({ id: 'b', created_ts: 3, nodes: ['spark1', 'spark2'], bench_id: 'rdma-bw-lat', status: 'failed' }),
    run({ id: 'c', created_ts: 2, nodes: ['spark2'], status: 'succeeded' }),
  ];
  it('filters by bench, node and status, newest first', () => {
    expect(filterRuns(runs, { bench: '', node: '', status: '' }).map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect(filterRuns(runs, { bench: '', node: 'spark2', status: '' }).map((r) => r.id)).toEqual(['b', 'c']);
    expect(filterRuns(runs, { bench: 'gpu-matmul', node: '', status: 'succeeded' }).map((r) => r.id)).toEqual(['c', 'a']);
  });
  it('summarises params that differ from the defaults', () => {
    expect(paramsSummary(MATMUL, defaultParams(MATMUL))).toBe('Default parameters');
    expect(paramsSummary(MATMUL, { ...defaultParams(MATMUL), size: '16384', dtypes: ['fp8'] })).toBe('Precisions FP8 · Matrix size 16384');
    expect(paramsSummary(RDMA, { ...defaultParams(RDMA), rail: 'B' })).toBe('Rail B');
  });
});

describe('store', () => {
  it('never moves a run backwards and keeps node states from fuller copies', () => {
    const done = run({ id: 'x', status: 'succeeded', node_states: { spark1: {} as never } });
    const stale = run({ id: 'x', status: 'running', progress: 0.5 });
    expect(mergeRun(done, stale)).toBe(done);
    const listCopy = run({ id: 'x', status: 'succeeded', phase: 'later' });
    delete listCopy.node_states;
    expect(mergeRun(done, listCopy)).toMatchObject({ phase: 'later', node_states: { spark1: {} } });
  });
  it('keeps at most N runs, evicting the oldest finished ones but never an active run', () => {
    const runs = Object.fromEntries(
      [run({ id: 'old-active', created_ts: 0, status: 'running' }), ...Array.from({ length: 5 }, (_, i) => run({ id: `r${i}`, created_ts: i + 1 }))].map((r) => [r.id, r]),
    );
    expect(Object.keys(boundRuns(runs, 3)).sort()).toEqual(['old-active', 'r3', 'r4']);
  });
});

describe('compare', () => {
  const a = run({ id: 'a' });
  const b = run({ id: 'b' });
  const c = run({ id: 'c', params: { ...a.params, size: '16384' }, params_key: 'other' });
  const cmp: BenchCompare = {
    runs: [a, b],
    metrics: [
      { metric: 'bf16', label: 'BF16', unit: 'TFLOPS', better: 'higher', node_id: 'spark1', values: { a: 400, b: 360 } },
      { metric: 'lat', label: 'Latency', unit: 'µs', better: 'lower', node_id: null, values: { a: 2, b: 1.5 } },
      { metric: 'fp4', label: 'FP4', unit: 'TFLOPS', better: 'higher', node_id: 'spark1', values: { a: null, b: 900 } },
    ],
  };
  it('builds metric rows with deltas against the first run', () => {
    const rows = compareMatrix(cmp, 5);
    expect(rows[0]?.cells.map((x) => x.delta?.text ?? null)).toEqual([null, '−10.0%']);
    expect(rows[0]?.cells[1]?.delta).toMatchObject({ tone: 'worse', regression: true });
    expect(rows[1]?.cells[1]?.delta).toMatchObject({ tone: 'better', text: '−25.0%' });
    expect(rows[2]?.cells[1]?.delta).toBeNull(); // no reference value
  });
  it('says which parameters differ', () => {
    expect(differingParams([a, b])).toEqual([]);
    expect(differingParams([a, c])).toEqual(['size']);
    expect(differingParams([a, run({ id: 'd', bench_id: 'cpu-throughput' })])).toEqual(['benchmark']);
  });
  it('parses ?ids= into at most four unique ids', () => {
    expect(parseCompareIds('?ids=a,b,,a,c,d,e')).toEqual(['a', 'b', 'c', 'd']);
    expect(parseCompareIds('')).toEqual([]);
  });
});

describe('run series and soak stats', () => {
  it('reads node-prefixed keys and relative time', () => {
    const p = parseRunSeries(run({ id: 's', nodes: ['spark1', 'spark2'], started_ts: 1000, series: { 't': [0, 1, 2], 'spark1.gpu0.sm_mhz': [2000, 2100, 2050], 'spark2:temp_c': [60, 61, 62], 'junk': [1] } }));
    expect(p.ts.spark1).toEqual([1000, 1001, 1002]);
    expect(p.byNode.spark1?.sm_mhz).toEqual([2000, 2100, 2050]);
    expect(p.byNode.spark2?.temp_c).toEqual([60, 61, 62]);
  });
  it('spreads samples over the run when there is no time key', () => {
    const p = parseRunSeries(run({ id: 's', started_ts: 0, finished_ts: 10, series: { sm_mhz: [1, 2, 3] } }));
    expect(p.ts.spark1).toEqual([0, 5, 10]);
  });
  it('computes clock stability, peak temperature, throttling by reason and first vs last minute', () => {
    const ts = Array.from({ length: 180 }, (_, i) => i);
    const stats = soakStats(ts, {
      sm_mhz: ts.map((i) => (i % 2 ? 2000 : 2200)),
      temp_c: ts.map((i) => 60 + i / 10),
      throttle_mask: ts.map((i) => (i < 90 ? 0 : i < 135 ? 0x4 : 0x24)),
      tflops: ts.map((i) => (i < 60 ? 100 : 90)),
    });
    expect(stats.clockCvPct).toBeCloseTo(4.76, 1);
    expect(stats.maxTemp).toBeCloseTo(77.9);
    expect(stats.throttledAnyPct).toBe(25); // thermal only: the power cap is routine and reported apart
    expect(stats.powerCappedPct).toBe(50);
    expect(stats.throttled).toEqual([
      { title: 'Power cap', severity: 'info', pct: 50 },
      { title: 'Thermal limit', severity: 'warning', pct: 25 },
    ]);
    expect(stats.firstMinuteTflops).toBeCloseTo(100 - 10 / 61);
    expect(stats.lastMinuteTflops).toBe(90);
  });
  it('takes first vs last minute throughput from the payload results once the run has them', async () => {
    const { withSoakResults } = await import('./model');
    const ts = Array.from({ length: 180 }, (_, i) => i);
    // the 1 Hz samples of real run 0muykplobp9x read 95.07 -> 93.97; the payload's every-window means 94.631 -> 93.691
    const sampled = soakStats(ts, { tflops: ts.map((i) => (i < 60 ? 95.07 : 93.97)) });
    const results = [
      result({ metric: 'tflops_first', value: 94.631, node_id: 'spark1' }),
      result({ metric: 'tflops_last', value: 93.691, node_id: 'spark1' }),
      result({ metric: 'tflops_change_pct', value: -0.99, node_id: 'spark1' }),
      result({ metric: 'tflops_first', value: 95.528, node_id: 'spark2' }),
    ];
    const s1 = withSoakResults(sampled, results, 'spark1');
    expect([s1.firstMinuteTflops, s1.lastMinuteTflops, s1.tflopsChangePct]).toEqual([94.631, 93.691, -0.99]);
    expect(withSoakResults(sampled, results, 'spark2')).toBe(sampled); // incomplete: keep the series' figures
    expect(withSoakResults(sampled, [], 'spark1')).toBe(sampled); // live run: no results yet
    // a 1-minute soak: the payload compares the first and last 20 s (real run 0muymdjyhkob)
    const short = withSoakResults(soakStats([], {}), [result({ metric: 'tflops_first', value: 94.675, extras: { window_s: 20 } }), result({ metric: 'tflops_last', value: 94.553, extras: { window_s: 20 } })], 'spark1');
    expect([short.firstMinuteTflops, short.tflopsWindowS, short.hasTflops]).toEqual([94.675, 20, true]);
    expect(short.tflopsChangePct).toBeCloseTo(-0.129, 2);
    expect(s1.tflopsWindowS).toBeUndefined();
  });
});

describe('competition', () => {
  const sample = (over: Partial<Sample> = {}): Sample =>
    ({
      node_id: 'spark1',
      ts: 0,
      seq: 0,
      interval_ms: 1000,
      gpu: [{ index: 0, util: 96 }],
      cpu: { util: 12 },
      disk: [{ name: 'nvme0n1', busy_pct: 3 }],
      net: [{ name: 'enp1s0f1np1', rx_bps: 2e9, tx_bps: 1e9 }],
      procs: [{ pid: 1, name: 'python', cmdline: 'python serve_stats.py', gpu_mem: 8e10, model: 'DeepSeek-V4.1-Flash-EXL3', container: 'c5-2B-r0' }],
      ...over,
    }) as unknown as Sample;

  it('names the workload a GPU bench will compete with', () => {
    const [c] = competition(MATMUL, ['spark1'], () => sample());
    expect(c?.busy).toBe(true);
    expect(c?.text).toBe('spark1 is currently serving DeepSeek-V4.1-Flash-EXL3 at 96% GPU; results will be lower and the workload will slow down.');
  });
  it('says when a node is idle or has no data', () => {
    const idle = sample({ gpu: [{ index: 0, util: 0 }] as Sample['gpu'], procs: [] });
    expect(competition(MATMUL, ['spark1'], () => idle)[0]).toMatchObject({ busy: false, text: 'spark1 GPU is idle (0%).' });
    expect(competition(MATMUL, ['spark9'], () => null)[0]).toStrictEqual({ node: 'spark9', busy: false, stale: true, text: 'spark9 has not reported live data, so its current load is unknown.' });
  });
  it("reads GPU 0's load by index, not another vendor's GPU that came first", () => {
    const amdOnly = sample({ gpu: [{ index: 1, util: 96 }] as Sample['gpu'], procs: [] });
    expect(competition(MATMUL, ['spark1'], () => amdOnly)[0]?.text).toBe('spark1 GPU is idle.');
  });
  it('keeps the GB10 sentences word for word while the node reports', () => {
    const on = (s: Sample) => competition(MATMUL, ['spark1'], () => s, undefined, undefined, undefined, () => 'online')[0];
    expect(on(sample())).toStrictEqual({ node: 'spark1', busy: true, text: 'spark1 is currently serving DeepSeek-V4.1-Flash-EXL3 at 96% GPU; results will be lower and the workload will slow down.' });
    expect(on(sample({ gpu: [] }))).toStrictEqual({ node: 'spark1', busy: true, text: 'spark1 is currently serving DeepSeek-V4.1-Flash-EXL3; results will be lower and the workload will slow down.' });
    expect(on(sample({ procs: [] }))).toStrictEqual({ node: 'spark1', busy: true, text: 'spark1 GPU is 96% busy; results will be lower and the workload will slow down.' });
    expect(on(sample({ gpu: [{ index: 0, util: 3 }] as Sample['gpu'], procs: [] }))).toStrictEqual({ node: 'spark1', busy: false, text: 'spark1 GPU is idle (3%).' });
  });
  it('never judges a node that is not reporting idle or busy, and says what it last saw', () => {
    const CPU_BENCH = { ...MATMUL, category: 'cpu' as const };
    const STORAGE = { ...MATMUL, category: 'storage' as const };
    const railsInfo = () => [{ name: 'enp1s0f1np1', role: 'interconnect', label: 'Interconnect A', nic_model: 'ConnectX-7', rail: 'A' }] as never;
    const on = (spec: Pick<BenchSpec, 'category' | 'impact'>, s: Sample, status: NodeStatus = 'stale') => competition(spec, ['spark1'], () => s, railsInfo, undefined, undefined, () => status)[0]?.text;
    for (const status of ['stale', 'offline', 'error', 'connecting'] as const) {
      for (const spec of [MATMUL, CPU_BENCH, STORAGE, RDMA]) expect(competition(spec, ['spark1'], () => sample(), railsInfo, undefined, undefined, () => status)[0]).toMatchObject({ busy: false, stale: true });
    }
    expect(on(MATMUL, sample())).toBe('spark1 is not reporting; it was serving DeepSeek-V4.1-Flash-EXL3 at 96% GPU when it last reported, so its current GPU load is unknown.');
    expect(on(MATMUL, sample({ gpu: [] }))).toBe('spark1 is not reporting; it was serving DeepSeek-V4.1-Flash-EXL3 when it last reported, so its current GPU load is unknown.');
    expect(on(MATMUL, sample({ gpu: [{ index: 0, util: 3 }] as Sample['gpu'], procs: [] }))).toBe('spark1 is not reporting; its GPU was 3% busy when it last reported, so its current GPU load is unknown.');
    expect(on(MATMUL, sample({ gpu: [], procs: [] }))).toBe('spark1 is not reporting, so its current GPU load is unknown.');
    expect(on(CPU_BENCH, sample())).toBe('spark1 is not reporting; its CPUs were 12% busy when it last reported, so its current CPU load is unknown.');
    expect(on(STORAGE, sample())).toBe('spark1 is not reporting; nvme0n1 was 3% busy when it last reported, so its current storage load is unknown.');
    expect(on(STORAGE, sample({ disk: [] }))).toBe('spark1 is not reporting, so its current storage load is unknown.');
    expect(on(RDMA, sample())).toBe('spark1 is not reporting; its link carried rail A 16.0 Gb/s in / 8.0 Gb/s out when it last reported, so its current ConnectX-7 traffic is unknown.');
    expect(on(RDMA, sample({ net: [] }))).toBe('spark1 is not reporting; it was serving DeepSeek-V4.1-Flash-EXL3 when it last reported, so its current ConnectX-7 traffic is unknown.');
    expect(on(RDMA, sample({ net: [], procs: [] }))).toBe('spark1 is not reporting; its link was quiet when it last reported, so its current ConnectX-7 traffic is unknown.');
  });
  const rail = (name: string, letter: string | null, label: string, nic_model?: string | null) => ({ name, role: 'interconnect', label, nic_model, rail: letter }) as NetIfInfo;
  const gb10 = () => [rail('enp1s0f1np1', 'A', 'Interconnect A', 'ConnectX-7'), rail('enP2p1s0f1np1', 'B', 'Interconnect B', 'ConnectX-7')];
  const oldAgent = () => [rail('enp1s0f1np1', 'A', 'ConnectX-7 rail A'), rail('enP2p1s0f1np1', 'B', 'ConnectX-7 rail B')];

  it('looks at the interconnect link for interconnect benches, naming rails by their letter', () => {
    expect(competition(RDMA, ['spark1'], () => sample(), gb10)[0]?.text).toBe(
      'spark1 ConnectX-7 traffic (serving DeepSeek-V4.1-Flash-EXL3): rail A 16.0 Gb/s in / 8.0 Gb/s out; results will be lower and the workload will slow down.',
    );
    expect(competition(RDMA, ['spark1'], () => sample(), oldAgent)[0]?.text).toBe(
      'spark1 interconnect traffic (serving DeepSeek-V4.1-Flash-EXL3): rail A 16.0 Gb/s in / 8.0 Gb/s out; results will be lower and the workload will slow down.',
    );
  });
  it('stays busy for a GPU workload on a quiet link, and reports each rail from the recent window', () => {
    const quiet = sample({ net: [{ name: 'enp1s0f1np1', rx_bps: 0, tx_bps: 0 }] as Sample['net'] });
    // Between bursts of a TP=2 model: the instantaneous sample is quiet, the workload is still there.
    const between = competition(RDMA, ['spark1'], () => quiet, gb10)[0];
    expect(between?.busy).toBe(true);
    expect(between?.text).toMatch(/serving DeepSeek.*ConnectX-7 link/);
    const window = () => [
      { name: 'enp1s0f1np1', label: 'rail A', rx: 9.6e9, tx: 9.5e9 },
      { name: 'enP2p1s0f1np1', label: 'rail B', rx: 0, tx: 0 },
    ];
    const idleGpu = sample({ procs: [], net: [] as Sample['net'] });
    expect(competition(RDMA, ['spark1'], () => idleGpu, gb10, window)[0]?.text).toBe(
      'spark1 ConnectX-7 traffic: rail A 76.8 Gb/s in / 76.0 Gb/s out; results will be lower and the workload will slow down.',
    );
    expect(competition(RDMA, ['spark1'], () => idleGpu, gb10)[0]).toMatchObject({ busy: false, text: 'spark1 ConnectX-7 link is quiet.' });
  });
  it('names a spare port carrying traffic by its interface, not a rail letter', () => {
    const spare = () => [...gb10(), rail('enp1s0f0np0', null, 'Interconnect port (no cable)', 'ConnectX-7')];
    const busy = sample({ procs: [], net: [{ name: 'enp1s0f0np0', rx_bps: 1e9, tx_bps: 0 }] as Sample['net'] });
    expect(competition(RDMA, ['spark1'], () => busy, spare)[0]?.text).toBe(
      'spark1 ConnectX-7 traffic: enp1s0f0np0 8.0 Gb/s in / 0.0 Gb/s out; results will be lower and the workload will slow down.',
    );
  });
  it('names a non-ConnectX link by its own model, and an unknown one generically', () => {
    const idleGpu = sample({ procs: [], net: [] as Sample['net'] });
    const e810 = () => [rail('ens1f0', 'A', 'Interconnect A', 'Intel E810-C')];
    const unknown = () => [rail('ens1f0', 'A', 'Interconnect A', null)];
    expect(competition(RDMA, ['spark1'], () => idleGpu, e810)[0]?.text).toBe('spark1 Intel E810-C link is quiet.');
    expect(competition(RDMA, ['spark1'], () => idleGpu, unknown)[0]?.text).toBe('spark1 interconnect link is quiet.');
  });
});

describe('telemetry alignment', () => {
  it('merges nodes onto one rounded time axis with gaps where a node has no sample', async () => {
    const { alignByNode } = await import('./model');
    const out = alignByNode(
      [
        { node: 'spark1', ts: [10.1, 11.0, 12.2], values: { u: [1, 2, 3] } },
        { node: 'spark2', ts: [10.4, 12.9], values: { u: [5, 6] } },
      ],
      ['u', 'missing'],
    );
    expect(out.ts).toEqual([10, 11, 12, 13]);
    expect(out.byKey.u).toEqual([[1, 2, 3, null], [5, null, null, 6]]);
    expect(out.byKey.missing).toEqual([[null, null, null, null], [null, null, null, null]]);
  });
});

describe('small formatters', () => {
  it('formats stopwatch times and metadata labels', async () => {
    const { stopwatch, metaLabel, orderedMeta } = await import('./model');
    expect(stopwatch(42)).toBe('0:42');
    expect(stopwatch(725)).toBe('12:05');
    expect(stopwatch(3723)).toBe('1:02:03');
    expect(metaLabel('sm_mhz_start')).toBe('SM MHz start');
    expect(metaLabel('cuda')).toBe('CUDA');
    expect(orderedMeta({ zeta: 1, cuda: '13.0', driver: '580' }).map(([k]) => k)).toEqual(['driver', 'cuda', 'zeta']);
  });
});

describe('run metadata', () => {
  it('reads per-node metadata from the console shape, agents or a flat dict', async () => {
    const { nodeMeta, runFacts, metaText } = await import('./model');
    const consoleShape = run({ id: 'm', nodes: ['spark1', 'spark2'], metadata: { bench_name: 'GPU matmul', nodes: { spark1: { driver: '580.173.02', cuda: '13.0', gpu: 'NVIDIA GB10' }, spark2: { driver: '580.173.02' } } } });
    expect(Object.keys(nodeMeta(consoleShape))).toEqual(['spark1', 'spark2']);
    // a live run: the agents' states arrive in reporting order, the table still follows the run's node order
    const st = (node_id: string, metadata: Record<string, unknown>, log_tail: string[] = []) => ({ run_id: 'l', bench_id: 'thermal-soak', node_id, role: 'single', status: 'running' as const, progress: 0.1, phase: '', ready: true, started_ts: 1, finished_ts: null, results: [], series: {}, metadata, error: null, log_tail });
    const live = run({ id: 'l', nodes: ['spark1', 'spark2'], node_states: { spark2: st('spark2', { driver: 'b' }), spark1: st('spark1', { driver: 'a' }) } });
    expect(Object.keys(nodeMeta(live))).toEqual(['spark1', 'spark2']);
    expect(runFacts(consoleShape)).toEqual({ driver: '580.173.02', cuda: '13.0', gpu: 'NVIDIA GB10' });
    expect(nodeMeta(run({ id: 'f', metadata: { driver: '1' } }))).toEqual({ spark1: { driver: '1' } });
    expect(metaText('clocks_start', { sm_mhz: 2171 }).replace(/\u00a0/g, ' ')).toBe('2.17 GHz');
    expect(metaText('temps_end', { gpu_c: 71.4 }).replace(/\u00a0/g, ' ')).toBe('71 °C');
    expect(metaText('simulated', true)).toBe('Yes');
  });
  it('shows the agents\' live log until the console saves the run\'s log', async () => {
    const { runLog } = await import('./model');
    const st = (node_id: string, log_tail: string[]) => ({ run_id: 'l', bench_id: 'thermal-soak', node_id, role: 'single', status: 'running' as const, progress: 0.1, phase: '', ready: true, started_ts: 1, finished_ts: null, results: [], series: {}, metadata: {}, error: null, log_tail });
    const live = run({ id: 'l', nodes: ['spark1', 'spark2'], node_states: { spark2: st('spark2', ['soak 600 s']), spark1: st('spark1', ['soak 600 s', 'more']) } });
    expect(runLog(live)).toEqual(['[spark1] soak 600 s', '[spark1] more', '[spark2] soak 600 s']);
    expect(runLog({ ...live, log_tail: ['[spark1] saved'] })).toEqual(['[spark1] saved']);
    expect(runLog(run({ id: 'e' }))).toEqual([]);
  });
  it('keeps recorded telemetry when a list copy without it arrives, and parses it separately', () => {
    const full = run({ id: 't', series: { 'telemetry.spark1.ts': [1], 'telemetry.spark1.util': [90], 'spark1.tflops': [100] } });
    const merged = mergeRun(full, run({ id: 't', series: { 'spark1.tflops': [100] } }));
    expect(Object.keys(merged.series).sort()).toEqual(['spark1.tflops', 'telemetry.spark1.ts', 'telemetry.spark1.util']);
    expect(parseRunSeries(merged, 'telemetry').byNode.spark1).toEqual({ util: [90] });
    expect(parseRunSeries(merged).byNode.spark1).toEqual({ tflops: [100] });
  });
});

describe('metadata snapshots', () => {
  it('formats the start/end telemetry snapshot with units', async () => {
    const { metaText } = await import('./model');
    const t = metaText('start', { mem_used: 2 ** 30 * 92, sm_mhz: 2160, temp_c: 62, power_w: 36.2, throttle_mask: 4 }).replace(/\u00a0/g, ' ');
    expect(t).toBe('Memory used 92.0 GiB · SM clock 2.16 GHz · GPU temp 62 °C · GPU power 36.2 W · Throttling Power cap');
  });

  it('keeps counts whole and spots smoke runs', async () => {
    const { metaText, isSmoke } = await import('./model');
    expect(metaText('cpu_cores', { total: 20, performance: 10 })).toBe('Total 20 · Performance 10');
    expect(metaText('est_duration_s', 48.6).replace(/\s/g, ' ')).toBe('49 s'); // seconds read as a duration
    expect(isSmoke([result({ metric: 'bf16', value: 0.005, extras: { smoke: true } })])).toBe(true);
    expect(isSmoke([result({ metric: 'bf16', value: 95 })])).toBe(false);
  });
});

describe('valueWithUnit matches the live screens', () => {
  it('shows clocks in GHz and temperatures in whole degrees', () => {
    expect(valueWithUnit(1884, 'MHz')).toBe('1.88 GHz');
    expect(valueWithUnit(208, 'MHz')).toBe('208 MHz');
    expect(valueWithUnit(88.04, '°C')).toBe('88 °C');
    expect(valueWithUnit(412.3, 'TFLOPS')).toBe('412 TFLOPS');
  });
  it('shows a count (no unit) as a whole number, not "0.00"', () => {
    expect(valueWithUnit(0, '')).toBe('0'); // tool-eval's safety violations
    expect(valueWithUnit(2, '')).toBe('2');
  });
  it('shows a result that is whole by definition (extras.whole, a tool-eval score) without decimals', () => {
    const score = result({ metric: 'score', unit: '%', value: 89, extras: { headline: true, whole: true } });
    expect(resultText(score)).toBe('89%');
    expect(headlineText([score])).toBe('89%');
    expect(signedFormat(score)(88.6)).toBe('89'); // counting up stays whole
    expect(headlineText([{ ...score, node_id: 'spark1' }, { ...score, node_id: 'spark2', value: 92 }])).toBe('89 / 92 %');
    // Measured percentages keep 3 significant figures, even when they land on a whole number.
    expect(resultText(result({ metric: 'tflops_change_pct', value: -12, unit: '%' }))).toBe('−12.0%');
    expect(resultText(result({ metric: 'completion_rate', value: 86.7, unit: '%' }))).toBe('86.7%');
    expect(valueWithUnit(89, '%')).toBe('89.0%');
  });
});

describe('GPU choice', () => {
  const lost = { message: 'GPU 1 on ws1 is not responding', cause: 'NVML: GPU is lost', fix: 'Reset GPU 1 on ws1' };
  const spec = { ...WS_MATMUL, gpu_options: { ws1: wsGpuOptions({ 1: lost }) } };

  it('picks the first GPU that can run it, keeps a previous pick while it still can, and leaves single-GPU nodes out', () => {
    expect(gpuPick(spec, ['spark1', 'ws1'])).toEqual({ ws1: 0 });
    expect(gpuPick(spec, ['ws1'], { ws1: 2 })).toEqual({ ws1: 2 });
    expect(gpuPick(spec, ['ws1'], { ws1: 1 })).toEqual({ ws1: 0 });
    expect(gpuPick(spec, ['ws1'], { ws1: 9 })).toEqual({ ws1: 0 });
    expect(gpuPick({ gpu_options: { ws1: wsGpuOptions({ 0: lost }) } }, ['ws1'])).toEqual({ ws1: 1 });
    expect(gpuPick(spec, ['spark1'], { ws1: 2 })).toEqual({});
    expect(gpuPick(MATMUL, ['spark1', 'spark2'])).toEqual({});
  });

  it('names the GPU of each node that had a choice, from the run metadata', () => {
    const meta = { nodes: { ws1: { gpu_name: 'NVIDIA RTX 6000 Ada Generation', gpu_index: 2 } } };
    expect(runGpuParts(run({ id: 'a', nodes: ['ws1'], gpu_index: { ws1: 2 }, metadata: meta }))).toEqual(['GPU 2', 'NVIDIA RTX 6000 Ada Generation']);
    expect(runGpuParts(run({ id: 'b', nodes: ['ws1'], gpu_index: { ws1: 2 } }))).toEqual(['GPU 2']);
    expect(runGpuParts(run({ id: 'c', nodes: ['spark1', 'ws1'], gpu_index: { ws1: 3 }, metadata: meta }))).toEqual(['ws1 GPU 3', 'NVIDIA RTX 6000 Ada Generation']);
    expect(runGpuParts(run({ id: 'd', metadata: { nodes: { spark1: { gpu_name: 'NVIDIA GB10' } } } }))).toEqual([]);
  });

  it('says which GPU of a node with a choice the run gets, and nothing new elsewhere', () => {
    expect(runSentence(WS_MATMUL, ['ws1'], { ws1: 2 })).toBe('Runs GPU matmul on ws1 GPU 2.');
    expect(runSentence(WS_MATMUL, ['spark1', 'ws1'], { ws1: 2 })).toBe('Runs GPU matmul on spark1 and ws1 GPU 2.');
    expect(runSentence({ name: 'NCCL all-reduce', min_nodes: 2 }, ['ws1', 'ws2'], { ws1: 2, ws2: 0 })).toBe('Runs NCCL all-reduce between ws1 GPU 2 (source) and ws2 GPU 0 (target).');
    expect(runSentence(MATMUL, ['spark1', 'spark2'])).toBe('Runs GPU matmul on spark1 and spark2.');
  });

  it('lists the GPU index with the other GPU facts in the metadata', () => {
    expect(orderedMeta({ gpu_uuid: 'GPU-x', gpu_name: 'NVIDIA RTX 6000 Ada Generation', role: 'single', gpu_index: 2, hostname: 'ws1' }).map(([k]) => k)).toEqual(['hostname', 'gpu_index', 'gpu_name', 'gpu_uuid', 'role']);
  });
});

describe('run estimate', () => {
  const st = (node_id: string, metadata: Record<string, unknown>) => nodeState({ node_id, bench_id: 'gpu-matmul', metadata });
  it("is the agents' own estimate once reported, else the catalog's for the run's parameters", () => {
    expect(runEstimate(run({ id: 'a', status: 'running', node_states: { spark1: st('spark1', { est_duration_s: 120 }) } }), MATMUL)).toBe(120);
    expect(runEstimate(run({ id: 'b', status: 'running', params: { ...defaultParams(MATMUL), iterations: 100 } }), MATMUL)).toBe(180);
    expect(runEstimate(run({ id: 'c', status: 'running' }), undefined)).toBe(60);
  });
  it('is unknown when an agent reports none, never the GB10 catalog figure', () => {
    const states = { spark1: st('spark1', { est_duration_s: 120 }), ws1: st('ws1', { est_duration_s: null }) };
    expect(runEstimate(run({ id: 'd', status: 'running', nodes: ['spark1', 'ws1'], node_states: states }), MATMUL)).toBeNull();
  });
  it('names the nodes it has no estimate for, from their agents or the catalog', () => {
    const spec = { ...WS_MATMUL, no_estimate: ['ws2'] };
    const states = { spark1: st('spark1', { est_duration_s: 120 }), ws1: st('ws1', { est_duration_s: null }) };
    expect(unestimatedRunNodes(run({ id: 'h', status: 'running', nodes: ['spark1', 'ws1', 'ws2'], node_states: states }), spec)).toEqual(['ws1', 'ws2']);
    expect(unestimatedRunNodes(run({ id: 'i', status: 'running', node_states: { spark1: states.spark1 } }), spec)).toEqual([]);
  });
  it('is unknown from the start on a node the catalog gives no estimate for, and kept on the others', () => {
    const spec = { ...WS_MATMUL, no_estimate: ['ws1'] };
    expect(runEstimate(run({ id: 'e', status: 'queued', nodes: ['ws1'], started_ts: null, finished_ts: null, progress: 0 }), spec)).toBeNull();
    expect(runEstimate(run({ id: 'f', status: 'queued', nodes: ['spark1', 'ws1'], started_ts: null, finished_ts: null, progress: 0 }), spec)).toBeNull();
    expect(runEstimate(run({ id: 'g', status: 'queued', nodes: ['spark1'], started_ts: null, finished_ts: null, progress: 0 }), spec)).toBe(90);
  });
});

describe('competition on a node with a choice of GPU', () => {
  const ws = (utils: Record<number, number>, procs: Sample['procs'] = []) =>
    ({ node_id: 'ws1', gpu: Object.entries(utils).map(([i, util]) => ({ index: Number(i), util })), cpu: { util: 5 }, disk: [], net: [], procs }) as unknown as Sample;
  const serve = { pid: 1, name: 'vllm', cmdline: 'vllm serve nvidia/Llama-3.3-70B-Instruct-FP8', gpu_mem: null, gpu_util: null, model: 'nvidia/Llama-3.3-70B-Instruct-FP8', container: 'vllm-llama70b' };
  const workers = [0, 1, 2, 3].map((g) => ({ pid: 10 + g, name: 'VLLM::Worker_TP', cmdline: `VLLM::Worker_TP${g}`, gpu_mem: 43.4e9, gpu_util: 86, model: null, container: 'vllm-llama70b' }));
  const vllm = [serve, ...workers] as unknown as Sample['procs'];
  const on = (s: Sample, gpu: number, status: NodeStatus = 'online') => competition(WS_MATMUL, ['ws1'], () => s, undefined, undefined, { ws1: gpu }, () => status)[0];

  it('is not idle at 0% while the node serves a model, whose GPUs Sparkline cannot tell', () => {
    expect(on(ws({ 0: 86, 1: 87, 2: 0, 3: 86 }, vllm), 2)).toStrictEqual({
      node: 'ws1',
      busy: true,
      text: 'ws1 GPU 2 is 0% busy, but ws1 is serving vllm-llama70b, which holds 161.7\u00a0GiB of GPU memory; if it shares GPU 2, the run may run out of GPU memory.',
    });
  });
  it('names the load of a busy GPU, and the workload on the node with its GPU memory', () => {
    expect(on(ws({ 0: 86, 2: 0 }, vllm), 0)).toStrictEqual({
      node: 'ws1',
      busy: true,
      text: 'ws1 GPU 0 is 86% busy while ws1 is serving vllm-llama70b, which holds 161.7\u00a0GiB of GPU memory; results will be lower, the workload will slow down and the run may run out of GPU memory.',
    });
    expect(on(ws({ 0: 1, 3: 40 }), 3)?.text).toBe('ws1 GPU 3 is 40% busy; results will be lower and the workload will slow down.');
  });
  it('is idle only with a low load and no GPU process on the node', () => {
    expect(on(ws({ 0: 86, 2: 3 }), 2)).toStrictEqual({ node: 'ws1', busy: false, text: 'ws1 GPU 2 is idle (3%).' });
  });
  it('marks a reading from a node that is not reporting as stale, never idle or busy', () => {
    for (const procs of [[], vllm]) {
      expect(on(ws({ 2: 3 }, procs), 2, 'stale')).toStrictEqual({
        node: 'ws1',
        busy: false,
        stale: true,
        text: 'ws1 is not reporting; GPU 2 was 3% busy when it last reported, so its current load is unknown.',
      });
    }
    expect(on(ws({ 0: 86 }), 2, 'error')).toStrictEqual({ node: 'ws1', busy: false, stale: true, text: 'ws1 is not reporting, so the current load of GPU 2 is unknown.' });
  });
  it('judges the nodes it is told to by their CPUs, never by one of their GPUs', () => {
    const spark = { ...ws({ 0: 0 }), node_id: 'spark1' };
    const cpuSide = (s: Sample) => competition(WS_MEMBW, ['spark1', 'ws1'], (n) => (n === 'ws1' ? s : spark), undefined, undefined, {}, undefined, (n) => n === 'ws1');
    expect(cpuSide(ws({ 0: 86, 2: 3 }, vllm))).toStrictEqual([
      { node: 'spark1', busy: false, text: 'spark1 GPU is idle (0%).' },
      { node: 'ws1', busy: false, text: 'ws1 CPUs are mostly idle (5%).' },
    ]);
    expect(cpuSide({ ...ws({ 0: 86, 2: 3 }), cpu: { util: 60 } } as Sample)[1]).toStrictEqual({ node: 'ws1', busy: true, text: 'ws1 CPUs are 60% busy right now; results will be lower and the workload will slow down.' });
  });
  it('keeps the GB10 sentence for a node without a choice in the same run', () => {
    const spark = { ...ws({ 0: 0 }), node_id: 'spark1' };
    expect(competition(WS_MATMUL, ['spark1', 'ws1'], (n) => (n === 'ws1' ? ws({ 2: 3 }) : spark), undefined, undefined, { ws1: 2 }).map((c) => c.text)).toEqual(['spark1 GPU is idle (0%).', 'ws1 GPU 2 is idle (3%).']);
  });
});
