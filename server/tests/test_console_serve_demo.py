"""--demo recipes end to end through the console's routes: the invented catalog, a blocked preflight, a serve
that walks its phases, shows as a model server and stops. All of it without a request leaving the process."""

from __future__ import annotations

import time

import httpx
import pytest
from fastapi.testclient import TestClient

from sparkline.console.app import create_app
from sparkline.console.config import ConsoleConfig

PICO, DUO = "Demo-Pico-4B-NVFP4-dgx-spark", "Demo-Duo-90B-EXL3-2x-dgx-spark"
TITAN, DRAFT = "Demo-Titan-400B-NVFP4-dgx-spark", "Demo-Draft-12B-dgx-spark"


@pytest.fixture
def outbound(monkeypatch):
    """Every request httpx would send, which is how the console reaches GitHub, Hugging Face and agents."""
    sent: list[str] = []

    async def record(self, request: httpx.Request) -> httpx.Response:
        sent.append(str(request.url))
        raise httpx.ConnectError("the demo must not send requests")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", record)
    return sent


@pytest.fixture(params=["dgx", "mixed"])
def demo(request, tmp_path, outbound):
    cfg = ConsoleConfig(web_dist=tmp_path / "nodist")
    with TestClient(create_app(cfg, tmp_path / "data", demo=True, fleet=request.param)) as c:
        deadline = time.time() + 10
        while not all(n["status"] == "online" for n in c.get("/api/v1/cluster").json()["nodes"]):
            assert time.time() < deadline, "demo nodes did not come online"
            time.sleep(0.1)
        yield c
    assert outbound == []


def until(demo, serve_id: str, status: str, timeout: float = 20) -> list[dict]:
    """Every distinct state of the serve on the way to ``status``."""
    seen: list[dict] = []
    deadline = time.time() + timeout
    while time.time() < deadline:
        s = next(s for s in demo.get("/api/v1/serves").json() if s["id"] == serve_id)
        if not seen or s != seen[-1]:
            seen.append(s)
        if s["status"] == status:
            return seen
        time.sleep(0.1)
    raise AssertionError(f"serve never became {status}: {[(s['status'], s['phase']) for s in seen]}")


def model_servers(demo, node: str) -> list[dict]:
    return demo.app.state.cluster.sources[node].latest_sample().model_dump()["llm"]


def test_the_demo_catalog_is_invented_and_covers_each_state_the_page_shows(demo):
    view = demo.get("/api/v1/recipes?refresh=1").json()
    assert view["owner"] == "sparkline-demo" and view["problem"] is None and view["fetched_ts"]
    by = {r["repo"]: r for r in view["recipes"]}
    assert list(by) == [PICO, DUO, TITAN, DRAFT]
    assert all(r["repo"].startswith("Demo-") and r["url"] == "" for r in by.values()), "nothing to mistake"
    assert (by[PICO]["nodes"], by[PICO]["servable"]) == (1, None)
    assert (by[DUO]["nodes"], by[DUO]["servable"]) == (2, None)
    assert by[PICO]["capacity"]["ranks"] == 1
    assert by[DUO]["capacity"]["ranks"] == 2
    assert by[TITAN]["capacity"] is None and by[DRAFT]["capacity"] is None
    assert by[TITAN]["servable"] is None and by[TITAN]["min_available_gib"] > 100
    assert "sparkline.toml" in by[DRAFT]["servable"]["cause"] and by[DRAFT]["nodes"] is None

    blocked = demo.get(f"/api/v1/recipes/{TITAN}/preflight").json()
    [failed] = [c for c in blocked["checks"] if not c["ok"]]
    assert blocked["ok"] is False and (failed["id"], failed["node"], failed["blocking"]) == (
        "memory",
        "spark1",
        True,
    )
    r = demo.post(
        "/api/v1/serves",
        json={"repo": TITAN, "sha": blocked["sha"], "assignments": blocked["assignments"], "confirm": True},
    )
    assert r.status_code == 409 and r.json()["problem"] == failed["problem"]

    r = demo.get(f"/api/v1/recipes/{DRAFT}/preflight")
    assert r.status_code == 409 and r.json()["problem"] == by[DRAFT]["servable"]


@pytest.mark.parametrize("problem", ["collector", "reconnected", "during_plan"])
def test_preflight_needs_current_memory_on_every_rank(demo, monkeypatch, problem):
    src = demo.app.state.cluster.sources["spark2"]
    sample = src.latest_sample()
    assert sample is not None
    path = f"/api/v1/recipes/{DUO}/preflight"
    pre = demo.get(path).json()
    assert pre["ok"]
    body = {"repo": DUO, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True}
    if problem == "collector":
        bad = sample.model_copy(update={"errors": {"mem": "reused last reading"}})
        monkeypatch.setattr(src, "latest_sample", lambda: bad)
    elif problem == "reconnected":
        monkeypatch.setattr(src, "connected_mono", time.monotonic() + 60)
    else:
        backend = demo.app.state.serve.backend
        original = backend.plan

        async def lose_memory(node, request):
            steps = await original(node, request)
            if node == "spark2":
                depleted = sample.model_copy(update={"mem": sample.mem.model_copy(update={"available": 1})})
                monkeypatch.setattr(src, "latest_sample", lambda: depleted)
            return steps

        monkeypatch.setattr(backend, "plan", lose_memory)
    response = demo.post("/api/v1/serves", json=body)
    assert response.status_code == 409
    assert "memory" in response.json()["problem"]["message"]
    assert "spark2" in response.json()["problem"]["message"]
    assert not demo.app.state.serve.active
    assert not demo.get(path).json()["ok"]


def test_a_demo_preflight_shows_the_commands_the_real_planner_writes(demo):
    pre = demo.get(f"/api/v1/recipes/{DUO}/preflight").json()
    assert pre["ok"] is True and pre["assignments"] == {"spark1": 0, "spark2": 1}
    assert [s["kind"] for s in pre["steps"]["spark1"]] == ["pull", "download", "run", "ready"]
    assert [s["kind"] for s in pre["steps"]["spark2"]] == ["pull", "download", "run"]
    run = pre["steps"]["spark2"][-1]["argv"]
    assert (
        run[:3] == ["docker", "run", "-d"]
        and f"sparkline.serve.recipe=sparkline-demo/{DUO}@{pre['sha']}" in run
    )
    assert run[-4:] == ["--head-address", "203.0.113.1", "--rdma-device", "rocep1s0f1"]


def test_a_profiled_demo_recipe_shares_the_cache_between_its_ranks(demo):
    pre = demo.get(f"/api/v1/recipes/{DUO}/preflight").json()
    profile = pre["recipe"]["capacity"]
    assert profile["pool_tokens"] == 1179648 and profile["context_tokens"] == 262144
    body = {"profile": profile, "node_ids": list(pre["assignments"])}
    recommendation = demo.post("/api/v1/fit/plan", json=body).json()["recommended"]
    assert recommendation["placement"] == "tp2"
    assert (recommendation["agents"], recommendation["context_tokens"]) == (6, 192 * 1024)
    assert {a["node_id"] for a in recommendation["allocations"]} == set(pre["assignments"])
    assert all(a["required_bytes"] == 20 * 2**30 for a in recommendation["allocations"])


def test_a_demo_serve_walks_the_phases_shows_as_a_model_server_and_stops(demo):
    pre = demo.get(f"/api/v1/recipes/{PICO}/preflight").json()
    assert pre["ok"] is True and pre["assignments"] == {"spark1": 0}
    r = demo.post(
        "/api/v1/serves",
        json={"repo": PICO, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True},
    )
    assert r.status_code == 201
    serve = r.json()
    assert (serve["status"], serve["head"], serve["name"]) == ("starting", "spark1", "Demo Pico 4B NVFP4")

    seen = until(demo, serve["id"], "serving")
    phases = [s["phase"] for s in seen]
    for phase in ("Pulling the image", "Downloading weights", "Waiting for the API to answer", "Serving"):
        assert phase in phases
    assert seen[-1]["nodes"]["spark1"]["log_tail"][-1] == "Answering on port 8010"

    deadline = time.time() + 5
    while 8010 not in [s["port"] for s in model_servers(demo, "spark1")]:
        assert time.time() < deadline, "the served model never showed as a model server"
        time.sleep(0.1)
    [server] = [s for s in model_servers(demo, "spark1") if s["port"] == 8010]
    assert server["models"][0]["name"] == "demo-models/Pico-4B-NVFP4" and server["values"]["up"] == 1.0
    assert server["models"][0]["id_shortened"] is False
    assert server["models"][0]["served_context_tokens"] == pre["recipe"]["capacity"]["context_tokens"]
    assert server["values"]["mem_bytes"] == pre["recipe"]["capacity"]["bytes_per_rank"]
    assert server["mem_source"] == "server"

    busy = demo.get(f"/api/v1/recipes/{DUO}/preflight").json()
    assert {(c["id"], c["node"]) for c in busy["checks"] if not c["ok"]} == {
        ("busy", "spark1"),
        ("memory", "spark1"),
    }

    assert demo.post(f"/api/v1/serves/{serve['id']}/stop").status_code == 202
    ended = until(demo, serve["id"], "stopped")[-1]
    assert ended["error"] is None and ended["nodes"]["spark1"]["status"] == "stopped"
    assert demo.post(f"/api/v1/serves/{serve['id']}/stop").json()["status"] == "stopped"
    while 8010 in [s["port"] for s in model_servers(demo, "spark1")]:
        assert time.time() < deadline + 5, "the stopped model server is still shown"
        time.sleep(0.1)
    assert demo.get(f"/api/v1/recipes/{DUO}/preflight").json()["ok"] is True
