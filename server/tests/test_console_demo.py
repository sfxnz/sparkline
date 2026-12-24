from __future__ import annotations

import asyncio
import gc
import ipaddress
import json
import math
import re
import time
import weakref

import pytest
from fastapi.testclient import TestClient
from platforms import AMD_THREADRIPPER

from sparkline.agent.config import AgentConfig
from sparkline.agent.info import Collectors
from sparkline.agent.sources import recorded
from sparkline.common.metrics import (
    BITMASK_KEYS_SUFFIX,
    COUNTER_KEYS_SUFFIX,
    SUM_KEYS_SUFFIX,
    flatten,
)
from sparkline.common.schema import (
    LLM_FIELDS,
    ConsoleSettings,
    HistoryResponse,
    ModelServerSample,
    NodeInfo,
    Sample,
)
from sparkline.common.throttle import POWER_CAP_BIT
from sparkline.console.app import create_app
from sparkline.console.cluster import Cluster
from sparkline.console.config import ConsoleConfig
from sparkline.console.demo import (
    _HISTORY_CACHE,
    FIRST_RUN_CALM_S,
    MAX_HISTORY_BUCKET_CACHE,
    MAX_HISTORY_RESPONSE_CACHE,
    BenchWindow,
    DemoModel,
    DemoSource,
    demo_history,
)
from sparkline.console.demo_fleets import FLEETS
from sparkline.console.demo_workstation import POWER_DROPOUT_S
from sparkline.console.hub import Hub
from sparkline.console.store import Store

T0 = 1_791_280_000.0
THERMAL_BITS = 0x20 | 0x40


def ws1(t0: float = T0):
    return FLEETS["mixed"]["ws1"](t0, 1.0)


def test_demo_samples_and_info_validate_against_schema():
    for node in ("spark1", "spark2", "spark3"):
        m = DemoModel(node, T0)
        NodeInfo.model_validate_json(m.info.model_dump_json())
        for i in range(0, 900, 3):  # covers thermal episode, storage error, stalls
            s = m.sample_at(T0 + i, i, procs=i % 5 == 0)
            assert Sample.model_validate(json.loads(s.model_dump_json())) == s


def test_the_demo_shows_a_model_server_in_each_state_the_panel_renders():
    at = T0 + 60
    [gaps] = DemoModel("spark1", T0).sample_at(at, procs=True).llm
    assert gaps.connect_host == "127.0.0.1"
    assert gaps.models[0].id_shortened is False
    assert gaps.models[0].context_len == gaps.models[0].served_context_tokens == 262_144
    assert gaps.reports == ["gen_tps", "prompt_tps", "running", "waiting"] and gaps.values["up"] == 1
    assert not {"kv_cache_pct", "ttft_p50_s", "failures_per_s"} & set(gaps.values)
    assert (gaps.mem_source, gaps.values["mem_bytes"]) == (
        "process",
        flatten_at("spark1", at)["gpu0.shared_used"],
    )
    assert DemoModel("spark2", T0).sample_at(at).llm == []
    assert ws1().sample_at(at).llm == []

    spark3 = DemoModel("spark3", T0)
    [full] = spark3.sample_at(at).llm
    assert full.connect_host == "127.0.0.1"
    assert full.models[0].id_shortened is False
    assert full.models[0].context_len == full.models[0].served_context_tokens == 40_960
    assert set(full.reports) == set(LLM_FIELDS) - {"up", "mem_bytes"} and full.state == "ready"
    assert set(full.values) >= set(LLM_FIELDS) - {"ttft_p50_s", "ttft_p95_s"}
    assert all(set(spark3.sample_at(T0 + i).llm[0].values) <= set(LLM_FIELDS) for i in range(0, 900, 7))


def test_demo_server_error_rate_is_visible_while_online_and_absent_while_restarting():
    node = DemoModel("spark3", T0)
    for offset, rate in [(0, 0), (129, 0), (130, 0.2), (144, 0.2), (145, 0), (730, 0.2)]:
        assert node.link_state(T0 + offset) == "ok"
        assert flatten(node.sample_at(T0 + offset))["llm.8001.failures_per_s"] == rate
    for offset in (230, 246):
        assert "llm.8001.failures_per_s" not in flatten(node.sample_at(T0 + offset))


@pytest.mark.parametrize(("node", "rank"), [("spark1", 0), ("spark2", 1)])
def test_recipe_memory_is_reserved_once_per_rank_and_only_while_serving(node, rank):
    model = DemoModel(node, T0)
    t, size = T0 + 60, 20 * 2**30
    model.bench_windows.append(BenchWindow(t - 2, t + 2, 0.9))
    baseline = model.sample_at(t, procs=True)
    key = "gpu0.shared_used"
    history = demo_history(model, [key], T0, T0 + 120, 120, now=T0 + 120)
    for _ in range(2):  # a repeated notification must not charge the reservation twice
        model.reserve_recipe("s1", t - 10, size, "demo-models/Duo", rank)
    model.release_recipe("older", t - 5)
    busy = model.sample_at(t, procs=True)
    assert busy.mem.available == baseline.mem.available - size
    assert busy.mem.free + busy.mem.cache == busy.mem.available == busy.mem.total - busy.mem.used
    assert busy.mem.gpu == busy.gpu[0].shared_used == baseline.mem.gpu + size
    assert sum(p.gpu_mem or 0 for p in busy.procs) == busy.mem.gpu
    assert busy.procs[0].gpu_mem == baseline.procs[0].gpu_mem
    assert [p.container for p in busy.procs if p.gpu_mem == size] == [f"sparkline-serve-s1-r{rank}"]
    if rank == 0:
        assert busy.llm[0].values["mem_bytes"] == baseline.llm[0].values["mem_bytes"]
    else:
        assert not busy.llm  # worker holds memory without an endpoint
    live = demo_history(model, [key], T0, T0 + 120, 120, now=T0 + 120)
    model.release_recipe("s1", t + 10)
    model.release_recipe("s1", t + 20)
    after = demo_history(model, [key], T0, T0 + 120, 120, now=T0 + 120)
    assert history != after != live and history != live
    assert model.sample_at(t + 10).mem == DemoModel(node, T0).sample_at(t + 10).mem
    assert model.sample_at(t).mem == busy.mem


def flatten_at(node: str, t: float) -> dict[str, float]:
    return flatten(DemoModel(node, T0).sample_at(t))


def test_the_demo_vllm_server_restarts_every_ten_minutes_and_has_no_rate_on_its_first_poll():
    spark3 = DemoModel("spark3", T0)
    [down] = spark3.sample_at(T0 + 230).llm
    assert (down.state, down.values) == ("down", {"up": 0}) and "stopped listening" in down.problem
    assert flatten_at("spark3", T0 + 230)["llm.8001.up"] == 0
    [back] = spark3.sample_at(T0 + 246).llm
    assert back.state == "ready" and "gen_tps" not in back.values and "running" in back.values
    assert "gen_tps" in spark3.sample_at(T0 + 248).llm[0].values
    assert [spark3.sample_at(T0 + s).llm[0].state for s in (224, 225, 244, 245, 825)] == [
        "ready",
        "down",
        "down",
        "ready",
        "down",
    ]


def test_an_idle_demo_server_has_no_first_token_time_and_a_busy_one_has():
    spark3 = DemoModel("spark3", T0)
    samples = [spark3.sample_at(T0 + 2000 + i * 60).llm[0] for i in range(600)]
    served = [s for s in samples if s.state == "ready" and "gen_tps" in s.values]
    idle = [s for s in served if "ttft_p50_s" not in s.values]
    busy = [s for s in served if "ttft_p50_s" in s.values]
    assert idle and busy
    assert all(s.values["gen_tps"] == 0 and s.values["running"] == 0 for s in idle)
    assert all(s.values["gen_tps"] > 20 and s.values["running"] > 0 for s in busy)
    assert all(s.values["ttft_p95_s"] > s.values["ttft_p50_s"] > 0 for s in busy)


def test_demo_history_carries_the_model_server_series():
    spark3 = DemoModel("spark3", T0)
    h = demo_history(spark3, ["llm.8001.gen_tps", "llm.8001.up"], T0 - 3600, T0, 60, now=T0)
    assert any(v for v in h.series["llm.8001.gen_tps"]) and set(h.series["llm.8001.up"]) == {1.0}


def test_demo_hardware_mirrors_discovery():
    info = DemoModel("spark1", T0).info
    perf = [c.id for c in info.cores if c.kind == "performance"]
    assert perf == [5, 6, 7, 8, 9, 15, 16, 17, 18, 19]
    assert {c.max_mhz for c in info.cores} == {2808.0, 3900.0}
    rails = {n.name: n for n in info.net if n.role == "interconnect" and n.ipv4}
    assert set(rails) == {"enp1s0f1np1", "enP2p1s0f1np1"} and rails["enp1s0f1np1"].rdma_device == "rocep1s0f1"
    assert info.gpus[0].name == "NVIDIA GB10" and info.gpus[0].power_limit_w is None
    assert {s.id for s in info.sensors} >= {"acpitz.6", "nvme.composite", "nvme.sensor_2", "mlx5.3"}
    # same keys the real agent reports on GB10 (checked live on spark1/spark2)
    gpu = {f"gpu0.{k}" for k in ("power_limit_w", "mem_mhz", "fan_pct", "vram_used", "ecc", "pcie_bps")}
    assert {u.metric for u in info.unsupported} == gpu | {"cpu.temp", "fan", "system.power_w"}
    hidden = {n.name for n in info.net if n.role in ("virtual", "wireless")}
    assert hidden == {"docker0", "tailscale0", "wlP9s9"}


def test_demo_interconnects_carry_generic_labels_and_connectx7_model():
    net = DemoModel("spark1", T0).info.net
    ics = [n for n in net if n.role == "interconnect"]
    spare = "Interconnect port (no cable)"
    assert [n.label for n in ics] == ["Interconnect A", "Interconnect B", spare, spare]
    assert {n.nic_model for n in ics} == {"ConnectX-7"}
    assert all(n.nic_model is None for n in net if n.role != "interconnect")


def test_demo_dynamics_and_scripted_episodes():
    m1, m2 = DemoModel("spark1", T0), DemoModel("spark2", T0)
    # all-reduce: spark1 tx on rail A ~= spark2 rx on rail A
    for t in range(0, 600, 37):
        a, b = m1.sample_at(T0 + t), m2.sample_at(T0 + t)
        assert abs(a.net[0].tx_bps - b.net[0].rx_bps) <= 0.002 * a.net[0].tx_bps + 1
    # spark1 thermal episode: hot, sw+hw thermal bits, clocks drop
    hot = m1.sample_at(T0 + 90).gpu[0]
    assert hot.temp_c > 85 and hot.throttle_mask & 0x20 and hot.throttle_mask & 0x40 and hot.sm_mhz < 2000
    # spark2 storage collector error: disk=[] and an error entry; other collectors still report
    s = m2.sample_at(T0 + 245)
    assert s.disk == [] and "storage" in s.errors and s.fs
    # schedules
    m3 = DemoModel("spark3", T0)
    states = [m3.link_state(T0 + x) for x in (10, 155, 180, 215, 305)]
    assert states == ["ok", "stall", "refused", "ok", "stall"]
    assert m2.link_state(T0 + 125) == "stall" and m2.link_state(T0 + 135) == "ok"


def test_demo_history_resolution_and_determinism():
    m = DemoModel("spark1", T0)
    now = T0 + 10
    h = demo_history(m, ["gpu0.util", "gpu0.energy_j"], now - 3600, now, 600, now=now)
    assert h.resolution_s == 10 and 300 <= len(h.ts) <= 361
    assert all(len(v) == len(h.ts) for v in h.series.values())
    month = demo_history(m, ["gpu0.util"], now - 30 * 86400, now, 600, now=now)
    assert month.resolution_s % 60 == 0 and len(month.ts) <= 601
    assert demo_history(m, ["gpu0.util"], now - 3600, now, 60, now=now) == demo_history(
        DemoModel("spark1", T0), ["gpu0.util"], now - 3600, now, 60, now=now
    )
    energy = h.series["gpu0.energy_j"]
    assert all(b >= a for a, b in zip(energy, energy[1:], strict=False))
    assert h.ts[0] % 10 == 5  # stamped at bucket centres, like agent rollups


def test_demo_history_of_every_key_spans_a_storage_collector_error():
    """spark2's disk keys vanish while its storage collector errors; each series still lines up with ts."""
    now = T0 + 3600
    h = demo_history(DemoModel("spark2", T0), None, now - 3600, now, 600, now=now)
    busy = h.series["disk.nvme0n1.busy_pct"]
    assert all(len(v) == len(h.ts) for d in (h.series, h.min, h.max) for v in d.values())
    assert None in busy and busy[-1] is not None


def test_demo_energy_integrates_the_power_series():
    """History energy must agree with the power chart, and differ between nodes with different loads."""
    now = T0 + 10
    inc = {}
    for nid in ("spark1", "spark3"):
        keys = ["gpu0.energy_j", "gpu0.power_w"]
        h = demo_history(DemoModel(nid, T0), keys, now - 6 * 3600, now, 600, now=now)
        e, p = h.series["gpu0.energy_j"], h.series["gpu0.power_w"]
        span = h.ts[-1] - h.ts[0]
        mean_p = sum(x for x in p if x is not None) / len(p)
        inc[nid] = (e[-1] or 0) - (e[0] or 0)
        assert inc[nid] == pytest.approx(mean_p * span, rel=0.03)
    assert abs(inc["spark1"] - inc["spark3"]) > 0.05 * inc["spark1"]


async def test_demo_failure_schedule_drives_stale_and_offline(tmp_path):
    """spark3 at 5x speed: online -> 4 s stall (stale) -> refused (offline + Problem) -> reconnect (online).

    The stall must exceed the 1 Hz agent's interval floor (2 * 1 s + 1 s) to count as stale."""
    store = Store(tmp_path / "c.sqlite")
    cluster = Cluster(store, Hub(), ConsoleSettings(stale_after_s=0.5, offline_after_s=30), demo=True)
    model = DemoModel("spark3", time.time() - 130 / 5, speed=5)  # 20 scenario-s before the stall
    src = DemoSource(model, cluster)
    cluster.add_source(src)
    await cluster.start()
    seen: list[str] = []
    problem = None
    try:
        deadline = time.time() + 45
        while time.time() < deadline:
            st = src.state
            if not seen or seen[-1] != st.status:
                seen.append(st.status)
                if st.status == "offline":
                    problem = st.error
            if seen[-3:] == ["stale", "offline", "online"]:
                break
            await asyncio.sleep(0.05)
    finally:
        await cluster.stop()
    assert seen[-4:] == ["online", "stale", "offline", "online"], seen
    assert problem is not None and problem.message == "Agent unreachable on spark3"
    assert problem.cause == "Connection refused at 198.51.100.61:9750"


def test_demo_gpu_matches_discovery_numbers():
    """GB10 measured: ~30-35 W, SM ~2171 MHz at ~90 % util; idle ~4-5 W at 208 MHz; capping is not routine."""
    for node in ("spark1", "spark2"):
        m = DemoModel(node, T0)
        busy, idle, capped = [], [], 0
        for i in range(0, 3600, 5):
            g = m.sample_at(T0 + i).gpu[0]
            hot = m.thermal(T0 + i) > 0
            capped += bool(g.throttle_mask & 0x4) and not hot
            if hot:
                continue
            if g.util >= 85:
                busy.append(g)
            elif g.util < 5:
                idle.append(g)
        assert busy and capped == 0, node
        assert all(28 <= g.power_w <= 40 and 2100 <= g.sm_mhz <= 2300 for g in busy), node
        assert idle and all(g.power_w <= 8 and g.sm_mhz == 208 and g.throttle_mask == 0 for g in idle), node


def test_the_mixed_fleet_runs_a_four_gpu_workstation_beside_the_dgx_cluster(tmp_path):
    cfg = ConsoleConfig(token="", agent_token="a", web_dist=tmp_path / "missing-dist")
    with TestClient(create_app(cfg, tmp_path / "data", demo=True, fleet="mixed")) as c:
        deadline = time.time() + 10
        while time.time() < deadline:
            nodes = {n["node_id"]: n for n in c.get("/api/v1/cluster").json()["nodes"]}
            if nodes["ws1"]["info"]:
                break
            time.sleep(0.05)
    assert list(nodes) == ["spark1", "spark2", "spark3", "ws1"]
    gpus = nodes["ws1"]["info"]["gpus"]
    assert [g["index"] for g in gpus] == [0, 1, 2, 3]
    assert {g["name"] for g in gpus} == {"NVIDIA RTX 6000 Ada Generation"}
    assert len({g["uuid"] for g in gpus}) == 4


def test_workstation_samples_stay_plausible_over_a_long_span():
    m = ws1()
    gpu = m.info.gpus[0]
    assert gpu.power_limit_w == 300.0 and gpu.temp_shutdown_c is not None and gpu.temp_slowdown_c is not None
    last = [0.0] * 4
    bits = [0] * 4
    unpowered = set()
    for i in range(0, 2 * 3600, 3):
        s = m.sample_at(T0 + i, i, procs=i % 300 == 0)
        if i % 300 == 0:
            assert Sample.model_validate(json.loads(s.model_dump_json())) == s
        assert [g.index for g in s.gpu] == [0, 1, 2, 3] and s.mem.gpu is None
        for g in s.gpu:
            assert 0 <= g.util <= 100
            if g.power_w is None:
                unpowered.add(g.index)
            else:
                assert g.power_w <= gpu.power_limit_w * 1.02, (i, g)
            assert g.temp_c < gpu.temp_shutdown_c, (i, g)
            assert g.energy_j > last[g.index], (i, g)
            last[g.index] = g.energy_j
            bits[g.index] |= g.throttle_mask
    assert bits[3] & THERMAL_BITS == THERMAL_BITS
    assert [b & THERMAL_BITS for b in bits[:3]] == [0, 0, 0]
    assert unpowered == {2}
    hot = m.sample_at(T0 + 115).gpu
    assert hot[3].temp_c > gpu.temp_slowdown_c and hot[3].sm_mhz < min(g.sm_mhz for g in hot[:3]) * 0.75
    assert max(hot[:3], key=lambda g: g.temp_c).index == 2


def test_workstation_gpu_2_loses_its_power_reading_for_20_s_of_every_6_min_and_the_node_total_with_it():
    m = ws1()
    gap = []
    for t in range(2 * 360):
        s = m.sample_at(T0 + t)
        flat = flatten(s)
        unpowered = [g.index for g in s.gpu if g.power_w is None]
        assert s.errors == {} and unpowered in ([], [2]), t
        if unpowered:
            gap.append(t)
            assert "gpu2.power_w" not in flat and "gpu.power_w" not in flat, t
            assert {"gpu2.energy_j", "gpu2.util", "gpu2.temp_c", "gpu.util", "gpu.temp_c"} <= set(flat), t
        else:
            assert flat["gpu.power_w"] == pytest.approx(sum(g.power_w or 0.0 for g in s.gpu)), t
    assert len(gap) == 40 and gap[19] - gap[0] == 19 and [t - 360 for t in gap[20:]] == gap[:20]
    assert gap[0] == POWER_DROPOUT_S[0]
    assert all(m.thermal(T0 + t) == 0 for t in gap), "overlaps GPU 3's thermal episode"
    assert 30 not in {t % 360 for t in gap}, "covers the web fixtures' instant"
    energy = [m.sample_at(T0 + t).gpu[2].energy_j or 0.0 for t in range(gap[0] - 1, gap[19] + 2)]
    assert all(b > a for a, b in zip(energy, energy[1:], strict=False)), "the energy counter runs on"


def test_the_dgx_demo_nodes_never_drop_a_power_reading():
    for node in ("spark1", "spark2", "spark3"):
        m = DemoModel(node, T0)
        for t in range(2 * 360):
            s = m.sample_at(T0 + t)
            assert [g.power_w is not None for g in s.gpu] == [True], (node, t)
            assert flatten(s)["gpu.power_w"] == s.gpu[0].power_w, (node, t)


def test_an_unlimited_workstation_gpu_runs_clear_of_the_full_speed_cut():
    m = ws1()
    top = m.info.gpus[0].sm_mhz_max or 0.0
    samples = [m.sample_at(T0 + i) for i in range(0, 3600, 3)]
    clocks = [g.sm_mhz or 0.0 for s in samples for g in s.gpu if g.throttle_mask == 0]
    # The GPU tab calls a clock at or above 80 % of the maximum "full speed"; stay well clear of that cut.
    assert top > 0 and clocks and min(clocks) >= 0.85 * top


def test_sample_noise_never_flips_a_workstation_gpus_power_cap_for_one_sample():
    m = ws1()
    caps = [[bool(g.throttle_mask & 0x4) for g in m.sample_at(T0 + k).gpu] for k in range(3 * 3600)]
    for i in range(4):
        bits = [row[i] for row in caps]
        assert any(bits) and not all(bits), i
        blips = [k for k in range(1, len(bits) - 1) if bits[k - 1] == bits[k + 1] != bits[k]]
        assert blips == [], (i, blips[:5])


def test_a_workstation_gpus_power_cap_holds_between_its_off_and_on_points(monkeypatch):
    m = ws1()
    t1 = T0 + 1000

    def draw(i: int, t: float, noise: bool = True) -> float:
        return 300.0 if t < t1 else 293.0 if t < t1 + 400 else 285.0

    monkeypatch.setattr(m, "raw_power", draw)

    def capped(t: float) -> bool:
        return bool(next(g for g in m.sample_at(t).gpu if g.index == 0).throttle_mask & POWER_CAP_BIT)

    assert all(capped(t1 + k) for k in range(0, 400, 9))
    assert not capped(t1 + 400)


def _cap_bit(m, t: float) -> bool:
    return bool(next(g for g in m.sample_at(t).gpu if g.index == 0).throttle_mask & POWER_CAP_BIT)


def test_a_workstation_gpus_power_cap_clears_once_10_s_have_passed_since_the_draw_was_last_above_on(
    monkeypatch,
):
    m = ws1()
    t1 = T0 + 1000
    monkeypatch.setattr(m, "raw_power", lambda i, t, noise=True: 299.0 if t < t1 else 280.0)
    last_above = t1 - 1
    assert [_cap_bit(m, last_above + s) for s in (9, 10)] == [True, False]


def test_a_workstation_gpus_power_cap_clears_after_10_min_between_its_points_and_looks_back_no_further(
    monkeypatch,
):
    m = ws1()
    t1 = T0 + 1000
    calls: list[float] = []

    def draw(i: int, t: float, noise: bool = True) -> float:
        calls.append(t)
        return 299.0 if t < t1 else 293.0

    monkeypatch.setattr(m, "raw_power", draw)
    last_above = t1 - 1
    assert [_cap_bit(m, last_above + s) for s in (599, 600)] == [True, False]
    calls.clear()
    assert not m.power_capped(0, t1 + 86400)
    assert len(calls) <= 600


def test_a_workstation_gpu_at_full_draw_before_boot_shows_its_power_cap():
    m = ws1()
    h = demo_history(m, None, T0 - 7 * 86400, T0, 2000, now=T0)
    full_draw_w = 299.6  # more than the 1.2 W of sample noise above the 296.4 W on point
    for i in range(4):
        draw = h.max[f"gpu{i}.power_w"]
        full = [k for k, t in enumerate(h.ts) if t < m.boot and (draw[k] or 0) > full_draw_w]
        assert full, i
        for k in full:
            assert (h.series[f"gpu{i}.power_capped_pct"][k] or 0) > 0, (i, h.ts[k] - m.boot)
            assert int(h.series[f"gpu{i}.throttle_mask"][k] or 0) & POWER_CAP_BIT, (i, h.ts[k] - m.boot)


def test_the_workstation_carries_only_documentation_addresses_and_local_macs():
    docs = [ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")]
    m = ws1()
    for n in m.info.net:
        assert all(any(ipaddress.ip_address(a) in d for d in docs) for a in n.ipv4), n
        first = int(n.mac.split(":")[0], 16)
        assert first & 0x02 and not first & 0x01, n.mac  # locally administered, unicast


def test_every_mixed_fleet_gpu_carries_a_placeholder_uuid():
    uuids = [g.uuid or "" for make in FLEETS["mixed"].values() for g in make(T0, 1.0).info.gpus]
    assert len(set(uuids)) == len(uuids) == 7
    assert all(re.fullmatch(r"GPU-00000000-0000-0000-0000-0000[0-9a-f]{8}", u) for u in uuids), uuids


def test_the_workstation_reports_its_platform_gpu_backend_and_versions_as_an_nvml_agent_does():
    info = ws1().info
    assert info.platform == "linux"
    assert info.versions == {
        "nvidia.Driver": "580.95.05",
        "nvidia.CUDA": "13.0",
        "nvidia.NVML": "13.580.95.05",
    }
    assert {(g.vendor, g.backend) for g in info.gpus} == {("nvidia", "nvml")}


def test_workstation_flattens_to_four_gpus_and_declares_no_rdma():
    m = ws1()
    keys = flatten(m.sample_at(T0, procs=True))
    assert {k.split(".")[0] for k in keys if k.startswith("gpu")} == {"gpu", "gpu0", "gpu1", "gpu2", "gpu3"}
    assert "mem.gpu" not in keys
    assert not [n.name for n in m.info.net if n.rdma_device or n.role == "interconnect"]
    assert {u.metric for u in m.info.unsupported} == {
        "cpu.perf_util",
        "cpu.eff_util",
        "fan",
        "system.power_w",
        "mem.gpu",
        *(f"gpu{i}.shared_used" for i in range(4)),
    }
    assert len(m.info.cores) == 64 and {c.cluster for c in m.info.cores} == {None}
    assert {"temp.k10temp.tctl", "temp.nvme.composite", "temp.nvme1.composite"} <= set(keys)
    procs = m.sample_at(T0, procs=True).procs or []
    assert sorted(p.gpu_mem for p in procs if p.gpu_mem) == pytest.approx([43.4e9] * 4, rel=0.01)


def test_each_workstation_gpu_holds_its_tp_workers_memory_and_a_fixed_reserve_of_its_own_vram():
    m = ws1()
    assert {(g.memory, g.vram_total) for g in m.info.gpus} == {("dedicated", 48 * 2**30)}
    for t in range(0, 3600, 97):
        s = m.sample_at(T0 + t, procs=True)
        workers = {p.cmdline: p.gpu_mem or 0 for p in s.procs or [] if p.name == "VLLM::Worker_TP"}
        reserve = {g.vram_used - workers[f"VLLM::Worker_TP{g.index}"] for g in s.gpu if g.vram_used}
        assert len(reserve) == 1 and 0 < reserve.pop() < 2**30, t
        assert all(g.shared_used is None for g in s.gpu) and s.mem.gpu is None
        assert max(g.vram_used or 0 for g in s.gpu) < 48 * 2**30


def test_the_workstation_reports_its_cpu_as_the_agent_does_on_a_threadripper_pro_7975wx(tmp_path):
    cfg = AgentConfig(node_id="ws1", data_dir=str(tmp_path / "data"))
    agent = Collectors(cfg, recorded(AMD_THREADRIPPER)).node_info(cfg)
    m = ws1()

    def k10temp(info: NodeInfo) -> list:
        return [s for s in info.sensors if s.id.startswith("k10temp.")]

    assert (m.info.cpu_model, m.info.cores) == (agent.cpu_model, agent.cores)
    assert [u for u in m.info.unsupported if u.metric.startswith("cpu.")] == [
        u for u in agent.unsupported if u.metric.startswith("cpu.")
    ]
    assert k10temp(m.info) == k10temp(agent) and k10temp(agent)
    flat = flatten(m.sample_at(T0))
    assert flat["cpu.temp"] == max(v for k, v in flat.items() if k.startswith("temp.k10temp."))


def test_demo_history_works_for_the_workstation():
    m = ws1()
    now = T0 + 600
    keys = ["gpu0.util", "gpu3.temp_c", "gpu3.energy_j"]
    h = demo_history(m, keys, now - 3600, now, 600, now=now)
    assert h.node_id == "ws1" and h.resolution_s == 10 and set(h.series) == set(keys)
    assert all(len(v) == len(h.ts) and None not in v for v in h.series.values())
    energy = h.series["gpu3.energy_j"]
    assert all(b > a for a, b in zip(energy, energy[1:], strict=False))


class _Collect:
    def __init__(self) -> None:
        self.samples: list[Sample] = []

    def on_hello(self, src) -> None:
        pass

    def on_sample(self, src, s: Sample) -> None:
        self.samples.append(s)

    def on_status(self, src, old) -> None:
        pass


@pytest.mark.parametrize(
    ("node", "scenario_s", "speed", "samples"),
    [("spark1", 0, 1.0, 8), ("ws1", 0, 1.0, 8), ("ws1", POWER_DROPOUT_S[0] - 10, 50.0, 40)],
    ids=["spark1", "ws1", "ws1 into GPU 2's power dropout"],
)
async def test_the_live_energy_counter_of_every_gpu_integrates_its_power(node, scenario_s, speed, samples):
    listener = _Collect()
    src = DemoSource(FLEETS["mixed"][node](time.time() - scenario_s / speed, speed), listener)
    src.interval = 0.01
    task = asyncio.create_task(src.session())
    try:
        while len(listener.samples) < samples:
            await asyncio.sleep(0.01)
    finally:
        task.cancel()
    first, rest = listener.samples[0], listener.samples[1:]
    for i, g in enumerate(first.gpu):
        power, integral = g.power_w, 0.0
        for s in rest:
            power = s.gpu[i].power_w if s.gpu[i].power_w is not None else power
            assert power is not None
            integral += power * 0.01
        gained = rest[-1].gpu[i].energy_j - g.energy_j
        assert gained > 0 and gained == pytest.approx(integral, abs=0.2), i
    if scenario_s:
        assert any(s.gpu[2].power_w is None for s in rest), "no sample fell inside the dropout"


def test_the_first_run_demo_brings_up_two_nodes_in_turn_and_the_last_after_it_stops_refusing(tmp_path):
    """At 10x: hellos at 0.2 s and 0.7 s, the last node refused until 4.1 s and found by the next try, which
    for a node that has never answered is at most 5 s later. A first sample follows by 1 s."""
    cfg = ConsoleConfig(web_dist=tmp_path / "x")
    t0 = time.time()
    with TestClient(create_app(cfg, tmp_path / "data", demo=True, demo_speed=10, demo_first_run=True)) as c:
        rules = c.get("/api/v1/alerts/rules").json()
        at_once = [{**r, "for_s": 0} if r["id"] == "node_offline" else r for r in rules]
        assert c.put("/api/v1/alerts/rules", json=at_once).status_code == 200
        live: dict[str, float] = {}
        refused = None
        while len(live) < 3 and time.time() < t0 + 30:
            for n in c.get("/api/v1/cluster").json()["nodes"]:
                if n["first_seen"] is not None:
                    live.setdefault(n["node_id"], n["first_seen"] - t0)
                elif n["status"] == "offline":
                    refused = n
            time.sleep(0.05)
        assert list(live) == ["spark1", "spark2", "spark3"], live
        assert 1.2 <= live["spark1"] <= live["spark2"] < 5.1 <= live["spark3"] < 11, live
        assert live["spark2"] >= 1.7, live
        assert refused is not None and refused["node_id"] == "spark3"
        assert refused["error"]["cause"].startswith("Connection refused at ")
        assert c.get("/api/v1/events", params={"node": "spark3"}).json() == []


def test_the_first_run_demo_starts_with_no_benchmark_history_and_no_events(tmp_path):
    """A new install has no past, whatever an earlier demo left in the same data directory."""
    cfg = ConsoleConfig(web_dist=tmp_path / "x")
    with TestClient(create_app(cfg, tmp_path / "data", demo=True)) as c:
        assert c.get("/api/v1/bench/runs").json(), "the ordinary demo seeds benchmark runs"
        assert c.get("/api/v1/events").json(), "the ordinary demo seeds an event"
    with TestClient(create_app(cfg, tmp_path / "data", demo=True, demo_first_run=True)) as c:
        assert c.get("/api/v1/bench/runs").json() == []
        assert c.get("/api/v1/events").json() == []


@pytest.mark.parametrize("fleet", ["dgx", "mixed"])
def test_the_first_run_demo_holds_every_scripted_failure_back_until_well_after_the_last_node(tmp_path, fleet):
    """The last node is live by 47 s. The first failure the ordinary demo scripts is at 60 s (spark1's thermal
    episode); in a first run it is 4 min later, and the others follow in their usual order."""
    cfg = ConsoleConfig(web_dist=tmp_path / "x")
    app = create_app(cfg, tmp_path / "data", demo=True, fleet=fleet, demo_first_run=True)
    models = {nid: src.model for nid, src in app.state.cluster.sources.items()}
    t0 = models["spark1"].t0

    def failing(t: float) -> list[str]:
        out = [f"{nid} {m.link_state(t)}" for nid, m in models.items() if m.link_state(t) != "ok"]
        out += [f"{nid} hot" for nid, m in models.items() if m.thermal(t) > 0]
        if models["spark2"].storage_error(t):
            out.append("spark2 storage")
        out += [
            f"{nid} server down"
            for nid, m in models.items()
            for server in m.sample_at(t).llm or []
            if server.state == "down"
        ]
        return out

    quiet_until = FIRST_RUN_CALM_S + 60
    assert quiet_until >= 47 + 240
    assert [(s, failing(t0 + s)) for s in range(0, int(quiet_until)) if failing(t0 + s)] == []
    assert "spark1 hot" in failing(t0 + FIRST_RUN_CALM_S + 60 + 20)
    assert "spark2 stall" in failing(t0 + FIRST_RUN_CALM_S + 124)
    assert "spark3 refused" in failing(t0 + FIRST_RUN_CALM_S + 60 + 115)
    plain = DemoModel("spark1", t0)
    assert plain.thermal(t0 + 80) > 0 and plain.scen(t0 + 80) == 80 and plain.scen(t0 - 500) == -500
    assert models["spark1"].scen(t0 - 500) == -500


def _uncached_demo_history(
    model, keys: list[str] | None, t_from: float, t_to: float, points: int, now: float
) -> HistoryResponse:
    t_to = min(t_to, now)
    t_from = max(t_from, now - 30 * 86400)
    base = 10 if t_from >= now - 7 * 86400 else 60
    res = max(base, math.ceil(max(t_to - t_from, 0) / max(points, 1) / base) * base)
    ts: list[float] = []
    series: dict[str, list[float | None]] = {}
    mins: dict[str, list[float | None]] = {}
    maxs: dict[str, list[float | None]] = {}
    want = set(keys) if keys else None
    b = math.floor(t_from / res) * res
    while b <= t_to - res and len(ts) < 5000:
        subs = [flatten(model.sample_at(b + res * f)) for f in (0.15, 0.5, 0.85)]
        idx = len(ts)
        ts.append(float(b + res / 2))
        for k in want if want is not None else subs[1].keys():
            vals = [s[k] for s in subs if k in s]
            for d in (series, mins, maxs):
                v = d.setdefault(k, [])
                v.extend([None] * (idx + 1 - len(v)))
            if not vals:
                continue
            if k.endswith(COUNTER_KEYS_SUFFIX):
                avg = vals[-1]
            elif k.endswith(BITMASK_KEYS_SUFFIX):
                avg = float(int(vals[0]) | int(vals[1 % len(vals)]) | int(vals[-1]))
            elif k.endswith(SUM_KEYS_SUFFIX):
                avg = sum(vals) / len(vals) * res
            else:
                avg = sum(vals) / len(vals)
            series[k][idx], mins[k][idx], maxs[k][idx] = avg, min(vals), max(vals)
        b += res
    for d in (series, mins, maxs):
        for v in d.values():
            v.extend([None] * (len(ts) - len(v)))
    return HistoryResponse(node_id=model.node_id, resolution_s=res, ts=ts, series=series, min=mins, max=maxs)


def test_demo_history_cache_matches_uncached_bit_for_bit():
    now = T0 + 3600
    cases = [
        (DemoModel("spark1", T0), DemoModel("spark1", T0), ["gpu0.energy_j"], now - 75000, now, 600),
        (DemoModel("spark1", T0), DemoModel("spark1", T0), None, now - 1800, now, 120),
        (DemoModel("spark2", T0), DemoModel("spark2", T0), None, T0, T0 + 1800, 120),
        (
            DemoModel("spark2", T0),
            DemoModel("spark2", T0),
            ["disk.nvme0n1.busy_pct", "gpu0.util", "gpu0.fan_pct"],
            T0,
            T0 + 1800,
            120,
        ),
        (ws1(), ws1(), ["gpu0.energy_j", "gpu2.energy_j"], now - 75000, now, 600),
        (ws1(), ws1(), ["gpu2.power_w", "gpu.power_w", "gpu2.energy_j"], T0, T0 + 1200, 120),
        (ws1(), ws1(), None, T0, T0 + 1200, 120),
    ]
    for cached_m, ref_m, keys, t_from, t_to, points in cases:
        cold = demo_history(cached_m, keys, t_from, t_to, points, now=t_to)
        warm = demo_history(cached_m, keys, t_from, t_to, points, now=t_to)
        ref = _uncached_demo_history(ref_m, keys, t_from, t_to, points, now=t_to)
        assert cold == ref
        assert warm == ref


def test_demo_history_cache_reuses_buckets_on_sliding_window_and_response_hits(monkeypatch):
    m = DemoModel("spark1", T0)
    now = T0 + 75000
    # 1) Energy fast-path: warm response hit does 0 evaluations; sliding by +res computes only 1 new bucket.
    energy_calls = 0
    orig_energy = m.gpu_energy_j

    def spy_energy(index: int, t: float) -> float | None:
        nonlocal energy_calls
        energy_calls += 1
        return orig_energy(index, t)

    monkeypatch.setattr(m, "gpu_energy_j", spy_energy)
    h1 = demo_history(m, ["gpu0.energy_j"], now - 75000, now, 600, now=now)
    res = h1.resolution_s
    assert energy_calls == len(h1.ts) * 3

    energy_calls = 0
    h1_again = demo_history(m, ["gpu0.energy_j"], now - 75000, now, 600, now=now)
    assert h1_again == h1 and energy_calls == 0

    energy_calls = 0
    h2 = demo_history(m, ["gpu0.energy_j"], now - 75000, now + res, 600, now=now + res)
    assert h2.resolution_s == res and len(h2.ts) == len(h1.ts) + 1
    assert energy_calls == 3  # only the 1 new bucket (3 sub-samples)
    assert h2 == _uncached_demo_history(
        DemoModel("spark1", T0), ["gpu0.energy_j"], now - 75000, now + res, 600, now=now + res
    )

    # 2) Full-bucket path: warm response hit does 0 sample_at calls; sliding by +res computes 1 new bucket.
    m2 = DemoModel("spark1", T0)
    sample_calls = 0
    orig_sample = DemoModel.sample_at

    def spy_sample(self: DemoModel, t: float, seq: int = 0, procs: bool = False) -> Sample:
        nonlocal sample_calls
        if self is m2:
            sample_calls += 1
        return orig_sample(self, t, seq, procs)

    monkeypatch.setattr(DemoModel, "sample_at", spy_sample)
    f1 = demo_history(m2, ["gpu0.util"], now - 3600, now, 120, now=now)
    f_res = f1.resolution_s
    assert sample_calls == len(f1.ts) * 3

    sample_calls = 0
    assert demo_history(m2, ["gpu0.util"], now - 3600, now, 120, now=now) == f1
    assert sample_calls == 0

    # Different key set over the same buckets reuses the cached buckets with 0 new sample_at calls.
    sample_calls = 0
    f_other = demo_history(m2, ["cpu.util"], now - 3600, now, 120, now=now)
    assert sample_calls == 0
    assert f_other == _uncached_demo_history(
        DemoModel("spark1", T0), ["cpu.util"], now - 3600, now, 120, now=now
    )

    sample_calls = 0
    f2 = demo_history(m2, ["gpu0.util"], now - 3600 + f_res, now + f_res, 120, now=now + f_res)
    assert sample_calls == 3
    assert f2 == _uncached_demo_history(
        DemoModel("spark1", T0), ["gpu0.util"], now - 3600 + f_res, now + f_res, 120, now=now + f_res
    )


def test_demo_history_cache_isolates_models_and_invalidates_on_mutable_state():
    now = T0 + 1800
    m1 = DemoModel("spark1", T0)
    m2 = DemoModel("spark3", T0)
    h1 = demo_history(m1, ["gpu0.util"], T0, now, 60, now=now)
    h2 = demo_history(m2, ["gpu0.util"], T0, now, 60, now=now)
    assert h1.node_id == "spark1" and h2.node_id == "spark3" and h1.series != h2.series

    # Mutating bench_windows invalidates cache.
    m1.bench_windows.append(BenchWindow(T0, now, 1.0))
    h1_bench = demo_history(m1, ["gpu0.util"], T0, now, 60, now=now)
    ref_bench = DemoModel("spark1", T0)
    ref_bench.bench_windows.append(BenchWindow(T0, now, 1.0))
    assert h1_bench == _uncached_demo_history(ref_bench, ["gpu0.util"], T0, now, 60, now=now)
    assert h1_bench != h1

    # Mutating disk_windows invalidates cache.
    hd_before = demo_history(m1, ["disk.nvme0n1.read_bps"], T0, now, 60, now=now)
    m1.disk_windows.append([T0, now, 1e9, 0.0])
    hd_after = demo_history(m1, ["disk.nvme0n1.read_bps"], T0, now, 60, now=now)
    assert hd_after != hd_before

    # Mutating serving invalidates cache.
    hs_before = demo_history(m1, ["llm.8099.up"], T0, now, 60, now=now)
    assert all(v is None for v in hs_before.series["llm.8099.up"])
    m1.serving.append(
        ModelServerSample(
            port=8099,
            adapter="prometheus",
            software="vLLM",
            prefix="vllm:",
            values={"up": 1.0},
            started_ts=T0,
            scraped_ts=T0,
        )
    )
    hs_after = demo_history(m1, ["llm.8099.up"], T0, now, 60, now=now)
    assert all(v == 1.0 for v in hs_after.series["llm.8099.up"])

    # Mutating calm_s invalidates cache.
    hc_before = demo_history(m1, ["gpu0.temp_c"], T0, T0 + 300, 30, now=T0 + 300)
    m1.calm_s = FIRST_RUN_CALM_S
    hc_after = demo_history(m1, ["gpu0.temp_c"], T0, T0 + 300, 30, now=T0 + 300)
    assert hc_after != hc_before


def test_demo_history_cache_is_bounded_and_gc_friendly():
    m = DemoModel("spark1", T0)
    ref = weakref.ref(m)
    now = T0 + 30 * 86400
    # Exceed MAX_HISTORY_RESPONSE_CACHE distinct responses.
    for i in range(MAX_HISTORY_RESPONSE_CACHE + 12):
        t_end = T0 + 1000 + i * 10
        demo_history(m, ["gpu0.energy_j"], t_end - 30, t_end, 3, now=t_end)
    cache = _HISTORY_CACHE[m]
    assert len(cache.responses) == MAX_HISTORY_RESPONSE_CACHE

    # Exceed MAX_HISTORY_BUCKET_CACHE energy buckets.
    demo_history(m, ["gpu0.energy_j"], now - 25000, now, 2500, now=now)
    assert len(cache.energy_buckets) == MAX_HISTORY_BUCKET_CACHE

    # Dropping the model releases its WeakKeyDictionary cache entry.
    del cache, m
    gc.collect()
    assert ref() is None
