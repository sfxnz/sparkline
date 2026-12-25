"""Sampling loop: runs collectors, keeps the ring buffer, fans samples out to subscribers, feeds rollups."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import time
from array import array
from bisect import bisect_right
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from enum import StrEnum
from typing import cast

import psutil

from ..common import native
from ..common.metrics import flatten
from ..common.ring import SampleRing
from ..common.schema import CpuSample, HistoryResponse, MemSample, Sample
from .collectors import Collector
from .store import Rollup, Store, agg_code, bucket_width, choose_resolution, downsample, downsample_columns

log = logging.getLogger(__name__)

QUEUE_SIZE = 32
PRUNE_EVERY_S = 3600
SELF_LOG_EVERY_S = 60


class SamplerState(StrEnum):
    INIT = "init"
    WARMING = "warming"
    RUNNING = "running"
    STOPPING = "stopping"
    STOPPED = "stopped"


class LatestSample:
    """Callable getter for ``Sampler.latest`` that also lets async callers await the next sample."""

    def __init__(self, sampler: Sampler) -> None:
        self._sampler = sampler

    def __call__(self) -> Sample | None:
        return self._sampler.latest

    async def wait_next(self, last_ts: float | None, stop: asyncio.Event) -> Sample | None:
        return await self._sampler.wait_next(last_ts, stop)


_EMPTY: dict[str, list | None] = {"gpu": [], "net": [], "disk": [], "fs": [], "temps": [], "procs": None}


def _placeholder(field: str) -> MemSample | CpuSample:
    if field == "mem":
        return MemSample(
            total=0,
            available=0,
            used=0,
            free=0,
            anon=0,
            cache=0,
            shmem=0,
            kernel=0,
            other=0,
            swap_total=0,
            swap_used=0,
        )
    return CpuSample(util=0, per_core=[], freq_mhz=[], load1=0, load5=0, load15=0)


class Sampler:
    def __init__(
        self,
        node_id: str,
        collectors: list[Collector],
        interval_ms: int = 1000,
        ring_seconds: int = 900,
        store: Store | None = None,
        retention_10s_days: float = 7,
        retention_60s_days: float = 30,
    ):
        if not 250 <= interval_ms <= 5000:
            raise ValueError("interval_ms must be between 250 and 5000")
        self.node_id = node_id
        self.collectors = collectors
        self.interval_ms = interval_ms
        self.ring = SampleRing(seconds=math.inf, max_rows=max(1, ring_seconds * 1000 // interval_ms))
        self.latest: Sample | None = None
        self.seq = 0
        self.subscribers: set[asyncio.Queue] = set()
        self.store = store
        self.retention = {10: retention_10s_days * 86400, 60: retention_60s_days * 86400}
        self.rollups = [Rollup(10, interval_ms / 1000), Rollup(60, interval_ms / 1000)]
        self._tick_exec = ThreadPoolExecutor(1, thread_name_prefix="sampler")
        self._db = ThreadPoolExecutor(1, thread_name_prefix="store")
        self._last_good: dict[str, object] = {}
        self._procs_ts: float | None = None
        self._task: asyncio.Task | None = None
        self.state: SamplerState = SamplerState.INIT
        self._sample_ev: asyncio.Event | None = None

    # -- collection (runs in a worker thread) -------------------------------------------------------
    def tick(self) -> Sample:
        fields: dict = dict(_EMPTY)
        errors: dict[str, str] = {}
        for c in self.collectors:
            try:
                got = c.collect()
                reported = got.pop("errors", {})
                if not isinstance(reported, dict):
                    raise TypeError(f"errors must be a dict, not {type(reported).__name__}")
            except Exception as e:  # fault isolation: one collector never sinks the sample
                errors[c.name] = f"{type(e).__name__}: {e}"
                log.debug("collector %s failed", c.name, exc_info=True)
                continue
            errors |= reported
            fields.update(got)
        for f in ("mem", "cpu"):  # required by the schema: reuse the last good reading, flagged in errors
            if f in fields:
                self._last_good[f] = fields[f]
            else:
                fields[f] = self._last_good.get(f) or _placeholder(f)
                errors.setdefault(f, "no data")
        self.seq += 1
        ts = time.time()
        if fields["procs"] is not None:
            self._procs_ts = ts
        return Sample(
            node_id=self.node_id,
            ts=ts,
            seq=self.seq,
            interval_ms=self.interval_ms,
            errors=errors,
            procs_ts=self._procs_ts,
            **fields,
        )

    def _record(self, s: Sample) -> str:
        """Ring + rollups (worker thread). Closed buckets are written on the store thread."""
        js = s.model_dump_json()
        flat = flatten(s)
        self.ring.add(s.ts, flat)
        self.latest = s
        if self.store is None:
            return js
        for r in self.rollups:
            done = r.add(s.ts, flat)
            if done:
                self._db.submit(self._safe, self.store.write, r.width, *done)
        return js

    @staticmethod
    def _safe(fn: Callable[..., object], *args: object) -> object:
        try:
            return fn(*args)
        except Exception:
            log.exception("store operation failed")
            return None

    def collect_once(self) -> str:
        """One tick: collect, record; returns the sample JSON."""
        return self._record(self.tick())

    def _flush_rollups(self) -> None:
        if self.store is None:
            return
        for r in self.rollups:
            done = r.flush()
            if done:
                self._db.submit(self._safe, self.store.write, r.width, *done)

    def _reset_rollups(self) -> None:
        for r in self.rollups:
            r.reset()

    def latest_getter(self) -> LatestSample:
        return LatestSample(self)

    def _notify_sample(self) -> None:
        ev = self._sample_ev
        if ev is not None:
            self._sample_ev = asyncio.Event()
            ev.set()

    async def wait_next(self, last_ts: float | None, stop: asyncio.Event) -> Sample | None:
        """Wait until a sample newer than ``last_ts`` arrives or ``stop`` is set."""
        s = self.latest
        if s is not None and s.ts != last_ts:
            return s
        if stop.is_set():
            return None
        if self._sample_ev is None:
            self._sample_ev = asyncio.Event()
        sample_wait = asyncio.create_task(self._sample_ev.wait())
        stop_wait = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait({sample_wait, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in (sample_wait, stop_wait):
                if not t.done():
                    t.cancel()
            await asyncio.gather(sample_wait, stop_wait, return_exceptions=True)
        return self.latest if not stop.is_set() else None

    # -- loop ------------------------------------------------------------------------------------------
    def start(self) -> None:
        if self.state != SamplerState.INIT:
            return
        self.state = SamplerState.WARMING
        self._task = asyncio.get_running_loop().create_task(self.run())

    async def stop(self) -> None:
        if self.state == SamplerState.STOPPED:
            return
        self.state = SamplerState.STOPPING
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        loop = asyncio.get_running_loop()
        # Running flush on _tick_exec serialises behind any in-flight collect_once() before closing _db.
        await loop.run_in_executor(self._tick_exec, self._flush_rollups)
        await asyncio.to_thread(self._tick_exec.shutdown, True)
        if self.store is not None:
            self._db.submit(self.store.close)
        await asyncio.to_thread(self._db.shutdown, True)
        self.state = SamplerState.STOPPED

    async def run(self) -> None:
        interval = self.interval_ms / 1000
        loop = asyncio.get_running_loop()
        self.state = SamplerState.WARMING
        # Warm-up tick, discarded: primes the delta collectors (CPU, net, disk, GPU violations, process CPU)
        # so the first recorded sample carries real rates instead of 0.0 for "no previous reading".
        try:
            await loop.run_in_executor(self._tick_exec, self.tick)
        except Exception:
            log.exception("warm-up tick failed")
        self.seq = 0
        self.state = SamplerState.RUNNING
        # The first recorded tick runs immediately. Each tick advances the deadline once.
        next_t = last_prune = last_self = loop.time()
        me = psutil.Process()
        me.cpu_percent(None)
        if self.store is not None:
            self._db.submit(self._safe, self.store.prune, time.time(), self.retention)
        while True:
            try:
                sample_json = await loop.run_in_executor(self._tick_exec, self.collect_once)
                self._notify_sample()
                self._broadcast(sample_json)
            except Exception:
                log.exception("sampling tick failed")
            now = loop.time()
            if self.store is not None and now - last_prune > PRUNE_EVERY_S:
                last_prune = now
                self._db.submit(self._safe, self.store.prune, time.time(), self.retention)
            if now - last_self > SELF_LOG_EVERY_S and log.isEnabledFor(logging.DEBUG):
                last_self = now
                log.debug(
                    "self: cpu %.2f%% rss %.1f MiB, %d subscribers",
                    me.cpu_percent(None),
                    me.memory_info().rss / 2**20,
                    len(self.subscribers),
                )
            next_t += interval
            if next_t < now:  # fell behind (e.g. suspended): resync instead of bursting
                next_t = now + interval
            await asyncio.sleep(next_t - now)

    # -- fan-out -----------------------------------------------------------------------------------------
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(QUEUE_SIZE)
        self.subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)

    def _broadcast(self, sample_json: str) -> None:
        if not self.subscribers:
            return
        self.publish(f'{{"type":"sample","node_id":{json.dumps(self.node_id)},"sample":{sample_json}}}')

    def publish(self, msg: str) -> None:
        """Send a pre-serialised stream message (e.g. "bench") to every subscriber."""
        for q in self.subscribers:
            if q.full():
                q.get_nowait()  # drop oldest for slow consumers
            q.put_nowait(msg)

    # -- history -----------------------------------------------------------------------------------------
    def _query_store(self, res: int, t0: float, t1: float, keys: list[str] | None) -> tuple[str, object]:
        assert self.store is not None
        if self.store.has_legacy_in_range(res, t0, t1):
            return "legacy", self.store.query(res, t0, t1, keys)
        return "columnar", self.store.query_columns(res, t0, t1, keys)

    def _pack_ring_tail(
        self,
        ring_oldest: float,
        interval: float,
        t_from: float,
        t_to: float,
        keys: list[str] | None,
    ) -> bytes:
        r_ts, r_cols = self.ring.columns(max(t_from, ring_oldest), t_to, keys)
        return native.pack_ring_tail(ring_oldest, interval, r_ts, r_cols)

    def _try_native_history(
        self,
        res: int,
        t0: float,
        t1: float,
        points: int,
        keys: list[str] | None,
        tail_bytes: bytes | None = None,
    ) -> str | None:
        assert self.store is not None
        if self.store.has_legacy_in_range(res, t0, t1):
            return None
        if tail_bytes is None:
            return native.query_history_json(self.store.path, self.node_id, res, t0, t1, points, keys)
        return native.query_history_with_tail_json(
            self.store.path, self.node_id, res, t0, t1, points, keys, tail_bytes
        )

    async def _query_native_history(
        self,
        res: int,
        t_from: float,
        t_to: float,
        points: int,
        keys: list[str] | None,
        interval: float,
        ring_oldest: float | None,
    ) -> str | None:
        tail_bytes = (
            await asyncio.to_thread(self._pack_ring_tail, ring_oldest, interval, t_from, t_to, keys)
            if ring_oldest is not None and t_to > ring_oldest
            else None
        )
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            self._db, self._try_native_history, res, t_from, t_to, points, keys, tail_bytes
        )

    async def history_json(
        self, keys: list[str] | None, t_from: float | None, t_to: float | None, points: int = 600
    ) -> str:
        """Return HistoryResponse JSON, using the zero-copy native SQLite path when eligible."""
        now = time.time()
        t_to = t_to if t_to is not None else now
        t_from = t_from if t_from is not None else t_to - 900
        points = max(1, min(points, 5000))
        interval = self.interval_ms / 1000
        ring_oldest = self.ring.oldest_ts()
        res = choose_resolution(t_from, t_to, now, ring_oldest, interval, self.retention[10], points)
        if res != interval and self.store is not None and native.is_available():
            raw = await self._query_native_history(
                int(res), t_from, t_to, points, keys, interval, ring_oldest
            )
            if raw is not None:
                return raw
        resp = await self._history_python(keys, t_from, t_to, points, interval, ring_oldest, res)
        return resp.model_dump_json()

    async def history(
        self, keys: list[str] | None, t_from: float | None, t_to: float | None, points: int = 600
    ) -> HistoryResponse:
        now = time.time()
        t_to = t_to if t_to is not None else now
        t_from = t_from if t_from is not None else t_to - 900
        points = max(1, min(points, 5000))
        interval = self.interval_ms / 1000
        # The ring's oldest sample (not its nominal window) decides: just after an agent restart the ring
        # holds a minute or two, and older data in the range is read from SQLite instead of being dropped.
        ring_oldest = self.ring.oldest_ts()
        res = choose_resolution(t_from, t_to, now, ring_oldest, interval, self.retention[10], points)
        if res != interval and self.store is not None and native.is_available():
            raw = await self._query_native_history(
                int(res), t_from, t_to, points, keys, interval, ring_oldest
            )
            if raw is not None:
                return HistoryResponse.model_validate_json(raw)
        return await self._history_python(keys, t_from, t_to, points, interval, ring_oldest, res)

    async def _history_python(
        self,
        keys: list[str] | None,
        t_from: float,
        t_to: float,
        points: int,
        interval: float,
        ring_oldest: float | None,
        res: float,
    ) -> HistoryResponse:
        loop = asyncio.get_running_loop()
        weights: list[float] | None = None
        mixed = False
        _ColArr = list[float | None] | array[float]
        cols: Mapping[str, tuple[int, _ColArr, _ColArr, _ColArr]]
        if res == interval or self.store is None:
            ts_list, r_cols = await asyncio.to_thread(self.ring.columns, t_from, t_to, keys)
            cols = {k: (agg_code(k), arr, arr, arr) for k, arr in r_cols.items()}
        else:
            mode, payload = await loop.run_in_executor(
                self._db, self._query_store, int(res), t_from, t_to, keys
            )
            if mode == "legacy":
                rows, covered = cast(tuple[list[tuple[float, dict[str, list[float]]]], list[float]], payload)
                weights = covered
                if ring_oldest is not None and t_to > ring_oldest:
                    ring = self.ring.rows()
                    older = sum(1 for ts, _ in rows if ts + res / 2 <= ring_oldest)
                    recent = await asyncio.to_thread(_ring_rows, ring, max(t_from, ring_oldest), t_to, keys)
                    if older:
                        rows, weights = rows[:older] + recent, covered[:older] + [interval] * len(recent)
                        mixed = True
                    else:
                        rows, res, weights = recent, interval, None
                bucketed = mixed or len(rows) > points
                rows = await asyncio.to_thread(
                    downsample, rows, t_from, t_to, points, keys, res, weights if bucketed else None
                )
                all_keys = keys if keys is not None else sorted({k for _, d in rows for k in d})
                out = HistoryResponse(
                    node_id=self.node_id,
                    resolution_s=bucket_width(t_from, t_to, points, res) if bucketed else res,
                    ts=[round(t, 3) for t, _ in rows],
                    series={},
                    min={},
                    max={},
                )
                for k in all_keys:
                    vals = [d.get(k) for _, d in rows]
                    out.series[k] = [v[0] if v else None for v in vals]
                    out.min[k] = [v[1] if v else None for v in vals]
                    out.max[k] = [v[2] if v else None for v in vals]
                return out

            _StoreCols = dict[str, tuple[int, array[float], array[float], array[float]]]
            s_ts, s_cov, s_cols = cast(tuple[list[float], list[float], _StoreCols], payload)
            weights = s_cov
            if ring_oldest is not None and t_to > ring_oldest:
                # Whole buckets older than the ring; the newest part (incl. the open bucket, not in SQLite
                # yet) comes from the ring. With nothing older (a young agent): the ring alone, at full rate.
                half_res = res / 2
                older = bisect_right(s_ts, ring_oldest - half_res)
                while older < len(s_ts) and s_ts[older] + half_res <= ring_oldest:
                    older += 1
                while older > 0 and s_ts[older - 1] + half_res > ring_oldest:
                    older -= 1
                r_ts, r_cols = await asyncio.to_thread(
                    self.ring.columns, max(t_from, ring_oldest), t_to, keys
                )
                if older:
                    ts_list, weights, cols = _concat_store_and_ring(
                        s_ts, s_cov, s_cols, older, r_ts, r_cols, interval
                    )
                    mixed = True
                else:
                    ts_list = r_ts
                    cols = {k: (agg_code(k), arr, arr, arr) for k, arr in r_cols.items()}
                    res = interval
                    weights = None
            else:
                ts_list = s_ts
                cols = s_cols

        bucketed = mixed or len(ts_list) > points
        out_ts, out_cols = await asyncio.to_thread(
            downsample_columns, ts_list, cols, t_from, t_to, points, res, weights if bucketed else None
        )
        all_keys = keys if keys is not None else sorted(out_cols)
        n_out = len(out_ts)
        out = HistoryResponse(
            node_id=self.node_id,
            # The width of each returned point, not the source table's: clients draw buckets this wide.
            resolution_s=bucket_width(t_from, t_to, points, res) if bucketed else res,
            ts=[round(t, 3) for t in out_ts],
            series={},
            min={},
            max={},
        )
        for k in all_keys:
            col = out_cols.get(k)
            if col is not None:
                out.series[k], out.min[k], out.max[k] = col
            else:
                out.series[k] = [None] * n_out
                out.min[k] = [None] * n_out
                out.max[k] = [None] * n_out
        return out

    async def clear_history(self) -> None:
        loop = asyncio.get_running_loop()
        self.ring.clear()
        if self.state != SamplerState.STOPPED:
            await loop.run_in_executor(self._tick_exec, self._reset_rollups)
        else:
            self._reset_rollups()
        if self.store is not None:
            await loop.run_in_executor(self._db, self.store.clear)


def _concat_store_and_ring(
    s_ts: list[float],
    s_cov: list[float],
    s_cols: Mapping[str, tuple[int, array, array, array]],
    older: int,
    r_ts: list[float],
    r_cols: Mapping[str, list[float | None]],
    interval: float,
) -> tuple[list[float], list[float], dict[str, tuple[int, array, array, array]]]:
    """Concatenate the prefix ``[:older]`` of columnar SQLite data with columnar ring tail."""
    nan = math.nan
    n_r = len(r_ts)
    ts_list = s_ts[:older] + r_ts
    weights = s_cov[:older] + [interval] * n_r
    cols: dict[str, tuple[int, array, array, array]] = {}
    for k, (code, s_agg, s_min, s_max) in s_cols.items():
        r_arr = r_cols.get(k)
        if r_arr is not None:
            r_d = array("d", (nan if v is None else v for v in r_arr))
            cols[k] = (code, s_agg[:older] + r_d, s_min[:older] + r_d, s_max[:older] + r_d)
        elif n_r:
            pad = array("d", [nan]) * n_r
            cols[k] = (code, s_agg[:older] + pad, s_min[:older] + pad, s_max[:older] + pad)
        else:
            cols[k] = (code, s_agg[:older], s_min[:older], s_max[:older])
    for k, r_arr in r_cols.items():
        if k in cols:
            continue
        pad = array("d", [nan]) * older
        r_d = array("d", (nan if v is None else v for v in r_arr))
        full = pad + r_d
        cols[k] = (agg_code(k), full, full, full)
    return ts_list, weights, cols


def _ring_rows(
    ring: list[tuple[float, Mapping[str, float]]], t0: float, t1: float, keys: list[str] | None = None
) -> list[tuple[float, dict]]:
    """Ring rows in [t0, t1] as rows of {key: [avg, min, max]}, holding only ``keys`` (None: all)."""
    if keys is None:
        return [(ts, {k: [v, v, v] for k, v in f.items()}) for ts, f in ring if t0 <= ts <= t1]
    return [(ts, {k: [f[k], f[k], f[k]] for k in keys if k in f}) for ts, f in ring if t0 <= ts <= t1]
