import { useState } from 'react';
import { Link, useSearch } from 'wouter';
import { Badge } from '../../../design/components/Badge';
import { ProblemBanner } from '../../../design/components/Banner';
import { Button } from '../../../design/components/Button';
import { Panel } from '../../../design/components/Panel';
import { Select } from '../../../design/components/Select';
import { formatDuration } from '../../../lib/format';
import type { BenchSpec } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { useConnection } from '../../../store/connection';
import type { EngineReport } from '../../fit/engineReport';
import { EngineFields } from '../../fit/EngineFields';
import { cacheLimits, EMPTY_ENGINE, type EngineForm } from '../../fit/profile';
import { GoalFields } from '../../fit/GoalFields';
import { AGENT_DEFAULTS, agentLabel, goalForm, parseGoals, tokenLabel, tokens } from '../../fit/goals';
import { useCatalog } from '../hooks';
import { endpoints, suggestedTarget, useEndpoints, type LiveTarget } from './endpoints';
import { TestResults } from './TestResults';
import { codingUrl } from './url';
import { is1214, usePackedCache } from './usePackedCache';
import { useCodingSequence } from './useCodingSequence';
import { buildTrials, provisionedBalance, type Endpoint, type TestPlan } from './workload';
import '../../fit/coding.css';
import './test.css';

function initialGoals(q: URLSearchParams) {
  const form = goalForm();
  for (const [key, name] of [['max_agents','agents'], ['min_context','min'], ['goal_context','context'], ['reply_tokens','reply']] as const) {
    const value = q.get(name);
    if (value !== null) form[key] = name === 'agents' ? value : tokens(value) ? tokenLabel(tokens(value)) : value;
  }
  return form;
}

export function CodingTest() {
  const catalog = useCatalog({ poll: true });
  const spec = catalog.load.state === 'ready' ? catalog.load.data.find((s) => s.id === 'llm-inference') : undefined;
  const [plan, setPlan] = useState<TestPlan | null>(null);
  const { start, stop, state, reset } = useCodingSequence();
  const q = new URLSearchParams(useSearch());

  return (
    <div className="view view--narrow coding-test">
      <header>
        <h1>Test coding agents</h1>
        <p>Check prompt size, first-token time and decode speed on a running model. <Link href="/fit">Plan a model load</Link></p>
      </header>
      {plan && state.phase !== 'idle' ? (
        <TestResults plan={plan} state={state} onStop={stop} onReset={() => { reset(); setPlan(null); }} />
      ) : catalog.load.state === 'error' ? <ProblemBanner problem={catalog.load.problem} />
        : catalog.load.state === 'loading' ? <p role="status">Loading the benchmark catalog…</p>
        : !spec ? <p>LLM inference is unavailable. Check that benchmarks are enabled on the agent.</p>
        : <Setup key={q.toString()} spec={spec} q={q} onStart={(config, target) => {
          setPlan(config);
          start(config.target.node, config.trials.map((t) => t.job), {
            windows: config.trials.map((t) => t.window),
            expectedBoot: config.target.packed ? { context: 500000, engine: 'vLLM' } : undefined,
            current: () => {
              if (target) return endpoints().some((t) => t.id === target.id);
              if (useCluster.getState().nodes[config.target.node]?.status !== 'online') return false;
              // A previously manual address has started reporting a live identity. Require
              // a fresh review before relying on the imported launch for that process.
              return !config.target.packed || !endpoints().some((t) =>
                t.node === config.target.node && t.url === config.target.url);
            },
          });
        }} />}
      <Link href="/benchmarks">All benchmarks and history</Link>
    </div>
  );
}

interface SetupProps {
  spec: BenchSpec;
  q: URLSearchParams;
  onStart: (config: TestPlan, target?: LiveTarget) => void;
}

function Setup({ spec, q, onStart }: SetupProps) {
  const live = useConnection((s) => s.status === 'live');
  const order = useCluster((s) => s.order);
  const nodes = useCluster((s) => s.nodes);
  const demo = useCluster((s) => !!s.cluster?.demo);
  const current = useEndpoints();
  const available = live ? current : [];
  const [choice, select] = useState<string | null>(null);
  const [manual, setManual] = useState({ node: q.get('node') ?? '', url: '', model: '' });
  const [form, setForm] = useState(() => initialGoals(q));
  const [compare, setCompare] = useState(!q.has('context') || q.get('compare') === '1');
  const [ramp, setRamp] = useState(true);
  const [sample, setSample] = useState(128);
  const [api, setApi] = useState<'chat' | 'completions'>('chat');
  const requested = suggestedTarget(q, available);
  const match = choice === null ? requested : available.find((e) => e.id === choice);
  const typed = choice === 'manual';
  const detected = typed ? available.find((t) => t.node === manual.node &&
    t.url === codingUrl(manual.url) && t.model === manual.model.trim()) : match;
  const [input, setInput] = useState<{
    key: string; data: EngineForm; report?: EngineReport; confirmed?: boolean;
  } | null>(null);
  const selected: Endpoint | undefined = detected ?? (typed ? {
    node: manual.node, url: manual.url.trim(), model: manual.model.trim(), limit: null,
  } : undefined);
  const key = JSON.stringify(selected);
  const connected = live && selected && nodes[selected.node]?.status === 'online';
  // Dropping the old state matters for A → offline/B → A. A matching ID after a gap
  // cannot establish that this startup report still describes the running server.
  if (input && (!connected || input.key !== key)) setInput(null);
  const entered = connected && !selected.profile && input?.key === key ? input.data : null;
  const limits = entered && cacheLimits(entered);
  const imported = entered && input ? input.report : undefined;
  const reference = q.get('deepseek');
  const expectedSlots = reference ? q.get('slots') : null;
  const plannedSlots = is1214(selected?.model) && (expectedSlots === '4' || expectedSlots === '16')
    ? Number(expectedSlots) : undefined;
  const { cache, message } = usePackedCache(selected, detected, imported, reference, expectedSlots);
  const packed = entered && input?.confirmed ? cache : undefined;
  const endpoint = selected && {
    ...selected, plannedSlots, ...(limits ? { profile: limits, suppliedLimits: true, packed } : {}),
  };
  const goals = parseGoals(form);
  const estimate = live && endpoint && nodes[endpoint.node]?.status === 'online' && goals &&
    (!entered || limits) ? provisionedBalance(endpoint, goals) : undefined;
  const hint = reference ? 'DeepSeek 1214 · ' + reference : q.get('recipe') ?? q.get('model') ?? q.get('node');
  const plan = !live ? 'Reconnect to the console to test this workload.'
    : !endpoint ? hint && choice === null ? 'Select the running model for ' + hint + '.' : 'Choose the running model to test.'
    : !connected ? 'Select an online client node.'
    : entered && !limits ? 'Confirm all engine limits or clear the option to use only detected limits.'
    : !goals ? 'Use 1–8 agents, a positive reply reserve below the minimum, and a target no smaller than the minimum.'
    : buildTrials({ spec, goals, target: endpoint, api, compare, demo, ramp, sample });

  return (
    <>
      <Panel title="Serving endpoint" subtitle="One benchmark client drives all streams on this endpoint. A split model has one head.">
        <div className="coding-profile">
          <label htmlFor="coding-endpoint">Model
            <Select id="coding-endpoint" value={typed ? 'manual' : match?.id ?? ''} onChange={(e) => { select(e.target.value); setInput(null); }}>
              <option value="" disabled>Choose a ready model…</option>
              {available.map((t) => (
                <option key={t.id} value={t.id}>{t.model} · {t.node} port {t.port}</option>
              ))}
              <option value="manual">Enter an endpoint and exact model ID</option>
            </Select>
          </label>
          {typed ? (
            <div className="coding-profile__fields">
              <label htmlFor="coding-client">Client node
                <Select id="coding-client" value={manual.node} onChange={(e) => { setInput(null); setManual({ ...manual, node: e.target.value }); }}>
                  <option value="" disabled>Select…</option>
                  {order.map((id) => <option key={id} value={id}>{id}</option>)}
                </Select>
              </label>
              <label>Endpoint<input className="input" spellCheck={false} placeholder="http://127.0.0.1:8000" value={manual.url} onChange={(e) => { setInput(null); setManual({ ...manual, url: e.target.value }); }} /></label>
              <label>Exact model ID<input className="input" spellCheck={false} autoComplete="off" value={manual.model} onChange={(e) => { setInput(null); setManual({ ...manual, model: e.target.value }); }} /></label>
            </div>
          ) : null}
          {detected ? (
            <p>{detected.engine} · {detected.url}
              {detected.limit ? ' · ' + tokenLabel(detected.limit) + ' per request' : ''}
              {detected.profile ? ' · ' + tokenLabel(detected.profile.pool_tokens) +
                (detected.profile.whole_windows ? ' equivalent tokens at the configured limit' : ' shared cache tokens') + ', from the launched recipe' : ''}
            </p>
          ) : choice && !typed ? <p role="alert">The selected server changed or stopped reporting. Choose a ready model again.</p> : null}
          {reference && !is1214(selected?.model) ? <p>The planned 1214 configuration is only a hint. Choose its running endpoint to verify it.</p> : null}
          {plannedSlots === 4 ? (
            <p>Your 1214 plan uses 4 scheduler slots. This test runs at most 4 agents at once. Server limits may reduce that count.</p>
          ) : null}
          {detected?.cacheAtLimit && detected.limit ? (
            <p>Live cache report · {tokenLabel(detected.cacheAtLimit)} equivalent tokens at {tokenLabel(detected.limit)} per request.{!packed ? ' Counts only full windows.' : ''}</p>
          ) : null}
          {connected && !selected.profile && selected.model && selected.url ? (
            <>
              {!entered ? <p>{!selected.limit ? 'The per-request window is unverified. ' : ''}
                {selected.cacheAtLimit ? 'The scheduler limit is unknown.' : 'The shared cache capacity is unknown.'} Confirm available room on the server before testing.</p> : null}
              <label className="coding-check">
                <input type="checkbox" checked={!!entered} onChange={(e) => { setInput(e.target.checked ? { key, data: EMPTY_ENGINE } : null); }} />
                Use startup limits for this endpoint
              </label>
              {is1214(selected.model) && !packed ? (
                <p>For the 1214 EXL3 projection, read the head’s complete vLLM startup log for this process. The gateway and upstream share a single cache. The public recipe defaults to four scheduler slots.</p>
              ) : null}
              {entered ? (
                <EngineFields key={key} form={entered} set={(data, report) => { setInput({ key, data, report }); }} packed={!!packed} />
              ) : null}
              {message ? <p role="status">{message}</p> : null}
              {cache && entered && input ? (
                <label className="coding-check">
                  <input type="checkbox" checked={!!packed} onChange={(e) => { setInput({ ...input, confirmed: e.target.checked }); }} />
                  I verified this 1214 EXL3 e23 boot on both Sparks with {cache.slots} slots, packed FP8, five DSpark tokens{cache.configuration.endsWith('4096') ? ', mid-prefill cache release off' : ''} and the {cache.configuration} settings. Use its projected windows.
                </label>
              ) : null}
            </>
          ) : null}
        </div>
      </Panel>
      <Panel title="Workload" subtitle="1K = 1,024 tokens. Each window includes input and room for the reply.">
        <GoalFields form={form} set={setForm} />
        <div className="coding-tools">
          <Select aria-label="Inference API" value={api} onChange={(e) => { setApi(e.target.value as 'chat' | 'completions'); }}>
            <option value="chat">Chat completions</option>
            <option value="completions">Completions</option>
          </Select>
          <Select aria-label="Stream counts" value={ramp ? 'ramp' : 'one'} onChange={(e) => { setRamp(e.target.value === 'ramp'); }}>
            <option value="ramp">Ramp up from one agent</option>
            <option value="one">Planned count only</option>
          </Select>
          <Select aria-label="Reply sample" value={sample} onChange={(e) => { setSample(Number(e.target.value)); }}>
            {[128, 512, 1024, 4096].map((n) => <option key={n} value={n}>Sample up to {tokenLabel(n)} reply tokens</option>)}
          </Select>
          <label className="coding-check">
            <input type="checkbox" checked={compare} onChange={(e) => { setCompare(e.target.checked); }} />
            Compare windows from minimum to target
          </label>
        </div>
        {estimate && endpoint && goals ? (
          <div className="coding-profile coding-balance" role="status">
            <p><strong>{agentLabel(estimate.agents)} × {tokenLabel(estimate.window)}</strong> · {tokenLabel(estimate.window - goals.reply_tokens)} input and {tokenLabel(goals.reply_tokens)} reply each.</p>
            <p>Estimated for an idle server from {endpoint.packed ? 'the confirmed 1214 cache layout' : endpoint.suppliedLimits ? 'the limits you supplied' : endpoint.profile ? 'the launched recipe' : 'the advertised cache'}. Existing requests can reduce this capacity.</p>
          </div>
        ) : null}
        {endpoint?.packed && compare ? (
          <p>Checks up to four windows, prioritizing the longest context that each agent count can hold.</p>
        ) : null}
        {goals && goals.goal_context !== AGENT_DEFAULTS.goal_context && !compare ? <p>Only the target window is scheduled, capped at the known server limit.</p> : null}
        {typeof plan === 'string' ? <p role="status">{plan}</p> : null}
      </Panel>
      {typeof plan === 'string' ? null : (
        <Review key={JSON.stringify(plan)} plan={plan} start={() => { onStart(plan, detected); }} />
      )}
    </>
  );
}

function Review({ plan, start }: { plan: TestPlan; start: () => void }) {
  const [confirmed, confirm] = useState(false);
  const { target, trials, demo } = plan;
  const requests = trials.reduce((n, t) => n + t.count, 0);
  const input = trials.reduce((n, t) => n + t.count * Number(t.job.prompt_tokens), 0);
  const seconds = trials.every((t) => t.duration !== null) ? trials.reduce((n, t) => n + (t.duration ?? 0), 0) : null;
  return (
    <Panel title="Review load" actions={<Badge tone={demo ? 'accent' : 'warn'}>{demo ? 'Simulated' : 'Heavy load'}</Badge>}>
      <div className="coding-profile">
        <p><strong>{requests} requests · ~{input.toLocaleString('en')} input tokens</strong>
          {seconds && !demo ? ' · roughly ' + formatDuration(seconds) : ''}
        </p>
        <div className="coding-trials">
          {trials.map((trial) => (
            <div className="coding-trial" key={trial.window}>
              <strong>{tokenLabel(trial.window)} window</strong>
              <span>~{Number(trial.job.prompt_tokens).toLocaleString('en')} input each</span>
              <span>{trial.levels.join(' → ')} {trial.agents === 1 ? 'stream' : 'streams'}</span>
              <span>{trial.count} requests</span>
            </div>
          ))}
        </div>
        {trials.some((t) => t.agents < plan.goals.max_agents) || trials.at(-1)?.window !== plan.goals.goal_context ? (
          <p>The selected plan or the server’s per-request, cache or scheduler limits reduce this workload.</p>
        ) : null}
        <p>
          Each level sends one wave of synthetic text with distinct request prefixes. It allows {tokenLabel(plan.guard)} for tokenization differences and samples up to {String(trials[0]?.job.max_tokens)} reply tokens. Actual output may stop earlier. This measures serving performance. Coding accuracy and sustained cache residency require separate tests.
        </p>
        <p>Keep this tab open for later sweeps. Leaving or disconnecting stops the sequence. A running sweep can continue in History.</p>
        <label className="coding-check">
          <input type="checkbox" checked={confirmed} onChange={(e) => { confirm(e.target.checked); }} />
          {demo ? 'Run this demo on ' : 'I’m ready to put this load on '}{target.model} from {target.node}.
        </label>
        <div><Button variant="primary" disabled={!confirmed} onClick={start}>Start coding test</Button></div>
      </div>
    </Panel>
  );
}
