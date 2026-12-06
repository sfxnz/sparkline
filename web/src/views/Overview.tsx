// Overview ('/'): is my cluster healthy and what is it doing?
// Hero sentence -> living node cards -> cluster totals + interconnect -> recent events -> GPU activity over time.
import { Activity, ServerOff } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { EmptyState } from '../design/components/EmptyState';
import { isNewNode, needsSetup } from '../lib/onboarding';
import { parseTimeRange, updateSearchParams } from '../lib/prefs';
import { useCluster } from '../store/cluster';
import { usePrefs } from '../store/prefs';
import { Guide } from './guide/Guide';
import { ClusterChart, ClusterChartSkeleton } from './overview/ClusterChart';
import { Hero, HeroSkeleton } from './overview/Hero';
import { InterconnectPanel, InterconnectSkeleton } from './overview/InterconnectPanel';
import { interconnectLinks } from './overview/model';
import { NodeCard, NodeCardSkeleton } from './overview/NodeCard';
import { RecentEvents, RecentEventsSkeleton } from './overview/RecentEvents';
import { SetupCard } from './overview/SetupCard';
import { Totals, TotalsSkeleton } from './overview/Totals';
import './views.css';
import './overview/overview.css';

/** Before the console's first hello, two nodes are the best guess for the skeleton. */
const SKELETON_NODES = 2;

export default function Overview() {
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const timeRange = usePrefs((s) => s.timeRange);
  const setPrefs = usePrefs((s) => s.set);
  const urlRange = useMemo(() => parseTimeRange(new URLSearchParams(search).get('range')), [search]);
  const prevUrlRange = useRef(urlRange);
  const prevTimeRange = useRef(timeRange);

  useEffect(() => {
    const urlChanged = prevUrlRange.current !== urlRange;
    const prefChanged = prevTimeRange.current !== timeRange;
    prevUrlRange.current = urlRange;
    prevTimeRange.current = timeRange;

    if (urlRange && urlRange !== timeRange && (urlChanged || !prefChanged)) {
      setPrefs({ timeRange: urlRange });
      return;
    }
    if (prefChanged && urlRange !== timeRange) {
      const nextSearch = updateSearchParams({ range: timeRange }, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    }
  }, [urlRange, timeRange, setPrefs, search, pathname, navigate]);

  const ready = useCluster((s) => s.cluster !== null);
  const order = useCluster((s) => s.order);
  // Narrow subscriptions: re-render Overview only when membership, NodeInfo, setup state, or fresh state changes.
  const infoKey = useCluster((s) => s.order.map((id) => `${id}:${s.nodes[id]?.info?.node_id ?? ''}`).join('|'));
  const setupKey = useCluster((s) => s.order.filter((id) => needsSetup(s.nodes[id])).join('\u0000'));
  const freshKey = useCluster((s) => s.order.filter((id) => isNewNode(s.nodes[id])).join('\u0000'));

  const setupSet = useMemo(() => new Set(setupKey ? setupKey.split('\u0000') : []), [setupKey]);
  const fresh = useMemo(() => (freshKey ? freshKey.split('\u0000') : []), [freshKey]);

  const links = useMemo(() => {
    const nodes = useCluster.getState().nodes;
    return interconnectLinks(order, Object.fromEntries(order.map((id) => [id, nodes[id]?.info])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, infoKey]);

  // Nodes that had never answered at some point while this page was open: their first reading is an arrival.
  // Tracked via store subscription so there is neither render-phase setState nor synchronous setState-in-effect.
  const [seenFresh, setSeenFresh] = useState<ReadonlySet<string>>(() => new Set(fresh));
  useEffect(() => {
    const sync = (s: ReturnType<typeof useCluster.getState>) => {
      const nowFresh = s.order.filter((id) => isNewNode(s.nodes[id]));
      if (!nowFresh.length) return;
      setSeenFresh((prev) => (nowFresh.every((id) => prev.has(id)) ? prev : new Set([...prev, ...nowFresh])));
    };
    return useCluster.subscribe(sync);
  }, []);
  const arriving = useMemo(() => (fresh.some((id) => !seenFresh.has(id)) ? new Set([...seenFresh, ...fresh]) : seenFresh), [fresh, seenFresh]);

  if (!ready) return <OverviewSkeleton />;
  if (!order.length) return <NoNodes />;

  // No node has ever reported: totals, events and charts would be a page of dashes. One quiet line instead.
  const nothingYet = fresh.length === order.length;
  return (
    <div className="view ov">
      <Hero />
      <div className="ov-cards">
        {order.map((id) => (setupSet.has(id) ? <SetupCard key={id} id={id} /> : <NodeCard key={id} id={id} arriving={arriving.has(id)} />))}
      </div>
      <Guide />
      {nothingYet ? (
        <NothingYet nodes={order} />
      ) : (
        <>
          <div className={`ov-pair${links.length ? '' : ' ov-pair--single'}`}>
            <Totals />
            {links.length ? <InterconnectPanel links={links} /> : null}
          </div>
          <RecentEvents />
          <ClusterChart nodes={order} />
        </>
      )}
    </div>
  );
}

function NothingYet({ nodes }: { nodes: readonly string[] }) {
  return (
    <div className="ov-quiet">
      <EmptyState icon={Activity} title="Totals, events and charts start with the first reading" compact>
        Nothing is missing from this page. It fills in by itself the moment {nodes.length === 1 ? nodes[0] : 'a node'} answers.
      </EmptyState>
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="view ov" aria-busy="true">
      <h1 className="visually-hidden">Overview</h1>
      <HeroSkeleton />
      <div className="ov-cards">
        {Array.from({ length: SKELETON_NODES }, (_, i) => (
          <NodeCardSkeleton key={i} />
        ))}
      </div>
      <div className="ov-pair">
        <TotalsSkeleton />
        <InterconnectSkeleton />
      </div>
      <RecentEventsSkeleton />
      <ClusterChartSkeleton rows={SKELETON_NODES} />
    </div>
  );
}

function NoNodes() {
  return (
    <div className="view ov">
      <h1 className="visually-hidden">Overview</h1>
      <div className="ov-empty material-regular">
        <EmptyState icon={ServerOff} title="No nodes configured">
          <p>
            Sparkline is running, but it isn’t watching any nodes yet. Add one <code>[[nodes]]</code> entry per node to
            <code>console.toml</code>, then restart <code>sparkline</code>.
          </p>
          <pre className="ov-empty__code">
            <code>{`[[nodes]]
id = "spark1"
url = "http://192.168.1.11:9750"

[[nodes]]
id = "spark2"
url = "http://192.168.1.12:9750"`}</code>
          </pre>
          <p>Each node runs <code>sparkline-agent</code> on port 9750 with the shared agent token.</p>
        </EmptyState>
      </div>
    </div>
  );
}
