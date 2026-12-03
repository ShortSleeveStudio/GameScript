/**
 * CRUD operations for nodes.
 *
 * All operations use db.ts methods and handle undo registration internally.
 * Code file operations (conditions/actions) are handled via the bridge.
 */

import { db } from '$lib/db';
import { deleteGraphSelection } from './crud-graph.js';
import { relayoutIfAuto, registerUndoableWithLayout } from './crud-layout.js';
import { bridge } from '$lib/api/bridge';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  checkConversationWritable,
  checkNodePosition,
  checkNodesDeletable,
  type Conversation,
  type TransactionContext,
  type Node,
  type Edge,
  type NodeProperty,
  type Localization,
  TABLE_CONVERSATIONS,
  TABLE_NODES,
  TABLE_EDGES,
  TABLE_LOCALIZATIONS,
  TABLE_NODE_PROPERTIES,
  DB_DEFAULT_ACTOR_ID,
  DB_DEFAULT_LOCALE_ID,
  localeIdToColumns,
  DataRuleError,
  NODE_TYPE_DIALOGUE,
  NODE_TYPE_LOGIC,
  NODE_TYPE_ROOT,
  TABLE_ACTORS,
} from '@gamescript/shared';
import {
  selectByIds,
  validateConversationsWritable,
  validateReferences,
  validateRestore,
} from './crud-rules.js';
import { updateRowsTracked } from './crud-common.js';

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<Node[]> {
  return db.select<Node>(TABLE_NODES, query<Node>().build());
}

export async function getById(id: number): Promise<Node | null> {
  return db.selectById<Node>(TABLE_NODES, id);
}

export async function getByParent(conversationId: number): Promise<Node[]> {
  return db.select<Node>(TABLE_NODES, query<Node>().where('parent').eq(conversationId).build());
}

// ============================================================================
// Types
// ============================================================================

export interface CreateNodeParams {
  conversationId: number;
  /** Omit both to place the node after the conversation's existing nodes */
  position_x?: number;
  position_y?: number;
  voiceText?: string;
  responseText?: string;
  actor?: number | null;
}

export interface CreateNodeResult {
  node: Node;
  voiceTextLocalizationId: number | null;
  responseTextLocalizationId: number | null;
}

// ============================================================================
// Create
// ============================================================================

/**
 * A node's text localization. It is owned by the node (system-created, so it cannot be
 * deleted on its own), and initial text is written to the source-language (x-source) form.
 */
function nodeTextLocalization(conversationId: number, text: string | undefined): Omit<Localization, 'id'> {
  const row: Record<string, unknown> = { parent: conversationId, name: null, is_system_created: true };
  if (text !== undefined) row[localeIdToColumns(DB_DEFAULT_LOCALE_ID).default] = text;
  return row as Omit<Localization, 'id'>;
}

export async function create(params: CreateNodeParams): Promise<CreateNodeResult> {
  const results = await createMany([params]);
  return results[0];
}

/** Distance between nodes placed by default (matches the Graph's spacing for new nodes). */
const NEW_NODE_SPACING = 350;

/**
 * Positions for `count` new nodes with no position given: one row past the conversation's
 * existing nodes, along the layout direction (below for vertical, to the right otherwise),
 * spread across it.
 */
async function defaultPositions(conversationId: number, count: number): Promise<Array<{ x: number; y: number }>> {
  const conversation = await db.selectById<Conversation>(TABLE_CONVERSATIONS, conversationId);
  const nodes = await getByParent(conversationId);
  const vertical = Boolean(conversation?.is_layout_vertical);
  const xs = nodes.map((n) => n.position_x);
  const ys = nodes.map((n) => n.position_y);
  const minX = xs.length > 0 ? Math.min(...xs) : 0;
  const minY = ys.length > 0 ? Math.min(...ys) : 0;
  const maxX = xs.length > 0 ? Math.max(...xs) : -NEW_NODE_SPACING;
  const maxY = ys.length > 0 ? Math.max(...ys) : -NEW_NODE_SPACING;
  return Array.from({ length: count }, (_, i) =>
    vertical
      ? { x: minX + i * NEW_NODE_SPACING, y: maxY + NEW_NODE_SPACING }
      : { x: maxX + NEW_NODE_SPACING, y: minY + i * NEW_NODE_SPACING }
  );
}

/**
 * Create multiple nodes in a single transaction with unified undo.
 * Nodes without a position are placed after the conversation's existing nodes; in an
 * auto-layout conversation the layout then places connected nodes.
 */
export async function createMany(paramsList: CreateNodeParams[]): Promise<CreateNodeResult[]> {
  if (paramsList.length === 0) return [];

  // Fill in default positions per conversation
  const unplacedByConversation = new Map<number, CreateNodeParams[]>();
  for (const params of paramsList) {
    if (params.position_x === undefined || params.position_y === undefined) {
      const list = unplacedByConversation.get(params.conversationId) ?? [];
      list.push(params);
      unplacedByConversation.set(params.conversationId, list);
    }
  }
  const placed = new Map<CreateNodeParams, { x: number; y: number }>();
  for (const [conversationId, list] of unplacedByConversation) {
    const positions = await defaultPositions(conversationId, list.length);
    list.forEach((params, i) => placed.set(params, positions[i]));
  }
  paramsList = paramsList.map((params) => {
    const position = placed.get(params);
    return position ? { ...params, position_x: position.x, position_y: position.y } : params;
  });

  const conversationIds = new Set(paramsList.map((p) => p.conversationId));
  const conversations = await selectByIds<Conversation>(TABLE_CONVERSATIONS, conversationIds);
  for (const id of conversationIds) checkConversationWritable(conversations.get(id) ?? null, id);
  await validateReferences(TABLE_ACTORS, paramsList.map((p) => p.actor), 'Actor');
  for (const params of paramsList) checkNodePosition(params);

  const results: CreateNodeResult[] = [];
  const capturedNodes: Node[] = [];
  const capturedLocalizations: Localization[] = [];

  await db.transaction(async (tx) => {
    for (const params of paramsList) {
      // 1. Create voice text localization (owned by the node; text goes in the source language)
      const voiceLoc = await db.insert<Localization>(
        TABLE_LOCALIZATIONS,
        nodeTextLocalization(params.conversationId, params.voiceText),
        tx
      );
      capturedLocalizations.push({ ...voiceLoc });

      // 2. Create response text localization
      const responseLoc = await db.insert<Localization>(
        TABLE_LOCALIZATIONS,
        nodeTextLocalization(params.conversationId, params.responseText),
        tx
      );
      capturedLocalizations.push({ ...responseLoc });

      // 3. Create the node
      const node = await db.insert<Node>(
        TABLE_NODES,
        {
          parent: params.conversationId,
          type: 'dialogue',
          position_x: params.position_x,
          position_y: params.position_y,
          actor: params.actor ?? DB_DEFAULT_ACTOR_ID,
          voice_text: voiceLoc.id,
          ui_response_text: responseLoc.id,
          is_prevent_response: false,
          notes: null,
          is_system_created: false,
        },
        tx
      );
      capturedNodes.push({ ...node });

      results.push({
        node,
        voiceTextLocalizationId: voiceLoc.id,
        responseTextLocalizationId: responseLoc.id,
      });
    }
  });

  // Register single undo for all nodes
  registerUndoableWithLayout(paramsList.map((p) => p.conversationId), 
    new Undoable(
      `Create ${paramsList.length} node${paramsList.length === 1 ? '' : 's'}`,
      async () => {
        // Undo: delete all created nodes (cascade deletes localizations)
        await deleteManyInternal(capturedNodes.map(n => n.id));
      },
      async () => {
        // Redo: restore all nodes and localizations
        await validateRestore({ localizations: capturedLocalizations, nodes: capturedNodes });
        await db.transaction(async (tx) => {
          await db.insertMany<Localization>(TABLE_LOCALIZATIONS, capturedLocalizations, tx);
          await db.insertMany<Node>(TABLE_NODES, capturedNodes, tx);
        });
      }
    )
  );

  await relayoutIfAuto(paramsList.map((p) => p.conversationId));
  return results;
}

// ============================================================================
// Update
// ============================================================================

/**
 * Change a node's type between 'dialogue' and 'logic'.
 *
 * When changing to 'logic':
 * - Deletes associated localizations
 * - Sets voice_text and ui_response_text to null
 *
 * When changing to 'dialogue':
 * - Creates new localizations
 * - Sets voice_text and ui_response_text to the new localization IDs
 *
 * Root nodes cannot have their type changed.
 */
export async function updateType(nodeId: number, newType: 'dialogue' | 'logic'): Promise<void> {
  if (newType !== NODE_TYPE_DIALOGUE.name && newType !== NODE_TYPE_LOGIC.name) {
    throw new DataRuleError(`Node type can only change to dialogue or logic, not "${String(newType)}"`);
  }
  const existing = await db.selectById<Node>(TABLE_NODES, nodeId);
  if (!existing || existing.type === newType || existing.type === NODE_TYPE_ROOT.name) return;
  await validateConversationsWritable([existing.parent]);

  type TypeColumns = Pick<Node, 'id' | 'type' | 'voice_text' | 'ui_response_text'>;
  const typeColumns = (n: Node): TypeColumns => ({
    id: n.id,
    type: n.type,
    voice_text: n.voice_text,
    ui_response_text: n.ui_response_text,
  });

  /**
   * Switch the node between two states. The node's references are changed before its old
   * localizations are deleted: on PostgreSQL the foreign keys cascade, so deleting a
   * localization the node still points at would delete the node.
   */
  async function apply(
    to: TypeColumns,
    removeLocalizations: Localization[],
    addLocalizations: Localization[],
    tx: TransactionContext
  ): Promise<void> {
    if (addLocalizations.length > 0) {
      await db.insertMany<Localization>(TABLE_LOCALIZATIONS, addLocalizations, tx);
    }
    await db.updateRows<Node>(TABLE_NODES, [to as Node], tx);
    if (removeLocalizations.length > 0) {
      await db.delete(TABLE_LOCALIZATIONS, removeLocalizations.map((l) => l.id), tx);
    }
  }

  let before: TypeColumns | null = null;
  let after: TypeColumns | null = null;
  const oldLocalizations: Localization[] = [];
  const newLocalizations: Localization[] = [];

  await db.transaction(async (tx) => {
    const node = await db.selectById<Node>(TABLE_NODES, nodeId, tx);
    if (!node || node.type === newType || node.type === NODE_TYPE_ROOT.name) return;
    before = typeColumns(node);

    const stored = await selectByIds<Localization>(
      TABLE_LOCALIZATIONS,
      [node.voice_text, node.ui_response_text],
      tx
    );
    oldLocalizations.push(...[...stored.values()].map((l) => ({ ...l })));

    if (newType === NODE_TYPE_LOGIC.name) {
      after = { id: node.id, type: NODE_TYPE_LOGIC.name, voice_text: null, ui_response_text: null };
      await apply(after, oldLocalizations, [], tx);
    } else {
      for (let i = 0; i < 2; i++) {
        const loc = await db.insert<Localization>(
          TABLE_LOCALIZATIONS,
          { parent: node.parent, name: null, is_system_created: true },
          tx
        );
        newLocalizations.push({ ...loc });
      }
      after = {
        id: node.id,
        type: NODE_TYPE_DIALOGUE.name,
        voice_text: newLocalizations[0].id,
        ui_response_text: newLocalizations[1].id,
      };
      await db.updateRows<Node>(TABLE_NODES, [after as Node], tx);
      if (oldLocalizations.length > 0) {
        await db.delete(TABLE_LOCALIZATIONS, oldLocalizations.map((l) => l.id), tx);
      }
    }
  });

  // Node wasn't found or type was already correct
  if (!before || !after) return;
  const capturedBefore: TypeColumns = before;
  const capturedAfter: TypeColumns = after;

  registerUndoableWithLayout([existing.parent], 
    new Undoable(
      'Change node type',
      async () => {
        await validateConversationsWritable([existing.parent]);
        await validateRestore({ localizations: oldLocalizations });
        await db.transaction((tx) => apply(capturedBefore, newLocalizations, oldLocalizations, tx));
      },
      async () => {
        await validateConversationsWritable([existing.parent]);
        await validateRestore({ localizations: newLocalizations });
        await db.transaction((tx) => apply(capturedAfter, oldLocalizations, newLocalizations, tx));
      }
    )
  );
  await relayoutIfAuto([existing.parent]);
}

export async function updateMany(oldNodes: Node[], newNodes: Node[], skipUndo: boolean = false): Promise<Node[]> {
  return updateRowsTracked<Node>(TABLE_NODES, oldNodes, newNodes, oldNodes.length > 1 ? 'Update nodes' : 'Update node', { skipUndo });
}

export async function updateOne(oldNode: Node, newNode: Node): Promise<Node> {
  const results = await updateMany([oldNode], [newNode]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(nodeId: number): Promise<void> {
  const node = await db.selectById<Node>(TABLE_NODES, nodeId);
  if (!node) throw new Error(`Node ${nodeId} not found`);
  // Same path as deleting from the graph: removes the node's code, edges, properties and
  // text, with one undo step
  await deleteGraphSelection([node], []);
}

export async function removeMany(nodeIds: number[]): Promise<void> {
  if (nodeIds.length === 0) return;
  const nodes = [...(await selectByIds<Node>(TABLE_NODES, nodeIds)).values()];
  await deleteGraphSelection(nodes, []);
}

// ============================================================================
// Internal helpers (no undo registration)
// ============================================================================

async function deleteManyInternal(nodeIds: number[]): Promise<void> {
  if (nodeIds.length === 0) return;

  await db.transaction(async (tx) => {
    const nodes = await db.select<Node>(
      TABLE_NODES,
      query<Node>().where('id').in(nodeIds).build(),
      tx
    );

    // Delete edges
    const edges = await db.select<Edge>(
      TABLE_EDGES,
      query<Edge>().where('source').in(nodeIds).or('target').in(nodeIds).build(),
      tx
    );
    if (edges.length > 0) {
      await db.delete(TABLE_EDGES, edges.map(e => e.id), tx);
    }

    // Delete properties
    const properties = await db.select<NodeProperty>(
      TABLE_NODE_PROPERTIES,
      query<NodeProperty>().where('parent').in(nodeIds).build(),
      tx
    );
    if (properties.length > 0) {
      await db.delete(TABLE_NODE_PROPERTIES, properties.map(p => p.id), tx);
    }

    // Delete nodes
    await db.delete(TABLE_NODES, nodeIds, tx);

    // Delete localizations
    const localizationIds: number[] = [];
    for (const node of nodes) {
      if (node.voice_text) localizationIds.push(node.voice_text);
      if (node.ui_response_text) localizationIds.push(node.ui_response_text);
    }
    if (localizationIds.length > 0) {
      await db.delete(TABLE_LOCALIZATIONS, localizationIds, tx);
    }
  });
}
