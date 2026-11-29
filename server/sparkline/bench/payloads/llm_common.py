"""Shared HTTP/SSE/socket helpers for LLM benchmark payloads (stdlib only; runs on the host)."""

from __future__ import annotations

import contextlib
import http.client
import json
import socket
import threading
from typing import cast
from urllib.parse import urlsplit

from benchlib import fail, log

GENERIC_OWNERS = {"", "system", "openai", "organization-owner", "user", "owner"}
HTTP_MAX_BYTES = 8 << 20  # 8 MiB cap on JSON responses (/v1/models, etc.)
LINE_MAX_BYTES = 2 << 20  # 2 MiB cap on a single SSE line

LOCK = threading.Lock()  # slots, level counters, and OPEN
STOP = threading.Event()  # set on SIGTERM: workers take no more requests and record nothing
OPEN: set[socket.socket] = set()  # sockets of requests in flight, shut down on SIGTERM so reads return


def http_error(status: int, body: bytes) -> str:
    """An endpoint's error, without echoing what it sent back: only an OpenAI-style error message is shown.
    Anything else (an HTML page, another service's data) stays out of the run record and the browser."""
    try:
        obj = json.loads(body)
    except ValueError:
        obj = None
    msg = None
    if isinstance(obj, dict):
        err = obj.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            msg = err["message"]
        elif obj.get("object") == "error" and isinstance(obj.get("message"), str):  # vLLM
            msg = obj["message"]
    return f"HTTP {status}: {msg[:200]}" if msg else f"HTTP {status} (not an OpenAI error; body not shown)"


def connect(base: str, timeout: float) -> tuple[http.client.HTTPConnection, str]:
    u = urlsplit(base)
    cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    return cls(cast(str, u.hostname), u.port, timeout=timeout), u.path.rstrip("/")


def get_json(base: str, path: str, *, max_bytes: int = HTTP_MAX_BYTES) -> tuple[dict, dict]:
    conn, prefix = connect(base, 10)
    try:
        conn.request("GET", prefix + path, headers={"Accept": "application/json"})
        r = conn.getresponse()
        body = r.read(max_bytes + 1)
        if len(body) > max_bytes:
            raise OSError(f"GET {path} response exceeded {max_bytes} bytes")
        if r.status != 200:
            raise OSError(f"GET {path} returned {http_error(r.status, body)}")
        data = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError(f"GET {path} returned non-object JSON")
        return data, {k.lower(): v for k, v in r.getheaders()}
    finally:
        conn.close()


def endpoint_model(base: str, wanted: str, *, log_it: bool = True) -> tuple[str, str]:
    """Query /v1/models and return (model_id, engine_label); fails the payload if unreachable or empty."""
    try:
        models, headers = get_json(base, "/v1/models")
    except (OSError, ValueError, http.client.HTTPException) as e:
        fail(
            "LLM endpoint unreachable",
            f"{base}/v1/models: {e}",
            "Check that the server is running and serves the OpenAI API at that address",
        )
    entries = models.get("data") or []
    model = wanted or (entries[0]["id"] if entries else "")
    if not model:
        fail("No model to test", "/v1/models listed no models and none was given", "Set the model parameter")
    owner = next((m.get("owned_by", "") for m in entries if isinstance(m, dict) and m.get("id") == model), "")
    engine = owner if owner.lower() not in GENERIC_OWNERS else headers.get("server", "")
    engine = engine.split("/")[0] or "unknown engine"
    if log_it:
        log(f"model {model}, engine {engine} (owned_by={owner!r}, server={headers.get('server')!r})")
    return model, engine


def read_bounded_line(r: http.client.HTTPResponse, max_bytes: int = LINE_MAX_BYTES) -> bytes:
    """Read one line up to ``max_bytes`` bytes; raises ValueError if a line exceeds the cap."""
    line = r.readline(max_bytes + 1)
    if len(line) > max_bytes:
        raise ValueError(f"response line exceeded {max_bytes} bytes")
    return line


def register_socket(sock: socket.socket | None) -> bool:
    """Track an active socket for SIGTERM shutdown; returns False if STOP was already set."""
    if sock is None:
        return not STOP.is_set()
    with LOCK:
        if STOP.is_set():
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
            return False
        OPEN.add(sock)
        return True


def unregister_socket(sock: socket.socket | None) -> None:
    if sock is not None:
        with LOCK:
            OPEN.discard(sock)


def shutdown_open_sockets() -> None:
    """Signal STOP and shut down every open request socket so blocked reads unwind immediately."""
    STOP.set()
    with LOCK:
        socks = list(OPEN)
    for sock in socks:
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)
