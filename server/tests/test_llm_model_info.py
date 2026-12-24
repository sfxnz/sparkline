"""The inference payload uses the serving window for the exact requested ID only."""

import pytest

from sparkline.bench.payloads import llm_common

BASE = "http://127.0.0.1:8000"


@pytest.mark.parametrize(
    ("wanted", "expected"),
    [
        ("", ("small", "llamacpp", 4096)),
        ("large", ("large", "vllm", 32768)),
        ("alias", ("alias", "gateway", None)),
        ("duplicate", ("duplicate", "gateway", None)),
    ],
)
def test_endpoint_model_info_matches_by_id_in_one_request(monkeypatch, wanted, expected):
    data = [
        {"id": "small", "owned_by": "llamacpp", "meta": {"n_ctx": 4096, "n_ctx_train": 32768}},
        {"id": "large", "owned_by": "vllm", "max_model_len": 32768, "context_length": 65536},
        {"id": "duplicate", "max_model_len": 8192},
        {"id": "duplicate", "max_model_len": 2048},
    ]
    calls = []

    def get(base, path):
        calls.append((base, path))
        return {"data": data}, {"server": "gateway/0.1"}

    monkeypatch.setattr(llm_common, "get_json", get)
    assert llm_common.endpoint_model_info(BASE, wanted, log_it=False) == expected
    assert calls == [(BASE, "/v1/models")]
    assert llm_common.endpoint_model(BASE, wanted, log_it=False) == expected[:2]
    assert calls == [(BASE, "/v1/models")] * 2


@pytest.mark.parametrize(
    "entry",
    [
        {},
        {"meta": {"n_ctx_train": 32768}},
        {"context_length": 8192},
        {"max_model_len": True},
        {"max_model_len": "4096"},
        {"max_model_len": 0},
        {"max_model_len": 8192, "meta": {"n_ctx": 16384}},
        {"meta": {"n_ctx": -1}},
        {"meta": {"n_ctx": 4.1}},
        {"meta": {"n_ctx": 2**53}},
        {"meta": ["n_ctx", 4096]},
    ],
)
def test_missing_or_ambiguous_served_window_is_unknown(entry):
    assert llm_common.served_context_tokens(entry) is None
