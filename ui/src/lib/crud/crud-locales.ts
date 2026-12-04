import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  localeIdToColumns,
  type Locale,
  type LocalePrincipal,
  type Localization,
  type TransactionContext,
  TABLE_LOCALIZATIONS,
  TABLE_LOCALES,
  TABLE_LOCALE_PRINCIPAL,
  DB_DEFAULT_LOCALE_ID,
  checkLocaleDeletable,
  DataRuleError,
  checkLocaleName,
} from '@gamescript/shared';
import { bringUpToDate, selectByIds } from './crud-rules.js';
import { updateRowsTracked } from './crud-common.js';

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<Locale[]> {
  return db.select<Locale>(TABLE_LOCALES, query<Locale>().build());
}

export async function getById(id: number): Promise<Locale | null> {
  return db.selectById<Locale>(TABLE_LOCALES, id);
}

// ============================================================================
// Types
// ============================================================================

export interface CreateLocaleResult {
  locale: Locale;
  localizedNameId: number;
}

// ============================================================================
// Create
// ============================================================================

export async function create(code: string): Promise<CreateLocaleResult> {
  const name = code.trim();
  checkLocaleName(name, await getAll(), null);
  let locale: Locale | undefined;
  let localization: Localization | undefined;

  await db.transaction(async (tx) => {
    // 1. Create localization for the locale's localized name
    localization = await db.insert<Localization>(
      TABLE_LOCALIZATIONS,
      {
        parent: null as any,
        name: null as any,
        is_system_created: true,
      },
      tx
    );

    // 2. Create the locale
    locale = await db.insert<Locale>(
      TABLE_LOCALES,
      {
        name,
        localized_name: localization.id,
        is_system_created: false,
      },
      tx
    );

    // 3. Add all 24 locale form columns to localizations table
    const columns = localeIdToColumns(locale.id);
    for (const col of columns.all) {
      await db.addColumn(TABLE_LOCALIZATIONS, col, 'TEXT', tx);
    }
  });

  if (!locale || !localization) throw new Error('Failed to create locale');

  const capturedLocale = { ...locale };
  let capturedLocalization: Localization = { ...localization };
  const columns = localeIdToColumns(capturedLocale.id).all;
  // Text entered in the new locale before undo, so redo brings it back
  let capturedText: LocaleText = [];

  registerUndoable(
    new Undoable(
      `Create locale "${name}"`,
      async () => {
        const current = await db.selectById<Localization>(TABLE_LOCALIZATIONS, capturedLocalization.id);
        if (current) capturedLocalization = { ...current };
        capturedText = await deleteInternal(capturedLocale.id);
      },
      async () => {
        // The code may have been taken since
        checkLocaleCodeAvailable(capturedLocale.name, await getAll(), capturedLocale.id);
        await db.transaction(async (tx) => {
          // Columns first: the captured rows may include this locale's columns
          for (const col of columns) {
            await db.addColumn(TABLE_LOCALIZATIONS, col, 'TEXT', tx);
          }
          await bringUpToDate(TABLE_LOCALIZATIONS, [capturedLocalization], tx, { localeIds: [capturedLocale.id] });
          await db.insertWithId<Localization>(TABLE_LOCALIZATIONS, capturedLocalization, tx);
          await db.insertWithId<Locale>(TABLE_LOCALES, capturedLocale, tx);
          const existing = await selectByIds<Localization>(TABLE_LOCALIZATIONS, capturedText.map((r) => r.id), tx);
          const rows = capturedText.filter((r) => existing.has(r.id) && r.id !== capturedLocalization.id);
          if (rows.length > 0) await db.updateRows<Localization>(TABLE_LOCALIZATIONS, rows as Localization[], tx);
        });
      }
    )
  );

  return { locale, localizedNameId: localization.id };
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldLocales: Locale[], newLocales: Locale[]): Promise<Locale[]> {
  return updateRowsTracked<Locale>(TABLE_LOCALES, oldLocales, newLocales, oldLocales.length > 1 ? 'Update locales' : 'Update locale');
}

export async function updateOne(oldLocale: Locale, newLocale: Locale): Promise<Locale> {
  const results = await updateMany([oldLocale], [newLocale]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(localeId: number): Promise<void> {
  const locale = await db.selectById<Locale>(TABLE_LOCALES, localeId);

  // Check if this is the principal locale
  const principals = await db.select<LocalePrincipal>(
    TABLE_LOCALE_PRINCIPAL,
    query<LocalePrincipal>().build()
  );
  const principalId = principals.length > 0 ? principals[0].principal : null;
  checkLocaleDeletable(locale, localeId, principalId);

  // Capture the locale's name localization and all text in this locale, for undo.
  // Deleting a locale drops its columns, so the text would otherwise be lost.
  const columns = localeIdToColumns(localeId).all;
  const localization = locale.localized_name
    ? await db.selectById<Localization>(TABLE_LOCALIZATIONS, locale.localized_name)
    : null;
  let capturedText = await deleteInternal(localeId);

  const capturedLocale = { ...locale };
  const capturedLocalization = localization ? { ...localization } : null;

  registerUndoable(
    new Undoable(
      `Delete locale "${locale.name}"`,
      async () => {
        // The code may have been taken since
        checkLocaleCodeAvailable(capturedLocale.name, await getAll(), capturedLocale.id);
        await db.transaction(async (tx) => {
          // Columns first: the captured rows include this locale's columns
          for (const col of columns) {
            await db.addColumn(TABLE_LOCALIZATIONS, col, 'TEXT', tx);
          }
          if (capturedLocalization) {
            await bringUpToDate(TABLE_LOCALIZATIONS, [capturedLocalization], tx, { localeIds: [capturedLocale.id] });
            await db.insertWithId<Localization>(TABLE_LOCALIZATIONS, capturedLocalization, tx);
          }
          await db.insertWithId<Locale>(TABLE_LOCALES, capturedLocale, tx);
          // Put the text back (rows deleted since are skipped)
          const existing = await selectByIds<Localization>(TABLE_LOCALIZATIONS, capturedText.map((r) => r.id), tx);
          const rows = capturedText.filter((r) => existing.has(r.id) && r.id !== capturedLocalization?.id);
          if (rows.length > 0) await db.updateRows<Localization>(TABLE_LOCALIZATIONS, rows as Localization[], tx);
        });
      },
      async () => {
        capturedText = await deleteInternal(capturedLocale.id);
      }
    )
  );
}

type LocaleText = Array<Partial<Localization> & { id: number }>;

/** Every localization's stored text in the given locale columns, as partial rows. */
async function captureLocaleText(columns: readonly string[], tx: TransactionContext): Promise<LocaleText> {
  // Only rows with a value in one of these columns. Every stored value is kept, empty strings
  // included, so undo puts back exactly what was there.
  let filter = query<Localization>().where(columns[0] as keyof Localization).isNotNull();
  for (const col of columns.slice(1)) filter = filter.or(col as keyof Localization).isNotNull();
  const all = await db.select<Localization>(TABLE_LOCALIZATIONS, filter.build(), tx);
  const rows: Array<Partial<Localization> & { id: number }> = [];
  for (const loc of all) {
    const row: Record<string, unknown> = { id: loc.id };
    for (const col of columns) {
      const value = (loc as Record<string, unknown>)[col];
      if (value !== null && value !== undefined) row[col] = value;
    }
    if (Object.keys(row).length > 1) rows.push(row as Partial<Localization> & { id: number });
  }
  return rows;
}


// ============================================================================
// Internal
// ============================================================================

/** Deletes the locale and returns its text (captured in the same transaction), for undo. */
async function deleteInternal(localeId: number): Promise<LocaleText> {
  let text: LocaleText = [];
  await db.transaction(async (tx) => {
    const locale = await db.selectById<Locale>(TABLE_LOCALES, localeId, tx);
    if (!locale) throw new Error(`Locale ${localeId} not found`);

    // Reset principal if this is the principal locale
    const principals = await db.select<LocalePrincipal>(
      TABLE_LOCALE_PRINCIPAL,
      query<LocalePrincipal>().build(),
      tx
    );
    if (principals.length > 0 && principals[0].principal === localeId) {
      await db.updatePartial<LocalePrincipal>(
        TABLE_LOCALE_PRINCIPAL,
        principals[0].id,
        { principal: DB_DEFAULT_LOCALE_ID },
        tx
      );
    }

    // Capture the text before its columns go, then drop all 24 locale form columns
    const columns = localeIdToColumns(localeId);
    text = await captureLocaleText(columns.all, tx);
    for (const col of columns.all) {
      await db.dropColumn(TABLE_LOCALIZATIONS, col, tx);
    }

    // Delete locale
    await db.delete(TABLE_LOCALES, localeId, tx);

    // Delete localized name
    if (locale.localized_name) {
      await db.delete(TABLE_LOCALIZATIONS, locale.localized_name, tx);
    }
  });
  return text;
}

/** A locale code not yet in use, to pre-fill a "new locale" form ("New Locale", "New Locale 2", ...). */
export async function suggestNewName(base = 'New Locale'): Promise<string> {
  const taken = new Set((await getAll()).map((l) => l.name.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base} ${n}`.toLowerCase())) n++;
  return `${base} ${n}`;
}

/**
 * Undo/redo restores a locale's own earlier code, which may predate the format rules,
 * so only check that no other locale has taken it since.
 */
function checkLocaleCodeAvailable(code: string, existing: Locale[], selfId: number): void {
  const key = code.trim().toLowerCase();
  if (existing.some((l) => l.id !== selfId && l.name.trim().toLowerCase() === key)) {
    throw new DataRuleError(`Locale "${code.trim()}" already exists`);
  }
}
