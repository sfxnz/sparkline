/// <reference lib="dom" />
// E2E verification for the redesigned Decode (`llm-decode`) and Prefill (`llm-prefill`) benchmark
// views, 2x PNG ShareCard dialog, and chromeless /benchmarks/runs/:id/card screenshot route in both
// dark and light themes (including WCAG AA + best-practice axe checks).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

interface RunRow {
  id: string;
  bench_id: string;
  status: string;
}

async function axeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  return results.violations.map(
    (v) => `${v.impact ?? ''} ${v.id}: ${v.help} (${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')})`,
  );
}

async function seededByBench(page: Page, benchId: string): Promise<RunRow> {
  const res = await page.request.get(`/api/v1/bench/runs?bench_id=${encodeURIComponent(benchId)}&limit=20`);
  expect(res.ok()).toBe(true);
  const runs = (await res.json()) as RunRow[];
  const found = runs.find((r) => r.status === 'succeeded');
  expect(found, `expected a seeded succeeded ${benchId} run in --demo`).toBeTruthy();
  return found as RunRow;
}

test.describe('Decode & Prefill benchmark ladder views and card route', () => {
  test('RunView renders Decode and Prefill ladders and ShareCard dialog exports 2x PNG', async ({ page }) => {
    const decodeRun = await seededByBench(page, 'llm-decode');
    await page.goto(`/benchmarks/runs/${decodeRun.id}`);
    const decodeCard = page.locator('.spark-card[data-bench-kind="decode"]');
    await expect(decodeCard).toBeVisible({ timeout: 15_000 });
    await expect(decodeCard.getByText('DECODE BENCHMARK')).toBeVisible();
    await expect(decodeCard.getByText(/Prose · 256 tok · t=0\.7 · thinking on/)).toBeVisible();
    await expect(decodeCard.getByText('PEAK TOK/S')).toBeVisible();
    await expect(decodeCard.getByText('github.com/sfxnz/sparkline')).toBeVisible();

    await page.getByRole('button', { name: 'Share card' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Share card' });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('img')).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByRole('link', { name: 'Card view' })).toHaveAttribute(
      'href',
      `/benchmarks/runs/${decodeRun.id}/card`,
    );
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Run again' }).first().click();
    const cfgDialog = page.getByRole('dialog');
    await expect(cfgDialog).toBeVisible();
    await expect(cfgDialog.getByLabel('Temperature')).toHaveValue('0.7');
    await expect(cfgDialog.getByRole('switch', { name: 'Thinking' })).toHaveCount(0);
    await expect(cfgDialog.getByText('Code', { exact: true })).toHaveCount(0);
    await expect(cfgDialog.getByText('Structured', { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(cfgDialog).toBeHidden();

    const prefillRun = await seededByBench(page, 'llm-prefill');
    await page.goto(`/benchmarks/runs/${prefillRun.id}`);
    const prefillCard = page.locator('.spark-card[data-bench-kind="prefill"]');
    await expect(prefillCard).toBeVisible({ timeout: 15_000 });
    await expect(prefillCard.getByText('PREFILL BENCHMARK')).toBeVisible();
    await expect(prefillCard.getByText('PEAK TOK/S')).toBeVisible();
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`chromeless /card route renders Decode & Prefill cleanly in ${theme} theme with zero axe violations`, async ({ page }) => {
      const decodeRun = await seededByBench(page, 'llm-decode');
      await page.goto(`/benchmarks/runs/${decodeRun.id}/card?theme=${theme}`);
      const decodeCard = page.locator('[data-card-ready="true"]');
      await expect(decodeCard).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
      expect(await axeViolations(page)).toEqual([]);

      const prefillRun = await seededByBench(page, 'llm-prefill');
      await page.goto(`/benchmarks/runs/${prefillRun.id}/card?theme=${theme}`);
      const prefillCard = page.locator('[data-card-ready="true"]');
      await expect(prefillCard).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
      expect(await axeViolations(page)).toEqual([]);
    });
  }
});
