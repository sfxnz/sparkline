/// <reference lib="dom" />
// Black-box chart interaction tests: crosshair sync, drag-zoom hysteresis (>= 6px vs < 6px), Escape drag
// cancellation, double-click / button reset, ChartDataTable sync + pagination + CSV export, Heatmap hover/tap
// inspection + 3-digit core labels, and Sparkline keyboard-scrub aria-live readout.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const gb10Info = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/info.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const gb10Sample = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/sample.json', import.meta.url), 'utf8')) as Record<string, unknown>;

async function stubChartConsole(page: Page, opts?: { cores?: number; pointCount?: number }) {
  const now = Math.floor(Date.now() / 1000);
  const count = opts?.pointCount ?? 40;
  const ts = Array.from({ length: count }, (_, i) => now - (count - 1 - i) * 60);
  const coreCount = opts?.cores ?? 20;
  const cores = Array.from({ length: coreCount }, (_, i) => ({
    id: i,
    kind: i < Math.floor(coreCount / 2) ? 'performance' : 'efficiency',
    model: i < Math.floor(coreCount / 2) ? 'Cortex-X925' : 'Cortex-A725',
  }));
  const info = { ...gb10Info, node_id: 'spark1', cores };

  const coreSample: Record<string, number> = {};
  for (let i = 0; i < coreCount; i++) {
    coreSample[`cpu.core${i}.util`] = 20 + ((i * 7) % 70);
  }
  const sample = {
    ...gb10Sample,
    node_id: 'spark1',
    ts: now,
    cpu: { ...(gb10Sample.cpu as Record<string, unknown>), per_core_util: Array.from({ length: coreCount }, (_, i) => 20 + ((i * 7) % 70)) },
  };

  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/events**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/v1/live**', (route) => {
    const baseGpus = gb10Sample.gpu as Record<string, unknown>[];
    const samples = ts.map((t, idx) => ({
      ...sample,
      ts: t,
      gpu: baseGpus.map((g) => ({ ...g, util: 30 + ((idx * 3) % 50), power_w: 25 + (idx % 30), temp_c: 55 + (idx % 20) })),
    }));
    return route.fulfill({ json: { node_id: 'spark1', samples } });
  });
  await page.route('**/api/v1/history**', (route) => {
    const keysParam = new URL(route.request().url()).searchParams.get('keys') ?? '';
    const keys = keysParam.split(',').filter(Boolean);
    const series: Record<string, number[]> = {};
    for (const k of keys) {
      if (k.includes('temp')) series[k] = ts.map((_, i) => 52 + ((i * 2) % 25));
      else if (k.includes('power')) series[k] = ts.map((_, i) => 22 + ((i * 3) % 35));
      else if (k.includes('clock')) series[k] = ts.map((_, i) => 1200 + ((i * 50) % 900));
      else series[k] = ts.map((_, i) => 25 + ((i * 4) % 65));
    }
    return route.fulfill({ json: { node_id: 'spark1', resolution_s: 60, ts, series, min: {}, max: {} } });
  });
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    ws.send(JSON.stringify({
      type: 'hello',
      cluster: {
        nodes: [{ node_id: 'spark1', url: '', status: 'online', since: now - 3600, last_sample_ts: now, error: null, info, next_retry_ts: null }],
        settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
        demo: true,
        version: 'test',
        server_time: now,
      },
    }));
    const baseGpus = gb10Sample.gpu as Record<string, unknown>[];
    for (const [dt, utilVal] of [[60, 25], [30, 48], [0, 75]] as const) {
      ws.send(JSON.stringify({
        type: 'sample',
        node_id: 'spark1',
        sample: { ...sample, ts: now - dt, gpu: baseGpus.map((g) => ({ ...g, util: utilVal })) },
      }));
    }
  });
}

test('crosshair syncs across charts, drag hysteresis ignores < 6px, Escape cancels drag, and Reset zoom restores', async ({ page }) => {
  await stubChartConsole(page, { pointCount: 40 });
  await page.goto('/node/spark1/gpu?range=1h');

  const charts = page.locator('figure.tschart');
  await expect(charts.first().locator('.u-over')).toBeVisible({ timeout: 15_000 });
  expect(await charts.count()).toBeGreaterThanOrEqual(2);

  const firstPlot = charts.nth(0).locator('.u-over');
  const secondChart = charts.nth(1);
  const box = await firstPlot.boundingBox();
  if (!box) throw new Error('missing plot bounding box');

  // Crosshair sync: hovering chart 0 updates chart 1's legend time and value.
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await expect(charts.nth(0).locator('.tschart__legend-time')).toContainText(/^at /);
  await expect(secondChart.locator('.tschart__legend-time')).toContainText(/^at /);

  // Micro-drag (< 6 px) must NOT trigger drag-zoom.
  const cx = box.x + box.width * 0.5;
  const cy = box.y + box.height * 0.5;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 3, cy);
  await page.mouse.up();
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveCount(0);

  // Escape mid-drag must cancel the drag cleanly without zooming.
  await page.mouse.move(box.x + box.width * 0.25, cy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.65, cy, { steps: 6 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveCount(0);

  // Real drag (>= 6 px) zooms in and shows Reset zoom button.
  await page.mouse.move(box.x + box.width * 0.25, cy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, cy, { steps: 10 });
  await page.mouse.up();
  await expect(charts.nth(0).getByRole('button', { name: 'Reset zoom' })).toBeVisible();

  // Double-click resets zoom.
  await firstPlot.dblclick();
  await expect(charts.nth(0).getByRole('button', { name: 'Reset zoom' })).toHaveCount(0);
});

test('ChartDataTable paginates, exports CSV, and syncs on zoom and reset', async ({ page }) => {
  await stubChartConsole(page, { pointCount: 40 });
  await page.goto('/node/spark1/gpu?range=1h');

  const firstChart = page.locator('figure.tschart').first();
  await expect(firstChart.locator('.u-over')).toBeVisible({ timeout: 15_000 });

  await firstChart.getByRole('button', { name: /: data table$/ }).click();
  const tableRegion = firstChart.locator('.chart-table[role="region"]');
  await expect(tableRegion).toBeVisible();
  await expect(tableRegion.locator('.chart-table__meta')).toHaveText('Showing 1–25 of 40 samples');
  await expect(tableRegion.locator('.chart-table__page')).toHaveText('Page 1 of 2');

  // Pagination: Next -> page 2, Prev -> page 1
  await tableRegion.getByRole('button', { name: 'Next page' }).click();
  await expect(tableRegion.locator('.chart-table__meta')).toHaveText('Showing 26–40 of 40 samples');
  await expect(tableRegion.locator('.chart-table__page')).toHaveText('Page 2 of 2');
  await tableRegion.getByRole('button', { name: 'Previous page' }).click();
  await expect(tableRegion.locator('.chart-table__page')).toHaveText('Page 1 of 2');

  // CSV export triggers valid RFC-4180 CSV download
  const dlPromise = page.waitForEvent('download');
  await tableRegion.getByRole('button', { name: 'Export CSV' }).click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toMatch(/\.csv$/);
  const path = await dl.path();
  expect(path).toBeTruthy();
  if (path) {
    const csv = readFileSync(path, 'utf8');
    const lines = csv.trim().split(/\r?\n/);
    expect(lines[0]).toContain('Timestamp,Time,');
    expect(lines.length).toBe(41);
  }

  // Zoom narrows table sample count; Reset zoom restores all 40 samples.
  const box = await firstChart.locator('.u-over').boundingBox();
  if (!box) throw new Error('missing plot box');
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 10 });
  await page.mouse.up();
  await expect(tableRegion.locator('.chart-table__meta')).not.toHaveText('Showing 1–25 of 40 samples');

  await firstChart.getByRole('button', { name: 'Reset zoom' }).click();
  await expect(tableRegion.locator('.chart-table__meta')).toHaveText('Showing 1–25 of 40 samples');
});

test('Heatmap supports hover/click cell inspection, keyboard readout, and 3-digit core labels without overflow', async ({ page }) => {
  await stubChartConsole(page, { cores: 128, pointCount: 30 });
  await page.goto('/node/spark1/cpu?range=1h');

  const wrap = page.locator('.heatmap__canvas-wrap');
  await expect(wrap).toBeVisible({ timeout: 15_000 });

  const box = await wrap.boundingBox();
  if (!box) throw new Error('missing heatmap bounding box');

  // Hover over right half of canvas (plot area) shows cell readout.
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.2);
  await expect(page.locator('.heatmap__readout')).toContainText(/Core \d+ · (Performance|Efficiency) · .+ · \d+%/);

  // Click pins cell and updates polite live region; ArrowDown and Escape navigate/clear.
  await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.2);
  const live = page.locator('.heatmap .visually-hidden[aria-live="polite"]');
  await expect(live).toContainText(/Core \d+/);
  await page.keyboard.press('ArrowDown');
  await expect(live).toContainText(/Core \d+/);
  await page.keyboard.press('Escape');
  await expect(live).toHaveText('');

  // Verify 3-digit cores fit cleanly at desktop and 390px mobile.
  expect(await wrap.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(wrap).toBeVisible();
  expect(await wrap.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('Sparkline updates screen-reader aria-live readout only during keyboard scrub', async ({ page }) => {
  await stubChartConsole(page, { pointCount: 30 });
  await page.goto('/');

  const spark = page.locator('.sparkline[role="img"]').first();
  await expect(spark).toBeVisible({ timeout: 15_000 });
  const live = spark.locator('.visually-hidden[aria-live="polite"]');
  const readout = spark.locator('.sparkline__readout');

  // Focusing alone must NOT fire a live announcement.
  await spark.focus();
  await expect(readout).toHaveAttribute('data-visible', 'true');
  await expect(live).toHaveText('');

  // ArrowLeft / Home / End announce value + relative time.
  await page.keyboard.press('ArrowLeft');
  await expect(live).toHaveText(/\S+, .+/);
  const firstText = await live.textContent();

  await page.keyboard.press('Home');
  await expect(live).toHaveText(/\S+, .+/);
  const homeText = await live.textContent();
  expect(homeText).not.toBe(firstText);

  await page.keyboard.press('End');
  await expect(live).toHaveText(/\S+, .+/);

  await page.keyboard.press('Escape');
  await expect(readout).not.toHaveAttribute('data-visible', 'true');
  await expect(live).toHaveText('');
});
