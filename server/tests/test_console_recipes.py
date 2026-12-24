"""The recipe catalog through the console's routes, against a fake GitHub and a fake Hugging Face on a real
socket. No test here reaches the real ones."""

from __future__ import annotations

import sys
from importlib.metadata import version
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "console"))
from fakeagent import ServerThread  # noqa: E402
from fakehub import OWNER, Hub, make_fake_hub, manifest, origins, rate_limited  # noqa: E402
from netports import free_ports  # noqa: E402

from sparkline.common.schema import RecipesView  # noqa: E402
from sparkline.console.app import create_app  # noqa: E402
from sparkline.console.config import ConsoleConfig  # noqa: E402

TOKEN = "browser-token-0123456789"
BEARER = {"Authorization": f"Bearer {TOKEN}"}
(HUB,) = free_ports(1)
ROUTES = [
    ("GET", "/api/v1/recipes", None),
    ("GET", "/api/v1/recipes/Alpha-1B-DGX-Spark/preflight", None),
    ("GET", "/api/v1/serves", None),
    (
        "POST",
        "/api/v1/serves",
        {"repo": "Alpha-1B-DGX-Spark", "sha": "a" * 40, "assignments": {"n1": 0}, "confirm": True},
    ),
    ("POST", "/api/v1/serves/0abc/stop", None),
]


@pytest.fixture(scope="module")
def hub_server():
    hub = Hub()
    server = ServerThread(make_fake_hub(hub), HUB).start()
    yield hub
    server.stop()


@pytest.fixture
def hub(hub_server):
    fresh = Hub()
    hub_server.__dict__.update(fresh.__dict__)
    return hub_server


@pytest.fixture
def console(tmp_path, hub):
    cfg = ConsoleConfig(token=TOKEN, agent_token="a", recipe_owner=OWNER, web_dist=tmp_path / "nodist")
    with TestClient(create_app(cfg, tmp_path / "data", origins=origins(HUB)), headers=BEARER) as c:
        yield c


def recipes(console, refresh: bool = False) -> RecipesView:
    r = console.get("/api/v1/recipes", params={"refresh": 1} if refresh else {})
    assert r.status_code == 200
    return RecipesView.model_validate(r.json())


def test_a_repository_is_a_recipe_when_it_has_a_manifest_or_is_named_like_one(console, hub):
    hub.add("Alpha-1B-DGX-Spark", manifest(name="Alpha 1B", port=8123, min_available_gib=12))
    hub.add("Beta-70B-2x-dgx-spark")
    hub.add("Gamma-dgx-spark", manifest(nodes=3))
    hub.add("tooling", manifest(nodes=2, extra="head_delay_s = 5"))
    hub.add("notes")
    hub.add("Forked-dgx-spark", manifest(), fork=True)
    hub.add("Old-dgx-spark", manifest(), archived=True)

    view = recipes(console)
    assert view.owner == OWNER and view.problem is None and view.fetched_ts
    by = {r.repo: r for r in view.recipes}
    assert list(by) == ["Alpha-1B-DGX-Spark", "Beta-70B-2x-dgx-spark", "Gamma-dgx-spark", "tooling"]

    alpha = by["Alpha-1B-DGX-Spark"]
    assert alpha.servable is None and alpha.nodes == 1
    assert (alpha.name, alpha.port, alpha.min_available_gib) == ("Alpha 1B", 8123, 12)
    assert alpha.models == ["open-models/tiny"] and alpha.image.startswith("registry.example/model-server@")
    assert alpha.url == f"https://github.com/{OWNER}/Alpha-1B-DGX-Spark"  # built here, not GitHub's html_url
    assert alpha.default_branch == "main" and alpha.pushed_ts and alpha.description

    beta = by["Beta-70B-2x-dgx-spark"]
    assert beta.nodes == 2 and beta.name is None and beta.port is None
    assert "sparkline.toml" in beta.servable.cause and "docs/serve-manifest.md" in beta.servable.fix

    assert by["Gamma-dgx-spark"].servable.message == "sparkline.toml: `nodes` is not valid"
    assert by["tooling"].servable is None and by["tooling"].nodes == 2

    asked = hub.paths()
    assert not any("Forked" in p or "Old-dgx" in p for p in asked), "forks and archived repos are skipped"
    for _, headers in hub.requests:
        assert headers["user-agent"] == f"sparkline/{version('sparkline')}"
        assert not {"authorization", "cookie"} & set(headers)


def test_a_manifest_larger_than_the_cap_is_refused_as_too_large(console, hub):
    hub.add("Huge-dgx-spark", manifest() + "#" * 70_000)
    [huge] = recipes(console).recipes
    assert huge.servable.message == "sparkline.toml is too large"


def test_capacity_follows_the_pinned_head_even_when_the_list_is_cached(console, hub):
    repo = "Profiled-2x-dgx-spark"
    plain = manifest(nodes=2, min_available_gib=100)
    body = (
        plain
        + """
[capacity]
ranks = 2
bytes_per_rank = 103079215104
context_tokens = 262144
max_sequences = 8
pool_tokens = 1179648
partitions = 2
block_tokens = 512
"""
    )
    hub.add(repo, body)
    [listed] = recipes(console).recipes
    assert listed.capacity.max_sequences == 8
    assert (listed.capacity.partitions, listed.capacity.block_tokens) == (2, 512)
    path = f"/api/v1/recipes/{repo}/preflight"
    sha = hub.push(repo, body.replace("max_sequences = 8", "max_sequences = 4"))
    preflight = console.get(path).json()
    assert preflight["sha"] == sha
    assert preflight["recipe"]["capacity"] == listed.capacity.model_dump() | {"max_sequences": 4}
    hub.push(repo, plain)
    assert console.get(path).json()["recipe"]["capacity"] is None
    hub.push(repo, body.replace("ranks = 2", "ranks = 1"))
    response = console.get(path)
    assert response.status_code == 409 and "capacity" in response.json()["problem"]["message"]
    [invalid] = recipes(console, refresh=True).recipes
    assert invalid.servable is not None and invalid.capacity is None


def test_the_list_stops_at_300_repositories(console, hub):
    for i in range(350):
        hub.add(f"r{i:03d}-dgx-spark")
    assert len(recipes(console).recipes) == 300
    pages = [p for p in hub.paths() if p.startswith(f"/api/users/{OWNER}/repos")]
    assert [p.rsplit("page=", 1)[1] for p in pages] == ["1", "2", "3"]


def test_the_list_is_cached_and_a_refresh_costs_no_rate_limit_when_nothing_changed(console, hub):
    hub.add("Alpha-1B-DGX-Spark", manifest())
    first = recipes(console)
    asked = len(hub.requests)
    assert recipes(console) == first and len(hub.requests) == asked, "served from the cache"

    again = recipes(console, refresh=True)
    assert len(hub.requests) > asked and hub.not_modified == 1, "GitHub answered 304 to the ETag"
    assert again.recipes == first.recipes and again.fetched_ts > first.fetched_ts

    hub.add("New-dgx-spark")
    assert [r.repo for r in recipes(console, refresh=True).recipes] == ["Alpha-1B-DGX-Spark", "New-dgx-spark"]


def test_a_rate_limit_keeps_the_last_list_and_says_when_it_resets(console, hub):
    hub.add("Alpha-1B-DGX-Spark", manifest())
    good = recipes(console)
    rate_limited(hub, reset_in_s=1500)
    view = recipes(console, refresh=True)
    assert view.recipes == good.recipes and view.fetched_ts == good.fetched_ts
    assert view.problem.message == "GitHub's rate limit is used up"
    assert "UTC, in about 25 min" in view.problem.fix
    assert recipes(console).problem == view.problem, "not asked again until the next refresh"

    hub.api_status = None
    assert recipes(console, refresh=True).problem is None


def test_a_failed_first_fetch_shows_the_problem_and_an_empty_list(console, hub):
    hub.api_status = 500
    view = recipes(console)
    assert view.recipes == [] and view.fetched_ts is None
    assert view.problem.message == "127.0.0.1 sent an answer Sparkline cannot use"
    assert "HTTP 500" in view.problem.cause

    hub.api_status = None
    hub.add("Alpha-1B-DGX-Spark", manifest())
    assert [r.repo for r in recipes(console, refresh=True).recipes] == ["Alpha-1B-DGX-Spark"]


def test_an_unknown_owner_names_the_config_key(console, hub):
    hub.api_status = 404
    assert "recipe_owner" in recipes(console).problem.fix


def test_a_redirect_is_not_followed(console, hub):
    hub.api_status = 302
    hub.api_headers = {"Location": f"http://127.0.0.1:{HUB}/api/elsewhere"}
    view = recipes(console)
    assert view.problem is not None and "HTTP 302" in view.problem.cause
    assert "/api/elsewhere" not in hub.paths()


def test_a_repository_outside_the_catalog_is_refused_and_nothing_is_asked_about_it(console, hub):
    hub.add("Alpha-1B-DGX-Spark", manifest())
    hub.push("Hidden-dgx-spark", manifest())  # GitHub has it, but it is not in the owner's list
    recipes(console)
    r = console.get("/api/v1/recipes/Hidden-dgx-spark/preflight")
    assert r.status_code == 404 and r.json()["problem"]["message"] == "No recipe Hidden-dgx-spark"
    body = {
        "repo": "Hidden-dgx-spark",
        "sha": hub.heads["Hidden-dgx-spark"],
        "assignments": {"n1": 0},
        "confirm": True,
    }
    assert console.post("/api/v1/serves", json=body).status_code == 404
    assert not any("Hidden" in p for p in hub.paths())


@pytest.mark.parametrize(
    "repo", ["..", "%2e%2e%2f%2e%2e", "a%2Fb", "evil.example%3A443", "-leading-dash", "x" * 101]
)
def test_a_repository_name_that_could_change_the_request_is_refused(console, hub, repo):
    hub.add("Alpha-1B-DGX-Spark", manifest())
    recipes(console)
    asked = len(hub.requests)
    assert console.get(f"/api/v1/recipes/{repo}/preflight").status_code in (404, 422)
    body = {
        "repo": repo.replace("%2F", "/").replace("%3A", ":"),
        "sha": "a" * 40,
        "assignments": {"n1": 0},
        "confirm": True,
    }
    assert console.post("/api/v1/serves", json=body).status_code in (404, 422)
    assert len(hub.requests) == asked


def test_the_start_body_is_validated_before_anything_is_asked(console, hub):
    sha = hub.add("Alpha-1B-DGX-Spark", manifest())
    recipes(console)
    asked = len(hub.requests)
    for body in (
        {"repo": "Alpha-1B-DGX-Spark", "sha": sha},  # no confirm
        {"repo": "Alpha-1B-DGX-Spark", "sha": sha, "confirm": False},
        {"repo": "Alpha-1B-DGX-Spark", "sha": "main", "assignments": {"n1": 0}, "confirm": True},
        {"repo": "Alpha-1B-DGX-Spark", "sha": sha[:12], "assignments": {"n1": 0}, "confirm": True},
    ):
        r = console.post("/api/v1/serves", json=body)
        assert r.status_code == 422 and r.json()["problem"]["message"] == "Invalid request"
    assert console.post("/api/v1/serves/NOT_AN_ID/stop").status_code == 422
    assert len(hub.requests) == asked


def test_recipes_turned_off_refuses_every_route_and_asks_nothing(tmp_path, hub):
    hub.add("Alpha-1B-DGX-Spark", manifest())
    cfg = ConsoleConfig(token=TOKEN, agent_token="a", recipes=False, web_dist=tmp_path / "nodist")
    with TestClient(create_app(cfg, tmp_path / "data", origins=origins(HUB)), headers=BEARER) as c:
        for method, path, body in ROUTES:
            r = c.request(method, path, json=body)
            assert r.status_code == 403, path
            assert r.json()["problem"]["message"] == "Recipes are turned off on this console"
            assert "recipes = true" in r.json()["problem"]["fix"]
        assert c.post("/api/v1/serves", json={}).status_code == 403, "before the body is looked at"
    assert hub.requests == []


def test_every_route_needs_a_sign_in_and_refuses_a_cross_site_request(console, hub):
    for method, path, body in ROUTES:
        r = console.request(method, path, json=body, headers={"Authorization": ""})
        assert r.status_code == 401, path
        if method == "POST":
            r = console.request(method, path, json=body, headers={"Origin": "http://evil.example"})
            assert r.status_code == 403 and r.json()["problem"]["message"] == "Cross-site request blocked"
    assert hub.requests == []


def test_recipe_owner_must_be_a_github_account_name():
    for bad in ("", "a/b", "../x", "evil.example", "-x", "x" * 40):
        with pytest.raises(ValueError):
            ConsoleConfig(recipe_owner=bad)
    assert ConsoleConfig().recipe_owner == "sfxnz" and ConsoleConfig().recipes is True
