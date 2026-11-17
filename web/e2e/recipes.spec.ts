/// <reference lib="dom" />
// The recipes page in a real browser: list -> dialog -> start -> serving -> stop.
//
// "stubbed console" tests answer the REST routes and the stream from this file, so every state is exact and axe
// runs on each one in both themes. They ran and passed when this file was written.
//
// The "demo console" test drives the same flow against the demo's simulated recipes and serve. It was NOT RUN when
// this file was written: the demo's recipe simulation was being built on another branch, and the console on this
// one had no /api/v1/recipes. It therefore names no demo recipe: it serves the first one the demo lists as servable
// whose preflight passes, and reads names, commit, head and port from the console's own answers.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

interface Problem { message: string; cause: string; fix: string }
interface Recipe { owner: string; repo: string; name: string | null; servable: Problem | null }
interface Preflight { sha: string; ok: boolean }
interface Serve { id: string; name: string; head: string; port: number; status: string }

async function axeViolations(page: Page) {
  // A route change fades the page in and dialogs fade in: measure contrast on the final colours.
  await page.waitForFunction(() => [...document.querySelectorAll('.shell__page')].every((el) => getComputedStyle(el).opacity === '1'));
  await page.waitForTimeout(300);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
  return results.violations.map((v) => `${v.impact ?? ''} ${v.id}: ${v.help} (${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')})`);
}

// ------------------------------------------------------------------------------------------------ stubbed console

const SHA = '3f9c2ab41d07e6558a1b0c9d2e4f6a8b0c1d2e3f';
const IMAGE = 'vllm/vllm-openai@sha256:0000000000000000000000000000000000000000000000000000000000000000';
const recipe = (repo: string, extra: object) => ({
  owner: 'example-labs', repo, description: '', url: `https://github.com/example-labs/${repo}`, pushed_ts: 1_790_000_000, default_branch: 'main',
  nodes: null, servable: null, name: null, port: null, min_available_gib: null, models: [], image: null, ...extra,
});
const QUARTZ = recipe('Quartz-70B-2x-vLLM', { name: 'Quartz 70B', description: 'Quartz 70B across two Sparks over the interconnect.', nodes: 2, port: 8000, min_available_gib: 100, models: ['example-labs/Quartz-70B-NVFP4'], image: IMAGE });
const RECIPES = {
  owner: 'example-labs',
  fetched_ts: Date.now() / 1000 - 240,
  problem: null,
  recipes: [
    recipe('Lumen-7B-NVFP4-vLLM', { name: 'Lumen 7B NVFP4', description: 'Lumen 7B in NVFP4 on one Spark with vLLM.', nodes: 1, port: 8000, min_available_gib: 60, models: ['example-labs/Lumen-7B-NVFP4'], image: IMAGE }),
    QUARTZ,
    recipe('Basalt-120B-2x-EXL3', { description: 'Basalt 120B in EXL3 across two Sparks.', nodes: 2, servable: { message: 'This recipe has no sparkline.toml', cause: 'Sparkline only starts recipes that declare their image, models and arguments.', fix: 'Add a `sparkline.toml` to the root of the repository.' } }),
  ],
};
const check = (id: string, node: string | null, problem: Problem | null = null) => ({ id, node, ok: !problem, blocking: !problem, problem });
const PREFLIGHT = {
  recipe: QUARTZ,
  sha: SHA,
  commit_message: 'Pin the image digest',
  commit_ts: 1_790_000_000,
  assignments: { spark1: 0, spark2: 1 },
  steps: {
    spark1: [
      { kind: 'pull', argv: ['docker', 'pull', IMAGE] },
      { kind: 'download', argv: ['docker', 'run', '--rm', '--user', '1000:1000', '--volume', '/var/lib/sparkline/hf:/root/.cache/huggingface', IMAGE, 'hf', 'download', 'example-labs/Quartz-70B-NVFP4', '--revision', SHA] },
      { kind: 'run', argv: ['docker', 'run', '-d', '--init', '--gpus', 'all', '--network', 'host', '--ipc', 'host', '--name', 'sparkline-serve-head', IMAGE, 'example-labs/Quartz-70B-NVFP4', '--port', '8000', '--served-model-name', 'Quartz 70B'] },
      { kind: 'ready', argv: [] },
    ],
    spark2: [
      { kind: 'pull', argv: ['docker', 'pull', IMAGE] },
      { kind: 'run', argv: ['docker', 'run', '-d', '--init', '--gpus', 'all', '--network', 'host', '--name', 'sparkline-serve-worker', IMAGE] },
    ],
  },
  checks: [
    check('nodes', null), check('serving', 'spark1'), check('serving', 'spark2'), check('interconnect', null), check('memory', 'spark1'), check('memory', 'spark2'),
    check('disk', 'spark2', { message: 'spark2 may run out of disk', cause: 'The model cache has 20 GiB free.', fix: 'Free some space under the model cache.' }),
  ],
  ok: true,
};
const node = (id: string, rank: number, status: string, phase: string, log: string[]) => ({ serve_id: 'sv1', owner: 'example-labs', repo: QUARTZ.repo, sha: SHA, node_id: id, rank, port: 8000, status, phase, started_ts: Date.now() / 1000, finished_ts: null, error: null, log_tail: log });
const serve = (status: string, phase: string) => ({
  id: 'sv1', owner: 'example-labs', repo: QUARTZ.repo, sha: SHA, name: 'Quartz 70B', port: 8000, head: 'spark1', status, phase,
  created_ts: Date.now() / 1000, finished_ts: status === 'stopped' ? Date.now() / 1000 : null, error: null,
  nodes: { spark1: node('spark1', 0, status, phase, ['Loading safetensors checkpoint shards']), spark2: node('spark2', 1, status, phase, ['Pulling from vllm/vllm-openai']) },
});

/** A console answered from this file. `push` sends a stream message; `posts` are the bodies the page posted. */
async function stubConsole(page: Page) {
  const now = Date.now() / 1000;
  let stream: WebSocketRoute | null = null;
  const posts: { path: string; body: unknown }[] = [];
  await page.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/v1/live**', (route) => route.fulfill({ status: 404, body: '' }));
  await page.route('**/api/v1/events**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/v1/recipes', (route) => route.fulfill({ json: RECIPES }));
  await page.route(`**/api/v1/recipes/${QUARTZ.repo}/preflight`, (route) => route.fulfill({ json: PREFLIGHT }));
  await page.route('**/api/v1/serves', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    posts.push({ path: '/api/v1/serves', body: route.request().postDataJSON() });
    return route.fulfill({ status: 201, json: serve('starting', 'Pulling the image') });
  });
  await page.route('**/api/v1/serves/sv1/stop', (route) => {
    posts.push({ path: '/api/v1/serves/sv1/stop', body: null });
    return route.fulfill({ status: 202, json: serve('stopping', 'Removing the containers') });
  });
  await page.routeWebSocket('**/api/v1/stream', (ws) => {
    stream = ws;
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
    posts,
    push: async (message: object) => {
      await expect.poll(() => stream !== null).toBe(true);
      (stream as unknown as WebSocketRoute).send(JSON.stringify(message));
    },
  };
}

for (const scheme of ['light', 'dark'] as const) {
  test(`stubbed console: a recipe is served and stopped, with no axe violations on the way (${scheme})`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ colorScheme: scheme });
    const { posts, push } = await stubConsole(page);
    const axe = async (what: string) => { expect(await axeViolations(page), `${what} (${scheme})`).toEqual([]); };

    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: /^spark1/ })).toBeVisible();
    // The sidebar lists Recipes straight after Benchmarks.
    const links = await nav.getByRole('link').allTextContents();
    expect(links.indexOf('Recipes')).toBe(links.indexOf('Benchmarks') + 1);
    await nav.getByRole('link', { name: 'Recipes' }).click();
    await expect(page).toHaveTitle('Recipes · Sparkline');
    await expect(page.getByRole('heading', { level: 1, name: 'Recipes' })).toBeVisible();

    // The list: what each recipe needs, and why one cannot be served yet.
    const quartz = page.getByRole('article', { name: 'Quartz 70B' });
    await expect(quartz).toContainText('Needs 2 Sparks · 100 GiB of free memory on each Spark');
    await expect(quartz.getByRole('link', { name: /example-labs\/Quartz-70B-2x-vLLM/ })).toHaveAttribute('href', 'https://github.com/example-labs/Quartz-70B-2x-vLLM');
    const basalt = page.getByRole('article', { name: 'Basalt-120B-2x-EXL3' });
    await expect(basalt).toContainText('Not servable yet');
    await expect(basalt.getByRole('button')).toHaveCount(0);
    await axe('recipe list');

    // The dialog, reached and operated from the keyboard.
    await quartz.getByRole('button', { name: 'Serve Quartz 70B' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Serve Quartz 70B' });
    await expect(dialog).toContainText('3f9c2ab Pin the image digest');
    await expect(dialog.getByRole('list', { name: 'Nodes and their ranks' })).toContainText('Head (rank 0), answers requests on port 8000');
    await expect(dialog.getByRole('list', { name: 'Checks' }).getByRole('listitem').first()).toContainText('spark2 may run out of disk');
    const run = dialog.locator('pre').filter({ hasText: 'sparkline-serve-head' });
    await expect(run).toBeHidden(); // commands are collapsed until asked for
    await dialog.getByText('spark1: 3 commands').click();
    await expect(run).toBeVisible();
    await expect(run).toContainText("--served-model-name 'Quartz 70B'");
    await axe('serve dialog with the commands open');
    await page.screenshot({ path: `test-results/recipes-dialog-${scheme}.png` });

    await dialog.getByRole('button', { name: 'Start serving' }).click();
    await expect(dialog).toBeHidden();
    expect(posts).toEqual([{ path: '/api/v1/serves', body: { repo: QUARTZ.repo, sha: SHA, confirm: true } }]);

    // Progress arrives over the stream.
    const panel = page.getByRole('region', { name: 'Quartz 70B', exact: true });
    await expect(panel.getByText('Pulling the image').first()).toBeVisible();
    await push({ type: 'serve', serve: serve('starting', 'Downloading the weights') });
    await expect(panel.getByText('Downloading the weights').first()).toBeVisible();
    await expect(panel.getByText('Send requests to')).toHaveCount(0);
    await axe('serve starting');
    await push({ type: 'serve', serve: serve('serving', '') });
    await expect(panel.getByText('http://spark1:8000/v1')).toBeVisible();
    await panel.getByText('Show log').click();
    await expect(panel.getByRole('region', { name: 'Log of Quartz 70B' })).toContainText('[spark2] Pulling from vllm/vllm-openai');
    await axe('serving, log open');
    await page.screenshot({ path: `test-results/recipes-serving-${scheme}.png`, fullPage: true });

    // Stop asks first, and starts on Cancel so Enter never stops by accident.
    await panel.getByRole('button', { name: 'Stop Quartz 70B' }).click();
    const confirm = page.getByRole('dialog', { name: 'Stop Quartz 70B?' });
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(confirm).toContainText('Requests to http://spark1:8000/v1 fail until it is served again.');
    await axe('stop confirmation');
    await confirm.getByRole('button', { name: 'Stop serving' }).click();
    await expect(panel.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
    expect(posts.at(-1)?.path).toBe('/api/v1/serves/sv1/stop');
    await push({ type: 'serve', serve: serve('stopped', '') });
    await expect(panel.getByText(/^Stopped/).first()).toBeVisible();
    await expect(panel.getByRole('button', { name: /Stop/ })).toHaveCount(0);
    await axe('serve stopped');
  });
}

test('stubbed console: g then r opens the recipes page, and the feature being off says how to turn it on', async ({ page }) => {
  await stubConsole(page);
  const off = { problem: { message: 'Recipes are turned off on this console', cause: 'console.toml has recipes = false.', fix: 'Set `recipes = true` in `console.toml` and restart the console.' } };
  await page.route('**/api/v1/recipes', (route) => route.fulfill({ status: 403, json: off }));
  await page.route('**/api/v1/serves', (route) => route.fulfill({ status: 403, json: off }));
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^spark1/ })).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('r');
  await expect(page).toHaveURL(/\/recipes$/);
  await expect(page.getByRole('heading', { name: 'Recipes are turned off on this console' })).toBeVisible();
  await expect(page.getByText('recipes = true')).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
  expect(await axeViolations(page)).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ demo console

test('demo console: a listed recipe is served from its dialog, reaches serving, and is stopped', async ({ page }) => {
  test.setTimeout(240_000);
  const get = async <T>(path: string): Promise<T> => {
    const res = await page.request.get(path);
    expect(res.ok(), `GET ${path} answered ${res.status()}`).toBe(true);
    return (await res.json()) as T;
  };
  const { recipes } = await get<{ recipes: Recipe[] }>('/api/v1/recipes');
  let picked: { recipe: Recipe; pre: Preflight } | null = null;
  for (const r of recipes.filter((x) => x.servable === null)) {
    const pre = await get<Preflight>(`/api/v1/recipes/${encodeURIComponent(r.repo)}/preflight`);
    if (pre.ok) {
      picked = { recipe: r, pre };
      break;
    }
  }
  if (!picked) throw new Error('the demo lists no servable recipe whose preflight passes');
  const name = picked.recipe.name ?? picked.recipe.repo;

  await page.goto('/recipes');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^spark1/ })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: `Serve ${name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Serve ${name}`, exact: true });
  await expect(dialog).toContainText(picked.pre.sha.slice(0, 7));
  await dialog.getByRole('button', { name: 'Start serving' }).click();
  await expect(dialog).toBeHidden();

  const started = (await get<Serve[]>('/api/v1/serves'))[0];
  if (!started) throw new Error('the console lists no serve after the start');
  const panel = page.getByRole('region', { name: started.name, exact: true });
  await expect(panel).toBeVisible();
  // The demo plays the start time-compressed; the address appears once the head answers.
  // The host is the one the console reaches the head on, so only the port is known here.
  await expect(panel.getByText(new RegExp(`^http://[^/\\s]+:${started.port}/v1$`))).toBeVisible({ timeout: 120_000 });
  await expect(panel.getByText('Serving', { exact: true }).first()).toBeVisible();

  await panel.getByRole('button', { name: `Stop ${started.name}` }).click();
  await page.getByRole('dialog', { name: `Stop ${started.name}?` }).getByRole('button', { name: 'Stop serving' }).click();
  await expect(panel.getByText(/^Stopped/).first()).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByRole('button', { name: /Stop/ })).toHaveCount(0);
});
