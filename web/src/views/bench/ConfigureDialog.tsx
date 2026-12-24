// Configure → review → run. Step one: parameters and nodes, with a live duration estimate. Step two is the
// confirmation: what runs where, for how long, its thermal/power impact and, from live data, what it will compete
// with. Only "Run benchmark" there starts it (the API also refuses a create without confirm: true).
import { ArrowLeft, CircleCheck, Clock, ClockFading, Play, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button } from '../../design/components/Button';
import { ConfirmDialog, Dialog } from '../../design/components/Dialog';
import { Select } from '../../design/components/Select';
import { nodeDisplayStatus, shownNodeStatus, statusLabel } from '../../design/components/StatusPill';
import { useNow } from '../../design/useNow';
import { gpuAt } from '../../lib/gpu';
import { memoryLayout } from '../../lib/memoryLayout';
import { isNewNode } from '../../lib/onboarding';
import type { BenchSpec, NetIfInfo, NodeState, NodeStatus } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { registerDirtyGuard } from '../../store/ui';
import { isServing, topGpuProcess, workloadName } from '../shared/workloads';
import { LlmRequestPlan, LlmWorkloadPicker } from './LlmWorkloadPicker';
import { runModeFor, workloadFor } from './llmWorkload';
import {
  aboutDuration,
  competition,
  defaultParams,
  estimateOn,
  gpuMemoryHeld,
  gpuOptions,
  gpuPick,
  listNodes,
  notDgxSpark,
  paramText,
  railLabel,
  runnableNodes,
  runSentence,
  splitDescription,
  stableJson,
  toForm,
  unestimated,
  usesGpu,
  validateParams,
  type Competition,
  type FormValue,
  type FormValues,
  type GpuIndex,
  type LinkTraffic,
  type ParamValues,
} from './model';
import { ParamField, ParamForm } from './ParamForm';
import { ImpactChips, ProblemTip } from './parts';

interface Props {
  spec: BenchSpec;
  open: boolean;
  onClose: () => void;
  /** Called with the validated request once the user confirms; the caller closes the dialog (it navigates away). */
  onRun: (nodes: string[], params: ParamValues, gpuIndex: GpuIndex) => void;
  initialParams?: Record<string, unknown>;
  initialNodes?: string[];
  initialGpuIndex?: GpuIndex;
  /** Identifies the source of the defaults, even if the user edits them. */
  origin?: string;
}

const RAIL = 'rail';

/** The catalog's shared prompt range covers its most capable client. Every selected client must accept it. */
function forClients(spec: BenchSpec, nodes: readonly string[]): BenchSpec {
  const limits = spec.prompt_tokens_max;
  if (spec.id !== 'llm-inference' || !limits) return spec;
  const prompt = spec.params.find((p) => p.name === 'prompt_tokens');
  if (!prompt) return spec;
  const max = Math.min(...nodes.map((node) => limits[node] ?? Infinity));
  if (!Number.isSafeInteger(max) || max <= 0 || max >= (prompt.max ?? Infinity)) return spec;
  const clients = listNodes(nodes.filter((node) => limits[node] === max));
  const hint = `For longer prompts, deselect ${clients} or update the benchmark agent there.`;
  const help = [prompt.help, hint].filter(Boolean).join(' ');
  return { ...spec, params: spec.params.map((param) => param === prompt ? { ...param, max, help } : param) };
}

/** Defaults for the node picker: the previous run's nodes when still runnable, else the first runnable ones. */
function initialPick(spec: BenchSpec, order: readonly string[], prev?: string[]): string[] {
  const ok = runnableNodes(spec, order);
  const kept = (prev ?? []).filter((n) => ok.includes(n));
  // A loopback endpoint points at a different server on another node. Never silently substitute a target.
  if (spec.id === 'llm-inference' && prev?.length && kept.length !== prev.length) return [];
  if (kept.length >= spec.min_nodes) return kept.slice(0, spec.max_nodes ?? kept.length);
  if (kept.length > 0) {
    const filled = [...kept, ...ok.filter((n) => !kept.includes(n))];
    return filled.slice(0, Math.max(1, spec.min_nodes));
  }
  return ok.slice(0, Math.max(1, spec.min_nodes));
}

export function ConfigureDialog({ spec, open, onClose, onRun, initialParams, initialNodes, initialGpuIndex, origin }: Props) {
  const idPrefix = useId();
  const nodesHeadingId = `${idPrefix}-nodes`;
  const paramsHeadingId = `${idPrefix}-params`;

  const order = useCluster((s) => s.order);
  const known = useMemo(() => {
    const ids = [...order];
    for (const id of Object.keys(spec.availability)) if (!ids.includes(id)) ids.push(id);
    return ids.filter((id) => id in spec.availability);
  }, [order, spec.availability]);
  // Narrow subscriptions: primitive arrays for useShallow so only status/first_seen changes on `known` nodes re-render.
  const knownStatuses = useCluster(useShallow((s) => known.map((id) => s.nodes[id]?.status)));
  const knownFirstSeens = useCluster(useShallow((s) => known.map((id) => s.nodes[id]?.first_seen)));
  const stateByNode = useMemo(() => {
    const map = new Map<string, Pick<NodeState, 'status' | 'first_seen'> | undefined>();
    known.forEach((id, i) => {
      const status = knownStatuses[i];
      map.set(id, status ? { status, first_seen: knownFirstSeens[i] } : undefined);
    });
    return map;
  }, [known, knownStatuses, knownFirstSeens]);

  const consoleLive = useConnection((s) => s.status === 'live');
  const statusOf = useCallback((n: string) => shownNodeStatus(stateByNode.get(n)?.status, consoleLive), [stateByNode, consoleLive]);
  /** What to say beside a node that is not simply live, in the words every other surface uses for it. */
  const hintOf = useCallback((n: string) => {
    const st = stateByNode.get(n);
    const shown = nodeDisplayStatus(st?.status, null, consoleLive, isNewNode(st));
    return shown === 'healthy' || shown === 'unknown' ? '' : statusLabel(shown).toLowerCase();
  }, [stateByNode, consoleLive]);

  const [initialSnap] = useState(() => {
    const f = toForm(spec, { ...defaultParams(spec), ...(initialParams as ParamValues | undefined) });
    const n = initialPick(spec, known, initialNodes);
    const g = initialGpuIndex ?? {};
    return {
      form: f,
      nodes: n,
      gpuChoice: g,
      key: stableJson({ form: f, nodes: n, gpuChoice: g }),
    };
  });
  const [form, setForm] = useState<FormValues>(initialSnap.form);
  const [nodes, setNodes] = useState<string[]>(initialSnap.nodes);
  const [gpuChoice, setGpuChoice] = useState<GpuIndex>(initialSnap.gpuChoice);
  const [touched, setTouched] = useState(false);
  const [step, setStep] = useState<'configure' | 'review'>('configure');
  const [discardOpen, setDiscardOpen] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);
  const reviewRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [invalidNote, setInvalidNote] = useState('');
  const [focusInvalid, setFocusInvalid] = useState(0);

  const modified = useMemo(
    () => stableJson({ form, nodes, gpuChoice }) !== initialSnap.key,
    [form, nodes, gpuChoice, initialSnap.key],
  );
  const dirty = open && (step === 'review' || modified);
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    return registerDirtyGuard({
      id: `bench-config:${spec.id}`,
      isDirty: () => dirtyRef.current,
      label: `configuration for ${spec.name}`,
    });
  }, [dirty, spec.id, spec.name]);

  // After an invalid "Review & run": focus the first field with an error (rendered by now).
  useEffect(() => {
    if (!focusInvalid) return;
    bodyRef.current?.querySelector<HTMLElement>('[data-invalid] :is(input, select, textarea, button):not(:disabled)')?.focus();
  }, [focusInvalid]);

  // Move focus only on genuine step transitions (StrictMode-safe: initial double-effect sees prevStep === step).
  const prevStep = useRef(step);
  useEffect(() => {
    if (prevStep.current === step) return;
    prevStep.current = step;
    (step === 'review' ? backRef : reviewRef).current?.focus();
    // The native dialog keeps its scroll position. Always show the review from the top.
    if (step === 'review') bodyRef.current?.scrollIntoView({ block: 'start' });
  }, [step]);

  // Single O(P) pass producing validated values, partial fallback values for live estimate, and errors.
  const pickedNodes = useMemo(() => nodes.filter(Boolean), [nodes]);
  const selectedSpec = useMemo(() => forClients(spec, pickedNodes), [spec, pickedNodes]);
  const { values, partial, errors } = useMemo(() => validateParams(selectedSpec, form), [selectedSpec, form]);
  const estimate = estimateOn(spec, pickedNodes, values ?? partial);
  const unknownOn = unestimated(spec, pickedNodes);
  const gpuOn = usesGpu(spec, values ?? partial);
  const gpuIndex = gpuOn ? gpuPick(spec, pickedNodes, gpuChoice) : {};

  const pair = spec.min_nodes === 2 && spec.max_nodes === 2;
  const maxNodes = spec.max_nodes ?? Infinity;
  const unavailable = pickedNodes.filter((id) => spec.availability[id] !== null);
  const showWorkloads = spec.id === 'llm-inference' && ['prompt_tokens', 'max_tokens', 'concurrency', 'sweep', 'requests'].every((key) => key in form);
  const lost = spec.id === 'llm-inference' && !pickedNodes.length ? (initialNodes ?? []).filter((n) => spec.availability[n] !== null) : [];
  const nodeError =
    lost.length
      ? `Cannot run on ${listNodes(lost)}. Choose a node and check the endpoint before continuing.`
      : unavailable.length
        ? `${listNodes(unavailable)} ${unavailable.length === 1 ? 'is' : 'are'} no longer available`
        : pickedNodes.length < spec.min_nodes
          ? pair ? 'Choose two different nodes' : `Choose at least ${spec.min_nodes} ${spec.min_nodes === 1 ? 'node' : 'nodes'}`
          : pickedNodes.length > maxNodes
            ? `Choose at most ${maxNodes}`
            : pair && pickedNodes[0] === pickedNodes[1]
              ? 'Choose two different nodes'
              : null;
  const valid = !!values && !nodeError;
  const shownErrors = touched ? errors : Object.fromEntries(Object.entries(errors).filter(([k]) => typeof form[k] !== 'string' || form[k] !== ''));

  const set = (name: string, v: FormValue) => { setForm((f) => ({ ...f, [name]: v })); };

  const review = () => {
    setTouched(true);
    if (valid) {
      setInvalidNote('');
      setStep('review');
      return;
    }
    const n = Object.keys(errors).length + (nodeError ? 1 : 0);
    setInvalidNote(`Fix ${n} ${n === 1 ? 'field' : 'fields'} to continue.`);
    setFocusInvalid((k) => k + 1);
  };

  const closeNow = () => {
    setDiscardOpen(false);
    setStep('configure');
    onClose();
  };

  const requestClose = () => {
    if (dirty) {
      setDiscardOpen(true);
      return;
    }
    closeNow();
  };

  const railParam = spec.params.find((p) => p.name === RAIL);
  const title = step === 'configure' ? `Configure ${spec.name}` : `Run ${spec.name}?`;
  const about = splitDescription(spec.description);
  const openedFrom = origin ? <p className="bench-field__help bench-llm__origin">Opened from {origin}</p> : null;

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        title={title}
        size="md"
        className="bench-config"
        initialFocus={step === 'review' ? backRef : undefined}
        description={step === 'configure' ? about.summary : undefined}
        footer={
          step === 'configure' ? (
            <>
              <span className="bench-config__estimate" aria-live="polite">
                <Clock aria-hidden="true" />
                <span>
                  Estimated <strong className="num">{aboutDuration(estimate)}</strong>
                </span>
                {estimate === null ? <span className="bench-config__estimate-why">{notDgxSpark(unknownOn)}</span> : null}
              </span>
              {invalidNote && !valid ? (
                <span className="ds-error bench-config__err" role="status">{invalidNote}</span>
              ) : (
                <span className="visually-hidden" role="status">{invalidNote}</span>
              )}
              <Button variant="secondary" onClick={requestClose}>Cancel</Button>
              <Button ref={reviewRef} variant="primary" onClick={review} aria-disabled={!valid || undefined}>
                Review &amp; run…
              </Button>
            </>
          ) : (
            <>
              <Button ref={backRef} variant="ghost" icon={<ArrowLeft />} onClick={() => { setStep('configure'); }} className="bench-config__back">Back</Button>
              <Button variant="secondary" onClick={requestClose}>Cancel</Button>
              <Button variant="primary" icon={<Play />} disabled={!valid} onClick={() => { if (values && !nodeError) onRun(pickedNodes, values, gpuIndex); }}>Run benchmark</Button>
            </>
          )
        }
      >
      {step === 'configure' ? (
        <div className="bench-config__body" ref={bodyRef}>
          {openedFrom}
          {about.method ? (
            <details className="bench-config__method">
              <summary>How it is measured</summary>
              <p>{about.method}</p>
            </details>
          ) : null}
          <section className="bench-config__section" aria-labelledby={nodesHeadingId} data-invalid={nodeError && (touched || unavailable.length > 0 || lost.length > 0) ? true : undefined}>
            <h3 id={nodesHeadingId} className="bench-config__h">{pair ? 'Nodes' : spec.max_nodes === 1 ? 'Node' : 'Nodes'}</h3>
            {pair ? (
              <PairPicker spec={spec} known={known} hintOf={hintOf} nodes={nodes} onChange={setNodes} />
            ) : (
              <NodeList spec={spec} known={known} statusOf={statusOf} hintOf={hintOf} nodes={pickedNodes} gpuIndex={gpuIndex} single={spec.max_nodes === 1} onChange={setNodes} />
            )}
            {pickedNodes.filter((n) => gpuOn && gpuOptions(spec, n).length).map((n) => (
              <GpuPicker key={n} spec={spec} node={n} online={(statusOf(n) ?? 'online') === 'online'} value={gpuIndex[n]} onChange={(i) => { setGpuChoice((c) => ({ ...c, [n]: i })); }} />
            ))}
            {pair && railParam ? (
              <ParamField param={railParam} value={form[RAIL]} error={shownErrors[RAIL]} onChange={(v) => { set(RAIL, v); }} />
            ) : null}
            {nodeError && (touched || pickedNodes.length > 0 || lost.length > 0) ? <p className="ds-error" role="alert">{nodeError}</p> : null}
          </section>
          {showWorkloads ? (
            <LlmWorkloadPicker form={form} values={values} nodeCount={pickedNodes.length} onChange={(patch) => { setForm((old) => ({ ...old, ...patch })); }} />
          ) : null}
          {spec.params.some((p) => !(pair && p.name === RAIL)) ? (
            <section className="bench-config__section" aria-labelledby={paramsHeadingId}>
              <h3 id={paramsHeadingId} className="bench-config__h">Parameters</h3>
              <ParamForm params={selectedSpec.params} values={form} errors={shownErrors} onChange={set} skip={pair ? [RAIL] : []} />
            </section>
          ) : null}
        </div>
      ) : (
        // The review is read-only. Make it reachable by keyboard for scrolling on small screens.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <div className="bench-config__body" ref={bodyRef} role="region" aria-label="Benchmark review" tabIndex={0}>
          {openedFrom}
          {errors.prompt_tokens ? <p role="alert" className="ds-error">The prompt limit changed. Go back to check the prompt length and selected nodes.</p> : null}
          <Review spec={spec} nodes={pickedNodes} gpuIndex={gpuIndex} gpuOn={gpuOn} values={values ?? {}} estimate={estimate} unknownOn={unknownOn} statusOf={statusOf} />
        </div>
      )}
      </Dialog>
      <ConfirmDialog
        open={discardOpen}
        onCancel={() => { setDiscardOpen(false); }}
        onConfirm={closeNow}
        title="Discard benchmark changes?"
        consequences={[
          step === 'review'
            ? `leave the review step for ${spec.name} without starting a run`
            : `discard your parameter or node edits for ${spec.name}`,
        ]}
        confirmLabel="Discard changes"
      />
    </>
  );
}

function NodeList({ spec, known, statusOf, hintOf, nodes, gpuIndex, single, onChange }: { spec: BenchSpec; known: readonly string[]; statusOf: (n: string) => NodeStatus | undefined; hintOf: (n: string) => string; nodes: string[]; gpuIndex: GpuIndex; single: boolean; onChange: (n: string[]) => void }) {
  const radioName = useId();
  return (
    // A group of options, not a list: <li> under role="group" is an axe "listitem" violation.
    <div className="bench-nodes" role={single ? 'radiogroup' : 'group'} aria-label="Nodes to run on">
      {known.map((id) => {
        const problem = spec.availability[id];
        const checked = nodes.includes(id);
        // Allow unchecking a node that became unavailable mid-dialog, while keeping unchecked unavailable nodes disabled.
        const disabled = !!problem && (single || !checked);
        return (
          <div key={id}>
            <label className={`bench-node${problem ? ' is-disabled' : ''}${checked ? ' is-checked' : ''}`}>
              <input
                type={single ? 'radio' : 'checkbox'}
                name={single ? radioName : undefined}
                checked={checked}
                disabled={disabled}
                onChange={(e) => {
                  if (single) onChange([id]);
                  else onChange(e.target.checked ? known.filter((n) => n === id || nodes.includes(n)) : nodes.filter((n) => n !== id));
                }}
              />
              <span className="bench-node__name">{id}</span>
              {problem ? (
                <span className="bench-node__why"><ProblemTip problem={problem} /></span>
              ) : (
                <NodeLoad node={id} status={statusOf(id)} hint={hintOf(id)} gpu={gpuIndex[id]} />
              )}
            </label>
          </div>
        );
      })}
    </div>
  );
}

function PairPicker({ spec, known, hintOf, nodes, onChange }: { spec: BenchSpec; known: readonly string[]; hintOf: (n: string) => string; nodes: string[]; onChange: (n: string[]) => void }) {
  const idPrefix = useId();
  const roles = ['Source', 'Target'] as const;
  const slots: [string, string] = [nodes[0] ?? '', nodes[1] ?? ''];
  return (
    <div className="bench-pair">
      {roles.map((role, i) => {
        const fieldId = `${idPrefix}-${role}`;
        const current = slots[i] ?? '';
        return (
          <div key={role} className="bench-field">
            <label className="bench-field__label" htmlFor={fieldId}>{role}</label>
            <Select
              id={fieldId}
              value={current}
              onChange={(e) => {
                const picked = e.target.value;
                const next: [string, string] = [slots[0], slots[1]];
                // Picking the other side's node swaps them so the pair stays two different nodes (preserving slot position).
                if (picked && next[1 - i] === picked) next[1 - i] = current;
                next[i] = picked;
                onChange(next[0] || next[1] ? next : []);
              }}
            >
              {!current ? <option value="" disabled>Choose a node…</option> : null}
              {known.map((id) => {
                const problem = spec.availability[id];
                const hint = problem ? ` — ${problem.message}` : hintOf(id) ? ` — ${hintOf(id)}` : '';
                return <option key={id} value={id} disabled={!!problem}>{id}{hint}</option>;
              })}
            </Select>
          </div>
        );
      })}
    </div>
  );
}

function NodeLoad({ node, status, hint, gpu }: { node: string; status: NodeStatus | undefined; hint: string; gpu: number | undefined }) {
  useNow(2000);
  const live = (status ?? 'online') === 'online';
  const s = liveStore.latest(node);
  const util = gpuAt(s?.gpu, gpu ?? 0)?.util;
  const top = topGpuProcess(s?.procs);
  const pct = util != null ? `${Math.round(util)}%` : null;
  const load = pct && (gpu === undefined ? `GPU ${live ? '' : 'was '}${pct}` : `GPU\u00a0${gpu}\u00a0${live ? 'at' : 'was'}\u00a0${pct}`);
  const text = [hint, top ? `${isServing(top) ? 'serving' : 'running'} ${workloadName(top)}` : null, load].filter(Boolean).join(' · ');
  return <span className="bench-node__load num">{text || 'No live data'}</span>;
}

function GpuPicker({ spec, node, online, value, onChange }: { spec: BenchSpec; node: string; online: boolean; value: number | undefined; onChange: (index: number) => void }) {
  useNow(2000);
  const id = useId();
  const s = liveStore.latest(node);
  const options = gpuOptions(spec, node);
  const held = gpuMemoryHeld(node, s?.procs, online);
  return (
    <div className="bench-field bench-gpu">
      <label className="bench-field__label" htmlFor={id}>GPU on {node}</label>
      <Select id={id} value={value ?? ''} aria-describedby={held ? `${id}-held` : undefined} onChange={(e) => { onChange(Number(e.target.value)); }}>
        {options.map((o) => {
          const util = gpuAt(s?.gpu, o.index)?.util;
          const text = o.problem ? `GPU ${o.index} — ${o.problem.message}` : [`GPU ${o.index}`, util != null ? `${online ? '' : 'was '}${Math.round(util)}% busy` : null, o.name].filter(Boolean).join(' · ');
          return <option key={o.index} value={o.index} disabled={!!o.problem}>{text}</option>;
        })}
      </Select>
      {held ? (
        <p id={`${id}-held`} className="bench-field__help bench-gpu__held">
          <TriangleAlert aria-hidden="true" />
          <span>{held} Sparkline cannot see which GPUs hold it.</span>
        </p>
      ) : null}
      {options.map((o) => (o.problem ? <p key={o.index} className="bench-field__help"><ProblemTip problem={o.problem} /></p> : null))}
    </div>
  );
}

const TRAFFIC_WINDOW_S = 60;

/** Each rail's peak receive/transmit over the last minute of live samples (bursty TP=2 traffic is not missed). */
function recentTraffic(node: string, rails: readonly NetIfInfo[]): LinkTraffic[] {
  const last = liveStore.lastTs(node);
  if (last === null) return [];
  const keys = rails.flatMap((r) => [`net.${r.name}.rx_bps`, `net.${r.name}.tx_bps`]);
  const w = liveStore.window(node, keys, last - TRAFFIC_WINDOW_S);
  const peak = (i: number) => Math.max(0, ...(w.values[i] ?? []).filter((v): v is number => v != null));
  return rails.map((r, i) => ({ name: r.name, label: railLabel(r), rx: peak(2 * i), tx: peak(2 * i + 1) }));
}

function Review({ spec, nodes, gpuIndex, gpuOn, values, estimate, unknownOn, statusOf }: { spec: BenchSpec; nodes: string[]; gpuIndex: GpuIndex; gpuOn: boolean; values: ParamValues; estimate: number | null; unknownOn: readonly string[]; statusOf: (n: string) => NodeStatus | undefined }) {
  const competeHeadingId = useId();
  const inference = spec.id === 'llm-inference';
  const workload = inference ? [workloadFor(values)?.label, runModeFor(values.requests)].filter(Boolean).join(' · ') : '';
  const demo = useCluster((s) => s.cluster?.demo ?? false);
  useNow(1000); // live: what it competes with is re-read every second
  // Narrow subscription: only watch NodeInfo for the selected nodes.
  const infoList = useCluster(useShallow((s) => nodes.map((n) => s.nodes[n]?.info ?? undefined)));
  const infoByNode = useMemo(() => {
    const map = new Map<string, (typeof infoList)[number]>();
    nodes.forEach((n, i) => { map.set(n, infoList[i]); });
    return map;
  }, [nodes, infoList]);

  const live = competition(
    spec,
    nodes,
    (n) => liveStore.latest(n),
    (n) => (infoByNode.get(n)?.net ?? []).filter((x) => x.role === 'interconnect'),
    recentTraffic,
    gpuIndex,
    (n) => statusOf(n) ?? 'online',
    (n) => !gpuOn && !memoryLayout(infoByNode.get(n)).sharesRam,
  );

  // Once a node has been shown busy it stays busy while its reading is live: the verdict must not flip while it is read.
  // Updated from liveStore sample subscriptions (external store callback: no render-phase or sync-effect setState).
  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
  });
  const [seenBusy, setSeenBusy] = useState<Record<string, Competition>>(() =>
    Object.fromEntries(live.filter((c) => c.busy).map((c) => [c.node, c])),
  );
  const nodeKey = nodes.join('\u0000');
  useEffect(() => {
    const recordBusy = () => {
      const current = liveRef.current;
      setSeenBusy((prev) => {
        const fresh = current.filter((c) => c.busy && prev[c.node]?.text !== c.text);
        if (!fresh.length) return prev;
        return { ...prev, ...Object.fromEntries(fresh.map((c) => [c.node, c])) };
      });
    };
    const offs = nodeKey.split('\u0000').filter(Boolean).map((n) => liveStore.subscribeSample(n, recordBusy));
    const timer = setInterval(recordBusy, 1000);
    return () => {
      offs.forEach((o) => { o(); });
      clearInterval(timer);
    };
  }, [nodeKey]);

  const comp = live.map((c) => (c.busy || c.stale ? c : (seenBusy[c.node] ?? c)));
  const busy = comp.filter((c) => c.busy);
  const stale = comp.some((c) => c.stale);
  return (
    <div className="bench-review">
      <p className="bench-review__lead">{runSentence(spec, nodes, gpuIndex)}</p>
      {inference ? <LlmRequestPlan values={values} nodeCount={nodes.length} /> : null}
      <dl className="bench-review__facts">
        {workload ? <div><dt>Workload</dt><dd>{workload}</dd></div> : null}
        <div>
          <dt>Estimated duration</dt>
          <dd className="num">
            {aboutDuration(estimate)}
            {estimate === null ? <p className="bench-review__note">Sparkline estimates this from DGX Spark rates, and {notDgxSpark(unknownOn)}.</p> : null}
          </dd>
        </div>
        <div>
          <dt>Parameters</dt>
          <dd>
            {spec.params.length
              ? spec.params.map((p) => (
                  <span key={p.name} className="bench-review__param">
                    {p.label} <strong>{paramText(p, values[p.name])}</strong>
                  </span>
                ))
              : 'None'}
          </dd>
        </div>
        <div>
          <dt>Impact</dt>
          <dd>
            <ImpactChips impact={spec.impact} compact />
            {inference && demo ? <p className="bench-review__note">Demo mode simulates the requests without contacting a server.</p>
              : spec.impact.note ? <p className="bench-review__note">{spec.impact.note}</p> : null}
          </dd>
        </div>
      </dl>
      <section className={`bench-review__compete${busy.length ? ' tone-warn is-busy' : stale ? ' tone-stale is-stale' : ''}`} aria-labelledby={competeHeadingId}>
        <h3 id={competeHeadingId} className="bench-config__h">{busy.length ? 'It will compete with running work' : stale ? 'Current load unknown' : inference ? 'Load on the selected nodes' : 'Nothing to compete with'}</h3>
        <ul>
          {comp.map((c) => (
            <li key={c.node} className={c.busy ? 'is-busy' : c.stale ? 'is-stale' : undefined}>
              {c.busy ? <TriangleAlert aria-hidden="true" /> : c.stale ? <ClockFading aria-hidden="true" /> : <CircleCheck aria-hidden="true" />}
              <span>{c.text}</span>
            </li>
          ))}
        </ul>
      </section>
      <p className="bench-review__cancel">{inference ? 'Cancelling stops the benchmark and leaves the model server running.' : 'You can cancel at any time; cancelling cleans up containers and temp files.'}</p>
    </div>
  );
}
