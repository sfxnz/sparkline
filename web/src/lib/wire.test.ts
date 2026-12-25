import sampleJson from '../test/fixtures/sample.json';
import { flatten } from './metrics';
import type { ClusterState, Sample, WsMessage } from './types';
import {
  decodeSpk1,
  encodeBatch,
  encodeRegistry,
  MetricRegistryClient,
  type DecodedBatchSample,
} from './wire';
import { appendBinaryStreamParams, ReconnectingSocket, type SocketLike } from './ws';
import { LiveStore } from '../store/live';

const baseSample = sampleJson as unknown as Sample;

function makeSample(node_id: string, ts: number, overrides: Partial<Sample> = {}): Sample {
  return {
    ...baseSample,
    node_id,
    ts,
    seq: Math.round(ts),
    interval_ms: 1000,
    procs: [
      {
        pid: 42,
        name: 'vllm',
        cmdline: 'python -m vllm',
        user: 'root',
        cpu_pct: 120.5,
        rss: 4_000_000_000,
        gpu_mem: 10_000_000_000,
        gpu_util: 60,
        container: null,
        model: null,
      },
    ],
    ...overrides,
  };
}

describe('SPK1 wire codec', () => {
  it('decodes 0x01 registry frames and merges incremental updates', () => {
    const reg = new MetricRegistryClient();
    const buf1 = encodeRegistry([
      [1, 'cpu.util'],
      [2, 'gpu0.temp_c'],
      [3, 'net.enp1s0.rx_bps'],
    ]);
    expect(decodeSpk1(buf1, reg)).toEqual({ kind: 'registry', count: 3 });
    expect(reg.get(1)).toBe('cpu.util');
    expect(reg.get(2)).toBe('gpu0.temp_c');
    expect(reg.get(3)).toBe('net.enp1s0.rx_bps');

    const buf2 = encodeRegistry([[4, 'mem.used']]);
    expect(decodeSpk1(buf2, reg)).toEqual({ kind: 'registry', count: 1 });
    expect(reg.size).toBe(4);
    expect(reg.get(4)).toBe('mem.used');
  });

  it('decodes 0x02 multi-node batches with optional metadata and skips unknown metric ids', () => {
    const reg = new MetricRegistryClient();
    decodeSpk1(
      encodeRegistry([
        [10, 'cpu.util'],
        [11, 'gpu0.temp_c'],
      ]),
      reg,
    );

    const sampleA = makeSample('spark1', 1000.5);
    const batchBuf = encodeBatch([
      {
        node_id: 'spark1',
        ts: 1000.5,
        seq: 7,
        interval_ms: 1000,
        metrics: [
          [10, 33.2],
          [11, 58],
          [999, 123.4], // unknown id: skipped
        ],
        sample: sampleA,
      },
      {
        node_id: 'spark2',
        ts: 1000.75,
        seq: 8,
        interval_ms: 500,
        metrics: [[10, 12.5]],
      },
    ]);

    const decoded = decodeSpk1(batchBuf, reg);
    expect(decoded.kind).toBe('batch');
    if (decoded.kind !== 'batch') return;
    expect(decoded.samples).toHaveLength(2);

    const first = decoded.samples[0];
    if (!first) throw new Error('missing first sample');
    expect(first.node_id).toBe('spark1');
    expect(first.ts).toBe(1000.5);
    expect(first.seq).toBe(7);
    expect(first.interval_ms).toBe(1000);
    expect(first.metrics.length).toBe(2);
    expect(first.metrics.keys).toEqual(['cpu.util', 'gpu0.temp_c']);
    expect(Array.from(first.metrics.values.subarray(0, first.metrics.length))).toEqual([33.2, 58]);
    expect(first.sample?.node_id).toBe('spark1');
    expect(first.sample?.procs?.[0]?.name).toBe('vllm');

    const second = decoded.samples[1];
    if (!second) throw new Error('missing second sample');
    expect(second.node_id).toBe('spark2');
    expect(second.ts).toBe(1000.75);
    expect(second.seq).toBe(8);
    expect(second.interval_ms).toBe(500);
    expect(second.metrics.length).toBe(1);
    expect(second.metrics.keys).toEqual(['cpu.util']);
    expect(second.metrics.values[0]).toBe(12.5);
    expect(second.sample).toBeUndefined();
  });

  it('rejects invalid magic, truncated buffers, and unknown frame types', () => {
    const reg = new MetricRegistryClient();
    const badMagic = new Uint8Array([0x4a, 0x53, 0x4f, 0x4e, 0x01, 0x00, 0x00, 0x00]).buffer;
    expect(() => decodeSpk1(badMagic, reg)).toThrow(/magic/i);

    const tooShort = new Uint8Array([0x53, 0x50, 0x4b]).buffer;
    expect(() => decodeSpk1(tooShort, reg)).toThrow(/short/i);

    const unknownType = new Uint8Array([0x53, 0x50, 0x4b, 0x31, 0x99, 0x00]).buffer;
    expect(() => decodeSpk1(unknownType, reg)).toThrow(/frame type/i);
  });
});

describe('LiveStore.pushBinaryBatch', () => {
  it('matches pushSample ring values, latestSample procs fallback, and batches notifications into one flush', () => {
    const pendingFlushes: Array<() => void> = [];
    let scheduleCount = 0;
    const schedule = (cb: () => void) => {
      scheduleCount++;
      pendingFlushes.push(cb);
    };

    const refStore = new LiveStore(64, (cb) => { cb(); });
    const binStore = new LiveStore(64, schedule);

    const s1 = makeSample('spark1', 100);
    const s2 = makeSample('spark2', 100, { cpu: { ...makeSample('spark2', 100).cpu, util: 77.5 } });

    const flat1 = flatten(s1);
    const flat2 = flatten(s2);
    const nameToId = new Map<string, number>();
    const regEntries: [number, string][] = [];
    for (const key of new Set([...flat1.keys(), ...flat2.keys()])) {
      const id = regEntries.length + 1;
      nameToId.set(key, id);
      regEntries.push([id, key]);
    }

    const reg = new MetricRegistryClient();
    decodeSpk1(encodeRegistry(regEntries), reg);

    const sampleCalls: string[] = [];
    const keyCalls: string[] = [];
    binStore.subscribeSample('spark1', () => sampleCalls.push('spark1'));
    binStore.subscribeSample('spark2', () => sampleCalls.push('spark2'));
    binStore.subscribe('spark1', 'cpu.util', () => keyCalls.push('spark1:cpu.util'));
    binStore.subscribe('spark2', 'cpu.util', () => keyCalls.push('spark2:cpu.util'));

    refStore.pushSample(s1);
    refStore.pushSample(s2);

    const batchFrame = decodeSpk1(
      encodeBatch([
        {
          node_id: s1.node_id,
          ts: s1.ts,
          seq: s1.seq,
          interval_ms: s1.interval_ms,
          metrics: [...flat1.entries()].map(([k, v]) => [nameToId.get(k) ?? 0, v] as const),
          sample: s1,
        },
        {
          node_id: s2.node_id,
          ts: s2.ts,
          seq: s2.seq,
          interval_ms: s2.interval_ms,
          metrics: [...flat2.entries()].map(([k, v]) => [nameToId.get(k) ?? 0, v] as const),
          sample: s2,
        },
      ]),
      reg,
    );
    expect(batchFrame.kind).toBe('batch');
    if (batchFrame.kind !== 'batch') return;

    binStore.pushBinaryBatch(batchFrame.samples);
    expect(scheduleCount).toBe(1);
    expect(sampleCalls).toHaveLength(0);
    pendingFlushes.splice(0).forEach((fn) => { fn(); });

    expect(sampleCalls).toEqual(['spark1', 'spark2']);
    expect(keyCalls).toEqual(['spark1:cpu.util', 'spark2:cpu.util']);

    for (const key of flat1.keys()) {
      expect(binStore.latestValue('spark1', key)).toBe(refStore.latestValue('spark1', key));
    }
    expect(binStore.latest('spark1')).toEqual(refStore.latest('spark1'));
    expect(binStore.latest('spark2')).toEqual(refStore.latest('spark2'));

    // Next tick with procs: null must preserve previous procs list just like pushSample.
    const s1Next = makeSample('spark1', 101, { procs: null });
    const flat1Next = flatten(s1Next);
    refStore.pushSample(s1Next);
    const nextFrame = decodeSpk1(
      encodeBatch([
        {
          node_id: s1Next.node_id,
          ts: s1Next.ts,
          seq: s1Next.seq,
          interval_ms: s1Next.interval_ms,
          metrics: [...flat1Next.entries()].map(([k, v]) => [nameToId.get(k) ?? 0, v] as const),
          sample: s1Next,
        },
      ]),
      reg,
    );
    if (nextFrame.kind !== 'batch') return;
    binStore.pushBinaryBatch(nextFrame.samples);
    pendingFlushes.splice(0).forEach((fn) => { fn(); });

    expect(binStore.latest('spark1')?.procs).toEqual(s1.procs);
    expect(binStore.latest('spark1')?.ts).toBe(101);
    expect(binStore.window('spark1', ['cpu.util'])).toEqual(refStore.window('spark1', ['cpu.util']));
  });
});

describe('ReconnectingSocket SPK1 binary support', () => {
  it('appends proto=bin&batch_ms=250 while preserving existing query params', () => {
    expect(appendBinaryStreamParams('ws://host/api/v1/stream')).toBe(
      'ws://host/api/v1/stream?proto=bin&batch_ms=250',
    );
    expect(appendBinaryStreamParams('ws://host/api/v1/stream?token=abc')).toBe(
      'ws://host/api/v1/stream?token=abc&proto=bin&batch_ms=250',
    );
    expect(appendBinaryStreamParams('ws://host/api/v1/stream?proto=bin&batch_ms=100')).toBe(
      'ws://host/api/v1/stream?proto=bin&batch_ms=100',
    );
  });

  it('sets binaryType=arraybuffer and routes binary batches to onBatch while keeping JSON onMessage', async () => {
    class MockSocket implements SocketLike {
      binaryType?: BinaryType;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(readonly url: string) {}
      close() {}
    }

    const sockets: MockSocket[] = [];
    const textMessages: WsMessage[] = [];
    const batches: DecodedBatchSample[][] = [];
    const s = new ReconnectingSocket({
      url: () => 'ws://test/api/v1/stream',
      checkAuth: () => Promise.resolve('ok'),
      onMessage: (m) => textMessages.push(m),
      onBatch: (b) => batches.push(b),
      createSocket: (url) => {
        const sock = new MockSocket(url);
        sockets.push(sock);
        return sock;
      },
      isOnline: () => true,
    });

    s.start();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    const sock = sockets[0];
    if (!sock) throw new Error('missing socket');
    expect(sock.url).toBe('ws://test/api/v1/stream?proto=bin&batch_ms=250');
    expect(sock.binaryType).toBe('arraybuffer');

    const cluster: ClusterState = {
      nodes: [],
      settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
      demo: true,
      version: '0.1.0',
      server_time: 1000,
    };
    sock.onmessage?.({ data: JSON.stringify({ type: 'hello', cluster }) });
    expect(textMessages.map((m) => m.type)).toEqual(['hello']);
    expect(s.getState().status).toBe('live');

    sock.onmessage?.({ data: encodeRegistry([[1, 'cpu.util']]) });
    sock.onmessage?.({
      data: encodeBatch([
        { node_id: 'spark1', ts: 200, seq: 1, interval_ms: 1000, metrics: [[1, 42.5]] },
      ]),
    });

    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.node_id).toBe('spark1');
    expect(batches[0]?.[0]?.metrics.keys).toEqual(['cpu.util']);
    expect(batches[0]?.[0]?.metrics.values[0]).toBe(42.5);
    s.stop();
  });
});
