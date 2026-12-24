// Run history: filter by benchmark / model / node / status, sort any column, tick 2–4 runs to compare them.
import { FilterX, Gauge, GitCompareArrows } from 'lucide-react';
import { memo, useCallback, useMemo, useState } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { Badge } from '../../design/components/Badge';
import { Button } from '../../design/components/Button';
import { EmptyState } from '../../design/components/EmptyState';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { Select } from '../../design/components/Select';
import { Table, type Column } from '../../design/components/Table';
import { formatDuration } from '../../lib/format';
import { updateSearchParams } from '../../lib/prefs';
import type { BenchRun, BenchSpec, Problem, RunStatus } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { RowsSkeleton } from '../placeholders';
import { PENDING_PREFIX, runPath } from './hooks';
import { InferenceIdentity } from './InferenceIdentity';
import { runModeFor, workloadFor } from './llmWorkload';
import {
  baselineSummary,
  filterRuns,
  formatDateTime,
  headlineCaption,
  headlineDetail,
  headlineText,
  inferenceCoverageText,
  inferenceClients,
  inferenceModelLabel,
  MAX_COMPARE,
  NO_HISTORY_FILTERS,
  nodesText,
  paramsSummary,
  runDuration,
  safeIsoTime,
  STATUS_LOOK,
  type HistoryFilters,
} from './model';
import { DeltaBadge, RunStatusPill } from './parts';

interface Props {
  runs: readonly BenchRun[];
  specs: readonly BenchSpec[];
  load: { state: 'loading' | 'ready' | 'error'; problem: Problem | null; reload: () => void };
  onFirstBaseline: () => void;
}

const STATUSES: RunStatus[] = ['running', 'queued', 'succeeded', 'failed', 'cancelled'];
const PAGE_SIZES = [10, 20, 50] as const;
const DEFAULT_PAGE_SIZE = 20;

function parseHistoryFilters(search: string): HistoryFilters {
  const params = new URLSearchParams(search);
  const bench = params.get('bench') ?? '';
  const node = params.get('node') ?? '';
  const rawStatus = params.get('status') ?? '';
  const status: RunStatus | '' = STATUSES.includes(rawStatus as RunStatus) ? (rawStatus as RunStatus) : '';
  return { bench, node, status, servedModel: params.get('servedModel') ?? '' };
}

function HistoryDetails({ run, spec }: { run: BenchRun; spec: BenchSpec | undefined }) {
  if (run.bench_id !== 'llm-inference' || run.status !== 'succeeded') {
    return <span className="bench-hist__params">{paramsSummary(spec, run.params, 2)}</span>;
  }
  const concurrency = run.params.concurrency;
  const workload = workloadFor(run.params)?.label ?? (run.params.sweep === true ? 'Sweep' : null);
  const config = [workload, runModeFor(run.params.requests)].filter(Boolean).join(' · ');
  return (
    <span className="bench-hist__inference">
      <InferenceIdentity run={run} />
      {config ? <span className="bench-hist__params">{config}</span> : null}
      {typeof concurrency === 'number' ? <span className="bench-hist__params num">Concurrency {concurrency}</span> : null}
    </span>
  );
}

export const History = memo(function History({ runs, specs, load, onFirstBaseline }: Props) {
  const [selected, setSelected] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [pathname, navigate] = useLocation();
  const search = useSearch();
  const filters = useMemo(() => parseHistoryFilters(search), [search]);
  const regressionPct = useCluster((s) => s.cluster?.settings.regression_pct ?? 5);
  const order = useCluster((s) => s.order);
  const byId = useMemo(() => new Map(specs.map((s) => [s.id, s])), [specs]);
  const shown = useMemo(() => filterRuns(runs, filters), [runs, filters]);
  const filtered = !!(filters.bench || filters.node || filters.status || filters.servedModel);
  const totalPages = Math.max(1, Math.ceil(shown.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const pageRows = useMemo(() => shown.slice(startIndex, startIndex + pageSize), [shown, startIndex, pageSize]);
  const nodes = useMemo(() => {
    const base = [...order, ...runs.flatMap((r) => r.nodes)];
    if (filters.node && !base.includes(filters.node)) base.push(filters.node);
    return [...new Set(base)];
  }, [order, runs, filters.node]);
  const benches = useMemo(() => {
    const base = [...specs.map((s) => s.id), ...runs.map((r) => r.bench_id)];
    if (filters.bench && !base.includes(filters.bench)) base.push(filters.bench);
    return [...new Set(base)];
  }, [specs, runs, filters.bench]);
  const models = useMemo(() => {
    const names = new Set(runs.flatMap(inferenceClients)
      .flatMap((client) => [client.model, client.responseModel]).filter((name): name is string => !!name));
    if (filters.servedModel) names.add(filters.servedModel);
    return [...names].sort();
  }, [runs, filters.servedModel]);
  const nameOf = useCallback((id: string) => byId.get(id)?.name ?? id, [byId]);

  const applyFilters = useCallback(
    (next: HistoryFilters) => {
      setPage(1);
      const nextSearch = updateSearchParams(
        {
          bench: next.bench || null,
          node: next.node || null,
          status: next.status || null,
          servedModel: next.servedModel || null,
        },
        search,
      );
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [navigate, pathname, search],
  );

  // Only visible (currently shown) runs remain in the active selection, so filtered-out runs never mysteriously
  // disable other benchmarks' checkboxes.
  const shownIds = useMemo(() => new Set(shown.map((r) => r.id)), [shown]);
  const sel = useMemo(() => selected.filter((id) => shownIds.has(id)), [selected, shownIds]);
  const selSet = useMemo(() => new Set(sel), [sel]);
  // Only runs of one benchmark compare: once one is ticked, the others' boxes are off.
  const selBench = useMemo(() => shown.find((r) => r.id === sel[0])?.bench_id, [shown, sel]);
  const atLimit = sel.length >= MAX_COMPARE;

  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      const visible = prev.filter((x) => shownIds.has(x));
      if (!on) return visible.filter((x) => x !== id);
      if (visible.includes(id) || visible.length >= MAX_COMPARE) return visible;
      return [...visible, id];
    });
  }, [shownIds]);

  const columns = useMemo<Column<BenchRun>[]>(
    () => [
      {
        id: 'select',
        header: 'Compare',
        width: '4.5rem',
        render: (r) => {
          const checked = selSet.has(r.id);
          const model = inferenceClients(r).filter((c) => c.model).map(inferenceModelLabel).join(', ');
          const wrongBench = !!selBench && r.bench_id !== selBench;
          const maxedOut = !checked && atLimit;
          return (
            <label className="bench-select-wrap">
              <input
                type="checkbox"
                className="bench-select"
                aria-label={`Select ${nameOf(r.bench_id)} run${model ? ` of ${model}` : ''} from ${formatDateTime(r.created_ts)} to compare`}
                title={
                  wrongBench
                    ? `Only ${nameOf(selBench)} runs can be compared with the ones ticked`
                    : maxedOut
                      ? `Compare up to ${MAX_COMPARE} runs at a time`
                      : undefined
                }
                checked={checked}
                disabled={r.status !== 'succeeded' || r.id.startsWith(PENDING_PREFIX) || wrongBench || maxedOut}
                onChange={(e) => { toggle(r.id, e.target.checked); }}
              />
            </label>
          );
        },
      },
      {
        id: 'bench',
        header: 'Benchmark',
        sortValue: (r) => nameOf(r.bench_id),
        render: (r) => (
          <span className="bench-hist__bench">
            <Link href={runPath(r.id)} className="bench-hist__link">{nameOf(r.bench_id)}</Link>
            <HistoryDetails run={r} spec={byId.get(r.bench_id)} />
          </span>
        ),
      },
      { id: 'nodes', header: 'Nodes', sortValue: (r) => r.nodes.join(', '), render: (r) => nodesText(r.bench_id, r.nodes) },
      { id: 'status', header: 'Status', sortValue: (r) => STATUS_LOOK[r.status].label, render: (r) => <RunStatusPill status={r.status} size="sm" variant="inline" /> },
      {
        id: 'result',
        header: 'Headline result',
        align: 'end',
        sortValue: (r) => r.results[0]?.value ?? null,
        render: (r) =>
          r.status === 'succeeded' ? (
            <span className="bench-hist__result" title={headlineDetail(r.results)}>
              <span className="num">{headlineText(r.results)}</span>
              <span className="bench-hist__params">{headlineCaption(r.results)}</span>
              {r.bench_id === 'llm-inference' ? <span className="bench-hist__params num">{inferenceCoverageText(r)}</span> : null}
            </span>
          ) : (
            <span className="t-tertiary">—</span>
          ),
      },
      {
        id: 'baseline',
        header: 'vs baseline',
        align: 'end',
        sortValue: (r) => baselineSummary(r.results, regressionPct)?.pct ?? null,
        render: (r) => {
          if (r.baseline_for) return <Badge tone="accent" size="sm" className="bench-hist__is-baseline">Baseline</Badge>;
          const issue = r.metadata.baseline_issue ?? r.metadata.comparison_issue;
          const delta = baselineSummary(r.results, regressionPct);
          if (typeof issue !== 'string' || !issue) return <DeltaBadge delta={delta} />;
          return (
            <>
              {delta ? <DeltaBadge delta={delta} /> : null}
              <span className="bench-hist__params bench-hist__issue">{issue}</span>
            </>
          );
        },
      },
      {
        id: 'started',
        header: 'Started',
        align: 'end',
        sortValue: (r) => r.started_ts ?? r.created_ts,
        render: (r) => {
          const ts = r.started_ts ?? r.created_ts;
          const iso = safeIsoTime(ts);
          return <time className="num bench-nowrap" dateTime={iso}>{formatDateTime(ts)}</time>;
        },
      },
      { id: 'duration', header: 'Duration', align: 'end', sortValue: (r) => runDuration(r), render: (r) => <span className="num">{formatDuration(runDuration(r))}</span> },
    ],
    [atLimit, byId, nameOf, regressionPct, selBench, selSet, toggle],
  );

  const compare = () => { navigate(`/benchmarks/compare?ids=${sel.map(encodeURIComponent).join(',')}`); };
  const firstSpec = specs.find((s) => s.id === 'gpu-matmul') ?? specs[0];

  let body;
  if (load.state === 'loading' && !runs.length) body = <RowsSkeleton rows={4} />;
  else if (load.state === 'error' && !runs.length)
    body = <ProblemState compact message={load.problem?.message ?? 'Couldn’t load benchmark history'} cause={load.problem?.cause} fix={load.problem?.fix} onRetry={load.reload} />;
  else if (!runs.length)
    body = (
      <EmptyState
        icon={Gauge}
        title="No benchmark runs yet. Run your first baseline."
        action={
          <Button variant="primary" disabled={!firstSpec} onClick={onFirstBaseline}>
            Configure {firstSpec?.name ?? 'benchmark'}…
          </Button>
        }
      >
        A baseline is the run later results are compared against, so a slowdown is flagged as a regression.
      </EmptyState>
    );
  else
    body = (
      <>
        <Table
          caption="Benchmark runs"
          columns={columns}
          rows={pageRows}
          rowKey={(r) => r.id}
          initialSort={{ id: 'started', dir: 'desc' }}
          empty={
            <span className="bench-hist__none">
              No runs match these filters.{' '}
              <Button size="sm" variant="ghost" icon={<FilterX />} onClick={() => { applyFilters(NO_HISTORY_FILTERS); }}>Clear filters</Button>
            </span>
          }
        />
        {shown.length > 10 || totalPages > 1 ? (
          <div className="bench-hist__foot">
            <span className="bench-hist__range">
              Showing {startIndex + 1}–{Math.min(shown.length, startIndex + pageRows.length)} of {shown.length} runs
            </span>
            <div className="bench-hist__pager-wrap">
              <label className="bench-hist__pagesize">
                <span className="t-tertiary">Per page</span>
                <Select
                  size="sm"
                  aria-label="Runs per page"
                  value={String(pageSize)}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    if (Number.isFinite(next) && next > 0) {
                      setPageSize(next);
                      setPage(1);
                    }
                  }}
                >
                  {PAGE_SIZES.map((sz) => <option key={sz} value={sz}>{sz}</option>)}
                </Select>
              </label>
              <nav className="bench-hist__pager" aria-label="Benchmark history pagination">
                <Button size="sm" variant="secondary" disabled={safePage <= 1} onClick={() => { setPage((p) => Math.max(1, p - 1)); }}>
                  Prev
                </Button>
                <span className="bench-hist__page-num num" aria-live="polite">
                  Page {safePage} of {totalPages}
                </span>
                <Button size="sm" variant="secondary" disabled={safePage >= totalPages} onClick={() => { setPage((p) => Math.min(totalPages, p + 1)); }}>
                  Next
                </Button>
              </nav>
            </div>
          </div>
        ) : null}
      </>
    );

  return (
    <Panel
      title="History"
      subtitle={runs.length ? `${shown.length} of ${runs.length} runs${sel.length ? ` · ${sel.length} selected` : ' · tick 2–4 runs to compare them'}` : undefined}
      flush={runs.length > 0}
      className="bench-hist"
      actions={
        runs.length ? (
          <div className="bench-hist__tools">
            <Select size="sm" aria-label="Filter by benchmark" value={filters.bench} onChange={(e) => {
              const bench = e.target.value;
              applyFilters({ ...filters, bench, servedModel: bench && bench !== 'llm-inference' ? '' : filters.servedModel });
            }}>
              <option value="">All benchmarks</option>
              {benches.map((b) => <option key={b} value={b}>{nameOf(b)}</option>)}
            </Select>
            {filters.servedModel || (models.length > 1 && (!filters.bench || filters.bench === 'llm-inference')) ? (
              <Select size="sm" className="bench-hist__model" aria-label="Filter by served model" value={filters.servedModel ?? ''} onChange={(e) => { applyFilters({ ...filters, servedModel: e.target.value }); }}>
                <option value="">All models</option>
                {models.map((model) => <option key={model} value={model}>{model}</option>)}
              </Select>
            ) : null}
            <Select size="sm" aria-label="Filter by node" value={filters.node} onChange={(e) => { applyFilters({ ...filters, node: e.target.value }); }}>
              <option value="">All nodes</option>
              {nodes.map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
            <Select size="sm" aria-label="Filter by status" value={filters.status} onChange={(e) => { applyFilters({ ...filters, status: e.target.value as RunStatus | '' }); }}>
              <option value="">Any status</option>
              {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LOOK[s].label}</option>)}
            </Select>
            {filtered ? <Button size="sm" variant="ghost" icon={<FilterX />} onClick={() => { applyFilters(NO_HISTORY_FILTERS); }}>Clear</Button> : null}
            <Button size="sm" variant={sel.length >= 2 ? 'primary' : 'secondary'} icon={<GitCompareArrows />} disabled={sel.length < 2} onClick={compare}>
              Compare{sel.length ? ` ${sel.length}` : ''}
            </Button>
          </div>
        ) : null
      }
    >
      {body}
    </Panel>
  );
});
