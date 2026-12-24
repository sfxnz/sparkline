"""Scoped bench_token authentication and authorization security tests."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from sparkline.console.app import create_app
from sparkline.console.config import ConsoleConfig, load_config

ADMIN_TOKEN = "admin-secret-token-1234"
BENCH_TOKEN = "bench-scoped-token-5678"
METRICS_TOKEN = "metrics-scrape-token-9012"
SAME = {"Origin": "http://testserver"}


def make_app(tmp_path, token=ADMIN_TOKEN, bench_token=BENCH_TOKEN, metrics_token=METRICS_TOKEN, demo=False):
    cfg = ConsoleConfig(
        token=token,
        agent_token="agent-secret",
        bench_token=bench_token,
        metrics_token=metrics_token,
        web_dist=tmp_path / "missing-dist",
        nodes=[{"id": "spark1", "url": "http://127.0.0.1:1"}],
    )
    return create_app(cfg, tmp_path / "data", demo=demo)


def bearer(tok: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {tok}"}


def test_env_loads_bench_token_and_metrics_token(tmp_path):
    cfg_file = tmp_path / "console.toml"
    cfg_file.write_text('token = "t"\nagent_token = "a"\n')
    cfg = load_config(
        cfg_file,
        env={"SPARKLINE_BENCH_TOKEN": BENCH_TOKEN, "SPARKLINE_METRICS_TOKEN": METRICS_TOKEN},
    )
    assert cfg.bench_token == BENCH_TOKEN
    assert cfg.metrics_token == METRICS_TOKEN


def test_bench_token_bearer_allows_bench_and_cluster_read_only(tmp_path):
    with TestClient(make_app(tmp_path, demo=True)) as c:
        me = c.get("/api/v1/auth/me", headers=bearer(BENCH_TOKEN))
        assert me.status_code == 200
        assert me.json()["authenticated"] is True
        assert me.json()["scope"] == "bench"

        # Allowed read endpoints
        assert c.get("/api/v1/cluster", headers=bearer(BENCH_TOKEN)).status_code == 200
        assert c.get("/api/v1/live?node=spark1", headers=bearer(BENCH_TOKEN)).status_code == 200
        assert c.get("/api/v1/history?node=spark1", headers=bearer(BENCH_TOKEN)).status_code == 200
        assert c.get("/api/v1/bench/catalog", headers=bearer(BENCH_TOKEN)).status_code == 200
        runs = c.get("/api/v1/bench/runs", headers=bearer(BENCH_TOKEN))
        assert runs.status_code == 200
        run_id = runs.json()[0]["id"]
        assert c.get(f"/api/v1/bench/runs/{run_id}", headers=bearer(BENCH_TOKEN)).status_code == 200
        assert c.get(f"/api/v1/bench/runs/{run_id}/export", headers=bearer(BENCH_TOKEN)).status_code == 200
        assert c.get(f"/api/v1/bench/compare?ids={run_id}", headers=bearer(BENCH_TOKEN)).status_code == 200

        # Allowed WS stream
        with c.websocket_connect("/api/v1/stream", headers={**bearer(BENCH_TOKEN), **SAME}) as ws:
            msg = ws.receive_json()
            assert msg["type"] == "hello"

        # Allowed run creation + cancel
        created = c.post(
            "/api/v1/bench/runs",
            json={
                "bench_id": "llm-decode",
                "nodes": ["spark1"],
                "params": {"levels": ["1"]},
                "confirm": True,
            },
            headers={**bearer(BENCH_TOKEN), **SAME},
        )
        assert created.status_code == 201
        cid = created.json()["id"]
        cancelled = c.post(f"/api/v1/bench/runs/{cid}/cancel", headers={**bearer(BENCH_TOKEN), **SAME})
        assert cancelled.status_code == 202


@pytest.mark.parametrize(
    "method,path,body",
    [
        ("GET", "/api/v1/settings", None),
        (
            "PUT",
            "/api/v1/settings",
            {
                "energy_rate_per_kwh": 0.28,
                "currency": "£",
                "stale_after_s": 5,
                "offline_after_s": 30,
                "regression_pct": 5,
            },
        ),
        ("GET", "/api/v1/alerts/rules", None),
        ("PUT", "/api/v1/alerts/rules", []),
        ("GET", "/api/v1/events", None),
        ("POST", "/api/v1/events/1/ack", None),
        ("GET", "/api/v1/notify/channels", None),
        ("POST", "/api/v1/notify/channels/phone/test", None),
        ("PUT", "/api/v1/onboarding", {"seen": ["fit"]}),
        ("GET", "/api/v1/onboarding/facts", None),
        ("GET", "/api/v1/recipes", None),
        ("GET", "/api/v1/serves", None),
        ("POST", "/api/v1/serves", {"repo": "demo", "nodes": ["spark1"]}),
        ("GET", "/api/v1/recommendations", None),
        ("POST", "/api/v1/nodes/spark1/retry", None),
        ("DELETE", "/api/v1/history?node=spark1", {"confirm": "DELETE"}),
        ("GET", "/metrics", None),
    ],
)
def test_bench_token_denied_403_on_non_bench_routes(tmp_path, method, path, body):
    with TestClient(make_app(tmp_path, demo=True)) as c:
        headers = {**bearer(BENCH_TOKEN), **SAME}
        r = c.request(method, path, json=body, headers=headers)
        assert r.status_code == 403, f"{method} {path} returned {r.status_code}: {r.text}"
        assert "Full console token required" in r.json()["problem"]["message"]


def test_bench_token_denied_on_destructive_bench_mutations(tmp_path):
    with TestClient(make_app(tmp_path, demo=True)) as c:
        runs = c.get("/api/v1/bench/runs", headers=bearer(BENCH_TOKEN)).json()
        run_id = runs[0]["id"]
        # Deleting runs and setting baselines require the full admin token.
        d = c.delete(f"/api/v1/bench/runs/{run_id}", headers={**bearer(BENCH_TOKEN), **SAME})
        assert d.status_code == 403
        b = c.put(
            f"/api/v1/bench/baselines/{runs[0]['bench_id']}",
            json={"run_id": run_id},
            headers={**bearer(BENCH_TOKEN), **SAME},
        )
        assert b.status_code == 403
        # Full admin token succeeds.
        ok = c.put(
            f"/api/v1/bench/baselines/{runs[0]['bench_id']}",
            json={"run_id": run_id},
            headers={**bearer(ADMIN_TOKEN), **SAME},
        )
        assert ok.status_code == 200


def test_bench_token_cookie_session_scope_rotation_and_onboarding(tmp_path):
    with TestClient(make_app(tmp_path, demo=False)) as c:
        assert c.get("/api/v1/auth/me").json()["first_run"] is True
        # Logging in with bench_token issues a bench-scoped cookie and does not complete first_run.
        r = c.post("/api/v1/auth/login", json={"token": BENCH_TOKEN}, headers=SAME)
        assert r.status_code == 200
        assert r.json()["scope"] == "bench"
        me = c.get("/api/v1/auth/me").json()
        assert me["authenticated"] is True and me["scope"] == "bench" and me["first_run"] is True
        assert c.get("/api/v1/cluster").status_code == 200
        assert c.get("/api/v1/settings").status_code == 403
        bench_sid = c.cookies["sparkline_session"]

        # Full admin login issues a full session cookie and marks onboarding signed in.
        c.cookies.clear()
        r2 = c.post("/api/v1/auth/login", json={"token": ADMIN_TOKEN}, headers=SAME)
        assert r2.status_code == 200 and r2.json()["scope"] == "full"
        admin_sid = c.cookies["sparkline_session"]

    # Rotating bench_token clears bench sessions while preserving full admin sessions.
    with TestClient(make_app(tmp_path, bench_token="new-bench-token-9999", demo=False)) as c2:
        c2.cookies.set("sparkline_session", bench_sid)
        assert c2.get("/api/v1/auth/me").json()["authenticated"] is False
        c2.cookies.clear()
        c2.cookies.set("sparkline_session", admin_sid)
        assert c2.get("/api/v1/auth/me").json() == {
            "authenticated": True,
            "auth_required": True,
            "demo": False,
            "first_run": False,
            "scope": "full",
        }

    # Rotating the full admin token clears ALL sessions.
    with TestClient(
        make_app(tmp_path, token="rotated-admin-token", bench_token="new-bench-token-9999", demo=False)
    ) as c3:
        c3.cookies.set("sparkline_session", admin_sid)
        assert c3.get("/api/v1/auth/me").json()["authenticated"] is False
