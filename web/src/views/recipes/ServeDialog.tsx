// The step between "Serve" and anything starting: the commit that will run, which node gets which rank, every
// check, and the exact commands per node. Starting sends back the commit shown here, so the console can refuse if
// the recipe moved in the meantime.
import { Check as CheckIcon, Copy, Play } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../design/components/Button';
import { Dialog } from '../../design/components/Dialog';
import { InlineCode } from '../../design/components/InlineCode';
import { ProblemState } from '../../design/components/ProblemState';
import { Skeleton } from '../../design/components/Skeleton';
import { StatusPill, type Status } from '../../design/components/StatusPill';
import { useCopy } from '../../design/useCopy';
import { ApiError, problemOf, recipesApi } from '../../lib/api';
import type { Check, PlannedStep, Preflight, Problem, Recipe, Serve } from '../../lib/types';
import { useServes } from '../../store/serve';
import { Banner, ProblemBanner } from '../alerts/parts/Banner';
import { checkLabel, checkLevel, commandText, commitDate, rankLabel, recipeName, shortSha, sortedChecks, stepLabel, type CheckLevel } from './model';

type Load = { state: 'loading' } | { state: 'ready'; data: Preflight } | { state: 'error'; problem: Problem };

export function ServeDialog({ recipe, onClose, onStarted }: { recipe: Recipe; onClose: () => void; onStarted: (serve: Serve) => void }) {
  const name = recipeName(recipe);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [nonce, setNonce] = useState(0);
  const [starting, setStarting] = useState(false);
  /** A start the console refused. `conflict` (409): what the dialog showed is no longer what a start would do. */
  const [refused, setRefused] = useState<{ problem: Problem; sha: string; conflict: boolean } | null>(null);
  const whyId = useId();

  useEffect(() => {
    let cancelled = false;
    recipesApi.preflight(recipe.repo).then(
      (data) => { if (!cancelled) setLoad({ state: 'ready', data }); },
      (e: unknown) => { if (!cancelled) setLoad({ state: 'error', problem: problemOf(e, `check whether ${name} can start`) }); },
    );
    return () => { cancelled = true; };
  }, [recipe.repo, name, nonce]);
  const reload = () => {
    setLoad({ state: 'loading' });
    setNonce((n) => n + 1);
  };

  const pre = load.state === 'ready' ? load.data : null;
  const start = () => {
    if (!pre) return;
    setStarting(true);
    setRefused(null);
    recipesApi.start({ repo: recipe.repo, sha: pre.sha, assignments: pre.assignments, confirm: true }).then(
      (serve) => {
        useServes.getState().upsert([serve]);
        onStarted(serve);
      },
      (e: unknown) => {
        const conflict = e instanceof ApiError && e.status === 409;
        setStarting(false);
        setRefused({ problem: problemOf(e, `start ${name}`), sha: pre.sha, conflict });
        if (conflict) reload();
      },
    );
  };

  const blocks = pre ? pre.checks.filter((c) => checkLevel(c) === 'block') : [];
  const why = pre && !pre.ok ? `Can’t start: ${blocks[0]?.problem?.message ?? 'a check failed'}${blocks.length > 1 ? `, and ${blocks.length - 1} more` : ''}` : '';
  const moved = refused?.conflict && pre && pre.sha !== refused.sha;

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Serve ${name}`}
      size="lg"
      className="serve-dialog"
      footer={
        <>
          <p id={whyId} className="serve-dialog__why">{why}</p>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Play />} disabled={!pre?.ok || starting} aria-describedby={why ? whyId : undefined} onClick={start}>
            {starting ? 'Starting…' : 'Start serving'}
          </Button>
        </>
      }
    >
      <div className="serve-dialog__body" aria-busy={load.state === 'loading' || undefined}>
        {moved ? (
          <Banner tone="warn" title="The recipe changed, so nothing was started" text={`It is now at commit \`${shortSha(pre.sha)}\`. Review what is below, then start again.`} assertive />
        ) : refused ? (
          <ProblemBanner problem={refused.problem} />
        ) : null}
        {load.state === 'loading' ? (
          <>
            <p className="visually-hidden" role="status">Checking whether {name} can start…</p>
            <Skeleton height={56} radius={10} />
            <Skeleton height={120} radius={10} />
            <Skeleton height={40} radius={10} />
          </>
        ) : load.state === 'error' ? (
          <ProblemState message={load.problem.message} cause={load.problem.cause} fix={load.problem.fix} onRetry={reload} compact as="h3" />
        ) : (
          <Plan pre={load.data} />
        )}
      </div>
    </Dialog>
  );
}

function Plan({ pre }: { pre: Preflight }) {
  const nodes = Object.entries(pre.assignments).sort(([, a], [, b]) => a - b);
  const failed = pre.checks.filter((c) => !c.ok);
  const blocking = failed.filter((c) => c.blocking).length;
  const warnings = failed.length - blocking;
  const summary = failed.length
    ? [blocking ? `${blocking} ${blocking === 1 ? 'blocks' : 'block'} the start` : null, warnings ? `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}` : null].filter(Boolean).join(', ')
    : `All ${pre.checks.length} passed`;
  return (
    <>
      <section className="serve-sec">
        <h3 className="serve-sec__h">What will run</h3>
        <dl className="serve-facts">
          <div>
            <dt>Recipe</dt>
            <dd>{pre.recipe.owner}/{pre.recipe.repo}</dd>
          </div>
          <div>
            <dt>Commit</dt>
            <dd>
              <code>{shortSha(pre.sha)}</code> {pre.commit_message.split('\n')[0]}
              <span className="serve-facts__when"> · {commitDate(pre.commit_ts)}</span>
            </dd>
          </div>
        </dl>
      </section>

      <section className="serve-sec">
        <h3 className="serve-sec__h">Where</h3>
        <ul className="serve-ranks" aria-label="Nodes and their ranks">
          {nodes.map(([node, rank]) => (
            <li key={node}>
              <span className="serve-ranks__node">{node}</span>
              <span>{rankLabel(rank)} (rank {rank}){rank === 0 && pre.recipe.port ? `, answers requests on port ${pre.recipe.port}` : ''}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="serve-sec">
        <h3 className="serve-sec__h">Checks <span className="serve-sec__note">{summary}</span></h3>
        <ul className="serve-checks" aria-label="Checks">
          {sortedChecks(pre.checks).map((c) => <CheckRow key={`${c.id}|${c.node ?? ''}`} check={c} />)}
        </ul>
      </section>

      <section className="serve-sec">
        <h3 className="serve-sec__h">Commands</h3>
        <p className="serve-sec__text">Each node runs exactly these, in order, and nothing else from the recipe.</p>
        {nodes.map(([node]) => <Commands key={node} node={node} steps={pre.steps[node] ?? []} />)}
      </section>
    </>
  );
}

const LEVEL_LOOK: Record<CheckLevel, { status: Status; label: string }> = {
  pass: { status: 'healthy', label: 'Pass' },
  warning: { status: 'warning', label: 'Warning' },
  block: { status: 'critical', label: 'Blocks the start' },
};

function CheckRow({ check }: { check: Check }) {
  const look = LEVEL_LOOK[checkLevel(check)];
  const p = check.ok ? null : check.problem;
  return (
    <li className="serve-check">
      <StatusPill status={look.status} label={look.label} variant="inline" size="sm" />
      <div className="serve-check__body">
        <p className="serve-check__name">
          {checkLabel(check)}
          {check.node ? <span className="serve-check__node"> on {check.node}</span> : null}
        </p>
        {p ? (
          <>
            <p className="serve-check__message">{p.message}</p>
            {p.cause ? <p className="serve-check__detail"><InlineCode text={p.cause} /></p> : null}
            {p.fix ? <p className="serve-check__detail"><span className="serve-check__k">Fix: </span><InlineCode text={p.fix} /></p> : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

function Commands({ node, steps }: { node: string; steps: readonly PlannedStep[] }) {
  const { copied, copy } = useCopy();
  const n = steps.filter((s) => s.argv.length).length;
  return (
    <details className="serve-cmds">
      <summary>{node}: {n} {n === 1 ? 'command' : 'commands'}</summary>
      <span className="visually-hidden" role="status">{copied ? (copied.ok ? `Copied step ${copied.key}` : 'The browser blocked the clipboard') : ''}</span>
      <ol className="serve-cmds__steps">
        {steps.map((s, i) => {
          const done = copied?.key === String(i + 1) && copied.ok;
          return (
            <li key={i} className="serve-cmds__step">
              <div className="serve-cmds__head">
                <span className="serve-cmds__label">{i + 1}. {stepLabel(s)}</span>
                {s.argv.length ? (
                  <Button size="sm" variant="ghost" icon={done ? <CheckIcon /> : <Copy />} aria-label={`Copy step ${i + 1} for ${node}`} onClick={() => { copy(String(i + 1), commandText(s.argv)); }}>
                    {done ? 'Copied' : 'Copy'}
                  </Button>
                ) : null}
              </div>
              {s.argv.length ? <pre className="serve-cmds__pre">{commandText(s.argv)}</pre> : null}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
