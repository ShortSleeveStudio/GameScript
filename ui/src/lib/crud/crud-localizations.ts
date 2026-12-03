import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  type Localization,
  type TransactionContext,
  type GenderCategory,
  type ImportBatchResult,
  isLocaleFormColumn,
  TABLE_CONVERSATIONS,
  TABLE_LOCALIZATIONS,
  TABLE_LOCALIZATION_TAG_VALUES,
  checkLocalizationDeletable,
} from '@gamescript/shared';
import {
  selectByIds,
  validateLocalizationSubjects,
  validateLocalizationsUnreferenced,
  validateReferences,
  validateRestore, validateRestoreOne,
  validateRowUpdates,
  validateTagAssignments,
} from './crud-rules.js';
import { updateRowsTracked, setTag as setTagInTable, requireConfirmed, type Confirmed } from './crud-common.js';

// ============================================================================
// Constants
// ============================================================================

/** Maximum IDs per query to avoid SQL IN clause limits (SQLite: 999) */
const ID_LOOKUP_CHUNK_SIZE = 500;

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<Localization[]> {
  return db.select<Localization>(TABLE_LOCALIZATIONS, query<Localization>().build());
}

export async function getById(id: number): Promise<Localization | null> {
  return db.selectById<Localization>(TABLE_LOCALIZATIONS, id);
}

/**
 * Get multiple localizations by their IDs in chunked queries.
 * Avoids SQL IN clause limits (SQLite: 999, PostgreSQL: ~32k).
 * Use this for large-scale operations like CSV import.
 */
export async function getByIdsChunked(ids: number[]): Promise<Map<number, Localization>> {
  if (ids.length === 0) return new Map();

  const result = new Map<number, Localization>();

  for (let i = 0; i < ids.length; i += ID_LOOKUP_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + ID_LOOKUP_CHUNK_SIZE);
    const rows = await db.select<Localization>(
      TABLE_LOCALIZATIONS,
      query<Localization>().where('id').in(chunk).build()
    );
    for (const row of rows) {
      result.set(row.id, row);
    }
  }

  return result;
}

/**
 * Get total count of localizations.
 * Used for progress reporting during export.
 */
export async function getCount(): Promise<number> {
  return db.count<Localization>(TABLE_LOCALIZATIONS, query<Localization>().build());
}

/**
 * Get localizations in paginated batches for streaming export.
 * Uses offset-based pagination ordered by ID for consistent results.
 *
 * @param offset - Number of rows to skip
 * @param limit - Maximum rows to return
 */
export async function getBatch(offset: number, limit: number): Promise<Localization[]> {
  return db.select<Localization>(
    TABLE_LOCALIZATIONS,
    query<Localization>()
      .orderBy('id', 'asc')
      .offset(offset)
      .limit(limit)
      .build()
  );
}

export async function getByParent(conversationId: number): Promise<Localization[]> {
  return db.select<Localization>(TABLE_LOCALIZATIONS, query<Localization>().where('parent').eq(conversationId).build());
}

// ============================================================================
// Types
// ============================================================================

export interface CreateLocalizationParams {
  /** Conversation the text belongs to; defaults to none */
  parent?: number | null;
  /** Defaults to empty */
  name?: string;
  subject_actor?: number | null;
  subject_gender?: GenderCategory | null;
  is_templated?: boolean;
}

// ============================================================================
// Create
// ============================================================================

export async function create(params: CreateLocalizationParams = {}): Promise<Localization> {
  await validateLocalizationSubjects([params]);
  await validateReferences(TABLE_CONVERSATIONS, [params.parent], 'Conversation');
  const localization = await db.insert<Localization>(
    TABLE_LOCALIZATIONS,
    {
      parent: params.parent ?? null,
      name: params.name ?? '',
      // Only nodes, actors and locales create system-owned (undeletable) text
      is_system_created: false,
      subject_actor: params.subject_actor ?? null,
      subject_gender: params.subject_gender ?? null,
      is_templated: params.is_templated ?? false,
    }
  );

  const capturedLocalization = { ...localization };

  registerUndoable(
    new Undoable(
      'Create localization',
      async () => {
        await db.delete(TABLE_LOCALIZATIONS, capturedLocalization.id);
      },
      async () => {
        await validateRestoreOne('localizations', capturedLocalization, 'text');
        await db.insertWithId<Localization>(TABLE_LOCALIZATIONS, capturedLocalization);
      }
    )
  );

  return localization;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldLocalizations: Localization[], newLocalizations: Localization[]): Promise<Localization[]> {
  return updateRowsTracked<Localization>(TABLE_LOCALIZATIONS, oldLocalizations, newLocalizations, oldLocalizations.length > 1 ? 'Update localizations' : 'Update localization');
}

export async function updateOne(oldLocalization: Localization, newLocalization: Localization): Promise<Localization> {
  const results = await updateMany([oldLocalization], [newLocalization]);
  return results[0];
}

/**
 * Update a localization with partial data.
 * Used for search/replace where we only know the column being changed.
 * Does NOT register undo - caller is responsible for batching undo across multiple calls.
 */
export async function updatePartial(id: number, partial: Partial<Localization>): Promise<void> {
  await validateRowUpdates(TABLE_LOCALIZATIONS, [{ ...partial, id }]);
  await db.updatePartial<Localization>(TABLE_LOCALIZATIONS, id, partial);
}

/**
 * Change individual text cells across many localizations as one undoable step
 * (used by search/replace). Only the listed cells are written.
 */
export async function updateCells(
  changes: Array<{ id: number; columnId: string; oldValue: unknown; newValue: unknown }>,
  undoDescription: string
): Promise<void> {
  if (changes.length === 0) return;
  const oldById = new Map<number, Record<string, unknown>>();
  const newById = new Map<number, Record<string, unknown>>();
  for (const change of changes) {
    if (!oldById.has(change.id)) {
      oldById.set(change.id, { id: change.id });
      newById.set(change.id, { id: change.id });
    }
    oldById.get(change.id)![change.columnId] = change.oldValue;
    newById.get(change.id)![change.columnId] = change.newValue;
  }
  await updateRowsTracked<Localization>(
    TABLE_LOCALIZATIONS,
    [...oldById.values()] as Partial<Localization>[],
    [...newById.values()] as Array<Partial<Localization> & { id: number }>,
    undoDescription
  );
}

/**
 * Update multiple localizations with partial data in a batch.
 * Used for CSV import where we update many rows efficiently.
 * Does NOT register undo - bulk imports are not undoable.
 *
 * @param updates - Array of {id, data} pairs to update
 * @param connection - Optional transaction context
 * @returns Number of rows updated
 */
export async function updatePartialBatch(
  updates: Array<{ id: number; data: Partial<Localization> }>,
  connection?: TransactionContext
): Promise<number> {
  if (updates.length === 0) return 0;

  await validateRowUpdates(
    TABLE_LOCALIZATIONS,
    updates.map(({ id, data }) => ({ ...data, id })),
    connection
  );

  let count = 0;
  for (const { id, data } of updates) {
    await db.updatePartial<Localization>(TABLE_LOCALIZATIONS, id, data, connection);
    count++;
  }
  return count;
}

/**
 * Create multiple localizations with specific IDs (for CSV import with upsert).
 * Does NOT register undo - bulk imports are not undoable.
 *
 * @param rows - Localization objects including their IDs
 * @param connection - Optional transaction context
 * @returns Created localizations
 */
export async function createBatchWithIds(
  rows: Localization[],
  connection?: TransactionContext
): Promise<Localization[]> {
  if (rows.length === 0) return [];
  rows = rows.map((r) => ({ ...r, is_system_created: false }));
  await validateLocalizationSubjects(rows, connection);
  await validateTagAssignments(TABLE_LOCALIZATION_TAG_VALUES, rows, connection);
  await validateReferences(TABLE_CONVERSATIONS, rows.map((r) => r.parent), 'Conversation', connection);
  return db.insertMany<Localization>(TABLE_LOCALIZATIONS, rows, connection);
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(localizationId: number): Promise<void> {
  const localization = await db.selectById<Localization>(TABLE_LOCALIZATIONS, localizationId);
  checkLocalizationDeletable(localization, localizationId);
  await validateLocalizationsUnreferenced([localizationId]);

  await db.delete(TABLE_LOCALIZATIONS, localizationId);

  const capturedLocalization = { ...localization };

  registerUndoable(
    new Undoable(
      'Delete localization',
      async () => {
        await validateRestoreOne('localizations', capturedLocalization, 'text');
        await db.insertWithId<Localization>(TABLE_LOCALIZATIONS, capturedLocalization);
      },
      async () => {
        await db.delete(TABLE_LOCALIZATIONS, capturedLocalization.id);
      }
    )
  );
}

export async function removeMany(localizations: Localization[]): Promise<void> {
  if (localizations.length === 0) return;

  const stored = await selectByIds<Localization>(TABLE_LOCALIZATIONS, localizations.map((l) => l.id));
  for (const loc of localizations) checkLocalizationDeletable(stored.get(loc.id) ?? null, loc.id);
  await validateLocalizationsUnreferenced(localizations.map((l) => l.id));

  // Delete and capture the stored rows, never the caller's copies
  const ids = [...stored.keys()];
  const capturedLocalizations = [...stored.values()].map((l) => ({ ...l }));

  await db.delete(TABLE_LOCALIZATIONS, ids);

  registerUndoable(
    new Undoable(
      localizations.length > 1 ? 'Delete localizations' : 'Delete localization',
      async () => {
        await validateRestore({ localizations: capturedLocalizations });
        await db.insertMany<Localization>(TABLE_LOCALIZATIONS, capturedLocalizations);
      },
      async () => {
        await db.delete(TABLE_LOCALIZATIONS, capturedLocalizations.map((l) => l.id));
      }
    )
  );
}

// ============================================================================
// Import
// ============================================================================

/**
 * Apply one batch of imported rows (CSV or Google Sheets) in a single transaction.
 * Rows whose id exists are updated; in 'upsert' mode the rest are inserted with their id,
 * otherwise they are skipped. Not undoable (imports can touch every row).
 */
export async function importBatch(
  rows: Array<{ id: number; data: Partial<Localization> }>,
  mode: 'update' | 'upsert',
  options: Confirmed
): Promise<ImportBatchResult> {
  requireConfirmed(options, 'Importing localizations');
  // Imports carry only what the CSV format defines: the name, the conversation and text.
  // Anything else (ownership, subject, tags) is never taken from a file.
  const importable = (data: Partial<Localization>): Partial<Localization> => {
    const clean: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(data)) {
      if (column === 'name' || column === 'parent' || isLocaleFormColumn(column)) clean[column] = value;
    }
    return clean as Partial<Localization>;
  };
  rows = rows.map((r) => ({ id: r.id, data: importable(r.data) }));
  const existing = await getByIdsChunked(rows.map((r) => r.id));

  const rowsToUpdate: Array<{ id: number; data: Partial<Localization> }> = [];
  const rowsToInsert: Localization[] = [];
  let skipped = 0;

  for (const row of rows) {
    if (existing.has(row.id)) {
      rowsToUpdate.push(row);
    } else if (mode === 'upsert') {
      rowsToInsert.push({
        name: '',
        parent: null,
        ...row.data,
        is_system_created: false,
        id: row.id,
      } as Localization);
    } else {
      skipped++;
    }
  }

  await db.transaction(async (tx) => {
    if (rowsToUpdate.length > 0) await updatePartialBatch(rowsToUpdate, tx);
    if (rowsToInsert.length > 0) await createBatchWithIds(rowsToInsert, tx);
  });

  return { updated: rowsToUpdate.length, inserted: rowsToInsert.length, skipped };
}

/** Assign a tag value (or clear it with null) for one tag category. */
export async function setTag(rowId: number, categoryId: number, valueId: number | null): Promise<Localization> {
  return setTagInTable<Localization>(TABLE_LOCALIZATIONS, rowId, categoryId, valueId);
}
