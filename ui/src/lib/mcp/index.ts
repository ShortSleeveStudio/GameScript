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
import { connectionError, dbConnected, getSavedConnectionConfig, isConnecting } from '$lib/stores/connection.js';
import type { McpToolImplementation } from './registry.js';
import * as graph from './tools/graph.js';
import * as text from './tools/text.js';
import * as props from './tools/properties.js';
import * as read from './tools/read.js';
import { exportSnapshot } from './tools/export.js';

/** Implementation of every tool in MCP_TOOL_DEFINITIONS, by name. */
export const MCP_TOOL_IMPLEMENTATIONS: Readonly<Record<string, McpToolImplementation>> = {
  // Read
  list_conversations: read.listConversations,
  get_conversation_graph: read.getConversationGraph,
  get_text: read.getText,
  list_actors: read.listActors,
  list_locales: read.listLocales,
  list_properties: read.listProperties,
  get_properties: read.getProperties,
  list_tags: read.listTags,
  get_delete_impact: read.getDeleteImpact,
  get_import_impact: text.getImportImpact,
  // Conversations
  create_conversation: graph.createConversation,
  update_conversation: graph.updateConversation,
  set_conversation_deleted: graph.setConversationDeleted,
  permanently_delete_conversation: graph.permanentlyDeleteConversation,
  // Nodes and connections
  add_nodes: graph.addNodes,
  update_nodes: graph.updateNodes,
  set_node_type: graph.setNodeType,
  connect_nodes: graph.connectNodes,
  update_connections: graph.updateConnections,
  delete_graph_items: graph.deleteGraphItems,
  set_node_code: graph.setNodeCode,
  // Actors and locales
  create_actor: text.createActor,
  update_actor: text.updateActor,
  delete_actor: text.deleteActor,
  create_locale: text.createLocale,
  rename_locale: text.renameLocale,
  delete_locale: text.deleteLocale,
  // Text
  create_text: text.createText,
  update_text: text.updateText,
  set_text: text.setText,
  delete_text: text.deleteText,
  import_texts: text.importTexts,
  // Properties
  create_property: props.createPropertyTemplate,
  rename_property: props.renamePropertyTemplate,
  add_predefined_value: props.addPredefinedValue,
  delete_property: props.deletePropertyTemplate,
  delete_predefined_value: props.deletePredefinedValue,
  assign_property: props.addProperty,
  set_property_value: props.setPropertyValue,
  unassign_property: props.removeProperty,
  // Tags
  create_tag_category: props.createTagCategory,
  create_tag_value: props.createTagValue,
  rename_tag_category: props.renameTagCategory,
  rename_tag_value: props.renameTagValue,
  set_tag: props.setTag,
  delete_tag_category: props.deleteTagCategory,
  delete_tag_value: props.deleteTagValue,
  // Export
  export_snapshot: exportSnapshot,
};

export function listToolDefinitions(): McpToolDefinition[] {
  return [...MCP_TOOL_DEFINITIONS];
}

export type McpCallOutcome = { ok: true; data: unknown } | { ok: false; error: string };

/** How long a call waits for a connection that is being made (e.g. reconnect when the panel opens). */
const CONNECT_WAIT_MS = 15000;

/**
 * True once a database is open. While a connection is being made (or is about to be, from
 * the saved config when the panel has just opened), waits up to CONNECT_WAIT_MS for it.
 */
async function waitForDatabase(): Promise<boolean> {
  if (get(dbConnected)) return true;
  if (!get(isConnecting) && getSavedConnectionConfig() === null) return false;
  const deadline = Date.now() + CONNECT_WAIT_MS;
  let seenConnecting = get(isConnecting);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (get(dbConnected)) return true;
    if (get(connectionError) !== null) return false;
    if (get(isConnecting)) seenConnecting = true;
    else if (seenConnecting) return get(dbConnected);
  }
  return get(dbConnected);
}

/** Names of argument fields the tool's schema does not define (e.g. misspelled ones), with their paths. */
function unknownArguments(schema: unknown, value: unknown, path: string): string[] {
  const s = schema as { type?: unknown; properties?: Record<string, unknown>; additionalProperties?: boolean; items?: unknown };
  if (Array.isArray(value) && s?.items) {
    return value.flatMap((item, i) => unknownArguments(s.items, item, `${path}[${i}]`));
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !s?.properties) return [];
  const found: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const childSchema = s.properties[key];
    if (childSchema === undefined) {
      if (s.additionalProperties === false) found.push(path ? `${path}.${key}` : key);
    } else {
      found.push(...unknownArguments(childSchema, child, path ? `${path}.${key}` : key));
    }
  }
  return found;
}

/** Run one tool. Errors (bad input, data rules, no database) come back as messages for Claude. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<McpCallOutcome> {
  const run = MCP_TOOL_IMPLEMENTATIONS[name];
  const definition = MCP_TOOL_DEFINITIONS.find((d) => d.name === name);
  if (!run || !definition) return { ok: false, error: `Unknown tool "${name}"` };
  const unknown = unknownArguments(definition.inputSchema, args ?? {}, '');
  if (unknown.length > 0) {
    return { ok: false, error: `Unknown argument${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}` };
  }
  if (!(await waitForDatabase())) {
    return { ok: false, error: 'No database is open in GameScript. Ask the user to connect one in the GameScript panel.' };
  }
  try {
    return { ok: true, data: await run(args ?? {}) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Tool calls run one at a time, in arrival order. The crud layer is not safe to run
 * concurrently (one SQLite transaction at a time; undo steps would interleave), and
 * clients may send several calls at once.
 */
let queue: Promise<unknown> = Promise.resolve();

export async function handleMcpRequest(request: McpRequest): Promise<McpCallOutcome> {
  if (request.kind === 'listTools') return { ok: true, data: listToolDefinitions() };
  const result = queue.then(() => callTool(request.tool, request.args));
  queue = result.catch(() => undefined);
  return result;
}

let unsubscribe: (() => void) | null = null;

/** Start answering the extension's MCP requests (called once at app start). */
export function initMcp(): void {
  if (unsubscribe) return;
  unsubscribe = bridge.on('mcpRequest', (request) => {
    void handleMcpRequest(request).then((outcome) => bridge.sendMcpResult(request.requestId, outcome));
  });
}
