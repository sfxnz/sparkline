/// <reference lib="dom" />
// Performance guards from the brief: no long tasks (> 50 ms) while the overview streams three demo nodes, and a lean
// startup bundle. The deeper measurements (frame times at 1x/4x CPU, initial load, multi-hour memory soak) are
// scripts: scripts/frames.mjs, scripts/load.mjs, scripts/soak.mjs (see web/perf/README.md).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, test, type WebSocketRoute } from '@playwright/test';

const gb10Info = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/info.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const gb10Sample = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/sample.json', import.meta.url), 'utf8')) as Record<string, unknown>;

const DIST = join(import.meta.dirname, '..', 'dist');
/** Startup JavaScript, gzip: the entry script, its modulepreloads and their static imports. */
const STARTUP_JS_BUDGET_KB = 200;
const STREAM_S = 20;

// A long task is a main-thread budget overrun; a stray one on a busy machine (parallel workers) gets one retry, a real
// regression fails both attempts.
test.describe.configure({ retries: 1 });

test('no long tasks over 50 ms while the overview streams', async ({ page }) => {
  test.setTimeout(60_000 + STREAM_S * 1000);
  let frames = 0;
  page.on('websocket', (ws) => { ws.on('framereceived', () => { frames++; }); });
  await page.addInitScript(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__long.push(Math.round(e.duration));
    }).observe({ type: 'longtask' });
  });
  await page.goto('/');
  // Live: every node card shows a number (the first render and the history back-fill are startup, not streaming).
  await expect
    .poll(() => page.evaluate(() => [...document.querySelectorAll('.ov-card')].filter((c) => /\d/.test(c.querySelector('.ov-card__stats .num')?.textContent ?? '')).length), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(2); // the demo takes spark3 offline for a while
  await page.waitForTimeout(2000);
  await page.evaluate(() => { (window as unknown as { __long: number[] }).__long.length = 0; });
  const frames0 = frames;
  await page.waitForTimeout(STREAM_S * 1000);
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  // It really streamed (a sample per node per second), and nothing blocked the main thread for more than 50 ms.
  expect(frames - frames0).toBeGreaterThanOrEqual(STREAM_S);
  expect(long, `long tasks (ms) during ${STREAM_S} s of streaming`).toEqual([]);
});

test('startup JavaScript stays within the gzip budget, with the benchmark suite split out', () => {
  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const queue = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1] ?? '');
  const startup = new Set<string>();
  while (queue.length) {
    const f = queue.shift() ?? '';
    if (startup.has(f)) continue;
    startup.add(f);
    // Static imports between chunks (`from"./x.js"`, `import"./x.js"`); import("./x.js") is lazy and not counted.
    for (const m of readFileSync(join(DIST, f), 'utf8').matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) queue.push(`assets/${m[1] ?? ''}`);
  }
  const files = [...startup];
  const kb = files.reduce((n, f) => n + gzipSync(readFileSync(join(DIST, f)), { level: 9 }).length, 0) / 1024;
  expect(kb, `startup JS ${kb.toFixed(1)} KB gzip: ${files.join(', ')}`).toBeLessThan(STARTUP_JS_BUDGET_KB);
  // The lazy pages are not in the startup graph.
  for (const lazy of ['Benchmarks', 'Recommendations', 'Recipes', 'Alerts', 'Fit', 'Settings', 'Wall', 'Login', 'motionFeatures']) {
    expect(files.some((f) => f.startsWith(`assets/${lazy}-`)), `${lazy} chunk loaded at startup`).toBe(false);
  }
  // Checked by source module, not chunk name: an eager import merges a module into a startup chunk instead of loading a
  // chunk of its own. Vite's own preload helper, when it gets a chunk, has no sourcemap.
  const maps = files.map((f) => join(DIST, `${f}.map`)).filter((m) => existsSync(m));
  const sources = maps.flatMap((m) => (JSON.parse(readFileSync(m, 'utf8')) as { sources: string[] }).sources);
  expect(sources, 'startup chunks have sourcemaps').not.toEqual([]);
  for (const late of ['node_modules/uplot/', 'src/app/CommandPalette.tsx']) {
    expect(sources.filter((s) => s.includes(late)), `${late} in the startup graph`).toEqual([]);
  }
});

test('no long tasks over 50 ms while the CPU heatmap streams', async ({ page }) => {
  const cpuStreamS = 10;
  test.setTimeout(60_000 + cpuStreamS * 1000);
  let frames = 0;
  page.on('websocket', (ws) => { ws.on('framereceived', () => { frames++; }); });
  await page.addInitScript(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__long.push(Math.round(e.duration));
    }).observe({ type: 'longtask' });
  });
  await page.goto('/node/spark1/cpu');
  await expect(page.locator('.heatmap__canvas-wrap')).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => frames, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(1500);
  await page.evaluate(() => { (window as unknown as { __long: number[] }).__long.length = 0; });
  const frames0 = frames;
  await page.waitForTimeout(cpuStreamS * 1000);
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  expect(frames - frames0).toBeGreaterThanOrEqual(cpuStreamS);
  expect(long, `long tasks (ms) during ${cpuStreamS} s of CPU heatmap streaming`).toEqual([]);
});

test('WebSocket reconnect restores Live status and fresh samples without page errors or long tasks', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => { pageErrors.push(err.message); });
  await page.addInitScript(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__long.push(Math.round(e.duration));
    }).observe({ type: 'longtask' });
  });

  let connections = 0;
  let firstWs: WebSocketRoute | null = null;
  const makeHello = (ts: number) => JSON.stringify({
    type: 'hello',
    cluster: {
      nodes: [{ node_id: 'spark1', url: '', status: 'online', since: ts - 120, last_sample_ts: ts, error: null, info: { ...gb10Info, node_id: 'spark1' }, next_retry_ts: null }],
      settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
      demo: true,
      version: 'test',
      server_time: ts,
    },
  });

  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.route('**/api/v1/events**', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    connections++;
    const now = Date.now() / 1000;
    const baseGpus = gb10Sample.gpu as Record<string, unknown>[];
    if (connections === 1) {
      firstWs = ws;
      ws.send(makeHello(now));
      ws.send(JSON.stringify({
        type: 'sample',
        node_id: 'spark1',
        sample: { ...gb10Sample, node_id: 'spark1', ts: now, gpu: baseGpus.map((g) => ({ ...g, util: 37 })) },
      }));
    } else {
      setTimeout(() => {
        const ts = Date.now() / 1000;
        ws.send(makeHello(ts));
        ws.send(JSON.stringify({
          type: 'sample',
          node_id: 'spark1',
          sample: { ...gb10Sample, node_id: 'spark1', ts, gpu: baseGpus.map((g) => ({ ...g, util: 84 })) },
        }));
      }, 600);
    }
  });

  await page.goto('/node/spark1');
  await expect(page.locator('.conn__status')).toHaveText('Live', { timeout: 15_000 });
  await expect(page.locator('.nhead [data-status]')).toHaveAttribute('data-status', 'healthy');
  await expect(page.locator('figure.tschart canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  await expect.poll(() => firstWs !== null).toBe(true);
  await page.evaluate(() => { (window as unknown as { __long: number[] }).__long.length = 0; });
  await (firstWs as unknown as WebSocketRoute).close();

  await expect(page.locator('.conn__status')).toHaveText(/Reconnecting/, { timeout: 5_000 });
  await expect(page.locator('.nhead [data-status]')).toHaveAttribute('data-status', 'stale');

  // Client reconnects automatically and restores Live status + fresh sample.
  await expect.poll(() => connections, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.conn__status')).toHaveText('Live', { timeout: 15_000 });
  await expect(page.locator('.nhead [data-status]')).toHaveAttribute('data-status', 'healthy');
  await expect(page.locator('.nstats').first()).toContainText('84');
  expect(pageErrors).toEqual([]);
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  expect(long).toEqual([]);
});
