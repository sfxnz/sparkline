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

function useFitPresets(focusNode: string | null): FitPreset[] {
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

  return useMemo(
    () =>
      collectFitPresets({
        order,
        latestByNode: (id) => liveStore.latest(id),
        serves,
        recipes,
        focusNode,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [order, serves, recipes, focusNode, sampleRev],
  );
}

export default function Fit() {
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const urlRepo = params.get('repo')?.trim() ?? '';
  const focusNode = params.get('node')?.trim() || null;

  const [draft, setDraft] = useState<Draft>(() => (urlRepo ? { ...EMPTY_DRAFT, repo: urlRepo } : EMPTY_DRAFT));
  const [lookup, setLookup] = useState<Lookup>({ status: 'idle' });
  const [run, setRun] = useState<Run>({ status: 'idle' });
  const [submitted, setSubmitted] = useState(false);
  // Counts the lookups that have answered. An estimate asked for before one of them is for a model the form
  // no longer holds, so its answer is dropped.
  const lookups = useRef(0);
  const syncedUrlRepoRef = useRef<string>('');
  const presets = useFitPresets(focusNode);

  const parsed = toRequest(draft);
  const errors = submitted && !parsed.ok ? parsed.errors : {};
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); };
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
  const context = parsed.ok ? parsed.request.context_tokens : null;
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
    async (targetRepo: string, opts?: { syncToUrl?: boolean; isCancelled?: () => boolean; contextOverride?: number | null }) => {
      const clean = targetRepo.trim();
      if (!clean) return;
      if (opts?.syncToUrl) {
        syncedUrlRepoRef.current = clean;
        syncUrl({ repo: clean });
      }
      setLookup({ status: 'loading' });
      let read: ModelFacts | ModelShape | null;
      try {
        read = await api.fitLookup(clean);
        if (opts?.isCancelled?.()) return;
        setLookup({ status: 'idle' });
      } catch (e) {
        if (opts?.isCancelled?.()) return;
        setLookup({ status: 'error', problem: problemOf(e, 'look up the model') });
        // An answer given without a lookup is about no model, so the model on the form and its result stay.
        const refusal = refusalOf(e);
        if (refusal === null) return;
        // A refusal fills in the shape it sends, and nothing when it sends none: no earlier repo's numbers
        // stay on a form that now names this one.
        read = refusal.shape;
      }
      setDraft((d) => {
        const next = fromLookup({ ...d, repo: clean }, clean, read);
        return opts?.contextOverride && opts.contextOverride > 0 ? { ...next, context: String(opts.contextOverride) } : next;
      });
      // Reset validation state so freshly cleared fields from a lookup/refusal don't immediately show red errors.
      setSubmitted(false);
      // The result on the page was built from the model this lookup has just replaced, so it goes too.
      lookups.current += 1;
      setRun({ status: 'idle' });
    },
    [syncUrl],
  );

  useEffect(() => {
    if (!urlRepo) return;
    if (urlRepo === syncedUrlRepoRef.current) return;
    syncedUrlRepoRef.current = urlRepo;
    let cancelled = false;
    setDraft((d) => (d.repo.trim() === urlRepo ? d : { ...d, repo: urlRepo }));
    void performLookup(urlRepo, { isCancelled: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [urlRepo, performLookup]);

  const lookUp = () => {
    if (!repo || lookup.status === 'loading') return;
    void performLookup(repo, { syncToUrl: true });
  };

  const applyPreset = (preset: FitPreset) => {
    if (lookup.status === 'loading') return;
    syncedUrlRepoRef.current = preset.repo;
    syncUrl({ repo: preset.repo, node: preset.nodeId ?? focusNode ?? null });
    setDraft((d) => ({
      ...d,
      repo: preset.repo,
      context: preset.contextLen && preset.contextLen > 0 ? String(preset.contextLen) : d.context,
    }));
    void performLookup(preset.repo, { contextOverride: preset.contextLen });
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

  return (
    <div className="view view--narrow fit-view">
      <h1 className="visually-hidden">Will it fit?</h1>
      <Panel title="Model" subtitle="Weights plus a KV cache that grows with context length. Look a repo up, or enter its facts.">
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

        <form className="fit-form" onSubmit={(e) => { void submit(e); }} noValidate>
          <FormField
            id="fit-repo"
            label="Hugging Face repo"
            hint="Optional public repo ID — press Enter or Look up to fill facts (safetensors only)."
            className="fit-wide fit-field"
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
          {lookup.status === 'error' ? <div className="fit-wide"><ProblemBanner problem={lookup.problem} /></div> : null}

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
          <FormField id="fit-layers" label="Layers" hint="num_hidden_layers from the model config." className="fit-field">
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
            hint={
              maxContext === null
                ? 'Tokens the server is started with, for example 32768.'
                : context !== null && context > maxContext
                  ? `More than this model supports (${maxContext.toLocaleString('en')} tokens).`
                  : `This model supports up to ${maxContext.toLocaleString('en')} tokens.`
            }
            className="fit-field"
          >
            {(props) => (
              <NumberField id={props.id} describedBy={props['aria-describedby']} unit="tokens" value={draft.context} onChange={(v) => { set({ context: v }); }} error={errors.context} width="11rem" />
            )}
          </FormField>
          <FormField id="fit-kv-dtype" label="KV cache dtype" hint="fp8 halves the KV cache where supported." className="fit-field">
            {(props) => (
              <Select id={props.id} aria-describedby={props['aria-describedby']} value={draft.kvDtype} onChange={(e) => { set({ kvDtype: e.target.value as KvDtype }); }}>
                {KV_DTYPES.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
              </Select>
            )}
          </FormField>
          <div className="fit-wide fit-actions">
            <Button type="submit" variant="primary" disabled={run.status === 'loading' || lookup.status === 'loading'}>
              {run.status === 'loading' ? 'Estimating…' : 'Estimate'}
            </Button>
          </div>
        </form>
      </Panel>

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
          <li><strong>Uniform attention:</strong> KV cache models every layer at one width (KV heads × head size) run once per token; looked-up shapes match vLLM defaults unless attention is windowed.</li>
          <li><strong>MLA, windowed &amp; hybrid models:</strong> May overestimate models sharing a latent KV cache (MLA, e.g. DeepSeek/Kimi), sliding-window attention, or non-attention layers (Mamba, convolution, linear attention), and may underestimate wider or repeated layers.</li>
          <li><strong>Not modelled:</strong> GGUF files, multi-GPU tensor/pipeline splits, draft or adapter models, AMD GTT limits, and macOS wired-memory limits.</li>
        </ul>
      </details>
    </div>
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
  const what = `${request.facts.repo ?? 'This model'} at ${request.context_tokens.toLocaleString('en')} tokens of context, ${request.kv_dtype} KV cache`;
  const allTyped = from.size === null && from.shape === null;
  const workedOut = request.facts.head_dim_worked_out;
  const overMaxContext = request.facts.max_context !== null && request.context_tokens > request.facts.max_context;
  const columns = useMemo(() => buildColumns(estimate, focusNode), [estimate, focusNode]);

  return (
    <Panel
      title="Result"
      subtitle={`${what}${allTyped ? ', from facts typed by hand' : ''}. Free memory is each node's latest sample.`}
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
            text={`Requested ${request.context_tokens.toLocaleString('en')} tokens. Memory estimates still model the full KV cache, though the model may reject or degrade past its supported context window.`}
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
          <dd className="fit-sums__detail">{formatBytes(estimate.kv_bytes_per_token)} per token</dd>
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
