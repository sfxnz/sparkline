"""sparkline-agent CLI entry point."""

from __future__ import annotations

import argparse
import ipaddress
import logging
import os
import sys
from pathlib import Path

import uvicorn

from ..common import logsafe
from ..common.netutil import resolve_bind
from ..common.version import format_cli_version
from . import recommend
from .app import create_app
from .bench.runner import BenchRunner
from .bench.specs import is_gb10
from .config import load_config
from .info import Collectors
from .sampler import Sampler
from .serve import ServeRunner
from .sources import live
from .store import Store

log = logging.getLogger("sparkline-agent")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="sparkline-agent", description="Sparkline node agent")
    p.add_argument(
        "--config", help="TOML config (default $SPARKLINE_CONFIG, else /etc/sparkline/agent.toml if present)"
    )
    p.add_argument("--bind", help='IP to listen on, or "auto" (default-route interface IP)')
    p.add_argument("--port", type=int)
    p.add_argument("--interval-ms", type=int, help="sample interval, 250..5000")
    p.add_argument("--data-dir")
    p.add_argument("--token", help="bearer token (prefer the config file: argv is visible to other users)")
    p.add_argument(
        "--read-token",
        help="read-only bearer token (prefer the config file: argv is visible to other users)",
    )
    p.add_argument("--node-id")
    p.add_argument(
        "--allow-public", action="store_true", default=None, help="allow binding public addresses or 0.0.0.0"
    )
    p.add_argument("--log-level", default="info", choices=["debug", "info", "warning", "error"])
    p.add_argument("--version", action="version", version=format_cli_version("sparkline-agent"))
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    a = parse_args(argv)
    logging.basicConfig(level=a.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logsafe.install()  # no bearer token in the log, even at debug
    try:
        cfg = load_config(
            a.config,
            {
                "bind": a.bind,
                "port": a.port,
                "interval_ms": a.interval_ms,
                "data_dir": a.data_dir,
                "token": a.token,
                "read_token": a.read_token,
                "node_id": a.node_id,
                "allow_public": a.allow_public,
            },
            env=os.environ,
        )
        host = resolve_bind(cfg.bind, cfg.allow_public)
    except (OSError, ValueError) as e:
        log.error("%s", e)
        return 2
    if not cfg.token:
        if not ipaddress.ip_address(host).is_loopback:
            log.error(
                "Refusing to start on %s without a token. Set `token` in the config or SPARKLINE_AGENT_TOKEN",
                host,
            )
            return 2
        log.warning("No token configured: API is unauthenticated (allowed only because bind is loopback)")

    collectors = Collectors(cfg, live())
    try:
        info = collectors.node_info(cfg)
        sampler = Sampler(
            cfg.node_id,
            collectors.ordered(),
            cfg.interval_ms,
            cfg.ring_seconds,
            Store(cfg.data_dir),
            cfg.retention_10s_days,
            cfg.retention_60s_days,
        )
        bench = BenchRunner(
            cfg.node_id,
            lambda: info,
            sampler.latest_getter() if hasattr(sampler, "latest_getter") else (lambda: sampler.latest),
            sampler.publish,
            cfg.bench_image,
            cfg.bench_dir,
            payload_device=cfg.bench_payload_device,
        )
        # Test seam: a staged root, as for sparkline update.
        root = Path(os.environ.get("SPARKLINE_UPDATE_ROOT") or "/")
        serve = ServeRunner(
            cfg.node_id,
            lambda: info,
            sampler.publish,
            bench,
            enabled=cfg.serve,
            owners=cfg.serve_owners,
            data_dir=cfg.data_dir,
            hf_cache=cfg.hf_cache_dir,
            hf_token=cfg.hf_token,
        )
        app = create_app(
            sampler,
            lambda: info,
            cfg.token,
            bench=bench,
            serve=serve,
            close=collectors.close,
            update_root=root,
            machine=recommend.Host(root, is_gb10(info), lambda: recommend.gpu_clock(sampler.latest)),
            read_token=cfg.read_token,
        )
        log.info(
            "sparkline-agent %s node=%s listening on %s:%d, interval %d ms, data %s",
            info.agent_version,
            cfg.node_id,
            host,
            cfg.port,
            cfg.interval_ms,
            cfg.data_dir,
        )
        collectors.start()
        uvicorn.run(
            app, host=host, port=cfg.port, log_level=a.log_level, access_log=False, ws_ping_interval=None
        )
    finally:
        # Idempotent: also called from lifespan shutdown, and ensures cleanup if uvicorn exits early.
        collectors.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
