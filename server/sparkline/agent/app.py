"""sparkline-agent HTTP/WS API."""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import ipaddress
import os
import re
import tempfile
import time
from collections import deque
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Body, Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationError

from ..common.recommendations import BY_ID
from ..common.schema import (
    BenchSpec,
    BenchStartRequest,
    NodeBenchState,
    NodeInfo,
    NodeRecommendations,
    NodeServeInfo,
    NodeServeState,
    Problem,
    Sample,
    ServeStart,
)
from . import recommend
from .bench.runner import BenchRunner, Rejected
from .sampler import Sampler
from .serve import ServeRunner
from .workload import WorkloadCoordinator

PING_EVERY_S = 15.0
WS_SEND_TIMEOUT_S = 10.0
INFO_CACHE_TTL_S = 30.0
FAIL_LIMIT = 10  # wrong bearer tokens per minute per client IP (the console's sign-in limit)
FAIL_WINDOW_S = 60.0
MAX_FAILURE_HOSTS = 4096
UPDATE_PATH_UNIT = Path("etc/systemd/system/sparkline-update.path")
SERVE_ID = re.compile(r"[0-9a-z]{1,40}")  # as ServeStart.serve_id: it is written into a docker filter


def update_request_file(root: Path) -> Path | None:
    """The file whose existence starts sparkline-update.service as root, from the PathExists= of the path unit
    that install.sh agent installed under root, or None if there is no such unit."""
    try:
        unit = (root / UPDATE_PATH_UNIT).read_text()
    except OSError:
        return None
    m = re.search(r"^PathExists=(/\S+)$", unit, re.MULTILINE)
    return root / m[1].lstrip("/") if m else None


def write_request(path: Path) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    os.close(fd)
    os.replace(tmp, path)


def _token_ok(expected: str, got: str | None) -> bool:
    if not expected:
        return True  # tokenless mode is only allowed on loopback (enforced by main)
    return got is not None and hmac.compare_digest(got.encode(), expected.encode())


def _local_only(host: str | None, origin: str | None) -> bool:
    """Tokenless mode: only requests addressed to a loopback name and not sent by a web page.

    Blocks DNS rebinding (a page whose hostname resolves to 127.0.0.1 sends its own Host) and any browser
    request (browsers send Origin on cross-site requests, POSTs and WebSockets; the console never does).
    """
    if origin:
        return False
    try:
        name = urlsplit(f"//{host or ''}").hostname or ""
        return name == "localhost" or ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


def _bearer(header: str | None) -> str | None:
    if header and header[:7].lower() == "bearer ":
        return header[7:].strip()
    return None


def create_app(
    sampler: Sampler,
    info: Callable[[], NodeInfo],
    token: str,
    manage_sampler: bool = True,
    bench: BenchRunner | None = None,
    close: Callable[[], None] = lambda: None,
    update_root: Path | None = None,
    machine: recommend.Host | None = None,
    serve: ServeRunner | None = None,
    read_token: str = "",
) -> FastAPI:
    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        if manage_sampler:
            sampler.start()
        if bench is not None:
            await bench.sweep()  # containers / work dirs a killed agent left behind
        if serve is not None:
            await serve.resume()  # a serve outlives the agent: it is found again, never removed
        yield
        # Here, not after uvicorn.run returns: uvicorn re-raises SIGTERM once shutdown ends, and its default
        # action ends the process before any code after run() executes.
        try:
            if serve is not None:
                await serve.shutdown()  # stops a start in progress; a recipe that serves stays up
            if bench is not None:
                await bench.shutdown()  # cancels a running job: kills its processes, removes containers/files
            if manage_sampler:
                await sampler.stop()
        finally:
            close()

    app = FastAPI(title="sparkline-agent", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    coordinator = WorkloadCoordinator(sampler.node_id if sampler is not None else "")
    if bench is not None:
        bench.bind_coordinator(coordinator)
    if serve is not None:
        serve.bind_coordinator(coordinator)
    app.state.coordinator = coordinator

    failures: dict[str, deque[float]] = {}

    def _prune_failures(now: float) -> None:
        cutoff = now - FAIL_WINDOW_S
        stale = [h for h, q in failures.items() if not q or q[-1] < cutoff]
        for h in stale:
            del failures[h]
        while len(failures) >= MAX_FAILURE_HOSTS:
            failures.pop(next(iter(failures)))

    def recent_failures(host: str, now: float) -> deque[float] | None:
        """Wrong tokens from this client IP in the last minute, or None if none are active."""
        q = failures.get(host)
        if q is None:
            return None
        cutoff = now - FAIL_WINDOW_S
        while q and q[0] < cutoff:
            q.popleft()
        if not q:
            del failures[host]
            return None
        return q

    def token_check(host: str, got: str | None, *, allow_read: bool = False) -> int:
        """200, 401 (wrong or missing token, counted) or 429 (too many wrong tokens from this IP)."""
        if not token:
            return 200
        now = time.monotonic()
        q = recent_failures(host, now)
        if q is not None and len(q) >= FAIL_LIMIT:
            return 429
        if _token_ok(token, got) or (allow_read and read_token and _token_ok(read_token, got)):
            return 200
        if q is None:
            if len(failures) >= MAX_FAILURE_HOSTS:
                _prune_failures(now)
            q = deque()
            failures[host] = q
        q.append(now)
        return 401

    def _check_auth(request: Request, *, allow_read: bool) -> None:
        if not token and not _local_only(request.headers.get("host"), request.headers.get("origin")):
            raise HTTPException(403, "This agent has no token: it only answers local, non-browser requests")
        status = token_check(
            request.client.host if request.client else "?",
            _bearer(request.headers.get("authorization")),
            allow_read=allow_read,
        )
        if status == 429:
            raise HTTPException(429, f"Too many wrong tokens: {FAIL_LIMIT} per minute allowed")
        if status != 200:
            raise HTTPException(
                401, "Missing or invalid bearer token", headers={"WWW-Authenticate": "Bearer"}
            )

    def auth(request: Request) -> None:
        _check_auth(request, allow_read=False)

    def auth_read(request: Request) -> None:
        _check_auth(request, allow_read=True)

    @app.get("/healthz")
    async def healthz() -> dict:
        latest = sampler.latest
        return {"ok": True, "node_id": sampler.node_id, "last_sample_ts": latest.ts if latest else None}

    info_lock = asyncio.Lock()
    info_cache: tuple[float, NodeInfo, bytes, str] | None = None

    def _build_info() -> tuple[NodeInfo, str]:
        node_info = info()
        return node_info, node_info.model_dump_json()

    async def _get_cached_info() -> tuple[NodeInfo, bytes, str]:
        nonlocal info_cache
        now = time.monotonic()
        if info_cache is not None and info_cache[0] > now:
            return info_cache[1], info_cache[2], info_cache[3]
        async with info_lock:
            now = time.monotonic()
            if info_cache is not None and info_cache[0] > now:
                return info_cache[1], info_cache[2], info_cache[3]
            node_info, raw_json = await asyncio.to_thread(_build_info)
            hello_payload = '{"type":"hello","info":' + raw_json + "}"
            raw_bytes = raw_json.encode()
            info_cache = (time.monotonic() + INFO_CACHE_TTL_S, node_info, raw_bytes, hello_payload)
            return node_info, raw_bytes, hello_payload

    @app.get("/api/v1/info", dependencies=[Depends(auth_read)], response_model=None)
    async def get_info() -> Response:
        _, raw_bytes, _ = await _get_cached_info()
        return Response(raw_bytes, media_type="application/json")

    @app.get("/api/v1/snapshot", dependencies=[Depends(auth_read)], response_model=None)
    async def snapshot() -> Sample | JSONResponse:
        if sampler.latest is None:
            return JSONResponse({"detail": "No sample collected yet"}, status_code=503)
        return sampler.latest

    @app.get("/api/v1/history", dependencies=[Depends(auth_read)], response_model=None)
    async def history(
        keys: str = "",
        from_: float | None = Query(None, alias="from"),
        to: float | None = None,
        points: int = Query(600, ge=1, le=5000),
    ) -> Response:
        key_list = [k for k in (s.strip() for s in keys.split(",")) if k] or None
        if from_ is not None and to is not None and from_ >= to:
            raise HTTPException(400, "'from' must be earlier than 'to'")
        raw_json = await sampler.history_json(key_list, from_, to, points)
        return Response(raw_json, media_type="application/json")

    @app.delete("/api/v1/history", dependencies=[Depends(auth)])
    async def delete_history(body: Annotated[dict, Body()]) -> dict:
        if body.get("confirm") != "DELETE":
            raise HTTPException(400, 'Send {"confirm": "DELETE"} to erase all stored history on this node')
        await sampler.clear_history()
        return {"ok": True}

    def problem(status: int, p: Problem) -> JSONResponse:
        return JSONResponse({"problem": p.model_dump()}, status_code=status)

    @app.post("/api/v1/update", dependencies=[Depends(auth)], status_code=202, response_model=None)
    async def request_update() -> dict | JSONResponse:
        """Ask this node's root helper to install the latest release. The request carries nothing else."""
        request = (
            await asyncio.to_thread(update_request_file, update_root) if update_root is not None else None
        )
        if request is None:
            return problem(
                501,
                Problem(
                    message=f"{sampler.node_id} cannot update itself",
                    cause=f"/{UPDATE_PATH_UNIT} is not installed",
                    fix="Update it the way it was installed, or reinstall it with install.sh agent",
                ),
            )
        if (busy := coordinator.check_update()) is not None:
            return problem(409, busy)
        try:
            await asyncio.to_thread(write_request, request)
        except OSError as e:
            return problem(500, Problem(message="Cannot write the update request", cause=str(e), fix=""))
        return {"ok": True}

    if machine is not None:

        @app.get("/api/v1/recommendations", dependencies=[Depends(auth)])
        async def recommendations() -> NodeRecommendations:
            return await asyncio.to_thread(recommend.node_recommendations, machine, sampler.node_id)

        async def request_tune(rec_id: str, verb: str) -> dict | JSONResponse:
            """Ask this node's root helper to apply or undo one setting. The request is an empty file whose
            name is a catalog id and the verb: nothing the caller sent goes into it."""
            rec = BY_ID.get(rec_id)
            if rec is None:
                raise HTTPException(404, f"No recommendation {rec_id!r}")
            if not rec.one_click:
                return problem(
                    409,
                    Problem(
                        message=f"{rec.title} is not a one-click setting",
                        cause="It takes steps that Sparkline does not run: a firmware change or a reboot",
                        fix=f"Type the commands shown for it on {sampler.node_id}",
                    ),
                )
            try:
                requests = await asyncio.to_thread(recommend.request_dir, machine.root)
            except OSError as e:
                return problem(
                    500,
                    Problem(
                        message="Cannot check the tuning helper",
                        cause=str(e),
                        fix=f"Check permissions on /etc/systemd/system on {sampler.node_id}",
                    ),
                )
            if requests is None:
                return problem(501, recommend.no_helper(sampler.node_id))
            if (busy := coordinator.check_tune()) is not None:
                return problem(409, busy)
            # The page offers Apply and Undo only where they fit. The node holds every caller to the same.
            if verb == "apply":
                state, detail = await asyncio.to_thread(recommend.read, machine, rec.id)
                refusal = recommend.cannot_apply(rec, sampler.node_id, state, detail)
            else:
                refusal = (
                    None
                    if await asyncio.to_thread(machine.recorded, rec.id)
                    else recommend.cannot_undo(rec, sampler.node_id)
                )
            if refusal is not None:
                return problem(409, refusal)
            try:
                await asyncio.to_thread((requests / f"{rec.id}.{verb}").touch, 0o600)
            except OSError as e:
                return problem(500, Problem(message="Cannot write the request", cause=str(e), fix=""))
            return {"ok": True}

        @app.post(
            "/api/v1/recommendations/{rec_id}/apply",
            dependencies=[Depends(auth)],
            status_code=202,
            response_model=None,
        )
        async def apply_recommendation(rec_id: str) -> dict | JSONResponse:
            return await request_tune(rec_id, "apply")

        @app.post(
            "/api/v1/recommendations/{rec_id}/undo",
            dependencies=[Depends(auth)],
            status_code=202,
            response_model=None,
        )
        async def undo_recommendation(rec_id: str) -> dict | JSONResponse:
            return await request_tune(rec_id, "undo")

    if bench is not None:

        @app.get("/api/v1/bench/catalog", dependencies=[Depends(auth)])
        async def bench_catalog() -> list[BenchSpec]:
            return await bench.catalog()

        @app.post("/api/v1/bench/runs", dependencies=[Depends(auth)], status_code=202, response_model=None)
        async def bench_start(body: Annotated[dict, Body()]) -> NodeBenchState | JSONResponse:
            try:
                req = BenchStartRequest.model_validate(body)
            except ValidationError as e:
                return JSONResponse(
                    {"problem": {"message": "Invalid benchmark request", "cause": str(e), "fix": ""}},
                    status_code=422,
                )
            try:
                return await bench.start(req)
            except Rejected as e:
                return problem(e.status, e.problem)

        @app.get("/api/v1/bench/runs/{run_id}", dependencies=[Depends(auth)])
        async def bench_get(run_id: str) -> NodeBenchState:
            st = bench.get(run_id)
            if st is None:
                raise HTTPException(404, f"No benchmark run {run_id} on this node")
            return st

        @app.post("/api/v1/bench/runs/{run_id}/cancel", dependencies=[Depends(auth)], status_code=202)
        async def bench_cancel(run_id: str) -> NodeBenchState:
            st = bench.cancel(run_id)
            if st is None:
                raise HTTPException(404, f"No benchmark run {run_id} on this node")
            return st

    if serve is not None:

        def serve_request(body: dict) -> ServeStart | JSONResponse:
            try:
                return ServeStart.model_validate(body)
            except ValidationError as e:
                return problem(422, Problem(message="Invalid serve request", cause=str(e), fix=""))

        @app.get("/api/v1/serve", dependencies=[Depends(auth)])
        async def serve_info(port: Annotated[int | None, Query(ge=1, le=65535)] = None) -> NodeServeInfo:
            return await serve.info(port)

        @app.post("/api/v1/serve/plan", dependencies=[Depends(auth)], response_model=None)
        async def serve_plan(body: Annotated[dict, Body()]) -> dict | JSONResponse:
            req = serve_request(body)
            if isinstance(req, JSONResponse):
                return req
            try:
                return {"steps": await serve.plan(req)}
            except Rejected as e:
                return problem(e.status, e.problem)

        @app.post("/api/v1/serve", dependencies=[Depends(auth)], status_code=202, response_model=None)
        async def serve_start(body: Annotated[dict, Body()]) -> NodeServeState | JSONResponse:
            req = serve_request(body)
            if isinstance(req, JSONResponse):
                return req
            try:
                return await serve.start(req)
            except Rejected as e:
                return problem(e.status, e.problem)

        @app.post(
            "/api/v1/serve/{serve_id}/stop",
            dependencies=[Depends(auth)],
            status_code=202,
            response_model=None,
        )
        async def serve_stop(serve_id: str) -> NodeServeState | JSONResponse:
            if not SERVE_ID.fullmatch(serve_id):
                return problem(
                    422, Problem(message="Invalid serve id", cause=repr(serve_id[:80]), fix="Use 0-9 and a-z")
                )
            try:
                return await serve.stop(serve_id)
            except Rejected as e:
                return problem(e.status, e.problem)

    @app.websocket("/api/v1/stream")
    async def stream(ws: WebSocket) -> None:
        got = _bearer(ws.headers.get("authorization")) or ws.query_params.get("token")
        local = token or _local_only(ws.headers.get("host"), ws.headers.get("origin"))
        if not local or token_check(ws.client.host if ws.client else "?", got, allow_read=True) != 200:
            await ws.close(code=1008)  # before accept -> HTTP 403 to the client
            return
        await ws.accept()
        q = sampler.subscribe()

        async def drain() -> None:  # read (and ignore) client messages so disconnects are noticed
            with contextlib.suppress(WebSocketDisconnect, RuntimeError):
                while True:
                    msg = await ws.receive()
                    if msg["type"] == "websocket.disconnect":
                        return

        async def send_bounded(payload: str) -> None:
            await asyncio.wait_for(ws.send_text(payload), timeout=WS_SEND_TIMEOUT_S)

        reader = asyncio.create_task(drain())
        try:
            _, _, hello_payload = await _get_cached_info()
            await send_bounded(hello_payload)
            next_ping = time.monotonic() + PING_EVERY_S
            while not reader.done():
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=max(0.0, next_ping - time.monotonic()))
                except TimeoutError:
                    await send_bounded(f'{{"type":"ping","ts":{time.time():.3f}}}')
                    next_ping = time.monotonic() + PING_EVERY_S
                else:
                    await send_bounded(msg)
        except (WebSocketDisconnect, RuntimeError, TimeoutError):
            pass
        finally:
            sampler.unsubscribe(q)
            reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await reader

    return app
