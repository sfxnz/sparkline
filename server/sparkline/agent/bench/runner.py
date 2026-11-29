"""Benchmark runner: one job at a time per node, subprocesses in their own process group, JSON-line payloads.

Lifecycle: ``start`` validates (bench id, run id, role, params, availability) and returns the initial
``NodeBenchState``; the job runs as an asyncio task. Cancel and timeout terminate the process group (SIGTERM,
then SIGKILL after ``kill_grace_s``), force-remove any container the job started, and delete the run's work
directory. State changes are published as {"type":"bench","node_id":..,"run":NodeBenchState}, at most twice
per second, and always immediately on status/ready changes.

Containers carry the labels ``sparkline.bench=<run id>`` and ``sparkline.node=<node id>``. At agent start-up
and before every start, ``sweep`` removes labelled containers and marked work directories that a killed agent
left behind; a start is refused while such a container cannot be removed.
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import json
import logging
import os
import re
import shutil
import sys
import time
from collections import deque
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Literal

from pydantic import ValidationError

from ...common.netutil import is_private
from ...common.schema import (
    BenchResult,
    BenchSpec,
    BenchStartRequest,
    NodeBenchState,
    NodeInfo,
    Problem,
    Sample,
)
from ..exec import (
    ThrottledPublisher,
    read_chunked_lines,
    run_command_lines,
    shielded_cleanup,
    terminate_process_group,
)
from ..workload import WorkloadCoordinator
from . import metadata, probes
from .parsers import parse_json_line
from .specs import REGISTRY, Bench, Params, validation_message

log = logging.getLogger(__name__)

RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
LOG_TAIL = 50
HISTORY = 20
PUBLISH_MIN_S = 0.5
DOCKER_CMD_TIMEOUT_S = 30.0
MAX_JSON_LINE_BYTES = 2 * 1024 * 1024
WORK_MARKER = ".sparkline-bench-run"  # marks a run's work dir, so the sweep only ever deletes those
CPU_SMOKE_BENCHES = ("gpu-matmul", "mem-bandwidth", "thermal-soak")  # the payloads that honour --device cpu
LIVE_MAX_BYTES = 256 * 1024  # compact JSON of one {"live": ...} snapshot; it is re-sent with every publish
DETAIL_MAX_BYTES = 1024 * 1024  # compact JSON of a run's whole detail
JSON_MAX_DEPTH = 64  # live/detail nesting; pydantic can't serialize > 255 levels or load stored runs > ~197

JobLifecycle = Literal["starting", "running", "cancelling", "timing_out", "cleaning_up", "done"]


class BenchError(Exception):
    def __init__(self, problem: Problem) -> None:
        super().__init__(problem.message)
        self.problem = problem


class Rejected(Exception):
    """Start request refused: HTTP status + Problem."""

    def __init__(self, status: int, problem: Problem) -> None:
        super().__init__(problem.message)
        self.status = status
        self.problem = problem


JobFn = Callable[["Job", Any], Awaitable[None]]


def _too_deep(value: Any) -> bool:
    """Whether a parsed JSON value nests objects/arrays more than JSON_MAX_DEPTH levels deep (walked level
    by level, as json.loads accepts deeper documents than Python's recursion limit)."""
    level: list[Any] = [value]
    for _ in range(JSON_MAX_DEPTH):
        nested = [v for v in level if isinstance(v, dict | list)]
        if not nested:
            return False
        level = [c for v in nested for c in (v.values() if isinstance(v, dict) else v)]
    return any(isinstance(v, dict | list) for v in level)


class Job:
    """Context handed to a bench function: progress/results/logging and subprocess helpers."""

    def __init__(
        self,
        runner: BenchRunner,
        req: BenchStartRequest,
        bench: Bench,
        params: Params,
        env: probes.Env,
        gpu: probes.GpuTarget | None = None,
    ) -> None:
        self.runner = runner
        self.req = req
        self.bench = bench
        self.params = params
        self.env: probes.Env = env
        self.gpu = gpu
        self.info: NodeInfo = runner.info()
        self.node_id = runner.node_id
        self.dir = Path(runner.work_dir) / req.run_id
        self.containers: set[str] = set()
        self.docker_killed = False  # a `docker run` CLI was signalled: dockerd may still finish creating it
        self.expect_results = True
        self.payload_error: Problem | None = None
        self.gauges: dict[str, float] = {}  # latest {"gauge": ...} values from the payload
        self.estimate = bench.estimate_on(params, self.info)
        self.timeout_s = self.estimate.timeout_s
        self._log: deque[str] = deque(maxlen=LOG_TAIL)
        self._logged_once: set[str] = set()
        self.task: asyncio.Task | None = None
        self.lifecycle: JobLifecycle = "starting"
        self.begun = False  # the task has started executing (cancelling before that never reaches it)
        self.cancel_requested = False
        self._detail_cache: tuple[dict[str, Any], str] | None = None
        self.state = NodeBenchState(
            run_id=req.run_id,
            bench_id=bench.id,
            node_id=runner.node_id,
            role=req.role,
            status="running",
            phase="Starting",
            started_ts=time.time(),
        )

    # -- state ---------------------------------------------------------------------------------------------
    def changed(self, immediate: bool = False) -> None:
        self.runner._changed(self, immediate)

    def progress(self, p: float, phase: str | None = None) -> None:
        self.state.progress = min(1.0, max(0.0, float(p)))
        if phase is not None:
            self.state.phase = phase[:200]
        self.changed()

    def log(self, line: str) -> None:
        self._log.append(line.rstrip()[:500])
        self.state.log_tail = list(self._log)
        self.changed()

    def _log_once(self, line: str) -> None:
        """Payload mistakes may repeat on every line: log each once per job, not a flooded log tail."""
        if line not in self._logged_once:
            self._logged_once.add(line)
            self.log(line)

    def _usable_object(self, what: str, value: Any) -> bool:
        """live/detail values must be JSON objects nested at most JSON_MAX_DEPTH levels."""
        if not isinstance(value, dict):
            self._log_once(f"{what} is not a JSON object, ignored")
            return False
        if _too_deep(value):
            self._log_once(f"{what} nested too deeply, dropped")
            return False
        return True

    def add_result(self, **kw: Any) -> None:
        kw.setdefault("node_id", self.node_id)
        if self.runner.payload_device == "cpu" and self.bench.id in CPU_SMOKE_BENCHES:
            # Every result of a CPU smoke run (payload or agent-computed, e.g. soak clocks of an unloaded GPU)
            # is flagged, so it is never compared with a GPU baseline.
            kw["extras"] = {**(kw.get("extras") or {}), "smoke": True}
        self.state.results.append(BenchResult(**kw))
        self.changed()

    def set_ready(self) -> None:
        if not self.state.ready:
            self.state.ready = True
            self.changed(immediate=True)

    def append_series(self, series: dict[str, list[float]]) -> None:
        for k, vals in series.items():
            self.state.series.setdefault(str(k)[:64], []).extend(float(v) for v in vals)
        self.changed()

    def handle(self, msg: dict[str, Any]) -> None:
        """One payload JSON line."""
        if "progress" in msg:
            self.progress(msg["progress"], msg.get("phase"))
        elif "phase" in msg:
            self.progress(self.state.progress, msg["phase"])
        if isinstance(msg.get("result"), dict):
            try:
                self.add_result(**msg["result"])
            except (TypeError, ValidationError) as e:
                self.log(f"invalid result from payload ignored: {e}")
        if isinstance(msg.get("series"), dict):
            self.append_series(msg["series"])
        if isinstance(msg.get("gauge"), dict):
            for k, v in msg["gauge"].items():
                with contextlib.suppress(TypeError, ValueError):
                    self.gauges[str(k)[:64]] = float(v)
        if "live" in msg and self._usable_object("live snapshot", msg["live"]):
            if len(json.dumps(msg["live"], separators=(",", ":"))) > LIVE_MAX_BYTES:
                self._log_once("live snapshot too large, dropped")
            else:
                self.state.live = msg["live"]  # replaced wholesale
                self.changed()
        if "detail" in msg and self._usable_object("detail", msg["detail"]):
            detail = {**self.state.detail, **msg["detail"]}  # top-level keys replace
            encoded = json.dumps(detail, separators=(",", ":"))
            if len(encoded) > DETAIL_MAX_BYTES:
                self._log_once("detail too large, dropped")
            else:
                self.state.detail = detail
                self._detail_cache = (detail, encoded)
                self.changed()
        if "log" in msg:
            self.log(str(msg["log"]))
        if msg.get("ready"):
            self.set_ready()
        if isinstance(msg.get("error"), dict):
            err = msg["error"]
            self.payload_error = Problem(
                message=str(err.get("message", "Benchmark failed")),
                cause=str(err.get("cause", "")),
                fix=str(err.get("fix", "")),
            )

    def make_dir(self) -> Path:
        """The run's work directory, created with the marker that lets a later sweep recognise it."""
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / WORK_MARKER).touch()
        return self.dir

    # -- argv builders ---------------------------------------------------------------------------------
    def container_name(self) -> str:
        return f"sparkline-bench-{self.req.run_id}"

    def docker_argv(
        self,
        script: str,
        args: list[str],
        *,
        gpus: bool = True,
        infiniband: bool = False,
        env: dict[str, str] | None = None,
    ) -> list[str]:
        argv = ["docker", "run", "--rm", "--name", self.container_name()]
        argv += ["--label", f"sparkline.bench={self.req.run_id}", "--label", f"sparkline.node={self.node_id}"]
        if gpus:
            assert self.gpu is not None, f"{self.bench.id} has no GPU to give its container"
            argv += ["--gpus", self.gpu.docker_gpus]
        argv += ["--ipc=host", "--ulimit", "memlock=-1", "--network", "host"]
        if infiniband:
            argv += ["--device", "/dev/infiniband"]
        for k, v in {"PYTHONDONTWRITEBYTECODE": "1", **(env or {})}.items():
            argv += ["-e", f"{k}={v}"]
        argv += ["-v", f"{self.runner.payload_dir}:/payloads:ro", self.runner.image]
        return argv + ["python3", "-u", f"/payloads/{script}", "--json", *args]

    def host_argv(self, script: str, args: list[str]) -> list[str]:
        return [self.runner.python, "-u", os.path.join(self.runner.payload_dir, script), "--json", *args]

    # -- subprocesses ----------------------------------------------------------------------------------
    async def run(
        self,
        argv: list[str],
        *,
        check: bool = True,
        ready_port: int | None = None,
    ) -> tuple[int, list[str]]:
        """Run argv (never through a shell) in its own session; JSON lines -> handle(), other lines -> log.

        Returns (exit code, all output lines). Cancellation terminates the whole process group.
        """
        await asyncio.to_thread(self.make_dir)
        if argv[:2] == ["docker", "run"]:
            self.containers.add(self.container_name())
        env = {**os.environ, "PYTHONUNBUFFERED": "1"}
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
                cwd=self.dir,
                env=env,
            )
        except FileNotFoundError as e:
            raise BenchError(
                Problem(
                    message=f"{argv[0]} is not installed on {self.node_id}",
                    cause=str(e),
                    fix=f"Install {argv[0]} on {self.node_id} or check the agent's PATH",
                )
            ) from None
        lines: deque[str] = deque(maxlen=5000)
        watcher = asyncio.create_task(self._watch_port(ready_port, proc)) if ready_port else None
        assert proc.stdout is not None
        stdout = proc.stdout

        def on_raw(raw: bytes) -> None:
            line = raw.decode(errors="replace")
            lines.append(line)
            msg = parse_json_line(line)
            if msg is not None:
                self.handle(msg)
            elif line.strip():
                self.log(line)

        async def read() -> None:
            await read_chunked_lines(stdout, on_raw, max_line_bytes=MAX_JSON_LINE_BYTES)

        try:
            await read()
            rc = await proc.wait()
        finally:
            if watcher:
                watcher.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await watcher
            if await self.runner._terminate(proc) and argv[:2] == ["docker", "run"]:
                self.docker_killed = True
            # Cancelled or timed out: keep what the payload printed while exiting (its last live snapshot, a
            # log line). It has exited, so this ends at once; the bound covers a straggler holding the pipe.
            with contextlib.suppress(Exception):
                async with asyncio.timeout(1):
                    await read()
        if check and rc != 0:
            raise BenchError(self.payload_error or self._exit_problem(argv, rc, list(lines)))
        return rc, list(lines)

    async def _watch_port(self, port: int, proc: asyncio.subprocess.Process) -> None:
        while proc.returncode is None:
            if await asyncio.to_thread(probes.port_listening, port):
                self.set_ready()
                return
            await asyncio.sleep(0.2)

    def _exit_problem(self, argv: list[str], rc: int, lines: list[str]) -> Problem:
        text = "\n".join(lines[-40:])
        node, image = self.node_id, self.runner.image
        last = next((ln.strip() for ln in reversed(lines) if ln.strip()), "no output")[:300]
        if "Unable to find image" in text or "No such image" in text or "pull access denied" in text:
            return Problem(
                message=f"Benchmark image not present on {node}",
                cause=f"{image} is not in the local Docker image store",
                fix=f"docker pull {image} on {node}",
            )
        if "could not select device driver" in text or "nvidia-container-cli" in text:
            return Problem(
                message=f"Docker cannot give the container the GPU on {node}",
                cause=last,
                fix=f"Check the NVIDIA Container Toolkit on {node}: `docker run --rm --gpus all {image} "
                "nvidia-smi`",
            )
        if "Cannot connect to the Docker daemon" in text or "permission denied while trying" in text:
            return Problem(
                message=f"Docker is not reachable on {node}",
                cause=last,
                fix="Check `systemctl status docker` and that the agent's user is in the `docker` group",
            )
        if "is already in use by container" in text:
            return Problem(
                message=f"A container named {self.container_name()} already exists on {node}",
                cause=last,
                fix=f"docker rm -f {self.container_name()} on {node}, then run again",
            )
        if "CUDA out of memory" in text or "OutOfMemoryError" in text:
            return Problem(
                message=f"Not enough free GPU memory on {node}",
                cause=last,
                fix="Stop other GPU workloads or choose smaller sizes, then run again",
            )
        return Problem(
            message=f"{self.bench.name} failed on {node}",
            cause=f"{os.path.basename(argv[0])} exited with code {rc}: {last}",
            fix=f"See the log tail; if it keeps failing, check `journalctl -u sparkline-agent` on {node}",
        )

    async def cleanup(self) -> None:
        for name in sorted(self.containers):
            await self.runner._docker_rm(name)
        if self.docker_killed:
            # The CLI died before dockerd finished `create`: the container appears after `rm -f` ran (and
            # --rm never applies to a container that was never started). Remove late arrivals by label.
            await self.runner._remove_late(self.req.run_id)
        self.containers.clear()
        await asyncio.to_thread(shutil.rmtree, self.dir, True)


class BenchRunner:
    def __init__(
        self,
        node_id: str,
        info: Callable[[], NodeInfo],
        latest: Callable[[], Sample | None],
        publish: Callable[[str], None],
        image: str,
        work_dir: str,
        jobs: dict[str, JobFn] | None = None,
        payload_dir: str = metadata.PAYLOAD_DIR,
        python: str = sys.executable,
        docker_sock: str = probes.DOCKER_SOCK,
        kill_grace_s: float = 5.0,
        env_ttl_s: float = 30.0,
        probe: Callable[[], probes.Env] | None = None,
        payload_device: str = "cuda",
        docker: str = "docker",
        late_container_s: float = 3.0,
        coordinator: WorkloadCoordinator | None = None,
    ) -> None:
        if jobs is None:
            from .jobs import JOBS

            jobs = JOBS
        self.node_id = node_id
        self.info = info
        self.latest = latest
        self.publish = publish
        self.image = image
        self.work_dir = work_dir
        self.jobs = jobs
        self.payload_dir = payload_dir
        self.python = python
        self.docker_sock = docker_sock
        self.kill_grace_s = kill_grace_s
        self.env_ttl_s = env_ttl_s
        self.payload_device = payload_device  # "cpu" only for code-path smoke tests of GPU payloads
        self.docker = docker  # the CLI used for housekeeping (ps / rm); tests swap in a fake
        self.late_container_s = late_container_s
        self._coordinator = coordinator or WorkloadCoordinator(node_id)
        self._start_lock = asyncio.Lock()
        self._probe = probe or (
            lambda: probes.probe(self.info(), self.image, self.work_dir, self.docker_sock)
        )
        self._env: tuple[float, probes.Env] | None = None
        self.current: Job | None = None
        self._starting_run_id: str | None = None
        self._starting_bench_id: str | None = None
        self._cancelled_pending: deque[str] = deque(maxlen=HISTORY * 2)
        self.finished: deque[NodeBenchState] = deque(maxlen=HISTORY)
        self._pub = ThrottledPublisher[Job](
            self._publish_job, min_interval_s=PUBLISH_MIN_S, label="bench state"
        )

    def bind_coordinator(self, coordinator: WorkloadCoordinator) -> None:
        self._coordinator = coordinator
        if self.current is not None:
            st = self.current.state
            self._coordinator.bench_phase = "running"
            from ..workload import BenchSlot

            self._coordinator.bench_slot = BenchSlot(bench_id=st.bench_id, run_id=st.run_id, status=st.status)

    # -- catalog ---------------------------------------------------------------------------------------
    async def env(self, fresh: bool = False) -> probes.Env:
        now = time.monotonic()
        if fresh or self._env is None or now - self._env[0] > self.env_ttl_s:
            self._env = (now, await asyncio.to_thread(self._probe))
        return self._env[1]

    async def catalog(self) -> list[BenchSpec]:
        env = await self.env()
        info = self.info()
        options = {self.node_id: probes.gpu_options(self.node_id, info)}
        out = []
        for b in REGISTRY.values():
            problem, note = probes.availability(b.id, env)
            if self.payload_device == "cpu" and b.id in CPU_SMOKE_BENCHES:
                note = (
                    f"{note} SMOKE MODE: this agent runs GPU payloads on the CPU (bench_payload_device = "
                    '"cpu"); tiny sizes, results are flagged smoke and are not GPU measurements.'
                ).strip()
            no_estimate = [] if b.grounded_on(info) else [self.node_id]
            out.append(b.spec({self.node_id: problem}, note, options, no_estimate))
        return out

    # -- lifecycle -------------------------------------------------------------------------------------
    def _reject(self, status: int, message: str, cause: str, fix: str) -> Rejected:
        return Rejected(status, Problem(message=message, cause=cause, fix=fix))

    def _check_role(self, bench: Bench, req: BenchStartRequest) -> None:
        if req.role not in bench.roles:
            raise self._reject(
                422,
                f"{bench.name} cannot run in role '{req.role}'",
                f"Allowed roles: {', '.join(bench.roles)}",
                "Start it from the Sparkline console, which assigns roles",
            )
        if req.peer_ip is not None:
            try:
                ok = is_private(str(ipaddress.ip_address(req.peer_ip)))
            except ValueError:
                ok = False
            if not ok:
                raise self._reject(
                    422,
                    "Peer address refused",
                    f"{req.peer_ip!r} is not a private IP address",
                    "Use the peer's ConnectX-7 rail address",
                )
        if req.peer_port is not None and not 1024 <= req.peer_port <= 65535:
            raise self._reject(
                422, "Peer port refused", f"{req.peer_port} is outside 1024-65535", "Pick 1024-65535"
            )
        if req.role == "client" and req.peer_ip is None:
            raise self._reject(422, "Missing server address", "role 'client' needs peer_ip", "Send peer_ip")
        if req.role == "rank":
            ws = req.world_size
            if ws is None or req.rank is None or not (bench.min_nodes <= ws <= (bench.max_nodes or ws)):
                raise self._reject(
                    422,
                    "Invalid rank",
                    f"rank={req.rank} world_size={ws}",
                    f"world_size must be {bench.min_nodes}",
                )
            if not 0 <= req.rank < ws or (req.rank != 0 and req.peer_ip is None):
                raise self._reject(
                    422,
                    "Invalid rank",
                    f"rank={req.rank} world_size={ws} peer_ip={req.peer_ip}",
                    "Send the master IP",
                )

    async def start(self, req: BenchStartRequest) -> NodeBenchState:
        async with self._start_lock:  # one start at a time: the sweep must not race another start
            return await self._start(req)

    async def _start(self, req: BenchStartRequest) -> NodeBenchState:
        bench = REGISTRY.get(req.bench_id)
        if bench is None or req.bench_id not in self.jobs:
            raise self._reject(
                422, f"Unknown benchmark '{req.bench_id}'", "Not in this agent's registry", "Update the agent"
            )
        if not RUN_ID_RE.match(req.run_id):
            raise self._reject(
                422, "Invalid run id", f"{req.run_id!r}", "Use 1-64 letters, digits, '.', '_' or '-'"
            )
        try:
            params = bench.validate(req.params)
        except ValidationError as e:
            raise self._reject(
                422, f"Invalid parameters for {bench.name}", validation_message(e), "Correct the parameters"
            ) from None
        self._check_role(bench, req)
        uses_gpu = bench.uses_gpu(params)
        if req.gpu_index is not None and not uses_gpu:
            raise Rejected(422, probes.unused_gpu(bench.name, bench.gpu, req.gpu_index))
        if any(s.run_id == req.run_id for s in self.finished):
            raise self._reject(409, "Run id already used", req.run_id, "Use a new run id")
        if (busy := await self._coordinator.reserve_bench_start(bench.id, req.run_id)) is not None:
            raise Rejected(409, busy)
        self._starting_run_id = req.run_id
        self._starting_bench_id = bench.id
        committed = False
        try:
            if self.current is not None:
                cur = self.current.state
                raise self._reject(
                    409,
                    f"A benchmark is already running on {self.node_id}",
                    f"{cur.bench_id} (run {cur.run_id}) is {cur.status}",
                    "Wait for it to finish or cancel it",
                )
            left = await self.sweep()
            if left:
                raise self._reject(
                    409,
                    f"A benchmark container from an earlier run is still on {self.node_id}",
                    f"docker could not remove {', '.join(left)}",
                    f"Run `docker rm -f {' '.join(left)}` on {self.node_id}, then run again",
                )
            env = await self.env(fresh=True)
            problem, _ = probes.availability(bench.id, env)
            if problem is not None:
                raise Rejected(422, problem)
            gpu = probes.resolve_gpu(self.node_id, self.info(), req.gpu_index) if uses_gpu else None
            if isinstance(gpu, Problem):
                raise Rejected(422, gpu)
            await asyncio.to_thread(metadata.suite_hashes)  # cached; the first call runs git
            if self.current is not None:  # re-check after the awaits
                raise self._reject(
                    409, f"A benchmark is already running on {self.node_id}", "", "Wait or cancel"
                )
            if req.run_id in self._cancelled_pending:
                # A cancel arrived while start was in flight (e.g. slow probe/sweep or console timeout):
                # record cancelled immediately without launching the payload.
                now = time.time()
                cancelled = NodeBenchState(
                    run_id=req.run_id,
                    bench_id=bench.id,
                    node_id=self.node_id,
                    role=req.role,
                    status="cancelled",
                    phase="Cancelled",
                    started_ts=now,
                    finished_ts=now,
                )
                self.finished.appendleft(cancelled)
                self._publish_state(cancelled)
                return cancelled.model_copy(deep=True)
            job = Job(self, req, bench, params, env, gpu)
            docker = "docker" in bench.requires
            est = job.estimate
            job.state.metadata = {
                **metadata.static(
                    job.info, self.image if docker else None, env.image_id if docker else None, gpu
                ),
                "params": params.model_dump(),
                "role": req.role,
                "rank": req.rank,
                "world_size": req.world_size,
                "peer_node": req.peer_node,
                "peer_ip": req.peer_ip,
                "timeout_s": job.timeout_s,
                "est_duration_s": round(est.seconds, 1) if est.grounded else None,
                "start": metadata.telemetry(self.latest(), gpu),
                "started_ts": job.state.started_ts,
            }
            self.current = job
            await self._coordinator.mark_bench_running(bench.id, req.run_id)
            committed = True
            job.task = asyncio.create_task(self._execute(job, self.jobs[bench.id]))
            job.changed(immediate=True)
            return job.state.model_copy(deep=True)
        finally:
            self._starting_run_id = None
            self._starting_bench_id = None
            if not committed:
                self._coordinator.mark_bench_idle(req.run_id)

    async def _execute(self, job: Job, fn: JobFn) -> None:
        job.begun = True
        job.lifecycle = "cancelling" if job.cancel_requested else "running"
        status, error = "succeeded", None
        try:
            if job.cancel_requested:
                raise asyncio.CancelledError
            async with asyncio.timeout(job.timeout_s) as tmo:
                try:
                    await fn(job, job.params)
                except TimeoutError:
                    if tmo.expired():
                        raise
                    raise BenchError(
                        Problem(
                            message=f"{job.bench.name} timed out talking to a peer or service",
                            cause="A network operation timed out",
                            fix="Check the peer node and the endpoint, then run again",
                        )
                    ) from None
            if job.expect_results and not job.state.results:
                raise BenchError(
                    job.payload_error
                    or Problem(
                        message=f"{job.bench.name} produced no results on {job.node_id}",
                        cause="The benchmark finished without reporting a measurement",
                        fix="See the log tail for details",
                    )
                )
        except TimeoutError:
            if job.cancel_requested:
                # Cancel always dominates timeout: a cancel that landed during the grace wait must not
                # misclassify a user-cancelled run as a timeout failure.
                status = "cancelled"
                task = asyncio.current_task()
                if task is not None:
                    task.uncancel()
            else:
                job.lifecycle = "timing_out"
                status = "failed"
                est = job.estimate
                error = Problem(
                    message=f"{job.bench.name} timed out on {job.node_id}",
                    cause=f"Still running after {job.timeout_s:.0f} s"
                    + (f" (estimate {est.seconds:.0f} s)" if est.grounded else ""),
                    fix="Check the log tail; another workload may be competing for the GPU or link. "
                    "Run again when the node is idle.",
                )
        except asyncio.CancelledError:
            status = "cancelled"
            task = asyncio.current_task()
            if task is not None:
                task.uncancel()
        except BenchError as e:
            status, error = "failed", e.problem
        except Exception as e:
            log.exception("benchmark %s crashed", job.bench.id)
            status = "failed"
            error = Problem(
                message=f"{job.bench.name} crashed on {job.node_id}",
                cause=f"{type(e).__name__}: {e}",
                fix="This is a bug in the agent's benchmark code; the log tail has details",
            )
        finally:
            job.lifecycle = "cleaning_up"
            await self._cleanup(job)
        if job.cancel_requested and status == "failed" and error is not None and "timed out" in error.message:
            status, error = "cancelled", None
        job.lifecycle = "done"
        st = job.state
        st.status = status  # type: ignore[assignment]
        st.error = error
        st.finished_ts = time.time()
        if status == "succeeded":
            st.progress = 1.0
            st.phase = "Done"
        else:
            st.phase = {"cancelled": "Cancelled", "failed": "Failed"}[status]
        st.metadata["end"] = metadata.telemetry(self.latest(), job.gpu)
        st.metadata["finished_ts"] = st.finished_ts
        self.finished.appendleft(st)
        self.current = None
        self._coordinator.mark_bench_idle(job.req.run_id)
        self._changed(job, immediate=True)

    async def _cleanup(self, job: Job) -> None:
        """Run job.cleanup() to the end even if this task is cancelled again meanwhile: the bookkeeping after
        it must always happen, or the node stays 'busy' for good."""
        await shielded_cleanup(job.cleanup(), f"benchmark cleanup for {job.req.run_id}")

    async def sweep(self) -> list[str]:
        """Remove bench containers and work directories left by an earlier agent process (e.g. one that was
        OOM-killed mid-run: dockerd keeps its container running). Returns the ids that could not be removed.

        Only called while no job runs (agent start-up, and start() under the start lock)."""
        if self.current is not None:
            return []
        ids = await self._labelled_containers()
        for cid in ids:
            log.warning("removing leftover benchmark container %s", cid)
            await self._docker_rm(cid)
        left = await self._labelled_containers() if ids else []
        work = Path(self.work_dir)

        def _sweep_dirs() -> None:
            with contextlib.suppress(OSError):
                for d in work.iterdir():
                    if d.is_dir() and not d.is_symlink() and (d / WORK_MARKER).is_file():
                        log.warning("removing leftover benchmark work directory %s", d)
                        shutil.rmtree(d, ignore_errors=True)

        await asyncio.to_thread(_sweep_dirs)
        return left

    async def _labelled_containers(self, run_id: str | None = None) -> list[str]:
        """Ids of this node's bench containers (all, or one run's), in any state. [] if docker is unusable."""
        label = f"sparkline.bench={run_id}" if run_id else "sparkline.bench"
        argv = [self.docker, "ps", "-aq", "--filter", f"label={label}"]
        argv += ["--filter", f"label=sparkline.node={self.node_id}"]
        out: list[str] = []
        try:
            rc, timed_out, _ = await run_command_lines(
                argv,
                on_line=lambda raw: out.extend(raw.decode(errors="replace").split()),
                timeout=DOCKER_CMD_TIMEOUT_S,
                kill_grace_s=min(self.kill_grace_s, 2.0),
                stderr_devnull=True,
            )
        except OSError as e:
            log.debug("docker ps failed: %s", e)
            return []
        return out if not timed_out and rc == 0 else []

    async def _remove_late(self, run_id: str) -> None:
        """After a killed `docker run`, remove the run's container if dockerd creates it within the window."""
        deadline = time.monotonic() + self.late_container_s
        while True:
            for cid in await self._labelled_containers(run_id):
                await self._docker_rm(cid)
            if time.monotonic() >= deadline:
                return
            await asyncio.sleep(0.25)

    def get(self, run_id: str) -> NodeBenchState | None:
        if self.current is not None and self.current.state.run_id == run_id:
            return self.current.state.model_copy(deep=True)
        return next((s for s in self.finished if s.run_id == run_id), None)

    def cancel(self, run_id: str) -> NodeBenchState | None:
        job = self.current
        if job is not None and job.state.run_id == run_id:
            if job.task is not None and not job.task.done() and not job.cancel_requested:
                # Once only: a second CancelledError would land in the SIGTERM grace wait or the cleanup.
                job.lifecycle = "cancelling"
                job.state.phase = "Cancelling"
                job.cancel_requested = True
                if job.begun:
                    job.task.cancel()
                job.changed(immediate=True)
            return job.state.model_copy(deep=True)
        if run_id not in self._cancelled_pending:
            self._cancelled_pending.append(run_id)
        if self._starting_run_id == run_id:
            return NodeBenchState(
                run_id=run_id,
                bench_id=self._starting_bench_id or "",
                node_id=self.node_id,
                status="running",
                phase="Cancelling",
            )
        return self.get(run_id)

    async def shutdown(self) -> None:
        job = self.current
        if job is not None and job.task is not None:
            self.cancel(job.state.run_id)
            await asyncio.wait({job.task}, timeout=self.kill_grace_s + DOCKER_CMD_TIMEOUT_S + 5.0)
        self._pub.cancel()

    # -- processes -------------------------------------------------------------------------------------
    async def _terminate(self, proc: asyncio.subprocess.Process) -> bool:
        return await terminate_process_group(proc, self.kill_grace_s)

    async def _docker_rm(self, name: str) -> None:
        try:
            rc, timed_out, _ = await run_command_lines(
                [self.docker, "rm", "-f", name],
                timeout=DOCKER_CMD_TIMEOUT_S,
                kill_grace_s=min(self.kill_grace_s, 2.0),
            )
            if timed_out:
                log.warning("docker rm -f %s timed out after %.0f s", name, DOCKER_CMD_TIMEOUT_S)
            elif rc != 0:
                log.debug("docker rm -f %s exited %d", name, rc)
        except OSError as e:
            log.warning("docker rm -f %s failed: %s", name, e)

    # -- publishing ------------------------------------------------------------------------------------
    def _changed(self, job: Job, immediate: bool = False) -> None:
        self._pub.schedule(job, immediate=immediate)

    def _serialize_job(self, job: Job) -> str:
        st = job.state
        if not st.detail:
            return st.model_dump_json()
        cache = job._detail_cache
        if cache is None or cache[0] is not st.detail:
            encoded = json.dumps(st.detail, separators=(",", ":"))
            job._detail_cache = (st.detail, encoded)
        else:
            encoded = cache[1]
        base = st.model_dump_json(exclude={"detail"})
        return f'{base[:-1]},"detail":{encoded}}}'

    def _publish_job(self, job: Job) -> None:
        msg = f'{{"type":"bench","node_id":{json.dumps(self.node_id)},"run":{self._serialize_job(job)}}}'
        self.publish(msg)

    def _publish_state(self, st: NodeBenchState) -> None:
        msg = f'{{"type":"bench","node_id":{json.dumps(self.node_id)},"run":{st.model_dump_json()}}}'
        try:
            self.publish(msg)
        except Exception:
            log.exception("publishing bench state failed")
