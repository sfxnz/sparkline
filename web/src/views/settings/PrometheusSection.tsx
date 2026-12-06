import { CommandLine } from '../../design/components/CommandLine';
import { Panel } from '../../design/components/Panel';
import { useHashTarget } from '../../design/useHashTarget';
import { SettingRow } from './parts';

const PROMETHEUS_DOCS = 'https://github.com/sfxnz/sparkline#prometheus';

export function scrapeConfig(host: string, https: boolean): string {
  return [
    'scrape_configs:',
    '  - job_name: sparkline',
    '    scrape_interval: 15s',
    ...(https ? ['    scheme: https'] : []),
    '    static_configs:',
    `      - targets: ["${host}"]`,
    '    authorization:',
    '      credentials_file: /etc/prometheus/sparkline-metrics-token',
  ].join('\n');
}

function parseOrigin(origin: string): { origin: string; host: string; https: boolean } {
  try {
    const u = new URL(origin);
    if (u.host && u.origin !== 'null') {
      return { origin: u.origin, host: u.host, https: u.protocol === 'https:' };
    }
  } catch {
    // Opaque or malformed origin (e.g. sandboxed iframe with 'null').
  }
  return { origin: 'http://localhost:9700', host: 'localhost:9700', https: false };
}

/** Where Prometheus scrapes this console, and the job to paste. Nothing to switch on: /metrics is always served. */
export function PrometheusSection({ origin = window.location.origin, highlighted }: { origin?: string; highlighted?: boolean }) {
  useHashTarget('prometheus');
  const url = parseOrigin(origin);
  return (
    <Panel
      id="prometheus"
      className={highlighted ? 'set-panel--highlight' : undefined}
      title="Prometheus"
      subtitle="Every node’s latest reading is already served for Prometheus. Nothing to turn on here."
    >
      <div className="set-rows">
        <SettingRow id="set-prom-url" title="Scrape address" description="The address of this console as your browser reaches it. Prometheus needs to reach the same one.">
          <div className="set-copy"><CommandLine text={`${url.origin}/metrics`} what="scrape address" prompt={false} /></div>
        </SettingRow>
        <div className="set-block" role="group" aria-labelledby="set-prom-job-label">
          <span className="set-row__title" id="set-prom-job-label">Scrape job</span>
          <p className="set-row__desc">
            Add this to <code>prometheus.yml</code>. The file it names holds the token Prometheus sends: set the same value as{' '}
            <code>metrics_token</code> in <code>console.toml</code>. That token opens <code>/metrics</code> and nothing else.
          </p>
          <CommandLine text={scrapeConfig(url.host, url.https)} what="scrape job" />
          <p className="set-row__desc">
            <a className="set-link" href={PROMETHEUS_DOCS} target="_blank" rel="noreferrer">
              Series, units and setup in the README{' '}
              <span className="visually-hidden">(opens in a new tab)</span>
            </a>
          </p>
        </div>
      </div>
    </Panel>
  );
}
