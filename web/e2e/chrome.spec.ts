/// <reference lib="dom" />
// (DOM types: page.evaluate callbacks run in the browser.)
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

const gb10Info = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/info.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const gb10Sample = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/gb10/sample.json', import.meta.url), 'utf8')) as Record<string, unknown>;

/**
 * A stubbed console: auth ok, no history, and a stream whose first connection says hello. `server()` returns the
 * first stream connection so a test can push messages or close it; later connections are refused (console down).
 */
async function withConsole(page: Page) {
  const now = Date.now() / 1000;
  let first: WebSocketRoute | null = null;
  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    if (first) {
      void ws.close();
      return;
    }
    first = ws;
    ws.send(JSON.stringify({
      type: 'hello',
      cluster: {
        nodes: ['spark1', 'spark2'].map((id) => ({ node_id: id, url: '', status: 'online', since: now, last_sample_ts: now, error: null, info: null, next_retry_ts: null })),
        settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
        demo: true,
        version: 'test',
        server_time: now,
      },
    }));
  });
  return {
    server: async () => {
      await expect.poll(() => first !== null).toBe(true);
      return first as unknown as WebSocketRoute;
    },
  };
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

test('deep links reserve the toolbar height again after a short window is restored', async ({ page }) => {
  await withConsole(page);
  await page.goto('/');
  const toolbar = page.locator('.toolbar');
  for (const [width, height, sticky] of [[1440, 900, true], [1440, 300, false], [1440, 900, true], [320, 740, false], [1440, 900, true]] as const) {
    await page.setViewportSize({ width, height });
    await expect(toolbar).toHaveCSS('position', sticky ? 'sticky' : 'static');
    await expect.poll(() => toolbar.evaluate((el) => {
      const offset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--toolbar-offset'));
      return offset === (getComputedStyle(el).position === 'sticky' ? (el as HTMLElement).offsetHeight : 0);
    }), { message: `Scroll offset at ${width} × ${height}` }).toBe(true);
  }
});

test('production build keeps backdrop blur and the sidebar stays sticky with only its right hairline', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await withConsole(page);
  await page.goto('/');
  await expect(nav(page).getByRole('link', { name: /spark1.*Healthy/ })).toBeVisible();
  const sidebar = page.locator('.sidebar');
  const css = await sidebar.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { blur: cs.backdropFilter, left: cs.borderLeftWidth, top: cs.borderTopWidth, right: cs.borderRightWidth };
  });
  expect(css.blur).not.toBe('none');
  expect(css).toMatchObject({ left: '0px', top: '0px' });
  expect(css.right).not.toBe('0px');
  // The material runs the full scroll height; its contents are the sticky part.
  const inner = page.locator('.sidebar__inner');
  expect(await inner.evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  expect(await inner.evaluate((el) => el.getBoundingClientRect().top)).toBe(0);
  expect(await sidebar.evaluate((el) => el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(480);
  // Content now scrolls under the toolbar: it becomes a material with a hairline.
  await expect(page.locator('.toolbar')).toHaveClass(/is-scrolled/);
  expect(await page.locator('.toolbar').evaluate((el) => getComputedStyle(el).backdropFilter)).not.toBe('none');
});

test('system reduced transparency makes materials opaque', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
  await withConsole(page);
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  const { bg, blur } = await page.locator('.sidebar').evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, blur: getComputedStyle(el).backdropFilter }));
  expect(bg).toMatch(/^rgb\(/); // opaque, not rgba(…, 0.52)
  expect(blur).toBe('none');
});

test('losing the console turns every node stale and is announced; an open critical alert raises the node', async ({ page }) => {
  const { server } = await withConsole(page);
  await page.goto('/node/spark1');
  await expect(nav(page).getByRole('link', { name: /spark1.*Healthy/ })).toBeVisible();
  const ws = await server();

  ws.send(JSON.stringify({
    type: 'event',
    event: { id: 1, ts: Date.now() / 1000, node_id: 'spark1', severity: 'critical', kind: 'alert', rule_id: 'gpu_temp_crit', title: 'GPU temperature critical on spark1', detail: '', metric: 'gpu0.temp_c', value: 91, resolved_ts: null, acked: false },
  }));
  await expect(nav(page).getByRole('link', { name: /spark1.*Critical/ })).toBeVisible();
  await expect(page.locator('.nhead [data-status]')).toHaveAttribute('data-status', 'critical');
  await expect(nav(page).getByRole('link', { name: /spark2.*Healthy/ })).toBeVisible();

  await ws.close();
  await expect(page.getByRole('status').filter({ hasText: /^Reconnecting/ })).toBeVisible();
  await expect(nav(page).getByText('Healthy')).toHaveCount(0);
  await expect(nav(page).getByText('Critical')).toHaveCount(0);
  await expect(nav(page).getByRole('link', { name: /spark1.*Not reporting/ })).toBeVisible();
  await expect(page.locator('.nhead [data-status]')).toHaveAttribute('data-status', 'stale');
  await expect(page.getByText('Not live: the connection to Sparkline was lost')).toBeVisible();
  await expect(page.locator('[aria-live="polite"][role="status"]')).toContainText('Connection to Sparkline lost');
});

test('document title follows the page', async ({ page }) => {
  await withConsole(page);
  await page.goto('/');
  await expect(page).toHaveTitle('Overview · Sparkline');
  await nav(page).getByRole('link', { name: 'Alerts' }).click();
  await expect(page).toHaveTitle('Alerts · Sparkline');
  await page.goto('/wall');
  await expect(page).toHaveTitle('Wall mode · Sparkline');
});

test('single-key shortcuts can be turned off', async ({ page }) => {
  await withConsole(page);
  await page.goto('/');
  await expect(nav(page).getByRole('link', { name: /spark2/ })).toBeVisible();
  await page.keyboard.press('?');
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await help.getByRole('checkbox', { name: /Single-key shortcuts/ }).uncheck();
  await page.keyboard.press('Escape');
  await page.getByRole('radio', { name: 'Live' }).focus();
  await page.keyboard.press('2');
  await page.keyboard.press('t');
  await expect(page).toHaveURL(/\/$/);
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('combobox', { name: /Search views/ })).toBeFocused();
  await page.keyboard.type('single-key');
  await page.keyboard.press('Enter');
  await page.getByRole('radio', { name: 'Live' }).focus();
  await page.keyboard.press('2');
  await expect(page).toHaveURL(/\/node\/spark2$/);
});

test('controls grow with a 200% root font size instead of clipping text', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await withConsole(page);
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = '200%'; });
  });
  await page.goto('/node/spark1');
  await expect(page.getByRole('tab', { name: 'Summary' })).toBeVisible();
  const clipped = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.segmented__option, .nav__item, .tabs__tab, .toolbar__search, .btn, .conn__status, .kbd, .sidebar__name')]
      .filter((el) => el.offsetParent !== null && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1))
      .map((el) => `${el.className}: ${el.textContent}`),
  );
  expect(clipped).toEqual([]);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`wall mode is accessible (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await withConsole(page);
    await page.goto('/wall');
    await expect(page.getByRole('link', { name: 'Exit wall mode' })).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
  });
}

test('200% root font scaling auto-collapses sidebar, unsticks oversized toolbar, and avoids clipping across routes', async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      document.documentElement.style.fontSize = '200%';
    });
  });

  // At 1440x900 with 200% root font size (45rem < 61.5rem), desktop sidebar auto-collapses to the icon rail.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(nav(page).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.shell')).toHaveClass(/shell--collapsed/);

  // At 1280x800 with 200% root font size (40rem <= 40rem), shell switches to mobile drawer and unsticks tall toolbars.
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const route of ['/', '/node/spark1', '/alerts', '/benchmarks', '/fit', '/settings']) {
    await page.goto(route);
    await expect(page.locator('main.shell__content')).toBeVisible();
    await page.waitForTimeout(250);
    const metrics = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('main.shell__content');
      const toolbar = document.querySelector<HTMLElement>('.toolbar');
      const shell = document.querySelector<HTMLElement>('.shell');
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      return {
        shellClass: shell?.className ?? '',
        contentScrollW: content ? content.scrollWidth : 0,
        contentClientW: content ? content.clientWidth : 0,
        docScrollW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
        toolbarH: toolbar ? toolbar.offsetHeight : 0,
        toolbarPos: toolbar ? getComputedStyle(toolbar).position : '',
        vh,
      };
    });
    expect(metrics.shellClass, route).toMatch(/shell--mobile|shell--collapsed/);
    expect(metrics.contentScrollW, `${route} main.shell__content scrollWidth`).toBeLessThanOrEqual(metrics.contentClientW + 1);
    expect(metrics.docScrollW, `${route} document scrollWidth`).toBeLessThanOrEqual(metrics.winW + 1);
    if (metrics.toolbarH > metrics.vh * 0.18) {
      expect(metrics.toolbarPos, `${route} oversized toolbar must unstick`).toBe('static');
    }
  }

  // Wall mode at 200% root font scaling stays legible and unclipped.
  await page.goto('/wall');
  await expect(page.locator('h1.wall-hero__sentence')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.wall-tile').first()).toBeVisible({ timeout: 15_000 });
  const wallMetrics = await page.evaluate(() => {
    const sizes = [...document.querySelectorAll<HTMLElement>('.wall-hero__sentence, .wall-tile__name, .wall-label')]
      .map((el) => parseFloat(getComputedStyle(el).fontSize));
    return {
      minFont: sizes.length ? Math.min(...sizes) : 0,
      docScrollW: document.documentElement.scrollWidth,
      winW: window.innerWidth,
    };
  });
  expect(wallMetrics.minFont).toBeGreaterThanOrEqual(12);
  expect(wallMetrics.docScrollW).toBeLessThanOrEqual(wallMetrics.winW + 1);
});

test('RTL layout preserves logical chrome without horizontal overflow and keeps canvas plots LTR', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      const raw = localStorage.getItem('sparkline.prefs');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      localStorage.setItem('sparkline.prefs', JSON.stringify({ ...parsed, dir: 'rtl' }));
    } catch {
      /* ignore */
    }
    document.documentElement.setAttribute('dir', 'rtl');
  });

  for (const route of ['/', '/node/spark1/cpu', '/alerts']) {
    await page.goto(route);
    await expect(nav(page).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
    const check = await page.evaluate(() => ({
      dir: getComputedStyle(document.documentElement).direction,
      docScrollW: document.documentElement.scrollWidth,
      winW: window.innerWidth,
      plotDirs: [...document.querySelectorAll<HTMLElement>('.tschart__plot-wrap, .heatmap__canvas-wrap')].map((el) => el.getAttribute('dir') || getComputedStyle(el).direction),
    }));
    expect(check.dir, route).toBe('rtl');
    expect(check.docScrollW, `${route} RTL overflow`).toBeLessThanOrEqual(check.winW + 1);
    for (const d of check.plotDirs) expect(d, `${route} plot container dir`).toBe('ltr');
  }
});

test('zero 503 on / with an offline node, zero 404 on /apple-touch-icon.png, and every route has one h1', async ({ page }) => {
  const now = Date.now() / 1000;
  const historyRequests: string[] = [];
  const badResponses: string[] = [];
  page.on('response', (res) => {
    if (res.status() === 503 || res.status() === 404) {
      badResponses.push(`${res.status()} ${new URL(res.url()).pathname}`);
    }
  });

  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => route.fulfill({ json: { node_id: 'spark1', samples: [] } }));
  await page.route('**/api/v1/events**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/v1/history**', (route) => {
    historyRequests.push(route.request().url());
    const node = new URL(route.request().url()).searchParams.get('node');
    if (node === 'spark3') return route.fulfill({ status: 503, body: '' });
    return route.fulfill({ json: { node_id: node, resolution_s: 60, ts: [now - 120, now - 60], series: { 'gpu0.energy_j': [100_000, 105_000] }, min: {}, max: {} } });
  });
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    ws.send(JSON.stringify({
      type: 'hello',
      cluster: {
        nodes: [
          { node_id: 'spark1', url: '', status: 'online', since: now - 3600, last_sample_ts: now, error: null, info: { ...gb10Info, node_id: 'spark1' }, next_retry_ts: null },
          { node_id: 'spark3', url: '', status: 'offline', since: now - 60, last_sample_ts: now - 60, error: { message: 'Agent unreachable', cause: 'Connection refused', fix: '' }, info: { ...gb10Info, node_id: 'spark3' }, next_retry_ts: now + 15 },
        ],
        settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
        demo: true,
        version: 'test',
        server_time: now,
      },
    }));
    ws.send(JSON.stringify({ type: 'sample', node_id: 'spark1', sample: { ...gb10Sample, node_id: 'spark1', ts: now } }));
  });

  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Node spark3' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Cluster totals' })).toBeVisible();
  await page.waitForTimeout(300);

  expect(historyRequests.some((u) => u.includes('node=spark3'))).toBe(false);
  expect(badResponses).toEqual([]);

  const iconHref = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  expect(iconHref).toBe('/apple-touch-icon.png');
  const iconRes = await page.request.get('/apple-touch-icon.png');
  expect(iconRes.status()).toBe(200);
});

test('every route exposes one <h1> and zero aria-prohibited-attr on CommandLine routes', async ({ page }) => {
  const routes = ['/', '/node/spark1', '/alerts', '/benchmarks', '/recommendations', '/fit', '/recipes', '/settings', '/wall'];
  for (const route of routes) {
    await page.goto(route);
    if (route !== '/wall') await expect(nav(page).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('h1'), `${route} must have one <h1>`).toHaveCount(1);
  }

  for (const route of ['/alerts', '/settings', '/fit', '/node/spark1/memory']) {
    await page.goto(route);
    await expect(nav(page).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(300);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
    const prohibited = [...results.violations, ...results.incomplete].filter((r) => r.id === 'aria-prohibited-attr');
    expect(prohibited, `${route} aria-prohibited-attr`).toEqual([]);
  }
});

test('deep-link navigation and new shortcuts work across routes', async ({ page }) => {
  await page.route('**/api/v1/fit/lookup?*', (route) =>
    route.fulfill({ json: { repo: 'Qwen/Qwen3-8B', weights_bytes: 16_381_470_720, weights_upper_bound: false, num_layers: 36, num_kv_heads: 8, head_dim: 128, max_context: 40960, head_dim_worked_out: true } }),
  );

  // ?range= deep link
  await page.goto('/node/spark1?range=1h');
  await expect(nav(page).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('radio', { name: 'Last hour' })).toHaveAttribute('aria-checked', 'true');
  // Restore default Live range preference for subsequent tests.
  await page.getByRole('radio', { name: 'Live' }).click();
  await expect(page.getByRole('radio', { name: 'Live' })).toHaveAttribute('aria-checked', 'true');

  // /alerts?event=<id> deep link
  const eventsRes = await page.request.get('/api/v1/events?limit=10');
  const events = (await eventsRes.json()) as { id: number }[];
  if (events[0]) {
    await page.goto(`/alerts?event=${events[0].id}`);
    await expect(page.locator(`#event-${events[0].id}`)).toBeVisible({ timeout: 15_000 });
  } else {
    await page.goto('/alerts?event=999999');
    await expect(page.getByText(/Event #999999 is not in the timeline/)).toBeVisible({ timeout: 15_000 });
  }

  // /fit?repo= deep link
  await page.goto('/fit?repo=Qwen/Qwen3-8B');
  await expect(page.getByRole('textbox', { name: 'Hugging Face repo' })).toHaveValue('Qwen/Qwen3-8B');
  await expect(page.getByRole('status', { name: 'Weights' })).toHaveText('15.3 GiB');

  // /benchmarks?configure=1 deep link
  await page.goto('/benchmarks?configure=1');
  await expect(page.getByRole('dialog', { name: /^Configure / })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');

  // g c -> /recommendations, g f -> /fit, and sidebar Wall mode <Link> -> /wall
  await page.keyboard.press('g');
  await page.keyboard.press('c');
  await expect(page).toHaveURL(/\/recommendations$/);
  await page.keyboard.press('g');
  await page.keyboard.press('f');
  await expect(page).toHaveURL(/\/fit$/);
  await page.getByRole('link', { name: 'Wall mode' }).click();
  await expect(page).toHaveURL(/\/wall$/);
  await expect(page.getByRole('link', { name: 'Exit wall mode' })).toBeVisible();
});
