"""The real console, agent and inference subprocess with an isolated loopback SSE endpoint."""

from __future__ import annotations

import json
import time

import pytest
import test_agent_bench_runner as fixtures
from fastapi.testclient import TestClient
from fixtures.console.fakeagent import ServerThread
from netports import free_ports
from test_console_bench_demo import _wait

from sparkline.agent.app import create_app as agent_app
from sparkline.agent.bench import jobs, probes
from sparkline.agent.bench.runner import BenchRunner
from sparkline.agent.sampler import Sampler
from sparkline.console.app import create_app as console_app
from sparkline.console.config import ConsoleConfig

fake_streams = fixtures.fake_streams


@pytest.fixture
def inference_console(tmp_path, monkeypatch):
    # The benchmark client uses real HTTP and the real payload, but needs no host process or GPU data.
    reading = fixtures.sample(time.time())
    reading.procs = []
    monkeypatch.setattr(jobs, "serving_gpu_mem", lambda *_: (None, "No process readings"))
    sampler = Sampler("n1", [], 250)
    runner = BenchRunner(
        "n1",
        fixtures.node_info,
        lambda: reading,
        sampler.publish,
        "img:tag",
        str(tmp_path / "work"),
        probe=probes.Env,
        docker=str(fixtures.FAKE_DOCKER),
    )
    [port] = free_ports(1)
    cfg = ConsoleConfig.model_validate(
        {
            "token": "browser-tok",
            "agent_token": "agent-tok",
            "nodes": [{"id": "n1", "url": f"http://127.0.0.1:{port}"}],
            "web_dist": str(tmp_path / "nodist"),
        }
    )
    app = agent_app(sampler, fixtures.node_info, cfg.agent_token, bench=runner)
    agent = ServerThread(app, port).start()
    try:
        headers = {"Authorization": f"Bearer {cfg.token}"}
        with TestClient(console_app(cfg, tmp_path / "data"), headers=headers) as client:
            deadline = time.monotonic() + 10
            while client.get("/api/v1/cluster").json()["nodes"][0]["status"] != "online":
                assert time.monotonic() < deadline, "Agent did not come online"
                time.sleep(0.05)
            yield client
    finally:
        agent.stop()


def test_inference_sweep_matches_the_resolved_model_and_all_levels(inference_console, fake_streams):
    client = inference_console
    model = "fake/alpha"

    def models(handler):
        assert handler.path == "/v1/models"
        body = json.dumps({"data": [{"id": model, "owned_by": "vllm"}]}).encode()
        handler.send_response(200)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)

    # Four requests per sweep. In sweep four the endpoint fails the entire two-stream level.
    url, bodies = fake_streams(do_GET=models, fail_after=14)
    params = dict(base_url=url, concurrency=2, requests=2, sweep=True, prompt_tokens=128, max_tokens=4)

    def sweep(requested=""):
        body = dict(
            bench_id="llm-inference", nodes=["n1"], params={**params, "model": requested}, confirm=True
        )
        before = len(bodies)
        response = client.post("/api/v1/bench/runs", json=body)
        assert response.status_code == 201, response.text
        run = _wait(client, response.json()["id"])
        assert run["status"] == "succeeded", run["error"]
        assert [b["model"] for b in bodies[before:]] == [model] * 4
        return run

    base = sweep()
    assert base["params"]["model"] == ""
    assert base["metadata"]["inference_coverage"] == {"successful": 4, "planned": 4}
    levels = base["node_states"]["n1"]["detail"]["llm"]["levels"]
    assert [(lv["level"], lv["ok"], lv["decode_samples"]) for lv in levels] == [(1, 2, 2), (2, 2, 2)]
    overlap = {lv["level"]: lv["overlap_streams"] for lv in levels}
    assert overlap[1] == 1 and 1 <= overlap[2] <= 2
    assert all(lv["completion_tokens_source"] == "usage" for lv in levels)
    endpoint = "/api/v1/bench/baselines/llm-inference"
    assert client.put(endpoint, json={"run_id": base["id"]}).json()["baseline_for"]

    # Run again pins the measured model, even when the original request left it blank.
    again = sweep(requested=model)
    assert again["params"]["model"] == model
    assert again["params_key"] == base["params_key"] and again["baseline_run_id"] == base["id"]
    results = {r["metric"]: r for r in again["results"]}
    for lv in levels:
        n = lv["level"]
        assert results[f"ttft_p95_ms_c{n}"]["baseline"] == lv["ttft_p95_ms"]
        assert results[f"decode_tok_s_p10_c{n}"]["baseline"] == lv["decode_tok_s_p10"]

    model = "fake/beta"
    changed = sweep()
    assert changed["params"] == base["params"] and changed["params_key"] != base["params_key"]
    assert changed["baseline_run_id"] is None
    assert all(r["baseline"] is None and not r["regression"] for r in changed["results"])
    comparison = client.get(f"/api/v1/bench/compare?ids={base['id']},{changed['id']}").json()
    assert any("different models" in reason for reason in comparison["comparison_issues"])
    compared = comparison["inference_levels"][base["id"]]["n1"]
    assert len(compared) == 2 and {lv["level"]: lv["overlap_streams"] for lv in compared} == overlap

    model = "fake/alpha"
    partial = sweep()
    assert partial["node_states"]["n1"]["detail"]["llm"]["levels"][1]["overlap_streams"] == 0
    assert partial["metadata"]["inference_coverage"] == {"successful": 2, "planned": 4}
    assert partial["baseline_run_id"] is None and partial["metadata"]["baseline_issue"]
    assert client.put(endpoint, json={"run_id": partial["id"]}).status_code == 400
    assert client.get(f"/api/v1/bench/runs/{base['id']}").json()["baseline_for"]


def test_stream_model_version_behind_an_alias_is_verified_end_to_end(inference_console, fake_streams):
    client = inference_console
    names = ["lab/revision-A", "lab/revision-A"]

    def models(handler):
        handler.send_response(200)
        handler.end_headers()
        handler.wfile.write(b'{"data":[{"id":"alias","owned_by":"vllm"}]}')

    def reply(handler):
        request = json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
        assert request["model"] == "alias"
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        for i, name in enumerate(names):
            message = {"model": name, "choices": [{"delta": {"content": str(i)}}]}
            handler.wfile.write(f"data: {json.dumps(message)}\n\n".encode())
            handler.wfile.flush()
            time.sleep(0.01)
        handler.wfile.write(b'data: {"usage":{"completion_tokens":2,"prompt_tokens":32}}\n\ndata: [DONE]\n\n')

    url, _ = fake_streams(do_GET=models, do_POST=reply)
    params = dict(base_url=url, model="alias", concurrency=2, requests=2, sweep=True, max_tokens=4)

    def sweep():
        body = dict(bench_id="llm-inference", nodes=["n1"], params=params, confirm=True)
        response = client.post("/api/v1/bench/runs", json=body)
        assert response.status_code == 201, response.text
        run = _wait(client, response.json()["id"])
        assert run["status"] == "succeeded", run["error"]
        assert run["params"]["model"] == "alias"
        return run

    base = sweep()
    assert json.loads(base["params_key"])["@response_model"] == names[0]
    endpoint = "/api/v1/bench/baselines/llm-inference"
    assert client.put(endpoint, json={"run_id": base["id"]}).json()["baseline_for"]
    matched = sweep()
    assert matched["baseline_run_id"] == base["id"]
    names[:] = ["lab/revision-B", "lab/revision-B"]
    changed = sweep()
    assert changed["baseline_run_id"] is None
    assert not any(r["regression"] for r in changed["results"])
    comparison = client.get(f"/api/v1/bench/compare?ids={base['id']},{changed['id']}").json()
    assert "Runs use different response models." in comparison["comparison_issues"]

    names[0] = "lab/revision-A"
    mixed = sweep()
    assert mixed["metadata"]["baseline_issue"]
    assert mixed["baseline_run_id"] is None
    assert client.put(endpoint, json={"run_id": mixed["id"]}).status_code == 400
