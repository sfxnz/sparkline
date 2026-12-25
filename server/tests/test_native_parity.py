"""Parity tests for the native Rust data-plane FFI bridge (libsparkline_core.so)."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from sparkline.agent.app import create_app
from sparkline.agent.collectors.prom import parse_exposition
from sparkline.agent.sampler import Sampler
from sparkline.agent.store import Store
from sparkline.common import native
from sparkline.common.schema import HistoryResponse, NodeInfo

FIXTURES = Path(__file__).parent / "fixtures" / "agent" / "llm"
VLLM_EXPOSITION = (FIXTURES / "vllm_metrics.txt").read_text()


def _make_bucket_row(i: int, res: int) -> tuple[dict[str, list[float]], float]:
    # Partial covered_s < res on every 5th row to exercise weighted averages and timestamps.
    covered = float(res * 0.25) if i % 5 == 0 else float(res)
    util = round(10.0 + (i * 7.3) % 85.0, 3)
    row: dict[str, list[float]] = {
        # avg
        "gpu0.util": [util, round(max(0.0, util - 4.5), 3), round(min(100.0, util + 4.5), 3)],
        "mem.used": [
            3_531_036_839_936.0 + i * 4096.0,
            3_531_036_839_936.0 + i * 4096.0 - 1024.0,
            3_531_036_839_936.0 + i * 4096.0 + 1024.0,
        ],
        # last (counter)
        "gpu0.energy_j": [
            1_000_000.0 + i * 123.45,
            1_000_000.0 + i * 123.45 - 10.0,
            1_000_000.0 + i * 123.45,
        ],
        # or (bitmask)
        "gpu0.throttle_mask": [
            float(0x1 if i % 7 == 0 else (0x4 if i % 11 == 0 else 0)),
            0.0,
            float(0x4 if i % 11 == 0 else (0x1 if i % 7 == 0 else 0)),
        ],
        # sum (per-interval event counts)
        "net.eth0.errors": [float(i % 4), 0.0, float(i % 4)],
        "net.eth0.drops": [float((i * 3) % 5), 0.0, float((i * 3) % 5)],
    }
    # Intermittent metric absent on some slots to verify NaN/None handling.
    if i % 3 != 0:
        row["cpu.util"] = [round(20.0 + (i * 3.1) % 60.0, 3), 15.0, 90.0]
    return row, covered


def _seed_columnar_store(tmp_path: Path, now: int, span_s: int, res: int) -> tuple[Store, float, float]:
    t_from = float(now - span_s)
    t_to = float(now)
    store = Store(str(tmp_path / f"store_{span_s}"))

    if res == 10:
        step = 10 if span_s <= 3600 else 30
        ts = int(t_from // 10 * 10)
        idx = 0
        while ts <= now - 10:
            # Leave a 120s gap in the middle of the window.
            if abs(ts - (now - span_s // 2)) >= 60:
                data, cov = _make_bucket_row(idx, 10)
                store.write(10, ts, data, cov)
                idx += 1
            ts += step
    else:
        n_target = 750
        stride = max(60, ((span_s // n_target) // 60) * 60)
        ts = int(t_from // 60 * 60)
        idx = 0
        gap_mid = now - span_s // 2
        gap_half = max(600, span_s // 30)
        while ts <= now - 60:
            if abs(ts - gap_mid) >= gap_half:
                data, cov = _make_bucket_row(idx, 60)
                store.write(60, ts, data, cov)
                idx += 1
            ts += stride

    store.close()
    return store, t_from, t_to


@pytest.mark.skipif(not native.is_available(), reason="libsparkline_core.so not built")
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("label", "span_s", "source_res", "expected_res"),
    [
        ("1h", 3600, 10, 10.0),
        ("6h", 6 * 3600, 10, 40.0),
        ("24h", 24 * 3600, 60, 180.0),
        ("7d", 7 * 86400, 60, 1020.0),
        ("30d", 30 * 86400, 60, 4320.0),
    ],
)
async def test_native_query_history_exact_parity_across_ranges(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    label: str,
    span_s: int,
    source_res: int,
    expected_res: float,
) -> None:
    now = 1_800_000_000
    monkeypatch.setattr("sparkline.agent.sampler.time.time", lambda: float(now))
    store, t_from, t_to = _seed_columnar_store(tmp_path, now, span_s, source_res)
    # Empty ring guarantees the pure-SQLite path (no ring overlap).
    sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=store)

    key_sets: list[list[str] | None] = [
        [
            "gpu0.util",
            "mem.used",
            "gpu0.energy_j",
            "gpu0.throttle_mask",
            "net.eth0.errors",
            "net.eth0.drops",
            "cpu.util",
            "nonexistent.metric",
        ],
        None,
    ]
    try:
        for keys in key_sets:
            # 1. Pure Python baseline
            monkeypatch.setattr(native, "is_available", lambda: False)
            py_resp = await sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)

            # 2. Direct native FFI call
            monkeypatch.setattr(native, "is_available", lambda: True)
            raw_json = native.query_history_json(store.path, "node-1", source_res, t_from, t_to, 600, keys)
            assert raw_json is not None, f"{label}: native.query_history_json returned None"
            ffi_resp = HistoryResponse.model_validate_json(raw_json)

            # 3. Sampler.history() and Sampler.history_json() via native fast path
            sampler_resp = await sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)
            sampler_json = await sampler.history_json(keys=keys, t_from=t_from, t_to=t_to, points=600)
            sampler_json_resp = HistoryResponse.model_validate_json(sampler_json)

            for tag, got in (
                ("ffi", ffi_resp),
                ("sampler.history", sampler_resp),
                ("sampler.history_json", sampler_json_resp),
            ):
                assert got.node_id == py_resp.node_id
                assert got.resolution_s == expected_res == py_resp.resolution_s, (
                    f"{label} ({tag}, keys={keys}): resolution_s mismatch"
                )
                assert got.ts == py_resp.ts, f"{label} ({tag}, keys={keys}): ts mismatch"
                assert got.series == py_resp.series, f"{label} ({tag}, keys={keys}): series mismatch"
                assert got.min == py_resp.min, f"{label} ({tag}, keys={keys}): min mismatch"
                assert got.max == py_resp.max, f"{label} ({tag}, keys={keys}): max mismatch"
    finally:
        await sampler.stop()


def _populate_live_ring(sampler: Sampler, now: int, seconds: int = 900) -> None:
    """Populate the sampler's 1s live ring with overlapping metrics plus ring-only metrics."""
    start = now - seconds + 1
    for idx in range(seconds):
        ts = float(start + idx)
        util = round(15.0 + (idx * 3.7) % 80.0, 3)
        flat: dict[str, float] = {
            "gpu0.util": util,
            "mem.used": 3_531_036_839_936.0 + (idx + 5000) * 4096.0,
            "gpu0.energy_j": 2_000_000.0 + idx * 12.345,
            "gpu0.throttle_mask": float(0x2 if idx % 13 == 0 else (0x8 if idx % 19 == 0 else 0)),
            "net.eth0.errors": float(idx % 3),
            "net.eth0.drops": float((idx * 2) % 4),
            # Ring-only metrics not yet flushed to SQLite.
            "ring.only.gauge": round(40.0 + (idx * 1.9) % 50.0, 3),
            "ring.only.errors": float(idx % 5),
        }
        if idx % 4 != 0:
            flat["cpu.util"] = round(25.0 + (idx * 2.3) % 55.0, 3)
        sampler.ring.add(ts, flat)


def _dummy_node_info(node_id: str) -> NodeInfo:
    return NodeInfo(
        node_id=node_id,
        hostname=node_id,
        agent_version="0.0.0",
        os="linux",
        kernel="6.0",
        cpu_model="test",
        cores=[],
        mem_total=1024,
        swap_total=0,
        gpus=[],
        net=[],
        disks=[],
        sensors=[],
        unsupported=[],
        tools={},
        sample_interval_ms=1000,
        boot_time=0.0,
    )


@pytest.mark.skipif(not native.is_available(), reason="libsparkline_core.so not built")
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("label", "span_s", "source_res", "expected_res"),
    [
        ("1h", 3600, 10, 10.0),
        ("6h", 6 * 3600, 10, 40.0),
        ("24h", 24 * 3600, 60, 180.0),
        ("7d", 7 * 86400, 60, 1020.0),
        ("30d", 30 * 86400, 60, 4320.0),
    ],
)
async def test_native_query_history_with_live_ring_exact_parity(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    label: str,
    span_s: int,
    source_res: int,
    expected_res: float,
) -> None:
    now = 1_800_000_000
    monkeypatch.setattr("sparkline.agent.sampler.time.time", lambda: float(now))
    store, t_from, t_to = _seed_columnar_store(tmp_path, now, span_s, source_res)
    sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=store)
    _populate_live_ring(sampler, now, seconds=900)
    app = create_app(sampler, lambda: _dummy_node_info("node-1"), "tok", manage_sampler=False)

    key_sets: list[list[str] | None] = [
        [
            "gpu0.util",
            "mem.used",
            "gpu0.energy_j",
            "gpu0.throttle_mask",
            "net.eth0.errors",
            "net.eth0.drops",
            "cpu.util",
            "ring.only.gauge",
            "ring.only.errors",
            "nonexistent.metric",
        ],
        None,
    ]
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            for keys in key_sets:
                # 1. Pure Python baseline (_history_python)
                monkeypatch.setattr(native, "is_available", lambda: False)
                py_resp = await sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)

                # 2. Native Sampler.history(), Sampler.history_json(), and GET /api/v1/history
                monkeypatch.setattr(native, "is_available", lambda: True)
                sampler_resp = await sampler.history(keys=keys, t_from=t_from, t_to=t_to, points=600)
                sampler_json = await sampler.history_json(keys=keys, t_from=t_from, t_to=t_to, points=600)
                sampler_json_resp = HistoryResponse.model_validate_json(sampler_json)

                params: dict[str, str | int | float] = {"from": t_from, "to": t_to, "points": 600}
                if keys is not None:
                    params["keys"] = ",".join(keys)
                http_res = await client.get(
                    "/api/v1/history", params=params, headers={"Authorization": "Bearer tok"}
                )
                assert http_res.status_code == 200
                http_resp = HistoryResponse.model_validate_json(http_res.text)

                for tag, got in (
                    ("sampler.history", sampler_resp),
                    ("sampler.history_json", sampler_json_resp),
                    ("GET /api/v1/history", http_resp),
                ):
                    assert got.node_id == py_resp.node_id
                    assert got.resolution_s == expected_res == py_resp.resolution_s, (
                        f"{label} ({tag}, keys={keys}): resolution_s mismatch"
                    )
                    assert got.ts == py_resp.ts, f"{label} ({tag}, keys={keys}): ts mismatch"
                    assert got.series == py_resp.series, f"{label} ({tag}, keys={keys}): series mismatch"
                    assert got.min == py_resp.min, f"{label} ({tag}, keys={keys}): min mismatch"
                    assert got.max == py_resp.max, f"{label} ({tag}, keys={keys}): max mismatch"
    finally:
        await sampler.stop()


@pytest.mark.skipif(not native.is_available(), reason="libsparkline_core.so not built")
@pytest.mark.asyncio
@pytest.mark.parametrize("points", [600, 1000])
async def test_native_query_history_young_agent_ring_only_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, points: int
) -> None:
    """When SQLite has no buckets older than ring_oldest, native path downsamples the ring alone."""
    now = 1_800_000_000
    monkeypatch.setattr("sparkline.agent.sampler.time.time", lambda: float(now))
    store = Store(str(tmp_path / f"young_{points}"))
    # Only a single SQLite bucket inside the ring window (ts_center + res/2 > ring_oldest).
    data, cov = _make_bucket_row(0, 10)
    store.write(10, now - 60, data, cov)
    store.close()

    sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=store)
    _populate_live_ring(sampler, now, seconds=900)
    t_from = float(now - 3600)
    t_to = float(now)

    try:
        monkeypatch.setattr(native, "is_available", lambda: False)
        py_resp = await sampler.history(keys=None, t_from=t_from, t_to=t_to, points=points)

        monkeypatch.setattr(native, "is_available", lambda: True)
        native_resp = await sampler.history(keys=None, t_from=t_from, t_to=t_to, points=points)
        native_json = await sampler.history_json(keys=None, t_from=t_from, t_to=t_to, points=points)
        native_json_resp = HistoryResponse.model_validate_json(native_json)

        for tag, got in (("sampler.history", native_resp), ("sampler.history_json", native_json_resp)):
            assert got.node_id == py_resp.node_id
            assert got.resolution_s == py_resp.resolution_s, f"young ({tag}, points={points})"
            assert got.ts == py_resp.ts, f"young ({tag}, points={points})"
            assert got.series == py_resp.series, f"young ({tag}, points={points})"
            assert got.min == py_resp.min, f"young ({tag}, points={points})"
            assert got.max == py_resp.max, f"young ({tag}, points={points})"
    finally:
        await sampler.stop()


@pytest.mark.skipif(not native.is_available(), reason="libsparkline_core.so not built")
def test_native_prom_extract_vllm_parity_and_filtering() -> None:
    noise = (
        "# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.\n"
        'node_cpu_seconds_total{cpu="0",mode="idle"} 12345.67 1700000000000\n'
        'http_requests_total{method="GET",path="/metrics"} 42\n'
        'vllm:escaped_test{path="C:\\\\dir",quote="say \\"hi\\"",brace="}"} 2.5 1700000000000\n'
        "vllm:nan_gauge NaN\n"
        "vllm:inf_gauge +Inf\n"
        "vllm:neg_inf_gauge -Inf\n"
        "not a sample line at all\n"
        "\n"
    )
    exposition = VLLM_EXPOSITION + "\n" + noise

    py_parsed = parse_exposition(exposition)
    expected = [
        (s.name, dict(s.labels), s.value)
        for name, series_list in py_parsed.items()
        if name.startswith("vllm:")
        for s in series_list
    ]

    for payload in (exposition, exposition.encode("utf-8")):
        got = native.prom_extract(payload, ["vllm:"])
        assert got is not None
        # No unrelated metrics leak through.
        assert all(name.startswith("vllm:") for name, _, _ in got)
        assert not any(
            name.startswith(("python_gc_", "process_", "node_cpu_", "http_requests_")) for name, _, _ in got
        )
        # Exact parity with Python parse_exposition on every vLLM gauge, counter, and histogram bucket.
        assert got == expected

    # Multiple prefixes include both vllm: and process_start_time_seconds.
    got_multi = native.prom_extract(exposition, ["vllm:", "process_start_time_seconds"])
    assert got_multi is not None
    expected_multi = [
        (s.name, dict(s.labels), s.value)
        for name, series_list in py_parsed.items()
        if name.startswith(("vllm:", "process_start_time_seconds"))
        for s in series_list
    ]
    assert sorted(got_multi, key=lambda x: (x[0], sorted(x[1].items()))) == sorted(
        expected_multi, key=lambda x: (x[0], sorted(x[1].items()))
    )


@pytest.mark.asyncio
async def test_native_graceful_fallback_when_library_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(native, "_get_lib", lambda: None)
    assert native.is_available() is False
    assert native.query_history_json(str(tmp_path / "missing.sqlite"), "n", 60, 0.0, 60.0, 10, None) is None
    assert native.prom_extract(VLLM_EXPOSITION, ["vllm:"]) is None

    now = 1_800_000_000
    monkeypatch.setattr("sparkline.agent.sampler.time.time", lambda: float(now))
    store, t_from, t_to = _seed_columnar_store(tmp_path, now, 3600, 10)
    sampler = Sampler("node-1", [], interval_ms=1000, ring_seconds=900, store=store)
    try:
        resp = await sampler.history(keys=["gpu0.util"], t_from=t_from, t_to=t_to, points=600)
        raw = await sampler.history_json(keys=["gpu0.util"], t_from=t_from, t_to=t_to, points=600)
        assert resp.resolution_s == 10.0
        assert len(resp.ts) > 0
        assert json.loads(raw)["ts"] == resp.ts
    finally:
        await sampler.stop()
