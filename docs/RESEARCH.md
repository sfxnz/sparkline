# Sparkline beyond the DGX Spark: research and proposals

> Research notes from 2026-10-30. This is a proposal, not a plan of record: nothing in it is built yet. Part 0 is the
> recommendation. Parts A to C hold the full findings it rests on, with a source for every claim.

**Question.** What would it take for Sparkline to support Apple Silicon Macs, AMD GPUs and APUs, and NVIDIA
hardware beyond the DGX Spark? Which optimisations and new features would make the biggest difference to
everyday use?

**Method.** Three investigations ran in parallel against primary sources: vendor API references and headers,
kernel docs and kernel source, man pages, the projects' own source code and their first-party issue trackers.

- [Part A](#part-a-hardware-telemetry-backends): hardware telemetry backends for Apple Silicon, AMD, and NVIDIA
  beyond GB10. What a 1 Hz daemon can read, with what privilege, and a proposed collector interface.
- [Part B](#part-b-codebase-audit-portability-seams-and-optimisations): an audit of this codebase. It lists every
  DGX-specific assumption by `file:line`, then optimisations measured on spark1.
  [Part B.2](#part-b2-web-audit) is its web-only sub-audit.
- [Part C](#part-c-features-for-everyday-use): features. Covers what inference servers expose, comparable tools,
  integrations, and the evidence of user demand.

**Limits.**
- **Hardware coverage:** nothing was run on a Mac, on AMD hardware or on a discrete NVIDIA card. For those
  platforms, Parts A and C come from sources only.
- **Measurements:** the Part B measurements were taken on spark1 (GB10) with light read-only probes, plus a demo
  console on a spare port. The live install and the running containers were not touched.
- **Line numbers:** taken from the working tree on 2026-10-30, which included uncommitted changes to the alert
  files.
- **Labels:** *(inference)* or **[inference]** marks a conclusion of the research rather than something a source
  states. *unverified* marks a gap that could not be closed. Each part ends with its own "could not verify" list.
- **Effort:** effort sizes (S under a week, M 1–3 weeks, L more) are estimates.

**Spot-checks.** The most load-bearing claims were re-checked by hand, and all matched:
- `agent/store.py:182-187`: the history query runs `json.loads` on every full row.
- `agent/collectors/cpu.py:154`: per-core clocks come from `scaling_cur_freq`.
- `agent/info.py:70-79`: collector constructors have no error handling.
- `nvml.h` in CUDA 13.0: `nvmlDeviceGetViolationStatus` is deprecated and "will be removed in CUDA 14.0".
- sparkDash's repo metadata via the GitHub API: created 2026-07-19, Apache-2.0, 785 stars.
- llama.cpp `common/common.h:632`: the default port is 9931, since commit b42b7e6 (#30159, 2026-10-09).

---

## Part 0: Proposal

### 0.1 What the research found

1. **Sparkline has a fast-growing competitor in its own niche.**
   - sparkDash (MiaAI-Lab/sparkDash, Apache-2.0) gained 785 stars in its first three months.
   - It already ships:
     - monitoring for 14+ inference engines
     - ntfy, Discord, Slack and webhook alerts
     - Prometheus and MQTT
     - a PWA
     - Mac, AMD and multi-GPU support
   - Sparkline's edge lies elsewhere: an unprivileged, sandboxed agent; honest "not reported" telemetry; and
     benchmarks with baselines (C §0, §2).
   - Proposed response: match the table stakes with a lean build, then stand out on what nobody does well:
     - memory fit on unified memory
     - showing *why* inference slowed
     - honest power figures
2. **The everyday performance problem is history, not sampling.**
   - The agent meets the brief's <1 % CPU target at 0.85 % of one core.
   - Opening a 7-day chart is the problem. The agent parses every full row in range: 662–752 ms and +314 MiB per
     chart, and 4.05 s for the GPU tab's six requests.
   - A monitor-only agent (MemoryHigh=384M) crosses its soft memory limit on one 7-day view.
   - Extracting only the requested keys inside SQLite brings this to 83 ms and +9 MiB (B §2.1 #1).
3. **The agent isn't portable yet, but the seams are small.**
   - **macOS:** the agent crashes at startup on unguarded `/proc` and `/sys` reads.
   - **AMD:** it runs, but every GPU panel is blank.
   - **Discrete or multi-GPU NVIDIA:** every GPU is collected, but GPU memory is subtracted from system RAM, VRAM
     is never sampled, and the web reads `gpu0` in 84 places (B §1.0).
   - The "not reported" mechanism is sound per metric. It extends to these platforms with additive schema changes
     (B §1.7–1.8; A "Proposed capability-based collector interface").
4. **Each platform can be read without root, but not equally well.**
   - **NVIDIA:** NVML is unprivileged and stable.
   - **AMD:** amdgpu sysfs, hwmon, the `gpu_metrics` blob and KFD per-process files are unprivileged and stable.
   - **Apple:** GPU, power and temperature data come only through private interfaces. macOS 27 locks the IOReport
     CPU/ANE energy counters behind a private entitlement. The practical path is IORegistry via ctypes plus
     `macmon pipe` (≥ 0.9.0) as a child process, with root `powermetrics` as the fallback (A, Apple).
5. **There are three memory models, and Sparkline handles one.**
   - **Dedicated VRAM:** discrete GPUs.
   - **Unified memory:** GB10, and Apple with its `iogpu.wired_limit_mb` cap.
   - **Carve-out plus GTT:** Strix Halo. ROCm "VRAM" allocations actually land in GTT, which defaults to about
     50 % of RAM through `ttm.pages_limit` (A key finding 3; A "Strix Halo unified memory").
6. **"Power" means something different on each platform, and Sparkline's cost figure is low on GB10.**
   - **GB10:** NVIDIA staff confirm it reports the GPU rail only. One user with a wall meter measured it at
     12–27 % of real draw.
   - **Discrete NVIDIA:** reports board power.
   - **AMD APUs:** report the whole SoC.
   - **Apple:** reports estimates (A key finding 4; C F8).
7. **The biggest everyday feature gap is a live "model servers" panel.** Outbound notifications come next, then a
   "will it fit" check (C §4).

### 0.2 Recommended roadmap

The phases are ordered so that today's GB10 users benefit first, the platform seam lands before any new backend,
and each new backend is one module rather than a rewrite.

#### Phase 1: quick wins on today's hardware (each S)

| # | Change | Where | Evidence | Gain |
|---|---|---|---|---|
| 1 | History queries fetch only the requested keys (`data->'$."key"'`, keys validated against a strict pattern) | `agent/store.py:182-187` | B §2.1 #1 | A 7-day chart gets 8× faster and uses 35× less memory. Monitor-only agents stay under MemoryHigh |
| 2 | The console passes the agent's history response through instead of re-encoding it | `console/app.py:368` | B §2.1 #3 | 12–84 ms less event-loop blocking per large response, which also delays the live stream |
| 3 | gzip API JSON (Starlette `GZipMiddleware`, 2 KiB minimum) | `console/app.py` | B §2.1 #4 | `/api/v1/live` drops from about 740 KiB to about 170 KiB per node on each page load or reconnect |
| 4 | Per-core clocks come from `cpuinfo_avg_freq`, falling back to `scaling_cur_freq` | `agent/collectors/cpu.py:154` | B §2.1 #5 | Real clocks on GB10, so 20 of 111 stored keys stop being constants |
| 5 | NVMe temperatures and RDMA state/rate move to the 10 s cadence, reading one mlx5 sensor per chip | `thermal.py:149-159`, `net.py:254-257` | B §2.1 #6 | About 25 ms less wall time per tick and about 13 fewer device queries a second |
| 6 | Strip `node_states` in SQL when listing benchmark runs | `console/bench_store.py:54-73` | B §2.1 #8 | Avoids an estimated 100–200 ms stall when opening Benchmarks after months of runs |
| 7 | Read throttle violation time from NVML field values 74/269 instead of `nvmlDeviceGetViolationStatus` | `agent/collectors/gpu.py:188` | A key finding 5; `nvml.h` (CUDA 13.0) | Keeps working once CUDA 14 removes the call |
| 8 | Label GB10 power and energy cost "GPU rail only" | web power and cost views | C F8 | An honest cost figure until whole-system power lands |
| 9 | Fix five bugs (listed below this table) | web views; agent `info.py` | B §2.1 bugs; A key finding 11 | Correct empty and unsupported states |

The bugs in item 9:
- an endless loading skeleton (`Gpu.tsx:170`)
- the power limit always shows as unsupported (`Power.tsx:56`)
- the RDMA note ignores `counter_source` (`Network.tsx:43`)
- charts stay blank for unlisted null metrics
- the agent never emits the `gpu0.power_w` and `cpu.psi_some` unsupported keys that the web looks up

Then, at size M:
- Send one history request per tab instead of one per chart (`web/src/store/history.ts:30-46`; the GPU tab drops
  from 6 requests to 1).
- Keep the console's ring as JSON rather than pydantic objects (`console/nodes.py:177`; about 19 MiB less console
  memory per node) (B §2.1 #2, #7).

Also fix the flaky LLM-stream test (`tests/test_agent_bench_runner.py:1815`, B §2.3).

#### Phase 2: notifications and a Prometheus endpoint (S + S)

Ship these before the platform work. They help today's users, and they are the most-requested table stakes.

- **Outbound notifications** for the alerts Sparkline already raises. Start with native ntfy, Discord, Slack and a
  generic webhook; Apprise can come later if wanted (C F2). Demand evidence: Beszel #71 and #716, each with about
  25 reactions.
- **A Prometheus/OpenMetrics `/metrics` endpoint** on the console (C F4). Grafana users can then adopt Sparkline
  without giving anything up.

#### Phase 3: the platform seam (M–L; needed before any new platform)

All schema changes are additive, so `SCHEMA_VERSION` stays at 1 (B §1.8). The list below combines the two
proposals in Parts A and B:

1. **Fault-isolate collector construction** (`agent/info.py:70-79`). A collector that fails to build becomes
   `Unsupported(metric=<prefix>)` instead of crashing the agent.
2. **Add a `GpuBackend` protocol** behind today's `GpuCollector`, with `open`, `caps`, `sample`, `proc_mem` and
   `proc_util`. Run one chain per vendor; the first backend that opens wins. Today's NVML code moves over almost
   unchanged (A "Proposal" b, h).
3. **Make backends declare capabilities.** Each backend's `caps()` builds `NodeInfo.unsupported`, and any key a
   backend doesn't mention counts as unsupported, so the list is complete by construction (A "Proposal" a).
   - Add `Unsupported.kind`: `hardware`, `access` or `dependency`.
   - The UI can then say "needs root" or "install macmon" where that is the real reason, instead of "not reported by
     this hardware" (A "Proposal" f).
4. **Make the memory model explicit.**
   - `GpuInfo` gets `vendor`, `memory` (`unified`, `dedicated` or `carveout`) and `vram_total`.
   - `GpuSample` gets `vram_used` and `shared_used`.
   - The memory collector subtracts only `shared_used` from system RAM. That fixes the discrete-GPU RAM breakdown
     without touching the memory view's maths (A "Proposal" c; B §1.8 items 4 and 6).
5. **Label power by scope** with `GpuInfo.power_scope` (GPU rail, board, package or estimate), so every power reading
   says what it covers (A key finding 4; B §1.8).
6. **Add node-level GPU aggregates and per-GPU web sections.**
   - New keys `gpu.util`, `gpu.power_w`, `gpu.temp_c` and `gpu.mem_used` feed the overview, wall mode, status pill
     and default alerts.
   - The web gets per-GPU sections (B §1.8 items 5 and 10; B.2 §3).
7. **Make sentinel values backend rules.** Each backend turns its known "0 means unknown" values into `None` before
   they reach a sample (A "Proposal" g).
8. **Give interconnects generic labels** plus `nic_model`, so a non-ConnectX link isn't called ConnectX-7
   (B §1.8 item 7).
9. **Add simulated Mac, AMD Strix Halo and 4-GPU NVIDIA nodes to `--demo`.** CI then exercises every path without
   the hardware (B §1.8).

#### Phase 4: backends, in this order

1. **NVIDIA discrete and multi-GPU.** This is the cheapest because NVML already works.
   - It needs:
     - VRAM sampling
     - the fan, memory-clock and PCIe readings that are probed today but never sampled
     - the graphics process list
     - the per-GPU web from Phase 3
   - GeForce has only "Limited Support" in NVML, so probing each field at run time stays the only reliable test.
   - Skip DCGM (A "DCGM: worth it?").
2. **AMD, via amdgpu sysfs.**
   - Read hwmon, parse the `gpu_metrics` blob (dispatching on its header version) and read KFD per-process files.
     No ROCm is needed.
   - amdsmi is an optional extra for Instinct cards.
   - Start with Strix Halo: it is the closest competitor to the Spark, and its memory model (GTT, `ttm.pages_limit`)
     is what users struggle with (A "AMD").
3. **Apple Silicon.**
   - Host collectors use psutil and sysctl.
   - GPU utilisation, in-use memory and per-process GPU time come from IORegistry via ctypes.
   - Power, clocks, temperatures and fans come from a `macmon pipe` child process, or `powermetrics` when the agent
     runs as root.
   - The service is a launchd LaunchDaemon, not a LaunchAgent, so it starts at boot and gets local-network access.
     macOS needs its own install path (A "Apple Silicon").

Each backend gets parsing tests on fixtures captured from a real device, following the existing pattern
(A "Proposal" i).

#### Phase 5: features that make a difference every day

Ranked by everyday impact (C §4). Platforms: N = NVIDIA, A = AMD, M = Mac.

| Rank | Feature | Platforms | Effort | Why |
|---|---|---|---|---|
| 1 | **Model servers panel.** Auto-discovers vLLM, llama.cpp, Ollama, SGLang, LM Studio and MLX, and shows each one's status, loaded model, memory, tok/s, queue, KV cache and TTFT | N A M | M → L | Answers the daily questions, and every server exposes the data (C §1, F1) |
| 2 | **Inference-aware alert rules:** server down, model unloaded, backlog, KV cache full. Uses the Phase 2 notifications | N A M | S | C F3 |
| 3 | **"Will it fit" estimator** against live free memory (VRAM, unified memory, the wired limit or GTT), using HF safetensors metadata, GGUF headers or `config.json` | N A M | M | No monitoring tool has it, and users hit it (vllm#46307, gpustack#4848) (C F5) |
| 4 | **One throttling signal across vendors.** Follows from the throttle codes in Phase 3 | N A, M partial | M per platform | C F7 |
| 5 | **Phone layout and PWA,** with HTTPS guidance via Tailscale | N A M | S → M | Most "is it up?" checks happen away from the desk (C F6) |
| 6 | **Whole-system power, energy per token and honest cost,** from a smart plug (Shelly, Tasmota), APU SoC power or macmon | N A M | S → M | C F8 |
| 7 | **Model storage inventory** across the HF cache, Ollama, llama.cpp and LM Studio | N A M | M | No tool shows all runtimes at once (C F9) |
| 8 | **Usage history per model:** tokens per day, uptime, peak tok/s | N A M | S after #1 | C F10 |
| 9 | **Cause annotations on inference charts:** throttling, memory pressure, OOM kills and restarts marked on the throughput line | N A, M partial | M | Sparkline's differentiator: it explains slowdowns (C F11) |

Pitfalls for whoever builds feature #1 (C §0, §1):
- llama.cpp's default port moved from 8080 to 9931 on 2026-10-09.
- TensorRT-LLM's JSON `/metrics` is emptied by each read.
- vLLM renamed several metrics (`gpu_cache_usage_perc` became `kv_cache_usage_perc`), so match names flexibly.
- SGLang and KoboldCpp answer like Ollama, so fingerprint servers carefully.
- llama.cpp's `/metrics` used to wake sleeping models.

### 0.3 Decisions for the maintainer

1. **Test hardware.** The research had no Mac, AMD or discrete NVIDIA machine, so Parts A and C rely on sources for
   those platforms. Each backend needs a real device, or community testers, to capture fixtures before release.
2. **macmon on macOS.** Require it via Homebrew, bundle it, or show Mac power as "install macmon" until it is
   present? Part A recommends spawning it as a child process, pinned to ≥ 0.9.0.
3. **`Unsupported.kind`.** Adopting it replaces the single message "not reported by this hardware" with three
   accurate ones.
4. **Throttle codes on the wire** (A "Proposal" d). This is the only proposal that changes the web contract beyond
   adding nullable fields.
5. **Model load/unload controls** (C F14). These change the security posture: today the agent runs nothing beyond
   whitelisted benchmarks. Leave them out unless users ask.
6. **Positioning against sparkDash.** Match its table stakes, or differentiate only?

### 0.4 Not verified (highest impact; each part has the full list)

- **macOS:** whether a non-root LaunchDaemon with no login session can read IOReport and SMC (A); also the default of
  `iogpu.wired_limit_mb` (A).
- **AMD:** the units of Strix Halo `gpu_metrics` v3.0, and how to decode AMD throttler bits for each GPU model (A, C).
- **NVIDIA GeForce:** which NVML calls work in practice. The current NVML reference page returned 404 during the
  research (A, C).
- **History at real scale:** real history database sizes on spark1 and spark2, and a real 7-day query through the
  live agent. Part B used a synthetic database built from real buckets.
- **Inference servers:** LM Studio's official default port and health endpoint, and current NIM 2.x metric names
  (C).

---

---

## Part A: Hardware telemetry backends

> Full report: Apple Silicon, AMD and NVIDIA beyond GB10. Original title: "Hardware telemetry backends for Sparkline: Apple Silicon, AMD, NVIDIA beyond GB10".

Research date: 2026-10-30. Question: what can a long-running, preferably unprivileged, 1 Hz monitoring daemon read
on each platform, and how should Sparkline's collectors be shaped so that unsupported metrics flow through as
"not reported"?

**Method and limits.**
- **Sources:** primary sources only. Those are vendor API references and headers, kernel docs and kernel source,
  man pages, and the source of macmon, mactop, asitop, Stats, amdgpu_top and jetson-stats, pinned to commits.
  Each section names the commits and versions it read.
- **Local checks:** the only things run were read-only `nvidia-smi` and pynvml probes on spark1 (GB10). Spark1's
  driver is now 580.178.04, while DISCOVERY.md still records 580.173.02.
- **Not run on hardware:** nothing was run on a Mac or on AMD hardware. Those sections come entirely from sources.
- **Labels:** "(inference)" marks a conclusion of this research, not a statement from a source. "(from memory,
  unverified)" marks the few gaps that could not be closed. Repo citations are `path:line` in the current working
  tree, which has uncommitted changes. The collector files cited are not among the modified ones.
- **Short repo paths:**
  - `gpu.py`, `memory.py`, `thermal.py` and `cpu.py` are in `server/sparkline/agent/collectors/`.
  - `info.py` is `server/sparkline/agent/info.py`.
  - `*.tsx` and `*.ts` files are under `web/src/`.
  - `nvml.h:N` is a line of `/usr/local/cuda-13.0/include/nvml.h` on spark1.

### Key findings

1. **Device-level telemetry needs no privilege on NVIDIA and AMD.**
   - NVIDIA: NVML needs only the 0666 `/dev/nvidia*` nodes.
   - AMD: every amdgpu power-management and `mem_info_*` sysfs/hwmon file is `S_IRUGO`, and the `gpu_metrics`
     blob is world-readable, so no ROCm and no `render` group are needed.
   - Apple: the data is readable without root, but only through **private** interfaces (IOReport, IORegistry,
     SMC, HID).
   - **macOS 27 gates the IOReport CPU/ANE energy counters** behind a private entitlement, and `sudo` does not help.
     Power without root now depends on macmon (≥ 0.9.0) and its per-firmware CLPC counter tables. Otherwise it
     takes root `powermetrics`.
2. **Per-process GPU data differs most between platforms.**
   - NVML lists every user's processes without privilege.
   - On AMD, the KFD sysfs (`/sys/class/kfd/kfd/proc/<pid>/vram_*`, `cu_occupancy`) is mode 0444 and covers
     ROCm/HIP servers. DRM fdinfo is ptrace-gated: a daemon sees only its own uid's processes unless it has
     `CAP_SYS_PTRACE`. fdinfo engine time also **does not count ROCm compute work**.
   - Apple exposes per-process GPU *time* for all users (`AGXDeviceUserClient` `accumulatedGPUTime`). It exposes
     **no per-process GPU memory**.
3. **There are three memory models, and Sparkline handles only one.**
   - *Dedicated VRAM:* NVML `GetMemoryInfo`, amdgpu `mem_info_vram_*`.
   - *UMA without a framebuffer:* GB10 uses the NVML per-process sum. Apple has `"In use system memory"`
     plus the `iogpu.wired_limit_mb` cap.
   - *APU carve-out + GTT:* on Strix Halo, ROCm "VRAM" allocations land in **GTT** whenever GTT is larger than
     the carve-out. GTT defaults to about 50 % of RAM through `ttm.pages_limit`.
   - Today `memory.py` subtracts the NVML per-process total from system RAM. On a discrete card that total is VRAM,
     so the RAM breakdown would be wrong (`README.md:602`).
4. **"Power" means something different on each platform.**

   | Platform | What the reading covers |
   |---|---|
   | GB10 | The GPU rail |
   | Discrete NVIDIA | Board power, a 1 s average on Ampere and newer (except GA100) |
   | AMD APU | Socket power for the whole SoC, CPU included |
   | Apple | IOReport *estimates* ("estimated and may be inaccurate"). SMC `PSTR` system power reads 0 on Mac Studio |

   Each backend must label its power by scope.
5. **Throttle reasons are vendor-shaped.**
   - NVML: a bitmask plus cumulative nanosecond counters. `GetViolationStatus`, which `gpu.py:188` uses, is
     "removed in CUDA 14.0"; use field values 74 and 269 instead.
   - AMD: `indep_throttle_status` bits on dGPUs, residency counters on MI300 and Strix (`gpu_metrics` v3.0).
   - Apple: only the `thermalState` enum.
6. **CPU package power.**
   - RAPL `energy_uj` has been root-only since the PLATYPUS fix (CVE-2020-8694), and `amd_energy` was removed.
     A dGPU host therefore has no unprivileged AMD CPU energy counter.
   - Strix Halo gets CPU and APU power from `gpu_metrics` v3.0. Apple gets it from IOReport/macmon.
7. **Interconnect counters.**
   - NVLink: NVML field values (Pascal and newer, fully supported devices).
   - PCIe throughput: NVML samples a 20 ms window; cumulative fields 197/198 are better at 1 Hz. AMD's `pcie_bw`
     blocks for 1 s and exists only on soc15 parts (Vega, MI100, MI200).
   - XGMI: Instinct only.
   - RDMA over Thunderbolt 5 (macOS 26.2+, enabled from Recovery) has **no documented traffic counters**. Only port
     state and speed can be read.
8. **NVML gives GeForce only "Limited Support"** (`nvml.h:51-58`). Almost every API is documented only for "fully
   supported devices", so probing each field at run time is the only reliable test. Sparkline already does this.
9. **Other NVIDIA tooling.** DCGM is not worth the dependency: its profiling needs a root hostengine and datacenter
   Volta+ GPUs, and NVML GPM gives the same metrics on Hopper+ without privilege (inference). Jetson Orin has no
   NVML; Jetson Thor does.
10. **Sentinel zeros are everywhere.** Each backend needs explicit "0 means not reported" rules to keep Sparkline's
    never-show-0 promise. Examples:
    - GB10: `NumFans=0` and T.Limit `0`.
    - AMD APU core and skin temperatures read `0` when unmeasured, and `0xFFFF` means unsupported.
    - macmon CPU/ANE power reads `0` when the counter is unavailable, and `PSTR` reads `0` on Mac Studio.
11. **Gaps in the current code** surfaced by this research:
    - `NodeInfo.unsupported` is not exhaustive. The web looks up `gpu0.power_w` and `cpu.psi_some`, which the agent
      never emits.
    - `mem_mhz`, `fan_pct` and `pcie_bps` are probed but never sampled.
    - Only the compute process list is read. On GB10 the graphics list holds Xorg and gnome-shell.
    - `GetTemperature` is deprecated in NVML 13.

### Cross-platform overview

The overview below summarises the four platform tables that follow. Every cell's source is cited in the row for
that metric in the platform's own table. "root" means the read needs elevated privilege; "–" means not reported by
that hardware or API.

| Metric | GB10 (today) | NVIDIA discrete / datacenter | AMD Radeon / Instinct | AMD Strix Halo APU | Apple Silicon |
|---|---|---|---|---|---|
| GPU utilisation | NVML % | NVML % (not in MIG mode); GPM SM-active on Hopper+ | `gpu_busy_percent`, `gpu_metrics` | same, but v3.0 activity is in 0.01 % on older firmware | IORegistry Device Utilization %; IOReport GPU residency |
| GPU memory | – (UMA; NVML per-process sum) | NVML `GetMemoryInfo` (VRAM) | `mem_info_vram_*` + `mem_info_gtt_*` | carve-out (`vram`) + GTT (where the LLM memory lands) | `"In use system memory"`; cap `iogpu.wired_limit_mb` |
| GPU power | NVML, GPU rail | NVML, board power, 1 s average on Ampere+ | hwmon `power1_average` (RDNA) / `power1_input` (MI300) | hwmon/`gpu_metrics`, **whole SoC** | IOReport estimate via macmon (macOS 27: CLPC path); root `powermetrics` |
| Energy counter | NVML mJ | NVML (Volta+) | `gpu_metrics` `energy_accumulator` (some firmware) | – | cumulative IOReport energy (inside macmon) |
| Power limit | – | NVML | hwmon `power1_cap` | – (STAPM limit in `gpu_metrics` only) | – |
| Clocks | SM/GR/video | + memory clock | `freq1/2_input`, `pp_dpm_*`, `gpu_metrics` | GFX + per-CPU-core clocks in v3.0 | residency-weighted GPU and CPU MHz (macmon) |
| GPU temperature | NVML | NVML, + HBM on datacenter | hwmon edge/junction/mem | edge only (+ v3.0 gfx/soc) | SMC/HID; `macmon pipe` gives averages only |
| Fans | – | NVML (boards with fans; intended speed) | hwmon RPM/PWM (not RDNA4 `fan1_input`) | – | SMC RPM (system fans) |
| Throttle reasons | NVML mask + ns counters | same, + supported mask | `indep_throttle_status`; MI300 PVIOL/TVIOL | v3.0 residency counters | `thermalState` enum only |
| Per-process GPU memory | NVML | NVML (not on Windows WDDM) | KFD `vram_*` (all users); fdinfo (same uid) | same; counted as "VRAM" but lives in GTT | – |
| Per-process GPU utilisation | NVML | NVML (not in MIG mode) | KFD `cu_occupancy`; fdinfo (same uid; no ROCm work) | same | `accumulatedGPUTime` (all users) |
| CPU package power | – | RAPL (**root**) | RAPL (**root**) | `gpu_metrics` v3.0 core/APU power | IOReport via macmon |
| CPU temperature | – | hwmon, via the existing thermal collector (depends on host CPU) | k10temp Tctl/Tccd | k10temp Tctl; v3.0 per-core | SMC/HID (macmon average) |
| Memory pressure | PSI | PSI | PSI | PSI | `kern.memorystatus_vm_pressure_level` (1/2/4), no PSI |
| Interconnect | CX7 netdev + RDMA counters | NVLink fields, PCIe bytes (197/198) | `pcie_bw` (soc15 only, 1 s blocking), XGMI (Instinct) | – | Thunderbolt `enN` bytes; RDMA state/speed only |

### Apple Silicon (macOS)

Apple publishes very little hardware telemetry API. The public, documented pieces are `host_statistics64`/`vm_statistics64` (memory), `sysctl` (memory pressure, core tiers), interface counters, `ProcessInfo.thermalState` and Metal's working-set limits. Power, clocks, DVFS residency, temperatures, fans and GPU utilisation come only from **private or undocumented interfaces**: IOReport (`/usr/lib/libIOReport.dylib`), IORegistry properties (`AGXAccelerator` `PerformanceStatistics`, the `pmgr` DVFS tables), the AppleSMC user client and `IOHIDEventSystemClient`. Apple's own `powermetrics` reads the same data but needs root. **macOS 27 changes things.** The IOReport "Energy Model" CPU/ANE counters stop updating for callers without the private `com.apple.private.pmgr.nrg.reporting` entitlement, and running as root does not help. macmon works around this by reading opaque per-firmware CLPC counter IDs ([a-mm-27], [a-mm-clpcdoc]). macOS 27 is the current release on 2026-10-30, and macmon's tables cover 27.0 and 27.0.1. Everything below comes from sources. Nothing was run on a Mac.

Repository permalinks are pinned to the commits read on 2026-10-30: macmon `39e98aa`, mactop (metaspartan) `8dbfaae`, Stats `288bbb9`, asitop `74ebe2c`, actop `65733f6`, zeus-apple-silicon `70e8956`.

| Metric | Source / API | Privilege | Units / cadence | Caveats | Source |
|---|---|---|---|---|---|
| GPU utilisation (residency) | IOReport `GPU Stats` / `GPU Performance States`, channel `GPUPH`. Active means non-`OFF`/`IDLE`/`DOWN` residency divided by the total. | None (user process) | Ratio over a window the caller picks (two `IOReportCreateSamples` calls, then `IOReportCreateSamplesDelta`). macmon defaults to 1000 ms. | This is **active residency**, not SM occupancy. macmon also gives `gpu_scaled_ratio`, which is residency × f/f_max. | [a-mm-filter], [a-mm-parse], [a-mm-sample], [a-mt-gpuph], [a-mm-ratios] |
| GPU utilisation (driver %) | IORegistry `IOAccelerator`/`AGXAccelerator` → `PerformanceStatistics` dict: `"Device Utilization %"`, `"Renderer Utilization %"`, `"Tiler Utilization %"` | None | Integer %, point read maintained by the driver. The refresh period is undocumented. | Undocumented keys. Several accelerator nodes can match, and actop takes the one with the highest reading. Stats falls back to `"GPU Activity(%)"` for Intel. | [a-stats-gpu], [a-actop-gpu], [a-osq-gpu] |
| GPU memory in use (unified) | Same dict: `"In use system memory"`, `"Alloc system memory"` | None | Bytes, point read | This is system RAM, not VRAM. Of the sources checked, only osquery reads these keys ("On Apple Silicon, these counters represent GPU memory usage"). The semantics are undocumented. | [a-osq-gpu] |
| GPU wired limit | `sysctl iogpu.wired_limit_mb`; Metal `MTLDevice.recommendedMaxWorkingSetSize`; MLX `device_info()["max_recommended_working_set_size"]` | Read: none (inference). Write: `sudo` (MLX docs). | MB (sysctl) and bytes (Metal). Static until someone changes it. | MLX wiring only works on macOS 15+. The default value (0 = OS policy) and the older name `debug.iogpu.wired_limit` are from memory and unverified. The working-set size is "an approximation of how much memory … this GPU device can allocate without affecting its runtime performance". | [a-mlx-wired], [a-mlxlm], [a-metal-rmwss] |
| Power: CPU / GPU / ANE / DRAM / GPU-SRAM | IOReport `Energy Model` channels: `CPU Energy` (Ultra: `DIE_n_CPU Energy`), `GPU Energy`, `ANE*`, `DRAM*`, `GPU SRAM*`. `PMP`/`Energy Counters` ANE. On macOS 27: `CLPC`/`Energy Counters` channels built from opaque report IDs. | None up to macOS 26. On macOS 27, Energy Model CPU/ANE need a private entitlement, and `sudo` does not grant it. | **Cumulative** energy whose unit comes from each channel's label (`mJ`/`uJ`/`nJ`; CLPC is `nJ`). W = Δenergy/Δt. zeus quotes about 1 mJ resolution. | Apple calls these values "estimated and may be inaccurate". mactop says the macOS 27 CPU counters read 0 and only advance while an entitled sampler is running, and it gates DRAM too. On an unsupported configuration, macmon's "zero CPU/ANE readings can mean unavailable counters". Stats reports 0 W on the first read. Channel names changed on M5. | [a-mm-27], [a-mm-filter], [a-mm-watts], [a-mm-clpc], [a-mt-sub], [a-mt-27], [a-stats-pwr], [a-zeus], [a-pm-man] |
| Power: system / board | SMC `PSTR` (system total). mactop falls back to `PDTR` and then `PD0R`; DRAM `PZDn` per die. | None (read) | W, instantaneous | mactop: `PSTR` "reads 0 on Mac Studio", where `PD0R` is the PSU output. macmon reads only `PSTR`, so its `sys_power` is probably 0 on a Studio (inference). | [a-mm-pstr], [a-mt-sys], [a-stats-pstr] |
| Power via `powermetrics` | `powermetrics -s cpu_power,gpu_power,thermal -f plist -i 1000` (asitop's invocation) | **root** (asitop runs `sudo`; Apple's own example uses `sudo`) | `-i` is in ms (default 5000). `-f plist` is "NUL-separated". SMC and thermal values are "instantaneous values taken at the end of the sample window". | Apple-signed and entitled, so it keeps working on macOS 27 ([a-mm-27]). The man page lists no sampler names (`-h` prints them). asitop divides `*_energy` by 1000 to get W. | [a-pm-man], [a-asitop-pm], [a-asitop-parse], [a-apple-qos] |
| Clocks: CPU per core / cluster, GPU | IOReport `CPU Stats`/`CPU Core Performance States` (Stats also uses `CPU Complex Performance States`) and `GPUPH` residency, weighted by the `pmgr` DVFS tables (`voltage-statesN-sram`; GPU `voltage-states9`) | None | MHz, a residency-weighted average over the window. Per core in macmon `cpu_tiers[].cores[]`. | The tables are undocumented. They are in Hz on M1–M3 and kHz on M4+, the indexes were renumbered on M5, and M5 Pro/Max and M6 have new tiers (E/P/S). **`psutil.cpu_freq()` reports current = max (static)**, so it is unusable. No separate video or memory clock exists. | [a-mm-dvfs], [a-mm-pipe], [a-stats-cpu], [a-psutil-2824], [a-psutil-2642] |
| GPU P-state | `GPUPH` per-state residency | None | Residency per DVFS state | There is no single "pstate". The options are a distribution or "not reported" (inference). | [a-mm-parse], [a-mt-gpuph] |
| Temperatures (named) | HID: `IOHIDEventSystemClient` matching `PrimaryUsagePage 0xff00`/`PrimaryUsage 5`, event type 15, names from `Product` (e.g. `pACC MTR Temp Sensor…`, `GPU MTR Temp Sensor…`). SMC: `Tp*`/`Te*`/`Ts*` (CPU) and `Tg*` (GPU). | None | °C, instantaneous | Keys and meanings vary by chip: `Tp0P` is "Powerboard" on Intel but "CPU performance core 6" on M1. A macmon comment says SMC temperatures appear from macOS 14, with HID before that. **`macmon pipe` reports only `cpu_temp_avg`/`gpu_temp_avg`** (null when there is no reading). `psutil.sensors_temperatures` is Linux/FreeBSD only. | [a-mm-hid], [a-mm-temp], [a-mm-smcinit], [a-stats-hid], [a-stats-keys], [a-psutil-api] |
| Fans | SMC `FNum`, `F{i}Ac` (actual RPM), `F{i}Mx` (max) | Read: none. Write: root (`kIOReturnNotPrivileged`). | RPM, instantaneous | Fanless models presumably expose no keys (inference). `psutil.sensors_fans` is Linux only. | [a-mm-fans], [a-stats-fans], [a-mt-fan], [a-psutil-api] |
| Throttle / thermal state | `NSProcessInfo.thermalState` (nominal/fair/serious/critical). powermetrics `thermal` sampler → `thermal_pressure`. | None / root | Enum, instantaneous | **No throttle-reason bitmask and no "% time power/thermal capped"** in any source surveyed, so those are "not reported". mactop notes that the Intel-only `machdep.xcpm.cpu_thermal_level` sysctl does not exist on Apple Silicon. | [a-apple-thermal], [a-mt-thermal], [a-actop-thermal], [a-asitop-parse] |
| Per-process GPU usage | IOAccelerator service-plane children `AGXDeviceUserClient`: `IOUserClientCreator` (`"pid N, name"`) plus `AppUsage[].accumulatedGPUTime` | None, covers **all users' processes** | Cumulative ns per command queue. % = Δns/Δt. | Clients come and go, so macmon re-walks the tree if the iterator is invalidated. powermetrics `--show-process-gpu` (`tasks` sampler, "GPU ms/s") needs root and is "only available on certain hardware". | [a-mm-procs], [a-mt-procgpu], [a-actop-gpu], [a-pm-man], [a-moz-pm] |
| Per-process GPU memory | None found | n/a | n/a | **Not reported.** The surveyed tools read only `AppUsage`/`IOUserClientCreator`. Metal `currentAllocatedSize` belongs to the calling process's own `MTLDevice` (inference). | [a-mm-procs], [a-metal-cas] |
| Per-process CPU % / RSS | psutil (`proc_pidinfo(PROC_PIDTASKINFO)`); `phys_footprint` (Activity Monitor "Memory") | Own user: none. **Other users: `AccessDenied` (EACCES) unless root.** macmon falls back to `/bin/ps` (CPU time and RSS only). | Bytes; CPU time | `memory_extras().phys_footprint` is documented as psutil 8.0, but PyPI's latest is 7.2.2 (2026-01-28). | [a-psutil-proc], [a-psutil-faq], [a-psutil-api], [a-mm-procs], [a-mm-roadmap] |
| CPU per-core util, core tiers | `psutil.cpu_percent(percpu=True)` (ticks), or the IOReport per-core active residency. Tiers from `hw.nperflevels` and `hw.perflevelN.*` (a lower N is the faster tier). | None | % over the interval | Tick util and DVFS residency differ. macmon's per-core `active_ratio` vs `scaled_ratio` makes this explicit. | [a-psutil-api], [a-apple-sysctl], [a-asitop-perf], [a-mm-ratios] |
| Load average, CPU pressure | `psutil.getloadavg()` (`os.getloadavg`) | None | 1/5/15 min | No PSI equivalent was found, so **CPU pressure is not reported** (inference). | [a-psutil-api] |
| Memory | `host_statistics64(HOST_VM_INFO64)` → `vm_statistics64`: `free/active/inactive/wire/speculative/purgeable_count`, `compressor_page_count`, `external_page_count` (file-backed), `internal_page_count` (anon), `swapped_count`. `hw.memsize`. Swap via `vm.swapusage` (`xsw_usage`). | None | Pages × page size, instantaneous | psutil maps `available = inactive + free` and `used = active + wired`, and exposes **no compressed field**. Shmem and slab are not reported. `vm_stat(1)` now says `meminfo(1)` (macOS 26, 2026) "is the modern, preferred tool". | [a-apple-hs64], [a-xnu-vmstat], [a-psutil-vm], [a-vmstat-man], [a-meminfo-man], [a-mm-ram] |
| Memory pressure | `sysctl kern.memorystatus_vm_pressure_level` returns 1 normal, 2 warn, 4 critical. `DispatchSource.makeMemoryPressureSource` delivers events. | None on macOS: the kernel checks `PRIV_VM_PRESSURE` only when `!XNU_TARGET_OS_OSX`. | Enum level, instantaneous | This is a level, not a PSI %. `memory_pressure(1)` *applies or simulates* pressure, which makes it a test tool rather than a reader. | [a-xnu-pressure], [a-xnu-event], [a-apple-mps], [a-mt-pressure], [a-mp-man] |
| Network per interface | `psutil.net_io_counters(pernic=True)` → `sysctl NET_RT_IFLIST2`/`if_msghdr2` (64-bit). mactop uses `getifaddrs` `if_data`. | None | Cumulative bytes/packets; rate = Δ/Δt | psutil `dropout` is always 0 on macOS. `getifaddrs` `if_data` counters are 32-bit (from memory, unverified). | [a-psutil-api], [a-psutil-netc], [a-mt-ifaddrs] |
| Thunderbolt IP link | Per-port `enN` and `bridge0` netdev counters; `IOThunderboltSwitch` "Current Link Speed"/"Supported Link Speed" | None | Bytes; a link-speed code | Apple: "IP over Thunderbolt works in parallel to RDMA and the Thunderbolt hardware load-balances between the two". The bridge should be disabled in looped clusters. | [a-tn3205], [a-mt-tb], [a-mt-tbsw] |
| RDMA over Thunderbolt | `rdma_ctl status`; `ibv_devices`/`ibv_devinfo`; verbs `ibv_query_port` (state, `active_speed`, `active_width`, MTU) via `librdma.tbd` | Status: none (mactop runs it unprivileged). Enabling: macOS Recovery only. | Port state and speed only | **No RDMA byte or packet counters are documented** (TN3205, MLX docs), so RDMA traffic is "not reported". | [a-tn3205], [a-mlx-dist], [a-mt-rdma] |
| Disk I/O (extra) | `psutil.disk_io_counters` | None | Bytes, counts, ms | `busy_time` is Linux/FreeBSD only. | [a-psutil-api] |

#### Tools surveyed

**macmon** (Rust, MIT, Homebrew bottles for arm64 sequoia/tahoe/golden_gate [a-brew], v0.10.0 released 2026-10-14 with a 934 KB release tarball [a-mm-rel]). It is **sudoless**. It subscribes to IOReport `Energy Model` (CPU/GPU/ANE/DRAM/GPU SRAM energy), `CPU Stats`/`CPU Core Performance States`, `GPU Stats`/`GPU Performance States`, `PMP`/`Energy Counters` (ANE) and, on macOS 27, synthesised `CLPC`/`Energy Counters` channels from per-firmware report IDs ([a-mm-filter], [a-mm-clpc], [a-mm-clpcdoc]). Power is Δenergy ÷ Δt with mJ/uJ/nJ taken from the channel unit ([a-mm-watts]). Frequency and active/scaled ratios come from residency × `pmgr` DVFS tables ([a-mm-dvfs], [a-mm-ratios]). Temperatures come from SMC `Tp/Te/Ts/Tg` or HID ([a-mm-temp]), fans from SMC `F*Ac`/`F*Mx`, system power from `PSTR`, RAM from `host_statistics64` ([a-mm-ram]), and per-process GPU from `AGXDeviceUserClient` `accumulatedGPUTime` ([a-mm-procs]). `macmon pipe [-s N] [-i ms] [--soc-info]` emits one JSON object per sample, and `macmon serve` serves the same data at `/json` plus Prometheus `/metrics` ([a-mm-pipe]). Pipe fields include `temp.cpu_temp_avg`/`gpu_temp_avg`, `memory.{ram,swap}_{total,usage}`, `fans[]`, `cpu_tiers[].{label,freq_mhz,scaled_ratio,active_ratio,cores[]}`, `gpu_{freq_mhz,scaled_ratio,active_ratio}`, `{cpu,gpu,ane,all,sys,ram,gpu_ram}_power` (W) and `soc.vm`. Pipe output has no per-process data. In a VM, power and frequency read 0 and temperatures read null ([a-mm-pipe]).

**mactop** (Go + Obj-C, MIT). The project moved from context-labs/mactop to metaspartan/mactop ([a-mt-moved]); the current README says "**No sudo required**" ([a-mt-readme]). It subscribes to `Energy Model`, `GPU Stats`, `CPU Stats`, `AMC Stats` and, when present, `Energy Counters`, and adds `PMP` only when AMC bandwidth counters are unusable ([a-mt-sub]). GPU active % and frequency come from `GPUPH` residency ([a-mt-gpuph]). On macOS 27 it latches CPU power to PMP histograms and DRAM power to SMC `PZDn` ([a-mt-27], [a-mt-sys]). Thermal state comes from `NSProcessInfo.thermalState` ([a-mt-thermal]), pressure from `kern.memorystatus_vm_pressure_level` ([a-mt-pressure]), and per-process GPU from `AGXDeviceUserClient` ([a-mt-procgpu]). It also shows Thunderbolt netdev throughput and RDMA status via `rdma_ctl`/`ibv_devinfo` ([a-mt-tb], [a-mt-rdma]). Fan *writes* need `sudo` ([a-mt-fan]). Headless JSON output is `--headless [--count n]`, and Prometheus is `-p <port>` ([a-mt-readme]).

**asitop** (Python, MIT). It **requires sudo**: it runs `sudo nice -n 10 powermetrics --samplers cpu_power,gpu_power,thermal -o /tmp/… -f plist -i <ms>` and parses the last plist ([a-asitop-pm]). Per-cluster and per-core frequency/idle ratio come from `processor.clusters[]`, power from `cpu_energy`/`gpu_energy`/`ane_energy` ÷ 1000, the GPU from `gpu.freq_hz`/`idle_ratio`, and `thermal_pressure` is passed through ([a-asitop-parse]). Memory comes from psutil and core counts from `hw.perflevelN.logicalcpu` ([a-asitop-perf]). It does not use IOReport.

**Stats** (Swift menu-bar app, MIT). It is an unprivileged app with an optional `SMAppService.daemon` SMC helper used only for (legacy) fan control ([a-stats-helper]). GPU util comes from `PerformanceStatistics` Device/Renderer/Tiler % ([a-stats-gpu]). CPU frequency uses IOReport `CPU Stats` (`CPU Complex`/`CPU Core Performance States`) ([a-stats-cpu]). Power is computed from IOReport `Energy Model` CPU/GPU/ANE/DRAM/PCI energy deltas ÷ elapsed time ([a-stats-pwr]). Temperatures come from per-chip SMC key tables plus HID page `0xff00`/usage 5, and HID page `0xff08` supplies current/voltage ([a-stats-keys], [a-stats-hid]). Fans come from `FNum`/`F{i}Ac`, system power from `PSTR` ([a-stats-fans], [a-stats-pstr]).

Also relevant: **actop** (Python, MIT, PyPI 1.9.12 [a-pypi-actop]) does sudoless IOReport, SMC, `PerformanceStatistics`, `AGXDeviceUserClient` and `thermalState` reads entirely through **ctypes** (`ctypes.cdll.LoadLibrary("/usr/lib/libIOReport.dylib")`). Its README covers M1–M4 and does not mention macOS 27 ([a-actop-readme], [a-actop-ior], [a-actop-gpu], [a-actop-thermal]). **zeus-apple-silicon** (Apache-2.0, PyPI 1.1.0 [a-pypi-zeus]) is a C++ library with Python bindings that does sudoless `Energy Model` sampling over windows (mJ) and has been tested on M5 Max only ([a-zeus]). **macmon-lib** (PyPI 0.7.2, 2026-05-05 [a-pypi-mmlib], cffi bindings from homm/macmon-bindings) bundles the native library ([a-mm-bindings]). Its date predates macmon 0.9.0's macOS 27 fix (2026-10-07), so it probably lacks the fix (inference, [a-mm-changelog]). PyPI's `macmon` package is an unrelated project (jagangirisaballa/macmon, [a-pypi-macmon]).

#### Recommended backend and fallback chain

All of this section is **inference** from the sources above.

1. **Public APIs, in process, from Python.** psutil supplies per-core CPU %, load average, swap, network (64-bit `NET_RT_IFLIST2`), disk and own-user processes. ctypes `sysctlbyname` supplies `kern.memorystatus_vm_pressure_level`, `hw.nperflevels`/`hw.perflevelN.logicalcpu` (performance/efficiency classification), `hw.memsize` and `iogpu.wired_limit_mb`. ctypes `host_statistics64` supplies wired, compressed, anon (internal) and file-backed (external) memory, which psutil drops. These calls are documented or open-source in XNU and unprivileged, and are unlikely to churn.
2. **IORegistry reads via ctypes (IOKit + CoreFoundation, no IOReport).** `AGXAccelerator` `PerformanceStatistics` supplies GPU Device Utilization % and "In use system memory". `AGXDeviceUserClient` `AppUsage` supplies per-process GPU time for all users. Both are unprivileged, small (actop's module is about 300 lines), and do not depend on the macOS 27 energy gating.
3. **Power, clocks, residency, temperatures and fans: run `macmon pipe -i 1000 --soc-info` as one long-lived child** of the agent and read its JSON lines.
   - **Why not our own IOReport bindings:** on macOS 27, CPU/ANE power needs macmon's per-firmware CLPC report-ID tables (51 IDs across 17 driver implementations, re-derived per release). On top of that come the M4 Hz→kHz change, M5 index renumbering and M6 tiers. Reimplementing all of that in Python would put Sparkline on the same treadmill.
   - **Why macmon:** it is MIT, actively maintained, has Homebrew bottles for current macOS, and is under 1 MB.
   - **Minimum version:** pin ≥ 0.9.0, the first release with the macOS 27 power fix.
   - **Mapping macmon output to Sparkline's rule:** treat `soc.vm == true` as power/frequency "not reported". Treat CPU/ANE power that is exactly 0 while `cpu_active_ratio > 0` as "not reported", since macmon warns that zero can mean unavailable. Treat `sys_power == 0` as "not reported", since `PSTR` reads 0 on Mac Studio. Named per-sensor temperatures would need our own HID ctypes reader later, because pipe gives only averages.
4. **Fallback when macmon is absent and the agent runs as root:** `powermetrics --samplers cpu_power,gpu_power,thermal -f plist -i 1000`. It is Apple-signed and entitled, so it is the only path the macOS 27 gating does not affect. The cost is root, a pinned output schema, and power values Apple calls estimates.
5. **Otherwise**, mark power, clocks, temperatures and fans as unavailable. The reason should be distinct from "not reported by this hardware" (e.g. "needs macmon"), because the hardware does report them; the agent just cannot read them.
6. **Never use:** `psutil.cpu_freq()` (static max on Apple Silicon), `psutil.sensors_temperatures`/`sensors_fans` (empty on macOS), or the `Energy Model` CPU counters directly on macOS 27 (they read 0).

#### Service management (launchd)

- **Use a LaunchDaemon, not a LaunchAgent.**
  - Location and ownership: the plist goes in `/Library/LaunchDaemons`, owned by root and "not group writable or world writable" ([a-launchd-guide]).
  - Boot and login: launchd loads daemons at boot with no login. Agents run "only while that user is logged in" and get SIGTERM at logout ([a-launchd-guide]).
  - Local network: TN3179 says macOS automatically allows local-network access for "any daemon started by `launchd`", and "the exception … doesn't apply to `launchd` agents" ([a-tn3179]).
  - macmon's own `serve --install` creates a per-user LaunchAgent ([a-mm-serve]). Sparkline should spawn macmon as a child of its daemon instead.
- **Keys** ([a-launchd-plist]):
  - `UserName`/`GroupName` run the job as an unprivileged account; they apply only in the system domain.
  - `KeepAlive` = true "implicitly implies `RunAtLoad`".
  - Respawn throttling defaults to 10 s (`ThrottleInterval`).
  - If `ProcessType` is unspecified, launchd applies "light resource limits … throttling its CPU usage and I/O bandwidth". Whether that affects 1 Hz sampling jitter is an open question (inference: test `Adaptive`/`Interactive`).
  - Use `StandardOutPath`/`StandardErrorPath` for logs.
  - Apple says not to daemonize or setuid in code ([a-launchd-guide]).
- **systemd equivalents:** `Restart=always` ↔ `KeepAlive`; `User=` ↔ `UserName`; `WantedBy=multi-user.target` ↔ `/Library/LaunchDaemons` plus `RunAtLoad`; journald ↔ log file paths. Install with `launchctl bootstrap system <plist>` (from memory, unverified). For network readiness Apple recommends SystemConfiguration reachability over dependencies ([a-launchd-guide]), which fits Sparkline's existing `bind = "auto"` wait.
- **TCC (inference):** none of the sources tie IOKit registry reads, IOReport, SMC/HID reads or `sysctl` to a TCC permission. Reading other users' process details needs root rather than TCC ([a-psutil-faq]). Stats needs Location only for the Wi-Fi SSID, which Sparkline does not need ([a-stats-readme]).

#### Thunderbolt 5 / RDMA for MLX

- **Availability:** RDMA over Thunderbolt arrived in **macOS 26.2** (release note: "low-latency communication between Thunderbolt 5 hosts for use cases including distributed AI inference using MLX"). It works on "Macs with Apple silicon with Thunderbolt 5" ([a-rn262], [a-tn3205]).
- **Enabling it:** boot macOS Recovery, run `rdma_ctl enable`, reboot, then check with `ibv_devices`. Devices appear as `rdma_enN`, paired with the IP interface `enN`. MLX adds that it "cannot" be enabled remotely, even with sudo ([a-tn3205], [a-mlx-dist]).
- **Verbs API:** it is in `librdma.tbd`. It supports send/receive only, at most 10 UC queue pairs, messages up to 16,773,120 bytes, and no routing ([a-tn3205]).
- **MLX backends:** `ring` (TCP sockets over Ethernet or Thunderbolt), `mpi`, `jaccl` (RDMA over Thunderbolt) and `nccl` (CUDA) ([a-mlx-dist]).
- **What a monitor can read:**
  - IP-over-TB `enN`/`bridge0` byte counters via psutil.
  - Link speed from `IOThunderboltSwitch` properties ([a-mt-tbsw]).
  - RDMA port state, speed and width (`ibv_devinfo -v` shows e.g. `active_speed: 10.0 Gbps`, `active_width: 8X`) ([a-tn3205]).
  - mactop does exactly this: `rdma_ctl status` and `ibv_devinfo` for presence and state, netdev counters for throughput ([a-mt-rdma], [a-mt-tb]).
- **What it cannot read:** **neither TN3205 nor the MLX docs document any RDMA traffic counters.** Because the hardware load-balances IP and RDMA, the `enN` byte counters likely exclude RDMA payload (inference). Sparkline should show RDMA traffic as "not reported".

#### Unverified / open questions

- Whether IOReport, IORegistry, SMC and HID reads work for a **non-root LaunchDaemon user with no GUI session**. Every tool surveyed runs in a login session; macmon's service is a LaunchAgent.
- The refresh cadence of `PerformanceStatistics` (Device Utilization %, In use system memory), and whether "In use system memory" covers all Metal allocations, including MLX wired buffers.
- The default value, read privilege and macOS-version history of `iogpu.wired_limit_mb` and `debug.iogpu.wired_limit` (from memory). The IOGPU kext is closed source.
- Whether GPU power (not just CPU/ANE/DRAM) is gated on macOS 27. macmon names CPU/ANE; mactop names CPU and DRAM.
- Whether macmon's CLPC tables will cover future firmware (macOS 27.x/28) without a release. Each new firmware needs a re-scan ([a-mm-clpcdoc]).
- The `powermetrics` sampler names on current macOS (`-h` output). The man page mirror (footer dated 5/1/12) does not list them, and Apple-hosted man pages return 404 ([a-pm-apple-404]). Also unknown: whether `--show-process-gpu` works on Apple Silicon.
- Whether `phys_footprint` includes a process's Metal/IOSurface allocations, which would make it a proxy for per-process GPU memory.
- Whether RDMA traffic shows up in `enN` netdev counters, and whether `librdma` exposes any counters beyond `ibv_query_port`.
- Whether macOS `getifaddrs` `if_data` counters are 32-bit (from memory).
- psutil 8.0, with the M4/M5 `cpu_freq` min/max fix (PR #2824, merged 2026-07-17) and `memory_extras`, is documented at psutil.io but not yet on PyPI (latest 7.2.2 [a-pypi-psutil]). psutil.readthedocs.io now redirects to psutil.io.
- `meminfo(1)` (macOS 26) shows wired allocation sites without root. Whether an IOGPU site appears there (a possible GPU-wired-memory source) is unknown.

[a-mm-27]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/readme.md#L201-L207
[a-mm-pipe]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/readme.md#L86-L121
[a-mm-ratios]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/readme.md#L281-L303
[a-mm-serve]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/readme.md#L123-L134
[a-mm-clpcdoc]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/docs/clpc-discovery.md#L38-L46
[a-mm-filter]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/shared.rs#L8-L52
[a-mm-watts]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L241-L256
[a-mm-ram]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L419-L470
[a-mm-dvfs]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L905-L935
[a-mm-clpc]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L997-L1018
[a-mm-sample]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L1204-L1216
[a-mm-hid]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/sources.rs#L1308-L1390
[a-mm-smcinit]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/metrics.rs#L476-L515
[a-mm-temp]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/metrics.rs#L591-L624
[a-mm-fans]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/metrics.rs#L626-L640
[a-mm-pstr]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/metrics.rs#L647-L649
[a-mm-parse]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/metrics.rs#L651-L700
[a-mm-procs]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/src/app/procs.rs#L521-L566
[a-mm-roadmap]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/docs/roadmap.md#L6-L8
[a-mm-changelog]: https://github.com/vladkens/macmon/blob/39e98aa73e49256e6281b2a228f6ef3499ae3209/changelog.md#L1-L40
[a-mm-bindings]: https://github.com/homm/macmon-bindings/tree/main/python
[a-mm-rel]: https://github.com/vladkens/macmon/releases/tag/v0.10.0
[a-brew]: https://formulae.brew.sh/formula/macmon
[a-pypi-actop]: https://pypi.org/project/actop/
[a-pypi-zeus]: https://pypi.org/project/zeus-apple-silicon/
[a-pypi-mmlib]: https://pypi.org/project/macmon-lib/
[a-pypi-macmon]: https://pypi.org/project/macmon/
[a-pypi-psutil]: https://pypi.org/project/psutil/#history
[a-mt-moved]: https://github.com/context-labs/mactop/blob/eaa2fab31481d10bc7544466434eb74a2e2318c3/README.md
[a-mt-readme]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/README.md#L21-L60
[a-mt-fan]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/README.md#L171-L175
[a-mt-sub]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/ioreport.m#L1135-L1190
[a-mt-sys]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/ioreport.m#L817-L860
[a-mt-gpuph]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/ioreport.m#L3415-L3452
[a-mt-27]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/ioreport.m#L3824-L3836
[a-mt-thermal]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/sys_info.go#L312-L355
[a-mt-procgpu]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/native_stats.go#L405-L450
[a-mt-pressure]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/native_stats.go#L949-L959
[a-mt-ifaddrs]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/native_stats.go#L1058-L1080
[a-mt-tbsw]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/native_stats.go#L615-L695
[a-mt-tb]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/thunderbolt_network.go#L33-L143
[a-mt-rdma]: https://github.com/metaspartan/mactop/blob/8dbfaaed7426cff3bcfbcb7951a2e15dfb6d1667/internal/app/rdma.go#L38-L125
[a-stats-gpu]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/GPU/reader.swift#L102-L145
[a-stats-cpu]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/CPU/readers.swift#L452-L475
[a-stats-pwr]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/Sensors/readers.swift#L532-L625
[a-stats-hid]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/Sensors/readers.swift#L418-L450
[a-stats-fans]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/Sensors/readers.swift#L370-L382
[a-stats-keys]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/Sensors/values.swift#L363-L403
[a-stats-pstr]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Modules/Sensors/values.swift#L629
[a-stats-helper]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/Kit/helpers.swift#L1110-L1220
[a-stats-readme]: https://github.com/exelban/stats/blob/288bbb90e615a40d6baf96421058226c4dde5ccd/README.md#L78-L86
[a-asitop-pm]: https://github.com/tlkh/asitop/blob/74ebe2cbc23d5b1eec874aebb1b9bacfe0e670cd/asitop/utils.py#L47-L63
[a-asitop-perf]: https://github.com/tlkh/asitop/blob/74ebe2cbc23d5b1eec874aebb1b9bacfe0e670cd/asitop/utils.py#L108-L135
[a-asitop-parse]: https://github.com/tlkh/asitop/blob/74ebe2cbc23d5b1eec874aebb1b9bacfe0e670cd/asitop/parsers.py#L1-L140
[a-actop-readme]: https://github.com/binlecode/actop/blob/65733f678e7757cdd7a3c8ebef2d3de36073657c/README.md#L11-L50
[a-actop-ior]: https://github.com/binlecode/actop/blob/65733f678e7757cdd7a3c8ebef2d3de36073657c/actop/ioreport.py#L55-L62
[a-actop-gpu]: https://github.com/binlecode/actop/blob/65733f678e7757cdd7a3c8ebef2d3de36073657c/actop/gpu_registry.py#L1-L113
[a-actop-thermal]: https://github.com/binlecode/actop/blob/65733f678e7757cdd7a3c8ebef2d3de36073657c/actop/native_sys.py#L27-L49
[a-zeus]: https://github.com/ml-energy/zeus-apple-silicon/blob/70e895691cfdeacdcb851c8f8d15d1458528e021/README.md#L173-L186
[a-osq-gpu]: https://github.com/osquery/osquery/blob/7ba4401ee6d6fd5cf2c5cd9010136dbef7780403/osquery/tables/system/darwin/gpu_metrics.mm#L384-L436
[a-xnu-pressure]: https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/kern/kern_memorystatus_notify.c#L1776-L1912
[a-xnu-event]: https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/sys/event_private.h#L301-L303
[a-xnu-vmstat]: https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/osfmk/mach/vm_statistics.h#L142-L177
[a-psutil-api]: https://psutil.io/api/
[a-psutil-vm]: https://psutil.io/api/#psutil.virtual_memory
[a-psutil-faq]: https://psutil.io/faq/#faq-access-denied
[a-psutil-proc]: https://github.com/giampaolo/psutil/blob/c24bae0a977d31f79ac820f3d18cfb33e1465a32/psutil/arch/osx/proc.c#L120-L139
[a-psutil-netc]: https://github.com/giampaolo/psutil/blob/c24bae0a977d31f79ac820f3d18cfb33e1465a32/psutil/arch/osx/net.c#L30-L90
[a-psutil-2824]: https://github.com/giampaolo/psutil/pull/2824
[a-psutil-2642]: https://github.com/giampaolo/psutil/issues/2642
[a-pm-man]: https://keith.github.io/xcode-man-pages/powermetrics.1.html
[a-pm-apple-404]: https://developer.apple.com/library/archive/documentation/Darwin/Reference/ManPages/man1/powermetrics.1.html
[a-moz-pm]: https://firefox-source-docs.mozilla.org/performance/powermetrics.html
[a-apple-qos]: https://developer.apple.com/library/archive/documentation/Performance/Conceptual/power_efficiency_guidelines_osx/PrioritizeWorkAtTheTaskLevel.html
[a-vmstat-man]: https://keith.github.io/xcode-man-pages/vm_stat.1.html
[a-meminfo-man]: https://keith.github.io/xcode-man-pages/meminfo.1.html
[a-mp-man]: https://keith.github.io/xcode-man-pages/memory_pressure.1.html
[a-launchd-plist]: https://keith.github.io/xcode-man-pages/launchd.plist.5.html
[a-launchd-guide]: https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html
[a-tn3179]: https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy#macOS-considerations
[a-tn3205]: https://developer.apple.com/documentation/technotes/tn3205-low-latency-communication-with-rdma-over-thunderbolt
[a-rn262]: https://developer.apple.com/documentation/macos-release-notes/macos-26_2-release-notes#RDMA-over-Thunderbolt
[a-mlx-dist]: https://ml-explore.github.io/mlx/build/html/usage/distributed.html
[a-mlx-wired]: https://ml-explore.github.io/mlx/build/html/python/_autosummary/mlx.core.set_wired_limit.html
[a-mlxlm]: https://github.com/ml-explore/mlx-lm/blob/main/README.md#large-models
[a-metal-rmwss]: https://developer.apple.com/documentation/metal/mtldevice/recommendedmaxworkingsetsize
[a-metal-cas]: https://developer.apple.com/documentation/metal/mtldevice/currentallocatedsize
[a-apple-hs64]: https://developer.apple.com/documentation/kernel/1502863-host_statistics64
[a-apple-thermal]: https://developer.apple.com/documentation/foundation/processinfo/thermalstate-swift.enum
[a-apple-mps]: https://developer.apple.com/documentation/dispatch/dispatchsource/makememorypressuresource(eventmask:queue:)
[a-apple-sysctl]: https://developer.apple.com/documentation/kernel/1387446-sysctlbyname/determining_system_capabilities

Man pages: Apple no longer hosts them ([a-pm-apple-404] returns 404), so `powermetrics(1)`, `launchd.plist(5)`, `vm_stat(1)`, `meminfo(1)` and `memory_pressure(1)` are cited from the **keith.github.io/xcode-man-pages mirror** (a third-party copy of the macOS/Xcode man pages). Footers: powermetrics "5/1/12 Darwin", launchd.plist "30 July, 2019", meminfo "March 13, 2026, macOS 26".

### AMD (Instinct, Radeon, Strix Halo APU)

On AMD, an equivalent daemon has three primary sources, and all of them come from the in-kernel `amdgpu` driver:

1. **amdgpu sysfs/hwmon.** These are plain text files. Every power-management attribute is created `S_IRUGO`, so it is world-readable ([amdgpu_pm.h#L112-L119](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/inc/amdgpu_pm.h#L112-L119)). They work on Instinct, Radeon and APUs with no ROCm installed.
2. **`gpu_metrics`.** One sysfs binary blob that holds a whole-device snapshot. Its layout is versioned: v1.x for dGPUs, v2.x for older APUs, v3.0 for Strix/Strix Halo, and the v1.9 attribute layout for MI300-class parts ([kgd_pp_interface.h](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L877-L1772)).
3. **amdsmi.** The ROCm userspace library wraps 1 and 2, plus the KFD sysfs, DRM fdinfo and EPYC HSMP. It needs a native `libamd_smi` that matches the driver ([install.md](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/install/install.md)).

For per-process data there are two sources. The KFD per-process sysfs (`/sys/class/kfd/kfd/proc/<pid>/…`) is world-readable. DRM fdinfo is gated by a ptrace check.

What was checked: Linux tag v7.3, the amdsmi source in `ROCm/rocm-systems` (develop branch, commit 63a5598), amdgpu_top at commit 70fd1e1, and AMD/ROCm docs as of 2026-10-30. No AMD hardware was available, so nothing below was run on a device.

| Metric | Source / API | Privilege | Units / cadence | Caveats | Source |
|---|---|---|---|---|---|
| GPU utilisation (device) | sysfs `gpu_busy_percent`, `mem_busy_percent`, `vcn_busy_percent`; `gpu_metrics` `average_gfx_activity`/`average_umc_activity`/`average_mm_activity` (v1.x), `average_gfx_activity`/`average_vcn_activity` (v3.0); `amdsmi_get_gpu_activity()` → `gfx_activity`/`umc_activity`/`mm_activity` | world-readable (0444) | %. The SMU firmware computes the load and filters it over time. The driver caches the SMU table for 1 ms and `gpu_metrics` for 5 ms. The firmware's own refresh rate is not documented. | Raven/Picasso APUs always report 100 % (amdgpu_top ignores the value there). On Strix-family firmware ≤ 0x5d4600, `GfxActivity` is in 0.01 % units: the kernel corrects it for sysfs but `gpu_metrics` v3.0 passes it through raw. v3.0 `average_vcn_activity` is also 0.01 % even though the header comment says "[0-100]". 0xFFFF means "not supported". On a runtime-suspended dGPU the read returns -EPERM and does not wake the GPU. | [thermal.html#busy-percent](https://docs.kernel.org/gpu/amdgpu/thermal.html), [smu_v14_0_0_ppt.c#L356-L361](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu14/smu_v14_0_0_ppt.c#L356-L361), [smu_cmn.c#L1197-L1222](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu_cmn.c#L1197-L1222), [amdgpu_smu.h#L44](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/inc/amdgpu_smu.h#L44), [amdgpu_pm.c#L182-L200](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L182-L200), [amdgpu_top gpu_activity.rs#L29-L63](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/gpu_activity.rs#L29-L63), [app.rs#L378-L390](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/app.rs#L378-L390), [amdsmi CHANGELOG#L202-L203](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L202-L203) |
| GFX pipeline busy bits (GRBM/GRBM2) | `AMDGPU_INFO_READ_MMR_REG` ioctl on `/dev/dri/renderD*`. The kernel only accepts registers on an allowlist. | render node (group `render`, 0660 on Ubuntu 24.04 udev) | per-bit % from repeated sampling | amdgpu_top warns that polling these registers "may deactivate the power saving feature". The NVML-style "SM clock" has no equivalent. | [amdgpu_kms.c#L914-L917](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_kms.c#L914-L917), [amdgpu_drv.c#L3104](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_drv.c#L3104), [amdgpu_top README#L89-L91](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/README.md?plain=1#L89-L91), [perf_counter.rs#L67-L71](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/perf_counter.rs#L67-L71) |
| GPU memory: VRAM | sysfs `mem_info_vram_total`/`_used`, `mem_info_vis_vram_total`/`_used`; ioctls `AMDGPU_INFO_VRAM_USAGE`/`VIS_VRAM_USAGE`/`MEMORY`; `amdsmi_get_gpu_memory_usage(VRAM, VIS_VRAM)`, `amdsmi_get_gpu_vram_usage()` | sysfs 0444; ioctls need the render node | bytes. These are driver counters, so reading them is cheap and does not wake the GPU (inference). | On an APU, "VRAM" means the BIOS carve-out, not the LPDDR pool (see the Strix Halo section). | [driver-misc.html#gpu-memory-usage-information](https://docs.kernel.org/gpu/amdgpu/driver-misc.html), [amdgpu_vram_mgr.c#L209-L217](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_vram_mgr.c#L209-L217), [libdrm-amdgpu-sys device_handle.rs#L411-L425](https://github.com/Umio-Yasuno/libdrm-amdgpu-sys-rs/blob/a6a774648f4e15a2e47c3600c359caeb945c0c48/amdgpu/device_handle.rs#L411-L425), [amdsmi-py-api](https://rocm.docs.amd.com/projects/amdsmi/en/latest/reference/amdsmi-py-api.html) |
| GPU memory: GTT (system RAM mapped by the GPU) | sysfs `mem_info_gtt_total`/`_used`; `amdsmi_get_gpu_memory_usage(GTT)`; limit in `/sys/module/ttm/parameters/pages_limit` (pages); `amdsmi_get_ttm_info()` | sysfs 0444; `pages_limit` is a 0644 module parameter | bytes (`pages_limit` is in pages) | `gtt_used` is the device-wide sum of every GTT buffer: compositor/display buffers, and on APUs the ROCm "VRAM" allocations as well. These pages are ordinary system RAM, so do not add them on top of `/proc/meminfo` "used" (inference). | [driver-misc.html](https://docs.kernel.org/gpu/amdgpu/driver-misc.html), [amdgpu_gtt_mgr.c#L76-L78](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_gtt_mgr.c#L76-L78), [ttm_tt.c#L52-L55](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/ttm/ttm_tt.c#L52-L55), [amdsmi-py-api GTT](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/reference/amdsmi-py-api.md?plain=1#L6681-L6708) |
| GPU power (socket) | hwmon `power1_average` / `power1_input`; `gpu_metrics` `average_socket_power` (v1.3, v3.0) or `curr_socket_power` (v1.8+); `amdsmi_get_power_info()` → `socket_power`/`current_socket_power`/`average_socket_power` | 0444 | µW in hwmon. The real resolution is coarser: RDNA3/RDNA4 report whole watts ×1000 → 1 W steps; MI300 (Q10 fixed point) and Strix report mW. `gpu_metrics`: W on v1.3/v1.8, mW on v3.0. The averaging window is not documented. | The driver hides whichever of the two files the SMU cannot supply ("not all products support both average and instantaneous"). In v7.3: RDNA3 (SMU 13.0.0/13.0.7) and RDNA4 (14.0.2) expose only `power1_average`; MI300 (13.0.6) exposes only `power1_input`; Strix family exposes both, and both return the same `SocketPower`. On APUs the value covers the whole SoC, CPU included. | [thermal.html#hwmon-interfaces](https://docs.kernel.org/gpu/amdgpu/thermal.html), [amdgpu_pm.c#L3352-L3365](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3352-L3365), [#L3826-L3834](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3826-L3834), [smu_v13_0_0_ppt.c#L942-L989](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu13/smu_v13_0_0_ppt.c#L942-L989), [smu_v13_0_6_ppt.c#L1638-L1694](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu13/smu_v13_0_6_ppt.c#L1638-L1694), [smu_v14_0_0_ppt.c#L456-L467](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu14/smu_v14_0_0_ppt.c#L456-L467) |
| GPU power cap | hwmon `power1_cap`, `_min`, `_max`, `_default` (also `power2_*` = fast PPT on a few parts); `amdsmi_get_power_cap_info()`; on APUs, v3.0 `stapm_power_limit`/`current_stapm_power_limit` | read 0444 (`power1_cap` is 0644; writing needs root) | µW (v3.0 limits in mW) | Hidden on APUs other than VanGogh and GC 9.4.3/9.4.4 (MI300A). On Strix Halo, report it as "not reported" unless the value comes from `gpu_metrics`. | [amdgpu_pm.c#L3804-L3818](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3804-L3818), [kgd_pp_interface.h#L1687-L1772](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1687-L1772) |
| GPU energy counter | `gpu_metrics` `energy_accumulator` (v1.x); `amdsmi_get_energy_count()` (`energy_accumulator × counter_resolution` = µJ). amdgpu has no hwmon `energy1_input` (inference: none appears in the amdgpu_pm.c attribute list). | 0444 | v1.8 header: units of 15.259 µJ (2^-16 J). Units for v1.3 are not stated. | RDNA3 (SMU 13.0.0/13.0.10) fills it only for certain firmware ranges; RDNA4 (14.0.3) only on firmware ≥ 0x00685000; it is absent from v3.0, so Strix Halo has no energy counter. amdsmi omits `--energy` on APUs. If Sparkline integrates power instead, label the result as derived. | [kgd_pp_interface.h#L1290-L1312](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1290-L1312), [smu_v13_0_0_ppt.c#L2094-L2099](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu13/smu_v13_0_0_ppt.c#L2094-L2099), [smu_v14_0_2_ppt.c#L2198-L2199](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu14/smu_v14_0_2_ppt.c#L2198-L2199), [amdsmi-py-api#L2730-L2747](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/reference/amdsmi-py-api.md?plain=1#L2730-L2747), [CHANGELOG#L511-L514](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L511-L514) |
| CPU package power (Zen) | powercap RAPL `/sys/class/powercap/intel-rapl:*/energy_uj` (AMD families 17h/19h/1Ah via `MSR_AMD_PKG_ENERGY_STATUS`/`CORE`); perf `power/energy-pkg/`, `energy-cores`; on APUs, `gpu_metrics` v3.0 `average_all_core_power`, `average_core_power[16]`, `average_apu_power`, `average_sys_power` (v2.x: `average_cpu_power`, `average_core_power[8]`) | `energy_uj` is mode 0400 (root only) since commit 949dd01 (PLATYPUS, CVE-2020-8694). perf RAPL events are CPU-scoped (`cpu<0` is rejected), so they need CAP_PERFMON whenever `perf_event_paranoid` ≥ 1 (the default is 2). `gpu_metrics` is 0444. | µJ cumulative (RAPL); mW (v3.0) | The `amd_energy` hwmon driver was removed in 9049572 (2021), so no unprivileged AMD CPU energy counter exists. The amdsmi CPU API uses HSMP, which works only on EPYC and MI300A. On Strix Halo the unprivileged path is `gpu_metrics` v3.0. | [powercap_sys.c#L367-L371](https://github.com/torvalds/linux/blob/v7.3/drivers/powercap/powercap_sys.c#L367-L371), [commit 949dd01](https://github.com/torvalds/linux/commit/949dd0104c496fa7c14991a23c03c62e44637e71), [intel_rapl_msr.c#L119-L124](https://github.com/torvalds/linux/blob/v7.3/drivers/powercap/intel_rapl_msr.c#L119-L124), [#L481-L484](https://github.com/torvalds/linux/blob/v7.3/drivers/powercap/intel_rapl_msr.c#L481-L484), [rapl.c#L385](https://github.com/torvalds/linux/blob/v7.3/arch/x86/events/rapl.c#L385), [sysctl/kernel.rst#L992-L1017](https://github.com/torvalds/linux/blob/v7.3/Documentation/admin-guide/sysctl/kernel.rst#L992-L1017), [commit 9049572](https://github.com/torvalds/linux/commit/9049572fb145746725b198a19e27fa2671b80448), [amd_hsmp.rst](https://github.com/torvalds/linux/blob/v7.3/Documentation/arch/x86/amd_hsmp.rst), [NVD CVE-2020-8694](https://nvd.nist.gov/vuln/detail/CVE-2020-8694) |
| Clocks / perf level | hwmon `freq1_input` (sclk) and `freq2_input` (mclk, dGPU only); `pp_dpm_sclk`/`mclk`/`fclk`/`socclk`/`pcie` (current level marked `*`, deep sleep shown as `S:`); `power_dpm_force_performance_level`; `gpu_metrics` `current_gfxclk`, `average_gfxclk_frequency`, etc.; `amdsmi_get_clock_info()` | 0444 (`pp_dpm_*` are 0644; writing needs root) | Hz (hwmon), MHz (pp_dpm, gpu_metrics) | No mclk on APUs except GC 9.4.3. MI300 reports per-XCC arrays (`current_gfxclk[MAX_GFX_CLKS]`). Strix v3.0 adds `current_coreclk[16]` (CPU cores) and `current_gfx_maxfreq` (the enforced limit). There is no NVML P-state number; the closest is the performance level plus the DPM index (inference). | [thermal.html#pp-dpm](https://docs.kernel.org/gpu/amdgpu/thermal.html), [amdgpu_pm.c#L3872-L3876](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3872-L3876), [kgd_pp_interface.h#L1370-L1375](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1370-L1375) |
| GPU temperatures | hwmon `temp1_input` (edge), `temp2_input` (junction/hotspot), `temp3_input` (mem) + `_crit`/`_emergency`; `gpu_metrics` `temperature_edge`/`_hotspot`/`_mem`/`_vr*` (v1.3), `temperature_hotspot`/`_mem`/`_vrsoc` (v1.8), `temperature_gfx`/`_soc`/`_core[16]`/`_skin` (v3.0); `amdsmi_get_temp_metric()` | 0444 | m°C (hwmon, amdsmi). °C in v1.8 (header comment). v3.0 appears to be 0.01 °C: the sensor path divides `GfxTemperature` by 100 (inference). | `temp2`/`temp3` exist on SOC15 dGPUs only, so APUs have edge (`temp1`) only. Multi-AID parts (MI300) hide `temp1`. On Strix Halo, APU core/skin temperatures read 0 when the sensor is not measured; treat 0 as "not reported". | [thermal.html](https://docs.kernel.org/gpu/amdgpu/thermal.html), [amdgpu_pm.c#L3880-L3898](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3880-L3898), [smu_v14_0_0_ppt.c#L369-L371](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/smu14/smu_v14_0_0_ppt.c#L369-L371), [CHANGELOG#L199-L200](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L199-L200) |
| Fans | hwmon `fan1_input` (RPM), `pwm1` (0–255), `fan1_max`; `gpu_metrics` `current_fan_speed`; `amdsmi_get_gpu_fan_rpms()` | 0444 (`pwm1` is 0644) | RPM, PWM | Hidden on APUs and on fanless boards (`no_fan`, e.g. passive Instinct). RDNA4 (SMU 14.0.2/14.0.3) has no `fan1_input`; amdgpu_top falls back to `gpu_metrics`. Strix Halo GPU fan: not reported by this hardware. | [amdgpu_pm.c#L3744-L3756](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L3744-L3756), [amdgpu_top app.rs#L251-L275](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/app.rs#L251-L275) |
| Throttle reasons / % time capped | Radeon and MI100/MI200: `gpu_metrics` v1.3 `throttle_status` (ASIC-specific) + `indep_throttle_status` (64-bit, ASIC-independent: PPT0-3, SPL, FPPT, SPPT, TDC_*, TEMP_*, VRHOT, PROCHOT, PPM, FIT). MI300+: accumulated residencies (`prochot`/`ppt`/`socket_thm`/`vr_thm`/`hbm_thm_residency_acc`) → `amdsmi_get_violation_status()` PVIOL/TVIOL %. Strix family v3.0: `throttle_residency_{prochot,spl,fppt,sppt,thm_core,thm_gfx,thm_soc}`. | 0444 | Bitmask (instantaneous) or accumulated counters. amdsmi says violations are sampled every 100 ms. | The violations API is MI300+ only (gpu_metrics v1.6+) and returns N/A on Radeon. On Radeon, "% time capped" has to be estimated by sampling the bits (inference). v3.0 residency units are documented only as "ASIC dependent". | [amdsmi gpu-violations.md](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/conceptual/gpu-violations.md), [amdgpu_smu.h#L47-L95](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/swsmu/inc/amdgpu_smu.h#L47-L95), [kgd_pp_interface.h#L1316-L1322](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1316-L1322), [#L1757-L1765](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1757-L1765) |
| Per-process GPU memory | DRM fdinfo `/proc/<pid>/fdinfo/<fd>` for fds on `renderD*`/`card*`: `drm-total-`/`drm-resident-`/`drm-shared-`/`drm-purgeable-{vram,gtt,cpu}`, legacy `drm-memory-{vram,gtt,cpu}` (KiB), `amd-requested-{vram,gtt}`, `amd-evicted-vram`; deduplicate by `drm-client-id`. KFD: `/sys/class/kfd/kfd/proc/<pid>/vram_<gpuid>`. `amdsmi_get_gpu_process_list()` combines both. | fdinfo (and readlink of `/proc/<pid>/fd`) requires `PTRACE_MODE_READ_FSCREDS`: same uid and dumpable, or CAP_SYS_PTRACE. Yama only restricts ATTACH. KFD files are 0444 for every user. amdsmi needs root to show root-owned process names. | bytes / KiB; read on demand | KFD `vram_*` counts allocations that ROCm requested with the VRAM flag. On APUs where GTT > carve-out, the kernel places those allocations in GTT (`apu_prefer_gtt`). KFD buffers belong to the render-node VM, so they should also appear in that fd's fdinfo (inference from code). | [drm-usage-stats](https://docs.kernel.org/gpu/drm-usage-stats.html), [amdgpu_fdinfo.c#L45-L122](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_fdinfo.c#L45-L122), [fs/proc/fd.c#L85-L101](https://github.com/torvalds/linux/blob/v7.3/fs/proc/fd.c#L85-L101), [proc_pid_fd(5)](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html), [proc_pid_fdinfo(5)](https://man7.org/linux/man-pages/man5/proc_pid_fdinfo.5.html), [yama_lsm.c#L355](https://github.com/torvalds/linux/blob/v7.3/security/yama/yama_lsm.c#L355), [kfd_process.c#L343-L372](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_process.c#L343-L372), [kfd_priv.h#L55](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_priv.h#L55), [kfd_chardev.c#L1241-L1247](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_chardev.c#L1241-L1247), [amdgpu_amdkfd_gpuvm.c#L1730-L1736](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_amdkfd_gpuvm.c#L1730-L1736), [amdsmi-py-api#L1816-L1835](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/reference/amdsmi-py-api.md?plain=1#L1816-L1835) |
| Per-process GPU util | fdinfo `drm-engine-{gfx,compute,dma,dec,enc,enc_1,jpeg,vpe}` (cumulative ns; util = Δns/Δt). amdgpu emits no `drm-cycles-`, `drm-maxfreq-` or `-capacity`. KFD: `stats_<gpuid>/cu_occupancy` (CUs currently occupied), `sdma_<gpuid>` (cumulative µs), `stats_<gpuid>/evicted_ms` | as above (fdinfo is ptrace-gated; KFD is 0444) | ns cumulative; µs; CU count | amdgpu_top: "The AMDKFD driver does not track queues and does not show them in fdinfo". ROCm/HIP work (llama.cpp HIP, vLLM ROCm) therefore shows no engine time; only KFD `cu_occupancy` reflects it. | [amdgpu_fdinfo.c#L117-L122](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_fdinfo.c#L117-L122), [amdgpu_top README#L188](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/README.md?plain=1#L188), [kfd_process.c#L615-L620](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_process.c#L615-L620), [kfd_priv.h#L776](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_priv.h#L776) |
| NPU (XDNA, Strix Halo) | `gpu_metrics` v3.0 `average_ipu_activity[8]`, `average_ipu_power`, `average_ipu_reads`/`_writes`; amdxdna DRM fdinfo | 0444; fdinfo is ptrace-gated | %, mW, MB/s | The NPU is a separate `accel` device, so a GPU-only view misses it. | [kgd_pp_interface.h#L1704-L1724](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1704-L1724), [drm-usage-stats (amdxdna)](https://docs.kernel.org/gpu/drm-usage-stats.html) |
| PCIe link | `/sys/bus/pci/devices/<bdf>/current_link_speed`/`width`; `pp_dpm_pcie`; `gpu_metrics` `pcie_link_width`/`pcie_link_speed` (0.1 GT/s); `amdsmi_get_pcie_info()` | 0444 | GT/s, lanes | Newer Radeon cards sit behind an on-board switch, so the GPU function's own link is internal; amdgpu_top reads `pp_dpm_pcie` instead (drm/amd issue 1967). APUs have no PCIe link to report. | [pci-sysfs.c#L222-L259](https://github.com/torvalds/linux/blob/v7.3/drivers/pci/pci-sysfs.c#L222-L259), [amdgpu_top sensors.rs#L68-L80](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/sensors.rs#L68-L80) |
| PCIe throughput | sysfs `pcie_bw` (sent and received message counts, plus MPS); `amdsmi_get_gpu_pci_throughput()`; MI300+: `gpu_metrics` `pcie_bandwidth_acc`/`_inst` (GB/s), replay/NAK/L0→recovery counters | 0444 | per second, estimated as count × MPS. **A read blocks for 1 s** (`msleep(1000)`), so poll it in a separate thread. | Only the soc15 family implements it (Vega, MI100, MI200). RDNA (`nv.c`/`soc21.c`/`soc24.c`) has no `get_pcie_usage`, and APUs return -ENODATA. On Radeon, report "not reported by this hardware". | [driver-misc.html#pcie-bw](https://docs.kernel.org/gpu/amdgpu/driver-misc.html), [amdgpu_pm.c#L1559-L1563](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L1559-L1563), [soc15.c#L753](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/soc15.c#L753), [amdgpu_top pcie_bw.rs#L9-L80](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/pcie_bw.rs#L9-L80), [kgd_pp_interface.h#L1340-L1362](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1340-L1362) |
| XGMI / Infinity Fabric | sysfs `xgmi_device_id`, `xgmi_physical_id`, `xgmi_num_links`, `xgmi_num_hops`, `xgmi_port_num`, `xgmi_error`, `xgmi_hive_info/`; `gpu_metrics` (v1.4+) `xgmi_link_width`/`_speed`, `xgmi_read_data_acc[8]`/`xgmi_write_data_acc[8]`, `xgmi_link_status`; `amdsmi_get_link_metrics()`, `amdsmi_get_xgmi_info()` | 0444 | KB (accumulated), Gbps | Instinct only; absent on Radeon and APUs (amdsmi omits `--xgmi-err` on APUs). | [amdgpu_xgmi.c#L520-L525](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_xgmi.c#L520-L525), [kgd_pp_interface.h#L1332-L1365](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/include/kgd_pp_interface.h#L1332-L1365) |
| ECC / RAS, partitions | RAS `*_err_count` sysfs; `amdsmi_get_gpu_total_ecc_count()`. MI300 partitions: `current_compute_partition`/`current_memory_partition`; `amdsmi_get_gpu_compute_partition()` | counts 0444; amdsmi needs root for the accelerator-profile config and for every set call | counts | The kernel enables RAS only on listed ASICs: Vega10/20, MI100/MI200/MI300/MI350, Sienna Cichlid and MP0 13.0.0/13.0.10/14.0.3; the VBIOS must also enable it. Consumer Radeon: treat as not reported (inference). "Navi does not support partitions". | [amdgpu_ras.c#L3297-L3316](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_ras.c#L3297-L3316), [ras.html](https://docs.kernel.org/gpu/amdgpu/ras.html), [partition.md#L343](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/conceptual/partition.md?plain=1#L343), [CHANGELOG#L2368-L2369](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L2368-L2369) |
| CPU temperatures | hwmon `k10temp`: `temp1` Tctl, `temp2` Tdie, `temp3+` Tccd1..16 | 0444 | m°C | Tctl is "a non-physical temperature on an arbitrary scale", used for fan control. Some Zen1/Zen+/Threadripper parts carry a 10–27 °C offset; Tdie is exposed only for those. Family 1Ah reports Tccd only on models 00h–1Fh (Turin) and 40h–4Fh (desktop); other 1Ah models such as the APUs probably get Tctl only (inference). APU alternative: v3.0 `temperature_core[16]`. | [k10temp.rst](https://docs.kernel.org/hwmon/k10temp.html), [k10temp.c#L123-L130](https://github.com/torvalds/linux/blob/v7.3/drivers/hwmon/k10temp.c#L123-L130), [#L524-L534](https://github.com/torvalds/linux/blob/v7.3/drivers/hwmon/k10temp.c#L524-L534), [#L580-L585](https://github.com/torvalds/linux/blob/v7.3/drivers/hwmon/k10temp.c#L580-L585) |

#### amdsmi support by GPU family

amdsmi is a ROCm component. "ROCm-SMI" (rocm-smi-lib) has been in maintenance mode since ROCm 7.0, and `rsmi_init()` prints a deprecation warning ([rocm-smi-lib README](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/rocm-smi-lib/README.md)).

**Privilege.** Monitoring calls need read access to `/dev/kfd` and `/dev/dri/renderD*`, i.e. the `render`/`video` groups or udev rules ([ROCm prerequisites](https://rocm.docs.amd.com/projects/install-on-linux/en/latest/install/prerequisites.html), [amdsmi_helpers.py#L2385-L2430](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/amdsmi_cli/amdsmi_helpers.py#L2385-L2430)). Set calls need root.

**Install.**
- ROCm packages: `amdrocm-amdsmi`, or `amd-smi-lib`. The Python module may live under `/opt/rocm/core-X.Y/share/amd_smi`, so `PYTHONPATH` must point there.
- PyPI: the newest `amdsmi` is 7.0.2, a pure `py3-none-any` wheel. The develop-branch docs warn that the community PyPI builds up to 7.0.2 "bundle no native library and require the corresponding older ROCm library" ([install.md](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/install/install.md), [pypi.org/project/amdsmi](https://pypi.org/project/amdsmi/)).
- Driver/library skew: if the driver is newer than amdsmi, fields read N/A. ROCm 7.13+ handles the dynamic v1.9 layout ([amdsmi-cli-tool.md#L1353-L1373](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/how-to/amdsmi-cli-tool.md?plain=1#L1353-L1373)).

| Family | amdsmi status | What works / what doesn't | Source |
|---|---|---|---|
| Instinct MI200 / MI300 / MI350 (gfx90a/gfx942/gfx950) | Primary target; listed in the ROCm compatibility matrix | Activity, power, energy, temperatures (including HBM), ECC/RAS, XGMI, PCIe bandwidth. MI300+ adds partitions and the violations API (PVIOL/TVIOL). MI200 uses `throttle_status` bits instead. | [compatibility matrix](https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html), [gpu-violations.md](https://rocm.docs.amd.com/projects/amdsmi/en/latest/conceptual/gpu-violations.html) |
| Radeon RX 7000 / 9000 (gfx1100/1101/1200/1201) | Listed as supported ROCm GPUs (Ubuntu 22.04/24.04, RHEL 9.7/10.1 only) | Activity, socket power (`average_socket_power`), temperatures, fan, `throttle_status`/`indep_throttle_status`. Not available: violations API (N/A), partitions, XGMI, `pcie_bw` throughput. | [system-requirements](https://rocm.docs.amd.com/projects/install-on-linux/en/latest/reference/system-requirements.html), [gpu-violations.md](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/conceptual/gpu-violations.md), [CHANGELOG#L5284-L5285](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L5284-L5285) |
| Radeon PRO (W7900/W7800/W7700, AI PRO R9700, V710…) | Listed as supported | Same as Radeon. ECC/RAS is possible where the ASIC is on the kernel RAS list and the VBIOS enables it (inference). | [system-requirements](https://rocm.docs.amd.com/projects/install-on-linux/en/latest/reference/system-requirements.html), [amdgpu_ras.c#L3297-L3316](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_ras.c#L3297-L3316) |
| Strix Halo, Ryzen AI Max (gfx1151) | Listed under "Ryzen APU" in the current compatibility matrix (docs labelled ROCm 10.1.0) and on the Radeon/Ryzen page for ROCm 7.2.1 | APU metrics (`gpu_metrics` v2.4/v3.0 through `amdsmi_gpu_metrics_t.apu_metrics`) were added in the amd_smi_lib "ROCm 7.13.0" changelog; ROCm 7.14.0 is the GitHub release published 2026-07-16. Later fixes: VCN activity ×100, core/skin temperatures 0 → N/A. `--pcie`, `--ecc-blocks`, `--xgmi-err` and `--energy` are omitted on APUs. Extras: UMA carve-out read/set and GTT `pages_limit`. AMD requires kernel ≥ 6.18.4 (or Ubuntu HWE/OEM builds) for gfx1151 compute. | [compatibility matrix](https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html), [Radeon/Ryzen Linux matrix](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityryz/native_linux/native_linux_compatibility.html), [CHANGELOG#L653-L681](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L653-L681), [#L199-L203](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L199-L203), [#L511-L514](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L511-L514), [rdna3-5 optimization](https://rocm.docs.amd.com/en/latest/reference/system-optimization/rdna3-5.html) |
| Older APUs (Phoenix/Hawk Point gfx1103, Rembrandt, Renoir) | Partial | `gpu_metrics` v2.x. `amdsmi_get_gpu_metrics_info()`/`amdsmi_get_gpu_activity()` failed on gfx1103 until a fix in the develop changelog's "ROCm 10.2.0" section (whether that is released is unverified). Raven/Picasso: `gpu_busy_percent` is stuck at 100. | [CHANGELOG#L175](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/CHANGELOG.md?plain=1#L175), [amdgpu_top gpu_activity.rs#L32](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/gpu_activity.rs#L32) |

#### How amdgpu_top gets its data

- **Device handle.** It opens `/dev/dri/renderD*` read-write through libdrm_amdgpu ([device_path.rs#L55-L67](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/device_path.rs#L55-L67)), which needs the `render` group.
- **ioctls (`AMDGPU_INFO_*`).** It queries:
  - `MEMORY`, `VRAM_USAGE`, `VIS_VRAM_USAGE` and `GTT_USAGE` for memory ([lib.rs#L96-L121](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/lib.rs#L96-L121), [device_handle.rs#L411-L425](https://github.com/Umio-Yasuno/libdrm-amdgpu-sys-rs/blob/a6a774648f4e15a2e47c3600c359caeb945c0c48/amdgpu/device_handle.rs#L411-L425));
  - `SENSOR` for `GFX_SCLK`, `GFX_MCLK`, `VDDNB` and `VDDGFX`;
  - `READ_MMR_REG` for the GRBM/GRBM2 busy bits, accumulated over samples ([perf_counter.rs](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/perf_counter.rs)). It disables this sampling when idle because it costs power ([app.rs#L329-L330](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/app.rs#L329-L330)).
- **sysfs/hwmon.** It reads:
  - `gpu_metrics`, preferred over `gpu_busy_percent`, `mem_busy_percent` and `vcn_busy_percent`;
  - hwmon temp1–3 and `power1_average`, falling back to `power1_input`, in whole watts ([hwmon_power.rs](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/hwmon_power.rs));
  - `power1_cap`, `fan1_input`, `pp_dpm_fclk`, `pp_dpm_pcie`, the PCIe link files, `pcie_bw` (in its own thread, dGPU pre-Navi only) and RAS UMC error counts.
  - On APUs it also reads k10temp `temp1_input` (Tctl) and cpufreq `scaling_cur_freq` ([sensors.rs](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/sensors.rs)).
- **Firmware workarounds.** It rescales Strix/Krackan/Strix Halo v3.0 activity, takes the RDNA4 fan speed from `gpu_metrics`, and replaces a zero `power1_input` on SMU 13.0.5 with `gpu_metrics` socket power ([app.rs#L232-L275](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/app.rs#L232-L275), [#L378-L390](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/app.rs#L378-L390)).
- **Per-process data.**
  - Process discovery: it scans every `/proc/<pid>/fd` for links to the render or card node, and flags `/dev/kfd` users as KFD processes ([proc_info.rs#L15-L41](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/fdinfo/proc_info.rs#L15-L41)).
  - Parsing: it reads the fdinfo `drm-memory-*`, `drm-engine-*`, `amd-evicted/requested-*` and `drm-total/shared/resident/purgeable-*` keys, deduplicating by `drm-client-id` ([amdgpu_fdinfo.rs#L418-L437](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/stat/fdinfo/amdgpu_fdinfo.rs#L418-L437)).
  - Privilege: it does not elevate. Unprivileged, it silently sees only the caller's own processes, because of the kernel ptrace check ([fs/proc/fd.c#L85-L101](https://github.com/torvalds/linux/blob/v7.3/fs/proc/fd.c#L85-L101)).
- **Runtime PM.** It checks `power/runtime_status` and stops sampling a suspended dGPU so that it does not wake it ([device_path.rs#L144-L159](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/crates/libamdgpu_top/src/device_path.rs#L144-L159)).

#### Strix Halo unified memory (carve-out vs GTT)

- **How AMD describes it.** RDNA3.5 APUs (gfx1150/1151/1152) map system memory through GPUVM; there is no separate VRAM pool. The "VRAM" seen in `mem_info_vram_*` is the BIOS carve-out (AMD lists VRAM, carve-out, GART and dedicated GPU memory as interchangeable terms). GTT is the system RAM that user processes can map, and it defaults to about 50 % of RAM. AMD recommends a small BIOS reservation (e.g. 0.5 GB) and a raised TTM/GTT limit ([AMD RDNA3.5 system optimization](https://rocm.docs.amd.com/en/latest/reference/system-optimization/rdna3-5.html)).
- **Where the 50 % default comes from.** TTM sets `pages_limit` to totalram/2 ([ttm_device.c#L89-L99](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/ttm/ttm_device.c#L89-L99), [ttm_tt.c#L480-L481](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/ttm/ttm_tt.c#L480-L481)). amdgpu sets GTT size = `ttm_tt_pages_limit()` and, on APUs, caps it at physical RAM ([amdgpu_ttm.c#L2185-L2226](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_ttm.c#L2185-L2226)). `ttm.page_pool_size` (per-NUMA-node pool, also half of the node by default) is separate ([ttm_pool.c#L132-L135](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/ttm/ttm_pool.c#L132-L135)).
- **`amdgpu.gttsize` is deprecated.** The docs say so ([module-parameters](https://docs.kernel.org/gpu/amdgpu/module-parameters.html)), and setting it logs "please use ttm.pages_limit" ([amdgpu_drv.c#L296-L303](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_drv.c#L296-L303)).
- **How the limit is raised.** AMD's tool is `amd-ttm`, from `amd-debug-tools` (pipx), maintained by Mario Limonciello. It reads `/sys/module/ttm/parameters/pages_limit`, writes `options ttm pages_limit=<pages>` to `/etc/modprobe.d/ttm.conf`, regenerates the initramfs, and needs a reboot ([ttm.py#L20-L21](https://github.com/superm1/amd-debug-tools/blob/503b4fa163f207d7bae62b1af0b0ab5e95a6284b/src/amd_debug/ttm.py#L20-L21), [#L177-L223](https://github.com/superm1/amd-debug-tools/blob/503b4fa163f207d7bae62b1af0b0ab5e95a6284b/src/amd_debug/ttm.py#L177-L223)). amd-smi also offers `node --gtt`/`set --gtt`; it detects the module name (`ttm`, `amdttm` or `amd-ttm`) and needs root plus a reboot ([amdsmi-cli-tool.md#L1864-L1876](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/how-to/amdsmi-cli-tool.md?plain=1#L1864-L1876)).
- **Why `vram_used` stays near zero during LLM runs.** When GTT > carve-out, amdgpu sets `apu_prefer_gtt`, and KFD (ROCm) allocations flagged VRAM are actually allocated in the GTT domain ([amdgpu_ttm.c#L2223-L2226](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_ttm.c#L2223-L2226), [amdgpu_amdkfd_gpuvm.c#L1730-L1736](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_amdkfd_gpuvm.c#L1730-L1736)). So during an LLM run, `mem_info_gtt_used` rises while `mem_info_vram_used` stays near the carve-out baseline (inference from code). KFD `vram_<gpuid>` per process still counts those bytes as "VRAM".
  - **Sparkline should show:** carve-out (VRAM) total/used, GTT limit/used and `pages_limit`, all as GPU-mappable shares of the same LPDDR5X, without double-counting against RAM.
- **Carve-out visibility.** Since kernel 7.0, `uma/carveout_options` (0444) and `uma/carveout` (0644; writing needs root and takes effect next boot) expose the carve-out where the VBIOS supports ATCS 0xA (Strix and later) ([driver-misc.html#uma-carveout](https://docs.kernel.org/gpu/amdgpu/driver-misc.html), [amdgpu_device.c#L388-L508](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdgpu/amdgpu_device.c#L388-L508)). HP UEFI-HII platforms expose it through fwupd instead ([amdsmi-cli-tool.md#L1864-L1869](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/how-to/amdsmi-cli-tool.md?plain=1#L1864-L1869)).
- **Community guidance (secondary, unverified).** Users report that `page_pool_size` must match `pages_limit`, and that `amd-ttm` settings sometimes did not persist ([Level1Techs thread](https://forum.level1techs.com/t/rocm-can-only-use-half-of-the-unified-memory-on-my-strix-halo/253152), [Framework forum](https://community.frame.work/t/igpu-vram-how-much-can-be-assigned/73081)). llama.cpp/vLLM-specific settings were not checked against primary sources.

#### Recommended backend and fallback chain

1. **Primary: read amdgpu sysfs/hwmon directly and parse `gpu_metrics` in Python.**
   - This needs no ROCm and no group membership. Every value is 0444 ([amdgpu_pm.h#L112-L119](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/inc/amdgpu_pm.h#L112-L119)).
   - It works the same on Instinct, Radeon and Strix Halo, and it matches how Sparkline already reads `/proc` and sysfs.
   - Dispatch on the `gpu_metrics` header (`format_revision.content_revision`) and support v1.3, v1.8, the v1.9 attribute layout, v2.x and v3.0. For an unknown version or a 0xFFFF/UINT_MAX sentinel, show "not reported by this hardware".
   - Apply the documented unit quirks: v3.0 activity in 0.01 %, temperatures in 0.01 °C (inference), APU temperature 0 = unmeasured.
2. **Handle runtime PM.** When a dGPU is runtime-suspended, hwmon and pm reads return `-EPERM` ([amdgpu_pm.c#L182-L200](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/pm/amdgpu_pm.c#L182-L200)). Show that as "GPU asleep", never as 0, and do not wake the GPU by forcing reads.
3. **Per process.**
   - KFD `/sys/class/kfd/kfd/proc/<pid>/{vram_*,stats_*/cu_occupancy,sdma_*}` is world-readable and covers ROCm/HIP LLM servers ([kfd_priv.h#L55](https://github.com/torvalds/linux/blob/v7.3/drivers/gpu/drm/amd/amdkfd/kfd_priv.h#L55)).
   - Add DRM fdinfo for graphics/Vulkan clients. Unprivileged, this works only for processes with the same uid as the daemon ([fs/proc/fd.c#L85-L101](https://github.com/torvalds/linux/blob/v7.3/fs/proc/fd.c#L85-L101)).
   - Cross-user fdinfo needs `CAP_SYS_PTRACE` (systemd `AmbientCapabilities=`). That is a significant grant, so make it opt-in.
4. **Optional: amdsmi when importable.** If ROCm's `amd-smi-lib` is installed, use it for MI300+ PVIOL/TVIOL, XGMI, ECC and partitions, which it normalises across versions. Do not vendor the PyPI 7.0.2 wheel, because it needs a matching `libamd_smi` ([install.md](https://github.com/ROCm/rocm-systems/blob/63a5598dd175f10880f055697569a26b6c1c97ff/projects/amdsmi/docs/install/install.md)). Add the daemon user to `render` only if amdsmi or ioctls are enabled.
5. **Skip by default.**
   - GRBM register sampling, which costs power ([amdgpu_top README#L89-L91](https://github.com/Umio-Yasuno/amdgpu_top/blob/70fd1e13bd7453180dd343265d12f4d09cb412b0/README.md?plain=1#L89-L91)).
   - `pcie_bw`: it blocks for 1 s and RDNA lacks it.
   - RAPL: root-only. On APUs, CPU power comes from v3.0 `average_all_core_power`/`average_apu_power` instead; on dGPU hosts, show "not reported (needs root)".

#### Unverified / open questions

- **Firmware cadence.** The SMU refresh rate for `gpu_metrics`, `gpu_busy_percent` and `power1_average` is not documented in the kernel, nor is the averaging window. Only the driver caches are known: 1 ms and 5 ms. amdsmi says violations are sampled every 100 ms.
- **Strix units.** v3.0 temperature units (0.01 °C is an inference from `GfxTemperature/100` in the sensor path), `throttle_residency_*` units, and the `energy_accumulator` unit on v1.3/RDNA3 are all undocumented.
- **Which power file exists, by kernel version.** A common assumption is that some RDNA3 cards lack `power1_average` and expose `power1_input` instead. In v7.3 it is the other way round: RDNA3/RDNA4 expose only `power1_average`, and MI300 exposes only `power1_input`. Older kernels were not checked, so the agent should probe both files and not hard-code the choice per family.
- **ROCm memory in fdinfo.** That KFD (ROCm) buffers appear in the render-node fdinfo is inferred from KFD using the DRM file's VM; not tested.
- **Strix Halo CPU temperatures.** The CPU family/model number is not verified, so whether k10temp exposes any Tccd* (beyond Tctl) on Strix Halo is unknown.
- **ROCm version numbers.** Release status of the "ROCm 10.x" changelog sections is unclear: docs/latest is labelled ROCm 10.1.0, but the newest ROCm/ROCm GitHub release is 7.14.0 (2026-07-16).
- **amdsmi pip wheel.** The published amdsmi 27.1.0 install page describes a self-contained `pip install amdsmi` wheel, but PyPI's newest is 7.0.2, a pure-Python wheel. Check before relying on pip.
- **NVIDIA fdinfo.** NVIDIA's `nvidia-drm` (open-gpu-kernel-modules 615.78.08, kernel-open/nvidia-drm) has no `show_fdinfo`/`drm-engine` code (grep), so it provides no DRM fdinfo usage stats. Whether the closed-module package ships different nvidia-drm code is not verified.
- **Issue search not done.** The GitHub issue search for ROCm/amdsmi (gfx1151/APU) hit the API rate limit and was not completed. A web search found no specific issue.
- **No hardware validation.** Nothing here was run on Instinct, Radeon or Strix Halo hardware.

### NVIDIA beyond GB10 (discrete, datacenter, multi-GPU, Jetson)

What NVML (and optionally DCGM) gives an unprivileged 1 Hz daemon on NVIDIA GPUs other than GB10.

**How support is documented.** NVML defines two tiers. **Full Support** covers "All Tesla products", "All Quadro products", "All vGPU Software products" and "Selected GeForce Titan products". **Limited Support** covers "All Geforce products, starting with the Fermi architecture" (nvml.h:51-58). Nearly every API's note reads "For <Arch> or newer **fully supported** devices", so on GeForce nothing outside the "For all products" APIs is guaranteed, and NVML does not list per API what GeForce lacks. Sparkline already probes each field and marks NotSupported fields as not reported (gpu.py:135-170). That runtime probe is still the only reliable method.

**Sources and shorthand.**
- `nvml.h:N` is a line of `/usr/local/cuda-13.0/include/nvml.h` (NVML API 13), which the online reference is built from (https://docs.nvidia.com/deploy/nvml-api/index.html). I spot-checked the GPM wording against https://docs.nvidia.com/deploy/nvml-api/api/group__nvmlGpmFunctions.html and it is identical.
- `[smi]` is `nvidia-smi --help-query-gpu` on driver 580.178.04.
- `[probe]` is a read-only pynvml run on spark1 (GB10, driver 580.178.04, nvidia-ml-py 13.615.71) on 2026-10-30. Spark1's driver is now 580.178.04; DISCOVERY.md still records 580.173.02.

**Privilege baseline.** Every NVML read needs rw access to `/dev/nvidiactl` and `/dev/nvidia<N>`. The driver creates these as root:root, mode **0666**, unless the `NVreg_DeviceFileUID/GID/Mode` module parameters say otherwise (https://download.nvidia.com/XFree86/Linux-x86_64/535.54.03/README/faq.html §7.2). So the reads in the table below need no root unless the Privilege column says so.

| Metric | Source / API | Privilege | Units / cadence | Caveats (incl. GeForce/product limits) | Source |
|---|---|---|---|---|---|
| GPU utilisation | `nvmlDeviceGetUtilizationRates` (`.gpu`, `.memory`) | none | %. "Percent of time over the past sample period"; the period "may be between 1 second and 1/6 second depending on the product" | Fermi+ fully supported. **Not supported in MIG mode.** High readings during the ECC scrub at driver init. `.memory` is controller busy time, not capacity (always 0 on GB10) | nvml.h:246-247, 6651-6658; [smi] `utilization.gpu` |
| SM active / occupancy / tensor / DRAM BW / FP pipes (GPM) | `nvmlGpmQueryDeviceSupport`, `nvmlGpmSampleAlloc`/`SampleGet` ×2, then `nvmlGpmMetricsGet`; per MIG instance: `nvmlGpmMigSampleGet` | none documented (open question below) | % (0-100), or MiB/s for PCIe/NVLink. The two samples must be **>100 ms apart** | **"For Hopper or newer fully supported devices."** Not documented for GeForce. Not on A100 or L40S (inference: Ampere/Ada). **GB10: `isSupportedDevice=0`** [probe]. Metrics: GRAPHICS_UTIL, SM_UTIL, SM_OCCUPANCY, ANY/DFMA/HMMA/IMMA_TENSOR, DRAM_BW_UTIL, FP64/32/16, PCIE_TX/RX, NVDEC/NVJPG/NVOFA, NVLINK per link, C2C | nvml.h:12767-12800, 13015-13026, 13075-13121; https://docs.nvidia.com/deploy/nvml-api/api/group__nvmlGpmFunctions.html |
| GPU memory (FB / VRAM) | `nvmlDeviceGetMemoryInfo` (total/free/used); `_v2` adds `reserved` | none; in MIG mode the aggregate on the parent handle is returned "only if the caller has appropriate privileges" | bytes, instantaneous | **"For all products"**, so GeForce included. "used" = "sum of memory allocated by all active channels" (Linux/TCC). ECC on reduces total. On NUMA-node GPUs accuracy depends on OS accounting. iGPU without FB returns NOT_SUPPORTED (GB10) | nvml.h:6287-6335 |
| BAR1 | `nvmlDeviceGetBAR1MemoryInfo` | none (MIG aggregate needs privileges) | bytes | Kepler+ fully supported. Not supported on GB10 [probe] | nvml.h:7216-7240 |
| Power | `nvmlDeviceGetPowerUsage`; field values `NVML_FI_DEV_POWER_AVERAGE` (185) and `NVML_FI_DEV_POWER_INSTANT` (186); `scopeId` 0 = GPU, 1 = module (GPU + Grace) | none | mW. On "Ampere (except GA100) or newer … averaged over 1 sec"; GA100 and older are instantaneous | Fermi+ fully supported, and "only available if power management mode is supported". nvidia-smi calls it power "for the entire board", "+/- 5 watts". INSTANT is "supported on all architectures" | nvml.h:6147-6158, 2590-2601; [smi] `power.draw`, `power.draw.average` |
| Power limits | `GetPowerManagementLimit`, `GetEnforcedPowerLimit`, `GetPowerManagementLimitConstraints`, `GetPowerManagementDefaultLimit`; fields 187-192 | none to read; setting needs root | mW | Fermi+/Kepler+ fully supported. Enforced limit "can be different … out of band power limit". All NotSupported on GB10 | nvml.h:6083-6144, 6242-6260, 2602-2607, 7715-7717 |
| Energy | `nvmlDeviceGetTotalEnergyConsumption`; field 83 | none | mJ "since the driver was last reloaded" (resets on reload) | **Volta+** fully supported. Costs ~3 ms per read on GB10 (field latency 2957 µs) [probe] | nvml.h:6224-6239, 2374 |
| Clocks | `GetClockInfo` (GRAPHICS/SM/MEM/VIDEO); `GetMaxClockInfo`; `GetClock(type, id)`; `GetApplicationsClock` | none to read. Changing app or boost clocks is a root-restricted API | MHz, instantaneous | Fermi+ fully supported. Current P0 clock "can differ from max clocks by a few MHz". **Application clocks deprecated in 13.0, "removed in CUDA 14.0".** GB10: MEM NotSupported, app clock still returns 2418 [probe] | nvml.h:5224-5310, 5283-5290, 1341-1344 |
| Temperatures | `nvmlDeviceGetTemperatureV` (replaces the deprecated `GetTemperature`); `GetTemperatureThreshold`; `NVML_FI_DEV_MEMORY_TEMP` (82); T.Limit fields 193-196 | none | °C | TemperatureV is "For all products". Memory temp is "HBM memory temperature" per [smi], so datacenter HBM parts only (inference). **On Ada+ the threshold API "would be removed"; NVIDIA says to use the `NVML_FI_DEV_TEMPERATURE_*` fields.** On GB10 the legacy API returns 86/90/99 °C, but fields 193/194 return NotSupported and 196 returns **0** with SUCCESS. nvidia-smi shows "GPU Max Operating T.Limit Temp: 0 C" [probe] | nvml.h:5569-5657, 2371, 2614-2617; [smi] `temperature.memory` |
| Fans | `GetNumFans`, `GetFanSpeed_v2(fan)`, `GetTargetFanSpeed`, `GetFanSpeedRPM` | none to read; setting fan policy needs a privileged user | % of "maximum noise tolerance fan speed", "may exceed 100%"; RPM | **"For all discrete products with dedicated fans"**, so GeForce with fans is included. Reports the *intended* speed, not the measured one. Passively cooled datacenter boards: "Many parts do not report fan speeds because they rely on cooling via fans in the surrounding enclosure". GB10: `NumFans=0` with SUCCESS, and `FanSpeed_v2(0)` returns InvalidArgument (not NotSupported) [probe] | nvml.h:5409-5566, 8662-8664; [smi] `fan.speed` |
| Throttle reasons | `GetCurrentClocksEventReasons` and `GetSupportedClocksEventReasons` (bitmasks); time counters via field values 74 (SW power cap), 269 (SW thermal), 270 (HW thermal), 271 (HW power brake), 76 (sync boost) | none | bitmask; counters in **ns**, cumulative | "For all fully supported products". Bits: GpuIdle 0x1, AppClocks 0x2 (deprecated), SwPowerCap 0x4, HwSlowdown 0x8, SyncBoost 0x10, SwThermal 0x20, HwThermal 0x40, HwPowerBrake 0x80, DisplayClock 0x100. **`GetViolationStatus` deprecated in 13.0, "removed in CUDA 14.0".** It maps POWER→74 and THERMAL→**269** (not 75) | nvml.h:3094-3187, 5713-5763, 7243-7258, 2729-2733 |
| ECC / retired pages / row remapping | `GetEccMode`, `GetTotalEccErrors`, `GetMemoryErrorCounter`, `GetRetiredPages`(`_v2`), `GetRetiredPagesPendingStatus`, `GetRemappedRows`; fields 1-4, 29-31, 142-145 | none, except **SRAM ECC error status, which requires root/admin** | counts (volatile = since driver load, aggregate = lifetime) | "Only applicable to devices with ECC". Counts need ECC mode enabled. Retired pages: Kepler+. **Row remapping: Ampere+**, not supported "If MIG is enabled". Volatile counts can't be read through the parent handle in MIG mode | nvml.h:6444-6644, 7690-7694, 7877-7979, 2246-2250, 2278-2280, 2494-2497 |
| MIG | `GetMigMode`, `GetMaxMigDeviceCount`, `GetMigDeviceHandleByIndex`; per-instance handles for memory and processes; `GetGpuInstances` | `GetGpuInstances` "Requires privileged user". Parent-handle aggregates need privileges | n/a | Ampere+ fully supported, Linux only. **In MIG mode NVML does not support device utilisation, process utilisation, encoder/decoder/JPEG/OFA utilisation, GetSamples utilisation types, or remapped rows; accounting is forced off.** Per-instance activity is only available through GPM `MigSampleGet` (Hopper+). MIG GPUs: A100, A30, H100, H20, H200, B200, GB200, GB300, RTX PRO 6000/5000/4500 Blackwell, Thor iGPU. **No GeForce, no L40S** | nvml.h:12068-12725, 6658, 6678, 7192-7193, 8057, 8102, 8869, 13095-13106; https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html |
| Per-process GPU memory | `GetComputeRunningProcesses_v3`, `GetGraphicsRunningProcesses_v3`, `GetMPSComputeRunningProcesses_v3` → pid, `usedGpuMemory`, GI/CI id | none (NO_PERMISSION is a documented return) | bytes | Fermi+ fully supported. The compute list excludes OpenGL/DirectX processes, so games and compositors only appear in the graphics list. On GB10 the compute list is `[]` while the graphics list shows Xorg and gnome-shell [probe]. "usedGpuMemory … is all of the memory used by the application". **Under WDDM it is always `NVML_VALUE_NOT_AVAILABLE`.** In MIG mode the parent handle aggregates only with privileges. PIDs are host PIDs, so a host agent sees containers' processes (observed on GB10, DISCOVERY.md) | nvml.h:300-327, 6945-7071 |
| Per-process utilisation | `GetProcessUtilization(lastSeenTs)`; `GetProcessesUtilizationInfo` (adds JPEG and OFA) | none | % per process over the driver's sample buffer; timestamps in µs | Maxwell+ fully supported. Returns only processes with non-zero util "during the last sample period", and NOT_FOUND when there are no new samples. **Not supported in MIG mode** | nvml.h:8033-8120 |
| Accounting | `GetAccountingMode`, `GetAccountingPids`, `GetAccountingStats` | read: none. **Enabling accounting needs root/admin** | lifetime per-pid util, max memory, time | Kepler+ fully supported. Disabled by default (GB10: Disabled, buffer 4000). Circular buffer; PID collisions possible. Forced off in MIG mode | nvml.h:7756-7844, 8857-8869; `nvidia-smi -q` |
| Encoder / decoder / JPEG / OFA | `GetEncoderUtilization`, `GetDecoderUtilization`, `GetJpgUtilization`, `GetOfaUtilization`; `GetEncoderStats`/`Sessions`; `GetEncoderCapacity` | none | % plus `samplingPeriodUs` (100000 µs on GB10 [probe]) | Encoder/decoder: Kepler+; JPEG/OFA: Turing+; session stats: Maxwell+. Not supported in MIG mode | nvml.h:6674-6825; [smi] `utilization.encoder` |
| PCIe | `GetPcieThroughput(TX/RX)`; `GetCurr/MaxPcieLinkGeneration`, `GetGpuMaxPcieLinkGeneration`, `GetCurr/MaxPcieLinkWidth`, `GetPcieSpeed`; `GetPcieReplayCounter`; fields 197/198 (cumulative TX/RX bytes), 94/95 (replay), 173-183 (error counters) | none | Throughput in **KB/s from "a byte counter over a 20ms interval"** (1 KB granularity). Field bytes counters "can be wrapped" | Throughput: Maxwell+ fully supported; "not supported in … vGPU". Link gen/width: Fermi+. Link gen "may be reduced when the GPU is not in use". GB10 reports **Gen1 x1** (device max Gen5 x16), no throughput, and replay counter 0. Its real link is C2C (field 170 → 8 links) [probe] | nvml.h:5087-5221, 617-618, 2394-2395, 2576-2586, 2619-2620; [smi] `pcie.link.gen.gpucurrent` |
| NVLink / C2C | `GetNvLinkState(link)`, `GetNvLinkErrorCounter`, `GetNvLinkRemotePciInfo_v2`; fields 91 (link count), 138-141 (`NVLINK_THROUGHPUT_DATA/RAW_TX/RX`, `scopeId`=link or UINT_MAX for the sum), 201-221 (NVLink5 packet and error counters), 170-172 and 231-234 (C2C) | none (resetting counters needs admin) | KiB, cumulative; GPM gives MiB/s | Pascal+ fully supported. **`GetNvLinkUtilizationCounter` is deprecated in 13.0 in favour of the THROUGHPUT fields.** Old `BANDWIDTH_*` fields are deprecated. GB10: NVLink NotSupported, C2C link count 8 [probe] | nvml.h:9019-9207, 2334-2341, 2389, 2481-2491, 2631-2661, 2572-2574 |
| Topology / P2P | `GetTopologyCommonAncestor(d1,d2)`, `GetTopologyNearestGpus`, `GetP2PStatus(d1,d2,READ/WRITE/NVLINK/ATOMICS/PCI)`, `GetNumaNodeId`, `GetAddressingMode` | none | enum: INTERNAL / SINGLE / MULTIPLE / HOSTBRIDGE / NODE / SYSTEM | Topology: **"For all products. Supported on Linux only."** P2P status carries no product note. AddressingMode (HMM/ATS/None) is Turing+. GB10 = ATS (`nvidia-smi -q`) | nvml.h:524-530, 555-564, 4682-4788 |

#### Documented GeForce limitations
- **Blanket rule.** GeForce has only "Limited Support" (nvml.h:57-58). Every API documented as "For <Arch> or newer fully supported devices" is therefore undocumented on GeForce. That covers utilisation, power, power limits, energy, clocks, throttle reasons, PCIe, ECC, per-process lists and utilisation, encoder/decoder, NVLink, MIG and GPM (nvml.h:5715, 6085, 6149, 6226, 6651, 6947, 8035, 13017). NVML does not say which of these work on GeForce in practice. **(from memory, unverified)** util, power, clocks, temperature, fan and per-process memory usually work on recent GeForce under Linux.
- **The documented "for all products" APIs, which include GeForce:** `GetMemoryInfo` (nvml.h:6290), `GetTemperatureV` (nvml.h:5614), topology common ancestor and nearest GPUs (nvml.h:4738, 4757), name/UUID/PCI/compute capability (nvml.h:4411-6362). Fans are "all discrete products with dedicated fans" (nvml.h:5414-5553).
- **Explicit GeForce wording.** The only API that names GeForce is GPU Operation Mode: "Modes … LOW_DP and ALL_ON are supported on fully supported GeForce products" (nvml.h:6265-6267). It is irrelevant to monitoring.
- **MIG.** No GeForce product is in the MIG support table (https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html).
- **GPM** is "Hopper or newer fully supported devices" only (nvml.h:13017; online GPM page).
- **ECC** is "Only applicable to devices with ECC" (nvml.h:6447). Whether a given GeForce board has ECC is not in NVML docs **(inference: most do not)**.
- **Windows (WDDM).** `usedGpuMemory` is always NOT_AVAILABLE (nvml.h:306-308), and "most device memory is allocated and managed on startup by Windows" (nvml.h:6293). This affects GeForce on Windows, not Linux.
- **DCGM.** Only "limited DCGM functionality is available on non-datacenter GPUs" (Maxwell+ GeForce/Quadro). GeForce gets only diagnostics "Level 1", and profiling is "datacenter products starting with the Volta architecture" (https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/getting-started.html, https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/feature-overview.html).

#### GB10 vs discrete vs datacenter
"obs" = observed on GB10 (DISCOVERY.md or [probe]). "doc" = documented, with a citation. "inf" = inference.

| Capability | GB10 (obs) | GeForce (RTX 30/40/50) | Datacenter (A100/H100/H200/B200/GB200, L40S) |
|---|---|---|---|
| FB memory total/used | NotSupported; UMA comes from /proc/meminfo | yes, doc "all products" nvml.h:6290 | yes, doc nvml.h:6290; `reserved` via _v2 |
| Power limit / enforced | NotSupported | undocumented (limited support), nvml.h:6085 | yes, doc (fully supported) nvml.h:6085, 6247 |
| Memory clock | NotSupported | undocumented, nvml.h:5226 | yes, doc nvml.h:5226 |
| Fan | NumFans=0 | yes on boards with fans, doc nvml.h:5414 | mostly none on passive boards, doc [smi] `fan.speed` |
| PCIe throughput | NotSupported (link shows Gen1 x1; C2C is the real link) | undocumented, nvml.h:5187 | yes, doc nvml.h:5187; Hopper+ also via GPM |
| ECC | NotSupported | only "devices with ECC", nvml.h:6447 (inf: mostly absent) | yes, doc; row remap Ampere+ nvml.h:7965 |
| NVLink | NotSupported (C2C ×8) | undocumented, nvml.h:9021 (inf: no NVLink on RTX 40/50) | yes on SXM/NVL parts, doc nvml.h:9021 (inf: not on PCIe L40S) |
| MIG | NotSupported | no, doc (MIG table) | A100/H100/H200/B200/GB200 yes, doc; L40S no, doc (absent from table) |
| GPM | isSupportedDevice=0 | not documented (Hopper+ fully supported only) | Hopper/Blackwell yes, doc nvml.h:13017; A100/L40S no (inf: pre-Hopper) |
| Per-process util | works (DISCOVERY.md) | undocumented, nvml.h:8035 | yes, doc; not in MIG mode, nvml.h:8057 |

#### What Sparkline would change for discrete/multi-GPU
- **Memory view assumes UMA.** `info.py:73` feeds `gpu.proc_mem_total` into `build_mem` (memory.py:25-50), which carves "GPU" out of `/proc/meminfo` used RAM. On a discrete card those bytes are VRAM, so the RAM breakdown would be wrong. Change it so the NVML process total is passed only when every GPU's `GetMemoryInfo` returns NotSupported, which is NVML's documented iGPU signal (nvml.h:6314-6316). Otherwise show VRAM per GPU from `GetMemoryInfo`/`_v2` (total/used/free/reserved) as a new `GpuSample` field. Today gpu.py only probes `fb_memory` and never samples it.
- **Probed-but-not-sampled fields.** `mem_mhz`, `fan_pct` and `pcie_bps` are probed (gpu.py:135-146) but `collect()` never reads them. Each needs a sample field, gated on its probe.
  - Fans: loop over `GetNumFans` with `GetFanSpeed_v2`, and treat `NumFans==0` as not reported.
  - PCIe: the 20 ms throughput window is noisy at 1 Hz. Prefer deltas of the cumulative fields 197/198 through the existing `counter_delta`, or GPM PCIe on Hopper+.
  - GB10 PCIe link: don't show link gen/width, because it reads Gen1 x1.
- **Only GPU 0 is charted.** The agent already collects every GPU, but the UI reads only `gpu0.*` (NodeCard.tsx:105-309, WallTile.tsx:118-130, ClusterChart.tsx:30-31, RunTelemetry.tsx:34-37, selectors.ts:4-6, attention.ts:19-51, Notices.tsx:65-74). Multi-GPU needs per-GPU rows or small multiples, plus explicit node aggregates: Σ power, max temperature, mean util, each labelled.
- **Per-process semantics.**
  - Read graphics and MPS lists as well as compute (desktop GeForce workloads are graphics contexts).
  - Keep memory per (gpu, pid), not summed across GPUs as `proc_mem` does today (gpu.py:213-217).
  - On discrete GPUs `usedGpuMemory` is VRAM, so it is not comparable with process RSS.
- **Deprecations hitting current code** (both "removed in CUDA 14.0" or deprecated in 13.0):
  - `GetViolationStatus` (gpu.py:188): replace with fields 74 (power) and 269 (SW thermal). The value is still ns, so `violation_pct` is unchanged.
  - `GetTemperature` (gpu.py:201): replace with `GetTemperatureV`.
  - Thresholds: keep the legacy API first, then the T.Limit fields, and reject 0, because GB10 returns 0 for field 196.
- **Field-value guard (observed).** On GB10 / 580.178.04, adding `NVML_FI_DEV_C2C_LINK_COUNT` (170) to a 12- or 17-field `GetFieldValues` batch left entries 190/193/194/196/270 unwritten. Their zero-initialised `nvmlReturn` read as SUCCESS with `timestamp=0`. The same fields come back correctly without 170 [probe]. Pre-fill `nvmlReturn` with a sentinel, or treat `timestamp==0` as unfilled.
- **Power label.** On discrete cards `GetPowerUsage` is board power with a 1 s average on Ampere+ (nvml.h:6151-6153; [smi]), not a "GPU rail". On GH200/GB200, module power (scopeId 1) includes Grace (nvml.h:2595-2598). Label each one by its scope.
- **Throttle mask.** Store `GetSupportedClocksEventReasons` in `GpuInfo` so the UI can tell "reason not reported" from "not active".
- **MIG.** When `GetMigMode` is on, stop polling util, process util and encoder on the parent handle. Enumerate MIG handles for memory and processes, and use `GpmMigSampleGet` on Hopper+.
  - MIG guide: "All daemons holding handles on driver modules need to be stopped before MIG enablement", and that includes monitoring daemons (https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/deployment-considerations.html). So the agent must be stopped to toggle MIG; document it.
- **GPM collector** (optional, Hopper+ when `isSupportedDevice`): keep one rolling sample per GPU and compute metrics between consecutive 1 Hz ticks (more than 100 ms apart).
- **Brand.** Record `nvmlDeviceGetBrand` in `GpuInfo` (GeForce = 5; GB10 = 13 `NVIDIA_RTX`, nvml.h:889-898) so "not reported" reasons can say "GeForce: limited NVML support".

#### Jetson
- **Orin (JetPack 5/6, L4T ≤ r36): no NVML.** An NVIDIA forum reply (AastaLLL, 2025-05-13) says "NVML … is not supported on Jetson", and points to tegrastats instead (https://forums.developer.nvidia.com/t/does-nvml-fully-support-jetson-orin-gpu-devices/332969). That is a forum post, not formal docs.
- **Thor (JetPack 7, L4T r38/r39): the SBSA driver, so NVML and nvidia-smi.** Jetson Linux r39.2 (JetPack 7.2) release notes, issue 5406663: "Currently, you can monitor GPU utilization by using nvidia-smi dmon" (https://docs.nvidia.com/jetson/archives/r39.2/ReleaseNotes/Jetson_Linux_Release_Notes_r39.2.pdf).
  - r39.2 also adds Orin to JetPack 7 and MIG on Thor T5000 as a technology preview (same PDF). The MIG table lists "Thor iGPU", max 2 instances.
  - Forum users report Memory-Usage "Not Supported" on Thor (https://forums.developer.nvidia.com/t/monitor-gpu-usage-via-nvidia-smi-on-thor/355086). That is not from NVIDIA docs.
- **tegrastats** (official):
  - Options `--interval <ms>` ("default interval is 1000 msec"), `--logfile`, `--stop`, `--verbose`. The docs do not mention sudo for any field.
  - Fields: RAM/SWAP (MB), IRAM (kB), per-core CPU %@MHz, `EMC_FREQ` %@MHz, `GR3D_FREQ` %@per-GPC MHz (Thor has 3 GPCs), `VDD_*` current/average power in mW, NVENC/NVDEC/NVJPG/OFA/PVA/VIC %@MHz, and thermal-zone °C. NVDLA is on Orin, not Thor.
  - Sources: https://docs.nvidia.com/jetson/archives/r36.4.4/DeveloperGuide/AT/JetsonLinuxDevelopmentTools/TegrastatsUtility.html, https://docs.nvidia.com/jetson/archives/r39.2/DeveloperGuide/AT/JetsonLinuxDevelopmentTools/TegrastatsUtility.html
- **jtop / jetson-stats** (github.com/rbonghi/jetson_stats @cb030dd, read only):
  - **AGPL-3.0** (LICENSE), so don't import it into MIT Sparkline.
  - Runs a **root** systemd service (`services/jtop.service` has no `User=`, and `jtop/service.py:430` refuses a non-zero uid). It serves `/run/jtop.sock` mode 0660, group `jtop` (service.py:87-88, 682-686), and also wraps tegrastats (core/tegrastats.py).
  - GPU load: devfreq `/sys/class/devfreq/<gpu>/load` ÷ 10 (core/gpu.py:154-157).
  - Root-only debugfs: `/sys/kernel/debug/bpmp/debug/clk/nafll_gpc*` (gpu.py:123), the EMC/actmon nodes (memory.py:132-211) and `/sys/kernel/debug/clk` (engine.py:69).
  - Power rails: INA3221/INA238 hwmon under `/sys/bus/i2c/devices` (power.py:99-154).
  - Thor: pynvml compute and graphics process lists plus `/sys/class/devfreq/gpu-gpc-0` (thor_gpu.py:26-133).
- **For Sparkline:**
  - Thor: use the NVML path, plus hwmon for the rails.
  - Orin: read devfreq `load`, hwmon INA rails and thermal zones directly. That needs no root (inference, not verified on a device). Treat tegrastats as an optional subprocess fallback.

#### DCGM: worth it?
- **Adds over NVML:**
  - DCP profiling fields (`DCGM_FI_PROF_GR_ENGINE_ACTIVE` 1001, `SM_ACTIVE` 1002, `SM_OCCUPANCY` 1003, `PIPE_TENSOR_ACTIVE` 1004, `DRAM_ACTIVE` 1005, FP64/32/16 1006-1008, `PCIE_TX/RX_BYTES` 1009/1010, `NVLINK_TX/RX_BYTES` 1011/1012) at 1 Hz by default, minimum 100 ms. Metric multiplexing can return zeroes at higher rates.
  - Background and active health checks.
  - Policies (notifications and actions; policy notification is Tesla-only).
  - Job statistics.
  - Source: https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/feature-overview.html
- **Limits:**
  - "Profiling metrics are currently supported on datacenter products starting with the Volta architecture". "Profiling of the GPU counters requires administrator privileges starting with Linux drivers 418.43", so nv-hostengine must run as superuser (same page).
  - GeForce gets only "limited DCGM functionality". Linux only, x86_64 and aarch64.
  - "DCGM can run as root or non-root", but some features are root-only, and NVIDIA recommends running it as root. It runs as the `nvidia-dcgm.service` hostengine (standalone) or as an embedded library.
  - Python bindings come with the package in `/usr/share/datacenter-gpu-manager-4/bindings/python3/`. Source: https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/getting-started.html
  - DCGM source is Apache-2.0 (https://github.com/NVIDIA/DCGM), which is MIT-compatible.
- **View (inference): not worth it as a dependency.**
  - On Hopper/Blackwell datacenter parts, NVML GPM already gives the same DCP-style metrics unprivileged, in-process, with nothing to install.
  - DCGM only adds unique telemetry for profiling on Volta/Ampere/Ada datacenter parts (V100, A100, L40S), and that needs a root daemon.
  - At most, add an *optional* read-only client that attaches to an nv-hostengine an operator already runs (common on HGX/Kubernetes nodes with dcgm-exporter). Never install or start one from Sparkline. Health checks and policies fall outside a read-only dashboard.

#### Recommended backend and fallback chain
1. **NVML via nvidia-ml-py** for all discrete, datacenter, GB10 and Jetson Thor GPUs.
   - Probe each field once and mark NotSupported fields "not reported by this hardware".
   - Reject sentinel zeros: `NumFans==0`, `MemoryBusWidth==0`, T.Limit 0, field `timestamp==0`.
   - Move off the 13.0-deprecated calls.
2. **NVML GPM** (same library) when `nvmlGpmQueryDeviceSupport().isSupportedDevice` is set (Hopper+), for SM active/occupancy, tensor, DRAM BW, PCIe/NVLink MiB/s. Use per-instance samples under MIG.
3. **NVML field values** for counters with no direct getter: PCIe bytes 197/198, NVLink throughput 138-141, throttle ns 74/269/270/271, power average/instant/module scope, HBM temperature 82.
4. **Optional DCGM client**, only if an nv-hostengine is already reachable, for DCP on Volta/Ampere/Ada datacenter parts without GPM.
5. **Jetson Orin, no NVML:** sysfs devfreq `load`, hwmon INA rails and thermal zones; tegrastats subprocess as a last resort.
6. **Nothing available:** an `Unsupported` entry, never a 0.

#### Unverified / open questions
- **GPM privileges.** Does `nvmlGpmSampleGet` need admin when `NVreg_RestrictProfilingToAdminUsers=1` (the default since 418.43 per DCGM docs)? nvml.h documents no privilege. Untestable here because GB10 has no GPM.
- **GeForce in practice.** Which "fully supported only" APIs (power limit, memory clock, PCIe throughput, energy, process util) work on RTX 30/40/50 under Linux? No primary source; needs a probe on real hardware.
- **Exact DCP support matrix.** Volta+ datacenter per the docs. Whether workstation RTX PRO Blackwell parts count as "datacenter" for DCGM profiling is not stated.
- **Removal timing.** Whether CUDA 14 / the next driver branch actually removes `nvmlDeviceGetViolationStatus` and `GetApplicationsClock` symbols from libnvidia-ml (which would break the current gpu.py:188), and when that branch ships.
- **Read cost.** Per-call CPU cost on discrete GPUs, measured only on GB10 (energy ~3 ms). Is the 10 s / 30 s slow cadence needed elsewhere?
- **Field-batch quirk.** Is the C2C-field batch bug GB10-specific or general to 580.178.04? Not checked on other GPUs.
- **Jetson Orin on JetPack 7.2** (r39.2 "Adds support for the Jetson Orin product family"): does it get the SBSA driver and NVML, or stay on nvgpu? Not stated in the release notes I read.
- **Jetson no-root claim.** The claim that devfreq `load` and the INA hwmon nodes are world-readable on Orin is inference, not checked on a device. The tegrastats docs don't mention sudo, but whether every field is populated without root is unverified.
- **Container PIDs.** NVML returns host PIDs. An agent inside a container PID namespace would not match them (from memory, unverified; the Sparkline agent runs on the host, so this doesn't apply today).

### Proposed capability-based collector interface

#### What exists today (grounding)

- Collector contract: an object with `name` and `collect() -> dict` whose keys are `Sample` field names
  (`server/sparkline/agent/collectors/__init__.py:3`). The sampler merges every collector's dict and records a
  per-collector error instead of failing the tick (`server/sparkline/agent/sampler.py:77-84`).
- "Not reported" is already part of the wire contract: the value is `None` in the sample **and** the metric key is
  listed in `NodeInfo.unsupported` as `Unsupported(metric, reason)` with flattened keys such as
  `gpu0.power_limit_w`, `fan`, `cpu.temp` (`server/sparkline/common/schema.py:5-6`, `:24-26`, `:97`).
- `GpuCollector` probes six optional NVML fields once at start-up and records a reason for each that fails
  (`server/sparkline/agent/collectors/gpu.py:135-158`). During ticks, a field that raises `NotSupported` is added
  to a per-GPU `disabled` set and read as `None` from then on (`gpu.py:161-167`).
- `MemoryCollector` takes a `gpu_mem()` callback and treats it as GPU memory **inside system RAM**
  (`memory.py:25-43`, `:66`). It is wired to the sum of NVML per-process memory (`server/sparkline/agent/info.py:73`).
- Throttle reasons travel as the raw NVML bitmask (`GpuSample.throttle_mask`). They are decoded by
  `server/sparkline/common/throttle.py`, which is mirrored in `web/src/lib/throttle.ts`.

Gaps that matter once there is more than one backend (from reading the code):

1. **Unsupported is not exhaustive.** Only the six probed GPU fields and the three thermal keys are ever declared.
   The web looks up `gpu0.power_w` (`web/src/views/node/Summary.tsx:50`, `Gpu.tsx:92`) and `cpu.psi_some`
   (`web/src/views/node/Cpu.tsx:34`), but the agent never emits these keys. A field that turns `NotSupported` at
   run time (`gpu.py:167`) becomes `None` with no reason. NodeCard renders a loading skeleton for
   `value === null && !unsupported` (`web/src/views/overview/NodeCard.tsx:242`). On GB10 this never shows,
   because those fields are supported. On a new backend it would show a permanent skeleton instead of "not
   reported".
2. **The memory model is implicit.** `MemSample.gpu` is "GPU-allocated bytes in system RAM". On a discrete
   card, the NVML per-process sum is VRAM. Subtracting it from system `used` would be wrong. This is the
   README's "memory view assumes CPU and GPU share memory" limitation (`README.md:602`).
3. **Throttle reasons are NVML-shaped.** AMD `gpu_metrics` throttler bits and Apple thermal-pressure levels do
   not map to NVML bit positions.
4. **The host collectors are Linux-only.** CPU, memory, net, storage, thermal and procs read `/proc` and `/sys`
   directly. macOS needs other sources for all of them, not just for the GPU.

#### Proposal (minimal)

**(a) One vocabulary of metric keys, declared by every backend.** Each backend exposes
`caps() -> dict[str, str | None]`, mapping metric key to `None` (supported) or a reason string. The agent
builds `NodeInfo.unsupported` from every non-`None` entry. Keys are the flattened ones that are already in use
(`gpu{i}.util`, `gpu{i}.power_w`, `gpu{i}.power_limit_w`, `gpu{i}.mem_mhz`, `gpu{i}.fan_pct`, `gpu{i}.vram`,
`gpu{i}.shared_mem`, `gpu{i}.throttle`, `gpu{i}.proc_mem`, `gpu{i}.proc_util`, `cpu.temp`, `cpu.psi_some`,
`cpu.freq`, `mem.psi`, `fan`, `system.power_w`, `cpu.power_w`, …). A key that the backend does not mention is
treated as unsupported, with the reason "not reported by <backend>". This rule is what makes the list
exhaustive by construction.

**(b) A `GpuBackend` protocol behind the existing `GpuCollector`.** Today's NVML code becomes `NvmlBackend`
almost unchanged, because it already probes and disables fields.

```python
class GpuBackend(Protocol):
    name: str                                   # "nvml", "amdsmi", "amdgpu-sysfs", "apple-macmon", ...
    def open(self) -> list[GpuInfo]             # raises if this backend can't run here
    def caps(self) -> dict[str, str | None]     # metric key -> None (supported) | reason
    def sample(self) -> list[GpuSample]         # unsupported fields stay None
    def proc_mem(self) -> dict[int, int] | None    # pid -> bytes; None = not reported
    def proc_util(self) -> dict[int, float] | None # pid -> %; None = not reported
```

`GpuCollector.__init__` walks a per-platform chain (the "Recommended backend" sections below). The first
backend whose `open()` succeeds wins. The reasons from backends that failed are kept as one
`Unsupported(metric="gpu.backend", …)` entry, so the UI can say why it fell back. `collect()`, `proc_mem` and
`process_util()` keep their current shapes, so `ProcsCollector` and the console do not change.

**(c) Make the memory model explicit (two fields, no new collector).**

- `GpuInfo.memory: Literal["unified", "dedicated", "carveout"]` and `GpuInfo.vram_total: int | None`.
- `GpuSample.vram_used: int | None`: dedicated VRAM (NVML `GetMemoryInfo`, amdgpu `mem_info_vram_used`, the
  Strix Halo carve-out). `None` on true UMA (GB10, Apple).
- `GpuSample.shared_used: int | None`: GPU memory that lives **in system RAM**. On GB10 this is the NVML
  per-process sum, on AMD it is GTT used, and on Apple it is AGX "In use system memory".
- `MemoryCollector` sums `shared_used` instead of `proc_mem_total`. Discrete NVIDIA then reports
  `shared_used = None`, and system memory is no longer polluted by VRAM. This fixes `README.md:602` without
  touching the memory view's maths.

**(d) Throttle reasons as codes, not bits (optional, needs a decision).** Keep `throttle_mask` for NVML. Add
`GpuSample.throttle: list[str] | None` with codes from the existing `throttle.REASONS` vocabulary (`sw_power_cap`,
`sw_thermal`, `hw_thermal`, …), plus a few new ones only where no existing code fits (for example
`thermal_pressure_moderate` for macOS). Each backend maps its native bits to these codes, and NVML decodes its
mask with `throttle.decode`. The web's `decodeThrottle` would read codes in place of bits. This is the only
proposal that touches the web contract beyond new nullable fields.

**(e) Host collectors per OS, not per vendor.** Keep the Linux `/proc` collectors as they are. On macOS, swap
in psutil-based CPU, memory, net, storage and procs collectors. Thermals and power come from the same helper as
the GPU (see the Apple section). Each declares its caps the same way. For example, macOS declares
`cpu.psi_some` and `mem.psi` as unsupported. It takes per-core frequency from macmon, because psutil's
`cpu_freq()` is static on Apple Silicon, and reads memory pressure from `kern.memorystatus_vm_pressure_level`. AMD and NVIDIA x86 boxes need no host-collector change beyond
what already works on Linux, apart from RAPL/k10temp (see AMD).

**(f) Say *why* a metric is missing.** Sparkline promises "not reported by this hardware". That is only true when
the hardware lacks the metric. Several gaps found here are about access, not hardware: RAPL needs root,
cross-user fdinfo needs `CAP_SYS_PTRACE`, macOS power needs macmon, and a dGPU in runtime suspend returns
`-EPERM`. Add one optional field, `Unsupported.kind: Literal["hardware", "access", "dependency"] = "hardware"`.
The UI can then say "not reported by this hardware" only when that is true, and "needs root" or "install macmon"
otherwise. The default keeps today's behaviour.

**(g) Sentinels are backend rules, not UI rules.** Each backend maps its known "0 means unknown" values to
`None` before they reach the sample:

- NVML: `NumFans == 0`, T.Limit `0`, and field values with `timestamp == 0`.
- amdgpu: `0xFFFF`/`UINT_MAX` in `gpu_metrics`, APU core/skin temperature `0`, and `-EPERM` while suspended.
- macmon: `soc.vm`, CPU/ANE power `0` while the cores are active, and `sys_power == 0`.

The sources for each rule are in the platform tables.

**(h) Chains are per vendor.** A box can carry both an AMD iGPU and an NVIDIA dGPU. Run one chain per vendor
and concatenate the GPUs, offsetting the indexes. Within a chain, the first backend that opens wins:

| Platform | Chain (first that opens wins) |
|---|---|
| Linux, NVIDIA (discrete, datacenter, GB10, Jetson Thor) | `nvml` (+ GPM metrics when `nvmlGpmQueryDeviceSupport` says so) → none |
| Linux, AMD (Radeon, Instinct, Strix Halo) | `amdgpu-sysfs` (hwmon + `gpu_metrics` parser + KFD per-process) → none. `amdsmi` only as an optional add-on for Instinct extras (PVIOL/TVIOL, XGMI, ECC, partitions) when ROCm is installed |
| Linux, Jetson Orin | `tegra-sysfs` (devfreq `load`, INA hwmon rails, thermal zones), unverified without root → `tegrastats` subprocess |
| macOS, Apple Silicon | `apple`: IORegistry via ctypes (util, `"In use system memory"`, per-process GPU time) + `macmon pipe` child (power, clocks, temperatures, fans) → `powermetrics` if the agent runs as root → IORegistry-only, with power, clocks and temperatures declared `kind="dependency"` |

**Capability matrix** (what each backend would declare; sources are in the platform tables):

| Key | `nvml` GB10 | `nvml` discrete | `amdgpu-sysfs` dGPU | `amdgpu-sysfs` Strix Halo | `apple` (+macmon) |
|---|---|---|---|---|---|
| `gpu{i}.util` | yes | yes (not MIG) | yes | yes (0.01 % fix) | yes |
| `gpu{i}.gr_mhz` / `sm_mhz` | yes / yes | yes / yes | sclk / – | sclk / – | residency-weighted / – |
| `gpu{i}.mem_mhz` | – | yes | mclk | – | – |
| `gpu{i}.temp_c` | yes | yes | edge (+junction) | edge | average only |
| `gpu{i}.power_w` | GPU rail | board | socket | whole SoC | estimate |
| `gpu{i}.energy_j` | yes | Volta+ | some firmware | – | (integrated: label as derived) |
| `gpu{i}.power_limit_w` | – | yes | yes | – | – |
| `gpu{i}.fan_pct` | – | yes (boards with fans) | yes (RDNA4 via `gpu_metrics`) | – | – (system fans under `fan`) |
| `gpu{i}.pstate` | yes | yes | – | – | – |
| `gpu{i}.throttle` | mask | mask | `indep_throttle_status` | residency counters | `thermalState` only |
| `gpu{i}.power_capped_pct` | yes | yes | MI300 only | residency (units unverified) | – |
| `gpu{i}.vram` | – | yes | yes | carve-out | – |
| `gpu{i}.shared_mem` | per-process sum | – | GTT used | GTT used | `"In use system memory"` |
| `gpu{i}.proc_mem` | yes | yes | KFD (+fdinfo same uid) | KFD (+fdinfo same uid) | – |
| `gpu{i}.proc_util` | yes | yes (not MIG) | KFD `cu_occupancy` | KFD `cu_occupancy` | GPU time Δ |
| `cpu.power_w` | – | – (RAPL root: `access`) | – (RAPL root: `access`) | `gpu_metrics` v3.0 | yes (macmon) |
| `system.power_w` | – | – | – | `average_sys_power` (v3.0) | `PSTR` (0 on Studio) |
| `cpu.psi_some` / `mem.psi` | yes | yes | yes | yes | – (pressure level instead) |

**(i) What not to build.** No plug-in registry, no dynamic loading and no per-metric classes. A backend is one
module with the five methods above. Fixture-based parsing tests follow the existing pattern ("pure parsing
functions unit-tested on fixtures separate from IO", `collectors/__init__.py:1`). This fits `gpu_metrics` blobs,
`macmon pipe` JSON lines and IORegistry dictionaries, all of which can be captured as fixtures from a real device.

### Open questions and things not verified

Each platform section ends with its own detailed list. The cross-cutting items are below.

**Decisions for the maintainer (not research questions).**

- Should throttle reasons travel as vendor-neutral codes (proposal (d))? This is the only proposed change to the
  web contract beyond new nullable fields.
- Should `Unsupported.kind` be added (proposal (f))? Without it, "needs root" and "install macmon" read as "not
  reported by this hardware", which would be untrue.
- Strix Halo and Apple have no hardware energy counter on the readable path. Is energy integrated from sampled
  power acceptable under "show only what the hardware reports" if it is labelled as derived? Or should energy and
  cost be declared not reported there?
- macOS: should the macmon binary be required (Homebrew) or bundled (MIT, under 1 MB)? It needs a version floor
  of 0.9.0 or later for macOS 27, and macmon must ship new CLPC tables for each firmware.
- AMD: should cross-user fdinfo be opt-in through `AmbientCapabilities=CAP_SYS_PTRACE`? Without it, KFD covers
  ROCm processes but not graphics or Vulkan clients run by other users.
- Multi-GPU: the agent collects every GPU, but the UI reads `gpu0.*` in about 18 web files (grep of
  `web/src`). Showing a second GPU is a UI project, not a collector one.

**Needs a probe on real hardware.** Do this the way DISCOVERY.md was produced for GB10: capture fixtures, then write
the backend.

- **Mac:**
  - Do IOReport, IORegistry, SMC and HID reads work from a **non-root LaunchDaemon with no GUI session**? Every
    tool surveyed runs inside a login session.
  - How often does `PerformanceStatistics` refresh?
  - Does `"In use system memory"` cover MLX wired buffers?
  - What is the default of `iogpu.wired_limit_mb`, and can it be read without privilege?
  - Is GPU power also gated on macOS 27?
  - Does RDMA traffic show up in the `enN` counters?
- **Strix Halo:**
  - Units of the `gpu_metrics` v3.0 temperature and throttle-residency fields.
  - Whether k10temp exposes any Tccd sensor beyond Tctl.
  - Whether `gtt_used` actually tracks a llama.cpp or vLLM ROCm run, as inferred from the kernel code.
  - Whether ROCm buffers appear in render-node fdinfo.
- **GeForce RTX 30/40/50:** which of the NVML APIs documented only for "fully supported" devices actually work
  (power limit, memory clock, PCIe throughput, energy, process utilisation).
- **Hopper and later:** whether NVML GPM sampling needs admin rights when `NVreg_RestrictProfilingToAdminUsers=1`.
- **Jetson Orin:** whether devfreq `load` and the INA hwmon rails are readable without root. Whether JetPack 7.2
  moves Orin to the driver that provides NVML.

**Source gaps.**

- Apple no longer hosts its man pages (404). `powermetrics(1)`, `launchd.plist(5)`, `vm_stat(1)`, `meminfo(1)`
  and `memory_pressure(1)` are cited from the keith.github.io mirror of the macOS/Xcode man pages.
- The macOS 27 energy gating is documented only by macmon and mactop, not by Apple.
- The GitHub issue search on ROCm/amdsmi for APU and gfx1151 reports hit the rate limit and was not completed.
- The PyPI `amdsmi` (7.0.2) and `psutil` (7.2.2) releases lag the docs. The docs describe a self-contained amdsmi
  wheel and psutil 8.0's Apple Silicon `cpu_freq` fix.
- The Jetson Orin "no NVML" statement comes from an NVIDIA forum reply, not from formal documentation.

---

## Part B: Codebase audit: portability seams and optimisations

> Full report. `web-findings.md` below means [Part B.2](#part-b2-web-audit). The `scratch/prof/*` scripts and outputs it cites lived in a throwaway directory and are not kept in the repo; each row names the command. Original title: "Sparkline audit: portability seams and optimisations".

Date: 2026-10-30. Code: `HEAD e416a15` plus the owner's uncommitted changes to alerts, schema, store and web
alerts (13 modified files; line numbers below are from the working tree). Machine: spark1 (GB10, kernel
7.0.0-1019-nvidia), running the live agent and console plus other measured workloads.

Server paths are relative to `server/sparkline/`. Web paths are relative to `web/src/`. "Scratch" means
`<scratch>`.

Method. I read the agent, common, console, bench, deploy and installer code. A sub-agent audited `web/` and
wrote `scratch/web-audit/web-findings.md`, which has the full 84-site `gpu0` list. I spot-checked its main claims;
this file carries the parts that matter. Everything I measured ran from scratch scripts that import `sparkline`
from `server/.venv`, with `PYTHONDONTWRITEBYTECODE=1`. Pytest ran with `-p no:cacheprovider`. The web build went to
an `outDir` in scratch.

A demo console ran on 127.0.0.1:9711, with an empty config and its data dir in scratch, and was stopped
afterwards. No repo file was written (`git status` shows the same 13 modified files). Docker, `/opt/sparkline` and
ports 9700/9750/8000 were not touched. I read only `/proc/<pid>/stat` and `systemctl show` for the live
services.

---

### Executive summary

1. **The biggest everyday cost is the agent's history store.** For every history request, `Store.query` parses
   the whole JSON row of every bucket in the range, whatever keys were asked for (`agent/store.py:182-187`).
   - A 7-day chart with 2 keys takes **662-752 ms**, and the agent's peak memory rises by **314 MiB**.
   - With SQLite's own JSON extraction it takes **83 ms** and adds **9 MiB**.
   - The web sends one request per chart, so a 7-day GPU tab with 6 requests takes **4.05 s** on a single store
     thread.
   - A monitor-only agent (MemoryHigh=384M, MemoryMax=512M) runs at about 146 MB. One 7-day view takes it past
     MemoryHigh.
2. **On macOS the agent does not start.** Collector constructors read `/proc` and `/sys` without fault isolation
   (`agent/info.py:70-79`, `agent/main.py:74`). AMD GPUs are reported as one unsupported "gpu" entry. Discrete NVIDIA
   cards are collected for every GPU, but the memory model subtracts VRAM allocations from system RAM, VRAM itself is
   never sampled, and the web reads `gpu0` in 84 places.
3. **The "not reported" mechanism (`NodeInfo.unsupported`: key or prefix plus reason) is sound per metric.** Two
   things are missing:
   - a notion of whole features (RDMA, throttle reasons, per-process GPU memory, fans, system power), and
   - collection for metrics that are probed as supported but never sampled (VRAM, fan, power limit on the
     Thermals tab).

   The minimal seam is a GPU-backend protocol and a host-backend split in the agent. The schema needs only
   additive changes (vendor, VRAM, memory model, features, aggregate GPU keys).
4. **The agent meets the <1% CPU target easily.** The live agent uses 0.85% of one core (0.04% of the machine).
   Collector wall time is dominated by device-backed sysfs reads (NVMe and mlx5 hwmon, RDMA state), not by CPU.
5. **A correctness bug to fix while you're there.** Per-core "MHz" reads `scaling_cur_freq`, which is constant on
   GB10. 20 of the 111 stored keys are therefore constants. DISCOVERY.md already names the right file.

---

### Part 1: Portability seams

Key: **(a)** macOS / Apple Silicon. **(b)** AMD GPU or APU (Linux, no NVML). **(c)** discrete or multi-GPU NVIDIA,
often on x86.

#### 1.0 What breaks first on each platform

- **(a) The agent exits at start-up.**
  - `Collectors.__init__` builds every collector unguarded (`agent/info.py:70-79`, called at `agent/main.py:74`).
    `NetCollector` lists `/sys/class/net` (`agent/collectors/net.py:173`), `MemoryCollector` reads `/proc/meminfo`
    (`memory.py:69`) and `StorageCollector` reads `/proc/diskstats` (`storage.py:69`). Each raises
    `FileNotFoundError`. Only `collect()` is fault-isolated (`agent/sampler.py:80-85`).
  - Before that, `bind = "auto"` needs `/proc/net/route` (`common/netutil.py:35-51`). It retries for 120 s and then
    exits with status 2 (`netutil.py:66-78`).
  - The installer refuses non-Linux (`deploy/install.sh:230`) and requires systemd (`install.sh:258-259`).
- **(b) The agent runs, but the GPU is blank.**
  - Without NVML the GPU collector adds one entry, `Unsupported(metric="gpu")` (`agent/collectors/gpu.py:85-92`),
    so every GPU panel says "not reported".
  - amdgpu's hwmon sensors become generic `other` sensors (`thermal.py:66-68`). Its `power1_input` sets
    `has_power` (`thermal.py:95`), which suppresses the "system power not exposed" entry (`thermal.py:140-146`),
    yet nothing collects that power.
- **(c) The data is collected for every GPU, but it is modelled and shown as one unified-memory GPU.**
  - The good part: `gpu.py:98` and `gpu.py:172-217` loop over every NVML device, and `common/metrics.py:32-41`
    flattens `gpu{i}.*`.
  - The memory breakdown subtracts all per-process GPU memory from host `used` (`memory.py:39`).
  - VRAM is only probed (`gpu.py:139`), never sampled.
  - The web reads GPU 0 in 84 places.

#### 1.1 Agent (`agent/`)

| file:line | assumption | a | b | c |
|---|---|:-:|:-:|:-:|
| `info.py:72` | GPU backend is hard-wired: `self.gpu = GpuCollector()` (NVML only) | x | x | |
| `info.py:70-79`, `main.py:74` | collector constructors not fault-isolated: one missing `/proc`/`/sys` path kills the agent | x | | |
| `info.py:102` | `NodeInfo.unsupported` is built only from the GPU and thermal collectors; CPU, memory, net and storage never declare gaps (PSI, RDMA, busy %) | x | x | x |
| `info.py:52` | benchmark image presence tested as `nvcr.io/nvidia/pytorch:*`; `info.py:63` nvcc via `/usr/local/cuda*` | x | x | |
| `info.py:32-40` | OS name from `/etc/os-release` (falls back to `platform.system()`, fine) | (x) | | |
| `collectors/gpu.py:76-79, 85-92` | NVML or nothing; no other vendor path | x | x | |
| `collectors/gpu.py:135-158` | `fb_memory`, `fan_pct`, `mem_mhz`, `ecc`, `pcie_bps` are **probed only**. When supported (discrete cards) they are neither sampled nor listed as unsupported: a silent gap | | | x |
| `collectors/gpu.py:153` | FB-memory reason text says "unified memory is reported under Memory instead" for any GPU that fails the probe | | | x |
| `collectors/gpu.py:210-217` | per-process GPU memory summed **across GPUs** into one pid→bytes map; no GPU index | | | x |
| `collectors/gpu.py:26-36` | `ARCH` map is NVIDIA-only (Kepler…Blackwell) | x | x | |
| `collectors/memory.py:1, 39` | "Unified memory": the breakdown allocates `gpu` first out of host `used` (= MemTotal − MemAvailable). On discrete cards VRAM is not host RAM, so `mem.gpu` is clamped into `used` and squeezes out `anon`/`shmem`/`kernel` | | (APU ok) | x |
| `collectors/memory.py:69, 73` | `/proc/meminfo`, `/proc/pressure/memory` | x | | |
| `collectors/cpu.py:89, 125` | core names come only from Arm MIDR (implementer 0x41). On x86 every core is "Arm core" | | x | x |
| `collectors/cpu.py:99-108` | perf/eff split = "cores at the top `cpuinfo_max_freq`". Intel ITMT "favoured" cores and amd-pstate preferred cores report higher per-core maxima, so a homogeneous x86 CPU is likely to be split into 1-2 "performance" cores and N "efficiency" cores (not run on x86). Better sources: `cpu_capacity` (arm64), `/sys/devices/cpu_core` and `/sys/devices/cpu_atom` (Intel hybrid), sysctl `hw.perflevel*` (macOS) | (sysctl) | x | x |
| `collectors/cpu.py:154` | per-core MHz reads `scaling_cur_freq`, the *requested* clock on GB10 (see §2, finding 5) | | | |
| `collectors/cpu.py:142-169` | `/sys/devices/system/cpu`, `/proc/stat`, `/proc/loadavg`, `/proc/pressure/cpu` | x | | |
| `collectors/net.py:173, 237, 250` | `/sys/class/net`, `/proc/net/dev`, operstate | x | | |
| `collectors/net.py:88, 92, 101` | any RDMA-backed netdev is labelled "ConnectX-7 rail A/B" or "ConnectX-7 port (no cable)" (Intel E810, Broadcom or ConnectX-6 included) | | x | x |
| `collectors/net.py:211, 254, 312` | RDMA port fixed at `ports/1` | | | x |
| `collectors/net.py:49, 78` | virtual and Wi-Fi detection by Linux name prefixes (`docker`, `veth`, `wl`); macOS uses `en0`, `utun*`, `awdl0`, `bridge*` | x | | |
| `collectors/storage.py:13-14` | whole disk = `nvme\d+n\d+`, `sd*` or `vd*`; filesystems ext4/xfs/btrfs/f2fs/zfs. Misses apfs, md, dm-*, mmcblk | x | | (x) |
| `collectors/storage.py:69, 77, 83-92` | `/proc/diskstats`, `/proc/self/mounts`, `/sys/block` | x | | |
| `collectors/thermal.py:52-68` | sensor naming knows only `acpitz`, `mlx5` ("ConnectX-7 ASIC"), `nvme` and Wi-Fi. `amdgpu`, `k10temp`, `coretemp` and `nvidia`… land in group "other" with raw chip names | | x | x |
| `collectors/thermal.py:94-95, 129-147` | fans and power are only probed for existence, to decide whether to list "fan" or "system.power_w" as unsupported. **Neither is ever collected.** On this kernel `hwmon0`/`hwmon1` (`acpi_fan`) now expose `fan1_input` (2028 RPM), so the "fan" entry has disappeared but no fan data exists (DISCOVERY.md was probed on 6.17) | x | x | x |
| `collectors/thermal.py:125-136` | per-core CPU temperature detected only from labels `core N` (Intel coretemp); AMD `Tctl`/`Tccd` are not | | x | x |
| `collectors/procs.py:132-145, 166, 181, 218` | `/proc/<pid>/{stat,cgroup,cmdline}`; container ids from cgroup v2 paths | x | | |
| `ethtool.py:14-89` | SIOCETHTOOL ioctl (Linux); only built for RDMA interconnects | x | | |
| `sampler.py:29-44, 86-91` | when mem/cpu fail, a placeholder of zeros (or the last good reading) is sent. `flatten` then writes `mem.available = 0` into the rollups and alerts, so with a dead memory collector `mem_available_low` would fire. The schema requires these fields, so there is no honest "missing" value | x | | |
| `common/netutil.py:35-51` | default route from `/proc/net/route` (agent **and** console `bind="auto"`) | x | | |

#### 1.2 Wire schema and metrics (`common/`)

| file:line | assumption | a | b | c |
|---|---|:-:|:-:|:-:|
| `schema.py:37-48` `GpuInfo` | no vendor, no VRAM total, no memory model; `power_limit_w` comment "None on GB10" | x | x | x |
| `schema.py:86-88` `NodeInfo.driver/cuda/nvml` | NVIDIA versions only (no ROCm, Metal or macOS) | x | x | |
| `schema.py:108-120` `GpuSample` | no `mem_used`, `fan_pct` or `mem_mhz`; `throttle_mask` is the NVML clocks-event bitmask (`common/throttle.py:1-20`) | x | x | x |
| `schema.py:123-137` `MemSample` | `anon`, `cache`, `shmem`, `kernel` and `other` are required `int`, all Linux `/proc/meminfo` concepts. A Mac would have to send 0, which breaks the "never zero" rule. One `gpu` total for the node | x | | x |
| `schema.py:164-170` `DiskSample.busy_pct` | required float; macOS psutil has no busy time | x | | |
| `schema.py:187-197` `ProcSample.gpu_mem` | one number per pid, no GPU index | | | x |
| `metrics.py:32-41` | `gpu{i}.*` per GPU (good); no node-level aggregate (`gpu.util` mean, `gpu.power_w` sum, `gpu.temp_c` max), so every consumer picks `gpu0` | | | x |
| `metrics.py:43-49` | `mem.used_pct` relative to host RAM only | | | x |

#### 1.3 Console (`console/`)

The console is vendor-neutral apart from these points. It validates and forwards `Sample`s
(`nodes.py:316-325`, `cluster.py:111-120`).

| file:line | assumption | a | b | c |
|---|---|:-:|:-:|:-:|
| `alerts.py:26-53` | default rules watch `gpu0.temp_c` and `gpu0.throttle_mask` only. Threshold rules already accept globs via `fnmatch` (`alerts.py:207`), so `gpu*.temp_c` would work today | | | x |
| `alerts.py:218-224` | throttle rules read one exact key (no glob) and NVML bit semantics | x | x | x |
| `alerts.py:170-171` (uncommitted) | `gpu_share_pct` = GPU process memory / host `mem.used` ("unified memory … the Macs") is wrong for discrete VRAM | | | x |
| `alerts.py:65-73` | `link_down` and `nvme_temp_high` (`temp.nvme.composite`) defaults; harmless where absent | | | |

#### 1.4 Benchmarks (`agent/bench/`, `bench/payloads/`)

| file:line | assumption | a | b | c |
|---|---|:-:|:-:|:-:|
| `agent/bench/runner.py:240-244` | `--gpus all` (NVIDIA Container Toolkit), `--device /dev/infiniband`. AMD needs `--device /dev/kfd --device /dev/dri`; macOS has no GPU in Docker | x | x | |
| `bench/payloads/gpu_matmul.py:126`, `mem_bw.py:132`, `thermal_soak.py:39` | `torch.cuda` device 0; with `--gpus all` only GPU 0 is benchmarked, and nothing selects or labels the index | x | x | x |
| `agent/bench/probes.py:141-146` | "No NVIDIA GPU detected" when NVML finds none | x | x | |
| `agent/bench/probes.py:73` | RDMA rails found by **display label** `startswith("ConnectX-7 rail ")`. Renaming the label breaks the RDMA/NCCL benchmarks: a seam coupled to UI text | | | x |
| `agent/bench/probes.py:93-102` | CPU cap from cgroup v2 `cpu.max` | x | | |
| `agent/bench/jobs.py:496-521` | thermal soak records `gpu0.*` only | | | x |
| `agent/bench/metadata.py:56, 66` | run metadata from `s.gpu[0]` and `info.gpus[0]` | | | x |
| `agent/bench/specs.py:97-101, 307-310, 499-507` | "ConnectX-7 rails", GB10 rate constants for estimates, "shared LPDDR5X" wording | x | x | x |

#### 1.5 Install and deploy

| file:line | assumption | a | b | c |
|---|---|:-:|:-:|:-:|
| `deploy/install.sh:230-235` | Linux only; aarch64 or x86_64 | x | | |
| `deploy/install.sh:250-253` | driver check via `nvidia-smi` (warning only) | | x | |
| `deploy/install.sh:265-301` | device groups only for `/dev/nvidia*` and `/dev/infiniband/*` (AMD needs `render`/`video` for `/dev/kfd` and `/dev/dri`) | | x | |
| `deploy/install.sh:258-259, 516-522` | systemd units (macOS would need a launchd plist) | x | | |
| `deploy/systemd/sparkline-agent.service:79-80` | `MemoryHigh=384M`, `MemoryMax=512M` on monitor-only installs (see §2, finding 1) | | | |
| `deploy/install-cluster.sh:49-57` | peers from `/sys/class/infiniband/*/device/net/*`; two-node layout | x | | |

#### 1.6 Web (`web/src/`), the highest-impact sites

Full tables: `scratch/web-audit/web-findings.md` §1. I re-read the bugs marked "verified".

- **GPU 0 only (c).** `gpu0`, `gpus[0]` or `gpu[0]` occurs 84 times in 21 files. Only `lib/metrics.ts:18-28` and
  `views/node/partsC/thermal.ts:37-45` iterate GPUs. Affected: node selectors `views/node/parts/selectors.ts:4-9`,
  the whole GPU tab `views/node/Gpu.tsx:29-39, 202-232`, cluster totals and hero `views/overview/Totals.tsx:29-30`,
  `Hero.tsx:37-38`, `Wall.tsx:93-94`, and the status pill `store/attention.ts:19-21, 51`. GPU 3 at its slowdown
  temperature never raises the pill.
- **Unified memory (c, discrete b).** The GPU segment is carved out of system `used`: `views/node/parts/memory.ts:43-70`,
  `views/overview/model.ts:262-284`, `views/node/Memory.tsx:22-29`. Process "Total" = `rss + gpu_mem`
  (`views/node/parts/ProcTable.tsx:71-74`).
- **Bug, verified.** `views/node/Gpu.tsx:170`: when `throttle_mask` is null, "Clock limits" shows an `aria-busy`
  skeleton forever. Every Mac or AMD node would hit this.
- **Bug, verified.** `views/node/partsC/Power.tsx:56, 72-75`: the Thermals tab always renders "Power limit" as
  unsupported, falling back to the text "GB10 does not report…", even when `power_limit_w` is set.
- **ConnectX-7 wording (a, b, c).** The card always shows a "ConnectX-7" row (`views/overview/NodeCard.tsx:364-416`).
  "Includes RDMA traffic" is shown regardless of `counter_source` (`views/node/Network.tsx:43-44`).
- **Homogeneous CPUs (b, c).** The Summary CPU chart plots only `cpu.perf_util` and `cpu.eff_util`
  (`views/node/Summary.tsx:18-21`). On a homogeneous CPU, where every core is "unknown" (`agent/collectors/cpu.py:108`),
  the chart is blank.
- **Key cap (c, big boxes).** `store/live.ts:11` sets `MAX_KEYS_PER_NODE = 512`. The sub-agent measured that a
  256-thread, 8-GPU box flattens 687 keys and silently drops every `net.*`, `fs.*` and `temp.*` key.
- **Hard-coded "not reported".** Fans are always unsupported (`views/node/Thermals.tsx:88`). The PSI reason
  "/proc/pressure…" is hard-coded (`views/node/Memory.tsx:35`). System power always says "only the GPU rail (NVML)"
  (`views/node/partsC/Power.tsx:102`).

#### 1.7 How "not reported" is represented today, and whether it extends

**Contract.** The `schema.py:5-6` docstring says an unsupported metric is `None` in the sample **and** listed in
`NodeInfo.unsupported` as `Unsupported{metric: key or prefix, reason}` (`schema.py:24-26`).

- **Agent.** The list is computed once at start-up (`info.py:84-106`). Only the GPU collector (per GPU, with prefix
  `gpu{i}.`, `gpu.py:135-158`; or `"gpu"` as a whole when NVML is missing) and the thermal collector (`cpu.temp`,
  `fan`, `system.power_w`, `thermal.py:129-147`) contribute.
- **Flatten and rollups.** `flatten` drops `None` values (`metrics.py:28-30`), so missing metrics have no history
  rows and no alert evaluations (`alerts.py:211-212`: "metric absent this tick: keep state").
- **Web.** Ingest turns them into `NaN`/`null` (`lib/metrics.ts:2, 14-16`). `unsupportedReason(info, key)` matches
  an exact key or a prefix (`charts/TimeSeriesChart.tsx:104-108`); a second, exact-only copy lives in
  `views/wall/WallTile.tsx:20`. `design/components/Unsupported.tsx` renders the reason.
  - Neither `LiveStat` derives the reason from its metric (`views/node/parts/LiveStat.tsx:21-22`), so many call
    sites skip it.
  - A null metric that isn't listed draws a **blank chart** instead of "No data in this range"
    (`TimeSeriesChart.tsx:415, 502`).

**Does it extend?**

- **(i) Per-platform capability sets.** Per metric, yes: a backend only has to list its gaps, and the prefix rule
  covers whole groups (`gpu1.`, `fan`). Four things are missing:
  - **No feature level.** RDMA, throttle reasons, per-process GPU memory and util, PSI, fans and system power are
    each handled by ad-hoc web code (§1.6) rather than one `features` lookup.
  - **Required fields force fake zeros.** `MemSample` (`schema.py:123-137`), `DiskSample.busy_pct` and the
    sampler placeholders (`sampler.py:29-44`) cannot say "missing".
  - **Supported but uncollected metrics appear nowhere.** `gpu.py:135-158` and `thermal.py:94-95` drop them
    silently.
  - **Capabilities are fixed at start-up.** That is acceptable: a hot-plugged GPU restarts the agent anyway.
- **(ii) N GPUs.** The server side is already N-ready: per-index samples, per-index keys, per-index unsupported
  prefixes. The gaps are elsewhere:
  - the web reads `gpu0` in 84 places;
  - `unsupportedReason` has no `gpu*` wildcard;
  - alerts default to `gpu0` (`alerts.py:26-53`);
  - the memory and process schema have no per-GPU VRAM or index.

#### 1.8 Minimal seam (interfaces and schema), and the files that change

The aim is to add backends without rewriting the app. Every schema change below is additive: new fields are
optional with defaults, so `SCHEMA_VERSION` (`schema.py:16`) can stay 1, as it did for `live`/`detail`. The one
semantic change, making the Linux-only memory fields nullable, needs the web to handle `null`.

**1. Agent collector protocol** (`agent/collectors/__init__.py`). Formalise what the sampler already
duck-types (`sampler.py:80-85`) as `Collector(Protocol)`:
- `name: str`
- `collect() -> dict`
- `unsupported() -> list[Unsupported]`
- `features() -> dict[str, bool]`

`info.py:68-106` then merges `unsupported`/`features` from **every** collector and wraps each constructor in
`try/except`, turning a failure into `Unsupported(metric=<collector prefix>, reason=...)` instead of a crash.

**2. GPU backend protocol.** Split `collectors/gpu.py` into `collectors/gpu/` with `nvml.py` (today's code) and new
`amdgpu.py` and `apple.py`, selected in `info.py:72` by probing in order: NVML, then `/sys/class/drm/card*/device`
with `gpu_busy_percent`, then `sys.platform == "darwin"`. The interface is what `GpuCollector` already offers:
- `gpus: list[GpuInfo]`
- `collect() -> {"gpu": list[GpuSample]}`
- `proc_mem: dict[pid, int]`, `proc_mem_total: int | None`
- `process_util() -> dict[pid, float]`
- `unsupported: list[Unsupported]`
- `versions: dict[str, str]`

Data sources per vendor, not verified on that hardware:
- **amdgpu sysfs:** `gpu_busy_percent`, `mem_info_vram_{total,used}`, `mem_info_gtt_used`, and hwmon `temp*_input`,
  `power1_average`/`power1_input` and `freq1_input`. Per-process GPU memory from DRM fdinfo
  (`/proc/<pid>/fdinfo`, `drm-memory-vram`).
- **Apple:** an unprivileged IOReport reader (as `macmon` does). `powermetrics` needs root.

**3. Host backends.** Keep the Linux collectors as they are. Add a `collectors/darwin.py` that fills `CpuSample`,
`MemSample`, `NetSample` and `DiskSample` from psutil and sysctl, and lists the Linux-only metrics (PSI, busy %,
`anon`/`shmem`/`kernel`) as unsupported. `common/netutil.default_route_iface` gets a non-`/proc` fallback
(psutil plus `route -n get default`) or simply requires an explicit `bind` on macOS.

**4. Schema** (`common/schema.py`, mirrored in `web/src/lib/types.ts`). All additions are optional with defaults:
- `GpuInfo`:
  - `vendor: Literal["nvidia","amd","apple","intel"]`
  - `mem_total: int | None` (VRAM; `None` = unified)
  - `power_scope: Literal["gpu","board","package"]` (what `power_w` measures; "GPU rail" today)
- `NodeInfo`:
  - `platform: Literal["linux","darwin"]`
  - `memory_model: Literal["unified","discrete","mixed"]` (an APU with VRAM carve-out plus GTT is "mixed")
  - `features: dict[str, bool]` (`rdma`, `throttle_reasons`, `proc_gpu_mem`, `proc_gpu_util`, `psi`, `fans`,
    `system_power`, `energy_counter`, `core_types`)
  - `versions: dict[str, str]` alongside the existing `driver/cuda/nvml`
- `GpuSample`:
  - `mem_used: int | None`
  - `fan_pct: float | None`
  - `throttle: list[str] | None`: vendor-neutral reason codes decoded on the agent with `common/throttle.py`, so
    the web stops decoding NVML bits; `throttle_mask` stays for NVIDIA
- `ProcSample`: `gpu_index: int | None`, or `gpu_mem_by_index: dict[int, int]`.
- `MemSample.anon/cache/shmem/kernel/other` and `DiskSample.busy_pct` become `int | None` / `float | None`.

**5. Flatten** (`common/metrics.py:32-41`, and `web/src/lib/metrics.ts` in lockstep through
`src/test/fixtures/flatten.expected.json`):
- `gpu{i}.mem_used` and `gpu{i}.fan_pct`
- **node aggregates:** `gpu.util` (mean), `gpu.power_w` (sum), `gpu.temp_c` (max), `gpu.mem_used` (sum)

The overview, wall, status pill and default alerts switch to the aggregates, and history stores them.

**6. Memory** (`collectors/memory.py:25-60`). With `memory_model == "discrete"`, `MemSample.gpu` is not
subtracted from host `used`; VRAM lives in `gpu{i}.mem_used`.

**7. Network labels** (`collectors/net.py:83-101`). Emit a generic label ("Interconnect A") plus
`NetIfInfo.nic_model` (from the PCI id or driver: mlx5 with a ConnectX-7 device id gives "ConnectX-7").
`agent/bench/probes.py:73` keys on `role == "interconnect"` and the sorted order, not on label text.

**8. Console** (`console/alerts.py:26-53, 218-224`). Default rules use `gpu*.temp_c`, and throttle rules accept a
glob as threshold rules already do. Fix `gpu_share_pct` for the discrete model (`alerts.py:171`).

**9. Benchmarks.**
- `runner.py:229-249` takes a GPU-access strategy per vendor (`--gpus device=N` or `all`; ROCm
  `--device /dev/kfd --device /dev/dri`; a host payload with MPS on macOS).
- A `gpu_index` param in `specs.py`.
- `metadata.py:50-84` and `jobs.py:496-521` use that index.
- `probes.py:141-146` checks `info.gpus` by vendor.

**10. Web**, following `web-findings.md` §3:
- one `lib/capabilities.ts` helper with feature lookup and a `gpu*` wildcard;
- per-GPU selectors and a `GpuSection` per `info.gpus`;
- aggregate keys for node-level summaries;
- a `memoryModel()` branch ("System memory" plus per-GPU VRAM bars);
- an 8-colour series palette;
- label clean-ups;
- a `MAX_KEYS_PER_NODE` cap that scales with `NodeInfo`;
- the two bugs above.

**Files that change.**
- **Server:** `common/schema.py`, `common/metrics.py`, `common/throttle.py`, `common/netutil.py`, `agent/info.py`,
  `agent/collectors/__init__.py`, `agent/collectors/gpu.py` (split), new `agent/collectors/gpu/{amdgpu,apple}.py`,
  new `agent/collectors/darwin.py`, `agent/collectors/{memory,cpu,net,thermal}.py`, `agent/bench/{runner,probes,
  metadata,jobs,specs}.py`, `console/alerts.py`.
- **Install:** `deploy/install.sh` (a launchd path, or "run from venv" docs for macOS; AMD device groups).
- **Web:** `lib/types.ts`, `lib/metrics.ts`, `charts/TimeSeriesChart.tsx` (move `unsupportedReason` out),
  `views/node/*`, `views/overview/*`, `views/wall/*`, `store/attention.ts`, `store/live.ts`, `views/alerts/rules.ts`.
- **Demo:** `console/demo.py`, so a simulated Mac, AMD or 4-GPU node exercises these paths in CI.

---

### Part 2: Optimisations, ranked by everyday impact

#### 2.0 Footprint baseline (measured)

| what | result | how |
|---|---|---|
| Live agent CPU | **0.85% of one core** (0.04% of the 20-core machine) over 61 s; RSS 146 MB | `/proc/33914/stat` utime+stime delta over 61 s; `/proc/<pid>/status` |
| Live console CPU | 0.28% of one core; RSS 151 MB | same, pid 34817 |
| All collectors + `model_dump_json` + `flatten` + 2 rollups, in-process at 1 Hz for 60 s | **0.6% of one core**; ~6.0 ms CPU per tick | `scratch/prof/collectors_prof.py` (results in `collectors_result.json` and `collectors_cprofile.txt`) |
| Per-collector CPU per tick (mean / p95) | procs 2.37 / 11.66 ms (604 pids, every 5 s); net 1.46 / 4.18; gpu 0.82 / 4.23; thermal 0.53 / 0.77; cpu 0.32; memory 0.14; storage 0.14. `nvmlDeviceGetProcessUtilization` costs 5.8 ms per call (every 5 s) | same |
| Per-collector **wall** per tick | **thermal 19.2 ms, net 10.5 ms**, procs 2.4, gpu 0.8 (tick ≈ 34 ms wall, ≈ 6 ms CPU) | same |
| Sample size | 2.6 kB JSON (6.3 kB with procs); 111-113 flattened keys | same |

The <1% CPU target is met with a wide margin. What matters day to day is history-query latency and memory, and
API payload sizes.

#### 2.1 Ranked findings

| # | finding | file:line | evidence (measured unless marked) | expected gain | effort |
|---|---|---|---|---|---|
| 1 | **History queries parse every full row in the range, whatever the keys** | `agent/store.py:182-187`; called from `agent/sampler.py:227`; one store thread `sampler.py:71` | Synthetic DB of this machine's real 111-key buckets. 7 d / 2 keys: **662-752 ms, peak RSS +314 MiB**. 24 h / 2 keys: 90 ms, +46 MiB. 6 concurrent 7 d requests (the GPU tab): **4.05 s**. Raw SQL: `SELECT data` + `json.loads` 673 ms vs `data->'$."key"'` for 2 keys **54 ms**. Prototype `Store.query` with `json_extract`: **83 ms, +9 MiB** | 7 d chart 8× faster, 35× less memory. A monitor-only agent (`MemoryHigh=384M`/`MemoryMax=512M`, `sparkline-agent.service:79-80`) at 146 MB no longer crosses MemoryHigh, and stays clear of an OOM kill, when someone opens 7 d. Under `CPUQuota=50%` the CPU saving doubles as wall time | **S**: `Store.query(res, t0, t1, keys)` builds `SELECT ts, data->'$."k"' …`; keys validated against `^[A-Za-z0-9_.:-]+$`; full parse only when `keys is None` |
| 2 | **One history request per chart** (web), each a separate scan on the single store thread | `web/src/store/history.ts:30-46` (dedupes only identical key sets); call sites in `web-findings.md` §5.1 | GPU tab 6 requests, Thermals ~7 (sensor keys fetched twice), Network 2 per interface, Overview 2 per node; refresh timers per chart (`TimeSeriesChart.tsx:515`) fire in bursts | Requests per tab drop to 1 (6→1 on GPU). With #1, a 7 d GPU tab goes from 4.05 s to well under 0.5 s (estimate) | **M**: coalesce `load()` calls made in the same tick for one (node, range) into a union request; serve subsets from the cache |
| 3 | **Console history proxy re-encodes with `jsonable_encoder`** | `console/app.py:368` (`response_model=None`, commented "no 2nd pass") → FastAPI `serialize_response` falls back to `jsonable_encoder` (`fastapi/routing.py:347-348`) | Encode on the event loop: 24 h / 20 keys (197 KiB) **12.3 ms**, 7 d / all keys (1.3 MiB) **84 ms**; pydantic dump 3.6 / 24.4 ms; plus parse and validate 1.5 / 10.8 ms | 13-95 ms less event-loop blocking per large history request, which also delays live WS fan-out | **S**: `HistoryResponse.model_validate_json(r.content)` for the check, then `Response(r.content, media_type="application/json")` |
| 4 | **API JSON is never compressed** (only static files are) | `console/app.py:565-586` (`_static_file` gzip); no middleware for `/api/*` | `/api/v1/live` (called with no keys on connect, per node): 482 KiB at 588 samples → **~740 KiB per node at 900**, gzip 110 KiB (4.4×). 3 nodes ≈ 2.2 MiB per page load or reconnect | ~1.7 MiB less per load for 3 nodes; history responses compress the same way. Matters over Tailscale or Wi-Fi | **S**: Starlette `GZipMiddleware(minimum_size=2048, compresslevel=5)`, or gzip in the two handlers |
| 5 | **Per-core MHz reads the requested clock** (correctness; also wasted storage) | `agent/collectors/cpu.py:154` (`scaling_cur_freq`) vs DISCOVERY.md:72-73 | Now: cpu5 `scaling_cur_freq` 3900000 vs `cpuinfo_avg_freq` 3854296; cpu15 3900000 vs 3733259. Dev history rows: all 20 `cpu.core*.mhz` have min = max = 2808/3900. 20 of 111 rollup keys (18%) are constants, shown in `views/node/partsB/CoreGrid.tsx:72` and bench telemetry `views/bench/RunTelemetry.tsx:41` | Real clocks on GB10; 18% fewer non-information keys per row, tick and history | **S**: prefer `cpufreq/cpuinfo_avg_freq`, fall back to `scaling_cur_freq`. EAGAIN on an idle core needs a decision: carry None, or the last value |
| 6 | **Device-backed sysfs reads every tick** | `agent/collectors/thermal.py:149-159` (NVMe ×3, mlx5 ×4 every tick); `agent/collectors/net.py:254-257` (RDMA `state`/`rate` every tick, also for the uncabled f0 ports) | Read latency (`scratch/prof/sysfs_latency.py`): NVMe hwmon temps **10.0-10.2 ms** each (an NVMe admin command per read); RDMA `state` 0.8-1.5 ms, `rate` 0.6-1.1 ms; mlx5 hwmon 0.29-0.46 ms ×4 (same sensor, `thermal.py:31-32`). Net 10.5 ms and thermal 19.2 ms of the ~34 ms wall tick; CPU only ~0.5 ms | Tick wall time down by ~25 ms; ~3 NVMe admin commands/s and ~10 NIC firmware queries/s removed. CPU saving small (~0.4 ms/tick) | **S**: NVMe temps on the 10 s slow cadence (`net.py:35` pattern); read one mlx5 function per chip; RDMA `state`/`rate` on the slow path or when operstate changes |
| 7 | **Console ring keeps pydantic `Sample` objects** | `console/nodes.py:177` | tracemalloc, 900 samples (1 Hz × 15 min, procs every 5th): **21.8 MiB per node** as objects vs **3.1 MiB** as JSON strings. The agent already made this change (`agent/sampler.py:63-64`) | ~19 MiB of console RSS per node (live console 151 MB with 2 nodes) | **M**: keep the agent's sample JSON (or flattened arrays) in the ring; `latest_samples`, `_with_procs` and `/live` parse on demand (`cluster.py:66-79, 122-131`, `app.py:439-459`) |
| 8 | **Bench run list parses whole runs, including per-node `detail`, on the event loop** | `console/bench_store.py:54-73`, stripped only afterwards in `console/bench.py:1195-1201` | Pydantic parse at **270 MiB/s** (16 demo runs, 690 KiB: 2.5 ms). Real runs keep up to 1 MiB of `detail` each (PLAN.md:148-152) and the web keeps up to 200 runs, so a full list can parse tens of MiB: **~100-200 ms blocking (projection)**. `json_remove(data,'$.node_states')` in SQL halves the demo bytes | No multi-100 ms stalls of the live stream when opening Benchmarks after months of runs | **S**: `SELECT json_remove(data,'$.node_states')` (and the `telemetry.*` series) in `list()` |
| 9 | **uPlot is in the startup bundle only through incidental imports** | `web/src/views/overview/NodeCard.tsx:9` (imports `unsupportedReason` from TimeSeriesChart); `charts/theme.ts:3`; eager `ClusterChart` (`views/Overview.tsx:7`) | Scratch build: startup JS **154.5 KB gzip** (budget 200); uPlot ~22 KB gzip of it | −22 KB gzip (~16% of startup JS), faster first paint of the overview cards | **S-M** |
| 10 | **15-minute ring queries re-validate every sample through pydantic** | `agent/sampler.py:262-274` | 5 min / 2 keys 9.3 ms; 15 min / 2 keys 27 ms; 15 min / 20 keys 41 ms | ~3-5× faster with `json.loads` plus direct field access, or a small flattened ring | S-M, low priority |
| 11 | **Rollup rows store key names in every row** | `agent/store.py:174-180` (JSON object per bucket) | Key names are **46%** of a 4,543 B row. Measured 4,781 B per row on disk, so steady state ≈ 276 MiB (r10, 7 d) + 197 MiB (r60, 30 d) ≈ **473 MiB per node** at 111 keys. That scales with keys: an 8-GPU, 128-thread box (~431 keys) is ~1.8 GiB (projection) | DB about halved with a key dictionary (`{id: [a,mn,mx]}` plus a `keys` table) | M; only worth doing together with #1 |
| 12 | Web re-render nits | `views/node/parts/MemoryHero.tsx:19` + `parts/selectors.ts:16` (fresh object per sample); 4 × 5 s `setState` timers on the GPU tab (`parts/hooks.ts:61-77`); `useNow(1000)` before an early `return null` (`NodeCard.tsx:193`, `Node.tsx:178`, `WallTile.tsx:58`) | Per-sample web ingest is already 37 µs per sample per node (sub-agent measurement) | A few renders/s fewer | S, low |

**Correctness bugs found along the way** (S each): `Gpu.tsx:170` endless skeleton; `Power.tsx:56` limit always
unsupported; `Network.tsx:43` RDMA note ignores `counter_source`; blank charts for unlisted null metrics
(`TimeSeriesChart.tsx:415, 502`); fans now exposed by the kernel but neither collected nor listed
(`thermal.py:94, 138`).

#### 2.2 Measured and fine: don't spend time here

- **Agent CPU.** 0.85% of one core live; `flatten` 0.057 ms, `model_dump_json` 0.058 ms and both rollups 0.33 ms
  per tick (`collectors_result.json`). Caching `agg_kind` per key (`agent/store.py:47`) would save ~0.2 ms/tick. Not
  worth it.
- **Console per-sample path.** `json.loads` + `Sample.model_validate` + `model_dump_json` + alerts take **52 µs**
  per message without procs and **78 µs** with them (`scratch/prof/console_sample_cost.txt`). For 3 nodes at 1 Hz
  that is under 0.03% of a core. Forwarding the agent's raw JSON instead of re-serialising (`cluster.py:113-116`)
  would save ~10-18 µs per message.
- **WebSocket deltas.** The browser stream for 3 demo nodes is **8.9 KiB/s raw**: 183 samples in 60 s, mean
  2,872 B. A field-level delta would still be 1,986 B per sample (54% of leaf fields unchanged), only 31% smaller.
  uvicorn already negotiates `permessage-deflate` (`server_max_window_bits=12`) when the client asks, as browsers
  do, and that brings the stream to **14% of raw (~1.2 KiB/s)** (`scratch/prof/ws_payload.txt`). Deltas aren't
  worth the protocol and resync complexity. Fan-out serialises once per broadcast (`console/hub.py:84-90`).
- **SQLite write path.** WAL with `synchronous=NORMAL` (`agent/store.py:166-167`, `console/store.py:69-70`). One
  `INSERT OR REPLACE` + commit per closed bucket (7 per minute, `agent/store.py:174-180`). Hourly prune by
  primary-key range (`store.py:189-193`). `VACUUM` only on clear (`store.py:200`). The file stays at its high-water
  mark, which is stable at steady state. Events have a `ts` index (`console/store.py:27`) and bench runs a
  `created_ts` index (`bench_store.py:16`). Nothing to fix.
- **Collector CPU outliers.** `procs` (11.7 ms p95 every 5 s) and the NVML energy, violation and process-util calls
  already run on slow cadences (`gpu.py:23-24`, `procs.py:193`).
- **Web per-sample work.** Ingest is 37 µs/sample/node and `window()` copies take 7-14 µs (`web-findings.md`
  §5.2). Rings and stores are bounded.

#### 2.3 Test suite state

- **Server.** `cd server && PYTHONDONTWRITEBYTECODE=1 .venv/bin/pytest -q -p no:cacheprovider` gave **361 passed,
  2 failed in 205.6 s**.
  - `tests/test_console_demo.py::test_alerts_record_the_workload_across_a_process_refresh` fails every time (3 of 3
    reruns): `Event.context is None`. It is in the owner's uncommitted test changes (work in progress).
  - `tests/test_agent_bench_runner.py::test_llm_failed_requests_show_on_their_streams_and_a_failed_level_reports_nothing`
    is **flaky**. It failed in the full run and in 2 of 4 isolated reruns: a stream is still `('idle', None, None)`
    when the assertion runs (`test_agent_bench_runner.py:1815`). This is timing-dependent.
- **Web.** `node node_modules/vitest/vitest.mjs run --no-cache --configLoader runner --maxWorkers=2` gave **51 files,
  663 tests passed in 26.1 s**, run by the sub-agent, which confirmed nothing was written into the repo.

---

### Commands and artifacts (all in scratch)

| purpose | command | output |
|---|---|---|
| Collector profile, 60 s at 1 Hz | `PYTHONDONTWRITEBYTECODE=1 server/.venv/bin/python scratch/prof/collectors_prof.py 60` | `prof/collectors_result.json`, `prof/collectors_cprofile.txt` |
| sysfs read latency | `… prof/sysfs_latency.py 20` | `prof/sysfs_latency.txt` |
| History paths (synthetic: 8,640 r10 rows + 10,080 r60 rows of real 111-key buckets, 85 MiB) | `… prof/history_bench.py` | `prof/history_bench.txt` |
| Peak RSS per history query, fresh process | `… prof/history_peak.py 604800 gpu0.util,gpu0.temp_c` (and the variants in the file) | `prof/history_peak.txt` |
| `json_extract` prototype | inline script | `prof/history_extract_proto.txt` |
| Console per-sample cost, ring memory | `… prof/console_sample_cost.py` | `prof/console_sample_cost.txt` |
| WS and `/live` payloads (demo console on 127.0.0.1:9711, stopped afterwards) | `… prof/ws_payload.py 60`; `curl /api/v1/live` | `prof/ws_payload.txt`, `prof/live_*.json` |
| Live service CPU | utime+stime delta of `/proc/{33914,34817}/stat` over 61 s | inline |
| Web build and audit | `npx vite build --outDir scratch/web-audit/dist` (sub-agent) | `web-audit/chunks.txt`, `web-audit/web-findings.md` |

---

### Could not verify

- **Real history size and row counts on spark1/spark2.** `/var/lib/sparkline-agent` is 0750 and wasn't read. Row
  size, decode cost and DB-size projections use a synthetic DB built from this machine's real 111-key buckets.
- **Memory pressure on a real agent.** I didn't drive a real 7-day query through the live agent. The MemoryHigh
  crossing is a projection: the fresh-process peak (+314 MiB) plus the live RSS (146 MB). spark1 itself runs the
  benchmarks drop-in (`MemoryHigh=infinity`, `MemoryMax=4G`, from `systemctl show`), so only monitor-only installs
  are exposed.
- **Sampling jitter.** Not measured while history decodes compete for the GIL or the `CPUQuota=50%` cgroup.
- **Mac, AMD and x86 behaviour.** None was run on that hardware: psutil and sysctl on macOS, IOReport, amdgpu sysfs,
  DRM fdinfo, and x86 core misclassification under ITMT or amd-pstate preferred cores. Those parts are reasoned
  from the code and from documentation.
- **Bench list cost at real scale.** The 200-run figure is projected from the measured 270 MiB/s parse rate.
- **Browser frame impact.** Playwright, soak and frame scripts were not run.
- **The flaky test's root cause.**

---

## Part B.2: Web audit

> The web-only sub-audit that Part B draws on (`web/` only). Original title: "Sparkline web audit: portability seams and performance (web/ only)".

Date: 2026-10-30. Scope: `web/` at HEAD `e416a15` plus the owner's uncommitted changes
(`web/src/lib/types.ts`, `web/src/views/alerts/*`), read-only. Paths below are relative to `web/src/` unless they start
with `web/` or `server/`.

**Repo writes:** none persisted. `npx vite build --outDir <scratchpad>` bumped the mtime of the pre-existing, now-empty
directory `web/node_modules/.vite-temp` (born 2026-10-06; Vite writes its bundled `vite.config.ts` there for the build and
deletes it). No file is left behind and `git status` is the same as at the start. Vitest ran with
`--no-cache --configLoader runner` and wrote nothing (marker check empty; `node_modules/.vite/vitest/*/results.json`
still has mtime 2026-10-27 16:52).

Already fixed and not reported again (perf/README.md): plots rebuilt on every sample, whole tabs re-rendered on every
sample, heatmap colour per cell, AnimatedNumber text churn, rAF polling.

---

### 1. Portability seams

Key: **(a)** macOS / Apple Silicon, **(b)** AMD GPU or APU, **(c)** discrete or multi-GPU NVIDIA (often big x86 boxes).
"all" means every non-GB10 target.

#### 1.1 Only GPU 0 exists (c; also (a)/(b) multi-GPU AMD boxes)

`gpu0`, `gpus[0]` or `gpu[0]` occur **84 times in 21 non-test files**. Only two places iterate GPUs:
`lib/metrics.ts:18-28` (flatten emits `gpu{index}.*` for every GPU, so the ring buffers already hold all GPUs) and
`views/node/partsC/thermal.ts:37-45` (one Thermals row per GPU, labelled `${g.name} #${g.index}`).

| file:line | what is hard-coded |
|---|---|
| views/node/parts/selectors.ts:4-9 | `gpuUtil/gpuTemp/gpuPower/gpuSm/gpuPstate/gpuEnergy = s?.gpu[0]?…` (the selectors behind every node-tab GPU stat) |
| views/node/Gpu.tsx:29-39, 50, 64, 72-113, 202-232 | whole GPU tab: series constants `gpu0.util`, `gpu0.sm_mhz`, `gpu0.temp_c`, `gpu0.power_w`, capped %, `RANGE_KEYS`; `const gpu = info?.gpus[0]` |
| views/node/parts/Notices.tsx:65, 73-78 | `selectThrottleMask = s?.gpu[0]?.throttle_mask`; `clockLevel` reads `s?.gpu[0]` |
| views/node/Summary.tsx:22-23, 31, 50, 57-67, 100-104 | util/power stats and charts on `gpu0`; thresholds from `info?.gpus[0]` |
| views/overview/NodeCard.tsx:105-106, 225, 261-262, 283, 290-309 | ring, temp, power, peak, both sparklines on `gpu0`; slowdown from `gpus[0]` |
| views/overview/ClusterChart.tsx:30-31 | one util + one power chart per node, `gpu0` only |
| views/overview/Totals.tsx:29-30 · Hero.tsx:37-38 · Wall.tsx:93-94 | cluster "compute" and "GPU power" = `gpu0.util` mean / `gpu0.power_w` sum: a node with 8 GPUs counts as 1 |
| views/overview/hooks.ts:16, 210 | energy-today key `gpu0.energy_j`; card glow (`useBreath`) from `gpu0.util` |
| views/wall/WallTile.tsx:118-130 | wall tile hero, sparkline and stats on `gpu0` |
| store/attention.ts:19-21, 51 · lib/condition.ts:21-33 | status pill / cluster sentence from `s.gpu[0]` only: GPU 3 at slowdown never raises the pill |
| views/node/Thermals.tsx:68-71, 103 · views/node/partsC/Power.tsx:21-22, 56 | header temp/power, energy and power panel on `gpu0` |
| views/node/partsC/SensorGroup.tsx:60 | `const gpu = group.id === 'gpu' ? group.sensors[0]` : slowdown/shutdown lines of the first GPU drawn for all GPUs |
| views/Node.tsx:97 · views/settings/AboutSection.tsx:20 | node header and About table show `gpus[0].name` only (no "8 × H100") |
| views/alerts/rules.ts:19-24 | rule editor offers only `gpu0.*` metrics |
| views/bench/model.ts:863 · ConfigureDialog.tsx:268 · RunTelemetry.tsx:34-37 | benchmark "competition" check, configure dialog and run telemetry read GPU 0 only |
| charts/TimeSeriesChart.tsx:290, 552 · charts/theme.ts:69 · charts/chart.css:19-22 · design/tokens.css:110-113 | 4 series colours (`i % 4`): 8 GPUs, or 4 CX7 functions × in/out on the Summary chart, repeat colours |
| store/live.ts:11, 35-40 | `MAX_KEYS_PER_NODE = 512`; keys past the cap are silently dropped in flatten order (gpu, mem, cpu, cores, **then** net/disk/fs/temps). Measured below: a 256-thread, 8-GPU box flattens 687 keys and loses **every** `net.*`, `fs.*`, `temp.*` key and half the `cpu.core*.mhz` keys |
| views/node/partsB/RangeHeatmap.tsx:33-36 · charts/Heatmap.tsx:72 | heatmap height = cores × 13 px: 128-256 threads = 1.7-3.3k px tall, 23-46k `fillRect` per redraw |

Measured key-cap effect (scratchpad copy of the real `store/live.ts` + `lib/metrics.ts`, `node --experimental-transform-types`):

```
GB10-like (20 cores, 1 GPU, 10 ifaces, 12 temps): 138 keys, 3.8 MiB ring/node, pushSample+flush 37 us/sample
8-GPU 128-thread x86: 431 keys, 11.9 MiB/node, 74 us/sample
8-GPU 256-thread x86: 687 keys -> 512 kept, 14.1 MiB/node, 124 us/sample
256-thread: has net.if0.rx_bps false | has temp.t0 false | has fs.root.used_pct false | has cpu.core255.mhz false
```

#### 1.2 Unified memory model (c discrete; (b) discrete AMD)

| file:line | what is hard-coded |
|---|---|
| views/node/parts/memory.ts:1, 18, 43-70 | "Unified-memory breakdown: one bar that always sums to MemTotal"; GPU segment carved out of system `used`; help text "allocated for CUDA processes" |
| views/node/parts/MemoryHero.tsx:17, 37, 43 | "Unified memory · shared by CPU and GPU" |
| views/node/Memory.tsx:22-29, 45, 51, 71 | stacked chart puts `mem.gpu` on the system-RAM stack; "GPU allocations, which share the same pool" |
| views/node/Summary.tsx:24-27, 75, 106-107 | `mem.gpu` plotted against `yMax = mem_total`; "of N unified"; "Shared by CPU and GPU" |
| views/overview/NodeCard.tsx:316-362 · views/overview/model.ts:262-284 | card bar: GPU share clamped into system `used` (`memSplit`) |
| views/overview/Totals.tsx:1, 31-32, 89 | "Unified memory in use" = Σ `mem.used` / Σ `mem_total` (VRAM invisible) |
| views/node/parts/ProcTable.tsx:71-74 | "Total" = `rss + gpu_mem` (mixes two pools on discrete) |
| views/node/partsC/ProcTable.tsx:30, 144-146 | per-process GPU-memory share bar divides by system `mem_total` |
| lib/types.ts:22-34, 88-118, 167-179 | (schema mirror) no VRAM total on `GpuInfo`, no `mem_used` on `GpuSample`, single `MemSample.gpu`, no GPU index on `ProcSample`; `MemSample.anon/cache/shmem/kernel` are non-nullable, so a Mac agent (no /proc/meminfo) would have to send 0 |

#### 1.3 NVML semantics (a, b; parts also c)

| file:line | issue |
|---|---|
| lib/throttle.ts:1-22 · views/alerts/rules.ts:3, 154-158 · RulesEditor.tsx:239-245 · views/bench/SoakPanel.tsx:7, 63, 128 · lib/condition.ts:26 | throttle = NVML clocks-event bitmask; AMD (amdsmi throttle status) uses other bits, Apple has none |
| **views/node/Gpu.tsx:163-177** | `ThrottleNow`: `if (mask === null)` renders an `aria-busy` **skeleton forever**. On any platform with no throttle mask the "Clock limits" panel never stops loading (no `unsupportedReason` check) |
| views/node/Gpu.tsx:187 | "Clocks-event mask 0x…" |
| views/node/Gpu.tsx:30, 75 · rules.ts:22 · RunTelemetry.tsx:37 | "SM clock" (NVIDIA term) |
| views/node/Gpu.tsx:106 | "Performance state" P0-P12 (NVML); no unsupported path |
| views/node/Gpu.tsx:109 | "Energy since driver load" (NVML total-energy counter); Apple has no counter |
| views/node/partsC/Power.tsx:62, 102, 146 · Summary.tsx:67, 103 · Gpu.tsx:151, 203 · Thermals.tsx:86 · settings/ServerSections.tsx:20 · settings/model.ts:83 | "GPU rail only, measured by NVML". On discrete NVIDIA, NVML power is **board** power; on an AMD APU it is socket power incl. CPU; Apple reports GPU power via IOReport |
| **views/node/partsC/Power.tsx:56, 73-75** | Thermals-tab "Power limit" is **always** rendered unsupported with fallback text "GB10 does not report a GPU power limit (NVML: Not Supported)", even when `info.gpus[0].power_limit_w` is set (a discrete card). The GPU tab (Gpu.tsx:95-96) does show it |
| views/node/Gpu.tsx:95-104 · NodeCard.tsx:288-311 | GB10 workaround "Typical · range" / "Peak over 15 min" instead of power vs limit; overview never uses `power_limit_w` (c) |
| views/node/partsC/ProcTable.tsx:177 | "the driver returned no utilisation samples" (NVML per-process util) |
| views/settings/AboutSection.tsx:18-19 · Node.tsx:98-99 · bench/Compare.tsx:153 · ShareCard.tsx:159 | "NVIDIA driver", "CUDA" (types.ts:69-71 `driver/cuda/nvml`); ROCm / macOS have no equivalent |

#### 1.4 Per-process GPU accounting assumed (a; b without amdsmi process info)

| file:line | false claim when `gpu_mem` is null for every process |
|---|---|
| views/overview/model.ts:146-158 → NodeCard.tsx:173-186 | card subtitle "No GPU processes" |
| views/overview/Totals.tsx:36-39, 106 | "Active GPU processes: 0" |
| views/overview/model.ts:179+ (Hero workload sentence) | no workload named |
| views/node/parts/ProcTable.tsx:94 | GPU tab "No processes are using the GPU right now." |
| views/bench/model.ts:863-899 | benchmark competition says the GPU is idle |

#### 1.5 ConnectX-7 / rails / RDMA (a, b; c without CX7)

Role classification (`role === 'interconnect' && peer`) is server-side and generic; the labels are not.

| file:line | hard-coded |
|---|---|
| views/overview/NodeCard.tsx:364-416 | "ConnectX-7"/"CX7" row always rendered: a Mac shows "ConnectX-7 · No direct link" |
| views/node/Summary.tsx:82-89, 112-116 · parts/SummarySkeleton.tsx:7, 13 | "ConnectX-7 in/out", "ConnectX-7 throughput", "No ConnectX-7 link is cabled" |
| views/node/parts/selectors.ts:23-33 | `NO_LINK_REASON`, `railShort` strips "ConnectX-7 " |
| **views/node/Network.tsx:43-44** | "Includes RDMA traffic" + tooltip shown for every interconnect, regardless of `iface.counter_source` (types.ts:44 already tells `netdev_rdma` vs `netdev`) |
| views/node/Network.tsx:58-59 | "No ConnectX-7 ports were found on this node." |
| views/overview/InterconnectPanel.tsx:1, 37, 252 · overview/model.ts:309-312 | "ConnectX-7 direct links", "Rail A/B" fallback |
| views/wall/WallTile.tsx:52, 137, 156 · wall/model.ts:13 | "ConnectX-7 in + out" |
| views/node/partsC/thermal.ts:27 · Thermals.tsx:140 | sensor group `nic` titled "ConnectX-7" |
| views/alerts/rules.ts:173 · app/CommandPalette.tsx:40-41 | "cabled ConnectX-7 link or its RDMA port"; palette entries |
| views/bench/RunTelemetry.tsx:3, 51-52 · bench/model.ts:814, 887-890 | "ConnectX-7 receive (all rails)"; "a model spread over both nodes uses the ConnectX-7 link" |

#### 1.6 CPU core types (b/c homogeneous x86; a is fine: Apple has P/E cores)

| file:line | issue |
|---|---|
| views/node/Summary.tsx:18-21 | Summary CPU chart plots only `cpu.perf_util` + `cpu.eff_util` (no `cpu.util` fallback, unlike Cpu.tsx:37-41): blank chart on homogeneous CPUs |
| charts/Heatmap.tsx:29 · views/node/partsB/cores.ts:16 | `kind: 'unknown'` labelled "Other" (every core of a homogeneous CPU, if the agent reports unknown) |
| views/node/Cpu.tsx:76-77 | CPU temperature appears only as "not reported"; there is no `cpu.temp` metric, so platforms that report it have nowhere to show it |
| views/bench/model.ts:472 | comment only ("Cortex-X925" comes from data) |

#### 1.7 Linux-only sources (a)

| file:line | issue |
|---|---|
| views/node/Memory.tsx:35, 95 | PSI reason hard-coded "/proc/pressure/memory is not available on this kernel" instead of `unsupportedReason(info, 'mem.psi_some')` |
| views/node/partsC/thermal.ts:25 | group "SoC · ACPI zones" |
| views/node/Thermals.tsx:88 | "Fans" is **always** unsupported (`value={null}`), whatever the platform; schema has no fan metric |
| views/node/partsC/Power.tsx:102, 143 | system power always unsupported ("only the GPU rail (NVML) is"); Apple/AMD APUs can report package power |
| views/node/Storage.tsx:1, 33, 233-254 · rules.ts:36-37 · CommandPalette.tsx:44 | "NVMe" wording and `temp.nvme.composite` |

#### 1.8 Branding and static lists (all)

`app/Login.tsx:119` "DGX Spark cluster telemetry"; `views/Overview.tsx:79` "isn't watching any DGX Spark yet";
`app/CommandPalette.tsx:28-47` static metric list ("Throttle reasons", "Unified memory", "SM clock", "ConnectX-7 …",
"NVMe temperature"), not filtered by capability; `views/alerts/rules.ts:18-39` static rule-metric list, not filtered by
`NodeInfo.unsupported`.

---

### 2. Not-reported mechanism (how it works today)

1. **Ingest.** `lib/metrics.ts:2, 14-16` drops `null` values, so a missing metric is `NaN` in the ring
   (`store/live.ts:34`), `null` from `latestValue` (`live.ts:173-179`) and from `window` (`live.ts:203`, uPlot gap).
2. **Matching.** `unsupportedReason(info, key)` in `charts/TimeSeriesChart.tsx:104-108`: exact key or prefix
   (`key.startsWith(metric + '.')`). A second, exact-match-only copy lives in `views/wall/WallTile.tsx:20`, so a prefix
   entry like `"fan"` or `"gpu0"` works on node tabs but not on the wall.
3. **Rendering.** `design/components/Unsupported.tsx:5-17` ("Not reported by this hardware" + reason tooltip).
   Consumers: `design/components/Stat.tsx:19-21, 35-38` (`unsupported` prop); `TimeSeriesChart.tsx:171-172, 533-541`
   (every key unsupported: no plot, block message); `views/node/parts/LiveStat.tsx:21-22, 39, 56-62` and
   `views/node/partsB/LiveStat.tsx:22, 30, 41` (pass-through only, **no derivation from `metric`**);
   `NodeCard.tsx:240-256, 418-433`; `WallTile.tsx:38-43`; `partsC/SensorGroup.tsx:92, 132-138`; `partsC/Power.tsx:56-57, 101-102`.
4. **Call sites that look it up:** Summary.tsx:50, 67 · Gpu.tsx:64, 92, 102 · Cpu.tsx:34-35, 73, 77 · Thermals.tsx:48 ·
   Power.tsx:56-57, 101-102 · NodeCard.tsx:283, 309, 420 · SensorGroup.tsx:92 · WallTile.tsx:40.
5. **Reasons hard-coded instead of read:** Gpu.tsx:102, Power.tsx:56 ("GB10 does not report…"), Power.tsx:102,
   Thermals.tsx:88, Memory.tsx:35, selectors.ts:30, WallTile.tsx:52.
6. **Null but not listed:** a Stat shows "—" (Stat.tsx:27). A chart shows a **blank plot** with "—" legends, not "No
   data in this range": live `pull()` sets `'ready'` when `w.ts.length` (TimeSeriesChart.tsx:415), and `window()` returns
   every tick's timestamp whatever the keys; history does the same with `resp.ts.length` (line 502). The comment at
   411-414 intends the opposite.

**Would it extend?**

- *(i) Per-platform capability sets.* Per-metric gaps: yes, if the server lists every key. Feature-level gaps: no. There
  is no "feature" notion, so RDMA counters (Network.tsx:43), the interconnect row (NodeCard.tsx:364-394), per-process
  GPU memory (§1.4), throttle reasons (Gpu.tsx:163-177) and fans or system power (hard-coded) all need their own code.
  Places that ignore the list: UtilRing (NodeCard.tsx:223-238), ThrottleNow (perpetual skeleton), Gpu-tab LiveStats for
  util/SM/temp/P-state/energy, Summary util/temp, CappedShare (Gpu.tsx:226-234), wall sparkline (WallTile.tsx:121),
  Summary CPU chart, ProcTable/Workload/Totals process counts.
- *(ii) N GPUs.* No view iterates `info.gpus` or `sample.gpu`, except flatten and the Thermals sensor list. Prefix
  matching cannot say "for every GPU" (no `gpu*.`), so the server would have to list `gpuN.x` for each GPU.

---

### 3. Minimal web seam for N GPUs and a discrete-VRAM model

Server/schema prerequisites (parent's side): `GpuInfo.mem_total` (null on unified), `GpuSample.mem_used`, a node-level
memory model (`unified | discrete`, or derived from `mem_total != null`), `ProcSample.gpu_index`, and **aggregate
flattened keys** for node-level summaries (`gpu.util` mean, `gpu.power_w` sum, `gpu.temp_c` max). History must hold the
aggregates so overview charts can draw them. A vendor-neutral throttle representation (decoded reason codes) would
remove the NVML bit table from the web.

Web changes, smallest first:

1. **Capability helper (S).** Move `unsupportedReason` from `charts/TimeSeriesChart.tsx:105` to a `lib/` module (this
   also helps the bundle, §4.1). Delete the copy at `WallTile.tsx:20`. Add `gpu*.` wildcard matching. Make both `LiveStat`s
   default `unsupported` to the reason for their `metric`. Fix `ThrottleNow` (Gpu.tsx:170) to show Unsupported when the
   mask is listed.
2. **Types and flatten (S).** `lib/types.ts` and `lib/metrics.ts` mirror the new fields (`gpu{i}.mem_used`, aggregate
   keys). `src/test/fixtures/flatten.expected.json` keeps them in lockstep with `server/sparkline/common/metrics.py`.
3. **GPU addressing (S).** `views/node/parts/selectors.ts:4-9` become `gpuSelector(i, field)` (memoised per i/field)
   plus `gpuKey(i, field)`. `Notices.tsx:65, 73` take an index.
4. **GPU tab (M).** Extract `Gpu.tsx` body into `GpuSection({ nodeId, gpu: GpuInfo })` with all keys derived from
   `gpu.index`. Render `info.gpus.map(...)`, or a picker (SegmentedControl, `?gpu=` in the URL) when there are more than 2.
5. **Node-level summaries (S-M).** Swap `gpu0.*` for the aggregate keys in Summary, NodeCard, ClusterChart, Totals,
   Hero, Wall, WallTile, overview/hooks.ts, Thermals header, rules.ts and bench/model.ts (string-level). Thresholds become
   "least headroom over GPUs". `attention.ts:21, 51` / `condition.ts` loop over `s.gpu`.
6. **Memory model (M).** One `memoryModel(info)` helper. On discrete: labels "Unified memory" become "System memory"
   (NodeCard, MemoryHero, Memory, Summary, Totals, CommandPalette). The GPU segment is already dropped when `mem.gpu` is
   null (memory.ts:64, model.ts:283). Add a small per-GPU VRAM bar/stat component
   (`gpu{i}.mem_used / gpus[i].mem_total`) on the card, Memory tab and GPU section. The ProcTable share denominator
   becomes that GPU's VRAM (needs `gpu_index`).
7. **Palette (S).** Grow to 8 series colours (theme.ts:69, chart.css:19-22, tokens.css:110-113).
8. **Labels (S).** Use `iface.label` / "Interconnect" instead of "ConnectX-7". Hide the interconnect row when no NIC has
   role `interconnect` at all; keep "No direct link" only when one exists uncabled. Gate the RDMA note on
   `counter_source`.
9. **Key cap (S).** Make `MAX_KEYS_PER_NODE` (live.ts:11) scale with `NodeInfo` (cores × 2 + GPUs × 10 + 256), or flatten
   per-core MHz lazily. At minimum, never drop net/fs/temp keys in favour of per-core keys.

---

### 4. Bundle

Built with `npx vite build --outDir <scratchpad>/dist --emptyOutDir` (Vite 8.3.3, 508 ms). Sizes below are raw bytes
and `gzip -9 -c f | wc -c`. Full table: `<scratchpad>/web-audit/chunks.txt`.

**Startup graph** (index.html: entry `index-DIpQ4utt.js` + 8 modulepreloads + 4 stylesheets, static imports followed):

| file | raw | gzip |
|---|---:|---:|
| index-DIpQ4utt.js | 433,798 | 144,332 |
| live-DpOTv589.js (store/live, lib/api, lib/metrics, cluster store) | 13,681 | 5,600 |
| jsx-runtime-Dk72oS4N.js | 8,823 | 3,411 |
| format-eI3bIwcu.js | 2,719 | 1,296 |
| bench-DHcinwyM.js (store/bench + LiveAnnouncer) | 2,069 | 1,061 |
| motion-C1oWufUV.js (design/motion springs) | 1,737 | 949 |
| Tooltip / InlineCode / info | 2,297 | 1,486 |
| **startup JS** | | **158,224 B ≈ 154.5 KB** (node zlib -9; README "after": 151.9 KB) vs **200 KB budget: 45 KB headroom** |
| startup CSS (index 13,261 + live 668 + Tooltip 488 + format 291) | | 14.4 KB |
| inter-latin-opsz-normal.woff2 (not counted by `scripts/bundle.mjs`) | 72,920 | (woff2) |

**Contributors inside the entry chunk** (bytes attributed via the sourcemap, slices gzipped standalone, approximate):

| contributor | raw | ~gzip |
|---|---:|---:|
| react-dom + scheduler | 210,794 | 64.9 KB |
| app src (top: NodeCard 11.3 KB, TimeSeriesChart 9.6, CommandPalette 6.6, Shell 6.6, InterconnectPanel 5.8, overview/model 4.8, Node 4.3, charts/theme 3.9) | 114,947 | 37.7 KB |
| uplot | 51,103 | 22.0 KB |
| motion (motion-dom 29.4 KB raw: VisualElement, value, NativeAnimation, keyframes; framer-motion 8.6 KB) | 38,772 | 13.6 KB |
| lucide-react (39 icon modules) | 8,988 | 2.9 KB |
| wouter + regexparam, zustand, use-sync-external-store | 5,852 | 3.0 KB |

Lazy: Benchmarks 198,948 / 59,928 (no fixtures leak into it), motionFeatures 61,009 / 19,022, single-value 25,326 /
10,046, animate 11,725 / 5,003, Alerts 21,384 / 7,105, node tabs 4.0-16.4 KB raw each.

#### Cheap cuts, ranked

| # | finding | evidence | gain | effort |
|---|---|---|---|---|
| B1 | **uPlot is in startup only through two incidental imports.** `NodeCard.tsx:9` imports `unsupportedReason` from `charts/TimeSeriesChart.tsx` (which imports uPlot), and `design/components/Sparkline.tsx:2` imports `charts/theme.ts`, which imports uPlot (`theme.ts:3`) only for `timeAxis`/`fmtDate` (234-239). `ClusterChart` (bottom of the overview) is eager (`Overview.tsx:7`). | attribution above | -22 KB gz uPlot + ~3.5 KB gz TimeSeriesChart off the critical path (≈16% of startup JS); overview cards paint without parsing uPlot | S-M: move `unsupportedReason` to lib/, move `timeAxis` into TimeSeriesChart, `lazy()` ClusterChart behind `ClusterChartSkeleton` |
| B2 | Inter **opsz** variable font: `design/tokens.css:10` loads `inter-latin-opsz-normal.woff2` (72,920 B) for `font-optical-sizing: auto` (global.css:29). `inter-latin-wght-normal.woff2` is 48,256 B. Only non-Apple clients fetch it (the stack starts with -apple-system). | `ls -la node_modules/@fontsource-variable/inter/files/` | -24.7 KB on first paint for Linux/Windows viewers (design trade-off: loses optical sizing) | S |
| B3 | CommandPalette is eagerly imported and always mounted (`App.tsx:12, 87`; 6.6 KB raw + ShortcutsHelp 1.8 + Dialog 2.5 + fuzzy 0.6). | attribution | ~4 KB gz | S (`lazy` on first ⌘K) |
| B4 | motion core in startup for `m.*` `layoutId` morphs (Shell, NodeCard, Node) and AnimatePresence (Wall). | attribution | ~13.6 KB gz startup (+34 KB gz lazy) only if replaced by CSS View Transitions and a tiny spring | L, design decision. Not worth it under budget |

---

### 5. Re-render / uPlot / history

Overall: the per-sample path is already cheap. Ingest is 37 µs/sample/node (measured above), there are no zustand
writes per sample (`store/session.ts:34-36`; `node_status` only on state changes, `server/sparkline/console/cluster.py:131-135`),
`useLatest`/`useAcross`/`useLiveValue` re-render only leaves, and the stores are bounded (events 500, runs 200, history
64, span cache 32, rings by key cap). The biggest everyday cost is **history fan-out**.

#### 5.1 History: one request per chart, each a full decode on the agent (highest impact)

`store/history.ts:30-46` dedupes only identical `(node, sorted keys, range)`. Every chart and hook asks for its own key
set, so a tab issues one `/api/v1/history` per chart. The agent decodes **every row in range** per request, whatever the
keys (`server/sparkline/agent/store.py:182-187`: `SELECT ts, data … json.loads(d)`), on a **single-thread** executor
(`server/sparkline/agent/sampler.py:71`, `ThreadPoolExecutor(1)`), so requests queue. 24 h and 7 d read the 60 s table:
1,440 and 10,080 rows.

Requests per tab (fetch sites counted from the code):

| view | Live mode, on open | on open / range change at 5m·1h·24h·7d |
|---|---|---|
| Overview | N (energy today, `overview/hooks.ts:156`, every 60 s) | 2N (`ClusterChart.tsx:30-31`) |
| Summary | 0 | 5 (4 + CX7 chart if cabled) |
| GPU | 0 | **6**: 5 charts + 1 `useRangeData(RANGE_KEYS)` shared by 4 leaves; `gpu0.power_w` and both capped keys fetched twice |
| Memory | 0 | 2 (StackedAreaChart, PSI) |
| CPU | 0 | 2 (RangeHeatmap, type chart) |
| Network | 0 | **2 per interface card** (chart + `useCounterTotals`, `partsB/hooks.ts:66`) |
| Storage | 0 | 2 per disk + 1 NVMe temps |
| Thermals | 2 span (today + 7 d; `partsC/hooks.ts:42-52`) | 1 all-sensors (`Thermals.tsx:33`) + 1 per sensor-group chart + 1 power + 1 energy: **sensor keys fetched twice** |
| Processes | 0 | 0 |

Each chart and hook also has its own `setInterval(historyRefreshMs)` (TimeSeriesChart.tsx:515, shared/live.ts:97,
parts/hooks.ts:77, RangeHeatmap.tsx:75). They mount together, so refreshes arrive as bursts of N (5m: every 10 s with a
5 s TTL, so every refresh misses the cache).

Cost estimate: `json.loads` of 1,440 rows × 140 keys took **26.9 ms** here (`python3 -I` microbench, synthetic rows).
So a 24 h GPU-tab open costs ≈ 6 × 27 ms of agent CPU, serialised. At 7 d it is ≈ 6 × 190 ms ≈ 1.1 s before the last
chart fills; Network with 4-5 cards is ~2 s. Fix in `store/history.ts` only: coalesce `load()` calls for the same
`(node, range)` made in one tick (microtask or next frame) into a single request for the union of keys, then cache the
union and serve subsets. No chart changes. **Gain:** GPU 6→1, Thermals ~7→1, Network 2k→1, Overview 2N→N requests;
agent CPU and last-chart latency drop ~N×. **Effort: M.** Related (S): `overview/hooks.ts:156` and
`partsC/hooks.ts:47` fetch the identical energy-since-midnight series without sharing a cache.

#### 5.2 Per-sample selectors and allocations (low impact; listed because asked)

| file:line | finding | evidence | gain | effort |
|---|---|---|---|---|
| views/node/parts/MemoryHero.tsx:19 + parts/selectors.ts:16 | `useLatest(nodeId, mem)` returns `s.mem`, a fresh object every sample → whole MemoryHero (breakdown, membar, aria label) re-renders at 1 Hz | `export const mem = (s) => s?.mem ?? null`, default `Object.is` | 1 hero render/s on the Memory tab | S (quantised string key or `isEqual`) |
| views/node/parts/hooks.ts:61-77, Gpu.tsx:200-235 | live `useRangeData` runs one 5 s interval per leaf (4 on the GPU tab), each copying 900 s × 4 keys and `setState` with a new object, so all 4 re-render every 5 s even when unchanged | code | small | S (one shared subscription, or compare before set) |
| views/overview/NodeCard.tsx:193 · views/Node.tsx:178 · views/wall/WallTile.tsx:58 | `useNow(1000)`/`useTick(1000)` before an early `return null` → 1 render/s per card/tile/page while live | code | small | S |
| NodeCard.tsx:291-301 · partsC/SensorGroup.tsx:116-121 · partsB/hooks.ts:56-63 · InterconnectPanel.tsx:82, 173 | per-sample `liveStore.window()` copies (900 s power peak per card, 180 s per sensor row, 900 s × 2 per NIC card, errors window twice per rail) | measured `window(900 s, 1 key)` = 7-14 µs | negligible; no action | – |
| store/live.ts:121, 232 | `{...sample, procs}` spread on ticks without procs; one `${node}\0${key}` string per key per sample into `dirtyKeys` | 138-687 strings/sample/node; included in the 37-124 µs measured | negligible | – |
| store/live.ts:17, 35-40 | rings never shrink: keys of departed interfaces stay until the 512 cap (14.7 MB/node). Only bites with `include_virtual = true` (veths), which defaults to false (`server/sparkline/agent/config.py:38`) | code | memory bound only | S (evict keys idle for a full ring) |

No list re-renders on another node's sample: Overview subscribes to `s.nodes`, which changes only on `node_status`, and
each NodeCard leaf subscribes per node/key.

#### 5.3 uPlot

- **Instances per view:** Overview 2 × nodes (ClusterChart). Summary 4-5. GPU 5. Memory 2 (stacked + PSI). CPU 1 + heatmap
  canvas. Network 1 per interface. Storage 2 per disk + 1. Thermals 1 per sensor group + 1. Wall 0 (canvas Sparklines).
  Each chart owns one ResizeObserver and, in live mode, one IntersectionObserver and one `subscribeSample`
  (TimeSeriesChart.tsx:393, 462, 469).
- **setData:** once per sample per chart, live mode only (TimeSeriesChart.tsx:438-441). It rebuilds full arrays:
  `window()` copies ~185 points × keys, `insertGaps` passes through when there is no gap, then `setData(…, false)`.
  That is trivial at 185 points. Redraws between samples come from the half-pixel x scroll (`setScale`), already
  throttled per perf/README. History mode calls `setData` once per refresh.
- **Fill gradient:** recreated on every draw (TimeSeriesChart.tsx:298-304; Sparkline.tsx:80-82). Cheap, no action.
- **Cursor sync:** one global key `'spark'` (TimeSeriesChart.tsx:71, 312). It is shared with `StackedAreaChart.tsx:185`
  and bench `RunChart.tsx:173`, whose x axis is run time, not wall time. That is harmless while they are on different
  screens; a separate key for bench charts is cleaner.
- **Empty-state bug** (from §2): a live or history chart whose keys have no values renders a blank plot instead of
  "No data in this range" (TimeSeriesChart.tsx:415, 502). Fix by testing for any non-null value. Effort S.

#### 5.4 Tests

`nice -n 10 node node_modules/vitest/vitest.mjs run --no-cache --configLoader runner --maxWorkers=2` (from web/):
**51 files, 663 tests passed, 0 failed, 26.1 s** (`/usr/bin/time`: 26.3 s wall, 55 s user, 693 MB max RSS). This ran
against the owner's uncommitted alerts/types changes. Log: `<scratchpad>/web-audit/vitest.log`.

---

### 6. Could not verify

- The real key count and history row size on spark1/spark2. Ports 9700/9750 are off-limits, so the 138-key GB10 figure
  comes from the fixture shape and the agent decode cost is a synthetic `json.loads` estimate. Rollup rows may hold
  avg/min/max per key, which would make decoding costlier than estimated.
- Browser frame or long-task impact of any finding (Playwright, frames and soak scripts not run by rule).
- What a Mac or AMD agent would actually send: which keys it lists in `unsupported`, whether it fills `procs.gpu_mem`,
  the `CoreInfo.kind` values for homogeneous CPUs. The UI consequences above assume `null` + `unsupported` per the
  contract.
- Whether the server's alert-rule matcher supports a `gpu*.temp_c`-style wildcard (rules.ts:17 says `*` matches "any
  part").
- Exact gzip of each contributor inside the entry chunk: the slices were gzipped standalone, so ±10%.

Scratch artifacts: `<scratchpad>/web-audit/` (`dist/`, `chunks.txt`, `vitest.log`, `scripts/attr.mjs`,
`scripts/gzslice.mjs`, `scripts/startup.mjs`, `bench/run.ts`), where `<scratchpad>` =
`<scratch>`.

---

## Part C: Features for everyday use

> Full report: inference-server APIs, comparable tools, integrations and ranked features. Original title: "Sparkline beyond the DGX Spark: features that would change users' days".

Researched 2026-10-30 against primary sources: official docs, specs, project source read through `gh api`, and first-party issue trackers. Every claim carries a URL. Text marked **[inference]** is my own reasoning. Text marked **[unverified]** could not be confirmed. Reaction counts are GitHub totals read on 2026-10-30.

**Legend.**
- Platforms: **N** = NVIDIA (RTX, multi-GPU, GB10), **A** = AMD (Strix Halo APU, Radeon dGPU), **M** = Apple Silicon Mac.
- Effort, relative to the current codebase [inference]: **S** is under a week, **M** is 1–3 weeks, **L** is over 3 weeks. Each estimate assumes the agent already runs on that platform; porting the hardware collectors is a separate prerequisite (F7).

---

### 0. Summary

1. **There is a direct competitor in Sparkline's own niche, and it already has most of the table stakes.**
   - sparkDash (MiaAI-Lab/sparkDash, Apache-2.0) gained **785★ between 2026-07-19 and today** (https://github.com/MiaAI-Lab/sparkDash). Sparkline's git log names it (commit e416a15).
   - It already has the following (README feature table, same URL):
     - continuous monitoring of 14+ inference engines (KV cache, run/wait queue, TTFT/E2E/ITL p95, preemptions, prefix cache)
     - alert notifications to ntfy, Discord, Slack and a webhook
     - an opt-in Prometheus `/metrics`, MQTT, and a PWA
     - per-model token totals and fleet energy
     - model launchers
     - Mac (via macmon), AMD (amd-smi), multi-GPU NVIDIA and Windows units
   - Sparkline's distinctive assets are elsewhere:
     - a sandboxed agent instead of a privileged container plus SSH
     - honest "not reported by this hardware" telemetry
     - hardware benchmarks with baselines and regression flags
   - **[inference]** Catch-up items should be built lean. Differentiation should come from features nobody does well: memory-fit, causes behind slowdowns, and disk.
2. **The biggest everyday gap is a live "model servers" panel.** Every major server exposes enough to answer "is it up, what is loaded, how much memory, how fast, how backed up":
   - vLLM: `/metrics`, with no auth on it
   - SGLang: needs `--enable-metrics`
   - llama.cpp: `/metrics` needs `--metrics`; `/slots` and `/props` are on by default; router mode adds `GET /models`, which reports per-model memory
   - Ollama: `/api/ps` gives `size` and `size_vram`
   - LM Studio: `/api/v1/models` reports `loaded_instances`
   - exo: `/state`
   - Section 1 has the detail.
3. **Notifications are the most-requested table stake.**
   - Beszel's notification requests: webhook alerts / push notifications #71 (24 reactions); "Container/Docker Alerts" #716 (25 👍 out of 26 reactions).
   - Peers already ship them: Beszel has 24 Shoutrrr services, Netdata 28 methods, sparkDash 4 channels plus MQTT.
   - Sparkline already has the alert engine but sends nothing out.
4. **"Will it fit" is unsolved on unified memory.**
   - GPUStack sizes a Strix Halo as 512 MiB of VRAM (gpustack#4848).
   - vLLM's `gpu_memory_utilization` was not respected on GB10 at startup (vllm#46307).
   - The weights and KV-cache arithmetic can be done entirely from first-party metadata: the HF `expand[]=safetensors` API, GGUF keys and `config.json`.
5. **Sparkline's displayed energy cost understates the bill on GB10.**
   - NVIDIA staff confirm the reading is GPU power only.
   - A forum user with a wall meter measured it at about 12–27 % of real draw.
   - A smart-plug or SoC-power source would fix this.
6. **Watch-outs for any poller:**
   - llama.cpp `/metrics` used to wake sleeping models (#20227, #23096; both closed).
   - TensorRT-LLM's JSON `/metrics` is drained on read.
   - llama.cpp moved its default port from 8080 to **9931** on 2026-10-09 (commit b42b7e6).

---

### Baseline: what Sparkline already does

All from `README.md` and the source in this repo, read 2026-10-30. None of it is proposed again below.

- **Per-node monitoring:**
  - GPU: NVML utilisation, clocks, temperature against thresholds, power, energy, P-state, throttle reasons in plain English, power/thermal-capped share.
  - Unified-memory breakdown with PSI.
  - Per-core CPU heatmap.
  - ConnectX-7 and RDMA throughput and errors.
  - NVMe and thermals.
  - A process table with GPU memory per process, container names from the Docker API, and the **model name parsed from the cmdline** (`server/sparkline/agent/collectors/procs.py`, `detect_model`).
- **Console:**
  - 30-day SQLite history with zoomable charts.
  - Editable alert rules with an event timeline and acknowledgement, in-app only. The uncommitted work in progress adds a "workload context" snapshot to each alert.
  - Today's GPU energy and cost (`energy_rate_per_kwh`, `currency`).
  - Wall mode, command palette, light/dark themes, token sign-in.
  - LAN-only binding and Tailscale guidance.
- **Benchmarks:**
  - GEMM, memory bandwidth, CPU, NCCL, RDMA, fio, thermal soak.
  - LLM inference: TTFT, decode tok/s, concurrency sweep with live streams.
  - LLM showcase: polls `vllm:generation_tokens_total` / `sglang:generation_tokens_total` from `/metrics`, during the run only.
  - Tool-call eval (tool-eval-bench).
  - Baselines, regression flags and export.
- **What it does not have:**
  - continuous inference-server monitoring
  - external notifications
  - Prometheus export
  - PWA or mobile layout
  - a fit estimator
  - model or disk management
  - whole-system power
  - non-GB10 GPU support (README "Limitations")

---

### 1. Inference-server telemetry: what each server exposes

| Server | Default bind:port | Health | Loaded model(s) and memory | Metrics | Auth on health/metrics |
|---|---|---|---|---|---|
| **vLLM** | port 8000 [V9] | `GET /health`: 200, or 503 on engine death [V5] | `/v1/models`: `id`, `root`, `max_model_len`, `owned_by:"vllm"` [V10]. No memory per model; `vllm:cache_config_info` carries the cache config as labels [V1] | `/metrics`, Prometheus text, always mounted [V6]. Engine series need log stats on [V11] | **None.** The API key guards only `/v1`, `/v2`, `/inference` and `/cohere` [V7] |
| **SGLang** | 127.0.0.1:30000 [S4] | `/health`; `/health_generate` (a 1-token generate); `/ready` [S1] | `/v1/models` (`max_model_len`); `/model_info`; `/server_info` [S1]. Memory as metrics: `sglang:weight_memory_usage_gb`, `sglang:kv_cache_memory_usage_gb` [S2] | `/metrics` only with `--enable-metrics` (default off) [S4] | **None.** `/health*`, `/ready*` and `/metrics*` are always allowed [S3, verified] |
| **llama.cpp** `llama-server` | 127.0.0.1:**9931** since 2026-10-09; it was 8080 [L2, L4, verified in `common/common.h`] | `/health`: 503 while loading, 200 when ready; public [L1] | `/props`: `model_path`, `total_slots`, `n_ctx`, `is_sleeping`. `/slots` is on by default: per-slot `n_ctx`, `is_processing`, `n_decoded` [L1]. **Router mode** (`GET /models`): status unloaded/loading/loaded/sleeping/downloading, plus a `memory` object `{status, min, max, effective}` with per-device `{total, free, model, context, compute}` bytes, and `/models/sse` events [L1, verified] | `/metrics` only with `--metrics` (default off) [L1, verified] | With `--api-key`, only `/health` and `/v1/health` stay public; `/metrics`, `/slots`, `/props` and `/models` need the key [L3] |
| **Ollama** | 127.0.0.1:11434 [O5] | `GET /`: "Ollama is running"; `/api/version` [O4] | `/api/ps`: `name`, `size`, `size_vram`, `expires_at`, `context_length`, `details.quantization_level` [O1, O3, verified in `api/types.go`]. `/api/tags` lists models on disk with `size` | **None** [O4]. Issue #3144 "add /metrics endpoint" is open, with 120 👍 / 143 reactions / 48 comments (verified) | No server API key [O5] |
| **LM Studio** | 127.0.0.1, `localhost:1234` in the examples [M2, M5] | none documented | `GET /api/v1/models`: `loaded_instances[{id, config{context_length, parallel,…}}]`, `quantization`, `size_bytes`, `format` gguf/mlx [M2]. `lms ps --json` [M6] | none. Completions return `stats.tokens_per_second` and `time_to_first_token` [M3] | Optional Bearer token on the whole REST API [M4] |
| **mlx_lm.server** | 127.0.0.1:8080 [X1] | `GET /health` [X1] | `/v1/models` lists every MLX repo in the HF cache, not the loaded one [X1] | none [X1] | none. The docs say "not recommended for production" [X2] |
| **TGI** | 0.0.0.0:3000; image `PORT=80` [T3, T6] | `/health`, `/v2/health/ready` [T4] | `/info`: `model_id`, `max_total_tokens`, `max_concurrent_requests` [T5] | `/metrics` always on [T4] | None on health, info or metrics [T4]. **The repo is archived** and in maintenance mode (verified via `gh api`; [T1]) |
| **TensorRT-LLM** `trtllm-serve` | localhost:8000 [R2] | `/health`, `/health_generate` [R1] | `/v1/models`; `gpuMemUsage` in the stats [R4] | `/metrics` is **JSON and drained on read**: "each statistic is returned to only one caller" [R4]. Prometheus is at `/prometheus/metrics` with `return_perf_metrics` [R1] | none found [R1] |
| **NVIDIA NIM (LLM)** | 8000 [N2] | `/v1/health/live`, `/v1/health/ready` [N2] | `/v1/models` | `/v1/metrics` [N1] | not documented |
| **exo** | 0.0.0.0:52415 [E4, E5] | no `/health` [E2] | `/state` with keys `instances`, `runners`, `downloads`, `topology`, `node_memory`, `node_disk` [E3] | none [E2] | none [E2] |
| **TabbyAPI** (EXL2/EXL3) | 127.0.0.1:5000 | `/health` → `healthy` or `unhealthy` | `/v1/model`; `/v1/status` ("Live status for monitoring": jobs, generated and prefilled tokens, cache) | none | Key required except on `/health` ([tabbyAPI router](https://github.com/theroyallab/tabbyAPI/blob/main/endpoints/core/router.py)) |
| **KoboldCpp** | 5001 | `/ping` | `/api/v1/model`; `/api/extra/perf` (last speeds, queue, idle, uptime) | none | `--password` on text endpoints ([koboldcpp.py](https://github.com/LostRuins/koboldcpp/blob/concedo/koboldcpp.py)) |

#### Metric names to map, quoted from source

**vLLM** ([vllm/v1/metrics/loggers.py](https://github.com/vllm-project/vllm/blob/main/vllm/v1/metrics/loggers.py), names re-checked 2026-10-30):
- Queue: `vllm:num_requests_running`, `vllm:num_requests_waiting`, `vllm:num_requests_waiting_by_reason`.
- KV and preemption: `vllm:kv_cache_usage_perc` (a 0–1 fraction), `vllm:num_preemptions`.
- Latency histograms:
  - `vllm:time_to_first_token_seconds`
  - `vllm:inter_token_latency_seconds`
  - `vllm:request_time_per_output_token_seconds`
  - `vllm:e2e_request_latency_seconds`
  - `vllm:request_queue_time_seconds`
  - `vllm:request_prefill_time_seconds`
  - `vllm:request_decode_time_seconds`
- Counters, exposed with `_total`:
  - `vllm:prompt_tokens`, `vllm:generation_tokens`, `vllm:prompt_tokens_cached`
  - `vllm:request_success{finished_reason}`
  - `vllm:prefix_cache_queries`, `vllm:prefix_cache_hits`
- State: `vllm:engine_sleep_state`.
- **Renames:**
  - `vllm:gpu_cache_usage_perc` was removed by [PR #29330](https://github.com/vllm-project/vllm/pull/29330).
  - `vllm:time_per_output_token_seconds` was removed by [PR #32661](https://github.com/vllm-project/vllm/pull/32661).
  - The deprecate → hide → remove policy is described at https://docs.vllm.ai/en/latest/usage/metrics/.
  - **[inference]** Match on name families and tolerate missing series.

**SGLang** ([metrics_collector.py](https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/observability/metrics_collector.py)):
- Queue: `sglang:num_running_reqs`, `sglang:num_queue_reqs`.
- KV: `sglang:token_usage`, `sglang:kv_used_tokens`, `sglang:kv_available_tokens`.
- Latency: `sglang:time_to_first_token_seconds`, `sglang:inter_token_latency_seconds`, `sglang:e2e_request_latency_seconds`.
- Tokens: `sglang:prompt_tokens_total`, `sglang:generation_tokens_total`.
- Cache and throughput: `sglang:cache_hit_rate`, `sglang:gen_throughput`.

**llama.cpp** ([server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)):
- `llamacpp:prompt_tokens_total`, `llamacpp:tokens_predicted_total`
- `llamacpp:prompt_tokens_seconds`, `llamacpp:predicted_tokens_seconds`
- `llamacpp:requests_processing` (running), `llamacpp:requests_deferred` (queued)
- `llamacpp:n_tokens_max`
- It has **no** TTFT/ITL histograms and no KV-usage gauge. The open PRs for those are [#24010](https://github.com/ggml-org/llama.cpp/pull/24010) (KV) and [#26130](https://github.com/ggml-org/llama.cpp/pull/26130) (per-device memory).

**TGI** ([metrics.md](https://github.com/huggingface/text-generation-inference/blob/main/docs/source/reference/metrics.md)): `tgi_queue_size`, `tgi_batch_current_size`, `tgi_request_duration`, `tgi_request_mean_time_per_token_duration`, `tgi_request_success`.

**TensorRT-LLM Prometheus** ([collector.py](https://github.com/NVIDIA/TensorRT-LLM/blob/main/tensorrt_llm/metrics/collector.py)): `trtllm_num_requests_running`, `trtllm_num_requests_waiting`, `trtllm_kv_cache_utilization`, `trtllm_time_to_first_token_seconds`, `trtllm_generation_tokens_total`, `trtllm_gpu_memory_usage_bytes`.

**NIM 1.13** ([observability](https://docs.nvidia.com/nim/large-language-models/1.13.0/observability.html)): `num_requests_running`, `num_requests_waiting`, `gpu_cache_usage_perc`, `time_to_first_token_seconds`, `generation_tokens_total`.

#### Auto-discovery: how an agent finds servers

**What the sources give you:**
- **psutil:**
  - `psutil.net_connections(kind="inet")`, filtered on `status == CONN_LISTEN`, returns `laddr` and `pid` (https://psutil.io/api/#psutil.net_connections).
  - On Linux, "retrieving some connections requires root"; those are skipped silently and `pid` may be `None`.
  - On macOS, the system-wide call raises `AccessDenied` unless the caller is root. The same docs page and [_psosx.py](https://github.com/giampaolo/psutil/blob/master/psutil/_psosx.py) show it loops over `Process(pid).net_connections()`.
- **`/proc/net/tcp`** lists every listening socket, with its uid and inode (https://docs.kernel.org/networking/proc_net_tcp.html).
- **Docker:**
  - `docker-proxy` carries `-host-port` and `-container-port` on its command line ([moby main_linux.go](https://github.com/moby/moby/blob/master/cmd/docker-proxy/main_linux.go)).
  - `GET /containers/json` returns `Ports[]{PrivatePort, PublicPort}` ([Docker Engine API](https://docs.docker.com/reference/api/engine/version/v1.56/#tag/Container/operation/ContainerList)).

**Proposed design [inference]:**
1. Take candidate ports from three places: listening sockets in `/proc/net/tcp`, `--port N` in cmdlines the agent already parses, and `docker-proxy` arguments.
2. Probe each candidate with **fingerprints that cannot be confused**, because servers imitate each other:
   - SGLang can answer "Ollama is running" [S1].
   - KoboldCpp fakes `/api/ps` and `/api/version`.
   - TabbyAPI's `/props` mimics llama.cpp.
3. Use this probe order:
   - KoboldCpp: `/api/extra/version`
   - exo: `/node_id`
   - TabbyAPI: `/v1/status`
   - SGLang: `GET /` text or `/model_info`
   - vLLM: `/v1/models` `owned_by`
   - llama.cpp: `/props` `build_info`
   - LM Studio: `/api/v1/models` `loaded_instances`
   - Ollama: `GET /` plus the `/api/ps` shape
   - TGI: `/info`
   - NIM: `/v1/health/ready`
   - mlx_lm: `/health`
4. Default ports to try:
   - 8000: vLLM, TensorRT-LLM, NIM
   - 30000: SGLang
   - 9931 and 8080: llama.cpp (new and old); 8080 is also mlx_lm
   - 11434: Ollama
   - 1234: LM Studio
   - 52415: exo
   - 5000: TabbyAPI
   - 5001: KoboldCpp
   - 3000: TGI
5. Never poll TensorRT-LLM's JSON `/metrics`, because reads drain it.
6. On llama.cpp, avoid endpoints that wake a sleeping model; this was a past bug ([#20227](https://github.com/ggml-org/llama.cpp/issues/20227), [#23096](https://github.com/ggml-org/llama.cpp/issues/23096), both closed).
7. The macOS agent should probe 127.0.0.1 ports directly. LM Studio, Ollama.app and mlx_lm usually run as the logged-in user, and without root `net_connections` is not available there.

---

### 2. Comparable tools

| Tool | NVIDIA / AMD / Apple | Multi-node | History | Alert notifications | Prometheus export | LLM-server awareness | PWA / mobile | Benchmarks | Fit estimator | Licence |
|---|---|---|---|---|---|---|---|---|---|---|
| **Sparkline** | GB10 / – / – | yes (agent + console) | 30 d, rollups | in-app only | no | benchmarks only | no | GEMM, membw, NCCL, RDMA, fio, LLM, tool-eval, soak, baselines | no | MIT |
| DGX Dashboard | GB10 / – / – | no | not documented | none | no | none (JupyterLab launcher) | no | no | no | bundled |
| sparkDash | nvidia-smi / amd-smi / macmon (+ Intel xe, Windows) | yes, agentless over SSH | opt-in 48 h at 1 min, 30 d at 15 min | ntfy, Discord, Slack, webhook, MQTT, browser | opt-in | deep: 14+ engines, KV, queue, p95, launchers | yes, plus kiosk | decode, prefill, quality, tool-eval, showcase | none found | Apache-2.0 |
| Beszel | smi/NVML / sysfs / macmon (experimental) | yes (hub + agent) | 30 d, tiered | 24 Shoutrrr services + webhook | not found | no | manifest | no | no | MIT |
| Netdata | nvidia-smi, DCGM / sysfs / – | yes (parent/child, Cloud) | 14 d / 3 mo / 2 y | 28 methods + mobile app | yes | vLLM collector | mobile app via Cloud | no | no | GPL-3.0 |
| Glances | NVML / sysfs / – | central browser | about 1 h in memory | shell actions only | yes, plus about 20 exporters | no (has an MCP server) | responsive | no | no | LGPL-3.0 |
| btop | NVML / ROCm SMI / IOReport | no | no | no | no | no | no | no | no | Apache-2.0 |
| nvtop | NVML / libdrm / Metal (limited) | no | no | no | no | no | no | no | no | GPL-3.0 |
| amdgpu_top | – / libdrm + sysfs / – | no | no | no | JSON / fifo | no | no | no | no | MIT |
| macmon | – / – / IOReport (sudoless) | no | no | no | yes (`macmon serve`) | no | no | no | no | MIT |
| Grafana + dcgm-exporter / node_exporter | DCGM / Device Metrics Exporter (Instinct, Radeon AI) / – | yes | Prometheus | Alertmanager [unverified] | native | vLLM ships dashboards | no | no | no | mixed |
| GPUStack | yes / yes / – | yes | bundled Prometheus | not checked | yes | native: deploy, Auto Tune | no | Auto Tune | **yes** (gguf-parser; ×1.2 rule) | Apache-2.0 |
| llama-swap | smi / rocm-smi / ioreg + mactop | no | not checked | no | yes | load/unload, token stats | no | no | no | MIT |

**Sources for the table:**
- **DGX Dashboard:**
  - Reached on `localhost:11000` via NVIDIA Sync or an SSH tunnel; covers updates, resource monitoring and JupyterLab (https://docs.nvidia.com/dgx/dgx-spark/dgx-dashboard.html; https://build.nvidia.com/spark/dgx-dashboard/overview.md).
  - Users say it "does so few things". NVIDIA staff acknowledge a memory-reporting issue (https://forums.developer.nvidia.com/t/dgx-dashboard-metrics/348243).
- **sparkDash:** https://github.com/MiaAI-Lab/sparkDash. I verified the README's #features, #alert-notifications, #prometheus, #mqtt and #mobile-pwa-install-on-a-phone sections myself.
- **Other GB10 dashboards:** [anakronox/spark-dash](https://github.com/anakronox/spark-dash) (14★) and [niklasfrick/spark-dashboard](https://github.com/niklasfrick/spark-dashboard) (139★).
- **Beszel:**
  - https://github.com/henrygd/beszel; https://beszel.dev/guide/gpu; https://beszel.dev/guide/notifications/
  - Retention: [records_deletion.go](https://github.com/henrygd/beszel/blob/main/internal/records/records_deletion.go)
  - PWA manifest: [manifest.json](https://github.com/henrygd/beszel/blob/main/internal/site/public/static/manifest.json)
- **Netdata:**
  - [nvidia_gpu.md](https://github.com/netdata/netdata/blob/master/src/go/plugin/go.d/collector/nvidia_smi/integrations/nvidia_gpu.md)
  - [amd_gpu.md](https://github.com/netdata/netdata/blob/master/src/collectors/proc.plugin/integrations/amd_gpu.md)
  - [vllm.md](https://github.com/netdata/netdata/blob/master/src/go/plugin/go.d/collector/prometheus/integrations/vllm.md)
  - [retention](https://github.com/netdata/netdata/blob/master/docs/netdata-agent/sizing-netdata-agents/disk-requirements-and-retention.md)
  - [Prometheus export](https://github.com/netdata/netdata/blob/master/src/exporting/prometheus/README.md)
- **Glances:** [gpu.rst](https://github.com/nicolargo/glances/blob/develop/docs/aoa/gpu.rst); [exports](https://github.com/nicolargo/glances/tree/develop/glances/exports); [actions.rst](https://github.com/nicolargo/glances/blob/develop/docs/aoa/actions.rst).
- **btop:**
  - [README#gpu-compatibility](https://github.com/aristocratos/btop#gpu-compatibility); [osx collector](https://github.com/aristocratos/btop/blob/main/src/osx/btop_collect.cpp).
  - GPU support is not on by default on ARM64 Linux, so not on DGX Spark ([#1857](https://github.com/aristocratos/btop/issues/1857)).
- **nvtop:** https://github.com/Syllo/nvtop. GB10 memory shows N/A ([#531](https://github.com/Syllo/nvtop/issues/531)).
- **amdgpu_top:** https://github.com/Umio-Yasuno/amdgpu_top. Strix Halo per-process VRAM needs privilege ([#158](https://github.com/Umio-Yasuno/amdgpu_top/issues/158)).
- **macmon:** https://github.com/vladkens/macmon (`pipe`, `serve` on :9090 with `/json` and `/metrics`; the macOS 27 IOReport caveat). **asitop:** https://github.com/tlkh/asitop (sudo powermetrics; maintenance in question, [#86](https://github.com/tlkh/asitop/issues/86)).
- **dcgm-exporter and DCGM:**
  - [default-counters.csv](https://github.com/NVIDIA/dcgm-exporter/blob/main/etc/default-counters.csv)
  - DCGM support for GeForce is "limited functionality" (https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/getting-started.html)
  - A GB10 user found standard exporters "have nothing useful to scrape for memory" (https://forums.developer.nvidia.com/t/monitoring-nvidia-dgx-spark-gb10-with-prometheus-grafana/380283)
- **vLLM dashboards:** [examples/observability/prometheus_grafana](https://github.com/vllm-project/vllm/tree/main/examples/observability/prometheus_grafana).
- **AMD exporter:** https://instinct.docs.amd.com/projects/device-metrics-exporter/en/latest/ (no Ryzen AI mentioned).
- **Open WebUI admin:** analytics covers messages, tokens, model popularity and users, but no hardware data (https://docs.openwebui.com/features/administration/).
- **GPUStack:** [compatibility-check.md](https://github.com/gpustack/gpustack/blob/main/docs/user-guide/compatibility-check.md). Strix Halo is mis-sized ([#4848](https://github.com/gpustack/gpustack/issues/4848)).
- **llama-swap:** https://github.com/mostlygeek/llama-swap; [monitor_darwin.go](https://github.com/mostlygeek/llama-swap/blob/main/internal/perf/monitor_darwin.go).

**Proven telemetry sources per vendor, taken from what these tools ship:**
- NVIDIA: NVML (Glances, btop, nvtop, Beszel experimental) or `nvidia-smi` (Netdata, Beszel, sparkDash).
- AMD: amdgpu sysfs (`gpu_busy_percent`, `mem_info_vram_*`, `mem_info_gtt_*`, hwmon power), as in Beszel's [gpu_amd_linux.go](https://github.com/henrygd/beszel/blob/main/agent/gpu_amd_linux.go) and Netdata; or libdrm (amdgpu_top, nvtop).
- Apple: IOReport, sudoless (macmon, btop, Beszel experimental), or `powermetrics`, which needs sudo (asitop, Beszel).

**Gaps nobody fills well [inference, from the sources above]:**
- Memory fit against *live* unified memory.
- Linking a tok/s or TTFT symptom to its hardware cause (throttling, PSI, OOM, Xid).
- A cross-runtime view of model files on disk.
- Hardware benchmarks with regression baselines alongside LLM benchmarks.

---

### 3. Candidate features

Each feature lists the user problem, the evidence, the API or data it uses, the platforms it covers, its effort, and whether sparkDash has it.

#### F1. Model servers panel: auto-discovered, always on
- **Problem.** "Is my model server up? Which model is loaded, with what context, holding how much memory? How fast is it and how backed up?"
  - Today Sparkline shows the model name from the cmdline and GPU memory per process, but nothing from the server itself.
  - It reads `/metrics` only during the showcase benchmark.
- **Evidence:**
  - Ollama "add /metrics endpoint": 143 reactions, 48 comments, open since 2024 (https://github.com/ollama/ollama/issues/3144).
  - Ollama #17694 asks for running and queued requests, KV, memory and tok/s "similar to what vLLM provides" (https://github.com/ollama/ollama/issues/17694).
  - LM Studio "Show tokens/s": 28 👍 (https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/2337).
  - A vLLM TUI-monitor PR was attempted ([#32966](https://github.com/vllm-project/vllm/pull/32966)).
  - Netdata ships a vLLM collector. sparkDash, anakronox/spark-dash, niklasfrick/spark-dashboard and llama-swap all centre on this view (§2).
- **API and data:**
  - Section 1's endpoints:
    - vLLM and SGLang: `/metrics` gauges and histograms. Compute rates from `*_tokens_total`, and p50/p95 from the histogram `_bucket` deltas.
    - llama.cpp: `/props`, `/slots`, router `GET /models` `memory.effective`.
    - Ollama: `/api/ps` `size`, `size_vram`, `expires_at`, `context_length`.
    - LM Studio: `/api/v1/models` `loaded_instances`.
    - TabbyAPI: `/v1/status`.
    - KoboldCpp: `/api/extra/perf`.
    - exo: `/state`.
  - Discovery as in §1.
  - Join each server to its process (pid, container) to reuse the per-process memory Sparkline already collects. **[inference]** This gives "model X holds Y GiB" on servers that don't report memory themselves (vLLM, MLX).
- **Platforms:** N yes, A yes, M yes. The servers are HTTP and vendor-neutral; MLX and LM Studio cover the Mac.
- **Effort:** **M** for vLLM, SGLang, llama.cpp and Ollama with discovery; **L** for all twelve.
- **Notes.**
  - Per-endpoint API keys are needed for llama.cpp `--api-key` and LM Studio auth [L3, M4]. Store them like the agent token and mask them in samples, as `procs.py` already does for argv.
  - Show "not reported by this server" instead of zero, the same honesty rule Sparkline applies to hardware.
  - Show Ollama's `expires_at` as an unload countdown, which pairs with demand for idle unload: [llama.cpp #18189](https://github.com/ggml-org/llama.cpp/issues/18189), 18 reactions.
- **sparkDash:** yes.

#### F2. External notifications for the alerts Sparkline already raises
- **Problem.** "Tell me when something dies, overheats or fills up, even when no browser is open."
- **Evidence:**
  - Beszel "Webhook alerts / push notifications": 24 reactions ([#71](https://github.com/henrygd/beszel/issues/71)).
  - Beszel "Container/Docker Alerts": 25 👍 ([#716](https://github.com/henrygd/beszel/issues/716)).
  - Netdata "Alarms/alerts": 30 ([#88](https://github.com/netdata/netdata/issues/88)).
  - Every multi-host comparable ships notifications (§2). sparkDash's are opt-in, with Prometheus-style pending/firing/resolved states (README #alert-notifications).
- **API and data:**
  - **Apprise:** one URL per channel; BSD-2; about 150+ services ("more than 150" per [apprise-api](https://github.com/caronc/apprise-api); my count of the README table is about 181 [unverified count]). URLs such as `ntfy://`, `gotify://`, `discord://`, `slack://`, `tgram://`, `mailto://`, `json://`; Python `Apprise().add(url); notify(title, body)` (https://github.com/caronc/apprise).
  - **Native minimum, if Apprise's dependency footprint is unwelcome under the hash-pinned lock [inference]:**
    - **ntfy:** `POST https://host/topic` with `Title`, `Priority` (1–5) and `Tags` headers; Bearer or Basic auth (https://docs.ntfy.sh/publish/).
    - **Gotify:** `POST /message` with `X-Gotify-Key` (https://gotify.net/docs/pushmsg).
    - **Discord:** `POST /webhooks/{id}/{token}`; `content` up to 2000 characters; honour 429 `Retry-After` (https://docs.discord.com/developers/resources/webhook; https://docs.discord.com/developers/topics/rate-limits).
    - **Slack:** incoming webhook `{"text":…}`, 1 message per second per channel (https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/).
    - **Generic JSON webhook:** feeds Home Assistant's `/api/webhook/<id>` (https://www.home-assistant.io/docs/automation/trigger/), n8n and Node-RED.
  - Use the existing `for_s` hold time, with resolve messages and a "send test" button.
- **Platforms:** N, A and M all yes. This runs on the console, so it is platform-neutral.
- **Effort:** **S** native (ntfy, Discord, Slack, webhook); **S–M** with Apprise.
- **Notes.**
  - Sparkline's LLM benchmarks refuse non-LAN endpoints. Notifications would need a deliberate, documented exception for outbound HTTPS to ntfy.sh, Discord and Slack.
  - sparkDash pins each connection to the address it checked to stop DNS rebinding (README #alert-notifications). That is worth copying [inference].
  - Channel URLs are secrets: store them like tokens.
- **sparkDash:** yes (4 channels).

#### F3. Inference-aware alert rules
- **Problem.** "My server crashed, unloaded, or is drowning." Hardware thresholds don't catch any of these.
- **Evidence:**
  - sparkDash's notifiable conditions include "LLM unavailable" and "several models loaded while memory is busy" (README #alert-notifications).
  - Beszel's TCP/ICMP/HTTP checks request: 20 reactions ([#902](https://github.com/henrygd/beszel/issues/902)). Its uptime-monitoring request: 17 ([#463](https://github.com/henrygd/beszel/issues/463)).
- **API and data:** F1's series:
  - **Down:** `/health` not 200, or a 503 from vLLM on `EngineDeadError` [V5].
  - **Restarted:** the process start time changed. Sparkline already reads `starttime` in `/proc/<pid>/stat`.
  - **Backlog:** `vllm:num_requests_waiting`, `sglang:num_queue_reqs` or `llamacpp:requests_deferred` above N for T seconds.
  - **KV saturation:** `vllm:kv_cache_usage_perc` > 0.95, or a rising `vllm:num_preemptions_total`.
  - **Slow:** TTFT p95 above X.
  - **Model unloaded:** Ollama `/api/ps` empty, or llama.cpp `/models` status changes.
- **Platforms:** N, A and M all yes.
- **Effort:** **S** once F1 exists. The rules are new metric keys for the existing `AlertEngine`.
- **sparkDash:** partial ("LLM unavailable" and multi-model memory; no queue or KV rules found in the README).

#### F4. Prometheus / OpenMetrics `/metrics` export from the console
- **Problem.** "I already run Grafana and Prometheus. Let me keep Sparkline's numbers there, for longer, next to everything else."
- **Evidence:**
  - Ollama #3144 shows how hard users push for Prometheus (143 reactions).
  - Netdata, Glances, `macmon serve`, llama-swap and sparkDash all export.
  - Standard exporters don't produce GB10 memory: users write custom `/proc/meminfo` exporters (forum, §2). Sparkline already computes those values correctly.
- **API and data:**
  - **Format:** Prometheus text 0.0.4, `text/plain; version=0.0.4`. Prometheus 3 rejects a missing or invalid Content-Type (https://prometheus.io/docs/instrumenting/exposition_formats/; https://prometheus.io/docs/instrumenting/content_negotiation/).
  - **OpenMetrics status:** the project has moved into Prometheus, and 2.0 is an experimental release candidate (https://github.com/prometheus/OpenMetrics; https://prometheus.io/docs/specs/om/open_metrics_spec_2_0/).
  - **Naming** (https://prometheus.io/docs/practices/naming/): base units (`_bytes`, `_seconds`, `_celsius`, `_ratio`), `_total` on counters, and "prefer exporting a counter of joules" for power.
  - **Serving:** `prometheus_client.make_asgi_app()` mounts on the FastAPI console (https://prometheus.github.io/client_python/exporting/http/asgi/).
  - **Familiar names to align with:**
    - DCGM: `DCGM_FI_DEV_POWER_USAGE`, `DCGM_FI_DEV_GPU_UTIL`, `DCGM_FI_DEV_FB_USED` ([default-counters.csv](https://github.com/NVIDIA/dcgm-exporter/blob/main/etc/default-counters.csv)).
    - node_exporter hwmon, as `node_hwmon_*` names (https://github.com/prometheus/node_exporter).
- **Platforms:** N, A and M all yes.
- **Effort:** **S**, using a custom Collector over the console's live state. Re-export F1's model-server series too.
- **Notes.**
  - Keep bearer-token auth on it. Prometheus supports `authorization: credentials_file` [unverified: I did not read that doc; sparkDash's README shows the same pattern].
  - Use `{node, gpu}` labels and avoid high-cardinality labels such as pid.
- **sparkDash:** yes, opt-in.

#### F5. "Will it fit?" estimator against live free memory
- **Problem.** "Before I spend 20 minutes downloading and loading this model: will it fit with a 32k context on this box, right now, beside what's already loaded? On which node?"
- **Evidence:**
  - GPUStack mis-sizes Strix Halo as 512 MiB and blocks models that would fit ([#4848](https://github.com/gpustack/gpustack/issues/4848)).
  - On GB10, vLLM's `gpu_memory_utilization` was not respected during startup profiling and the host wedged ([vllm#46307](https://github.com/vllm-project/vllm/issues/46307), closed). An engine-startup memory collapse is still open ([vllm#56824](https://github.com/vllm-project/vllm/issues/56824)).
  - Ollama's memory prediction was fooled by the ZFS ARC: 26 reactions ([#5700](https://github.com/ollama/ollama/issues/5700)).
  - First-party tools already estimate, which shows the need: `lms load --estimate-only` (https://lmstudio.ai/docs/cli/local-models/load), the llama.cpp router's measured `memory` per model, and `accelerate estimate-memory` (https://huggingface.co/docs/accelerate/usage_guides/model_size_estimator).
  - None of sparkDash, Beszel, Netdata or btop has a fit check (§2).
- **API and data:**
  - **Weights:**
    - `GET https://huggingface.co/api/models/{repo}?expand[]=safetensors` returns parameter counts by dtype. Tested live: Qwen/Qwen3-8B returns `{"BF16": 8190735360}`.
    - Do **not** use `usedStorage`, which covers every file and revision.
    - The valid `expand` values are in [hf_api.py](https://github.com/huggingface/huggingface_hub/blob/main/src/huggingface_hub/hf_api.py).
    - For a local file, read the safetensors header with HTTP `Range`: an 8-byte little-endian u64 length, then the JSON of `{dtype, shape, data_offsets}` (https://huggingface.co/docs/safetensors/metadata_parsing).
    - GGUF: `?expand[]=gguf` returns `totalFileSize`, `context_length` and `architecture` (tested live by the research agent).
  - **Architecture:**
    - From `config.json`: `num_hidden_layers`, `num_key_value_heads`, `head_dim`, `max_position_embeddings`.
    - Or from GGUF keys: `{arch}.block_count`, `{arch}.attention.head_count_kv`, `{arch}.attention.key_length` / `value_length`, `{arch}.context_length`, `{arch}.attention.sliding_window` (https://github.com/ggml-org/ggml/blob/master/docs/gguf.md; [constants.py](https://github.com/ggml-org/llama.cpp/blob/master/gguf-py/gguf/constants.py)).
  - **KV cache:**
    - Formula: `tokens × Σ_layers n_kv_heads(l) × (d_k + d_v) × bytes`, i.e. about `2 × L × H_kv × d_head × bytes × tokens`.
    - vLLM's version is `page_bytes = num_kv_heads × block_size × (head_size + head_size_v) × dtype_size`, where MLA has `head_size_v = 0` ([kv_cache_interface.py](https://github.com/vllm-project/vllm/blob/main/vllm/v1/kv_cache_interface.py)).
    - llama.cpp: per-layer `n_embd_k_gqa = n_embd_head_k × n_head_kv(il)` ([llama-hparams.cpp](https://github.com/ggml-org/llama.cpp/blob/master/src/llama-hparams.cpp)).
    - Bytes per element: fp16/bf16 = 2, fp8 = 1, q8_0 = 1.0625, q4_0 = 0.5625 ([ggml-common.h](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-common.h)).
    - Sliding-window layers count `min(tokens, window)`.
    - Worked example [inference, arithmetic]: Qwen3-8B in bf16 needs 144 KiB per token, so 4.5 GiB at 32k, plus 15.3 GiB of weights.
  - **Budget per platform:**
    - **GB10:** `MemAvailable` minus headroom, with a warning that `--gpu-memory-utilization` (default 0.92, [cache.py](https://github.com/vllm-project/vllm/blob/main/vllm/config/cache.py)) is not a hard cap there.
    - **Strix Halo:** the TTM/GTT limit (`/sys/module/ttm/parameters/pages_limit`; "half the system memory" by default per [ROCm Ryzen docs](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/install/installryz/native_linux/install-ryzen.html); `mem_info_gtt_total` per https://docs.kernel.org/gpu/amdgpu/driver-misc.html).
    - **Mac:** the wired limit (`iogpu.wired_limit_mb`, per the [mlx-lm README](https://github.com/ml-explore/mlx-lm); MLX `max_recommended_working_set_size`, per [memory.cpp](https://github.com/ml-explore/mlx/blob/main/python/src/memory.cpp)).
    - **dGPU:** free VRAM from NVML or `mem_info_vram_*`.
  - **Calibration:** where the llama.cpp router's measured `memory.min/max` is available [L1, verified], show it next to the estimate.
- **Platforms:** N, A and M all yes. Getting each platform's budget right is the hard part.
- **Effort:** **M**. Do not try to cover activation and graph overhead exactly: show a range, such as the +10–20 % margin [accelerate docs say "add up to an additional 20%"], rather than one number.
- **sparkDash:** no (not found in its README).

#### F6. Installable mobile view (PWA) and a phone layout
- **Problem.** "Glance at my phone: is the box up, is the model serving, is it hot?" Ideally with push notifications.
- **Evidence:**
  - Beszel's PWA request: 7 reactions ([#84](https://github.com/henrygd/beszel/issues/84)), plus a push request ([#871](https://github.com/henrygd/beszel/issues/871)).
  - Netdata "Mobile App": 22 ([#2031](https://github.com/netdata/netdata/issues/2031)).
  - Open WebUI companion app: 51 ([#8414](https://github.com/open-webui/open-webui/issues/8414)).
  - sparkDash ships a PWA with a docked mobile tab bar.
- **API and data:**
  - **Manifest:** `name`/`short_name`, 192 px and 512 px icons, `start_url`, and a `display` of `standalone` or similar (https://web.dev/articles/install-criteria; https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable).
  - **HTTPS is required:** a plain-HTTP LAN IP is not a secure context (https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts), and service workers need one.
  - **Service worker:** MDN says it is not required to install, but Chrome's automatic prompt still wants a fetch handler (https://developer.chrome.com/blog/update-install-criteria).
  - **iOS 16.4+** home-screen web apps can receive Web Push (https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
  - **HTTPS path:**
    - `tailscale serve --bg --https=443 …` provisions a Let's Encrypt cert (https://tailscale.com/kb/1242/tailscale-serve; https://tailscale.com/kb/1153/enabling-https). The machine name then appears in public CT logs.
    - Sparkline's README currently documents `tailscale serve --http=9700`; it would need the `--https` form.
- **Platforms:** N, A and M all yes, in the browser.
- **Effort:** **S** for the manifest, icons and HTTPS docs. **M** for a real phone layout of the overview and model servers. **M** for Web Push as an F2 channel.
- **Notes.** The existing CSP (same-origin scripts) already allows a same-origin service worker [inference].
- **sparkDash:** yes.

#### F7. One throttling and pressure signal across vendors ("is it throttling?")
- **Problem.** Sparkline decodes NVML throttle reasons in plain English on GB10. A Mac or Strix Halo user needs the same answer.
- **Evidence:**
  - btop "Apple Silicon GPU": 39 👍 ([#701](https://github.com/aristocratos/btop/issues/701)).
  - nvtop AMD GTT memory ([#399](https://github.com/Syllo/nvtop/issues/399)).
  - Glances AMD GPU ([#993](https://github.com/nicolargo/glances/issues/993)).
  - A forum user with a wall meter reports running Sparks at a 1400–1700 MHz clock cap to save power (https://forums.developer.nvidia.com/t/it-makes-no-sense-to-me-anymore-to-run-my-sparks-above-a-1400-1700-mhz-gpu-clock/379389).
- **API and data:**
  - **NVIDIA:**
    - `nvmlDeviceGetCurrentClocksThrottleReasons` (now ClocksEventReasons) is "For all fully supported products" ([R470 NVML device queries](https://docs.nvidia.com/deploy/archive/R470/nvml-api/group__nvmlDeviceQueries.html)).
    - The NVML header says GeForce has "Limited Support" ([nvml.h via go-nvml](https://github.com/NVIDIA/go-nvml/blob/main/gen/nvml/nvml.h)).
  - **AMD:** `gpu_metrics` "include temperature, frequency, engines utilization, power consume, throttler status", plus `gpu_busy_percent` and `power1_cap` (https://docs.kernel.org/gpu/amdgpu/thermal.html).
  - **Mac:**
    - `ProcessInfo.thermalState`: `nominal`, `fair` ("slightly elevated"), `serious` ("high"), `critical` ("significantly impacting the performance… needs to cool down"), on macOS 10.10.3+ (Apple doc JSON, https://developer.apple.com/documentation/foundation/processinfo/thermalstate-swift.enum, verified).
    - CPU/GPU frequency and residency come from IOReport via macmon (https://github.com/vladkens/macmon).
  - **Memory pressure:** PSI on Linux (already used) and cgroup `memory.events` `oom_kill` (https://docs.kernel.org/admin-guide/cgroup-v2.html).
- **Platforms:** N yes (full). A yes (`throttler status` bit decoding varies by ASIC [unverified]). M partial: a coarse four-level state, no reasons.
- **Effort:** **M** per platform, as part of the collector port.
- **sparkDash:** partial ("GPU clock cap", throttle chips on NVIDIA).

#### F8. Whole-system power, energy per token, and honest cost
- **Problem.** "What does this cost me to run, and what does each million tokens cost?" Today's figure on GB10 is GPU-rail-only, which misleads.
- **Evidence:**
  - NVIDIA staff: "the wattage displayed measures only GPU power" (https://forums.developer.nvidia.com/t/dgx-spark-power-clarification/349668).
  - NVIDIA staff: "There is no method to monitor CPU power" on GB10 (https://forums.developer.nvidia.com/t/help-needed-how-to-enable-grace-cpu-power-telemetry-on-dgx-spark-gb10/360631).
  - A wall-meter user: nvidia-smi accounts for "~12-27% of the real draw" (forum thread linked in F7).
  - Beszel power requests: [#148](https://github.com/henrygd/beszel/issues/148), [#1796](https://github.com/henrygd/beszel/issues/1796); both low-reaction.
  - sparkDash shows Wh per output token and a "Cost compare" page against hosted-model prices.
- **API and data:**
  - **NVIDIA:** NVML `nvmlDeviceGetTotalEnergyConsumption` (mJ, "Volta or newer fully supported devices") and `nvmlDeviceGetPowerUsage` (nvml.h above).
  - **AMD APU:** `power1_average` is SoC power and includes the CPU on APUs (https://docs.kernel.org/gpu/amdgpu/thermal.html, verified). That makes it close to package power on Strix Halo [inference].
  - **x86 CPU:** RAPL `energy_uj` (https://docs.kernel.org/power/powercap/powercap.html) has been root-only since the CVE-2020-8694 fix ([commit 949dd01](https://github.com/torvalds/linux/commit/949dd0104c496fa7c14991a23c03c62e44637e71)). It needs a udev or tmpfiles chmod.
  - **Mac:** macmon reports `all_power` and `sys_power` sudoless. macOS 27 broke one counter source and macmon worked around it (https://github.com/vladkens/macmon). powermetrics values "are estimated" (https://keith.github.io/xcode-man-pages/powermetrics.1.html).
  - **Smart plug (ground truth, any platform):**
    - Shelly Gen2 `GET /rpc/Switch.GetStatus?id=0` → `apower` (W), `aenergy.total` (Wh) (https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch).
    - Tasmota `Status 8` → `ENERGY.Power` / `Total` (https://tasmota.github.io/docs/Commands/; https://tasmota.github.io/docs/JSON-Status-Responses/).
    - A Home Assistant sensor.
  - **Energy per token:** Δjoules ÷ Δ`generation_tokens_total` from F1.
- **Platforms:** N yes (GPU only; whole-system needs a plug). A yes (SoC). M yes (macmon/IOReport).
- **Effort:** **M**: a source abstraction, a plug poller, and J/token once F1 exists. **S** for the quick fix: label today's GB10 cost "GPU rail only".
- **sparkDash:** partial (fleet energy, Wh per token, Cost compare; no smart-plug source found).

#### F9. Model storage inventory: "which models are eating my disk?"
- **Problem.** Models are tens to hundreds of GB each, spread across the HF cache, Ollama, llama.cpp and LM Studio. Users want to see what is there, what is unused, and what is half-downloaded, and to free space safely.
- **Evidence:**
  - Ollama "Please don't clutter the user home directory": 192 reactions ([#228](https://github.com/ollama/ollama/issues/228)).
  - llama-swap "Web UI … model management": 12 ([#590](https://github.com/mostlygeek/llama-swap/issues/590)).
  - The HF CLI gained `hf cache ls/rm/prune/verify`.
- **API and data:**
  - **HF cache:** `huggingface_hub.scan_cache_dir()` returns per-repo `size_on_disk`, `last_accessed` and revisions, and `delete_revisions(...).expected_freed_size_str` previews a delete. Blobs shared via Xet make per-repo sizes logical (https://huggingface.co/docs/huggingface_hub/guides/manage-cache).
  - **Ollama:** `GET /api/tags` sizes; `DELETE /api/delete` (https://github.com/ollama/ollama/blob/main/docs/api.md).
  - **llama.cpp router:** `GET /models`, `DELETE /models?model=` [L1].
  - **LM Studio:** `lms ls --json` (https://lmstudio.ai/docs/cli/local-models/ls).
  - Join on F1 to flag "loaded now".
- **Platforms:** N, A and M all yes.
- **Effort:** **M** read-only. Deleting is more, because it adds state-changing endpoints; the agent today is read-only apart from benchmarks [inference].
- **Notes.** Sparkline's agent runs under `ProtectSystem=strict` as the `sparkline` user. Reading other users' `~/.cache/huggingface` needs the path configured and group read access [inference].
- **sparkDash:** no (not found).

#### F10. Usage history per model: tokens, uptime, peak tok/s
- **Problem.** "How much did I actually use each model this week? Was the server up overnight? What is its normal tok/s?"
- **Evidence:**
  - Open WebUI admin analytics (messages, tokens, model popularity; https://docs.openwebui.com/features/administration/) and its open "enh: analytics" request, 24 👍 ([#21675](https://github.com/open-webui/open-webui/issues/21675)).
  - sparkDash "Token totals (per model, hourly / daily)" and "daily peak".
- **API and data:**
  - Counter deltas from F1 (`*_generation_tokens_total`, `*_prompt_tokens_total`, `vllm:request_success_total`), stored in Sparkline's existing 10 s / 60 s rollups.
  - Uptime from F1's health polls.
  - Ollama exposes no counters [O4], so its usage can only come from proxying or the benchmarks [inference].
- **Platforms:** N, A and M all yes, wherever the server exposes counters.
- **Effort:** **S** once F1 exists.
- **sparkDash:** yes.

#### F11. Show why a run slowed: annotate inference charts with hardware events
- **Problem.** "TTFT doubled at 14:02. Why?" Today the answer is spread across separate tabs. The causes are:
  - throttling (thermal or power)
  - memory pressure or swap
  - an OOM kill
  - a GPU Xid error
  - another process grabbing memory
  - a server restart
- **Evidence:**
  - [inference] No comparable tool links the two. sparkDash's "health findings" list Xid and OOM events but don't place them on the LLM charts (README #features).
  - Sparkline's uncommitted alert-context work, which snapshots the top consumers when an alert fires, is a first step.
- **API and data:**
  - Sparkline's existing throttle decode, PSI, process table and event timeline.
  - F1's latency series.
  - cgroup `memory.events` `oom_kill` (https://docs.kernel.org/admin-guide/cgroup-v2.html).
  - NVIDIA Xid messages in the kernel log (https://docs.nvidia.com/deploy/xid-errors/index.html). [unverified] I could not read the code list or the log format; the page body did not render.
- **Platforms:** N yes; A yes (no Xid equivalent researched); M partial (`thermalState` and memory pressure only).
- **Effort:** **M**.
- **sparkDash:** no (separate panels).

#### F12. Home Assistant sensors via MQTT discovery
- **Problem.** "Show the Spark's power and model status on my Home Assistant dashboard, and automate on it" (for example, turn on a fan, or cut the plug when idle).
- **Evidence:**
  - sparkDash added MQTT "useful with Home Assistant, Node-RED, Telegraf" (README #mqtt).
  - Glances exports MQTT ([exports](https://github.com/nicolargo/glances/tree/develop/glances/exports)).
  - Beszel lists MQTT among its Shoutrrr services.
  - Demand-specific reaction counts were not found.
- **API and data:**
  - Discovery topic `homeassistant/<component>/<node_id>/<object_id>/config`, entities with `unique_id` and `device`, and the `homeassistant/status` birth message (https://www.home-assistant.io/integrations/mqtt/).
  - Sensor `device_class` `power` / `energy`, with `state_class` `measurement` / `total_increasing` (https://www.home-assistant.io/integrations/sensor/).
- **Platforms:** N, A and M all yes.
- **Effort:** **M**. It needs an MQTT client dependency and broker configuration.
- **sparkDash:** yes (plain MQTT; whether it uses HA discovery was not checked).

#### F13. Read-only share link and node groups
- **Problem.**
  - "Show my cluster on the wall or to a friend without handing out the admin token."
  - "Group the Spark pair separately from the Mac and the RTX box."
- **Evidence:**
  - Beszel "Public dashboard": 37 reactions ([#613](https://github.com/henrygd/beszel/issues/613)).
  - Beszel "Tagging/grouping systems": 40 reactions ([#87](https://github.com/henrygd/beszel/issues/87)).
  - Netdata "Authentication support": 59 ([#70](https://github.com/netdata/netdata/issues/70)).
- **API and data:** Sparkline's existing session model, plus a second, read-only token scope. [inference] It must not reach benchmark or acknowledge endpoints.
- **Platforms:** N, A and M all yes.
- **Effort:** **S** for groups; **S–M** for the read-only scope.
- **sparkDash:** a single bearer token only (`SPARKDASH_TOKEN`).

#### F14. Model load/unload controls (API-only, no shell)
- **Problem.** "Unload the idle model to free memory for a fine-tune", without SSHing in.
- **Evidence:**
  - vLLM "Support Multiple Models": 110 reactions ([#299](https://github.com/vllm-project/vllm/issues/299)).
  - vLLM load/unload API: 23 ([#5491](https://github.com/vllm-project/vllm/issues/5491)).
  - GPUStack "Unload unused models": 3 ([#1429](https://github.com/gpustack/gpustack/issues/1429)).
  - sparkDash launchers and llama-swap both offer this.
- **API and data:**
  - Ollama: `keep_alive: 0` unloads (https://github.com/ollama/ollama/blob/main/docs/api.md).
  - llama.cpp router: `POST /models/load|unload` [L1].
  - LM Studio: `POST /api/v1/models/load|unload` [M1].
  - vLLM sleep: `vllm:engine_sleep_state` exists [V1]; the control endpoints are dev-mode only [unverified].
- **Platforms:** N, A and M all yes.
- **Effort:** **M**.
- **Notes.** [inference] This changes Sparkline's "monitor plus whitelisted benchmarks" stance. Keep it to these HTTP APIs, behind confirmation, and never run scripts. That is the opposite choice from sparkDash's `start.sh` launchers.
- **sparkDash:** yes (shell launchers).

#### F15. Multi-GPU and discrete-VRAM views (prerequisite polish)
- **Problem.** "On my 2×3090 or 4×RTX box, which GPU is which model on, and how full is each card's VRAM?"
  - Sparkline currently charts only GPU 0.
  - Its memory view assumes unified memory (README "Limitations").
- **Evidence:**
  - sparkDash added per-GPU graphs on multi-GPU hosts (v2.30.0) and separate RAM and VRAM panels.
  - DCGM's GeForce support is limited, so NVML-direct is the reliable path (https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/getting-started.html).
- **API and data:**
  - NVML per-device `GetMemoryInfo`, `GetComputeRunningProcesses`, power, fan, and PCIe throughput (support statements: R470 NVML reference above; GeForce "Limited Support" per nvml.h).
  - amdgpu `mem_info_vram_used` / `_total`, `mem_info_gtt_used` / `_total`, `pcie_bw` (https://docs.kernel.org/gpu/amdgpu/driver-misc.html, verified).
- **Platforms:** N yes; A yes; M not applicable (single unified GPU).
- **Effort:** **M** to **L** (the UI assumes one GPU).
- **sparkDash:** yes.

---

### 4. Ranked top 10 by everyday impact

Ranking weighs how often a user would hit the problem, how clear the demand evidence is, and whether it works on all three platforms. Effort is noted but does not drive the order [inference].

| # | Feature | Why it ranks here | Platforms | Effort |
|---|---|---|---|---|
| 1 | **F1 Model servers panel**: auto-discovered; up/down, model, context, memory, tok/s, queue, KV, TTFT | Answers the daily questions directly. Every server exposes the data. It is the core of the closest competitor. | N A M | M (4 servers) → L |
| 2 | **F2 + F3 Notifications**, including inference-aware rules (server down, model unloaded, backlog, KV full) | The most-requested table stake. The alert engine already exists. "Tell me when something dies" | N A M | S + S |
| 3 | **F5 Will-it-fit estimator** against live unified/VRAM/wired/GTT budgets | Avoids long failed loads and wedged hosts (vllm#46307, gpustack#4848). No monitoring peer has it. | N A M | M |
| 4 | **F7 Cross-vendor throttling and pressure state** | "Is it throttling?" is Sparkline's signature answer on GB10, so it must carry over (NVML reasons, amdgpu `gpu_metrics`, macOS `thermalState`) | N A, M partial | M per platform |
| 5 | **F6 Phone layout + PWA + HTTPS guidance** | Most "is it up?" checks happen away from the desk. Needs HTTPS (Tailscale `--https`). | N A M | S → M |
| 6 | **F8 Whole-system power, J/token, honest cost** | Today's GB10 cost covers only the GPU rail (NVIDIA staff). APU and Mac sources exist, and smart plugs give ground truth. | N A M | S (label) → M |
| 7 | **F4 Prometheus `/metrics` export** | Cheap. Lets Grafana users adopt Sparkline without giving anything up. GB10 memory is otherwise unexportable. | N A M | S |
| 8 | **F9 Model storage inventory** | Model files are the biggest consumers of disk. Sources: HF cache scan, Ollama tags, llama.cpp router, `lms ls`. No peer has a cross-runtime view. | N A M | M |
| 9 | **F10 Usage history per model** (tokens per day, uptime, peak tok/s) | Builds directly on F1 counters. Matches Open WebUI's analytics demand. | N A M | S after F1 |
| 10 | **F11 Cause annotations on inference charts** (throttle, PSI, OOM kill, restart) | A differentiator. Builds on Sparkline's existing alert context and honest telemetry. | N A, M partial | M |

Just below the line:
- F13: read-only link and groups. Cheap; Beszel has 37 and 40 reactions on these.
- F15: multi-GPU views. Necessary for RTX boxes, but platform plumbing rather than a feature.
- F12: Home Assistant MQTT.
- F14: load/unload. Useful, but changes the security posture.

---

### 5. Could not verify, or unreachable

- **NVML:** the current docs.nvidia.com reference page returned 404. Support statements come from the R470 archive and `nvml.h` in NVIDIA/go-nvml.
  - Whether GeForce/RTX returns `TotalEnergyConsumption` and throttle reasons in practice: the docs say only "Limited Support".
  - [unverified] that power usage works on consumer RTX.
- **NVIDIA Xid:** the Xid documentation page did not render its body, so codes and log format are unverified.
- **NIM:** the current 2.x metric names; only 1.13's page was readable.
- **LM Studio:** official default port (only examples show 1234), any health endpoint, and whether `/v1/models` needs the token. Its source is closed.
- **vLLM:**
  - the address `host=None` binds to
  - that `--disable-log-stats` removes the engine metrics (inferred from `async_llm.py`)
  - the load/sleep control endpoints outside dev mode
- **llama.cpp:** whether polling `/slots` resets the idle-sleep timer. `/slots` is not on the README's exempt list.
- **KoboldCpp:** whether `/api/extra/perf` requires the password. **Ollama:** what `OLLAMA_AUTH` does on the server.
- **psutil on macOS:** that per-process `net_connections()` works for same-user processes without root is inferred from source, not documented. **Linux:** the inode-to-pid mapping without privilege.
- **AMD:**
  - decoding the `gpu_metrics` throttler bits per ASIC
  - RAPL naming and permissions on Zen
  - whether AMD Device Metrics Exporter supports Ryzen AI / Strix Halo (not mentioned in its docs)
- **dcgm-exporter:** its usefulness on GB10 and its label set (secondary sources only).
- **Apple:**
  - `powermetrics` needing root is stated only by third-party tools
  - the `recommendedMaxWorkingSetSize` page needs JavaScript
  - iOS Add-to-Home-Screen behaviour over plain HTTP
- **Apprise:** no official service count; about 181 is a count of README table rows, and "more than 150" is apprise-api's claim.
- **Comparables:**
  - DGX Dashboard's full metric list, retention and authentication
  - anakronox/spark-dash PWA and benchmark support
  - whether sparkDash's MQTT uses Home Assistant discovery
- **Prometheus:** the `authorization.credentials_file` scrape option (from memory and sparkDash's README, not Prometheus docs). The Alertmanager receiver list.
- **Demand counts:** cover issues only, not GitHub Discussions, where Open WebUI and others take many requests. The GitHub search API rate-limited mid-run, so some vLLM and Netdata topic searches are incomplete.
- **Fine-tuning users:** training-job telemetry (loss, step rate, checkpoints) was out of scope and not researched.

#### Source keys used in §1
- **V (vLLM):**
  - V1 [loggers.py](https://github.com/vllm-project/vllm/blob/main/vllm/v1/metrics/loggers.py)
  - V5 [instrumentator/health.py](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/serve/instrumentator/health.py)
  - V6 [instrumentator/metrics.py](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/serve/instrumentator/metrics.py)
  - V7 [middleware/authenticate.py](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/serve/middleware/authenticate.py)
  - V9 [cli_args.py](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/common/cli_args.py)
  - V10 [engine/protocol.py](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/serve/engine/protocol.py)
  - V11 [async_llm.py](https://github.com/vllm-project/vllm/blob/main/vllm/v1/engine/async_llm.py)
- **S (SGLang):**
  - S1 [http_server.py](https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/entrypoints/http_server.py)
  - S2 [metrics_collector.py](https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/observability/metrics_collector.py)
  - S3 [auth.py](https://github.com/sgl-project/sglang/blob/main/python/sglang/srt/utils/auth.py)
  - S4 [server arguments](https://docs.sglang.io/advanced_features/server_arguments.html)
- **L (llama.cpp):**
  - L1 [server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
  - L2 [common.h](https://github.com/ggml-org/llama.cpp/blob/master/common/common.h)
  - L3 [server-http.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/server-http.cpp)
  - L4 commit b42b7e6 "server: use port 9931 by default (#30159)"
- **O (Ollama):**
  - O1 [docs/api.md](https://github.com/ollama/ollama/blob/main/docs/api.md)
  - O3 [api/types.go](https://github.com/ollama/ollama/blob/main/api/types.go)
  - O4 [server/routes.go](https://github.com/ollama/ollama/blob/main/server/routes.go)
  - O5 [envconfig/config.go](https://github.com/ollama/ollama/blob/main/envconfig/config.go)
- **M (LM Studio):**
  - M1 [REST overview](https://lmstudio.ai/docs/developer/rest)
  - M2 [list models](https://lmstudio.ai/docs/developer/rest/list)
  - M3 [endpoints](https://lmstudio.ai/docs/developer/rest/endpoints)
  - M4 [authentication](https://lmstudio.ai/docs/developer/core/authentication)
  - M5 [server start](https://lmstudio.ai/docs/cli/serve/server-start)
  - M6 [lms ps](https://lmstudio.ai/docs/cli/local-models/ps)
- **X (mlx-lm):**
  - X1 [server.py](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py)
  - X2 [SERVER.md](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md)
- **T (TGI):**
  - T1 [README](https://github.com/huggingface/text-generation-inference/blob/main/README.md)
  - T3 [launcher main.rs](https://github.com/huggingface/text-generation-inference/blob/main/launcher/src/main.rs)
  - T4 [router server.rs](https://github.com/huggingface/text-generation-inference/blob/main/router/src/server.rs)
  - T5 [router lib.rs](https://github.com/huggingface/text-generation-inference/blob/main/router/src/lib.rs)
  - T6 [Dockerfile](https://github.com/huggingface/text-generation-inference/blob/main/Dockerfile)
- **R (TensorRT-LLM):**
  - R1 [openai_server.py](https://github.com/NVIDIA/TensorRT-LLM/blob/main/tensorrt_llm/serve/openai_server.py)
  - R2 [serve.py](https://github.com/NVIDIA/TensorRT-LLM/blob/main/tensorrt_llm/commands/serve.py)
  - R4 [trtllm-serve docs](https://nvidia.github.io/TensorRT-LLM/commands/trtllm-serve/trtllm-serve.html)
- **N (NIM):**
  - N1 [1.13 observability](https://docs.nvidia.com/nim/large-language-models/1.13.0/observability.html)
  - N2 [architecture](https://docs.nvidia.com/nim/large-language-models/latest/reference/architecture.html)
- **E (exo):**
  - E2 [api/main.py](https://github.com/exo-explore/exo/blob/main/src/exo/api/main.py)
  - E3 [state.py](https://github.com/exo-explore/exo/blob/main/src/exo/shared/types/state.py)
  - E4 [main.py](https://github.com/exo-explore/exo/blob/main/src/exo/main.py)
  - E5 [listening_socket.py](https://github.com/exo-explore/exo/blob/main/src/exo/api/listening_socket.py)
