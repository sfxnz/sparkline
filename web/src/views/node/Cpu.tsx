// CPU tab: how busy the CPU is, split by core type, and which cores carry the load.
import { Cpu as CpuIcon } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { TimeSeriesChart } from '../../charts/TimeSeriesChart';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { Skeleton } from '../../design/components/Skeleton';
import { notReported } from '../../lib/capabilities';
import { coreLayout, type CoreGroup, type CoreLayout } from '../../lib/cores';
import { percentParts, tempParts } from '../../lib/format';
import type { NodeInfo, SensorInfo } from '../../lib/types';
import { ChartPanelSkeleton, StatSkeleton } from '../placeholders';
import { useNodeFreshness } from '../shared/live';
import { UpdatedAgo } from '../shared/UpdatedAgo';
import { CoreGrid } from './parts/CoreGrid';
import { groupSize, loadFormatter, meanUtil, utilSeries } from './parts/cores';
import { useDerived, useNodeInfo } from './parts/hooks';
import { LiveStat } from './parts/LiveStat';
import { CollectorErrors } from './parts/Notices';
import { NowLabel } from './parts/NowLabel';
import { RangeHeatmap } from './parts/RangeHeatmap';
import './parts/node.css';

export default function Cpu({ nodeId }: { nodeId: string }) {
  const info = useNodeInfo(nodeId);
  const { hasData, stale, waiting } = useNodeFreshness(nodeId);
  if ((!info || !hasData) && waiting) {
    return <CpuSkeleton layout={info ? coreLayout(info.cores, info.cpu_model) : null} />;
  }
  if (!info || !hasData) {
    return (
      <div className="view view--flush nb">
        <CollectorErrors nodeId={nodeId} only={['cpu']} />
        <Panel label="CPU">
          <EmptyState icon={CpuIcon} title={`No CPU readings from ${nodeId} yet`}>
            {stale
              ? `No CPU readings were cached before ${nodeId} stopped reporting. They appear as soon as ${nodeId} reconnects.`
              : `CPU readings appear here as soon as the agent on ${nodeId} sends its first sample.`}
          </EmptyState>
        </Panel>
      </div>
    );
  }
  return <CpuView node={nodeId} info={info} />;
}

const GROUP_STATS = [
  { kind: 'performance', label: 'Performance cores', metric: 'cpu.perf_util' },
  { kind: 'efficiency', label: 'Efficiency cores', metric: 'cpu.eff_util' },
] as const;

function groupStats({ groups }: CoreLayout) {
  return GROUP_STATS.flatMap((s) => {
    const group = groups.find((g) => g.kind === s.kind);
    return group ? [{ ...s, group }] : [];
  });
}

function CpuView({ node, info }: { node: string; info: NodeInfo }) {
  const layout = useMemo(() => coreLayout(info.cores, info.cpu_model), [info.cores, info.cpu_model]);
  const n = info.cores.length;
  const { stale } = useNodeFreshness(node);
  const pct = useCallback((v: number) => `${v.toFixed(0)}%`, []);
  const loadParts = useMemo(() => loadFormatter(n), [n]);
  const psiUnsupported = notReported(info, 'cpu.psi_some');

  return (
    <div className="view view--flush nb">
      <CollectorErrors nodeId={node} only={['cpu']} />
      <Panel label="CPU summary">
        <NowLabel />
        <div className="nstats">
          <LiveStat nodeId={node} label="CPU utilisation" format={percentParts} metric="cpu.util" unsupported={notReported(info, 'cpu.util')} footer={`Average of ${n} cores`} />
          {groupStats(layout).map(({ label, metric, group }) => (
            <LiveStat
              key={label}
              nodeId={node}
              label={label}
              format={percentParts}
              derive={(get) => get(metric) ?? meanUtil(group.cores.map((c) => get(`cpu.core${c.id}.util`)))}
              footer={groupSize(group)}
            />
          ))}
          <LiveStat nodeId={node} label="Load average · 1 min" format={loadParts} metric="cpu.load1" unsupported={notReported(info, 'cpu.load1')} footer={<LoadFooter node={node} />} />
          <LiveStat
            nodeId={node}
            label="CPU pressure"
            format={percentParts}
            metric="cpu.psi_some"
            unsupported={psiUnsupported}
            footer="Waiting for a CPU · 10 s avg"
          />
          <LiveStat nodeId={node} label="CPU temperature" format={tempParts} metric="cpu.temp" unsupported={notReported(info, 'cpu.temp')} footer={cpuTempFooter(info.sensors)} />
        </div>
      </Panel>

      <Panel title="Per-core utilisation" subtitle={heatmapSubtitle(layout)} actions={stale ? <UpdatedAgo node={node} label="Last updated" stale /> : undefined}>
        <div className={`nb-heatmap-wrap${stale ? ' is-stale' : ''}`}>
          <RangeHeatmap node={node} cores={info.cores} cpuModel={info.cpu_model} />
        </div>
      </Panel>

      <div className="grid nb-grid-cpu">
        <Panel title="Cores now" subtitle="Utilisation and current clock">
          <div className={stale ? 'is-stale' : undefined}>
            <CoreGrid node={node} layout={layout} />
          </div>
        </Panel>
        <Panel title={layout.split ? 'Utilisation by core type' : 'Utilisation'} subtitle={layout.split ? 'Average across the cores of each kind' : 'Average across all cores'}>
          <TimeSeriesChart node={node} title={layout.split ? 'CPU utilisation by core type' : 'CPU utilisation'} series={utilSeries(layout, { designs: true })} format={pct} yMin={0} yMax={100} height={282} />
        </Panel>
      </div>
    </div>
  );
}

function heatmapSubtitle({ product, split, groups }: CoreLayout): string {
  const facts = (g: CoreGroup) => [g.design, g.maxMhz ? `up to ${(g.maxMhz / 1000).toFixed(2)} GHz` : null].filter(Boolean).join(', ');
  const parts = groups.map((g) => (facts(g) ? `${g.label.toLowerCase()} (${facts(g)})` : g.label.toLowerCase()));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} above ${parts[parts.length - 1] ?? ''}` : (parts[0] ?? 'cores');
  const rows = 'One row per core, coloured by utilisation (scale below).';
  if (!product) return `${list.charAt(0).toUpperCase()}${list.slice(1)}. ${rows}`;
  if (split) return `${product}: ${list}. ${rows}`;
  return `${[product, ...groups.map(facts)].filter(Boolean).join(', ')}. ${rows}`;
}

/** k10temp reports Tdie only on parts that offset Tctl. Without Tdie the agent's hottest reading counts Tctl, which
 *  AMD defines for fan control on an arbitrary scale. */
function cpuTempFooter(sensors: readonly SensorInfo[]): string {
  const k10temp = (reading: string) => sensors.some((s) => new RegExp(`^k10temp\\.${reading}(_\\d+)?$`).test(s.id));
  return k10temp('tctl') && !k10temp('tdie') ? 'Includes Tctl, a fan-control value' : 'Hottest CPU sensor';
}

/** "5 min 3.10 · 15 min 2.95" (from the latest sample: the 5/15-minute loads are not kept in history). */
function LoadFooter({ node }: { node: string }) {
  const text = useDerived(node, (get) => {
    const l5 = get('cpu.load5');
    const l15 = get('cpu.load15');
    return l5 === null || l15 === null ? '' : `5 min ${l5.toFixed(2)} · 15 min ${l15.toFixed(2)}`;
  });
  return <span className="num">{text}</span>;
}

function CpuSkeleton({ layout }: { layout: CoreLayout | null }) {
  const split = layout?.split ?? true;
  return (
    <div className="view view--flush nb" aria-busy="true">
      <Panel label="CPU summary" busy>
        <div className="nstats">
          <StatSkeleton />
          {(layout ? groupStats(layout) : GROUP_STATS).map((s) => <StatSkeleton key={s.label} />)}
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
        </div>
      </Panel>
      <Panel title="Per-core utilisation" busy>
        <Skeleton height={290} radius={6} />
      </Panel>
      <div className="grid nb-grid-cpu">
        <ChartPanelSkeleton title="Cores now" height={260} />
        <ChartPanelSkeleton title={split ? 'Utilisation by core type' : 'Utilisation'} height={270} />
      </div>
    </div>
  );
}
