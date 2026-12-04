import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MCP_TOOL_DEFINITIONS } from '@gamescript/shared';
import { GameScriptMcpServer } from '../../src/mcp/server.ts';
import { calls, webviewRpc } from './stub-rpc.mjs';

const { createServer } = await import('node:net');
const port = await new Promise((resolve, reject) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
  probe.on('error', reject);
});
const token = 'test-token-123';
const server = new GameScriptMcpServer({
  port,
  token,
  version: '9.9.9',
  project: 'Demo Game',
  callTool: (tool, args) => webviewRpc.call(tool, args),
});
await server.start();
const url = `http://127.0.0.1:${port}/mcp`;

async function connect(headers) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

try {
  // 1. A real MCP client with the token: initialize, list, call
  const client = await connect({ Authorization: `Bearer ${token}` });
  assert.equal(client.getServerVersion()?.name, 'gamescript');
  assert.match(client.getInstructions() ?? '', /dialogue editor/);
  assert.match(client.getInstructions() ?? '', /VS Code project "Demo Game"/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), MCP_TOOL_DEFINITIONS.map((t) => t.name));
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(byName.get('list_conversations').annotations?.readOnlyHint, true);
  assert.equal(byName.get('delete_actor').annotations?.destructiveHint, true);
  assert.deepEqual(byName.get('delete_actor').inputSchema.required, ['actorId', 'confirmed']);
  assert.equal(byName.get('add_nodes').annotations?.destructiveHint, false);

  const ok = await client.callTool({ name: 'list_conversations', arguments: { includeDeleted: true } });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(ok.structuredContent, { conversations: [{ id: 1, name: 'Intro' }] });
  assert.deepEqual(calls.at(-1), { tool: 'list_conversations', args: { includeDeleted: true } });

  const failed = await client.callTool({ name: 'get_conversation_graph', arguments: { conversationId: 999 } });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, 'Conversation 999 not found');

  const unknown = await client.callTool({ name: 'drop_database', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.equal(calls.length, 2); // never reached the relay
  await client.close();
  console.log('client: ok');

  // 2. Security checks with raw requests
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const base = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const post = (headers, path = '/mcp') => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { ...base, ...headers }, body });

  assert.equal((await post({})).status, 401, 'no token');
  assert.equal((await post({ Authorization: 'Bearer wrong' })).status, 401, 'wrong token');
  assert.equal((await post({ Authorization: `Bearer ${token}`, Origin: 'https://evil.example' })).status, 403, 'browser origin');
  // fetch drops a custom Host header, so send this one with node:http
  const { request } = await import('node:http');
  const hostStatus = await new Promise((resolve, rejectRequest) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { ...base, Authorization: `Bearer ${token}`, Host: `evil.example:${port}` } },
      (res) => { res.resume(); resolve(res.statusCode); }
    );
    req.on('error', rejectRequest);
    req.end(body);
  });
  assert.equal(hostStatus, 403, 'rebinding host');
  assert.equal((await post({ Authorization: `Bearer ${token}` }, '/other')).status, 404, 'other path');
  console.log('security: ok');

  // 3. Only listening on loopback
  const { networkInterfaces } = await import('node:os');
  const external = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (external) {
    const reached = await fetch(`http://${external.address}:${port}/mcp`, { method: 'POST', headers: base, body }).then(
      () => true,
      () => false
    );
    assert.equal(reached, false, 'reachable from a non-loopback address');
    console.log('loopback only: ok');
  }
} finally {
  await server.stop();
}
console.log('ALL PASSED');
