import { expect, test as base } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';

// This flow reserves both Sparks for nearly a minute. Give it a fresh console and keep scripted
// outages outside the test window without changing how fast the benchmark runs.
const test = base.extend<{ demo: string }>({
  demo: async ({ request }, provide, info) => {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address() as AddressInfo;
    await new Promise<void>((resolve) => { socket.close(() => { resolve(); }); });
    const url = `http://127.0.0.1:${port}`;
    const config = info.outputPath('console.toml');
    writeFileSync(config, 'hf_lookup = false\n');
    const child = spawn('../server/.venv/bin/sparkline', [
      '--demo', '--demo-empty-bench', '--demo-speed', '0.1', '--config', config,
      '--data-dir', info.outputPath('data'), '--bind', '127.0.0.1', '--port', String(port), '--web-dist', 'dist',
    ], { stdio: 'ignore' });
    const exit = once(child, 'exit');
    try {
      await expect.poll(() => request.get(`${url}/healthz`).then((r) => r.ok(), () => false), { timeout: 20_000 }).toBe(true);
      await provide(url);
    } finally {
      child.kill('SIGTERM');
      await exit;
    }
  },
});

test('plan Demo Duo, serve both ranks, confirm the coding sweeps and re-evaluate the results', async ({ page, demo }) => {
  test.setTimeout(150_000);
  const name = 'Demo Duo 90B EXL3';
  const model = 'demo-models/Duo-90B-EXL3';
  const jobs: unknown[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url() === demo + '/api/v1/bench/runs') jobs.push(r.postDataJSON());
  });

  await page.goto(demo + '/recipes');
  const card = page.getByRole('article', { name });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('link', { name: 'Plan agents' }).click();
  const plan = page.getByRole('region', { name: 'Coding agent plan' });
  await expect(plan).toContainText('6 agents × 192K', { timeout: 15_000 });
  await expect(plan).toContainText('184K for code, history and tools · 8K for the reply');
  await expect(plan.getByRole('button', { name: /^6 agents/ })).toHaveAttribute('aria-pressed', 'true');
  const handoff = plan.getByRole('link', { name: 'Review test after launch' });
  await expect(handoff).toHaveAttribute('href', /recipe=Demo-Duo/);
  await handoff.click();
  await expect(page.getByText(/Select the running model for Demo-Duo/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start coding test' })).toHaveCount(0);
  await page.goBack();
  await page.getByRole('link', { name: 'Review recipes' }).click();

  await card.getByRole('button', { name: `Serve ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: `Serve ${name}` });
  await expect(dialog).toContainText('6 agents × 192K');
  await expect(dialog.getByRole('list', { name: 'Nodes and their ranks' }).getByRole('listitem')).toContainText(['spark1', 'spark2']);
  await dialog.getByRole('button', { name: 'Start serving' }).click();
  const serving = page.getByRole('region', { name, exact: true });
  await serving.getByRole('link', { name: 'Test coding agents' }).click({ timeout: 30_000 });

  // spark1 has another listener on port 8000. Only this recipe has the shared pool below.
  const endpoint = page.getByRole('region', { name: 'Serving endpoint' });
  await expect(endpoint).toContainText('http://127.0.0.1:8020');
  await expect(endpoint).toContainText('1,152K shared cache tokens');
  const review = page.getByRole('region', { name: 'Review load' });
  await expect(review).toContainText('35 requests');
  for (const streams of ['1 → 2 → 4 → 8', '1 → 2 → 4 → 6', '1 → 2 → 4']) {
    await expect(review).toContainText(streams + ' streams');
  }
  const start = review.getByRole('button', { name: 'Start coding test' });
  await expect(start).toBeDisabled();
  const consent = review.getByRole('checkbox', { name: `Run this demo on ${model} from spark1` });
  await consent.check();
  await expect(start).toBeEnabled();
  const reserve = page.getByRole('textbox', { name: 'Reply reserve' });
  await reserve.fill('12K');
  await expect(consent).not.toBeChecked();
  await expect(start).toBeDisabled();
  await reserve.fill('8K');
  await expect(consent).not.toBeChecked();
  await consent.check();
  await expect(start).toBeEnabled();
  expect(jobs).toHaveLength(0);
  await start.click();
  const progress = page.getByRole('region', { name: 'Coding test progress' });
  await expect(progress).toContainText('Sweep 1 of 3');
  const results = page.getByRole('region', { name: 'Coding test results' });
  await expect(results).toContainText('Complete', { timeout: 100_000 });
  await expect(results.getByRole('link', { name: /View run/ })).toHaveCount(3);

  const balance = page.getByRole('region', { name: 'Best tested balance' });
  await expect(balance).toContainText('Simulated');
  await expect(balance).toContainText('tok/s p10 · zero failures');
  const table = balance.getByRole('table', { name: 'Measured levels by per-agent window' });
  await expect(table.getByRole('row')).toHaveCount(12); // header and 4 + 4 + 3 measured levels
  const latency = balance.getByLabel('First token p95, max (s)');
  await latency.fill('1');
  await expect(balance).toContainText('No tested combination met');
  await expect(table.getByRole('cell', { name: 'Best' })).toHaveCount(0);
  await expect(table.getByRole('cell', { name: /Late first token/ })).toHaveCount(11);
  // Relax both targets to remove random timing variation. All levels now qualify and the
  // same balance as the memory plan wins, without sending another request to the model.
  await latency.fill('600');
  await balance.getByLabel('Decode p10, min (tok/s)').fill('0');
  await expect(balance.getByRole('heading', { name: '6 agents × 192K' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Best' })).toHaveCount(1);
  await expect(table.getByRole('cell', { name: 'Met targets' })).toHaveCount(10);
  expect(jobs).toMatchObject([[120832, 8], [186368, 6], [251904, 4]].map(([prompt_tokens, concurrency]) => ({
    bench_id: 'llm-inference', nodes: ['spark1'], confirm: true,
    params: { model, base_url: 'http://127.0.0.1:8020', prompt_tokens, concurrency, requests: 1, sweep: true, max_tokens: 128 },
  })));

  await page.goto(demo + '/recipes');
  await serving.getByRole('button', { name: `Stop ${name}` }).click();
  await page.getByRole('dialog', { name: `Stop ${name}?` }).getByRole('button', { name: 'Stop serving' }).click();
  await expect(serving.getByText(/^Stopped/).first()).toBeVisible({ timeout: 15_000 });
});
