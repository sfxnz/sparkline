import { useCallback, useSyncExternalStore } from 'react';
import { currentModelServers } from '../../../lib/metrics';
import { MODEL_RE } from '../../../lib/modelEndpoint';
import { useCluster } from '../../../store/cluster';
import { liveStore } from '../../../store/live';
import { useServes } from '../../../store/serve';
import { discoveredUrl } from './url';
import type { Endpoint } from './workload';

export interface LiveTarget extends Endpoint {
  id: string;
  port: number;
  engine: string;
  serve?: string;
  recipe?: string;
}

const positiveTokens = (value?: number | null) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** In a link the repo, host or port is only a hint. Resolve against current agent observations. */
export function endpoints(): LiveTarget[] {
  const { nodes, order } = useCluster.getState();
  const active = Object.values(useServes.getState().serves).filter((s) => s.status === 'serving');
  const targets: LiveTarget[] = [];
  for (const node of order) {
    if (nodes[node]?.status !== 'online') continue;
    for (const server of currentModelServers(liveStore.latest(node))) {
      const url = discoveredUrl(server);
      if (!url || server.state !== 'ready') continue;
      const port = server.port;
      const recipes = active.filter((s) => s.head === node && s.port === port);
      if (recipes.length > 1) continue;
      const recipe = recipes[0];
      for (const m of server.models) {
        if (m.id_shortened !== false || !MODEL_RE.test(m.name) ||
            server.models.filter((x) => x.name === m.name).length !== 1) continue;
        const limit = positiveTokens(m.served_context_tokens) ?? null;
        // The engine's equivalent pool is meaningful only at its reported per-request limit.
        const cacheAtLimit = limit ? positiveTokens(m.cache_tokens_at_limit) : undefined;
        const id = JSON.stringify([node, url, m.name, limit, cacheAtLimit, server.pid, server.started_ts, server.container,
          server.software, server.adapter, server.version, recipe?.id, recipe?.repo, recipe?.sha, recipe?.capacity]);
        targets.push({
          id, port, node, url, model: m.name, engine: server.software ?? server.adapter,
          limit, cacheAtLimit, serve: recipe?.id, recipe: recipe?.repo, profile: recipe?.capacity,
        });
      }
    }
  }
  return targets;
}

export function useEndpoints() {
  const order = useCluster((s) => s.order);
  useCluster((s) => s.nodes);
  useServes((s) => s.serves);
  const subscribe = useCallback((cb: () => void) => {
    const offs = order.map((node) => liveStore.subscribeSample(node, cb));
    return () => { for (const off of offs) off(); };
  }, [order]);
  // Only update the form when a selectable identity changes, not on every telemetry sample.
  useSyncExternalStore(subscribe, () => JSON.stringify(endpoints().map((e) => e.id)), () => '[]');
  return endpoints();
}

export function suggestedTarget(q: URLSearchParams, available: LiveTarget[]): LiveTarget | undefined {
  for (const key of ['recipe', 'node', 'host', 'port', 'serve', 'model']) {
    if (q.has(key) && (q.getAll(key).length !== 1 || !q.get(key))) return;
  }
  const recipe = q.get('recipe');
  const node = q.get('node');
  const port = q.get('port');
  const host = q.get('host');
  const serve = q.get('serve');
  const model = q.get('model');
  if (!recipe && (!node || !port || (!serve && !model))) return;
  if ((host && !port) || (port && !/^\d{1,5}$/.test(port))) return;
  const url = port ? discoveredUrl({ port: Number(port), connect_host: host ?? undefined }) : null;
  if (port && !url) return;
  const matching = available.filter((t) =>
    (!recipe || t.recipe === recipe) && (!node || t.node === node) && (!url || t.url === url) &&
    (!serve || t.serve === serve) && (!model || t.model === model));
  return matching.length === 1 ? matching[0] : undefined;
}
