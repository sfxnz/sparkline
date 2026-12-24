// /benchmarks: what the suite is, any run in progress, the catalog, and the history of runs.
// "?configure=<bench_id>[&from=<run_id>]" opens the configure dialog (Run again, the empty state's first baseline).
import { ArrowRight } from 'lucide-react';
import { useCallback, useMemo, useState, type ComponentProps, type CSSProperties } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { useShallow } from 'zustand/react/shallow';
import { Button } from '../../design/components/Button';
import { Panel } from '../../design/components/Panel';
import { ProblemState } from '../../design/components/ProblemState';
import { Skeleton } from '../../design/components/Skeleton';
import { useNow } from '../../design/useNow';
import { updateSearchParams } from '../../lib/prefs';
import type { BenchRun, BenchSpec, Problem } from '../../lib/types';
import { useBench } from '../../store/bench';
import { serverNow } from '../../store/cluster';
import { Catalog } from './Catalog';
import { ConfigureDialog } from './ConfigureDialog';
import { History } from './History';
import { PENDING_PREFIX, runPath, startRun, useCatalog, useRunList } from './hooks';
import { aboutDuration, eta, isActive, nodesText, runEstimate, type GpuIndex, type ParamValues } from './model';
import { RunStatusPill } from './parts';
import { useInferenceStart } from './useInferenceStart';

type DialogRequest = Pick<ComponentProps<typeof ConfigureDialog>, 'spec' | 'origin' | 'initialParams' | 'initialNodes' | 'initialGpuIndex'> & { key: string | number };

/** Stable signature of history-visible run fields (ignores progress/phase/log_tail/series ticks). */
function historySignature(runs: Record<string, BenchRun>): string {
  return Object.values(runs)
    .filter((r) => !r.id.startsWith(PENDING_PREFIX) || isActive(r.status))
    .sort((a, b) => b.created_ts - a.created_ts)
    .map((r) => `${r.id}:${r.status}:${r.started_ts ?? ''}:${r.finished_ts ?? ''}:${r.baseline_for ? 1 : 0}:${r.results.length}:${r.results[0]?.value ?? ''}`)
    .join('|');
}

export function Home() {
  const { load, reload } = useCatalog({ poll: true });
  const list = useRunList();
  const specs = useMemo(() => (load.state === 'ready' ? load.data : []), [load]);
  const [location, navigate] = useLocation();
  const search = useSearch();
  const q = new URLSearchParams(search);
  const configureId = q.get('configure');
  const fromId = q.get('from');
  const nodeParam = q.get('node');
  const generic = configureId === '1' || configureId === 'true';
  const requested = generic ? q.get('bench') : configureId;
  const [picked, setPicked] = useState<DialogRequest | null>(null);

  // Narrow subscription: only watch the single `?from=` run if present in the URL.
  const from = useBench((s) => (fromId ? s.runs[fromId] : undefined));

  // ?configure=<id>|1[&node=<id>][&from=<run>] opens the dialog as long as it is in the URL; closing drops configure/from.
  // If `from` is requested and the run list is still loading, wait until it settles so ConfigureDialog mounts once
  // with the initial values rather than remounting mid-edit.
  // Only a generic "configure" link can fall back to another test. A server link always names its benchmark.
  const wantedSpec = requested ? specs.find((s) => s.id === requested) : generic
    ? (nodeParam ? specs.find((s) => s.availability[nodeParam] === null) : undefined)
      ?? specs.find((s) => s.id === 'gpu-matmul')
      ?? specs[0]
    : undefined;
  const inference = useInferenceStart(wantedSpec?.id === 'llm-inference' ? q : null, from, list.state === 'loading');
  const waitingForFrom = !!fromId && !from && list.state === 'loading';
  const unavailable = load.state === 'ready' && !!requested && !wantedSpec;
  const dialog: DialogRequest | null = picked ??
    (wantedSpec && !waitingForFrom && !inference.waiting && !inference.problem ? {
      spec: wantedSpec,
      key: `url:${wantedSpec.id}|${search}`,
      origin: inference.origin,
      initialParams: inference.params ?? (from?.bench_id === wantedSpec.id ? from.params : undefined),
      initialNodes: inference.nodes ?? from?.nodes ?? (nodeParam ? [nodeParam] : undefined),
      initialGpuIndex: from?.gpu_index,
    } : null);

  const closeDialog = () => {
    setPicked(null);
    if (configureId) {
      const nextSearch = updateSearchParams({
        configure: null, from: null, validation: null, validateNode: null, serve: null, host: null, port: null, model: null,
      }, search);
      navigate(`${location}${nextSearch}`, { replace: true });
    }
  };

  const open = useCallback((spec: BenchSpec) => {
    setPicked({ spec, key: Date.now() });
  }, []);

  const run = (spec: BenchSpec, nodes: string[], params: ParamValues, gpuIndex: GpuIndex) => {
    const pendingId = startRun(spec, nodes, params, gpuIndex, (pid, created) => {
      // Still looking at the placeholder: move to the real run without a history entry.
      if (window.location.pathname === runPath(pid)) navigate(runPath(created.id), { replace: true });
    });
    navigate(runPath(pendingId));
  };

  const onFirstBaseline = useCallback(() => {
    const spec = specs.find((s) => s.id === 'gpu-matmul') ?? specs[0];
    if (spec) open(spec);
  }, [specs, open]);

  return (
    <div className="view bench-home">
      <h1 className="visually-hidden">Benchmarks</h1>
      <header className="bench-intro">
        <p className="bench-intro__text">
          Whitelisted, parameter-checked benchmarks for the cluster. Each one says how long it takes and how hard it
          pushes the hardware, asks before it starts, shows live telemetry while it runs, and saves its results with
          driver, CUDA, clocks and temperatures so later runs can be compared against a baseline.
        </p>
        <div className="bench-coding-links">
          <Link className="btn btn--secondary btn--sm" href="/fit">Plan coding agents</Link>
          <Link className="btn btn--secondary btn--sm" href="/benchmarks/coding">Test coding agents</Link>
        </div>
      </header>

      {inference.waiting ? <p role="status">Loading the original inference configuration…</p> : null}
      {unavailable || inference.problem ? (
        <ProblemState
          message={inference.problem?.message ?? (requested === 'llm-inference' ? 'LLM inference is unavailable' : 'This benchmark is unavailable')}
          cause={inference.problem?.cause ?? 'This console does not list the requested benchmark.'}
          fix={inference.problem?.fix ?? 'Check that the console and agents are up to date.'}
          footnote={<Button size="sm" onClick={closeDialog}>Dismiss</Button>}
          announce
          as="h2"
        />
      ) : null}

      <ActiveRunsSection specs={specs} />

      {load.state === 'loading' ? (
        <CatalogSkeleton />
      ) : load.state === 'error' ? (
        <Panel label="Benchmark catalog">
          <ProblemState message={load.problem.message} cause={load.problem.cause} fix={load.problem.fix} onRetry={reload} as="h2" />
        </Panel>
      ) : (
        <CatalogSection specs={load.data} onConfigure={open} />
      )}

      <HistorySection specs={specs} load={list} onFirstBaseline={onFirstBaseline} />

      {dialog ? (
        <ConfigureDialog
          key={dialog.key}
          spec={dialog.spec}
          open
          origin={dialog.origin}
          initialParams={dialog.initialParams}
          initialNodes={dialog.initialNodes}
          initialGpuIndex={dialog.initialGpuIndex}
          onClose={closeDialog}
          onRun={(nodes, params, gpuIndex) => {
            setPicked(null);
            run(dialog.spec, nodes, params, gpuIndex); // navigating to the run also drops any ?configure= query
          }}
        />
      ) : null}
    </div>
  );
}

/** Isolated active-runs subscription so live progress ticks never re-render Catalog or History. */
function ActiveRunsSection({ specs }: { specs: readonly BenchSpec[] }) {
  const active = useBench(
    useShallow((s) =>
      Object.values(s.runs)
        .filter((r) => isActive(r.status))
        .sort((a, b) => b.created_ts - a.created_ts),
    ),
  );
  if (!active.length) return null;
  return <ActiveRuns runs={active} specs={specs} />;
}

function visibleHistoryRuns(sig: string): BenchRun[] {
  if (!sig) return [];
  return Object.values(useBench.getState().runs)
    .filter((r) => !r.id.startsWith(PENDING_PREFIX) || isActive(r.status))
    .sort((a, b) => b.created_ts - a.created_ts);
}

/** Subscribes only to non-progress changes in latest runs so Catalog does 0 renders on live progress ticks. */
function CatalogSection({ specs, onConfigure }: { specs: readonly BenchSpec[]; onConfigure: (spec: BenchSpec) => void }) {
  const sig = useBench((s) => historySignature(s.runs));
  const latest = useMemo(() => {
    const out: Record<string, BenchRun | undefined> = {};
    for (const r of visibleHistoryRuns(sig)) out[r.bench_id] ??= r;
    return out;
  }, [sig]);
  return <Catalog specs={specs} latest={latest} onConfigure={onConfigure} />;
}

/** Subscribes only to history-visible run changes (excluding failed optimistic pending- placeholders). */
function HistorySection({
  specs,
  load,
  onFirstBaseline,
}: {
  specs: readonly BenchSpec[];
  load: { state: 'loading' | 'ready' | 'error'; problem: Problem | null; reload: () => void };
  onFirstBaseline: () => void;
}) {
  const sig = useBench((s) => historySignature(s.runs));
  const runs = useMemo(() => visibleHistoryRuns(sig), [sig]);
  return <History runs={runs} specs={specs} load={load} onFirstBaseline={onFirstBaseline} />;
}

function ActiveRuns({ runs, specs }: { runs: BenchRun[]; specs: readonly BenchSpec[] }) {
  useNow(1000, true); // elapsed / ETA tick (only mounted while active runs exist)
  return (
    <ul className="bench-active" aria-label="Runs in progress">
      {runs.map((r) => {
        const spec = specs.find((s) => s.id === r.bench_id);
        const left = runEstimate(r, spec) === null ? null : eta(r, serverNow(), spec?.est_duration_s ?? 60);
        return (
          <li key={r.id}>
            <Link href={runPath(r.id)} className="bench-active__item material-regular">
              <RunStatusPill status={r.status} size="sm" />
              <span className="bench-active__name">{spec?.name ?? r.bench_id}</span>
              <span className="bench-active__where">on {nodesText(r.bench_id, r.nodes)}</span>
              <span className="bench-active__bar" aria-hidden="true"><span style={{ transform: `scaleX(${Math.min(1, Math.max(0, r.progress))})` }} /></span>
              <span className="bench-active__pct num">{Math.round(r.progress * 100)}%</span>
              <span className="bench-active__eta num">{left !== null ? `${aboutDuration(left).replace('≈ ', '')} left` : ''}</span>
              <ArrowRight className="bench-active__go" aria-hidden="true" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function CatalogSkeleton() {
  return (
    <div className="bench-catalog" aria-busy="true" aria-label="Loading the benchmark catalog">
      {[3, 2, 2].map((n, g) => (
        <section key={g} className="bench-group" style={{ '--n': n } as CSSProperties}>
          <Skeleton width={90} height={11} />
          <ul className="bench-group__cards">
            {Array.from({ length: n }, (_, i) => (
              <li key={i}>
                <div className="bench-card material-regular bench-card--skeleton">
                  <div className="bench-card__head"><Skeleton width={36} height={36} radius={10} /><div className="bench-card__titles"><Skeleton width="60%" height={15} /><Skeleton width="40%" height={11} /></div></div>
                  <Skeleton height={12} /><Skeleton width="80%" height={12} />
                  <Skeleton width="70%" height={22} radius={11} />
                  <Skeleton width="50%" height={12} /><Skeleton width="50%" height={12} />
                  <div className="bench-card__foot"><Skeleton width={90} height={12} /><Skeleton width={96} height={26} radius={8} /></div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
