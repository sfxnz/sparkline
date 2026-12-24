"""Inference evidence across dispatch, SQLite history, comparisons, baseline selection and alerts."""

from __future__ import annotations

import json
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from sparkline.agent.bench.specs import LlmInferenceParams
from sparkline.common.schema import BenchResult, BenchRun, NodeBenchState
from sparkline.console import demo_bench, demo_serve
from sparkline.console.app import create_app
from sparkline.console.bench import apply_baseline, params_key
from sparkline.console.bench_store import BenchStore
from sparkline.console.config import ConsoleConfig

INFERENCE = "llm-inference"
API = "/api/v1/bench"


def result(value=100, metric="decode_tok_s", **extras):
    ex = {"model": "example/A", "engine": "vLLM", "concurrency": 1, "requests": 8, "failed": 0}
    return BenchResult(metric=metric, label="Decode", value=value, unit="tok/s", extras={**ex, **extras})


@pytest.fixture
def api(tmp_path, monkeypatch):
    """Use actual console routes and finalization. Only the agent response is synthetic."""
    app = create_app(ConsoleConfig(web_dist=tmp_path / "no"), tmp_path, demo=True, demo_empty_bench=True)
    with TestClient(app) as client:

        def measure(*results, node="spark1", detail=None, per_node=None, **params):
            async def finished(node, req):
                return NodeBenchState(
                    node_id=node,
                    run_id=req.run_id,
                    bench_id=INFERENCE,
                    status="succeeded",
                    results=per_node[node] if per_node else list(results),
                    detail=detail or {},
                )

            monkeypatch.setattr(app.state.bench.backend, "start", finished)
            response = client.post(
                f"{API}/runs",
                json={
                    "bench_id": INFERENCE,
                    "nodes": list(per_node) if per_node else [node],
                    "params": params,
                    "confirm": True,
                },
            )
            assert response.status_code == 201, response.text
            run = BenchRun.model_validate(response.json())
            assert run.status == "succeeded"
            return run

        yield client, measure


def baseline(client, run):
    return client.put(f"{API}/baselines/{INFERENCE}", json={"run_id": run.id})


def compare(client, *runs):
    response = client.get(f"{API}/compare", params={"ids": ",".join(r.id for r in runs)})
    assert response.status_code == 200
    return response.json()


def test_resolved_models_have_separate_baselines_and_only_matching_results_warn(api):
    client, measure = api
    base = measure(result())
    assert base.params["model"] == ""  # original request remains rerunnable
    assert json.loads(base.params_key)["model"] == "example/A"
    assert baseline(client, base).json()["baseline_for"]
    other = measure(result(50, model="example/B"))
    assert other.baseline_run_id is None and not other.results[0].regression
    assert compare(client, base, other)["comparison_issues"] == ["Runs use different models."]
    assert baseline(client, other).json()["baseline_for"]
    engine = measure(result(50, engine="llama.cpp"))
    assert engine.baseline_run_id is None
    assert compare(client, base, engine)["comparison_issues"] == ["Runs use different engines."]
    peer = measure(result(50), node="spark2")
    assert peer.baseline_run_id is None
    assert compare(client, base, peer)["comparison_issues"] == ["Runs use different benchmark nodes."]
    worse = measure(result(50, engine="vllm"), model="example/A")
    assert worse.baseline_run_id == base.id
    assert worse.results[0].baseline == 100 and worse.results[0].regression
    assert compare(client, base, worse)["comparison_issues"] == []
    warnings = [e for e in client.get("/api/v1/events?severity=warning").json() if e["kind"] == "bench"]
    assert len(warnings) == 1
    assert worse.id in warnings[0]["detail"] and base.id in warnings[0]["detail"]
    assert baseline(client, worse).json()["baseline_for"]
    saved = client.get(f"{API}/runs").json()
    assert {r["id"] for r in saved if r["baseline_for"]} == {other.id, worse.id}


def test_response_versions_behind_one_alias_have_separate_baselines(api):
    client, measure = api
    alias = "example/A"
    base = measure(result(response_model="A-1"), model=alias)
    key = json.loads(base.params_key)
    assert key["model"] == base.params["model"] == base.results[0].extras["model"] == alias
    assert key["@response_model"] == "A-1" and baseline(client, base).is_success
    legacy = measure(result(50))
    for other in (measure(result(50, response_model="A-2")), legacy):
        assert other.baseline_run_id is None and other.results[0].baseline is None
        assert not other.results[0].regression
        assert compare(client, base, other)["comparison_issues"] == ["Runs use different response models."]
        assert not apply_baseline(other.results, base.results, 5)
    same = measure(result(50, response_model="A-1"))
    assert same.baseline_run_id == base.id and same.results[0].regression
    assert compare(client, base, same)["comparison_issues"] == []
    assert baseline(client, legacy).is_success
    echoed = measure(result(50, response_model=alias))
    assert "@response_model" not in json.loads(echoed.params_key)
    assert echoed.baseline_run_id == legacy.id and echoed.results[0].baseline == 50


def test_mixed_response_models_within_a_request_set_or_across_levels_are_ineligible(api):
    client, measure = api

    def sweep(**second):
        return measure(
            result(metric="decode_tok_s_c1", response_model="A-1"),
            result(metric="decode_tok_s_c2", concurrency=2, **second),
            concurrency=2,
            sweep=True,
        )

    known = sweep(response_model="A-1")
    assert baseline(client, known).is_success
    for bad in (
        sweep(response_model="A-1", response_model_inconsistent=True),
        sweep(response_model="A-2"),
        sweep(),
    ):
        assert bad.baseline_run_id is None and all(r.baseline is None for r in bad.results)
        issue = bad.metadata["baseline_issue"]
        assert "inconsistent response models for spark1" in issue
        assert compare(client, known, bad)["comparison_issues"] == [issue]
        response = baseline(client, bad)
        assert response.status_code == 400 and response.json()["problem"]["cause"] == issue


def test_response_models_are_per_client_and_ignore_optional_agent_measurements(api):
    client, measure = api

    def measured(name):
        memory = BenchResult(
            metric="serving_gpu_mem_gib", label="Memory", value=8, unit="GiB", extras={"model": "example/A"}
        )
        energy = BenchResult(
            metric="output_tok_per_joule",
            label="Efficiency",
            value=3,
            unit="tok/J",
            extras={"model": "example/A", "method": "gpu_power_trapezoid_v1"},
        )
        return measure(
            per_node={
                "spark1": [result(response_model="A-1"), memory, energy],
                "spark2": [result(response_model=name)],
            }
        )

    base = measured("example/A")
    assert json.loads(base.params_key)["@response_model"] == {"spark1": "A-1"}
    assert baseline(client, base).is_success
    changed = measured("A-2")
    assert json.loads(changed.params_key)["@response_model"] == {"spark1": "A-1", "spark2": "A-2"}
    assert changed.baseline_run_id is None and all(r.baseline is None for r in changed.results)
    assert compare(client, base, changed)["comparison_issues"] == ["Runs use different response models."]
    matched = measured("example/A")
    assert matched.baseline_run_id == base.id and all(r.baseline is not None for r in matched.results)


def test_partial_success_cannot_set_or_regress_a_baseline(api):
    client, measure = api
    base = measure(result())
    assert baseline(client, base).is_success
    partial = measure(result(50, failed=7))
    assert partial.metadata["inference_coverage"] == {"successful": 1, "planned": 8}
    assert partial.baseline_run_id is None and partial.results[0].baseline is None
    assert not partial.results[0].regression
    response = baseline(client, partial)
    assert response.status_code == 400
    assert response.json()["problem"]["cause"] == partial.metadata["baseline_issue"]
    assert "1 of 8" in partial.metadata["baseline_issue"]
    assert partial.metadata["baseline_issue"] in compare(client, base, partial)["comparison_issues"]
    assert measure(result(98)).baseline_run_id == base.id
    assert not [e for e in client.get("/api/v1/events?severity=warning").json() if e["kind"] == "bench"]


def test_placeholder_engine_blocks_baselines_and_explains_why(api):
    client, measure = api
    known = measure(result())
    assert baseline(client, known).is_success
    unknown = measure(result(50, engine="unknown engine"))
    assert unknown.baseline_run_id is None and not unknown.results[0].regression
    issue = unknown.metadata["baseline_issue"]
    assert "did not report which inference engine" in issue
    assert compare(client, known, unknown)["comparison_issues"] == [issue]
    response = baseline(client, unknown)
    assert response.status_code == 400 and response.json()["problem"]["cause"] == issue


def test_equivalent_endpoint_paths_share_a_baseline_but_keep_rerun_parameters(api):
    client, measure = api
    endpoint = "http://127.0.0.1:8000/proxy"
    base = measure(result(), base_url=endpoint + "/v1/")
    assert baseline(client, base).is_success
    assert json.loads(base.params_key)["base_url"] == endpoint
    assert client.get(f"{API}/runs/{base.id}").json()["params"]["base_url"] == endpoint + "/v1/"
    for suffix in ("", "/", "/v1"):
        same = measure(result(50), base_url=endpoint + suffix)
        assert same.params_key == base.params_key and same.baseline_run_id == base.id
        assert same.results[0].regression and compare(client, base, same)["comparison_issues"] == []
    other = measure(result(50), base_url=endpoint + "/v1/v1")
    assert other.baseline_run_id is None
    assert json.loads(other.params_key)["base_url"] == endpoint + "/v1"


def test_multiple_clients_keep_independent_models_counts_and_results(api):
    client, measure = api
    level = {"level": 1, "requests": 8, "ok": 8, "failed": 0}
    base = measure(
        per_node={"spark1": [result()], "spark2": [result(80, model="example/B")]},
        detail={"llm": {"levels": [level]}},
    )
    assert base.metadata["inference_coverage"] == {"successful": 16, "planned": 16}
    assert baseline(client, base).is_success
    reordered = measure(per_node={"spark2": [result(50, model="example/B")], "spark1": [result()]})
    assert reordered.baseline_run_id == base.id
    assert [r.node_id for r in reordered.results if r.regression] == ["spark2"]
    compared = compare(client, base, reordered)
    assert not compared["comparison_issues"]
    assert compared["inference_levels"] == {base.id: {"spark1": [level], "spark2": [level]}}
    changed = measure(per_node={"spark1": [result()], "spark2": [result(50, model="example/C")]})
    assert (
        changed.baseline_run_id is None
        and "different models" in compare(client, base, changed)["comparison_issues"][0]
    )
    missing = measure(per_node={"spark1": [result()], "spark2": []})
    assert missing.metadata["inference_coverage"] == {"successful": 8, "planned": 16}
    assert missing.baseline_run_id is None and baseline(client, missing).status_code == 400


def test_failed_sweep_level_with_no_rows_counts_as_missing(api):
    client, measure = api
    params = {"sweep": True, "concurrency": 4, "requests": 2}
    levels = [
        result(metric=f"decode_tok_s_c{c}", concurrency=c, level=c, requests=max(2, c)) for c in (1, 2, 4)
    ]
    peak = result(metric="peak_output_tok_s", concurrency=4, level=4, requests=4)
    energy = result(metric="output_tok_per_joule", method="gpu_power_trapezoid_v1")
    energy.extras = {"method": "gpu_power_trapezoid_v1", "power_scope": "gpu_rail"}
    full = measure(*levels, peak, energy, **params)
    assert full.metadata["inference_coverage"] == {"successful": 8, "planned": 8}
    assert baseline(client, full).is_success
    # The payload omits the 2-stream level entirely when none of its requests succeed.
    missing = measure(levels[0], levels[2], peak, **params)
    assert missing.metadata["inference_coverage"] == {"successful": 6, "planned": 8}
    assert missing.baseline_run_id is None and baseline(client, missing).status_code == 400
    assert measure(*levels, peak, **params).baseline_run_id == full.id


@pytest.mark.parametrize(
    "extras",
    [
        {"model": ""},
        {"response_model": ""},
        {"response_model": {"bad": "type"}},
        {"engine": None},
        {"engine": {"bad": "type"}},
        {"failed": True},
        {"failed": -1},
        {"failed": 9},
        {"requests": 7},
        {"requests": None},
        {"concurrency": 2},
    ],
)
def test_incomplete_or_malformed_evidence_stays_visible_but_cannot_be_a_baseline(api, extras):
    client, measure = api
    run = measure(result(**extras))
    assert run.results[0].value == 100
    assert run.metadata["baseline_issue"] and baseline(client, run).status_code == 400


def test_missing_counts_inconsistent_models_and_disagreeing_counts_reject_baselines(api):
    client, measure = api
    missing = result()
    missing.extras = {}
    for run in (
        measure(missing),
        measure(result(), result(metric="output", model="example/B")),
        measure(result(), result(metric="output", requests=3)),
        measure(result(), model="example/B"),
    ):
        assert run.metadata["baseline_issue"] and baseline(client, run).status_code == 400


def test_compare_reports_only_level_inputs_and_preserves_unit_boundaries(api):
    client, measure = api
    level = {
        "level": 1,
        "requests": 8,
        "ok": 8,
        "failed": 0,
        "decode_samples": 8,
        "ttft_p95_ms": 550,
        "decode_tok_s_p10": 41,
        "out_tok_s": 42,
        "completion_tokens_source": "usage",
        "prompt_tokens_min": 122880,
        "prompt_tokens_max": 122894,
        "prompt_tokens_source": "usage",
        "served_context_tokens": 131072,
    }
    detail = {"llm": {"levels": [{**level, "text": "private"}], "timeline": {"1": "private"}}}
    one = measure(result(), detail=detail)
    two = measure(result().model_copy(update={"unit": "ms", "better": "lower"}))
    compared = compare(client, one, two)
    assert compared["inference_levels"] == {one.id: {"spark1": [level]}}
    assert "private" not in json.dumps(compared)
    assert compared["comparison_issues"] == ["Runs use different measurement methods."]
    assert [m["unit"] for m in compared["metrics"]] == ["tok/s", "ms"]
    assert all(len(m["values"]) == 1 for m in compared["metrics"])


def test_compare_preserves_only_known_prompt_sources_and_numeric_context_fields(api):
    client, measure = api
    levels = [
        {"level": i, "prompt_tokens_source": value}
        for i, value in enumerate(("mixed", "estimate", "simulated"), 1)
    ]
    invalid = {
        "level": 4,
        "prompt_tokens_source": "private",
        "completion_tokens_source": "mixed",
        "prompt_tokens_min": True,
        "prompt_tokens_max": ["private"],
        "served_context_tokens": "private",
    }
    one = measure(result(), detail={"llm": {"levels": [*levels, invalid]}})
    compared = compare(client, one, measure(result()))
    assert compared["inference_levels"] == {one.id: {"spark1": [*levels, {"level": 4}]}}
    assert "private" not in json.dumps(compared)


def test_method_changes_never_apply_a_token_rate_baseline(api):
    client, measure = api
    base = measure(result(completion_tokens_source="usage"))
    assert baseline(client, base).is_success
    for extra in ({"completion_tokens_source": "estimate"}, {}, {"method": "different"}):
        changed = measure(result(50, **extra))
        assert changed.results[0].baseline is None and changed.baseline_run_id is None
        assert (
            "Runs use different measurement methods." in compare(client, base, changed)["comparison_issues"]
        )
    # Check the shared lower-level comparison too, even independently of params_key gating.
    for changed in (result(50, model="example/B"), result(50, failed=7), result(50, engine="other")):
        assert apply_baseline([changed], [result()], 5) == [] and changed.baseline is None


@pytest.mark.parametrize("previous", [{}, {"completion_tokens_source": "estimate"}])
def test_different_token_counts_skip_rates_but_still_warn_on_slower_first_token(api, previous):
    client, measure = api

    def measured(latency, rate, **source):
        ttft = result(latency, "ttft_p95_ms", **source)
        ttft.unit, ttft.better, ttft.label = "ms", "lower", "First token"
        return measure(ttft, result(rate, **source))

    base = measured(200, 100, **previous)
    assert baseline(client, base).is_success
    new = measured(300, 50, completion_tokens_source="usage")
    assert new.baseline_run_id == base.id and "measurement method" in new.metadata["comparison_issue"]
    ttft, rate = new.results
    assert ttft.regression and ttft.baseline == 200
    assert not rate.regression and rate.baseline is None
    warnings = [e for e in client.get("/api/v1/events?severity=warning").json() if e["kind"] == "bench"]
    assert [e["metric"] for e in warnings] == ["ttft_p95_ms"]


def test_old_complete_baselines_survive_restart_but_unverified_verdicts_are_hidden():
    db = sqlite3.connect(":memory:", isolation_level=None)
    old = BenchStore(db)

    def insert_old(run_id, stamp, *, model="", failed=0, endpoint="http://127.0.0.1:8000"):
        params = LlmInferenceParams(model=model).model_dump()
        params["base_url"] = endpoint
        row = result(failed=failed)
        row.node_id = "spark1"
        row.baseline, row.regression = 200, True
        run = BenchRun(
            id=run_id,
            nodes=["spark1"],
            bench_id=INFERENCE,
            params=params,
            params_key=params_key(INFERENCE, params),
            created_ts=stamp,
            status="succeeded",
            baseline_run_id="previous",
            results=[row],
        )
        # Simulate 0.5's raw SQLite format without going through 0.6's normalization.
        db.execute(
            "INSERT INTO bench_runs VALUES (?,?,?,?,?,?,?)",
            (
                run.id,
                INFERENCE,
                run.status,
                stamp,
                json.dumps(run.nodes),
                run.params_key,
                run.model_dump_json(),
            ),
        )
        old.set_baseline(INFERENCE, run.params_key, run.id, ts=stamp)

    insert_old("explicit", 1, model="example/A")
    insert_old("auto", 2, endpoint="http://127.0.0.1:8000/v1/")
    insert_old("partial", 3, model="bad", failed=7)
    insert_old("invalid", 4, endpoint="http://[invalid")
    insert_old("missing", 5, endpoint=None)
    before = db.execute("SELECT id,data FROM bench_runs ORDER BY id").fetchall()
    for _ in range(2):
        store = BenchStore(db)
        auto = store.get("auto")
        assert auto.baseline_for and json.loads(auto.params_key)["model"] == "example/A"
        assert auto.params["base_url"].endswith("/v1/")
        assert json.loads(auto.params_key)["base_url"] == "http://127.0.0.1:8000"
        assert store.baseline_id(INFERENCE, auto.params_key) == auto.id
        assert store.guide_runs() == ("auto", "auto")
        assert not store.get_summary("explicit").baseline_for
        partial = store.get("partial")
        assert partial.metadata["baseline_issue"] and not partial.baseline_for
        for run_id in ("invalid", "missing"):
            run = store.get(run_id)
            assert "endpoint" in run.metadata["baseline_issue"] and not run.baseline_for
        for run in store.run_list():
            assert run.results[0].value == 100 and run.results[0].baseline is None
            assert not run.results[0].regression and run.baseline_run_id is None
            assert run.metadata["comparison_issue"]
        assert db.execute("SELECT id,data FROM bench_runs ORDER BY id").fetchall() == before
    db.close()


def test_two_node_recipe_provenance_is_pinned_to_its_head_and_port(tmp_path, monkeypatch):
    monkeypatch.setattr(demo_serve, "PHASES", [("Starting", 0.01), ("Waiting for API", 0.01)])
    monkeypatch.setattr(demo_bench, "TICK_S", 0.01)
    monkeypatch.setattr(demo_bench, "demo_duration", lambda *args: 0.05)
    repo = "Demo-Duo-90B-EXL3-2x-dgx-spark"
    app = create_app(ConsoleConfig(web_dist=tmp_path / "no"), tmp_path, demo=True, demo_empty_bench=True)
    with TestClient(app) as client:
        deadline = time.monotonic() + 15
        while not all(n["status"] == "online" for n in client.get("/api/v1/cluster").json()["nodes"]):
            assert time.monotonic() < deadline
            time.sleep(0.05)
        pre = client.get(f"/api/v1/recipes/{repo}/preflight").json()
        assert pre["ok"], pre
        req = {"repo": repo, "sha": pre["sha"], "assignments": pre["assignments"], "confirm": True}
        response = client.post("/api/v1/serves", json=req)
        assert response.status_code == 201, response.text
        serve = response.json()
        while client.get("/api/v1/serves").json()[0]["status"] != "serving":
            assert time.monotonic() < deadline
            time.sleep(0.05)
        port, head = serve["port"], serve["head"]
        endpoint = f"http://127.0.0.1:{port}/v1"
        prompt = {"bench_id": INFERENCE, "nodes": [head], "params": {"base_url": endpoint}, "confirm": True}
        run = client.post(f"{API}/runs", json=prompt).json()
        while run["status"] in ("queued", "running"):
            assert time.monotonic() < deadline
            time.sleep(0.05)
            run = client.get(f"{API}/runs/{run['id']}").json()
        assert run["status"] == "succeeded"
        recipe = run["metadata"]["recipe"]
        assert recipe["nodes"] == ["spark1", "spark2"] and recipe["sha"] == pre["sha"]
        assert recipe["serve_id"] == serve["id"] and recipe["head"] == head
        key = json.loads(run["params_key"])
        assert key["model"] == pre["recipe"]["models"][0]
        assert key["@recipe"] == {k: recipe[k] for k in ("owner", "repo", "sha", "nodes")}
        match = app.state.bench._serving_recipe
        assert match(head, f"http://[::1]:{port}") == recipe
        assert match(head, f"http://127.0.0.1:{port + 1}") is None
        assert match(head, f"http://192.0.2.100:{port}") is None
        assert match("spark2", endpoint) is None
        assert match(head, endpoint + "/other") is None
        assert client.post(f"/api/v1/serves/{serve['id']}/stop").status_code == 202
        assert match(head, endpoint) is None
        assert client.get(f"{API}/runs/{run['id']}").json()["metadata"]["recipe"] == recipe
