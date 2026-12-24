// The step between "Serve" and anything starting: the commit that will run, which node gets which rank, every
// check, and the exact commands per node. Starting sends back the commit shown here, so the console can refuse if
// the recipe moved in the meantime.
import { Play } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Banner, ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { CommandLine } from '../../design/components/CommandLine';
import { Dialog } from '../../design/components/Dialog';
import { FormField } from '../../design/components/FormField';
import { InlineCode } from '../../design/components/InlineCode';
import { ProblemState } from '../../design/components/ProblemState';
import { Select } from '../../design/components/Select';
import { Skeleton } from '../../design/components/Skeleton';
import { StatusPill, type Status } from '../../design/components/StatusPill';
import { ApiError, problemOf, recipesApi } from '../../lib/api';
import type { Check, PlannedStep, Preflight, Problem, Recipe, Serve } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useCluster } from '../../store/cluster';
import { useServes } from '../../store/serve';
import { RecipeCapacity } from '../fit/RecipeCapacity';
import { checkLabel, checkLevel, commandText, commitDate, rankLabel, recipeName, shortSha, sortedChecks, stepLabel, swapAssignmentRank, type CheckLevel } from './model';

export function ServeDialog({ recipe, onClose, onStarted }: { recipe: Recipe; onClose: () => void; onStarted: (serve: Serve) => void }) {
  const name = recipeName(recipe);
  const { load, reload } = useQuery(`serve-preflight:${recipe.repo}`, () => recipesApi.preflight(recipe.repo));
  const [starting, setStarting] = useState(false);
  /** A start the console refused. `conflict` (409): what the dialog showed is no longer what a start would do. */
  const [refused, setRefused] = useState<{ problem: Problem; sha: string; conflict: boolean } | null>(null);
  const [customAssignments, setCustomAssignments] = useState<{ forPre: Preflight | null; map: Record<string, number> }>({ forPre: null, map: {} });
  const whyId = useId();
  const mountedRef = useRef(true);
  const startReqRef = useRef(0);

  const clusterOrder = useCluster((s) => s.order);
  const clusterNodes = useCluster((s) => s.nodes);

  useEffect(() => {
    mountedRef.current = true;
    const reqRef = startReqRef;
    return () => {
      mountedRef.current = false;
      reqRef.current++;
    };
  }, []);

  const pre = load.state === 'ready' || load.state === 'refresh-failed' ? load.data : null;
  const loadProblem = load.state === 'error' ? problemOf(load.error, `check whether ${name} can start`) : null;
  const assignments = useMemo(
    () => (pre ? (customAssignments.forPre === pre ? customAssignments.map : pre.assignments) : {}),
    [pre, customAssignments],
  );
  const eligibleNodes = useMemo(() => {
    if (!pre) return [];
    const base = Object.keys(pre.assignments);
    const surplus = clusterOrder.filter((id) => {
      if (base.includes(id)) return false;
      const st = clusterNodes[id]?.status;
      return st !== 'offline' && st !== 'error';
    });
    return [...base, ...surplus];
  }, [pre, clusterOrder, clusterNodes]);

  const start = () => {
    if (!pre || starting) return;
    const reqId = ++startReqRef.current;
    setStarting(true);
    setRefused(null);
    recipesApi.start({ repo: recipe.repo, sha: pre.sha, assignments, confirm: true }).then(
      (serve) => {
        useServes.getState().upsert([serve]);
        if (!mountedRef.current || reqId !== startReqRef.current) return;
        onStarted(serve);
      },
      (e: unknown) => {
        if (!mountedRef.current || reqId !== startReqRef.current) return;
        const conflict = e instanceof ApiError && e.status === 409;
        setStarting(false);
        setRefused({ problem: problemOf(e, `start ${name}`), sha: pre.sha, conflict });
        if (conflict) reload();
      },
    );
  };

  const handleClose = () => {
    if (starting) return;
    onClose();
  };

  const blocks = pre ? pre.checks.filter((c) => checkLevel(c) === 'block') : [];
  const why = pre && !pre.ok ? `Can’t start: ${blocks[0]?.problem?.message ?? 'a check failed'}${blocks.length > 1 ? `, and ${blocks.length - 1} more` : ''}` : '';
  const moved = refused?.conflict && pre && pre.sha !== refused.sha;

  return (
    <Dialog
      open
      onClose={handleClose}
      title={`Serve ${name}`}
      size="lg"
      className="serve-dialog"
      busy={starting}
      footer={
        <>
          <p id={whyId} className="serve-dialog__why">{why}</p>
          <Button variant="secondary" disabled={starting} onClick={handleClose}>Cancel</Button>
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
            <Skeleton height="3.5rem" radius="0.625rem" />
            <Skeleton height="7.5rem" radius="0.625rem" />
            <Skeleton height="2.5rem" radius="0.625rem" />
          </>
        ) : loadProblem ? (
          <ProblemState message={loadProblem.message} cause={loadProblem.cause} fix={loadProblem.fix} onRetry={reload} compact as="h3" />
        ) : pre ? (
          <Plan
            pre={pre}
            assignments={assignments}
            eligibleNodes={eligibleNodes}
            customized={customAssignments.forPre === pre}
            onSwap={(rank, node) => {
              setCustomAssignments({ forPre: pre, map: swapAssignmentRank(assignments, rank, node) });
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}

function Plan({
  pre,
  assignments,
  eligibleNodes,
  customized,
  onSwap,
}: {
  pre: Preflight;
  assignments: Readonly<Record<string, number>>;
  eligibleNodes: readonly string[];
  customized: boolean;
  onSwap: (rank: number, nextNode: string) => void;
}) {
  const nodes = Object.entries(assignments).sort(([, a], [, b]) => a - b);
  const canSwap = nodes.length > 1 || eligibleNodes.length > nodes.length;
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
        {canSwap ? (
          <div className="serve-ranks__edit">
            {nodes.map(([node, rank]) => {
              const label = `${rankLabel(rank)} (rank ${rank})`;
              return (
                <FormField key={rank} label={label} className="serve-ranks__field">
                  <Select
                    size="sm"
                    value={node}
                    onChange={(e) => { onSwap(rank, e.target.value); }}
                  >
                    {eligibleNodes.map((candidate) => (
                      <option key={candidate} value={candidate}>{candidate}</option>
                    ))}
                  </Select>
                </FormField>
              );
            })}
            {customized ? <p className="serve-sec__text">Assignments updated; starting uses the ranks shown above.</p> : null}
          </div>
        ) : null}
      </section>

      {pre.recipe.capacity ? <RecipeCapacity recipe={pre.recipe} assigned={nodes.map(([node]) => node)} /> : null}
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
  const n = steps.filter((s) => s.argv.length).length;
  return (
    <details className="serve-cmds">
      <summary>{node}: {n} {n === 1 ? 'command' : 'commands'}</summary>
      <ol className="serve-cmds__steps">
        {steps.map((s, i) => (
          <li key={i} className="serve-cmds__step">
            <span className="serve-cmds__label">{i + 1}. {stepLabel(s)}</span>
            {s.argv.length ? (
              <CommandLine text={commandText(s.argv)} what={`step ${i + 1} for ${node}`} prompt={false} />
            ) : null}
          </li>
        ))}
      </ol>
    </details>
  );
}
