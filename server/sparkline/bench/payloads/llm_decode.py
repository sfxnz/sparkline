"""LLM decode benchmark against an OpenAI-compatible endpoint (host Python, stdlib only).

Runs an unmeasured warmup pass (eliminating Triton/CUDA JIT spikes), then sweeps one or more concurrency
levels (e.g. 1, 2, 3, 4 streams) using distinct, non-repeating prose prompts with non-greedy sampling
(temperature 0.7–1.0, thinking always on). Reports aggregate decode tok/s across overlapping streams,
per-stream average decode tok/s, TTFT, completed streams (N/N), and speculative-decoding acceptance
length from /metrics when exposed.
"""

from __future__ import annotations

import argparse
import contextlib
import http.client
import ipaddress
import statistics
import threading
import time
import uuid
from collections import deque
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from benchlib import detail, fail, live, log, on_sigterm, progress, result

if TYPE_CHECKING:
    from sparkline.bench.payloads.llm_common import (
        LOCK,
        STOP,
        connect,
        endpoint_model_info,
        shutdown_open_sockets,
    )
    from sparkline.bench.payloads.llm_inference import (
        AGG_RATE_S,
        HIST_MAX,
        LIVE_EVERY_S,
        RATE_MIN_S,
        SLOT_RATE_S,
        Slot,
        ms,
        one_request,
        pct,
        rnd,
        streams,
        tokens_of,
    )
else:
    try:
        from llm_common import LOCK, STOP, connect, endpoint_model_info, shutdown_open_sockets
        from llm_inference import (
            AGG_RATE_S,
            HIST_MAX,
            LIVE_EVERY_S,
            RATE_MIN_S,
            SLOT_RATE_S,
            Slot,
            ms,
            one_request,
            pct,
            rnd,
            streams,
            tokens_of,
        )
    except ImportError:
        from sparkline.bench.payloads.llm_common import (
            LOCK,
            STOP,
            connect,
            endpoint_model_info,
            shutdown_open_sockets,
        )
        from sparkline.bench.payloads.llm_inference import (
            AGG_RATE_S,
            HIST_MAX,
            LIVE_EVERY_S,
            RATE_MIN_S,
            SLOT_RATE_S,
            Slot,
            ms,
            one_request,
            pct,
            rnd,
            streams,
            tokens_of,
        )

PROSE_PROMPTS = [
    (
        "Write a detailed essay exploring how maritime lighthouses evolved from coal braziers to "
        "automated LED optics, including the daily routines of keepers."
    ),
    (
        "Describe a bustling coastal railway station at dawn in autumn, focusing on the sounds, "
        "architecture, passengers, and station staff preparing for the first express."
    ),
    (
        "Explain how mountain glaciers carve U-shaped valleys, moraines, and cirques over millennia, "
        "using clear analogies for an undergraduate geology seminar."
    ),
    (
        "Write a narrative account of a watchmaker restoring a nineteenth-century marine chronometer, "
        "explaining each mechanical challenge encountered."
    ),
    (
        "Discuss the history and engineering behind suspension bridges, comparing wrought-iron chains, "
        "spun steel cables, and aerodynamic box girders."
    ),
    (
        "Describe the ecology of an old-growth temperate rainforest from the forest floor to the canopy, "
        "detailing seasonal cycles and nutrient exchange."
    ),
    (
        "Write an essay examining how printing presses transformed scientific correspondence, mapmaking, "
        "and public libraries across Renaissance Europe."
    ),
    (
        "Tell the story of a botanist cataloging alpine flora along a high mountain pass before the "
        "first winter storm arrives."
    ),
    (
        "Explain how deep-sea hydrothermal vents support chemosynthetic ecosystems without sunlight, "
        "from mineral chimneys to tube worms."
    ),
    (
        "Describe the craft of traditional wooden boatbuilding, covering timber selection, steam bending, "
        "planking, and caulking techniques."
    ),
    (
        "Write a vivid travelogue crossing a high desert plateau by bicycle, noting changes in weather, "
        "geology, and small roadside towns."
    ),
    (
        "Explain the physics of musical acoustics in pipe organs and stringed instruments, focusing on "
        "resonance, overtones, and room reverberation."
    ),
    (
        "Describe how migratory birds navigate across oceans using star compasses, geomagnetic sensing, "
        "and coastal landmarks."
    ),
    (
        "Write a short story about an archivist who discovers an unmarked box of nineteenth-century "
        "astronomical glass plates in an observatory basement."
    ),
    (
        "Explain how ancient Roman aqueduct engineers surveyed gentle gradients across hills and valleys "
        "using inverted siphons and settling basins."
    ),
    (
        "Describe the art and science of sourdough fermentation, tracing wild yeast, lactic acid "
        "bacteria, gluten development, and crust caramelization."
    ),
]

FILL_INSTRUCTION = (
    " Keep writing thoroughly until you reach the output limit: include concrete details, examples, and"
    " additional sections rather than wrapping up early."
)
METRICS_MAX = 8 * 2**20
SPEC_ACCEPTED_NAMES = ("vllm:spec_decode_num_accepted_tokens_total",)
SPEC_DRAFT_NAMES = ("vllm:spec_decode_num_drafts_total", "vllm:spec_decode_num_draft_tokens_total")
LABEL_MAX = 60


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


def _prompt_for(level_idx: int, slot_idx: int, run_salt: str) -> str:
    base = PROSE_PROMPTS[(level_idx * 7 + slot_idx) % len(PROSE_PROMPTS)]
    # Unique lightweight lead-in guarantees zero cross-stream or cross-level prefix caching.
    return f"[Session {run_salt}-L{level_idx + 1}-S{slot_idx + 1}] {base}"


def _label(prompt: str) -> str:
    s = " ".join(prompt.split())
    if s.startswith("[Session ") and "] " in s:
        s = s.split("] ", 1)[1]
    return s if len(s) <= LABEL_MAX else s[: LABEL_MAX - 1].rstrip() + "…"


def read_spec_counters(base: str) -> tuple[float, float] | None:
    """Return (accepted_tokens_total, drafts_total) from vLLM /metrics, or None if unavailable."""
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
    accepted = drafts = 0.0
    seen_acc = seen_drafts = False
    for line in body.decode("utf-8", "replace").splitlines():
        if not line or line.startswith("#"):
            continue
        name = line.split("{", 1)[0].split(" ", 1)[0]
        if name not in SPEC_ACCEPTED_NAMES and name not in SPEC_DRAFT_NAMES:
            continue
        rest = line[line.rindex("}") + 1 :] if "}" in line else line[len(name) :]
        with contextlib.suppress(ValueError, IndexError):
            val = float(rest.split()[0])
            if name in SPEC_ACCEPTED_NAMES:
                accepted += val
                seen_acc = True
            elif name == "vllm:spec_decode_num_drafts_total" or (
                not seen_drafts and name in SPEC_DRAFT_NAMES
            ):
                drafts += val
                seen_drafts = True
    return (accepted, drafts) if seen_acc and seen_drafts else None


def spec_acceptance_delta(
    before: tuple[float, float] | None, after: tuple[float, float] | None
) -> float | None:
    if before is None or after is None:
        return None
    d_acc = after[0] - before[0]
    d_drafts = after[1] - before[1]
    if d_drafts <= 0 or d_acc < 0:
        return None
    return rnd(1.0 + d_acc / d_drafts, 2)


class _DecodeLevel:
    """One concurrency level of llm_decode: N distinct prompts launched together behind a barrier."""

    def __init__(
        self,
        a: argparse.Namespace,
        model: str,
        live_usage: bool,
        level: int,
        level_idx: int,
        all_levels: list[int],
        completed_levels: list[dict[str, Any]],
        meta: dict[str, Any],
        run_salt: str,
    ) -> None:
        self.a = a
        self.model = model
        self.live_usage = live_usage
        self.level = level
        self.level_idx = level_idx
        self.all_levels = all_levels
        self.completed_levels = completed_levels
        self.meta = meta
        fill = FILL_INSTRUCTION if a.fill_to_max else ""
        self.prompts = [_prompt_for(level_idx, i, run_salt) + fill for i in range(level)]
        self.labels = [_label(p) for p in self.prompts]
        self.slots = [Slot(self, i) for i in range(level)]  # type: ignore[arg-type]
        think = {"enable_thinking": a.thinking, "thinking": a.thinking}
        self.extra: dict[str, Any] = {"temperature": a.temperature, "chat_template_kwargs": think}
        self.fill_extra: dict[str, Any] = (
            {"ignore_eos": True, "min_tokens": a.max_tokens, "stop": []} if a.fill_to_max else {}
        )
        self.go = threading.Event()
        self.finished = threading.Event()
        self.records: list[dict[str, Any]] = [{} for _ in range(level)]
        self.done = self.failed = self.total = 0
        self.ttfts: list[float] = []
        self.running = level
        self.t0 = 0.0
        self.hist: list[float] = []
        self.ticks = 0
        self.slot_samples: list[deque[tuple[float, int]]] = [deque() for _ in range(level)]
        self.agg_samples: deque[tuple[float, int]] = deque()
        self.peak: list[float | None] = [None] * level
        self.dropped_fill = False

    def _request(self, slot: Slot, extra: dict[str, Any]) -> dict[str, Any]:
        try:
            return one_request(
                self.a.base_url,
                "chat",
                self.model,
                self.prompts[slot.index],
                self.a.max_tokens,
                self.live_usage,
                slot,
                extra,
            )
        except Exception as e:  # noqa: BLE001
            r: dict[str, Any] = dict.fromkeys(("ttft", "first", "last", "eos", "usage"))
            r.update(chunks=0, error=f"{type(e).__name__}: {e}", total=0.0)
            return r

    def _work(self, slot: Slot) -> None:
        try:
            self.go.wait()
            if STOP.is_set():
                return
            with LOCK:
                slot.begin(1)
            r = self._request(slot, {**self.extra, **self.fill_extra})
            if self.fill_extra and r["error"] and r["error"].startswith("HTTP 400") and not STOP.is_set():
                self.dropped_fill = True
                with LOCK:
                    slot.begin(1)
                r = self._request(slot, self.extra)
            if STOP.is_set():
                return
            end = time.perf_counter()
            ok = r["error"] is None and r["first"] is not None
            prompt_est = max(1, len(self.prompts[slot.index].split()))
            p_tok, c_tok, dec = tokens_of(r, prompt_est) if ok else (0, 0, None)
            rec = {
                "ok": ok,
                "error": r["error"],
                "ttft": r["ttft"],
                "first": r["first"],
                "last": r["eos"]
                if (r["usage"] and r["usage"].get("completion_tokens") and r["eos"])
                else r["last"],
                "first_tokens": r.get("first_completion_tokens", 1)
                if (r["usage"] and r["usage"].get("completion_tokens"))
                else 1,
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
                "tokens": c_tok,
                "has_usage": bool(r["usage"] and r["usage"].get("completion_tokens")),
                "decode": dec,
                "end": end,
                "response_model": r.get("response_model"),
            }
            with LOCK:
                slot.finish(rec)
                self.records[slot.index] = rec
                self.done += 1
                if not ok:
                    self.failed += 1
        finally:
            with LOCK:
                self.running -= 1
                if self.running == 0:
                    self.finished.set()

    def _snapshot(self, now: float, regular: bool = True) -> dict[str, Any]:
        with LOCK:
            views = [s.view(now) for s in self.slots]
            states = [(s.state, s.tokens, s.first, s.has_decode_span, s.final_tok_s) for s in self.slots]
            done, failed, total = self.done, self.failed, self.total
            ttfts = list(self.ttfts)
        self.agg_samples.append((now, total))
        while len(self.agg_samples) > 1 and now - self.agg_samples[0][0] > AGG_RATE_S:
            self.agg_samples.popleft()
        dt_agg = now - self.agg_samples[0][0]
        agg_rate = (
            (total - self.agg_samples[0][1]) / dt_agg
            if dt_agg >= RATE_MIN_S and total > self.agg_samples[0][1]
            else None
        )
        for i, (v, (st, tok, first, has_span, final_rate)) in enumerate(zip(views, states, strict=True)):
            v["label"] = self.labels[i]
            hist = self.slot_samples[i]
            if st == "decode" and first is not None and has_span:
                hist.append((now, tok))
                while len(hist) > 1 and now - hist[0][0] > SLOT_RATE_S:
                    hist.popleft()
                dt = now - hist[0][0]
                rate = (tok - hist[0][1]) / dt if dt >= RATE_MIN_S and tok > hist[0][1] else None
            elif st == "done":
                rate = final_rate
                hist.clear()
            else:
                rate = None
                hist.clear()
            if rate is not None and (self.peak[i] is None or rate > (self.peak[i] or 0.0)):
                self.peak[i] = rate
            v["tok_s"] = rnd(rate)
            v["peak_tok_s"] = rnd(self.peak[i])
        if regular:
            self.ticks += 1
            if self.ticks % 2 == 0 and agg_rate is not None:
                self.hist.append(round(agg_rate, 1))
                if len(self.hist) > HIST_MAX:
                    self.hist = self.hist[-HIST_MAX:]
        return {
            "kind": "llm-streams",
            "model": self.model,
            "engine": self.meta["engine"],
            "level": self.level,
            "levels": self.all_levels,
            "level_index": self.level_idx,
            "done": done,
            "total": self.level,
            "failed": failed,
            "tok_s": rnd(agg_rate),
            "tok_s_hist": list(self.hist),
            "ttft_p50_ms": ms(pct(ttfts, 50)) if ttfts else None,
            "streams": views,
            "decode": {
                **self.meta,
                "current_level": self.level,
                "phase": f"x{self.level} ({streams(self.level)})",
                "levels": list(self.completed_levels),
            },
        }

    def run(self) -> dict[str, Any]:
        spec_before = read_spec_counters(self.a.base_url)
        threads = [threading.Thread(target=self._work, args=(s,), daemon=True) for s in self.slots]
        for t in threads:
            t.start()
        self.t0 = time.perf_counter()
        live(self._snapshot(self.t0, regular=False))
        self.go.set()
        due = self.t0 + LIVE_EVERY_S
        while not self.finished.wait(max(0.0, due - time.perf_counter())):
            now = time.perf_counter()
            live(self._snapshot(now, regular=True))
            due = now + LIVE_EVERY_S
        wall = max(1e-6, time.perf_counter() - self.t0)
        for t in threads:
            t.join(timeout=2.0)
        spec_after = read_spec_counters(self.a.base_url)
        spec_acc = spec_acceptance_delta(spec_before, spec_after)
        ok_recs = [r for r in self.records if r and r.get("ok")]
        dec_recs = [r for r in ok_recs if r.get("decode") is not None and r.get("first") and r.get("last")]
        ttfts = [float(r["ttft"]) for r in ok_recs if r.get("ttft") is not None]
        stream_rates = [float(r["decode"]) for r in dec_recs]
        stream_avg = statistics.fmean(stream_rates) if stream_rates else None
        agg_tok_s: float | None = None
        if dec_recs:
            min_first = min(float(r["first"]) for r in dec_recs)
            max_last = max(float(r["last"]) for r in dec_recs)
            decoded_after_first = sum(
                max(0, int(r["completion_tokens"]) - int(r["first_tokens"])) for r in dec_recs
            )
            span = max_last - min_first
            if span > 0 and decoded_after_first > 0:
                agg_tok_s = decoded_after_first / span
        comp_tokens = sum(int(r.get("completion_tokens") or 0) for r in ok_recs)
        all_usage = bool(ok_recs) and all(bool(r.get("has_usage")) for r in ok_recs)
        first_err = next((str(r["error"]) for r in self.records if r and r.get("error")), None)
        row: dict[str, Any] = {
            "level": self.level,
            "streams_ok": len(ok_recs),
            "streams_total": self.level,
            "aggregate_tok_s": rnd(agg_tok_s),
            "stream_tok_s": rnd(stream_avg),
            "ttft_ms": ms(statistics.median(ttfts)) if ttfts else None,
            "ttft_p95_ms": ms(pct(ttfts, 95)) if ttfts else None,
            "completion_tokens": comp_tokens,
            "completion_tokens_source": "usage" if all_usage else "chunks",
            "spec_acceptance": spec_acc,
            "wall_s": rnd(wall, 2),
        }
        if first_err is not None and not ok_recs:
            row["error"] = first_err[:200]
        return row


def _warmup(base: str, model: str, max_tokens: int, temperature: float) -> bool:
    prompt = "Reply with a brief technical sentence confirming the server is ready."
    think = {"enable_thinking": True, "thinking": True}
    extra: dict[str, Any] = {"temperature": temperature, "chat_template_kwargs": think}
    r = one_request(base, "chat", model, prompt, min(24, max_tokens), False, None, extra)
    if r["error"]:
        if r["error"].startswith("HTTP 400"):
            fail(
                "Model server rejected thinking request",
                r["error"],
                "Decode benchmarks require thinking=true; serve a model/template supporting enable_thinking",
            )
        log(f"warmup warning: {r['error']}")
        return False
    log(f"warmup ok: TTFT {ms(r['ttft'])} ms (discarded)")
    return True


def main() -> None:
    on_sigterm()
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", default="")
    ap.add_argument("--levels", default="1,2,3,4")
    ap.add_argument("--max-tokens", type=int, default=256)
    ap.add_argument("--temperature", type=float, default=0.7)
    ap.add_argument("--thinking", action="store_true", default=True)
    ap.add_argument("--fill-to-max", action="store_true")
    ap.add_argument("--warmup", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    lvl_list = sorted({int(x) for x in a.levels.split(",") if x.strip()})
    if not lvl_list or any(c < 1 or c > 32 for c in lvl_list):
        fail("Invalid concurrency levels", f"levels={a.levels!r}", "Choose concurrency levels from 1 to 32")
    if not (0.7 <= a.temperature <= 1.0):
        fail(
            "Invalid temperature",
            f"temperature={a.temperature!r}",
            "Choose a non-greedy sampling temperature between 0.7 and 1.0",
        )

    progress(0.01, "Checking endpoint")
    model, engine, _ = endpoint_model_info(a.base_url, a.model)
    port, exposure = _endpoint_meta(a.base_url)
    live_usage = engine.lower().startswith("vllm")
    run_salt = uuid.uuid4().hex[:8]
    tags = [t for t in (engine,) if t and t != "unknown engine"]

    meta: dict[str, Any] = {
        "model": model,
        "requested_model": a.model,
        "engine": engine,
        "port": port,
        "exposure": exposure,
        "tags": tags,
        "prompt_type": "prose",
        "max_tokens": a.max_tokens,
        "temperature": a.temperature,
        "thinking": a.thinking,
        "fill_to_max": a.fill_to_max,
        "warmup_done": False,
    }

    t_start = time.perf_counter()
    completed: list[dict[str, Any]] = []
    try:
        if a.warmup:
            progress(0.03, "Warming up model")
            live({"decode": {**meta, "current_level": None, "phase": "Warming up model", "levels": []}})
            meta["warmup_done"] = _warmup(a.base_url, model, a.max_tokens, a.temperature)

        for idx, c in enumerate(lvl_list):
            if STOP.is_set():
                break
            frac = 0.08 + 0.88 * (idx / len(lvl_list))
            progress(frac, f"x{c} ({streams(c)})")
            lvl = _DecodeLevel(a, model, live_usage, c, idx, lvl_list, completed, meta, run_salt)
            row = lvl.run()
            completed.append(row)
            log(
                f"x{c}: {row['streams_ok']}/{row['streams_total']} ok, "
                f"agg={row['aggregate_tok_s']} tok/s, stream={row['stream_tok_s']} tok/s, "
                f"TTFT={row['ttft_ms']} ms"
                + (f", acc={row['spec_acceptance']}x" if row["spec_acceptance"] is not None else "")
            )
            detail(
                decode={
                    **meta,
                    "duration_s": rnd(time.perf_counter() - t_start, 2),
                    "levels": list(completed),
                }
            )
            live(
                {
                    "decode": {
                        **meta,
                        "current_level": c,
                        "phase": f"Completed x{c}",
                        "levels": list(completed),
                    }
                }
            )
    except BaseException:
        shutdown_open_sockets()
        if completed:
            with contextlib.suppress(Exception):
                detail(
                    decode={
                        **meta,
                        "duration_s": rnd(time.perf_counter() - t_start, 2),
                        "levels": list(completed),
                    }
                )
        raise

    valid = [r for r in completed if r["streams_ok"] > 0 and r["aggregate_tok_s"] is not None]
    if not valid:
        first_err = next((str(r["error"]) for r in completed if r.get("error")), None)
        fail(
            "No decode measurements succeeded",
            first_err or "Every concurrency level failed or produced fewer than two timed tokens",
            "Check that the model server is healthy and supports streaming completions with thinking enabled",
        )

    duration_s = rnd(time.perf_counter() - t_start, 2)
    detail(decode={**meta, "duration_s": duration_s, "levels": completed})

    extras = {"model": model, "engine": engine, "prompt_type": "prose"}
    best = max(valid, key=lambda r: float(r["aggregate_tok_s"]))
    result(
        "agg_decode_tok_s",
        f"Peak aggregate decode (x{best['level']})",
        float(best["aggregate_tok_s"]),
        "tok/s",
        "higher",
        level=best["level"],
        **extras,
    )
    x1 = next((r for r in valid if r["level"] == 1), valid[0])
    if x1["stream_tok_s"] is not None:
        result(
            "stream_decode_tok_s",
            f"Single-stream decode (x{x1['level']})"
            if x1["level"] == 1
            else f"Per-stream decode (x{x1['level']})",
            float(x1["stream_tok_s"]),
            "tok/s",
            "higher",
            level=x1["level"],
            **extras,
        )
    if x1["ttft_ms"] is not None:
        result(
            "ttft_ms",
            f"Time to first token (x{x1['level']})",
            float(x1["ttft_ms"]),
            "ms",
            "lower",
            level=x1["level"],
            **extras,
        )
    for row in valid:
        lv = row["level"]
        result(
            f"decode_c{lv}_agg_tok_s",
            f"x{lv} aggregate decode",
            float(row["aggregate_tok_s"]),
            "tok/s",
            "higher",
            level=lv,
            **extras,
        )
        if row["stream_tok_s"] is not None:
            result(
                f"decode_c{lv}_stream_tok_s",
                f"x{lv} per-stream decode",
                float(row["stream_tok_s"]),
                "tok/s",
                "higher",
                level=lv,
                **extras,
            )
    progress(1.0, "Done")


if __name__ == "__main__":
    main()
