// Telemetry overlaid on a run, one series per node, chosen for the subsystem under test: GPU utilisation,
// temperature, power and SM clock for GPU benchmarks; CPU utilisation and clock for the CPU benchmark; disk
// throughput and busy time for storage; interconnect receive/transmit for the interconnect. While the run is active the
// data comes from the LiveStore (refreshed at most once a second) and the x axis reaches to the expected finish;
// afterwards from the GPU telemetry the console saved with the run, else from the history API.
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ProblemState } from '../../design/components/ProblemState';
import { api, problemOf } from '../../lib/api';
import { formatBitrate, formatFreq, formatPercent, formatTemp, formatWatts } from '../../lib/format';
import { nicHeading, nicModel } from '../../lib/interconnect';
import { gpuKey } from '../../lib/metrics';
import type { BenchRun, BenchSpec, NodeInfo, Problem } from '../../lib/types';
import { serverNow, useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { alignByNode, elapsed, formatBytesRate, isActive, parseRunSeries, projectedTotal, runGpu, type NodeSeries, type SeriesKind } from './model';
import { RunChart, type ChartSeries, type Marker } from './RunChart';

const LEAD_S = 30;
const TelemetryPlot = memo(RunChart);

export interface TelemetryChart {
  id: string;
  title: string | ((nic: string) => string);
  format: (n: number) => string;
  /** Flat metric keys on a node (summed, averaged or maxed into one line per node). */
  keys: (info: NodeInfo | undefined, gpu: number) => string[];
  agg: 'sum' | 'mean' | 'max';
  /** The kind under which the console saves this chart's series with the run (GPU telemetry only). */
  kind?: SeriesKind;
  yMin?: number;
  yMax?: number;
  ySpan?: number;
}

const one = (key: string) => () => [key];
const GPU: readonly TelemetryChart[] = [
  { id: 'gpu.util', kind: 'util', title: 'GPU utilisation', keys: (_, g) => [gpuKey(g, 'util')], agg: 'max', format: (n) => formatPercent(n), yMin: 0, yMax: 100 },
  { id: 'gpu.temp_c', kind: 'temp_c', title: 'GPU temperature', keys: (_, g) => [gpuKey(g, 'temp_c')], agg: 'max', format: formatTemp, ySpan: 8 },
  { id: 'gpu.power_w', kind: 'power_w', title: 'GPU power', keys: (_, g) => [gpuKey(g, 'power_w')], agg: 'max', format: formatWatts, yMin: 0 },
  { id: 'gpu.sm_mhz', kind: 'sm_mhz', title: 'SM clock', keys: (_, g) => [gpuKey(g, 'sm_mhz')], agg: 'max', format: formatFreq, yMin: 0 },
];
const CPU: readonly TelemetryChart[] = [
  { id: 'cpu.util', title: 'CPU utilisation', keys: one('cpu.util'), agg: 'max', format: (n) => formatPercent(n), yMin: 0, yMax: 100 },
  { id: 'cpu.mhz', title: 'CPU clock (mean of cores)', keys: (i) => (i?.cores ?? []).map((c) => `cpu.core${c.id}.mhz`), agg: 'mean', format: formatFreq, yMin: 0 },
];
const disks = (i: NodeInfo | undefined) => (i?.disks ?? []).map((d) => d.name);
const STORAGE: readonly TelemetryChart[] = [
  { id: 'disk.read', title: 'Disk read', keys: (i) => disks(i).map((d) => `disk.${d}.read_bps`), agg: 'sum', format: formatBytesRate, yMin: 0 },
  { id: 'disk.write', title: 'Disk write', keys: (i) => disks(i).map((d) => `disk.${d}.write_bps`), agg: 'sum', format: formatBytesRate, yMin: 0 },
  { id: 'disk.busy', title: 'Disk busy', keys: (i) => disks(i).map((d) => `disk.${d}.busy_pct`), agg: 'max', format: (n) => formatPercent(n), yMin: 0, yMax: 100 },
];
const rails = (i: NodeInfo | undefined) => (i?.net ?? []).filter((n) => n.role === 'interconnect').map((n) => n.name);
const LINK: readonly TelemetryChart[] = [
  { id: 'net.rx', title: (nic) => `${nic} receive (all rails)`, keys: (i) => rails(i).map((n) => `net.${n}.rx_bps`), agg: 'sum', format: formatBitrate, yMin: 0 },
  { id: 'net.tx', title: (nic) => `${nic} transmit (all rails)`, keys: (i) => rails(i).map((n) => `net.${n}.tx_bps`), agg: 'sum', format: formatBitrate, yMin: 0 },
];

/** The overlay for a benchmark's category (GPU charts for GPU-bound benchmarks and when the category is unknown). */
export function telemetryCharts(category: BenchSpec['category'] | undefined): readonly TelemetryChart[] {
  return category === 'cpu' ? CPU : category === 'storage' ? STORAGE : category === 'interconnect' ? LINK : GPU;
}

type Data = { ts: number[]; byKey: Record<string, (number | null)[][]> } | null;
type Infos = (node: string) => NodeInfo | undefined;

type HistoryState =
  | { id: string; status: 'ready'; data: Data }
  | { id: string; status: 'error'; problem: Problem };

/** One value per tick for a chart from the per-key arrays of a node. */
function aggregate(chart: TelemetryChart, keys: readonly string[], cols: Record<string, readonly (number | null)[]>, n: number): (number | null)[] {
  const out = new Array<number | null>(n).fill(null);
  for (let j = 0; j < n; j++) {
    const xs = keys.map((k) => cols[k]?.[j]).filter((v): v is number => v != null && Number.isFinite(v));
    if (!xs.length) continue;
    out[j] = chart.agg === 'sum' ? xs.reduce((a, b) => a + b, 0) : chart.agg === 'mean' ? xs.reduce((a, b) => a + b, 0) / xs.length : Math.max(...xs);
  }
  return out;
}

function nodeSeries(node: string, charts: readonly TelemetryChart[], info: NodeInfo | undefined, gpu: number, ts: number[], cols: Record<string, readonly (number | null)[]>): NodeSeries {
  return { node, ts, values: Object.fromEntries(charts.map((c) => [c.id, aggregate(c, c.keys(info, gpu), cols, ts.length)])) };
}

const allKeys = (charts: readonly TelemetryChart[], info: NodeInfo | undefined, gpu: number) => [...new Set(charts.flatMap((c) => c.keys(info, gpu)))];

function fromLive(run: Pick<BenchRun, 'nodes' | 'gpu_index'>, charts: readonly TelemetryChart[], infos: Infos, from: number): Data {
  const per = run.nodes.map((node) => {
    const gpu = runGpu(run, node) ?? 0;
    const keys = allKeys(charts, infos(node), gpu);
    const w = liveStore.window(node, keys, from);
    return nodeSeries(node, charts, infos(node), gpu, w.ts, Object.fromEntries(keys.map((k, i) => [k, w.values[i] ?? []])));
  });
  return alignByNode(per, charts.map((c) => c.id));
}

/** The GPU telemetry the console saved with the run (null when it has none for these charts). */
function fromSaved(run: BenchRun, charts: readonly TelemetryChart[]): Data {
  if (!charts.every((c) => c.kind)) return null;
  const p = parseRunSeries(run, 'telemetry');
  const per: NodeSeries[] = run.nodes
    .filter((n) => p.byNode[n] && charts.some((c) => c.kind && p.byNode[n]?.[c.kind]))
    .map((node) => ({ node, ts: p.ts[node] ?? [], values: Object.fromEntries(charts.map((c) => [c.id, (c.kind && p.byNode[node]?.[c.kind]) || []])) }));
  return per.length ? alignByNode(per, charts.map((c) => c.id)) : null;
}

/** Start/end rules for every chart of a run. */
export function runMarkers(run: Pick<BenchRun, 'started_ts' | 'finished_ts' | 'status'>): Marker[] {
  const markers: Marker[] = [];
  if (run.started_ts != null) markers.push({ ts: run.started_ts, label: 'Start' });
  if (run.finished_ts != null && run.started_ts != null) markers.push({ ts: run.finished_ts, label: run.status === 'succeeded' ? 'Done' : run.status === 'cancelled' ? 'Cancelled' : 'Stopped' });
  return markers;
}

/** The x range every chart of a run shares. `saved`: the data covers only the run (no lead-in). */
export function runFrame(run: BenchRun, now: number, expected: number, saved: boolean): [number, number] {
  const start = run.started_ts ?? run.created_ts;
  const end = run.finished_ts ?? now;
  if (isActive(run.status)) return [start - LEAD_S, Math.ceil(Math.max(now + 5, start + expected * 1.05) / 10) * 10]; // 10 s steps: no creep
  // Saved series cover the run itself: a 10 % margin each side, so a 5 s run is not a sliver. Live or history data
  // has context around the run: up to LEAD_S each side, but no more than half the run's length (at least 5 s).
  if (saved) {
    const margin = Math.max(2, (end - start) * 0.1);
    return [start - margin, end + margin];
  }
  const lead = Math.min(LEAD_S, Math.max(5, (end - start) * 0.5));
  return [start - lead, end + lead];
}

/** Re-render at most once a second while any involved node streams samples. Pauses while hidden. */
function useLiveTick(nodes: readonly string[], on: boolean): number {
  const [tick, setTick] = useState(0);
  const key = nodes.join('\u0000');
  useEffect(() => {
    if (!on) return;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const wait = 1000 - (performance.now() - last);
      if (wait <= 0) {
        last = performance.now();
        setTick((t) => t + 1);
      } else {
        timer ??= setTimeout(() => {
          timer = null;
          if (typeof document !== 'undefined' && document.hidden) return;
          last = performance.now();
          setTick((t) => t + 1);
        }, wait);
      }
    };
    const offs = key.split('\u0000').filter(Boolean).map((n) => liveStore.subscribeSample(n, bump));
    const clock = setInterval(bump, 1000); // the x axis keeps moving even when a node is quiet
    const onVis = () => {
      if (!document.hidden) bump();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      offs.forEach((o) => { o(); });
      clearInterval(clock);
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [key, on]);
  return tick;
}

const EMPTY_TS: readonly number[] = [];

interface Props {
  run: BenchRun;
  category: BenchSpec['category'] | undefined;
  /** Static duration estimate (used while active to compute projectedTotal on each live tick). */
  estimate?: number | null;
  /** Explicit expected duration (legacy / tests); when omitted, derived from `estimate` while active. */
  expected?: number;
}

export function RunTelemetry({ run, category, estimate = null, expected }: Props) {
  const active = isActive(run.status);
  const start = run.started_ts ?? run.created_ts;
  const charts = telemetryCharts(category);
  // Run snapshots carry fresh arrays and objects even when only stream text changed. Keep the
  // telemetry inputs stable so those messages don't bypass useLiveTick and redraw every plot.
  const selectNodes = useShallow((r: BenchRun) => r.nodes);
  const selectGpus = useShallow((r: BenchRun) => r.gpu_index);
  const nodes = selectNodes(run);
  const gpuIndex = selectGpus(run);
  // Narrow subscription: only re-render if one of this run's nodes changes its NodeInfo.
  const infoList = useCluster(useShallow((s) => run.nodes.map((n) => s.nodes[n]?.info ?? undefined)));
  const hello = useCluster((s) => s.cluster !== null);
  const connStatus = useConnection((s) => s.status);
  const infoByNode = useMemo(() => {
    const map = new Map<string, NodeInfo | undefined>();
    nodes.forEach((n, i) => { map.set(n, infoList[i]); });
    return map;
  }, [nodes, infoList]);
  const infos: Infos = useCallback((n: string) => infoByNode.get(n), [infoByNode]);
  const nic = useMemo(() => nicHeading(nicModel(infoList.flatMap((info) => info?.net ?? []))), [infoList]);

  const tick = useLiveTick(nodes, active);
  const saved = useMemo(() => (active ? null : fromSaved(run, charts)), [active, run, charts]);
  // A run that finished moments ago is still in the live buffer, which is complete at 1 s where history may lag.
  const recent = useMemo(() => (!active && !saved ? fromLive(run, charts, infos, start - LEAD_S) : null), [active, saved, run, charts, infos, start]);
  const inLive = !!recent && recent.ts.length > 0 && (recent.ts[0] ?? Infinity) <= start;
  const [history, setHistory] = useState<HistoryState>({ id: '', status: 'ready', data: null });
  const [retryNonce, setRetryNonce] = useState(0);

  // Finished without saved telemetry for these charts: the console's history for the run's span.
  const needHistory = !active && !saved && !inLive;
  // Wait for WS `hello` only while actively connecting; never hang in an infinite skeleton if offline/disconnected.
  const infoPending = !hello && connStatus === 'connecting' && run.nodes.some((n) => charts.some((c) => !c.keys(infos(n), runGpu(run, n) ?? 0).length));
  const keys = run.nodes.map((n) => allKeys(charts, infos(n), runGpu(run, n) ?? 0).join(',')).join('|');
  const span = `${run.id}|${start}|${run.finished_ts ?? ''}|${charts.map((c) => c.id).join(',')}|${keys}|${retryNonce}`;

  useEffect(() => {
    if (!needHistory || infoPending) return;
    let cancelled = false;
    const to = (run.finished_ts ?? serverNow()) + LEAD_S;
    Promise.all(
      run.nodes.map((node) => {
        const info = infos(node);
        const gpu = runGpu(run, node) ?? 0;
        const nodeKeys = allKeys(charts, info, gpu);
        if (!nodeKeys.length) return Promise.resolve<NodeSeries>({ node, ts: [], values: {} });
        return api.history(node, nodeKeys, start - LEAD_S, to, 600).then((r) => nodeSeries(node, charts, info, gpu, r.ts, r.series));
      }),
    ).then(
      (per) => {
        if (!cancelled) setHistory({ id: span, status: 'ready', data: alignByNode(per, charts.map((c) => c.id), 1) });
      },
      (e: unknown) => {
        if (!cancelled) setHistory({ id: span, status: 'error', problem: problemOf(e, 'load telemetry for this run') });
      },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needHistory, infoPending, span]);

  const liveData = useMemo(
    () => (active && tick >= 0 ? fromLive({ nodes, gpu_index: gpuIndex }, charts, infos, start - LEAD_S) : null),
    [active, nodes, gpuIndex, charts, infos, start, tick],
  );

  const historyError = !active && !saved && !inLive && history.id === span && history.status === 'error' ? history.problem : null;
  const data: Data = active ? liveData : (saved ?? (inLive ? recent : history.id === span && history.status === 'ready' ? history.data : null));
  const loading = !active && !saved && !inLive && history.id !== span;

  const [left, right] = useMemo((): [number, number] => {
    const now = active && tick >= 0 ? serverNow() : (run.finished_ts ?? start);
    const exp = expected ?? (estimate === null ? elapsed(run, now) : projectedTotal(run, now, estimate));
    return runFrame(run, now, exp, !!saved);
  }, [active, run, start, expected, estimate, saved, tick]);

  // The ETA changes on every snapshot, but the axis moves in 10 s steps. Reuse the
  // chart props between steps so stream updates skip the plots and their summaries.
  const xRange = useMemo(() => [left, right] as const, [left, right]);
  const { started_ts, finished_ts, status } = run;
  const markers = useMemo(() => runMarkers({ started_ts, finished_ts, status }), [started_ts, finished_ts, status]);

  const seriesByChart = useMemo<readonly ChartSeries[][]>(
    () => charts.map((t) => nodes.map((n, i) => ({ label: n, values: data?.byKey[t.id]?.[i] ?? EMPTY_TS }))),
    [charts, nodes, data],
  );

  if (historyError) {
    return (
      <ProblemState
        compact
        message={historyError.message}
        cause={historyError.cause}
        fix={historyError.fix}
        onRetry={() => { setRetryNonce((n) => n + 1); }}
      />
    );
  }

  return (
    <div className="bench-telemetry" data-tick={tick}>
      {charts.map((t, idx) => (
        <TelemetryPlot
          key={t.id}
          title={typeof t.title === 'string' ? t.title : t.title(nic)}
          ts={data?.ts ?? EMPTY_TS}
          series={seriesByChart[idx] ?? []}
          format={t.format}
          xRange={xRange}
          markers={markers}
          yMin={t.yMin}
          yMax={t.yMax}
          ySpan={t.ySpan}
          loading={loading}
          emptyText={active ? 'Waiting for samples…' : 'No telemetry was recorded for this run'}
        />
      ))}
    </div>
  );
}
