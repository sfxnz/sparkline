"""End-to-end tests for llm-decode and llm-prefill payloads, specs, and demo integration."""

from __future__ import annotations

import http.server
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from sparkline.agent.bench.specs import REGISTRY, LlmDecodeParams, LlmPrefillParams, bench_params
from sparkline.console.app import create_app
from sparkline.console.config import ConsoleConfig

PAYLOADS = Path(__file__).resolve().parents[1] / "sparkline" / "bench" / "payloads"


class _FakeServer:
    """Thread-safe loopback fake OpenAI + Prometheus server for deterministic payload testing."""

    def __init__(
        self,
        *,
        model: str = "org/demo-model",
        max_model_len: int | None = 32768,
        warmup_delay_s: float = 0.0,
        cache_hit_contexts: set[int] | None = None,
        server_prompt_ms: float | None = None,
        vllm_metrics_prefill_s: float | None = None,
        spec_accepted_per_req: float = 0.0,
        spec_drafts_per_req: float = 0.0,
        reject_thinking: bool = False,
    ) -> None:
        self.model = model
        self.max_model_len = max_model_len
        self.warmup_delay_s = warmup_delay_s
        self.cache_hit_contexts = cache_hit_contexts or set()
        self.server_prompt_ms = server_prompt_ms
        self.vllm_metrics_prefill_s = vllm_metrics_prefill_s
        self.spec_accepted_per_req = spec_accepted_per_req
        self.spec_drafts_per_req = spec_drafts_per_req
        self.reject_thinking = reject_thinking
        self.lock = threading.Lock()
        self.prompts: list[str] = []
        self.bodies: list[dict[str, Any]] = []
        self.req_count = 0
        self.spec_accepted_total = 100.0
        self.spec_drafts_total = 100.0
        self.prefill_sum = 0.0
        self.prefill_count = 0.0
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                if self.path == "/v1/models":
                    entry: dict[str, Any] = {"id": parent.model, "owned_by": "vllm"}
                    if parent.max_model_len is not None:
                        entry["max_model_len"] = parent.max_model_len
                    raw = json.dumps({"data": [entry]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path == "/metrics":
                    with parent.lock:
                        lines = []
                        if parent.spec_drafts_per_req > 0:
                            lines.append(
                                f'vllm:spec_decode_num_accepted_tokens_total{{model="{parent.model}"}} '
                                f"{parent.spec_accepted_total}"
                            )
                            lines.append(
                                f'vllm:spec_decode_num_drafts_total{{model="{parent.model}"}} '
                                f"{parent.spec_drafts_total}"
                            )
                        if parent.vllm_metrics_prefill_s is not None:
                            lines.append(
                                f'vllm:request_prefill_time_seconds_sum{{model="{parent.model}"}} '
                                f"{parent.prefill_sum}"
                            )
                            lines.append(
                                f'vllm:request_prefill_time_seconds_count{{model="{parent.model}"}} '
                                f"{parent.prefill_count}"
                            )
                    raw = ("\n".join(lines) + "\n").encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length))
                msgs = body.get("messages") or []
                prompt = msgs[0]["content"] if msgs else body.get("prompt", "")
                max_tok = int(body.get("max_tokens") or 16)
                with parent.lock:
                    idx = parent.req_count
                    parent.req_count += 1
                    parent.prompts.append(prompt)
                    parent.bodies.append(body)
                    parent.spec_accepted_total += parent.spec_accepted_per_req
                    parent.spec_drafts_total += parent.spec_drafts_per_req
                    if parent.vllm_metrics_prefill_s is not None:
                        parent.prefill_sum += parent.vllm_metrics_prefill_s
                        parent.prefill_count += 1.0

                if parent.reject_thinking and "chat_template_kwargs" in body:
                    err = json.dumps({"error": {"message": "chat_template_kwargs unsupported"}}).encode()
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err)))
                    self.end_headers()
                    self.wfile.write(err)
                    return

                if idx == 0 and parent.warmup_delay_s > 0:
                    time.sleep(parent.warmup_delay_s)
                else:
                    time.sleep(0.015)

                p_tokens = max(16, int(len(prompt.split()) * 1.25))
                cached = 0
                for thresh in parent.cache_hit_contexts:
                    if abs(p_tokens - thresh) <= thresh * 0.25:
                        cached = p_tokens // 2
                        break

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()

                n_chunks = min(max_tok, 6)
                for k in range(1, n_chunks + 1):
                    if k > 1:
                        time.sleep(0.008)
                    ev: dict[str, Any] = {
                        "model": parent.model,
                        "choices": [
                            {
                                "delta": {"content": f"tok{k} "},
                                "finish_reason": "stop" if k == n_chunks else None,
                            }
                        ],
                    }
                    self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                    self.wfile.flush()

                usage_ev: dict[str, Any] = {
                    "model": parent.model,
                    "choices": [],
                    "usage": {
                        "prompt_tokens": p_tokens,
                        "completion_tokens": max_tok if n_chunks >= 2 else n_chunks,
                        "prompt_tokens_details": {"cached_tokens": cached},
                    },
                }
                if parent.server_prompt_ms is not None:
                    usage_ev["timings"] = {"prompt_ms": parent.server_prompt_ms}
                self.wfile.write(f"data: {json.dumps(usage_ev)}\n\n".encode())
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self) -> _FakeServer:
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def _run_payload(script: str, args: list[str]) -> list[dict[str, Any]]:
    proc = subprocess.run(
        [sys.executable, "-u", str(PAYLOADS / script), "--json", *args],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def test_llm_decode_payload_warmup_distinct_prompts_and_spec_acceptance():
    with _FakeServer(warmup_delay_s=0.18, spec_accepted_per_req=15.0, spec_drafts_per_req=10.0) as srv:
        msgs = _run_payload(
            "llm_decode.py",
            [
                "--base-url",
                srv.url,
                "--levels",
                "1,2",
                "--max-tokens",
                "48",
                "--temperature",
                "0.7",
                "--warmup",
            ],
        )
        # 1 warmup + 1 (x1) + 2 (x2) = 4 total requests, all distinct prose prompts
        assert len(srv.prompts) == 4
        assert len(set(srv.prompts)) == 4

    details = [m["detail"]["decode"] for m in msgs if "detail" in m and "decode" in m["detail"]]
    assert details
    final = details[-1]
    assert final["model"] == "org/demo-model"
    assert final["engine"] == "vllm"
    assert final["prompt_type"] == "prose"
    assert final["temperature"] == 0.7
    assert final["thinking"] is True
    assert final["warmup_done"] is True
    assert final["exposure"] == "Loopback"
    assert [r["level"] for r in final["levels"]] == [1, 2]
    # Warmup spike (180 ms) was discarded, so timed x1 TTFT stays well below 120 ms.
    assert final["levels"][0]["ttft_ms"] < 120.0
    for row in final["levels"]:
        assert row["streams_ok"] == row["streams_total"] == row["level"]
        assert row["aggregate_tok_s"] > 0 and row["stream_tok_s"] > 0
        assert row["completion_tokens_source"] == "usage"
        # 1 + 15/10 = 2.50 accepted tokens per draft step
        assert row["spec_acceptance"] == 2.5
    # Progressive live snapshots were emitted
    live_decodes = [m["live"]["decode"] for m in msgs if "live" in m and "decode" in m["live"]]
    assert live_decodes
    results = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert {
        "agg_decode_tok_s",
        "stream_decode_tok_s",
        "ttft_ms",
        "decode_c1_agg_tok_s",
        "decode_c2_agg_tok_s",
    } <= set(results)


def test_llm_prefill_payload_capping_cache_exclusion_and_server_timing():
    # max_model_len=16384 caps 32k..256k; 8k simulates a prefix cache hit and must be excluded.
    with _FakeServer(max_model_len=16384, cache_hit_contexts={8192}, server_prompt_ms=800.0) as srv:
        msgs = _run_payload(
            "llm_prefill.py",
            [
                "--base-url",
                srv.url,
                "--contexts",
                "4k,8k,16k,32k,64k",
                "--max-tokens",
                "1",
                "--warmup",
                "--cap-to-model-len",
            ],
        )
        # All prompts must be unique (salted).
        assert len(set(srv.prompts)) == len(srv.prompts)

    details = [m["detail"]["prefill"] for m in msgs if "detail" in m and "prefill" in m["detail"]]
    assert details
    final = details[-1]
    assert final["max_model_len"] == 16384
    assert final["skipped_contexts"] == ["32k", "64k"]
    assert final["warmup_done"] is True
    assert final["overhead_ms"] is not None and final["overhead_ms"] > 0
    assert final["timing_source"] == "server"
    by_ctx = {r["context"]: r for r in final["levels"]}
    assert list(by_ctx) == ["4k", "8k", "16k"]
    assert by_ctx["4k"]["ok"] and not by_ctx["4k"]["cache_hit"] and by_ctx["4k"]["prefill_tok_s"] > 0
    assert by_ctx["8k"]["cache_hit"] is True and by_ctx["8k"]["cached_tokens"] > 0
    assert by_ctx["8k"]["prefill_tok_s"] is None
    assert by_ctx["16k"]["ok"] and not by_ctx["16k"]["cache_hit"] and by_ctx["16k"]["prefill_tok_s"] > 0
    results = {m["result"]["metric"]: m["result"] for m in msgs if "result" in m}
    assert "prefill_4k_tok_s" in results and "prefill_16k_tok_s" in results
    assert "prefill_8k_tok_s" not in results  # cache hit excluded from results


def test_llm_prefill_payload_overhead_adjusted_fallback():
    with _FakeServer(max_model_len=None, server_prompt_ms=None, vllm_metrics_prefill_s=None) as srv:
        msgs = _run_payload(
            "llm_prefill.py",
            ["--base-url", srv.url, "--contexts", "4k", "--max-tokens", "1", "--warmup"],
        )
    final = [m["detail"]["prefill"] for m in msgs if "detail" in m and "prefill" in m["detail"]][-1]
    assert final["timing_source"] == "overhead_adjusted"
    row = final["levels"][0]
    assert (
        row["ok"]
        and not row["cache_hit"]
        and row["prefill_tok_s"] > 0
        and row["timing_source"] == "overhead_adjusted"
    )


def test_llm_decode_payload_rejects_greedy_and_out_of_range_temperature():
    for bad_temp in ("0", "0.69", "1.01"):
        proc = subprocess.run(
            [
                sys.executable,
                "-u",
                str(PAYLOADS / "llm_decode.py"),
                "--json",
                "--base-url",
                "http://127.0.0.1:1",
                "--temperature",
                bad_temp,
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert proc.returncode != 0
        assert "Invalid temperature" in proc.stdout


def test_llm_decode_payload_rejects_no_thinking_flag():
    proc = subprocess.run(
        [
            sys.executable,
            "-u",
            str(PAYLOADS / "llm_decode.py"),
            "--json",
            "--base-url",
            "http://127.0.0.1:1",
            "--no-thinking",
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 2
    assert "unrecognized arguments: --no-thinking" in proc.stderr


@pytest.mark.parametrize("with_warmup", [True, False])
def test_llm_decode_payload_fails_closed_when_thinking_rejected_400(with_warmup: bool):
    with _FakeServer(reject_thinking=True) as srv:
        args = [
            sys.executable,
            "-u",
            str(PAYLOADS / "llm_decode.py"),
            "--json",
            "--base-url",
            srv.url,
            "--levels",
            "1",
            "--max-tokens",
            "32",
        ]
        if with_warmup:
            args.append("--warmup")
        proc = subprocess.run(args, capture_output=True, text=True, timeout=15, check=False)
        assert proc.returncode != 0
        # Never retries without chat_template_kwargs.
        assert len(srv.bodies) == 1
        assert srv.bodies[0].get("chat_template_kwargs") == {"enable_thinking": True, "thinking": True}
        assert "HTTP 400" in proc.stdout


def test_specs_sort_and_validate_decode_and_prefill_params():
    d = LlmDecodeParams(levels=["4", "1", "2"])
    assert d.levels == ["1", "2", "4"]
    assert d.temperature == 0.7
    assert d.thinking is True
    assert LlmDecodeParams(temperature=1.0, thinking=True).temperature == 1.0
    # thinking is fixed to True and omitted from user-editable BenchSpec params.
    param_names = {prm.name for prm in bench_params(LlmDecodeParams)}
    assert "thinking" not in param_names and "prompt_type" not in param_names
    for bad in (
        {"temperature": 0},
        {"temperature": 0.69},
        {"temperature": 1.01},
        {"prompt_type": "code"},
        {"thinking": False},
    ):
        with pytest.raises(ValidationError):
            LlmDecodeParams(**bad)
    p = LlmPrefillParams(contexts=["64k", "4k", "16k"])
    assert p.contexts == ["4k", "16k", "64k"]
    assert "llm-decode" in REGISTRY and "llm-prefill" in REGISTRY


def test_demo_seeded_runs_include_decode_prefill_and_telemetry_trust(tmp_path):
    cfg = ConsoleConfig(web_dist=tmp_path / "missing")
    with TestClient(create_app(cfg, tmp_path / "data", demo=True)) as c:
        runs = c.get("/api/v1/bench/runs?limit=50").json()
        by_id = {r["bench_id"]: r for r in runs}
        assert "llm-decode" in by_id and "llm-prefill" in by_id
        for bid, key in (("llm-decode", "decode"), ("llm-prefill", "prefill")):
            full = c.get(f"/api/v1/bench/runs/{by_id[bid]['id']}").json()
            assert full["status"] == "succeeded"
            det = full["node_states"]["spark1"]["detail"][key]
            if bid == "llm-decode":
                assert det["prompt_type"] == "prose"
                assert det["temperature"] == 0.7
                assert det["thinking"] is True
            trust = full["metadata"]["telemetry_trust"]
            assert trust["cluster_label"] and trust["samples"] > 0
            assert trust["peak_gpu_temp_c"] is not None and trust["peak_gpu_power_w"] is not None
