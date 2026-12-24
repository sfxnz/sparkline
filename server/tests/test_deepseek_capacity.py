"""Packed FP8 cache and live two-rank placement for the explicit DeepSeek 1214 text launch."""

import pytest
from test_coding_capacity import AUTH, GIB, MODEL, PATH, PROFILE, K, plan, source
from test_coding_capacity import client as client  # noqa: F401 - shared TestClient fixture

from sparkline.console.deepseek import PROFILES, pages

LAUNCH = {"model": "sfxnz/DeepSeek-V4.1-Flash-1214-EXL3", "engine": "vllm-e23-1214"}

# Frozen startup equivalents at 500,000, and the exact one-to-eight-agent page boundaries.
# Each rank has its own copy of the pool. The normalized startup figure is not a token budget.
WINDOWS = {
    "6g-8192": [500000, 500000, 500000, 500000, 430575, 311279, 226031, 162159],
    "6g-4096": [500000, 500000, 500000, 500000, 500000, 452207, 366959, 303087],
    "5g-4096": [500000, 500000, 500000, 500000, 452207, 352751, 281711, 228463],
    "4g-4096": [500000, 500000, 500000, 452207, 332911, 253295, 196527, 153903],
}
# Configuration -> (rank memory before OS, equivalents, balanced agent count, rounded window).
EXPECTED = {
    "6g-8192": (116 * GIB, 2_278_965, 7, 220 * K),
    "6g-4096": (115 * GIB + GIB // 2, 2_777_314, 8, 256 * K),
    "5g-4096": (114 * GIB + GIB // 2, 2_314_421, 7, 256 * K),
    "4g-4096": (113 * GIB + GIB // 2, 1_851_529, 6, 247 * K),
}


def _launch(client, mode="auto", **kw):
    return plan(client, launch={**LAUNCH, "configuration": mode}, **kw)


def _projections(data):
    group = data["launch_options"]
    assert len(group) == 4
    rows = {r["configuration"]: r for r in group}
    assert rows.keys() == WINDOWS.keys()
    return rows


def test_packed_page_boundaries_and_null_page():
    # 64-token blocks, paired 128-token blocks, then saturation of sliding-window groups.
    checkpoints = [1, 64, 65, 128, 129, 8384, 8385, 16576, 16577, 131072, 262144, 500000]
    assert [pages(n, 4096) for n in checkpoints] == [
        50,
        50,
        94,
        94,
        141,
        5965,
        5966,
        6285,
        6286,
        10756,
        15876,
        25170,
    ]
    assert [pages(n, 8192) for n in checkpoints] == [
        50,
        50,
        94,
        94,
        141,
        5965,
        6009,
        11789,
        11790,
        16260,
        21380,
        30674,
    ]
    for profile in PROFILES:
        assert profile.window(profile.rank_bytes - 1, 1) == 0
        assert profile.window(profile.rank_bytes, 0) == profile.window(profile.rank_bytes, 17) == 0
        for n, window in enumerate(WINDOWS[profile.configuration], 1):
            assert profile.window(profile.rank_bytes, n) == window
            # Keep one global null block and 17 speculative positions per active stream.
            pool = profile.cache_bytes // 46_080
            assert 1 + n * pages(min(500000, window + 17), profile.prefill_tokens) <= pool
            if window < 500000:
                assert 1 + n * pages(window + 18, profile.prefill_tokens) > pool


def test_exact_page_budget_keeps_one_null_page_for_the_entire_pool():
    profile = next(p for p in PROFILES if p.configuration == "6g-4096")
    for n in (1, 8, 16):
        # 10,756 pages hold a 128K stream inclusive of 17 speculative token positions.
        boundary = (n * 10756 + 1) * 46_080
        exact = profile.model_copy(update={"cache_bytes": boundary})
        short = profile.model_copy(update={"cache_bytes": boundary - 1})
        assert exact.window(profile.rank_bytes, n) == 128 * K - 17
        assert short.window(profile.rank_bytes, n) < 128 * K - 17


@pytest.mark.parametrize(
    "change",
    [
        {"facts": MODEL},
        {"profile": PROFILE},
        {"recipe_min_bytes": GIB},
        {"placement": "single"},
        {"placement": "replicas"},
        {"launch": {"model": LAUNCH["model"]}},
        {"launch": {**LAUNCH, "model": "DeepSeek-V4.1-Flash-EXL3"}},
        {"launch": {**LAUNCH, "engine": "vllm"}},
        {"launch": {**LAUNCH, "configuration": "8g-4096"}},
        {"launch": {**LAUNCH, "scheduler_slots": 8}},
        {"launch": {**LAUNCH, "scheduler_slots": "4"}},
        {"launch": {**LAUNCH, "cache_bytes": 8 * GIB}},
    ],
)
def test_launch_requires_exact_model_and_engine_and_its_own_sizing_mode(client, change):
    response = client.post(PATH, json={"launch": LAUNCH} | change, headers=AUTH)
    assert response.status_code == 422


def test_model_facts_and_fixed_profiles_do_not_imply_a_launch(client):
    for data in (plan(client, facts=MODEL), plan(client, profile=PROFILE)):
        assert data["launch_options"] is None and data["selected_configuration"] is None


def test_auto_considers_every_projection_but_only_recommends_the_winning_configuration(client):
    source(client, "spark1", 120 * GIB)
    source(client, "spark2", 120 * GIB)
    data = plan(client, launch=LAUNCH)
    assert data["context_limit"] == 500000
    assert data["kv_bytes_per_token"] is None and data["single_min_bytes"] is None
    for name, row in _projections(data).items():
        assert row["fits_memory"] and row["short_bytes"] == 0
        assert row["windows"] == WINDOWS[name]
        assert (
            row["rank_bytes"],
            row["equivalent_at_limit"],
            row["agents"],
            row["context_tokens"],
        ) == EXPECTED[name]
    assert data["selected_configuration"] == "6g-4096"
    assert data["tp2_min_bytes"] == EXPECTED["6g-4096"][0]
    assert len(data["options"]) == 8
    assert all(o["placement"] == "tp2" and o["context_tokens"] == 256 * K for o in data["options"])
    best = data["recommended"]
    assert (best["agents"], best["input_tokens"]) == (8, 248 * K)
    assert [(a["node_id"], a["agents"], a["spare_bytes"]) for a in best["allocations"]] == [
        ("spark1", 8, GIB // 2),
        ("spark2", 8, GIB // 2),
    ]
    assert client.get("/api/v1/bench/runs", headers=AUTH).json() == []


@pytest.mark.parametrize("mode", list(EXPECTED))
def test_explicit_configuration_is_pinned_even_one_byte_short_on_one_rank(client, mode):
    rank, _, agents, window = EXPECTED[mode]
    source(client, "spark1", 120 * GIB)
    other = source(client, "spark2", rank + 4 * GIB)
    ready = _launch(client, mode, placement="tp2")
    assert ready["selected_configuration"] == mode
    assert ready["tp2_min_bytes"] == rank
    best = ready["recommended"]
    assert (best["agents"], best["context_tokens"]) == (agents, window)
    assert [a["required_bytes"] for a in best["allocations"]] == [rank, rank]
    assert best["allocations"][1]["spare_bytes"] == 0
    assert other._latest
    other._latest.mem.available -= 1
    blocked = _launch(client, mode)
    assert blocked["selected_configuration"] == mode
    assert blocked["recommended"] is None and blocked["issue"] and not blocked["options"]
    row = _projections(blocked)[mode]
    assert row["short_bytes"] == 1 and not row["fits_memory"]
    assert (row["agents"], row["context_tokens"]) == (agents, window)


def test_auto_moves_to_smaller_launch_or_reports_shortfall_on_the_weaker_rank(client):
    source(client, "spark1", 120 * GIB)
    other = source(client, "spark2", 118 * GIB + GIB // 2)
    assert other._latest
    assert _launch(client)["selected_configuration"] == "5g-4096"
    other._latest.mem.available -= 1
    assert _launch(client)["selected_configuration"] == "4g-4096"
    other._latest.mem.available = 115 * GIB
    data = _launch(client)
    assert data["selected_configuration"] == "4g-4096"
    assert data["recommended"] is None and not data["options"]
    for mode, row in _projections(data).items():
        assert row["short_bytes"] == EXPECTED[mode][0] - 111 * GIB
        assert not row["fits_memory"]


def test_choose_the_best_reciprocal_pair_and_reconsider_when_reserved(client):
    head = source(client, "spark1", 120 * GIB)
    source(client, "spark2", 115 * GIB)
    alternative = source(client, "spark3", 120 * GIB)
    assert head.state.info and alternative.state.info and alternative._latest
    # Rail A leads to spark2. Connect rail B to spark3, which has room for the larger cache.
    next(port for port in head.state.info.net if port.rail == "B").peer = "spark3"
    remote = next(port for port in alternative.state.info.net if port.rail == "B")
    remote.peer = "spark1"
    remote.ipv4 = ["192.0.2.3"]
    link = next(n for n in alternative._latest.net if n.name == remote.name)
    link.up = True
    link.rdma_state = "ACTIVE"
    data = _launch(client)
    assert {r["node_id"] for r in data["recommended"]["allocations"]} == {"spark1", "spark3"}
    assert all(row["short_bytes"] == 0 for row in _projections(data).values())
    client.app.state.bench.workload.reserve_bench("running", "llm-inference", ["spark3"])
    reduced = _launch(client)
    assert reduced["recommended"] is None
    assert _projections(reduced)["4g-4096"]["short_bytes"] == 5 * GIB // 2


@pytest.mark.parametrize(
    "problem", ["nonreciprocal", "link_down", "busy", "unselected", "offline", "gpu_error", "same_gpu"]
)
def test_no_eligible_pair_means_no_memory_shortfall_claim(client, problem):
    head = source(client, "spark1", 120 * GIB)
    other = source(client, "spark2", 120 * GIB)
    source(client, "spark3", 120 * GIB)  # idle, but not linked
    assert other.state.info and other._latest
    selected = ["spark1", "spark2", "spark3"]
    if problem == "nonreciprocal":
        for port in other.state.info.net:
            port.peer = None
    elif problem == "link_down":
        for port_sample in other._latest.net:
            port_sample.rdma_state = "DOWN"
    elif problem == "busy":
        client.app.state.serve.workload.set_serve("active", "Another model", "serving", ["spark2"])
    elif problem == "unselected":
        selected.remove("spark2")
    elif problem == "gpu_error":
        other._latest.errors["gpu"] = "NVML read failed"
        other._latest.gpu.clear()
    elif problem == "same_gpu":
        assert head.state.info and head.state.info.gpus[0].uuid
        other.state.info.gpus[0].uuid = head.state.info.gpus[0].uuid
    else:
        other.state.status = "offline"
    data = _launch(client, "6g-4096", node_ids=selected)
    assert data["selected_configuration"] == "6g-4096"
    assert data["recommended"] is None and data["issue"] and not data["options"]
    assert all(not r["fits_memory"] and r["short_bytes"] is None for r in _projections(data).values())


def test_launch_does_not_use_a_gpu_reserved_under_a_different_node_name(client):
    source(client, "spark1", 120 * GIB)
    # Register the alias before the connected name. After release, keep the real RDMA pair.
    alias = source(client, "spark3", 120 * GIB)
    peer = source(client, "spark2", 120 * GIB)
    assert peer.state.info and alias.state.info and peer.state.info.gpus[0].uuid
    alias.state.info.gpus[0].uuid = peer.state.info.gpus[0].uuid
    workload = client.app.state.bench.workload
    workload.reserve_bench("busy", "llm-inference", ["spark3"])
    data = _launch(client, node_ids=["spark1", "spark2"])
    assert data["recommended"] is None and not data["options"]
    assert all(row["short_bytes"] is None for row in _projections(data).values())
    workload.release_bench("busy")
    restored = _launch(client)["recommended"]
    assert restored["agents"] == 8
    assert {rank["node_id"] for rank in restored["allocations"]} == {"spark1", "spark2"}


def test_custom_targets_honor_the_exact_minimum_and_window_cap(client):
    source(client, "spark1", 120 * GIB)
    source(client, "spark2", 120 * GIB)
    custom = _launch(client, "6g-4096", max_agents=3, goal_context=305731, reply_tokens=12 * K)
    best = custom["recommended"]
    assert (best["agents"], best["input_tokens"]) == (3, 305731 - 12 * K)
    assert _projections(custom)["6g-4096"]["windows"] == WINDOWS["6g-4096"]
    # Four configurations meet the reduced target. Prefer the one with the most memory left.
    assert _launch(client, max_agents=3, goal_context=305731)["selected_configuration"] == "4g-4096"
    for minimum, allowed in ((303087, 8), (303088, 7)):
        response = _launch(client, "6g-4096", min_context=minimum, goal_context=500000)
        assert max(o["agents"] for o in response["options"]) == allowed
        assert all(minimum <= o["context_tokens"] <= 500000 for o in response["options"])
    capped = _launch(client, max_agents=3, goal_context=525000)
    assert capped["recommended"]["context_tokens"] == 500000
    above = _launch(client, min_context=500001, goal_context=525000)
    assert above["issue"] and not above["options"] and above["recommended"] is None
    assert all(r["agents"] is None and r["context_tokens"] is None for r in _projections(above).values())


def test_four_slot_recipe_keeps_scheduler_ceiling_even_when_cache_could_fit_more(client):
    source(client, "spark1", 121 * GIB)
    source(client, "spark2", 120 * GIB)
    launch = {**LAUNCH, "configuration": "6g-8192", "scheduler_slots": 4}
    data = plan(client, launch=launch)
    assert data["selected_configuration"] == "6g-8192"
    assert data["recommended"]["agents"] == 4
    assert data["recommended"]["context_tokens"] == 256 * K
    assert [o["agents"] for o in data["options"]] == [4, 3, 2, 1]
    for mode, row in _projections(data).items():
        assert row["scheduler_slots"] == 4
        assert row["windows"] == WINDOWS[mode][:4] + [0] * 4
        assert row["rank_bytes"] == EXPECTED[mode][0]
        assert row["agents"] == 4
    assert plan(client, launch=LAUNCH)["recommended"]["agents"] == 8
