import { Search } from 'lucide-react';
import { useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { Banner, ProblemBanner } from '../design/components/Banner';
import { Button } from '../design/components/Button';
import { NumberField } from '../design/components/NumberField';
import { Panel } from '../design/components/Panel';
import { Select } from '../design/components/Select';
import { StatusPill } from '../design/components/StatusPill';
import { Table, type Column } from '../design/components/Table';
import { api, problemOf } from '../lib/api';
import { formatBytes } from '../lib/format';
import type { FitRequest, FitResponse, KvDtype, ModelFacts, ModelShape, NodeFit, Problem } from '../lib/types';
import { budgetText, EMPTY_DRAFT, fromLookup, hasNvidiaUnifiedMemory, headDimWorkedOut, KV_DTYPES, maxContextOf, rangeText, readFrom, refusalOf, sameRequest, SIZE_UNITS, toRequest, VERDICTS, WORKED_OUT, type Draft, type ReadFrom, type SizeUnit } from './fit/model';
import './fit/fit.css';
import './views.css';

/** Where the numbers on the form came from, part by part. Null when both were typed. */
function sourceNote({ size, shape }: ReadFrom): string | null {
  if (size !== null && shape !== null) return `Filled in from ${size}.`;
  if (size !== null) return `Size read from ${size}. The shape is typed by hand.`;
  return shape !== null ? `Shape read from ${shape}. The size is typed by hand.` : null;
}

/**
 * What a size a lookup filled in covers, and what it leaves out. Said wherever the number is shown. It names
 * the safetensors files because those are what the lookup counted: a repo can hold the same weights again in
 * another format, and a GGUF copy is not in the number.
 */
const SCOPE = "This is the size of this repo's safetensors files.";
const NOT_COUNTED = "A second model the repo loads, a draft model's target and the base model under an adapter are not counted: a server loads those as well, and the lookup cannot see them.";

type Lookup = { status: 'idle' } | { status: 'loading' } | { status: 'error'; problem: Problem };
type Run = { status: 'idle' } | { status: 'loading' } | { status: 'error'; problem: Problem } | { status: 'done'; from: ReadFrom; request: FitRequest; response: FitResponse };

export default function Fit() {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [lookup, setLookup] = useState<Lookup>({ status: 'idle' });
  const [run, setRun] = useState<Run>({ status: 'idle' });
  const [submitted, setSubmitted] = useState(false);
  // Counts the lookups that have answered. An estimate asked for before one of them is for a model the form
  // no longer holds, so its answer is dropped.
  const lookups = useRef(0);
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

  const lookUp = async () => {
    if (!repo || lookup.status === 'loading') return;
    setLookup({ status: 'loading' });
    let read: ModelFacts | ModelShape | null;
    try {
      read = await api.fitLookup(repo);
      setLookup({ status: 'idle' });
    } catch (e) {
      setLookup({ status: 'error', problem: problemOf(e, 'look up the model') });
      // An answer given without a lookup is about no model, so the model on the form and its result stay.
      const refusal = refusalOf(e);
      if (refusal === null) return;
      // A refusal fills in the shape it sends, and nothing when it sends none: no earlier repo's numbers
      // stay on a form that now names this one.
      read = refusal.shape;
    }
    setDraft((d) => fromLookup(d, repo, read));
    // Reset validation state so freshly cleared fields from a lookup/refusal don't immediately show red errors.
    setSubmitted(false);
    // The result on the page was built from the model this lookup has just replaced, so it goes too.
    lookups.current += 1;
    setRun({ status: 'idle' });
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
      <Panel title="Model" subtitle="A model needs its weights plus a KV cache that grows with the context length. Look the model up, or enter its facts by hand.">
        <form className="fit-form" onSubmit={(e) => { void submit(e); }} noValidate>
          <Field id="fit-repo" label="Hugging Face repo" wide hint="Optional. Look up makes the console read this public repo from huggingface.co. Safetensors repos only.">
            <div className="fit-repo">
              <input
                id="fit-repo"
                className="input"
                placeholder="Qwen/Qwen3-8B"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="fit-repo-hint"
                value={draft.repo}
                onChange={(e) => { set({ repo: e.target.value }); }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  void lookUp();
                }}
              />
              <Button icon={<Search />} disabled={!repo || lookup.status === 'loading'} onClick={() => { void lookUp(); }}>
                {lookup.status === 'loading' ? 'Looking up…' : 'Look up'}
              </Button>
            </div>
            <p className="fit-note" role="status">{sourceNote(from)}</p>
          </Field>
          {lookup.status === 'error' ? <div className="fit-wide"><ProblemBanner problem={lookup.problem} /></div> : null}

          {weights.from === 'lookup' ? (
            <Field
              id="fit-weights"
              label="Weights"
              hint={
                weights.upperBound
                  ? `${SCOPE} It is the total of every safetensors file in the repo, which are one set of shards, because the lookup could not read the repo's index: it is too large, so a server may load fewer of these files and never more. ${NOT_COUNTED}`
                  : `${SCOPE} They are the files a server that reads safetensors loads from it, so quantised weights count as they are stored. ${NOT_COUNTED}`
              }
            >
              <div className="fit-weights fit-weights--files">
                <output id="fit-weights" className="num" aria-describedby="fit-weights-hint">{formatBytes(weights.bytes)}</output>
                <Button size="sm" onClick={() => { set({ weights: EMPTY_DRAFT.weights }); }}>Enter a size</Button>
              </div>
            </Field>
          ) : (
            <Field
              id="fit-size"
              label="Weights"
              hint="Type the total of every weight file the server loads, in every folder of the repo and in any other repo. Where a repo holds the same weights more than once, count them once. This page shows sizes in GiB, so switch the unit beside the box to type a size given in GB. A parameter count is not a size: for a 16-bit model the count in GB is half of what its files hold, and a quantised model has no fixed ratio."
            >
              <div className="fit-weights">
                <NumberField id="fit-size" describedBy="fit-size-hint" value={weights.size} onChange={(size) => { typeSize({ size }); }} error={errors.size} width="9rem" />
                <Select aria-label="Unit of the size" value={weights.unit} onChange={(e) => { typeSize({ unit: e.target.value as SizeUnit }); }}>
                  {Object.keys(SIZE_UNITS).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                </Select>
              </div>
            </Field>
          )}
          <Field id="fit-layers" label="Layers" hint={`${WHEN_ALIKE} num_hidden_layers of the language model that answers, in its config.`}>
            <NumberField id="fit-layers" describedBy="fit-layers-hint" value={shape.layers} onChange={(layers) => { typeShape({ layers }); }} error={errors.layers} />
          </Field>
          <Field id="fit-kv-heads" label="KV heads" hint={`${WHEN_ALIKE} num_key_value_heads, or num_attention_heads when the model has no grouped attention.`}>
            <NumberField id="fit-kv-heads" describedBy="fit-kv-heads-hint" value={shape.kvHeads} onChange={(kvHeads) => { typeShape({ kvHeads }); }} error={errors.kvHeads} />
          </Field>
          <Field
            id="fit-head-dim"
            label="Head size"
            hint={headDimWorkedOut(draft) ? 'Not read from the repo: its config.json gives no head_dim, so this is hidden_size divided by num_attention_heads.' : `${WHEN_ALIKE} head_dim, or hidden_size divided by num_attention_heads where the model's code works it out that way and takes no default of its own.`}
          >
            <NumberField id="fit-head-dim" describedBy="fit-head-dim-hint" value={shape.headDim} onChange={(headDim) => { typeShape({ headDim }); }} error={errors.headDim} />
          </Field>
          <Field
            id="fit-context"
            label="Context length"
            hint={
              maxContext === null
                ? 'Tokens the server is started with, for example 32768.'
                : context !== null && context > maxContext
                  ? `More than this model supports (${maxContext.toLocaleString('en')} tokens).`
                  : `This model supports up to ${maxContext.toLocaleString('en')} tokens.`
            }
          >
            <NumberField id="fit-context" describedBy="fit-context-hint" unit="tokens" value={draft.context} onChange={(v) => { set({ context: v }); }} error={errors.context} width="11rem" />
          </Field>
          <Field id="fit-kv-dtype" label="KV cache dtype" hint="fp8 halves the KV cache where the server supports it.">
            <Select id="fit-kv-dtype" aria-describedby="fit-kv-dtype-hint" value={draft.kvDtype} onChange={(e) => { set({ kvDtype: e.target.value as KvDtype }); }}>
              {KV_DTYPES.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </Select>
          </Field>
          <div className="fit-wide fit-actions">
            <Button type="submit" variant="primary" disabled={run.status === 'loading' || lookup.status === 'loading'}>
              {run.status === 'loading' ? 'Estimating…' : 'Estimate'}
            </Button>
          </div>
        </form>
      </Panel>

      {run.status === 'error' ? <ProblemBanner problem={run.problem} /> : null}
      {run.status === 'done' ? <Result from={run.from} request={run.request} response={run.response} stale={staleResult} /> : null}

      <p className="fit-scope t-footnote">
        The total is a range because activations and the compute graph add 10 to 20 % on top of weights and KV cache. The KV cache counts every layer as an attention
        layer of one width, the KV heads times the head size above, run once per token. With a shape a lookup filled in, that is what vLLM keeps at its defaults or
        more: vLLM can keep less for a model that windows its attention in some layers. With a typed shape it is
        as right as the numbers typed: too low for a model whose layers are wider than typed or run more than once, and too high, sometimes several times, for a
        model that windows its attention, shares a latent cache (MLA, as DeepSeek and Kimi use: 25 times less for DeepSeek-V3) or mixes in layers that keep no keys
        (Mamba, convolution, linear attention). Not modelled: GGUF files, a model split across GPUs, the AMD GTT limit and the macOS wired-memory limit.
      </p>
    </div>
  );
}

/** The condition every hint under a shape box holds under: the keys it names describe no other model. */
const WHEN_ALIKE = 'For a model whose layers are all alike and each run once per token:';

/** What a KV cache built on a typed shape can be, said beside it: the console read no layer of the model. */
const TYPED_SHAPE = 'Too low for a model whose layers are wider than typed or run more than once. It may be too high for the kinds of model the note at the foot of this page names.';

function Field({ id, label, hint, wide, children }: { id: string; label: string; hint?: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={`fit-field${wide ? ' fit-wide' : ''}`}>
      <label htmlFor={id} className="fit-field__label">{label}</label>
      {children}
      {hint ? <p id={`${id}-hint`} className="fit-field__hint">{hint}</p> : null}
    </div>
  );
}

const COLUMNS: readonly Column<NodeFit>[] = [
  { id: 'node', header: 'Node', render: (n) => n.node_id },
  {
    id: 'budget',
    header: 'Free for a model',
    render: (n) => {
      const b = budgetText(n.budget);
      return (
        <div className="fit-budget">
          <span className="num">{b.value}</span>
          <span className="fit-budget__detail">{b.detail}</span>
        </div>
      );
    },
  },
  { id: 'verdict', header: 'Verdict', render: (n) => <StatusPill status={VERDICTS[n.verdict].status} label={VERDICTS[n.verdict].label} size="sm" /> },
];

/** Where a looked-up shape came from: the repo, and the head size apart when the lookup worked it out. */
const shapeSource = (repo: string, workedOut: boolean) => `read from ${repo}${workedOut ? `, except the head size: ${WORKED_OUT}` : ''}`;

/** The sentence above the verdicts: what they count, part by part, and which part the console cannot check. */
function verdictScope({ size, shape }: ReadFrom, workedOut: boolean): string {
  if (size !== null) return `Every verdict below counts ${size}'s safetensors files and nothing else. ${NOT_COUNTED}${shape === null ? ' The shape was typed on the form, and the console cannot check it.' : ''}`;
  if (shape !== null) return `Every verdict below is built from a size typed on the form, which the console cannot check. The shape was ${shapeSource(shape, workedOut)}.`;
  return 'Every verdict below is built from the size and the shape typed on the form. The console did not read the model and cannot check them.';
}

function Result({ from, request, response, stale }: { from: ReadFrom; request: FitRequest; response: FitResponse; stale: boolean }) {
  const { estimate, nodes } = response;
  const what = `${request.facts.repo ?? 'This model'} at ${request.context_tokens.toLocaleString('en')} tokens of context, ${request.kv_dtype} KV cache`;
  const allTyped = from.size === null && from.shape === null;
  const workedOut = request.facts.head_dim_worked_out;
  return (
    <Panel title="Result" subtitle={`${what}${allTyped ? ', from facts typed by hand' : ''}. Free memory is each node's latest sample.`}>
      {stale ? (
        <div className="fit-stale">
          <Banner
            tone="stale"
            title="Inputs changed since this estimate"
            text="Press Estimate to update the verdicts for the current values."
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
      <Table caption="Whether the model fits on each node" columns={COLUMNS} rows={nodes} rowKey={(n) => n.node_id} empty="This console has no nodes." />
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
