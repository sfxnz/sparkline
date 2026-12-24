import { FileSearch } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { Button } from '../../design/components/Button';
import { Panel } from '../../design/components/Panel';
import { Select } from '../../design/components/Select';
import { formatBytes } from '../../lib/format';
import type { KvDtype, ModelFacts, Recipe } from '../../lib/types';
import { CodingPlanner } from './CodingPlanner';
import { DeepSeekModel } from './DeepSeekModel';
import { deepSeekSource, EXL3_PLAN, NATIVE } from './deepseekSource';
import { EngineFields } from './EngineFields';
import { recipeRequest, tokenLabel } from './goals';
import { KV_DTYPES } from './model';
import { EMPTY_ENGINE, servingProfile } from './profile';

type DeepSeekHint = 'exl3' | 'native' | 'related';
type Local = { label: string; facts: ModelFacts } | { deepSeek: DeepSeekHint } | 'loading' | { error: string } | null;

interface Props {
  recipes: Recipe[];
  loading: boolean;
  unavailable: boolean;
  children: ReactNode;
}

export function ModelSources({ recipes, loading, unavailable, children }: Props) {
  const [, navigate] = useLocation();
  const q = new URLSearchParams(useSearch());
  const requested = q.get('recipe');
  const custom = !requested && q.get('profile') === '1';
  const local = !requested && !custom && q.get('local') === '1';
  const deepSeek = requested || custom || local ? null
    : deepSeekSource(q.get('repo')) ?? (q.get('deepseek') === '1214' ? 'exl3' : null);
  const profiles = recipes.filter((r) => r.capacity && !r.servable);
  const chosen = profiles.find((r) => r.repo === requested);
  const [read, setRead] = useState<Local>(null);
  const selection = useRef(0);
  const picker = useRef<HTMLInputElement>(null);

  const open = async (files: File[]) => {
    if (!files.length) return;
    const id = ++selection.current;
    setRead('loading');
    navigate('/fit?local=1');
    try {
      const { inspectDeepSeek, readLocalModel } = await import('./localModel');
      const match = await inspectDeepSeek(files);
      if (selection.current !== id) return;
      const result = match ? { deepSeek: match } : await readLocalModel(files);
      if (selection.current === id) setRead(result);
    } catch (e) {
      if (selection.current === id) setRead({ error: e instanceof Error ? e.message : 'Cannot read this model.' });
    }
  };

  return (
    <div className="view view--narrow fit-view">
      <h1 className="visually-hidden">Will it fit?</h1>
      <div className="fit-sources">
        <div className="fit-sources__intro">
          <h2>Plan a model load</h2>
          <p>Compare up to 8 coding agents with 128K–256K each, including reply space.</p>
        </div>
        <div className="fit-presets__list" role="group" aria-label="Model source">
          <Link href="/fit" className={`btn btn--sm btn--${!requested && !local && !custom && !deepSeek ? 'primary' : 'secondary'}`}>Repo or model details</Link>
          <input
            type="file" multiple hidden ref={picker} accept=".gguf,.safetensors,.json" aria-label="Local model files"
            onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void open(files); }}
          />
          <Button size="sm" variant={local ? 'primary' : 'secondary'} icon={<FileSearch />} onClick={() => { picker.current?.click(); }}>
            Open local files
          </Button>
          <Link href="/fit?profile=1" className={`btn btn--sm btn--${custom ? 'primary' : 'secondary'}`}>Engine limits</Link>
          <Link href={EXL3_PLAN} className={`btn btn--sm btn--${deepSeek === 'exl3' ? 'primary' : 'secondary'}`}>DeepSeek 1214 · vLLM</Link>
          {profiles.length || requested ? (
            <Select size="sm" aria-label="Serving recipe" value={requested ?? ''} onChange={(e) => {
              const repo = e.target.value;
              navigate(repo ? '/fit?recipe=' + encodeURIComponent(repo) : '/fit');
            }}>
              <option value="">Choose a recipe…</option>
              {profiles.map((r) => <option key={r.repo} value={r.repo}>{r.name ?? r.repo}</option>)}
              {requested && !chosen ? <option value={requested}>{requested}</option> : null}
            </Select>
          ) : null}
        </div>
        {!custom && !requested && !deepSeek ? <p>Select one GGUF, or config.json with all safetensors shards and their index. For DeepSeek V4.1, config.json alone can suggest a profile. Files stay in your browser. Only sizing data or your chosen profile goes to the console.</p> : null}
      </div>
      {requested ? (
        loading ? <p role="status">Loading recipes…</p>
          : chosen && !unavailable ? <RecipeModel recipe={chosen} key={chosen.repo} />
          : <p role="alert">A current profile for that recipe isn’t available. Check the recipe list or enter the engine limits.</p>
      ) : custom ? <CustomProfile /> : local ? (
        !read ? <p>Open the model files on this computer to inspect their metadata.</p>
          : read === 'loading' ? <p role="status">Reading local model metadata…</p>
          : 'error' in read ? <p role="alert">{read.error}</p>
          : 'deepSeek' in read ? <DeepSeekChoice hint={read.deepSeek} />
          : <LocalModel key={JSON.stringify(read)} result={read} />
      ) : deepSeek === 'exl3' ? <DeepSeekModel /> : deepSeek === 'native' ? <DeepSeekChoice /> : children}
    </div>
  );
}

function DeepSeekChoice({ hint }: { hint?: DeepSeekHint }) {
  const title = hint === 'related' ? 'DeepSeek V4.1' : 'DeepSeek V4.1 Flash 1214';
  const detail = hint === 'related' ? 'The config resembles this family. Check the revision and quantization.'
    : hint === 'exl3' ? 'The config matches the EXL3 profile.'
    : 'The original weights are larger than the EXL3 conversion. Use your engine limits for the original model.';
  return (
    <Panel title={title} subtitle={hint ? 'Local config only · Weights and launch settings unverified' : NATIVE} className="coding-plan">
      <div className="coding-profile">
        <p>{detail}</p>
        <p>Disk size alone can’t predict memory use. The 1214 EXL3 reference uses vLLM on two Sparks with Engram tables on NVMe and a compressed cache.</p>
        <div className="fit-presets__list">
          <Link href="/fit?profile=1" className={`btn btn--sm btn--${hint === 'exl3' ? 'secondary' : 'primary'}`}>Use my engine limits</Link>
          <Link href={EXL3_PLAN} className={`btn btn--sm btn--${hint === 'exl3' ? 'primary' : 'secondary'}`}>Review 1214 EXL3 reference</Link>
        </div>
      </div>
    </Panel>
  );
}

function LocalModel({ result }: { result: { label: string; facts: ModelFacts } }) {
  const [kv, setKv] = useState<KvDtype>('bf16');
  const { label, facts } = result;
  return (
    <>
      <Panel title="Local model" subtitle={label} className="coding-plan">
        <div className="coding-profile__info">
          <span>{formatBytes(facts.weights_bytes)} weights</span>
          <span>{facts.hybrid ? `${facts.hybrid.attention_layers} of ${facts.num_layers} KV layers` : `${facts.num_layers} layers`} · {facts.num_kv_heads} KV heads · {facts.head_dim} dimensions</span>
          <Select aria-label="KV cache dtype" size="sm" value={kv} onChange={(e) => { setKv(e.target.value as KvDtype); }}>
            {KV_DTYPES.map((x) => <option key={x.value} value={x.value}>{x.label} KV</option>)}
          </Select>
        </div>
      </Panel>
      <CodingPlanner source={{ facts, kv_dtype: kv }} label={label} />
    </>
  );
}

function RecipeModel({ recipe }: { recipe: Recipe }) {
  const source = recipeRequest(recipe);
  if (!source || !('profile' in source)) return null;
  const p = source.profile;
  return (
    <>
      <Panel title={recipe.name ?? recipe.repo} subtitle={recipe.models.join(' + ')} className="coding-plan" actions={<Link href="/recipes" className="btn btn--secondary btn--sm">Review recipes</Link>}>
        <div className="coding-profile">
          <div className="coding-profile__info">
            <span>{p.ranks === 2 ? 'Two Sparks · TP2' : 'One Spark'}</span>
            <span>{formatBytes(p.bytes_per_rank)} reserved per rank</span>
            <span>{recipe.min_available_gib} GiB free required per node</span>
          </div>
          <p>Uses the current catalog profile for this specific model and engine. Review the pinned revision, checks and assigned nodes in Serve before launch.</p>
        </div>
      </Panel>
      <CodingPlanner source={source} label={recipe.name ?? recipe.repo} recipe={recipe.repo} />
    </>
  );
}

function CustomProfile() {
  const [form, set] = useState(EMPTY_ENGINE);
  const profile = servingProfile(form);
  return (
    <>
      <Panel title="Engine limits" subtitle="Use one exact model, quantization and launch configuration. This works with compressed caches, offloaded weights and fixed slots.">
        <div className="coding-profile">
          <EngineFields form={form} set={set} beforeLoad />
          <p>Include weights, runtime and the entire cache in the memory needed per GPU. Sparkline separately keeps 4 GiB available on unified nodes.</p>
          {!profile ? <p>Enter positive values for every field. Use exact token counts or binary K, such as {tokenLabel(262144)}.</p> : null}
        </div>
      </Panel>
      {profile ? <CodingPlanner source={{ profile }} label="User-supplied serving profile" /> : null}
    </>
  );
}
