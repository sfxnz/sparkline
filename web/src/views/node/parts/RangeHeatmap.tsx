// The per-core Heatmap over the global time range: Live reads the shared LiveStore; 5m/1h/24h/7d pass
// downsampled history straight into Heatmap's direct `data` prop and invalidate only this (node, range) on Retry.
import { useEffect, useMemo, useState } from 'react';
import { medianStep } from '../../../charts/gaps';
import { Heatmap, type HeatmapData } from '../../../charts/Heatmap';
import { HistoryUnavailable } from '../../../charts/HistoryUnavailable';
import { NoDataInRange } from '../../../charts/NoDataInRange';
import { RefreshFailed } from '../../../charts/RefreshFailed';
import { fontScale } from '../../../charts/theme';
import { LIVE_WINDOW_S } from '../../../charts/TimeSeriesChart';
import { Skeleton } from '../../../design/components/Skeleton';
import { useLoadable } from '../../../lib/loadable';
import type { CoreInfo } from '../../../lib/types';
import { serverNow } from '../../../store/cluster';
import { historyCache, joinHistoryRefresh, RANGE_SECONDS, type HistoryRange } from '../../../store/history';
import { usePrefs } from '../../../store/prefs';
import { RANGE_AGO } from '../../shared/live';

const ROW_H = 13;
const GROUP_GAP = 10;

/** Height the Heatmap will take, so loading and error states keep the final layout. */
function heatmapHeight(cores: readonly CoreInfo[]): number {
  const kinds = new Set(cores.map((c) => c.kind)).size;
  return cores.length * Math.round(ROW_H * fontScale()) + Math.max(0, kinds - 1) * GROUP_GAP;
}

export function RangeHeatmap({ node, cores, cpuModel }: { node: string; cores: readonly CoreInfo[]; cpuModel: string }) {
  const range = usePrefs((s) => s.timeRange);
  return (
    <div className="nb-heatmap">
      {range === 'live' ? (
        <Heatmap node={node} cores={cores} cpuModel={cpuModel} windowS={LIVE_WINDOW_S} rowHeight={ROW_H} />
      ) : (
        <HistoryHeatmap key={range} node={node} cores={cores} cpuModel={cpuModel} range={range} />
      )}
      <div className="nb-heatmap__time" aria-hidden="true">
        <span>{RANGE_AGO[range]}</span>
        <span>Now</span>
      </div>
    </div>
  );
}

function HistoryHeatmap({ node, cores, cpuModel, range }: { node: string; cores: readonly CoreInfo[]; cpuModel: string; range: HistoryRange }) {
  const keys = useMemo(() => cores.map((c) => `cpu.core${c.id}.util`), [cores]);
  const keysId = keys.join('|');
  const [attempt, setAttempt] = useState(0);
  const [state, update] = useLoadable<{ data: HeatmapData; empty: boolean }>(`${node}|${keysId}|${range}|${attempt}`);

  useEffect(() => {
    if (!keysId) return;
    let cancelled = false;
    const list = keysId.split('|');
    const load = () => {
      historyCache
        .load(node, list, range, serverNow())
        .then((resp) => {
          if (cancelled) return;
          const stepS = Math.max(resp.resolution_s, medianStep(resp.ts));
          update({ data: { data: { ts: resp.ts, byKey: resp.series, stepS }, empty: resp.ts.length === 0 } });
        })
        .catch((error: unknown) => {
          if (!cancelled) update({ error });
        });
    };
    load();
    const stop = joinHistoryRefresh(range, load);
    return () => {
      cancelled = true;
      stop();
    };
  }, [node, keysId, range, attempt, update]);

  const height = heatmapHeight(cores);
  if (state.state === 'loading') return <Skeleton height={height} radius={6} />;
  if (state.state === 'error') {
    return (
      <div className="nb-heatmap__problem" style={{ minHeight: height }}>
        <HistoryUnavailable
          node={node}
          error={state.error}
          onRetry={() => {
            historyCache.invalidate(node, range);
            setAttempt((a) => a + 1);
          }}
        />
      </div>
    );
  }
  if (state.data.empty) {
    return (
      <div className="nb-heatmap__problem" style={{ minHeight: height }}>
        <NoDataInRange node={node} what="Per-core history" />
      </div>
    );
  }
  const note = state.state === 'refresh-failed' ? <RefreshFailed error={state.error} /> : undefined;
  return (
    <Heatmap
      node={node}
      cores={cores}
      cpuModel={cpuModel}
      windowS={RANGE_SECONDS[range]}
      rowHeight={ROW_H}
      data={state.data.data}
      cellAlign="center"
      note={note}
    />
  );
}
