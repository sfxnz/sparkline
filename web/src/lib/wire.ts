// SPK1 binary wire protocol decoder and test encoders (little-endian).
// Header (6 bytes): "SPK1" (4B) + frame_type (u8) + reserved (u8 = 0x00).
// Frame 0x01 (Metric Registry Update): u16 count + [u16 metric_id, u16 name_len, utf8 name] * count.
// Frame 0x02 (Coalesced Sample Batch): u16 node_count + [node_id, f64 ts, u32 seq, u16 interval_ms,
//   u16 metric_count, [u16 metric_id, f64 value] * metric_count, u32 meta_json_len, utf8 meta_json] * node_count.
import type { Sample } from './types';

export const SPK1_HEADER_BYTES = 6;
export const SPK1_FRAME_REGISTRY = 0x01;
export const SPK1_FRAME_BATCH = 0x02;

const MAGIC_0 = 0x53; // 'S'
const MAGIC_1 = 0x50; // 'P'
const MAGIC_2 = 0x4b; // 'K'
const MAGIC_3 = 0x31; // '1'

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

export class MetricRegistryClient extends Map<number, string> {}

export interface DecodedMetrics {
  keys: string[];
  values: Float64Array;
  length: number;
}

export interface DecodedBatchSample {
  node_id: string;
  ts: number;
  seq: number;
  interval_ms: number;
  metrics: DecodedMetrics;
  sample?: Sample;
}

export type Spk1Frame =
  | { kind: 'registry'; count: number }
  | { kind: 'batch'; samples: DecodedBatchSample[] };

export interface EncodeBatchItem {
  node_id: string;
  ts: number;
  seq: number;
  interval_ms: number;
  metrics: ReadonlyArray<readonly [number, number]>;
  sample?: Sample;
}

export function decodeSpk1(buf: ArrayBuffer, registry: MetricRegistryClient): Spk1Frame {
  const len = buf.byteLength;
  if (len < SPK1_HEADER_BYTES) {
    throw new Error(`SPK1 frame too short: ${String(len)} bytes`);
  }
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== MAGIC_2 || bytes[3] !== MAGIC_3) {
    throw new Error('Invalid SPK1 magic header');
  }
  const view = new DataView(buf);
  const frameType = view.getUint8(4);
  let offset = SPK1_HEADER_BYTES;

  if (frameType === SPK1_FRAME_REGISTRY) {
    if (offset + 2 > len) throw new Error('Truncated SPK1 registry frame');
    const count = view.getUint16(offset, true);
    offset += 2;
    for (let i = 0; i < count; i++) {
      if (offset + 4 > len) throw new Error('Truncated SPK1 registry entry');
      const metricId = view.getUint16(offset, true);
      const nameLen = view.getUint16(offset + 2, true);
      offset += 4;
      if (offset + nameLen > len) throw new Error('Truncated SPK1 registry name');
      const name = textDecoder.decode(bytes.subarray(offset, offset + nameLen));
      offset += nameLen;
      registry.set(metricId, name);
    }
    return { kind: 'registry', count };
  }

  if (frameType === SPK1_FRAME_BATCH) {
    if (offset + 2 > len) throw new Error('Truncated SPK1 batch frame');
    const nodeCount = view.getUint16(offset, true);
    offset += 2;
    const samples = new Array<DecodedBatchSample>(nodeCount);
    for (let n = 0; n < nodeCount; n++) {
      if (offset + 2 > len) throw new Error('Truncated SPK1 batch node_id_len');
      const nodeIdLen = view.getUint16(offset, true);
      offset += 2;
      if (offset + nodeIdLen + 16 > len) throw new Error('Truncated SPK1 batch node header');
      const node_id = textDecoder.decode(bytes.subarray(offset, offset + nodeIdLen));
      offset += nodeIdLen;
      const ts = view.getFloat64(offset, true);
      const seq = view.getUint32(offset + 8, true);
      const interval_ms = view.getUint16(offset + 12, true);
      const metricCount = view.getUint16(offset + 14, true);
      offset += 16;

      const metricsBytes = metricCount * 10;
      if (offset + metricsBytes + 4 > len) throw new Error('Truncated SPK1 batch metrics');
      const keys: string[] = [];
      const values = new Float64Array(metricCount);
      let written = 0;
      for (let m = 0; m < metricCount; m++) {
        const metricId = view.getUint16(offset, true);
        const value = view.getFloat64(offset + 2, true);
        offset += 10;
        const key = registry.get(metricId);
        if (key !== undefined) {
          keys.push(key);
          values[written] = value;
          written++;
        }
      }

      const metaLen = view.getUint32(offset, true);
      offset += 4;
      if (offset + metaLen > len) throw new Error('Truncated SPK1 batch metadata');
      let sample: Sample | undefined;
      if (metaLen > 0) {
        const metaJson = textDecoder.decode(bytes.subarray(offset, offset + metaLen));
        offset += metaLen;
        sample = JSON.parse(metaJson) as Sample;
      }

      const decoded: DecodedBatchSample = {
        node_id,
        ts,
        seq,
        interval_ms,
        metrics: { keys, values, length: written },
      };
      if (sample !== undefined) decoded.sample = sample;
      samples[n] = decoded;
    }
    return { kind: 'batch', samples };
  }

  throw new Error(`Unknown SPK1 frame type: 0x${frameType.toString(16)}`);
}

/** Encode a frame 0x01 Metric Registry Update (used in unit tests). */
export function encodeRegistry(
  entries: ReadonlyArray<readonly [number, string]> | ReadonlyMap<number, string>,
): ArrayBuffer {
  const list: ReadonlyArray<readonly [number, string]> = Array.isArray(entries)
    ? entries
    : Array.from((entries as ReadonlyMap<number, string>).entries());
  const encodedNames = new Array<Uint8Array>(list.length);
  let totalBytes = SPK1_HEADER_BYTES + 2;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const nameBytes = textEncoder.encode(entry?.[1] ?? '');
    encodedNames[i] = nameBytes;
    totalBytes += 4 + nameBytes.byteLength;
  }

  const buf = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes[0] = MAGIC_0;
  bytes[1] = MAGIC_1;
  bytes[2] = MAGIC_2;
  bytes[3] = MAGIC_3;
  view.setUint8(4, SPK1_FRAME_REGISTRY);
  view.setUint8(5, 0x00);
  view.setUint16(6, list.length, true);

  let offset = 8;
  for (let i = 0; i < list.length; i++) {
    const metricId = list[i]?.[0] ?? 0;
    const nameBytes = encodedNames[i] as Uint8Array;
    view.setUint16(offset, metricId, true);
    view.setUint16(offset + 2, nameBytes.byteLength, true);
    offset += 4;
    bytes.set(nameBytes, offset);
    offset += nameBytes.byteLength;
  }
  return buf;
}

/** Encode a frame 0x02 Coalesced Sample Batch (used in unit tests). */
export function encodeBatch(items: ReadonlyArray<EncodeBatchItem>): ArrayBuffer {
  const prepared = items.map((item) => {
    const nodeIdBytes = textEncoder.encode(item.node_id);
    const metaBytes = item.sample !== undefined ? textEncoder.encode(JSON.stringify(item.sample)) : null;
    return { item, nodeIdBytes, metaBytes };
  });

  let totalBytes = SPK1_HEADER_BYTES + 2;
  for (const p of prepared) {
    totalBytes +=
      2 +
      p.nodeIdBytes.byteLength +
      8 +
      4 +
      2 +
      2 +
      p.item.metrics.length * 10 +
      4 +
      (p.metaBytes ? p.metaBytes.byteLength : 0);
  }

  const buf = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes[0] = MAGIC_0;
  bytes[1] = MAGIC_1;
  bytes[2] = MAGIC_2;
  bytes[3] = MAGIC_3;
  view.setUint8(4, SPK1_FRAME_BATCH);
  view.setUint8(5, 0x00);
  view.setUint16(6, prepared.length, true);

  let offset = 8;
  for (const { item, nodeIdBytes, metaBytes } of prepared) {
    view.setUint16(offset, nodeIdBytes.byteLength, true);
    offset += 2;
    bytes.set(nodeIdBytes, offset);
    offset += nodeIdBytes.byteLength;

    view.setFloat64(offset, item.ts, true);
    view.setUint32(offset + 8, item.seq, true);
    view.setUint16(offset + 12, item.interval_ms, true);
    view.setUint16(offset + 14, item.metrics.length, true);
    offset += 16;

    for (const [metricId, value] of item.metrics) {
      view.setUint16(offset, metricId, true);
      view.setFloat64(offset + 2, value, true);
      offset += 10;
    }

    const metaLen = metaBytes ? metaBytes.byteLength : 0;
    view.setUint32(offset, metaLen, true);
    offset += 4;
    if (metaBytes) {
      bytes.set(metaBytes, offset);
      offset += metaLen;
    }
  }
  return buf;
}
