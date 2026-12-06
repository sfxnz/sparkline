import { ChevronDown, CircleSlash, Clock, RotateCw, ServerOff, Unplug } from 'lucide-react';
import { m } from 'motion/react';
import { Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearch } from 'wouter';
import { isNodeTab, NODE_TABS, paths, type NodeTab } from '../app/routes';
import { EmptyState } from '../design/components/EmptyState';
import { ErrorBoundary } from '../design/components/ErrorBoundary';
import { Panel } from '../design/components/Panel';
import { Button } from '../design/components/Button';
import { InlineCode } from '../design/components/InlineCode';
import { Skeleton } from '../design/components/Skeleton';
import { StatusPill } from '../design/components/StatusPill';
import { Tabs } from '../design/components/Tabs';
import { springs } from '../design/motion';
import { useNow } from '../design/useNow';
import { api } from '../lib/api';
import { notReported } from '../lib/capabilities';
import { formatAgo, formatDuration, sentence } from '../lib/format';
import { nicHeading, nicModel } from '../lib/interconnect';
import { memoryLayout } from '../lib/memoryLayout';
import { needsSetup, reachOf } from '../lib/onboarding';
import { gpuHeadline } from '../lib/platform';
import { parseTimeRange, updateSearchParams } from '../lib/prefs';
import type { NodeInfo, NodeState } from '../lib/types';
import { serverNow, useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { useNodeDisplayStatus } from '../store/attention';
import { usePrefs } from '../store/prefs';
import { TAB_COMPONENTS } from './node/tabs';
import { NodeSetup } from './shared/NodeSetup';
import { PlatformSheet } from './node/parts/PlatformSheet';
import { SummarySkeleton } from './node/parts/SummarySkeleton';
import { ChartPanelSkeleton, StatSkeleton } from './placeholders';
import './node/parts/node.css';
import './views.css';

// The metric prefixes each tab's data comes from. When the agent declares all of them unsupported (its collector
// could not start), the tab says why instead of drawing the agent's placeholder zeros.
const TAB_METRICS: Partial<Record<NodeTab, readonly string[]>> = { memory: ['mem'], cpu: ['cpu'], network: ['net'], storage: ['disk', 'fs'], processes: ['procs'] };
const tabMetrics = (tab: NodeTab, info: NodeInfo | null | undefined): readonly string[] =>
  tab === 'gpu' ? (info?.gpus.length ? info.gpus.map((g) => `gpu${g.index}`) : ['gpu0']) : (TAB_METRICS[tab] ?? []);

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export default function Node() {
  const params = useParams<{ id: string; tab?: string }>();
  const [pathname, navigate] = useLocation();
  const search = useSearch();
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

  const id = safeDecode(params.id);
  const tab: NodeTab = isNodeTab(params.tab) ? params.tab : 'summary';
  const tabLabel = NODE_TABS.find((t) => t.id === tab)?.label ?? 'Summary';
  const known = useCluster((s) => s.cluster !== null);
  const exists = useCluster((s) => id in s.nodes);
  const info = useCluster((s) => s.nodes[id]?.info);
  const gaps = tabMetrics(tab, info).map((m) => notReported(info, m));
  const gap = gaps.length && gaps.every(Boolean) ? gaps[0] : null;
  const setup = useCluster((s) => { const n = s.nodes[id]; return needsSetup(n) ? n : undefined; });
  const searchSuffix = search ? (search.startsWith('?') ? search : `?${search}`) : '';

  if (known && !exists) return <NodeNotFound id={id} />;
  // Never connected: the fix, in place of eight tabs of dashes. The tabs appear with the first reading.
  if (setup) {
    return (
      <div className="view node">
        <NodeHeader id={id} />
        <Panel className="node-setup" material="thin" label={`${id} is not connected yet`}>
          <NodeSetup node={setup} headingLevel={2} />
        </Panel>
        {/* An agent that answered and said no stays that way until the fix is done, and the card says so. */}
        {reachOf(setup.status) === 'turned-away' ? null : <p className="node-setup__note">This page fills in by itself when {id} answers.</p>}
      </div>
    );
  }

  const TabComponent = TAB_COMPONENTS[tab];
  return (
    <div className="view node">
      <NodeHeader id={id} />
      <NodeNotice id={id} />
      <Tabs label={`${id} sections`} items={NODE_TABS} value={tab} onChange={(t) => { navigate(`${paths.node(id, t)}${searchSuffix}`); }}>
        {exists ? (
          <Suspense fallback={<TabSkeleton label={tabLabel} tab={tab} info={info} />}>
            <ErrorBoundary what={`The ${tabLabel} tab`} resetKey={`${id}/${tab}`}>
              {gap ? (
                <div className="view">
                  <Panel label={`${tabLabel} not reported`}>
                    <EmptyState icon={CircleSlash} title={gap.label}>{sentence(gap.detail)}</EmptyState>
                  </Panel>
                </div>
              ) : (
                <TabComponent nodeId={id} />
              )}
            </ErrorBoundary>
          </Suspense>
        ) : (
          <TabSkeleton label={tabLabel} tab={tab} info={info} />
        )}
      </Tabs>
    </div>
  );
}

function TabSkeleton({ label, tab, info }: { label: string; tab: NodeTab; info: NodeInfo | null | undefined }) {
  if (tab === 'summary') return <SummarySkeleton memory={memoryLayout(info).name} nic={nicHeading(nicModel(info?.net))} />;
  return (
    <div className="view" aria-busy="true">
      <Panel label={`${label} summary`} busy>
        <div className="ph-statrow">
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
          <StatSkeleton />
        </div>
      </Panel>
      <div className="grid grid--2">
        <ChartPanelSkeleton title={`${label} · loading`} />
        <ChartPanelSkeleton title={`${label} · loading`} />
      </div>
    </div>
  );
}

/** Agent host from the node URL ("http://192.168.1.11:9750" -> "192.168.1.11"). */
function agentHost(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

function metaItems(node: NodeState, now: number): string[] {
  const info = node.info;
  const host = agentHost(node.url);
  // Never connected: once the console has given up waiting (offline/error), say where it looks instead of a
  // skeleton that would read as "still loading".
  if (!info) return node.status !== 'connecting' && host ? [host] : [];
  const listsNvidiaGpu = info.gpus.some((g) => (g.vendor ?? 'nvidia') === 'nvidia');
  return [
    info.hostname !== node.node_id ? info.hostname : null,
    host,
    gpuHeadline(info),
    listsNvidiaGpu && info.driver ? `Driver ${info.driver}` : null,
    listsNvidiaGpu && info.cuda ? `CUDA ${info.cuda}` : null,
    `Agent ${info.agent_version}`,
    info.boot_time ? `Up ${formatDuration(now - info.boot_time)}` : null,
  ].filter((x): x is string => !!x);
}

/** Node name, status and identity. Shares layout ids with the overview card for a continuous transition. */
function NodeHeader({ id }: { id: string }) {
  const node = useCluster((s) => s.nodes[id]);
  useNow(60_000); // uptime
  const status = useNodeDisplayStatus(id);
  const items = node ? metaItems(node, serverNow()) : [];
  const info = node?.info;
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === id;
  const sheetId = useId();

  return (
    // The frame morphs from the card; its children carry `layout` so Motion counter-scales them (text and pill keep
    // their shape during the flight instead of stretching with the frame).
    <m.header layoutId={`node-card-${id}`} transition={springs.layout} className="nhead material-regular">
      <div className="nhead__row">
        <m.h1 layoutId={`node-title-${id}`} transition={springs.layout} className="nhead__name t-title1">
          {id}
        </m.h1>
        <m.span layout="position" transition={springs.layout} className="nhead__pill">
          {node ? <StatusPill status={status} /> : <Skeleton width={84} height={24} radius={12} />}
        </m.span>
      </div>
      {items.length ? (
        <m.div layout="position" transition={springs.layout} className="nhead__metarow">
          <ul className="nhead__meta" aria-label={`${id} details`}>
            {items.map((t, i) => (
              <li key={`${i}:${t}`}>{t}</li>
            ))}
          </ul>
          {info ? (
            <button type="button" className="nhead__more" aria-expanded={open} aria-controls={sheetId} onClick={() => { setOpenFor(open ? null : id); }}>
              Details
              <ChevronDown aria-hidden="true" className="nhead__chevron" />
            </button>
          ) : null}
        </m.div>
      ) : (
        <m.div layout="position" transition={springs.layout} className="nhead__meta" aria-hidden="true">
          <Skeleton width={360} height={12} />
        </m.div>
      )}
      {info ? (
        <div id={sheetId} hidden={!open}>
          {open ? (
            <m.div layout="position" transition={springs.layout} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <PlatformSheet info={info} />
            </m.div>
          ) : null}
        </div>
      ) : null}
    </m.header>
  );
}

function NodeNotFound({ id }: { id: string }) {
  const order = useCluster((s) => s.order);
  return (
    <div className="view node">
      <h1 className="visually-hidden">{`Node ${id} not found`}</h1>
      <Panel label="Node not found">
        <EmptyState
          icon={ServerOff}
          title={`There is no node called “${id}”`}
          action={
            <Link href={paths.overview} className="btn btn--secondary btn--md">
              Go to Overview
            </Link>
          }
        >
          {order.length ? (
            <>
              This console knows{' '}
              {order.map((n, i) => (
                <span key={n}>
                  {i > 0 ? (i === order.length - 1 ? ' and ' : ', ') : null}
                  <Link href={paths.node(n)}>{n}</Link>
                </span>
              ))}
              . Nodes are listed in the console configuration (<code>[[nodes]]</code> in console.toml).
            </>
          ) : (
            <>No nodes are configured. Add them under <code>[[nodes]]</code> in console.toml.</>
          )}
        </EmptyState>
      </Panel>
    </div>
  );
}

/**
 * Why this node has no live data (stale, offline or error): one compact banner under the page identity, using the
 * console's Problem copy (cause, fix and Retry inline). It also labels every value below, once, as last known.
 */
export function NodeNotice({ id }: { id: string }) {
  const node = useCluster((s) => s.nodes[id]);
  const consoleLive = useConnection((s) => s.status === 'live');
  const [retryErr, setRetryErr] = useState<string | null>(null);
  const visible = Boolean(node) && !(consoleLive && (node?.status === 'online' || node?.status === 'connecting'));
  useNow(1000, visible);
  if (!visible || !node) return null;
  const now = serverNow();
  const age = node.last_sample_ts ? `Last known values · ${formatAgo(node.last_sample_ts, now)}` : 'No samples received yet';
  const down = consoleLive && node.status !== 'stale' && node.error;
  const Icon = down ? Unplug : Clock;
  const message = !consoleLive ? 'Not live: the connection to Sparkline was lost' : down ? node.error?.message : `${id} is not reporting`;
  const secs = node.next_retry_ts ? Math.max(0, Math.ceil(node.next_retry_ts - now)) : null;
  return (
    <section className={`nbanner ${down ? 'tone-warn' : 'tone-stale'}`} aria-label={`${id} status`}>
      <Icon className="nbanner__icon" aria-hidden="true" />
      <div className="nbanner__body">
        <p className="nbanner__line">
          <strong>{message}</strong>
          {down && node.error?.cause ? <span className="nbanner__cause"><InlineCode text={node.error.cause} /></span> : null}
        </p>
        <p className="nbanner__meta num">
          {down && node.error?.fix ? <span className="nbanner__fix"><InlineCode text={node.error.fix} /> · </span> : null}
          {age}
          {down && secs !== null ? (secs > 0 ? ` · retrying in ${secs}\u00a0s` : ' · retrying…') : ''}
        </p>
        {retryErr ? <p className="nbanner__err" role="alert">Retry failed: {retryErr}</p> : null}
      </div>
      {down ? (
        <Button
          size="sm"
          variant="secondary"
          icon={<RotateCw />}
          onClick={() => {
            setRetryErr(null);
            void api.retryNode(id).catch((err: unknown) => {
              setRetryErr(err instanceof Error ? err.message : 'Request failed');
            });
          }}
        >
          Retry
        </Button>
      ) : null}
    </section>
  );
}
