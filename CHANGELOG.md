# Changelog

This file lists the notable changes in each Sparkline release. It follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Sparkline uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The console, the agent and the web app share one
version. [docs/RELEASING.md](docs/RELEASING.md) says how to cut a release.

## [Unreleased]

## [0.7.0] - 2026-12-25

### Upgrading

Upgrade the console first, then the agents. Agents on 0.6.0 can still report telemetry over the standard
JSON WebSocket stream while upgraded browsers negotiate the new `SPK1` binary stream automatically. Existing
`r10` and `r60` SQLite history tables remain readable alongside the new columnar chunk tables, and the
optional native Rust `sparkline-core` accelerator falls back automatically to pure Python when not built.

### Added

- **Columnar history storage (`r10`/`r60`) and typed `SampleRing`.** Stores 10-second and 60-second rollups
  in columnar binary SQLite chunks (`metric_dict`, `col_meta`, `col_chunks`) with exact bucket alignment
  (`180s`, `1020s`, `4320s`), exact `covered_s` weighting, partial boundary buckets, and mixed SQLite plus
  live-ring merges. Replaces per-row Python dicts in `SampleRing` with contiguous float64 `array('d')`
  columns (6.2x lower ring RAM).
- **`SPK1` binary delta stream and coalesced console fan-out.** Browsers negotiate
  `/api/v1/stream?proto=bin&batch_ms=250` to receive compact binary metric batches decoded directly into
  `LiveStore` via `DataView` without `JSON.parse` or `flatten()`. Legacy JSON WebSocket clients remain fully
  supported.
- **Optional native Rust data plane (`native/sparkline-core`).** Provides `libsparkline_core.so` for
  zero-copy streaming SQLite history queries (including live 900s ring-tail merging on `GET /api/v1/history`,
  68x to 90x faster on 30d queries) and prefix-filtered Prometheus exposition parsing wired into
  `llm._series` (46.6x faster on 2,500-line vLLM scrapes), plus a standalone `sparkline-core` binary.
- **Append-only benchmark telemetry storage.** Moves active benchmark time-series points into an append-only
  `bench_telemetry` table instead of rewriting the full run JSON on each flush.

### Changed

- **Compiled per-node `AlertEngine` and console/agent hot-path caches.** Replaces global alert-state scans
  and per-sample wildcard regexes with per-node state indexing and a precompiled metric-to-rule dispatch
  table. Adds in-memory session caching, singleflight history and recommendations caches, zero-reparse
  console history proxying, Prometheus `latest_flat()` reuse, and cached off-loop agent `NodeInfo`.
- **Frontend multi-node rendering and memory efficiency.** Replaces per-cell `Heatmap` `fillRect` loops with
  a single `ImageData` + `Uint32Array` palette pass, switches `sumWindow`/`peakWindow` to `lowerBound` binary
  searches, caches `useDerived`/`useAcross` by store revision, restyles stale `TimeSeriesChart` instances in
  place, and consolidates icon chunks via Vite `manualChunks`.

## [0.6.0] - 2026-12-20

### Upgrading

Upgrade the console first, then the agents. Once 0.6.0 is published, run `sudo sparkline update` on
the console host. Agents on 0.5.0 can still report telemetry. Update them to get failure counters,
benchmark token sources, decode sample counts and long coding prompts. Recipes with a new
`[capacity]` table require 0.6.0 on all participating nodes. Check existing inference baselines and save a fresh
one if Sparkline cannot verify the model or request coverage.

To roll back, remove any new inference alert rules first. Run
`sudo sparkline update --version 0.5.0 --allow-downgrade --this-host` on each agent and then the console.
After rolling back, run each inference workload on 0.5.0 and select that new result as its baseline.
Saved 0.6.0 results can still show a baseline badge, but 0.5.0 cannot match their updated keys to
new runs.

### Added

- **Inference performance.** Launch a concurrency sweep from a running model or recipe. Choose a
  workload preset, check the request count and review a quick estimate or a longer validation run.
- **[Coding agent plans](docs/coding-agents.md).** Compare up to eight agents with at least 128K
  each and a 256K target. Check live memory for a single GPU, replicas or a linked pair of Sparks.
  Read local GGUF or safetensors metadata, use Qwen hybrid layouts, import startup limits or compare
  the DeepSeek V4.1 Flash 1214 EXL3 vLLM configurations.
- **Coding tests.** Review long-prompt loads at one or several window sizes. See actual prompt usage,
  overlapping decodes and the best tested balance under adjustable speed requirements.
- **Capacity planning.** Evaluate recorded levels against p95 first-token latency, p10 decode speed
  and failed-request targets. Compare each client's highest match and see its share of peak output.
- **Inference alerts.** Configure first-token, queue and failure rules for model servers. Supported
  agents also report server failures per second in history and Prometheus.
- **Efficiency.** Eligible single-node GB10 recipe runs estimate output tokens per joule of GPU rail energy.
- **Decode and prefill benchmarks (`llm-decode`, `llm-prefill`).** Measure non-greedy prose decode across a
  concurrency ladder (temperature 0.7 to 1.0, thinking always on) and salted context-ladder prefill from 4k
  to 256k with unmeasured warm-up, request-overhead adjustment and cache-hit exclusion. Includes oscilloscope
  meter cards, 2x PNG share cards and a chromeless `/benchmarks/runs/<id>/card?theme=dark|light` screenshot route.
- **Scoped benchmark token (`bench_token`).** Grant local CLI tooling and screenshot runners benchmark and
  telemetry access via `Authorization: Bearer` or session cookie without exposing the full console token.

### Changed

- History and comparisons identify the served model and measured workload. The getting-started
  guide checks for a successful benchmark, a saved baseline and a successful notification test.
- Inference share cards show the selected client, saved targets and capacity result. They label
  simulated measurements and estimated token counts and leave out the endpoint address.
- The installation guide starts with the prebuilt release, which includes the web app.
- Live rates and counts update together with the stream cards. Grids above eight streams update
  at the server's reporting rate. Open a stream to follow its text in detail. Telemetry charts
  pause drawing while offscreen.

### Fixed

- A model card can no longer select an unrelated benchmark. Regression checks distinguish resolved
  models sharing an endpoint or alias and reject incomplete inference measurements as baselines.
- Inference requests that report a streaming error or close prematurely after sending text count as
  failures. Model-server rates and latency readings reset after gaps or a change of model.
- Buffered replies, multi-token first updates and late stream terminators no longer inflate decode rates. The request
  timeline uses the same measured rates as the sweep. Estimates are labelled.
- If the response model changes during a sweep, the affected client keeps its measurements and
  receives no capacity recommendation. A failed model health check no longer advertises a ready server.
- The agent now waits one sampling interval between its first two readings. Repeated copies of a
  model-server poll no longer advance sustained alerts.
- Live charts keep receiving data when a node recovers or reduced motion changes. Closing the
  command palette and changing pages release the previous controls and chart containers.
- Open alerts remain visible after 500 newer events or 30 days. Editing one alert preserves
  custom model-server rules saved in 0.5.0. Gaps between polls break a pending alert.
- Model names from older agents no longer get mistaken for full IDs. A saved comparison
  respects regression thresholds below 0.5%.
- Direct links to saved results stay usable after 200 newer runs have filled the browser history.
- Restoring a short window keeps linked sections clear of the toolbar. Loading live data on a
  phone no longer causes a WebKit resize loop in the toolbar.

## [0.5.0] - 2026-12-06

### Upgrading

Run `sudo sparkline update` on the console host. It updates the console first and then every node, keeping each
node's `--enable-benchmarks`, `--enable-tune`, and `--enable-serving` choices. No config edit or schema migration
is required.

To roll back to `0.4.0`, run `sudo sparkline update --version 0.4.0 --allow-downgrade --this-host` on each host
(or reinstall from the `v0.4.0` tag); `0.5.0` introduces no incompatible config keys, wire changes, or database
schema changes, so downgrading to `0.4.0` works cleanly.

### Added

- **New design-system primitives.** Added `Badge`, `Checkbox`, `FormField`, `Toast` (`ToastProvider` / `useToast`),
  and shared `BrandMark` components, plus `apple-touch-icon.png`, `<noscript>` fallback, and OpenGraph/`theme-color`
  metadata in `index.html`.
- **Interactive chart inspection and data export.** Added single-finger horizontal touch scrubbing (`pan-y`),
  pointer/tap cell selection readouts on `Heatmap`, and pagination plus RFC-4180 CSV export on `ChartDataTable`
  (with `{D} {MMM} {HH}:{mm}` formatting on multi-day spans).
- **Screen-reader sparkline scrubbing and live announcements.** Added a `.visually-hidden` `aria-live="polite"`
  scrub readout to `Sparkline` for keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`), polite `role="status"`
  defaults on `Banner`, and multi-listener `'info'` recovery announcements in `LiveAnnouncer`.
- **Navigation, dirty-state, and multi-tab continuity.** Added a shared SPA dirty-navigation guard (`registerDirtyGuard`
  and `ConfirmDialog` prompts across `Settings`, `RulesEditor`, and `ConfigureDialog`), `popstate` scroll restoration,
  `g c` (`/recipes`) and `g f` (`/fit`) shortcuts, `BroadcastChannel('sparkline.auth')` + `storage` cross-tab auth and
  preference sync, and `Idempotency-Key` support on mutating API calls.
- **Deep-linking and AI workflow ergonomics.** Added URL query sync across `Overview`/`Node`/`Wall`/`Alerts`/`Benchmarks`/`Fit`/`Recommendations`/`Settings`,
  interactive per-trial inspection in `ToolEval` (`ScenarioDialog`), `Copy` and `Pause follow` controls in
  `StreamDialog`/`FinalOutputs`, `Fit` quick-fill presets, headroom bars, collapsible caveats, and `max_context`
  warning `Banner`, `Recommendations` status filters, batch apply, and local offline evidence, and `Recipes`
  recently stopped serves and `ServeDialog` head/worker rank swaps.
- **Mobile, chart, visual, and performance gates.** Added Playwright `mobile-chromium` (`390×844`, touch) tests,
  `e2e/charts.spec.ts`, dark/light/mobile `e2e/visual.spec.ts` snapshot baselines, `200%` zoom and RTL chrome tests,
  and enforced pass/fail budgets in `scripts/frames.mjs` and `scripts/load.mjs`.

### Changed

- **WCAG contrast, forced-colors, and `200%` zoom responsiveness.** Raised `--text-3` layered contrast (`>= 4.5:1`)
  and `--control-border` boundaries (`>= 3.0:1`), added high-contrast stale chart/tile tokens, migrated `--space-*`
  and `Skeleton` dimensions to `rem`, centralized `--z-*` and `--blur-scrim` tokens, standardized font weights
  (`400/500/600/700`) and `Inter` `unicode-range`, and added `@media (forced-colors: active)` styles across UI
  controls and `<canvas>` charts.
- **Mobile (`390×844`) layout and touch targets.** Enforced `44px` (`2.75rem`) coarse-pointer hit targets, auto-collapsed
  the sidebar and un-stuck tall toolbars on narrow/`200%`-zoom viewports, wrapped action bars and grids cleanly, and
  moved `<h1>` landmarks into each primary view.
- **RTL logical CSS and keyboard directionality.** Migrated directional CSS properties across stylesheets to logical
  properties (`inline-start`/`inline-end`) and reversed `ArrowLeft`/`ArrowRight` handling under `dir="rtl"` in `Tabs`,
  `SegmentedControl`, and `Sparkline`.
- **Chart palette CVD separation and live store performance.** Expanded `contrast.test.ts` to all 28 `--gpu-0..7`
  and `--chart-1..4` CVD pairs, added CVD-safe dash/marker styling and OKLab `heatColor()` interpolation, stepped
  live charts at `1 Hz` under `prefers-reduced-motion`, and optimized `LiveStore.seed()` with column-wise `Float64Array`
  segments and hidden-tab flush coalescing.
- **CSP parity for dev gallery.** Moved inline theme initialization out of `gallery.html` into `/theme-init.js` and
  aligned `gallery.tsx` coverage across primitives and states.

### Fixed

- **WCAG 1.4.13 `Tooltip` and `CommandLine` accessibility.** Made `Tooltip` hoverable with an `8px` bridge, vertical
  viewport/toolbar collision flipping, and tap toggle support; added `role="region"` on `CommandLine` `<pre>` elements
  to eliminate `aria-prohibited-attr` violations; sanitized `ErrorBoundary` stack output.
- **`Wall` portrait scaling, clipping, and `AlertTicker`.** Prevented `--u` portrait collapse on narrow screens,
  enabled vertical scrolling for multi-row clusters beyond `100dvh`, fixed stale tile/tooltip clipping, and made
  `AlertTicker` interactive (`Pause`/`Play`, `Prev`/`Next`, reduced-motion auto-pause).
- **Overview offline `503` spam and `NodeCard` legibility.** Skipped offline/error nodes when querying `useEnergyToday`
  (eliminating spurious `HTTP 503` console errors while preserving missing-energy accounting), moved `.ov-notice` into
  `grid-area: 1 / 1` flow, and exempted warning/critical status tones from `.ov-card--dim` dimming.
- **Chart zoom, sync, DPR, and offline freeze bugs.** Added `drag.dist: 6` hysteresis, `Escape`/`blur`/`pointercancel`
  drag cleanup, `yGroup` shrink/unmount sync via `setScale('y')` without resetting sibling zoom, odd-DPR `+0.5`
  threshold alignment with live DPR change listeners, dynamic `Heatmap` `LABEL_W` for 3-digit core IDs, and
  `notNow` right-edge anchoring at `store.lastTs(node)`.
- **Live WS, history recovery, formatting, and modal polish.** Enforced a `10s` WS `hello` handshake timeout, wired
  `visibilitychange`/reconnect refreshes into `joinHistoryRefresh`/`joinSpanRefresh` and active benchmark `node_states`,
  guarded NTP backward clock steps and `LiveStore.endRun()` `procs` cleanup, subscribed `RelTime`/`Stat`/`UpdatedAgo`
  reactively to `clockOffset`, normalized `-0` to `0`, fixed `mergeEvent` precedence and `reopenGuide` race conditions,
  fixed `.nstat-link` overlap and `MemoryHero`/`Storage`/`Gpu` layout issues, and added `Dialog` exit transitions and
  `aria-busy` close guards.

## [0.4.0] - 2026-11-29

### Upgrading

Run `sudo sparkline update` on the console host. It updates the console first and then every node, keeping each
node's `--enable-benchmarks`, `--enable-tune`, and `--enable-serving` choices. No config edit is required.

To roll back to `0.3.0`, run `sudo sparkline update --version 0.3.0 --allow-downgrade --this-host` on each host
(or reinstall from the `v0.3.0` tag); `0.4.0` introduces no incompatible config keys or schema changes, so
downgrading to `0.3.0` works cleanly.

### Added

- `--version` CLI flag on `sparkline`, `sparkline-agent`, and `sparkline-capture` (including the 12-character
  build commit in container images, also exposed on `GET /healthz`).
- `sparkline update --version` and `--allow-downgrade` (with `--this-host`) to install a pinned release or
  prerelease (`-alpha.N`, `-beta.N`, `-rc.N`) or roll back a host cleanly.
- Build provenance attestations for release tarballs and container images, plus preflight tag validation and
  post-release verification in CI.

### Changed

- `deploy/install.sh` now builds each Python venv in `/opt/sparkline/venvs/<timestamp>-<pid>`, self-checks
  the binaries, and flips `/opt/sparkline/venv` atomically while keeping the previous venv for recovery.
- `ghcr.io/sfxnz/sparkline:latest` and `:X.Y` now track stable release tags only; `:main` tracks `main`.
- `deploy/docker-compose.yml` defaults `image` to `${SPARKLINE_IMAGE:-ghcr.io/sfxnz/sparkline:latest}`.
- **Explicit lifecycle state machines.** Benchmark runs, model serving, node connections, and WebSocket/auth
  sessions now run on explicit finite-state transitions, eliminating ad-hoc flag races across backend and
  frontend components.
- **Unified frontend telemetry and design primitives.** Consolidated duplicate view helpers, shared design
  components, and telemetry formatting onto a single layer with a shared clock and bounded live buffers.

### Fixed

- **Benchmark orphan jobs (TLA+-verified).** Fixed start/cancel/disconnect races between `BenchManager` and
  `BenchRunner` that could leave orphan benchmark jobs running on agents after cancellation or network drops,
  verified against a 9-invariant TLA+ model (`formal/bench-lifecycle/BenchLifecycle.tla`) and replay tests.
- **Serving shutdown and workload exclusion.** Bounded `ServeManager` stop timeouts so wedged containers
  cannot hang shutdown, and enforced symmetric mutual exclusion between benchmark runs and serving recipes on
  the same node.
- **Linux `/proc` reads and file descriptor leaks.** Fixed truncation on `/proc` files larger than 4 KiB
  (such as `/proc/stat` and `/proc/meminfo` on many-core hosts) and closed collector/process file descriptors
  cleanly across restarts and error paths.
- **Agent sampler and history boundaries.** Serialized `Sampler` writes through a single writer to prevent
  interleaved samples, and fixed `Store.query()` time-window boundary handling.
- **Collector retry storms and model-server backoff.** Eliminated 1 Hz collector retry storms on unavailable
  subsystems and added backoff to `ModelServerCollector` when probing unreachable or idle ports.
- **SQLite query performance.** Added missing SQLite indexes and removed N+1 query patterns when listing runs
  and querying history/events.
- **Frontend WebSocket and auth deadlocks.** Fixed reconnection/authentication state deadlocks where expired
  sessions or dropped sockets could stall reconnects indefinitely.
- **Benchmark RunView jitter and scroll-yank.** Stopped `RunView` from redrawing full layouts and yanking
  scroll position on 1 Hz live ticks, and fixed duplicate `Stream timeline` landmarks on multi-node runs.
- **Tool-eval board tooltips.** Fixed `tooleval/Board` tooltip positioning and lifecycle so hover tooltips stay
  accurate and clean up properly.
- **Getting started guide overhead.** Stopped `Guide` from holding unnecessary background store subscriptions
  when dismissed or hidden.
- **Settings concurrent-save clobber.** Prevented overlapping settings saves from silently overwriting newer
  edits.
- **Alert notification test banner.** Fixed `NotifyChannels` showing a false-positive success banner when a
  test notification request failed.
- **Node panels and cluster totals.** Resolved infinite loading skeletons on Node tabs when metrics are
  unavailable, and fixed `Totals` unit conversions and excluded-node GPU power/energy accounting.

### Security

- **Strict numeric input validation.** Enforced `allow_inf_nan=False` across schema/JSON boundaries so `NaN`
  and `Infinity` payloads are rejected instead of poisoning telemetry or alert evaluation.
- **Cloud metadata SSRF protection.** Blocked outbound requests to cloud metadata endpoints
  (`169.254.169.254` and `fd00:ec2::254`) in egress checks across console and agent HTTP paths.
- **Agent HTTP proxy isolation.** Set `trust_env=False` on agent HTTP clients so ambient proxy environment
  variables cannot hijack local or loopback requests.
- **Command-line redaction.** Fixed `redact_argv` to redact secret values that begin with `-` instead of
  mistaking them for flags.
- **Updater download and redirect hardening.** Re-validated redirect target hosts in the updater and enforced
  strict download size and installer caps.

## [0.3.0] - 2026-11-29

### Upgrading

Run `sudo sparkline update` on the console host. It updates the console first and then every node, keeping each
node's `--enable-benchmarks`, `--enable-tune` and `--enable-serving` choices. No config edit is required.

- **One-click settings** (`--enable-tune`) and **serving recipes** (`--enable-serving`) stay off on every node
  until you reinstall that node's agent with the flag (keeping `--enable-benchmarks` if the node runs
  benchmarks).
- **The Recipes page** asks GitHub (`recipe_owner`, default `sfxnz`) for its recipe list when someone opens
  the page, and reads `sparkline.toml` and the head commit on preflight or start. Set `recipes = false` in
  `console.toml` to turn the page and those requests off.
- **Getting started** appears only on new installs (`onboarding.started` is unset on existing consoles).

To go back to 0.2.0, remove `recipes` and `recipe_owner` from `console.toml`, and `read_token`, `serve`,
`serve_owners`, `serve_hf_cache` and `hf_token` from `agent.toml` (0.2.0 refuses unknown config keys), and
re-run `install.sh agent` without `--enable-tune` or `--enable-serving` before downgrading if you enabled them.

### Added

- **Agent read-only token.** Optional `read_token` in `agent.toml` (or `SPARKLINE_READ_TOKEN` /
  `--read-token`, at least 16 characters) opens `GET /api/v1/info`, `GET /api/v1/snapshot`,
  `GET /api/v1/history`, and `WS /api/v1/stream` (`Authorization: Bearer` or `?token=`), while
  `DELETE /api/v1/history`, `POST /api/v1/update`, `/api/v1/bench/*`, `/api/v1/recommendations*`, and
  `/api/v1/serve*` still require the full `token`. Failed attempts share the 10-per-minute per-IP limit
  with `token`. `install.sh agent` accepts `--generate-read-token`, `--read-token`, and
  `SPARKLINE_READ_TOKEN` (#98).

- **Recipes.** The new Recipes page lists the model-serving recipes published under one GitHub account
  (`recipe_owner`, default `sfxnz`) and serves one on your Sparks from a single button. A recipe is servable
  when its repository has a `sparkline.toml` that declares its image, weights and container arguments
  (`docs/serve-manifest.md`). The dialog shows the commit, the exact `docker` commands for each node, and the
  checks: enough opted-in nodes, an interconnect for a two-node recipe, memory, a free port, model access
  and disk. Each node's agent then pulls or builds the image, downloads the weights and starts its own rank,
  and the page shows each phase and the log tail. **Stop** removes what was started. A served model appears
  in the model servers panel. Sparkline runs no script from a recipe: see "Security model" in the README.
  New: `install.sh agent --enable-serving`, the `serve_owners`, `serve_hf_cache` and `hf_token` keys in
  `agent.toml`, the `recipes` and `recipe_owner` keys in `console.toml`, the `/api/v1/recipes` and
  `/api/v1/serves` routes on the console, and `/api/v1/serve` on the agent.
- **Recommendations.** A new page lists four settings that DGX Spark owners recommend (a GPU clock cap, a
  performance-core cap, booting without the desktop, and the firmware's Display Reserved Memory), each with
  its sources, cost, undo and risks. Every node's agent reports whether each setting is applied, through
  `GET /api/v1/recommendations`. The three one-click settings include real DGX Spark measurements with
  evidence files in `docs/recommendations/`; Display Reserved Memory remains an unmeasured community claim
  because measuring it requires a firmware reboot. See [Recommendations](README.md#recommendations).
- **One-click settings, on nodes that opt in.** `install.sh agent --enable-tune` installs a root helper that
  can apply and undo three of those settings from a fixed list, and applies them again at boot. The agent
  stays unprivileged. `POST /api/v1/recommendations/{id}/apply` and `/undo` on the console need
  `confirm: true`. See [Security model](README.md#security-model).
- **One Spark is two commands.** `sudo ./install.sh console` with no `--nodes` shows the agent installed on
  the same host. It reads the node id, the address and the agent token from that agent's config, so there
  is nothing to edit.
- **A sign-in link.** The console installer prints `http://<console>:9700/login#token=…` next to the token,
  on an interactive terminal only. Opening it signs you in, and the app takes the token out of the address
  bar before anything else reads the address. The token is in the part of the link that a browser never
  sends, so it is in no query string and reaches no server log. The browser may keep the link you opened in
  its own history, so the link is as secret as the token.
- **A first-run sign-in.** A console that nobody has signed in to says so, and shows the command that prints
  its token with a copy button. Afterwards the same help is under "Where is the token?". After too many wrong
  tokens the page shows the console's own explanation and fix, where it used to show raw JSON.
- **Nodes that have not answered yet.** A node the console has never heard from reads "Not connected yet" on
  its card, its page, the sidebar, the wall, the benchmark cards and in Settings, in a neutral tone, and
  Settings > Data offers no "Clear history" for it. Its card shows what the console tried, the likely cause
  and the fix a step at a time, each command once, in a box under its step with a copy button, the time to
  the next try and **Retry**. A command box wraps at its spaces, also on a phone. When the agent
  answered and turned the console away (a wrong token), the card says that only the fix will connect it,
  where it would count down to the next try. While the browser cannot reach the console, the card says
  nothing about tries and has no **Retry**: the one in the toolbar reconnects. The node's first reading
  arrives on the card in place.
- **Getting started.** The overview of a new install carries a short guide: connect your nodes, get told
  when something breaks, model servers, Prometheus, benchmarks, Will it fit?, Recommendations and Recipes. Each row opens the real page and shows
  what the cluster already has. A row is ticked once you have opened it, or when the cluster already has
  the thing. "Connect your nodes" is ticked when every node has answered. Once you open a row the guide
  becomes one line, and **Dismiss** puts it away for every browser, because the console remembers it and not
  the browser. It ends by itself when every row is done. **Settings > About** and "Open getting started" in
  Search bring it back, and a guide brought back stays, in full with its rows ticked, in every browser,
  until you dismiss it. An install that existed before this release never sees it.
- **Settings > Prometheus** shows the scrape address and a `scrape_configs` job with your console's address
  filled in, each with a copy button.
- `GET /api/v1/auth/me` has `first_run`, the cluster state has `onboarding` and each node has `first_seen`.
  `PUT /api/v1/onboarding` records an opened guide row, a dismissal or a reopening, and every open tab
  follows through an `onboarding` message.
- `--demo-first-run` runs the demo as a new install: no benchmark history and no events, two nodes connect
  within seconds and the last one refuses connections at first and is live about 45 s in. The demo's
  scripted failures start five minutes in.

### Changed

- A node that has never answered raises no "node offline" alert and sends no notification. It has never been
  online, so there is nothing to recover from. After its first reading it is an ordinary node, and going
  offline alerts as before.
- Each installer ends with the one next step: the agent installer with the console command for that host,
  and the console installer with the nodes it will show and the sign-in link. Re-running the console
  installer ends with the console's address and how to sign in. That line, and a token line where the
  output is not a terminal, put the command that reads the token on a line of its own.
- The console tries a node that has never answered every 5 s at most, so starting its agent shows on the
  page within seconds. While that node's agent turns the console away (a wrong token), it is tried every
  10 s at most. A node that has answered before is tried up to 30 s apart, as before. After an agent has
  refused the console's token, the next automatic try is 10 s later at the earliest, for a new node and
  for one that has answered before: a try a second later only gets the same answer.
- An agent that has had 10 wrong tokens from one address in a minute refuses the next token unread, right
  or wrong. The console now never sends the tenth: its own tries and **Retry** together stop at nine in
  a minute, and the next one waits until there is room, which the card's countdown shows. So a corrected
  token is accepted on the first try, however often **Retry** was pressed. **Retry** is one try. It
  no longer restarts the retry schedule, and a try that is already under way is that try. The console's
  count starts again when it restarts, and a restarted console tries at once and then every 10 s. So,
  with nothing pressed, the console can be restarted three times in a minute on a wrong token, and the
  restart with the right token is still accepted on its first try. Five console starts on a wrong token
  inside one minute can still reach the limit, and so can a restart on a wrong token after **Retry** was
  pressed many times. The right token is then refused until that minute has passed.
- The fix for "Agent unreachable" on a refused connection says what to run: the command that starts the
  agent, the command that shows why it did not stay up and, for a node that has never answered, the install
  command. The fix for a rejected agent token says how to compare the two tokens and which service to
  restart. A fix that edits `console.toml` now ends with the console restart, because the console reads its
  config only when it starts. Every fix is now written as steps: each is a sentence, and a step with
  something to run ends in that command after a colon. The fix for a timeout or a dropped connection names
  the command that reads the agent's log.
- A config example with a copy button (an empty Notifications panel, the Prometheus scrape job) wraps on a
  phone, so every character is on screen without scrolling. Copy still takes the exact text.
- The toolbar's connection pill reads "Connected", in a neutral tone, until a node has answered the console
  for the first time. It read "Live" in green over a page with no readings. From the first reading on it
  is "Live", as before.
- On the benchmark cards, a node on its first connection attempt reads "Connecting".
- A dialog that closes no longer pulls focus back to the control that opened it when focus has already
  moved on, as it has after a Search command that opens a panel.
- The web app uses one apostrophe style, the typographic one (’), in everything it says.
- The button that asks for another try is named **Retry** everywhere. On a node's page and on the page
  shown when the console cannot be reached it was "Retry now".

### Fixed

- **Small screens.** The sign-in token field no longer makes iOS Safari zoom the page: its text is 16 px on
  a small screen. A device with only a touch screen is not shown the "Ctrl K" hint beside Search. Under a
  cluster total on the overview, no line starts with "·". An address or a path too wide for its copy box
  (the Prometheus scrape address on a phone) breaks before a slash or before the colon of its port, where
  it broke inside a word or a port number.
- **Alerts > Notifications on a phone.** With no channel configured, the card's text and its `[[notify]]`
  example were cut off on both sides on a narrow screen. Both now wrap, and the example has a copy button.

## [0.2.0] - 2026-11-18

### Upgrading

Run `sudo sparkline update` on the console host. It updates the console first and then every node, which is
the order this release needs: a 0.1.2 console shows a 0.2.0 agent's node without its model servers, and a
0.2.0 console says "Update the agent" in that panel for an older agent. No config edit is required.

Three things are on after the update:

- Each agent asks the usual model server ports on its own node (8000, 8080, 9931, 30000, and any port that a
  process holding GPU memory was started with) for a model server, and reads the ones it finds every
  2 seconds. `model_server_discovery = false` in `agent.toml` stops that.
- `GET /metrics` on the console answers the console token. Set `metrics_token` in `console.toml` to give
  Prometheus a token that opens nothing else.
- The Will it fit? page reads a public model's file list and config from `https://huggingface.co` when a
  signed-in user presses Look up, and at no other time. `hf_lookup = false` in `console.toml` turns that off.

Notifications stay off until `console.toml` has a `[[notify]]` table.

To go back to 0.1.2, remove every `[[notify]]` table and the `metrics_token` and `hf_lookup` keys from
`console.toml` first, and `[[model_servers]]` and `model_server_discovery` from `agent.toml`. 0.1.2 refuses
to start on a config key it does not know.

### Added

- Alert notifications. Each `[[notify]]` table in `console.toml` is a channel (`ntfy`, `discord`, `slack` or a
  generic JSON `webhook`) that receives alerts and their recoveries when no browser is open, filtered by
  `min_severity` and `send_resolved`. Alerts that fire at the same moment arrive as one message. The Alerts
  view lists the channels with their last delivery and a **Send test** button, through `GET /api/v1/notify/channels`
  and `POST /api/v1/notify/channels/{name}/test`. The console sends to the hosts in those
  tables, which can be outside the LAN: see "Security model" in the README and `docs/adr/0003-outbound-notifications.md`.
- **Model servers.** Each agent finds the model servers running on its own node, with no setup, and the node
  summary shows for each one whether it is up, which model is loaded, the requests running and waiting, tokens
  per second, time to first token, KV cache use and memory held. The overview card carries one line per
  server. It reads vLLM, SGLang, llama.cpp, NIM, TensorRT-LLM and any server that uses the same Prometheus
  metric names under its own prefix. A value a server does not export reads "Not reported by this server",
  never 0. The readings are also history and alert keys, `llm.<port>.<field>`. `[[model_servers]]` in
  `agent.toml` names a server on another port or one that needs an API key, and
  `model_server_discovery = false` stops the agent asking any port you did not list. See
  [Model servers](README.md#model-servers).
- **Prometheus export.** `GET /metrics` on the console serves every node's latest readings in Prometheus
  text format: GPU, memory, CPU, network, disk, filesystem, temperature and model-server series named
  `sparkline_*`, in base units, with a `node` label. A node that is not online exports only
  `sparkline_node_up` 0 and the time of its last sample. The new `metrics_token` key in `console.toml` opens
  `/metrics` and nothing else, so Prometheus does not need the console token. See
  [Prometheus](README.md#prometheus).
- **Will it fit?** A new page estimates what a model needs at a context length (weights, KV cache, and 10 to
  20 % on top for activations, so the total is a range) and compares it with what each node has free in its
  latest sample: available memory minus 4 GiB on a unified-memory node, or the free memory of the emptiest
  GPU on a node with dedicated GPU memory. Each node gets a verdict: Fits, Tight, Does not fit or Unknown.
  Look up reads a public repo from huggingface.co and fills in the size of that repo's safetensors files.
  The page says so where the number is, on the form and above the verdicts, and names what is not counted:
  a second model the repo loads, a draft model's target, the base model under an adapter. A lookup cannot
  see those, so they are added by hand.

  A size is filled in only when nothing the lookup read is a sign that the model reaches outside the repo:
  the `config.json` can be read and holds no string naming another Hugging Face repo (under any key, except
  `_name_or_path` and an `auto_map` code pointer) and none of the keys a draft model keeps about its
  target; there is no `adapter_config.json`; every `.safetensors` file is one the lookup sized and none is
  listed twice; and every weight file in another format (`.bin`, `.pt`, `.pth`, `.ckpt`, `.gguf`, `.npz`)
  is named as a copy of the same weights or as training state. The
  weights are then the files that `model.safetensors.index.json` names, or `model.safetensors` where there
  is no index, so a 4-bit AWQ, GPTQ, bitsandbytes or MLX repo counts as it is stored. The model's shape
  is worked out from the top-level keys of that same `config.json`, and no size is filled in without it.
  The lookup fills in a shape only for the models it knows, fifteen pairs of `model_type` and first
  `architectures` entry whose model code was read in vLLM or transformers, and asks for the shape by hand
  for the rest: the keys of a config do not say whether the model's code runs a layer once. Where
  transformers builds the model and `auto_map` names a model class, the lookup refuses as well.
  Where the config has no `head_dim`, the head size is `hidden_size` divided by `num_attention_heads`, and
  the form and the result say it was worked out, not read. Where that division leaves a remainder, or the
  model's code takes a default of its own, the lookup refuses. A
  `num_key_value_heads` of `null` beside a config class the config names under `auto_map` is refused,
  because the lookup reads no code and cannot tell how many KV heads a layer has. A config that gives its
  layers one by one and not all alike (a top-level list with as many entries as `num_hidden_layers`, or
  an object keyed by layer number, whose entries are numbers or objects) is refused too, because the
  lookup sizes every layer alike and cannot tell whether an entry changes a layer's KV cache. A key whose
  name ends in `token_id` or `token_ids` holds vocabulary ids and is skipped. An index over
  1 MiB is not read; when the repo's safetensors files are then one set of shards, the weights are their
  total, which a server never exceeds, and the page says so beside the number. Every other repo gets no
  size and a refusal in two parts: what the lookup read, then one of two instructions that are the same
  words for every repo. One asks for the size, the total of every weight file the server loads in every
  folder of the repo and in any other repo. The other asks for the size and for the shape of the language
  model that answers. A refusal never says what a server loads, what kind of model the repo is, or where a
  number can be read. A refusal fills in the shape alone, or nothing: nothing after a sign of a second
  model (a config string naming another repo, an `adapter_config.json`, a draft model's keys), and nothing
  when no shape was read.

  The same facts can be typed instead, as the total of every weight file the server loads, in GiB or GB and
  never as a parameter count. A result says where the size and the shape each came from, read from the repo
  or typed by hand. A lookup replaces the model on the form and takes an earlier result off the page. The
  hint under each shape box says which models its config key describes: those whose layers are all alike
  and each run once per token. The KV cache is an estimate that counts every layer as an attention layer
  of one width, run once per token. With a looked-up shape that is what vLLM keeps at its defaults or
  more. With a typed shape it is as right as the numbers typed, and the result says beside it that it is
  too low for a model whose layers are wider than typed or run more than once, and may be too high for a
  model that windows its attention, shares a latent cache (MLA, 25 times less for DeepSeek-V3) or mixes
  in layers that keep no keys (Mamba, convolution, linear attention). New endpoints `GET /api/v1/fit/lookup?repo=` and `POST /api/v1/fit/estimate`. The new
  `console.toml` key `hf_lookup` (default `true`) turns the lookup off.

### Changed

- Editing, disabling or deleting an alert rule while its alert is open now adds a "Resolved" event that says
  the rule was changed or removed, in the timeline and on every notification channel. Before, the alert was
  closed with no recovery. If the edited rule still matches, its alert fires again.
- An alert that is open when the console restarts stays open until a reading from its node decides it, then
  ends with a "Resolved" event or fires again. Before, every open alert was closed at the start with no recovery.

## [0.1.2] - 2026-11-11

### Upgrading

Hosts on 0.1.1 have no remote update yet, so this upgrade is the last one done host by host. Run
`sudo sparkline update` once on the console host and once on each other 0.1.1 node. On older nodes, run the
installer from a checkout. From then on, one `sudo sparkline update` on the console host updates every node.

### Added

- `sudo sparkline update` on the console host updates the whole cluster: this host first, including its own
  agent when `console.toml` lists it as a node, then every other node in `console.toml` that is behind, all
  at once, with one result line per node. `--check` and `--dry-run` list every node; `--this-host` updates
  only the host it runs on. Each agent gets `POST /api/v1/update`, which only asks the new root helper units
  `sparkline-update.path` and `sparkline-update.service` to install the latest release (#89).

## [0.1.1] - 2026-11-10

### Upgrading

Sparkline 0.1.0 has no `sparkline update`, so upgrade a 0.1.0 host to 0.1.1 from a checkout of `v0.1.1`, as
[docs/RELEASING.md](https://github.com/sfxnz/sparkline/blob/main/docs/RELEASING.md#upgrade-the-console-before-the-agents)
says. After that, `sudo sparkline update` installs each later release.

### Added

- `sudo sparkline update` updates the console and the agent on a host to the latest release. It keeps the
  config, the data and the benchmark setting. `sparkline update --check` compares the host with the latest
  release (#86).
- The installer links `sparkline`, `sparkline-agent` and `sparkline-capture` in `/usr/local/bin` (#86).
- Each GitHub release carries `sparkline-X.Y.Z.tar.gz`, the source with the built web app, and
  `SHA256SUMS` (#86).

### Fixed

- A browser tab left open across an update reloads onto the new web app when it opens a page it had not
  loaded yet, instead of showing "Settings couldn't be displayed" (#87).

## [0.1.0] - 2026-11-09

The first tagged release. It includes all earlier work on `main`, which had no version tags. The lists
below name the changes merged last before the release.

Sparkline 0.1.0 has run only on a DGX Spark. Its paths for Intel and AMD x86 CPUs and for discrete NVIDIA GPUs
are tested against recordings built from vendor and kernel documentation, against fake GPU backends and against
simulated demo nodes. It does not read AMD or Apple GPUs yet. On those machines, and on any Mac, the GPU
benchmarks say why they cannot run. Reports from real hardware are welcome, and `sparkline-capture` records a
Linux machine for one.

### Upgrading

If you run Sparkline from a checkout older than 0.1.0, upgrade the console first and the agents after it,
or upgrade them all at once. A 0.1.0 console reads older agents correctly, except that their interconnect
headings say "Interconnect" without the NIC model, which older agents do not report. An older console misreads
a 0.1.0 agent in two ways:

- When the memory collector of a 0.1.0 agent cannot start, the agent keeps running and sends an empty memory
  reading. An older console reads that as no free memory and raises a false "Memory running low" alert.
- An older console refuses an RDMA benchmark on rail B of a 0.1.0 agent when rail A has no address.

The agent's history database upgrades itself on first start, and an older agent can still write to it after a
rollback. If you go back to an older console, its two GPU throttle alerts watch GPU 0 only, and an alert rule
on a node-wide GPU total (`gpu.util`, `gpu.temp_c` or `gpu.power_w`) never fires there. If that older console
saves its own default alert rules, the two GPU temperature defaults stay on GPU 0 after you upgrade again. To
make them watch every GPU, pick **Any GPU temperature** for both rules in the rule editor.
[docs/RELEASING.md](https://github.com/sfxnz/sparkline/blob/main/docs/RELEASING.md#upgrade-the-console-before-the-agents)
gives the upgrade commands.

### Added

- Each metric that a node does not report says why: the hardware lacks it, the agent's user lacks a
  permission, or a helper tool is missing (#66).
- A metric that the machine exposes but Sparkline does not read yet says "Not collected yet" (#71).
- `sparkline --demo-mixed` adds a simulated 4-GPU x86 workstation to the demo, and the GPU tab shows one
  section per GPU (#70).
- Node details show which GPU backend the agent uses, and why it passed over the others (#75).
- `sparkline-capture` records a Linux machine into a redacted directory and archive, so that Sparkline can
  learn hardware the maintainers do not have. You read the recording before you attach the archive to an
  issue, as `docs/record-your-machine.md` says (#76).
- On x86 Linux hosts, the agent names the CPU, splits cores by the kernel's core types and reads CPU
  temperature from k10temp and coretemp (#77).
- On a node with several NVIDIA GPUs, a GPU benchmark runs on the GPU that you pick. On a node without a
  usable NVIDIA GPU, the GPU benchmarks say why they cannot run (#79).
- On discrete NVIDIA GPUs, the agent reads VRAM and the Memory tab shows a VRAM bar per GPU. System memory no
  longer counts VRAM as GPU memory in RAM (#80).

### Changed

- Charts of the last 15 minutes load faster. The agent keeps its recent samples as ready rows instead of
  parsing each one again for every history request (#60).
- Interconnects are named by role ("Interconnect A") with the NIC model beside the name, and the RDMA and
  NCCL benchmarks find their rails from data instead of the label. NCCL on both rails refuses to start when
  a rail is down or has no address, where it used to run on one rail. NCCL on rail B alone meets on rail B's
  address, where it used rail A's (#64).
- The agent reads the machine through one replaceable source, so its collectors are tested against recorded
  machines. A recorded DGX Spark comes with the tests (#67).
- An idle Memory tab no longer redraws 43 times a second after its numbers settle (#68).
- The agent keeps running when one collector cannot start. The tabs of that collector say why they are
  empty, and the node stays online (#69).
- Node totals, the status pill, the overview and the default GPU alerts cover every GPU, not GPU 0 alone. A
  total read from some of a node's GPUs says so, and an alert rule that you point at one GPU stays on that
  GPU (#78).

### Fixed

- `sparkline --demo` starts for a normal user on a machine with Sparkline installed. It used to exit with
  "Permission denied" on the installed console config (#56).
- An end-to-end test no longer fails on slow runs when two "Reconnecting" messages are on the page (#57).
- After a reconnect, power average and peak, sensor minimum and maximum, and live energy include the gap that
  the console filled in (#58).
- An alert threshold reads in the same unit in the rule editor and in the alert it raises. An alert on CPU
  temperature gives it in °C (#59).
- After an agent restart, history counts the partial minute of the restart by the seconds it covers, not as
  a full minute (#61).
- When one history refresh fails, a loaded chart keeps its data with a note that the refresh failed. It used
  to become a Retry box until the next refresh. Range figures such as power average and peak keep their last
  values too (#62).
- Two benchmark runner tests no longer fail on a busy machine (#63).
- The console rejects agent history that holds strings, booleans, NaN or infinity in numeric fields, instead
  of passing it on to the charts (#65).
- A panel whose metric a node lacks says why, instead of a skeleton that never ends or a blank chart (#71).
- A node whose GPUs stop sending readings says so in its stats, its status pill and the overview, and every
  figure that leaves a node out names that node (#81).
- The console starts when a stored settings or alert rules row is unreadable. It keeps a copy of the row and
  uses the defaults, and the Alerts page says when it reset the rules (#81).

### Security

- CI pins every GitHub Action to a commit and gives each workflow only the token permissions it needs, so
  moving an action's tag cannot change the code that CI runs (#72).
- The docs, demo, test data and screenshots use placeholders instead of real machine and network identifiers.
  CI fails when a real-looking identifier, a tool cache or a build output is committed (#74).
- The web tests' copy of undici, which jsdom pulls in, moves from 8.11.2 to 8.12.3 and gets the security fixes
  of undici 8.12.2. The built web app does not include undici (#73).

[Unreleased]: https://github.com/sfxnz/sparkline/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.7.0
[0.6.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.6.0
[0.5.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.5.0
[0.4.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.4.0
[0.3.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.3.0
[0.2.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.2.0
[0.1.2]: https://github.com/sfxnz/sparkline/releases/tag/v0.1.2
[0.1.1]: https://github.com/sfxnz/sparkline/releases/tag/v0.1.1
[0.1.0]: https://github.com/sfxnz/sparkline/releases/tag/v0.1.0
