// Pure view model and parsers for Sparkline's Decode (`llm-decode`) and Prefill (`llm-prefill`)
// benchmark poster cards (Oscilloscope Meter Rows). Shared by RunView, /benchmarks/runs/:id/card,
// and the 2x PNG canvas renderer in ShareCard.tsx so every surface displays identical telemetry.
import type { BenchRun, BenchSpec, RunStatus } from '../../lib/types';
import { bool, isObj, num, safeIsoTime } from './model/json';
import { nodeMeta, runFacts } from './model/meta';

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export type LadderKind = 'decode' | 'prefill';

export interface DecodeLevel {
  level: number;
  streams_ok: number;
  streams_total: number;
  aggregate_tok_s: number | null;
  stream_tok_s: number | null;
  ttft_ms: number | null;
  ttft_p95_ms: number | null;
  completion_tokens: number | null;
  completion_tokens_source: string | null;
  spec_acceptance: number | null;
  wall_s: number | null;
}

export interface DecodeDetail {
  model: string;
  requested_model: string;
  engine: string;
  port: number | null;
  exposure: string | null;
  tags: string[];
  prompt_type: string;
  max_tokens: number | null;
  temperature: number | null;
  thinking: boolean | null;
  fill_to_max: boolean | null;
  warmup_done: boolean | null;
  duration_s: number | null;
  simulated: boolean;
  current_level: number | null;
  levels: DecodeLevel[];
}

export interface PrefillLevel {
  context: string;
  target_tokens: number | null;
  prompt_tokens: number | null;
  cached_tokens: number | null;
  cache_hit: boolean;
  prefill_tok_s: number | null;
  ttft_ms: number | null;
  timing_source: string | null;
  ok: boolean;
  error: string | null;
}

export interface PrefillDetail {
  model: string;
  requested_model: string;
  engine: string;
  port: number | null;
  exposure: string | null;
  tags: string[];
  max_model_len: number | null;
  overhead_ms: number | null;
  warmup_done: boolean | null;
  duration_s: number | null;
  timing_source: string | null;
  simulated: boolean;
  skipped_contexts: string[];
  current_context: string | null;
  levels: PrefillLevel[];
}

export interface TelemetryTrust {
  cluster_label: string | null;
  hardware_label: string | null;
  steady_clocks: boolean | null;
  zero_swap: boolean | null;
  peak_gpu_temp_c: number | null;
  peak_gpu_power_w: number | null;
  samples: number;
}

export interface TelemetryRailItem {
  label: string;
  tone: 'ok' | 'warn' | 'neutral';
}

export interface MeterRow {
  key: string;
  /** Bold left key: `x1`, `x2`, `x4` or `4k`, `64k`, `256k` */
  step: string;
  /** Muted monospace subline: `TTFT 52ms · 1/1 · 2.52x acc` or `4,266 tokens · 0 cached` */
  subline: string;
  /** Primary metric numeric value (null when excluded/failed) */
  primaryValue: number | null;
  /** Formatted primary readout (`166.1`, `5,424.4`, `CACHE HIT`, `FAILED`) */
  primaryText: string;
  /** Unit suffix (`tok/s` or empty when excluded/failed) */
  primaryUnit: string;
  /** Secondary column value (`42.1` or `808ms`) */
  secondaryText: string;
  /** Secondary column unit (`tok/s` for Decode, empty for Prefill TTFT) */
  secondaryUnit: string;
  /** Proportional meter width in 0..1 */
  barRatio: number;
  isPeak: boolean;
  state: 'ok' | 'excluded' | 'failed' | 'active';
}

export interface LadderCardData {
  kind: LadderKind;
  /** Category kicker: "DECODE BENCHMARK" or "PREFILL BENCHMARK" */
  categoryLabel: string;
  /** Accessible title ("Decode benchmark" / "Prefill benchmark") */
  title: string;
  /** Bold model headline (never raw endpoint URL) */
  modelName: string;
  /** Single crisp monospace meta line */
  metaLine: string;
  /** Top-right hardware signature: "2x DGX Spark · GB10" */
  clusterLabel: string;
  status: RunStatus;
  /** Status label next to tiny dot: "COMPLETED" / "RUNNING" / "FAILED" */
  statusLabel: string;
  /** Hero peak readout paired with the header micro-sparkline */
  peakText: string;
  peakCaption: string;
  /** Normalized 0..1 values for the signature header micro-sparkline (null gaps skipped) */
  sparkPoints: number[];
  /** Column headers above meter rows: [LEFT, PRIMARY, SECONDARY] */
  columns: [string, string, string];
  rows: MeterRow[];
  rail: TelemetryRailItem[];
  footnote: string;
  dateIso: string;
  simulated: boolean;
  node: string;
  /** Plain-text description for aria-label, alt attributes, and clipboard fallback. */
  summaryText: string;
}

export function isLadderBench(benchId: string): benchId is 'llm-decode' | 'llm-prefill' {
  return benchId === 'llm-decode' || benchId === 'llm-prefill';
}

function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
}

export function formatTokS1(v: number): string {
  return v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1);
}

export function formatTokSExact(v: number): string {
  return v >= 1000
    ? v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    : v.toFixed(1);
}

export function formatInt(v: number): string {
  return Math.round(v).toLocaleString('en-US');
}

export function formatTtft(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  return s >= 100 ? `${s.toFixed(1)}s` : `${s.toFixed(2)}s`;
}

export function formatDurationCompact(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const m = mins % 60;
  return `${hrs}h ${String(m).padStart(2, '0')}m`;
}

export function formatPromptType(kind: string): string {
  const k = kind.trim().toLowerCase();
  return !k || k === 'prose' ? 'Prose' : kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function parseDecodeDetail(raw: unknown): DecodeDetail | null {
  if (!isObj(raw)) return null;
  const src = isObj(raw.decode) ? raw.decode : raw;
  if (!Array.isArray(src.levels)) return null;
  const levels: DecodeLevel[] = [];
  for (const item of src.levels) {
    if (!isObj(item)) continue;
    const level = num(item.level);
    if (level === null || level < 1) continue;
    const streamsTotal = num(item.streams_total) ?? level;
    const streamsOk = num(item.streams_ok) ?? 0;
    levels.push({
      level: Math.round(level),
      streams_ok: Math.round(streamsOk),
      streams_total: Math.round(streamsTotal),
      aggregate_tok_s: num(item.aggregate_tok_s),
      stream_tok_s: num(item.stream_tok_s),
      ttft_ms: num(item.ttft_ms),
      ttft_p95_ms: num(item.ttft_p95_ms),
      completion_tokens: num(item.completion_tokens),
      completion_tokens_source: strOrNull(item.completion_tokens_source),
      spec_acceptance: num(item.spec_acceptance),
      wall_s: num(item.wall_s),
    });
  }
  levels.sort((a, b) => a.level - b.level);
  return {
    model: strOrNull(src.model) ?? '',
    requested_model: strOrNull(src.requested_model) ?? '',
    engine: strOrNull(src.engine) ?? '',
    port: num(src.port),
    exposure: strOrNull(src.exposure),
    tags: strList(src.tags),
    prompt_type: strOrNull(src.prompt_type) ?? 'prose',
    max_tokens: num(src.max_tokens),
    temperature: num(src.temperature),
    thinking: bool(src.thinking),
    fill_to_max: bool(src.fill_to_max),
    warmup_done: bool(src.warmup_done),
    duration_s: num(src.duration_s),
    simulated: src.simulated === true,
    current_level: num(src.current_level),
    levels,
  };
}

export function parsePrefillDetail(raw: unknown): PrefillDetail | null {
  if (!isObj(raw)) return null;
  const src = isObj(raw.prefill) ? raw.prefill : raw;
  if (!Array.isArray(src.levels)) return null;
  const levels: PrefillLevel[] = [];
  for (const item of src.levels) {
    if (!isObj(item)) continue;
    const context = strOrNull(item.context);
    if (!context) continue;
    const cacheHit = item.cache_hit === true;
    const ok = item.ok !== false;
    levels.push({
      context,
      target_tokens: num(item.target_tokens),
      prompt_tokens: num(item.prompt_tokens),
      cached_tokens: num(item.cached_tokens),
      cache_hit: cacheHit,
      prefill_tok_s: cacheHit ? null : num(item.prefill_tok_s),
      ttft_ms: num(item.ttft_ms),
      timing_source: strOrNull(item.timing_source),
      ok,
      error: strOrNull(item.error),
    });
  }
  return {
    model: strOrNull(src.model) ?? '',
    requested_model: strOrNull(src.requested_model) ?? '',
    engine: strOrNull(src.engine) ?? '',
    port: num(src.port),
    exposure: strOrNull(src.exposure),
    tags: strList(src.tags),
    max_model_len: num(src.max_model_len),
    overhead_ms: num(src.overhead_ms),
    warmup_done: bool(src.warmup_done),
    duration_s: num(src.duration_s),
    timing_source: strOrNull(src.timing_source),
    simulated: src.simulated === true,
    skipped_contexts: strList(src.skipped_contexts),
    current_context: strOrNull(src.current_context),
    levels,
  };
}

export function parseTelemetryTrust(run: Pick<BenchRun, 'metadata'>): TelemetryTrust | null {
  const raw = run.metadata.telemetry_trust;
  if (!isObj(raw)) return null;
  return {
    cluster_label: strOrNull(raw.cluster_label),
    hardware_label: strOrNull(raw.hardware_label),
    steady_clocks: bool(raw.steady_clocks),
    zero_swap: bool(raw.zero_swap),
    peak_gpu_temp_c: num(raw.peak_gpu_temp_c),
    peak_gpu_power_w: num(raw.peak_gpu_power_w),
    samples: Math.max(0, Math.round(num(raw.samples) ?? 0)),
  };
}

export function ladderNodes(run: Pick<BenchRun, 'bench_id' | 'nodes' | 'node_states'>): string[] {
  if (!isLadderBench(run.bench_id)) return [];
  const parser = run.bench_id === 'llm-decode' ? parseDecodeDetail : parsePrefillDetail;
  const states = run.node_states ?? {};
  const ordered = run.nodes.filter((n) => parser(states[n]?.detail) || parser(states[n]?.live));
  const extra = Object.keys(states).filter((n) => !ordered.includes(n) && (parser(states[n]?.detail) || parser(states[n]?.live)));
  return [...ordered, ...extra];
}

function isRunSimulated(run: BenchRun, detailSimulated: boolean): boolean {
  if (detailSimulated) return true;
  if (run.results.some(({ extras: e }) => e.simulated === true || e.completion_tokens_source === 'simulated')) return true;
  return Object.values(nodeMeta(run)).some((m) => m.suite_git === 'demo' || m.simulated === true);
}

function statusWord(status: RunStatus): string {
  if (status === 'succeeded') return 'COMPLETED';
  if (status === 'running') return 'RUNNING';
  if (status === 'queued') return 'QUEUED';
  if (status === 'cancelled') return 'CANCELLED';
  return 'FAILED';
}

function resolveClusterLabel(run: BenchRun, trust: TelemetryTrust | null): string {
  if (trust?.cluster_label) return trust.cluster_label;
  if (trust?.hardware_label) return trust.hardware_label;
  const f = runFacts(run);
  if (f.gpu) return run.nodes.length > 1 ? `${run.nodes.length}x ${f.gpu}` : f.gpu;
  return run.nodes.join(', ') || 'Sparkline';
}

function resolveDurationS(run: BenchRun, detailDuration: number | null): number | null {
  if (detailDuration !== null && detailDuration >= 0) return detailDuration;
  if (run.started_ts != null && run.finished_ts != null && run.finished_ts >= run.started_ts) {
    return run.finished_ts - run.started_ts;
  }
  return null;
}

function resolvePort(run: BenchRun, detailPort: number | null): number | null {
  if (detailPort !== null && detailPort > 0) return Math.round(detailPort);
  const metaPort = num(run.metadata.endpoint_port);
  return metaPort !== null && metaPort > 0 ? Math.round(metaPort) : null;
}

function buildTelemetryRail(
  trust: TelemetryTrust | null,
  warmupDone: boolean | null,
  prefillExtra?: { cacheHits: number; allZeroCached: boolean },
): TelemetryRailItem[] {
  const items: TelemetryRailItem[] = [];
  if (trust && trust.samples > 0) {
    if (trust.steady_clocks === true) items.push({ label: 'Steady clocks', tone: 'ok' });
    else if (trust.steady_clocks === false) items.push({ label: 'Clocks throttled', tone: 'warn' });
    if (trust.zero_swap === true) items.push({ label: '0 swap', tone: 'ok' });
    else if (trust.zero_swap === false) items.push({ label: 'Swap active', tone: 'warn' });
    const peakParts = [
      trust.peak_gpu_temp_c !== null ? `${Math.round(trust.peak_gpu_temp_c)}°C` : null,
      trust.peak_gpu_power_w !== null ? `${Math.round(trust.peak_gpu_power_w)}W` : null,
    ].filter((x): x is string => Boolean(x));
    if (peakParts.length) items.push({ label: `Peak ${peakParts.join(' · ')}`, tone: 'neutral' });
  }
  if (warmupDone === true) items.push({ label: 'Warmup excluded', tone: 'ok' });
  if (prefillExtra) {
    if (prefillExtra.cacheHits > 0) {
      items.push({
        label: `${prefillExtra.cacheHits} cache ${prefillExtra.cacheHits === 1 ? 'hit' : 'hits'} excluded`,
        tone: 'warn',
      });
    } else if (prefillExtra.allZeroCached) {
      items.push({ label: '0 cached', tone: 'ok' });
    }
  }
  return items;
}

export function extractLadderCard(run: BenchRun, spec?: BenchSpec, pickedNode?: string): LadderCardData | null {
  if (!isLadderBench(run.bench_id)) return null;
  const nodes = ladderNodes(run);
  const node = pickedNode && nodes.includes(pickedNode) ? pickedNode : (nodes[0] ?? run.nodes[0] ?? '');
  const state = run.node_states?.[node];
  const trust = parseTelemetryTrust(run);
  const clusterLabel = resolveClusterLabel(run, trust);
  const dateIso = safeIsoTime(run.finished_ts ?? run.created_ts)?.slice(0, 10) ?? '';

  if (run.bench_id === 'llm-decode') {
    const d = parseDecodeDetail(state?.detail) ?? parseDecodeDetail(state?.live);
    if (!d) return null;
    const port = resolvePort(run, d.port);
    const modelName = d.model || d.requested_model || strOrNull(run.params.model) || 'Unknown model';
    const dur = resolveDurationS(run, d.duration_s);

    const metaParts = [
      port ? `:${port}` : null,
      d.engine || null,
      formatPromptType(d.prompt_type),
      d.max_tokens !== null ? `${Math.round(d.max_tokens)} tok` : null,
      d.temperature !== null ? `t=${Number(d.temperature.toFixed(2))}` : null,
      d.thinking !== null ? `thinking ${d.thinking ? 'on' : 'off'}` : null,
      dur !== null ? formatDurationCompact(dur) : null,
    ].filter((x): x is string => Boolean(x));

    const maxAgg = d.levels.reduce((best, l) => Math.max(best, l.aggregate_tok_s ?? 0), 0);
    const peakLevel = d.levels.find((l) => l.aggregate_tok_s !== null && l.aggregate_tok_s === maxAgg) ?? null;
    const sparkPoints = maxAgg > 0
      ? d.levels
          .map((l) => l.aggregate_tok_s)
          .filter((v): v is number => v !== null && v > 0)
          .map((v) => Math.max(0.06, Math.min(1, v / maxAgg)))
      : [];

    const rows: MeterRow[] = d.levels.map((l) => {
      const hasAgg = l.aggregate_tok_s !== null && l.aggregate_tok_s > 0;
      const failed = l.streams_ok === 0 && !hasAgg;
      const subParts = [
        l.ttft_ms !== null ? `TTFT ${formatTtft(l.ttft_ms)}` : null,
        `${l.streams_ok}/${l.streams_total}`,
        l.spec_acceptance !== null ? `${l.spec_acceptance.toFixed(2)}x acc` : null,
      ].filter((x): x is string => Boolean(x));
      return {
        key: `x${l.level}`,
        step: `x${l.level}`,
        subline: subParts.join(' · '),
        primaryValue: hasAgg ? l.aggregate_tok_s : null,
        primaryText: l.aggregate_tok_s !== null ? formatTokSExact(l.aggregate_tok_s) : (failed ? 'FAILED' : '—'),
        primaryUnit: l.aggregate_tok_s !== null ? 'tok/s' : '',
        secondaryText: l.stream_tok_s !== null ? formatTokSExact(l.stream_tok_s) : '—',
        secondaryUnit: l.stream_tok_s !== null ? 'tok/s' : '',
        barRatio: hasAgg && maxAgg > 0 ? Math.min(1, (l.aggregate_tok_s ?? 0) / maxAgg) : 0,
        isPeak: hasAgg && maxAgg > 0 && l.aggregate_tok_s === maxAgg,
        state: failed ? 'failed' : (d.current_level === l.level ? 'active' : 'ok'),
      };
    });

    const rail = buildTelemetryRail(trust, d.warmup_done);
    const footnote = d.warmup_done
      ? 'Aggregate: total decode tok/s across concurrent streams. Stream: per-stream mean decode. Unmeasured warmup excluded.'
      : 'Aggregate: total decode tok/s across concurrent streams. Stream: per-stream mean decode.';
    const simulated = isRunSimulated(run, d.simulated);
    const summaryText = [
      `${spec?.name ?? 'Decode benchmark'}: ${modelName} on ${clusterLabel}`,
      simulated ? 'Simulated' : '',
      peakLevel?.aggregate_tok_s != null ? `Peak ${formatTokSExact(peakLevel.aggregate_tok_s)} tok/s at x${peakLevel.level}` : '',
    ].filter(Boolean).join('. ');

    return {
      kind: 'decode',
      categoryLabel: 'DECODE BENCHMARK',
      title: spec?.name ?? 'Decode benchmark',
      modelName,
      metaLine: metaParts.join(' · '),
      clusterLabel,
      status: run.status,
      statusLabel: statusWord(run.status),
      peakText: peakLevel?.aggregate_tok_s != null ? formatTokSExact(peakLevel.aggregate_tok_s) : '—',
      peakCaption: 'PEAK TOK/S',
      sparkPoints,
      columns: ['LOAD', 'AGGREGATE', 'STREAM'],
      rows,
      rail,
      footnote,
      dateIso,
      simulated,
      node,
      summaryText,
    };
  }

  // Prefill benchmark
  const p = parsePrefillDetail(state?.detail) ?? parsePrefillDetail(state?.live);
  if (!p) return null;
  const port = resolvePort(run, p.port);
  const modelName = p.model || p.requested_model || strOrNull(run.params.model) || 'Unknown model';
  const dur = resolveDurationS(run, p.duration_s);

  const firstCtx = p.levels[0]?.context ?? '';
  const lastCtx = p.levels[p.levels.length - 1]?.context ?? '';
  const spanText = firstCtx && lastCtx && firstCtx !== lastCtx ? `${firstCtx} → ${lastCtx}` : (firstCtx || '—');
  const metaParts = [
    port ? `:${port}` : null,
    p.engine || null,
    p.levels.length ? `${spanText} ctx` : null,
    dur !== null ? formatDurationCompact(dur) : null,
    p.skipped_contexts.length && p.max_model_len ? `capped ${formatInt(p.max_model_len)}` : null,
  ].filter((x): x is string => Boolean(x));

  const validLevels = p.levels.filter((l) => l.ok && !l.cache_hit && l.prefill_tok_s !== null && l.prefill_tok_s > 0);
  const maxPrefill = validLevels.reduce((best, l) => Math.max(best, l.prefill_tok_s ?? 0), 0);
  const peakLevel = validLevels.find((l) => l.prefill_tok_s === maxPrefill) ?? null;
  const sparkPoints = maxPrefill > 0
    ? validLevels.map((l) => Math.max(0.06, Math.min(1, (l.prefill_tok_s ?? 0) / maxPrefill)))
    : [];

  let cacheHits = 0;
  let zeroCachedCount = 0;
  let okCount = 0;
  for (const l of p.levels) {
    if (l.cache_hit) cacheHits += 1;
    if (l.ok && !l.cache_hit) {
      okCount += 1;
      if (l.cached_tokens === 0) zeroCachedCount += 1;
    }
  }

  const rows: MeterRow[] = p.levels.map((l) => {
    const valid = l.ok && !l.cache_hit && l.prefill_tok_s !== null && l.prefill_tok_s > 0;
    const stateKind: MeterRow['state'] = l.cache_hit
      ? 'excluded'
      : !l.ok
        ? 'failed'
        : p.current_context === l.context
          ? 'active'
          : 'ok';
    const subParts = [
      l.prompt_tokens !== null ? `${formatInt(l.prompt_tokens)} tokens` : null,
      l.cache_hit
        ? `${l.cached_tokens !== null ? `${formatInt(l.cached_tokens)} ` : ''}cached · excluded`
        : !l.ok
          ? (l.error ? l.error.slice(0, 40) : 'request failed')
          : l.cached_tokens !== null
            ? `${formatInt(l.cached_tokens)} cached`
            : null,
    ].filter((x): x is string => Boolean(x));

    return {
      key: l.context,
      step: l.context,
      subline: subParts.join(' · '),
      primaryValue: valid ? l.prefill_tok_s : null,
      primaryText: l.cache_hit
        ? 'CACHE HIT'
        : !l.ok
          ? 'FAILED'
          : l.prefill_tok_s !== null
            ? formatTokSExact(l.prefill_tok_s)
            : '—',
      primaryUnit: valid && l.prefill_tok_s !== null ? 'tok/s' : '',
      secondaryText: l.ttft_ms !== null ? formatTtft(l.ttft_ms) : '—',
      secondaryUnit: '',
      barRatio: valid && maxPrefill > 0 ? Math.min(1, (l.prefill_tok_s ?? 0) / maxPrefill) : 0,
      isPeak: valid && maxPrefill > 0 && l.prefill_tok_s === maxPrefill,
      state: stateKind,
    };
  });

  const rail = buildTelemetryRail(trust, p.warmup_done, {
    cacheHits,
    allZeroCached: okCount > 0 && zeroCachedCount === okCount,
  });
  const overheadNote = p.overhead_ms !== null ? ` (${Math.round(p.overhead_ms)}ms probe)` : '';
  const footnote = `Prefill: server prompt timing, else tokens / (TTFT - request overhead${overheadNote}); cache hits excluded. TTFT: time to first token.`;
  const simulated = isRunSimulated(run, p.simulated);
  const summaryText = [
    `${spec?.name ?? 'Prefill benchmark'}: ${modelName} on ${clusterLabel}`,
    simulated ? 'Simulated' : '',
    peakLevel?.prefill_tok_s != null ? `Peak ${formatTokS1(peakLevel.prefill_tok_s)} tok/s at ${peakLevel.context}` : '',
    spanText !== '—' ? `Span ${spanText}` : '',
  ].filter(Boolean).join('. ');

  return {
    kind: 'prefill',
    categoryLabel: 'PREFILL BENCHMARK',
    title: spec?.name ?? 'Prefill benchmark',
    modelName,
    metaLine: metaParts.join(' · '),
    clusterLabel,
    status: run.status,
    statusLabel: statusWord(run.status),
    peakText: peakLevel?.prefill_tok_s != null ? formatTokS1(peakLevel.prefill_tok_s) : '—',
    peakCaption: 'PEAK TOK/S',
    sparkPoints,
    columns: ['CONTEXT', 'PREFILL', 'TTFT'],
    rows,
    rail,
    footnote,
    dateIso,
    simulated,
    node,
    summaryText,
  };
}
