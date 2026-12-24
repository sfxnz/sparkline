"""Serving a recipe on a node: what the console sees through the agent's serve routes and stream, and what
Docker was asked to do. Docker is a fake CLI and GitHub's archive host a server on loopback."""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import hashlib
import http.server
import io
import json
import os
import socket
import tarfile
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from netports import free_ports
from test_agent_bench_api import AUTH, TOKEN
from test_agent_bench_runner import FAKE_DOCKER, fake, node_info

from sparkline.agent import serve as serve_mod
from sparkline.agent.app import create_app
from sparkline.agent.bench import probes
from sparkline.agent.bench.runner import BenchRunner
from sparkline.agent.info import AGENT_VERSION
from sparkline.agent.sampler import Sampler
from sparkline.agent.serve import ServeRunner
from sparkline.common.recipe import HostPaths, Labels, Ready, parse_manifest, plan
from sparkline.common.schema import NodeFacts

OWNER, REPO = "example-org", "Model-vLLM"
SHA, REV = "c" * 40, "a" * 40
IMAGE = f"vllm/vllm-openai@sha256:{'0' * 64}"
MODEL = "Qwen/Qwen3-8B"
SECRET = "hf_" + "Secret0Token" * 3
RUN_NAME, DOWNLOAD_NAME = "sparkline-serve-s1-r0", "sparkline-serve-s1-dl"
HEAD_PATH = f"/{OWNER}/{REPO}/tar.gz/HEAD"
PUBLISHED = [""]  # SHA-256 of the sparkline.toml published last, which a console would have read
PULLED = f'[image]\nref = "{IMAGE}"\n'
BUILT = '[[image.build]]\ndockerfile = "Dockerfile"\ntag = "tf:1"\n'


def manifest(port: int, *, nodes: int = 1, image: str = PULLED, container: str = "") -> str:
    return f"""
schema = 1
nodes = {nodes}
port = {port}
ready_path = "/health"
min_available_gib = 1

{image}
[[model]]
repo = "{MODEL}"
revision = "{REV}"

[container]
args = ["--port", "{{port}}"]
{container}
"""


def archive(files: dict[str, str], top: str, sha: str) -> bytes:
    """A GitHub archive, which names its commit in a header. A value that starts with "-> " is a symbolic
    link to the rest."""
    buf = io.BytesIO()
    with tarfile.open(
        fileobj=buf, mode="w:gz", format=tarfile.PAX_FORMAT, pax_headers={"comment": sha}
    ) as tar:
        for name, text in files.items():
            member = tarfile.TarInfo(f"{top}/{name}")
            if text.startswith("-> "):
                member.type, member.linkname = tarfile.SYMTYPE, text[3:]
                tar.addfile(member)
            else:
                member.size = len(text.encode())
                tar.addfile(member, io.BytesIO(text.encode()))
    return buf.getvalue()


class FakeGitHub:
    """codeload.github.com on a loopback port: the archive of a repository at a commit."""

    def __init__(self) -> None:
        self.archives: dict[str, bytes] = {}
        self.redirects: dict[str, str] = {}
        self.stalled = threading.Event()  # set: no request is answered until it is cleared
        self.requests: list[tuple[str, dict[str, str]]] = []
        github = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                github.requests.append((self.path, {k.lower(): v for k, v in self.headers.items()}))
                while github.stalled.is_set():
                    time.sleep(0.02)
                body = github.archives.get(self.path)
                if self.path in github.redirects:
                    self.send_response(302)
                    self.send_header("Location", github.redirects[self.path])
                    self.end_headers()
                elif body is None:
                    self.send_error(404)
                else:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            def log_message(self, *args: Any) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def publish(self, files: dict[str, str] | str, sha: str = SHA) -> str:
        """Make a commit with these files (or only this sparkline.toml) the head of the recipe's default
        branch. Returns the archive's path. ask() then carries the digest of that sparkline.toml."""
        files = {"sparkline.toml": files} if isinstance(files, str) else files
        PUBLISHED[0] = hashlib.sha256(files.get("sparkline.toml", "").encode()).hexdigest()
        self.archives[HEAD_PATH] = archive(files, f"{REPO}-HEAD", sha)
        return HEAD_PATH


@contextlib.contextmanager
def listening(port: int) -> Iterator[None]:
    """Something that answers 200 on the port, as a model server does once its model is loaded."""

    class Ok(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Ok)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield
    finally:
        server.shutdown()
        server.server_close()


def until(check: Callable[[], Any], timeout: float = 15.0) -> Any:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if got := check():
            return got
        time.sleep(0.02)
    raise AssertionError("condition not met in time")


class Node:
    """One node: its data directory, the fake Docker its agent talks to, the fake GitHub it fetches from,
    and every serve state its agent put on the stream."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.data, self.hf = tmp_path / "data", tmp_path / "hf"
        self.docker_state = tmp_path / "docker.json"
        self.docker_state.write_text(json.dumps({"containers": [], "calls": []}))
        monkeypatch.setenv("FAKE_DOCKER_STATE", str(self.docker_state))
        self.github = FakeGitHub()
        self.port = free_ports(1)[0]
        self.stream: list[dict] = []

    def agent(
        self, *, bench_jobs: dict | None = None, update_root: Path | None = None, **kw: Any
    ) -> TestClient:
        """A fresh agent process on this node. Use it as a context manager."""
        sampler = Sampler("n1", [], 1000)

        def publish(msg: str) -> None:
            if '"type":"serve"' in msg:
                self.stream.append(json.loads(msg)["serve"])
            sampler.publish(msg)

        bench = None
        if bench_jobs is not None:
            work = str(self.data / "bench-work")
            bench = BenchRunner(
                "n1",
                node_info,
                lambda: None,
                sampler.publish,
                "img:tag",
                work,
                jobs=bench_jobs,
                probe=lambda: probes.Env(),
                kill_grace_s=0.5,
                docker=str(FAKE_DOCKER),
            )
        settings: dict[str, Any] = {
            "enabled": True,
            "owners": [OWNER],
            "data_dir": str(self.data),
            "hf_cache": str(self.hf),
            "docker": str(FAKE_DOCKER),
            "github": self.github.url,
            "kill_grace_s": 0.5,
            "poll_s": 0.05,
            "watch_s": 0.05,
        }
        runner = ServeRunner("n1", node_info, publish, bench, **{**settings, **kw})
        return TestClient(
            create_app(sampler, node_info, TOKEN, False, bench, update_root=update_root, serve=runner)
        )

    # -- the fake Docker -------------------------------------------------------------------------------
    def docker(self) -> dict:
        return json.loads(self.docker_state.read_text())

    def edit(self, change: Callable[[dict], None]) -> None:
        """Change the fake Docker's state as the fake does: under its lock, so no update is lost."""
        with open(f"{self.docker_state}.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = self.docker()
            change(state)
            tmp = self.docker_state.with_suffix(".tmp")
            tmp.write_text(json.dumps(state))
            os.replace(tmp, self.docker_state)

    def containers(self) -> list[str]:
        return [c["name"] for c in self.docker()["containers"]]

    def calls(self, *commands: str) -> list[list[str]]:
        return [c for c in self.docker()["calls"] if c[0] in commands]

    def changes(self) -> list[list[str]]:
        """Every command that was not a mere look (the agent looks once when it starts)."""
        return self.calls("pull", "build", "run", "stop", "rm")

    def exit_container(self, status: str, logs: list[str]) -> None:
        def change(state: dict) -> None:
            state["containers"][0].update(state="exited", status=status, logs=logs)

        self.edit(change)

    # -- the stream ------------------------------------------------------------------------------------
    def published(self, status: str) -> dict:
        return until(lambda: next((m for m in reversed(self.stream) if m["status"] == status), None))

    def reached(self, phase: str) -> None:
        until(lambda: any(m["phase"] == phase for m in self.stream))

    def serving(self, c: TestClient, **change: Any) -> dict:
        assert c.post("/api/v1/serve", json=ask(**change), headers=AUTH).status_code == 202
        self.reached("Loading model")
        with listening(self.port):
            return self.published("serving")


@pytest.fixture
def node(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Node]:
    n = Node(tmp_path, monkeypatch)
    n.github.publish(manifest(n.port))
    yield n
    n.github.stalled.clear()
    n.github.server.shutdown()
    n.github.server.server_close()


def ask(serve_id: str = "s1", owner: str = OWNER, sha: str = SHA, **facts: Any) -> dict:
    return {
        "serve_id": serve_id,
        "owner": owner,
        "repo": REPO,
        "sha": sha,
        "manifest_sha256": PUBLISHED[0],
        "facts": {"rank": 0, "nodes": 1, **facts},
    }


def refused(r: Any, status: int) -> dict:
    assert r.status_code == status, r.text
    return r.json()["problem"]


def current(c: TestClient) -> dict | None:
    return c.get("/api/v1/serve", headers=AUTH).json()["current"]


# -----------------------------------------------------------------------------------------------------
# A start


def test_a_single_node_start_runs_the_planned_commands_and_reaches_serving(node: Node) -> None:
    with node.agent() as c:
        planned = c.post("/api/v1/serve/plan", json=ask(), headers=AUTH)
        assert planned.status_code == 200 and node.changes() == []  # planning runs nothing
        r = c.post("/api/v1/serve", json=ask(), headers=AUTH)
        assert r.status_code == 202, r.text
        first = r.json()
        assert (first["status"], first["phase"], first["port"]) == ("starting", "Pulling image", node.port)
        node.reached("Loading model")
        assert current(c)["status"] == "starting"
        with listening(node.port):
            node.published("serving")
        now = current(c)
        slot = c.app.state.coordinator.serve_slot
        assert (slot.nodes, slot.port) == (1, node.port)
        assert (now["serve_id"], now["status"], now["phase"], now["error"]) == (
            "s1",
            "serving",
            "Serving",
            None,
        )
    checkout = node.data / "serve" / "checkouts" / f"{REPO}-{SHA}"
    paths = HostPaths(
        hf_cache=str(node.hf),
        cache=str(node.data / "serve" / "cache" / REPO),
        checkout=str(checkout),
        hf_cache_owner=f"{os.getuid()}:{os.getgid()}",
    )
    labels = Labels(serve_id="s1", node_id="n1", owner=OWNER, repo=REPO, sha=SHA)
    steps = plan(
        parse_manifest(manifest(node.port).encode()), NodeFacts(rank=0, nodes=1), paths, labels, False
    )
    assert [["docker", *argv] for argv in node.calls("pull", "build", "run")] == [
        s.argv for s in steps if s.argv
    ]
    assert planned.json() == {"steps": [{"kind": s.kind, "argv": s.argv} for s in steps]}
    phases = [m["phase"] for m in node.stream]
    assert list(dict.fromkeys(phases)) == [
        "Pulling image",
        "Downloading weights 1 of 1",
        "Starting container",
        "Loading model",
        "Serving",
    ]
    assert node.containers() == [RUN_NAME]  # the agent went away, the model server stays


def test_a_plan_is_never_a_serve_and_never_blocks_one(node: Node) -> None:
    with node.agent() as c:
        r = c.post("/api/v1/serve/plan", json=ask("preview"), headers=AUTH)
        assert [s["kind"] for s in r.json()["steps"]] == ["pull", "download", "run", "ready"]
        assert "sparkline.serve=preview" in r.json()["steps"][2]["argv"]
        assert current(c) is None and node.containers() == []
        node.serving(c)
        assert c.post("/api/v1/serve/plan", json=ask("preview"), headers=AUTH).status_code == 200
        assert current(c)["serve_id"] == "s1"
    assert len(node.calls("pull")) == 1


def test_a_worker_rank_serves_once_its_container_runs(node: Node) -> None:
    node.github.publish(manifest(node.port, nodes=2))
    facts = {"rank": 1, "nodes": 2, "head_ip": "10.0.8.1", "node_ip": "10.0.8.2", "iface": "enp1s0f1np1"}
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(**facts), headers=AUTH).status_code == 202
        st = node.published("serving")  # nothing answers on the port here: the API is on the head
        assert c.app.state.coordinator.serve_slot.nodes == 2
    assert (st["rank"], st["port"]) == (1, node.port)
    assert not any(m["phase"] == "Loading model" for m in node.stream)


def test_the_stream_carries_serve_messages(node: Node) -> None:
    node.edit(lambda s: s.update(fail={"pull": ["manifest unknown"]}))
    with node.agent() as c, c.websocket_connect("/api/v1/stream", headers=AUTH) as ws:
        assert json.loads(ws.receive_text())["type"] == "hello"
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        seen = []
        while not seen or seen[-1] != "failed":
            m = json.loads(ws.receive_text())
            if m["type"] == "serve":
                assert m["node_id"] == "n1" and m["serve"]["serve_id"] == "s1"
                seen.append(m["serve"]["status"])
    assert seen[0] == "starting"


def test_info_says_what_the_node_offers(node: Node) -> None:
    with node.agent() as c, socket.create_server(("127.0.0.1", 0)) as taken:
        info = c.get("/api/v1/serve", headers=AUTH).json()
        assert (info["enabled"], info["owners"], info["hf_token"]) == (None, [OWNER], False)
        assert (info["hf_cache"], info["current"], info["port_in_use"]) == (str(node.hf), None, None)
        assert info["hf_cache_free_bytes"] > 0 and node.hf.is_dir()
        port = taken.getsockname()[1]
        assert c.get(f"/api/v1/serve?port={port}", headers=AUTH).json()["port_in_use"] is True
        assert c.get(f"/api/v1/serve?port={node.port}", headers=AUTH).json()["port_in_use"] is False


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads every directory")
def test_a_cache_the_agent_cannot_see_is_still_planned(node: Node) -> None:
    private = node.data / "home"
    hf = private / "hf"
    hf.mkdir(parents=True)
    private.chmod(0)
    try:
        with node.agent(hf_cache=str(hf)) as c:
            r = c.post("/api/v1/serve/plan", json=ask("preview"), headers=AUTH)
            download = next(s["argv"] for s in r.json()["steps"] if s["kind"] == "download")
            assert f"{hf}:/hf" in download and "--user" not in download
            assert c.get("/api/v1/serve", headers=AUTH).json()["hf_cache_free_bytes"] is None
    finally:
        private.chmod(0o700)


# -----------------------------------------------------------------------------------------------------
# Refusals


def test_the_serve_routes_need_the_agent_token(node: Node) -> None:
    with node.agent() as c:
        assert c.get("/api/v1/serve").status_code == 401
        for path in ("/api/v1/serve/plan", "/api/v1/serve", "/api/v1/serve/s1/stop"):
            assert c.post(path, json=ask()).status_code == 401
    assert node.github.requests == [] and node.changes() == []


def test_a_node_that_did_not_opt_in_refuses_and_says_how_to(node: Node) -> None:
    with node.agent(enabled=False) as c:
        for path in ("/api/v1/serve/plan", "/api/v1/serve", "/api/v1/serve/s1/stop"):
            problem = refused(c.post(path, json=ask(), headers=AUTH), 501)
            assert (
                problem["message"] == "Serving recipes is off on n1" and "--enable-serving" in problem["fix"]
            )
        info = c.get("/api/v1/serve", headers=AUTH).json()
        assert info["enabled"]["message"] == "Serving recipes is off on n1" and info["current"] is None
    assert node.github.requests == [] and node.changes() == []


@pytest.mark.parametrize(
    ("change", "cause"),
    [
        ({"owner": "someone-else"}, "`serve_owners` in its agent.toml lists example-org"),
        ({"nodes": 2, "head_ip": "203.0.113.5"}, "head_ip '203.0.113.5' is not a private IP address"),
        ({"nodes": 2, "node_ip": "spark2"}, "node_ip 'spark2' is not a private IP address"),
        ({"nodes": 2, "iface": "eth9"}, "n1 has no network interface named 'eth9'"),
    ],
)
def test_an_owner_or_node_facts_the_node_does_not_accept_are_refused_before_any_fetch(
    node: Node, change: dict, cause: str
) -> None:
    with node.agent() as c:
        for path in ("/api/v1/serve/plan", "/api/v1/serve"):
            assert refused(c.post(path, json=ask(**change), headers=AUTH), 422)["cause"] == cause
    assert node.github.requests == [] and node.changes() == []


@pytest.mark.parametrize(
    ("recipe", "facts", "message"),
    [
        (lambda port: "shell = 'run.sh'\n" + manifest(port), {}, "sparkline.toml: unknown key `shell`"),
        (
            lambda port: {"README.md": "no manifest"},
            {},
            "The recipe uses `sparkline.toml`, which is not a file of its repository",
        ),
        (manifest, {"nodes": 2, "rank": 1}, "The start request does not fit the recipe"),
        (manifest, {"rank": 1}, "The start request does not fit the recipe"),
    ],
)
def test_a_recipe_that_cannot_be_planned_is_refused(
    node: Node, recipe: Callable[[int], dict | str], facts: dict, message: str
) -> None:
    node.github.publish(recipe(node.port))
    with node.agent() as c:
        for path in ("/api/v1/serve/plan", "/api/v1/serve"):
            assert refused(c.post(path, json=ask(**facts), headers=AUTH), 422)["message"] == message
        assert current(c) is None
    assert node.calls("pull", "build", "run") == []


def test_a_malformed_request_is_refused(node: Node) -> None:
    with node.agent() as c:
        bad = {**ask(), "sha": "main"}
        for path in ("/api/v1/serve/plan", "/api/v1/serve"):
            assert refused(c.post(path, json=bad, headers=AUTH), 422)["message"] == "Invalid serve request"
        assert refused(c.post("/api/v1/serve/S1;x/stop", headers=AUTH), 422)["message"] == "Invalid serve id"
    assert node.github.requests == [] and node.changes() == []


def test_one_serve_per_node(node: Node) -> None:
    with node.agent() as c:
        node.serving(c)
        problem = refused(c.post("/api/v1/serve", json=ask("s2"), headers=AUTH), 409)
        assert problem["message"] == "n1 already serves a recipe"
        assert problem["cause"] == f"{OWNER}/{REPO} (serve s1) is serving"
    assert node.containers() == [RUN_NAME] and len(node.calls("run")) == 2  # one download, one model server


def test_a_start_is_refused_while_another_starts(node: Node) -> None:
    node.edit(lambda s: s.update(hang=["pull"]))
    with node.agent() as c:
        r = c.post("/api/v1/serve", json=ask(), headers=AUTH)  # answered while the pull has yet to end
        assert r.status_code == 202 and r.json()["phase"] == "Pulling image"
        problem = refused(c.post("/api/v1/serve", json=ask("s2"), headers=AUTH), 409)
        assert problem["cause"] == f"{OWNER}/{REPO} (serve s1) is starting"


def test_a_leftover_serve_container_refuses_a_start_and_names_the_fix(node: Node) -> None:
    helper = {"name": "sparkline-serve-old-dl", "labels": {"sparkline.serve": "old", "sparkline.node": "n1"}}
    elsewhere = {
        "name": "sparkline-serve-x-r0",
        "labels": {"sparkline.serve": "x", "sparkline.node": "spark9"},
    }
    node.edit(lambda s: s["containers"].extend([helper, elsewhere]))
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve", json=ask(), headers=AUTH), 409)
        assert problem["message"] == "A container of an earlier serve is still on n1"
        assert (
            problem["fix"] == "Run `docker rm -f sparkline-serve-old-dl` on n1, then start the recipe again"
        )
        assert c.post("/api/v1/serve/old/stop", headers=AUTH).json()["status"] == "stopped"
        assert node.containers() == ["sparkline-serve-x-r0"]  # another node's is never touched
        node.serving(c)


def test_a_benchmark_is_refused_while_a_recipe_starts_and_runs_once_it_serves(node: Node) -> None:
    node.edit(lambda s: s.update(hang=["pull"]))
    run = {"run_id": "r1", "bench_id": "cpu-throughput", "params": {"seconds_per_test": 1}}
    with node.agent(bench_jobs={"cpu-throughput": fake("hang")}) as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        problem = refused(c.post("/api/v1/bench/runs", json=run, headers=AUTH), 409)
        assert problem["message"] == "A recipe is starting on n1"
        c.post("/api/v1/serve/s1/stop", headers=AUTH)
        node.published("stopped")
        node.edit(lambda s: s.update(hang=[]))
        node.serving(c, serve_id="s2")
        assert c.post("/api/v1/bench/runs", json=run, headers=AUTH).status_code == 202
        c.post("/api/v1/bench/runs/r1/cancel", headers=AUTH)


def test_a_start_is_refused_while_a_benchmark_runs(node: Node) -> None:
    with node.agent(bench_jobs={"cpu-throughput": fake("hang")}) as c:
        run = {"run_id": "r1", "bench_id": "cpu-throughput", "params": {"seconds_per_test": 1}}
        assert c.post("/api/v1/bench/runs", json=run, headers=AUTH).status_code == 202
        problem = refused(c.post("/api/v1/serve", json=ask(), headers=AUTH), 409)
        assert problem["message"] == "A benchmark is running on n1"
    assert node.calls("pull", "run") == []


def test_docker_out_of_reach_is_said_before_a_start_and_refuses_one(node: Node) -> None:
    down = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
    node.edit(lambda s: s.update(fail={"ps": [down]}))
    with node.agent() as c:
        enabled = c.get("/api/v1/serve", headers=AUTH).json()["enabled"]
        assert (enabled["message"], enabled["cause"]) == ("Docker is not reachable on n1", down)
        assert refused(c.post("/api/v1/serve", json=ask(), headers=AUTH), 503) == enabled
        assert refused(c.post("/api/v1/serve/s1/stop", headers=AUTH), 503) == enabled


# -----------------------------------------------------------------------------------------------------
# The fetch


def test_the_recipe_is_fetched_once_at_its_commit_and_carries_nothing_personal(node: Node) -> None:
    with node.agent() as c:
        for _ in range(2):
            assert c.post("/api/v1/serve/plan", json=ask(), headers=AUTH).status_code == 200
    [(path, headers)] = node.github.requests
    assert path == HEAD_PATH
    assert headers["user-agent"] == f"sparkline/{AGENT_VERSION}"
    assert not {"authorization", "cookie", "from", "referer"} & set(headers)


def test_a_repository_github_does_not_have_is_refused(node: Node) -> None:
    del node.github.archives[HEAD_PATH]
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve", json=ask(), headers=AUTH), 502)
        assert (
            problem["message"] == f"n1 cannot fetch {OWNER}/{REPO} from GitHub"
            and "HTTP 404" in problem["cause"]
        )
    assert not list((node.data / "serve" / "checkouts").iterdir())  # no half checkout stays


def test_a_commit_that_is_not_the_head_of_the_default_branch_is_refused(node: Node) -> None:
    # GitHub serves a pull request's commit under the repository's name. The node never asks for one.
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve", json=ask(sha="d" * 40), headers=AUTH), 409)
        assert problem["message"] == f"{OWNER}/{REPO} is not at commit dddddddddddd"
        assert problem["cause"].endswith(f"that is {SHA}")
    assert not list((node.data / "serve" / "checkouts").iterdir())
    assert [p for p, _ in node.github.requests] == [HEAD_PATH]


def test_a_manifest_that_is_not_the_one_the_console_checked_is_refused(node: Node) -> None:
    body = ask() | {"manifest_sha256": "0" * 64}
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve", json=body, headers=AUTH), 409)
        assert problem["message"] == "n1 got a different sparkline.toml than the console checked"
        assert current(c) is None and node.calls("pull", "run") == []


def test_a_fetch_that_stalls_is_given_up_with_the_reason(node: Node, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(serve_mod, "FETCH_TIMEOUT_S", 0.3)
    node.github.stalled.set()
    with node.agent() as c:
        began = time.monotonic()
        for path in ("/api/v1/serve/plan", "/api/v1/serve"):
            problem = refused(c.post(path, json=ask(), headers=AUTH), 502)
            assert problem["message"] == f"n1 cannot fetch {OWNER}/{REPO} from GitHub"
            assert problem["cause"].endswith(f"{HEAD_PATH} did not arrive within 0 s")
        assert time.monotonic() - began < 5 and current(c) is None
        node.github.stalled.clear()
        assert c.post("/api/v1/serve/plan", json=ask(), headers=AUTH).status_code == 200


def test_a_redirect_is_not_followed(node: Node) -> None:
    path = node.github.publish(manifest(node.port), "d" * 40)
    node.github.archives["/moved"] = node.github.archives.pop(path)
    node.github.redirects[path] = "/moved"
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve/plan", json=ask(sha="d" * 40), headers=AUTH), 502)
        assert "HTTP 302" in problem["cause"]
    assert [p for p, _ in node.github.requests] == [path]


def test_an_archive_over_the_size_cap_is_refused(node: Node, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(serve_mod, "CHECKOUT_MAX_BYTES", 64)
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve/plan", json=ask(), headers=AUTH), 422)
        assert problem["message"] == f"The archive of {OWNER}/{REPO} is too large"
    assert not list((node.data / "serve" / "checkouts").iterdir())


def test_an_archive_that_unpacks_over_the_size_cap_is_refused_and_nothing_is_kept(
    node: Node, monkeypatch: pytest.MonkeyPatch
) -> None:
    node.github.publish({"sparkline.toml": manifest(node.port), "zeros": "\0" * 2**20})
    monkeypatch.setattr(serve_mod, "CHECKOUT_MAX_BYTES", 2**19)  # the archive itself is a few KiB
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve/plan", json=ask(), headers=AUTH), 422)
        assert problem["cause"] == "the archive unpacks to more than 0 MiB"
    assert not list((node.data / "serve" / "checkouts").iterdir())


def test_a_checkout_nothing_used_for_a_day_is_removed_and_the_serves_own_is_kept(node: Node) -> None:
    checkouts = node.data / "serve" / "checkouts"
    old = time.time() - 2 * 86400
    with node.agent() as c:
        node.serving(c)
        node.github.publish(manifest(node.port), sha="d" * 40)
        assert (
            c.post("/api/v1/serve/plan", json=ask("preview", sha="d" * 40), headers=AUTH).status_code == 200
        )
        for d in checkouts.iterdir():
            os.utime(d, (old, old))
        node.github.publish(manifest(node.port), sha="e" * 40)
        assert (
            c.post("/api/v1/serve/plan", json=ask("preview", sha="e" * 40), headers=AUTH).status_code == 200
        )
    assert sorted(d.name for d in checkouts.iterdir()) == sorted([f"{REPO}-{SHA}", f"{REPO}-{'e' * 40}"])


@pytest.mark.parametrize(
    ("files", "message"),
    [
        ({"template.jinja": "-> /etc/hostname"}, f"The archive of {OWNER}/{REPO} was refused"),
        ({"../../../escaped.txt": "out"}, f"The archive of {OWNER}/{REPO} was refused"),
        # A link that stays inside the unpacked archive, and so passes tarfile, yet leads out of the checkout.
        (
            {"template.jinja": "-> .."},
            "The recipe uses `template.jinja`, which is not a file of its repository",
        ),
        ({}, "The recipe uses `template.jinja`, which is not a file of its repository"),
    ],
)
def test_a_recipe_cannot_reach_a_file_outside_its_checkout(
    node: Node, tmp_path: Path, files: dict[str, str], message: str
) -> None:
    mounted = 'files = [{ src = "template.jinja", dst = "/template.jinja" }]'
    node.github.publish({"sparkline.toml": manifest(node.port, container=mounted), **files})
    with node.agent() as c:
        for path in ("/api/v1/serve/plan", "/api/v1/serve"):
            assert refused(c.post(path, json=ask(), headers=AUTH), 422)["message"] == message
    assert node.calls("pull", "run") == [] and not list(tmp_path.rglob("escaped.txt"))


def test_a_build_path_cannot_leave_the_checkout_either(node: Node) -> None:
    node.github.publish({"sparkline.toml": manifest(node.port, image=BUILT), "Dockerfile": "-> .."})
    with node.agent() as c:
        problem = refused(c.post("/api/v1/serve", json=ask(), headers=AUTH), 422)
    assert problem["message"] == "The recipe uses `Dockerfile`, which is not a file of its repository"
    assert node.calls("build") == []


# -----------------------------------------------------------------------------------------------------
# Failures


@pytest.mark.parametrize(
    ("step", "output", "message", "fix_names"),
    [
        (
            "pull",
            "Error response from daemon: pull access denied for vllm/vllm-openai, repository does not exist",
            "The image is not available to n1",
            "sparkline.toml",
        ),
        (
            "download",
            "Cannot access gated repo for url https://huggingface.co/api/models. 403 Client Error.",
            f"{MODEL} is gated on Hugging Face",
            f"https://huggingface.co/{MODEL} and set `hf_token` in agent.toml on n1",
        ),
        (
            "download",
            "OSError: [Errno 28] No space left on device",
            "n1 has no disk space left",
            "Free space",
        ),
        (
            "run",
            'Error response from daemon: could not select device driver "" with capabilities: [[gpu]].',
            "Docker cannot give the container the GPU on n1",
            "NVIDIA Container Toolkit",
        ),
        (
            "run",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.",
            "Docker is not reachable on n1",
            "systemctl status docker",
        ),
        (
            "download",
            "Traceback (most recent call last)",
            "Downloading weights 1 of 1 failed on n1",
            "log tail",
        ),
    ],
)
def test_a_failed_step_says_what_to_do_and_ends_the_start(
    node: Node, step: str, output: str, message: str, fix_names: str
) -> None:
    node.edit(lambda s: s.update(fail={step: ["first line", output]}))
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        failed = node.published("failed")
        assert failed["error"]["message"] == message and fix_names in failed["error"]["fix"]
        assert output in failed["error"]["cause"] and failed["log_tail"][-2:] == ["first line", output]
        assert failed["finished_ts"] and node.containers() == []
        assert current(c) == failed  # the reason can still be read after a missed stream message
        assert c.post("/api/v1/serve", json=ask("s2"), headers=AUTH).status_code == 202  # the node is free
        assert current(c)["serve_id"] == "s2"
    assert node.containers() == []


def test_a_failed_start_stays_the_nodes_serve_until_it_is_stopped(node: Node) -> None:
    node.edit(lambda s: s.update(fail={"pull": ["manifest unknown"]}))
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        failed = node.published("failed")
        for _ in range(2):
            assert current(c) == failed
        assert c.post("/api/v1/serve/s1/stop", headers=AUTH).status_code == 202
        node.published("stopped")
        assert current(c) is None
        assert c.post("/api/v1/serve/s1/stop", headers=AUTH).json()["status"] == "stopped"
    assert node.changes() == [["pull", IMAGE]]


@pytest.mark.parametrize(
    ("status", "message"),
    [
        ("Exited (1) 1 second ago", "The model server exited while loading on n1"),
        ("Exited (137) 1 second ago", "Not enough memory on n1"),
    ],
)
def test_a_container_that_exits_while_loading_fails_the_start_with_its_log(
    node: Node, status: str, message: str
) -> None:
    logs = ["loading weights", "ValueError: unsupported quantization"]
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        node.reached("Loading model")
        node.exit_container(status, logs)
        failed = node.published("failed")
        assert failed["error"]["message"] == message
        assert failed["error"]["cause"] == f"{status}: {logs[-1]}" and failed["log_tail"] == logs
        assert current(c) == failed
    assert node.containers() == [] and node.calls("rm") == [["rm", "-f", RUN_NAME]]


def test_a_model_that_never_answers_fails_on_the_recipes_timeout(
    node: Node, monkeypatch: pytest.MonkeyPatch
) -> None:
    def quick(*args: Any) -> list:
        return [s.model_copy(update={"timeout_s": 0.3}) if isinstance(s, Ready) else s for s in plan(*args)]

    monkeypatch.setattr(serve_mod, "plan_steps", quick)  # the manifest's shortest timeout is a minute
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        failed = node.published("failed")
    assert failed["error"]["message"] == "The model did not load in time on n1"
    assert f"http://127.0.0.1:{node.port}/health did not answer 200" in failed["error"]["cause"]
    assert node.containers() == []


def test_a_port_already_in_use_fails_the_start_before_any_container(node: Node) -> None:
    with node.agent() as c, listening(node.port):
        assert c.get(f"/api/v1/serve?port={node.port}", headers=AUTH).json()["port_in_use"] is True
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        failed = node.published("failed")
    assert failed["error"]["message"] == f"Port {node.port} is already in use on n1"
    assert [c[1] for c in node.calls("run")] == ["--rm"] and node.containers() == []


@pytest.mark.parametrize(
    ("image_label", "built"),
    [(None, True), (f"{OWNER}/{REPO}@{'d' * 40}", True), ("", False), (f"{OWNER}/Other@{'d' * 40}", False)],
)
def test_a_build_never_replaces_an_image_tag_of_someone_else(
    node: Node, image_label: str | None, built: bool
) -> None:
    node.github.publish({"sparkline.toml": manifest(node.port, image=BUILT), "Dockerfile": "FROM scratch"})
    if image_label is not None:
        node.edit(lambda s: s.update(images={"tf:1": image_label}))
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        if built:
            node.reached("Loading model")
            assert node.docker()["images"] == {"tf:1": f"{OWNER}/{REPO}@{SHA}"}
        else:
            failed = node.published("failed")
            assert failed["phase"] == "Failed" and node.stream[0]["phase"] == "Building image 1 of 1"
            assert failed["error"]["message"] == "The image tag tf:1 is already taken on n1"
            assert node.calls("build") == [] and node.docker()["images"] == {"tf:1": image_label}


def test_a_serving_container_that_exits_is_reported_and_kept_until_stopped(node: Node) -> None:
    logs = ["INFO: serving", "Killed"]
    with node.agent() as c:
        node.serving(c)
        node.exit_container("Exited (1) 2 seconds ago", logs)
        failed = node.published("failed")
        assert failed["error"]["message"] == "The model server exited on n1" and failed["log_tail"] == logs
        assert current(c)["status"] == "failed" and node.containers() == [RUN_NAME]
        assert refused(c.post("/api/v1/serve", json=ask("s2"), headers=AUTH), 409)
        assert c.post("/api/v1/serve/s1/stop", headers=AUTH).status_code == 202
        node.published("stopped")
        assert current(c) is None and node.containers() == []


def test_a_serving_container_removed_by_hand_is_noticed(node: Node) -> None:
    with node.agent() as c:
        node.serving(c)
        node.edit(lambda s: s["containers"].clear())
        failed = node.published("failed")
        assert failed["error"]["message"] == "The model server's container is gone from n1"
        assert current(c) == failed
        assert (
            c.post("/api/v1/serve", json=ask("s2"), headers=AUTH).status_code == 202
        )  # nothing is left of it


# -----------------------------------------------------------------------------------------------------
# Stop


def test_stop_ends_a_serve_and_is_idempotent(node: Node) -> None:
    with node.agent() as c:
        node.serving(c)
        r = c.post("/api/v1/serve/s1/stop", headers=AUTH)
        assert r.status_code == 202 and r.json()["status"] in ("stopping", "stopped")
        stopped = node.published("stopped")
        assert (stopped["phase"], stopped["error"]) == ("Stopped", None)
        assert node.containers() == [] and current(c) is None
        assert node.calls("stop", "rm") == [["stop", "-t", "60", RUN_NAME], ["rm", "-f", RUN_NAME]]
        for serve_id in ("s1", "s1", "s9"):
            again = c.post(f"/api/v1/serve/{serve_id}/stop", headers=AUTH)
            assert again.status_code == 202 and again.json()["status"] == "stopped"
        assert len(node.calls("stop", "rm")) == 2
        node.serving(c, serve_id="s2")  # and the node takes the next one


def test_stop_cancels_a_start_and_removes_what_it_created(node: Node) -> None:
    node.edit(lambda s: s.update(hang=["download"]))
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        until(lambda: node.containers() == [DOWNLOAD_NAME])
        for _ in range(2):
            r = c.post("/api/v1/serve/s1/stop", headers=AUTH)
            assert r.status_code == 202 and r.json()["status"] in ("stopping", "stopped")
        node.published("stopped")
        assert node.containers() == [] and current(c) is None
    assert [m["status"] for m in node.stream if m["status"] != "starting"] == ["stopping", "stopped"]
    assert [c for c in node.calls("run") if "-d" in c] == []  # the start went no further


def test_a_container_docker_cannot_remove_is_reported_not_called_stopped(node: Node) -> None:
    with node.agent() as c:
        node.serving(c)
        node.edit(lambda s: s["containers"][0].update(stuck=True))
        assert c.post("/api/v1/serve/s1/stop", headers=AUTH).status_code == 202
        failed = node.published("failed")
        assert failed["error"]["message"] == "The model server could not be removed on n1"
        assert failed["error"]["fix"] == f"Run `docker rm -f {RUN_NAME}` on n1"
        assert current(c)["status"] == "failed"
        # The next stop answers with that failure, so a caller that repeats the stop ends, and tries again.
        again = c.post("/api/v1/serve/s1/stop", headers=AUTH).json()
        assert (again["status"], again["error"]) == ("failed", failed["error"])
        until(lambda: len(node.calls("rm")) == 2)
        node.edit(lambda s: s["containers"][0].update(stuck=False))
        until(lambda: current(c)["status"] == "failed")
        c.post("/api/v1/serve/s1/stop", headers=AUTH)
        c.post("/api/v1/serve/s1/stop", headers=AUTH)
        until(lambda: current(c) is None)
        assert node.containers() == []


# -----------------------------------------------------------------------------------------------------
# Agent restarts: the truth is in Docker


def test_a_restarted_agent_finds_its_serve_again_and_removes_nothing(node: Node) -> None:
    with node.agent() as c:
        before = node.serving(c)
    with listening(node.port), node.agent() as c:
        found = current(c)
        assert found["status"] == "serving"
        # The labels recover the port but cannot establish that a recipe uses just this GPU.
        slot = c.app.state.coordinator.serve_slot
        assert (slot.nodes, slot.port) == (None, node.port)
        for key in ("serve_id", "owner", "repo", "sha", "node_id", "rank", "port"):
            assert found[key] == before[key]
        assert node.calls("stop", "rm") == [] and node.containers() == [RUN_NAME]
        node.exit_container("Exited (1) 1 second ago", ["bye"])  # and it is watched again
        assert node.published("failed")["log_tail"] == ["bye"]
    with node.agent() as c:
        found = current(c)
        assert (found["status"], found["log_tail"]) == ("failed", ["bye"])
        assert found["error"]["message"] == "The model server exited on n1"
        assert node.calls("stop", "rm") == []
        assert c.post("/api/v1/serve/s1/stop", headers=AUTH).status_code == 202
        node.published("stopped")
    assert node.containers() == []


def test_an_agent_that_died_while_the_model_loaded_waits_for_it_again(node: Node) -> None:
    with node.agent() as c:
        node.serving(c)
    with node.agent() as c:  # nothing answers on the port: the model had not loaded when the agent went away
        assert (current(c)["status"], current(c)["phase"]) == ("starting", "Loading model")
        with listening(node.port):
            node.published("serving")
        assert node.calls("stop", "rm") == [] and node.containers() == [RUN_NAME]


def test_an_agent_that_stops_during_a_start_leaves_no_half_started_serve(node: Node) -> None:
    node.edit(lambda s: s.update(hang=["download"]))
    with node.agent() as c:
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        until(lambda: node.containers() == [DOWNLOAD_NAME])
    assert node.containers() == []


def test_the_benchmark_sweep_never_sees_a_serve_container(node: Node, tmp_path: Path) -> None:
    with node.agent() as c:
        node.serving(c)
    node.edit(lambda s: s["containers"].append({"id": "c0ffee", "run": "old", "node": "n1"}))
    work = str(tmp_path / "work")
    bench = BenchRunner(
        "n1", node_info, lambda: None, print, "img:tag", work, jobs={}, docker=str(FAKE_DOCKER)
    )
    assert asyncio.run(bench.sweep()) == []
    assert node.containers() == [RUN_NAME]  # the benchmark's leftover went, the model server did not
    assert node.calls("rm") == [["rm", "-f", "c0ffee"]]


# -----------------------------------------------------------------------------------------------------
# The Hugging Face token


def test_the_hf_token_reaches_the_containers_and_nothing_else(node: Node) -> None:
    with node.agent(hf_token=SECRET) as c:
        info = c.get("/api/v1/serve", headers=AUTH)
        planned = c.post("/api/v1/serve/plan", json=ask(), headers=AUTH)
        assert info.json()["hf_token"] is True
        assert c.post("/api/v1/serve", json=ask(), headers=AUTH).status_code == 202
        node.reached("Loading model")
        assert node.docker()["containers"][0]["hf_token"] == SECRET  # docker took it from the environment
        node.exit_container("Exited (1) 1 second ago", [f"401 Unauthorized for token {SECRET}"])
        failed = node.published("failed")
    assert failed["log_tail"] == ["401 Unauthorized for token ***"]
    assert failed["error"]["cause"] == "Exited (1) 1 second ago: 401 Unauthorized for token ***"
    for run in node.calls("run"):  # by name only: docker takes the value from the agent's environment
        assert run[run.index("HF_TOKEN") - 1] == "-e"
    said = json.dumps([node.docker()["calls"], node.stream, info.json(), planned.json()])
    assert SECRET not in said


async def test_serve_runner_shutdown_is_bounded(tmp_path: Path) -> None:
    """shutdown() must complete within its bounded timeout even if a serve task refuses to settle."""
    runner = serve_mod.ServeRunner(
        "n1",
        node_info,
        lambda _s: None,
        None,
        enabled=True,
        owners=("o",),
        data_dir=tmp_path,
        hf_cache=tmp_path,
        docker=str(FAKE_DOCKER),
        shutdown_timeout_s=0.15,
    )
    started = asyncio.Event()
    blocker = asyncio.Event()

    async def stuck() -> None:
        started.set()
        while not blocker.is_set():
            with contextlib.suppress(asyncio.CancelledError):
                await blocker.wait()

    task = asyncio.create_task(stuck())
    await started.wait()
    runner._serve = serve_mod._Serve(
        state=serve_mod.NodeServeState(
            serve_id="s-stuck",
            owner="o",
            repo="r",
            sha="a" * 40,
            node_id="n1",
            rank=0,
            port=8000,
            status="stopping",
            phase="Stopping",
        ),
        steps=[],
        task=task,
    )
    t0 = time.monotonic()
    await runner.shutdown()
    assert time.monotonic() - t0 < 1.0
    blocker.set()
    await task
