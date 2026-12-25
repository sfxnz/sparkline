/// <reference lib="dom" />
// Deterministic visual regression baselines across dark/light themes, desktop (1440x900), mobile (390x844),
// Overview, Node GPU, Wall mode, and Alerts.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const FIXED_ISO = '2026-10-03T12:00:00.000Z';
const FIXED_MS = Date.parse(FIXED_ISO);
const FIXED_S = FIXED_MS / 1000;

const gb10Info = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/info.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const gb10Sample = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/sample.json', import.meta.url), 'utf8')) as Record<string, unknown>;

test.use({ timezoneId: 'UTC', locale: 'en-GB' });

async function stubDeterministicConsole(page: Page) {
  await page.addInitScript((fixedMs: number) => {
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(fixedMs);
        else super(...(args as [number]));
      }
      static override now() {
        return fixedMs;
      }
    }
    Object.setPrototypeOf(FixedDate, RealDate);
    window.Date = FixedDate as DateConstructor;
  }, FIXED_MS);

  const ts = Array.from({ length: 30 }, (_, i) => FIXED_S - (29 - i) * 60);
  const makeInfo = (id: string) => ({ ...gb10Info, node_id: id, hostname: id, boot_time: FIXED_S - 86_400 });
  const baseGpus = gb10Sample.gpu as Record<string, unknown>[];
  const modelServers = gb10Sample.llm as Record<string, unknown>[];
  const makeSample = (id: string, util: number, temp: number, power: number, sampleTs = FIXED_S) => ({
    ...gb10Sample,
    node_id: id,
    ts: sampleTs,
    gpu: baseGpus.map((g) => ({ ...g, util, temp_c: temp, power_w: power })),
    // The fixture represents a successful scrape at the same time as each sample.
    llm: modelServers.map((s) => ({ ...s, scraped_ts: sampleTs })),
  });

  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => {
    const node = new URL(route.request().url()).searchParams.get('node') ?? 'spark1';
    const base = node === 'spark1' ? 68 : 24;
    const samples = ts.map((t, i) => makeSample(node, base + ((i * 3) % 15), 58 + (i % 10), 28 + (i % 12), t));
    return route.fulfill({ json: { node_id: node, samples } });
  });
  await page.route('**/api/v1/history**', (route) => {
    const url = new URL(route.request().url());
    const node = url.searchParams.get('node') ?? 'spark1';
    const keys = (url.searchParams.get('keys') ?? '').split(',').filter(Boolean);
    const offset = node === 'spark1' ? 18 : 4;
    const series: Record<string, number[]> = {};
    for (const k of keys) {
      if (k.includes('energy_j')) series[k] = ts.map((_, i) => 120_000_000 + i * 2500);
      else if (k.includes('temp')) series[k] = ts.map((_, i) => 54 + offset / 2 + ((i * 2) % 14));
      else if (k.includes('power')) series[k] = ts.map((_, i) => 24 + offset + ((i * 3) % 18));
      else if (k.includes('clock')) series[k] = ts.map((_, i) => 1400 + ((i * 40) % 700));
      else series[k] = ts.map((_, i) => 22 + offset + ((i * 5) % 45));
    }
    return route.fulfill({ json: { node_id: node, resolution_s: 60, ts, series, min: {}, max: {} } });
  });
  await page.route('**/api/v1/events**', (route) =>
    route.fulfill({
      json: [
        {
          id: 101,
          ts: FIXED_S - 180,
          node_id: 'spark2',
          severity: 'warning',
          kind: 'alert',
          rule_id: 'gpu_temp_warn',
          title: 'GPU temperature elevated on spark2',
          detail: '84 °C >= 82 °C',
          metric: 'gpu0.temp_c',
          value: 84,
          resolved_ts: null,
          acked: false,
        },
        {
          id: 100,
          ts: FIXED_S - 1800,
          node_id: 'spark1',
          severity: 'info',
          kind: 'recovered',
          rule_id: 'gpu_temp_warn',
          title: 'GPU temperature returned to normal on spark1',
          detail: '64 °C',
          metric: 'gpu0.temp_c',
          value: 64,
          resolved_ts: FIXED_S - 1700,
          acked: false,
        },
      ],
    }),
  );
  await page.route('**/api/v1/alerts/rules/status', (route) => route.fulfill({ json: { reset: false } }));
  await page.route('**/api/v1/alerts/rules', (route) =>
    route.fulfill({
      json: [
        { id: 'gpu_temp_warn', name: 'GPU temperature warning', kind: 'threshold', metric: 'gpu0.temp_c', op: '>', threshold: 82, for_s: 30, severity: 'warning', enabled: true, nodes: null },
        { id: 'gpu_temp_crit', name: 'GPU temperature critical', kind: 'threshold', metric: 'gpu0.temp_c', op: '>', threshold: 90, for_s: 15, severity: 'critical', enabled: true, nodes: null },
      ],
    }),
  );
  await page.route('**/api/v1/notify/channels', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    ws.send(JSON.stringify({
      type: 'hello',
      cluster: {
        nodes: [
          { node_id: 'spark1', url: '', status: 'online', since: FIXED_S - 86_400, last_sample_ts: FIXED_S, error: null, info: makeInfo('spark1'), next_retry_ts: null },
          { node_id: 'spark2', url: '', status: 'online', since: FIXED_S - 86_400, last_sample_ts: FIXED_S, error: null, info: makeInfo('spark2'), next_retry_ts: null },
        ],
        settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
        demo: true,
        version: '0.5.0',
        server_time: FIXED_S,
      },
    }));
    ws.send(JSON.stringify({ type: 'sample', node_id: 'spark1', sample: makeSample('spark1', 68, 62, 34) }));
    ws.send(JSON.stringify({ type: 'sample', node_id: 'spark2', sample: makeSample('spark2', 24, 84, 18) }));
  });
}

async function settle(page: Page) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.waitForTimeout(250);
}

for (const scheme of ['dark', 'light'] as const) {
  test(`desktop visual baselines (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubDeterministicConsole(page);

    await page.goto('/?range=1h');
    await expect(page.getByRole('region', { name: 'Node spark1' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('figure.tschart canvas').first()).toBeVisible();
    await settle(page);
    await expect(page).toHaveScreenshot(`overview-${scheme}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.01 });

    await page.goto('/node/spark1/gpu?range=1h');
    await expect(page.locator('figure.tschart canvas').first()).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot(`node-gpu-${scheme}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.01 });

    await page.goto('/wall?range=1h');
    await expect(page.locator('.wall-tile').first()).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot(`wall-${scheme}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.01 });

    await page.goto('/alerts');
    await expect(page.getByRole('region', { name: 'Timeline' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.rules-table tbody tr').first()).toBeVisible({ timeout: 15_000 });
    await settle(page);
    await expect(page).toHaveScreenshot(`alerts-${scheme}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.01 });
  });

  test(`mobile visual baseline (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    await stubDeterministicConsole(page);

    await page.goto('/?range=1h');
    await expect(page.getByRole('region', { name: 'Node spark1' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('figure.tschart canvas').first()).toBeVisible();
    await settle(page);
    await expect(page).toHaveScreenshot(`overview-mobile-${scheme}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.01 });
  });
}

test('wall mobile visual baseline (dark)', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await stubDeterministicConsole(page);

  await page.goto('/wall?range=1h');
  await expect(page.locator('.wall-tile').first()).toBeVisible({ timeout: 15_000 });
  await settle(page);
  await expect(page).toHaveScreenshot('wall-mobile-dark.png', { animations: 'disabled', maxDiffPixelRatio: 0.01 });
});
