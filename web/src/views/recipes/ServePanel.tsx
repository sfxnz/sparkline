// One serve: what it is doing on each node, live from the stream's store, the address to send requests to once it
// answers, its log tail, and Stop.
import { ScrollText, Square } from 'lucide-react';
import { useMemo, useRef, useState, useEffect } from 'react';
import { Badge } from '../../design/components/Badge';
import { Button } from '../../design/components/Button';
import { CommandLine } from '../../design/components/CommandLine';
import { ConfirmDialog } from '../../design/components/Dialog';
import { Panel } from '../../design/components/Panel';
import { ProblemBanner } from '../../design/components/ProblemBanner';
import { ProblemState } from '../../design/components/ProblemState';
import { StatusPill } from '../../design/components/StatusPill';
import { useNow } from '../../design/useNow';
import { problemOf, recipesApi } from '../../lib/api';
import { andList, formatAgo } from '../../lib/format';
import { modelServerAtPort } from '../../lib/metrics';
import type { Problem, Serve } from '../../lib/types';
import { serverNow, useCluster } from '../../store/cluster';
import { useLatest } from '../../store/live';
import { useServes } from '../../store/serve';
import { useNodeStale } from '../shared/live';
import { ModelBenchmarkLink } from '../shared/ModelBenchmarkLink';
import { isActive, rankLabel, serveAddress, serveDomId, serveLog, shortSha, STATUS_LOOK } from './model';

/** Ticks every 30s ONLY once the serve has ended (zero timer ticks while starting/serving/stopping). */
function ServeStatusPill({ status, finishedTs }: { status: Serve['status']; finishedTs: number | null }) {
  const look = STATUS_LOOK[status];
  const ended = !isActive(status) && finishedTs != null;
  useNow(30_000, ended);
  const suffix = ended ? ` ${formatAgo(finishedTs, serverNow())}` : '';
  return <StatusPill status={look.status} label={`${look.label}${suffix}`} />;
}

export function ServePanel({ serve }: { serve: Serve }) {
  const [confirming, setConfirming] = useState(false);
  const [stopSent, setStopSent] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);

  const look = STATUS_LOOK[serve.status];
  const nodes = useMemo(() => Object.values(serve.nodes).sort((a, b) => a.rank - b.rank), [serve.nodes]);
  const nodeIds = useMemo(() => (nodes.length ? nodes.map((n) => n.node_id) : [serve.head]), [nodes, serve.head]);
  const logLines = useMemo(() => serveLog(serve), [serve]);
  const canStop = serve.status === 'starting' || serve.status === 'serving';
  const stopping = serve.status === 'stopping' || (stopSent && canStop);
  const headUrl = useCluster((c) => c.nodes[serve.head]?.url);
  const address = serveAddress(serve, headUrl);
  const error = serve.error ?? nodes.find((n) => n.error)?.error;

  const stop = () => {
    setConfirming(false);
    setStopSent(true);
    setProblem(null);
    void recipesApi.stop(serve.id).then(
      (s) => { useServes.getState().upsert([s]); },
      (e: unknown) => { setProblem(problemOf(e, `stop ${serve.name}`)); },
    ).finally(() => { setStopSent(false); });
  };

  return (
    <Panel
      id={serveDomId(serve.id)}
      title={serve.name}
      subtitle={`${serve.owner}/${serve.repo} at commit ${shortSha(serve.sha)}`}
      className="serve"
      actions={
        <>
          <Badge tone="neutral" size="sm">port {serve.port}</Badge>
          <ServeStatusPill status={serve.status} finishedTs={serve.finished_ts} />
          {isActive(serve.status) ? (
            <Button variant="destructive" size="sm" icon={<Square />} disabled={!canStop || stopping} onClick={() => { setConfirming(true); }} aria-label={stopping ? undefined : `Stop ${serve.name}`}>
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          ) : null}
        </>
      }
    >
      {/* Status changes only (never phases or log lines), politely. */}
      <p className="visually-hidden" role="status">{serve.name}: {look.label.toLowerCase()}</p>
      <div className="serve__body">
        {problem ? <ProblemBanner problem={problem} action={<Button size="sm" variant="ghost" onClick={() => { setProblem(null); }}>Dismiss</Button>} /> : null}

        {serve.status === 'failed' ? (
          <ProblemState message={error?.message ?? `${serve.name} failed`} cause={error?.cause} fix={error?.fix} compact as="h3" />
        ) : isActive(serve.status) && serve.phase ? (
          <p className="serve__phase">{serve.phase}</p>
        ) : null}

        {serve.status === 'serving' ? (
          <div className="serve__endpoint">
            <div className="serve__address">
              <span className="serve__address-k">Send requests to</span>
              <CommandLine text={address} what="the address" prompt={false} />
            </div>
            {!stopping ? <ServeBenchmark serve={serve} /> : null}
          </div>
        ) : null}

        {nodes.length ? (
          <ul className="serve__nodes" aria-label={`Nodes serving ${serve.name}`}>
            {nodes.map((n) => (
              <li key={n.node_id} className="serve__node">
                <span className="serve__node-id">{n.node_id}</span>
                <span className="serve__node-rank">{rankLabel(n.rank)} (rank {n.rank})</span>
                <StatusPill status={STATUS_LOOK[n.status].status} label={STATUS_LOOK[n.status].label} variant="inline" size="sm" />
                <span className="serve__node-phase">{isActive(n.status) ? n.phase : ''}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <Log lines={logLines} name={serve.name} />
      </div>

      <ConfirmDialog
        open={confirming && canStop}
        title={`Stop ${serve.name}?`}
        consequences={[
          `Stops and removes the recipe's containers on ${andList(nodeIds)}.`,
          ...(serve.status === 'serving' ? [`Requests to ${address} fail until it is served again.`] : []),
          'Downloaded images and weights stay on disk, so the next start is faster.',
        ]}
        confirmLabel="Stop serving"
        destructive
        onCancel={() => { setConfirming(false); }}
        onConfirm={stop}
      />
    </Panel>
  );
}

/** Keep the live model subscription off the serve's log, stop dialog and inactive recipe rows. */
function ServeBenchmark({ serve }: { serve: Serve }) {
  const stale = useNodeStale(serve.head);
  const server = useLatest(
    serve.head,
    (sample) => modelServerAtPort(sample, serve.port),
    (a, b) => a === b || (!!a && !!b && a.connect_host === b.connect_host && a.state === b.state
      && a.models.length === b.models.length && a.models.every((m, i) => {
        const other = b.models[i];
        return m.name === other?.name && m.id_shortened === other.id_shortened;
      })),
  );
  if (stale || server === null) return <span className="t-footnote">Waiting for fresh model server readings.</span>;
  return <ModelBenchmarkLink node={serve.head} port={serve.port} server={server} serveId={serve.id} />;
}

const NEAR_BOTTOM_PX = 24;

function Log({ lines, name }: { lines: readonly string[]; name: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(false);
  const pinnedRef = useRef(true);
  const text = useMemo(() => lines.join('\n'), [lines]);
  const prevTextRef = useRef<string | null>(null);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    const el = ref.current;
    const justOpened = open && !prevOpenRef.current;
    const contentChanged = text !== prevTextRef.current;
    prevOpenRef.current = open;
    prevTextRef.current = text;
    if (!el || !open) return;
    if (justOpened) {
      pinnedRef.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (contentChanged && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, text]);

  if (!lines.length) return null;
  return (
    <details className="serve-log" open={open} onToggle={(e) => { setOpen(e.currentTarget.open); }}>
      <summary>
        <ScrollText aria-hidden="true" />
        {open ? 'Hide log' : 'Show log'} <span className="serve-log__count">last {lines.length} {lines.length === 1 ? 'line' : 'lines'}</span>
      </summary>
      {/* Not a live region: a screen reader must not read every new log line. Focusable so the keyboard can scroll it. */}
      <pre
        ref={ref}
        className="serve-log__pre"
        aria-live="off"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label={`Log of ${name}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
        }}
      >
        {text}
      </pre>
    </details>
  );
}
