"""Model servers listening on this node: which are up, what they serve, how fast and how backed up.

Two actors, each the only writer of one slot, so there is no lock:

- the poller thread owns every tracked server and all network IO, and publishes ``_snapshot``;
- the tick thread publishes ``_hints`` (which process holds which port) from the process list.

Both values are replaced whole and never mutated, so ``collect()`` reads a finished round and never waits
on a model server.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import os
import re
import threading
import time
import traceback
from collections import Counter
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from enum import StrEnum
from typing import Any, Protocol

from ...bench.payloads.llm_common import served_context_tokens
from ...common.metrics import LLM_MAX_AGE_S
from ...common.schema import LoadedModel, ModelServerSample, ProcSample, ServerState, Unsupported
from ..bench.specs import check_base_url
from ..config import Target
from ..docker_client import DOCKER_TTL_S
from ..sources import HTTP_MAX_BYTES, HTTP_TIMEOUT_S, Http, HttpReply, NotHttp, Sources
from . import Caps
from .llm_find import (
    NO_HINTS,
    Hints,
    Listener,
    ProcHint,
    candidates,
    hints_from_procs,
    parse_proc_net_tcp,
    published_ports,
)
from .procs import ProcsCollector
from .prom import (
    INFO_GAUGES,
    KNOWN_NAMESPACES,
    SLEEP_GAUGES,
    START_GAUGE,
    Series,
    Window,
    parse_exposition_fast,
    pick_namespace,
    reduce_scrape,
)

log = logging.getLogger(__name__)

POLL_EVERY_S = 2.0
FIND_EVERY_S = 5.0
FORGET_AFTER_S = 600.0
MODELS_REFRESH_S = 60.0
IDENTIFY_TIMEOUTS_BEFORE_REJECT = 3
IDENTIFY_BACKOFF_BASE_S = 60.0
IDENTIFY_BACKOFF_MAX_S = 300.0
CLOSE_JOIN_S = 0.5
POLL_WORKERS = 4
MODELS_MAX = 32
TEXT_MAX = 128

TRT_OWNERS = ("tensorrt", "trtllm")
PROMETHEUS_OWNERS = {"vllm": "vLLM", "sglang": "SGLang", "llamacpp": "llama.cpp", "nvidia": "NIM"}
NO_METRICS = {
    "SGLang": "SGLang serves metrics only when started with --enable-metrics",
    "llama.cpp": "llama.cpp serves metrics only when started with --metrics",
    "TensorRT-LLM": "TensorRT-LLM serves Prometheus metrics only with return_perf_metrics",
}
REFUSED = (401, 403)
# Completes "Its model list ..." or "Port N ...", keyed by whether the agent sent a key.
KEY_FIX = {
    False: "wants an API key. Set api_key under [[model_servers]] in agent.toml",
    True: "refused the API key it was sent. Correct api_key under [[model_servers]] in agent.toml",
}
HEALTH_PATH = "/health"
UP_STATES: tuple[ServerState, ...] = ("ready", "sleeping")


_BARE_METRIC_PREFIXES: tuple[str, ...] = (*INFO_GAUGES, START_GAUGE, *SLEEP_GAUGES)
_LLM_METRIC_PREFIXES: tuple[str, ...] = (*KNOWN_NAMESPACES, *_BARE_METRIC_PREFIXES)


@dataclass(frozen=True)
class Identity:
    software: str | None
    models: tuple[LoadedModel, ...]
    metrics_path: str | None
    problem: str | None
    verified_vllm_limit: bool = False  # last model listing had one exact ID with an explicit max_model_len
    namespace: str | None = None


@dataclass(frozen=True)
class Unread:
    """What a socket answered in place of a model server. Shown for a port under [[model_servers]] and
    for a port that held a model server before, which are the ports that have a card."""

    state: ServerState = "down"
    why: str | None = "did not answer as a model server"  # completes "Port N ..."
    settled: bool = True  # False: the answer can change, so the socket is asked again

    def shown(self, port: int) -> dict[str, Any]:
        problem = f"Port {port} {self.why}" if self.why else None
        return {"state": self.state, "values": {"up": 0.0}, "connect_host": None, "problem": problem}


NOT_A_MODEL_SERVER = Unread()
NOT_LISTENING = Unread(why="is not listening")
LOADING = Unread("loading", None, settled=False)


class Adapter(Protocol):
    name: str
    default_ports: frozenset[int]

    def identify(
        self, http: Http, at: Listener, hint: ProcHint | None, auth: Mapping[str, str]
    ) -> Identity | Unread:
        """Asked about a listening socket until an answer settles it. Raises what ``http`` raises."""
        ...

    def poll(
        self, http: Http, at: Listener, ident: Identity, window: Window, auth: Mapping[str, str], now: float
    ) -> ModelServerSample:
        """One poll, ``now`` in monotonic seconds. Raises OSError when the server does not answer."""
        ...


def _url(at: Listener, path: str) -> str:
    host = f"[{at.connect_host}]" if ":" in at.connect_host else at.connect_host
    return f"http://{host}:{at.port}{path}"


def _benchmark_host(at: Listener) -> str | None:
    # Listeners carry numeric IPs from /proc. Keep IPv6 and LAN-only binds intact and use the
    # same address and port policy as the subsequent benchmark.
    try:
        ipaddress.ip_address(at.connect_host)
        check_base_url(_url(at, ""))
    except ValueError:
        return None
    return at.connect_host


def _clean(text: object, drop: str = r"[^\x20-\x7e]") -> str:
    return re.sub(drop, "", str(text))[:TEXT_MAX]


def _listed(reply: HttpReply) -> tuple[str, tuple[LoadedModel, ...], bool] | None:
    try:
        data = json.loads(reply.body)["data"]
        entries = [m for m in data if isinstance(m["id"], str)]
    except (ValueError, TypeError, KeyError):
        return None
    models = []
    ids = Counter(m["id"] for m in entries)
    for m in entries[:MODELS_MAX]:
        meta = m.get("meta") if isinstance(m.get("meta"), dict) else {}
        served = served_context_tokens(m) if ids[m["id"]] == 1 else None
        # A llama.cpp router can report the training length in context_length alongside
        # a much smaller running slot. Keep generic lengths as display hints only.
        sizes = (m.get("context_length"), meta.get("n_ctx_train"))
        context = served or next((v for v in sizes if type(v) is int and 0 < v < 2**53), None)
        name = m["id"].rstrip("/")
        name = os.path.basename(name) if name.startswith(("/", ".", "~")) else name
        display = _clean(name)
        models.append(
            LoadedModel(
                name=display,
                id_shortened=display != m["id"],
                context_len=context,
                served_context_tokens=served,
            )
        )
    raw_owner = entries[0].get("owned_by") if entries else None
    owner = _clean(raw_owner or "", r"[^A-Za-z0-9_.-]")[:32]
    verified = (
        isinstance(raw_owner, str)
        and raw_owner.lower() == "vllm"
        and len(reply.body) < HTTP_MAX_BYTES
        and len(data) == 1
        and bool(models[0].name.strip())
        and models[0].id_shortened is False
        and type(entries[0].get("max_model_len")) is int
        and entries[0]["max_model_len"] == models[0].served_context_tokens
    )
    return owner, tuple(models), verified


def _series(
    reply: HttpReply, prefixes: Sequence[str] | None = _LLM_METRIC_PREFIXES
) -> dict[str, list[Series]]:
    return parse_exposition_fast(reply.body, prefixes) if reply.status == 200 else {}


def _vllm_cache_tokens(series: dict[str, list[Series]], model: LoadedModel) -> int | None:
    """vLLM reports group-aware capacity at max_model_len. Never multiply raw blocks or sum engines.

    The info gauge is labelled by engine alone. Match it to the model's ordinary metrics in this
    scrape and check the same full-window calculation vLLM uses when publishing the token count.
    """
    limit = model.served_context_tokens
    info = series.get("vllm:cache_config_info", ())
    if not limit or len(info) != 1 or info[0].value != 1:
        return None
    labels = dict(info[0].labels)
    if len(labels) != len(info[0].labels) or labels.get("engine") != "0":
        return None
    tokens = labels.get("kv_cache_size_tokens", "")
    concurrency = labels.get("kv_cache_max_concurrency", "")
    if not re.fullmatch(r"[1-9][0-9]{0,15}", tokens) or not re.fullmatch(
        r"[1-9][0-9]{0,15}(?:\.[0-9]{1,16})?", concurrency
    ):
        return None
    count = int(tokens)
    if count >= 2**53 or int(float(concurrency) * limit) != count:
        return None
    expected = {
        "engine": "0",
        "model_name": model.name,
        "max_model_len": str(limit),
        "dp_rank": "0",
        "data_parallel_rank": "0",
        "data_parallel_size": "1",
    }
    matched = False
    for name, rows in series.items():
        if not name.startswith("vllm:"):
            if any(name.startswith(ns) for ns in KNOWN_NAMESPACES):
                return None  # mixed server exposition
            continue
        for row in rows:
            if any(key in expected and value != expected[key] for key, value in row.labels):
                return None
            if (
                name != "vllm:cache_config_info"
                and ("model_name", model.name) in row.labels
                and ("engine", "0") in row.labels
            ):
                matched = True
    return count if matched else None


class PrometheusAdapter:
    name = "prometheus"
    default_ports = frozenset({8000, 8080, 9931, 30000})

    def identify(
        self, http: Http, at: Listener, hint: ProcHint | None, auth: Mapping[str, str]
    ) -> Identity | Unread:
        reply = http(_url(at, "/v1/models"), auth)
        if reply.status == 503:
            return LOADING
        locked = reply.status in REFUSED
        key_fix = KEY_FIX[bool(auth)]
        listed = None if locked else _listed(reply)
        if not locked and (reply.status != 200 or listed is None):
            return NOT_A_MODEL_SERVER
        owner, models, verified = listed or ("", (), False)
        if (hint is not None and hint.trt) or any(t in owner.lower() for t in TRT_OWNERS):
            # TensorRT-LLM's default metrics path answers JSON that a read drains, so this branch is the
            # only one a TensorRT-LLM server takes and it asks for the Prometheus path alone.
            software: str | None = "TensorRT-LLM"
            paths: tuple[str, ...] = ("/prometheus/metrics",)
        else:
            software = next((n for key, n in PROMETHEUS_OWNERS.items() if key in owner.lower()), None)
            paths = ("/metrics", "/v1/metrics")
        metrics_locked = False
        for path in paths:
            got = http(_url(at, path), auth)
            metrics_locked |= got.status in REFUSED
            ns = pick_namespace(_series(got, prefixes=None), need_proof=locked)
            if ns is not None:
                named = software or KNOWN_NAMESPACES.get(ns) or owner or ns.rstrip(":_") or None
                problem = f"Its model list {key_fix}" if locked else None
                return Identity(named, models, path, problem, verified, namespace=ns)
        if software is None:
            # No metrics and no known owner. Ollama, LM Studio and mlx_lm answer /v1/models with the models
            # on disk, not the loaded ones, so they wait for adapters of their own.
            return Unread(why=key_fix) if locked or metrics_locked else NOT_A_MODEL_SERVER
        if metrics_locked:
            return Identity(software, models, None, f"Its metrics path {key_fix}")
        problem = NO_METRICS.get(software, f"{software} serves no metrics on this port")
        return Identity(software, models, None, problem)

    def poll(
        self, http: Http, at: Listener, ident: Identity, window: Window, auth: Mapping[str, str], now: float
    ) -> ModelServerSample:
        path = ident.metrics_path or HEALTH_PATH
        reply = http(_url(at, path), auth)
        state: ServerState = "ready"
        problem = ident.problem
        # A failed health check means the server is unavailable. A missing health route
        # (404) or a failing metrics endpoint alone does not establish that.
        if reply.status == 503:
            state = "loading"
        elif ident.metrics_path is None and 500 <= reply.status < 600:
            state = "down"
            problem = f"{path} answered HTTP {reply.status}"
        sample = ModelServerSample(
            port=at.port,
            connect_host=None if state == "down" else _benchmark_host(at),
            adapter=self.name,
            software=ident.software,
            models=list(ident.models),
            state=state,
            values={"up": float(state in UP_STATES)},
            scraped_ts=time.time(),
            problem=problem,
        )
        if ident.metrics_path is None or state == "loading":
            window.clear()
            return sample
        if ident.namespace is None or ident.namespace in KNOWN_NAMESPACES:
            series = _series(reply)
        elif ident.namespace:
            series = _series(reply, prefixes=(ident.namespace, *_BARE_METRIC_PREFIXES))
        else:
            series = _series(reply, prefixes=None)
        ns = pick_namespace(series)
        if ns is None:
            window.clear()
            problem = f"{path} answered HTTP {reply.status} with no metrics"
            return sample.model_copy(update={"problem": problem})
        scrape = reduce_scrape(series, ns, now)
        window.push(scrape)
        if (
            ident.verified_vllm_limit
            and ident.software == "vLLM"
            and ns == "vllm:"
            and not scrape.sleeping
            and len(reply.body) < HTTP_MAX_BYTES
        ):
            model = ident.models[0]
            if tokens := _vllm_cache_tokens(series, model):
                sample.models = [model.model_copy(update={"cache_tokens_at_limit": tokens})]
        version = scrape.info.get("version")
        return sample.model_copy(
            update={
                "state": "sleeping" if scrape.sleeping else "ready",
                "prefix": ns[:TEXT_MAX],
                "version": _clean(version) if version else None,
                "values": {"up": 1.0, **window.derive()},
                "reports": sorted(scrape.present),
                "mem_source": "server" if "mem_bytes" in scrape.present else None,
                "started_ts": scrape.started_ts,
            }
        )

    def refresh_models(
        self, http: Http, at: Listener, ident: Identity, auth: Mapping[str, str]
    ) -> Identity | None:
        """Re-read /v1/models on a tracked server so dynamically loaded/unloaded models stay fresh."""
        try:
            reply = http(_url(at, "/v1/models"), auth)
            listed = _listed(reply) if reply.status == 200 else None
        except (OSError, TimeoutError):
            listed = None
        if listed is None:
            # Keep display names during a transient failure, but stop binding the cache to a stale list.
            return replace(ident, verified_vllm_limit=False) if ident.verified_vllm_limit else None
        _, models, verified = listed
        problem = None if ident.problem and ident.problem.startswith("Its model list") else ident.problem
        updated = replace(ident, models=models, problem=problem, verified_vllm_limit=verified)
        return updated if updated != ident else None


ADAPTERS: tuple[Adapter, ...] = (PrometheusAdapter(),)


class PortPhase(StrEnum):
    """Explicit per-port discovery/tracking lifecycle."""

    IDENTIFYING = "identifying"
    TRACKED = "tracked"
    BACKOFF = "backoff"
    REJECTED = "rejected"


@dataclass
class PortState:
    at: Listener
    phase: PortPhase = PortPhase.IDENTIFYING
    timeouts: int = 0
    next_try: float = 0.0
    unread: Unread | None = None


@dataclass
class Tracked:
    at: Listener
    adapter: Adapter
    ident: Identity
    window: Window
    last: ModelServerSample
    down_since: float | None = None
    models_at: float = 0.0


def join(s: ModelServerSample, hints: Hints, *, poll_failed: bool = False) -> ModelServerSample:
    # Failed polls retain the previous display names. Capacity belongs to a fresh, ready scrape only.
    if (
        poll_failed
        or s.state != "ready"
        or s.scraped_ts is None
        or abs(time.time() - s.scraped_ts) > LLM_MAX_AGE_S
    ) and any(m.cache_tokens_at_limit is not None for m in s.models):
        models = [m.model_copy(update={"cache_tokens_at_limit": None}) for m in s.models]
        s = s.model_copy(update={"models": models})
    hint = hints.by_port.get(s.port) or (hints.by_container.get(s.container) if s.container else None)
    if hint is None:
        return s
    update: dict[str, Any] = {"pid": hint.pid, "container": hint.container or s.container}
    if "mem_bytes" not in s.reports and hint.gpu_mem is not None:
        update |= {"values": {**s.values, "mem_bytes": float(hint.gpu_mem)}, "mem_source": "process"}
    return s.model_copy(update=update)


class ModelServerCollector:
    name = "llm"

    def __init__(
        self,
        src: Sources,
        procs: ProcsCollector | None,
        targets: Sequence[Target],
        discover: bool,
        adapters: tuple[Adapter, ...] = ADAPTERS,
    ) -> None:
        self._fs = src.fs
        self._docker = src.docker
        self._http = src.http
        self._procs = procs
        self._auth = {t.port: {"Authorization": f"Bearer {t.api_key}"} for t in targets if t.api_key}
        self._target_ports = frozenset(t.port for t in targets)
        self._discover = discover
        self._adapters = adapters
        self._default_ports = frozenset(p for a in adapters for p in a.default_ports)
        self._snapshot: tuple[ModelServerSample, ...] = ()
        self._hints = NO_HINTS
        self._rows: list[ProcSample] | None = None
        self._error: str | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._pool: ThreadPoolExecutor | None = None
        self._tracked: dict[int, Tracked] = {}
        self._ports: dict[int, PortState] = {}
        self._listening: dict[int, Listener] = {}
        self._published: dict[int, str] = {}
        self._found_at = self._docker_at = float("-inf")

    @property
    def _looks(self) -> bool:
        return self._discover or bool(self._target_ports)

    def caps(self) -> Caps:
        if self._looks:
            return {"llm": None}
        reason = "Model server discovery is off in agent.toml and no [[model_servers]] are listed"
        return {"llm": Unsupported(metric="llm", reason=reason, kind="agent")}

    def collect(self) -> dict[str, Any]:
        if not self._looks:
            return {"llm": None}
        rows = self._procs.rows if self._procs else None
        if rows is not None and rows is not self._rows:
            self._rows = rows
            self._hints = hints_from_procs(rows, self._procs.cmdlines if self._procs else {})
        hints = self._hints
        out: dict[str, Any] = {"llm": [join(s, hints, poll_failed=bool(self._error)) for s in self._snapshot]}
        if self._error:
            out["errors"] = {"llm": self._error}
        return out

    def start(self) -> None:
        if self._thread is None and self._looks:
            self._thread = threading.Thread(target=self._run, name="llm-poller", daemon=True)
            self._thread.start()

    def close(self) -> None:
        self._stop.set()
        if self._pool is not None:
            self._pool.shutdown(wait=False, cancel_futures=True)
            self._pool = None
        if self._thread is not None:
            self._thread.join(timeout=CLOSE_JOIN_S)

    def _executor(self) -> ThreadPoolExecutor:
        if self._pool is None:
            self._pool = ThreadPoolExecutor(max_workers=POLL_WORKERS, thread_name_prefix="llm-http")
        return self._pool

    def _run(self) -> None:
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self.poll_round(started)
                self._error = None
            except Exception as e:
                self._error = f"{type(e).__name__} while polling model servers"
                where = "".join(traceback.format_tb(e.__traceback__))
                log.debug("model server poll failed: %s\n%s", type(e).__name__, where)
            self._stop.wait(max(0.0, POLL_EVERY_S - (time.monotonic() - started)))

    def _poll_one(self, port: int, tr: Tracked, now: float) -> tuple[ModelServerSample | None, str | None]:
        auth = self._auth.get(port, {})
        if now - tr.models_at >= MODELS_REFRESH_S:
            tr.models_at = now
            refresh = getattr(tr.adapter, "refresh_models", None)
            if refresh is not None:
                refreshed = refresh(self._http, tr.at, tr.ident, auth)
                if refreshed is not None:
                    if refreshed.models != tr.ident.models:
                        tr.window.clear()
                    tr.ident = refreshed
        try:
            return tr.adapter.poll(self._http, tr.at, tr.ident, tr.window, auth, now), None
        except TimeoutError:
            return None, f"No answer within {HTTP_TIMEOUT_S:g} s"
        except OSError:
            return None, "The connection failed"

    def poll_round(self, now: float) -> None:
        hints = self._hints
        if now - self._found_at >= FIND_EVERY_S:
            self._found_at = now
            self._find(now, hints)
        active = [
            (port, tr) for port, tr in sorted(self._tracked.items()) if self._listening.get(port) == tr.at
        ]
        polled: dict[int, tuple[ModelServerSample | None, str | None]] = {}
        if len(active) > 1:
            pool = self._executor()
            futs = {port: pool.submit(self._poll_one, port, tr, now) for port, tr in active}
            for port, fut in futs.items():
                polled[port] = fut.result()
        elif active:
            port, tr = active[0]
            polled[port] = self._poll_one(port, tr, now)
        results = []
        for port, tr in sorted(self._tracked.items()):
            if port not in polled:
                if unread := self._unread_at(port):
                    tr.window.clear()
                    tr.last = tr.last.model_copy(update=unread.shown(port))
                else:
                    self._down(tr, f"The server on port {port} stopped listening")
            else:
                sample, problem = polled[port]
                if sample is not None:
                    tr.last = sample
                else:
                    assert problem is not None
                    self._down(tr, problem)
                if container := self._published.get(port):
                    tr.last = tr.last.model_copy(update={"container": container})
            if tr.last.state != "down":
                tr.down_since = None
            elif tr.down_since is None:
                tr.down_since = now
            if (
                tr.down_since is not None
                and now - tr.down_since > FORGET_AFTER_S
                and port not in self._target_ports
            ):
                del self._tracked[port]
                # A long outage can leave the same socket listening. Allow a fresh probe
                # without discarding the state of any newer socket that replaced it.
                if (ps := self._ports.get(port)) and ps.at == tr.at:
                    del self._ports[port]
            else:
                results.append(tr.last)
        for port in self._target_ports - self._tracked.keys():
            unanswered = NOT_A_MODEL_SERVER if port in self._listening else NOT_LISTENING
            unread = self._unread_at(port) or unanswered
            results.append(ModelServerSample(port=port, adapter="", **unread.shown(port)))
        self._snapshot = tuple(sorted(results, key=lambda s: s.port))

    def _unread_at(self, port: int) -> Unread | None:
        ps = self._ports.get(port)
        at = self._listening.get(port)
        return ps.unread if ps is not None and at is not None and ps.at == at else None

    @staticmethod
    def _down(tr: Tracked, problem: str) -> None:
        tr.window.clear()
        tr.last = tr.last.model_copy(
            update={"state": "down", "values": {"up": 0.0}, "connect_host": None, "problem": problem}
        )

    def _listeners(self) -> list[Listener] | None:
        tables = [self._fs.read_once(p) for p in ("/proc/net/tcp", "/proc/net/tcp6")]
        if tables[0] is None:
            return None
        return [li for text in tables if text for li in parse_proc_net_tcp(text)]

    def _find(self, now: float, hints: Hints) -> None:
        if self._discover and now - self._docker_at >= DOCKER_TTL_S:
            self._docker_at = now
            try:
                self._published = published_ports(self._docker("/containers/json"))
            except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
                self._published = {}
                log.debug("docker port lookup failed: %s", type(e).__name__)
        # A database started with --port, or published by its container, holds no GPU memory, so it is
        # never sent a request.
        gpu_containers = {name for name, hint in hints.by_container.items() if hint.gpu_mem}
        gpu_argv_ports = frozenset(port for port, hint in hints.by_port.items() if hint.gpu_mem)
        gpu_docker_ports = frozenset(p for p, name in self._published.items() if name in gpu_containers)
        found = candidates(
            self._listeners(),
            self._default_ports,
            gpu_argv_ports,
            gpu_docker_ports,
            self._target_ports,
            self._discover,
        )
        self._listening = {li.port: li for li in found}
        self._ports = {
            port: ps
            for port, ps in self._ports.items()
            if port in self._listening and ps.at == self._listening[port]
        }
        to_probe: list[tuple[PortState, ProcHint | None]] = []
        for at in found:
            ps = self._ports.get(at.port)
            if ps is None:
                ps = self._ports[at.port] = PortState(at=at)
            tracked = self._tracked.get(at.port)
            if tracked is not None and tracked.at == at:
                ps.phase = PortPhase.TRACKED
                continue
            if ps.phase == PortPhase.IDENTIFYING or (ps.phase == PortPhase.BACKOFF and now >= ps.next_try):
                to_probe.append((ps, hints.by_port.get(at.port)))
        if len(to_probe) > 1:
            pool = self._executor()
            futs = [(ps, pool.submit(self._probe_port, ps.at, hint)) for ps, hint in to_probe]
            for ps, fut in futs:
                self._apply_probe(ps, fut.result(), now)
        elif to_probe:
            ps, hint = to_probe[0]
            self._apply_probe(ps, self._probe_port(ps.at, hint), now)

    def _probe_port(
        self, at: Listener, hint: ProcHint | None
    ) -> tuple[str, Adapter | None, Identity | Unread | None]:
        auth = self._auth.get(at.port, {})
        unread = NOT_A_MODEL_SERVER
        for adapter in self._adapters:
            try:
                got = adapter.identify(self._http, at, hint, auth)
            except NotHttp:
                return "rejected", None, NOT_A_MODEL_SERVER
            except TimeoutError:
                return "timeout", None, None
            except OSError:
                # A port Docker publishes resets every connection until the server in its container
                # listens, so a failed connection settles nothing and the socket is asked again.
                return "reset", None, None
            if isinstance(got, Identity):
                return "tracked", adapter, got
            unread = got
            if not unread.settled:
                return "loading", None, unread
        return "rejected", None, unread

    def _apply_probe(
        self,
        ps: PortState,
        outcome: tuple[str, Adapter | None, Identity | Unread | None],
        now: float,
    ) -> None:
        kind, adapter, payload = outcome
        if kind == "tracked":
            assert adapter is not None and isinstance(payload, Identity)
            first = ModelServerSample(
                port=ps.at.port, connect_host=None, adapter=adapter.name, values={"up": 0.0}, state="down"
            )
            self._tracked[ps.at.port] = Tracked(ps.at, adapter, payload, Window(), first, models_at=now)
            ps.phase = PortPhase.TRACKED
            ps.timeouts = 0
            ps.unread = None
        elif kind == "loading":
            assert isinstance(payload, Unread)
            ps.phase = PortPhase.IDENTIFYING
            ps.timeouts = 0
            ps.unread = payload
        elif kind == "reset":
            ps.phase = PortPhase.IDENTIFYING
            ps.timeouts = 0
            ps.unread = None
        elif kind == "timeout":
            ps.timeouts += 1
            if ps.timeouts < IDENTIFY_TIMEOUTS_BEFORE_REJECT:
                ps.phase = PortPhase.IDENTIFYING
                ps.unread = None
            else:
                delay = min(
                    IDENTIFY_BACKOFF_MAX_S,
                    IDENTIFY_BACKOFF_BASE_S * (2 ** (ps.timeouts - IDENTIFY_TIMEOUTS_BEFORE_REJECT)),
                )
                ps.phase = PortPhase.BACKOFF
                ps.next_try = now + delay
                ps.unread = NOT_A_MODEL_SERVER
        else:
            assert isinstance(payload, Unread)
            ps.phase = PortPhase.REJECTED
            ps.unread = payload
