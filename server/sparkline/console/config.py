"""Console configuration. Precedence: CLI flag > ``SPARKLINE_*`` environment variable > TOML file
(``--config``, ``$SPARKLINE_CONFIG`` or /etc/sparkline/console.toml) > default."""

from __future__ import annotations

import ipaddress
import os
import tomllib
from collections.abc import Mapping
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..common.schema import ConsoleSettings
from .notify import NotifyConfig

DEFAULT_CONFIG = Path("/etc/sparkline/console.toml")
# console/config.py -> console -> sparkline -> server -> <repo>
REPO_WEB_DIST = Path(__file__).resolve().parents[3] / "web" / "dist"


class NodeConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    url: str  # http://192.168.1.11:9750


class ConsoleConfig(BaseModel):
    # On the outermost model: set only on NotifyConfig, a load error still prints the channel url.
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    bind: str = "auto"
    port: int = 9700
    token: str = ""  # browser token
    agent_token: str = ""
    metrics_token: str = ""  # opens GET /metrics and nothing else, for a Prometheus credentials file
    bench_token: str = ""  # scoped automation token: benchmark read/run/cancel + cluster/telemetry read only
    nodes: list[NodeConfig] = Field(default_factory=list)
    data_dir: Path | None = None
    web_dist: Path = REPO_WEB_DIST
    settings: ConsoleSettings = Field(default_factory=ConsoleSettings)
    # Reverse proxies (IPs or CIDRs) whose X-Forwarded-For / -Proto are believed: behind a TLS proxy the
    # session cookie is then Secure, and sign-in limits count the real client, not the proxy.
    trusted_proxies: list[str] = Field(default_factory=list)
    # "Will it fit?" may read a public model's size from https://huggingface.co when the user presses
    # Look up. False for sites with no internet: the facts are then entered by hand.
    hf_lookup: bool = True
    notify: list[NotifyConfig] = Field(default_factory=list)
    # The Recipes page lists the public repositories of this GitHub account. false turns the page off, and
    # with it every request the console makes to GitHub and Hugging Face.
    recipes: bool = True
    recipe_owner: str = Field(default="sfxnz", pattern=r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")

    @field_validator("notify")
    @classmethod
    def _unique_names(cls, v: list[NotifyConfig]) -> list[NotifyConfig]:
        seen: set[str] = set()
        for c in v:
            if c.name in seen:
                raise ValueError(f"notify {c.name!r} appears twice")
            seen.add(c.name)
        return v

    @field_validator("trusted_proxies")
    @classmethod
    def _proxies(cls, v: list[str]) -> list[str]:
        for p in v:
            try:
                ipaddress.ip_network(p, strict=False)
            except ValueError:
                raise ValueError(f"{p!r} is not an IP address or network (e.g. 127.0.0.1)") from None
        return v


def default_data_dir() -> Path:
    system = Path("/var/lib/sparkline")
    if os.access(system, os.W_OK) or (not system.exists() and os.access(system.parent, os.W_OK)):
        return system
    return Path.home() / ".local/share/sparkline"


ENV_KEYS = {
    "SPARKLINE_TOKEN": "token",
    "SPARKLINE_AGENT_TOKEN": "agent_token",
    "SPARKLINE_METRICS_TOKEN": "metrics_token",
    "SPARKLINE_BENCH_TOKEN": "bench_token",
    "SPARKLINE_BIND": "bind",
    "SPARKLINE_PORT": "port",
    "SPARKLINE_DATA_DIR": "data_dir",
}


def load_config(path: Path | None, env: Mapping[str, str] | None = None) -> ConsoleConfig:
    """Load the TOML file and apply ``SPARKLINE_*`` variables from ``env`` (None: ignored; empty values count
    as unset). ``path=None`` means ``$SPARKLINE_CONFIG``, else the default path, which may be absent."""
    env = env or {}
    if path is None and env.get("SPARKLINE_CONFIG"):
        path = Path(env["SPARKLINE_CONFIG"])
    data: dict = {}
    if path is not None:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    else:
        # An unreadable default counts as absent. On Python 3.12 and 3.13, Path.exists() raises
        # PermissionError when it cannot search /etc/sparkline. From 3.14 it returns False.
        # An explicit --config or $SPARKLINE_CONFIG path still fails loudly.
        try:
            if DEFAULT_CONFIG.exists():
                with open(DEFAULT_CONFIG, "rb") as f:
                    data = tomllib.load(f)
        except OSError:
            data = {}
    unknown = [k for k in data if k not in ConsoleConfig.model_fields]
    settings, nodes, notify = data.get("settings"), data.get("nodes"), data.get("notify")
    if isinstance(settings, dict):
        unknown += [f"settings.{k}" for k in settings if k not in ConsoleSettings.model_fields]
    if isinstance(nodes, list):
        for i, node in enumerate(nodes):
            if isinstance(node, dict):
                unknown += [f"nodes.{i}.{k}" for k in node if k not in NodeConfig.model_fields]
    if isinstance(notify, list):
        for i, channel in enumerate(notify):
            if isinstance(channel, dict):
                unknown += [f"notify.{i}.{k}" for k in channel if k not in NotifyConfig.model_fields]
    if unknown:
        raise ValueError(f"unknown config keys in {path or DEFAULT_CONFIG}: {', '.join(unknown)}")
    data.update({key: env[name] for name, key in ENV_KEYS.items() if env.get(name)})
    return ConsoleConfig.model_validate(data)
