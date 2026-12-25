"""History: rollup math (pure), resolution choice (pure) and the SQLite store.

Each bucket row is ``{key: [agg, min, max]}`` where agg is the average, except counter keys (last value),
bitmask keys (bitwise OR) and per-interval event counts (sum). The ``Store`` is not thread-safe; the sampler
drives it from one dedicated thread.
"""

from __future__ import annotations

import json
import math
import os
import sqlite3
import zlib
from array import array
from bisect import bisect_left, bisect_right
from collections.abc import Mapping, Sequence

from ..common.metrics import BITMASK_KEYS_SUFFIX, COUNTER_KEYS_SUFFIX, SUM_KEYS_SUFFIX

TABLES = {10: "r10", 60: "r60"}
# The seconds each row's samples cover, in tables of their own rather than a column: an older agent's
# two-value INSERT keeps working after a rollback
COVERED = {res: f"{t}_covered" for res, t in TABLES.items()}
EXTRACT_MAX_KEYS = 20
CHUNK_ROWS = 60  # legacy alias for 10m/1h chunk size
CHUNK_ROWS_BY_RES = {10: 360, 60: 720}  # 1h chunks for r10, 12h chunks for r60
_MAX_CHUNK_ROWS = max(CHUNK_ROWS_BY_RES.values())


def _chunk_rows(res: int) -> int:
    return CHUNK_ROWS_BY_RES.get(res, CHUNK_ROWS)


AGG_AVG = 0
AGG_LAST = 1
AGG_OR = 2
AGG_SUM = 3
_AGG_STR = ("avg", "last", "or", "sum")
_AGG_CODE_CACHE: dict[str, int] = {}
_AGG_CACHE_MAX = 16384
_NAN = math.nan


def agg_code(key: str) -> int:
    code = _AGG_CODE_CACHE.get(key)
    if code is not None:
        return code
    if key.endswith(COUNTER_KEYS_SUFFIX):
        code = AGG_LAST
    elif key.endswith(BITMASK_KEYS_SUFFIX):
        code = AGG_OR
    elif key.endswith(SUM_KEYS_SUFFIX):
        code = AGG_SUM
    else:
        code = AGG_AVG
    if len(_AGG_CODE_CACHE) < _AGG_CACHE_MAX:
        _AGG_CODE_CACHE[key] = code
    return code


def agg_kind(key: str) -> str:
    return _AGG_STR[agg_code(key)]


class Acc:
    """Accumulates [agg, min, max] triples (a raw value v is the triple (v, v, v))."""

    __slots__ = ("d", "ts_sum", "n")

    def __init__(self) -> None:
        self.d: dict[str, list[float]] = {}  # key -> [sum|last|or, weight, min, max]
        self.ts_sum = 0.0
        self.n = 0.0

    def add_ts(self, ts: float, weight: float = 1.0) -> None:
        self.ts_sum += ts * weight
        self.n += weight

    def add(self, key: str, agg: float, mn: float, mx: float, *, weight: float = 1.0) -> None:
        a = self.d.get(key)
        code = agg_code(key)
        if a is None:
            self.d[key] = [agg * weight if code == AGG_AVG else agg, weight, mn, mx]
            return
        if code == AGG_AVG:
            a[0] += agg * weight
        elif code == AGG_SUM:
            a[0] += agg
        elif code == AGG_LAST:
            a[0] = agg
        else:
            a[0] = float(int(a[0]) | int(agg))
        a[1] += weight
        if mn < a[2]:
            a[2] = mn
        if mx > a[3]:
            a[3] = mx

    def result(self) -> dict[str, list[float]]:
        out = {}
        for k, (s, n, mn, mx) in self.d.items():
            agg = s / n if agg_code(k) == AGG_AVG else s
            out[k] = [round(agg, 3), round(mn, 3), round(mx, 3)]
        return out


class Rollup:
    """Feeds raw flattened samples into fixed-width buckets; returns each bucket when it closes."""

    def __init__(self, width: int, interval_s: float) -> None:
        self.width = width
        self.interval_s = interval_s
        self.bucket: int | None = None
        self.acc = Acc()
        self.samples = 0

    def add(self, ts: float, flat: dict[str, float]) -> tuple[int, dict, float] | None:
        b = int(ts // self.width * self.width)
        done = None
        if self.bucket is not None and b != self.bucket:
            done = self.flush()
        if self.bucket is None:
            self.bucket = b
        for k, v in flat.items():
            self.acc.add(k, v, v, v)
        self.samples += 1
        return done

    def flush(self) -> tuple[int, dict, float] | None:
        out = None
        if self.bucket is not None and self.acc.d:
            out = (self.bucket, self.acc.result(), self.samples * self.interval_s)
        self.reset()
        return out

    def reset(self) -> None:
        self.bucket, self.acc, self.samples = None, Acc(), 0


def choose_resolution(
    t_from: float,
    t_to: float,
    now: float,
    ring_oldest: float | None,
    interval_s: float,
    retention_10s_s: float,
    points: int,
) -> float:
    """Ring if 'from' is inside its window (with 2 samples of slack, so a client's 'now - 900' computed a few
    ms before ours still counts), else 10 s if within its retention, else 60 s. A 10 s query whose
    downsampled points would each span >= 60 s anyway uses the 60 s table (6x fewer rows to read)."""
    if ring_oldest is not None and t_from >= ring_oldest - 2 * interval_s:
        return interval_s
    if t_from >= now - retention_10s_s and (t_to - t_from) / max(points, 1) < 60:
        return 10
    return 60


def bucket_width(t0: float, t1: float, points: int, res: float) -> float:
    """Width of the buckets ``downsample`` uses for [t0, t1]: a multiple of the source resolution ``res``."""
    return res * max(1, math.ceil((t1 - t0) / max(points, 1) / res - 0.01))  # tolerate a client's ms of skew


def downsample(
    rows: list[tuple[float, dict[str, list[float]]]],
    t0: float,
    t1: float,
    points: int,
    keys: list[str] | None,
    res: float,
    weights: list[float] | None = None,
) -> list[tuple[float, dict[str, list[float]]]]:
    """Bucket-average rows (ts-sorted) into at most ``points`` buckets over [t0, t1]. Bucket edges are
    multiples of the width (``bucket_width``), not offsets from t0, so a sliding window keeps the same
    buckets from one refresh to the next. Each bucket is stamped at the mean time of its rows. That mean
    and the averages weight each row by the seconds it covers (``weights``, 1 each by default). Fewer rows
    than ``points`` pass through unchanged unless ``weights`` (rows of mixed resolution must be bucketed)."""
    if not rows:
        return []
    if len(rows) <= points and weights is None:
        if keys is None:
            return rows
        return [(ts, {k: d[k] for k in keys if k in d}) for ts, d in rows]
    width = bucket_width(t0, t1, points, res)
    out: list[tuple[float, dict]] = []
    acc, cur = Acc(), None
    for (ts, d), weight in zip(rows, [1.0] * len(rows) if weights is None else weights, strict=True):
        b = int(ts // width)
        if cur is not None and b != cur:
            out.append((acc.ts_sum / acc.n, acc.result()))
            acc = Acc()
        cur = b
        acc.add_ts(ts, weight)
        for k in keys if keys is not None else d:
            v = d.get(k)
            if v is not None:
                acc.add(k, *v, weight=weight)
    out.append((acc.ts_sum / acc.n, acc.result()))
    return out[-points:]  # aligned edges can cut the range into points + 1 buckets: drop the oldest


def downsample_columns(
    ts_list: Sequence[float],
    columns: Mapping[str, tuple[int, Sequence[float | None], Sequence[float | None], Sequence[float | None]]],
    t0: float,
    t1: float,
    points: int,
    res: float,
    weights: Sequence[float] | None = None,
) -> tuple[list[float], dict[str, tuple[list[float | None], list[float | None], list[float | None]]]]:
    """Columnar equivalent of ``downsample`` with identical bucket edges, weighting, and rounding."""
    n = len(ts_list)
    if n == 0:
        return [], {}
    if n <= points and weights is None:
        out_ts = list(ts_list)
        out_cols: dict[str, tuple[list[float | None], list[float | None], list[float | None]]] = {}
        for k, (_, agg_arr, min_arr, max_arr) in columns.items():
            s_out: list[float | None] = [None if (v is None or v != v) else v for v in agg_arr]
            if not any(v is not None for v in s_out):
                continue
            if agg_arr is min_arr and agg_arr is max_arr:
                out_cols[k] = (s_out, list(s_out), list(s_out))
            else:
                mn_out: list[float | None] = [None if (v is None or v != v) else v for v in min_arr]
                mx_out: list[float | None] = [None if (v is None or v != v) else v for v in max_arr]
                out_cols[k] = (s_out, mn_out, mx_out)
        return out_ts, out_cols

    width = bucket_width(t0, t1, points, res)
    spans: list[tuple[int, int]] = []
    out_ts = []
    cur_b = int(ts_list[0] // width)
    start = 0
    if weights is None:
        ts_sum = ts_list[0]
        ts_n = 1.0
        for i in range(1, n):
            ts = ts_list[i]
            b = int(ts // width)
            if b != cur_b:
                spans.append((start, i))
                out_ts.append(ts_sum / ts_n)
                cur_b = b
                start = i
                ts_sum = ts
                ts_n = 1.0
            else:
                ts_sum += ts
                ts_n += 1.0
        spans.append((start, n))
        out_ts.append(ts_sum / ts_n)
    else:
        w0 = weights[0]
        ts_sum = ts_list[0] * w0
        ts_n = w0
        for i in range(1, n):
            ts = ts_list[i]
            w = weights[i]
            b = int(ts // width)
            if b != cur_b:
                spans.append((start, i))
                out_ts.append(ts_sum / ts_n)
                cur_b = b
                start = i
                ts_sum = ts * w
                ts_n = w
            else:
                ts_sum += ts * w
                ts_n += w
        spans.append((start, n))
        out_ts.append(ts_sum / ts_n)

    if len(spans) > points:
        spans = spans[-points:]
        out_ts = out_ts[-points:]

    out_cols = {}
    for k, (code, agg_arr, min_arr, max_arr) in columns.items():
        s_out = []
        mn_out = []
        mx_out = []
        has_any = False
        if code == AGG_AVG:
            if weights is None:
                for lo, hi in spans:
                    found = False
                    s = 0.0
                    cnt = 0.0
                    mn = 0.0
                    mx = 0.0
                    for i in range(lo, hi):
                        v = agg_arr[i]
                        if v is None or v != v:
                            continue
                        mn_v = min_arr[i]
                        mx_v = max_arr[i]
                        if not found:
                            s = v
                            cnt = 1.0
                            mn = mn_v  # type: ignore[assignment]
                            mx = mx_v  # type: ignore[assignment]
                            found = True
                        else:
                            s += v
                            cnt += 1.0
                            if mn_v < mn:  # type: ignore[operator]
                                mn = mn_v  # type: ignore[assignment]
                            if mx_v > mx:  # type: ignore[operator]
                                mx = mx_v  # type: ignore[assignment]
                    if found:
                        has_any = True
                        s_out.append(round(s / cnt, 3))
                        mn_out.append(round(mn, 3))
                        mx_out.append(round(mx, 3))
                    else:
                        s_out.append(None)
                        mn_out.append(None)
                        mx_out.append(None)
            else:
                for lo, hi in spans:
                    found = False
                    s = 0.0
                    w_sum = 0.0
                    mn = 0.0
                    mx = 0.0
                    for i in range(lo, hi):
                        v = agg_arr[i]
                        if v is None or v != v:
                            continue
                        w = weights[i]
                        mn_v = min_arr[i]
                        mx_v = max_arr[i]
                        if not found:
                            s = v * w
                            w_sum = w
                            mn = mn_v  # type: ignore[assignment]
                            mx = mx_v  # type: ignore[assignment]
                            found = True
                        else:
                            s += v * w
                            w_sum += w
                            if mn_v < mn:  # type: ignore[operator]
                                mn = mn_v  # type: ignore[assignment]
                            if mx_v > mx:  # type: ignore[operator]
                                mx = mx_v  # type: ignore[assignment]
                    if found:
                        has_any = True
                        s_out.append(round(s / w_sum, 3))
                        mn_out.append(round(mn, 3))
                        mx_out.append(round(mx, 3))
                    else:
                        s_out.append(None)
                        mn_out.append(None)
                        mx_out.append(None)
        elif code == AGG_SUM:
            for lo, hi in spans:
                found = False
                s = 0.0
                mn = 0.0
                mx = 0.0
                for i in range(lo, hi):
                    v = agg_arr[i]
                    if v is None or v != v:
                        continue
                    mn_v = min_arr[i]
                    mx_v = max_arr[i]
                    if not found:
                        s = v
                        mn = mn_v  # type: ignore[assignment]
                        mx = mx_v  # type: ignore[assignment]
                        found = True
                    else:
                        s += v
                        if mn_v < mn:  # type: ignore[operator]
                            mn = mn_v  # type: ignore[assignment]
                        if mx_v > mx:  # type: ignore[operator]
                            mx = mx_v  # type: ignore[assignment]
                if found:
                    has_any = True
                    s_out.append(round(s, 3))
                    mn_out.append(round(mn, 3))
                    mx_out.append(round(mx, 3))
                else:
                    s_out.append(None)
                    mn_out.append(None)
                    mx_out.append(None)
        elif code == AGG_LAST:
            for lo, hi in spans:
                found = False
                s = 0.0
                mn = 0.0
                mx = 0.0
                for i in range(lo, hi):
                    v = agg_arr[i]
                    if v is None or v != v:
                        continue
                    mn_v = min_arr[i]
                    mx_v = max_arr[i]
                    if not found:
                        s = v
                        mn = mn_v  # type: ignore[assignment]
                        mx = mx_v  # type: ignore[assignment]
                        found = True
                    else:
                        s = v
                        if mn_v < mn:  # type: ignore[operator]
                            mn = mn_v  # type: ignore[assignment]
                        if mx_v > mx:  # type: ignore[operator]
                            mx = mx_v  # type: ignore[assignment]
                if found:
                    has_any = True
                    s_out.append(round(s, 3))
                    mn_out.append(round(mn, 3))
                    mx_out.append(round(mx, 3))
                else:
                    s_out.append(None)
                    mn_out.append(None)
                    mx_out.append(None)
        else:  # AGG_OR
            for lo, hi in spans:
                found = False
                s = 0.0
                mn = 0.0
                mx = 0.0
                for i in range(lo, hi):
                    v = agg_arr[i]
                    if v is None or v != v:
                        continue
                    mn_v = min_arr[i]
                    mx_v = max_arr[i]
                    if not found:
                        s = v
                        mn = mn_v  # type: ignore[assignment]
                        mx = mx_v  # type: ignore[assignment]
                        found = True
                    else:
                        s = float(int(s) | int(v))
                        if mn_v < mn:  # type: ignore[operator]
                            mn = mn_v  # type: ignore[assignment]
                        if mx_v > mx:  # type: ignore[operator]
                            mx = mx_v  # type: ignore[assignment]
                if found:
                    has_any = True
                    s_out.append(round(s, 3))
                    mn_out.append(round(mn, 3))
                    mx_out.append(round(mx, 3))
                else:
                    s_out.append(None)
                    mn_out.append(None)
                    mx_out.append(None)
        if has_any:
            out_cols[k] = (s_out, mn_out, mx_out)
    return out_ts, out_cols


def _dumps(v: object) -> str:
    return json.dumps(v, separators=(",", ":"))


def _pack_chunk(arr: array) -> bytes:
    """Pack float64 triples with 0x00 raw header (zero decompression overhead)."""
    return b"\x00" + arr.tobytes()


def _unpack_chunk(blob: bytes) -> memoryview | bytes:
    """Unpack either 0x00 raw float64 triples or legacy zlib-compressed chunks."""
    if blob and blob[0] == 0:
        return memoryview(blob)[1:]
    return zlib.decompress(blob)


def _is_triple_dict(data: dict) -> bool:
    for v in data.values():
        if not isinstance(v, (list, tuple)) or len(v) != 3:
            return False
        for x in v:
            if isinstance(x, bool) or not isinstance(x, (int, float)):
                return False
    return True


class _OpenChunk:
    __slots__ = ("res", "chunk_ts", "ts", "cov", "metrics", "all_loaded")

    def __init__(self, res: int, chunk_ts: int) -> None:
        self.res = res
        self.chunk_ts = chunk_ts
        self.ts: array = array("q")
        self.cov: array = array("d")
        self.metrics: dict[int, array] = {}
        self.all_loaded = True


class Store:
    def __init__(self, data_dir: str) -> None:
        os.makedirs(data_dir, exist_ok=True)
        self.path = os.path.join(data_dir, "history.sqlite")
        self.db: sqlite3.Connection | None = None
        self._metric_to_id: dict[str, int] = {}
        self._id_to_metric: dict[int, tuple[str, int]] = {}
        self._open: dict[int, _OpenChunk] = {}
        self._has_legacy: dict[int, bool] = {10: False, 60: False}

    def _conn(self) -> sqlite3.Connection:
        if self.db is None:  # opened lazily on the store thread
            self.db = sqlite3.connect(self.path)
            self.db.execute("PRAGMA busy_timeout=5000")
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.execute("PRAGMA synchronous=NORMAL")
            for t in TABLES.values():
                self.db.execute(
                    f"CREATE TABLE IF NOT EXISTS {t} (ts INTEGER PRIMARY KEY, data TEXT NOT NULL)"
                )
            for t, c in zip(TABLES.values(), COVERED.values(), strict=True):
                self.db.execute(
                    f"CREATE TABLE IF NOT EXISTS {c} (ts INTEGER PRIMARY KEY, covered_s REAL NOT NULL)"
                )
                # In the file, so it also clears a row's seconds when an older agent replaces the row
                self.db.execute(
                    f"CREATE TRIGGER IF NOT EXISTS {t}_row_replaced AFTER INSERT ON {t}"
                    f" BEGIN DELETE FROM {c} WHERE ts = NEW.ts; END"
                )
            self.db.execute(
                "CREATE TABLE IF NOT EXISTS metric_dict ("
                "id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, agg INTEGER NOT NULL)"
            )
            self.db.execute(
                "CREATE TABLE IF NOT EXISTS col_meta ("
                "res INTEGER NOT NULL, chunk_ts INTEGER NOT NULL, n INTEGER NOT NULL,"
                " ts_arr BLOB NOT NULL, cov_arr BLOB NOT NULL,"
                " PRIMARY KEY (res, chunk_ts)) WITHOUT ROWID"
            )
            self.db.execute(
                "CREATE TABLE IF NOT EXISTS col_chunks ("
                "res INTEGER NOT NULL, metric_id INTEGER NOT NULL, chunk_ts INTEGER NOT NULL,"
                " data BLOB NOT NULL,"
                " PRIMARY KEY (res, metric_id, chunk_ts)) WITHOUT ROWID"
            )
            self._metric_to_id.clear()
            self._id_to_metric.clear()
            for mid, name, agg in self.db.execute("SELECT id, name, agg FROM metric_dict"):
                self._metric_to_id[name] = mid
                self._id_to_metric[mid] = (name, agg)
            for res, t in TABLES.items():
                self._has_legacy[res] = self.db.execute(f"SELECT 1 FROM {t} LIMIT 1").fetchone() is not None
        return self.db

    def _metric_id(self, db: sqlite3.Connection, key: str) -> int:
        mid = self._metric_to_id.get(key)
        if mid is not None:
            return mid
        code = agg_code(key)
        cur = db.execute("INSERT INTO metric_dict (name, agg) VALUES (?, ?)", (key, code))
        mid = int(cur.lastrowid)  # type: ignore[arg-type]
        self._metric_to_id[key] = mid
        self._id_to_metric[mid] = (key, code)
        return mid

    def _load_open_chunk(self, db: sqlite3.Connection, res: int, chunk_ts: int) -> _OpenChunk:
        chunk = self._open.get(res)
        if chunk is not None and chunk.chunk_ts == chunk_ts:
            return chunk
        chunk = _OpenChunk(res, chunk_ts)
        row = db.execute(
            "SELECT ts_arr, cov_arr FROM col_meta WHERE res = ? AND chunk_ts = ?", (res, chunk_ts)
        ).fetchone()
        if row is not None:
            chunk.ts.frombytes(row[0])
            chunk.cov.frombytes(row[1])
            chunk.all_loaded = False
        self._open[res] = chunk
        return chunk

    def _ensure_chunk_metrics(self, db: sqlite3.Connection, chunk: _OpenChunk) -> None:
        if chunk.all_loaded:
            return
        for mid, blob in db.execute(
            "SELECT metric_id, data FROM col_chunks WHERE res = ? AND chunk_ts = ?",
            (chunk.res, chunk.chunk_ts),
        ):
            if mid not in chunk.metrics:
                arr = array("d")
                arr.frombytes(_unpack_chunk(blob))
                chunk.metrics[mid] = arr
        chunk.all_loaded = True

    def write(self, res: int, ts: int, data: dict, covered_s: float) -> None:
        db = self._conn()
        if not _is_triple_dict(data):
            db.execute(f"INSERT OR REPLACE INTO {TABLES[res]} VALUES (?, ?)", (ts, _dumps(data)))
            db.execute(f"INSERT OR REPLACE INTO {COVERED[res]} VALUES (?, ?)", (ts, covered_s))
            self._has_legacy[res] = True
            db.commit()
            return

        chunk_span = res * _chunk_rows(res)
        chunk_ts = (ts // chunk_span) * chunk_span
        chunk = self._load_open_chunk(db, res, chunk_ts)
        dirty: set[int] = set()
        ts_arr = chunk.ts
        cov_arr = chunk.cov
        n_before = len(ts_arr)

        if n_before == 0 or ts > ts_arr[-1]:
            # Fast path: monotonic append
            idx = n_before
            ts_arr.append(ts)
            cov_arr.append(float(covered_s))
            for k, (agg, mn, mx) in data.items():
                mid = self._metric_id(db, k)
                arr = chunk.metrics.get(mid)
                if arr is None:
                    if not chunk.all_loaded:
                        row = db.execute(
                            "SELECT data FROM col_chunks WHERE res = ? AND metric_id = ? AND chunk_ts = ?",
                            (res, mid, chunk_ts),
                        ).fetchone()
                        arr = array("d")
                        if row is not None:
                            arr.frombytes(_unpack_chunk(row[0]))
                    else:
                        arr = array("d")
                    chunk.metrics[mid] = arr
                need = 3 * idx - len(arr)
                if need > 0:
                    arr.extend([_NAN] * need)
                arr.append(float(agg))
                arr.append(float(mn))
                arr.append(float(mx))
                dirty.add(mid)
        else:
            self._ensure_chunk_metrics(db, chunk)
            idx = bisect_left(ts_arr, ts)
            if idx < n_before and ts_arr[idx] == ts:
                # Overwrite existing slot
                cov_arr[idx] = float(covered_s)
                seen: set[int] = set()
                for k, (agg, mn, mx) in data.items():
                    mid = self._metric_id(db, k)
                    seen.add(mid)
                    arr = chunk.metrics.get(mid)
                    if arr is None:
                        arr = array("d")
                        chunk.metrics[mid] = arr
                    need = 3 * (idx + 1) - len(arr)
                    if need > 0:
                        arr.extend([_NAN] * need)
                    base = 3 * idx
                    arr[base] = float(agg)
                    arr[base + 1] = float(mn)
                    arr[base + 2] = float(mx)
                    dirty.add(mid)
                base = 3 * idx
                for mid, arr in chunk.metrics.items():
                    if mid not in seen and base < len(arr) and arr[base] == arr[base]:
                        arr[base] = _NAN
                        arr[base + 1] = _NAN
                        arr[base + 2] = _NAN
                        dirty.add(mid)
            else:
                # Out-of-order insert within chunk
                ts_arr.insert(idx, ts)
                cov_arr.insert(idx, float(covered_s))
                base = 3 * idx
                nan3 = array("d", (_NAN, _NAN, _NAN))
                for mid, arr in list(chunk.metrics.items()):
                    if base < len(arr):
                        chunk.metrics[mid] = arr[:base] + nan3 + arr[base:]
                        dirty.add(mid)
                for k, (agg, mn, mx) in data.items():
                    mid = self._metric_id(db, k)
                    arr = chunk.metrics.get(mid)
                    if arr is None:
                        arr = array("d")
                        chunk.metrics[mid] = arr
                    need = base + 3 - len(arr)
                    if need > 0:
                        arr.extend([_NAN] * need)
                    arr[base] = float(agg)
                    arr[base + 1] = float(mn)
                    arr[base + 2] = float(mx)
                    dirty.add(mid)

        db.execute(
            "INSERT OR REPLACE INTO col_meta (res, chunk_ts, n, ts_arr, cov_arr) VALUES (?, ?, ?, ?, ?)",
            (res, chunk_ts, len(ts_arr), ts_arr.tobytes(), cov_arr.tobytes()),
        )
        if dirty:
            db.executemany(
                "INSERT OR REPLACE INTO col_chunks (res, metric_id, chunk_ts, data) VALUES (?, ?, ?, ?)",
                [(res, mid, chunk_ts, _pack_chunk(chunk.metrics[mid])) for mid in dirty],
            )
        if self._has_legacy[res]:
            db.execute(f"DELETE FROM {TABLES[res]} WHERE ts = ?", (ts,))
            db.execute(f"DELETE FROM {COVERED[res]} WHERE ts = ?", (ts,))
        db.commit()

    def has_legacy_in_range(self, res: int, t0: float, t1: float) -> bool:
        db = self._conn()
        if not self._has_legacy[res]:
            return False
        return (
            db.execute(
                f"SELECT 1 FROM {TABLES[res]} WHERE ts > ? AND ts <= ? LIMIT 1",
                (t0 - res, t1),
            ).fetchone()
            is not None
        )

    def query_columns(
        self, res: int, t0: float, t1: float, keys: list[str] | None = None
    ) -> tuple[list[float], list[float], dict[str, tuple[int, array, array, array]]]:
        """Read only requested metric columns from columnar chunks for buckets overlapping [t0, t1]."""
        db = self._conn()
        lo_bound = t0 - res
        max_chunk_span = res * _MAX_CHUNK_ROWS
        if math.isinf(lo_bound) and lo_bound < 0:
            chunk_lo = -(1 << 62)
        else:
            chunk_lo = math.floor(lo_bound) - max_chunk_span
        chunk_hi = 1 << 62 if math.isinf(t1) and t1 > 0 else math.floor(t1)

        half_res = res / 2
        ts_list: list[float] = []
        cov_list: list[float] = []
        chunk_map: dict[int, tuple[int, int, int]] = {}
        first_chunk_ts: int | None = None
        last_chunk_ts: int | None = None

        for chunk_ts, n, ts_blob, cov_blob in db.execute(
            "SELECT chunk_ts, n, ts_arr, cov_arr FROM col_meta"
            " WHERE res = ? AND chunk_ts >= ? AND chunk_ts <= ? ORDER BY chunk_ts",
            (res, chunk_lo, chunk_hi),
        ):
            t_arr = array("q")
            t_arr.frombytes(ts_blob)
            lo = 0 if t_arr[0] > lo_bound else bisect_right(t_arr, lo_bound)
            hi = n if t_arr[-1] <= t1 else bisect_right(t_arr, t1)
            if lo >= hi:
                continue
            c_arr = array("d")
            c_arr.frombytes(cov_blob)
            out_off = len(ts_list)
            chunk_map[chunk_ts] = (lo, hi, out_off)
            if first_chunk_ts is None:
                first_chunk_ts = chunk_ts
            last_chunk_ts = chunk_ts
            ts_list.extend(t + half_res for t in t_arr[lo:hi])
            cov_list.extend(c_arr[lo:hi])

        total_n = len(ts_list)
        if total_n == 0 or first_chunk_ts is None or last_chunk_ts is None:
            return [], [], {}

        raw_cols: dict[int, tuple[array, array, array]] = {}
        if keys is not None:
            mids: list[int] = []
            seen_mids: set[int] = set()
            for k in keys:
                mid = self._metric_to_id.get(k)
                if mid is not None and mid not in seen_mids:
                    seen_mids.add(mid)
                    mids.append(mid)
            if not mids:
                return ts_list, cov_list, {}
            for i in range(0, len(mids), 500):
                batch = mids[i : i + 500]
                placeholders = ",".join("?" * len(batch))
                for mid, chunk_ts, blob in db.execute(
                    f"SELECT metric_id, chunk_ts, data FROM col_chunks"
                    f" WHERE res = ? AND metric_id IN ({placeholders})"
                    f" AND chunk_ts >= ? AND chunk_ts <= ?",
                    (res, *batch, first_chunk_ts, last_chunk_ts),
                ):
                    pos = chunk_map.get(chunk_ts)
                    if pos is None:
                        continue
                    lo, hi, out_off = pos
                    raw = array("d")
                    raw.frombytes(_unpack_chunk(blob))
                    m_slots = len(raw) // 3
                    end = hi if hi < m_slots else m_slots
                    if lo >= end:
                        continue
                    cols_t = raw_cols.get(mid)
                    if cols_t is None:
                        cols_t = (
                            array("d", [_NAN]) * total_n,
                            array("d", [_NAN]) * total_n,
                            array("d", [_NAN]) * total_n,
                        )
                        raw_cols[mid] = cols_t
                    span_len = end - lo
                    cols_t[0][out_off : out_off + span_len] = raw[3 * lo : 3 * end : 3]
                    cols_t[1][out_off : out_off + span_len] = raw[3 * lo + 1 : 3 * end : 3]
                    cols_t[2][out_off : out_off + span_len] = raw[3 * lo + 2 : 3 * end : 3]
        else:
            for mid, chunk_ts, blob in db.execute(
                "SELECT metric_id, chunk_ts, data FROM col_chunks"
                " WHERE res = ? AND chunk_ts >= ? AND chunk_ts <= ?",
                (res, first_chunk_ts, last_chunk_ts),
            ):
                pos = chunk_map.get(chunk_ts)
                if pos is None:
                    continue
                lo, hi, out_off = pos
                raw = array("d")
                raw.frombytes(_unpack_chunk(blob))
                m_slots = len(raw) // 3
                end = hi if hi < m_slots else m_slots
                if lo >= end:
                    continue
                cols_t = raw_cols.get(mid)
                if cols_t is None:
                    cols_t = (
                        array("d", [_NAN]) * total_n,
                        array("d", [_NAN]) * total_n,
                        array("d", [_NAN]) * total_n,
                    )
                    raw_cols[mid] = cols_t
                span_len = end - lo
                cols_t[0][out_off : out_off + span_len] = raw[3 * lo : 3 * end : 3]
                cols_t[1][out_off : out_off + span_len] = raw[3 * lo + 1 : 3 * end : 3]
                cols_t[2][out_off : out_off + span_len] = raw[3 * lo + 2 : 3 * end : 3]

        out: dict[str, tuple[int, array, array, array]] = {}
        for mid, (agg_arr, min_arr, max_arr) in raw_cols.items():
            if not any(v == v for v in agg_arr):
                continue
            name, code = self._id_to_metric[mid]
            out[name] = (code, agg_arr, min_arr, max_arr)
        return ts_list, cov_list, out

    def _query_legacy(
        self, res: int, t0: float, t1: float, keys: list[str] | None = None
    ) -> tuple[list[tuple[float, dict]], list[float]]:
        frm = (
            f"FROM {TABLES[res]} r LEFT JOIN {COVERED[res]} c ON c.ts = r.ts"
            " WHERE r.ts > ? AND r.ts <= ? ORDER BY r.ts"
        )
        span = (t0 - res, t1)
        rows: list[tuple[float, dict]] = []
        weights: list[float] = []
        if keys is None or len(keys) > EXTRACT_MAX_KEYS or any('"' in k for k in keys):
            for ts, covered, d in self._conn().execute(f"SELECT r.ts, c.covered_s, r.data {frm}", span):
                data = json.loads(d)
                rows.append((ts + res / 2, data if keys is None else {k: data[k] for k in keys if k in data}))
                weights.append(res if covered is None else covered)
            return rows, weights
        cols = ", ".join(["json_extract(r.data, ?)"] * len(keys))
        cur = self._conn().execute(
            f"SELECT r.ts, c.covered_s, {cols} {frm}",
            [*("$." + _dumps(k) for k in keys), *span],
        )
        for ts, covered, *vals in cur:
            row = json.loads("[" + ",".join(v or "null" for v in vals) + "]")
            rows.append((ts + res / 2, {k: v for k, v in zip(keys, row, strict=True) if v is not None}))
            weights.append(res if covered is None else covered)
        return rows, weights

    def query(
        self, res: int, t0: float, t1: float, keys: list[str] | None = None
    ) -> tuple[list[tuple[float, dict]], list[float]]:
        """Rows are keyed by bucket start; they are served stamped at the bucket centre. Beside them, the
        seconds each row's samples cover: the full width for a row an older agent wrote."""
        self._conn()
        ts_list, cov_list, cols = self.query_columns(res, t0, t1, keys)
        col_items = [(k, agg_arr, min_arr, max_arr) for k, (_, agg_arr, min_arr, max_arr) in cols.items()]
        col_rows: list[tuple[float, dict]] = []
        for i, ts in enumerate(ts_list):
            d: dict[str, list[float]] = {}
            for k, agg_arr, min_arr, max_arr in col_items:
                v = agg_arr[i]
                if v == v:
                    d[k] = [v, min_arr[i], max_arr[i]]
            col_rows.append((ts, d))
        if not self._has_legacy[res]:
            return col_rows, cov_list

        leg_rows, leg_weights = self._query_legacy(res, t0, t1, keys)
        if not leg_rows:
            return col_rows, cov_list
        if not col_rows:
            return leg_rows, leg_weights

        # Merge by timestamp; legacy r{res} wins on collision (handles rollback overwrites by older agents)
        merged: dict[float, tuple[dict, float]] = {
            ts: (d, w) for (ts, d), w in zip(col_rows, cov_list, strict=True)
        }
        for (ts, d), w in zip(leg_rows, leg_weights, strict=True):
            merged[ts] = (d, w)
        ordered_ts = sorted(merged)
        return [(ts, merged[ts][0]) for ts in ordered_ts], [merged[ts][1] for ts in ordered_ts]

    def prune(self, now: float, retention: dict[int, float]) -> None:
        db = self._conn()
        for res, keep_s in retention.items():
            cutoff = int(now - keep_s)
            for t in (TABLES[res], COVERED[res]):
                db.execute(f"DELETE FROM {t} WHERE ts < ?", (cutoff,))
            if self._has_legacy[res]:
                self._has_legacy[res] = (
                    db.execute(f"SELECT 1 FROM {TABLES[res]} LIMIT 1").fetchone() is not None
                )

            max_chunk_span = res * _MAX_CHUNK_ROWS
            full_cut = cutoff - max_chunk_span
            db.execute("DELETE FROM col_meta WHERE res = ? AND chunk_ts <= ?", (res, full_cut))
            db.execute("DELETE FROM col_chunks WHERE res = ? AND chunk_ts <= ?", (res, full_cut))

            open_chunk = self._open.get(res)
            if open_chunk is not None and open_chunk.chunk_ts < cutoff:
                self._open.pop(res, None)

            # Trim any single boundary chunk spanning cutoff
            for chunk_ts, ts_blob, cov_blob in db.execute(
                "SELECT chunk_ts, ts_arr, cov_arr FROM col_meta"
                " WHERE res = ? AND chunk_ts > ? AND chunk_ts < ?",
                (res, full_cut, cutoff),
            ).fetchall():
                t_arr = array("q")
                t_arr.frombytes(ts_blob)
                keep_idx = bisect_left(t_arr, cutoff)
                if keep_idx == 0:
                    continue
                if keep_idx >= len(t_arr):
                    db.execute("DELETE FROM col_meta WHERE res = ? AND chunk_ts = ?", (res, chunk_ts))
                    db.execute("DELETE FROM col_chunks WHERE res = ? AND chunk_ts = ?", (res, chunk_ts))
                    continue
                c_arr = array("d")
                c_arr.frombytes(cov_blob)
                new_ts = t_arr[keep_idx:]
                new_cov = c_arr[keep_idx:]
                db.execute(
                    "UPDATE col_meta SET n = ?, ts_arr = ?, cov_arr = ? WHERE res = ? AND chunk_ts = ?",
                    (len(new_ts), new_ts.tobytes(), new_cov.tobytes(), res, chunk_ts),
                )
                for mid, blob in db.execute(
                    "SELECT metric_id, data FROM col_chunks WHERE res = ? AND chunk_ts = ?",
                    (res, chunk_ts),
                ).fetchall():
                    arr = array("d")
                    arr.frombytes(_unpack_chunk(blob))
                    trimmed = arr[3 * keep_idx :]
                    if not trimmed or not any(v == v for v in trimmed[::3]):
                        db.execute(
                            "DELETE FROM col_chunks WHERE res = ? AND metric_id = ? AND chunk_ts = ?",
                            (res, mid, chunk_ts),
                        )
                    else:
                        db.execute(
                            "UPDATE col_chunks SET data = ? WHERE res = ? AND metric_id = ? AND chunk_ts = ?",
                            (_pack_chunk(trimmed), res, mid, chunk_ts),
                        )
        db.commit()

    def clear(self) -> None:
        db = self._conn()
        for t in (*TABLES.values(), *COVERED.values(), "col_chunks", "col_meta", "metric_dict"):
            db.execute(f"DELETE FROM {t}")
        self._open.clear()
        self._metric_to_id.clear()
        self._id_to_metric.clear()
        self._has_legacy = {10: False, 60: False}
        db.commit()
        db.execute("VACUUM")

    def close(self) -> None:
        if self.db is not None:
            self.db.close()
            self.db = None
        self._open.clear()
        self._metric_to_id.clear()
        self._id_to_metric.clear()
        self._has_legacy = {10: False, 60: False}
