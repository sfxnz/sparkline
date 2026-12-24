import { useEffect, useRef, useState } from 'react';
import { useSearch } from 'wouter';
import { Button } from '../../design/components/Button';
import { Select } from '../../design/components/Select';
import { bringIntoView } from '../../design/useHashTarget';
import { reading, serverTitle } from '../../lib/llm';
import { currentModelServers } from '../../lib/metrics';
import type { AlertRule } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { liveStore } from '../../store/live';
import { useCapacityTargets } from '../bench/streams/capacityTargets';
import { useAcross } from '../shared/live';
import { INFERENCE_RULES, inferenceLink, matchingRule, newInferenceRule, type Scope } from './inferenceRules';

interface Props {
  rules: AlertRule[];
  saved: readonly AlertRule[];
  saving: boolean;
  onAdd: (rule: AlertRule) => void;
  onEdit: (id: string) => void;
}

const scopeId = ({ node, port }: Scope) => JSON.stringify([node, port]);
const ALL: Scope = { node: null, port: null };

interface Option extends Scope {
  label: string;
  note?: string;
}

// A poll can remove the server before the next animation frame refreshes the picker.
function scopeAvailable({ node, port }: Scope): boolean {
  if (node === null) return port === null;
  return useCluster.getState().order.includes(node) &&
    (port === null || currentModelServers(liveStore.latest(node)).some((server) => server.port === port));
}

/** Ignore new telemetry unless a server, its models or the available metrics change. */
function useServerOptions(): Option[] {
  const order = useCluster((s) => s.order);
  return useAcross(order, () => {
    const options: Option[] = [{ ...ALL, label: 'All nodes · any port' }];
    for (const node of order) {
      options.push({ node, port: null, label: `${node} · any port` });
      for (const server of currentModelServers(liveStore.latest(node))) {
        const missing = INFERENCE_RULES.filter(({ field }) => reading(server, field).kind === 'unreported');
        options.push({
          node, port: server.port,
          label: `${node} · port ${server.port}${server.models.length ? ` · ${serverTitle(server)}` : ''}`,
          note: server.state === 'loading' || server.state === 'down' ? 'This server has no readings yet.'
            : missing.length ? `This server doesn’t report ${missing.map((r) => r.label.toLowerCase()).join(' or ')}.` : undefined,
        });
      }
    }
    return options;
  }, (a, b) => a.length === b.length && a.every((o, i) => o.label === b[i]?.label && o.note === b[i].note));
}

export function InferenceRulePicker(props: Props) {
  const link = inferenceLink(useSearch());
  // Updating a Timeline filter must not discard the scope the user chose in the form.
  return <RulePicker key={JSON.stringify(link)} {...props} link={link} />;
}

function RulePicker({ link, rules, saved, saving, onAdd, onEdit }: Props & { link: ReturnType<typeof inferenceLink> }) {
  const options = useServerOptions();
  const [scope, setScope] = useState<Scope | null>(link ? link.scope : ALL);
  const [targets] = useCapacityTargets();
  const firstTokenMs = link?.firstTokenMs ?? targets.firstTokenMs;
  const group = useRef<HTMLDivElement>(null);
  const linked = Boolean(link);
  useEffect(() => {
    if (!linked || !group.current) return;
    group.current.querySelector('select')?.focus({ preventScroll: true });
    return bringIntoView(group.current, 'start');
  }, [linked]);

  const selected = scope && options.find((o) => scopeId(o) === scopeId(scope));
  const unavailable = !scope ? 'Invalid model server link'
    : `${scope.node ?? ''} · ${scope.port === null ? 'any port' : `port ${scope.port}`} · unavailable`;
  return (
    <div className="inference-rules" ref={group} role="group" aria-label="Model server alerts">
      <div className="inference-rules__tools">
        <label htmlFor="inference-server">Model server</label>
        <Select
          id="inference-server"
          size="sm"
          value={scope ? scopeId(scope) : ''}
          onChange={(e) => { setScope(options.find((o) => scopeId(o) === e.target.value) ?? null); }}
        >
          {!selected ? <option disabled value={scope ? scopeId(scope) : ''}>{unavailable}</option> : null}
          {options.map((o) => <option key={scopeId(o)} value={scopeId(o)}>{o.label}</option>)}
        </Select>
      </div>
      <div className="inference-rules__tools">
        {INFERENCE_RULES.map((spec) => {
          const existing = scope && matchingRule(rules, spec, scope);
          return (
            <Button
              key={spec.field}
              size="sm"
              disabled={saving || (!selected && !existing)}
              onClick={() => {
                if (existing) onEdit(existing.id);
                else if (selected && scopeAvailable(selected)) onAdd(newInferenceRule(spec, selected, firstTokenMs, [...saved, ...rules]));
              }}
            >
              {existing ? 'Edit' : 'Add'} {spec.label.toLowerCase()}
            </Button>
          );
        })}
      </div>
      <p className="t-footnote">
        {selected
          ? `Start with p95 above ${firstTokenMs} ms for 15 s, a queue lasting 30 s, or any reported failures. Review and save below.`
          : 'Choose a server in the list or wait for this endpoint to report.'}
      </p>
      {selected ? (
        <p className="t-footnote">
          {selected.note ? <strong>{selected.note} </strong> : null}
          Rules follow the port across model changes and only evaluate reported readings.
        </p>
      ) : null}
    </div>
  );
}
