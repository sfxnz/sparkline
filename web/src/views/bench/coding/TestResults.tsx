import { useState } from 'react';
import { Link } from 'wouter';
import { Badge } from '../../../design/components/Badge';
import { ProblemBanner } from '../../../design/components/Banner';
import { Button } from '../../../design/components/Button';
import { Panel } from '../../../design/components/Panel';
import { agentLabel, tokenLabel } from '../../fit/goals';
import { runPath } from '../hooks';
import type { CodingSequenceState } from './useCodingSequence';
import { report, type CodingReading, type TestPlan } from './workload';

interface Props {
  plan: TestPlan;
  state: CodingSequenceState;
  onStop: () => void;
  onReset: () => void;
}

const labels = {
  starting: 'Starting', running: 'Running', stopping: 'Stopping', stopped: 'Stopped',
  failed: 'Incomplete', complete: 'Complete', idle: 'Ready',
};
const seconds = (ms: number | null) => ms === null ? '—' : (ms / 1000).toLocaleString('en', { maximumFractionDigits: 2 }) + ' s';

function measuredInput({ prompt_tokens_min: min, prompt_tokens_max: max }: CodingReading['row']) {
  if (!min || !max) return 'Unknown';
  return min === max ? min.toLocaleString('en') : min.toLocaleString('en') + '–' + max.toLocaleString('en');
}

export function TestResults({ plan, state, onStop, onReset }: Props) {
  const { phase, index, runs } = state;
  const active = phase === 'starting' || phase === 'running' || phase === 'stopping';
  const done = phase === 'complete';
  const current = runs[index];
  const [latency, setLatency] = useState('120');
  const [decode, setDecode] = useState('15');
  const firstTokenMs = Number(latency) * 1000;
  const decodeRate = Number(decode);
  const valid = /^\d+(?:\.\d+)?$/.test(latency) && /^\d+(?:\.\d+)?$/.test(decode) &&
    firstTokenMs >= 1 && firstTokenMs <= 600_000 && decodeRate >= 0 && decodeRate <= 1e6;
  const { readings, best } = report(plan, runs, { firstTokenMs, decodeRate, failurePct: 0 });
  const title = done ? 'Coding test results' : 'Coding test progress';

  return (
    <>
      <Panel title={title} subtitle={plan.target.model + ' · ' + plan.target.node + ' · ' + plan.target.url}
        actions={<Badge tone={done ? 'ok' : active ? 'accent' : 'warn'}>{labels[phase]}</Badge>}>
        <div className="coding-profile">
          {active ? (
            <>
              <p role="status">Sweep {index + 1} of {plan.trials.length} · {tokenLabel(plan.trials[index]?.window ?? 0)} · {current?.phase || labels[phase]}</p>
              <progress aria-label="Coding test progress" max={plan.trials.length} value={index + (current?.progress ?? 0)} />
              <p>Leaving the page prevents later sweeps from starting. The current run stays in History.</p>
              <div><Button variant="destructive" onClick={onStop} disabled={phase === 'stopping'}>{phase === 'stopping' ? 'Stopping…' : 'Stop test'}</Button></div>
            </>
          ) : null}
          {state.problem ? <ProblemBanner problem={state.problem} /> : null}
          {plan.trials.map((trial, i) => {
            const run = runs[i];
            return (
              <div className="coding-trial" key={trial.window}>
                <strong>{tokenLabel(trial.window)} window</strong>
                <span>{trial.levels.join(' → ')} streams</span>
                <span>{run?.status ?? (active ? 'Pending' : 'Skipped')}</span>
                {run ? <Link target="_blank" rel="noopener" href={runPath(run.id)}>View run ↗</Link> : null}
              </div>
            );
          })}
          {!active ? (
            <div className="fit-presets__list">
              <Button onClick={onReset}>New test</Button>
              {runs.length >= 2 ? <Link className="btn btn--secondary btn--md" href={'/benchmarks/compare?ids=' + runs.map((r) => encodeURIComponent(r.id)).join(',')}>Compare runs</Link> : null}
            </div>
          ) : null}
        </div>
      </Panel>
      {done ? (
        <Panel className="coding-plan" title="Best tested balance" actions={<Badge tone="accent">{plan.demo ? 'Simulated' : 'One wave per level'}</Badge>}>
          <div className="coding-profile">
            <div className="coding-fields">
              <label>First token p95, max (s)<input className="input num" inputMode="decimal" value={latency} onChange={(e) => { setLatency(e.target.value); }} /></label>
              <label>Decode p10, min (tok/s)<input className="input num" inputMode="decimal" value={decode} onChange={(e) => { setDecode(e.target.value); }} /></label>
            </div>
            {!valid ? <p role="alert">Choose 0.001–600 seconds and 0–1,000,000 tokens/s.</p>
              : best ? (
                <div className="coding-plan__summary">
                  <div>
                    <h3>{agentLabel(best.row.level)} × {tokenLabel(best.window)}</h3>
                    <p>{seconds(best.row.ttft_p95_ms)} first token p95 · {best.row.decode_tok_s_p10} tok/s p10 · zero failures</p>
                  </div>
                  <p>Measured input {measuredInput(best.row)} tokens. Budget includes {tokenLabel(plan.goals.reply_tokens)} reserved for the reply.</p>
                </div>
              ) : <p role="status">No tested combination met the speed, overlap, usage and context requirements.</p>}
            {best && best.row.level > 1 && !plan.target.profile && !plan.target.cacheAtLimit ? (
              <p>Shared cache capacity is unknown. The replies overlapped during this sample. Space for every agent to finish its full reply remains unverified.</p>
            ) : null}
            {plan.target.suppliedLimits ? <p>The cache estimate uses the limits you supplied. Confirm they still match this server.</p> : null}
            <p>The result weighs both goals equally. Levels need complete token counts, known context room and zero failures. Peak overlap counts simultaneous replies between first and last text arrivals. It must reach the full agent count for multi-agent levels. A short sample cannot prove sustained cache residency.</p>
            {valid ? (
              // A narrow viewport needs a keyboard focus target to scroll the table horizontally.
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              <div className="coding-readings" role="region" aria-label="Per-window measurements" tabIndex={0}>
                <table>
                  <caption>Measured levels by per-agent window</caption>
                  <thead><tr><th>Window</th><th>Agents</th><th>Peak overlap</th><th>Input tokens</th><th>First p95</th><th>Decode p10</th><th>Result</th></tr></thead>
                  <tbody>
                    {readings.map((r) => (
                      <tr key={r.run + '-' + String(r.row.level)} className={r === best ? 'is-best' : undefined}>
                        <td>{tokenLabel(r.window)}</td><td>{r.row.level}</td>
                        <td>{r.row.overlap_streams ?? '—'}</td>
                        <td>{measuredInput(r.row)}</td>
                        <td>{seconds(r.row.ttft_p95_ms)}</td>
                        <td>{r.row.decode_tok_s_p10 === null ? '—' : `${r.row.decode_tok_s_p10} tok/s`}</td>
                        <td>{r.issue ?? (r === best ? 'Best' : 'Met targets')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </Panel>
      ) : null}
    </>
  );
}
