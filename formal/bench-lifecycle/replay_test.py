"""Regression tests for BenchLifecycle.tla's three former orphan-job findings against the real code: a real
console and two real agents (BenchRunner) over loopback sockets, with hanging fake payloads in place of
benchmarks. No Docker, GPU or network beyond 127.0.0.1.

    server/.venv/bin/python -m pytest formal/bench-lifecycle/replay_test.py -q

Each test verifies that the agent's job is cleanly cancelled / never left orphaned, and the node is
immediately reusable for the next benchmark.
"""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

TESTS = Path(__file__).resolve().parents[2] / "server" / "tests"
sys.path[:0] = [str(TESTS), str(TESTS / "fixtures" / "console")]
from fakeagent import ServerThread  # noqa: E402
from netports import free_ports  # noqa: E402
from test_agent_bench_runner import FAKE_DOCKER, fake, node_info  # noqa: E402

from sparkline.agent.app import create_app as agent_app  # noqa: E402
from sparkline.agent.bench import probes  # noqa: E402
from sparkline.agent.bench.runner import BenchRunner  # noqa: E402
from sparkline.agent.sampler import Sampler  # noqa: E402
from sparkline.common.schema import Problem  # noqa: E402
from sparkline.console import bench as bench_mod  # noqa: E402
from sparkline.console.app import create_app as console_app  # noqa: E402
from sparkline.console.config import ConsoleConfig  # noqa: E402

BROWSER = {"Authorization": "Bearer browser-tok"}


async def never_ready(job, _params) -> None:
    """An RDMA server whose listening port the agent never sees: it runs, but Job.set_ready never fires."""
    await job.run([sys.executable, "-c", "import time; time.sleep(600)"])


def wait_for(pred, timeout: float, what: str):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if v := pred():
            return v
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


@pytest.fixture
def cluster(tmp_path):
    """Console + agents n1, n2, catalog warmed, so from then on only a start's fresh environment probe
    (BenchRunner._start -> env(fresh=True)) calls probe(). Faults for n's next start:
    `slow[n].set()` - the probe takes 11 s, longer than the console's 10 s read timeout;
    `refuse[n].set()` - the probe finds a problem, so the agent refuses the start with 422."""
    p1, p2, pc = free_ports(3)
    slow = {n: threading.Event() for n in ("n1", "n2")}
    refuse = {n: threading.Event() for n in ("n1", "n2")}
    runners, threads = {}, []

    def probe(n):
        def run() -> probes.Env:
            if slow[n].is_set():
                slow[n].clear()
                time.sleep(11)
            if refuse[n].is_set():
                refuse[n].clear()
                pb = Problem(message=f"Refused on {n}", cause="replay fault", fix="")
                return probes.Env(docker=pb, cpu_cap=pb)
            return probes.Env()

        return run

    for n, port in (("n1", p1), ("n2", p2)):
        runners[n] = BenchRunner(
            n, node_info, lambda: None, (sampler := Sampler(n, [], 1000)).publish, "img:tag",
            str(tmp_path / n), jobs={"gpu-matmul": fake("hang"), "rdma-bw-lat": never_ready},
            probe=probe(n), kill_grace_s=0.5, docker=str(FAKE_DOCKER),
        )
        threads.append(ServerThread(agent_app(sampler, node_info, "agent-tok", bench=runners[n]), port).start())
    cfg = ConsoleConfig.model_validate({
        "token": "browser-tok", "agent_token": "agent-tok", "web_dist": str(tmp_path / "nodist"),
        "nodes": [{"id": "n1", "url": f"http://127.0.0.1:{p1}"}, {"id": "n2", "url": f"http://127.0.0.1:{p2}"}],
    })
    threads.append(ServerThread(console_app(cfg, tmp_path / "data"), pc).start())
    http = httpx.Client(base_url=f"http://127.0.0.1:{pc}", headers=BROWSER, timeout=30)
    nodes = lambda: http.get("/api/v1/cluster").json()["nodes"]  # noqa: E731
    wait_for(lambda: all(x["status"] == "online" for x in nodes()), 15, "agents online")
    assert http.get("/api/v1/bench/catalog").status_code == 200
    yield http, runners, slow, refuse
    for r in runners.values():  # stop what the console left behind
        if r.current is not None:
            r.cancel(r.current.state.run_id)
    wait_for(lambda: all(r.current is None for r in runners.values()), 10, "agent jobs to stop")
    http.close()
    for t in reversed(threads):
        t.stop()


def create(http, bench_id: str, nodes: list[str]):
    return http.post("/api/v1/bench/runs", json={"bench_id": bench_id, "nodes": nodes, "params": {}, "confirm": True})


def console_runs(http) -> list[dict]:
    return http.get("/api/v1/bench/runs", params={"limit": 50}).json()


def assert_no_orphan(runner: BenchRunner, timeout: float = 15.0) -> None:
    """The agent has no job left running after the console finished or aborted the run."""
    wait_for(lambda: runner.current is None, timeout, "agent job to be cleared (no orphan)")


def test_start_timeout_cancels_slow_agent_and_leaves_no_orphan(cluster):
    """SlowStart / NoOrphan_StartFailed: create -> POST /runs to n1 -> the console's read times out (503) ->
    the console spawns _ensure_cancel, which cancels the in-flight start on n1 so no job is left orphaned
    and the next run succeeds immediately."""
    http, runners, slow, _ = cluster
    slow["n1"].set()
    r = create(http, "gpu-matmul", ["n1"])
    assert r.status_code == 503, r.text
    # Wait for the slow probe (11 s) to finish and confirm n1 did not leave a running orphan.
    time.sleep(2.0)
    assert_no_orphan(runners["n1"], timeout=15.0)
    assert all(x["status"] == "cancelled" for x in [s.model_dump() for s in runners["n1"].finished][:1])
    again = create(http, "gpu-matmul", ["n1"])
    assert again.status_code == 201, again.text
    run_id = again.json()["id"]
    assert http.post(f"/api/v1/bench/runs/{run_id}/cancel").status_code == 202
    wait_for(
        lambda: http.get(f"/api/v1/bench/runs/{run_id}").json()["status"] == "cancelled", 10, "cancel next"
    )
    assert_no_orphan(runners["n1"])


def test_rdma_server_not_ready_cancels_server_and_leaves_no_orphan(cluster, monkeypatch):
    """Reliable / NoOrphan_ServerNotReady: rdma-bw-lat -> the server (n2) starts but is not ready within
    READY_TIMEOUT_S -> the console cancels n2 before finalizing the run as failed -> no orphan on n2."""
    http, runners, _, _ = cluster
    monkeypatch.setattr(bench_mod, "READY_TIMEOUT_S", 1.0)
    run = create(http, "rdma-bw-lat", ["n1", "n2"]).json()
    done = wait_for(
        lambda: (x := http.get(f"/api/v1/bench/runs/{run['id']}").json())["status"] == "failed" and x,
        10,
        "fail",
    )
    assert done["error"]["message"] == "RDMA server on n2 did not become ready"
    assert_no_orphan(runners["n2"])
    assert runners["n1"].current is None  # the client was never started


def test_lost_cancel_is_retried_and_leaves_no_orphan(cluster, monkeypatch):
    """LostCancel / NoOrphan_CancelTimeout: user cancel -> the first cancel request to n1 fails with 503 ->
    _ensure_cancel retries with backoff -> n1 receives the cancel and stops cleanly with zero orphan."""
    http, runners, _, _ = cluster
    monkeypatch.setattr(bench_mod, "CANCEL_TIMEOUT_S", 5.0)
    monkeypatch.setattr(bench_mod, "CANCEL_RETRY_BASE_S", 0.2)
    real_cancel, failed = bench_mod.AgentBackend.cancel, []

    async def cancel_fails_once(self, node, run_id):
        if not failed:
            failed.append(node)
            raise bench_mod.BenchError(503, Problem(message=f"{node} is unreachable", cause="test", fix=""))
        await real_cancel(self, node, run_id)

    monkeypatch.setattr(bench_mod.AgentBackend, "cancel", cancel_fails_once)
    run = create(http, "gpu-matmul", ["n1"]).json()
    wait_for(lambda: runners["n1"].current, 5, "the agent's job")
    assert http.post(f"/api/v1/bench/runs/{run['id']}/cancel").status_code == 202
    done = wait_for(
        lambda: (x := http.get(f"/api/v1/bench/runs/{run['id']}").json())["status"] == "cancelled" and x,
        10,
        "end",
    )
    assert failed == ["n1"]
    assert_no_orphan(runners["n1"])
    assert not any("did not confirm cancellation" in ln for ln in done["log_tail"])
