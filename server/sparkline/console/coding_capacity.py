"""Before a load, allocate *whole* agent contexts to actual serving instances.

The unit of placement is a model copy (or a pair of ranks of that copy). Each has an independent
cache. Replicas never lend each other spare bytes. Rank memory is constrained by the smaller rank.
A serving profile can replace uniform-attention math for offloading or nonstandard cache layouts.
"""

from __future__ import annotations

import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..common.netutil import rails
from ..common.schema import MAX_SERVING_CONTEXT, ServingProfile
from .deepseek import LIMIT, PROFILES, DeepSeekLaunch, LaunchCost, LaunchEstimate, Mode
from .fit import (
    OVERHEAD_PCT,
    GpuBudget,
    ModelFacts,
    NodeBudget,
    UnifiedBudget,
    UnknownBudget,
    current_budget,
    estimate,
)
from .nodes import NodeSource

K = 1024
MAX_AGENTS = 8
MARGIN = 100 + max(OVERHEAD_PCT)
Placement = Literal["single", "replicas", "tp2"]


class CapacityRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    facts: ModelFacts | None = None
    kv_dtype: Literal["bf16", "fp16", "fp8"] = "bf16"
    profile: ServingProfile | None = None
    launch: DeepSeekLaunch | None = None
    max_agents: int = Field(default=MAX_AGENTS, ge=1, le=MAX_AGENTS)
    min_context: int = Field(default=128 * K, ge=K, le=MAX_SERVING_CONTEXT)
    goal_context: int = Field(default=256 * K, ge=K, le=MAX_SERVING_CONTEXT)
    reply_tokens: int = Field(default=8 * K, gt=0)
    placement: Literal["auto", "single", "replicas", "tp2"] = "auto"
    node_ids: list[str] | None = Field(default=None, min_length=1, max_length=256)
    # Optional *raw* free memory floor in a Spark launch manifest, before the OS allowance.
    recipe_min_bytes: int | None = Field(default=None, gt=0, le=2**53 - 1)

    @model_validator(mode="after")
    def check_inputs(self) -> Self:
        if sum(x is not None for x in (self.facts, self.profile, self.launch)) != 1:
            raise ValueError(
                "Supply either model facts or one measured serving profile or one reference launch"
            )
        if self.launch and self.placement not in ("auto", "tp2"):
            raise ValueError("The 1214 EXL3 reference launch requires a two-Spark split")
        if self.recipe_min_bytes and not self.profile:
            raise ValueError("Recipe limits require a serving profile")
        if not self.reply_tokens < self.min_context <= self.goal_context:
            raise ValueError("Reply room must fit inside the minimum, and the minimum inside the goal")
        if self.facts and (
            self.facts.weights_bytes >= 2**53
            or max(self.facts.num_layers, self.facts.head_dim, self.facts.num_kv_heads) > 65536
            or (self.facts.max_context or 0) >= 2**53
        ):
            raise ValueError("Model dimensions are out of range")
        return self


class Device(BaseModel):
    node_id: str
    budget: NodeBudget
    excluded: str | None = None


class Allocation(BaseModel):
    node_id: str
    agents: int
    required_bytes: int
    spare_bytes: int


class Option(BaseModel):
    placement: Placement
    agents: int
    context_tokens: int
    input_tokens: int
    allocations: list[Allocation]


class CapacityPlan(BaseModel):
    devices: list[Device]
    context_limit: int | None
    kv_bytes_per_token: int | None
    single_min_bytes: int | None
    tp2_min_bytes: int | None
    tp2_issue: str | None
    options: list[Option]
    recommended: Option | None
    issue: str | None
    launch_options: list[LaunchEstimate] | None = None
    selected_configuration: Mode | None = None


def _device(src: NodeSource, now: float, stale_after_s: float) -> Device:
    budget = current_budget(src, now, stale_after_s)
    if not isinstance(budget, UnknownBudget) and src.state.info and not src.state.info.gpus:
        budget = UnknownBudget(reason="No GPU reported")
    return Device(node_id=src.node_id, budget=budget)


def _gpu_ids(src: NodeSource, budget: NodeBudget | None = None) -> set[str]:
    """Use only explicit physical identities. A missing UUID cannot establish an alias."""
    info = src.state.info
    if not info:
        return set()
    return {
        g.uuid.strip().casefold()
        for g in info.gpus
        if g.uuid and g.uuid.strip() and (not isinstance(budget, GpuBudget) or g.index == budget.gpu_index)
    }


def _is_spark(src: NodeSource) -> bool:
    info = src.state.info
    if not info or len(info.gpus) != 1:
        return False
    gpu = info.gpus[0]
    return gpu.vendor == "nvidia" and "GB10" in gpu.name.upper() and gpu.memory == "unified"


def _links(src: NodeSource) -> set[tuple[str, str]]:
    """A candidate for a two-Spark estimate needs live, matching RDMA rails in both directions."""
    info, sample = src.state.info, src.latest_sample()
    if not info or not sample or not _is_spark(src) or "net" in sample.errors:
        return set()
    up = {n.name for n in sample.net if n.up and n.rdma_state == "ACTIVE"}
    return {
        (rail, port.peer)
        for rail, port in rails(info).items()
        if port.name in up and port.peer and port.ipv4 and port.rdma_device
    }


def _ceil(n: int, divisor: int) -> int:
    return (n + divisor - 1) // divisor


@dataclass(frozen=True)
class Cost:
    """Memory per rank. A fixed reservation already covers every cache block and runtime overhead."""

    weights: int
    per_token: int
    fixed: ServingProfile | None
    state_per_agent: int = 0

    def required(self, agents: int, context: int) -> int:
        if self.fixed:
            return self.fixed.bytes_per_rank
        return _ceil(
            (self.weights + agents * (context * self.per_token + self.state_per_agent)) * MARGIN, 100
        )

    def window(self, budget: int, agents: int) -> int:
        if self.fixed:
            return self.fixed.window(agents) if budget >= self.fixed.bytes_per_rank else 0
        spendable = budget * 100 // MARGIN - self.weights - agents * self.state_per_agent
        return max(0, spendable) // self.per_token // agents


def _costs(body: CapacityRequest) -> tuple[Cost | None, Cost | None, int | None]:
    if p := body.profile:
        fixed = Cost(0, 0, p)
        return (fixed, None, p.context_tokens) if p.ranks == 1 else (None, fixed, p.context_tokens)
    facts = body.facts
    assert facts is not None
    kv = estimate(facts, 1, body.kv_dtype).kv_bytes_per_token
    state = facts.hybrid.state_bytes_per_stream if facts.hybrid else 0
    single = Cost(facts.weights_bytes, kv, None, state)
    # A single KV head must be replicated on both ranks. Other odd counts cannot split evenly.
    pair = None
    if facts.num_kv_heads == 1 or facts.num_kv_heads % 2 == 0:
        pair = Cost(_ceil(facts.weights_bytes, 2), kv if facts.num_kv_heads == 1 else kv // 2, None, state)
    return single, pair, facts.max_context


def _allocation(node: str, available: int, cost: Cost | LaunchCost, agents: int, context: int) -> Allocation:
    required = cost.required(agents, context)
    return Allocation(node_id=node, agents=agents, required_bytes=required, spare_bytes=available - required)


def _window(body: CapacityRequest, limit: int, available: int) -> int:
    # Avoid sizing general-purpose caches to the last byte of a fluctuating reading. Keep explicit
    # boundaries when affordable. A fixed pool already has an exact block size and memory cost.
    if body.profile or available >= limit or available < body.min_context:
        return min(limit, available)
    step = K if body.launch else 8 * K
    return max(body.min_context, available // step * step)


def _replicas(body: CapacityRequest, devices: dict[str, int], cost: Cost, limit: int) -> Iterable[Option]:
    # The kth slot on one device has the window it could give *all k* requests. Sorting these
    # nonincreasing sequences gives the largest common window for each cluster-wide stream count.
    slots = {node: [cost.window(b, k) for k in range(1, body.max_agents + 1)] for node, b in devices.items()}
    best = sorted((w for ws in slots.values() for w in ws), reverse=True)
    for agents, window in enumerate(best[: body.max_agents], 1):
        context = _window(body, limit, window)
        if context < body.min_context:
            break
        # At this window choose the fewest copies, then spread streams to protect the least free rank.
        capacity = {node: sum(w >= context for w in ws) for node, ws in slots.items()}
        order = sorted(devices, key=lambda n: (-capacity[n], -devices[n], n))
        selected: dict[str, int] = {}
        remaining = agents
        for node in order:
            selected[node] = 0
            remaining -= capacity[node]
            if remaining <= 0:
                break
        if len(selected) == 1:
            continue
        for _ in range(agents):
            candidates = (n for n in selected if selected[n] < capacity[n])
            node = max(candidates, key=lambda n: devices[n] - cost.required(selected[n] + 1, context))
            selected[node] += 1
        yield Option(
            placement="replicas",
            agents=agents,
            context_tokens=context,
            input_tokens=context - body.reply_tokens,
            allocations=[_allocation(n, devices[n], cost, a, context) for n, a in selected.items()],
        )


def _instance(
    body: CapacityRequest, devices: dict[str, int], cost: Cost | LaunchCost, limit: int
) -> Iterable[Option]:
    for agents in range(1, body.max_agents + 1):
        context = _window(body, limit, cost.window(min(devices.values()), agents))
        if context < body.min_context:
            break
        yield Option(
            placement="single" if len(devices) == 1 else "tp2",
            agents=agents,
            context_tokens=context,
            input_tokens=context - body.reply_tokens,
            allocations=[_allocation(n, b, cost, agents, context) for n, b in devices.items()],
        )


def _balance(agents: int, context: int, body: CapacityRequest) -> tuple[int, ...]:
    # Minimise the sum of squared fractional shortfalls. Multiply through for exact ties.
    return (
        -(
            ((body.max_agents - agents) * body.goal_context) ** 2
            + ((body.goal_context - context) * body.max_agents) ** 2
        ),
        context,
        agents,
    )


def _rank(opt: Option, body: CapacityRequest) -> tuple[int, ...]:
    # Prefer more context, then more agents, then simpler deployments and more safety margin.
    return (
        *_balance(opt.agents, opt.context_tokens, body),
        -len(opt.allocations),
        int(opt.placement != "tp2"),
        min(a.spare_bytes for a in opt.allocations),
    )


_NO_PAIR = "No pair of online GB10s reports a matching active RDMA rail and reciprocal peer IDs"


def _plan_launch(body: CapacityRequest, devices: list[Device], pair: dict[str, int]) -> CapacityPlan:
    """Compare known cache configurations, keeping the hypothetical windows separate from live fit."""
    assert body.launch
    limit = min(body.goal_context, LIMIT)
    mode = body.launch.configuration
    budget = min(pair.values(), default=None)
    projections = []
    candidates: list[tuple[LaunchCost, Option]] = []
    for reference in PROFILES:
        # Keep the larger memory allowance when using fewer slots. The scheduler can
        # impose a smaller ceiling than the packed cache does.
        cost = reference.model_copy(update={"scheduler_slots": body.launch.scheduler_slots})
        windows = [cost.window(cost.rank_bytes, i) for i in range(1, MAX_AGENTS + 1)]
        points = [
            (count, _window(body, limit, w))
            for count, w in enumerate(windows[: body.max_agents], 1)
            if min(limit, w) >= body.min_context
        ]
        best = max(points, key=lambda pt: _balance(pt[0], pt[1], body), default=None)
        fits = budget is not None and budget >= cost.rank_bytes
        projections.append(
            LaunchEstimate(
                **cost.model_dump(),
                equivalent_at_limit=cost.equivalent_tokens,
                windows=windows,
                agents=best[0] if best else None,
                context_tokens=best[1] if best else None,
                fits_memory=fits,
                short_bytes=max(0, cost.rank_bytes - budget) if budget is not None else None,
            )
        )
        if fits and mode in ("auto", cost.configuration):
            candidates.extend((cost, opt) for opt in _instance(body, pair, cost, limit))
    candidates.sort(key=lambda entry: _rank(entry[1], body), reverse=True)
    # With no live match quote the shortfall for the pinned profile or least demanding launch.
    selected = (
        candidates[0][0]
        if candidates
        else min((p for p in PROFILES if mode in ("auto", p.configuration)), key=lambda p: p.rank_bytes)
    )
    options = [opt for p, opt in candidates if p == selected]
    issue = None
    if body.min_context > LIMIT:
        issue = "The 500,000-token launch limit falls below your minimum per agent."
    elif not pair:
        issue = _NO_PAIR
    elif not options:
        issue = "The selected launch needs more available memory on at least one Spark."
    return CapacityPlan(
        devices=devices,
        context_limit=LIMIT,
        kv_bytes_per_token=None,
        single_min_bytes=None,
        tp2_min_bytes=selected.rank_bytes,
        tp2_issue=None if pair else _NO_PAIR,
        options=options,
        recommended=options[0] if options else None,
        issue=issue,
        launch_options=projections,
        selected_configuration=selected.configuration,
    )


def plan_capacity(
    body: CapacityRequest,
    sources: Iterable[NodeSource],
    stale_after_s: float,
    *,
    occupied: Mapping[str, str] | None = None,
) -> CapacityPlan:
    now = time.monotonic()
    cluster = {src.node_id: src for src in sources}
    devices = [_device(src, now, stale_after_s) for src in cluster.values()]
    budgets: dict[str, int] = {}
    # A console may reach the same GPU under multiple node names. A reservation
    # under any name covers the entire node, even outside the selected subset.
    ids = {d.node_id: _gpu_ids(cluster[d.node_id], d.budget) for d in devices}
    reserved = {
        uid: reason
        for node, reason in (occupied or {}).items()
        if node in cluster
        for uid in _gpu_ids(cluster[node])
    }
    spark_only = bool(body.recipe_min_bytes or body.launch)
    for d in devices:
        if isinstance(d.budget, UnknownBudget):
            continue
        if body.node_ids and d.node_id not in body.node_ids:
            d.excluded = "Outside selected nodes"
        elif occupied and d.node_id in occupied:
            d.excluded = occupied[d.node_id]
        elif aliases := ids[d.node_id].intersection(reserved):
            d.excluded = reserved[min(aliases)]
        elif spark_only and not _is_spark(cluster[d.node_id]):
            d.excluded = "Recipe needs an NVIDIA GB10"
        elif (
            body.recipe_min_bytes
            and isinstance(d.budget, UnifiedBudget)
            and d.budget.available < body.recipe_min_bytes
        ):
            d.excluded = "Below recipe's free memory requirement"
        else:
            budgets[d.node_id] = d.budget.bytes
    links = {n: _links(cluster[n]) for n in budgets}
    pairs = sorted(
        {
            (a, b)
            for a, ports in links.items()
            for rail, b in ports
            if a < b and b in links and (rail, a) in links[b] and ids[a].isdisjoint(ids[b])
        }
    )
    strongest = max(pairs, key=lambda p: min(budgets[n] for n in p), default=())
    # Keep the name with a working reciprocal link when there is a choice.
    counted: dict[str, str] = {}
    for d in sorted(devices, key=lambda d: d.node_id not in strongest):
        if d.node_id not in budgets:
            continue
        if duplicates := ids[d.node_id].intersection(counted):
            d.excluded = f"GPU already counted on {counted[min(duplicates)]}"
            del budgets[d.node_id]
        else:
            counted.update(dict.fromkeys(ids[d.node_id], d.node_id))
    split = {n: budgets[n] for n in strongest}
    if body.launch:
        return _plan_launch(body, devices, split)
    single, pair, cap = _costs(body)
    limit = min(body.goal_context, cap or body.goal_context)
    options: list[Option] = []
    tp2_issue = None
    if not pair:
        tp2_issue = "Profile requires one rank" if body.profile else "KV head count cannot split evenly"
    elif not pairs:
        tp2_issue = _NO_PAIR
    elif body.placement in ("auto", "tp2"):
        options.extend(_instance(body, split, pair, limit))
    if single and budgets and body.placement != "tp2":
        node = max(sorted(budgets), key=budgets.__getitem__)
        options.extend(_instance(body, {node: budgets[node]}, single, limit))
        if body.placement != "single" and len(budgets) > 1:
            options.extend(_replicas(body, budgets, single, limit))
    options.sort(key=lambda opt: _rank(opt, body), reverse=True)
    issue = None
    if cap is None:
        issue = "Confirm the model's context limit to turn memory estimates into a recommendation."
    elif cap < body.min_context:
        issue = "This model's context limit falls below the minimum per agent."
    elif not budgets:
        issue = "No eligible GPU is available. Check the memory readings and node status below."
    elif not single and body.placement in ("single", "replicas"):
        issue = "This serving profile needs a two-node split."
    elif (not single or body.placement == "tp2") and tp2_issue:
        issue = tp2_issue
    elif body.profile and body.profile.window(1) < body.min_context:
        issue = (
            "The engine's equivalent token count does not cover one full configured window."
            if body.profile.whole_windows
            else "Even one agent at the minimum would exceed the usable cache in one partition."
        )
    elif not options:
        issue = "No eligible placement can hold even one full agent at the minimum context."
    return CapacityPlan(
        devices=devices,
        context_limit=cap,
        kv_bytes_per_token=single.per_token if single and not body.profile else None,
        single_min_bytes=single.required(1, body.min_context) if single else None,
        tp2_min_bytes=pair.required(1, body.min_context) if pair else None,
        tp2_issue=tp2_issue,
        options=options,
        recommended=options[0] if not issue else None,
        issue=issue,
    )
