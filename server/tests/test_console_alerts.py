from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

import pytest
from platforms import gb10_without

from sparkline.agent.config import AgentConfig
from sparkline.agent.info import Collectors
from sparkline.agent.sampler import Sampler
from sparkline.common.metrics import flatten
from sparkline.common.schema import AlertRule, ConsoleSettings, Event, ModelServerSample, Problem
from sparkline.console.alerts import DEFAULT_RULES, AlertEngine, fmt_value, validate_rules
from sparkline.console.cluster import Cluster
from sparkline.console.demo import DemoModel
from sparkline.console.demo_fleets import FLEETS
from sparkline.console.hub import Hub
from sparkline.console.store import Store

T0 = 1_791_280_000.0


class Sink:
    def __init__(self):
        self.events: list[Event] = []
        self.resolved: dict[int, float] = {}

    def add(self, ev: Event) -> Event:
        ev = ev.model_copy(update={"id": len(self.events) + 1})
        self.events.append(ev)
        return ev

    def resolve(self, ev: Event, ts: float) -> None:
        self.resolved[ev.id] = ts

    def kinds(self, rule_id: str) -> list[str]:
        return [e.kind for e in self.events if e.rule_id == rule_id]


@pytest.fixture
def eng():
    sink = Sink()
    return AlertEngine(list(DEFAULT_RULES), sink.add, sink.resolve), sink


MODEL = DemoModel("spark2", T0)  # spark2: no scripted thermal episode


def sample(ts: float, temp: float = 60.0, mask: int = 0, rdma: str = "ACTIVE", avail: int | None = None):
    s = MODEL.sample_at(ts)
    s.gpu[0].temp_c = temp
    s.gpu[0].throttle_mask = mask
    s.net[0].rdma_state = rdma
    if avail is not None:
        s.mem.available = avail
    return s


def feed(engine, start: float, seconds: int, **kw) -> float:
    for i in range(seconds):
        engine.evaluate_sample("spark2", sample(start + i, **kw))
    return start + seconds


WS1 = FLEETS["mixed"]["ws1"](T0, 1.0)
WS1_QUIET_T = T0 + 300
COOL = (60.0, 60.0, 60.0, 60.0)


def ws1_sample(ts: float, temps: tuple[float, ...] = COOL, masks: tuple[int, ...] = (0, 0, 0, 0)):
    s = WS1.sample_at(ts)
    for g, temp, mask in zip(s.gpu, temps, masks, strict=True):
        g.temp_c, g.throttle_mask = temp, mask
    return s


def feed_ws1(engine, start: float, seconds: int, info=WS1.info, **kw) -> float:
    for i in range(seconds):
        engine.evaluate_sample("ws1", ws1_sample(start + i, **kw), info)
    return start + seconds


def fired(events: list[Event], kind: str = "alert") -> list[tuple[str | None, str | None, str]]:
    return [(e.rule_id, e.metric, e.title) for e in sorted(events, key=lambda e: e.id) if e.kind == kind]


def test_fires_once_after_for_s_and_recovers_with_hysteresis(eng):
    engine, sink = eng
    t = feed(engine, T0, 10, temp=86.0)  # 0..9 s above 85: not yet 10 s
    assert sink.kinds("gpu_temp_critical") == []
    t = feed(engine, t, 15, temp=86.0)
    fired = [e for e in sink.events if e.rule_id == "gpu_temp_critical"]
    assert len(fired) == 1, "no duplicate while the breach continues"
    ev = fired[0]
    assert ev.severity == "critical" and ev.title == "GPU temperature critical on spark2"
    assert ev.detail == "86 °C for 10 s (threshold 85 °C)" and ev.ts == T0 + 10
    # inside the hysteresis band (85 - 2% = 83.3): still active
    t = feed(engine, t, 5, temp=84.0)
    assert sink.kinds("gpu_temp_critical") == ["alert"]
    t = feed(engine, t, 1, temp=83.0)
    assert sink.kinds("gpu_temp_critical") == ["alert", "recovered"]
    assert sink.resolved[ev.id] == t - 1
    rec = sink.events[-1]
    assert rec.title == "Resolved: GPU temperature critical on spark2"
    assert rec.detail.startswith("Now 83 °C · cleared after") and rec.detail.endswith("was critical")


def test_short_breach_does_not_fire(eng):
    engine, sink = eng
    t = feed(engine, T0, 9, temp=90.0)
    t = feed(engine, t, 1, temp=70.0)
    feed(engine, t, 9, temp=90.0)
    assert sink.kinds("gpu_temp_critical") == []


def test_throttle_rule_and_power_cap_disabled(eng):
    engine, sink = eng
    t = feed(engine, T0, 30, mask=0x4)  # power cap only: default rule is disabled
    assert sink.kinds("gpu_power_cap") == [] and sink.kinds("gpu_throttle") == []
    t = feed(engine, t, 11, mask=0x4 | 0x20)
    ev = next(e for e in sink.events if e.rule_id == "gpu_throttle")
    assert ev.detail == "Thermal limit for 10 s" and ev.severity == "warning"
    feed(engine, t, 1, mask=0x4)
    assert sink.kinds("gpu_throttle") == ["alert", "recovered"]


def test_memory_below_threshold(eng):
    engine, sink = eng
    feed(engine, T0, 31, avail=6 * 2**30)
    ev = next(e for e in sink.events if e.rule_id == "mem_available_low")
    assert ev.detail == "6.0 GiB for 30 s (threshold 8.0 GiB)"


def test_a_memory_collector_that_cannot_start_fires_no_memory_alert(eng, tmp_path):
    engine, sink = eng
    collectors = Collectors(AgentConfig(node_id="spark2"), gb10_without(tmp_path, "/proc/meminfo"))
    sampler = Sampler("spark2", collectors.ordered(), ring_seconds=10)
    for i in range(61):
        engine.evaluate_sample("spark2", sampler.tick().model_copy(update={"ts": T0 + i}))
    assert [e.rule_id for e in sink.events if e.rule_id.startswith("mem_")] == []


def test_per_core_clock_alert_text_carries_units(eng):
    engine, sink = eng
    rule = AlertRule(id="core_clock", name="Core clock", metric="cpu.core1.mhz", threshold=3000, for_s=2)
    engine.set_rules([rule], T0)
    for i, mhz in enumerate([3600, 3600, 3600, 2000]):
        s = sample(T0 + i)
        s.cpu.freq_mhz[1] = mhz
        engine.evaluate_sample("spark2", s)
    fired, recovered = sink.events
    assert fired.detail == "3.60 GHz for 2 s (threshold 3.00 GHz)"
    assert recovered.detail.startswith("Now 2.00 GHz · ")


def test_link_down_only_after_link_was_up(eng):
    engine, sink = eng
    info = MODEL.info
    # spare ports (never up) never alert; rail A goes down after having been ACTIVE
    t = T0
    for i in range(3):
        engine.evaluate_sample("spark2", sample(t + i), info)
    for i in range(3, 10):
        engine.evaluate_sample("spark2", sample(t + i, rdma="DOWN"), info)
    downs = [e for e in sink.events if e.rule_id == "link_down" and e.kind == "alert"]
    assert len(downs) == 1 and downs[0].metric == "enp1s0f1np1" and "RDMA DOWN" in downs[0].detail
    engine.evaluate_sample("spark2", sample(t + 11), info)
    assert sink.kinds("link_down") == ["alert", "recovered"]


def test_link_down_alerts_after_console_restart(eng):
    """A cabled rail (IP/peer in NodeInfo) that is already down when the engine starts still alerts."""
    engine, sink = eng
    for i in range(10):
        engine.evaluate_sample("spark2", sample(T0 + i, rdma="DOWN"), MODEL.info)
    downs = [e for e in sink.events if e.rule_id == "link_down" and e.kind == "alert"]
    assert [e.metric for e in downs] == ["enp1s0f1np1"]  # spare ports (no IP, no peer) stay quiet


def test_node_offline(eng):
    engine, sink = eng
    p = Problem(message="Agent unreachable on spark2", cause="Connection refused at 10.0.0.2:9750", fix="x")
    engine.evaluate_status("spark2", "online", None, T0)
    for i in range(1, 15):  # a restart-length blip (< for_s) does not alert
        engine.evaluate_status("spark2", "offline", p, T0 + i)
    assert sink.kinds("node_offline") == []
    engine.evaluate_status("spark2", "offline", p, T0 + 16)
    assert sink.kinds("node_offline") == ["alert"]
    assert sink.events[0].severity == "critical" and "Connection refused" in sink.events[0].detail
    engine.evaluate_status("spark2", "online", None, T0 + 30)
    assert sink.kinds("node_offline") == ["alert", "recovered"]


def test_changing_a_rule_resolves_its_active_alert(eng):
    engine, sink = eng
    feed(engine, T0, 11, temp=90.0)
    active = next(e for e in sink.events if e.rule_id == "gpu_temp_critical")
    rules = [r for r in engine.rules if r.id != "gpu_temp_critical"]
    engine.set_rules(rules, T0 + 20)
    assert sink.resolved[active.id] == T0 + 20


@pytest.mark.parametrize(
    ("change", "why"),
    [
        (lambda rules: [r for r in rules if r.id != "gpu_temp_critical"], "removed"),
        (lambda rules: edited(rules, "gpu_temp_critical", enabled=False), "changed"),
        (lambda rules: edited(rules, "gpu_temp_critical", threshold=86.0), "changed"),
    ],
)
def test_changing_or_removing_a_rule_records_a_recovery_for_its_active_alert(eng, change, why):
    engine, sink = eng
    feed(engine, T0, 11, temp=90.0)
    engine.set_rules(change(engine.rules), T0 + 20)
    active, recovery = (e for e in sink.events if e.rule_id == "gpu_temp_critical")
    assert (recovery.kind, recovery.severity, recovery.ts) == ("recovered", "info", T0 + 20)
    assert (recovery.node_id, recovery.metric) == (active.node_id, active.metric)
    assert recovery.title == f"Resolved: {active.title}"
    assert recovery.detail == f"Closed because its rule was {why} · was critical"


def test_an_edited_rule_fires_again_after_its_recovery_while_the_condition_holds(eng):
    engine, sink = eng
    t = feed(engine, T0, 11, temp=90.0)
    engine.set_rules(edited(engine.rules, "gpu_temp_critical", threshold=86.0), t)
    feed(engine, t, 11, temp=90.0)
    assert sink.kinds("gpu_temp_critical") == ["alert", "recovered", "alert"]


def test_validate_rules():
    validate_rules(DEFAULT_RULES)
    with pytest.raises(ValueError, match="Duplicate"):
        validate_rules([DEFAULT_RULES[0], DEFAULT_RULES[0]])
    with pytest.raises(ValueError, match="metric and a threshold"):
        validate_rules([AlertRule(id="x", name="x", kind="threshold", metric=None, threshold=1)])
    with pytest.raises(ValueError, match="bitmask"):
        validate_rules([AlertRule(id="x", name="x", kind="throttle", threshold=0)])
    with pytest.raises(ValueError, match="for_s"):
        validate_rules([AlertRule(id="x", name="x", metric="gpu0.util", threshold=1, for_s=-1)])


def test_wildcard_metric(eng):
    engine, sink = eng
    engine.set_rules(
        [AlertRule(id="fs", name="Disk almost full", metric="fs.*.used_pct", threshold=50, for_s=0)], T0
    )
    engine.evaluate_sample("spark2", sample(T0))
    assert [e.metric for e in sink.events] == ["fs.root.used_pct"]  # boot_efi is <1% used


def llm_sample(ts: float, servers: dict[int, dict[str, float]]):
    s = sample(ts)
    s.llm = [
        ModelServerSample(port=port, adapter="prometheus", values={"up": 1, **values}, scraped_ts=ts)
        for port, values in servers.items()
    ]
    return s


def test_llm_alert_is_scoped_by_node_and_port_and_reports_latency_in_ms(eng):
    engine, sink = eng
    rule = AlertRule(
        id="latency",
        name="Slow first token",
        metric="llm.8001.ttft_p95_s",
        threshold=0.75,
        for_s=2,
        nodes=["spark2"],
    )
    engine.set_rules([rule], T0)
    for i in range(3):
        engine.evaluate_sample("spark1", llm_sample(T0 + i, {8001: {"ttft_p95_s": 1.5}}))
        engine.evaluate_sample("spark2", llm_sample(T0 + i, {8000: {"ttft_p95_s": 1.5}}))
    assert sink.events == []
    for i in range(3, 6):
        engine.evaluate_sample("spark2", llm_sample(T0 + i, {8001: {"ttft_p95_s": 0.891}}))
    assert fired(sink.events) == [
        ("latency", "llm.8001.ttft_p95_s", "Slow first token on spark2 · port 8001")
    ]
    assert sink.events[0].value == 0.891
    assert sink.events[0].detail == "891 ms for 2 s (threshold 750 ms)"
    # No first tokens in the window, then a reading within 2% hysteresis, then a measured recovery.
    for i, reading in enumerate([{}, {"ttft_p95_s": 0.74}, {"ttft_p95_s": 0.62}], 6):
        engine.evaluate_sample("spark2", llm_sample(T0 + i, {8001: reading}))
    assert sink.resolved == {1: T0 + 8}
    assert sink.events[1].detail.startswith("Now 620 ms")


def test_llm_all_ports_are_independent_and_any_failure_clears_at_zero(eng):
    engine, sink = eng
    rule = AlertRule(id="failed", name="Failures", metric="llm.*.failures_per_s", threshold=0, for_s=0)
    engine.set_rules([rule], T0)
    high = {"failures_per_s": 0.1}
    good = {"failures_per_s": 0}
    engine.evaluate_sample("spark2", llm_sample(T0, {8000: high, 8080: high}))
    assert fired(sink.events) == [
        ("failed", "llm.8000.failures_per_s", "Failures on spark2 · port 8000"),
        ("failed", "llm.8080.failures_per_s", "Failures on spark2 · port 8080"),
    ]
    assert sink.events[0].detail == "0.1 failures/s (threshold 0 failures/s)"
    engine.evaluate_sample("spark2", llm_sample(T0 + 1, {8000: good}))
    assert sink.resolved == {1: T0 + 1}  # a missing port is not a recovery
    engine.evaluate_sample("spark2", llm_sample(T0 + 2, {8000: high, 8080: good}))
    assert sink.resolved == {1: T0 + 1, 2: T0 + 2}
    assert [ev.metric for ev in sink.events if ev.kind == "alert"].count("llm.8000.failures_per_s") == 2


@pytest.mark.parametrize("monotonic", [True, False])
def test_llm_durations_require_distinct_polls_per_port(eng, monotonic):
    engine, sink = eng
    rule = AlertRule(id="queue", name="Queued", metric="llm.*.waiting", threshold=0, for_s=1)
    engine.set_rules([rule], T0)

    def poll(tick, stamp, waiting):
        s = llm_sample(T0 + tick, {8000: {"waiting": waiting}, 8001: {"waiting": 1}})
        s.llm[0].scraped_ts = T0 + stamp
        engine.evaluate_sample("spark2", s, flat=flatten(s), now_mono=50 + tick if monotonic else None)

    poll(0, 0, 1)
    poll(1, 0, 1)  # same snapshot on 8000, second poll on 8001
    assert [e.metric for e in sink.events] == ["llm.8001.waiting"]
    poll(2, 0.75, 1)  # distinct, but the measurements are only 750 ms apart
    assert len(sink.events) == 1
    poll(3, 2, 1)
    assert sink.events[-1].metric == "llm.8000.waiting" and sink.events[-1].ts == T0 + 2
    poll(4, 2, 0)  # a repeated timestamp cannot resolve the alert either
    assert not sink.resolved
    poll(5, 5.1, 0)  # poll completed during the tick, never date an event in the future
    assert sink.resolved == {2: T0 + 5}


def test_llm_same_poll_can_feed_multiple_rules_and_nodes_and_older_agents_lack_timestamps(eng):
    engine, sink = eng
    rules = [
        AlertRule(id="latency", name="Slow", metric="llm.8000.ttft_p95_s", threshold=1, for_s=0),
        AlertRule(id="queue", name="Queued", metric="llm.8000.waiting", threshold=0, for_s=1),
    ]
    engine.set_rules(rules, T0)
    for i in range(2):
        for node in ("spark1", "spark2"):
            s = llm_sample(T0 + i, {8000: {"waiting": 2, "ttft_p95_s": 1.5}})
            if node == "spark2":
                s.llm[0].scraped_ts = None
            engine.evaluate_sample(node, s)
    assert [(e.rule_id, e.node_id) for e in sink.events] == [
        ("latency", "spark1"),
        ("latency", "spark2"),
        ("queue", "spark1"),
        ("queue", "spark2"),
    ]
    engine.evaluate_sample("spark1", llm_sample(T0 + 2, {9000: {"waiting": 0}}))
    assert engine._llm_scrapes == {"spark1": {"9000": T0 + 2}}
    engine.evaluate_sample("spark1", llm_sample(T0 + 3, {}))
    assert not engine._llm_scrapes


@pytest.mark.parametrize("gap", ["collector", "omitted", "stale"])
def test_cached_llm_poll_cannot_restart_pending_breach_after_a_gap(eng, gap):
    engine, sink = eng
    engine.set_rules([AlertRule(id="queue", name="Queued", metric="llm.*.waiting", threshold=0, for_s=1)], T0)
    queued = {8000: {"waiting": 1}}
    engine.evaluate_sample("spark2", llm_sample(T0, queued))
    if gap in ("collector", "omitted"):
        failed = llm_sample(T0 + 1, queued)
        failed.llm[0].scraped_ts = T0
        if gap == "omitted":
            failed.llm = None
        failed.errors["llm"] = "poll failed"
        engine.evaluate_sample("spark2", failed)
    else:
        engine.evaluate_status("spark2", "stale", None, T0 + 1)
    cached = llm_sample(T0 + 2, queued)
    cached.llm[0].scraped_ts = T0
    engine.evaluate_sample("spark2", cached)
    engine.evaluate_sample("spark2", llm_sample(T0 + 3, queued))
    assert not sink.events
    engine.evaluate_sample("spark2", llm_sample(T0 + 5, queued))
    assert sink.kinds("queue") == ["alert"]


def test_expired_llm_poll_breaks_a_pending_breach(eng):
    engine, sink = eng
    engine.set_rules([AlertRule(id="queue", name="Queued", metric="llm.*.waiting", threshold=0, for_s=1)], T0)
    queued = {8000: {"waiting": 1}}
    engine.evaluate_sample("spark2", llm_sample(T0, queued))
    stale = llm_sample(T0 + 11, queued)
    stale.llm[0].scraped_ts = T0
    engine.evaluate_sample("spark2", stale)
    engine.evaluate_sample("spark2", llm_sample(T0 + 12, queued))
    assert not sink.events
    engine.evaluate_sample("spark2", llm_sample(T0 + 14, queued))
    assert sink.kinds("queue") == ["alert"]


@pytest.mark.parametrize("monotonic", [True, False])
def test_llm_gap_between_ticks_interrupts_only_that_ports_pending_breach(eng, monotonic):
    engine, sink = eng
    engine.set_rules(
        [AlertRule(id="queue", name="Queued", metric="llm.*.waiting", threshold=0, for_s=30)], T0
    )

    def poll(tick, stamp, waiting=1):
        s = llm_sample(T0 + tick, {8000: {"waiting": waiting}, 8001: {"waiting": 1}})
        s.llm[0].scraped_ts = T0 + stamp
        engine.evaluate_sample("spark2", s, flat=flatten(s), now_mono=1000 + tick if monotonic else None)

    for second in range(31):
        poll(second, min(20, second // 2 * 2))
    # At tick 30 the old scrape is exactly 10 s old and still visible. It expires before
    # the next poll at 30.75, even though the console never receives an empty tick.
    poll(31, 30.75)
    assert [(e.ts, e.metric) for e in sink.events] == [(T0 + 30, "llm.8001.waiting")]
    for second in (41, 51, 61):
        poll(second, second - 0.25)
    assert [(e.ts, e.metric) for e in sink.events[1:]] == [(T0 + 60.75, "llm.8000.waiting")]
    poll(73, 73)  # An interruption does not clear an active alert.
    assert not sink.resolved
    poll(85, 85, waiting=0)
    assert sink.resolved == {2: T0 + 85}


def test_gap_between_llm_polls_interrupts_an_adopted_breach(eng):
    engine, sink = eng
    engine.set_rules(
        [AlertRule(id="queue", name="Queued", metric="llm.8000.waiting", threshold=0, for_s=5)], T0
    )
    queued = {8000: {"waiting": 1}}
    for t in (0, 5):
        engine.evaluate_sample("spark2", llm_sample(T0 + t, queued))
    engine = restarted(engine, sink)
    for t in (100, 110.5, 115):
        engine.evaluate_sample("spark2", llm_sample(T0 + t, queued))
    assert not sink.resolved and sink.kinds("queue") == ["alert"]
    engine.evaluate_sample("spark2", llm_sample(T0 + 116, queued))
    assert sink.resolved == {1: T0 + 116}
    assert sink.kinds("queue") == ["alert", "alert"]


def test_out_of_order_llm_polls_cannot_clear_or_repeat_an_alert(eng):
    engine, sink = eng
    engine.set_rules(
        [AlertRule(id="queue", name="Queued", metric="llm.8000.waiting", threshold=0, for_s=0)], T0
    )
    for tick, stamp, waiting in ((0, 0, 1), (2, -1, 0), (3, 0, 1), (4, 4, 0)):
        s = llm_sample(T0 + tick, {8000: {"waiting": waiting}})
        s.llm[0].scraped_ts = T0 + stamp
        engine.evaluate_sample("spark2", s)
    assert sink.kinds("queue") == ["alert", "recovered"]
    assert sink.resolved == {1: T0 + 4}


def test_large_clock_step_back_permits_new_llm_polls_without_negative_duration(eng):
    engine, sink = eng
    engine.set_rules(
        [AlertRule(id="queue", name="Queued", metric="llm.8000.waiting", threshold=0, for_s=2)], T0
    )
    for i, (stamp, waiting) in enumerate(((0, 1), (2, 1), (-30, 0), (-28, 1), (-26, 1))):
        engine.evaluate_sample("spark2", llm_sample(T0 + stamp, {8000: {"waiting": waiting}}), now_mono=2 * i)
    assert sink.kinds("queue") == ["alert", "recovered", "alert"]
    assert sink.resolved[1] == sink.events[1].ts == T0 + 2
    assert sink.events[2].ts == T0 - 26


@pytest.mark.parametrize("gap", ["stale", "offline", "idle", "collector"])
def test_missing_inference_samples_interrupt_pending_and_adopted_breaches(eng, gap):
    engine, sink = eng
    rule = AlertRule(id="queue", name="Queued", metric="llm.*.waiting", threshold=0, for_s=5)
    engine.set_rules([rule], T0)
    for start in (T0, T0 + 100):
        if start != T0:
            engine = restarted(engine, sink)
        queued = {8000: {"waiting": 1}}
        engine.evaluate_sample("spark2", llm_sample(start, queued))
        if gap == "collector":
            # Poller still exposes its last snapshot. It cannot prove a continued breach.
            stale = llm_sample(start + 5, queued)
            stale.errors["llm"] = "poll failed"
            engine.evaluate_sample("spark2", stale)
        elif gap == "idle":
            engine.evaluate_sample("spark2", llm_sample(start + 5, {8000: {}}))
        else:
            engine.evaluate_status("spark2", gap, None, start + 5)
        engine.evaluate_sample("spark2", llm_sample(start + 6, queued))
        assert not sink.resolved
        assert len(sink.events) == (0 if start == T0 else 1)
        engine.evaluate_sample("spark2", llm_sample(start + 11, queued))
        assert sink.events[-1].detail == "1 request for 5 s (threshold 0 requests)"
        assert sink.events[-1].ts == start + 11
    assert sink.resolved == {1: T0 + 111}
    engine.evaluate_sample("spark2", llm_sample(T0 + 112, {8000: {"waiting": 0}}))
    assert sink.kinds("queue") == ["alert", "alert", "recovered"]


def test_values_carry_units_and_throttle_reasons_read_as_a_phrase():
    from sparkline.console.alerts import _sentence, fmt_value

    assert fmt_value("gpu0.power_w", 45.3) == "45.3 W"
    assert fmt_value("gpu0.sm_mhz", 1450) == "1.45 GHz" and fmt_value("gpu0.sm_mhz", 208) == "208 MHz"
    assert fmt_value("net.enp1s0f1np1.rx_bps", 2.5e9 / 8) == "2.5 Gb/s"
    assert fmt_value("disk.nvme0n1.read_bps", 412e6) == "412 MB/s"
    assert fmt_value("gpu0.temp_c", 86.4) == "86 °C"
    assert _sentence(["Thermal limit", "Overheating"]) == "Thermal limit and overheating"
    three = _sentence(["Power cap", "Thermal limit", "Overheating"])
    assert three == "Power cap, thermal limit and overheating"


def test_gpu_memory_values_read_in_gib_like_system_memory():
    gib = 1 << 30
    assert fmt_value("mem.used", 12.5 * gib) == "12.5 GiB"
    assert fmt_value("gpu0.vram_used", 41.3 * gib) == "41.3 GiB"
    assert fmt_value("gpu1.shared_used", 2 * gib) == "2.0 GiB"
    assert fmt_value("gpu.mem_used", 161.5 * gib) == "161.5 GiB"


def test_the_default_temperature_rules_fire_for_gpu_3_alone_on_a_four_gpu_node_and_name_it(eng):
    engine, sink = eng
    t = feed_ws1(engine, WS1_QUIET_T, 31, temps=(60.0, 60.0, 60.0, 86.0))
    assert fired(sink.events) == [
        ("gpu_temp_critical", "gpu3.temp_c", "GPU temperature critical on ws1 · GPU 3"),
        ("gpu_temp_high", "gpu3.temp_c", "GPU temperature high on ws1 · GPU 3"),
    ]
    assert sink.events[0].detail == "86 °C for 10 s (threshold 85 °C)"
    one_gpu_now = WS1.info.model_copy(update={"gpus": WS1.info.gpus[:1]})
    feed_ws1(engine, t, 1, info=one_gpu_now)
    assert fired(sink.events, "recovered") == [
        ("gpu_temp_high", "gpu3.temp_c", "Resolved: GPU temperature high on ws1 · GPU 3"),
        ("gpu_temp_critical", "gpu3.temp_c", "Resolved: GPU temperature critical on ws1 · GPU 3"),
    ]


def test_a_node_that_lists_several_gpus_names_the_gpu_while_a_failed_backend_leaves_one_in_the_sample(eng):
    engine, sink = eng
    for i in range(11):
        s = ws1_sample(WS1_QUIET_T + i, temps=(86.0, 60.0, 60.0, 60.0))
        engine.evaluate_sample("ws1", s.model_copy(update={"gpu": s.gpu[:1]}), WS1.info)
    assert fired(sink.events) == [
        ("gpu_temp_critical", "gpu0.temp_c", "GPU temperature critical on ws1 · GPU 0"),
    ]


def test_two_hot_gpus_give_two_events(eng):
    engine, sink = eng
    feed_ws1(engine, WS1_QUIET_T, 11, temps=(60.0, 88.0, 60.0, 87.0))
    assert fired(sink.events) == [
        ("gpu_temp_critical", "gpu1.temp_c", "GPU temperature critical on ws1 · GPU 1"),
        ("gpu_temp_critical", "gpu3.temp_c", "GPU temperature critical on ws1 · GPU 3"),
    ]


def test_throttle_rules_accept_globs_and_one_with_no_metric_watches_every_gpu(eng):
    engine, sink = eng
    feed_ws1(engine, WS1_QUIET_T, 11, masks=(0, 0, 0x20, 0))
    (ev,) = [e for e in sink.events if e.rule_id == "gpu_throttle"]
    assert (ev.metric, ev.title, ev.detail) == (
        "gpu2.throttle_mask",
        "GPU throttling on ws1 · GPU 2",
        "Thermal limit for 10 s",
    )
    no_metric = AlertRule(id="any", name="Clock limit", kind="throttle", threshold=0x20, for_s=0)
    engine.set_rules([no_metric], WS1_QUIET_T)
    feed_ws1(engine, WS1_QUIET_T + 20, 1, masks=(0x20, 0, 0x20, 0))
    assert fired([e for e in sink.events if e.rule_id == "any"]) == [
        ("any", "gpu0.throttle_mask", "Clock limit on ws1 · GPU 0"),
        ("any", "gpu2.throttle_mask", "Clock limit on ws1 · GPU 2"),
    ]


def test_a_glob_rule_fires_once_for_one_hot_gpu_although_the_node_total_matches_it_too(eng):
    engine, sink = eng
    engine.set_rules(
        [
            AlertRule(id="any_gpu", name="Any GPU hot", metric="gpu*.temp_c", threshold=85, for_s=0),
            AlertRule(id="any_temp", name="Anything hot", metric="*.temp_c", threshold=85, for_s=0),
        ],
        T0,
    )
    feed_ws1(engine, WS1_QUIET_T, 1, temps=(60.0, 60.0, 60.0, 90.0))
    feed(engine, T0, 1, temp=90.0)
    assert fired(sink.events) == [
        ("any_gpu", "gpu3.temp_c", "Any GPU hot on ws1 · GPU 3"),
        ("any_temp", "gpu3.temp_c", "Anything hot on ws1 · GPU 3"),
        ("any_gpu", "gpu0.temp_c", "Any GPU hot on spark2"),
        ("any_temp", "gpu0.temp_c", "Anything hot on spark2"),
    ]


def test_a_rule_naming_the_node_total_fires_on_the_total_and_so_does_a_glob_over_totals_only(eng):
    engine, sink = eng
    engine.set_rules(
        [
            AlertRule(id="total", name="Hottest GPU", metric="gpu.temp_c", threshold=85, for_s=0),
            AlertRule(id="totals", name="Node GPU temperature", metric="gpu.temp*", threshold=85, for_s=0),
        ],
        T0,
    )
    feed_ws1(engine, WS1_QUIET_T, 1, temps=(60.0, 60.0, 60.0, 90.0))
    assert fired(sink.events) == [
        ("total", "gpu.temp_c", "Hottest GPU on ws1"),
        ("totals", "gpu.temp_c", "Node GPU temperature on ws1"),
    ]


@pytest.mark.parametrize("info", [MODEL.info, None], ids=["with node info", "before the hello"])
def test_on_a_one_gpu_node_the_default_gpu_rules_read_exactly_as_before(eng, info):
    engine, sink = eng
    for i in range(11):
        engine.evaluate_sample("spark2", sample(T0 + i, temp=86.0, mask=0x20), info)
    engine.evaluate_sample("spark2", sample(T0 + 11), info)
    events = [e for e in sink.events if e.rule_id and e.rule_id.startswith("gpu_")]
    assert [(e.metric, e.title, e.detail) for e in events] == [
        ("gpu0.temp_c", "GPU temperature critical on spark2", "86 °C for 10 s (threshold 85 °C)"),
        ("gpu0.throttle_mask", "GPU throttling on spark2", "Thermal limit for 10 s"),
        (
            "gpu0.temp_c",
            "Resolved: GPU temperature critical on spark2",
            "Now 60 °C · cleared after 1 s · was critical",
        ),
        (
            "gpu0.throttle_mask",
            "Resolved: GPU throttling on spark2",
            "No longer throttling · cleared after 1 s · was warning",
        ),
    ]


def restarted(engine: AlertEngine, sink: Sink, nodes=("spark2",), rules=None) -> AlertEngine:
    """A new engine that adopts what the old one left open, as a console restart does."""
    left_open = [e for e in sink.events if e.kind == "alert" and e.id not in sink.resolved]
    new = AlertEngine(engine.rules if rules is None else rules, sink.add, sink.resolve)
    new.adopt(left_open, nodes, T0 + 100)
    return new


def test_an_adopted_alert_stays_open_until_a_reading_clears_it(eng):
    engine, sink = eng
    t = feed(engine, T0, 11, temp=90.0)
    engine = restarted(engine, sink)
    assert sink.kinds("gpu_temp_critical") == ["alert"] and sink.resolved == {}
    engine.evaluate_sample("spark2", sample(t, temp=84.0))  # below 85, not below the 2 % margin
    engine.evaluate_sample("ws1", ws1_sample(t, temps=COOL), WS1.info)  # another node says nothing about it
    assert sink.kinds("gpu_temp_critical") == ["alert"] and sink.resolved == {}
    engine.evaluate_sample("spark2", sample(t + 1, temp=60.0))
    alert, recovery = (e for e in sink.events if e.rule_id == "gpu_temp_critical")
    assert (recovery.kind, recovery.title) == ("recovered", f"Resolved: {alert.title}")
    assert recovery.detail == "Now 60 °C · cleared after 2 s · was critical"
    assert sink.resolved == {alert.id: t + 1}
    feed(engine, t + 2, 5, temp=60.0)
    assert sink.kinds("gpu_temp_critical") == ["alert", "recovered"]


def test_an_adopted_alert_that_still_holds_for_for_s_fires_again_with_no_recovery(eng):
    engine, sink = eng
    t = feed(engine, T0, 11, temp=90.0)
    engine = restarted(engine, sink)
    engine.evaluate_sample("spark2", sample(t, temp=84.0))  # below 85, not below the 2 % margin
    t = feed(engine, t + 1, 10, temp=90.0)
    assert sink.kinds("gpu_temp_critical") == ["alert"] and sink.resolved == {}
    engine.evaluate_sample("spark2", sample(t, temp=90.0))
    first, again = (e for e in sink.events if e.rule_id == "gpu_temp_critical")
    assert again.kind == "alert" and sink.resolved == {first.id: t}
    feed(engine, t + 1, 3, temp=60.0)
    assert sink.kinds("gpu_temp_critical") == ["alert", "alert", "recovered"]


def test_an_adopted_alert_whose_breach_ends_before_for_s_recovers(eng):
    engine, sink = eng
    t = feed(engine, T0, 11, temp=90.0)
    engine = restarted(engine, sink)
    t = feed(engine, t, 5, temp=90.0)
    engine.evaluate_sample("spark2", sample(t, temp=60.0))
    assert sink.kinds("gpu_temp_critical") == ["alert", "recovered"]


def test_an_adopted_node_offline_alert_recovers_only_when_the_node_is_online(eng):
    engine, sink = eng
    engine.evaluate_status("spark2", "offline", None, T0)
    engine.evaluate_status("spark2", "offline", None, T0 + 16)
    engine = restarted(engine, sink)
    for i, status in enumerate(("connecting", "offline", "connecting")):
        engine.evaluate_status("spark2", status, None, T0 + 101 + i)
    assert sink.kinds("node_offline") == ["alert"] and sink.resolved == {}
    engine.evaluate_status("spark2", "online", None, T0 + 110)
    assert sink.kinds("node_offline") == ["alert", "recovered"]
    assert sink.events[-1].detail == "spark2 is online · cleared after 94 s · was critical"


def test_an_adopted_node_offline_alert_fires_again_while_the_node_stays_offline(eng):
    engine, sink = eng
    engine.evaluate_status("spark2", "offline", None, T0)
    engine.evaluate_status("spark2", "offline", None, T0 + 16)
    engine = restarted(engine, sink)
    engine.evaluate_status("spark2", "offline", None, T0 + 101)
    engine.evaluate_status("spark2", "offline", None, T0 + 116)
    assert sink.kinds("node_offline") == ["alert", "alert"]
    assert sink.resolved == {sink.events[0].id: T0 + 116}


@pytest.mark.parametrize(
    ("nodes", "change", "why"),
    [
        (
            ("spark2",),
            lambda rules: [r for r in rules if r.id != "gpu_temp_critical"],
            "its rule was removed",
        ),
        (
            ("spark2",),
            lambda rules: edited(rules, "gpu_temp_critical", enabled=False),
            "its rule was changed",
        ),
        (
            ("spark2",),
            lambda rules: edited(rules, "gpu_temp_critical", nodes=["ws1"]),
            "its rule was changed",
        ),
        (("ws1",), lambda rules: rules, "spark2 is no longer monitored"),
    ],
)
def test_an_alert_that_nothing_will_evaluate_after_a_restart_is_closed_with_the_reason(
    eng, nodes, change, why
):
    engine, sink = eng
    feed(engine, T0, 11, temp=90.0)
    restarted(engine, sink, nodes, change(engine.rules))
    alert, recovery = (e for e in sink.events if e.rule_id == "gpu_temp_critical")
    assert (recovery.kind, recovery.ts, recovery.title) == ("recovered", T0 + 100, f"Resolved: {alert.title}")
    assert recovery.detail == f"Closed because {why} · was critical"
    assert sink.resolved == {alert.id: T0 + 100}


def test_changing_a_rule_closes_the_alert_adopted_for_it(eng):
    engine, sink = eng
    feed(engine, T0, 11, temp=90.0)
    engine = restarted(engine, sink)
    engine.set_rules(edited(engine.rules, "gpu_temp_critical", threshold=86.0), T0 + 120)
    assert sink.kinds("gpu_temp_critical") == ["alert", "recovered"]
    assert sink.events[-1].detail == "Closed because its rule was changed · was critical"


GPU0_METRICS = {
    "gpu_temp_high": "gpu0.temp_c",
    "gpu_temp_critical": "gpu0.temp_c",
    "gpu_throttle": "gpu0.throttle_mask",
    "gpu_power_cap": "gpu0.throttle_mask",
}


def saved(tmp_path, rules: list[dict]) -> Cluster:
    store = Store(tmp_path / "console.sqlite")
    store.kv_set("alert_rules", rules)
    return Cluster(store, Hub(), ConsoleSettings())


def test_saved_copies_of_the_gpu0_defaults_load_watching_every_gpu_and_still_fire(tmp_path):
    rules = [{**r.model_dump(), "metric": GPU0_METRICS.get(r.id, r.metric)} for r in DEFAULT_RULES]
    next(r for r in rules if r["id"] == "gpu_temp_high")["threshold"] = 75.0
    cluster = saved(tmp_path, rules)

    loaded = {r.id: r for r in cluster.alerts.rules}
    assert {i: loaded[i].metric for i in GPU0_METRICS} == {
        "gpu_temp_high": "gpu*.temp_c",
        "gpu_temp_critical": "gpu*.temp_c",
        "gpu_throttle": "gpu*.throttle_mask",
        "gpu_power_cap": "gpu*.throttle_mask",
    }
    assert [r.model_dump() for r in cluster.alerts.rules] == [
        {**raw, "metric": loaded[raw["id"]].metric} for raw in rules
    ], "every other field stays as saved"
    for i in range(31):
        cluster.alerts.evaluate_sample("spark2", sample(T0 + i, temp=86.0), MODEL.info)
        cluster.alerts.evaluate_sample(
            "ws1", ws1_sample(WS1_QUIET_T + i, temps=(60.0, 60.0, 60.0, 86.0)), WS1.info
        )
    assert fired(cluster.store.list_events()) == [
        ("gpu_temp_critical", "gpu0.temp_c", "GPU temperature critical on spark2"),
        ("gpu_temp_critical", "gpu3.temp_c", "GPU temperature critical on ws1 · GPU 3"),
        ("gpu_temp_high", "gpu0.temp_c", "GPU temperature high on spark2"),
        ("gpu_temp_high", "gpu3.temp_c", "GPU temperature high on ws1 · GPU 3"),
    ]


def test_a_saved_rule_the_user_pointed_at_gpu0_under_its_own_id_still_watches_gpu_0_only(tmp_path):
    mine = AlertRule(id="gpu0_hot", name="GPU 0 hot", metric="gpu0.temp_c", threshold=85, for_s=0)
    cluster = saved(tmp_path, [mine.model_dump()])
    assert cluster.alerts.rules == [mine]
    cluster.alerts.evaluate_sample("ws1", ws1_sample(WS1_QUIET_T, temps=(60.0, 60.0, 60.0, 90.0)), WS1.info)
    assert cluster.store.list_events() == []
    cluster.alerts.evaluate_sample(
        "ws1", ws1_sample(WS1_QUIET_T + 1, temps=(90.0, 60.0, 60.0, 90.0)), WS1.info
    )
    assert fired(cluster.store.list_events()) == [("gpu0_hot", "gpu0.temp_c", "GPU 0 hot on ws1 · GPU 0")]


def restart(cluster: Cluster) -> Cluster:
    return Cluster(cluster.store, Hub(), ConsoleSettings())


def edited(rules: list[AlertRule], rule_id: str, **fields) -> list[AlertRule]:
    return [r.model_copy(update=fields) if r.id == rule_id else r for r in rules]


def test_a_default_rule_the_user_points_at_gpu_0_still_watches_gpu_0_only_after_restarts(tmp_path):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    mine = edited(
        edited(DEFAULT_RULES, "gpu_temp_high", metric="gpu0.temp_c"),
        "gpu_throttle",
        metric="gpu0.throttle_mask",
    )
    cluster.update_rules(mine)
    cluster = restart(restart(cluster))
    assert cluster.alerts.rules == mine
    for i in range(31):
        s = ws1_sample(WS1_QUIET_T + i, temps=(60.0, 60.0, 60.0, 82.0), masks=(0, 0, 0, 0x20))
        cluster.alerts.evaluate_sample("ws1", s, WS1.info)
    assert fired(cluster.store.list_events()) == []
    for i in range(31, 62):
        s = ws1_sample(WS1_QUIET_T + i, temps=(82.0, 60.0, 60.0, 60.0), masks=(0x20, 0, 0, 0))
        cluster.alerts.evaluate_sample("ws1", s, WS1.info)
    assert fired(cluster.store.list_events()) == [
        ("gpu_throttle", "gpu0.throttle_mask", "GPU throttling on ws1 · GPU 0"),
        ("gpu_temp_high", "gpu0.temp_c", "GPU temperature high on ws1 · GPU 0"),
    ]


def test_defaults_the_user_never_touched_still_watch_every_gpu_after_a_save_and_a_restart(tmp_path):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    mine = edited(DEFAULT_RULES, "mem_pressure", threshold=20.0)
    cluster.update_rules(mine)
    assert restart(cluster).alerts.rules == mine


def test_an_older_console_reads_each_saved_throttle_default_as_a_key_it_can_watch(tmp_path):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    cluster.update_rules(DEFAULT_RULES)
    stored = {r["id"]: r["metric"] for r in cluster.store.kv_get("alert_rules")}
    assert {i: stored[i] for i in GPU0_METRICS} == {
        "gpu_temp_high": "gpu*.temp_c",
        "gpu_temp_critical": "gpu*.temp_c",
        "gpu_throttle": "gpu0.throttle_mask",
        "gpu_power_cap": "gpu0.throttle_mask",
    }
    assert {r.id: r.metric for r in cluster.alerts.rules if r.kind == "throttle"} == {
        "gpu_throttle": "gpu*.throttle_mask",
        "gpu_power_cap": "gpu*.throttle_mask",
    }


def test_rules_an_older_console_saved_after_a_downgrade_keep_this_consoles_choices_and_the_older_edits(
    tmp_path,
):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    cluster.update_rules(edited(DEFAULT_RULES, "gpu_temp_high", metric="gpu0.temp_c"))
    older = cluster.store.kv_get("alert_rules")
    for r in older:
        if r["id"] == "mem_pressure":
            r["threshold"] = 20.0
        if r["id"] == "gpu_temp_critical":
            r["metric"] = "gpu0.temp_c"
    cluster.store.kv_set("alert_rules", older)

    loaded = {r.id: r for r in restart(cluster).alerts.rules}
    assert {i: loaded[i].metric for i in GPU0_METRICS} == {
        "gpu_temp_high": "gpu0.temp_c",
        "gpu_temp_critical": "gpu0.temp_c",
        "gpu_throttle": "gpu*.throttle_mask",
        "gpu_power_cap": "gpu*.throttle_mask",
    }
    assert loaded["mem_pressure"].threshold == 20.0


def started_with_rule_metrics(tmp_path, row: object) -> Cluster:
    store = Store(tmp_path / "console.sqlite")
    store.kv_set(
        "alert_rules", [{**r.model_dump(), "metric": GPU0_METRICS.get(r.id, r.metric)} for r in DEFAULT_RULES]
    )
    store.kv_set("alert_rule_metrics", row)
    return Cluster(store, Hub(), ConsoleSettings())


@pytest.mark.parametrize("row", [["gpu_temp_high", "gpu_throttle"], "gpu_temp_high=gpu0.temp_c", 7])
def test_a_rule_metrics_row_that_is_not_an_object_loads_the_saved_rules_as_if_it_were_absent(tmp_path, row):
    assert started_with_rule_metrics(tmp_path, row).alerts.rules == DEFAULT_RULES


def test_a_rule_metrics_entry_that_is_not_a_metric_loads_its_rule_as_if_it_had_none(tmp_path):
    row = {"gpu_temp_high": 5, "gpu_throttle": ["gpu*.throttle_mask"], "gpu_temp_critical": "gpu0.temp_c"}
    assert started_with_rule_metrics(tmp_path, row).alerts.rules == edited(
        DEFAULT_RULES, "gpu_temp_critical", metric="gpu0.temp_c"
    )


def test_a_rule_save_that_fails_part_way_leaves_the_saved_rules_as_they_were(tmp_path):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    mine = edited(DEFAULT_RULES, "gpu_throttle", metric="gpu0.throttle_mask")
    cluster.update_rules(mine)
    metrics_before = cluster.store.kv_get("alert_rule_metrics")
    cluster.store.db.execute(
        "CREATE TRIGGER disk_full BEFORE INSERT ON kv WHEN NEW.key='alert_rules' "
        "BEGIN SELECT RAISE(ABORT,'disk full'); END"
    )
    with pytest.raises(sqlite3.Error, match="disk full"):
        cluster.update_rules(DEFAULT_RULES)
    assert cluster.store.kv_get("alert_rule_metrics") == metrics_before
    assert restart(cluster).alerts.rules == mine


@pytest.mark.parametrize("key", ["settings", "alert_rules", "alert_rule_metrics", "session_token_fp"])
def test_a_stored_row_that_is_not_json_starts_the_console_as_if_the_row_were_absent(tmp_path, caplog, key):
    store = Store(tmp_path / "console.sqlite")
    store.kv_set("alert_rules", [r.model_dump() for r in DEFAULT_RULES])
    store.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, "{not json"))
    cluster = Cluster(store, Hub(), ConsoleSettings(stale_after_s=7))
    assert cluster.settings == ConsoleSettings(stale_after_s=7)
    assert cluster.alerts.rules == DEFAULT_RULES
    assert store.bind_sessions_to_token("t") is False
    assert f"Ignoring the stored {key!r} row: it is not valid JSON" in caplog.text


@pytest.mark.parametrize(
    ("key", "row"),
    [("settings", {"stale_after_s": "soon"}), ("alert_rules", [{"id": "x"}]), ("alert_rules", 7)],
)
def test_a_stored_row_of_the_wrong_shape_starts_the_console_as_if_the_row_were_absent(
    tmp_path, caplog, key, row
):
    store = Store(tmp_path / "console.sqlite")
    store.kv_set(key, row)
    cluster = Cluster(store, Hub(), ConsoleSettings(stale_after_s=7))
    assert cluster.settings == ConsoleSettings(stale_after_s=7)
    assert cluster.alerts.rules == DEFAULT_RULES
    assert f"Ignoring the stored {key!r} row" in caplog.text


UNREADABLE_ROWS = [
    ("settings", "{not json"),
    ("settings", '{"stale_after_s": "soon"}'),
    ("settings", '["x"]'),
    ("alert_rules", "{not json"),
    ("alert_rules", "7"),
    ("alert_rules", '[{"id": "x"}]'),
    ("alert_rule_metrics", "{not json"),
    ("alert_rule_metrics", '["gpu_temp_high"]'),
    ("alert_rule_metrics", '{"gpu_temp_high": 7, "gpu_temp_critical": "gpu0.temp_c"}'),
]


def stored_text(store: Store, key: str) -> str | None:
    row = store.db.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def side_rows(store: Store, key: str) -> dict[str, str]:
    rows = store.db.execute("SELECT key, value FROM kv").fetchall()
    return {k: v for k, v in rows if k.startswith(f"{key}.unreadable")}


def started_with_text(tmp_path, key: str, text: str) -> Cluster:
    store = Store(tmp_path / "console.sqlite")
    store.kv_set("alert_rules", [r.model_dump() for r in DEFAULT_RULES])
    store.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, text))
    return Cluster(store, Hub(), ConsoleSettings())


@pytest.mark.parametrize(("key", "text"), UNREADABLE_ROWS)
def test_a_stored_row_this_console_cannot_read_is_copied_to_a_side_key_and_the_log_names_it(
    tmp_path, caplog, key, text
):
    cluster = started_with_text(tmp_path, key, text)
    [(side, kept)] = side_rows(cluster.store, key).items()
    assert kept == text
    assert [r.levelname for r in caplog.records if f"{side!r}" in r.getMessage()] == ["WARNING"]


@pytest.mark.parametrize(("key", "text"), UNREADABLE_ROWS)
def test_saves_and_restarts_after_an_unreadable_row_keep_its_text_on_the_side_key(tmp_path, key, text):
    cluster = started_with_text(tmp_path, key, text)
    cluster.update_settings(ConsoleSettings(stale_after_s=9))
    cluster.update_rules(edited(DEFAULT_RULES, "mem_pressure", threshold=20.0))
    cluster = restart(cluster)
    assert stored_text(cluster.store, key) != text
    assert list(side_rows(cluster.store, key).values()) == [text]


def test_each_unreadable_text_keeps_its_own_side_row_after_this_console_saves_over_it(tmp_path):
    first, later = '{"v2": "rules a newer console saved"}', '{"v2": "rules it saved later"}'
    cluster = started_with_text(tmp_path, "alert_rules", first)
    cluster.update_rules(edited(DEFAULT_RULES, "mem_pressure", threshold=20.0))
    cluster.store.db.execute("INSERT OR REPLACE INTO kv VALUES ('alert_rules', ?)", (later,))
    cluster = restart(cluster)
    assert sorted(side_rows(cluster.store, "alert_rules").values()) == sorted([first, later])


def test_the_same_unreadable_text_on_two_starts_keeps_one_side_row(tmp_path):
    started_with_text(tmp_path, "alert_rules", "7")
    cluster = started_with_text(tmp_path, "alert_rules", "7")
    assert list(side_rows(cluster.store, "alert_rules").values()) == ["7"]


def test_rows_this_console_can_read_get_no_side_key_and_no_warning(tmp_path, caplog):
    cluster = Cluster(Store(tmp_path / "console.sqlite"), Hub(), ConsoleSettings())
    cluster.update_settings(ConsoleSettings(stale_after_s=9))
    cluster.update_rules(edited(DEFAULT_RULES, "gpu_temp_high", metric="gpu0.temp_c"))
    cluster = restart(cluster)
    assert cluster.settings == ConsoleSettings(stale_after_s=9)
    assert cluster.store.db.execute("SELECT key FROM kv WHERE key LIKE '%.unreadable%'").fetchall() == []
    assert [r for r in caplog.records if r.levelname == "WARNING"] == []


def test_an_empty_stored_settings_row_starts_the_console_on_its_configured_settings(tmp_path, caplog):
    store = Store(tmp_path / "console.sqlite")
    store.kv_set("settings", {})
    cluster = Cluster(store, Hub(), ConsoleSettings(stale_after_s=7))
    assert cluster.settings == ConsoleSettings(stale_after_s=7)
    assert side_rows(store, "settings") == {}
    assert [r for r in caplog.records if r.levelname == "WARNING"] == []


UNIT_FIXTURE = Path(__file__).parents[2] / "web/src/test/fixtures/flatten.expected.json"
SHOWN_AS = {
    "celsius": {"°C"},
    "gib": {"GiB"},
    "percent": {"%"},
    "watts": {"W"},
    "mhz": {"MHz", "GHz"},
    "mbit_s": {"b/s", "kb/s", "Mb/s", "Gb/s"},
    "mbyte_s": {"MB/s"},
    "kwh": {"kWh"},
    "ms": {"ms"},
    "requests": {"request", "requests"},
    "failures_per_s": {"failures/s"},
    "plain": {""},
}


def test_alert_text_uses_the_rule_editor_unit_for_every_demo_key():
    editor_unit = json.loads(UNIT_FIXTURE.read_text())["unit_for"]
    values: dict[str, float] = {}
    for make in FLEETS["mixed"].values():
        values.update(flatten(make(T0, 1.0).sample_at(T0)))
    assert sorted(values) == sorted(editor_unit), "a demo key is missing from unit_for in the fixture"
    shown = {k: re.sub(r"^-?[\d.e+-]+\s*", "", fmt_value(k, v)) for k, v in values.items()}
    wrong = {k: (shown[k], editor_unit[k]) for k in values if shown[k] not in SHOWN_AS[editor_unit[k]]}
    assert wrong == {}
