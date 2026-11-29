"""Bounded Docker Engine API client over its Unix domain socket, with a short TTL container cache."""

from __future__ import annotations

import json
import socket
import threading
import time
from collections.abc import Callable
from typing import Any

DOCKER_SOCK = "/var/run/docker.sock"
DOCKER_MAX_BYTES = 16 << 20  # 16 MiB cap on any Docker API response
DOCKER_TTL_S = 30.0
_SOCK_CLOEXEC = getattr(socket, "SOCK_CLOEXEC", 0)


def _docker_raw(
    method: str,
    path: str,
    sock_path: str = DOCKER_SOCK,
    timeout: float = 2.0,
    max_bytes: int = DOCKER_MAX_BYTES,
) -> tuple[int, bytes]:
    deadline = time.monotonic() + timeout
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | _SOCK_CLOEXEC) as s:
        s.settimeout(timeout)
        s.connect(sock_path)
        s.sendall(f"{method} {path} HTTP/1.0\r\nHost: docker\r\n\r\n".encode())
        chunks: list[bytes] = []
        total = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"docker API {path}: timed out after {timeout:g} s")
            s.settimeout(remaining)
            b = s.recv(65536)
            if not b:
                break
            total += len(b)
            if total > max_bytes:
                raise OSError(f"docker API {path}: response exceeded {max_bytes} bytes")
            chunks.append(b)
    head, sep, body = b"".join(chunks).partition(b"\r\n\r\n")
    if not sep:
        raise OSError(f"docker API {path}: incomplete HTTP response")
    status_line = head.split(b"\r\n", 1)[0]
    parts = status_line.split(b" ", 2)
    if len(parts) < 2 or not parts[1].isdigit():
        raise OSError(f"docker API {path}: malformed status {status_line.decode(errors='replace')}")
    return int(parts[1]), body


def docker_request(
    method: str,
    path: str,
    sock_path: str = DOCKER_SOCK,
    timeout: float = 2.0,
    max_bytes: int = DOCKER_MAX_BYTES,
) -> tuple[int, Any]:
    """Bounded HTTP/1.0 request to the Docker Engine API. Returns (status, parsed JSON body or None)."""
    status, body = _docker_raw(method, path, sock_path=sock_path, timeout=timeout, max_bytes=max_bytes)
    try:
        return status, json.loads(body) if body.strip() else None
    except ValueError:
        return status, None


def docker_get(path: str, sock_path: str = DOCKER_SOCK, timeout: float = 1.0) -> Any:
    """GET a Docker Engine API endpoint and return its parsed JSON body; raises OSError on non-200."""
    status, body = _docker_raw("GET", path, sock_path=sock_path, timeout=timeout)
    if status != 200:
        raise OSError(f"docker API {path}: HTTP {status}")
    return json.loads(body)


class CachedDocker:
    """Thread-safe TTL cache around ``docker_get`` so procs, llm and info share /containers/json reads."""

    def __init__(
        self,
        fetch: Callable[[str], Any] = docker_get,
        ttl_s: float = DOCKER_TTL_S,
        cached_paths: frozenset[str] = frozenset({"/containers/json"}),
    ) -> None:
        self._fetch = fetch
        self._ttl_s = ttl_s
        self._cached_paths = cached_paths
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, Any]] = {}

    def __call__(self, path: str) -> Any:
        if path not in self._cached_paths:
            return self._fetch(path)
        now = time.monotonic()
        with self._lock:
            entry = self._cache.get(path)
            if entry is not None and now - entry[0] < self._ttl_s:
                return entry[1]
        result = self._fetch(path)
        with self._lock:
            self._cache[path] = (time.monotonic(), result)
        return result

    def invalidate(self, path: str | None = None) -> None:
        with self._lock:
            if path is None:
                self._cache.clear()
            else:
                self._cache.pop(path, None)
