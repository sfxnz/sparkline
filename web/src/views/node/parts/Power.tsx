import { useCallback, useMemo } from 'react';
import { Link } from 'wouter';
import { paths } from '../../../app/routes';
import { LIVE_WINDOW_S, TimeSeriesChart } from '../../../charts/TimeSeriesChart';
import { Panel } from '../../../design/components/Panel';
import { Skeleton } from '../../../design/components/Skeleton';
import { Stat } from '../../../design/components/Stat';
import { Tooltip } from '../../../design/components/Tooltip';
import { NoData, Unsupported } from '../../../design/components/Unsupported';
import { notReported, type NotReported } from '../../../lib/capabilities';
import { DASH, formatWatts, wattsParts } from '../../../lib/format';
import { gpuSetGap, nodeGpuKey, powerLimit } from '../../../lib/gpu';
import { dataOf, mapLoadable, type Loadable } from '../../../lib/loadable';
import type { TimeRange } from '../../../lib/prefs';
import type { NodeInfo } from '../../../lib/types';
import { quietGpusOf } from '../../../store/attention';
import { serverNow, useCluster } from '../../../store/cluster';
import { liveStore, type LiveStore } from '../../../store/live';
import { counterDelta, energyKeys, formatEnergyAuto, formatEnergyCost, formatKwh, gpuStops, historyEnergy, sameStops, stopsText, type GpuStop } from '../../shared/energy';
import { RANGE_SHORT, useLiveDerived, useRangeHistory, useSpanEnergy } from '../../shared/live';
import { powerStats } from './energy';
import { useNodeGpuGap } from './useGpuGap';

const DEFAULT_RATE = { energy_rate_per_kwh: 0.28, currency: '£' };
const EMPTY_STATS = { avg: null, peak: null } as const;

const roundEq = (a: { avg: number | null; peak: number | null }, b: { avg: number | null; peak: number | null }) =>
  (a.avg === null) === (b.avg === null) && (a.peak === null) === (b.peak === null) &&
  Math.round((a.avg ?? 0) * 10) === Math.round((b.avg ?? 0) * 10) && Math.round((a.peak ?? 0) * 10) === Math.round((b.peak ?? 0) * 10);

interface Props {
  nodeId: string;
  info: NodeInfo | null;
  range: TimeRange;
  stale: boolean;
  updatedAt: number | null;
  store?: LiveStore;
}

/** GPU rail power over the selected range, with now / average / peak, and the (unsupported) power limit. */
export function PowerPanel({ nodeId, info, range, stale, updatedAt, store = liveStore }: Props) {
  const live = range === 'live';
  const key = nodeGpuKey(info, 'power_w');
  const keys = useMemo(() => (key ? [key] : []), [key]);
  const series = useMemo(() => [{ key, label: 'GPU power' }], [key]);
  const now = useLiveDerived(nodeId, useCallback((st: LiveStore) => st.latestValue(nodeId, key), [nodeId, key]), Object.is, store);
  // Gate live ring-buffer scan on `live` so fixed ranges never copy 900 samples at 1 Hz.
  const liveStats = useLiveDerived(
    nodeId,
    useCallback((st: LiveStore) => (live ? powerStats(st.window(nodeId, [key], serverNow() - LIVE_WINDOW_S).values[0] ?? []) : EMPTY_STATS), [live, nodeId, key]),
    roundEq,
    store,
    live,
  );
  const hist = useRangeHistory(nodeId, keys, live ? null : range);
  const histStats = useMemo(() => {
    const data = dataOf(hist);
    return data ? powerStats(data.series[key] ?? [], data.max[key]) : null;
  }, [hist, key]);
  const stats = live ? liveStats : histStats;
  const span = RANGE_SHORT[range];
  const limit = powerLimit(info);
  const powerReason = notReported(info, key);
  const nowReason = useNodeGpuGap(nodeId, 'power_w');

  return (
    <Panel
      title="GPU power"
      subtitle="GPU rail only, measured by NVML. This is not whole-system or wall power."
      className={`tp-power${stale ? ' is-stale' : ''}`}
    >
      <div className="tp-power__body">
        <TimeSeriesChart node={nodeId} title="GPU power" series={series} format={formatWatts} height={228} yMin={0} store={store} />
        <div className="tp-power__stats">
          <Stat label="Now" value={now} format={wattsParts} stale={stale} updatedAt={updatedAt} unsupported={nowReason} />
          <RangeStat label={`Average · ${span}`} value={stats?.avg ?? null} loading={!live && hist.state === 'loading'} error={!live && hist.state === 'error'} unsupported={powerReason} />
          <RangeStat label={`Peak · ${span}`} value={stats?.peak ?? null} loading={!live && hist.state === 'loading'} error={!live && hist.state === 'error'} unsupported={powerReason} />
          <Stat label="Power limit" value={limit} format={wattsParts} unsupported={limit === null ? gpuSetGap(info, 'power_limit_w', 'every') : null} reporting />
        </div>
      </div>
    </Panel>
  );
}

function RangeStat({ label, value, loading, error, unsupported }: { label: string; value: number | null; loading: boolean; error: boolean; unsupported: NotReported | null }) {
  if (loading && !unsupported) {
    return (
      <div className="stat" aria-busy="true">
        <div className="stat__label">{label}</div>
        <Skeleton width={84} height={26} radius={8} style={{ marginTop: 2 }} />
      </div>
    );
  }
  return <Stat label={label} value={value} format={wattsParts} unsupported={unsupported} reporting={!error} footer={error ? 'History unavailable' : undefined} />;
}

/** Energy the GPU rail used over the range, today and the last 7 days, priced at the configured rate. */
export function EnergyPanel({ nodeId, info, range, stale, store = liveStore }: Omit<Props, 'updatedAt'>) {
  const settings = useCluster((s) => s.cluster?.settings) ?? DEFAULT_RATE;
  const rate = settings.energy_rate_per_kwh;
  const currency = settings.currency;
  const live = range === 'live';
  const keysId = energyKeys(info).filter(Boolean).join('|');
  const keys = useMemo(() => (keysId ? keysId.split('|') : []), [keysId]);
  const energyReason = gpuSetGap(info, 'energy_j', 'every');
  const systemReason = notReported(info, 'system.power_w');
  const pollEnergy = !energyReason && keys.length > 0;

  // Gate live energy ring scan on `live && pollEnergy`.
  const liveJ = useLiveDerived(
    nodeId,
    useCallback((st: LiveStore) => (live && pollEnergy ? sumOf(st.window(nodeId, keys, serverNow() - LIVE_WINDOW_S).values.map(counterDelta)) : null), [live, pollEnergy, nodeId, keys]),
    (a, b) => (a === null ? b === null : b !== null && Math.round(a) === Math.round(b)),
    store,
    live && pollEnergy,
  );
  const rangeHist = useRangeHistory(nodeId, keys, live || !pollEnergy ? null : range);
  const rangeJ: Loadable<number | null> = !pollEnergy
    ? { state: 'ready', data: null }
    : live
      ? { state: 'ready', data: liveJ }
      : mapLoadable(rangeHist, (d) => sumOf(keys.map((k) => historyEnergy(d.series[k], d.min[k]))));
  const todayJ = useSpanEnergy(nodeId, keys, 'today', store, pollEnergy);
  const weekJ = useSpanEnergy(nodeId, keys, '7d', store, pollEnergy);
  const stops = useGpuStops(nodeId, info, store);

  return (
    <Panel
      title="GPU energy"
      subtitle={
        <>
          Priced at <span className="num">{currency}{rate.toFixed(2)}</span> per kWh ·{' '}
          <Link href={paths.settings}>Change rate</Link>
        </>
      }
      className={`tp-energy${stale ? ' is-stale' : ''}`}
    >
      {energyReason ? (
        <Unsupported gap={energyReason} block />
      ) : (
        <>
          <dl className="tp-energy__list">
            {range === '7d' ? null : <EnergyRow label={`Last ${RANGE_SHORT[range]}`} value={rangeJ} rate={rate} currency={currency} />}
            <EnergyRow label="Today" value={todayJ} rate={rate} currency={currency} kwh />
            <EnergyRow label="Last 7 days" value={weekJ} rate={rate} currency={currency} kwh />
          </dl>
          {stops.length ? <p className="tp-note">These totals count {stopsText(stops)}, as {stops.length > 1 ? 'they are' : 'it is'} not responding.</p> : null}
        </>
      )}
      <div className="tp-energy__system">
        <div className="tp-energy__system-head">
          <span className="tp-energy__system-label">Whole-system power</span>
          {systemReason ? <Unsupported gap={systemReason} /> : <NoData />}
        </div>
        <p className="tp-note">
          These totals are the GPU rail only. CPU, memory, NIC and storage draw more on top, so the wall figure is higher.
        </p>
      </div>
    </Panel>
  );
}

export function useGpuStops(nodeId: string, info: NodeInfo | null | undefined, store: LiveStore = liveStore): GpuStop[] {
  return useLiveDerived(nodeId, useCallback((st: LiveStore) => gpuStops(st, nodeId, quietGpusOf(nodeId, info)), [nodeId, info]), sameStops, store);
}

function sumOf(values: readonly (number | null)[]): number | null {
  let sum: number | null = null;
  for (const v of values) if (v !== null) sum = (sum ?? 0) + v;
  return sum;
}

function EnergyRow({ label, value, rate, currency, kwh }: { label: string; value: Loadable<number | null>; rate: number; currency: string; kwh?: boolean }) {
  return (
    <div className="tp-energy__row">
      <dt>{label}</dt>
      <dd>
        {value.state === 'loading' ? (
          <>
            <Skeleton width={76} height={20} radius={6} />
            <Skeleton width={44} height={14} />
          </>
        ) : value.state === 'error' ? (
          <Tooltip content={`History unavailable: ${value.error instanceof Error ? value.error.message : String(value.error)}`}>
            <button type="button" className="tp-energy__err">{DASH}<span className="visually-hidden"> History unavailable</span></button>
          </Tooltip>
        ) : (
          <>
            <span className="tp-energy__kwh num is-stale-dim">{kwh ? formatKwh(value.data) : formatEnergyAuto(value.data)}</span>
            <span className="tp-energy__cost num is-stale-dim">{value.data == null ? '' : formatEnergyCost(value.data, rate, currency)}</span>
          </>
        )}
      </dd>
    </div>
  );
}
