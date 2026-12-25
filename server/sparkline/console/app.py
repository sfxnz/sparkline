"""sparkline HTTP/WS API (see PLAN.md wire table) and static web serving."""

from __future__ import annotations

import asyncio
import contextlib
import gzip
import hmac
import json
import logging
import math
import mimetypes
import threading
import time
from collections import OrderedDict, deque
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal, cast
from urllib.parse import urlsplit

import anyio
import httpx
from fastapi import Depends, FastAPI, Query, Request, Response, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.requests import HTTPConnection

from ..common.schema import (
    AlertRule,
    AlertRulesStatus,
    ClusterState,
    ConsoleSettings,
    Event,
    HistoryResponse,
    NodeState,
    NotifyChannelStatus,
    Onboarding,
    OnboardingPatch,
    Problem,
    Sample,
)
from ..common.schema import Severity as SeverityT
from ..common.version import BUILD_SHA
from ..common.wire import BatchSample, encode_batch
from .alerts import validate_rules
from .bench import AgentBackend, BenchError, BenchManager
from .bench_routes import bench_router
from .bench_store import BenchStore
from .cluster import VERSION, Cluster
from .coding_capacity import CapacityPlan, CapacityRequest, plan_capacity
from .config import ConsoleConfig
from .demo import FIRST_RUN_CALM_S, DemoSource, demo_history, first_run_script
from .demo_bench import DemoBench, seed_history
from .demo_fleets import FLEETS
from .demo_serve import DemoCatalog, DemoServe
from .fit import (
    REPO_ID_FORM,
    FitRequest,
    FitResponse,
    LookupFailure,
    ModelFacts,
    estimate,
    fetch_facts,
    node_fit,
    parse_repo_id,
)
from .http_client import AgentHttpClient, AgentHttpError, node_unreachable_problem
from .hub import Hub
from .nodes import AgentClient, NodeSource
from .notify import Notifier, NotifierStopped
from .onboarding import ChannelTests, GuideFacts, OnboardingStore
from .prometheus import render
from .recipes import GitHubCatalog, Origins, ServeError
from .recommend import AgentRecs, DemoRecs, RecBackend, RecCache, recommend_router
from .serve import AgentServeBackend, ServeManager
from .serve_routes import serve_router
from .serve_store import ServeStore
from .store import SESSION_TTL_S, Store

log = logging.getLogger("sparkline.console.app")
COOKIE = "sparkline_session"
LOGIN_LIMIT = 10  # failed attempts per minute per client IP
LOGIN_WINDOW_S = 60.0
MAX_LOGIN_IPS = 4096

NOT_BUILT = """<!doctype html><meta charset="utf-8"><title>Sparkline</title>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>Frontend not built</h1><p>The API is running, but the web app has not been built yet.</p>
<p>Run <code>npm ci &amp;&amp; npm run build</code> in <code>web/</code>, then reload this page.</p></body>"""


class ProblemError(Exception):
    def __init__(
        self, status: int, message: str, cause: str = "", fix: str = "", problem: Problem | None = None
    ):
        super().__init__(message)
        self.status = status
        self.problem = problem or Problem(message=message, cause=cause, fix=fix)


def problem_response(status: int, problem: Problem) -> JSONResponse:
    return JSONResponse({"problem": problem.model_dump()}, status_code=status)


def validate_settings(s: ConsoleSettings) -> None:
    for name in ("energy_rate_per_kwh", "stale_after_s", "offline_after_s", "regression_pct"):
        if not math.isfinite(getattr(s, name)):
            raise ValueError(f"{name} must be a finite number")
    if s.energy_rate_per_kwh < 0:
        raise ValueError("energy_rate_per_kwh must be >= 0")
    if not 1 <= len(s.currency) <= 8:
        raise ValueError("currency must be 1-8 characters")
    if s.stale_after_s <= 0 or s.offline_after_s <= s.stale_after_s:
        raise ValueError("Need 0 < stale_after_s < offline_after_s")
    if not 0 < s.regression_pct < 100:
        raise ValueError("regression_pct must be between 0 and 100")


class LoginBody(BaseModel):
    token: str = Field(max_length=1024)


class AgentHistory(HistoryResponse):
    """Stricter than HistoryResponse: the console forwards these bytes as sent to the browser."""

    model_config = ConfigDict(strict=True, allow_inf_nan=False)


_HISTORY_NUM_TYPES = frozenset((int, float))
_HISTORY_VAL_TYPES = frozenset((int, float, type(None)))
_HISTORY_THREAD_THRESHOLD_BYTES = 16384
HISTORY_CACHE_MAX = 128
HISTORY_SHORT_TTL_S = 2.0
HISTORY_LONG_TTL_S = 10.0


def _reject_non_finite(token: str) -> Any:
    raise ValueError(f"non-finite JSON constant: {token}")


def _valid_series_map(obj: Any, field: str) -> None:
    if type(obj) is not dict:
        raise ValueError(f"{field} must be a dict")
    for k, vals in obj.items():
        if type(k) is not str or type(vals) is not list:
            raise ValueError(f"{field}[{k!r}] must be a list")
        if not (set(map(type, vals)) <= _HISTORY_VAL_TYPES):
            raise ValueError(f"{field}[{k!r}] contains non-numeric values")


def _validate_history_bytes(raw: bytes) -> bytes:
    """Validate agent history JSON without allocating Pydantic models for every float.
    Returns ``raw`` unchanged when every HistoryResponse field is present, else fills defaults."""
    try:
        obj = json.loads(raw, parse_constant=_reject_non_finite)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as e:
        raise ValueError(str(e)) from None
    if type(obj) is not dict:
        raise ValueError("history payload must be a JSON object")
    node_id = obj.get("node_id")
    if type(node_id) is not str:
        raise ValueError("node_id must be a string")
    resolution_s = obj.get("resolution_s")
    if type(resolution_s) not in _HISTORY_NUM_TYPES:
        raise ValueError("resolution_s must be a number")
    ts = obj.get("ts")
    if type(ts) is not list or not (set(map(type, ts)) <= _HISTORY_NUM_TYPES):
        raise ValueError("ts must be a list of numbers")
    if "series" not in obj:
        raise ValueError("missing series")
    _valid_series_map(obj["series"], "series")
    has_min = "min" in obj
    has_max = "max" in obj
    if has_min:
        _valid_series_map(obj["min"], "min")
    if has_max:
        _valid_series_map(obj["max"], "max")
    if has_min and has_max:
        return raw
    filled = {
        "node_id": node_id,
        "resolution_s": resolution_s,
        "ts": ts,
        "series": obj["series"],
        "min": obj["min"] if has_min else {},
        "max": obj["max"] if has_max else {},
    }
    return json.dumps(filled, allow_nan=False).encode()


def _consume_history_future_exc(fut: asyncio.Future[bytes]) -> None:
    if not fut.cancelled():
        fut.exception()


class ConfirmBody(BaseModel):
    confirm: Literal["DELETE"]


# Every HTTP response: scripts, styles and connections only from this console (styles may be inline: uPlot and
# the charts set style attributes), never framed, no MIME sniffing, no referrer to other sites.
SECURITY_HEADERS = [
    (
        b"content-security-policy",
        b"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        b"img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; "
        b"base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ),
    (b"x-frame-options", b"DENY"),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"same-origin"),
]


class SecurityHeaders:
    """Pure ASGI middleware (streams and WebSockets pass through untouched)."""

    def __init__(self, app: Callable) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Callable, send: Callable) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: dict) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                present = {k.lower() for k, _ in headers}
                headers += [(k, v) for k, v in SECURITY_HEADERS if k not in present]
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


def origin_ok(headers: Mapping[str, str]) -> bool:
    """Reject cross-site requests: an Origin header, when present, must match Host."""
    origin = headers.get("origin")
    if origin is None:
        return True
    return urlsplit(origin).netloc.lower() == (headers.get("host") or "").lower()


def create_app(
    cfg: ConsoleConfig,
    data_dir: Path,
    demo: bool = False,
    demo_speed: float = 1.0,
    demo_empty_bench: bool = False,
    fleet: str = "dgx",
    demo_first_run: bool = False,
    origins: Origins | None = None,  # where GitHub and Hugging Face answer; tests pass their fakes
) -> FastAPI:
    data_dir.mkdir(parents=True, exist_ok=True)
    store = Store(data_dir / "console.sqlite")
    auth_enabled = bool(cfg.token) or not demo
    t0 = time.time()
    if demo:
        onboarding = OnboardingStore.demo(store, FLEETS[fleet], t0, demo_first_run, sign_in=auth_enabled)
        if demo_first_run:  # a new install has no past: no events here, no benchmark runs below
            store.clear_events()
    else:  # before bind_sessions_to_token: until then, only a store an earlier start used has the token row
        onboarding = OnboardingStore.open(store, [n.id for n in cfg.nodes], t0)
    if store.bind_sessions_to_token(cfg.token):
        log.warning("The console token changed: signed out every existing session")
    if store.bind_sessions_to_bench_token(cfg.bench_token):
        log.warning("The benchmark token changed: signed out every bench-scoped session")
    hub = Hub()
    notifier = Notifier(cfg.notify)
    cluster = Cluster(
        store,
        hub,
        cfg.settings,
        demo=demo,
        notify=notifier.publish,
        adopt=notifier.adopt,
        onboarding=onboarding,
    )
    if demo:
        makes = list(FLEETS[fleet].values())
        for i, make in enumerate(makes):
            src = DemoSource(make(t0, demo_speed), cluster)
            if demo_first_run:
                src.hello_at, src.refused = first_run_script(i, len(makes), t0, demo_speed)
                src.model.calm_s = FIRST_RUN_CALM_S
            cluster.add_source(src)
    else:
        for n in cfg.nodes:
            cluster.add_source(AgentClient(n.id, n.url, cluster, cfg.agent_token))
    bench_store = BenchStore(store.db)
    if demo:
        if demo_empty_bench or demo_first_run:  # demo DB only: show the empty benchmark state
            bench_store.clear()
        else:
            models = {nid: cast(DemoSource, src).model for nid, src in cluster.sources.items()}
            seed_history(bench_store, models, cluster.settings.regression_pct, store.add_event)
        bench = BenchManager(cluster, bench_store, DemoBench(cluster))
    else:
        bench = BenchManager(cluster, bench_store, AgentBackend(cluster, cfg.agent_token))
    serve: ServeManager | None = None
    if cfg.recipes and demo:
        invented = DemoCatalog()
        serve = ServeManager(cluster, ServeStore(store.db), DemoServe(cluster, invented), invented, bench)
    elif cfg.recipes:
        agents, github = AgentServeBackend(cluster, cfg.agent_token), GitHubCatalog(cfg.recipe_owner, origins)
        serve = ServeManager(cluster, ServeStore(store.db), agents, github, bench)
    token = cfg.token.encode()
    channel_tests = ChannelTests(store, cfg.notify, b"" if demo else token)
    metrics_token = cfg.metrics_token.encode()
    bench_token = cfg.bench_token.encode()
    login_attempts: OrderedDict[str, deque[float]] = OrderedDict()
    agent_http = AgentHttpClient(cfg.agent_token)
    hf_http: dict[str, httpx.AsyncClient] = {}
    demo_pool: ThreadPoolExecutor | None = None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        nonlocal demo_pool
        if demo:
            demo_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="demo-hist")
        await agent_http.open()
        hf_http["c"] = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0), trust_env=False)
        notifier.start()
        await cluster.start()
        await bench.start()
        if serve:
            await serve.open()
        try:
            yield
        finally:
            if serve:
                await serve.close()
            await bench.stop()
            await cluster.stop()
            await notifier.stop()
            await hf_http["c"].aclose()
            await agent_http.close()
            if demo_pool is not None:
                demo_pool.shutdown(wait=True, cancel_futures=True)
                demo_pool = None
            store.close()

    app = FastAPI(
        title="Sparkline",
        version=VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.add_middleware(SecurityHeaders)
    app.add_middleware(GZipMiddleware, minimum_size=2048, compresslevel=5)
    app.state.cluster = cluster
    app.state.hub = hub
    app.state.store = store
    app.state.bench = bench
    app.state.serve = serve
    app.state.agent_http = agent_http

    # -- errors as {"problem": {...}} ----------------------------------------------------------------
    @app.exception_handler(ProblemError)
    async def _problem(_req: Request, exc: ProblemError) -> JSONResponse:
        return problem_response(exc.status, exc.problem)

    @app.exception_handler(BenchError)
    @app.exception_handler(ServeError)
    @app.exception_handler(AgentHttpError)
    async def _refused(_req: Request, exc: BenchError | ServeError | AgentHttpError) -> JSONResponse:
        return problem_response(exc.status, exc.problem)

    @app.exception_handler(RequestValidationError)
    async def _invalid(_req: Request, exc: RequestValidationError) -> JSONResponse:
        errs = "; ".join(f"{'.'.join(str(x) for x in e['loc'])}: {e['msg']}" for e in exc.errors()[:5])
        return problem_response(
            422,
            Problem(
                message="Invalid request", cause=errs, fix="Correct the highlighted fields and try again"
            ),
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http(_req: Request, exc: StarletteHTTPException) -> JSONResponse:
        return problem_response(exc.status_code, Problem(message=str(exc.detail), cause="", fix=""))

    # -- auth ---------------------------------------------------------------------------------------
    def _prune_attempts(now: float) -> None:
        cutoff = now - LOGIN_WINDOW_S
        # Evict oldest expired buckets from the LRU front so memory stays bounded under IP churn.
        while login_attempts:
            oldest_ip, q = next(iter(login_attempts.items()))
            while q and q[0] < cutoff:
                q.popleft()
            if not q or len(login_attempts) > MAX_LOGIN_IPS:
                login_attempts.pop(oldest_ip)
            else:
                break

    def attempts(conn: HTTPConnection) -> deque[float]:
        """Failed sign-in attempts and failed bearer tokens from this client IP in the last minute."""
        now = time.monotonic()
        cutoff = now - LOGIN_WINDOW_S
        ip = conn.client.host if conn.client else "?"
        q = login_attempts.get(ip)
        if q is not None:
            while q and q[0] < cutoff:
                q.popleft()
            if not q:
                login_attempts.pop(ip, None)
                q = None
            else:
                login_attempts.move_to_end(ip)
        return q if q is not None else deque()

    def record_failed_attempt(conn: HTTPConnection) -> None:
        now = time.monotonic()
        _prune_attempts(now)
        ip = conn.client.host if conn.client else "?"
        q = login_attempts.get(ip)
        if q is None:
            q = deque()
            login_attempts[ip] = q
        else:
            cutoff = now - LOGIN_WINDOW_S
            while q and q[0] < cutoff:
                q.popleft()
            login_attempts.move_to_end(ip)
        q.append(now)
        while len(login_attempts) > MAX_LOGIN_IPS:
            login_attempts.popitem(last=False)

    def too_many() -> ProblemError:
        return ProblemError(
            429,
            "Too many sign-in attempts",
            f"{LOGIN_LIMIT} attempts per minute allowed",
            "Wait a minute and try again",
        )

    def authenticate(conn: HTTPConnection) -> tuple[int, str | None, Literal["full", "bench"] | None]:
        """(200 | 401 | 429, cookie session id, scope). Wrong bearer tokens count as attempts."""
        if not auth_enabled:
            return 200, None, "full"
        h = conn.headers.get("authorization", "")
        if h[:7].lower() == "bearer ":
            if len(attempts(conn)) >= LOGIN_LIMIT:
                return 429, None, None
            sent = h[7:].strip().encode()
            if token and hmac.compare_digest(sent, token):
                return 200, None, "full"
            if bench_token and hmac.compare_digest(sent, bench_token):
                return 200, None, "bench"
            record_failed_attempt(conn)
        sid = conn.cookies.get(COOKIE)
        if sid:
            scope = store.session_scope(sid)
            if scope in ("full", "bench"):
                return 200, sid, cast(Literal["full", "bench"], scope)
        return 401, None, None

    def check_origin(request: Request) -> None:
        if request.method not in ("GET", "HEAD", "OPTIONS") and not origin_ok(request.headers):
            raise ProblemError(
                403,
                "Cross-site request blocked",
                f"Origin {request.headers.get('origin')} does not match this console",
                "Open the console from its own address",
            )

    async def require_auth(request: Request) -> None:
        check_origin(request)
        status, _, scope = authenticate(request)
        if status == 429:
            raise too_many()
        if status != 200:
            raise ProblemError(
                401,
                "Sign in required",
                "No valid session or bearer token",
                "Sign in with the token from /etc/sparkline/console.toml",
            )
        if scope != "full":
            raise ProblemError(
                403,
                "Full console token required",
                "This endpoint is not available to a benchmark-scoped token",
                "Sign in with the full console token from /etc/sparkline/console.toml",
            )

    async def require_bench_auth(request: Request) -> None:
        check_origin(request)
        status, _, _ = authenticate(request)
        if status == 429:
            raise too_many()
        if status != 200:
            raise ProblemError(
                401,
                "Sign in required",
                "No valid session or bearer token",
                "Sign in with the token from /etc/sparkline/console.toml",
            )

    Auth = [Depends(require_auth)]
    BenchAuth = [Depends(require_bench_auth)]

    async def require_scrape_auth(request: Request) -> None:
        """GET /metrics: the metrics token, tried under the same attempt limit, or whatever opens the API."""
        h = request.headers.get("authorization", "")
        sent = h[7:].strip().encode() if h[:7].lower() == "bearer " else b""
        scrape_only = bool(metrics_token) and hmac.compare_digest(sent, metrics_token)
        if not (scrape_only and len(attempts(request)) < LOGIN_LIMIT):
            await require_auth(request)

    @app.get("/healthz")
    async def healthz() -> dict:
        body: dict[str, object] = {"ok": True, "version": VERSION}
        if BUILD_SHA:
            body["commit"] = BUILD_SHA
        return body

    @app.post("/api/v1/auth/login")
    async def login(body: LoginBody, request: Request, response: Response) -> dict:
        check_origin(request)
        if len(attempts(request)) >= LOGIN_LIMIT:
            raise too_many()
        if not auth_enabled:
            return {"ok": True, "auth_required": False, "scope": "full"}
        sent = body.token.encode()
        if token and hmac.compare_digest(sent, token):
            scope: Literal["full", "bench"] = "full"
        elif bench_token and hmac.compare_digest(sent, bench_token):
            scope = "bench"
        else:
            record_failed_attempt(request)
            raise ProblemError(
                401,
                "Wrong token",
                "The token does not match this console’s token",
                "Copy `token` from /etc/sparkline/console.toml on the console host",
            )
        response.set_cookie(
            COOKIE,
            store.create_session(scope=scope),
            max_age=SESSION_TTL_S,
            httponly=True,
            samesite="strict",
            path="/",
            secure=request.url.scheme == "https",
        )
        if scope == "full":
            onboarding.signed_in(time.time())
        return {"ok": True, "auth_required": True, "scope": scope}

    @app.post("/api/v1/auth/logout", dependencies=BenchAuth)
    async def logout(request: Request, response: Response) -> dict:
        sid = request.cookies.get(COOKIE)
        if sid:
            store.delete_session(sid)
            for c in list(hub.clients):  # live streams opened with this session stop too
                if c.session == sid:
                    c.kick()
        response.delete_cookie(COOKIE, path="/")
        return {"ok": True}

    @app.get("/api/v1/auth/me")
    async def me(request: Request) -> dict:
        """Always 200 (a signed-out first load is not an error in the browser console), except 429."""
        status, _, scope = authenticate(request)
        if status == 429:
            raise too_many()
        return {
            "authenticated": status == 200,
            "auth_required": auth_enabled,
            "demo": demo,
            "first_run": auth_enabled and onboarding.row.started is None,  # nobody has signed in here yet
            "scope": scope,
        }

    # -- cluster / nodes ----------------------------------------------------------------------------
    def source(node: str) -> NodeSource:
        src = cluster.sources.get(node)
        if src is None:
            raise ProblemError(
                404,
                f"Unknown node {node!r}",
                "This node is not in the console configuration",
                "Add it under [[nodes]] in /etc/sparkline/console.toml",
            )
        return src

    def require_reachable(src: NodeSource) -> None:
        if (problem := node_unreachable_problem(src)) is not None:
            raise ProblemError(503, "", problem=problem)

    @app.get("/api/v1/cluster", dependencies=BenchAuth)
    async def get_cluster() -> ClusterState:
        return cluster.cluster_state()

    @app.post("/api/v1/nodes/{node_id}/retry", dependencies=Auth)
    async def retry(node_id: str) -> NodeState:
        src = source(node_id)
        src.retry_now()
        return src.state

    # -- history / live -----------------------------------------------------------------------------
    history_cache: dict[tuple[str, tuple[str, ...], int, int, int], tuple[float, bytes]] = {}
    history_inflight: dict[tuple[str, tuple[str, ...], int, int, int], asyncio.Future[bytes]] = {}

    def _put_history_cache(
        key: tuple[str, tuple[str, ...], int, int, int], payload: bytes, ttl: float
    ) -> None:
        now_m = time.monotonic()
        if key in history_cache:
            del history_cache[key]
        elif len(history_cache) >= HISTORY_CACHE_MAX:
            expired = [k for k, (exp, _) in history_cache.items() if exp <= now_m]
            for k in expired:
                del history_cache[k]
            while len(history_cache) >= HISTORY_CACHE_MAX:
                history_cache.pop(next(iter(history_cache)))
        history_cache[key] = (now_m + ttl, payload)

    async def _fetch_agent_history(src: NodeSource, node: str, params: dict[str, str | float]) -> bytes:
        r = await agent_http.request(src, "GET", "/api/v1/history", params=params)
        if r.status_code != 200:
            raise ProblemError(
                502,
                f"Agent on {node} could not serve history",
                f"HTTP {r.status_code}: {r.text[:200]}",
                f"Check `journalctl -u sparkline-agent` on {node}",
            )
        raw = r.content
        try:
            if len(raw) > _HISTORY_THREAD_THRESHOLD_BYTES:
                return await asyncio.to_thread(_validate_history_bytes, raw)
            return _validate_history_bytes(raw)
        except ValueError as e:
            raise ProblemError(
                502,
                f"Agent on {node} returned invalid history",
                str(e)[:200],
                "Upgrade sparkline-agent and sparkline to the same release",
            ) from None

    @app.get("/api/v1/history", dependencies=BenchAuth)
    async def history(
        node: str,
        keys: str = "",
        from_: Annotated[float | None, Query(alias="from")] = None,
        to: float | None = None,
        points: Annotated[int, Query(ge=1, le=5000)] = 600,
    ) -> Response:
        src = source(node)
        require_reachable(src)
        explicit_range = from_ is not None and to is not None
        t_to = time.time() if to is None else to
        t_from = t_to - 3600 if from_ is None else from_
        if t_from >= t_to:
            raise ProblemError(
                400, "'from' must be earlier than 'to'", f"from={t_from}, to={t_to}", "Ask for a later 'to'"
            )
        key_list = [k for k in keys.split(",") if k]
        if demo:  # isolate demo synthesis from the event loop and default executor (/api/v1/live, static)
            model = cast(DemoSource, src).model
            loop = asyncio.get_running_loop()
            body = await loop.run_in_executor(
                demo_pool,
                lambda: demo_history(model, key_list or None, t_from, t_to, points).model_dump_json(),
            )
            return Response(body, media_type="application/json")
        params: dict[str, str | float] = {"keys": keys, "from": t_from, "to": t_to, "points": points}
        span = t_to - t_from
        ttl = HISTORY_SHORT_TTL_S if span <= 3600 else HISTORY_LONG_TTL_S
        use_cache = explicit_range and span >= ttl
        if not use_cache:
            payload = await _fetch_agent_history(src, node, params)
            return Response(payload, media_type="application/json")
        cache_key = (node, tuple(sorted(key_list)), int(t_from // ttl), int(t_to // ttl), points)
        now_m = time.monotonic()
        cached = history_cache.get(cache_key)
        if cached is not None:
            exp, payload = cached
            if exp > now_m:
                return Response(payload, media_type="application/json")
            history_cache.pop(cache_key, None)
        inflight = history_inflight.get(cache_key)
        if inflight is not None:
            payload = await asyncio.shield(inflight)
            return Response(payload, media_type="application/json")
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[bytes] = loop.create_future()
        fut.add_done_callback(_consume_history_future_exc)
        history_inflight[cache_key] = fut
        try:
            payload = await _fetch_agent_history(src, node, params)
        except BaseException as exc:
            if not fut.done():
                fut.set_exception(exc)
            raise
        else:
            _put_history_cache(cache_key, payload, ttl)
            if not fut.done():
                fut.set_result(payload)
            return Response(payload, media_type="application/json")
        finally:
            history_inflight.pop(cache_key, None)

    @app.delete("/api/v1/history", dependencies=Auth)
    async def delete_history(node: str, body: ConfirmBody) -> dict:
        src = source(node)
        require_reachable(src)
        if demo:
            return {"ok": True, "demo": True}
        r = await agent_http.request(src, "DELETE", "/api/v1/history", json=body.model_dump())
        if r.status_code != 200:
            raise ProblemError(
                502,
                f"Agent on {node} could not clear history",
                f"HTTP {r.status_code}: {r.text[:200]}",
                f"Check `journalctl -u sparkline-agent` on {node}",
            )
        for k in [k for k in history_cache if k[0] == node]:
            history_cache.pop(k, None)
        return r.json()

    @app.get("/api/v1/live", dependencies=BenchAuth)
    async def live(
        node: str, seconds: Annotated[float, Query(gt=0, le=900)] = 900, keys: str = ""
    ) -> Response:
        src = source(node)
        want = [k for k in keys.split(",") if k]
        cutoff = time.time() - seconds

        def build() -> str:
            rows = src.ring.since(cutoff, keys=want or None)
            names = want or sorted({k for _, f in rows for k in f})
            return HistoryResponse(
                node_id=node,
                resolution_s=1,
                ts=[ts for ts, _ in rows],
                series={k: [f.get(k) for _, f in rows] for k in names},
            ).model_dump_json()

        return Response(await asyncio.to_thread(build), media_type="application/json")

    # -- alerts / events / settings -----------------------------------------------------------------
    @app.get("/api/v1/alerts/rules", dependencies=Auth)
    async def get_rules() -> list[AlertRule]:
        return cluster.alerts.rules

    @app.put("/api/v1/alerts/rules", dependencies=Auth)
    async def put_rules(rules: list[AlertRule]) -> list[AlertRule]:
        try:
            validate_rules(rules, existing=cluster.alerts.rules)
        except (ValueError, OverflowError) as e:
            raise ProblemError(422, "Invalid alert rules", str(e), "Fix the rule and save again") from None
        cluster.update_rules(rules)
        return rules

    @app.get("/api/v1/alerts/rules/status", dependencies=Auth)
    async def get_rules_status() -> AlertRulesStatus:
        return AlertRulesStatus(reset=cluster.rules_reset)

    @app.get("/api/v1/events", dependencies=Auth)
    async def events(
        since: float | None = None,
        limit: Annotated[int, Query(ge=1, le=1000)] = 200,
        node: str | None = None,
        severity: SeverityT | None = None,
        include_open: bool = False,
    ) -> list[Event]:
        """Return the most recent matching events, optionally adding older matching open alerts."""
        return store.list_events(since, limit, node, severity, include_open=include_open)

    @app.post("/api/v1/events/{event_id}/ack", dependencies=Auth)
    async def ack(event_id: int) -> Event:
        ev = cluster.ack_event(event_id)
        if ev is None:
            raise ProblemError(
                404, f"No event {event_id}", "It may have expired (events are kept 30 days)", ""
            )
        return ev

    @app.get("/api/v1/settings", dependencies=Auth)
    async def get_settings() -> ConsoleSettings:
        return cluster.settings

    @app.put("/api/v1/settings", dependencies=Auth)
    async def put_settings(s: ConsoleSettings) -> ConsoleSettings:
        try:
            validate_settings(s)
        except (ValueError, OverflowError) as e:
            raise ProblemError(422, "Invalid settings", str(e), "Correct the value and save again") from None
        cluster.update_settings(s)
        return s

    @app.put("/api/v1/onboarding", dependencies=Auth)
    async def put_onboarding(patch: OnboardingPatch) -> Onboarding:
        return cluster.update_onboarding(patch)

    @app.get("/api/v1/onboarding/facts", dependencies=Auth)
    async def guide_facts() -> GuideFacts:
        success, baseline = bench_store.guide_runs()
        return GuideFacts(
            notify_channels=len(cfg.notify),
            tested_channels=len(channel_tests.tested),
            success_id=success,
            baseline_id=baseline,
        )

    # -- notifications --------------------------------------------------------------------------------
    @app.get("/api/v1/notify/channels", dependencies=Auth)
    async def notify_channels() -> list[NotifyChannelStatus]:
        return notifier.status()

    @app.post("/api/v1/notify/channels/{name}/test", dependencies=Auth)
    async def notify_test(name: str) -> NotifyChannelStatus:
        """A test that could not be delivered is still 200: the outcome is the row's ``last``."""
        try:
            status = await notifier.test(name)
            if status.last and status.last.test and channel_tests.record(name, status.last.ok):
                hub.broadcast({"type": "guide_changed"})
            return status
        except KeyError:
            raise ProblemError(
                404,
                f"No notification channel {name!r}",
                "It is not in the console configuration",
                "Add it as a [[notify]] table in /etc/sparkline/console.toml and restart the console",
            ) from None
        except NotifierStopped:
            raise ProblemError(503, "The console is shutting down", "", "Try again once it is back") from None

    # -- live stream ----------------------------------------------------------------------------------
    @app.websocket("/api/v1/stream")
    async def stream(ws: WebSocket, proto: str = "json", batch_ms: int | None = None) -> None:
        status, sid, _ = authenticate(ws) if origin_ok(ws.headers) else (403, None, None)
        if status != 200:
            await ws.close(code=1008)
            return
        await ws.accept()
        binary = proto == "bin"
        if binary and batch_ms is not None and batch_ms > 0:
            hub.coalesce_ms = batch_ms
        client = hub.add(ws, sid, binary=binary)
        try:
            hello = {"type": "hello", "cluster": cluster.cluster_state().model_dump(mode="json")}
            await ws.send_text(json.dumps(hello, separators=(",", ":")))
            if binary:
                initial_batch: list[BatchSample] = []
                for src in cluster.sources.values():
                    smp = src.latest_sample()
                    if smp is None:
                        continue
                    flat = src.latest_flat()
                    metrics = hub.registry.encode_flat(flat) if flat else []
                    initial_batch.append(
                        BatchSample(
                            node_id=smp.node_id,
                            ts=smp.ts,
                            seq=smp.seq,
                            interval_ms=smp.interval_ms,
                            metrics=metrics,
                            meta_json=smp.model_dump_json().encode("utf-8"),
                        )
                    )
                delta = hub.registry.encode_delta()
                if delta is not None:
                    hub.broadcast_bytes(delta, droppable=False)
                await ws.send_bytes(hub.registry.encode_snapshot())
                if initial_batch:
                    await ws.send_bytes(encode_batch(initial_batch))
            else:
                for smp in cluster.latest_samples():
                    await ws.send_text(
                        f'{{"type":"sample","node_id":{json.dumps(smp.node_id)},"sample":{smp.model_dump_json()}}}'
                    )
            # An anyio task group, not asyncio.wait + gather: when the server cancels this handler mid-cleanup
            # (shutdown), the cancellation must stay owned by the server's cancel scope instead of escaping.
            async with anyio.create_task_group() as tg:

                async def until_done(part: Callable[[], Awaitable[None]]) -> None:
                    try:
                        await part()
                    except Exception as e:  # client went away mid-send: normal
                        log.debug("browser stream ended: %r", e)
                    tg.cancel_scope.cancel()  # either side ending ends the stream

                tg.start_soon(until_done, client.pump)
                tg.start_soon(until_done, lambda: _drain(ws))
        finally:
            hub.remove(client)
            if client.close_code is not None:
                with contextlib.suppress(Exception):
                    await ws.close(code=client.close_code)

    # -- will it fit ----------------------------------------------------------------------------------
    @app.get("/api/v1/fit/lookup", dependencies=Auth, response_model=ModelFacts)
    async def fit_lookup(repo: str) -> ModelFacts | JSONResponse:
        if not cfg.hf_lookup:
            raise ProblemError(
                403,
                "The Hugging Face lookup is turned off on this console",
                "`hf_lookup = false` in the console configuration",
                "Enter the model facts by hand",
            )
        repo_id = parse_repo_id(repo)
        if repo_id is None:
            raise ProblemError(
                422,
                "The lookup takes a repo id of the form owner/name",
                f"{REPO_ID_FORM}. The text typed does not have that form, and nothing was asked of "
                "Hugging Face",
                "Type an id of that form, or enter the size and the shape by hand",
            )
        facts = await fetch_facts(hf_http["c"], repo_id)
        if isinstance(facts, LookupFailure):
            return JSONResponse(facts.model_dump(), status_code=502)
        return facts

    @app.post("/api/v1/fit/estimate", dependencies=Auth)
    async def fit_estimate(body: FitRequest) -> FitResponse:
        est = estimate(body.facts, body.context_tokens, body.kv_dtype, streams=body.streams)
        now = time.monotonic()
        fits = [node_fit(src, now, cluster.settings.stale_after_s, est) for src in cluster.sources.values()]
        return FitResponse(estimate=est, nodes=fits)

    @app.post("/api/v1/fit/plan", dependencies=Auth)
    async def fit_plan(body: CapacityRequest) -> CapacityPlan:
        busy = bench.workload.serve_taken()
        return plan_capacity(
            body,
            cluster.sources.values(),
            cluster.settings.stale_after_s,
            occupied={node: problem.message for node, problem in busy.items()},
        )

    app.include_router(bench_router(bench, BenchAuth, Auth))
    recs: RecBackend = DemoRecs(cluster) if demo else AgentRecs(cluster, agent_http)
    rec_cache = RecCache(recs)
    app.state.rec_cache = rec_cache
    app.include_router(recommend_router(cluster, recs, Auth, cache=rec_cache))
    app.include_router(serve_router(serve, Auth))

    @app.get("/metrics", dependencies=[Depends(require_scrape_auth)])
    async def metrics() -> Response:
        sources = list(cluster.sources.values())
        samples: list[Sample] = []
        flattened: dict[str, Mapping[str, float]] = {}
        for src in sources:
            if (s := src.latest_sample()) is not None:
                samples.append(s)
                if (flat := src.latest_flat()) is not None:
                    flattened[src.node_id] = flat
        text = render((src.state for src in sources), samples, flattened=flattened)
        return Response(text, media_type="text/plain; version=0.0.4; charset=utf-8")

    # -- static web app (registered last: catch-all) -----------------------------------------------
    @app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def static(path: str, request: Request) -> Response:
        if path == "api" or path.startswith("api/"):
            raise ProblemError(404, "Not found", f"No API endpoint /{path}", "")
        accept_gzip = "gzip" in request.headers.get("accept-encoding", "")
        return await asyncio.to_thread(_resolve_static, cfg.web_dist, path, accept_gzip)

    return app


_COMPRESSIBLE = {".js", ".css", ".html", ".svg", ".json", ".map", ".txt", ".webmanifest"}
MAX_GZ_CACHE = 128
_gz_cache: OrderedDict[Path, tuple[float, bytes]] = OrderedDict()
_gz_lock = threading.Lock()


def _resolve_static(web_dist: Path, path: str, accept_gzip: bool) -> Response:
    dist = web_dist.resolve()
    index = dist / "index.html"
    if not index.is_file():
        return HTMLResponse(NOT_BUILT, headers={"Cache-Control": "no-cache"})
    if path:
        f = (dist / path).resolve()
        if f.is_relative_to(dist) and f.is_file():
            hashed = f.relative_to(dist).parts[0] == "assets"
            cache = "public, max-age=31536000, immutable" if hashed else "no-cache"
            return _static_file(f, accept_gzip, cache)
        if path.startswith("assets/"):
            raise ProblemError(404, "Not found", f"/{path} is not part of this build", "Reload the page")
    return _static_file(index, accept_gzip, "no-cache")


def _static_file(f: Path, accept_gzip: bool, cache_control: str) -> Response:
    """A web-app file, gzip-compressed (once per build file, bounded LRU cache) for clients that accept it:
    the initial JS is ~3x smaller on the wire. Other files and clients get the plain file."""
    headers = {"Cache-Control": cache_control}
    if f.suffix not in _COMPRESSIBLE:
        return FileResponse(f, headers=headers)
    headers["Vary"] = "Accept-Encoding"
    if not accept_gzip:
        return FileResponse(f, headers=headers)
    mtime = f.stat().st_mtime
    with _gz_lock:
        hit = _gz_cache.get(f)
        if hit is not None and hit[0] == mtime:
            _gz_cache.move_to_end(f)
            compressed = hit[1]
        else:
            compressed = None
    if compressed is None:
        compressed = gzip.compress(f.read_bytes(), compresslevel=6, mtime=0)
        with _gz_lock:
            _gz_cache[f] = (mtime, compressed)
            _gz_cache.move_to_end(f)
            while len(_gz_cache) > MAX_GZ_CACHE:
                _gz_cache.popitem(last=False)
    media = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
    if media.startswith("text/") or media == "application/javascript":
        media += "; charset=utf-8"
    return Response(compressed, media_type=media, headers={**headers, "Content-Encoding": "gzip"})


async def _drain(ws: WebSocket) -> None:
    """Read (and ignore) client messages until the socket closes."""
    while True:
        msg = await ws.receive()
        if msg["type"] == "websocket.disconnect":
            return
