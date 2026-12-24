import { Button } from '../../design/components/Button';
import type { CapacityTargets } from '../../lib/prefs';
import type { BenchCompare, BenchRun } from '../../lib/types';
import { inferenceClients, llmLevels } from './model';
import { assessCapacity, capacityEvidence } from './streams/capacity';
import { CapacityFields } from './streams/CapacityFields';
import type { useCapacityEditor } from './streams/capacityTargets';
import { recordedContexts } from './streams/context';
import { parseLevels } from './streams/model';

export function ComparisonTargets({ editor }: { editor: ReturnType<typeof useCapacityEditor> }) {
  const { targets } = editor;
  return (
    <details className="bench-cmp__targets">
      <summary>
        Capacity targets{' '}
        <span className="num">{targets
          ? `First token p95 ≤ ${targets.firstTokenMs} ms · Decode p10 ≥ ${targets.decodeRate} tok/s · Failures ≤ ${targets.failurePct}%`
          : 'Correct the highlighted values'}</span>
      </summary>
      <CapacityFields editor={editor} />
      <div className="bench-cmp__preferences">
        <p>Changing targets checks every sweep again and saves your preferences in this browser.</p>
        <Button size="sm" variant="ghost" onClick={editor.reset}>Reset targets</Button>
      </div>
    </details>
  );
}

interface Props {
  data: BenchCompare;
  targets: CapacityTargets | null;
}

export function ComparisonContext({ data }: Pick<Props, 'data'>) {
  const columns = data.runs.map((run) => ({ run, clients: recordedContexts(run, data.inference_levels?.[run.id]) }));
  if (!columns.some(({ clients }) => clients.length)) return null;
  return (
    <tr className="bench-cmp__context">
      <th className="bench-cmp__metric" scope="row">Context per request</th>
      {columns.map(({ run, clients }) => (
        <td key={run.id} className="bench-cmp__cell num">
          {clients.length ? clients.map(({ node, lines }) => (
            <div key={node} className="bench-cmp__match">
              {clients.length > 1 ? <strong>{node}</strong> : null}
              {lines ? lines.map((line) => <span key={line}>{line}</span>) : 'Unknown'}
            </div>
          )) : 'Unknown'}
        </td>
      ))}
    </tr>
  );
}

function Match({ run, levels, targets, mixedModels }: Pick<Props, 'targets'> & { run: BenchRun; levels: unknown[] | undefined; mixedModels: boolean }) {
  const { concurrency, requests, sweep } = run.params;
  if (sweep !== true || concurrency === 1) return 'Single level';
  if (run.status !== 'succeeded') return 'Sweep incomplete';
  if (!targets) return 'Check targets';
  if (typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || concurrency < 2 ||
      typeof requests !== 'number' || !Array.isArray(levels)) return 'Insufficient data';

  const rows = parseLevels(levels);
  if (rows.length !== levels.length) return 'Insufficient data';
  const plan = assessCapacity(rows, llmLevels(concurrency, true), requests, run.status, targets, mixedModels);
  const unknown = [...plan.checks.values()].some((check) => check.state === 'unknown');
  const best = plan.highest;
  if (mixedModels) return 'Mixed response models';
  if (!best) return plan.issue || unknown ? 'Insufficient data' : 'No match';
  const notes = capacityEvidence(best);
  if (unknown) notes.push('Some levels lack data');
  return (
    <>
      <strong className="bench-cmp__value">{best.level} {best.level === 1 ? 'stream' : 'streams'}</strong>
      <span>{best.ttft_p95_ms} ms p95 · {best.decode_tok_s_p10} tok/s p10</span>
      <span>{best.ok} of {best.requests} requests succeeded</span>
      {notes.length ? <span>{notes.join(' · ')}</span> : null}
    </>
  );
}

/** Capacity is the highest tested match for the viewer's targets, never a stored baseline metric. */
export function ComparisonCapacity({ data, targets }: Props) {
  return (
    <tr className="bench-cmp__capacity" aria-live="polite">
      <th className="bench-cmp__metric" scope="row">Highest match</th>
      {data.runs.map((run) => (
        <td key={run.id} className="bench-cmp__cell num">
          {inferenceClients(run).map(({ node, inconsistent }) => (
            <div className="bench-cmp__match" key={node}>
              {run.nodes.length > 1 ? <strong>{node}</strong> : null}
              <Match run={run} levels={data.inference_levels?.[run.id]?.[node]} targets={targets} mixedModels={inconsistent === true} />
            </div>
          ))}
        </td>
      ))}
    </tr>
  );
}
