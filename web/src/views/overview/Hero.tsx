// The one-second answer: cluster health (sentence + pill) and what the cluster is doing right now.
import { AnimatedNumber } from '../../design/components/AnimatedNumber';
import { Skeleton } from '../../design/components/Skeleton';
import { StatusPill } from '../../design/components/StatusPill';
import { wattsParts } from '../../lib/format';
import { gpuProcessesGap, gpusWithUnknownProcesses } from '../../lib/gpu';
import { isNewNode, needsSetup } from '../../lib/onboarding';
import { quietGpusOf } from '../../store/attention';
import { useCluster } from '../../store/cluster';
import { liveStore } from '../../store/live';
import { GuideChip } from '../guide/Guide';
import { excl } from '../shared/totalGap';
import { clusterGpuNow, shallowEqual, useAcross, useClusterHealth, useOnlineIds } from './hooks';
import { waitingLine, workloadSentence } from './model';

const intText = (n: number) => n.toFixed(0);
const wattsText = (n: number) => wattsParts(n, 'W').value;

export function Hero() {
  const health = useClusterHealth();

  return (
    <header className="ov-hero">
      <div className="ov-hero__line">
        <h1 className="ov-hero__sentence">{health.welcome ?? health.sentence}</h1>
        <StatusPill status={health.status} label={health.label} />
      </div>
      <Activity />
      <GuideChip />
    </header>
  );
}

/** "Serving X across 2 nodes · GPU 91% avg · 58 W total". Re-renders when the words change; numbers animate in place. */
function Activity() {
  const online = useOnlineIds();
  const nodesKey = useCluster((s) =>
    Object.values(s.nodes)
      .map((n) => `${n.node_id}:${n.status}:${isNewNode(n) ? '1' : '0'}:${needsSetup(n) ? '1' : '0'}:${n.info?.gpus.length ?? -1}:${n.info?.unsupported.length ?? 0}`)
      .join('|'),
  );
  const a = useAcross(
    online,
    () => {
      const nodes = useCluster.getState().nodes;
      const now = clusterGpuNow(online, nodes);
      return {
        workload: workloadSentence(online.map((id) => {
          const s = liveStore.latest(id);
          const info = nodes[id]?.info;
          const quiet = quietGpusOf(id, info);
          const of = info?.gpus.length ?? 0;
          return { id, procs: s?.procs ?? null, cannotTell: gpuProcessesGap(info, s, quiet) !== null, gpusRead: { from: of - gpusWithUnknownProcesses(info, s, quiet).length, of } };
        })),
        util: now.util === null ? null : Math.round(now.util),
        power: now.power === null ? null : Math.round(now.power * 10) / 10,
        dropped: now.dropped,
        utilFrom: now.utilFrom,
      };
    },
    shallowEqual,
    nodesKey,
  );

  if (!online.length) {
    const waiting = waitingLine(Object.values(useCluster.getState().nodes));
    return <p className={`ov-hero__activity${waiting ? '' : ' ov-dim'}`}>{waiting ?? 'No node is reporting live data.'}</p>;
  }
  if (a.util === null && a.workload === null) {
    return (
      <p className="ov-hero__activity" aria-hidden="true">
        <Skeleton width="min(100%, 22.5rem)" height="0.875rem" />
      </p>
    );
  }
  return (
    <p className="ov-hero__activity">
      {a.workload ? <span className="ov-hero__workload">{a.workload}</span> : null}
      {a.util !== null ? (
        <span className="ov-hero__numbers">
          {a.workload ? <span className="ov-hero__sep" aria-hidden="true">· </span> : null}
          GPU <AnimatedNumber value={a.util} format={intText} />% avg
          {a.utilFrom ? ` (${a.utilFrom})` : null}
          {a.power !== null ? (
            <>
              {'\u00a0'}· <AnimatedNumber value={a.power} format={wattsText} />{' '}W total
              {a.dropped ? `\u00a0· ${excl(a.dropped.split('\n'))}` : null}
            </>
          ) : null}
        </span>
      ) : null}
    </p>
  );
}

export function HeroSkeleton() {
  return (
    <header className="ov-hero" aria-hidden="true">
      <div className="ov-hero__line">
        <Skeleton width="min(100%, 18.75rem)" height="1.5rem" radius="0.4375rem" />
        <Skeleton width="4.875rem" height="1.5rem" radius="0.75rem" />
      </div>
      <p className="ov-hero__activity">
        <Skeleton width="min(100%, 22.5rem)" height="0.875rem" />
      </p>
    </header>
  );
}
