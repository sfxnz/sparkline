"""Benchmark orchestration: catalog merge, run dispatch to agents, aggregation, cancel, baselines/regressions.

A ``BenchBackend`` talks to one node's bench runner: ``AgentBackend`` over HTTP to sparkline-agent, or the
demo simulation (demo_bench.DemoBench). Per-node ``NodeBenchState`` updates arrive from the agent stream
(``NodeSource.on_bench``), from the backend directly (demo), or from polling, and are folded into one
``BenchRun`` per run, persisted in SQLite and broadcast to browsers (<= 2/s, terminal always).
"""

from __future__ import annotations

import asyncio
import builtins
import contextlib
import csv
import io
import json
import logging
import secrets
import statistics
import time
from collections.abc import Callable, Coroutine, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

import httpx
from pydantic import ValidationError

from ..agent.bench.specs import REGISTRY as AGENT_REGISTRY
from ..common.netutil import rails
from ..common.schema import (
    BenchCreate,
    BenchResult,
    BenchRun,
    BenchSpec,
    BenchStartRequest,
    Event,
    GpuOption,
    NodeBenchState,
    NodeInfo,
    Problem,
)
from ..common.throttle import LIMITING_MASK
from .bench_compare import comparison_issues, prepare_inference, result_method
from .bench_store import BenchStore
from .cluster import Cluster
from .nodes import AuthRejected, classify
from .workload import ClusterWorkload

log = logging.getLogger("sparkline.console.bench")

RunLifecycle = Literal["dispatching", "waiting_ready", "running", "cancelling", "finalized"]
NodeTrack = Literal["unstarted", "start_in_flight", "live", "cancel_pending", "terminal"]
_STATUS_RANK = {"queued": 0, "running": 1, "succeeded": 2, "failed": 2, "cancelled": 2}
CANCEL_RETRY_BASE_S = 0.5
CANCEL_RETRY_CAP_S = 30.0

REGISTRY = [
    "gpu-matmul",
    "mem-bandwidth",
    "cpu-throughput",
    "nccl-allreduce",
    "rdma-bw-lat",
    "storage-fio",
    "llm-decode",
    "llm-prefill",
    "llm-inference",
    "llm-showcase",
    "tool-eval",
    "thermal-soak",
]
# One collective measured across the nodes: its results belong to the cluster (node_id None), not to rank 0.
CLUSTER_RESULTS = ("nccl-allreduce",)
TERMINAL = ("succeeded", "failed", "cancelled")
NCCL_PORT = 29620
READY_TIMEOUT_S = 30.0
CANCEL_TIMEOUT_S = 15.0
POLL_S = 5.0
TICK_S = 1.0
PERSIST_S = 10.0
BROADCAST_MIN_S = 0.5
CATALOG_TTL_S = 60.0
LOST_CANCEL_RETRY_S = 120.0
RECOVER_WAIT_S = 20.0
TELEMETRY_KEYS = ("util", "temp_c", "power_w", "sm_mhz", "throttle_mask")
TELEMETRY_MAX = 1800
TELEMETRY_STEP_S = 0.75  # agent samples at 1 Hz arrive 0.93-1.07 s apart; faster agents are thinned
LOG_TAIL = 60
_B36 = "0123456789abcdefghijklmnopqrstuvwxyz"
# Params added after release: left out of params_key while neutral, so older runs keep matching baselines.
KEY_NEUTRAL: dict[str, dict[str, Any]] = {
    "llm-inference": {"sweep": False},
    "tool-eval": {"trials": 1, "seed": ""},
}


class BenchError(Exception):
    """A request the console refuses, with the HTTP status and a human Problem."""

    def __init__(self, status: int, problem: Problem):
        super().__init__(problem.message)
        self.status = status
        self.problem = problem


def canonical(params: dict[str, Any]) -> str:
    return json.dumps(params, sort_keys=True, separators=(",", ":"))


def params_key(bench_id: str, params: dict[str, Any], gpu_uuid: dict[str, str | None] | None = None) -> str:
    """Baseline identity of validated params: canonical JSON, leaving out KEY_NEUTRAL params while neutral.
    llm-inference without a sweep counts the requests it sends (at least one per stream since 2026-10-21), so
    an older run with Requests below Concurrency, which sent fewer at once, is never compared with it."""
    neutral = KEY_NEUTRAL.get(bench_id, {})
    key = {k: v for k, v in params.items() if k not in neutral or v != neutral[k]}
    if bench_id == "llm-inference" and not params.get("sweep"):
        key["requests"] = max(params["requests"], params["concurrency"])
    if gpu_uuid:
        key["@gpu_uuid"] = gpu_uuid
    return canonical(key)


def new_run_id(now: float | None = None) -> str:
    """Short, lexicographically sortable by creation time: 9 base36 chars of ms + 3 random."""
    ms = int((time.time() if now is None else now) * 1000)
    s = ""
    while ms:
        ms, d = divmod(ms, 36)
        s = _B36[d] + s
    return s.rjust(9, "0") + "".join(secrets.choice(_B36) for _ in range(3))


def validate_params(spec: BenchSpec, params: dict[str, Any]) -> dict[str, Any]:
    """Check params against the spec (types, bounds, choices; unknown keys rejected) and fill defaults, so the
    same effective params always give the same params_key. Raises ValueError with a readable message."""
    known = {p.name: p for p in spec.params}
    unknown = sorted(set(params) - set(known))
    if unknown:
        raise ValueError(f"Unknown parameter(s) for {spec.id}: {', '.join(unknown)}")
    out: dict[str, Any] = {}
    for p in spec.params:
        v = params.get(p.name, p.default)
        where = f"{p.label} ({p.name})"
        if p.type == "int":
            if isinstance(v, float) and v.is_integer():
                v = int(v)
            if isinstance(v, bool) or not isinstance(v, int):
                raise ValueError(f"{where} must be a whole number")
        elif p.type == "float":
            if isinstance(v, bool) or not isinstance(v, int | float):
                raise ValueError(f"{where} must be a number")
            v = float(v)
        elif p.type == "bool":
            if not isinstance(v, bool):
                raise ValueError(f"{where} must be true or false")
        elif p.type == "enum":
            if not isinstance(v, str) or v not in (p.choices or []):
                raise ValueError(f"{where} must be one of {', '.join(p.choices or [])}")
        elif p.type == "multi":
            choices = p.choices or []
            if not isinstance(v, list) or not v or any(x not in choices for x in v):
                raise ValueError(f"{where} must be a non-empty selection from {', '.join(choices)}")
            v = [c for c in choices if c in v]  # canonical order, no duplicates
        elif p.type == "string" and (not isinstance(v, str) or len(v) > 500):
            raise ValueError(f"{where} must be text of at most 500 characters")
        if p.type in ("int", "float"):
            if p.min is not None and v < p.min:
                raise ValueError(f"{where} must be at least {p.min:g}")
            if p.max is not None and v > p.max:
                raise ValueError(f"{where} must be at most {p.max:g}")
        out[p.name] = v
    return out


def uses_gpu(bench_id: str, params: dict[str, Any]) -> bool:
    bench = AGENT_REGISTRY.get(bench_id)
    if bench is None:
        return True
    try:
        return bench.uses_gpu(bench.validate(params))
    except ValidationError:
        return bench.gpu


def validate_gpu_index(
    spec: BenchSpec, nodes: list[str], asked: dict[str, int], params: dict[str, Any]
) -> dict[str, GpuOption]:
    gpu = uses_gpu(spec.id, params)
    chosen: dict[str, GpuOption] = {}
    for n, i in asked.items():
        if n not in nodes:
            raise BenchError(
                400,
                Problem(
                    message=f"A GPU was chosen for {n}, which this run does not include",
                    cause=f"The run is on {', '.join(nodes)}",
                    fix="Choose GPUs only for the nodes the benchmark runs on",
                ),
            )
        opts = spec.gpu_options.get(n, [])
        if not opts:
            raise BenchError(
                400,
                Problem(
                    message=f"{n} offers no GPU to choose for {spec.name}",
                    cause=f"The agent on {n} lists no GPUs to choose from: the node has one GPU, or its "
                    "sparkline-agent predates GPU choice",
                    fix=f"Leave out the GPU for {n}, or update sparkline-agent on {n}",
                ),
            )
        if not gpu:
            raise BenchError(
                400,
                Problem(
                    message=f"{spec.name} measured from the CPU uses no GPU",
                    cause=f"GPU {i} was chosen for {n}, and the run measures from the CPU only",
                    fix=f"Leave out the GPU for {n}, or measure from the GPU",
                ),
            )
        opt = next((o for o in opts if o.index == i), None)
        if opt is None:
            raise BenchError(
                400,
                Problem(
                    message=f"GPU {i} is not offered on {n}",
                    cause=f"{n} offers GPU {', '.join(str(o.index) for o in opts)}",
                    fix="Choose one of the GPUs listed for the node",
                ),
            )
        if opt.problem is not None:
            raise BenchError(400, opt.problem)
        chosen[n] = opt
    if not gpu:
        return {}
    for n in nodes:
        first = next((o for o in spec.gpu_options.get(n, []) if o.problem is None), None)
        if n not in chosen and first is not None:
            chosen[n] = first
    return chosen


def rail_ip(info: NodeInfo | None, rail: str) -> str | None:
    n = rails(info).get(rail) if info else None
    return n.ipv4[0] if n and n.ipv4 else None


def has_rail_ip(info: NodeInfo | None) -> bool:
    return info is not None and any(n.ipv4 for n in rails(info).values())


def unsupported(r: BenchResult) -> bool:
    """A precision the node cannot run: value 0 with extras.unsupported, not a measurement."""
    return r.extras.get("unsupported") is True


def apply_baseline(
    results: list[BenchResult], base_results: list[BenchResult], pct: float
) -> list[tuple[BenchResult, float]]:
    """Fill baseline/regression on ``results`` (matched by metric + node). Returns [(regressed result, signed
    change vs baseline)]. A regression is worse than the baseline by more than ``pct`` %, where worse
    respects ``better``. Results that are themselves percentages (unit "%") change in percentage points
    instead: 0.5 % -> 1 % throttled is +0.5 points, not +100 %, and a 0 % baseline still compares."""

    def key(r: BenchResult) -> tuple:
        return (r.metric, r.node_id, result_method(r))

    base = {key(r): r.value for r in base_results if not unsupported(r) and not r.extras.get("failed")}
    out = []
    for r in results:
        b = base.get(key(r))
        if b is None or unsupported(r) or r.extras.get("failed"):
            continue
        r.baseline = b
        points = r.unit == "%"
        change = r.value - b if points else (r.value - b) / abs(b) * 100 if b else 0.0
        worse = -change if r.better == "higher" else change
        r.regression = (points or bool(b)) and worse > pct
        if r.regression:
            out.append((r, change))
    return out


def merge_description(bench_id: str, by_node: dict[str, str]) -> str | None:
    """One description for the merged catalog: each agent appends its own note ("fio is not installed, so the
    built-in runner is used") to the registry text; name the nodes it applies to instead of "this node".
    None when an agent's text does not start with this console's registry text (another release)."""
    bench = AGENT_REGISTRY.get(bench_id)
    if bench is None or not all(d.startswith(bench.description) for d in by_node.values()):
        return None
    notes: dict[str, list[str]] = {}
    for node, d in by_node.items():
        if note := d[len(bench.description) :].strip():
            notes.setdefault(note, []).append(node)
    return " ".join([bench.description, *(f"{', '.join(ns)}: {n}" for n, ns in notes.items())])


def _prompt_limit(spec: BenchSpec) -> int:
    """Use the client's advertised input limit. Do not infer long-prompt support from its version."""
    for p in spec.params:
        if p.name == "prompt_tokens" and p.type == "int" and p.max and p.max > 0 and p.max.is_integer():
            return int(p.max)
    return 65_536  # Limit through 0.5 when a catalog supplies no usable upper bound.


def fmt_num(v: float) -> str:
    a = abs(v)
    if a >= 1000:
        return f"{v:,.0f}"
    if a >= 100:
        return f"{v:.0f}"
    if a >= 10:
        return f"{v:.1f}"
    return f"{v:.2f}"


MODELLED_KEY = "modelled_on"


def shown_label(r: BenchResult) -> str:
    on = r.extras.get(MODELLED_KEY)
    return f"{r.label} · modelled on {on}" if isinstance(on, str) else r.label


def regression_title(node: str | None, r: BenchResult, change: float) -> str:
    sign = "−" if change < 0 else "+"
    unit = "%" if r.unit == "%" else f" {r.unit}" if r.unit else ""
    delta = f"{sign}{abs(change):.1f} points" if r.unit == "%" else f"{sign}{abs(change):.1f}%"
    return (
        f"Benchmark regression on {node or 'cluster'}: {shown_label(r)} {fmt_num(r.value)}{unit} "
        f"vs baseline {fmt_num(r.baseline or 0)}{unit if r.unit == '%' else ''} ({delta})"
    )


def threshold_text(r: BenchResult, pct: float) -> str:
    """The regression threshold as it applies to ``r``: "5%", or "5 percentage points" for a % result."""
    return f"{pct:g} percentage points" if r.unit == "%" else f"{pct:g}%"


def _dur(s: float) -> str:
    s = max(0.0, s)
    if s < 90:
        return f"{s:.0f} s"
    return f"{int(s // 60)} min {int(s % 60):02d} s"


def _halve(values: list[float], bitmask: bool) -> list[float]:
    """Downsample by 2: mean of pairs (OR of pairs for bitmasks); a trailing odd point is kept."""
    out = []
    for i in range(0, len(values) - 1, 2):
        a, b = values[i], values[i + 1]
        out.append(float(int(a) | int(b)) if bitmask else (a + b) / 2)
    if len(values) % 2:
        out.append(values[-1])
    return out


def telemetry_trust(run: BenchRun, sources: Mapping[str, Any]) -> dict[str, Any]:
    """Summarize hardware identity and thermal/clock/swap stability recorded during a run."""
    temps: list[float] = []
    powers: list[float] = []
    clocks: list[float] = []
    masks: list[int] = []
    sample_count = 0
    for n in run.nodes:
        pre = f"telemetry.{n}."
        ts_list = run.series.get(pre + "ts") or []
        sm_list = run.series.get(pre + "sm_mhz") or []
        sample_count = max(sample_count, len(ts_list), len(sm_list))
        temps.extend(float(v) for v in (run.series.get(pre + "temp_c") or []) if v > 0)
        powers.extend(float(v) for v in (run.series.get(pre + "power_w") or []) if v > 0)
        clocks.extend(float(v) for v in sm_list if v > 0)
        masks.extend(int(v) for v in (run.series.get(pre + "throttle_mask") or []))

    steady_clocks: bool | None = None
    if len(clocks) >= 2:
        throttled = any(m & LIMITING_MASK for m in masks)
        mean_clk = statistics.fmean(clocks)
        cv = (statistics.pstdev(clocks) / mean_clk * 100.0) if mean_clk > 0 else 0.0
        steady_clocks = (not throttled) and cv <= 5.0

    # Derive cluster/hardware label from online/configured cluster sources.
    gb10_nodes = 0
    gpu_names: list[str] = []
    swaps: list[int] = []
    for nid, src in sources.items():
        info = getattr(getattr(src, "state", None), "info", None)
        if info is not None and getattr(info, "gpus", None):
            if any(g.name == "NVIDIA GB10" for g in info.gpus):
                gb10_nodes += 1
            for g in info.gpus:
                if g.name and g.name not in gpu_names:
                    gpu_names.append(g.name)
        if nid in run.nodes:
            smp = getattr(src, "latest", None)
            mem = getattr(smp, "mem", None) if smp is not None else None
            swap_used = getattr(mem, "swap_used", None) if mem is not None else None
            if isinstance(swap_used, (int, float)):
                swaps.append(int(swap_used))

    if gb10_nodes >= 2:
        cluster_label = f"{gb10_nodes}x DGX Spark · GB10"
        hardware_label = "NVIDIA GB10"
    elif gb10_nodes == 1:
        cluster_label = "DGX Spark · GB10"
        hardware_label = "NVIDIA GB10"
    elif gpu_names:
        cluster_label = f"{len(sources)}x {gpu_names[0]}" if len(sources) > 1 else gpu_names[0]
        hardware_label = gpu_names[0]
    else:
        cluster_label = ", ".join(run.nodes) or "Sparkline"
        hardware_label = ""

    return {
        "cluster_label": cluster_label,
        "hardware_label": hardware_label,
        "steady_clocks": steady_clocks,
        "zero_swap": all(s <= 1024 * 1024 for s in swaps) if swaps else None,
        "peak_gpu_temp_c": round(max(temps), 1) if temps else None,
        "peak_gpu_power_w": round(max(powers), 1) if powers else None,
        "samples": sample_count,
    }


def runs_csv(runs: list[BenchRun]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    cols = ["run_id", "bench_id", "node_id", "metric", "label", "value", "unit", "better", "baseline"]
    w.writerow([*cols, "regression", "started", "finished", "driver", "cuda", "suite_git"])

    def iso(ts: float | None) -> str:
        return datetime.fromtimestamp(ts, UTC).isoformat(timespec="seconds") if ts else ""

    for run in runs:
        nodes_meta = run.metadata.get("nodes") or {}
        for r in run.results:
            meta = nodes_meta.get(r.node_id) or {}
            w.writerow(
                [
                    run.id,
                    run.bench_id,
                    r.node_id or "",
                    r.metric,
                    shown_label(r),
                    r.value,
                    r.unit,
                    r.better,
                    "" if r.baseline is None else r.baseline,
                    "true" if r.regression else "false",
                    iso(run.started_ts),
                    iso(run.finished_ts),
                    meta.get("driver", ""),
                    meta.get("cuda", ""),
                    meta.get("suite_git", meta.get("git", "")),
                ]
            )
    return buf.getvalue()


# ---------------------------------------------------------------------------------------------------------
# Backends
# ---------------------------------------------------------------------------------------------------------

StateCallback = Callable[[str, NodeBenchState], None]


class BenchBackend(Protocol):
    def bind(self, on_state: StateCallback) -> None: ...
    async def open(self) -> None: ...
    async def close(self) -> None: ...
    async def catalog(self, node: str) -> list[BenchSpec]: ...
    async def start(self, node: str, req: BenchStartRequest) -> NodeBenchState: ...
    async def get(self, node: str, run_id: str) -> NodeBenchState | None: ...
    async def cancel(self, node: str, run_id: str) -> None: ...


def _agent_problem(r: httpx.Response) -> Problem | None:
    try:
        return Problem.model_validate(r.json()["problem"])
    except (ValueError, KeyError, TypeError, ValidationError):
        return None


class AgentBackend:
    """sparkline-agent's /api/v1/bench endpoints. State updates also arrive on the agent stream, routed by
    NodeSource.on_bench (wired up by BenchManager)."""

    def __init__(self, cluster: Cluster, agent_token: str):
        self.cluster = cluster
        self.token = agent_token
        self.http: httpx.AsyncClient | None = None

    def bind(self, on_state: StateCallback) -> None:
        pass

    async def open(self) -> None:
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0), trust_env=False)

    async def close(self) -> None:
        if self.http:
            await self.http.aclose()

    async def _req(self, node: str, method: str, path: str, body: dict | None = None) -> httpx.Response:
        src = self.cluster.sources[node]
        assert self.http is not None
        try:
            r = await self.http.request(
                method,
                f"{src.url.rstrip('/')}/api/v1/bench{path}",
                json=body,
                headers={"Authorization": f"Bearer {self.token}"},
            )
        except Exception as e:  # noqa: BLE001
            raise BenchError(503, classify(e, node, src.url)[1]) from None
        if r.status_code in (401, 403):
            raise BenchError(502, classify(AuthRejected(r.status_code), node, src.url)[1])
        return r

    def _bad(self, node: str, what: str, r: httpx.Response) -> BenchError:
        return BenchError(
            502,
            _agent_problem(r)
            or Problem(
                message=f"Agent on {node} could not {what}",
                cause=f"HTTP {r.status_code}: {r.text[:200]}",
                fix=f"Check `journalctl -u sparkline-agent` on {node}",
            ),
        )

    def _parse(self, node: str, fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except (ValidationError, ValueError, TypeError) as e:
            raise BenchError(
                502,
                Problem(
                    message=f"Agent on {node} sent an invalid benchmark reply",
                    cause=str(e)[:200],
                    fix="Upgrade sparkline-agent and sparkline to the same release",
                ),
            ) from None

    async def catalog(self, node: str) -> list[BenchSpec]:
        r = await self._req(node, "GET", "/catalog")
        if r.status_code != 200:
            raise self._bad(node, "list its benchmarks", r)
        return self._parse(node, lambda: [BenchSpec.model_validate(x) for x in r.json()])

    async def start(self, node: str, req: BenchStartRequest) -> NodeBenchState:
        r = await self._req(node, "POST", "/runs", req.model_dump())
        if r.status_code in (200, 201, 202):
            return self._parse(node, lambda: NodeBenchState.model_validate(r.json()))
        if r.status_code == 409:
            raise BenchError(
                409,
                _agent_problem(r)
                or Problem(
                    message=f"A benchmark is already running on {node}",
                    cause="The agent runs one benchmark at a time",
                    fix="Wait for it to finish, or cancel it",
                ),
            )
        if r.status_code == 422:
            raise BenchError(
                400,
                _agent_problem(r)
                or Problem(
                    message="Invalid benchmark parameters",
                    cause=r.text[:200],
                    fix="Correct the parameters and try again",
                ),
            )
        raise self._bad(node, "start the benchmark", r)

    async def get(self, node: str, run_id: str) -> NodeBenchState | None:
        r = await self._req(node, "GET", f"/runs/{run_id}")
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise self._bad(node, "report the benchmark state", r)
        return self._parse(node, lambda: NodeBenchState.model_validate(r.json()))

    async def cancel(self, node: str, run_id: str) -> None:
        r = await self._req(node, "POST", f"/runs/{run_id}/cancel")
        if r.status_code not in (200, 202, 404):
            raise self._bad(node, "cancel the benchmark", r)


# ---------------------------------------------------------------------------------------------------------
# Manager
# ---------------------------------------------------------------------------------------------------------


def _own[T](per_node: dict[str, T], node: str) -> T | None:
    if node in per_node:
        return per_node[node]
    return next(iter(per_node.values())) if len(per_node) == 1 else None


@dataclass
class _Active:
    run: BenchRun
    name: str
    lifecycle: RunLifecycle = "dispatching"
    requests: dict[str, BenchStartRequest] = field(default_factory=dict)
    node_track: dict[str, NodeTrack] = field(default_factory=dict)
    ever_dispatched: set[str] = field(default_factory=set)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task | None = None
    cancel_ts: float | None = None  # monotonic timestamp when cancellation started
    user_cancel: bool = False
    force_fail: bool = False  # run must finalize as "failed" even when nodes confirm cancel
    notes: list[str] = field(default_factory=list)
    tele_last: dict[str, float] = field(default_factory=dict)
    tele_prev: dict[str, dict[str, float]] = field(default_factory=dict)
    tele_flushed: dict[str, int] = field(default_factory=dict)
    tele_flushed_len: int = 0
    last_broadcast: float = 0.0  # monotonic
    flush: asyncio.TimerHandle | None = None
    last_persist: float = 0.0  # monotonic

    def __post_init__(self) -> None:
        for n in self.run.nodes:
            if n not in self.node_track:
                st = self.run.node_states.get(n)
                if st is None:
                    self.node_track[n] = "unstarted"
                elif st.status in TERMINAL:
                    self.node_track[n] = "terminal"
                    self.ever_dispatched.add(n)
                else:
                    self.node_track[n] = "live"
                    self.ever_dispatched.add(n)


class BenchManager:
    def __init__(
        self,
        cluster: Cluster,
        store: BenchStore,
        backend: BenchBackend,
        workload: ClusterWorkload | None = None,
    ):
        self.cluster = cluster
        self.store = store
        self.backend = backend
        self.workload = workload or ClusterWorkload()
        self.active: dict[str, _Active] = {}
        self._catalog: dict[str, tuple[float, float | None, list[BenchSpec]]] = {}
        self._tasks: set[asyncio.Task] = set()
        self._pending_cancels: dict[tuple[str, str], asyncio.Task[None]] = {}
        backend.bind(self.on_node_state)
        for src in cluster.sources.values():
            src.on_bench = self.on_node_state

    # -- lifecycle --------------------------------------------------------------------------------
    async def start(self) -> None:
        await self.backend.open()
        for run in self.store.unfinished():
            self.workload.begin_bench_recovery(run.nodes)
            self._spawn(self._recover(run))

    async def stop(self) -> None:
        for a in self.active.values():
            if a.flush is not None:
                a.flush.cancel()
                a.flush = None
        tasks = [
            *self._tasks,
            *self._pending_cancels.values(),
            *(a.task for a in self.active.values() if a.task),
        ]
        for t in tasks:
            t.cancel()
        for t in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t
        for a in self.active.values():  # still running on the agents: recovered on the next start
            self.store.save(a.run)
        await self.backend.close()

    def _spawn(self, coro: Coroutine[Any, Any, Any]) -> asyncio.Task:
        t = asyncio.create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._task_done)
        return t

    def _task_done(self, t: asyncio.Task) -> None:
        self._tasks.discard(t)
        if not t.cancelled() and t.exception() is not None:
            log.error("benchmark task failed", exc_info=t.exception())

    # -- catalog ----------------------------------------------------------------------------------
    async def _node_catalog(self, node: str) -> tuple[list[BenchSpec], Problem | None]:
        src = self.cluster.sources[node]
        cached = self._catalog.get(node)
        specs = cached[2] if cached else []
        st = src.state
        if st.status in ("offline", "error") or src.connected_at is None:
            e = st.error
            # A node that has never answered was never online, so it is not "offline" here either.
            never = st.first_seen is None or st.status == "connecting"
            return specs, Problem(
                message=f"{node} is {'not connected yet' if never else st.status}",
                cause=f"{e.message}: {e.cause}" if e else "The console has no connection to its agent",
                fix=e.fix if e else "Wait for the console to connect, or press Retry on the node",
            )
        now_mono = time.monotonic()
        if cached and now_mono - cached[0] < CATALOG_TTL_S and cached[1] == src.connected_at:
            return specs, None
        connected_at = src.connected_at
        try:
            fresh = await self.backend.catalog(node)
        except BenchError as e:
            return specs, e.problem
        if src.connected_at == connected_at:  # never cache old capabilities under a replacement agent
            self._catalog[node] = (time.monotonic(), connected_at, fresh)
        return fresh, None

    async def catalog(self) -> list[BenchSpec]:
        connections = {n: src.connected_at for n, src in self.cluster.sources.items()}
        got = await asyncio.gather(*(self._node_catalog(n) for n in connections))
        merged: dict[str, BenchSpec] = {}
        for specs, _ in got:
            for s in specs:
                if s.id not in merged:
                    merged[s.id] = s.model_copy(
                        deep=True,
                        update={
                            "availability": {},
                            "gpu_options": {},
                            "no_estimate": [],
                            "prompt_tokens_max": {},
                        },
                    )
                    if s.min_nodes <= 1:  # per-node benchmark: the console runs it on any number of nodes
                        merged[s.id].max_nodes = None
        for spec in merged.values():
            descriptions: dict[str, str] = {}
            for node, (specs, problem) in zip(connections, got, strict=True):
                # Even a cache hit can become stale while the other agents are answering.
                if self.cluster.sources[node].connected_at != connections[node]:
                    spec.availability[node] = Problem(
                        message=f"The connection changed on {node}",
                        cause="The catalog may describe a previous agent",
                        fix="Refresh the benchmark catalog and check the selected nodes",
                    )
                    continue
                mine = next((s for s in specs if s.id == spec.id), None)
                spec.availability[node] = problem or self._availability(node, spec, mine)
                if mine is not None:
                    descriptions[node] = mine.description
                    if spec.id == "llm-inference" and spec.availability[node] is None:
                        spec.prompt_tokens_max[node] = _prompt_limit(mine)
                    if opts := _own(mine.gpu_options, node):
                        spec.gpu_options[node] = opts
                    if node in mine.no_estimate or len(mine.no_estimate) == 1:
                        spec.no_estimate.append(node)
            # The shared range permits any runnable client. create() checks the selected subset.
            if spec.prompt_tokens_max:
                for p in spec.params:
                    if p.name == "prompt_tokens":
                        p.max = max(spec.prompt_tokens_max.values())
            spec.description = merge_description(spec.id, descriptions) or spec.description
        order = {b: i for i, b in enumerate(REGISTRY)}
        return sorted(merged.values(), key=lambda s: (order.get(s.id, len(order)), s.id))

    def _availability(self, node: str, spec: BenchSpec, mine: BenchSpec | None) -> Problem | None:
        if mine is None:
            return Problem(
                message=f"{spec.name} is not offered by {node}",
                cause=f"The agent on {node} does not list this benchmark",
                fix=f"Upgrade sparkline-agent on {node} to the console's release",
            )
        p = _own(mine.availability, node)
        if p is None and spec.min_nodes >= 2 and not has_rail_ip(self.cluster.sources[node].state.info):
            p = Problem(
                message=f"{node} has no ConnectX-7 peer",
                cause="None of its ConnectX-7 interfaces has an IPv4 address: it cannot reach another Spark",
                fix=f"Cable {node}'s ConnectX-7 port to another Spark and give the rails addresses",
            )
        return p

    # -- create / dispatch ------------------------------------------------------------------------
    def _busy(self, node: str) -> BenchRun | None:
        return next((a.run for a in self.active.values() if node in a.run.nodes), None)

    def _serving_recipe(self, node: str, endpoint: str) -> dict[str, Any] | None:
        """Snapshot the managed recipe only when the benchmark targets its head's local endpoint."""
        serve = self.workload.serving_on(node)
        if not serve or serve.head != node or serve.status != "serving":
            return None
        try:
            parts = urlsplit(endpoint)
            port = parts.port or (443 if parts.scheme == "https" else 80)
        except ValueError:
            return None  # The agent validates the endpoint before running the job.
        if port != serve.port or parts.path.rstrip("/") not in ("", "/v1"):
            return None
        if parts.hostname not in ("localhost", "127.0.0.1", "::1"):
            info = self._info(node)
            sample = self.cluster.sources[node].latest_sample()
            local = {ip for iface in info.net for ip in iface.ipv4} if info else set()
            if sample:
                local.update(s.connect_host for s in sample.llm or [] if s.connect_host and s.port == port)
            if parts.hostname not in local:
                return None
        return {
            "serve_id": serve.id,
            "owner": serve.owner,
            "repo": serve.repo,
            "sha": serve.sha,
            "name": serve.name,
            "head": serve.head,
            "port": serve.port,
            "nodes": sorted(serve.nodes, key=lambda n: serve.nodes[n].rank),
        }

    async def create(self, body: BenchCreate) -> BenchRun:
        if not body.confirm:
            raise BenchError(
                400,
                Problem(
                    message="Confirmation required",
                    cause="Benchmarks start only after the confirmation step (confirm must be true)",
                    fix="Review the duration and impact, then confirm the run",
                ),
            )
        specs = await self.catalog()
        spec = next((s for s in specs if s.id == body.bench_id), None)
        if spec is None:
            raise BenchError(
                404,
                Problem(
                    message=f"Unknown benchmark {body.bench_id!r}",
                    cause="No connected agent offers it",
                    fix=f"Choose one of: {', '.join(REGISTRY)}",
                ),
            )
        nodes = body.nodes
        bad = [n for n in nodes if n not in self.cluster.sources]
        if bad or len(set(nodes)) != len(nodes) or not nodes:
            raise BenchError(
                400,
                Problem(
                    message="Invalid node selection",
                    cause=f"Unknown node(s): {', '.join(bad)}" if bad else "Nodes must be listed once each",
                    fix="Pick nodes from the cluster",
                ),
            )
        if len(nodes) < spec.min_nodes or (spec.max_nodes is not None and len(nodes) > spec.max_nodes):
            want = (
                f"exactly {spec.min_nodes}"
                if spec.max_nodes == spec.min_nodes
                else f"{spec.min_nodes}–{spec.max_nodes or 'any'}"
            )
            raise BenchError(
                400,
                Problem(
                    message=f"{spec.name} needs {want} node(s)",
                    cause=f"{len(nodes)} selected",
                    fix=f"Select {want} node(s)",
                ),
            )
        for n in nodes:
            if (p := spec.availability.get(n)) is not None:
                raise BenchError(400, p)
        for n in nodes:
            if (busy := self.workload.bench_conflict(n)) is not None:
                raise BenchError(409, busy)
            other = self._busy(n)
            if other is not None:
                raise BenchError(
                    409,
                    Problem(
                        message=f"A benchmark is already running on {n}",
                        cause=f"Run {other.id} ({other.bench_id})",
                        fix="Wait for it to finish, or cancel it",
                    ),
                )
        try:
            params = validate_params(spec, body.params)
        except ValueError as e:
            raise BenchError(
                400,
                Problem(message="Invalid benchmark parameters", cause=str(e), fix="Correct it and try again"),
            ) from None
        if spec.prompt_tokens_max and "prompt_tokens" in params:
            client = min(nodes, key=spec.prompt_tokens_max.__getitem__)
            limit = spec.prompt_tokens_max[client]
            if params["prompt_tokens"] > limit:
                raise BenchError(
                    400,
                    Problem(
                        message=f"The prompt exceeds the benchmark limit on {client}",
                        cause=f"Its agent accepts at most {limit:,} prompt tokens per request",
                        fix=f"Shorten the prompt, deselect {client} or upgrade sparkline-agent on {client}",
                    ),
                )
        gpus = validate_gpu_index(spec, nodes, body.gpu_index, params)
        now = time.time()
        run_id = new_run_id(now)
        while run_id in self.active or self.store.get(run_id) is not None:  # same ms + same suffix
            run_id = new_run_id(now)
        run = BenchRun(
            id=run_id,
            bench_id=spec.id,
            params=params,
            nodes=list(nodes),
            status="queued",
            created_ts=now,
            phase="Starting",
            params_key=params_key(spec.id, params, {n: o.uuid for n, o in gpus.items()}),
            metadata={"bench_name": spec.name},
            gpu_index={n: o.index for n, o in gpus.items()},
        )
        if spec.id == "llm-inference":
            recipes = {n: r for n in nodes if (r := self._serving_recipe(n, params.get("base_url", "")))}
            if recipes and len(nodes) == 1:
                run.metadata["recipe"] = recipes[nodes[0]]
            elif recipes:
                run.metadata["recipes"] = recipes
        act = _Active(
            run=run,
            name=spec.name,
            lifecycle="dispatching",
            last_broadcast=time.monotonic(),
            last_persist=time.monotonic(),
        )  # nothing goes out while dispatching
        self.active[run.id] = act  # reserves the nodes while dispatching
        self.workload.reserve_bench(run.id, spec.id, nodes)
        try:
            await self._dispatch(act)
        except BaseException:
            if run.id in self.active:
                self.active.pop(run.id, None)
                self.workload.release_bench(run.id, nodes)
                if act.flush is not None:
                    act.flush.cancel()
                    act.flush = None
            raise
        if run.id not in self.active:  # finished while dispatching
            return run
        run.status = "running"
        run.started_ts = time.time()
        if act.lifecycle == "dispatching":
            act.lifecycle = "waiting_ready" if run.bench_id == "rdma-bw-lat" else "running"
        self._persist(act)
        self._event(run, f"Benchmark started: {spec.name} on {', '.join(nodes)}", self._params_text(run))
        self._changed(act)
        act.task = self._spawn(self._supervise(act))
        return run

    def _info(self, node: str) -> NodeInfo | None:
        return self.cluster.sources[node].state.info

    def _no_rail(self, node: str, rail: str) -> BenchError:
        return BenchError(
            400,
            Problem(
                message=f"{node} has no address on rail {rail}",
                cause=f"Its NodeInfo has no interconnect interface with an IPv4 address for rail {rail}",
                fix=f"Check the interconnect link on {node} (`ip -br addr`) and restart its agent "
                "after fixing it, or pick the other rail",
            ),
        )

    async def _dispatch(self, act: _Active) -> None:
        run = act.run
        base: dict[str, Any] = {"run_id": run.id, "bench_id": run.bench_id, "params": run.params}
        if run.bench_id == "rdma-bw-lat":
            client, server = run.nodes
            rail = str(run.params.get("rail", "A"))
            ip = rail_ip(self._info(server), rail)
            if ip is None:
                raise self._no_rail(server, rail)
            act.requests = {
                server: BenchStartRequest(**base, role="server", peer_node=client),
                client: BenchStartRequest(**base, role="client", peer_node=server, peer_ip=ip),
            }
            await self._start_node(act, server)  # the client starts once the server is ready (supervisor)
            return
        if run.bench_id == "nccl-allreduce":
            r0, r1 = run.nodes
            wanted = ["A", "B"] if run.params.get("rails", "both") == "both" else [str(run.params["rails"])]
            ips = [rail_ip(self._info(r0), r) for r in wanted]
            if None in ips:
                raise self._no_rail(r0, wanted[ips.index(None)])
            ip = ips[0]
            act.requests = {
                n: BenchStartRequest(
                    **base,
                    role="rank",
                    rank=i,
                    world_size=2,
                    peer_node=run.nodes[1 - i],
                    peer_ip=ip,
                    peer_port=NCCL_PORT,
                    gpu_index=run.gpu_index.get(n),
                )
                for i, n in enumerate(run.nodes)
            }
        else:
            act.requests = {
                n: BenchStartRequest(**base, role="single", gpu_index=run.gpu_index.get(n)) for n in run.nodes
            }
        out = await asyncio.gather(*(self._start_node(act, n) for n in run.nodes), return_exceptions=True)
        errors = [e for e in out if isinstance(e, BaseException)]
        if errors:
            for n, res in zip(run.nodes, out, strict=True):
                # Cancel every node whose start succeeded OR failed ambiguously (timeout/network error
                # where the agent may still accept and run the job). Explicit agent refusals (400/409/422)
                # never launch a job.
                if not isinstance(res, BaseException) or not (
                    isinstance(res, BenchError) and res.status in (400, 409, 422)
                ):
                    self._ensure_cancel(n, run.id)
            if run.id not in self.active:
                # Another node already failed and finalized/saved/broadcast the run while dispatching:
                # avoid split-brain HTTP 5xx after persisting the run.
                return
            raise errors[0]

    async def _start_node(self, act: _Active, node: str) -> None:
        act.ever_dispatched.add(node)
        act.node_track[node] = "start_in_flight"
        try:
            st = await self.backend.start(node, act.requests[node])
        except BenchError as e:
            if e.status not in (400, 409, 422):
                act.node_track[node] = "cancel_pending"
                self._ensure_cancel(node, act.run.id)
            raise
        if act.cancel_ts is not None or act.run.id not in self.active:  # cancelled/failed meanwhile
            act.node_track[node] = "cancel_pending"
            self._ensure_cancel(node, act.run.id)
        self.on_node_state(node, st)

    # -- state updates ----------------------------------------------------------------------------
    def on_node_state(self, node: str, st: NodeBenchState, *, from_poll: bool = False) -> None:
        act = self.active.get(st.run_id)
        if act is None or node not in act.run.nodes:
            return
        cur = act.run.node_states.get(node)
        if cur is not None and cur.status in TERMINAL:
            return
        if cur is not None:
            if _STATUS_RANK.get(st.status, 0) < _STATUS_RANK.get(cur.status, 0):
                return
            if st.status not in TERMINAL:
                if st.progress < cur.progress:
                    if st.ready and not cur.ready:
                        st = st.model_copy(update={"progress": cur.progress})
                    else:
                        return
                if cur.ready and not st.ready:
                    st = st.model_copy(update={"ready": True})
                if from_poll and st.progress == cur.progress and len(st.results) < len(cur.results):
                    return
        st = st.model_copy(update={"node_id": node})
        act.ever_dispatched.add(node)
        act.run.node_states[node] = st
        if st.status in TERMINAL:
            act.node_track[node] = "terminal"
        elif act.cancel_ts is not None:
            act.node_track[node] = "cancel_pending"
        else:
            act.node_track[node] = "live"
        if st.ready and act.requests.get(node) and act.requests[node].role == "server":
            act.ready.set()
        self._recompute(act)

    def _node_terminal(
        self, act: _Active, node: str, status: str, problem: Problem | None, phase: str = ""
    ) -> None:
        cur = act.run.node_states.get(node)
        if cur is not None and cur.status in TERMINAL:
            return
        req = act.requests.get(node)
        base = cur or NodeBenchState(
            run_id=act.run.id,
            bench_id=act.run.bench_id,
            node_id=node,
            role=req.role if req else "single",
            status="queued",
        )
        act.run.node_states[node] = base.model_copy(
            update={
                "status": status,
                "error": problem or base.error,
                "finished_ts": time.time(),
                "phase": phase or base.phase,
            }
        )
        act.node_track[node] = "terminal"
        self._recompute(act)

    def _recompute(self, act: _Active) -> None:
        run = act.run
        if run.id not in self.active:
            return
        states = [run.node_states.get(n) for n in run.nodes]
        run.progress = round(sum(s.progress if s else 0.0 for s in states) / len(states), 4)
        failed = [s for s in states if s and s.status == "failed"]
        if failed and run.error is None:
            s = failed[0]
            run.error = s.error or Problem(
                message=f"{act.name} failed on {s.node_id}",
                cause="The agent reported a failure without details",
                fix=f"Check `journalctl -u sparkline-agent` on {s.node_id}",
            )
        if failed and act.cancel_ts is None:
            self._cancel_nodes(act)  # may finish the run (nodes that never started)
            if run.id in self.active:
                self._recompute(act)
            return
        if all(s is not None and s.status in TERMINAL for s in states):
            self._finalize(act)
            return
        run.phase = "Cancelling" if act.user_cancel or act.cancel_ts is not None else self._phase(act)
        self._changed(act)

    def _phase(self, act: _Active) -> str:
        run = act.run
        live = [
            (n, s)
            for n in run.nodes
            if (s := run.node_states.get(n)) is not None and s.status not in TERMINAL and s.phase
        ]
        if not live:
            return run.phase or "Starting"
        if run.bench_id in ("rdma-bw-lat", "nccl-allreduce") or len(run.nodes) == 1:
            n, s = next(((n, s) for n, s in live if n == run.nodes[0]), live[0])  # client / rank 0
            return s.phase
        if len({s.phase for _, s in live}) == 1:
            return live[0][1].phase
        n, s = min(live, key=lambda x: x[1].progress)  # the slowest node bounds the run
        return f"{n}: {s.phase}"

    def _cancel_nodes(self, act: _Active) -> None:
        act.cancel_ts = time.monotonic()
        act.lifecycle = "cancelling"
        for n in act.run.nodes:
            st = act.run.node_states.get(n)
            if st is None and n not in act.ever_dispatched:
                # Truly never started (e.g. rdma client waiting for its server).
                self._node_terminal(act, n, "cancelled", None, "Not started")
                if act.run.id not in self.active:
                    return
            elif st is None or st.status not in TERMINAL:
                act.node_track[n] = "cancel_pending"
                self._ensure_cancel(n, act.run.id)

    def _ensure_cancel(self, node: str, run_id: str) -> asyncio.Task[None]:
        """Guarantee ``POST /runs/{run_id}/cancel`` is delivered to ``node`` (retrying with exponential
        backoff on transient errors until the agent acknowledges it)."""
        key = (node, run_id)
        existing = self._pending_cancels.get(key)
        if existing is not None and not existing.done():
            return existing
        t = asyncio.create_task(self._cancel_until_acked(node, run_id))
        self._pending_cancels[key] = t
        t.add_done_callback(lambda done: self._cancel_task_done(key, done))
        return t

    def _cancel_task_done(self, key: tuple[str, str], t: asyncio.Task[None]) -> None:
        if self._pending_cancels.get(key) is t:
            self._pending_cancels.pop(key, None)
        if not t.cancelled() and t.exception() is not None:
            log.error("cancel task failed for %s", key, exc_info=t.exception())

    async def _cancel_until_acked(self, node: str, run_id: str) -> None:
        delay = CANCEL_RETRY_BASE_S
        while True:
            try:
                await self.backend.cancel(node, run_id)
                if run_id in self.active:
                    with contextlib.suppress(BenchError):
                        st = await self.backend.get(node, run_id)
                        if st is not None:
                            self.on_node_state(node, st, from_poll=True)
                return
            except BenchError as e:
                log.info(
                    "cancel of %s on %s failed (retrying in %.1f s): %s",
                    run_id,
                    node,
                    delay,
                    e.problem.cause,
                )
                await asyncio.sleep(delay)
                delay = min(CANCEL_RETRY_CAP_S, delay * 2)

    # -- supervisor -------------------------------------------------------------------------------
    async def _supervise(self, act: _Active) -> None:
        run = act.run
        try:
            self._record_telemetry(act, time.time())
            if run.bench_id == "rdma-bw-lat":
                await self._start_rdma_client(act)
            if run.id in self.active and act.lifecycle == "waiting_ready":
                act.lifecycle = "running"
            last_poll = time.monotonic()
            while run.id in self.active:
                await asyncio.sleep(TICK_S)
                now_wall = time.time()
                now_mono = time.monotonic()
                self._record_telemetry(act, now_wall)
                self._check_lost(act)
                if run.id not in self.active:
                    break
                if now_mono - last_poll >= (TICK_S if act.cancel_ts is not None else POLL_S):
                    last_poll = now_mono
                    await self._poll(act)
                if (
                    act.cancel_ts is not None
                    and now_mono - act.cancel_ts > CANCEL_TIMEOUT_S
                    and run.id in self.active
                ):
                    for n in run.nodes:
                        st = run.node_states.get(n)
                        if st is None or st.status not in TERMINAL:
                            act.notes.append(
                                f"{n} did not confirm cancellation within {CANCEL_TIMEOUT_S:.0f} s"
                            )
                    for n in list(run.nodes):
                        if run.id in self.active:
                            self._node_terminal(act, n, "cancelled", None, "Cancelled")
                if run.id in self.active and now_mono - act.last_persist >= PERSIST_S:
                    self._persist(act)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("benchmark supervisor failed for %s", run.id)
            if run.id in self.active:
                act.force_fail = True
                err = Problem(
                    message="The console lost track of the run",
                    cause="Internal error in the benchmark supervisor",
                    fix="See the sparkline log, then run the benchmark again",
                )
                if run.error is None:
                    run.error = err
                # Cancel every live or in-flight node BEFORE marking them terminal so no job is orphaned.
                if act.cancel_ts is None:
                    self._cancel_nodes(act)
                for n in list(run.nodes):
                    if run.id in self.active:
                        self._node_terminal(act, n, "failed", err)

    async def _start_rdma_client(self, act: _Active) -> None:
        run = act.run
        client, server = run.nodes
        if client in run.node_states:  # recovered after a console restart: already started
            return
        deadline = time.monotonic() + READY_TIMEOUT_S
        while True:
            if run.id not in self.active or act.cancel_ts is not None:
                return
            st = run.node_states.get(server)
            if st is not None and st.ready:
                break
            if st is not None and st.status in TERMINAL:
                if run.id in self.active:  # ended without failing, before its client could start
                    self._node_terminal(
                        act,
                        client,
                        "failed",
                        Problem(
                            message=f"RDMA server on {server} stopped before the client started",
                            cause=f"ib_write_bw on {server} ended ({st.status}) without accepting a client",
                            fix="Run the benchmark again",
                        ),
                    )
                return
            if time.monotonic() > deadline:
                # Cancel the live server BEFORE finalizing: marking server terminal first would skip cancel
                # and leave ib_write_bw orphaned on the server.
                act.force_fail = True
                if run.error is None:
                    run.error = Problem(
                        message=f"RDMA server on {server} did not become ready",
                        cause=f"No ready signal within {READY_TIMEOUT_S:.0f} s of starting ib_write_bw",
                        fix=f"Check perftest on {server} (`ib_write_bw -d rocep1s0f1`) and "
                        "`journalctl -u sparkline-agent`",
                    )
                self._cancel_nodes(act)
                if run.id in self.active:
                    self._recompute(act)
                return
            try:
                await asyncio.wait_for(act.ready.wait(), 1.0)
            except TimeoutError:
                with contextlib.suppress(BenchError):
                    if (got := await self.backend.get(server, run.id)) is not None:
                        self.on_node_state(server, got, from_poll=True)
        try:
            await self._start_node(act, client)
        except BenchError as e:
            self._node_terminal(act, client, "failed", e.problem)

    def _check_lost(self, act: _Active) -> None:
        for n in act.run.nodes:
            st = act.run.node_states.get(n)
            if st is None or st.status in TERMINAL:
                continue
            src = self.cluster.sources[n]
            if src.state.status in ("offline", "error"):
                e = src.state.error
                self._ensure_cancel(n, act.run.id)
                self._node_terminal(
                    act,
                    n,
                    "failed",
                    Problem(
                        message=f"Lost contact with {n} during the run",
                        cause=f"{e.message}: {e.cause}" if e else f"{n} went {src.state.status}",
                        fix=(
                            f"Check `systemctl status sparkline-agent` on {n}. The console asks it to stop "
                            "the benchmark once it is reachable again"
                        ),
                    ),
                )
                if act.run.id not in self.active:
                    return

    async def _poll(self, act: _Active) -> None:
        targets = [
            n
            for n in act.run.nodes
            if (st := act.run.node_states.get(n)) is not None and st.status not in TERMINAL
        ]
        if not targets or act.run.id not in self.active:
            return

        async def poll_one(node: str) -> tuple[str, NodeBenchState | None, bool]:
            try:
                return node, await self.backend.get(node, act.run.id), True
            except BenchError:
                return node, None, False  # connection problems are handled by _check_lost

        results = await asyncio.gather(*(poll_one(n) for n in targets))
        for n, got, ok in results:
            if not ok or act.run.id not in self.active:
                continue
            if got is None:
                self._node_terminal(
                    act,
                    n,
                    "failed",
                    Problem(
                        message=f"Lost contact with {n} during the run",
                        cause=f"The agent on {n} no longer knows run {act.run.id} (it may have restarted)",
                        fix="Run the benchmark again",
                    ),
                )
            else:
                self.on_node_state(n, got, from_poll=True)

    def _recent_ring_rows(self, src: Any, last: float | None) -> list[tuple[float, Mapping[str, float]]]:
        """Read only the newest ring entries since ``last`` via SampleRing's O(1)/O(k) tail API."""
        if last is None:
            latest_fn = getattr(src.ring, "latest", None)
            if callable(latest_fn):
                row = latest_fn()
                return [] if row is None else [row]
            return src.ring.rows()[-1:]
        since_fn = getattr(src.ring, "since", None)
        if callable(since_fn):
            return since_fn(last)
        return src.ring.rows(last)

    def _record_telemetry(self, act: _Active, now: float) -> None:
        wall_now = time.time()
        for n in act.run.nodes:
            src = self.cluster.sources.get(n)
            if src is None:
                continue
            last = act.tele_last.get(n)
            # Console-clock freshness handles agent clock skew so skewed nodes don't silently drop telemetry.
            console_fresh = (
                src.state.last_sample_ts is not None and abs(wall_now - src.state.last_sample_ts) <= 5.0
            )
            for ts, flat in self._recent_ring_rows(src, last):
                if (last is None or ts - last >= TELEMETRY_STEP_S) and (now - ts <= 5 or console_fresh):
                    self._append_telemetry(act, n, ts, flat)
                    last = ts

    def _append_telemetry(self, act: _Active, n: str, ts: float, flat: Mapping[str, float]) -> None:
        """Append one agent sample to the run's GPU telemetry overlay, halving it past TELEMETRY_MAX."""
        run = act.run
        act.tele_last[n] = ts
        prev = act.tele_prev.setdefault(n, {})
        pre, gpu = f"telemetry.{n}.", f"gpu{run.gpu_index.get(n, 0)}."
        run.series.setdefault(pre + "ts", []).append(round(ts, 3))
        for key in TELEMETRY_KEYS:
            v = flat.get(gpu + key, prev.get(key, 0.0))  # series hold floats: carry forward
            prev[key] = v
            run.series.setdefault(pre + key, []).append(v)
        if len(run.series[pre + "ts"]) > TELEMETRY_MAX:  # same length as _halve: ceil(n / 2)
            run.series[pre + "ts"] = run.series[pre + "ts"][::2]
            for key in TELEMETRY_KEYS:
                run.series[pre + key] = _halve(run.series[pre + key], key == "throttle_mask")

    # -- finish -----------------------------------------------------------------------------------
    def _finalize(self, act: _Active) -> None:
        run = act.run
        self._record_telemetry(act, time.time())
        act.lifecycle = "finalized"
        self.active.pop(run.id, None)
        self.workload.release_bench(run.id, run.nodes)
        if act.flush is not None:
            act.flush.cancel()
            act.flush = None
        states = {n: run.node_states[n] for n in run.nodes}
        statuses = [s.status for s in states.values()]
        if "failed" in statuses or act.force_fail:
            run.status = "failed"
        elif all(s == "succeeded" for s in statuses):
            run.status = "succeeded"
        else:
            run.status = "cancelled"
        run.finished_ts = time.time()
        results, logs = [], []
        per_node = max(1, LOG_TAIL // max(1, len(states)))
        for n, st in states.items():
            owner = None if run.bench_id in CLUSTER_RESULTS else n
            results += [
                r.model_copy(update={"node_id": owner, "baseline": None, "regression": False})
                for r in st.results
            ]
            for k, v in st.series.items():
                run.series[f"{n}.{k}"] = v
            logs += [f"[{n}] {line}" for line in st.log_tail[-per_node:]]
        run.results = results if run.status == "succeeded" else []  # partial results are discarded
        run.metadata["nodes"] = {n: st.metadata for n, st in states.items()}
        run.metadata["telemetry_trust"] = telemetry_trust(run, self.cluster.sources)
        run.log_tail = (logs + [f"[console] {x}" for x in act.notes])[-LOG_TAIL:]
        if run.status == "succeeded":
            run.progress = 1.0
            run.phase = "Done"
        else:
            run.phase = "Failed" if run.status == "failed" else "Cancelled"
        regressions = self._compare_baseline(run) if run.status == "succeeded" else []
        self.store.save(run)
        self._broadcast(act, full=True)
        where = ", ".join(run.nodes)
        took = _dur(run.finished_ts - (run.started_ts or run.created_ts))
        if run.status == "succeeded":
            extra = f" · {len(regressions)} regression(s)" if regressions else ""
            if issue := run.metadata.get("baseline_issue"):
                extra += f" · {issue} Skipped the baseline check."
            self._event(
                run, f"Benchmark finished: {act.name} on {where}", f"{len(results)} results in {took}{extra}"
            )
        elif run.status == "failed":
            e = run.error
            self._event(
                run,
                f"Benchmark failed: {act.name} on {where}",
                f"{e.message}. {e.cause}" if e else f"Failed after {took}",
            )
        else:
            self._event(
                run, f"Benchmark cancelled: {act.name} on {where}", "; ".join([f"After {took}", *act.notes])
            )
        for r, change in regressions:
            self.cluster.add_event(
                Event(
                    id=0,
                    ts=time.time(),
                    node_id=r.node_id,
                    severity="warning",
                    kind="bench",
                    title=regression_title(r.node_id, r, change),
                    detail=(
                        f"{act.name} run {run.id} is more than "
                        f"{threshold_text(r, self.cluster.settings.regression_pct)} worse than baseline run "
                        f"{run.baseline_run_id}"
                    ),
                    metric=r.metric,
                    value=r.value,
                )
            )

    def _compare_baseline(self, run: BenchRun) -> list[tuple[BenchResult, float]]:
        prepare_inference(run)
        if run.metadata.get("baseline_issue"):
            return []
        base_id = self.store.baseline_id(run.bench_id, run.params_key)
        if not base_id or base_id == run.id:
            return []
        base = self.store.get_summary(base_id)
        if (
            base is None
            or base.status != "succeeded"
            or base.params_key != run.params_key
            or base.metadata.get("baseline_issue")
        ):
            return []
        pct = self.cluster.settings.regression_pct
        if run.bench_id == "llm-inference" and comparison_issues([base, run]):
            # An older payload may not identify how it counted output tokens. Its
            # first-token timings remain valid independently of the skipped rates.
            run.metadata["comparison_issue"] = (
                "Skipped results with a different or unrecorded measurement method."
            )
        regressions = apply_baseline(run.results, base.results, pct)
        if not any(r.baseline is not None for r in run.results):
            return []
        run.baseline_run_id = base_id
        run.metadata["regression_pct"] = pct  # the threshold the flags were set with (settings may change)
        return regressions

    # -- recovery after a console restart ---------------------------------------------------------
    async def _recover(self, run: BenchRun) -> None:
        try:
            states: dict[str, NodeBenchState | None] = {}
            deadline = time.monotonic() + RECOVER_WAIT_S
            for n in run.nodes:
                src = self.cluster.sources.get(n)
                while src is not None and src.connected_at is None and time.monotonic() < deadline:
                    await asyncio.sleep(0.5)
                st = None
                if src is not None and src.connected_at is not None:
                    with contextlib.suppress(BenchError):
                        st = await self.backend.get(n, run.id)
                states[n] = st
            known = {n: st for n, st in states.items() if st is not None}
            if len(known) == len(run.nodes):
                run.node_states = dict(known)
                act = _Active(
                    run=run,
                    name=str(run.metadata.get("bench_name") or run.bench_id),
                    lifecycle="running",
                    last_persist=time.monotonic(),
                )
                self.active[run.id] = act
                self.workload.reserve_bench(run.id, run.bench_id, run.nodes)
                self._recompute(act)
                if run.id in self.active:
                    act.task = self._spawn(self._supervise(act))
                return
            for n, st in known.items():
                if st.status not in TERMINAL:
                    self._ensure_cancel(n, run.id)
            lost = [n for n in run.nodes if n not in known]
            run.status = "failed"
            run.finished_ts = time.time()
            run.phase = "Failed"
            run.error = Problem(
                message="Console restarted during the run",
                cause=f"The console stopped while the run was in progress, and {', '.join(lost)} no longer "
                "report it",
                fix="Run the benchmark again",
            )
            self.store.save(run)
            self.cluster.hub.broadcast({"type": "bench", "run": run.model_dump(mode="json")})
            self._event(
                run, f"Benchmark failed: {run.metadata.get('bench_name') or run.bench_id}", run.error.message
            )
        finally:
            self.workload.end_bench_recovery(run.nodes)

    # -- persistence / fan-out --------------------------------------------------------------------
    def _persist(self, act: _Active) -> None:
        act.last_persist = time.monotonic()
        self.store.save_meta(act.run)
        act.tele_flushed_len = self.store.save_telemetry_delta(
            act.run, act.tele_flushed_len, offsets=act.tele_flushed
        )

    def _changed(self, act: _Active) -> None:
        since = time.monotonic() - act.last_broadcast
        if act.last_broadcast == 0.0 or since >= BROADCAST_MIN_S:
            self._broadcast(act)
        elif act.flush is None:
            act.flush = asyncio.get_running_loop().call_later(BROADCAST_MIN_S - since, self._flush, act)

    def _flush(self, act: _Active) -> None:
        act.flush = None
        if act.run.id in self.active:
            self._broadcast(act)

    def _broadcast(self, act: _Active, full: bool = False) -> None:
        """Live updates leave out the recorded telemetry (browsers have the live samples); the terminal one
        carries everything."""
        act.last_broadcast = time.monotonic()
        if not self.cluster.hub.clients:
            return
        run = act.run
        if not full:
            orig_series = run.series
            try:
                run.series = {k: v for k, v in orig_series.items() if not k.startswith("telemetry.")}
                run_json = run.model_dump_json()
            finally:
                run.series = orig_series
        else:
            run_json = run.model_dump_json()
        self.cluster.hub.broadcast_text(f'{{"type":"bench","run":{run_json}}}', droppable=False)

    def _event(self, run: BenchRun, title: str, detail: str) -> None:
        self.cluster.add_event(
            Event(
                id=0,
                ts=time.time(),
                node_id=run.nodes[0] if len(run.nodes) == 1 else None,
                severity="info",
                kind="bench",
                title=title,
                detail=detail[:500],
            )
        )

    @staticmethod
    def _params_text(run: BenchRun) -> str:
        parts = []
        for k, v in run.params.items():
            parts.append(f"{k}={'+'.join(map(str, v)) if isinstance(v, list) else v}")
        return ", ".join(parts) or "default parameters"

    # -- queries for the API ----------------------------------------------------------------------
    @staticmethod
    def _summary_copy(run: BenchRun) -> BenchRun:
        series = {k: v for k, v in run.series.items() if not k.startswith("telemetry.")}
        return run.model_copy(update={"node_states": {}, "series": series})

    def get(self, run_id: str) -> BenchRun:
        act = self.active.get(run_id)
        if act is not None:
            return act.run.model_copy()
        run = self.store.get(run_id)
        if run is None:
            raise BenchError(
                404,
                Problem(message=f"No benchmark run {run_id}", cause="It may have been deleted", fix=""),
            )
        return run

    def _get_summary(self, run_id: str) -> BenchRun:
        act = self.active.get(run_id)
        if act is not None:
            return self._summary_copy(act.run)
        run = self.store.get_summary(run_id)
        if run is None:
            raise BenchError(
                404,
                Problem(message=f"No benchmark run {run_id}", cause="It may have been deleted", fix=""),
            )
        return run

    def list(self, bench_id: str | None, node: str | None, status: str | None, limit: int) -> list[BenchRun]:
        out = []
        for run in self.store.run_list(bench_id, node, status, limit):
            if run.id in self.active:
                out.append(self._summary_copy(self.active[run.id].run))
            else:
                out.append(run)
        return out

    async def cancel(self, run_id: str) -> BenchRun:
        act = self.active.get(run_id)
        if act is None:
            return self.get(run_id)  # 404, or already finished: nothing to do
        if not act.user_cancel:
            act.user_cancel = True
            act.notes.append("Cancelled by user")
            if act.cancel_ts is None:
                self._cancel_nodes(act)
            if run_id in self.active:
                act.run.phase = "Cancelling"
                self._changed(act)
        return self.get(run_id)

    def delete(self, run_id: str) -> None:
        if run_id in self.active or self.get(run_id).status in ("queued", "running"):
            raise BenchError(
                409,
                Problem(
                    message="This run is still in progress",
                    cause="Running benchmarks cannot be deleted",
                    fix="Cancel it first, then delete it",
                ),
            )
        self.store.delete(run_id)

    def set_baseline(self, bench_id: str, run_id: str) -> BenchRun:
        run = self.get(run_id)
        if run.bench_id != bench_id:
            raise BenchError(
                400,
                Problem(
                    message="Run belongs to a different benchmark",
                    cause=f"Run {run_id} is {run.bench_id}, not {bench_id}",
                    fix=f"Pick a {bench_id} run",
                ),
            )
        if run.status != "succeeded":
            raise BenchError(
                400,
                Problem(
                    message="Only a successful run can be a baseline",
                    cause=f"Run {run_id} is {run.status}",
                    fix="Pick a run that succeeded",
                ),
            )
        if issue := run.metadata.get("baseline_issue"):
            raise BenchError(
                400,
                Problem(
                    message="This inference run cannot be a baseline",
                    cause=issue,
                    fix="Repeat the run with a named model and check that every request succeeds.",
                ),
            )
        prev = self.store.baseline_id(bench_id, run.params_key)
        self.store.set_baseline(bench_id, run.params_key, run.id)
        run.baseline_for = True
        name = run.metadata.get("bench_name") or bench_id
        self.cluster.add_event(
            Event(
                id=0,
                ts=time.time(),
                node_id=run.nodes[0] if len(run.nodes) == 1 else None,
                severity="info",
                kind="bench",
                title=f"Baseline set: {name}",
                detail=(
                    f"Run {run.id} on {', '.join(run.nodes)} is the baseline for {self._params_text(run)}; "
                    f"later runs with these parameters are flagged when more than "
                    f"{self.cluster.settings.regression_pct:g}% worse"
                ),
            )
        )
        if prev and prev != run.id and (old := self.store.get(prev)) is not None:
            self.cluster.hub.broadcast({"type": "bench", "run": old.model_dump(mode="json")})
        self.cluster.hub.broadcast({"type": "bench", "run": run.model_dump(mode="json")})
        return run

    def compare(self, ids: builtins.list[str]) -> dict[str, Any]:
        runs = [self._get_summary(i) for i in ids]
        metrics: dict[tuple[str, str | None, str, str], dict[str, Any]] = {}
        inference_levels = {}
        for run in runs:
            if (
                run.bench_id == "llm-inference"
                and run.status == "succeeded"
                and (levels := self.store.inference_levels(run.id))
            ):
                inference_levels[run.id] = levels
            for r in run.results:
                m = metrics.setdefault(
                    (r.metric, r.node_id, r.unit, r.better),
                    {
                        "metric": r.metric,
                        "label": shown_label(r),
                        "unit": r.unit,
                        "better": r.better,
                        "node_id": r.node_id,
                        "values": {},
                    },
                )
                m["values"][run.id] = None if unsupported(r) else r.value
        return {
            "runs": [r.model_dump(mode="json") for r in runs],
            "metrics": list(metrics.values()),
            "comparison_issues": comparison_issues(runs),
            "inference_levels": inference_levels,
        }
