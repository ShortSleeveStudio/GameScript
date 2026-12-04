/**
 * Write tools for conversations, nodes, connections and node code (conditions/actions).
 * Definitions: MCP_TOOL_DEFINITIONS in @gamescript/shared. Every change goes through crud.
 */

import {
  getMethodNameForTemplate,
  METHOD_TYPE_ACTION,
  METHOD_TYPE_CONDITION,
  NODE_TYPE_LOGIC,
  type Edge,
  type Node,
} from '@gamescript/shared';
import {
  codeOutputFolder,
  codeTemplate,
  conversations,
  deleteGraphSelection,
  edges,
  nodes,
} from '$lib/crud';
import * as codeMethods from '$lib/crud/crud-code-methods.js';
import type { CreateNodeParams } from '$lib/crud/crud-nodes.js';
import { requireConversation, requireEdge, requireNode } from '../lookups.js';
import {
  itemError,
  McpInputError,
  optionalBoolean,
  optionalEnum,
  optionalInt,
  optionalIntArray,
  optionalNullableString,
  optionalNumber,
  optionalString,
  requireBoolean,
  requireConfirmation,
  requireEnum,
  requireInt,
  requireObjectArray,
} from '../registry.js';

const NODE_TYPES = ['dialogue', 'logic'] as const;
const EDGE_TYPES = ['default', 'hidden'] as const;
const METHOD_KINDS = [METHOD_TYPE_CONDITION, METHOD_TYPE_ACTION] as const;

/** x and y together, or neither. */
function optionalPosition(args: Record<string, unknown>): { x: number; y: number } | undefined {
  const x = optionalNumber(args, 'x');
  const y = optionalNumber(args, 'y');
  if ((x === undefined) !== (y === undefined)) throw new McpInputError('Give both "x" and "y", or neither');
  return x === undefined || y === undefined ? undefined : { x, y };
}

// ============================================================================
// Conversations
// ============================================================================

export async function createConversation(args: Record<string, unknown>): Promise<unknown> {
  const conversation = await conversations.create({
    name: optionalString(args, 'name'),
    notes: optionalString(args, 'notes'),
    is_layout_auto: optionalBoolean(args, 'autoLayout'),
    is_layout_vertical: optionalBoolean(args, 'verticalLayout'),
  });
  const root = (await nodes.getByParent(conversation.id)).find((n) => n.type === 'root');
  return { conversationId: conversation.id, rootNodeId: root?.id ?? null };
}

export async function updateConversation(args: Record<string, unknown>): Promise<unknown> {
  const stored = await requireConversation(requireInt(args, 'conversationId'));
  const next = { ...stored };
  const name = optionalString(args, 'name');
  const notes = optionalNullableString(args, 'notes');
  const autoLayout = optionalBoolean(args, 'autoLayout');
  const verticalLayout = optionalBoolean(args, 'verticalLayout');
  if (name !== undefined) next.name = name;
  if (notes !== undefined) next.notes = notes;
  if (autoLayout !== undefined) next.is_layout_auto = autoLayout;
  if (verticalLayout !== undefined) next.is_layout_vertical = verticalLayout;
  const updated = await conversations.updateOne(stored, next);
  return {
    id: updated.id,
    name: updated.name,
    notes: updated.notes ?? null,
    autoLayout: Boolean(updated.is_layout_auto),
    verticalLayout: Boolean(updated.is_layout_vertical),
  };
}

export async function setConversationDeleted(args: Record<string, unknown>): Promise<unknown> {
  const conversationId = requireInt(args, 'conversationId');
  const deleted = requireBoolean(args, 'deleted');
  await requireConversation(conversationId);
  await conversations.setDeleted([conversationId], deleted);
  return { conversationId, deleted };
}

export async function permanentlyDeleteConversation(args: Record<string, unknown>): Promise<unknown> {
  const conversationId = requireInt(args, 'conversationId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "conversation")');
  await requireConversation(conversationId);
  const result = await conversations.permanentlyDelete(conversationId, confirmed);
  return {
    conversationId,
    deleted: true,
    ...(result.codeFileSkipped
      ? { warning: 'Nodes had conditions/actions but no code folder is set, so a code file may remain on disk' }
      : {}),
  };
}

// ============================================================================
// Nodes
// ============================================================================

export async function addNodes(args: Record<string, unknown>): Promise<unknown> {
  const conversationId = requireInt(args, 'conversationId');
  const items = requireObjectArray(args, 'nodes');
  if (items.length === 0) throw new McpInputError('"nodes" is empty');

  const logic: boolean[] = [];
  const params: CreateNodeParams[] = items.map((item, i) => {
    try {
      const type = optionalEnum(item, 'type', NODE_TYPES) ?? 'dialogue';
      const voiceText = optionalString(item, 'voiceText');
      const responseText = optionalString(item, 'responseText');
      if (type === 'logic' && (voiceText !== undefined || responseText !== undefined)) {
        throw new McpInputError('Logic nodes have no text');
      }
      logic.push(type === 'logic');
      const position = optionalPosition(item);
      return {
        conversationId,
        actor: optionalInt(item, 'actorId'),
        voiceText,
        responseText,
        ...(position ? { position_x: position.x, position_y: position.y } : {}),
      };
    } catch (error) {
      throw itemError('nodes', i, error);
    }
  });

  const created = await nodes.createMany(params);
  // New nodes are dialogue nodes; logic ones are converted (one more undo step each)
  for (let i = 0; i < created.length; i++) {
    if (!logic[i]) continue;
    try {
      await nodes.updateType(created[i].node.id, NODE_TYPE_LOGIC.name);
    } catch (error) {
      const ids = created.map((c) => c.node.id).join(', ');
      const message = error instanceof Error ? error.message : String(error);
      throw new McpInputError(
        `Nodes ${ids} were created, but node ${created[i].node.id} could not be made a logic node: ${message}`
      );
    }
  }
  return {
    nodes: created.map((c, i) => ({
      nodeId: c.node.id,
      type: logic[i] ? 'logic' : 'dialogue',
      voiceTextId: logic[i] ? null : c.voiceTextLocalizationId,
      responseTextId: logic[i] ? null : c.responseTextLocalizationId,
    })),
  };
}

export async function updateNodes(args: Record<string, unknown>): Promise<unknown> {
  const items = requireObjectArray(args, 'updates');
  const olds: Node[] = [];
  const news: Node[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      const stored = await requireNode(requireInt(item, 'nodeId'));
      const next: Node = { ...stored };
      const actor = optionalInt(item, 'actorId');
      const notes = optionalNullableString(item, 'notes');
      const preventResponse = optionalBoolean(item, 'preventResponse');
      const position = optionalPosition(item);
      if (actor !== undefined) next.actor = actor;
      if (notes !== undefined) next.notes = notes;
      if (preventResponse !== undefined) next.is_prevent_response = preventResponse;
      if (position) {
        next.position_x = position.x;
        next.position_y = position.y;
      }
      olds.push(stored);
      news.push(next);
    } catch (error) {
      throw itemError('updates', i, error);
    }
  }
  const updated = await nodes.updateMany(olds, news);
  return { updated: updated.map((n) => n.id) };
}

export async function setNodeType(args: Record<string, unknown>): Promise<unknown> {
  const nodeId = requireInt(args, 'nodeId');
  const type = requireEnum(args, 'type', NODE_TYPES);
  await requireNode(nodeId);
  await nodes.updateType(nodeId, type);
  const node = await requireNode(nodeId);
  return { nodeId, type: node.type, voiceTextId: node.voice_text ?? null, responseTextId: node.ui_response_text ?? null };
}

// ============================================================================
// Connections
// ============================================================================

export async function connectNodes(args: Record<string, unknown>): Promise<unknown> {
  const items = requireObjectArray(args, 'connections');
  const created: number[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      const source = await requireNode(requireInt(item, 'source'));
      const edge = await edges.create({
        conversationId: source.parent,
        source: source.id,
        target: requireInt(item, 'target'),
        type: optionalEnum(item, 'type', EDGE_TYPES),
        priority: optionalInt(item, 'priority'),
      });
      created.push(edge.id);
    } catch (error) {
      const done = created.length > 0 ? ` (connections ${created.join(', ')} were created before it)` : '';
      throw new McpInputError(`${itemError('connections', i, error).message}${done}`);
    }
  }
  return { connectionIds: created };
}

export async function updateConnections(args: Record<string, unknown>): Promise<unknown> {
  const items = requireObjectArray(args, 'updates');
  const olds: Edge[] = [];
  const news: Edge[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      const stored = await requireEdge(requireInt(item, 'connectionId'));
      const next: Edge = { ...stored };
      const type = optionalEnum(item, 'type', EDGE_TYPES);
      const priority = optionalInt(item, 'priority');
      const notes = optionalNullableString(item, 'notes');
      if (type !== undefined) next.type = type;
      if (priority !== undefined) next.priority = priority;
      if (notes !== undefined) next.notes = notes;
      olds.push(stored);
      news.push(next);
    } catch (error) {
      throw itemError('updates', i, error);
    }
  }
  const updated = await edges.updateMany(olds, news);
  return { updated: updated.map((e) => e.id) };
}

export async function deleteGraphItems(args: Record<string, unknown>): Promise<unknown> {
  const nodeIds = optionalIntArray(args, 'nodeIds') ?? [];
  const connectionIds = optionalIntArray(args, 'connectionIds') ?? [];
  if (nodeIds.length === 0 && connectionIds.length === 0) {
    throw new McpInputError('Give "nodeIds" and/or "connectionIds"');
  }
  const nodeRows = await Promise.all(nodeIds.map(requireNode));
  const edgeRows = await Promise.all(connectionIds.map(requireEdge));
  await deleteGraphSelection(nodeRows, edgeRows);
  return { deletedNodes: nodeIds, deletedConnections: connectionIds };
}

// ============================================================================
// Conditions and actions
// ============================================================================

export async function setNodeCode(args: Record<string, unknown>): Promise<unknown> {
  const nodeId = requireInt(args, 'nodeId');
  const kind = requireEnum(args, 'kind', METHOD_KINDS);
  const enabled = requireBoolean(args, 'enabled');
  const node = await requireNode(nodeId);
  const current = Boolean(kind === METHOD_TYPE_CONDITION ? node.has_condition : node.has_action);
  if (current !== enabled) {
    if (enabled) await codeMethods.enableMethodForNode(nodeId, kind);
    else await codeMethods.disableMethodForNode(nodeId, kind, { confirm: false });
  }
  const template = await codeTemplate.getCodeTemplate();
  return {
    nodeId,
    kind,
    enabled,
    methodName: getMethodNameForTemplate(nodeId, kind, template),
    codeTemplate: template,
    codeFolder: await codeOutputFolder.getCodeOutputFolder(),
    codeFile: `conv_${node.parent}`,
  };
}
