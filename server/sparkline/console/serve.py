"""Serving a recipe: the preflight, the start across one or two nodes, the stop, and what a restart keeps.

A ``ServeBackend`` talks to one node's serve runner: ``AgentServeBackend`` over HTTP to sparkline-agent, or
the demo simulation (demo_serve.DemoServe). Each node runs its own rank and reports a ``NodeServeState``, on
the agent stream (``NodeSource.on_serve``), from the backend directly (demo), or when asked. They are folded
into one ``Serve``, persisted in SQLite and broadcast to browsers (<= 2/s, the last one always).

What runs is whatever the agents report, which they read from Docker. The console remembers which serve it
started on which nodes, and nothing about containers: a serve whose node no longer reports it has failed, and
a serve a node reports that the console does not have is adopted.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Protocol

import httpx
from pydantic import ValidationError

from ..common.netutil import rails
from ..common.recipe import Manifest
from ..common.schema import (
    Check,
    Event,
    NetIfInfo,
    NodeFacts,
    NodeInfo,
    NodeServeInfo,
    NodeServeState,
    NodeState,
    PlannedStep,
    Preflight,
    Problem,
    Recipe,
    Serve,
    ServeCreate,
    ServeStart,
)
from .bench import BROADCAST_MIN_S, BenchManager, new_run_id
from .cluster import Cluster
from .fit import current_sample, host_available
from .nodes import AuthRejected, classify
from .recipes import Catalog, Head, ServeError
from .serve_store import ServeStore
from .workload import ClusterWorkload

log = logging.getLogger("sparkline.console.serve")

TERMINAL = ("stopped", "failed")
ServeLifecycle = Literal["starting", "serving", "stopping", "stopped", "failed"]
POLL_S = 5.0
STOP_POLL_S = 1.0
START_TIMEOUT_S = 1800.0
STOP_TIMEOUT_S = 120.0
LIST_LIMIT = 50
PREVIEW_ID = "preview"  # the serve id in the commands a preflight shows; a start gets its own
GIB = 1 << 30

StateCallback = Callable[[str, NodeServeState], None]


# ---------------------------------------------------------------------------------------------------------
# Backends
# ---------------------------------------------------------------------------------------------------------


class ServeBackend(Protocol):
    def bind(self, on_state: StateCallback) -> None: ...
    async def open(self) -> None: ...
    async def close(self) -> None: ...
    async def info(self, node: str, port: int | None) -> NodeServeInfo: ...
    async def plan(self, node: str, req: ServeStart) -> list[PlannedStep]: ...
    async def start(self, node: str, req: ServeStart) -> NodeServeState: ...
    async def stop(self, node: str, serve_id: str) -> NodeServeState | None:
        """Idempotent. None: the node has nothing for this serve."""
        ...


class AgentServeBackend:
    """sparkline-agent's /api/v1/serve endpoints. A ServeError with status 503 means the agent could not be
    reached; any other status means it answered and refused."""

    def __init__(self, cluster: Cluster, agent_token: str):
        self.cluster = cluster
        self.token = agent_token
        self.http: httpx.AsyncClient | None = None

    def bind(self, on_state: StateCallback) -> None:
        pass

    async def open(self) -> None:
        # A plan or a start has the agent fetch the recipe from GitHub before it answers.
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=5.0), trust_env=False)

    async def close(self) -> None:
        if self.http:
            await self.http.aclose()

    async def _req(
        self, node: str, method: str, path: str = "", body: dict | None = None, params: dict | None = None
    ) -> httpx.Response:
        src = self.cluster.sources.get(node)
        if src is None:  # a serve from before the node left console.toml
            raise ServeError(
                502,
                Problem(
                    message=f"{node} is no longer in the console configuration",
                    cause="A serve was started on it before it was removed or renamed",
                    fix=f"Add {node} back under [[nodes]] in /etc/sparkline/console.toml to stop it from "
                    f"here, or remove the `sparkline-serve-*` containers on {node} with `docker rm -f`",
                ),
            )
        assert self.http is not None
        try:
            r = await self.http.request(
                method,
                f"{src.url.rstrip('/')}/api/v1/serve{path}",
                json=body,
                params=params,
                headers={"Authorization": f"Bearer {self.token}"},
            )
        except Exception as e:  # noqa: BLE001
            raise ServeError(503, classify(e, node, src.url)[1]) from None
        if r.status_code in (401, 403):
            raise ServeError(502, classify(AuthRejected(r.status_code), node, src.url)[1])
        return r

    def _refused(self, node: str, what: str, r: httpx.Response) -> ServeError:
        if r.status_code == 404:
            return ServeError(
                502,
                Problem(
                    message=f"The agent on {node} is too old to serve recipes",
                    cause="It answered HTTP 404 for the serve API, which sparkline-agent has from 0.3.0",
                    fix=f"Update sparkline-agent on {node}: run `sparkline update` on the console host",
                ),
            )
        try:
            problem = Problem.model_validate(r.json()["problem"])
        except (ValueError, KeyError, TypeError, ValidationError):
            problem = Problem(
                message=f"Agent on {node} could not {what}",
                cause=f"HTTP {r.status_code}: {r.text[:200]}",
                fix=f"Check `journalctl -u sparkline-agent` on {node}",
            )
        return ServeError(502, problem)

    def _parse[T](self, node: str, fn: Callable[[], T]) -> T:
        try:
            return fn()
        except (ValidationError, ValueError, TypeError, KeyError) as e:
            raise ServeError(
                502,
                Problem(
                    message=f"Agent on {node} sent an invalid serve reply",
                    cause=str(e)[:200],
                    fix="Upgrade sparkline-agent and sparkline to the same release",
                ),
            ) from None

    async def info(self, node: str, port: int | None) -> NodeServeInfo:
        r = await self._req(node, "GET", params={} if port is None else {"port": port})
        if r.status_code != 200:
            raise self._refused(node, "say whether it serves recipes", r)
        return self._parse(node, lambda: NodeServeInfo.model_validate(r.json()))

    async def plan(self, node: str, req: ServeStart) -> list[PlannedStep]:
        r = await self._req(node, "POST", "/plan", req.model_dump())
        if r.status_code != 200:
            raise self._refused(node, "plan the recipe", r)
        return self._parse(node, lambda: [PlannedStep.model_validate(s) for s in r.json()["steps"]])

    async def start(self, node: str, req: ServeStart) -> NodeServeState:
        r = await self._req(node, "POST", "", req.model_dump())
        if r.status_code not in (200, 201, 202):
            raise self._refused(node, "start the recipe", r)
        return self._parse(node, lambda: NodeServeState.model_validate(r.json()))

    async def stop(self, node: str, serve_id: str) -> NodeServeState | None:
        r = await self._req(node, "POST", f"/{serve_id}/stop")
        if r.status_code == 404:
            return None
        if r.status_code not in (200, 202):
            e = self._refused(node, "stop the recipe", r)
            # 503 is the agent saying Docker did not answer: nothing is known, so the stop is asked again.
            raise ServeError(503, e.problem) if r.status_code == 503 else e
        st = self._parse(node, lambda: NodeServeState.model_validate(r.json()))
        # The agent answers "stopped" only for a serve it holds nothing of, so without recipe, rank or port.
        return None if st.status == "stopped" else st


# ---------------------------------------------------------------------------------------------------------
# Preflight: which nodes, and a table of checks
# ---------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Facts:
    """Everything a preflight check reads. The checks are pure functions of it."""

    owner: str
    manifest: Manifest
    cluster: dict[str, NodeState]  # every configured node, in config order
    available: dict[str, int]  # node -> MemAvailable of its newest sample, bytes
    serve: dict[str, NodeServeInfo | Problem]  # node -> its agent's answer, or why there is none
    gated: dict[str, bool | None]  # model -> whether Hugging Face gates it; None: it could not be asked
    taken: dict[str, Problem] = field(default_factory=dict)  # node -> what the console has running there
    chosen: list[str] = field(default_factory=list)  # by rank
    node_facts: dict[str, NodeFacts] = field(default_factory=dict)
    refused: dict[str, Problem] = field(default_factory=dict)  # node -> why its agent would not plan it


def unusable(f: Facts, node: str) -> Problem | None:
    """Why ``node`` cannot take a rank of this recipe. None: it can."""
    info = f.serve[node]
    if isinstance(info, Problem):
        return info
    if info.enabled is not None:
        return info.enabled
    if f.owner not in info.owners:
        return Problem(
            message=f"{node} does not serve recipes from {f.owner}",
            cause=f"Its agent serves recipes from {', '.join(info.owners) or 'nobody'}",
            fix=f'Add "{f.owner}" to `serve_owners` in /etc/sparkline/agent.toml on {node} and restart '
            "sparkline-agent",
        )
    return None


def _link(
    a: NodeInfo | None, b: NodeInfo | None, a_id: str, b_id: str, known: set[str]
) -> tuple[NetIfInfo, NetIfInfo] | None:
    """The interfaces that join two nodes: on the same rail, each with an address and an RDMA device."""
    if a is None or b is None:
        return None

    def faces(mine: NetIfInfo, other: str) -> bool:
        # A peer the agent knows under a name the console does not rules nothing out.
        return mine.peer in (None, other) or mine.peer not in known

    ours, theirs = rails(a), rails(b)
    for rail in sorted(ours.keys() & theirs.keys()):
        x, y = ours[rail], theirs[rail]
        if x.ipv4 and y.ipv4 and x.rdma_device and y.rdma_device and faces(x, b_id) and faces(y, a_id):
            return x, y
    return None


def _free(f: Facts, node: str) -> bool:
    """Whether a usable node could start the recipe now: idle, the port free, enough memory."""
    info, have = f.serve[node], f.available.get(node)
    return (
        isinstance(info, NodeServeInfo)
        and node not in f.taken
        and (info.current is None or info.current.status in TERMINAL)
        and not info.port_in_use
        and have is not None
        and have >= f.manifest.min_available_gib * GIB
    )


def choose(f: Facts) -> tuple[list[str], dict[str, NodeFacts]]:
    """The nodes that run the recipe, by rank, and each one's facts. Usable nodes that could start it now
    come first, then config order; rank 0 is the head. Two nodes are the first pair joined by an
    interconnect, else the first two, without facts."""
    usable = sorted((n for n in f.cluster if unusable(f, n) is None), key=lambda n: not _free(f, n))
    want = f.manifest.nodes
    if want == 1 or len(usable) < 2:
        chosen = usable[:1] if want == 1 else usable
        return chosen, {n: NodeFacts(rank=i, nodes=want) for i, n in enumerate(chosen)}
    known = set(f.cluster)
    for i, a in enumerate(usable):
        for b in usable[i + 1 :]:
            link = _link(f.cluster[a].info, f.cluster[b].info, a, b, known)
            if link is not None:
                head_ip = link[0].ipv4[0]
                return [a, b], {
                    n: NodeFacts(
                        rank=rank,
                        nodes=2,
                        head_ip=head_ip,
                        node_ip=iface.ipv4[0],
                        iface=iface.name,
                        hca=iface.rdma_device,
                    )
                    for rank, (n, iface) in enumerate(zip((a, b), link, strict=True))
                }
    return usable[:2], {n: NodeFacts(rank=i, nodes=2) for i, n in enumerate(usable[:2])}


def _failed(id: str, node: str | None, message: str, cause: str, fix: str, blocking: bool = True) -> Check:
    problem = Problem(message=message, cause=cause, fix=fix)
    return Check(id=id, node=node, ok=False, blocking=blocking, problem=problem)


def _infos(f: Facts) -> list[tuple[str, NodeServeInfo]]:
    return [(n, info) for n in f.chosen if isinstance(info := f.serve[n], NodeServeInfo)]


def check_nodes(f: Facts) -> list[Check]:
    want, have = f.manifest.nodes, [n for n in f.cluster if unusable(f, n) is None]
    if len(have) >= want:
        return []
    if len(f.cluster) < want:
        return [
            _failed(
                "nodes",
                None,
                f"This recipe needs {want} nodes, and this cluster has {len(f.cluster)}",
                "It splits one model across two DGX Sparks joined by their interconnect",
                "Choose a recipe for one node, or add a second DGX Spark under [[nodes]] in "
                "/etc/sparkline/console.toml",
            )
        ]
    return [
        _failed(
            "nodes",
            None,
            f"This recipe needs {want} node{'s' if want > 1 else ''} that can serve it, and "
            f"{f'only {have[0]}' if have else 'none'} can",
            "The serving checks say why each other node cannot",
            "Follow the fix for a node listed under serving, then check again",
        )
    ]


def check_serving(f: Facts) -> list[Check]:
    out = [Check(id="serving", node=n, ok=False, blocking=True, problem=p) for n, p in f.refused.items()]
    if len(f.chosen) < f.manifest.nodes:
        out += [
            Check(id="serving", node=n, ok=False, blocking=True, problem=p)
            for n in f.cluster
            if (p := unusable(f, n)) is not None
        ]
    return out


def check_interconnect(f: Facts) -> list[Check] | None:
    if f.manifest.nodes == 1:
        return None
    if len(f.chosen) < 2:
        return []
    return [
        _failed(
            "interconnect",
            n,
            f"{n} has no interconnect link to {other}",
            f"No interconnect interface of {n} has an IPv4 address and an RDMA device on a rail it shares "
            f"with {other}",
            f"Cable an interconnect port of {n} to {other}, give both ends an address, then restart "
            f"sparkline-agent on {n}",
        )
        for n, other in zip(f.chosen, reversed(f.chosen), strict=True)
        if f.node_facts[n].node_ip is None
    ]


def check_memory(f: Facts) -> list[Check]:
    want = f.manifest.min_available_gib
    out = []
    for n in f.chosen:
        have = f.available.get(n)
        if have is None:
            out.append(
                _failed(
                    "memory",
                    n,
                    f"{n} has no current memory reading",
                    "The latest connection needs a fresh, successful memory sample",
                    "Check again in a few seconds",
                )
            )
        elif have < want * GIB:
            out.append(
                _failed(
                    "memory",
                    n,
                    f"{n} has too little free memory for this recipe",
                    f"The recipe needs {want} GiB available on each node, and {n} has {have / GIB:.0f} GiB",
                    f"Stop a model server or another large process on {n} (its Processes panel lists them "
                    "by memory), then check again",
                )
            )
    return out


def check_port(f: Facts) -> list[Check]:
    port = f.manifest.port
    return [
        _failed(
            "port",
            n,
            f"Port {port} is already in use on {n}",
            f"The recipe's API answers on port {port} of its head node, and something on {n} listens there",
            f"Stop what listens on port {port} of {n} (its Model servers panel shows a server there), then "
            "check again",
        )
        for n, info in _infos(f)[:1]
        if info.port_in_use
    ]


def check_busy(f: Facts) -> list[Check]:
    out = []
    for n, info in _infos(f):
        cur = info.current
        if n in f.taken:
            out.append(Check(id="busy", node=n, ok=False, blocking=True, problem=f.taken[n]))
        elif cur is not None and cur.status not in TERMINAL:
            out.append(
                _failed(
                    "busy",
                    n,
                    f"{n} is already serving {cur.repo}",
                    f"A node serves one recipe at a time, and serve {cur.serve_id} is {cur.status} there",
                    "Stop it on the Recipes page, then start this recipe",
                )
            )
    return out


def check_gated(f: Facts) -> list[Check]:
    out = []
    for model, gated in f.gated.items():
        if gated is None:
            out.append(
                _failed(
                    "gated",
                    None,
                    f"Could not ask Hugging Face whether {model} is gated",
                    "huggingface.co gave no usable answer for it",
                    "If the model is gated, each node needs `hf_token` in /etc/sparkline/agent.toml. The "
                    "start goes ahead either way",
                    blocking=False,
                )
            )
        elif gated:
            out += [
                _failed(
                    "gated",
                    n,
                    f"{model} is gated, and {n} has no Hugging Face token",
                    "Hugging Face gives its files only to an account that accepted the model's terms",
                    f"Accept the terms at https://huggingface.co/{model}, then set `hf_token` in "
                    f"/etc/sparkline/agent.toml on {n} and restart sparkline-agent",
                )
                for n, info in _infos(f)
                if not info.hf_token
            ]
    return out


def check_disk(f: Facts) -> list[Check]:
    want = f.manifest.disk_gib
    return [
        _failed(
            "disk",
            n,
            f"{n} may not have room for a first start",
            f"The recipe says a first start needs {want} GiB for its image and weights, and "
            f"{info.hf_cache} on {n} has {info.hf_cache_free_bytes / GIB:.0f} GiB free",
            f"Free space on {n} unless it already holds the image and the weights. The start goes ahead "
            "either way",
            blocking=False,
        )
        for n, info in _infos(f)
        if want is not None and info.hf_cache_free_bytes is not None and info.hf_cache_free_bytes < want * GIB
    ]


# Each returns its failures. None: the check does not apply to this recipe.
CHECKS: dict[str, Callable[[Facts], list[Check] | None]] = {
    "nodes": check_nodes,
    "serving": check_serving,
    "interconnect": check_interconnect,
    "memory": check_memory,
    "port": check_port,
    "busy": check_busy,
    "gated": check_gated,
    "disk": check_disk,
}
WARNINGS = ("disk",)


def run_checks(f: Facts) -> list[Check]:
    out: list[Check] = []
    for check_id, check in CHECKS.items():
        failures = check(f)
        if failures is not None:
            out += failures or [Check(id=check_id, ok=True, blocking=check_id not in WARNINGS)]
    return out


# ---------------------------------------------------------------------------------------------------------
# Manager
# ---------------------------------------------------------------------------------------------------------


@dataclass
class _Active:
    serve: Serve
    lifecycle: ServeLifecycle = "starting"
    requests: dict[str, ServeStart] = field(default_factory=dict)
    head_delay_s: float = 0.0
    start_timeout_s: float = START_TIMEOUT_S
    reported: set[str] = field(default_factory=set)  # nodes that have reported this serve
    ending: bool = False  # every rank is being stopped
    task: asyncio.Task | None = None  # the start, then the stop
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    saved: tuple = ()
    last_broadcast: float = 0.0  # monotonic
    flush: asyncio.TimerHandle | None = None


class ServeManager:
    def __init__(
        self,
        cluster: Cluster,
        store: ServeStore,
        backend: ServeBackend,
        catalog: Catalog,
        bench: BenchManager,
        workload: ClusterWorkload | None = None,
    ):
        self.cluster = cluster
        self.store = store
        self.backend = backend
        self.catalog = catalog
        self.bench = bench
        self.workload = workload or bench.workload
        self.active: dict[str, _Active] = {}
        self._asking: set[str] = set()
        self._tasks: set[asyncio.Task] = set()
        backend.bind(self.on_node_state)
        for src in cluster.sources.values():
            src.on_serve = self.on_node_state

    # -- lifecycle --------------------------------------------------------------------------------
    async def open(self) -> None:
        await self.backend.open()
        for serve in self.store.unfinished():
            # Its nodes are asked like any other's: one that no longer reports the serve fails it.
            act = _Active(
                serve=serve,
                lifecycle=serve.status,
                reported=set(serve.nodes),
                saved=self._signature(serve),
            )
            self.active[serve.id] = act
            self._sync_workload(act)
            if serve.status == "stopping":
                self._end(act)
        self._spawn(self._watch())

    async def close(self) -> None:
        for act in self.active.values():
            if act.flush is not None:
                act.flush.cancel()
                act.flush = None
        tasks = list(self._tasks)
        for t in tasks:
            t.cancel()
        for t in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t
        for act in self.active.values():  # still running on the agents: picked up on the next start
            self.store.save(act.serve)
        await self.backend.close()
        await self.catalog.close()

    def _sync_workload(self, act: _Active) -> None:
        serve = act.serve
        if serve.id not in self.active or serve.status in TERMINAL:
            self.workload.release_serve(serve.id)
            return
        live_nodes = [n for n, st in serve.nodes.items() if st.status not in TERMINAL]
        done_nodes = [n for n, st in serve.nodes.items() if st.status in TERMINAL]
        for n in done_nodes:
            self.workload.release_serve_node(serve.id, n)
        if live_nodes:
            self.workload.set_serve(serve.id, serve.name, serve.status, live_nodes, serve=serve)

    def _spawn(self, coro: Coroutine[Any, Any, Any]) -> asyncio.Task:
        t = asyncio.create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._task_done)
        return t

    def _task_done(self, t: asyncio.Task) -> None:
        self._tasks.discard(t)
        if not t.cancelled() and t.exception() is not None:
            log.error("serve task failed", exc_info=t.exception())

    # -- preflight --------------------------------------------------------------------------------
    async def _recipe(self, repo: str) -> Recipe:
        view = await self.catalog.view()
        recipe = next((r for r in view.recipes if r.repo == repo), None)
        if recipe is None:
            raise ServeError(
                404,
                Problem(
                    message=f"No recipe {repo}",
                    cause=f"It is not among the recipes of {view.owner} that the console listed",
                    fix="Refresh the Recipes page and choose one from the list",
                ),
            )
        return recipe

    async def _info(self, node: str, port: int) -> NodeServeInfo | Problem:
        src = self.cluster.sources[node]
        st = src.state
        if st.status in ("offline", "error") or src.connected_at is None:
            e = st.error
            return Problem(
                message=f"{node} is {st.status if st.status != 'connecting' else 'not connected yet'}",
                cause=f"{e.message}: {e.cause}" if e else "The console has no connection to its agent",
                fix=e.fix if e else "Wait for the console to connect, or press Retry on the node",
            )
        try:
            return await self.backend.info(node, port)
        except ServeError as e:
            return e.problem

    def _taken(self) -> dict[str, Problem]:
        out = self.workload.serve_taken()
        # Also honor any directly-injected active bench/serve entries (e.g. unit tests).
        for a in self.bench.active.values():
            for n in a.run.nodes:
                out.setdefault(
                    n,
                    Problem(
                        message=f"A benchmark is running on {n}",
                        cause=(
                            f"Run {a.run.id} ({a.run.bench_id}) is in progress, "
                            "and a start would compete with it"
                        ),
                        fix="Wait for it to finish, or cancel it on the Benchmarks page",
                    ),
                )
        for act in self.active.values():
            s = act.serve
            for n, st in s.nodes.items():
                if st.status not in TERMINAL:
                    out[n] = Problem(
                        message=f"{n} is already serving {s.name}",
                        cause=f"A node serves one recipe at a time, and serve {s.id} is {s.status} there",
                        fix="Stop it on the Recipes page, then start this recipe",
                    )
        return out

    def _available_memory(self) -> dict[str, int]:
        now = time.monotonic()
        available = {}
        for node, src in self.cluster.sources.items():
            reading = current_sample(src, now, self.cluster.settings.stale_after_s)
            free = host_available(reading)
            if free is not None:
                available[node] = free
        return available

    async def _facts(self, head: Head) -> tuple[Facts, dict[str, list[PlannedStep]]]:
        m = head.manifest
        sources = self.cluster.sources
        infos, gated = await asyncio.gather(
            asyncio.gather(*(self._info(n, m.port) for n in sources)),
            self.catalog.gated([x.repo for x in m.models]),
        )
        f = Facts(
            owner=self.catalog.owner,
            manifest=m,
            cluster={n: src.state for n, src in sources.items()},
            available=self._available_memory(),
            serve=dict(zip(sources, infos, strict=True)),
            gated=gated,
            taken=self._taken(),
        )
        chosen, node_facts = choose(f)
        steps: dict[str, list[PlannedStep]] = {}
        refused: dict[str, Problem] = {}
        # A two-node recipe without an interconnect has no facts to plan with: that check says so.
        if len(chosen) == m.nodes and (m.nodes == 1 or node_facts[chosen[0]].node_ip is not None):

            async def plan(node: str) -> None:
                try:
                    request = self._request(PREVIEW_ID, head, node_facts[node])
                    steps[node] = await self.backend.plan(node, request)
                except ServeError as e:
                    refused[node] = e.problem

            await asyncio.gather(*(plan(n) for n in chosen))
        # Planning can take several samples. Recheck the chosen ranks without rerouting
        # a confirmed start to a different machine if their memory changed in that time.
        f = replace(
            f, chosen=chosen, node_facts=node_facts, refused=refused, available=self._available_memory()
        )
        return f, {n: steps[n] for n in chosen if n in steps}

    def _request(self, serve_id: str, head: Head, facts: NodeFacts) -> ServeStart:
        r = head.recipe
        return ServeStart(
            serve_id=serve_id,
            owner=r.owner,
            repo=r.repo,
            sha=head.sha,
            manifest_sha256=head.digest,
            facts=facts,
        )

    async def _preflight(self, repo: str) -> tuple[Preflight, Head, Facts]:
        head = await self.catalog.head(await self._recipe(repo))
        f, steps = await self._facts(head)
        checks = run_checks(f)
        pre = Preflight(
            recipe=head.recipe,
            sha=head.sha,
            commit_message=head.message,
            commit_ts=head.ts,
            assignments={n: i for i, n in enumerate(f.chosen)},
            steps=steps,
            checks=checks,
            ok=not any(c.blocking and not c.ok for c in checks),
        )
        return pre, head, f

    async def preflight(self, repo: str) -> Preflight:
        return (await self._preflight(repo))[0]

    # -- create -----------------------------------------------------------------------------------
    async def create(self, body: ServeCreate) -> Serve:
        pre, head, f = await self._preflight(body.repo)
        r = head.recipe
        if head.sha != body.sha:
            raise ServeError(
                409,
                Problem(
                    message="The recipe changed since you looked",
                    cause=f"{r.owner}/{r.repo} is now at commit {head.sha[:12]}, and the start was confirmed "
                    f"for {body.sha[:12]}",
                    fix="Review the recipe again, then start it",
                ),
            )
        blocked = next((c.problem for c in pre.checks if c.blocking and c.problem is not None), None)
        if blocked is not None:
            raise ServeError(409, blocked)
        if pre.assignments != body.assignments:

            def named(a: dict[str, int]) -> str:
                return ", ".join(sorted(a, key=lambda n: a[n])) or "no node"

            raise ServeError(
                409,
                Problem(
                    message="The nodes changed since you looked",
                    cause=f"The start was confirmed for {named(body.assignments)}, and the recipe would now "
                    f"run on {named(pre.assignments)}",
                    fix="Review the recipe again, then start it",
                ),
            )
        # No await from here until the serve is in self.active, so two starts cannot both pass this.
        taken = self._taken()
        if busy := next((taken[n] for n in f.chosen if n in taken), None):
            raise ServeError(409, busy)
        now = time.time()
        serve_id = new_run_id(now)
        while serve_id in self.active or self.store.get(serve_id) is not None:
            serve_id = new_run_id(now)
        m, head_node = head.manifest, f.chosen[0]
        serve = Serve(
            id=serve_id,
            owner=r.owner,
            repo=r.repo,
            sha=head.sha,
            name=r.name or r.repo,
            port=m.port,
            head=head_node,
            status="starting",
            created_ts=now,
            # A catalog refresh may already describe another commit. Only the verified manifest
            # from this start can supply a profile, including after a console restart.
            capacity=m.capacity.model_copy() if m.capacity else None,
            nodes={
                n: NodeServeState(
                    serve_id=serve_id,
                    owner=r.owner,
                    repo=r.repo,
                    sha=head.sha,
                    node_id=n,
                    rank=rank,
                    port=m.port,
                    status="starting",
                    phase="Starting" if n == f.chosen[-1] else f"Waiting for {f.chosen[-1]}",
                )
                for rank, n in enumerate(f.chosen)
            },
        )
        act = _Active(
            serve=serve,
            lifecycle="starting",
            requests={n: self._request(serve_id, head, f.node_facts[n]) for n in f.chosen},
            head_delay_s=m.head_delay_s,
            start_timeout_s=min(START_TIMEOUT_S, max(m.start_timeout_min * 60 + 300.0, 600.0)),
        )
        self.active[serve_id] = act
        self._sync_workload(act)
        self._recompute(act)
        act.task = self._spawn(self._start(act))
        return serve.model_copy(deep=True)

    async def _start(self, act: _Active) -> None:
        """The highest rank first. Each next one starts once the one before reports ``serving``: a failure,
        a start timeout, or a stop ends this task while it waits."""
        serve = act.serve
        order = sorted(serve.nodes, key=lambda n: -serve.nodes[n].rank)
        deadline = time.monotonic() + act.start_timeout_s
        for node in order:
            if node != order[0]:
                await asyncio.sleep(act.head_delay_s)
            try:
                st = await self.backend.start(node, act.requests[node])
            except ServeError as e:
                self._node_failed(act, node, e.problem)
                return
            self.on_node_state(node, st)
            while serve.nodes[node].status == "starting":
                if act.ending:
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._node_failed(
                        act,
                        node,
                        Problem(
                            message=f"{node} did not finish starting {serve.name} in time",
                            cause=f"Still starting after {act.start_timeout_s:.0f} s",
                            fix="Check the serve logs on the node and try again",
                        ),
                    )
                    return
                act.changed.clear()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(act.changed.wait(), timeout=min(remaining, POLL_S))
            if act.ending:
                return

    # -- state updates ----------------------------------------------------------------------------
    def on_node_state(self, node: str, st: NodeServeState) -> None:
        act = self.active.get(st.serve_id)
        if act is None:
            # Not adopted from this message: one sent before a stop can arrive after it. The node is asked.
            if st.status not in TERMINAL and node not in self._asking:
                self._spawn(self._ask(node))
            return
        cur = act.serve.nodes.get(node)
        if cur is not None and cur.status in TERMINAL:
            return
        act.serve.nodes[node] = st.model_copy(update={"node_id": node})
        if st.rank == 0:
            act.serve.head = node
        act.reported.add(node)
        self._recompute(act)

    def _node_failed(self, act: _Active, node: str, problem: Problem) -> None:
        cur = act.serve.nodes[node]
        if cur.status in TERMINAL:
            return
        update = {"status": "failed", "error": problem, "finished_ts": time.time()}
        act.serve.nodes[node] = cur.model_copy(update=update)
        self._recompute(act)

    def _recompute(self, act: _Active) -> None:
        serve = act.serve
        if serve.id not in self.active:
            return
        states = sorted(serve.nodes.values(), key=lambda s: s.rank)
        failed = next((s for s in states if s.status == "failed"), None)
        if failed is not None and serve.error is None:
            serve.error = failed.error or Problem(
                message=f"{serve.name} failed on {failed.node_id}",
                cause="The agent reported a failure without details",
                fix=f"Check `journalctl -u sparkline-agent` on {failed.node_id}",
            )
        # A rank that failed, or one that was stopped at its node, takes the others down with it.
        if not act.ending and any(s.status != "starting" and s.status != "serving" for s in states):
            self._end(act)
        head = serve.nodes.get(serve.head)
        was = serve.status
        if act.ending:
            serve.status, serve.phase = "stopping", "Stopping"
        elif head is not None and head.status == "serving":
            serve.status, serve.phase = "serving", "Serving"
        else:
            # The highest rank still starting is the one the start waits for. None: an adopted serve whose
            # head has not reported yet.
            waiting = next((s for s in reversed(states) if s.status == "starting"), None)
            phase = waiting.phase if waiting else "Waiting for the head node to report"
            serve.status = "starting"
            serve.phase = f"{waiting.node_id}: {phase}" if waiting and len(states) > 1 else phase
        act.lifecycle = serve.status
        self._sync_workload(act)
        if serve.status == "serving" and was != "serving":
            self._event(serve, f"Recipe serving: {serve.name} on {', '.join(serve.nodes)}", "info")
        act.changed.set()
        if (signature := self._signature(serve)) != act.saved:
            act.saved = signature
            self.store.save(serve)
        self._changed(act)

    @staticmethod
    def _signature(serve: Serve) -> tuple:
        return (serve.status, serve.head, *((n, s.status) for n, s in serve.nodes.items()))

    # -- stop -------------------------------------------------------------------------------------
    def _end(self, act: _Active) -> None:
        act.ending = True
        act.lifecycle = "stopping"
        if act.task is not None and act.task is not asyncio.current_task():
            act.task.cancel()
        act.task = self._spawn(self._stop_all(act))

    async def _stop_all(self, act: _Active) -> None:
        """Rank 0 first. Every node is asked, started or not: a start whose answer was lost may have run.
        A node that does not answer is asked again up to ``STOP_TIMEOUT_S``, and never holds up the others:
        healthy peers that stop are released immediately so they are free for new serves."""
        serve = act.serve
        pending = sorted(serve.nodes, key=lambda n: serve.nodes[n].rank)
        deadline = time.monotonic() + STOP_TIMEOUT_S
        while pending:
            # If we adopted a worker rank before discovering the head, ask other connected nodes too so
            # we do not leave an undiscovered head running.
            if not serve.head:
                for other, src in self.cluster.sources.items():
                    if other not in serve.nodes and src.connected_at is not None:
                        with contextlib.suppress(ServeError):
                            cur = (await self.backend.info(other, None)).current
                            if cur is not None and cur.serve_id == serve.id:
                                serve.nodes[other] = cur.model_copy(update={"node_id": other})
                                if cur.rank == 0:
                                    serve.head = other
                                if other not in pending:
                                    pending.insert(0 if cur.rank == 0 else len(pending), other)
            for node in list(pending):
                try:
                    st = await self.backend.stop(node, serve.id)
                except ServeError as e:
                    if e.status == 503:  # unreachable is not stopped: the container outlives the connection
                        continue
                    self._node_failed(act, node, e.problem)
                    self.workload.release_serve_node(serve.id, node)
                    pending.remove(node)
                    continue
                if st is None:
                    st = serve.nodes[node].model_copy(
                        update={"status": "stopped", "finished_ts": time.time()}
                    )
                self.on_node_state(node, st)
                if st.status in TERMINAL:
                    self.workload.release_serve_node(serve.id, node)
                    pending.remove(node)
            if not pending:
                break
            if time.monotonic() >= deadline:
                for node in list(pending):
                    self._node_failed(
                        act,
                        node,
                        Problem(
                            message=f"{node} could not be reached to stop {serve.name}",
                            cause=f"No answer to stop requests within {STOP_TIMEOUT_S:.0f} s",
                            fix=f"Once {node} is reachable, stop it on the Recipes page or run "
                            f"`docker rm -f sparkline-serve-{serve.id}-*` on {node}",
                        ),
                    )
                    self.workload.release_serve_node(serve.id, node)
                    pending.remove(node)
                break
            await asyncio.sleep(STOP_POLL_S)
        act.lifecycle = "failed" if serve.error else "stopped"
        self.active.pop(serve.id, None)
        self.workload.release_serve(serve.id)
        if act.flush is not None:
            act.flush.cancel()
            act.flush = None
        serve.status = "failed" if serve.error else "stopped"
        serve.phase = "Failed" if serve.error else "Stopped"
        serve.finished_ts = time.time()
        self.store.save(serve)
        self._broadcast(act)
        why = serve.error
        self._event(
            serve,
            f"Recipe {serve.status}: {serve.name} on {', '.join(serve.nodes)}",
            "warning" if why else "info",
            f"{why.message}. {why.cause}" if why else "",
        )

    async def stop(self, serve_id: str) -> Serve:
        act = self.active.get(serve_id)
        if act is not None and not act.ending:
            self._end(act)
            self._recompute(act)
        return self.get(serve_id)

    # -- what the agents report, asked ------------------------------------------------------------
    async def _watch(self) -> None:
        connected: dict[str, float] = {}
        while True:
            try:
                for node, src in self.cluster.sources.items():
                    if src.connected_at is not None and connected.get(node) != src.connected_at:
                        connected[node] = src.connected_at
                        self._spawn(self._ask(node))
                await asyncio.gather(*(self._poll(act) for act in list(self.active.values())))
            except Exception:
                log.exception("serve watch failed")
            await asyncio.sleep(POLL_S)

    async def _ask(self, node: str) -> None:
        """Adopt the serve ``node`` runs when the console has none for it, so that it can be stopped."""
        self._asking.add(node)
        try:
            st = (await self.backend.info(node, None)).current
        except ServeError:
            return
        finally:
            self._asking.discard(node)
        if st is None or st.status in TERMINAL:
            return
        if st.serve_id not in self.active:
            existing = self.store.get(st.serve_id)
            if existing is not None and existing.status in TERMINAL:
                # Never re-adopt or overwrite a terminal serve row (e.g. a node came back after a stop
                # timeout or a lost-start race): ask the agent to stop its stray container instead.
                log.warning(
                    "stray container for finished serve %s on %s; asking node to stop it",
                    st.serve_id,
                    node,
                )
                with contextlib.suppress(ServeError):
                    await self.backend.stop(node, st.serve_id)
                return
            serve = Serve(
                id=st.serve_id,
                owner=st.owner,
                repo=st.repo,
                sha=st.sha,
                name=st.repo,
                port=st.port,
                head=node if st.rank == 0 else "",
                status="starting",
                created_ts=st.started_ts or time.time(),
            )
            self.active[serve.id] = _Active(serve=serve, lifecycle="starting")
            log.info("adopted serve %s of %s/%s, which %s reports", serve.id, st.owner, st.repo, node)
            if st.rank != 0:
                # Worker reported before head: proactively ask other connected nodes for the head rank.
                for other, src in self.cluster.sources.items():
                    if other != node and other not in self._asking and src.connected_at is not None:
                        self._spawn(self._ask(other))
        self.on_node_state(node, st)

    async def _poll(self, act: _Active) -> None:
        serve = act.serve
        targets = [n for n, s in serve.nodes.items() if n in act.reported and s.status not in TERMINAL]
        if not targets or act.ending or serve.id not in self.active:
            return

        async def poll_one(node: str) -> tuple[str, NodeServeState | None, bool]:
            try:
                return node, (await self.backend.info(node, None)).current, True
            except ServeError:
                return node, None, False  # unreachable is not gone

        results = await asyncio.gather(*(poll_one(n) for n in targets))
        for node, cur, ok in results:
            if not ok or act.ending or serve.id not in self.active:
                continue
            if cur is not None and cur.serve_id == serve.id:
                self.on_node_state(node, cur)
            elif not act.ending:
                self._node_failed(
                    act,
                    node,
                    Problem(
                        message=f"{node} no longer runs {serve.name}",
                        cause=f"Its agent reports no container for serve {serve.id}: it was removed outside "
                        "Sparkline, or the start did not finish before a restart",
                        fix="Start the recipe again from the Recipes page",
                    ),
                )

    # -- persistence / fan-out --------------------------------------------------------------------
    def _changed(self, act: _Active) -> None:
        since = time.monotonic() - act.last_broadcast
        if act.last_broadcast == 0.0 or since >= BROADCAST_MIN_S:
            self._broadcast(act)
        elif act.flush is None:
            act.flush = asyncio.get_running_loop().call_later(BROADCAST_MIN_S - since, self._flush, act)

    def _flush(self, act: _Active) -> None:
        act.flush = None
        if act.serve.id in self.active:
            self._broadcast(act)

    def _broadcast(self, act: _Active) -> None:
        act.last_broadcast = time.monotonic()
        self.cluster.hub.broadcast({"type": "serve", "serve": act.serve.model_dump(mode="json")})

    def _event(
        self, serve: Serve, title: str, severity: Literal["info", "warning"], detail: str = ""
    ) -> None:
        detail = detail or f"{serve.owner}/{serve.repo} at {serve.sha[:12]}, port {serve.port}"
        self.cluster.add_event(
            Event(id=0, ts=time.time(), severity=severity, kind="system", title=title, detail=detail[:500])
        )

    # -- queries for the API ----------------------------------------------------------------------
    def get(self, serve_id: str) -> Serve:
        act = self.active.get(serve_id)
        serve = act.serve.model_copy(deep=True) if act else self.store.get(serve_id)
        if serve is None:
            raise ServeError(
                404,
                Problem(
                    message=f"No serve {serve_id}",
                    cause="The console has no record of it",
                    fix="Refresh the Recipes page",
                ),
            )
        return serve

    def list(self) -> list[Serve]:
        """Unfinished serves first, then the newest."""
        stored = [s for s in self.store.recent(LIST_LIMIT) if s.id not in self.active]
        running = sorted((a.serve for a in self.active.values()), key=lambda s: -s.created_ts)
        return [s.model_copy(deep=True) for s in running] + stored
