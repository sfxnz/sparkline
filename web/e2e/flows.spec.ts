/// <reference lib="dom" />
// Key flows against the demo console the Playwright config starts (simulated spark1-3, no auth). Only the
// notification channel routes are stubbed, because the demo console has no [[notify]] table: the build, the preview
// proxy, the console's REST + WebSocket and its alert engine are all real.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const TABS = ['summary', 'gpu', 'memory', 'cpu', 'network', 'storage', 'thermals', 'processes'] as const;
const ROUTES = ['/', ...TABS.map((t) => (t === 'summary' ? '/node/spark1' : `/node/spark1/${t}`)), '/alerts', '/benchmarks', '/recommendations', '/fit', '/recipes', '/settings', '/wall'];

/** Connected to the demo and the first node has reported (the sidebar lists it with a status). */
async function ready(page: Page) {
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
}

/** Every axe violation, whatever its impact (moderate ones such as duplicate landmarks are real problems too). */
async function axeViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
  return results.violations.map((v) => `${v.impact ?? ''} ${v.id}: ${v.help} (${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')})`);
}

test('overview renders every demo node with a health sentence', async ({ page }) => {
  await page.goto('/');
  await ready(page);
  await expect(page.locator('.toolbar__title')).toHaveText('Overview');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  for (const id of ['spark1', 'spark2', 'spark3']) {
    await expect(page.getByRole("link", { name: new RegExp(`^${id}\\b.*open node details`) })).toBeVisible();
  }
  // The hero answers "is my cluster healthy?" in words, not only colour.
  await expect(page.locator('.ov-hero__sentence')).toHaveText(/healthy|stale|offline|alert|critical|warning|temperature/i); // the demo's thermal episode reads "at its GPU slowdown temperature"
});

test('on a narrow screen the overview keeps its text inside its padding and starts no line with "·"', async ({ page }) => {
  await page.goto('/');
  await ready(page);
  await expect(page.locator('.ov-hero__sep')).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const layout = () => page.evaluate(() => {
      const sep = document.querySelector('.ov-hero__sep');
      const said = sep?.closest('p')?.querySelector('.ov-hero__workload');
      const lastLine = said ? [...said.getClientRects()].at(-1) : undefined;
      return {
        // The separator is on the line the workload's last word is on.
        separatorStartsALine: !sep || !lastLine || Math.abs(sep.getBoundingClientRect().top - lastLine.top) > 4,
        // A card's subtitle ends where the card's own content ends, at the latest.
        pastThePadding: [...document.querySelectorAll('.ov-card__workload')]
          .filter((el) => el.getBoundingClientRect().right > (el.closest('.panel__header')?.getBoundingClientRect().right ?? 0) - parseFloat(getComputedStyle(el.closest('.panel__header') ?? el).paddingRight) + 0.5)
          .map((el) => el.textContent),
      };
    });
    await expect.poll(layout, `${String(width)} px`).toEqual({ separatorStartsALine: false, pastThePadding: [] });
  }
  // A total's footer is a sentence too ("Today 0.012 kWh · £0.01"). However narrow its column, the "·" stays on
  // the line of the word before it.
  await page.setViewportSize({ width: 360, height: 844 });
  await expect(page.locator('.ov-totals .stat__footer', { hasText: '·' }).first()).toBeVisible();
  const linesThatStartWithTheDot = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.ov-totals .stat__footer')].flatMap((footer) => {
    const dotStartsALine = () => {
      let before: number | null = null;
      const walker = document.createTreeWalker(footer, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          if (!text.charAt(i).trim()) continue;
          const range = document.createRange();
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const top = range.getBoundingClientRect().top;
          if (text.charAt(i) === '·' && before !== null && top - before > 4) return true;
          before = top;
        }
      }
      return false;
    };
    const found: string[] = [];
    for (let width = 240; width >= 48 && !found.length; width -= 2) {
      footer.style.width = `${String(width)}px`;
      if (dotStartsALine()) found.push(`${footer.textContent} at ${String(width)} px`);
    }
    footer.style.width = '';
    return found;
  }));
  await expect.poll(linesThatStartWithTheDot).toEqual([]);
});

test('node tabs are reachable from the keyboard and keep the URL in step', async ({ page }) => {
  await page.goto('/');
  await ready(page);
  await page.keyboard.press('1'); // single-key shortcut: first node
  await expect(page).toHaveURL(/\/node\/spark1$/);
  const summary = page.getByRole('tab', { name: 'Summary' });
  await expect(summary).toHaveAttribute('aria-selected', 'true');
  await summary.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page).toHaveURL(/\/node\/spark1\/gpu$/);
  await expect(page.getByRole('tab', { name: 'GPU' })).toBeFocused();
  await expect(page.getByRole('tab', { name: 'GPU' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('End');
  await expect(page).toHaveURL(/\/node\/spark1\/processes$/);
  await expect(page.getByRole('heading', { name: 'Top processes' })).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(page).toHaveURL(/\/node\/spark1\/thermals$/);
  await expect(page.getByRole('tabpanel')).toContainText('GPU energy');
});

test('command palette jumps to a node tab', async ({ page }) => {
  await page.goto('/alerts');
  await ready(page);
  await page.keyboard.press('Control+k');
  const input = page.getByRole('combobox', { name: /Search views/ });
  await expect(input).toBeFocused();
  await input.fill('spark2 memory');
  await expect(page.getByRole('listbox', { name: 'Results' }).getByRole('option', { selected: true })).toHaveText(/spark2 › Memory/);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/node\/spark2\/memory$/);
  await expect(input).toBeHidden();
  await expect(page.getByText('Unified memory · shared by CPU and GPU', { exact: false })).toBeVisible();
});

test('lazy chunks that fail to load leave the rest of the overview working', async ({ page }) => {
  let aborted = 0;
  await page.route(/\/assets\/(CommandPalette|TimeSeriesChart)-[^/]*\.js$/, (route) => {
    aborted++;
    return route.abort('failed');
  });
  await page.goto('/');
  await ready(page);
  await expect.poll(() => aborted).toBe(2);
  await expect(page.locator('.toolbar__title')).toHaveText('Overview');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: /^spark1\b.*open node details/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'GPU activity' })).toContainText('The GPU activity panel couldn’t be displayed');
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('combobox', { name: /Search views/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const html = page.locator('html');
  const flipped = (await html.getAttribute('data-theme')) === 'dark' ? 'light' : 'dark';
  await page.keyboard.press('t');
  await expect(html).toHaveAttribute('data-theme', flipped);
  await page.keyboard.press('2');
  await expect(page).toHaveURL(/\/node\/spark2$/);
});

test('the GPU activity panel is busy until its chart chunk arrives', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/assets\/TimeSeriesChart-[^/]*\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/');
  await ready(page);
  await expect(page.getByRole('link', { name: /^spark1\b.*open node details/ })).toBeVisible();
  const panel = page.getByRole('region', { name: 'GPU activity' });
  await expect(panel).toHaveAttribute('aria-busy', 'true');
  release();
  await expect(panel.locator('canvas').first()).toBeVisible();
  await expect(panel).not.toHaveAttribute('aria-busy');
});

test('the time-range picker moves charts from the live buffer to history, and is remembered', async ({ page }) => {
  await page.goto('/node/spark1');
  await ready(page);
  await expect(page.getByRole('radio', { name: 'Live' })).toHaveAttribute('aria-checked', 'true');
  const history = page.waitForRequest((r) => r.url().includes('/api/v1/history') && r.url().includes('gpu0.util'));
  await page.getByRole('radio', { name: 'Last hour' }).click();
  await history;
  await expect(page.getByRole('radio', { name: 'Last hour' })).toHaveAttribute('aria-checked', 'true');
  // Every chart on the tab shows history: none is stuck loading or failed, and the live-only stale chip is gone.
  await expect(page.locator('.tschart [role="img"]').first()).toHaveAttribute('aria-label', /last hour/);
  await expect(page.getByText('History unavailable')).toHaveCount(0);
  await page.reload();
  await ready(page);
  await expect(page.getByRole('radio', { name: 'Last hour' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: 'Live' }).click(); // leave the shared preference as found
});

test('a model card opens the scoped alert editor and allows keyboard review without saving', async ({ page }) => {
  let writes = 0;
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith('/api/v1/alerts/rules')) writes++;
  });
  await page.goto('/node/spark1');
  await ready(page);
  const server = page.getByRole('region', { name: 'Model server on port 8000' });
  await server.getByRole('link', { name: 'Set alerts' }).click();
  const editor = page.getByRole('region', { name: 'Rules' });
  const scope = editor.getByRole('combobox', { name: 'Model server', exact: true });
  await expect(scope).toBeInViewport();
  await expect(scope.locator('option:checked')).toContainText('spark1 · port 8000');
  await editor.getByRole('button', { name: 'Add queue depth' }).press('Enter');
  const threshold = editor.getByRole('textbox', { name: /Requests waiting: threshold in requests/ });
  await expect(threshold).toBeFocused();
  await threshold.fill('3');
  await expect(editor.getByText('llm.8000.waiting', { exact: true })).toBeVisible();
  const save = editor.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeEnabled();
  await editor.getByRole('button', { name: 'Revert' }).click();
  await expect(threshold).toHaveCount(0);
  await expect(save).toBeDisabled();
  expect(writes).toBe(0);
});

test('an open alert can be acknowledged, and stays acknowledged after a reload', async ({ page }) => {
  // The demo raises alerts on a schedule (spark1's thermal episode, spark3 going offline): wait for one.
  test.setTimeout(240_000);
  await page.goto('/alerts');
  await ready(page);
  const ack = page.getByRole('button', { name: /^Acknowledge: / }).first();
  await expect(ack).toBeVisible({ timeout: 200_000 });
  const title = ((await ack.getAttribute('aria-label')) ?? '').replace(/^Acknowledge: /, '');
  const row = page.locator('.open-row').filter({ hasText: title }).first();
  await ack.click();
  await expect(row.getByText('Acknowledged')).toBeVisible(); // optimistic, then confirmed by the console
  await page.reload();
  await ready(page);
  // Still acknowledged after a reload (it may have resolved meanwhile; then the timeline says so).
  await expect(page.getByText(/Acknowledged|Open · acknowledged/).first()).toBeVisible();
});

test('with no [[notify]] table the Alerts view shows how to add a channel', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/alerts');
  await ready(page);
  const panel = page.getByRole('region', { name: 'Notifications' });
  await expect(panel.getByText('No notification channels')).toBeVisible();
  await expect(panel.locator('pre')).toContainText('[[notify]]');

  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    // Polled: the sidebar folds to its rail over a moment, and the card is measured once it has its width.
    const cut = () => panel.evaluate((card) => {
      const box = card.getBoundingClientRect();
      const out = (el: Element) => { const r = el.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5; };
      const words = card.querySelector('.state__copy p');
      const snippet = card.querySelector('pre');
      return {
        outside: [...card.querySelectorAll('.state__title, .state__copy p, .cmd, pre, button')].filter(out).map((el) => el.className || el.tagName),
        wordsWrap: !!words && words.scrollWidth <= words.clientWidth,
        // Every character of the example is on screen: nothing to scroll to, least of all the `url` line to edit.
        snippetWhole: !!snippet && snippet.scrollWidth <= snippet.clientWidth,
      };
    });
    await expect.poll(cut, `${String(width)} px`).toEqual({ outside: [], wordsWrap: true, snippetWhole: true });
    // Wrapped on screen, exact on the clipboard.
    await panel.getByRole('button', { name: 'Copy notify table' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('[[notify]]\nname = "phone"\nkind = "ntfy"  # or "discord", "slack", "webhook"\nurl = "https://ntfy.sh/<your-topic>"');
  }
});

test('a notification channel can be tested from the Alerts view', async ({ page }) => {
  const channel = { name: 'phone', kind: 'ntfy', host: 'ntfy.sh', min_severity: 'warning', send_resolved: true, pending: 0, retry_at: null, last: null };
  const delivered = { ts: Date.now() / 1000, ok: true, test: true, notices: 0, failure: null, http_status: 200, problem: null };
  await page.route('**/api/v1/notify/channels', (route) => route.fulfill({ json: [channel] }));
  await page.route('**/api/v1/notify/channels/phone/test', (route) => route.fulfill({ json: { ...channel, last: delivered } }));
  await page.goto('/alerts');
  await ready(page);
  const panel = page.getByRole('region', { name: 'Notifications' });
  await expect(panel.getByRole('row', { name: /phone/ })).toContainText('Nothing sent since the console started');
  await panel.getByRole('button', { name: 'Send test to phone' }).click();
  await expect(panel.getByRole('status')).toContainText('Test sent to phone');
  await expect(panel.getByRole('row', { name: /phone/ })).toContainText('Delivered');
  expect(await axeViolations(page)).toEqual([]);
});

test('the theme choice in Settings persists across reloads', async ({ page }) => {
  await page.goto('/settings');
  await ready(page);
  const themes = page.getByRole('radiogroup', { name: /Theme/ });
  await themes.getByRole('radio', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(themes.getByRole('radio', { name: 'Light' })).toHaveAttribute('aria-checked', 'true');
  await themes.getByRole('radio', { name: 'Dark' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('clearing history needs the node name typed before it can run', async ({ page }) => {
  await page.goto('/settings');
  await ready(page);
  await page.getByRole('button', { name: 'Clear history for spark1…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Clear history for spark1?' });
  await expect(dialog).toBeVisible();
  const confirm = dialog.getByRole('button', { name: 'Clear history' });
  const phrase = dialog.getByLabel(/Type spark1 to confirm/);
  await expect(confirm).toBeDisabled();
  await phrase.fill('spark');
  await expect(confirm).toBeDisabled();
  await phrase.fill('spark1');
  await expect(confirm).toBeEnabled();
  const del = page.waitForRequest((r) => r.method() === 'DELETE' && r.url().includes('/api/v1/history?node=spark1'));
  await confirm.click();
  expect((await del).postDataJSON()).toEqual({ confirm: 'DELETE' });
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Demo mode: nothing was deleted on spark1')).toBeVisible();
});

for (const scheme of ['dark', 'light'] as const) {
  test(`no axe violations on any route (${scheme})`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: scheme });
    for (const route of ROUTES) {
      await page.goto(route);
      if (route !== '/wall') await ready(page); // wall mode has no sidebar
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
      await page.waitForTimeout(800); // let skeletons resolve into content
      expect(await axeViolations(page), `${route} (${scheme})`).toEqual([]);
    }
  });

  // Interactive and degraded states the route sweep never reaches: an open chart table (a keyboard-scrollable
  // region), an expanded process row under the pointer, the command palette, a confirmation dialog, and a node
  // that is not reporting (dimmed last-known values).
  test(`no axe violations in interactive and degraded states (${scheme})`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.emulateMedia({ colorScheme: scheme });
    const check = async (what: string) => {
      // Dialogs and the palette fade in: measure contrast on the final colours, not mid-transition.
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || !((a.effect as KeyframeEffect | null)?.target as Element | null)?.closest('.palette, dialog, [role="dialog"]')));
      expect(await axeViolations(page), `${what} (${scheme})`).toEqual([]);
    };

    await page.goto('/node/spark1/gpu');
    await ready(page);
    await page.getByRole('button', { name: /: data table$/ }).first().click();
    await expect(page.locator('.chart-table[role="region"]').first()).toBeVisible();
    await check('chart data table open');

    const details = page.getByRole('button', { name: 'Details', exact: true });
    await details.click();
    const sheet = page.locator(`[id="${await details.getAttribute('aria-controls') ?? ''}"]`);
    await expect(sheet).toContainText('Linux');
    await expect(sheet).toContainText('nvml');
    await expect(sheet.locator(':scope > div')).toHaveCSS('opacity', '1');
    await check('node details open');

    await page.goto('/node/spark1/processes');
    await ready(page);
    await page.locator('.procs__toggle').first().click();
    await page.locator('tr.procs__detail').first().hover();
    await check('process row expanded');

    await page.keyboard.press('Control+k');
    await expect(page.getByRole('combobox', { name: /Search views/ })).toBeFocused();
    await check('command palette open');
    await page.keyboard.press('Escape');

    await page.goto('/settings');
    await ready(page);
    await page.getByRole('button', { name: 'Clear history for spark1…' }).click();
    await expect(page.getByRole('dialog', { name: 'Clear history for spark1?' })).toBeVisible();
    await check('confirmation dialog open');
    await page.keyboard.press('Escape');

    // The demo takes spark3 offline on a schedule (stale ~150 s after start, unreachable until ~210 s, every 150 s).
    await page.goto('/node/spark3/gpu');
    await ready(page);
    const spark3 = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^spark3/ });
    await expect(spark3).toContainText(/Offline|Not reporting/, { timeout: 170_000 });
    for (const tab of ['gpu', 'memory', 'processes', 'network']) {
      await page.goto(`/node/spark3/${tab}`);
      await ready(page);
      await page.waitForTimeout(600);
      await check(`spark3 not live, ${tab}`);
    }
  });
}
