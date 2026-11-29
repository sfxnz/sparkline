"""Package version and optional build commit metadata."""

from __future__ import annotations

import importlib.metadata
import os
import re
from collections.abc import Mapping

_SHA_RE = re.compile(r"[0-9a-f]{7,40}")

try:
    PACKAGE_VERSION = importlib.metadata.version("sparkline")
except importlib.metadata.PackageNotFoundError:  # pragma: no cover
    PACKAGE_VERSION = "0.0.0"


def read_build_sha(env: Mapping[str, str] = os.environ) -> str | None:
    """Return the normalized 12-char build SHA from SPARKLINE_BUILD_SHA, or None."""
    raw = env.get("SPARKLINE_BUILD_SHA", "").strip().lower()
    if _SHA_RE.fullmatch(raw):
        return raw[:12]
    return None


BUILD_SHA = read_build_sha()


def format_cli_version(prog: str, version: str = PACKAGE_VERSION, build_sha: str | None = BUILD_SHA) -> str:
    """Format the ``--version`` output for a Sparkline CLI command."""
    if build_sha:
        return f"{prog} {version} ({build_sha})"
    return f"{prog} {version}"
