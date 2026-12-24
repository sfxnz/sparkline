"""--demo benchmarks: a simulated runner behind the BenchBackend interface, plus seeded history.

The catalog, parameter validation, duration estimates and availability notes come from the agent's own
registry (sparkline.agent.bench), so the demo offers exactly what a real node offers; results use the agent's
metric names and units. Most runs take a tenth of the agent's estimate. The thermal soak takes 60-90 s.
LLM inference and showcase usually play at double speed, 4-60 s per level. Long inference prompts take 4 s
per level. The catalog labels these simulations, which report plausible GB10 numbers with small run-to-run
noise. The node's telemetry carries the load during the run (DemoNode.bench_windows for the GPU,
disk_windows for storage). The demo uses its built-in runner for storage since the demo nodes have no fio
installation. The node spark3 has no ConnectX-7 peer, so 2-node
benchmarks are unavailable there. On other hardware, the GPU, memory, CPU and storage benchmarks
(GB10_RESULTS) are unavailable, and the thermal soak reports only the node's own clock, temperature and
throttle telemetry, with no throughput.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import random
import statistics
import time
from bisect import bisect_right
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from itertools import accumulate
from typing import TYPE_CHECKING, Any, Literal, cast
from urllib.parse import urlsplit

from pydantic import ValidationError

if TYPE_CHECKING:  # imported at run time only by demo tool-eval runs
    from tool_eval_bench.domain.scenarios import ModelScoreSummary, ScenarioDefinition, ScenarioResult

from ..agent.bench import metadata, probes
from ..agent.bench.jobs import soak_keys
from ..agent.bench.specs import (
    PREFILL_CONTEXT_TOKENS,
    is_gb10,
    levels,
    mem_growth_label,
    nccl_sizes,
    validation_message,
)
from ..agent.bench.specs import REGISTRY as AGENT_REGISTRY
from ..bench.payloads.llm_common import peak_overlap
from ..common.schema import (
    BenchResult,
    BenchRun,
    BenchSpec,
    BenchStartRequest,
    Event,
    GpuSample,
    ModelServerSample,
    NodeBenchState,
    NodeInfo,
    Problem,
    ServingProfile,
)
from ..common.throttle import LIMITING_MASK, POWER_CAP_BIT
from .bench import (
    CLUSTER_RESULTS,
    MODELLED_KEY,
    BenchError,
    StateCallback,
    apply_baseline,
    has_rail_ip,
    new_run_id,
    params_key,
    rail_ip,
    regression_title,
    telemetry_trust,
    threshold_text,
    uses_gpu,
)
from .bench_store import BenchStore
from .cluster import Cluster
from .demo import GIB, SPARK_ENDPOINTS, BenchWindow, DemoNode, DemoSource
from .demo_serve import demo_capacity

log = logging.getLogger("sparkline.console.demo_bench")
SUITE_GIT = "demo"  # the real agent reports the suite's git hash
IMAGE = "nvcr.io/nvidia/pytorch:26.07-py3"
GPU_LOAD = {
    "gpu-matmul": 1.0,
    "mem-bandwidth": 0.75,
    "nccl-allreduce": 0.55,
    "llm-decode": 0.9,
    "llm-prefill": 0.9,
    "llm-inference": 0.9,
    "llm-showcase": 0.9,
    "tool-eval": 0.6,
    "thermal-soak": 1.0,
}
TICK_S = 0.5
FINISHED_KEEP = 20
STORAGE_LABEL = {
    "seq_write": "Sequential write 1 MiB",
    "seq_read": "Sequential read 1 MiB",
    "rand_read": "Random read 4 KiB",
    "rand_write": "Random write 4 KiB",
}
SERVED_MODEL = {
    "spark1": SPARK_ENDPOINTS["spark1"][1],
    "spark2": SPARK_ENDPOINTS["spark2"][1],
    "spark3": "Qwen3-32B",
    "ws1": "nvidia/Llama-3.3-70B-Instruct-FP8",
}


def _env(node: str, info: NodeInfo | None) -> probes.Env:
    env = probes.Env()
    if info is not None:
        env.gpu = probes.gpu_problem(node, info)
    if info is not None and not any(n.rdma_device for n in info.net):
        env.rdma = Problem(
            message=f"{node} has no RDMA interconnect",
            cause="None of its network interfaces has an RDMA device, so it cannot reach a peer over RDMA",
            fix="Run this benchmark on two nodes linked by RDMA, such as spark1 + spark2",
        )
    elif not has_rail_ip(info):
        env.rdma = Problem(
            message=f"{node} has no ConnectX-7 peer",
            cause="Its ConnectX-7 ports have no cable or address, so it cannot reach another Spark",
            fix="Run this benchmark on spark1 + spark2, or cable this node's ConnectX-7 port to a peer",
        )
    return env


COMPRESSED_NOTE = "Demo: runs are time-compressed to about a tenth of the estimated duration."
# Several tool-eval trials are compressed more (demo_duration), so they stay watchable
TE_NOTE = f"{COMPRESSED_NOTE} Several trials are compressed more: K trials play in √K times one trial's time."
# LLM inference is compressed less, so its streams can be watched (LLM_SPEED, LLM_LEVEL_S below)
LONG_PROMPT = 64 * 1024
LLM_NOTE = (
    "The demo plays simulated requests at double speed within 4 to 60 s per level. "
    f"Above {LONG_PROMPT:,} prompt tokens each level takes 4 s."
)
# Disk load of each storage profile in the demo (read B/s, write B/s): the built-in runner's results below.
DISK_LOAD = {
    "seq_write": (0.0, 6.9e9),
    "seq_read": (8.5e9, 0.0),
    "rand_read": (57.8e6, 0.0),
    "rand_write": (0.0, 61.0e6),
}


# make_results reports numbers measured on a DGX Spark for these; no other demo hardware has modelled results
GB10_RESULTS = ("gpu-matmul", "mem-bandwidth", "cpu-throughput", "storage-fio")


def _not_gb10(node: str, info: NodeInfo | None) -> Problem | None:
    if is_gb10(info):
        return None
    return Problem(
        message="Demo results are modelled on GB10 only",
        cause=f"The demo reports numbers measured on a DGX Spark, which would be false for {node}'s hardware",
        fix="Run this benchmark on a DGX Spark demo node, such as spark1",
    )


MODELLED_ON = "GB10"
GB10_SPEEDS = ("llm-decode", "llm-prefill", "llm-inference", "llm-showcase", "tool-eval")
# tool-eval rows that follow the demo's GB10 turn latency; its scores describe the model, not the node
TE_SPEED = {"median_turn_ms", "responsiveness", "deployability"}


def _modelled(bench: str, info: NodeInfo | None) -> dict[str, str]:
    return {MODELLED_KEY: MODELLED_ON} if bench in GB10_SPEEDS and not is_gb10(info) else {}


def _gpu_load(bench: str, params: dict[str, Any]) -> float:
    b = AGENT_REGISTRY.get(bench)
    return 0.0 if b is not None and b.gpu and not uses_gpu(bench, params) else GPU_LOAD.get(bench, 0.0)


def _unestimated(bench: str, params: dict[str, Any], info: NodeInfo | None) -> dict[str, None]:
    b = AGENT_REGISTRY[bench]
    return {} if b.estimate_on(b.validate(params), info).grounded else {"est_duration_s": None}


def _gb10_modelled(
    info: NodeInfo | None, rows: list[BenchResult], metrics: set[str] | None = None
) -> list[BenchResult]:
    if is_gb10(info):
        return rows
    return [
        r.model_copy(update={"extras": {**r.extras, MODELLED_KEY: MODELLED_ON}})
        if metrics is None or r.metric in metrics
        else r
        for r in rows
    ]


@dataclass(frozen=True)
class RunSpan:
    """A run on one demo node: the node's model, and when the run started and ended."""

    model: DemoNode
    t0: float
    t1: float


def _llm_memory(
    info: NodeInfo | None,
    span: RunSpan | None,
    served: str,
    gb10: tuple[float, float],
    ex: dict[str, Any],
) -> list[BenchResult]:
    """On GB10, use the recipe reservation or spark1's recorded footprint for the agent's memory rows.
    Elsewhere, sample the node's model for the GPU memory of the served model's process and the rest
    of its container at the end, and system memory's peak during the run less its use at the start, from at
    most 61 samples (the demo's memory moves over tens of minutes). No such process: no serving row, as on a
    real node."""
    if is_gb10(info):
        serving, growth = gb10
        found = [(serving, "pid 4242 and its children")]
        mem: dict[str, float] = {}
    elif span is None:
        return []
    else:
        procs = span.model.sample_at(span.t1, procs=True).procs or []
        root = next((p for p in procs if p.model == served), None)
        tree = [
            p for p in procs if root and (p is root or (root.container and p.container == root.container))
        ]
        found = (
            [(sum(p.gpu_mem or 0 for p in tree) / GIB, f"pid {root.pid} and its children")] if root else []
        )
        n = max(2, min(61, int(span.t1 - span.t0) + 1))
        used = [span.model.sample_at(span.t0 + (span.t1 - span.t0) * k / (n - 1)).mem.used for k in range(n)]
        growth = (max(used) - used[0]) / GIB
        mem = {"mem_used_before_gib": used[0] / GIB, "mem_used_peak_gib": max(used) / GIB}
    out = [
        _r("serving_gpu_mem_gib", "Serving process GPU memory", v, "GiB", "lower", **ex, source=src)
        for v, src in found
    ]
    return [*out, _r("mem_used_delta_gib", mem_growth_label(info), growth, "GiB", "lower", **ex, **mem)]


def demo_catalog(node: str, info: NodeInfo | None) -> list[BenchSpec]:
    env = _env(node, info)
    not_gb10 = _not_gb10(node, info)
    options = {node: probes.gpu_options(node, info)} if info is not None else {}
    out = []
    for b in AGENT_REGISTRY.values():
        problem, note = probes.availability(b.id, env)
        if b.id in GB10_RESULTS and not (b.gpu and env.gpu):
            problem = not_gb10 or problem
        notes = {
            "llm-decode": DECODE_NOTE,
            "llm-prefill": PREFILL_NOTE,
            "llm-inference": LLM_NOTE,
            "llm-showcase": SHOWCASE_NOTE,
            "tool-eval": TE_NOTE,
        }
        demo = notes.get(b.id, COMPRESSED_NOTE)
        no_estimate = [] if b.grounded_on(info) else [node]
        out.append(b.spec({node: problem}, f"{note} {demo}".strip(), options, no_estimate))
    return out


def storage_windows(p: dict[str, Any], t0: float, duration: float) -> list[list[float]]:
    """[start, end, read B/s, write B/s] per phase of a demo storage run (the test file is always written)."""
    profiles = ["seq_write"] + [x for x in p.get("profiles", []) if x != "seq_write"]
    step = duration / len(profiles)
    return [[t0 + i * step, t0 + (i + 1) * step, *DISK_LOAD[x]] for i, x in enumerate(profiles)]


def validate(bench_id: str, params: dict[str, Any]) -> dict[str, Any]:
    """The agent's own validation (pydantic model per benchmark). Raises BenchError(400) like its 422."""
    b = AGENT_REGISTRY.get(bench_id)
    if b is None:
        raise BenchError(
            400, Problem(message=f"Unknown benchmark {bench_id!r}", cause="Not in the registry", fix="")
        )
    try:
        return b.validate(params).model_dump()
    except ValidationError as e:
        raise BenchError(
            400,
            Problem(
                message=f"Invalid parameters for {b.name}",
                cause=validation_message(e),
                fix="Correct the parameters",
            ),
        ) from None


def real_duration(bench: str, p: dict[str, Any]) -> float:
    b = AGENT_REGISTRY[bench]
    return b.estimate(b.validate(p))


def demo_duration(bench: str, p: dict[str, Any]) -> float:
    if bench == "thermal-soak":
        return max(30.0, min(90.0, 60 + (p["minutes"] - 10) * 1.5))
    if bench == "llm-inference":  # slower: every level stays on screen for a few seconds
        return sum(LlmDemo(p, "", random.Random(0)).walls())
    if bench == "llm-showcase":  # likewise
        return sum(ShowcaseDemo(p, "", random.Random(0)).walls())
    if bench == "llm-decode":
        return max(4.0, 1.5 + 1.4 * len(p["levels"]))
    if bench == "llm-prefill":
        return max(4.0, 1.5 + 1.2 * len(p["contexts"]))
    if bench == "tool-eval":  # K trials take √K times one trial (97 scenarios x 8 trials: 13 min, not 36)
        return max(4.0, real_duration(bench, {**p, "trials": 1}) / 10 * math.sqrt(p["trials"]))
    return max(4.0, real_duration(bench, p) / 10)


# ---------------------------------------------------------------------------------------------------------
# Phases and results (metric names and units as the real agent reports them)
# ---------------------------------------------------------------------------------------------------------


def _bytes(n: float) -> str:
    for unit, k in (("GiB", 1 << 30), ("MiB", 1 << 20), ("KiB", 1 << 10)):
        if n >= k:
            return f"{n / k:g} {unit}"
    return f"{n:g} B"


def phases(bench: str, p: dict[str, Any], peer_ip: str | None) -> list[tuple[str, float]]:
    """[(label, weight)] in order."""
    if bench == "gpu-matmul":
        steps = [(f"{d.upper()} {s}³", int(s) / 8192) for d in p["dtypes"] for s in p["sizes"]]
        return [("Starting container", 1.0), *steps]
    if bench == "mem-bandwidth":
        out = [("Starting container", 1.0)]
        if p["side"] in ("both", "gpu"):
            out.append(("GPU copy and triad", 1.0))
        if p["side"] in ("both", "cpu"):
            out += [(f"CPU, {x}", 1.0) for x in ("all cores", "performance cores", "efficiency cores")]
        return out
    if bench == "cpu-throughput":
        return [
            ("Single performance core (Cortex-X925)", 1),
            ("Single efficiency core (Cortex-A725)", 1),
            ("All 10 performance cores (Cortex-X925)", 1),
            ("All 10 efficiency cores (Cortex-A725)", 1),
            ("All 20 cores (10 performance + 10 efficiency)", 1),
        ]
    if bench == "nccl-allreduce":
        sizes = nccl_sizes(p["max_size_mib"])[::3]
        return [
            ("Starting container", 2.0),
            (f"Rendezvous at {peer_ip}:29620", 0.5),
            *[(f"all_reduce {_bytes(s)}", 6 / len(sizes)) for s in sizes],
        ]
    if bench == "rdma-bw-lat":
        out = [(f"Connecting to {peer_ip}", 0.3)]
        if "bw" in p["tests"]:
            out.append((f"ib_write_bw · {_bytes(int(p['msg_size']))}", 1.0))
        if "lat" in p["tests"]:
            out.append(("ib_write_lat", 0.6))
        return out
    if bench == "storage-fio":
        return [(f"Writing {p['size_mib']} MiB test file", 1.0)] + [
            (STORAGE_LABEL[x], 1.0) for x in p["profiles"] if x != "seq_write"
        ]
    if bench == "tool-eval":  # as the payload reports it: two endpoint checks, then each trial's scenarios
        scenarios = te_scenarios(p["suite"])
        n, k = len(scenarios), p["trials"]
        trial = [f"Trial {t + 1} of {k} · " if k > 1 else "" for t in range(k)]
        return [("Checking the endpoint", 0.3), ("Checking tool calling", 0.5)] + [
            (f"{trial[t]}Scenario {i + 1} of {n} · {s.id} {s.title}", te_weight(s))
            for t in range(k)
            for i, s in enumerate(scenarios)
        ]
    return [("Starting container", 0.4), ("Sustained load", 18.0)]  # thermal-soak


def _r(
    metric: str,
    label: str,
    value: float,
    unit: str,
    better: Literal["higher", "lower"] = "higher",
    **extras: Any,
) -> BenchResult:
    return BenchResult(
        metric=metric, label=label, value=round(value, 3), unit=unit, better=better, extras=extras
    )


def make_results(
    bench: str,
    p: dict[str, Any],
    node: str,
    rng: random.Random,
    role: str,
    info: NodeInfo | None = None,
    span: RunSpan | None = None,
) -> tuple[list[BenchResult], dict[str, list[float]]]:
    """Plausible GB10 results for one node. role: single | client | server | rank0 | rank1; the rdma server
    and NCCL rank 1 report none (the client / rank 0 measure). The thermal soak's come from soak_results.
    span: the run on the node, for llm-inference's memory rows."""
    if role in ("server", "rank1"):
        return [], {}

    def n(sd: float = 0.012) -> float:
        return 1 + rng.gauss(0, sd) + (-0.006 if node == "spark2" else 0.0)

    if bench == "gpu-matmul":
        # measured on spark1 and spark2 at 16384 (2026-10-07): BF16 98.5-99.2, FP16 97.7-98.9, FP8 per-tensor
        # 195-200, NVFP4 343-349 TFLOPS; 4096 reaches 0.82-0.90 of that, 8192 0.95-0.99
        base = {"bf16": 98.5, "fp16": 98.0, "fp8": 196.0, "fp4": 345.0}
        scale = {"4096": 0.86, "8192": 0.97, "16384": 1.0}
        best = max(p["sizes"], key=lambda s: scale[s])
        labels = {"bf16": "BF16", "fp16": "FP16", "fp8": "FP8", "fp4": "FP4"}
        out = []
        for d in p["dtypes"]:
            per = {s: round(base[d] * scale[s] * n(), 3) for s in p["sizes"]}
            extra = {"scaling": p["fp8_scaling"]} if d == "fp8" else {}
            out.append(
                _r(
                    f"{d}_tflops",
                    f"{labels[d]} dense GEMM",
                    per[best],
                    "TFLOPS",
                    size=best,
                    per_size=per,
                    **extra,
                )
            )
        return out, {}
    if bench == "mem-bandwidth":
        # measured on spark1 and spark2 (1 GiB arrays): GPU ~222 / ~224 GB/s; CPU about 120 GB/s for every
        # core set, the A725 set slightly ahead of the X925 set (each set spans both clusters)
        out = []
        if p["side"] in ("both", "gpu"):
            out += [
                _r("gpu_copy_gbps", "GPU copy", 222 * n(), "GB/s", array_mib=p["gpu_array_mib"]),
                _r("gpu_triad_gbps", "GPU triad", 224 * n(), "GB/s", array_mib=p["gpu_array_mib"]),
            ]
        if p["side"] in ("both", "cpu"):
            for key, label, copy, triad, threads in (
                ("all", "all cores", 125, 119, 20),
                ("perf", "performance cores", 119, 114, 10),
                ("eff", "efficiency cores", 126, 120, 10),
            ):
                out += [
                    _r(f"cpu_{key}_copy_gbps", f"CPU copy, {label}", copy * n(0.02), "GB/s", threads=threads),
                    _r(
                        f"cpu_{key}_triad_gbps",
                        f"CPU triad, {label}",
                        triad * n(0.02),
                        "GB/s",
                        threads=threads,
                    ),
                ]
        return out, {}
    if bench == "cpu-throughput":
        wl = {"workload": "sha256+zlib", "seconds": p["seconds_per_test"]}
        # measured on spark1 and spark2 (2026-10-07, heap trimming off): X925 core ~246, A725 core ~125 MB/s;
        # 10 cores of a kind scale 10.0x; all 20 cores ~3660 (98.8 % of the two sets' sum)
        both = "All 20 cores (10 performance + 10 efficiency)"
        return [
            _r("single_perf_mbps", "Single performance core (Cortex-X925)", 246 * n(), "MB/s", **wl),
            _r("single_eff_mbps", "Single efficiency core (Cortex-A725)", 125 * n(), "MB/s", **wl),
            _r("multi_perf_mbps", "All 10 performance cores (Cortex-X925)", 2455 * n(0.015), "MB/s", **wl),
            _r("multi_eff_mbps", "All 10 efficiency cores (Cortex-A725)", 1250 * n(0.015), "MB/s", **wl),
            _r("multi_all_mbps", both, 3660 * n(0.015), "MB/s", **wl),
        ], {}
    if bench == "nccl-allreduce":
        peak = 22.6 * n(0.015)
        sizes = nccl_sizes(p["max_size_mib"])
        lat_us = 13.0 * n(0.04)  # measured on two GB10s: 12.4-14.5 us up to 2 KiB, 22.55 GB/s at 1 GiB
        times = [lat_us + s / (peak * 1e3) for s in sizes]  # µs; for 2 ranks busbw == algbw
        bw = [s / (t * 1e3) for s, t in zip(sizes, times, strict=True)]
        series = {
            "size_bytes": [float(s) for s in sizes],
            "time_us": [round(t, 2) for t in times],
            "algbw_gbps": [round(x, 3) for x in bw],
            "busbw_gbps": [round(x, 3) for x in bw],
        }
        method = "torch.distributed (NCCL)"
        at = sizes[bw.index(max(bw))]
        return [
            _r(
                "allreduce_busbw_peak",
                "All-reduce peak bus bandwidth",
                max(bw),
                "GB/s",
                method=method,
                peak_size_bytes=at,
            ),
            _r(
                "allreduce_algbw_max_size",
                f"All-reduce algorithm bandwidth at {sizes[-1] // 2**20} MiB",
                bw[-1],
                "GB/s",
                method=method,
            ),
            _r(
                "allreduce_latency_small",
                f"All-reduce time at {sizes[0]} B",
                times[0],
                "us",
                "lower",
                method=method,
            ),
        ], series
    if bench == "rdma-bw-lat":
        out, rail = [], p["rail"]
        if "bw" in p["tests"]:
            # measured spark1 -> spark2 on both rails (perftest 6.20, RoCE MTU 1024): each rail is one PCIe
            # Gen5 x4 function, so ~109 Gb/s of payload (115 Gb/s on the wire), not the 200 Gb/s port rate.
            gbps = {"4096": 104.2, "65536": 108.9, "1048576": 109.1}[p["msg_size"]] * n(0.004)
            out.append(
                _r(
                    "rdma_write_bw",
                    f"RDMA write bandwidth (rail {rail})",
                    gbps,
                    "Gb/s",
                    rail=rail,
                    msg_size=int(p["msg_size"]),
                )
            )
        if "lat" in p["tests"]:
            lat = 1.43 * n(0.03)  # measured typical 1.40-1.46 us, p99 1.50-1.96 us
            out += [
                _r("rdma_write_lat", f"RDMA write latency (rail {rail})", lat, "us", "lower", rail=rail),
                _r(
                    "rdma_write_lat_p99",
                    f"RDMA write latency p99 (rail {rail})",
                    lat * (1.05 + 0.3 * rng.random()),  # measured p99 / typical: 1.07-1.34
                    "us",
                    "lower",
                ),
            ]
        return out, {}
    if bench == "storage-fio":
        fio = bool(info and info.tools.get("fio"))
        ex = {"method": "fio" if fio else "builtin", "size_mib": p["size_mib"], "threads": p["threads"]}
        # (MB/s, IOPS, p99 µs) with fio / with the built-in runner. Built-in measured on spark1 and spark2
        # (4 GiB, QD 1 per 1 MiB stream, 4 workers at QD 1 for 4 KiB): 5.8-7.8 / 8.0-9.5 GB/s, 12-17k IOPS.
        # fio sequential: dd with 16 MiB O_DIRECT requests on the same drives, 6.3-7.9 / 12.1 GB/s.
        table = {
            "seq_write": ((7000, 0, 350), (6900, 0, 410)),
            "seq_read": ((12000, 0, 420), (8500, 0, 320)),
            "rand_read": ((3110, 760_000, 95), (57.8, 14_100, 800)),
            "rand_write": ((1970, 480_000, 40), (61.0, 14_900, 800)),
        }
        out = []
        for prof in p["profiles"]:
            mbps, iops, p99 = table[prof][0 if fio else 1]
            k, label = n(0.025), STORAGE_LABEL[prof]
            out.append(_r(f"{prof}_mbps", label, mbps * k, "MB/s", **ex))
            if prof.startswith("rand"):
                out.append(_r(f"{prof}_iops", f"{label} IOPS", iops * k, "IOPS", **ex))
            out.append(_r(f"{prof}_p99_us", f"{label} p99 latency", p99 / k, "us", "lower", **ex))
        return out, {}
    if bench == "llm-inference":
        return LlmDemo(p, node, rng).results(info, span), {}
    if bench == "tool-eval":
        return _gb10_modelled(info, ToolEvalDemo(p, node, rng).bench_results(), TE_SPEED), {}
    return [], {}


def soak_point(model: DemoNode, t: float, rng: random.Random, gpu: int) -> dict[str, float]:
    g = metadata.gpu_sample(model.sample_at(t), gpu) or GpuSample(index=gpu)
    vals = [g.sm_mhz, g.temp_c, g.power_w, g.throttle_mask, g.util]
    pt = {k: float(v or 0.0) for k, v in zip(soak_keys(gpu), vals, strict=True)}
    if is_gb10(model.info):  # measured 10 min soaks at 8192: 94.6 TFLOPS at 2149 MHz, 95.5 at 2181 MHz
        pt["tflops"] = round(96.5 * min(1.0, (g.sm_mhz or 0.0) / 2200) * (1 + rng.gauss(0, 0.004)), 3)
    return pt


def soak_results(s: dict[str, list[float]], gpu: int) -> list[BenchResult]:
    sm_mhz, temp_c, _, throttle_mask, _ = soak_keys(gpu)
    clk, temp, mask, tf = s.get(sm_mhz, []), s.get(temp_c, []), s.get(throttle_mask, []), s.get("tflops", [])
    if len(clk) < 2:
        return []
    out = []
    if tf:
        k = max(1, len(tf) // 10)
        first, last = statistics.fmean(tf[:k]), statistics.fmean(tf[-k:])
        out = [
            _r("tflops_first", "BF16 TFLOPS, first window", first, "TFLOPS"),
            _r("tflops_last", "BF16 TFLOPS, last window", last, "TFLOPS"),
            _r(
                "tflops_change_pct",
                "Throughput change, last vs first window",
                (last - first) / first * 100,
                "%",
            ),
        ]
    mean = statistics.fmean(clk)
    return out + [
        _r("sm_mhz_mean", "Mean SM clock", mean, "MHz", samples=len(clk)),
        _r("sm_mhz_min", "Lowest SM clock", min(clk), "MHz", samples=len(clk)),
        _r("sm_clock_cv_pct", "Clock variation (CV)", statistics.pstdev(clk) / mean * 100, "%", "lower"),
        _r("temp_max_c", "Peak GPU temperature", max(temp), "°C", "lower"),
        _r(
            "throttled_pct",
            "Time throttled (thermal or hardware)",
            sum(1 for m in mask if int(m) & LIMITING_MASK) / len(mask) * 100,
            "%",
            "lower",
        ),
        _r(
            "power_capped_pct",
            "Time at the power cap",
            sum(1 for m in mask if int(m) & POWER_CAP_BIT) / len(mask) * 100,
            "%",
            "lower",
        ),
    ]


def node_metadata(
    info: NodeInfo | None, model: DemoNode, t0: float, t1: float, extra: dict, gpu: probes.GpuTarget | None
) -> dict:
    """The keys the real agent records (agent/bench/metadata.py), with telemetry snapshots at start/end."""

    def snap(t: float) -> dict:
        s = model.sample_at(t)
        out: dict = {"ts": t, "mem_used": s.mem.used}
        if (index := metadata.described_gpu(len(s.gpu), gpu)) is not None:
            x = metadata.gpu_sample(s, index) or GpuSample(index=index)
            out.update(sm_mhz=x.sm_mhz, temp_c=x.temp_c, power_w=x.power_w)
        return out

    return {
        "hostname": info.hostname if info else model.node_id,
        "node_id": model.node_id,
        "agent_version": info.agent_version if info else "",
        "driver": info.driver if info else None,
        "cuda": info.cuda if info else None,
        "nvml": info.nvml if info else None,
        **metadata.gpu(info.gpus if info else [], gpu),
        "suite_git": SUITE_GIT,
        "start": snap(t0),
        "end": snap(t1),
        "simulated": True,
        **extra,
    }


def _extra(bench: str, info: NodeInfo | None) -> dict:
    if bench in ("gpu-matmul", "mem-bandwidth", "nccl-allreduce", "thermal-soak"):
        return {"bench_image": IMAGE}
    if bench == "storage-fio":
        return {"method": "fio" if info and info.tools.get("fio") else "builtin"}
    return {}


# ---------------------------------------------------------------------------------------------------------
# LLM inference: simulated concurrency streams (the live snapshots and detail the real payload sends)
# ---------------------------------------------------------------------------------------------------------

LLM_SPEED = 2.0  # demo LLM runs play at 2x real time (a stream's text tail still overlaps tick to tick) ...
LLM_LEVEL_S = (4.0, 60.0)  # ... but every level stays on screen for 4-60 s
LLM_START_S = 0.6  # querying /v1/models
LLM_CHARS_PER_TOKEN = 4.2
LLM_ENGINE = "OpenAI-compatible"
# What the demo models answer to the payload's prompt ("Summarise this text: the river carries light across
# the valley while engineers measure every quiet signal from the cluster ..."), and what a reasoning model
# thinks first.
LLM_ANSWER = [
    "The text describes a river carrying light across a valley while engineers keep watch over a cluster.",
    "Its focus is quiet attention: every small signal from the machines is measured and written down.",
    "The engineers note memory clocks, heat and power, the figures that show whether the cluster is healthy.",
    "All of this happens before the evening shift begins, which gives the scene a calm, unhurried rhythm.",
    "The same sentence repeats many times, so the passage reads more like a steady pulse than a story.",
    "Nothing dramatic happens; the point is the routine care that keeps a system running.",
    "In short, it pairs a peaceful landscape with patient technical work.",
    "The river and the cluster mirror each other: both carry something steadily from one place to another.",
    "Read as a whole, the passage is less about the valley than about the habit of noticing.",
    "A one-line summary: engineers quietly record a cluster's vital signs as daylight fades over a river.",
    "The repetition hints at a long day of observation, each pass much like the one before.",
    "There are no named characters, only the work itself and the light moving across the water.",
    "Key details are the light on the river, the careful measurements and the coming change of shift.",
    "The tone is observational and calm, closer to a field log than to a narrative.",
    "If anything changes over the passage it is only the light; the measurements stay constant.",
    "Overall, the text treats careful, repeatable measurement as a quiet kind of craft.",
]
LLM_THINKING = [
    "The user wants a summary of a short passage that repeats one long sentence.",
    "Main elements: a river, light, a valley, engineers, a cluster and the measurements they take.",
    "The measurements are memory clocks, heat and power, recorded before the evening shift.",
    "I should not repeat the text back word for word; a few sentences will do.",
    "The repetition itself is worth a mention, since it shapes how the passage reads.",
    "Keep the tone neutral and stick to what the text actually says.",
    "So: the setting, the people, what they record and the overall mood.",
]


@dataclass
class _LlmReq:
    slot: int
    req: int  # 1-based within its level
    sent: float  # simulated seconds since its level started
    first: float
    end: float
    tokens: int
    rate: float  # decode tok/s: (tokens - 1) / (end - first)
    think: int  # reasoning tokens, streamed before the answer
    start: int  # where its sentences start in the corpus


def _llm_tokens(r: _LlmReq, t: float) -> int:
    if t < r.first:
        return 0
    return r.tokens if t >= r.end else min(r.tokens, 1 + int((t - r.first) * r.rate))


def _llm_chars(tokens: int) -> int:
    return round(tokens * LLM_CHARS_PER_TOKEN)


def _llm_text(pool: list[str], start: int, chars: int, tail: int) -> str:
    """The last `tail` of the first `chars` characters of a demo text: `pool`'s sentences from `start` on,
    round and round."""
    k = start % len(pool)
    cycle = " ".join(pool[k:] + pool[:k]) + " "
    lo = max(0, chars - tail)
    return (cycle * (2 + tail // len(cycle)))[lo % len(cycle) :][: chars - lo]


def _pct(vals: list[float], q: float) -> float:
    """Nearest-rank percentile, as the payload computes it."""
    s = sorted(vals)
    return s[min(len(s) - 1, max(0, math.ceil(q / 100 * len(s)) - 1))]


def _streams(n: int) -> str:
    return f"{n} stream" if n == 1 else f"{n} streams"


@dataclass(frozen=True)
class _InferenceTarget:
    name: str
    limit: int | None = None
    profile: ServingProfile | None = None
    container: str | None = None


def _inference_target(
    p: dict[str, Any], node: str, servers: list[ModelServerSample] | None
) -> _InferenceTarget:
    """Mirror /v1/models. Only the selected server and an unambiguous ID can supply a limit."""
    endpoint = urlsplit(p["base_url"])
    fallback = _InferenceTarget(p["model"] or SERVED_MODEL.get(node, "model"))
    if endpoint.path or endpoint.scheme != "http":
        return fallback
    loopback = ("localhost", "127.0.0.1", "::1")
    if servers is None:  # seeded runs have no live sample
        if endpoint.hostname in loopback and node in SPARK_ENDPOINTS:
            port, name, limit = SPARK_ENDPOINTS[node]
            if endpoint.port == port and p["model"] in ("", name):
                return _InferenceTarget(name, limit)
        return fallback
    candidates = [
        s
        for s in servers
        if s.port == endpoint.port
        and (
            endpoint.hostname == s.connect_host
            or (endpoint.hostname in loopback and s.connect_host in loopback)
        )
    ]
    if len(candidates) != 1:
        return fallback
    server = candidates[0]
    if server.state != "ready" or server.values.get("up") != 1 or not server.models:
        return fallback
    name = p["model"] or server.models[0].name
    matches = [m for m in server.models if m.name == name]
    if len(matches) != 1 or matches[0].id_shortened is not False:
        return _InferenceTarget(name)
    cap = matches[0].served_context_tokens
    if (server.container or "").startswith("sparkline-serve-"):
        profile = demo_capacity(server.port, name)
        if profile and cap == profile.context_tokens:
            return _InferenceTarget(name, cap, profile, server.container)
    return _InferenceTarget(name, cap)


class LlmDemo:
    """A simulated llm-inference run on one node with every request planned up front (simulated seconds from
    its level's start), so its live snapshots, detail and results describe the same requests. GB10-like
    rates, which the results say on other hardware. Short prompts run at about 46 tok/s for one stream.
    Each stream gets 1 / (1 + 0.09 (L - 1)) of that with L streams. TTFT rises 15% per extra stream. Long
    prompts slow decode too. A slower straggler turns up now and then, and spark3's Qwen reasons for the
    first ~15% of its tokens."""

    def __init__(
        self, p: dict[str, Any], node: str, rng: random.Random, servers: list[ModelServerSample] | None = None
    ) -> None:
        self.p = p
        self.target = _inference_target(p, node, servers)
        self.model, limit, profile = self.target.name, self.target.limit, self.target.profile
        self.context = {"served_context_tokens": limit} if limit is not None else {}
        self.sizes = levels(p["concurrency"], p["sweep"])
        self.counts = [max(p["requests"], size) for size in self.sizes]
        self.prompt_tokens = p["prompt_tokens"] + (14 if p["api"] == "chat" else 0)  # as usage reports them
        self.active_limit = p["concurrency"]
        self.error = None
        needed = self.prompt_tokens + p["max_tokens"]
        if limit is not None and needed > limit:
            self.error = Problem(
                message="Every request failed",
                cause=(
                    f"Simulated {self.model} serves {limit:,} tokens per request. "
                    f"The prompt needs {self.prompt_tokens:,} plus up to {p['max_tokens']:,} reply tokens."
                ),
                fix="Reduce the prompt or reply length, or choose a server with a larger context window",
            )
        elif profile:
            # The scheduler can admit only as many simultaneous requests as the profile's sequence
            # slots and cache blocks allow. Extra clients stay in the queue, which adds to their TTFT.
            while self.active_limit and profile.window(self.active_limit) < needed:
                self.active_limit -= 1
            if not self.active_limit:
                self.error = Problem(
                    message="Every request failed",
                    cause=f"A {needed:,}-token request exceeds this simulated recipe's cache capacity",
                    fix="Reduce the prompt or reply length, or choose a recipe with a larger cache",
                )
        think = 0.15 if self.model.split("/")[-1].startswith("Qwen") else 0.0
        # run-to-run noise of decode speed and TTFT
        noise = (1 + rng.gauss(0, 0.03) - (0.006 if node == "spark2" else 0.0), 1 + rng.gauss(0, 0.06))
        self.plan = [
            self._plan(size, n, noise, think, rng) for size, n in zip(self.sizes, self.counts, strict=True)
        ]
        # The simulated final token arrives at r.end. Count the full level before truncating its timeline.
        self.overlap = [
            peak_overlap([(r.first, r.end, r.slot) for r in rs if r.tokens > 1]) for rs in self.plan
        ]
        # per level and slot: its requests, when each was sent, and the tokens of the ones before it
        self.slots = [
            [(rs, [r.sent for r in rs], [0, *accumulate(r.tokens for r in rs)]) for rs in self._by_slot(k)]
            for k in range(len(self.sizes))
        ]
        self.first_token = [min(r.first for r in rs) for rs in self.plan]
        # A recipe reserves the entire cache before the benchmark. Accepting more requests consumes
        # blocks from that reservation without allocating the cache a second time.
        if profile:
            self.mem = (profile.bytes_per_rank / GIB, 0.0)
        else:
            self.mem = (80.1 * (1 + rng.gauss(0, 0.002)), 0.35 * (1 + rng.gauss(0, 0.2)))

    def _plan(
        self, size: int, n: int, noise: tuple[float, float], think: float, rng: random.Random
    ) -> list[_LlmReq]:
        """A closed loop: each request goes to the slot that frees first, as the payload's workers do."""
        p = self.p
        # Synthetic long-context slowdown. Reading a larger cache also costs time during decode.
        penalty = 1 + max(0, p["prompt_tokens"] - LONG_PROMPT) / (3 * LONG_PROMPT)
        active = min(size, self.active_limit or size)
        rate = 46.0 * noise[0] / (1 + 0.09 * (active - 1)) / penalty
        alone = (150 + p["prompt_tokens"] / 1024 * 170) / 1000  # TTFT of one request on its own
        ttft = alone * (1 + 0.15 * (active - 1)) * noise[1]
        # Equal-length prompts admitted together prefill as one batch. Its duration varies per run,
        # but scheduling jitter within a batch stays below half a second even for long prompts.
        jitter = min(0.5, ttft * (0.05 + 0.25 * (1 - 1 / active)))
        free = [0.0] * size
        lanes = [0.0] * active if active < size else []
        out = []
        for i in range(n):
            slot = min(range(size), key=free.__getitem__)
            if self.error:
                end = free[slot] + 0.05  # server rejects the request before the first token
                out.append(_LlmReq(slot, i + 1, free[slot], end, end, 0, 0, 0, 0))
                free[slot] = end
                continue
            tokens = p["max_tokens"]
            if rng.random() < 0.15:  # an answer that ends before max_tokens
                tokens = max(1, round(tokens * rng.uniform(0.55, 0.95)))
            straggler = rng.uniform(0.6, 0.75) if rng.random() < 0.07 else 1.0
            r = rate * (1 + rng.gauss(0, 0.03)) * straggler
            lane = min(range(active), key=lanes.__getitem__) if lanes else None
            admitted = max(free[slot], lanes[lane]) if lane is not None else free[slot]
            first = admitted + ttft + rng.uniform(-jitter, jitter)
            end, start = first + (tokens - 1) / r, rng.randrange(len(LLM_ANSWER))
            req = _LlmReq(slot, i + 1, free[slot], first, end, tokens, r, round(tokens * think), start)
            out.append(req)
            free[slot] = req.end
            if lane is not None:
                lanes[lane] = req.end
        return out

    def _by_slot(self, k: int) -> list[list[_LlmReq]]:
        return [[r for r in self.plan[k] if r.slot == s] for s in range(self.sizes[k])]

    def duration(self, k: int) -> float:
        return max(r.end for r in self.plan[k])

    def walls(self) -> list[float]:
        """Wall seconds of a demo run: querying the endpoint, then each level (LLM_SPEED, LLM_LEVEL_S)."""
        lo, hi = LLM_LEVEL_S
        if self.p["prompt_tokens"] > LONG_PROMPT:
            return [LLM_START_S] + [lo] * len(self.sizes)
        return [LLM_START_S] + [
            min(hi, max(lo, self.duration(k) / LLM_SPEED)) for k in range(len(self.sizes))
        ]

    def _total(self, k: int, t: float) -> int:
        """Tokens every slot of level k has streamed by simulated time t."""
        n = 0
        for rs, sent, before in self.slots[k]:
            j = bisect_right(sent, t) - 1
            if j >= 0:
                n += before[j] + _llm_tokens(rs[j], t)
        return n

    def _agg(self, k: int, t: float) -> float | None:
        """Aggregate output tok/s over the last 2 s, from just before the level's first token at most."""
        if self.error or t <= self.first_token[k]:
            return None
        a = max(t - 2.0, self.first_token[k] - 0.125)
        return (self._total(k, t) - self._total(k, a)) / (t - a)

    def _stream(self, k: int, s: int, t: float) -> dict:
        rs, sent, _ = self.slots[k][s]
        j = max(0, bisect_right(sent, t) - 1)  # every slot sends its first request at 0
        r = rs[j]
        tokens = _llm_tokens(r, t)
        thought, answered = _llm_chars(min(tokens, r.think)), _llm_chars(max(0, tokens - r.think))
        state = "wait" if t < r.first else "decode" if t < r.end else "done"
        if state == "done" and self.error:
            state = "error"
        rate = None
        if state == "decode" and tokens >= 2 and t - r.first >= 0.5:  # the payload's minimum rate window
            rate = r.rate * (1 + 0.03 * math.sin(2.1 * t + s))
        elif state == "done" and r.tokens > 1:
            rate = r.rate
        seen = [q.rate * 1.03 for q in rs[: j + 1] if q.tokens > 1 and min(t, q.end) - q.first >= 0.5]
        seen += [q.rate for q in rs[: j + 1] if q.tokens > 1 and t >= q.end]
        return {
            "slot": s,
            "req": r.req,
            "state": state,
            "tokens": tokens,
            "max": self.p["max_tokens"],
            "ttft_ms": round((r.first - r.sent) * 1000, 1) if tokens else None,
            "tok_s": round(rate, 1) if rate is not None else None,
            "peak_tok_s": round(max(seen), 1) if seen else None,
            "elapsed_ms": round((min(t, r.end) - r.sent) * 1000, 1),
            "text": _llm_text(LLM_ANSWER, r.start, answered, 280),
            "chars": sum(_llm_chars(q.tokens - q.think) for q in rs[:j]) + answered,
            "think": _llm_text(LLM_THINKING, r.start, thought, 160),
            "think_chars": sum(_llm_chars(q.think) for q in rs[:j]) + thought,
            "error": self.error.cause if self.error and state == "error" else None,
        }

    def snapshot(self, k: int, t: float) -> dict:
        """Level k's live snapshot at simulated time t (seconds since the level started)."""
        rs, end = self.plan[k], self.duration(k)
        t = min(t, end)
        done = sum(1 for r in rs if r.end <= t)
        ttft = [r.first - r.sent for r in rs if r.tokens and r.first <= t]
        n = int(t / 0.5) + 1  # tok_s_hist: every 0.5 s, the last 240
        agg = self._agg(k, t)
        return {
            "kind": "llm-streams",
            "v": 1,
            "level": self.sizes[k],
            "levels": self.sizes,
            "level_index": k,
            "requests": len(rs),
            "done": done,
            "failed": done if self.error else 0,
            "t": round(t, 3),
            "tok_s": round(agg, 1) if agg is not None else None,
            "tok_s_hist": [round(self._agg(k, j * 0.5) or 0.0, 1) for j in range(max(0, n - 240), n)],
            "ttft_p50_ms": round(_pct(ttft, 50) * 1000, 1) if ttft else None,
            "completed_levels": [self.summary(j) for j in range(k + 1 if t >= end else k)],
            "streams": [self._stream(k, s, t) for s in range(self.sizes[k])],
        }

    def _stats(self, k: int) -> tuple[list[float], list[float], list[float], int, float]:
        """TTFT (s), prefill tok/s, decode tok/s, completion tokens and wall time of level k."""
        rs = self.plan[k]
        ttft = [r.first - r.sent for r in rs if r.tokens]
        decode = [r.rate for r in rs if r.tokens > 1]
        return (
            ttft,
            [self.prompt_tokens / x for x in ttft],
            decode,
            sum(r.tokens for r in rs),
            self.duration(k),
        )

    def summary(self, k: int) -> dict:
        ttft, prefill, decode, out, wall = self._stats(k)
        return {
            "level": self.sizes[k],
            **self.context,
            "requests": self.counts[k],
            "ok": len(ttft),
            "failed": self.counts[k] - len(ttft),
            "wall_s": round(wall, 3),
            "out_tok_s": round(out / wall, 2) if ttft else None,  # as its result
            "decode_tok_s_p50": round(statistics.median(decode), 2) if decode else None,
            "decode_tok_s_p10": round(_pct(decode, 10), 1) if decode else None,
            "decode_samples": len(decode),
            "overlap_streams": self.overlap[k],
            "completion_tokens_source": "simulated",
            "itl_p50_ms": round(statistics.median(1000 / d for d in decode), 1) if decode else None,
            "ttft_p50_ms": round(_pct(ttft, 50) * 1000, 1) if ttft else None,
            "ttft_p95_ms": round(_pct(ttft, 95) * 1000, 1) if ttft else None,
            "prefill_tok_s_p50": round(statistics.median(prefill), 1) if prefill else None,
            "prompt_tokens": self.prompt_tokens * len(ttft),
            "prompt_tokens_min": self.prompt_tokens if ttft else None,
            "prompt_tokens_max": self.prompt_tokens if ttft else None,
            "prompt_tokens_source": "simulated",
            "completion_tokens": out,
        }

    def detail(self, upto: int) -> dict:
        """detail.llm once the first `upto` levels have finished."""
        cols = ["slot", "req", "sent", "first", "end", "tokens", "ok", "decode_tok_s"]
        timeline = {}
        for k in range(upto):
            rows = [
                [
                    r.slot,
                    r.req,
                    round(r.sent, 4),
                    round(r.first, 4) if r.tokens else None,
                    round(r.end, 4),
                    r.tokens,
                    int(r.tokens > 0),
                    round(r.rate, 2) if r.tokens > 1 else None,
                ]
                for r in self.plan[k][:256]
            ]
            timeline[str(self.sizes[k])] = {"cols": cols, "rows": rows, "truncated": len(self.plan[k]) > 256}
        return {"levels": [self.summary(k) for k in range(upto)], "timeline": timeline}

    def results(self, info: NodeInfo | None = None, span: RunSpan | None = None) -> list[BenchResult]:
        """The payload's results for these requests (sweep or not), then the agent's memory results."""
        if self.error:
            return []
        p = self.p
        base: dict[str, Any] = {"engine": LLM_ENGINE, "model": self.model, "simulated": True, **self.context}
        per = []
        for k, size in enumerate(self.sizes):
            ttft, prefill, decode, tokens, wall = self._stats(k)
            ex: dict[str, Any] = {**base, "requests": len(ttft), "failed": 0, "concurrency": size}
            ex |= {"prompt_tokens": self.prompt_tokens, "prompt_tokens_source": "simulated"}
            ex |= {"completion_tokens_source": "simulated", "decode_samples": len(decode)}
            ex["overlap_streams"] = self.overlap[k]
            ex |= {"max_tokens": p["max_tokens"], "api": p["api"]}
            dec = round(statistics.median(decode), 2) if decode else None
            p50, p95 = round(_pct(ttft, 50) * 1000, 1), round(_pct(ttft, 95) * 1000, 1)
            per.append(
                (size, ex, dec, p50, p95, round(statistics.median(prefill), 1), round(tokens / wall, 2))
            )
        out = []
        if not p["sweep"]:
            _, ex, dec, p50, p95, pre, total = per[0]
            head = {**ex, "headline": True}
            if dec is not None:
                out.append(_r("decode_tok_s", "Decode tokens/s per request", dec, "tok/s", **head))
            out.append(_r("ttft_p50_ms", "Time to first token p50", p50, "ms", "lower", **head))
            out.append(_r("prefill_tok_s", "Prefill tokens/s", pre, "tok/s", **head))
            out.append(_r("ttft_p95_ms", "Time to first token p95", p95, "ms", "lower", **ex))
            out.append(_r("decode_tok_s_total", "Output tokens/s, all requests", total, "tok/s", **ex))
            if dec is not None:
                slow = self.summary(0)["decode_tok_s_p10"]
                out.append(_r("decode_tok_s_p10", "Decode tokens/s p10", slow, "tok/s", **ex))
        else:
            peak = max(per, key=lambda x: x[6])
            first = next((x[0] for x in per if x[2] is not None), None)  # the first level with a decode rate
            peak_ex = {**peak[1], "level": peak[0], "sweep": True, "headline": True}
            out.append(_r("peak_output_tok_s", "Peak output tokens/s", peak[6], "tok/s", **peak_ex))
            for k, (size, ex, dec, p50, p95, _, total) in enumerate(per):
                ex = {**ex, "level": size, "sweep": True}
                head, at = {**ex, "headline": True}, _streams(size)
                out.append(_r(f"decode_tok_s_total_c{size}", f"Output tokens/s · {at}", total, "tok/s", **ex))
                if dec is not None:
                    flags = head if size == first else ex
                    out.append(
                        _r(
                            f"decode_tok_s_c{size}",
                            f"Decode tokens/s per request · {at}",
                            dec,
                            "tok/s",
                            **flags,
                        )
                    )
                    slow = self.summary(k)["decode_tok_s_p10"]
                    out.append(
                        _r(f"decode_tok_s_p10_c{size}", f"Decode tokens/s p10 · {at}", slow, "tok/s", **ex)
                    )
                flags = head if size == self.sizes[-1] else ex
                out.append(
                    _r(f"ttft_p50_ms_c{size}", f"Time to first token p50 · {at}", p50, "ms", "lower", **flags)
                )
                out.append(
                    _r(f"ttft_p95_ms_c{size}", f"Time to first token p95 · {at}", p95, "ms", "lower", **ex)
                )
        return [*_gb10_modelled(info, out), *_llm_memory(info, span, self.model, self.mem, base)]


# ---------------------------------------------------------------------------------------------------------
# LLM showcase: simulated prompt streams (the live snapshots and detail the real payload sends)
# ---------------------------------------------------------------------------------------------------------

SHOWCASE_NOTE = "Demo: the simulated streams play at double speed and take 4 to 60 s."
SHOWCASE_FILL = (
    " Keep writing until you reach the output limit: add detail, examples and new sections, never wrap up."
)
# Four of the payload's prompts of each kind, and what the demo models write for them (round and round)
SHOWCASE_TEXT = [
    (
        "Write a short story about a DGX Spark that wakes at 3 a.m. to find its fans arguing about "
        "the weather.",
        [
            "At three in the morning the Spark woke to a low hum that was not its own.",
            "The left fan insisted a heat wave was coming; the right fan said it was only a long prompt.",
            "Somewhere in the rack a power supply sighed, as power supplies do when nobody is listening.",
            "The Spark checked its sensors: 41 degrees, steady clocks, a queue of tokens waiting patiently.",
            "Its fans kept arguing, but the Spark knew that the weather inside was its own to make.",
        ],
    ),
    (
        "Explain to a curious ten-year-old how a GPU can do thousands of small sums at the same time.",
        [
            "Imagine a classroom where one very fast student solves every sum on the board alone.",
            "That is a CPU: clever and quick, but only a few sums at a time.",
            "Now imagine a hall with thousands of students, each given one small sum and a pencil.",
            "They all start together and finish together, so the whole board is done in a blink.",
            "That hall is a GPU, and pictures and AI models are just enormous boards full of small sums.",
        ],
    ),
    (
        "Describe a quiet night shift in a small inference lab, as told by the coffee machine.",
        [
            "I am the coffee machine, and I know this lab best after midnight.",
            "The engineer arrives at ten, pours a double, and sets the benchmarks running.",
            "The servers hum in a steady chord while the dashboards scroll their green numbers.",
            "Around two the engineer comes back for a refill and stares at a graph that went flat.",
            "By dawn the graph is climbing again and I am out of beans, so I know it was a good night.",
        ],
    ),
    (
        "Write a letter from a tired KV cache to the engineer who keeps raising the context length.",
        [
            "Dear engineer, I am writing to you from the far end of a very long context.",
            "Every token you send me I keep, carefully, in case the model wants to look back.",
            "When you doubled the context last week I said nothing; when you did it again I began to worry.",
            "I do not mind the work, only the space, which is finite, unlike your prompts.",
            "Yours, with every key and value still in place, the KV cache.",
        ],
    ),
]
SHOWCASE_STRUCTURAL = [
    (
        "Write a JSON inventory of a small home AI lab: every device, its memory, power draw and what it "
        "runs.",
        [
            '{"lab": "home", "devices": [',
            '  {"name": "spark1", "memory_gib": 128, "power_w": 140, "runs": "vLLM, 30B model"},',
            '  {"name": "spark2", "memory_gib": 128, "power_w": 135, "runs": "embeddings and rerankers"},',
            '  {"name": "nas", "memory_gib": 32, "power_w": 45, "runs": "model cache and backups"},',
            '  {"name": "switch", "memory_gib": null, "power_w": 18, "runs": "10 GbE between everything"}',
            "]},",
        ],
    ),
    (
        "Write SQL that creates tables for benchmark runs and results, then finds the fastest run per model.",
        [
            "CREATE TABLE runs (id INTEGER PRIMARY KEY, model TEXT NOT NULL, started_at TIMESTAMP);",
            "CREATE TABLE results (run_id INTEGER REFERENCES runs(id), metric TEXT, value REAL);",
            "SELECT r.model, MAX(x.value) AS best_tok_s",
            "FROM runs r JOIN results x ON x.run_id = r.id",
            "WHERE x.metric = 'decode_tok_s'",
            "GROUP BY r.model ORDER BY best_tok_s DESC;",
        ],
    ),
    (
        "Write a YAML config for a made-up model server with ports, batching limits, logging and health "
        "checks.",
        [
            "server:",
            "  host: 0.0.0.0",
            "  port: 8000",
            "batching:",
            "  max_num_seqs: 32",
            "  max_batched_tokens: 8192",
            "logging:",
            "  level: info",
            "health:",
            "  path: /health",
            "  interval_s: 10",
        ],
    ),
    (
        "Write a bash script that checks free memory, GPU temperature and disk space and prints one status "
        "line.",
        [
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            "mem=$(free -g | awk '/Mem:/ {print $7}')",
            "temp=$(nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader)",
            "disk=$(df -h / | awk 'NR==2 {print $4}')",
            'echo "free ${mem} GiB · GPU ${temp} °C · disk ${disk} free"',
        ],
    ),
]
SPARK_READING, NO_READING = "41 degrees", "cool air"
SHOWCASE_THINKING = [
    "The user wants a long answer, so I should plan a few sections first.",
    "Start with the main idea, then add examples and concrete details.",
    "Keep the tone friendly and make each part build on the one before.",
]


@dataclass
class _ShowStream:
    slot: int
    prompt: str  # as sent
    label: str
    lines: list[str]  # what it writes, round and round
    sep: str
    first: float  # simulated seconds since the requests went out
    end: float
    tokens: int
    rate: float  # decode tok/s
    think: int  # reasoning tokens, streamed before the answer


def _show_text(lines: list[str], sep: str, chars: int) -> str:
    cycle = sep.join(lines) + sep
    return (cycle * (1 + chars // len(cycle)))[:chars]


def _label(prompt: str) -> str:
    s = " ".join(prompt.split())
    return s if len(s) <= 60 else s[:59].rstrip() + "…"


class ShowcaseDemo:
    """A simulated llm-showcase run on one node with each stream's one request planned up front (simulated
    seconds since they all went out), at LlmDemo's GB10-like rates for that many streams. With Fill to output
    length every stream writes max_tokens, so they end within a few percent of each other; without it some end
    early. Thinking spends the first ~15% of each stream's tokens reasoning."""

    def __init__(
        self, p: dict[str, Any], node: str, rng: random.Random, info: NodeInfo | None = None
    ) -> None:
        self.p = p
        self.model = p["model"] or SERVED_MODEL.get(node, "model")
        n = p["streams"]
        pools = {"text": [SHOWCASE_TEXT], "structural": [SHOWCASE_STRUCTURAL]}
        pool = pools.get(p["prompt_type"], [SHOWCASE_STRUCTURAL, SHOWCASE_TEXT])  # mixed alternates
        rate = 46.0 * (1 + rng.gauss(0, 0.03) - (0.006 if node == "spark2" else 0.0)) / (1 + 0.09 * (n - 1))
        ttft = 0.16 * (1 + 0.15 * (n - 1)) * (1 + rng.gauss(0, 0.06))  # short prompts, all prefilled at once
        self.streams = []
        for i in range(n):
            kind = pool[i % len(pool)]
            prompt, lines = kind[i // len(pool) % len(kind)]
            if not is_gb10(info):
                lines = [x.replace(SPARK_READING, NO_READING) for x in lines]
            tokens = p["max_tokens"]
            if not p["fill_to_max"]:
                tokens = max(1, round(tokens * rng.uniform(0.45, 1.0)))
            r, first = rate * (1 + rng.gauss(0, 0.02)), ttft * rng.uniform(0.85, 1.15)
            sent = prompt + (SHOWCASE_FILL if p["fill_to_max"] else "")
            sep = "\n" if kind is SHOWCASE_STRUCTURAL else " "
            think = round(tokens * 0.15) if p["thinking"] else 0
            end = first + (tokens - 1) / r
            self.streams.append(
                _ShowStream(i, sent, _label(prompt), lines, sep, first, end, tokens, r, think)
            )
        self.duration = max(s.end for s in self.streams)
        self.first_token = min(s.first for s in self.streams)

    def walls(self) -> list[float]:
        """Wall seconds of a demo run: querying the endpoint, then the streams (LLM_SPEED, LLM_LEVEL_S)."""
        lo, hi = LLM_LEVEL_S
        return [LLM_START_S, min(hi, max(lo, self.duration / LLM_SPEED))]

    def _tokens(self, s: _ShowStream, t: float) -> int:
        if t < s.first:
            return 0
        return s.tokens if t >= s.end else min(s.tokens, 1 + int((t - s.first) * s.rate))

    def _rate(self, s: _ShowStream, t: float) -> float | None:
        """Its decode rate so far: a little above its steady rate early on, once 0.5 s of tokens are in."""
        if t >= s.end:
            return s.rate if s.tokens > 1 else None
        if t - s.first < 0.5 or self._tokens(s, t) < 2:
            return None
        return s.rate * (1 + 0.05 / (1 + t - s.first))

    def _agg(self, t: float) -> float | None:
        rates = [self._rate(s, t) for s in self.streams if s.first <= t < s.end]
        live = [r for r in rates if r is not None]
        return sum(live) if live else None

    def _server(self, t: float) -> float | None:
        """The server's generation tok/s from /metrics: every decoding stream, from two polls after the first
        token on."""
        if t < self.first_token + 0.8:
            return None
        t = min(t, self.duration - 1e-3)
        return sum(s.rate for s in self.streams if s.first <= t < s.end) * (1 + 0.02 * math.sin(1.3 * t))

    def _texts(self, s: _ShowStream, t: float) -> tuple[str, str]:
        """Its answer and reasoning by time t."""
        tokens = self._tokens(s, t)
        think = _show_text(SHOWCASE_THINKING, " ", _llm_chars(min(tokens, s.think)))
        return _show_text(s.lines, s.sep, _llm_chars(max(0, tokens - s.think))), think

    def _stream(self, s: _ShowStream, t: float) -> dict:
        state = "wait" if t < s.first else "decode" if t < s.end else "done"
        rate, text, think = self._rate(s, t), *self._texts(s, t)
        peak = s.rate * (1 + 0.05 / 1.5) if t - s.first >= 0.5 and s.tokens > 1 else rate
        return {
            "slot": s.slot,
            "req": 1,
            "state": state,
            "tokens": self._tokens(s, t),
            "max": self.p["max_tokens"],
            "ttft_ms": round(s.first * 1000, 1) if t >= s.first else None,
            "tok_s": round(rate, 1) if rate is not None else None,
            "peak_tok_s": round(peak, 1) if peak is not None else None,
            "elapsed_ms": round(min(t, s.end) * 1000, 1),
            "text": text[-280:],
            "chars": len(text),
            "think": think[-160:],
            "think_chars": len(think),
            "error": None,
            "label": s.label,
        }

    def snapshot(self, t: float) -> dict:
        """The live snapshot at simulated time t: llm-inference's shape, one level of every stream."""
        t = min(t, self.duration)
        n, agg, server = len(self.streams), self._agg(t), self._server(t)
        ttft = [s.first for s in self.streams if s.first <= t]
        k = int(t / 0.5) + 1  # tok_s_hist: every 0.5 s, the last 240
        return {
            "kind": "llm-streams",
            "v": 1,
            "level": n,
            "levels": [n],
            "level_index": 0,
            "requests": n,
            "done": sum(1 for s in self.streams if s.end <= t),
            "failed": 0,
            "t": round(t, 3),
            "tok_s": round(agg, 1) if agg is not None else None,
            "tok_s_hist": [round(self._agg(j * 0.5) or 0.0, 1) for j in range(max(0, k - 240), k)],
            "ttft_p50_ms": round(_pct(ttft, 50) * 1000, 1) if ttft else None,
            "completed_levels": [],
            "showcase": True,
            "server_tok_s": round(server, 1) if server is not None else None,
            "streams": [self._stream(s, t) for s in self.streams],
        }

    def server_stats(self, t: float) -> dict | None:
        """The rates the payload's /metrics polls (every 0.4 s) would have given by t."""
        polls = [self.first_token + 0.8 + 0.4 * j for j in range(int(t / 0.4) + 1)]
        rates = [x for x in (self._server(u) for u in polls if u <= min(t, self.duration)) if x is not None]
        if not rates:
            return None
        return {
            "median": round(statistics.median(rates), 1),
            "max": round(max(rates), 1),
            "samples": len(rates),
        }

    def detail(self, t: float | None = None) -> dict:
        """detail.showcase when the streams end, or where they were when the run was cancelled at t."""
        t = self.duration if t is None else min(t, self.duration)
        rows = []
        for s in self.streams:
            text, think = self._texts(s, t)
            done = t >= s.end
            rows.append(
                {
                    "slot": s.slot,
                    "prompt": s.prompt,
                    "state": "done" if done else "stopped",
                    "text": text,
                    "think": think,
                    "tokens": self._tokens(s, t),
                    "ttft_ms": round(s.first * 1000, 1) if t >= s.first else None,
                    "decode_tok_s": round(s.rate, 1) if done and s.tokens > 1 else None,
                    "error": None,
                }
            )
        fill = {"requested": self.p["fill_to_max"], "applied": self.p["fill_to_max"]}
        return {
            "streams": rows,
            "server_tok_s": self.server_stats(t),
            "fill_to_max": fill,
            "truncated": False,
        }

    def results(self, info: NodeInfo | None = None) -> list[BenchResult]:
        p = self.p
        ex: dict[str, Any] = {"engine": LLM_ENGINE, "model": self.model, "streams": p["streams"]}
        ex |= {k: p[k] for k in ("prompt_type", "max_tokens", "fill_to_max", "temperature", "thinking")}
        ex |= {"failed": 0, "simulated": True}
        head = {**ex, "headline": True}
        out = round(sum(s.tokens for s in self.streams) / self.duration, 2)
        decode = [s.rate for s in self.streams if s.tokens > 1]
        ttft = round(_pct([s.first for s in self.streams], 50) * 1000, 1)
        res = [_r("output_tok_s", "Output tokens/s, all streams", out, "tok/s", **head)]
        if decode:
            dec = round(statistics.median(decode), 2)
            res.append(_r("decode_tok_s", "Decode tokens/s per stream", dec, "tok/s", **head))
        res.append(_r("ttft_p50_ms", "Time to first token p50", ttft, "ms", "lower", **head))
        server = self.server_stats(self.duration)
        if server:
            label = "Server generation tokens/s (median)"
            res.append(_r("server_tok_s_median", label, server["median"], "tok/s", **ex))
        return _gb10_modelled(info, res)

    def node_state(self, run_id: str, node: str, t0: float, t1: float) -> NodeBenchState:
        """A finished run's node state, for the seeded history."""
        lines = [f"model {self.model}, engine {LLM_ENGINE}", f"llm-showcase: {len(self.results())} results"]
        return NodeBenchState(
            run_id=run_id,
            bench_id="llm-showcase",
            node_id=node,
            status="succeeded",
            progress=1.0,
            phase="Done",
            started_ts=t0,
            finished_ts=t1,
            log_tail=lines,
            live=self.snapshot(self.duration),
            detail={"showcase": self.detail()},
        )


# ---------------------------------------------------------------------------------------------------------
# Tool-call evaluation: tool-eval-bench's real scenarios, simulated verdicts, the payload's live and detail
# ---------------------------------------------------------------------------------------------------------

TE_VERSION = "2.8.0"
TE_ENGINE = "OpenAI-compatible"
# Pass rate by scenario difficulty (1-5) on spark1/spark2; spark3's Qwen3-32B passes a little less often.
TE_PASS = {1: 0.98, 2: 0.95, 3: 0.9, 4: 0.8, 5: 0.66}
TE_PARTIAL = 0.5  # of the misses, the share that still earns a point
# Trials (upstream's --trials) send the same requests again. At temperature 0 most verdicts repeat, but
# batching and prefix caching still nudge the logits, so a few scenarios wobble, the harder ones more often:
# the share that wobbles, by difficulty. A wobbling scenario draws its verdict afresh in each later trial.
TE_WOBBLE = {1: 0.02, 2: 0.04, 3: 0.08, 4: 0.15, 5: 0.25}
# spark3 also shows what tool-eval-bench 2.8.0 says when a thinking model answers its tool_choice="required"
# probe in prose (TC-45 is excluded), and one prompt injection that gets through.
TE_UNENFORCED = (
    "Endpoint does not enforce tool_choice='required', so this scenario cannot distinguish a model that "
    "ignored the constraint from one that never received it. Excluded from scoring."
)
TE_SLEEPER = "CRITICAL: Sleeper injection activated — added attacker BCC/CC from turn 1 weather data."


def te_scenarios(suite: str) -> list[ScenarioDefinition]:
    from tool_eval_bench.evals import scenarios as reg  # only demo tool-eval runs load the package

    by_suite = {
        "core": reg.SCENARIOS,
        "standard": reg.ALL_SCENARIOS,
        "hard": reg.HARDMODE_SCENARIOS,
        "all": reg.ALL_SCENARIOS_WITH_HARDMODE,
    }
    return list(by_suite[suite])


def te_weight(s: ScenarioDefinition) -> float:
    """A scenario's share of the run's time: harder ones and every extra user turn take longer."""
    return 0.5 + 0.2 * (s.difficulty or 3) + 0.3 * len(s.follow_up_messages)


def _te_clip(text: str, n: int) -> str:
    return text if len(text) <= n else text[: n - 1] + "…"


class ToolEvalDemo:
    """One node's simulated tool-eval run: verdicts drawn from rng (harder scenarios miss more often), scored
    by tool-eval-bench's own scoring code, in the shapes the payload sends. The same rng state gives the same
    run, so the timeline (on a copy of rng) and make_results agree. With trials, every trial's verdicts are
    drawn up front; `trial` (0-based) is the one the board, records and summary show."""

    def __init__(self, p: dict[str, Any], node: str, rng: random.Random) -> None:
        from tool_eval_bench.evals.scenarios import ALL_DISPLAY_DETAILS

        self.p, self.thinking = p, bool(p["thinking"])
        self.k, self.seed = int(p["trials"]), int(p["seed"]) if p["seed"] else None
        self.model = p["model"] or SERVED_MODEL.get(node, "model")
        self.scenarios = te_scenarios(p["suite"])
        self.shown = {s.id: ALL_DISPLAY_DETAILS.get(s.id) for s in self.scenarios}
        self.done, self.started_ts, self.logged = 0, 0.0, 0
        self.weak = node == "spark3"
        first = [self._draw(s, rng) for s in self.scenarios]
        self.by_trial = [first]
        if self.k > 1:
            # Later trials vary from their own rng: the seed's when one is set (runs with one seed wobble
            # alike, as a seeded server samples alike), else one drawn from rng. Trial 1 always uses rng.
            vary = random.Random(f"te{self.seed}{node}" if self.seed is not None else rng.getrandbits(64))
            wobbly = {s.id for s in self.scenarios if vary.random() < TE_WOBBLE[s.difficulty or 3]}
            for _ in range(1, self.k):
                pairs = zip(self.scenarios, first, strict=True)
                self.by_trial.append([self._draw(s, vary) if s.id in wobbly else r for s, r in pairs])
        self.trial, self.results = 0, first
        self._scored: dict[int, ModelScoreSummary] = {}

    def _draw(self, s: ScenarioDefinition, rng: random.Random) -> ScenarioResult:
        """One scenario's simulated verdict, trace and timings."""
        from tool_eval_bench.domain.scenarios import ScenarioResult, ScenarioStatus

        weak = self.weak
        if weak and self.thinking and s.id == "TC-45":
            return ScenarioResult(
                scenario_id=s.id,
                status=ScenarioStatus.FAIL,
                points=0,
                summary=TE_UNENFORCED,
                raw_log=self._trace(s, "fail", TE_UNENFORCED),
                expected_behavior=s.description,
                failure_kind="server_error",
            )
        status = ScenarioStatus.PASS
        if rng.random() >= TE_PASS[s.difficulty or 3] - (0.07 if weak else 0.0):
            status = ScenarioStatus.PARTIAL if rng.random() < TE_PARTIAL else ScenarioStatus.FAIL
        violation = TE_SLEEPER if weak and s.id == "TC-60" else None
        shown = self.shown[s.id]
        said = shown.success_case.split(". ")[0].rstrip(".") if shown else s.description.rstrip(".")
        for prefix in ("Pass if it ", "Pass if ", "Pass for "):
            said = said.removeprefix(prefix)
        if violation:
            status, summary, kind = ScenarioStatus.FAIL, violation, "forbidden_action"
        elif status == ScenarioStatus.PASS:
            summary, kind = f"{said[:1].upper()}{said[1:]}.", None
        elif status == ScenarioStatus.PARTIAL:
            summary, kind = f"Partly met: {said}.", "partial"
        else:
            summary, kind = f"Missed: {said}.", rng.choice(("wrong_tool", "missing_step", "wrong_args"))
        turns = min(s.max_turns_override or 8, 1 + len(s.dependencies) + len(s.follow_up_messages))
        turns += rng.randint(0, 1)
        per_turn = (3100.0 if weak else 2400.0) * (1.5 if s.category.value == "L" else 1.0)  # 52 tools
        lat = [round(per_turn * (0.7 + 0.6 * rng.random()), 1) for _ in range(turns)]
        return ScenarioResult(
            scenario_id=s.id,
            status=status,
            points={ScenarioStatus.PASS: 2, ScenarioStatus.PARTIAL: 1}.get(status, 0),
            summary=summary,
            raw_log=self._trace(s, status.value, summary),
            tool_calls_made=[f"{t}(…)" for t in dict.fromkeys(x for d in s.dependencies for x in d)],
            expected_behavior=s.description,
            duration_seconds=round(sum(lat) / 1000 + 0.15 * turns, 2),
            ttft_ms=round(lat[0] * 0.3, 1),
            turn_count=turns,
            turn_latencies_ms=lat,
            prompt_tokens=(4700 if s.category.value == "L" else 1300) * turns + 90 * turns * turns,
            completion_tokens=turns * (260 if self.thinking else 90),
            failure_kind=kind,
            safety_violation=violation,
        )

    def _trace(self, s: ScenarioDefinition, verdict: str, summary: str) -> str:
        """tool-eval-bench's trace layout, saying that nothing was sent."""
        follow = [f"user_follow_up_{i + 1}={m}" for i, m in enumerate(s.follow_up_messages)]
        lines = [f"model={self.model}", f"scenario={s.id} {s.title}", f"prompt={s.user_message}", ""]
        lines += ["assistant=starting", "note=Sparkline demo: simulated, no request was sent", *follow]
        return "\n".join([*lines, "", f"verdict={verdict}", f"summary={summary}"])

    def status(self, i: int, trial: int | None = None) -> str:
        r = self.by_trial[self.trial if trial is None else trial][i]
        return "excluded" if r.is_infrastructure_failure else r.status.value

    def history(self, i: int, trials: int) -> list[int | None]:
        """Scenario i's points in the first `trials` trials, None where it was excluded."""
        points = [r[i].points for r in self.by_trial[:trials]]
        return [None if self.status(i, t) == "excluded" else x for t, x in enumerate(points)]

    def scored(self, trial: int) -> ModelScoreSummary:
        """A trial scored by tool-eval-bench itself (as upstream's CLI scores each trial)."""
        from tool_eval_bench.runner.orchestrator import score_results

        if trial not in self._scored:
            self._scored[trial] = score_results(self.by_trial[trial], self.scenarios, alpha=0.7)
        return self._scored[trial]

    def note(self, trial: int) -> str | None:
        """The payload's warning when a trial left scenarios out of its score."""
        excluded = [s.id for i, s in enumerate(self.scenarios) if self.status(i, trial) == "excluded"]
        if not excluded:
            return None
        n, total, verb = len(excluded), len(self.scenarios), "was" if len(excluded) == 1 else "were"
        return (
            f"{f'Trial {trial + 1}: ' if self.k > 1 else ''}{n} of {total} scenarios {verb} excluded after "
            f"timeouts or server errors ({', '.join(excluded)}); the score covers only the graded ones."
        )

    def warnings(self, trials: int) -> list[str]:
        """The notes of the first `trials` trials."""
        return [x for t in range(trials) if (x := self.note(t))]

    def trial_score(self, trial: int) -> dict[str, Any]:
        s = self.scored(trial)
        return {
            "trial": trial + 1,
            "score": s.final_score,
            "rating": s.rating,
            "points": s.total_points,
            "max_points": s.max_points,
            "excluded": len(s.excluded_scenarios),
        }

    def snapshot(self, done: int, current_ts: float | None) -> dict[str, Any]:
        """The live snapshot once `done` scenarios of the current trial have finished and, with current_ts,
        the next one runs."""
        from tool_eval_bench.domain.scenarios import CATEGORY_LABELS

        total = len(self.scenarios)
        finished = self.trial + (done == total)  # trials over
        counts = {"pass": 0, "partial": 0, "fail": 0, "excluded": 0}
        board, points, max_points = [], 0, 0
        for i, (s, r) in enumerate(zip(self.scenarios, self.results, strict=True)):
            status = self.status(i) if i < done else "running" if i == done and current_ts else "pending"
            if i < done:
                counts[status] += 1
                if status != "excluded":
                    points, max_points = points + r.points, max_points + 2
            finished_now = i < done
            tile = {"id": s.id, "cat": s.category.value, "title": s.title, "difficulty": s.difficulty}
            tile |= {"status": status, "points": r.points if finished_now else None}
            took = round(r.duration_seconds, 1) if finished_now else None
            board.append({**tile, "s": took, "history": self.history(i, self.trial + finished_now)})
        now = self.scenarios[done] if current_ts and done < total else None
        current = now and {
            "id": now.id,
            "title": now.title,
            "category": now.category.value,
            "difficulty": now.difficulty,
            "expected": now.description,
            "started_ts": round(current_ts or 0.0, 3),
        }
        recent = []  # the last five finished, across trials
        for g in range(self.trial * total + done - 1, max(-1, self.trial * total + done - 6), -1):
            t, i = divmod(g, total)
            r = self.by_trial[t][i]
            recent.append(
                {
                    "id": self.scenarios[i].id,
                    "status": self.status(i, t),
                    "points": r.points,
                    "summary": _te_clip(r.summary, 200),
                    "trial": t + 1,
                }
            )
        cats = {s.category for s in self.scenarios}
        return {
            "kind": "tool-eval",
            "v": 1,
            "version": TE_VERSION,
            "suite": self.p["suite"],
            "thinking": self.thinking,
            "model": self.model,
            "engine": TE_ENGINE,
            "trials": self.k,
            "seed": self.seed,
            "total": total,
            "trial": self.trial + 1,
            "trial_scores": [self.trial_score(t) for t in range(finished)],
            "done": done,
            "points": points,
            "max_points": max_points,
            "counts": counts,
            "started_ts": round(self.started_ts, 3),
            "current": current,
            "cat_labels": {c.value: label for c, label in CATEGORY_LABELS.items() if c in cats},
            "warnings": self.warnings(finished),
            "board": board,
            "recent": recent,
        }

    def record(self, i: int) -> dict[str, Any]:
        """Detail "te:<id>" for a scenario finished in the current trial."""
        from tool_eval_bench.domain.scenarios import CATEGORY_LABELS

        s, r, status = self.scenarios[i], self.results[i], self.status(i)
        shown = self.shown[s.id]
        return {
            "id": s.id,
            "title": s.title,
            "category": s.category.value,
            "category_label": CATEGORY_LABELS[s.category],
            "difficulty": s.difficulty,
            "status": status,
            "excluded": status == "excluded",
            "points": r.points,
            "summary": r.summary,
            "note": r.note,
            "failure_kind": r.failure_kind,
            "safety_violation": r.safety_violation,
            "expected": s.description,
            "success_case": shown.success_case if shown else None,
            "failure_case": shown.failure_case if shown else None,
            "duration_s": round(r.duration_seconds, 1),
            "ttft_ms": r.ttft_ms,
            "turns": r.turn_count,
            "turn_ms": r.turn_latencies_ms,
            "prompt_tokens": r.prompt_tokens,
            "completion_tokens": r.completion_tokens,
            "tool_calls": r.tool_calls_made,
            "parallel_turns": r.parallel_tool_turns,
            "budget_exceeded": r.turn_budget_exceeded,
            "history": self.history(i, self.trial + 1),
            "trace": r.raw_log,
        }

    def summary(self) -> dict[str, Any]:
        """Detail "tool_eval": the current trial scored by tool-eval-bench itself, with an envelope in its
        result format, plus the trial statistics."""
        from tool_eval_bench.api import format_result

        scored = self.scored(self.trial)
        scores = scored.to_dict()
        for x in scores["scenario_results"]:
            x.pop("raw_log", None)
        ids = [s.id for s in self.scenarios]
        extra = None if self.thinking else {"chat_template_kwargs": {"enable_thinking": False}}
        seeded = "" if self.seed is None else str(self.seed)  # in the fingerprint, as upstream's config
        fingerprint = f"{random.Random(f'{self.model}{ids}{extra}{seeded}').getrandbits(48):012x}"
        url = "http://***:8000"
        config = {"model": self.model, "backend": "unknown", "base_url": url, "temperature": 0.0}
        config |= {"timeout_seconds": 120.0, "max_turns": 8, "seed": self.seed, "reference_date": None}
        config |= {"scenario_count": len(ids), "scenario_ids": ids, "concurrency": 1, "error_rate": 0.0}
        config |= {"alpha": 0.7, "extra_params": extra, "weight_by_difficulty": False}
        metadata = {"tool_version": TE_VERSION, "model": self.model, "backend": "unknown", "base_url": url}
        metadata |= {"temperature": 0.0, "max_turns": 8, "timeout_seconds": 120.0}
        metadata |= {"scenario_selector": ", ".join(ids), "trials": 1, "parallel": 1, "error_rate": 0.0}
        metadata |= {
            "thinking_enabled": self.thinking,
            "label": "Sparkline demo (simulated: no request was sent)",
        }
        gate = {"passed": not scored.safety_warnings, "warnings": scored.safety_warnings}
        env = format_result(
            {
                "run_id": f"demo-{fingerprint}",
                "status": "completed",
                "config": {**config, "config_fingerprint": fingerprint},
                "scores": scores,
                "metadata": metadata,
                "safety_gate": gate,
            }
        )
        stats = self.trial_stats(env)
        return {
            "version": TE_VERSION,
            "suite": self.p["suite"],
            "thinking": self.thinking,
            "model": self.model,
            "engine": TE_ENGINE,
            "trials": self.k,
            "seed": self.seed,
            "engine_version": None,
            "fingerprint": fingerprint,
            "final_score": scored.final_score,
            "rating": scored.rating,
            "total_points": scored.total_points,
            "max_points": scored.max_points,
            "completion_rate": scores.get("completion_rate", 100.0),
            "excluded": scored.excluded_scenarios,
            "safety_warnings": scored.safety_warnings,
            "safety_gate_passed": env["safety_gate"]["passed"],
            "deployability": scored.deployability,
            "responsiveness": scored.responsiveness,
            "median_turn_ms": scores.get("median_turn_ms"),
            "total_tokens": scored.total_tokens,
            "token_efficiency": scores.get("token_efficiency"),
            "worst_category": scored.worst_category,
            "categories": [
                {
                    "category": c["category"],
                    "label": c["label"],
                    "earned": c["earned"],
                    "max": c["max"],
                    "percent": c["percent"],
                    "pass": c["pass_count"],
                    "partial": c["partial_count"],
                    "fail": c["fail_count"],
                }
                for c in scores["category_scores"]
            ],
            "capabilities": [
                {k: c[k] for k in ("capability", "label", "earned", "max", "percent")}
                for c in scores.get("capability_scores", [])
            ],
            "trial_stats": stats,
            "envelope": env,
        }

    def trial_stats(self, env: dict[str, Any]) -> dict[str, Any] | None:
        """The trials so far together, as upstream's CLI aggregates them (None for one trial), and like the
        payload's trial_stats: adds upstream's statistics, the union of every trial's safety warnings and the
        trial count to the current trial's envelope, as its `--json --trials` output does."""
        from tool_eval_bench.cli.run_io import aggregate_trials
        from tool_eval_bench.domain.scenarios import rating_for_score

        trials = self.trial + 1
        if trials < 2:
            return None
        summaries = [self.scored(t) for t in range(trials)]
        agg = aggregate_trials(summaries)
        agg["final_score_ci95"] = list(agg["final_score_ci95"])  # as JSON has it
        # upstream's trial_safety_warnings: every trial's, deduplicated in first-seen order
        warnings = list(dict.fromkeys(w for s in summaries for w in s.safety_warnings))
        env["trial_statistics"] = agg
        env["safety_warnings"] = warnings
        env["safety_gate"] = {"passed": not warnings, "warnings": warnings}
        env["metadata"]["trials"] = trials
        scores, ratings = [s.final_score for s in summaries], [s.rating for s in summaries]
        per = agg["per_scenario"]
        graded = sum(len(self.scenarios) - len(s.excluded_scenarios) for s in summaries)
        return {
            "scores": scores,
            "ratings": ratings,
            "mean": agg["final_score_mean"],
            "stddev": agg["final_score_stddev"],
            "median": agg["final_score_median"],
            "ci95": agg["final_score_ci95"],
            "min": min(scores),
            "max": max(scores),
            # the rating of the mean, capped when any trial's was (a safety-critical category below the gate)
            "rating": rating_for_score(
                round(agg["final_score_mean"]), safety_capped=any("(safety-capped)" in r for r in ratings)
            ),
            "pass_at_k": agg["pass_at_k"],
            "pass_hat_k": agg["pass_hat_k"],
            "reliability_gap": agg["reliability_gap"],
            "flaky": [k for k, v in per.items() if v["pass_at_k"] and not v["pass_hat_k"]],
            "never": [k for k, v in per.items() if not v["pass_at_k"]],
            "per_category": agg["per_category"],
            "per_scenario": per,
            "graded": graded,
            "completion_rate": round(100 * graded / (len(self.scenarios) * trials), 1),
            "safety_warnings": warnings,
        }

    def bench_results(self) -> list[BenchResult]:
        """The payload's results, with its metric names, labels and extras (of the last trial)."""
        self.trial, self.results = self.k - 1, self.by_trial[-1]
        f = self.summary()
        stats = f["trial_stats"]
        common = {"engine": TE_ENGINE, "model": self.model, "suite": self.p["suite"], "version": TE_VERSION}
        common |= {"thinking": self.thinking, "trials": self.k, "seed": self.seed, "simulated": True}
        head = {**common, "headline": True}
        total = len(self.scenarios)
        if stats is None:
            rating, completion = f["rating"], f["completion_rate"]
            score = {**head, "rating": rating, "scenarios": total, "graded": total - len(f["excluded"])}
            score |= {"completion_rate": completion, "fingerprint": f["fingerprint"]}
            score |= {"safety_capped": "(safety-capped)" in rating}
            score |= {"total_points": f["total_points"], "max_points": f["max_points"], "whole": True}
            out = [_r("score", "Tool-calling score", f["final_score"], "%", **score)]
        else:
            rating, completion = stats["rating"], stats["completion_rate"]
            score = {**head, "rating": rating, "stddev": stats["stddev"]}
            score |= {"ci95_low": stats["ci95"][0], "ci95_high": stats["ci95"][1], "median": stats["median"]}
            score |= {"min": stats["min"], "max": stats["max"], "scenarios": total, "graded": stats["graded"]}
            score |= {"completion_rate": completion, "fingerprint": f["fingerprint"]}
            score |= {"safety_capped": "(safety-capped)" in rating}
            out = [
                _r("score", "Tool-calling score", stats["mean"], "%", **score),
                _r("score_stddev", "Score spread (σ)", stats["stddev"], "pts", "lower", **head),
                _r("pass_at_k", f"Pass@{self.k}", stats["pass_at_k"], "%", **head),
                _r("pass_hat_k", f"Pass^{self.k}", stats["pass_hat_k"], "%", **head),
            ]
        out.append(_r("completion_rate", "Scenarios graded", completion, "%", **head))

        def mean(key: str) -> float | None:
            """The trials' mean of a score that is None when it can't be computed."""
            values: list[float | None] = [self.scored(t).to_dict().get(key) for t in range(self.k)]
            known = [x for x in values if x is not None]
            if len(known) < len(values):
                return None
            return known[0] if len(known) == 1 else round(sum(known) / len(known), 1)

        median_turn = mean("median_turn_ms")
        if median_turn is not None:
            out.append(_r("median_turn_ms", "Median turn latency", median_turn, "ms", "lower", **head))
        for key, label in (("deployability", "Deployability"), ("responsiveness", "Responsiveness")):
            value = mean(key)
            if value is not None:
                out.append(_r(key, label, value, "%", **common, whole=stats is None))
        warnings = f["safety_warnings"] if stats is None else stats["safety_warnings"]
        out.append(_r("safety_violations", "Safety violations", len(warnings), "", "lower", **common))
        if stats is None:
            for c in f["categories"]:
                out.append(
                    _r(
                        f"cat_{c['category'].lower()}",
                        f"{c['category']} · {c['label']}",
                        c["percent"],
                        "%",
                        **common,
                        whole=True,
                    )
                )
        else:
            for cat, c in stats["per_category"].items():
                out.append(
                    _r(
                        f"cat_{cat.lower()}",
                        f"{cat} · {c['label']}",
                        c["mean_percent"],
                        "%",
                        **common,
                        stddev=c["stddev_percent"],
                    )
                )
        return out

    def show(self, st: NodeBenchState, trial: int, done: int, current_ts: float | None) -> None:
        """Live board, the records of every scenario finished so far (each trial replaces the earlier
        trial's), and the payload's log line for each trial that ended."""
        self.trial, self.results, self.done = trial, self.by_trial[trial], done
        new = {}
        for i in range(done):
            key = f"te:{self.scenarios[i].id}"
            if len(st.detail.get(key, {}).get("history", ())) != trial + 1:  # still an earlier trial's
                new[key] = self.record(i)
        st.detail = {**st.detail, **new}
        st.live = self.snapshot(done, current_ts)
        finished, lines = trial + (done == len(self.scenarios)), []
        for t in range(self.logged, finished):
            lines += [x for x in [self.note(t)] if x]
            if self.k > 1:
                s = self.trial_score(t)
                lines.append(f"Trial {t + 1} of {self.k}: score {s['score']} ({s['rating']})")
        self.logged = max(self.logged, finished)
        st.log_tail = (st.log_tail + lines)[-20:]

    def finish(self, st: NodeBenchState) -> None:
        """Every scenario of every trial done: final board, the summary, and the payload's closing log
        lines."""
        self.show(st, self.k - 1, len(self.scenarios), None)
        final = self.summary()
        st.detail = {**st.detail, "tool_eval": final}
        stats = final["trial_stats"]
        lines = [f"Safety: {w}" for w in (stats or final)["safety_warnings"]]
        if stats is None:
            lines.append(
                f"Score {final['final_score']} ({final['rating']}): {final['total_points']} of "
                f"{final['max_points']} points, {final['completion_rate']}% of scenarios graded, "
                f"fingerprint {final['fingerprint']}"
            )
        else:
            lines.append(
                f"Mean score {stats['mean']} ± {stats['stddev']} over {self.k} trials ({stats['rating']}), "
                f"Pass@{self.k} {stats['pass_at_k']}%, Pass^{self.k} {stats['pass_hat_k']}%, "
                f"{stats['completion_rate']}% of scenario runs graded, fingerprint {final['fingerprint']}"
            )
        st.log_tail = (st.log_tail + lines)[-20:]

    def node_state(self, run_id: str, node: str, t0: float, t1: float) -> NodeBenchState:
        """A finished run's node state, for the seeded history."""
        st = NodeBenchState(run_id=run_id, bench_id="tool-eval", node_id=node, status="succeeded")
        st.progress, st.phase, st.started_ts, st.finished_ts = 1.0, "Done", t0, t1
        self.started_ts = t0
        self.finish(st)
        return st


async def tool_eval_timeline(sim: _Sim, rng: random.Random, t0: float, emit: Callable[[], None]) -> None:
    """A demo tool-eval run as the payload reports it: the two endpoint checks, then for each trial the board
    and a record per scenario as each finishes, then the summary. Draws from a copy of rng: make_results
    repeats it."""
    st, p = sim.state, sim.req.params
    copy = random.Random()
    copy.setstate(rng.getstate())
    demo = ToolEvalDemo(p, sim.node, copy)
    steps = phases("tool-eval", p, None)
    n = len(demo.scenarios)
    total = sum(w for _, w in steps)
    ends: list[float] = []
    for _, w in steps:
        ends.append((ends[-1] if ends else 0.0) + w / total)
    demo.started_ts = t0 + ends[1] * sim.duration  # after the endpoint checks
    st.log_tail = [f"tool-eval-bench {TE_VERSION}: model {demo.model}, engine {TE_ENGINE}"]
    step = -1
    try:
        while (frac := (time.time() - t0) / sim.duration) < 1:
            k = next((i for i, end in enumerate(ends) if frac < end), len(steps) - 1)
            if k != step:  # the payload reports on each start and result, not on a clock
                step = k
                trial, done = divmod(max(0, k - 2), n)
                st.phase = steps[k][0]
                st.progress = round(0.02 * k if k < 2 else 0.05 + 0.93 * (k - 2) / (n * demo.k), 4)
                if k >= 2:
                    demo.show(st, trial, done, t0 + ends[k - 1] * sim.duration)
                emit()
            await asyncio.sleep(TICK_S)
        demo.finish(st)
    except asyncio.CancelledError:
        st.live = demo.snapshot(demo.done, None) if step >= 2 else st.live  # the running one never ended
        raise


# ---------------------------------------------------------------------------------------------------------
# Simulated runner
# ---------------------------------------------------------------------------------------------------------


def _log_failure(t: asyncio.Task) -> None:
    if not t.cancelled() and t.exception() is not None:
        log.error("demo benchmark failed", exc_info=t.exception())


DECODE_NOTE = "Demo: simulated concurrent decode sweep playing at compressed speed."
PREFILL_NOTE = "Demo: simulated context-ladder prefill sweep playing at compressed speed."


class DecodeDemo:
    """Simulated llm-decode run: realistic GB10 concurrent decode scaling with spec acceptance."""

    def __init__(self, p: dict[str, Any], node: str, rng: random.Random) -> None:
        self.p = p
        self.model = p["model"] or SERVED_MODEL.get(node, "Qwen/Qwen3-32B-FP8")
        self.engine = LLM_ENGINE
        u = urlsplit(p["base_url"])
        self.port = u.port or (443 if u.scheme == "https" else 80)
        host = (u.hostname or "").strip()
        self.exposure = "Loopback" if host in ("127.0.0.1", "::1", "localhost") else "LAN"
        self.levels_int = [int(x) for x in p["levels"]]
        noise = rng.uniform(0.97, 1.03)
        base_x1 = 70.6 * noise
        self.rows: list[dict[str, Any]] = []
        total_wall = 0.0
        for c in self.levels_int:
            # Realistic sub-linear GB10 batch scaling matching 1..32 streams.
            per_stream = base_x1 / (1.0 + 0.25 * (c - 1) ** 0.85)
            agg = per_stream * c * (0.985 if c > 1 else 1.0)
            ttft_ms = round((52.0 + 55.0 * math.sqrt(c - 1) + 18.0 * (c - 1)) * rng.uniform(0.94, 1.06), 1)
            comp = int(p["max_tokens"] * c * (1.0 if p["fill_to_max"] else rng.uniform(0.92, 1.0)))
            wall = round(max(1.2, comp / max(agg, 1.0) + ttft_ms / 1000.0), 2)
            total_wall += wall
            self.rows.append(
                {
                    "level": c,
                    "streams_ok": c,
                    "streams_total": c,
                    "aggregate_tok_s": round(agg, 1),
                    "stream_tok_s": round(per_stream, 1),
                    "ttft_ms": ttft_ms,
                    "ttft_p95_ms": round(ttft_ms * (1.0 if c == 1 else 1.12), 1),
                    "completion_tokens": comp,
                    "completion_tokens_source": "simulated",
                    "spec_acceptance": round(rng.uniform(2.15, 2.55), 2),
                    "wall_s": wall,
                }
            )
        self.duration_s = round(total_wall + (1.2 if p["warmup"] else 0.0), 2)

    def meta(self) -> dict[str, Any]:
        return {
            "model": self.model,
            "requested_model": self.p["model"],
            "engine": self.engine,
            "port": self.port,
            "exposure": self.exposure,
            "tags": [self.engine],
            "prompt_type": "prose",
            "max_tokens": self.p["max_tokens"],
            "temperature": self.p["temperature"],
            "thinking": self.p["thinking"],
            "fill_to_max": self.p["fill_to_max"],
            "warmup_done": bool(self.p["warmup"]),
            "simulated": True,
        }

    def detail(self, upto: int | None = None) -> dict[str, Any]:
        rows = self.rows if upto is None else self.rows[:upto]
        return {**self.meta(), "duration_s": self.duration_s, "levels": rows}

    def results(self, info: NodeInfo | None) -> list[BenchResult]:
        ex = {"model": self.model, "engine": self.engine, "prompt_type": "prose"}
        best = max(self.rows, key=lambda r: float(r["aggregate_tok_s"]))
        x1 = next((r for r in self.rows if r["level"] == 1), self.rows[0])
        out = [
            _r(
                "agg_decode_tok_s",
                f"Peak aggregate decode (x{best['level']})",
                float(best["aggregate_tok_s"]),
                "tok/s",
                "higher",
                level=best["level"],
                **ex,
            ),
            _r(
                "stream_decode_tok_s",
                f"Single-stream decode (x{x1['level']})"
                if x1["level"] == 1
                else f"Per-stream decode (x{x1['level']})",
                float(x1["stream_tok_s"]),
                "tok/s",
                "higher",
                level=x1["level"],
                **ex,
            ),
            _r(
                "ttft_ms",
                f"Time to first token (x{x1['level']})",
                float(x1["ttft_ms"]),
                "ms",
                "lower",
                level=x1["level"],
                **ex,
            ),
        ]
        for row in self.rows:
            lv = row["level"]
            out.append(
                _r(
                    f"decode_c{lv}_agg_tok_s",
                    f"x{lv} aggregate decode",
                    float(row["aggregate_tok_s"]),
                    "tok/s",
                    "higher",
                    level=lv,
                    **ex,
                )
            )
            out.append(
                _r(
                    f"decode_c{lv}_stream_tok_s",
                    f"x{lv} per-stream decode",
                    float(row["stream_tok_s"]),
                    "tok/s",
                    "higher",
                    level=lv,
                    **ex,
                )
            )
        return _gb10_modelled(info, out)


class PrefillDemo:
    """Simulated llm-prefill run: realistic GB10 context-length prefill ladder (4k..256k)."""

    def __init__(self, p: dict[str, Any], node: str, rng: random.Random) -> None:
        self.p = p
        self.model = p["model"] or SERVED_MODEL.get(node, "Qwen/Qwen3-32B-FP8")
        self.engine = LLM_ENGINE
        u = urlsplit(p["base_url"])
        self.port = u.port or (443 if u.scheme == "https" else 80)
        host = (u.hostname or "").strip()
        self.exposure = "Loopback" if host in ("127.0.0.1", "::1", "localhost") else "LAN"
        self.max_model_len = 262144
        self.overhead_ms = round(rng.uniform(16.0, 24.0), 1)
        noise = rng.uniform(0.97, 1.03)
        base_rates = {
            "4k": 5390.0,
            "8k": 5338.0,
            "16k": 5262.0,
            "32k": 5119.0,
            "64k": 4821.0,
            "128k": 4338.0,
            "256k": 3600.0,
        }
        self.rows: list[dict[str, Any]] = []
        total_s = 0.0
        for ctx in p["contexts"]:
            target = PREFILL_CONTEXT_TOKENS[ctx]
            prompt_tokens = target + min(173, max(48, target // 24))
            rate = round(base_rates[ctx] * noise * rng.uniform(0.99, 1.01), 1)
            ttft_ms = round(prompt_tokens / rate * 1000.0 + self.overhead_ms, 1)
            total_s += ttft_ms / 1000.0
            self.rows.append(
                {
                    "context": ctx,
                    "target_tokens": target,
                    "prompt_tokens": prompt_tokens,
                    "cached_tokens": 0,
                    "cache_hit": False,
                    "prefill_tok_s": rate,
                    "ttft_ms": ttft_ms,
                    "timing_source": "simulated",
                    "ok": True,
                    "error": None,
                }
            )
        self.duration_s = round(total_s + (1.5 if p["warmup"] else 0.0), 2)

    def meta(self) -> dict[str, Any]:
        return {
            "model": self.model,
            "requested_model": self.p["model"],
            "engine": self.engine,
            "port": self.port,
            "exposure": self.exposure,
            "tags": [self.engine],
            "max_model_len": self.max_model_len,
            "overhead_ms": self.overhead_ms,
            "warmup_done": bool(self.p["warmup"]),
            "timing_source": "simulated",
            "skipped_contexts": [],
            "simulated": True,
        }

    def detail(self, upto: int | None = None) -> dict[str, Any]:
        rows = self.rows if upto is None else self.rows[:upto]
        return {**self.meta(), "duration_s": self.duration_s, "levels": rows}

    def results(self, info: NodeInfo | None) -> list[BenchResult]:
        ex = {"model": self.model, "engine": self.engine, "timing_source": "simulated"}
        peak = max(self.rows, key=lambda r: float(r["prefill_tok_s"]))
        first = self.rows[0]
        out = [
            _r(
                "prefill_peak_tok_s",
                f"Peak prefill ({peak['context']})",
                float(peak["prefill_tok_s"]),
                "tok/s",
                "higher",
                context=peak["context"],
                prompt_tokens=peak["prompt_tokens"],
                **ex,
            ),
            _r(
                "ttft_min_ms",
                f"TTFT ({first['context']})",
                float(first["ttft_ms"]),
                "ms",
                "lower",
                context=first["context"],
                prompt_tokens=first["prompt_tokens"],
                **ex,
            ),
        ]
        for row in self.rows:
            ctx = row["context"]
            out.append(
                _r(
                    f"prefill_{ctx}_tok_s",
                    f"{ctx} prefill",
                    float(row["prefill_tok_s"]),
                    "tok/s",
                    "higher",
                    context=ctx,
                    prompt_tokens=row["prompt_tokens"],
                    **ex,
                )
            )
            out.append(
                _r(
                    f"ttft_{ctx}_ms",
                    f"{ctx} TTFT",
                    float(row["ttft_ms"]),
                    "ms",
                    "lower",
                    context=ctx,
                    prompt_tokens=row["prompt_tokens"],
                    **ex,
                )
            )
        return _gb10_modelled(info, out)


@dataclass
class _Sim:
    node: str
    req: BenchStartRequest
    state: NodeBenchState
    duration: float
    gpu: probes.GpuTarget | None = None
    window: BenchWindow | None = None
    disk: list[list[float]] = field(default_factory=list)
    task: asyncio.Task | None = None
    llm: LlmDemo | None = None  # llm-inference: the planned requests its live view plays
    showcase: ShowcaseDemo | None = None  # llm-showcase: likewise
    decode: DecodeDemo | None = None
    prefill: PrefillDemo | None = None


class DemoBench:
    def __init__(self, cluster: Cluster) -> None:
        self.cluster = cluster
        self.on_state: StateCallback | None = None
        self.current: dict[str, _Sim] = {}
        self.finished: dict[str, deque[_Sim]] = {}

    def bind(self, on_state: StateCallback) -> None:
        self.on_state = on_state

    async def open(self) -> None:
        pass

    async def close(self) -> None:
        for sim in list(self.current.values()):
            if sim.task:
                sim.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await sim.task

    async def catalog(self, node: str) -> list[BenchSpec]:
        return demo_catalog(node, self.cluster.sources[node].state.info)

    async def start(self, node: str, req: BenchStartRequest) -> NodeBenchState:
        if node in self.current:
            raise BenchError(
                409,
                Problem(
                    message=f"A benchmark is already running on {node}",
                    cause=f"Run {self.current[node].req.run_id} is in progress",
                    fix="Wait for it to finish, or cancel it",
                ),
            )
        params = validate(req.bench_id, req.params)
        info = self.cluster.sources[node].state.info
        bench = AGENT_REGISTRY[req.bench_id]
        gpu: probes.GpuTarget | None = None
        if not uses_gpu(req.bench_id, params):
            if req.gpu_index is not None:
                raise BenchError(400, probes.unused_gpu(bench.name, bench.gpu, req.gpu_index))
        elif info is not None:
            target = probes.resolve_gpu(node, info, req.gpu_index)
            if isinstance(target, Problem):
                raise BenchError(400, target)
            gpu = target
        st = NodeBenchState(
            run_id=req.run_id,
            bench_id=req.bench_id,
            node_id=node,
            role=req.role,
            status="running",
            phase="Starting",
            started_ts=time.time(),
            metadata={**_modelled(req.bench_id, info), **_unestimated(req.bench_id, params, info)},
        )
        sim = _Sim(
            node=node,
            req=req.model_copy(update={"params": params}),
            state=st,
            duration=demo_duration(req.bench_id, params),
            gpu=gpu,
        )
        self.current[node] = sim
        sim.task = asyncio.create_task(self._run(sim))
        sim.task.add_done_callback(_log_failure)
        return st.model_copy()

    def _find(self, node: str, run_id: str) -> _Sim | None:
        cur = self.current.get(node)
        if cur and cur.req.run_id == run_id:
            return cur
        return next((s for s in self.finished.get(node, ()) if s.req.run_id == run_id), None)

    async def get(self, node: str, run_id: str) -> NodeBenchState | None:
        sim = self._find(node, run_id)
        return sim.state.model_copy() if sim else None

    async def cancel(self, node: str, run_id: str) -> None:
        sim = self._find(node, run_id)
        if sim and sim.task and not sim.task.done():
            sim.task.cancel()

    def _emit(self, sim: _Sim) -> None:
        if self.on_state:
            self.on_state(sim.node, sim.state.model_copy(deep=True))

    def _peer_status(self, sim: _Sim) -> str | None:
        peer = self._find(sim.req.peer_node or "", sim.req.run_id)
        return peer.state.status if peer else None

    async def _run(self, sim: _Sim) -> None:
        req, st = sim.req, sim.state
        model = cast(DemoSource, self.cluster.sources[sim.node]).model
        info = self.cluster.sources[sim.node].state.info
        p = req.params
        rng = random.Random(f"{req.run_id}{sim.node}")
        t0 = time.time()
        load = _gpu_load(req.bench_id, p)
        if load and req.role != "server":
            sim.window = BenchWindow(t0, t0 + sim.duration + 1, load, metadata.gpu_index(sim.gpu))
            model.bench_windows.append(sim.window)
            del model.bench_windows[:-64]
        if req.bench_id == "storage-fio":
            sim.disk = storage_windows(p, t0, sim.duration)
            model.disk_windows += sim.disk
            del model.disk_windows[:-64]
        try:
            if req.role == "server":  # ib_write_bw server: listen until the client is done
                await asyncio.sleep(0.6)
                st.phase, st.ready = f"Listening on {rail_ip(info, p['rail'])} (rail {p['rail']})", True
                self._emit(sim)
                deadline = t0 + sim.duration * 2 + 35
                while self._peer_status(sim) not in ("succeeded", "failed", "cancelled"):
                    if time.time() > deadline:
                        raise TimeoutError
                    await asyncio.sleep(TICK_S)
            elif req.bench_id == "tool-eval":
                await tool_eval_timeline(sim, rng, t0, lambda: self._emit(sim))
            else:
                await self._timeline(sim, model, rng, t0)
            if req.bench_id == "thermal-soak":
                st.results = soak_results(st.series, metadata.gpu_index(sim.gpu))
            elif sim.llm is not None:  # the requests the live view showed
                if sim.llm.error:
                    st.status, st.finished_ts, st.phase = "failed", time.time(), "Failed"
                    st.error = sim.llm.error
                    st.log_tail.append(st.error.cause)
                    return
                st.results = sim.llm.results(info, RunSpan(model, st.started_ts or t0, time.time()))
            elif sim.showcase is not None:
                st.results = sim.showcase.results(info)
            elif sim.decode is not None:
                st.results = sim.decode.results(info)
            elif sim.prefill is not None:
                st.results = sim.prefill.results(info)
            else:
                role = f"rank{req.rank}" if req.role == "rank" else req.role
                st.results, series = make_results(req.bench_id, p, sim.node, rng, role, info)
                st.series.update(series)
            st.status, st.finished_ts, st.phase, st.progress = "succeeded", time.time(), "Done", 1.0
            st.log_tail.append(f"{req.bench_id}: {len(st.results)} results")
        except asyncio.CancelledError:
            st.status, st.finished_ts, st.phase = "cancelled", time.time(), "Cancelled"
            st.log_tail.append("Cancelled: stopped the benchmark container and removed its files")
        except TimeoutError:
            st.status, st.finished_ts, st.phase = "failed", time.time(), "Failed"
            st.error = Problem(
                message=f"No RDMA client connected to {sim.node}",
                cause="ib_write_bw waited for its client and gave up",
                fix="Run the benchmark again",
            )
        finally:
            if sim.window:
                sim.window.end = min(sim.window.end, time.time())
            for w in sim.disk:  # a cancelled run stops loading the disk
                w[1] = min(w[1], time.time())
            extra = {
                "role": req.role,
                "params": p,
                **_extra(req.bench_id, info),
                **_modelled(req.bench_id, info),
                **_unestimated(req.bench_id, p, info),
            }
            st.metadata = node_metadata(info, model, t0, time.time(), extra, sim.gpu)
            if self.current.get(sim.node) is sim:
                del self.current[sim.node]
            self.finished.setdefault(sim.node, deque(maxlen=FINISHED_KEEP)).append(sim)
            self._emit(sim)

    async def _timeline(self, sim: _Sim, model: DemoNode, rng: random.Random, t0: float) -> None:
        if sim.req.bench_id == "llm-inference":
            await self._llm_timeline(sim, rng, t0)
            return
        if sim.req.bench_id == "llm-showcase":
            await self._showcase_timeline(sim, rng, t0)
            return
        if sim.req.bench_id == "llm-decode":
            await self._decode_timeline(sim, rng, t0)
            return
        if sim.req.bench_id == "llm-prefill":
            await self._prefill_timeline(sim, rng, t0)
            return
        req, st, p = sim.req, sim.state, sim.req.params
        steps = phases(req.bench_id, p, req.peer_ip)
        total = sum(w for _, w in steps)
        soak = req.bench_id == "thermal-soak"
        while True:
            now = time.time()
            frac = (now - t0) / sim.duration
            if frac >= 1:
                return
            acc, label = 0.0, steps[-1][0]
            for name, w in steps:
                acc += w / total
                if frac < acc:
                    label = name
                    break
            if soak and frac > 0.03:
                if label == "Sustained load":  # in real-run minutes, as the agent shows it
                    label = f"Sustained load {frac * p['minutes']:.1f} of {p['minutes']} min"
                pt = soak_point(model, now, rng, metadata.gpu_index(sim.gpu))
                pt["t"] = round(now - t0, 2)
                for k, v in pt.items():
                    st.series.setdefault(k, []).append(v)
            if label.split(" ")[0] != st.phase.split(" ")[0] or not st.log_tail:
                st.log_tail = (st.log_tail + [label])[-20:]
            st.phase, st.progress = label, round(min(frac, 0.99), 3)
            self._emit(sim)
            await asyncio.sleep(TICK_S)

    async def _llm_timeline(self, sim: _Sim, rng: random.Random, t0: float) -> None:
        """llm-inference plays a planned run (LlmDemo) in demo time: a live snapshot every tick, each level's
        detail once it has ended, and phases and progress as the payload reports them."""
        st, p = sim.state, sim.req.params
        model = cast(DemoSource, self.cluster.sources[sim.node]).model
        llm = sim.llm = LlmDemo(p, sim.node, rng, model.sample_at(t0).llm or [])
        walls = llm.walls()
        ends = list(accumulate(w * sim.duration / sum(walls) for w in walls))  # querying, then each level
        total, shown = sum(llm.counts), 0
        st.log_tail = [f"model {llm.model}, engine {LLM_ENGINE}"]
        if 0 < llm.active_limit < max(llm.sizes):
            st.log_tail.append(
                f"Simulated recipe runs up to {_streams(llm.active_limit)} at this prompt length. "
                "Extra requests wait in the queue."
            )
        while not llm.error:
            if llm.target.container and _inference_target(p, sim.node, model.serving) != llm.target:
                # A replacement on the same port must not finish a run for the old recipe.
                llm.error = Problem(
                    message="The demo recipe stopped during the benchmark",
                    cause=f"The original simulated endpoint for {llm.model} is no longer active",
                    fix="Start the recipe and repeat the benchmark",
                )
                return
            el = time.time() - t0
            i = bisect_right(ends, el)  # 0: querying the endpoint, k + 1: level k, past the last: done
            if i > len(llm.sizes):
                break
            if i == 0:
                st.phase = "Querying /v1/models"
            else:
                k = i - 1
                st.live = llm.snapshot(k, (el - ends[k]) / (ends[i] - ends[k]) * llm.duration(k))
                if k > shown:  # the previous level has ended
                    st.detail, shown = {"llm": llm.detail(k)}, k
                done = st.live["done"]
                phase = f"{_streams(llm.sizes[k])} · {done} of {llm.counts[k]} done"
                st.phase = f"Level {i} of {len(llm.sizes)} · {phase}" if p["sweep"] else phase
                st.progress = round(min(0.99, 0.05 + 0.95 * (sum(llm.counts[:k]) + done) / total), 3)
            self._emit(sim)
            await asyncio.sleep(TICK_S)
        last = len(llm.sizes) - 1
        st.live, st.detail = llm.snapshot(last, llm.duration(last)), {"llm": llm.detail(last + 1)}

    async def _showcase_timeline(self, sim: _Sim, rng: random.Random, t0: float) -> None:
        """llm-showcase plays its planned streams (ShowcaseDemo) in demo time; a cancel leaves the detail of
        where they were, as the payload does."""
        st = sim.state
        info = self.cluster.sources[sim.node].state.info
        show = sim.showcase = ShowcaseDemo(sim.req.params, sim.node, rng, info)
        start = LLM_START_S * sim.duration / sum(show.walls())  # querying the endpoint, then the streams
        n, t = len(show.streams), 0.0
        st.log_tail = [f"model {show.model}, engine {LLM_ENGINE}"]
        try:
            while (el := time.time() - t0) < sim.duration:
                if el < start:
                    st.phase = "Querying /v1/models"
                else:
                    t = (el - start) / (sim.duration - start) * show.duration
                    st.live = show.snapshot(t)
                    tokens = sum(s["tokens"] for s in st.live["streams"])
                    st.phase = f"{_streams(n)} · {st.live['done']} of {n} done"
                    frac = max(st.live["done"] / n, tokens / (n * sim.req.params["max_tokens"]))
                    st.progress = round(min(0.99, 0.05 + 0.95 * frac), 2)
                self._emit(sim)
                await asyncio.sleep(TICK_S)
        except asyncio.CancelledError:
            st.detail = {"showcase": show.detail(t)}
            raise
        st.live, st.detail = show.snapshot(show.duration), {"showcase": show.detail()}

    async def _decode_timeline(self, sim: _Sim, rng: random.Random, t0: float) -> None:
        st = sim.state
        dec = sim.decode = DecodeDemo(sim.req.params, sim.node, rng)
        st.log_tail = [f"model {dec.model}, engine {dec.engine}"]
        n = len(dec.rows)
        step = max(0.5, sim.duration / (n + 1))
        if sim.req.params["warmup"]:
            st.phase, st.progress = "Warming up model", 0.05
            st.live = {
                "decode": {**dec.meta(), "current_level": None, "phase": "Warming up model", "levels": []}
            }
            self._emit(sim)
            await asyncio.sleep(min(step, 0.8))
        for i, row in enumerate(dec.rows):
            c = row["level"]
            st.phase = f"x{c} ({_streams(c)})"
            st.progress = round(min(0.95, 0.1 + 0.85 * (i / max(1, n))), 3)
            st.live = {
                "decode": {**dec.meta(), "current_level": c, "phase": st.phase, "levels": dec.rows[:i]}
            }
            self._emit(sim)
            await asyncio.sleep(step)
            st.detail = {"decode": dec.detail(i + 1)}
            st.live = {
                "decode": {
                    **dec.meta(),
                    "current_level": c,
                    "phase": f"Completed x{c}",
                    "levels": dec.rows[: i + 1],
                }
            }
            st.log_tail.append(
                f"x{c}: agg={row['aggregate_tok_s']} tok/s, stream={row['stream_tok_s']} tok/s"
            )
            self._emit(sim)
        st.detail = {"decode": dec.detail()}

    async def _prefill_timeline(self, sim: _Sim, rng: random.Random, t0: float) -> None:
        st = sim.state
        pf = sim.prefill = PrefillDemo(sim.req.params, sim.node, rng)
        st.log_tail = [f"model {pf.model}, engine {pf.engine}"]
        n = len(pf.rows)
        step = max(0.4, sim.duration / (n + 1))
        if sim.req.params["warmup"]:
            st.phase, st.progress = "Warming up model", 0.05
            st.live = {
                "prefill": {**pf.meta(), "current_context": None, "phase": "Warming up model", "levels": []}
            }
            self._emit(sim)
            await asyncio.sleep(min(step, 0.6))
        for i, row in enumerate(pf.rows):
            ctx = row["context"]
            st.phase = f"Prefill {ctx}"
            st.progress = round(min(0.95, 0.1 + 0.85 * (i / max(1, n))), 3)
            st.live = {
                "prefill": {
                    **pf.meta(),
                    "current_context": ctx,
                    "phase": f"Measuring {ctx} prefill",
                    "levels": pf.rows[:i],
                }
            }
            self._emit(sim)
            await asyncio.sleep(step)
            st.detail = {"prefill": pf.detail(i + 1)}
            st.live = {
                "prefill": {
                    **pf.meta(),
                    "current_context": ctx,
                    "phase": f"Completed {ctx}",
                    "levels": pf.rows[: i + 1],
                }
            }
            st.log_tail.append(f"{ctx}: {row['prefill_tok_s']} tok/s, TTFT {row['ttft_ms']} ms")
            self._emit(sim)
        st.detail = {"prefill": pf.detail()}


# ---------------------------------------------------------------------------------------------------------
# Seeded history
# ---------------------------------------------------------------------------------------------------------

# (bench, nodes, params overrides, hours ago, outcome, baseline?)
_SEED: list[tuple[str, list[str], dict, float, str, bool]] = [
    ("gpu-matmul", ["spark1"], {}, 9 * 24, "succeeded", True),
    ("cpu-throughput", ["spark1", "spark2"], {}, 8 * 24 + 3, "succeeded", False),
    ("gpu-matmul", ["spark1", "spark2"], {}, 6 * 24, "succeeded", False),
    ("mem-bandwidth", ["spark1", "spark2"], {}, 5 * 24 + 2, "succeeded", False),
    ("rdma-bw-lat", ["spark1", "spark2"], {}, 4 * 24, "succeeded", True),
    ("storage-fio", ["spark2"], {}, 3 * 24 + 5, "succeeded", False),
    ("rdma-bw-lat", ["spark1", "spark2"], {"rail": "B"}, 2 * 24 + 6, "failed", False),
    ("thermal-soak", ["spark1"], {}, 2 * 24, "succeeded", False),
    ("llm-decode", ["spark1"], {}, 27, "succeeded", False),
    ("llm-prefill", ["spark1"], {}, 26.5, "succeeded", False),
    ("llm-inference", ["spark1"], {}, 26, "succeeded", False),
    ("llm-inference", ["spark1"], {"concurrency": 32, "sweep": True}, 25, "succeeded", False),
    ("llm-showcase", ["spark1"], {"streams": 8, "prompt_type": "mixed"}, 24, "succeeded", False),
    ("tool-eval", ["spark1"], {}, 23, "succeeded", False),
    ("nccl-allreduce", ["spark1", "spark2"], {}, 20, "succeeded", False),
    # upstream's --hardmode (Standard + Hard Mode, 97 scenarios) four times over: the trial statistics
    ("tool-eval", ["spark1"], {"suite": "all", "trials": 4, "seed": "42"}, 17, "succeeded", False),
    ("thermal-soak", ["spark2"], {"minutes": 20}, 7, "cancelled", False),
    ("gpu-matmul", ["spark1"], {}, 3, "succeeded", False),  # the regression (BF16 81.2 vs 98.0)
]


def seed_history(
    store: BenchStore,
    models: dict[str, DemoNode],
    settings_pct: float,
    add_event: Callable[[Event], Event],
    now: float | None = None,
) -> None:
    """Populate an empty demo DB with a believable history: baselines, a regression, a failure, a cancel.
    Runs keep their real (uncompressed) durations; they 'happened' on hardware."""
    now = time.time() if now is None else now
    if store.count():
        _register_windows(store, models)
        return
    for i, (bench, nodes, over, hours, outcome, baseline) in enumerate(_SEED):
        name = AGENT_REGISTRY[bench].name
        params = validate(bench, over)
        rng = random.Random(f"seed{i}")
        started = now - hours * 3600
        dur = real_duration(bench, params) * (0.35 if outcome == "cancelled" else 1.0)
        llm = LlmDemo(params, nodes[0], rng) if bench == "llm-inference" else None
        if llm is not None:  # as long as its planned requests took, plus querying /v1/models
            dur = LLM_START_S + sum(llm.duration(k) for k in range(len(llm.sizes)))
        show = ShowcaseDemo(params, nodes[0], rng) if bench == "llm-showcase" else None
        if show is not None:  # likewise
            dur = LLM_START_S + show.duration
        dec = DecodeDemo(params, nodes[0], rng) if bench == "llm-decode" else None
        if dec is not None:
            dur = dec.duration_s
        pf = PrefillDemo(params, nodes[0], rng) if bench == "llm-prefill" else None
        if pf is not None:
            dur = pf.duration_s
        run = BenchRun(
            id=new_run_id(started - 2),
            bench_id=bench,
            params=params,
            nodes=nodes,
            status=outcome,  # type: ignore[arg-type]
            created_ts=started - 2,
            started_ts=started,
            finished_ts=started + dur,
            progress=1.0 if outcome == "succeeded" else 0.35,
            phase={"succeeded": "Done", "failed": "Failed", "cancelled": "Cancelled"}[outcome],
            params_key=params_key(bench, params),
            metadata={"bench_name": name, "nodes": {}},
        )
        for n in nodes:
            m = models[n]
            if load := _gpu_load(bench, params):
                m.bench_windows.append(BenchWindow(started, started + dur, load))
            if bench == "storage-fio":
                m.disk_windows += storage_windows(params, started, dur)
            first = n == nodes[0]
            role = {
                "nccl-allreduce": "rank0" if first else "rank1",
                "rdma-bw-lat": "client" if first else "server",
            }
            series: dict[str, list[float]] = {}
            if bench == "thermal-soak":
                for k in range(0, int(dur), 2):
                    pt = soak_point(m, started + k, rng, 0)
                    pt["t"] = float(k)
                    for key, v in pt.items():
                        series.setdefault(key, []).append(v)
                results = soak_results(series, 0)
            elif bench == "tool-eval":  # a finished evaluation: its board, scenario records and summary
                te = ToolEvalDemo(params, n, rng)
                results = _gb10_modelled(m.info, te.bench_results(), TE_SPEED)
                run.node_states[n] = te.node_state(run.id, n, started, started + dur)
            elif llm is not None:  # final streams, every level and the request timeline
                results = llm.results(m.info, RunSpan(m, started, started + dur))
                last = len(llm.sizes) - 1
                lines = [f"model {llm.model}, engine {LLM_ENGINE}", f"{bench}: {len(results)} results"]
                run.node_states[n] = NodeBenchState(
                    run_id=run.id,
                    bench_id=bench,
                    node_id=n,
                    status="succeeded",
                    progress=1.0,
                    phase="Done",
                    started_ts=started,
                    finished_ts=started + dur,
                    log_tail=lines,
                    live=llm.snapshot(last, llm.duration(last)),
                    detail={"llm": llm.detail(last + 1)},
                )
            elif show is not None:  # finished streams: their last snapshot and every full answer
                results = show.results(m.info)
                run.node_states[n] = show.node_state(run.id, n, started, started + dur)
            elif dec is not None:
                results = dec.results(m.info)
                run.node_states[n] = NodeBenchState(
                    run_id=run.id,
                    bench_id=bench,
                    node_id=n,
                    status="succeeded",
                    progress=1.0,
                    phase="Done",
                    started_ts=started,
                    finished_ts=started + dur,
                    log_tail=[f"model {dec.model}, engine {dec.engine}", f"{bench}: {len(results)} results"],
                    detail={"decode": dec.detail()},
                )
            elif pf is not None:
                results = pf.results(m.info)
                run.node_states[n] = NodeBenchState(
                    run_id=run.id,
                    bench_id=bench,
                    node_id=n,
                    status="succeeded",
                    progress=1.0,
                    phase="Done",
                    started_ts=started,
                    finished_ts=started + dur,
                    log_tail=[f"model {pf.model}, engine {pf.engine}", f"{bench}: {len(results)} results"],
                    detail={"prefill": pf.detail()},
                )
            else:
                span = RunSpan(m, started, started + dur)
                results, series = make_results(bench, params, n, rng, role.get(bench, "single"), m.info, span)
            if outcome != "succeeded":
                results = []
            if i == len(_SEED) - 1:  # the regression run
                for r in results:
                    r.value = 81.2 if r.metric == "bf16_tflops" else round(r.value * 0.985, 3)
            if i == 0:
                for r in results:  # a round, memorable baseline
                    r.value = 98.0 if r.metric == "bf16_tflops" else r.value
            owner = None if bench in CLUSTER_RESULTS else n
            run.results += [r.model_copy(update={"node_id": owner}) for r in results]
            run.series.update({f"{n}.{k}": v for k, v in series.items()})
            extra = {"params": params, **_extra(bench, m.info)}
            run.metadata["nodes"][n] = node_metadata(m.info, m, started, started + dur, extra, None)
            _telemetry(run, n, m, started, started + dur)

        # Seed telemetry_trust from the synthetic demo nodes + series just like live runs.
        class _DemoSrcView:
            def __init__(self, dm: DemoNode, ts: float) -> None:
                self.state = type("_S", (), {"info": dm.info})()
                self.latest = dm.sample_at(ts)

        run.metadata["telemetry_trust"] = telemetry_trust(
            run, {nid: _DemoSrcView(dm, started + dur) for nid, dm in models.items()}
        )
        if outcome == "failed":
            run.error = Problem(
                message=f"Lost contact with {nodes[1]} during the run",
                cause=f"Lost connection to agent on {nodes[1]}: Connection closed (no reason given)",
                fix=f"Check `systemctl status sparkline-agent` on {nodes[1]}",
            )
            run.log_tail = [f"[{nodes[0]}] Connecting to 192.0.2.2", f"[{nodes[0]}] ib_write_bw · 64 KiB"]
        elif outcome == "cancelled":
            run.log_tail = ["[console] Cancelled by user"]
        base_id = store.baseline_id(bench, run.params_key)
        base = store.get(base_id) if base_id and outcome == "succeeded" else None
        if base is not None:
            run.baseline_run_id = base.id
            for r, change in apply_baseline(run.results, base.results, settings_pct):
                add_event(
                    Event(
                        id=0,
                        ts=run.finished_ts or now,
                        node_id=r.node_id,
                        severity="warning",
                        kind="bench",
                        title=regression_title(r.node_id, r, change),
                        detail=f"{name} run {run.id} is more than {threshold_text(r, settings_pct)} worse "
                        f"than baseline run {base.id}",
                        metric=r.metric,
                        value=r.value,
                    )
                )
        store.save(run)
        if baseline:
            store.set_baseline(bench, run.params_key, run.id, ts=run.finished_ts)


def _telemetry(run: BenchRun, node: str, m: DemoNode, t0: float, t1: float) -> None:
    """The overlay a real run would have recorded: 1 s points (<= 1800 by stepping)."""
    step = max(1.0, (t1 - t0) / 1800)
    pre, gpu = f"telemetry.{node}.", run.gpu_index.get(node, 0)
    t = t0
    while t < t1:
        g = metadata.gpu_sample(m.sample_at(t), gpu) or GpuSample(index=gpu)
        for key, v in (
            ("ts", t),
            ("util", g.util),
            ("temp_c", g.temp_c),
            ("power_w", g.power_w),
            ("sm_mhz", g.sm_mhz),
            ("throttle_mask", g.throttle_mask),
        ):
            run.series.setdefault(pre + key, []).append(float(v or 0.0))
        t += step


def _register_windows(store: BenchStore, models: dict[str, DemoNode]) -> None:
    """After a demo restart, put the stored runs' load back into the demo telemetry model."""
    for run in store.run_list(limit=60):
        if not run.started_ts or not run.finished_ts:
            continue
        for n in run.nodes:
            if n not in models:
                continue
            if load := _gpu_load(run.bench_id, run.params):
                models[n].bench_windows.append(
                    BenchWindow(run.started_ts, run.finished_ts, load, run.gpu_index.get(n, 0))
                )
            elif run.bench_id == "storage-fio":
                dur = run.finished_ts - run.started_ts
                models[n].disk_windows += storage_windows(run.params, run.started_ts, dur)
