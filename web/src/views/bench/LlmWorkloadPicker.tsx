import { useId } from 'react';
import { Select } from '../../design/components/Select';
import {
  QUICK_REQUESTS, VALIDATION_MIN, VALIDATION_REQUESTS, WORKLOADS, requestPlan, runModeFor, workloadFields, workloadFor,
} from './llmWorkload';
import type { FormValues, ParamValues } from './model/params';
import './llmWorkload.css';

interface Props {
  form: FormValues;
  values: ParamValues | null;
  nodeCount: number;
  onChange: (patch: FormValues) => void;
}

export function LlmWorkloadPicker({ form, values, nodeCount, onChange }: Props) {
  const id = useId();
  const workload = workloadFor(form);
  const mode = runModeFor(form.requests) ? String(form.requests) : '';
  return (
    <section className="bench-llm" aria-label="Inference workload">
      <div className="bench-llm__fields">
        <div className="bench-field">
          <label className="bench-field__label" htmlFor={id}>Workload preset</label>
          <Select
            id={id}
            value={workload?.id ?? ''}
            aria-describedby={`${id}-hint`}
            onChange={(e) => {
              const w = WORKLOADS.find((item) => item.id === e.target.value);
              if (w) onChange(workloadFields(w));
            }}
          >
            <option value="" disabled>Custom</option>
            {WORKLOADS.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </Select>
        </div>
        <div className="bench-field">
          <label className="bench-field__label" htmlFor={`${id}-mode`}>Run mode</label>
          <Select
            id={`${id}-mode`}
            value={mode}
            aria-describedby={`${id}-hint`}
            onChange={(e) => { onChange({ requests: e.target.value }); }}
          >
            <option value="" disabled>Custom</option>
            {[QUICK_REQUESTS, VALIDATION_REQUESTS].map((requests) => (
              <option key={requests} value={requests}>{runModeFor(requests)} · {requests}</option>
            ))}
          </Select>
        </div>
      </div>
      <p className="bench-field__help" id={`${id}-hint`}>
        Presets set synthetic prompt length, output limit and concurrency sweep. Run mode sets requests per level. Edit any parameter below.
      </p>
      <div aria-live="polite" aria-atomic="true">
        {values ? <LlmRequestPlan values={values} nodeCount={nodeCount} /> : <p className="bench-field__help">Complete the parameters to see the request plan.</p>}
      </div>
    </section>
  );
}

const count = (n: number) => n.toLocaleString('en-US');

export function LlmRequestPlan({ values, nodeCount }: { values: ParamValues; nodeCount: number }) {
  const plan = requestPlan(values);
  if (!plan) return null;
  if (!nodeCount) return <p className="bench-field__help">Choose a node to see the request plan.</p>;
  const { levels, total, maxOutput, prompt, output, extraWave, limited } = plan;
  return (
    <div className="bench-llm__plan num">
      <strong>{count(total * nodeCount)} {total * nodeCount === 1 ? 'request' : 'requests'} · {levels.join(', ')} {levels.at(-1) === 1 ? 'stream' : 'streams'}{nodeCount > 1 ? ' per node' : ''}</strong>
      {nodeCount > 1 ? <p>Each of {nodeCount} nodes sends {count(total)} requests. Loopback addresses reach each node’s local server. A shared endpoint receives the combined load.</p> : null}
      <p>About {count(prompt)} input and up to {count(output)} output tokens per request. Up to {count(maxOutput * nodeCount)} output tokens in total.</p>
      {extraWave ? <p>Each level sends at least one request per stream, even when that exceeds the request setting.</p> : null}
      {prompt >= 16384 ? <p>Check that the model’s context window fits both prompt and output, including chat formatting.</p> : null}
      {output === 1 ? <p>Decode speed requires at least two output tokens.</p> : null}
      <p>{limited
        ? `Small samples make p95 latency sensitive to individual requests. Use at least ${VALIDATION_MIN} requests per level for validation.`
        : 'Repeat the run under similar load to check whether the results hold.'}</p>
    </div>
  );
}
