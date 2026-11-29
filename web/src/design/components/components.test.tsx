import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { notReported, notReportedByHardware } from '../../lib/capabilities';
import { bytesParts, tempParts } from '../../lib/format';
import type { NodeInfo, Unsupported as UnsupportedEntry } from '../../lib/types';
import { AnimatedNumber } from './AnimatedNumber';
import { Banner, ProblemBanner } from './Banner';
import { Button, IconButton } from './Button';
import { CommandLine } from './CommandLine';
import { ConfirmDialog } from './Dialog';
import { ErrorBoundary } from './ErrorBoundary';
import { Kbd } from './Kbd';
import { Announcer, DEDUPE_MS, MIN_GAP_MS } from './LiveAnnouncer';
import { NumberField } from './NumberField';
import { ProblemState } from './ProblemState';
import { ClockTime, RelTime } from './RelTime';
import { RingGauge } from './RingGauge';
import { SegmentedControl } from './SegmentedControl';
import { Select } from './Select';
import { Stat } from './Stat';
import { nodeDisplayStatus, StatusPill } from './StatusPill';
import { Switch } from './Switch';
import { Table, sortRows } from './Table';
import { Tabs } from './Tabs';
import { Tooltip } from './Tooltip';
import { Unsupported } from './Unsupported';

describe('SegmentedControl', () => {
  function Harness() {
    const [v, setV] = useState<'live' | '5m' | '1h'>('live');
    return <SegmentedControl label="Time range" value={v} onChange={setV} options={[{ value: 'live', label: 'Live' }, { value: '5m', label: '5m', ariaLabel: 'Last 5 minutes' }, { value: '1h', label: '1h' }]} />;
  }
  it('is a radiogroup with one tab stop and arrow-key selection', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByRole('radiogroup', { name: 'Time range' })).toBeInTheDocument();
    const live = screen.getByRole('radio', { name: 'Live' });
    expect(live).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Last 5 minutes' })).toHaveAttribute('tabindex', '-1');
    live.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'Last 5 minutes' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Last 5 minutes' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('radio', { name: '1h' })).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{Home}');
    expect(live).toHaveAttribute('aria-checked', 'true');
  });
});

describe('Tabs', () => {
  function Harness() {
    const [v, setV] = useState<'a' | 'b'>('a');
    return (
      <Tabs label="Sections" items={[{ id: 'a', label: 'GPU' }, { id: 'b', label: 'CPU' }]} value={v} onChange={setV}>
        <p>panel {v}</p>
      </Tabs>
    );
  }
  it('follows the ARIA tabs pattern', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const gpu = screen.getByRole('tab', { name: 'GPU' });
    expect(gpu).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('GPU');
    gpu.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'CPU' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('panel b');
    await user.keyboard('{ArrowRight}');
    expect(gpu).toHaveFocus();
  });
});

describe('ConfirmDialog', () => {
  it('states consequences, focuses Cancel, and needs the phrase before confirming', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog open title="Clear history?" consequences={['Delete 7 days of history on spark1', 'Cannot be undone']} confirmLabel="Clear history" destructive confirmPhrase="DELETE" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.getByRole('dialog', { name: 'Clear history?' })).toBeInTheDocument();
    expect(screen.getByText('Delete 7 days of history on spark1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const confirm = screen.getByRole('button', { name: 'Clear history' });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText(/Type/), 'DELETE');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Escape (cancel event) calls onCancel', () => {
    const onCancel = vi.fn();
    render(<ConfirmDialog open title="Run benchmark?" consequences={['Uses the GPU for 2 min']} confirmLabel="Run" onConfirm={() => undefined} onCancel={onCancel} />);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('clears the typed confirmation phrase when closed externally via open={false}', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ConfirmDialog open title="Clear?" consequences={['Deletes data']} confirmLabel="Clear" confirmPhrase="DELETE" onConfirm={() => undefined} onCancel={() => undefined} />,
    );
    await user.type(screen.getByLabelText(/Type/), 'DELETE');
    expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled();
    rerender(
      <ConfirmDialog open={false} title="Clear?" consequences={['Deletes data']} confirmLabel="Clear" confirmPhrase="DELETE" onConfirm={() => undefined} onCancel={() => undefined} />,
    );
    rerender(
      <ConfirmDialog open title="Clear?" consequences={['Deletes data']} confirmLabel="Clear" confirmPhrase="DELETE" onConfirm={() => undefined} onCancel={() => undefined} />,
    );
    expect(screen.getByLabelText(/Type/)).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
  });
});

describe('Promoted design primitives', () => {
  it('renders Banner, ProblemBanner, Switch, Select, NumberField, RelTime, ClockTime and Kbd mod', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_030_000);
    try {
      const user = userEvent.setup();
      const onToggle = vi.fn();
      const onNum = vi.fn();
      const now = Math.floor(Date.now() / 1000);
      render(
        <>
          <Banner tone="warn" title="Check config" text="Edit `console.toml`." />
          <ProblemBanner problem={{ message: 'Save failed', cause: 'Disk full', fix: 'Free space' }} />
          <Switch checked={false} onChange={onToggle} label="Enable alerts" />
          <Select aria-label="Severity" defaultValue="warning">
            <option value="warning">Warning</option>
            <option value="critical">Critical</option>
          </Select>
          <NumberField value="85" onChange={onNum} unit="°C" label="Threshold" error="Too high" />
          <RelTime ts={now - 30} />
          <ClockTime ts={now} />
          <Kbd>mod</Kbd>
        </>,
      );
      expect(screen.getByText('console.toml').tagName).toBe('CODE');
      expect(screen.getByRole('alert')).toHaveTextContent('Save failed');
      await user.click(screen.getByRole('switch', { name: 'Enable alerts' }));
      expect(onToggle).toHaveBeenCalledWith(true);
      expect(screen.getByRole('combobox', { name: 'Severity' })).toHaveValue('warning');
      expect(screen.getByRole('textbox', { name: 'Threshold' })).toHaveAccessibleDescription('Too high');
      expect(screen.getByText(/30\ss ago/)).toBeInTheDocument();
      expect(screen.getByText(/^(⌘|Ctrl)$/)).toBeInTheDocument();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('Table', () => {
  const rows = [{ name: 'b', mem: 2 }, { name: 'a', mem: null }, { name: 'c', mem: 10 }];
  it('sorts with aria-sort and puts nulls last', async () => {
    const user = userEvent.setup();
    render(
      <Table caption="Processes" rowKey={(r) => r.name} rows={rows} columns={[{ id: 'name', header: 'Name', sortValue: (r) => r.name }, { id: 'mem', header: 'Memory', align: 'end', sortValue: (r) => r.mem }]} />,
    );
    const memHeader = screen.getByRole('columnheader', { name: /Memory/ });
    expect(memHeader).toHaveAttribute('aria-sort', 'none');
    await user.click(screen.getByRole('button', { name: /Memory/ }));
    expect(memHeader).toHaveAttribute('aria-sort', 'descending');
    const cells = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(cells()).toEqual(['c10', 'b2', 'a']);
    await user.click(screen.getByRole('button', { name: /Memory/ }));
    expect(memHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(cells()).toEqual(['b2', 'c10', 'a']);
  });
  it('sortRows is stable for equal values', () => {
    expect(sortRows([{ v: 1, i: 0 }, { v: 1, i: 1 }], (r) => r.v, 'asc').map((r) => r.i)).toEqual([0, 1]);
  });
});

describe('StatusPill', () => {
  it('always has an icon and a text label', () => {
    const { container } = render(<><StatusPill status="critical" /><StatusPill status="stale" label="Stale for 12 s" variant="inline" /></>);
    expect(screen.getByText('Critical')).toBeInTheDocument();
    expect(screen.getByText('Stale for 12 s')).toBeInTheDocument();
    expect(container.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2);
  });

  it('nodeDisplayStatus: open alerts raise an online node, a lost console makes every known node stale', () => {
    expect(nodeDisplayStatus('online')).toBe('healthy');
    expect(nodeDisplayStatus('online', 'warning')).toBe('warning');
    expect(nodeDisplayStatus('online', 'critical')).toBe('critical');
    expect(nodeDisplayStatus('offline', 'critical')).toBe('offline');
    expect(nodeDisplayStatus('error')).toBe('error');
    expect(nodeDisplayStatus('online', null, false)).toBe('stale');
    expect(nodeDisplayStatus('online', 'critical', false)).toBe('stale');
    expect(nodeDisplayStatus(undefined, null, false)).toBe('unknown');
  });

  it('nodeDisplayStatus: a node that has never answered is connecting, then not connected yet, never offline or an error', () => {
    expect(nodeDisplayStatus('connecting', null, true, true)).toBe('connecting');
    expect(nodeDisplayStatus('offline', null, true, true)).toBe('setup');
    expect(nodeDisplayStatus('error', null, true, true)).toBe('setup');
    // An alert cannot make it Critical, and a lost console does not turn "never connected" into "not reporting".
    expect(nodeDisplayStatus('offline', 'critical', true, true)).toBe('setup');
    expect(nodeDisplayStatus('error', null, false, true)).toBe('setup');
    expect(nodeDisplayStatus('online', null, true, false)).toBe('healthy');
    expect(nodeDisplayStatus('offline', null, true, false)).toBe('offline');
  });

  it('the setup pill says "Not connected yet" in the setup tone, with an icon', () => {
    const { container } = render(<StatusPill status="setup" />);
    expect(screen.getByText('Not connected yet')).toBeInTheDocument();
    expect(container.querySelector('.status')).toHaveClass('tone-setup');
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });
});

describe('Stat / AnimatedNumber', () => {
  it('renders value and unit, and missing values as a dash', () => {
    const { rerender } = render(<Stat label="GPU temperature" value={71.4} format={tempParts} />);
    expect(screen.getByText('71')).toBeInTheDocument();
    expect(screen.getByText('°C')).toBeInTheDocument();
    rerender(<Stat label="GPU temperature" value={null} format={tempParts} />);
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.queryByText('°C')).not.toBeInTheDocument();
  });

  it('dims stale values and says when they were last updated', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_030_000);
    try {
      const now = Date.now() / 1000;
      const { container } = render(<Stat label="Memory used" value={96 * 1024 ** 3} format={bytesParts} stale updatedAt={now - 12} />);
      expect(container.querySelector('.stat--stale')).not.toBeNull();
      expect(screen.getByText(/Updated 12\ss ago/)).toBeInTheDocument();
    } finally {
      nowSpy.mockRestore();
    }
  });

  const powerLimit = (entry: Omit<UnsupportedEntry, 'metric'>) => {
    const info = { unsupported: [{ metric: 'gpu*.power_limit_w', ...entry }] } as unknown as NodeInfo;
    render(<Stat label="Power limit" value={null} format={tempParts} unsupported={notReported(info, 'gpu0.power_limit_w')} />);
    return screen.getByRole('button', { name: 'Why is this not reported?' });
  };

  it('shows Unsupported instead of a number', () => {
    const why = powerLimit({ reason: 'Not reported by GB10 (NVML: Not Supported)', kind: 'hardware' });
    expect(screen.getByText('Not reported by this hardware')).toBeInTheDocument();
    expect(why).toHaveAccessibleDescription('Not reported by GB10 (NVML: Not Supported)');
  });

  it('says the agent has no access, with the agent reason in the tooltip', () => {
    const why = powerLimit({ reason: "Permission denied to the agent's user (NVML: Insufficient Permissions)", kind: 'access' });
    expect(screen.getByText('No access')).toBeInTheDocument();
    expect(screen.queryByText('Not reported by this hardware')).toBeNull();
    expect(why).toHaveAccessibleDescription("Permission denied to the agent's user (NVML: Insufficient Permissions)");
  });

  it('says a helper tool is missing, with what to install in the tooltip', () => {
    const why = powerLimit({ reason: 'Install nvidia-ml-py to read NVIDIA GPU metrics', kind: 'dependency' });
    expect(screen.getByText('Helper tool missing')).toBeInTheDocument();
    expect(screen.queryByText('Not reported by this hardware')).toBeNull();
    expect(why).toHaveAccessibleDescription('Install nvidia-ml-py to read NVIDIA GPU metrics');
  });

  it('shows its caption under a value, and drops it under a gap, where it would describe a value that is not there', () => {
    const gap = notReportedByHardware('Not reported by GB10 (NVML: Not Supported)');
    const { rerender } = render(<Stat label="GPU utilisation" value={40} format={tempParts} reporting footer="Time the GPU was busy" />);
    expect(screen.getByText('Time the GPU was busy')).toBeInTheDocument();
    rerender(<Stat label="GPU utilisation" value={null} format={tempParts} unsupported={gap} reporting footer="Time the GPU was busy" />);
    expect(screen.getByText('Not reported by this hardware')).toBeInTheDocument();
    expect(screen.queryByText('Time the GPU was busy')).not.toBeInTheDocument();
    rerender(<Stat label="GPU utilisation" value={null} format={tempParts} reporting footer="Time the GPU was busy" />);
    expect(screen.getByText('No data')).toBeInTheDocument();
    expect(screen.queryByText('Time the GPU was busy')).not.toBeInTheDocument();
    rerender(<Stat label="Power limit" value={null} format={tempParts} unsupported={gap} reporting footer="Limit set by the driver" gapFooter="Typical 40 W · last 5 min" />);
    expect(screen.getByText('Typical 40 W · last 5 min')).toBeInTheDocument();
    expect(screen.queryByText('Limit set by the driver')).not.toBeInTheDocument();
  });

  it('writes the final value immediately under reduced motion', () => {
    const mm = vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: q.includes('reduce'), media: q, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false }));
    const fmt = (n: number) => n.toFixed(0);
    const { container, rerender } = render(<AnimatedNumber value={10} format={fmt} />);
    rerender(<AnimatedNumber value={90} format={fmt} />);
    expect(container.textContent).toBe('90');
    mm.mockRestore();
  });

  it('jumps instead of interpolating when the unit changes (never "48273 Mb/s")', async () => {
    await import('../animate'); // the spring is loaded, so an unchanged unit would animate
    await new Promise((r) => setTimeout(r, 0));
    const { container, rerender } = render(<AnimatedNumber value={48_000} format={(n) => (n / 1000).toFixed(1)} scale="Gb/s" />);
    rerender(<AnimatedNumber value={5} format={(n) => n.toFixed(1)} scale="Mb/s" />);
    expect(container.textContent).toBe('5.0');
  });
});

describe('Tooltip', () => {
  it('opens on focus, links aria-describedby, and Escape dismisses', async () => {
    const user = userEvent.setup();
    render(<Tooltip content="Explains the metric"><button type="button">Info</button></Tooltip>);
    const btn = screen.getByRole('button', { name: 'Info' });
    expect(btn).toHaveAccessibleDescription('Explains the metric');
    await user.tab();
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveAttribute('data-open');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('tooltip', { hidden: true })).not.toHaveAttribute('data-open');
  });
});

describe('ErrorBoundary', () => {
  it('contains a failing child and retries', async () => {
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = true;
    function Flaky() {
      if (fail) throw new Error('bad data');
      return <p>recovered</p>;
    }
    render(<><ErrorBoundary what="The GPU panel"><Flaky /></ErrorBoundary><p>sibling ok</p></>);
    expect(screen.getByText('The GPU panel couldn’t be displayed')).toBeInTheDocument();
    expect(screen.getByText('bad data')).toBeInTheDocument();
    expect(screen.getByText('sibling ok')).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByText('recovered')).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

describe('ProblemState', () => {
  it('renders cause and fix with inline code', () => {
    render(<ProblemState message="Agent unreachable on spark2" cause="Connection refused on 198.51.100.195:9750" fix="Check `systemctl status sparkline-agent` on spark2" onRetry={() => undefined} />);
    expect(screen.getByText('systemctl status sparkline-agent').tagName).toBe('CODE');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('Unsupported / RingGauge / Buttons', () => {
  it('have accessible names', () => {
    render(
      <>
        <Unsupported gap={notReportedByHardware('No fan sensors exposed')} />
        <RingGauge value={0.79} label="Memory: 79% used" />
        <IconButton aria-label="Close" icon={<svg />} />
        <Button variant="primary">Run</Button>
      </>,
    );
    expect(screen.getByRole('img', { name: 'Memory: 79% used' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run' })).toHaveAttribute('type', 'button');
  });
});

describe('Announcer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('ignores info, dedupes, rate-limits and summarises bursts', () => {
    const out: string[] = [];
    const a = new Announcer(() => Date.now());
    a.listener = (m) => out.push(m);
    a.announce('GPU hot on spark1', 'info');
    a.announce('GPU hot on spark1', 'warning');
    a.announce('GPU hot on spark1', 'warning');
    act(() => { vi.advanceTimersByTime(0); });
    expect(out).toEqual(['GPU hot on spark1']);
    a.announce('spark2 offline', 'critical');
    a.announce('Link down', 'critical');
    act(() => { vi.advanceTimersByTime(MIN_GAP_MS - 1); });
    expect(out).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(out[1]).toBe('2 new alerts. Latest: Link down');
    act(() => { vi.advanceTimersByTime(DEDUPE_MS); });
    a.announce('GPU hot on spark1', 'warning');
    act(() => { vi.advanceTimersByTime(MIN_GAP_MS); });
    expect(out[2]).toBe('GPU hot on spark1');
  });
});

describe('CommandLine', () => {
  const secure = (on: boolean) => { Object.defineProperty(window, 'isSecureContext', { value: on, configurable: true }); };
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('shows the whole command and copies exactly it, naming what was copied', async () => {
    secure(true);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { container } = render(<CommandLine text="systemctl status sparkline-agent" />);
    expect(container.querySelector('.cmd__text')?.textContent).toBe('systemctl status sparkline-agent');
    // Each word is one box, so the line wraps at its spaces.
    expect([...container.querySelectorAll('.cmd__word')].map((w) => w.textContent)).toEqual(['systemctl', 'status', 'sparkline-agent']);
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(writeText).toHaveBeenCalledWith('systemctl status sparkline-agent');
    expect(await screen.findByRole('button', { name: 'Copied command' })).toHaveTextContent('Copied');
    expect(screen.getByRole('status')).toHaveTextContent('Copied command');
  });

  it('lets an address or a path wider than its line break before a slash or the colon of a port, and never inside "://"', () => {
    const { container } = render(<CommandLine text="curl http://198.51.100.11:9700/metrics /etc/sparkline/console.toml spark2:9750 [2001:db8::1]:9700" />);
    expect(container.querySelector('.cmd__text')?.textContent).toBe('curl http://198.51.100.11:9700/metrics /etc/sparkline/console.toml spark2:9750 [2001:db8::1]:9700');
    expect([...container.querySelectorAll('.cmd__word')].map((w) => w.innerHTML)).toEqual([
      'curl', 'http://198.51.100.11<wbr>:9700<wbr>/metrics', '/etc<wbr>/sparkline<wbr>/console.toml', 'spark2<wbr>:9750', '[2001:db8::1]<wbr>:9700',
    ]);
  });

  it('copies on a plain-http LAN page, where the clipboard API is missing', async () => {
    secure(false);
    const exec = vi.fn<(command: string) => boolean>(() => true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    render(<CommandLine text="sudo grep ^token /etc/sparkline/console.toml" compact />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(await screen.findByRole('button', { name: 'Copied command' })).toBeInTheDocument();
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('says so when the browser blocks the copy', async () => {
    secure(false);
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    render(<CommandLine text="systemctl status sparkline-agent" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await vi.waitFor(() => { expect(screen.getByRole('status')).toHaveTextContent('The browser blocked the clipboard'); });
    expect(screen.getByRole('button', { name: 'Copy command' })).toHaveTextContent('Copy');
  });

  it('keeps the lines of a snippet and names it', () => {
    const text = 'scrape_configs:\n  - job_name: sparkline';
    const { container } = render(<CommandLine text={text} what="scrape config" />);
    expect(container.querySelector('pre')?.textContent).toBe(text);
    expect(screen.getByRole('button', { name: 'Copy scrape config' })).toBeInTheDocument();
    expect(container.querySelector('.cmd__prompt')).toBeNull();
  });
});
