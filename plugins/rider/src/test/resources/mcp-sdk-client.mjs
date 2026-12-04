// Drives the Rider plugin's MCP server with the official MCP TypeScript client.
// Run by McpHttpServerTest from plugins/vscode (where the SDK is installed):
//   node mcp-sdk-client.mjs <url> <token>
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(`${process.cwd()}/package.json`);
const load = async (path) => import(pathToFileURL(require.resolve(path)).href);
const { Client } = await load('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await load('@modelcontextprotocol/sdk/client/streamableHttp.js');

const [url, token] = process.argv.slice(2);
const client = new Client({ name: 'rider-test', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

assert.equal(client.getServerVersion()?.name, 'gamescript');
assert.match(client.getInstructions() ?? '', /Rider project "Demo Game"/);
const { tools } = await client.listTools();
assert.deepEqual(tools.map((t) => t.name), ['list_conversations', 'delete_actor']);
assert.equal(tools[1].annotations?.destructiveHint, true);

const ok = await client.callTool({ name: 'list_conversations', arguments: { includeDeleted: true } });
assert.equal(ok.isError, undefined);
assert.deepEqual(ok.structuredContent, { conversations: [{ id: 1, name: 'Intro' }] });

const failed = await client.callTool({ name: 'delete_actor', arguments: { actorId: 999 } });
assert.equal(failed.isError, true);
assert.equal(failed.content[0].text, 'Actor 999 not found');

await client.ping();
await client.close();
console.log('SDK CLIENT OK');
