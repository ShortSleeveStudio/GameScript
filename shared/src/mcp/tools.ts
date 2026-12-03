/**
 * The tools GameScript's MCP server offers to Claude.
 *
 * Definitions live here (pure data) so the IDE extension can list them without the
 * GameScript panel being open; the implementations live in the UI (ui/src/lib/mcp), which
 * runs them through the crud layer. Every definition here must have an implementation there
 * (checked by ui/src/test/mcp-tools.test.ts).
 */

import type { McpToolDefinition } from '../types/messages.js';

/** Instructions sent to MCP clients when they connect. */
export const MCP_SERVER_INSTRUCTIONS =
  'GameScript is a dialogue editor. These tools read and change the GameScript project open in ' +
  'the user\'s IDE: conversations are graphs of nodes (dialogue lines or logic) joined by ' +
  'connections, starting from a root node. Every change goes through the same rules as the ' +
  'editor, shows up live in the GameScript panel, and can be undone there (Ctrl+Z). ' +
  'If a tool reports that no database is open, ask the user to connect one in the GameScript panel.';

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'list_conversations',
    title: 'List conversations',
    description:
      'List the conversations in the open GameScript project (id, name, node count). ' +
      'Deleted conversations (in the bin) are left out unless includeDeleted is true.',
    inputSchema: {
      type: 'object',
      properties: {
        includeDeleted: { type: 'boolean', description: 'Also list conversations in the bin' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_conversation_graph',
    title: 'Get conversation graph',
    description:
      'Read one conversation: its nodes (type, actor, text, conditions/actions, position) and ' +
      'the connections between them. Text is the source-language text; pass a locale code ' +
      '(e.g. "fr") to also get that locale\'s text. The root node is where the conversation ' +
      'starts; dialogue nodes have text, logic nodes do not. A node with hasCondition/hasAction ' +
      'has a method in the conversation\'s code file (conv_<id>).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'integer', description: 'Conversation id (from list_conversations)' },
        locale: { type: 'string', description: 'Optional locale code to include translated text for' },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];
