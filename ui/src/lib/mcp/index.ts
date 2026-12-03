/**
 * MCP request handling in the UI.
 *
 * The extension's MCP server forwards tools/call here (see the mcp:* messages in
 * @gamescript/shared). Tool definitions are MCP_TOOL_DEFINITIONS in @gamescript/shared;
 * the implementations below run through the crud layer, so Claude's changes follow the same
 * data rules as the editor's, appear live in the open panels, and can be undone.
 */

import { get } from 'svelte/store';
import { MCP_TOOL_DEFINITIONS, type McpRequest, type McpToolDefinition } from '@gamescript/shared';
import { bridge } from '$lib/api/bridge';
import { dbConnected } from '$lib/stores/connection.js';
import type { McpToolImplementation } from './registry.js';
import { getConversationGraph, listConversations } from './tools/read.js';

/** Implementation of every tool in MCP_TOOL_DEFINITIONS, by name. */
export const MCP_TOOL_IMPLEMENTATIONS: Readonly<Record<string, McpToolImplementation>> = {
  list_conversations: listConversations,
  get_conversation_graph: getConversationGraph,
};

export function listToolDefinitions(): McpToolDefinition[] {
  return [...MCP_TOOL_DEFINITIONS];
}

export type McpCallOutcome = { ok: true; data: unknown } | { ok: false; error: string };

/** Run one tool. Errors (bad input, data rules, no database) come back as messages for Claude. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<McpCallOutcome> {
  const run = MCP_TOOL_IMPLEMENTATIONS[name];
  if (!run) return { ok: false, error: `Unknown tool "${name}"` };
  if (!get(dbConnected)) {
    return { ok: false, error: 'No database is open in GameScript. Ask the user to connect one in the GameScript panel.' };
  }
  try {
    return { ok: true, data: await run(args ?? {}) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function handleMcpRequest(request: McpRequest): Promise<McpCallOutcome> {
  if (request.kind === 'listTools') return { ok: true, data: listToolDefinitions() };
  return callTool(request.tool, request.args);
}

let unsubscribe: (() => void) | null = null;

/** Start answering the extension's MCP requests (called once at app start). */
export function initMcp(): void {
  if (unsubscribe) return;
  unsubscribe = bridge.on('mcpRequest', (request) => {
    void handleMcpRequest(request).then((outcome) => bridge.sendMcpResult(request.requestId, outcome));
  });
}
