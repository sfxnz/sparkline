import { Panel } from '../../design/components/Panel';
import type { BenchRun } from '../../lib/types';
import { formatValue, num } from './model';

/** Read the agent's bounded, single-recipe measurement. Saved chart traces carry readings through
 * gaps and a loopback inference endpoint can serve a two-node model, so neither can establish scope. */
export function InferenceEfficiency({ run }: { run: BenchRun }) {
  if (run.bench_id !== 'llm-inference' || run.status !== 'succeeded' || run.nodes.length !== 1) return null;
  const result = run.results.find((r) => r.metric === 'output_tok_per_joule' && r.node_id === run.nodes[0]);
  if (!result || result.unit !== 'tok/J' || !Number.isFinite(result.value) || result.value <= 0) return null;
  const data = result.extras;
  if (data.method !== 'gpu_power_trapezoid_v1' || data.power_scope !== 'gpu_rail' ||
    data.completion_tokens_source !== 'usage' || data.simulated || data.modelled_on || data.unsupported) return null;
  const energy = num(data.energy_j);
  const tokens = num(data.completion_tokens);
  const duration = num(data.duration_s);
  const samples = num(data.samples);
  if (energy === null || energy <= 0 || duration === null || duration <= 0 ||
    tokens === null || !Number.isSafeInteger(tokens) || tokens <= 0 ||
    samples === null || !Number.isSafeInteger(samples) || samples < 3) return null;

  return (
    <Panel
      title="GPU rail efficiency"
      subtitle={`Single-node GB10 recipe · ${run.nodes[0]} · ${samples.toLocaleString('en-US')} power samples over ${formatValue(duration)} s`}
    >
      <div className="bench-progress">
        <dl className="bench-progress__times">
          <div>
            <dt>Estimated output per joule</dt>
            <dd className="num">{formatValue(result.value)} tok/J</dd>
          </div>
          <div>
            <dt>Output tokens</dt>
            <dd className="num">{tokens.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt>Estimated GPU energy</dt>
            <dd className="num">{formatValue(energy)} J</dd>
          </div>
        </dl>
        <p className="bench-progress__note">
          The server counted output tokens across all requests. GPU rail energy includes model lookup, prefill,
          decoding and any other GPU activity during the benchmark. It excludes the rest of the system.
        </p>
      </div>
    </Panel>
  );
}
