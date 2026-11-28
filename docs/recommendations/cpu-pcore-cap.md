# Cap the performance cores at 3000 MHz (`cpu-pcore-cap`)

Measured on a real NVIDIA DGX Spark (GB10) with [`measure.py`](measure.py).

## Environment

- **Date:** 2026-11-28
- **Hardware:** NVIDIA DGX Spark (GB10)
- **Software:** Kernel `7.0.0-1019-nvidia`, NVIDIA driver `580.178.04`, vLLM `0.27.1` serving `nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (`--speculative_config.method dspark`)
- **Other settings:** GPU clock capped at `2200 MHz` (`nvidia-lock-clocks.service`), `gdm` stopped

## Method

```sh
sudo python3 docs/recommendations/measure.py cpu-pcore-cap --found off \
  --base-url http://127.0.0.1:8000 \
  --model nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4
```

Four alternating 8-minute arms (uncapped `3900 MHz`, capped `3000 MHz` on the 10 Cortex-X925 performance-core policies `policy5`–`policy9` and `policy15`–`policy19`, uncapped, capped; 944 two-second samples). Each arm ran 6 single-stream decode requests (`max_tokens=400`), 1 cold prefill (`6,035` prompt tokens), and 4 concurrent streams until the arm ended. Tail means are over the final `120 s` of each arm. **Failed requests:** `0`.

## Per-arm results

| Arm | State | Peak P-core freq | Hottest zone (tail mean / peak) | GPU temp (tail mean) | GPU power (tail mean) | Single-stream decode | Cold prefill (6,035 tok) | 4-stream soak |
|---|---|---|---|---|---|---|---|---|
| 1 | Uncapped (`3900 MHz`) | `3900 MHz` | `74.3 °C` / `75.8 °C` | `62.5 °C` | `27.4 W` | `108.5 tok/s` | `5872 tok/s` | `212.9 tok/s` (245 req) |
| 2 | Capped (`3000 MHz`) | `3000 MHz` | `68.8 °C` / `69.4 °C` | `64.0 °C` | `27.7 W` | `107.6 tok/s` | `5791 tok/s` | `213.0 tok/s` (244 req) |
| 3 | Uncapped (`3900 MHz`) | `3900 MHz` | `72.6 °C` / `80.1 °C` | `61.8 °C` | `27.5 W` | `107.7 tok/s` | `5820 tok/s` | `213.5 tok/s` (245 req) |
| 4 | Capped (`3000 MHz`) | `3000 MHz` | `61.5 °C` / `71.8 °C` | `56.7 °C` | `26.6 W` | `110.7 tok/s` | `5840 tok/s` | `213.1 tok/s` (245 req) |

Mean GPU utilisation in the tail window was `94.8–94.9 %` across all four arms. Fan speed stepped up between the first pair and the second pair (`2105 / 2119 RPM` in arms 1–2 vs `2631 / 2614 RPM` in arms 3–4), and `load1_mean` was higher in arm 3 (`2.37` vs `1.16–1.47`).

## Findings

- **Did the setting take effect?** Yes: peak P-core `scaling_cur_freq` was `3000 MHz` in both capped arms and `3900 MHz` in both uncapped arms.
- **Thermal impact:** Both candidate arms were cooler than both control arms (`68.8 °C` / `61.5 °C`, mean `65.2 °C`, vs `74.3 °C` / `72.6 °C`, mean `73.5 °C` — **8.3 °C** lower across the run). Within the matched fan-speed pairs, capping cooled the hottest zone by `5.5 °C` in arms 1–2 and `11.1 °C` in arms 3–4.
- **Throughput impact:** Single-stream decode (`108.1` → `109.1 tok/s`), 4-stream soak decode (`213.2` → `213.0 tok/s`), and cold prefill (`5846` → `5815 tok/s`, `-0.5 %`, smaller than the `52 tok/s` gap between control arms) showed no measurable loss.
