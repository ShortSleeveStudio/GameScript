/**
 * Keeps node positions right in auto-layout conversations.
 *
 * The Graph lays out the conversation it shows. Changes made anywhere else (another
 * panel, undo, an MCP client) to a conversation that is not open would otherwise keep
 * stale positions until someone opens it. Crud calls relayoutIfAuto after structural
 * changes so stored positions always match the layout.
 */

import { db } from '$lib/db';
import { query, TABLE_EDGES, TABLE_NODES, TABLE_CONVERSATIONS, type Conversation, type Edge, type Node } from '@gamescript/shared';
import { computeAutoLayout } from '$lib/utils/graph-layout.js';
import { updateRowsTracked } from './crud-common.js';
import { registerUndoable, Undoable } from '$lib/undo';

/** Conversation the Graph is showing and laying out itself, if any. */
let conversationLaidOutByView: number | null = null;

/** Called by the Graph when it starts or stops showing a conversation. */
export function setConversationLaidOutByView(conversationId: number | null): void {
  conversationLaidOutByView = conversationId;
}

/**
 * Re-run auto-layout for these conversations (ignoring manual-layout and deleted ones)
 * and store the new positions. Not undoable, like the Graph's own layout writes.
 * Layout is cosmetic, so a failure is logged rather than failing the change that caused it.
 */
export async function relayoutIfAuto(conversationIds: Iterable<number>): Promise<void> {
  for (const conversationId of new Set(conversationIds)) {
    // The Graph lays out the conversation it shows (with the same computation); doing it
    // here too would only repeat the work
    if (conversationId === conversationLaidOutByView) continue;
    try {
      const conversation = await db.selectById<Conversation>(TABLE_CONVERSATIONS, conversationId);
      if (!conversation || conversation.is_deleted || !conversation.is_layout_auto) continue;

      const nodes = await db.select<Node>(TABLE_NODES, query<Node>().where('parent').eq(conversationId).build());
      if (nodes.length === 0) continue;
      const edges = await db.select<Edge>(TABLE_EDGES, query<Edge>().where('parent').eq(conversationId).build());

      const layout = await computeAutoLayout(
        nodes.map((n) => ({ id: String(n.id), type: n.type })),
        edges.map((e) => ({ id: String(e.id), source: String(e.source), target: String(e.target), type: e.type })),
        Boolean(conversation.is_layout_vertical)
      );

      const oldRows: Array<Pick<Node, 'id' | 'position_x' | 'position_y'>> = [];
      const newRows: Array<Pick<Node, 'id' | 'position_x' | 'position_y'>> = [];
      for (const node of nodes) {
        const position = layout.positions.get(String(node.id));
        if (!position || (position.x === node.position_x && position.y === node.position_y)) continue;
        oldRows.push({ id: node.id, position_x: node.position_x, position_y: node.position_y });
        newRows.push({ id: node.id, position_x: position.x, position_y: position.y });
      }
      if (newRows.length > 0) {
        await updateRowsTracked<Node>(TABLE_NODES, oldRows as Partial<Node>[], newRows as Array<Partial<Node> & { id: number }>, 'Layout', { skipUndo: true });
      }
    } catch (error) {
      console.warn(`[GameScript] Auto-layout of conversation ${conversationId} failed:`, error);
    }
  }
}

/** Register an undo step for a structural change, re-running auto-layout after its undo and redo. */
export function registerUndoableWithLayout(conversationIds: number[], undoable: Undoable): void {
  registerUndoable(
    new Undoable(
      undoable.description,
      async () => {
        await undoable.undo();
        await relayoutIfAuto(conversationIds);
      },
      async () => {
        await undoable.redo();
        await relayoutIfAuto(conversationIds);
      }
    )
  );
}
