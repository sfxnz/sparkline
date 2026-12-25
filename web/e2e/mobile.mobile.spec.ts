/// <reference lib="dom" />
// Mobile (390x844, hasTouch: true) regression suite: zero horizontal overflow / main.shell__content clipping,
// legible /wall typography (>= 12px), mobile drawer open/close, Tooltip tap toggle, and >= 44x44px touch targets.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const wsInfo = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/workstation/info.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const wsSample = JSON.parse(readFileSync(new URL('../src/test/fixtures/platforms/workstation/sample.json', import.meta.url), 'utf8')) as Record<string, unknown>;

async function ready(page: import('@playwright/test').Page) {
  await expect(page.locator('.toolbar__menu')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.conn__status')).toHaveText(/Live|Connected/, { timeout: 15_000 });
}

test('mobile inference targets carry from a saved sweep into comparisons and back', async ({ page }) => {
  const response = await page.request.get('/api/v1/bench/runs?limit=200');
  expect(response.ok()).toBeTruthy();
  const runs = (await response.json()) as {
    id: string; bench_id: string; status: string; params: { concurrency?: number; sweep?: boolean };
  }[];
  const inference = runs.filter((r) => r.bench_id === 'llm-inference' && r.status === 'succeeded');
  const sweep = inference.find((r) => r.params.sweep && r.params.concurrency === 32);
  const single = inference.find((r) => !r.params.sweep);
  if (!sweep || !single) throw new Error('Demo needs both a saved inference sweep and a single level');

  const runUrl = `/benchmarks/runs/${sweep.id}`;
  await page.goto(runUrl);
  const planner = page.getByRole('region', { name: 'Capacity planner' });
  const latency = planner.getByLabel(/First token p95, max/);
  await expect(planner).toContainText('Highest match');
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => planner.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await latency.fill('1');
  await latency.press('Enter');
  await expect(planner).toContainText('No recorded match');
  await page.goto(`/benchmarks/compare?ids=${sweep.id},${single.id}`);
  const row = page.getByRole('row', { name: /Highest match/ });
  await expect(row).toContainText('No match');
  await expect(row).toContainText('Single level');
  await page.locator('summary').filter({ hasText: 'Capacity targets' }).tap();
  await expect(page.getByLabel(/First token p95, max/)).toHaveValue('1');
  await page.getByRole('button', { name: 'Reset targets' }).tap();
  await expect(row).toContainText(/\d+ streams?/);
  await expect(row).toContainText('Simulated');
  await page.goto(runUrl);
  await expect(latency).toHaveValue('750');
  await expect(planner).toContainText('Highest match');
});

test('all routes at 390x844 have zero horizontal overflow, unclipped main.shell__content, and >= 44px touch targets', async ({ page }) => {
  test.setTimeout(120_000);
  const runsRes = await page.request.get('/api/v1/bench/runs?limit=5');
  const runs = (await runsRes.json()) as { id: string }[];
  const runRoute = runs[0] ? `/benchmarks/runs/${runs[0].id}` : null;

  const routes = [
    '/',
    '/node/spark1',
    '/node/spark1/memory',
    '/node/spark1/thermals',
    '/alerts',
    '/benchmarks',
    ...(runRoute ? [runRoute] : []),
    '/fit',
    '/recipes',
    '/recommendations',
    '/settings',
  ];

  for (const route of routes) {
    await page.goto(route);
    await ready(page);
    await page.waitForTimeout(350);

    const layout = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('main.shell__content');
      const toolbar = document.querySelector<HTMLElement>('.toolbar');
      const touchTargets = [
        ...document.querySelectorAll<HTMLElement>(
          '.toolbar__menu, .toolbar__search, .tabs__tab, .segmented__option, .btn, .procs__toggle, .rules-check, .bench-select-wrap, .ov-card__title, .bench-card__last',
        ),
      ]
        .filter((el) => el.offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            cls: el.className,
            inCmd: !!el.closest('.cmd'),
            w: Math.round(r.width * 10) / 10,
            h: Math.round(r.height * 10) / 10,
          };
        });

      const switchTargets = [...document.querySelectorAll<HTMLElement>('.ds-switch')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => {
          const after = getComputedStyle(el, '::after');
          return {
            cls: 'ds-switch::after',
            inCmd: false,
            w: Math.round(parseFloat(after.width || '0') * 10) / 10,
            h: Math.round(parseFloat(after.height || '0') * 10) / 10,
          };
        });

      const tooSmall = [...touchTargets, ...switchTargets].filter(
        (t) =>
          t.h < 43.5 ||
          ((t.cls.includes('btn--icon') || t.cls.includes('toolbar__menu') || t.cls.includes('bench-select-wrap') || t.cls === 'ds-switch::after' || t.inCmd) && t.w < 43.5),
      );

      const contentRect = content?.getBoundingClientRect();
      const offenders = content && contentRect
        ? [...content.querySelectorAll<HTMLElement>('*')]
            .filter((el) => !el.parentElement?.closest('.table-wrap') && (el.getBoundingClientRect().right > contentRect.right + 1 || el.scrollWidth > content.clientWidth + 1))
            .slice(0, 8)
            .map((el) => `${el.tagName.toLowerCase()}.${el.className}(sw=${el.scrollWidth},cw=${el.clientWidth},r=${Math.round(el.getBoundingClientRect().right)})`)
        : [];

      return {
        docScrollW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
        contentScrollW: content ? content.scrollWidth : 0,
        contentClientW: content ? content.clientWidth : 0,
        toolbarPos: toolbar ? getComputedStyle(toolbar).position : '',
        tooSmall,
        offenders,
      };
    });

    expect(layout.docScrollW, `${route} document overflow`).toBeLessThanOrEqual(layout.winW + 1);
    expect(layout.contentScrollW, `${route} main.shell__content clipping (${layout.offenders.join(', ')})`).toBeLessThanOrEqual(layout.contentClientW + 1);
    expect(layout.toolbarPos, `${route} toolbar should not be sticky on mobile`).not.toBe('sticky');
    expect(layout.tooSmall, `${route} touch targets < 44px`).toEqual([]);
  }
});

test('/wall on 390x844 has legible >= 12px typography and zero horizontal overflow', async ({ page }) => {
  await page.goto('/wall');
  await expect(page.locator('h1.wall-hero__sentence')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.wall-tile').first()).toBeVisible({ timeout: 15_000 });

  const wall = await page.evaluate(() => {
    const selectors = ['.wall-hero__sentence', '.wall-tile__name', '.wall-label', '.wall-from', '.wall-ticker'];
    const sizes = selectors.flatMap((sel) =>
      [...document.querySelectorAll<HTMLElement>(sel)].map((el) => ({
        sel,
        px: Math.round(parseFloat(getComputedStyle(el).fontSize) * 10) / 10,
      })),
    );
    const controls = [...document.querySelectorAll<HTMLElement>('.wall-controls .btn, .wall-controls select')]
      .filter((el) => el.offsetParent !== null)
      .map((el) => Math.round(el.getBoundingClientRect().height * 10) / 10);

    return {
      sizes,
      below12: sizes.filter((s) => s.px < 12),
      docScrollW: document.documentElement.scrollWidth,
      winW: window.innerWidth,
      controlsBelow44: controls.filter((h) => h < 43.5),
    };
  });

  expect(wall.sizes.length).toBeGreaterThan(0);
  expect(wall.below12, 'wall font sizes must be >= 12px on 390x844').toEqual([]);
  expect(wall.docScrollW).toBeLessThanOrEqual(wall.winW + 1);
  expect(wall.controlsBelow44).toEqual([]);
});

test('mobile navigation drawer opens, closes, and has >= 44px touch items', async ({ page }) => {
  await page.goto('/');
  await ready(page);

  const menuBtn = page.getByRole('button', { name: 'Open navigation menu' });
  await expect(menuBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.sidebar--drawer')).toHaveCount(0);

  await menuBtn.tap();
  const drawer = page.locator('.sidebar--drawer');
  await expect(drawer).toBeVisible();
  await expect(menuBtn).toHaveAttribute('aria-expanded', 'true');

  const navSizes = await drawer.locator('.nav__item').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent, w: r.width, h: r.height };
    }),
  );
  expect(navSizes.length).toBeGreaterThan(0);
  for (const item of navSizes) {
    expect(item.w, item.text).toBeGreaterThanOrEqual(44);
    expect(item.h, item.text).toBeGreaterThanOrEqual(43.5);
  }

  await drawer.getByRole('button', { name: 'Close navigation menu' }).tap();
  await expect(drawer).toHaveCount(0);
  await expect(menuBtn).toHaveAttribute('aria-expanded', 'false');
});

test('Tooltip toggles open on tap and dismisses on outside tap', async ({ page }) => {
  const now = Date.now() / 1000;
  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.route('**/api/v1/events**', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket('**/api/v1/stream*', (ws) => {
    ws.send(JSON.stringify({
      type: 'hello',
      cluster: {
        nodes: [{ node_id: 'ws1', url: '', status: 'online', since: now - 60, last_sample_ts: now, error: null, info: wsInfo, next_retry_ts: null }],
        settings: { energy_rate_per_kwh: 0.28, currency: '£', stale_after_s: 5, offline_after_s: 30, regression_pct: 5 },
        demo: true,
        version: 'test',
        server_time: now,
      },
    }));
    ws.send(JSON.stringify({
      type: 'sample',
      node_id: 'ws1',
      sample: { ...wsSample, node_id: 'ws1', ts: now, gpu: [], errors: { gpu: 'nvml: driver query failed on ws1' } },
    }));
  });

  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Node ws1' })).toBeVisible({ timeout: 15_000 });
  const totals = page.getByRole('region', { name: 'Cluster totals' });
  const trigger = totals.getByRole('button', { name: 'Why is this not reported?' }).first();
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  const tip = trigger.locator('xpath=..').locator('.tooltip');
  await expect(tip).not.toHaveAttribute('data-open', 'true');

  await trigger.tap();
  await expect(tip).toHaveAttribute('data-open', 'true');
  await expect(tip).toBeVisible();

  // Tapping outside dismisses the tooltip.
  await page.locator('.ov-hero__sentence').tap();
  await expect(tip).not.toHaveAttribute('data-open', 'true');
});
