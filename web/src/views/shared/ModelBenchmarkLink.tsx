import { Gauge, Scale } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'wouter';
import { paths } from '../../app/routes';
import { Select } from '../../design/components/Select';
import { MODEL_RE, modelServerEndpoint } from '../../lib/modelEndpoint';
import type { ModelServerSample } from '../../lib/types';

interface Props {
  node: string;
  port: number;
  server?: ModelServerSample;
  serveId?: string;
  stale?: boolean;
}

/** Both routes start a sweep from the agent that reached this port. A recipe's repository, weights and
 * display name need not be its OpenAI model id. Only prefill ids from the server's own model list. */
export function ModelBenchmarkLink({ node, port, server, serveId, stale = false }: Props) {
  const [choice, setChoice] = useState('');
  // Older agents strip local paths and clip IDs without marking the display label.
  // Only single-model servers can safely use automatic lookup for a missing ID.
  const models = server?.models ?? [];
  const usable = models.filter((m) => m.id_shortened === false && MODEL_RE.test(m.name));
  const names = [...new Set(usable.map((m) => m.name))];
  const choose = models.length > 1 && (names.length !== 1 || usable.length !== models.length);
  const model = choose ? (names.includes(choice) ? choice : '') : names[0] ?? '';
  const query = new URLSearchParams({ configure: 'llm-inference', node, port: String(port) });
  if (model) query.set('model', model);
  if (serveId) query.set('serve', serveId);
  const address = server?.connect_host;
  const supported = !!modelServerEndpoint({ port, connect_host: address });
  if (address && address !== '127.0.0.1') query.set('host', address);
  const coding = new URLSearchParams(query);
  coding.delete('configure');
  const ready = !stale && (!server || server.state === 'ready');
  const picked = !choose || !!model;
  return (
    <>
      {choose && names.length > 0 ? (
        <Select size="sm" aria-label={`Model to ${ready && supported ? 'benchmark' : 'check'} on ${node} port ${port}`} value={model} onChange={(e) => { setChoice(e.target.value); }}>
          <option value="" disabled>Choose a model…</option>
          {names.map((name) => <option key={name} value={name}>{name}</option>)}
        </Select>
      ) : null}
      {ready && supported && usable.length < models.length ? (
        <span className="t-footnote t-secondary">{!choose
          ? 'The agent will read the full model ID from the server.'
          : names.length
            ? 'Some IDs cannot be prefilled. Enter the full ID in Benchmarks to test another model.'
            : 'This server lists multiple models without usable IDs. Enter the full model ID in Benchmarks.'}</span>
      ) : null}
      {ready && !supported ? <span className="t-footnote t-secondary">No supported benchmark address for this port.</span> : null}
      {ready && supported && picked ? (
        <Link href={`${paths.benchmarks}?${query.toString()}`} className="btn btn--secondary btn--sm">
          <span className="btn__icon" aria-hidden="true"><Gauge /></span>
          <span>{model ? 'Benchmark this model' : 'Benchmark this server'}</span>
        </Link>
      ) : null}
      {ready && supported && picked && (model || serveId) ? (
        <Link href={`${paths.benchmarks}/coding?${coding.toString()}`} className="btn btn--secondary btn--sm">Test coding agents</Link>
      ) : null}
      {!serveId && model ? (
        <Link href={`${paths.fit}?repo=${encodeURIComponent(model)}&node=${encodeURIComponent(node)}`} className="btn btn--ghost btn--sm">
          <span className="btn__icon" aria-hidden="true"><Scale /></span>
          <span>Check fit</span>
        </Link>
      ) : null}
    </>
  );
}
