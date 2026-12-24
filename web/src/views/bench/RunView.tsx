// /benchmarks/runs/:id — one run: live progress with telemetry overlaid, cancellation, then the completion moment,
// results against the baseline, soak analysis, metadata, export, share card and delete.
import { Bell, CircleSlash, Download, GitCompareArrows, ImageDown, RotateCw, ScrollText, Square, Star, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useLocation } from 'wouter';
import { AnimatedNumber } from '../../design/components/AnimatedNumber';
import { ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { ConfirmDialog } from '../../design/components/Dialog';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { Skeleton } from '../../design/components/Skeleton';
import { Table, type Column } from '../../design/components/Table';
import { toast } from '../../design/components/Toast';
import { useNow } from '../../design/useNow';
import { useHashTarget } from '../../design/useHashTarget';
import { ApiError, benchApi, problemOf } from '../../lib/api';
import { currentModelServers } from '../../lib/metrics';
import { modelServerEndpoint } from '../../lib/modelEndpoint';
import type { BenchResult, BenchRun, BenchSpec, Problem } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { useLatest } from '../../store/live';
import { inferenceAlertsHref } from '../alerts/inferenceRules';
import { useNodeStale } from '../shared/live';
import { PENDING_PREFIX, runPath, useCatalog, useRun, useRunList } from './hooks';
import { InferenceEfficiency } from './InferenceEfficiency';
import {
  aboutDuration,
  baselineCoverage,
  cancelSentence,
  elapsed,
  eta,
  formatDateTime,
  headlineResults,
  inferenceClients,
  inferenceCoverageText,
  inferenceModelLabel,
  inferenceRecipeText,
  isActive,
  isSmoke,
  isUnsupported,
  listNodes,
  metaLabel,
  metaText,
  MODELLED_FIGURES,
  MODELLED_MARK,
  modelledNodes,
  modelledNote,
  modelledOn,
  modelledResults,
  nodeMeta,
  nodesText,
  notDgxSpark,
  orderedMeta,
  paramParts,
  paramText,
  projectedTotal,
  resultDelta,
  resultText,
  runEstimate,
  runGpuParts,
  runLog,
  safeIsoTime,
  servedParts,
  signedFormat,
  stopwatch,
  unestimatedRunNodes,
  unitText,
  valueWithUnit,
} from './model';
import { BackLink, BetterHint, DeltaBadge, ModelledNote, RunStatusPill } from './parts';
import { RunTelemetry } from './RunTelemetry';
import { ShareCardDialog } from './ShareCard';
import { SoakPanel } from './SoakPanel';
import { useCapacityTargets } from './streams/capacityTargets';
import { recordedContexts } from './streams/context';
import { SegmentedControl } from '../../design/components/SegmentedControl';
import { useAuthInfo } from '../../store/session';
import { BenchmarkLadderCard } from './BenchmarkLadderCard';
import { extractLadderCard, isLadderBench, ladderNodes } from './ladderModel';
import { StreamsSection } from './streams/StreamsSection';
import { ToolEvalSection } from './tooleval/ToolEvalSection';

export function RunView({ id }: { id: string }) {
  const { run, missing, gone, refetch } = useRun(id);
  const { load } = useCatalog({ poll: false });
  useRunList(); // the other runs: which one is the current baseline
  const spec = load.state === 'ready' ? load.data.find((s) => s.id === run?.bench_id) : undefined;

  if (!run) {
    if (missing || id.startsWith(PENDING_PREFIX)) {
      // A pending id outlives its placeholder only across a reload: the console either refused the run (the reason was
      // on this page) or had not answered yet; a run it accepted is in the history under its own id.
      const p: Problem = missing ?? {
        message: 'This run did not start',
        cause: 'The console refused it, or the page was reloaded before the console answered.',
        fix: 'Open the history: a run that started is listed there. Otherwise start it again from the catalog.',
      };
      return (
        <div className="view">
          <h1 className="visually-hidden">Benchmark run</h1>
          <BackLink />
          <Panel label="Benchmark run">
            <ProblemState
              message={p.message}
              cause={p.cause}
              fix={p.fix}
              onRetry={gone ? undefined : refetch}
              footnote={gone ? <Link href="/benchmarks" className="btn btn--secondary btn--md">Open history</Link> : undefined}
              as="h2"
            />
          </Panel>
        </div>
      );
    }
    return <RunSkeleton />;
  }
  return <RunBody key={run.id} run={run} spec={spec} />;
}

function RunSkeleton() {
  return (
    <div className="view" aria-busy="true">
      <h1 className="visually-hidden">Benchmark run</h1>
      <BackLink />
      <div className="bench-run__head">
        <Skeleton width={260} height={24} radius={8} />
        <Skeleton width={180} height={13} />
      </div>
      <Panel title="Progress" busy><Skeleton height={64} radius={12} /></Panel>
    </div>
  );
}

function RunBody({ run, spec }: { run: BenchRun; spec: BenchSpec | undefined }) {
  const [, navigate] = useLocation();
  const settingPct = useCluster((s) => s.cluster?.settings.regression_pct ?? 5);
  // The threshold the console flagged this run's regressions with; the setting may have changed since.
  const regressionPct = typeof run.metadata.regression_pct === 'number' ? run.metadata.regression_pct : settingPct;
  const active = isActive(run.status);
  // The agents' own estimate for these exact parameters once they report it, else the catalog-based guess (a minute
  // until the catalog loads); none when a node's agent gives none.
  const estimate = useMemo(() => runEstimate(run, spec), [run, spec]);
  const name = spec?.name ?? run.bench_id;
  const pending = run.id.startsWith(PENDING_PREFIX);

  // The completion moment plays only for a run seen active here, not for one opened after the fact.
  // Runs move monotonically queued -> running -> terminal, so active on mount is exact without effects.
  const [sawActive] = useState(active);
  const celebrate = sawActive && run.status === 'succeeded';

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [actionProblem, setActionProblem] = useState<Problem | null>(null);
  const benchScoped = useAuthInfo((s) => s.scope === 'bench');
  const isLadder = isLadderBench(run.bench_id);

  // Derived from active so finishing while cancel confirmation was open needs no render-phase or effect setState.
  const isCancelling = cancelling && active;
  const showCancelDialog = cancelOpen && active;
  const notice = cancelOpen && !active ? `${name} finished before it could be stopped.` : '';

  const cancel = () => {
    setCancelOpen(false);
    setCancelling(true);
    setActionProblem(null);
    benchApi.cancel(run.id).catch((e: unknown) => {
      setCancelling(false);
      setActionProblem(problemOf(e, 'cancel the benchmark'));
    });
  };
  const remove = () => {
    if (deleting) return;
    if (pending) {
      useBench.getState().remove(run.id);
      navigate('/benchmarks');
      return;
    }
    setDeleting(true);
    setActionProblem(null);
    benchApi.remove(run.id).then(
      () => {
        useBench.getState().remove(run.id);
        navigate('/benchmarks');
      },
      (e: unknown) => {
        setDeleting(false);
        setDeleteOpen(false);
        setActionProblem(problemOf(e, 'delete this run'));
      },
    );
  };
  const runAgain = () => { navigate(`/benchmarks?configure=${encodeURIComponent(run.bench_id)}&from=${encodeURIComponent(run.id)}`); };

  const statusText = `${name} ${run.status === 'succeeded' ? 'finished' : run.status}`;
  const modelled = useMemo(() => modelledNodes(run), [run]);
  const noEstimate = useMemo(() => unestimatedRunNodes(run, spec), [run, spec]);
  const logLines = useMemo(() => runLog(run), [run]);
  const clients = useMemo(() => inferenceClients(run), [run]);
  const split = clients.length > 1 && clients.some((c) => c.model);
  const sub = [
    ...(split ? clients.map((client) =>
      [client.node, client.engine, inferenceModelLabel(client), inferenceRecipeText(run, client.node)].filter((x): x is string => !!x),
    ) : [[nodesText(run.bench_id, run.nodes)], servedParts(run.results)]),
    ...runGpuParts(run).map((part) => [part]),
    [inferenceRecipeText(run), inferenceCoverageText(run)].filter((x): x is string => !!x),
    [`Started ${formatDateTime(run.started_ts ?? run.created_ts)}`],
    spec?.params.length ? paramParts(spec, run.params, 4) : [],
  ].filter((item) => item.length);

  return (
    <div className="view bench-run">
      <h1 className="visually-hidden">{name} · Benchmark run</h1>
      <BackLink />
      <header className="bench-run__head">
        <div className="bench-run__titles">
          <div className="bench-run__title-row">
            <h2 className="t-title1 bench-run__title">{name}</h2>
            <RunStatusPill status={run.status} />
          </div>
          <p className="bench-run__sub">
            {sub.map((item, i) => (
              <span key={i}>
                {i ? <span className="bench-run__sep" aria-hidden="true"> · </span> : null}
                <span className="bench-run__item">
                  {item.map((part, j) => (
                    <span key={j}>
                      {j ? <span className="bench-run__sep" aria-hidden="true"> · </span> : null}
                      {part}
                    </span>
                  ))}
                </span>
              </span>
            ))}
          </p>
        </div>
        <div className="bench-run__actions">
          {active ? (
            <Button variant="destructive" icon={<Square />} disabled={isCancelling || pending} onClick={() => { setCancelOpen(true); }}>
              {isCancelling ? 'Cancelling…' : 'Cancel run'}
            </Button>
          ) : (
            <>
              {isLadder && run.status === 'succeeded' ? (
                <Button variant="secondary" icon={<ImageDown />} onClick={() => { setShareOpen(true); }}>Share card</Button>
              ) : null}
              {run.status === 'succeeded' ? <Button variant="secondary" icon={<RotateCw />} onClick={runAgain}>Run again</Button> : null}
              {pending ? (
                <Button variant="ghost" icon={<Trash2 />} onClick={remove}>Dismiss</Button>
              ) : !benchScoped ? (
                <Button variant="ghost" icon={<Trash2 />} disabled={deleting} onClick={() => { setDeleteOpen(true); }}>Delete</Button>
              ) : null}
            </>
          )}
        </div>
      </header>
      {/* Status changes only (never progress ticks), politely. */}
      <p className="visually-hidden" role="status">{active ? '' : statusText}</p>

      {notice ? <p className="bench-run__notice" role="status">{notice}</p> : null}
      {actionProblem ? <ProblemBanner problem={actionProblem} action={<Button size="sm" variant="ghost" onClick={() => { setActionProblem(null); }}>Dismiss</Button>} /> : null}

      {active ? (
        <Panel title="Progress" className="bench-run__progress">
          <Progress run={run} estimate={estimate} noEstimate={noEstimate} cancelling={isCancelling} />
        </Panel>
      ) : run.status === 'succeeded' ? (
        <Completion run={run} celebrate={celebrate} regressionPct={regressionPct} />
      ) : run.status === 'failed' ? (
        <Panel label="Benchmark failed">
          <ProblemState
            message={run.error?.message ?? `${name} failed`}
            cause={run.error?.cause}
            fix={run.error?.fix}
            onRetry={runAgain}
            retryLabel="Run again"
            as="h2"
          />
        </Panel>
      ) : (
        <Panel label="Benchmark cancelled">
          <EmptyState icon={CircleSlash} title="Cancelled" action={<Button variant="secondary" icon={<RotateCw />} onClick={runAgain}>Run again</Button>}>
            The benchmark was stopped after {stopwatch(elapsed(run, run.finished_ts ?? run.created_ts))}. Its containers and temp files were removed, and partial results were discarded.
            {/* The stream and scenario views below keep what was recorded; say so rather than contradict them. */}
            {Object.values(run.node_states ?? {}).some((st) => Object.keys(st.live ?? {}).length || Object.keys(st.detail ?? {}).length) ? ' What it recorded before it stopped is shown below.' : null}
          </EmptyState>
        </Panel>
      )}

      {/* Per-benchmark views lead the page for these benchmarks, so they come before the telemetry. */}
      {isLadder ? <LadderSection run={run} spec={spec} /> : null}
      {run.bench_id === 'llm-inference' || run.bench_id === 'llm-showcase' ? (
        <>
          <ModelledNote modelled={modelled} figures={MODELLED_FIGURES.streams} />
          <StreamsSection run={run} />
          {run.bench_id === 'llm-inference' ? <InferenceEfficiency run={run} /> : null}
        </>
      ) : null}
      {run.bench_id === 'tool-eval' ? (
        <>
          <ModelledNote modelled={modelled} figures={MODELLED_FIGURES.toolEval} />
          <ToolEvalSection run={run} spec={spec} />
        </>
      ) : null}

      {active || run.started_ts != null ? (
        <Panel title={active ? 'Live telemetry' : 'Telemetry during the run'} subtitle={run.nodes.length > 1 ? 'One line per node · dashed rules mark the run' : 'Dashed rules mark the run'}>
          <RunTelemetry run={run} category={spec?.category} estimate={estimate} />
        </Panel>
      ) : null}

      {spec?.category === 'soak' || run.bench_id === 'thermal-soak' ? <SoakPanel run={run} estimate={estimate} /> : null}

      {run.results.length ? <ResultsPanel run={run} regressionPct={regressionPct} onShare={() => { setShareOpen(true); }} /> : null}

      <MetadataPanel run={run} spec={spec} />
      <LogPanel lines={logLines} active={active} />

      <ConfirmDialog
        open={showCancelDialog}
        title={`Stop ${name}?`}
        consequences={[cancelSentence(run.nodes)]}
        confirmLabel="Stop benchmark"
        destructive
        onCancel={() => { setCancelOpen(false); }}
        onConfirm={cancel}
      />
      <ConfirmDialog
        open={deleteOpen}
        title="Delete this run?"
        consequences={[
          'Removes the run, its results and its telemetry from the history.',
          ...(run.baseline_for ? ['It is the current baseline, so later runs with these parameters are not compared until you set a new one.'] : []),
          'This can’t be undone.',
        ]}
        confirmLabel="Delete run"
        destructive
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteOpen(false); }}
        onConfirm={remove}
      />
      {shareOpen ? <ShareCardDialog run={run} spec={spec} onClose={() => { setShareOpen(false); }} /> : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ progress

/** Isolated 1 Hz clock leaf: only mounted while a run is active, so completed runs do 0 renders/sec. */
function ActiveRunClock({ run, estimate }: { run: BenchRun; estimate: number | null }) {
  const now = useNow(1000, true) / 1000 + useCluster.getState().clockOffset;
  const left = estimate === null ? null : eta(run, now, estimate);
  return (
    <dl className="bench-progress__times">
      <div>
        <dt>Elapsed</dt>
        <dd className="num">{stopwatch(elapsed(run, now))}</dd>
      </div>
      <div>
        <dt>Remaining</dt>
        <dd className="num">{left === null ? '—' : left < 1 ? 'Finishing…' : aboutDuration(left)}</dd>
      </div>
      <div>
        <dt>Expected total</dt>
        <dd className="num">{aboutDuration(estimate === null ? null : projectedTotal(run, now, estimate))}</dd>
      </div>
    </dl>
  );
}

function Progress({ run, estimate, noEstimate, cancelling }: { run: BenchRun; estimate: number | null; noEstimate: readonly string[]; cancelling: boolean }) {
  const pct = Math.round(Math.min(1, Math.max(0, run.progress)) * 100);
  const phase = cancelling ? 'Cancelling — stopping processes and removing containers…' : run.phase || (run.status === 'queued' ? 'Queued' : 'Starting…');
  const states = Object.values(run.node_states ?? {});
  return (
    <div className="bench-progress">
      <div className="bench-progress__top">
        <span className="bench-progress__phase">{phase}</span>
        <span className="bench-progress__pct num">{pct}%</span>
      </div>
      <div
        className={`bench-bar${cancelling ? ' is-cancelling' : ''}${run.status === 'queued' ? ' is-indeterminate' : ''}`}
        role="progressbar"
        aria-label="Benchmark progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct}%, ${phase}`}
      >
        <span className="bench-bar__fill" style={{ transform: `scaleX(${pct / 100})` }} />
      </div>
      <ActiveRunClock run={run} estimate={estimate} />
      {noEstimate.length ? <p className="bench-progress__note">Sparkline estimates run time from DGX Spark rates, and {notDgxSpark(noEstimate)}.</p> : null}
      {states.length > 1 || run.nodes.length > 1 ? (
        <ul className="bench-nodeprog" aria-label="Progress per node">
          {run.nodes.map((n) => {
            const st = run.node_states?.[n];
            const p = Math.round(Math.min(1, Math.max(0, st?.progress ?? 0)) * 100);
            return (
              <li key={n} className="bench-nodeprog__row">
                <span className="bench-nodeprog__node">{n}</span>
                <span className="bench-nodeprog__role">{st?.role && st.role !== 'single' ? st.role : ''}</span>
                <span className="bench-nodeprog__phase">{st?.phase || (st ? '' : 'Waiting for the agent…')}</span>
                <span className="bench-bar bench-bar--sm" role="progressbar" aria-label={`${n} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p}>
                  <span className="bench-bar__fill" style={{ transform: `scaleX(${p / 100})` }} />
                </span>
                <span className="num bench-nodeprog__pct">{p}%</span>
                {st ? <RunStatusPill status={st.status} size="sm" variant="inline" /> : <span />}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ completion

/** The load generator may have targeted another machine. Only link a current, matching
 * discovery on the selected agent, never a port number inferred from the URL alone. */
function InferenceAlertLink({ endpoint, node, model }: { endpoint: unknown; node: string; model: string }) {
  const [targets] = useCapacityTargets();
  const stale = useNodeStale(node);
  // The agent accepts a trailing OpenAI /v1, while history preserves the typed URL.
  const base = typeof endpoint === 'string' ? endpoint.replace(/\/+$/, '').replace(/\/v1$/, '') : '';
  const port = useLatest(node, (sample) => currentModelServers(sample).find((s) =>
    s.state === 'ready' && modelServerEndpoint(s) === base &&
    s.models.some((m) => m.id_shortened === false && m.name === model),
  )?.port);
  if (stale || !port) return null;
  return (
    <Link className="btn btn--secondary btn--sm" href={inferenceAlertsHref(node, port, targets.firstTokenMs)}>
      <span className="btn__icon" aria-hidden="true"><Bell /></span>
      Configure alerts for {node} port {port}
    </Link>
  );
}

function Completion({ run, celebrate, regressionPct }: { run: BenchRun; celebrate: boolean; regressionPct: number }) {
  const heads = headlineResults(run.results);
  const dur = run.started_ts != null && run.finished_ts != null ? run.finished_ts - run.started_ts : null;
  const regressions = run.results.filter((r) => resultDelta(r, regressionPct)?.regression).length;
  const coverage = baselineCoverage(run.results);
  const issue = run.metadata.baseline_issue;
  const comparisonIssue = run.metadata.comparison_issue;
  const inference = run.bench_id === 'llm-inference';
  const marked = modelledResults(heads);
  const footnote = useId();
  return (
    <section className={`bench-done material-regular${celebrate ? ' is-celebrating' : ''}`} aria-label="Result">
      <svg className="bench-done__check" viewBox="0 0 52 52" aria-hidden="true">
        <circle className="bench-done__ring" cx="26" cy="26" r="23" />
        <path className="bench-done__tick" d="M15 27 l7.5 7.5 L37 19" />
      </svg>
      <div className="bench-done__text">
        <p className="bench-done__title">Completed in {dur !== null ? stopwatch(dur) : '—'}</p>
        <p className="bench-done__sub">
          {typeof issue === 'string' ? issue : run.baseline_for
            ? 'This run is the baseline for these parameters.'
            : coverage.with.length
              ? `${regressions ? `${regressions} ${regressions === 1 ? 'result is' : 'results are'} worse than the baseline by more than the ${regressionPct}% threshold` : `${coverage.without.length ? `${listNodes(coverage.with)} compared with ${coverage.with.length === 1 ? 'its' : 'their'} baseline` : 'Compared with the baseline'}: no regressions`}${coverage.without.length ? `; ${listNodes(coverage.without)} ${coverage.without.length === 1 ? 'has' : 'have'} no baseline yet` : ''}.`
              : comparisonIssue ? 'No verified baseline comparison for this run.'
                : 'No baseline yet for these parameters. Set this run as the baseline to compare future runs.'}
        </p>
        {typeof comparisonIssue === 'string' ? <p className="bench-done__sub">{comparisonIssue}</p> : null}
        {inference && run.results.some((r) => r.extras.completion_tokens_source === 'estimate') ? (
          <p className="bench-done__sub">Some token counts are estimates from streamed chunks. A chunk can contain several tokens.</p>
        ) : null}
        {recordedContexts(run).map(({ node, lines }) => (
          <p key={node} className="bench-done__sub num">
            {run.nodes.length > 1 ? <strong>{node} · </strong> : null}
            {lines?.join(' · ') ?? 'Context unknown'}
          </p>
        ))}
        {isSmoke(run.results) ? <p className="bench-done__sub"><strong>Smoke run:</strong> the GPU payload ran on the CPU at tiny sizes to test the code path. These are not GPU measurements.</p> : null}
        {marked ? <p id={footnote} className="bench-done__sub">{modelledNote(marked, `figures marked ${MODELLED_MARK}`)}</p> : null}
      </div>
      <ul className="bench-done__heads">
        {heads.map((r) => <Headline key={`${r.metric}|${r.node_id ?? ''}`} result={r} showNode={run.nodes.length > 1} celebrate={celebrate} regressionPct={regressionPct} footnote={footnote} />)}
      </ul>
      {inference && run.results.length > 0 ? (
        <div className="bench-done__actions">
          <a href="#benchmark-results" className="btn btn--secondary btn--sm">
            {run.metadata.baseline_issue ? 'View results' : 'Results and baseline'}
          </a>
          {inferenceClients(run).map(({ node, model }) => model && (
            <InferenceAlertLink key={node} endpoint={run.params.base_url} node={node} model={model} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function Headline({ result: r, showNode, celebrate, regressionPct, footnote }: { result: BenchResult; showNode: boolean; celebrate: boolean; regressionPct: number; footnote: string }) {
  const format = useMemo(() => signedFormat(r), [r]);
  return (
    <li className="bench-head">
      <span className="bench-head__label">
        {r.label}
        <ModelledMark result={r} footnote={footnote} inline={showNode && !!r.node_id} />
        {showNode && r.node_id ? <span className="bench-head__node"> · {r.node_id}</span> : null}
      </span>
      <span className="bench-head__value">
        <AnimatedNumber value={r.value} enterFrom={celebrate ? 0 : undefined} format={format} className="bench-head__num" />
        <span className={`bench-head__unit${r.unit === '%' ? ' is-tight' : ''}`}>{unitText(r.unit)}</span>
      </span>
      {/* The delta row is always there (empty without a baseline), so headlines line up. */}
      <span className="bench-head__delta">{r.baseline != null ? <DeltaBadge delta={resultDelta(r, regressionPct)} /> : <span className="visually-hidden">No baseline</span>}</span>
    </li>
  );
}

// ------------------------------------------------------------------------------------------------ results

function LadderSection({ run, spec }: { run: BenchRun; spec: BenchSpec | undefined }) {
  const nodes = useMemo(() => ladderNodes(run), [run]);
  const [picked, setPicked] = useState<string | null>(null);
  const node = picked !== null && nodes.includes(picked) ? picked : nodes[0];
  const card = useMemo(() => extractLadderCard(run, spec, node), [run, spec, node]);
  if (!card) return null;
  return (
    <section className="bench-card-section" aria-label={card.title}>
      {nodes.length > 1 && node !== undefined ? (
        <div className="bench-card-section__picker">
          <SegmentedControl
            label="Node"
            size="sm"
            options={nodes.map((n) => ({ value: n, label: n }))}
            value={node}
            onChange={setPicked}
          />
        </div>
      ) : null}
      <BenchmarkLadderCard card={card} />
    </section>
  );
}

function ResultsPanel({ run, regressionPct, onShare }: { run: BenchRun; regressionPct: number; onShare: () => void }) {
  useHashTarget('benchmark-results');
  const benchScoped = useAuthInfo((s) => s.scope === 'bench');
  // Narrow subscription: only re-render when the matching baseline run changes (never on unrelated live progress).
  const current = useBench((s) => {
    for (const r of Object.values(s.runs)) {
      if (r.baseline_for && r.bench_id === run.bench_id && r.params_key === run.params_key && r.id !== run.id) return r;
    }
    return undefined;
  });
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const multiNode = useMemo(() => new Set(run.results.map((r) => r.node_id)).size > 1, [run.results]);
  const marked = useMemo(() => modelledResults(run.results), [run.results]);
  const footnote = useId();
  const baselineId = !run.baseline_for
    ? (current?.id ?? (run.baseline_run_id && run.baseline_run_id !== run.id ? run.baseline_run_id : null))
    : null;

  const setBaseline = () => {
    setBusy(true);
    setProblem(null);
    benchApi.setBaseline(run.bench_id, run.id).then(
      (res) => {
        setBusy(false);
        const st = useBench.getState();
        const updates = Object.values(st.runs)
          .filter((r) => r.bench_id === run.bench_id && r.params_key === run.params_key && (r.baseline_for || r.id === run.id))
          .map((r) => ({ ...r, baseline_for: r.id === run.id }));
        if (updates.length) st.upsertMany(updates);
        if (res && typeof res === 'object' && 'id' in res && 'bench_id' in res) st.upsert(res as BenchRun);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(problemOf(e, 'set the baseline'));
      },
    );
  };

  const exportFile = async (e: MouseEvent<HTMLAnchorElement>, format: 'json' | 'csv') => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (exporting) return;
    setExporting(format);
    setProblem(null);
    const url = benchApi.exportUrl(run.id, format);
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const kind = res.status === 401 ? 'unauthorized' : res.status >= 500 ? 'server' : 'client';
        throw new ApiError(kind, res.status, `Export failed with status ${res.status}`, body);
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') ?? '';
      const cdMatch = /filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i.exec(cd);
      const filename = cdMatch?.[1] ? decodeURIComponent(cdMatch[1]) : `${run.bench_id}-${run.id}.${format}`;
      const href = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = href;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(href);
      }
    } catch (err: unknown) {
      const p = problemOf(err, `export the ${format.toUpperCase()} results`);
      setProblem(p);
      toast({ title: p.message, description: p.cause || p.fix, tone: 'crit' });
    } finally {
      setExporting(null);
    }
  };

  const columns = useMemo<Column<BenchResult>[]>(
    () => [
      {
        id: 'metric',
        header: 'Metric',
        sortValue: (r) => r.label,
        render: (r) => (
          <span className="bench-res__metric">
            <span>
              {r.label}
              <ModelledMark result={r} footnote={footnote} />
            </span>
            <BetterHint better={r.better} />
          </span>
        ),
      },
      ...(multiNode ? [{ id: 'node', header: 'Node', sortValue: (r: BenchResult) => r.node_id ?? '', render: (r: BenchResult) => r.node_id ?? 'Cluster' }] : []),
      { id: 'value', header: 'Value', align: 'end', sortValue: (r) => r.value, render: (r) => <span className="num bench-res__value" title={isUnsupported(r) && typeof r.extras.reason === 'string' ? r.extras.reason : undefined}>{resultText(r)}</span> },
      { id: 'baseline', header: 'Baseline', align: 'end', sortValue: (r) => r.baseline, render: (r) => <span className="num t-secondary">{valueWithUnit(r.baseline, r.unit)}</span> },
      { id: 'delta', header: 'Δ vs baseline', align: 'end', sortValue: (r) => resultDelta(r, regressionPct)?.pct ?? null, render: (r) => <DeltaBadge delta={resultDelta(r, regressionPct)} /> },
    ],
    [footnote, multiNode, regressionPct],
  );

  const succeeded = run.status === 'succeeded';
  return (
    <Panel
      id="benchmark-results"
      title="Results"
      subtitle={
        typeof run.metadata.baseline_issue === 'string' ? run.metadata.baseline_issue : run.baseline_for ? (
          <span className="bench-baseline-note"><Star aria-hidden="true" className="is-filled" /> This run is the baseline</span>
        ) : current ? (
          <span>
            Baseline: <Link href={runPath(current.id)}>{formatDateTime(current.finished_ts ?? current.created_ts)}</Link>
            {run.baseline_run_id && run.baseline_run_id !== current.id ? ' (compared against an earlier baseline)' : ''}
          </span>
        ) : run.baseline_run_id ? (
          <span>Compared against <Link href={runPath(run.baseline_run_id)}>the baseline run</Link></span>
        ) : (
          'No baseline for these parameters yet'
        )
      }
      flush
      actions={
        <div className="bench-res__actions">
          {baselineId ? (
            <Link href={`/benchmarks/compare?ids=${encodeURIComponent(baselineId)},${encodeURIComponent(run.id)}`} className="btn btn--secondary btn--sm">
              <span className="btn__icon" aria-hidden="true"><GitCompareArrows /></span>
              Compare with baseline
            </Link>
          ) : null}
          {succeeded && !run.baseline_for && !run.metadata.baseline_issue && !benchScoped ? (
            <Button size="sm" variant="secondary" icon={<Star />} disabled={busy} onClick={setBaseline}>
              {busy ? 'Saving…' : 'Set as baseline'}
            </Button>
          ) : null}
          <a
            className="btn btn--ghost btn--sm"
            href={benchApi.exportUrl(run.id, 'json')}
            download
            aria-busy={exporting === 'json' || undefined}
            onClick={(e) => { void exportFile(e, 'json'); }}
          >
            <span className="btn__icon" aria-hidden="true"><Download /></span>JSON
          </a>
          <a
            className="btn btn--ghost btn--sm"
            href={benchApi.exportUrl(run.id, 'csv')}
            download
            aria-busy={exporting === 'csv' || undefined}
            onClick={(e) => { void exportFile(e, 'csv'); }}
          >
            <span className="btn__icon" aria-hidden="true"><Download /></span>CSV
          </a>
          {succeeded ? <Button size="sm" variant="ghost" icon={<ImageDown />} onClick={onShare}>Share card</Button> : null}
        </div>
      }
    >
      {problem ? <div className="bench-res__problem"><ProblemBanner problem={problem} action={<Button size="sm" variant="ghost" onClick={() => { setProblem(null); }}>Dismiss</Button>} /></div> : null}
      {marked ? <p id={footnote} className="bench-res__note">{modelledNote(marked, `figures marked ${MODELLED_MARK}`)}</p> : null}
      <Table caption="Results of this run" columns={columns} rows={run.results} rowKey={(r) => `${r.metric}|${r.node_id ?? ''}`} />
    </Panel>
  );
}

// ------------------------------------------------------------------------------------------------ modelled figures

function ModelledMark({ result, footnote, inline = false }: { result: BenchResult; footnote: string; inline?: boolean }) {
  const on = modelledOn(result.extras);
  if (!on) return null;
  return (
    <span className={`bench-modelled${inline ? ' bench-modelled--inline' : ''}`}>
      <span className="bench-modelled__mark" aria-describedby={footnote}>{MODELLED_MARK}</span>
      <span className="visually-hidden">, modelled on {on}</span>
    </span>
  );
}

// ------------------------------------------------------------------------------------------------ metadata & log

/** Run metadata: environment per node (side by side when several), then parameters, times and the run id. */
function MetadataPanel({ run, spec }: { run: BenchRun; spec: BenchSpec | undefined }) {
  const perNode = nodeMeta(run);
  const nodes = Object.keys(perNode);
  const keys = [...new Set(nodes.flatMap((n) => Object.keys(perNode[n] ?? {})))].filter((k) => k !== 'params');
  const ordered = orderedMeta(Object.fromEntries(keys.map((k) => [k, null]))).map(([k]) => k);
  const times: [string, number | null][] = [
    ['Created', run.created_ts],
    ['Started', run.started_ts],
    ['Finished', run.finished_ts],
  ];
  return (
    <Panel title="Metadata" subtitle="Saved with the results">
      {nodes.length > 1 ? (
        <div className="table-wrap bench-meta-table">
          <table className="table">
            <caption className="visually-hidden">Environment per node</caption>
            <thead>
              <tr>
                <th scope="col">Environment</th>
                {nodes.map((n) => <th key={n} scope="col">{n}</th>)}
              </tr>
            </thead>
            <tbody>
              {ordered.map((k) => (
                <tr key={k}>
                  <th scope="row">{metaLabel(k)}</th>
                  {nodes.map((n) => <td key={n}><MetaValue k={k} v={perNode[n]?.[k]} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <dl className="bench-meta">
        {nodes.length === 1
          ? ordered.map((k) => (
              <div key={k}>
                <dt>{metaLabel(k)}</dt>
                <dd><MetaValue k={k} v={perNode[nodes[0] ?? '']?.[k]} /></dd>
              </div>
            ))
          : null}
        <div>
          <dt>Parameters</dt>
          <dd>
            {Object.keys(run.params).length ? (
              <dl className="bench-meta bench-meta--nested">
                {Object.entries(run.params).map(([k, v]) => {
                  const p = spec?.params.find((x) => x.name === k);
                  return (
                    <div key={k}>
                      <dt>{p?.label ?? metaLabel(k)}</dt>
                      <dd>{paramText(p, v)}</dd>
                    </div>
                  );
                })}
              </dl>
            ) : 'Defaults'}
          </dd>
        </div>
        {times.map(([label, ts]) => {
          const iso = safeIsoTime(ts);
          return (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {ts == null || !iso ? (
                  '—'
                ) : (
                  <time className="num" dateTime={iso}>
                    {formatDateTime(ts)}:{String(new Date(ts * 1000).getSeconds()).padStart(2, '0')}
                  </time>
                )}
              </dd>
            </div>
          );
        })}
        <div>
          <dt>Run ID</dt>
          <dd><code>{run.id}</code></dd>
        </div>
      </dl>
    </Panel>
  );
}

/** A metadata value; an object of several values (the start/end telemetry snapshots, core counts) as a nested list. */
function MetaValue({ k, v }: { k: string; v: unknown }) {
  if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 1) {
    return (
      <dl className="bench-meta bench-meta--nested">
        {Object.entries(v as Record<string, unknown>).map(([kk, vv]) => (
          <div key={kk}>
            <dt>{metaLabel(kk)}</dt>
            <dd>{metaText(kk, vv)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return <>{metaText(k, v)}</>;
}

const LOG_BOTTOM_THRESHOLD_PX = 24;

function LogPanel({ lines, active }: { lines: readonly string[]; active: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(false);
  const isAtBottom = useRef(true);
  const prevCount = useRef(0);
  const wasOpen = useRef(false);
  const count = lines.length;

  useEffect(() => {
    const el = ref.current;
    const justOpened = open && !wasOpen.current;
    const grew = count > prevCount.current;
    wasOpen.current = open;
    prevCount.current = count;
    if (!el || !open) return;
    if (justOpened || (grew && isAtBottom.current)) {
      el.scrollTop = el.scrollHeight;
      isAtBottom.current = true;
    }
  }, [count, open]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    isAtBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= LOG_BOTTOM_THRESHOLD_PX;
  };

  return (
    <Panel title="Log" subtitle={count ? `Last ${count} ${count === 1 ? 'line' : 'lines'}${active ? ' · live' : ''}` : 'Nothing logged yet'}>
      {count ? (
        <details className="bench-log" open={open} onToggle={(e) => { setOpen(e.currentTarget.open); }}>
          <summary>
            <ScrollText aria-hidden="true" />
            {open ? 'Hide log' : 'Show log'}
          </summary>
          {/* Not a live region: a screen reader must not read every new log line. */}
          {/* Focusable so keyboard users can scroll it. */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
          <pre ref={ref} className="bench-log__pre" aria-live="off" tabIndex={0} role="region" aria-label="Benchmark log" onScroll={onScroll}>
            {lines.join('\n')}
          </pre>
        </details>
      ) : (
        <p className="bench-log__empty">{active ? 'Log lines will appear here as the benchmark reports them.' : 'This run did not log anything.'}</p>
      )}
    </Panel>
  );
}
