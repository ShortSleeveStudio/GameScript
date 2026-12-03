import { db } from '$lib/db';
import { relayoutIfAuto, registerUndoableWithLayout } from './crud-layout.js';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  checkEdgeCreate,
  type Conversation,
  type Edge,
  type Node,
  TABLE_CONVERSATIONS,
  TABLE_EDGES,
  TABLE_NODES,
} from '@gamescript/shared';
import { selectByIds, validateRestore, validateRestoreOne } from './crud-rules.js';
import { updateRowsTracked } from './crud-common.js';

// ============================================================================
// Types
// ============================================================================

export interface CreateEdgeParams {
  conversationId: number;
  source: number;
  target: number;
  type?: 'default' | 'hidden';
  priority?: number;
}

// ============================================================================
// Create
// ============================================================================

export async function create(params: CreateEdgeParams): Promise<Edge> {
  const type = params.type ?? 'default';
  const priority = params.priority ?? 0;
  const nodes = await selectByIds<Node>(TABLE_NODES, [params.source, params.target]);
  checkEdgeCreate(
    { parent: params.conversationId, source: params.source, target: params.target, type, priority },
    {
      conversation: await db.selectById<Conversation>(TABLE_CONVERSATIONS, params.conversationId),
      source: nodes.get(params.source) ?? null,
      target: nodes.get(params.target) ?? null,
    }
  );

  const edge = await db.insert<Edge>(
    TABLE_EDGES,
    {
      parent: params.conversationId,
      source: params.source,
      target: params.target,
      type,
      priority,
      notes: null,
    }
  );

  const capturedEdge = { ...edge };

  registerUndoableWithLayout([params.conversationId], 
    new Undoable(
      'Create connection',
      async () => {
        await db.delete(TABLE_EDGES, capturedEdge.id);
      },
      async () => {
        await validateRestoreOne('edges', capturedEdge, 'connection');
        await db.insertWithId<Edge>(TABLE_EDGES, capturedEdge);
      }
    )
  );

  await relayoutIfAuto([params.conversationId]);
  return edge;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldEdges: Edge[], newEdges: Edge[]): Promise<Edge[]> {
  // Changing an edge's type re-lays out its conversation (handled by updateRowsTracked)
  return updateRowsTracked<Edge>(TABLE_EDGES, oldEdges, newEdges, oldEdges.length > 1 ? 'Update connections' : 'Update connection');
}

export async function updateOne(oldEdge: Edge, newEdge: Edge): Promise<Edge> {
  const results = await updateMany([oldEdge], [newEdge]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(edgeId: number): Promise<void> {
  const edge = await db.selectById<Edge>(TABLE_EDGES, edgeId);
  if (!edge) throw new Error(`Edge ${edgeId} not found`);

  await db.delete(TABLE_EDGES, edgeId);

  const capturedEdge = { ...edge };

  registerUndoableWithLayout([edge.parent], 
    new Undoable(
      'Delete connection',
      async () => {
        await validateRestoreOne('edges', capturedEdge, 'connection');
        await db.insertWithId<Edge>(TABLE_EDGES, capturedEdge);
      },
      async () => {
        await db.delete(TABLE_EDGES, capturedEdge.id);
      }
    )
  );
  await relayoutIfAuto([edge.parent]);
}

export async function removeMany(edgeIds: number[]): Promise<void> {
  if (edgeIds.length === 0) return;

  const edges = await db.select<Edge>(
    TABLE_EDGES,
    query<Edge>().where('id').in(edgeIds).build()
  );

  await db.delete(TABLE_EDGES, edgeIds);

  const capturedEdges = edges.map(e => ({ ...e }));

  registerUndoableWithLayout(edges.map((e) => e.parent), 
    new Undoable(
      `Delete ${edgeIds.length} connection${edgeIds.length === 1 ? '' : 's'}`,
      async () => {
        await validateRestore({ edges: capturedEdges });
        await db.insertMany<Edge>(TABLE_EDGES, capturedEdges);
      },
      async () => {
        await db.delete(TABLE_EDGES, capturedEdges.map(e => e.id));
      }
    )
  );
  await relayoutIfAuto(edges.map((e) => e.parent));
}
