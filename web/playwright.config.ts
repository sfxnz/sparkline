import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 5180);
/** The demo console the flow tests run against (started below with a throwaway data dir). */
const DEMO_PORT = Number(process.env.E2E_DEMO_PORT ?? 9702);
const DEMO_DIR = '.e2e-demo'; // git-ignored; recreated on every run so acks and settings start clean
const MIXED_PORT = Number(process.env.E2E_MIXED_PORT ?? 9703);
const MIXED_DIR = '.e2e-mixed';
// A fourth port, E2E_FIRSTRUN_PORT (default 9704), is used by e2e/onboarding.spec.ts, which starts a
// --demo-first-run console per test: that demo's script runs from console start, so a server started here would
// be past it before the first test opened a page.

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['**/*.mobile.spec.ts'],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'mobile-chromium',
      testMatch: ['**/*.mobile.spec.ts'],
      use: { ...devices['Pixel 5'], viewport: { width: 390, height: 844 }, hasTouch: true },
    },
  ],
  webServer: [
    {
      // Simulated spark1-3, including the scripted thermal episode, stalls and spark3 going offline.
      command: [
        `rm -rf ${DEMO_DIR} && mkdir -p ${DEMO_DIR}`,
        `printf 'data_dir = "%s"\\n' "$PWD/${DEMO_DIR}/data" > ${DEMO_DIR}/demo.toml`,
        `exec ../server/.venv/bin/sparkline --demo --config ${DEMO_DIR}/demo.toml --bind 127.0.0.1 --port ${DEMO_PORT}`,
      ].join(' && '),
      url: `http://127.0.0.1:${DEMO_PORT}/healthz`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: [
        `rm -rf ${MIXED_DIR} && mkdir -p ${MIXED_DIR}`,
        `printf 'data_dir = "%s"\\n' "$PWD/${MIXED_DIR}/data" > ${MIXED_DIR}/demo.toml`,
        `exec ../server/.venv/bin/sparkline --demo-mixed --config ${MIXED_DIR}/demo.toml --bind 127.0.0.1 --port ${MIXED_PORT} --web-dist dist`,
      ].join(' && '),
      url: `http://127.0.0.1:${MIXED_PORT}/healthz`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      // The production build behind vite preview, which proxies /api (REST + WS) to the demo console. Tests that
      // need a specific console state stub /api per test instead. CI prebuilds dist once and sets SKIP_BUILD=1.
      command: process.env.SKIP_BUILD
        ? `npx vite preview --port ${PORT} --strictPort --host 127.0.0.1`
        : `npm run build && npx vite preview --port ${PORT} --strictPort --host 127.0.0.1`,
      url: `http://127.0.0.1:${PORT}`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { SPARKLINE_URL: `http://127.0.0.1:${DEMO_PORT}` },
    },
  ],
});
