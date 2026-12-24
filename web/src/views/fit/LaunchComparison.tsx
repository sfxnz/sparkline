import { formatBytes } from '../../lib/format';
import type { CodingPlan, LaunchEstimate } from '../../lib/types';
import { EXL3_RECIPE } from './deepseekSource';
import { tokenLabel } from './goals';

const GiB = 2 ** 30;

interface Props {
  plan: CodingPlan;
  options: LaunchEstimate[];
  selected: LaunchEstimate;
}

export function LaunchComparison({ plan, options, selected }: Props) {
  return (
    <section className="coding-launch" aria-labelledby="launch-comparison">
      <h3 id="launch-comparison">Compare cache configurations</h3>
      <p>Projected for idle text generation. Required free memory includes a 4 GiB OS reserve on each Spark. Shortfalls reflect the tighter Spark. Long prompts and background work can raise peak memory use.</p>
      <table>
        <thead>
          <tr>
            <th scope="col">KV · Prefill</th>
            <th scope="col">Free per Spark</th>
            <th scope="col">Agents × context</th>
            <th scope="col">Pair memory</th>
          </tr>
        </thead>
        <tbody>
          {options.map((p) => (
            <tr key={p.configuration} className={plan.recommended && selected === p ? 'is-selected' : ''}>
              <th scope="row">{formatBytes(p.cache_bytes)} · {p.prefill_tokens.toLocaleString('en')}</th>
              <td>{p.rank_bytes / GiB + 4} GiB</td>
              <td>{p.agents && p.context_tokens ? String(p.agents) + ' × ' + tokenLabel(p.context_tokens) : 'Below minimum'}</td>
              <td>{p.short_bytes === null ? 'No pair' : p.fits_memory ? 'Fits' : formatBytes(p.short_bytes) + ' short'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <details className="coding-details">
        <summary>Reference settings for {formatBytes(selected.cache_bytes)} · {selected.prefill_tokens.toLocaleString('en')} prefill</summary>
        <p>Compare these settings with your <a href={'https://github.com/' + EXL3_RECIPE} target="_blank" rel="noreferrer">two-Spark recipe</a>. These projections use {selected.scheduler_slots} slots, five DSpark draft tokens, text only and small graph sets. Higher concurrency can run in eager mode.</p>
        <code>MAX_MODEL_LEN=500000 MAX_NUM_SEQS={selected.scheduler_slots} KV_CACHE_MEMORY={selected.cache_bytes} MAX_NUM_BATCHED_TOKENS={selected.prefill_tokens} DSV41_KV_PACKED_GROUPS=1 DSV41_PREFILL_EMPTY_CACHE_TOKENS=0 WARMUP=0</code>
        <p>Expect {tokenLabel(selected.equivalent_at_limit)} equivalent cache tokens at 500,000. The per-stream cost changes with context and prefill. Test the exact settings on your running endpoint before relying on them.</p>
      </details>
    </section>
  );
}
