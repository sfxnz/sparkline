"""A run reports output per joule only with a complete, scoped measurement."""

from types import SimpleNamespace

import pytest
from test_agent_bench_runner import make_job, sample

from sparkline.agent.bench import efficiency, jobs
from sparkline.agent.bench.specs import LlmInferenceParams


def row(level=1, **values):
    requests = max(2, level)
    return {
        "level": level,
        "requests": requests,
        "ok": requests,
        "failed": 0,
        "completion_tokens": 50 * requests,
        "completion_tokens_source": "usage",
        **values,
    }


def test_output_is_the_sum_of_every_request_at_every_level():
    p = LlmInferenceParams(requests=2, concurrency=3, sweep=True)
    detail = {"llm": {"levels": [row(1), row(2), row(3)]}}
    assert efficiency.completion_tokens(detail, p) == 350


@pytest.mark.parametrize(
    "rows",
    [
        None,
        [row(1)],
        [row(1), row(1)],
        [row(1), row(2, failed=1, ok=1)],
        [row(1), row(2, ok=1)],
        [row(1), row(2, requests=1)],
        [row(1), row(2, completion_tokens_source="estimate")],
        [row(1), row(2, completion_tokens=0)],
        [row(1), row(2, completion_tokens=257)],
        [row(1), row(2, completion_tokens=float("nan"))],
    ],
)
def test_incomplete_or_estimated_tokens_are_never_extrapolated(rows):
    p = LlmInferenceParams(requests=2, concurrency=2, sweep=True)
    assert efficiency.completion_tokens({"llm": {"levels": rows}}, p) is None


def reading(t, watts=40):
    s = sample(t)
    s.seq = t
    s.procs = []
    s.gpu[0].power_w = watts
    return s


async def test_measurement_clips_both_edges_and_waits_for_a_bracketing_sample(tmp_path):
    job = make_job(tmp_path, "llm-inference")
    meter = efficiency.RailEnergy(100.4, reading(100, 20))
    for t in range(101, 104):
        meter.add(reading(t, 20 + 10 * (t - 100)))

    class Latest:
        def __call__(self):
            return reading(103, 50)  # last sample is also the latest, counted once

        async def wait_next(self, last_ts, stop):
            assert last_ts == 103
            return reading(104, 60)

    job.runner.latest = Latest()
    # Integrate the ramp between the interpolated boundary values 24 W and 58 W over 3.4 s.
    assert await meter.finish(job, 103.8) == pytest.approx(3.4 * (24 + 58) / 2)
    assert meter.samples == 5


@pytest.mark.parametrize("case", ["lost", "stale", "reset", "missed", "zero", "gap", "short", "no-end"])
async def test_energy_requires_the_whole_window(tmp_path, case):
    job = make_job(tmp_path, "llm-inference")
    meter = efficiency.RailEnergy(100.5, reading(97 if case == "stale" else 100))
    for t in range(101, 105):
        s = reading(t)
        if t == 102:
            if case == "lost":
                s.gpu = []
            if case == "gap":
                s.gpu[0].power_w = None
            if case == "zero":
                s.gpu[0].power_w = 0
            if case == "reset":
                s.ts = 100
            if case == "missed":
                continue
        meter.add(s)
    job.runner.latest = lambda: reading(104 if case == "no-end" else 105)
    assert await meter.finish(job, 102 if case == "short" else 104.5) is None


@pytest.mark.parametrize(
    "case",
    ["single", "remote", "proxy", "port", "distributed", "recovered", "swapped", "multi-gpu", "estimated"],
)
async def test_inference_job_scopes_efficiency_to_the_matching_single_node_recipe(
    tmp_path, monkeypatch, case
):
    url = "http://127.0.0.1:8000"
    if case == "remote":
        url = "http://10.0.0.5:8000"
    if case == "proxy":
        url += "/proxy"
    job = make_job(tmp_path, "llm-inference", {"base_url": url, "requests": 2})
    if case == "multi-gpu":
        job.info.gpus.append(job.info.gpus[0].model_copy(update={"index": 1}))
    node_count = {"distributed": 2, "recovered": None}.get(case, 1)
    port = 9000 if case == "port" else 8000
    coordinator = job.runner._coordinator
    coordinator.set_serve_state("serving", serve_id="s1", port=port, nodes=node_count)
    now = iter([100.5, 104.5])
    monkeypatch.setattr(jobs, "time", SimpleNamespace(time=lambda: next(now), monotonic=jobs.time.monotonic))
    monkeypatch.setattr(jobs, "_local_ips", lambda: set())
    monkeypatch.setattr(jobs, "serving_gpu_mem", lambda *_: (None, "unavailable"))
    job.runner.latest = lambda: reading(100)

    async def run(_argv):
        if case == "swapped":
            coordinator.set_serve_state("serving", serve_id="s2", port=port, nodes=node_count)
        job.runner.latest = lambda: reading(105)
        job.add_result(
            metric="decode_tok_s",
            label="Decode",
            value=25,
            unit="tok/s",
            extras={"model": "m", "engine": "e"},
        )
        source = "estimate" if case == "estimated" else "usage"
        job.state.detail = {"llm": {"levels": [row(completion_tokens_source=source)]}}

    async def feed(_job, coro, track):
        for t in range(100, 105):
            track(reading(t))
        await coro

    monkeypatch.setattr(job, "run", run)
    monkeypatch.setattr(jobs, "_with_sampling", feed)
    await jobs.llm_inference(job, job.params)
    found = [r for r in job.state.results if r.metric == "output_tok_per_joule"]
    if case == "single":
        assert "efficiency_note" not in job.state.metadata
        (r,) = found
        assert (r.value, r.unit, r.better) == (100 / 160, "tok/J", "higher")
        assert r.extras == {
            "engine": "e",
            "model": "m",
            "completion_tokens": 100,
            "completion_tokens_source": "usage",
            "method": "gpu_power_trapezoid_v1",
            "power_scope": "gpu_rail",
            "energy_j": 160,
            "duration_s": 4,
            "samples": 6,
        }
    else:
        assert found == []
        assert job.state.metadata["efficiency_note"]
