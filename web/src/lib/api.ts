// REST client for the console. Same-origin (dev/preview proxy /api to the console); auth is an HttpOnly cookie.
import type { AlertRule, AlertRulesStatus, BenchCompare, BenchCreate, BenchRun, BenchSpec, CapacityRequest, CodingPlan, ConsoleSettings, Event, FitRequest, FitResponse, GuideFacts, HistoryResponse, ModelFacts, NodeState, NotifyChannelStatus, Onboarding, OnboardingPatch, Preflight, Problem, RecipesView, RecommendationsView, RunStatus, Serve, ServeCreate } from './types';

export type ApiErrorKind = 'unauthorized' | 'unreachable' | 'server' | 'client';

function parseProblem(body: string): Partial<Problem> | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { problem?: Partial<Problem> };
    return parsed.problem && typeof parsed.problem === 'object' ? parsed.problem : null;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly problem: Partial<Problem> | null;
  /** True when the console answered HTTP 503 because a target node is offline/unreachable rather than a console failure. */
  readonly nodeOffline: boolean;

  constructor(
    readonly kind: ApiErrorKind,
    readonly status: number,
    message: string,
    /** Full response body (the console answers errors with {"problem": {...}}). */
    readonly body = '',
    meta?: { problem?: Partial<Problem> | null; nodeOffline?: boolean },
  ) {
    super(message);
    this.name = 'ApiError';
    this.problem = meta?.problem !== undefined ? meta.problem : parseProblem(body);
    this.nodeOffline =
      meta?.nodeOffline ??
      (status === 503 && kind === 'server' && this.problem !== null && !/shutting down/i.test(this.problem.message ?? ''));
  }
}

/** True when `err` represents an expected HTTP 503 offline/unreachable node response from the console. */
export function isOfflineNodeError(err: unknown): boolean {
  return err instanceof ApiError && err.nodeOffline;
}

// A dev/preview proxy answers 500/502/503/504 when the console behind it is down; treat those as unreachable.
const UNREACHABLE_STATUSES = new Set([500, 502, 503, 504]);
export const DEFAULT_TIMEOUT_MS = 15_000;

const unauthorizedListeners = new Set<() => void>();

/** Subscribe to HTTP 401 responses from non-auth API endpoints so the session can transition to 'unauthorized'. */
export function onUnauthorized(cb: () => void): () => void {
  unauthorizedListeners.add(cb);
  return () => { unauthorizedListeners.delete(cb); };
}

function notifyUnauthorized(path: string): void {
  if (path.startsWith('/api/v1/auth/')) return;
  for (const cb of unauthorizedListeners) cb();
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  /** Attach an Idempotency-Key header on mutating methods (POST/PUT/PATCH/DELETE). Defaults to true. */
  idempotent?: boolean;
  /** Explicit Idempotency-Key header value. */
  idempotencyKey?: string;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function request<T>(path: string, init?: RequestOptions): Promise<T> {
  let res: Response;
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal: callerSignal, idempotent = true, idempotencyKey, ...fetchInit } = init ?? {};
  const controller = new AbortController();
  const timeout = { fired: false };
  const onCallerAbort = () => { controller.abort(callerSignal?.reason); };
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = timeoutMs > 0 && Number.isFinite(timeoutMs)
    ? setTimeout(() => {
        timeout.fired = true;
        controller.abort();
      }, timeoutMs)
    : null;
  try {
    const headers = new Headers(fetchInit.headers);
    headers.set('Accept', 'application/json');
    const method = (fetchInit.method ?? 'GET').toUpperCase();
    if (MUTATING_METHODS.has(method) && idempotent && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', idempotencyKey ?? newIdempotencyKey());
    }
    res = await fetch(path, { credentials: 'same-origin', ...fetchInit, headers, signal: controller.signal });
  } catch (e) {
    if (callerSignal?.aborted && !timeout.fired) throw e;
    if (timeout.fired) throw new ApiError('unreachable', 0, 'Request timed out');
    throw new ApiError('unreachable', 0, e instanceof Error ? e.message : String(e));
  } finally {
    if (timer !== null) clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
  if (res.status === 401) {
    notifyUnauthorized(path);
    throw new ApiError('unauthorized', 401, 'Not signed in');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const kind: ApiErrorKind =
      UNREACHABLE_STATUSES.has(res.status) && !res.headers.get('content-type')?.includes('json')
        ? 'unreachable'
        : res.status >= 500
          ? 'server'
          : 'client';
    throw new ApiError(kind, res.status, body.slice(0, 300) || res.statusText, body);
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError('server', res.status, 'Console returned an invalid JSON response');
  }
}

const json = (body: unknown, method = 'POST'): RequestInit => ({
  method,
  body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json' },
});
const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

export const api = {
  /** Always 200 from this console: `authenticated: false` when signed out (older consoles answered 401, which
   *  throws ApiError('unauthorized')). `first_run`: nobody has signed in to this console yet. */
  me: (signal?: AbortSignal) =>
    request<{ authenticated?: boolean; auth_required?: boolean; demo?: boolean; first_run?: boolean; scope?: 'full' | 'bench' }>('/api/v1/auth/me', signal ? { signal } : undefined),
  login: (token: string, signal?: AbortSignal) => request<unknown>('/api/v1/auth/login', { ...json({ token }), ...(signal ? { signal } : {}) }),
  logout: () => request<unknown>('/api/v1/auth/logout', { method: 'POST' }),
  /** Ask the console to reconnect to a node now instead of waiting for its backoff. */
  retryNode: (node: string) => request<NodeState>(`/api/v1/nodes/${encodeURIComponent(node)}/retry`, { method: 'POST' }),
  live: (node: string, seconds = 900, signal?: AbortSignal) =>
    request<HistoryResponse>(`/api/v1/live?${new URLSearchParams({ node, seconds: String(seconds) }).toString()}`, signal ? { signal } : undefined),
  history: (node: string, keys: readonly string[], from: number, to: number, points = 600, signal?: AbortSignal) =>
    request<HistoryResponse>(
      `/api/v1/history?${new URLSearchParams({
        node,
        keys: keys.join(','),
        from: String(from),
        to: String(to),
        points: String(points),
      }).toString()}`,
      signal ? { signal } : undefined,
    ),
  events: (limit = 500, signal?: AbortSignal) => request<Event[]>(`/api/v1/events?${query({ limit: String(limit), include_open: 'true' })}`, signal ? { signal } : undefined),
  ack: (id: number) => request<Event>(`/api/v1/events/${id}/ack`, { method: 'POST' }),
  rules: () => request<AlertRule[]>('/api/v1/alerts/rules'),
  rulesStatus: () => request<AlertRulesStatus>('/api/v1/alerts/rules/status'),
  putRules: (rules: AlertRule[]) => request<AlertRule[]>('/api/v1/alerts/rules', json(rules, 'PUT')),
  notifyChannels: () => request<NotifyChannelStatus[]>('/api/v1/notify/channels'),
  /** Sends a test now. A test that could not be delivered still resolves: the failure is in the row's `last`. */
  testNotify: (name: string) => request<NotifyChannelStatus>(`/api/v1/notify/channels/${encodeURIComponent(name)}/test`, { method: 'POST' }),
  settings: (signal?: AbortSignal) => request<ConsoleSettings>('/api/v1/settings', signal ? { signal } : undefined),
  putSettings: (s: ConsoleSettings) => request<ConsoleSettings>('/api/v1/settings', json(s, 'PUT')),
  /** Merge a patch into the console's first-run state. The same patch twice gives the same row. */
  updateOnboarding: (patch: OnboardingPatch) => request<Onboarding>('/api/v1/onboarding', json(patch, 'PUT')),
  guideFacts: () => request<GuideFacts>('/api/v1/onboarding/facts'),
  /** Irreversible: deletes the node's stored history (the console requires the explicit confirm body). */
  clearHistory: (node: string) =>
    request<{ ok: boolean; demo?: boolean }>(`/api/v1/history?${query({ node })}`, json({ confirm: 'DELETE' }, 'DELETE')),
  /** The console reads the public repo from huggingface.co, so this call leaves the LAN. */
  fitLookup: (repo: string) => request<ModelFacts>(`/api/v1/fit/lookup?${query({ repo })}`),
  fitEstimate: (body: FitRequest) => request<FitResponse>('/api/v1/fit/estimate', json(body)),
  fitPlan: (body: CapacityRequest, signal?: AbortSignal) =>
    request<CodingPlan>('/api/v1/fit/plan', { ...json(body), ...(signal ? { signal } : {}), timeoutMs: 6000, idempotent: false }),
};

export interface BenchRunFilters {
  bench_id?: string;
  node?: string;
  status?: RunStatus;
  limit?: number;
}

const benchRun = (id: string) => `/api/v1/bench/runs/${encodeURIComponent(id)}`;

/** Benchmark suite (used only by the lazy benchmarks chunk). */
export const benchApi = {
  catalog: (signal?: AbortSignal) => request<BenchSpec[]>('/api/v1/bench/catalog', signal ? { signal } : undefined),
  runs: (f: BenchRunFilters = {}) => {
    const q = query(Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)])));
    return request<BenchRun[]>(`/api/v1/bench/runs${q ? `?${q}` : ''}`);
  },
  run: (id: string, signal?: AbortSignal) => request<BenchRun>(benchRun(id), signal ? { signal } : undefined),
  /** `confirm` must be true: the console refuses (400) otherwise. */
  create: (body: BenchCreate) => request<BenchRun>('/api/v1/bench/runs', json(body)),
  cancel: (id: string) => request<unknown>(`${benchRun(id)}/cancel`, { method: 'POST' }),
  remove: (id: string) => request<unknown>(benchRun(id), { method: 'DELETE' }),
  setBaseline: (benchId: string, runId: string) =>
    request<unknown>(`/api/v1/bench/baselines/${encodeURIComponent(benchId)}`, json({ run_id: runId }, 'PUT')),
  compare: (ids: readonly string[]) => request<BenchCompare>(`/api/v1/bench/compare?${query({ ids: ids.join(',') })}`),
  /** Download URL (the console answers with an attachment). */
  exportUrl: (id: string, format: 'json' | 'csv') => `${benchRun(id)}/export?${query({ format })}`,
};

/** Recommendations (used only by the lazy recommendations chunk). */
export const recommendApi = {
  view: () => request<RecommendationsView>('/api/v1/recommendations'),
  /** Asks one node to apply or undo a one-click setting (202). The console refuses (400) without `confirm`, and the
   *  page calls this only from its confirmation dialog. */
  change: (id: string, verb: 'apply' | 'undo', node: string) =>
    request<unknown>(`/api/v1/recommendations/${encodeURIComponent(id)}/${verb}`, json({ node, confirm: true })),
};

/** Serving recipes (used only by the lazy recipes chunk). */
export const recipesApi = {
  /** `refresh` asks the console to fetch the list from GitHub again instead of answering from its cache. */
  list: (refresh = false) => request<RecipesView>(`/api/v1/recipes${refresh ? '?refresh=1' : ''}`),
  preflight: (repo: string) => request<Preflight>(`/api/v1/recipes/${encodeURIComponent(repo)}/preflight`),
  serves: () => request<Serve[]>('/api/v1/serves'),
  /** `confirm` must be true: the console refuses otherwise. */
  start: (body: ServeCreate) => request<Serve>('/api/v1/serves', json(body)),
  stop: (id: string) => request<Serve>(`/api/v1/serves/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
};

/** Human-readable Problem for any failure: the console's own {problem} when present, else a sensible default. */
export function problemOf(err: unknown, what: string): Problem {
  if (err instanceof ApiError) {
    if (err.problem?.message) {
      return { message: err.problem.message, cause: err.problem.cause ?? '', fix: err.problem.fix ?? '' };
    }
    if (err.kind === 'unreachable') {
      return { message: `Couldn’t ${what}`, cause: 'Sparkline is not reachable from this browser.', fix: 'Check that the console is running, then try again.' };
    }
    if (err.kind === 'unauthorized') {
      return { message: `Couldn’t ${what}`, cause: 'Your session has expired.', fix: 'Sign in again, then retry.' };
    }
    return { message: `Couldn’t ${what}`, cause: `HTTP ${err.status}: ${err.message.slice(0, 200)}`, fix: 'Try again. If it keeps failing, check the console log.' };
  }
  return { message: `Couldn’t ${what}`, cause: err instanceof Error ? err.message : String(err), fix: 'Try again.' };
}

export function streamUrl(loc: Location = window.location): string {
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/api/v1/stream`;
}
