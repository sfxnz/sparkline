# Supported Hardware

Sparkline is built for NVIDIA DGX Spark (GB10) clusters and tested against platform fixtures in `server/tests/fixtures/platforms/` for Linux GPU workstations and x86 servers. Every metric shown in the UI reflects what the hardware reports; unsupported counters are labelled `"not reported by this hardware"` instead of showing zero.

## Verified Platforms

| Platform Fixture | Hardware Profile | Verification Source | Notes |
|---|---|---|---|
| `gb10` | **NVIDIA DGX Spark (GB10)**, 1x single node or 2x ConnectX-7 cluster (aarch64, 10x Cortex-X925 P-cores + 10x Cortex-A725 E-cores, 128 GB unified memory, 2x 200G RoCE rails, NVMe) | Live hardware capture (`synthesized: false`) | Primary target. Tracks unified memory breakdown, ConnectX-7 RDMA + netdev counters, NVFP4 GEMM, NCCL, RDMA, and one-click GB10 recommendations. |
| `workstation` | **Multi-GPU x86 NVIDIA Workstation** (4x NVIDIA RTX 6000 Ada Generation, 48 GB GDDR6 each, 251 GiB system RAM, vLLM TP=4) | Synthesized from NVML v1 API docs (`synthesized: true`) | Separates dedicated per-GPU VRAM from system RAM and charts every GPU. GPU benchmarks target GPU 0; model fit estimates cover one GPU at a time. |
| `intel-hybrid` | **Intel Hybrid x86 Desktop / Server** (13th Gen Intel Core i9-13900K, Raptor Lake, `coretemp` sensors, no NVIDIA driver) | Synthesized from Linux 6.14 sysfs/kernel sources (`synthesized: true`) | Groups performance and efficiency cores apart via kernel `cpu_core`, `cpu_atom`, and `cpu_lowpower` perf PMUs. Host telemetry works without a GPU. |
| `amd-threadripper` | **AMD Ryzen Threadripper / Zen Workstation** (Threadripper PRO 7975WX, 32 cores / 64 threads, Zen 4, `k10temp` Tctl and Tccd1-4 sensors, no NVIDIA driver) | Synthesized from Linux 6.14 sysfs/kernel sources (`synthesized: true`) | Shows all cores in one group (SMT threads counted as cores) and reads `k10temp` package and CCD temperatures. Host telemetry works without a GPU. |

## Platform Behavior Notes

- **Unified memory vs. discrete VRAM:** On GB10, CPU and GPU share one memory pool; Sparkline tracks GPU-allocated, anonymous, page cache, shared, kernel, swap, and PSI pressure together. On discrete-GPU workstations, the Memory tab separates per-GPU VRAM from system RAM.
- **CPU core grouping:** ARM big.LITTLE (GB10) and Intel hybrid CPUs split performance and efficiency cores in the CPU heatmap. Other x86 CPUs, including AMD parts that mix Zen 5 and Zen 5c cores, display all cores as one group.
- **Multi-GPU benchmarks:** The GPU tab monitors every NVIDIA GPU reported by NVML. Containerized GPU benchmarks (`gpu-matmul`, `mem-bandwidth`, `thermal-soak`) target one GPU per node. `nccl-allreduce` and `rdma-bw-lat` require two nodes.
- **Non-NVIDIA Linux hosts:** The agent collects CPU, memory, disk, network, thermal, and process metrics without an NVIDIA driver. Missing NVML is reported cleanly without errors.

## Contribute Your Machine Recording

Support for discrete NVIDIA cards, AMD GPUs, and additional Linux boards grows from real machine recordings. `sparkline-capture` runs read-only without root, redacts identifying values (hostnames, IPs, MACs, serials, UUIDs, usernames, and private Hugging Face paths), and writes a clean `recording.tgz` archive.

1. Run the capture tool as your normal user (do not use `sudo`):

   ```sh
   uvx --from 'git+https://github.com/sfxnz/sparkline#subdirectory=server' sparkline-capture
   ```

2. Inspect the generated directory before sharing. See [Record your machine](record-your-machine.md) for the exact redaction rules and the files to review.
3. Open a [Machine Recording issue](https://github.com/sfxnz/sparkline/issues/new?template=machine-recording.yml), paste the command summary, and attach `recording.tgz`.
