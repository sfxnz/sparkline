#!/usr/bin/env python3
"""Reproducible end-to-end benchmark comparing main vs perf/arch-100x over real TCP sockets.

Benchmarks:
  A. Real TCP WebSocket fan-out (C=50 real websockets TCP clients, N=100 nodes x 10 ticks = 1,000
     node-samples -> 50,000 client sample deliveries):
       1. main Python Hub running on a real uvicorn TCP server (JSON frames)
       2. perf/arch-100x sparkline-core console running on a real axum TCP server
          (WS /api/v1/ingest SPK1 0x02 -> coalesced SPK1 binary broadcast to WS /api/v1/stream)
     Verifies received deliveries, loss rate (%), wall-clock throughput (deliveries/sec),
     end-to-end p50/p99 latency (ms), and live server VmRSS (MiB) from /proc/<pid>/status.

  B. Real 30d history query over loopback HTTP GET /api/v1/history?keys=...&from=...&to=now&points=600
     using real create_app / Sampler with a populated 900s live ring + 30d r60 SQLite DB ending at now
     (43,200 r60 rows + 900 1Hz ring rows x 111 keys, points=600) for 5, 20, and 40 keys:
       1. main Python agent HTTP server on legacy JSON SQLite
       2. perf/arch-100x agent HTTP server on native columnar SQLite + native tail merge

  C. Streaming Prometheus /metrics parse via shipped llm._series(HttpReply(200, prom_bytes))
     on identical 2,500-line vLLM exposition text:
       1. main Python llm._series
       2. perf/arch-100x llm._series (native Rust prom_extract)
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.client
import json
import os
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
from array import array
from pathlib import Path
from typing import Any

DEFAULT_ARCH_REPO = Path(__file__).resolve().parents[1]
DEFAULT_MAIN_REPO = DEFAULT_ARCH_REPO

ROWS_30D_R60 = 43_200
KEYS_COUNT = 111
CHUNK_ROWS = 60
RES_60 = 60
HISTORY_POINTS = 600


def bench_metric_names() -> list[str]:
    names: list[str] = []
    for g in range(4):
        for field in (
            "util",
            "sm_mhz",
            "temp_c",
            "power_w",
            "energy_j",
            "throttle_mask",
            "vram_used",
            "shared_used",
        ):
            names.append(f"gpu{g}.{field}")
    for field in (
        "used",
        "available",
        "anon",
        "cache",
        "shmem",
        "kernel",
        "other",
        "swap_used",
        "used_pct",
    ):
        names.append(f"mem.{field}")
    names.extend(["cpu.util", "cpu.load1", "cpu.load5", "cpu.load15"])
    for core in range(20):
        names.append(f"cpu.core{core}.util")
    for idx in range(4):
        for field in ("rx_bps", "tx_bps", "errors", "drops"):
            names.append(f"net.eth{idx}.{field}")
    for idx in range(2):
        for field in ("read_bps", "write_bps", "read_iops", "write_iops", "busy_pct"):
            names.append(f"disk.nvme{idx}n1.{field}")
    while len(names) < KEYS_COUNT:
        names.append(f"llm.8000.metric_{len(names)}")
    return names[:KEYS_COUNT]


def build_realistic_vllm_metrics(target_lines: int = 2_500) -> str:
    lines: list[str] = [
        "# HELP vllm:num_requests_running Number of requests currently running on GPU.",
        "# TYPE vllm:num_requests_running gauge",
        'vllm:num_requests_running{engine="0",model_name="Qwen/Qwen3-235B-FP8"} 12',
        "# HELP vllm:num_requests_waiting Number of requests waiting to be processed.",
        "# TYPE vllm:num_requests_waiting gauge",
        'vllm:num_requests_waiting{engine="0",model_name="Qwen/Qwen3-235B-FP8"} 3',
        "# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.",
        "# TYPE vllm:kv_cache_usage_perc gauge",
        'vllm:kv_cache_usage_perc{engine="0",model_name="Qwen/Qwen3-235B-FP8"} 0.642',
        "# TYPE vllm:prompt_tokens_total counter",
        'vllm:prompt_tokens_total{engine="0",model_name="Qwen/Qwen3-235B-FP8"} 48291042',
        "# TYPE vllm:generation_tokens_total counter",
        'vllm:generation_tokens_total{engine="0",model_name="Qwen/Qwen3-235B-FP8"} 9182736',
    ]
    buckets = [
        "0.005",
        "0.01",
        "0.025",
        "0.05",
        "0.1",
        "0.25",
        "0.5",
        "1.0",
        "2.5",
        "5.0",
        "10.0",
        "+Inf",
    ]
    for idx, le in enumerate(buckets):
        lines.append(
            f'vllm:time_to_first_token_seconds_bucket{{engine="0",le="{le}",'
            f'model_name="Qwen/Qwen3-235B-FP8"}} {(idx + 1) * 420}'
        )
        lines.append(
            f'vllm:time_per_output_token_seconds_bucket{{engine="0",le="{le}",'
            f'model_name="Qwen/Qwen3-235B-FP8"}} {(idx + 1) * 1850}'
        )

    i = 0
    while len(lines) < target_lines:
        mod = i % 5
        if mod == 0:
            le_v = 0.01 * ((i % 50) + 1)
            lines.append(
                f'http_request_duration_seconds_bucket{{handler="/v1/chat/completions",'
                f'le="{le_v:.3f}",method="POST",status="200"}} {i * 13 + 7}'
            )
        elif mod == 1:
            lines.append(
                f'python_gc_objects_collected_total{{generation="{i % 3}",worker="{i % 16}"}} {i * 1024}'
            )
        elif mod == 2:
            lines.append(
                f'process_open_fds{{instance="worker-{i % 32}",pool="async"}} {64 + (i % 128)}'
            )
        elif mod == 3:
            lines.append(
                f'starlette_requests_in_progress{{app_name="vllm",path="/v1/completions",'
                f'slot="{i % 64}"}} {i % 8}'
            )
        else:
            lines.append(
                f"# HELP synthetic_exporter_metric_{i} Autogenerated exporter metric for benchmark."
            )
        i += 1
    return "\n".join(lines) + "\n"


def percentile(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = round((len(sorted_vals) - 1) * q)
    idx = max(0, min(idx, len(sorted_vals) - 1))
    return sorted_vals[idx]


def read_vm_rss_mib(pid: int) -> float:
    try:
        with open(f"/proc/{pid}/status", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1]) / 1024.0
    except OSError:
        pass
    return 0.0


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_http_ok(url: str, timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:
            last_err = exc
        time.sleep(0.05)
    raise RuntimeError(f"Server at {url} did not become ready within {timeout_s}s: {last_err}")


def repo_python(repo: Path) -> str:
    venv_py = repo / "server" / ".venv" / "bin" / "python"
    if venv_py.is_file():
        return str(venv_py)
    return sys.executable


def find_core_binary(arch_repo: Path, explicit: Path | None) -> Path:
    if explicit is not None:
        if not explicit.is_file():
            raise FileNotFoundError(f"sparkline-core binary not found at {explicit}")
        return explicit
    for profile in ("release", "debug"):
        cand = arch_repo / "native" / "sparkline-core" / "target" / profile / "sparkline-core"
        if cand.is_file():
            return cand
    raise FileNotFoundError(
        f"sparkline-core binary not found under {arch_repo / 'native/sparkline-core/target'}. "
        "Build it with: cargo build --release --manifest-path native/sparkline-core/Cargo.toml"
    )


# ---------------------------------------------------------------------------
# Minimal SPK1 codec (self-contained so parent driver needs no repo imports)
# ---------------------------------------------------------------------------
_SPK1_MAGIC = b"SPK1"
_SPK1_FRAME_REGISTRY = 0x01
_SPK1_FRAME_BATCH = 0x02
_SPK1_HDR = struct.Struct("<4sBB")
_SPK1_U16 = struct.Struct("<H")
_SPK1_U32 = struct.Struct("<I")
_SPK1_REG_ENTRY = struct.Struct("<HH")
_SPK1_NODE_META = struct.Struct("<dIHH")
_SPK1_METRIC = struct.Struct("<Hd")


def spk1_encode_registry(names: list[str]) -> bytes:
    encoded = [(i, name.encode("utf-8")) for i, name in enumerate(names)]
    total = 8 + sum(4 + len(nb) for _, nb in encoded)
    buf = bytearray(total)
    _SPK1_HDR.pack_into(buf, 0, _SPK1_MAGIC, _SPK1_FRAME_REGISTRY, 0)
    _SPK1_U16.pack_into(buf, 6, len(encoded))
    off = 8
    for mid, nb in encoded:
        _SPK1_REG_ENTRY.pack_into(buf, off, mid, len(nb))
        off += 4
        buf[off : off + len(nb)] = nb
        off += len(nb)
    return bytes(buf)


def spk1_encode_batch(
    samples: list[tuple[str, float, int, int, list[tuple[int, float]]]],
) -> bytes:
    encoded_nids = [s[0].encode("utf-8") for s in samples]
    total = 8
    for nid_b, s in zip(encoded_nids, samples, strict=True):
        total += 2 + len(nid_b) + 16 + 10 * len(s[4]) + 4
    buf = bytearray(total)
    _SPK1_HDR.pack_into(buf, 0, _SPK1_MAGIC, _SPK1_FRAME_BATCH, 0)
    _SPK1_U16.pack_into(buf, 6, len(samples))
    off = 8
    for nid_b, (_nid, ts, seq, interval_ms, metrics) in zip(encoded_nids, samples, strict=True):
        nlen = len(nid_b)
        _SPK1_U16.pack_into(buf, off, nlen)
        off += 2
        buf[off : off + nlen] = nid_b
        off += nlen
        _SPK1_NODE_META.pack_into(buf, off, ts, seq, interval_ms, len(metrics))
        off += 16
        for mid, val in metrics:
            _SPK1_METRIC.pack_into(buf, off, mid, val)
            off += 10
        _SPK1_U32.pack_into(buf, off, 0)
        off += 4
    return bytes(buf)


def spk1_decode_batch_meta(buf: bytes) -> list[tuple[float, int]]:
    """Decode (ts, seq) for every sample in an SPK1 0x02 frame."""
    mv = memoryview(buf)
    if len(mv) < 8 or bytes(mv[0:4]) != _SPK1_MAGIC or mv[4] != _SPK1_FRAME_BATCH:
        return []
    (node_count,) = _SPK1_U16.unpack_from(mv, 6)
    off = 8
    out: list[tuple[float, int]] = []
    for _ in range(node_count):
        (nid_len,) = _SPK1_U16.unpack_from(mv, off)
        off += 2 + nid_len
        ts, seq, _interval_ms, metric_count = _SPK1_NODE_META.unpack_from(mv, off)
        off += 16 + metric_count * 10
        (meta_len,) = _SPK1_U32.unpack_from(mv, off)
        off += 4 + meta_len
        out.append((ts, seq))
    return out


# ---------------------------------------------------------------------------
# Worker: main Python Hub on real uvicorn TCP server (Benchmark A)
# ---------------------------------------------------------------------------
def worker_main_ws_server(port: int) -> None:
    import anyio
    import uvicorn
    from fastapi import FastAPI, WebSocket
    from sparkline.console.hub import Hub

    app = FastAPI()
    hub = Hub()
    ingested = 0

    @app.get("/api/v1/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "clients": len(hub.clients),
            "ingested_samples": ingested,
            "rss_mib": read_vm_rss_mib(os.getpid()),
        }

    globals()["WebSocket"] = WebSocket

    @app.websocket("/api/v1/stream")
    async def stream(ws: WebSocket) -> None:
        await ws.accept()
        client = hub.add(ws)
        try:
            async def drain() -> None:
                while True:
                    await ws.receive_text()

            async with anyio.create_task_group() as tg:
                async def until_done(fn: Any) -> None:
                    try:
                        await fn()
                    except Exception:
                        pass
                    tg.cancel_scope.cancel()

                tg.start_soon(until_done, client.pump)
                tg.start_soon(until_done, drain)
        finally:
            hub.remove(client)
            if client.close_code is not None:
                with contextlib.suppress(Exception):
                    await ws.close(code=client.close_code)

    @app.websocket("/api/v1/ingest")
    async def ingest(ws: WebSocket) -> None:
        nonlocal ingested
        await ws.accept()
        try:
            while True:
                raw = await ws.receive_text()
                msg = json.loads(raw)
                ingested += 1
                hub.broadcast(msg, droppable=True)
        except Exception:
            pass

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="error", access_log=False)


# ---------------------------------------------------------------------------
# Benchmark A driver (real TCP sockets for both main and perf/arch-100x)
# ---------------------------------------------------------------------------
async def _run_ws_fanout_main(
    port: int,
    server_pid: int,
    clients: int,
    nodes: int,
    ticks: int,
    names: list[str],
) -> dict[str, Any]:
    import websockets

    stream_url = f"ws://127.0.0.1:{port}/api/v1/stream"
    ingest_url = f"ws://127.0.0.1:{port}/api/v1/ingest"
    expected_per_client = nodes * ticks
    expected_total = clients * expected_per_client

    conns = await asyncio.gather(
        *[websockets.connect(stream_url, max_size=None, ping_interval=None) for _ in range(clients)]
    )
    ingest_ws = await websockets.connect(ingest_url, max_size=None, ping_interval=None)

    # Pre-build per-node metric dict templates so client-side payload prep stays out of the hot path.
    node_ids = [f"node-{i:03d}" for i in range(nodes)]
    metric_templates = [
        {name: round(30.0 + ((n + m) % 50) * 0.5, 3) for m, name in enumerate(names)}
        for n in range(nodes)
    ]

    ingest_done = asyncio.Event()
    received_counts = [0] * clients
    last_recv_mono = [0.0] * clients
    latencies_per_client: list[list[float]] = [[] for _ in range(clients)]

    async def client_reader(idx: int, ws: Any) -> None:
        lats = latencies_per_client[idx]
        count = 0
        while count < expected_per_client:
            timeout_s = 1.5 if ingest_done.is_set() else 30.0
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=timeout_s)
            except (TimeoutError, asyncio.TimeoutError, Exception):
                break
            recv_wall = time.time()
            recv_mono = time.perf_counter()
            obj = json.loads(raw)
            sample_ts = obj["sample"]["ts"]
            lats.append(max(0.0, (recv_wall - sample_ts) * 1000.0))
            count += 1
            last_recv_mono[idx] = recv_mono
        received_counts[idx] = count

    reader_tasks = [asyncio.create_task(client_reader(i, ws)) for i, ws in enumerate(conns)]
    await asyncio.sleep(0.05)

    rss_samples: list[float] = [read_vm_rss_mib(server_pid)]
    t_start = time.perf_counter()

    for tick in range(ticks):
        tick_ts = time.time()
        for n in range(nodes):
            payload = {
                "type": "sample",
                "node_id": node_ids[n],
                "sample": {
                    "node_id": node_ids[n],
                    "ts": tick_ts,
                    "seq": tick,
                    "interval_ms": 1000,
                    "metrics": metric_templates[n],
                },
            }
            await ingest_ws.send(json.dumps(payload, separators=(",", ":")))
        rss_samples.append(read_vm_rss_mib(server_pid))

    ingest_done.set()
    await asyncio.gather(*reader_tasks)
    rss_samples.append(read_vm_rss_mib(server_pid))

    end_mono = max((t for t in last_recv_mono if t > 0.0), default=time.perf_counter())
    elapsed_s = max(end_mono - t_start, 1e-6)

    await ingest_ws.close()
    await asyncio.gather(*[ws.close() for ws in conns], return_exceptions=True)

    total_received = sum(received_counts)
    loss_pct = max(0.0, (expected_total - total_received) / expected_total * 100.0)
    all_lats = [v for sub in latencies_per_client for v in sub]
    all_lats.sort()

    return {
        "expected_deliveries": expected_total,
        "received_deliveries": total_received,
        "loss_pct": round(loss_pct, 3),
        "elapsed_s": round(elapsed_s, 4),
        "deliveries_per_sec": round(total_received / elapsed_s, 1),
        "p50_ms": round(percentile(all_lats, 0.50), 3),
        "p99_ms": round(percentile(all_lats, 0.99), 3),
        "vm_rss_mib": round(max(rss_samples), 2),
    }


async def _run_ws_fanout_arch(
    port: int,
    server_pid: int,
    clients: int,
    nodes: int,
    ticks: int,
    names: list[str],
    coalesce_ms: int,
) -> dict[str, Any]:
    import websockets

    stream_url = f"ws://127.0.0.1:{port}/api/v1/stream"
    ingest_url = f"ws://127.0.0.1:{port}/api/v1/ingest"
    expected_per_client = nodes * ticks
    expected_total = clients * expected_per_client

    ingest_ws = await websockets.connect(ingest_url, max_size=None, ping_interval=None)
    # Register metric names once before connecting stream clients so snapshot carries all IDs.
    await ingest_ws.send(spk1_encode_registry(names))
    await asyncio.sleep(0.05)

    conns = await asyncio.gather(
        *[websockets.connect(stream_url, max_size=None, ping_interval=None) for _ in range(clients)]
    )

    node_ids = [f"node-{i:03d}" for i in range(nodes)]
    metric_tuples = [
        [(m, round(30.0 + ((n + m) % 50) * 0.5, 3)) for m in range(len(names))]
        for n in range(nodes)
    ]

    tick_flushed = [asyncio.Event() for _ in range(ticks)]
    ingest_done = asyncio.Event()
    received_counts = [0] * clients
    last_recv_mono = [0.0] * clients
    latencies_per_client: list[list[float]] = [[] for _ in range(clients)]
    idle_timeout_s = max(1.0, (coalesce_ms / 1000.0) * 4.0)

    async def client_reader(idx: int, ws: Any) -> None:
        lats = latencies_per_client[idx]
        count = 0
        while count < expected_per_client:
            timeout_s = idle_timeout_s if ingest_done.is_set() else 30.0
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=timeout_s)
            except (TimeoutError, asyncio.TimeoutError, Exception):
                break
            if not isinstance(raw, (bytes, bytearray)):
                continue
            if len(raw) < 8 or raw[0:4] != _SPK1_MAGIC or raw[4] != _SPK1_FRAME_BATCH:
                continue
            recv_wall = time.time()
            recv_mono = time.perf_counter()
            items = spk1_decode_batch_meta(raw)
            for sample_ts, seq in items:
                lats.append(max(0.0, (recv_wall - sample_ts) * 1000.0))
                if 0 <= seq < ticks and not tick_flushed[seq].is_set():
                    tick_flushed[seq].set()
            count += len(items)
            last_recv_mono[idx] = recv_mono
        received_counts[idx] = count

    reader_tasks = [asyncio.create_task(client_reader(i, ws)) for i, ws in enumerate(conns)]
    await asyncio.sleep(0.05)

    rss_samples: list[float] = [read_vm_rss_mib(server_pid)]
    t_start = time.perf_counter()

    for tick in range(ticks):
        tick_ts = time.time()
        batch = [(node_ids[n], tick_ts, tick, 1000, metric_tuples[n]) for n in range(nodes)]
        await ingest_ws.send(spk1_encode_batch(batch))
        # Wait for the coalescer to drain this tick before sending the next tick so latest-value
        # per-node coalescing does not overwrite an unflushed tick.
        if coalesce_ms > 0:
            with contextlib.suppress(TimeoutError, asyncio.TimeoutError):
                await asyncio.wait_for(tick_flushed[tick].wait(), timeout=max(2.0, coalesce_ms / 1000.0 * 6.0))
        rss_samples.append(read_vm_rss_mib(server_pid))

    ingest_done.set()
    await asyncio.gather(*reader_tasks)
    rss_samples.append(read_vm_rss_mib(server_pid))

    end_mono = max((t for t in last_recv_mono if t > 0.0), default=time.perf_counter())
    elapsed_s = max(end_mono - t_start, 1e-6)

    await ingest_ws.close()
    await asyncio.gather(*[ws.close() for ws in conns], return_exceptions=True)

    total_received = sum(received_counts)
    loss_pct = max(0.0, (expected_total - total_received) / expected_total * 100.0)
    all_lats = [v for sub in latencies_per_client for v in sub]
    all_lats.sort()

    return {
        "expected_deliveries": expected_total,
        "received_deliveries": total_received,
        "loss_pct": round(loss_pct, 3),
        "elapsed_s": round(elapsed_s, 4),
        "deliveries_per_sec": round(total_received / elapsed_s, 1),
        "p50_ms": round(percentile(all_lats, 0.50), 3),
        "p99_ms": round(percentile(all_lats, 0.99), 3),
        "vm_rss_mib": round(max(rss_samples), 2),
        "coalesce_ms": coalesce_ms,
    }


def run_bench_a(
    main_repo: Path,
    arch_repo: Path,
    core_bin: Path,
    clients: int,
    nodes: int,
    ticks: int,
    coalesce_ms: int,
) -> dict[str, Any]:
    names = bench_metric_names()

    # 1. main Python Hub on real uvicorn TCP server
    main_port = find_free_port()
    main_env = os.environ.copy()
    main_env["PYTHONPATH"] = str(main_repo / "server")
    main_proc = subprocess.Popen(
        [
            repo_python(main_repo),
            str(Path(__file__).resolve()),
            "--worker",
            "main-ws-server",
            "--port",
            str(main_port),
        ],
        env=main_env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        wait_for_http_ok(f"http://127.0.0.1:{main_port}/api/v1/health")
        main_res = asyncio.run(
            _run_ws_fanout_main(main_port, main_proc.pid, clients, nodes, ticks, names)
        )
    finally:
        main_proc.terminate()
        try:
            main_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            main_proc.kill()
            main_proc.wait()

    # 2. perf/arch-100x sparkline-core console on real axum TCP server
    arch_port = find_free_port()
    with tempfile.TemporaryDirectory(prefix="sparkline-bench-a-") as tmpdir:
        arch_proc = subprocess.Popen(
            [
                str(core_bin),
                "console",
                "--listen",
                f"127.0.0.1:{arch_port}",
                "--data-dir",
                tmpdir,
                "--coalesce-ms",
                str(coalesce_ms),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        try:
            wait_for_http_ok(f"http://127.0.0.1:{arch_port}/api/v1/health")
            arch_res = asyncio.run(
                _run_ws_fanout_arch(
                    arch_port, arch_proc.pid, clients, nodes, ticks, names, coalesce_ms
                )
            )
        finally:
            arch_proc.terminate()
            try:
                arch_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                arch_proc.kill()
                arch_proc.wait()

    return {"main": main_res, "arch": arch_res}


# ---------------------------------------------------------------------------
# Benchmark B: Real 30d History Query (identical 43,200 rows x 111 keys)
# ---------------------------------------------------------------------------
def _agg_code_for(name: str) -> int:
    if name.endswith(".energy_j"):
        return 1  # AGG_LAST
    if name.endswith(".throttle_mask"):
        return 2  # AGG_OR
    if name.endswith(".errors") or name.endswith(".drops"):
        return 3  # AGG_SUM
    return 0  # AGG_AVG


def seed_identical_30d_dbs(
    main_dir: Path, arch_dir: Path, names: list[str]
) -> tuple[float, float]:
    """Seed bit-identical 30d r60 datasets (43,200 rows x 111 keys) for main and perf/arch-100x."""
    chunk_span = RES_60 * CHUNK_ROWS
    num_chunks = ROWS_30D_R60 // CHUNK_ROWS
    base_ts = (1_700_000_000 // chunk_span) * chunk_span
    t0 = float(base_ts)
    t1 = float(base_ts + num_chunks * chunk_span)

    # 1. Legacy JSON SQLite DB for main
    main_db = main_dir / "history.sqlite"
    conn_m = sqlite3.connect(main_db)
    conn_m.execute("PRAGMA journal_mode=WAL")
    conn_m.execute("PRAGMA synchronous=OFF")
    conn_m.execute("CREATE TABLE r10 (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    conn_m.execute("CREATE TABLE r60 (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    conn_m.execute("CREATE TABLE r10_covered (ts INTEGER PRIMARY KEY, covered_s REAL NOT NULL)")
    conn_m.execute("CREATE TABLE r60_covered (ts INTEGER PRIMARY KEY, covered_s REAL NOT NULL)")

    # 2. Native columnar SQLite DB for perf/arch-100x
    arch_db = arch_dir / "history.sqlite"
    conn_a = sqlite3.connect(arch_db)
    conn_a.execute("PRAGMA journal_mode=WAL")
    conn_a.execute("PRAGMA synchronous=OFF")
    conn_a.execute("CREATE TABLE r10 (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    conn_a.execute("CREATE TABLE r60 (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    conn_a.execute("CREATE TABLE r10_covered (ts INTEGER PRIMARY KEY, covered_s REAL NOT NULL)")
    conn_a.execute("CREATE TABLE r60_covered (ts INTEGER PRIMARY KEY, covered_s REAL NOT NULL)")
    conn_a.execute(
        "CREATE TABLE metric_dict (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, agg INTEGER NOT NULL)"
    )
    conn_a.execute(
        "CREATE TABLE col_meta (res INTEGER NOT NULL, chunk_ts INTEGER NOT NULL, n INTEGER NOT NULL,"
        " ts_arr BLOB NOT NULL, cov_arr BLOB NOT NULL, PRIMARY KEY (res, chunk_ts)) WITHOUT ROWID"
    )
    conn_a.execute(
        "CREATE TABLE col_chunks (res INTEGER NOT NULL, metric_id INTEGER NOT NULL,"
        " chunk_ts INTEGER NOT NULL, data BLOB NOT NULL,"
        " PRIMARY KEY (res, metric_id, chunk_ts)) WITHOUT ROWID"
    )

    metric_ids: list[int] = []
    for idx, name in enumerate(names, start=1):
        conn_a.execute(
            "INSERT INTO metric_dict (id, name, agg) VALUES (?, ?, ?)",
            (idx, name, _agg_code_for(name)),
        )
        metric_ids.append(idx)

    cov_bytes = array("d", [60.0] * CHUNK_ROWS).tobytes()
    n_metrics = len(names)
    base_vals = [20.0 + m * 0.75 for m in range(n_metrics)]

    for c in range(num_chunks):
        chunk_ts = base_ts + c * chunk_span
        ts_list = [chunk_ts + r * RES_60 for r in range(CHUNK_ROWS)]
        ts_bytes = array("q", ts_list).tobytes()

        conn_a.execute(
            "INSERT INTO col_meta (res, chunk_ts, n, ts_arr, cov_arr) VALUES (?, ?, ?, ?, ?)",
            (RES_60, chunk_ts, CHUNK_ROWS, ts_bytes, cov_bytes),
        )

        # Build column arrays for arch and row dicts for main from identical values.
        row_dicts: list[dict[str, list[float]]] = [{} for _ in range(CHUNK_ROWS)]
        chunk_inserts: list[tuple[int, int, int, bytes]] = []
        for m in range(n_metrics):
            name = names[m]
            bv = base_vals[m]
            triples = array("d", [0.0] * (CHUNK_ROWS * 3))
            off = 0
            for r in range(CHUNK_ROWS):
                agg = bv + ((r + c * 7 + m * 3) % 60) * 0.25
                mn = agg - 1.5
                mx = agg + 1.5
                triples[off] = agg
                triples[off + 1] = mn
                triples[off + 2] = mx
                off += 3
                row_dicts[r][name] = [agg, mn, mx]
            chunk_inserts.append((RES_60, metric_ids[m], chunk_ts, b"\x00" + triples.tobytes()))

        conn_a.executemany(
            "INSERT INTO col_chunks (res, metric_id, chunk_ts, data) VALUES (?, ?, ?, ?)",
            chunk_inserts,
        )
        conn_m.executemany(
            "INSERT INTO r60 (ts, data) VALUES (?, ?)",
            [(ts_list[r], json.dumps(row_dicts[r], separators=(",", ":"))) for r in range(CHUNK_ROWS)],
        )
        conn_m.executemany(
            "INSERT INTO r60_covered (ts, covered_s) VALUES (?, ?)",
            [(ts_list[r], 60.0) for r in range(CHUNK_ROWS)],
        )

    conn_m.commit()
    conn_m.close()
    conn_a.commit()
    conn_a.close()
    return t0, t1


RING_SECONDS = 900
RING_TAIL_AFTER_DB_S = 60


def worker_agent_history_server(data_dir: str, port: int, t1: float) -> None:
    import uvicorn
    from sparkline.agent.app import create_app
    from sparkline.agent.sampler import Sampler
    from sparkline.agent.store import Store
    from sparkline.common.schema import NodeInfo

    names = bench_metric_names()
    store = Store(data_dir)
    sampler = Sampler(node_id="bench-node", collectors=[], store=store, ring_seconds=RING_SECONDS)

    # Populate a realistic 900s 1Hz live ring overlapping the end of r60 plus a 60s unrolled tail.
    base_vals = [20.0 + m * 0.75 for m in range(len(names))]
    ring_start = t1 - float(RING_SECONDS - RING_TAIL_AFTER_DB_S)
    for offset in range(RING_SECONDS):
        ts = ring_start + float(offset)
        flat = {
            names[m]: base_vals[m] + ((offset + m * 3) % 60) * 0.25
            for m in range(len(names))
        }
        sampler.ring.add(ts, flat)

    node_info = NodeInfo.model_construct(
        node_id="bench-node",
        hostname="bench",
        os="linux",
        arch="arm64",
        kernel="",
        cpu_model="",
        cpu_cores=20,
        mem_total=0,
        gpus=[],
        nics=[],
        disks=[],
        sensors=[],
        unsupported={},
        tools={},
        sample_interval_ms=1000,
        boot_time=0.0,
    )
    app = create_app(sampler, info=lambda: node_info, token="", manage_sampler=False)
    try:
        uvicorn.run(app, host="127.0.0.1", port=port, log_level="error", access_log=False)
    finally:
        sampler._tick_exec.shutdown(wait=False)
        sampler._db.submit(store.close).result()
        sampler._db.shutdown(wait=True)


def _bench_history_http(
    port: int, names: list[str], t0: float, t_now: float, iters: int
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30.0)
    results: dict[str, Any] = {
        "ring_rows": RING_SECONDS,
        "queries": {},
    }
    raw_responses: dict[str, dict[str, Any]] = {}
    try:
        for kcount in (5, 20, 40):
            keys = names[:kcount]
            qs = (
                f"/api/v1/history?keys={','.join(keys)}"
                f"&from={t0:.3f}&to={t_now:.3f}&points={HISTORY_POINTS}"
            )
            # Warmup
            conn.request("GET", qs)
            resp = conn.getresponse()
            body = resp.read()
            if resp.status != 200:
                raise RuntimeError(f"GET {qs} failed with HTTP {resp.status}: {body[:200]!r}")
            parsed = json.loads(body)
            raw_responses[str(kcount)] = parsed

            samples_ms: list[float] = []
            for _ in range(iters):
                q0 = time.perf_counter()
                conn.request("GET", qs)
                r = conn.getresponse()
                b = r.read()
                samples_ms.append((time.perf_counter() - q0) * 1000.0)
                if r.status != 200 or not b:
                    raise RuntimeError(f"GET {qs} failed with HTTP {r.status}")
            samples_ms.sort()
            results["queries"][str(kcount)] = {
                "points_out": len(parsed["ts"]),
                "mean_ms": round(sum(samples_ms) / len(samples_ms), 3),
                "p50_ms": round(percentile(samples_ms, 0.50), 3),
                "p95_ms": round(percentile(samples_ms, 0.95), 3),
                "first_ts": parsed["ts"][:3],
                "last_ts": parsed["ts"][-3:],
                "first_key_head": parsed["series"][keys[0]][:3],
            }
            if "bucket_width_s" not in results and len(parsed["ts"]) >= 2:
                results["bucket_width_s"] = int(round(parsed["ts"][1] - parsed["ts"][0]))
    finally:
        conn.close()
    return results, raw_responses


def run_bench_b(main_repo: Path, arch_repo: Path, main_iters: int, arch_iters: int) -> dict[str, Any]:
    names = bench_metric_names()
    with tempfile.TemporaryDirectory(prefix="sparkline-bench-b-") as tmp:
        main_dir = Path(tmp) / "main"
        arch_dir = Path(tmp) / "arch"
        main_dir.mkdir()
        arch_dir.mkdir()
        t0, t1 = seed_identical_30d_dbs(main_dir, arch_dir, names)
        t_now = t1 + float(RING_TAIL_AFTER_DB_S - 1)

        # 1. main live agent HTTP server
        main_port = find_free_port()
        main_env = os.environ.copy()
        main_env["PYTHONPATH"] = str(main_repo / "server")
        main_proc = subprocess.Popen(
            [
                repo_python(main_repo),
                str(Path(__file__).resolve()),
                "--worker",
                "agent-history-server",
                "--data-dir",
                str(main_dir),
                "--port",
                str(main_port),
                "--t1",
                str(t1),
            ],
            env=main_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        try:
            wait_for_http_ok(f"http://127.0.0.1:{main_port}/api/v1/info")
            main_res, main_payloads = _bench_history_http(main_port, names, t0, t_now, main_iters)
        finally:
            main_proc.terminate()
            try:
                main_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                main_proc.kill()
                main_proc.wait()

        # 2. perf/arch-100x live agent HTTP server
        arch_port = find_free_port()
        arch_env = os.environ.copy()
        arch_env["PYTHONPATH"] = str(arch_repo / "server")
        arch_proc = subprocess.Popen(
            [
                repo_python(arch_repo),
                str(Path(__file__).resolve()),
                "--worker",
                "agent-history-server",
                "--data-dir",
                str(arch_dir),
                "--port",
                str(arch_port),
                "--t1",
                str(t1),
            ],
            env=arch_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        try:
            wait_for_http_ok(f"http://127.0.0.1:{arch_port}/api/v1/info")
            arch_res, arch_payloads = _bench_history_http(arch_port, names, t0, t_now, arch_iters)
        finally:
            arch_proc.terminate()
            try:
                arch_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                arch_proc.kill()
                arch_proc.wait()

    # Verify bit-exact parity of the full HTTP JSON responses across 5, 20, 40 keys.
    parity_ok = all(main_payloads[k] == arch_payloads[k] for k in ("5", "20", "40"))
    return {"main": main_res, "arch": arch_res, "parity_ok": parity_ok}


# ---------------------------------------------------------------------------
# Benchmark C: Streaming Prometheus /metrics Parse via llm._series (2,500 lines)
# ---------------------------------------------------------------------------
def worker_prom_series(iters: int) -> None:
    from sparkline.agent.collectors import llm
    from sparkline.agent.sources import HttpReply

    text = build_realistic_vllm_metrics(2_500)
    raw = text.encode("utf-8")
    reply = HttpReply(200, raw)
    line_count = text.count("\n")

    # Warmup
    parsed = llm._series(reply)
    vllm_series = sum(len(v) for k, v in parsed.items() if k.startswith("vllm:"))
    total_series = sum(len(v) for v in parsed.values())
    vllm_snapshot = {
        k: [(s.name, list(s.labels), s.value) for s in v]
        for k, v in sorted(parsed.items())
        if k.startswith("vllm:")
    }

    samples_ms: list[float] = []
    for _ in range(iters):
        t0 = time.perf_counter()
        res = llm._series(reply)
        samples_ms.append((time.perf_counter() - t0) * 1000.0)
        if not res:
            raise RuntimeError("empty llm._series result")
    samples_ms.sort()

    print(
        json.dumps(
            {
                "lines": line_count,
                "total_series": total_series,
                "vllm_series": vllm_series,
                "vllm_snapshot": vllm_snapshot,
                "mean_ms": round(sum(samples_ms) / len(samples_ms), 4),
                "p50_ms": round(percentile(samples_ms, 0.50), 4),
                "p95_ms": round(percentile(samples_ms, 0.95), 4),
            }
        )
    )


def run_bench_c(main_repo: Path, arch_repo: Path, main_iters: int, arch_iters: int) -> dict[str, Any]:
    main_env = os.environ.copy()
    main_env["PYTHONPATH"] = str(main_repo / "server")
    main_raw = subprocess.check_output(
        [
            repo_python(main_repo),
            str(Path(__file__).resolve()),
            "--worker",
            "prom-series",
            "--iters",
            str(main_iters),
        ],
        env=main_env,
        text=True,
    )
    main_res = json.loads(main_raw)

    arch_env = os.environ.copy()
    arch_env["PYTHONPATH"] = str(arch_repo / "server")
    arch_raw = subprocess.check_output(
        [
            repo_python(arch_repo),
            str(Path(__file__).resolve()),
            "--worker",
            "prom-series",
            "--iters",
            str(arch_iters),
        ],
        env=arch_env,
        text=True,
    )
    arch_res = json.loads(arch_raw)

    parity_ok = (
        main_res["vllm_series"] == arch_res["vllm_series"]
        and main_res.pop("vllm_snapshot") == arch_res.pop("vllm_snapshot")
    )
    return {
        "main": main_res,
        "arch": arch_res,
        "parity_ok": parity_ok,
    }


# ---------------------------------------------------------------------------
# Markdown summary formatting
# ---------------------------------------------------------------------------
def _fmt_ratio(num: float, den: float, suffix: str = "x") -> str:
    if den <= 0.0:
        return "n/a"
    return f"{num / den:.1f}{suffix}"


def print_markdown_report(
    bench_a: dict[str, Any],
    bench_b: dict[str, Any],
    bench_c: dict[str, Any],
    clients: int,
    nodes: int,
    ticks: int,
    coalesce_ms: int,
) -> None:
    am = bench_a["main"]
    aa = bench_a["arch"]
    bm = bench_b["main"]
    ba = bench_b["arch"]
    cm = bench_c["main"]
    ca = bench_c["arch"]

    print("## Sparkline End-to-End Benchmark: `main` vs `perf/arch-100x`\n")

    print(
        f"### A. Real TCP WebSocket Fan-Out "
        f"(C={clients} TCP clients, N={nodes} nodes x {ticks} ticks = "
        f"{clients * nodes * ticks:,} deliveries, coalesce_ms={coalesce_ms})\n"
    )
    print("| Metric | `main` (Python Hub / uvicorn JSON) | `perf/arch-100x` (`sparkline-core` axum SPK1) | Ratio |")
    print("| --- | ---: | ---: | ---: |")
    print(
        f"| Received deliveries | {am['received_deliveries']:,} / {am['expected_deliveries']:,} "
        f"| {aa['received_deliveries']:,} / {aa['expected_deliveries']:,} | - |"
    )
    print(f"| Loss rate (%) | {am['loss_pct']:.3f}% | {aa['loss_pct']:.3f}% | - |")
    print(
        f"| Throughput (deliveries/sec) | {am['deliveries_per_sec']:,.1f} "
        f"| {aa['deliveries_per_sec']:,.1f} "
        f"| {_fmt_ratio(aa['deliveries_per_sec'], am['deliveries_per_sec'])} |"
    )
    print(
        f"| End-to-end p50 latency (ms) | {am['p50_ms']:.3f} | {aa['p50_ms']:.3f} "
        f"| {_fmt_ratio(am['p50_ms'], aa['p50_ms'])} |"
    )
    print(
        f"| End-to-end p99 latency (ms) | {am['p99_ms']:.3f} | {aa['p99_ms']:.3f} "
        f"| {_fmt_ratio(am['p99_ms'], aa['p99_ms'])} |"
    )
    print(
        f"| Live server VmRSS (MiB) | {am['vm_rss_mib']:.2f} | {aa['vm_rss_mib']:.2f} "
        f"| {_fmt_ratio(am['vm_rss_mib'], aa['vm_rss_mib'], 'x smaller')} |"
    )
    print()

    print(
        f"### B. Real 30d History Query via Live Agent HTTP `GET /api/v1/history` "
        f"(43,200 r60 rows + {ba.get('ring_rows', RING_SECONDS)}s live ring x 111 keys, "
        f"bucket_width={ba.get('bucket_width_s', 0)}s, points={HISTORY_POINTS}, "
        f"parity={'PASS' if bench_b['parity_ok'] else 'FAIL'})\n"
    )
    print("| Keys | `main` HTTP p50 (ms) | `perf/arch-100x` HTTP p50 (ms) | Speedup (p50) | Speedup (mean) |")
    print("| ---: | ---: | ---: | ---: | ---: |")
    for k in ("5", "20", "40"):
        mq = bm["queries"][k]
        aq = ba["queries"][k]
        print(
            f"| {k} | {mq['p50_ms']:.3f} | {aq['p50_ms']:.3f} "
            f"| {_fmt_ratio(mq['p50_ms'], aq['p50_ms'])} "
            f"| {_fmt_ratio(mq['mean_ms'], aq['mean_ms'])} |"
        )
    print()

    print(
        f"### C. Streaming Prometheus `/metrics` Parse via `llm._series` "
        f"({ca['lines']:,} lines, matched vllm series={ca['vllm_series']}, "
        f"parity={'PASS' if bench_c['parity_ok'] else 'FAIL'})\n"
    )
    print("| Parser | p50 (ms) | mean (ms) | Speedup (p50) | Speedup (mean) |")
    print("| --- | ---: | ---: | ---: | ---: |")
    print(f"| `main` `llm._series` | {cm['p50_ms']:.4f} | {cm['mean_ms']:.4f} | 1.0x | 1.0x |")
    print(
        f"| `perf/arch-100x` `llm._series` (native Rust) | {ca['p50_ms']:.4f} | {ca['mean_ms']:.4f} "
        f"| {_fmt_ratio(cm['p50_ms'], ca['p50_ms'])} "
        f"| {_fmt_ratio(cm['mean_ms'], ca['mean_ms'])} |"
    )


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Real-socket E2E benchmark: main vs perf/arch-100x")
    p.add_argument("--main-repo", type=Path, default=DEFAULT_MAIN_REPO)
    p.add_argument("--arch-repo", type=Path, default=DEFAULT_ARCH_REPO)
    p.add_argument("--core-bin", type=Path, default=None)
    p.add_argument("--clients", type=int, default=50)
    p.add_argument("--nodes", type=int, default=100)
    p.add_argument("--ticks", type=int, default=10)
    p.add_argument("--coalesce-ms", type=int, default=50)
    p.add_argument("--history-main-iters", type=int, default=5)
    p.add_argument("--history-arch-iters", type=int, default=20)
    p.add_argument("--prom-main-iters", type=int, default=50)
    p.add_argument("--prom-arch-iters", type=int, default=200)
    p.add_argument("--json-out", type=Path, default=None)

    # Internal worker dispatch flags (used by subprocess isolation).
    p.add_argument("--worker", type=str, default=None)
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--data-dir", type=str, default="")
    p.add_argument("--t0", type=float, default=0.0)
    p.add_argument("--t1", type=float, default=0.0)
    p.add_argument("--iters", type=int, default=10)
    return p.parse_args()


def main() -> None:
    args = parse_args()

    if args.worker == "main-ws-server":
        worker_main_ws_server(args.port)
        return
    if args.worker == "agent-history-server":
        worker_agent_history_server(args.data_dir, args.port, args.t1)
        return
    if args.worker == "prom-series":
        worker_prom_series(args.iters)
        return

    core_bin = find_core_binary(args.arch_repo, args.core_bin)
    bench_a = run_bench_a(
        args.main_repo,
        args.arch_repo,
        core_bin,
        args.clients,
        args.nodes,
        args.ticks,
        args.coalesce_ms,
    )
    bench_b = run_bench_b(
        args.main_repo,
        args.arch_repo,
        args.history_main_iters,
        args.history_arch_iters,
    )
    bench_c = run_bench_c(
        args.main_repo,
        args.arch_repo,
        args.prom_main_iters,
        args.prom_arch_iters,
    )

    print_markdown_report(
        bench_a,
        bench_b,
        bench_c,
        args.clients,
        args.nodes,
        args.ticks,
        args.coalesce_ms,
    )

    if args.json_out is not None:
        args.json_out.write_text(
            json.dumps({"bench_a": bench_a, "bench_b": bench_b, "bench_c": bench_c}, indent=2) + "\n",
            encoding="utf-8",
        )


if __name__ == "__main__":
    main()
