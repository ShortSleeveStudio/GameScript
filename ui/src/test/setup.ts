/**
 * Integration test setup: every test gets a fresh SQLite database (schema created,
 * foreign keys on) behind the real crud code, with an empty undo history.
 */

import { afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testBridge } from './test-bridge.js';

// The webview signals grids through window events (e.g. before dropping a column)
const browserGlobals = globalThis as unknown as { dispatchEvent?: (event: Event) => boolean };
browserGlobals.dispatchEvent ??= () => true;

vi.mock('$lib/api/bridge', () => ({ bridge: testBridge }));
vi.mock('$lib/api/bridge.js', () => ({ bridge: testBridge }));

let directory: string | null = null;

beforeEach(async () => {
  const { db } = await import('$lib/db');
  const { dbConnected } = await import('$lib/stores/connection.js');
  const { clearHistory } = await import('$lib/undo');
  const { clearCopyData } = await import('$lib/crud');

  directory = mkdtempSync(join(tmpdir(), 'gamescript-test-'));
  await testBridge.open(join(directory, 'test.db'));
  db.setDialect('sqlite');
  dbConnected.set(true);
  clearHistory();
  clearCopyData();
});

afterEach(async () => {
  await testBridge.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = null;
});
