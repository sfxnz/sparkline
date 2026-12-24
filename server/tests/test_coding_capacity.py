"""Real console route, device freshness and memory accounting across serving configurations."""

from __future__ import annotations

import time
from typing import Any

import pytest
from fastapi.testclient import TestClient

from sparkline.common.schema import GpuSample, NodeInfo, Sample, Unsupported
from sparkline.console.app import create_app
from sparkline.console.coding_capacity import CapacityRequest, plan_capacity
from sparkline.console.config import ConsoleConfig
from sparkline.console.demo import DemoModel
from sparkline.console.demo_workstation import WorkstationModel
from sparkline.console.nodes import NodeSource

GIB = 1 << 30
K = 1024
PATH = "/api/v1/fit/plan"
TOKEN = "coding-capacity-tests"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
MODEL = dict(weights_bytes=8 * GIB, num_layers=32, num_kv_heads=4, head_dim=128, max_context=256 * K)
HYBRID = {**MODEL, "hybrid": {"attention_layers": 8, "state_bytes_per_stream": GIB}}
PROFILE = dict(
    ranks=2,
    bytes_per_rank=80 * GIB,
    context_tokens=320 * K,
    max_sequences=2,
    pool_tokens=372877,
    block_tokens=16,
)


@pytest.fixture
def client(tmp_path):
    config = ConsoleConfig(token=TOKEN, agent_token="internal", web_dist=tmp_path / "assets", hf_lookup=False)
    with TestClient(create_app(config, tmp_path / "data")) as c:
        yield c


def source(client, node: str, available: int, *, discrete: bool = False) -> NodeSource:
    cluster = client.app.state.cluster
    now = time.time()
    model = WorkstationModel("ws1", now) if discrete else DemoModel(node, now)
    info: NodeInfo = model.info
    sample: Sample = model.sample_at(now, 1)
    src = NodeSource(node, "http://127.0.0.1:1", cluster)
    cluster.add_source(src)
    src.got_hello(info)
    sample.mem.available = available
    src.got_sample(sample)
    return src


def plan(client, **kw: Any):
    response = client.post(PATH, headers=AUTH, json=kw)
    assert response.status_code == 200, response.text
    return response.json()


def single_fit_verdict(client):
    # The separate manual fit verdict must not contradict the planner on the same stale reading.
    body = {"facts": MODEL, "context_tokens": 128 * K, "kv_dtype": "bf16"}
    response = client.post("/api/v1/fit/estimate", headers=AUTH, json=body)
    assert response.status_code == 200, response.text
    return response.json()["nodes"][0]["verdict"]


def test_private_read_no_lookup_or_bench(client):
    assert client.post(PATH, json={"facts": MODEL}).status_code == 401
    assert (
        client.post(
            PATH, headers={**AUTH, "Origin": "https://elsewhere.test"}, json={"facts": MODEL}
        ).status_code
        == 403
    )
    response = plan(client, facts=MODEL)
    assert response["issue"] and response["devices"] == [] and response["recommended"] is None
    assert client.get("/api/v1/bench/runs", headers=AUTH).json() == []


@pytest.mark.parametrize(
    "change",
    [
        {"facts": None},
        {"min_context": 300000},
        {"reply_tokens": 128 * K},
        {"reply_tokens": 0},
        {"goal_context": True},
        {"max_agents": 0},
        {"max_agents": 9},
        {"kv_dtype": "q4"},
        {"profile": PROFILE},
        {"node_ids": []},
        {"max_agent": 1},
        {"facts": {**MODEL, "weights_bytes": 2**53}},
        {"facts": {**MODEL, "head_dim": 999999}},
        {"facts": {**MODEL, "hybrid": {"attention_layers": 32, "state_bytes_per_stream": GIB}}},
        {"facts": {**MODEL, "hybrid": {"attention_layers": 8, "state_bytes_per_stream": True}}},
        {"recipe_min_bytes": 90 * GIB},
        {"facts": None, "profile": PROFILE, "recipe_min_bytes": 0},
        {"facts": None, "profile": PROFILE, "recipe_min_bytes": True},
        {"facts": None, "profile": PROFILE, "recipe_min_bytes": 2**53},
        {"facts": None, "profile": {**PROFILE, "partitions": 0}},
        {"facts": None, "profile": {**PROFILE, "block_tokens": -1}},
    ],
)
def test_bad_plans_rejected_before_use(client, change):
    assert client.post(PATH, headers=AUTH, json={"facts": MODEL} | change).status_code == 422


def test_balanced_choice_and_full_windows(client):
    # 8 GiB of weights, 64 KiB per KV token. 72 GiB fits 6 x 192K or 8 x 144K.
    source(client, "spark1", 100 * GIB)
    result = plan(client, facts=MODEL)
    assert result["kv_bytes_per_token"] == 65536
    choice = result["recommended"]
    assert choice["placement"] == "single"
    assert (choice["agents"], choice["context_tokens"]) == (6, 192 * K)
    assert choice["input_tokens"] == 184 * K
    assert len(result["options"]) == 8
    assert all(
        option["context_tokens"] >= 128 * K and option["input_tokens"] + 8 * K == option["context_tokens"]
        for option in result["options"]
    )
    need = (8 * GIB + 6 * 192 * K * 65536) * 120
    assert choice["allocations"] == [
        {
            "node_id": "spark1",
            "agents": 6,
            "required_bytes": (need + 99) // 100,
            "spare_bytes": 96 * GIB - (need + 99) // 100,
        }
    ]
    fp8 = plan(client, facts=MODEL, kv_dtype="fp8", reply_tokens=16384)
    assert fp8["kv_bytes_per_token"] == 32768
    assert (fp8["recommended"]["agents"], fp8["recommended"]["input_tokens"]) == (8, 240 * K)


def test_unknown_and_short_windows_never_receive_recommendations(client):
    source(client, "spark1", 110 * GIB)
    for cap in (None, 16 * K, 128 * K - 1):
        plan_ = plan(client, facts={**MODEL, "max_context": cap})
        assert plan_["recommended"] is None and plan_["issue"]
        assert bool(plan_["options"]) == (cap is None)
    choice = plan(client, facts={**MODEL, "max_context": 150123})["recommended"]
    assert choice["context_tokens"] == 150123


def test_no_memory_pooling_and_exact_floor(client):
    floor_bytes = (16 * GIB * 120 + 99) // 100 + 4 * GIB
    first = source(client, "spark1", floor_bytes - 1)
    source(client, "spark3", floor_bytes - 1)
    assert plan(client, facts=MODEL)["options"] == []
    assert first._latest
    first._latest.mem.available += 1
    choice = plan(client, facts=MODEL)["recommended"]
    assert choice["agents"] == 1 and choice["context_tokens"] == 128 * K
    assert choice["allocations"][0]["spare_bytes"] == 0


def test_replicas_pay_weights_and_local_cache_each(client):
    for name in ["spark1", "spark3"]:
        source(client, name, 25 * GIB)
    response = plan(client, facts=MODEL)
    assert response["recommended"]["placement"] == "replicas"
    assert response["recommended"]["agents"] == 2
    assert [rank["agents"] for rank in response["recommended"]["allocations"]] == [1, 1]
    assert all(a["required_bytes"] > 16 * GIB for a in response["recommended"]["allocations"])
    one = plan(client, facts=MODEL, node_ids=["spark3"])["recommended"]
    assert one["agents"] == 1 and one["allocations"][0]["node_id"] == "spark3"


@pytest.mark.parametrize("uuid", [None, "", "GPU-00000000-0000-0000-0000-000012345678"])
def test_independent_copies_cannot_double_count_a_physical_gpu(client, uuid):
    # Each node can hold just one agent. Missing IDs cannot establish that two nodes are aliases.
    for node in ("spark1", "spark3"):
        src = source(client, node, 25 * GIB)
        assert src.state.info
        src.state.info.gpus[0].uuid = uuid
    data = plan(client, facts=MODEL, placement="replicas")
    if uuid:
        assert data["recommended"]["placement"] == "single"
        assert data["recommended"]["agents"] == 1
        assert all(o["agents"] <= 1 and len(o["allocations"]) == 1 for o in data["options"])
        # Explicitly selecting one otherwise healthy alias remains a valid request.
        pinned = plan(client, facts=MODEL, node_ids=["spark3"])["recommended"]
        assert pinned["allocations"][0]["node_id"] == "spark3"
    else:
        assert data["recommended"]["agents"] == 2
        client.app.state.bench.workload.reserve_bench("busy", "llm-inference", ["spark1"])
        other = plan(client, facts=MODEL)["recommended"]
        assert other["agents"] == 1 and other["allocations"][0]["node_id"] == "spark3"


def test_dedicated_cards_are_deduplicated_by_the_device_budgeted_for_the_copy(client):
    # The same card is visible at different indices. Neither machine's other cards fit one stream.
    for node, selected in (("ws1", 1), ("ws2", 2)):
        src = source(client, node, 100 * GIB, discrete=True)
        assert src.state.info and src._latest
        for gpu in src._latest.gpu:
            card = src.state.info.gpus[gpu.index]
            assert card.vram_total
            card.uuid = "GPU-00000000-0000-0000-0000-000012345678" if gpu.index == selected else None
            gpu.vram_used = card.vram_total - (21 if gpu.index == selected else 4) * GIB
    data = plan(client, facts=MODEL, placement="replicas")
    assert data["recommended"]["agents"] == 1
    assert all(o["agents"] <= 1 for o in data["options"])


@pytest.mark.parametrize("body", [{"facts": MODEL}, {"profile": {**PROFILE, "ranks": 1}}])
def test_fresh_load_respects_reservations_even_under_an_unselected_alias(client, body):
    first = source(client, "spark1", 110 * GIB)
    alias = source(client, "spark3", 110 * GIB)
    assert first.state.info and alias.state.info and first.state.info.gpus[0].uuid
    alias.state.info.gpus[0].uuid = first.state.info.gpus[0].uuid
    workload = client.app.state.serve.workload
    workload.set_serve("pending", "Incoming model", "starting", ["spark3"])
    # Both names are blocked, including a lookup restricted to the unreserved alias.
    for selected in (["spark3"], ["spark1"], ["spark1", "spark3"]):
        data = plan(client, **body, node_ids=selected)
        assert data["recommended"] is None and not data["options"]
    # Losing telemetry on the reserving alias does not free a GPU.
    alias.state.status = "stale"
    assert not plan(client, **body, node_ids=["spark1"])["options"]
    workload.release_serve("pending")
    assert plan(client, **body, node_ids=["spark1"])["recommended"]


def test_manual_plans_recompute_single_copy_and_split_options_during_benchmark_recovery(client):
    for node in ("spark1", "spark2"):
        source(client, node, 110 * GIB)
    workload = client.app.state.bench.workload
    workload.begin_bench_recovery(["spark1"])
    assert not plan(client, profile=PROFILE)["options"]
    active = plan(client, facts=MODEL)
    assert {a["node_id"] for o in active["options"] for a in o["allocations"]} == {"spark2"}
    workload.end_bench_recovery(["spark1"])
    assert plan(client, profile=PROFILE)["recommended"]["placement"] == "tp2"


def test_shared_tp_pool_and_smaller_rank(client):
    source(client, "spark1", 110 * GIB)
    small = source(client, "spark2", 84 * GIB)
    data = plan(client, profile=PROFILE)
    assert data["kv_bytes_per_token"] is None
    assert data["recommended"]["placement"] == "tp2"
    assert {(o["agents"], o["context_tokens"]) for o in data["options"]} == {(1, 256 * K), (2, 186432)}
    assert [a["spare_bytes"] for a in data["recommended"]["allocations"]] == [26 * GIB, 0]
    assert "two-node" in plan(client, profile=PROFILE, placement="single")["issue"]
    assert small._latest
    small._latest.mem.available -= 1
    assert plan(client, profile=PROFILE)["recommended"] is None


def test_recipe_needs_raw_available_floor_and_room_for_the_profile_on_each_rank(client):
    source(client, "spark1", 110 * GIB)
    small = source(client, "spark2", 92 * GIB - 1)
    assert small._latest
    # Memory alone fits, but the second Spark is one byte below the recipe's launch floor.
    assert plan(client, profile=PROFILE)["recommended"]
    blocked = plan(client, profile=PROFILE, recipe_min_bytes=92 * GIB)
    assert blocked["recommended"] is None and not blocked["options"]
    assert blocked["devices"][0]["excluded"] is None
    assert "free memory" in blocked["devices"][1]["excluded"]
    small._latest.mem.available += 1
    ready = plan(client, profile=PROFILE, recipe_min_bytes=92 * GIB)
    assert ready["recommended"]["allocations"][1]["spare_bytes"] == 8 * GIB
    # A lower manifest floor cannot spend the 4 GiB held back for the OS.
    small._latest.mem.available = 84 * GIB - 1
    assert not plan(client, profile=PROFILE, recipe_min_bytes=80 * GIB)["options"]


@pytest.mark.parametrize("status", ["starting", "serving", "stopping"])
def test_recipe_plans_observe_current_serve_reservations_per_node(client, status):
    for node in ["spark1", "spark2"]:
        source(client, node, 100 * GIB)
    workload = client.app.state.serve.workload
    workload.set_serve("active", "Local coder", status, ["spark1", "spark2"])
    profile = {**PROFILE, "ranks": 1}
    blocked = plan(client, profile=profile, recipe_min_bytes=90 * GIB)
    assert blocked["recommended"] is None
    assert all("Local coder" in device["excluded"] for device in blocked["devices"])
    # A partially stopped serve releases only its finished rank.
    workload.release_serve_node("active", "spark1")
    partial = plan(client, profile=profile, recipe_min_bytes=90 * GIB)
    assert {a["node_id"] for o in partial["options"] for a in o["allocations"]} == {"spark1"}
    assert not plan(client, profile=PROFILE, recipe_min_bytes=90 * GIB)["options"]
    workload.release_serve("active")
    restored = plan(client, profile=PROFILE, recipe_min_bytes=90 * GIB)
    assert restored["recommended"]["placement"] == "tp2"


def test_offline_recipe_profile_observes_benchmark_reservations_with_recipes_disabled(tmp_path):
    cfg = ConsoleConfig(token=TOKEN, agent_token="a", recipes=False, hf_lookup=False, web_dist=tmp_path)
    app = create_app(cfg, tmp_path / "data")
    with TestClient(app) as client:
        source(client, "spark1", 100 * GIB)
        source(client, "spark2", 100 * GIB)
        workload = app.state.bench.workload
        workload.reserve_bench("running", "llm-inference", ["spark1"])
        workload.begin_bench_recovery(["spark2"])
        blocked = plan(client, profile=PROFILE, recipe_min_bytes=90 * GIB)
        assert not blocked["options"]
        assert all("benchmark" in d["excluded"] for d in blocked["devices"])
        workload.release_bench("running")
        workload.end_bench_recovery(["spark2"])
        assert plan(client, profile=PROFILE, recipe_min_bytes=90 * GIB)["recommended"]


def test_recipe_filters_non_sparks_even_when_the_profile_fits_in_vram(client):
    src = source(client, "ws1", 100 * GIB, discrete=True)
    assert src._latest
    for gpu in src._latest.gpu:
        gpu.vram_used = 0
    profile = {**PROFILE, "ranks": 1, "bytes_per_rank": GIB}
    assert plan(client, profile=profile)["recommended"]
    blocked = plan(client, profile=profile, recipe_min_bytes=GIB)
    assert blocked["recommended"] is None and "GB10" in blocked["devices"][0]["excluded"]


@pytest.mark.parametrize("dtype,kv", [("bf16", 16384), ("fp8", 8192)])
@pytest.mark.parametrize(
    "placement,counts",
    [
        ("single", {"spark1": 2}),
        ("replicas", {"spark1": 2, "spark3": 1}),
        ("tp2", {"spark1": 2, "spark2": 2}),
    ],
)
def test_hybrid_cache_charges_state_for_each_local_agent_on_every_rank(client, dtype, kv, placement, counts):
    # Eight attention layers hold KV. Each agent also needs a fixed GiB of recurrent state.
    # TP2 splits weights and KV heads. The state reservation on each rank stays whole.
    ranks = 2 if placement == "tp2" else 1
    context = 128 * K
    agents = sum(counts.values()) // ranks
    required = {}
    nodes = {}
    for node, count in counts.items():
        raw = 8 * GIB // ranks + count * (context * kv // ranks + GIB)
        required[node] = (raw * 6 + 4) // 5
        nodes[node] = source(client, node, required[node] + 4 * GIB)
    body = dict(facts=HYBRID, kv_dtype=dtype, placement=placement, goal_context=context)
    data = plan(client, **body)
    assert data["kv_bytes_per_token"] == kv
    choice = data["recommended"]
    assert (choice["placement"], choice["agents"], choice["context_tokens"]) == (placement, agents, context)
    assert {a["node_id"]: a["agents"] for a in choice["allocations"]} == counts
    assert {a["node_id"]: a["required_bytes"] for a in choice["allocations"]} == required
    assert all(a["spare_bytes"] == 0 for a in choice["allocations"])
    bottleneck = nodes["spark1"]._latest
    assert bottleneck
    bottleneck.mem.available -= 1
    reduced = plan(client, **body)
    assert max(o["agents"] for o in reduced["options"]) == agents - 1


def test_hybrid_search_keeps_state_fixed_as_context_changes(client):
    # Two streams at 192K use 6 GiB of KV plus 2 GiB of state on top of the 8 GiB weights.
    required = (16 * GIB * 6 + 4) // 5
    src = source(client, "spark1", required + 4 * GIB)
    assert src._latest
    response = plan(client, facts=HYBRID)
    assert {o["agents"]: o["context_tokens"] for o in response["options"]} == {1: 256 * K, 2: 192 * K}
    src._latest.mem.available -= 1
    lower = plan(client, facts=HYBRID)
    assert {o["agents"]: o["context_tokens"] for o in lower["options"]} == {1: 256 * K, 2: 184 * K}


def test_tp_needs_live_rails_in_both_directions(client):
    source(client, "spark1", 90 * GIB)
    remote = source(client, "spark2", 90 * GIB)
    assert plan(client, profile=PROFILE)["recommended"]
    sample = remote.latest_sample()
    assert sample
    for interface in sample.net:
        interface.rdma_state = "DOWN"
    assert "RDMA" in plan(client, profile=PROFILE)["issue"]
    assert plan(client, facts=MODEL)["recommended"]["placement"] != "tp2"


def test_tp_splits_only_even_heads_and_replicates_a_single_head(client):
    source(client, "spark1", 80 * GIB)
    source(client, "spark2", 80 * GIB)

    def split(heads):
        return plan(client, facts={**MODEL, "num_kv_heads": heads}, placement="tp2")

    assert split(3)["recommended"] is None
    assert split(1)["tp2_min_bytes"] == split(2)["tp2_min_bytes"] < split(4)["tp2_min_bytes"]


def test_grouped_cache_equivalent_tokens_do_not_imply_linear_scaling(client):
    source(client, "spark1", 110 * GIB)
    profile = {**PROFILE, "ranks": 1, "block_tokens": 1, "whole_windows": True}
    response = plan(client, profile=profile)
    assert [(o["agents"], o["context_tokens"]) for o in response["options"]] == [(1, 256 * K)]
    assert len(plan(client, profile={**profile, "pool_tokens": 2 * 320 * K})["options"]) == 2
    smaller = plan(client, profile={**profile, "pool_tokens": 320 * K - 1})
    assert smaller["recommended"] is None and "full configured window" in smaller["issue"]
    assert len(plan(client, profile={**profile, "whole_windows": False})["options"]) == 2


def test_cache_partitioning_and_slot_caps(client):
    source(client, "spark1", 110 * GIB)
    profile = {
        **PROFILE,
        "ranks": 1,
        "max_sequences": 8,
        "partitions": 2,
        "pool_tokens": 4 * 256 * K,
        "block_tokens": 512,
    }
    response = plan(client, profile=profile)
    windows = {o["agents"]: o["context_tokens"] for o in response["options"]}
    assert windows == {
        1: 256 * K,
        2: 256 * K,
        3: 256 * K,
        4: 256 * K,
        5: 174592,
        6: 174592,
        7: 128 * K,
        8: 128 * K,
    }
    assert "partition" in plan(client, profile={**profile, "pool_tokens": 2 * 128 * K - 1})["issue"]


@pytest.mark.parametrize(
    "problem", ["stale", "offline", "aging", "new_info", "cpu_only", "bad_memory", "collector"]
)
def test_unavailable_budgets_are_never_selected(client, problem):
    src = source(client, "spark1", 110 * GIB)
    assert src.state.info and src._latest
    if problem == "aging":
        src.last_sample_mono = time.monotonic() - 7
    elif problem == "new_info":
        src.got_hello(src.state.info)
    elif problem == "cpu_only":
        src.state.info.gpus = []
    elif problem == "bad_memory":
        src._latest.mem.available = src._latest.mem.total + 1
    elif problem == "collector":
        src._latest.errors["mem"] = "failed"
    else:
        src.state.status = problem
    result = plan_capacity(CapacityRequest.model_validate({"facts": MODEL}), [src], 5)
    assert result.devices[0].budget.kind == "unknown"
    assert not result.options and result.recommended is None
    # The legacy memory calculator also supports CPU-only loads.
    assert single_fit_verdict(client) == ("fits" if problem == "cpu_only" else "unknown")


@pytest.mark.parametrize("problem", ["backend", "gpu0", "gpu*", "absent", "wrong_index", "placeholder"])
def test_unified_memory_needs_a_credible_gpu_reading(client, problem):
    src = source(client, "spark1", 110 * GIB)
    assert src._latest and src.state.info
    if problem == "backend":
        src._latest.errors["gpu"] = "backend failed"
    elif problem in ("gpu0", "gpu*"):
        # NVML advertises a whole-device gap when it cannot open the GPU handle. A gap
        # for a single metric, like the GB10's missing power limit, is harmless.
        src.state.info.unsupported.append(Unsupported(metric=problem, reason="Could not open GPU handle"))
    elif problem == "absent":
        src._latest.gpu.clear()
    elif problem == "wrong_index":
        src._latest.gpu[0].index = 1
    else:
        src._latest.gpu = [GpuSample(index=0)]
    result = plan(client, facts=MODEL)
    assert result["recommended"] is None and not result["options"]
    assert result["devices"][0]["budget"]["kind"] == "unknown" or result["devices"][0]["excluded"]
    assert single_fit_verdict(client) == "unknown"


def test_idle_gpu_reports_zero_usage_and_still_qualifies(client):
    src = source(client, "spark1", 110 * GIB)
    assert src._latest
    src._latest.gpu = [GpuSample(index=0, util=0, shared_used=0)]
    assert plan(client, facts=MODEL)["recommended"]


def test_dedicated_gpu_uses_its_own_vram_not_host_ram(client):
    src = source(client, "ws1", 100 * GIB, discrete=True)
    assert src._latest and src.state.info
    for index, gpu in enumerate(src._latest.gpu):
        total = src.state.info.gpus[index].vram_total
        assert total is not None
        gpu.vram_used = total - (index + 1) * GIB
    result = plan(client, facts=MODEL)
    assert result["devices"][0]["budget"]["bytes"] == 4 * GIB
    assert not result["options"]
    src._latest.gpu[2].vram_used = -1
    assert plan(client, facts=MODEL)["devices"][0]["budget"]["kind"] == "unknown"
