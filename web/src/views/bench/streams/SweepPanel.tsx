// After a sweep: how the server scaled from one stream to many. Three small multiples share a tested level
// axis — output tokens/s, decode tokens/s per request p10–p50, time to first token p50–p95 — with the peak-throughput level
// emphasised in each and hover linked across them; the table below holds every value (the charts' table view).
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge } from '../../../design/components/Badge';
import { Panel } from '../../../design/components/Panel';
import { Table, type Column } from '../../../design/components/Table';
import { axisLabels } from '../../../charts/theme';
import { formatPercent } from '../../../lib/format';
import type { CapacityTargets } from '../../../lib/prefs';
import type { RunStatus } from '../../../lib/types';
import { formatValue, valueWithUnit } from '../model';
import { assessCapacity } from './capacity';
import { CapacityPlanner } from './CapacityPlanner';
import { useCapacityEditor } from './capacityTargets';
import { formatMs, formatTokS, niceTicks, peakLevel, scalingEfficiency, type LevelStats } from './model';
import { useWidth } from './useWidth';

const plural = (n: number) => `${n} ${n === 1 ? 'stream' : 'streams'}`;
const tokS = (n: number) => `${formatTokS(n)} tok/s`;
const percent = (share: number | null) => formatPercent(share === null ? null : share * 100);
/** Milliseconds on the axis, or seconds for every tick once the axis passes one second. */
const msAxis = (n: number, top: number) => (top >= 1000 ? `${Number((n / 1000).toPrecision(3))} s` : `${Math.round(n)} ms`);

interface Series {
  label: string;
  values: readonly (number | null)[];
}

interface ChartProps {
  title: string;
  levels: readonly number[];
  /** The bars, and optionally a whisker for the higher percentile. */
  series: readonly [Series] | readonly [Series, Series];
  target?: { value: number; label: string };
  caption?: string;
  /** Readout text with its unit ("412 tok/s"). */
  format: (n: number) => string;
  /** Axis tick text; `top` is the axis maximum, for picking one unit for every tick. */
  axis: (n: number, top: number) => string;
  /** Value printed on the emphasised bar (none for whiskered charts). */
  label?: (n: number) => string;
  peak: number | null;
  match: number | null;
  hover: number | null;
  onHover: (level: number | null) => void;
  legend?: ReactNode;
}

const H = 156;
const TOP = 22;
const BOTTOM = 24;

/** A bar with rounded data end (top) and a square base. */
function barPath(x: number, w: number, top: number, base: number): string {
  const r = Math.min(4, w / 2, Math.max(0, base - top));
  return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${base}Z`;
}

function LevelChart({ title, levels, series, format, axis, label, peak, match, hover, onHover, legend, target, caption }: ChartProps) {
  const [ref, width] = useWidth(320);
  const [bars, whiskers] = series;
  const all = series.flatMap((s) => s.values).filter((v): v is number => v != null);
  const { ticks, top } = niceTicks(Math.max(...all, 0) * 1.04, 3);
  const tickText = axisLabels(ticks, (n) => axis(n, top));
  const left = Math.max(...tickText.map((t) => t.length)) * 6.4 + 12;
  const right = 8;
  const innerW = Math.max(40, width - left - right);
  // Give each tested level its own slot. The last two can be as close as 16 and 17 streams.
  const inset = Math.min(30, innerW / (2 * Math.max(1, levels.length)));
  const step = (innerW - 2 * inset) / Math.max(1, levels.length - 1);
  const x = (level: number) => left + inset + levels.indexOf(level) * step;
  const y = (v: number) => TOP + (1 - v / (top || 1)) * (H - TOP - BOTTOM);
  const bw = Math.max(6, Math.min(22, 0.62 * step));
  const base = y(0);
  const i = hover === null ? -1 : levels.indexOf(hover);
  const hx = i >= 0 ? x(levels[i] ?? 0) : 0;
  const peakValue = peak === null ? null : bars.values[levels.indexOf(peak)];

  const descriptions = levels.map((l, k) => {
    const readings = series.map((s) => {
      const v = s.values[k];
      return `${legend ? `${s.label} ` : ''}${v == null ? 'not measured' : format(v)}`;
    });
    return `${plural(l)} ${readings.join(', ')}`;
  });
  const summary = [
    `${title}: ${descriptions.join('; ')}.`,
    target && `${target.label}.`,
    peak !== null && `Peak output at ${plural(peak)}.`,
    match !== null && `Highest match at ${plural(match)}.`,
  ].filter(Boolean).join(' ');

  const nearest = (clientX: number, el: HTMLElement) => {
    const px = clientX - el.getBoundingClientRect().left;
    let best = levels[0] ?? null;
    for (const l of levels) if (best === null || Math.abs(x(l) - px) < Math.abs(x(best) - px)) best = l;
    return best;
  };
  const onKey = (e: KeyboardEvent) => {
    const at = hover === null ? -1 : levels.indexOf(hover);
    const next = e.key === 'ArrowRight' ? Math.min(levels.length - 1, at + 1) : e.key === 'ArrowLeft' ? Math.max(0, at < 0 ? 0 : at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? levels.length - 1 : e.key === 'Escape' ? -1 : null;
    if (next === null) return;
    e.preventDefault();
    onHover(next < 0 ? null : (levels[next] ?? null));
  };

  return (
    <figure className="strm-chart">
      <figcaption className="strm-chart__head">
        <span className="strm-chart__title">{title}</span>
        {/* The highlighted level's values replace the legend while hovering (they carry the same keys). */}
        {i >= 0 ? (
          <span className="strm-chart__readout" aria-hidden="true">
            <span>{plural(levels[i] ?? 0)}</span>
            {series.map((s) => (
              <span key={s.label}>
                <strong className="num">{s.values[i] == null ? '—' : format(s.values[i] ?? 0)}</strong>
                {legend ? ` ${s.label}` : null}
              </span>
            ))}
          </span>
        ) : (
          legend
        )}
      </figcaption>
      {/* A focusable image: the summary is its name; arrow keys move the highlighted level (as Sparkline does). */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        ref={ref}
        className="strm-chart__plot"
        role="img"
        aria-label={summary}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onPointerDown={(e) => {
          const next = nearest(e.clientX, e.currentTarget);
          if (e.pointerType === 'touch' && next === hover) onHover(null);
          else if (next !== hover) onHover(next);
        }}
        onPointerMove={(e) => {
          const next = nearest(e.clientX, e.currentTarget);
          if (next !== hover) onHover(next);
        }}
        onPointerLeave={(e) => { if (e.pointerType !== 'touch' && hover !== null) onHover(null); }}
        onFocus={() => { onHover(match ?? peak ?? levels[0] ?? null); }}
        onBlur={() => { if (hover !== null) onHover(null); }}
        onKeyDown={onKey}
      >
        {width > 0 ? (
          <svg width={width} height={H} aria-hidden="true">
            {ticks.map((t, k) => (
              <g key={t}>
                <line className="strm-chart__grid" x1={left} x2={width - right} y1={y(t)} y2={y(t)} />
                <text className="strm-chart__tick" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end">{tickText[k]}</text>
              </g>
            ))}
            {i >= 0 ? <rect className="strm-chart__band" x={hx - bw / 2 - 6} width={bw + 12} y={TOP - 14} height={H - TOP - BOTTOM + 14} rx={6} /> : null}
            {levels.map((l, k) => {
              const v = bars.values[k];
              const w = whiskers?.values[k];
              const cx = x(l);
              const cap = Math.min(10, bw * 0.6) / 2;
              return (
                <g key={l} className={`strm-chart__mark${l === peak ? ' is-peak' : ''}`}>
                  {v == null ? null : <path className="strm-chart__bar" d={barPath(cx - bw / 2, bw, y(v), base)} />}
                  {w != null && (v == null || w > v) ? (
                    <path className="strm-chart__whisker" d={`${v == null ? '' : `M${cx},${y(v)}V${y(w)}`}M${cx - cap},${y(w)}H${cx + cap}`} />
                  ) : null}
                </g>
              );
            })}
            {/* Preserve the measured scale when the target is far outside the data. */}
            {target && target.value <= top ? (
              <line className="strm-chart__target" x1={left} x2={width - right} y1={y(target.value)} y2={y(target.value)} />
            ) : null}
            {label && peak !== null && peakValue != null ? (
              <text className="strm-chart__label" x={x(peak)} y={y(peakValue) - 7} textAnchor="middle">{label(peakValue)}</text>
            ) : null}
            {levels.map((l) => (
              <text key={l} className={`strm-chart__x${l === peak ? ' is-peak' : ''}${l === hover ? ' is-hover' : ''}`} x={x(l)} y={H - 6} textAnchor="middle">{l}</text>
            ))}
            {match !== null ? <line className="strm-chart__match" x1={x(match) - 9} x2={x(match) + 9} y1={H - 2} y2={H - 2} /> : null}
          </svg>
        ) : null}
      </div>
      {caption ? <div className="strm-chart__reference num">{caption}</div> : null}
      {target ? (
        <div className="strm-chart__reference num" aria-hidden="true">
          {target.value <= top ? <span /> : null}
          {target.label}{target.value > top ? ' · above scale' : ''}
        </div>
      ) : null}
    </figure>
  );
}

interface Props {
  validationHref: string;
  requests: number;
  mixedModels: boolean;
  levels: readonly LevelStats[];
  /** Every level the run planned (more than were recorded when it stopped early). */
  planned: readonly number[];
  status: RunStatus;
  actions?: ReactNode;
}

function PercentileLegend({ bar, whisker }: { bar: string; whisker: string }) {
  return (
    <span className="strm-legend" aria-hidden="true">
      <span><span className="strm-legend__bar" />{bar}</span>
      <span>
        <svg className="strm-legend__whisker" viewBox="0 0 10 10"><path d="M5,2V10M1,2H9" /></svg>
        {whisker}
      </span>
    </span>
  );
}

/** Hover state is isolated to the chart grid so pointer movement never re-renders the sweep Table below. */
function SweepCharts({
  levels,
  out,
  decode,
  decode10,
  ttft,
  targets,
  peak,
  match,
}: {
  levels: readonly number[];
  out: readonly (number | null)[];
  decode: readonly (number | null)[];
  decode10: readonly (number | null)[];
  targets: CapacityTargets | null;
  ttft: readonly [readonly (number | null)[], readonly (number | null)[]];
  peak: number | null;
  match: number | null;
}) {
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    if (hover === null) return;
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      if (e.target instanceof Element && e.target.closest('.strm-multiples')) return;
      setHover(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => { document.removeEventListener('pointerdown', onDown); };
  }, [hover]);
  const has = (values: readonly (number | null)[]) => values.some((v) => v != null);
  const matched = match === null ? null : out[levels.indexOf(match)];
  const best = peak === null ? null : out[levels.indexOf(peak)];
  const share = matched != null && match !== null && best != null && best > 0
    ? `${formatPercent(matched / best * 100)} of peak at ${plural(match)}`
    : undefined;
  return (
    <div className="strm-multiples">
      {has(out) ? (
        <LevelChart
          title="Output tokens/s"
          levels={levels}
          series={[{ label: 'Output', values: out }]}
          format={tokS}
          axis={formatValue}
          label={formatTokS}
          caption={share}
          peak={peak}
          match={match}
          hover={hover}
          onHover={setHover}
        />
      ) : null}
      {has(decode10) || has(decode) ? (
        <LevelChart
          title="Decode tokens/s per request"
          levels={levels}
          series={has(decode10)
            ? [{ label: 'p10', values: decode10 }, { label: 'p50', values: decode }]
            : [{ label: 'p50', values: decode }]}
          format={tokS}
          axis={formatValue}
          target={targets && has(decode10) ? { value: targets.decodeRate, label: `p10 ≥ ${targets.decodeRate} tok/s` } : undefined}
          peak={peak}
          match={match}
          hover={hover}
          onHover={setHover}
          legend={has(decode10) ? <PercentileLegend bar="p10" whisker="p50" /> : <span className="strm-legend">p50</span>}
        />
      ) : null}
      {has(ttft[0]) || has(ttft[1]) ? (
        <LevelChart
          title="Time to first token"
          levels={levels}
          series={[{ label: 'p50', values: ttft[0] }, { label: 'p95', values: ttft[1] }]}
          format={formatMs}
          axis={msAxis}
          target={targets && has(ttft[1]) ? { value: targets.firstTokenMs, label: `p95 ≤ ${targets.firstTokenMs} ms` } : undefined}
          peak={peak}
          match={match}
          hover={hover}
          onHover={setHover}
          legend={<PercentileLegend bar="p50" whisker="p95" />}
        />
      ) : null}
    </div>
  );
}

export function SweepPanel({ validationHref, requests, mixedModels, levels: rows, planned, status, actions }: Props) {
  const editor = useCapacityEditor();
  const plan = assessCapacity(rows, planned, requests, status, editor.targets, mixedModels);
  const levels = rows.map((r) => r.level);
  const peak = peakLevel(rows);
  const peakRow = rows.find((r) => r.level === peak);
  const maxOut = Math.max(0, ...rows.map((r) => r.out_tok_s ?? 0));
  const out = rows.map((r) => r.out_tok_s);
  const decode = rows.map((r) => r.decode_tok_s_p50);
  const decode10 = rows.map((r) => r.decode_tok_s_p10);
  const ttft = [rows.map((r) => r.ttft_p50_ms), rows.map((r) => r.ttft_p95_ms)] as const;
  const has = (values: readonly (number | null)[]) => values.some((v) => v != null);
  const charts = rows.length > 1 && (has(out) || has(decode) || has(decode10) || has(ttft[0]) || has(ttft[1]));

  const columns = useMemo((): Column<LevelStats>[] => [
    {
      id: 'level',
      header: 'Streams',
      sortValue: (r) => r.level,
      render: (r) => (
        <span className="strm-level-cell">
          <span className="num">{r.level}</span>
          {r.level === peak ? <Badge tone="accent" size="sm" className="strm-peak">Peak</Badge> : null}
        </span>
      ),
    },
    ...(plan.checks.size ? [{
      id: 'targets',
      header: 'Targets',
      render: (r: LevelStats) => {
        const check = plan.checks.get(r.level);
        if (r === plan.highest) return <Badge tone="ok" size="sm">Highest match</Badge>;
        return <span className="strm-capacity__check">{check?.reason}</span>;
      },
    }] : []),
    {
      id: 'requests',
      header: 'Requests',
      align: 'end',
      sortValue: (r) => r.ok,
      render: (r) => (
        <span className="num">
          {r.ok ?? '—'} / {r.requests ?? '—'}
          {r.failed ? <span className="strm-failed-cell tone-crit"> · {r.failed} failed</span> : null}
        </span>
      ),
    },
    {
      id: 'out',
      header: 'Output tok/s',
      align: 'end',
      sortValue: (r) => r.out_tok_s,
      render: (r) => (
        <span className="strm-bar-cell">
          {r.out_tok_s != null && maxOut > 0 ? (
            <span className="strm-bar-cell__track" aria-hidden="true">
              <span className={r.level === peak ? 'is-peak' : ''} style={{ width: `${Math.max(2, (r.out_tok_s / maxOut) * 100)}%` }} />
            </span>
          ) : null}
          <span className="num strm-bar-cell__value">{formatTokS(r.out_tok_s)}</span>
        </span>
      ),
    },
    { id: 'decode10', header: 'Decode p10 (tok/s)', align: 'end', sortValue: (r) => r.decode_tok_s_p10, render: (r) => <span className="num">{r.decode_tok_s_p10 ?? '—'}</span> },
    { id: 'decode', header: 'Decode p50 (tok/s)', align: 'end', sortValue: (r) => r.decode_tok_s_p50, render: (r) => <span className="num">{formatTokS(r.decode_tok_s_p50)}</span> },
    { id: 'scaling', header: 'Scaling efficiency', align: 'end', sortValue: (r) => scalingEfficiency(r, rows), render: (r) => <span className="num">{percent(scalingEfficiency(r, rows))}</span> },
    { id: 'ttft50', header: 'TTFT p50', align: 'end', sortValue: (r) => r.ttft_p50_ms, render: (r) => <span className="num">{valueWithUnit(r.ttft_p50_ms, 'ms')}</span> },
    { id: 'ttft95', header: 'TTFT p95', align: 'end', sortValue: (r) => r.ttft_p95_ms, render: (r) => <span className="num">{r.ttft_p95_ms === null ? '—' : `${r.ttft_p95_ms} ms`}</span> },
    { id: 'prefill', header: 'Prefill tok/s', align: 'end', sortValue: (r) => r.prefill_tok_s_p50, render: (r) => <span className="num">{formatTokS(r.prefill_tok_s_p50)}</span> },
  ], [rows, peak, maxOut, plan]);

  // Every planned level recorded, or where the run stopped; then the peak, or why there is none.
  const counted = `${rows.length} ${rows.length === 1 ? 'level' : 'levels'}`;
  const all = rows.length >= planned.length;
  const where = all ? counted : `Stopped during level ${Math.min(rows.length + 1, planned.length)} of ${planned.length} · ${counted} recorded`;
  const allFailed = rows.every((r) => r.ok === 0 && r.failed === r.requests && (r.requests ?? 0) > 0);
  const subtitle = allFailed
    ? `${where} · every request failed`
    : !all
      ? where
      : status === 'succeeded'
        ? `${counted}${peakRow?.out_tok_s != null ? ` · output peaked at ${plural(peakRow.level)} (${tokS(peakRow.out_tok_s)})` : ''}`
        : `${counted} · the run ${status === 'cancelled' ? 'was cancelled' : 'failed'}`;

  return (
    <Panel title="Concurrency sweep" subtitle={subtitle} actions={actions} className="strm-sweep">
      <div className="strm-sweep__body">
        <CapacityPlanner validationHref={validationHref} plan={plan} rows={rows} editor={editor} />
        {charts ? (
          <SweepCharts
            levels={levels} out={out} decode={decode} decode10={decode10} ttft={ttft} peak={peak}
            match={plan.highest?.level ?? null} targets={plan.issue ? null : editor.targets}
          />
        ) : null}
        {charts ? <p className="strm-sweep__axis">Concurrent streams{peak !== null ? ' · peak output highlighted' : ''}{plan.highest ? ' · highest match underlined' : ''}</p> : null}
        {rows.length > 1 && !charts ? <p className="strm-note">{allFailed ? 'No request at any level produced a token, so there are no speeds or times to chart.' : 'No speeds or times were recorded for these levels.'}</p> : null}
        <div className="strm-sweep__table">
          <Table caption="Concurrency sweep, one row per level" columns={columns} rows={rows} rowKey={(r) => r.level} />
        </div>
        <p className="strm-note">
          Output tokens/s is every completion token of a level over its wall time. Scaling efficiency compares it with perfect scaling: that many streams each as fast as one stream alone.
        </p>
      </div>
    </Panel>
  );
}
