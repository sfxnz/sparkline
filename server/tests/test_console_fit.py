from __future__ import annotations

import json
import re
import time
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from sparkline.common.schema import NodeInfo, Sample
from sparkline.console import fit
from sparkline.console.app import create_app
from sparkline.console.config import ConsoleConfig
from sparkline.console.demo import DemoModel
from sparkline.console.demo_workstation import WorkstationModel
from sparkline.console.fit import (
    Estimate,
    LookupFailure,
    ModelFacts,
    estimate,
    fetch_facts,
    node_budget,
    parse_repo_id,
)
from sparkline.console.nodes import NodeSource

GIB = 2**30
T0 = 1_791_000_000.0
TOKEN = "s3cret-browser-token"
BEARER = {"Authorization": f"Bearer {TOKEN}"}
QWEN = ModelFacts(weights_bytes=16_381_470_720, num_layers=36, num_kv_heads=8, head_dim=128)


def repo_files(sizes: dict[str, int]) -> dict[str, object]:
    return {"siblings": [{"rfilename": name, "size": size} for name, size in sizes.items()]}


# A model the lookup knows: vLLM has a model file for it, and that file works a missing head size out.
KNOWN = {"model_type": "mistral", "architectures": ["MistralForCausalLM"]}

QWEN_INFO = repo_files({"config.json": 726, "model.safetensors": 16_381_470_720})
QWEN_CONFIG = {
    **KNOWN,
    "hidden_size": 4096,
    "max_position_embeddings": 40960,
    "num_attention_heads": 32,
    "num_hidden_layers": 36,
    "num_key_value_heads": 8,
}
# What a lookup of that config adds to the shape: QWEN_CONFIG holds no head_dim.
QWEN_LOOKED_UP = {"max_context": 40960, "head_dim_worked_out": True}


def test_the_worked_example_qwen3_8b_at_32k_context():
    est = estimate(QWEN, 32768, "bf16")
    assert est.kv_bytes_per_token == 144 * 1024
    assert est.kv_bytes == 4.5 * GIB
    assert round(est.weights_bytes / GIB, 1) == 15.3
    assert (est.total_low, est.total_high) == (23_334_639_820, 25_455_970_713)


def test_fp8_halves_the_kv_cache():
    assert estimate(QWEN, 1000, "fp8").kv_bytes * 2 == estimate(QWEN, 1000, "fp16").kv_bytes


@pytest.mark.parametrize("context", [131072, 262144])
def test_concurrent_contexts_share_weights_and_reserve_independent_kv_caches(context):
    single = estimate(QWEN, context, "bf16")
    eight = estimate(QWEN, context, "bf16", streams=8)
    assert eight.weights_bytes == single.weights_bytes == QWEN.weights_bytes
    assert eight.kv_bytes_per_token == single.kv_bytes_per_token
    assert eight.kv_bytes == single.kv_bytes * 8 == context * 8 * 144 * 1024
    assert eight == estimate(QWEN, context * 8, "bf16")
    assert eight.total_high == (QWEN.weights_bytes + eight.kv_bytes) * 120 // 100


def test_an_unknown_kv_cache_dtype_is_refused_not_guessed():
    with pytest.raises(ValidationError, match="unknown KV cache dtype"):
        fit.FitRequest(facts=QWEN, context_tokens=1, kv_dtype="q8_0")


def test_the_web_form_offers_exactly_the_kv_cache_dtypes_the_console_sizes():
    web = (Path(__file__).parents[2] / "web/src/views/fit/model.ts").read_text()
    assert set(re.findall(r"value: '([^']+)'", web)) == set(fit.KV_DTYPE_BYTES)


def gb10(available: int) -> tuple[NodeInfo, Sample]:
    m = DemoModel("spark1", T0)
    s = m.sample_at(T0, 1)
    return m.info, s.model_copy(update={"mem": s.mem.model_copy(update={"available": available})})


def workstation(used: list[int | None]) -> tuple[NodeInfo, Sample]:
    m = WorkstationModel("ws1", T0)
    s = m.sample_at(T0, 1)
    gpus = [g.model_copy(update={"vram_used": u}) for g, u in zip(s.gpu, used, strict=True)]
    return m.info, s.model_copy(update={"gpu": gpus})


def test_a_unified_memory_node_budgets_available_memory_minus_headroom():
    b = node_budget(*gb10(20 * GIB))
    assert b.kind == "unified"
    assert (b.bytes, b.available, b.gpu_vendor) == (16 * GIB, 20 * GIB, "nvidia")
    below_headroom = node_budget(*gb10(1 * GIB))
    assert below_headroom.kind == "unified" and below_headroom.bytes == 0


def test_a_dedicated_gpu_node_budgets_the_one_gpu_with_the_most_free_memory():
    info, sample = workstation([40 * GIB, 10 * GIB, 30 * GIB, None])
    total = info.gpus[1].vram_total
    assert total is not None
    b = node_budget(info, sample)
    assert b.kind == "gpu"
    assert (b.gpu_index, b.bytes) == (1, total - 10 * GIB)


def test_no_budget_without_a_sample_or_without_reported_gpu_memory():
    info, sample = workstation([None] * 4)
    assert node_budget(info, None).kind == "unknown"
    assert node_budget(None, sample).kind == "unknown"
    b = node_budget(info, sample)
    assert b.kind == "unknown" and "dedicated memory" in b.reason


def test_no_budget_when_the_memory_collector_has_no_reading():
    info, sample = gb10(0)
    empty = sample.model_copy(update={"mem": sample.mem.model_copy(update={"total": 0})})
    b = node_budget(info, empty)
    assert b.kind == "unknown" and "memory" in b.reason


@pytest.mark.parametrize(
    ("available_gib", "want"),
    [(34, "fits"), (30, "tight"), (26, "tight"), (25, "no")],
)
def test_verdict_compares_the_range_with_the_budget(available_gib, want):
    est = Estimate(weights_bytes=0, kv_bytes_per_token=0, kv_bytes=0, total_low=22 * GIB, total_high=30 * GIB)
    assert fit.verdict(est, node_budget(*gb10(available_gib * GIB))) == want


def test_verdict_is_unknown_without_a_budget():
    assert fit.verdict(estimate(QWEN, 1, "bf16"), node_budget(None, None)) == "unknown"


# -- Hugging Face lookup ------------------------------------------------------------------------------


class FakeHuggingFace:
    def __init__(self, routes: dict[str, httpx.Response | Exception]):
        self.routes = routes
        self.hosts: list[str] = []
        self.paths: list[str] = []
        self.credentials: set[str] = set()

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.hosts.append(f"{request.url.scheme}://{request.url.host}")
        self.paths.append(request.url.path)
        self.credentials |= {"authorization", "cookie"} & set(request.headers)
        answer = self.routes[request.url.path]
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def lookup(self, repo: str = "Qwen/Qwen3-8B"):
        repo_id = parse_repo_id(repo)
        assert repo_id is not None
        async with httpx.AsyncClient(transport=httpx.MockTransport(self.handle)) as client:
            return await fetch_facts(client, repo_id)


INFO_PATH = "/api/models/Qwen/Qwen3-8B"
CONFIG_PATH = "/Qwen/Qwen3-8B/resolve/main/config.json"
CACHED_PATH = "/api/resolve-cache/models/Qwen/Qwen3-8B/abc/config.json"
INDEX = "model.safetensors.index.json"
INDEX_PATH = f"/Qwen/Qwen3-8B/resolve/main/{INDEX}"
CACHED_INDEX_PATH = f"/api/resolve-cache/models/Qwen/Qwen3-8B/abc/{INDEX}"

# The two instructions a refusal can end with, as a user reads them.
SIZE_ASKED = (
    "the total of every weight file the server loads, in every folder of this repo and in any other repo. "
    "Where a repo holds the same weights more than once, count them once"
)
ASK_SIZE = f"Enter the size by hand: {SIZE_ASKED}"
ASK_BOTH = (
    f"Enter the size and the shape by hand. The size is {SIZE_ASKED}. The shape is that of the language "
    "model that answers, not of a vision, audio or other part"
)


def weight_index(*files: str) -> dict[str, object]:
    return {
        "metadata": {"total_size": 1},
        "weight_map": {f"layers.{i}.weight": f for i, f in enumerate(files)},
    }


def public_repo(info=QWEN_INFO, config=QWEN_CONFIG, index=None) -> dict[str, httpx.Response | Exception]:
    routes: dict[str, httpx.Response | Exception] = {
        INFO_PATH: httpx.Response(200, json=info),
        # Hugging Face answers /resolve/ with a relative redirect to its own cache path.
        CONFIG_PATH: httpx.Response(307, headers={"location": f"{CACHED_PATH}?etag=x"}),
        CACHED_PATH: httpx.Response(200, json=config),
    }
    if index is not None:
        routes[INDEX_PATH] = httpx.Response(307, headers={"location": f"{CACHED_INDEX_PATH}?etag=x"})
        routes[CACHED_INDEX_PATH] = httpx.Response(200, json=index)
    return routes


def indexed_repo(
    sizes: dict[str, int], *named: str, config=QWEN_CONFIG
) -> dict[str, httpx.Response | Exception]:
    """A repo whose index names ``named``, or every file in ``sizes`` when none is given."""
    return public_repo(repo_files({INDEX: 400, **sizes}), config, weight_index(*(named or sizes)))


async def test_lookup_reads_the_size_of_the_weights_and_the_model_shape():
    hf = FakeHuggingFace(public_repo())
    facts = await hf.lookup()
    assert facts == QWEN.model_copy(update={"repo": "Qwen/Qwen3-8B", **QWEN_LOOKED_UP})
    assert set(hf.hosts) == {"https://huggingface.co"}


# Sizing fields only. The dense text stack matches the 0.8B GGUF's 3 GiB KV at 256K.
def qwen_text(layers: int, value_heads: int) -> dict[str, object]:
    return {
        "hidden_size": 1024,
        "num_attention_heads": 8,
        "num_hidden_layers": layers,
        "num_key_value_heads": 2,
        "head_dim": 256,
        "full_attention_interval": 4,
        "linear_conv_kernel_dim": 4,
        "linear_num_key_heads": 16,
        "linear_num_value_heads": value_heads,
        "linear_key_head_dim": 128,
        "linear_value_head_dim": 128,
        "max_position_embeddings": 262144,
    }


def qwen35(moe: bool) -> dict[str, object]:
    model = "qwen3_5_moe" if moe else "qwen3_5"
    layers = 40 if moe else 24
    return {
        "model_type": model,
        "architectures": ["Qwen3_5MoeForConditionalGeneration" if moe else "Qwen3_5ForConditionalGeneration"],
        "text_config": {
            **qwen_text(layers, 32 if moe else 16),
            "model_type": f"{model}_text",
            "layer_types": (["linear_attention"] * 3 + ["full_attention"]) * (layers // 4),
            "mtp_num_hidden_layers": 1,
            "mtp_use_dedicated_embeddings": False,
        },
        "vision_config": {"model_type": model},
    }


QWEN_NEXT = {**qwen_text(48, 32), "model_type": "qwen3_next", "architectures": ["Qwen3NextForCausalLM"]}


@pytest.mark.parametrize(
    ("config", "full", "state"),
    [(qwen35(False), 6, 20_201_472), (qwen35(True), 10, 65_863_680), (QWEN_NEXT, 12, 79_036_416)],
)
async def test_qwen_text_generation_sizes_attention_and_linear_state_separately(config, full, state):
    facts = await FakeHuggingFace(public_repo(config=config)).lookup()
    assert isinstance(facts, ModelFacts)
    assert facts.max_context == 262144
    assert facts.hybrid == fit.HybridCache(attention_layers=full, state_bytes_per_stream=state)
    single = estimate(facts, 262144, "fp16")
    eight = estimate(facts, 131072, "bf16", streams=8)
    compressed = estimate(facts, 131072, "fp8", streams=8)
    assert single.kv_bytes_per_token == 2048 * full
    assert single.kv_bytes == full * (GIB // 2)
    assert eight.kv_bytes == single.kv_bytes * 4 == compressed.kv_bytes * 2
    assert single.state_bytes == state
    assert eight.state_bytes == compressed.state_bytes == 8 * state
    assert eight.total_high == (facts.weights_bytes + eight.kv_bytes + 8 * state) * 120 // 100


@pytest.mark.parametrize(
    "bad",
    [
        {"linear_key_head_dim": None},
        {"linear_value_head_dim": 64},
        {"linear_conv_kernel_dim": 0},
        {"linear_num_value_heads": 15},
        {"head_dim": True},
        {"max_position_embeddings": False},
        {"full_attention_interval": True},
        {"full_attention_interval": 5},
        {"num_hidden_layers": 10**9},
        {"layer_types": None},
        {"layer_types": ["full_attention"] * 48},
        {"layer_types": [1]},
        {"layer_widths": list(range(48))},
        {"mtp_num_hidden_layers": 2},
        {"mtp_use_dedicated_embeddings": True},
        {"mamba_ssm_dtype": "bfloat16"},
        {"base_model_name_or_path": "a/b"},
        {"auto_map": {}},
        {"target_hidden_size": 4096},
        {"peft_type": "LORA"},
        {"architectures": ["CustomModel"]},
        {"text_config": qwen_text(48, 32)},
        {"vision_config": {}},
    ],
)
async def test_unsupported_qwen_hybrid_never_falls_back_to_uniform_attention(bad):
    refusal = await FakeHuggingFace(public_repo(config={**QWEN_NEXT, **bad})).lookup()
    assert isinstance(refusal, LookupFailure)
    assert refusal.shape is None


@pytest.mark.parametrize(
    "bad",
    [
        {"model_type": "qwen3_5_moe"},
        {"vision_config": {"model_type": "another"}},
        {"num_hidden_layers": 12},
        {"layer_types": []},
        {"text_config": {}},
        {"peft_type": "LORA"},
    ],
)
async def test_qwen_nested_hybrid_requires_exact_model_and_unambiguous_shape(bad):
    refusal = await FakeHuggingFace(public_repo(config={**qwen35(False), **bad})).lookup()
    assert isinstance(refusal, LookupFailure)
    assert refusal.shape is None


@pytest.mark.parametrize(
    "hybrid",
    [
        {"attention_layers": 36, "state_bytes_per_stream": 10},
        {"attention_layers": 4, "state_bytes_per_stream": 0},
        {"attention_layers": True, "state_bytes_per_stream": 1},
        {"attention_layers": 1, "state_bytes_per_stream": 2**53},
        {"attention_layers": 24, "state_bytes_per_stream": 8, "custom": 1},
    ],
)
def test_unusable_hybrid_facts_are_rejected(hybrid):
    with pytest.raises(ValidationError):
        ModelFacts.model_validate({**QWEN.model_dump(), "hybrid": hybrid})


async def test_lookup_falls_back_to_attention_heads_and_an_explicit_head_dim_wins():
    config = {**KNOWN, "num_hidden_layers": 2, "num_attention_heads": 16, "hidden_size": 1024}
    facts = await FakeHuggingFace(public_repo(config=config)).lookup()
    assert (facts.num_kv_heads, facts.head_dim, facts.max_context) == (16, 64, None)
    facts = await FakeHuggingFace(public_repo(config={**config, "head_dim": 256})).lookup()
    assert facts.head_dim == 256


# The top level of a config.json the seventh verifier's lookup was refused for. vLLM's docs name the model.
NULL_KV_CONFIG = {
    **KNOWN,
    "num_hidden_layers": 24,
    "num_attention_heads": 32,
    "num_key_value_heads": None,
    "hidden_size": 2048,
    "max_position_embeddings": 2048,
}


async def test_a_null_num_key_value_heads_means_the_attention_heads():
    facts = await FakeHuggingFace(public_repo(config=NULL_KV_CONFIG)).lookup()
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim, facts.max_context) == (24, 32, 64, 2048)


# What a repo that ships its own config class holds: where transformers imports that class from.
OWN_CONFIG_CLASS = {"auto_map": {"AutoConfig": "configuration_x.XConfig"}}


async def test_a_null_num_key_value_heads_beside_the_repos_own_config_class_is_refused():
    failure = await FakeHuggingFace(public_repo(config={**NULL_KV_CONFIG, **OWN_CONFIG_CLASS})).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == (
        "The config.json of Qwen/Qwen3-8B holds null under num_key_value_heads and names its own config class"
    )
    assert failure.problem.cause == (
        "It holds configuration_x.XConfig under AutoConfig in auto_map. The lookup reads no code, and "
        "cannot tell how many KV heads a layer has"
    )
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize(
    "config",
    [
        pytest.param({**NULL_KV_CONFIG, "auto_map": {"AutoModel": "modeling_x.XModel"}}, id="null-no-class"),
        pytest.param(
            {k: v for k, v in NULL_KV_CONFIG.items() if v is not None} | OWN_CONFIG_CLASS, id="class-no-key"
        ),
    ],
)
async def test_only_a_null_beside_a_config_class_is_refused(config):
    facts = await FakeHuggingFace(public_repo(config=config)).lookup()
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim, facts.max_context) == (24, 32, 64, 2048)


@pytest.mark.parametrize(
    ("config", "shape"),
    [
        pytest.param({**NULL_KV_CONFIG, "head_dim": None}, (24, 32, 64, 2048), id="head_dim"),
        pytest.param({**NULL_KV_CONFIG, "max_position_embeddings": None}, (24, 32, 64, None), id="context"),
        pytest.param(
            {**NULL_KV_CONFIG, "num_key_value_heads": 8, "head_dim": 64, "hidden_size": None},
            (24, 8, 64, 2048),
            id="hidden_size-with-a-head_dim",
        ),
    ],
)
async def test_a_null_beside_a_key_that_holds_the_number_is_read_as_absent(config, shape):
    facts = await FakeHuggingFace(public_repo(config=config)).lookup()
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim, facts.max_context) == shape


@pytest.mark.parametrize(
    ("config", "keys"),
    [
        pytest.param({**NULL_KV_CONFIG, "num_hidden_layers": None}, "num_hidden_layers", id="layers"),
        pytest.param(
            {**NULL_KV_CONFIG, "num_attention_heads": None},
            "num_key_value_heads or num_attention_heads; head_dim, or hidden_size and num_attention_heads",
            id="attention-heads",
        ),
        pytest.param(
            {**NULL_KV_CONFIG, "hidden_size": None},
            "head_dim, or hidden_size and num_attention_heads",
            id="hidden",
        ),
    ],
)
async def test_a_shape_refusal_names_only_the_keys_that_hold_no_number(config, keys):
    problem = (await FakeHuggingFace(public_repo(config=config)).lookup()).problem
    assert problem.cause == (
        f"The lookup reads the top level only, and found no whole number above 0 there for {keys}"
    )


# Hugging Face's parameter counts and weight file sizes for four real 4-bit repos.
# A repo no one has, for the configs below: 12 layers, 8 KV heads, and no head_dim.
LAYERED = "made-up-org/layers-one-by-one"
LAYERED_CONFIG = {
    **KNOWN,
    "num_hidden_layers": 12,
    "num_attention_heads": 32,
    "num_key_value_heads": 8,
    "hidden_size": 2560,
    "max_position_embeddings": 4096,
}


def made_up_repo(config: dict[str, object], repo: str = LAYERED) -> FakeHuggingFace:
    return FakeHuggingFace(
        {
            f"/api/models/{repo}": httpx.Response(200, json=QWEN_INFO),
            f"/{repo}/resolve/main/config.json": httpx.Response(200, json=config),
        }
    )


PER_LAYER = "12 entries, as many as num_hidden_layers, that are not all alike"
LIST_PER_LAYER = f"a list of {PER_LAYER}"
BY_NUMBER = "an object keyed by layer number"


@pytest.mark.parametrize(
    ("key", "value", "held"),
    [
        # The eighth verifier's defect: a head size per layer, and hidden_size // num_attention_heads is
        # the head size of no layer.
        pytest.param(
            "head_sizes", [256, 256, 64, 64, 64, 256, 64, 64, 64, 256, 256, 256], LIST_PER_LAYER, id="numbers"
        ),
        pytest.param(
            "block_configs",
            [{"attention": {"n_heads_in_group": 4 if i % 3 else None}} for i in range(12)],
            LIST_PER_LAYER,
            id="objects",
        ),
        pytest.param(
            "per_layer_config",
            {"03": {"head_dim": 512}, "07": {"head_dim": 512}, "11": {"head_dim": 512}},
            f"{BY_NUMBER} with 3 entries, fewer than the 12 layers num_hidden_layers counts",
            id="an-object-for-some-layers",
        ),
        pytest.param(
            "layer_head_dim",
            {str(i): 256 if i < 2 else 64 for i in range(12)},
            f"{BY_NUMBER} with {PER_LAYER}",
            id="an-object-for-every-layer",
        ),
    ],
)
async def test_a_config_that_gives_its_layers_one_by_one_and_not_all_alike_is_refused(key, value, held):
    failure = await made_up_repo({**LAYERED_CONFIG, key: value}).lookup(LAYERED)
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == f"The config.json of {LAYERED} holds {key}, {held}"
    assert failure.problem.cause == (
        "The lookup sizes every layer alike and cannot tell whether an entry changes a layer's KV cache, so "
        "it does not size this model"
    )
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize(
    "extra",
    [
        pytest.param({"layer_types": ["full_attention", "sliding_attention"] * 6}, id="type-names"),
        pytest.param({"moe_topk": [8] * 12}, id="numbers-all-alike"),
        pytest.param({"block_configs": [{"n_heads_in_group": 4}] * 12}, id="objects-all-alike"),
        pytest.param({"eos_token_id": [1, 107]}, id="a-list-of-another-length"),
        pytest.param({"window_sizes": [[-1, 0], [1024, 0]] * 6}, id="a-list-of-lists"),
        pytest.param({"id2label": {"0": "LABEL_0", "1": "LABEL_1"}}, id="an-object-of-strings"),
        pytest.param(
            {"layer_head_dim": {str(i): 320 for i in range(12)}}, id="an-object-alike-for-every-layer"
        ),
        pytest.param({"pruned_heads": {"0": [1, 2], "5": [3]}}, id="an-object-of-lists"),
        pytest.param({"bins": {"64": 1, "128": 2}}, id="an-object-keyed-past-the-last-layer"),
        pytest.param({"task_specific_params": {"summarization": {"length_penalty": 1.0}}}, id="an-object"),
    ],
)
async def test_a_config_whose_layers_are_alike_or_only_named_keeps_its_answer(extra):
    facts = await made_up_repo({**LAYERED_CONFIG, **extra}).lookup(LAYERED)
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim) == (12, 8, 80)


@pytest.mark.parametrize("key", ["eos_token_id", "stop_token_ids"])
async def test_a_list_of_token_ids_as_long_as_the_layer_count_keeps_its_answer(key):
    config = {**LAYERED_CONFIG, "num_hidden_layers": 2, key: [1, 107]}
    facts = await made_up_repo(config).lookup(LAYERED)
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim) == (2, 8, 80)


async def test_a_config_with_no_shape_is_refused_for_that_before_its_layers_are_compared():
    config = {"num_hidden_layers": 12, "head_sizes": [256] * 11 + [64]}
    assert "holds no shape" in (await made_up_repo(config).lookup(LAYERED)).problem.message


# A model no table knows: the keys of its config are the usual ones, and say nothing of what its code does.
MADE_UP = {"model_type": "made_up", "architectures": ["MadeUpForCausalLM"]}
KNOWS_ONLY = (
    "The lookup fills in a shape only for the models it knows, and the config.json of {repo} does not "
    "name one"
)
BY_THAT_PAIR = "The lookup knows a model by that pair of names, and reads no code to learn another"


@pytest.mark.parametrize(
    ("names", "read"),
    [
        pytest.param(MADE_UP, '"made_up" under model_type and "MadeUpForCausalLM" first', id="neither-known"),
        pytest.param(
            {"model_type": "mistral", "architectures": ["MadeUpDraftModel"]},
            '"mistral" under model_type and "MadeUpDraftModel" first',
            id="a-known-model_type-under-another-architecture",
        ),
        pytest.param(
            {"model_type": "made_up", "architectures": ["MistralForCausalLM"]},
            '"made_up" under model_type and "MistralForCausalLM" first',
            id="a-known-architecture-under-another-model_type",
        ),
        pytest.param(
            {"model_type": "llama", "architectures": ["MistralForCausalLM"]},
            '"llama" under model_type and "MistralForCausalLM" first',
            id="two-known-names-that-are-no-pair",
        ),
        pytest.param(
            {"architectures": ["MistralForCausalLM"]},
            'no name under model_type and "MistralForCausalLM" first',
            id="no-model_type",
        ),
        pytest.param(
            {"model_type": "mistral"}, '"mistral" under model_type and no name first', id="no-architectures"
        ),
        pytest.param(
            {"model_type": "mistral", "architectures": []},
            '"mistral" under model_type and no name first',
            id="an-empty-architectures",
        ),
        pytest.param(
            {"model_type": "mistral", "architectures": "MistralForCausalLM"},
            '"mistral" under model_type and no name first',
            id="architectures-that-is-no-list",
        ),
        pytest.param(
            {"model_type": ["mistral"], "architectures": [None, "MistralForCausalLM"]},
            "no name under model_type and no name first",
            id="names-that-are-not-strings",
        ),
        pytest.param({}, "no name under model_type and no name first", id="neither-key"),
    ],
)
async def test_a_model_the_lookup_does_not_know_is_refused_with_nothing_filled_in(names, read):
    shape_keys = {k: v for k, v in LAYERED_CONFIG.items() if k not in KNOWN}
    failure = await made_up_repo({**shape_keys, "head_dim": 128, **names}).lookup(LAYERED)
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == KNOWS_ONLY.format(repo=LAYERED)
    assert failure.problem.cause == f"It holds {read} under architectures. {BY_THAT_PAIR}"
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize("pair", sorted(fit.KNOWN_MODELS))
async def test_every_model_the_lookup_knows_still_gets_its_answer(pair):
    names = {"model_type": pair[0], "architectures": [pair[1]]}
    facts = await made_up_repo({**LAYERED_CONFIG, **names, "head_dim": 128}).lookup(LAYERED)
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim, facts.head_dim_worked_out) == (
        12,
        8,
        128,
        False,
    )


# Two kinds of model the lookup knows that are not KNOWN's kind.
OWN_HEAD_SIZE = {"model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"]}
THROUGH_TRANSFORMERS = {"model_type": "llama", "architectures": ["LlamaForCausalLM"]}


async def test_no_head_size_is_worked_out_for_a_model_whose_code_takes_its_own_default():
    failure = await made_up_repo({**LAYERED_CONFIG, **OWN_HEAD_SIZE}).lookup(LAYERED)
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == f"The config.json of {LAYERED} holds no head_dim"
    assert failure.problem.cause == (
        "It holds qwen3 under model_type. The lookup works a head size out as hidden_size divided by "
        "num_attention_heads only where it knows the model's code does the same, and for qwen3 it knows "
        "the code does not"
    )
    assert failure.problem.fix == ASK_BOTH
    facts = await made_up_repo({**LAYERED_CONFIG, **OWN_HEAD_SIZE, "head_dim": 128}).lookup(LAYERED)
    assert (facts.head_dim, facts.head_dim_worked_out) == (128, False)


async def test_a_head_size_that_does_not_divide_evenly_is_not_worked_out():
    uneven = {**LAYERED_CONFIG, "hidden_size": 2048, "num_attention_heads": 20, "num_key_value_heads": 20}
    failure = await made_up_repo(uneven).lookup(LAYERED)
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == (
        f"The config.json of {LAYERED} holds no head_dim, and its hidden_size is not a whole multiple of its "
        "num_attention_heads"
    )
    assert failure.problem.cause == (
        "The lookup works a missing head size out as hidden_size divided by num_attention_heads, and 2048 "
        "divided by 20 is not a whole number"
    )
    assert failure.problem.fix == ASK_BOTH
    # A head size the config holds is read, whatever the other two keys divide to.
    facts = await made_up_repo({**uneven, "head_dim": 64}).lookup(LAYERED)
    assert (facts.head_dim, facts.head_dim_worked_out) == (64, False)


@pytest.mark.parametrize(
    ("auto_map", "held"),
    [
        pytest.param(
            {"AutoConfig": "configuration_x.XConfig", "AutoModelForCausalLM": "modeling_x.XForCausalLM"},
            "modeling_x.XForCausalLM under AutoModelForCausalLM",
            id="a-causal-lm-class",
        ),
        pytest.param(
            {"AutoModel": "some-org/code--modeling_x.XModel"},
            "some-org/code--modeling_x.XModel under AutoModel",
            id="a-class-in-another-repo",
        ),
        pytest.param({"AutoModel": None}, "null under AutoModel", id="a-key-that-holds-no-class"),
    ],
)
async def test_a_model_class_of_the_repos_own_is_refused_where_transformers_would_run_it(auto_map, held):
    config = {**LAYERED_CONFIG, **THROUGH_TRANSFORMERS, "auto_map": auto_map}
    failure = await made_up_repo(config).lookup(LAYERED)
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.message == f"The config.json of {LAYERED} names a model class under auto_map"
    assert failure.problem.cause == (
        f"It holds {held} in auto_map. The lookup reads no code, and cannot tell how many layers that class "
        "runs or how wide it makes them"
    )
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize(
    "config",
    [
        pytest.param(
            {**THROUGH_TRANSFORMERS, "auto_map": {"AutoConfig": "configuration_x.XConfig"}},
            id="a-config-class",
        ),
        pytest.param(
            {**THROUGH_TRANSFORMERS, "auto_map": {"AutoTokenizer": ["tok.X", None]}}, id="a-tokenizer"
        ),
        pytest.param(
            {**THROUGH_TRANSFORMERS, "auto_map": "modeling_x.XModel"}, id="an-auto_map-that-is-no-object"
        ),
        pytest.param(
            {**KNOWN, "auto_map": {"AutoModelForCausalLM": "modeling_x.XForCausalLM"}},
            id="vllm-has-the-model-file",
        ),
    ],
)
async def test_an_auto_map_that_replaces_no_model_code_keeps_the_answer(config):
    facts = await made_up_repo({**LAYERED_CONFIG, **config}).lookup(LAYERED)
    assert isinstance(facts, ModelFacts), facts.problem
    assert (facts.num_layers, facts.num_kv_heads, facts.head_dim) == (12, 8, 80)


async def test_an_older_refusal_is_given_before_the_model_is_looked_for():
    # A config refused before this rule keeps the words it had, whatever model it names.
    config = {**LAYERED_CONFIG, **MADE_UP, "head_sizes": [256] * 11 + [64]}
    assert "holds head_sizes" in (await made_up_repo(config).lookup(LAYERED)).problem.message


async def test_a_head_size_the_config_does_not_hold_is_marked_as_worked_out():
    facts = await made_up_repo(LAYERED_CONFIG).lookup(LAYERED)
    assert (facts.head_dim, facts.head_dim_worked_out) == (80, True)
    facts = await made_up_repo({**LAYERED_CONFIG, "head_dim": None}).lookup(LAYERED)
    assert (facts.head_dim, facts.head_dim_worked_out) == (80, True)


async def test_a_head_size_the_config_holds_is_marked_as_read():
    facts = await made_up_repo({**LAYERED_CONFIG, "head_dim": 256}).lookup(LAYERED)
    assert (facts.head_dim, facts.head_dim_worked_out) == (256, False)


async def test_a_refusal_that_fills_in_the_shape_says_whether_its_head_size_was_worked_out():
    gguf_only = repo_files({"model.Q4_K_M.gguf": 5})
    for config, worked_out in ((LAYERED_CONFIG, True), ({**LAYERED_CONFIG, "head_dim": 256}, False)):
        hf = made_up_repo(config)
        hf.routes[f"/api/models/{LAYERED}"] = httpx.Response(200, json=gguf_only)
        failure = await hf.lookup(LAYERED)
        assert failure.shape is not None and failure.shape.head_dim_worked_out is worked_out


def test_a_typed_shape_is_not_marked_as_worked_out():
    assert QWEN.head_dim_worked_out is False


PACKED_REPOS = [
    pytest.param(
        {"I32": 6_525_288_448, "F16": 1_090_328_064},
        {
            "model-00001-of-00002.safetensors": 3_996_422_976,
            "model-00002-of-00002.safetensors": 1_574_406_784,
        },
        id="awq",
    ),
    pytest.param(
        {"F32": 225_344, "BF16": 394_177_536, "U8": 2_906_720_136},
        {"model.safetensors": 2_242_762_780},
        id="bitsandbytes",
    ),
    pytest.param(
        {"I32": 6_979_321_856, "F16": 1_052_315_648},
        {"model.safetensors": 5_735_720_552},
        id="compressed-tensors",
    ),
    pytest.param(
        {"U32": 7_615_283_200, "F16": 333_312},
        {"model.safetensors": 4_284_346_255},
        id="mlx",
    ),
]


@pytest.mark.parametrize(("parameters", "files"), PACKED_REPOS)
async def test_a_4_bit_repo_weighs_what_its_safetensors_files_hold(parameters, files):
    routes = indexed_repo(files) if len(files) > 1 else public_repo(info=repo_files(files))
    info = routes[INFO_PATH]
    assert isinstance(info, httpx.Response)
    routes[INFO_PATH] = httpx.Response(
        200, json={"safetensors": {"parameters": parameters}, **json.loads(info.content)}
    )
    facts = await FakeHuggingFace(routes).lookup()
    assert isinstance(facts, ModelFacts), facts
    assert estimate(facts, 1, "bf16").weights_bytes == sum(files.values())


COPIES = {"consolidated.safetensors": 7, "original/model.safetensors": 7, "model.fp32.safetensors": 14}


async def test_a_repo_with_no_index_weighs_its_model_safetensors_when_that_is_its_only_one():
    hf = FakeHuggingFace(public_repo(info=repo_files({"config.json": 726, "model.safetensors": 7})))
    assert (await hf.lookup()).weights_bytes == 7
    assert len(hf.hosts) == 3


def test_a_repo_with_no_index_and_other_safetensors_files_beside_its_model_safetensors_is_refused():
    # With no index some servers load only model.safetensors and some load every top-level .safetensors file.
    repo = parse_repo_id("an-owner/a-model")
    assert repo is not None
    refused = fit.unindexed_weights(repo, {**COPIES, "model.safetensors": 7})
    assert isinstance(refused, fit.Refusal), refused
    assert "beside its model.safetensors" in refused.message
    assert "consolidated.safetensors, model.fp32.safetensors" in refused.cause


async def test_an_indexed_repo_weighs_the_files_its_index_names():
    shards = {"model-00001-of-000002.safetensors": 3, "model-00002-of-000002.safetensors": 4}
    from_zero = {f"model-0000{i}-of-00002.safetensors": size for i, size in enumerate((3, 2, 2))}
    under_another_name = {"model.safetensors-00001-of-00002.safetensors": 6, "layers-0.safetensors": 1}
    for weights in (shards, from_zero, under_another_name):
        hf = FakeHuggingFace(indexed_repo(weights, *weights))
        assert (await hf.lookup()).weights_bytes == 7
        assert len(hf.hosts) == 5


@pytest.mark.parametrize(
    ("left_out", "named"),
    [
        # vLLM's Kimi-Audio loads a subfolder of the repo it serves as a second weight source.
        pytest.param({"whisper-large-v3/model.safetensors": 3}, "whisper-large-v3/model", id="a-subfolder"),
        # vLLM's d3 and clef models load a file of their own beside the index's, by name.
        pytest.param({"readout.safetensors": 1}, "readout.safetensors", id="a-file-beside-them"),
        pytest.param({"original/model.safetensors": 7}, "original/model", id="a-copy-of-the-model"),
        pytest.param({"model.safetensors": 7}, "model.safetensors", id="a-single-file-not-named"),
    ],
)
async def test_an_indexed_repo_holding_a_safetensors_file_its_index_misses_is_refused(left_out, named):
    shards = {"model-00001-of-00002.safetensors": 3, "model-00002-of-00002.safetensors": 4}
    failure = await FakeHuggingFace(indexed_repo({**shards, **left_out}, *shards)).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "does not name every" in failure.problem.message
    assert named in failure.problem.cause
    assert failure.problem.fix == ASK_SIZE


async def test_a_repo_with_no_index_and_a_safetensors_file_in_a_subfolder_is_refused():
    files = {"config.json": 726, "model.safetensors": 7, "onnx/model.fp32.safetensors": 14}
    failure = await FakeHuggingFace(public_repo(info=repo_files(files))).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "onnx/model.fp32.safetensors" in failure.problem.cause


async def test_the_upper_bound_path_answers_a_repo_whose_shards_are_its_only_safetensors_files():
    hf = FakeHuggingFace(public_repo(info=repo_files({"config.json": 726, **OVER_THE_CAP, **SHARDS})))
    facts = await hf.lookup()
    assert (facts.weights_bytes, facts.weights_upper_bound) == (12_000_000_000, True)


async def test_an_index_that_names_several_shard_families_weighs_every_one_of_them():
    families = {
        **{f"model-0000{i}-of-00002.safetensors": 5 for i in (1, 2)},
        **{f"packed_experts-0000{i}-of-00003.safetensors": 100 for i in (1, 2, 3)},
        **{f"extra_head-0000{i}-of-00002.safetensors": 20 for i in (1, 2)},
    }
    facts = await FakeHuggingFace(indexed_repo(families)).lookup()
    assert facts.weights_bytes == 350


@pytest.mark.parametrize(
    ("sizes", "named", "want"),
    [
        pytest.param(
            {"model.safetensors": 890, "model_extra.safetensors": 110},
            ["model.safetensors", "model_extra.safetensors"],
            1000,
            id="one-file-and-a-second-file-beside-it",
        ),
        pytest.param(
            {"model.safetensors": 897, "model_extra.safetensors": 60, "model_visual.safetensors": 43},
            ["model.safetensors", "model_extra.safetensors", "model_visual.safetensors"],
            1000,
            id="one-file-and-two-files-beside-it",
        ),
        pytest.param(
            {
                "model-00001-of-00002.safetensors": 500,
                "model-00002-of-00002.safetensors": 390,
                "extra.safetensors": 110,
            },
            ["model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "extra.safetensors"],
            1000,
            id="shards-and-a-file-under-another-name",
        ),
    ],
)
def test_weights_the_index_names_outside_the_usual_file_names_are_counted(sizes, named, want):
    repo = parse_repo_id("an-owner/a-model")
    assert repo is not None
    assert fit.indexed_weights(repo, {INDEX: 400, **sizes}, weight_index(*named)) == want


OVER_THE_CAP = {INDEX: fit.MAX_RESPONSE_BYTES + 1}
SHARDS = {f"model-0000{i}-of-00003.safetensors": 4_000_000_000 for i in (1, 2, 3)}


async def test_an_index_too_large_to_read_is_answered_when_the_repo_holds_one_shard_family():
    hf = FakeHuggingFace(public_repo(info=repo_files({"config.json": 726, **OVER_THE_CAP, **SHARDS})))
    facts = await hf.lookup()
    assert (facts.weights_bytes, facts.weights_upper_bound) == (12_000_000_000, True)
    assert INDEX_PATH not in hf.paths


async def test_a_size_from_the_files_a_server_loads_is_not_called_an_upper_bound():
    assert (await FakeHuggingFace(public_repo()).lookup()).weights_upper_bound is False
    assert (await FakeHuggingFace(indexed_repo(SHARDS)).lookup()).weights_upper_bound is False


@pytest.mark.parametrize(
    "sizes",
    [
        pytest.param({**SHARDS, "extra_head-00001-of-00001.safetensors": 1}, id="a-second-shard-family"),
        pytest.param({**SHARDS, "model-00001-of-00004.safetensors": 1}, id="the-same-stem-and-another-count"),
        pytest.param({**SHARDS, "model.safetensors": 1}, id="a-single-file-beside-the-shards"),
        pytest.param({**SHARDS, "vision/model.safetensors": 1}, id="a-file-in-a-subfolder"),
        pytest.param({"model.safetensors": 12_000_000_000}, id="one-file-and-no-shards"),
        pytest.param({f"half/{name}": size for name, size in SHARDS.items()}, id="shards-in-a-subfolder"),
    ],
)
async def test_an_index_too_large_to_read_is_refused_unless_the_repo_holds_one_shard_family(sizes):
    hf = FakeHuggingFace(public_repo(info=repo_files({**OVER_THE_CAP, **sizes})))
    failure = await hf.lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "too large" in failure.problem.message
    assert failure.problem.cause == (
        "model.safetensors.index.json is 1.0 MiB and the lookup reads at most 1.0 MiB of an answer, so it "
        "cannot tell which of the repo's files the index names"
    )
    # The refusal gave the total of the repo's safetensors files as the most the weights can be. A model
    # that reaches outside the repo loads more, so the refusal gives no number at all.
    assert failure.problem.fix == ASK_SIZE
    assert INDEX_PATH not in hf.paths


def test_a_repo_with_no_index_and_no_model_safetensors_is_refused_with_what_it_does_hold():
    repo = parse_repo_id("an-owner/a-model")
    assert repo is not None
    shards = fit.unindexed_weights(repo, {f"model-0000{i}-of-00002.safetensors": 5 for i in (1, 2)})
    assert isinstance(shards, fit.Refusal)
    assert "no model.safetensors and no model.safetensors.index.json" in shards.message
    assert "model-00001-of-00002.safetensors, model-00002-of-00002.safetensors)" in shards.cause
    nested = fit.unindexed_weights(
        repo, {"unet/diffusion_pytorch_model.safetensors": 5, "model_index.json": 1}
    )
    assert isinstance(nested, fit.Refusal)
    assert "unet/diffusion_pytorch_model.safetensors" in nested.cause
    other_formats = fit.unindexed_weights(repo, {"model.Q4_K_M.gguf": 5, "pytorch_model.bin": 5})
    assert isinstance(other_formats, fit.Refusal)
    assert "no .safetensors files" in other_formats.cause


async def test_a_file_list_that_names_one_file_twice_is_refused():
    info = {"siblings": [{"rfilename": "model.safetensors", "size": size} for size in (5_000_000_000, 1)]}
    failure = await FakeHuggingFace(public_repo(info=info)).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "twice" in failure.problem.message and "model.safetensors" in failure.problem.cause


def refused(path: str, status: int) -> dict[str, httpx.Response | Exception]:
    return {**public_repo(), path: httpx.Response(status, json={"error": "Invalid username or password."})}


# The repo's own weight file is small, and a server loads the rest from the repo its config names.
SPEECH_INFO = repo_files({"config.json": 900, "model.safetensors": 1_365_000_000})
SPEECH_CONFIG = {**QWEN_CONFIG, "text_model_id": "some-org/some-70b-model"}
ADAPTER_INFO = repo_files(
    {"config.json": 700, "adapter_config.json": 600, "model.safetensors": 4_987_796_928}
)
DRAFT_CONFIG = {**QWEN_CONFIG, "num_hidden_layers": 1, "draft_vocab_size": 32_000}


@pytest.mark.parametrize(
    "config",
    [
        pytest.param(SPEECH_CONFIG, id="text_model_id"),
        pytest.param({**QWEN_CONFIG, "audio_model_id": "some-org/a-speech-model"}, id="audio_model_id"),
        pytest.param({**QWEN_CONFIG, "vision_model_id": "some-org/a-vision-model"}, id="vision_model_id"),
        pytest.param({**QWEN_CONFIG, "mm_vision_tower": "some-org/a-vision-model"}, id="mm_vision_tower"),
        pytest.param(
            {**QWEN_CONFIG, "text_config": {"audio_model_id": "some-org/a-speech-model"}}, id="nested"
        ),
        # The keys the three-pattern rule missed, and the five low numbers they let through.
        pytest.param({**QWEN_CONFIG, "llama_path": "some-org/a-70b-model"}, id="llama_path"),
        pytest.param({**QWEN_CONFIG, "base_model": "some-org/a-target-model"}, id="a-draft-models-target"),
        pytest.param(
            {**QWEN_CONFIG, "audio_tokenizer_name_or_path": "some-org/an-audio-tokenizer"},
            id="a-second-repo-this-repos-own-code-loads",
        ),
        pytest.param(
            {**QWEN_CONFIG, "mm_vision_tower_aux_list": ["some-org/a-vision-model"]}, id="in-a-list"
        ),
        pytest.param({**QWEN_CONFIG, "model_name": "some-org/a-vision-model"}, id="model_name"),
        pytest.param({**QWEN_CONFIG, "pretrained_asr": "some-org/an-asr-model"}, id="any-other-key"),
        # A local path with two segments has the shape of a repo id, and says the same thing.
        pytest.param({**QWEN_CONFIG, "text_model_id": "models/a-70b-model"}, id="a-local-path"),
    ],
)
async def test_a_repo_whose_config_names_a_model_outside_it_gets_no_size(config):
    hf = FakeHuggingFace(public_repo(info=SPEECH_INFO, config=config))
    failure = await hf.lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "holds a string with the form of a repo id" in failure.problem.message
    assert failure.problem.fix == ASK_BOTH


async def test_the_refusal_says_what_the_config_holds_and_what_the_lookup_cannot_tell():
    failure = await FakeHuggingFace(public_repo(info=SPEECH_INFO, config=SPEECH_CONFIG)).lookup()
    assert failure.problem.cause == (
        "It holds some-org/some-70b-model under text_model_id. The lookup cannot tell whether a string of "
        "the form owner/name names a repo, or whether a server loads weights from one"
    )
    # The name may be a private repo, a part already inside this one, or a file path. The instruction
    # does not hand it over as a model whose files can be added up.
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize(
    ("key", "value"),
    [
        # The seventh verifier's two: a ratio, and a file inside the repo.
        pytest.param("downsample_rate", "4/8", id="a-ratio"),
        pytest.param("speaker_embedding", "speaker/model.safetensors", id="a-file-inside-the-repo"),
    ],
)
async def test_the_refusal_does_not_call_a_string_a_name_or_a_repo(key, value):
    info = repo_files({"config.json": 900, "model.safetensors": 5, "speaker/model.safetensors": 5})
    failure = await FakeHuggingFace(public_repo(info=info, config={**QWEN_CONFIG, key: value})).lookup()
    said = f"{failure.problem.message}. {failure.problem.cause}"
    assert said == (
        "The config.json of Qwen/Qwen3-8B holds a string with the form of a repo id. "
        f"It holds {value} under {key}. The lookup cannot tell whether a string of the form owner/name "
        "names a repo, or whether a server loads weights from one"
    )


@pytest.mark.parametrize(
    "config",
    [
        # The repo a model was made from, which no loader reads weights from, at the top level and under it.
        pytest.param({"_name_or_path": "some-org/a-model"}, id="provenance"),
        pytest.param({"text_config": {"_name_or_path": "some-org/a-model"}}, id="provenance-nested"),
        # Model code, which transformers imports from there. A repo's own modeling_*.py is no different.
        pytest.param(
            {"auto_map": {"AutoConfig": "some-org/a-model--configuration_x.XConfig"}}, id="auto_map"
        ),
        pytest.param({"auto_map": {"AutoTokenizer": "some-org/a-tokenizer"}}, id="auto_map-tokenizer"),
        # The repo being looked up is not another repo.
        pytest.param({"base_model": "Qwen/Qwen3-8B"}, id="this-repo-itself"),
        pytest.param({"base_model": "qwen/qwen3-8b"}, id="this-repo-in-another-case"),
        # Not the shape of a repo id.
        pytest.param({"chat_template": "a/b/c"}, id="three-segments"),
        pytest.param({"dtype": "bfloat16"}, id="no-slash"),
    ],
)
async def test_a_config_string_that_is_not_another_repo_still_gets_a_size(config):
    facts = await FakeHuggingFace(public_repo(config={**QWEN_CONFIG, **config})).lookup()
    assert isinstance(facts, ModelFacts), facts


async def test_an_adapter_gets_no_size_even_when_it_is_saved_as_model_safetensors():
    failure = await FakeHuggingFace(public_repo(info=ADAPTER_INFO)).lookup()
    assert isinstance(failure, LookupFailure), failure
    # The sixth verifier looked up a speech model that holds its base model and an adapter_config.json
    # naming the repo itself. The refusal called it "an adapter, not a whole model" and said to add the
    # base model's files, which gave 1.94 times the truth. 31 of 443 cached adapter repos are whole.
    assert failure.problem.message == "Qwen/Qwen3-8B has an adapter_config.json"
    assert failure.problem.cause == (
        "The lookup does not read that file, and cannot tell whether the repo's files hold the base model"
    )
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize(
    "config",
    [
        pytest.param({"num_target_layers": 93}, id="num_target_layers"),
        pytest.param({"target_layer_ids": [3, 11, 19]}, id="target_layer_ids"),
        pytest.param({"draft_vocab_size": 248_144}, id="draft_vocab_size"),
        pytest.param({"target_hidden_size": 8192}, id="target_hidden_size"),
        pytest.param({"target_model_type": "qwen3"}, id="target_model_type"),
    ],
)
async def test_a_draft_model_gets_no_size_even_when_it_names_no_target(config):
    # A draft model is served beside a target its config need not name: 43 of 1,417 cached full answers
    # were a draft, and each of them is a size far below what a server loads.
    files = {"config.json": 726, "model.safetensors": 778_000_000}
    failure = await FakeHuggingFace(
        public_repo(info=repo_files(files), config={**QWEN_CONFIG, **config})
    ).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "has a key that a draft model's config has" in failure.problem.message
    assert next(iter(config)) in failure.problem.cause
    assert failure.problem.fix == ASK_BOTH


async def test_a_draft_models_refusal_names_the_keys_and_does_not_say_the_repo_is_a_draft_model():
    config = {**QWEN_CONFIG, "num_target_layers": 93, "target_hidden_size": 8192}
    problem = (await FakeHuggingFace(public_repo(config=config)).lookup()).problem
    assert problem.cause == (
        "It has num_target_layers, target_hidden_size. The lookup cannot tell whether the repo holds a "
        "draft model"
    )


# A weight file in a format the lookup never reads, by whether its name marks it as a copy or as training
# state. The names come from the census in .audit/evidence/D/round-6/census_formats.out.
@pytest.mark.parametrize(
    "name",
    [
        "codec.pth", "head.pt", "projector_final.pt", "cross_layer_info.pt", "static_query_weights.pt",
        "probe/000000__de.npz", "prepared/abc/inductor.bin", "vision_tower/pytorch_model.safetensors.pt",
        "checkpoint.pt", "model.ckpt.index.pt", "speaker/model.pth",
    ],
)  # fmt: skip
async def test_a_weight_file_in_another_format_takes_the_size_with_it(name):
    files = {"config.json": 726, "model.safetensors": 7, name: 5_000_000}
    failure = await FakeHuggingFace(public_repo(info=repo_files(files))).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "a format the lookup does not read" in failure.problem.message
    assert name in failure.problem.cause
    assert failure.problem.fix == ASK_SIZE


@pytest.mark.parametrize(
    ("others", "cause"),
    [
        pytest.param(
            ["codec.pth"],
            "It holds codec.pth, and the lookup cannot tell whether a server loads that file",
            id="one-file",
        ),
        pytest.param(
            ["codec.pth", "head.pt"],
            "It holds codec.pth, head.pt, and the lookup cannot tell whether a server loads those files",
            id="two-files",
        ),
    ],
)
async def test_the_other_format_refusal_says_no_file_was_sized(others, cause):
    # The cause said "beside the safetensors files the lookup sized". This refusal comes before any sizing.
    files = {"config.json": 726, "model.safetensors": 7} | dict.fromkeys(others, 5_000_000)
    problem = (await FakeHuggingFace(public_repo(info=repo_files(files))).lookup()).problem
    assert problem.cause == cause


@pytest.mark.parametrize(
    "name",
    [
        "pytorch_model.bin", "pytorch_model-00001-of-00003.bin", "model.ckpt",
        "consolidated.00.pth", "consolidated.pth", "consolidated.01.pt",
        "original/consolidated.00/consolidated-00001-of-00008.pth",
        "openvino_model.bin", "openvino/openvino_model_qint8_quantized.bin", "ct2_int8/model.bin",
        "ggml-model-f16.bin", "ggml/ggml-model-q5_k.bin", "model.Q4_K_M.gguf", "gguf/mmproj-BF16.gguf",
        "nemo/weights/common.pt", "onnx/model.pt", "coreml/weights/weight.bin",
        "training_args.bin", "optimizer.pt", "scheduler.pt", "rng_state_3.pth", "scaler.pt",
    ],
)  # fmt: skip
async def test_a_copy_of_the_weights_or_training_state_leaves_the_size_alone(name):
    files = {"config.json": 726, "model.safetensors": 7, name: 5_000_000}
    facts = await FakeHuggingFace(public_repo(info=repo_files(files))).lookup()
    assert isinstance(facts, ModelFacts), facts
    assert facts.weights_bytes == 7


async def test_a_second_repo_takes_the_size_off_the_upper_bound_path_too():
    hf = FakeHuggingFace(public_repo(info=repo_files({**OVER_THE_CAP, **SHARDS}), config=SPEECH_CONFIG))
    failure = await hf.lookup()
    assert isinstance(failure, LookupFailure), failure
    assert "holds a string with the form of a repo id" in failure.problem.message


@pytest.mark.parametrize(
    ("routes", "message"),
    [
        (refused(CONFIG_PATH, 401), "is gated"),
        (refused(CONFIG_PATH, 404), "no config.json"),
        (refused(CONFIG_PATH, 500), "answered the lookup with HTTP 500"),
        ({**public_repo(), CACHED_PATH: httpx.Response(200, content=b"<html>")}, "not JSON"),
        ({**public_repo(), CACHED_PATH: httpx.Response(200, json=["not an object"])}, "not a JSON object"),
    ],
)
async def test_a_config_the_lookup_cannot_read_takes_the_size_with_it(routes, message):
    failure = await FakeHuggingFace(routes).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert message in failure.problem.message
    assert "another repo" in failure.problem.cause


@pytest.mark.parametrize(
    ("config", "json_type"),
    [
        (b"null", "null"),
        (b'"text"', "a string"),
        (b"3", "a number"),
        (b"1.5", "a number"),
        (b"true", "a boolean"),
        (b"[]", "an array"),
    ],
)
async def test_a_config_that_is_not_an_object_is_named_by_its_json_type(config, json_type):
    routes = {**public_repo(), CACHED_PATH: httpx.Response(200, content=config)}
    problem = (await FakeHuggingFace(routes).lookup()).problem
    assert problem.message == "The config.json of Qwen/Qwen3-8B is not a JSON object"
    assert problem.cause.startswith(f"It is {json_type}. Without the repo's config.json")


async def test_an_id_with_no_public_model_is_not_said_to_be_missing_or_private():
    # A dataset and a space answer the same 401 as an id nothing has.
    problem = (await FakeHuggingFace(refused(INFO_PATH, 401)).lookup()).problem
    assert f"{problem.message}. {problem.cause}" == (
        "Hugging Face has no public model Qwen/Qwen3-8B. The lookup cannot tell whether nothing has that id, "
        "or whether a private model, a dataset or a space has it"
    )


async def test_a_config_read_but_not_understood_keeps_neither_the_shape_nor_the_size():
    # The shape and the sign that the model reaches outside the repo come from the same config.json, so a
    # size the lookup cannot pair with a shape is a size it cannot say the model's own files hold.
    failure = await FakeHuggingFace(public_repo(config={"num_attention_heads": 16})).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert "holds no shape at its top level" in failure.problem.message


async def test_a_shape_read_without_a_size_is_still_filled_in():
    failure = await FakeHuggingFace(public_repo(info=repo_files({"model.Q4_K_M.gguf": 5}))).lookup()
    assert isinstance(failure, LookupFailure) and failure.shape is not None


async def test_no_index_is_asked_for_once_the_config_rules_the_size_out():
    hf = FakeHuggingFace(indexed_repo({"model.safetensors": 5}, config=SPEECH_CONFIG))
    assert isinstance(await hf.lookup(), LookupFailure)
    assert INDEX_PATH not in hf.paths


@pytest.mark.parametrize(
    ("routes", "message"),
    [
        (refused(INFO_PATH, 401), "no public model"),
        (refused(INFO_PATH, 404), "no public model"),
        (refused(CONFIG_PATH, 401), "is gated"),
        (refused(CONFIG_PATH, 404), "no config.json"),
        (refused(INFO_PATH, 500), "answered the lookup with HTTP 500"),
        # A 403 says its status. Hugging Face answers 401 for an id it has no public model for.
        (refused(INFO_PATH, 403), "answered the lookup with HTTP 403"),
        (refused(INFO_PATH, 429), "rate limit"),
        ({**indexed_repo({"model.safetensors": 5}), INDEX_PATH: httpx.Response(401)}, "is gated"),
        (
            public_repo(info=repo_files({"model.Q4_K_M.gguf": 5, "pytorch_model.bin": 5})),
            "no model.safetensors",
        ),
        (
            # With no config.json the lookup gives no size either, so that refusal is the one it reports.
            {**refused(CONFIG_PATH, 404), INFO_PATH: httpx.Response(200, json=repo_files({}))},
            "no config.json",
        ),
        (
            public_repo(info=repo_files({f"model-0000{i}-of-00002.safetensors": 5 for i in (1, 2)})),
            "no model.safetensors",
        ),
        (
            indexed_repo({"model-00001-of-00002.safetensors": 5}, "model-00002-of-00002.safetensors"),
            "does not hold",
        ),
        (
            indexed_repo(
                {"model.safetensors": 5, "model-00001-of-00001.safetensors": 5},
                "model-00001-of-00001.safetensors",
            ),
            "does not name every",
        ),
        (public_repo(repo_files({INDEX: 9, "model.safetensors": 5}), index={"metadata": {}}), "weight index"),
        (
            public_repo(repo_files({INDEX: 9, "model.safetensors": 5}), index={"weight_map": {"a": 1}}),
            "weight index",
        ),
        (
            public_repo(repo_files({INDEX: 9, "model.safetensors": 5}), index={"weight_map": {}}),
            "weight index",
        ),
        (public_repo(info=repo_files({"model.safetensors": 0})), "are empty"),
        (public_repo(info={"id": "Qwen/Qwen3-8B"}), "does not list"),
        (
            public_repo(info={"siblings": [{"rfilename": "model.safetensors", "size": "big"}]}),
            "does not list",
        ),
        (public_repo(config={"num_hidden_layers": 36}), "holds no shape"),
        (public_repo(config=["not", "an", "object"]), "not a JSON object"),
        ({INFO_PATH: httpx.ConnectError("Name or service not known")}, "Could not reach huggingface.co"),
        # The file list was read, so huggingface.co was reached. Only the answer did not come.
        ({**public_repo(), CONFIG_PATH: httpx.ReadTimeout("")}, "did not answer the lookup in time"),
        ({INFO_PATH: httpx.Response(200, content=b"<html>")}, "not JSON"),
        ({INFO_PATH: httpx.Response(200, content=b"[" * 200_000)}, "not JSON"),
        (
            {INFO_PATH: httpx.Response(200, content=b" " * (fit.MAX_RESPONSE_BYTES + 1))},
            "file list of Qwen/Qwen3-8B is larger",
        ),
    ],
)
async def test_each_lookup_failure_is_a_problem_that_says_what_to_enter_by_hand(routes, message):
    problem = (await FakeHuggingFace(routes).lookup()).problem
    assert message in problem.message
    assert problem.fix in (ASK_SIZE, ASK_BOTH)
    assert "Input should be" not in problem.cause and "Field required" not in problem.cause


QWEN_SHAPE = {
    "hybrid": None,
    "num_layers": 36,
    "num_kv_heads": 8,
    "head_dim": 128,
    "max_context": 40960,
    "head_dim_worked_out": True,
}

# Every one of these configs holds a whole shape at its top level, and the lookup read it.
SECOND_MODEL = [
    pytest.param(
        public_repo(info=SPEECH_INFO, config=SPEECH_CONFIG), id="a-config-string-naming-another-repo"
    ),
    pytest.param(public_repo(info=ADAPTER_INFO), id="an-adapter"),
    pytest.param(public_repo(config=DRAFT_CONFIG), id="a-draft-models-keys"),
]


@pytest.mark.parametrize("routes", SECOND_MODEL)
async def test_a_refusal_over_a_second_model_fills_in_neither_a_size_nor_a_shape(routes):
    # The fifth verifier typed the size a draft model's refusal asked for, kept the one layer the lookup
    # had filled in from the draft's own config, and got Fits for a model that does not fit.
    failure = await FakeHuggingFace(routes).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert failure.model_dump() == {"problem": failure.problem.model_dump(), "shape": None}
    assert failure.problem.fix == ASK_BOTH


@pytest.mark.parametrize("routes", SECOND_MODEL)
def test_lookup_route_sends_nothing_to_fill_in_after_a_refusal_over_a_second_model(tmp_path, hf, routes):
    hf.routes = routes
    with TestClient(make(tmp_path)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "Qwen/Qwen3-8B"}, headers=BEARER)
    assert r.status_code == 502
    assert r.json() == {"problem": r.json()["problem"], "shape": None}


TWO_FOLDERS = repo_files({"model.safetensors": 5, "v1.0/model.safetensors": 5, f"v1.0/{INDEX}": 9})
SHARDS_NO_INDEX = repo_files({f"model-0000{i}-of-00002.safetensors": 5 for i in (1, 2)})


@pytest.mark.parametrize(
    ("routes", "said"),
    [
        # Each of these repos can hold the file the sentence speaks of in a sub-folder, where the lookup
        # never looks: the eighth verifier found an index under v1.0/ and a config.json beside a GGUF file.
        pytest.param(
            refused(CONFIG_PATH, 404), "Qwen/Qwen3-8B has no config.json at its top level", id="no-config"
        ),
        pytest.param(
            public_repo(info=TWO_FOLDERS),
            "Qwen/Qwen3-8B holds other safetensors files beside its model.safetensors, and no "
            "model.safetensors.index.json at its top level",
            id="no-index-beside-the-weights",
        ),
        pytest.param(
            public_repo(info=SHARDS_NO_INDEX),
            "It holds other .safetensors files (model-00001-of-00002.safetensors, "
            "model-00002-of-00002.safetensors), and with no model.safetensors.index.json there the lookup "
            "cannot tell which of them, if any, a server loads",
            id="no-index-and-no-weights-file",
        ),
    ],
)
async def test_a_sentence_about_a_file_the_repo_lacks_says_where_the_lookup_looked(routes, said):
    problem = (await FakeHuggingFace(routes).lookup()).problem
    assert said in (problem.message, problem.cause)


@pytest.mark.parametrize(
    ("routes", "shape"),
    [
        pytest.param(refused(CONFIG_PATH, 403), None, id="config"),
        pytest.param(
            {**indexed_repo({"model.safetensors": 5}), INDEX_PATH: httpx.Response(403)},
            QWEN_SHAPE,
            id="index",
        ),
    ],
)
async def test_a_403_for_a_file_says_its_status_and_not_that_the_repo_is_gated(routes, shape):
    failure = await FakeHuggingFace(routes).lookup()
    assert failure.problem.message == "Hugging Face answered the lookup with HTTP 403"
    assert failure.model_dump()["shape"] == shape


@pytest.mark.parametrize(
    ("routes", "message", "shape"),
    [
        pytest.param(
            public_repo(config={"num_attention_heads": 16}),
            "holds no shape",
            None,
            id="weights-sized-and-no-shape-in-the-config",
        ),
        pytest.param(refused(CONFIG_PATH, 401), "is gated", None, id="nothing-read-and-a-gated-config"),
        pytest.param(
            public_repo(info=repo_files({**OVER_THE_CAP, **SHARDS}), config={"num_attention_heads": 16}),
            "holds no shape",
            None,
            id="weights-bounded-and-no-shape-in-the-config",
        ),
        pytest.param(
            public_repo(info=repo_files({"model.Q4_K_M.gguf": 5}), config={}),
            "no model.safetensors",
            None,
            id="neither",
        ),
        pytest.param(refused(INFO_PATH, 401), "no public model", None, id="no-repo"),
        # A refusal over this repo's own files: the config it read is this model's, so its shape is too.
        pytest.param(
            public_repo(info=repo_files({**OVER_THE_CAP, **SHARDS, "model.safetensors": 5})),
            "too large",
            QWEN_SHAPE,
            id="an-index-too-large",
        ),
        pytest.param(
            public_repo(info=repo_files({"model.Q4_K_M.gguf": 5})),
            "no model.safetensors",
            QWEN_SHAPE,
            id="no-safetensors",
        ),
        pytest.param(
            public_repo(info=repo_files({"model.safetensors": 5, "vision/model.safetensors": 5})),
            "other safetensors files beside",
            QWEN_SHAPE,
            id="a-second-safetensors-file-and-no-index",
        ),
        pytest.param(
            public_repo(info=repo_files({"model.safetensors": 5, "codec.pth": 5})),
            "a format the lookup does not read",
            QWEN_SHAPE,
            id="a-weight-file-in-another-format",
        ),
        pytest.param(
            indexed_repo({"model.safetensors": 5, "extra.safetensors": 5}, "model.safetensors"),
            "does not name every",
            QWEN_SHAPE,
            id="a-safetensors-file-the-index-leaves-out",
        ),
        pytest.param(
            indexed_repo({"model-00001-of-00002.safetensors": 5}, "model-00002-of-00002.safetensors"),
            "does not hold",
            QWEN_SHAPE,
            id="an-index-naming-a-file-the-repo-lacks",
        ),
        pytest.param(
            public_repo(repo_files({INDEX: 9, "model.safetensors": 5}), index={"metadata": {}}),
            "weight index",
            QWEN_SHAPE,
            id="an-index-with-no-weight-map",
        ),
        pytest.param(
            {**indexed_repo({"model.safetensors": 5}), INDEX_PATH: httpx.Response(401)},
            "is gated",
            QWEN_SHAPE,
            id="a-gated-index",
        ),
        pytest.param(
            public_repo(info=repo_files({"model.safetensors": 0})),
            "are empty",
            QWEN_SHAPE,
            id="empty-weights",
        ),
    ],
)
async def test_a_refusal_fills_in_the_shape_alone_and_only_when_it_is_this_models(routes, message, shape):
    failure = await FakeHuggingFace(routes).lookup()
    assert message in failure.problem.message
    assert failure.model_dump() == {"problem": failure.problem.model_dump(), "shape": shape}
    # The instruction asks for exactly what the refusal left blank.
    assert failure.problem.fix == (ASK_SIZE if shape else ASK_BOTH)


def test_lookup_route_sends_the_shape_a_refused_lookup_read(tmp_path, hf):
    hf.routes = public_repo(info=repo_files({"model.Q4_K_M.gguf": 5}))
    with TestClient(make(tmp_path)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "Qwen/Qwen3-8B"}, headers=BEARER)
    assert r.status_code == 502
    assert "no model.safetensors" in r.json()["problem"]["message"]
    assert r.json()["shape"] == QWEN_SHAPE


async def test_a_file_too_large_to_read_is_named_in_the_refusal():
    too_big = httpx.Response(200, content=b" " * (fit.MAX_RESPONSE_BYTES + 1))
    problem = (await FakeHuggingFace({**public_repo(), CACHED_PATH: too_big}).lookup()).problem
    assert problem.message == "The config.json of Qwen/Qwen3-8B is larger than the lookup reads"
    assert "at most 1.0 MiB" in problem.cause


BOOL_DIMS = {"num_hidden_layers": 4, "num_key_value_heads": 4, "num_attention_heads": 4, "hidden_size": 64}


@pytest.mark.parametrize(
    "config",
    [
        # true // true is 1, and an explicit num_key_value_heads keeps the booleans out of the shape.
        pytest.param({**BOOL_DIMS, "num_attention_heads": True, "hidden_size": True}, id="heads-and-hidden"),
        pytest.param({**BOOL_DIMS, "num_attention_heads": True, "hidden_size": 64}, id="heads"),
        pytest.param({**BOOL_DIMS, "num_attention_heads": 4, "hidden_size": True}, id="hidden"),
        pytest.param({**BOOL_DIMS, "num_hidden_layers": True}, id="layers"),
    ],
)
async def test_a_json_boolean_where_a_dimension_belongs_is_not_a_number(config):
    # true // true is 1 in Python, which gave a head size of 1 and a full answer for a config that
    # describes no model.
    failure = await FakeHuggingFace(public_repo(config=config)).lookup()
    assert not isinstance(failure, ModelFacts), failure
    assert "holds no shape at its top level" in failure.problem.message


async def test_a_config_without_the_model_shape_names_the_keys_it_lacks():
    problem = (await FakeHuggingFace(public_repo(config={"num_attention_heads": 16})).lookup()).problem
    assert "num_hidden_layers" in problem.cause and "head_dim, or hidden_size" in problem.cause
    assert "num_key_value_heads" not in problem.cause


VISION_SHAPE = {"num_hidden_layers": 24, "num_attention_heads": 16, "hidden_size": 1024}


@pytest.mark.parametrize(
    "config",
    [
        pytest.param({"text_config": QWEN_CONFIG}, id="in-a-sub-object"),
        pytest.param(
            {"vision_config": VISION_SHAPE, "text_config": QWEN_CONFIG, "audio_config": {"d_model": 1280}},
            id="in-two-sub-objects-and-not-a-third",
        ),
        # The sixth verifier's two repos. The only sub-object with a shape was a vision tower in one and a
        # waveform decoder in the other, the hint named it, and its fewer layers gave a KV cache three
        # times too small.
        pytest.param(
            {"text_config": {"model_type": "some-text-model"}, "vision_config": VISION_SHAPE},
            id="only-in-a-vision-tower",
        ),
        pytest.param(
            {"thinker_config": {"text_config": QWEN_CONFIG}, "code2wav_config": VISION_SHAPE},
            id="only-in-a-waveform-decoder-and-two-levels-down",
        ),
        pytest.param({"n_layer": 36, "n_head": 32, "n_embd": 4096}, id="under-an-older-name"),
    ],
)
async def test_a_shape_not_at_the_top_level_is_refused_and_no_sub_object_is_named(config):
    failure = await FakeHuggingFace(public_repo(config=config)).lookup()
    problem = failure.problem
    assert failure.shape is None
    assert problem.message == "The config.json of Qwen/Qwen3-8B holds no shape at its top level"
    assert problem.cause == (
        "The lookup reads the top level only, and found no whole number above 0 there for "
        "num_hidden_layers; num_key_value_heads or num_attention_heads; head_dim, or hidden_size and "
        "num_attention_heads"
    )
    assert problem.fix == ASK_BOTH
    said = f"{problem.message} {problem.cause} {problem.fix}"
    assert not any(key in said for key, value in config.items() if isinstance(value, dict))


# A config whose top level holds no shape and whose sub-objects each hold one: a language model, a vision
# tower and a waveform decoder. No refusal names any of them.
PARTS_CONFIG = {
    "text_config": QWEN_CONFIG,
    "vision_config": {"num_hidden_layers": 24, "num_attention_heads": 16, "hidden_size": 1024},
    "code2wav_config": {"num_hidden_layers": 8, "num_attention_heads": 16, "hidden_size": 1024},
}

# One repo for every reason the lookup refuses, keyed by the name of the reason.
REFUSALS: dict[str, dict[str, httpx.Response | Exception]] = {
    "OFF_HOST": {
        **public_repo(),
        CONFIG_PATH: httpx.Response(302, headers={"location": "https://cdn.example/config.json"}),
    },
    "USER_NAME": {
        **public_repo(),
        CONFIG_PATH: httpx.Response(302, headers={"location": "https://user:pass@huggingface.co/steal"}),
    },
    "RATE_LIMITED": refused(INFO_PATH, 429),
    "HTTP_STATUS": refused(INFO_PATH, 500),
    "TOO_LARGE": {INFO_PATH: httpx.Response(200, content=b" " * (fit.MAX_RESPONSE_BYTES + 1))},
    "UNREACHABLE": {INFO_PATH: httpx.ConnectError("Name or service not known")},
    "TIMED_OUT": {INFO_PATH: httpx.ReadTimeout("")},
    "NOT_JSON": {INFO_PATH: httpx.Response(200, content=b"<html>")},
    "REDIRECT_LOOP": {INFO_PATH: httpx.Response(307, headers={"location": INFO_PATH})},
    "ABSENT": refused(INFO_PATH, 401),
    "GATED": refused(CONFIG_PATH, 401),
    "NO_CONFIG": refused(CONFIG_PATH, 404),
    "FILE_LIST": public_repo(info={"id": "Qwen/Qwen3-8B"}),
    "LISTED_TWICE": public_repo(
        info={"siblings": [{"rfilename": "model.safetensors", "size": size} for size in (5, 1)]}
    ),
    "CONFIG_NOT_OBJECT": public_repo(config=["not", "an", "object"]),
    "ADAPTER": public_repo(info=ADAPTER_INFO, config=PARTS_CONFIG),
    "POINTER": public_repo(info=SPEECH_INFO, config={**PARTS_CONFIG, "text_model_id": "some-org/a-model"}),
    "DRAFT_KEYS": public_repo(config={**PARTS_CONFIG, "draft_vocab_size": 32_000}),
    "OTHER_FORMAT": public_repo(info=repo_files({"model.safetensors": 5, "codec.pth": 5})),
    "NO_WEIGHTS_FILE": public_repo(
        info=repo_files({f"model-0000{i}-of-00002.safetensors": 5 for i in (1, 2)})
    ),
    "NO_SAFETENSORS": public_repo(info=repo_files({"model.Q4_K_M.gguf": 5})),
    "BESIDE_WEIGHTS_FILE": public_repo(
        info=repo_files({"model.safetensors": 5, "vision/model.safetensors": 5})
    ),
    "INDEX_UNREADABLE": public_repo(repo_files({INDEX: 9, "model.safetensors": 5}), index={"metadata": {}}),
    "INDEX_NAMES_MISSING": indexed_repo(
        {"model-00001-of-00002.safetensors": 5}, "model-00002-of-00002.safetensors"
    ),
    "INDEX_LEAVES_OUT": indexed_repo({"model.safetensors": 5, "extra.safetensors": 5}, "model.safetensors"),
    "INDEX_TOO_LARGE": public_repo(info=repo_files({**OVER_THE_CAP, **SHARDS, "model.safetensors": 5})),
    "EMPTY_WEIGHTS": public_repo(info=repo_files({"model.safetensors": 0})),
    "NO_SHAPE": public_repo(config=PARTS_CONFIG),
    "NULL_KV_HEADS": public_repo(config={**NULL_KV_CONFIG, **OWN_CONFIG_CLASS}),
    "LAYERS_DIFFER": public_repo(config={**QWEN_CONFIG, "head_sizes": [256] * 12 + [64] * 24}),
    "UNKNOWN_MODEL": public_repo(config={**QWEN_CONFIG, **MADE_UP}),
    "OWN_MODEL_CODE": public_repo(
        config={**QWEN_CONFIG, **THROUGH_TRANSFORMERS, "auto_map": {"AutoModel": "modeling_x.XModel"}}
    ),
    "HEAD_DIM_ABSENT": public_repo(config={**QWEN_CONFIG, **OWN_HEAD_SIZE}),
    "HEAD_SIZE_NOT_WHOLE": public_repo(config={**QWEN_CONFIG, "hidden_size": 4100}),
}

# What the words a refusal writes for itself may never hold. Advice that is true of one repo is untrue of
# the next: 7 % of the repos with an adapter_config.json hold the whole model, and the only sub-object with
# a shape can be a vision tower or a waveform decoder.
FORBIDDEN = {
    "the kind of model the repo is": r"\bis an? (adapter|draft|whole)|not a whole model",
    "a place to read a number from": (
        r"Files tab|one level down|sub-object|\b\w+_config\b(?!\.json)|base model's|target model|\bplus\b"
    ),
    "a number to type": r"\d ?(GB|GiB)\b",
    "advice, which only the two instructions give": r"by hand|\b(enter|type|typed|check|try|add)\b",
}


def claims_about_a_server(text: str) -> list[str]:
    """The sentences that speak of a server other than as something the lookup cannot tell."""
    return [
        sentence
        for sentence in re.split(r"(?<=\.)\s+", text)
        if re.search(r"\bserver\b", sentence) and not re.search(r"cannot tell[^.]*\bserver\b", sentence)
    ]


def broken_rules(text: str) -> list[str]:
    broken = [rule for rule, phrase in FORBIDDEN.items() if re.search(phrase, text, re.IGNORECASE)]
    return [*broken, *(f"what a server loads: {sentence}" for sentence in claims_about_a_server(text))]


@pytest.mark.parametrize("reason", REFUSALS)
async def test_a_refusal_says_what_the_lookup_read_and_ends_with_one_of_two_fixed_instructions(reason):
    failure = await FakeHuggingFace(REFUSALS[reason]).lookup()
    assert isinstance(failure, LookupFailure), failure
    problem = failure.problem
    assert problem.fix == (ASK_SIZE if failure.shape else ASK_BOTH)
    assert broken_rules(f"{problem.message}. {problem.cause}") == []
    # The repo above is one that reaches this reason, and the table's own words hold nothing forbidden
    # either, whatever a repo fills them in with.
    message, cause = fit.Reason[reason].value
    assert broken_rules(re.sub(r"\{\w+\}", "...", f"{message}. {cause}")) == []
    for words, said in ((message, problem.message), (cause, problem.cause)):
        assert re.match(re.sub(r"\\\{\w+\\\}", ".+", re.escape(words)), said), said


def with_a_model_the_lookup_does_not_know(routes):
    """The same repo, its config.json naming a model outside the table where it is an object."""
    config = routes.get(CACHED_PATH)
    if not isinstance(config, httpx.Response) or not isinstance(json.loads(config.content), dict):
        return routes
    return {**routes, CACHED_PATH: httpx.Response(200, json={**json.loads(config.content), **MADE_UP})}


@pytest.mark.parametrize("reason", REFUSALS)
async def test_no_refusal_fills_in_a_shape_for_a_model_the_lookup_does_not_know(reason):
    failure = await FakeHuggingFace(with_a_model_the_lookup_does_not_know(REFUSALS[reason])).lookup()
    assert isinstance(failure, LookupFailure), failure
    assert failure.shape is None
    assert failure.problem.fix == ASK_BOTH


async def test_the_lookup_fills_in_nothing_at_all_for_a_model_it_does_not_know():
    failure = await FakeHuggingFace(with_a_model_the_lookup_does_not_know(public_repo())).lookup()
    assert failure.model_dump() == {"problem": failure.problem.model_dump(), "shape": None}


def test_every_reason_the_lookup_refuses_for_is_walked():
    assert set(REFUSALS) == {reason.name for reason in fit.Reason}


@pytest.mark.parametrize(
    "location",
    ["https://cdn.example/config.json", "http://huggingface.co/x", "https://huggingface.co.example/x"],
)
async def test_lookup_never_follows_a_redirect_off_huggingface_co(location):
    hf = FakeHuggingFace({**public_repo(), CONFIG_PATH: httpx.Response(302, headers={"location": location})})
    problem = (await hf.lookup()).problem
    assert "another host" in problem.message
    assert set(hf.hosts) == {"https://huggingface.co"}


@pytest.mark.parametrize(
    "location",
    [
        "https://user:pass@huggingface.co/steal",
        "https://evil.example%5C@huggingface.co/steal",
        "//user@huggingface.co/steal",
    ],
)
async def test_lookup_never_follows_a_redirect_whose_url_carries_a_user_name(location):
    # httpx reads the user info out of the URL and sends Authorization: Basic with it. The host is right,
    # so the off-host check does not see this one.
    hf = FakeHuggingFace({**public_repo(), CONFIG_PATH: httpx.Response(302, headers={"location": location})})
    problem = (await hf.lookup()).problem
    assert problem.message == "Hugging Face redirected the lookup to a URL carrying a user name"
    assert hf.credentials == set()
    assert "/steal" not in hf.paths


async def test_a_lookup_sends_no_cookie_an_earlier_answer_set():
    cookie = httpx.Response(200, json=QWEN_CONFIG, headers={"set-cookie": "session=abc; Path=/"})
    hf = FakeHuggingFace({**public_repo(), CACHED_PATH: cookie})
    repo = parse_repo_id("Qwen/Qwen3-8B")
    assert repo is not None
    async with httpx.AsyncClient(transport=httpx.MockTransport(hf.handle)) as client:
        for _ in range(3):
            await fetch_facts(client, repo)
    assert hf.credentials == set()
    assert len(hf.paths) == 9


async def test_lookup_gives_up_on_a_redirect_loop():
    hf = FakeHuggingFace({INFO_PATH: httpx.Response(307, headers={"location": INFO_PATH})})
    assert "kept redirecting" in (await hf.lookup()).problem.message
    assert len(hf.hosts) == fit.MAX_REDIRECTS + 1


@pytest.mark.parametrize(
    "raw", ["Qwen3-8B", "a/b/c", "../etc/passwd", "a/..", "a/b?x=1", "a/b#c", "-a/b", "a /b", "a/b%2F", ""]
)
def test_only_owner_slash_name_is_a_repo_id(raw):
    assert parse_repo_id(raw) is None


def test_a_repo_id_keeps_its_spelling():
    assert parse_repo_id(" google-bert/bert-base_uncased.v2 ") == "google-bert/bert-base_uncased.v2"


# -- routes ---------------------------------------------------------------------------------------------


def make(tmp_path: Path, **cfg) -> FastAPI:
    return create_app(
        ConsoleConfig(token=TOKEN, agent_token="a", web_dist=tmp_path / "no-dist", **cfg), tmp_path / "data"
    )


@pytest.fixture
def hf(monkeypatch):
    fake = FakeHuggingFace(public_repo())
    real = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(fake.handle), **kw)
    )
    return fake


class _Src(NodeSource):
    async def session(self) -> None:
        raise NotImplementedError


def body(**over):
    return {"facts": json.loads(QWEN.model_dump_json()), "context_tokens": 32768, "kv_dtype": "bf16"} | over


def test_the_fit_routes_need_a_signed_in_user(tmp_path, hf):
    with TestClient(make(tmp_path)) as c:
        assert c.get("/api/v1/fit/lookup?repo=Qwen/Qwen3-8B").status_code == 401
        assert c.post("/api/v1/fit/estimate", json=body()).status_code == 401
        wrong = {"Authorization": "Bearer wrong"}
        assert c.post("/api/v1/fit/estimate", json=body(), headers=wrong).status_code == 401
        cross_site = {**BEARER, "Origin": "http://elsewhere.example"}
        assert c.post("/api/v1/fit/estimate", json=body(), headers=cross_site).status_code == 403
    assert hf.hosts == []


def test_estimate_route_gives_the_range_and_a_verdict_per_node(tmp_path):
    app = make(tmp_path)
    with TestClient(app) as c:
        cluster = app.state.cluster
        for node_id, available in (("roomy", 60 * GIB), ("snug", 27 * GIB), ("full", 8 * GIB)):
            info, sample = gb10(available)
            src = _Src(node_id, "http://127.0.0.1:1", cluster)
            cluster.add_source(src)
            src.got_hello(info)
            src.got_sample(sample.model_copy(update={"ts": time.time()}))
        cluster.add_source(_Src("silent", "http://127.0.0.1:2", cluster))
        r = c.post("/api/v1/fit/estimate", json=body(), headers=BEARER)
    assert r.status_code == 200
    got = r.json()
    assert got["estimate"] == json.loads(estimate(QWEN, 32768, "bf16").model_dump_json())
    assert [(n["node_id"], n["verdict"]) for n in got["nodes"]] == [
        ("roomy", "fits"),
        ("snug", "tight"),
        ("full", "no"),
        ("silent", "unknown"),
    ]
    assert got["nodes"][0]["budget"] == {
        "kind": "unified",
        "bytes": 56 * GIB,
        "available": 60 * GIB,
        "headroom": 4 * GIB,
        "gpu_vendor": "nvidia",
    }
    assert got["nodes"][3]["budget"] == {
        "kind": "unknown",
        "reason": "The node is connecting, so its free memory is not known",
    }


def test_estimate_route_refuses_facts_it_cannot_size(tmp_path):
    with TestClient(make(tmp_path)) as c:
        for bad in (
            body(kv_dtype="q4_0"),
            body(context_tokens=0),
            body(facts={**body()["facts"], "weights_bytes": 0}),
            body(facts={**body()["facts"], "num_layers": 0}),
            body(facts={**body()["facts"], "weights_bytes": True}),
            body(context_tokens=True),
            body(streams=0),
            body(streams=33),
            body(streams=2.5),
            body(streams=False),
            body(streams="8"),
        ):
            r = c.post("/api/v1/fit/estimate", json=bad, headers=BEARER)
            assert r.status_code == 422, bad
            assert r.json()["problem"]["message"] == "Invalid request"


def test_streams_increase_kv_cost_and_can_change_a_nodes_fit_verdict(tmp_path, hf):
    app = make(tmp_path)
    with TestClient(app) as c:
        cluster = app.state.cluster
        info, sample = gb10(60 * GIB)
        src = _Src("test", "http://127.0.0.1:1", cluster)
        cluster.add_source(src)
        src.got_hello(info)
        src.got_sample(sample.model_copy(update={"ts": time.time()}))

        def post(**fields):
            r = c.post("/api/v1/fit/estimate", json=body(**fields), headers=BEARER)
            assert r.status_code == 200
            return r.json()

        default = post()
        assert default == post(streams=1)
        assert default["nodes"][0]["verdict"] == "fits"
        eight = post(streams=8)
        assert eight["estimate"]["kv_bytes"] == 36 * GIB
        assert eight["nodes"][0]["verdict"] == "no"
        assert post(streams=32)["estimate"]["kv_bytes"] == 144 * GIB
        assert post(streams=8, kv_dtype="fp8")["nodes"][0]["verdict"] == "fits"
        assert hf.hosts == []


def test_lookup_route_returns_the_facts(tmp_path, hf):
    with TestClient(make(tmp_path)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "Qwen/Qwen3-8B"}, headers=BEARER)
    assert r.status_code == 200
    assert ModelFacts.model_validate(r.json()) == QWEN.model_copy(
        update={"repo": "Qwen/Qwen3-8B", **QWEN_LOOKED_UP}
    )
    assert len(hf.hosts) == 3 and hf.credentials == set()


def test_lookup_route_reports_a_missing_repo_as_a_problem(tmp_path, hf):
    hf.routes = refused(INFO_PATH, 401)
    with TestClient(make(tmp_path)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "Qwen/Qwen3-8B"}, headers=BEARER)
    assert r.status_code == 502
    assert "by hand" in r.json()["problem"]["fix"]


def test_lookup_route_makes_no_outbound_call_for_a_bad_repo_id_or_when_turned_off(tmp_path, hf):
    with TestClient(make(tmp_path)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "../../etc/passwd"}, headers=BEARER)
        assert r.status_code == 422 and "by hand" in r.json()["problem"]["fix"]
        # Hugging Face answers to gpt2, so the answer is about the form the lookup takes, not about the id.
        problem = c.get("/api/v1/fit/lookup", params={"repo": "gpt2"}, headers=BEARER).json()["problem"]
        assert problem["message"] == "The lookup takes a repo id of the form owner/name"
        assert problem["cause"].endswith(
            "The text typed does not have that form, and nothing was asked of Hugging Face"
        )
        assert "not a" not in f"{problem['message']} {problem['cause']} {problem['fix']}"
    with TestClient(make(tmp_path / "off", hf_lookup=False)) as c:
        r = c.get("/api/v1/fit/lookup", params={"repo": "Qwen/Qwen3-8B"}, headers=BEARER)
        assert r.status_code == 403 and "by hand" in r.json()["problem"]["fix"]
        assert c.post("/api/v1/fit/estimate", json=body(), headers=BEARER).status_code == 200
    assert hf.hosts == []
