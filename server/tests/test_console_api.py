"""Auth, origin checks, static serving, settings/rules/events endpoints (TestClient, no nodes)."""

from __future__ import annotations

import json
import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from sparkline.common.metrics import flatten
from sparkline.common.schema import AlertRule, Event, HistoryResponse, Onboarding, OnboardingPatch
from sparkline.console.alerts import DEFAULT_RULES
from sparkline.console.app import create_app
from sparkline.console.config import ConsoleConfig
from sparkline.console.demo import DemoModel
from sparkline.console.nodes import RING_S, NodeSource
from sparkline.console.onboarding import merge
from sparkline.console.store import EVENT_RETENTION_S, Store

TOKEN = "s3cret-browser-token"
SAME = {"Origin": "http://testserver"}


def make(tmp_path, demo=False, token=TOKEN, dist=None, first_run=False, nodes=()):
    cfg = ConsoleConfig(
        token=token,
        agent_token="a",
        web_dist=dist or tmp_path / "missing-dist",
        nodes=[{"id": n, "url": "http://127.0.0.1:1"} for n in nodes],  # nothing listens there
    )
    return create_app(cfg, tmp_path / "data", demo=demo, demo_first_run=first_run)


@pytest.fixture
def client(tmp_path):
    with TestClient(make(tmp_path)) as c:
        yield c


def bearer(token=TOKEN):
    return {"Authorization": f"Bearer {token}"}


def test_everything_but_healthz_login_and_me_needs_auth(client):
    assert client.get("/healthz").status_code == 200
    # signed out is a normal answer from /auth/me, not an error (no red 401 in the browser console)
    r = client.get("/api/v1/auth/me")
    assert r.status_code == 200
    assert r.json() == {
        "authenticated": False,
        "auth_required": True,
        "demo": False,
        "first_run": True,
        "scope": None,
    }
    assert client.get("/api/v1/auth/me", headers=bearer("wrong")).json()["authenticated"] is False
    assert client.get("/api/v1/auth/me", headers=bearer()).json()["authenticated"] is True
    for method, path in [
        ("GET", "/api/v1/cluster"),
        ("GET", "/api/v1/events"),
        ("GET", "/api/v1/settings"),
        ("GET", "/api/v1/alerts/rules"),
        ("GET", "/api/v1/live?node=x"),
        ("POST", "/api/v1/nodes/x/retry"),
    ]:
        r = client.request(method, path)
        assert r.status_code == 401, path
        assert r.json()["problem"]["message"] == "Sign in required"


def test_bearer(client):
    assert client.get("/api/v1/cluster", headers=bearer()).status_code == 200
    assert client.get("/api/v1/cluster", headers=bearer("wrong")).status_code == 401


def test_login_cookie_logout_and_sessions_survive_restart(tmp_path):
    with TestClient(make(tmp_path)) as c:
        r = c.post("/api/v1/auth/login", json={"token": "nope"})
        assert r.status_code == 401 and r.json()["problem"]["message"] == "Wrong token"
        r = c.post("/api/v1/auth/login", json={"token": TOKEN})
        assert r.status_code == 200
        cookie = r.headers["set-cookie"]
        assert "sparkline_session=" in cookie and "HttpOnly" in cookie and "SameSite=strict" in cookie
        assert "Path=/" in cookie and "Secure" not in cookie  # plain http
        assert c.get("/api/v1/auth/me").json() == {
            "authenticated": True,
            "auth_required": True,
            "demo": False,
            "first_run": False,
            "scope": "full",
        }
        sid = c.cookies["sparkline_session"]
    with TestClient(make(tmp_path)) as c2:  # restart: session persisted in SQLite
        c2.cookies.set("sparkline_session", sid)
        assert c2.get("/api/v1/auth/me").json()["authenticated"] is True
        assert c2.post("/api/v1/auth/logout").status_code == 200
        c2.cookies.set("sparkline_session", sid)
        assert c2.get("/api/v1/auth/me").json()["authenticated"] is False
        assert c2.get("/api/v1/cluster").status_code == 401


def test_changing_the_token_signs_out_every_session(tmp_path):
    with TestClient(make(tmp_path)) as c:
        assert c.post("/api/v1/auth/login", json={"token": TOKEN}).status_code == 200
        sid = c.cookies["sparkline_session"]
    with TestClient(make(tmp_path, token="a-brand-new-token-0123")) as c2:  # the leaked token was replaced
        c2.cookies.set("sparkline_session", sid)
        assert c2.get("/api/v1/auth/me").json()["authenticated"] is False
        assert c2.get("/api/v1/settings").status_code == 401
        assert c2.post("/api/v1/auth/login", json={"token": TOKEN}).status_code == 401


def test_secure_cookie_on_https(tmp_path):
    with TestClient(make(tmp_path), base_url="https://testserver") as c:
        r = c.post("/api/v1/auth/login", json={"token": TOKEN})
        assert "Secure" in r.headers["set-cookie"]


def test_behind_a_trusted_tls_proxy_the_cookie_is_secure_and_limits_count_real_clients(tmp_path):
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    from sparkline.console.main import proxy_options

    plain = ConsoleConfig(token=TOKEN, agent_token="a")
    assert proxy_options(plain) == {"proxy_headers": False}  # forwarded headers ignored unless configured
    with pytest.raises(ValueError):
        ConsoleConfig(trusted_proxies=["*"])
    cfg = ConsoleConfig(token=TOKEN, agent_token="a", web_dist=tmp_path / "x", trusted_proxies=["127.0.0.1"])
    assert proxy_options(cfg) == {"proxy_headers": True, "forwarded_allow_ips": "127.0.0.1"}
    # uvicorn applies these options as this middleware (TestClient's peer is "testclient", our proxy here)
    app = ProxyHeadersMiddleware(create_app(cfg, tmp_path / "data"), trusted_hosts="testclient")
    with TestClient(app) as c:
        fwd = lambda ip: {"X-Forwarded-Proto": "https", "X-Forwarded-For": ip}  # noqa: E731
        for _ in range(10):  # someone else guessing
            assert (
                c.post("/api/v1/auth/login", json={"token": "x"}, headers=fwd("203.0.113.66")).status_code
                == 401
            )
        r = c.post("/api/v1/auth/login", json={"token": TOKEN}, headers=fwd("203.0.113.9"))
        assert r.status_code == 200  # not locked out by the other client
        assert "Secure" in r.headers["set-cookie"]


def test_security_headers_on_pages_and_api(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text('<!doctype html><script src="/theme-init.js"></script>')
    with TestClient(make(tmp_path, dist=dist)) as c:
        for path in ("/", "/node/spark1", "/api/v1/cluster", "/api/v1/auth/me"):
            h = c.get(path).headers
            assert "frame-ancestors 'none'" in h["content-security-policy"], path
            assert "script-src 'self';" in h["content-security-policy"]  # no inline scripts
            assert h["x-content-type-options"] == "nosniff" and h["referrer-policy"] == "same-origin"
            assert h["x-frame-options"] == "DENY"


def test_login_rate_limit(client):
    codes = [client.post("/api/v1/auth/login", json={"token": "x"}).status_code for _ in range(11)]
    assert codes[:10] == [401] * 10 and codes[10] == 429
    assert client.post("/api/v1/auth/login", json={"token": TOKEN}).status_code == 429


def test_wrong_bearer_tokens_share_the_login_limit(client):
    codes = [client.get("/api/v1/cluster", headers=bearer("guess")).status_code for _ in range(11)]
    assert codes[:10] == [401] * 10 and codes[10] == 429
    assert client.get("/api/v1/cluster", headers=bearer()).status_code == 429  # even the right one, for now
    # the stream refuses too (without checking the token) while the limit holds
    with (
        pytest.raises(WebSocketDisconnect),
        client.websocket_connect("/api/v1/stream", headers=bearer()) as ws,
    ):
        ws.receive_text()


def test_logout_closes_that_sessions_live_stream(client):
    assert client.post("/api/v1/auth/login", json={"token": TOKEN}).status_code == 200
    with client.websocket_connect("/api/v1/stream") as ws:
        assert json.loads(ws.receive_text())["type"] == "hello"
        assert client.post("/api/v1/auth/logout").status_code == 200
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_text()
        assert e.value.code == 1008


def test_cross_site_origin_rejected_for_state_changes(client):
    r = client.post("/api/v1/auth/login", json={"token": TOKEN}, headers={"Origin": "http://evil.example"})
    assert r.status_code == 403
    r = client.put("/api/v1/settings", json={}, headers={**bearer(), "Origin": "http://evil.example"})
    assert r.status_code == 403 and r.json()["problem"]["message"] == "Cross-site request blocked"
    assert client.put("/api/v1/settings", json={}, headers={**bearer(), **SAME}).status_code == 200
    # safe methods are not origin-checked
    assert (
        client.get("/api/v1/settings", headers={**bearer(), "Origin": "http://evil.example"}).status_code
        == 200
    )


def test_demo_without_token_disables_auth(tmp_path):
    with TestClient(make(tmp_path, demo=True, token="")) as c:
        state = c.get("/api/v1/cluster").json()
        assert state["demo"] is True and [n["node_id"] for n in state["nodes"]] == [
            "spark1",
            "spark2",
            "spark3",
        ]
        assert c.get("/api/v1/auth/me").json()["auth_required"] is False


def test_demo_history_is_a_full_history_response(tmp_path):
    with TestClient(make(tmp_path, demo=True, token="")) as c:
        r = c.get("/api/v1/history", params={"node": "spark1", "keys": "gpu0.util"})
        assert r.status_code == 200 and r.headers["content-type"] == "application/json"
        h = r.json()
        assert set(h) == {"node_id", "resolution_s", "ts", "series", "min", "max"}
        assert set(h["series"]) == {"gpu0.util"} and len(h["series"]["gpu0.util"]) == len(h["ts"]) > 0


def test_history_rejects_a_range_that_does_not_end_after_it_starts(tmp_path):
    with TestClient(make(tmp_path, demo=True, token="")) as c:
        for start, end in ((200, 100), (100, 100)):
            r = c.get("/api/v1/history", params={"node": "spark1", "from": start, "to": end})
            assert r.status_code == 400
            assert r.json()["problem"]["message"] == "'from' must be earlier than 'to'"


def test_settings_validation_and_persistence(tmp_path):
    with TestClient(make(tmp_path)) as c:
        s = c.get("/api/v1/settings", headers=bearer()).json()
        assert s["stale_after_s"] == 5.0
        bad = c.put("/api/v1/settings", json={**s, "offline_after_s": 1}, headers=bearer())
        assert bad.status_code == 422 and "stale_after_s" in bad.json()["problem"]["cause"]
        assert (
            c.put("/api/v1/settings", json={**s, "energy_rate_per_kwh": "x"}, headers=bearer()).status_code
            == 422
        )
        assert (
            c.put("/api/v1/settings", json={**s, "energy_rate_per_kwh": 0.31}, headers=bearer()).status_code
            == 200
        )
    with TestClient(make(tmp_path)) as c:
        assert c.get("/api/v1/settings", headers=bearer()).json()["energy_rate_per_kwh"] == 0.31


def test_rules_put_validates_and_persists(tmp_path):
    with TestClient(make(tmp_path)) as c:
        rules = c.get("/api/v1/alerts/rules", headers=bearer()).json()
        assert {r["id"] for r in rules} >= {"gpu_temp_high", "node_offline", "gpu_power_cap"}
        r = c.put("/api/v1/alerts/rules", json=rules + [rules[0]], headers=bearer())
        assert r.status_code == 422 and "Duplicate" in r.json()["problem"]["cause"]
        r = c.put(
            "/api/v1/alerts/rules", json=[{"id": "x", "name": "X", "kind": "threshold"}], headers=bearer()
        )
        assert r.status_code == 422
        rules[0]["threshold"] = 77
        assert c.put("/api/v1/alerts/rules", json=rules, headers=bearer()).status_code == 200
    with TestClient(make(tmp_path)) as c:
        assert c.get("/api/v1/alerts/rules", headers=bearer()).json()[0]["threshold"] == 77


def test_inference_rule_validation_and_persistence(tmp_path):
    endpoint = "/api/v1/alerts/rules"
    rules = [
        {
            "id": "first",
            "name": "Slow",
            "nodes": ["spark3"],
            "metric": "llm.8001.ttft_p95_s",
            "threshold": 0.75,
        },
        {"id": "busy", "name": "Queued", "metric": "llm.*.waiting", "threshold": 1},
        {"id": "failure", "name": "Errors", "metric": "llm.65535.failures_per_s", "threshold": 0},
    ]
    with TestClient(make(tmp_path)) as c:
        saved = c.put(endpoint, json=rules, headers=bearer())
        assert saved.status_code == 200
        for change in [
            {"metric": "llm.0.waiting"},
            {"metric": "llm.65536.failures_per_s"},
            {"metric": "llm.08001.ttft_p95_s"},
            {"metric": "llm.waiting"},
            {"metric": "llm.80*.waiting"},
            {"threshold": -1},
            {"nodes": []},
            {"nodes": [" "]},
        ]:
            bad = c.put(endpoint, json=[{**rules[0], **change}], headers=bearer())
            assert bad.status_code == 422 and "Rule 'first'" in bad.json()["problem"]["cause"]
    with TestClient(make(tmp_path)) as c:
        persisted = c.get(endpoint, headers=bearer()).json()
        assert persisted == saved.json()
        assert persisted[0]["nodes"] == ["spark3"] and persisted[0]["threshold"] == 0.75
        assert persisted[1]["nodes"] is None


@pytest.mark.parametrize(
    "legacy",
    [
        {"metric": "llm.80*.waiting"},
        {"metric": "llm.8000.waiting", "threshold": -1},
        {"metric": "llm.8000.ttft_p95_s", "nodes": []},
    ],
)
def test_legacy_inference_rule_does_not_block_unrelated_edits(tmp_path, legacy):
    endpoint = "/api/v1/alerts/rules"
    rule = AlertRule.model_validate({"id": "old", "name": "Existing", "threshold": 0.5, **legacy})
    with TestClient(make(tmp_path)) as c:
        c.app.state.cluster.update_rules([rule])  # saved by 0.5 before selector validation
    with TestClient(make(tmp_path)) as c:
        saved = c.get(endpoint, headers=bearer()).json()[0]
        edited = [
            {**saved, "name": "Renamed"},
            {"id": "new", "name": "Heat", "metric": "gpu*.temp_c", "threshold": 82},
        ]
        assert c.put(endpoint, json=edited, headers=bearer()).status_code == 200
        for change in ({"id": "copy"}, {"metric": "llm.90*.waiting"}, {"threshold": -5}, {"nodes": [" "]}):
            assert c.put(endpoint, json=[{**saved, **change}], headers=bearer()).status_code == 422
        assert c.put(endpoint, json=[{**saved, "threshold": 4}], headers=bearer()).status_code == 200
    with TestClient(make(tmp_path)) as c:
        assert c.get(endpoint, headers=bearer()).json() == [{**saved, "threshold": 4}]


def test_events_filter_and_ack(client):
    cluster = client.app.state.cluster
    for i, (node, sev) in enumerate([("spark1", "warning"), ("spark2", "critical"), ("spark1", "info")]):
        cluster.add_event(
            Event(id=0, ts=1000.0 + i, node_id=node, severity=sev, kind="alert", title="t", detail="d")
        )
    ev = client.get("/api/v1/events", headers=bearer()).json()
    assert [e["ts"] for e in ev] == [1002.0, 1001.0, 1000.0]
    assert len(client.get("/api/v1/events?node=spark1", headers=bearer()).json()) == 2
    assert len(client.get("/api/v1/events?severity=critical", headers=bearer()).json()) == 1
    assert len(client.get("/api/v1/events?since=1001&limit=1", headers=bearer()).json()) == 1
    assert client.get("/api/v1/events?severity=bogus", headers=bearer()).status_code == 422
    r = client.post(f"/api/v1/events/{ev[0]['id']}/ack", headers=bearer())
    assert r.status_code == 200 and r.json()["acked"] is True
    assert client.post("/api/v1/events/9999/ack", headers=bearer()).status_code == 404


def test_event_snapshot_includes_older_active_alerts_and_preserves_filters(client):
    store = client.app.state.cluster.store
    base = time.time() - 1000

    def add(t, node="spark1", severity="critical", kind="alert"):
        return store.add_event(
            Event(id=0, ts=base + t, node_id=node, severity=severity, kind=kind, title="t", detail="d")
        ).id

    active = add(0)
    other = add(1, node="spark2")
    warning = add(1, severity="warning")
    closed = add(2)
    store.update_event(closed, resolved_ts=base + 4)
    for i in range(500):
        add(i + 5, kind="bench")
    newest = add(510)

    def events(**params):
        r = client.get("/api/v1/events", params=params, headers=bearer())
        assert r.status_code == 200
        return r.json()

    assert len(events(limit=500)) == 500
    rows = events(limit=500, include_open=True)
    assert len(rows) == len({r["id"] for r in rows}) == 503
    assert rows[0]["id"] == newest
    assert [r["id"] for r in rows[500:]] == [warning, other, active]
    assert closed not in {r["id"] for r in rows}
    filtered = dict(limit=1, node="spark1", severity="critical", include_open=True)
    assert [r["id"] for r in events(**filtered)] == [newest, active]
    assert [r["id"] for r in events(**filtered, since=base + 1)] == [newest]
    assert client.post(f"/api/v1/events/{active}/ack", headers=bearer()).status_code == 200
    assert events(**filtered)[1]["acked"] is True
    store.update_event(active, resolved_ts=base + 520)
    assert [r["id"] for r in events(**filtered)] == [newest]


def test_event_retention_keeps_an_active_alert_until_resolution(client):
    store = client.app.state.cluster.store
    old = time.time() - EVENT_RETENTION_S - 1
    e = Event(id=0, ts=old, node_id="spark1", severity="critical", kind="alert", title="t", detail="d")
    active = store.add_event(e)
    store.add_event(e.model_copy(update={"kind": "bench"}))
    store.add_event(e.model_copy(update={"resolved_ts": old + 1}))
    store.prune()
    assert store.list_events() == [active]
    store.update_event(active.id, resolved_ts=time.time())
    store.prune()
    assert store.list_events() == []


def test_unknown_node_is_a_problem(client):
    r = client.get("/api/v1/history?node=nope", headers=bearer())
    assert r.status_code == 404 and "console.toml" in r.json()["problem"]["fix"]


# -- static ---------------------------------------------------------------------------------------------


@pytest.fixture
def dist(tmp_path):
    d = tmp_path / "dist"
    (d / "assets").mkdir(parents=True)
    (d / "index.html").write_text("<html>app</html>")
    (d / "assets" / "index-abc123.js").write_text("console.log(1)")
    (d / "favicon.svg").write_text("<svg/>")
    (tmp_path / "secret.txt").write_text("TOP SECRET")
    return d


def test_static_spa_fallback_and_cache_headers(tmp_path, dist):
    with TestClient(make(tmp_path, dist=dist)) as c:
        r = c.get("/")
        assert r.text == "<html>app</html>" and r.headers["cache-control"] == "no-cache"
        r = c.get("/node/spark1")  # client-side route
        assert r.text == "<html>app</html>" and r.headers["cache-control"] == "no-cache"
        r = c.get("/assets/index-abc123.js")
        assert r.text == "console.log(1)" and "immutable" in r.headers["cache-control"]
        assert c.get("/favicon.svg").headers["cache-control"] == "no-cache"
        assert c.get("/assets/gone-123.js").status_code == 404
        r = c.get("/api/v1/unknown")
        assert r.status_code == 404 and "problem" in r.json()


def test_static_assets_are_gzipped_for_clients_that_accept_it(tmp_path, dist):
    import gzip

    (dist / "assets" / "big-1.js").write_text("const x = 1;\n" * 2000)
    with TestClient(make(tmp_path, dist=dist)) as c:
        raw = c.get("/assets/big-1.js", headers={"Accept-Encoding": "identity"})
        assert "content-encoding" not in raw.headers and raw.text.startswith("const x")
        r = c.get("/assets/big-1.js", headers={"Accept-Encoding": "gzip, br"})
        assert r.headers["content-encoding"] == "gzip" and r.headers["vary"] == "Accept-Encoding"
        assert r.text == raw.text  # the client decodes it
        assert int(r.headers["content-length"]) < len(gzip.compress(raw.content)) + 64 < len(raw.content)
        assert "immutable" in r.headers["cache-control"]
        assert r.headers["content-type"].startswith(("application/javascript", "text/javascript"))


def test_api_json_is_gzipped_for_clients_that_accept_it(tmp_path):
    now = time.time()
    day = {"node": "spark1", "keys": "gpu0.util,mem.used", "from": now - 86400, "to": now}
    with TestClient(make(tmp_path, demo=True)) as c:
        raw = c.get("/api/v1/history", params=day, headers={**bearer(), "Accept-Encoding": "identity"})
        assert raw.status_code == 200 and "content-encoding" not in raw.headers
        r = c.get("/api/v1/history", params=day, headers={**bearer(), "Accept-Encoding": "gzip, br"})
        assert r.headers["content-encoding"] == "gzip" and "Accept-Encoding" in r.headers["vary"]
        assert r.json() == raw.json()
        assert int(r.headers["content-length"]) * 2 < len(raw.content)


def test_static_traversal_blocked(tmp_path, dist):
    with TestClient(make(tmp_path, dist=dist)) as c:
        for path in [
            "/../secret.txt",
            "/..%2fsecret.txt",
            "/%2e%2e/secret.txt",
            "/assets/..%2f..%2fsecret.txt",
            "/%2e%2e%2f%2e%2e%2fetc/passwd",
        ]:
            r = c.get(path)
            assert "TOP SECRET" not in r.text and "root:" not in r.text, path


def test_frontend_not_built_page(client):
    r = client.get("/")
    assert (
        r.status_code == 200
        and "Frontend not built" in r.text
        and "npm ci &amp;&amp; npm run build" in r.text
    )


def test_settings_change_is_broadcast_to_open_streams(client):
    with client.websocket_connect("/api/v1/stream", headers={**bearer(), **SAME}) as ws:
        assert json.loads(ws.receive_text())["type"] == "hello"
        s = client.get("/api/v1/settings", headers=bearer()).json()
        assert (
            client.put(
                "/api/v1/settings", json={**s, "energy_rate_per_kwh": 0.42}, headers=bearer()
            ).status_code
            == 200
        )
        msg = json.loads(ws.receive_text())
        while msg["type"] == "ping":
            msg = json.loads(ws.receive_text())
        assert msg == {"type": "settings", "settings": {**s, "energy_rate_per_kwh": 0.42}}


class _Src(NodeSource):
    async def session(self) -> None:
        raise NotImplementedError


def test_new_stream_gets_latest_sample_with_last_process_list(tmp_path):
    t0 = 1_791_000_000.0
    m = DemoModel("spark1", t0)
    with_procs = m.sample_at(t0, 1, procs=True)
    with TestClient(make(tmp_path)) as c:
        cluster = c.app.state.cluster
        src = _Src("spark1", "http://127.0.0.1:1", cluster)
        cluster.add_source(src)
        cluster.add_source(_Src("spark2", "http://127.0.0.1:2", cluster))
        src.got_sample(with_procs)
        for i, t in enumerate((t0 + 1, t0 + RING_S)):
            src.got_sample(m.sample_at(t, 2 + i, procs=False))
            (latest,) = cluster.latest_samples()
            assert latest.ts == t and latest.procs == with_procs.procs
        src.got_sample(m.sample_at(t0 + RING_S + 1, 4, procs=False))
        (latest,) = cluster.latest_samples()
        assert latest.ts == t0 + RING_S + 1 and latest.procs is None


def test_new_stream_gets_the_process_list_after_the_agent_clock_steps_back(tmp_path):
    t0 = 1_791_000_000.0
    m = DemoModel("spark1", t0 - 100)
    with TestClient(make(tmp_path)) as c:
        cluster = c.app.state.cluster
        src = _Src("spark1", "http://127.0.0.1:1", cluster)
        cluster.add_source(src)
        for i in range(10):
            src.got_sample(m.sample_at(t0 + i, i, procs=False))
        with_procs = m.sample_at(t0 - 50, 10, procs=True)
        src.got_sample(with_procs)
        src.got_sample(m.sample_at(t0 - 49, 11, procs=False))
        (latest,) = cluster.latest_samples()
        assert latest.ts == t0 - 49 and latest.procs == with_procs.procs


def test_new_stream_drops_the_process_list_when_the_row_limit_drops_its_sample(tmp_path):
    t0 = 1_791_000_000.0
    m = DemoModel("spark1", t0 - 1000)
    with_procs = m.sample_at(t0, 0, procs=True)
    plain = m.sample_at(t0, 1, procs=False)
    rows = int(RING_S * 4)
    interval, stepped_back = RING_S / rows, t0 - 100
    with TestClient(make(tmp_path)) as c:
        cluster = c.app.state.cluster
        src = _Src("spark1", "http://127.0.0.1:1", cluster)
        cluster.add_source(src)
        src.got_sample(with_procs)
        for k in range(1, rows + 1):
            src.got_sample(plain.model_copy(update={"ts": stepped_back + k * interval}))
            if k == rows - 1:
                (latest,) = cluster.latest_samples()
                assert latest.procs == with_procs.procs
        (latest,) = cluster.latest_samples()
        assert latest.procs is None


def test_live_serves_the_recent_samples_flattened(tmp_path):
    now = time.time()
    m = DemoModel("spark1", now - 1000)
    older = [m.sample_at(now - 800 + i, i, procs=i % 5 == 0) for i in range(100)]
    newer = [m.sample_at(now - 400 + i, 100 + i, procs=i % 5 == 0) for i in range(400)]
    for s in newer[::7]:
        s.gpu = []

    def flattened(samples, keys=()):
        flats = [flatten(s) for s in samples]
        names = list(keys) or sorted({k for f in flats for k in f})
        series = {k: [f.get(k) for f in flats] for k in names}
        return HistoryResponse(node_id="spark1", resolution_s=1, ts=[s.ts for s in samples], series=series)

    with TestClient(make(tmp_path)) as c:
        cluster = c.app.state.cluster
        src = _Src("spark1", "http://127.0.0.1:1", cluster)
        cluster.add_source(src)
        for s in older + newer:
            src.got_sample(s)
        some = ("gpu0.util", "no.such.key", "mem.used")
        for query, want in [
            ("", flattened(older + newer)),
            ("&seconds=600", flattened(newer)),
            (f"&keys={','.join(some)}", flattened(older + newer, some)),
            ("&seconds=600&keys=cpu.util", flattened(newer, ["cpu.util"])),
        ]:
            got = c.get(f"/api/v1/live?node=spark1{query}", headers=bearer()).json()
            assert got == want.model_dump(mode="json") and list(got["series"]) == list(want.series), query


def test_data_dir_lock_refuses_a_second_console(tmp_path):
    import os

    from sparkline.console.main import lock_data_dir

    fd = lock_data_dir(tmp_path / "data")
    try:
        with pytest.raises(OSError, match="already in use"):
            lock_data_dir(tmp_path / "data")
    finally:
        os.close(fd)
    os.close(lock_data_dir(tmp_path / "data"))  # free again once the first one exits


RULES_STATUS = "/api/v1/alerts/rules/status"
READABLE_RULES = json.dumps([r.model_dump() for r in DEFAULT_RULES])


def stored_before_start(tmp_path, rows: dict[str, str]) -> None:
    (tmp_path / "data").mkdir()
    store = Store(tmp_path / "data" / "console.sqlite")
    for key, text in rows.items():
        store.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, text))
    store.close()


@pytest.mark.parametrize("text", ["{not json", '[{"id": "x"}]', "null"])
def test_the_console_reports_its_rules_were_reset_from_unreadable_saved_ones_until_rules_are_saved(
    tmp_path, text
):
    stored_before_start(tmp_path, {"alert_rules": text})
    with TestClient(make(tmp_path)) as c:
        assert c.get(RULES_STATUS, headers=bearer()).json() == {"reset": True}
        assert c.get(RULES_STATUS).status_code == 401
        rules = c.get("/api/v1/alerts/rules", headers=bearer()).json()
        assert c.put("/api/v1/alerts/rules", json=rules, headers=bearer()).status_code == 200
        assert c.get(RULES_STATUS, headers=bearer()).json() == {"reset": False}
    with TestClient(make(tmp_path)) as c:
        assert c.get(RULES_STATUS, headers=bearer()).json() == {"reset": False}


@pytest.mark.parametrize(
    "rows",
    [
        {},
        {"alert_rules": READABLE_RULES},
        {"alert_rules": READABLE_RULES, "alert_rule_metrics": "{not json"},
        {"settings": "{not json"},
    ],
)
def test_rules_the_console_read_or_never_saved_are_not_reported_as_reset(tmp_path, rows):
    stored_before_start(tmp_path, rows)
    with TestClient(make(tmp_path)) as c:
        assert c.get(RULES_STATUS, headers=bearer()).json() == {"reset": False}


ME = "/api/v1/auth/me"
LOGIN = "/api/v1/auth/login"
ONBOARDING = "/api/v1/onboarding"
NEW = {"started": None, "finished": None, "reopened": False, "seen": []}


def cluster_state(c) -> dict:
    return c.get("/api/v1/cluster", headers=bearer()).json()


def test_a_console_is_on_its_first_run_until_the_first_sign_in_and_never_again(tmp_path):
    for _ in range(2):  # installed, then restarted before anyone signed in
        with TestClient(make(tmp_path)) as c:
            assert c.get(ME).json()["first_run"] is True
            assert c.get(ME, headers=bearer()).json()["first_run"] is True  # a bearer token is not a sign-in
            assert cluster_state(c)["onboarding"] == NEW
    with TestClient(make(tmp_path)) as c:
        assert c.post(LOGIN, json={"token": "nope"}).status_code == 401
        assert c.get(ME).json()["first_run"] is True
        before = time.time()
        assert c.post(LOGIN, json={"token": TOKEN}).status_code == 200
        assert c.get(ME).json()["first_run"] is False
        row = cluster_state(c)["onboarding"]
        assert before <= row["started"] <= time.time() and row == {**NEW, "started": row["started"]}
        assert c.post("/api/v1/auth/logout").status_code == 200
        signed_out = {
            "authenticated": False,
            "auth_required": True,
            "demo": False,
            "first_run": False,
            "scope": None,
        }
        assert c.get(ME).json() == signed_out
        assert c.post(LOGIN, json={"token": TOKEN}).status_code == 200  # a later sign-in is not the first
        assert cluster_state(c)["onboarding"] == row
    with TestClient(make(tmp_path)) as c:
        assert c.get(ME).json()["first_run"] is False and cluster_state(c)["onboarding"] == row


def test_onboarding_put_adds_seen_ids_and_stamps_finished_once_until_it_is_cleared(tmp_path):
    with TestClient(make(tmp_path)) as c:

        def put(patch: dict) -> dict:
            r = c.put(ONBOARDING, json=patch, headers={**bearer(), **SAME})
            assert r.status_code == 200, r.text
            return r.json()

        assert put({"seen": ["notifications", "fit"]}) == {**NEW, "seen": ["fit", "notifications"]}
        seen = ["benchmarks", "fit", "notifications"]
        assert put({"seen": ["fit", "benchmarks", "fit"]}) == {**NEW, "seen": seen}
        before = time.time()
        row = put({"finished": True})
        assert before <= row["finished"] <= time.time()
        assert row == {**NEW, "finished": row["finished"], "seen": seen}
        for same in ({"finished": True}, {"seen": ["fit"], "finished": True}, {"seen": []}, {}):
            assert put(same) == row, same
        assert cluster_state(c)["onboarding"] == row
    with TestClient(make(tmp_path)) as c:
        assert cluster_state(c)["onboarding"] == row
        reopened = {**row, "finished": None, "reopened": True}
        for _ in range(2):
            assert c.put(ONBOARDING, json={"finished": False}, headers=bearer()).json() == reopened
        assert put({"seen": ["prometheus"]})["reopened"] is True  # opening a row does not put it away again
    with TestClient(make(tmp_path)) as c:
        assert cluster_state(c)["onboarding"]["reopened"] is True
        again = c.put(ONBOARDING, json={"finished": True}, headers=bearer()).json()
        assert again["finished"] > row["finished"] and again["reopened"] is False
        assert again["seen"] == sorted([*seen, "prometheus"])


def test_merge_keeps_three_states_unfinished_finished_and_reopened():
    new = Onboarding(started=1.0)
    finished = merge(new, OnboardingPatch(finished=True), 10.0)
    assert (finished.finished, finished.reopened) == (10.0, False)
    assert merge(finished, OnboardingPatch(finished=True), 20.0) == finished  # stamped once
    reopened = merge(finished, OnboardingPatch(finished=False), 30.0)
    assert (reopened.finished, reopened.reopened) == (None, True)
    assert merge(reopened, OnboardingPatch(finished=False), 40.0) == reopened
    assert merge(reopened, OnboardingPatch(seen=["benchmarks"]), 40.0).reopened is True
    again = merge(reopened, OnboardingPatch(finished=True), 50.0)
    assert (again.finished, again.reopened) == (50.0, False)
    assert merge(new, OnboardingPatch(finished=False), 5.0).reopened is True


def test_a_row_stored_before_reopened_existed_reads_as_not_reopened(tmp_path):
    with TestClient(make(tmp_path)) as c:
        assert c.put(ONBOARDING, json={"seen": ["fit"]}, headers=bearer()).status_code == 200
    store = Store(tmp_path / "data" / "console.sqlite")
    store.kv_set("onboarding", {"started": 1.0, "finished": None, "seen": ["fit"]})
    store.close()
    with TestClient(make(tmp_path)) as c:
        expected = {"started": 1.0, "finished": None, "reopened": False, "seen": ["fit"]}
        assert cluster_state(c)["onboarding"] == expected


def test_onboarding_put_needs_a_sign_in_the_consoles_own_origin_and_a_readable_patch(client):
    assert client.put(ONBOARDING, json={"finished": True}).status_code == 401
    evil = {**bearer(), "Origin": "http://evil.example"}
    r = client.put(ONBOARDING, json={"finished": True}, headers=evil)
    assert r.status_code == 403 and r.json()["problem"]["message"] == "Cross-site request blocked"
    unreadable = (
        {"seen": "fit"},
        {"seen": ["a" * 65]},
        {"seen": [f"row-{i}" for i in range(65)]},
        *({"seen": [bad]} for bad in ("", "Fit", "fit_it", "-fit", "fit-", "fit--it", "fit it", "fit\n", 5)),
    )
    for body in unreadable:
        r = client.put(ONBOARDING, json=body, headers=bearer())
        assert r.status_code == 422 and r.json()["problem"]["message"] == "Invalid request", body
    assert cluster_state(client)["onboarding"] == NEW
    assert client.post(LOGIN, json={"token": TOKEN}).status_code == 200  # the session cookie opens it too
    assert client.put(ONBOARDING, json={"seen": ["fit"]}, headers=SAME).json()["seen"] == ["fit"]
    longest = ["a" * 64, *(f"row-{i}" for i in range(63))]  # the most one patch may carry
    assert client.put(ONBOARDING, json={"seen": longest}, headers=SAME).json()["seen"] == sorted(
        [*longest, "fit"]
    )


def test_an_onboarding_change_is_broadcast_to_open_streams(client):
    with client.websocket_connect("/api/v1/stream", headers={**bearer(), **SAME}) as ws:
        hello = json.loads(ws.receive_text())
        assert hello["type"] == "hello" and hello["cluster"]["onboarding"] == NEW
        row = client.put(ONBOARDING, json={"seen": ["fit"], "finished": True}, headers=bearer()).json()
        msg = json.loads(ws.receive_text())
        while msg["type"] == "ping":
            msg = json.loads(ws.receive_text())
        assert msg == {"type": "onboarding", "onboarding": row}


def test_a_store_an_earlier_release_ran_on_starts_finished_with_its_configured_nodes_seen(tmp_path):
    (tmp_path / "data").mkdir()
    store = Store(tmp_path / "data" / "console.sqlite")
    store.bind_sessions_to_token(TOKEN)  # all that an earlier release leaves when nobody ever signed in
    store.close()
    before = time.time()
    with TestClient(make(tmp_path, nodes=["spark1", "spark2"])) as c:
        assert c.get(ME).json()["first_run"] is False
        state = cluster_state(c)
        row = state["onboarding"]
        assert before <= row["started"] <= time.time()
        assert row == {**NEW, "started": row["started"], "finished": row["started"]}
        assert [n["first_seen"] for n in state["nodes"]] == [row["started"]] * 2
    with TestClient(make(tmp_path, nodes=["spark1", "spark2", "spark3"])) as c:
        state = cluster_state(c)
        assert state["onboarding"] == row
        assert [n["first_seen"] for n in state["nodes"]] == [row["started"]] * 2 + [None]


@pytest.mark.parametrize("key", ["onboarding", "node_first_seen"])
def test_an_unreadable_first_run_row_starts_the_console_as_one_that_was_set_up(tmp_path, key):
    with TestClient(make(tmp_path, nodes=["spark1"])) as c:
        assert cluster_state(c)["onboarding"] == NEW and cluster_state(c)["nodes"][0]["first_seen"] is None
    store = Store(tmp_path / "data" / "console.sqlite")
    store.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, "{not json"))
    store.close()
    with TestClient(make(tmp_path, nodes=["spark1"])) as c:
        state = cluster_state(c)
        if key == "onboarding":
            assert c.get(ME).json()["first_run"] is False and state["onboarding"]["finished"] is not None
        else:
            assert state["nodes"][0]["first_seen"] is not None  # its node_offline alert stays armed


@pytest.mark.parametrize("token", ["", TOKEN])
def test_the_demo_starts_finished_with_every_node_already_seen(tmp_path, token):
    before = time.time()
    with TestClient(make(tmp_path, demo=True, token=token)) as c:
        assert c.get(ME).json()["first_run"] is False
        state = cluster_state(c)
        row = state["onboarding"]
        assert before <= row["started"] <= time.time()
        assert row == {**NEW, "started": row["started"], "finished": row["started"]}
        assert [n["first_seen"] for n in state["nodes"]] == [row["started"]] * 3


def test_the_first_run_demo_starts_as_a_new_install_whatever_the_last_demo_left(tmp_path):
    with TestClient(make(tmp_path, demo=True, token="")) as c:
        assert c.put(ONBOARDING, json={"seen": ["fit"]}).json()["seen"] == ["fit"]
    with TestClient(make(tmp_path, demo=True, token="", first_run=True)) as c:
        state = c.get("/api/v1/cluster").json()
        row = state["onboarding"]
        # without a token nobody can sign in, so the start stands in for the first sign-in: the guide opens
        assert row == {**NEW, "started": row["started"]} and row["started"] is not None
        assert c.get(ME).json()["first_run"] is False
        assert [(n["status"], n["first_seen"]) for n in state["nodes"]] == [("connecting", None)] * 3
    with TestClient(make(tmp_path, demo=True, first_run=True)) as c:
        assert c.get(ME).json()["first_run"] is True and cluster_state(c)["onboarding"] == NEW
        assert c.post(LOGIN, json={"token": TOKEN}).status_code == 200
        assert c.get(ME).json()["first_run"] is False
    with TestClient(make(tmp_path, demo=True, token="")) as c:
        state = c.get("/api/v1/cluster").json()
        assert state["onboarding"]["finished"] is not None and state["onboarding"]["seen"] == []
        assert all(n["first_seen"] is not None for n in state["nodes"])
