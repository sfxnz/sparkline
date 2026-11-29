from __future__ import annotations

import math
import sys
from collections import deque
from collections.abc import Collection, Mapping


class SampleRing:
    """The newest ``seconds`` of one node's flattened samples, at most ``max_rows`` of them, in arrival order.

    One writer and any number of readers in other threads: ``add`` trims before it appends, and ``rows``
    copies the deque in one C call, which the GIL makes atomic. A snapshot therefore never holds a row that
    its newest row's ``add`` trimmed. Rows are shared, not copied, so readers must not change them.
    """

    def __init__(self, seconds: float, max_rows: int) -> None:
        self._seconds = seconds
        self._rows: deque[tuple[float, dict[str, float]]] = deque(maxlen=max_rows)
        self._added = 0
        self._out_of_order = False

    def add(self, ts: float, flat: Mapping[str, float]) -> int:
        """Append a row and return its arrival number, for ``holds``."""
        row = (ts, {sys.intern(k): v for k, v in flat.items()})
        if self._rows and ts < self._rows[-1][0]:
            self._out_of_order = True
        while self._rows and (len(self._rows) == self._rows.maxlen or self._rows[0][0] < ts - self._seconds):
            self._rows.popleft()
        self._rows.append(row)
        self._added += 1
        return self._added

    def append_flat(self, ts: float, flat: Mapping[str, float]) -> int:
        """Append an already-flattened sample dict (avoiding redundant ``flatten(s)`` calls)."""
        return self.add(ts, flat)

    def latest(self) -> tuple[float, Mapping[str, float]] | None:
        """Newest ``(ts, flat)`` row in O(1), or None when empty."""
        try:
            return self._rows[-1]
        except IndexError:
            return None

    def since(
        self, t0: float, keys: Collection[str] | None = None
    ) -> list[tuple[float, Mapping[str, float]]]:
        """Rows with ``ts >= t0``; tail-only O(K) scan when timestamps are monotonic."""
        snap = list(self._rows)
        if not snap:
            return []
        matched: list[tuple[float, Mapping[str, float]]]
        if self._out_of_order:
            matched = [r for r in snap if r[0] >= t0]
        else:
            # Scan backwards from the tail: typically 0-2 rows for 1 Hz polling.
            idx = len(snap)
            while idx > 0 and snap[idx - 1][0] >= t0:
                idx -= 1
            matched = list(snap[idx:])
        if keys is None:
            return matched
        return [(ts, {k: f[k] for k in keys if k in f}) for ts, f in matched]

    def rows(
        self, t0: float = -math.inf, t1: float = math.inf, keys: Collection[str] | None = None
    ) -> list[tuple[float, Mapping[str, float]]]:
        """Rows with ``t0 <= ts <= t1``. With ``keys``, each row holds only the keys it has from ``keys``."""
        if t1 == math.inf and t0 > -math.inf:
            return self.since(t0, keys)
        snap = list(self._rows)
        if keys is None:
            return [r for r in snap if t0 <= r[0] <= t1]
        return [(ts, {k: f[k] for k in keys if k in f}) for ts, f in snap if t0 <= ts <= t1]

    def holds(self, arrival: int) -> bool:
        """Whether the row that ``add`` numbered ``arrival`` is still in the ring."""
        return self._added - arrival < len(self._rows)

    def clear(self) -> None:
        self._rows.clear()
        self._out_of_order = False
        self._out_of_order = False
