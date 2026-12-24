"""Benchmark runner lifecycle with fake payloads, argv building per bench, and host payload code paths."""

from __future__ import annotations

import asyncio
import fcntl
import http.server
import importlib.util
import json
import math
import os
import signal
import subprocess
import sys
import threading
import time
import types
from itertools import pairwise
from pathlib import Path

import psutil
import pytest
from netports import free_ports

from sparkline.agent.bench import jobs, probes, specs
from sparkline.agent.bench import runner as runner_mod
from sparkline.agent.bench.metadata import PAYLOAD_DIR
from sparkline.agent.bench.parsers import parse_json_line
from sparkline.agent.bench.runner import BenchRunner, Job, Rejected
from sparkline.agent.collectors.procs import detect_model
from sparkline.common.schema import (
    BenchStartRequest,
    CoreInfo,
    CpuSample,
    GpuInfo,
    GpuSample,
    MemSample,
    NetIfInfo,
    NodeInfo,
    Problem,
    ProcSample,
    Sample,
    Unsupported,
)

FIX = Path(__file__).parent / "fixtures" / "agent" / "bench"
FAKE = FIX / "fake_payload.py"
FAKE_DOCKER = FIX / "fake_docker.py"  # housekeeping (ps/rm) never reaches the real Docker daemon
LLM_PORT, NOTHING_PORT = free_ports(2)  # fake OpenAI server; nothing listening
GIB = 2**30


def node_info() -> NodeInfo:
    return NodeInfo(
        node_id="n1",
        hostname="n1",
        agent_version="t",
        os="x",
        kernel="k",
        driver="580.173.02",
        cuda="13.0",
        nvml="13.580",
        cpu_model="c",
        cores=[
            CoreInfo(id=0, kind="efficiency", model="Cortex-A725"),
            CoreInfo(id=1, kind="efficiency", model="Cortex-A725"),
            CoreInfo(id=2, kind="performance", model="Cortex-X925"),
        ],
        mem_total=100,
        swap_total=0,
        gpus=[GpuInfo(index=0, name="NVIDIA GB10", uuid="GPU-abc")],
        net=[
            NetIfInfo(
                name="enp1s0f1np1",
                role="interconnect",
                label="Interconnect A",
                ipv4=["10.0.8.1"],
                rdma_device="rocep1s0f1",
                rail="A",
            ),
            NetIfInfo(
                name="enP2p1s0f1np1",
                role="interconnect",
                label="Interconnect B",
                ipv4=["10.0.9.1"],
                rdma_device="roceP2p1s0f1",
                rail="B",
            ),
            NetIfInfo(name="enP7s7", role="lan", label="LAN", ipv4=["10.0.0.48"]),
        ],
        disks=[],
        sensors=[],
        unsupported=[],
        tools={},
        sample_interval_ms=1000,
        boot_time=0,
    )


RTX = "NVIDIA RTX 6000 Ada Generation"


def ws_uuid(index: int) -> str:
    return f"GPU-00000000-0000-0000-0000-{index:012x}"


def workstation_info(lost: dict[int, str] | None = None) -> NodeInfo:
    gpus = [GpuInfo(index=i, name=RTX, uuid=ws_uuid(i), compute_capability="8.9") for i in range(4)]
    gaps = [Unsupported(metric=f"gpu{i}", reason=why) for i, why in (lost or {}).items()]
    return node_info().model_copy(update={"gpus": gpus, "unsupported": gaps})


def amd_info() -> NodeInfo:
    amd = GpuInfo(index=0, name="AMD Radeon 8060S", vendor="amd", backend="amdgpu-sysfs")
    return node_info().model_copy(update={"gpus": [amd], "driver": None, "cuda": None, "nvml": None})


def mac_info() -> NodeInfo:
    gap = Unsupported(metric="gpu*", reason="No GPU backend reads darwin yet", kind="agent")
    return node_info().model_copy(
        update={"platform": "darwin", "gpus": [], "unsupported": [gap], "driver": None, "cuda": None}
    )


def sample(
    ts: float, used: int = 10 * 2**30, gpu: int | None = 5 * 2**30, sm: float = 2000.0, mask: int = 0
) -> Sample:
    return Sample(
        node_id="n1",
        ts=ts,
        seq=1,
        interval_ms=1000,
        gpu=[GpuSample(index=0, util=99, sm_mhz=sm, temp_c=70, power_w=40, throttle_mask=mask)],
        mem=MemSample(
            total=100 * 2**30,
            available=50 * 2**30,
            used=used,
            free=1,
            gpu=gpu,
            anon=1,
            cache=1,
            shmem=1,
            kernel=1,
            other=1,
            swap_total=0,
            swap_used=0,
        ),
        cpu=CpuSample(util=1, per_core=[1], freq_mhz=[None], load1=0, load5=0, load15=0),
        net=[],
        disk=[],
        fs=[],
        temps=[],
    )


def fake(mode: str):
    async def fn(job: Job, _p) -> None:
        await job.run([sys.executable, str(FAKE), mode])

    return fn


def make_runner(
    tmp_path, job_fns=None, msgs=None, env=None, latest=None, info=node_info, **kw
) -> BenchRunner:
    return BenchRunner(
        "n1",
        info,
        latest or (lambda: None),
        (msgs if msgs is not None else []).append,
        "img:tag",
        str(tmp_path / "work"),
        jobs=job_fns if job_fns is not None else jobs.JOBS,
        probe=lambda: env or probes.Env(gids={"A": 3, "B": 3}),
        kill_grace_s=0.5,
        **{"docker": str(FAKE_DOCKER), **kw},
    )


def req(run_id="r1", bench_id="cpu-throughput", **kw) -> BenchStartRequest:
    return BenchStartRequest(run_id=run_id, bench_id=bench_id, **kw)


async def wait_for(cond, timeout=10.0):
    t = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > t:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.02)


def alive(pid: int) -> bool:
    try:
        return psutil.Process(pid).status() != psutil.STATUS_ZOMBIE
    except psutil.NoSuchProcess:
        return False


# -----------------------------------------------------------------------------------------------------
# Lifecycle
# -----------------------------------------------------------------------------------------------------


async def test_run_ok_progress_results_series_metadata(tmp_path):
    msgs: list[str] = []
    r = make_runner(tmp_path, {"cpu-throughput": fake("ok")}, msgs, latest=lambda: sample(time.time()))
    st = await r.start(req(params={"seconds_per_test": 1}))
    assert st.status == "running" and st.started_ts and st.node_id == "n1"
    await r.current.task
    st = r.get("r1")
    assert st.status == "succeeded" and st.progress == 1.0 and st.error is None
    assert [x.metric for x in st.results] == ["m"] and st.results[0].node_id == "n1"
    assert st.results[0].extras == {"k": 1}
    assert st.series == {"x": [1.0, 2.0, 3.0]}
    assert "plain output line" in st.log_tail and "a log message" in st.log_tail
    assert any("invalid result" in ln for ln in st.log_tail)
    md = st.metadata
    assert md["params"] == {"seconds_per_test": 1.0} and md["driver"] == "580.173.02"
    assert md["gpu_name"] == "NVIDIA GB10" and md["gpu_uuid"] == "GPU-abc"
    assert md["start"]["sm_mhz"] == 2000.0 and md["end"]["throttle_mask"] == 0
    assert len(md["suite_sha256"]) == 64 and "suite_git" in md
    assert md["cpu_cores"]["performance"] == 1 and md["cpu_cores"]["efficiency"] == 2
    assert md["bench_image"] is None  # host benchmark
    first, last = json.loads(msgs[0]), json.loads(msgs[-1])
    assert first["type"] == "bench" and first["node_id"] == "n1" and first["run"]["status"] == "running"
    assert last["run"]["status"] == "succeeded" and last["run"]["results"][0]["value"] == 42.0
    assert not (tmp_path / "work" / "r1").exists()
    assert r.current is None


async def test_busy_409_and_duplicate_run_id(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang"), "storage-fio": fake("ok")})
    await r.start(req("a"))
    with pytest.raises(Rejected) as e:
        await r.start(req("b", "storage-fio"))
    assert e.value.status == 409 and "already running" in e.value.problem.message
    r.cancel("a")
    await wait_for(lambda: r.current is None)
    with pytest.raises(Rejected) as e:
        await r.start(req("a"))
    assert e.value.status == 409


async def test_cancel_kills_process_group_and_cleans_files(tmp_path):
    msgs: list[str] = []
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang")}, msgs)
    await r.start(req())
    pids_file = tmp_path / "work" / "r1" / "pids"
    await wait_for(pids_file.exists)
    await wait_for(lambda: r.get("r1").ready)
    parent, child = (int(x) for x in pids_file.read_text().split())
    assert (tmp_path / "work" / "r1" / "scratch.tmp").exists()
    assert alive(parent) and alive(child)
    st = r.cancel("r1")
    assert st.phase == "Cancelling"
    await wait_for(lambda: r.current is None)
    st = r.get("r1")
    assert st.status == "cancelled" and st.error is None and st.finished_ts
    await wait_for(lambda: not alive(parent) and not alive(child), 5)  # both ignored SIGTERM -> SIGKILL
    assert not (tmp_path / "work" / "r1").exists()
    assert json.loads(msgs[-1])["run"]["status"] == "cancelled"


async def test_cancel_keeps_what_the_payload_prints_while_exiting(tmp_path):
    """The streaming payloads answer SIGTERM with a last live snapshot and a log line: the run keeps both."""
    msgs: list[str] = []
    r = make_runner(tmp_path, {"cpu-throughput": fake("goodbye")}, msgs)
    await r.start(req())
    await wait_for(lambda: r.get("r1").live == {"state": "running"})
    r.cancel("r1")
    await wait_for(lambda: r.current is None)
    st = r.get("r1")
    assert st.status == "cancelled" and st.live == {"state": "stopped"}
    assert "stopped after SIGTERM" in st.log_tail
    assert json.loads(msgs[-1])["run"]["live"] == {"state": "stopped"}


async def test_cancel_removes_container(tmp_path):
    removed: list[str] = []

    async def fn(job: Job, _p) -> None:
        argv = job.docker_argv("x.py", [], gpus=False)
        assert argv[:2] == ["docker", "run"]
        await job.run([sys.executable, str(FAKE), "hang"])

    r = make_runner(tmp_path, {"cpu-throughput": fn})

    async def rm(name: str) -> None:
        removed.append(name)

    r._docker_rm = rm  # type: ignore[method-assign]
    job_started = await r.start(req("c1"))
    assert job_started.status == "running"
    r.current.containers.add(r.current.container_name())
    await wait_for(lambda: (tmp_path / "work" / "c1" / "pids").exists())
    r.cancel("c1")
    await wait_for(lambda: r.current is None)
    assert removed == ["sparkline-bench-c1"]


async def test_timeout_fails_with_problem(tmp_path, monkeypatch):
    monkeypatch.setattr(specs.Estimate, "timeout_s", property(lambda self: 0.5))
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang")})
    await r.start(req())
    pids_file = tmp_path / "work" / "r1" / "pids"
    await wait_for(lambda: pids_file.exists() or r.current is None)
    pids = [int(x) for x in pids_file.read_text().split()] if pids_file.exists() else []
    await wait_for(lambda: r.current is None)
    st = r.get("r1")
    assert st.status == "failed" and "timed out" in st.error.message
    await wait_for(lambda: not any(alive(p) for p in pids), 5)


async def test_payload_error_becomes_problem(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("fail")})
    await r.start(req())
    await r.current.task
    st = r.get("r1")
    assert st.status == "failed"
    assert st.error == Problem(message="Payload says no", cause="because", fix="do this")


async def test_crash_and_no_result(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("crash"), "storage-fio": fake("noresult")})
    await r.start(req("x1"))
    await r.current.task
    st = r.get("x1")
    assert st.status == "failed" and "exited with code 2" in st.error.cause
    assert "something went wrong" in st.error.cause
    await r.start(req("x2", "storage-fio"))
    await r.current.task
    assert "no results" in r.get("x2").error.message


async def test_exit_problem_recognises_missing_image(tmp_path):
    r = make_runner(tmp_path, {})
    job = Job(r, req(), specs.REGISTRY["gpu-matmul"], specs.GpuMatmulParams(), probes.Env())
    p = job._exit_problem(
        ["docker"], 125, ["Unable to find image 'img:tag' locally", "docker: Error response from daemon"]
    )
    assert p.fix == "docker pull img:tag on n1"


async def test_rejections(tmp_path):
    env = probes.Env(
        image=Problem(message="Benchmark image not present on n1", cause="c", fix="docker pull x")
    )
    r = make_runner(tmp_path, {**jobs.JOBS}, env=env)
    cases = [
        (req(bench_id="nope"), 422, "Unknown benchmark"),
        (req(run_id="../etc"), 422, "Invalid run id"),
        (req(run_id="a b"), 422, "Invalid run id"),
        (req(params={"seconds_per_test": 999}), 422, "Invalid parameters"),
        (req(params={"shell": "id"}), 422, "Invalid parameters"),
        (req(role="rank", rank=0, world_size=2), 422, "cannot run in role"),
        (req(bench_id="rdma-bw-lat", role="client"), 422, "Missing server address"),
        (req(bench_id="rdma-bw-lat", role="client", peer_ip="8.8.8.8"), 422, "Peer address refused"),
        (req(bench_id="rdma-bw-lat", role="client", peer_ip="evil; ls"), 422, "Peer address refused"),
        (req(bench_id="rdma-bw-lat", role="server", peer_port=22), 422, "Peer port refused"),
        (req(bench_id="nccl-allreduce", role="rank", rank=1, world_size=2), 422, "Invalid rank"),
        (req(bench_id="nccl-allreduce", role="rank", rank=0, world_size=3), 422, "Invalid rank"),
        (req(bench_id="gpu-matmul"), 422, "Benchmark image not present"),
    ]
    for rq, status, msg in cases:
        with pytest.raises(Rejected) as e:
            await r.start(rq)
        assert e.value.status == status and msg in e.value.problem.message, rq
    assert r.current is None


async def test_publish_is_throttled(tmp_path):
    msgs: list[str] = []
    r = make_runner(tmp_path, {"cpu-throughput": fake("chatty")}, msgs)
    t0 = time.monotonic()
    await r.start(req())
    await r.current.task
    elapsed = time.monotonic() - t0
    # 200 progress lines: at most ~2 messages/s plus the immediate start and terminal messages
    assert len(msgs) <= elapsed * 2 + 4
    assert json.loads(msgs[-1])["run"]["status"] == "succeeded"


async def test_history_keeps_last_20(tmp_path):
    async def quick(job: Job, _p) -> None:
        job.add_result(metric="m", label="M", value=1.0, unit="u")

    r = make_runner(tmp_path, {"cpu-throughput": quick})
    for i in range(21):
        await r.start(req(f"h{i}"))
        await r.current.task
    assert r.get("h0") is None and r.get("h20").status == "succeeded" and len(r.finished) == 20


async def test_shutdown_cancels_running_job(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang")})
    await r.start(req())
    await wait_for(lambda: (tmp_path / "work" / "r1" / "pids").exists())
    await r.shutdown()
    assert r.get("r1").status == "cancelled" and r.current is None


def docker_state(tmp_path, monkeypatch, containers: list[dict]) -> Path:
    path = tmp_path / "docker-state.json"
    path.write_text(json.dumps({"containers": containers, "calls": []}))
    monkeypatch.setenv("FAKE_DOCKER_STATE", str(path))
    return path


def add_docker_container(path: Path, container: dict) -> None:
    """Update the fake docker state like fake_docker.py does: under its lock, so no update is lost."""
    with open(f"{path}.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        st = json.loads(path.read_text())
        st["containers"].append(container)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(st))
        os.replace(tmp, path)


async def test_sweep_removes_leftovers_of_a_killed_agent(tmp_path, monkeypatch):
    """A killed agent leaves its container running and its work dir behind: both go before the next start."""
    state = docker_state(
        tmp_path,
        monkeypatch,
        [{"id": "c0ffee", "run": "old", "node": "n1"}, {"id": "other", "run": "x", "node": "spark9"}],
    )
    stale = tmp_path / "work" / "old"
    stale.mkdir(parents=True)
    (stale / runner_mod.WORK_MARKER).touch()
    keep = tmp_path / "work" / "not-a-run"  # no marker: never deleted
    keep.mkdir()
    r = make_runner(tmp_path, {"cpu-throughput": fake("ok")})
    await r.start(req("new"))
    assert [c["id"] for c in json.loads(state.read_text())["containers"]] == ["other"]
    assert not stale.exists() and keep.exists()
    await r.current.task
    assert r.get("new").status == "succeeded"


async def test_start_refused_while_a_leftover_container_survives(tmp_path, monkeypatch):
    docker_state(tmp_path, monkeypatch, [{"id": "stuck1", "run": "old", "node": "n1", "stuck": True}])
    r = make_runner(tmp_path, {"cpu-throughput": fake("ok")})
    with pytest.raises(Rejected) as e:
        await r.start(req("new"))
    assert e.value.status == 409 and "earlier run" in e.value.problem.message
    assert "docker rm -f stuck1" in e.value.problem.fix and r.current is None


async def test_late_created_container_is_removed_after_cancel(tmp_path, monkeypatch):
    """docker CLI killed mid-create: dockerd finishes creating the container after `rm -f` ran."""
    state = docker_state(tmp_path, monkeypatch, [])

    async def fn(job: Job, _p) -> None:
        job.containers.add(job.container_name())
        job.docker_killed = True  # as Job.run records when it had to signal a `docker run`
        await job.run([sys.executable, str(FAKE), "hang"])

    r = make_runner(tmp_path, {"cpu-throughput": fn}, late_container_s=1.5)
    await r.start(req("late1"))
    await wait_for(lambda: (tmp_path / "work" / "late1" / "pids").exists())
    r.cancel("late1")

    async def dockerd_finishes_create():
        await wait_for(
            lambda: ["rm", "-f", "sparkline-bench-late1"] in json.loads(state.read_text())["calls"]
        )
        add_docker_container(state, {"id": "created1", "run": "late1", "node": "n1"})

    await dockerd_finishes_create()
    await wait_for(lambda: r.current is None)
    st = json.loads(state.read_text())
    assert st["containers"] == [] and ["rm", "-f", "created1"] in st["calls"]
    assert r.get("late1").status == "cancelled"


async def test_terminate_reports_whether_it_signalled(tmp_path):
    r = make_runner(tmp_path, {})
    quick = await asyncio.create_subprocess_exec(sys.executable, "-c", "pass", start_new_session=True)
    await quick.wait()
    assert await r._terminate(quick) is False
    slow = await asyncio.create_subprocess_exec(
        sys.executable, "-c", "import time; time.sleep(60)", start_new_session=True
    )
    assert await r._terminate(slow) is True and slow.returncode is not None


async def test_double_cancel_during_grace_still_kills_and_finishes(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang"), "storage-fio": fake("ok")})
    await r.start(req("d1"))
    pids_file = tmp_path / "work" / "d1" / "pids"
    await wait_for(pids_file.exists)
    await wait_for(lambda: r.get("d1").ready)
    parent, child = (int(x) for x in pids_file.read_text().split())
    r.cancel("d1")
    await asyncio.sleep(0.1)  # inside the SIGTERM grace period (the payload ignores SIGTERM)
    r.cancel("d1")
    await wait_for(lambda: r.current is None)
    assert r.get("d1").status == "cancelled"
    await wait_for(lambda: not alive(parent) and not alive(child), 5)
    assert not (tmp_path / "work" / "d1").exists()
    await r.start(req("d2", "storage-fio"))  # the node is not wedged
    await r.current.task


async def test_cancel_during_cleanup_does_not_wedge_the_node(tmp_path):
    r = make_runner(tmp_path, {"cpu-throughput": fake("hang"), "storage-fio": fake("ok")})
    removing = asyncio.Event()

    async def slow_rm(name: str) -> None:
        removing.set()
        await asyncio.sleep(0.5)

    r._docker_rm = slow_rm  # type: ignore[method-assign]
    await r.start(req("w1"))
    await wait_for(lambda: (tmp_path / "work" / "w1" / "pids").exists())
    r.current.containers.add("sparkline-bench-w1")
    task = r.current.task
    r.cancel("w1")
    await asyncio.wait_for(removing.wait(), 10)
    r.cancel("w1")  # a no-op now
    task.cancel()  # and even a raw second cancellation lands in the cleanup harmlessly
    await wait_for(lambda: r.current is None)
    assert r.get("w1").status == "cancelled" and not (tmp_path / "work" / "w1").exists()
    await r.start(req("w2", "storage-fio"))
    await r.current.task
    assert r.get("w2").status == "succeeded"


async def test_terminate_cancelled_in_grace_period_still_sigkills(tmp_path):
    r = make_runner(tmp_path, {})
    code = (
        "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('up', flush=True); "
        "time.sleep(60)"
    )
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-c", code, start_new_session=True, stdout=asyncio.subprocess.PIPE
    )
    await proc.stdout.readline()
    r.kill_grace_s = 5
    t = asyncio.create_task(r._terminate(proc))
    await asyncio.sleep(0.2)
    t.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t
    await wait_for(lambda: not alive(proc.pid), 3)


# -----------------------------------------------------------------------------------------------------
# argv building (never a shell) per bench
# -----------------------------------------------------------------------------------------------------


def capture(job: Job, outputs=None):
    calls: list[dict] = []
    outs = list(outputs or [])

    async def run(argv, *, check=True, ready_port=None):
        calls.append({"argv": argv, "ready_port": ready_port})
        assert all(isinstance(a, str) for a in argv)
        return outs.pop(0) if outs else (0, [])

    job.run = run  # type: ignore[method-assign]
    return calls


def make_job(tmp_path, bench_id: str, params: dict | None = None, **rq) -> Job:
    r = make_runner(tmp_path)
    b = specs.REGISTRY[bench_id]
    gpu = probes.resolve_gpu("n1", r.info(), None) if b.gpu else None
    assert not isinstance(gpu, Problem)
    return Job(
        r, req(bench_id=bench_id, **rq), b, b.validate(params or {}), probes.Env(gids={"A": 3, "B": 5}), gpu
    )


def test_docker_argv(tmp_path):
    job = make_job(tmp_path, "nccl-allreduce", role="rank", rank=0, world_size=2)
    argv = job.docker_argv("nccl_allreduce.py", ["--rank", "0"], infiniband=True, env={"NCCL_IB_HCA": "x"})
    assert argv == [
        "docker",
        "run",
        "--rm",
        "--name",
        "sparkline-bench-r1",
        "--label",
        "sparkline.bench=r1",
        "--label",
        "sparkline.node=n1",
        "--gpus",
        "all",
        "--ipc=host",
        "--ulimit",
        "memlock=-1",
        "--network",
        "host",
        "--device",
        "/dev/infiniband",
        "-e",
        "PYTHONDONTWRITEBYTECODE=1",
        "-e",
        "NCCL_IB_HCA=x",
        "-v",
        f"{PAYLOAD_DIR}:/payloads:ro",
        "img:tag",
        "python3",
        "-u",
        "/payloads/nccl_allreduce.py",
        "--json",
        "--rank",
        "0",
    ]
    assert "--gpus" not in job.docker_argv("x.py", [], gpus=False)
    host = job.host_argv("cpu_throughput.py", ["--seconds", "1"])
    assert host[0] == sys.executable and host[2] == os.path.join(PAYLOAD_DIR, "cpu_throughput.py")


async def test_gpu_and_soak_and_mem_argv(tmp_path):
    job = make_job(
        tmp_path, "gpu-matmul", {"dtypes": ["bf16", "fp8"], "sizes": ["4096"], "fp8_scaling": "row"}
    )
    calls = capture(job)
    await jobs.gpu_matmul(job, job.params)
    argv = calls[0]["argv"]
    tail = argv[argv.index("/payloads/gpu_matmul.py") + 1 :]
    assert tail == [
        "--json",
        "--dtypes",
        "bf16,fp8",
        "--sizes",
        "4096",
        "--iterations",
        "50",
        "--warmup",
        "10",
        "--fp8-scaling",
        "row",
        "--device",
        "cuda",
    ]
    assert "--gpus" in argv
    job = make_job(tmp_path, "mem-bandwidth", {"side": "cpu"})
    calls = capture(job)
    await jobs.mem_bandwidth(job, job.params)
    argv = calls[0]["argv"]
    assert "--gpus" not in argv  # CPU side only needs no GPU
    assert argv[argv.index("--cores-perf") + 1] == "2" and argv[argv.index("--cores-eff") + 1] == "0,1"
    job = make_job(tmp_path, "cpu-throughput", {"seconds_per_test": 2})
    calls = capture(job)
    await jobs.cpu_throughput(job, job.params)
    argv = calls[0]["argv"]
    assert (
        argv[argv.index("--perf-label") + 1] == "Cortex-X925"
        and argv[argv.index("--all-cores") + 1] == "0,1,2"
    )


def workstation_sample(ts: float) -> Sample:
    gpus = [
        GpuSample(index=i, util=90, sm_mhz=1000.0 + 100 * i, temp_c=60.0 + i, power_w=200, throttle_mask=0)
        for i in (1, 2, 3, 0)
    ]
    return sample(ts).model_copy(update={"gpu": gpus})


def capturing(bench_id: str, seen: list[list[dict]]):
    async def fn(job: Job, p) -> None:
        seen.append(capture(job))
        await jobs.JOBS[bench_id](job, p)

    return fn


async def finish(r: BenchRunner, rq: BenchStartRequest):
    await r.start(rq)
    if r.current is not None and r.current.task is not None:
        await r.current.task
    return r.get(rq.run_id)


GPU_RUNS = [
    ("gpu-matmul", {}, {}),
    ("mem-bandwidth", {"side": "gpu"}, {}),
    ("mem-bandwidth", {"side": "both"}, {}),
    ("thermal-soak", {"minutes": 1}, {}),
    ("nccl-allreduce", {}, {"role": "rank", "rank": 0, "world_size": 2}),
    ("nccl-allreduce", {}, {"role": "rank", "rank": 1, "world_size": 2, "peer_ip": "10.0.8.2"}),
]


@pytest.mark.parametrize(("bench_id", "params", "role"), GPU_RUNS)
@pytest.mark.parametrize(
    ("info", "asked", "gpus"),
    [
        (workstation_info, 2, f"device={ws_uuid(2)}"),
        (workstation_info, None, f"device={ws_uuid(0)}"),
        (node_info, None, "all"),
    ],
    ids=["ws-chosen", "ws-default", "gb10"],
)
async def test_a_gpu_container_sees_the_chosen_gpu_on_a_workstation_and_every_gpu_on_gb10(
    tmp_path, bench_id, params, role, info, asked, gpus
):
    seen: list[list[dict]] = []
    r = make_runner(tmp_path, {bench_id: capturing(bench_id, seen)}, info=info)
    await finish(r, req(bench_id=bench_id, params=params, gpu_index=asked, **role))
    (call,) = seen[0]
    argv = call["argv"]
    assert argv.count("--gpus") == 1 and argv[argv.index("--gpus") + 1] == gpus


GPU_KEYS = {"gpu_index", "gpu_name", "gpu_uuid", "gpu_cc"}
GPU_SNAPSHOT = {"sm_mhz", "temp_c", "power_w", "throttle_mask", "util"}


async def test_the_cpu_side_of_mem_bandwidth_takes_no_gpu_on_a_workstation_whose_first_gpu_is_lost(tmp_path):
    seen: list[list[dict]] = []
    info = workstation_info({0: "NVML: Unknown Error"})
    r = make_runner(tmp_path, {"mem-bandwidth": capturing("mem-bandwidth", seen)}, info=lambda: info)
    md = (await finish(r, req(bench_id="mem-bandwidth", params={"side": "cpu"}))).metadata
    assert "--gpus" not in seen[0][0]["argv"]
    assert not GPU_KEYS & md.keys()


async def test_a_workstation_run_records_its_gpu_and_that_gpus_telemetry(tmp_path):
    r = make_runner(
        tmp_path,
        {"thermal-soak": fake("ok")},
        info=workstation_info,
        latest=lambda: workstation_sample(time.time()),
    )
    md = (await finish(r, req(bench_id="thermal-soak", gpu_index=2))).metadata
    assert (md["gpu_index"], md["gpu_uuid"], md["gpu_name"]) == (2, ws_uuid(2), RTX)
    assert md["start"]["sm_mhz"] == md["end"]["sm_mhz"] == 1200.0


async def test_only_a_gpu_benchmark_on_a_node_with_a_choice_records_gpu_index(tmp_path):
    gb10 = make_runner(tmp_path, {"thermal-soak": fake("ok")})
    assert "gpu_index" not in (await finish(gb10, req(bench_id="thermal-soak"))).metadata
    ws = make_runner(tmp_path, {"cpu-throughput": fake("ok")}, info=workstation_info)
    assert "gpu_index" not in (await finish(ws, req(bench_id="cpu-throughput"))).metadata


NO_GPU_RUNS = [
    ("cpu-throughput", {}),
    ("mem-bandwidth", {"side": "cpu"}),
    ("storage-fio", {}),
    ("llm-inference", {}),
]


@pytest.mark.parametrize(("bench_id", "params"), NO_GPU_RUNS)
async def test_a_run_on_no_gpu_of_a_multi_gpu_node_records_no_single_gpu(tmp_path, bench_id, params):
    r = make_runner(
        tmp_path,
        {bench_id: fake("ok")},
        info=workstation_info,
        latest=lambda: workstation_sample(time.time()),
    )
    md = (await finish(r, req(bench_id=bench_id, params=params))).metadata
    assert not GPU_KEYS & md.keys()
    assert md["start"] and not GPU_SNAPSHOT & (md["start"].keys() | md["end"].keys())


@pytest.mark.parametrize(("bench_id", "params"), NO_GPU_RUNS)
async def test_a_run_on_no_gpu_of_a_gb10_still_records_its_gpu(tmp_path, bench_id, params):
    r = make_runner(tmp_path, {bench_id: fake("ok")}, latest=lambda: sample(time.time()))
    md = (await finish(r, req(bench_id=bench_id, params=params))).metadata
    assert (md["gpu_name"], md["gpu_uuid"], md["gpu_cc"]) == ("NVIDIA GB10", "GPU-abc", None)
    assert md["start"]["sm_mhz"] == md["end"]["sm_mhz"] == 2000.0 and "gpu_index" not in md


async def test_start_refuses_a_gpu_the_benchmark_cannot_run_on(tmp_path):
    r = make_runner(tmp_path, {**jobs.JOBS}, info=lambda: workstation_info({2: "NVML: Unknown Error"}))
    cases = [
        (req(bench_id="gpu-matmul", gpu_index=9), "GPU 9 is not a GPU of n1"),
        (req(bench_id="thermal-soak", gpu_index=2), "GPU 2 on n1 is not responding"),
        (req(bench_id="cpu-throughput", gpu_index=0), "CPU throughput by core type does not run on a GPU"),
        (
            req(bench_id="mem-bandwidth", params={"side": "cpu"}, gpu_index=1),
            "Unified memory bandwidth measured from the CPU uses no GPU",
        ),
    ]
    for rq, msg in cases:
        with pytest.raises(Rejected) as e:
            await r.start(rq)
        assert (e.value.status, e.value.problem.message) == (422, msg), rq
    amd = make_runner(tmp_path, {**jobs.JOBS}, info=amd_info)
    with pytest.raises(Rejected) as e:
        await amd.start(req(bench_id="gpu-matmul"))
    assert (e.value.status, e.value.problem.message) == (422, "GPU benchmarks need an NVIDIA GPU")
    assert r.current is None and amd.current is None


async def test_a_gpu_choice_for_a_run_without_one_is_refused_before_busy(tmp_path):
    fns = {"cpu-throughput": fake("hang"), "storage-fio": fake("ok"), "mem-bandwidth": fake("ok")}
    r = make_runner(tmp_path, fns, info=workstation_info)
    await r.start(req("a"))
    for rq in (
        req("b", "storage-fio", gpu_index=0),
        req("c", "mem-bandwidth", params={"side": "cpu"}, gpu_index=0),
    ):
        with pytest.raises(Rejected) as e:
            await r.start(rq)
        assert e.value.status == 422 and "GPU" in e.value.problem.message, rq
    r.cancel("a")
    await wait_for(lambda: r.current is None)


async def test_a_thermal_soak_on_gpu_2_records_and_summarises_gpu_2(tmp_path, monkeypatch):
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.3
        return workstation_sample(t[0])

    async def soak(job: Job, p) -> None:
        async def run(argv, **_kw):
            job.handle({"gauge": {"tflops": 90.0}})
            await asyncio.sleep(1.2)
            return 0, []

        monkeypatch.setattr(job, "run", run)
        await jobs.thermal_soak(job, p)

    r = make_runner(tmp_path, {"thermal-soak": soak}, info=workstation_info, latest=latest)
    st = await finish(r, req(bench_id="thermal-soak", params={"minutes": 1}, gpu_index=2))
    assert st.status == "succeeded", st.error
    assert set(st.series["gpu2.sm_mhz"]) == {1200.0} and not any(k.startswith("gpu0.") for k in st.series)
    res = {x.metric: x for x in st.results}
    assert (res["sm_mhz_mean"].value, res["temp_max_c"].value) == (1200.0, 62.0)


async def test_off_gb10_a_run_estimated_from_gb10_rates_reports_no_estimate(tmp_path):
    est = specs.est_storage(specs.StorageParams())
    gb10 = make_runner(tmp_path, {"storage-fio": fake("ok")})
    md = (await finish(gb10, req(bench_id="storage-fio"))).metadata
    assert (md["est_duration_s"], md["timeout_s"]) == (round(est, 1), est * 3 + 120)
    ws = make_runner(tmp_path, {"storage-fio": fake("ok"), "thermal-soak": fake("ok")}, info=workstation_info)
    md = (await finish(ws, req(bench_id="storage-fio"))).metadata
    guard = est * 3 + 120
    assert "est_duration_s" in md and md["est_duration_s"] is None and md["timeout_s"] == guard * 2
    soak = (await finish(ws, req("t", "thermal-soak", params={"minutes": 1}))).metadata
    assert soak["est_duration_s"] == round(specs.est_soak(specs.ThermalSoakParams(minutes=1)), 1)


async def test_a_timeout_names_the_estimate_only_where_it_holds(tmp_path, monkeypatch):
    monkeypatch.setattr(specs.Estimate, "timeout_s", property(lambda self: 0.5))
    for info, named in ((node_info, True), (workstation_info, False)):
        r = make_runner(tmp_path, {"storage-fio": fake("hang")}, info=info)
        st = await finish(r, req(bench_id="storage-fio"))
        assert st.status == "failed" and "timed out" in st.error.message
        assert ("(estimate" in st.error.cause) == named, st.error.cause


async def test_nccl_job_env_and_roles(tmp_path):
    job = make_job(tmp_path, "nccl-allreduce", {"max_size_mib": "16"}, role="rank", rank=0, world_size=2)
    job.env = probes.Env(gids={"A": 4, "B": 3})  # spark2's real layout: the rails differ
    calls = capture(job)
    await jobs.nccl_allreduce(job, job.params)
    argv = calls[0]["argv"]
    assert (
        "NCCL_IB_HCA=rocep1s0f1,roceP2p1s0f1" in argv
        and "NCCL_SOCKET_IFNAME=enp1s0f1np1,enP2p1s0f1np1" in argv
    )
    assert not any(a.startswith("NCCL_IB_GID_INDEX=") for a in argv)  # one index cannot fit both rails
    assert "NCCL_IB_ROCE_VERSION_NUM=2" in argv and "NCCL_IB_ADDR_FAMILY=AF_INET" in argv
    assert "/dev/infiniband" in argv
    job.env = probes.Env(gids={"A": 3, "B": 3})  # spark1: the same index on both rails
    calls = capture(job)
    await jobs.nccl_allreduce(job, job.params)
    assert "NCCL_IB_GID_INDEX=3" in calls[0]["argv"]
    assert argv[argv.index("--master") + 1] == "10.0.8.1"  # rank 0 without peer_ip: its own rail A
    assert argv[argv.index("--port") + 1] == str(jobs.NCCL_DEFAULT_PORT)
    assert argv[argv.index("--max-bytes") + 1] == str(16 * 2**20)
    assert job.expect_results
    job = make_job(
        tmp_path,
        "nccl-allreduce",
        {"rails": "B"},
        role="rank",
        rank=1,
        world_size=2,
        peer_ip="10.0.8.1",
        peer_port=29600,
    )
    calls = capture(job)
    await jobs.nccl_allreduce(job, job.params)
    argv = calls[0]["argv"]
    assert "NCCL_IB_HCA=roceP2p1s0f1" in argv and argv[argv.index("--port") + 1] == "29600"
    assert "NCCL_IB_GID_INDEX=5" in argv  # a single rail: its own index
    assert not job.expect_results


async def test_rdma_server_and_client(tmp_path):
    bw = (FIX / "perftest_write_bw_client.txt").read_text().splitlines()
    lat = (FIX / "perftest_write_lat_client.txt").read_text().splitlines()
    srv = make_job(tmp_path, "rdma-bw-lat", {"rail": "B", "duration_s": 3}, role="server")
    calls = capture(srv, [(0, bw), (0, lat)])
    await jobs.rdma_bw_lat(srv, srv.params)
    assert calls[0]["argv"] == [
        "ib_write_bw",
        "-d",
        "roceP2p1s0f1",
        "-x",
        "5",
        "-F",
        "-p",
        "18515",
        "--report_gbits",
        "-D",
        "3",
        "-s",
        "65536",
    ]
    assert calls[0]["ready_port"] == 18515
    assert calls[1]["argv"][:1] == ["ib_write_lat"] and "-n" in calls[1]["argv"]
    assert srv.state.results == [] and not srv.expect_results

    cli = make_job(tmp_path, "rdma-bw-lat", {}, role="client", peer_ip="10.0.8.2", peer_node="spark2")
    calls = capture(cli, [(1, ["Couldn't connect to 10.0.8.2:18515"]), (0, bw), (0, lat)])
    await jobs.rdma_bw_lat(cli, cli.params)
    assert len(calls) == 3  # retried the first connection
    assert calls[1]["argv"][-1] == "10.0.8.2" and calls[1]["argv"][:5] == [
        "ib_write_bw",
        "-d",
        "rocep1s0f1",
        "-x",
        "3",
    ]
    res = {x.metric: x for x in cli.state.results}
    assert res["rdma_write_bw"].value == 108.93 and res["rdma_write_bw"].unit == "Gb/s"
    assert res["rdma_write_lat"].value == 1.46 and res["rdma_write_lat"].better == "lower"
    assert res["rdma_write_lat_p99"].value == 1.96
    assert res["rdma_write_bw"].extras["peer"] == "spark2"
    assert "peak" not in res["rdma_write_bw"].extras and res["rdma_write_bw"].extras["msg_rate_mpps"] > 0


async def test_rdma_rail_without_gid_fails(tmp_path):
    job = make_job(tmp_path, "rdma-bw-lat", {"rail": "A"}, role="server")
    job.env = probes.Env(gids={"A": None})
    with pytest.raises(jobs.BenchError) as e:
        await jobs.rdma_bw_lat(job, job.params)
    assert e.value.problem.message == "Rail A is not usable on n1"


async def test_rdma_and_nccl_pick_rails_when_relabelled(tmp_path):
    srv = make_job(tmp_path, "rdma-bw-lat", {"rail": "A", "duration_s": 3}, role="server")
    srv.info.net[0].label, srv.info.net[1].label = "Interconnect B", "fast link"
    calls = capture(srv)
    await jobs.rdma_bw_lat(srv, srv.params)
    assert calls[0]["argv"][:5] == ["ib_write_bw", "-d", "rocep1s0f1", "-x", "3"]
    rank = make_job(tmp_path, "nccl-allreduce", {"rails": "both"}, role="rank", rank=0, world_size=2)
    for n in rank.info.net:
        n.label = n.name
    calls = capture(rank)
    await jobs.nccl_allreduce(rank, rank.params)
    argv = calls[0]["argv"]
    assert (
        "NCCL_SOCKET_IFNAME=enp1s0f1np1,enP2p1s0f1np1" in argv
        and "NCCL_IB_HCA=rocep1s0f1,roceP2p1s0f1" in argv
    )
    assert argv[argv.index("--master") + 1] == "10.0.8.1"


def _spare(name: str, rdma: str) -> NetIfInfo:
    return NetIfInfo(name=name, role="interconnect", label="Interconnect port (no cable)", rdma_device=rdma)


def test_probe_keys_gids_by_rail_when_relabelled(tmp_path, monkeypatch):
    info = node_info()
    info.net[2:2] = [_spare("enP2p1s0f0np0", "roceP2p1s0f0"), _spare("enp1s0f0np0", "rocep1s0f0")]
    for n in info.net:
        n.label = n.name
    gids = {"rocep1s0f1": 3, "roceP2p1s0f1": 5}
    monkeypatch.setattr(probes, "roce_v2_ipv4_gid", lambda dev: gids.get(dev))
    env = probes.probe(info, "img:tag", str(tmp_path / "work"), str(tmp_path / "no-docker.sock"))
    assert env.gids == {"A": 3, "B": 5} and env.rdma is None


def test_probe_rdma_problems_name_no_vendor(tmp_path, monkeypatch):
    info = node_info()
    monkeypatch.setattr(probes, "roce_v2_ipv4_gid", lambda dev: None)
    env = probes.probe(info, "img:tag", str(tmp_path / "work"), str(tmp_path / "no-docker.sock"))
    no_gid = env.rdma
    assert no_gid is not None and no_gid.message == "No RoCE v2 IPv4 GID on n1"
    assert "cabling" in no_gid.fix and "IPv4 addresses" in no_gid.fix
    info.net[:2] = [_spare("enp1s0f0np0", "rocep1s0f0"), _spare("enP2p1s0f0np0", "roceP2p1s0f0")]
    env = probes.probe(info, "img:tag", str(tmp_path / "work"), str(tmp_path / "no-docker.sock"))
    no_rdma = env.rdma
    assert no_rdma is not None and no_rdma.message == "No interconnect with RDMA on n1"
    assert all("ConnectX" not in p.message + p.cause + p.fix for p in (no_gid, no_rdma))


async def test_storage_uses_fio_when_installed(tmp_path):
    job = make_job(tmp_path, "storage-fio", {"size_mib": 64, "threads": 8})
    job.env = probes.Env(fio="/usr/bin/fio")
    calls = capture(job, [(0, (FIX / "fio_3.36.json").read_text().splitlines())])
    await jobs.storage(job, job.params)
    argv = calls[0]["argv"]
    assert argv[0] == "/usr/bin/fio" and "--direct=1" in argv and "--output-format=json" in argv
    assert f"--filename={job.dir / 'sparkline-io.test'}" in argv and "--size=64M" in argv
    assert argv.count("--stonewall") == 4 and "--numjobs=8" in argv
    res = {x.metric: x for x in job.state.results}
    assert res["rand_read_iops"].value == 230400.0 and res["rand_read_iops"].extras["method"] == "fio"
    assert res["seq_write_p99_us"].better == "lower"


async def test_storage_refuses_test_file_without_free_space_margin(tmp_path, monkeypatch):
    """Needs the file plus 10 % plus 1 GiB free in the work dir; refuses before any I/O otherwise."""
    gib = 2**30
    free = [0]
    monkeypatch.setattr(jobs.shutil, "disk_usage", lambda p: types.SimpleNamespace(free=free[0]))
    job = make_job(tmp_path, "storage-fio", {"size_mib": 4096})
    calls = capture(job)
    free[0] = math.ceil(4 * gib * 1.1 + gib) - 1
    with pytest.raises(jobs.BenchError) as e:
        await jobs.storage(job, job.params)
    assert e.value.problem.message == "Not enough free space for a 4096 MiB test file on n1"
    assert "5.4 GiB free in" in e.value.problem.cause and calls == []
    assert not (job.dir / "sparkline-io.test").exists()
    free[0] += 1
    await jobs.storage(job, job.params)
    argv = calls[0]["argv"]
    assert len(calls) == 1 and argv[argv.index("--size-mib") + 1] == "4096"


def test_fio_argv_subset(tmp_path):
    p = specs.StorageParams(profiles=["rand_read"], runtime_s=1.5)
    argv = jobs.fio_argv("fio", "/w/f", p)
    assert "--name=rand_read" in argv and "--name=seq_write" not in argv and "--runtime=1500ms" in argv


async def test_soak_results():
    job = make_job(Path("/nonexistent"), "thermal-soak")
    s = {
        "gpu0.sm_mhz": [3000.0, 2900.0, 2800.0, 2900.0],
        "gpu0.temp_c": [60.0, 70.0, 80.0, 82.0],
        "gpu0.throttle_mask": [0.0, 4.0, 4.0 + 32.0, 1.0],  # idle (0x1) does not count as throttled
    }
    jobs.soak_results(job, s)
    res = {x.metric: x for x in job.state.results}
    assert res["sm_mhz_mean"].value == 2900.0 and res["sm_mhz_min"].value == 2800.0
    assert res["temp_max_c"].value == 82.0
    assert res["throttled_pct"].value == 25.0  # thermal only; the power cap is reported on its own
    assert res["power_capped_pct"].value == 50.0
    assert res["throttled_pct"].extras["by_reason"] == {
        "sw_power_cap": {"title": "Power cap", "pct": 50.0},
        "sw_thermal": {"title": "Thermal limit", "pct": 25.0},
    }
    assert 0 < res["sm_clock_cv_pct"].value < 5 and res["sm_clock_cv_pct"].better == "lower"


async def test_thermal_soak_records_telemetry(tmp_path):
    """The runner samples its own telemetry into series while the (fake) payload runs."""
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.3
        return sample(t[0], sm=2500.0, mask=4)

    async def fake_soak(job: Job, p) -> None:
        async def payload():
            await asyncio.sleep(1.0)

        await jobs._with_sampling(
            job, payload(), lambda s: job.append_series({"gpu0.sm_mhz": [s.gpu[0].sm_mhz]})
        )

    r = make_runner(tmp_path, {"thermal-soak": fake_soak}, latest=latest)
    await r.start(req(bench_id="thermal-soak"))
    await r.current.task
    st = r.get("r1")
    assert len(st.series["gpu0.sm_mhz"]) >= 3  # ~4 samples per second here


async def test_thermal_soak_aligns_payload_tflops_with_samples(tmp_path):
    """Payload TFLOPS arrive as a gauge; the soak records it with each sample, from the first gauge on."""
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.3
        return sample(t[0], sm=2500.0)

    job = make_job(tmp_path, "thermal-soak", {"minutes": 1})
    job.runner.latest = latest

    async def fake_run(argv, **_kw):
        await asyncio.sleep(0.6)  # container start-up: no load yet, nothing recorded
        job.handle({"gauge": {"tflops": 90.5}})
        await asyncio.sleep(1.0)
        job.handle({"gauge": {"tflops": "bad"}})  # ignored
        return 0, []

    job.run = fake_run
    await jobs.thermal_soak(job, job.params)
    s = job.state.series
    assert s["tflops"] and set(s["tflops"]) == {90.5}
    assert len(s["tflops"]) == len(s["t"]) == len(s["gpu0.sm_mhz"]) and "tflops_t" not in s
    assert {x.metric for x in job.state.results} >= {"sm_mhz_mean", "temp_max_c"}


async def test_thermal_soak_gauges_flow_through_the_real_pipeline(tmp_path, monkeypatch):
    """Gauge lines from a real subprocess go through Job.run's parser into the soak series and results."""
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.3
        return sample(t[0], sm=2500.0, mask=4)

    r = make_runner(tmp_path, latest=latest)
    r.jobs = {"thermal-soak": jobs.thermal_soak}
    monkeypatch.setattr(Job, "docker_argv", lambda self, *a, **k: [sys.executable, str(FAKE), "soak"])
    await r.start(req(bench_id="thermal-soak", params={"minutes": 1}))
    await r.current.task
    st = r.get("r1")
    assert st.status == "succeeded", st.error
    assert set(st.series["tflops"]) <= {91.0, 92.5} and len(st.series["tflops"]) >= 3
    res = {x.metric: x for x in st.results}
    assert {"sm_mhz_mean", "temp_max_c", "throttled_pct", "power_capped_pct", "tflops_first"} <= set(res)
    assert res["throttled_pct"].value == 0.0  # power capping alone is not throttling
    assert res["power_capped_pct"].value == 100.0
    assert not any(x.extras.get("smoke") for x in st.results)


async def test_cpu_smoke_mode_flags_every_result_smoke(tmp_path):
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.3
        return sample(t[0])

    async def soak(job: Job, p) -> None:
        job.handle({"result": {"metric": "tflops_first", "label": "T", "value": 1.0, "unit": "TFLOPS"}})
        jobs.soak_results(
            job, {"gpu0.sm_mhz": [1200.0, 1210.0], "gpu0.temp_c": [40.0, 41.0], "gpu0.throttle_mask": [0, 0]}
        )

    r = make_runner(tmp_path, {"thermal-soak": soak, "cpu-throughput": fake("ok")}, payload_device="cpu")
    await r.start(req(bench_id="thermal-soak"))
    await r.current.task
    assert all(x.extras.get("smoke") is True for x in r.get("r1").results)
    await r.start(req("r2"))  # cpu-throughput always runs on the CPU: a real measurement, not smoke
    await r.current.task
    assert not any(x.extras.get("smoke") for x in r.get("r2").results)


# -----------------------------------------------------------------------------------------------------
# Payload protocol: live snapshot and detail
# -----------------------------------------------------------------------------------------------------


async def test_live_replaces_detail_merges_and_both_publish_coalesced(tmp_path):
    job = make_job(tmp_path, "llm-inference")
    msgs: list[str] = []
    job.runner.publish = msgs.append
    job.handle({"live": {"done": 1, "streams": [{"slot": 0}]}})  # the first change publishes at once
    job.handle({"live": {"done": 2}})  # replaced wholesale, never merged
    job.handle({"detail": {"llm": {"levels": [1]}, "keep": True}})
    job.handle({"detail": {"llm": {"levels": [1, 2]}}})  # top-level keys replace; the others stay
    assert job.state.live == {"done": 2}
    assert job.state.detail == {"llm": {"levels": [1, 2]}, "keep": True}
    assert len(msgs) == 1  # the rest waits for the next publish slot
    await wait_for(lambda: len(msgs) == 2)
    run = json.loads(msgs[-1])["run"]
    assert run["live"] == {"done": 2} and run["detail"] == {"llm": {"levels": [1, 2]}, "keep": True}


async def test_oversized_live_and_detail_are_dropped_and_logged_once(tmp_path):
    job = make_job(tmp_path, "llm-inference")
    fits = {"t": "x" * (runner_mod.LIVE_MAX_BYTES - len('{"t":""}'))}  # exactly the limit as compact JSON
    job.handle({"live": fits})
    for _ in range(3):
        job.handle({"live": {"t": "x" * runner_mod.LIVE_MAX_BYTES}})
    assert job.state.live == fits  # the last snapshot that fitted stays
    half = "x" * (runner_mod.DETAIL_MAX_BYTES // 2)
    job.handle({"detail": {"a": half}})
    for _ in range(3):
        job.handle({"detail": {"b": half}})  # the total would pass 1 MiB: the whole update is dropped
    assert list(job.state.detail) == ["a"]
    job.handle({"detail": {"a": "small", "b": half}})  # replacing a key frees its share
    assert job.state.detail == {"a": "small", "b": half}
    assert job.state.log_tail == ["live snapshot too large, dropped", "detail too large, dropped"]


async def test_live_and_detail_must_be_json_objects_of_limited_depth(tmp_path):
    """Anything else is ignored with one log line per mistake and job; the job carries on."""

    def nested(n: int) -> dict:
        return json.loads('{"a":' * n + "1" + "}" * n)

    job = make_job(tmp_path, "llm-inference")
    job.handle({"live": {"ok": 1}, "detail": {"ok": 1}})
    for bad in (None, [1, 2], "text", 3, nested(runner_mod.JSON_MAX_DEPTH + 1)):
        for _ in range(2):
            job.handle({"live": bad, "detail": bad})
    assert job.state.live == {"ok": 1} and job.state.detail == {"ok": 1}
    assert job.state.log_tail == [
        "live snapshot is not a JSON object, ignored",
        "detail is not a JSON object, ignored",
        "live snapshot nested too deeply, dropped",
        "detail nested too deeply, dropped",
    ]
    job.handle({"live": nested(runner_mod.JSON_MAX_DEPTH)})  # at the limit: kept
    assert job.state.live == nested(runner_mod.JSON_MAX_DEPTH)


async def test_benchlib_live_and_detail_helpers_speak_the_protocol(tmp_path, monkeypatch, capsys):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import benchlib

    benchlib.live({"kind": "llm-streams", "tok_s": None})
    benchlib.detail(llm={"levels": [1]}, scenarios=[])
    msgs = [parse_json_line(ln) for ln in capsys.readouterr().out.splitlines()]
    assert msgs == [
        {"live": {"kind": "llm-streams", "tok_s": None}},
        {"detail": {"llm": {"levels": [1]}, "scenarios": []}},
    ]
    job = make_job(tmp_path, "llm-inference")
    for m in msgs:
        job.handle(m)
    assert job.state.live == {"kind": "llm-streams", "tok_s": None}
    assert job.state.detail == {"llm": {"levels": [1]}, "scenarios": []}


# -----------------------------------------------------------------------------------------------------
# Host payloads (tiny real runs)
# -----------------------------------------------------------------------------------------------------


def run_payload(script: str, *args: str, cwd=None, timeout=30) -> list[dict]:
    out = subprocess.run(
        [sys.executable, "-u", os.path.join(PAYLOAD_DIR, script), "--json", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        cwd=cwd,
    )
    assert out.returncode == 0, out.stdout[-2000:] + out.stderr[-2000:]
    return [json.loads(ln) for ln in out.stdout.splitlines() if ln.startswith("{")]


def test_cpu_throughput_payload():
    msgs = run_payload("cpu_throughput.py", "--seconds", "0.2", "--perf-cores", "0", "--eff-cores", "1")
    res = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert set(res) == {
        "single_perf_mbps",
        "single_eff_mbps",
        "multi_perf_mbps",
        "multi_eff_mbps",
        "multi_all_mbps",
    }
    assert all(r["value"] > 0 and r["unit"] == "MB/s" for r in res.values())
    assert msgs[-1] == {"progress": 1.0, "phase": "Done"}
    # Without core models the labels still say which kind of core, without repeating it.
    assert res["single_perf_mbps"]["label"] == "Single performance core"
    assert res["multi_eff_mbps"]["label"] == "All 1 efficiency cores"


ZLIB_FAULTS = """
import resource, sys, zlib
import cpu_throughput as c
kept = c.keep_heap() if sys.argv[1] == "keep" else False
zlib.compress(c.BUF, 1)
f0 = resource.getrusage(resource.RUSAGE_SELF).ru_minflt
for _ in range(200):
    zlib.compress(c.BUF, 1)
print(kept, resource.getrusage(resource.RUSAGE_SELF).ru_minflt - f0)
"""


def test_cpu_throughput_keeps_heap_so_zlib_does_not_page_fault():
    """Real hardware: with glibc trimming, each compress re-faulted its deflate state (~43 faults per call,
    15-20 % of the run in the kernel, and the main source of the spark1/spark2 difference)."""
    out = {}
    for mode in ("keep", "default"):
        r = subprocess.run(
            [sys.executable, "-c", ZLIB_FAULTS, mode],
            capture_output=True,
            text=True,
            timeout=30,
            env={
                **{k: v for k, v in os.environ.items() if not k.startswith("MALLOC_")},
                "PYTHONPATH": PAYLOAD_DIR,
            },
        )
        assert r.returncode == 0, r.stderr
        kept, faults = r.stdout.split()
        out[mode] = (kept, int(faults))
    if out["keep"][0] != "True":
        pytest.skip("not glibc (no mallopt)")
    assert out["keep"][1] < 100  # was ~8600 for 200 calls
    assert out["default"][1] > 10 * max(1, out["keep"][1])  # the fault storm this guards against is real here


def test_cpu_throughput_payload_labels_name_kind_and_model():
    msgs = run_payload(
        "cpu_throughput.py",
        *("--seconds", "0.1", "--perf-cores", "1", "--eff-cores", "0", "--all-cores", "0,1"),
        *("--perf-label", "Cortex-X925", "--eff-label", "Cortex-A725"),
    )
    labels = {m["result"]["metric"]: m["result"]["label"] for m in msgs if "result" in m}
    assert labels == {
        "single_perf_mbps": "Single performance core (Cortex-X925)",
        "single_eff_mbps": "Single efficiency core (Cortex-A725)",
        "multi_perf_mbps": "All 1 performance cores (Cortex-X925)",
        "multi_eff_mbps": "All 1 efficiency cores (Cortex-A725)",
        "multi_all_mbps": "All 2 cores (1 performance + 1 efficiency)",
    }


FAKE_TORCH = """
import time
bfloat16 = "bf16"
_calls = [0]
class cuda:
    is_available = staticmethod(lambda: True)
    synchronize = staticmethod(lambda: None)
    get_device_name = staticmethod(lambda i: "fake")
def randn(*a, **k): return None
def empty(*a, **k): return None
def mm(x, y, out=None):
    _calls[0] += 1
    time.sleep(0.6 if _calls[0] == 1 else 0.004)  # cold first call (cuBLAS set-up), then 4 ms per GEMM
"""


def test_thermal_soak_payload_tflops_use_the_timed_batch(tmp_path):
    """TFLOPS come from the batch that was timed; the cold first call and sizing windows are not recorded."""
    (tmp_path / "torch.py").write_text(FAKE_TORCH)
    out = subprocess.run(
        [sys.executable, "-u", os.path.join(PAYLOAD_DIR, "thermal_soak.py"), "--json", "--seconds", "2.5"],
        capture_output=True,
        text=True,
        timeout=30,
        env={**os.environ, "PYTHONPATH": f"{tmp_path}{os.pathsep}{PAYLOAD_DIR}"},
    )
    assert out.returncode == 0, out.stdout[-2000:] + out.stderr[-2000:]
    msgs = [json.loads(ln) for ln in out.stdout.splitlines() if ln.startswith("{")]
    true_tf = 2 * 8192**3 / 0.004 / 1e12  # upper bound: sleep() never returns early
    gauges = [m["gauge"]["tflops"] for m in msgs if "gauge" in m]
    assert gauges and all(0.6 * true_tf < g <= true_tf for g in gauges), (true_tf, gauges)
    res = {m["result"]["metric"]: m["result"]["value"] for m in msgs if "result" in m}
    assert res["tflops_first"] <= true_tf and abs(res["tflops_change_pct"]) < 15


def test_mem_bw_broken_barrier_does_not_swallow_worker_exit(monkeypatch):
    """Run the worker inline to observe an interrupt while the end barrier is broken."""

    class StopWorker(BaseException):
        pass

    class Tensor:
        def copy_(self, source):
            raise StopWorker()

    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    monkeypatch.setitem(
        sys.modules,
        "torch",
        types.SimpleNamespace(
            set_num_threads=lambda n: None, ones=lambda n: Tensor(), full=lambda s, v: Tensor()
        ),
    )
    spec = importlib.util.spec_from_file_location(
        "mem_bw_interrupted", os.path.join(PAYLOAD_DIR, "mem_bw.py")
    )
    assert spec and spec.loader
    mem_bw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mem_bw)
    monkeypatch.setattr(mem_bw, "os", types.SimpleNamespace(sched_setaffinity=lambda *_: None))
    end = threading.Barrier(1)
    end.abort()
    workers = []

    def run_worker():
        target, args = workers[0]
        target(*args)

    def thread(*, target, args, daemon):
        workers.append((target, args))
        return types.SimpleNamespace(start=lambda: None)

    starts = iter([run_worker, lambda: None])
    start = types.SimpleNamespace(wait=lambda: next(starts)())
    barriers = iter([start, end])
    mem_bw.threading = types.SimpleNamespace(Barrier=lambda _: next(barriers), Thread=thread)
    with pytest.raises(StopWorker):
        mem_bw.cpu_side([0], 1, 1)


def test_mem_bw_cpu_clock_starts_before_workers_are_released(monkeypatch):
    """Released workers race the timing thread for the GIL; a pass already under way must still be timed.

    Fake ops hold the GIL for OP_S each (no overlap possible) and workers reach the start barrier last, so a
    clock read after the release misses at least one whole op (that bug reported 2x here, +30 % on GB10).
    """
    op_s, cores = 0.01, sorted(os.sched_getaffinity(0))[:1] * 2

    def op(*_a, **_k) -> None:
        t = time.perf_counter()
        while time.perf_counter() - t < op_s:  # busy: keeps the GIL (switch interval raised below)
            pass

    class Tensor:
        copy_ = staticmethod(op)

    fake_torch = types.SimpleNamespace(
        set_num_threads=lambda n: None, ones=lambda n: Tensor(), full=lambda s, v: Tensor(), add=op
    )

    class WorkersLast(threading.Barrier):
        def wait(self, timeout=None):
            if threading.current_thread() is not threading.main_thread():
                time.sleep(0.005)
            return super().wait(timeout)

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    spec = importlib.util.spec_from_file_location("mem_bw_under_test", os.path.join(PAYLOAD_DIR, "mem_bw.py"))
    assert spec and spec.loader
    mem_bw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mem_bw)
    fake_threading = types.SimpleNamespace(Thread=threading.Thread, Barrier=WorkersLast)
    monkeypatch.setattr(mem_bw, "threading", fake_threading)
    old = sys.getswitchinterval()
    sys.setswitchinterval(1.0)
    try:
        out = mem_bw.cpu_side(cores, 1, 2)
    finally:
        sys.setswitchinterval(old)
    per = 2**20 // 4 // len(cores)
    for name, k in (("copy", 2), ("triad", 3)):
        bound = k * per * 4 * len(cores) / (len(cores) * op_s) / 1e9  # ops run one after another
        assert out[name] <= bound, (name, out[name], bound)


# torch 2.13 (nv26.07) on sm_121 rejecting MXFP4 scales: the first line alone does not say why.
_SCALED_MM_ERR = (
    "Invalid scaling configuration.\n"
    "- For TensorWise scaling, a and b should be float8, scales should be float and singletons.\n"
    "- For BlockWise 1x16 scaling, a and b should be float4 (packed 2x), scales should be float8_e4m3fn.\n"
    "Got a.dtype()=Float4_e2m1fn_x2, scale_a.dtype()=Float8_e8m0fnu, b.dtype()=Float4_e2m1fn_x2"
)


def _gpu_matmul_payload(monkeypatch, accepts: set[str]):
    """gpu_matmul.py on a fake torch whose _scaled_mm accepts only FP4 scales of the given dtypes."""

    class T:
        def __init__(self, dtype: str = "") -> None:
            self.dtype = dtype

        def view(self, dtype: str) -> T:
            return T(dtype)

        to = view

        def t(self) -> T:
            return self

    def scaled_mm(a, b, sa, sb, out_dtype=None):
        if sa.dtype not in accepts:
            raise RuntimeError(_SCALED_MM_ERR)

    names = ("float4_e2m1fn_x2", "float8_e4m3fn", "float8_e8m0fnu", "uint8", "bfloat16")
    torch = types.SimpleNamespace(
        __version__="fake",
        randint=lambda *a, **k: T(),
        ones=lambda *a, **k: T(),
        _scaled_mm=scaled_mm,
        cuda=types.SimpleNamespace(synchronize=lambda: None),
        **{n: n for n in names},
    )
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    path = os.path.join(PAYLOAD_DIR, "gpu_matmul.py")
    spec = importlib.util.spec_from_file_location("gpu_matmul_under_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_gpu_matmul_fp4_names_the_format_that_ran(monkeypatch):
    mod = _gpu_matmul_payload(monkeypatch, {"float8_e4m3fn"})
    _, extras = mod.operands("fp4", 256, "cuda", "tensor")
    assert extras == {"format": "nvfp4", "scale_block": 16, "scale_dtype": "float8_e4m3fn"}
    mod = _gpu_matmul_payload(monkeypatch, {"float8_e8m0fnu"})  # NVFP4 refused, MXFP4 runs
    assert mod.operands("fp4", 256, "cuda", "tensor")[1]["format"] == "mxfp4"


def test_gpu_matmul_fp4_unsupported_reason_keeps_the_float4_lines(monkeypatch):
    mod = _gpu_matmul_payload(monkeypatch, set())
    with pytest.raises(mod.Unsupported) as e:
        mod.operands("fp4", 256, "cuda", "tensor")
    msg = str(e.value)
    assert "\n" not in msg and msg.count("Invalid scaling configuration.") == 2
    assert "BlockWise 1x16 scaling, a and b should be float4" in msg and "Got a.dtype()=Float4" in msg
    assert "TensorWise" not in msg  # lines about other dtypes are dropped


def _nccl_payload(monkeypatch, calls: list[str], debug_log: str = ""):
    """nccl_allreduce.py on a fake torch that records the order of collectives and timing events."""

    class Buf:
        def __init__(self, n: int) -> None:
            self.n = n

        def __getitem__(self, s: slice) -> Buf:
            return Buf(len(range(*s.indices(self.n))))

        def numel(self) -> int:
            return self.n

    class Event:
        def __init__(self, enable_timing: bool = False) -> None:
            pass

        def record(self) -> None:
            calls.append("record")

        def synchronize(self) -> None:
            pass

        def elapsed_time(self, other: Event) -> float:
            return 1.0

    cuda = types.SimpleNamespace(
        is_available=lambda: True,
        set_device=lambda i: None,
        synchronize=lambda: None,
        Event=Event,
        nccl=types.SimpleNamespace(version=lambda: (2, 30, 7)),
    )
    torch = types.SimpleNamespace(
        __version__="fake", float32="f32", cuda=cuda, ones=lambda n, **k: Buf(n), device=lambda *a: a
    )

    def init_process_group(*a, **k):
        with open(os.environ["NCCL_DEBUG_FILE"], "w") as f:  # NCCL writes its INFO log here
            f.write(debug_log)

    dist = types.SimpleNamespace(
        init_process_group=init_process_group,
        all_reduce=lambda x: calls.append("all_reduce"),
        barrier=lambda: calls.append("barrier"),
        destroy_process_group=lambda: None,
    )
    torch.distributed = dist
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "torch.distributed", dist)
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    path = os.path.join(PAYLOAD_DIR, "nccl_allreduce.py")
    spec = importlib.util.spec_from_file_location("nccl_under_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run_nccl_payload(monkeypatch, capsys, tmp_path, debug_log: str = "") -> tuple[list[str], list[dict]]:
    calls: list[str] = []
    mod = _nccl_payload(monkeypatch, calls, debug_log)
    monkeypatch.setattr(mod, "NCCL_LOG", str(tmp_path / "nccl.txt"))
    monkeypatch.delenv("NCCL_DEBUG_FILE", raising=False)  # restored after the test
    argv = ["x", "--json", "--rank", "0", "--world-size", "2", "--master", "127.0.0.1", "--port", "1"]
    monkeypatch.setattr(sys, "argv", [*argv, "--max-bytes", "32", "--iterations", "3", "--warmup", "2"])
    mod.main()
    return calls, [json.loads(ln) for ln in capsys.readouterr().out.splitlines()]


def test_nccl_timing_starts_after_both_ranks_are_in(monkeypatch, capsys, tmp_path):
    """Ranks leave the barrier at different times; an untimed all-reduce must sit between it and the start
    event, or rank 0 times its wait for rank 1 (8 B read 16-48 us instead of 12-14 us on two GB10s)."""
    calls, _ = _run_nccl_payload(monkeypatch, capsys, tmp_path)
    per_size = ["all_reduce"] * 2 + ["barrier", "all_reduce", "record"] + ["all_reduce"] * 3 + ["record"]
    assert calls == per_size * 3  # 8, 16 and 32 B


def test_nccl_transport_from_the_real_debug_log(monkeypatch, capsys, tmp_path):
    """Logs from two GB10s (NCCL 2.30.7): RoCE over both CX7 rails, and TCP (NCCL_IB_DISABLE=1)."""
    ib = (FIX / "nccl_debug_ib_two_rails.txt").read_text()
    calls: list[str] = []
    mod = _nccl_payload(monkeypatch, calls)
    t = mod.nccl_transport(ib)
    assert t == {"network": "IB", "devices": ["rocep1s0f1", "roceP2p1s0f1"], "gdr": False}
    assert mod.transport_summary(t) == (
        "NCCL transport: RDMA (NET/IB) over rocep1s0f1, roceP2p1s0f1, GPU Direct RDMA off"
    )
    sock = mod.nccl_transport((FIX / "nccl_debug_socket_fallback.txt").read_text())
    assert sock == {"network": "Socket", "devices": ["enp1s0f1np1", "enP2p1s0f1np1"], "gdr": None}
    assert "TCP sockets (NET/Socket) over enp1s0f1np1, enP2p1s0f1np1 - not RDMA" in (
        mod.transport_summary(sock)
    )
    assert mod.transport_summary(mod.nccl_transport("")) == "NCCL did not report its network transport"

    _, msgs = _run_nccl_payload(monkeypatch, capsys, tmp_path, ib)
    peak = next(m["result"] for m in msgs if "result" in m)
    assert peak["metric"] == "allreduce_busbw_peak"
    assert peak["extras"]["nccl_transport"] == "IB" and peak["extras"]["gpu_direct_rdma"] is False
    assert peak["extras"]["nccl_net_devices"] == ["rocep1s0f1", "roceP2p1s0f1"]
    assert {"log": mod.transport_summary(t)} in msgs
    assert os.environ.get("NCCL_DEBUG_FILE") == str(tmp_path / "nccl.txt")  # set before init, read after


def test_llm_percentile_is_nearest_rank(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import pct

    assert pct([2.0, 1.0], 50) == 1.0
    assert pct([float(i) for i in range(1, 7)], 50) == 3.0
    assert pct([float(i) for i in range(1, 11)], 50) == 5.0
    assert pct([float(i) for i in range(1, 21)], 95) == 19.0
    assert pct([4.0], 95) == 4.0 and pct([1.0, 9.0], 100) == 9.0


def test_llm_errors_never_echo_the_endpoints_body(monkeypatch):
    """A loopback service answering 403 must not leak its body through the run error."""
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import http_error

    leak = b'{"internal": "loopback-only service data: db_password=hunter2"}'
    assert http_error(403, leak) == "HTTP 403 (not an OpenAI error; body not shown)"
    assert "hunter2" not in http_error(500, b"<html>db_password=hunter2</html>")
    assert http_error(404, b'{"error": {"message": "model x not found"}}') == "HTTP 404: model x not found"
    assert http_error(400, b'{"object": "error", "message": "bad max_tokens"}') == "HTTP 400: bad max_tokens"


def test_builtin_io_payload_small_file_removed(tmp_path):
    f = tmp_path / "io.test"
    msgs = run_payload(
        "builtin_io.py", "--file", str(f), "--size-mib", "2", "--runtime", "0.2", "--threads", "2"
    )
    res = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert {"seq_write_mbps", "seq_read_mbps", "rand_read_iops", "rand_write_p99_us"} <= set(res)
    assert res["rand_read_iops"]["extras"]["method"] == "builtin"
    assert not f.exists()


GIL_BOUND_IO = """
import ctypes, os, sys, time
import builtin_io as b
usleep = ctypes.PyDLL(None).usleep  # PyDLL calls keep the GIL
sys.setswitchinterval(1000)  # a thread drops the GIL only in os.write, never between a span's two clock reads
spans = os.open(sys.argv[2], os.O_WRONLY | os.O_APPEND)
def held(*a):  # 1 ms holding the GIL, like Python's own work around each real I/O
    t = time.perf_counter()
    usleep(1000)
    os.write(spans, f"{os.getpid()} {t} {time.perf_counter()}\\n".encode())
    return b.RAND_BS
os.preadv = held
t = time.perf_counter()
ops = b.rand_io(sys.argv[1], 2**20, 0.5, 4, False)[2]
print(t, ops)
"""


def test_builtin_io_random_workers_do_not_share_a_gil(tmp_path):
    """Real hardware: with threads, Python's per-I/O work queued on one GIL, so at 32 threads the runner
    reported 94 k IOPS where a C reference got 165 k, with p99 latency inflated 1.9x."""
    f, log = tmp_path / "io.test", tmp_path / "spans.log"
    f.write_bytes(bytes(2**20))
    log.touch()
    r = subprocess.run(
        [sys.executable, "-c", GIL_BOUND_IO, str(f), str(log)],
        capture_output=True,
        text=True,
        timeout=30,
        env={**os.environ, "PYTHONPATH": PAYLOAD_DIR},
    )
    assert r.returncode == 0, r.stderr[-2000:]
    t, ops = r.stdout.split()
    rows = [ln.split() for ln in log.read_text().splitlines()]
    starts: dict[str, list[float]] = {}
    for pid, start, _ in rows:
        starts.setdefault(pid, []).append(float(start))
    assert int(ops) == len(rows) and len(starts) == 4
    # a worker stops on its first I/O at or after stop_at = (a clock read after t) + runtime
    assert all(max(s) >= float(t) + 0.5 for s in starts.values())
    spans = sorted((float(start), float(end)) for _, start, end in rows)
    assert any(nxt[0] < cur[1] for cur, nxt in pairwise(spans))


def test_builtin_io_sigterm_removes_file(tmp_path):
    f = tmp_path / "io.test"
    argv = [sys.executable, "-u", os.path.join(PAYLOAD_DIR, "builtin_io.py"), "--json", "--file", str(f)]
    argv += ["--size-mib", "2", "--runtime", "60", "--profiles", "rand_read"]
    p = subprocess.Popen(argv, stdout=subprocess.PIPE, text=True)
    assert p.stdout is not None
    for line in p.stdout:  # wait until the random-read phase has started
        if "Random read" in line:
            break
    assert f.exists()
    p.send_signal(signal.SIGTERM)
    assert p.wait(10) == 143
    assert not f.exists()


# -----------------------------------------------------------------------------------------------------
# LLM inference against a fake OpenAI-compatible server (never a real endpoint)
# -----------------------------------------------------------------------------------------------------


class FakeOpenAI(http.server.BaseHTTPRequestHandler):
    server_version = "uvicorn"

    def log_message(self, *a) -> None:
        pass

    def do_GET(self) -> None:
        if self.path != "/v1/models":
            self.send_error(404)
            return
        body = json.dumps({"data": [{"id": "fake/Model-8B", "owned_by": "vllm"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        req_body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == "/v1/chat/completions" and req_body["stream"] is True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        time.sleep(0.05)  # "prefill"
        n = req_body["max_tokens"]
        for i in range(n):
            chunk = {"choices": [{"delta": {"content": f"t{i} "}}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
            time.sleep(0.005)
        usage = {"choices": [], "usage": {"prompt_tokens": 130, "completion_tokens": n}}
        self.wfile.write(f"data: {json.dumps(usage)}\n\ndata: [DONE]\n\n".encode())


@pytest.fixture
def fake_llm():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", LLM_PORT), FakeOpenAI)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    yield f"http://127.0.0.1:{LLM_PORT}"
    srv.shutdown()
    srv.server_close()


async def test_llm_inference_end_to_end(tmp_path, fake_llm):
    t = [time.time(), 0]

    def latest() -> Sample:
        t[0] += 0.5
        t[1] += 1
        s = sample(t[0], used=(10 + min(t[1], 4)) * 2**30)
        if t[1] % 10 == 0:  # like the agent: the process list only in some samples (every procs_interval_s)
            s.procs = [ProcSample(pid=os.getpid(), name="python", cmdline="", rss=1, gpu_mem=3 * GIB)]
        return s

    r = make_runner(tmp_path, latest=latest)
    params = {
        "base_url": fake_llm + "/v1",
        "prompt_tokens": 128,
        "max_tokens": 16,
        "concurrency": 2,
        "requests": 4,
    }
    await r.start(req(bench_id="llm-inference", params=params))
    await r.current.task
    st = r.get("r1")
    assert st.status == "succeeded", st.error
    assert [s["state"] for s in st.live["streams"]] == ["done", "done"]  # the payload's live view arrives
    assert st.detail["llm"]["levels"][0]["requests"] == 4
    res = {x.metric: x for x in st.results}
    assert {"ttft_p50_ms", "ttft_p95_ms", "prefill_tok_s", "decode_tok_s", "decode_tok_s_total"} <= set(res)
    assert res["ttft_p50_ms"].value >= 50 and res["ttft_p50_ms"].better == "lower"
    assert (
        res["prefill_tok_s"].extras["engine"] == "vllm"
        and res["prefill_tok_s"].extras["model"] == "fake/Model-8B"
    )
    assert res["decode_tok_s"].label == "Decode tokens/s per request"  # engine/model are in extras
    heads = [x.metric for x in st.results if x.extras.get("headline")]
    assert heads == ["decode_tok_s", "ttft_p50_ms", "prefill_tok_s"]
    assert res["prefill_tok_s"].extras["prompt_tokens"] == 130  # from the server's usage block
    assert 50 < res["decode_tok_s"].value < 400
    assert res["mem_used_delta_gib"].value > 0 and res["mem_used_delta_gib"].unit == "GiB"
    # the fake server listens in this process: its footprint comes from the newest sample with a process list
    mem = res["serving_gpu_mem_gib"]
    assert mem.value == 3 and mem.extras["source"] == f"pid {os.getpid()} and its children"


@pytest.mark.parametrize(
    ("gpu", "shared", "label"),
    [
        (GpuInfo(index=0, name="NVIDIA GB10", uuid="GPU-abc"), 5 * GIB, "Unified memory growth during run"),
        (
            GpuInfo(index=0, name="NVIDIA RTX 6000 Ada Generation", uuid="GPU-abc", memory="dedicated"),
            None,
            "System memory growth during run",
        ),
    ],
    ids=["unified", "dedicated"],
)
async def test_llm_inference_names_memory_growth_and_shared_gpu_memory_by_the_nodes_memory_model(
    tmp_path, fake_llm, gpu, shared, label
):
    info = node_info().model_copy(update={"gpus": [gpu]})
    t = [time.time()]

    def latest() -> Sample:
        t[0] += 0.5
        return sample(t[0], used=int((10 + t[0] % 1) * 2**30), gpu=shared)

    r = make_runner(tmp_path, latest=latest, info=lambda: info)
    params = {
        "base_url": fake_llm + "/v1",
        "prompt_tokens": 128,
        "max_tokens": 4,
        "concurrency": 1,
        "requests": 1,
    }
    await r.start(req(bench_id="llm-inference", params=params))
    await r.current.task
    st = r.get("r1")
    assert st.status == "succeeded", st.error
    growth = {x.metric: x for x in st.results}["mem_used_delta_gib"]
    assert growth.label == label
    alloc = shared / GIB if shared is not None else None
    assert (growth.extras["gpu_alloc_before_gib"], growth.extras["gpu_alloc_peak_gib"]) == (alloc, alloc), (
        "no shared GPU memory reported reads as none, not 0 GiB"
    )


def test_serving_gpu_mem_falls_back_to_gpu_processes_when_the_pid_is_hidden(monkeypatch):
    """A root/docker vLLM hides its listening pid; NVML still lists its GPU workers."""
    monkeypatch.setattr(jobs.psutil, "net_connections", lambda kind: [])
    s = sample(time.time())
    s.procs = [
        ProcSample(pid=10, name="VLLM::Worker_TP0", cmdline="", rss=1, gpu_mem=90 * GIB, model="Qwen3-8B"),
        ProcSample(pid=11, name="python3", cmdline="", rss=1, gpu_mem=2 * GIB, model=None),
        ProcSample(pid=12, name="bash", cmdline="", rss=1),
    ]
    mem, how = jobs.serving_gpu_mem(8000, s, "Qwen/Qwen3-8B")
    assert mem == 90 * GIB and "with that model" in how and "VLLM::Worker_TP0" in how and "hidden" in how
    mem, how = jobs.serving_gpu_mem(8000, s, "other-model")
    assert mem == 92 * GIB and "on this node" in how
    s.procs = s.procs[2:]
    mem, how = jobs.serving_gpu_mem(8000, s, None)
    assert mem is None and "no GPU compute process" in how


def test_serving_gpu_mem_attributes_vllm_engine_core_through_its_container(monkeypatch):
    """vLLM V1 in Docker (as on spark1, vllm/vllm-openai v0.30.0): the GPU memory is EngineCore's, whose
    cmdline names no model; the `vllm serve <model>` API process in the same container does."""
    monkeypatch.setattr(jobs.psutil, "net_connections", lambda kind: [])
    s = sample(time.time())
    api = "/usr/bin/python3 /usr/local/bin/vllm serve Qwen/Qwen2.5-0.5B-Instruct --host 0.0.0.0 --port 8000"
    s.procs = [
        ProcSample(
            pid=1,
            name="VLLM::EngineCor",
            cmdline="VLLM::EngineCore",
            rss=1,
            gpu_mem=18 * GIB,
            container="llm",
        ),
        ProcSample(pid=2, name="vllm", cmdline=api, rss=1, container="llm", model=detect_model(api)),
        ProcSample(
            pid=3, name="python", cmdline="python train.py", rss=1, gpu_mem=40 * GIB, container="other"
        ),
    ]
    mem, how = jobs.serving_gpu_mem(8000, s, "Qwen/Qwen2.5-0.5B-Instruct")
    assert mem == 18 * GIB and "with that model" in how and "VLLM::EngineCor" in how


class FakeVllmStop(FakeOpenAI):
    """vLLM 0.30.0's stream for an answer that ends at EOS, chunk for chunk as captured on spark1: a role
    chunk, one text chunk per token, then the stop token as an empty chunk with finish_reason; usage counts
    the stop."""

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(obj: object) -> None:
            self.wfile.write(f"data: {json.dumps(obj)}\n\n".encode())
            self.wfile.flush()

        send({"choices": [{"delta": {"role": "assistant", "content": ""}, "finish_reason": None}]})
        for word in ["Hello", "!", " How", " are"]:  # 4 text tokens, 40 ms apart
            send({"choices": [{"delta": {"content": word}, "finish_reason": None}]})
            time.sleep(0.04)
        send({"choices": [{"delta": {"content": ""}, "finish_reason": "stop"}]})  # token 5: EOS
        send({"choices": [], "usage": {"prompt_tokens": 34, "completion_tokens": 5, "total_tokens": 39}})
        self.wfile.write(b"data: [DONE]\n\n")


def test_llm_decode_span_ends_at_the_stop_token():
    """5 tokens (4 text + EOS) arrive 40 ms apart: 4 intervals in 160 ms = 25 tok/s. Timing the span to the
    last text chunk instead divides 4 intervals by 120 ms (33 tok/s): the old 1/(n-1) overstatement."""
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeVllmStop)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{srv.server_address[1]}"
        msgs = run_payload("llm_inference.py", "--base-url", url, "--requests", "1", "--max-tokens", "16")
    finally:
        srv.shutdown()
        srv.server_close()
    res = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert 20 < res["decode_tok_s"]["value"] < 26.5
    assert res["decode_tok_s"]["extras"]["prompt_tokens"] == 34


def _timed_llm_stream(monkeypatch, packets, slot=None):
    from unittest.mock import Mock

    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_inference

    now = 0.0

    def readline(_limit):
        nonlocal now
        if not packets:
            return b"data: [DONE]\n"
        now, packet = packets.pop(0)
        return f"data: {json.dumps(packet)}\n".encode()

    conn = Mock(sock=None)
    conn.getresponse.return_value = types.SimpleNamespace(status=200, readline=readline)
    monkeypatch.setattr(llm_inference, "connect", lambda *_: (conn, ""))
    monkeypatch.setattr(llm_inference, "time", types.SimpleNamespace(perf_counter=lambda: now))
    if slot is not None:
        slot.begin(1)
    record = llm_inference.one_request(
        "http://127.0.0.1", "chat", "m", "prompt", 16, slot is not None and slot.level.live_usage, slot
    )
    assert record["error"] is None
    record["ok"] = record["ttft"] is not None
    return llm_inference.level_stats([record], 512)


@pytest.mark.parametrize(
    "counts, reason, total, rate",
    [
        ([16], "length", 16, None),
        ([15], "stop", 16, None),
        ([1, 2], "length", 2, 100),
        ([1, 2], "length", 3, 200),
        ([1, 2], "stop", 2, 100),
        ([1, 2], "stop", 4, 300),
        ([1, 2], "stop", 3, 2 / 0.3),
        ([4, 8], "stop", 9, 5 / 0.3),  # four tokens had already arrived when the interval began
    ],
)
def test_llm_decode_requires_separate_text_chunks_and_evidence_for_eos(
    monkeypatch, counts, reason, total, rate
):
    # The second text arrives 10 ms after the first. A delayed empty finish arrives at 300 ms.
    packets = [
        (1 + i * 0.01, {"choices": [{"delta": {"content": "text"}}], "usage": {"completion_tokens": n}})
        for i, n in enumerate(counts)
    ]
    packets.append((1.3, {"choices": [{"finish_reason": reason}], "usage": {"completion_tokens": total}}))
    stats = _timed_llm_stream(monkeypatch, packets)
    assert stats.completion_tokens == total
    assert stats.decode == pytest.approx([] if rate is None else [rate])


@pytest.mark.parametrize("live_usage", [True, False])
def test_llm_first_batch_is_excluded_from_live_and_saved_decode(monkeypatch, live_usage):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_inference

    args = types.SimpleNamespace(concurrency=1, requests=1, sweep=False, prompt_tokens=32, max_tokens=16)
    level = llm_inference.Level(args, "m", live_usage, 0, [])
    # Eight tokens at the first text event, four more over 500 ms. An earlier role
    # event and a later usage update supply no timing for either text arrival.
    packets = [
        (0.05, {"choices": [{"delta": {"role": "assistant"}}], "usage": {"completion_tokens": 8}}),
        (0.1, {"choices": [{"delta": {"reasoning": "thinking"}}], "usage": {"completion_tokens": 8}}),
        (0.2, {"choices": [], "usage": {"completion_tokens": 9}}),
        (0.6, {"choices": [{"delta": {"content": "answer"}}], "usage": {"completion_tokens": 12}}),
    ]
    stats = _timed_llm_stream(monkeypatch, packets, level.slots[0])
    assert stats.ttft == [0.1] and stats.completion_tokens == 12
    assert stats.decode == [8]
    assert level.snapshot(0.6)["streams"][0]["tok_s"] == 8
    row = llm_inference.summary(1, 1, stats, 0.6)
    assert row["decode_tok_s_p10"] == row["decode_tok_s_p50"] == 8
    assert row["out_tok_s"] == 20 and row["completion_tokens_source"] == "usage"


@pytest.mark.parametrize(
    "first, last, total, rate",
    [
        (None, 12, 12, 22),  # a later usage-only packet cannot identify the first batch
        (0, 12, 12, 22),
        (17, 12, 12, 22),  # the first count exceeded max_tokens
        (8, 7, 2, 2),  # a decreasing total forces chunk estimates for both ends
        (8, None, 2, 2),  # the final text lacks a covering count
    ],
)
def test_llm_first_batch_requires_matching_count_units(monkeypatch, first, last, total, rate):
    packets = [
        (0.1, {"choices": [{"text": "first"}], "usage": {"completion_tokens": first}}),
        (0.2, {"choices": [], "usage": {"completion_tokens": 8}}),
        (0.6, {"choices": [{"text": "last"}], "usage": {"completion_tokens": last}}),
    ]
    stats = _timed_llm_stream(monkeypatch, packets)
    assert stats.completion_tokens == total and stats.decode == [rate]


def test_llm_non_string_fields_cannot_count_as_output(monkeypatch):
    packets = [
        (0.1, {"choices": [{"delta": {"content": ["hi"]}}]}),
        (0.2, {"choices": [{"text": {"text": "hi"}}]}),
        (0.3, {"choices": [{"delta": {"reasoning_content": True, "reasoning": 1}}]}),
    ]
    stats = _timed_llm_stream(monkeypatch, packets)
    assert stats.errors == ["no tokens streamed"] and not stats.ttft


def test_llm_multiple_choices_in_one_event_give_only_one_timestamp(monkeypatch):
    messages = [
        (0.1, {"choices": [{"delta": {"content": {"text": "unexpected"}}}]}),
        (0.2, {"choices": [{"delta": {"reasoning": "thinking"}}, {"delta": {"content": "hi"}}]}),
        (0.3, {"choices": [{"finish_reason": "stop"}], "usage": {"completion_tokens": 3}}),
    ]
    stats = _timed_llm_stream(monkeypatch, messages)
    assert stats.ttft == [0.2] and stats.ok[0]["chunks"] == 1 and not stats.decode


def test_llm_live_decode_waits_for_a_second_text_chunk(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_inference

    args = types.SimpleNamespace(concurrency=1, requests=1, sweep=False, prompt_tokens=32, max_tokens=16)
    level = llm_inference.Level(args, "m", True, 0, [])
    slot = level.slots[0]
    slot.begin(1)
    first = slot.sent + 0.1
    record = {"first": first, "last": first, "ttft": 0.1, "chunks": 1}
    slot.chunk(record, "hello", "", 8)
    slot.chunk(record, "", "", 9)  # a usage update supplies no new text
    stream = level.snapshot(first + 0.75)["streams"][0]
    assert stream["tok_s"] is None and stream["peak_tok_s"] is None
    slot.chunk({**record, "last": first + 1, "chunks": 2}, " world", "", 12)
    assert level.snapshot(first + 1)["streams"][0]["tok_s"] == 4


async def test_llm_unreachable_endpoint_problem(tmp_path):
    r = make_runner(tmp_path)
    await r.start(req(bench_id="llm-inference", params={"base_url": f"http://127.0.0.1:{NOTHING_PORT}"}))
    await r.current.task
    st = r.get("r1")
    assert st.status == "failed" and st.error.message == "LLM endpoint unreachable"


LIVE_KEYS = {"kind", "v", "level", "levels", "level_index", "requests", "done", "failed", "t", "tok_s"}
LIVE_KEYS |= {"tok_s_hist", "ttft_p50_ms", "completed_levels", "streams"}
STREAM_KEYS = {"slot", "req", "state", "tokens", "max", "ttft_ms", "tok_s", "peak_tok_s", "elapsed_ms"}
STREAM_KEYS |= {"text", "chars", "think", "think_chars", "error"}
LEVEL_KEYS = {"level", "requests", "ok", "failed", "wall_s", "out_tok_s", "decode_tok_s_p50"}
LEVEL_KEYS |= {"decode_tok_s_p10", "itl_p50_ms", "ttft_p50_ms", "ttft_p95_ms", "prefill_tok_s_p50"}
LEVEL_KEYS |= {"prompt_tokens", "completion_tokens"}
LEVEL_KEYS |= {"decode_samples", "overlap_streams", "completion_tokens_source"}
LEVEL_KEYS |= {"prompt_tokens_min", "prompt_tokens_max", "prompt_tokens_source"}


class FakeStreams(FakeOpenAI):
    """A reasoning model behind vLLM (or the engine `owner` names): `think` reasoning chunks, then answer
    chunks, `delay` apart with `per_chunk` tokens each (as MTP sends them); usage in every chunk when the
    request asks for continuous_usage_stats. Requests after the first `fail_after` get an OpenAI error, and
    with `reject_fill` so does every request with ignore_eos (HTTP 400, as a server without it). With
    `metrics`, /metrics counts the tokens streamed, as vLLM's does."""

    owner, delay, think, per_chunk, fail_after, reject_fill, metrics = "vllm", 0.01, 0, 1, None, False, False
    model_info: dict = {}
    prompt_tokens = 130
    stream_error: dict | None = None
    truncate = False
    bodies: list[dict] = []  # replaced per server
    sent = [0]  # tokens streamed by the server (replaced per server)
    lock = threading.Lock()

    def do_GET(self) -> None:
        if self.path == "/metrics":
            if not self.metrics:
                self.send_error(404)
                return
            text = "# TYPE vllm:generation_tokens_total counter\n"
            text += f'vllm:generation_tokens_total{{model_name="fake/Model-8B"}} {self.sent[0]}.0\n'
            text += 'vllm:generation_tokens_created{model_name="fake/Model-8B"} 1.7e9\n'
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(text)))
            self.end_headers()
            self.wfile.write(text.encode())
            return
        model = {"id": "fake/Model-8B", "owned_by": self.owner, **self.model_info}
        body = json.dumps({"data": [model]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with self.lock:
            self.bodies.append(body)
            failing = self.fail_after is not None and len(self.bodies) > self.fail_after
        if self.reject_fill and "ignore_eos" in body:
            err = json.dumps({"object": "error", "message": "unknown field ignore_eos"}).encode()
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)
            return
        if failing:
            err = json.dumps({"error": {"message": "server overloaded"}}).encode()
            self.send_response(503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        every = (body.get("stream_options") or {}).get("continuous_usage_stats")
        n, sent, i = body["max_tokens"], 0, 0
        try:
            time.sleep(0.05)  # "prefill"
            while sent < n:
                k = min(self.per_chunk, n - sent)
                words = " ".join(f"t{sent + j}" for j in range(k)) + " "
                chunk: dict = {"choices": [{"index": 0, "delta": {"content": words}}]}
                if i < self.think:
                    chunk["choices"][0]["delta"] = {"reasoning_content": words}
                sent, i = sent + k, i + 1
                with self.lock:
                    self.sent[0] += k
                if every:
                    chunk["usage"] = {"prompt_tokens": self.prompt_tokens, "completion_tokens": sent}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.flush()
                if self.truncate:
                    return
                if self.stream_error is not None:
                    self.wfile.write(f"data: {json.dumps(self.stream_error)}\n\ndata: [DONE]\n\n".encode())
                    return
                time.sleep(self.delay)
            usage = {"choices": [], "usage": {"prompt_tokens": self.prompt_tokens, "completion_tokens": n}}
            self.wfile.write(f"data: {json.dumps(usage)}\n\ndata: [DONE]\n\n".encode())
        except OSError:  # the payload went away (cancelled)
            pass


@pytest.fixture
def fake_streams():
    """Starts FakeStreams servers configured by keyword (class attributes); returns (base URL, bodies)."""
    servers = []

    def start(**kw) -> tuple[str, list[dict]]:
        handler = type("Fake", (FakeStreams,), {**kw, "bodies": [], "sent": [0]})
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=srv.serve_forever, args=(0.05,), daemon=True).start()  # quick shutdown
        servers.append(srv)
        return f"http://127.0.0.1:{srv.server_address[1]}", handler.bodies

    yield start
    for srv in servers:
        srv.shutdown()
        srv.server_close()


def llm_payload(url: str, *args: str, script: str = "llm_inference.py") -> tuple[int, list[dict]]:
    argv = [sys.executable, "-u", os.path.join(PAYLOAD_DIR, script), "--json", "--base-url", url]
    out = subprocess.run([*argv, *args], capture_output=True, text=True, timeout=60)
    return out.returncode, [json.loads(ln) for ln in out.stdout.splitlines() if ln.startswith("{")]


def finite(obj) -> bool:
    """No NaN or inf anywhere (pydantic would send them on as null into typed fields)."""
    if isinstance(obj, float):
        return math.isfinite(obj)
    if isinstance(obj, dict | list):
        return all(finite(v) for v in (obj.values() if isinstance(obj, dict) else obj))
    return True


def test_llm_streams_report_live_snapshots_and_detail_and_keep_todays_results(fake_streams):
    """3 streams take 5 requests (each starts its next one when its last ends); the model reasons for 3
    chunks first. Snapshots follow every stream; the results are exactly those of runs before streams."""
    url, bodies = fake_streams(delay=0.02, think=3)
    args = ("--concurrency", "3", "--requests", "5", "--max-tokens", "30")
    msgs = run_payload("llm_inference.py", "--base-url", url, *args)
    assert finite(msgs)
    assert all(b["stream_options"] == {"include_usage": True, "continuous_usage_stats": True} for b in bodies)
    lives = [m["live"] for m in msgs if "live" in m]
    assert all(set(x) == LIVE_KEYS for x in lives)
    assert all((x["kind"], x["v"], x["levels"], x["requests"]) == ("llm-streams", 1, [3], 5) for x in lives)
    assert all([s["slot"] for s in x["streams"]] == [0, 1, 2] for x in lives)
    streams = [s for x in lives for s in x["streams"]]
    assert all(set(s) == STREAM_KEYS and s["max"] == 30 for s in streams)
    assert [s["state"] for s in lives[0]["streams"]] == ["idle"] * 3  # the level starts
    rated = [s for s in streams if s["state"] == "decode" and s["tok_s"] is not None]
    assert rated and all(20 < s["tok_s"] <= s["peak_tok_s"] < 80 and s["ttft_ms"] >= 50 for s in rated)
    assert any(s["think"] for s in streams) and any(s["text"] for s in streams)
    assert all(len(s["text"]) <= 280 and len(s["think"]) <= 160 for s in streams)
    for slot in range(3):  # counts only grow, so the web can type exactly the appended characters
        for key in ("chars", "think_chars"):
            seen = [x["streams"][slot][key] for x in lives]
            assert seen == sorted(seen)
    assert 40 < max(x["tok_s"] or 0 for x in lives) < 200 and lives[-1]["tok_s_hist"][0] == 0
    last = lives[-1]
    assert [s["state"] for s in last["streams"]] == ["done"] * 3 and (last["done"], last["failed"]) == (5, 0)
    assert {4, 5} <= {s["req"] for s in last["streams"]} and all(s["tokens"] == 30 for s in last["streams"])
    [llm] = [m["detail"]["llm"] for m in msgs if "detail" in m]
    [level] = llm["levels"]
    assert set(level) == LEVEL_KEYS and last["completed_levels"] == [level]
    assert (level["level"], level["requests"], level["ok"], level["failed"]) == (3, 5, 5, 0)
    assert (level["prompt_tokens"], level["completion_tokens"]) == (650, 150)
    assert level["prompt_tokens_min"] == level["prompt_tokens_max"] == 130
    assert level["prompt_tokens_source"] == "usage"
    assert level["decode_samples"] == 5 and level["completion_tokens_source"] == "usage"
    assert 1 <= level["overlap_streams"] <= 3
    timeline = llm["timeline"]["3"]
    assert timeline["cols"] == ["slot", "req", "sent", "first", "end", "tokens", "ok", "decode_tok_s"]
    assert not timeline["truncated"]
    assert [r[1] for r in timeline["rows"]] == [1, 2, 3, 4, 5]
    assert all(r[2] <= r[3] <= r[4] and r[5:7] == [30, 1] and r[7] > 0 for r in timeline["rows"])
    assert sorted(r[7] for r in timeline["rows"])[2] == level["decode_tok_s_p50"]
    for slot in range(3):  # a slot sends its next request once its last one has ended
        rows = [r for r in timeline["rows"] if r[0] == slot]
        assert all(b[2] >= a[4] for a, b in zip(rows, rows[1:], strict=False))
    res = [m["result"] for m in msgs if "result" in m]
    assert [(r["metric"], r["label"], r["unit"], r["better"], "headline" in r["extras"]) for r in res] == [
        ("decode_tok_s", "Decode tokens/s per request", "tok/s", "higher", True),
        ("ttft_p50_ms", "Time to first token p50", "ms", "lower", True),
        ("prefill_tok_s", "Prefill tokens/s", "tok/s", "higher", True),
        ("ttft_p95_ms", "Time to first token p95", "ms", "lower", False),
        ("decode_tok_s_total", "Output tokens/s, all requests", "tok/s", "higher", False),
        ("decode_tok_s_p10", "Decode tokens/s p10", "tok/s", "higher", False),
    ]
    assert res[3]["extras"] == {
        "engine": "vllm",
        "model": "fake/Model-8B",
        "requests": 5,
        "failed": 0,
        "concurrency": 3,
        "prompt_tokens": 130,
        "prompt_tokens_source": "usage",
        "completion_tokens_source": "usage",
        "decode_samples": 5,
        "overlap_streams": level["overlap_streams"],
        "max_tokens": 30,
        "api": "chat",
    }
    # one definition and one rounding: the level table shows exactly the results' numbers
    val = {r["metric"]: r["value"] for r in res}
    assert (val["decode_tok_s_total"], val["decode_tok_s"]) == (level["out_tok_s"], level["decode_tok_s_p50"])
    assert (val["ttft_p50_ms"], val["ttft_p95_ms"]) == (level["ttft_p50_ms"], level["ttft_p95_ms"])
    assert val["prefill_tok_s"] == level["prefill_tok_s_p50"]
    assert val["decode_tok_s_p10"] == level["decode_tok_s_p10"]
    phases = [m["phase"] for m in msgs if "phase" in m]
    assert phases[:2] == ["Querying /v1/models", "3 streams · 0 of 5 done"]
    assert phases[-2:] == ["3 streams · 5 of 5 done", "Done"]


@pytest.mark.parametrize(
    "error",
    [
        {"error": {"message": "private server detail"}},
        {"object": "error", "message": "private server detail"},
        {"choices": [{"finish_reason": "error"}]},
    ],
)
def test_llm_stream_errors_after_a_token_are_failures(fake_streams, error):
    url, _ = fake_streams(stream_error=error)
    rc, msgs = llm_payload(url, "--requests", "1")
    assert rc == 1 and msgs[-1]["error"]["message"] == "Every request failed"
    assert "private server detail" not in str(msgs)
    [level] = [m["detail"]["llm"]["levels"][0] for m in msgs if "detail" in m]
    assert (level["failed"], level["ok"], level["decode_samples"]) == (1, 0, 0)
    assert level["overlap_streams"] == 0
    assert level["out_tok_s"] is None


def test_llm_truncated_stream_never_looks_like_a_fast_success(fake_streams):
    url, _ = fake_streams(truncate=True)
    rc, msgs = llm_payload(url, "--requests", "1")
    assert rc == 1
    assert "stream closed" in msgs[-1]["error"]["cause"]
    assert not any("result" in msg for msg in msgs)


@pytest.mark.parametrize(
    "last, final, expected, source",
    [
        (None, None, 3, "estimate"),  # only the first chunk had a count
        ({"prompt_tokens": 34}, None, 3, "estimate"),
        ({"completion_tokens": 8}, None, 8, "usage"),
        (None, {"completion_tokens": 8}, 8, "usage"),
        ({"completion_tokens": 8}, {"completion_tokens": 9}, 9, "usage"),
        (None, {"completion_tokens": 2}, 3, "estimate"),  # fewer tokens than chunks
        ({"completion_tokens": 8}, {"completion_tokens": 7}, 3, "estimate"),
        (None, {"completion_tokens": 17}, 3, "estimate"),  # exceeds max_tokens
    ],
)
def test_llm_completion_usage_must_cover_the_last_text(fake_streams, last, final, expected, source):
    def stream(handler):
        handler.rfile.read(int(handler.headers["Content-Length"]))
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        # Multiple tokens per chunk. Even a partial count can exceed the final chunk count.
        messages = [
            {
                "choices": [{"delta": {"content": "Hello there"}}],
                "usage": {"prompt_tokens": 34, "completion_tokens": 4},
            },
            {"choices": [{"delta": {"content": " world"}}]},
            {"choices": [{"delta": {"content": "!"}}], "usage": last},
            {"choices": [{"finish_reason": "stop"}]},
            {"choices": [], "usage": final},
        ]
        for msg in messages:
            handler.wfile.write(f"data: {json.dumps(msg)}\n\n".encode())
        handler.wfile.write(b"data: [DONE]\n\n")

    url, _ = fake_streams(do_POST=stream)
    rc, msgs = llm_payload(url, "--requests", "1", "--max-tokens", "16")
    assert rc == 0
    [detail] = [m["detail"]["llm"] for m in msgs if "detail" in m]
    [level] = detail["levels"]
    assert (level["completion_tokens"], level["completion_tokens_source"]) == (expected, source)
    assert (level["prompt_tokens"], level["decode_samples"]) == (34, 1)
    assert detail["timeline"]["1"]["rows"][0][5:] == [expected, 1, level["decode_tok_s_p50"]]
    extras = [m["result"]["extras"] for m in msgs if "result" in m]
    assert extras and all(e["completion_tokens_source"] == source for e in extras)
    assert all(e["prompt_tokens"] == 34 and e["prompt_tokens_source"] == "usage" for e in extras)


@pytest.mark.parametrize(
    "field, bad",
    [
        ("completion_tokens", True),
        ("completion_tokens", -1),
        ("prompt_tokens", "34"),
        ("prompt_tokens", 2**53),
    ],
)
def test_llm_malformed_stream_usage_fails_the_request(fake_streams, field, bad):
    url, _ = fake_streams(stream_error={"usage": {field: bad}})
    rc, msgs = llm_payload(url, "--requests", "1")
    assert rc == 1 and f"Invalid {field} in token usage" in msgs[-1]["error"]["cause"]
    assert not any("result" in msg for msg in msgs)


def test_llm_capacity_reports_sample_count_and_mixed_usage_as_estimated(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import level_stats, summary

    normal = dict(ok=True, usage={"completion_tokens": 4}, chunks=2, first=1, last=2, eos=None, ttft=0.3)
    short = {**normal, "usage": None, "chunks": 1}
    with pytest.raises(ValueError, match="Invalid completion_tokens"):
        level_stats([{**normal, "usage": {"completion_tokens": True}}], 512)
    stats = level_stats([normal, short, {**normal, "usage": {}}], 512)
    level = summary(1, 3, stats, 4.0)
    assert level["ok"] == 3 and level["decode_samples"] == 2
    assert level["completion_tokens_source"] == "estimate"
    assert level["completion_tokens"] == 4 + 1 + 2


@pytest.mark.parametrize(
    "spans, expected",
    [
        ([], 0),
        ([(1, 2, 0), (2, 3, 1), (3, 4, 2)], 1),  # touching, fully serialized replies
        ([(1, 3, 0), (2, 4, 1), (3, 5, 2)], 2),  # pairwise overlap never reaches three
        ([(1, 4, 0), (2, 5, 0), (3, 6, 1)], 2),  # count each slot once
        ([(3, 5, 0), (1, 7, 0), (4, 6, 1), (5, 8, 2)], 3),  # slot 0 remains active past 5
        ([(1, 2.000002, 1), (2.000001, 3, 2)], 2),  # overlap lost by timeline rounding
        ([(1, 2.000001, 1), (2.000002, 3, 2)], 1),
        ([(i, i + 1, 0) for i in range(256)] + [(257, 259, 0), (258, 260, 1)], 2),
    ],
)
def test_llm_overlap_counts_distinct_slots_across_the_whole_level(monkeypatch, spans, expected):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import level_stats, summary

    rows = [
        dict(ok=True, chunks=2, ttft=0.1, first=first, last=last, slot=slot, usage=None, eos=None)
        for first, last, slot in spans
    ]
    level = summary(3, len(rows), level_stats(rows, 512), 270.0)
    assert level["decode_samples"] == len(spans)
    assert level["overlap_streams"] == expected


def test_llm_overlap_ignores_failures_single_chunks_and_delayed_stop_events(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import level_stats, summary

    row = dict(ok=True, chunks=2, ttft=0.1, usage={"completion_tokens": 3}, sent=0, end=10, eos=8)
    rows = [
        dict(row, slot=0, first=1, last=2),
        dict(row, slot=1, first=2, last=3),
        dict(row, slot=2, first=1.2, last=2.3, ok=False, error="interrupted"),
        dict(row, slot=3, first=1.5, last=1.5, chunks=1),
        dict(row, slot=4, first=1.9, last=1.9),
    ]
    level = summary(5, len(rows), level_stats(rows, 512), 10.0)
    assert level["failed"] == 1 and level["decode_samples"] == 2
    assert level["overlap_streams"] == 1


@pytest.mark.parametrize(
    "counts, source, low, high, total",
    [
        ([527, 519, 531], "usage", 519, 531, 1577),
        ([0, 519, None], "mixed", None, None, 1543),
        ([None, 0], "estimate", None, None, 1024),
        ([], "estimate", None, None, 0),
        # Even requests beyond the saved timeline count towards the per-stream budget.
        ([520] * 256 + [548, 504], "usage", 504, 548, 256 * 520 + 548 + 504),
    ],
)
def test_llm_prompt_bounds_need_usage_for_every_successful_request(
    monkeypatch, counts, source, low, high, total
):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import level_stats, summary

    records = [
        dict(ok=True, usage={"prompt_tokens": n} if n is not None else None, chunks=1, ttft=0.3)
        for n in counts
    ]
    records.append(dict(ok=False, error="cancelled", usage={"prompt_tokens": 9999}))
    level = summary(1, len(records), level_stats(records, 512), 5.0)
    assert (level["ok"], level["failed"]) == (len(counts), 1)
    assert level["prompt_tokens"] == total
    assert level["prompt_tokens_source"] == source
    assert (level["prompt_tokens_min"], level["prompt_tokens_max"]) == (low, high)
    assert level["completion_tokens_source"] == "estimate"


@pytest.mark.parametrize("api", ["chat", "completions"])
def test_llm_long_inputs_have_unique_prefixes_and_report_actual_context_use(fake_streams, api):
    model = 'fake/"{request}"-λ'
    cap, target, reply = 262144, 262144 - 128, 128
    observed = target - 17  # Server tokenization can differ from the prompt builder's estimate.
    url, bodies = fake_streams(
        model_info={"id": model, "max_model_len": cap}, prompt_tokens=observed, per_chunk=64
    )
    args = ("--api", api, "--prompt-tokens", str(target), "--max-tokens", str(reply))
    msgs = run_payload("llm_inference.py", "--base-url", url, *args, "--requests", "2", "--concurrency", "2")
    assert len(bodies) == 2
    assert all(b["model"] == model and b["max_tokens"] == reply for b in bodies)
    prompts = [b["messages"][0]["content"] if api == "chat" else b["prompt"] for b in bodies]
    parts = [prompt.split(". Summarise this text: ") for prompt in prompts]
    assert {prefix.split()[1] for prefix, _ in parts} == {"0", "1"}
    assert all(len(prefix.split()[2]) == 8 for prefix, _ in parts)
    assert parts[0][1] == parts[1][1] and parts[0][1].count(" ") + 1 == target - 12
    assert "the river carries light" not in json.dumps(msgs)
    [level] = [m["detail"]["llm"]["levels"][0] for m in msgs if "detail" in m]
    assert level["served_context_tokens"] == cap
    assert level["prompt_tokens_min"] == level["prompt_tokens_max"] == observed
    assert level["prompt_tokens"] == 2 * observed and level["prompt_tokens_source"] == "usage"
    extras = [m["result"]["extras"] for m in msgs if "result" in m]
    assert extras and all(e["served_context_tokens"] == cap and e["max_tokens"] == reply for e in extras)


def test_llm_shares_the_long_input_and_extends_only_the_prefill_timeout(monkeypatch):
    from unittest.mock import Mock, call

    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_inference

    connections = []

    def response():
        yield b'data: {"choices":[{"text":"first"}]}\n'
        # Every stream has timed its first text before any can time its last.
        wave.wait()
        yield b'data: {"choices":[{"text":"last"}]}\n'
        yield b"data: [DONE]\n"

    def connect(base, timeout):
        assert timeout == 300  # Connecting stays bounded, even for a long input.
        conn = Mock()
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.readline.side_effect = response()
        connections.append(conn)
        return conn, ""

    monkeypatch.setattr(llm_inference, "connect", connect)
    a = types.SimpleNamespace(
        base_url="http://127.0.0.1",
        api="chat",
        prompt_tokens=262144,
        max_tokens=8,
        concurrency=8,
        requests=16,
        sweep=False,
    )
    wave = threading.Barrier(a.concurrency, timeout=5)
    level = llm_inference.Level(a, "model", False, 0, [])
    level.run()
    assert len(connections) == a.requests and all(r["ok"] for r in level.records)
    assert llm_inference.level_stats(level.records, a.prompt_tokens).overlap_streams == a.concurrency
    tails = [conn.request.call_args.args[2][-1] for conn in connections]
    assert len(tails[0]) > 1_000_000 and all(tail is tails[0] for tail in tails)
    for conn in connections:
        wait, reset = conn.sock.settimeout.call_args_list
        assert wait.args[0] > 300 and reset == call(300)


def test_llm_sweep_runs_each_level_in_turn_and_reports_it(fake_streams):
    url, bodies = fake_streams(delay=0.005, model_info={"meta": {"n_ctx": 131072}})
    args = ("--concurrency", "4", "--requests", "2", "--max-tokens", "8", "--sweep")
    msgs = run_payload("llm_inference.py", "--base-url", url, *args)
    assert finite(msgs) and len(bodies) == 2 + 2 + 4  # at least one request per stream
    lives = [m["live"] for m in msgs if "live" in m]
    levels = sorted({(x["level_index"], x["level"], x["requests"]) for x in lives})
    assert levels == [(0, 1, 2), (1, 2, 2), (2, 4, 4)]
    assert all(x["levels"] == [1, 2, 4] and len(x["streams"]) == x["level"] for x in lives)
    assert len(next(x for x in lives if x["level"] == 4)["completed_levels"]) == 2
    assert all(level["served_context_tokens"] == 131072 for level in lives[-1]["completed_levels"])
    llm = [m["detail"]["llm"] for m in msgs if "detail" in m]
    assert [len(d["levels"]) for d in llm] == [1, 2, 3]  # each level's detail as it ends
    done = [(lv["level"], lv["requests"], lv["ok"]) for lv in llm[-1]["levels"]]
    assert done == [(1, 2, 2), (2, 2, 2), (4, 4, 4)]
    for size, timeline in llm[-1]["timeline"].items():  # never more streams than the level's
        assert {r[0] for r in timeline["rows"]} == set(range(int(size)))
    res = [m["result"] for m in msgs if "result" in m]
    per = ("decode_tok_s_total", "decode_tok_s", "decode_tok_s_p10", "ttft_p50_ms", "ttft_p95_ms")
    assert [r["metric"] for r in res] == ["peak_output_tok_s"] + [f"{m}_c{n}" for n in (1, 2, 4) for m in per]
    heads = [r["metric"] for r in res if r["extras"].get("headline")]
    assert heads == ["peak_output_tok_s", "decode_tok_s_c1", "ttft_p50_ms_c4"]
    by = {r["metric"]: r for r in res}
    assert by["decode_tok_s_total_c1"]["label"] == "Output tokens/s · 1 stream"
    assert by["decode_tok_s_c2"]["label"] == "Decode tokens/s per request · 2 streams"
    p95 = by["ttft_p95_ms_c4"]
    assert (p95["label"], p95["better"]) == ("Time to first token p95 · 4 streams", "lower")
    assert all(r["extras"]["sweep"] is True and r["extras"]["engine"] == "vllm" for r in res)
    assert all(r["extras"]["served_context_tokens"] == 131072 for r in res)
    for n, requests in ((1, 2), (2, 2), (4, 4)):
        ex = by[f"ttft_p50_ms_c{n}"]["extras"]
        assert (ex["level"], ex["concurrency"], ex["requests"], ex["failed"]) == (n, n, requests, 0)
    peak = by["peak_output_tok_s"]
    assert peak["value"] == max(by[f"decode_tok_s_total_c{n}"]["value"] for n in (1, 2, 4))
    assert by[f"decode_tok_s_total_c{peak['extras']['level']}"]["value"] == peak["value"]
    for lv in llm[-1]["levels"]:  # the sweep table shows exactly the results' numbers
        n = lv["level"]
        assert lv["served_context_tokens"] == 131072
        assert 1 <= lv["overlap_streams"] <= n
        assert by[f"decode_tok_s_total_c{n}"]["extras"]["overlap_streams"] == lv["overlap_streams"]
        assert by[f"decode_tok_s_total_c{n}"]["value"] == lv["out_tok_s"]
        assert by[f"decode_tok_s_c{n}"]["value"] == lv["decode_tok_s_p50"]
        assert by[f"decode_tok_s_p10_c{n}"]["value"] == lv["decode_tok_s_p10"]
        assert (by[f"ttft_p50_ms_c{n}"]["value"], by[f"ttft_p95_ms_c{n}"]["value"]) == (
            lv["ttft_p50_ms"],
            lv["ttft_p95_ms"],
        )
    phases = [m["phase"] for m in msgs if "phase" in m]
    assert "Level 1 of 3 · 1 stream · 0 of 2 done" in phases
    assert "Level 3 of 3 · 4 streams · 4 of 4 done" in phases
    progress = [m["progress"] for m in msgs if "progress" in m]
    assert progress == sorted(progress) and progress[-1] == 1.0


@pytest.mark.parametrize("owner", ["vllm", "sglang"])
def test_llm_live_tokens_are_exact_with_vllm_usage_in_every_chunk(fake_streams, owner):
    """3 tokens per chunk (as MTP sends them): vLLM's usage in every chunk counts them while they stream.
    Other engines get today's request body and a count of text chunks until their final usage."""
    url, bodies = fake_streams(owner=owner, delay=0.03, per_chunk=3)
    msgs = run_payload("llm_inference.py", "--base-url", url, "--requests", "1", "--max-tokens", "90")
    vllm = owner == "vllm"
    every = {"continuous_usage_stats": True} if vllm else {}
    assert bodies[0]["stream_options"] == {"include_usage": True, **every}
    decoding = [s for m in msgs if "live" in m for s in m["live"]["streams"] if s["state"] == "decode"]
    if vllm:
        assert all(s["tokens"] % 3 == 0 for s in decoding)
        assert any((s["tok_s"] or 0) > 70 for s in decoding)  # ~100 tok/s; counting chunks says ~33
    else:
        assert decoding and all(s["tokens"] <= 30 for s in decoding)  # 30 chunks
    final = [m["live"] for m in msgs if "live" in m][-1]["streams"][0]
    assert (final["state"], final["tokens"]) == ("done", 90)  # the final usage, either way
    res = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert 70 < res["decode_tok_s"]["value"] < 110


def test_llm_failed_requests_show_on_their_streams_and_a_failed_level_reports_nothing(fake_streams):
    url, _ = fake_streams(fail_after=4)  # the 1- and 2-stream levels get 2 requests each; then all fail
    args = ("--concurrency", "4", "--requests", "2", "--max-tokens", "4", "--sweep")
    msgs = run_payload("llm_inference.py", "--base-url", url, *args)
    err = "HTTP 503: server overloaded"
    last = [m["live"] for m in msgs if "live" in m][-1]
    assert (last["level"], last["done"], last["failed"]) == (4, 4, 4)
    assert {(s["state"], s["error"], s["ttft_ms"]) for s in last["streams"]} == {("error", err, None)}
    llm = [m["detail"]["llm"] for m in msgs if "detail" in m][-1]
    failed = llm["levels"][2]
    assert (failed["ok"], failed["failed"], failed["out_tok_s"], failed["ttft_p50_ms"]) == (0, 4, None, None)
    assert all(r[3] is None and r[6] == 0 and r[7] is None for r in llm["timeline"]["4"]["rows"])
    res = [m["result"] for m in msgs if "result" in m]
    assert not any(r["metric"].endswith("_c4") for r in res)
    heads = [r["metric"] for r in res if r["extras"].get("headline")]
    assert heads == ["peak_output_tok_s", "decode_tok_s_c1", "ttft_p50_ms_c2"]
    logs = [m["log"] for m in msgs if "log" in m]
    assert f"4 streams: request failed: {err}" in logs
    assert "4 streams: every request failed, so this level has no results" in logs
    rc, msgs = llm_payload(url, "--requests", "2")  # one level, nothing to report: the run fails
    fix = "Check the model name and server logs"
    assert rc == 1 and msgs[-1]["error"] == {"message": "Every request failed", "cause": err, "fix": fix}
    assert [s["state"] for s in [m["live"] for m in msgs if "live" in m][-1]["streams"]] == ["error"]


def test_llm_a_stream_whose_thread_starts_late_still_sends_a_request(fake_streams, monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_inference

    work = llm_inference.Level.work

    def late(level, slot):
        if slot.index == level.size - 1:
            time.sleep(0.2)
        work(level, slot)

    monkeypatch.setattr(llm_inference.Level, "work", late)
    url, _ = fake_streams(fail_after=0)
    a = types.SimpleNamespace(
        base_url=url, api="chat", prompt_tokens=16, max_tokens=4, concurrency=4, requests=4, sweep=False
    )
    lv = llm_inference.Level(a, "fake/Model-8B", False, 0, [])
    lv.run()
    snap = lv.snapshot(time.perf_counter())
    assert (snap["done"], snap["failed"]) == (4, 4)
    assert [s["state"] for s in snap["streams"]] == ["error"] * 4


def test_llm_sigterm_stops_every_stream_at_once_and_leaves_a_last_snapshot(fake_streams):
    """A cancel must not wait for blocked reads (the runner SIGKILLs after 5 s): the open connections are
    shut, the payload exits well within a second and its last snapshot shows the streams it stopped."""
    url, _ = fake_streams(delay=0.1)
    argv = [sys.executable, "-u", os.path.join(PAYLOAD_DIR, "llm_inference.py"), "--json", "--base-url", url]
    argv += ["--concurrency", "2", "--max-tokens", "500"]
    p = subprocess.Popen(argv, stdout=subprocess.PIPE, text=True)
    assert p.stdout is not None
    for line in p.stdout:  # until both streams are decoding
        m = json.loads(line)
        if "live" in m and [s["state"] for s in m["live"]["streams"]] == ["decode", "decode"]:
            break
    t = time.monotonic()
    p.send_signal(signal.SIGTERM)
    rest = p.stdout.read()
    assert p.wait(5) == 143 and time.monotonic() - t < 1.0
    last = json.loads(rest.splitlines()[-1])
    assert [s["state"] for s in last["live"]["streams"]] == ["decode", "decode"]


def test_llm_payload_levels_are_the_registrys(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    from llm_inference import levels

    assert all(levels(c, s) == specs.levels(c, s) for c in range(1, 33) for s in (False, True))


async def test_llm_job_asks_the_payload_for_a_sweep(tmp_path):
    for sweep in (False, True):
        job = make_job(tmp_path, "llm-inference", {"sweep": sweep})
        calls = capture(job)
        await jobs.llm_inference(job, job.params)
        assert ("--sweep" in calls[0]["argv"]) is sweep


# -----------------------------------------------------------------------------------------------------
# LLM showcase against the same fake server
# -----------------------------------------------------------------------------------------------------

SHOWCASE_KEYS = LIVE_KEYS | {"showcase", "server_tok_s"}


def test_llm_showcase_streams_start_together_fill_the_output_and_keep_every_answer(fake_streams, monkeypatch):
    """3 mixed prompts at once, each asked to fill 60 tokens (2 reasoning chunks first) 30 ms apart; the
    fake's /metrics counts what it streamed. Each stream's rate is cumulative, the aggregate their sum."""
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_showcase

    url, bodies = fake_streams(delay=0.03, think=2, metrics=True)
    args = ("--streams", "3", "--prompt-type", "mixed", "--max-tokens", "60", "--temperature", "0.3")
    msgs = run_payload("llm_showcase.py", "--base-url", url, *args, "--fill-to-max", "--thinking")
    assert finite(msgs) and len(bodies) == 3  # one request per stream
    asked = [b["messages"][0]["content"] for b in bodies]
    want = [
        llm_showcase.STRUCTURAL_PROMPTS[0],
        llm_showcase.TEXT_PROMPTS[0],
        llm_showcase.STRUCTURAL_PROMPTS[1],
    ]
    assert sorted(asked) == sorted(p + llm_showcase.FILL for p in want)
    for b in bodies:
        assert (b["max_tokens"], b["temperature"], b["ignore_eos"], b["min_tokens"], b["stop"]) == (
            60,
            0.3,
            True,
            60,
            [],
        )
        assert b["chat_template_kwargs"] == {"enable_thinking": True, "thinking": True}
        assert b["stream_options"] == {"include_usage": True, "continuous_usage_stats": True}
    lives = [m["live"] for m in msgs if "live" in m]
    assert all(set(x) == SHOWCASE_KEYS and x["showcase"] is True for x in lives)
    assert all(
        (x["kind"], x["v"], x["level"], x["levels"], x["level_index"]) == ("llm-streams", 1, 3, [3], 0)
        for x in lives
    )
    assert all(x["requests"] == 3 and x["completed_levels"] == [] for x in lives)
    streams = [s for x in lives for s in x["streams"]]
    assert all(set(s) == STREAM_KEYS | {"label"} and s["max"] == 60 for s in streams)
    assert [s["label"] for s in lives[0]["streams"]] == [llm_showcase.label(p) for p in want]
    assert all(len(s["label"]) <= 60 for s in streams) and lives[0]["streams"][0]["label"].endswith("…")
    rated = [x for x in lives if all(s["state"] == "decode" and s["tok_s"] for s in x["streams"])]
    assert rated  # all three decoding at once: the aggregate is the sum of their rates
    for x in rated:
        assert all(15 < s["tok_s"] <= s["peak_tok_s"] < 40 for s in x["streams"])
        assert x["tok_s"] == pytest.approx(sum(s["tok_s"] for s in x["streams"]), abs=0.2)
    assert any(isinstance(x["server_tok_s"], float) for x in lives)
    last = lives[-1]
    assert [s["state"] for s in last["streams"]] == ["done"] * 3 and (last["done"], last["failed"]) == (3, 0)
    assert all(s["tokens"] == 60 for s in last["streams"])
    [show] = [m["detail"]["showcase"] for m in msgs if "detail" in m]
    assert set(show) == {"streams", "server_tok_s", "fill_to_max", "truncated"}
    assert (show["fill_to_max"], show["truncated"]) == ({"requested": True, "applied": True}, False)
    for slot, s in enumerate(show["streams"]):  # the whole answer and reasoning, not tails
        assert (s["slot"], s["prompt"], s["state"], s["tokens"], s["error"]) == (
            slot,
            want[slot] + llm_showcase.FILL,
            "done",
            60,
            None,
        )
        assert s["think"] == "t0 t1 " and s["text"] == "".join(f"t{j} " for j in range(2, 60))
        assert s["ttft_ms"] >= 50 and 15 < s["decode_tok_s"] < 40
    server = show["server_tok_s"]
    assert server["samples"] >= 2 and 40 < server["median"] <= server["max"] < 250
    res = [m["result"] for m in msgs if "result" in m]
    assert [(r["metric"], r["label"], r["unit"], r["better"], "headline" in r["extras"]) for r in res] == [
        ("output_tok_s", "Output tokens/s, all streams", "tok/s", "higher", True),
        ("decode_tok_s", "Decode tokens/s per stream", "tok/s", "higher", True),
        ("ttft_p50_ms", "Time to first token p50", "ms", "lower", True),
        ("server_tok_s_median", "Server generation tokens/s (median)", "tok/s", "higher", False),
    ]
    assert res[-1]["value"] == server["median"]
    assert res[-1]["extras"] == {
        "engine": "vllm",
        "model": "fake/Model-8B",
        "streams": 3,
        "prompt_type": "mixed",
        "max_tokens": 60,
        "fill_to_max": True,
        "temperature": 0.3,
        "thinking": True,
        "failed": 0,
    }
    assert 45 < res[0]["value"] < 120 and 15 < res[1]["value"] < 40
    phases = [m["phase"] for m in msgs if "phase" in m]
    assert phases[:2] == ["Querying /v1/models", "3 streams · 0 of 3 done"]
    assert phases[-2:] == ["3 streams · 3 of 3 done", "Done"]


def test_llm_showcase_sends_a_rejected_request_again_without_the_fill_fields(fake_streams):
    url, bodies = fake_streams(reject_fill=True)
    msgs = run_payload(
        "llm_showcase.py", "--base-url", url, "--streams", "2", "--max-tokens", "64", "--fill-to-max"
    )
    fill = {"ignore_eos", "min_tokens", "stop"}
    per_stream: dict[str, list[dict]] = {}
    for b in bodies:
        per_stream.setdefault(b["messages"][0]["content"], []).append(b)
    assert len(bodies) == 4 and len(per_stream) == 2
    for first, again in per_stream.values():
        assert fill <= set(first) and again == {k: v for k, v in first.items() if k not in fill}
        assert again["temperature"] == 0.7 and again["messages"][0]["content"].endswith(" never wrap up.")
    rejected = [m["log"] for m in msgs if "log" in m and "rejected" in m["log"]]
    assert rejected == [
        "The server rejected ignore_eos, min_tokens or stop (HTTP 400: unknown field ignore_eos); sent again "
        "without them"
    ]
    [show] = [m["detail"]["showcase"] for m in msgs if "detail" in m]
    assert show["fill_to_max"] == {"requested": True, "applied": False} and show["server_tok_s"] is None
    assert [s["state"] for s in show["streams"]] == ["done", "done"]
    res = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert set(res) == {"output_tok_s", "decode_tok_s", "ttft_p50_ms"}  # no /metrics: no server rate
    assert res["output_tok_s"]["extras"]["fill_to_max"] is False
    assert all(m["live"]["server_tok_s"] is None for m in msgs if "live" in m)
    url, bodies = fake_streams()
    msgs = run_payload("llm_showcase.py", "--base-url", url, "--streams", "1", "--max-tokens", "64")
    [b] = bodies  # without Fill to output length: none of it, and the plain prompt
    assert not {"ignore_eos", "min_tokens", "stop"} & set(b)
    assert b["chat_template_kwargs"] == {"enable_thinking": False, "thinking": False}
    [show] = [m["detail"]["showcase"] for m in msgs if "detail" in m]
    assert show["fill_to_max"] == {"requested": False, "applied": False}
    assert (
        show["streams"][0]["prompt"] == b["messages"][0]["content"]
        and "wrap up" not in b["messages"][0]["content"]
    )


def test_llm_showcase_detail_caps_each_text_and_the_whole(monkeypatch):
    monkeypatch.syspath_prepend(PAYLOAD_DIR)
    import llm_showcase

    a = types.SimpleNamespace(prompt_type="text", streams=2, max_tokens=64, fill_to_max=True)
    a.base_url, a.temperature, a.thinking = "http://127.0.0.1:1", 0.7, False
    show = llm_showcase.Showcase(a, "m", False)
    s = show.slots[0]
    s.begin(1)
    now = time.perf_counter()
    out = {"first": now, "ttft": 0.1, "last": now, "chunks": 1}
    s.chunk(out, "x" * 1000, "y" * 10, None)
    s.chunk(out, "x" * 1000, "", None)  # past 64 x 16 characters
    d = show.detail()
    assert (len(d["streams"][0]["text"]), d["streams"][0]["think"], d["truncated"]) == (1024, "y" * 10, True)
    assert d["streams"][1]["state"] == "stopped" and d["streams"][1]["text"] == ""
    big = {
        "streams": [{"text": "é" * 12_000, "think": "z" * 2_000} for _ in range(32)]
        + [{"text": "short", "think": ""}],
        "truncated": False,
    }
    fitted = llm_showcase.fit(big)
    assert len(json.dumps(fitted, separators=(",", ":"))) <= llm_showcase.DETAIL_MAX and fitted["truncated"]
    texts = [s["text"] for s in fitted["streams"]]
    assert texts[-1] == "short" and len(set(map(len, texts[:-1]))) == 1 and 2_000 < len(texts[0]) < 12_000
    assert all(s["think"] == "z" * 2_000 for s in fitted["streams"][:-1])  # the longest texts are cut first


def test_llm_showcase_fails_when_every_stream_failed(fake_streams):
    url, _ = fake_streams(fail_after=0)
    rc, msgs = llm_payload(url, "--streams", "3", "--max-tokens", "64", script="llm_showcase.py")
    fix = "Check the model name and server logs"
    cause = "HTTP 503: server overloaded"
    assert rc == 1 and msgs[-1]["error"] == {"message": "Every stream failed", "cause": cause, "fix": fix}
    [show] = [m["detail"]["showcase"] for m in msgs if "detail" in m]
    assert {(s["state"], s["error"]) for s in show["streams"]} == {("error", cause)}
    assert not any("result" in m for m in msgs)


def test_llm_showcase_sigterm_stops_every_stream_and_keeps_what_they_wrote(fake_streams):
    url, _ = fake_streams(delay=0.1)
    argv = [sys.executable, "-u", os.path.join(PAYLOAD_DIR, "llm_showcase.py"), "--json", "--base-url", url]
    argv += ["--streams", "2", "--max-tokens", "500", "--fill-to-max"]
    p = subprocess.Popen(argv, stdout=subprocess.PIPE, text=True)
    assert p.stdout is not None
    for line in p.stdout:  # until both streams are decoding
        m = json.loads(line)
        if "live" in m and [s["state"] for s in m["live"]["streams"]] == ["decode", "decode"]:
            break
    t = time.monotonic()
    p.send_signal(signal.SIGTERM)
    rest = p.stdout.read()
    assert p.wait(5) == 143 and time.monotonic() - t < 1.0
    live, show = (json.loads(ln) for ln in rest.splitlines()[-2:])
    assert [s["state"] for s in live["live"]["streams"]] == ["decode", "decode"]
    streams = show["detail"]["showcase"]["streams"]
    assert [s["state"] for s in streams] == ["stopped", "stopped"] and all(s["text"] for s in streams)


async def test_llm_showcase_job_runs_through_the_agent(tmp_path, fake_streams):
    job = make_job(tmp_path, "llm-showcase", {"model": "m", "temperature": 1.2, "thinking": True})
    calls = capture(job)
    await jobs.llm_showcase(job, job.params)
    assert calls[0]["argv"][-14:] == [
        "--base-url",
        "http://127.0.0.1:8000",
        "--streams",
        "4",
        "--prompt-type",
        "text",
        "--max-tokens",
        "512",
        "--temperature",
        "1.2",
        "--model",
        "m",
        "--fill-to-max",
        "--thinking",
    ]
    url, _ = fake_streams()
    r = make_runner(tmp_path / "r")
    params = {"base_url": url, "streams": 2, "max_tokens": 64, "fill_to_max": False}
    await r.start(req(bench_id="llm-showcase", params=params))
    await r.current.task
    st = r.get("r1")
    assert st.status == "succeeded", st.error
    assert st.live["showcase"] is True and [s["state"] for s in st.live["streams"]] == ["done", "done"]
    assert [s["tokens"] for s in st.detail["showcase"]["streams"]] == [64, 64]
    assert {x.metric for x in st.results} == {"output_tok_s", "decode_tok_s", "ttft_p50_ms"}


async def test_catalog_flags_cpu_smoke_mode_only_where_it_applies(tmp_path):
    r = make_runner(tmp_path, payload_device="cpu")
    notes = {s.id: "SMOKE MODE" in s.description for s in await r.catalog()}
    assert notes == {b: b in ("gpu-matmul", "mem-bandwidth", "thermal-soak") for b in specs.REGISTRY}
    assert not any("SMOKE MODE" in s.description for s in await make_runner(tmp_path).catalog())


async def test_cancel_dominates_timeout_in_execute(tmp_path):
    started = asyncio.Event()

    async def slow(job: Job, _p) -> None:
        started.set()
        try:
            await asyncio.sleep(10)
        finally:
            await asyncio.sleep(0.05)

    r = make_runner(tmp_path, {"cpu-throughput": slow})
    r.timeout_s = 0.08
    await r.start(req("r-dom"))
    await started.wait()
    # Cancel before timeout finishes cleanup: final status must be "cancelled", never "failed".
    r.cancel("r-dom")
    await r.current.task
    st = r.get("r-dom")
    assert st is not None and st.status == "cancelled"


async def test_cancel_during_slow_env_probe_aborts_start_before_launching(tmp_path):
    launched = False
    in_probe = asyncio.Event()
    release_probe = asyncio.Event()

    async def slow_probe(fresh: bool = False) -> probes.Env:
        in_probe.set()
        await release_probe.wait()
        return probes.Env()

    async def never_run(job: Job, _p) -> None:
        nonlocal launched
        launched = True

    r = make_runner(tmp_path, {"cpu-throughput": never_run})
    r.env = slow_probe  # type: ignore[method-assign]
    start_task = asyncio.create_task(r.start(req("r-pre")))
    await in_probe.wait()
    assert r.cancel("r-pre") is not None
    release_probe.set()
    st = await start_task
    assert st.status == "cancelled"
    assert launched is False
    assert r.current is None
    assert r.get("r-pre") is not None and r.get("r-pre").status == "cancelled"
