import { benchApi, problemOf, recipesApi } from '../../lib/api';
import { dataOf } from '../../lib/loadable';
import { MODEL_RE, modelServerEndpoint } from '../../lib/modelEndpoint';
import type { BenchRun, Problem } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useConnection } from '../../store/connection';
import { useServes } from '../../store/serve';
import { QUICK_REQUESTS, VALIDATION_REQUESTS, WORKLOADS } from './llmWorkload';
import { inferenceClients, inferenceRecipeText, str } from './model';

interface Start {
  waiting?: boolean;
  problem?: Problem;
  params?: Record<string, unknown>;
  nodes?: string[];
  origin?: string;
}

function unavailable(cause: string, fix = 'Open the active model server or a saved inference run and try again.'): Start {
  return { problem: {
    message: 'Couldn’t open this inference benchmark',
    cause,
    fix,
  } };
}

function repeat(run: BenchRun, validation: boolean, client: string | null): Start {
  if (run.bench_id !== 'llm-inference' || !run.nodes.length || !str(run.params.base_url)) {
    return unavailable('The saved run does not contain an inference endpoint and node.');
  }
  const multi = run.nodes.length > 1;
  if (validation && multi && !client) return unavailable('Choose a client in the original run to validate one model at a time.');
  if (client !== null && (!validation || !run.nodes.includes(client))) return unavailable('This client does not match the validation run.');

  // Loopback can name a different server on each client. Multi-client Run again must preserve the
  // original parameter, including an empty "first served" choice. Validation tests just the selected
  // client and always pins the model that answered, even if the endpoint's model order has changed.
  const results = client ? run.results.filter((r) => r.node_id === client) : run.results;
  const measured = [...new Set(results.map((r) => str(r.extras.model)).filter(Boolean))];
  const resolved = measured.length === 1 ? measured[0] ?? '' : '';
  const requested = str(run.params.model);
  const mixed = validation && inferenceClients(run).some((c) => (!client || c.node === client) && c.inconsistent);
  if (validation && (mixed || !resolved || (requested && resolved !== requested))) {
    return unavailable('The original run did not identify one consistent model for this client.');
  }
  // The server can list IDs (for example a file path containing spaces) that the agent
  // cannot take as an explicit parameter. Only an ordinary repeat can keep auto-selection.
  const model = requested || (multi && !validation ? '' : resolved);
  const unsupported = !!model && !MODEL_RE.test(model);
  if (unsupported && (validation || requested)) {
    return unavailable(
      'The original model ID cannot be sent explicitly. The first model on the server may have changed.',
      'Set a supported model alias on the server and start a new sweep with that alias.',
    );
  }
  const note = unsupported
    ? 'The original ID cannot be sent explicitly. Leaving Model blank uses the first model the server lists, which may have changed.'
    : null;
  const params = { ...run.params, model: unsupported ? '' : model };
  const requests = typeof run.params.requests === 'number' ? run.params.requests : 0;
  const recipe = inferenceRecipeText(run, client ?? undefined);
  return {
    params: validation ? { ...params, requests: Math.max(VALIDATION_REQUESTS, requests) } : params,
    nodes: client ? [client] : run.nodes,
    origin: [`run ${run.id}`, recipe, client ? `validating ${client} only` : null, note].filter(Boolean).join(' · '),
  };
}

/** A model handoff must never silently select the default endpoint or a different benchmark.
 * Reopening a link can also need a recipe or a run outside the recent history cached in this tab. */
export function useInferenceStart(q: URLSearchParams | null, cachedRun: BenchRun | undefined, listLoading: boolean): Start {
  const fromId = q?.get('from');
  const serveId = q?.get('serve');
  const serve = useServes((s) => (serveId ? s.serves[serveId] : undefined));
  const live = useConnection((s) => !serveId || s.status === 'live');
  const saved = useQuery(`inference-run:${fromId ?? ''}`, () => benchApi.run(fromId ?? ''), {
    enabled: !!fromId && !cachedRun && !listLoading,
  });
  // A direct link may be the first view in a new tab. Seed the same store the stream updates
  // and reconciles on hello. Never fall back to a superseded list after an id disappears.
  const serves = useQuery(`inference-serve:${serveId ?? ''}`, async (signal) => {
    if (!serveId || useServes.getState().serves[serveId]) return;
    const list = await recipesApi.serves();
    if (!signal.aborted) useServes.getState().upsert(list);
  }, {
    enabled: !!serveId && !fromId && live,
  });
  if (!q) return {};

  const validation = q.get('validation') === '1';
  if (fromId) {
    const run = cachedRun ?? dataOf(saved.load);
    if (!run) {
      if (saved.load.state === 'error') return { problem: problemOf(saved.load.error, 'load the original run') };
      return { waiting: true };
    }
    if (run.id !== fromId) return unavailable('The original run could not be found.');
    return repeat(run, validation, q.get('validateNode'));
  }
  if (validation || q.has('from') || q.has('validateNode')) return unavailable('The link is missing the original run.');
  if (!q.has('port') && !q.has('model') && !q.has('host') && !q.has('serve')) return {};
  const node = q.get('node');
  const rawPort = q.get('port') ?? '';
  const port = Number(rawPort);
  const endpoint = modelServerEndpoint({ port, connect_host: q.get('host') ?? undefined });
  if (!node || !/^\d{1,5}$/.test(rawPort) || !endpoint) return unavailable('The server address, port or node is invalid.');
  const model = q.get('model') ?? '';
  let source = 'model server';
  if (serveId) {
    if (!serve && serves.load.state === 'error') return { problem: problemOf(serves.load.error, 'check the running recipe') };
    if (!serve && serves.load.state === 'loading') return { waiting: true };
    if (serve?.status !== 'serving' || serve.port !== port || serve.head !== node) {
      return unavailable('This recipe is no longer serving on the selected node and port.');
    }
    source = `${serve.owner}/${serve.repo} at commit ${serve.sha.slice(0, 7)}`;
  }
  const note = model
    ? 'Check the model ID. Discovery can shorten file paths and long names.'
    : 'No exact model ID was provided. Enter one or use the first model the server lists.';
  return {
    params: { base_url: endpoint, model, sweep: true, concurrency: WORKLOADS[0].concurrency, requests: QUICK_REQUESTS },
    nodes: [node],
    origin: `${source} on ${node}, port ${port}. ${note}`,
  };
}
