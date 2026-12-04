// HTTP test of the extension's MCP server (run: pnpm test:mcp).
// Bundles run.mjs with the server and the MCP SDK client into a temp folder (the server
// gets stub-rpc.mjs as its tool runner), then runs it. Needs no VS Code.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const extensionRoot = join(here, '..', '..');
const outDir = mkdtempSync(join(tmpdir(), 'gamescript-mcp-test-'));
const outfile = join(outDir, 'run.mjs');

try {
  await esbuild.build({
    entryPoints: [join(here, 'run.mjs')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    nodePaths: [join(extensionRoot, 'node_modules')],
    absWorkingDir: extensionRoot,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'error',
  });
  await import(pathToFileURL(outfile).href);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
