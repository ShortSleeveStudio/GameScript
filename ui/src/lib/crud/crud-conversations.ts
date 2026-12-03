import { db } from '$lib/db';
import { relayoutIfAuto } from './crud-layout.js';
import { get } from 'svelte/store';
import { graphLayoutAutoLayoutDefault, graphLayoutVerticalDefault } from '$lib/stores/layout-defaults.js';
import { registerUndoable, Undoable } from '$lib/undo';
import { bridge } from '$lib/api/bridge';
import {
  query,
  type Conversation,
  type Node,
  type Edge,
  type NodeProperty,
  type ConversationProperty,
  type Localization,
  type CodeOutputFolder,
  TABLE_CODE_OUTPUT_FOLDER,
  TABLE_CONVERSATIONS,
  TABLE_NODES,
  TABLE_EDGES,
  TABLE_NODE_PROPERTIES,
  TABLE_CONVERSATION_PROPERTIES,
  TABLE_LOCALIZATIONS,
  NODE_TYPE_ROOT,
  DB_DEFAULT_ACTOR_ID,
  checkConversationDeletable,
  checkConversationPermanentlyDeletable,
  DataRuleError,
} from '@gamescript/shared';
import { bringUpToDate, validateRowUpdates } from './crud-rules.js';
import { updateRowsTracked, setTag as setTagInTable, requireConfirmed, type Confirmed } from './crud-common.js';
import { getCodeTemplate } from './crud-code-template.js';

/** code_output_folder is a singleton table; its row is created during schema initialization. */
const CODE_OUTPUT_FOLDER_ROW_ID = 1;

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<Conversation[]> {
  return db.select<Conversation>(TABLE_CONVERSATIONS, query<Conversation>().build());
}

export async function getById(id: number): Promise<Conversation | null> {
  return db.selectById<Conversation>(TABLE_CONVERSATIONS, id);
}

// ============================================================================
// Types
// ============================================================================

export interface CreateConversationParams {
  /** Defaults to "New Conversation" */
  name?: string;
  notes?: string;
  is_layout_auto?: boolean;
  is_layout_vertical?: boolean;
}

// ============================================================================
// Create
// ============================================================================

export async function create(params: CreateConversationParams = {}): Promise<Conversation> {
  const name = params.name ?? 'New Conversation';
  let conversation: Conversation | undefined;
  let rootNode: Node | undefined;

  await db.transaction(async (tx) => {
    // 1. Create the conversation
    conversation = await db.insert<Conversation>(
      TABLE_CONVERSATIONS,
      {
        name,
        notes: params.notes ?? null,
        // Unspecified layout follows the user's layout preferences (Settings)
        is_layout_auto: params.is_layout_auto ?? get(graphLayoutAutoLayoutDefault),
        is_layout_vertical: params.is_layout_vertical ?? get(graphLayoutVerticalDefault),
        is_deleted: false,
        is_system_created: false,
      },
      tx
    );

    // 2. Create the root node (no localizations needed for root nodes)
    rootNode = await db.insert<Node>(
      TABLE_NODES,
      {
        parent: conversation.id,
        type: NODE_TYPE_ROOT.name,
        is_system_created: true,
        position_x: 0,
        position_y: 0,
        actor: DB_DEFAULT_ACTOR_ID,
        voice_text: null,
        ui_response_text: null,
        is_prevent_response: false,
        notes: null,
        has_condition: false,
        has_action: false,
      },
      tx
    );
  });

  if (!conversation || !rootNode) {
    throw new Error('Failed to create conversation');
  }

  const capturedConversation = { ...conversation };
  const capturedRootNode = { ...rootNode };

  registerUndoable(
    new Undoable(
      `Create conversation "${name}"`,
      async () => {
        // Undo: delete root node, then conversation. Only while it is still empty: content
        // added since by steps that cannot be undone (an import, another user) would be
        // deleted with it.
        const content = await getPermanentDeleteImpact(capturedConversation.id);
        const otherNodes = content.nodes - 1;
        // Properties cascade with the conversation and its root node, so they count as content
        const properties =
          (await db.count<ConversationProperty>(
            TABLE_CONVERSATION_PROPERTIES,
            query<ConversationProperty>().where('parent').eq(capturedConversation.id).build()
          )) +
          (await db.count<NodeProperty>(
            TABLE_NODE_PROPERTIES,
            query<NodeProperty>().where('parent').eq(capturedRootNode.id).build()
          ));
        if (otherNodes > 0 || content.edges > 0 || content.localizations > 0 || properties > 0) {
          throw new DataRuleError(
            `Conversation "${name}" has content added since it was created; delete it from the Conversation Finder instead`
          );
        }
        await db.transaction(async (tx) => {
          await db.delete(TABLE_NODES, capturedRootNode.id, tx);
          await db.delete(TABLE_CONVERSATIONS, capturedConversation.id, tx);
        });
      },
      async () => {
        // Redo: recreate conversation, then root node
        await bringUpToDate(TABLE_CONVERSATIONS, [capturedConversation]);
        await db.transaction(async (tx) => {
          await db.insertWithId<Conversation>(TABLE_CONVERSATIONS, capturedConversation, tx);
          await db.insertWithId<Node>(TABLE_NODES, capturedRootNode, tx);
        });
      }
    )
  );

  return conversation;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldConversations: Conversation[], newConversations: Conversation[]): Promise<Conversation[]> {
  // Changing the layout flags re-lays out the conversation (handled by updateRowsTracked)
  return updateRowsTracked<Conversation>(TABLE_CONVERSATIONS, oldConversations, newConversations, oldConversations.length > 1 ? 'Update conversations' : 'Update conversation');
}

export async function updateOne(oldConversation: Conversation, newConversation: Conversation): Promise<Conversation> {
  const results = await updateMany([oldConversation], [newConversation]);
  return results[0];
}

// ============================================================================
// Delete (soft delete)
// ============================================================================

export async function remove(conversationId: number): Promise<void> {
  checkConversationDeletable(await db.selectById<Conversation>(TABLE_CONVERSATIONS, conversationId), conversationId);
  await db.updatePartial<Conversation>(TABLE_CONVERSATIONS, conversationId, { is_deleted: true });

  registerUndoable(
    new Undoable(
      'Delete conversation',
      async () => {
        await db.updatePartial<Conversation>(TABLE_CONVERSATIONS, conversationId, { is_deleted: false });
      },
      async () => {
        await db.updatePartial<Conversation>(TABLE_CONVERSATIONS, conversationId, { is_deleted: true });
      }
    )
  );
}

/**
 * Soft delete or restore several conversations as one undoable action.
 * Only is_deleted is written, so other fields edited meanwhile are kept.
 *
 * @param onApplied - Called after the change, its undo and its redo (e.g. to refresh a grid)
 */
export async function setDeleted(
  conversationIds: number[],
  isDeleted: boolean,
  onApplied?: () => void
): Promise<void> {
  if (conversationIds.length === 0) return;

  await validateRowUpdates<Conversation>(
    TABLE_CONVERSATIONS,
    conversationIds.map((id) => ({ id, is_deleted: isDeleted }))
  );

  const apply = async (value: boolean): Promise<void> => {
    await db.transaction(async (tx) => {
      for (const id of conversationIds) {
        await db.updatePartial<Conversation>(TABLE_CONVERSATIONS, id, { is_deleted: value }, tx);
      }
    });
    onApplied?.();
  };

  await apply(isDeleted);

  const count = conversationIds.length;
  const noun = `conversation${count === 1 ? '' : 's'}`;
  registerUndoable(
    new Undoable(
      isDeleted ? `Delete ${count} ${noun}` : `Restore ${count} ${noun}`,
      () => apply(!isDeleted),
      () => apply(isDeleted)
    )
  );
}

// ============================================================================
// Restore (from soft delete)
// ============================================================================

export async function restore(conversationId: number): Promise<void> {
  checkConversationDeletable(await db.selectById<Conversation>(TABLE_CONVERSATIONS, conversationId), conversationId);
  await db.updatePartial<Conversation>(TABLE_CONVERSATIONS, conversationId, { is_deleted: false });
}

// ============================================================================
// Permanent delete (cascades to all children)
// ============================================================================

export interface PermanentDeleteResult {
  /**
   * True when nodes in the conversation had conditions/actions but no code output
   * folder is set, so a code file may still exist and was not deleted.
   */
  codeFileSkipped: boolean;
}

/** What permanently deleting a conversation destroys. */
export async function getPermanentDeleteImpact(
  conversationId: number
): Promise<{ nodes: number; edges: number; localizations: number; nodesWithCode: number }> {
  const nodes = await db.select<Node>(TABLE_NODES, query<Node>().where('parent').eq(conversationId).build());
  return {
    nodes: nodes.length,
    edges: await db.count<Edge>(TABLE_EDGES, query<Edge>().where('parent').eq(conversationId).build()),
    localizations: await db.count<Localization>(
      TABLE_LOCALIZATIONS,
      query<Localization>().where('parent').eq(conversationId).build()
    ),
    nodesWithCode: nodes.filter((n) => n.has_condition || n.has_action).length,
  };
}

/** Permanently delete a conversation and everything in it, including its code file. Cannot be undone. */
export async function permanentlyDelete(
  conversationId: number,
  options: Confirmed
): Promise<PermanentDeleteResult> {
  requireConfirmed(options, 'Permanently deleting a conversation');
  const codeTemplate = await getCodeTemplate();
  checkConversationPermanentlyDeletable(
    await db.selectById<Conversation>(TABLE_CONVERSATIONS, conversationId),
    conversationId
  );

  // Delete the conversation code file (no undo for permanent delete).
  // Code files can only be generated once a code output folder is set, so without one
  // there is normally nothing to delete. If nodes still have conditions/actions, the
  // folder was cleared after code was generated: delete the data anyway and report it.
  let codeFileSkipped = false;
  const folderRow = await db.selectById<CodeOutputFolder>(TABLE_CODE_OUTPUT_FOLDER, CODE_OUTPUT_FOLDER_ROW_ID);
  if (folderRow?.value?.trim()) {
    await bridge.deleteCodeFile(conversationId, codeTemplate);
  } else {
    const conversationNodes = await db.select<Node>(
      TABLE_NODES,
      query<Node>().where('parent').eq(conversationId).build()
    );
    codeFileSkipped = conversationNodes.some((n) => n.has_condition || n.has_action);
  }

  await db.transaction(async (tx) => {
    // 1. Get all nodes for this conversation
    const nodes = await db.select<Node>(
      TABLE_NODES,
      query<Node>().where('parent').eq(conversationId).build(),
      tx
    );
    const nodeIds = nodes.map(n => n.id);

    if (nodeIds.length > 0) {
      // 2. Delete edges connected to these nodes
      const edges = await db.select<Edge>(
        TABLE_EDGES,
        query<Edge>().where('source').in(nodeIds).or('target').in(nodeIds).build(),
        tx
      );
      if (edges.length > 0) {
        await db.delete(TABLE_EDGES, edges.map(e => e.id), tx);
      }

      // 3. Delete node properties
      const properties = await db.select<NodeProperty>(
        TABLE_NODE_PROPERTIES,
        query<NodeProperty>().where('parent').in(nodeIds).build(),
        tx
      );
      if (properties.length > 0) {
        await db.delete(TABLE_NODE_PROPERTIES, properties.map(p => p.id), tx);
      }

      // 4. Collect node localization IDs (voice_text, ui_response_text)
      const nodeLocalizationIds: number[] = [];
      for (const node of nodes) {
        if (node.voice_text) nodeLocalizationIds.push(node.voice_text);
        if (node.ui_response_text) nodeLocalizationIds.push(node.ui_response_text);
      }

      // 5. Delete nodes
      await db.delete(TABLE_NODES, nodeIds, tx);

      // 6. Delete node localizations
      if (nodeLocalizationIds.length > 0) {
        await db.delete(TABLE_LOCALIZATIONS, nodeLocalizationIds, tx);
      }
    }

    // 7. Delete conversation localizations (parent = conversationId)
    const conversationLocalizations = await db.select<Localization>(
      TABLE_LOCALIZATIONS,
      query<Localization>().where('parent').eq(conversationId).build(),
      tx
    );
    if (conversationLocalizations.length > 0) {
      await db.delete(TABLE_LOCALIZATIONS, conversationLocalizations.map(l => l.id), tx);
    }

    // 8. Delete conversation properties
    const conversationProperties = await db.select<ConversationProperty>(
      TABLE_CONVERSATION_PROPERTIES,
      query<ConversationProperty>().where('parent').eq(conversationId).build(),
      tx
    );
    if (conversationProperties.length > 0) {
      await db.delete(TABLE_CONVERSATION_PROPERTIES, conversationProperties.map(p => p.id), tx);
    }

    // 9. Delete the conversation itself
    await db.delete(TABLE_CONVERSATIONS, conversationId, tx);
  });

  return { codeFileSkipped };
}

/** Assign a tag value (or clear it with null) for one tag category. */
export async function setTag(rowId: number, categoryId: number, valueId: number | null): Promise<Conversation> {
  return setTagInTable<Conversation>(TABLE_CONVERSATIONS, rowId, categoryId, valueId);
}
