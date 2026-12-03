import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

/**
 * Integration tests for the crud layer (src/**\/*.test.ts).
 * Run with Node >= 20.19 (Vite 7 requirement), e.g.:
 *   npx -y -p node@22 node node_modules/vitest/vitest.mjs run
 */
export default defineConfig({
  plugins: [sveltekit()],
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    // Each test file has its own database; files can run in parallel
    pool: 'forks',
    testTimeout: 20000,
  },
});
