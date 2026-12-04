/**
 * GameScript's MCP server: lets Claude (Claude Code, or any MCP client) read and edit the
 * GameScript project open in VS Code.
 *
 * - Streamable HTTP, stateless (a fresh MCP server and transport per request), JSON responses.
 * - Listens on 127.0.0.1 only. Every request needs `Authorization: Bearer <token>`; requests
 *   from browsers (an Origin header) and with an unexpected Host header (DNS rebinding) are
 *   refused.
 * - tools/list is answered here from MCP_TOOL_DEFINITIONS; tools/call is relayed to the
 *   webview, which runs the tool through the crud layer (ui/src/lib/mcp).
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCP_SERVER_INSTRUCTIONS, MCP_TOOL_DEFINITIONS } from '@gamescript/shared';

/** Result of running a tool in the GameScript webview. */
export type McpOutcome = { ok: true; data: unknown } | { ok: false; error: string };

/** Runs one tool in the GameScript webview (the host's relay). */
export type McpToolRunner = (tool: string, args: Record<string, unknown>) => Promise<McpOutcome>;

export const MCP_PATH = '/mcp';

export interface McpServerOptions {
  port: number;
  token: string;
  version: string;
  /** Name of the project this server belongs to (told to the client) */
  project?: string;
  /** The app the project is open in, as the client is told (default: VS Code) */
  host?: string;
  /** Runs a tool in the GameScript webview */
  callTool: McpToolRunner;
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null })
  );
}

/** One MCP server for one HTTP request (stateless mode requires a fresh one each time). */
function createMcpServer(options: McpServerOptions): Server {
  const { version, project, callTool } = options;
  const instructions = project
    ? `${MCP_SERVER_INSTRUCTIONS} This server is the GameScript editor in the ${options.host ?? 'VS Code'} project "${project}".`
    : MCP_SERVER_INSTRUCTIONS;
  const server = new Server(
    { name: 'gamescript', title: 'GameScript', version },
    { capabilities: { tools: {} }, instructions }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOL_DEFINITIONS.map((t) => ({ ...t })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!MCP_TOOL_DEFINITIONS.some((t) => t.name === name)) {
      return { content: [{ type: 'text' as const, text: `Unknown tool "${name}"` }], isError: true };
    }
    const outcome = await callTool(name, (request.params.arguments ?? {}) as Record<string, unknown>);
    if (!outcome.ok) {
      return { content: [{ type: 'text' as const, text: outcome.error }], isError: true };
    }
    const data = outcome.data;
    const isObject = typeof data === 'object' && data !== null && !Array.isArray(data);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      ...(isObject ? { structuredContent: data as Record<string, unknown> } : {}),
    };
  });

  return server;
}

export class GameScriptMcpServer {
  private http: HttpServer | null = null;

  constructor(private readonly options: McpServerOptions) {}

  get url(): string {
    return `http://127.0.0.1:${this.options.port}${MCP_PATH}`;
  }

  async start(): Promise<void> {
    const http = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        console.error('[GameScript MCP] Request failed:', error);
        if (!res.headersSent) reject(res, 500, 'Internal error');
      });
    });
    await new Promise<void>((resolve, rejectStart) => {
      http.once('error', rejectStart);
      http.listen(this.options.port, '127.0.0.1', () => {
        http.off('error', rejectStart);
        resolve();
      });
    });
    this.http = http;
  }

  async stop(): Promise<void> {
    const http = this.http;
    this.http = null;
    if (http) await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (path !== MCP_PATH) return reject(res, 404, 'Not found');

    // Browsers send Origin; MCP clients like Claude Code do not. Refusing it blocks web pages
    // from reaching this local server, and the Host check blocks DNS rebinding.
    if (req.headers.origin) return reject(res, 403, 'Browser requests are not allowed');
    const host = req.headers.host ?? '';
    const port = this.options.port;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return reject(res, 403, 'Unexpected Host header');

    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    if (!token || !sameSecret(token, this.options.token)) return reject(res, 401, 'Missing or invalid token');

    const server = createMcpServer(this.options);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
}
