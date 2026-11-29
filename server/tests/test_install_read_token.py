"""Tests for deploy/install.sh agent --read-token, --generate-read-token, and SPARKLINE_READ_TOKEN."""

from __future__ import annotations

import os
import pty
import re
import subprocess
import tomllib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
INSTALL_SH = REPO / "deploy/install.sh"
SAMPLE_READ_TOKEN = "read-token-0123456789abcdef"


def run_install(
    *args: str, env: dict[str, str] | None = None, check: bool = True
) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    merged.pop("SPARKLINE_READ_TOKEN", None)
    merged.pop("SPARKLINE_AGENT_TOKEN", None)
    if env:
        merged.update(env)
    return subprocess.run(
        ["bash", str(INSTALL_SH), *args],
        capture_output=True,
        text=True,
        env=merged,
        check=check,
    )


def _run_install_agent_summary(
    tmp_path: Path, *args: str, env: dict[str, str] | None = None, use_tty: bool = False
) -> tuple[str, str, Path]:
    """Run install.sh's real config/summary functions under --destdir with system/pip side effects stubbed."""
    lines = INSTALL_SH.read_text().splitlines()
    # Keep everything up to the top-level dispatch block so parse/validation/functions run verbatim.
    cut = next(i for i, line in enumerate(lines) if line.startswith("if [[ $DRY_RUN == 1 ]]; then"))
    body = "\n".join(lines[:cut])
    tmp_path.mkdir(parents=True, exist_ok=True)
    harness = tmp_path / "harness.sh"
    harness.write_text(
        "#!/usr/bin/env bash\n"
        f"{body}\n"
        "check_platform() { :; }\n"
        "install_code() { :; }\n"
        "link_commands() { :; }\n"
        "install_units() { :; }\n"
        "start_unit() { :; }\n"
        "service_url() { printf 'http://127.0.0.1:9750'; }\n"
        "wait_healthy() { :; }\n"
        "install_agent\n"
    )
    merged = os.environ.copy()
    merged.pop("SPARKLINE_READ_TOKEN", None)
    merged.pop("SPARKLINE_AGENT_TOKEN", None)
    if env:
        merged.update(env)
    cmd = ["bash", str(harness), "agent", "--destdir", str(tmp_path), "--yes", *args]
    if not use_tty:
        r = subprocess.run(cmd, capture_output=True, text=True, env=merged, check=True)
        return r.stdout, r.stderr, tmp_path / "etc/sparkline/agent.toml"

    master_fd, slave_fd = pty.openpty()
    err_r, err_w = os.pipe()
    proc = subprocess.Popen(cmd, stdout=slave_fd, stderr=err_w, env=merged, close_fds=True)
    os.close(slave_fd)
    os.close(err_w)
    out_chunks: list[bytes] = []
    while True:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out_chunks.append(chunk)
    os.close(master_fd)
    err_bytes = os.read(err_r, 65536)
    os.close(err_r)
    rc = proc.wait()
    assert rc == 0
    return b"".join(out_chunks).decode(), err_bytes.decode(), tmp_path / "etc/sparkline/agent.toml"


def test_dry_run_generate_read_token_and_redaction(tmp_path: Path) -> None:
    out_default = run_install("agent", "--destdir", str(tmp_path), "--dry-run", "--yes").stdout
    assert '# read_token = ""' in out_default

    out_gen = run_install(
        "agent", "--destdir", str(tmp_path), "--generate-read-token", "--dry-run", "--yes"
    ).stdout
    assert 'read_token = "<generated>"' in out_gen

    out_flag = run_install(
        "agent", "--destdir", str(tmp_path), "--read-token", SAMPLE_READ_TOKEN, "--dry-run", "--yes"
    ).stdout
    assert 'read_token = "<hidden>"' in out_flag
    assert SAMPLE_READ_TOKEN not in out_flag

    out_env = run_install(
        "agent",
        "--destdir",
        str(tmp_path),
        "--dry-run",
        "--yes",
        env={"SPARKLINE_READ_TOKEN": SAMPLE_READ_TOKEN},
    ).stdout
    assert 'read_token = "<hidden>"' in out_env
    assert SAMPLE_READ_TOKEN not in out_env


def test_existing_agent_toml_is_never_overwritten_and_warns(tmp_path: Path) -> None:
    etc = tmp_path / "etc/sparkline"
    etc.mkdir(parents=True)
    cfg = etc / "agent.toml"
    original = 'token = "existing-agent-token-12345"\n'
    cfg.write_text(original)

    for extra_args, extra_env in [
        (["--read-token", SAMPLE_READ_TOKEN], None),
        (["--generate-read-token"], None),
        ([], {"SPARKLINE_READ_TOKEN": SAMPLE_READ_TOKEN}),
    ]:
        r = run_install("agent", "--destdir", str(tmp_path), "--dry-run", "--yes", *extra_args, env=extra_env)
        assert cfg.read_text() == original
        assert "kept existing config (never overwritten)" in r.stdout
        assert "--read-token/--generate-read-token ignored" in r.stderr


@pytest.mark.parametrize(
    ("args", "env"),
    [
        (["agent", "--read-token", "short"], None),
        (["agent"], {"SPARKLINE_READ_TOKEN": "short"}),
        (["agent", "--read-token", "bad token with spaces!"], None),
        (["agent", "--read-token", SAMPLE_READ_TOKEN, "--generate-read-token"], None),
        (["agent", "--generate-read-token"], {"SPARKLINE_READ_TOKEN": SAMPLE_READ_TOKEN}),
        (["console", "--nodes", "n1=http://192.0.2.11:9750", "--read-token", SAMPLE_READ_TOKEN], None),
        (["console", "--nodes", "n1=http://192.0.2.11:9750", "--generate-read-token"], None),
        (["uninstall", "--read-token", SAMPLE_READ_TOKEN], None),
        (["uninstall", "--generate-read-token"], None),
    ],
)
def test_invalid_read_token_options_fail(tmp_path: Path, args: list[str], env: dict[str, str] | None) -> None:
    r = run_install(*args, "--destdir", str(tmp_path), "--dry-run", "--yes", env=env, check=False)
    assert r.returncode != 0
    assert "install.sh: error:" in r.stderr


def test_install_agent_writes_config_and_formats_summary_tty_vs_piped(tmp_path: Path) -> None:
    # Default: no read_token -> summary stays unchanged (no "Read token:")
    out_none, _, cfg_none = _run_install_agent_summary(tmp_path / "none")
    assert '# read_token = ""' in cfg_none.read_text()
    assert "read_token" not in tomllib.loads(cfg_none.read_text())
    assert "Read token:" not in out_none

    # --generate-read-token (piped): writes generated token and redacts summary line
    out_pipe, _, cfg_pipe = _run_install_agent_summary(tmp_path / "pipe", "--generate-read-token")
    parsed_pipe = tomllib.loads(cfg_pipe.read_text())
    assert re.fullmatch(r"[A-Za-z0-9_-]{16,256}", parsed_pipe["read_token"])
    assert "    Read token:   not printed, because this output is not a terminal. To read it:" in out_pipe
    assert f"                  sudo grep ^read_token {cfg_pipe}" in out_pipe
    assert parsed_pipe["read_token"] not in out_pipe

    # --read-token (TTY): writes token and prints it directly in summary
    out_tty, _, cfg_tty = _run_install_agent_summary(
        tmp_path / "tty", "--read-token", SAMPLE_READ_TOKEN, use_tty=True
    )
    assert tomllib.loads(cfg_tty.read_text())["read_token"] == SAMPLE_READ_TOKEN
    assert f"Read token:   {SAMPLE_READ_TOKEN}" in out_tty

    # Re-run when agent.toml exists: CONFIG_KEPT=1 -> warns and omits Read token summary line
    out_kept, err_kept, _ = _run_install_agent_summary(
        tmp_path / "tty", "--read-token", "another-read-token-0123456"
    )
    assert tomllib.loads(cfg_tty.read_text())["read_token"] == SAMPLE_READ_TOKEN
    assert "--read-token/--generate-read-token ignored" in err_kept
    assert "Read token:" not in out_kept
