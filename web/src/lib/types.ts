// Mirror of server/sparkline/common/schema.py (SCHEMA_VERSION 1). Keep field names identical.
// Timestamps are Unix epoch seconds (float). Bytes are ints. Rates are per second.
// A metric the hardware does not report is `null` in samples AND listed in NodeInfo.unsupported.

export const SCHEMA_VERSION = 1;

// --- Static node description -------------------------------------------------------------------

export const UNSUPPORTED_KINDS = ['hardware', 'access', 'dependency', 'agent'] as const;
export type UnsupportedKind = (typeof UNSUPPORTED_KINDS)[number];

export interface Unsupported {
  metric: string;
  reason: string;
  /** Absent from an older agent's payload; read it as 'hardware'. */
  kind?: UnsupportedKind;
}

export interface CoreInfo {
  id: number;
  kind: 'performance' | 'efficiency' | 'unknown';
  model: string | null;
  max_mhz: number | null;
  cluster: number | null;
}

export const GPU_VENDORS = ['nvidia', 'amd', 'apple'] as const;
export type GpuVendor = (typeof GPU_VENDORS)[number];

/** Where a GPU keeps its memory: in system RAM (unified), on the card (dedicated VRAM), or both (a carve-out). */
export const MEMORY_MODELS = ['unified', 'dedicated', 'carveout'] as const;
export type MemoryModel = (typeof MEMORY_MODELS)[number];

export interface GpuInfo {
  index: number;
  name: string;
  vendor?: string;
  backend?: string;
  uuid: string | null;
  arch: string | null;
  compute_capability: string | null;
  cuda_cores: number | null;
  sm_mhz_max: number | null;
  temp_slowdown_c: number | null;
  temp_shutdown_c: number | null;
  temp_max_c: number | null;
  power_limit_w: number | null;
  /** Absent from an older agent's payload, and an unknown value: read either as 'unified'. */
  memory?: MemoryModel;
  /** Bytes of dedicated memory (VRAM, or a carve-out); null on a unified GPU. */
  vram_total?: number | null;
}

export interface NetIfInfo {
  name: string;
  role: 'interconnect' | 'lan' | 'virtual' | 'wireless' | 'other';
  label: string;
  mac: string | null;
  ipv4: string[];
  speed_mbps: number | null;
  rdma_device: string | null;
  counter_source: 'netdev_rdma' | 'ethtool_phy' | 'netdev';
  peer: string | null;
  /** From the PCI IDs ("ConnectX-7", "Intel E810-C"); absent from older agents, null when the NIC is not known. */
  nic_model?: string | null;
  /** "A", "B": interconnects up at agent start; null for spare ports. */
  rail?: string | null;
}

export interface DiskInfo {
  name: string;
  model: string | null;
  size_bytes: number | null;
  mounts: string[];
}

export interface SensorInfo {
  id: string;
  label: string;
  group: 'soc' | 'gpu' | 'nvme' | 'nic' | 'wireless' | 'other';
  crit_c: number | null;
}

export interface NodeInfo {
  schema_version: number;
  node_id: string;
  hostname: string;
  agent_version: string;
  platform?: string;
  os: string;
  kernel: string;
  driver: string | null;
  cuda: string | null;
  nvml: string | null;
  versions?: Record<string, string>;
  cpu_model: string;
  cores: CoreInfo[];
  mem_total: number;
  swap_total: number;
  gpus: GpuInfo[];
  net: NetIfInfo[];
  disks: DiskInfo[];
  sensors: SensorInfo[];
  unsupported: Unsupported[];
  tools: Record<string, boolean>;
  sample_interval_ms: number;
  boot_time: number;
}

// --- Live sample -------------------------------------------------------------------------------

export interface GpuSample {
  index: number;
  util: number | null;
  sm_mhz: number | null;
  gr_mhz: number | null;
  video_mhz: number | null;
  temp_c: number | null;
  power_w: number | null;
  energy_j: number | null;
  pstate: number | null;
  throttle_mask: number | null;
  power_capped_pct: number | null;
  thermal_capped_pct: number | null;
  /** Bytes of dedicated memory in use. */
  vram_used?: number | null;
  /** Bytes of system RAM the GPU holds (GB10: its per-process sum). */
  shared_used?: number | null;
}

export interface MemSample {
  total: number;
  available: number;
  used: number;
  free: number;
  /** The sum of the GPUs' `shared_used`: GPU memory that lives in system RAM. */
  gpu: number | null;
  anon: number;
  cache: number;
  shmem: number;
  kernel: number;
  other: number;
  swap_total: number;
  swap_used: number;
  psi_some: number | null;
  psi_full: number | null;
}

export interface CpuSample {
  util: number;
  perf_util: number | null;
  eff_util: number | null;
  per_core: number[];
  freq_mhz: (number | null)[];
  load1: number;
  load5: number;
  load15: number;
  psi_some: number | null;
}

export interface NetSample {
  name: string;
  up: boolean;
  speed_mbps: number | null;
  rx_bps: number; // bytes/s
  tx_bps: number;
  errors: number;
  drops: number;
  rdma_state: string | null;
  rdma_rate: string | null;
}

export interface DiskSample {
  name: string;
  read_bps: number;
  write_bps: number;
  read_iops: number;
  write_iops: number;
  busy_pct: number;
}

export interface FsSample {
  mount: string;
  key: string;
  device: string;
  total: number;
  used: number;
  free: number;
}

export interface TempSample {
  id: string;
  c: number | null;
}

export interface ProcSample {
  pid: number;
  name: string;
  cmdline: string;
  user: string | null;
  /** % of one core (top-style: can exceed 100). Null until the agent has two readings of the process. */
  cpu_pct: number | null;
  rss: number;
  gpu_mem: number | null;
  gpu_util: number | null;
  container: string | null;
  model: string | null;
}

export const SERVER_STATES = ['ready', 'loading', 'sleeping', 'down'] as const;
export type ServerState = (typeof SERVER_STATES)[number];

export interface LoadedModel {
  name: string;
  /** Only false confirms an exact ID. Older agents may shorten labels without reporting it. */
  id_shortened?: boolean | null;
  /** Display hint, possibly the training length. */
  context_len: number | null;
  /** Advertised per-request limit when verified. This is not a shared KV budget. */
  served_context_tokens?: number | null;
  /** One engine's cache capacity at the served limit. Shorter requests can use a different mix of blocks. */
  cache_tokens_at_limit?: number | null;
  size_bytes: number | null;
  vram_bytes: number | null;
  /** When the server unloads the model if it stays idle. */
  expires_ts: number | null;
}

/** One model server listening on a node. Read a field through `reading()` in lib/llm.ts, never from `values`. */
export interface ModelServerSample {
  port: number;
  /** Host the agent actually reached for this port. Older agents omit it. */
  connect_host?: string | null;
  adapter: string;
  software: string | null;
  version: string | null;
  prefix: string | null;
  /** A state from a newer agent that this build predates reads as 'ready', as the console reads it. */
  state: ServerState;
  models: LoadedModel[];
  /** Field -> reading. A field with no reading has no key; it is never 0 for "unknown". */
  values: Readonly<Record<string, number>>;
  /** The fields this server can report. One that is here and not in `values` has nothing to say now. */
  reports: readonly string[];
  mem_source: 'server' | 'process' | null;
  pid: number | null;
  container: string | null;
  started_ts: number | null;
  scraped_ts: number | null;
  problem: string | null;
}

export interface Sample {
  node_id: string;
  ts: number;
  seq: number;
  interval_ms: number;
  gpu: GpuSample[];
  mem: MemSample;
  cpu: CpuSample;
  net: NetSample[];
  disk: DiskSample[];
  fs: FsSample[];
  temps: TempSample[];
  /**
   * Highest coretemp or k10temp reading, °C. k10temp's Tctl counts when the chip has no Tdie, and Tctl is a
   * fan-control value on an arbitrary scale, not a measured die temperature. Absent from older agents.
   */
  cpu_temp_c?: number | null;
  procs: ProcSample[] | null;
  /** When the process list was last refreshed (carried on every tick; null from older agents). */
  procs_ts?: number | null;
  /** Model servers on the node. Absent or null: the agent predates them, or looks for none. []: none found. */
  llm?: ModelServerSample[] | null;
  errors: Record<string, string>;
}

// --- History -----------------------------------------------------------------------------------

export interface HistoryResponse {
  node_id: string;
  resolution_s: number;
  ts: number[];
  series: Record<string, (number | null)[]>;
  min: Record<string, (number | null)[]>;
  max: Record<string, (number | null)[]>;
}

// --- Console: cluster state, alerts, events ----------------------------------------------------

export type NodeStatus = 'connecting' | 'online' | 'stale' | 'offline' | 'error';

export interface Problem {
  message: string;
  cause: string;
  fix: string;
}

export interface NodeState {
  node_id: string;
  url: string;
  status: NodeStatus;
  since: number;
  last_sample_ts: number | null;
  error: Problem | null;
  info: NodeInfo | null;
  next_retry_ts: number | null;
  /** When this console first received a sample from the node. null: it has never answered (a new node). Absent
   *  from consoles before 0.3.0, whose nodes all count as seen. */
  first_seen?: number | null;
}

/** GET /api/v1/onboarding/facts. A visit to a page cannot change these outcomes. */
export interface GuideFacts {
  notify_channels: number;
  tested_channels: number;
  success_id: string | null;
  baseline_id: string | null;
}

/** First-run state, one per console (kv row "onboarding"). */
export interface Onboarding {
  /** First successful sign-in on this console. null: nobody has signed in. */
  started: number | null;
  /** The getting-started guide was completed or dismissed. Set: it never opens by itself again. */
  finished: number | null;
  /** Brought back after it was finished: it stays, however many rows are done, until the person dismisses it. */
  reopened: boolean;
  /** Ids of the guide items the person opened. Sorted, unique. Ids this build does not know are ignored. */
  seen: string[];
}

/** PUT /api/v1/onboarding. Merge semantics: `seen` adds ids, `finished` true stamps it once and clears `reopened`,
 *  false clears it and sets `reopened`. */
export interface OnboardingPatch {
  seen?: string[];
  finished?: boolean;
}

export interface ConsoleSettings {
  energy_rate_per_kwh: number;
  currency: string;
  stale_after_s: number;
  offline_after_s: number;
  regression_pct: number;
}

export interface ClusterState {
  nodes: NodeState[];
  settings: ConsoleSettings;
  demo: boolean;
  version: string;
  server_time: number;
  /** Absent from consoles before 0.3.0: such an install was set up long ago, so its guide counts as finished. */
  onboarding?: Onboarding;
}

export type Severity = 'info' | 'warning' | 'critical';

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  kind: 'threshold' | 'throttle' | 'node_offline' | 'link_down';
  metric: string | null;
  op: '>' | '<';
  threshold: number | null;
  for_s: number;
  severity: Severity;
  nodes: string[] | null;
}

export interface AlertRulesStatus {
  /** On the default rules because the saved ones were unreadable, until rules are saved. */
  reset: boolean;
}

export interface Event {
  id: number;
  ts: number;
  node_id: string | null;
  severity: Severity;
  kind: 'alert' | 'recovered' | 'node' | 'bench' | 'system';
  rule_id: string | null;
  title: string;
  detail: string;
  metric: string | null;
  value: number | null;
  resolved_ts: number | null;
  acked: boolean;
}

// --- Notifications -----------------------------------------------------------------------------

export type ChannelKind = 'ntfy' | 'discord' | 'slack' | 'webhook';

export type NotifyFailure = 'dns' | 'address_refused' | 'connect' | 'tls' | 'timeout' | 'redirect' | 'rate_limited' | 'rejected' | 'server_error';

export interface NotifyDelivery {
  ts: number;
  ok: boolean;
  /** Made by "Send test". */
  test: boolean;
  /** Alerts and recoveries in the message (0 for a test). */
  notices: number;
  failure: NotifyFailure | null;
  http_status: number | null;
  problem: Problem | null;
}

/** One [[notify]] channel from console.toml. The console never sends its url or token. */
export interface NotifyChannelStatus {
  name: string;
  kind: ChannelKind;
  /** Host and port only. */
  host: string;
  min_severity: Severity;
  send_resolved: boolean;
  /** Notices waiting to be sent. */
  pending: number;
  /** When waiting notices are next tried, while the channel backs off or is rate limited. */
  retry_at: number | null;
  /** null until the first delivery since the console started. */
  last: NotifyDelivery | null;
}

// --- Benchmarks --------------------------------------------------------------------------------

export interface BenchParam {
  name: string;
  label: string;
  type: 'int' | 'float' | 'enum' | 'bool' | 'string' | 'multi';
  default: unknown;
  min: number | null;
  max: number | null;
  choices: string[] | null;
  unit: string | null;
  help: string | null;
}

export interface BenchImpact {
  thermal: 'low' | 'medium' | 'high';
  power: 'low' | 'medium' | 'high';
  disruptive: boolean;
  note: string;
}

/** A GPU a GPU benchmark can run on, offered on nodes with two or more NVIDIA GPUs. */
export interface GpuOption {
  /** The GPU number the UI shows (GpuInfo.index). */
  index: number;
  name: string;
  /** GpuInfo.uuid: the agent pins the container to it. */
  uuid: string | null;
  /** Why the benchmark cannot run on this GPU, e.g. it is not responding. */
  problem: Problem | null;
}

export interface BenchSpec {
  id: string;
  name: string;
  category: 'compute' | 'memory' | 'cpu' | 'interconnect' | 'storage' | 'inference' | 'soak';
  description: string;
  est_duration_s: number;
  impact: BenchImpact;
  params: BenchParam[];
  min_nodes: number;
  max_nodes: number | null;
  requires: string[];
  availability: Record<string, Problem | null>;
  /** Node -> the GPUs a run can choose from. Absent for single-GPU nodes and older agents. */
  gpu_options?: Record<string, GpuOption[]>;
  /** Nodes whose agent gives no duration estimate (its rates are GB10's and the node is not one). Absent from older consoles. */
  no_estimate?: string[];
  /** Per-client llm-inference input limit. Older consoles only supply the shared parameter range. */
  prompt_tokens_max?: Record<string, number>;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface BenchResult {
  metric: string;
  label: string;
  value: number;
  unit: string;
  better: 'higher' | 'lower';
  node_id: string | null;
  extras: Record<string, unknown>;
  baseline: number | null;
  regression: boolean;
}

export interface BenchRun {
  id: string;
  bench_id: string;
  params: Record<string, unknown>;
  nodes: string[];
  status: RunStatus;
  created_ts: number;
  started_ts: number | null;
  finished_ts: number | null;
  progress: number;
  phase: string;
  results: BenchResult[];
  series: Record<string, number[]>;
  metadata: Record<string, unknown>;
  error: Problem | null;
  log_tail: string[];
  baseline_for: boolean;
  /** Canonical params JSON: a baseline only applies to runs with the same bench_id + params_key. */
  params_key: string;
  /** The baseline this run's results were compared against. */
  baseline_run_id: string | null;
  /** Per-node progress from the agents. Omitted by GET /api/v1/bench/runs (list). */
  node_states?: Record<string, NodeBenchState>;
  /** Node -> the GPU the run uses, for nodes with a choice. */
  gpu_index?: Record<string, number>;
}

/** Browser -> console: POST /api/v1/bench/runs. */
export interface BenchCreate {
  bench_id: string;
  nodes: string[];
  params: Record<string, unknown>;
  /** Must be true; only set from the confirmation dialog. */
  confirm: boolean;
  /** Node -> the chosen GPU, for nodes with BenchSpec.gpu_options. */
  gpu_index?: Record<string, number>;
}

/** Agent -> console per-node progress (nested in BenchRun.node_states). */
export interface NodeBenchState {
  run_id: string;
  bench_id: string;
  node_id: string;
  role: string;
  status: RunStatus;
  progress: number;
  phase: string;
  ready: boolean;
  started_ts: number | null;
  finished_ts: number | null;
  results: BenchResult[];
  series: Record<string, number[]>;
  metadata: Record<string, unknown>;
  error: Problem | null;
  log_tail: string[];
  /** What the payload is doing now (bounded snapshot, replaced on every update). Absent in older runs; validate its shape. */
  live?: Record<string, unknown>;
  /** Structured per-run detail (top-level keys merge). Absent in older runs; validate its shape. */
  detail?: Record<string, unknown>;
}

/** GET /api/v1/bench/compare?ids=a,b,c */
export interface BenchCompareMetric {
  metric: string;
  label: string;
  unit: string;
  better: 'higher' | 'lower';
  node_id: string | null;
  values: Record<string, number | null>;
}
export interface BenchCompare {
  runs: BenchRun[];
  metrics: BenchCompareMetric[];
  /** Reasons the console cannot make a regression judgement. Absent on older consoles. */
  comparison_issues?: string[];
  /** Compact inference summaries by run ID and client node. Validate levels before checking capacity. */
  inference_levels?: Record<string, Record<string, unknown[]>>;
}

// --- Recommendations (GET /api/v1/recommendations) ----------------------------------------------

export type RecGoal = 'cooler' | 'quieter' | 'roomier' | 'faster';
export type RecState = 'applied' | 'not-applied' | 'not-applicable' | 'unknown';

export interface RecSource {
  title: string;
  url: string;
}
export interface RecMetric {
  label: string;
  before: number;
  after: number;
  unit: string;
}
export interface RecMeasurement {
  date: string;
  machine: string;
  method: string;
  results: RecMetric[];
  /** The evidence file, docs/recommendations/<id>.md. */
  doc: string;
}
/** One community-recommended setting. Static: it ships in the release. */
export interface Recommendation {
  id: string;
  title: string;
  summary: string;
  goal: RecGoal;
  benefit: string;
  cost: string;
  sources: RecSource[];
  /** null: a community claim that Sparkline has not measured. */
  measurement: RecMeasurement | null;
  /** The exact commands a person would type. */
  apply: string[];
  undo: string[];
  /** false: a firmware change or a reboot, and `apply` are the manual steps. */
  one_click: boolean;
  persists: 'until-reboot' | 'persistent';
  /** next-boot: nothing changes until the node is restarted. */
  takes_effect: 'now' | 'next-boot';
  risks: string[];
  /** Derived by the console: true only with a measurement. */
  verified: boolean;
}
/** What the root helper did last for one recommendation on one node. */
export interface TuneResult {
  /** "apply", "undo" or "reapply" (at boot). */
  action: string;
  ts: number;
  ok: boolean;
  message: string;
}
/** One node, one recommendation, as that node's agent reads it. */
export interface NodeRecState {
  id: string;
  state: RecState;
  /** What the check read, e.g. "Capped at 2200 MHz by nvidia-lock-clocks.service". */
  detail: string;
  /** Applied by Sparkline's helper, so Undo works. false: applied by other means. */
  managed: boolean;
  last: TuneResult | null;
}
export interface NodeRecommendations {
  /** null: this node accepts clicks. Else why not, with the fix. */
  one_click: Problem | null;
  items: NodeRecState[];
}
export interface RecommendationsView {
  catalog: Recommendation[];
  /** null: the node is unreachable or its agent is too old; `problems` says why. */
  nodes: Record<string, NodeRecommendations | null>;
  problems: Record<string, Problem>;
}

// --- Serving recipes (common/schema.py "Serving recipes"; the console <-> agent types never reach the browser) ---

export type ServeStatus = 'starting' | 'serving' | 'stopping' | 'stopped' | 'failed';

/** One node's part of a serve (nested in Serve.nodes). */
export interface NodeServeState {
  serve_id: string;
  owner: string;
  repo: string;
  sha: string;
  node_id: string;
  /** 0 is the head. */
  rank: number;
  port: number;
  status: ServeStatus;
  phase: string;
  started_ts: number | null;
  finished_ts: number | null;
  error: Problem | null;
  log_tail: string[];
}

/** One specific serving configuration. The token pool is shared across its ranks. */
export interface ServingProfile {
  ranks: number;
  bytes_per_rank: number;
  context_tokens: number;
  max_sequences: number;
  pool_tokens: number;
  partitions: number;
  block_tokens: number;
  whole_windows?: boolean;
}

/** One per repository that looks like a recipe. */
export interface Recipe {
  owner: string;
  repo: string;
  description: string;
  url: string;
  pushed_ts: number | null;
  default_branch: string;
  nodes: number | null;
  /** null: it can be served. Otherwise why not, with the fix. */
  servable: Problem | null;
  name: string | null;
  port: number | null;
  min_available_gib: number | null;
  models: string[];
  image: string | null;
  capacity?: ServingProfile | null;
}

/** GET /api/v1/recipes */
export interface RecipesView {
  owner: string;
  fetched_ts: number | null;
  recipes: Recipe[];
  /** Why the list could not be fetched; `recipes` is then the last list the console had. */
  problem: Problem | null;
}

export interface Check {
  id: string;
  node: string | null;
  ok: boolean;
  /** A failed check that is not blocking is a warning. */
  blocking: boolean;
  problem: Problem | null;
}

export interface PlannedStep {
  kind: string;
  /** The exact command; empty for "ready". */
  argv: string[];
}

/** GET /api/v1/recipes/{repo}/preflight: what a start of the recipe's head commit would do, and whether it may. */
export interface Preflight {
  recipe: Recipe;
  sha: string;
  commit_message: string;
  commit_ts: number;
  /** Node id -> rank. */
  assignments: Record<string, number>;
  /** Node id -> its steps. */
  steps: Record<string, PlannedStep[]>;
  checks: Check[];
  /** No blocking check failed. */
  ok: boolean;
}

/** Browser -> console: POST /api/v1/serves. `sha` is the commit the dialog showed. */
export interface ServeCreate {
  repo: string;
  sha: string;
  assignments: Record<string, number>;
  confirm: true;
}

export interface Serve {
  id: string;
  owner: string;
  repo: string;
  sha: string;
  name: string;
  port: number;
  /** Node id of rank 0. */
  head: string;
  status: ServeStatus;
  phase: string;
  created_ts: number;
  finished_ts: number | null;
  nodes: Record<string, NodeServeState>;
  error: Problem | null;
  /** Capacity of the manifest at launch. Older and adopted serves have no profile. */
  capacity?: ServingProfile | null;
}

// --- WebSocket messages (console -> browser) ---------------------------------------------------

export interface HelloMessage {
  type: 'hello';
  cluster: ClusterState;
}
export interface SampleMessage {
  type: 'sample';
  node_id: string;
  sample: Sample;
}
export interface NodeStatusMessage {
  type: 'node_status';
  node: NodeState;
}
export interface EventMessage {
  type: 'event';
  event: Event;
}
export interface BenchMessage {
  type: 'bench';
  run: BenchRun;
}
export interface ServeMessage {
  type: 'serve';
  serve: Serve;
}
/** Console settings changed (PUT /api/v1/settings), so every open tab picks them up. */
export interface SettingsMessage {
  type: 'settings';
  settings: ConsoleSettings;
}
/** The first-run state changed (PUT /api/v1/onboarding), so two tabs agree. */
export interface OnboardingMessage {
  type: 'onboarding';
  onboarding: Onboarding;
}
export interface PingMessage {
  type: 'ping';
  ts: number;
}

export type WsMessage =
  | HelloMessage
  | SampleMessage
  | NodeStatusMessage
  | EventMessage
  | BenchMessage
  | ServeMessage
  | SettingsMessage
  | OnboardingMessage
  | { type: 'guide_changed' }
  | PingMessage;

// --- Will it fit (server/sparkline/console/fit.py) --------------------------------------------

export type KvDtype = 'fp16' | 'bf16' | 'fp8';

/** What sizes the KV cache. A lookup reads it from config.json. */
export interface ModelShape {
  num_layers: number;
  /** Mixed attention and recurrent text layers. State is fixed per sequence, independent of KV dtype. */
  hybrid?: { attention_layers: number; state_bytes_per_stream: number } | null;
  num_kv_heads: number;
  head_dim: number;
  max_context: number | null;
  /** True when a lookup's config held no head_dim, and head_dim is hidden_size divided by num_attention_heads: a number no file of the repo holds. */
  head_dim_worked_out: boolean;
}

export interface ModelFacts extends ModelShape {
  /** Set when the facts came from a Hugging Face lookup. */
  repo: string | null;
  /** The size of the weight files a server loads. */
  weights_bytes: number;
  /** True when a lookup could not read which files a server loads, and weights_bytes is the total of every weight file in the repo: a server loads that much or less. */
  weights_upper_bound: boolean;
}

/** The body of a refused lookup. It has no size: a size comes only in a full answer, beside its shape. */
export interface LookupFailure {
  problem: Problem;
  /** The model's shape, when the refusal is about this repo's own files. Null after a sign of a second model. */
  shape: ModelShape | null;
}

export interface FitEstimate {
  state_bytes?: number;
  weights_bytes: number;
  kv_bytes_per_token: number;
  kv_bytes: number;
  /** Weights + KV cache + 10 % and + 20 % for activations: the estimate is a range. */
  total_low: number;
  total_high: number;
}

export type NodeBudget =
  | { kind: 'unified'; bytes: number; available: number; headroom: number; gpu_vendor: string | null }
  | { kind: 'gpu'; bytes: number; gpu_index: number; gpu_name: string }
  | { kind: 'unknown'; reason: string };

export type FitVerdict = 'fits' | 'tight' | 'no' | 'unknown';

export interface NodeFit {
  node_id: string;
  budget: NodeBudget;
  verdict: FitVerdict;
}

export interface FitRequest {
  facts: ModelFacts;
  /** Total prompt and reply tokens per stream. */
  context_tokens: number;
  /** Concurrent streams sharing the weights. Defaults to one. */
  streams?: number;
  kv_dtype: KvDtype;
}

export interface FitResponse {
  estimate: FitEstimate;
  nodes: NodeFit[];
}

export type Placement = 'single' | 'replicas' | 'tp2';
export interface CodingGoals {
  min_context: number;
  goal_context: number;
  reply_tokens: number;
  max_agents: number;
}
export type CacheMode = '6g-8192' | '6g-4096' | '5g-4096' | '4g-4096';
export interface DeepSeekLaunch {
  model: 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3';
  engine: 'vllm-e23-1214';
  scheduler_slots?: 4 | 16;
  configuration: 'auto' | CacheMode;
}
export interface LaunchEstimate {
  scheduler_slots: 4 | 16;
  configuration: CacheMode;
  prefill_tokens: number;
  cache_bytes: number;
  rank_bytes: number;
  equivalent_at_limit: number;
  /** Maximum raw window for each count, starting at one stream. */
  windows: number[];
  agents: number | null;
  context_tokens: number | null;
  fits_memory: boolean;
  short_bytes: number | null;
}
export type CapacitySource =
  | { launch: DeepSeekLaunch }
  | { facts: ModelFacts; kv_dtype: KvDtype }
  | { profile: ServingProfile; recipe_min_bytes?: number };
export type CapacityRequest = CapacitySource & CodingGoals & {
  placement: 'auto' | Placement;
  node_ids?: string[];
};
export interface CapacityOption {
  placement: Placement;
  agents: number;
  context_tokens: number;
  input_tokens: number;
  allocations: { node_id: string; agents: number; required_bytes: number; spare_bytes: number }[];
}
export interface CodingPlan {
  launch_options?: LaunchEstimate[] | null;
  selected_configuration?: CacheMode | null;
  devices: { node_id: string; budget: NodeBudget; excluded: string | null }[];
  context_limit: number | null;
  kv_bytes_per_token: number | null;
  single_min_bytes: number | null;
  tp2_min_bytes: number | null;
  tp2_issue: string | null;
  options: CapacityOption[];
  recommended: CapacityOption | null;
  issue: string | null;
}
