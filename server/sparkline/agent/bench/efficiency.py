"""Inference output per joule of GPU rail energy during the benchmark client invocation.

The console's chart series can carry forward missing readings. Integrate the agent's original
samples instead, only when they bracket both boundaries and cover the whole invocation.
"""

from __future__ import annotations

import asyncio
import math
from typing import Any

from ...common.schema import Sample
from .runner import Job
from .specs import LlmInferenceParams, is_gb10, levels


def local_recipe(job: Job, port: int) -> str | None:
    """A local port alone can't distinguish single-node inference from a distributed server."""
    coordinator = job.runner._coordinator
    slot = coordinator.serve_slot
    if (
        coordinator.serve_phase == "serving"
        and slot
        and slot.nodes == 1
        and slot.port == port
        and len(job.info.gpus) == 1
        and is_gb10(job.info)
        and job.info.gpus[0].backend == "nvml"
    ):
        return slot.serve_id
    return None


def completion_tokens(detail: dict[str, Any], params: LlmInferenceParams) -> int | None:
    """Require every planned request and actual server usage, never stream chunk estimates."""
    llm = detail.get("llm")
    rows = llm.get("levels") if isinstance(llm, dict) else None
    planned = levels(params.concurrency, params.sweep)
    if not isinstance(rows, list) or len(rows) != len(planned):
        return None
    total = 0
    for size, row in zip(planned, rows, strict=True):
        requests = max(params.requests, size)
        if (
            not isinstance(row, dict)
            or row.get("level") != size
            or row.get("requests") != requests
            or row.get("ok") != requests
            or row.get("failed") != 0
            or row.get("completion_tokens_source") != "usage"
        ):
            return None
        count = row.get("completion_tokens")
        if type(count) is not int or not requests <= count <= requests * params.max_tokens:
            return None
        total += count
    return total


class RailEnergy:
    """Constant-space trapezoidal integration of consecutive GB10 GPU power samples."""

    def __init__(self, start: float, before: Sample):
        self.start = start
        self.interval = before.interval_ms / 1000
        self.joules = 0.0
        self.samples = 0
        self.last_ts = before.ts
        self.last_seq = before.seq
        self.last_w = 0.0
        self.valid = 0 <= start - before.ts <= 2 * self.interval
        self.add(before)

    def add(self, sample: Sample, end: float | None = None) -> None:
        if not self.valid or (self.samples and sample.ts == self.last_ts and sample.seq == self.last_seq):
            return
        watts = sample.gpu[0].power_w if len(sample.gpu) == 1 and sample.gpu[0].index == 0 else None
        if watts is None or not math.isfinite(watts) or watts <= 0:
            self.valid = False
            return
        if self.samples:
            dt = sample.ts - self.last_ts
            if sample.seq != self.last_seq + 1 or not 0 < dt <= 2 * self.interval:
                self.valid = False
                return
            # Interpolate the two boundary powers, so idle time before or after the run is excluded.
            left = max(self.start, self.last_ts)
            right = sample.ts if end is None else min(end, sample.ts)
            if right > left:
                slope = (watts - self.last_w) / dt
                mean = self.last_w + slope * ((left - self.last_ts) + (right - self.last_ts)) / 2
                self.joules += mean * (right - left)
        self.last_ts, self.last_seq, self.last_w = sample.ts, sample.seq, watts
        self.samples += 1

    async def finish(self, job: Job, end: float) -> float | None:
        """One bounded wait for the first reading after the run. Never extrapolate the final interval."""
        if not self.valid or end - self.start < 3 * self.interval or self.last_ts > end:
            return None
        latest = job.runner.latest
        if (sample := latest()) is not None:
            self.add(sample, end)
        if self.valid and self.last_ts < end:
            wait_next = getattr(latest, "wait_next", None)
            if wait_next is None:
                return None
            try:
                async with asyncio.timeout(2 * self.interval):
                    after = await wait_next(self.last_ts, asyncio.Event())
            except TimeoutError:
                return None
            if after is not None:
                self.add(after, end)
        if self.valid and self.last_ts >= end and 0 < self.joules < math.inf:
            return self.joules
        return None
