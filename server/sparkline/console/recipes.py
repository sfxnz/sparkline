"""The recipe catalog: the public GitHub repositories of the configured recipe owner, read at run time.

Public API: ``Catalog`` (what the serve manager and the routes ask), ``GitHubCatalog``, ``Origins``, ``Head``,
``ServeError``, ``listed`` and ``described``.

These are the console's only requests to hosts that are neither an agent nor a notification channel
(docs/adr/0003-outbound-notifications.md sets the bar). Three fixed origins, and paths built from the owner
in ``console.toml``, repository names GitHub listed, and commit hashes GitHub answered: nothing a browser
sends chooses a host, an owner or a commit. Requests go through ``httpx.AsyncHTTPTransport`` and never an
httpx client, so no redirect is followed, no cookie is kept and no proxy or credential is read from the
environment. Every answer is read up to a size cap.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import NamedTuple, Protocol
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, Field, TypeAdapter, ValidationError

from ..common.recipe import MAX_MANIFEST_BYTES, Manifest, ManifestError, parse_manifest
from ..common.schema import Problem, Recipe, RecipesView
from .egress import USER_AGENT

log = logging.getLogger("sparkline.console.recipes")

CACHE_S = 600.0
MAX_REPOS = 300
PER_PAGE = 100
FETCHES_AT_ONCE = 8
TIMEOUT_S = 15.0
CONNECT_TIMEOUT_S = 5.0
API_MAX_BYTES = 4 * 2**20  # a page of 100 repositories is about 600 KiB
MAX_ETAGS = 64
MAX_MANIFESTS = 512
MAX_GATED = 512
MANIFEST_PATH = "sparkline.toml"
MANIFEST_DOCS = "docs/serve-manifest.md"
REPO_NAME = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"  # as ServeStart.repo, which an agent checks again
_REPO_NAME = re.compile(REPO_NAME)
_BRANCH = re.compile(r"[\w.-]+(/[\w.-]+)*", re.ASCII)


class ServeError(Exception):
    """A recipe or serve request the console refuses, with the HTTP status and a human Problem."""

    def __init__(self, status: int, problem: Problem):
        super().__init__(problem.message)
        self.status = status
        self.problem = problem


@dataclass(frozen=True)
class Origins:
    """Where the three services answer. Only tests pass anything else."""

    api: str = "https://api.github.com"
    raw: str = "https://raw.githubusercontent.com"
    hf: str = "https://huggingface.co"


@dataclass(frozen=True)
class Head:
    """A recipe at the head commit of its default branch."""

    recipe: Recipe
    sha: str
    message: str  # the commit's subject line
    ts: float
    manifest: Manifest
    digest: str  # SHA-256 of the sparkline.toml that manifest was read from


class Catalog(Protocol):
    owner: str

    async def view(self, refresh: bool = False) -> RecipesView: ...
    async def head(self, recipe: Recipe) -> Head:
        """Raises ServeError: 409 when the head commit has no valid manifest."""
        ...

    async def gated(self, models: list[str]) -> dict[str, bool | None]:
        """Whether Hugging Face gates each model. None: it could not be asked."""
        ...

    async def close(self) -> None: ...


def listed(
    owner: str, repo: str, description: str, url: str, pushed_ts: float | None, default_branch: str
) -> Recipe:
    """A repository that looks like a recipe, before its manifest is read."""
    return Recipe(
        owner=owner,
        repo=repo,
        description=description,
        url=url,
        pushed_ts=pushed_ts,
        default_branch=default_branch,
        nodes=2 if "-2x-" in repo.lower() else None,
        servable=Problem(
            message=f"{repo} cannot be served yet",
            cause=f"Sparkline starts a recipe from the `{MANIFEST_PATH}` at the root of its repository, and "
            f"{owner}/{repo} has none yet",
            fix=f"Add one to the repository. `{MANIFEST_DOCS}` in the Sparkline repository documents the "
            "format",
        ),
    )


def described(recipe: Recipe, raw: bytes | None) -> tuple[Recipe, Manifest | None]:
    """A ``listed`` recipe with what its ``sparkline.toml`` says (None: it has none), and the manifest when
    it is valid."""
    if raw is None:
        return recipe, None
    try:
        m = parse_manifest(raw)
    except ManifestError as e:
        return recipe.model_copy(update={"servable": e.problem}), None
    summary = {
        "servable": None,
        "nodes": m.nodes,
        "name": m.name or recipe.repo,
        "port": m.port,
        "min_available_gib": m.min_available_gib,
        "models": [x.repo for x in m.models],
        "image": m.image.ref or m.image.build[-1].tag,
        "capacity": m.capacity,
    }
    return recipe.model_copy(update=summary), m


class _Repo(BaseModel):
    name: str
    description: str | None = None
    fork: bool = False
    archived: bool = False
    default_branch: str = "main"
    pushed_at: datetime | None = None


class _Committer(BaseModel):
    date: datetime


class _CommitText(BaseModel):
    message: str
    committer: _Committer


class _Commit(BaseModel):
    sha: str = Field(pattern=r"^[0-9a-f]{40}$")
    commit: _CommitText


class _HfModel(BaseModel):
    gated: bool | str = False  # false, "auto" or "manual"


_REPOS = TypeAdapter(list[_Repo])


class _Reply(NamedTuple):
    status: int
    headers: httpx.Headers
    body: bytes  # cut one byte past the cap it was read with


def _clock(ts: float) -> str:
    return datetime.fromtimestamp(ts, UTC).strftime("%H:%M UTC")


def _lru_put[K, V](cache: OrderedDict[K, V], key: K, value: V, maxsize: int) -> None:
    cache[key] = value
    cache.move_to_end(key)
    while len(cache) > maxsize:
        cache.popitem(last=False)


class GitHubCatalog:
    def __init__(
        self,
        owner: str,
        origins: Origins | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.owner = owner
        self.origins = origins or Origins()
        self._transport = transport  # made by the first request: a console that never lists recipes has none
        self._view = RecipesView(owner=owner)
        self._tried_mono: float | None = None  # last fetch (monotonic): a failure is not retried at once
        self._inflight: asyncio.Task[RecipesView] | None = None
        self._etags: OrderedDict[str, tuple[str, bytes]] = OrderedDict()  # GitHub API url -> (ETag, body)
        self._manifests: OrderedDict[str, tuple[str, bytes | None]] = OrderedDict()  # repo -> (sha, raw)
        self._gated: OrderedDict[str, tuple[float, bool]] = OrderedDict()  # model -> (mono_ts, gated)

    async def close(self) -> None:
        if self._inflight is not None and not self._inflight.done():
            self._inflight.cancel()
        if self._transport is not None:
            await self._transport.aclose()

    # -- the three origins ------------------------------------------------------------------------
    async def _get(self, url: str, cap: int, headers: dict[str, str] | None = None) -> _Reply:
        timeout = {"connect": CONNECT_TIMEOUT_S, "read": TIMEOUT_S, "write": TIMEOUT_S, "pool": TIMEOUT_S}
        request = httpx.Request(
            "GET",
            url,
            headers={"User-Agent": USER_AGENT, **(headers or {})},
            extensions={"timeout": timeout},
        )
        if self._transport is None:
            self._transport = httpx.AsyncHTTPTransport(retries=0)
        chunks: list[bytes] = []
        total = 0
        try:
            async with asyncio.timeout(TIMEOUT_S):
                response = await self._transport.handle_async_request(request)
                try:
                    async for chunk in response.aiter_bytes():
                        chunks.append(chunk)
                        total += len(chunk)
                        if total > cap:
                            break
                finally:
                    await response.aclose()
        except (httpx.HTTPError, TimeoutError, OSError) as e:
            host = urlsplit(url).hostname
            raise ServeError(
                503,
                Problem(
                    message=f"Could not reach {host}",
                    cause=f"{type(e).__name__}: {e}" if str(e) else f"No answer within {TIMEOUT_S:.0f} s",
                    fix=f"Check that the console host can reach {host}, then refresh the Recipes page. "
                    "On a console with no internet access, set `recipes = false` in "
                    "/etc/sparkline/console.toml",
                ),
            ) from None
        body = b"".join(chunks)
        return _Reply(response.status_code, response.headers, body[: cap + 1])

    @staticmethod
    def _unusable(url: str, cause: str) -> ServeError:
        return ServeError(
            502,
            Problem(
                message=f"{urlsplit(url).hostname} sent an answer Sparkline cannot use",
                cause=f"{cause}, for {urlsplit(url).path}",
                fix="Refresh the Recipes page in a few minutes",
            ),
        )

    async def _api[T](self, path: str, missing: Problem, parse: Callable[[bytes], T]) -> T:
        """A GitHub API answer, parsed. ``missing`` is the Problem for a 404."""
        url = self.origins.api + path
        try:
            return parse(await self._api_body(url, missing))
        except ValidationError as e:
            raise self._unusable(url, str(e)[:200]) from None

    async def _api_body(self, url: str, missing: Problem) -> bytes:
        # A 304 for the ETag of the last answer does not count against the rate limit, so an unchanged list
        # or head commit costs nothing.
        known = self._etags.get(url)
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
        if known:
            headers["If-None-Match"] = known[0]
        r = await self._get(url, API_MAX_BYTES, headers)
        if r.status == 304 and known:
            return known[1]
        limited = r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers
        if r.status in (403, 429) and limited:
            now = time.time()
            try:
                reset = float(r.headers.get("x-ratelimit-reset") or now + float(r.headers["retry-after"]))
            except (KeyError, ValueError):
                reset = now + 3600
            raise ServeError(
                503,
                Problem(
                    message="GitHub's rate limit is used up",
                    cause="GitHub answers 60 requests an hour from one address without a sign-in, and this "
                    f"console's address has none left (HTTP {r.status})",
                    fix=f"Refresh the Recipes page after {_clock(reset)}, in about "
                    f"{max(1, round((reset - now) / 60))} min",
                ),
            )
        if r.status == 404:
            raise ServeError(404, missing)
        if r.status != 200:
            raise self._unusable(url, f"HTTP {r.status}")
        if len(r.body) > API_MAX_BYTES:
            raise self._unusable(url, f"More than {API_MAX_BYTES >> 20} MiB")
        if etag := r.headers.get("etag"):
            _lru_put(self._etags, url, (etag, r.body), MAX_ETAGS)
        return r.body

    async def _manifest(self, repo: str, ref: str) -> bytes | None:
        """``sparkline.toml`` of the repository at a branch or commit. None: it has none."""
        url = f"{self.origins.raw}/{self.owner}/{repo}/{ref}/{MANIFEST_PATH}"
        r = await self._get(url, MAX_MANIFEST_BYTES)  # one byte more reaches parse_manifest, which refuses it
        if r.status == 404:
            return None
        if r.status != 200:
            raise self._unusable(url, f"HTTP {r.status}")
        return r.body

    # -- the list ---------------------------------------------------------------------------------
    async def view(self, refresh: bool = False) -> RecipesView:
        fresh = self._tried_mono is not None and time.monotonic() - self._tried_mono <= CACHE_S
        if not refresh and fresh:
            return self._view
        if self._inflight is None or self._inflight.done():
            self._inflight = asyncio.create_task(self._refresh())
        return await asyncio.shield(self._inflight)

    async def _refresh(self) -> RecipesView:
        self._tried_mono = time.monotonic()
        try:
            recipes = await self._fetch()
        except ServeError as e:  # keep the last good list
            self._view = self._view.model_copy(update={"problem": e.problem})
        else:
            self._view = RecipesView(owner=self.owner, fetched_ts=time.time(), recipes=recipes)
        return self._view

    async def _fetch(self) -> list[Recipe]:
        no_owner = Problem(
            message=f"GitHub has no account {self.owner}",
            cause="`recipe_owner` in the console configuration names it",
            fix="Correct `recipe_owner` in /etc/sparkline/console.toml and restart the console",
        )
        repos: list[_Repo] = []
        for page in range(1, MAX_REPOS // PER_PAGE + 1):
            path = f"/users/{self.owner}/repos?type=owner&sort=pushed&per_page={PER_PAGE}&page={page}"
            got = await self._api(path, no_owner, _REPOS.validate_json)
            repos += got
            if len(got) < PER_PAGE:
                break
        # Both names become URL paths, so a repository with one outside the patterns is left out.
        mine = [
            r
            for r in repos
            if not r.fork
            and not r.archived
            and _REPO_NAME.fullmatch(r.name)
            and _BRANCH.fullmatch(r.default_branch)
            and ".." not in r.default_branch
        ]
        gate = asyncio.Semaphore(FETCHES_AT_ONCE)

        async def manifest(r: _Repo) -> bytes | None:
            async with gate:
                return await self._manifest(r.name, r.default_branch)

        results = await asyncio.gather(*(manifest(r) for r in mine), return_exceptions=True)
        out: list[Recipe] = []
        for r, res in zip(mine, results, strict=True):
            base = listed(
                self.owner,
                r.name,
                (r.description or "")[:300],
                f"https://github.com/{self.owner}/{r.name}",
                r.pushed_at.timestamp() if r.pushed_at else None,
                r.default_branch,
            )
            if isinstance(res, BaseException):
                if isinstance(res, ServeError):
                    log.warning("recipes: failed to fetch manifest for %s: %s", r.name, res.problem.cause)
                    if r.name.lower().endswith("-dgx-spark"):
                        out.append(base.model_copy(update={"servable": res.problem}))
                    continue
                raise res
            if res is not None or r.name.lower().endswith("-dgx-spark"):
                out.append(described(base, res)[0])
        return out

    # -- one recipe, at its head commit -----------------------------------------------------------
    async def head(self, recipe: Recipe) -> Head:
        repo = recipe.repo
        # HEAD, not the branch name in the list: the list is cached, and the default branch can change.
        # per_page bounds the commit's file list, which nothing here reads.
        path = f"/repos/{self.owner}/{repo}/commits/HEAD?per_page=1"
        gone = Problem(
            message=f"GitHub no longer has {self.owner}/{repo} at {recipe.default_branch}",
            cause="The repository or its default branch was renamed or removed after the list was fetched",
            fix="Refresh the Recipes page",
        )
        commit = await self._api(path, gone, _Commit.model_validate_json)
        known = self._manifests.get(repo)
        if known is None or known[0] != commit.sha:
            known = (commit.sha, await self._manifest(repo, commit.sha))
            _lru_put(self._manifests, repo, known, MAX_MANIFESTS)
        else:
            self._manifests.move_to_end(repo)
        fields = (recipe.description, recipe.url, recipe.pushed_ts, recipe.default_branch)
        at_head, manifest = described(listed(self.owner, repo, *fields), known[1])
        if manifest is None:
            assert at_head.servable is not None
            raise ServeError(409, at_head.servable)
        subject = commit.commit.message.split("\n", 1)[0][:200]
        digest = hashlib.sha256(known[1] or b"").hexdigest()
        return Head(at_head, commit.sha, subject, commit.commit.committer.date.timestamp(), manifest, digest)

    async def gated(self, models: list[str]) -> dict[str, bool | None]:
        async def one(model: str) -> bool | None:
            known = self._gated.get(model)
            if known and time.monotonic() - known[0] < CACHE_S:
                self._gated.move_to_end(model)
                return known[1]
            try:  # `model` passed the manifest's HfRepoId rule: org/name in letters, digits and ._-
                r = await self._get(f"{self.origins.hf}/api/models/{model}", API_MAX_BYTES)
                answer = _HfModel.model_validate_json(r.body) if r.status == 200 else None
            except (ServeError, ValidationError):
                answer = None
            if answer is None:
                return None
            _lru_put(self._gated, model, (time.monotonic(), bool(answer.gated)), MAX_GATED)
            return bool(answer.gated)

        return dict(zip(models, await asyncio.gather(*(one(m) for m in models)), strict=True))
