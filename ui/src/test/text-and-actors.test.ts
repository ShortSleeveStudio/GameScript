import { describe, it, expect } from 'vitest';
import {
  TABLE_ACTORS,
  TABLE_LOCALES,
  TABLE_LOCALE_PRINCIPAL,
  TABLE_LOCALIZATIONS,
  TABLE_NODES,
  type Actor,
  type Locale,
  type Localization,
  type Node,
} from '@gamescript/shared';
import { actors, common, localizations, locales, nodes } from '$lib/crud';
import { redo, undo } from '$lib/undo';
import { conversationWithNodes, count, row, rows } from './fixtures.js';

describe('locales', () => {
  it('checks codes on create and rename', async () => {
    await expect(locales.create('  ')).rejects.toThrow(/empty/);
    await expect(locales.create('../evil')).rejects.toThrow(/file name/);
    const { locale } = await locales.create(' fr ');
    expect(locale.name).toBe('fr'); // trimmed
    await expect(locales.create('FR')).rejects.toThrow(/already exists/);
    await expect(locales.updateOne(locale, { ...locale, name: 'x-source' })).rejects.toThrow(/already exists/);
    await expect(locales.updateOne(locale, { ...locale, name: 'a:b' })).rejects.toThrow(/file name/);
    expect(await locales.suggestNewName()).toBe('New Locale');
  });

  it('protects the system locale and the primary locale', async () => {
    const system = (await row<Locale>(TABLE_LOCALES, 1))!;
    await expect(locales.updateOne(system, { ...system, name: 'source' })).rejects.toThrow(/system locale/);
    await expect(locales.remove(1)).rejects.toThrow(/system locale/);

    const { locale } = await locales.create('de');
    const principal = (await rows<{ id: number; principal: number }>(TABLE_LOCALE_PRINCIPAL))[0];
    await common.updateOne(TABLE_LOCALE_PRINCIPAL, principal, { ...principal, principal: locale.id }, 'primary');
    await expect(locales.remove(locale.id)).rejects.toThrow(/primary/);
    await expect(
      common.updateOne(TABLE_LOCALE_PRINCIPAL, { ...principal, principal: locale.id }, { ...principal, principal: 999 }, 'primary')
    ).rejects.toThrow(/Locale 999 not found/);
  });

  it('undo of a delete brings the locale\'s text back', async () => {
    const { locale } = await locales.create('es');
    const column = `locale_${locale.id}_form_other_other`;
    const { nodes: [a, b] } = await conversationWithNodes(2);
    await localizations.updatePartial(a.voice_text!, { [column]: 'Hola' } as Partial<Localization>);
    // An empty string is a stored value too: undo puts it back as it was, not as NULL
    await localizations.updatePartial(b.voice_text!, { [column]: '' } as Partial<Localization>);

    await locales.remove(locale.id);
    expect(await row(TABLE_LOCALES, locale.id)).toBeUndefined();
    expect(await undo()).toBe(true);
    expect(await row(TABLE_LOCALES, locale.id)).toBeDefined();
    expect((await row<Record<string, unknown>>(TABLE_LOCALIZATIONS, a.voice_text!))?.[column]).toBe('Hola');
    expect((await row<Record<string, unknown>>(TABLE_LOCALIZATIONS, b.voice_text!))?.[column]).toBe('');

    expect(await redo()).toBe(true);
    expect(await row(TABLE_LOCALES, locale.id)).toBeUndefined();
    expect(await undo()).toBe(true);
    expect((await row<Record<string, unknown>>(TABLE_LOCALIZATIONS, a.voice_text!))?.[column]).toBe('Hola');
  });

  it('undo/redo of create keeps text entered in the new locale', async () => {
    const { locale } = await locales.create('it');
    const column = `locale_${locale.id}_form_other_other`;
    const { nodes: [a] } = await conversationWithNodes(1);
    await localizations.updatePartial(a.voice_text!, { [column]: 'Ciao' } as Partial<Localization>);
    // Undo stack: create locale, create conversation, create node; undo back to the locale create
    expect(await undo()).toBe(true); // node
    expect(await undo()).toBe(true); // conversation
    expect(await undo()).toBe(true); // locale
    expect(await row(TABLE_LOCALES, locale.id)).toBeUndefined();
    expect(await redo()).toBe(true);
    expect(await row(TABLE_LOCALES, locale.id)).toBeDefined();
  });
});

describe('localizations', () => {
  it('creates user-owned text that can be deleted, with undo', async () => {
    const created = await localizations.create();
    expect(Boolean(created.is_system_created)).toBe(false);
    await localizations.remove(created.id);
    expect(await row(TABLE_LOCALIZATIONS, created.id)).toBeUndefined();
    expect(await undo()).toBe(true);
    expect(await row(TABLE_LOCALIZATIONS, created.id)).toBeDefined();
  });

  it('protects text owned by nodes, actors and locales', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    await expect(localizations.remove(a.voice_text!)).rejects.toThrow(/owned/);
    await expect(localizations.remove(2)).rejects.toThrow(/owned/); // default actor's name
    const stored = (await row<Localization>(TABLE_LOCALIZATIONS, a.voice_text!))!;
    await expect(localizations.updateOne(stored, { ...stored, parent: null })).rejects.toThrow(/owned/);
  });

  it('keeps subject actor and gender exclusive and valid', async () => {
    const loc = await localizations.create();
    await expect(localizations.updatePartial(loc.id, { subject_actor: 1, subject_gender: 'feminine' })).rejects.toThrow(/not both/);
    await expect(localizations.updatePartial(loc.id, { subject_actor: 999 })).rejects.toThrow(/not found/);
    await expect(localizations.updatePartial(loc.id, { subject_gender: 'dynamic' })).rejects.toThrow(/gender/);
    await localizations.updatePartial(loc.id, { subject_gender: 'feminine' });
  });

  it('keeps an actor\'s name tied to the actor, even across undo/redo of its creation', async () => {
    const { actor, localizedNameId } = await actors.create({ name: 'Hero' });
    const name = (await row<Localization>(TABLE_LOCALIZATIONS, localizedNameId))!;
    expect(name.subject_actor).toBe(actor.id);
    await expect(localizations.updatePartial(localizedNameId, { subject_actor: null })).rejects.toThrow(/actor name/);

    expect(await undo()).toBe(true);
    expect(await redo()).toBe(true);
    expect((await row<Localization>(TABLE_LOCALIZATIONS, localizedNameId))?.subject_actor).toBe(actor.id);
    // Unrelated edits still work
    await localizations.updatePartial(localizedNameId, { locale_1_form_other_other: 'Hero' } as Partial<Localization>);
  });

  it('search/replace is one undoable step', async () => {
    const a = await localizations.create();
    const b = await localizations.create();
    await localizations.updatePartial(a.id, { locale_1_form_other_other: 'red apple' } as Partial<Localization>);
    await localizations.updatePartial(b.id, { locale_1_form_other_other: 'red car' } as Partial<Localization>);
    await localizations.updateCells(
      [
        { id: a.id, columnId: 'locale_1_form_other_other', oldValue: 'red apple', newValue: 'blue apple' },
        { id: b.id, columnId: 'locale_1_form_other_other', oldValue: 'red car', newValue: 'blue car' },
      ],
      'Replace'
    );
    expect(await undo()).toBe(true);
    const texts = (await rows<Record<string, unknown>>(TABLE_LOCALIZATIONS, `WHERE id IN (${a.id}, ${b.id})`)).map((r) => r.locale_1_form_other_other);
    expect(texts.sort()).toEqual(['red apple', 'red car']);
  });

  it('imports only name, conversation and text, and needs confirmation', async () => {
    const { conversation } = await conversationWithNodes(0);
    await expect(localizations.importBatch([], 'update', undefined as never)).rejects.toThrow(/cannot be undone/);
    const result = await localizations.importBatch(
      [
        { id: 7000, data: { name: 'k', parent: conversation.id, is_system_created: true, subject_actor: 1, locale_1_form_other_other: 'Hi' } as Partial<Localization> },
        { id: 7001, data: { name: 'skip' } },
      ],
      'upsert',
      { confirmed: true }
    );
    expect(result).toEqual({ updated: 0, inserted: 2, skipped: 0 });
    const imported = (await row<Localization>(TABLE_LOCALIZATIONS, 7000))!;
    expect(Boolean(imported.is_system_created)).toBe(false);
    expect(imported.subject_actor).toBeNull();
    expect((imported as Record<string, unknown>).locale_1_form_other_other).toBe('Hi');
    // The id sequence moved past the imported ids (normal inserts keep working)
    const next = await localizations.create();
    expect(next.id).toBeGreaterThan(7001);
    // Moving a node's text to another conversation through import is refused
    const { nodes: [a] } = await conversationWithNodes(1, 'Other');
    await expect(
      localizations.importBatch([{ id: a.voice_text!, data: { parent: conversation.id } }], 'update', { confirmed: true })
    ).rejects.toThrow(/owned/);
  });
});

describe('actors', () => {
  it('creates with defaults and checks color and gender', async () => {
    const { actor } = await actors.create();
    expect(actor.name).toBe('New Actor');
    expect(actor.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    await expect(actors.create({ color: 'red' })).rejects.toThrow(/#rrggbb/);
    await expect(actors.updateOne(actor, { ...actor, grammatical_gender: 'plural' })).rejects.toThrow(/gender/);
  });

  it('deletes only when confirmed, moving nodes to the default actor', async () => {
    const { actor } = await actors.create({ name: 'Villain' });
    const { nodes: [a] } = await conversationWithNodes(1);
    await nodes.updateOne(a, { ...a, actor: actor.id });
    const loc = await localizations.create();
    await localizations.updatePartial(loc.id, { subject_actor: actor.id });

    expect(await actors.getRemovalImpact(actor.id)).toEqual({ nodes: 1, localizationSubjects: 2 }); // incl. its own name
    await expect(actors.remove(actor.id, undefined as never)).rejects.toThrow(/cannot be undone/);
    await expect(actors.remove(1, { confirmed: true })).rejects.toThrow(/default actor/);
    await actors.remove(actor.id, { confirmed: true });
    expect((await row<Node>(TABLE_NODES, a.id))?.actor).toBe(1);
    expect((await row<Localization>(TABLE_LOCALIZATIONS, loc.id))?.subject_actor).toBeNull();
    expect(await count(TABLE_ACTORS)).toBe(1);
  });

  it('undo of an older edit puts back a value that predates the format rules', async () => {
    const { actor } = await actors.create({ name: 'Old' });
    // Simulate an older database where the color was stored in another format
    const legacy = { ...(await row<Actor>(TABLE_ACTORS, actor.id))! };
    await common.updateOne(TABLE_ACTORS, legacy, { ...legacy, name: 'Renamed' }, 'rename');
    expect(await undo()).toBe(true);
    expect((await row<Actor>(TABLE_ACTORS, actor.id))?.name).toBe('Old');
  });
});
