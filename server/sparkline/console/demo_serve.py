"""--demo recipes: a catalog behind the Catalog interface and a serve runner behind ServeBackend, both
simulated. Nothing here makes a request to GitHub, Hugging Face or a node.

The recipes are invented, and their names say so. One serves on one node, one on two, one has no
``sparkline.toml`` yet, and one needs more memory than a demo node has free, so its preflight is blocked.
The commands a preflight shows come from the real planner (common/recipe.plan) over the demo manifests. A
start walks the phases of a real one in a few seconds, and once the head serves, the recipe's model server
shows on that node (DemoNode.serving).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import time
from dataclasses import dataclass
from typing import cast

from ..common.recipe import HostPaths, Labels, Manifest, plan
from ..common.schema import (
    LoadedModel,
    ModelServerSample,
    NodeServeInfo,
    NodeServeState,
    PlannedStep,
    Problem,
    Recipe,
    RecipesView,
    ServeStart,
    ServingProfile,
)
from .cluster import Cluster
from .demo import DemoModel, DemoSource
from .recipes import Head, ServeError, described, listed
from .serve import TERMINAL, StateCallback

log = logging.getLogger("sparkline.console.demo_serve")

OWNER = "sparkline-demo"
HF_CACHE = "/var/lib/sparkline/huggingface"
IMAGE = f"registry.example/demo/model-server@sha256:{'5a' * 32}"
REVISION = "d0" * 20
# (phase, seconds). The last one is the head's alone: only rank 0 waits for the API.
PHASES = [
    ("Pulling the image", 1.0),
    ("Downloading weights", 1.5),
    ("Starting the container", 0.5),
    ("Waiting for the API to answer", 1.0),
]


# Fictional fixed allocations. Duo shares one cache across its ranks, large enough for six 192K agents.
_PROFILES = {
    (8010, "demo-models/Pico-4B-NVFP4"): ServingProfile(
        ranks=1,
        bytes_per_rank=12 * 2**30,
        context_tokens=262144,
        max_sequences=4,
        pool_tokens=655360,
        block_tokens=16,
    ),
    (8020, "demo-models/Duo-90B-EXL3"): ServingProfile(
        ranks=2,
        bytes_per_rank=20 * 2**30,
        context_tokens=262144,
        max_sequences=8,
        pool_tokens=1179648,
        block_tokens=16,
    ),
}


def demo_capacity(port: int, model: str) -> ServingProfile | None:
    return _PROFILES.get((port, model))


def _manifest(name: str, nodes: int, port: int, min_available_gib: int, model: str, more: str = "") -> str:
    profile = demo_capacity(port, f"demo-models/{model}")
    if profile:
        more += "\n[capacity]\n" + "".join(
            f"{k} = {json.dumps(v)}\n" for k, v in profile.model_dump().items()
        )
    return f"""schema = 1
name = "{name}"
nodes = {nodes}
port = {port}
min_available_gib = {min_available_gib}
disk_gib = 40
head_delay_s = 1

[image]
ref = "{IMAGE}"

[[model]]
repo = "demo-models/{model}"
revision = "{REVISION}"

[container]
args = ["{{model.0}}", "--revision", "{{revision.0}}", "--host", "0.0.0.0", "--port", "{{port}}"]
{more}"""


TWO_NODES = """shm_gib = 16
head_args = ["--tensor-parallel-size", "2", "--head-address", "{head_ip}"]
worker_args = ["--worker", "--head-address", "{head_ip}", "--rdma-device", "{hca}"]
"""

# repo -> (description, days since the last push, sparkline.toml or None)
RECIPES: dict[str, tuple[str, float, str | None]] = {
    "Demo-Pico-4B-NVFP4-dgx-spark": (
        "Invented for the demo: a small model on one DGX Spark.",
        2,
        _manifest("Demo Pico 4B NVFP4", 1, 8010, 16, "Pico-4B-NVFP4"),
    ),
    "Demo-Duo-90B-EXL3-2x-dgx-spark": (
        "Invented for the demo: one model split across two DGX Sparks over the interconnect.",
        5,
        _manifest("Demo Duo 90B EXL3", 2, 8020, 24, "Duo-90B-EXL3", TWO_NODES),
    ),
    "Demo-Titan-400B-NVFP4-dgx-spark": (
        "Invented for the demo: needs more free memory than a demo node has, so its checks block it.",
        9,
        _manifest("Demo Titan 400B NVFP4", 1, 8030, 240, "Titan-400B-NVFP4"),
    ),
    "Demo-Draft-12B-dgx-spark": (
        "Invented for the demo: a recipe that has no sparkline.toml yet.",
        21,
        None,
    ),
}


class DemoCatalog:
    owner = OWNER

    def __init__(self) -> None:
        self.t0 = time.time()
        self.fetched_ts = self.t0
        self.raw = {repo: toml.encode() if toml else None for repo, (_, _, toml) in RECIPES.items()}
        self.recipes = [
            described(
                # No url: the repository does not exist, so there is nothing to link to.
                listed(OWNER, repo, text, "", self.t0 - days * 86400, "main"),
                self.raw[repo],
            )[0]
            for repo, (text, days, _) in RECIPES.items()
        ]

    async def view(self, refresh: bool = False) -> RecipesView:
        if refresh:
            self.fetched_ts = time.time()
        return RecipesView(owner=OWNER, fetched_ts=self.fetched_ts, recipes=self.recipes)

    async def head(self, recipe: Recipe) -> Head:
        raw = self.raw[recipe.repo]
        at_head, manifest = described(recipe, raw)
        if manifest is None or raw is None:
            assert at_head.servable is not None
            raise ServeError(409, at_head.servable)
        sha = hashlib.sha1(raw).hexdigest()
        digest = hashlib.sha256(raw).hexdigest()
        return Head(at_head, sha, "Demo recipe", recipe.pushed_ts or self.t0, manifest, digest)

    def manifest(self, repo: str) -> Manifest | None:
        raw = self.raw.get(repo)
        return described(listed(OWNER, repo, "", "", None, "main"), raw)[1]

    async def gated(self, models: list[str]) -> dict[str, bool | None]:
        return dict.fromkeys(models, False)

    async def close(self) -> None:
        pass


@dataclass
class _Sim:
    manifest: Manifest
    state: NodeServeState
    task: asyncio.Task | None = None
    server: ModelServerSample | None = None


def _log_failure(t: asyncio.Task) -> None:
    if not t.cancelled() and t.exception() is not None:
        log.error("demo serve failed", exc_info=t.exception())


class DemoServe:
    def __init__(self, cluster: Cluster, catalog: DemoCatalog) -> None:
        self.cluster = cluster
        self.catalog = catalog
        self.on_state: StateCallback | None = None
        self.current: dict[str, _Sim] = {}

    def bind(self, on_state: StateCallback) -> None:
        self.on_state = on_state

    async def open(self) -> None:
        pass

    async def close(self) -> None:
        for sim in self.current.values():
            if sim.task:
                sim.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await sim.task

    def _source(self, node: str) -> DemoSource:
        return cast(DemoSource, self.cluster.sources[node])

    def _manifest(self, node: str, req: ServeStart) -> Manifest:
        m = self.catalog.manifest(req.repo) if req.owner == OWNER else None
        if m is None:
            raise ServeError(
                422,
                Problem(
                    message=f"{node} cannot read {req.owner}/{req.repo}",
                    cause="The demo serves only its own invented recipes",
                    fix="Choose a recipe from the Recipes page",
                ),
            )
        return m

    async def info(self, node: str, port: int | None) -> NodeServeInfo:
        sample = self._source(node).model.sample_at(time.time())
        sim = self.current.get(node)
        return NodeServeInfo(
            enabled=None,
            owners=[OWNER],
            hf_cache=HF_CACHE,
            hf_cache_free_bytes=sample.fs[0].free if sample.fs else None,
            hf_token=False,
            current=sim.state.model_copy() if sim else None,
            port_in_use=None if port is None else any(s.port == port for s in sample.llm or []),
        )

    async def plan(self, node: str, req: ServeStart) -> list[PlannedStep]:
        paths = HostPaths(
            hf_cache=HF_CACHE,
            cache=f"/var/lib/sparkline/serve/cache/{req.repo}",
            checkout=f"/var/lib/sparkline/serve/checkouts/{req.repo}-{req.sha[:12]}",
            hf_cache_owner="1000:1000",
        )
        labels = Labels(serve_id=req.serve_id, node_id=node, owner=req.owner, repo=req.repo, sha=req.sha)
        steps = plan(self._manifest(node, req), req.facts, paths, labels, hf_token=False)
        return [PlannedStep(kind=s.kind, argv=s.argv) for s in steps]

    async def start(self, node: str, req: ServeStart) -> NodeServeState:
        m = self._manifest(node, req)
        cur = self.current.get(node)
        if cur is not None and cur.state.status not in TERMINAL:
            raise ServeError(
                409,
                Problem(
                    message=f"{node} is already serving {cur.state.repo}",
                    cause=f"A node serves one recipe at a time, and serve {cur.state.serve_id} is "
                    f"{cur.state.status} there",
                    fix="Stop it on the Recipes page, then start this recipe",
                ),
            )
        state = NodeServeState(
            serve_id=req.serve_id,
            owner=req.owner,
            repo=req.repo,
            sha=req.sha,
            node_id=node,
            rank=req.facts.rank,
            port=m.port,
            status="starting",
            phase="Starting",
            started_ts=time.time(),
        )
        sim = self.current[node] = _Sim(manifest=m, state=state)
        sim.task = asyncio.create_task(self._run(node, sim))
        sim.task.add_done_callback(_log_failure)
        return state.model_copy()

    async def stop(self, node: str, serve_id: str) -> NodeServeState | None:
        sim = self.current.get(node)
        if sim is None or sim.state.serve_id != serve_id:
            return None
        if sim.task and not sim.task.done():
            sim.task.cancel()
        model = self._source(node).model
        if sim.server is not None:
            model.serving.remove(sim.server)
            sim.server = None
        if sim.state.status not in TERMINAL:
            sim.state.status, sim.state.phase, sim.state.finished_ts = "stopped", "Stopped", time.time()
            if sim.manifest.capacity and isinstance(model, DemoModel):
                model.release_recipe(serve_id, sim.state.finished_ts)
            sim.state.log_tail.append("Removed the container")
        return sim.state.model_copy()

    def _emit(self, node: str, sim: _Sim) -> None:
        if self.on_state:
            self.on_state(node, sim.state.model_copy(deep=True))

    async def _run(self, node: str, sim: _Sim) -> None:
        st, m = sim.state, sim.manifest
        head = st.rank == 0
        for phase, seconds in PHASES if head else PHASES[:-1]:
            st.phase = phase
            st.log_tail.append(phase)
            self._emit(node, sim)
            await asyncio.sleep(seconds)
        st.status, st.phase = "serving", "Serving"
        st.log_tail.append(f"Answering on port {m.port}" if head else "Container is up")
        now = time.time()
        model = self._source(node).model
        if m.capacity and isinstance(model, DemoModel):
            model.reserve_recipe(st.serve_id, now, m.capacity.bytes_per_rank, m.models[0].repo, st.rank)
        if head:
            sim.server = ModelServerSample(
                port=m.port,
                connect_host="127.0.0.1",
                adapter="prometheus",
                software="vLLM",
                prefix="vllm:",
                models=[
                    LoadedModel(
                        name=x.repo,
                        id_shortened=False,
                        context_len=m.capacity.context_tokens if m.capacity else None,
                        served_context_tokens=m.capacity.context_tokens if m.capacity else None,
                    )
                    for x in m.models
                ],
                values={"up": 1.0, "running": 0.0, "waiting": 0.0},
                reports=["gen_tps", "prompt_tps", "running", "waiting"],
                container=f"sparkline-serve-{st.serve_id}-r0",
                started_ts=now,
                scraped_ts=now,
            )
            if m.capacity:
                sim.server.values["mem_bytes"] = m.capacity.bytes_per_rank
                sim.server.reports.append("mem_bytes")
                sim.server.mem_source = "server"
            model.serving.append(sim.server)
        self._emit(node, sim)
