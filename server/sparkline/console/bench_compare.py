"""Evidence used by the baseline checker and the side-by-side comparison.

Inference can succeed with just one successful request, even if a whole level failed.
Each successful level repeats its request counts on every rate and latency result.
Use those counts once per level and the *planned* workload as the denominator.
The same check works on history summaries, which omit the full stream timeline.
"""

from __future__ import annotations

import json
from typing import Any

from ..agent.bench.specs import check_base_url, levels
from ..common.schema import BenchResult, BenchRun


def _inference_evidence(run: BenchRun, key: dict[str, Any]) -> str | None:
    if not run.nodes or len(set(run.nodes)) != len(run.nodes):
        return "The benchmark clients are missing or duplicated."
    concurrency, requests = run.params.get("concurrency"), run.params.get("requests")
    if type(concurrency) is not int or concurrency < 1 or type(requests) is not int or requests < 1:
        return "The inference workload is missing or incomplete."
    wanted = {c: max(requests, c) for c in levels(concurrency, run.params.get("sweep") is True)}
    counts: dict[tuple[str, int], tuple[int, int]] = {}
    models, engines = dict[str, str](), dict[str, str]()
    response_models: dict[str, str] = {}
    for result in run.results:
        ex = result.extras
        # Agent memory and energy measurements are optional, not additional requests.
        if "requests" not in ex and "failed" not in ex:
            continue
        model, engine = ex.get("model"), ex.get("engine")
        if not isinstance(model, str) or not model.strip():
            return "The endpoint did not identify the model."
        # llm_common.endpoint_model falls back to this label when neither the model
        # owner nor the server header identifies an engine.
        if not isinstance(engine, str) or engine.strip().casefold() in ("", "unknown engine"):
            return "The endpoint did not report which inference engine served this model."
        node = result.node_id
        if not node or node not in run.nodes:
            return "A measurement does not identify its benchmark client."
        if (
            models.setdefault(node, model) != model
            or engines.setdefault(node, engine.casefold()) != engine.casefold()
            or (run.params.get("model") and run.params["model"] != model)
        ):
            return f"The model or engine differs within the results from {node}."
        # A stable request alias can point to different model revisions. Older
        # agents and endpoints that echo the request have no additional identity.
        response_model = ex.get("response_model", model)
        if (
            ex.get("response_model_inconsistent") is True
            or not isinstance(response_model, str)
            or not response_model.strip()
            or response_models.setdefault(node, response_model) != response_model
        ):
            return f"The endpoint reported inconsistent response models for {node}."
        c = ex.get("level", ex.get("concurrency"))
        total, failed = ex.get("requests"), ex.get("failed")
        if (
            type(c) is not int
            or c not in wanted
            or ex.get("concurrency", c) != c
            or type(total) is not int
            or type(failed) is not int
            or not 0 <= failed <= total
            or counts.setdefault((node, c), (total, failed)) != (total, failed)
        ):
            return "The reported request counts are inconsistent."
    if not counts:
        return "Request coverage was not recorded for this run."
    planned = len(run.nodes) * sum(wanted.values())
    successful = sum(total - failed for total, failed in counts.values())
    if successful <= planned:
        run.metadata["inference_coverage"] = {"successful": successful, "planned": planned}
    if any(total != wanted[c] for (_, c), (total, _) in counts.items()):
        return "The number of requests differs from the planned workload."
    if successful != planned:
        return f"Only {successful} of {planned} requests succeeded across the planned levels."
    # Preserve the original parameters for reruns and the stored effective request count
    # for older payloads. An explicit and an automatically chosen identical model match.
    # Normalize from the request, not an already normalized key, so repeated reads
    # never strip an additional /v1 from a path prefix.
    endpoint = run.params.get("base_url", key.get("base_url"))
    if not isinstance(endpoint, str):
        return "The recorded inference endpoint is missing."
    try:
        key["base_url"] = check_base_url(endpoint)
    except ValueError:
        return "The recorded inference endpoint is invalid."
    # Different clients can reach different endpoints at the same loopback URL.
    node = run.nodes[0]
    distinct = {n: name for n, name in response_models.items() if name != models[n]}
    if distinct:
        key["@response_model"] = distinct[node] if len(run.nodes) == 1 else distinct
    recipe_fields = ("owner", "repo", "sha", "nodes")
    if len(run.nodes) == 1:
        key.update({"model": models[node], "@engine": engines[node], "@node": node})
        if recipe := run.metadata.get("recipe"):
            # A second launch of the same revision on the same ranks is still comparable.
            key["@recipe"] = {k: recipe[k] for k in recipe_fields}
    else:
        key.update({"model": models, "@engine": engines, "@node": sorted(run.nodes)})
        if recipes := run.metadata.get("recipes"):
            key["@recipe"] = {n: {k: r[k] for k in recipe_fields} for n, r in recipes.items()}
    return None


def prepare_inference(run: BenchRun) -> None:
    """Finish the identity after the endpoint resolves the model. Also works on pre-0.6 history."""
    if run.bench_id != "llm-inference" or run.status != "succeeded":
        return
    try:
        key = json.loads(run.params_key)
    except ValueError:
        key = None
    if (not isinstance(key, dict) or "@node" not in key) and run.baseline_run_id:
        # Earlier consoles compared blank model parameters and partially successful levels.
        # Keep the recorded measurements but do not present those unchecked verdicts as facts.
        run.metadata["comparison_issue"] = "This older comparison did not verify model and request coverage."
        run.baseline_run_id = None
        for r in run.results:
            r.baseline, r.regression = None, False
    if not isinstance(key, dict):
        run.metadata["baseline_issue"] = "The original inference workload was not recorded."
    elif issue := _inference_evidence(run, key):
        run.metadata["baseline_issue"] = issue
    else:
        run.params_key = json.dumps(key, sort_keys=True, separators=(",", ":"))


def result_method(r: BenchResult, *, include_model: bool = True) -> str:
    """Only compare values measured the same way. Result extras may contain non-scalar JSON."""
    fields = ("method", "power_scope", "modelled_on", "version", "fingerprint", "completion_rate")
    method = {k: r.extras[k] for k in fields if k in r.extras}
    if include_model:
        method["model"] = r.extras.get("model")
        method["engine"] = str(r.extras.get("engine", "")).casefold()
        if "requests" in r.extras:
            if r.extras.get("response_model", method["model"]) != method["model"]:
                method["response_model"] = r.extras["response_model"]
            if r.extras.get("response_model_inconsistent") is True:
                method["response_model_inconsistent"] = True
    if r.metric.startswith(("decode_tok_s", "peak_output_tok_s", "output_tok_per_joule")):
        method["tokens"] = r.extras.get(
            "completion_tokens_source", "simulated" if r.extras.get("simulated") is True else None
        )
    if r.metric == "prefill_tok_s":
        method["prompt"] = r.extras.get("prompt_tokens_source")
    for flag in ("smoke", "simulated"):
        if r.extras.get(flag) is True:
            method[flag] = True
    return json.dumps([r.unit, r.better, method], sort_keys=True)


def comparison_issues(runs: list[BenchRun]) -> list[str]:
    """Collect reasons besides editable parameters that make regression flags misleading."""
    if len({run.bench_id for run in runs}) != 1:
        return []
    issues: dict[str, None] = {}
    keys = []
    methods: dict[tuple[str, str | None], str] = {}
    for run in runs:
        if run.status != "succeeded":
            issues["Some runs did not finish successfully."] = None
        elif issue := run.metadata.get("baseline_issue"):
            issues[str(issue)] = None
        elif run.bench_id == "llm-inference" and run.params_key:
            keys.append(json.loads(run.params_key))
        for result in run.results:
            if result.extras.get("unsupported") is True:
                continue
            # Inference model and engine differences have more specific messages below.
            method = result_method(result, include_model=run.bench_id != "llm-inference")
            if methods.setdefault((result.metric, result.node_id), method) != method:
                issues["Runs use different measurement methods."] = None
    for field, name in (
        ("model", "models"),
        ("@response_model", "response models"),
        ("@engine", "engines"),
        ("@node", "benchmark nodes"),
        ("@recipe", "recipe revisions or serving nodes"),
    ):
        if keys and any(k.get(field) != keys[0].get(field) for k in keys[1:]):
            issues[f"Runs use different {name}."] = None
    return list(issues)
