"""Shared async subprocess, shielded cleanup, and throttled publishing primitives for agent runners."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import re
import signal
import time
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

_LINE_SPLIT = re.compile(rb"[\r\n]")


async def terminate_process_group(proc: asyncio.subprocess.Process, kill_grace_s: float) -> bool:
    """SIGTERM the process group, SIGKILL it after ``kill_grace_s``; also reaps stragglers.

    Returns True if the process was still running when called (it was signalled rather than exiting on its
    own). Always finishes SIGKILL + reap even if cancelled during the grace wait.
    """
    killed = proc.returncode is None
    try:
        if killed:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(proc.pid, signal.SIGTERM)
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(asyncio.shield(proc.wait()), kill_grace_s)
    finally:  # even if cancelled during the grace wait: never leave a process that ignores SIGTERM
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)  # children left in the group (leader may be gone already)
        if proc.returncode is None:
            await proc.wait()
    return killed


async def read_chunked_lines(
    stream: asyncio.StreamReader,
    on_line: Callable[[bytes], None],
    *,
    chunk_size: int = 65536,
    max_line_bytes: int = 4096,
) -> None:
    """Read ``stream`` in bounded chunks, splitting on ``\\r`` and ``\\n`` so progress bars or huge lines
    never raise ``ValueError`` (unlike ``StreamReader.readline``).

    If an unterminated line grows past ``max_line_bytes``, only the trailing ``max_line_bytes`` bytes are
    retained so memory stays bounded.
    """
    rest = b""
    while chunk := await stream.read(chunk_size):
        *whole, rest = _LINE_SPLIT.split(rest + chunk)
        for raw in whole:
            if len(raw) > max_line_bytes:
                raw = raw[-max_line_bytes:]
            on_line(raw)
        if len(rest) > max_line_bytes:
            rest = rest[-max_line_bytes:]
    if rest:
        on_line(rest)


async def run_command_lines(
    argv: list[str],
    *,
    on_line: Callable[[bytes], None] | None = None,
    timeout: float | None = None,
    kill_grace_s: float = 5.0,
    cwd: str | Path | None = None,
    env: dict[str, str] | None = None,
    max_line_bytes: int = 4096,
    stderr_devnull: bool = False,
) -> tuple[int, bool, bool]:
    """Run ``argv`` in its own session, feeding lines to ``on_line``.

    Returns ``(returncode, timed_out, killed)``. Guarantees process-group termination and reaping on timeout,
    cancellation, or normal exit. Raises ``OSError`` if spawning fails.
    """
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL if stderr_devnull else asyncio.subprocess.STDOUT,
        start_new_session=True,
        cwd=cwd,
        env=env,
    )
    assert proc.stdout is not None
    timed_out = False
    killed = False
    rc = 124
    try:
        async with asyncio.timeout(timeout):
            if on_line is not None:
                await read_chunked_lines(proc.stdout, on_line, max_line_bytes=max_line_bytes)
            else:
                while await proc.stdout.read(65536):
                    pass
            rc = await proc.wait()
    except TimeoutError:
        timed_out = True
    finally:
        killed = await terminate_process_group(proc, kill_grace_s)
    return rc, timed_out, killed


async def shielded_cleanup(coro: Coroutine[Any, Any, None], label: str) -> None:
    """Run ``coro`` to completion even if the calling task receives repeated ``CancelledError``s.

    Swallows exceptions after logging so cleanup never breaks caller bookkeeping.
    """
    task = asyncio.ensure_future(coro)
    while True:
        try:
            await asyncio.shield(task)
            return
        except asyncio.CancelledError:
            cur = asyncio.current_task()
            if cur is not None:
                cur.uncancel()
            if task.done():
                return
        except Exception:
            log.exception("%s failed", label)
            return


class ThrottledPublisher[T]:
    """Publish state updates at most once per ``min_interval_s`` (monotonic clock), or immediately."""

    def __init__(
        self,
        publish: Callable[[T], None],
        *,
        min_interval_s: float = 0.5,
        label: str = "state",
    ) -> None:
        self._publish = publish
        self._min_interval_s = min_interval_s
        self._label = label
        self._last_pub = 0.0
        self._pending: asyncio.TimerHandle | None = None
        self._pending_item: T | None = None

    def schedule(self, item: T, *, immediate: bool = False) -> None:
        now = time.monotonic()
        if immediate or self._last_pub == 0.0 or now - self._last_pub >= self._min_interval_s:
            self.flush(item)
        else:
            self._pending_item = item
            if self._pending is None:
                delay = max(0.0, self._min_interval_s - (now - self._last_pub))
                self._pending = asyncio.get_running_loop().call_later(delay, self._fire)

    def _fire(self) -> None:
        self._pending = None
        item = self._pending_item
        self._pending_item = None
        if item is not None:
            self.flush(item)

    def flush(self, item: T) -> None:
        if self._pending is not None:
            self._pending.cancel()
            self._pending = None
        self._pending_item = None
        self._last_pub = time.monotonic()
        try:
            self._publish(item)
        except Exception:
            log.exception("publishing %s failed", self._label)

    def cancel(self) -> None:
        if self._pending is not None:
            self._pending.cancel()
            self._pending = None
        self._pending_item = None
