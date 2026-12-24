import { Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type SyntheticEvent } from 'react';
import { useLocation, useSearch } from 'wouter';
import { Badge } from '../design/components/Badge';
import { Banner, ProblemBanner } from '../design/components/Banner';
import { Button } from '../design/components/Button';
import { FormField } from '../design/components/FormField';
import { NumberField } from '../design/components/NumberField';
import { Panel } from '../design/components/Panel';
import { Select } from '../design/components/Select';
import { StatusPill } from '../design/components/StatusPill';
import { Table, type Column } from '../design/components/Table';
import { api, problemOf, recipesApi } from '../lib/api';
import { formatBytes } from '../lib/format';
import { updateSearchParams } from '../lib/prefs';
import type { FitEstimate, FitRequest, FitResponse, KvDtype, ModelFacts, ModelShape, NodeFit, Problem } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { liveStore } from '../store/live';
import { useServes } from '../store/serve';
import {
  budgetText,
  collectFitPresets,
  EMPTY_DRAFT,
  fromLookup,
  hasNvidiaUnifiedMemory,
  headDimWorkedOut,
  headroomBar,
  KV_DTYPES,
  maxContextOf,
  parseContext,
  parseStreams,
  rangeText,
  readFrom,
  refusalOf,
  sameRequest,
  SIZE_UNITS,
  toRequest,
  VERDICTS,
  WORKED_OUT,
  type Draft,
  type FitPreset,
  type ReadFrom,
  type SizeUnit,
} from './fit/model';
import { CodingPlanner } from './fit/CodingPlanner';
import { deepSeekSource } from './fit/deepseekSource';
import { AGENT_DEFAULTS, tokenLabel } from './fit/goals';
import { ModelSources } from './fit/ModelSources';
import './fit/fit.css';
import './views.css';

/** Where the numbers on the form came from, part by part. Null when both were typed. */
function sourceNote({ size, shape }: ReadFrom): string | null {
  if (size !== null && shape !== null) return `Filled in from ${size}.`;
  if (size !== null) return `Size read from ${size}. The shape is typed by hand.`;
  return shape !== null ? `Shape read from ${shape}. The size is typed by hand.` : null;
}

const NOT_COUNTED = "A second model the repo loads, a draft model's target and the base model under an adapter are not counted: a server loads those as well, and the lookup cannot see them.";

type Lookup = { status: 'idle' } | { status: 'loading' } | { status: 'error'; problem: Problem };
type Run = { status: 'idle' } | { status: 'loading' } | { status: 'error'; problem: Problem } | { status: 'done'; from: ReadFrom; request: FitRequest; response: FitResponse };

function useFitPresets(focusNode: string | null) {
  const order = useCluster((s) => s.order);
  const serves = useServes((s) => s.serves);
  const canFetchRecipes = useConnection((s) => s.everLive && s.status === 'live');
  const { load: recipesLoad } = useQuery('fit-recipes', () => recipesApi.list(), { enabled: canFetchRecipes });
  const recipes = useMemo(() => (recipesLoad.state === 'ready' || recipesLoad.state === 'refresh-failed' ? recipesLoad.data.recipes : []), [recipesLoad]);

  const subscribeSamples = useCallback(
    (cb: () => void) => {
      const unsubs = order.map((id) => liveStore.subscribeSample(id, cb));
      return () => {
        for (const u of unsubs) u();
      };
    },
    [order],
  );
  const sampleRev = useSyncExternalStore(
    subscribeSamples,
    () => order.map((id) => `${id}:${liveStore.revision(id)}`).join('|'),
    () => '',
  );

  const presets = useMemo(
    () =>
      collectFitPresets({
        order,
        latestByNode: (id) => liveStore.latest(id),
        serves,
        recipes: recipes.filter((r) => !r.capacity && r.models.length === 1),
        focusNode,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [order, serves, recipes, focusNode, sampleRev],
  );
  return { presets, recipes, loading: recipesLoad.state === 'loading', unavailable: recipesLoad.state !== 'ready' || !!recipesLoad.data.problem };
}

export default function Fit() {
  const params = new URLSearchParams(useSearch());
  const { presets, ...sources } = useFitPresets(params.get('node')?.trim() || null);
  // Keep numeric links self-contained. File and recipe sources never fall through to a public lookup.
  return (
    <ModelSources {...sources}>
      <ModelForm key={JSON.stringify([params.get('context'), params.get('streams')])} presets={presets} />
    </ModelSources>
  );
}

function ModelForm({ presets }: { presets: FitPreset[] }) {
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const urlRepo = params.get('repo')?.trim() ?? '';
  const focusNode = params.get('node')?.trim() || null;
  const urlContext = params.get('context');
  const urlStreams = params.get('streams');

  const [draft, setDraft] = useState<Draft>(() => ({
    ...EMPTY_DRAFT,
    repo: urlRepo,
    context: urlContext ?? EMPTY_DRAFT.context,
    streams: urlStreams ?? EMPTY_DRAFT.streams,
  }));
  const explicitContext = useRef(urlContext !== null);
  const [lookup, setLookup] = useState<Lookup>({ status: 'idle' });
  const [run, setRun] = useState<Run>({ status: 'idle' });
  const [submitted, setSubmitted] = useState(false);
  // Counts the lookups that have answered. An estimate asked for before one of them is for a model the form
  // no longer holds, so its answer is dropped.
  const lookups = useRef(0);
  const syncedUrlRepoRef = useRef('');
  const pending = useRef(0);

  const parsed = toRequest(draft);
  const errors = submitted && !parsed.ok ? parsed.errors : {};
  const set = (patch: Partial<Draft>) => {
    if (patch.context !== undefined) explicitContext.current = true;
    if (patch.repo !== undefined && lookup.status === 'loading') {
      pending.current++;
      setLookup({ status: 'idle' });
    }
    setDraft((d) => ({ ...d, ...patch }));
  };
  // A fact the user types is the user's, so it is held with no repo on it and the form stops naming one.
  const typeShape = (patch: Partial<{ layers: string; kvHeads: string; headDim: string }>) => {
    setDraft((d) => ({ ...d, shape: { from: 'hand', layers: d.shape.layers, kvHeads: d.shape.kvHeads, headDim: d.shape.headDim, ...patch } }));
  };
  const typeSize = (patch: Partial<{ size: string; unit: SizeUnit }>) => {
    setDraft((d) => ({ ...d, weights: { ...(d.weights.from === 'hand' ? d.weights : EMPTY_DRAFT.weights), ...patch } }));
  };
  const repo = draft.repo.trim();
  const weights = draft.weights;
  const shape = draft.shape;
  const from = readFrom(draft);
  const context = parseContext(draft.context);
  const streams = parseStreams(draft.streams);
  const totalTokens = context !== null && streams !== null ? context * streams : 0;
  const maxContext = maxContextOf(draft);
  const staleResult = run.status === 'done' && (!parsed.ok || !sameRequest(parsed.request, run.request));

  const syncUrl = useCallback(
    (patch: { repo?: string | null; node?: string | null }) => {
      const nextSearch = updateSearchParams(patch, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [navigate, pathname, search],
  );

  const performLookup = useCallback(
    async (targetRepo: string) => {
      const clean = targetRepo.trim();
      // ModelSources handles these links locally, including typed IDs and Quick fill.
      if (!clean || deepSeekSource(clean)) return;
      const requestId = ++pending.current;
      setLookup({ status: 'loading' });
      let read: ModelFacts | ModelShape | null;
      try {
        read = await api.fitLookup(clean);
        if (requestId !== pending.current) return;
        setLookup({ status: 'idle' });
      } catch (e) {
        if (requestId !== pending.current) return;
        setLookup({ status: 'error', problem: problemOf(e, 'look up the model') });
        // An answer given without a lookup is about no model, so the model on the form and its result stay.
        const refusal = refusalOf(e);
        if (refusal === null) return;
        // A refusal fills in the shape it sends, and nothing when it sends none: no earlier repo's numbers
        // stay on a form that now names this one.
        read = refusal.shape;
      }
      setDraft((d) => fromLookup({ ...d, repo: clean }, clean, read));
      // Reset validation state so freshly cleared fields from a lookup/refusal don't immediately show red errors.
      setSubmitted(false);
      // The result on the page was built from the model this lookup has just replaced, so it goes too.
      lookups.current += 1;
      setRun({ status: 'idle' });
    },
    [],
  );

  useEffect(() => {
    // Explicit lookups also update the address bar. Back/forward and direct links can
    // replace a slow lookup, even when React replays this effect in development.
    if (urlRepo === syncedUrlRepoRef.current) return;
    const id = ++pending.current;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || id !== pending.current) return;
      syncedUrlRepoRef.current = urlRepo;
      setDraft((d) => d.repo.trim() === urlRepo ? d : { ...d, repo: urlRepo });
      if (urlRepo) void performLookup(urlRepo);
      else setLookup({ status: 'idle' });
    });
    return () => { active = false; };
  }, [urlRepo, performLookup]);

  const lookUp = () => {
    if (!repo || lookup.status === 'loading') return;
    syncedUrlRepoRef.current = repo;
    syncUrl({ repo });
    void performLookup(repo);
  };

  const applyPreset = (preset: FitPreset) => {
    if (lookup.status === 'loading') return;
    syncedUrlRepoRef.current = preset.repo;
    syncUrl({ repo: preset.repo, node: preset.nodeId ?? focusNode ?? null });
    // A linked, typed or preset workload takes priority over the running server's current window.
    const useServerContext = !explicitContext.current && preset.contextLen !== null && preset.contextLen > 0;
    setDraft((d) => ({
      ...d,
      repo: preset.repo,
      context: useServerContext ? String(preset.contextLen) : d.context,
    }));
    void performLookup(preset.repo);
  };

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (!parsed.ok || run.status === 'loading' || lookup.status === 'loading') return;
    setRun({ status: 'loading' });
    const asked = lookups.current;
    let answer: Run;
    try {
      answer = { status: 'done', from, request: parsed.request, response: await api.fitEstimate(parsed.request) };
    } catch (err) {
      answer = { status: 'error', problem: problemOf(err, 'estimate the fit') };
    }
    if (lookups.current === asked) setRun(answer);
  };

  // The manual one-shot estimate has its own workload. The planner only consumes validated model facts.
  const model = toRequest({ ...draft, streams: '1', context: '1' });
  const current = lookup.status !== 'loading' && !(lookup.status === 'error' && from.size) && (!from.shape || from.shape === repo) && (!from.size || from.size === repo);

  const lookedUp = weights.from === 'lookup' && shape.from === 'lookup';
  const planner = current && model.ok ? (
    <CodingPlanner
      key={JSON.stringify([model.request.facts, from.size, from.shape])}
      source={{ facts: model.request.facts, kv_dtype: model.request.kv_dtype }}
      label={model.request.facts.repo ?? 'Manual model details'}
    />
  ) : null;

  return (
    <>
      <Panel title="Model" subtitle="Look up a public repo or enter the model details below. The coding plan updates with available memory.">
        {presets.length > 0 ? (
          <div className="fit-presets" role="group" aria-label="Active model presets">
            <span className="fit-presets__label">Quick fill</span>
            <div className="fit-presets__list">
              {presets.map((p) => (
                <Button
                  key={p.repo}
                  size="sm"
                  variant={repo === p.repo ? 'primary' : 'secondary'}
                  disabled={lookup.status === 'loading'}
                  onClick={() => { applyPreset(p); }}
                >
                  <span>{p.repo}</span>
                  <Badge tone="neutral" size="sm">{p.source}</Badge>
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="fit-form fit-source-inputs">
          <FormField
            id="fit-repo"
            label="Hugging Face repo"
            hint="Optional public repo ID — press Enter or Look up to fill facts (safetensors only)."
            className="fit-field"
          >
            {(props) => (
              <>
                <div className="fit-repo">
                  <input
                    id={props.id}
                    className="input"
                    placeholder="Qwen/Qwen3-8B"
                    autoComplete="off"
                    spellCheck={false}
                    enterKeyHint="search"
                    aria-describedby={props['aria-describedby']}
                    value={draft.repo}
                    onChange={(e) => { set({ repo: e.target.value }); }}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      lookUp();
                    }}
                  />
                  <Button icon={<Search />} disabled={!repo || lookup.status === 'loading'} onClick={lookUp}>
                    {lookup.status === 'loading' ? 'Looking up…' : 'Look up'}
                  </Button>
                </div>
                {sourceNote(from) ? <p className="fit-note" role="status">{sourceNote(from)}</p> : null}
              </>
            )}
          </FormField>
          <FormField id="fit-kv-dtype" label="KV cache dtype" hint="fp8 halves the KV cache where supported." className="fit-field">
            {(props) => (
              <Select id={props.id} aria-describedby={props['aria-describedby']} value={draft.kvDtype} onChange={(e) => { set({ kvDtype: e.target.value as KvDtype }); }}>
                {KV_DTYPES.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
              </Select>
            )}
          </FormField>
          {lookup.status === 'error' ? <div className="fit-wide"><ProblemBanner problem={lookup.problem} /></div> : null}

        </div>
      </Panel>
      {lookedUp ? planner : null}
      <Panel title="Model details and single-GPU estimate" subtitle="Check a specific stream count and context on each node. These two settings are separate from the coding plan.">
        <form className="fit-form" onSubmit={(e) => { void submit(e); }} noValidate>
          {weights.from === 'lookup' ? (
            <FormField
              id="fit-weights"
              label="Weights"
              hint={
                weights.upperBound
                  ? 'Total of every safetensors shard (index unread; adapters/drafts excluded).'
                  : 'Safetensors weight total read from this repo (adapters/drafts excluded).'
              }
              className="fit-field"
            >
              {(props) => (
                <div className="fit-weights fit-weights--files">
                  <output id={props.id} className="num" aria-describedby={props['aria-describedby']}>{formatBytes(weights.bytes)}</output>
                  <Button size="sm" onClick={() => { set({ weights: EMPTY_DRAFT.weights }); }}>Enter a size</Button>
                </div>
              )}
            </FormField>
          ) : (
            <FormField
              id="fit-size"
              label="Weights"
              hint="Total weight files loaded in GiB or GB (not parameter count)."
              className="fit-field"
            >
              {(props) => (
                <div className="fit-weights">
                  <NumberField id={props.id} describedBy={props['aria-describedby']} value={weights.size} onChange={(size) => { typeSize({ size }); }} error={errors.size} width="9rem" />
                  <Select aria-label="Unit of the size" value={weights.unit} onChange={(e) => { typeSize({ unit: e.target.value as SizeUnit }); }}>
                    {Object.keys(SIZE_UNITS).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                  </Select>
                </div>
              )}
            </FormField>
          )}
          <FormField id="fit-layers" label="Layers" hint={shape.from === 'lookup' && shape.hybrid ? `${shape.hybrid.attention_layers} of ${shape.layers} layers store KV. Editing the shape switches to uniform attention.` : 'num_hidden_layers from the model config.'} className="fit-field">
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} value={shape.layers} onChange={(layers) => { typeShape({ layers }); }} error={errors.layers} />
            )}
          </FormField>
          <FormField id="fit-kv-heads" label="KV heads" hint="num_key_value_heads (or num_attention_heads if ungrouped)." className="fit-field">
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} value={shape.kvHeads} onChange={(kvHeads) => { typeShape({ kvHeads }); }} error={errors.kvHeads} />
            )}
          </FormField>
          <FormField
            id="fit-head-dim"
            label="Head size"
            hint={headDimWorkedOut(draft) ? 'Estimated as hidden_size / num_attention_heads (not in config).' : 'head_dim (or hidden_size / num_attention_heads).'}
            className="fit-field"
          >
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} value={shape.headDim} onChange={(headDim) => { typeShape({ headDim }); }} error={errors.headDim} />
            )}
          </FormField>
          <FormField
            id="fit-context"
            label="Context length"
            hint={<>
              1K = 1,024 tokens.{' '}
              <span>{maxContext === null
                ? 'Per stream, including the prompt and reply.'
                : context !== null && context > maxContext
                  ? `More than this model supports (${maxContext.toLocaleString('en')} tokens).`
                  : `This model supports up to ${maxContext.toLocaleString('en')} tokens.`}</span>
            </>}
            className="fit-field"
          >
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} unit="tokens" value={draft.context} onChange={(v) => { set({ context: v }); }} error={errors.context} width="11rem" />
            )}
          </FormField>
          <FormField id="fit-streams" label="Concurrent streams" hint="1–32 simultaneous requests, each with its own context." className="fit-field">
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} value={draft.streams} onChange={(streams) => { set({ streams }); }} error={errors.streams} />
            )}
          </FormField>
          <div className="fit-wide fit-workload" role="group" aria-label="Coding workload presets">
            <div className="fit-presets__list">
              <span className="fit-presets__label">Local coding</span>
              {[AGENT_DEFAULTS.min_context, AGENT_DEFAULTS.goal_context].map((tokens) => {
                const selected = context === tokens && streams === AGENT_DEFAULTS.max_agents;
                return (
                  <Button
                    key={tokens}
                    size="sm"
                    variant={selected ? 'primary' : 'secondary'}
                    aria-pressed={selected}
                    onClick={() => { set({ streams: String(AGENT_DEFAULTS.max_agents), context: String(tokens) }); }}
                  >
                    {tokenLabel(tokens)} × {AGENT_DEFAULTS.max_agents} streams
                  </Button>
                );
              })}
            </div>
            {context !== null && streams !== null && Number.isSafeInteger(totalTokens) ? (
              <p>
                {streams} {streams === 1 ? 'stream' : 'streams'} × {context.toLocaleString('en')} tokens = {totalTokens.toLocaleString('en')} total KV tokens.
                Each context includes the prompt and reply.
              </p>
            ) : null}
          </div>
          <div className="fit-wide fit-actions">
            <Button type="submit" variant="primary" disabled={run.status === 'loading' || lookup.status === 'loading'}>
              {run.status === 'loading' ? 'Estimating…' : 'Estimate'}
            </Button>
          </div>
        </form>
      </Panel>

      {!lookedUp ? planner : null}
      {run.status === 'error' ? <ProblemBanner problem={run.problem} /> : null}
      {run.status === 'done' ? (
        <Result
          from={run.from}
          request={run.request}
          response={run.response}
          stale={staleResult}
          focusNode={focusNode}
          onClearFocusNode={() => { syncUrl({ node: null }); }}
        />
      ) : null}

      <details className="fit-caveats">
        <summary>Model architecture caveats</summary>
        <ul className="fit-caveats__list">
          <li><strong>Activation overhead:</strong> Total range adds 10–20% above weights and KV cache for activations and the compute graph.</li>
          <li><strong>Uniform attention</strong> assumes one KV entry of the same width in every layer for each token. Manual shapes use this estimate.</li>
          <li>Recognized Qwen hybrid text models count KV only for full attention layers and add fixed state for linear attention. Use engine limits for extra checkpoints, speculative decoding or image inputs.</li>
          <li><strong>MLA, windowed &amp; hybrid models:</strong> May overestimate models sharing a latent KV cache (MLA, e.g. DeepSeek/Kimi), sliding-window attention, or non-attention layers (Mamba, convolution, linear attention), and may underestimate wider or repeated layers.</li>
          <li>Open local files for supported GGUF models. The manual estimate covers one copy on one GPU. The coding plan also compares independent copies and two-Spark TP2. Use engine limits for nonuniform caches or offloaded weights.</li>
          <li>Draft or adapter models, AMD GTT limits and macOS wired-memory limits need separate checks.</li>
        </ul>
      </details>
    </>
  );
}

/** What a KV cache built on a typed shape can be, said beside it: the console read no layer of the model. */
const TYPED_SHAPE = 'May underestimate wider layers or overestimate MLA, windowed, or Mamba layers (see Model architecture caveats).';

/** Where a looked-up shape came from: the repo, and the head size apart when the lookup worked it out. */
const shapeSource = (repo: string, workedOut: boolean) => `read from ${repo}${workedOut ? `, except the head size: ${WORKED_OUT}` : ''}`;

/** The sentence above the verdicts: what they count, part by part, and which part the console cannot check. */
function verdictScope({ size, shape }: ReadFrom, workedOut: boolean): string {
  if (size !== null) return `Every verdict below counts ${size}'s safetensors files and nothing else. ${NOT_COUNTED}${shape === null ? ' The shape was typed on the form, and the console cannot check it.' : ''}`;
  if (shape !== null) return `Every verdict below is built from a size typed on the form, which the console cannot check. The shape was ${shapeSource(shape, workedOut)}.`;
  return 'Every verdict below is built from the size and the shape typed on the form. The console did not read the model and cannot check them.';
}

function buildColumns(estimate: FitEstimate, focusNode: string | null): readonly Column<NodeFit>[] {
  return [
    {
      id: 'node',
      header: 'Node',
      render: (n) => (
        <span className={`fit-node-cell${focusNode === n.node_id ? ' is-focused' : ''}`}>
          <span>{n.node_id}</span>
          {focusNode === n.node_id ? <Badge tone="accent" size="sm">Selected</Badge> : null}
        </span>
      ),
    },
    {
      id: 'budget',
      header: 'Free for a model',
      render: (n) => {
        const b = budgetText(n.budget);
        const bar = headroomBar(n.budget, estimate, n.verdict);
        return (
          <div className="fit-budget">
            <div className="fit-budget__top">
              <span className="num">{b.value}</span>
              {bar ? <span className="fit-budget__pct num">{bar.usedPct}% of budget</span> : null}
            </div>
            {bar ? (
              <div className={`fit-bar tone-${bar.tone}`} aria-hidden="true">
                <span className="fit-bar__fill" style={{ width: `${bar.pct}%` }} />
              </div>
            ) : null}
            <span className="fit-budget__detail">{b.detail}</span>
          </div>
        );
      },
    },
    { id: 'verdict', header: 'Verdict', render: (n) => <StatusPill status={VERDICTS[n.verdict].status} label={VERDICTS[n.verdict].label} size="sm" /> },
  ];
}

function Result({
  from,
  request,
  response,
  stale,
  focusNode,
  onClearFocusNode,
}: {
  from: ReadFrom;
  request: FitRequest;
  response: FitResponse;
  stale: boolean;
  focusNode: string | null;
  onClearFocusNode: () => void;
}) {
  const { estimate, nodes } = response;
  const streams = request.streams ?? 1;
  const context = request.context_tokens.toLocaleString('en');
  const workload = streams === 1 ? `${context} tokens of context` : `${streams} streams × ${context} tokens each`;
  const what = `${request.facts.repo ?? 'This model'} at ${workload}, ${request.kv_dtype} KV cache`;
  const allTyped = from.size === null && from.shape === null;
  const workedOut = request.facts.head_dim_worked_out;
  const overMaxContext = request.facts.max_context !== null && request.context_tokens > request.facts.max_context;
  const columns = useMemo(() => buildColumns(estimate, focusNode), [estimate, focusNode]);

  return (
    <Panel
      title="Result"
      subtitle={`${what}${allTyped ? ', from facts typed by hand' : ''}. This estimates a fresh load using each node's latest free memory. It cannot measure room in a running server's live KV cache.`}
      actions={
        focusNode ? (
          <Button size="sm" variant="ghost" onClick={onClearFocusNode}>
            Clear node filter ({focusNode})
          </Button>
        ) : undefined
      }
    >
      {stale ? (
        <div className="fit-stale">
          <Banner
            tone="stale"
            title="Inputs changed since this estimate"
            text="Press Estimate to update the verdicts for the current values."
          />
        </div>
      ) : null}
      {overMaxContext && request.facts.max_context !== null ? (
        <div className="fit-stale">
          <Banner
            tone="warn"
            title={`Context length exceeds this model's ${request.facts.max_context.toLocaleString('en')}-token limit`}
            text={`Requested ${context} tokens${streams > 1 ? ' per stream' : ''}. A memory fit does not establish model support. The model may reject this context or give lower-quality replies.`}
          />
        </div>
      ) : null}
      <dl className="fit-sums">
        <div>
          <dt>Weights</dt>
          <dd className="num">{formatBytes(estimate.weights_bytes)}</dd>
          <dd className="fit-sums__detail">
            {from.size === null ? 'typed by hand' : `read from ${from.size}: ${request.facts.weights_upper_bound ? 'the total of its safetensors files, index not read' : 'its safetensors files'}`}
          </dd>
        </div>
        <div>
          <dt>KV cache</dt>
          <dd className="num">{formatBytes(estimate.kv_bytes)}</dd>
          {streams > 1 ? <dd className="fit-sums__detail">{(request.context_tokens * streams).toLocaleString('en')} tokens across {streams} streams</dd> : null}
          <dd className="fit-sums__detail">{formatBytes(estimate.kv_bytes_per_token)} per token</dd>
          {request.facts.hybrid && estimate.state_bytes ? (
            <dd className="fit-sums__detail">{request.facts.hybrid.attention_layers} KV layers plus {formatBytes(estimate.state_bytes)} of recurrent state across {streams === 1 ? 'one stream' : `${streams} streams`}</dd>
          ) : null}
          <dd className="fit-sums__detail">{from.shape === null ? 'shape typed by hand' : `shape ${shapeSource(from.shape, workedOut)}`}</dd>
          {from.shape === null ? <dd className="fit-sums__detail">{TYPED_SHAPE}</dd> : null}
        </div>
        <div>
          <dt>Needs in total</dt>
          <dd className="num">{rangeText(estimate)}</dd>
          <dd className="fit-sums__detail">with 10 to 20 % for activations</dd>
        </div>
      </dl>
      <p className="fit-verdict-scope">{verdictScope(from, workedOut)}</p>
      <Table caption="Whether the model fits on each node" columns={columns} rows={nodes} rowKey={(n) => n.node_id} empty="This console has no nodes." />
      {hasNvidiaUnifiedMemory(nodes) ? (
        <div className="fit-warning">
          <Banner
            tone="warn"
            title="On a DGX Spark (GB10), vLLM's memory fraction is not a hard cap"
            text="The GPU shares system memory there, and vLLM has gone past `--gpu-memory-utilization` while starting. Read Tight as a likely No on those nodes."
          />
        </div>
      ) : null}
    </Panel>
  );
}
