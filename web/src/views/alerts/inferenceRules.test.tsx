import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { api } from '../../lib/api';
import type { AlertRule, ModelServerSample, Sample } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { usePrefs } from '../../store/prefs';
import { hasUnsavedChanges } from '../../store/ui';
import sample from '../../test/fixtures/sample.json';
import { INFERENCE_RULES, inferenceAlertsHref, inferenceLink, newInferenceRule } from './inferenceRules';
import { fromDisplay, fromDraft, metricMeta, toDraft, unitFor, validateDraft } from './rules';
import { RulesEditor } from './RulesEditor';

const node = 'lab-1';
const link = inferenceAlertsHref(node, 8000, 625);
const fixture = sample as unknown as Sample;
const vllm = { ...(fixture.llm as [ModelServerSample])[0], scraped_ts: 100 };
const server = { ...vllm, reports: ['waiting', 'ttft_p95_s', 'failures_per_s'] };
const latency = newInferenceRule(INFERENCE_RULES[0], { node, port: 8000 }, 750, []);
const hardware: AlertRule = { ...latency, id: 'gpu', name: 'GPU hot', metric: 'gpu0.temp_c', threshold: 80, nodes: null };

function push(nodeId: string, ts: number, llm: ModelServerSample[]) {
  act(() => {
    liveStore.pushSample({ ...fixture, node_id: nodeId, ts, llm });
    liveStore.flush();
  });
}

async function open(path = link, saved = [hardware]) {
  const initial = Promise.resolve(saved);
  vi.spyOn(api, 'rules').mockReturnValue(initial);
  vi.spyOn(api, 'rulesStatus').mockResolvedValue({ reset: false });
  const put = vi.spyOn(api, 'putRules').mockImplementation(async (rules) => Promise.resolve(rules));
  const loc = memoryLocation({ path: '/alerts', searchPath: path.split('?')[1] ?? '' });
  render(<Router hook={loc.hook}><RulesEditor /></Router>);
  // The picker appears before its live-store subscriptions run. Complete the mock
  // query and React's effects before delivering the first test sample.
  await act(async () => { await initial; });
  return put;
}

describe('model server threshold rules', () => {
  it.each([
    ['llm.80*.waiting', 0.5, '0.5'],
    ['llm.8000.waiting', 0.5, '0.5'],
    ['llm.*.failures_per_s', 0.001, '0.001'],
    ['llm.8000.failures_per_s', 1e-7, '0.0000001'],
    ['llm.80*.ttft_p95_s', 1.005, '1005'],
    ['llm.8000.ttft_p95_s', 1e-7, '0.0001'],
  ] as const)('preserves the wire threshold and duration for %s at %s', (metric, threshold, text) => {
    const saved = { ...latency, metric, threshold, for_s: 0.001 };
    const draft = toDraft(saved);
    expect(draft.thresholdText).toBe(text);
    expect(draft.forText).toBe('0.001');
    expect(validateDraft(draft, saved)).toEqual({});
    expect(fromDraft(draft)).toEqual(saved);
  });

  it('keeps fractional queue depths only for the original saved metric and value', () => {
    const saved = { ...latency, metric: 'llm.80*.waiting', threshold: 0.5 };
    const draft = toDraft(saved);
    expect(validateDraft({ ...draft, rule: { ...saved, name: 'Renamed' } }, saved)).toEqual({});
    expect(validateDraft(draft).threshold).toMatch(/whole number/);
    expect(validateDraft({ ...draft, thresholdText: '1.5' }, saved).threshold).toMatch(/whole number/);
    expect(validateDraft({ ...draft, rule: { ...saved, id: 'new' } }, saved).threshold).toMatch(/whole number/);
    expect(validateDraft({ ...draft, rule: { ...saved, metric: 'llm.*.waiting' } }, saved).threshold).toMatch(/whole number/);
    expect(validateDraft({ ...draft, thresholdText: '1' }, saved)).toEqual({});
  });

  it('round-trips API seconds, including fractional milliseconds', () => {
    expect(metricMeta('llm.8000.ttft_p95_s').label).toBe('First token, p95');
    expect(unitFor('llm.*.waiting')).toBe('requests');
    expect(unitFor('llm.8123.failures_per_s')).toBe('failures_per_s');
    expect(toDraft(latency).thresholdText).toBe('750');
    expect(fromDraft({ ...toDraft(latency), thresholdText: '250,5' }).threshold).toBe(0.2505);
    expect(fromDisplay('0.05', 'failures_per_s')).toBe(0.05);
    expect(validateDraft({ ...toDraft(latency), thresholdText: '-1' }).threshold).toMatch(/ms/);
  });

  it('encodes scope separately from timeline filters and ignores invalid first-token targets', () => {
    const path = inferenceAlertsHref('node & other', 8123, 650);
    expect(inferenceLink(path.split('?')[1] ?? '')).toEqual({ scope: { node: 'node & other', port: 8123 }, firstTokenMs: 650 });
    expect(inferenceLink('node=lab-1&event=5')).toBeNull();
    expect(inferenceLink('alertNode=lab-1&alertPort=80&firstTokenMs=Infinity')?.firstTokenMs).toBeNull();
    for (const port of ['0', '65536', '*', '8.0', '']) expect(inferenceLink(`alertNode=lab-1&alertPort=${port}`)?.scope).toBeNull();
  });
});

describe('inference alerts in the rule editor', () => {
  beforeEach(() => {
    useCluster.setState({ order: [node, 'lab-2'] });
    push(node, 100, [server, { ...vllm, port: 8155 }]);
    push('lab-2', 100, [server]);
    usePrefs.setState({ capacityTargets: { firstTokenMs: 980, decodeRate: 20, failurePct: 0 } });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useCluster.setState({ order: [] });
    useConnection.setState(useConnection.getInitialState(), true);
    liveStore.removeNode(node);
    liveStore.removeNode('lab-2');
    usePrefs.setState({ capacityTargets: undefined });
  });

  it('saves unrelated edits without invalidating or rewriting rules from an earlier console', async () => {
    const user = userEvent.setup();
    const custom = [
      { ...latency, id: 'partial', name: 'Partial port', metric: 'llm.80*.waiting', threshold: 0.5 },
      { ...latency, id: 'exact', name: 'Exact port', metric: 'llm.8000.waiting', threshold: 0.5 },
      { ...latency, id: 'rate', name: 'Rare failures', metric: 'llm.*.failures_per_s', threshold: 0.001, for_s: 0.001 },
    ];
    const put = await open('/alerts', [...custom, hardware]);
    expect(await screen.findByRole('textbox', { name: /Rare failures: threshold in failures\/s/ })).toHaveValue('0.001');
    expect(screen.getByRole('textbox', { name: /Partial port: threshold in requests/ })).toHaveValue('0.5');
    await user.click(screen.getByRole('switch', { name: 'Enable rule: GPU hot' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(put).toHaveBeenCalledWith([...custom, { ...hardware, enabled: false }]);
    const queue = screen.getByRole('textbox', { name: /Exact port: threshold in requests/ });
    await user.clear(queue);
    await user.type(queue, '0.25');
    expect(screen.getByText('Use a whole number of requests.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('deep links to the right server, stages all three rules and saves only after explicit review', async () => {
    const user = userEvent.setup();
    const put = await open();
    const scope = await screen.findByRole('combobox', { name: 'Model server' });
    expect(scope).toHaveDisplayValue('lab-1 · port 8000 · Qwen3-32B');
    // The asynchronous rules query commits the picker before its link focus effect runs.
    await waitFor(() => { expect(scope).toHaveFocus(); });
    expect(hasUnsavedChanges()).toBe(false);
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Add first token, p95' }));
    const threshold = screen.getByRole('textbox', { name: /threshold in ms/ });
    await waitFor(() => { expect(threshold).toHaveFocus(); });
    expect(threshold).toHaveValue('625');
    await user.clear(threshold);
    await user.type(threshold, '412.5');
    await user.click(screen.getByRole('button', { name: 'Add queue depth' }));
    const queue = screen.getByRole('textbox', { name: /threshold in requests/ });
    await user.clear(queue);
    await user.type(queue, '1.5');
    expect(screen.getByText('Use a whole number of requests.')).toBeVisible();
    expect(save).toBeDisabled();
    await user.clear(queue);
    await user.type(queue, '3');
    await user.click(screen.getByRole('button', { name: 'Add failure rate' }));
    expect(screen.getByRole('textbox', { name: /threshold in failures\/s/ })).toHaveValue('0');
    expect(screen.getByRole('status')).toHaveTextContent('3 unsaved changes');
    expect(hasUnsavedChanges()).toBe(true);
    expect(put).not.toHaveBeenCalled();
    await user.click(save);
    await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('Saved'); });
    const rules = put.mock.calls[0]?.[0];
    expect(rules).toHaveLength(4);
    expect(rules?.[0]).toMatchObject({ metric: 'llm.8000.failures_per_s', nodes: [node], threshold: 0, for_s: 0, enabled: true });
    expect(rules?.[1]).toMatchObject({ metric: 'llm.8000.waiting', nodes: [node], threshold: 3, for_s: 30, op: '>' });
    expect(rules?.[2]).toMatchObject({ metric: 'llm.8000.ttft_p95_s', nodes: [node], threshold: 0.4125, for_s: 15 });
    expect(rules?.[3]).toEqual(hardware);
    expect(hasUnsavedChanges()).toBe(false);
  });

  it('edits in place, preserves existing targets and distinguishes the same port on another node', async () => {
    const user = userEvent.setup();
    const put = await open(inferenceAlertsHref(node, 8000), [latency]);
    await user.click(await screen.findByRole('button', { name: 'Edit first token, p95' }));
    expect(screen.getByRole('textbox', { name: /threshold in ms/ })).toHaveValue('750');
    expect(hasUnsavedChanges()).toBe(false);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Model server' }), 'lab-2 · port 8000 · Qwen3-32B');
    await user.click(screen.getByRole('button', { name: 'Add first token, p95' }));
    await waitFor(() => { expect(screen.getByDisplayValue('980')).toHaveFocus(); });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const rules = put.mock.calls[0]?.[0];
    expect(rules?.[0]).toMatchObject({ nodes: ['lab-2'], threshold: 0.98 });
    expect(rules?.[0]?.id).not.toBe(latency.id);
    expect(rules?.[1]).toEqual(latency);
  });

  it('stages removal with a working revert, and saves cluster-wide and node-wide rules independently', async () => {
    const user = userEvent.setup();
    const put = await open('/alerts', [latency]);
    await user.click(await screen.findByRole('button', { name: /Remove Slow first token/ }));
    expect(screen.getByRole('status')).toHaveTextContent('1 unsaved change');
    expect(screen.getByText(/Removed on save/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Revert' }));
    expect(hasUnsavedChanges()).toBe(false);
    await user.click(screen.getByRole('button', { name: /Remove Slow first token/ }));
    await user.click(screen.getByRole('button', { name: 'Add queue depth' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Model server' }), 'lab-1 · any port');
    await user.click(screen.getByRole('button', { name: 'Add queue depth' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const rules = put.mock.calls[0]?.[0];
    expect(rules).toHaveLength(2);
    expect(rules?.[0]).toMatchObject({ metric: 'llm.*.waiting', nodes: [node] });
    expect(rules?.[1]).toMatchObject({ metric: 'llm.*.waiting', nodes: null });
  });

  it('never falls back to another endpoint or all nodes if the linked server disappears', async () => {
    const user = userEvent.setup();
    const put = await open(inferenceAlertsHref(node, 8155));
    const add = await screen.findByRole('button', { name: 'Add failure rate' });
    expect(screen.getByText(/doesn’t report.*failure rate/)).toBeVisible();
    push(node, 101, [server]);
    expect(add).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Model server' })).toHaveDisplayValue(/8155 · unavailable/);
    await user.click(add);
    expect(put).not.toHaveBeenCalled();
    expect(hasUnsavedChanges()).toBe(false);
    push(node, 102, [server, { ...server, port: 8155 }]);
    expect(add).toBeEnabled();
    expect(screen.queryByText(/doesn’t report/)).toBeNull();
  });

  it('rechecks the endpoint when a click precedes the next live-store notification', async () => {
    const put = await open(inferenceAlertsHref(node, 8155));
    const add = await screen.findByRole('button', { name: 'Add failure rate' });
    expect(add).toBeEnabled();
    act(() => {
      // The agent's new sample has arrived. React still shows the previous animation frame.
      liveStore.pushSample({ ...fixture, node_id: node, ts: 101, llm: [server] });
      fireEvent.click(add);
      liveStore.flush();
    });
    expect(hasUnsavedChanges()).toBe(false);
    expect(screen.queryByText('llm.8155.failures_per_s')).toBeNull();
    expect(add).toBeDisabled();
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps the absence of telemetry visible on a saved rule when reopening Alerts without a link', async () => {
    useConnection.setState({ status: 'live', everLive: true });
    await open('/alerts', [latency]);
    expect(await screen.findByText('Waiting for first-token timing samples')).toBeVisible();
    push(node, 101, [vllm]);
    expect(screen.getByText('Not reported by this server')).toBeVisible();
    push(node, 102, []);
    expect(screen.getByText('Waiting for this server')).toBeVisible();
    push(node, 103, [{ ...server, values: { ttft_p95_s: 0.3 } }]);
    expect(screen.queryByText('Waiting for this server')).toBeNull();
    act(() => { useConnection.setState({ status: 'offline' }); });
    expect(screen.getByText('Waiting for fresh readings')).toBeVisible();
    expect(hasUnsavedChanges()).toBe(false);
  });

  it('pauses a frozen server scope without changing a saved rule, then recovers on a fresh poll', async () => {
    useConnection.setState({ status: 'live', everLive: true });
    await open(link, [latency]);
    const add = await screen.findByRole('button', { name: 'Add queue depth' });
    expect(add).toBeEnabled();
    push(node, 111, [server]);
    expect(add).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Model server' })).toHaveDisplayValue(/8000 · unavailable/);
    expect(screen.getByText('Waiting for fresh readings')).toBeVisible();
    push(node, 112, [{ ...server, scraped_ts: 112, values: { ttft_p95_s: 0.4 } }]);
    expect(add).toBeEnabled();
    expect(screen.queryByText('Waiting for fresh readings')).toBeNull();
    expect(hasUnsavedChanges()).toBe(false);
  });
});
