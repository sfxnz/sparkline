"""SPK1 little-endian binary wire protocol for coalesced sample streaming.

Frame layout:
- Header (6 bytes): b"SPK1" (4B) + frame_type (u8: 0x01 registry, 0x02 batch) + reserved (u8: 0x00)
- 0x01 Metric Registry Update:
  count (u16 LE), then count x (metric_id u16 LE, name_len u16 LE, name_utf8 bytes)
- 0x02 Coalesced Sample Batch:
  node_count (u16 LE), then node_count x:
    node_id_len (u16 LE), node_id_utf8 bytes,
    ts (f64 LE), seq (u32 LE), interval_ms (u16 LE),
    metric_count (u16 LE), metric_count x (metric_id u16 LE, value f64 LE),
    meta_json_len (u32 LE), meta_json_utf8 bytes
"""

from __future__ import annotations

import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

MAGIC = b"SPK1"
FRAME_REGISTRY = 0x01
FRAME_BATCH = 0x02
HEADER_SIZE = 6

_HDR = struct.Struct("<4sBB")
_U16 = struct.Struct("<H")
_U32 = struct.Struct("<I")
_REG_ENTRY = struct.Struct("<HH")
_NODE_META = struct.Struct("<dIHH")
_METRIC = struct.Struct("<Hd")


@dataclass(slots=True)
class BatchSample:
    node_id: str
    ts: float
    seq: int
    interval_ms: int
    metrics: Sequence[tuple[int, float]]
    meta_json: bytes = b""


class MetricRegistry:
    """Bidirectional mapping between metric names and compact u16 wire IDs."""

    def __init__(self) -> None:
        self._name_to_id: dict[str, int] = {}
        self._id_to_name: list[str] = []
        self._pending_delta: list[tuple[int, str]] = []

    def __len__(self) -> int:
        return len(self._id_to_name)

    def get_id(self, name: str) -> int | None:
        return self._name_to_id.get(name)

    def get_name(self, metric_id: int) -> str | None:
        if 0 <= metric_id < len(self._id_to_name):
            return self._id_to_name[metric_id]
        return None

    def register(self, name: str) -> int:
        existing = self._name_to_id.get(name)
        if existing is not None:
            return existing
        mid = len(self._id_to_name)
        if mid > 0xFFFF:
            raise ValueError("MetricRegistry exceeded u16 capacity (65536 metrics)")
        self._name_to_id[name] = mid
        self._id_to_name.append(name)
        self._pending_delta.append((mid, name))
        return mid

    def encode_flat(self, flat: Mapping[str, float]) -> list[tuple[int, float]]:
        name_to_id = self._name_to_id
        out: list[tuple[int, float]] = []
        for name, value in flat.items():
            mid = name_to_id.get(name)
            if mid is None:
                mid = self.register(name)
            out.append((mid, value))
        return out

    def drain_delta(self) -> list[tuple[int, str]]:
        if not self._pending_delta:
            return []
        delta = self._pending_delta
        self._pending_delta = []
        return delta

    def encode_delta(self) -> bytes | None:
        delta = self.drain_delta()
        if not delta:
            return None
        return encode_registry(delta)

    def entries(self) -> list[tuple[int, str]]:
        return list(enumerate(self._id_to_name))

    def encode_snapshot(self) -> bytes:
        return encode_registry(self.entries())


def _check_header(mv: memoryview, expected_type: int) -> int:
    if len(mv) < HEADER_SIZE + 2:
        raise ValueError(f"SPK1 frame too short: {len(mv)} bytes")
    magic, frame_type, _reserved = _HDR.unpack_from(mv, 0)
    if magic != MAGIC:
        raise ValueError(f"invalid SPK1 magic: {magic!r}")
    if frame_type != expected_type:
        raise ValueError(f"unexpected SPK1 frame type: {frame_type:#x} (expected {expected_type:#x})")
    (count,) = _U16.unpack_from(mv, HEADER_SIZE)
    return count


def encode_registry(entries: Sequence[tuple[int, str]]) -> bytes:
    if len(entries) > 0xFFFF:
        raise ValueError("SPK1 registry entry count exceeds u16")
    encoded: list[tuple[int, bytes]] = []
    total = HEADER_SIZE + 2
    for metric_id, name in entries:
        if not (0 <= metric_id <= 0xFFFF):
            raise ValueError(f"metric_id out of u16 range: {metric_id}")
        name_b = name.encode("utf-8")
        if len(name_b) > 0xFFFF:
            raise ValueError(f"metric name exceeds u16 length: {len(name_b)}")
        encoded.append((metric_id, name_b))
        total += 4 + len(name_b)

    buf = bytearray(total)
    _HDR.pack_into(buf, 0, MAGIC, FRAME_REGISTRY, 0)
    _U16.pack_into(buf, HEADER_SIZE, len(encoded))
    off = HEADER_SIZE + 2
    for metric_id, name_b in encoded:
        nlen = len(name_b)
        _REG_ENTRY.pack_into(buf, off, metric_id, nlen)
        off += 4
        buf[off : off + nlen] = name_b
        off += nlen
    return bytes(buf)


def decode_registry(buf: bytes | memoryview) -> list[tuple[int, str]]:
    mv = memoryview(buf)
    count = _check_header(mv, FRAME_REGISTRY)
    off = HEADER_SIZE + 2
    end = len(mv)
    entries: list[tuple[int, str]] = []
    for _ in range(count):
        if off + 4 > end:
            raise ValueError("truncated SPK1 registry entry header")
        metric_id, name_len = _REG_ENTRY.unpack_from(mv, off)
        off += 4
        if off + name_len > end:
            raise ValueError("truncated SPK1 registry entry name")
        name = bytes(mv[off : off + name_len]).decode("utf-8")
        off += name_len
        entries.append((metric_id, name))
    return entries


def encode_batch(samples: Sequence[BatchSample]) -> bytes:
    if len(samples) > 0xFFFF:
        raise ValueError("SPK1 batch node_count exceeds u16")
    prepared: list[tuple[bytes, BatchSample]] = []
    total = HEADER_SIZE + 2
    for s in samples:
        nid_b = s.node_id.encode("utf-8")
        if len(nid_b) > 0xFFFF:
            raise ValueError(f"node_id exceeds u16 length: {len(nid_b)}")
        if len(s.metrics) > 0xFFFF:
            raise ValueError(f"metric_count exceeds u16: {len(s.metrics)}")
        if len(s.meta_json) > 0xFFFFFFFF:
            raise ValueError(f"meta_json exceeds u32 length: {len(s.meta_json)}")
        prepared.append((nid_b, s))
        total += 2 + len(nid_b) + 16 + 10 * len(s.metrics) + 4 + len(s.meta_json)

    buf = bytearray(total)
    _HDR.pack_into(buf, 0, MAGIC, FRAME_BATCH, 0)
    _U16.pack_into(buf, HEADER_SIZE, len(prepared))
    off = HEADER_SIZE + 2
    for nid_b, s in prepared:
        nlen = len(nid_b)
        _U16.pack_into(buf, off, nlen)
        off += 2
        buf[off : off + nlen] = nid_b
        off += nlen
        _NODE_META.pack_into(buf, off, s.ts, s.seq, s.interval_ms, len(s.metrics))
        off += 16
        for metric_id, value in s.metrics:
            _METRIC.pack_into(buf, off, metric_id, value)
            off += 10
        mlen = len(s.meta_json)
        _U32.pack_into(buf, off, mlen)
        off += 4
        if mlen:
            buf[off : off + mlen] = s.meta_json
            off += mlen
    return bytes(buf)


def decode_batch(buf: bytes | memoryview) -> list[BatchSample]:
    mv = memoryview(buf)
    node_count = _check_header(mv, FRAME_BATCH)
    off = HEADER_SIZE + 2
    end = len(mv)
    out: list[BatchSample] = []
    for _ in range(node_count):
        if off + 2 > end:
            raise ValueError("truncated SPK1 batch node_id_len")
        (nid_len,) = _U16.unpack_from(mv, off)
        off += 2
        if off + nid_len + 16 > end:
            raise ValueError("truncated SPK1 batch node header")
        node_id = bytes(mv[off : off + nid_len]).decode("utf-8")
        off += nid_len
        ts, seq, interval_ms, metric_count = _NODE_META.unpack_from(mv, off)
        off += 16
        metrics_bytes = metric_count * 10
        if off + metrics_bytes + 4 > end:
            raise ValueError("truncated SPK1 batch metrics")
        metrics = list(_METRIC.iter_unpack(mv[off : off + metrics_bytes])) if metric_count else []
        off += metrics_bytes
        (meta_len,) = _U32.unpack_from(mv, off)
        off += 4
        if off + meta_len > end:
            raise ValueError("truncated SPK1 batch meta_json")
        meta_json = bytes(mv[off : off + meta_len]) if meta_len else b""
        off += meta_len
        out.append(
            BatchSample(
                node_id=node_id,
                ts=ts,
                seq=seq,
                interval_ms=interval_ms,
                metrics=metrics,
                meta_json=meta_json,
            )
        )
    return out
