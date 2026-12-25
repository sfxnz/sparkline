"""Alert engine: evaluates rules against every flattened sample and node status changes."""

from __future__ import annotations

import fnmatch
import math
import re
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from functools import lru_cache
from typing import Literal

from ..common.metrics import GPU_TOTALS, LLM_MAX_AGE_S, flatten
from ..common.schema import AlertRule, Event, NodeInfo, NodeStatus, Problem, Sample
from ..common.throttle import decode

GIB = 1 << 30
DEFAULT_RULES: list[AlertRule] = [
    AlertRule(id="gpu_temp_high", name="GPU temperature high", metric="gpu*.temp_c", threshold=80, for_s=30),
    AlertRule(
        id="gpu_temp_critical",
        name="GPU temperature critical",
        metric="gpu*.temp_c",
        threshold=85,
        for_s=10,
        severity="critical",
    ),
    # For kind="throttle", threshold is the bitmask of NVML clocks-event reasons to watch.
    AlertRule(
        id="gpu_throttle",
        name="GPU throttling",
        kind="throttle",
        metric="gpu*.throttle_mask",
        threshold=0x8 | 0x20 | 0x40 | 0x80,
        for_s=10,
    ),
    AlertRule(
        id="gpu_power_cap",
        name="Power capping",
        kind="throttle",
        metric="gpu*.throttle_mask",
        threshold=0x4,
        for_s=10,
        severity="info",
        enabled=False,
    ),
    AlertRule(
        id="mem_available_low",
        name="Memory running low",
        metric="mem.available",
        op="<",
        threshold=8 * GIB,
        for_s=30,
    ),
    AlertRule(id="mem_pressure", name="Memory pressure", metric="mem.psi_full", threshold=10, for_s=30),
    # for_s rides out a routine agent restart (one reconnect cycle) without a critical alert
    AlertRule(id="node_offline", name="Node offline", kind="node_offline", for_s=15, severity="critical"),
    AlertRule(id="link_down", name="Interconnect link down", kind="link_down", for_s=5),
    AlertRule(id="disk_full", name="Disk almost full", metric="fs.root.used_pct", threshold=90, for_s=60),
    AlertRule(
        id="nvme_temp_high",
        name="NVMe temperature high",
        metric="temp.nvme.composite",
        threshold=70,
        for_s=60,
    ),
]


_GPU_KEY = re.compile(r"gpu(\d+)\.(.+)")
_LLM_KEY = re.compile(r"llm\.([1-9][0-9]{0,4}|\*)\.[a-z0-9_]+")
_INFERENCE_FIELDS = (".ttft_p95_s", ".waiting", ".failures_per_s")


@lru_cache(maxsize=256)
def _glob_regex(pattern: str) -> re.Pattern[str]:
    return re.compile(fnmatch.translate(pattern))


def _watched_keys(metric: str, flat: Mapping[str, float]) -> list[str]:
    if "*" not in metric:
        return [metric]
    rx = _glob_regex(metric)
    keys = [k for k in flat if rx.match(k)]
    fields = {m[2] for k in keys if (m := _GPU_KEY.fullmatch(k))}
    shadowed_totals = {f"gpu.{f}" for f in GPU_TOTALS if f in fields}
    return [k for k in keys if k not in shadowed_totals]


def validate_rules(rules: list[AlertRule], *, existing: Collection[AlertRule] = ()) -> None:
    """Raise ValueError with a human-readable message for an invalid rule set."""
    saved = {r.id: r for r in existing if r.kind == "threshold"}
    seen: set[str] = set()
    for r in rules:
        if not r.id.strip():
            raise ValueError("Every rule needs an id")
        if r.id in seen:
            raise ValueError(f"Duplicate rule id {r.id!r}")
        seen.add(r.id)
        if not math.isfinite(r.for_s) or r.for_s < 0:
            raise ValueError(f"Rule {r.id!r}: for_s must be a finite number >= 0")
        if r.threshold is not None and not math.isfinite(r.threshold):
            raise ValueError(f"Rule {r.id!r}: threshold must be a finite number")
        if r.kind == "threshold" and (not r.metric or r.threshold is None):
            raise ValueError(f"Rule {r.id!r}: threshold rules need a metric and a threshold")
        # Keep custom fields from newer agents usable. Check the selectors offered in the editor.
        if (
            r.kind == "threshold"
            and r.metric
            and r.metric.startswith("llm.")
            and r.metric.endswith(_INFERENCE_FIELDS)
        ):
            # PUT replaces the entire list. A custom port glob or other value saved on 0.5
            # must not block edits elsewhere. Check every new field and any changed selector.
            old = saved.get(r.id)
            if old and old.metric != r.metric:
                old = None
            match = _LLM_KEY.fullmatch(r.metric)
            if not old and (not match or (match[1] != "*" and int(match[1]) > 65535)):
                raise ValueError(f"Rule {r.id!r}: use a model server port from 1 to 65535 or *")
            if r.threshold is not None and r.threshold < 0 and (not old or old.threshold != r.threshold):
                raise ValueError(f"Rule {r.id!r}: the model server threshold must be at least zero")
            if (
                r.nodes is not None
                and (not old or old.nodes != r.nodes)
                and (not r.nodes or any(not n.strip() for n in r.nodes))
            ):
                raise ValueError(f"Rule {r.id!r}: choose at least one node or use all nodes")
        if r.kind == "throttle" and (r.threshold is None or int(r.threshold) <= 0):
            raise ValueError(f"Rule {r.id!r}: throttle rules need a non-zero bitmask in threshold")


Unit = Literal[
    "celsius",
    "gib",
    "percent",
    "watts",
    "mhz",
    "mbit_s",
    "mbyte_s",
    "kwh",
    "ms",
    "requests",
    "failures_per_s",
    "plain",
]

UNIT_PATTERNS: tuple[tuple[str, Unit], ...] = (
    ("*temp_c", "celsius"),
    ("temp.*", "celsius"),
    ("cpu.temp", "celsius"),
    ("*.psi*", "percent"),
    ("*_pct", "percent"),
    ("*.util", "percent"),
    ("*_util", "percent"),
    ("mem.*", "gib"),
    ("*.vram_used", "gib"),
    ("*.shared_used", "gib"),
    ("*.mem_used", "gib"),
    ("fs.*.used", "gib"),
    ("fs.*.total", "gib"),
    ("fs.*.free", "gib"),
    ("llm.*.mem_bytes", "gib"),
    ("llm.*.ttft_p95_s", "ms"),
    ("llm.*.waiting", "requests"),
    ("llm.*.failures_per_s", "failures_per_s"),
    ("*power_w", "watts"),
    ("*_mhz", "mhz"),
    ("*.mhz", "mhz"),
    ("disk.*_bps", "mbyte_s"),
    ("*_bps", "mbit_s"),
    ("*energy_j", "kwh"),
)


def _bitrate(bytes_per_s: float) -> str:
    bits = bytes_per_s * 8
    for unit, scale in (("Gb/s", 1e9), ("Mb/s", 1e6), ("kb/s", 1e3)):
        if bits >= scale:
            return f"{bits / scale:.3g} {unit}"
    return f"{bits:.0f} b/s"


_FORMAT: dict[Unit, Callable[[float], str]] = {
    "celsius": lambda v: f"{v:.0f} °C",
    "gib": lambda v: f"{v / GIB:.1f} GiB",
    "percent": lambda v: f"{v:.1f} %",
    "watts": lambda v: f"{v:.1f} W",
    "mhz": lambda v: f"{v / 1000:.2f} GHz" if v >= 1000 else f"{v:.0f} MHz",
    "mbit_s": _bitrate,
    "mbyte_s": lambda v: f"{v / 1e6:.3g} MB/s",
    "kwh": lambda v: f"{v / 3.6e6:.3g} kWh",
    "ms": lambda v: f"{v * 1000:g} ms",
    "requests": lambda v: f"{v:g} request{'s' if v != 1 else ''}",
    "failures_per_s": lambda v: f"{v:g} failures/s",
    "plain": lambda v: f"{v:g}",
}


def unit_of(key: str) -> Unit:
    return next((u for pattern, u in UNIT_PATTERNS if fnmatch.fnmatchcase(key, pattern)), "plain")


def fmt_value(key: str, v: float) -> str:
    return _FORMAT[unit_of(key)](v)


def _sentence(titles: list[str]) -> str:
    """["Thermal limit", "Overheating"] -> "Thermal limit and overheating" (a phrase, not a list)."""
    words = [t if i == 0 else t[:1].lower() + t[1:] for i, t in enumerate(titles)]
    if len(words) <= 1:
        return "".join(words) or "Clock limit"
    return f"{', '.join(words[:-1])} and {words[-1]}"


def _dur(s: float) -> str:
    s = max(0.0, s)
    return f"{s:.0f} s" if s < 120 else f"{s / 60:.0f} min"


@dataclass(frozen=True)
class _Pending:
    """Condition has breached since ``start_ts`` (and ``start_mono`` when monotonic clock is supplied)."""

    start_ts: float
    start_mono: float | None = None


@dataclass(frozen=True)
class _Active:
    """Alert fired in this console run and still open."""

    event: Event


@dataclass(frozen=True)
class _Adopted:
    """An alert the previous run left open, until fresh data ends it or fires it again. It fires again
    rather than staying active, because the notice of the alert may have been dropped when the console
    stopped."""

    event: Event
    pending_start_ts: float | None = None
    pending_start_mono: float | None = None


# Idle is represented by absence from AlertEngine._st (so recovered/ephemeral keys are always pruned).
_AlertState = _Pending | _Active | _Adopted


@dataclass(frozen=True, slots=True)
class _WildcardPattern:
    metric: str
    rx: re.Pattern[str]
    shadow_candidates: tuple[tuple[str, str], ...]


@dataclass(frozen=True, slots=True)
class _CompiledThreshold:
    rule: AlertRule
    metric: str
    threshold: float
    clear_threshold: float
    is_gt: bool
    nodes: frozenset[str] | None
    llm_port: str | None = None


@dataclass(frozen=True, slots=True)
class _CompiledThrottle:
    rule: AlertRule
    metric: str
    mask: int
    nodes: frozenset[str] | None


@dataclass(frozen=True, slots=True)
class _NodePlan:
    literal_thresholds: dict[str, list[_CompiledThreshold]]
    wildcard_thresholds: list[tuple[_CompiledThreshold, _WildcardPattern]]
    literal_throttles: list[_CompiledThrottle]
    wildcard_throttles: list[tuple[_CompiledThrottle, _WildcardPattern]]
    link_down: list[AlertRule]
    offline: list[AlertRule]
    wildcard_patterns: tuple[_WildcardPattern, ...]


def _match_wildcard(pat: _WildcardPattern, flat: Mapping[str, float]) -> tuple[str, ...]:
    rx = pat.rx
    keys = [k for k in flat if rx.match(k)]
    if not keys or not pat.shadow_candidates:
        return tuple(keys)
    present_fields: set[str] | None = None
    shadowed: set[str] | None = None
    for total_key, field in pat.shadow_candidates:
        if total_key in flat:
            if present_fields is None:
                present_fields = {m[2] for k in keys if (m := _GPU_KEY.fullmatch(k))}
            if field in present_fields:
                if shadowed is None:
                    shadowed = set()
                shadowed.add(total_key)
    if not shadowed:
        return tuple(keys)
    return tuple(k for k in keys if k not in shadowed)


class AlertEngine:
    def __init__(
        self, rules: list[AlertRule], add: Callable[[Event], Event], resolve: Callable[[Event, float], None]
    ):
        """``add`` persists+broadcasts an event and returns it with an id; ``resolve`` marks one resolved."""
        self.rules = rules
        self._add = add
        self._resolve = resolve
        self._st: dict[tuple[str, str, str], _AlertState] = {}
        self._llm_by_node: dict[str, set[tuple[str, str, str]]] = {}
        self._llm_scrapes: dict[str, dict[str, float]] = {}  # node -> port -> last poll time
        self._link_seen: set[tuple[str, str]] = set()  # (node, iface) seen up+ACTIVE
        self._net_cache: dict[str, tuple[int, set[str], set[str]]] = {}  # node -> (id(info), inter, cabled)
        self._literal_thresholds: dict[str, list[_CompiledThreshold]] = {}
        self._wildcard_thresholds: list[tuple[_CompiledThreshold, _WildcardPattern]] = []
        self._literal_throttles: list[_CompiledThrottle] = []
        self._wildcard_throttles: list[tuple[_CompiledThrottle, _WildcardPattern]] = []
        self._link_down_rules: list[tuple[AlertRule, frozenset[str] | None]] = []
        self._offline_rules: list[tuple[AlertRule, frozenset[str] | None]] = []
        self._node_plans: dict[str, _NodePlan] = {}
        self._node_key_cache: dict[
            str, tuple[frozenset[str], dict[str, tuple[tuple[str, str | None], ...]]]
        ] = {}
        self._compile_rules()

    def _compile_rules(self) -> None:
        literal_thresholds: dict[str, list[_CompiledThreshold]] = {}
        wildcard_thresholds: list[tuple[_CompiledThreshold, _WildcardPattern]] = []
        literal_throttles: list[_CompiledThrottle] = []
        wildcard_throttles: list[tuple[_CompiledThrottle, _WildcardPattern]] = []
        link_down: list[tuple[AlertRule, frozenset[str] | None]] = []
        offline: list[tuple[AlertRule, frozenset[str] | None]] = []
        patterns: dict[str, _WildcardPattern] = {}

        def get_pattern(metric: str) -> _WildcardPattern:
            pat = patterns.get(metric)
            if pat is None:
                rx = _glob_regex(metric)
                shadows = tuple((f"gpu.{f}", f) for f in GPU_TOTALS if rx.match(f"gpu.{f}"))
                pat = _WildcardPattern(metric=metric, rx=rx, shadow_candidates=shadows)
                patterns[metric] = pat
            return pat

        for r in self.rules:
            if not r.enabled:
                continue
            nodes = frozenset(r.nodes) if r.nodes is not None else None
            if r.kind == "threshold" and r.metric and r.threshold is not None:
                margin = abs(r.threshold) * 0.02 or 1.0
                is_gt = r.op == ">"
                clear_threshold = r.threshold - margin if is_gt else r.threshold + margin
                if "*" not in r.metric:
                    llm_port = (
                        m[1]
                        if r.metric.endswith(_INFERENCE_FIELDS) and (m := _LLM_KEY.fullmatch(r.metric))
                        else None
                    )
                    ct = _CompiledThreshold(
                        rule=r,
                        metric=r.metric,
                        threshold=r.threshold,
                        clear_threshold=clear_threshold,
                        is_gt=is_gt,
                        nodes=nodes,
                        llm_port=llm_port,
                    )
                    literal_thresholds.setdefault(r.metric, []).append(ct)
                else:
                    ct = _CompiledThreshold(
                        rule=r,
                        metric=r.metric,
                        threshold=r.threshold,
                        clear_threshold=clear_threshold,
                        is_gt=is_gt,
                        nodes=nodes,
                    )
                    wildcard_thresholds.append((ct, get_pattern(r.metric)))
            elif r.kind == "throttle" and r.threshold:
                metric = r.metric or "gpu*.throttle_mask"
                cth = _CompiledThrottle(rule=r, metric=metric, mask=int(r.threshold), nodes=nodes)
                if "*" not in metric:
                    literal_throttles.append(cth)
                else:
                    wildcard_throttles.append((cth, get_pattern(metric)))
            elif r.kind == "link_down":
                link_down.append((r, nodes))
            elif r.kind == "node_offline":
                offline.append((r, nodes))

        self._literal_thresholds = literal_thresholds
        self._wildcard_thresholds = wildcard_thresholds
        self._literal_throttles = literal_throttles
        self._wildcard_throttles = wildcard_throttles
        self._link_down_rules = link_down
        self._offline_rules = offline
        self._node_plans = {}
        self._node_key_cache = {}

    def _plan_for(self, node: str) -> _NodePlan:
        plan = self._node_plans.get(node)
        if plan is not None:
            return plan
        lit_th: dict[str, list[_CompiledThreshold]] = {}
        for metric, rules in self._literal_thresholds.items():
            matched_rules = [ct for ct in rules if ct.nodes is None or node in ct.nodes]
            if matched_rules:
                lit_th[metric] = matched_rules
        wild_th = [(ct, pat) for ct, pat in self._wildcard_thresholds if ct.nodes is None or node in ct.nodes]
        lit_tr = [cth for cth in self._literal_throttles if cth.nodes is None or node in cth.nodes]
        wild_tr = [
            (cth, pat) for cth, pat in self._wildcard_throttles if cth.nodes is None or node in cth.nodes
        ]
        link_down = [r for r, nodes in self._link_down_rules if nodes is None or node in nodes]
        offline = [r for r, nodes in self._offline_rules if nodes is None or node in nodes]
        seen_pats: dict[str, _WildcardPattern] = {}
        for _, pat in wild_th:
            seen_pats[pat.metric] = pat
        for _, pat in wild_tr:
            seen_pats[pat.metric] = pat
        plan = _NodePlan(
            literal_thresholds=lit_th,
            wildcard_thresholds=wild_th,
            literal_throttles=lit_tr,
            wildcard_throttles=wild_tr,
            link_down=link_down,
            offline=offline,
            wildcard_patterns=tuple(seen_pats.values()),
        )
        self._node_plans[node] = plan
        return plan

    def _set_state(self, state_key: tuple[str, str, str], state: _AlertState) -> None:
        self._st[state_key] = state
        if state_key[2].startswith("llm."):
            node = state_key[1]
            bucket = self._llm_by_node.get(node)
            if bucket is None:
                self._llm_by_node[node] = {state_key}
            else:
                bucket.add(state_key)

    def _pop_state(self, state_key: tuple[str, str, str]) -> _AlertState | None:
        st = self._st.pop(state_key, None)
        if st is not None and state_key[2].startswith("llm."):
            node = state_key[1]
            bucket = self._llm_by_node.get(node)
            if bucket is not None:
                bucket.discard(state_key)
                if not bucket:
                    del self._llm_by_node[node]
        return st

    def has_offline_state(self, node: str) -> bool:
        """True when any node_offline rule currently holds pending, active, or adopted state for ``node``."""
        plan = self._plan_for(node)
        return any((r.id, node, "") in self._st for r in plan.offline)

    def set_rules(self, rules: list[AlertRule], now: float) -> None:
        new = {r.id: r for r in rules}
        old = {r.id: r for r in self.rules}
        for key in list(self._st):
            rid = key[0]
            if new.get(rid) != old.get(rid):
                st = self._pop_state(key)
                if isinstance(st, _Active | _Adopted):
                    self._close(st.event, now, f"its rule was {'changed' if rid in new else 'removed'}")
        self.rules = rules
        self._compile_rules()

    def adopt(self, left_open: list[Event], nodes: Collection[str], now: float) -> None:
        """Take over the alerts the previous run left open. One is ended here only when nothing will evaluate
        it again: its node is no longer monitored, or its rule is gone or no longer covers the node.
        Duplicate open rows for the same ``(rule_id, node, metric)`` resolve the older row instead of
        orphaning it in SQLite."""
        rules = {r.id: r for r in self.rules}
        for ev in left_open:
            node, r = ev.node_id or "", rules.get(ev.rule_id or "")
            if node not in nodes:
                self._close(ev, now, f"{node} is no longer monitored")
            elif r is None or not self._applies(r, node):
                self._close(ev, now, f"its rule was {'changed' if r else 'removed'}")
            else:
                state_key = (r.id, node, ev.metric or "")
                prev = self._st.get(state_key)
                if isinstance(prev, _Adopted):
                    self._resolve(prev.event, now)
                self._set_state(state_key, _Adopted(event=ev))

    def _close(self, ev: Event, now: float, why: str) -> None:
        self._resolve(ev, now)
        self._add(
            Event(
                id=0,
                ts=now,
                node_id=ev.node_id,
                severity="info",
                kind="recovered",
                rule_id=ev.rule_id,
                title=f"Resolved: {ev.title}",
                detail=f"Closed because {why} · was {ev.severity}",
                metric=ev.metric,
            )
        )

    def _applies(self, r: AlertRule, node: str) -> bool:
        return r.enabled and (r.nodes is None or node in r.nodes)

    def _interrupt_pending(self, state_key: tuple[str, str, str]) -> None:
        state = self._st.get(state_key)
        if isinstance(state, _Pending):
            self._pop_state(state_key)
        elif isinstance(state, _Adopted) and state.pending_start_ts is not None:
            self._st[state_key] = _Adopted(state.event)

    def _interrupt_missing_llm(self, node: str, flat: Mapping[str, float] | None = None) -> None:
        """No traffic, an absent server or a lost connection breaks a sustained breach. It is not a
        recovery. Leave fired alerts open until a real reading clears them, including after a restart."""
        keys = self._llm_by_node.get(node)
        if not keys:
            return
        for state_key in list(keys):
            if flat is not None and state_key[2] in flat:
                continue
            self._interrupt_pending(state_key)

    def _llm_poll_times(self, node: str, s: Sample) -> tuple[dict[str, float], dict[str, float]]:
        """Remember poll times even across a collector failure, so its cached result cannot
        restart a breach. A successful round replaces the map to forget disappeared ports."""
        previous = self._llm_scrapes.pop(node, {})
        current = previous.copy() if "llm" in s.errors else {}
        for server in s.llm or ():
            if server.scraped_ts is None:
                continue  # older agent
            port, stamp = str(server.port), server.scraped_ts
            last = previous.get(port)
            # Discard reordered snapshots. If the agent clock stepped so far back that the
            # previous timestamp is no longer plausible, accept a new sequence instead.
            if last is not None and stamp < last <= s.ts + LLM_MAX_AGE_S:
                stamp = last
            current[port] = stamp
        if current:
            self._llm_scrapes[node] = current
        return previous, current

    def _interconnect_sets(self, node: str, info: NodeInfo | None) -> tuple[set[str] | None, set[str]]:
        if info is None:
            return None, set()
        info_id = id(info)
        cached = self._net_cache.get(node)
        if cached is not None and cached[0] == info_id:
            return cached[1], cached[2]
        inter = {n.name for n in info.net if n.role == "interconnect"}
        # cabled (IP or peer configured) = expected up, even if it was already down when we started
        cabled = {n.name for n in info.net if n.role == "interconnect" and (n.ipv4 or n.peer)}
        self._net_cache[node] = (info_id, inter, cabled)
        return inter, cabled

    def _resolve_wildcards(
        self, node: str, plan: _NodePlan, flat_map: Mapping[str, float]
    ) -> dict[str, tuple[tuple[str, str | None], ...]]:
        cached = self._node_key_cache.get(node)
        if cached is not None and flat_map.keys() == cached[0]:
            return cached[1]
        matched: dict[str, tuple[tuple[str, str | None], ...]] = {}
        for pat in plan.wildcard_patterns:
            keys = _match_wildcard(pat, flat_map)
            matched[pat.metric] = tuple(
                (
                    k,
                    m[1] if k.endswith(_INFERENCE_FIELDS) and (m := _LLM_KEY.fullmatch(k)) else None,
                )
                for k in keys
            )
        self._node_key_cache[node] = (frozenset(flat_map.keys()), matched)
        return matched

    def _eval_threshold(
        self,
        ct: _CompiledThreshold,
        node: str,
        key: str,
        v: float,
        llm_port: str | None,
        s_ts: float,
        now_mono: float | None,
        gpus: int,
        previous: dict[str, float],
        scrapes: dict[str, float],
    ) -> None:
        ts, mono = s_ts, now_mono
        if llm_port is not None:
            stamp = scrapes.get(llm_port)
            if stamp is not None:
                last = previous.get(llm_port)
                if stamp == last:
                    return
                # The previous poll can expire between two perfectly healthy sample
                # ticks. The first new observation starts a new sustained interval.
                if last is not None and (stamp < last or stamp - last > LLM_MAX_AGE_S):
                    self._interrupt_pending((ct.rule.id, node, key))
                # The agent timestamps each poll and tick against the same clock. Subtract
                # the age from both clocks, allowing for a poll finishing during the tick.
                ts = min(s_ts, stamp)
                if now_mono is not None:
                    mono = now_mono - (s_ts - ts)
        if ct.is_gt:
            breach = v > ct.threshold
            # An alert on any failed or queued request must clear at zero.
            clear = v == 0 if ct.threshold == 0 and key.startswith("llm.") else v < ct.clear_threshold
        else:
            breach = v < ct.threshold
            clear = v > ct.clear_threshold
        self._step(ct.rule, node, key, v, breach, clear, ts, gpus=gpus, now_mono=mono)

    def evaluate_sample(
        self,
        node: str,
        s: Sample,
        info: NodeInfo | None = None,
        *,
        flat: Mapping[str, float] | None = None,
        now_mono: float | None = None,
    ) -> None:
        flat_map = flatten(s) if flat is None else flat
        if "llm" in s.errors:
            # The poller retains its last snapshot on a failed round.
            flat_map = {k: v for k, v in flat_map.items() if not k.startswith("llm.")}
        self._interrupt_missing_llm(node, flat_map)
        previous, scrapes = self._llm_poll_times(node, s)
        gpus = len(info.gpus) if info else len(s.gpu)
        plan = self._plan_for(node)

        for metric, rules in plan.literal_thresholds.items():
            v = flat_map.get(metric)
            if v is None:
                continue  # metric absent this tick (collector error): keep state
            for ct in rules:
                self._eval_threshold(
                    ct, node, metric, v, ct.llm_port, s.ts, now_mono, gpus, previous, scrapes
                )

        matched = self._resolve_wildcards(node, plan, flat_map) if plan.wildcard_patterns else None

        if matched is not None:
            for ct, pat in plan.wildcard_thresholds:
                for key, llm_port in matched[pat.metric]:
                    v = flat_map.get(key)
                    if v is None:
                        continue
                    self._eval_threshold(ct, node, key, v, llm_port, s.ts, now_mono, gpus, previous, scrapes)

        for cth in plan.literal_throttles:
            v = flat_map.get(cth.metric)
            if v is None:
                continue
            hit = int(v) & cth.mask
            self._step(cth.rule, node, cth.metric, v, bool(hit), not hit, s.ts, gpus=gpus, now_mono=now_mono)

        if matched is not None:
            for cth, pat in plan.wildcard_throttles:
                for key, _ in matched[pat.metric]:
                    v = flat_map.get(key)
                    if v is None:
                        continue
                    hit = int(v) & cth.mask
                    self._step(cth.rule, node, key, v, bool(hit), not hit, s.ts, gpus=gpus, now_mono=now_mono)

        if plan.link_down:
            inter, cabled = self._interconnect_sets(node, info)
            for r in plan.link_down:
                for n in s.net:
                    if inter is not None and n.name not in inter:
                        continue
                    if inter is None and n.rdma_state is None:
                        continue
                    good = n.up and n.rdma_state in (None, "ACTIVE")
                    if good:
                        self._link_seen.add((node, n.name))
                    was_up = n.name in cabled or (node, n.name) in self._link_seen
                    self._step(
                        r,
                        node,
                        n.name,
                        0.0 if not good else 1.0,
                        was_up and not good,
                        good,
                        s.ts,
                        detail=f"{n.name}: link {'up' if n.up else 'down'}, RDMA {n.rdma_state or '-'}",
                        now_mono=now_mono,
                    )

    def evaluate_status(
        self,
        node: str,
        status: NodeStatus,
        problem: Problem | None,
        now: float,
        *,
        now_mono: float | None = None,
    ) -> None:
        if status != "online":
            self._interrupt_missing_llm(node)
        plan = self._plan_for(node)
        if not plan.offline:
            return
        detail = f"{problem.message}. {problem.cause}" if problem else f"{node} is {status}"
        breach = status in ("offline", "error")
        clear = status == "online"
        for r in plan.offline:
            self._step(
                r,
                node,
                "",
                0.0,
                breach,
                clear,
                now,
                detail=detail,
                now_mono=now_mono,
            )

    def _fire(
        self,
        r: AlertRule,
        node: str,
        key: str,
        v: float,
        ts: float,
        detail: str | None,
        gpus: int,
    ) -> Event:
        gpu = _GPU_KEY.fullmatch(key)
        title = f"{r.name} on {node}" + (f" · GPU {gpu[1]}" if gpu and gpus > 1 else "")
        if llm := _LLM_KEY.fullmatch(key):
            title += f" · port {llm[1]}"
        return self._add(
            Event(
                id=0,
                ts=ts,
                node_id=node,
                severity=r.severity,
                kind="alert",
                rule_id=r.id,
                title=title,
                detail=detail or self._detail(r, key, v),
                metric=key or None,
                value=v if r.kind in ("threshold", "throttle") else None,
            )
        )

    def _recover(
        self, r: AlertRule, node: str, key: str, v: float, ts: float, ev: Event, detail: str | None
    ) -> None:
        # A corrected agent clock can predate the reading that opened the alert.
        ts = max(ev.ts, ts)
        self._resolve(ev, ts)
        if r.kind == "threshold":
            now_txt = f"Now {fmt_value(key, v)}"
        elif r.kind == "throttle":
            now_txt = "No longer throttling"
        else:
            now_txt = detail or "Back to normal"
        self._add(
            Event(
                id=0,
                ts=ts,
                node_id=node,
                severity="info",
                kind="recovered",
                rule_id=r.id,
                title=f"Resolved: {ev.title}",
                detail=f"{now_txt} · cleared after {_dur(ts - ev.ts)} · was {ev.severity}",
                metric=key or None,
                value=v if r.kind == "threshold" else None,
            )
        )

    @staticmethod
    def _elapsed(start_ts: float, start_mono: float | None, ts: float, now_mono: float | None) -> float:
        if now_mono is not None and start_mono is not None:
            return max(0.0, now_mono - start_mono)
        return ts - start_ts

    def _step(
        self,
        r: AlertRule,
        node: str,
        key: str,
        v: float,
        breach: bool,
        clear: bool,
        ts: float,
        detail: str | None = None,
        gpus: int = 1,
        now_mono: float | None = None,
    ) -> None:
        state_key = (r.id, node, key)
        st = self._st.get(state_key)

        if st is None:  # Idle
            if not breach:
                return
            if r.for_s <= 0:
                self._set_state(state_key, _Active(self._fire(r, node, key, v, ts, detail, gpus)))
            else:
                self._set_state(state_key, _Pending(start_ts=ts, start_mono=now_mono))
            return

        if isinstance(st, _Pending):
            if not breach:
                self._pop_state(state_key)  # prune back to Idle
                return
            start_ts = min(st.start_ts, ts) if now_mono is None else st.start_ts
            if self._elapsed(start_ts, st.start_mono, ts, now_mono) >= r.for_s:
                self._st[state_key] = _Active(self._fire(r, node, key, v, ts, detail, gpus))
            elif start_ts != st.start_ts:
                self._st[state_key] = _Pending(start_ts=start_ts, start_mono=st.start_mono)
            return

        if isinstance(st, _Active):
            if clear:
                self._pop_state(state_key)  # prune back to Idle
                self._recover(r, node, key, v, ts, st.event, detail)
            return

        # _Adopted
        if clear:
            self._pop_state(state_key)  # prune back to Idle
            self._recover(r, node, key, v, ts, st.event, detail)
            return
        if not breach:
            if st.pending_start_ts is not None:
                self._st[state_key] = _Adopted(event=st.event)
            return
        start_ts = (
            ts
            if st.pending_start_ts is None
            else (min(st.pending_start_ts, ts) if now_mono is None else st.pending_start_ts)
        )
        start_mono = now_mono if st.pending_start_mono is None else st.pending_start_mono
        if self._elapsed(start_ts, start_mono, ts, now_mono) >= r.for_s:
            self._resolve(st.event, max(st.event.ts, ts))
            self._st[state_key] = _Active(self._fire(r, node, key, v, ts, detail, gpus))
        else:
            self._st[state_key] = _Adopted(
                event=st.event, pending_start_ts=start_ts, pending_start_mono=start_mono
            )

    def _detail(self, r: AlertRule, key: str, v: float) -> str:
        if r.kind == "throttle":
            titles = [x["title"] for x in decode(int(v) & int(r.threshold or 0))]
            return f"{_sentence(titles)} for {_dur(r.for_s)}"
        assert r.threshold is not None
        duration = f" for {_dur(r.for_s)}" if r.for_s else ""
        return f"{fmt_value(key, v)}{duration} (threshold {fmt_value(key, r.threshold)})"
