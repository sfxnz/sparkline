// GPU utilisation and GPU (rail) power per node over the global time range. One chart per node and metric, all
// on the shared crosshair, so the rows line up in time.
import { lazy, Suspense, useMemo } from 'react';
import { Panel } from '../../design/components/Panel';
import { formatPercent, formatWatts } from '../../lib/format';
import { nodeGpuKey } from '../../lib/gpu';
import { useCluster } from '../../store/cluster';
import { usePrefs } from '../../store/prefs';
import { ChartSkeleton } from '../placeholders';
import { RANGE_TITLE } from '../shared/live';
import { useTotalFrom } from '../shared/totalGap';

const TimeSeriesChart = lazy(() => import('../../charts/TimeSeriesChart').then((m) => ({ default: m.TimeSeriesChart })));

const CHART_H = 128;
const pct = (n: number) => formatPercent(n);

function NodeRow({ id }: { id: string }) {
  const info = useCluster((s) => s.nodes[id]?.info);
  const from = useTotalFrom(id, 'util');
  const utilKey = nodeGpuKey(info, 'util');
  const powerKey = nodeGpuKey(info, 'power_w');
  const utilSeries = useMemo(() => [{ key: utilKey, label: from ? `${id} (${from})` : id }], [utilKey, id, from]);
  const powerSeries = useMemo(() => [{ key: powerKey, label: id }], [powerKey, id]);
  return (
    <div className="ov-chart__row">
      <TimeSeriesChart node={id} title={`${id} GPU utilisation`} series={utilSeries} format={pct} yMin={0} yMax={100} height={CHART_H} />
      <TimeSeriesChart node={id} title={`${id} GPU power`} series={powerSeries} format={formatWatts} yMin={0} yGroup="overview-gpu-power" height={CHART_H} />
    </div>
  );
}

export function ClusterChart({ nodes }: { nodes: readonly string[] }) {
  const range = usePrefs((s) => s.timeRange);
  return (
    <Suspense fallback={<ClusterChartSkeleton rows={nodes.length} />}>
      <Panel title="GPU activity" subtitle={`Utilisation and GPU power per node, on shared scales · ${RANGE_TITLE[range]}`}>
        <div className="ov-chart">
          <span className="ov-chart__col t-eyebrow" aria-hidden="true">Utilisation</span>
          <span className="ov-chart__col t-eyebrow" aria-hidden="true">GPU power</span>
          {nodes.map((id) => <NodeRow key={id} id={id} />)}
        </div>
      </Panel>
    </Suspense>
  );
}

export function ClusterChartSkeleton({ rows }: { rows: number }) {
  return (
    <Panel title="GPU activity" subtitle="Utilisation and GPU power per node" busy>
      <div className="ov-chart">
        <span className="ov-chart__col t-eyebrow">Utilisation</span>
        <span className="ov-chart__col t-eyebrow">GPU power</span>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="ov-chart__row">
            <ChartSkeleton height={CHART_H + 34} />
            <ChartSkeleton height={CHART_H + 34} />
          </div>
        ))}
      </div>
    </Panel>
  );
}
