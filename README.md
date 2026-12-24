# Sparkline

[![CI](https://github.com/sfxnz/sparkline/actions/workflows/ci.yml/badge.svg)](https://github.com/sfxnz/sparkline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Sparkline is a self-hosted dashboard for a small NVIDIA DGX Spark cluster. A lightweight agent on each
Spark samples the GPU, unified memory, CPU cores, ConnectX-7 links, NVMe and thermals once a second. A
console merges the nodes, keeps an alert timeline, runs whitelisted benchmarks and serves a web app that
answers one question at a glance: is the cluster healthy, and what is it doing? Sparkline shows only what
the hardware actually reports. Anything GB10 doesn't expose is labelled "not reported by this hardware",
never shown as zero.

![Cluster overview, dark theme](docs/screenshots/overview-dark.png)

## Try it in one minute, no Spark needed

The demo runs three simulated nodes on any x86_64 or arm64 machine with Docker:

```sh
docker run --rm -p 127.0.0.1:9701:9700 ghcr.io/sfxnz/sparkline --demo
```

`:latest` tracks the latest stable release; use `:main` for unreleased builds from `main`.

Open http://127.0.0.1:9701. There is no sign-in. The first minute is calm. Over the next two minutes,
spark1 has a thermal episode, spark2's stream stalls, and spark3 goes offline and comes back. Stop it with
Ctrl+C. The log's `Uvicorn running on http://172.17.0.x:9700` is the
container's own address, so use the port you published.

To build the image yourself instead:

```sh
git clone https://github.com/sfxnz/sparkline.git && cd sparkline
docker build -f deploy/Dockerfile -t sparkline .
docker run --rm -p 127.0.0.1:9701:9700 sparkline --demo
```

Without Docker, follow the "Demo" section of [DEV.md](DEV.md). It runs the same demo from a Python venv and
a web build.

## How it fits together

- **Agent** (`sparkline-agent`, port 9750). One per DGX Spark, running on the host under systemd. It samples
  the hardware, keeps 30 days of history in SQLite and runs benchmarks, but only if you enable them.
- **Console** (`sparkline`, port 9700). One per cluster, running on one of the Sparks or on any Linux box on
  the same LAN. It merges the agents, keeps alerts and benchmark results, and serves the web app. Browsers
  talk only to the console.

The console reaches each agent with a shared agent token. You sign in to the console with a separate
console token. The [Architecture](#architecture) section has the diagram.

## Requirements

| For | You need |
|---|---|
| Each node | A DGX Spark (GB10) on DGX OS or Ubuntu 24.04, with systemd and sudo. Python 3.12 or newer with `python3-venv` (or `uv` on root's PATH, since the installer runs under sudo). Internet access to PyPI at install time: dependencies are installed hash-pinned from `server/requirements.lock` |
| The console | Any Linux box with the same systemd, sudo, Python and PyPI requirements, or Docker with Compose. The release includes the built web app. |
| Two nodes, one command | SSH key login from the first node to the second and `rsync` on both. The installer enables benchmarks by default. Pass `--no-benchmarks` for monitoring only. |
| Benchmarks (optional) | Docker on each benchmark node. GPU benchmarks also need the NVIDIA Container Toolkit and `docker pull nvcr.io/nvidia/pytorch:26.07-py3`. Install `perftest` for RDMA and `fio` for fio storage numbers. |

Other Linux machines, with or without an NVIDIA GPU, run the agent too, but Sparkline is built and tested for GB10. See
[Limitations](#limitations).

## Ports

| Port | From → to | Used for |
|---|---|---|
| 9700/tcp | browser → console | The web app and its API. Prometheus scrapes `/metrics` on the same port. |
| 9750/tcp | console → each agent | Telemetry and benchmark control |
| 29620/tcp | node ↔ node | The NCCL all-reduce benchmark only |
| 18515/tcp | node ↔ node | The RDMA benchmark only |

Both services listen only on a private LAN address and refuse 0.0.0.0 and public IPs. There is no built-in
TLS: to reach the console from elsewhere, use Tailscale or a reverse proxy (see [Security model](#security-model)).
The installers don't change your firewall. If you firewall traffic between the nodes, note that the NCCL
benchmark also opens ephemeral TCP ports between the ConnectX-7 rail addresses, so allow all TCP between them.

## Install on your Sparks

**New install.** The [latest stable release](https://github.com/sfxnz/sparkline/releases/latest)
includes the web app in `sparkline-X.Y.Z.tar.gz`, so you can skip Node.js and npm. GitHub's automatic
“Source code” archives omit the build. For an existing installation, follow [Update](#update).

Start in an empty directory on the console host with a signed-in GitHub CLI (`gh`) that supports
`gh attestation verify`. These commands download the release, check its checksum and verify its
build attestation against the release workflow and tag before unpacking it.

```sh
tag=$(gh release view --repo sfxnz/sparkline --json tagName --jq .tagName) &&
dir="sparkline-${tag#v}" &&
gh release download "$tag" --repo sfxnz/sparkline --pattern "$dir.tar.gz" --pattern SHA256SUMS &&
sha256sum -c SHA256SUMS &&
gh attestation verify "$dir.tar.gz" --repo sfxnz/sparkline --source-ref "refs/tags/$tag" \
  --signer-workflow sfxnz/sparkline/.github/workflows/image.yml &&
tar -xzf "$dir.tar.gz" &&
cd "$dir" && pwd
```

Continue only after both checks succeed and the command prints the unpacked directory. If the console
host lacks `gh`, run the checks on another machine and copy the verified archive to the host.

<details>
<summary>Build from the main branch for unreleased changes</summary>

Building the web app from a checkout requires Node.js 22.12 or newer and npm on the build host.

```sh
git clone https://github.com/sfxnz/sparkline.git && cd sparkline &&
(cd web && npm ci && npm run build)
```

</details>

Choose **one** of the following setups from the unpacked release or checkout. Enabling benchmarks or
recipe serving gives the agent access to the **docker group, which is root-equivalent**.

**Two Sparks, one command.** Run this on the first node as your normal user. Replace `spark2` with the
SSH host of the second node. The installer calls sudo itself on each node.

```sh
./deploy/install-cluster.sh --peer spark2 --dry-run   # preview (copies the installer to the peer)
./deploy/install-cluster.sh --peer spark2
```

It installs `sparkline-agent` on both nodes with one shared agent token, and fills in the ConnectX-7 `peers`
from each node's RDMA interfaces. It then installs the console on the first node and prints its URL
(`http://<LAN IP>:9700`) and a sign-in link. `--peer` defaults to `spark2`. Benchmarks are enabled by
default, so both nodes need Docker (DGX OS ships it). Add `--no-benchmarks` for monitor-only agents
or `--enable-serving` to also [serve recipes](#recipes) on both nodes.

**One Spark.**

```sh
sudo ./install.sh agent      # add --enable-benchmarks for inference and other benchmarks
sudo ./install.sh console
```

With no `--nodes`, the console shows the agent on the same host. It reads the node id, the address and the
agent token from that agent's config. Each installer ends with the next command to run.

**Then** open the sign-in link the console installer printed. It signs you in, and you see your nodes, live.
The link carries the console token, so the installer prints it only on an interactive terminal. On another
device, open the console URL and type the token. If you lose it, run
`sudo grep ^token /etc/sparkline/console.toml`.

> **What the installer changes.** It creates the system user `sparkline`, the code and venv in
> `/opt/sparkline`, links `sparkline`, `sparkline-agent` and `sparkline-capture` in `/usr/local/bin`, config in `/etc/sparkline/*.toml` (mode 0640), history in `/var/lib/sparkline*`, and
> sandboxed systemd units. Every installer takes `--dry-run`. `sudo ./install.sh uninstall --purge` removes
> everything from the node it runs on. Run it on each node; on a second node set up by `install-cluster.sh`,
> also delete `~/.cache/sparkline-install`. The sections below cover each step, Docker Compose, Tailscale and the security model.

## Screenshots

| | |
|---|---|
| ![Overview, light theme](docs/screenshots/overview-light.png) | ![GPU tab during a thermal episode: clock limits decoded into plain English](docs/screenshots/node-gpu-dark.png) |
| ![Unified memory breakdown on spark1, light theme](docs/screenshots/node-memory-light.png) | ![Per-core heatmap of spark1's performance and efficiency cores](docs/screenshots/node-cpu-dark.png) |
| ![ConnectX-7 rails on spark1](docs/screenshots/network-dark.png) | ![Alerts: open alerts and the event timeline](docs/screenshots/alerts-dark.png) |
| ![A GPU matmul benchmark running, with live telemetry](docs/screenshots/bench-run-dark.png) | ![Two benchmark runs side by side, light theme](docs/screenshots/bench-compare-light.png) |
| ![An LLM inference sweep at 8 concurrent streams: every stream's text, state and tokens/s, live](docs/screenshots/bench-streams-dark.png) | ![Simulated sweep with a highest match of 8 streams at 90% of peak output. At 32 streams, first-token latency and decode speed miss their targets.](docs/screenshots/bench-sweep-light.png) |
| ![A tool-calling evaluation running: the score so far, the scenario board and the latest verdicts](docs/screenshots/bench-tool-eval-dark.png) | ![A finished tool-calling evaluation: score, rating, safety gate and share graded, light theme](docs/screenshots/bench-tool-eval-score-light.png) |
| ![A node whose agent is unreachable: cause, fix and retry](docs/screenshots/offline-state-dark.png) | ![Wall mode at 1920×1080](docs/screenshots/wall-dark.png) |

Every screenshot comes from `--demo`, which can show load, a thermal episode, an offline node and benchmark runs
on demand.
The concurrency-stream and tool-calling screenshots show its simulated runs: no model was involved.

## Features

- **Cluster overview.** Health of every node in one sentence, living node cards, total GPU utilisation, GPU
  power and today's energy, aggregate memory pressure, ConnectX-7 throughput between the nodes, recent events.
- **First run.** A new console says where its token is at sign-in. A node that has not answered yet shows
  what the console tried, the likely cause and the fix, and raises no alert. A short getting-started guide on
  the overview opens each feature. It tracks successful test notifications, completed benchmarks and saved
  baselines. Dismiss it and it stays in Settings and in Search.
- **Node detail.** Tabs for GPU, unified memory, CPU, network, storage, thermals and power, and processes.
  Charts share a crosshair, support drag to zoom and double-click to reset, and have a time-range picker
  (Live, 5 m, 1 h, 24 h, 7 d). Every chart also has a text summary and a data-table view.
- **GPU (GB10).** Utilisation, SM and graphics clocks against their maximum, temperature against the
  slowdown and shutdown thresholds, power, energy, P-state, throttle reasons in plain English, the share of
  time spent power or thermal capped, and GPU memory per process.
- **Model servers.** Each node's summary lists the model servers running on it, found with no setup: up or
  down, the loaded model, requests running and waiting, tokens per second, time to first token, KV cache use
  and memory held. [Benchmark a model](#inference-performance), compare its capacity against your targets
  and set alerts for its port. See [Model servers](#model-servers).
- **Recipes.** The Recipes page lists the model-serving recipes published under one GitHub account and
  serves one on your Sparks from a single button. Before anything starts it shows the exact `docker`
  commands and checks the nodes, memory, port and model access. Stop removes what was started. See
  [Recipes](#recipes).
- **Unified memory.** The headline memory story, because the CPU and GPU share it: used, available,
  GPU-allocated, process memory, page cache, shared, kernel, swap and PSI pressure.
- **CPU.** A per-core heatmap with the 10 Cortex-X925 performance cores and the 10 Cortex-A725 efficiency
  cores grouped apart, per-core frequency, and load averages.
- **Interconnect.** Link and RDMA state, rate, throughput both ways (including RDMA traffic, which bypasses
  the normal interface counters), and errors and drops for both ConnectX-7 rails, plus LAN throughput.
- **Alerts.** Editable thresholds for GPU temperature, throttling, memory, node and link availability,
  disk space, NVMe temperature, model-server queue depth, first-token latency and reported failures.
  Acknowledge alerts on the event timeline.
- **Notifications.** Alerts and their recoveries go to ntfy, Discord, Slack or any JSON webhook, so you hear
  about a node that dies, overheats or fills up when no browser is open. See [Notifications](#notifications).
- **Prometheus.** `GET /metrics` on the console exports every node's readings as `sparkline_*` series in
  base units, for the Prometheus and Grafana you already run. See [Prometheus](#prometheus).
- **Benchmarks.** Nine whitelisted, parameter-validated jobs, from GEMM TFLOPS to a 30-minute thermal soak
  and a tool-calling evaluation of your served model. Each one states its duration and impact up front, asks
  for confirmation, shows live telemetry while it runs, cancels cleanly, and saves results with full
  metadata. The LLM benchmark shows every concurrent stream as it generates and can sweep concurrency levels;
  the tool-calling evaluation shows each scenario's verdict as it finishes. Baselines, regression flags,
  side-by-side comparison, JSON/CSV export and a shareable summary card are included.
- **Recommendations.** The settings DGX Spark owners recommend to each other for a cooler or roomier
  machine, each with its sources, its cost, its undo and what could go wrong. Sparkline checks every node
  and recommends a setting only where it is not applied yet. On a node that allows it, one click applies or
  undoes a setting. See [Recommendations](#recommendations).
- **Will it fit?** See how much context each coding agent can use with the memory available on your
  cluster. [Plan a model load](docs/coding-agents.md) across one GPU, independent copies or two Sparks,
  then test the balance on a running server. Start from a public Hugging Face repo, local GGUF or
  safetensors files, a recipe or your engine's limits. For a specific workload, enter the model details,
  context per stream and stream count to see a memory range and a verdict for each node.
  See [Model lookup and manual estimates](docs/model-lookup.md) for supported layouts and assumptions.
- **Wall mode, command palette and keyboard shortcuts.** Dark and light themes that follow the system, with
  reduced-motion and reduced-transparency support.
- **Demo mode** (`--demo`): three simulated nodes, including a thermal episode, a stalled stream and a node
  that goes offline and comes back. No hardware or token needed.
- **Mixed demo** (`--demo-mixed`): the demo cluster plus a simulated 4-GPU x86 NVIDIA workstation, no RDMA.


## Install on the nodes (agent)

For manual installation, copy the same [verified release](#install-on-your-sparks) to each node and unpack
it there. From that directory, run the following command for monitoring only, or append any combination
of `--enable-benchmarks`, `--enable-tune` and `--enable-serving` from the table below.

```sh
sudo ./install.sh agent
```

The installer:

1. Checks the OS, architecture, Python version and NVIDIA driver. A missing driver is only a warning.
2. Creates the system user `sparkline`. It adds device groups only when `/dev/nvidia*` or the RDMA devices
   are not world-accessible (on DGX OS they are, so usually none).
3. Copies the code to `/opt/sparkline` and installs it into `/opt/sparkline/venv`.
4. Writes `/etc/sparkline/agent.toml` (mode 0640, root:sparkline) with a freshly generated token, but only if
   the file doesn't exist yet. It never overwrites config.
5. Creates `/var/lib/sparkline-agent` (0750) for history.
6. Installs, enables and starts `sparkline-agent.service`, then prints where the agent listens, the next
   command to run and, on the first node, the agent token for the others. The token is printed only on an
   interactive terminal; when the output goes to a file or a pipe, the installer prints where to read it
   (`sudo grep ^token /etc/sparkline/agent.toml`) instead.

All nodes and the console must share **one agent token**. Install the first node, then pass its token to the
others. To keep the token out of the process list, use the environment:

```sh
read -rs SPARKLINE_AGENT_TOKEN && export SPARKLINE_AGENT_TOKEN       # paste the token from the first node
sudo --preserve-env=SPARKLINE_AGENT_TOKEN ./install.sh agent
```

On such a node the installer ends with the node's `id=url` pair, ready for the console's `--nodes` list.

Re-running the installer is safe. It refreshes the code and units and restarts the service, and keeps the
config and data. The flags describe the state you want: running it again without `--enable-benchmarks`
turns benchmarks back off. The same holds for `--enable-tune` and `--enable-serving`.

| Option | Meaning |
|---|---|
| `--enable-benchmarks` | Allow benchmarks: Docker access for the agent and lifted CPU/memory caps. Asks for confirmation. |
| `--enable-tune` | Allow the console to apply and undo the settings on the Recommendations tab: installs a root helper with a fixed list of settings. Asks for confirmation. |
| `--enable-serving` | Allow the console to serve recipes on this node. Adds the agent to the `docker` group (root-equivalent). Without it the agent refuses every serve request. |
| `--nodes LIST` | Console: the agents to poll, as `id=url` pairs, e.g. `spark1=http://192.168.1.11:9750,spark2=http://192.168.1.12:9750`. Default: the agent installed on the same host. |
| `--peers LIST` | Agent: the far ends of the ConnectX-7 rails as `id=ip` pairs, e.g. `spark2=10.0.8.2,spark2=10.0.9.2`. Written to `peers` in a new config. |
| `--agent-token TOKEN` | Use this token instead of generating one (or set `SPARKLINE_AGENT_TOKEN`). |
| `--read-token TOKEN` | Agent: set `read_token` in a new config (or set `SPARKLINE_READ_TOKEN`). |
| `--generate-read-token` | Agent: generate a `read_token` in a new config. |
| `--bind ADDR`, `--port N` | Written into a new config. Defaults are `auto` and 9750 (agent) or 9700 (console). |
| `--prefix DIR` | Code and venv location (default `/opt/sparkline`). |
| `--dry-run` | Print every action and change nothing. Works without root. |
| `--destdir DIR` | Lay the files out under DIR, without users, ownership or systemd. For testing; works without root. |
| `-y`, `--yes` | Don't ask for confirmation. |

## Install the console

The console can run on one of the Sparks (spark1, say) or on any Linux box on the same LAN.

### With systemd

From the [unpacked release](#install-on-your-sparks), replace the example nodes with your agents' addresses.

```sh
sudo ./install.sh console --nodes spark1=http://192.168.1.11:9750,spark2=http://192.168.1.12:9750
```

Without `--nodes`, the console shows the agent installed on the same host. Without one, the installer stops
and says so.

The console's `agent_token` comes from `--agent-token` or `SPARKLINE_AGENT_TOKEN`. If neither is set and an
agent is installed on the same host, it is read from `/etc/sparkline/agent.toml`. Otherwise a new one is
generated, and the installer tells you to put it in each node's `agent.toml`. The installer ends with the
nodes it will show, the console URL, the console token and a sign-in link
(`http://<console>/login#token=<console token>`). The token and the link are printed only on an interactive
terminal. Otherwise the installer prints where to read the token. The link is as secret as the token: a
browser never sends that part of a link to a server, but it may keep the link you opened in its history.

### With Docker Compose

```sh
sudo install -d -m 0755 /etc/sparkline
sudo install -m 0640 -g 10001 deploy/console.example.toml /etc/sparkline/console.toml
sudoedit /etc/sparkline/console.toml           # tokens and [[nodes]]
docker compose -f deploy/docker-compose.yml pull
docker compose -f deploy/docker-compose.yml up -d --no-build
```

Compose pulls the latest stable console image by default. To build from a checkout, replace both
Compose commands with `docker compose -f deploy/docker-compose.yml up -d --build`.

The container runs as uid/gid 10001 with a read-only root filesystem, no capabilities and
`no-new-privileges`. It uses host networking, so `bind = "auto"` resolves to the host's LAN address just as
it does under systemd. Data lives in the `sparkline-data` volume. Tokens can come from `SPARKLINE_TOKEN` and
`SPARKLINE_AGENT_TOKEN` (exported, or in `deploy/.env` with mode 600) instead of the file.

### Open it over Tailscale

The console binds only to the LAN address. To reach it from other devices on your tailnet, let tailscaled
proxy a tailnet port to it. This needs no change to Sparkline and no root if your user is a Tailscale operator:

```sh
tailscale serve --bg --http=9700 http://192.168.1.11:9700   # the console's LAN address; persists across reboots
```

Then open `http://spark1.<your-tailnet>.ts.net:9700` (or `http://spark1:9700` with MagicDNS). Use the name,
not the 100.x address: `tailscale serve` routes by hostname. Tailscale forwards the Host header, so the
console's Origin check passes. Tailnet traffic is already encrypted by WireGuard. Remove the proxy with
`tailscale serve --http=9700 off`.

### Update

On the console host:

```sh
sudo sparkline update --check     # compare this host and every node with the latest release; changes nothing
sudo sparkline update             # update this host, then every node in console.toml, to the latest release
sudo sparkline update --dry-run   # download and verify the release, print what its installer would do here,
                                  # and list the nodes it would ask
sudo sparkline update --reinstall # run the installer again even where the version is current, after a failure
sudo sparkline update --this-host # update only this host
sudo sparkline update --version X.Y.Z-rc.1 --this-host               # install a specific release on this host
sudo sparkline update --version 0.3.0 --allow-downgrade --this-host    # roll back this host to an older release
```

`sparkline update` downloads the latest GitHub release, checks it against the release's `SHA256SUMS`, and runs
that release's `install.sh` for each part that this host runs: the console first, then the agent. It keeps
the config, the data, the install prefix and the `--enable-benchmarks`, `--enable-tune` and
`--enable-serving` flags. On the console host it then asks every
node in `console.toml` whose agent is behind to update itself, all at once, waits up to 10 minutes, and
prints one line per node:

```
  spark1  updated              0.1.2 -> 0.1.3
  spark2  busy                 0.1.2: a benchmark is running. Run sudo sparkline update when it ends
```

It exits with status 1 if any node is not at the latest release. Run it again once the cause is fixed: nodes
that are already up to date are skipped. A node updates itself through a small root helper that
`install.sh agent` installs (`sparkline-update.path` and `sparkline-update.service`); it is the same
`sparkline update`, limited to that node. Agents older than 0.1.2 don't have the helper, so each such node
shows `needs_manual_update` with the one command to run there once. Sparkline 0.1.1 is the first version with
`sparkline update`. For older installations, follow the
[manual upgrade instructions](docs/RELEASING.md#consoleagent-compatibility-and-upgrade-order).

With Docker Compose, run `docker compose -f deploy/docker-compose.yml pull && docker compose -f deploy/docker-compose.yml up -d` (or `git pull` and `up -d --build` from source).
With the image alone, run the new version's tag, such as `ghcr.io/sfxnz/sparkline:0.3.0`.

### Uninstall

```sh
sudo ./install.sh uninstall           # stops and removes the services and /opt/sparkline
sudo ./install.sh uninstall --purge   # also deletes /etc/sparkline, all history and results, and the user
```

## Configuration

Config files are TOML. The agent reads `/etc/sparkline/agent.toml` and the console reads
`/etc/sparkline/console.toml`, unless `--config` or `SPARKLINE_CONFIG` names another file. Precedence is:
command-line flag, then `SPARKLINE_*` environment variable, then the file, then the built-in default.
Restart the service after editing: `sudo systemctl restart sparkline-agent` (or `sparkline`). Unknown keys in
`agent.toml` and `console.toml` are rejected at start-up, so typos don't pass silently.

### agent.toml

| Key | Default | Meaning |
|---|---|---|
| `node_id` | short hostname | The node's own name (benchmark labels, logs). The console displays its `[[nodes]]` id, so keep the two the same. |
| `bind` | `"auto"` | IP to listen on. `auto` is the IPv4 address of the default-route interface. See [Security model](#security-model). |
| `port` | `9750` | |
| `token` | `""` | Shared agent token, at least 16 characters. Required unless `bind` is loopback. |
| `read_token` | `""` | Optional read-only bearer token (at least 16 characters). Accepted by `GET /api/v1/info`, `GET /api/v1/snapshot`, `GET /api/v1/history`, and `WS /api/v1/stream` only; refused on write, update, benchmark, recommendations, and serving routes. Empty: only `token` is accepted. |
| `interval_ms` | `1000` | Sample interval, 250 to 5000 ms. |
| `data_dir` | `/var/lib/sparkline-agent` if writable, else `~/.local/share/sparkline-agent` | SQLite history. |
| `ring_seconds` | `900` | In-memory recent history at full resolution. |
| `retention_10s_days` | `7` | Days of 10-second rollups. |
| `retention_60s_days` | `30` | Days of 1-minute rollups. |
| `procs_interval_s` | `5` | Process table refresh. It is the most expensive collector. |
| `peers` | `{}` | Far ends of the ConnectX-7 rails, so the link can be named. Example: `{ spark2 = ["10.0.8.2", "10.0.9.2"] }` |
| `include_virtual` | `false` | Also show virtual and Wi-Fi interfaces (docker0, tailscale0, ...). |
| `allow_public` | `false` | Allow binding a public address or 0.0.0.0. Avoid. |
| `model_server_discovery` | `true` | Ask this node's usual model-server ports what they serve. `false` leaves only the ports under `[[model_servers]]`. See [Model servers](#model-servers). |
| `[[model_servers]]` | none | One table per server to read whatever port it is on: `port` (required) and `api_key` (optional, sent as a bearer token to that port on this node only). Tables go at the end of the file. |
| `bench_image` | `nvcr.io/nvidia/pytorch:26.07-py3` | Container image for GPU benchmarks. It must already be pulled. |
| `bench_work_dir` | `<data_dir>/bench-work` | Scratch for benchmark files. Keep it on the NVMe drive. Outside the data dir, it also needs a `ReadWritePaths=` drop-in. |
| `bench_payload_device` | `"cuda"` | `"cpu"` runs the GPU payloads on the CPU at tiny sizes: a code-path smoke test whose results are flagged and never compared. |
| `serve` | `false` | Let the console serve recipes on this node. `install.sh agent --enable-serving` turns it on through a systemd drop-in, so leave the key out of the file. See [Recipes](#recipes). |
| `serve_owners` | `["sfxnz"]` | The GitHub accounts whose recipes this node runs. It refuses a recipe from any other account. |
| `serve_hf_cache` | `<data_dir>/serve/hf-cache` | The Hugging Face cache that recipes download into and read from. Set it to the absolute path of a cache the node already has (often `.cache/huggingface` in a home directory) to reuse its weights. |
| `hf_token` | `""` | A Hugging Face token for gated models. It stays on this node. The console learns only whether it is set. |

Agent flags: `--config`, `--bind`, `--port`, `--interval-ms`, `--data-dir`, `--token`, `--read-token`,
`--node-id`, `--allow-public`, `--log-level`. Prefer the config file or the environment to `--token`
and `--read-token`, because the process list shows command-line arguments to every user.

### console.toml

| Key | Default | Meaning |
|---|---|---|
| `bind` | `"auto"` | As for the agent. |
| `port` | `9700` | |
| `token` | `""` | What you type on the sign-in screen, at least 16 characters. Required except in `--demo` (and with no token, the demo has no sign-in). Changing it and restarting signs every browser out. |
| `agent_token` | `""` | Must equal `token` in every node's `agent.toml` (at least 16 characters). |
| `metrics_token` | `""` | Opens `GET /metrics` and nothing else (at least 16 characters). Give it to Prometheus instead of `token`. Empty: only `token` opens `/metrics`. See [Prometheus](#prometheus). |
| `recipes` | `true` | List recipes and allow serving them. Set `false` to disable the Recipes page and its requests to GitHub and Hugging Face. Public model lookup has a separate `hf_lookup` switch. See [Recipes](#recipes). |
| `recipe_owner` | `"sfxnz"` | The GitHub account whose recipes are listed. |
| `data_dir` | `/var/lib/sparkline` if writable, else `~/.local/share/sparkline` | `console.sqlite`: events, settings, benchmark results, sessions. `--demo` uses a `demo/` subdirectory, so simulated data never mixes with real data. |
| `web_dist` | `<repo>/web/dist` | The built web app. The installer sets `/opt/sparkline/web/dist`. |
| `[[nodes]]` | none | One table per agent: `id = "spark1"`, `url = "http://192.168.1.11:9750"`. |
| `[settings]` | see below | Initial values. Once you save in the app (Settings), the saved values in `console.sqlite` win. |
| `trusted_proxies` | `[]` | IPs or networks of reverse proxies whose `X-Forwarded-For` / `X-Forwarded-Proto` headers are believed, e.g. `["127.0.0.1"]` for a proxy on the same host. See [Security model](#security-model). |
| `[[notify]]` | none | One table per notification channel. See [Notifications](#notifications). |
| `hf_lookup` | `true` | Allow public model lookups on **Will it fit?**. Set `false` to use [local files or manual details](docs/model-lookup.md) and engine limits without public lookup. See [Security model](#security-model). |

`[settings]` keys: `energy_rate_per_kwh` (0.28), `currency` ("£"), `stale_after_s` (5.0: a node with no
sample for this long is shown as stale), `offline_after_s` (30.0) and `regression_pct` (5.0: a benchmark
result worse than its baseline by more than this is flagged).

Console flags: `--config`, `--bind`, `--port`, `--data-dir`, `--web-dist`, `--allow-public`, `--log-level`,
`--demo`, `--demo-speed` (compress the demo's failure schedule), `--demo-empty-bench` (demo without seeded
benchmark history) and `--demo-first-run` (demo of a new install: no benchmark history and no events, two
nodes connect within seconds and the last one refuses connections at first and is live about 45 s in. The
demo's scripted failures start five minutes in. The clock starts with the console, so open the app straight
away. With a `token` in `--config`, nobody has signed in yet and the sign-in page shows its first-run
welcome).

### Notifications

The console sends each alert, and the recovery that follows it, to the channels you list in `console.toml`.
Add one `[[notify]]` table per channel and restart the console. With no `[[notify]]` table the console
sends no notification.

| Key | Default | Meaning |
|---|---|---|
| `name` | required | Your name for the channel, unique: letters, digits, `.`, `_` and `-`. |
| `kind` | required | `"ntfy"`, `"discord"`, `"slack"` or `"webhook"`. |
| `url` | required | Where to send. It is a credential. Use `https://`. `http://` is accepted only to a private address. |
| `token` | none | `ntfy` and `webhook` only. Sent as `Authorization: Bearer <token>`. |
| `min_severity` | `"warning"` | Send alerts at this severity and above: `"info"`, `"warning"` or `"critical"`. |
| `send_resolved` | `true` | Also send when an alert clears. A channel hears a recovery only if it heard the alert. |

```toml
[[notify]]
name = "phone"
kind = "ntfy"                 # the url ends in the topic
url = "https://ntfy.sh/<your-topic>"
min_severity = "critical"

[[notify]]
name = "team"
kind = "discord"              # the webhook URL Discord gives you
url = "https://discord.com/api/webhooks/<id>/<token>"

[[notify]]
name = "ops"
kind = "slack"                # an incoming-webhook URL
url = "https://hooks.slack.com/services/<T>/<B>/<secret>"

[[notify]]
name = "home"
kind = "webhook"              # Home Assistant, n8n, Node-RED
url = "http://192.168.1.5:8123/api/webhook/<id>"
send_resolved = false
```

What each kind sends, always as a JSON `POST`:

- **`ntfy`**: ntfy's JSON publish, posted to the path above the topic, with `topic`, `title`, `message`,
  `priority` (5 for a critical alert, 4 for a warning, 3 otherwise) and one tag. Anyone who knows an ntfy
  topic can read it, so choose a long random one, or protect it with an access token in `token`.
- **`discord`**: `content` (title in bold, then the detail), `username` "Sparkline", and `allowed_mentions`
  set so that a node or rule named `@everyone` pings nobody. Discord's markdown characters in a title or a
  detail are escaped with a backslash, so a name such as `[text](url)` shows as written and not as a link.
- **`slack`**: `text`, with `&`, `<` and `>` escaped.
- **`webhook`**: `{"source": "sparkline", "version": 1, "test": false, "title": …, "text": …, "more": 0,
  "notices": [...]}`. Each notice is the event (`id`, `ts`, `node_id`, `kind`, `rule_id`, `title`, `detail`,
  `metric`, `value`) plus `status` (`"firing"` or `"resolved"`) and `severity`, which is the alert's severity
  also on its recovery. `notices` is a list even for one alert. `more` counts notices left out.

Alerts that fire at the same moment arrive as one message: "3 alerts, 1 resolved" and one line for each. A
channel gets at most one message a second. On HTTP 429 the console waits as long as `Retry-After` asks, up to
15 minutes. On a 5xx answer or a network error it tries again after about 5 s, 15 s, 60 s, then every 5 minutes, and keeps up to 50
notices meanwhile; the next message says how many more there were. Any other 4xx answer, or a redirect,
drops the message, because sending it again cannot work. Waiting notices are not stored: when the console
stops it tries each channel once more and drops the rest, and after a restart an alert that still holds
fires again. An alert that was open when the console stopped stays open until a reading from its node shows
that it is over. If the condition ended while the console was down, the channels get its "Resolved" message
at that node's first clear reading. If the alert's rule no longer exists or its node is no longer in
`console.toml`, the channels get a "Resolved" message that says so when the console starts. A channel added
in that restart gets those "Resolved" messages too, for alerts it never announced. An alert whose metric
never reports again, such as one on a GPU that was removed, stays open: switch its rule off and on, or edit
it, to close it.

The **Alerts** view lists the channels with the host, what each one sends, and how its last delivery went.
**Send test** sends a test message now and shows the result, with the reason when it fails. Channels are
edited only in `console.toml`.

### Environment variables

| Variable | Agent | Console |
|---|---|---|
| `SPARKLINE_CONFIG` | config file path | config file path |
| `SPARKLINE_AGENT_TOKEN` | `token` | `agent_token` |
| `SPARKLINE_READ_TOKEN` | `read_token` | — |
| `SPARKLINE_BENCH_TOKEN` | | `bench_token` |
| `SPARKLINE_TOKEN` | `token`, if `SPARKLINE_AGENT_TOKEN` is unset | `token` |
| `SPARKLINE_BIND` | `bind` | `bind` |
| `SPARKLINE_PORT` | `port` | `port` |
| `SPARKLINE_DATA_DIR` | `data_dir` | `data_dir` |
| `SPARKLINE_SERVE` | `serve`, on with the value `1` | |
| `SPARKLINE_HF_TOKEN` | `hf_token` | |

Empty values count as unset. `install.sh` also reads `SPARKLINE_AGENT_TOKEN` and `SPARKLINE_READ_TOKEN`.

## Security model

Sparkline is built for a trusted LAN. It has no TLS of its own.

- **LAN-only binding.** `bind = "auto"` picks the private address of the default-route interface. Both
  services refuse to listen on 0.0.0.0, `::` or any public address unless you pass `--allow-public` (or set
  `allow_public` for the agent). Private means RFC 1918, 100.64.0.0/10 (CGNAT, which includes Tailscale),
  loopback, link-local and IPv6 ULA.
- **Tokens.** The browser signs in with the console token and receives an HttpOnly, SameSite=Strict session
  cookie, valid for 30 days (Secure when served over HTTPS). Scripts can send `Authorization: Bearer <token>`
  instead. The console talks to agents with the separate agent token; browsers never see it. Tokens are
  compared in constant time and must be at least 16 characters. Sign-in attempts and wrong bearer tokens
  are limited to 10 per minute per client IP, on the console and on each agent. On the agent, an optional
  `read_token` (at least 16 characters) opens only the four read-only routes (`GET /api/v1/info`,
  `GET /api/v1/snapshot`, `GET /api/v1/history`, and `WS /api/v1/stream` via `Authorization: Bearer` or
  `?token=`) and is refused (`401`) on `DELETE /api/v1/history`, `POST /api/v1/update`, `/api/v1/bench/*`,
  `/api/v1/recommendations*`, and `/api/v1/serve*`; failed attempts share the same 10-per-minute per-IP
  limit with `token`.
  State-changing requests
  whose `Origin` doesn't match the console are rejected. Sessions belong to the token that issued them:
  change `token` and restart the console, and every existing session is signed out.
- **Prometheus scrapes.** `GET /metrics` answers only a request that carries `token` or `metrics_token` as a
  bearer token, or a signed-in browser. `metrics_token` opens no other route, and a wrong token counts
  toward the same limit of 10 per minute. The response holds every node's readings, the names of its
  interfaces, disks, mounts and sensors, and each model server's port, software, version and loaded model
  names. It holds no process, command line, token, event or benchmark result.
- **Scoped benchmark access (`bench_token`).** Set `bench_token` in `console.toml` (or `SPARKLINE_BENCH_TOKEN`,
  at least 16 characters) to grant local CLI tooling and automated screenshot runners benchmark access without
  handing out the full console token. A request carrying `Authorization: Bearer <bench_token>`, or a session
  cookie obtained by signing in to `POST /api/v1/auth/login` with `bench_token`, can read cluster and
  telemetry state (`GET /api/v1/cluster`, `/api/v1/live`, `/api/v1/history`, `WS /api/v1/stream`) and run,
  inspect, cancel, export or compare benchmarks (`GET /api/v1/bench/catalog`, `/api/v1/bench/runs`,
  `POST /api/v1/bench/runs`, `GET /api/v1/bench/runs/{id}`, `POST /api/v1/bench/runs/{id}/cancel`,
  `GET /api/v1/bench/runs/{id}/export`, `GET /api/v1/bench/compare`). It is refused (`403`) on settings,
  alerts, notifications, recipes and serving, recommendations, history deletion, run deletion, baseline
  changes and node retries. Failed attempts share the same 10-per-minute per-IP limit. Never pass tokens in
  URLs or query strings.
- **Browser hardening.** Every console response carries a Content-Security-Policy (scripts, styles,
  connections and images from the console only; no framing), `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.
- **Secrets stay out of samples and logs.** The agent masks secret-looking command-line arguments before a
  process leaves the node (`--api-key`, `--hf-token`, `--password`, `--secret…`, `NAME_TOKEN=`/`NAME_KEY=`,
  `sk-…` and `hf_…` keys, URL passwords all become `***`). Both services mask `Authorization` and `Cookie`
  header values in their logs, even at `--log-level debug`. The LLM benchmark never copies an endpoint's
  response body into a run error (only an OpenAI-style error message). It and the tool-calling evaluation
  refuse SSH, Docker API and Sparkline ports as endpoints.
- **Model output is stored with the run.** For its stream view, the LLM benchmark keeps the last 280
  characters of each stream's answer and 160 of its reasoning, and a timeline of its requests (times and token
  counts). The tool-calling evaluation keeps each scenario's trace (prompts, tool calls and the model's
  replies, cut to 4,000 characters) and its result in tool-eval-bench's own format. The traces are
  tool-eval-bench's logs: they, its scenario summaries and its lines in the run's log can include up to about
  200 characters of an error response from your server, stored like the rest of the trace. All of it is saved
  with the run in `console.sqlite`, included in its JSON export and visible to anyone signed in to the
  console. The web app shows it as plain text, never as HTML or Markdown. tool-eval-bench's tools are mocks:
  nothing the model asks for is executed.
- **Public model lookup.** Pressing **Look up** or Enter in the repo field, choosing **Quick fill** or
  opening a **Will it fit?** link with a repo ID can trigger a lookup. Hugging Face sees the repo ID and
  the console host's address. Use public IDs only. IDs in links can also appear in browser history.
  The console requests metadata over HTTPS without credentials or cookies. It accepts up to 1 MiB per
  response and follows up to three redirects per resource, all on `https://huggingface.co`, for at most
  twelve GET requests per lookup. [Local file inspection](docs/model-lookup.md#local-files) keeps names
  and contents in the browser. The console receives the model dimensions and byte counts for planning.
  Set `hf_lookup = false` in `console.toml` to disable public model lookup. Recipe requests have their own
  [setting](#consoletoml).
- **An agent without a token** starts only on a loopback address, and then answers only local, non-browser
  requests.
- **No shell execution.** No endpoint runs commands. Benchmarks are a fixed registry, and every parameter is
  validated (enums, bounded numbers, pattern-checked strings, LAN-only endpoint URLs). Commands are built
  as argument lists, never through a shell. Each job runs in its own process group. Cancelling it sends
  SIGTERM, then SIGKILL after 5 s, removes its container and deletes its scratch files. Serving a recipe
  keeps this rule: the agent builds each `docker` command itself and runs no script from a recipe.
- **The docker group is root-equivalent.** GPU benchmarks start containers through the Docker socket, so
  `--enable-benchmarks` adds the agent to the `docker` group. Its unit gets a drop-in,
  `/etc/systemd/system/sparkline-agent.service.d/10-benchmarks.conf`. Anyone who controls a process in the
  docker group can control the host. Enable benchmarks only on machines where that trade-off is acceptable.
  Without the flag the agent is monitor-only: GPU benchmarks report Docker as unavailable, the host-side
  benchmarks (CPU, storage, RDMA, LLM inference, tool-calling evaluation) report the agent as CPU-capped, and
  container names in the process table fall back to short container ids.
- **Serving recipes is opt-in on each node, and a recipe cannot run a command.** `--enable-serving` adds the
  agent to the `docker` group through its own drop-in, `20-serving.conf`, with the trade-off above. Nothing
  in the console can turn it on. A recipe is a `sparkline.toml` file that declares an image, model weights
  and container arguments ([docs/serve-manifest.md](docs/serve-manifest.md)). The agent builds every command
  from that file in one fixed shape: no `--privileged`, no host path named by the recipe, no Docker socket,
  no host PID namespace. A pulled image must carry a digest. Weights are pinned to a commit hash.
- **What a signed-in person can do with recipes.** The console has one token and no roles, so anyone signed
  in can start and stop a recipe on the nodes that opted in. A start names a recipe from the list and the
  commit and the nodes the dialog showed, and nothing in it reaches a command line. The console refuses a
  commit that is no longer the head of the recipe's default branch, and a start that would run on other
  nodes than shown. A node runs recipes only from the accounts in its own `serve_owners`. It fetches the
  head of the default branch itself, so the agent token cannot make it run a pull request's commit.
- **What a recipe can still do.** Its image runs as root inside its container, with the GPU, the host
  network and a writable Hugging Face cache. Whoever can push to a recipe repository of an account in
  `serve_owners` chooses that image. Read the commit and the commands in the dialog before you start a
  recipe, and list only accounts that you trust.
- **The console asks GitHub and Hugging Face.** With `recipes = true` the console sends requests with no
  credentials to `api.github.com`, `raw.githubusercontent.com` and `huggingface.co`. It contacts no other
  host for recipes and follows no redirect. A node that serves fetches the recipe from
  `codeload.github.com`, and Docker pulls the image and downloads the weights.
- **Remote updates install only the latest release.** `POST /api/v1/update` on an agent needs the agent
  token and takes no parameters. The agent only creates `/var/lib/sparkline-agent/update-request`, and the
  root `sparkline-update.service` it starts runs `sparkline update --this-host`: the latest GitHub release,
  checked against its `SHA256SUMS`, never a version or URL from the request. On a node installed with
  `--enable-benchmarks`, that adds less than benchmarks already allow. On a monitor-only node it is the first
  thing the agent token can make run as root, and all it can do is install the latest checksum-verified
  release now. The agent's own unit and sandbox are unchanged. It refuses while a benchmark is running.
- **One-click settings run a fixed list as root, on nodes that opt in.** `--enable-tune` installs
  `sparkline-tune.path`, `sparkline-tune.service` and `sparkline-tune-boot.service`. The agent stays
  unprivileged. To apply or undo a setting it creates an empty file named after the setting, such as
  `gpu-clock-cap.apply`, in `/var/lib/sparkline-agent/tune-requests/`. The root helper removes the file
  without opening it and looks the whole name up in a table that ships in `/opt/sparkline`. Every command
  and every value comes from that table. A request cannot add a command, an argument or a number. In 0.3.0
  the table can cap the GPU clock at 2200 MHz, cap the performance cores at 3000 MHz, set the default boot
  target, and undo each of those. With the flag, anyone who is signed in to the console, and anyone who
  holds the agent token, can make those changes on that node. Without the flag the helper is not installed:
  the tab still checks the node and shows the commands to type.
- **Notifications leave the LAN only where you say.** Without a `[[notify]]` table the console sends no
  notification. With one, it sends alerts to the hosts in those tables, and to no other host:
  nothing in the API or the web app can add or change a channel. For every send the console resolves the
  host name again, checks every address in the answer, and connects to a checked address by IP. TLS
  verifies the certificate against the name in the url, so a DNS answer that changes between the check and
  the connection (DNS rebinding) cannot move the request. `http://` is refused unless every resolved
  address is private; anything else needs `https://`. A redirect is a failure and is never followed. No
  proxy from the environment is used. A channel's url and token are credentials. They stay in
  `console.toml` (mode 0640, root:sparkline), beside the tokens, and never reach `console.sqlite`, the API,
  the web app, an error message or the log, even at `--log-level debug`. The browser sees a channel's name,
  kind, host and last result. What leaves your LAN is the text of the alert: its title and detail, which
  name the node and the measured value, and for a node that went offline the LAN address and port of its
  agent (`host:port`). The `webhook` kind also sends the rule id and the metric key.
  Nothing notifies you when the console itself is down, or when it cannot reach the service.
- **systemd sandboxing.** Both services run as the unprivileged `sparkline` user, with no capabilities,
  `NoNewPrivileges`, a read-only filesystem except their state directory (`ProtectSystem=strict`), a private
  /tmp, a system-call filter, and network access limited to IPv4, IPv6, Unix and netlink sockets. The agent
  keeps device access for NVML and RDMA, and keeps full process visibility for the process table. The
  console has neither. The unit files explain each setting; run `systemd-analyze security sparkline-agent`
  to see the result.
- **Over the internet**, put the console behind a TLS reverse proxy or a VPN (Tailscale addresses count as
  private). Don't use `--allow-public`. Behind a proxy, set `trusted_proxies` to the proxy's address, so the
  session cookie is marked Secure and sign-in limits count each real client rather than the proxy. The proxy
  must pass the original `Host` header (the Origin check compares against it), set `X-Forwarded-For` and
  `X-Forwarded-Proto`, and forward WebSocket upgrades for `/api/v1/stream`. nginx: `proxy_set_header Host
  $host; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto
  $scheme; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection
  "upgrade";`. Caddy's `reverse_proxy` does all of this by default.

## What is measured, and what GB10 doesn't report

Everything shown was confirmed on the hardware: see [DISCOVERY.md](DISCOVERY.md) for the probe results and
where each value comes from (NVML, `/proc`, sysfs, ethtool, hwmon). The UI labels these as not reported by
this hardware:

- GPU power limit (so power is shown against its observed peak), memory clock, framebuffer memory, ECC, PCIe
  throughput and GPU fan speed. NVML returns "Not Supported" for each on GB10.
- Per-core CPU temperature (there is no such sensor).
- Whole-system power. The only power sensor is the GPU rail, labelled "GPU power", and energy and cost are
  computed from it.

System fan speed is labelled "not collected yet". hwmon exposes two ACPI fans, but Sparkline does not read them
yet.

On ConnectX-7, inter-node traffic is RDMA and bypasses the kernel interface counters. Each rail's throughput
is therefore its netdev bytes plus its RDMA port counters (`port_rcv_data` / `port_xmit_data`).

## Model servers

The agent looks for model servers on its own node and reads them every 2 seconds. A server on a usual port
needs no configuration.

**Which ports are asked.** The agent reads the node's listening TCP sockets from `/proc/net/tcp` and
`/proc/net/tcp6`, and asks a socket only when something names its port:

- a default port: 8000 (vLLM, NIM, TensorRT-LLM), 8080 and 9931 (llama.cpp, old and new default) and 30000
  (SGLang);
- `--port N` in the arguments of a process that holds GPU memory;
- a port Docker publishes for a container whose processes hold GPU memory;
- a port under `[[model_servers]]` in `agent.toml`.

Nothing else is asked, and no port is scanned. A database started with `--port`, or published by its
container, holds no GPU memory and is never sent a request. A model server that runs on the CPU alone, on a
port that is not a default, needs a `[[model_servers]]` table. Requests go only to this node's own addresses, follow no
redirect and ignore proxy settings.

**What is asked.** The agent sends each listening socket `GET /v1/models`. The answer decides what that
socket receives afterwards:

- A model list, or HTTP 401 or 403 from a server that wants an API key. The agent asks for the server's
  Prometheus metrics at `/metrics`, then at `/v1/metrics`. On TensorRT-LLM it asks only
  `/prometheus/metrics`, because reading its `/metrics` clears it. From then on the agent reads that one
  metrics path every 2 seconds, or `/health` when a server it knows by name has no metrics. A port with no
  metrics and no known server name is not asked again.
- Any other HTTP answer, or an answer that is not HTTP, such as a database's greeting. That request is the
  only one the socket ever receives.
- No answer within 3 seconds. The agent asks again about 6 seconds later, and stops after three unanswered
  requests in a row.
- HTTP 503, a refused connection, or a connection closed before any answer. A model that is loading
  answers 503, and a port Docker publishes closes connections until the server in its container listens.
  The agent asks again about every 6 seconds until the socket answers. It cannot tell a starting server
  from another service that closes every connection without an answer, so that service is asked every
  6 seconds too. `model_server_discovery = false` stops it. A port under `[[model_servers]]` reads
  Loading while it answers 503, and so does a server that restarts and loads its model again.

The agent sends no prompt and loads no model. A server that restarts is a new socket and is asked again.

**What counts as a model server.** A socket is shown, and read every 2 seconds, only when it proves it is
one. A model list from `/v1/models` is proof, together with metrics the agent can read or a server name it
knows. When `/v1/models` answers 401 or 403, the metrics are the only proof: they must sit under a known
server's prefix (`vllm:`, `sglang:`, `llamacpp:`, `trtllm_`), or count tokens, or time the first token. A
count of running or waiting requests proves nothing, because any web service can export one. A service
behind a login that gives no such proof gets those three requests and no more. If it is a model server, list
it under `[[model_servers]]` with its `api_key`: its card then says what the port answered.

**What is shown.** vLLM, SGLang, llama.cpp, NIM, TensorRT-LLM, and any server that exports the same metric
names under its own prefix. A value the server does not export reads "Not reported by this server". llama.cpp
serves metrics only with `--metrics` and SGLang only with `--enable-metrics`; without the flag the server is
listed with its model and a note naming the flag. A server that lists its models to anyone and answers 401
or 403 on its metrics path is listed the same way, with a note asking for the API key. Ollama, LM Studio and
mlx_lm are not read yet. Memory held is the server's own figure when it exports one, otherwise the GPU memory
of the process (or of every process in its container) whose arguments name the port.

Each reading is also a history and alert key: `llm.<port>.up`, `.running`, `.waiting`, `.gen_tps`,
`.prompt_tps`, `.ttft_p50_s`, `.ttft_p95_s`, `.kv_cache_pct`, `.preempt_per_s`, `.failures_per_s` and `.mem_bytes`.

The failure rate counts explicit server errors per second when the server reports a compatible error
counter. Client disconnects, requests that never reach the server and errors a server doesn't count
can be absent. A server without that counter has no failure reading.
Each fresh poll counts once towards a sustained alert, even if several node samples contain it.
A gap interrupts a pending alert. A firing alert needs an actual healthy reading to recover.

**Another port, or an API key.** List the server at the end of `agent.toml` and restart the agent:

```toml
[[model_servers]]
port = 8123
api_key = "the key the server was started with"   # optional
```

The key is sent only to that port on this node. It is never part of a sample, a log line or an error.

A listed port always has a card. Until the port answers as a model server, the card says what it answered
instead: it is not listening, it is loading (HTTP 503), it wants an API key or refused the one it was sent
(HTTP 401 or 403), or it did not answer as a model server.

**Turning it off.** `model_server_discovery = false` stops the agent asking any port you did not list. With
no `[[model_servers]]` either, it asks nothing.

**llama.cpp.** A server started with `--sleep-idle-seconds` goes to sleep on time and stays asleep while the
agent reads it: `GET /v1/models`, `/metrics` and `/health` neither wake its model nor restart its idle
timer (checked against llama.cpp build 12464). Its metrics carry no sleep state, so a sleeping llama.cpp
server reads Ready. llama.cpp adds a request's tokens to its counters when the request finishes, so
Generation reads 0 during a long completion and jumps when it ends.

## Recipes

A recipe is a public GitHub repository that describes how to serve one model on DGX Spark. The public DGX
Spark recipe catalog lives at [github.com/sfxnz/spark-recipes](https://github.com/sfxnz/spark-recipes), and
the Recipes page lists the servable recipes published under `recipe_owner` in `console.toml` (default `sfxnz`)
so you can serve one on your nodes in a click. The list comes from GitHub each time, so a recipe published
tomorrow appears without a Sparkline update.

**Turn serving on.** A node serves recipes only after you opt it in:

```sh
sudo ./install.sh agent --enable-serving
```

Pass every `--enable-` flag that the node should keep. The installer removes the ones you leave out.
Serving needs Docker with the NVIDIA Container Toolkit, and internet access for the recipe, the image and
the weights. Two optional keys in `agent.toml` matter on most nodes:

- `serve_hf_cache` points at the Hugging Face cache to use. Set it to the cache the node already has, and a
  recipe whose weights are there starts without a download.
- `hf_token` is needed only for a gated model.

**Serve a recipe.**

1. Open **Recipes**, or press `g` then `r`.
2. Select **Serve** on a recipe.
3. Read the dialog. It shows the commit that will run, which node gets which rank, the checks, and the exact
   commands for each node. Sparkline picks the first nodes that could start the recipe now.
4. Select **Start serving**.

The page shows each phase as it happens: the image, the weights, the container, and the wait for the model
to load. When the server answers, the page shows its address. The server also appears in the node's
[model servers](#model-servers) panel.

**What is checked before the start.** A failed check names the node, the cause and the fix.

| Check | It stops the start when |
|---|---|
| Nodes | fewer nodes are online and opted in than the recipe needs |
| Serving | a node did not opt in, its agent is too old, Docker does not answer, or the node does not accept the recipe's account |
| Interconnect | the recipe needs two nodes and they lack a direct link with an IPv4 address and an RDMA device on each side |
| Memory | a node has less available memory than the recipe states |
| Port | something already listens on the recipe's port on the head node |
| Busy | a node already serves a recipe or runs a benchmark |
| Model access | Hugging Face says a model is gated and the node has no `hf_token` |
| Disk | never. A node with less free disk than the recipe states gets a warning |

**Stop.** **Stop** removes the containers that Sparkline started for that serve, on every node. The image
and the weights stay on disk. A served model keeps running when the agent or the console restarts, and the
page finds it again.

**A recipe marked "Not servable yet"** has no `sparkline.toml` in its repository, or an invalid one. The
card says which. [docs/serve-manifest.md](docs/serve-manifest.md) is the reference for that file.

Sparkline does not set up the link between two nodes, and it starts one recipe on a node at a time.

## Prometheus

The console serves each node's latest sample at `GET /metrics`, in Prometheus text format 0.0.4. Scrape it
to keep Sparkline's numbers in your own Prometheus for as long as you like, next to everything else.

**Set it up.** Generate a token, set it as `metrics_token` in `console.toml` and restart the console:

```sh
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
sudoedit /etc/sparkline/console.toml          # metrics_token = "<the token>"
sudo systemctl restart sparkline
```

Write the same token, and nothing else, to a file that only Prometheus can read. Then add the job to
`prometheus.yml`, with the console's address as the target. **Settings > Prometheus** in the app shows the
scrape address and this job with your console's address filled in, each with a copy button:

```yaml
scrape_configs:
  - job_name: sparkline
    scrape_interval: 15s
    static_configs:
      - targets: ["192.168.1.11:9700"]
    authorization:
      credentials_file: /etc/prometheus/sparkline-metrics-token
```

To see what Prometheus gets:

```sh
curl -H "Authorization: Bearer $(sudo cat /etc/prometheus/sparkline-metrics-token)" http://192.168.1.11:9700/metrics
```

`metrics_token` opens `/metrics` and no other route, so the Prometheus host never holds the token that
signs in to the console. The console token opens `/metrics` too. Without a valid token the answer is 401.
A wrong token counts against the sign-in limit of 10 a minute for the scraper's address. Past the limit, the
console answers 429 to every request from that address that needs a token, a correct sign-in included, until
the minute has passed. So a scrape job with a mistyped token and a short interval can keep a browser on the
same host from signing in.

**Names and units.** Every series starts with `sparkline_` and has a `node` label, the node's `[[nodes]]`
id. Values are in base units: `_bytes`, `_seconds`, `_celsius`, `_watts`, `_hertz` and `_ratio`. A ratio
runs from 0 to 1, so the 81 % GPU utilisation in the app is 0.81 here. A rate that the agent already
computes is a gauge named `_per_second`. The one counter is `sparkline_gpu_energy_joules_total`.
`rate(sparkline_gpu_energy_joules_total[5m])` is the average power in watts, and
`increase(sparkline_gpu_energy_joules_total[1d]) / 3.6e6` is a day's energy in kWh.

| Series | Other labels |
|---|---|
| `sparkline_node_up`, `sparkline_node_last_sample_timestamp_seconds` | |
| `sparkline_gpu_utilization_ratio`, `sparkline_gpu_temperature_celsius`, `sparkline_gpu_power_watts`, `sparkline_gpu_energy_joules_total`, `sparkline_gpu_sm_clock_hertz`, `sparkline_gpu_throttle_mask`, `sparkline_gpu_power_capped_ratio`, `sparkline_gpu_thermal_capped_ratio`, `sparkline_gpu_vram_used_bytes`, `sparkline_gpu_shared_memory_used_bytes` | `gpu`: the GPU index |
| `sparkline_memory_used_bytes`, `sparkline_memory_available_bytes`, `sparkline_memory_used_ratio`, `sparkline_memory_gpu_bytes`, `sparkline_memory_anon_bytes`, `sparkline_memory_cache_bytes`, `sparkline_memory_shmem_bytes`, `sparkline_memory_kernel_bytes`, `sparkline_memory_other_bytes`, `sparkline_memory_swap_used_bytes`, `sparkline_memory_pressure_some_ratio`, `sparkline_memory_pressure_full_ratio` | |
| `sparkline_cpu_utilization_ratio`, `sparkline_cpu_performance_cores_utilization_ratio`, `sparkline_cpu_efficiency_cores_utilization_ratio`, `sparkline_cpu_pressure_some_ratio`, `sparkline_cpu_temperature_celsius`, `sparkline_load1`, `sparkline_load5`, `sparkline_load15` | |
| `sparkline_cpu_core_utilization_ratio`, `sparkline_cpu_core_frequency_hertz` | `core`: the core number |
| `sparkline_network_receive_bytes_per_second`, `sparkline_network_transmit_bytes_per_second`, `sparkline_network_up` | `iface`: the interface name |
| `sparkline_disk_read_bytes_per_second`, `sparkline_disk_write_bytes_per_second`, `sparkline_disk_reads_per_second`, `sparkline_disk_writes_per_second`, `sparkline_disk_busy_ratio` | `disk`: the device name |
| `sparkline_filesystem_used_bytes`, `sparkline_filesystem_size_bytes`, `sparkline_filesystem_free_bytes`, `sparkline_filesystem_used_ratio` | `fs`: the mount, written as in alert rules (`/` is `root`, `/data/models` is `data_models`) |
| `sparkline_sensor_temperature_celsius` | `sensor`: the hwmon sensor id, such as `nvme.composite` |
| `sparkline_model_server_up`, `sparkline_model_server_requests_running`, `sparkline_model_server_requests_waiting`, `sparkline_model_server_generation_tokens_per_second`, `sparkline_model_server_prompt_tokens_per_second`, `sparkline_model_server_time_to_first_token_p50_seconds`, `sparkline_model_server_time_to_first_token_p95_seconds`, `sparkline_model_server_kv_cache_usage_ratio`, `sparkline_model_server_preemptions_per_second`, `sparkline_model_server_failures_per_second`, `sparkline_model_server_memory_bytes` | `port`: the server's port on the node |
| `sparkline_model_server_info` (always 1) | `port`, `software`, `version`, `model`: one series per loaded model |

Each `# HELP` line in the response says what its series measures.

**What a node that is down looks like.** `sparkline_node_up` is 1 while the node is online, and 0 in every
other state: connecting, stale, offline and error. A node that is not online exports only
`sparkline_node_up` and `sparkline_node_last_sample_timestamp_seconds`, so its other series go stale in
Prometheus and do not repeat the last reading. A node is stale after `stale_after_s` (5 s) without a
sample, so give an alert on `sparkline_node_up == 0` a `for:` of a minute or more. A reading that a node or
a model server does not report has no series. It is never 0.

**What is not exported.**

- The GPU totals of a node (`gpu.util`, `gpu.temp_c`, `gpu.power_w`, `gpu.mem_used`). Aggregate the per-GPU
  series, for example `sum by (node) (sparkline_gpu_power_watts)`.
- Network errors and drops. The agent counts them per sample interval, so a scrape every 15 s would miss
  most of them.
- A model-server reading that comes from an agent newer than the console, because the console does not know
  its unit.
- Processes, events, alert rules and benchmark results.

## Inference performance

**How many coding agents can I run?** Start in **Will it fit?** to [plan a model load](docs/coding-agents.md).
Choose a repo, local model files, serving recipe, DeepSeek 1214 on vLLM or the limits from an engine
startup. Sparkline checks the available memory on each eligible node. The default plan aims for up to
eight agents at 256K each, rejects windows below 128K and includes 8K for each reply.

On a running model choose **Test coding agents** to check the balance against real prompt sizes,
overlapping replies and speed. Review the request count before starting. A comparison can send
millions of input tokens. For a walkthrough without hardware, choose **Plan agents** on the demo
Duo recipe, start that simulated recipe and test it.

![Simulated selection of six coding agents with 192K per agent](docs/screenshots/coding-agents-light.png)

**Which concurrency can I use for a fixed prompt size?** Start on the node's **Model servers** panel or a running recipe.
Choose the model if the port serves several, then select **Benchmark this model**. Review the node,
endpoint and model ID. The agent sends the requests, so loopback means that node. Agents on 0.5
cannot confirm the full model ID or report a benchmark address. Their form defaults to loopback,
which you may need to edit for a server listening on a LAN address only.

For a single model with an older agent or a shortened ID, select **Benchmark this server**.
Leaving **Model** blank lets the agent look up the first ID on the server. On a shared port,
enter the full ID in **Benchmarks** when it cannot be prefilled. A model-server discovery key
is never copied into benchmark parameters. The endpoint must accept the benchmark's requests.

1. Pick a workload or edit its fields. **Interactive chat**, **Short code prompt**, **Long context** and
   **Batch** set synthetic prompt length, maximum output and concurrency. The same synthetic text
   generator runs in each case. For tool-call quality use the separate tool-calling evaluation.
2. Start with a **Quick estimate**. Check the total requests and estimated load before confirming.
   A sweep runs levels sequentially, starting at one stream and doubling up to the selected limit.
   At each level a stream makes another request when its previous one finishes. Other traffic on the
   server can affect the result. Large prompts and output limits must fit the model's context.
3. In the finished sweep, adjust the **Capacity planner** targets. They live in this browser and
   re-evaluate recorded results without sending traffic. The highest match is the largest **tested**
   number of concurrent streams meeting all three limits. Peak output can occur at a different level.
   The default limits are 750 ms to first token, 20 tokens/s per request and 0% failures.
   Adjust them to your workload. Dashed lines mark the timing and speed targets on the charts.
   If a server switches models behind an alias, the measurements stay visible. Sparkline withholds
   the capacity recommendation for that client. Repeat the sweep with one model before validating.
   In the [simulated sweep](docs/screenshots/bench-sweep-light.png), eight streams meet all three
   limits at 90% of peak output. At 32 streams the p95 first token takes more than 1.5 seconds.
4. Use **Review validation run** to repeat the workload with at least 128 requests per level.
   Eight samples make the nearest-rank p95 the slowest request. Check the number of measured decodes
   too. A decode rate needs two separate text arrivals. A buffered reply can have an accurate token
   count and no measurable decode interval. The rate excludes the tokens already present at the
   first text arrival. Sparkline uses one token when the server omits the initial count.
   If usage is missing or inconsistent, Sparkline estimates
   token counts from streamed chunks and labels the rates. Repeat under similar load before making
   capacity decisions.
5. Choose **Results and baseline** and **Set as baseline** on a successful, complete run. Run the
   same workload again to check for regressions. **Compare** also works for deliberate changes to
   models, engines or settings. Sparkline flags differences that make regression labels misleading.
   Enter the same targets once to compare the highest matching concurrency for each client across runs.
   If a server reports a different model behind a request alias, Sparkline shows both names. Reruns
   send the alias. A changed response name separates baselines, and inconsistent names in one run
   prevent a baseline. A change of weights with no change in any reported identifier can go undetected.
   The p10 decode rate is a saved result, so a slowdown in the tail can appear in the benchmark
   timeline even if the median is stable.
   Use **Share card** on a result to export a PNG. For a sweep it pairs the highest match with
   the targets saved in this browser. Pick a benchmark client if more than one ran the workload.
   The hardware line describes that client. Use **JSON** for the full measurements and token sources.
6. To monitor live traffic, configure alerts from a model card or a result that still matches a live
   model on that node and port. Review the thresholds and save the rules. You can alert on p95 time
   to first token, queue depth and reported failures per second. Rules follow the **port** if the
   model changes. They evaluate only available server readings. A saved benchmark baseline is checked
   on subsequent comparable runs. Saving it does not schedule traffic. Live alerts and recoveries can
   use your notification channels. Benchmark regressions appear in the event timeline.
   The timeline shows the latest 500 events. **Open alerts** keeps showing earlier alerts until they
   resolve, even past the usual 30 days of event history. Acknowledging an alert leaves it open.

The first-token target is an upper bound on p95 latency for successful requests. The decode target
is a lower bound on p10 speed, so a few very fast replies cannot hide a slow tail. The failure target
uses failed requests as a percentage of all attempts at that level. This client-side percentage and
the live server's failure rate have different units. A cancelled or incomplete sweep cannot establish
capacity. Older agents may lack token provenance or decode sample counts.

Where available, **tokens per joule** estimates output efficiency for a managed, single-node GB10
recipe using reported completion tokens and GPU rail energy over the benchmark. The measurement includes
prefill and any other work on that GPU. It excludes the rest of the machine. Other topologies, estimated
token counts, failed requests and missing power samples cannot give a comparable figure.

Try it in the [demo](#try-it-in-one-minute-no-spark-needed). The benchmark history includes a completed
32-stream sweep and the simulated vLLM server on spark3 reports queue, latency and failure metrics.

## Benchmarks

Benchmarks run only when you confirm them in the console. One job runs per node at a time.

| Benchmark | What it measures | Default duration | Impact | Needs |
|---|---|---|---|---|
| GPU matmul (`gpu-matmul`) | Dense GEMM TFLOPS for BF16, FP16, FP8 and FP4 (NVFP4 on GB10; reported as unsupported elsewhere) | about 20 s | High: saturates the GPU | Docker + PyTorch image |
| Unified memory bandwidth (`mem-bandwidth`) | Copy/triad GB/s from the GPU and from the CPU (all, performance and efficiency cores; all cores only on a CPU without a performance/efficiency split) | about 10 s | Medium: slows running inference | Docker + PyTorch image |
| CPU throughput (`cpu-throughput`) | Single- and multi-core MB/s, per core type (all cores only on a CPU without a performance/efficiency split) | about 25 s | Medium CPU, GPU barely affected | nothing extra |
| NCCL all-reduce (`nccl-allreduce`) | All-reduce bus bandwidth between the two nodes over the CX7 rails | about 10 s | Medium: stalls a TP=2 job | Docker + PyTorch image, 2 nodes |
| RDMA bandwidth and latency (`rdma-bw-lat`) | `ib_write_bw` / `ib_write_lat` over one CX7 rail | about 10 s | Low: saturates that rail | `perftest`, 2 nodes |
| NVMe storage (`storage-fio`) | Sequential 1 MiB and random 4 KiB read/write: MB/s, IOPS, p99 latency | about 35 s | Low, but heavy disk I/O | `fio` (optional) |
| Decode benchmark (`llm-decode`) | Concurrency ladder (default `1, 2, 3, 4`) with distinct non-repeating non-greedy prose prompts (`temperature` `0.7-1.0`, default `0.7`, `thinking` always on), unmeasured warmup pass, aggregate and per-stream decode tok/s, TTFT and optional speculative acceptance | 20 s to 3 min, depending on model and concurrency | Medium: real concurrent requests | An OpenAI-compatible endpoint on the LAN |
| Prefill benchmark (`llm-prefill`) | Context ladder (`4k` to `256k`, capped to served `max_model_len`) with salted non-cacheable high-entropy prompts, unmeasured warmup, verified cache-hit exclusion and overhead-adjusted prefill tok/s + raw TTFT | 30 s to 5 min, depending on context ceiling | Medium to high: saturates prefill compute | An OpenAI-compatible endpoint on the LAN |
| LLM inference (`llm-inference`) | TTFT, prefill and decode tokens/s, memory footprint, with a live view of every concurrent stream and an optional sweep over concurrency levels | Seconds to hours, depending on model, prompt and concurrency | Real requests, heavy load for long prompts | An OpenAI-compatible endpoint on the LAN |
| LLM showcase (`llm-showcase`) | A view to watch rather than a measurement: up to 32 short real prompts (prose, structured output or both) streamed at once, one request each, all started together and by default all writing the full output length, so they decode side by side and end together; each stream's text and tokens/s live next to the server's own generation rate from `/metrics`, and the full answers kept with the run | under a minute at the defaults (4 streams, 512 tokens), depending on the model | Medium: real requests to your server | An OpenAI-compatible endpoint on the LAN |
| Tool-call eval (`tool-eval`) | How well the served model uses tools: tool-eval-bench's multi-turn scenarios with mock tools, graded pass, partial or fail into a 0–100 score, with category scores and a trace per scenario; optionally several trials for the score's spread, Pass@k and Pass^k | Core (15 scenarios) a few minutes, Standard (69, the default) 20–30 min, Hard Mode (28) about 15 min, all 97 30–45 min, depending on the model; times the number of trials | Medium: real requests to your server, for minutes | An OpenAI-compatible endpoint on the LAN with tool calling enabled (vLLM: `--enable-auto-tool-choice --tool-call-parser …`) |
| Thermal soak (`thermal-soak`) | Clock stability, throttling, temperature and TFLOPS drift under sustained load | 10 to 30 min | High: holds the GPU at full load | Docker + PyTorch image |

Notes:

- The PyTorch image (`bench_image`, default `nvcr.io/nvidia/pytorch:26.07-py3`) must already be pulled on
  each node. Until it is, the catalog marks the GPU benchmarks unavailable and shows the `docker pull`
  command. GPU containers need the NVIDIA Container Toolkit.
- NCCL uses `torch.distributed` with the NCCL backend inside the PyTorch container, because nccl-tests'
  `all_reduce_perf` needs an MPI launcher across nodes. It reports the same algorithm and bus bandwidth.
- Without `fio`, the storage benchmark uses a built-in O_DIRECT runner. The method is recorded with the
  results, and results from different methods are never compared. Install fio with `sudo apt install fio`.
- `sudo apt install perftest` enables the RDMA benchmark.
- The LLM benchmark keeps Concurrency streams busy: each one sends its next request as soon as its last one
  ends, and a level runs the larger of Requests and its number of streams. With **Sweep concurrency** it
  runs 1, 2, 4 … streams up to Concurrency, one level after another (24 gives 1, 2, 4, 8, 16, 24), and
  reports output tokens/s, decode tokens/s per request and TTFT for each level, plus the peak. While it
  runs, every stream shows its state (waiting for the first token, decoding, done), its tokens, recent
  tokens/s and the end of its text; afterwards the run keeps a timeline of every request. On vLLM it asks for
  usage in every streamed chunk (`continuous_usage_stats`), so live token counts stay exact when one chunk
  carries several tokens (MTP or speculative decoding).
- The LLM showcase sends one request per stream, all released at once. With **Fill to output length** (on by
  default) each prompt asks the model to keep writing and the request adds `ignore_eos`, `min_tokens` and an
  empty `stop` list, so every stream writes the full length; a server that rejects those fields (HTTP 400)
  gets the request again without them, and the run says so. A stream's tokens/s is its decode rate so far, the
  total is the sum over the streams still decoding, and "Server tok/s" is the server's own generation counter
  (`vllm:generation_tokens_total` or `sglang:generation_tokens_total` in `/metrics`, polled every 0.4 s), which
  also counts other users' requests. To see every stream decode together, keep Streams at or below the
  server's concurrent-sequence limit (vLLM `--max-num-seqs`). Its results (output and per-stream decode
  tokens/s, TTFT) describe this one wave of short prompts; use LLM inference to measure.
- The tool-calling evaluation runs [tool-eval-bench](https://github.com/SeraphimSerapis/tool-eval-bench)
  2.8.0 (SeraphimSerapis, MIT) in a host process under the agent, with tool-eval-bench's defaults
  (temperature 0, 120 s per request, 8 turns, one scenario at a time). The agent installs it hash-pinned from
  `server/requirements.lock`; an agent installed before it was added says "tool-eval-bench isn't installed"
  until you re-run `install.sh agent --enable-benchmarks`. Before the scenarios, one tool-calling request
  checks the server: if it rejects tool calls (vLLM without `--enable-auto-tool-choice`), the run stops with
  the fix instead of scoring the few scenarios that got through. Thinking models also need a reasoning parser
  (vLLM `--reasoning-parser …`); without one the run warns that reasoning text arrives in the answer, which
  lowers the score. Scenarios that time out or hit server errors are excluded and the share graded is shown
  with the score; a run in which nothing could be graded fails. The run page offers tool-eval-bench's own
  JSON result for comparing with its CLI, sparkrun or Spark Arena.
- The evaluation's settings map onto tool-eval-bench's CLI: Scenarios "All 97" is `--hardmode` (the
  standard 69 plus the 28 Hard Mode scenarios) and "Hard 28" is `--hardmode-only`; Seed is `--seed`
  (sent to the server with every request) and Trials is `--trials`. So
  `tool-eval-bench --seed 42 --trials 8 --hardmode --base-url http://localhost:8888` is All 97, Seed 42,
  Trials 8 and Endpoint `http://localhost:8888`. Several trials run the same scenarios one after another, as
  the CLI does, and use its own statistics: the headline score is the mean, with its spread (σ), median, range
  and 95 % interval, plus Pass@k (passed in at least one trial) and Pass^k (passed in every trial), the
  scenarios that passed only sometimes, and each category's mean and spread. The verdicts and traces shown
  are the last trial's; the downloaded JSON is the CLI's `--json --trials` output.
- Each result records driver, CUDA and NVML versions, GPU name and UUID, clocks and temperatures at start and
  end, agent version, the suite's git hash (when run from a checkout) and SHA-256, hostnames, parameters and
  timestamps.

### Automated CLI benchmarks and card screenshots

To trigger benchmarks from local scripts and capture shareable card PNGs without exposing the full console
token, configure `bench_token` in `/etc/sparkline/console.toml` (or `SPARKLINE_BENCH_TOKEN`) and store the
same token in a user-only `0600` file:

```sh
TOKEN=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
# Add bench_token = "<TOKEN>" to /etc/sparkline/console.toml and restart sparkline
install -d -m 0700 ~/.config/sparkline
(umask 077 && printf '%s\n' "$TOKEN" > ~/.config/sparkline/token)
```

Pass the token via an `Authorization: Bearer` header (or sign in via `POST /api/v1/auth/login` to receive a
scoped session cookie). Never put tokens in URLs.

```sh
TOKEN=$(cat ~/.config/sparkline/token)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9700/api/v1/bench/runs
```

Every benchmark run also exposes a clean, chromeless card route for headless screenshots at
`/benchmarks/runs/<run_id>/card?theme=dark` (or `theme=light`). The page sets `data-card-ready="true"` once
run data and webfonts have finished rendering, and requests only `bench_token`-permitted endpoints.

### Typical results on a DGX Spark (GB10)

Measured on two idle DGX Sparks with the default parameters unless noted (2026-10-07). Use them to tell whether
your own run is in the right range; [DISCOVERY.md](DISCOVERY.md) has the spread, the cross-checks and the
caveats.

| Benchmark | Typical result |
|---|---|
| GPU matmul at 16384³ | BF16 ~99, FP16 ~98, FP8 (per-tensor scale) ~197, FP4 (NVFP4) ~347 TFLOPS. FP8 with per-row scales is much slower (~56) |
| Memory bandwidth | GPU copy / triad ~222 / ~224 GB/s (about 82 % of 273 GB/s). CPU ~120 GB/s for every core set; the efficiency set is level with or slightly ahead of the performance set |
| CPU throughput | ~246 MB/s per Cortex-X925 core, ~125 per Cortex-A725 core, ~2450 / ~1250 for each set of 10, ~3660 for all 20 |
| NVMe (built-in runner, 4 GiB) | sequential write ~5–8 GB/s, read ~8–9.5 GB/s; 4 KiB random ~12–18 k IOPS with 4 workers, ~110–185 k with 32 |
| RDMA, one rail | ~109 Gb/s write bandwidth at 64 KiB, ~1.45 µs latency |
| NCCL all-reduce, both rails | ~22.5 GB/s bus bandwidth at 1 GiB, ~13 µs for 8 B |
| Thermal soak, 10 min at 8192 | ~95 TFLOPS BF16, under 1 % drop first to last minute, ~81 °C peak, SM clock ~2.15–2.18 GHz, no throttle reasons |
| LLM inference | depends on your model and server; Qwen2.5-0.5B on vLLM decodes ~160 tokens/s per request |
| Tool-call eval | not measured on these nodes yet. The score depends on the model and how it is served (chat template, tool-call and reasoning parsers, thinking on or off), not on the Spark, which mostly sets how long a run takes |

Each CX7 rail is its own PCIe Gen5 x4 link (~109 Gb/s of payload), but both rails share one 200 Gb/s port: run
together they carry ~185 Gb/s, which is the ceiling NCCL reaches.

## Recommendations

The **Recommendations** page lists settings that DGX Spark owners recommend to each other. In 0.3.0 there are
four.

| Setting | What it changes | One click | Survives a reboot |
|---|---|---|---|
| Cap the GPU clock at 2200 MHz | `nvidia-smi -lgc 0,2200` | Yes | Sparkline applies it again at boot |
| Cap the performance cores at 3000 MHz | `scaling_max_freq` of the ten fast cores | Yes | Sparkline applies it again at boot |
| Boot without the desktop | `systemctl set-default multi-user.target` | Yes, from the next boot | Yes |
| Set Display Reserved Memory to Auto | A firmware setting, then a reboot | No. The page shows the exact steps | Yes |

Each setting shows its sources, the benefit and the cost that owners report, how to undo it, and what could
go wrong. The three one-click settings carry Sparkline's measurements on a real DGX Spark alongside their
evidence files; Display Reserved Memory remains an unmeasured community claim because measuring it requires
a firmware reboot.
[docs/recommendations/README.md](docs/recommendations/README.md) says what counts as a measurement and how to
make one.

**Each node is checked.** The agent reads, without root, whether a setting is applied on its node. A setting
that is applied is not recommended for that node. The GPU driver does not report a clock cap, so the agent
looks for Sparkline's own record or for an active systemd unit that runs `nvidia-smi -lgc`, and compares the
live GPU clock with the cap. A unit that sets a cap above 2200 MHz does not count as applied. A cap that
you typed by hand is not visible to the agent.

**One click needs the node's consent.** Install the agent with `--enable-tune` to get the **Apply** and
**Undo** buttons for that node. On a node that is already installed, run `install.sh agent` again with
`--enable-tune` added to the flags it was installed with: the installer turns off what is left out, so keep
`--enable-benchmarks` if the node runs benchmarks. Every click asks for confirmation, and the confirmation lists the commands
that make the same change by hand. Without the flag, the page shows those commands for you to type. A setting that something other than Sparkline applied
shows as applied, with no **Undo** button: undo it where it was set. [Security model](#security-model) says
what the flag allows.

`GET /api/v1/recommendations` returns the list and every node's state.
`POST /api/v1/recommendations/{id}/apply` and `/undo` take `{"node": "...", "confirm": true}`. The node
answers 409 to an apply unless it reports the setting as not applied, and to an undo of a setting that
Sparkline did not apply.

## Keyboard shortcuts

Press `?` in the app to see this list. Single-key shortcuts pause while you type, and can be turned off in
the same dialog.

| Keys | Action |
|---|---|
| ⌘K / Ctrl+K | Command palette: jump to nodes, metrics, benchmarks and actions |
| `?` | Show keyboard shortcuts |
| `g` then `o` / `a` / `b` / `r` / `s` | Go to Overview / Alerts / Benchmarks / Recipes / Settings |
| `1` to `9` | Jump to node 1 to 9 |
| `w` | Wall mode |
| `t` | Cycle the theme |
| `Esc` | Close a dialog, leave wall mode |

## Troubleshooting

**"Agent unreachable on spark2".** On that node, run `sudo systemctl start sparkline-agent`. If it does not
stay up, `journalctl -u sparkline-agent -n 50` says why. Check that the URL in `console.toml` uses the
address the agent listens on: the agent logs `listening on <ip>:9750` at start-up, and
`curl http://<ip>:9750/healthz` needs no token. A firewall must allow port 9750 from the console host.

**"Agent on spark2 rejected the console's token".** The console's `agent_token` doesn't match the agent's
`token`. Compare them with `sudo grep token /etc/sparkline/*.toml` on the console host and on the node, and
edit one file so they match. Then restart the service whose file you edited:
`sudo systemctl restart sparkline` for the console, `sudo systemctl restart sparkline-agent` for the agent.
The console reads its config only when it starts, so its retries keep failing until then.

**The service exits straight away.** A config problem exits with status 2, and systemd doesn't retry it.
`journalctl -u sparkline-agent` shows the reason: invalid TOML, an unknown key, a refused public bind, or a
missing token.

**GPU panels say "not reported" or show an NVML error.** Run `nvidia-smi` on the node. If the driver was
updated, reboot or reload it, then `sudo systemctl restart sparkline-agent`. If `/dev/nvidia*` isn't
world-readable on your system, re-run `install.sh agent` so it adds the owning group.

**No ConnectX-7 throughput or RDMA state.** Check `ibv_devinfo` and `ip -br link`. A rail is listed only when
its interface exists. Throughput needs `/sys/class/infiniband/<dev>/ports/1/counters/port_{rcv,xmit}_data`.
Port-wide discard and CRC counters come from ethtool and are shown once per physical port.

**Storage benchmark says fio is not installed.** That is informational: the built-in runner is used. Install
`fio` if you want fio's numbers.

**GPU benchmarks say Docker is unreachable or the image is missing.** Re-run
`install.sh agent --enable-benchmarks`, and `docker pull nvcr.io/nvidia/pytorch:26.07-py3` on the node.

**The page says "Frontend not built".** The console can't find `web_dist`. Build it with
`cd web && npm ci && npm run build`, or check `web_dist` in `console.toml`.

## Help Sparkline support your hardware

If your machine isn't a DGX Spark, a recording of it lets Sparkline learn to read it. One read-only command
records what the agent reads, replaces your hostname, addresses, serial numbers and other identifiers with
placeholders, and writes an archive that you can attach to an issue:

```sh
uvx --from 'git+https://github.com/sfxnz/sparkline#subdirectory=server' sparkline-capture
```

[docs/record-your-machine.md](docs/record-your-machine.md) says what the recording holds, what it replaces,
and how to attach it.

## Development

See [DEV.md](DEV.md) for running everything from the repo, the web dev server with hot reload, the demo,
and the checks (ruff, mypy, pytest, TypeScript, ESLint, Vitest, Playwright with axe). The design and wire
contract are in [PLAN.md](PLAN.md). The hardware findings are in [DISCOVERY.md](DISCOVERY.md).
Issues and pull requests are welcome. Please run the checks in DEV.md before opening a pull request, and
report security problems privately as described in [SECURITY.md](SECURITY.md). [CHANGELOG.md](CHANGELOG.md)
lists the changes in each release, and [docs/RELEASING.md](docs/RELEASING.md) covers versions, releases and
the upgrade order.

## Architecture

```
  spark1                                  spark2
 ┌───────────────────────────┐           ┌───────────────────────────┐
 │ sparkline-agent  :9750    │           │ sparkline-agent  :9750    │
 │  collectors (NVML, /proc, │           │  collectors               │
 │   sysfs, ethtool, hwmon)  │           │  15 min ring buffer       │
 │  15 min ring buffer       │◄─ CX7 ──► │  SQLite 10 s / 1 min      │
 │  SQLite 10 s / 1 min      │  2×200G   │  benchmark runner         │
 │  benchmark runner         │           │                           │
 └─────────────┬─────────────┘           └─────────────┬─────────────┘
               │   REST + WebSocket, Bearer agent token (LAN)
               └───────────────────┬───────────────────┘
                     ┌─────────────▼──────────────┐
                     │ sparkline (console) :9700  │  merges nodes, stale/offline detection,
                     │  alerts + event timeline   │  reconnect with backoff, benchmark
                     │  benchmark orchestration   │  orchestration, results and baselines
                     │  console.sqlite, web app   │  (SQLite), serves the web app
                     └─────────────┬──────────────┘
                                   │  REST + WebSocket, session cookie or Bearer token
                     ┌─────────────▼──────────────┐
                     │ browser: React + TypeScript│  uPlot charts fed from typed-array
                     │  (Vite build, code-split)  │  buffers outside React; Zustand state
                     └────────────────────────────┘
```

One Python package (`server/`, package `sparkline`) provides both commands, `sparkline-agent` and
`sparkline`. The wire contract is `server/sparkline/common/schema.py`, mirrored in `web/src/lib/types.ts`.

## Limitations

- There is no built-in TLS. Use a reverse proxy or VPN if traffic leaves the LAN.
- Notifications come from the console. When the console is down nothing is sent, so a dead console is
  silent. Notification channels do not use an HTTP proxy.
- One shared agent token covers all nodes. Rotating it means editing every `agent.toml` and the console's
  `agent_token`.
- The GPU tab charts each reported GPU. GPU benchmarks target one NVIDIA GPU per node, even on
  multi-GPU machines. NCCL and RDMA benchmarks require exactly two nodes.
- GPU benchmarks need the PyTorch image already pulled, and the docker group (root-equivalent).
- Host-side benchmarks (CPU, storage, RDMA, LLM inference, tool-calling evaluation) run inside the agent's
  cgroup. Without `--enable-benchmarks` the agent is capped at half a core, so the catalog marks them unavailable
  ("CPU-capped", read from the cgroup's `cpu.max`) rather than letting a throttled run produce wrong numbers.
- Tool-calling scores compare only between runs of the same tool-eval-bench version and settings (scenarios,
  thinking on or off, seed, trials); each run records the version and tool-eval-bench's config fingerprint. Sparkline pins
  2.8.0. In 2.8.0 a thinking model can lose TC-45: its `tool_choice: "required"` check allows 256 tokens, and
  a model that spends them thinking or answers in prose gets the scenario excluded, so the share graded drops
  below 100 % (tool-eval-bench issue #299). A score with exclusions isn't comparable with a complete run.
- Since 2026-10-21 the LLM benchmark runs at least one request per stream: each level runs the larger of
  Requests and its number of streams, with or without the sweep. Runs with Requests below Concurrency
  therefore aren't compared with runs made before that, which sent fewer requests at once; set a new baseline
  for such a configuration.
- A recipe is servable only when its repository has a `sparkline.toml`. A recipe uses one or two nodes, and a
  node serves one recipe at a time. The console needs internet access to list recipes, and every node that
  serves needs it too.
- Agents run directly on the host to read `/proc`, sysfs and, for NVIDIA GPUs, NVML.
- `install.sh` targets systemd-based Linux (DGX OS / Ubuntu 24.04) and needs PyPI access at install time.
- Sparkline is built and tested on DGX Spark (GB10, aarch64). On other Linux machines, the agent can
  collect host metrics without an NVIDIA GPU. The Memory tab separates dedicated VRAM on each discrete
  GPU from system RAM. Model fit estimates cover one GPU at a time.
- On x86, only Intel hybrid CPUs split into performance and
  efficiency cores, from the CPU lists of the kernel's `cpu_core`, `cpu_atom` and `cpu_lowpower` perf PMUs. Other
  x86 CPUs, including AMD parts that mix Zen 5 and Zen 5c cores, show all cores as one group. The CPU views count
  each SMT thread as a core.

## License

[MIT](LICENSE). The tool-calling evaluation uses
[tool-eval-bench](https://github.com/SeraphimSerapis/tool-eval-bench) by SeraphimSerapis (MIT), installed from
PyPI. Sparkline is an independent project, not affiliated with or endorsed by NVIDIA. NVIDIA, DGX and ConnectX
are trademarks of NVIDIA Corporation.
