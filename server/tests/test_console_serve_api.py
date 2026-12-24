"""Serving a recipe end to end: fake agents, a fake GitHub and a fake Hugging Face (uvicorn threads) <-> the
real console over real sockets. Everything is asserted through the console's routes and what the fakes
received."""

from __future__ import annotations

import copy
import hashlib
import json
import shutil
import sys
import time
from pathlib import Path

import httpx
import pytest
from websockets.sync.client import connect as ws_connect

sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "console"))
from fakeagent import INFO, ServerThread, bench_defaults, make_fake_agent  # noqa: E402
from fakehub import OWNER, Hub, make_fake_hub, manifest, origins  # noqa: E402
from fakeserve import GIB, PROBLEM, add_serve, serve_defaults  # noqa: E402
from netports import free_ports  # noqa: E402

from sparkline.console import serve as serve_mod  # noqa: E402
from sparkline.console.app import create_app  # noqa: E402
from sparkline.console.config import ConsoleConfig  # noqa: E402

N1, N2, N3, N4, HUB, CONSOLE, CONSOLE2 = free_ports(7)
BROWSER = {"Authorization": "Bearer browser-tok"}
OFF = {"message": "Serving is off on this node", "cause": "serve = false", "fix": "Run install.sh"}
ONE, TWO, BIG, GATED, FLAKY = "One-dgx-spark", "Two-2x-dgx-spark", "Big-dgx-spark", "Gated-dgx-spark", "Flaky"
DONE = ("stopped", "failed")


def info_for(node: str, a: str | None, b: str | None) -> dict:
    info = copy.deepcopy(INFO)
    info["node_id"] = info["hostname"] = node
    rails = [n for n in info["net"] if n["role"] == "interconnect" and n["ipv4"]]
    rails[0]["ipv4"], rails[1]["ipv4"] = [a] if a else [], [b] if b else []
    return info


def fake_agent(node: str, a: str | None = None, b: str | None = None):
    app = make_fake_agent("agent-tok", info=info_for(node, a, b))
    add_serve(app, "agent-tok", node)
    return app


def wait_for(pred, timeout: float, what: str):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = pred()
        if v:
            return v
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def console_cfg(tmp, nodes: dict[str, int]) -> ConsoleConfig:
    return ConsoleConfig.model_validate(
        {
            "token": "browser-tok",
            "agent_token": "agent-tok",
            "recipe_owner": OWNER,
            "nodes": [{"id": n, "url": f"http://127.0.0.1:{p}"} for n, p in nodes.items()],
            "settings": {"stale_after_s": 0.6, "offline_after_s": 2.5, "regression_pct": 5.0},
            "web_dist": str(tmp / "nodist"),
        }
    )


def online(http: httpx.Client) -> bool:
    return all(n["status"] == "online" for n in http.get("/api/v1/cluster").json()["nodes"])


@pytest.fixture(scope="module", autouse=True)
def fast_polls():
    saved = serve_mod.POLL_S, serve_mod.STOP_POLL_S
    serve_mod.POLL_S, serve_mod.STOP_POLL_S = 0.3, 0.05
    yield
    serve_mod.POLL_S, serve_mod.STOP_POLL_S = saved


@pytest.fixture(scope="module")
def hub():
    hub = Hub()
    hub.add(ONE, manifest(disk_gib=10))
    hub.add(TWO, manifest(nodes=2, head_delay_s=1, name="Two Sparks"))
    hub.add(BIG, manifest(min_available_gib=64))
    hub.add(GATED, manifest(model="gated-models/secret"))
    hub.add(FLAKY, manifest(model="flaky-models/unknown"))
    hub.gated = {"gated-models/secret": "manual", "flaky-models/unknown": 503}
    server = ServerThread(make_fake_hub(hub), HUB).start()
    yield hub
    server.stop()


@pytest.fixture(scope="module")
def env(tmp_path_factory, hub, fast_polls):
    apps = {
        "n1": fake_agent("spark1", "203.0.113.1", "192.0.2.1"),
        "n2": fake_agent("spark2", "203.0.113.2", "192.0.2.2"),
        "n3": fake_agent("spark3"),  # no interconnect address
    }
    threads = [ServerThread(apps[n], port).start() for n, port in (("n1", N1), ("n2", N2), ("n3", N3))]
    tmp = tmp_path_factory.mktemp("serve")
    app = create_app(console_cfg(tmp, {"n1": N1, "n2": N2, "n3": N3}), tmp / "data", origins=origins(HUB))
    console = ServerThread(app, CONSOLE).start()
    http = httpx.Client(base_url=f"http://127.0.0.1:{CONSOLE}", headers=BROWSER, timeout=15)
    wait_for(lambda: online(http), 10, "online")
    yield {"apps": apps, "http": http, "hub": hub, "console": app}
    http.close()
    console.stop()
    for t in threads:
        t.stop()


def serves(http: httpx.Client) -> list[dict]:
    return http.get("/api/v1/serves").json()


def reset_agent(app) -> None:
    app.state.serve.update(serve_defaults())
    app.state.serve_current = None
    app.state.serve_serving_ts = None
    for log in (app.state.serve_plans, app.state.serve_starts, app.state.serve_stops):
        log.clear()


@pytest.fixture(autouse=True)
def clean(env):
    yield
    http = env["http"]
    for a in env["apps"].values():
        a.state.serve.update(serve_defaults())
        a.state.bench.update(bench_defaults())
    for s in serves(http):
        if s["status"] not in DONE:
            http.post(f"/api/v1/serves/{s['id']}/stop")
    wait_for(lambda: all(s["status"] in DONE for s in serves(http)), 10, "every serve to end")
    for a in env["apps"].values():
        reset_agent(a)


def preflight(env, repo: str) -> dict:
    r = env["http"].get(f"/api/v1/recipes/{repo}/preflight")
    assert r.status_code == 200, r.text
    return r.json()


def digest(env, repo: str) -> str:
    """Of the recipe's sparkline.toml at its head, which each node is told to expect."""
    hub = env["hub"]
    return hashlib.sha256(hub.files[(repo, hub.heads[repo])].encode()).hexdigest()


def failures(pre: dict) -> dict[tuple[str, str | None], dict]:
    for c in pre["checks"]:
        assert c["ok"] == (c["problem"] is None)
        if not c["ok"]:
            assert all(c["problem"][k] for k in ("message", "cause", "fix")), c
    return {(c["id"], c["node"]): c for c in pre["checks"] if not c["ok"]}


def start(env, repo: str) -> httpx.Response:
    pre = preflight(env, repo)
    body = {"repo": repo, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True}
    return env["http"].post("/api/v1/serves", json=body)


def until(http: httpx.Client, serve_id: str, status: str, timeout: float = 10) -> dict:
    def reached():
        s = next(s for s in serves(http) if s["id"] == serve_id)
        return s if s["status"] == status else None

    return wait_for(reached, timeout, f"serve {serve_id} to be {status}")


def starts(env, node: str) -> list[tuple[float, dict]]:
    return env["apps"][node].state.serve_starts


def stops(env, node: str) -> list[tuple[float, str]]:
    return env["apps"][node].state.serve_stops


# -- preflight ----------------------------------------------------------------------------------------


def test_preflight_shows_the_head_commit_the_node_and_the_commands_that_node_planned(env):
    pre = preflight(env, ONE)
    assert pre["ok"] is True and failures(pre) == {}
    assert [c["id"] for c in pre["checks"]] == ["nodes", "serving", "memory", "port", "busy", "gated", "disk"]
    assert pre["sha"] == env["hub"].heads[ONE] and pre["commit_message"] == f"Tune {ONE}"
    assert pre["commit_ts"] == 1793608200.0  # 2026-11-02T08:30:00Z
    assert pre["recipe"]["repo"] == ONE and pre["recipe"]["servable"] is None
    assert pre["assignments"] == {"n1": 0}, "the first node in the configuration that serves"
    assert pre["steps"] == {
        "n1": [
            {"kind": "run", "argv": ["docker", "run", "-d", "--name", "sparkline-serve-preview-r0", "spark1"]}
        ]
    }
    [planned] = env["apps"]["n1"].state.serve_plans
    assert planned == {
        "serve_id": "preview",
        "owner": OWNER,
        "repo": ONE,
        "sha": pre["sha"],
        "manifest_sha256": digest(env, ONE),
        "facts": {"rank": 0, "nodes": 1, "head_ip": None, "node_ip": None, "iface": None, "hca": None},
    }
    assert not starts(env, "n1"), "a preflight starts nothing"
    commits = [p for p in env["hub"].paths() if f"/{ONE}/commits/" in p]
    assert commits and all("/commits/HEAD" in p for p in commits), "the default branch as it is now"


def test_a_two_node_recipe_takes_the_pair_joined_by_an_interconnect_and_tells_each_its_facts(env):
    pre = preflight(env, TWO)
    assert pre["ok"] is True and pre["assignments"] == {"n1": 0, "n2": 1}
    assert "interconnect" in [c["id"] for c in pre["checks"]]
    assert list(pre["steps"]) == ["n1", "n2"]
    head, worker = (env["apps"][n].state.serve_plans[0]["facts"] for n in ("n1", "n2"))
    shared = {"nodes": 2, "head_ip": "203.0.113.1", "iface": "enp1s0f1np1", "hca": "rocep1s0f1"}
    assert head == shared | {"rank": 0, "node_ip": "203.0.113.1"}
    assert worker == shared | {"rank": 1, "node_ip": "203.0.113.2"}


def test_too_few_nodes_that_serve_blocks_and_says_why_each_other_node_cannot(env):
    env["apps"]["n2"].state.serve["enabled"] = OFF
    env["apps"]["n3"].state.serve["missing"] = True
    pre = preflight(env, TWO)
    failed = failures(pre)
    assert pre["ok"] is False and set(failed) == {("nodes", None), ("serving", "n2"), ("serving", "n3")}
    assert failed["nodes", None]["problem"]["message"] == (
        "This recipe needs 2 nodes that can serve it, and only n1 can"
    )
    assert failed["serving", "n2"]["problem"] == OFF
    old = failed["serving", "n3"]["problem"]
    assert (
        old["message"] == "The agent on n3 is too old to serve recipes" and "sparkline update" in old["fix"]
    )
    assert all(c["blocking"] for c in failed.values())
    assert pre["steps"] == {}


def test_a_node_that_serves_another_owner_does_not_count(env):
    for a in env["apps"].values():
        a.state.serve["owners"] = ["someone-else"]
    failed = failures(preflight(env, ONE))
    assert ("nodes", None) in failed
    p = failed["serving", "n1"]["problem"]
    assert p["message"] == f"n1 does not serve recipes from {OWNER}" and "serve_owners" in p["fix"]


def test_two_nodes_without_an_interconnect_between_them_block(env):
    env["apps"]["n2"].state.serve["enabled"] = OFF
    pre = preflight(env, TWO)
    failed = failures(pre)
    assert pre["ok"] is False and pre["assignments"] == {"n1": 0, "n3": 1}
    assert set(failed) == {("interconnect", "n1"), ("interconnect", "n3")}
    p = failed["interconnect", "n3"]["problem"]
    assert p["message"] == "n3 has no interconnect link to n1" and "Cable" in p["fix"]
    assert pre["steps"] == {} and not env["apps"]["n1"].state.serve_plans


def test_too_little_free_memory_blocks(env):
    pre = preflight(env, BIG)
    [(key, check)] = failures(pre).items()
    assert key == ("memory", "n1") and check["blocking"] and pre["ok"] is False
    assert check["problem"]["message"] == "n1 has too little free memory for this recipe"
    assert check["problem"]["cause"] == "The recipe needs 64 GiB available on each node, and n1 has 30 GiB"


def test_a_one_node_recipe_goes_to_the_first_node_that_could_start_it_now(env):
    env["apps"]["n1"].state.serve["port_in_use"] = True
    pre = preflight(env, ONE)
    assert pre["ok"] is True and pre["assignments"] == {"n2": 0}
    busy = {"serve_id": "0other", "owner": OWNER, "repo": "Other", "sha": "a" * 40, "node_id": "spark2"}
    env["apps"]["n2"].state.serve_current = busy | {"rank": 0, "port": 8000, "status": "serving"}
    assert preflight(env, ONE)["assignments"] == {"n3": 0}


def test_a_port_in_use_on_the_head_blocks(env):
    for a in env["apps"].values():
        a.state.serve["port_in_use"] = True
    pre = preflight(env, ONE)
    [(key, check)] = failures(pre).items()
    assert key == ("port", "n1") and check["blocking"] and pre["ok"] is False
    assert check["problem"]["message"] == "Port 8000 is already in use on n1"


def test_a_node_that_already_serves_or_runs_a_benchmark_blocks(env):
    other = {"serve_id": "0other", "owner": OWNER, "repo": "Other", "sha": "a" * 40, "node_id": "spark1"}
    for a in env["apps"].values():
        a.state.serve_current = other | {"rank": 0, "port": 8000, "status": "serving"}
    [(key, check)] = failures(preflight(env, ONE)).items()
    assert key == ("busy", "n1") and check["blocking"]
    assert check["problem"]["message"] == "n1 is already serving Other"

    for a in env["apps"].values():
        a.state.serve_current = None
        a.state.bench["duration"] = 20.0
    body = {"bench_id": "gpu-matmul", "nodes": ["n1", "n2", "n3"], "params": {}, "confirm": True}
    run = env["http"].post("/api/v1/bench/runs", json=body).json()
    try:
        [(key, check)] = failures(preflight(env, ONE)).items()
        assert key == ("busy", "n1") and check["problem"]["message"] == "A benchmark is running on n1"
    finally:
        env["http"].post(f"/api/v1/bench/runs/{run['id']}/cancel")
        wait_for(
            lambda: env["http"].get(f"/api/v1/bench/runs/{run['id']}").json()["status"] == "cancelled",
            10,
            "the benchmark to end",
        )


def test_a_gated_model_blocks_a_node_without_a_token(env):
    pre = preflight(env, GATED)
    [(key, check)] = failures(pre).items()
    assert key == ("gated", "n1") and check["blocking"] and pre["ok"] is False
    p = check["problem"]
    assert p["message"] == "gated-models/secret is gated, and n1 has no Hugging Face token"
    assert "https://huggingface.co/gated-models/secret" in p["fix"] and "hf_token" in p["fix"]

    env["apps"]["n1"].state.serve["hf_token"] = True
    assert preflight(env, GATED)["ok"] is True


def test_hugging_face_giving_no_answer_is_a_warning_not_a_block(env):
    pre = preflight(env, FLAKY)
    [(key, check)] = failures(pre).items()
    assert key == ("gated", None) and check["blocking"] is False and pre["ok"] is True
    assert "flaky-models/unknown" in check["problem"]["message"]


def test_little_free_disk_is_a_warning_not_a_block(env):
    env["apps"]["n1"].state.serve["free_bytes"] = 3 * GIB
    pre = preflight(env, ONE)
    [(key, check)] = failures(pre).items()
    assert key == ("disk", "n1") and check["blocking"] is False and pre["ok"] is True
    assert "needs 10 GiB" in check["problem"]["cause"] and "3 GiB free" in check["problem"]["cause"]


def test_a_node_that_refuses_to_plan_the_recipe_blocks_with_its_own_problem(env):
    env["apps"]["n1"].state.serve["plan_reject"] = 422
    pre = preflight(env, ONE)
    [(key, check)] = failures(pre).items()
    assert key == ("serving", "n1") and pre["ok"] is False and pre["steps"] == {}
    assert check["problem"]["message"] == "spark1 refused"


# -- create -------------------------------------------------------------------------------------------


def test_a_start_is_refused_when_the_head_commit_moved_since_the_preflight(env):
    seen = preflight(env, ONE)["sha"]
    moved = env["hub"].push(ONE, manifest(disk_gib=10, start_timeout_min=20))
    r = env["http"].post(
        "/api/v1/serves", json={"repo": ONE, "sha": seen, "assignments": {"n1": 0}, "confirm": True}
    )
    assert r.status_code == 409
    p = r.json()["problem"]
    assert p["message"] == "The recipe changed since you looked" and "again" in p["fix"]
    assert moved[:12] in p["cause"] and seen[:12] in p["cause"]
    assert not starts(env, "n1") and serves(env["http"]) == []
    assert preflight(env, ONE)["sha"] == moved


def test_a_start_is_refused_with_the_problem_of_the_check_that_blocks_it(env):
    r = start(env, BIG)
    assert r.status_code == 409
    assert r.json()["problem"]["message"] == "n1 has too little free memory for this recipe"
    assert not starts(env, "n1")


# -- one node -----------------------------------------------------------------------------------------


def test_one_node_serve_starts_serves_and_stops(env):
    http = env["http"]
    before = {e["id"] for e in http.get("/api/v1/events?limit=50").json()}
    r = start(env, ONE)
    assert r.status_code == 201
    serve = r.json()
    assert serve["status"] == "starting" and serve["head"] == "n1" and list(serve["nodes"]) == ["n1"]
    assert (serve["owner"], serve["repo"], serve["port"]) == (OWNER, ONE, 8000)

    done = until(http, serve["id"], "serving")
    assert done["phase"] == "Serving" and done["nodes"]["n1"]["status"] == "serving"
    assert done["nodes"]["n1"]["node_id"] == "n1", "under the console's name for the node"
    [(_, sent)] = starts(env, "n1")
    assert sent == {
        "serve_id": serve["id"],
        "owner": OWNER,
        "repo": ONE,
        "sha": serve["sha"],
        "manifest_sha256": digest(env, ONE),
        "facts": {"rank": 0, "nodes": 1, "head_ip": None, "node_ip": None, "iface": None, "hca": None},
    }
    assert serves(http)[0]["id"] == serve["id"]

    for other in ("n2", "n3"):
        env["apps"][other].state.serve["port_in_use"] = True
    second = start(env, ONE)
    assert second.status_code == 409 and second.json()["problem"]["message"].startswith(
        "n1 is already serving"
    )

    r = http.post(f"/api/v1/serves/{serve['id']}/stop")
    assert r.status_code == 202 and r.json()["status"] in ("stopping", "stopped")
    ended = until(http, serve["id"], "stopped")
    assert ended["error"] is None and ended["finished_ts"] and ended["nodes"]["n1"]["status"] == "stopped"
    assert [sid for _, sid in stops(env, "n1")] == [serve["id"]]

    again = http.post(f"/api/v1/serves/{serve['id']}/stop")  # idempotent, and the node is not asked again
    assert again.status_code == 202 and again.json()["status"] == "stopped"
    assert len(stops(env, "n1")) == 1
    assert http.post("/api/v1/serves/0nosuchserve/stop").status_code == 404

    titles = [e["title"] for e in http.get("/api/v1/events?limit=50").json() if e["id"] not in before]
    assert f"Recipe serving: {ONE} on n1" in titles and f"Recipe stopped: {ONE} on n1" in titles


def test_a_serve_is_followed_by_asking_when_the_agent_pushes_nothing(env):
    env["apps"]["n1"].state.serve["stream"] = False
    serve = start(env, ONE).json()
    assert until(env["http"], serve["id"], "serving")["nodes"]["n1"]["phase"] == "Serving"


def test_a_container_that_is_gone_fails_the_serve(env):
    serve = start(env, ONE).json()
    until(env["http"], serve["id"], "serving")
    env["apps"]["n1"].state.serve_current = None  # removed at the node
    failed = until(env["http"], serve["id"], "failed")
    assert failed["error"]["message"] == f"n1 no longer runs {ONE}"
    assert failed["nodes"]["n1"]["status"] == "failed" and failed["finished_ts"]


def test_browsers_are_told_as_the_serve_changes(env):
    env["apps"]["n1"].state.serve["start_s"] = 1.2  # longer than the gap between two broadcasts
    with ws_connect(f"ws://127.0.0.1:{CONSOLE}/api/v1/stream", additional_headers=BROWSER) as ws:
        serve = start(env, ONE).json()
        seen: list[dict] = []
        deadline = time.time() + 10
        while time.time() < deadline and (not seen or seen[-1]["status"] != "serving"):
            msg = json.loads(ws.recv(timeout=5))
            if msg["type"] == "serve" and msg["serve"]["id"] == serve["id"]:
                seen.append(msg["serve"])
        env["http"].post(f"/api/v1/serves/{serve['id']}/stop")
        while time.time() < deadline and seen[-1]["status"] != "stopped":
            msg = json.loads(ws.recv(timeout=5))
            if msg["type"] == "serve":
                seen.append(msg["serve"])
    statuses = [s["status"] for s in seen]
    assert statuses[0] == "starting" and "serving" in statuses and statuses[-1] == "stopped"
    assert "Pulling the image" in [s["phase"] for s in seen]


# -- two nodes ----------------------------------------------------------------------------------------


def test_two_nodes_start_worker_first_then_the_head_after_the_delay_and_stop_head_first(env):
    http = env["http"]
    env["apps"]["n2"].state.serve["start_s"] = 0.6
    serve = start(env, TWO).json()
    assert serve["head"] == "n1" and {n: s["rank"] for n, s in serve["nodes"].items()} == {"n1": 0, "n2": 1}
    assert serve["name"] == "Two Sparks" and serve["phase"].startswith("n2: ")

    waiting = wait_for(lambda: env["apps"]["n2"].state.serve_serving_ts, 5, "the worker to serve")
    assert not starts(env, "n1"), "the head waits for the worker"
    assert until(http, serve["id"], "starting")["nodes"]["n2"]["status"] == "serving"

    done = until(http, serve["id"], "serving")
    assert {n: s["status"] for n, s in done["nodes"].items()} == {"n1": "serving", "n2": "serving"}
    [(t_worker, worker)] = starts(env, "n2")
    [(t_head, head)] = starts(env, "n1")
    assert worker["facts"]["rank"] == 1 and head["facts"]["rank"] == 0
    assert worker["serve_id"] == head["serve_id"] == serve["id"]
    assert head["facts"]["head_ip"] == worker["facts"]["head_ip"] == "203.0.113.1"
    assert t_worker < waiting and t_head - waiting >= 1.0, "head_delay_s after the worker served"

    http.post(f"/api/v1/serves/{serve['id']}/stop")
    until(http, serve["id"], "stopped")
    assert stops(env, "n1")[0][0] < stops(env, "n2")[0][0], "rank 0 is stopped first"


def test_a_stop_during_the_start_never_starts_the_head(env):
    http = env["http"]
    env["apps"]["n2"].state.serve["start_s"] = 5.0
    serve = start(env, TWO).json()
    wait_for(lambda: starts(env, "n2"), 5, "the worker's start")
    assert http.post(f"/api/v1/serves/{serve['id']}/stop").status_code == 202
    ended = until(http, serve["id"], "stopped")
    assert not starts(env, "n1") and [sid for _, sid in stops(env, "n2")] == [serve["id"]]
    assert {s["status"] for s in ended["nodes"].values()} == {"stopped"}
    # The head had nothing to stop, and its answer says nothing of the recipe: the serve keeps what it was.
    assert {n: (s["repo"], s["rank"], s["port"]) for n, s in ended["nodes"].items()} == {
        "n1": (TWO, 0, 8000),
        "n2": (TWO, 1, 8000),
    }


def test_a_node_that_fails_stops_every_rank_and_the_serve_fails_with_its_problem(env):
    http = env["http"]
    env["apps"]["n1"].state.serve["fail"] = True
    serve = start(env, TWO).json()
    failed = until(http, serve["id"], "failed", 15)
    assert failed["error"] == PROBLEM and failed["nodes"]["n1"]["status"] == "failed"
    assert failed["nodes"]["n2"]["status"] == "stopped"
    assert [sid for _, sid in stops(env, "n2")] == [serve["id"]]
    warned = [e for e in http.get("/api/v1/events?limit=5").json() if e["severity"] == "warning"]
    assert warned[0]["title"] == "Recipe failed: Two Sparks on n1, n2"
    assert PROBLEM["message"] in warned[0]["detail"]


def test_a_node_that_does_not_answer_a_stop_does_not_hold_up_the_other(env, monkeypatch):
    http, backend = env["http"], env["console"].state.serve.backend
    serve = start(env, TWO).json()
    until(http, serve["id"], "serving", 15)
    reach, away = backend.stop, True

    async def stop(node: str, serve_id: str):
        if node == "n1" and away:
            raise serve_mod.ServeError(
                503, serve_mod.Problem(message="n1 is unreachable", cause="down", fix="wait")
            )
        return await reach(node, serve_id)

    monkeypatch.setattr(backend, "stop", stop)
    http.post(f"/api/v1/serves/{serve['id']}/stop")
    wait_for(lambda: stops(env, "n2"), 10, "the worker to be asked")
    assert next(s for s in serves(http) if s["id"] == serve["id"])["status"] == "stopping"
    away = False
    until(http, serve["id"], "stopped")


def test_a_stop_while_docker_does_not_answer_is_asked_again_until_it_does(env):
    http = env["http"]
    serve = start(env, ONE).json()
    until(http, serve["id"], "serving")
    env["apps"]["n1"].state.serve["stop_reject"] = 503  # as the agent answers when `docker ps` fails
    http.post(f"/api/v1/serves/{serve['id']}/stop")
    wait_for(lambda: len(stops(env, "n1")) >= 3, 10, "the stop to be asked again")
    assert next(s for s in serves(http) if s["id"] == serve["id"])["status"] == "stopping"
    env["apps"]["n1"].state.serve["stop_reject"] = None
    until(http, serve["id"], "stopped")


def test_a_start_on_other_nodes_than_the_dialog_showed_is_refused(env):
    pre = preflight(env, ONE)
    env["apps"]["n1"].state.serve["port_in_use"] = True  # while the dialog is open
    body = {"repo": ONE, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True}
    r = env["http"].post("/api/v1/serves", json=body)
    assert r.status_code == 409 and r.json()["problem"]["message"] == "The nodes changed since you looked"
    assert (
        r.json()["problem"]["cause"] == "The start was confirmed for n1, and the recipe would now run on n2"
    )
    assert not starts(env, "n1") and not starts(env, "n2")


def test_a_container_that_cannot_be_removed_ends_the_stop_with_the_nodes_problem(env):
    http = env["http"]
    serve = start(env, ONE).json()
    until(http, serve["id"], "serving")
    env["apps"]["n1"].state.serve["stuck"] = True
    http.post(f"/api/v1/serves/{serve['id']}/stop")
    assert until(http, serve["id"], "failed")["error"] == PROBLEM


def test_a_refused_start_stops_what_was_started_and_fails_the_serve(env):
    http = env["http"]
    env["apps"]["n1"].state.serve["reject"] = 409
    serve = start(env, TWO).json()
    failed = until(http, serve["id"], "failed", 15)
    assert failed["error"]["message"] == "spark1 refused"
    assert failed["nodes"]["n2"]["status"] == "stopped" and stops(env, "n2")


# -- restarts -----------------------------------------------------------------------------------------


def test_after_a_restart_the_console_follows_adopts_or_fails_what_the_agents_report(tmp_path, hub):
    agent_app = fake_agent("spark4")
    agent = ServerThread(agent_app, N4).start()
    cfg = console_cfg(tmp_path, {"n4": N4})
    http = httpx.Client(base_url=f"http://127.0.0.1:{CONSOLE2}", headers=BROWSER, timeout=15)
    data = tmp_path / "data"

    def boot(cfg: ConsoleConfig = cfg) -> ServerThread:
        c = ServerThread(create_app(cfg, data, origins=origins(HUB)), CONSOLE2).start()
        wait_for(lambda: online(http), 10, "online")
        return c

    console = None
    try:
        console = boot()
        kept = start({"http": http}, ONE).json()
        until(http, kept["id"], "serving")
        console.stop()  # the node keeps serving
        console = boot()
        assert until(http, kept["id"], "serving")["nodes"]["n4"]["status"] == "serving"

        console.stop()
        shutil.rmtree(data)  # the database is lost; the container is not
        console = boot()
        adopted = wait_for(lambda: serves(http), 10, "the serve the agent reports")[0]
        assert adopted["id"] == kept["id"] and (adopted["repo"], adopted["head"]) == (ONE, "n4")
        assert adopted["capacity"] is None
        until(http, kept["id"], "serving")
        assert http.post(f"/api/v1/serves/{kept['id']}/stop").status_code == 202
        until(http, kept["id"], "stopped")
        assert [sid for _, sid in agent_app.state.serve_stops] == [kept["id"]]

        reset_agent(agent_app)
        lost = start({"http": http}, ONE).json()
        until(http, lost["id"], "serving")
        console.stop()
        agent_app.state.serve_current = None  # the container went away while the console was down
        console = boot()
        failed = until(http, lost["id"], "failed")
        assert failed["error"]["message"] == f"n4 no longer runs {ONE}"

        reset_agent(agent_app)
        orphan = start({"http": http}, ONE).json()
        until(http, orphan["id"], "serving")
        console.stop()
        console = boot(console_cfg(tmp_path, {}))  # the node was taken out of console.toml
        assert until(http, orphan["id"], "serving")["head"] == "n4"
        assert http.post(f"/api/v1/serves/{orphan['id']}/stop").status_code == 202
        failed = until(http, orphan["id"], "failed")
        assert failed["error"]["message"] == "n4 is no longer in the console configuration"
        assert not agent_app.state.serve_stops
    finally:
        if console:
            console.stop()
        http.close()
        agent.stop()


def test_stop_timeout_bounds_unreachable_node_and_releases_healthy_peer(env, monkeypatch):
    http, mgr = env["http"], env["console"].state.serve
    monkeypatch.setattr(serve_mod, "STOP_TIMEOUT_S", 0.4)
    serve = start(env, TWO).json()
    until(http, serve["id"], "serving", 15)
    reach = mgr.backend.stop

    async def stop(node: str, serve_id: str):
        if node == "n1":
            raise serve_mod.ServeError(
                503, serve_mod.Problem(message="n1 is unreachable", cause="down", fix="wait")
            )
        return await reach(node, serve_id)

    monkeypatch.setattr(mgr.backend, "stop", stop)
    assert http.post(f"/api/v1/serves/{serve['id']}/stop").status_code == 202
    # Healthy peer n2 is stopped and released from ClusterWorkload while n1 is retrying,
    # and once STOP_TIMEOUT_S elapses the serve transitions to failed instead of spinning forever.
    failed = until(http, serve["id"], "failed", 10)
    assert failed["nodes"]["n2"]["status"] == "stopped"
    assert failed["nodes"]["n1"]["status"] == "failed"
    assert mgr.workload.bench_conflict("n2") is None


def test_ask_never_overwrites_terminal_serve_row_and_stops_stray_container(env):
    http, mgr = env["http"], env["console"].state.serve
    serve = start(env, ONE).json()
    until(http, serve["id"], "serving")
    assert http.post(f"/api/v1/serves/{serve['id']}/stop").status_code == 202
    until(http, serve["id"], "stopped")
    # Simulate a stray container reporting the already-stopped serve_id when the agent reconnects.
    env["apps"]["n1"].state.serve_current = {
        "serve_id": serve["id"],
        "owner": OWNER,
        "repo": ONE,
        "sha": serve["sha"],
        "node_id": "n1",
        "rank": 0,
        "status": "serving",
        "phase": "Serving",
        "port": 8000,
        "url": "http://10.0.0.1:8000",
    }
    before_stops = len(stops(env, "n1"))
    # Bump connected_at so _watch() runs _ask("n1") on the console event loop.
    src = mgr.cluster.sources["n1"]
    src.connected_at = (src.connected_at or 0.0) + 1.0
    wait_for(lambda: len(stops(env, "n1")) > before_stops, 5, "stray container stop")
    # Stored serve remains stopped and was never re-adopted into active.
    assert serve["id"] not in mgr.active
    assert mgr.store.get(serve["id"]).status == "stopped"
    # Verify serves_status index exists on ServeStore.
    idxs = {
        r[0] for r in mgr.store.db.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
    }
    assert "serves_status" in idxs
