"""Unit tests for shared exec primitives and agent/console workload coordinators."""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

import pytest

from sparkline.agent.exec import (
    ThrottledPublisher,
    read_chunked_lines,
    run_command_lines,
    shielded_cleanup,
)
from sparkline.agent.workload import WorkloadCoordinator
from sparkline.console.workload import ClusterWorkload


async def test_read_chunked_lines_handles_crlf_and_huge_lines_without_limit_error() -> None:
    reader = asyncio.StreamReader(limit=64)  # tiny internal buffer; readline() would fail on >64B lines
    huge = "x" * 200_000
    payload = f"first\r\nsecond\rthird\n{huge}\ntrailing".encode()
    reader.feed_data(payload)
    reader.feed_eof()

    lines: list[bytes] = []
    await read_chunked_lines(reader, lines.append, chunk_size=1024, max_line_bytes=256)
    non_empty = [line for line in lines if line]
    assert non_empty[0] == b"first"
    assert non_empty[1] == b"second"
    assert non_empty[2] == b"third"
    assert len(non_empty[3]) == 256 and non_empty[3] == b"x" * 256
    assert non_empty[4] == b"trailing"


async def test_run_command_lines_timeout_kills_process_group_and_reaps(tmp_path: Path) -> None:
    pid_file = tmp_path / "child.pid"
    script = (
        "import pathlib, subprocess, time; "
        f"p = subprocess.Popen([{sys.executable!r}, '-c', 'import time; time.sleep(60)']); "
        f"pathlib.Path({str(pid_file)!r}).write_text(str(p.pid)); "
        "print('spawned', flush=True); "
        "time.sleep(60)"
    )
    lines: list[bytes] = []
    _rc, timed_out, killed = await run_command_lines(
        [sys.executable, "-c", script],
        on_line=lines.append,
        timeout=0.4,
        kill_grace_s=0.1,
    )
    assert timed_out is True and killed is True
    assert b"spawned" in lines
    child_pid = int(pid_file.read_text())
    for _ in range(30):
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            break
        await asyncio.sleep(0.05)
    with pytest.raises(ProcessLookupError):
        os.kill(child_pid, 0)


async def test_shielded_cleanup_finishes_despite_repeated_cancellations() -> None:
    started = asyncio.Event()
    finished = asyncio.Event()

    async def cleanup() -> None:
        started.set()
        await asyncio.sleep(0.15)
        finished.set()

    async def runner() -> None:
        await shielded_cleanup(cleanup(), label="test-cleanup")

    task = asyncio.create_task(runner())
    await started.wait()
    task.cancel()
    await asyncio.sleep(0.02)
    task.cancel()
    await task
    assert finished.is_set()


async def test_throttled_publisher_coalesces_flushes_and_cancels() -> None:
    sent: list[int] = []
    pub = ThrottledPublisher[int](sent.append, min_interval_s=0.5)
    pub.schedule(1)
    assert sent == [1]
    pub.schedule(2)
    pub.schedule(3)
    assert sent == [1]
    pub.flush(4)
    assert sent == [1, 4]
    pub.schedule(5)
    pub.cancel()
    await asyncio.sleep(0.05)
    assert sent == [1, 4]


async def test_agent_workload_coordinator_symmetric_mutual_exclusion() -> None:
    coord = WorkloadCoordinator("n1")
    # Serve starting blocks bench start.
    assert await coord.reserve_serve_start("owner", "repo", "s1") is None
    prob = await coord.reserve_bench_start("gpu-matmul", "r1")
    assert prob is not None and prob.message == "A recipe is starting on n1"
    # Update is blocked while serve is starting.
    assert coord.check_update() is not None
    # Once serve is serving, bench IS allowed (to benchmark the running server).
    coord.set_serve_state("serving", owner="owner", repo="repo", serve_id="s1")
    assert await coord.reserve_bench_start("gpu-matmul", "r1") is None
    # A second bench is refused with "already running".
    prob2 = await coord.reserve_bench_start("cpu-throughput", "r2")
    assert prob2 is not None and "already running" in prob2.message
    # A serve start while a bench is active is refused with "is running".
    coord.set_serve_state("idle")
    prob3 = await coord.reserve_serve_start("owner", "repo", "s2")
    assert prob3 is not None and prob3.message == "A benchmark is running on n1"
    # Tune and update are blocked while bench is active.
    assert coord.check_tune() is not None
    assert coord.check_update() is not None
    # Releasing bench restores idle.
    coord.mark_bench_idle("r1")
    assert coord.check_tune() is None
    assert coord.check_update() is None
    # Serve stopping also blocks bench start.
    coord.set_serve_state("stopping", owner="owner", repo="repo", serve_id="s1")
    prob4 = await coord.reserve_bench_start("gpu-matmul", "r3")
    assert prob4 is not None and prob4.message == "A recipe is stopping on n1"


def test_cluster_workload_refcounted_recovery_and_per_node_release() -> None:
    cw = ClusterWorkload()
    cw.begin_bench_recovery(["n1"])
    cw.begin_bench_recovery(["n1"])
    assert cw.is_bench_recovering("n1")
    conflict = cw.bench_conflict("n1")
    assert conflict is not None and "recovered" in conflict.cause
    assert "n1" in cw.serve_taken()
    # First end_bench_recovery leaves count at 1 — still recovering!
    cw.end_bench_recovery(["n1"])
    assert cw.is_bench_recovering("n1")
    assert cw.bench_conflict("n1") is not None
    # Second end_bench_recovery clears it.
    cw.end_bench_recovery(["n1"])
    assert not cw.is_bench_recovering("n1")
    assert cw.bench_conflict("n1") is None

    # Serve starting/stopping blocks bench; releasing a healthy peer immediately unblocks it.
    cw.set_serve("s1", "One", "stopping", ["n1", "n2"])
    assert cw.bench_conflict("n1") is not None
    assert cw.bench_conflict("n2") is not None
    cw.release_serve_node("s1", "n2")
    assert cw.bench_conflict("n2") is None
    assert cw.bench_conflict("n1") is not None
    # Serving allows bench on that node, while serve_taken still tracks it.
    cw.set_serve("s1", "One", "serving", ["n1"])
    assert cw.bench_conflict("n1") is None
    assert "n1" in cw.serve_taken()
    cw.release_serve("s1")
    assert cw.serve_taken() == {}
