"""Regression and unit tests for Track B3 console core hardening and state machines."""

from __future__ import annotations

import asyncio
import ipaddress
import shlex
import subprocess
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import TypeAdapter, ValidationError

from sparkline.common.netutil import is_cloud_metadata, is_private
from sparkline.common.recipe import HfRepoId
from sparkline.common.ring import SampleRing
from sparkline.common.schema import (
    AlertRule,
    BenchCreate,
    BenchStartRequest,
    ConsoleSettings,
    CpuSample,
    Event,
    LoadedModel,
    MemSample,
    ModelServerSample,
    NodeState,
    Sample,
)
from sparkline.console import egress, fit, prometheus
from sparkline.console import hub as hub_mod
from sparkline.console import nodes as nodes_mod
from sparkline.console.alerts import AlertEngine, _Active, _Adopted, _Pending, validate_rules
from sparkline.console.app import create_app
from sparkline.console.cluster import Cluster
from sparkline.console.config import ConsoleConfig, NodeConfig
from sparkline.console.http_client import AgentHttpClient, AgentHttpError
from sparkline.console.hub import Client, ClientState, Hub
from sparkline.console.nodes import ConnPhase, NodeSource
from sparkline.console.notify import Message, Notifier, NotifyConfig, WorkerState, _discord
from sparkline.console.recipes import MAX_ETAGS, MAX_GATED, MAX_MANIFESTS, GitHubCatalog, _lru_put
from sparkline.console.store import Store

REPO = Path(__file__).resolve().parents[2]


def _sample(ts: float, node_id: str = "n1", llm: list[ModelServerSample] | None = None) -> Sample:
    return Sample(
        node_id=node_id,
        ts=ts,
        seq=1,
        interval_ms=1000,
        gpu=[],
        mem=MemSample(
            total=1000,
            available=500,
            used=500,
            free=400,
            anon=200,
            cache=100,
            shmem=0,
            kernel=100,
            other=100,
            swap_total=0,
            swap_used=0,
        ),
        cpu=CpuSample(
            util=10.0,
            per_core=[10.0],
            freq_mhz=[2000.0],
            load1=0.5,
            load5=0.5,
            load15=0.5,
        ),
        net=[],
        disk=[],
        fs=[],
        temps=[],
        llm=llm,
    )


# ---------------------------------------------------------------------------
# 1. Common schemas, netutil, recipe, SampleRing
# ---------------------------------------------------------------------------


def test_schema_rejects_inf_and_nan() -> None:
    with pytest.raises(ValidationError):
        ConsoleSettings.model_validate_json('{"stale_after_s": 1e309}')
    with pytest.raises(ValidationError):
        ConsoleSettings(stale_after_s=float("nan"))
    with pytest.raises(ValidationError):
        AlertRule.model_validate_json(
            '{"id":"r1","metric":"cpu.util","op":">","threshold":1e309,"for_s":5,"severity":"warning"}'
        )
    with pytest.raises(ValidationError):
        AlertRule(id="r1", metric="cpu.util", op=">", threshold=float("inf"), for_s=5, severity="warning")
    with pytest.raises(ValidationError):
        BenchCreate(
            name="b",
            suite="microbench",
            nodes=["n1"],
            params={"x": 1},
            wall_s=float("inf"),
        )
    with pytest.raises(ValidationError):
        BenchStartRequest(
            run_id="r",
            suite="microbench",
            params={},
            wall_s=float("nan"),
        )


def test_cloud_metadata_ips_excluded_from_private() -> None:
    for ip_str in ("169.254.169.254", "::ffff:169.254.169.254", "fd00:ec2::254"):
        assert is_cloud_metadata(ipaddress.ip_address(ip_str)) is True
        assert is_private(ip_str) is False
    # Regular link-local and RFC1918 LAN addresses remain private.
    assert is_cloud_metadata(ipaddress.ip_address("169.254.1.1")) is False
    assert is_private("169.254.1.1") is True
    assert is_private("192.168.1.10") is True


def test_hf_repo_id_rejects_dotdot_and_overlong_segments() -> None:
    adapter = TypeAdapter(HfRepoId)
    assert adapter.validate_python("Qwen/Qwen2.5-7B-Instruct") == "Qwen/Qwen2.5-7B-Instruct"
    with pytest.raises(ValidationError):
        adapter.validate_python("org/bad..name")
    with pytest.raises(ValidationError):
        adapter.validate_python("o" * 97 + "/model")
    with pytest.raises(ValidationError):
        adapter.validate_python("org/" + "m" * 97)


def test_sample_ring_latest_since_append_flat_and_clock_stepback() -> None:
    ring = SampleRing(seconds=60.0, max_rows=10)
    assert ring.latest() is None
    assert ring.since(0.0) == []

    ring.append_flat(100.0, {"a": 1.0, "b": 2.0})
    ring.append_flat(101.0, {"a": 3.0, "b": 4.0})
    ring.append_flat(102.0, {"a": 5.0, "b": 6.0})

    latest = ring.latest()
    assert latest is not None and latest[0] == 102.0 and latest[1]["a"] == 5.0

    # Tail-only scan
    rows = ring.since(101.0, keys={"a"})
    assert [(ts, dict(f)) for ts, f in rows] == [(101.0, {"a": 3.0}), (102.0, {"a": 5.0})]
    assert ring.since(200.0) == []

    # Out-of-order clock step-back triggers safe full scan
    ring.append_flat(100.5, {"a": 2.5})
    assert ring._out_of_order is True
    got = [ts for ts, _ in ring.since(100.5)]
    assert got == [101.0, 102.0, 100.5]

    ring.clear()
    assert ring._out_of_order is False
    assert ring.latest() is None


# ---------------------------------------------------------------------------
# 2. AgentHttpClient
# ---------------------------------------------------------------------------


class _NullListener:
    def on_hello(self, src: NodeSource) -> None: ...
    def on_sample(self, src: NodeSource, s: Sample) -> None: ...
    def on_status(self, src: NodeSource, old: NodeState) -> None: ...


async def test_agent_http_client_auth_and_error_translation() -> None:
    seen_headers: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen_headers.append(req.headers.get("Authorization", ""))
        if req.url.path == "/ok":
            return httpx.Response(200, json={"ok": True})
        if req.url.path == "/auth":
            return httpx.Response(401, json={"detail": "bad token"})
        if req.url.path == "/down":
            raise httpx.ConnectError("refused", request=req)
        return httpx.Response(
            500,
            json={"problem": {"message": "agent exploded", "cause": "boom", "fix": "check agent logs"}},
        )

    raw = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    client = AgentHttpClient(agent_token="secret-tok", client=raw)
    src = NodeSource("n1", "http://127.0.0.1:9750", _NullListener())
    try:
        r = await client.request(src, "GET", "/ok")
        assert r.status_code == 200
        assert seen_headers[-1] == "Bearer secret-tok"

        with pytest.raises(AgentHttpError) as exc_auth:
            await client.request(src, "GET", "/auth")
        assert exc_auth.value.status == 502

        with pytest.raises(AgentHttpError) as exc_down:
            await client.request(src, "GET", "/down")
        assert exc_down.value.status == 503

        r500 = await client.request(src, "GET", "/err")
        err = client.bad_response(src.node_id, "read history", r500)
        assert err.status == 502
        assert err.problem.message == "agent exploded"
    finally:
        await raw.aclose()


# ---------------------------------------------------------------------------
# 3. Store hardening (busy_timeout, indexes, allow_nan=False, column whitelist)
# ---------------------------------------------------------------------------


def test_store_indexes_busy_timeout_nan_and_whitelist(tmp_path: Path) -> None:
    store = Store(tmp_path / "console.sqlite")
    try:
        timeout = store.db.execute("PRAGMA busy_timeout").fetchone()[0]
        indexes = {
            row[0] for row in store.db.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
        }
        assert timeout >= 5000
        assert {
            "sessions_expires",
            "events_open_alerts",
            "events_node_ts",
            "events_severity_ts",
        } <= indexes

        with pytest.raises(ValueError):
            store.kv_set("bad", {"x": float("nan")})
        with pytest.raises(ValueError):
            store.kv_set_atomically({"bad": {"x": float("inf")}})

        ev = store.add_event(
            Event(
                id=0,
                ts=10.0,
                kind="alert",
                node_id="n1",
                severity="warning",
                rule_id="r1",
                title="t",
                detail="d",
            )
        )
        assert ev.id is not None
        store.update_event(ev.id, acked=1)
        with pytest.raises(ValueError, match="cannot update event columns"):
            store.update_event(ev.id, title="injected")
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 4. Egress hardening (cloud metadata block + bounded DNS semaphore)
# ---------------------------------------------------------------------------


async def test_egress_refuses_cloud_metadata_and_bounds_dns_slots(monkeypatch: pytest.MonkeyPatch) -> None:
    for ip_str in ("169.254.169.254", "::ffff:169.254.169.254", "fd00:ec2::254"):
        ip = ipaddress.ip_address(ip_str)
        assert egress.address_allowed("http", ip) is False
        assert egress.address_allowed("https", ip) is False

    # Exhausting _dns_slots prevents spawning another thread until a slot frees.
    sem = egress.threading.Semaphore(0)
    monkeypatch.setattr(egress, "_dns_slots", sem)
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.1):
            await egress._getaddrinfo("example.com", 443)


# ---------------------------------------------------------------------------
# 5. Hub explicit ClientState and send_text timeout
# ---------------------------------------------------------------------------


class _HangingWS:
    def __init__(self) -> None:
        self.sent: list[str] = []
        self.started = asyncio.Event()

    async def send_text(self, text: str) -> None:
        self.sent.append(text)
        self.started.set()
        await asyncio.Future()


async def test_hub_client_state_kick_and_send_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    hub = Hub()
    ws_dummy = _HangingWS()
    c = Client(ws=ws_dummy)
    assert c.state is ClientState.OPEN
    hub.add(c)
    c.put('{"type":"sample"}', droppable=True)
    assert len(c.samples) == 1

    c.kick()
    assert c.state is ClientState.CLOSING
    assert c.close_code == 1008
    assert len(c.samples) == 0
    # put() short-circuits when CLOSING
    c.put('{"type":"event"}', droppable=False)
    assert len(c.priority) == 0

    hub.remove(c)
    assert c.state is ClientState.CLOSED

    # Stalled send_text times out cleanly and closes client
    monkeypatch.setattr(hub_mod, "SEND_TIMEOUT_S", 0.05)
    ws = _HangingWS()
    c2 = Client(ws=ws)
    c2.put('{"type":"ping"}', droppable=False)
    await c2.pump()
    assert c2.timed_out is True
    assert c2.state is ClientState.CLOSED
    assert len(c2.priority) == 0


# ---------------------------------------------------------------------------
# 6. NodeSource explicit ConnPhase, retry_now on silent open stream, single flatten
# ---------------------------------------------------------------------------


async def test_retry_now_on_open_silent_stream_reconnects_immediately(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempts = 0
    first_entered = asyncio.Event()
    second_entered = asyncio.Event()
    sleep_timeouts: list[float] = []

    class SilentThenFast(NodeSource):
        async def session(self) -> None:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                self.connected_at = time.time()
                self.connected_mono = time.monotonic()
                self.conn_phase = ConnPhase.AWAITING_SAMPLE
                first_entered.set()
                await asyncio.Future()  # hangs silently until cancelled by retry_now()
            else:
                second_entered.set()
                await asyncio.Future()

    orig_wait_for = asyncio.wait_for

    async def spy_wait_for(coro: Any, timeout: float) -> Any:
        sleep_timeouts.append(timeout)
        return await orig_wait_for(coro, timeout)

    monkeypatch.setattr(asyncio, "wait_for", spy_wait_for)
    src = SilentThenFast("n1", "http://127.0.0.1:9750", _NullListener())
    task = asyncio.create_task(src.run())
    try:
        await orig_wait_for(first_entered.wait(), timeout=2.0)
        src.retry_now()
        await orig_wait_for(second_entered.wait(), timeout=2.0)
        assert attempts == 2
        assert src._attempt == 0
        assert sleep_timeouts == []  # did NOT sleep backoff
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


def test_single_flatten_per_sample_and_monotonic_watchdog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = Store(tmp_path / "c.sqlite")
    try:
        cluster = Cluster(store, Hub(), ConsoleSettings(stale_after_s=5.0))
        src = NodeSource("n1", "http://127.0.0.1:9750", cluster)
        cluster.sources["n1"] = src

        call_count = 0
        orig_flatten = nodes_mod.flatten

        def counting_flatten(s: Sample) -> dict[str, float]:
            nonlocal call_count
            call_count += 1
            return orig_flatten(s)

        monkeypatch.setattr(nodes_mod, "flatten", counting_flatten)
        mono = 1000.0
        monkeypatch.setattr(time, "monotonic", lambda: mono)
        monkeypatch.setattr(time, "time", lambda: 5000.0)
        src.connected_at = 5000.0
        src.connected_mono = mono

        src.got_sample(_sample(5000.0))
        assert call_count == 1
        assert src.conn_phase is ConnPhase.ONLINE
        assert src.state.status == "online"

        # Wall clock jumps backward by 1 hour (NTP step); monotonic only moved +2s -> still online!
        mono = 1002.0
        cluster._check(src, now=1400.0, now_mono=mono)
        assert src.state.status == "online"

        # Monotonic moves past stale_after_s (5s) -> transitions to stale
        mono = 1006.0
        cluster._check(src, now=1404.0, now_mono=mono)
        assert src.state.status == "stale"
        assert src.conn_phase is ConnPhase.STALE
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 7. AlertEngine state pruning, duplicate adopt, finite validation
# ---------------------------------------------------------------------------


def test_alert_engine_prunes_idle_and_resolves_duplicate_adopted_rows(tmp_path: Path) -> None:
    store = Store(tmp_path / "a.sqlite")
    try:
        # Duplicate open rows for the same (node, rule, metric)
        e1 = store.add_event(
            Event(
                id=0,
                ts=10.0,
                kind="alert",
                node_id="n1",
                severity="warning",
                rule_id="r1",
                metric="cpu.util",
                title="old",
                detail="d",
            )
        )
        e2 = store.add_event(
            Event(
                id=0,
                ts=20.0,
                kind="alert",
                node_id="n1",
                severity="warning",
                rule_id="r1",
                metric="cpu.util",
                title="new",
                detail="d",
            )
        )
        assert e1.id is not None and e2.id is not None

        rules = [
            AlertRule(
                id="r1", name="CPU high", metric="cpu.util", op=">", threshold=80, for_s=0, severity="warning"
            ),
            AlertRule(
                id="r_wild",
                name="Disk full",
                metric="disk.*.used_pct",
                op=">",
                threshold=90,
                for_s=5,
                severity="warning",
            ),
        ]
        eng = AlertEngine(
            rules,
            add=store.add_event,
            resolve=lambda ev, ts: store.update_event(ev.id, resolved_ts=ts),
        )
        eng.adopt(store.open_alerts(), {"n1"}, now=30.0)
        # Older duplicate was automatically resolved; newer one adopted.
        open_alerts = store.open_alerts()
        assert [a.id for a in open_alerts] == [e2.id]
        assert isinstance(eng._st[("r1", "n1", "cpu.util")], _Adopted)
        ev1 = store.get_event(e1.id)
        assert ev1 is not None and ev1.resolved_ts is not None

        # Wildcard ephemeral key enters _Pending, then recovers -> pruned from _st
        eng.evaluate_sample("n1", _sample(100.0), flat={"disk.nvme9.used_pct": 95.0}, now_mono=100.0)
        assert isinstance(eng._st[("r_wild", "n1", "disk.nvme9.used_pct")], _Pending)
        eng.evaluate_sample("n1", _sample(101.0), flat={"disk.nvme9.used_pct": 50.0}, now_mono=101.0)
        assert ("r_wild", "n1", "disk.nvme9.used_pct") not in eng._st

        # Active alert triggers then recovers -> pruned from _st
        eng.evaluate_sample("n1", _sample(102.0), flat={"disk.nvme9.used_pct": 95.0}, now_mono=102.0)
        eng.evaluate_sample("n1", _sample(108.0), flat={"disk.nvme9.used_pct": 96.0}, now_mono=108.0)
        assert isinstance(eng._st[("r_wild", "n1", "disk.nvme9.used_pct")], _Active)
        eng.evaluate_sample("n1", _sample(110.0), flat={"disk.nvme9.used_pct": 10.0}, now_mono=110.0)
        assert ("r_wild", "n1", "disk.nvme9.used_pct") not in eng._st

        # validate_rules rejects non-finite numbers cleanly
        bad = AlertRule.model_construct(
            id="x", metric="cpu.util", op=">", threshold=float("inf"), for_s=0.0, severity="warning"
        )
        with pytest.raises(ValueError, match="finite"):
            validate_rules([bad])
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 8. Notifier WorkerState and Discord test_text escaping
# ---------------------------------------------------------------------------


def test_notifier_discord_escapes_test_text_and_worker_state() -> None:
    msg = Message(test_text="Sparkline test — `chan_1` *ops*")
    payload = _discord(msg, 100.0)
    assert payload["content"] == "**Sparkline test**\n" + r"Sparkline test — \`chan\_1\` \*ops\*"

    ch = NotifyConfig.model_validate(
        {"name": "ops", "kind": "slack", "url": "https://hooks.slack.com/services/T/B/X"}
    )
    notifier = Notifier([ch])
    assert notifier._workers["ops"].state is WorkerState.IDLE


# ---------------------------------------------------------------------------
# 9. fit.py InvalidURL handling, recipes partial failure + LRU, prometheus dedup
# ---------------------------------------------------------------------------


async def test_fit_malformed_redirect_returns_lookup_failure_not_500() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"Location": "http://[invalid-ipv6"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        res = await fit.fetch_facts(http, "Qwen/Qwen2.5-7B-Instruct")
    assert isinstance(res, fit.LookupFailure)
    assert "redirected" in res.problem.message


async def test_recipes_partial_failure_does_not_abort_refresh_and_lru_bounds() -> None:
    d: OrderedDict[str, int] = OrderedDict()
    for i in range(MAX_ETAGS + 10):
        _lru_put(d, f"k{i}", i, MAX_ETAGS)
    assert len(d) == MAX_ETAGS
    assert "k0" not in d

    repo_a = "Qwen/Qwen2.5-7B-Instruct"
    manifest_a = (
        "schema = 1\n"
        'name = "Qwen 2.5"\n'
        'summary = "Test recipe"\n'
        "nodes = 1\n"
        'software = "vllm"\n'
        f'models = ["{repo_a}"]\n'
        "port = 8000\n"
        'image = "vllm/vllm-openai:latest"\n'
        'command = ["vllm", "serve"]\n'
    )
    repos_json = [
        {
            "name": "recipe-a",
            "default_branch": "main",
            "fork": False,
            "archived": False,
            "pushed_at": "2026-01-01T00:00:00Z",
            "html_url": "https://github.com/testowner/recipe-a",
        },
        {
            "name": "recipe-b",
            "default_branch": "main",
            "fork": False,
            "archived": False,
            "pushed_at": "2026-01-01T00:00:00Z",
            "html_url": "https://github.com/testowner/recipe-b",
        },
    ]

    def handler(req: httpx.Request) -> httpx.Response:
        url = str(req.url)
        if "/users/testowner/repos" in url:
            return httpx.Response(200, json=repos_json)
        if "/testowner/recipe-a/" in url and url.endswith("/sparkline.toml"):
            return httpx.Response(200, text=manifest_a)
        if "/testowner/recipe-b/" in url and url.endswith("/sparkline.toml"):
            return httpx.Response(503, text="upstream hiccup")
        if "huggingface.co" in url:
            return httpx.Response(200, json={"gated": False})
        return httpx.Response(404)

    cat = GitHubCatalog("testowner", transport=httpx.MockTransport(handler))
    try:
        view = await cat.view()
        assert view.problem is None
        assert len(view.recipes) == 1
        assert view.recipes[0].repo == "recipe-a"
        assert MAX_MANIFESTS >= 512 and MAX_GATED >= 512
    finally:
        await cat.close()


def test_prometheus_deduplicates_server_models() -> None:
    node_state = NodeState(node_id="n1", url="http://127.0.0.1:9750", status="online", since=100.0)
    sample = _sample(
        100.0,
        node_id="n1",
        llm=[
            ModelServerSample(
                port=8000,
                adapter="prometheus",
                software="vLLM",
                version="0.8",
                models=[
                    LoadedModel(name="Qwen/Qwen2.5-7B"),
                    LoadedModel(name="Qwen/Qwen2.5-7B"),
                    LoadedModel(name="other"),
                ],
                values={"up": 1.0},
            )
        ],
    )
    text = prometheus.render([node_state], [sample])
    model_lines = [line for line in text.splitlines() if line.startswith("sparkline_model_server_info{")]
    assert len(model_lines) == 2
    assert sum('model="Qwen/Qwen2.5-7B"' in line for line in model_lines) == 1


# ---------------------------------------------------------------------------
# 10. Console API hardening (1e309 -> 422, login rate limit, config extra=forbid)
# ---------------------------------------------------------------------------


def test_api_rejects_1e309_and_successful_logins_do_not_exhaust_rate_limit(tmp_path: Path) -> None:
    cfg = ConsoleConfig(
        data_dir=tmp_path,
        token="tok-123",
        agent_token="agent-tok",
        nodes=[],
    )
    app = create_app(cfg, tmp_path)
    with TestClient(app) as client:
        # Successful logins should not exhaust LOGIN_LIMIT (10/min)
        for _ in range(12):
            r = client.post("/api/v1/auth/login", json={"token": "tok-123"})
            assert r.status_code == 200

        # 1e309 on settings and alert rules returns 422 (never 500)
        r_set = client.put(
            "/api/v1/settings",
            content='{"stale_after_s": 1e309}',
            headers={"Content-Type": "application/json"},
        )
        assert r_set.status_code == 422

        r_rule = client.put(
            "/api/v1/alerts/rules",
            content='[{"id":"r1","metric":"cpu.util","op":">","threshold":1e309,"for_s":5,"severity":"warning"}]',
            headers={"Content-Type": "application/json"},
        )
        assert r_rule.status_code == 422


def test_config_forbids_unknown_keys() -> None:
    with pytest.raises(ValidationError):
        NodeConfig.model_validate({"id": "n1", "url": "http://127.0.0.1:9750", "typo": 1})
    with pytest.raises(ValidationError):
        ConsoleConfig.model_validate({"unknown_key": True})


# ---------------------------------------------------------------------------
# 11. Deploy script escaping (# and & in PREFIX)
# ---------------------------------------------------------------------------


def test_install_unit_escapes_hash_and_ampersand_in_prefix(tmp_path: Path) -> None:
    src = tmp_path / "unit.service"
    dst = tmp_path / "out.service"
    src.write_text("ExecStart=/opt/sparkline/venv/bin/sparkline --root /opt/sparkline\n")
    prefix = "/tmp/a#b&c\\d/sparkline"
    script = (
        f"set -euo pipefail\n"
        f"DRY_RUN=0\n"
        f"PREFIX={shlex.quote(prefix)}\n"
        f"eval \"$(sed -n '/^install_unit()/,/^}}/p' {shlex.quote(str(REPO / 'deploy/install.sh'))})\"\n"
        f"install_unit {shlex.quote(str(src))} {shlex.quote(str(dst))}\n"
    )
    subprocess.run(["bash", "-c", script], check=True)
    assert dst.read_text() == f"ExecStart={prefix}/venv/bin/sparkline --root {prefix}\n"
