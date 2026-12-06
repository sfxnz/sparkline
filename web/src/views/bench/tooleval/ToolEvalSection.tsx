// The tool-eval run's evaluation, the hero of its run page: while it runs, the score so far, the scenario running now
// and the board of every scenario; afterwards, the score with its rating, the score per category and every
// scenario's verdict, criteria and trace. Reads run.node_states[node].live/detail (null for runs without them).
import { useMemo, useState } from 'react';
import { Panel } from '../../../design/components/Panel';
import { SegmentedControl } from '../../../design/components/SegmentedControl';
import type { BenchRun, BenchSpec } from '../../../lib/types';
import { useBench } from '../../../store/bench';
import { isActive, modelledNodes } from '../model';
import { LiveView, WaitingView } from './Live';
import { evalNodes, mergeTrialSnapshots, subtitle, viewKind, type NodeEval } from './model';
import { ScenarioDialog, ScenariosPanel } from './Scenarios';
import { CategoryPanel, DoneView, StoppedView } from './Summary';

type NodeSnapshots = Record<string, Record<string, Record<number, unknown>>>;

/** Idempotent WeakMap-backed per-trial snapshot accumulator (StrictMode-safe, zero setState). */
function createTrialFolder() {
  const cache = new WeakMap<BenchRun, NodeSnapshots>();
  let currentRunId = '';
  let latest: NodeSnapshots = {};
  return (run: BenchRun): NodeSnapshots => {
    const hit = cache.get(run);
    if (hit) return hit;
    if (run.id !== currentRunId) {
      currentRunId = run.id;
      latest = {};
    }
    if (!run.node_states) {
      cache.set(run, latest);
      return latest;
    }
    let next = latest;
    for (const [nodeId, st] of Object.entries(run.node_states)) {
      const detail = st.detail;
      if (!detail) continue;
      const liveTrial = st.live && typeof st.live === 'object' && 'trial' in st.live && typeof (st.live as { trial?: unknown }).trial === 'number'
        ? Math.max(1, Math.floor((st.live as { trial: number }).trial))
        : 1;
      for (const [key, val] of Object.entries(detail)) {
        if (!key.startsWith('te:') || typeof val !== 'object' || val === null || Array.isArray(val)) continue;
        const rec = val as { id?: unknown; history?: unknown };
        const scenId = typeof rec.id === 'string' && rec.id ? rec.id : key.slice(3);
        if (!scenId) continue;
        const histLen = Array.isArray(rec.history) ? rec.history.length : 0;
        const trial = histLen >= 1 ? histLen : liveTrial;
        if (next[nodeId]?.[scenId]?.[trial] === val) continue;
        if (next === latest) next = { ...latest };
        const byNode = next[nodeId] ? { ...next[nodeId] } : {};
        const byScen = byNode[scenId] ? { ...byNode[scenId] } : {};
        byScen[trial] = val;
        byNode[scenId] = byScen;
        next[nodeId] = byNode;
      }
    }
    latest = next;
    cache.set(run, latest);
    return latest;
  };
}

const TITLE = 'Tool-calling evaluation';

const param = (run: BenchRun, name: string): unknown => run.params[name];

/** "tool-eval-bench 2.8.0 · Standard 69 · 8 trials · seed 42 · thinking on · Qwen3-8B" from whatever this run has. */
function headline(run: BenchRun, ev: NodeEval | undefined): string {
  const s = ev?.summary;
  const l = ev?.live;
  const suite = s?.suite || l?.suite || (typeof param(run, 'suite') === 'string' ? String(param(run, 'suite')) : '');
  const thinking = s?.thinking ?? l?.thinking ?? (typeof param(run, 'thinking') === 'boolean' ? Boolean(param(run, 'thinking')) : null);
  const model = s?.model || l?.model || (typeof param(run, 'model') === 'string' ? String(param(run, 'model')) : '');
  const trials = s?.trials ?? l?.trials ?? (typeof param(run, 'trials') === 'number' ? Number(param(run, 'trials')) : 1);
  // The seed param is a string ("" for none); the payload's is a number or null.
  const seed = s?.seed ?? l?.seed ?? (typeof param(run, 'seed') === 'string' ? String(param(run, 'seed')) : '');
  return subtitle({ version: s?.version || l?.version || '', suite, total: l?.total ?? 0, thinking, model, trials, seed: String(seed) });
}

export function ToolEvalSection({ run, spec }: { run: BenchRun; spec: BenchSpec | undefined }) {
  const storeSnapshots = useBench((s) => s.trialSnapshots[run.id]);
  const [foldTrials] = useState(createTrialFolder);
  const localSnapshots = useMemo(() => foldTrials(run), [foldTrials, run]);
  // Only nodes with something to show: one that failed before finishing a scenario must not hide the others.
  const evals = useMemo(() => {
    const base = evalNodes(run).filter((e) => viewKind(run.status, e) !== null);
    return base.map((e) => {
      const fromStore = storeSnapshots?.[e.node];
      const fromLocal = localSnapshots[e.node];
      if (!fromStore && !fromLocal) return e;
      const mergedObserved: Record<string, Record<number, unknown>> = { ...(fromLocal ?? {}) };
      if (fromStore) {
        for (const [scenId, trials] of Object.entries(fromStore)) {
          mergedObserved[scenId] = { ...(mergedObserved[scenId] ?? {}), ...trials };
        }
      }
      return { ...e, records: mergeTrialSnapshots(e.records, mergedObserved) };
    });
  }, [run, storeSnapshots, localSnapshots]);
  const [node, setNode] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const active = isActive(run.status);

  // The count-up and the spoken result play only for a run seen running here, not for one opened afterwards.
  // Runs move monotonically queued -> running -> terminal, so active on mount is exact without effects.
  const [sawRunning] = useState(active);

  const ev = evals.find((e) => e.node === node) ?? evals[0];
  if (!ev) {
    if (!active) return null;
    const url = param(run, 'base_url');
    const fallback = spec?.params.find((p) => p.name === 'base_url')?.default;
    const endpoint = typeof url === 'string' && url ? url : typeof fallback === 'string' && fallback ? fallback : 'the endpoint';
    return (
      <Panel title={TITLE} subtitle={headline(run, undefined)} busy>
        <WaitingView run={run} endpoint={endpoint} />
      </Panel>
    );
  }
  const kind = viewKind(run.status, ev);

  const picker =
    evals.length > 1 ? (
      <SegmentedControl
        size="sm"
        label="Node"
        value={ev.node}
        onChange={(n) => {
          setNode(n);
          setOpenId(null);
        }}
        options={evals.map((e) => ({ value: e.node, label: e.node }))}
      />
    ) : undefined;
  const modelled = modelledNodes({ nodes: [ev.node], node_states: run.node_states });
  // First in every branch, so an open dialog survives the run moving from live to done or stopped.
  const dialog = <ScenarioDialog record={ev.records.find((r) => r.id === openId) ?? null} modelled={modelled} onClose={() => { setOpenId(null); }} />;
  const sub = headline(run, ev);

  if (kind === 'live') {
    return (
      <>
        {dialog}
        <Panel title={TITLE} subtitle={sub} actions={picker} busy={!ev.live}>
          {/* Keyed per node: a milestone already passed on one node is never announced again on another. */}
          {ev.live ? <LiveView key={ev.node} ev={ev} live={ev.live} onOpen={setOpenId} /> : <WaitingView run={run} endpoint="the endpoint" message="Waiting for the next update…" />}
        </Panel>
      </>
    );
  }
  if (kind === 'done' && ev.summary) {
    return (
      <>
        {dialog}
        <Panel title={TITLE} subtitle={sub} actions={picker}>
          <DoneView run={run} ev={ev} summary={ev.summary} countUp={sawRunning && run.status === 'succeeded'} />
        </Panel>
        <CategoryPanel summary={ev.summary} />
        <ScenariosPanel
          key={ev.node}
          records={ev.records}
          total={ev.records.length}
          trials={ev.summary.trials}
          flaky={ev.summary.trialStats?.flaky}
          never={ev.summary.trialStats?.never}
          onOpen={setOpenId}
        />
      </>
    );
  }
  return (
    <>
      {dialog}
      <Panel title={TITLE} subtitle={sub} actions={picker}>
        <StoppedView run={run} ev={ev} onOpen={setOpenId} />
      </Panel>
      {ev.records.length ? <ScenariosPanel key={ev.node} records={ev.records} total={Math.max(ev.live?.total ?? 0, ev.records.length)} trials={ev.live?.trials} incomplete onOpen={setOpenId} /> : null}
    </>
  );
}
