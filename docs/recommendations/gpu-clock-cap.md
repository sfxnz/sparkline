# Cap the GPU clock at 2200 MHz (`gpu-clock-cap`)

Measured on a real NVIDIA DGX Spark (GB10) with [`measure.py`](measure.py).

## Environment

- **Date:** 2026-11-27
- **Hardware:** NVIDIA DGX Spark (GB10)
- **Software:** Kernel `7.0.0-1019-nvidia`, NVIDIA driver `580.178.04`, vLLM `0.27.1` serving `nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (`--speculative_config.method dspark`)
- **Other settings:** CPU P-cores uncapped (`3900 MHz`), `gdm` stopped

## Method

```sh
sudo python3 docs/recommendations/measure.py gpu-clock-cap --found on \
  --base-url http://127.0.0.1:8000 \
  --model nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4
```

Four alternating 8-minute arms (capped at 2200 MHz via `nvidia-smi -lgc 0,2200`, uncapped via `nvidia-smi -rgc`, capped, uncapped; 946 two-second samples). Each arm ran 6 single-stream decode requests (`max_tokens=400`), 1 cold prefill (`6,035` prompt tokens), and 4 concurrent streams until the arm ended. Tail means are over the final `120 s` of each arm. **Failed requests:** `0`.

## Per-arm results

| Arm | State | Peak GPU clock | Hottest zone (tail mean / peak) | GPU temp (tail mean) | GPU power (tail mean) | Single-stream decode | Cold prefill (6,035 tok) | 4-stream soak |
|---|---|---|---|---|---|---|---|---|
| 1 | Capped (`2200 MHz`) | `2184 MHz` | `69.0 °C` / `72.0 °C` | `59.0 °C` | `27.0 W` | `110.8 tok/s` | `5831 tok/s` | `213.2 tok/s` (246 req) |
| 2 | Uncapped | `2509 MHz` | `78.8 °C` / `81.3 °C` | `69.0 °C` | `44.8 W` | `108.9 tok/s` | `6187 tok/s` | `213.0 tok/s` (245 req) |
| 3 | Capped (`2200 MHz`) | `2184 MHz` | `71.2 °C` / `80.2 °C` | `60.0 °C` | `27.3 W` | `107.8 tok/s` | `5785 tok/s` | `212.5 tok/s` (245 req) |
| 4 | Uncapped | `2509 MHz` | `78.5 °C` / `81.4 °C` | `69.6 °C` | `45.0 W` | `108.9 tok/s` | `6148 tok/s` | `213.6 tok/s` (246 req) |

Mean GPU utilisation in the tail window was `94.8–94.9 %` across all four arms, and mean `load1` was `1.15–1.39`. Fan speed was nearly constant (`2621–2629 RPM` capped vs `2637–2638 RPM` uncapped).

## Findings

- **Did the setting take effect?** Yes: peak SM clock stayed at `2184 MHz` in both capped arms and reached `2509 MHz` in both uncapped arms.
- **Thermal and power impact:** Capping at 2200 MHz cut sustained GPU rail power by **39.6 %** (`44.9 W` → `27.1 W`), lowered GPU temperature by **9.8 °C** (`69.3 °C` → `59.5 °C`), and lowered the hottest thermal zone by **8.6 °C** (`78.7 °C` → `70.1 °C`). Both candidate arms beat both control arms by far more than control-to-control variance.
- **Throughput impact:** Single-stream decode (`108.9` → `109.3 tok/s`) and 4-stream soak decode (`213.3` → `212.8 tok/s`) were unchanged within run-to-run variance. Cold prefill slowed by **5.8 %** (`6167` → `5808 tok/s`), consistent with prefill being compute-bound.
