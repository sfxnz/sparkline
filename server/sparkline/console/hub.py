"""Fan-out of live messages to browser WebSocket clients with bounded per-client queues.

Samples and pings are droppable (oldest dropped first under backpressure); node_status and event messages
are never dropped. A client whose priority queue still overflows (in messages or bytes), or whose socket
stalls past ``SEND_TIMEOUT_S``, transitions explicitly to ``CLOSING`` -> ``CLOSED`` and is disconnected
rather than buffered forever.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections import deque
from collections.abc import Mapping
from enum import Enum
from typing import Any, Protocol

from ..common.wire import BatchSample, MetricRegistry, encode_batch

log = logging.getLogger("sparkline.console.hub")

SAMPLE_QUEUE = 64  # ~20 s of 3 nodes at 1 Hz
PRIORITY_QUEUE = 2000
PRIORITY_BYTES = 32 * 2**20  # bench broadcasts carry live/detail data (tens to hundreds of KB each)
SEND_TIMEOUT_S = 10.0


class ClientState(Enum):
    OPEN = "open"
    CLOSING = "closing"
    CLOSED = "closed"


class _Sender(Protocol):
    async def send_text(self, data: str) -> None: ...


class _BinarySender(_Sender, Protocol):
    async def send_bytes(self, data: bytes) -> None: ...


class Client:
    def __init__(self, ws: _Sender, session: str | None = None, *, binary: bool = False):
        self.ws = ws
        self.session = session  # sign-in session id when authenticated by cookie
        self.binary = binary
        self.samples: deque[str | bytes] = deque(maxlen=SAMPLE_QUEUE)
        self.priority: deque[str | bytes] = deque()
        self.priority_bytes = 0  # length of the queued priority messages (text or binary)
        self.wake = asyncio.Event()
        self.dropped = 0
        self.state = ClientState.OPEN
        self.close_code: int | None = None
        self.overflowed = False
        self.kicked = False  # signed out / session expired: stop streaming
        self.timed_out = False

    def _begin_close(self, code: int) -> None:
        if self.state is ClientState.OPEN:
            self.state = ClientState.CLOSING
            self.close_code = code
        self.wake.set()

    def clear_queues(self) -> None:
        self.samples.clear()
        self.priority.clear()
        self.priority_bytes = 0

    def _put_item(self, item: str | bytes, droppable: bool) -> None:
        if self.state is not ClientState.OPEN:
            return
        if droppable:
            if len(self.samples) == self.samples.maxlen:
                self.dropped += 1
            self.samples.append(item)
        else:
            if len(self.priority) >= PRIORITY_QUEUE or self.priority_bytes + len(item) > PRIORITY_BYTES:
                self.overflowed = True
                self._begin_close(1013)
                return
            self.priority.append(item)
            self.priority_bytes += len(item)
        self.wake.set()

    def put(self, text: str, droppable: bool) -> None:
        self._put_item(text, droppable)

    def put_bytes(self, data: bytes, droppable: bool) -> None:
        self._put_item(data, droppable)

    def kick(self) -> None:
        self.kicked = True
        self.clear_queues()
        self._begin_close(1008)

    async def pump(self) -> None:
        """Send queued messages until the connection fails, stalls, is kicked, or overflows."""
        try:
            while self.state is ClientState.OPEN:
                await self.wake.wait()
                self.wake.clear()
                while (self.priority or self.samples) and self.state is ClientState.OPEN:
                    if self.priority:
                        item = self.priority.popleft()
                        self.priority_bytes -= len(item)
                    else:
                        item = self.samples.popleft()
                    try:
                        async with asyncio.timeout(SEND_TIMEOUT_S):
                            if isinstance(item, bytes):
                                send_bytes = getattr(self.ws, "send_bytes", None)
                                if send_bytes is not None:
                                    await send_bytes(item)
                            else:
                                await self.ws.send_text(item)
                    except TimeoutError:
                        self.timed_out = True
                        self._begin_close(1013)
                        log.warning(
                            "browser client stalled on send for %.1f s; disconnecting it", SEND_TIMEOUT_S
                        )
                        break
            if self.overflowed:
                log.warning("browser client overflowed its event queue; disconnecting it")
        finally:
            self.clear_queues()
            self.state = ClientState.CLOSED


class Hub:
    def __init__(self, coalesce_ms: int = 250) -> None:
        self.clients: set[Client] = set()
        self._text_clients: set[Client] = set()
        self._binary_clients: set[Client] = set()
        self.registry = MetricRegistry()
        self.coalesce_ms = max(1, coalesce_ms)
        self._pending_batch: dict[str, BatchSample] = {}
        self._coalesce_task: asyncio.Task[None] | None = None

    def has_text_clients(self) -> bool:
        return bool(self._text_clients)

    def has_binary_clients(self) -> bool:
        return bool(self._binary_clients)

    def _ensure_coalesce_loop(self) -> None:
        if self._coalesce_task is not None and not self._coalesce_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._coalesce_task = loop.create_task(self._coalesce_loop(), name="hub-coalesce")

    def _stop_coalesce_loop(self) -> None:
        if self._coalesce_task is not None:
            self._coalesce_task.cancel()
            self._coalesce_task = None

    async def _coalesce_loop(self) -> None:
        try:
            while self._binary_clients:
                await asyncio.sleep(self.coalesce_ms / 1000.0)
                self.flush_binary_now()
        except asyncio.CancelledError:
            pass

    async def close(self) -> None:
        task = self._coalesce_task
        self._coalesce_task = None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._pending_batch.clear()

    def add(self, ws: _Sender, session: str | None = None, *, binary: bool = False) -> Client:
        c = Client(ws, session, binary=binary)
        self.clients.add(c)
        if binary:
            self._binary_clients.add(c)
            self._ensure_coalesce_loop()
        else:
            self._text_clients.add(c)
        return c

    def remove(self, c: Client) -> None:
        self.clients.discard(c)
        self._text_clients.discard(c)
        self._binary_clients.discard(c)
        c.clear_queues()
        c.state = ClientState.CLOSED
        if not self._binary_clients:
            self._stop_coalesce_loop()
            self._pending_batch.clear()

    def broadcast_text(self, text: str, droppable: bool, *, text_only: bool = False) -> None:
        targets = self._text_clients if text_only else self.clients
        for c in list(targets):
            c.put(text, droppable)

    def broadcast_bytes(self, data: bytes, droppable: bool) -> None:
        for c in list(self._binary_clients):
            c.put_bytes(data, droppable)

    def enqueue_sample(
        self,
        node_id: str,
        ts: float,
        seq: int,
        interval_ms: int,
        flat: Mapping[str, float] | None,
        meta_json: bytes = b"",
    ) -> None:
        if not self._binary_clients:
            return
        self._ensure_coalesce_loop()
        metrics = self.registry.encode_flat(flat) if flat else []
        delta = self.registry.encode_delta()
        if delta is not None:
            self.broadcast_bytes(delta, droppable=False)
        self._pending_batch[node_id] = BatchSample(
            node_id=node_id,
            ts=ts,
            seq=seq,
            interval_ms=interval_ms,
            metrics=metrics,
            meta_json=meta_json,
        )

    def flush_binary_now(self) -> bytes | None:
        if not self._binary_clients:
            self._pending_batch.clear()
            return None
        if not self._pending_batch:
            return None
        batch = self._pending_batch
        self._pending_batch = {}
        frame = encode_batch(list(batch.values()))
        self.broadcast_bytes(frame, droppable=True)
        return frame

    def broadcast(self, msg: dict[str, Any], droppable: bool = False) -> None:
        if self.clients:
            self.broadcast_text(json.dumps(msg, separators=(",", ":")), droppable)
