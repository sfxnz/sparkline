# Sparkline

[![CI](https://github.com/sfxnz/sparkline/actions/workflows/ci.yml/badge.svg)](https://github.com/sfxnz/sparkline/actions/workflows/ci.yml)
[![Release v0.6.0](https://img.shields.io/badge/release-v0.6.0-6366f1.svg)](https://github.com/sfxnz/sparkline/releases/tag/v0.6.0)
[![GHCR](https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-24292f.svg)](https://github.com/sfxnz/sparkline/pkgs/container/sparkline)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Self-hosted GPU telemetry, capacity planning, and reproducible LLM benchmarks for NVIDIA DGX Spark (GB10) clusters and Linux GPU workstations. Sparkline samples GPU, unified memory, CPU, ConnectX-7 RoCE, and NVMe counters at 1 Hz, labels unsupported hardware counters honestly instead of showing zero, and exports verifiable benchmark cards.

![Sparkline cluster overview, dark theme](docs/screenshots/overview-dark.png)

| | |
|---|---|
| ![LLM concurrency sweep and capacity planner](docs/screenshots/bench-sweep-light.png) | ![Will it fit? Coding agent context planner](docs/screenshots/coding-agents-light.png) |
| **Benchmark suite:** concurrency sweeps, p95 TTFT, and p10 decode targets | **Fit planner:** plan coding-agent context across 1 or 2 nodes |
| ![DeepSeek 1214 memory plan, light theme](docs/screenshots/deepseek-1214-light.png) | ![Live alerts and event timeline](docs/screenshots/alerts-dark.png) |
| **Light theme:** DeepSeek 1214 vLLM fit and headroom analysis | **Alerts & diagnostics:** thermal episodes, stalls, and event history |

## Try it in 15 seconds (no Spark needed)

Run a simulated 3-node cluster on any x86_64 or arm64 machine with Docker:

```sh
docker run --rm -p 127.0.0.1:9701:9700 ghcr.io/sfxnz/sparkline --demo --demo-speed 6
```

Open [http://127.0.0.1:9701](http://127.0.0.1:9701). No sign-in is required. At `--demo-speed 6`, live telemetry, a thermal episode on `spark1`, a stalled stream on `spark2`, an offline recovery on `spark3`, and seeded benchmark cards appear within seconds. Press `Ctrl+C` to stop.

To simulate a DGX Spark cluster alongside a 4-GPU x86 NVIDIA workstation, add `--demo-mixed`:

```sh
docker run --rm -p 127.0.0.1:9701:9700 ghcr.io/sfxnz/sparkline --demo-mixed --demo-speed 6
```

`:latest` tracks the latest stable release; use `:main` for unreleased builds. To run the demo without Docker, see [DEV.md](DEV.md).

## Why Sparkline

| Capability | Sparkline | `nvtop` | DCGM + Grafana |
|---|---|---|---|
| **Honest hardware reporting** | Labels unsupported GB10 counters as `"not reported by this hardware"`, never zero | Shows N/A or blank in terminal | Requires custom queries and panel overrides |
| **GB10 UMA + ConnectX-7 RoCE + NVMe** | Unified memory breakdown, RDMA + netdev rail throughput, NVMe, and P/E-core heatmaps in one UI | GPU and basic host memory only | Separate exporters, dashboards, and join keys |
| **Reproducible LLM benchmarks & cards** | Built-in decode/prefill ladders, concurrency sweeps, tool-call evals, baselines, and 2x PNG/SVG cards | None | None |
| **Capacity planning ("Will it fit?")** | Plans context windows from Hugging Face repos, local GGUF/safetensors, or recipes | None | None |
| **Install & footprint** | Single Python package + SQLite, LAN-only by default, optional Prometheus `/metrics` and webhooks | Single terminal binary | Multi-container stack (DCGM, Prometheus, Grafana, Alertmanager) |

## Install

Download and verify the latest release (checksum plus GitHub build attestation) before unpacking. The release archive includes the prebuilt web app, so Node.js is not required on your nodes.

```sh
tag=$(gh release view --repo sfxnz/sparkline --json tagName --jq .tagName) &&
dir="sparkline-${tag#v}" &&
gh release download "$tag" --repo sfxnz/sparkline --pattern "$dir.tar.gz" --pattern SHA256SUMS &&
sha256sum -c SHA256SUMS &&
gh attestation verify "$dir.tar.gz" --repo sfxnz/sparkline --source-ref "refs/tags/$tag" \
  --signer-workflow sfxnz/sparkline/.github/workflows/image.yml &&
tar -xzf "$dir.tar.gz" &&
cd "$dir"
```

Choose a setup from the unpacked directory (enabling benchmarks or recipe serving adds the agent to the `docker` group):

```sh
# Two DGX Sparks (one command from spark1, SSH key to spark2)
./deploy/install-cluster.sh --peer spark2 --dry-run
./deploy/install-cluster.sh --peer spark2

# Single node (monitor-only by default; add --enable-benchmarks for benchmarks)
sudo ./install.sh agent
sudo ./install.sh console
```

Open the sign-in link printed by the console installer. For manual multi-node setup, Docker Compose, Tailscale, `sparkline update`, systemd sandboxing, and the complete security model, see [docs/reference.md](docs/reference.md).

## Export & Share Verified Benchmarks

Export any saved benchmark run from the CLI for bug reports, model cards, or recipe READMEs:

```sh
sparkline export <run_id> --format json       # Redacted JSON with full hardware & token provenance
sparkline export <run_id> --format svg        # Standalone shareable SVG benchmark card
sparkline export <run_id> --format markdown   # Copy-paste GitHub / Hugging Face Markdown snippet
```

Every run also exposes a chromeless card view at `/benchmarks/runs/<run_id>/card?theme=dark` (or `theme=light`) for headless 2x PNG capture using a scoped `bench_token`. See [Automated CLI benchmarks and card screenshots](docs/reference.md#automated-cli-benchmarks-and-card-screenshots).

## Documentation & Community

| Document | Covers |
|---|---|
| [docs/reference.md](docs/reference.md) | Full install options, `agent.toml` / `console.toml`, notifications, Prometheus `/metrics`, security model, benchmarks, recommendations, and troubleshooting |
| [docs/supported-hardware.md](docs/supported-hardware.md) | Verified platforms (1x/2x GB10, multi-GPU x86, Intel hybrid, AMD Threadripper) and how to contribute a recording |
| [docs/serve-manifest.md](docs/serve-manifest.md) | `sparkline.toml` manifest schema for one-click recipe serving |
| [docs/record-your-machine.md](docs/record-your-machine.md) | Read-only `sparkline-capture` usage, redaction rules, and privacy checklist |
| [docs/coding-agents.md](docs/coding-agents.md) | Planning and testing concurrent coding-agent context windows |
| [DEV.md](DEV.md) | Local development, hot reload, demo flags, and test suites |
| [spark-recipes](https://github.com/sfxnz/spark-recipes) | Verified model-serving recipes for DGX Spark clusters |

Have a Linux GPU machine that is not listed yet? Run `uvx --from 'git+https://github.com/sfxnz/sparkline#subdirectory=server' sparkline-capture` and attach the redacted archive via the [Machine Recording issue form](https://github.com/sfxnz/sparkline/issues/new?template=machine-recording.yml).

## License

[MIT](LICENSE). Tool-calling evaluation uses [tool-eval-bench](https://github.com/SeraphimSerapis/tool-eval-bench) (MIT). Sparkline is an independent project, not affiliated with or endorsed by NVIDIA. NVIDIA, DGX, and ConnectX are trademarks of NVIDIA Corporation.
