"""Browser-facing recommendations API (/api/v1/recommendations): the catalog from this release, and what
every node says about each entry. A ``RecBackend`` talks to one node: ``AgentRecs`` over HTTP to
sparkline-agent, or ``DemoRecs``, the demo's simulated nodes.
"""

from __future__ import annotations

import asyncio
import time
from typing import Literal, Protocol, cast

import httpx
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ValidationError

from ..agent.bench.specs import is_gb10
from ..agent.recommend import NOT_GB10, cannot_apply, cannot_undo, no_helper
from ..common.recommendations import BY_ID, CATALOG
from ..common.schema import NodeRecommendations, NodeRecState, Problem, RecommendationsView, TuneResult
from .cluster import Cluster
from .demo import DemoSource
from .http_client import AgentHttpClient, AgentHttpError, agent_problem, node_unreachable_problem

Verb = Literal["apply", "undo"]
REC_CACHE_TTL_S = 5.0


def _consume_future_exc(fut: asyncio.Future[NodeRecommendations]) -> None:
    if not fut.cancelled():
        fut.exception()


class RecError(Exception):
    """A request the console refuses or a node could not serve, with the HTTP status and a human Problem."""

    def __init__(self, status: int, problem: Problem):
        super().__init__(problem.message)
        self.status = status
        self.problem = problem


class RecBackend(Protocol):
    async def node(self, node: str) -> NodeRecommendations: ...
    async def change(self, node: str, rec_id: str, verb: Verb) -> None: ...


class RecAction(BaseModel):
    node: str
    # Must be JSON true, which the UI only sends from the confirmation dialog. Typed as object so that
    # "yes" or 1 is not coerced to true: anything but true is answered with "Confirmation required".
    confirm: object = False


class AgentRecs:
    """sparkline-agent's /api/v1/recommendations endpoints via the shared ``AgentHttpClient``."""

    def __init__(self, cluster: Cluster, http: AgentHttpClient):
        self.cluster = cluster
        self.http = http

    async def _req(self, node: str, method: str, path: str = "") -> httpx.Response:
        src = self.cluster.sources[node]
        try:
            r = await self.http.request(src, method, f"/api/v1/recommendations{path}")
        except AgentHttpError as e:
            raise RecError(e.status, e.problem) from None
        if r.status_code == 404:  # the console checks the id first, so this is a missing route
            raise RecError(
                502,
                Problem(
                    message=f"The agent on {node} is too old for recommendations",
                    cause="It has no /api/v1/recommendations: they arrived in Sparkline 0.3.0",
                    fix="Update the nodes: sudo sparkline update on the console host",
                ),
            )
        return r

    def _bad(self, node: str, what: str, r: httpx.Response) -> RecError:
        err = self.http.bad_response(node, what, r)
        return RecError(err.status, err.problem)

    async def node(self, node: str) -> NodeRecommendations:
        r = await self._req(node, "GET")
        if r.status_code != 200:
            raise self._bad(node, "report its settings", r)
        try:
            return NodeRecommendations.model_validate_json(r.content)
        except ValidationError as e:
            raise RecError(
                502,
                Problem(
                    message=f"Agent on {node} sent an invalid recommendations reply",
                    cause=str(e)[:200],
                    fix="Upgrade sparkline-agent and sparkline to the same release",
                ),
            ) from None

    async def change(self, node: str, rec_id: str, verb: Verb) -> None:
        r = await self._req(node, "POST", f"/{rec_id}/{verb}")
        if r.status_code == 202:
            return
        problem = agent_problem(r)
        if problem is None:
            raise self._bad(node, f"{verb} the setting", r)
        # 409: not one-click, a benchmark is running, nothing to apply, or not Sparkline's to undo.
        # 501: the node has no root helper.
        raise RecError(r.status_code if r.status_code in (409, 501) else 502, problem)


# What a real probe reads, for each setting applied and not applied.
DEMO_DETAIL: dict[str, dict[bool, str]] = {
    "gpu-clock-cap": {
        True: "Capped at 2200 MHz by {by}",
        False: "No cap found: Sparkline has not applied one, and no active systemd unit runs nvidia-smi -lgc",
    },
    "cpu-pcore-cap": {
        True: "The performance cores (10 frequency policies) are capped at 3000 MHz",
        False: "The performance cores may run up to 3900 MHz",
    },
    "headless-boot": {
        True: "Boots without the desktop (multi-user.target). {desktop}",
        False: "Boots to the desktop (graphical.target). {desktop}",
    },
    "display-reserved-memory": {
        True: "Set to Auto: 512 MiB reserved",
        False: "Set to 2 GB: 2048 MiB reserved",
    },
}
# node -> the settings applied there when the demo starts, and whether Sparkline's helper applied them.
# spark1 has its GPU cap from its owner's own unit, as many machines do. A node not listed has none.
DEMO_APPLIED: dict[str, dict[str, bool]] = {
    "spark1": {"gpu-clock-cap": False},
    "spark2": {"cpu-pcore-cap": True, "headless-boot": True, "display-reserved-memory": False},
    "spark3": {"display-reserved-memory": False},
}
DEMO_NO_HELPER = "spark3"  # installed without --enable-tune: it shows the commands instead of a button
DEMO_UNIT = "nvidia-lock-clocks.service"
# Whether the desktop runs was decided when the node booted, so a click on headless-boot leaves it as it is.
# Keyed by whether the node booted without the desktop.
DEMO_DESKTOP = {True: "The desktop is not running now", False: "The desktop is running now"}
DEMO_MESSAGE = "Simulated: nothing was changed"


class DemoRecs:
    """Simulated nodes. Apply and undo flip the state in memory; nothing is changed anywhere."""

    def __init__(self, cluster: Cluster) -> None:
        self.cluster = cluster
        self.states: dict[str, dict[str, NodeRecState]] = {}

    def _state(
        self, node: str, rec_id: str, applied: bool, managed: bool, last: TuneResult | None
    ) -> NodeRecState:
        detail = DEMO_DETAIL[rec_id][applied].format(
            by="Sparkline" if managed else DEMO_UNIT,
            desktop=DEMO_DESKTOP["headless-boot" in DEMO_APPLIED.get(node, {})],
        )
        state: Literal["applied", "not-applied"] = "applied" if applied else "not-applied"
        return NodeRecState(id=rec_id, state=state, detail=detail, managed=managed, last=last)

    def _seed(self, node: str) -> dict[str, NodeRecState]:
        if not is_gb10(cast(DemoSource, self.cluster.sources[node]).model.info):
            return {
                r.id: NodeRecState(id=r.id, state="not-applicable", detail=NOT_GB10, managed=False)
                for r in CATALOG
            }
        applied = DEMO_APPLIED.get(node, {})
        earlier = TuneResult(action="apply", ts=time.time() - 86400, ok=True, message=DEMO_MESSAGE)
        items = {}
        for r in CATALOG:
            managed = applied.get(r.id, False)
            items[r.id] = self._state(node, r.id, r.id in applied, managed, earlier if managed else None)
        return items

    def _items(self, node: str) -> dict[str, NodeRecState]:
        if node not in self.states:
            self.states[node] = self._seed(node)
        return self.states[node]

    async def node(self, node: str) -> NodeRecommendations:
        return NodeRecommendations(
            one_click=no_helper(node) if node == DEMO_NO_HELPER else None,
            items=list(self._items(node).values()),
        )

    async def change(self, node: str, rec_id: str, verb: Verb) -> None:
        if node == DEMO_NO_HELPER:
            raise RecError(501, no_helper(node))
        items = self._items(node)
        was, rec = items[rec_id], BY_ID[rec_id]
        if verb == "apply":  # the two rules a node's agent holds a caller to
            refusal = cannot_apply(rec, node, was.state, was.detail)
        else:
            refusal = None if was.managed else cannot_undo(rec, node)
        if refusal is not None:
            raise RecError(409, refusal)
        done = TuneResult(action=verb, ts=time.time(), ok=True, message=DEMO_MESSAGE)
        items[rec_id] = self._state(node, rec_id, verb == "apply", verb == "apply", done)


class RecCache:
    """Short-TTL + singleflight cache per node for ``backend.node(node)`` GET calls."""

    def __init__(self, backend: RecBackend, ttl_s: float = REC_CACHE_TTL_S) -> None:
        self._backend = backend
        self._ttl_s = ttl_s
        self._entries: dict[str, tuple[float, NodeRecommendations]] = {}
        self._inflight: dict[str, asyncio.Future[NodeRecommendations]] = {}
        self._gen: dict[str, int] = {}

    def invalidate(self, node: str) -> None:
        self._gen[node] = self._gen.get(node, 0) + 1
        self._entries.pop(node, None)

    def clear_cache(self) -> None:
        for node in list(self._gen) + list(self._entries) + list(self._inflight):
            self._gen[node] = self._gen.get(node, 0) + 1
        self._entries.clear()

    async def get(self, node: str) -> NodeRecommendations:
        now = time.monotonic()
        cached = self._entries.get(node)
        if cached is not None:
            exp, value = cached
            if exp > now:
                return value
            self._entries.pop(node, None)
        inflight = self._inflight.get(node)
        if inflight is not None:
            return await asyncio.shield(inflight)
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[NodeRecommendations] = loop.create_future()
        fut.add_done_callback(_consume_future_exc)
        self._inflight[node] = fut
        gen = self._gen.get(node, 0)
        try:
            value = await self._backend.node(node)
        except BaseException as exc:
            if not fut.done():
                fut.set_exception(exc)
            raise
        else:
            if self._gen.get(node, 0) == gen:
                self._entries[node] = (time.monotonic() + self._ttl_s, value)
            if not fut.done():
                fut.set_result(value)
            return value
        finally:
            self._inflight.pop(node, None)


def recommend_router(
    cluster: Cluster,
    backend: RecBackend,
    dependencies: list,
    *,
    cache: RecCache | None = None,
) -> APIRouter:
    r = APIRouter(prefix="/api/v1/recommendations", dependencies=dependencies)
    rec_cache = cache if cache is not None else RecCache(backend)

    def unreachable(node: str) -> Problem | None:
        """Set while the console has no connection to the node: asking it would only wait for a timeout."""
        return node_unreachable_problem(cluster.sources[node])

    async def one(node: str) -> NodeRecommendations | Problem:
        if (problem := unreachable(node)) is not None:
            rec_cache.invalidate(node)
            return problem
        try:
            return await rec_cache.get(node)
        except RecError as e:
            return e.problem

    @r.get("")
    async def view() -> RecommendationsView:
        """Every node is asked at once, so the answer takes as long as the slowest node."""
        nodes = list(cluster.sources)
        answers = dict(zip(nodes, await asyncio.gather(*map(one, nodes)), strict=True))
        return RecommendationsView(
            catalog=CATALOG,
            nodes={n: a if isinstance(a, NodeRecommendations) else None for n, a in answers.items()},
            problems={n: a for n, a in answers.items() if isinstance(a, Problem)},
        )

    async def change(rec_id: str, verb: Verb, body: RecAction) -> None:
        rec = BY_ID.get(rec_id)
        if rec is None:
            raise RecError(404, Problem(message=f"No recommendation {rec_id!r}", cause="", fix=""))
        if body.node not in cluster.sources:
            raise RecError(
                404,
                Problem(
                    message=f"Unknown node {body.node!r}",
                    cause="This node is not in the console configuration",
                    fix="Add it under [[nodes]] in /etc/sparkline/console.toml",
                ),
            )
        if body.confirm is not True:
            raise RecError(
                400,
                Problem(
                    message="Confirmation required",
                    cause="A setting changes only after the confirmation step (confirm must be true)",
                    fix="Review what it changes, then confirm",
                ),
            )
        if not rec.one_click:
            raise RecError(
                409,
                Problem(
                    message=f"{rec.title} is not a one-click setting",
                    cause="It takes steps that Sparkline does not run: a firmware change or a reboot",
                    fix=f"Type the commands shown for it on {body.node}",
                ),
            )
        if (problem := unreachable(body.node)) is not None:
            raise RecError(503, problem)
        try:
            await backend.change(body.node, rec.id, verb)
        finally:
            rec_cache.invalidate(body.node)

    async def answer(rec_id: str, verb: Verb, body: RecAction) -> dict | JSONResponse:
        try:
            await change(rec_id, verb, body)
        except RecError as e:
            return JSONResponse({"problem": e.problem.model_dump()}, status_code=e.status)
        return {"ok": True}

    @r.post("/{rec_id}/apply", status_code=202, response_model=None)
    async def apply(rec_id: str, body: RecAction) -> dict | JSONResponse:
        return await answer(rec_id, "apply", body)

    @r.post("/{rec_id}/undo", status_code=202, response_model=None)
    async def undo(rec_id: str, body: RecAction) -> dict | JSONResponse:
        return await answer(rec_id, "undo", body)

    return r
