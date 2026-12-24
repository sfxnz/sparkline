import { Link } from 'wouter';
import { Badge } from '../../../design/components/Badge';
import { Button } from '../../../design/components/Button';
import { VALIDATION_MIN } from '../llmWorkload';
import { capacityEvidence, smallSample, type CapacityPlan } from './capacity';
import { CapacityFields } from './CapacityFields';
import type { useCapacityEditor } from './capacityTargets';
import { formatTokS, type LevelStats } from './model';

interface Props {
  validationHref: string;
  plan: CapacityPlan;
  rows: readonly LevelStats[];
  editor: ReturnType<typeof useCapacityEditor>;
}

function Evidence({ rows }: Pick<Props, 'rows'>) {
  const sources = new Set(rows.filter((r) => r.ok).map((r) => r.completion_tokens_source));
  return (
    <>
      {sources.has('estimate') ? ' Some token rates are estimates from streamed chunks.' : null}
      {sources.has(null) ? ' Token counts may be estimates because the agent did not report their source.' : null}
    </>
  );
}

export function CapacityPlanner({ validationHref, plan, rows, editor }: Props) {
  const { highest, checks, issue } = plan;
  if (issue && editor.targets) return <p className="strm-note">{issue}</p>;
  const unknown = rows.filter((row) => checks.get(row.level)?.state === 'unknown').length;
  const title = issue ?? (highest
    ? `Highest match · ${highest.level} ${highest.level === 1 ? 'stream' : 'streams'}`
    : unknown === rows.length ? 'Insufficient data to check capacity' : 'No recorded match for these targets');
  const limited = highest ? smallSample(highest) : rows.some((row) => row.ok && smallSample(row));
  return (
    <section className="strm-capacity" aria-label="Capacity planner">
      <div className="strm-capacity__summary">
        <div aria-live="polite" aria-atomic="true">
          <div className="strm-capacity__title">
            <h3 className="num">{title}</h3>
            {highest ? capacityEvidence(highest).map((label) => (
              <Badge key={label} tone={label === 'Simulated' ? 'neutral' : 'warn'} size="sm">{label}</Badge>
            )) : null}
          </div>
          {highest ? (
            <p className="strm-note num">
              {highest.out_tok_s !== null ? `${formatTokS(highest.out_tok_s)} tok/s total · ` : null}
              {highest.ttft_p95_ms} ms p95 first token · {highest.decode_tok_s_p10} tok/s p10 decode
              <br />
              {highest.ok} of {highest.requests} requests succeeded
              {highest.decode_samples === null ? ' · decode sample count unavailable' : ` · ${highest.decode_samples} decode ${highest.decode_samples === 1 ? 'sample' : 'samples'}`}
            </p>
          ) : null}
          {unknown ? <p className="strm-note">{unknown === 1 ? 'One level lacks' : `${unknown} levels lack`} enough data to check every target.</p> : null}
        </div>
        <div className="strm-capacity__actions">
          <Button variant="ghost" size="sm" onClick={editor.reset}>Reset targets</Button>
          <Link href={validationHref} className="btn btn--secondary btn--sm">Review validation run</Link>
        </div>
      </div>
      <CapacityFields editor={editor} />
      <p className="strm-note">
        A match meets all three targets for this workload. Targets apply in this browser only.
        {!issue && limited ? ` Fewer than ${VALIDATION_MIN} samples can make percentiles unstable.` : null}
        {!highest && rows.some((row) => row.completion_tokens_source === 'simulated') ? ' Simulated results.' : null}
        <Evidence rows={rows} />
      </p>
    </section>
  );
}
