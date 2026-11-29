// Thermals & Power: every temperature sensor grouped by where it sits, GPU rail power and energy, and the
// metrics this hardware does not report (fans, whole-system power) stated plainly instead of drawn as zero.
import { CircleSlash, Thermometer } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { Skeleton } from '../../design/components/Skeleton';
import { Stat } from '../../design/components/Stat';
import { notReported, type NotReported } from '../../lib/capabilities';
import { DASH, tempParts, wattsParts, type Formatter } from '../../lib/format';
import { everyGpuSilent, gpuIndexes, gpuSetGap, nodeGpuKey, notResponding, type SilentFor } from '../../lib/gpu';
import { dataOf } from '../../lib/loadable';
import type { NodeInfo, Sample } from '../../lib/types';
import { silentForOf } from '../../store/attention';
import { useCluster } from '../../store/cluster';
import { useLatest, type LiveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { ChartPanelSkeleton, StatSkeleton } from '../placeholders';
import { energyKeys, formatEnergyCost, joulesToKwh, kwhParts, stopsText } from '../shared/energy';
import { lastKnown, useLiveDerived, useNodeFreshness, useRangeHistory, useSpanEnergy } from '../shared/live';
import { sameGap } from '../shared/totalGap';
import { useStaleSince } from './parts/hooks';
import { CollectorErrors } from './parts/Notices';
import { NowLabel } from './parts/NowLabel';
import { EnergyPanel, PowerPanel, useGpuStops } from './parts/Power';
import { SensorGroupPanel } from './parts/SensorGroup';
import { NodeTempFooter } from './parts/TempFooter';
import { buildGroups, hottest, type SensorGroup } from './parts/thermal';
import { useNodeGpuGap } from './parts/useGpuGap';
import './parts/node.css';

const rpmParts: Formatter = (rpm) => (Number.isFinite(rpm) ? { value: Math.round(rpm).toString(), unit: 'RPM' } : { value: DASH, unit: '' });

export default function Thermals({ nodeId }: { nodeId: string }) {
  const info = useCluster((s) => s.nodes[nodeId]?.info ?? null);
  const { hasData, waiting } = useNodeFreshness(nodeId);
  const range = usePrefs((s) => s.timeRange);
  const { stale, updatedAt } = useStaleSince(nodeId);
  const groups = useMemo(() => buildGroups(info), [info]);
  const keys = useMemo(() => groups.flatMap((g) => g.sensors.map((s) => s.key)), [groups]);
  const history = useRangeHistory(nodeId, keys, range === 'live' ? null : range);
  // Board sensors come from hwmon; the GPU's temperature, power and energy come from NVML and still read without it.
  const sensorGap = notReported(info, 'temp');

  if ((!info || !hasData) && waiting) return <ThermalsSkeleton />;
  if (!info || !hasData) {
    return (
      <div className="view tp">
        <CollectorErrors nodeId={nodeId} only={['gpu', 'thermal']} />
        <Panel label="Thermals">
          <EmptyState icon={Thermometer} title={`No readings from ${nodeId} yet`}>
            Temperatures and power appear here as soon as the agent on {nodeId} sends its first sample.
          </EmptyState>
        </Panel>
      </div>
    );
  }

  return (
    <div className="view tp">
      <CollectorErrors nodeId={nodeId} only={['gpu', 'thermal']} />
      <ThermalHeader nodeId={nodeId} groups={groups} stale={stale} updatedAt={updatedAt} sensorGap={sensorGap} />
      <div className="tp-groups">
        {groups.map((g) => (
          <SensorGroupPanel key={g.id} nodeId={nodeId} group={g} info={info} range={range} history={history} stale={stale} />
        ))}
        {sensorGap ? (
          <Panel title="Board sensors" subtitle="Temperatures outside the GPU, read from hwmon">
            <EmptyState icon={CircleSlash} title={sensorGap.label} compact>{sensorGap.detail}</EmptyState>
          </Panel>
        ) : null}
      </div>
      <div className="tp-power-row">
        <PowerPanel nodeId={nodeId} info={info} range={range} stale={stale} updatedAt={updatedAt} />
        <EnergyPanel nodeId={nodeId} info={info} range={range} stale={stale} />
      </div>
    </div>
  );
}

const sameHot = (a: { label: string; c: number } | null, b: { label: string; c: number } | null) =>
  a === b || (a !== null && b !== null && a.label === b.label && Math.round(a.c) === Math.round(b.c));

const sameFan = (a: { rpm: number; count: number } | null, b: { rpm: number; count: number } | null) =>
  a === b || (a !== null && b !== null && Math.round(a.rpm) === Math.round(b.rpm) && a.count === b.count);

/** Read the fastest reported fan RPM from `fan.*` keys in the node's live buffer, if any. */
function readFans(st: LiveStore, nodeId: string): { rpm: number; count: number } | null {
  let max: number | null = null;
  let count = 0;
  for (const k of st.keys(nodeId)) {
    if (!k.startsWith('fan.')) continue;
    const v = lastKnown(st, nodeId, k)?.value;
    if (v == null || !Number.isFinite(v)) continue;
    count++;
    if (max === null || v > max) max = v;
  }
  return max === null ? null : { rpm: max, count };
}

/** The one-glance answer: what is hottest, how close the GPU is to slowing down, what it draws, what today cost. */
function ThermalHeader({ nodeId, groups, stale, updatedAt, sensorGap }: { nodeId: string; groups: SensorGroup[]; stale: boolean; updatedAt: number | null; sensorGap: NotReported | null }) {
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const hot = useLiveDerived(nodeId, useCallback((st: LiveStore) => hottest(groups, (k) => st.latestValue(nodeId, k)), [groups, nodeId]), sameHot);
  const tempKey = nodeGpuKey(info, 'temp_c');
  const powerKey = nodeGpuKey(info, 'power_w');
  const gpuTemp = useLiveDerived(nodeId, useCallback((st: LiveStore) => st.latestValue(nodeId, tempKey), [nodeId, tempKey]), Object.is);
  const gpuPower = useLiveDerived(nodeId, useCallback((st: LiveStore) => st.latestValue(nodeId, powerKey), [nodeId, powerKey]), Object.is);
  const fan = useLiveDerived(nodeId, useCallback((st: LiveStore) => readFans(st, nodeId), [nodeId]), sameFan);
  const anySensor = groups.some((g) => g.sensors.some((s) => !notReported(info, s.key)));
  const tempGap = useNodeGpuGap(nodeId, 'temp_c');
  const powerGap = useNodeGpuGap(nodeId, 'power_w');
  const fanGap = notReported(info, 'fan');
  const energySilent = useLatest(nodeId, useCallback((s: Sample | null) => energyGpusSilent(info, s, silentForOf(nodeId, info)), [nodeId, info]), sameGap);

  return (
    <Panel label={`${nodeId} thermals and power summary`} className="tp-head">
      <NowLabel />
      <div className="nstats">
        <Stat label="Hottest sensor" value={hot?.c} format={tempParts} stale={stale} updatedAt={updatedAt} unsupported={anySensor ? null : sensorGap} reporting={!stale} footer={hot?.label} />
        <Stat
          label="GPU temperature"
          value={gpuTemp}
          format={tempParts}
          stale={stale}
          updatedAt={updatedAt}
          unsupported={tempGap}
          reporting={!stale}
          footer={gpuTemp == null ? undefined : <NodeTempFooter nodeId={nodeId} oneGpuTemp={gpuTemp} />}
        />
        <Stat label="GPU power" value={gpuPower} format={wattsParts} stale={stale} updatedAt={updatedAt} unsupported={powerGap} reporting={!stale} footer="GPU rail only" />
        <EnergyToday nodeId={nodeId} silent={energySilent} />
        <Stat
          label="Fans"
          value={fan?.rpm ?? null}
          format={rpmParts}
          stale={stale}
          updatedAt={updatedAt}
          unsupported={fanGap}
          reporting={!stale}
          footer={fan && fan.count > 1 ? `Fastest of ${fan.count} fans` : undefined}
        />
      </div>
    </Panel>
  );
}

function energyGpusSilent(info: NodeInfo | null | undefined, s: Sample | null, silentFor: SilentFor): NotReported | null {
  const [only = 0, ...more] = gpuIndexes(info);
  return more.length ? everyGpuSilent(info, s, silentFor) : notResponding(info, s, only, silentFor);
}

function EnergyToday({ nodeId, silent }: { nodeId: string; silent: NotReported | null }) {
  const settings = useCluster((s) => s.cluster?.settings);
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const declared = gpuSetGap(info, 'energy_j', 'every');
  const keys = useMemo(() => energyKeys(info), [info]);
  const poll = !declared && keys.length > 0;
  const today = useSpanEnergy(nodeId, keys, 'today', undefined, poll);
  const stops = useGpuStops(nodeId, info);
  const j = poll ? dataOf(today) : null;
  const cost = j == null || !settings ? undefined : `${formatEnergyCost(j, settings.energy_rate_per_kwh, settings.currency)} so far`;
  const counted = stops.length ? stopsText(stops) : undefined;
  if (poll && today.state === 'loading') {
    return (
      <div className="stat stat--md" aria-busy="true">
        <div className="stat__label">GPU energy today</div>
        <Skeleton width={84} height={24} radius={8} style={{ marginTop: 2 }} />
      </div>
    );
  }
  return (
    <Stat
      label="GPU energy today"
      value={j == null ? null : joulesToKwh(j)}
      format={kwhParts}
      unsupported={declared ?? (j == null ? silent : null)}
      reporting={!poll || 'data' in today}
      footer={poll && today.state === 'error' ? 'History unavailable' : [cost, counted].filter(Boolean).join(' · ') || undefined}
    />
  );
}

function ThermalsSkeleton() {
  return (
    <div className="view tp" aria-busy="true">
      <Panel label="Thermals and power summary" busy className="tp-head">
        <div className="nstats">
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
        </div>
      </Panel>
      <div className="tp-groups">
        <ChartPanelSkeleton title="GPU" height={260} />
        <ChartPanelSkeleton title="SoC · ACPI zones" height={260} />
        <ChartPanelSkeleton title="NVMe" height={260} />
        <ChartPanelSkeleton title="Network" height={260} />
      </div>
    </div>
  );
}
