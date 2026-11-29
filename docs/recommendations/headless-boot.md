# Boot without the desktop (`headless-boot`)

Measured on a real NVIDIA DGX Spark (GB10) with [`measure.py`](measure.py).

## Environment

- **Date:** 2026-11-28
- **Hardware:** NVIDIA DGX Spark (GB10)
- **Software:** Kernel `7.0.0-1019-nvidia`, NVIDIA driver `580.178.04`, GNOME Display Manager (`gdm.service`)
- **Session state:** Idle machine at the GDM login screen (`gdm` stopped vs `gdm` started, with no signed-in desktop session)

## Method

```sh
sudo python3 docs/recommendations/measure.py headless-boot --found on --arm-s 120
```

Four alternating 2-minute arms (`gdm` stopped, `gdm` started, `gdm` stopped, `gdm` started; 236 two-second samples) with no model server running. Tail means are over each `120 s` arm.

## Per-arm results

| Arm | State | Desktop cgroup memory (`gdm` + session scopes) | `MemAvailable` (tail mean) | GPU power (tail mean) | Peak GPU clock |
|---|---|---|---|---|---|
| 1 | Headless (`gdm` stopped) | `0.0 MB` (`0 B`) | `120,685,260 KiB` (`115.10 GiB`) | `4.38 W` | `208 MHz` |
| 2 | Desktop (`gdm` started) | `311.0 MB` (`296.6 MiB`) | `120,510,676 KiB` (`114.93 GiB`) | `4.57 W` | `2190 MHz` |
| 3 | Headless (`gdm` stopped) | `0.0 MB` (`0 B`) | `120,791,064 KiB` (`115.20 GiB`) | `4.38 W` | `851 MHz` |
| 4 | Desktop (`gdm` started) | `195.9 MB` (`186.8 MiB`) | `120,559,068 KiB` (`114.97 GiB`) | `4.51 W` | `2190 MHz` |

## Findings

- **Memory reclaimed at the login screen:** Stopping `gdm` reclaimed `253.5 MB` (`241.7 MiB`) of desktop cgroup memory and increased `MemAvailable` by **0.19 GiB** (`114.95 GiB` → `115.15 GiB`) on average, with both `gdm`-stopped arms ahead of both `gdm`-started arms.
- **Caveat vs community claims:** Owners who report `2 to 3 GB` reclaimed are measuring an active signed-in GNOME desktop session (compositor, shell extensions, browser or desktop apps), whereas this run measured only the idle GDM login screen (`gdm.service` without a logged-in user). A cold reboot into `multi-user.target` also avoids starting desktop background services from boot.
