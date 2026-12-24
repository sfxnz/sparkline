"""Sampler + FastAPI app with injected fake collectors (no hardware access)."""

from __future__ import annotations

import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sparkline.agent.app import create_app
from sparkline.agent.config import AgentConfig
from sparkline.agent.sampler import Sampler
from sparkline.agent.store import Store
from sparkline.common.metrics import flatten
from sparkline.common.schema import CpuSample, GpuSample, MemSample, NetSample, NodeInfo, Sample

TOKEN = "s3cret"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


class FakeGpu:
    name = "gpu"

    def __init__(self) -> None:
        self.n = 0

    def caps(self) -> dict:
        return {}

    def collect(self) -> dict:
        self.n += 1
        return {"gpu": [GpuSample(index=0, util=float(self.n), temp_c=60.0, throttle_mask=0)]}


class FakeMem:
    name = "memory"

    def caps(self) -> dict:
        return {}

    def collect(self) -> dict:
        return {
            "mem": MemSample(
                total=100,
                available=40,
                used=60,
                free=10,
                anon=20,
                cache=25,
                shmem=5,
                kernel=5,
                other=30,
                swap_total=0,
                swap_used=0,
            )
        }


class FakeCpu:
    name = "cpu"

    def caps(self) -> dict:
        return {}

    def collect(self) -> dict:
        return {"cpu": CpuSample(util=5, per_core=[5.0], freq_mhz=[None], load1=0.1, load5=0.1, load15=0.1)}


class Broken:
    name = "thermal"

    def caps(self) -> dict:
        return {}

    def collect(self) -> dict:
        raise OSError("hwmon vanished")


def info() -> NodeInfo:
    return NodeInfo(
        node_id="n1",
        hostname="n1",
        agent_version="t",
        os="x",
        kernel="k",
        cpu_model="c",
        cores=[],
        mem_total=100,
        swap_total=0,
        gpus=[],
        net=[],
        disks=[],
        sensors=[],
        unsupported=[],
        tools={},
        sample_interval_ms=250,
        boot_time=0,
    )


def make(tmp_path, interval_ms=1000, collectors=None, ring_seconds=10):
    return Sampler(
        "n1",
        collectors or [FakeGpu(), FakeMem(), FakeCpu(), Broken()],
        interval_ms,
        ring_seconds=ring_seconds,
        store=Store(str(tmp_path)),
    )


def test_fault_isolation_and_ring(tmp_path):
    s = make(tmp_path)
    for _ in range(15):
        s.collect_once()
    smp = s.latest
    assert smp.errors == {"thermal": "OSError: hwmon vanished"}
    assert smp.gpu[0].util == 15 and smp.temps == [] and smp.mem.used == 60
    rows = s.ring.rows()
    assert [d["gpu0.util"] for _, d in rows] == [float(n) for n in range(6, 16)]
    assert rows[-1] == (smp.ts, flatten(smp))


def test_missing_mem_uses_last_good_and_flags(tmp_path):
    mem = FakeMem()
    s = make(tmp_path, collectors=[mem, FakeCpu()])
    s.collect_once()
    mem.collect = Broken.collect.__get__(mem)
    s.collect_once()
    smp = s.latest
    assert smp.mem.used == 60 and "memory" in smp.errors


def test_interval_validation(tmp_path):
    with pytest.raises(ValueError):
        make(tmp_path, interval_ms=100)


def test_rest_auth_snapshot_history(tmp_path):
    s = make(tmp_path, ring_seconds=900)
    app = create_app(s, info, TOKEN, manage_sampler=False)
    with TestClient(app) as c:
        assert c.get("/healthz").status_code == 200
        assert c.get("/api/v1/info").status_code == 401
        assert c.get("/api/v1/info", headers={"Authorization": "Bearer nope"}).status_code == 401
        assert c.get("/api/v1/info", headers=AUTH).json()["node_id"] == "n1"
        assert c.get("/api/v1/snapshot", headers=AUTH).status_code == 503
        for _ in range(5):
            s.collect_once()
        snap = c.get("/api/v1/snapshot", headers=AUTH).json()
        assert snap["seq"] == 5 and snap["errors"] == {"thermal": "OSError: hwmon vanished"}
        h = c.get("/api/v1/history", params={"keys": "gpu0.util,mem.used,nope"}, headers=AUTH).json()
        assert h["resolution_s"] == 1.0 and len(h["ts"]) == 5
        assert h["series"]["gpu0.util"] == [1.0, 2.0, 3.0, 4.0, 5.0]
        assert h["min"]["mem.used"] == [60.0] * 5 and h["max"]["gpu0.util"][-1] == 5.0
        assert h["series"]["nope"] == [None] * 5
        h = c.get("/api/v1/history", params={"keys": "gpu0.util", "points": 1}, headers=AUTH).json()
        assert (h["series"]["gpu0.util"], h["min"]["gpu0.util"], h["max"]["gpu0.util"]) == (
            [3.0],
            [1.0],
            [5.0],
        )
        assert c.get("/api/v1/history", params={"from": 10, "to": 5}, headers=AUTH).status_code == 400
        assert c.request("DELETE", "/api/v1/history", headers=AUTH, json={}).status_code == 400
        assert c.request("DELETE", "/api/v1/history", json={"confirm": "DELETE"}).status_code == 401
        r = c.request("DELETE", "/api/v1/history", headers=AUTH, json={"confirm": "DELETE"})
        assert r.status_code == 200 and s.ring.rows() == []


def test_history_serves_any_stored_key_and_any_key_count(tmp_path):
    s = make(tmp_path)
    quoted = 'fs.media_u_My "Disk".used_pct'
    many = [f"k{i}" for i in range(2000)]
    t = int(time.time()) // 60 * 60 - 8 * 86400
    row = {quoted: [41.5, 41.0, 42.0], "mem.used": [5.0, 5.0, 5.0]}
    row |= {k: [i, i, i] for i, k in enumerate(many)}
    s._db.submit(s.store.write, 60, t, row, 60.0).result()
    span = {"from": t - 3600, "to": t + 3600}
    with TestClient(create_app(s, info, TOKEN, manage_sampler=False)) as c:
        r = c.get("/api/v1/history", params={**span, "keys": f"{quoted},nope"}, headers=AUTH)
        assert r.status_code == 200
        h = r.json()
        assert h["ts"] == [t + 30] and h["series"] == {quoted: [41.5], "nope": [None]}
        assert (h["min"][quoted], h["max"][quoted]) == ([41.0], [42.0])
        r = c.get("/api/v1/history", params={**span, "keys": ",".join(many)}, headers=AUTH)
        assert r.status_code == 200
        assert r.json()["series"] == {k: [float(i)] for i, k in enumerate(many)}


def test_tokenless_agent_answers_only_local_non_browser_requests(tmp_path):
    """No token (loopback bind): a DNS-rebinding page sends its own Host, and browsers send Origin."""
    s = make(tmp_path)
    app = create_app(s, info, "", manage_sampler=False)
    with TestClient(app, base_url="http://127.0.0.1:29971") as c:
        assert c.get("/api/v1/info").status_code == 200
        assert c.get("/api/v1/info", headers={"Host": "localhost:29971"}).status_code == 200
        assert c.get("/api/v1/info", headers={"Host": "[::1]:29971"}).status_code == 200
        rebind = {"Host": "rebind.attacker.example:29971"}
        assert c.get("/api/v1/info", headers=rebind).status_code == 403
        page = {"Origin": "http://127.0.0.1:29971"}
        assert (
            c.request("DELETE", "/api/v1/history", headers=page, json={"confirm": "DELETE"}).status_code
            == 403
        )
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/api/v1/stream", headers=rebind) as ws:
            ws.receive_text()
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/api/v1/stream", headers=page) as ws:
            ws.receive_text()
    app = create_app(s, info, TOKEN, manage_sampler=False)  # with a token the bearer check is what counts
    with TestClient(app) as c:
        assert c.get("/api/v1/info", headers={**AUTH, "Host": "spark1.lan:9750"}).status_code == 200


def test_websocket_hello_sample_and_auth(tmp_path):
    s = make(tmp_path, interval_ms=250)
    app = create_app(s, info, TOKEN)  # sampler loop runs inside the app lifespan
    with TestClient(app) as c:
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/api/v1/stream") as ws:
            ws.receive_text()
        with c.websocket_connect(f"/api/v1/stream?token={TOKEN}") as ws:
            hello = json.loads(ws.receive_text())
            assert hello["type"] == "hello" and hello["info"]["node_id"] == "n1"
            msg = json.loads(ws.receive_text())
            assert msg["type"] == "sample" and msg["node_id"] == "n1"
            assert msg["sample"]["gpu"][0]["util"] >= 1
        with c.websocket_connect("/api/v1/stream", headers=AUTH) as ws:
            assert json.loads(ws.receive_text())["type"] == "hello"
    assert s.subscribers == set()


def test_wrong_tokens_are_throttled_per_client_and_short_tokens_refused(tmp_path):
    app = create_app(make(tmp_path), info, TOKEN, manage_sampler=False)
    with TestClient(app) as c:
        wrong = {"Authorization": "Bearer guess"}
        codes = [c.get("/api/v1/info", headers=wrong).status_code for _ in range(11)]
        assert codes[:10] == [401] * 10 and codes[10] == 429
        assert c.get("/api/v1/info", headers=AUTH).status_code == 429  # even the right one, for a minute
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/api/v1/stream", headers=AUTH) as ws:
            ws.receive_text()
    with pytest.raises(ValueError, match="at least 16"):
        AgentConfig(token="x").validate()
    AgentConfig(token="").validate()  # tokenless (loopback only) stays possible
    AgentConfig(token="0123456789abcdef").validate()


def test_rollups_reach_sqlite(tmp_path):
    s = make(tmp_path)
    t0 = 1_000_000.0
    for i in range(25):  # 25 s of samples -> two closed 10 s buckets
        smp = s.tick()
        smp.ts = t0 + i
        s._record(smp)
    s._db.submit(lambda: None).result()
    rows, covered = s._db.submit(s.store.query, 10, t0, t0 + 100).result()
    assert [ts for ts, _ in rows] == [t0 + 5, t0 + 15]  # served at bucket centres
    assert rows[0][1]["gpu0.util"] == [5.5, 1.0, 10.0]
    assert covered == [10.0, 10.0]


async def test_run_discards_warmup_tick():
    """The first tick only primes delta collectors (their 'no previous reading' 0.0 is not data)."""
    gpu = FakeGpu()
    s = Sampler("n1", [gpu, FakeMem(), FakeCpu()], interval_ms=250)
    q = s.subscribe()
    s.start()
    await asyncio.sleep(0.4)
    await s.stop()
    first = Sample.model_validate(json.loads(q.get_nowait())["sample"])
    assert first.seq == 1 and first.gpu[0].util == 2.0  # call 1 was the warm-up
    assert s.ring.rows()[0][1]["gpu0.util"] == 2.0


@pytest.mark.parametrize("interval_ms", [250, 1000, 5000])
async def test_first_two_samples_are_one_interval_apart(monkeypatch, interval_ms):
    """Exercise the real loop with a virtual clock so executor scheduling cannot affect the assertion."""
    s = Sampler("n1", [FakeMem(), FakeCpu()], interval_ms=interval_ms)
    now = asyncio.get_running_loop().time()
    waits = []

    async def advance(delay):
        nonlocal now
        waits.append(delay)
        now += delay
        if len(waits) == 2:
            raise asyncio.CancelledError

    try:
        with monkeypatch.context() as clock, pytest.raises(asyncio.CancelledError):
            clock.setattr(asyncio.get_running_loop(), "time", lambda: now)
            clock.setattr(asyncio, "sleep", advance)
            await s.run()
        assert waits == pytest.approx([interval_ms / 1000] * 2)
    finally:
        await s.stop()


def test_procs_ts_marks_the_last_process_refresh():
    class Procs:
        name = "procs"

        def __init__(self) -> None:
            self.n = 0

        def caps(self) -> dict:
            return {}

        def collect(self) -> dict:
            self.n += 1
            return {"procs": [] if self.n % 3 == 1 else None}  # refreshed on ticks 1, 4, ...

    s = Sampler("n1", [FakeMem(), FakeCpu(), Procs()], interval_ms=250)
    first, second, third, fourth = s.tick(), s.tick(), s.tick(), s.tick()
    assert first.procs == [] and first.procs_ts == first.ts
    assert second.procs is None and third.procs_ts == first.ts  # carried between refreshes
    assert fourth.procs_ts == fourth.ts


def _fill(s: Sampler, t0: float, n: int) -> None:
    for i in range(n):
        smp = s.tick()
        smp.ts = t0 + i
        s._record(smp)
    s._db.submit(lambda: None).result()


async def test_history_resolution_is_the_returned_bucket_width(tmp_path):
    """resolution_s is how wide each returned point is (clients draw cells that wide), not the table's."""
    s = make(tmp_path, ring_seconds=10)
    now = float(int(time.time()))
    _fill(s, now - 3600, 3600)  # an hour of 1 Hz samples -> 360 closed 10 s rollups, ring holds the last 10 s
    h = await s.history(["gpu0.util"], now - 3600, now, points=60)
    assert h.resolution_s == 60 and len(h.ts) <= 61
    steps = sorted(b - a for a, b in zip(h.ts, h.ts[1:], strict=False))
    assert steps[len(steps) // 2] == pytest.approx(60, abs=1)


async def test_history_after_agent_restart_keeps_older_sqlite_rows(tmp_path):
    """A ring holding 88 s must not hide the 10 s rollups that cover the rest of a 5-minute range."""
    s = make(tmp_path, ring_seconds=900)
    now = float(int(time.time()))
    _fill(s, now - 400, 300)  # previous run: -400 .. -101
    s.ring.clear()  # agent restart: the ring starts empty, SQLite keeps the rollups
    _fill(s, now - 88, 88)
    h = await s.history(["gpu0.util"], now - 300, now, points=600)
    assert h.resolution_s == 10
    assert min(h.ts) < now - 88 - 5  # rollups from before the restart are in the response
    assert max(h.ts) > now - 10  # and the newest seconds come from the ring


async def test_a_ring_that_falls_behind_keeps_its_last_samples(tmp_path):
    s = make(tmp_path, ring_seconds=10)
    gap, ticks, held = 2.0, 30, 10
    now = float(int(time.time()))
    stamps = [now - gap * (ticks - 1 - i) for i in range(ticks)]
    for ts in stamps:
        smp = s.tick()
        smp.ts = ts
        s._record(smp)
    h = await s.history(["gpu0.util"], now - gap * held, now, points=600)
    assert h.resolution_s == 1.0 and h.ts == stamps[-held:]
    assert h.series["gpu0.util"] == [float(n) for n in range(ticks - held + 1, ticks + 1)]


async def test_young_agent_serves_recent_ranges_from_the_ring(tmp_path):
    s = make(tmp_path, ring_seconds=900)
    now = float(int(time.time()))
    _fill(s, now - 60, 60)
    h = await s.history(["gpu0.util"], now - 300, now, points=600)
    assert h.resolution_s == 1.0 and len(h.ts) == 60


class StepGpu:
    name = "gpu"
    util = 0.0

    def caps(self) -> dict:
        return {}

    def collect(self) -> dict:
        return {
            "gpu": [GpuSample(index=0, util=self.util, temp_c=60.0, throttle_mask=0)],
            "net": [NetSample(name="x", up=True, rx_bps=0, tx_bps=0, errors=1)],
        }


async def test_history_weights_rollups_and_ring_samples_by_the_time_they_cover(tmp_path):
    gpu, ring_s, width = StepGpu(), 600, 180
    s = make(tmp_path, collectors=[gpu, FakeMem(), FakeCpu()], ring_seconds=ring_s)
    edge = int(time.time()) // width * width - 5 * width
    _fill(s, edge - 600, 720)
    gpu.util = 100.0
    _fill(s, edge + 120, ring_s)
    now = time.time()
    h = await s.history(["gpu0.util", "net.x.errors"], now - 86400, now, points=600)
    assert h.resolution_s == width
    i = next(i for i, t in enumerate(h.ts) if edge <= t < edge + width)
    assert h.series["gpu0.util"][i] == pytest.approx(100 / 3, abs=0.01), "2 min idle and 1 min busy"
    assert (h.min["gpu0.util"][i], h.max["gpu0.util"][i]) == (0.0, 100.0)
    assert h.series["net.x.errors"][i] == 180, "one error a second, summed, not weighted"
    assert h.ts[i] == pytest.approx(edge + width / 2, abs=1)


@pytest.mark.parametrize("downtime_s", [60, 150])
async def test_history_weights_the_minute_a_graceful_stop_wrote_by_its_samples(tmp_path, downtime_s):
    gpu, width, idle_into_minute = StepGpu(), 180, 2
    edge = int(time.time()) // width * width - 5 * width
    s = make(tmp_path, collectors=[gpu, FakeMem(), FakeCpu()], ring_seconds=600)
    _fill(s, edge - 600, 600 + idle_into_minute)
    await s.stop()
    gpu.util = 100.0
    s = make(tmp_path, collectors=[gpu, FakeMem(), FakeCpu()], ring_seconds=600)
    _fill(s, edge + idle_into_minute + downtime_s, 600)
    now = time.time()
    h = await s.history(["gpu0.util"], now - 86400, now, points=600)
    assert h.resolution_s == width
    i = next(i for i, t in enumerate(h.ts) if edge <= t < edge + width)
    busy = width - idle_into_minute - downtime_s
    assert h.series["gpu0.util"][i] == pytest.approx(100 * busy / (busy + idle_into_minute), abs=0.01)
    assert (h.min["gpu0.util"][i], h.max["gpu0.util"][i]) == (0.0, 100.0)


async def test_history_from_one_table_weights_a_partial_minute_by_its_samples(tmp_path):
    gpu, width, idle_s, busy_s = StepGpu(), 720, 11 * 60, 2
    edge = int(time.time()) // width * width - 2 * width
    s = make(tmp_path, collectors=[gpu, FakeMem(), FakeCpu()], ring_seconds=600)
    _fill(s, edge, idle_s)
    gpu.util = 100.0
    _fill(s, edge + idle_s, busy_s)
    await s.stop()
    s = make(tmp_path, collectors=[gpu, FakeMem(), FakeCpu()], ring_seconds=600)
    now = time.time()
    h = await s.history(["gpu0.util"], now - 7200, now, points=10)
    assert h.resolution_s == width, "all 12 minute rows in one point"
    i = next(i for i, t in enumerate(h.ts) if edge <= t < edge + width)
    assert h.series["gpu0.util"][i] == pytest.approx(100 * busy_s / (idle_s + busy_s), abs=0.01)


def test_ring_rows_hold_only_the_requested_keys(tmp_path):
    """A 2-key chart over a full 250 ms ring must not materialise all ~150 keys of 3600 samples."""
    from sparkline.agent.sampler import _ring_rows

    s = make(tmp_path)
    for _ in range(3):
        s.collect_once()
    ring, now = s.ring.rows(), time.time() + 1
    assert [set(d) for _, d in _ring_rows(ring, 0, now, ["gpu0.util", "nope"])] == [{"gpu0.util"}] * 3
    assert {"gpu0.util", "mem.used", "cpu.util"} <= set(_ring_rows(ring, 0, now)[0][1])


def test_stream_survives_binary_frame_and_token_failures_are_bounded(tmp_path, monkeypatch):
    from sparkline.agent import app as app_mod

    s = make(tmp_path, interval_ms=250)
    app = create_app(s, info, TOKEN)
    with TestClient(app) as c, c.websocket_connect("/api/v1/stream", headers=AUTH) as ws:
        assert json.loads(ws.receive_text())["type"] == "hello"
        # Binary frames must be ignored cleanly by drain() without raising KeyError.
        ws.send_bytes(b"\x00\x01\x02")
        msg = json.loads(ws.receive_text())
        assert msg["type"] == "sample"

    # update_request_file handles PermissionError cleanly instead of raising.
    from pathlib import Path

    target = tmp_path / "update-req"
    real_stat = Path.stat

    def deny_stat(self, *args, **kwargs):
        if self == target:
            raise PermissionError("denied")
        return real_stat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", deny_stat)
    assert app_mod.update_request_file(str(target)) is None
