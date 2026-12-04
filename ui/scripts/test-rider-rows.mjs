// Runs the test suite with database rows shaped like the Rider plugin sends them: NULL
// columns left out instead of null (see omitNulls in src/test/test-bridge.ts).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const vitest = createRequire(import.meta.url).resolve('vitest/vitest.mjs');
const { status } = spawnSync(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, GAMESCRIPT_TEST_OMIT_NULLS: '1' },
});
process.exit(status ?? 1);
