import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConsoleSettings, NodeInfo, NodeState } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import gb10Info from '../../test/fixtures/platforms/gb10/info.json';
import wsInfo from '../../test/fixtures/platforms/workstation/info.json';
import Settings from '../Settings';
import { AboutSection } from './AboutSection';
import { DataSection } from './DataSection';
import { PrometheusSection, scrapeConfig } from './PrometheusSection';

const node = (id: string, status: NodeState['status']): NodeState => ({ node_id: id, url: '', status, since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null });

describe('Clear history', () => {
  beforeEach(() => {
    useCluster.setState({ order: ['spark1', 'spark3'], nodes: { spark1: node('spark1', 'online'), spark3: node('spark3', 'offline') } });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('states consequences, requires typing the node name, then calls DELETE with confirm', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    render(<DataSection />);
    // Each button names its node for assistive tech (three identical "Clear history…" would be indistinguishable).
    expect(screen.getByRole('button', { name: 'Clear history for spark3…' })).toBeDisabled(); // spark3 is offline
    await user.click(screen.getByRole('button', { name: 'Clear history for spark1…' }));
    expect(screen.getByRole('dialog', { name: 'Clear history for spark1?' })).toBeInTheDocument();
    expect(screen.getByText('Delete all stored history for spark1 (7 days at 10 s, 30 days at 1 min).')).toBeInTheDocument();
    expect(screen.getByText('Leave live data unaffected.')).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Clear history' });
    await user.type(screen.getByLabelText(/Type/), 'spark2');
    expect(confirm).toBeDisabled();
    await user.clear(screen.getByLabelText(/Type/));
    await user.type(screen.getByLabelText(/Type/), 'spark1');
    await user.click(confirm);
    await waitFor(() => { expect(screen.getByText('History cleared on spark1')).toBeInTheDocument(); });
    expect(fetchSpy).toHaveBeenCalledWith('/api/v1/history?node=spark1', expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ confirm: 'DELETE' }) }));
  });

  it('a node that has never answered is not called offline: it has no history yet', () => {
    useCluster.setState({ order: ['spark3'], nodes: { spark3: { ...node('spark3', 'offline'), first_seen: null } } });
    render(<DataSection />);
    expect(screen.getByText('spark3 has not connected yet. It has no history to clear.')).toBeInTheDocument();
    expect(screen.queryByText(/offline/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Clear history/ })).toBeNull();
  });

  it('a node that has answered before and is down keeps its button, disabled, and is named as its status pill names it', () => {
    useCluster.setState({ order: ['spark3'], nodes: { spark3: { ...node('spark3', 'offline'), first_seen: 100 } } });
    render(<DataSection />);
    expect(screen.getByText('spark3 is offline. Its history can be cleared once the agent is reachable.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear history for spark3…' })).toBeDisabled();
  });
});

describe('About', () => {
  it("names each node's GPU set", () => {
    const withInfo = (id: string, info: unknown): NodeState => ({ ...node(id, 'online'), info: info as NodeInfo });
    useCluster.setState({ order: ['spark1', 'ws1'], nodes: { spark1: withInfo('spark1', gb10Info), ws1: withInfo('ws1', wsInfo) } });
    render(<AboutSection />);
    expect(within(screen.getByRole('row', { name: /^spark1 / })).getByRole('cell', { name: 'NVIDIA GB10' })).toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: /^ws1 / })).getByRole('cell', { name: '4× NVIDIA RTX 6000 Ada Generation' })).toBeInTheDocument();
  });
});


describe('Prometheus', () => {
  it('writes the scrape job for this console, as the README does', () => {
    expect(scrapeConfig('192.168.1.11:9700', false)).toBe([
      'scrape_configs:',
      '  - job_name: sparkline',
      '    scrape_interval: 15s',
      '    static_configs:',
      '      - targets: ["192.168.1.11:9700"]',
      '    authorization:',
      '      credentials_file: /etc/prometheus/sparkline-metrics-token',
    ].join('\n'));
    expect(scrapeConfig('sparkline.example', true)).toContain('    scheme: https\n');
  });

  it('shows where to scrape and the job to paste, each with a copy button, and where to read more', () => {
    render(<PrometheusSection origin="http://192.168.1.11:9700" />);
    const section = screen.getByRole('region', { name: 'Prometheus' });
    expect(within(section).getByText('http://192.168.1.11:9700/metrics')).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Copy scrape address' })).toBeInTheDocument();
    expect(section.querySelector('pre')?.textContent).toBe(scrapeConfig('192.168.1.11:9700', false));
    expect(within(section).getByRole('button', { name: 'Copy scrape job' })).toBeInTheDocument();
    expect(within(section).getByText('metrics_token')).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Series, units and setup in the README (opens in a new tab)' })).toHaveAttribute('href', 'https://github.com/sfxnz/sparkline#prometheus');
    // An address is pasted, not run: no shell prompt before it.
    expect(section.querySelector('.cmd__prompt')).toBeNull();
  });

  it('handles opaque or invalid origins without throwing', () => {
    render(<PrometheusSection origin="null" />);
    const section = screen.getByRole('region', { name: 'Prometheus' });
    expect(within(section).getByText('http://localhost:9700/metrics')).toBeInTheDocument();
  });

  it('comes into view with focus on its title when the guide links to it', () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    window.history.replaceState(null, '', '/settings#prometheus');
    render(<PrometheusSection origin="http://192.168.1.11:9700" />);
    expect(scrolled).toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Prometheus' })).toHaveFocus();
    window.history.replaceState(null, '', '/');
  });
});

describe('Server settings concurrency and in-flight edits', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('serializes concurrent section saves so later saves merge onto latest state, and preserves in-flight edits', async () => {
    const user = userEvent.setup();
    const initial: ConsoleSettings = { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 };
    const puts: ConsoleSettings[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : '';
      if (url === '/api/v1/settings' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(initial), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === '/api/v1/settings' && init?.method === 'PUT') {
        const body = JSON.parse(init.body as string) as ConsoleSettings;
        puts.push(body);
        if (puts.length === 1) await firstGate;
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    render(<Settings />);
    const rateInput = await screen.findByLabelText('Electricity price');
    const offlineInput = screen.getByLabelText('Mark “Offline” after');

    await user.clear(rateInput);
    await user.type(rateInput, '0.40');
    await user.clear(offlineInput);
    await user.type(offlineInput, '60');

    const energyRegion = screen.getByRole('region', { name: 'Energy' });
    const freshnessRegion = screen.getByRole('region', { name: 'Data freshness' });

    // Start Energy save (in-flight), then start Freshness save concurrently, AND edit rate while saving.
    await user.click(within(energyRegion).getByRole('button', { name: 'Save' }));
    await user.click(within(freshnessRegion).getByRole('button', { name: 'Save' }));
    await user.clear(rateInput);
    await user.type(rateInput, '0.55');

    releaseFirst();
    await waitFor(() => { expect(puts).toHaveLength(2); });

    // Second PUT must carry the first PUT's energy_rate_per_kwh (0.4) AND the second section's offline_after_s (60).
    expect(puts[0]).toMatchObject({ energy_rate_per_kwh: 0.4, offline_after_s: 30 });
    expect(puts[1]).toMatchObject({ energy_rate_per_kwh: 0.4, offline_after_s: 60 });
    // The user's in-flight edit ('0.55') must NOT be overwritten by the resolved '0.4'.
    expect(rateInput).toHaveValue('0.55');
  });
});
