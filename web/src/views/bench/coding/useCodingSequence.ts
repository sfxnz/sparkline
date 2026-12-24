import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, benchApi, problemOf } from '../../../lib/api';
import { MODEL_RE } from '../../../lib/modelEndpoint';
import type { BenchRun, Problem } from '../../../lib/types';
import { useBench } from '../../../store/bench';
import { useConnection } from '../../../store/connection';
import { onSessionChange } from '../../../store/session';
import { inferenceClients, isActive, llmLevels, obj, stableJson, type ParamValues } from '../model';
import { parseDetail } from '../streams/model';

export interface CodingSequenceState {
  phase: 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed' | 'complete';
  index: number;
  runs: BenchRun[];
  problem?: Problem;
}

const idle: CodingSequenceState = { phase: 'idle', index: 0, runs: [] };
const POLL_MS = 2_000;

function issue(cause: string): Problem {
  return {
    message: 'Stopped the coding benchmark sequence',
    cause,
    fix: 'Review the runs in benchmark history before starting another sequence.',
  };
}

function requestProblem(error: unknown, what: string): Problem {
  const problem = problemOf(error, what);
  if (error instanceof ApiError && (error.kind === 'unreachable' || (error.kind === 'server' && !error.problem))) {
    problem.fix = 'The sweep may still be active. Check benchmark history before starting another sequence.';
  }
  return problem;
}

const shared = (params: ParamValues) => stableJson({ ...params, prompt_tokens: null, concurrency: null });
const inRange = (n: unknown, min: number, max: number) =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const sampledTokens = (job: ParamValues) => Number(job.prompt_tokens) + Number(job.max_tokens);

function validJobs(jobs: readonly ParamValues[]) {
  const first = jobs[0];
  if (!first || jobs.length > 4 || typeof first.sweep !== 'boolean' || (!first.sweep && first.requests !== 1) ||
      typeof first.base_url !== 'string' || !first.base_url.trim() ||
      typeof first.model !== 'string' || !MODEL_RE.test(first.model) ||
      !inRange(first.requests, 1, 512) || !inRange(first.max_tokens, 1, 4096)) return false;
  const common = shared(first);
  return jobs.every((job) => shared(job) === common && inRange(job.prompt_tokens, 16, 262144) &&
    inRange(job.concurrency, 1, 32)) && new Set(jobs.map((job) => job.prompt_tokens)).size === jobs.length;
}

function matches(run: BenchRun, node: string, job: ParamValues) {
  return !!run.id && run.bench_id === 'llm-inference' && run.nodes.length === 1 && run.nodes[0] === node &&
    stableJson(run.params) === stableJson(job);
}

function levelData(run: BenchRun, node: string): unknown[] {
  const raw = obj(run.node_states?.[node]?.detail?.llm)?.levels;
  return Array.isArray(raw) ? raw : [];
}

/** Older agents omit the served limit. Retain any limit learned earlier in this sequence. */
function checkWindow(runs: BenchRun[], node: string, nextWindow?: number): Problem | undefined {
  const limits = new Set<number>();
  for (const run of runs) {
    const reports: unknown[] = [...levelData(run, node), ...run.results.map((r) => r.extras)];
    for (const report of reports) {
      const limit = obj(report)?.served_context_tokens;
      if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) limits.add(limit);
    }
  }
  if (limits.size > 1) return issue('The endpoint reported different context limits during the sequence.');
  const [limit] = limits;
  if (limit && nextWindow !== undefined && nextWindow > limit) {
    return issue(`The next planned window of ${nextWindow.toLocaleString('en-US')} tokens exceeds the endpoint’s ${limit.toLocaleString('en-US')}-token context window.`);
  }
}

/** A successful agent job may include failed requests, or even a completely missing level. */
function checkSweep(run: BenchRun, node: string, first: BenchRun, boot?: ExpectedBoot): Problem | undefined {
  const [client] = inferenceClients(run);
  const [original] = inferenceClients(first);
  if (!client?.model || client.inconsistent || client.model !== run.params.model ||
      client.responseModel !== original?.responseModel || client.engine?.toLowerCase() !== original?.engine?.toLowerCase() ||
      stableJson(run.metadata.recipe) !== stableJson(first.metadata.recipe)) {
    return issue('The model, inference engine or recipe changed, or the model could not be verified.');
  }
  const state = run.node_states?.[node];
  const raw = levelData(run, node);
  const rows = parseDetail({ llm: { levels: raw } })?.levels ?? [];
  if (boot && (client.engine?.toLowerCase() !== boot.engine.toLowerCase() || client.responseModel ||
      rows.some((row) => row.served_context_tokens !== boot.context) ||
      run.results.some(({ extras }) => extras.requests !== undefined &&
        (extras.served_context_tokens !== boot.context || typeof extras.engine !== 'string' ||
          extras.engine.toLowerCase() !== boot.engine.toLowerCase())))) {
    return issue('The measured engine, model or context limit could not confirm the selected startup settings.');
  }
  const levels = llmLevels(Number(run.params.concurrency), run.params.sweep === true);
  const count = (level: number) => Math.max(Number(run.params.requests), level);
  if (state?.status !== 'succeeded' || state.node_id !== node || state.bench_id !== run.bench_id ||
      state.run_id !== run.id || raw.length !== levels.length || rows.length !== levels.length ||
      rows.some((row, i) => {
        const planned = count(row.level);
        return row.level !== levels[i] || row.failed !== 0 || row.requests !== planned || row.ok !== planned ||
          row.ttft_p95_ms === null || row.ttft_p95_ms < 0 || row.decode_tok_s_p10 === null || row.decode_tok_s_p10 < 0 ||
          (row.decode_samples !== null && row.decode_samples !== planned);
      })) {
    return issue('The sweep had failed requests or incomplete latency and decode measurements.');
  }
  // Several metrics can describe the same level. Optional power and memory metrics carry no request counts.
  const measured = new Set<number>();
  for (const { extras, node_id } of run.results) {
    if (extras.requests === undefined && extras.failed === undefined) continue;
    const level = extras.level ?? extras.concurrency;
    if ((node_id !== null && node_id !== node) || extras.model !== client.model ||
        (extras.response_model ?? extras.model) !== (client.responseModel ?? client.model) ||
        (typeof extras.engine === 'string' && extras.engine.toLowerCase() !== client.engine?.toLowerCase()) ||
        typeof level !== 'number' || !levels.includes(level) || extras.requests !== count(level) || extras.failed !== 0 ||
        (extras.concurrency !== undefined && extras.concurrency !== level) ||
        (extras.decode_samples !== undefined && extras.decode_samples !== count(level))) {
      return issue('The recorded model or request counts differ across the measurements.');
    }
    measured.add(level);
  }
  const coverage = obj(run.metadata.inference_coverage);
  const planned = levels.reduce((total, level) => total + count(level), 0);
  if (measured.size !== levels.length || (coverage && (coverage.planned !== planned || coverage.successful !== planned))) {
    return issue('The saved measurements do not cover the full workload.');
  }
}

type Sequence = { stop: () => void; leave: () => void };
interface ExpectedBoot { engine: string; context: number }
interface IdentityGuard {
  /** Expanded cache projections require fresh, corroborating /v1/models data in every run. */
  expectedBoot?: ExpectedBoot;
  /** Recheck the confirmed serving target before each start and before accepting the final result. */
  current: () => boolean;
  /** The reviewed per-request windows, including the full reply allowance beyond the decode sample. */
  windows: readonly number[];
}

/**
 * The only authority to send a POST is the original confirmation in this mounted view.
 * A socket frame can update the visible progress but never advance the sequence.
 */
export function useCodingSequence() {
  const [state, setState] = useState(idle);
  const active = useRef<Sequence | null>(null);
  const confirmed = useRef(false);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.leave();
    };
  }, []);

  const start = useCallback((node: string, input: readonly ParamValues[], guard?: IdentityGuard) => {
    // Consume each confirmation once. A stale click cannot restart a stopped or disconnected sequence.
    if (!mounted.current || confirmed.current) return;
    if (useConnection.getState().status !== 'live' || !node.trim() || !validJobs(input)) {
      setState({ ...idle, phase: 'failed', problem: issue('Connect to the console and confirm one to four sweeps on the same node and model.') });
      return;
    }
    if (guard && (typeof guard.current !== 'function' || !Array.isArray(guard.windows) ||
        guard.windows.length !== input.length ||
        input.some((job, i) => !inRange(guard.windows[i], sampledTokens(job), Number.MAX_SAFE_INTEGER)))) {
      setState({ ...idle, phase: 'failed', problem: issue('Confirm one context window per sweep with room for the prompt and reply.') });
      return;
    }
    const jobs = structuredClone(input);
    const windows = guard && [...guard.windows];
    const currentTarget = guard?.current;
    const boot = guard?.expectedBoot && { ...guard.expectedBoot };
    confirmed.current = true;
    const runs: BenchRun[] = [];
    let index = 0;
    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function publish(phase: CodingSequenceState['phase'], problem?: Problem) {
      if (mounted.current && active.current === sequence) {
        setState({ phase, index, runs: [...runs], problem });
      }
    }

    function finish(phase: 'complete' | 'failed' | 'stopped', problem?: Problem) {
      if (active.current !== sequence) return;
      publish(phase, problem);
      active.current = null;
      clearTimeout(timer);
      offConnection();
      offSession();
      offBench();
      window.removeEventListener('pagehide', disconnect);
    }

    function disconnect() {
      finish('stopped', issue('The console connection changed. The current run may still be active.'));
    }

    function cancelCurrent() {
      const current = runs[index];
      if (!current || !isActive(current.status)) return;
      void benchApi.cancel(current.id).catch((error: unknown) => {
        finish('failed', requestProblem(error, 'cancel the current sweep'));
      });
    }

    const sequence: Sequence = {
      stop: () => {
        if (stopping) return;
        stopping = true;
        publish('stopping');
        cancelCurrent(); // A pending create will cancel its own ID when the POST returns.
      },
      leave: () => {
        // Honour an explicit Stop even if the view closes before create returns.
        if (!stopping || runs[index]) finish('stopped');
      },
    };
    active.current = sequence;
    const offConnection = useConnection.subscribe(({ status }) => {
      if (status !== 'live') disconnect();
    });
    const offSession = onSessionChange(disconnect);
    window.addEventListener('pagehide', disconnect);
    const offBench = useBench.subscribe((next, prev) => {
      const current = runs[index];
      if (!current || next.runs[current.id] === prev.runs[current.id]) return;
      const latest = next.runs[current.id];
      const job = jobs[index];
      if (!latest || !job || !matches(latest, node, job)) {
        finish('failed', issue('The active benchmark was deleted or no longer matches the confirmed sweep.'));
        return;
      }
      runs[index] = latest;
      publish(stopping ? 'stopping' : 'running');
    });

    function verifyTarget(stage: 'start' | 'complete') {
      const ready = !currentTarget || currentTarget();
      // Stop or navigation during the caller's identity check still takes priority over its result.
      if (active.current !== sequence || stopping || !mounted.current) {
        finish('stopped');
        return false;
      }
      if (!ready) {
        finish('failed', issue(stage === 'start'
          ? 'The selected model server changed or is no longer ready.'
          : 'The model server changed before the final result could be verified.'));
      }
      return ready;
    }

    // One request at a time. Never retry a start, even on a timeout that might have created a run.
    async function step(job: ParamValues, id?: string) {
      try {
        if (!id && !verifyTarget('start')) return;
        const run = id ? await benchApi.run(id) :
          await benchApi.create({ bench_id: 'llm-inference', nodes: [node], params: job, confirm: true });
        if (active.current !== sequence) return;
        const known = useBench.getState().runs[run.id];
        if ((id ? run.id !== id : runs.some((r) => r.id === run.id)) || !matches(run, node, job) ||
            (known && (!matches(known, node, job) ||
              (!isActive(known.status) && !isActive(run.status) && known.status !== run.status)))) {
          finish('failed', issue('The console returned a different run or workload than the one confirmed.'));
          return;
        }
        useBench.getState().upsert(run);
        if (active.current !== sequence) return;
        if (!id) {
          runs[index] = useBench.getState().runs[run.id] ?? run;
          publish(stopping ? 'stopping' : 'running');
          if (stopping) cancelCurrent();
        }
        if (!mounted.current) {
          finish('stopped');
          return;
        }
        // Even an already finished POST or a terminal socket update needs a final full detail read.
        if (!id || isActive(run.status)) {
          const delay = !id && !isActive(run.status) ? 0 : POLL_MS;
          timer = setTimeout(() => { void step(job, run.id); }, delay);
          return;
        }
        if (stopping || run.status === 'cancelled') {
          finish('stopped');
          return;
        }
        const first = runs[0];
        const next = jobs[index + 1];
        const nextWindow = next ? windows?.[index + 1] ?? sampledTokens(next) : undefined;
        const problem = run.status !== 'succeeded' || run.error || !first
          ? run.error ?? issue('This sweep did not finish successfully.')
          : checkSweep(run, node, first, boot) ?? checkWindow(runs, node, nextWindow);
        if (problem) {
          finish('failed', problem);
          return;
        }
        if (!next) {
          if (verifyTarget('complete')) finish('complete');
          return;
        }
        index++;
        publish('starting');
        void step(next);
      } catch (error) {
        finish('failed', requestProblem(error, id ? 'check the sweep' : 'start the sweep'));
      }
    }

    const first = jobs[0];
    if (first) {
      publish('starting');
      void step(first);
    }
  }, []);

  const stop = useCallback(() => { active.current?.stop(); }, []);
  const reset = useCallback(() => {
    if (!mounted.current || active.current) return;
    confirmed.current = false;
    setState(idle);
  }, []);
  return { state, start, stop, reset };
}
