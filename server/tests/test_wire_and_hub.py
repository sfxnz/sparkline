from __future__ import annotations

import asyncio
import json
import math

import pytest

from sparkline.common.wire import (
    FRAME_BATCH,
    FRAME_REGISTRY,
    MAGIC,
    BatchSample,
    MetricRegistry,
    decode_batch,
    decode_registry,
    encode_batch,
    encode_registry,
)
from sparkline.console.hub import Hub


class RecordingSocket:
    """Fake WebSocket recording both text and binary frames."""

    def __init__(self) -> None:
        self.texts: list[str] = []
        self.binaries: list[bytes] = []

    async def send_text(self, data: str) -> None:
        self.texts.append(data)

    async def send_bytes(self, data: bytes) -> None:
        self.binaries.append(data)


class TextOnlySocket:
    """Legacy fake WebSocket implementing only send_text."""

    def __init__(self) -> None:
        self.texts: list[str] = []

    async def send_text(self, data: str) -> None:
        self.texts.append(data)


# -- SPK1 0x01 registry tests -----------------------------------------------------------------------


def test_registry_round_trip_empty_and_populated():
    empty_frame = encode_registry([])
    assert empty_frame[:6] == MAGIC + bytes([FRAME_REGISTRY, 0])
    assert decode_registry(empty_frame) == []

    entries = [
        (0, "cpu.util_pct"),
        (1, "gpu0.temp_c"),
        (2, "mem.used_bytes"),
        (42, "disk.nvme0n1.read_bps"),
        (100, "temp.tctl_c_utf8_\u00b0"),
    ]
    frame = encode_registry(entries)
    assert frame[:6] == MAGIC + bytes([FRAME_REGISTRY, 0])
    assert decode_registry(frame) == entries
    assert decode_registry(memoryview(frame)) == entries


def test_metric_registry_delta_and_snapshot():
    reg = MetricRegistry()
    assert len(reg) == 0
    assert reg.encode_delta() is None
    assert decode_registry(reg.encode_snapshot()) == []

    m1 = reg.encode_flat({"cpu.util_pct": 12.5, "gpu0.util_pct": 88.0})
    assert m1 == [(0, 12.5), (1, 88.0)]
    assert reg.get_id("cpu.util_pct") == 0
    assert reg.get_name(1) == "gpu0.util_pct"
    assert reg.get_id("missing") is None
    assert reg.get_name(99) is None

    delta1 = reg.encode_delta()
    assert delta1 is not None
    assert decode_registry(delta1) == [(0, "cpu.util_pct"), (1, "gpu0.util_pct")]
    assert reg.encode_delta() is None

    # Repeat existing keys: no delta
    m2 = reg.encode_flat({"cpu.util_pct": 15.0, "gpu0.util_pct": 91.0})
    assert m2 == [(0, 15.0), (1, 91.0)]
    assert reg.encode_delta() is None

    # Add one new key: delta contains only the new entry, snapshot contains all 3
    m3 = reg.encode_flat({"gpu0.util_pct": 92.0, "mem.used_bytes": 1024.0})
    assert m3 == [(1, 92.0), (2, 1024.0)]
    delta2 = reg.encode_delta()
    assert delta2 is not None
    assert decode_registry(delta2) == [(2, "mem.used_bytes")]
    assert decode_registry(reg.encode_snapshot()) == [
        (0, "cpu.util_pct"),
        (1, "gpu0.util_pct"),
        (2, "mem.used_bytes"),
    ]


# -- SPK1 0x02 batch tests --------------------------------------------------------------------------


def test_batch_round_trip_empty_and_single_node():
    empty_frame = encode_batch([])
    assert empty_frame[:6] == MAGIC + bytes([FRAME_BATCH, 0])
    assert decode_batch(empty_frame) == []

    sample_no_meta = BatchSample(
        node_id="spark1",
        ts=1735000000.25,
        seq=42,
        interval_ms=1000,
        metrics=[(0, 12.5), (1, -3.75), (2, 0.0)],
    )
    frame_no_meta = encode_batch([sample_no_meta])
    assert frame_no_meta[:6] == MAGIC + bytes([FRAME_BATCH, 0])
    assert decode_batch(frame_no_meta) == [sample_no_meta]

    meta = b'{"node_id":"spark1","procs":[{"pid":123,"cmd":"vllm"}]}'
    sample_with_meta = BatchSample(
        node_id="spark1",
        ts=1735000001.5,
        seq=43,
        interval_ms=250,
        metrics=[(0, 99.9), (7, 1e12)],
        meta_json=meta,
    )
    frame_with_meta = encode_batch([sample_with_meta])
    decoded = decode_batch(memoryview(frame_with_meta))
    assert decoded == [sample_with_meta]


@pytest.mark.parametrize("with_meta", [False, True])
def test_batch_round_trip_100_nodes_x_131_metrics(with_meta: bool):
    samples: list[BatchSample] = []
    for n in range(100):
        metrics = [(m, float(n * 1000 + m) + 0.125) for m in range(131)]
        meta = (
            json.dumps({"node_id": f"node-{n:03d}", "seq": n + 10}, separators=(",", ":")).encode("utf-8")
            if with_meta
            else b""
        )
        samples.append(
            BatchSample(
                node_id=f"node-{n:03d}",
                ts=1735000100.0 + n * 0.01,
                seq=n + 10,
                interval_ms=1000,
                metrics=metrics,
                meta_json=meta,
            )
        )

    frame = encode_batch(samples)
    decoded = decode_batch(frame)
    assert len(decoded) == 100
    for orig, got in zip(samples, decoded, strict=True):
        assert got.node_id == orig.node_id
        assert math.isclose(got.ts, orig.ts, rel_tol=0.0, abs_tol=0.0)
        assert got.seq == orig.seq
        assert got.interval_ms == orig.interval_ms
        assert got.metrics == orig.metrics
        assert got.meta_json == orig.meta_json


def test_wire_decode_rejects_corrupt_frames():
    with pytest.raises(ValueError, match="too short"):
        decode_registry(b"SPK1")
    with pytest.raises(ValueError, match="invalid SPK1 magic"):
        decode_batch(b"NOPE\x02\x00\x00\x00")
    with pytest.raises(ValueError, match="unexpected SPK1 frame type"):
        decode_batch(encode_registry([(0, "cpu.util_pct")]))
    with pytest.raises(ValueError, match="unexpected SPK1 frame type"):
        decode_registry(encode_batch([]))
    valid = encode_batch([BatchSample("n1", 1.0, 1, 1000, [(0, 1.0)], b"{}")])
    with pytest.raises(ValueError, match="truncated"):
        decode_batch(valid[:-1])


# -- Hub coalesced binary fan-out tests -------------------------------------------------------------


async def test_hub_coalesced_fanout_50_nodes_4_ticks_20_binary_clients():
    # Use a long coalesce interval so we drive flushes deterministically with flush_binary_now().
    hub = Hub(coalesce_ms=60_000)

    bin_sockets = [RecordingSocket() for _ in range(20)]
    bin_clients = [hub.add(ws, binary=True) for ws in bin_sockets]
    json_sockets = [TextOnlySocket() for _ in range(2)]
    json_clients = [hub.add(ws, binary=False) for ws in json_sockets]

    pumps = [asyncio.create_task(c.pump()) for c in bin_clients + json_clients]
    try:
        assert hub.has_binary_clients()
        assert hub.has_text_clients()

        # Feed 50 nodes x 4 ticks = 200 samples before a single coalesced flush.
        for tick in range(4):
            for n in range(50):
                node_id = f"node-{n:02d}"
                flat = {
                    "cpu.util_pct": float(tick * 10 + n),
                    "gpu0.util_pct": float(tick * 20 + n),
                    "mem.used_bytes": float(1000 * (tick + 1) + n),
                }
                meta = json.dumps({"node_id": node_id, "tick": tick}, separators=(",", ":")).encode("utf-8")
                hub.enqueue_sample(
                    node_id=node_id,
                    ts=1735000000.0 + tick,
                    seq=tick + 1,
                    interval_ms=1000,
                    flat=flat,
                    meta_json=meta,
                )
                hub.broadcast_text(
                    f'{{"type":"sample","node_id":{json.dumps(node_id)},"tick":{tick}}}',
                    droppable=True,
                    text_only=True,
                )

        # Control broadcast must reach both binary and JSON clients as text.
        hub.broadcast({"type": "event", "id": 1}, droppable=False)

        flushed = hub.flush_binary_now()
        assert flushed is not None
        # Second flush with no new samples is a no-op.
        assert hub.flush_binary_now() is None

        # Let pumps drain all queued frames.
        for _ in range(20):
            await asyncio.sleep(0)

        # Every binary client receives:
        # - 1 delta 0x01 registry frame (priority)
        # - 1 coalesced 0x02 batch frame (NOT 200 frames!)
        # - 1 control event text frame (and 0 JSON sample text frames)
        for ws in bin_sockets:
            assert len(ws.texts) == 1
            assert json.loads(ws.texts[0]) == {"type": "event", "id": 1}
            assert len(ws.binaries) == 2

            reg_entries = decode_registry(ws.binaries[0])
            assert dict(reg_entries) == {
                0: "cpu.util_pct",
                1: "gpu0.util_pct",
                2: "mem.used_bytes",
            }
            # Exact same shared bytes object was enqueued to every binary client.
            assert ws.binaries[1] is flushed

            batch = decode_batch(ws.binaries[1])
            assert len(batch) == 50
            by_node = {s.node_id: s for s in batch}
            for n in range(50):
                s = by_node[f"node-{n:02d}"]
                assert s.seq == 4  # latest tick (tick=3 -> seq=4)
                assert s.ts == 1735000003.0
                assert s.interval_ms == 1000
                assert s.metrics == [
                    (0, float(30 + n)),
                    (1, float(60 + n)),
                    (2, float(4000 + n)),
                ]
                assert json.loads(s.meta_json) == {"node_id": f"node-{n:02d}", "tick": 3}

        # Legacy JSON clients keep receiving normal JSON sample frames + control event.
        for ws in json_sockets:
            assert any('"type":"event"' in t for t in ws.texts)
            sample_texts = [t for t in ws.texts if '"type":"sample"' in t]
            assert len(sample_texts) > 0
            assert sample_texts[-1] == '{"type":"sample","node_id":"node-49","tick":3}'
    finally:
        for p in pumps:
            p.cancel()
        await asyncio.gather(*pumps, return_exceptions=True)
        await hub.close()


async def test_hub_coalesce_loop_lifecycle_and_noop_without_binary_clients():
    hub = Hub(coalesce_ms=20)
    # Without binary clients, enqueue_sample is a no-op and does not populate registry or pending batch.
    hub.enqueue_sample("n1", 1.0, 1, 1000, {"cpu.util_pct": 5.0}, b"{}")
    assert len(hub.registry) == 0
    assert hub.flush_binary_now() is None
    assert hub._coalesce_task is None

    ws = RecordingSocket()
    client = hub.add(ws, binary=True)
    pump = asyncio.create_task(client.pump())
    try:
        assert hub._coalesce_task is not None
        hub.enqueue_sample("n1", 10.0, 1, 1000, {"cpu.util_pct": 42.0}, b'{"ok":true}')
        # Wait for the 20 ms background coalesce loop to flush automatically.
        for _ in range(50):
            if len(ws.binaries) >= 2:
                break
            await asyncio.sleep(0.01)
        assert len(ws.binaries) == 2
        assert decode_batch(ws.binaries[1])[0].metrics == [(0, 42.0)]
    finally:
        hub.remove(client)
        assert not hub.has_binary_clients()
        assert hub._coalesce_task is None
        pump.cancel()
        await asyncio.gather(pump, return_exceptions=True)
        await hub.close()
