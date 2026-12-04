/**
 * Write tools for actors, locales and text (localizations).
 * Definitions: MCP_TOOL_DEFINITIONS in @gamescript/shared. Every change goes through crud.
 */

import {
  ACTOR_GENDERS,
  DB_DEFAULT_LOCALE_ID,
  GENDER_CATEGORIES,
  localeIdToColumns,
  PLURAL_CATEGORIES,
  type Actor,
  type Localization,
} from '@gamescript/shared';
import { actors, locales, localizations } from '$lib/crud';
import { findLocaleByCode, requireActor, requireLocale, requireLocalization } from '../lookups.js';
import {
  itemError,
  McpInputError,
  optionalBoolean,
  optionalEnum,
  optionalInt,
  optionalNullableInt,
  optionalNullableString,
  optionalString,
  requireConfirmation,
  requireInt,
  requireObjectArray,
  requireString,
} from '../registry.js';

const IMPORT_MODES = ['update', 'upsert'] as const;

// ============================================================================
// Actors
// ============================================================================

export async function createActor(args: Record<string, unknown>): Promise<unknown> {
  const { actor, localizedNameId } = await actors.create({
    name: optionalString(args, 'name'),
    color: optionalString(args, 'color'),
    grammatical_gender: optionalEnum(args, 'gender', ACTOR_GENDERS),
    notes: optionalNullableString(args, 'notes'),
  });
  return { actorId: actor.id, name: actor.name, color: actor.color, localizedNameTextId: localizedNameId };
}

export async function updateActor(args: Record<string, unknown>): Promise<unknown> {
  const stored = await requireActor(requireInt(args, 'actorId'));
  const next: Actor = { ...stored };
  const name = optionalString(args, 'name');
  const color = optionalString(args, 'color');
  const gender = optionalEnum(args, 'gender', ACTOR_GENDERS);
  const notes = optionalNullableString(args, 'notes');
  if (name !== undefined) next.name = name;
  if (color !== undefined) next.color = color;
  if (gender !== undefined) next.grammatical_gender = gender;
  if (notes !== undefined) next.notes = notes;
  const updated = await actors.updateOne(stored, next);
  return { actorId: updated.id, name: updated.name, color: updated.color, gender: updated.grammatical_gender };
}

export async function deleteActor(args: Record<string, unknown>): Promise<unknown> {
  const actorId = requireInt(args, 'actorId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "actor")');
  await requireActor(actorId);
  await actors.remove(actorId, confirmed);
  return { actorId, deleted: true };
}

// ============================================================================
// Locales
// ============================================================================

export async function createLocale(args: Record<string, unknown>): Promise<unknown> {
  const { locale, localizedNameId } = await locales.create(requireString(args, 'code'));
  return { localeId: locale.id, code: locale.name, localizedNameTextId: localizedNameId };
}

export async function renameLocale(args: Record<string, unknown>): Promise<unknown> {
  const stored = await requireLocale(requireInt(args, 'localeId'));
  const updated = await locales.updateOne(stored, { ...stored, name: requireString(args, 'code') });
  return { localeId: updated.id, code: updated.name };
}

export async function deleteLocale(args: Record<string, unknown>): Promise<unknown> {
  const localeId = requireInt(args, 'localeId');
  await requireLocale(localeId);
  await locales.remove(localeId);
  return { localeId, deleted: true };
}

// ============================================================================
// Text
// ============================================================================

export async function createText(args: Record<string, unknown>): Promise<unknown> {
  const text = optionalString(args, 'text');
  const localization = await localizations.create({
    parent: optionalInt(args, 'conversationId') ?? null,
    name: optionalString(args, 'name'),
    subject_actor: optionalInt(args, 'subjectActorId'),
    subject_gender: optionalEnum(args, 'subjectGender', GENDER_CATEGORIES),
    is_templated: optionalBoolean(args, 'templated'),
  });
  if (text !== undefined) {
    const column = localeIdToColumns(DB_DEFAULT_LOCALE_ID).default;
    await localizations.updateCells(
      [{ id: localization.id, columnId: column, oldValue: localization[column] ?? null, newValue: text }],
      'Set text'
    );
  }
  return { textId: localization.id };
}

export async function updateText(args: Record<string, unknown>): Promise<unknown> {
  const stored = await requireLocalization(requireInt(args, 'textId'));
  const next: Localization = { ...stored };
  const name = optionalString(args, 'name');
  const conversationId = optionalNullableInt(args, 'conversationId');
  const subjectActor = optionalNullableInt(args, 'subjectActorId');
  const subjectGender = args.subjectGender === null ? null : optionalEnum(args, 'subjectGender', GENDER_CATEGORIES);
  const templated = optionalBoolean(args, 'templated');
  if (name !== undefined) next.name = name;
  if (conversationId !== undefined) next.parent = conversationId;
  if (subjectActor !== undefined) next.subject_actor = subjectActor;
  if (subjectGender !== undefined) next.subject_gender = subjectGender;
  if (templated !== undefined) next.is_templated = templated;
  const updated = await localizations.updateOne(stored, next);
  return {
    textId: updated.id,
    name: updated.name,
    conversationId: updated.parent ?? null,
    subjectActorId: updated.subject_actor ?? null,
    subjectGender: updated.subject_gender ?? null,
    templated: Boolean(updated.is_templated),
  };
}

export async function setText(args: Record<string, unknown>): Promise<unknown> {
  const items = requireObjectArray(args, 'changes');
  if (items.length === 0) throw new McpInputError('"changes" is empty');

  const parsed: Array<{ id: number; column: string; text: string | null }> = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      const code = optionalString(item, 'locale');
      const localeId = code === undefined ? DB_DEFAULT_LOCALE_ID : (await findLocaleByCode(code)).id;
      const plural = optionalEnum(item, 'plural', PLURAL_CATEGORIES) ?? 'other';
      const gender = optionalEnum(item, 'gender', GENDER_CATEGORIES) ?? 'other';
      if (!('text' in item)) throw new McpInputError('"text" is required (null clears it)');
      const text = optionalNullableString(item, 'text') ?? null;
      parsed.push({ id: requireInt(item, 'textId'), column: localeIdToColumns(localeId).form(plural, gender), text });
    } catch (error) {
      throw itemError('changes', i, error);
    }
  }

  const stored = await localizations.getByIdsChunked(parsed.map((p) => p.id));
  const missing = parsed.find((p) => !stored.has(p.id));
  if (missing) throw new McpInputError(`Text ${missing.id} not found`);

  await localizations.updateCells(
    parsed.map((p) => ({
      id: p.id,
      columnId: p.column,
      oldValue: (stored.get(p.id) as Record<string, unknown>)[p.column] ?? null,
      newValue: p.text,
    })),
    parsed.length === 1 ? 'Set text' : `Set ${parsed.length} texts`
  );
  return { updated: parsed.length };
}

export async function deleteText(args: Record<string, unknown>): Promise<unknown> {
  const textId = requireInt(args, 'textId');
  await requireLocalization(textId);
  await localizations.remove(textId);
  return { textId, deleted: true };
}

// ============================================================================
// Import (cannot be undone)
// ============================================================================

type ImportRow = { id: number; data: Partial<Localization> };

/** Read import_texts / get_import_impact arguments into importBatch rows. */
async function readImport(args: Record<string, unknown>): Promise<{ rows: ImportRow[]; mode: 'update' | 'upsert' }> {
  const mode = optionalEnum(args, 'mode', IMPORT_MODES) ?? 'update';
  const items = requireObjectArray(args, 'rows');
  if (items.length === 0) throw new McpInputError('"rows" is empty');
  const localeIds = new Map<string, number>();
  const rows: ImportRow[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      const id = requireInt(item, 'textId');
      if (seen.has(id)) throw new McpInputError(`Text ${id} is listed twice`);
      seen.add(id);
      const data: Record<string, unknown> = {};
      const name = optionalString(item, 'name');
      const parent = optionalNullableInt(item, 'conversationId');
      if (name !== undefined) data.name = name;
      if (parent !== undefined) data.parent = parent;
      for (const [j, value] of requireObjectArray(item, 'text').entries()) {
        try {
          const code = optionalString(value, 'locale');
          let localeId = DB_DEFAULT_LOCALE_ID;
          if (code !== undefined) {
            const key = code.trim().toLowerCase();
            if (!localeIds.has(key)) localeIds.set(key, (await findLocaleByCode(code)).id);
            localeId = localeIds.get(key)!;
          }
          const plural = optionalEnum(value, 'plural', PLURAL_CATEGORIES) ?? 'other';
          const gender = optionalEnum(value, 'gender', GENDER_CATEGORIES) ?? 'other';
          if (!('text' in value)) throw new McpInputError('"text" is required (null clears it)');
          data[localeIdToColumns(localeId).form(plural, gender)] = optionalNullableString(value, 'text') ?? null;
        } catch (error) {
          throw itemError('text', j, error);
        }
      }
      rows.push({ id, data: data as Partial<Localization> });
    } catch (error) {
      throw itemError('rows', i, error);
    }
  }
  return { rows, mode };
}

/** What an import would do: rows updated/inserted/skipped and existing values replaced. */
async function importImpact(rows: ImportRow[], mode: 'update' | 'upsert') {
  const existing = await localizations.getByIdsChunked(rows.map((r) => r.id));
  let updated = 0;
  let inserted = 0;
  let skipped = 0;
  let valuesReplaced = 0;
  for (const { id, data } of rows) {
    const current = existing.get(id) as Record<string, unknown> | undefined;
    if (!current) {
      if (mode === 'upsert') inserted++;
      else skipped++;
      continue;
    }
    updated++;
    for (const [column, value] of Object.entries(data)) {
      const old = current[column];
      if (old !== null && old !== undefined && old !== '' && old !== value) valuesReplaced++;
    }
  }
  return { updated, inserted, skipped, valuesReplaced };
}

export async function getImportImpact(args: Record<string, unknown>): Promise<unknown> {
  const { rows, mode } = await readImport(args);
  return {
    mode,
    ...(await importImpact(rows, mode)),
    note: 'The import replaces these values in one step. Cannot be undone.',
  };
}

export async function importTexts(args: Record<string, unknown>): Promise<unknown> {
  const { rows, mode } = await readImport(args);
  const confirmed = requireConfirmation(args, 'get_import_impact (with the same rows and mode)');
  const result = await localizations.importBatch(rows, mode, confirmed);
  return { mode, ...result };
}
