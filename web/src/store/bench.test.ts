import { afterEach, describe, expect, it } from 'vitest';
import type { BenchRun } from '../lib/types';
import { MAX_RUNS, useBench } from './bench';

function makeEvalRun(id: string, trial: number, verdict: string, createdTs = 100): BenchRun {
  return {
    id,
    bench_id: 'tool-eval-bench',
    params: { trials: 3 },
    nodes: ['spark1'],
    status: 'running',
    created_ts: createdTs,
    started_ts: createdTs,
    finished_ts: null,
    progress: trial / 3,
    phase: `Trial ${trial} of 3`,
    results: [],
    series: {},
    metadata: {},
    error: null,
    log_tail: [],
    baseline_for: false,
    params_key: 'k',
    baseline_run_id: null,
    node_states: {
      spark1: {
        run_id: id,
        bench_id: 'tool-eval-bench',
        node_id: 'spark1',
        role: 'worker',
        status: 'running',
        ready: true,
        progress: trial / 3,
        phase: `Trial ${trial}`,
        started_ts: createdTs,
        finished_ts: null,
        detail: {
          'te:TC-01': {
            id: 'TC-01',
            title: 'Direct Specialist Match',
            verdict,
            summary: `Trial ${trial} summary`,
            tool_calls: [`tool_trial_${trial}()`],
            trace: `trace from trial ${trial}`,
            history: Array.from({ length: trial }, (_, i) => (i === 0 ? 1 : 0)),
          },
        },
        live: { kind: 'tool-eval', trial, trials: 3 },
        results: [],
        series: {},
        metadata: {},
        error: null,
        log_tail: [],
      },
    },
  };
}

describe('useBench trialSnapshots retention and pruning', () => {
  afterEach(() => {
    useBench.setState({ runs: {}, trialSnapshots: {} });
  });

  it('retains per-trial te:<id> snapshots across live updates and prunes when removed or bounded', () => {
    const st = useBench.getState();
    st.upsert(makeEvalRun('r-trials', 1, 'pass', 100));
    st.upsert(makeEvalRun('r-trials', 2, 'fail', 100));

    const snaps = useBench.getState().trialSnapshots['r-trials']?.spark1?.['TC-01'];
    expect(snaps?.[1]).toMatchObject({ verdict: 'pass', summary: 'Trial 1 summary', trace: 'trace from trial 1' });
    expect(snaps?.[2]).toMatchObject({ verdict: 'fail', summary: 'Trial 2 summary', trace: 'trace from trial 2' });

    useBench.getState().remove('r-trials');
    expect(useBench.getState().trialSnapshots['r-trials']).toBeUndefined();

    // Verify boundRuns prunes evicted terminal runs' trialSnapshots too.
    const bulk: BenchRun[] = Array.from({ length: MAX_RUNS + 5 }, (_, i) => ({
      ...makeEvalRun(`r-${i}`, 1, 'pass', i + 1),
      status: 'succeeded',
      finished_ts: i + 2,
    }));
    useBench.getState().upsertMany(bulk);
    const remainingIds = new Set(Object.keys(useBench.getState().runs));
    expect(remainingIds.size).toBe(MAX_RUNS);
    expect(Object.keys(useBench.getState().trialSnapshots).every((id) => remainingIds.has(id))).toBe(true);
    expect(useBench.getState().trialSnapshots['r-0']).toBeUndefined();
  });
});
