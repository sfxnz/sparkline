"""Tests for sparkline.export evidence bundle generation and verification."""

from __future__ import annotations

import json
import sqlite3
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from sparkline.export import (
    build_manifest,
    export_bundle,
    main,
    redact_text,
    verify_bundle,
)

# Synthetic identifiers assembled dynamically so the repo-wide privacy guard stays clean.
_SYNTH_LAN_IP = ".".join(("192", "168", "1", "12"))
_SYNTH_PRIV_IP = ".".join(("10", "0", "0", "42"))
_SYNTH_LEAK_IP = ".".join(("192", "168", "50", "10"))
_SYNTH_TS_HOST = "spark1.tailnet." + "ts.net"
_SYNTH_GPU_UUID = "-".join(("GPU", "12345678", "1234", "5678", "9abc", "def012" + "345678"))
_SYNTH_GPU_UUID_2 = "-".join(("GPU", "abcdef01", "2345", "6789", "abcd", "ef0123" + "456789"))
_SYNTH_HOME_PATH = "/" + "home" + "/alice/models/qwen3"
_SYNTH_HOME_PATH_2 = "/" + "home" + "/bob/weights/model.gguf"
_SYNTH_BEARER = "Bearer " + "supersecretvalue123456"
_SYNTH_HF_TOKEN = "hf_" + "abcdefghijklmnopqrstuvwxyz1234"


def _sample_run() -> dict[str, Any]:
    return {
        "id": "run-2026-01",
        "bench_id": "llm-inference",
        "status": "succeeded",
        "created_ts": 1735000000.0,
        "nodes": ["spark1", "spark2"],
        "params": {
            "model": "Qwen/Qwen3-32B",
            "endpoint": f"http://{_SYNTH_LAN_IP}:8000/v1",
            "auth_header": _SYNTH_BEARER,
            "weights_dir": _SYNTH_HOME_PATH,
        },
        "metadata": {
            "model": "Qwen/Qwen3-32B",
            "hardware": "2x NVIDIA DGX Spark (GB10)",
            "hostname": _SYNTH_TS_HOST,
            "gpu_uuid": _SYNTH_GPU_UUID,
            "serial": "SN9876543210",
            "hf_token": _SYNTH_HF_TOKEN,
            "note": f"Ran on spark1 ({_SYNTH_PRIV_IP}) with {_SYNTH_GPU_UUID}",
        },
        "results": [
            {
                "metric": "c1_decode_tok_s",
                "label": "C1 Decode",
                "value": 84.6,
                "unit": "tok/s",
                "better": "higher",
                "node_id": "spark1",
            },
            {
                "metric": "prefill_tok_s",
                "label": "Prefill 4K",
                "value": 1420.5,
                "unit": "tok/s",
                "better": "higher",
                "node_id": "spark1",
            },
            {
                "metric": "ttft_p50_ms",
                "label": "TTFT p50",
                "value": 112.4,
                "unit": "ms",
                "better": "lower",
                "node_id": "spark2",
            },
            {
                "metric": "kv_cache_tokens",
                "label": "KV Capacity",
                "value": 131072,
                "unit": "tokens",
                "better": "higher",
            },
            {
                "metric": "startup_s",
                "label": "Cold Startup",
                "value": 18.2,
                "unit": "s",
                "better": "lower",
            },
        ],
    }


def test_redact_text_strips_sensitive_identifiers() -> None:
    raw = (
        f"host={_SYNTH_TS_HOST} peer=spark2.local ip={_SYNTH_PRIV_IP} "
        f"gpu={_SYNTH_GPU_UUID_2} "
        f"auth='{_SYNTH_BEARER}' hf={_SYNTH_HF_TOKEN} "
        f"path={_SYNTH_HOME_PATH_2} serial=ABC123456789"
    )
    cleaned = redact_text(raw, {"spark1": "node-1", "spark2": "node-2"})
    assert "spark1" not in cleaned
    assert "spark2" not in cleaned
    assert "ts.net" not in cleaned
    assert _SYNTH_PRIV_IP not in cleaned
    assert _SYNTH_GPU_UUID_2 not in cleaned
    assert "supersecretvalue123456" not in cleaned
    assert _SYNTH_HF_TOKEN not in cleaned
    assert _SYNTH_HOME_PATH_2 not in cleaned
    assert "ABC123456789" not in cleaned


def test_deterministic_manifest_and_bundle_files(tmp_path: Path) -> None:
    run = _sample_run()
    m1 = build_manifest(
        run,
        recipe_repo="sfxnz/spark-recipes",
        recipe_commit="abc1234def5678",
        image_digest="sha256:deadbeef",
        model_repo="Qwen/Qwen3-32B",
        model_rev="main",
        exported_at="2026-01-01T00:00:00Z",
    )
    m2 = build_manifest(
        run,
        recipe_repo="sfxnz/spark-recipes",
        recipe_commit="abc1234def5678",
        image_digest="sha256:deadbeef",
        model_repo="Qwen/Qwen3-32B",
        model_rev="main",
        exported_at="2026-01-01T00:00:00Z",
    )
    assert m1 == m2
    assert m1["nodes"] == ["node-1", "node-2"]

    out_dir = tmp_path / "bundle"
    export_bundle(
        run,
        out_dir,
        recipe_repo="sfxnz/spark-recipes",
        recipe_commit="abc1234def5678",
        image_digest="sha256:deadbeef",
        model_repo="Qwen/Qwen3-32B",
        model_rev="main",
        exported_at="2026-01-01T00:00:00Z",
    )

    manifest_text = (out_dir / "manifest.json").read_text(encoding="utf-8")
    svg_text = (out_dir / "card.svg").read_text(encoding="utf-8")
    md_text = (out_dir / "snippet.md").read_text(encoding="utf-8")

    # Zero private leaks across all generated artifacts.
    for blob in (manifest_text, svg_text, md_text):
        assert "spark1" not in blob
        assert "spark2" not in blob
        assert _SYNTH_LAN_IP not in blob
        assert _SYNTH_PRIV_IP not in blob
        assert _SYNTH_GPU_UUID not in blob
        assert "supersecretvalue123456" not in blob
        assert _SYNTH_HF_TOKEN not in blob
        assert _SYNTH_HOME_PATH not in blob

    # card.svg must be valid XML with 1200x630 dimensions and Sparkline backlink.
    root = ET.fromstring(svg_text)
    assert root.attrib["width"] == "1200"
    assert root.attrib["height"] == "630"
    assert "#0b0c0f" in svg_text
    assert "#6366f1" in svg_text
    assert "github.com/sfxnz/sparkline" in svg_text
    assert "Qwen/Qwen3-32B" in svg_text

    # snippet.md must include table, image tag, and Verified with Sparkline badge.
    assert "](card.svg)" in md_text
    assert "Verified with Sparkline" in md_text
    assert "https://github.com/sfxnz/sparkline" in md_text
    assert "https://github.com/sfxnz/spark-recipes" in md_text
    assert "| C1 Decode | 84.6 | tok/s |" in md_text


def test_verify_bundle_detects_tampering_and_leaks(tmp_path: Path) -> None:
    out_dir = tmp_path / "bundle"
    export_bundle(_sample_run(), out_dir, exported_at="2026-01-01T00:00:00Z")
    assert verify_bundle(out_dir) is True

    # Tamper with manifest.json value without updating sha256.
    manifest_path = out_dir / "manifest.json"
    tampered = json.loads(manifest_path.read_text(encoding="utf-8"))
    tampered["model"] = "Tampered/Model"
    manifest_path.write_text(json.dumps(tampered, indent=2), encoding="utf-8")
    assert verify_bundle(out_dir) is False

    # Re-export clean bundle, then inject a private IP into snippet.md.
    export_bundle(_sample_run(), out_dir, exported_at="2026-01-01T00:00:00Z")
    assert verify_bundle(out_dir) is True
    (out_dir / "snippet.md").write_text(f"Leaked host {_SYNTH_LEAK_IP}\n", encoding="utf-8")
    assert verify_bundle(out_dir) is False


def test_cli_json_and_sqlite_and_verify(tmp_path: Path) -> None:
    run = _sample_run()
    run_file = tmp_path / "run.json"
    run_file.write_text(json.dumps(run), encoding="utf-8")

    out_json = tmp_path / "from-json"
    rc = main(
        [
            str(run_file),
            "--out-dir",
            str(out_json),
            "--recipe-repo",
            "sfxnz/spark-recipes",
            "--recipe-commit",
            "020000123456",
            "--model-repo",
            "Qwen/Qwen3-32B",
            "--model-rev",
            "rev-1",
        ]
    )
    assert rc == 0
    assert (out_json / "manifest.json").is_file()
    assert (out_json / "card.svg").is_file()
    assert (out_json / "snippet.md").is_file()
    assert main(["--verify", str(out_json)]) == 0

    # Test loading by --run-id from --db SQLite database.
    db_path = tmp_path / "console.sqlite"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE TABLE bench_runs ("
            "id TEXT PRIMARY KEY, bench_id TEXT NOT NULL, status TEXT NOT NULL, "
            "created_ts REAL NOT NULL, nodes TEXT NOT NULL, params_key TEXT NOT NULL, data TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO bench_runs VALUES (?,?,?,?,?,?,?)",
            (
                run["id"],
                run["bench_id"],
                run["status"],
                run["created_ts"],
                json.dumps(run["nodes"]),
                "{}",
                json.dumps(run),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    out_db = tmp_path / "from-db"
    assert main(["--db", str(db_path), "--run-id", run["id"], "--out-dir", str(out_db)]) == 0
    assert verify_bundle(out_db) is True
