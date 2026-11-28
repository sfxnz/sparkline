// One serve: what it is doing on each node, live from the stream's store, the address to send requests to once it
// answers, its log tail, and Stop.
import { Check, Copy, ScrollText, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../design/components/Button';
import { ConfirmDialog } from '../../design/components/Dialog';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { StatusPill } from '../../design/components/StatusPill';
import { useCopy } from '../../design/useCopy';
import { useNow } from '../../design/useNow';
import { problemOf, recipesApi } from '../../lib/api';
import { formatAgo } from '../../lib/format';
import type { Problem, Serve } from '../../lib/types';
import { serverNow, useCluster } from '../../store/cluster';
import { useServes } from '../../store/serve';
import { ProblemBanner } from '../alerts/parts/Banner';
import { isActive, rankLabel, serveAddress, serveDomId, serveLog, shortSha, STATUS_LOOK } from './model';

export function ServePanel({ serve }: { serve: Serve }) {
  useNow(30_000); // "Stopped 4 min ago"
  const [confirming, setConfirming] = useState(false);
  const [stopSent, setStopSent] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const { copied, copy } = useCopy();

  const look = STATUS_LOOK[serve.status];
  const nodes = Object.values(serve.nodes).sort((a, b) => a.rank - b.rank);
  const nodeIds = nodes.length ? nodes.map((n) => n.node_id) : [serve.head];
  const canStop = serve.status === 'starting' || serve.status === 'serving';
  const stopping = serve.status === 'stopping' || (stopSent && canStop);
  const headUrl = useCluster((c) => c.nodes[serve.head]?.url);
  const address = serveAddress(serve, headUrl);
  const error = serve.error ?? nodes.find((n) => n.error)?.error;
  const ended = !isActive(serve.status) && serve.finished_ts ? ` ${formatAgo(serve.finished_ts, serverNow())}` : '';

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
          <StatusPill status={look.status} label={`${look.label}${ended}`} />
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
          <div className="serve__address">
            <span className="serve__address-k">Send requests to</span>
            <code>{address}</code>
            <Button size="sm" variant="ghost" icon={copied?.ok ? <Check /> : <Copy />} onClick={() => { copy('address', address); }} aria-label={copied?.ok ? undefined : 'Copy the address'}>
              {copied?.ok ? 'Copied' : 'Copy'}
            </Button>
            <span className="visually-hidden" role="status">{copied ? (copied.ok ? 'Copied the address' : 'The browser blocked the clipboard') : ''}</span>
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

        <Log lines={serveLog(serve)} name={serve.name} />
      </div>

      <ConfirmDialog
        open={confirming && canStop}
        title={`Stop ${serve.name}?`}
        consequences={[
          `Stops and removes the recipe's containers on ${nodeIds.join(' and ')}.`,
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

function Log({ lines, name }: { lines: readonly string[]; name: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el && open) el.scrollTop = el.scrollHeight; // follow the tail
  }, [open, lines]);
  if (!lines.length) return null;
  return (
    <details className="serve-log" open={open} onToggle={(e) => { setOpen(e.currentTarget.open); }}>
      <summary>
        <ScrollText aria-hidden="true" />
        {open ? 'Hide log' : 'Show log'} <span className="serve-log__count">last {lines.length} {lines.length === 1 ? 'line' : 'lines'}</span>
      </summary>
      {/* Not a live region: a screen reader must not read every new log line. Focusable so the keyboard can scroll it. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <pre ref={ref} className="serve-log__pre" aria-live="off" tabIndex={0} role="region" aria-label={`Log of ${name}`}>
        {lines.join('\n')}
      </pre>
    </details>
  );
}
