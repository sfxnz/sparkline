// /benchmarks/compare?ids=a,b,c — runs side by side: a column per run (date, driver, params), a row per metric with
// its value and delta against the first run. Only comparable measurements get regression flags.
import { GitCompareArrows } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearch } from 'wouter';
import { Banner } from '../../design/components/Banner';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { ApiError, benchApi, problemOf } from '../../lib/api';
import { andList } from '../../lib/format';
import type { BenchCompare, BenchSpec } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { RowsSkeleton } from '../placeholders';
import { ComparisonCapacity, ComparisonContext, ComparisonTargets } from './CompareCapacity';
import { runPath, useCatalog, type Load } from './hooks';
import { InferenceIdentity } from './InferenceIdentity';
import { runModeFor, workloadFor } from './llmWorkload';
import {
  compareMatrix,
  comparisonContext,
  formatDateTime,
  inferenceClients,
  inferenceCoverageText,
  paramText,
  parseCompareIds,
  runFacts,
  valueWithUnit,
} from './model';
import { BackLink, BetterHint, DeltaBadge, RunStatusPill } from './parts';
import { useCapacityEditor } from './streams/capacityTargets';

export function Compare() {
  const search = useSearch();
  const ids = useMemo(() => parseCompareIds(search), [search]);
  const idsKey = ids.join(',');
  const [load, setLoad] = useState<{ key: string; value: Load<BenchCompare>; missingIds?: string[] }>({ key: '', value: { state: 'loading' } });
  const [nonce, setNonce] = useState(0);
  const catalog = useCatalog({ poll: false }).load;
  const specs = catalog.state === 'ready' ? catalog.data : [];
  const regressionPct = useCluster((s) => s.cluster?.settings.regression_pct ?? 5);

  useEffect(() => {
    if (ids.length < 2) return;
    let cancelled = false;
    benchApi.compare(ids).then(
      (data) => { if (!cancelled) setLoad({ key: idsKey, value: { state: 'ready', data } }); },
      (e: unknown) => {
        if (cancelled) return;
        const problem = problemOf(e, 'compare these runs');
        if (!(e instanceof ApiError && e.status === 404)) {
          setLoad({ key: idsKey, value: { state: 'error', problem } });
          return;
        }
        // Some ids no longer exist: find which, so the rest can still be compared.
        void Promise.all(ids.map((id) => benchApi.run(id).then(() => null, (err: unknown) => (err instanceof ApiError && err.status === 404 ? id : null)))).then((gone) => {
          if (!cancelled) setLoad({ key: idsKey, value: { state: 'error', problem }, missingIds: gone.filter((x): x is string => x !== null) });
        });
      },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, nonce]);

  if (ids.length < 2) {
    return (
      <div className="view">
        <h1 className="visually-hidden">Compare benchmark runs</h1>
        <BackLink />
        <Panel label="Compare runs">
          <EmptyState icon={GitCompareArrows} title="Pick two to four runs to compare" action={<Link href="/benchmarks" className="btn btn--secondary btn--md">Open history</Link>}>
            Tick runs in the history table, then choose Compare.
          </EmptyState>
        </Panel>
      </div>
    );
  }

  const value = load.key === idsKey ? load.value : ({ state: 'loading' } as const);
  const missingIds = load.key === idsKey ? (load.missingIds ?? []) : [];
  const remaining = ids.filter((id) => !missingIds.includes(id));

  const retry = () => {
    setLoad({ key: '', value: { state: 'loading' } });
    setNonce((n) => n + 1);
  };

  return (
    <div className="view bench-compare">
      <BackLink />
      <h1 className="t-title1">Compare {ids.length} runs</h1>
      {value.state === 'loading' ? (
        <Panel title="Results" busy><RowsSkeleton rows={5} /></Panel>
      ) : value.state === 'error' && missingIds.length ? (
        <Panel label="Compare runs">
          <ProblemState
            message={missingIds.length === 1 ? `Run ${missingIds[0] ?? ''} no longer exists` : `${missingIds.length} of these runs no longer exist`}
            cause={`It may have been deleted: ${missingIds.join(', ')}.`}
            fix={remaining.length >= 2 ? 'Compare the remaining runs, or pick others in the history.' : 'Pick other runs in the history.'}
            footnote={
              <span className="bench-compare__ways">
                {remaining.length >= 2 ? <Link href={`/benchmarks/compare?ids=${remaining.map(encodeURIComponent).join(',')}`} className="btn btn--primary btn--md">Compare the remaining {remaining.length} runs</Link> : null}
                <Link href="/benchmarks" className="btn btn--secondary btn--md">Open history</Link>
              </span>
            }
            as="h2"
          />
        </Panel>
      ) : value.state === 'error' ? (
        <Panel label="Compare runs">
          <ProblemState message={value.problem.message} cause={value.problem.cause} fix={value.problem.fix} onRetry={retry} as="h2" />
        </Panel>
      ) : (
        <Matrix data={value.data} specs={specs} regressionPct={regressionPct} />
      )}
    </div>
  );
}

function Matrix({ data, specs, regressionPct }: { data: BenchCompare; specs: readonly BenchSpec[]; regressionPct: number }) {
  const editor = useCapacityEditor();
  const context = comparisonContext(data);
  const rows = compareMatrix(data, regressionPct, context);
  const { mixed, differ, issues, comparable } = context;
  const sweep = !mixed && data.runs.some((r) => r.bench_id === 'llm-inference' && r.params.sweep === true && r.params.concurrency !== 1);
  const specOf = (id: string) => specs.find((s) => s.id === id);
  const multiNode = new Set(rows.map((r) => r.node_id)).size > 1;
  // Each parameter's label from whichever run's own benchmark has it.
  const labelOf = (name: string) => data.runs.map((r) => specOf(r.bench_id)?.params.find((p) => p.name === name)?.label).find(Boolean) ?? name.replaceAll('_', ' ');
  const names = [...new Set(data.runs.map((r) => specOf(r.bench_id)?.name ?? r.bench_id))];
  const changes = differ.filter((key) => key !== 'parameters').map(labelOf);
  const explanation = changes.length
    ? `Settings that changed include ${andList(changes)}.`
    : differ.length && !issues.length ? 'These runs used different configurations.' : '';

  return (
    <>
      {mixed ? (
        <Banner
          tone="warn"
          title="Different benchmarks"
          text={`These runs cover ${names.join(', ')}. Compare runs of one benchmark to see changes.`}
        />
      ) : !comparable ? (
        <Banner
          tone="stale"
          title="Compare results without regression flags"
          text={[...issues, explanation, 'For regression checks, repeat the same workload and configuration with complete results.'].filter(Boolean).join(' ')}
        />
      ) : null}
      <Panel title="Side by side" subtitle={mixed ? 'Values only' : !comparable ? 'Changes relative to the first run · for reference only' : `Deltas are against the first run · regression beyond ${regressionPct}%`} flush>
        {sweep && data.runs.some((run) => run.params.sweep === true && data.inference_levels?.[run.id]) ? <ComparisonTargets editor={editor} /> : null}
        {/* Focusable so keyboard users can scroll a wide comparison sideways. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
        <div className="table-wrap bench-cmp__wrap" role="region" aria-label="Comparison table, scrolls sideways" tabIndex={0}>
          <table className="table bench-cmp">
            <caption className="visually-hidden">Benchmark results compared across {data.runs.length} runs{mixed ? '' : ', deltas against the first run'}</caption>
            <thead>
              <tr>
                <th scope="col" className="bench-cmp__corner">Metric</th>
                {data.runs.map((r, i) => {
                  const spec = specOf(r.bench_id);
                  const f = runFacts(r);
                  const inference = r.bench_id === 'llm-inference';
                  const coverage = inferenceCoverageText(r);
                  const setup = inference ? [workloadFor(r.params)?.label, runModeFor(r.params.requests)].filter(Boolean).join(' · ') : '';
                  const keys = spec ? spec.params.map((p) => p.name) : Object.keys(r.params);
                  return (
                    <th key={r.id} scope="col" className="bench-cmp__run">
                      <span className="bench-cmp__ref">{i === 0 ? 'Reference' : `Run ${i + 1}`}</span>
                      <Link href={runPath(r.id)} className="bench-cmp__name">{spec?.name ?? r.bench_id}</Link>
                      {inference ? (
                        <>
                          <InferenceIdentity run={r} />
                          {setup ? <span className="bench-cmp__meta">{setup}</span> : null}
                          <span className="bench-cmp__meta num">{coverage ?? 'Request coverage unavailable'}</span>
                          {r.results.some((m) => m.extras.completion_tokens_source === 'estimate') ? <span className="bench-cmp__meta">Estimated output token counts</span> : null}
                        </>
                      ) : null}
                      <span className="bench-cmp__meta num">{formatDateTime(r.started_ts ?? r.created_ts)}</span>
                      <span className="bench-cmp__meta">{r.nodes.join(', ')}{f.driver ? ` · driver ${f.driver}` : ''}{f.cuda ? ` · CUDA ${f.cuda}` : ''}</span>
                      <span className="bench-cmp__params">
                        {keys.map((key) => {
                          // Keep a requested model only when it differs from what the endpoints reported.
                          if (inference && key === 'model' && (!r.params.model || inferenceClients(r).every((c) => c.model === r.params.model))) return null;
                          const p = spec?.params.find((item) => item.name === key);
                          return (
                            <span key={key} className={!mixed && differ.includes(key) ? 'is-diff' : undefined}>
                              {p?.label ?? key} {paramText(p, r.params[key])}
                            </span>
                          );
                        })}
                      </span>
                      {r.status !== 'succeeded' ? <RunStatusPill status={r.status} size="sm" variant="inline" /> : null}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sweep ? <ComparisonCapacity data={data} targets={editor.targets} /> : null}
              {!mixed ? <ComparisonContext data={data} /> : null}
              {rows.length ? (
                rows.map((row) => (
                  <tr key={row.key}>
                    <th scope="row" className="bench-cmp__metric">
                      <span>{row.label}{multiNode && row.node_id ? <span className="t-tertiary"> · {row.node_id}</span> : null}</span>
                      <BetterHint better={row.better} />
                    </th>
                    {row.cells.map((cell) => (
                      <td key={cell.runId} className="bench-cmp__cell">
                        <span className="num bench-cmp__value">{valueWithUnit(cell.value, row.unit)}</span>
                        {cell.delta ? comparable
                          ? <DeltaBadge delta={cell.delta} />
                          : <span className="bench-delta num">{cell.delta.text}</span> : null}
                      </td>
                    ))}
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={data.runs.length + 1} className="table__empty">These runs have no results in common.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}
