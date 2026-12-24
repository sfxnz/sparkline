"""Serving a recipe with both halves real: the console app and one sparkline-agent app per node, each a
uvicorn thread on loopback, joined as in production (the console's HTTP client to the agent's serve routes,
and the agent's WebSocket stream). Only the world outside Sparkline is faked: each node's docker CLI, GitHub
(the repository list, sparkline.toml and the commit's tarball, from one fake), Hugging Face, the machine
under each agent (the recorded GB10) and the model server's port.

Everything is driven through the console's browser-facing routes, and asserted on what those routes show
and on what each node's Docker was asked to do.
"""

from __future__ import annotations

import fcntl
import json
import os
import shlex
import sqlite3
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import closing
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI, Response
from netports import free_ports
from platforms import GB10
from test_agent_bench_runner import FAKE_DOCKER
from test_agent_serve import SECRET, archive, listening

sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "console"))
from fakeagent import ServerThread  # noqa: E402
from fakehub import IMAGE, OWNER, Hub, make_fake_hub, manifest, origins  # noqa: E402

from sparkline.agent.app import create_app as create_agent  # noqa: E402
from sparkline.agent.bench import probes  # noqa: E402
from sparkline.agent.bench.runner import BenchRunner  # noqa: E402
from sparkline.agent.config import AgentConfig  # noqa: E402
from sparkline.agent.info import Collectors  # noqa: E402
from sparkline.agent.sampler import Sampler  # noqa: E402
from sparkline.agent.serve import ServeRunner  # noqa: E402
from sparkline.agent.sources import recorded  # noqa: E402
from sparkline.console import serve as console_serve  # noqa: E402
from sparkline.console.app import create_app as create_console  # noqa: E402
from sparkline.console.config import ConsoleConfig  # noqa: E402

# Loopback ports of the servers this test runs, and the port its recipes serve on.
CONSOLE, HUB, AGENT1, AGENT2, MODEL_PORT = free_ports(5)
BROWSER = {"Authorization": "Bearer browser-token"}
AGENT_TOKEN = "agent-token-of-this-test"
ONE, TWO = "One-dgx-spark", "Two-2x-dgx-spark"
WEIGHTS = "open-models/tiny"
RAIL_A, RDMA_A = "enp1s0f1np1", "rocep1s0f1"  # the GB10 recording's first interconnect port
TWO_NODES = manifest(nodes=2, port=MODEL_PORT) + (
    'head_args = ["--listen", "{node_ip}"]\n'
    'worker_args = ["--head", "{head_ip}", "--iface", "{iface}", "--hca", "{hca}"]\n'
)
REFUSED = [
    f"Cannot access gated repo for url https://huggingface.co/{WEIGHTS}/resolve/main/config.json.",
    f"Access to model {WEIGHTS} is restricted and you are not in the authorized list.",
]


def wait_for[T](check: Callable[[], T], what: str, timeout: float = 20.0) -> T:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if got := check():
            return got
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {what}")


class Node:
    """A DGX Spark: its agent, built as agent/main.py builds it, over the recorded GB10 in place of this
    machine, a Docker of its own (the fake CLI over one state file) and the fake GitHub."""

    def __init__(
        self,
        tmp: Path,
        node_id: str,
        port: int,
        *,
        serving: bool = True,
        rail_a: str | None = None,
        hf_token: str = "",
    ) -> None:
        self.id, self.port = node_id, port
        self.docker_state = tmp / f"{node_id}-docker.json"
        self.docker_state.write_text(json.dumps({"containers": [], "calls": []}))
        # Every command also goes to one log shared by all nodes, which is what orders them across nodes.
        cli = tmp / f"{node_id}-docker"
        cli.write_text(
            "#!/bin/sh\n"
            f'echo "{node_id} $1 $2" >> {shlex.quote(str(tmp / "docker.log"))}\n'
            f"FAKE_DOCKER_STATE={shlex.quote(str(self.docker_state))} "
            f'exec {shlex.quote(sys.executable)} {shlex.quote(str(FAKE_DOCKER))} "$@"\n'
        )
        cli.chmod(0o755)
        cfg = AgentConfig(
            node_id=node_id,
            token=AGENT_TOKEN,
            interval_ms=250,
            data_dir=str(tmp / node_id),
            serve=serving,
            serve_owners=[OWNER],
            hf_token=hf_token,
        )
        cfg.validate()
        self.hf_cache = cfg.hf_cache_dir
        collectors = Collectors(cfg, recorded(GB10))
        info = collectors.node_info(cfg)
        if rail_a is not None:  # this node's end of the cable: an address the agent accepts as private
            net = [n.model_copy(update={"ipv4": [rail_a]}) if n.name == RAIL_A else n for n in info.net]
            info = info.model_copy(update={"net": net})
        sampler = Sampler(cfg.node_id, collectors.ordered(), cfg.interval_ms)
        bench = BenchRunner(
            cfg.node_id,
            lambda: info,
            lambda: sampler.latest,
            sampler.publish,
            cfg.bench_image,
            cfg.bench_dir,
            probe=lambda: probes.Env(),
            docker=str(cli),
        )
        serve = ServeRunner(
            cfg.node_id,
            lambda: info,
            sampler.publish,
            bench,
            enabled=cfg.serve,
            owners=cfg.serve_owners,
            data_dir=cfg.data_dir,
            hf_cache=cfg.hf_cache_dir,
            hf_token=cfg.hf_token,
            docker=str(cli),
            github=f"http://127.0.0.1:{HUB}/codeload",
            poll_s=0.05,
            watch_s=0.2,
        )
        self.app = create_agent(
            sampler, lambda: info, cfg.token, bench=bench, serve=serve, close=collectors.close
        )

    def docker(self) -> dict[str, Any]:
        return json.loads(self.docker_state.read_text())

    def containers(self) -> list[str]:
        return [c["name"] for c in self.docker()["containers"]]

    def ran(self) -> list[list[str]]:
        """The commands that pull, build or run something, in order."""
        return [c for c in self.docker()["calls"] if c[0] in ("pull", "build", "run")]

    def edit(self, change: Callable[[dict[str, Any]], None]) -> None:
        """Change the fake Docker's state as the fake does: under its lock, so no update is lost."""
        with open(f"{self.docker_state}.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = self.docker()
            change(state)
            tmp = self.docker_state.with_suffix(".tmp")
            tmp.write_text(json.dumps(state))
            os.replace(tmp, self.docker_state)


class Lab:
    """The fake GitHub and Hugging Face, the nodes, and the console that watches them."""

    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.hub = Hub()
        self.nodes: dict[str, Node] = {}
        self.console_thread: ServerThread | None = None
        self.http: httpx.Client | None = None
        hub_app = make_fake_hub(self.hub)
        add_tarballs(hub_app, self.hub)
        self.threads = [ServerThread(hub_app, HUB).start()]

    def node(self, node_id: str, port: int, **kw: Any) -> Node:
        node = self.nodes[node_id] = Node(self.tmp, node_id, port, **kw)
        self.threads.append(ServerThread(node.app, port).start())
        return node

    def console(self) -> httpx.Client:
        """A console process over the lab's data directory, with every node online. A second call is a
        restart: a new app on the same store."""
        self.stop_console()
        cfg = ConsoleConfig.model_validate(
            {
                "token": BROWSER["Authorization"].removeprefix("Bearer "),
                "agent_token": AGENT_TOKEN,
                "recipe_owner": OWNER,
                "nodes": [{"id": n.id, "url": f"http://127.0.0.1:{n.port}"} for n in self.nodes.values()],
                "web_dist": str(self.tmp / "nodist"),
            }
        )
        app = create_console(cfg, self.tmp / "console", origins=origins(HUB))
        self.console_thread = ServerThread(app, CONSOLE).start()
        http = self.http = httpx.Client(base_url=f"http://127.0.0.1:{CONSOLE}", headers=BROWSER, timeout=15)
        wait_for(
            lambda: all(n["status"] == "online" for n in http.get("/api/v1/cluster").json()["nodes"]),
            "every node to be online",
        )
        return http

    def stop_console(self) -> None:
        if self.http is not None:
            self.http.close()
        if self.console_thread is not None:
            self.console_thread.stop()
        self.http = self.console_thread = None

    def close(self) -> None:
        self.stop_console()
        for t in self.threads:
            t.stop()

    def docker_log(self) -> list[tuple[str, ...]]:
        """(node, command, its first argument) of every docker command on any node, in the order they ran."""
        return [tuple(line.split()) for line in (self.tmp / "docker.log").read_text().splitlines()]


def add_tarballs(app: FastAPI, hub: Hub) -> None:
    """codeload.github.com: the archive of a commit, holding the sparkline.toml the hub has for it."""

    @app.get("/codeload/{owner}/{repo}/tar.gz/HEAD")
    async def tarball(owner: str, repo: str) -> Response:
        sha = hub.heads.get(repo, "")
        toml = hub.files.get((repo, sha))
        if owner != OWNER or toml is None:
            return Response(status_code=404)
        body = archive({"sparkline.toml": toml}, f"{repo}-HEAD", sha)
        return Response(body, media_type="application/x-gzip")


@pytest.fixture(scope="module", autouse=True)
def fast_polls() -> Iterator[None]:
    saved = console_serve.POLL_S, console_serve.STOP_POLL_S
    console_serve.POLL_S, console_serve.STOP_POLL_S = 0.3, 0.05
    yield
    console_serve.POLL_S, console_serve.STOP_POLL_S = saved


@pytest.fixture
def lab(tmp_path: Path) -> Iterator[Lab]:
    lab = Lab(tmp_path)
    try:
        yield lab
    finally:
        lab.close()


def preflight(http: httpx.Client, repo: str) -> dict[str, Any]:
    r = http.get(f"/api/v1/recipes/{repo}/preflight")
    assert r.status_code == 200, r.text
    return r.json()


def blocked(pre: dict[str, Any]) -> dict[tuple[str, str | None], dict[str, str]]:
    return {(c["id"], c["node"]): c["problem"] for c in pre["checks"] if c["blocking"] and not c["ok"]}


def start(http: httpx.Client, pre: dict[str, Any]) -> str:
    """Press Serve in the dialog that showed ``pre``."""
    assert pre["ok"], blocked(pre)
    body = {
        "repo": pre["recipe"]["repo"],
        "sha": pre["sha"],
        "assignments": pre["assignments"],
        "confirm": True,
    }
    r = http.post("/api/v1/serves", json=body)
    assert r.status_code == 201, r.text
    assert r.json()["capacity"] == pre["recipe"]["capacity"]
    return r.json()["id"]


def stop(http: httpx.Client, serve_id: str) -> None:
    assert http.post(f"/api/v1/serves/{serve_id}/stop").status_code == 202


def shown(http: httpx.Client, serve_id: str) -> dict[str, Any]:
    return next(s for s in http.get("/api/v1/serves").json() if s["id"] == serve_id)


def until(http: httpx.Client, serve_id: str, **want: str) -> dict[str, Any]:
    """The serve as the console shows it, once it shows ``want`` (a status or a phase)."""

    def reached() -> dict[str, Any] | None:
        s = shown(http, serve_id)
        return s if all(s[k] == v for k, v in want.items()) else None

    return wait_for(reached, f"serve {serve_id} to show {want}")


def planned(pre: dict[str, Any], node: str, serve_id: str) -> list[list[str]]:
    """The commands the dialog showed for ``node``, as docker receives them once the serve has its id."""
    steps = [s["argv"][1:] for s in pre["steps"][node] if s["argv"]]
    return [[arg.replace(console_serve.PREVIEW_ID, serve_id) for arg in argv] for argv in steps]


def statuses(serve: dict[str, Any]) -> dict[str, str]:
    return {n: s["status"] for n, s in serve["nodes"].items()}


def recipe_rank_port(serve: dict[str, Any]) -> dict[str, tuple[str, int, int]]:
    return {n: (s["repo"], s["rank"], s["port"]) for n, s in serve["nodes"].items()}


BOTH_RANKS = {"n1": (TWO, 0, MODEL_PORT), "n2": (TWO, 1, MODEL_PORT)}


def test_one_node_serves_a_recipe_from_the_list_and_stops_it(lab: Lab) -> None:
    node = lab.node("n1", AGENT1)
    http = lab.console()
    sha = lab.hub.add(ONE, manifest(port=MODEL_PORT))

    [recipe] = http.get("/api/v1/recipes").json()["recipes"]
    assert (recipe["repo"], recipe["servable"], recipe["nodes"], recipe["port"]) == (ONE, None, 1, MODEL_PORT)

    pre = preflight(http, ONE)
    assert pre["ok"] and blocked(pre) == {}
    assert (pre["sha"], pre["assignments"]) == (sha, {"n1": 0})
    steps = pre["steps"]["n1"]
    assert [s["kind"] for s in steps] == ["pull", "download", "run", "ready"]
    assert steps[0]["argv"] == ["docker", "pull", IMAGE]
    # Only the node knows where its Hugging Face cache is: the commands shown are the ones its agent planned.
    assert f"{node.hf_cache}:/root/.cache/huggingface" in steps[2]["argv"]
    assert node.ran() == [], "a preflight runs nothing"

    serve_id = start(http, pre)
    until(http, serve_id, phase="Loading model")
    with listening(MODEL_PORT):
        serving = until(http, serve_id, status="serving")
        assert (serving["head"], serving["port"], serving["sha"]) == ("n1", MODEL_PORT, sha)
        assert statuses(serving) == {"n1": "serving"}
        assert node.ran() == planned(pre, "n1", serve_id)
        assert node.containers() == [f"sparkline-serve-{serve_id}-r0"]

        stop(http, serve_id)
        stopped = until(http, serve_id, status="stopped")
    assert stopped["error"] is None and statuses(stopped) == {"n1": "stopped"}
    assert node.containers() == [], "no labelled container is left"
    assert node.ran() == planned(pre, "n1", serve_id), "the stop ran nothing new"


@pytest.mark.parametrize("profiled", [False, True])
def test_two_nodes_start_the_worker_first_and_stop_the_head_first(lab: Lab, profiled: bool) -> None:
    head, worker = lab.node("n1", AGENT1, rail_a="10.0.8.1"), lab.node("n2", AGENT2, rail_a="10.0.8.2")
    http = lab.console()
    body = TWO_NODES
    if profiled:
        body = body.replace("min_available_gib = 1", "min_available_gib = 100")
        body += """
[capacity]
ranks = 2
bytes_per_rank = 103079215104
context_tokens = 327680
max_sequences = 2
pool_tokens = 372877
block_tokens = 16
"""
    lab.hub.add(TWO, body)

    pre = preflight(http, TWO)
    assert pre["assignments"] == {"n1": 0, "n2": 1}
    if profiled:
        assert pre["recipe"]["capacity"]["pool_tokens"] == 372877
    else:
        assert pre["recipe"]["capacity"] is None
    serve_id = start(http, pre)
    loading = until(http, serve_id, phase="n1: Loading model")
    assert statuses(loading) == {"n1": "starting", "n2": "serving"}
    with listening(MODEL_PORT):
        serving = until(http, serve_id, status="serving")
        assert statuses(serving) == {"n1": "serving", "n2": "serving"}
        assert head.ran() == planned(pre, "n1", serve_id)
        assert worker.ran() == planned(pre, "n2", serve_id)
        # Each node ran its own rank, with its own end of the interconnect.
        assert head.ran()[-1][-2:] == ["--listen", "10.0.8.1"]
        assert worker.ran()[-1][-6:] == ["--head", "10.0.8.1", "--iface", RAIL_A, "--hca", RDMA_A]
        assert head.containers() == [f"sparkline-serve-{serve_id}-r0"]
        assert worker.containers() == [f"sparkline-serve-{serve_id}-r1"]

        stop(http, serve_id)
        stopped = until(http, serve_id, status="stopped")
    assert statuses(stopped) == {"n1": "stopped", "n2": "stopped"}
    assert stopped["head"] == "n1" and recipe_rank_port(stopped) == BOTH_RANKS
    assert head.containers() == worker.containers() == []
    log = lab.docker_log()
    assert log.index(("n2", "run", "-d")) < log.index(("n1", "pull", IMAGE)), "rank 1 is up before rank 0"
    assert log.index(("n1", "stop", "-t")) < log.index(("n2", "stop", "-t")), "the head is stopped first"


def test_weights_refused_on_a_node_fail_the_serve_with_that_nodes_problem(lab: Lab) -> None:
    head = lab.node("n1", AGENT1, rail_a="10.0.8.1", hf_token=SECRET)
    worker = lab.node("n2", AGENT2, rail_a="10.0.8.2", hf_token=SECRET)
    http = lab.console()
    lab.hub.add(TWO, TWO_NODES)
    # Hugging Face gates the model, and the nodes' token is of an account that was not let in.
    lab.hub.gated[WEIGHTS] = "manual"
    worker.edit(lambda docker: docker.update(fail={"download": REFUSED}))

    serve_id = start(http, preflight(http, TWO))
    failed = until(http, serve_id, status="failed")
    assert failed["error"]["message"] == f"{WEIGHTS} is gated on Hugging Face"
    assert "`hf_token` in agent.toml on n2" in failed["error"]["fix"]
    assert failed["nodes"]["n2"]["error"] == failed["error"]
    assert SECRET not in json.dumps(failed)
    assert head.containers() == worker.containers() == []
    assert head.ran() == [], "the head starts only once the worker is up"
    # The head had nothing to stop. The serve still says what it was, on both nodes.
    assert failed["head"] == "n1" and recipe_rank_port(failed) == BOTH_RANKS
    worker.edit(lambda docker: docker.pop("fail"))
    assert preflight(http, TWO)["ok"], "both nodes are free for the next start"


def test_a_head_that_exits_while_loading_fails_the_serve_and_takes_the_worker_down(lab: Lab) -> None:
    head, worker = lab.node("n1", AGENT1, rail_a="10.0.8.1"), lab.node("n2", AGENT2, rail_a="10.0.8.2")
    http = lab.console()
    lab.hub.add(TWO, TWO_NODES)

    serve_id = start(http, preflight(http, TWO))
    until(http, serve_id, phase="n1: Loading model")
    assert worker.containers() == [f"sparkline-serve-{serve_id}-r1"]

    def killed(docker: dict[str, Any]) -> None:
        docker["containers"][0].update(state="exited", status="Exited (137) 1 second ago", logs=["Killed"])

    head.edit(killed)
    failed = until(http, serve_id, status="failed")
    assert failed["error"]["message"] == "Not enough memory on n1"
    assert "Exited (137)" in failed["error"]["cause"]
    assert failed["nodes"]["n1"]["log_tail"] == ["Killed"]
    assert head.containers() == worker.containers() == []
    assert failed["head"] == "n1" and recipe_rank_port(failed) == BOTH_RANKS


def test_a_stop_while_docker_does_not_answer_stops_the_serve_once_it_does(lab: Lab) -> None:
    node = lab.node("n1", AGENT1)
    http = lab.console()
    lab.hub.add(ONE, manifest(port=MODEL_PORT))
    serve_id = start(http, preflight(http, ONE))
    until(http, serve_id, phase="Loading model")
    with listening(MODEL_PORT):
        until(http, serve_id, status="serving")
        node.edit(lambda s: s.update(fail={"ps": ["Cannot connect to the Docker daemon"]}))
        stop(http, serve_id)
        time.sleep(1)  # several stops asked and refused
        assert shown(http, serve_id)["status"] == "stopping" and len(node.containers()) == 1
        node.edit(lambda s: s.pop("fail"))
        until(http, serve_id, status="stopped")
    assert node.containers() == []


def test_a_node_without_serving_enabled_blocks_the_preflight_with_the_fix(lab: Lab) -> None:
    node = lab.node("n1", AGENT1, serving=False)
    http = lab.console()
    lab.hub.add(ONE, manifest(port=MODEL_PORT))

    pre = preflight(http, ONE)
    assert pre["ok"] is False and pre["steps"] == {} and pre["assignments"] == {}
    off = blocked(pre)[("serving", "n1")]
    assert off["message"] == "Serving recipes is off on n1"
    assert "sudo ./install.sh agent --enable-serving" in off["fix"]

    r = http.post(
        "/api/v1/serves",
        json={"repo": ONE, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True},
    )
    assert r.status_code == 409, r.text
    assert http.get("/api/v1/serves").json() == []
    serve_calls = [c for c in node.docker()["calls"] if "label=sparkline.bench" not in c]
    assert serve_calls == [], "a node that did not opt in does not even look at Docker for a serve"


@pytest.mark.parametrize("legacy", [False, True])
def test_a_restarted_console_still_shows_the_serve_and_can_stop_it(lab: Lab, legacy: bool) -> None:
    node = lab.node("n1", AGENT1)
    http = lab.console()
    body = manifest(port=MODEL_PORT, min_available_gib=16)
    capacity = """
[capacity]
ranks = 1
bytes_per_rank = 12884901888
context_tokens = 262144
max_sequences = 4
pool_tokens = 655360
block_tokens = 16
"""
    lab.hub.add(ONE, body if legacy else body + capacity)
    pre = preflight(http, ONE)
    profile = pre["recipe"]["capacity"]
    if legacy:
        assert profile is None
    else:
        assert profile["max_sequences"] == 4
    serve_id = start(http, pre)
    until(http, serve_id, phase="Loading model")
    with listening(MODEL_PORT):
        assert until(http, serve_id, status="serving")["capacity"] == profile
        lab.stop_console()
        if legacy:
            # Simulate an older console that saved the serve before this field existed.
            with closing(sqlite3.connect(lab.tmp / "console" / "console.sqlite")) as db, db:
                query = "UPDATE serves SET data=json_remove(data, '$.capacity') WHERE id=?"
                assert db.execute(query, (serve_id,)).rowcount == 1
        lab.hub.push(ONE, body + capacity.replace("max_sequences = 4", "max_sequences = 2"))

        http = lab.console()
        [newer] = http.get("/api/v1/recipes").json()["recipes"]
        assert newer["capacity"]["max_sequences"] == 2
        time.sleep(3 * console_serve.POLL_S)  # long enough for the new console to have asked the node
        [serve] = http.get("/api/v1/serves").json()
        assert (serve["id"], serve["status"], statuses(serve)) == (serve_id, "serving", {"n1": "serving"})
        assert serve["sha"] == pre["sha"] and serve["capacity"] == profile
        assert node.containers() == [f"sparkline-serve-{serve_id}-r0"]

        stop(http, serve_id)
        assert until(http, serve_id, status="stopped")["capacity"] == profile
    assert node.containers() == []
