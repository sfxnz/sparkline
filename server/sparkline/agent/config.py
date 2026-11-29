"""Agent configuration. Precedence: CLI flag > ``SPARKLINE_*`` environment variable > TOML file
(``--config``, ``$SPARKLINE_CONFIG`` or /etc/sparkline/agent.toml) > default."""

from __future__ import annotations

import os
import re
import socket
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field, fields

DEFAULT_PATH = "/etc/sparkline/agent.toml"
DEFAULT_BENCH_IMAGE = "nvcr.io/nvidia/pytorch:26.07-py3"
_IMAGE_RE = re.compile(r"^[A-Za-z0-9][\w.\-/:@]{0,254}$")
_HEADER_SAFE = re.compile(r"^[\x20-\x7e]+$")
_GITHUB_OWNER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")


def default_data_dir() -> str:
    sys_dir = "/var/lib/sparkline-agent"
    if os.path.isdir(sys_dir) and os.access(sys_dir, os.W_OK):
        return sys_dir
    return os.path.expanduser("~/.local/share/sparkline-agent")


@dataclass(frozen=True)
class Target:
    port: int
    api_key: str | None = field(default=None, repr=False)


@dataclass
class AgentConfig:
    node_id: str = field(default_factory=lambda: socket.gethostname().split(".")[0])
    bind: str = "auto"
    port: int = 9750
    token: str = ""
    read_token: str = field(default="", repr=False)
    interval_ms: int = 1000
    data_dir: str = field(default_factory=default_data_dir)
    ring_seconds: int = 900
    retention_10s_days: float = 7
    retention_60s_days: float = 30
    procs_interval_s: float = 5
    peers: dict[str, str | list[str]] = field(default_factory=dict)  # node_id -> IP(s): interconnect peer
    include_virtual: bool = False
    allow_public: bool = False
    bench_image: str = DEFAULT_BENCH_IMAGE  # container image for GPU benchmarks
    bench_work_dir: str = ""  # scratch for benchmark files; default <data_dir>/bench-work
    bench_payload_device: str = "cuda"  # "cpu": code-path smoke test of GPU payloads
    model_server_discovery: bool = True  # false: look only at the servers listed under [[model_servers]]
    model_servers: list[dict] = field(default_factory=list)  # [{port, api_key?}], read through targets()
    serve: bool = False  # run recipes on this node; install.sh agent --enable-serving turns it on
    serve_owners: list[str] = field(default_factory=lambda: ["sfxnz"])  # GitHub owners whose recipes it runs
    serve_hf_cache: str = ""  # the Hugging Face cache recipes use; default <data_dir>/serve/hf-cache
    hf_token: str = field(default="", repr=False)  # for gated models; it stays on this node

    def validate(self) -> None:
        if not 250 <= self.interval_ms <= 5000:
            raise ValueError(f"interval_ms must be between 250 and 5000 (got {self.interval_ms})")
        if self.token and len(self.token) < 16:
            raise ValueError("token must be at least 16 characters (install.sh generates one)")
        if not isinstance(self.read_token, str):
            raise ValueError("read_token must be a string")
        if self.read_token and len(self.read_token) < 16:
            raise ValueError("read_token must be at least 16 characters")
        if not 1 <= self.port <= 65535:
            raise ValueError(f"port out of range: {self.port}")
        if self.ring_seconds < 10 or self.procs_interval_s < 1:
            raise ValueError("ring_seconds must be >= 10 and procs_interval_s >= 1")
        if not _IMAGE_RE.match(self.bench_image):
            raise ValueError(f"bench_image is not a valid image reference: {self.bench_image!r}")
        if self.bench_payload_device not in ("cuda", "cpu"):
            raise ValueError(f"bench_payload_device must be cuda or cpu (got {self.bench_payload_device!r})")
        if not isinstance(self.model_server_discovery, bool):
            raise ValueError("model_server_discovery must be true or false")
        if not isinstance(self.serve, bool):
            raise ValueError("serve must be true or false")
        if not isinstance(self.serve_owners, list) or not all(
            isinstance(o, str) and _GITHUB_OWNER.match(o) for o in self.serve_owners
        ):
            raise ValueError('serve_owners must be a list of GitHub user or organisation names, ["sfxnz"]')
        # A colon would split the `-v host:container` the cache is mounted with.
        if not isinstance(self.serve_hf_cache, str) or (
            self.serve_hf_cache and (not os.path.isabs(self.serve_hf_cache) or ":" in self.serve_hf_cache)
        ):
            raise ValueError("serve_hf_cache must be an absolute path with no colon")
        if not isinstance(self.hf_token, str) or (
            self.hf_token and not re.fullmatch(r"[\x21-\x7e]+", self.hf_token)
        ):
            raise ValueError("hf_token must be printable ASCII text with no space")
        self.targets()

    def targets(self) -> list[Target]:
        if not isinstance(self.model_servers, list) or not all(
            isinstance(t, dict) for t in self.model_servers
        ):
            raise ValueError("model_servers must be a list of tables, written as [[model_servers]]")
        out: list[Target] = []
        for table in self.model_servers:
            if unknown := set(table) - {"port", "api_key"}:
                raise ValueError(f"unknown keys in [[model_servers]]: {', '.join(sorted(unknown))}")
            port, key = table.get("port"), table.get("api_key")
            if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
                raise ValueError("[[model_servers]] needs a port between 1 and 65535")
            if key is not None and not (isinstance(key, str) and key.strip() and _HEADER_SAFE.match(key)):
                raise ValueError(f"[[model_servers]] port {port}: api_key must be printable ASCII text")
            if any(t.port == port for t in out):
                raise ValueError(f"[[model_servers]] lists port {port} twice")
            out.append(Target(port, key))
        return out

    @property
    def bench_dir(self) -> str:
        return self.bench_work_dir or os.path.join(self.data_dir, "bench-work")

    @property
    def hf_cache_dir(self) -> str:
        return self.serve_hf_cache or os.path.join(self.data_dir, "serve", "hf-cache")


def env_overrides(env: Mapping[str, str]) -> dict:
    """Config values from ``SPARKLINE_*`` variables (empty ones count as unset). The agent's token is the
    shared agent token: ``SPARKLINE_AGENT_TOKEN``, or ``SPARKLINE_TOKEN`` when that is not set."""
    out: dict = {}
    for key, names in {
        "token": ("SPARKLINE_AGENT_TOKEN", "SPARKLINE_TOKEN"),
        "read_token": ("SPARKLINE_READ_TOKEN",),
        "bind": ("SPARKLINE_BIND",),
        "port": ("SPARKLINE_PORT",),
        "data_dir": ("SPARKLINE_DATA_DIR",),
        "hf_token": ("SPARKLINE_HF_TOKEN",),
        "serve": ("SPARKLINE_SERVE",),
    }.items():
        name = next((n for n in names if env.get(n)), None)
        if name is not None:
            out[key] = env[name]
    if "port" in out:
        try:
            out["port"] = int(out["port"])
        except ValueError:
            raise ValueError(f"SPARKLINE_PORT must be a port number (got {out['port']!r})") from None
    if "serve" in out:
        # The variable can only turn serving on: the serving drop-in of install.sh sets it.
        if out["serve"] != "1":
            raise ValueError(f"SPARKLINE_SERVE must be 1 (got {out['serve']!r})")
        out["serve"] = True
    return out


def load_config(
    path: str | None = None, overrides: dict | None = None, env: Mapping[str, str] | None = None
) -> AgentConfig:
    """``overrides`` are CLI flags (None = not given). ``env`` is the process environment (None: ignored)."""
    data: dict = {}
    if path is None and env:
        path = env.get("SPARKLINE_CONFIG") or None
    if path is None and os.path.exists(DEFAULT_PATH):
        path = DEFAULT_PATH
    if path is not None:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    known = {f.name for f in fields(AgentConfig)}
    unknown = set(data) - known
    if unknown:
        raise ValueError(f"unknown config keys in {path}: {', '.join(sorted(unknown))}")
    data.update(env_overrides(env or {}))
    data.update({k: v for k, v in (overrides or {}).items() if v is not None})
    cfg = AgentConfig(**data)
    cfg.validate()
    return cfg
