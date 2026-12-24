"""LLM prefill benchmark against an OpenAI-compatible endpoint (host Python, stdlib only).

Runs an unmeasured warmup request and a tiny overhead probe, then measures prefill throughput across a
context-length ladder (4k, 8k, 16k, 32k, 64k, 128k, 256k, capped to the served max_model_len when known).
Every point uses a unique salted high-entropy prompt so prefix caching cannot inflate throughput; any
response reporting cached_tokens > 0 is flagged as a cache hit and excluded from prefill tok/s. Uses
server-reported prompt timing when exposed (llama.cpp timings.prompt_ms, usage.prompt_time, or isolated
vLLM /metrics prefill time delta), otherwise tokens / (TTFT - base_request_overhead).
"""

from __future__ import annotations

import argparse
import contextlib
import http.client
import ipaddress
import json
import random
import statistics
import time
import uuid
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from benchlib import detail, fail, live, log, on_sigterm, progress, result

if TYPE_CHECKING:
    from sparkline.bench.payloads.llm_common import (
        STOP,
        connect,
        endpoint_model_info,
        http_error,
        read_bounded_line,
        register_socket,
        shutdown_open_sockets,
        unregister_socket,
    )
    from sparkline.bench.payloads.llm_inference import ms, rnd
else:
    try:
        from llm_common import (
            STOP,
            connect,
            endpoint_model_info,
            http_error,
            read_bounded_line,
            register_socket,
            shutdown_open_sockets,
            unregister_socket,
        )
        from llm_inference import ms, rnd
    except ImportError:
        from sparkline.bench.payloads.llm_common import (
            STOP,
            connect,
            endpoint_model_info,
            http_error,
            read_bounded_line,
            register_socket,
            shutdown_open_sockets,
            unregister_socket,
        )
        from sparkline.bench.payloads.llm_inference import ms, rnd

CONTEXT_TOKENS: dict[str, int] = {
    "4k": 4096,
    "8k": 8192,
    "16k": 16384,
    "32k": 32768,
    "64k": 65536,
    "128k": 131072,
    "256k": 262144,
}
CONTEXT_ORDER = tuple(CONTEXT_TOKENS)
METRICS_MAX = 8 * 2**20
DEFAULT_TIMEOUT_S = 300.0

# Diverse vocabulary for high-entropy non-repeating prompts (no repeated sentence loops).
_VOCAB = (
    "harbor",
    "compass",
    "granite",
    "turbine",
    "lantern",
    "meridian",
    "quartz",
    "copper",
    "estuary",
    "tundra",
    "archipelago",
    "timber",
    "basalt",
    "veranda",
    "monsoon",
    "sextant",
    "cypress",
    "foundry",
    "galleon",
    "terrace",
    "fjord",
    "solstice",
    "pendulum",
    "almanac",
    "canyon",
    "bellows",
    "orchard",
    "spire",
    "caliper",
    "meadow",
    "lattice",
    "prism",
    "glacier",
    "kiln",
    "delta",
    "parapet",
    "citadel",
    "barometer",
    "trellis",
    "rivulet",
    "cobalt",
    "slate",
    "cedar",
    "beacon",
    "trestle",
    "anvil",
    "quarry",
    "basin",
    "plinth",
    "ridge",
    "vector",
    "matrix",
    "kernel",
    "channel",
    "register",
    "pipeline",
    "buffer",
    "packet",
    "router",
    "socket",
    "thread",
    "scheduler",
    "segment",
    "counter",
    "snapshot",
    "archive",
    "index",
    "ledger",
    "broker",
    "cipher",
    "encoder",
    "decoder",
    "cluster",
    "module",
    "circuit",
    "sensor",
    "voltage",
    "thermal",
    "frequency",
    "bandwidth",
    "latency",
    "throughput",
    "memory",
    "storage",
    "network",
    "protocol",
    "framing",
    "checksum",
    "payload",
    "stream",
    "parser",
    "lexer",
    "grammar",
    "ast",
    "token",
    "offset",
    "stride",
    "window",
    "sample",
    "metric",
    "observe",
    "measure",
    "calibrate",
    "compare",
    "verify",
    "inspect",
    "collect",
    "dispatch",
    "transform",
    "evaluate",
    "compute",
    "balance",
    "align",
    "compact",
    "rotate",
    "resolve",
    "publish",
    "archive",
    "restore",
    "validate",
    "navigate",
    "survey",
    "draft",
    "forge",
    "assemble",
    "refine",
    "chart",
    "record",
    "sketch",
    "encode",
    "steady",
    "crisp",
    "quiet",
    "dense",
    "sparse",
    "narrow",
    "broad",
    "swift",
    "linear",
    "cyclic",
    "amber",
    "silver",
    "ochre",
    "indigo",
    "crimson",
    "emerald",
    "vermilion",
    "cerulean",
    "ivory",
    "obsidian",
    "north",
    "south",
    "east",
    "west",
    "zenith",
    "nadir",
    "horizon",
    "summit",
    "valley",
    "plateau",
    "minute",
    "second",
    "quarter",
    "century",
    "epoch",
    "season",
    "autumn",
    "winter",
    "spring",
    "summer",
    "river",
    "ocean",
    "stream",
    "lagoon",
    "marsh",
    "glade",
    "thicket",
    "prairie",
    "steppe",
    "savanna",
    "bridge",
    "tunnel",
    "viaduct",
    "causeway",
    "pier",
    "wharf",
    "dock",
    "canal",
    "lock",
    "weir",
    "column",
    "beam",
    "truss",
    "arch",
    "vault",
    "dome",
    "gable",
    "eave",
    "lintel",
    "keystone",
    "oxygen",
    "carbon",
    "silicon",
    "helium",
    "argon",
    "neon",
    "boron",
    "lithium",
    "nickel",
    "titanium",
    "photon",
    "proton",
    "neutron",
    "plasma",
    "crystal",
    "polymer",
    "ceramic",
    "alloy",
    "fiber",
    "resin",
    "orbit",
    "nebula",
    "comet",
    "eclipse",
    "corona",
    "apogee",
    "perigee",
    "parallax",
    "azimuth",
    "altitude",
    "journal",
    "chronicle",
    "atlas",
    "lexicon",
    "folio",
    "manuscript",
    "ledger",
    "treatise",
    "manual",
    "report",
    "canvas",
    "palette",
    "chisel",
    "lathe",
    "loom",
    "spindle",
    "shuttle",
    "press",
    "roller",
    "sieve",
)


def _endpoint_meta(base: str) -> tuple[int, str]:
    u = urlsplit(base)
    port = u.port or (443 if u.scheme == "https" else 80)
    host = (u.hostname or "").strip()
    if host == "localhost":
        return port, "Loopback"
    try:
        exposure = "Loopback" if ipaddress.ip_address(host).is_loopback else "LAN"
    except ValueError:
        exposure = "LAN"
    return port, exposure


def build_salted_prompt(target_tokens: int, words_per_token: float, salt: str) -> str:
    """Build a unique high-entropy prompt sized to approximately target_tokens."""
    rng = random.Random(salt)
    n_words = max(8, int(round(target_tokens * words_per_token)) - 14)
    vocab = _VOCAB
    vlen = len(vocab)
    parts: list[str] = [f"Unique benchmark nonce {salt}. Summarize the following field log in one word:"]
    chunk_size = 18
    idx = 0
    while idx < n_words:
        take = min(chunk_size, n_words - idx)
        words = [vocab[rng.randrange(vlen)] for _ in range(take)]
        # Inject unique numeric markers every ~2 lines so blocks never repeat.
        if (idx // chunk_size) % 2 == 0 and take >= 4:
            words[take // 2] = f"{rng.randrange(1000, 9999)}"
        parts.append(" ".join(words) + ".")
        idx += take
    return "\n".join(parts)


def read_vllm_prefill_counter(base: str) -> tuple[float, float] | None:
    """Return (sum_seconds, count) for vllm:request_prefill_time_seconds from /metrics, else None."""
    conn, prefix = connect(base, 2)
    try:
        conn.request("GET", prefix + "/metrics")
        r = conn.getresponse()
        body = r.read(METRICS_MAX)
        if r.status != 200:
            return None
    except (OSError, http.client.HTTPException):
        return None
    finally:
        conn.close()
    total_s = total_c = 0.0
    seen_s = seen_c = False
    for line in body.decode("utf-8", "replace").splitlines():
        if not line or line.startswith("#"):
            continue
        name = line.split("{", 1)[0].split(" ", 1)[0]
        if name not in ("vllm:request_prefill_time_seconds_sum", "vllm:request_prefill_time_seconds_count"):
            continue
        rest = line[line.rindex("}") + 1 :] if "}" in line else line[len(name) :]
        with contextlib.suppress(ValueError, IndexError):
            val = float(rest.split()[0])
            if name.endswith("_sum"):
                total_s += val
                seen_s = True
            else:
                total_c += val
                seen_c = True
    return (total_s, total_c) if seen_s and seen_c else None


def _extract_cached_tokens(msg: dict[str, Any]) -> int | None:
    usage = msg.get("usage")
    if isinstance(usage, dict):
        details = usage.get("prompt_tokens_details")
        if isinstance(details, dict):
            c = details.get("cached_tokens")
            if type(c) is int and c >= 0:
                return c
        c2 = usage.get("prompt_cache_hit_tokens")
        if type(c2) is int and c2 >= 0:
            return c2
    timings = msg.get("timings")
    if isinstance(timings, dict):
        c3 = timings.get("cache_n")
        if type(c3) is int and c3 >= 0:
            return c3
    return None


def _extract_server_prompt_s(msg: dict[str, Any]) -> float | None:
    timings = msg.get("timings")
    if isinstance(timings, dict):
        pm = timings.get("prompt_ms")
        if isinstance(pm, (int, float)) and not isinstance(pm, bool) and pm > 0:
            return float(pm) / 1000.0
    for container in (msg.get("usage"), msg.get("time_info")):
        if isinstance(container, dict):
            pt = container.get("prompt_time")
            if isinstance(pt, (int, float)) and not isinstance(pt, bool) and pt > 0:
                return float(pt)
    return None


def _prefill_request(base: str, model: str, prompt: str, max_tokens: int, timeout_s: float) -> dict[str, Any]:
    body_obj: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": 0,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    body = json.dumps(body_obj).encode("ascii")
    conn, prefix = connect(base, timeout_s)
    headers = {"Content-Type": "application/json", "Content-Length": str(len(body))}
    out: dict[str, Any] = {
        "ttft": None,
        "prompt_tokens": None,
        "cached_tokens": 0,
        "server_prompt_s": None,
        "error": None,
    }
    sock = None
    t0 = time.perf_counter()
    try:
        conn.connect()
        sock = conn.sock
        if not register_socket(sock):
            out["error"] = "cancelled"
            return out
        conn.request("POST", prefix + "/v1/chat/completions", body, headers)
        r = conn.getresponse()
        if r.status != 200:
            out["error"] = http_error(r.status, r.read(4096))
            return out
        while True:
            line = read_bounded_line(r)
            if not line:
                break
            line = line.strip()
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                break
            msg = json.loads(data)
            if not isinstance(msg, dict):
                continue
            if msg.get("error") is not None or msg.get("object") == "error":
                out["error"] = "The model server reported a streaming error"
                break
            for ch in msg.get("choices") or []:
                if not isinstance(ch, dict):
                    continue
                if ch.get("finish_reason") == "error":
                    out["error"] = "The model server ended the completion with an error"
                    return out
                raw_delta = ch.get("delta")
                d: dict[str, Any] = raw_delta if isinstance(raw_delta, dict) else {}
                content = (
                    d.get("content") or d.get("reasoning_content") or d.get("reasoning") or ch.get("text")
                )
                if isinstance(content, str) and content and out["ttft"] is None:
                    out["ttft"] = time.perf_counter() - t0
            usage = msg.get("usage")
            if isinstance(usage, dict):
                pt = usage.get("prompt_tokens")
                if type(pt) is int and 0 < pt < 2**53:
                    out["prompt_tokens"] = pt
            cached = _extract_cached_tokens(msg)
            if cached is not None:
                out["cached_tokens"] = max(int(out["cached_tokens"]), cached)
            sp = _extract_server_prompt_s(msg)
            if sp is not None:
                out["server_prompt_s"] = sp
        if out["ttft"] is None and out["error"] is None:
            # Some servers finish 1-token completions with an empty delta; fall back to total latency.
            out["ttft"] = time.perf_counter() - t0
    except (OSError, ValueError, http.client.HTTPException) as e:
        out["error"] = f"{type(e).__name__}: {e}"
    finally:
        unregister_socket(sock)
        conn.close()
    return out


def _probe_overhead(base: str, model: str, max_tokens: int) -> float | None:
    samples: list[float] = []
    for i in range(3):
        if STOP.is_set():
            break
        salt = f"ovh-{uuid.uuid4().hex[:8]}-{i}"
        prompt = build_salted_prompt(16, 0.78, salt)
        r = _prefill_request(base, model, prompt, max_tokens, 60.0)
        if r["error"] is None and r["ttft"] is not None:
            samples.append(float(r["ttft"]))
    return statistics.median(samples) if samples else None


def main() -> None:
    on_sigterm()
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", default="")
    ap.add_argument("--contexts", default="4k,8k,16k,32k,64k,128k,256k")
    ap.add_argument("--max-tokens", type=int, default=1)
    ap.add_argument("--warmup", action="store_true")
    ap.add_argument("--cap-to-model-len", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    wanted_ctxs = [c.strip().lower() for c in a.contexts.split(",") if c.strip()]
    if not wanted_ctxs or any(c not in CONTEXT_TOKENS for c in wanted_ctxs):
        fail("Invalid contexts", f"contexts={a.contexts!r}", f"Choose from {', '.join(CONTEXT_ORDER)}")
    ordered = sorted(set(wanted_ctxs), key=lambda c: CONTEXT_TOKENS[c])

    progress(0.01, "Checking endpoint")
    model, engine, max_model_len = endpoint_model_info(a.base_url, a.model)
    port, exposure = _endpoint_meta(a.base_url)
    tags = [t for t in (engine,) if t and t != "unknown engine"]

    skipped: list[str] = []
    active_ctxs: list[str] = []
    for ctx in ordered:
        if a.cap_to_model_len and max_model_len is not None and CONTEXT_TOKENS[ctx] > max_model_len:
            skipped.append(ctx)
        else:
            active_ctxs.append(ctx)
    if not active_ctxs:
        fail(
            "No contexts fit served model limit",
            f"max_model_len={max_model_len}, requested={ordered}",
            "Choose a shorter context length or increase the server's max_model_len",
        )

    meta: dict[str, Any] = {
        "model": model,
        "requested_model": a.model,
        "engine": engine,
        "port": port,
        "exposure": exposure,
        "tags": tags,
        "max_model_len": max_model_len,
        "overhead_ms": None,
        "warmup_done": False,
        "timing_source": "overhead_adjusted",
        "skipped_contexts": skipped,
    }

    t_start = time.perf_counter()
    completed: list[dict[str, Any]] = []
    words_per_token = 0.78
    overhead_s: float | None = None

    try:
        if a.warmup:
            progress(0.03, "Warming up model")
            live({"prefill": {**meta, "current_context": None, "phase": "Warming up model", "levels": []}})
            warm = _prefill_request(
                a.base_url,
                model,
                build_salted_prompt(64, words_per_token, f"warm-{uuid.uuid4().hex[:8]}"),
                a.max_tokens,
                120.0,
            )
            meta["warmup_done"] = warm["error"] is None
            if warm["error"]:
                log(f"warmup warning: {warm['error']}")
            else:
                log(f"warmup ok: TTFT {ms(warm['ttft'])} ms (discarded)")

        progress(0.06, "Measuring request overhead")
        live(
            {
                "prefill": {
                    **meta,
                    "current_context": None,
                    "phase": "Measuring request overhead",
                    "levels": [],
                }
            }
        )
        overhead_s = _probe_overhead(a.base_url, model, a.max_tokens)
        meta["overhead_ms"] = ms(overhead_s)
        log(f"overhead probe median: {meta['overhead_ms']} ms")

        for idx, ctx in enumerate(active_ctxs):
            if STOP.is_set():
                break
            target = CONTEXT_TOKENS[ctx]
            # Leave headroom for chat template + reply when near max_model_len.
            prompt_target = (
                min(target, max(128, max_model_len - a.max_tokens - 192))
                if max_model_len is not None and target >= max_model_len - 512
                else target
            )
            frac = 0.1 + 0.85 * (idx / len(active_ctxs))
            progress(frac, f"Prefill {ctx}")
            live(
                {
                    "prefill": {
                        **meta,
                        "current_context": ctx,
                        "phase": f"Measuring {ctx} prefill",
                        "levels": list(completed),
                    }
                }
            )
            salt = f"pf-{ctx}-{uuid.uuid4().hex[:10]}"
            prompt = build_salted_prompt(prompt_target, words_per_token, salt)
            timeout_s = max(DEFAULT_TIMEOUT_S, target / 500.0 + 120.0)
            ctr_before = read_vllm_prefill_counter(a.base_url)
            r = _prefill_request(a.base_url, model, prompt, a.max_tokens, timeout_s)
            ctr_after = read_vllm_prefill_counter(a.base_url)

            if STOP.is_set():
                break

            if r["error"] is not None or r["ttft"] is None:
                row: dict[str, Any] = {
                    "context": ctx,
                    "target_tokens": target,
                    "prompt_tokens": r["prompt_tokens"] or prompt_target,
                    "cached_tokens": int(r["cached_tokens"] or 0),
                    "cache_hit": False,
                    "prefill_tok_s": None,
                    "ttft_ms": ms(r["ttft"]),
                    "timing_source": "raw_ttft",
                    "ok": False,
                    "error": (r["error"] or "No first token received")[:200],
                }
            else:
                p_tok = int(r["prompt_tokens"] or prompt_target)
                # Calibrate words_per_token from actual server tokenization for subsequent contexts.
                actual_words = max(1, len(prompt.split()))
                if r["prompt_tokens"] and p_tok >= 256:
                    ratio = actual_words / p_tok
                    if 0.35 <= ratio <= 1.25:
                        words_per_token = ratio
                cached = int(r["cached_tokens"] or 0)
                cache_hit = cached > 0
                ttft_s = float(r["ttft"])
                server_s = r["server_prompt_s"]
                if server_s is None and ctr_before is not None and ctr_after is not None:
                    d_cnt = ctr_after[1] - ctr_before[1]
                    d_sum = ctr_after[0] - ctr_before[0]
                    if 0.5 <= d_cnt <= 1.5 and d_sum > 0:
                        server_s = d_sum
                if cache_hit:
                    rate = None
                    src = (
                        "server"
                        if server_s is not None
                        else ("overhead_adjusted" if overhead_s is not None else "raw_ttft")
                    )
                elif server_s is not None and server_s > 0:
                    rate = p_tok / server_s
                    src = "server"
                elif overhead_s is not None:
                    adj = max(ttft_s - overhead_s, ttft_s * 0.25, 1e-6)
                    rate = p_tok / adj
                    src = "overhead_adjusted"
                else:
                    rate = p_tok / max(ttft_s, 1e-6)
                    src = "raw_ttft"
                row = {
                    "context": ctx,
                    "target_tokens": target,
                    "prompt_tokens": p_tok,
                    "cached_tokens": cached,
                    "cache_hit": cache_hit,
                    "prefill_tok_s": rnd(rate),
                    "ttft_ms": ms(ttft_s),
                    "timing_source": src,
                    "ok": True,
                    "error": None,
                }
            completed.append(row)
            log(
                f"{ctx}: ok={row['ok']} tokens={row['prompt_tokens']} cached={row['cached_tokens']} "
                f"TTFT={row['ttft_ms']} ms prefill={row['prefill_tok_s']} tok/s ({row['timing_source']})"
            )
            sources = {x["timing_source"] for x in completed if x["ok"] and not x["cache_hit"]}
            meta["timing_source"] = (
                "server"
                if sources == {"server"}
                else "overhead_adjusted"
                if "overhead_adjusted" in sources
                else next(iter(sources), "raw_ttft")
            )
            detail(
                prefill={
                    **meta,
                    "duration_s": rnd(time.perf_counter() - t_start, 2),
                    "levels": list(completed),
                }
            )
            live(
                {
                    "prefill": {
                        **meta,
                        "current_context": ctx,
                        "phase": f"Completed {ctx}",
                        "levels": list(completed),
                    }
                }
            )
    except BaseException:
        shutdown_open_sockets()
        if completed:
            with contextlib.suppress(Exception):
                detail(
                    prefill={
                        **meta,
                        "duration_s": rnd(time.perf_counter() - t_start, 2),
                        "levels": list(completed),
                    }
                )
        raise

    valid = [r for r in completed if r["ok"] and not r["cache_hit"] and r["prefill_tok_s"] is not None]
    if not valid:
        fail(
            "No uncached prefill measurements succeeded",
            "Every context level either failed or hit the server prefix cache",
            "Check the endpoint health and disable or bypass prefix caching if all prompts hit cache",
        )

    duration_s = rnd(time.perf_counter() - t_start, 2)
    detail(prefill={**meta, "duration_s": duration_s, "levels": completed})

    extras = {"model": model, "engine": engine, "timing_source": meta["timing_source"]}
    peak = max(valid, key=lambda r: float(r["prefill_tok_s"]))
    result(
        "prefill_peak_tok_s",
        f"Peak prefill ({peak['context']})",
        float(peak["prefill_tok_s"]),
        "tok/s",
        "higher",
        context=peak["context"],
        prompt_tokens=peak["prompt_tokens"],
        **extras,
    )
    shortest = valid[0]
    if shortest["ttft_ms"] is not None:
        result(
            "ttft_min_ms",
            f"TTFT ({shortest['context']})",
            float(shortest["ttft_ms"]),
            "ms",
            "lower",
            context=shortest["context"],
            prompt_tokens=shortest["prompt_tokens"],
            **extras,
        )
    for row in valid:
        ctx = row["context"]
        result(
            f"prefill_{ctx}_tok_s",
            f"{ctx} prefill",
            float(row["prefill_tok_s"]),
            "tok/s",
            "higher",
            context=ctx,
            prompt_tokens=row["prompt_tokens"],
            **extras,
        )
        if row["ttft_ms"] is not None:
            result(
                f"ttft_{ctx}_ms",
                f"{ctx} TTFT",
                float(row["ttft_ms"]),
                "ms",
                "lower",
                context=ctx,
                prompt_tokens=row["prompt_tokens"],
                **extras,
            )
    progress(1.0, "Done")


if __name__ == "__main__":
    main()
