from __future__ import annotations

import math
import threading
from array import array
from collections.abc import Collection, Mapping

_NAN = math.nan
_MISSING = object()
_INITIAL_CAP = 64
_PRUNE_THRESHOLD = 512


class SampleRing:
    """The newest ``seconds`` of one node's flattened samples, at most ``max_rows`` of them, in arrival order.

    Stored as a columnar float64 ``array('d')`` circular buffer: timestamps live in a single ``array('d')``
    and each metric key lives in its own ``array('d')`` with ``NaN`` marking absent slots. This eliminates
    per-row dict and key-string overhead while preserving full float64 precision for large counters
    (such as ``mem.*`` and ``energy_j``).

    Thread-safe for one writer and any number of concurrent readers via an internal lock.
    """

    def __init__(self, seconds: float, max_rows: int) -> None:
        self._seconds = seconds
        self._max_rows = max(0, max_rows)
        self._cap = min(self._max_rows, _INITIAL_CAP)
        self._ts: array[float] = array("d", [0.0]) * self._cap
        self._cols: dict[str, array[float]] = {}
        self._head = 0
        self._count = 0
        self._added = 0
        self._out_of_order = False
        self._prune_threshold = _PRUNE_THRESHOLD
        self._next_prune = _PRUNE_THRESHOLD
        self._lock = threading.Lock()

    def __len__(self) -> int:
        with self._lock:
            return self._count

    def _grow(self) -> None:
        old_cap = self._cap
        new_cap = min(self._max_rows, max(old_cap * 2, _INITIAL_CAP))
        pad = new_cap - old_cap
        head = self._head
        nan_pad = array("d", [_NAN]) * pad
        if head == 0:
            self._ts.extend(array("d", [0.0]) * pad)
            for col in self._cols.values():
                col.extend(nan_pad)
        else:
            ts_new = self._ts[head:]
            ts_new.extend(self._ts[:head])
            ts_new.extend(array("d", [0.0]) * pad)
            self._ts = ts_new
            cols = self._cols
            for k, col in cols.items():
                c_new = col[head:]
                c_new.extend(col[:head])
                c_new.extend(nan_pad)
                cols[k] = c_new
            self._head = 0
        self._cap = new_cap

    def _prune_dead_columns(self) -> None:
        count = self._count
        if count == 0:
            self._cols.clear()
            self._next_prune = self._prune_threshold
            return
        head = self._head
        cap = self._cap
        end = head + count
        cols = self._cols
        if end <= cap:
            dead = [k for k, col in cols.items() if all(v != v for v in col[head:end])]
        else:
            rem = end - cap
            dead = [
                k
                for k, col in cols.items()
                if all(v != v for v in col[head:cap]) and all(v != v for v in col[:rem])
            ]
        for k in dead:
            del cols[k]
        self._next_prune = max(self._prune_threshold, len(cols) + (self._prune_threshold // 4))

    def add(self, ts: float, flat: Mapping[str, float]) -> int:
        """Append a row and return its arrival number, for ``holds``."""
        with self._lock:
            self._added += 1
            if self._max_rows == 0:
                return self._added

            ts_arr = self._ts
            cap = self._cap
            if self._count > 0:
                last_idx = self._head + self._count - 1
                if last_idx >= cap:
                    last_idx -= cap
                if ts < ts_arr[last_idx]:
                    self._out_of_order = True

            cutoff = ts - self._seconds
            while self._count > 0 and (self._count == self._max_rows or ts_arr[self._head] < cutoff):
                self._head += 1
                if self._head == cap:
                    self._head = 0
                self._count -= 1

            if self._count == 0:
                self._head = 0
            elif self._count == cap:
                self._grow()
                ts_arr = self._ts
                cap = self._cap

            slot = self._head + self._count
            if slot >= cap:
                slot -= cap
            ts_arr[slot] = ts

            cols = self._cols
            nan = _NAN
            get = flat.get
            hit = 0
            for k, col in cols.items():
                v = get(k)
                if v is None:
                    col[slot] = nan
                else:
                    col[slot] = v
                    hit += 1

            if hit < len(flat):
                for k, v in flat.items():
                    if k not in cols:
                        col = array("d", [nan]) * cap
                        col[slot] = v
                        cols[k] = col

            self._count += 1
            if len(cols) > self._next_prune:
                self._prune_dead_columns()
            return self._added

    def append_flat(self, ts: float, flat: Mapping[str, float]) -> int:
        """Append an already-flattened sample dict (avoiding redundant ``flatten(s)`` calls)."""
        return self.add(ts, flat)

    def oldest_ts(self) -> float | None:
        """Oldest timestamp currently in the ring in O(1), or None when empty."""
        with self._lock:
            if self._count == 0:
                return None
            return self._ts[self._head]

    def latest(self) -> tuple[float, Mapping[str, float]] | None:
        """Newest ``(ts, flat)`` row in O(1) over rows, or None when empty."""
        with self._lock:
            if self._count == 0:
                return None
            p = self._head + self._count - 1
            if p >= self._cap:
                p -= self._cap
            return (self._ts[p], {k: v for k, col in self._cols.items() if (v := col[p]) == v})

    def _slice_bounds_unlocked(self, lo_ts: float, hi_ts: float) -> tuple[int, int]:
        count = self._count
        head = self._head
        cap = self._cap
        ts_arr = self._ts

        if lo_ts == -math.inf:
            lo = 0
        else:
            lo, hi = 0, count
            while lo < hi:
                mid = (lo + hi) >> 1
                p = head + mid
                if p >= cap:
                    p -= cap
                if ts_arr[p] < lo_ts:
                    lo = mid + 1
                else:
                    hi = mid

        if hi_ts == math.inf:
            return lo, count

        lo2, hi2 = lo, count
        while lo2 < hi2:
            mid = (lo2 + hi2) >> 1
            p = head + mid
            if p >= cap:
                p -= cap
            if ts_arr[p] <= hi_ts:
                lo2 = mid + 1
            else:
                hi2 = mid
        return lo, lo2

    def _phys_indices_unlocked(self, lo_ts: float, hi_ts: float) -> list[int]:
        count = self._count
        head = self._head
        cap = self._cap
        ts_arr = self._ts
        end = head + count
        if end <= cap:
            return [p for p in range(head, end) if lo_ts <= ts_arr[p] <= hi_ts]
        rem = end - cap
        out = [p for p in range(head, cap) if lo_ts <= ts_arr[p] <= hi_ts]
        out.extend(p for p in range(0, rem) if lo_ts <= ts_arr[p] <= hi_ts)
        return out

    def _materialize_rows_unlocked(
        self, lo_ts: float, hi_ts: float, keys: Collection[str] | None
    ) -> list[tuple[float, Mapping[str, float]]]:
        if self._count == 0 or lo_ts > hi_ts:
            return []

        ts_arr = self._ts
        cols = self._cols
        col_items = list(cols.items()) if keys is None else [(k, cols[k]) for k in keys if k in cols]

        if not self._out_of_order:
            lo, hi = self._slice_bounds_unlocked(lo_ts, hi_ts)
            if lo == hi:
                return []
            n = hi - lo
            cap = self._cap
            p0 = self._head + lo
            if p0 >= cap:
                p0 -= cap
            if p0 + n <= cap:
                phys_iter: range | list[int] = range(p0, p0 + n)
            else:
                phys_iter = list(range(p0, cap))
                phys_iter.extend(range(0, p0 + n - cap))
        else:
            phys_iter = self._phys_indices_unlocked(lo_ts, hi_ts)
            if not phys_iter:
                return []

        if not col_items:
            return [(ts_arr[p], {}) for p in phys_iter]
        return [(ts_arr[p], {k: v for k, col in col_items if (v := col[p]) == v}) for p in phys_iter]

    def since(
        self, t0: float, keys: Collection[str] | None = None
    ) -> list[tuple[float, Mapping[str, float]]]:
        """Rows with ``ts >= t0``; O(log N) binary search when timestamps are monotonic."""
        with self._lock:
            return self._materialize_rows_unlocked(t0, math.inf, keys)

    def rows(
        self,
        t0: float | None = None,
        t1: float | None = None,
        keys: Collection[str] | None = None,
    ) -> list[tuple[float, Mapping[str, float]]]:
        """Rows with ``t0 <= ts <= t1``. With ``keys``, each row holds only the keys it has from ``keys``."""
        lo_ts = -math.inf if t0 is None else t0
        hi_ts = math.inf if t1 is None else t1
        with self._lock:
            return self._materialize_rows_unlocked(lo_ts, hi_ts, keys)

    def columns(
        self,
        t0: float | None = None,
        t1: float | None = None,
        keys: Collection[str] | None = None,
    ) -> tuple[list[float], dict[str, list[float | None]]]:
        """Zero-dict columnar query returning ``(timestamps, {key: [val, ...]})`` for ``t0 <= ts <= t1``."""
        lo_ts = -math.inf if t0 is None else t0
        hi_ts = math.inf if t1 is None else t1
        with self._lock:
            if self._count == 0 or lo_ts > hi_ts:
                return ([], {})

            ts_arr = self._ts
            cols = self._cols
            out_cols: dict[str, list[float | None]] = {}

            if not self._out_of_order:
                lo, hi = self._slice_bounds_unlocked(lo_ts, hi_ts)
                if lo == hi:
                    return ([], {})
                n = hi - lo
                cap = self._cap
                p0 = self._head + lo
                if p0 >= cap:
                    p0 -= cap

                if p0 + n <= cap:
                    end = p0 + n
                    timestamps = ts_arr[p0:end].tolist()
                    if keys is None:
                        for k, col in cols.items():
                            vals = [v if v == v else None for v in col[p0:end]]
                            if any(v is not None for v in vals):
                                out_cols[k] = vals
                    else:
                        for k in keys:
                            if k in cols and k not in out_cols:
                                out_cols[k] = [v if v == v else None for v in cols[k][p0:end]]
                else:
                    rem = p0 + n - cap
                    timestamps = ts_arr[p0:].tolist() + ts_arr[:rem].tolist()
                    if keys is None:
                        for k, col in cols.items():
                            vals = [v if v == v else None for v in col[p0:]] + [
                                v if v == v else None for v in col[:rem]
                            ]
                            if any(v is not None for v in vals):
                                out_cols[k] = vals
                    else:
                        for k in keys:
                            if k in cols and k not in out_cols:
                                col = cols[k]
                                out_cols[k] = [v if v == v else None for v in col[p0:]] + [
                                    v if v == v else None for v in col[:rem]
                                ]
                return (timestamps, out_cols)

            phys = self._phys_indices_unlocked(lo_ts, hi_ts)
            if not phys:
                return ([], {})
            timestamps = [ts_arr[p] for p in phys]
            if keys is None:
                for k, col in cols.items():
                    vals = [v if (v := col[p]) == v else None for p in phys]
                    if any(v is not None for v in vals):
                        out_cols[k] = vals
            else:
                for k in keys:
                    if k in cols and k not in out_cols:
                        col = cols[k]
                        out_cols[k] = [v if (v := col[p]) == v else None for p in phys]
            return (timestamps, out_cols)

    def holds(self, arrival: int) -> bool:
        """Whether the row that ``add`` numbered ``arrival`` is still in the ring."""
        with self._lock:
            return 0 <= self._added - arrival < self._count

    def clear(self) -> None:
        with self._lock:
            self._cap = min(self._max_rows, _INITIAL_CAP)
            self._ts = array("d", [0.0]) * self._cap
            self._cols.clear()
            self._head = 0
            self._count = 0
            self._out_of_order = False
            self._next_prune = self._prune_threshold
