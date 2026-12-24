import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const alias = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
const weights = 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3';
const boot = [
  "non-default args: {'model': '" + weights + "', 'served_model_name': ['" + alias + "'], " +
    "'tensor_parallel_size': 2, 'nnodes': 2, 'max_num_seqs': 16, 'kv_cache_memory_bytes': 6442450944, " +
    "'max_model_len': 500000, 'max_num_batched_tokens': 8192, 'kv_cache_dtype': 'fp8', 'quantization': 'exl3', " +
    "'speculative_config': {'method': 'dspark', 'num_speculative_tokens': 5}}",
  'GPU KV cache size: 2,278,965 tokens, Maximum concurrency for 500,000 tokens per request: 4.56x',
  'Local path /private-1214/weights',
].join('\n');

test('DeepSeek 1214 distinguishes fresh-load memory, a confirmed cache layout and load consent', async ({ page }) => {
  const unexpected: string[] = [];
  await page.route('**/api/v1/**', (route) => {
    const r = route.request();
    const path = new URL(r.url()).pathname;
    if (path.endsWith('/fit/lookup') || (r.method() === 'POST' && !path.endsWith('/fit/plan')) ||
        /private-1214|kv_cache_memory_bytes/.test(r.url() + (r.postData() ?? ''))) {
      unexpected.push(path);
      return route.abort();
    }
    return route.continue();
  });

  await page.goto('/fit?deepseek=1214');
  const planner = page.getByRole('region', { name: 'Coding agent plan' });
  const comparison = planner.getByRole('region', { name: 'Compare cache configurations' });
  await expect(planner).toContainText('No matching plan', { timeout: 15_000 });
  await expect(planner.getByRole('link', { name: 'Review test after launch' })).toHaveCount(0);
  for (const name of ['8 × 256K', '7 × 220K', '7 × 256K', '6 × 247K']) {
    await expect(comparison.getByRole('cell', { name, exact: true })).toBeVisible();
  }
  await page.getByLabel('Scheduler slots').selectOption('4');
  await expect(comparison.getByRole('cell', { name: '4 × 256K' })).toHaveCount(4);

  await page.getByRole('link', { name: 'Check the running server' }).click();
  const endpoint = page.getByRole('region', { name: 'Serving endpoint' });
  await endpoint.getByRole('combobox', { name: 'Model', exact: true }).selectOption('manual');
  await endpoint.getByLabel('Client node').selectOption('spark1');
  await endpoint.getByRole('textbox', { name: 'Endpoint' }).fill('http://127.0.0.1:8001');
  await endpoint.getByRole('textbox', { name: 'Exact model ID' }).fill(alias);
  await endpoint.getByLabel('Use startup limits for this endpoint').check();
  await endpoint.getByLabel('Engine startup report').setInputFiles({
    name: 'private-1214.log', mimeType: 'text/plain', buffer: Buffer.from(boot),
  });

  const verify = endpoint.getByRole('checkbox', { name: /I verified this 1214/ });
  const workload = page.getByRole('region', { name: 'Workload' });
  const review = page.getByRole('region', { name: 'Review load' });
  const consent = review.getByRole('checkbox');
  const start = review.getByRole('button', { name: 'Start coding test' });
  await expect(verify).toBeVisible();
  await expect(verify).not.toBeChecked();
  await expect(workload).toContainText('4 agents × 256K');
  await consent.check();
  await verify.check();
  await expect(workload).toContainText('7 agents × 220K');
  await expect(review).toContainText('57 requests');
  await expect(review).toContainText('158K window');
  await expect(consent).not.toBeChecked();
  await expect(start).toBeDisabled();
  await consent.check();
  await expect(start).toBeEnabled();
  await workload.getByLabel('Stream counts').selectOption('one');
  await expect(review).toContainText('29 requests');
  await expect(start).toBeDisabled();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
  await endpoint.getByLabel('Cache accounting').selectOption('blocks');
  await expect(endpoint.getByLabel('Total KV tokens')).toHaveValue('');
  await expect(verify).toHaveCount(0);
  await expect(review).toHaveCount(0);
  expect(unexpected).toEqual([]);
});
