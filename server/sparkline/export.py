"""Export a public-safe, redacted benchmark evidence bundle."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import json
import re
import sqlite3
import sys
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .common.identifiers import CAPTURE, Detector, scan

EXPORT_SCHEMA_VERSION = 1
SPARKLINE_REPO_URL = "https://github.com/sfxnz/sparkline"
SPARKLINE_SHORT_URL = "github.com/sfxnz/sparkline"

_HEX = "[0-9A-Fa-f]"

_SENSITIVE_KEY_RE = re.compile(
    r"(?i)(?:^|_)(?:token|secret|password|passwd|api_?key|auth(?:orization)?|cookie|"
    r"credential|serial|uuid|machine_?id|guid|mac(?:_addr(?:ess)?)?|private_?key|"
    r"peer_?ip|ip_?addr(?:ess)?|hostname|host_?name)$"
)

_HOST_KEY_RE = re.compile(r"(?i)^(?:node_?id|peer_?node|host(?:name)?|node_?name)$")

_TOKEN_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"), "Bearer [REDACTED_TOKEN]"),
    (re.compile(r"\bhf_[A-Za-z0-9]{10,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "[REDACTED_TOKEN]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"), "[REDACTED_TOKEN]"),
    (
        re.compile(
            r"(?i)\b(token|api[_-]?key|secret|password|authorization)\s*([=:])\s*"
            r"['\"]?[A-Za-z0-9._~+/=-]{8,}['\"]?"
        ),
        r"\1\2[REDACTED_TOKEN]",
    ),
)

_GPU_UUID_RE = re.compile(rf"\b(?:GPU|MIG)-{_HEX}{{8}}(?:-{_HEX}{{4}}){{3}}-{_HEX}{{12}}\b", re.ASCII)
_LOCAL_HOST_RE = re.compile(
    r"\b[A-Za-z0-9][A-Za-z0-9-]*\.(?:ts\.net|local|lan|internal|home\.arpa)\b",
    re.IGNORECASE,
)
_SERIAL_KV_RE = re.compile(
    r"(?i)\b(serial(?:_number)?|machine[_-]?id)\s*([=:])\s*['\"]?[A-Za-z0-9._-]{6,}['\"]?"
)
_UNIX_PATH_RE = re.compile(
    r"(?<![:\w.])/(?:home|Users|root|etc|var|tmp|opt|mnt|srv|proc|sys|dev|run)/[^\s\"',}\])>]+",
    re.ASCII,
)
_WIN_PATH_RE = re.compile(r"(?<![\w.])[A-Za-z]:\\[^\s\"',}\])>]+", re.ASCII)

_EXTRA_LEAK_DETECTORS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("bearer token", re.compile(r"(?i)\bBearer\s+(?!\[REDACTED_TOKEN\])[A-Za-z0-9._~+/=-]{8,}")),
    ("Hugging Face token", re.compile(r"\bhf_[A-Za-z0-9]{10,}\b")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b")),
    ("GitHub fine-grained token", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("API key", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b")),
    ("local hostname", _LOCAL_HOST_RE),
)

_CATEGORY_PLACEHOLDER: dict[str, str] = {
    "IPv4 address": "[REDACTED_IP]",
    "IPv4 address (hex)": "[REDACTED_IP]",
    "IPv6 address": "[REDACTED_IP]",
    "RoCE GID": "[REDACTED_GID]",
    "MAC address": "[REDACTED_MAC]",
    "InfiniBand GUID": "[REDACTED_GUID]",
    "GPU UUID": "[REDACTED_GPU_UUID]",
    "home directory": "[REDACTED_PATH]",
    "Tailscale hostname": "[REDACTED_HOST]",
    "Hugging Face cache path": "[REDACTED_PATH]",
}

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_NODE_RE = re.compile(r"^node-\d+$")


def _is_bare_hex_sysfs_detector(detector: Detector) -> bool:
    """Exclude bare 8/12/16-hex sysfs detectors that collide with git and SHA-256 hashes."""
    if detector.category == "IPv4 address (hex)":
        return True
    if detector.category == "MAC address" and "[:-]" not in detector.pattern.pattern:
        return True
    return detector.category == "InfiniBand GUID" and "{16}" in detector.pattern.pattern


_EXPORT_CAPTURE: list[Detector] = [d for d in CAPTURE if not _is_bare_hex_sysfs_detector(d)]


def _collect_hostnames(raw: Mapping[str, Any]) -> dict[str, str]:
    """Build a deterministic map from private node/host names to node-1, node-2, ..."""
    found: list[str] = []

    def add(name: Any) -> None:
        if not isinstance(name, str):
            return
        cleaned = name.strip()
        if len(cleaned) < 2 or cleaned.isdigit() or _SAFE_NODE_RE.match(cleaned):
            return
        if cleaned not in found:
            found.append(cleaned)

    nodes = raw.get("nodes")
    if isinstance(nodes, list):
        for item in nodes:
            add(item)

    for map_key in ("node_states", "gpu_index"):
        mapping = raw.get(map_key)
        if isinstance(mapping, Mapping):
            for key in mapping:
                add(key)

    results = raw.get("results")
    if isinstance(results, list):
        for entry in results:
            if isinstance(entry, Mapping):
                add(entry.get("node_id"))

    metadata = raw.get("metadata")
    if isinstance(metadata, Mapping):
        for key in ("hostname", "host", "node_id", "node_name"):
            add(metadata.get(key))

    for key in ("hostname", "host", "node_id", "node_name"):
        add(raw.get(key))

    return {name: f"node-{idx}" for idx, name in enumerate(found, 1)}


def _apply_detector(text: str, detector: Detector) -> str:
    placeholder = _CATEGORY_PLACEHOLDER.get(detector.category, "[REDACTED]")

    def replace(match: re.Match[str]) -> str:
        if detector.ok(match):
            return match.group(0)
        return placeholder

    return detector.pattern.sub(replace, text)


def redact_text(text: str, host_map: Mapping[str, str] | None = None) -> str:
    """Deterministically strip tokens, UUIDs, IPs, hostnames, serials, and local paths."""
    out = text
    for pattern, repl in _TOKEN_PATTERNS:
        out = pattern.sub(repl, out)

    out = _GPU_UUID_RE.sub("[REDACTED_GPU_UUID]", out)
    out = _LOCAL_HOST_RE.sub("[REDACTED_HOST]", out)
    out = _SERIAL_KV_RE.sub(r"\1\2[REDACTED_SERIAL]", out)
    out = _UNIX_PATH_RE.sub("[REDACTED_PATH]", out)
    out = _WIN_PATH_RE.sub("[REDACTED_PATH]", out)

    for detector in _EXPORT_CAPTURE:
        out = _apply_detector(out, detector)

    if host_map:
        for hostname in sorted(host_map, key=len, reverse=True):
            alias = host_map[hostname]
            pattern = re.compile(rf"(?<![\w-]){re.escape(hostname)}(?![\w-])", re.IGNORECASE)
            out = pattern.sub(alias, out)

    return out


def redact_value(value: Any, host_map: Mapping[str, str], key_hint: str = "") -> Any:
    """Recursively redact a JSON-compatible structure."""
    if isinstance(value, Mapping):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            key_str = str(k)
            new_key = host_map.get(key_str, redact_text(key_str, host_map))
            if _SENSITIVE_KEY_RE.search(key_str):
                if _HOST_KEY_RE.search(key_str) and isinstance(v, str) and v in host_map:
                    cleaned[new_key] = host_map[v]
                else:
                    cleaned[new_key] = "[REDACTED]"
            else:
                cleaned[new_key] = redact_value(v, host_map, key_hint=key_str)
        return cleaned

    if isinstance(value, list):
        return [redact_value(item, host_map, key_hint=key_hint) for item in value]

    if isinstance(value, str):
        if _HOST_KEY_RE.search(key_hint) and value in host_map:
            return host_map[value]
        return redact_text(value, host_map)

    return value


def _canonical_json(payload: Mapping[str, Any]) -> str:
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def compute_manifest_sha256(manifest: Mapping[str, Any]) -> str:
    """Compute SHA-256 over the canonical manifest payload (excluding the sha256 field)."""
    payload = {k: v for k, v in manifest.items() if k != "sha256"}
    return hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


def _extract_model(raw: Mapping[str, Any], model_repo: str | None) -> str:
    if model_repo:
        return model_repo
    metadata = raw.get("metadata")
    if isinstance(metadata, Mapping):
        for key in ("model", "model_name", "model_repo"):
            val = metadata.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    params = raw.get("params")
    if isinstance(params, Mapping):
        for key in ("model", "model_name"):
            val = params.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    top = raw.get("model")
    if isinstance(top, str) and top.strip():
        return top.strip()
    return "Unknown model"


def _extract_hardware(raw: Mapping[str, Any], node_count: int) -> str:
    metadata = raw.get("metadata")
    if isinstance(metadata, Mapping):
        for key in ("hardware", "gpu_model", "gpu_name", "gpu", "platform"):
            val = metadata.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    top = raw.get("hardware")
    if isinstance(top, str) and top.strip():
        return top.strip()
    if node_count > 0:
        return f"{node_count}x node"
    return "Unknown hardware"


def _classify_metric(metric_key: str) -> str | None:
    lower = metric_key.lower()
    if "decode" in lower or "out_tok_s" in lower or "gen_tok_s" in lower:
        return "decode"
    if "prefill" in lower or "prompt_tok_s" in lower or "pp_tok_s" in lower:
        return "prefill"
    if "ttft" in lower:
        return "ttft"
    if "kv" in lower or "context" in lower:
        return "kv"
    if "startup" in lower or "cold_start" in lower or "boot" in lower:
        return "startup"
    return None


def _extract_key_metrics(
    redacted_results: list[dict[str, Any]], raw: Mapping[str, Any]
) -> list[dict[str, Any]]:
    """Select key metrics (decode, prefill, TTFT, KV, startup, or top results) for display."""
    picked: dict[str, dict[str, Any]] = {}
    extras: list[dict[str, Any]] = []

    for res in redacted_results:
        metric = str(res.get("metric", ""))
        label = str(res.get("label") or metric)
        value = res.get("value")
        unit = str(res.get("unit", ""))
        if not isinstance(value, int | float):
            continue
        item = {"metric": metric, "label": label, "value": value, "unit": unit}
        slot = _classify_metric(metric)
        if slot and slot not in picked:
            picked[slot] = item
        else:
            extras.append(item)

    raw_metrics = raw.get("metrics")
    if isinstance(raw_metrics, Mapping):
        defaults = {
            "decode": ("Decode", "tok/s"),
            "prefill": ("Prefill", "tok/s"),
            "ttft": ("TTFT", "ms"),
            "kv": ("KV Cache", "tokens"),
            "startup": ("Startup", "s"),
        }
        for key, value in raw_metrics.items():
            if not isinstance(value, int | float):
                continue
            slot = _classify_metric(str(key))
            if slot and slot not in picked:
                label, unit = defaults[slot]
                picked[slot] = {"metric": str(key), "label": label, "value": value, "unit": unit}
            elif not slot:
                extras.append({"metric": str(key), "label": str(key), "value": value, "unit": ""})

    ordered: list[dict[str, Any]] = []
    for slot in ("decode", "prefill", "ttft", "kv", "startup"):
        if slot in picked:
            ordered.append(picked[slot])
    for item in extras:
        if len(ordered) >= 6:
            break
        ordered.append(item)
    return ordered


def _format_number(value: int | float) -> str:
    if isinstance(value, bool):
        return str(value)
    if isinstance(value, int):
        return f"{value:,}"
    if abs(value) >= 1000:
        return f"{value:,.1f}"
    if abs(value) >= 10:
        return f"{value:.1f}"
    return f"{value:.2f}"


def build_manifest(
    raw_run: Mapping[str, Any],
    *,
    recipe_repo: str | None = None,
    recipe_commit: str | None = None,
    image_digest: str | None = None,
    model_repo: str | None = None,
    model_rev: str | None = None,
    exported_at: str | None = None,
) -> dict[str, Any]:
    """Build a redacted, SHA-256-sealed manifest dict from a raw benchmark run."""
    host_map = _collect_hostnames(raw_run)
    redacted_nodes = [host_map.get(str(n), redact_text(str(n), host_map)) for n in raw_run.get("nodes", [])]

    raw_results = raw_run.get("results", [])
    redacted_results: list[dict[str, Any]] = []
    if isinstance(raw_results, list):
        for entry in raw_results:
            if isinstance(entry, Mapping):
                redacted_results.append(redact_value(dict(entry), host_map))

    raw_params = raw_run.get("params", {})
    redacted_params: dict[str, Any] = (
        redact_value(dict(raw_params), host_map) if isinstance(raw_params, Mapping) else {}
    )

    raw_metadata = raw_run.get("metadata", {})
    redacted_metadata: dict[str, Any] = (
        redact_value(dict(raw_metadata), host_map) if isinstance(raw_metadata, Mapping) else {}
    )

    model_name = redact_text(_extract_model(raw_run, model_repo), host_map)
    hardware_name = redact_text(_extract_hardware(raw_run, len(redacted_nodes)), host_map)
    key_metrics = _extract_key_metrics(redacted_results, raw_run)

    provenance: dict[str, str] = {}
    for key, val in (
        ("recipe_repo", recipe_repo),
        ("recipe_commit", recipe_commit),
        ("image_digest", image_digest),
        ("model_repo", model_repo),
        ("model_rev", model_rev),
    ):
        if val:
            provenance[key] = redact_text(val.strip(), host_map)

    stamp = exported_at or datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    manifest: dict[str, Any] = {
        "schema_version": EXPORT_SCHEMA_VERSION,
        "exported_at": stamp,
        "run_id": redact_text(str(raw_run.get("id", "unknown")), host_map),
        "bench_id": redact_text(str(raw_run.get("bench_id", "unknown")), host_map),
        "status": redact_text(str(raw_run.get("status", "succeeded")), host_map),
        "model": model_name,
        "hardware": hardware_name,
        "nodes": redacted_nodes,
        "provenance": provenance,
        "metrics": key_metrics,
        "results": redacted_results,
        "params": redacted_params,
        "metadata": redacted_metadata,
    }
    manifest["sha256"] = compute_manifest_sha256(manifest)
    return manifest


def _truncate(text: str, max_len: int) -> str:
    if len(text) <= max_len:
        return text
    return text[: max_len - 3] + "..."


def render_card_svg(manifest: Mapping[str, Any]) -> str:
    """Render a 1200x630 standalone SVG benchmark card in Sparkline's obsidian/indigo/warm-stone palette."""
    model = html.escape(_truncate(str(manifest.get("model", "Unknown model")), 52), quote=True)
    hardware_raw = str(manifest.get("hardware", "Unknown hardware"))
    hardware = html.escape(_truncate(hardware_raw, 64), quote=True)
    hardware_box = html.escape(_truncate(hardware_raw, 40), quote=True)
    bench_id_raw = str(manifest.get("bench_id", "benchmark"))
    bench_id = html.escape(bench_id_raw, quote=True)
    nodes = manifest.get("nodes", [])
    node_count = len(nodes) if isinstance(nodes, list) else 0
    node_label = f"{node_count} node" if node_count == 1 else f"{node_count} nodes"
    subtitle_parts = [hardware, f"bench: {bench_id}"]
    if node_count > 0:
        subtitle_parts.append(node_label)
    subtitle = "  |  ".join(subtitle_parts)

    terminal_meta_parts = [f"bench: {bench_id_raw}"]
    if node_count > 0:
        terminal_meta_parts.append(node_label)
    terminal_meta = html.escape(_truncate("  |  ".join(terminal_meta_parts), 44), quote=True)

    card_accents = ("#818cf8", "#d6c7b2", "#a5b4fc", "#34d399")
    metrics = manifest.get("metrics", [])
    metric_cards: list[str] = []
    if isinstance(metrics, list) and metrics:
        cols = 3
        card_w = 346
        card_h = 136
        gap_x = 25
        gap_y = 22
        start_x = 56
        start_y = 230
        for idx, item in enumerate(metrics[:6]):
            if not isinstance(item, Mapping):
                continue
            row = idx // cols
            col = idx % cols
            x = start_x + col * (card_w + gap_x)
            y = start_y + row * (card_h + gap_y)
            accent = card_accents[idx % len(card_accents)]
            label = html.escape(_truncate(str(item.get("label", item.get("metric", ""))), 28).upper())
            val = item.get("value")
            val_str = html.escape(_format_number(val) if isinstance(val, int | float) else str(val))
            unit = html.escape(_truncate(str(item.get("unit", "")), 16))
            metric_cards.append(
                f'    <g transform="translate({x},{y})">\n'
                f'      <rect width="{card_w}" height="{card_h}" rx="12" '
                f'fill="#0b0c0f" fill-opacity="0.88" stroke="#a5b4fc" stroke-opacity="0.16" '
                f'stroke-width="1.2"/>\n'
                f'      <rect x="0" y="14" width="4" height="{card_h - 28}" rx="2" fill="{accent}"/>\n'
                f'      <text x="22" y="36" fill="#94a3b8" '
                f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
                f'font-size="12" font-weight="600" letter-spacing="1.1">{label}</text>\n'
                f'      <text x="22" y="88" fill="#f8fafc" font-size="38" font-weight="700">'
                f"{val_str}</text>\n"
                f'      <text x="22" y="116" fill="{accent}" '
                f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
                f'font-size="14" font-weight="600">{unit}</text>\n'
                f"    </g>"
            )
    else:
        metric_cards.append(
            '    <g transform="translate(56,230)">\n'
            '      <rect width="1088" height="136" rx="12" fill="#0b0c0f" fill-opacity="0.88" '
            'stroke="#a5b4fc" stroke-opacity="0.16" stroke-width="1.2"/>\n'
            '      <rect x="0" y="14" width="4" height="108" rx="2" fill="#818cf8"/>\n'
            '      <text x="24" y="76" fill="#94a3b8" font-size="20">No numeric metrics recorded.</text>\n'
            "    </g>"
        )

    provenance = manifest.get("provenance", {})
    footer_parts: list[str] = []
    if isinstance(provenance, Mapping):
        if provenance.get("recipe_commit"):
            footer_parts.append(f"recipe {str(provenance['recipe_commit'])[:12]}")
        if provenance.get("model_rev"):
            footer_parts.append(f"model {str(provenance['model_rev'])[:12]}")
        if provenance.get("image_digest"):
            footer_parts.append(f"image {str(provenance['image_digest'])[:19]}")
    sha_short = str(manifest.get("sha256", ""))[:12]
    if sha_short:
        footer_parts.append(f"sha256 {sha_short}")
    footer_left = html.escape(_truncate("  |  ".join(footer_parts) or "Verified evidence bundle", 78))

    cards_svg = "\n".join(metric_cards)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" '
        'role="img" aria-label="Sparkline benchmark card">\n'
        "  <defs>\n"
        '    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">\n'
        '      <stop offset="0%" stop-color="#0b0d12"/>\n'
        '      <stop offset="52%" stop-color="#111521"/>\n'
        '      <stop offset="100%" stop-color="#171422"/>\n'
        "    </linearGradient>\n"
        '    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">\n'
        '      <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#e7e5e4" '
        'stroke-opacity="0.045" stroke-width="1"/>\n'
        "    </pattern>\n"
        '    <radialGradient id="glowIndigo" cx="18%" cy="16%" r="55%">\n'
        '      <stop offset="0%" stop-color="#6366f1" stop-opacity="0.28"/>\n'
        '      <stop offset="100%" stop-color="#6366f1" stop-opacity="0"/>\n'
        "    </radialGradient>\n"
        '    <radialGradient id="glowStone" cx="84%" cy="82%" r="50%">\n'
        '      <stop offset="0%" stop-color="#d6c7b2" stop-opacity="0.14"/>\n'
        '      <stop offset="100%" stop-color="#d6c7b2" stop-opacity="0"/>\n'
        "    </radialGradient>\n"
        '    <linearGradient id="wavePrimary" x1="0%" y1="0%" x2="100%" y2="0%">\n'
        '      <stop offset="0%" stop-color="#818cf8"/>\n'
        '      <stop offset="100%" stop-color="#d6c7b2"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="waveSecondary" x1="0%" y1="0%" x2="100%" y2="0%">\n'
        '      <stop offset="0%" stop-color="#6366f1"/>\n'
        '      <stop offset="100%" stop-color="#a5b4fc"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        '  <rect width="1200" height="630" fill="url(#bg)"/>\n'
        '  <rect width="1200" height="630" fill="url(#grid)"/>\n'
        '  <rect width="1200" height="630" fill="url(#glowIndigo)"/>\n'
        '  <rect width="1200" height="630" fill="url(#glowStone)"/>\n'
        '  <rect x="0" y="0" width="1200" height="3" fill="url(#wavePrimary)"/>\n'
        '  <g fill="none" stroke-linecap="round">\n'
        '    <path d="M -30 330 C 190 272, 380 388, 630 318 C 860 254, 1020 356, 1230 288" '
        'stroke="url(#wavePrimary)" stroke-width="1.8" stroke-opacity="0.18"/>\n'
        '    <path d="M -30 368 C 210 318, 430 412, 680 352 C 910 296, 1060 382, 1230 330" '
        'stroke="url(#waveSecondary)" stroke-width="1.4" stroke-opacity="0.13"/>\n'
        "  </g>\n"
        '  <g font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif">\n'
        '    <rect x="56" y="42" width="234" height="30" rx="15" fill="#1e1b4b" '
        'stroke="#6366f1" stroke-opacity="0.55" stroke-width="1.2"/>\n'
        '    <circle cx="74" cy="57" r="3.5" fill="#818cf8"/>\n'
        '    <text x="86" y="61" fill="#c7d2fe" '
        'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="11.5" font-weight="600" letter-spacing="1.2">SPARKLINE // BENCHMARK</text>\n'
        '    <g transform="translate(712,32)">\n'
        '      <rect width="432" height="82" rx="12" fill="#0b0c0f" fill-opacity="0.88" '
        'stroke="#a5b4fc" stroke-opacity="0.22" stroke-width="1.2"/>\n'
        '      <circle cx="18" cy="15" r="4" fill="#818cf8"/>\n'
        '      <circle cx="32" cy="15" r="4" fill="#d6c7b2"/>\n'
        '      <circle cx="46" cy="15" r="4" fill="#52525b"/>\n'
        '      <text x="62" y="19" fill="#c7d2fe" '
        'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="10.5" font-weight="600" letter-spacing="0.9">VERIFIED EVIDENCE</text>\n'
        '      <circle cx="344" cy="15" r="3.5" fill="#34d399"/>\n'
        '      <text x="408" y="19" text-anchor="end" fill="#34d399" '
        'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        'font-size="10.5" font-weight="700" letter-spacing="0.8">SHA-256</text>\n'
        '      <line x1="0" y1="30" x2="432" y2="30" stroke="#a5b4fc" stroke-opacity="0.14" '
        'stroke-width="1"/>\n'
        f'      <text x="18" y="51" fill="#f8fafc" '
        f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        f'font-size="12.5" font-weight="600">{hardware_box}</text>\n'
        f'      <text x="18" y="70" fill="#94a3b8" '
        f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        f'font-size="11">{terminal_meta}</text>\n'
        "    </g>\n"
        f'    <text x="56" y="156" fill="#f8fafc" font-size="38" font-weight="700">{model}</text>\n'
        f'    <text x="56" y="188" fill="#94a3b8" font-size="16">{subtitle}</text>\n'
        '    <line x1="56" y1="208" x2="1144" y2="208" stroke="#e7e5e4" stroke-opacity="0.10" '
        'stroke-width="1"/>\n'
        f"{cards_svg}\n"
        '    <line x1="56" y1="556" x2="1144" y2="556" stroke="#e7e5e4" stroke-opacity="0.10" '
        'stroke-width="1"/>\n'
        f'    <text x="56" y="592" fill="#94a3b8" '
        f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        f'font-size="13">{footer_left}</text>\n'
        f'    <text x="1144" y="592" text-anchor="end" fill="#a5b4fc" '
        f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
        f'font-size="14" font-weight="600">{SPARKLINE_SHORT_URL}</text>\n'
        "  </g>\n"
        "</svg>\n"
    )


def render_snippet_md(manifest: Mapping[str, Any]) -> str:
    """Render ready-to-paste GitHub / Hugging Face Markdown with badge and metrics table."""
    model = str(manifest.get("model", "Unknown model"))
    hardware = str(manifest.get("hardware", "Unknown hardware"))
    bench_id = str(manifest.get("bench_id", "benchmark"))
    sha_short = str(manifest.get("sha256", ""))[:12]

    lines: list[str] = [
        f"### {model} ({hardware})",
        "",
        f"![Sparkline benchmark card for {model}](card.svg)",
        "",
        "| Metric | Value | Unit |",
        "| --- | ---: | --- |",
    ]

    metrics = manifest.get("metrics", [])
    if isinstance(metrics, list) and metrics:
        for item in metrics:
            if not isinstance(item, Mapping):
                continue
            label = str(item.get("label", item.get("metric", "")))
            val = item.get("value")
            val_str = _format_number(val) if isinstance(val, int | float) else str(val)
            unit = str(item.get("unit", ""))
            lines.append(f"| {label} | {val_str} | {unit} |")
    else:
        lines.append("| Status | No numeric metrics | - |")

    provenance = manifest.get("provenance", {})
    meta_bits: list[str] = [f"Bench: `{bench_id}`"]
    recipe_link = ""
    if isinstance(provenance, Mapping):
        if provenance.get("recipe_repo"):
            repo = str(provenance["recipe_repo"])
            url = repo if repo.startswith(("http://", "https://")) else f"https://github.com/{repo}"
            recipe_link = f" | [Recipe]({url})"
        if provenance.get("recipe_commit"):
            meta_bits.append(f"Recipe commit: `{provenance['recipe_commit']}`")
        if provenance.get("model_rev"):
            meta_bits.append(f"Model rev: `{provenance['model_rev']}`")
        if provenance.get("image_digest"):
            meta_bits.append(f"Image: `{provenance['image_digest']}`")
    if sha_short:
        meta_bits.append(f"SHA-256: `{sha_short}`")

    badge = (
        "[![Verified with Sparkline]"
        "(https://img.shields.io/badge/Verified%20with-Sparkline-6366f1?style=flat-square)]"
        f"({SPARKLINE_REPO_URL})"
    )
    lines.extend(["", " | ".join(meta_bits), "", f"{badge}{recipe_link}", ""])
    return "\n".join(lines)


def _scan_leaks(text: str) -> list[str]:
    leaks = [category for _, category in scan(text, _EXPORT_CAPTURE)]
    for category, pattern in _EXTRA_LEAK_DETECTORS:
        if pattern.search(text):
            leaks.append(category)
    return leaks


def verify_bundle(bundle_dir: Path) -> bool:
    """Verify manifest SHA-256 integrity and confirm zero private identifiers leaked."""
    manifest_path = bundle_dir / "manifest.json"
    if not manifest_path.is_file():
        return False
    try:
        manifest_text = manifest_path.read_text(encoding="utf-8")
        manifest = json.loads(manifest_text)
    except (OSError, json.JSONDecodeError):
        return False

    if not isinstance(manifest, dict):
        return False

    recorded = manifest.get("sha256")
    if not isinstance(recorded, str) or not _SHA256_HEX_RE.match(recorded):
        return False

    expected = compute_manifest_sha256(manifest)
    if not hmac.compare_digest(recorded, expected):
        return False

    for name in ("manifest.json", "card.svg", "snippet.md"):
        path = bundle_dir / name
        if not path.is_file():
            continue
        try:
            content = path.read_text(encoding="utf-8")
        except OSError:
            return False
        if _scan_leaks(content):
            return False

    return True


def load_run_from_json(path: Path) -> dict[str, Any]:
    """Load a benchmark run JSON file."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected a JSON object")
    return data


def load_run_from_db(db_path: Path, run_id: str) -> dict[str, Any]:
    """Load a benchmark run by id from a Sparkline console SQLite database."""
    if not db_path.is_file():
        raise FileNotFoundError(f"database not found: {db_path}")
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        row = conn.execute("SELECT data FROM bench_runs WHERE id = ?", (run_id,)).fetchone()
    finally:
        conn.close()
    if row is None:
        raise KeyError(f"run id not found in {db_path}: {run_id}")
    data = json.loads(row[0])
    if not isinstance(data, dict):
        raise ValueError(f"run {run_id}: stored payload is not a JSON object")
    return data


def export_bundle(
    raw_run: Mapping[str, Any],
    out_dir: Path,
    *,
    recipe_repo: str | None = None,
    recipe_commit: str | None = None,
    image_digest: str | None = None,
    model_repo: str | None = None,
    model_rev: str | None = None,
    exported_at: str | None = None,
) -> dict[str, Any]:
    """Write manifest.json, card.svg, and snippet.md into out_dir."""
    manifest = build_manifest(
        raw_run,
        recipe_repo=recipe_repo,
        recipe_commit=recipe_commit,
        image_digest=image_digest,
        model_repo=model_repo,
        model_rev=model_rev,
        exported_at=exported_at,
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=True) + "\n",
        encoding="utf-8",
    )
    (out_dir / "card.svg").write_text(render_card_svg(manifest), encoding="utf-8")
    (out_dir / "snippet.md").write_text(render_snippet_md(manifest), encoding="utf-8")
    return manifest


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="sparkline export",
        description="Export a public-safe, redacted benchmark evidence bundle.",
    )
    p.add_argument("input", nargs="?", type=Path, help="Benchmark run JSON file.")
    p.add_argument("--input", dest="input_opt", type=Path, help="Benchmark run JSON file (optional flag).")
    p.add_argument("--db", type=Path, help="Sparkline console SQLite database path.")
    p.add_argument("--run-id", help="Benchmark run ID to load from --db.")
    p.add_argument("--out-dir", type=Path, default=Path("sparkline-evidence"), help="Output directory.")
    p.add_argument("--recipe-repo", help="Recipe repository (owner/repo or URL).")
    p.add_argument("--recipe-commit", help="Recipe git commit SHA.")
    p.add_argument("--image-digest", help="Container image digest.")
    p.add_argument("--model-repo", help="Model repository ID (e.g. org/model).")
    p.add_argument("--model-rev", help="Model revision or commit SHA.")
    p.add_argument("--verify", type=Path, help="Verify an existing evidence bundle directory and exit.")
    return p


def main(argv: list[str] | None = None) -> int:
    """CLI entry point for `sparkline export`."""
    args = _build_parser().parse_args(sys.argv[1:] if argv is None else argv)

    if args.verify is not None:
        ok = verify_bundle(args.verify)
        if ok:
            print(f"sparkline export: bundle verified ({args.verify})")
            return 0
        print(f"sparkline export: verification failed ({args.verify})", file=sys.stderr)
        return 1

    input_path: Path | None = args.input_opt or args.input
    if input_path is not None and (args.db is not None or args.run_id is not None):
        print("sparkline export: pass either a JSON file or --db with --run-id, not both", file=sys.stderr)
        return 2

    try:
        if input_path is not None:
            raw_run = load_run_from_json(input_path)
        elif args.db is not None and args.run_id:
            raw_run = load_run_from_db(args.db, args.run_id)
        else:
            print("sparkline export: provide a run JSON file or both --db and --run-id", file=sys.stderr)
            return 2
    except (OSError, ValueError, KeyError, sqlite3.Error) as exc:
        print(f"sparkline export: {exc}", file=sys.stderr)
        return 2

    manifest = export_bundle(
        raw_run,
        args.out_dir,
        recipe_repo=args.recipe_repo,
        recipe_commit=args.recipe_commit,
        image_digest=args.image_digest,
        model_repo=args.model_repo,
        model_rev=args.model_rev,
    )
    if not verify_bundle(args.out_dir):
        print(f"sparkline export: exported bundle failed privacy check ({args.out_dir})", file=sys.stderr)
        return 1

    print(f"sparkline export: wrote evidence bundle to {args.out_dir} (sha256={manifest['sha256'][:12]})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
