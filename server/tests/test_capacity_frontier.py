"""Cross-check the coding planner with exhaustive allocations on three simulated Sparks."""

from fractions import Fraction
from itertools import product
from math import ceil
from time import time
from unittest.mock import Mock

import pytest

from sparkline.common.schema import ServingProfile
from sparkline.console.coding_capacity import CapacityRequest, plan_capacity
from sparkline.console.demo import DemoModel
from sparkline.console.fit import ModelFacts
from sparkline.console.nodes import NodeSource

K = 1024
GIB = 2**30
NODES = ("spark1", "spark2", "spark3")  # only the first two are linked
FLOOR = 128 * K
Score = tuple[Fraction, int, int, int, bool, int]


@pytest.fixture(scope="module")
def topology():
    now = time()
    models = [DemoModel(n, now) for n in NODES]
    return [(m.info, m.sample_at(now)) for m in models]


def _cluster(topology, budgets):
    for (info, sample), budget in zip(topology, budgets, strict=True):
        src = NodeSource(info.node_id, "http://127.0.0.1:1", Mock())
        src.got_hello(info)
        mem = sample.mem.model_copy(update={"available": budget + 4 * GIB})
        src.got_sample(sample.model_copy(update={"ts": time(), "mem": mem}))
        yield src


def _charge(request, ranks, agents, context):
    """Allocate the specified window, without asking how large a window a device could support."""
    if p := request.profile:
        if ranks != p.ranks or agents > p.max_sequences or context > p.context_tokens:
            return None
        # Pack one request at a time. Neither a partial block nor fragments of separate pools count.
        free = [p.pool_tokens // p.partitions] * p.partitions
        size = ceil(context / p.block_tokens) * p.block_tokens
        for _ in range(agents):
            if max(free) < size:
                return None
            free[free.index(max(free))] -= size
        return p.bytes_per_rank
    f = request.facts
    if context > f.max_context or (ranks == 2 and f.num_kv_heads > 1 and f.num_kv_heads % 2):
        return None
    scalar = 1 if request.kv_dtype == "fp8" else 2
    kv = 2 * scalar * f.num_layers * ceil(f.num_kv_heads / ranks) * f.head_dim
    return ceil(Fraction(6, 5) * (ceil(f.weights_bytes / ranks) + agents * context * kv))


def _score(request, agents, context, placement, spare) -> Score:
    missing_agents = 1 - Fraction(agents, request.max_agents)
    missing_context = 1 - Fraction(context, request.goal_context)
    return (
        -(missing_agents**2 + missing_context**2),
        context,
        agents,
        -len(spare),
        placement != "tp2",
        min(spare),
    )


def _check_frontier(topology, budgets, request):
    plan = plan_capacity(request, _cluster(topology, budgets), stale_after_s=5)
    # Enumerate all assignments of whole agents, including configurations the planner discards.
    expected: dict[int, Score] = {}
    independent = [
        a for a in product(range(request.max_agents + 1), repeat=3) if 0 < sum(a) <= request.max_agents
    ]
    assignments = [("single" if a.count(0) == 2 else "replicas", sum(a), a) for a in independent]
    assignments.extend(("tp2", n, (n, n, 0)) for n in range(1, request.max_agents + 1))
    # Compare every 8K setting, or every real cache block in a fixed profile, plus explicit boundaries.
    step = request.profile.block_tokens if request.profile else 8 * K
    contexts = set(range(ceil(request.min_context / step) * step, request.goal_context + 1, step))
    cap = request.profile.context_tokens if request.profile else request.facts.max_context
    contexts.add(request.min_context)
    contexts.add(min(request.goal_context, cap))
    for placement, n, assignment in assignments:
        ranks = 2 if placement == "tp2" else 1
        for context in sorted(contexts, reverse=True):
            if context < request.min_context:
                break
            spare = []
            for count, budget in zip(assignment, budgets, strict=True):
                if not count:
                    continue
                cost = _charge(request, ranks, count, context)
                if cost is None or cost > budget:
                    break
                spare.append(budget - cost)
            else:
                score = _score(request, n, context, placement, spare)
                expected[n] = max(expected.get(n, score), score)
                break

    actual: dict[int, Score] = {}
    scores = []
    for option in plan.options:
        counts = {a.node_id: a.agents for a in option.allocations}
        assert len(counts) == len(option.allocations) and min(counts.values()) > 0
        ranks = 2 if option.placement == "tp2" else 1
        if ranks == 2:
            assert counts == {"spark1": option.agents, "spark2": option.agents}
        else:
            assert option.agents == sum(counts.values())
            assert (option.placement == "single") == (len(counts) == 1)
        assert request.min_context <= option.context_tokens <= request.goal_context
        assert option.input_tokens + request.reply_tokens == option.context_tokens
        for a in option.allocations:
            assert a.required_bytes == _charge(request, ranks, a.agents, option.context_tokens)
            assert a.spare_bytes == budgets[NODES.index(a.node_id)] - a.required_bytes >= 0
        spare = [a.spare_bytes for a in option.allocations]
        score = _score(request, option.agents, option.context_tokens, option.placement, spare)
        scores.append(score)
        actual[option.agents] = max(actual.get(option.agents, score), score)
    assert actual == expected
    assert scores == sorted(scores, reverse=True)
    assert plan.recommended == (plan.options[0] if expected else None)


@pytest.mark.parametrize("heads", [1, 2, 3, 4])
@pytest.mark.parametrize("dtype", ["fp8", "bf16"])
def test_all_placements_around_exact_memory_boundaries(topology, heads, dtype):
    facts = ModelFacts(
        weights_bytes=3 * GIB + 1,
        num_layers=24,
        num_kv_heads=heads,
        head_dim=128,
        max_context=235 * K + 11,
    )
    request = CapacityRequest(facts=facts, kv_dtype=dtype)
    one = _charge(request, 1, 1, FLOOR)
    two = _charge(request, 1, 2, 184 * K)
    three = _charge(request, 1, 3, 211 * K + 7)
    split = _charge(request, 2, 1, FLOOR) or one // 2
    for budgets in (
        (split - 1, split + 1, one - 1),
        (split, two, one),
        (one, two - 1, three + 1),
        (two, three, three),
    ):
        _check_frontier(topology, budgets, request)


@pytest.mark.parametrize("agents", range(1, 9))
def test_arbitrary_targets_need_not_be_multiples_of_a_step(topology, agents):
    facts = ModelFacts(
        weights_bytes=7 * GIB, num_layers=24, num_kv_heads=4, head_dim=128, max_context=256 * K
    )
    request = CapacityRequest(facts=facts, max_agents=agents, min_context=FLOOR + 1, goal_context=229 * K + 3)
    budgets = (
        _charge(request, 1, 1, request.min_context),
        _charge(request, 1, 2, request.goal_context),
        _charge(request, 1, 2, request.goal_context) - 1,
    )
    _check_frontier(topology, budgets, request)


@pytest.mark.parametrize("ranks", [1, 2])
@pytest.mark.parametrize(
    ("pool", "partitions", "sequences", "cap"),
    [
        (FLOOR - 1, 1, 8, 256 * K),
        (2 * FLOOR + 53, 2, 4, FLOOR - 1),
        (4 * FLOOR - 1, 3, 8, 256 * K),
        (6 * FLOOR + 100, 2, 3, 191 * K + 17),
        (8 * FLOOR, 1, 8, 256 * K),
    ],
)
def test_all_placements_with_fixed_pools_and_fragmentation(topology, ranks, pool, partitions, sequences, cap):
    profile = ServingProfile(
        ranks=ranks,
        bytes_per_rank=80 * GIB,
        context_tokens=cap,
        max_sequences=sequences,
        pool_tokens=pool,
        partitions=partitions,
        block_tokens=3 * K,
    )
    request = CapacityRequest(profile=profile)
    for budgets in ((80 * GIB, 80 * GIB - 1, 0), (80 * GIB, 100 * GIB, 90 * GIB)):
        _check_frontier(topology, budgets, request)
