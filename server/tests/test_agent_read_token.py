"""Tests for the agent's optional read-only bearer token (read_token)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from test_agent_api import FakeCpu, FakeGpu, FakeMem, info
from test_agent_bench_runner import FAKE_DOCKER, fake, node_info

from sparkline import tune
from sparkline.agent import main as agent_main
from sparkline.agent import recommend
from sparkline.agent.app import FAIL_LIMIT, create_app
from sparkline.agent.bench import probes
from sparkline.agent.bench.runner import BenchRunner
from sparkline.agent.config import AgentConfig, load_config
from sparkline.agent.sampler import Sampler
from sparkline.agent.serve import ServeRunner
from sparkline.agent.store import Store

ADMIN_TOKEN = "admin-token-0123456789abcdef"
READ_TOKEN = "read-token-0123456789abcdef"
ADMIN_AUTH = {"Authorization": f"Bearer {ADMIN_TOKEN}"}
READ_AUTH = {"Authorization": f"Bearer {READ_TOKEN}"}


def _make_app(tmp_path, *, token: str = ADMIN_TOKEN, read_token: str = READ_TOKEN, with_bench: bool = True):
    sampler = Sampler(
        "n1", [FakeGpu(), FakeMem(), FakeCpu()], 1000, ring_seconds=60, store=Store(str(tmp_path))
    )
    sampler.collect_once()
    runner = None
    if with_bench:
        runner = BenchRunner(
            "n1",
            node_info,
            lambda: sampler.latest,
            sampler.publish,
            "img:tag",
            str(tmp_path / "bench-work"),
            jobs={"storage-fio": fake("ok")},
            probe=lambda: probes.Env(),
            docker=str(FAKE_DOCKER),
        )
    return create_app(
        sampler,
        info,
        token,
        manage_sampler=False,
        bench=runner,
        read_token=read_token,
    )


def test_read_token_opens_only_the_four_read_routes(tmp_path):
    app = _make_app(tmp_path)
    with TestClient(app) as c:
        # /healthz stays unauthenticated
        assert c.get("/healthz").status_code == 200

        # The 4 read-only routes accept read_token
        assert c.get("/api/v1/info", headers=READ_AUTH).status_code == 200
        assert c.get("/api/v1/snapshot", headers=READ_AUTH).status_code == 200
        assert c.get("/api/v1/history", headers=READ_AUTH).status_code == 200

        with c.websocket_connect("/api/v1/stream", headers=READ_AUTH) as ws:
            assert json.loads(ws.receive_text())["type"] == "hello"
        with c.websocket_connect(f"/api/v1/stream?token={READ_TOKEN}") as ws:
            assert json.loads(ws.receive_text())["type"] == "hello"

        # Every write, update, and benchmark route refuses read_token with 401
        r = c.request("DELETE", "/api/v1/history", headers=READ_AUTH, json={"confirm": "DELETE"})
        assert r.status_code == 401
        assert c.post("/api/v1/update", headers=READ_AUTH).status_code == 401
        assert c.get("/api/v1/bench/catalog", headers=READ_AUTH).status_code == 401
        assert (
            c.post(
                "/api/v1/bench/runs",
                headers=READ_AUTH,
                json={"run_id": "r1", "bench_id": "storage-fio", "params": {}},
            ).status_code
            == 401
        )
        assert c.get("/api/v1/bench/runs/r1", headers=READ_AUTH).status_code == 401
        assert c.post("/api/v1/bench/runs/r1/cancel", headers=READ_AUTH).status_code == 401

        # The full admin token still opens write, update, and benchmark routes
        assert c.get("/api/v1/bench/catalog", headers=ADMIN_AUTH).status_code == 200
        # Authenticated, no update unit configured in this test app
        assert c.post("/api/v1/update", headers=ADMIN_AUTH).status_code == 501
        r = c.request("DELETE", "/api/v1/history", headers=ADMIN_AUTH, json={"confirm": "DELETE"})
        assert r.status_code == 200


def test_empty_read_token_disables_read_token_auth(tmp_path):
    app = _make_app(tmp_path, read_token="")
    with TestClient(app) as c:
        assert c.get("/api/v1/info", headers=READ_AUTH).status_code == 401
        assert c.get("/api/v1/info", headers={"Authorization": "Bearer "}).status_code == 401
        assert c.get("/api/v1/info", headers=ADMIN_AUTH).status_code == 200
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/api/v1/stream?token=") as ws:
            ws.receive_text()
        with (
            pytest.raises(WebSocketDisconnect),
            c.websocket_connect(f"/api/v1/stream?token={READ_TOKEN}") as ws,
        ):
            ws.receive_text()


def test_shared_fail_limit_across_token_read_token_write_and_ws(tmp_path):
    app = _make_app(tmp_path)
    with TestClient(app) as c:
        # Mix failed attempts: 3 write-route attempts with read_token, 3 wrong tokens, 4 failed WS = 10
        r = c.request("DELETE", "/api/v1/history", headers=READ_AUTH, json={"confirm": "DELETE"})
        assert r.status_code == 401
        assert c.post("/api/v1/update", headers=READ_AUTH).status_code == 401
        assert c.get("/api/v1/bench/catalog", headers=READ_AUTH).status_code == 401
        for _ in range(3):
            assert c.get("/api/v1/info", headers={"Authorization": "Bearer wrong-token"}).status_code == 401
        for _ in range(4):
            with (
                pytest.raises(WebSocketDisconnect),
                c.websocket_connect("/api/v1/stream?token=wrong-ws") as ws,
            ):
                ws.receive_text()

        assert FAIL_LIMIT == 10
        # 11th request from this IP is throttled with 429 even with valid read_token OR valid admin token
        assert c.get("/api/v1/info", headers=READ_AUTH).status_code == 429
        assert c.get("/api/v1/info", headers=ADMIN_AUTH).status_code == 429
        assert c.get("/api/v1/bench/catalog", headers=ADMIN_AUTH).status_code == 429
        with (
            pytest.raises(WebSocketDisconnect),
            c.websocket_connect(f"/api/v1/stream?token={READ_TOKEN}") as ws,
        ):
            ws.receive_text()
        with (
            pytest.raises(WebSocketDisconnect),
            c.websocket_connect(f"/api/v1/stream?token={ADMIN_TOKEN}") as ws,
        ):
            ws.receive_text()


def test_tokenless_mode_unchanged_when_read_token_is_set(tmp_path):
    app = _make_app(tmp_path, token="", read_token=READ_TOKEN)
    with TestClient(app, base_url="http://127.0.0.1:29971") as c:
        assert c.get("/api/v1/info").status_code == 200
        assert c.get("/api/v1/info", headers={"Host": "rebind.example:29971"}).status_code == 403
        assert c.get("/api/v1/info", headers={"Origin": "http://127.0.0.1:29971"}).status_code == 403


def test_config_validation_repr_env_and_cli_precedence(tmp_path, monkeypatch):
    # Validation: empty allowed, <16 rejected, non-str rejected, >=16 allowed
    assert AgentConfig().read_token == ""
    AgentConfig(read_token="").validate()
    AgentConfig(read_token="0123456789abcdef").validate()
    with pytest.raises(ValueError, match="read_token must be at least 16 characters"):
        AgentConfig(read_token="too-short").validate()
    with pytest.raises(ValueError):
        AgentConfig(read_token=1234567890123456).validate()  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        AgentConfig(read_token=True).validate()  # type: ignore[arg-type]

    # repr hides read_token
    cfg = AgentConfig(read_token=READ_TOKEN)
    assert READ_TOKEN not in repr(cfg)

    # Env + CLI precedence in load_config
    toml = tmp_path / "agent.toml"
    toml.write_text('token = "file-token-012345678"\nread_token = "file-read-0123456789"\n')
    assert load_config(str(toml)).read_token == "file-read-0123456789"
    # Empty SPARKLINE_READ_TOKEN counts as unset
    assert load_config(str(toml), {}, {"SPARKLINE_READ_TOKEN": ""}).read_token == "file-read-0123456789"
    assert (
        load_config(str(toml), {}, {"SPARKLINE_READ_TOKEN": "env-read-0123456789a"}).read_token
        == "env-read-0123456789a"
    )
    assert (
        load_config(
            str(toml),
            {"read_token": "cli-read-0123456789a"},
            {"SPARKLINE_READ_TOKEN": "env-read-0123456789a"},
        ).read_token
        == "cli-read-0123456789a"
    )

    # CLI main() forwards --read-token / SPARKLINE_READ_TOKEN to load_config and create_app
    seen: dict = {}

    class Fake:
        def __init__(self, *a, **kw):
            pass

        def ordered(self):
            return []

        def publish(self, msg):
            pass

        def node_info(self, c):
            seen["cfg"] = c
            return SimpleNamespace(agent_version="test", gpus=[])

        def start(self):
            pass

        def close(self):
            pass

    for name in ("Collectors", "Sampler", "Store", "BenchRunner"):
        monkeypatch.setattr(agent_main, name, type(name, (Fake,), {}))
    monkeypatch.setattr(agent_main.uvicorn, "run", lambda *a, **kw: None)

    def fake_create_app(*a, **kw):
        seen["create_app_kw"] = kw
        return "app"

    monkeypatch.setattr(agent_main, "create_app", fake_create_app)
    monkeypatch.setenv("SPARKLINE_CONFIG", str(toml))
    monkeypatch.setenv("SPARKLINE_BIND", "127.0.0.1")
    monkeypatch.setenv("SPARKLINE_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("SPARKLINE_READ_TOKEN", "env-read-0123456789a")
    assert agent_main.main([]) == 0
    assert seen["cfg"].read_token == "env-read-0123456789a"
    assert seen["create_app_kw"]["read_token"] == "env-read-0123456789a"

    assert agent_main.main(["--read-token", "cli-read-0123456789a"]) == 0
    assert seen["cfg"].read_token == "cli-read-0123456789a"
    assert seen["create_app_kw"]["read_token"] == "cli-read-0123456789a"


def test_read_token_refused_on_030_recommendations_and_serve_routes(tmp_path, monkeypatch):
    root = tmp_path / "root"
    (root / recommend.TUNE_PATH_UNIT).parent.mkdir(parents=True)
    (root / recommend.TUNE_PATH_UNIT).write_text(
        "[Path]\nDirectoryNotEmpty=/var/lib/sparkline-agent/tune-requests\n"
    )
    (root / tune.REQUEST_DIR).mkdir(parents=True)
    (root / recommend.UNIT_DIR).mkdir(parents=True, exist_ok=True)
    machine = recommend.Host(root, True, lambda: None, lambda _argv: "inactive")

    docker_state = tmp_path / "docker.json"
    docker_state.write_text(json.dumps({"containers": [], "calls": []}))
    monkeypatch.setenv("FAKE_DOCKER_STATE", str(docker_state))

    sampler = Sampler(
        "n1", [FakeGpu(), FakeMem(), FakeCpu()], 1000, ring_seconds=60, store=Store(str(tmp_path / "s"))
    )
    sampler.collect_once()
    bench = BenchRunner(
        "n1",
        node_info,
        lambda: sampler.latest,
        sampler.publish,
        "img:tag",
        str(tmp_path / "bench-work"),
        jobs={"storage-fio": fake("ok")},
        probe=lambda: probes.Env(),
        docker=str(FAKE_DOCKER),
    )
    serve = ServeRunner(
        "n1",
        node_info,
        sampler.publish,
        bench,
        enabled=True,
        owners=["example-org"],
        data_dir=str(tmp_path / "serve-data"),
        hf_cache=str(tmp_path / "hf"),
        docker=str(FAKE_DOCKER),
    )
    app = create_app(
        sampler,
        info,
        ADMIN_TOKEN,
        manage_sampler=False,
        bench=bench,
        machine=machine,
        serve=serve,
        read_token=READ_TOKEN,
    )

    with TestClient(app) as c:
        # read_token is refused (401) on every 0.3.0 recommendations and serve route
        assert c.get("/api/v1/recommendations", headers=READ_AUTH).status_code == 401
        assert c.post("/api/v1/recommendations/gpu-clock-cap/apply", headers=READ_AUTH).status_code == 401
        assert c.post("/api/v1/recommendations/gpu-clock-cap/undo", headers=READ_AUTH).status_code == 401
        assert c.get("/api/v1/serve", headers=READ_AUTH).status_code == 401
        assert c.post("/api/v1/serve/plan", headers=READ_AUTH, json={}).status_code == 401
        assert c.post("/api/v1/serve", headers=READ_AUTH, json={}).status_code == 401
        assert c.post("/api/v1/serve/s1/stop", headers=READ_AUTH).status_code == 401

        # Full admin token succeeds on the same routes
        assert c.get("/api/v1/recommendations", headers=ADMIN_AUTH).status_code == 200
        assert c.post("/api/v1/recommendations/gpu-clock-cap/apply", headers=ADMIN_AUTH).status_code == 202
        (root / tune.APPLIED).mkdir(parents=True, exist_ok=True)
        (root / tune.APPLIED / "gpu-clock-cap").touch()
        assert c.post("/api/v1/recommendations/gpu-clock-cap/undo", headers=ADMIN_AUTH).status_code == 202
        assert c.get("/api/v1/serve", headers=ADMIN_AUTH).status_code == 200
        assert c.post("/api/v1/serve/plan", headers=ADMIN_AUTH, json={}).status_code == 422
        assert c.post("/api/v1/serve", headers=ADMIN_AUTH, json={}).status_code == 422
        assert c.post("/api/v1/serve/s1/stop", headers=ADMIN_AUTH).status_code == 202
