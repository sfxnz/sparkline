"""Text-only reference launches of DeepSeek V4.1 Flash 1214 EXL3 on two GB10s.

These are projections for the e23 packed FP8 groups. A generic MLA shape, a safetensors
file total including the NVMe Engram tables, or a pool count divided by a new window all
give different, misleading answers. See docs/coding-agents.md for assumptions and evidence.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict

GIB = 1 << 30
PAGE = 46_080
LIMIT = 500_000
# Two in-flight verify batches of 1+5 rows, plus the DSpark lookahead.
SPECULATIVE = 2 * (1 + 5) + 5
Mode = Literal["auto", "6g-8192", "6g-4096", "5g-4096", "4g-4096"]


class DeepSeekLaunch(BaseModel):
    """This is an explicit choice of quantization, image and TP, never inferred from a served alias."""

    model_config = ConfigDict(strict=True, extra="forbid")

    model: Literal["sfxnz/DeepSeek-V4.1-Flash-1214-EXL3"]
    engine: Literal["vllm-e23-1214"]
    configuration: Mode = "auto"
    scheduler_slots: Literal[4, 16] = 16


def _blocks(tokens: int, block: int) -> int:
    return (tokens + block - 1) // block


def pages(window: int, chunk: int) -> int:
    """Pages per stream on *each* rank. Bound prefill even if a smaller scheduling cap is installed."""
    # 43 sliding groups with a 128-token window, two in-flight chunks and one alignment block.
    sliding = min(_blocks(window, 64), _blocks(min(LIMIT, 127 + 2 * chunk), 64) + 1)
    # Three 2:1 compressed MLA/index groups, one 1:1 group and three compressor rings.
    return 43 * sliding + 3 * _blocks(window, 128) + _blocks(window, 64) + 3


class LaunchCost(BaseModel):
    model_config = ConfigDict(frozen=True)

    configuration: Mode
    prefill_tokens: int
    cache_bytes: int
    rank_bytes: int
    scheduler_slots: Literal[4, 16] = 16

    @property
    def equivalent_tokens(self) -> int:
        # The startup summary is normalized at max_model_len, before the null page.
        return (self.cache_bytes // PAGE) * LIMIT // pages(LIMIT, self.prefill_tokens)

    def required(self, agents: int, context: int) -> int:
        return self.rank_bytes

    def window(self, budget: int, agents: int) -> int:
        if budget < self.rank_bytes or not 1 <= agents <= self.scheduler_slots:
            return 0
        # A cache pool is replicated, never summed across TP ranks. Leave the global null
        # block untouched. The boot summary has no information about shorter prompt costs.
        each = (self.cache_bytes // PAGE - 1) // agents
        lo, hi = 0, LIMIT
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if pages(min(LIMIT, mid + SPECULATIVE), self.prefill_tokens) <= each:
                lo = mid
            else:
                hi = mid - 1
        return lo


# The largest observed text workload draw net of KV was 109.25 GiB at a 4096-token
# batch. Round up for host variability. Doubling the batch cost another ~0.5 GiB.
# OS headroom is separate. See docs/coding-agents.md for limits of these measurements.
_RUNTIME_BYTES = 219 * GIB // 2


def _profile(mode: Mode, gib: int, batch: int) -> LaunchCost:
    cache = gib * GIB
    return LaunchCost(
        configuration=mode,
        prefill_tokens=batch,
        cache_bytes=cache,
        rank_bytes=_RUNTIME_BYTES + cache + (GIB // 2 if batch == 8192 else 0),
    )


PROFILES = (
    _profile("6g-8192", 6, 8192),
    _profile("6g-4096", 6, 4096),
    _profile("5g-4096", 5, 4096),
    _profile("4g-4096", 4, 4096),
)


class LaunchEstimate(LaunchCost):
    """Hypothetical fit on an idle pair, separate from any recommendation using live memory."""

    equivalent_at_limit: int
    windows: list[int]
    agents: int | None
    context_tokens: int | None
    fits_memory: bool
    short_bytes: int | None
