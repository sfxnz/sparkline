import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'wouter';
import { Badge } from '../../design/components/Badge';
import { ProblemBanner } from '../../design/components/Banner';
import { Button } from '../../design/components/Button';
import { Panel } from '../../design/components/Panel';
import { Select } from '../../design/components/Select';
import { problemOf } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import type { CacheMode, CapacityOption, CapacityRequest, CapacitySource, CodingPlan, Placement } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { GoalFields } from './GoalFields';
import { LaunchComparison } from './LaunchComparison';
import { agentLabel, goalForm, optionLabel, parseGoals, tokenLabel, tokens } from './goals';
import { budgetText } from './model';
import { useCodingPlan } from './useCodingPlan';
import './coding.css';

const methods: Record<Placement, string> = { single: 'One model copy', replicas: 'Independent copies', tp2: 'Two-node split' };

interface Props {
  source: CapacitySource;
  label: string;
  recipe?: string;
}

export function CodingPlanner({ source, label, recipe }: Props) {
  const [form, setForm] = useState(() => goalForm());
  const [limit, setLimit] = useState('');
  const [placement, setPlacement] = useState<CapacityRequest['placement']>('auto');
  const [only, setOnly] = useState('');
  const order = useCluster((s) => s.order);
  const demo = useCluster((s) => s.cluster?.demo);
  const fixed = 'profile' in source ? source.profile : null;
  const split = fixed?.ranks === 2 || 'launch' in source;
  const needLimit = 'facts' in source && source.facts.max_context === null;
  const goals = parseGoals(form);
  const data = 'facts' in source && needLimit ? { ...source, facts: { ...source.facts, max_context: tokens(limit) || null } } : source;
  const request: CapacityRequest | null = goals ? {
    ...data, ...goals,
    placement: split ? 'tp2' : recipe ? 'single' : placement,
    ...(only && !split && placement !== 'tp2' ? { node_ids: [only] } : {}),
  } : null;
  const { live, load, isFetching, reload } = useCodingPlan(request);

  return (
    <Panel
      title="Coding agent plan"
      id="coding-plan"
      subtitle={label}
      className="coding-plan"
      actions={
        <Button size="sm" icon={<RefreshCw />} disabled={!live || !request || isFetching} onClick={reload}>Refresh memory</Button>
      }
    >
      <GoalFields form={form} set={setForm} />
      <div className="coding-tools">
        {needLimit ? (
          <label>
            Model limit
            <input className="input num" placeholder="e.g. 256K" value={limit} onChange={(e) => { setLimit(e.target.value); }} />
          </label>
        ) : null}
        {!recipe && !split ? (
          <Select aria-label="Deployment" value={placement} onChange={(e) => { setPlacement(e.target.value as CapacityRequest['placement']); }}>
            <option value="auto">{fixed ? 'One or more copies' : 'Compare all deployments'}</option>
            <option value="single">One GPU</option>
            {!fixed ? <option value="replicas">One or more independent copies</option> : null}
            {!fixed ? <option value="tp2">Two Sparks · TP2</option> : null}
          </Select>
        ) : null}
        {!split && placement !== 'tp2' ? (
          <Select aria-label="Eligible nodes" value={only} onChange={(e) => { setOnly(e.target.value); }}>
            <option value="">All nodes</option>
            {order.map((node) => <option value={node} key={node}>{node} only</option>)}
            {only && !order.includes(only) ? <option value={only}>{only} unavailable</option> : null}
          </Select>
        ) : null}
        <span>1K = 1,024 tokens · Includes the reply</span>
      </div>
      {!request ? (
        <p role="alert">Use 1–8 agents. Choose a minimum of at least 1K, a target at least as large, and a positive reply reserve below the minimum.</p>
      ) : !live ? <p role="status">Waiting for live cluster memory.</p>
        : load.state === 'loading' ? <p role="status">Checking current memory on the cluster…</p>
        : load.state !== 'ready' ? <ProblemBanner problem={problemOf(load.error, 'check available memory')} />
        : <Plan key={JSON.stringify(request)} plan={load.data} request={request} demo={!!demo} recipe={recipe} />}
    </Panel>
  );
}

function Plan({ plan, request, demo, recipe }: { plan: CodingPlan; request: CapacityRequest; demo: boolean; recipe?: string }) {
  const [selected, setSelected] = useState<number | null>(null);
  const choices = Array.from({ length: request.max_agents }, (_, i) => plan.options.find((opt) => opt.agents === i + 1));
  const best = plan.recommended;
  const view = best && (choices.find((o) => o?.agents === selected) ?? best);
  const profile = 'profile' in request ? request.profile : null;
  const launch = plan.launch_options?.find((p) => p.configuration === plan.selected_configuration);
  const total = plan.context_limit;
  const hybrid = 'facts' in request ? request.facts.hybrid : null;
  const short = total !== null && total < request.min_context;
  const compare = view && view.placement !== 'replicas' && request.goal_context <= 262144 &&
    (view.agents !== request.max_agents || view.context_tokens !== request.goal_context);
  const showSplit = request.placement === 'tp2' || request.placement === 'auto' && !profile;
  return (
    <>
      <div className="coding-plan__summary">
        <div>
          <Badge tone={best ? 'accent' : 'warn'}>{demo ? 'Simulated' : 'Memory estimate'}</Badge>
          {best ? (
            <>
              <h3>{optionLabel(best)}</h3>
              <p>{tokenLabel(best.input_tokens)} for code, history and tools · {tokenLabel(request.reply_tokens)} for the reply.</p>
              <p>{methods[best.placement]} · {best.allocations.map((rank) => rank.node_id).join(' + ')}</p>
            </>
          ) : (
            <>
              <h3>{total === null ? 'Context limit needed' : 'No matching plan'}</h3>
              <p>{plan.issue}</p>
            </>
          )}
        </div>
        <div className="coding-plan__cost">
          {total !== null ? <p>Per-request limit <strong>{tokenLabel(total)}</strong></p> : null}
          {launch ? (
            <>
              <p>{best ? 'Selected' : 'Reference'} KV per Spark <strong>{formatBytes(launch.cache_bytes)}</strong></p>
              <p>Prefill batch <strong>{launch.prefill_tokens.toLocaleString('en')} tokens</strong></p>
            </>
          ) : profile ? (
            <>
              <p>{profile.whole_windows ? 'Equivalent cache at limit' : 'Cache per instance'} <strong>{tokenLabel(profile.pool_tokens)} tokens</strong></p>
              <p>Scheduler limit <strong>{agentLabel(profile.max_sequences)}</strong></p>
            </>
          ) : 'facts' in request && plan.kv_bytes_per_token ? (
            <>
              <p>Weights <strong>{formatBytes(request.facts.weights_bytes)}{request.facts.weights_upper_bound ? ' upper bound' : ''}</strong></p>
              {hybrid ? <p>{hybrid.attention_layers} of {request.facts.num_layers} layers store KV · <strong>{formatBytes(hybrid.state_bytes_per_stream)}</strong> recurrent state per agent</p> : null}
              <p>KV per token <strong>{formatBytes(plan.kv_bytes_per_token)} · {request.kv_dtype}</strong></p>
            </>
          ) : null}
        </div>
      </div>
      {launch && plan.launch_options ? <LaunchComparison plan={plan} options={plan.launch_options} selected={launch} /> : null}
      {hybrid ? (
        <p className="coding-plan__assumption">Text generation with one float32 state per linear layer on each rank. Use engine limits for extra checkpoints, speculative decoding or images.</p>
      ) : null}
      {best && view ? (
        <div className="coding-plan__compare">
          <div>
            <h3>Context per agent</h3>
            <div className="coding-chart" role="group" aria-label="Compare agent counts">
              {choices.map((o, index) => (
                <button
                  key={index}
                  className="coding-chart__option"
                  type="button"
                  aria-pressed={o?.agents === view.agents}
                  disabled={!o}
                  onClick={() => { setSelected(o?.agents ?? null); }}
                >
                  <span>{agentLabel(index + 1)}</span>
                  <span className="coding-chart__track" aria-hidden="true">
                    {o ? <span style={{ width: String(100 * o.context_tokens / request.goal_context) + '%' }} /> : null}
                  </span>
                  <span className="num">{o ? tokenLabel(o.context_tokens) : 'No fit'}</span>
                  <span>{o?.agents === best.agents ? 'Best' : ''}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="coding-plan__placement">
            <h3>{optionLabel(view)}</h3>
            <p>{methods[view.placement]} · {tokenLabel(view.agents * view.context_tokens)} total tokens</p>
            {view.placement === 'tp2' ? (
              <p>Both ranks serve the same requests. {launch ? 'Each rank stores its own copy of the cache.' : profile ? 'One shared cache budget.' : 'Assumes the engine can split weights evenly across these two Sparks.'}</p>
            ) : view.placement === 'replicas' ? (
              <p>Run a full copy on each listed node and route agents as shown. Test each endpoint separately.</p>
            ) : null}
            {view.allocations.map((a, i) => (
              <div key={a.node_id} className="coding-rank">
                <span><strong>{a.node_id}</strong> · {view.placement === 'tp2' ? 'shared' : agentLabel(a.agents)}</span>
                <span>{formatBytes(a.required_bytes)} needed · {formatBytes(a.spare_bytes)} spare{launch ? ' after OS reserve' : ''}</span>
                {view.placement !== 'tp2' || i === view.allocations.length - 1 ? (
                  <Link href={testHref(request, view, view.placement === 'tp2' ? view.allocations[0]?.node_id ?? a.node_id : a.node_id, a.agents, recipe, launch?.configuration)} className="btn btn--secondary btn--sm">
                    {view.placement === 'replicas' ? 'Test on ' + a.node_id : 'Review test after launch'}
                  </Link>
                ) : null}
              </div>
            ))}
            {compare && view.allocations[0] ? (
              <Link href={testHref(request, view, view.allocations[0].node_id, request.max_agents, recipe, launch?.configuration, true)}>
                Compare full plan · up to {agentLabel(request.max_agents)} and {tokenLabel(request.goal_context)}
              </Link>
            ) : null}
            <p>Tests require a running endpoint. This estimate doesn’t measure speed.</p>
          </div>
        </div>
      ) : null}
      {!short ? (
        <details open={!best} className="coding-details">
          <summary>Memory on {plan.devices.length} {plan.devices.length === 1 ? 'node' : 'nodes'}</summary>
          {plan.devices.map(({ node_id, budget, excluded }) => {
            const detail = budgetText(budget);
            const need = request.placement === 'tp2' ? plan.tp2_min_bytes : plan.single_min_bytes;
            const gap = budget.kind !== 'unknown' && need ? need - budget.bytes : 0;
            return (
              <div className="coding-budget" key={node_id}>
                <strong>{node_id}</strong>
                <span>{detail.value}</span>
                <span>{detail.detail}{excluded ? ' · ' + excluded : gap > 0 ? ' · ' + formatBytes(gap) + ' short for ' + (request.placement === 'tp2' ? 'a rank' : 'one copy') : ''}</span>
              </div>
            );
          })}
          {plan.single_min_bytes && request.placement !== 'tp2' ? <p>One copy at {tokenLabel(request.min_context)} needs {formatBytes(plan.single_min_bytes)}.</p> : null}
          {showSplit ? <p>{plan.tp2_issue ?? ('A split at the minimum needs ' + formatBytes(plan.tp2_min_bytes ?? 0) + ' on each rank.')}</p> : null}
          <p>Fresh load using current free memory. Existing servers keep their allocations. Unified nodes keep 4 GiB free for the OS. Dedicated nodes use the GPU with the most free VRAM.</p>
        </details>
      ) : null}
      <details className="coding-details">
        <summary>How Sparkline chose this balance</summary>
        <p>Every agent gets at least {tokenLabel(request.min_context)}, including a {tokenLabel(request.reply_tokens)} reply. Sparkline weighs meeting the agent count and reaching the context goal equally. It minimizes the sum of squared percentage gaps. Ties favor longer context, then more agents and fewer nodes.</p>
        <p>{launch
          ? 'The packed cache has 43 sliding groups, four groups that grow with context and three compressor rings. Sparkline budgets two in-flight prefill batches and 17 speculative positions. It reserves a null block and rounds constrained windows down to 1K.'
          : profile?.whole_windows
          ? 'The engine reports equivalent tokens at the configured window. Each agent counts as one entire window, even with a shorter prompt. The per-rank reservation includes the complete cache.'
          : profile ? 'The fixed memory per rank includes the runtime and cache. Requests fill ' + String(profile.partitions) + (profile.partitions === 1 ? ' partition' : ' equal partitions') + ' in blocks of ' + tokenLabel(profile.block_tokens) + ' tokens. A request stays in one partition.'
          : 'Each full copy pays for weights once, an independent KV cache per agent and 20% runtime overhead. Memory-limited windows round down in 8K steps. A two-node estimate divides the weights and KV heads evenly, replicating a single KV head.'}</p>
        <p>Confirm engine and hardware compatibility before launch. Reserve extra space for drafts, adapters and offloading, or use the exact serving profile.</p>
      </details>
    </>
  );
}

function testHref(request: CapacityRequest, option: CapacityOption, node: string, agents: number, recipe?: string, mode?: CacheMode, compare = false) {
  const q = new URLSearchParams({
    node,
    agents: String(agents),
    context: String(compare ? request.goal_context : option.context_tokens),
    min: String(request.min_context),
    reply: String(request.reply_tokens),
  });
  if (recipe) q.set('recipe', recipe);
  if (compare) q.set('compare', '1');
  if (mode && 'launch' in request) {
    q.set('deepseek', mode);
    q.set('slots', String(request.launch.scheduler_slots ?? 16));
  }
  return '/benchmarks/coding?' + q.toString();
}
