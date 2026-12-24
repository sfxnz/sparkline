import { act, cleanup, renderHook } from '@testing-library/react';
import type { LoadedModel, ModelServerSample, NodeState, Sample } from '../../../lib/types';
import { useCluster } from '../../../store/cluster';
import { liveStore } from '../../../store/live';
import { useServes } from '../../../store/serve';
import sample from '../../../test/fixtures/sample.json';
import { QUARTZ, serve } from '../../recipes/fixtures';
import { endpoints, suggestedTarget, useEndpoints, type LiveTarget } from './endpoints';
import { codingUrl } from './url';

const base = sample as unknown as Sample;
const model: LoadedModel = {
  name: 'example/coder:fp8', id_shortened: false, context_len: 1048576, served_context_tokens: 262144,
  size_bytes: null, expires_ts: null, vram_bytes: null,
};
const listener: ModelServerSample = {
  port: 8000, adapter: 'prometheus', software: 'vLLM', version: '1', state: 'ready',
  models: [model], values: {}, reports: [], mem_source: null, prefix: null, pid: 123,
  container: 'server', started_ts: base.ts - 20, scraped_ts: base.ts, problem: null,
};
const capacity = {
  ranks: 2, bytes_per_rank: 80 * 2 ** 30, pool_tokens: 1179648, max_sequences: 8,
  context_tokens: 262144, block_tokens: 16, partitions: 1,
};
const node = (node_id: string, status: NodeState['status'] = 'online'): NodeState => ({
  node_id, status, info: null, url: '', since: 0, last_sample_ts: null, error: null, next_retry_ts: null,
});

function push(servers: ModelServerSample[], nodeId = 'spark1', patch: Partial<Sample> = {}) {
  const ts = (liveStore.latest(nodeId)?.ts ?? (base.ts - 1)) + 1;
  liveStore.pushSample({ ...base, node_id: nodeId, ts, llm: servers, ...patch });
  liveStore.flush();
}

afterEach(() => {
  cleanup();
  for (const id of useCluster.getState().order) liveStore.removeNode(id);
  useCluster.setState(useCluster.getInitialState());
  useServes.setState(useServes.getInitialState());
});

describe('coding test endpoint discovery', () => {
  beforeEach(() => { useCluster.getState().setNode(node('spark1')); });

  it('uses a verified per-request limit, never the model’s training length', () => {
    push([{ ...listener, connect_host: 'FD00::5', models: [model, { ...model, name: 'other', served_context_tokens: null }] }]);
    expect(endpoints()).toMatchObject([
      { model: model.name, node: 'spark1', port: 8000, url: 'http://[fd00::5]:8000', limit: 262144, engine: 'vLLM' },
      { model: 'other', limit: null },
    ]);
  });

  it('keeps only safe cache counts tied to a verified positive context and invalidates a changed pool', () => {
    const withPool = { ...model, cache_tokens_at_limit: 524288 };
    push([{ ...listener, models: [withPool] }]);
    const first = endpoints()[0];
    expect(first?.cacheAtLimit).toBe(524288);
    push([{ ...listener, models: [{ ...withPool, cache_tokens_at_limit: 786432 }] }]);
    expect(endpoints()[0]?.id).not.toBe(first?.id);

    const invalid = [0, -1, 1.5, 2 ** 53, null, undefined];
    const models = invalid.flatMap((value, i) => [
      { ...withPool, name: 'pool' + String(i), cache_tokens_at_limit: value },
      { ...withPool, name: 'limit' + String(i), served_context_tokens: value },
    ]);
    push([{ ...listener, models }]);
    const available = endpoints();
    expect(available).toHaveLength(models.length);
    for (const t of available) {
      expect(t.cacheAtLimit).toBeUndefined();
      expect(t.limit).toBe(t.model.startsWith('pool') ? 262144 : null);
    }
  });

  it('omits ambiguous, truncated, unverified and invalid IDs and keeps a unique usable model', () => {
    push([{ ...listener, models: [
      model, { ...model, id_shortened: true }, { ...model, name: 'old', id_shortened: undefined },
      { ...model, name: 'short', id_shortened: true }, { ...model, name: 'model with spaces' },
      { ...model, name: 'usable' },
    ] }]);
    expect(endpoints().map((t) => t.model)).toEqual(['usable']);
  });

  it('skips stale or unavailable servers and never substitutes loopback for an explicit null address', () => {
    push([
      { ...listener, state: 'loading' }, { ...listener, state: 'down' }, { ...listener, scraped_ts: base.ts - 11 },
      { ...listener, connect_host: null }, { ...listener, connect_host: '203.0.113.1' }, { ...listener, port: 9750 },
      { ...listener, connect_host: 'fd00:ec2::254' },
    ]);
    expect(endpoints()).toEqual([]);
    push([listener], 'spark1', { errors: { llm: 'collection failed' } });
    expect(endpoints()).toEqual([]);
    push([listener]);
    expect(endpoints()).toHaveLength(1);
    useCluster.getState().setNode(node('spark1', 'stale'));
    expect(endpoints()).toEqual([]);
  });

  it('attaches the launched profile only to the serving head and port, rejecting conflicting active instances', () => {
    useCluster.getState().setNode(node('spark2'));
    push([listener, { ...listener, port: 8080 }]);
    push([listener], 'spark2');
    useServes.getState().upsert([serve({ status: 'serving', capacity }), serve({ id: 'old', status: 'stopped' })]);
    const [head, otherPort, peer] = endpoints();
    expect(head).toMatchObject({ node: 'spark1', port: 8000, serve: 'sv1', recipe: QUARTZ.repo, profile: capacity });
    expect(otherPort?.profile).toBeUndefined();
    expect(peer?.profile).toBeUndefined();
    useServes.getState().upsert([serve({ id: 'other', status: 'serving' })]);
    expect(endpoints()).toEqual([otherPort, peer]);
  });

  it('preserves identity across rate updates, changing it on restarts, engine, limit and launch revision changes', () => {
    const initial = { ...listener, software: null };
    push([initial]);
    const { result } = renderHook(useEndpoints);
    const first = result.current;
    expect(first[0]?.engine).toBe('prometheus');
    act(() => { push([{ ...initial, values: { running: 4 } }]); });
    expect(result.current).toBe(first);
    const identities = new Set([first[0]?.id]);
    for (const patch of [
      { pid: 11 }, { started_ts: base.ts }, { container: 'restarted' }, { version: 'new' }, { adapter: 'other' },
      { models: [{ ...model, served_context_tokens: 131072 }] },
    ]) {
      act(() => { push([{ ...initial, ...patch }]); });
      expect(result.current).toHaveLength(1);
      identities.add(result.current[0]?.id);
    }
    expect(identities.size).toBe(7);
    const active = serve({ status: 'serving', capacity });
    act(() => { useServes.getState().upsert([active]); });
    const launches = new Set([result.current[0]?.id]);
    for (const patch of [{ sha: 'new-revision' }, { repo: 'other' }, { capacity: { ...capacity, max_sequences: 4 } }]) {
      act(() => { useServes.getState().upsert([{ ...active, ...patch }]); });
      launches.add(result.current[0]?.id);
    }
    expect(launches.size).toBe(4);
    act(() => { push([]); });
    expect(result.current).toEqual([]);
  });
});

describe('live model links', () => {
  const head: LiveTarget = {
    id: 'head', node: 'spark1', model: 'coder', recipe: 'test-recipe', serve: 's1', port: 8010,
    engine: 'vLLM', limit: 262144, url: 'http://127.0.0.1:8010',
  };
  const query = (params: string, available = [head]) => suggestedTarget(new URLSearchParams(params), available);
  const direct = 'node=spark1&port=8010';

  it('requires one unambiguous match for all of the handoff fields', () => {
    expect(query('recipe=test-recipe&node=spark1&agents=4')).toBe(head);
    expect(query(direct + '&model=coder')).toBe(head);
    expect(query(direct + '&serve=s1')).toBe(head);
    const two = [head, { ...head, model: 'other', id: 'other' }];
    expect(query('recipe=test-recipe', two)).toBeUndefined();
    expect(query(direct + '&serve=s1', two)).toBeUndefined();
    expect(query(direct + '&serve=s1&model=coder', two)).toBe(head);
  });

  it('matches non-loopback hosts exactly', () => {
    const lan = { ...head, url: 'http://10.0.0.2:8010' };
    expect(query(direct + '&model=coder', [lan])).toBeUndefined();
    expect(query(direct + '&model=coder&host=10.0.0.2', [lan])).toBe(lan);
    const ipv6 = { ...head, url: 'http://[fd00::5]:8010' };
    expect(query(direct + '&model=coder&host=FD00%3A%3A5', [ipv6])).toBe(ipv6);
  });

  it.each([
    direct, direct + '&model=other', direct + '&model=coder&serve=s2', direct + '&model=coder&model=other',
    direct + '&serve=s1&host=10.0.0.2', direct + '&model=coder&port=8010', 'node=spark1&port=8.01e3&model=coder',
    'port=8010&model=coder', 'node=spark1&model=coder', 'recipe=test-recipe&node=spark2',
    'recipe=test-recipe&port=9750', 'recipe=test-recipe&serve=other', 'recipe=test-recipe&model=other',
    'recipe=test-recipe&host=10.0.0.2', 'recipe=missing', 'recipe=test-recipe&node=',
  ])('does not auto-select for an incomplete, changed or ambiguous handoff %s', (q) => {
    expect(query(q)).toBeUndefined();
  });
});

describe('manual endpoint normalization', () => {
  it.each([
    [' http://127.0.0.1:8000/v1/ ', 'http://127.0.0.1:8000'],
    ['http://localhost:8080/', 'http://localhost:8080'],
    ['https://192.168.1.1', 'https://192.168.1.1:443'],
    ['http://127.0.0.1', 'http://127.0.0.1:80'],
    ['http://[FD00::5]/模型/v1', 'http://[fd00::5]:80/模型'],
    ['http://172.16.0.1:8000/prefix/v1/', 'http://172.16.0.1:8000/prefix'],
    ['http://10.0.0.5:80/v1/v1/', 'http://10.0.0.5:80/v1/v1'],
    ['http://[::1]:8000/v1', 'http://[::1]:8000'],
    ['https://[fd00::5]:8000', 'https://[fd00::5]:8000'],
  ])('canonicalizes %s without changing the effective request path', (raw, canonical) => {
    expect(codingUrl(raw)).toBe(canonical);
    expect(codingUrl(canonical)).toBe(canonical);
  });

  it.each([
    'http://example.org', 'https://203.0.113.1', 'http://100.64.0.113', 'http://169.254.169.254',
    'http://[fd00:ec2::254]', 'http://[fe80::1]', 'http://[::ffff:127.0.0.1]', 'ftp://localhost',
    'http://user:pass@127.0.0.1', 'http://10.0.0.2/?x=1', 'http://10.0.0.2/#frag',
    'http://localhost:0', 'http://localhost:9700', 'http://127.0.0.1:65536', 'http://[::1]:22',
    'http://127.1', 'http://0177.0.0.1', 'http://127.0.0.1/a b', 'http://127.0.0.1:abc',
  ])('rejects unsupported or malformed endpoint %s', (raw) => {
    expect(codingUrl(raw)).toBeNull();
  });
});
