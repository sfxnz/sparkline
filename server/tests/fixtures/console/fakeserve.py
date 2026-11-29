"""The serve endpoints of a fake sparkline-agent: ``add_serve(app, token, node_id)`` adds them to a
``make_fake_agent`` app.

Independent of sparkline.agent on purpose: the console is tested against the contract.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

GIB = 1 << 30


def serve_defaults() -> dict[str, Any]:
    """Per-agent knobs for the fake serve runner (app.state.serve)."""
    return {
        "missing": False,  # an agent from before 0.3.0: every serve route answers 404
        "enabled": None,  # None | Problem: why this node takes no serve request
        "owners": ["octo"],
        "hf_token": False,
        "free_bytes": 500 * GIB,
        "port_in_use": False,
        "plan_reject": None,  # None | status: answer POST /serve/plan with it
        "reject": None,  # None | status: answer POST /serve with it
        "start_s": 0.4,  # seconds from the start to "serving"
        "fail": False,  # fail at the end of the start instead
        "stop_s": 0.0,  # seconds of "stopping" before "stopped"
        "stuck": False,  # Docker cannot remove the container: a stop ends "failed"
        "stop_reject": None,  # None | status: answer POST /serve/{id}/stop with it
        "stream": True,  # push "serve" messages on the stream (else only GET reveals the state)
    }


PROBLEM = {"message": "The image could not be pulled", "cause": "manifest unknown", "fix": "Fix the digest"}


def add_serve(app: FastAPI, token: str, node_id: str) -> None:
    app.state.serve = serve_defaults()
    app.state.serve_current: dict | None = None  # NodeServeState (dict); None: no container
    app.state.serve_task: asyncio.Task | None = None
    app.state.serve_plans: list[dict] = []  # ServeStart bodies as received
    app.state.serve_starts: list[tuple[float, dict]] = []
    app.state.serve_stops: list[tuple[float, str]] = []
    app.state.serve_serving_ts: float | None = None
    app.state.serve_stopped_at = 0.0  # when a "stopping" serve becomes "stopped"

    def refusal(request: Request, status: int | None = None) -> JSONResponse | None:
        if request.headers.get("authorization") != f"Bearer {token}":
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
        knobs = app.state.serve
        if knobs["missing"]:
            return JSONResponse({"detail": "Not Found"}, status_code=404)
        if status is not None:
            problem = {"message": f"{node_id} refused", "cause": f"HTTP {status}", "fix": "Fix the node"}
            return JSONResponse({"problem": problem}, status_code=status)
        return None

    def push() -> None:
        if app.state.serve["stream"]:
            msg = json.dumps({"type": "serve", "node_id": node_id, "serve": app.state.serve_current})
            for q in app.state.bench_queues:
                q.put_nowait(msg)

    async def runner() -> None:
        st, knobs = app.state.serve_current, app.state.serve
        st.update(phase="Pulling the image", log_tail=["pulling"])
        push()
        await asyncio.sleep(knobs["start_s"])
        if knobs["fail"]:
            st.update(status="failed", phase="Failed", error=PROBLEM, finished_ts=time.time())
        else:
            st.update(status="serving", phase="Serving")
            app.state.serve_serving_ts = time.time()
        push()

    @app.get("/api/v1/serve")
    async def serve_info(request: Request, port: int | None = None):
        if (refused := refusal(request)) is not None:
            return refused
        knobs = app.state.serve
        return {
            "enabled": knobs["enabled"],
            "owners": knobs["owners"],
            "hf_cache": "/srv/hf",
            "hf_cache_free_bytes": knobs["free_bytes"],
            "hf_token": knobs["hf_token"],
            "current": app.state.serve_current,
            "port_in_use": None if port is None else knobs["port_in_use"],
        }

    @app.post("/api/v1/serve/plan")
    async def serve_plan(request: Request):
        if (refused := refusal(request, app.state.serve["plan_reject"])) is not None:
            return refused
        req = await request.json()
        app.state.serve_plans.append(req)
        name = f"sparkline-serve-{req['serve_id']}-r{req['facts']['rank']}"
        return {"steps": [{"kind": "run", "argv": ["docker", "run", "-d", "--name", name, node_id]}]}

    @app.post("/api/v1/serve")
    async def serve_start(request: Request):
        if (refused := refusal(request, app.state.serve["reject"])) is not None:
            return refused
        req = await request.json()
        app.state.serve_starts.append((time.time(), req))
        app.state.serve_current = {
            "serve_id": req["serve_id"],
            "owner": req["owner"],
            "repo": req["repo"],
            "sha": req["sha"],
            "node_id": node_id,
            "rank": req["facts"]["rank"],
            "port": 8000,
            "status": "starting",
            "phase": "Starting",
            "started_ts": time.time(),
        }
        app.state.serve_task = asyncio.create_task(runner())
        return JSONResponse(app.state.serve_current, status_code=202)

    @app.post("/api/v1/serve/{serve_id}/stop")
    async def serve_stop(serve_id: str, request: Request):
        app.state.serve_stops.append((time.time(), serve_id))
        if (refused := refusal(request, app.state.serve["stop_reject"])) is not None:
            return refused
        st = app.state.serve_current
        if st is None or st["serve_id"] != serve_id:
            # As sparkline-agent answers for an id the node holds nothing of: "stopped", and nothing else.
            unknown = {"owner": "", "repo": "", "sha": "", "rank": 0, "port": 0}
            stopped = {"serve_id": serve_id, "node_id": node_id, "status": "stopped", "phase": "Stopped"}
            return JSONResponse(unknown | stopped, status_code=202)
        if st["status"] in ("starting", "serving"):
            app.state.serve_task.cancel()
            st.update(status="stopping", phase="Stopping")
            app.state.serve_stopped_at = time.time() + app.state.serve["stop_s"]
        if st["status"] == "stopping" and time.time() >= app.state.serve_stopped_at:
            if app.state.serve["stuck"]:
                st.update(status="failed", phase="Failed", error=PROBLEM, finished_ts=time.time())
            else:
                st.update(status="stopped", phase="Stopped", finished_ts=time.time())
            push()
        return JSONResponse(st, status_code=202)
