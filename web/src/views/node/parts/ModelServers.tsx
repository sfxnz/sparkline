import { Bell } from 'lucide-react';
import { Link } from 'wouter';
import { Panel } from '../../../design/components/Panel';
import { Skeleton } from '../../../design/components/Skeleton';
import { Stat } from '../../../design/components/Stat';
import { StatusPill } from '../../../design/components/StatusPill';
import { Unsupported } from '../../../design/components/Unsupported';
import { useHashTarget } from '../../../design/useHashTarget';
import { useNow } from '../../../design/useNow';
import { notReported } from '../../../lib/capabilities';
import { formatDuration } from '../../../lib/format';
import { DEFAULT_PORTS, FIELD_SPECS, LLM_FIELDS, reading, SERVER_PILL, serverTitle, STATE_LABEL, type LlmField } from '../../../lib/llm';
import { currentModelServers } from '../../../lib/metrics';
import type { ModelServerSample, Sample } from '../../../lib/types';
import { serverNow, useCluster } from '../../../store/cluster';
import { useLatest } from '../../../store/live';
import { inferenceAlertsHref } from '../../alerts/inferenceRules';
import { ModelBenchmarkLink } from '../../shared/ModelBenchmarkLink';
import { useFreshness } from './hooks';

const selectServers = (s: Sample | null) => {
  if (!s || (!s.llm && !('llm' in s.errors))) return null;
  const servers = currentModelServers(s);
  return { servers, pending: 'llm' in s.errors || servers.length !== (s.llm?.length ?? 0) };
};

const MEM_FROM: Record<string, string> = { server: 'Reported by the server', process: 'GPU memory of its process' };
const tokens = new Intl.NumberFormat('en-GB');

export function ModelServersPanel({ nodeId }: { nodeId: string }) {
  const data = useLatest(nodeId, selectServers, (a, b) => a?.servers === b?.servers && a?.pending === b?.pending);
  const info = useCluster((s) => s.nodes[nodeId]?.info);
  const { stale, hasData, waiting } = useFreshness(nodeId);
  const declared = notReported(info, 'llm');
  useHashTarget('model-servers');
  if (!waiting && !hasData) return null;
  return (
    <Panel id="model-servers" title="Model servers" subtitle="Found on this node’s listening ports, read every 2 s" busy={waiting || undefined}>
      {waiting ? (
        <Skeleton height={56} radius={8} />
      ) : data && (data.servers.length > 0 || data.pending) ? (
        <div className={`nllm${stale ? ' nllm--stale' : ''}`}>
          {data.servers.map((s) => <ModelServerCard key={s.port} nodeId={nodeId} server={s} stale={stale} />)}
          {data.pending ? <p className="nmuted">Waiting for fresh model server readings.</p> : null}
        </div>
      ) : declared ? (
        <Unsupported gap={declared} block />
      ) : data ? (
        <p className="nmuted">
          No model server found on this node. Sparkline asks ports {DEFAULT_PORTS.join(', ')}, any port a process names with <code>--port</code>, and ports Docker publishes. List another under <code>[[model_servers]]</code> in <code>agent.toml</code>.
        </p>
      ) : (
        <p className="nmuted">Update the agent on {nodeId} to see model servers.</p>
      )}
    </Panel>
  );
}

function ModelServerCard({ nodeId, server, stale }: { nodeId: string; server: ModelServerSample; stale: boolean }) {
  const title = serverTitle(server);
  const running = server.state !== 'down';

  return (
    <section className="nllm__server" aria-label={`Model server on port ${String(server.port)}`}>
      <header className="nllm__head">
        <h3 className="nllm__title" title={title}>{title}</h3>
        <StatusPill status={SERVER_PILL[server.state]} label={STATE_LABEL[server.state]} size="sm" />
        {running ? (
          <div className="nllm__actions">
            <ModelBenchmarkLink node={nodeId} port={server.port} server={server} stale={stale} />
            <Link href={inferenceAlertsHref(nodeId, server.port)} className="btn btn--ghost btn--sm">
              <span className="btn__icon" aria-hidden="true"><Bell /></span>
              <span>Set alerts</span>
            </Link>
          </div>
        ) : null}
      </header>
      <p className="nfoot"><Facts server={server} /></p>
      {server.models.length > 1 || server.models[0]?.context_len ? (
        <ul className="nllm__models nfoot" aria-label="Loaded models">
          {server.models.map((m, i) => (
            <li key={`${i}:${m.name}`}>{server.models.length > 1 ? `${m.name} · ` : ''}{m.context_len ? `${tokens.format(m.context_len)} token context` : 'context length not reported'}</li>
          ))}
        </ul>
      ) : null}
      {server.problem ? <p className="nllm__problem">{server.problem}</p> : null}
      <div className="nstats nllm__stats">
        {LLM_FIELDS.map((f) => <FieldStat key={f} server={server} field={f} />)}
      </div>
    </section>
  );
}

function Facts({ server }: { server: ModelServerSample }) {
  const running = server.state !== 'down' && Boolean(server.started_ts);
  useNow(1000, running);
  const up = running && server.started_ts ? `up ${formatDuration(serverNow() - server.started_ts)}` : null;
  const facts = [
    [server.software, server.version].filter(Boolean).join(' ') || 'Unidentified server',
    `port ${String(server.port)}`,
    server.container ? `container ${server.container}` : null,
    server.pid ? `pid ${String(server.pid)}` : null,
    up,
  ];
  return <>{facts.filter(Boolean).join(' · ')}</>;
}

function FieldStat({ server, field }: { server: ModelServerSample; field: LlmField }) {
  const spec = FIELD_SPECS[field];
  const r = reading(server, field);
  if (r.kind === 'unreported') return <Stat label={spec.label} value={null} format={spec.format} unsupported={r.gap} />;
  const footer = r.kind === 'empty' ? r.why : field === 'mem_bytes' ? MEM_FROM[server.mem_source ?? ''] : undefined;
  return <Stat label={spec.label} value={r.kind === 'value' ? r.value : null} format={spec.format} footer={footer} />;
}
