import { ChevronDown, CircleCheck, Cpu, Unplug } from 'lucide-react';
import { createContext, useCallback, useContext, useId, useMemo, useState, type ReactNode } from 'react';
import { TimeSeriesChart, type SeriesSpec, type Threshold } from '../../charts/TimeSeriesChart';
import { gpuColor } from '../../charts/theme';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { Skeleton } from '../../design/components/Skeleton';
import { Stat } from '../../design/components/Stat';
import '../../design/components/StatusPill.css';
import { NoData, Unsupported } from '../../design/components/Unsupported';
import { prefersReducedMotion } from '../../design/motion';
import { lostGpu, notReported, type NotReported } from '../../lib/capabilities';
import { energyParts, formatFreq, formatPercent, formatTemp, formatWatts, percentParts, sentence, tempParts, wattsParts, type Formatter } from '../../lib/format';
import { gpuAt, gpuIndexes, stillReport } from '../../lib/gpu';
import { gpuKey, type GpuField, type GpuReading } from '../../lib/metrics';
import type { TimeRange } from '../../lib/prefs';
import { decodeThrottle } from '../../lib/throttle';
import type { GpuInfo, NodeInfo, Sample } from '../../lib/types';
import { serverNow, useCluster } from '../../store/cluster';
import { useLatest } from '../../store/live';
import { formatEnergyAuto, formatEnergyCost, historyEnergy } from '../shared/energy';
import { RANGE_PHRASE, spanPhrase, useNodeFreshness } from '../shared/live';
import { UpdatedAgo } from '../shared/UpdatedAgo';
import { mean, peak } from './parts/gpu';
import { GpuAttention, gpuSectionId } from './parts/GpuAttention';
import { useRangeData, type RangeData } from './parts/hooks';
import { LiveStat } from './parts/LiveStat';
import { clockLevel, CollectorErrors, selectReporting, SEVERITY_META, throttleBadge, throttleHeadline, ThrottleRows } from './parts/Notices';
import { NowLabel } from './parts/NowLabel';
import { ProcTable } from './parts/ProcTable';
import { gpuAnswered, gpuSelector } from './parts/selectors';
import { TempFooter } from './parts/TempFooter';
import { useGpuGap } from './parts/useGpuGap';
import type { NodeTabProps } from './tabs';

const pct = (n: number) => formatPercent(n);
const pct1 = (n: number) => formatPercent(n, n > 0 && n < 10 ? 1 : 0);
const pstateParts: Formatter = (n) => ({ value: `P${Math.round(n)}`, unit: '' });

/** One unit on the clock axis: "0.00 GHz" at the bottom rather than "0 MHz" under "1.00 GHz". */
const formatGhz = (mhz: number) => `${(mhz / 1000).toFixed(2)}\u00a0GHz`;

const series = (index: number, field: GpuReading, label: string): SeriesSpec => ({ key: gpuKey(index, field), label });
const rangeKeys = (index: number) => (['power_w', 'energy_j', 'power_capped_pct', 'thermal_capped_pct'] as const).map((f) => gpuKey(index, f));

/** Shared range data per GPU so PowerPeak, PowerTypical, RangeEnergy, and CappedShare share ONE query. */
const GpuRangeCtx = createContext<{ range: TimeRange; data: RangeData | null; error: boolean } | null>(null);

function GpuRangeProvider({ nodeId, index, children }: { nodeId: string; index: number; children: ReactNode }) {
  const keys = useMemo(() => rangeKeys(index), [index]);
  const res = useRangeData(nodeId, keys);
  return <GpuRangeCtx.Provider value={res}>{children}</GpuRangeCtx.Provider>;
}

function useGpuRange(nodeId: string, index: number) {
  const ctx = useContext(GpuRangeCtx);
  const keys = useMemo(() => (ctx ? [] : rangeKeys(index)), [ctx, index]);
  const fallback = useRangeData(nodeId, keys);
  return ctx ?? fallback;
}

/** "2.17 / 3.00 GHz": the current SM clock over the GPU's maximum. */
function smOverMax(maxMhz: number | null | undefined): Formatter {
  if (!maxMhz) return (n) => ({ value: (n / 1000).toFixed(2), unit: 'GHz' });
  const max = (maxMhz / 1000).toFixed(2);
  return (n) => ({ value: (n / 1000).toFixed(2), unit: `/ ${max} GHz` });
}

function tempThresholds(slowdown: number | null, shutdown: number | null): Threshold[] {
  const t: Threshold[] = [];
  if (slowdown != null) t.push({ value: slowdown, label: `Slowdown ${formatTemp(slowdown)}`, tone: 'warn' });
  if (shutdown != null) t.push({ value: shutdown, label: `Shutdown ${formatTemp(shutdown)}`, tone: 'crit' });
  return t;
}

interface GpuCtx {
  nodeId: string;
  index: number;
  gpu: GpuInfo | undefined;
  info: NodeInfo | null | undefined;
  multi: boolean;
  currency: string;
  rate: number | null;
}

type GpuStatSpec =
  | { label: string; reading: GpuReading; format: Formatter; footer?: (value: number | null) => ReactNode; unflattened?: true }
  | { label: string; field: GpuField; value: number | null; format: Formatter; missingFooter?: ReactNode };

function gpuStats(c: GpuCtx, smFormat: Formatter): GpuStatSpec[] {
  const { nodeId, index, gpu } = c;
  const smMax = gpu?.sm_mhz_max ?? null;
  const slowdown = gpu?.temp_slowdown_c ?? null;
  const shutdown = gpu?.temp_shutdown_c ?? null;
  const limit = gpu?.power_limit_w ?? null;
  return [
    { label: 'Utilisation', reading: 'util', format: percentParts, footer: () => (c.multi ? 'Time the GPU was busy' : (gpu?.name ?? null)) },
    { label: 'SM clock', reading: 'sm_mhz', format: smFormat, footer: (v) => (v != null && smMax ? `${Math.round((100 * v) / smMax)}% of maximum` : null) },
    { label: 'Temperature', reading: 'temp_c', format: tempParts, footer: (v) => <TempFooter temp={v} slowdown={slowdown} shutdown={shutdown} /> },
    {
      label: 'GPU power',
      reading: 'power_w',
      format: wattsParts,
      footer:
        c.multi && limit
          ? (v) => (v != null ? `${Math.round((100 * v) / limit)}% of the ${formatWatts(limit)} limit` : null)
          : () => <PowerPeak nodeId={nodeId} index={index} idle={c.multi ? null : 'GPU rail only'} />,
    },
    {
      label: 'Power limit',
      field: 'power_limit_w',
      value: limit,
      format: wattsParts,
      missingFooter: <PowerTypical nodeId={nodeId} index={index} />,
    },
    { label: 'Performance state', reading: 'pstate', unflattened: true, format: pstateParts, footer: (v) => (v === 0 ? 'Maximum performance' : v != null ? 'Reduced performance state' : null) },
    { label: 'Energy since driver load', reading: 'energy_j', format: energyParts, footer: () => <RangeEnergy nodeId={nodeId} index={index} currency={c.currency} rate={c.rate} glue={c.multi} /> },
  ];
}

function GpuStats({ c }: { c: GpuCtx }) {
  const smMax = c.gpu?.sm_mhz_max ?? null;
  const smFormat = useMemo(() => smOverMax(smMax), [smMax]);
  const gap = useGpuGap(c.nodeId, c.index);
  return (
    <>
      {gpuStats(c, smFormat).map((spec) => {
        if ('reading' in spec) {
          const key = gpuKey(c.index, spec.reading);
          return (
            <LiveStat
              key={spec.label}
              nodeId={c.nodeId}
              label={spec.label}
              select={gpuSelector(c.index, spec.reading)}
              metric={spec.unflattened ? undefined : key}
              format={spec.format}
              unsupported={gap(key)}
              footer={spec.footer}
            />
          );
        }
        if (spec.value != null) return <Stat key={spec.label} label={spec.label} value={spec.value} format={spec.format} />;
        return (
          <Stat
            key={spec.label}
            label={spec.label}
            value={null}
            format={spec.format}
            unsupported={notReported(c.info, gpuKey(c.index, spec.field))}
            reporting
            gapFooter={spec.missingFooter}
          />
        );
      })}
    </>
  );
}

export default function Gpu({ nodeId }: NodeTabProps) {
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const currency = useCluster((s) => s.cluster?.settings.currency ?? '£');
  const rate = useCluster((s) => s.cluster?.settings.energy_rate_per_kwh ?? null);
  const gpus = info?.gpus ?? [];
  if (info && gpus.length === 0) {
    return (
      <div className="view">
        <CollectorErrors nodeId={nodeId} only={['gpu']} />
        <Panel label="GPU">
          <EmptyState icon={Cpu} title={`No GPUs reported on ${nodeId}`}>
            The agent on {nodeId} did not find any GPUs to monitor.
          </EmptyState>
        </Panel>
      </div>
    );
  }
  if (gpus.length > 1) return <MultiGpu nodeId={nodeId} info={info} gpus={gpus} currency={currency} rate={rate} />;
  const firstIndex = gpuIndexes(info)[0] ?? 0;
  return <SingleGpu c={{ nodeId, index: firstIndex, gpu: gpuAt(gpus, firstIndex), info, multi: false, currency, rate }} />;
}

function SingleGpu({ c }: { c: GpuCtx }) {
  const { nodeId, index, gpu } = c;
  const smMax = gpu?.sm_mhz_max ?? null;
  const slowdown = gpu?.temp_slowdown_c ?? null;
  const shutdown = gpu?.temp_shutdown_c ?? null;
  const thresholds = useMemo(() => tempThresholds(slowdown, shutdown), [slowdown, shutdown]);
  const gap = useGpuGap(nodeId, index);

  return (
    <GpuRangeProvider nodeId={nodeId} index={index}>
      <div className="view">
        <CollectorErrors nodeId={nodeId} only={['gpu']} />
        <Panel label={`${gpu?.name ?? 'GPU'} now`}>
          <NowLabel />
          <div className="nstats ngpu__stats">
            <GpuStats c={c} />
          </div>
        </Panel>

        <Panel title="Clock limits" subtitle="Why the GPU is not running at full clock, from the driver">
          <div className="ngpu__throttle">
            <div className="nclock">
              <ThrottleNow nodeId={nodeId} index={index} smMax={smMax} gap={gap(gpuKey(index, 'throttle_mask'))} />
              <CappedShare nodeId={nodeId} index={index} info={c.info} />
            </div>
            <div className="nclock-time">
              <h3 className="nclock-time__title">Time clock-limited</h3>
              <p className="nclock-time__sub">Share of each sample interval the GPU spent power- or thermal-capped</p>
              <TimeSeriesChart
                node={nodeId}
                title="Time clock-limited"
                series={[series(index, 'power_capped_pct', 'Power-capped'), series(index, 'thermal_capped_pct', 'Thermal-capped')]}
                format={pct1}
                yMin={0}
                yMax={100}
                height={164}
              />
            </div>
          </div>
        </Panel>

        <div className="ngpu__charts">
          <Panel title="Utilisation" subtitle="Share of time the GPU was busy">
            <TimeSeriesChart node={nodeId} title="GPU utilisation" series={[series(index, 'util', 'Utilisation')]} format={pct} yMin={0} yMax={100} />
          </Panel>
          <Panel title="SM clock" subtitle={smMax ? `Chart top is the ${formatFreq(smMax)} maximum` : undefined}>
            <TimeSeriesChart node={nodeId} title="SM clock" series={[series(index, 'sm_mhz', 'SM clock')]} format={formatGhz} yMin={0} yMax={smMax ?? undefined} />
          </Panel>
          <Panel title="Temperature" subtitle="Dashed: the GPU’s slowdown and shutdown points">
            <TimeSeriesChart
              node={nodeId}
              title="GPU temperature"
              series={[series(index, 'temp_c', 'GPU temperature')]}
              format={formatTemp}
              thresholds={thresholds}
              yMin={30}
              yMax={shutdown != null ? shutdown + 4 : undefined}
            />
          </Panel>
          <Panel title="GPU power" subtitle="GPU rail only, not whole-system power">
            <TimeSeriesChart node={nodeId} title="GPU power" series={[series(index, 'power_w', 'GPU power')]} format={formatWatts} yMin={0} />
          </Panel>
        </div>

        <GpuProcesses nodeId={nodeId} />
      </div>
    </GpuRangeProvider>
  );
}

interface MultiProps {
  nodeId: string;
  info: NodeInfo | null | undefined;
  gpus: readonly GpuInfo[];
  currency: string;
  rate: number | null;
}

function MultiGpu({ nodeId, info, gpus, currency, rate }: MultiProps) {
  const allId = useId();
  const collapsible = gpus.length >= 4;
  const gpuKeyStr = `${nodeId}:${gpus.map((g) => g.index).join(',')}`;
  const defaultOpen = useCallback((): ReadonlySet<number> => {
    if (!collapsible || gpus.length <= 4) return new Set(gpus.map((g) => g.index));
    return new Set();
  }, [collapsible, gpus]);
  const [expandState, setExpandState] = useState<{ key: string; open: ReadonlySet<number> }>(() => ({ key: gpuKeyStr, open: defaultOpen() }));
  const openSet = expandState.key === gpuKeyStr ? expandState.open : defaultOpen();
  const allExpanded = gpus.every((g) => openSet.has(g.index));

  const toggleGpu = useCallback((index: number) => {
    setExpandState((prev) => {
      const base = prev.key === gpuKeyStr ? prev.open : defaultOpen();
      const next = new Set(base);
      if (!next.delete(index)) next.add(index);
      return { key: gpuKeyStr, open: next };
    });
  }, [gpuKeyStr, defaultOpen]);

  const ensureExpanded = useCallback((index: number) => {
    setExpandState((prev) => {
      const base = prev.key === gpuKeyStr ? prev.open : defaultOpen();
      if (base.has(index)) return prev.key === gpuKeyStr ? prev : { key: gpuKeyStr, open: base };
      const next = new Set(base);
      next.add(index);
      return { key: gpuKeyStr, open: next };
    });
  }, [gpuKeyStr, defaultOpen]);

  const toggleAll = useCallback(() => {
    setExpandState({
      key: gpuKeyStr,
      open: allExpanded ? new Set() : new Set(gpus.map((g) => g.index)),
    });
  }, [gpuKeyStr, allExpanded, gpus]);

  const jumpToGpu = useCallback((index: number) => {
    ensureExpanded(index);
    const section = document.getElementById(gpuSectionId(nodeId, index));
    section?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    section?.querySelector<HTMLElement>('.panel__title')?.focus({ preventScroll: true });
  }, [ensureExpanded, nodeId]);

  const jumpToAll = useCallback(() => {
    const heading = document.getElementById(allId);
    heading?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    heading?.focus({ preventScroll: true });
  }, [allId]);

  const perGpu = (field: GpuReading): SeriesSpec[] => gpus.map((g) => ({ key: gpuKey(g.index, field), label: `GPU ${g.index}`, gpu: g.index }));
  const smMaxes = gpus.map((g) => g.sm_mhz_max);
  const smTop = smMaxes.every((m) => m != null) ? Math.max(...smMaxes) : null;
  const slowdowns = new Set(gpus.map((g) => g.temp_slowdown_c ?? null));
  const shutdowns = new Set(gpus.map((g) => g.temp_shutdown_c ?? null));
  const sharedThresholds = slowdowns.size === 1 && shutdowns.size === 1;
  const slowdown = sharedThresholds ? ([...slowdowns].pop() ?? null) : null;
  const shutdown = sharedThresholds ? ([...shutdowns].pop() ?? null) : null;
  const thresholds = useMemo(() => tempThresholds(slowdown, shutdown), [slowdown, shutdown]);

  return (
    <div className="view">
      <CollectorErrors nodeId={nodeId} only={['gpu']} />
      <GpuAttention nodeId={nodeId} info={info} onJump={ensureExpanded} />
      {collapsible ? (
        <nav className="ngpu-jump" aria-label="GPU quick jump">
          <div className="ngpu-jump__list">
            {gpus.map((g) => (
              <button key={g.index} type="button" className="ngpu-jump__btn" onClick={() => { jumpToGpu(g.index); }}>
                <span className="ngpu-section__swatch" style={{ background: gpuColor(g.index) }} aria-hidden="true" />
                <span>GPU {g.index}</span>
              </button>
            ))}
            <button type="button" className="ngpu-jump__btn ngpu-jump__all" onClick={jumpToAll}>
              All GPUs charts
            </button>
          </div>
          <button type="button" className="ngpu-jump__btn ngpu-jump__toggle" onClick={toggleAll}>
            {allExpanded ? 'Collapse all' : 'Expand all'}
          </button>
        </nav>
      ) : null}
      <NowLabel />
      <div className="ngpu__sections">
        {gpus.map((g) => (
          <GpuSection
            key={g.index}
            c={{ nodeId, index: g.index, gpu: g, info, multi: true, currency, rate }}
            collapsible={collapsible}
            expanded={!collapsible || openSet.has(g.index)}
            onToggle={() => { toggleGpu(g.index); }}
          />
        ))}
      </div>

      <section className="ngpu-group" aria-labelledby={allId}>
        <header className="ngpu-group__head">
          <h2 id={allId} tabIndex={-1} className="ngpu-group__title">All GPUs</h2>
          <span className="ngpu-group__note">One line per GPU, in its section’s colour</span>
        </header>
        <div className="ngpu__charts">
          <Panel title="Utilisation" subtitle="Share of time each GPU was busy">
            <TimeSeriesChart node={nodeId} title="GPU utilisation" series={perGpu('util')} format={pct} yMin={0} yMax={100} />
          </Panel>
          <Panel title="SM clock" subtitle={smTop ? `Chart top is the highest maximum, ${formatFreq(smTop)}` : undefined}>
            <TimeSeriesChart node={nodeId} title="SM clock" series={perGpu('sm_mhz')} format={formatGhz} yMin={0} yMax={smTop ?? undefined} />
          </Panel>
          <Panel title="Temperature" subtitle={thresholds.length ? 'Dashed: the slowdown and shutdown points all GPUs share' : 'Each GPU’s section shows its own slowdown point'}>
            <TimeSeriesChart
              node={nodeId}
              title="GPU temperature"
              series={perGpu('temp_c')}
              format={formatTemp}
              thresholds={thresholds}
              yMin={30}
              yMax={shutdown != null ? shutdown + 4 : undefined}
            />
          </Panel>
          <Panel title="GPU power" subtitle="Per GPU, as the driver reports it">
            <TimeSeriesChart node={nodeId} title="GPU power" series={perGpu('power_w')} format={formatWatts} yMin={0} />
          </Panel>
        </div>
      </section>

      <GpuProcesses nodeId={nodeId} />
    </div>
  );
}

function GpuSection({
  c,
  collapsible,
  expanded,
  onToggle,
}: {
  c: GpuCtx;
  collapsible: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { nodeId, index, gpu } = c;
  const bodyId = useId();
  const answered = useLatest(nodeId, gpuAnswered(index));
  const { waiting } = useNodeFreshness(nodeId);
  const gap = useGpuGap(nodeId, index);
  const silent = gap(`gpu${index}`);
  const reportingKey = useLatest(nodeId, selectReporting);
  const down = answered === false || lostGpu(c.info, index) !== null;
  const others = down && reportingKey ? reportingKey.split(',').map(Number).filter((i) => i !== index) : [];
  const name = `GPU ${index}`;
  return (
    <GpuRangeProvider nodeId={nodeId} index={index}>
      <Panel
        id={gpuSectionId(nodeId, index)}
        className={`ngpu-section${collapsible && !expanded ? ' ngpu-section--collapsed' : ''}`}
        label={name}
        title={
          <>
            <span className="ngpu-section__swatch" style={{ background: gpuColor(index) }} aria-hidden="true" />
            {name}
          </>
        }
        subtitle={gpu?.name === name ? undefined : gpu?.name}
        actions={
          down && !collapsible ? null : (
            <>
              {down ? null : <GpuStatus nodeId={nodeId} index={index} />}
              {collapsible ? (
                <button
                  type="button"
                  className="ngpu-collapse__btn"
                  aria-expanded={expanded}
                  aria-controls={bodyId}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${name}`}
                  onClick={onToggle}
                >
                  <span>{expanded ? 'Collapse' : 'Expand'}</span>
                  <ChevronDown className="ngpu-collapse__chevron" aria-hidden="true" />
                </button>
              ) : null}
            </>
          )
        }
        busy={waiting}
      >
        <div id={bodyId}>
          {!expanded ? (
            <GpuCompactSummary nodeId={nodeId} index={index} down={down} />
          ) : down ? (
            <EmptyState icon={Unplug} title={`${name} not responding`} compact>
              {sentence(silent?.detail ?? 'The latest sample has no entry for this GPU')}
              {others.length ? ` ${stillReport(others)}` : null}
            </EmptyState>
          ) : (
            <>
              <div className="nstats ngpu-section__stats">
                <GpuStats c={c} />
              </div>
              <div className="nclock ngpu-section__clock">
                <ThrottleNow nodeId={nodeId} index={index} smMax={gpu?.sm_mhz_max ?? null} gap={gap(gpuKey(index, 'throttle_mask'))} showInfoReasons={false} />
                <CappedShare nodeId={nodeId} index={index} info={c.info} />
              </div>
            </>
          )}
        </div>
      </Panel>
    </GpuRangeProvider>
  );
}

function GpuCompactSummary({ nodeId, index, down }: { nodeId: string; index: number; down: boolean }) {
  const util = useLatest(nodeId, gpuSelector(index, 'util'));
  const temp = useLatest(nodeId, gpuSelector(index, 'temp_c'));
  const power = useLatest(nodeId, gpuSelector(index, 'power_w'));
  if (down) return <p className="nmuted">Not responding</p>;
  const parts = [
    util != null ? `Util ${formatPercent(util)}` : null,
    temp != null ? `Temp ${formatTemp(temp)}` : null,
    power != null ? `Power ${formatWatts(power)}` : null,
  ].filter((x): x is string => x !== null);
  return (
    <p className="ngpu-compact num">
      {parts.length ? parts.join(' · ') : 'Waiting for telemetry…'}
    </p>
  );
}

function GpuStatus({ nodeId, index }: { nodeId: string; index: number }) {
  const mask = useLatest(nodeId, gpuSelector(index, 'throttle_mask'));
  const { stale } = useNodeFreshness(nodeId);
  if (stale) return <UpdatedAgo node={nodeId} variant="pill" />;
  if (mask === null) return null;
  const badge = throttleBadge(decodeThrottle(mask));
  const meta = badge.severity === 'ok' ? null : SEVERITY_META[badge.severity];
  const Icon = meta?.icon ?? CircleCheck;
  return (
    <span className={`status status--pill status--sm ${meta?.tone ?? 'tone-ok'}`}>
      <Icon className="status__icon" aria-hidden="true" strokeWidth={2.25} />
      <span className="status__label">{badge.label}</span>
    </span>
  );
}

function GpuProcesses({ nodeId }: { nodeId: string }) {
  return (
    <Panel title="GPU processes" subtitle="Processes holding GPU memory. Refreshed every few seconds." flush>
      <ProcTable nodeId={nodeId} mode="gpu" />
    </Panel>
  );
}

function ThrottleNow({ nodeId, index, smMax, gap, showInfoReasons = true }: { nodeId: string; index: number; smMax: number | null; gap: NotReported | null; showInfoReasons?: boolean }) {
  const { waiting } = useNodeFreshness(nodeId);
  const mask = useLatest(nodeId, gpuSelector(index, 'throttle_mask'));
  const selectClocks = useCallback((s: Sample | null) => clockLevel(s, smMax, index), [smMax, index]);
  const clocks = useLatest(nodeId, selectClocks);
  const reasons = decodeThrottle(mask);
  const head = throttleHeadline(reasons, clocks);
  const meta = head.severity === 'ok' ? null : SEVERITY_META[head.severity];
  const listed = showInfoReasons ? reasons : reasons.filter((r) => r.severity !== 'info');
  const Icon = meta?.icon ?? CircleCheck;
  if (mask === null && waiting && !gap) {
    return (
      <div className="throttle-head" aria-busy="true">
        <Skeleton width={32} height={32} radius={10} />
        <Skeleton width={260} height={16} />
      </div>
    );
  }
  if (mask === null) return gap ? <Unsupported gap={gap} block /> : <NoData block />;
  return (
    <>
      <div className={`throttle-head ${meta?.tone ?? 'tone-ok'}`}>
        <span className="throttle-head__icon" aria-hidden="true"><Icon /></span>
        <div>
          <p className="throttle-head__text">
            {meta ? <span className="visually-hidden">{meta.label}: </span> : null}
            {head.text}
          </p>
          <p className="throttle-head__sub num">Clocks-event mask 0x{mask.toString(16)}</p>
        </div>
      </div>
      {listed.length ? <ThrottleRows reasons={listed} /> : null}
    </>
  );
}

/** "last 15 min", or the span the data really covers ("last 3 min") when it is shorter. */
const phraseOf = (range: TimeRange, data: RangeData | null) => spanPhrase(range, data?.ts[0], serverNow());

function PowerPeak({ nodeId, index, idle }: { nodeId: string; index: number; idle: string | null }) {
  const { range, data } = useGpuRange(nodeId, index);
  const key = gpuKey(index, 'power_w');
  const p = data ? peak(data.series[key], data.max[key]) : null;
  return <>{p != null ? `Peak ${formatWatts(p)} · ${phraseOf(range, data)}` : idle}</>;
}

function PowerTypical({ nodeId, index }: { nodeId: string; index: number }) {
  const { range, data } = useGpuRange(nodeId, index);
  const avg = data ? mean(data.series[gpuKey(index, 'power_w')]) : null;
  return avg != null ? <>Typical {formatWatts(avg)} · {phraseOf(range, data)}</> : null;
}

function RangeEnergy({ nodeId, index, currency, rate, glue = false }: { nodeId: string; index: number; currency: string; rate: number | null; glue?: boolean }) {
  const { range, data, error } = useGpuRange(nodeId, index);
  if (error) return <>Range total unavailable</>;
  if (!data) return <Skeleton width={110} height={10} />;
  const key = gpuKey(index, 'energy_j');
  const j = historyEnergy(data.series[key], data.min[key]);
  if (j == null) return <>No energy readings {RANGE_PHRASE[range]}</>;
  const phrase = phraseOf(range, data);
  return (
    <span className="num">
      {formatEnergyAuto(j)} {glue ? phrase.replaceAll(' ', '\u00a0') : phrase}
      {rate != null ? `${glue ? '\u00a0' : ' '}· ${formatEnergyCost(j, rate, currency)}` : ''}
    </span>
  );
}

function CappedShare({ nodeId, index, info }: { nodeId: string; index: number; info: NodeInfo | null | undefined }) {
  const { range, data } = useGpuRange(nodeId, index);
  const phrase = phraseOf(range, data);
  return (
    <div className="ncapped">
      {(['power', 'thermal'] as const).map((cap) => {
        const key = gpuKey(index, `${cap}_capped_pct`);
        return (
          <Stat
            key={cap}
            label={`Time ${cap}-capped`}
            value={data ? mean(data.series[key]) : null}
            format={percentParts}
            unsupported={notReported(info, key)}
            reporting={data !== null}
            footer={`Average over the ${phrase}`}
          />
        );
      })}
    </div>
  );
}
