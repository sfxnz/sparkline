// Chromeless standalone benchmark card route (/benchmarks/runs/:id/card) for clean browser viewing and
// automated headless screenshots. Supports ?theme=dark|light and ?node=<id>, calls only bench_token-safe
// endpoints (/api/v1/bench/runs/:id and /api/v1/bench/catalog), and sets data-card-ready="true" once
// data and webfonts are ready.
import { useEffect, useMemo, useState } from 'react';
import { useRoute, useSearch } from 'wouter';
import { useThemeVersion } from '../../charts/theme';
import { ProblemState } from '../../design/components/ProblemState';
import { Skeleton } from '../../design/components/Skeleton';
import { benchApi, problemOf } from '../../lib/api';
import type { BenchRun, BenchSpec, Problem } from '../../lib/types';
import { useBench } from '../../store/bench';
import { useCluster } from '../../store/cluster';
import { BenchmarkLadderCard } from './BenchmarkLadderCard';
import { extractLadderCard, isLadderBench } from './ladderModel';
import { drawShareCard, shareCardDimensions } from './ShareCard';
import { shareClient, shareSummary } from './shareSummary';
import { DEFAULT_CAPACITY_TARGETS } from './streams/capacityTargets';
import './ladder.css';

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export default function BenchmarkCardPage() {
  const [, params] = useRoute<{ id: string }>('/benchmarks/runs/:id/card');
  const search = useSearch();
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const id = params?.id ? decodeId(params.id) : '';
  const themeParam = query.get('theme');
  const themeOverride = themeParam === 'dark' || themeParam === 'light' ? themeParam : null;
  const nodeParam = query.get('node') ?? undefined;

  const liveRun = useBench((s) => (id ? s.runs[id] : undefined));
  const [fetched, setFetched] = useState<{ id: string; run: BenchRun | null; problem: Problem | null } | null>(null);
  const [catalogSpecs, setCatalogSpecs] = useState<BenchSpec[]>([]);
  const [readyKey, setReadyKey] = useState<string | null>(null);

  // Temporarily override document theme for deterministic ?theme=dark|light screenshots without touching prefs.
  useEffect(() => {
    if (!themeOverride) return;
    const root = document.documentElement;
    const prev = root.dataset.theme;
    root.dataset.theme = themeOverride;
    return () => {
      if (prev === undefined) delete root.dataset.theme;
      else root.dataset.theme = prev;
    };
  }, [themeOverride]);

  useEffect(() => {
    if (!id) return;
    const ctrl = new AbortController();
    void benchApi.run(id, ctrl.signal).then(
      (r) => {
        if (ctrl.signal.aborted) return;
        setFetched({ id, run: r, problem: null });
        useBench.getState().upsert(r);
      },
      (err: unknown) => {
        if (ctrl.signal.aborted) return;
        setFetched({ id, run: null, problem: problemOf(err, 'load this benchmark run') });
      },
    );
    void benchApi.catalog(ctrl.signal).then(
      (specs) => {
        if (ctrl.signal.aborted) return;
        if (specs.length) setCatalogSpecs(specs);
      },
      () => undefined,
    );
    return () => { ctrl.abort(); };
  }, [id]);

  const fetchedRun = fetched?.id === id ? fetched.run : null;
  const problem = fetched?.id === id ? fetched.problem : null;
  const run = liveRun ?? fetchedRun;
  const resolvedSpec = useMemo(
    () => (run ? catalogSpecs.find((s) => s.id === run.bench_id) : undefined),
    [catalogSpecs, run],
  );
  const expectedReadyKey = run ? `${run.id}|${themeOverride ?? ''}` : null;
  const fontsLoaded = expectedReadyKey !== null && readyKey === expectedReadyKey;

  // Wait for webfonts + one animation frame so screenshot capture never races font swap or layout.
  useEffect(() => {
    if (!expectedReadyKey) return;
    let cancelled = false;
    let raf = 0;
    const readyPromise = typeof document !== 'undefined' && 'fonts' in document
      ? Promise.resolve(document.fonts.ready).catch(() => undefined)
      : Promise.resolve();
    void readyPromise.then(() => {
      if (cancelled) return;
      raf = requestAnimationFrame(() => {
        if (!cancelled) setReadyKey(expectedReadyKey);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [expectedReadyKey]);

  const ladderCard = useMemo(
    () => (run && isLadderBench(run.bench_id) ? extractLadderCard(run, resolvedSpec, nodeParam) : null),
    [run, resolvedSpec, nodeParam],
  );

  if (problem && !run) {
    return (
      <main className="bench-card-page">
        <div className="bench-card-page__wrap">
          <ProblemState
            message={problem.message}
            cause={problem.cause}
            fix={problem.fix}
            as="h1"
          />
        </div>
      </main>
    );
  }

  if (!run) {
    return (
      <main className="bench-card-page" aria-busy="true">
        <div className="bench-card-page__wrap">
          <Skeleton height={420} radius={22} />
        </div>
      </main>
    );
  }

  if (ladderCard) {
    return (
      <main className="bench-card-page">
        <BenchmarkLadderCard card={ladderCard} standalone ready={fontsLoaded} />
      </main>
    );
  }

  return (
    <main className="bench-card-page">
      <FallbackCanvasCard run={run} spec={resolvedSpec} node={nodeParam} fontsLoaded={fontsLoaded} themeOverride={themeOverride} />
    </main>
  );
}

function FallbackCanvasCard({
  run: original,
  spec,
  node,
  fontsLoaded,
  themeOverride,
}: {
  run: BenchRun;
  spec: BenchSpec | undefined;
  node: string | undefined;
  fontsLoaded: boolean;
  themeOverride: 'dark' | 'light' | null;
}) {
  const theme = useThemeVersion();
  const settingPct = useCluster((s) => s.cluster?.settings.regression_pct ?? 5);
  const regressionPct = typeof original.metadata.regression_pct === 'number' ? original.metadata.regression_pct : settingPct;
  const client = node && original.nodes.includes(node) ? node : (original.nodes[0] ?? '');
  const run = useMemo(() => shareClient(original, client), [original, client]);
  const summary = useMemo(() => shareSummary(run, spec, DEFAULT_CAPACITY_TARGETS), [run, spec]);
  const dims = useMemo(() => shareCardDimensions(run, spec, summary), [run, spec, summary]);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!fontsLoaded) return;
    let cancelled = false;
    const canvas = document.createElement('canvas');
    if (!drawShareCard(canvas, run, spec, regressionPct, summary)) return;
    canvas.toBlob((blob) => {
      if (cancelled || !blob) return;
      setUrl(URL.createObjectURL(blob));
    }, 'image/png');
    return () => { cancelled = true; };
  }, [run, spec, regressionPct, summary, fontsLoaded, theme, themeOverride]);

  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  return (
    <div className="bench-card-page__wrap" data-card-ready={url ? 'true' : 'false'}>
      {url ? (
        <img
          className="bench-card-page__img"
          src={url}
          width={dims.width}
          height={dims.height}
          alt={`Sparkline share card: ${summary.text}.`}
        />
      ) : (
        <Skeleton height={dims.height} radius={24} />
      )}
    </div>
  );
}
