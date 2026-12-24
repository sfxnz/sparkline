"""Serve runner: one recipe at a time per node, run as the docker commands ``common/recipe.plan`` wrote.

``start`` fetches the recipe repository at the requested commit, parses its ``sparkline.toml``, plans this
node's rank and returns the first ``NodeServeState``; the steps then run as an asyncio task. Nothing from the
checkout is ever executed by the agent: it is read (the manifest) and handed to docker (build contexts, and
files mounted read-only).

Truth lives in Docker. Every container carries ``sparkline.serve=<serve id>`` and ``sparkline.node=<node
id>``, and the one that serves also carries the recipe, its rank and its port. The serve this runner reports
is rebuilt from those labels, so a serve outlives the agent that started it, and none is removed at agent
start-up. The benchmark sweep filters on ``sparkline.bench`` and never sees these containers. A serve that
failed stays the node's serve, with its reason, until it is stopped; one that left no container does not
keep the next start out.

State changes are published as {"type":"serve","node_id":..,"serve":NodeServeState}: at once when the status
or the phase changes, at most twice per second otherwise.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import tarfile
import tempfile
import time
from collections import deque
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple

import httpx

from ..common.netutil import is_private
from ..common.recipe import (
    MAX_MANIFEST_BYTES,
    BuildImage,
    Download,
    HostPaths,
    Labels,
    Manifest,
    Ready,
    RecipeError,
    Run,
    Step,
    parse_manifest,
)
from ..common.recipe import plan as plan_steps
from ..common.schema import (
    NodeInfo,
    NodeServeInfo,
    NodeServeState,
    PlannedStep,
    Problem,
    ServeStart,
    ServeStatus,
)
from .bench import probes
from .bench.runner import BenchRunner, Rejected
from .exec import ThrottledPublisher, run_command_lines, shielded_cleanup
from .info import AGENT_VERSION
from .workload import WorkloadCoordinator

log = logging.getLogger(__name__)

GITHUB = "https://codeload.github.com"
CHECKOUT_MAX_BYTES = 200 * 2**20  # of the downloaded archive, and again of what it unpacks to
CHECKOUT_MAX_FILES = 20_000
CHECKOUT_KEEP_S = 86400.0  # an unused checkout is removed after a day
FETCH_TIMEOUT_S = 15.0  # the console waits 30 s for a plan or a start, and a recipe repository is small
LOG_TAIL = 50
PUBLISH_MIN_S = 0.5
STOP_GRACE_S = 60  # what `docker stop` gives the model server before it kills it
SHUTDOWN_TIMEOUT_S = 25.0  # bounded well under systemd's 90 s TimeoutStopSec

# The whole lifecycle. A serve leaves "starting" and "stopping" only through the task that drives it, and
# "serving" and "failed" only under the runner's lock.
_NEXT: dict[ServeStatus, tuple[ServeStatus, ...]] = {
    "starting": ("serving", "failed", "stopping"),
    "serving": ("failed", "stopping"),
    "failed": ("stopping",),
    "stopping": ("stopped", "failed"),
    "stopped": (),
}
_PHASES = {
    "pull": "Pulling image",
    "build": "Building image",
    "download": "Downloading weights",
    "run": "Starting container",
    "ready": "Loading model",
}

_GATED = re.compile(r"gated|restricted|\b40[13]\b", re.IGNORECASE)
# What docker or the model server printed -> (message, fix). The first match wins.
_KNOWN: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(r"pull access denied|manifest unknown|repository does not exist|No such image", re.I),
        "The image is not available to {node}",
        "Check the image in the recipe's sparkline.toml: it must exist and be pullable without a login",
    ),
    (
        re.compile(r"no space left on device", re.I),
        "{node} has no disk space left",
        "Free space on {node} (`docker system df` shows what Docker holds), then start the recipe again",
    ),
    (
        re.compile(r"address already in use", re.I),
        "The recipe's port is already in use on {node}",
        "Stop what listens on it on {node}, then start the recipe again",
    ),
    (
        re.compile(r"could not select device driver|nvidia-container-cli|unknown or invalid runtime", re.I),
        "Docker cannot give the container the GPU on {node}",
        "Check the NVIDIA Container Toolkit on {node}: `docker run --rm --gpus all ubuntu nvidia-smi`",
    ),
    (
        re.compile(r"Cannot connect to the Docker daemon|permission denied while trying to connect", re.I),
        "Docker is not reachable on {node}",
        "Check `systemctl status docker` on {node}, and that its agent was installed with --enable-serving",
    ),
    (
        # 137 is SIGKILL: on a machine with unified memory, almost always the kernel's out-of-memory killer.
        re.compile(r"out of memory|OutOfMemoryError|Cannot allocate memory|Exited \(137\)", re.I),
        "Not enough memory on {node}",
        "Stop other workloads on {node} or serve a smaller model, then start the recipe again",
    ),
)

_LABELS = ("sparkline.serve", "sparkline.serve.recipe", "sparkline.serve.rank", "sparkline.serve.port")
_PS_FORMAT = "\t".join(
    ["{{.Names}}", "{{.State}}", "{{.Status}}", *(f'{{{{.Label "{k}"}}}}' for k in _LABELS)]
)
_RECIPE = re.compile(r"([^/@]+)/([^/@]+)@([0-9a-f]{40})")


class Failed(Exception):
    """A step, the model server or Docker itself failed. The problem is written for the operator."""

    def __init__(self, problem: Problem) -> None:
        super().__init__(problem.message)
        self.problem = problem


class Unremoved(Failed):
    """Docker answered and the serve's containers are still there. Asking again is the operator's call."""


def _phase(status: ServeStatus, step: Step | None, steps: list[Step]) -> str:
    """What the page shows: the step a start is at, else the status."""
    if step is None:
        return status.capitalize()
    text = _PHASES[step.kind]
    if isinstance(step, BuildImage | Download):
        alike = [s for s in steps if s.kind == step.kind]
        text += f" {[s is step for s in alike].index(True) + 1} of {len(alike)}"
    return text


class _Container(NamedTuple):
    """One row of `docker ps` for this node's serve containers."""

    name: str
    state: str  # docker's own: "running", "exited", "created"
    status: str  # "Exited (137) 2 minutes ago"
    serve_id: str
    recipe: str  # "<owner>/<repo>@<sha>". Empty on a download helper, as rank and port are
    rank: str
    port: str

    def serve(self, node_id: str) -> NodeServeState | None:
        """The serve this container is, from its labels. None for a download helper."""
        m = _RECIPE.fullmatch(self.recipe)
        if not (m and self.rank.isdigit() and self.port.isdigit()):
            return None
        return NodeServeState(
            serve_id=self.serve_id,
            owner=m[1],
            repo=m[2],
            sha=m[3],
            node_id=node_id,
            rank=int(self.rank),
            port=int(self.port),
            status="serving",
            phase=_phase("serving", None, []),
        )


@dataclass
class _Serve:
    state: NodeServeState
    steps: list[Step]
    task: asyncio.Task[None] | None = None  # what drives it now: the start and the watch, or the stop
    unremoved: bool = False  # the last stop left its containers: the next stop says so, then tries again
    log_lines: deque[str] = field(default_factory=lambda: deque(maxlen=LOG_TAIL))
    nodes: int | None = None  # known from the manifest at launch, absent in recovered Docker labels


def _private(ip: str) -> bool:
    try:
        return is_private(ip)
    except ValueError:
        return False


def _inside(checkout: Path, rel: str) -> Path:
    """``rel`` of the checkout with symbolic links followed. Refused when it is missing or ends up outside:
    a recipe must not build from, or mount, a file of the host."""
    try:
        real = (checkout / rel).resolve(strict=True)
        if real.is_relative_to(checkout):
            return real
    except (OSError, RuntimeError):  # missing, or a loop of links
        pass
    raise Rejected(
        422,
        Problem(
            message=f"The recipe uses `{rel}`, which is not a file of its repository",
            cause="It is missing there, or it is a symbolic link that leads out of the repository",
            fix="Commit the file or directory itself in the recipe repository",
        ),
    )


class Moved(Exception):
    """The archive of the default branch's head is not the commit that was asked for."""


def _extract(tarball: Path, scratch: Path, dest: Path, sha: str) -> None:
    """Unpack a GitHub archive, which holds one directory, and move that directory to ``dest``. The archive
    names its commit in a header: only ``sha`` is unpacked."""
    with tarfile.open(tarball) as tar:
        members = tar.getmembers()
        if (commit := tar.pax_headers.get("comment")) != sha:
            raise Moved(commit or "not named in the archive")
        if len(members) > CHECKOUT_MAX_FILES:
            raise ValueError(f"the archive holds more than {CHECKOUT_MAX_FILES} files")
        if sum(m.size for m in members) > CHECKOUT_MAX_BYTES:
            raise ValueError(f"the archive unpacks to more than {CHECKOUT_MAX_BYTES // 2**20} MiB")
        tar.extractall(scratch, filter="data")  # refuses absolute paths, "..", devices, links out of scratch
    tops = list(scratch.iterdir())
    if len(tops) != 1 or tops[0].is_symlink() or not tops[0].is_dir():
        raise ValueError("the archive does not hold exactly one directory")
    tops[0].rename(dest)


def _prune(checkouts: Path, keep: set[str]) -> None:
    """Remove the checkouts, and the leftovers of a fetch that never ended, that nothing used for a day.
    ``keep`` names the ones a container on this node was started from: its mounted files are in there."""
    cutoff = time.time() - CHECKOUT_KEEP_S
    for d in checkouts.iterdir():
        with contextlib.suppress(OSError):
            if d.name not in keep and d.stat().st_mtime < cutoff:
                shutil.rmtree(d, ignore_errors=True)


class ServeRunner:
    def __init__(
        self,
        node_id: str,
        info: Callable[[], NodeInfo],
        publish: Callable[[str], None],
        bench: BenchRunner | None,
        *,
        enabled: bool,
        owners: list[str],
        data_dir: str,
        hf_cache: str,
        hf_token: str = "",
        docker: str = "docker",
        github: str = GITHUB,
        kill_grace_s: float = 5.0,
        poll_s: float = 2.0,
        watch_s: float = 5.0,
        shutdown_timeout_s: float = SHUTDOWN_TIMEOUT_S,
        coordinator: WorkloadCoordinator | None = None,
    ) -> None:
        self.node_id = node_id
        self.node_info = info
        self.publish = publish
        self.bench = bench
        self.owners = owners
        # Absolute: docker reads a relative `-v` source as the name of a volume.
        self.root = Path(data_dir, "serve").resolve()
        self.hf_cache = os.path.abspath(hf_cache)
        self.hf_token = hf_token
        self.docker = docker  # the CLI every command runs with; tests swap in a fake
        self.github = github
        self.kill_grace_s = kill_grace_s
        self.poll_s = poll_s  # while the model loads
        self.watch_s = watch_s  # while it serves
        self.shutdown_timeout_s = shutdown_timeout_s
        self._off = (
            None
            if enabled
            else Problem(
                message=f"Serving recipes is off on {node_id}",
                cause="Its agent was installed without --enable-serving",
                fix=f"On {node_id}, run the installer again with --enable-serving (and --enable-benchmarks, "
                "if it runs benchmarks): sudo ./install.sh agent --enable-serving",
            )
        )
        self._coordinator = (
            coordinator or getattr(bench, "_coordinator", None) or WorkloadCoordinator(node_id)
        )
        self._lock = asyncio.Lock()  # one start, plan, stop or look at Docker at a time
        self._serve: _Serve | None = None
        self._stopped_pending: deque[str] = deque(maxlen=40)
        self._pub = ThrottledPublisher[_Serve](
            self._publish_serve, min_interval_s=PUBLISH_MIN_S, label="serve state"
        )

    def bind_coordinator(self, coordinator: WorkloadCoordinator) -> None:
        self._coordinator = coordinator
        self._sync_coordinator()

    def _sync_coordinator(self) -> None:
        serve = self._serve
        if serve is None or serve.state.status == "stopped":
            self._coordinator.set_serve_state("idle")
            return
        st = serve.state
        phase = st.status
        assert phase != "stopped"
        self._coordinator.set_serve_state(
            phase,
            owner=st.owner,
            repo=st.repo,
            serve_id=st.serve_id,
            step_phase=st.phase,
            port=st.port,
            nodes=serve.nodes,
        )

    # -- what the routes call --------------------------------------------------------------------------
    @property
    def current(self) -> NodeServeState | None:
        """The serve on this node as last seen, without asking Docker."""
        return self._serve.state if self._serve else None

    def _hf_cache_free(self) -> int | None:
        if self._hf_owner():
            with contextlib.suppress(OSError):
                return shutil.disk_usage(self.hf_cache).free
        return None

    async def info(self, port: int | None) -> NodeServeInfo:
        enabled, free = self._off, None
        if enabled is None:
            try:
                async with self._lock:
                    await self._refresh()
            except Failed as e:
                enabled = e.problem
            free = await asyncio.to_thread(self._hf_cache_free)
        return NodeServeInfo(
            enabled=enabled,
            owners=self.owners,
            hf_cache=self.hf_cache,
            hf_cache_free_bytes=free,
            hf_token=bool(self.hf_token),
            current=self._serve.state.model_copy(deep=True) if self._serve else None,
            port_in_use=None if port is None else await asyncio.to_thread(probes.port_listening, port),
        )

    async def plan(self, req: ServeStart) -> list[PlannedStep]:
        """What ``start`` would run on this node. Fetches and reads the recipe, runs nothing."""
        self._check(req)
        async with self._lock:
            _, steps = await self._prepare(req)
        return [PlannedStep(kind=s.kind, argv=s.argv) for s in steps]

    async def start(self, req: ServeStart) -> NodeServeState:
        self._check(req)
        async with self._lock:
            prev_serve = self._serve
            busy = await self._coordinator.reserve_serve_start(req.owner, req.repo, req.serve_id)
            if busy is not None:
                raise Rejected(409, busy)
            committed = False
            try:
                containers = await self._look()
                # A failed serve that left nothing on the node gives way to the next one.
                if self._serve is not None and (self._serve.state.status != "failed" or containers):
                    st = self._serve.state
                    raise Rejected(
                        409,
                        Problem(
                            message=f"{self.node_id} already serves a recipe",
                            cause=f"{st.owner}/{st.repo} (serve {st.serve_id}) is {st.status}",
                            fix="Stop it on the Recipes page, then start this one",
                        ),
                    )
                if containers:
                    names = " ".join(c.name for c in containers)
                    raise Rejected(
                        409,
                        Problem(
                            message=f"A container of an earlier serve is still on {self.node_id}",
                            cause=f"Docker lists {names}",
                            fix=f"Run `docker rm -f {names}` on {self.node_id}, then start the recipe again",
                        ),
                    )
                manifest, steps = await self._prepare(req)
                if req.serve_id in self._stopped_pending:
                    return NodeServeState(
                        serve_id=req.serve_id,
                        owner=req.owner,
                        repo=req.repo,
                        sha=req.sha,
                        node_id=self.node_id,
                        rank=req.facts.rank,
                        port=manifest.port,
                        status="stopped",
                        phase=_phase("stopped", None, []),
                        finished_ts=time.time(),
                    )
                state = NodeServeState(
                    serve_id=req.serve_id,
                    owner=req.owner,
                    repo=req.repo,
                    sha=req.sha,
                    node_id=self.node_id,
                    rank=req.facts.rank,
                    port=manifest.port,
                    status="starting",
                    phase=_phase("starting", steps[0], steps),
                    started_ts=time.time(),
                )
                serve = self._serve = _Serve(state, steps, nodes=manifest.nodes)
                self._sync_coordinator()
                committed = True
                serve.task = asyncio.create_task(self._drive(serve))
                return state.model_copy(deep=True)
            finally:
                if not committed:
                    if self._serve is not None and self._serve is prev_serve:
                        self._sync_coordinator()
                    else:
                        self._coordinator.release_serve_reservation(req.serve_id)

    async def stop(self, serve_id: str) -> NodeServeState:
        """Stop the serve with that id: cancel its start, then stop and remove its containers on this node.
        Returns at once. Stopping twice, or an id this node has nothing of, ends in "stopped"."""
        if self._off:
            raise Rejected(501, self._off)
        if serve_id not in self._stopped_pending:
            self._stopped_pending.append(serve_id)
        async with self._lock:
            await self._look()
            serve = self._serve
            if serve is None or serve.state.serve_id != serve_id:
                try:
                    await self._take_down(serve_id)  # whatever else carries the id goes all the same
                except Unremoved as e:
                    raise Rejected(500, e.problem) from None
                except Failed as e:
                    raise Rejected(503, e.problem) from None
                return NodeServeState(
                    serve_id=serve_id,
                    owner="",
                    repo="",
                    sha="",
                    node_id=self.node_id,
                    rank=0,
                    port=0,
                    status="stopped",
                    phase=_phase("stopped", None, []),
                )
            # A caller that repeats the stop until it ends must see that the last one failed.
            answer = serve.state.model_copy(deep=True) if serve.unremoved else None
            if serve.state.status != "stopping":
                driver = serve.task
                serve.unremoved = False
                self._to(serve, "stopping")
                if driver is not None:
                    driver.cancel()  # once only: a second one would land in its cleanup
                serve.task = asyncio.create_task(self._stop(serve, driver))
            return answer or serve.state.model_copy(deep=True)

    async def resume(self) -> None:
        """At agent start-up: find the serve an earlier agent process left on this node. Removes nothing."""
        if self._off is None:
            with contextlib.suppress(Failed):
                async with self._lock:
                    await self._refresh()

    async def shutdown(self) -> None:
        """A start in progress is stopped, so that no half-started serve is left. A serve stays up.

        Bounded by ``shutdown_timeout_s`` so a slow Docker daemon never pushes agent shutdown past systemd's
        TimeoutStopSec.
        """
        deadline = time.monotonic() + self.shutdown_timeout_s
        serve = self._serve
        if serve is not None and serve.state.status == "starting":
            with contextlib.suppress(Rejected, TimeoutError):
                await asyncio.wait_for(
                    self.stop(serve.state.serve_id), timeout=max(0.05, deadline - time.monotonic())
                )
        serve = self._serve
        if serve is not None and serve.task is not None:
            if serve.state.status != "stopping":
                serve.task.cancel()
            remaining = max(0.05, deadline - time.monotonic())
            _, pending = await asyncio.wait({serve.task}, timeout=remaining)
            if pending:
                log.warning("serve shutdown timed out after %.1f s; cancelling task", self.shutdown_timeout_s)
                serve.task.cancel()
                await asyncio.wait({serve.task}, timeout=min(2.0, max(0.05, self.shutdown_timeout_s)))
        self._pub.cancel()

    # -- before a start: refusals, the checkout, the plan ----------------------------------------------
    def _check(self, req: ServeStart) -> None:
        """Refuse what needs no look at the recipe: serving is off, or the owner or the node facts are not
        ones this node accepts."""
        if self._off:
            raise Rejected(501, self._off)
        if req.owner.lower() not in (o.lower() for o in self.owners):
            raise Rejected(
                422,
                Problem(
                    message=f"{self.node_id} does not run recipes of {req.owner}",
                    cause=f"`serve_owners` in its agent.toml lists {', '.join(self.owners) or 'nobody'}",
                    fix=f'Add "{req.owner}" to `serve_owners` in agent.toml on {self.node_id} and restart '
                    "sparkline-agent, if you trust every recipe that account publishes",
                ),
            )
        facts, refused = req.facts, None
        for key in ("head_ip", "node_ip"):
            ip = getattr(facts, key)
            if ip is not None and not _private(ip):
                refused = f"{key} {ip[:80]!r} is not a private IP address"
        if facts.iface is not None and facts.iface not in {n.name for n in self.node_info().net}:
            refused = f"{self.node_id} has no network interface named {facts.iface[:80]!r}"
        if refused is not None:
            raise Rejected(
                422,
                Problem(
                    message="The start request does not fit this node",
                    cause=refused,
                    fix="Start the recipe from the Recipes page, which sends each node its own interconnect",
                ),
            )

    async def _prepare(self, req: ServeStart) -> tuple[Manifest, list[Step]]:
        """The recipe's manifest at the requested commit, fetched if it is not here yet, and this node's
        steps for it."""
        checkout = await self._checkout(req)

        def _read_and_plan() -> tuple[Manifest, list[Step]]:
            paths = HostPaths(
                hf_cache=self.hf_cache,
                cache=str(self.root / "cache" / req.repo),
                checkout=str(checkout),
                hf_cache_owner=self._hf_owner(),
            )
            labels = Labels(
                serve_id=req.serve_id, node_id=self.node_id, owner=req.owner, repo=req.repo, sha=req.sha
            )
            try:
                with open(_inside(checkout, "sparkline.toml"), "rb") as f:
                    raw = f.read(MAX_MANIFEST_BYTES + 1)
                if hashlib.sha256(raw).hexdigest() != req.manifest_sha256:
                    raise Rejected(
                        409,
                        Problem(
                            message=f"{self.node_id} got a different sparkline.toml than the console checked",
                            cause="GitHub rewrites a file in an archive when `.gitattributes` marks it "
                            "`export-subst`, so the archive does not hold the file of the commit",
                            fix="Remove that attribute from the recipe repository and push",
                        ),
                    )
                m = parse_manifest(raw)
                steps = plan_steps(m, req.facts, paths, labels, bool(self.hf_token))
            except RecipeError as e:
                raise Rejected(422, e.problem) from None
            except OSError as e:
                raise Rejected(
                    422,
                    Problem(
                        message="sparkline.toml cannot be read",
                        cause=str(e),
                        fix="Make it a regular file at the root of the recipe repository",
                    ),
                ) from None
            used = [f.src for f in m.container.files]
            used += [path for b in m.image.build for path in (b.dockerfile, b.context)]
            for rel in used:
                _inside(checkout, rel)
            return m, steps

        return await asyncio.to_thread(_read_and_plan)

    def _hf_owner(self) -> str | None:
        """Who owns the Hugging Face cache, so a download leaves its files theirs. None when the agent
        cannot see the directory, such as an operator's cache under a private home: Docker mounts it all the
        same, and the download then runs as the image's own user, as the model server does."""
        try:
            os.makedirs(self.hf_cache, exist_ok=True)
            hf = os.stat(self.hf_cache)
        except OSError:
            return None
        return f"{hf.st_uid}:{hf.st_gid}"

    async def _checkout(self, req: ServeStart) -> Path:
        """The recipe repository at the requested commit. It is unpacked beside its place and renamed into
        it, so a directory with a checkout's name is always a whole one, and is reused."""
        checkouts = self.root / "checkouts"
        dest = checkouts / f"{req.repo}-{req.sha}"

        def _reuse_if_present() -> bool:
            if dest.is_dir():
                os.utime(dest)  # in use: it outlives the checkouts that are not
                return True
            checkouts.mkdir(parents=True, exist_ok=True)
            return False

        if await asyncio.to_thread(_reuse_if_present):
            return dest
        with contextlib.suppress(Failed):  # Docker did not answer: what is in use is unknown, remove nothing
            held = {f"{m[2]}-{m[3]}" for c in await self._ps() if (m := _RECIPE.fullmatch(c.recipe))}
            await asyncio.to_thread(_prune, checkouts, held | {dest.name})
        tmp = Path(await asyncio.to_thread(tempfile.mkdtemp, dir=checkouts, prefix=".fetch-"))
        try:
            await self._download(req, tmp / "repo.tar.gz")
            try:
                await asyncio.to_thread(_extract, tmp / "repo.tar.gz", tmp / "tree", dest, req.sha)
            except Moved as e:
                raise Rejected(
                    409,
                    Problem(
                        message=f"{req.owner}/{req.repo} is not at commit {req.sha[:12]}",
                        cause=f"A node runs only the head of a recipe's default branch, and that is {e}",
                        fix="Refresh the Recipes page and start the recipe again",
                    ),
                ) from None
            except (tarfile.TarError, OSError, ValueError) as e:
                if not await asyncio.to_thread(dest.is_dir):  # else another request fetched the same commit
                    raise Rejected(
                        422,
                        Problem(
                            message=f"The archive of {req.owner}/{req.repo} was refused",
                            cause=str(e),
                            fix="Remove from the recipe repository what cannot be unpacked safely, such as a "
                            "symbolic link that leads out of it, and push",
                        ),
                    ) from None
        finally:
            await asyncio.to_thread(shutil.rmtree, tmp, True)
        return dest

    async def _download(self, req: ServeStart, to: Path) -> None:
        # The head of the default branch, never a commit by name: GitHub also serves, under a repository's
        # name, commits that only a fork or a pull request holds. _extract checks which commit arrived.
        url = f"{self.github}/{req.owner}/{req.repo}/tar.gz/HEAD"

        def unfetched(cause: str) -> Rejected:
            return Rejected(
                502,
                Problem(
                    message=f"{self.node_id} cannot fetch {req.owner}/{req.repo} from GitHub",
                    cause=cause,
                    fix=f"Refresh the Recipes page and start again. If it repeats, check that "
                    f"{self.node_id} reaches {httpx.URL(url).host}",
                ),
            )

        try:
            # No redirect is followed, and trust_env=False keeps a proxy or a .netrc login out of the request.
            async with (
                asyncio.timeout(FETCH_TIMEOUT_S),
                httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=FETCH_TIMEOUT_S) as http,
                http.stream("GET", url, headers={"User-Agent": f"sparkline/{AGENT_VERSION}"}) as r,
            ):
                if r.status_code != 200:
                    raise unfetched(f"HTTP {r.status_code} for {url}")
                size = 0
                f = await asyncio.to_thread(open, to, "wb")
                try:
                    async for chunk in r.aiter_bytes():
                        size += len(chunk)
                        if size > CHECKOUT_MAX_BYTES:
                            raise Rejected(
                                422,
                                Problem(
                                    message=f"The archive of {req.owner}/{req.repo} is too large",
                                    cause=f"It is over {CHECKOUT_MAX_BYTES // 2**20} MiB",
                                    fix="Keep weights and other large files out of the recipe repository",
                                ),
                            )
                        await asyncio.to_thread(f.write, chunk)
                finally:
                    await asyncio.to_thread(f.close)
        except (TimeoutError, httpx.TimeoutException):
            raise unfetched(f"{url} did not arrive within {FETCH_TIMEOUT_S:.0f} s") from None
        except httpx.HTTPError as e:
            raise unfetched(f"{url}: {e or type(e).__name__}") from None

    # -- the lifecycle ---------------------------------------------------------------------------------
    def _to(
        self, serve: _Serve, status: ServeStatus, *, step: Step | None = None, error: Problem | None = None
    ) -> None:
        """The one place a serve's status and phase change."""
        st = serve.state
        if status != st.status and status not in _NEXT[st.status]:
            raise RuntimeError(f"serve {st.serve_id} cannot go from {st.status} to {status}")
        st.status, st.error = status, error
        st.phase = _phase(status, step, serve.steps)
        if status in ("stopped", "failed"):
            st.finished_ts = time.time()
        if serve is self._serve:
            self._sync_coordinator()
        self._changed(serve, immediate=True)

    async def _drive(self, serve: _Serve) -> None:
        """A start, step by step, then the watch. A start that fails or is cancelled removes every container
        it created."""
        st = serve.state
        try:
            for step in serve.steps:
                self._to(serve, "starting", step=step)
                await self._run(serve, step)
        except BaseException as e:
            await self._settle(self._remove(st.serve_id))
            if not isinstance(e, Exception):  # cancelled: stop() made it "stopping" and goes on from here
                raise
            if isinstance(e, Failed):
                problem = e.problem
            else:
                log.exception("serve %s crashed", st.serve_id)
                problem = Problem(
                    message=f"Starting the recipe crashed on {self.node_id}",
                    cause=f"{type(e).__name__}: {e}",
                    fix="This is a bug in the agent. `journalctl -u sparkline-agent` has the details",
                )
            self._to(serve, "failed", error=problem)  # and it stays the node's serve until it is stopped
            return
        self._to(serve, "serving")
        await self._watch(serve)

    async def _run(self, serve: _Serve, step: Step) -> None:
        st = serve.state
        if isinstance(step, Ready):
            return await self._ready(serve, step)
        if isinstance(step, BuildImage):
            await self._may_tag(st, step.tag)
        if isinstance(step, Run) and st.rank == 0 and await asyncio.to_thread(probes.port_listening, st.port):
            raise Failed(
                Problem(
                    message=f"Port {st.port} is already in use on {self.node_id}",
                    cause="Something listens on it, and the recipe's API answers there",
                    fix=f"Stop what listens on port {st.port} on {self.node_id}, then start the recipe again",
                )
            )

        def note(line: str) -> None:
            serve.log_lines.append(line)
            st.log_tail = list(serve.log_lines)
            self._changed(serve)

        rc, lines = await self._exec(step.argv, note=note, token=isinstance(step, Download | Run))
        if rc != 0:
            raise Failed(
                self._problem(
                    f"{st.phase} failed on {self.node_id}",
                    f"docker exited with code {rc}",
                    lines,
                    gated=step.repo if isinstance(step, Download) else None,
                )
            )

    async def _may_tag(self, st: NodeServeState, tag: str) -> None:
        """Refuse a build whose tag belongs to an image this recipe did not build."""
        label = '{{index .Config.Labels "sparkline.serve.recipe"}}'
        rc, lines = await self._exec(["docker", "image", "inspect", "--format", label, tag], timeout=30)
        if rc != 0:
            if "No such image" in "\n".join(lines):
                return
            raise Failed(
                self._problem(f"{st.phase} failed on {self.node_id}", f"docker exited with code {rc}", lines)
            )
        if not "".join(lines).startswith(f"{st.owner}/{st.repo}@"):
            raise Failed(
                Problem(
                    message=f"The image tag {tag} is already taken on {self.node_id}",
                    cause=f"An image with that tag is there, and Sparkline did not build it from {st.owner}/"
                    f"{st.repo}",
                    fix=f"Choose another `tag` in the recipe's sparkline.toml, or remove the image on "
                    f"{self.node_id} with `docker rmi {tag}`",
                )
            )

    async def _ready(self, serve: _Serve, step: Ready) -> None:
        """Wait until the API answers. Fails when the container exits first, or after the recipe's timeout."""
        st = serve.state
        url = f"http://127.0.0.1:{step.port}{step.path}"
        try:
            async with asyncio.timeout(step.timeout_s), httpx.AsyncClient(trust_env=False, timeout=5) as http:
                while True:
                    c = next((c for c in await self._ps(st.serve_id) if c.rank), None)
                    if c is not None:
                        await self._tail(serve, c.name)
                    if c is None or c.state != "running":
                        raise Failed(self._exited(c, st.log_tail, "while loading "))
                    with contextlib.suppress(httpx.HTTPError):
                        if (await http.get(url)).status_code == 200:
                            return
                    await asyncio.sleep(self.poll_s)
        except TimeoutError:
            raise Failed(
                Problem(
                    message=f"The model did not load in time on {self.node_id}",
                    cause=f"{url} did not answer 200 within {step.timeout_s // 60} min",
                    fix="See the log tail. If the model only needs longer, raise `start_timeout_min` in the "
                    "recipe's sparkline.toml",
                )
            ) from None

    async def _loading(self, st: NodeServeState) -> Ready | None:
        """The wait a head container found running still needs: its API does not answer yet. None when it
        answers, on a worker rank, and when the recipe's checkout is gone, so nothing says where to ask."""
        if st.rank != 0:
            return None

        def _read_manifest() -> Manifest | None:
            try:
                with open(self.root / "checkouts" / f"{st.repo}-{st.sha}" / "sparkline.toml", "rb") as f:
                    return parse_manifest(f.read(MAX_MANIFEST_BYTES + 1))
            except (OSError, RecipeError):
                return None

        m = await asyncio.to_thread(_read_manifest)
        if m is None:
            return None
        step = Ready(port=m.port, path=m.ready_path, timeout_s=m.start_timeout_min * 60)
        with contextlib.suppress(httpx.HTTPError):
            async with httpx.AsyncClient(trust_env=False, timeout=5) as http:
                if (await http.get(f"http://127.0.0.1:{step.port}{step.path}")).status_code == 200:
                    return None
        return step

    async def _watch(self, serve: _Serve) -> None:
        """While it serves, notice its container exiting or going away."""
        while serve.state.status == "serving":
            await asyncio.sleep(self.watch_s)
            with contextlib.suppress(Failed):  # Docker did not answer: nothing is known, ask again
                async with self._lock:
                    await self._refresh()

    async def _stop(self, serve: _Serve, driver: asyncio.Task[None] | None) -> None:
        if driver is not None:
            await asyncio.wait({driver})  # a cancelled start first removes what it created
        try:
            await self._take_down(serve.state.serve_id)
        except Failed as e:
            serve.unremoved = isinstance(e, Unremoved)
            self._to(serve, "failed", error=e.problem)
            return
        self._to(serve, "stopped")
        self._serve = None
        self._sync_coordinator()

    async def _settle(self, cleanup: Coroutine[Any, Any, None]) -> None:
        """Run a cleanup to its end even when this task is cancelled repeatedly meanwhile."""
        await shielded_cleanup(cleanup, "serve cleanup")

    # -- Docker ----------------------------------------------------------------------------------------
    async def _look(self) -> list[_Container]:
        try:
            return await self._refresh()
        except Failed as e:
            raise Rejected(503, e.problem) from None

    async def _refresh(self) -> list[_Container]:
        """Bring the serve this runner holds in line with Docker, and return this node's serve containers.
        Called under the lock. A start or a stop in progress is left to its task."""
        serve = self._serve
        if serve is not None and serve.state.status in ("starting", "stopping"):
            return []
        containers = await self._ps()
        found = next(((c, st) for c in containers if (st := c.serve(self.node_id)) is not None), None)
        if found is None or (serve is not None and found[1].serve_id != serve.state.serve_id):
            if serve is not None and serve.state.status == "serving":
                self._to(serve, "failed", error=self._exited(None, []))
            serve = None
        if found is None:
            return containers  # a failed serve stays, so that its reason can be read until it is stopped
        c, state = found
        if serve is None:
            serve = self._serve = _Serve(state, [])
            if c.state == "running":
                loading = await self._loading(state)
                if loading is not None:  # the agent went away while the model loaded: wait for it again
                    serve.steps = [loading]
                    state.status, state.phase = "starting", _phase("starting", loading, serve.steps)
                serve.task = asyncio.create_task(self._drive(serve) if loading else self._watch(serve))
                self._sync_coordinator()
                self._changed(serve, immediate=True)
            else:
                self._sync_coordinator()
        if serve.state.status == "serving" and c.state != "running":
            await self._tail(serve, c.name)
            self._to(serve, "failed", error=self._exited(c, serve.state.log_tail))
        return containers

    async def _ps(self, serve_id: str | None = None) -> list[_Container]:
        """This node's serve containers (all, or one serve's), in any state."""
        label = f"sparkline.serve={serve_id}" if serve_id else "sparkline.serve"
        argv = ["docker", "ps", "-a", "--filter", f"label={label}"]
        argv += ["--filter", f"label=sparkline.node={self.node_id}", "--format", _PS_FORMAT]
        rc, lines = await self._exec(argv, timeout=10)
        if rc != 0:
            raise Failed(
                Problem(
                    message=f"Docker is not reachable on {self.node_id}",
                    cause=lines[-1].strip()[:300] if lines else f"docker ps exited with code {rc}",
                    fix=f"Check `systemctl status docker` on {self.node_id}, and that its agent was "
                    "installed with --enable-serving, which puts it in the docker group",
                )
            )
        rows = (line.split("\t") for line in lines)
        return [_Container(*row) for row in rows if len(row) == len(_Container._fields)]

    async def _tail(self, serve: _Serve, name: str) -> None:
        rc, lines = await self._exec(["docker", "logs", "--tail", str(LOG_TAIL), name], timeout=30)
        tail = lines[-LOG_TAIL:]
        if rc == 0 and tail != serve.state.log_tail:
            serve.log_lines = deque(tail, maxlen=LOG_TAIL)
            serve.state.log_tail = list(serve.log_lines)
            self._changed(serve)

    async def _remove(self, serve_id: str) -> None:
        """Remove what a start created. Never raises."""
        with contextlib.suppress(Failed):
            names = [c.name for c in await self._ps(serve_id)]
            if names:
                await self._exec(["docker", "rm", "-f", *names], timeout=60)

    async def _take_down(self, serve_id: str) -> None:
        names = [c.name for c in await self._ps(serve_id)]
        if not names:
            return
        await self._exec(["docker", "stop", "-t", str(STOP_GRACE_S), *names], timeout=STOP_GRACE_S + 30)
        await self._exec(["docker", "rm", "-f", *names], timeout=60)
        left = " ".join(c.name for c in await self._ps(serve_id))
        if left:
            raise Unremoved(
                Problem(
                    message=f"The model server could not be removed on {self.node_id}",
                    cause=f"Docker still lists {left}",
                    fix=f"Run `docker rm -f {left}` on {self.node_id}",
                )
            )

    async def _exec(
        self,
        argv: list[str],
        *,
        note: Callable[[str], None] | None = None,
        token: bool = False,
        timeout: float | None = None,
    ) -> tuple[int, list[str]]:
        """Run one docker command (never through a shell) in its own session, with the configured CLI in
        place of argv[0]. Returns (exit code, output lines); cancellation terminates the process group.

        The Hugging Face token goes into the environment of the commands that hand it to a container, and
        nowhere else: it is masked in whatever any command prints."""
        env = {**os.environ, "HF_TOKEN": self.hf_token} if token and self.hf_token else None
        lines: deque[str] = deque(maxlen=200)

        def take(raw: bytes) -> None:
            line = raw.decode(errors="replace")
            if self.hf_token:
                line = line.replace(self.hf_token, "***")
            line = line[:500]
            if line.strip():
                lines.append(line)
                if note is not None:
                    note(line)

        try:
            rc, timed_out, _ = await run_command_lines(
                [self.docker, *argv[1:]],
                on_line=take,
                timeout=timeout,
                kill_grace_s=self.kill_grace_s,
                env=env,
            )
        except OSError as e:
            return 127, [str(e)]
        if timed_out:
            return 124, [*lines, f"docker did not answer within {timeout:.0f} s"]
        return rc, list(lines)

    # -- problems --------------------------------------------------------------------------------------
    def _exited(self, c: _Container | None, lines: list[str], when: str = "") -> Problem:
        if c is None:
            return Problem(
                message=f"The model server's container is gone from {self.node_id}",
                cause="It was removed outside Sparkline",
                fix="Start the recipe again from the Recipes page",
            )
        return self._problem(f"The model server exited {when}on {self.node_id}", c.status, lines)

    def _problem(self, message: str, how: str, lines: list[str], gated: str | None = None) -> Problem:
        """Why a docker command or the model server ended, as something a person can act on."""
        node = self.node_id
        last = lines[-1].strip()[:300] if lines else "no output"
        text = "\n".join([*lines[-40:], how])
        if gated and _GATED.search(text):
            return Problem(
                message=f"{gated} is gated on Hugging Face",
                cause=last,
                fix=f"Accept its licence on https://huggingface.co/{gated} and set `hf_token` in agent.toml "
                f"on {node} to a token of that account, then restart sparkline-agent",
            )
        for pattern, known, fix in _KNOWN:
            if pattern.search(text):
                return Problem(
                    message=known.format(node=node), cause=f"{how}: {last}", fix=fix.format(node=node)
                )
        return Problem(
            message=message,
            cause=f"{how}: {last}",
            fix=f"See the log tail. `journalctl -u sparkline-agent` on {node} has more",
        )

    # -- publishing ------------------------------------------------------------------------------------
    def _changed(self, serve: _Serve, immediate: bool = False) -> None:
        self._pub.schedule(serve, immediate=immediate)

    def _publish_serve(self, serve: _Serve) -> None:
        msg = (
            f'{{"type":"serve","node_id":{json.dumps(self.node_id)},"serve":{serve.state.model_dump_json()}}}'
        )
        self.publish(msg)
