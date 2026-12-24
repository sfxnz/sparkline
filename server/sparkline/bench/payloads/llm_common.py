"""Shared streaming and measurement helpers for LLM benchmark payloads (stdlib only)."""

from __future__ import annotations

import contextlib
import http.client
import json
import socket
import threading
from typing import TYPE_CHECKING, cast
from urllib.parse import urlsplit

if TYPE_CHECKING or __package__:  # imported by model-server discovery
    from .benchlib import fail, log
else:  # benchmark payloads run as standalone scripts
    from benchlib import fail, log

GENERIC_OWNERS = {"", "system", "openai", "organization-owner", "user", "owner"}
HTTP_MAX_BYTES = 8 << 20  # 8 MiB cap on JSON responses (/v1/models, etc.)
LINE_MAX_BYTES = 2 << 20  # 2 MiB cap on a single SSE line

LOCK = threading.Lock()  # slots, level counters, and OPEN
STOP = threading.Event()  # set on SIGTERM: workers take no more requests and record nothing
OPEN: set[socket.socket] = set()  # sockets of requests in flight, shut down on SIGTERM so reads return


def peak_overlap(spans: list[tuple[float, float, int]]) -> int:
    """Peak distinct slots producing text over (first arrival, last arrival, slot) spans."""
    events: list[tuple[float, int, int]] = []
    for first, last, slot in spans:
        if first < last:
            events.extend(((first, 1, slot), (last, -1, slot)))
    active: dict[int, int] = {}
    peak = 0
    # Ends sort before starts at the same time, so touching intervals never count as overlap.
    for _, delta, slot in sorted(events):
        active[slot] = active.get(slot, 0) + delta
        if not active[slot]:
            del active[slot]
        peak = max(peak, len(active))
    return peak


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


def served_context_tokens(entry: dict) -> int | None:
    """Per-request window advertised by vLLM or llama.cpp. Neither the training length
    nor a generic context_length establishes what the running server can accept."""
    meta = entry.get("meta")
    candidates = (entry.get("max_model_len"), meta.get("n_ctx") if isinstance(meta, dict) else None)
    limits = {n for n in candidates if type(n) is int and 0 < n < 2**53}
    return limits.pop() if len(limits) == 1 else None


def endpoint_model_info(base: str, wanted: str, *, log_it: bool = True) -> tuple[str, str, int | None]:
    """Resolve the model, engine and optional served window with a single /v1/models request."""
    try:
        models, headers = get_json(base, "/v1/models")
    except (OSError, ValueError, http.client.HTTPException) as e:
        fail(
            "LLM endpoint unreachable",
            f"{base}/v1/models: {e}",
            "Check that the server is running and serves the OpenAI API at that address",
        )
    data = models.get("data")
    entries = data if isinstance(data, list) else []
    first = entries[0].get("id") if entries and isinstance(entries[0], dict) else None
    model = wanted or (first if isinstance(first, str) else "")
    if not model:
        fail("No model to test", "/v1/models listed no models and none was given", "Set the model parameter")
    matches = [m for m in entries if isinstance(m, dict) and m.get("id") == model]
    # An alias or duplicate ID may map to different backends. Never borrow another model's limit.
    context = served_context_tokens(matches[0]) if len(matches) == 1 else None
    owner = matches[0].get("owned_by") if matches else None
    owner = owner if isinstance(owner, str) else ""
    engine = owner if owner.lower() not in GENERIC_OWNERS else headers.get("server", "")
    engine = engine.split("/")[0] or "unknown engine"
    if log_it:
        log(f"model {model}, engine {engine} (owned_by={owner!r}, server={headers.get('server')!r})")
    return model, engine, context


def endpoint_model(base: str, wanted: str, *, log_it: bool = True) -> tuple[str, str]:
    """Model and engine for payloads that do not need the server's context window."""
    model, engine, _ = endpoint_model_info(base, wanted, log_it=log_it)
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
