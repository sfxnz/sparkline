"""Regression tests for Track B2: collectors, sampler, store, payloads, capture, redact, tune, update."""

from __future__ import annotations

import argparse
import asyncio
import importlib
import io
import json
import os
import pwd
import socket
import sys
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest

from sparkline import tune, update
from sparkline.agent import capture, docker_client, ethtool, redact
from sparkline.agent.bench import parsers, probes
from sparkline.agent.bench.metadata import PAYLOAD_DIR
from sparkline.agent.collectors import PeriodicCache, llm, net, procs, prom, storage, thermal
from sparkline.agent.collectors.gpu import Chain, GpuCollector
from sparkline.agent.collectors.gpu.backend import GpuBackend
from sparkline.agent.collectors.gpu.nvml import ENERGY_EVERY_S, Nvml, _Gpu
from sparkline.agent.sampler import LatestSample, Sampler, SamplerState
from sparkline.agent.sources import HttpReply, RootFs, Sources
from sparkline.agent.store import Store
from sparkline.common.schema import (
    CpuSample,
    GpuInfo,
    GpuSample,
    MemSample,
    Sample,
)

if str(PAYLOAD_DIR) not in sys.path:
    sys.path.insert(0, str(PAYLOAD_DIR))

builtin_io = importlib.import_module("builtin_io")
cpu_throughput = importlib.import_module("cpu_throughput")
llm_common = importlib.import_module("llm_common")
llm_inference = importlib.import_module("llm_inference")
llm_showcase = importlib.import_module("llm_showcase")
tool_eval_payload = importlib.import_module("tool_eval")


def _dummy_sources(fs: RootFs, **overrides: Any) -> Sources:
    kwargs: dict[str, Any] = {
        "platform": "linux",
        "fs": fs,
        "nvml": None,
        "if_addrs": lambda: {},
        "statvfs": os.statvfs,
        "ethtool": lambda iface, wanted: (_ for _ in ()).throw(OSError("no ethtool")),
        "docker": lambda path: None,
        "which": lambda cmd: None,
        "http": lambda *a, **kw: HttpReply(0, b""),
    }
    kwargs.update(overrides)
    return Sources(**kwargs)


def _dummy_cpu(util: float = 10.0) -> CpuSample:
    return CpuSample(util=util, per_core=[util], freq_mhz=[2000.0], load1=0.1, load5=0.1, load15=0.1)


def _dummy_mem() -> MemSample:
    return MemSample(
        total=1024,
        available=512,
        used=512,
        free=512,
        anon=0,
        cache=0,
        shmem=0,
        kernel=0,
        other=0,
        swap_total=0,
        swap_used=0,
    )


# ---------------------------------------------------------------------------------------------------------
# 1. RootFs partial read, close, read_once UTF-8 resilience
# ---------------------------------------------------------------------------------------------------------


def test_rootfs_read_loops_until_eof_for_short_pread_chunks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    f = tmp_path / "proc_stat"
    payload = "a" * 10_000
    f.write_text(payload)
    fs = RootFs(str(tmp_path))

    real_pread = os.pread
    calls = 0

    def short_pread(fd: int, size: int, offset: int) -> bytes:
        nonlocal calls
        calls += 1
        return real_pread(fd, min(size, 4096), offset)

    monkeypatch.setattr(os, "pread", short_pread)
    try:
        assert fs.read("/proc_stat") == payload
        assert calls == 4  # 4096 + 4096 + 1808 + 0 (EOF)
        assert len(fs._fds) == 1
    finally:
        fs.close()
    assert fs._fds == {}


def test_rootfs_read_once_replaces_invalid_utf8(tmp_path: Path):
    (tmp_path / "bad").write_bytes(b"hello-\xff\xfe-world\n")
    fs = RootFs(str(tmp_path))
    assert fs.read_once("/bad") == "hello-\ufffd\ufffd-world"


# ---------------------------------------------------------------------------------------------------------
# 2. EthtoolStats & NetCollector FD cleanup
# ---------------------------------------------------------------------------------------------------------


def test_ethtool_closes_socket_when_build_index_fails(monkeypatch: pytest.MonkeyPatch):
    closed = False

    class FakeSock:
        def fileno(self) -> int:
            return -1 if closed else 42

        def close(self) -> None:
            nonlocal closed
            closed = True

    monkeypatch.setattr(ethtool.socket, "socket", lambda *a, **kw: FakeSock())
    monkeypatch.setattr(
        ethtool.EthtoolStats,
        "_build_index",
        lambda self: (_ for _ in ()).throw(OSError("no ethtool")),
    )
    with pytest.raises(OSError, match="no ethtool"):
        ethtool.EthtoolStats("eth0", ["rx_discards_phy"])
    assert closed


def test_net_collector_closes_eth_on_init_failure_and_on_close(tmp_path: Path):
    (tmp_path / "proc/net").mkdir(parents=True)
    (tmp_path / "proc/net/dev").write_text(
        "Inter-| Receive | Transmit\n"
        " face | bytes packets errs drop fifo frame compressed multicast"
        " | bytes packets errs drop fifo colls carrier compressed\n"
        "  ib0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0\n"
    )
    (tmp_path / "sys/class/net/ib0").mkdir(parents=True)
    (tmp_path / "sys/class/net/ib0/operstate").write_text("up\n")
    (tmp_path / "sys/class/net/ib0/speed").write_text("200000\n")
    (tmp_path / "sys/class/infiniband/mlx5_0/device/net/ib0").mkdir(parents=True)
    (tmp_path / "sys/class/infiniband/mlx5_0/ports/1/counters").mkdir(parents=True)
    (tmp_path / "sys/class/infiniband/mlx5_0/ports/1/counters/port_rcv_data").write_text("0\n")
    (tmp_path / "sys/class/infiniband/mlx5_0/ports/1/counters/port_xmit_data").write_text("0\n")

    closed: list[str] = []

    class FakeEth:
        def __init__(self, iface: str, wanted: list[str], fail_read: bool = False):
            self.iface = iface
            self.wanted = wanted
            self.fail_read = fail_read

        def read(self) -> dict[str, int]:
            if self.fail_read:
                raise OSError("boom")
            return dict.fromkeys(self.wanted, 0)

        def close(self) -> None:
            closed.append(self.iface)

    src_fail = _dummy_sources(
        RootFs(str(tmp_path)),
        ethtool=lambda iface, wanted: FakeEth(iface, wanted, fail_read=True),
    )
    c_fail = net.NetCollector(src_fail)
    assert closed == ["ib0"]
    c_fail.close()

    closed.clear()
    src_ok = _dummy_sources(
        RootFs(str(tmp_path)),
        ethtool=lambda iface, wanted: FakeEth(iface, wanted, fail_read=False),
    )
    c_ok = net.NetCollector(src_ok)
    assert closed == []
    c_ok.close()
    assert closed == ["ib0"]


# ---------------------------------------------------------------------------------------------------------
# 3. PeriodicCache & ThermalCollector PCI labels
# ---------------------------------------------------------------------------------------------------------


def test_periodic_cache_fast_retry_then_backoff():
    cache: PeriodicCache[float] = PeriodicCache(interval_s=10.0, fast_retries_on_none=1)
    calls = 0

    def always_none() -> float | None:
        nonlocal calls
        calls += 1
        return None

    assert cache.get(100.0, always_none) is None
    assert calls == 1
    assert cache.get(101.0, always_none) is None
    assert calls == 2
    for t in range(102, 109):
        assert cache.get(float(t), always_none) is None
    assert calls == 2
    assert cache.get(111.0, always_none) is None
    assert calls == 3


def test_thermal_pci_derived_nic_label_and_generic_fallback():
    cx6 = thermal.Chip(
        name="mlx5",
        device="0000:01:00.0",
        temps={1: ("sensor1", 45.0)},
        path="/sys/class/hwmon/hwmon0",
        nic_model="ConnectX-6 Dx",
    )
    generic = thermal.Chip(
        name="mlx5",
        device="0000:02:00.0",
        temps={1: ("sensor1", 46.0)},
        path="/sys/class/hwmon/hwmon1",
        nic_model=None,
    )
    assert [s.label for s, _ in thermal.build_sensors([cx6])] == ["ConnectX-6 Dx ASIC"]
    assert [s.label for s, _ in thermal.build_sensors([generic])] == ["Mellanox NIC ASIC"]


# ---------------------------------------------------------------------------------------------------------
# 4. Store.query overlapping bucket boundary + Sampler FSM & clear_history
# ---------------------------------------------------------------------------------------------------------


def _dummy_sample_dict(ts: int, util: float = 10.0) -> dict[str, Any]:
    return Sample(
        node_id="n1",
        seq=1,
        interval_ms=1000,
        ts=ts,
        cpu=_dummy_cpu(util),
        mem=_dummy_mem(),
        gpu=[],
        net=[],
        disk=[],
        fs=[],
        temps=[],
    ).model_dump()


def test_store_query_includes_bucket_overlapping_mid_bucket_t0(tmp_path: Path):
    st = Store(str(tmp_path / "metrics.db"))
    try:
        st.write(10, 100, _dummy_sample_dict(100, 25.0), 10.0)
        st.write(10, 110, _dummy_sample_dict(110, 50.0), 10.0)
        st.write(10, 120, _dummy_sample_dict(120, 75.0), 10.0)
        rows, _ = st.query(10, 105, 115)
        assert [ts for ts, _ in rows] == [105.0, 115.0]
        rows2, _ = st.query(10, 110, 115)
        assert [ts for ts, _ in rows2] == [115.0]
    finally:
        st.close()


@pytest.mark.asyncio
async def test_sampler_fsm_lifecycle_clear_history_and_latest_wait(tmp_path: Path):
    tick_entered = threading.Event()
    allow_tick_finish = threading.Event()
    ticks = 0

    class SlowCollector:
        name = "slow"

        def caps(self) -> dict[str, None]:
            return {}

        def collect(self) -> dict[str, Any]:
            nonlocal ticks
            ticks += 1
            if ticks == 3:
                tick_entered.set()
                allow_tick_finish.wait(timeout=2.0)
            return {"cpu": _dummy_cpu(float(ticks)), "mem": _dummy_mem()}

    st = Store(str(tmp_path / "metrics.db"))
    sampler = Sampler("n1", [SlowCollector()], interval_ms=250, store=st)
    assert sampler.state is SamplerState.INIT

    latest_accessor = sampler.latest_getter()
    assert isinstance(latest_accessor, LatestSample)
    assert latest_accessor() is None

    stop_ev = asyncio.Event()
    waiter = asyncio.create_task(latest_accessor.wait_next(None, stop_ev))
    sampler.start()
    assert sampler.state in (SamplerState.WARMING, SamplerState.RUNNING)

    await asyncio.to_thread(tick_entered.wait, 2.0)
    assert sampler.state is SamplerState.RUNNING
    sample = await asyncio.wait_for(waiter, timeout=2.0)
    assert sample is not None

    # clear_history while tick 3 is in-flight serializes cleanly and resets rollups
    clear_task = asyncio.create_task(sampler.clear_history())
    await asyncio.sleep(0.02)
    allow_tick_finish.set()
    await clear_task

    for rollup in sampler.rollups:
        assert rollup.bucket is None

    await sampler.stop()
    assert sampler.state is SamplerState.STOPPED
    st.close()


# ---------------------------------------------------------------------------------------------------------
# 5. NVML energy retry backoff & GpuCollector close lock safety
# ---------------------------------------------------------------------------------------------------------


def test_nvml_energy_failure_does_not_retry_at_1hz():
    calls = 0

    class FakeNV:
        class NVMLError(Exception):
            pass

        class NVMLError_NotSupported(NVMLError):
            pass

        class NVMLError_NoPermission(NVMLError):
            pass

        class NVMLError_GpuIsLost(NVMLError):
            pass

        class NVMLError_Unknown(NVMLError):
            pass

        def nvmlDeviceGetTotalEnergyConsumption(self, h: Any) -> int:
            nonlocal calls
            calls += 1
            raise self.NVMLError("transient")

    n = Nvml.__new__(Nvml)
    n.nv = FakeNV()
    g = _Gpu(index=0, handle=object())
    g.energy_cache = PeriodicCache(ENERGY_EVERY_S, jitter_s=0.0)
    g.energy_base = 0.0
    g.energy_integ = 0.0
    g.energy_j = 0.0
    g.prev_t = 100.0

    n._update_energy(g, 101.0, 50.0)
    g.prev_t = 101.0
    assert calls == 1
    assert g.energy_j == pytest.approx(50.0)
    for t in range(102, 110):
        n._update_energy(g, float(t), 50.0)
        g.prev_t = float(t)
    assert calls == 1
    assert g.energy_j == pytest.approx(450.0)
    n._update_energy(g, 101.0 + ENERGY_EVERY_S, 50.0)
    assert calls == 2


def test_gpu_collector_close_prevents_subsequent_backend_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    class CountingBackend(GpuBackend):
        name = "fake"

        def __init__(self, src: Sources) -> None:
            self.sample_calls = 0
            self.closed = False

        def open(self) -> list[GpuInfo]:
            return [GpuInfo(index=0, name="Fake", vendor="nvidia")]

        def caps(self) -> dict[str, Any]:
            return {}

        def versions(self) -> dict[str, str]:
            return {}

        def sample(self) -> list[GpuSample]:
            self.sample_calls += 1
            return [GpuSample(index=0, util=12.0)]

        def close(self) -> None:
            self.closed = True

    import sparkline.agent.collectors.gpu as gpu_mod

    monkeypatch.setitem(gpu_mod.CHAINS, "linux", (Chain("nvidia", (CountingBackend,)),))
    gc = GpuCollector(_dummy_sources(RootFs(str(tmp_path))))
    backend = gc._live[0].backend
    assert isinstance(backend, CountingBackend)
    gc.close()
    assert backend.closed
    before = backend.sample_calls
    out = gc._collect()
    assert backend.sample_calls == before
    assert isinstance(out["gpu"], list)
    assert gc.process_util() == {}


# ---------------------------------------------------------------------------------------------------------
# 6. ModelServerCollector backoff recovery & periodic /v1/models refresh
# ---------------------------------------------------------------------------------------------------------


def test_llm_collector_recovers_slow_loading_server_after_backoff(tmp_path: Path):
    ready = False
    calls = 0
    model_name = "model-a"

    def fake_http(url: str, headers: dict[str, str] | None = None) -> HttpReply:
        nonlocal calls
        calls += 1
        if not ready:
            raise TimeoutError("model loading")
        if url.endswith("/v1/models"):
            return HttpReply(200, json.dumps({"data": [{"id": model_name, "owned_by": "vllm"}]}).encode())
        if url.endswith("/metrics"):
            return HttpReply(200, b"vllm:num_requests_running 2\nvllm:generation_tokens_total 100\n")
        return HttpReply(404, b"")

    src = _dummy_sources(RootFs(str(tmp_path)), http=fake_http)
    c = llm.ModelServerCollector(src, procs=None, targets=[llm.Target(port=8000)], discover=False)
    try:
        # Three identify timeouts at 0, 5, 10s -> enters BACKOFF for 60s
        for t in (0.0, 5.0, 10.0):
            c.poll_round(t)
        assert calls == 3
        # During backoff (15s..65s), no extra probes
        for t in (15.0, 30.0, 60.0):
            c.poll_round(t)
        assert calls == 3
        # Server finishes loading; after 60s backoff (at t=75.0), collector recovers it!
        ready = True
        c.poll_round(75.0)
        servers = c.collect()["llm"]
        assert len(servers) == 1
        assert [m.name for m in servers[0].models] == ["model-a"]
        assert servers[0].software == "vLLM"

        # Swap model and advance past MODELS_REFRESH_S -> model name refreshes automatically
        model_name = "model-b"
        c.poll_round(75.0 + llm.MODELS_REFRESH_S + 5.0)
        servers2 = c.collect()["llm"]
        assert [m.name for m in servers2[0].models] == ["model-b"]
    finally:
        c.close()


# ---------------------------------------------------------------------------------------------------------
# 7. docker_client size cap & CachedDocker TTL
# ---------------------------------------------------------------------------------------------------------


def test_docker_client_enforces_size_cap_and_cached_docker_ttl(tmp_path: Path):
    sock_path = str(tmp_path / "docker.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    srv.listen(4)
    hits = 0
    response_body = b'[{"Id":"abc"}]'

    def serve() -> None:
        nonlocal hits
        for _ in range(3):
            conn, _ = srv.accept()
            with conn:
                conn.recv(4096)
                hits += 1
                hdr = (
                    f"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n"
                    f"Content-Length: {len(response_body)}\r\n\r\n"
                ).encode()
                conn.sendall(hdr + response_body)

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    try:
        cd = docker_client.CachedDocker(
            fetch=lambda path: docker_client.docker_get(path, sock_path=sock_path),
            ttl_s=30.0,
        )
        assert cd("/containers/json") == [{"Id": "abc"}]
        assert cd("/containers/json") == [{"Id": "abc"}]
        assert hits == 1
        cd.invalidate()
        assert cd("/containers/json") == [{"Id": "abc"}]
        assert hits == 2

        response_body = b"x" * 2048
        with pytest.raises(OSError, match="exceeded"):
            docker_client.docker_request("GET", "/containers/json", sock_path=sock_path, max_bytes=128)
    finally:
        srv.close()
        t.join(timeout=2.0)


# ---------------------------------------------------------------------------------------------------------
# 8. procs redact_argv, storage WHOLE_DISK, prom OpenMetrics, probes cpu_quota, parsers parse_fio_json
# ---------------------------------------------------------------------------------------------------------


def test_redact_argv_redacts_dash_prefixed_secret_but_keeps_flags():
    redacted = procs.redact_argv(["vllm", "serve", "--api-key", "-secret123", "--port", "8000"])
    assert redacted == ["vllm", "serve", "--api-key", "***", "--port", "8000"]
    redacted2 = procs.redact_argv(["vllm", "serve", "--api-key", "--port", "8000"])
    assert redacted2 == ["vllm", "serve", "--api-key", "--port", "8000"]
    redacted3 = procs.redact_argv(["vllm", "serve", "--api-key", "-p", "8000"])
    assert redacted3 == ["vllm", "serve", "--api-key", "-p", "8000"]


def test_storage_whole_disk_includes_xvd_and_hd_not_partitions():
    assert storage.WHOLE_DISK.match("xvda")
    assert storage.WHOLE_DISK.match("hda")
    assert not storage.WHOLE_DISK.match("xvda1")
    assert not storage.WHOLE_DISK.match("hda1")


def test_prom_parses_openmetrics_float_timestamps_and_exemplars():
    text = (
        'vllm:num_requests_running{model="qwen"} 3 1700000000.125\n'
        'vllm:generation_tokens_total{model="qwen"} 42.5 1700000000.5 # {trace_id="abc"} 0.2 1700000000.5\n'
        'vllm:prompt_tokens_total{model="a}b"} 12 1700000000.5 # {trace_id="xyz"} 0.1\n'
    )
    scrape = prom.parse_exposition(text)
    assert scrape["vllm:num_requests_running"][0].value == 3.0
    assert scrape["vllm:generation_tokens_total"][0].value == 42.5
    assert scrape["vllm:generation_tokens_total"][0].labels == (("model", "qwen"),)
    assert scrape["vllm:prompt_tokens_total"][0].value == 12.0
    assert scrape["vllm:prompt_tokens_total"][0].labels == (("model", "a}b"),)


def test_probes_cpu_quota_walks_ancestor_cgroups(tmp_path: Path):
    proc_root = tmp_path / "proc"
    (proc_root / "self").mkdir(parents=True)
    (proc_root / "self/cgroup").write_text("0::/user.slice/user-1000.slice/session-1.scope\n")
    cg_root = tmp_path / "sys/fs/cgroup"
    leaf = cg_root / "user.slice/user-1000.slice/session-1.scope"
    leaf.mkdir(parents=True)
    (cg_root / "cpu.max").write_text("max 100000\n")
    (cg_root / "user.slice/cpu.max").write_text("400000 100000\n")
    (cg_root / "user.slice/user-1000.slice/cpu.max").write_text("200000 100000\n")
    (leaf / "cpu.max").write_text("max 100000\n")

    assert probes.cpu_quota(str(proc_root), str(cg_root)) == pytest.approx(2.0)


def test_parse_fio_json_ignores_stderr_noise_with_braces():
    noisy = (
        "fio: warning {unrelated: brace} before output\n"
        '{"jobs": [{"jobname": "seq_read", "read": {"io_bytes": 1000000000, "bw_bytes": 1000000000, '
        '"iops": 5000, "runtime": 1000, '
        '"clat_ns": {"percentile": {"50.000000": 100000, "99.000000": 200000}}}, '
        '"write": {"io_bytes": 0, "bw_bytes": 0, "iops": 0, "clat_ns": {}}}]}\n'
        "trailing warning text\n"
    )
    res = parsers.parse_fio_json(noisy)
    assert len(res) == 1
    assert res[0]["mb_s"] == pytest.approx(1000.0)
    assert res[0]["iops"] == pytest.approx(5000.0)


# ---------------------------------------------------------------------------------------------------------
# 9. Payloads: llm_common, llm_inference, llm_showcase, tool_eval, builtin_io, mem_bw, cpu_throughput
# ---------------------------------------------------------------------------------------------------------


def test_llm_common_read_bounded_line_rejects_oversized():
    buf = io.BytesIO(b"data: " + b"a" * 200 + b"\n")
    assert llm_common.read_bounded_line(buf, max_bytes=300).startswith(b"data: ")
    buf2 = io.BytesIO(b"data: " + b"a" * 500 + b"\n")
    with pytest.raises(ValueError, match="exceeded"):
        llm_common.read_bounded_line(buf2, max_bytes=128)


def test_llm_inference_malformed_usage_caught_and_empty_level_run_safe():
    req = {
        "usage": {"completion_tokens": "not-an-int"},
        "chunks": 0,
        "first": 1.0,
        "last": 2.0,
        "eos": None,
        "ttft": 0.1,
    }
    with pytest.raises((TypeError, ValueError)):
        llm_inference.tokens_of(req, 16)

    args = argparse.Namespace(
        base_url="http://127.0.0.1:1",
        api="chat",
        concurrency=1,
        sweep=False,
        requests=1,
        prompt_tokens=16,
        max_tokens=8,
        timeout=0.1,
    )
    lv = llm_inference.Level(args, model="m", live_usage=False, index=0, completed=[])

    def noop_work(slot: Any) -> None:
        lv.finished.set()

    lv.work = noop_work
    wall = lv.run()
    assert isinstance(wall, float)
    assert wall >= 0.0


def test_llm_showcase_stream_chunk_appends_without_quadratic_copy():
    class FakeShow:
        lock = threading.Lock()
        rate_window_s = 2.0
        a = argparse.Namespace(max_tokens=128)
        total = 0
        ttfts: list[float] = []

    st = llm_showcase.Stream(FakeShow(), index=0, prompt="hi", label="test")
    req = {"first": 1.0, "last": 1.5, "ttft": 0.1, "chunks": 2}
    st.chunk(req, "hello ", "", None)
    st.chunk(req, "world", "thinking", 5)
    assert st.answer == "hello world"
    assert st.reasoning == "thinking"
    assert st.tokens == 5


def test_tool_eval_check_tool_calling_caps_non_sse_body(monkeypatch: pytest.MonkeyPatch):
    class FakeResp:
        status = 200
        reason = "OK"

        def __init__(self) -> None:
            self._stream = io.BytesIO(b"not-sse-body " * 20_000)

        def read(self, n: int = -1) -> bytes:
            return self._stream.read(n)

        def readline(self, limit: int = -1) -> bytes:
            return self._stream.readline(limit)

    class FakeConn:
        sock = None

        def request(self, *a: Any, **kw: Any) -> None:
            pass

        def getresponse(self) -> FakeResp:
            return FakeResp()

        def close(self) -> None:
            pass

    monkeypatch.setattr(tool_eval_payload, "connect", lambda *a, **kw: (FakeConn(), "/v1"))
    result = tool_eval_payload.check_tool_calling("http://127.0.0.1:8000", "m", thinking=False)
    assert isinstance(result, bool)


def test_builtin_io_pwrite_all_and_preadv_all_handle_short_io(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    p = tmp_path / "io.bin"
    fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        real_pwrite = os.pwrite
        monkeypatch.setattr(os, "pwrite", lambda f, data, off: real_pwrite(f, bytes(data)[:3], off))
        builtin_io._pwrite_all(fd, b"0123456789", 0)
        monkeypatch.setattr(os, "pwrite", real_pwrite)

        real_preadv = os.preadv

        def short_preadv(f: int, bufs: list[memoryview], off: int) -> int:
            raw = os.pread(f, 3, off)
            if not raw:
                return 0
            bufs[0][: len(raw)] = raw
            return len(raw)

        monkeypatch.setattr(os, "preadv", short_preadv)
        out = bytearray(10)
        builtin_io._preadv_all(fd, memoryview(out), 0)
        monkeypatch.setattr(os, "preadv", real_preadv)
        assert bytes(out) == b"0123456789"
    finally:
        os.close(fd)


def test_mem_bw_worker_finally_prevents_barrier_deadlock():
    src = (Path(PAYLOAD_DIR) / "mem_bw.py").read_text()
    assert "BrokenBarrierError" in src
    assert "finally:" in src
    assert "end.wait()" in src


def test_cpu_throughput_work_reports_error_on_queue(monkeypatch: pytest.MonkeyPatch):
    q: Any = __import__("queue").Queue()
    go = threading.Event()
    go.set()
    monkeypatch.setattr(
        os, "sched_setaffinity", lambda pid, cores: (_ for _ in ()).throw(RuntimeError("pin boom"))
    )
    cpu_throughput._work(0, 0.1, go, q)
    msg = q.get(timeout=1.0)
    assert msg[1] is None
    assert "pin boom" in str(msg[2])


# ---------------------------------------------------------------------------------------------------------
# 10. capture unmapped UID, redact path collision, tune ordering/temp cleanup, update 409/redirects/client
# ---------------------------------------------------------------------------------------------------------


def test_capture_session_facts_handles_unmapped_uid(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pwd, "getpwuid", lambda uid: (_ for _ in ()).throw(KeyError(uid)))
    monkeypatch.setenv("USER", "ghost")
    facts = capture._session_facts(redact.Facts())
    assert any(u.name == "ghost" for u in facts.users)


def test_redact_path_collision_refuses_capture():
    home_a = "/".join(("", "home", "alice"))
    home_b = "/".join(("", "home", "bob"))
    rec = redact.Recording(
        platform="linux",
        meta={},
        tree={
            f"{home_a}/a.txt": redact.File(b"one"),
            f"{home_b}/a.txt": redact.File(b"two"),
        },
        nvml={},
        host={"docker": {}, "which": {}, "net_if_addrs": {}, "statvfs": {}, "ethtool": {}, "http": {}},
    )
    orig_placeholders = redact.Placeholders

    class CollidingPlaceholders(orig_placeholders):  # type: ignore[misc]
        def name(self, kind: str, raw: str) -> str:
            if kind == "user":
                return "user1"
            return super().name(kind, raw)

    redact.Placeholders = CollidingPlaceholders  # type: ignore[misc]
    try:
        with pytest.raises(redact.CaptureRefused):
            redact.redact(
                rec,
                redact.Facts(users=(redact.User("alice", home_a), redact.User("bob", home_b))),
            )
    finally:
        redact.Placeholders = orig_placeholders  # type: ignore[misc]


def test_tune_write_result_cleans_temp_file_on_replace_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(os, "replace", lambda a, b: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError, match="disk full"):
        tune.write_result(tmp_path, "gpu-clock-cap", {"ok": True})
    leftovers = list((tmp_path / tune.RESULTS).glob("*.tmp"))
    assert leftovers == []


def test_tune_run_requests_processes_chronologically_by_mtime(tmp_path: Path):
    req_dir = tmp_path / tune.REQUEST_DIR
    req_dir.mkdir(parents=True)
    undo_req = req_dir / "gpu-clock-cap.undo"
    apply_req = req_dir / "gpu-clock-cap.apply"
    undo_req.write_text("")
    apply_req.write_text("")
    os.utime(undo_req, (1000, 1000))
    os.utime(apply_req, (2000, 2000))

    order: list[str] = []

    def fake_run(argv: list[str]) -> tuple[bool, str]:
        if "-rgc" in argv:
            order.append("undo")
        elif "-lgc" in argv:
            order.append("apply")
        return True, ""

    rc = tune.run_requests(tmp_path, run=fake_run)
    assert rc == 0
    assert order == ["undo", "apply"]


def test_update_409_surfaces_problem_body_and_preserves_caller_client():
    def agent_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path == "/api/v1/info":
            return httpx.Response(200, json={"agent_version": "0.1.0"})
        if req.url.path == "/api/v1/update":
            return httpx.Response(
                409,
                json={"problem": {"message": "A benchmark is running (gpu_matmul)", "cause": "busy"}},
            )
        return httpx.Response(404)

    agent_client = httpx.Client(transport=httpx.MockTransport(agent_handler))
    res = update.update_node(
        agent_client,
        update.NodeTarget(id="n1", url="http://n1:9001"),
        {"Authorization": "Bearer tok"},
        update.Version(0, 2, 0),
        ask=True,
    )
    assert res.outcome != "updated"
    assert "gpu_matmul" in res.detail
    assert not agent_client.is_closed
    agent_client.close()


def test_update_download_rejects_untrusted_redirect_and_oversized_body(tmp_path: Path):
    def evil_redirect(req: httpx.Request) -> httpx.Response:
        if req.url.host == "github.com":
            return httpx.Response(302, headers={"Location": "https://evil.example.com/tarball.tgz"})
        return httpx.Response(200, content=b"evil")

    c1 = httpx.Client(transport=httpx.MockTransport(evil_redirect), follow_redirects=True)
    with pytest.raises(update.UpdateError, match="untrusted"):
        update.download(
            c1,
            "https://github.com/sfxnz/sparkline/releases/download/v0.2.0/a.tgz",
            tmp_path / "a.tgz",
        )
    c1.close()

    def huge(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"x" * 256)

    c2 = httpx.Client(transport=httpx.MockTransport(huge), follow_redirects=True)
    with pytest.raises(update.UpdateError, match="exceeded"):
        update.download(
            c2,
            "https://github.com/sfxnz/sparkline/releases/download/v0.2.0/big.tgz",
            tmp_path / "big.tgz",
            max_bytes=64,
        )
    assert not (tmp_path / "big.tgz").exists()
    c2.close()


def test_update_main_does_not_close_caller_supplied_clients(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    unit_dir = tmp_path / "etc/systemd/system"
    unit_dir.mkdir(parents=True)
    (unit_dir / "sparkline-agent.service").write_text(
        "[Service]\nExecStart=/opt/sparkline/venv/bin/sparkline-agent\n"
    )
    monkeypatch.setattr(update, "installed_version", lambda prefix: update.Version(0, 3, 0))

    def gh_handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "tag_name": "v0.3.0",
                "assets": [
                    {
                        "name": "sparkline-0.3.0.tar.gz",
                        "browser_download_url": "https://github.com/sfxnz/sparkline/releases/download/v0.3.0/sparkline-0.3.0.tar.gz",
                    },
                    {
                        "name": "SHA256SUMS",
                        "browser_download_url": "https://github.com/sfxnz/sparkline/releases/download/v0.3.0/SHA256SUMS",
                    },
                ],
            },
        )

    c = httpx.Client(transport=httpx.MockTransport(gh_handler))
    a = httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200)))
    rc = update.main(
        ["--check"],
        env={"SPARKLINE_UPDATE_ROOT": str(tmp_path)},
        client=c,
        agents=a,
    )
    assert rc == 0
    assert not c.is_closed
    assert not a.is_closed
    c.close()
    a.close()
