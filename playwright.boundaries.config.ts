import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/boundaries',
  timeout: 30_000,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  webServer: [
    {
      command:
        'pnpm --filter @travel-atlas/web exec vite preview --host 127.0.0.1 --port 5174 --strictPort',
      url: 'http://127.0.0.1:5174',
      reuseExistingServer: false,
    },
    {
      command:
        'pnpm --filter @travel-atlas/web exec vite preview --mode demo --host 127.0.0.1 --port 5175 --strictPort',
      url: 'http://127.0.0.1:5175',
      reuseExistingServer: false,
    },
  ],
});
