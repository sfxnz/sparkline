import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import type { AlertRule, Event } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { MAX_EVENTS, useEvents } from '../../store/events';
import { confirmDiscardIfDirty, hasUnsavedChanges, resolveDirtyPrompt, useUi } from '../../store/ui';
import Alerts from '../Alerts';
import { OpenAlerts } from './OpenAlerts';
import { RulesEditor } from './RulesEditor';
import { Timeline } from './Timeline';
import { useAck } from './useAck';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const alert: Event = { id: 7, ts: Date.now() / 1000 - 60, node_id: 'spark1', severity: 'critical', kind: 'alert', rule_id: 'gpu_temp_critical', title: 'GPU temperature critical on spark1', detail: '87 °C for 10 s (threshold 85 °C)', metric: 'gpu0.temp_c', value: 87, resolved_ts: null, acked: false };

function Harness() {
  const acker = useAck();
  return <OpenAlerts loading={false} acker={acker} />;
}

describe('OpenAlerts acknowledge', () => {
  beforeEach(() => { useEvents.getState().replace([alert]); });
  afterEach(() => {
    cleanup();
    useEvents.getState().replace([]);
    vi.restoreAllMocks();
  });

  const older: Event = { ...alert, id: 8, metric: 'llm.8000.waiting', title: 'Queue full' };
  const latest = Array.from({ length: MAX_EVENTS }, (_, i): Event => ({
    ...alert, id: 100 + i, ts: alert.ts + 1 + i, kind: 'bench', severity: 'info', title: `Run ${i}`,
  }));

  it('focuses the older firing alert directly without expanding the 500-event timeline', () => {
    useEvents.getState().replace([...latest, older]);
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    const loc = memoryLocation({ path: '/alerts', searchPath: 'event=8&node=spark2' });
    render(
      <Router hook={loc.hook}>
        <Harness />
        <Timeline load={{ status: 'ready' }} onRetry={vi.fn()} />
      </Router>,
    );
    expect(screen.getByText('Alert #8 is still firing')).toBeVisible();
    expect(screen.getByText('0 of 500 events')).toBeInTheDocument();
    expect(document.getElementById('open-alert-8')).toHaveFocus();
    expect(document.getElementById('open-alert-8')).toHaveAttribute('data-highlight', 'true');
    expect(screen.getByRole('link', { name: 'spark1' })).toHaveAttribute('href', '/node/spark1#model-servers');
    expect(document.getElementById('event-8')).not.toBeInTheDocument();
  });

  it('rolls back a failed ack on an older alert and ignores a late success after recovery', async () => {
    useEvents.getState().replace([...latest, older]);
    let finish: (result: Response) => void = () => undefined;
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ problem: { message: 'Temporarily unavailable', cause: '', fix: '' } }, 503))
      .mockReturnValueOnce(new Promise((r) => { finish = r; }));
    render(<Harness />);
    const acknowledge = () => userEvent.click(screen.getByRole('button', { name: 'Acknowledge: Queue full' }));
    await acknowledge();
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporarily unavailable');
    expect(useEvents.getState().olderOpen).toEqual([older]);
    await acknowledge();
    expect(screen.getByText('Acknowledged')).toBeVisible();
    expect(useEvents.getState().olderOpen[0]?.acked).toBe(true);
    act(() => { useEvents.getState().receive({ ...older, resolved_ts: older.ts + 600 }); });
    await act(async () => {
      finish(json({ ...older, acked: true }));
      await Promise.resolve();
    });
    expect(screen.getByText('No open alerts')).toBeInTheDocument();
    expect(useEvents.getState().olderOpen).toEqual([]);
    expect(useEvents.getState().events).toHaveLength(MAX_EVENTS);
  });

  it('acks optimistically and keeps it when the console agrees', async () => {
    let resolve: (r: Response) => void = () => undefined;
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Acknowledge: GPU temperature critical/ }));
    expect(screen.getByText('Acknowledged')).toBeInTheDocument(); // before the server answered
    resolve(json({ ...alert, acked: true }));
    await waitFor(() => { expect(useEvents.getState().events[0]?.acked).toBe(true); });
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/events/7/ack', expect.objectContaining({ method: 'POST' }));
  });

  it('rolls back and explains when the ack fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ problem: { message: 'No event 7', cause: 'It may have expired (events are kept 30 days)', fix: '' } }, 404));
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Acknowledge:/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No event 7');
    expect(useEvents.getState().events[0]?.acked).toBe(false);
    expect(screen.getByRole('button', { name: /Acknowledge:/ })).toBeEnabled();
  });

  it('has a calm empty state', () => {
    useEvents.setState({ events: [] });
    render(<Harness />);
    expect(screen.getByText('No open alerts')).toBeInTheDocument();
  });

  it('takes inference alerts and recoveries directly to model servers, while hardware events open the node', () => {
    const llm: Event = { ...alert, id: 8, metric: 'llm.8000.waiting', title: 'Queue full' };
    useEvents.setState({ events: [{ ...llm, id: 9, kind: 'recovered', title: 'Resolved' }, llm, alert] });
    render(<><Harness /><Timeline load={{ status: 'ready' }} onRetry={vi.fn()} /></>);
    const links = screen.getAllByRole('link', { name: 'spark1' }).map((l) => l.getAttribute('href'));
    expect(links.filter((l) => l === '/node/spark1#model-servers')).toHaveLength(3);
    expect(links.filter((l) => l === '/node/spark1')).toHaveLength(2);
  });
});

const RULES: AlertRule[] = [
  { id: 'gpu_temp_high', name: 'GPU temperature high', enabled: true, kind: 'threshold', metric: 'gpu0.temp_c', op: '>', threshold: 80, for_s: 30, severity: 'warning', nodes: null },
  { id: 'mem_available_low', name: 'Memory running low', enabled: true, kind: 'threshold', metric: 'mem.available', op: '<', threshold: 8 * 1024 ** 3, for_s: 30, severity: 'warning', nodes: null },
  { id: 'gpu_throttle', name: 'GPU throttling', enabled: true, kind: 'throttle', metric: 'gpu0.throttle_mask', op: '>', threshold: 0xe8, for_s: 10, severity: 'warning', nodes: null },
];

describe('RulesEditor', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('edits inline with validation, dirty state, revert and save', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
      Promise.resolve(init?.method === 'PUT' ? json(JSON.parse(init.body as string)) : json(RULES)),
    );
    render(<RulesEditor />);
    const memThreshold = await screen.findByRole('textbox', { name: /Memory running low: threshold in GiB/ });
    expect(memThreshold).toHaveValue('8');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.clear(memThreshold);
    await user.type(memThreshold, 'lots');
    expect(screen.getByText('Enter a number.')).toBeInTheDocument();
    expect(save).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Fix the highlighted fields to save');

    await user.click(screen.getByRole('button', { name: 'Revert' }));
    expect(memThreshold).toHaveValue('8');

    await user.clear(memThreshold);
    await user.type(memThreshold, '12');
    await user.click(screen.getByRole('checkbox', { name: 'Power cap' }));
    await user.click(screen.getByRole('switch', { name: 'Enable rule: GPU temperature high' }));
    expect(screen.getByRole('status')).toHaveTextContent('3 unsaved changes');
    await user.click(save);
    await waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('Saved'); });
    const put = fetchSpy.mock.calls.find(([, init]) => init?.method === 'PUT');
    const sent = JSON.parse(put?.[1]?.body as string) as AlertRule[];
    expect(sent[0]?.enabled).toBe(false);
    expect(sent[1]?.threshold).toBe(12 * 1024 ** 3);
    expect(sent[2]?.threshold).toBe(0xec);
  });

  it('shows API validation errors inline on the offending rule, scrolls to and focuses the rejected row input', async () => {
    const user = userEvent.setup();
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
      Promise.resolve(init?.method === 'PUT'
        ? json({ problem: { message: 'Invalid alert rules', cause: "Rule 'gpu_temp_high': for_s must be >= 0", fix: 'Fix the rule and save again' } }, 422)
        : json(RULES)),
    );
    render(<RulesEditor />);
    const forField = await screen.findByRole('textbox', { name: /GPU temperature high: for how many seconds/ });
    await user.clear(forField);
    await user.type(forField, '20');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Rule 'gpu_temp_high': for_s must be >= 0");
    const row = forField.closest('tr') as HTMLElement;
    expect(row).toHaveClass('is-rejected');
    expect(within(row).getByText(/The console rejected this rule/)).toBeInTheDocument();
    const nameInput = within(row).getByRole('textbox', { name: 'Rule name (gpu_temp_high)' });
    expect(scrollSpy).toHaveBeenCalled();
    expect(nameInput).toHaveFocus();
  });

  it('registers a dirty navigation guard when RulesEditor has unsaved changes', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
      Promise.resolve(init?.method === 'PUT' ? json(JSON.parse(init.body as string)) : json(RULES)),
    );
    const { unmount } = render(<RulesEditor />);
    const memThreshold = await screen.findByRole('textbox', { name: /Memory running low: threshold in GiB/ });
    expect(hasUnsavedChanges()).toBe(false);

    await user.clear(memThreshold);
    await user.type(memThreshold, '10');
    expect(hasUnsavedChanges()).toBe(true);

    const onProceed = vi.fn();
    act(() => { confirmDiscardIfDirty(onProceed); });
    expect(useUi.getState().dirtyPrompt.open).toBe(true);
    expect(useUi.getState().dirtyPrompt.label).toBe('Alert rules');
    expect(onProceed).not.toHaveBeenCalled();
    act(() => { resolveDirtyPrompt(false); });
    expect(onProceed).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Revert' }));
    expect(hasUnsavedChanges()).toBe(false);

    await user.clear(memThreshold);
    await user.type(memThreshold, '11');
    expect(hasUnsavedChanges()).toBe(true);
    unmount();
    expect(hasUnsavedChanges()).toBe(false);
  });

  it('highlights errors on server-loaded invalid rows and resets threshold when switching metric units', async () => {
    const user = userEvent.setup();
    const [first, second] = RULES;
    if (!first || !second) throw new Error('expected fixture rules');
    const badRules: AlertRule[] = [
      { ...first, name: '' },
      second,
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(url === '/api/v1/alerts/rules/status' ? json({ reset: false }) : json(badRules)),
    );
    render(<RulesEditor />);
    const nameInput = await screen.findByRole('textbox', { name: 'Rule name (gpu_temp_high)' });
    expect(screen.getByText('Give the rule a name.')).toBeInTheDocument();
    expect(nameInput).toHaveAttribute('aria-describedby', 'rule-gpu_temp_high-name-err');

    // Switching metric from °C to GiB must clear the old numeric threshold instead of keeping 80 as 80 GiB.
    const metricSelect = screen.getByRole('combobox', { name: /gpu_temp_high: metric/ });
    await user.selectOptions(metricSelect, 'mem.available');
    const threshInput = screen.getByRole('textbox', { name: /gpu_temp_high: threshold in GiB/ });
    expect(threshInput).toHaveValue('');
    expect(screen.getByText('Enter a number.')).toBeInTheDocument();
  });
});

describe('RulesEditor after the console reset the rules', () => {
  const NOTE = 'Alert rules were reset because the saved ones could not be read';
  const serve = (reset: boolean) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      Promise.resolve(
        init?.method === 'PUT'
          ? json(JSON.parse(init.body as string))
          : url === '/api/v1/alerts/rules/status'
            ? json({ reset })
            : json(RULES),
      ),
    );

  afterEach(() => { vi.restoreAllMocks(); });

  it('says so until the rules are saved, and saves them unedited', async () => {
    const fetchSpy = serve(true);
    render(<RulesEditor />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => { expect(screen.queryByText(NOTE)).not.toBeInTheDocument(); });
    const put = fetchSpy.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(put?.[1]?.body as string)).toEqual(RULES);
  });

  it('says nothing when the console read the saved rules', async () => {
    serve(false);
    render(<RulesEditor />);
    await screen.findByRole('textbox', { name: /Memory running low: threshold in GiB/ });
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('shows the saved rules without a note when the console cannot say whether it reset them', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(url === '/api/v1/alerts/rules/status' ? json({ detail: 'Not Found' }, 404) : json(RULES)),
    );
    render(<RulesEditor />);
    expect(await screen.findByRole('textbox', { name: /Memory running low: threshold in GiB/ })).toHaveValue('8');
    expect(screen.queryByText('Couldn’t load the alert rules')).not.toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('shows the load error when the rules themselves fail to load', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(url === '/api/v1/alerts/rules/status' ? json({ reset: false }) : json({ detail: 'Not Found' }, 404)),
    );
    render(<RulesEditor />);
    expect(await screen.findByText('Couldn’t load the alert rules')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Memory running low: threshold in GiB/ })).not.toBeInTheDocument();
  });
});

describe('Alerts landmark and Timeline URL deep-linking', () => {
  const now = Date.now() / 1000;
  const makeEvents = (count = 3): Event[] =>
    Array.from({ length: count }, (_, i) => ({
      id: 100 - i,
      ts: now - i * 60,
      node_id: i % 2 === 0 ? 'spark1' : 'spark2',
      severity: i === 0 ? 'critical' : i === 1 ? 'warning' : 'info',
      kind: i === 2 ? 'recovered' : 'alert',
      rule_id: 'gpu_temp_high',
      title: i === 1 ? 'Thermal slowdown on spark2' : `Event #${100 - i}`,
      detail: `Detail ${100 - i}`,
      metric: 'gpu0.temp_c',
      value: 85,
      resolved_ts: null,
      acked: false,
    }));

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useEvents.setState({ events: [], load: { status: 'ready' } });
    useCluster.setState({ order: [], nodes: {} });
  });

  it('exposes a semantic <h1> landmark on the Alerts view', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(url === '/api/v1/alerts/rules/status' ? json({ reset: false }) : json([])),
    );
    useEvents.setState({ events: [], load: { status: 'ready' } });
    render(
      <Router hook={memoryLocation({ path: '/alerts' }).hook}>
        <Alerts />
      </Router>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Alerts' })).toBeInTheDocument();
    expect(await screen.findByText('No notification channels')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('syncs ?node=&severity=&kind=&q= with URL params without clobbering sibling params', async () => {
    const user = userEvent.setup();
    useCluster.setState({ order: ['spark1', 'spark2'] });
    useEvents.setState({ events: makeEvents(3), load: { status: 'ready' } });
    const loc = memoryLocation({ path: '/alerts', searchPath: 'node=spark2&severity=warning&foo=bar', record: true });

    render(
      <Router hook={loc.hook}>
        <Timeline load={{ status: 'ready' }} onRetry={vi.fn()} />
      </Router>,
    );

    expect(screen.getByText('Thermal slowdown on spark2')).toBeInTheDocument();
    expect(screen.queryByText('Event #100')).not.toBeInTheDocument();

    const searchInput = screen.getByRole('searchbox', { name: 'Search events' });
    await user.type(searchInput, 'slowdown');
    expect(loc.history.at(-1)).toBe('/alerts?node=spark2&severity=warning&foo=bar&q=slowdown');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Kind' }), 'alert');
    expect(loc.history.at(-1)).toBe('/alerts?node=spark2&severity=warning&foo=bar&q=slowdown&kind=alert');

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(loc.history.at(-1)).toBe('/alerts?foo=bar');
    expect(screen.getByText('Event #100')).toBeInTheDocument();
  });

  it('auto-expands, highlights, and focuses a deep-linked ?event=<id>, and shows resolved notice when cleared', () => {
    const list = makeEvents(32);
    const target = list[30];
    if (!target) throw new Error('expected event');
    list[30] = { ...target, resolved_ts: target.ts + 45 };
    useEvents.setState({ events: list, load: { status: 'ready' } });
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => undefined);
    const loc = memoryLocation({ path: '/alerts', searchPath: `event=${target.id}`, record: true });

    render(
      <Router hook={loc.hook}>
        <Timeline load={{ status: 'ready' }} onRetry={vi.fn()} />
      </Router>,
    );

    const row = document.getElementById(`event-${target.id}`) as HTMLElement;
    expect(row).toBeInTheDocument();
    expect(row).toHaveAttribute('data-highlight', 'true');
    expect(row).toHaveFocus();
    expect(scrollSpy).toHaveBeenCalled();
    expect(screen.getByText(`Alert #${target.id} has resolved`)).toBeInTheDocument();
  });

  it('shows a fallback notice when ?event=<id> is filtered out or missing from loaded history', async () => {
    const user = userEvent.setup();
    useCluster.setState({ order: ['spark1', 'spark2'] });
    useEvents.setState({ events: makeEvents(3), load: { status: 'ready' } });

    const filteredLoc = memoryLocation({ path: '/alerts', searchPath: 'node=spark2&event=100', record: true });
    const { unmount } = render(
      <Router hook={filteredLoc.hook}>
        <Timeline load={{ status: 'ready' }} onRetry={vi.fn()} />
      </Router>,
    );
    expect(screen.getByText('Event #100 is hidden by active filters')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show event' }));
    expect(document.getElementById('event-100')).toHaveFocus();
    unmount();

    const missingLoc = memoryLocation({ path: '/alerts', searchPath: 'event=9999', record: true });
    render(
      <Router hook={missingLoc.hook}>
        <Timeline load={{ status: 'ready' }} onRetry={vi.fn()} />
      </Router>,
    );
    expect(screen.getByText('Event #9999 is not in the timeline')).toBeInTheDocument();
  });
});
