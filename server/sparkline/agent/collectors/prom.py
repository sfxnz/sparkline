"""Prometheus text from a model server -> the canonical readings (LlmField). Pure: no IO and no clock.

FIELD_RULES is the only place that knows any server's metric names. A name is matched exactly after the
server's namespace ("vllm:", "trtllm_", "" for bare names), never by suffix, so
``cached_prompt_tokens_total`` cannot read as ``prompt_tokens_total``.
"""

from __future__ import annotations

import math
import re
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import pairwise
from typing import Literal, NamedTuple

from ...common import native
from ...common.metrics import LLM_MAX_AGE_S

LabelSet = tuple[tuple[str, str], ...]


class Series(NamedTuple):
    name: str
    labels: LabelSet
    value: float


_LINE = re.compile(
    r"([A-Za-z_:][A-Za-z0-9_:]*)\s*"
    r'(?:\{((?:[^}"]|"(?:[^"\\]|\\.)*")*)\})?'
    r"\s+(\S+)"
    r"(?:\s+-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)?"
    r"(?:\s+#.*)?"
    r"\s*$"
)
_LABEL = re.compile(r'\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"\s*,?')
_ESCAPE = re.compile(r"\\(.)")
_UNESCAPED = {"n": "\n"}


def parse_exposition(text: str) -> dict[str, list[Series]]:
    out: dict[str, list[Series]] = {}
    for line in text.splitlines():
        if not line or line[0] == "#":
            continue
        m = _LINE.match(line)
        if not m:
            continue
        name, raw_labels, raw_value = m.groups()
        try:
            value = float(raw_value)
        except ValueError:
            continue
        if not math.isfinite(value):
            continue
        labels = tuple(
            (k, _ESCAPE.sub(lambda e: _UNESCAPED.get(e.group(1), e.group(1)), v))
            for k, v in _LABEL.findall(raw_labels or "")
        )
        out.setdefault(name, []).append(Series(name, labels, value))
    return out


def parse_exposition_fast(raw: bytes | str, prefixes: Sequence[str] | None = None) -> dict[str, list[Series]]:
    """Parse Prometheus exposition text, using native Rust prefix extraction when available."""
    if prefixes and native.is_available():
        extracted = native.prom_extract_pairs(raw, list(prefixes))
        if extracted is not None:
            out: dict[str, list[Series]] = {}
            for name, labels_pairs, value in extracted:
                out.setdefault(name, []).append(Series(name, labels_pairs, value))
            return out
    text = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
    return parse_exposition(text)


class Source(NamedTuple):
    suffix: str
    where: LabelSet = ()


RuleKind = Literal["gauge", "rate", "quantile"]


@dataclass(frozen=True)
class Rule:
    field: str
    kind: RuleKind
    sources: tuple[Source, ...]
    agg: Literal["sum", "max"] = "sum"  # across label sets (vLLM engine=, one KV pool per stream)
    scale: float = 1.0
    q: float = 0.0


def _named(*suffixes: str) -> tuple[Source, ...]:
    return tuple(Source(s) for s in suffixes)


FIELD_RULES: tuple[Rule, ...] = (
    Rule("running", "gauge", _named("num_requests_running", "num_running_reqs", "requests_processing")),
    Rule("waiting", "gauge", _named("num_requests_waiting", "num_queue_reqs", "requests_deferred")),
    Rule(
        "kv_cache_pct",
        "gauge",
        _named("kv_cache_usage_perc", "gpu_cache_usage_perc", "kv_cache_utilization", "token_usage"),
        agg="max",
        scale=100.0,  # each is a 0..1 fraction, "perc" in the name or not
    ),
    Rule(
        "gen_tps",
        "rate",
        # A counter that advances while tokens are produced comes first: one that counts a request's
        # tokens when it finishes reads 0 through a long generation and spikes at its end.
        (Source("scheduler_tokens_total", (("mode", "decode"),)),)
        + _named("generation_tokens_total", "tokens_predicted_total"),
    ),
    Rule("prompt_tps", "rate", _named("prompt_tokens_total")),
    Rule("preempt_per_s", "rate", _named("num_preemptions_total", "preemptions_total")),
    # vLLM counts all finish reasons here. Only the explicit error series distinguishes server
    # failures from client aborts, truncated generations or a version that never counts errors.
    Rule("failures_per_s", "rate", (Source("request_success_total", (("finished_reason", "error"),)),)),
    Rule("ttft_p50_s", "quantile", _named("time_to_first_token_seconds"), q=0.5),
    Rule("ttft_p95_s", "quantile", _named("time_to_first_token_seconds"), q=0.95),
    Rule("mem_bytes", "gauge", _named("gpu_memory_usage_bytes", "device_memory_bytes")),
)

KNOWN_NAMESPACES: dict[str, str] = {
    "vllm:": "vLLM",
    "sglang:": "SGLang",
    "llamacpp:": "llama.cpp",
    "trtllm_": "TensorRT-LLM",
}
# Any HTTP service may export a gauge named like the request, preemption or memory rules. Only a model
# server counts tokens or times the first one.
PROOF_FIELDS = frozenset({"gen_tps", "prompt_tps", "ttft_p50_s", "ttft_p95_s"})
SLEEP_GAUGES = ("engine_sleep_state", "engine_parked")
INFO_GAUGES = ("server_info", "build_info")
START_GAUGE = "process_start_time_seconds"


def _matching(series: Mapping[str, list[Series]], ns: str, rule: Rule) -> list[Series]:
    tail = "_bucket" if rule.kind == "quantile" else ""
    for src in rule.sources:
        found = [s for s in series.get(ns + src.suffix + tail, ()) if set(src.where) <= set(s.labels)]
        if found:
            return found
    return []


def pick_namespace(series: Mapping[str, list[Series]], need_proof: bool = False) -> str | None:
    """The namespace the most rules read. ``need_proof`` is for metrics that are the only sign of a model
    server: it leaves out a namespace that is neither a known server's nor fills a PROOF_FIELDS rule."""
    candidates = {""}
    for name in series:
        head, colon, _ = name.partition(":")
        candidates.add(head + colon if colon else name.partition("_")[0] + "_")
    best, best_rank = None, (0, False, 0)
    for ns in candidates:
        fields = {rule.field for rule in FIELD_RULES if _matching(series, ns, rule)}
        if need_proof and ns not in KNOWN_NAMESPACES and not fields & PROOF_FIELDS:
            continue
        rank = (len(fields), ns.endswith(":"), len(ns))
        if fields and rank > best_rank:
            best, best_rank = ns, rank
    return best


def _asleep(s: Series) -> bool:
    # vLLM writes one series per sleep_state label and marks the engine awake with awake = 1.
    return s.value == 0 if ("sleep_state", "awake") in s.labels else s.value > 0


Buckets = tuple[tuple[float, float], ...]


def _buckets(found: list[Series]) -> Buckets | None:
    by_le: dict[float, float] = {}
    layouts: dict[LabelSet, set[float]] = {}
    for s in found:
        try:
            labels = dict(s.labels)
            le = float(labels.pop("le"))
        except (KeyError, ValueError):
            return None
        if math.isnan(le) or le < 0:
            return None
        layout = layouts.setdefault(tuple(sorted(labels.items())), set())
        if le in layout:
            return None
        layout.add(le)
        by_le[le] = by_le.get(le, 0.0) + s.value
    # Summing buckets with mismatched boundaries across engines fabricates a distribution.
    if math.inf not in by_le or any(layout != by_le.keys() for layout in layouts.values()):
        return None
    return tuple(sorted(by_le.items()))


@dataclass(frozen=True)
class Scrape:
    t: float
    epoch: tuple[object, ...]
    gauges: Mapping[str, float]
    counters: Mapping[str, float]
    counter_series: Mapping[str, Mapping[tuple[str, LabelSet], float]]
    histograms: Mapping[str, Buckets]
    present: frozenset[str]
    info: Mapping[str, str]
    sleeping: bool
    started_ts: float | None


def reduce_scrape(series: Mapping[str, list[Series]], ns: str, t: float) -> Scrape:
    gauges: dict[str, float] = {}
    counters: dict[str, float] = {}
    counter_series: dict[str, dict[tuple[str, LabelSet], float]] = {}
    histograms: dict[str, Buckets] = {}
    present = set()
    for rule in FIELD_RULES:
        found = _matching(series, ns, rule)
        if not found:
            continue
        present.add(rule.field)
        values = [s.value for s in found]
        if rule.kind == "gauge":
            gauges[rule.field] = (max(values) if rule.agg == "max" else sum(values)) * rule.scale
            continue
        # Retain counter and bucket identities locally. Engine restarts can be hidden by
        # summing labels, and a new engine can already have many errors when first seen.
        parts = {(s.name, tuple(sorted(s.labels))): s.value for s in found}
        total = sum(values)
        if len(parts) != len(found) or min(values) < 0 or not math.isfinite(total):
            continue
        if rule.kind == "rate":
            counters[rule.field] = total
        elif buckets := _buckets(found):
            histograms[rule.field] = buckets
        else:
            continue
        counter_series[rule.field] = parts

    def first(name: str) -> Series | None:
        return next(iter(series.get(ns + name) or series.get(name) or ()), None)

    info = next((dict(s.labels) for name in INFO_GAUGES if (s := first(name))), {})
    start = first(START_GAUGE)
    started_ts = start.value if start else None
    return Scrape(
        t=t,
        epoch=(started_ts, info.get("instance")),
        gauges=gauges,
        counters=counters,
        counter_series=counter_series,
        histograms=histograms,
        present=frozenset(present),
        info=info,
        sleeping=any(_asleep(s) for name in SLEEP_GAUGES for s in series.get(ns + name, ())),
        started_ts=started_ts,
    )


RATE_WINDOW_S = 10.0
QUANTILE_WINDOW_S = 60.0


def _was_reset(new: Scrape, old: Scrape) -> bool:
    for name, parts in new.counter_series.items():
        previous = old.counter_series.get(name, {})
        if any(value < previous.get(key, 0.0) for key, value in parts.items()):
            return True
    for f in new.histograms.keys() & old.histograms.keys():
        if [le for le, _ in new.histograms[f]] != [le for le, _ in old.histograms[f]]:
            return True
    return False


@dataclass
class Window:
    scrapes: deque[Scrape] = field(default_factory=deque)
    _since: dict[str, float] = field(default_factory=dict)

    def clear(self) -> None:
        """After an outage or model change, derive rates and quantiles from fresh observations."""
        self.scrapes.clear()
        self._since.clear()

    def push(self, s: Scrape) -> None:
        if self.scrapes:
            last = self.scrapes[-1]
            if s.t <= last.t:
                return
            # A stalled poller may miss an outage entirely. Once the previous poll
            # has expired, a 60-second histogram must not revive its latency readings.
            if s.t - last.t > LLM_MAX_AGE_S or s.epoch != last.epoch or _was_reset(s, last):
                self.clear()
            else:
                for name, parts in s.counter_series.items():
                    if parts.keys() != last.counter_series.get(name, {}).keys():
                        self._since[name] = s.t
                # Only adjacent scrapes need the per-engine labels. Keep just the totals and
                # bucket counts from older observations, even on servers with many engines.
                self.scrapes[-1] = replace(last, counter_series={})
        self.scrapes.append(s)
        while self.scrapes[0].t < s.t - QUANTILE_WINDOW_S:
            self.scrapes.popleft()

    def _base_for(self, name: str, seconds: float) -> Scrape:
        """Earliest continuous sample with the same model, engines and histogram boundaries."""
        cutoff = max(self.scrapes[-1].t - seconds, self._since.get(name, -math.inf))
        return next(s for s in self.scrapes if s.t >= cutoff)

    def derive(self) -> dict[str, float]:
        if not self.scrapes:
            return {}
        new = self.scrapes[-1]
        out = dict(new.gauges)
        for f, count in new.counters.items():
            base = self._base_for(f, RATE_WINDOW_S)
            if base.t < new.t:
                out[f] = round((count - base.counters[f]) / (new.t - base.t), 3)
        for rule in FIELD_RULES:
            if rule.kind == "quantile" and rule.field in new.histograms:
                old = self._base_for(rule.field, QUANTILE_WINDOW_S)
                delta = tuple(
                    (le, n - m)
                    for (le, n), (_, m) in zip(
                        new.histograms[rule.field], old.histograms[rule.field], strict=True
                    )
                )
                if (v := histogram_quantile(rule.q, delta)) is not None:
                    out[rule.field] = round(v, 4)
        return out


def histogram_quantile(q: float, buckets: Buckets) -> float | None:
    """Prometheus's histogram_quantile on cumulative buckets: None with no observation; linear inside the
    bucket holding rank q * total, from 0 for the first; the highest finite bound for a rank in +Inf."""
    total = buckets[-1][1] if buckets else 0.0
    if total <= 0 or len(buckets) < 2:
        return None
    if any(n > m for (_, n), (_, m) in pairwise(buckets)):
        return None  # inconsistent cumulative observations
    rank = q * total
    lower, below = 0.0, 0.0
    for le, count in buckets[:-1]:
        if count >= rank:
            return lower + (le - lower) * (rank - below) / (count - below) if count > below else le
        lower, below = le, count
    return buckets[-2][0]
