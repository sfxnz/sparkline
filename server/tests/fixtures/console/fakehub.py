"""Fake GitHub (API and raw files) and fake Hugging Face in one FastAPI app, for the recipe catalog.

``Hub`` holds what they serve and a log of every request, so a test can say what the console asked for and
what it did not. ``origins(port)`` is where a console under test finds them.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from sparkline.console.recipes import Origins

OWNER = "octo"
IMAGE = f"registry.example/model-server@sha256:{'5a' * 32}"
REVISION = "d0" * 20


def manifest(nodes: int = 1, model: str = "open-models/tiny", extra: str = "", **top: int | str) -> str:
    keys = {"schema": 1, "nodes": nodes, "port": 8000, "min_available_gib": 1} | top
    lines = "\n".join(f"{k} = {json.dumps(v)}" for k, v in keys.items())
    args = '["{model.0}", "--port", "{port}"]'
    return (
        f'{lines}\n{extra}\n[image]\nref = "{IMAGE}"\n\n[[model]]\nrepo = "{model}"\n'
        f'revision = "{REVISION}"\n\n[container]\nargs = {args}\n'
    )


def sha_of(text: str) -> str:
    return hashlib.sha1(text.encode()).hexdigest()


@dataclass
class Hub:
    repos: list[dict[str, Any]] = field(default_factory=list)
    files: dict[tuple[str, str], str] = field(default_factory=dict)  # (repo, branch or sha) -> sparkline.toml
    heads: dict[str, str] = field(default_factory=dict)  # repo -> sha of its default branch
    gated: dict[str, Any] = field(default_factory=dict)  # model -> the `gated` field; an int is a status
    requests: list[tuple[str, dict[str, str]]] = field(default_factory=list)  # (path?query, headers)
    api_status: int | None = None  # answer every GitHub API call with this status
    api_headers: dict[str, str] = field(default_factory=dict)
    not_modified: int = 0  # 304 answers given

    def add(self, name: str, toml: str | None = None, **repo: Any) -> str | None:
        """A repository on branch main, with ``toml`` as its sparkline.toml. Returns its head sha."""
        self.repos.append(
            {
                "name": name,
                "description": f"{name} for DGX Spark",
                "fork": False,
                "archived": False,
                "default_branch": "main",
                "pushed_at": "2026-11-01T12:00:00Z",
                "html_url": f"https://github.invalid/{OWNER}/{name}",
            }
            | repo
        )
        return self.push(name, toml)

    def push(self, name: str, toml: str | None) -> str:
        """A new head commit on the repository's default branch."""
        sha = sha_of(f"{name}:{toml}:{len(self.requests)}")
        self.heads[name] = sha
        for ref in ("main", sha):
            if toml is None:
                self.files.pop((name, ref), None)
            else:
                self.files[(name, ref)] = toml
        return sha

    def paths(self) -> list[str]:
        return [path for path, _ in self.requests]


def origins(port: int) -> Origins:
    base = f"http://127.0.0.1:{port}"
    return Origins(api=f"{base}/api", raw=f"{base}/raw", hf=f"{base}/hf")


def make_fake_hub(hub: Hub) -> FastAPI:
    app = FastAPI()

    @app.middleware("http")
    async def log(request: Request, call_next):
        query = f"?{request.url.query}" if request.url.query else ""
        hub.requests.append((request.url.path + query, dict(request.headers)))
        return await call_next(request)

    def api(request: Request, body: Any) -> Response:
        if hub.api_status is not None:
            return JSONResponse({"message": "no"}, status_code=hub.api_status, headers=hub.api_headers)
        text = json.dumps(body)
        etag = f'W/"{sha_of(text)}"'
        if request.headers.get("if-none-match") == etag:
            hub.not_modified += 1
            return Response(status_code=304, headers={"ETag": etag})
        return Response(text, media_type="application/json", headers={"ETag": etag})

    @app.get("/api/users/{owner}/repos")
    async def repos(owner: str, request: Request, per_page: int = 30, page: int = 1):
        if owner != OWNER:
            return JSONResponse({"message": "Not Found"}, status_code=404)
        return api(request, hub.repos[(page - 1) * per_page : page * per_page])

    @app.get("/api/repos/{owner}/{repo}/commits/{branch:path}")
    async def commit(owner: str, repo: str, branch: str, request: Request):
        if owner != OWNER or repo not in hub.heads:
            return JSONResponse({"message": "Not Found"}, status_code=404)
        date = {"name": "Octo", "email": "octo@example.invalid", "date": "2026-11-02T08:30:00Z"}
        message = f"Tune {repo}\n\nA longer body the dialog does not show."
        body = {"sha": hub.heads[repo], "commit": {"message": message, "committer": date}, "files": []}
        return api(request, body)

    @app.get("/raw/{owner}/{repo}/{rest:path}")
    async def raw(owner: str, repo: str, rest: str):
        ref = rest.removesuffix("/sparkline.toml")
        if owner != OWNER or ref == rest or (repo, ref) not in hub.files:
            return Response("404: Not Found", status_code=404)
        return Response(hub.files[(repo, ref)], media_type="text/plain")

    @app.get("/hf/api/models/{org}/{name}")
    async def model(org: str, name: str):
        gated = hub.gated.get(f"{org}/{name}", False)
        if isinstance(gated, int) and not isinstance(gated, bool):
            return JSONResponse({"error": "no"}, status_code=gated)
        return {"id": f"{org}/{name}", "private": False, "gated": gated}

    @app.get("/api/elsewhere")
    async def elsewhere():  # where a redirect points; a console that follows one shows up in the log
        return []

    return app


def rate_limited(hub: Hub, reset_in_s: float = 1500) -> None:
    hub.api_status = 403
    hub.api_headers = {"x-ratelimit-remaining": "0", "x-ratelimit-reset": str(int(time.time() + reset_in_s))}
