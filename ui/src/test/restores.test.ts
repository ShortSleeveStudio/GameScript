import { describe, it, expect } from 'vitest';
import { TABLE_LOCALIZATIONS, TABLE_NODES, type Localization, type Node } from '@gamescript/shared';
import { actors, deleteGraphSelection, localizations, localizationTagCategories, localizationTagValues, nodes } from '$lib/crud';
import { undo } from '$lib/undo';
import { conversationWithNodes, row } from './fixtures.js';
import { testBridge } from './test-bridge.js';

describe('undo after a delete that cannot be undone', () => {
  it('a restored node whose actor was deleted gets the default actor', async () => {
    const { actor } = await actors.create({ name: 'Temp' });
    const { nodes: [a] } = await conversationWithNodes(1);
    await nodes.updateOne(a, { ...a, actor: actor.id });
    await deleteGraphSelection([(await row<Node>(TABLE_NODES, a.id))!], []);
    await actors.remove(actor.id, { confirmed: true });

    expect(await undo()).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))?.actor).toBe(1);
  });

  it('restored text loses a subject actor that was deleted', async () => {
    const { actor } = await actors.create({ name: 'Temp' });
    const loc = await localizations.create();
    await localizations.updatePartial(loc.id, { subject_actor: actor.id });
    await localizations.remove(loc.id);
    await actors.remove(actor.id, { confirmed: true });

    expect(await undo()).toBe(true);
    const restored = await row<Localization>(TABLE_LOCALIZATIONS, loc.id);
    expect(restored).toBeDefined();
    expect(restored?.subject_actor).toBeNull();
  });

  it('restored text drops the column of a deleted tag category and the value of a deleted tag', async () => {
    const category = await localizationTagCategories.create('Mood');
    const keep = await localizationTagCategories.create('Speaker');
    const value = await localizationTagValues.create(category.id, 'Happy');
    const kept = await localizationTagValues.create(keep.id, 'Main');
    const removed = await localizationTagValues.create(keep.id, 'Minor');
    const loc = await localizations.create();
    await localizations.setTag(loc.id, category.id, value.id);
    await localizations.setTag(loc.id, keep.id, removed.id);
    void kept;
    await localizations.remove(loc.id);
    await localizationTagCategories.remove(category.id, { confirmed: true });
    await localizationTagValues.remove(removed.id, { confirmed: true });

    expect(await undo()).toBe(true);
    const restored = await row<Record<string, unknown>>(TABLE_LOCALIZATIONS, loc.id);
    expect(restored).toBeDefined();
    expect(`tag_category_${category.id}` in restored!).toBe(false);
    expect(restored![`tag_category_${keep.id}`]).toBeNull();
    expect(testBridge.notifications.length).toBe(0);
  });
});

describe('last review round', () => {
  it('undo of "create conversation" is refused once it has properties', async () => {
    const { conversations, conversationProperties, propertyTemplates } = await import('$lib/crud');
    const { TABLE_CONVERSATIONS } = await import('@gamescript/shared');
    // Template first, so the conversation create is the step being undone
    const template = await propertyTemplates.create({ parent: TABLE_CONVERSATIONS.id });
    const conversation = await conversations.create({ name: 'Has a property' });
    // Added by "another user": straight into the database, not on this undo stack
    await testBridge.run(
      'INSERT INTO conversation_properties (parent, template, is_reference, reference_value, value_string, value_integer, value_decimal, value_boolean) VALUES (?, ?, 0, NULL, ?, 0, 0, 0)',
      [conversation.id, template.id, 'x']
    );
    void conversationProperties;
    expect(await undo()).toBe(false); // the conversation create: refused
    expect(await row('conversations', conversation.id)).toBeDefined();
  });

  it('undo of a node delete drops an invalid older edge instead of refusing', async () => {
    const { conversation, root, nodes: [a] } = await conversationWithNodes(1);
    // An edge into the root node, as an older version might have stored
    await testBridge.run('INSERT INTO edges (parent, source, target, type, priority, notes) VALUES (?, ?, ?, ?, 0, NULL)', [
      conversation.id,
      a.id,
      root.id,
      'default',
    ]);
    await deleteGraphSelection([(await row<Node>(TABLE_NODES, a.id))!], []);
    expect(await undo()).toBe(true);
    expect(await row(TABLE_NODES, a.id)).toBeDefined();
    expect((await testBridge.query('SELECT * FROM edges')).length).toBe(0);
  });
});
