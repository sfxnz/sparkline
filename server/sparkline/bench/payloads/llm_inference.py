"""LLM inference benchmark against an OpenAI-compatible endpoint (host Python, stdlib only).

Streams /v1/chat/completions (or /v1/completions) with stream=true. Measures time to first token (TTFT),
prefill tok/s = prompt tokens / TTFT and decode tok/s = tokens after the first text event / elapsed time
from that event to the last token. The first event counts as one token unless continuous usage identifies
a larger batch. Aggregate output tok/s = all completion tokens / wall time. Counts come from the server's
usage block when available and otherwise from the number of streamed content chunks.

Requests run on stream slots: each of a level's streams sends its next request as soon as its previous one
ends (closed loop) until the level's requests are done; --sweep runs levels of 1, 2, 4 ... streams up to
--concurrency one after another. Every 0.25 s a live snapshot shows each stream's state, tokens, recent tok/s
and the tail of its text; each level's summary and request timeline go to the run's detail when it ends.
"""

from __future__ import annotations

import argparse
import contextlib
import http.client
import json
import math
import statistics
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from benchlib import detail, fail, live, log, on_sigterm, progress, result

if TYPE_CHECKING:
    from sparkline.bench.payloads.llm_common import (
        GENERIC_OWNERS,
        LOCK,
        OPEN,
        STOP,
        connect,
        endpoint_model_info,
        get_json,
        http_error,
        peak_overlap,
        read_bounded_line,
        register_socket,
        shutdown_open_sockets,
        unregister_socket,
    )
else:
    try:
        from llm_common import (
            GENERIC_OWNERS,
            LOCK,
            OPEN,
            STOP,
            connect,
            endpoint_model_info,
            get_json,
            http_error,
            peak_overlap,
            read_bounded_line,
            register_socket,
            shutdown_open_sockets,
            unregister_socket,
        )
    except ImportError:
        from sparkline.bench.payloads.llm_common import (
            GENERIC_OWNERS,
            LOCK,
            OPEN,
            STOP,
            connect,
            endpoint_model_info,
            get_json,
            http_error,
            peak_overlap,
            read_bounded_line,
            register_socket,
            shutdown_open_sockets,
            unregister_socket,
        )

TEXT = (
    "the river carries light across the valley while engineers measure every quiet signal from the cluster "
    "and write careful notes about memory clocks heat and power before the evening shift begins"
)
WORDS = TEXT.split()
DEFAULT_TIMEOUT_S = 300  # connect, send and decode idle timeout
LIVE_EVERY_S = 0.25  # live snapshot interval (the agent publishes at most 2/s)
SLOT_RATE_S = 1.5  # a stream's tok/s: tokens over its last 1.5 s ...
RATE_MIN_S = 0.5  # ... once that spans 0.5 s (two tokens a few ms apart would make a bogus peak)
AGG_RATE_S = 2.0  # aggregate output tok/s window
HIST_MAX = 240  # tok_s_hist points, one per 0.5 s
TEXT_TAIL, THINK_TAIL = 280, 160  # characters of answer and reasoning text per stream in a snapshot
TIMELINE_ROWS = 256  # request records per level in the detail
__all__ = [
    "GENERIC_OWNERS",
    "HIST_MAX",
    "LIVE_EVERY_S",
    "LOCK",
    "OPEN",
    "RATE_MIN_S",
    "STOP",
    "Slot",
    "connect",
    "get_json",
    "http_error",
    "levels",
    "ms",
    "one_request",
    "pct",
    "rnd",
    "streams",
    "tokens_of",
]


def _prompt_text(n_tokens: int) -> str:
    # ~1 token per common word. Reserve 12 for the unique request prefix.
    repeats, remainder = divmod(max(1, n_tokens - 12), len(WORDS))
    return ((TEXT + " ") * repeats + " ".join(WORDS[:remainder])).rstrip()


def levels(concurrency: int, sweep: bool) -> list[int]:
    """Streams per level, as sparkline.agent.bench.specs.levels: [concurrency], or when sweeping the powers of
    two below it and then concurrency itself."""
    out, k = [], 1
    while sweep and k < concurrency:
        out.append(k)
        k *= 2
    return [*out, concurrency]


def _str(v: Any) -> str:
    return v if isinstance(v, str) else ""


def _has_decode_span(r: dict) -> bool:
    """A decode rate needs at least two distinct text arrivals, even with server token counts."""
    return bool(r["chunks"] >= 2 and r["first"] is not None and r["last"] > r["first"])


def one_request(
    base: str,
    api: str,
    model: str,
    prompt: str,
    max_tokens: int,
    live_usage: bool = False,
    slot: Slot | None = None,
    extra: dict | None = None,
) -> dict:
    body = _request_body(api, model, prompt, max_tokens, live_usage, extra)
    return _stream_request(base, api, model, (body,), max_tokens, slot)


def _request_body(
    api: str, model: str, prompt: str, max_tokens: int, live_usage: bool, extra: dict | None = None
) -> bytes:
    body: dict = {"model": model, "max_tokens": max_tokens, "stream": True, "temperature": 0}
    body["stream_options"] = {"include_usage": True}
    if live_usage:  # vLLM: usage in every chunk keeps live token counts exact when a chunk holds several
        body["stream_options"]["continuous_usage_stats"] = True
    if api == "chat":
        body["messages"] = [{"role": "user", "content": prompt}]
    else:
        body["prompt"] = prompt
    if extra:  # sampling and engine fields of another benchmark (llm_showcase)
        body.update(extra)
    return json.dumps(body).encode("ascii")


def _stream_request(
    base: str,
    api: str,
    model: str,
    body: tuple[bytes, ...],
    max_tokens: int,
    slot: Slot | None,
    prefill_timeout: float = DEFAULT_TIMEOUT_S,
) -> dict:
    conn, prefix = connect(base, DEFAULT_TIMEOUT_S)
    path = "/v1/chat/completions" if api == "chat" else "/v1/completions"
    # A fixed Content-Length lets http.client send a shared prompt in parts without chunked encoding.
    headers = {"Content-Type": "application/json", "Content-Length": str(sum(map(len, body)))}
    out: dict[str, Any] = {
        "ttft": None,
        "first": None,
        "last": None,
        "eos": None,
        "chunks": 0,
        "usage": None,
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
        conn.request("POST", prefix + path, body, headers)
        if sock is not None and prefill_timeout > DEFAULT_TIMEOUT_S:
            sock.settimeout(prefill_timeout)
        r = conn.getresponse()
        if r.status != 200:
            out["error"] = http_error(r.status, r.read(4096))
            return out
        finished = False
        counts: dict[str, int] = {}
        min_completion = 0
        expected_stop_count = 0
        while True:
            line = read_bounded_line(r)
            if not line:
                if not finished and out["first"] is not None:
                    out["error"] = "The stream closed before a finish reason or [DONE]"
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
            # Some servers can only signal a failure after the HTTP 200 response and
            # a partial completion. Never count such a stream as a fast success.
            if msg.get("error") is not None or msg.get("object") == "error":
                out["error"] = "The model server reported a streaming error"
                break
            # A router can serve different models behind one request ID. Keep at most
            # one bounded label per reply, never a second filesystem path from an event.
            served = msg.get("model")
            if served and served != out.get("response_model"):
                if (
                    not isinstance(served, str)
                    or len(served) > 200
                    or not served.isprintable()
                    or not served.strip()
                    or (served != model and served.startswith(("/", ".", "~")))
                    or "response_model" in out
                ):
                    out["response_model_inconsistent"] = True
                else:
                    out["response_model"] = served
            answer = thought = ""
            stopped = False
            for ch in msg.get("choices") or []:
                if not isinstance(ch, dict):
                    continue
                if ch.get("finish_reason") == "error":
                    out["error"] = "The model server ended the completion with an error"
                    return out
                if ch.get("finish_reason"):
                    finished = True
                    stopped |= ch["finish_reason"] == "stop"
                raw_delta = ch.get("delta")
                d: dict[str, Any] = raw_delta if isinstance(raw_delta, dict) else {}
                answer += _str(ch.get("text")) or _str(d.get("content"))
                thought += _str(d.get("reasoning_content")) or _str(d.get("reasoning"))
            if answer or thought:
                # Multiple choices delivered in one event share one arrival time.
                now = time.perf_counter()
                if out["first"] is None:
                    out["first"] = now
                    out["ttft"] = now - t0
                    if sock is not None and prefill_timeout > DEFAULT_TIMEOUT_S:
                        sock.settimeout(DEFAULT_TIMEOUT_S)
                out["last"] = now
                out["eos"] = None
                out["chunks"] += 1
                # A cumulative count from an earlier chunk no longer covers this reply.
                counts.pop("completion_tokens", None)
                min_completion += 1
            elif stopped and _has_decode_span(out) and out["eos"] is None:
                # Some servers send an empty stop event for EOS. Only count its time if
                # usage, possibly in a later event, accounts for exactly one more token.
                out["eos"] = time.perf_counter()
                expected_stop_count = min_completion + 1
            if isinstance(msg.get("usage"), dict):
                # Prompt and completion totals can arrive separately. A completion count must
                # cover all text since the previous count, including multi-token chunks.
                if prompt_count := usage_count(msg, "prompt_tokens"):
                    counts["prompt_tokens"] = prompt_count
                if "completion_tokens" in msg["usage"]:
                    reported = usage_count(msg, "completion_tokens")
                    if out["chunks"] and reported and min_completion <= reported <= max_tokens:
                        counts["completion_tokens"] = min_completion = reported
                        # Only the event timed as the first text identifies its batch size.
                        # A later usage-only event may already include more tokens.
                        if out["chunks"] == 1 and (answer or thought):
                            out["first_completion_tokens"] = reported
                    else:
                        counts.pop("completion_tokens", None)
            if slot is not None:
                # Some engines supply continuous counts even when not explicitly requested.
                slot.chunk(out, answer, thought, counts.get("completion_tokens"))
        if counts.get("completion_tokens") != expected_stop_count:
            out["eos"] = None
        out["usage"] = counts or None
        out["total"] = time.perf_counter() - t0
    except (OSError, ValueError, http.client.HTTPException) as e:
        out["error"] = f"{type(e).__name__}: {e}"
    finally:
        unregister_socket(sock)
        conn.close()
    return out


def pct(vals: list[float], q: float) -> float:
    """Nearest-rank percentile (p50 of [1, 2] is 1)."""
    s = sorted(vals)
    return s[min(len(s) - 1, max(0, math.ceil(q / 100 * len(s)) - 1))]


def usage_count(r: dict, name: str) -> int | None:
    count = (r["usage"] or {}).get(name)
    # Reject malformed counts before rate calculations and keep context evidence exact in the browser.
    if count is not None and (type(count) is not int or not 0 <= count < 2**53):
        raise ValueError(f"Invalid {name} in token usage")
    return count or None


def tokens_of(r: dict, prompt_tokens: int) -> tuple[int, int, float | None]:
    """A request's prompt and completion tokens (the server's usage, else --prompt-tokens and the number of
    text chunks) and its decode tok/s, None without two separately timed text chunks."""
    p_tok = usage_count(r, "prompt_tokens") or prompt_tokens
    reported = usage_count(r, "completion_tokens")
    c_tok = reported or r["chunks"]
    if c_tok <= 1 or not _has_decode_span(r):
        return p_tok, c_tok, None
    last = r["eos"] if reported and r["eos"] else r["last"]
    # A partial count cannot be subtracted from a chunk estimate.
    first = r.get("first_completion_tokens", 1) if reported else 1
    return p_tok, c_tok, (c_tok - first) / (last - r["first"])


def rnd(v: float | None, digits: int = 1) -> float | None:
    """Rounded for the live snapshot and detail, which never carry NaN or inf (None instead)."""
    return round(v, digits) if v is not None and math.isfinite(v) else None


def ms(seconds: float | None) -> float | None:
    return rnd(seconds * 1000) if seconds is not None else None


def streams(n: int) -> str:
    return f"{n} stream" if n == 1 else f"{n} streams"


class Slot:
    """One stream of a level: its worker writes it per chunk and the reporter reads it, both under LOCK."""

    def __init__(self, level: Level, index: int) -> None:
        self.level, self.index = level, index
        self.req = 0  # 1-based request number within the level; 0 = none yet
        self.state = "idle"  # idle | wait | decode | done | error
        self.tokens = self.n_first = 0  # tokens of the current request; at its first token
        self.sent: float | None = None
        self.first: float | None = None
        self.has_decode_span = False
        self.ended: float | None = None
        self.ttft: float | None = None
        self.final_tok_s: float | None = None
        self.text = self.think = ""  # tails of the current request's answer and reasoning
        self.chars = self.think_chars = 0  # all answer/reasoning characters of this slot so far (only grow)
        self.error: str | None = None

    def begin(self, req: int) -> None:
        """A new request on this slot (under LOCK): waiting for its first token."""
        self.req, self.state, self.sent = req, "wait", time.perf_counter()
        self.tokens = self.n_first = 0
        self.first = self.ended = self.ttft = self.final_tok_s = None
        self.has_decode_span = False
        self.text = self.think = ""
        self.error = None

    def _apply_chunk(self, out: dict, answer: str, thought: str, used: Any) -> None:
        """Apply one streamed message while LOCK is already held."""
        n = used if isinstance(used, int) and not isinstance(used, bool) else out["chunks"]
        if n > self.tokens:
            self.level.total += n - self.tokens
            self.tokens = n
        if self.first is None and out["first"] is not None:
            self.first, self.ttft, self.state = out["first"], out["ttft"], "decode"
            self.n_first = self.tokens
            self.level.ttfts.append(out["ttft"])
        self.has_decode_span = _has_decode_span(out)
        if answer:
            self.text = (self.text + answer)[-TEXT_TAIL:]
            self.chars += len(answer)
        if thought:
            self.think = (self.think + thought)[-THINK_TAIL:]
            self.think_chars += len(thought)

    def chunk(self, out: dict, answer: str, thought: str, used: Any) -> None:
        """One streamed message: the token count (vLLM's per-chunk usage when it sends one, else text chunks),
        the switch to decoding at the first token of either kind (TTFT), and the text tails."""
        with LOCK:
            self._apply_chunk(out, answer, thought, used)

    def finish(self, r: dict) -> None:
        """The request ended (under LOCK): done with its final token count and decode rate, or error."""
        self.ended = r["end"]
        if r["ok"]:
            self.state, self.tokens, self.final_tok_s = "done", r["tokens"], r["decode"]
        else:
            self.state, self.error = "error", (r["error"] or "no tokens streamed")[:200]

    def view(self, now: float) -> dict:
        """The snapshot entry, without the rates (the reporter fills those in)."""
        return {
            "slot": self.index,
            "req": self.req,
            "state": self.state,
            "tokens": self.tokens,
            "max": self.level.a.max_tokens,
            "ttft_ms": ms(self.ttft),
            "tok_s": None,
            "peak_tok_s": None,
            "elapsed_ms": ms((self.ended or now) - self.sent) if self.sent is not None else None,
            "text": self.text,
            "chars": self.chars,
            "think": self.think,
            "think_chars": self.think_chars,
            "error": self.error,
        }


class Level:
    """One concurrency level: a worker thread per slot takes the next request as soon as its last one ends;
    the main thread reports every LIVE_EVERY_S. Workers change only the counters marked theirs, under LOCK."""

    def __init__(
        self, a: argparse.Namespace, model: str, live_usage: bool, index: int, completed: list[dict]
    ) -> None:
        self.a, self.model, self.live_usage, self.index = a, model, live_usage, index
        self.sizes = levels(a.concurrency, a.sweep)
        self.counts = [max(a.requests, size) for size in self.sizes]  # every level gets a full wave at least
        self.size = self.sizes[index]
        self.completed = completed  # summaries of the finished levels, this one too once it ends
        self.slots = [Slot(self, i) for i in range(self.size)]
        self.records: list[dict] = [{} for _ in range(self.counts[index])]
        # the workers'
        self.next = self.size
        self.done = self.failed = self.total = 0  # total: tokens streamed by every slot
        self.ttfts: list[float] = []
        self.running = self.size
        self.finished = threading.Event()
        # the reporter's
        self.t0 = 0.0
        self.windows: list[deque[tuple[float, int]]] = [deque() for _ in self.slots]
        self.window_req = [0] * self.size
        self.peak: list[float | None] = [None] * self.size
        self.agg: deque[tuple[float, int]] = deque()
        self.hist: list[float] = []
        self.ticks = 0
        self.reported: tuple[float, str] | None = None

    def _prepare_requests(self) -> None:
        # Serialize long inputs once before timing. Only the ASCII prefix changes between requests.
        # The prompt follows the model, so matching from the right also works for unusual model IDs.
        prompt = "{request}" + _prompt_text(self.a.prompt_tokens)
        body = _request_body(self.a.api, self.model, prompt, self.a.max_tokens, self.live_usage)
        self._head, _, self._tail = body.rpartition(b"{request}")
        # A server may serialize an entire wave of prefills. Allow 3x the 2000 tok/s estimate.
        self._prefill_timeout = max(DEFAULT_TIMEOUT_S, 120 + 3 * self.size * self.a.prompt_tokens / 2000)

    def run(self) -> float:
        """Every request of the level, reported as they stream; returns the level's wall time. On SIGTERM
        (SystemExit raised in here) the workers stop, their connections are shut so blocked reads return at
        once, and a last snapshot shows where every stream was."""
        self._prepare_requests()
        self.t0 = time.perf_counter()
        self.report(self.t0)  # every stream idle
        threads = [threading.Thread(target=self.work, args=(s,), daemon=True) for s in self.slots]
        try:
            for t in threads:
                t.start()
            due = self.t0 + LIVE_EVERY_S
            while not self.finished.wait(max(0.0, due - time.perf_counter())):
                now = time.perf_counter()
                self.report(now)
                due = now + LIVE_EVERY_S
        except BaseException:
            shutdown_open_sockets()
            with contextlib.suppress(Exception):
                live(self.snapshot(time.perf_counter(), regular=False))
            raise
        del self._tail  # release the shared input before the next level
        ends = [r["end"] for r in self.records if "end" in r]
        return (max(ends) - self.t0) if ends else (time.perf_counter() - self.t0)

    def work(self, slot: Slot) -> None:
        a, i = self.a, slot.index
        try:
            while not STOP.is_set() and i < len(self.records):
                nonce = f"Request {i} {uuid.uuid4().hex[:8]}. Summarise this text: ".encode("ascii")
                body = (self._head + nonce, self._tail)
                with LOCK:
                    slot.begin(i + 1)
                    sent = slot.sent
                try:
                    r = _stream_request(
                        a.base_url, a.api, self.model, body, a.max_tokens, slot, self._prefill_timeout
                    )
                    _, c_tok, decode = tokens_of(r, a.prompt_tokens)
                except Exception as e:  # a stream this code can't read fails its request, not the level
                    r = {"ttft": None, "first": None, "last": None, "eos": None, "chunks": 0, "usage": None}
                    r["error"] = f"{type(e).__name__}: {e}"
                    c_tok, decode = 0, None
                end = time.perf_counter()
                if STOP.is_set():
                    return
                ok = r["error"] is None and r["ttft"] is not None
                r.update(slot=slot.index, req=i + 1, sent=sent, end=end, ok=ok, tokens=c_tok, decode=decode)
                with LOCK:
                    self.records[i] = r
                    self.done += 1
                    self.failed += not ok
                    slot.finish(r)
                    i, self.next = self.next, self.next + 1
        finally:
            with LOCK:
                self.running -= 1
                if not self.running:
                    self.finished.set()

    def snapshot(self, now: float, regular: bool = True) -> dict:
        """The live picture (main thread only). Rates come from the token counts seen at each snapshot: a
        stream's over its last SLOT_RATE_S since its first token, the aggregate over the last AGG_RATE_S."""
        with LOCK:
            seen = [
                (s.req, s.state, s.tokens, s.n_first, s.first, s.has_decode_span, s.final_tok_s, s.view(now))
                for s in self.slots
            ]
            total, done, failed, ttfts = self.total, self.done, self.failed, list(self.ttfts)
        out = []
        for i, (req, state, tokens, n_first, first, has_span, final, entry) in enumerate(seen):
            win = self.windows[i]
            if req != self.window_req[i]:
                win.clear()
                self.window_req[i] = req
            rate = None
            if state == "decode" and first is not None:
                if not win:
                    win.append((first, n_first))
                win.append((now, tokens))
                while len(win) > 1 and win[1][0] <= now - SLOT_RATE_S:
                    win.popleft()
                span = now - win[0][0]
                if has_span and tokens >= 2 and span >= RATE_MIN_S:
                    rate = max(0, tokens - win[0][1]) / span
            elif state == "done":
                rate = final
            if rate is not None:
                self.peak[i] = max(rate, self.peak[i] or 0.0)
            entry["tok_s"], entry["peak_tok_s"] = rnd(rate), rnd(self.peak[i])
            out.append(entry)
        if not total:  # nothing yet: the window starts at the last snapshot before the first token
            self.agg.clear()
        self.agg.append((now, total))
        while len(self.agg) > 1 and self.agg[1][0] <= now - AGG_RATE_S:
            self.agg.popleft()
        t0, n0 = self.agg[0]
        agg = max(0, total - n0) / (now - t0) if total and now > t0 else None
        if regular:
            if self.ticks % 2 == 0:
                self.hist.append(rnd(agg) or 0.0)
                del self.hist[:-HIST_MAX]
            self.ticks += 1
        return {
            "kind": "llm-streams",
            "v": 1,
            "level": self.size,
            "levels": self.sizes,
            "level_index": self.index,
            "requests": len(self.records),
            "done": done,
            "failed": failed,
            "t": round(now - self.t0, 3),
            "tok_s": rnd(agg),
            "tok_s_hist": list(self.hist),
            "ttft_p50_ms": ms(pct(ttfts, 50)) if ttfts else None,
            "completed_levels": self.completed,
            "streams": out,
        }

    def report(self, now: float, regular: bool = True) -> None:
        snap = self.snapshot(now, regular)
        live(snap)
        phase = f"{streams(self.size)} · {snap['done']} of {snap['requests']} done"
        if self.a.sweep:
            phase = f"Level {self.index + 1} of {len(self.sizes)} · {phase}"
        p = round(0.05 + 0.95 * (sum(self.counts[: self.index]) + snap["done"]) / sum(self.counts), 4)
        if (p, phase) != self.reported:
            self.reported = (p, phase)
            progress(p, phase)


@dataclass
class Stats:
    """A level's measurements over its successful requests (the numbers its results report)."""

    ok: list[dict]
    errors: list[str]
    ttft: list[float] = field(default_factory=list)
    prefill: list[float] = field(default_factory=list)
    decode: list[float] = field(default_factory=list)
    prompt_tokens: int = 0
    completion_tokens: int = 0
    overlap_streams: int = 0

    def source(self, name: str) -> str:
        # One missing usage block makes the aggregate an estimate.
        return "usage" if self.ok and all(usage_count(r, name) for r in self.ok) else "estimate"


def level_stats(rs: list[dict], prompt_tokens: int) -> Stats:
    st = Stats([r for r in rs if r["ok"]], [r["error"] or "no tokens streamed" for r in rs if not r["ok"]])
    spans: list[tuple[float, float, int]] = []
    for r in st.ok:
        p_tok, c_tok, decode = tokens_of(r, prompt_tokens)
        st.ttft.append(r["ttft"])
        st.prefill.append(p_tok / r["ttft"])
        if decode is not None:
            st.decode.append(decode)
            # A delayed EOS can contribute to decode timing. Only actual text arrivals establish
            # simultaneous responses. Use the original timestamps before timeline rounding or truncation.
            slot = r.get("slot")
            if type(slot) is int and slot >= 0 and math.isfinite(decode) and decode > 0:
                spans.append((r["first"], r["last"], slot))
        st.prompt_tokens += p_tok
        st.completion_tokens += c_tok
    st.overlap_streams = peak_overlap(spans)
    return st


def summary(size: int, n: int, st: Stats, wall: float) -> dict:
    """One level in the detail (and in the live snapshot's completed_levels), rounded for display: the numbers
    that are also results as the results round them, so the page shows one value for each."""
    ok, d = bool(st.ok), st.decode
    # Tokenization and chat formatting vary by request. The aggregate can use the configured
    # estimate, but context limits need bounds that cover every successful request.
    prompts = [count for r in st.ok if (count := usage_count(r, "prompt_tokens")) is not None]
    complete = ok and len(prompts) == len(st.ok)
    return {
        "level": size,
        "requests": n,
        "ok": len(st.ok),
        "failed": n - len(st.ok),
        "decode_samples": len(d),
        "overlap_streams": st.overlap_streams,
        "completion_tokens_source": st.source("completion_tokens"),
        "wall_s": rnd(wall, 3),
        "out_tok_s": rnd(st.completion_tokens / wall, 2) if ok else None,
        "decode_tok_s_p50": rnd(statistics.median(d), 2) if d else None,
        "decode_tok_s_p10": rnd(pct(d, 10)) if d else None,
        "itl_p50_ms": rnd(statistics.median(1000 / x for x in d)) if d else None,
        "ttft_p50_ms": ms(pct(st.ttft, 50)) if ok else None,
        "ttft_p95_ms": ms(pct(st.ttft, 95)) if ok else None,
        "prefill_tok_s_p50": rnd(statistics.median(st.prefill)) if ok else None,
        "prompt_tokens": st.prompt_tokens,
        "prompt_tokens_min": min(prompts) if complete else None,
        "prompt_tokens_max": max(prompts) if complete else None,
        "prompt_tokens_source": "usage" if complete else "mixed" if prompts else "estimate",
        "completion_tokens": st.completion_tokens,
    }


def timeline(rs: list[dict], t0: float) -> dict:
    """Compact per-request records of a level, seconds since it started (the first TIMELINE_ROWS requests)."""
    rows = [
        [
            r["slot"],
            r["req"],
            rnd(r["sent"] - t0, 4),
            rnd(r["first"] - t0, 4) if r["first"] is not None else None,
            rnd(r["end"] - t0, 4),
            r["tokens"],
            1 if r["ok"] else 0,
            # "end" includes trailing usage and network cleanup. Preserve the same
            # token-to-token timing that goes into the level percentiles.
            rnd(r["decode"], 2) if r["ok"] else None,
        ]
        for r in rs[:TIMELINE_ROWS]
    ]
    cols = ["slot", "req", "sent", "first", "end", "tokens", "ok", "decode_tok_s"]
    return {"cols": cols, "rows": rows, "truncated": len(rs) > TIMELINE_ROWS}


def single_results(ex: dict, st: Stats, wall: float) -> None:
    """Keep earlier single-level metric names and also compare the slow tail used by the planner."""
    ttft, prefill, decode, total_out = st.ttft, st.prefill, st.decode, st.completion_tokens
    # Engine and model live in extras (the run view shows them once); headlines: decode, TTFT p50, prefill.
    head = {**ex, "headline": True}
    if decode:
        result(
            "decode_tok_s",
            "Decode tokens/s per request",
            round(statistics.median(decode), 2),
            "tok/s",
            **head,
        )
    result("ttft_p50_ms", "Time to first token p50", round(pct(ttft, 50) * 1000, 1), "ms", "lower", **head)
    result("prefill_tok_s", "Prefill tokens/s", round(statistics.median(prefill), 1), "tok/s", **head)
    result("ttft_p95_ms", "Time to first token p95", round(pct(ttft, 95) * 1000, 1), "ms", "lower", **ex)
    result("decode_tok_s_total", "Output tokens/s, all requests", round(total_out / wall, 2), "tok/s", **ex)
    if decode:
        result("decode_tok_s_p10", "Decode tokens/s p10", round(pct(decode, 10), 1), "tok/s", **ex)


def sweep_results(good: list[tuple[dict, Stats, float]]) -> None:
    """A sweep: each level with results under its own names (_c{streams}). Headlines: the peak output tok/s,
    per-request decode at the first level and TTFT p50 at the last."""
    out = [round(st.completion_tokens / wall, 2) for _, st, wall in good]
    peak = out.index(max(out))
    first = next((ex["level"] for ex, st, _ in good if st.decode), None)
    last = good[-1][0]["level"]
    result("peak_output_tok_s", "Peak output tokens/s", out[peak], "tok/s", **good[peak][0], headline=True)
    for (ex, st, _), out_tok_s in zip(good, out, strict=True):
        size, at, head = ex["level"], streams(ex["level"]), {**ex, "headline": True}
        result(f"decode_tok_s_total_c{size}", f"Output tokens/s · {at}", out_tok_s, "tok/s", **ex)
        if st.decode:
            decode = round(statistics.median(st.decode), 2)
            label = f"Decode tokens/s per request · {at}"
            result(f"decode_tok_s_c{size}", label, decode, "tok/s", **(head if size == first else ex))
            slow = round(pct(st.decode, 10), 1)
            result(f"decode_tok_s_p10_c{size}", f"Decode tokens/s p10 · {at}", slow, "tok/s", **ex)
        p50, p95 = round(pct(st.ttft, 50) * 1000, 1), round(pct(st.ttft, 95) * 1000, 1)
        label = f"Time to first token p50 · {at}"
        result(f"ttft_p50_ms_c{size}", label, p50, "ms", "lower", **(head if size == last else ex))
        result(f"ttft_p95_ms_c{size}", f"Time to first token p95 · {at}", p95, "ms", "lower", **ex)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", default="")
    ap.add_argument("--api", choices=["chat", "completions"], default="chat")
    ap.add_argument("--prompt-tokens", type=int, default=512)
    ap.add_argument("--max-tokens", type=int, default=128)
    ap.add_argument("--concurrency", type=int, default=1)
    ap.add_argument("--requests", type=int, default=8)
    ap.add_argument("--sweep", action="store_true")
    a = ap.parse_args()
    on_sigterm()
    progress(0.0, "Querying /v1/models")
    model, engine, cap = endpoint_model_info(a.base_url, a.model)
    context = {"served_context_tokens": cap} if cap is not None else {}
    summaries: list[dict] = []
    timelines: dict[str, dict] = {}
    measured: list[tuple[int, int, Stats, float]] = []
    for k in range(len(levels(a.concurrency, a.sweep))):
        lv = Level(a, model, engine.lower() == "vllm", k, summaries)
        wall = lv.run()
        st = level_stats(lv.records, a.prompt_tokens)
        summaries.append({**summary(lv.size, len(lv.records), st, wall), **context})
        timelines[str(lv.size)] = timeline(lv.records, lv.t0)
        lv.report(time.perf_counter(), regular=False)  # every stream finished, the level summarised
        detail(llm={"levels": summaries, "timeline": timelines})
        where = f"{streams(lv.size)}: " if a.sweep else ""
        for err in st.errors[:3]:
            log(f"{where}request failed: {err}")
        if a.sweep and not st.ok:
            log(f"{where}every request failed, so this level has no results")
        measured.append((lv.size, len(lv.records), st, wall))
    if not any(st.ok for *_, st, _ in measured):
        errors = [e for *_, st, _ in measured for e in st.errors]
        fail(
            "Every request failed",
            errors[0] if errors else "no output",
            "Check the model name and server logs",
        )

    # Resolve aliases across all successful requests on this agent. The request ID
    # stays in "model" so reruns still work with the endpoint.
    replies = [r for _, _, st, _ in measured for r in st.ok]
    names = {r.get("response_model", model) for r in replies}
    identity: dict[str, Any] = {}
    if len(names) > 1 or any(r.get("response_model_inconsistent") for r in replies):
        identity["response_model_inconsistent"] = True
    elif model not in names:
        identity["response_model"] = names.pop()

    def extras(size: int, n: int, st: Stats) -> dict:
        return {
            "engine": engine,
            "model": model,
            **context,
            **identity,
            "requests": n,
            "failed": len(st.errors),
            "concurrency": size,
            "prompt_tokens": usage_count(st.ok[0], "prompt_tokens") or a.prompt_tokens,
            "prompt_tokens_source": st.source("prompt_tokens"),
            "completion_tokens_source": st.source("completion_tokens"),
            "decode_samples": len(st.decode),
            "overlap_streams": st.overlap_streams,
            "max_tokens": a.max_tokens,
            "api": a.api,
        }

    if a.sweep:
        good = [(size, n, st, wall) for size, n, st, wall in measured if st.ok]
        sweep_results(
            [({**extras(size, n, st), "level": size, "sweep": True}, st, w) for size, n, st, w in good]
        )
    else:
        size, n, st, wall = measured[0]
        single_results(extras(size, n, st), st, wall)
    progress(1.0, "Done")


if __name__ == "__main__":
    main()
