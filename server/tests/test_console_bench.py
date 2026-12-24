"""Benchmark orchestration units: params validation, regression math, params_key gating, CSV, rails, ids,
telemetry bounding, store."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from sparkline.agent.bench.specs import REGISTRY as AGENT_REGISTRY
from sparkline.common.schema import (
    BenchCreate,
    BenchParam,
    BenchResult,
    BenchRun,
    BenchSpec,
    BenchStartRequest,
    ConsoleSettings,
    NetIfInfo,
    NodeBenchState,
    NodeInfo,
    Sample,
)
from sparkline.console import bench as bench_mod
from sparkline.console.app import create_app
from sparkline.console.bench import (
    BenchError,
    BenchManager,
    _Active,
    apply_baseline,
    canonical,
    merge_description,
    new_run_id,
    params_key,
    rail_ip,
    regression_title,
    runs_csv,
    threshold_text,
    validate_params,
)
from sparkline.console.bench_store import BenchStore
from sparkline.console.cluster import Cluster
from sparkline.console.config import ConsoleConfig
from sparkline.console.hub import Hub
from sparkline.console.nodes import NodeSource
from sparkline.console.store import Store

FIX = Path(__file__).parent / "fixtures" / "console"
INFO = NodeInfo.model_validate_json((FIX / "node_info.json").read_text())

SPEC = BenchSpec(
    id="gpu-matmul",
    name="GPU matmul",
    category="compute",
    description="",
    est_duration_s=90,
    impact={"thermal": "high", "power": "high", "disruptive": True, "note": ""},
    params=[
        BenchParam(name="size", label="Size", type="enum", default="8192", choices=["4096", "8192"]),
        BenchParam(name="iterations", label="Iterations", type="int", default=50, min=10, max=500),
        BenchParam(name="scale", label="Scale", type="float", default=1.0, min=0.5, max=2),
        BenchParam(
            name="dtypes", label="Precisions", type="multi", default=["bf16"], choices=["bf16", "fp8"]
        ),
        BenchParam(name="warm", label="Warm up", type="bool", default=True),
        BenchParam(name="model", label="Model", type="string", default="m"),
    ],
)


def test_validate_params_fills_defaults_and_rejects_bad_input():
    full = validate_params(SPEC, {})
    assert full == {
        "size": "8192",
        "iterations": 50,
        "scale": 1.0,
        "dtypes": ["bf16"],
        "warm": True,
        "model": "m",
    }
    # canonical: explicit defaults and {} give the same key; multi is ordered by the spec's choices
    assert canonical(validate_params(SPEC, {"iterations": 50})) == canonical(full)
    assert validate_params(SPEC, {"dtypes": ["fp8", "bf16", "fp8"]})["dtypes"] == ["bf16", "fp8"]
    assert validate_params(SPEC, {"iterations": 60.0})["iterations"] == 60
    for bad, msg in [
        ({"nope": 1}, "Unknown parameter"),
        ({"size": "1"}, "must be one of"),
        ({"iterations": 5}, "at least 10"),
        ({"iterations": 501}, "at most 500"),
        ({"iterations": True}, "whole number"),
        ({"iterations": "50"}, "whole number"),
        ({"scale": "x"}, "must be a number"),
        ({"dtypes": []}, "non-empty selection"),
        ({"dtypes": ["fp4"]}, "non-empty selection"),
        ({"warm": 1}, "true or false"),
        ({"model": "x" * 501}, "at most 500"),
    ]:
        with pytest.raises(ValueError, match=msg):
            validate_params(SPEC, bad)


def _res(metric: str, value: float, better: str = "higher", node: str = "spark1") -> BenchResult:
    return BenchResult(
        metric=metric, label=metric.upper(), value=value, unit="u", better=better, node_id=node
    )


def test_regression_math_both_directions():
    base = [
        _res("tflops", 100.0),
        _res("lat", 10.0, "lower"),
        _res("bw", 50.0),
        _res("tflops", 90.0, node="n2"),
    ]
    cur = [
        _res("tflops", 94.0),  # 6 % lower, higher is better -> regression
        _res("lat", 10.6, "lower"),  # 6 % higher, lower is better -> regression
        _res("bw", 48.0),  # 4 % lower: within 5 %
        _res("tflops", 80.0, node="n3"),  # no baseline for n3
    ]
    regs = apply_baseline(cur, base, 5.0)
    assert [(r.metric, round(c, 1)) for r, c in regs] == [("tflops", -6.0), ("lat", 6.0)]
    assert [r.baseline for r in cur] == [100.0, 10.0, 50.0, None]
    assert [r.regression for r in cur] == [True, True, False, False]
    # improvements are never regressions
    better = [_res("tflops", 130.0), _res("lat", 5.0, "lower")]
    assert apply_baseline(better, base, 5.0) == [] and not any(r.regression for r in better)


def test_percentage_results_compare_in_points():
    def pct_res(metric: str, v: float) -> BenchResult:
        return BenchResult(metric=metric, label=metric, value=v, unit="%", better="lower", node_id="n1")

    cur = [pct_res("throttled_pct", 100.0), pct_res("cv", 0.9), pct_res("loss", 0.4), pct_res("t2", 1.0)]
    base = [pct_res("throttled_pct", 0.0), pct_res("cv", 0.8), pct_res("loss", -0.5), pct_res("t2", 0.5)]
    regs = apply_baseline(cur, base, 5.0)
    assert [(r.metric, c) for r, c in regs] == [("throttled_pct", 100.0)]  # a 0 % baseline still compares
    assert [r.regression for r in cur] == [True, False, False, False]  # +0.1/+0.9/+0.5 points: noise
    assert regression_title("n1", cur[0], 100.0) == (
        "Benchmark regression on n1: throttled_pct 100% vs baseline 0.00% (+100.0 points)"
    )
    assert threshold_text(cur[0], 5.0) == "5 percentage points"
    assert threshold_text(_res("x", 1.0), 5.0) == "5%"


def test_storage_method_is_part_of_the_baseline_key():
    fio = _res("rand_read_iops", 760_000.0)
    fio.extras = {"method": "fio"}
    builtin = _res("rand_read_iops", 16_000.0)
    builtin.extras = {"method": "builtin"}
    assert apply_baseline([builtin], [fio], 5.0) == [] and builtin.baseline is None
    again = _res("rand_read_iops", 15_000.0)
    again.extras = {"method": "builtin"}
    assert [r.metric for r, _ in apply_baseline([again], [builtin], 5.0)] == ["rand_read_iops"]


def test_merged_description_names_the_nodes_a_note_applies_to():
    base = AGENT_REGISTRY["storage-fio"].description
    note = "fio is not installed, so the built-in O_DIRECT runner is used."
    got = merge_description(
        "storage-fio", {"spark1": f"{base} {note}", "spark2": f"{base} {note}", "spark3": base}
    )
    assert got == f"{base} spark1, spark2: {note}" and "this node" not in got
    assert merge_description("storage-fio", {"spark1": "Older agent text"}) is None
    assert merge_description("nope", {"spark1": base}) is None


def test_unsupported_results_are_never_compared():
    fp4 = _res("fp4_tflops", 0.0)
    fp4.extras = {"unsupported": True, "reason": "no FP4 on this PyTorch"}
    assert apply_baseline([fp4], [_res("fp4_tflops", 400.0)], 5.0) == []
    assert fp4.baseline is None and not fp4.regression
    real = _res("fp4_tflops", 380.0)
    assert apply_baseline([real], [fp4], 5.0) == [] and real.baseline is None


def test_regression_title_matches_event_style():
    r = BenchResult(metric="bf16_tflops", label="BF16", value=81.2, unit="TFLOPS", baseline=95.0)
    change = (81.2 - 95.0) / 95.0 * 100
    assert regression_title("spark1", r, change) == (
        "Benchmark regression on spark1: BF16 81.2 TFLOPS vs baseline 95.0 (−14.5%)"
    )


def test_run_ids_are_short_and_sortable():
    ids = [new_run_id(1_791_280_000.0 + i) for i in range(0, 5000, 250)]
    assert ids == sorted(ids) and all(len(i) == 12 and i.isalnum() and i.islower() for i in ids)
    assert len({new_run_id(1_791_280_000.0 + i / 1000) for i in range(200)}) == 200  # distinct ms


def test_rail_ip_follows_the_rail_not_the_label():
    assert rail_ip(INFO, "A") == "203.0.113.1" and rail_ip(INFO, "B") == "192.0.2.1"
    relabelled = INFO.model_copy(deep=True)
    for n, label in zip(relabelled.net, ["Interconnect B", "fast link", "Interconnect A"], strict=False):
        n.label = label
    assert rail_ip(relabelled, "A") == "203.0.113.1" and rail_ip(relabelled, "B") == "192.0.2.1"
    assert rail_ip(INFO, "C") is None
    no_rails = INFO.model_copy(deep=True)
    for n in no_rails.net:
        if n.role == "interconnect":
            n.ipv4 = []
    assert rail_ip(no_rails, "A") is None and rail_ip(None, "A") is None


class _RailBackend:
    def __init__(self):
        self.starts: dict[str, BenchStartRequest] = {}

    def bind(self, on_state):
        pass

    async def catalog(self, node):
        return [AGENT_REGISTRY[b].spec({}) for b in ("rdma-bw-lat", "nccl-allreduce")]

    async def start(self, node, req):
        self.starts[node] = req
        ready = req.role == "server"
        return NodeBenchState(
            run_id=req.run_id, bench_id=req.bench_id, node_id=node, status="running", ready=ready
        )

    async def get(self, node, run_id):
        return None

    async def cancel(self, node, run_id):
        pass

    async def close(self):
        pass


def _rails_info(node: str, a: str | None, b: str | None) -> NodeInfo:
    net = [
        NetIfInfo(
            name="enp1s0f1np1", role="interconnect", label="Interconnect A", rail="A", ipv4=[a] if a else []
        ),
        NetIfInfo(
            name="enP2p1s0f1np1", role="interconnect", label="Interconnect B", rail="B", ipv4=[b] if b else []
        ),
    ]
    return INFO.model_copy(update={"node_id": node, "net": net})


RAIL_A_UNADDRESSED = {
    "spark1": _rails_info("spark1", "203.0.113.1", "192.0.2.1"),
    "spark2": _rails_info("spark2", None, "192.0.2.2"),
    "spark3": _rails_info("spark3", None, None),
}


def _rail_manager(tmp_path) -> tuple[BenchManager, _RailBackend]:
    store = Store(tmp_path / "c.sqlite")
    cluster = Cluster(store, Hub(), ConsoleSettings(regression_pct=5.0))
    for node, info in RAIL_A_UNADDRESSED.items():
        cluster.add_source(_Src(node, "http://127.0.0.1:1", cluster))
        cluster.sources[node].got_hello(info)
    backend = _RailBackend()
    return BenchManager(cluster, BenchStore(store.db), backend), backend


def _start(
    tmp_path, bench_id: str, nodes: list[str], params: dict
) -> dict[str, BenchStartRequest] | BenchError:
    async def go():
        mgr, backend = _rail_manager(tmp_path)
        try:
            await mgr.create(BenchCreate(bench_id=bench_id, nodes=nodes, params=params, confirm=True))
        except BenchError as e:
            return e
        for _ in range(200):
            if len(backend.starts) == len(nodes):
                break
            await asyncio.sleep(0.01)
        await mgr.stop()
        return backend.starts

    return asyncio.run(go())


def test_two_node_benchmarks_stay_available_while_rail_a_has_no_address(tmp_path):
    async def go():
        mgr, _ = _rail_manager(tmp_path)
        return {s.id: s.availability for s in await mgr.catalog()}

    av = asyncio.run(go())
    for bench_id in ("rdma-bw-lat", "nccl-allreduce"):
        assert av[bench_id]["spark1"] is None and av[bench_id]["spark2"] is None
        assert av[bench_id]["spark3"].message == "spark3 has no ConnectX-7 peer"


def _inference_spec(limit: int | None) -> BenchSpec:
    spec = AGENT_REGISTRY["llm-inference"].spec({})
    next(p for p in spec.params if p.name == "prompt_tokens").max = limit
    return spec


@pytest.mark.parametrize("old,new", [("spark1", "spark2"), ("spark2", "spark1")])
async def test_prompt_limits_follow_selected_clients_before_any_dispatch(tmp_path, old, new):
    mgr, backend = _rail_manager(tmp_path)
    specs = {old: _inference_spec(65_536), new: _inference_spec(262_144), "spark3": _inference_spec(None)}
    # A client cannot advertise support on behalf of another client.
    specs["spark1"].prompt_tokens_max = {old: 262_144, "missing": 262_144}

    async def catalog(node):
        return [specs[node]]

    def request(nodes, prompt):
        return BenchCreate(
            bench_id="llm-inference", nodes=nodes, params={"prompt_tokens": prompt}, confirm=True
        )

    backend.catalog = catalog
    try:
        for _ in range(2):  # do not mutate the first agent's cached spec when merging
            (spec,) = await mgr.catalog()
            assert spec.prompt_tokens_max == {old: 65_536, new: 262_144, "spark3": 65_536}
            assert next(p.max for p in spec.params if p.name == "prompt_tokens") == 262_144
        for clients in ([new, old], [old], ["spark3"]):
            with pytest.raises(BenchError) as err:
                await mgr.create(request(clients, 65_537))
            assert err.value.status == 400 and clients[-1] in err.value.problem.message
            assert "65,536" in err.value.problem.cause and "upgrade" in err.value.problem.fix
            assert not backend.starts and not mgr.active and not mgr.store.run_list()
            assert all(mgr.workload.bench_conflict(n) is None for n in clients)
        await mgr.create(request([new], 262_144))
        await mgr.create(request([old, "spark3"], 65_536))
        assert {n: req.params["prompt_tokens"] for n, req in backend.starts.items()} == spec.prompt_tokens_max
    finally:
        await mgr.stop()


async def test_stale_and_reconnected_clients_do_not_leave_prompt_limits_behind(tmp_path):
    mgr, backend = _rail_manager(tmp_path)
    caps = {"spark1": 262_144, "spark2": 65_536}

    async def catalog(node):
        return [_inference_spec(caps[node])] if node in caps else []

    backend.catalog = catalog
    try:
        (initial,) = await mgr.catalog()
        assert initial.prompt_tokens_max == caps and initial.availability["spark3"] is not None
        src = mgr.cluster.sources["spark1"]
        src.connected_at = None
        (offline,) = await mgr.catalog()
        assert offline.prompt_tokens_max == {"spark2": 65_536}
        assert next(p.max for p in offline.params if p.name == "prompt_tokens") == 65_536
        caps["spark1"] = 131_072
        src.got_hello(INFO)
        (reconnected,) = await mgr.catalog()
        assert reconnected.prompt_tokens_max == caps
        assert next(p.max for p in reconnected.params if p.name == "prompt_tokens") == 131_072
    finally:
        await mgr.stop()


@pytest.mark.parametrize("reconnect_during", ["spark1", "spark2"])
async def test_reconnect_during_catalog_invalidates_old_limit_before_dispatch(tmp_path, reconnect_during):
    mgr, backend = _rail_manager(tmp_path)
    started = asyncio.Event()
    calls = 0

    async def catalog(node):
        nonlocal calls
        if node == "spark1":
            calls += 1
            started.set()
        if node == reconnect_during and calls <= 1:
            await started.wait()
            mgr.cluster.sources["spark1"].got_hello(INFO)
        return [_inference_spec(262_144 if node == "spark1" and calls == 1 else 65_536)]

    backend.catalog = catalog
    try:
        request = BenchCreate(
            bench_id="llm-inference", nodes=["spark1"], params={"prompt_tokens": 131_072}, confirm=True
        )
        with pytest.raises(BenchError, match="connection changed"):
            await mgr.create(request)
        assert not backend.starts and not mgr.active
        (current,) = await mgr.catalog()
        assert calls == 2 and current.prompt_tokens_max["spark1"] == 65_536
    finally:
        await mgr.stop()


def test_rdma_client_dials_the_servers_address_on_the_requested_rail(tmp_path):
    starts = _start(tmp_path, "rdma-bw-lat", ["spark1", "spark2"], {"rail": "B"})
    assert not isinstance(starts, BenchError)
    assert (starts["spark2"].role, starts["spark1"].role, starts["spark1"].peer_ip) == (
        "server",
        "client",
        "192.0.2.2",
    )


def test_rdma_refuses_a_rail_the_server_has_no_address_on(tmp_path):
    refused = _start(tmp_path, "rdma-bw-lat", ["spark1", "spark2"], {"rail": "A"})
    assert isinstance(refused, BenchError) and refused.status == 400
    assert refused.problem.message == "spark2 has no address on rail A"
    assert refused.problem.fix == (
        "Check the interconnect link on spark2 (`ip -br addr`) and restart its agent after fixing it, "
        "or pick the other rail"
    )


@pytest.mark.parametrize(
    ("nodes", "rails", "peer_ip"),
    [
        (["spark2", "spark1"], "B", "192.0.2.2"),
        (["spark1", "spark2"], "B", "192.0.2.1"),
        (["spark1", "spark2"], "both", "203.0.113.1"),
    ],
)
def test_nccl_ranks_meet_at_rank_0s_address_on_the_requested_rails(tmp_path, nodes, rails, peer_ip):
    starts = _start(tmp_path, "nccl-allreduce", nodes, {"rails": rails})
    assert not isinstance(starts, BenchError)
    assert {n: r.peer_ip for n, r in starts.items()} == {n: peer_ip for n in nodes}


@pytest.mark.parametrize("rails", ["A", "both"])
def test_nccl_refuses_a_requested_rail_rank_0_has_no_address_on(tmp_path, rails):
    refused = _start(tmp_path, "nccl-allreduce", ["spark2", "spark1"], {"rails": rails})
    assert isinstance(refused, BenchError) and refused.status == 400
    assert refused.problem.message == "spark2 has no address on rail A"


def test_old_agent_node_info_parses_without_nic_model():
    assert INFO.net[0].label == "CX7 rail A" and all(n.nic_model is None for n in INFO.net)


def test_csv_export_one_row_per_result():
    run = BenchRun(
        id="abc",
        bench_id="gpu-matmul",
        params={},
        nodes=["spark1", "spark2"],
        status="succeeded",
        created_ts=1_791_280_000.0,
        started_ts=1_791_280_001.0,
        finished_ts=1_791_280_091.0,
        results=[_res("tflops", 94.0), _res("tflops", 95.5, node="spark2")],
        metadata={"nodes": {"spark1": {"driver": "580.173.02", "cuda": "13.0", "suite_git": "abc1234"}}},
    )
    run.results[0].baseline, run.results[0].regression = 100.0, True
    rows = list(csv.reader(io.StringIO(runs_csv([run]))))
    assert rows[0] == [
        "run_id",
        "bench_id",
        "node_id",
        "metric",
        "label",
        "value",
        "unit",
        "better",
        "baseline",
        "regression",
        "started",
        "finished",
        "driver",
        "cuda",
        "suite_git",
    ]
    assert rows[1] == [
        "abc",
        "gpu-matmul",
        "spark1",
        "tflops",
        "TFLOPS",
        "94.0",
        "u",
        "higher",
        "100.0",
        "true",
        "2026-10-06T09:46:41+00:00",
        "2026-10-06T09:48:11+00:00",
        "580.173.02",
        "13.0",
        "abc1234",
    ]
    assert rows[2][2] == "spark2" and rows[2][8:10] == ["", "false"] and rows[2][12:] == ["", "", ""]


def test_a_row_modelled_on_other_hardware_says_so_wherever_it_is_read_alone(tmp_path):
    shown = "Decode tokens/s per request · modelled on GB10"
    modelled = BenchResult(
        metric="decode_tok_s",
        label="Decode tokens/s per request",
        value=41.0,
        unit="tok/s",
        node_id="ws1",
        baseline=46.2,
        extras={"modelled_on": "GB10"},
    )
    stored = BenchResult(
        metric="ttft_p50_ms", label=shown, value=180.0, unit="ms", better="lower", node_id="ws1"
    )
    measured = modelled.model_copy(update={"node_id": "spark1", "extras": {}})
    run = BenchRun(
        id="ws1run",
        bench_id="llm-inference",
        params={},
        nodes=["ws1"],
        status="succeeded",
        created_ts=1_791_280_000.0,
        results=[modelled, stored, measured],
    )
    rows = list(csv.reader(io.StringIO(runs_csv([run]))))
    assert [r[4] for r in rows[1:]] == [shown, shown, "Decode tokens/s per request"]
    assert regression_title("ws1", modelled, -11.3) == (
        f"Benchmark regression on ws1: {shown} 41.0 tok/s vs baseline 46.2 (−11.3%)"
    )
    assert regression_title("ws1", stored, 5.0).startswith(f"Benchmark regression on ws1: {shown} 180 ms")
    mgr, _ = _manager(tmp_path)
    mgr.store.save(run)
    labels = {(m["metric"], m["node_id"]): m["label"] for m in mgr.compare(["ws1run"])["metrics"]}
    assert labels == {
        ("decode_tok_s", "ws1"): shown,
        ("ttft_p50_ms", "ws1"): shown,
        ("decode_tok_s", "spark1"): "Decode tokens/s per request",
    }


class _NullBackend:
    def bind(self, on_state):
        pass


def _manager(tmp_path, nodes=()):
    store = Store(tmp_path / "c.sqlite")
    cluster = Cluster(store, Hub(), ConsoleSettings(regression_pct=5.0))
    for n in nodes:
        cluster.add_source(_Src(n, "http://127.0.0.1:1", cluster))
    return BenchManager(cluster, BenchStore(store.db), _NullBackend()), cluster


def _run(rid: str, key: str, value: float, status: str = "succeeded") -> BenchRun:
    return BenchRun(
        id=rid,
        bench_id="gpu-matmul",
        params=json.loads(key),
        nodes=["spark1"],
        status=status,
        created_ts=time.time(),
        params_key=key,
        results=[_res("tflops", value)],
    )


def test_params_key_gates_baseline_comparison(tmp_path):
    mgr, _ = _manager(tmp_path)
    k50, k60 = canonical({"iterations": 50}), canonical({"iterations": 60})
    mgr.store.save(_run("base", k50, 100.0))
    mgr.store.set_baseline("gpu-matmul", k50, "base")
    assert mgr.store.get("base").baseline_for is True
    other = _run("other", k60, 50.0)  # different params: never compared
    assert mgr._compare_baseline(other) == [] and other.baseline_run_id is None
    assert other.results[0].baseline is None and not other.results[0].regression
    same = _run("same", k50, 80.0)
    regs = mgr._compare_baseline(same)
    assert same.baseline_run_id == "base" and len(regs) == 1 and same.results[0].regression
    assert same.metadata["regression_pct"] == 5.0  # the threshold the flags were set with


def test_params_key_leaves_out_params_added_later_while_they_are_neutral():
    """llm-inference runs stored before its sweep param existed keep matching new runs that don't sweep."""
    new = validate_params(AGENT_REGISTRY["llm-inference"].spec({}), {"concurrency": 4, "requests": 16})
    old = canonical({k: v for k, v in new.items() if k != "sweep"})  # what the console stored back then
    assert new["sweep"] is False and params_key("llm-inference", new) == old
    swept = params_key("llm-inference", {**new, "sweep": True})
    assert swept != old and '"sweep":true' in swept
    gemm = validate_params(AGENT_REGISTRY["gpu-matmul"].spec({}), {})
    assert params_key("gpu-matmul", gemm) == canonical(gemm)
    te = validate_params(AGENT_REGISTRY["tool-eval"].spec({}), {"suite": "core"})
    assert (te["trials"], te["seed"]) == (1, "")
    old_te = canonical({k: v for k, v in te.items() if k not in ("trials", "seed")})
    assert params_key("tool-eval", te) == old_te
    trials = params_key("tool-eval", {**te, "trials": 8, "seed": "42"})
    assert '"trials":8' in trials and '"seed":"42"' in trials


def test_llm_runs_are_keyed_on_the_requests_they_send(tmp_path):
    """Every stream gets a request now, so Requests below Concurrency sends Concurrency requests. A baseline
    stored before that sent fewer, fewer at once: it no longer matches (no false regression), while one with
    Requests >= Concurrency still matches exactly."""
    spec = AGENT_REGISTRY["llm-inference"].spec({})
    mgr, _ = _manager(tmp_path)

    def run(rid: str, ttft: float, old: bool = False, **over) -> BenchRun:
        params = validate_params(spec, over)
        if old:  # stored before sweeps: no sweep param, the plain canonical key
            params = {k: v for k, v in params.items() if k != "sweep"}
        key = canonical(params) if old else params_key("llm-inference", params)
        res = [_res("ttft_p50_ms", ttft, "lower")]
        res[0].extras = {
            "model": "model-A",
            "engine": "vLLM",
            "concurrency": params["concurrency"],
            "requests": json.loads(key)["requests"],
            "failed": 0,
        }
        return BenchRun(
            id=rid,
            bench_id="llm-inference",
            params=params,
            nodes=["spark1"],
            status="succeeded",
            created_ts=time.time(),
            params_key=key,
            results=res,
        )

    for base in (run("few", 200.0, old=True, concurrency=16, requests=8), run("most", 200.0, old=True)):
        mgr.store.save(base)
        mgr.store.set_baseline("llm-inference", base.params_key, base.id)
    now = run("now", 300.0, concurrency=16, requests=8)  # 16 requests, 16 at once: slower, as it should be
    assert '"requests":16' in now.params_key
    assert mgr._compare_baseline(now) == [] and now.baseline_run_id is None and not now.results[0].regression
    same = run("same", 300.0)  # 8 requests one at a time, as before
    assert len(mgr._compare_baseline(same)) == 1 and same.baseline_run_id == "most"
    assert same.params_key == mgr.store.get("most").params_key
    both = [validate_params(spec, {"concurrency": 16, "requests": n}) for n in (8, 16)]
    assert params_key("llm-inference", both[0]) == params_key("llm-inference", both[1])  # the same workload
    swept = [params_key("llm-inference", {**p, "sweep": True}) for p in both]  # each level sends its own max
    assert swept[0] != swept[1] and '"requests":8' in swept[0]


def test_store_lists_filters_and_deletes(tmp_path):
    mgr, _ = _manager(tmp_path)
    st = mgr.store
    a, b = _run("a", "{}", 1.0), _run("b", "{}", 2.0, status="failed")
    b.nodes = ["spark1", "spark2"]
    b.created_ts = a.created_ts + 1
    st.save(a)
    st.save(b)
    assert [r.id for r in st.run_list()] == ["b", "a"]  # newest first
    assert [r.id for r in st.run_list(node="spark2")] == ["b"]
    assert [r.id for r in st.run_list(status="succeeded")] == ["a"]
    assert [r.id for r in st.run_list(bench_id="other")] == []
    st.set_baseline("gpu-matmul", "{}", "a")
    st.delete("a")
    assert st.get("a") is None and st.baseline_id("gpu-matmul", "{}") is None


def test_list_rows_are_stored_runs_without_node_states_or_telemetry(tmp_path):
    mgr, _ = _manager(tmp_path)
    run = _run("r", "{}", 1.0)
    run.series = {"spark1.t": [0.0, 1.5], "telemetry.spark1.util": [54.6], "spark1.mhz": [2800.0]}
    run.node_states = {
        "spark1": NodeBenchState(
            run_id="r",
            bench_id="gpu-matmul",
            node_id="spark1",
            status="succeeded",
            series={"t": [0.0]},
            detail={"llm": {"levels": [{"level": 1, "out_tok_s": 46.1}]}},
        )
    }
    run.metadata = {"nodes": {"spark1": {"gpu": "GB10"}}}
    run.log_tail = ["done"]
    bare = _run("bare", "{}", 2.0)
    bare.created_ts = run.created_ts + 1
    mgr.store.save(run)
    mgr.store.save(bare)
    mgr.store.set_baseline("gpu-matmul", "{}", "r")
    row = run.model_copy(
        update={
            "node_states": {},
            "series": {"spark1.t": [0.0, 1.5], "spark1.mhz": [2800.0]},
            "baseline_for": True,
        }
    )
    listed = [r.model_dump(mode="json") for r in mgr.list(None, None, None, 10)]
    assert listed == [bare.model_dump(mode="json"), row.model_dump(mode="json")]
    stored = {r.id: r for r in mgr.store.run_list()}
    assert stored["r"].node_states == {}
    assert sorted(stored["r"].series) == ["spark1.mhz", "spark1.t"]


class _Src(NodeSource):
    async def session(self) -> None:  # pragma: no cover - never run
        raise NotImplementedError


def test_telemetry_overlay_is_recorded_and_bounded(tmp_path, monkeypatch):
    sample = Sample.model_validate_json((FIX / "sample.json").read_text())
    mgr, cluster = _manager(tmp_path, ["spark1"])
    src = cluster.sources["spark1"]
    monkeypatch.setattr(bench_mod, "TELEMETRY_MAX", 100)
    act = _Active(run=_run("r", "{}", 1.0, status="running"), name="GPU matmul")
    t0 = time.time() - 1000
    for i in range(1000):
        gpu = sample.gpu[0].model_copy(update={"util": float(i % 100), "throttle_mask": 4 if i == 501 else 0})
        src.got_sample(sample.model_copy(update={"ts": t0 + i, "gpu": [gpu]}))
        mgr._record_telemetry(act, t0 + i)
        mgr._record_telemetry(act, t0 + i)  # same sample twice: recorded once
    series = act.run.series
    n = len(series["telemetry.spark1.ts"])
    assert 50 <= n <= 100
    keys = {f"telemetry.spark1.{k}" for k in ("ts", "util", "temp_c", "power_w", "sm_mhz", "throttle_mask")}
    assert set(series) == keys and all(len(series[k]) == n for k in keys)
    ts = series["telemetry.spark1.ts"]
    assert ts == sorted(ts) and ts[0] == round(t0, 3)
    assert any(m == 4 for m in series["telemetry.spark1.throttle_mask"])  # bitmask survives downsampling


def test_telemetry_overlay_keeps_every_sample_when_ticks_drift(tmp_path):
    """Real soak 0muykplobp9x: the 1 s tick plus the 5 s agent polls drifted against the agent's 1 Hz samples,
    so some ticks found two new samples and only the newest was kept: 2 s holes in every telemetry chart."""
    sample = Sample.model_validate_json((FIX / "sample.json").read_text())
    mgr, cluster = _manager(tmp_path, ["spark1"])
    src = cluster.sources["spark1"]
    act = _Active(run=_run("r", "{}", 1.0, status="running"), name="Thermal soak")
    t0 = time.time() - 100
    for i in range(5):  # history from before the run is not part of it
        src.got_sample(sample.model_copy(update={"ts": t0 - 5 + i}))
    mgr._record_telemetry(act, t0 - 0.5)
    tick = t0 - 0.5
    for i in range(60):
        src.got_sample(sample.model_copy(update={"ts": t0 + i}))
        if i % 5 != 4:  # every fifth sample, the tick runs late and finds two new samples
            tick = t0 + i + 0.5
            mgr._record_telemetry(act, tick)
    mgr._record_telemetry(act, t0 + 60)
    ts = act.run.series["telemetry.spark1.ts"]
    assert ts == [round(t0 - 1, 3)] + [round(t0 + i, 3) for i in range(60)]
    assert len(act.run.series["telemetry.spark1.util"]) == len(ts)


def test_telemetry_overlay_holds_gpu_values_and_carries_gaps_forward(tmp_path):
    sample = Sample.model_validate_json((FIX / "sample.json").read_text())
    mgr, cluster = _manager(tmp_path, ["spark1"])
    src = cluster.sources["spark1"]
    act = _Active(run=_run("r", "{}", 1.0, status="running"), name="GPU matmul")
    g = sample.gpu[0]
    gpus = [
        [g.model_copy(update={"power_w": None})],
        [g.model_copy(update={"util": 99.0, "throttle_mask": 4})],
        [],
        [g.model_copy(update={"util": None, "temp_c": 71.5})],
    ]
    t0 = time.time() - 10
    for i, gpu in enumerate(gpus):
        src.got_sample(sample.model_copy(update={"ts": t0 + i, "gpu": gpu}))
        mgr._record_telemetry(act, t0 + i)
    series = {k.removeprefix("telemetry.spark1."): v for k, v in act.run.series.items()}
    assert series == {
        "ts": [round(t0 + i, 3) for i in range(4)],
        "util": [g.util, 99.0, 99.0, 99.0],
        "temp_c": [g.temp_c, g.temp_c, g.temp_c, 71.5],
        "power_w": [0.0, g.power_w, g.power_w, g.power_w],
        "sm_mhz": [g.sm_mhz] * 4,
        "throttle_mask": [g.throttle_mask, 4, 4, g.throttle_mask],
    }


def test_telemetry_overlay_follows_the_gpu_the_run_chose(tmp_path):
    sample = Sample.model_validate_json((FIX / "sample.json").read_text())
    mgr, cluster = _manager(tmp_path, ["ws1", "spark1"])
    run = _run("r", "{}", 1.0, status="running").model_copy(
        update={"nodes": ["ws1", "spark1"], "gpu_index": {"ws1": 2}}
    )
    act = _Active(run=run, name="GPU matmul")
    (g,) = sample.gpu
    gpus = [g.model_copy(update={"index": i, "util": 10.0 * i}) for i in (1, 2, 3, 0)]
    t0 = time.time() - 1
    cluster.sources["ws1"].got_sample(sample.model_copy(update={"ts": t0, "gpu": gpus}))
    cluster.sources["spark1"].got_sample(sample.model_copy(update={"ts": t0, "gpu": gpus}))
    mgr._record_telemetry(act, t0)
    assert act.run.series["telemetry.ws1.util"] == [20.0]
    assert act.run.series["telemetry.spark1.util"] == [0.0]


def test_bench_api_requires_auth_and_same_origin(tmp_path):
    cfg = ConsoleConfig(token="tok", agent_token="a", web_dist=tmp_path / "nodist")
    auth = {"Authorization": "Bearer tok"}
    with TestClient(create_app(cfg, tmp_path / "data")) as c:
        for method, path in [
            ("GET", "/api/v1/bench/catalog"),
            ("GET", "/api/v1/bench/runs"),
            ("POST", "/api/v1/bench/runs"),
            ("GET", "/api/v1/bench/runs/abc"),
            ("POST", "/api/v1/bench/runs/abc/cancel"),
            ("DELETE", "/api/v1/bench/runs/abc"),
            ("GET", "/api/v1/bench/runs/abc/export"),
            ("PUT", "/api/v1/bench/baselines/gpu-matmul"),
            ("GET", "/api/v1/bench/compare?ids=abc"),
        ]:
            assert c.request(method, path).status_code == 401, path
        body = {"bench_id": "gpu-matmul", "nodes": ["n1"], "confirm": True}
        r = c.post("/api/v1/bench/runs", json=body, headers={**auth, "Origin": "http://evil.example"})
        assert r.status_code == 403
        assert c.get("/api/v1/bench/catalog", headers=auth).json() == []  # no nodes configured
        assert c.get("/api/v1/bench/runs/abc", headers=auth).status_code == 404
        assert c.get("/api/v1/bench/runs/ABC%2F..", headers=auth).status_code in (404, 422)


def test_unsuccessful_runs_discard_partial_results_but_keep_series(tmp_path):
    mgr, _ = _manager(tmp_path)
    for status in ("cancelled", "failed"):
        run = _run(f"r{status}", canonical({}), 0.0, status="running")
        run.results = []
        run.node_states = {
            "spark1": NodeBenchState(
                run_id=run.id,
                bench_id="gpu-matmul",
                node_id="spark1",
                status=status,
                results=[_res("seq_write_mbps", 5000.0)],
                series={"t": [0.0, 1.0]},
            )
        }
        act = bench_mod._Active(run=run, name="x")
        mgr.active[run.id] = act
        mgr._finalize(act)
        saved = mgr.store.get(run.id)
        assert saved.status == status and saved.results == [] and saved.series["spark1.t"] == [0.0, 1.0]


class _Browser:
    async def send_text(self, data: str) -> None:  # never pumped: broadcasts stay queued for the test
        pass


def test_live_and_detail_stay_with_the_run_but_not_in_list_copies(tmp_path):
    """Node states are kept verbatim: live/detail go out with every broadcast and are stored with the run (GET
    run, export); list copies leave them out with the rest of node_states."""
    mgr, cluster = _manager(tmp_path)
    browser = cluster.hub.add(_Browser())
    run = _run("r", canonical({}), 0.0, status="running")
    run.results = []
    mgr.active[run.id] = _Active(run=run, name="GPU matmul")
    live = {"kind": "llm-streams", "streams": [{"slot": 0, "tok_s": None}]}
    detail = {"llm": {"levels": [{"level": 1, "out_tok_s": 46.1}]}}
    st = NodeBenchState(
        run_id="r", bench_id="gpu-matmul", node_id="spark1", status="running", live=live, detail=detail
    )
    mgr.on_node_state("spark1", st)
    done = st.model_copy(update={"status": "succeeded", "results": [_res("tflops", 1.0)]})
    mgr.on_node_state("spark1", done)
    sent = [json.loads(m) for m in browser.priority]
    states = [m["run"]["node_states"]["spark1"] for m in sent if m["type"] == "bench"]
    assert [s["status"] for s in states] == ["running", "succeeded"]
    assert all(s["live"] == live and s["detail"] == detail for s in states)
    saved = mgr.get("r")  # finished: read back from the store
    assert saved.status == "succeeded" and "r" not in mgr.active
    assert saved.node_states["spark1"].live == live and saved.node_states["spark1"].detail == detail
    assert [r.node_states for r in mgr.list(None, None, None, 10)] == [{}]
    old = NodeBenchState.model_validate({"run_id": "r", "bench_id": "b", "node_id": "n", "status": "running"})
    assert old.live == {} and old.detail == {}  # stored runs and agents from before these fields


def test_smoke_results_never_compare_with_measurements():
    smoke = _res("bf16_tflops", 0.005)
    smoke.extras = {"smoke": True}
    assert apply_baseline([smoke], [_res("bf16_tflops", 95.0)], 5.0) == [] and smoke.baseline is None
    real = _res("bf16_tflops", 95.0)
    assert apply_baseline([real], [smoke], 5.0) == [] and real.baseline is None


def test_stale_poll_cannot_regress_progress_or_ready_flag(tmp_path):
    mgr, _ = _manager(tmp_path)
    run = _run("r-mono", canonical({}), 0.0, status="running")
    run.results = []
    mgr.active[run.id] = _Active(run=run, name="RDMA")
    live = NodeBenchState(
        run_id="r-mono",
        bench_id="rdma-bw-lat",
        node_id="spark1",
        status="running",
        progress=0.75,
        ready=True,
        phase="Transferring",
    )
    mgr.on_node_state("spark1", live)
    stale = NodeBenchState(
        run_id="r-mono",
        bench_id="rdma-bw-lat",
        node_id="spark1",
        status="running",
        progress=0.25,
        ready=False,
        phase="Warmup",
    )
    mgr.on_node_state("spark1", stale, from_poll=True)
    kept = mgr.active["r-mono"].run.node_states["spark1"]
    assert kept.progress == 0.75 and kept.ready is True and kept.phase == "Transferring"


async def test_supervise_crash_cancels_live_nodes_before_failing(tmp_path):
    class FakeBackend:
        def __init__(self) -> None:
            self.cancelled: list[tuple[str, str]] = []

        async def cancel(self, node: str, run_id: str) -> None:
            self.cancelled.append((node, run_id))

    mgr, _ = _manager(tmp_path)
    fb = FakeBackend()
    mgr.backend = fb  # type: ignore[assignment]
    run = _run("r-crash", canonical({}), 0.0, status="running")
    run.results = []
    act = _Active(run=run, name="GPU matmul")
    act.ever_dispatched.add("spark1")
    mgr.active[run.id] = act
    mgr.on_node_state(
        "spark1",
        NodeBenchState(run_id="r-crash", bench_id="gpu-matmul", node_id="spark1", status="running"),
    )

    async def boom(_act: _Active) -> None:
        raise RuntimeError("unexpected supervisor boom")

    mgr._supervise_body = boom  # type: ignore[method-assign]
    await mgr._supervise(act)
    # Give the queued cancel task a tick to fire.
    await asyncio.sleep(0.05)
    assert ("spark1", "r-crash") in fb.cancelled
    saved = mgr.get("r-crash")
    assert saved is not None and saved.status == "failed"


def test_bench_store_indexes_left_join_baselines_and_get_summary(tmp_path):
    import sqlite3

    db = sqlite3.connect(tmp_path / "bench.db")
    db.row_factory = sqlite3.Row
    store = BenchStore(db)
    idxs = {r[0] for r in store.db.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
    assert {"bench_runs_status", "bench_runs_bench_status"} <= idxs
    r = _run("r-sum", canonical({}), 100.0)
    r.series = {"telemetry.spark1.gpu0.temp": [70.0, 71.0], "spark1.tflops": [95.0]}
    r.node_states = {
        "spark1": NodeBenchState(run_id="r-sum", bench_id="gpu-matmul", node_id="spark1", status="succeeded")
    }
    store.save(r)
    store.set_baseline(r.bench_id, r.params_key, "r-sum")
    listed = store.run_list(None, None, None, 10)
    assert len(listed) == 1 and listed[0].baseline_for is True
    summary = store.get_summary("r-sum")
    assert summary is not None
    assert summary.id == "r-sum" and summary.baseline_for is True
    assert summary.series == {"spark1.tflops": [95.0]} and summary.node_states == {}
    assert len(summary.results) == len(r.results)
    db.close()
