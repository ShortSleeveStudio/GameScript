/**
 * Generic CRUD operations for any table type.
 *
 * These functions provide common database operations for generic components
 * that work with any table type.
 *
 * Use these when:
 * - You need to fetch or update a row from a generic component that works with any table
 * - You want undo/redo support without duplicating the logic
 *
 * For entity-specific operations (create, delete, complex updates),
 * use the dedicated CRUD modules (crud-nodes.ts, crud-actors.ts, etc.)
 */

import { db, DbRowContainer, type IDbTableView, type DbRowContainerFetcher } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  DataRuleError,
  query,
  sameColumnValue,
  tagCategoryIdToColumn,
  TABLE_CONVERSATIONS,
  TABLE_EDGES,
  type Row,
  type TableRef,
  type QueryFilter,
} from '@gamescript/shared';
import { bringUpToDate, selectByIds, validateRowUpdates, type RowUpdate } from './crud-rules.js';

// ============================================================================
// Re-exports
// ============================================================================

/**
 * Re-export DbRowContainer for use by grid datasources.
 * This container manages row views for infinite scrolling grids.
 */
export { DbRowContainer, type DbRowContainerFetcher };

/**
 * The fetcher interface for DbRowContainer.
 * This is the db instance cast to the appropriate interface.
 */
export function getRowContainerFetcher<T extends Row>(): DbRowContainerFetcher<T> {
  return db as DbRowContainerFetcher<T>;
}

// ============================================================================
// Read
// ============================================================================

/**
 * Fetch a table view with the given filter.
 * Creates a new IDbTableView that will load rows matching the filter.
 *
 * @param tableType - The table type constant (e.g., TABLE_NODES)
 * @param filter - Query filter for rows to fetch
 * @returns A reactive table view
 */
export function fetchTable<T extends Row>(
  tableType: TableRef,
  filter: QueryFilter<T>
): IDbTableView<T> {
  return db.fetchTable(tableType, filter);
}

/**
 * Release a table view, disposing of its resources.
 * Call this when the component unmounts to prevent memory leaks.
 *
 * @param tableView - The table view to release
 */
export function releaseTable<T extends Row>(tableView: IDbTableView<T>): void {
  db.releaseTable(tableView);
}

/**
 * Fetch raw rows from the database (without wrapping in row views).
 * Use this for read-only queries where you don't need reactive updates.
 *
 * @param tableType - The table type constant (e.g., TABLE_NODES)
 * @param filter - Query filter for rows to fetch
 * @returns Array of raw row data
 */
export async function fetchRowsRaw<T extends Row>(
  tableType: TableRef,
  filter: QueryFilter<T>
): Promise<T[]> {
  return db.select(tableType, filter);
}

// ============================================================================
// Update
// ============================================================================

/**
 * Update a single row with undo support.
 *
 * @param tableType - The table type constant (e.g., TABLE_NODES)
 * @param oldRow - The row before changes (for undo)
 * @param newRow - The row with changes applied
 * @param undoDescription - Description shown in undo/redo UI (e.g., "Update node name")
 * @returns The updated row
 */
export async function updateOne<T extends Row>(
  tableType: TableRef,
  oldRow: T,
  newRow: T,
  undoDescription: string
): Promise<T> {
  const results = await updateMany(tableType, [oldRow], [newRow], undoDescription);
  return results[0];
}

/**
 * Update multiple rows with undo support.
 *
 * @param tableType - The table type constant (e.g., TABLE_NODES)
 * @param oldRows - The rows before changes (for undo)
 * @param newRows - The rows with changes applied
 * @param undoDescription - Description shown in undo/redo UI
 * @returns The updated rows
 */
export async function updateMany<T extends Row>(
  tableType: TableRef,
  oldRows: T[],
  newRows: T[],
  undoDescription: string
): Promise<T[]> {
  return updateRowsTracked<T>(tableType, oldRows, newRows, undoDescription);
}

/**
 * The single update path for every crud module.
 *
 * - Writes only the columns that differ between a caller's old and new row, so a stale
 *   copy of the row cannot overwrite fields that changed since (auto-layout, other users).
 * - Checks the data rules before writing.
 * - Registers an undo that reverts exactly those columns to their stored values, and
 *   re-checks the rules on undo and redo (e.g. a locale code taken in the meantime).
 *
 * @param oldRows - The caller's view of the rows before the change (full or partial)
 * @param newRows - The rows with the change applied (full or partial, each with its id)
 */
export async function updateRowsTracked<T extends Row>(
  tableType: TableRef,
  oldRows: Partial<T>[],
  newRows: Array<Partial<T> & { id: number }>,
  undoDescription: string,
  options: {
    skipUndo?: boolean;
    /** Runs after the change and after each undo/redo of it (e.g. to re-run auto-layout) */
    afterApply?: () => Promise<void>;
  } = {}
): Promise<T[]> {
  const oldById = new Map<number, Partial<T>>();
  for (const row of oldRows) {
    if (typeof row.id === 'number') oldById.set(row.id, row);
  }

  // The intended change: columns whose value differs from the caller's old row
  const changes: RowUpdate<T>[] = [];
  for (const row of newRows) {
    const old = oldById.get(row.id) as Record<string, unknown> | undefined;
    const change: Record<string, unknown> = { id: row.id };
    for (const [column, value] of Object.entries(row)) {
      if (column === 'id') continue;
      if (!old || !(column in old) || !sameColumnValue(old[column], value)) change[column] = value;
    }
    if (Object.keys(change).length > 1) changes.push(change as RowUpdate<T>);
  }

  if (changes.length === 0) {
    const current = await selectByIds<T>(tableType, newRows.map((r) => r.id));
    return newRows.map((r) => current.get(r.id)).filter((r): r is T => r !== undefined);
  }

  // Load current rows once: used for the rules and for undo
  const before = await selectByIds<T>(tableType, changes.map((c) => c.id));
  await validateRowUpdates(tableType, changes, undefined, before);

  const reverts: RowUpdate<T>[] = changes.map((change) => {
    const stored = before.get(change.id) as Record<string, unknown> | undefined;
    if (!stored) throw new DataRuleError(`${tableType.name} row ${change.id} not found`);
    const revert: Record<string, unknown> = { id: change.id };
    for (const column of Object.keys(change)) {
      if (column !== 'id') revert[column] = stored[column];
    }
    return revert as RowUpdate<T>;
  });

  // Auto-layout only depends on a conversation's layout flags and on edge types
  const layoutConversations = layoutAffectedConversations(tableType, changes, before);
  const afterApply = async (): Promise<void> => {
    if (layoutConversations.length > 0) {
      const { relayoutIfAuto } = await import('./crud-layout.js');
      await relayoutIfAuto(layoutConversations);
    }
    await options.afterApply?.();
  };

  const written = await db.updateRows<T>(tableType, changes as T[]);

  if (!options.skipUndo) {
    registerUndoable(
      new Undoable(
        undoDescription,
        async () => {
          await bringUpToDate(tableType, reverts);
          // Putting back stored values: integrity rules apply, format rules do not
          await validateRowUpdates(tableType, reverts, undefined, undefined, { restoring: true });
          await db.updateRows<T>(tableType, reverts as T[]);
          await afterApply();
        },
        async () => {
          await bringUpToDate(tableType, changes);
          await validateRowUpdates(tableType, changes);
          await db.updateRows<T>(tableType, changes as T[]);
          await afterApply();
        }
      )
    );
  }

  await afterApply();

  // Return full rows in the caller's order: written rows from the update, the rest as loaded
  const writtenById = new Map(written.map((r) => [r.id, r]));
  const missing = newRows.filter((r) => !writtenById.has(r.id) && !before.has(r.id)).map((r) => r.id);
  const others = missing.length > 0 ? await selectByIds<T>(tableType, missing) : new Map<number, T>();
  return newRows
    .map((r) => writtenById.get(r.id) ?? before.get(r.id) ?? others.get(r.id))
    .filter((r): r is T => r !== undefined);
}

/** Conversations whose auto-layout an update changes (layout flags, or an edge's type). */
function layoutAffectedConversations(
  tableType: TableRef,
  changes: Array<Record<string, unknown> & { id: number }>,
  before: ReadonlyMap<number, Row>
): number[] {
  if (tableType.id === TABLE_CONVERSATIONS.id) {
    return changes.filter((c) => 'is_layout_auto' in c || 'is_layout_vertical' in c).map((c) => c.id);
  }
  if (tableType.id === TABLE_EDGES.id) {
    return changes
      .filter((c) => 'type' in c)
      .map((c) => (before.get(c.id) as { parent?: number } | undefined)?.parent)
      .filter((id): id is number => typeof id === 'number');
  }
  return [];
}

/**
 * Assign a tag value (or clear it with null) on a conversation or localization.
 * The value must belong to the category (checked by the data rules).
 */
export async function setTag<T extends Row>(
  tableType: TableRef,
  rowId: number,
  categoryId: number,
  valueId: number | null
): Promise<T> {
  const column = tagCategoryIdToColumn(categoryId);
  const [current] = await db.select<T>(tableType, query<T>().where('id').eq(rowId).build());
  if (!current) throw new DataRuleError(`${tableType.name} row ${rowId} not found`);
  const [updated] = await updateRowsTracked<T>(
    tableType,
    [{ id: rowId, [column]: (current as Record<string, unknown>)[column] ?? null } as Partial<T>],
    [{ id: rowId, [column]: valueId } as Partial<T> & { id: number }],
    'Update tag'
  );
  return updated;
}

// ============================================================================
// Irreversible operations
// ============================================================================

/**
 * Passed to operations that cannot be undone (they destroy data other rows depend on).
 * Callers must show what will be lost (each has a get...Impact function) and get the
 * user's agreement first, then pass `{ confirmed: true }`.
 */
export interface Confirmed {
  confirmed: true;
}

export function requireConfirmed(options: Confirmed | undefined, what: string): void {
  if (options?.confirmed !== true) {
    throw new DataRuleError(`${what} cannot be undone. Confirm with the user, then pass { confirmed: true }.`);
  }
}
