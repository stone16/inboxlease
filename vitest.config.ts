import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    miniflare: {
      compatibilityDate: '2026-08-22',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB','UPGRADE_DB'],
      r2Buckets: ['MAIL'],
      bindings: { MIGRATIONS: await readD1Migrations('migrations') },
    },
  }))],
  test: { testTimeout: 20_000 },
});
