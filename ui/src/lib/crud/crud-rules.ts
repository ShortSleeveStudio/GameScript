/**
 * Loads the rows the shared data rules need and runs them before a write.
 *
 * Every crud write path calls into here, including the generic
 * common.updateOne/updateMany used by inspector fields and grid editors,
 * so a rule holds no matter which UI (or automation) triggers the write.
 *
 * Checks compare against the rows currently in the database, not the "old"
 * rows a caller passes in, so a stale or forged old row cannot bypass a rule.
 */

import { db } from '$lib/db';
import {
  query,
  DataRuleError,
  sameColumnValue,
  checkActorUpdate,
  checkConversationWritable,
  checkEdgeCreate,
  checkConversationUpdate,
  checkEdgeUpdate,
  checkLocaleUpdate,
  checkLocalizationSubject,
  checkLocalizationUpdate,
  checkNodeUpdate,
  checkPropertyAssignment,
  checkPropertyTemplateUpdate,
  checkPropertyUpdate,
  checkPropertyValue,
  checkPropertyValueUpdate,
  checkTagAssignments,
  checkTagCategoryUpdate,
  checkTagValueUpdate,
  getTagValueIds,
  isLocaleFormColumn,
  isTagCategoryColumn,
  parseLocaleFormColumn,
  tagCategoryColumnToId,
  DB_DEFAULT_ACTOR_ID,
  TABLE_ACTORS,
  TABLE_ACTOR_PRINCIPAL,
  TABLE_CODE_OUTPUT_FOLDER,
  TABLE_CODE_TEMPLATE,
  TABLE_SNAPSHOT_OUTPUT_PATH,
  TABLE_VERSION,
  TABLE_LOCALE_PRINCIPAL,
  TABLE_CONVERSATIONS,
  TABLE_CONVERSATION_PROPERTIES,
  TABLE_CONVERSATION_TAG_CATEGORIES,
  TABLE_CONVERSATION_TAG_VALUES,
  TABLE_EDGES,
  TABLE_LOCALES,
  TABLE_LOCALIZATIONS,
  TABLE_LOCALIZATION_TAG_CATEGORIES,
  TABLE_LOCALIZATION_TAG_VALUES,
  TABLE_NODES,
  TABLE_NODE_PROPERTIES,
  TABLE_PROPERTY_TEMPLATES,
  TABLE_PROPERTY_VALUES,
  type Actor,
  type BaseTagValue,
  type Conversation,
  type Edge,
  type Locale,
  type Localization,
  type Node,
  type PropertyTemplate,
  type PropertyValue,
  type Row,
  type RuleMode,
  type TableRef,
  type TransactionContext,
} from '@gamescript/shared';

/** Maximum ids per IN clause (SQLite limit is 999). */
const ID_CHUNK_SIZE = 500;

/**
 * Localization columns with rules. Text (locale form) columns and the name have none,
 * so search/replace and text edits skip the lookups.
 */
const LOCALIZATION_GUARDED_COLUMNS: ReadonlySet<string> = new Set([
  'is_system_created',
  'parent',
  'subject_actor',
  'subject_gender',
]);

function touchesGuardedLocalizationColumn(update: object): boolean {
  return Object.keys(update).some((k) => LOCALIZATION_GUARDED_COLUMNS.has(k) || isTagCategoryColumn(k));
}

/** A row update: the id plus the columns being written (a full row or a partial). */
export type RowUpdate<T extends Row> = Partial<T> & { id: number };

// ============================================================================
// Loading
// ============================================================================

export async function selectByIds<T extends Row>(
  table: TableRef,
  ids: Iterable<number | null | undefined>,
  tx?: TransactionContext
): Promise<Map<number, T>> {
  const unique = [...new Set([...ids].filter((id): id is number => id !== null && id !== undefined))];
  const result = new Map<number, T>();
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
    const rows = await db.select<T>(table, query<T>().where('id').in(chunk).build(), tx);
    for (const row of rows) result.set(row.id, row);
  }
  return result;
}

async function loadCurrent<T extends Row>(
  table: TableRef,
  updates: RowUpdate<T>[],
  tx?: TransactionContext,
  preloaded?: ReadonlyMap<number, Row>
): Promise<Array<{ current: T; next: RowUpdate<T> }>> {
  const current =
    preloaded && updates.every((u) => preloaded.has(u.id))
      ? (preloaded as ReadonlyMap<number, T>)
      : await selectByIds<T>(table, updates.map((u) => u.id), tx);
  return updates.map((next) => {
    const row = current.get(next.id);
    if (!row) throw new DataRuleError(`${table.name} row ${next.id} not found`);
    return { current: row, next };
  });
}

/** Map of localization id -> id of the actor whose localized_name it is. */
async function loadActorNameOwners(
  localizationIds: number[],
  tx?: TransactionContext
): Promise<Map<number, number>> {
  const owners = new Map<number, number>();
  for (let i = 0; i < localizationIds.length; i += ID_CHUNK_SIZE) {
    const chunk = localizationIds.slice(i, i + ID_CHUNK_SIZE);
    const actors = await db.select<Actor>(TABLE_ACTORS, query<Actor>().where('localized_name').in(chunk).build(), tx);
    for (const actor of actors) owners.set(actor.localized_name, actor.id);
  }
  return owners;
}

/** Each tag_category_N column in `rows` must hold null or a tag value of category N. */
export async function validateTagAssignments(
  valueTable: TableRef,
  rows: object[],
  tx?: TransactionContext
): Promise<void> {
  const ids = rows.flatMap((r) => getTagValueIds(r));
  if (ids.length === 0) return;
  const values = await selectByIds<BaseTagValue>(valueTable, ids, tx);
  for (const row of rows) checkTagAssignments(row, values);
}

// ============================================================================
// Creates
// ============================================================================

/** Subject rules for localizations being created or updated (rows hold the final subject state). */
export async function validateLocalizationSubjects(
  rows: Array<Partial<Pick<Localization, 'subject_actor' | 'subject_gender'>>>,
  tx?: TransactionContext
): Promise<void> {
  const actorIds = rows.map((r) => r.subject_actor).filter((id): id is number => id !== null && id !== undefined);
  const actors = await selectByIds<Actor>(TABLE_ACTORS, actorIds, tx);
  for (const row of rows) {
    checkLocalizationSubject(row, row.subject_actor == null || actors.has(row.subject_actor));
  }
}

interface PropertyRow {
  parent: number;
  template: number;
  is_reference: boolean;
  reference_value: number | null;
}

/** Template and reference rules for node/conversation properties (rows hold the final state). */
export async function validatePropertyAssignments(
  entityTable: TableRef,
  rows: PropertyRow[],
  tx?: TransactionContext
): Promise<void> {
  const templates = await selectByIds<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, rows.map((r) => r.template), tx);
  const values = await selectByIds<PropertyValue>(
    TABLE_PROPERTY_VALUES,
    rows.map((r) => (r.is_reference ? r.reference_value : null)),
    tx
  );
  for (const row of rows) {
    checkPropertyAssignment(
      row,
      templates.get(row.template) ?? null,
      entityTable.id,
      row.reference_value == null ? null : (values.get(row.reference_value) ?? null)
    );
  }
}

/** Rules for predefined property values (rows hold the final state). */
export async function validatePropertyValues(
  rows: Array<
    Partial<Pick<PropertyValue, 'value_string' | 'value_integer' | 'value_decimal' | 'value_boolean'>> & {
      template_id: number;
    }
  >,
  tx?: TransactionContext
): Promise<void> {
  const templates = await selectByIds<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, rows.map((r) => r.template_id), tx);
  for (const row of rows) checkPropertyValue(row, templates.get(row.template_id) ?? null);
}

// ============================================================================
// Updates
// ============================================================================

/**
 * Validate updates to rows of any table. Tables without rules pass through.
 * `updates` may be full rows or partials; each must carry its id.
 */
export async function validateRowUpdates<T extends Row>(
  table: TableRef,
  updates: RowUpdate<T>[],
  tx?: TransactionContext,
  /** Current rows already loaded by the caller (avoids loading them again) */
  preloaded?: ReadonlyMap<number, Row>,
  /** restoring: undo is putting back stored values; format rules are skipped */
  mode: RuleMode = {}
): Promise<void> {
  if (updates.length === 0) return;

  switch (table.id) {
    case TABLE_NODES.id: {
      for (const { current, next } of await loadCurrent<Node>(table, updates as RowUpdate<Node>[], tx, preloaded)) {
        checkNodeUpdate(current, next, mode);
      }
      await validateReferences(TABLE_ACTORS, (updates as RowUpdate<Node>[]).map((u) => u.actor), 'Actor', tx);
      return;
    }

    case TABLE_EDGES.id: {
      for (const { current, next } of await loadCurrent<Edge>(table, updates as RowUpdate<Edge>[], tx, preloaded)) {
        checkEdgeUpdate(current, next, mode);
      }
      return;
    }

    case TABLE_CONVERSATIONS.id: {
      for (const { current, next } of await loadCurrent<Conversation>(table, updates as RowUpdate<Conversation>[], tx, preloaded)) {
        checkConversationUpdate(current, next);
      }
      await validateTagAssignments(TABLE_CONVERSATION_TAG_VALUES, updates, tx);
      return;
    }

    case TABLE_LOCALES.id: {
      const pairs = await loadCurrent<Locale>(table, updates as RowUpdate<Locale>[], tx, preloaded);
      // Check uniqueness against the final state, so swapping two names in one batch works
      const all = await db.select<Locale>(TABLE_LOCALES, query<Locale>().build(), tx);
      const nextById = new Map(pairs.map((p) => [p.next.id, p.next]));
      const finalLocales = all.map((l) => ({ ...l, ...(nextById.get(l.id) ?? {}) }));
      for (const { current, next } of pairs) checkLocaleUpdate(current, next, finalLocales, mode);
      return;
    }

    case TABLE_LOCALIZATIONS.id: {
      const guarded = (updates as RowUpdate<Localization>[]).filter(touchesGuardedLocalizationColumn);
      if (guarded.length === 0) return;
      const pairs = await loadCurrent<Localization>(table, guarded, tx, preloaded);
      const owners = await loadActorNameOwners(pairs.map((p) => p.current.id), tx);
      for (const { current, next } of pairs) {
        checkLocalizationUpdate(current, next, owners.get(current.id) ?? null);
      }
      const subjectChanges = pairs
        .filter(({ next }) => 'subject_actor' in next || 'subject_gender' in next)
        .map(({ current, next }) => ({ ...current, ...next }));
      await validateLocalizationSubjects(subjectChanges, tx);
      await validateTagAssignments(TABLE_LOCALIZATION_TAG_VALUES, guarded, tx);
      // Only references being changed (older rows may point at conversations deleted
      // before foreign keys were enforced; that should not block unrelated edits)
      const changedParents = pairs
        .filter(({ current, next }) => 'parent' in next && !sameColumnValue(current.parent, next.parent))
        .map(({ next }) => next.parent);
      await validateReferences(TABLE_CONVERSATIONS, changedParents, 'Conversation', tx);
      return;
    }

    case TABLE_ACTORS.id: {
      for (const { current, next } of await loadCurrent<Actor>(table, updates as RowUpdate<Actor>[], tx, preloaded)) {
        checkActorUpdate(current, next, mode);
      }
      return;
    }

    case TABLE_NODE_PROPERTIES.id:
    case TABLE_CONVERSATION_PROPERTIES.id: {
      const entityTable = table.id === TABLE_NODE_PROPERTIES.id ? TABLE_NODES : TABLE_CONVERSATIONS;
      const pairs = await loadCurrent<Row & PropertyRow>(table, updates as RowUpdate<Row & PropertyRow>[], tx, preloaded);
      for (const { current, next } of pairs) checkPropertyUpdate(current, next);
      await validatePropertyAssignments(entityTable, pairs.map(({ current, next }) => ({ ...current, ...next })), tx);
      return;
    }

    case TABLE_PROPERTY_VALUES.id: {
      const pairs = await loadCurrent<PropertyValue>(table, updates as RowUpdate<PropertyValue>[], tx, preloaded);
      for (const { current, next } of pairs) checkPropertyValueUpdate(current, next);
      if (!mode.restoring) {
        await validatePropertyValues(pairs.map(({ current, next }) => ({ ...current, ...next })), tx);
      }
      return;
    }

    case TABLE_PROPERTY_TEMPLATES.id: {
      for (const { current, next } of await loadCurrent<PropertyTemplate>(table, updates as RowUpdate<PropertyTemplate>[], tx, preloaded)) {
        checkPropertyTemplateUpdate(current, next, mode);
        if (next.type !== undefined && next.type !== current.type) {
          await validatePropertyTemplateUnused(current, tx);
        }
      }
      return;
    }

    case TABLE_CONVERSATION_TAG_VALUES.id:
    case TABLE_LOCALIZATION_TAG_VALUES.id: {
      for (const { current, next } of await loadCurrent<BaseTagValue>(table, updates as RowUpdate<BaseTagValue>[], tx, preloaded)) {
        checkTagValueUpdate(current, next, mode);
      }
      return;
    }

    case TABLE_CONVERSATION_TAG_CATEGORIES.id:
    case TABLE_LOCALIZATION_TAG_CATEGORIES.id: {
      await loadCurrent<Row>(table, updates, tx, preloaded);
      for (const next of updates) checkTagCategoryUpdate(next, mode);
      return;
    }

    case TABLE_CODE_TEMPLATE.id:
      throw new DataRuleError('Change the code template with setCodeTemplate (it checks existing code)');
    case TABLE_CODE_OUTPUT_FOLDER.id:
      throw new DataRuleError('Change the code folder with setCodeOutputFolder (it moves existing code files)');
    case TABLE_SNAPSHOT_OUTPUT_PATH.id:
      throw new DataRuleError('Change the snapshot path with setSnapshotOutputPath (it checks the path)');
    case TABLE_VERSION.id:
      throw new DataRuleError('The schema version is managed by migrations');

    case TABLE_LOCALE_PRINCIPAL.id:
      await validateReferences(TABLE_LOCALES, updates.map((u) => (u as { principal?: number }).principal), 'Locale', tx);
      return;

    case TABLE_ACTOR_PRINCIPAL.id:
      await validateReferences(TABLE_ACTORS, updates.map((u) => (u as { principal?: number }).principal), 'Actor', tx);
      return;

    default:
      // Closed by default: a table only takes generic updates once it has a case above
      throw new DataRuleError(`${table.name} rows cannot be updated directly`);
  }
}

// ============================================================================
// Restores (undo of a delete, redo of a create)
// ============================================================================

/** Restored nodes, edges and pasted content can only go back into a live conversation. */
export async function validateConversationsWritable(
  conversationIds: Iterable<number>,
  tx?: TransactionContext
): Promise<void> {
  const ids = [...new Set(conversationIds)];
  const conversations = await selectByIds<Conversation>(TABLE_CONVERSATIONS, ids, tx);
  for (const id of ids) checkConversationWritable(conversations.get(id) ?? null, id);
}

/**
 * Restored localizations keep their subject and tags, which may have been deleted since
 * (actor and tag deletes are not undoable). Refuse the restore rather than leave dangling ids.
 */
export async function validateRestoredLocalizations(
  rows: Localization[],
  tx?: TransactionContext
): Promise<void> {
  await validateLocalizationSubjects(rows, tx);
  await validateTagAssignments(TABLE_LOCALIZATION_TAG_VALUES, rows, tx);
}

// ============================================================================
// References
// ============================================================================
//
// Every reference a write introduces is checked here, so the error says what is wrong.
// (Foreign keys are also enforced on both databases, but older SQLite databases may
// already hold rows that point at missing data.)

/** Throw unless every id exists in `table` (or in `alsoValid`, rows written in the same batch). */
export async function validateReferences(
  table: TableRef,
  ids: Iterable<number | null | undefined>,
  label: string,
  tx?: TransactionContext,
  alsoValid: ReadonlySet<number> = new Set()
): Promise<void> {
  const wanted = [...new Set([...ids].filter((id): id is number => id !== null && id !== undefined))]
    .filter((id) => !alsoValid.has(id));
  if (wanted.length === 0) return;
  const found = await selectByIds<Row>(table, wanted, tx);
  const missing = wanted.find((id) => !found.has(id));
  if (missing !== undefined) throw new DataRuleError(`${label} ${missing} not found`);
}

export interface RestoreSet {
  localizations?: Localization[];
  nodes?: Node[];
  edges?: Edge[];
  nodeProperties?: Array<Row & PropertyRow>;
  conversationProperties?: Array<Row & PropertyRow>;
}

/**
 * Check rows about to be re-inserted by undo (of a delete) or redo (of a create).
 * Anything they point to may have been deleted since, including by actions that are
 * not undoable (deleting an actor, tag, property or predefined value).
 */
export async function validateRestore(set: RestoreSet, tx?: TransactionContext): Promise<void> {
  const localizations = set.localizations ?? [];
  const nodes = set.nodes ?? [];
  const edges = set.edges ?? [];

  const restoredNodeIds = new Set(nodes.map((n) => n.id));
  const restoredLocalizationIds = new Set(localizations.map((l) => l.id));

  // Graph content only goes back into live conversations
  await validateConversationsWritable([...nodes.map((n) => n.parent), ...edges.map((e) => e.parent)], tx);

  if (localizations.length > 0) {
    await validateReferences(TABLE_CONVERSATIONS, localizations.map((l) => l.parent), 'Conversation', tx);
    await bringUpToDate(TABLE_LOCALIZATIONS, localizations, tx);
    await validateRestoredLocalizations(localizations, tx);
  }

  if (nodes.length > 0) {
    // Deleting an actor moves its nodes to the default actor
    const actors = await selectByIds<Actor>(TABLE_ACTORS, nodes.map((n) => n.actor), tx);
    for (const node of nodes) {
      if (!actors.has(node.actor)) node.actor = DB_DEFAULT_ACTOR_ID;
    }
    await validateReferences(
      TABLE_LOCALIZATIONS,
      nodes.flatMap((n) => [n.voice_text, n.ui_response_text]),
      'Localization',
      tx,
      restoredLocalizationIds
    );
  }

  if (edges.length > 0) {
    // Deleting a node deletes its edges
    const stored = await selectByIds<Node>(TABLE_NODES, edges.flatMap((e) => [e.source, e.target]), tx);
    const exists = (id: number) => restoredNodeIds.has(id) || stored.has(id);
    removeWhere(edges, (e) => !exists(e.source) || !exists(e.target));

    // Only valid edges come back: one that breaks the structure rules (same conversation,
    // no self-loop, not into root) is dropped rather than refusing the whole undo, since
    // older databases may hold such edges. An older edge's priority may predate the range
    // rule, so only structure is checked.
    const restoredNodes = new Map(nodes.map((n) => [n.id, n]));
    const endpoint = (id: number) => restoredNodes.get(id) ?? stored.get(id) ?? null;
    removeWhere(edges, (edge) => {
      try {
        checkEdgeCreate({ parent: edge.parent, source: edge.source, target: edge.target }, {
          conversation: { id: edge.parent, is_deleted: false } as Conversation,
          source: endpoint(edge.source),
          target: endpoint(edge.target),
        });
        return false;
      } catch (error) {
        if (error instanceof DataRuleError) return true;
        throw error;
      }
    });
  }

  for (const [entityTable, properties] of [
    [TABLE_NODES, set.nodeProperties ?? []],
    [TABLE_CONVERSATIONS, set.conversationProperties ?? []],
  ] as const) {
    if (properties.length === 0) continue;
    const parents = await selectByIds<Row>(entityTable, properties.map((p) => p.parent), tx);
    const templates = await selectByIds<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, properties.map((p) => p.template), tx);
    const values = await selectByIds<PropertyValue>(TABLE_PROPERTY_VALUES, properties.map((p) => p.reference_value), tx);
    const parentExists = (id: number) =>
      parents.has(id) || (entityTable === TABLE_NODES && restoredNodeIds.has(id));

    // Deleting the owner or the property template deletes the property
    removeWhere(properties, (p) => !parentExists(p.parent) || !templates.has(p.template));
    for (const property of properties) {
      // Deleting a predefined value leaves the reference empty (ON DELETE SET NULL)
      const ref = property.reference_value;
      if (ref !== null && ref !== undefined) {
        const value = values.get(ref);
        if (!value || value.template_id !== property.template) property.reference_value = null;
      }
      // The template must be for this kind of item, and a custom value has no reference
      const ref2 = property.reference_value;
      checkPropertyAssignment(
        property,
        templates.get(property.template) ?? null,
        entityTable.id,
        ref2 === null || ref2 === undefined ? null : (values.get(ref2) ?? null)
      );
    }
  }
}

/** Remove matching items from an array in place. */
function removeWhere<T>(items: T[], predicate: (item: T) => boolean): void {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) items.splice(i, 1);
  }
}

/**
 * A localization a node, actor or locale points at cannot be deleted on its own: on
 * PostgreSQL (and SQLite with foreign keys on) the delete would cascade to its owner.
 */
export async function validateLocalizationsUnreferenced(ids: number[], tx?: TransactionContext): Promise<void> {
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + ID_CHUNK_SIZE);
    const nodes = await db.select<Node>(
      TABLE_NODES,
      query<Node>().where('voice_text').in(chunk).or('ui_response_text').in(chunk).build(),
      tx
    );
    if (nodes.length > 0) throw new DataRuleError(`Localization is the text of node ${nodes[0].id}`);
    const actors = await db.select<Actor>(TABLE_ACTORS, query<Actor>().where('localized_name').in(chunk).build(), tx);
    if (actors.length > 0) throw new DataRuleError(`Localization is the name of actor "${actors[0].name}"`);
    const locales = await db.select<Locale>(TABLE_LOCALES, query<Locale>().where('localized_name').in(chunk).build(), tx);
    if (locales.length > 0) throw new DataRuleError(`Localization is the name of locale "${locales[0].name}"`);
  }
}

/**
 * A property's type picks which value column its values live in, so it can only change
 * while nothing stores a value for it.
 */
export async function getPropertyTypeLockReason(
  template: Pick<PropertyTemplate, 'id' | 'name'>,
  tx?: TransactionContext
): Promise<string | null> {
  const uses: Array<[TableRef, string, string]> = [
    [TABLE_PROPERTY_VALUES, 'template_id', 'predefined values'],
    [TABLE_NODE_PROPERTIES, 'template', 'nodes'],
    [TABLE_CONVERSATION_PROPERTIES, 'template', 'conversations'],
  ];
  for (const [table, column, label] of uses) {
    const rows = await db.select<Row>(table, query<Row>().where(column as keyof Row).eq(template.id).limit(1).build(), tx);
    if (rows.length > 0) {
      return `Cannot change the type of property "${template.name}" while it is used by ${label}. Remove those first.`;
    }
  }
  return null;
}

async function validatePropertyTemplateUnused(template: PropertyTemplate, tx?: TransactionContext): Promise<void> {
  const reason = await getPropertyTypeLockReason(template, tx);
  if (reason) throw new DataRuleError(reason);
}

// ============================================================================
// Bringing old rows up to date
// ============================================================================

/**
 * Make rows captured earlier (for undo/redo) fit the current data, the way the deletes
 * since would have changed them had the rows existed:
 * - columns of deleted tag categories and locales are dropped (their columns are gone)
 * - assignments to deleted tag values are cleared (deleting a tag value clears them)
 * - a deleted subject actor is cleared (deleting an actor clears it)
 *
 * Mutates and returns `rows`. Applies to localizations and conversations; other tables
 * are returned unchanged.
 *
 * @param extraLocaleIds - Locales being restored in the same step (their columns exist)
 */
export async function bringUpToDate<R extends object>(
  table: TableRef,
  rows: R[],
  tx?: TransactionContext,
  /** Locales and actors restored in the same step (they exist by the time the rows are written) */
  restoredWith: { localeIds?: number[]; actorIds?: number[] } = {}
): Promise<R[]> {
  const extraLocaleIds = restoredWith.localeIds ?? [];
  const extraActorIds = new Set(restoredWith.actorIds ?? []);
  if (rows.length === 0) return rows;
  let categoryTable: TableRef;
  let valueTable: TableRef;
  if (table.id === TABLE_LOCALIZATIONS.id) {
    categoryTable = TABLE_LOCALIZATION_TAG_CATEGORIES;
    valueTable = TABLE_LOCALIZATION_TAG_VALUES;
  } else if (table.id === TABLE_CONVERSATIONS.id) {
    categoryTable = TABLE_CONVERSATION_TAG_CATEGORIES;
    valueTable = TABLE_CONVERSATION_TAG_VALUES;
  } else {
    return rows;
  }

  const isLocalizations = table.id === TABLE_LOCALIZATIONS.id;
  const categoryIds = new Set(
    (await db.select<Row>(categoryTable, query<Row>().build(), tx)).map((c) => c.id)
  );
  const localeIds = new Set(
    isLocalizations
      ? [...(await db.select<Locale>(TABLE_LOCALES, query<Locale>().build(), tx)).map((l) => l.id), ...extraLocaleIds]
      : []
  );
  const tagValues = await selectByIds<BaseTagValue>(valueTable, rows.flatMap((r) => getTagValueIds(r)), tx);
  const actors = isLocalizations
    ? await selectByIds<Actor>(TABLE_ACTORS, rows.map((r) => (r as { subject_actor?: number | null }).subject_actor), tx)
    : new Map<number, Actor>();

  for (const row of rows) {
    const record = row as Record<string, unknown>;
    for (const [column, value] of Object.entries(record)) {
      if (isTagCategoryColumn(column)) {
        const categoryId = tagCategoryColumnToId(column);
        if (categoryId === null || !categoryIds.has(categoryId)) {
          delete record[column];
        } else if (value !== null && value !== undefined) {
          const tagValue = tagValues.get(Number(value));
          if (!tagValue || tagValue.category_id !== categoryId) record[column] = null;
        }
      } else if (isLocalizations && isLocaleFormColumn(column)) {
        const parsed = parseLocaleFormColumn(column);
        if (!parsed || !localeIds.has(parsed.localeId)) delete record[column];
      }
    }
    if (isLocalizations) {
      const subject = record.subject_actor as number | null | undefined;
      if (subject !== null && subject !== undefined && !actors.has(subject) && !extraActorIds.has(subject)) {
        record.subject_actor = null;
      }
    }
  }
  return rows;
}

/**
 * validateRestore for a single row. Restoring that row alone makes no sense if it was
 * dropped (what it belonged to was deleted since), so refuse with a clear message.
 */
export async function validateRestoreOne<K extends keyof RestoreSet>(
  kind: K,
  row: NonNullable<RestoreSet[K]>[number],
  label: string,
  tx?: TransactionContext
): Promise<void> {
  const rows = [row] as NonNullable<RestoreSet[K]>;
  await validateRestore({ [kind]: rows } as RestoreSet, tx);
  if (rows.length === 0) {
    throw new DataRuleError(`This ${label} can no longer be restored: what it belonged to was deleted`);
  }
}
