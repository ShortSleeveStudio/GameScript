import { describe, it, expect } from 'vitest';
import {
  PROPERTY_TYPE_BOOLEAN,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_STRING,
  TABLE_CODE_TEMPLATE,
  TABLE_CONVERSATIONS,
  TABLE_LOCALIZATIONS,
  TABLE_NODES,
  TABLE_NODE_PROPERTIES,
  TABLE_PROPERTY_TYPES,
  type Conversation,
  type Node,
  type NodeProperty,
  type PropertyTemplate,
} from '@gamescript/shared';
import {
  codeOutputFolder,
  codeTemplate,
  common,
  conversations,
  conversationTagCategories,
  conversationTagValues,
  nodeProperties,
  nodes,
  propertyTemplates,
  propertyValues,
  setConversationLaidOutByView,
  snapshotOutputPath,
} from '$lib/crud';
import * as codeMethods from '$lib/crud/crud-code-methods';
import { undo } from '$lib/undo';
import { chain, conversationWithNodes, count, enableCodeFolder, row, rows } from './fixtures.js';
import { testBridge } from './test-bridge.js';

describe('properties', () => {
  it('creates templates with defaults, for nodes or conversations only', async () => {
    const template = await propertyTemplates.create({ parent: TABLE_NODES.id });
    expect(template.name).toBe('New Property');
    expect(template.type).toBe(PROPERTY_TYPE_STRING.id);
    await expect(propertyTemplates.create({ parent: TABLE_LOCALIZATIONS.id })).rejects.toThrow(/cannot be defined/);
    await expect(propertyTemplates.updateOne(template, { ...template, parent: TABLE_CONVERSATIONS.id })).rejects.toThrow(/parent/);
  });

  it('adds properties on the first predefined value and converts custom values', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    const template = await propertyTemplates.create({ parent: TABLE_NODES.id, type: PROPERTY_TYPE_INTEGER.id });

    const custom = await nodeProperties.add(a.id, template.id);
    expect(Boolean(custom.is_reference)).toBe(false);
    await nodeProperties.setValue(custom.id, { kind: 'custom', value: '42' });
    expect((await row<NodeProperty>(TABLE_NODE_PROPERTIES, custom.id))?.value_integer).toBe(42);

    const value = await propertyValues.createDefault(template.id);
    expect(value.value_integer).toBe(0);
    await propertyValues.setValueFromInput(value.id, '7');
    const second = await nodeProperties.add(a.id, template.id);
    expect(Boolean(second.is_reference)).toBe(true);
    expect(second.reference_value).toBe(value.id);

    // A property cannot use a template defined for conversations
    const convTemplate = await propertyTemplates.create({ parent: TABLE_CONVERSATIONS.id });
    await expect(nodeProperties.add(a.id, convTemplate.id)).rejects.toThrow(/not defined/);
  });

  it('locks the type while in use, and boolean properties have no predefined values', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    const template = await propertyTemplates.create({ parent: TABLE_NODES.id });
    expect((await propertyTemplates.getTypeLockReasons([template.id])).size).toBe(0);
    await nodeProperties.add(a.id, template.id);
    expect((await propertyTemplates.getTypeLockReasons([template.id])).get(template.id)).toMatch(/used by nodes/);
    await expect(propertyTemplates.updateOne(template, { ...template, type: PROPERTY_TYPE_BOOLEAN.id })).rejects.toThrow(/used by nodes/);

    const flag = await propertyTemplates.create({ parent: TABLE_NODES.id, type: PROPERTY_TYPE_BOOLEAN.id });
    await expect(propertyValues.createDefault(flag.id)).rejects.toThrow(/Boolean/);
  });

  it('deleting a predefined value leaves an empty reference that can still be edited and undone', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    const template = await propertyTemplates.create({ parent: TABLE_NODES.id });
    const value = await propertyValues.createDefault(template.id);
    const property = await nodeProperties.add(a.id, template.id);
    expect(await propertyValues.getRemovalImpact([value.id])).toEqual({ properties: 1 });

    await propertyValues.remove(value.id, { confirmed: true });
    const broken = (await row<NodeProperty>(TABLE_NODE_PROPERTIES, property.id))!;
    expect(Boolean(broken.is_reference)).toBe(true);
    expect(broken.reference_value).toBeNull();

    await nodeProperties.setValue(property.id, { kind: 'custom', value: 'typed' });
    expect(await undo()).toBe(true);
    expect((await row<NodeProperty>(TABLE_NODE_PROPERTIES, property.id))?.reference_value).toBeNull();
  });

  it('deleting a template needs confirmation, and later undo of its properties is refused cleanly', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    const template = await propertyTemplates.create({ parent: TABLE_NODES.id });
    const property = await nodeProperties.add(a.id, template.id);
    await nodeProperties.remove(property.id);
    expect(await propertyTemplates.getRemovalImpact(template.id)).toEqual({ values: 0, nodeProperties: 0, conversationProperties: 0 });
    await expect(propertyTemplates.remove(template.id, undefined as never)).rejects.toThrow(/cannot be undone/);
    await propertyTemplates.remove(template.id, { confirmed: true });
    // Undo of the property delete: its template is gone
    expect(await undo()).toBe(false);
    expect(testBridge.notifications.at(-1)?.message).toMatch(/Cannot undo/);
    expect(await count(TABLE_NODE_PROPERTIES)).toBe(0);
  });
});

describe('tags', () => {
  it('assigns values only from the right category, and deleting a value clears assignments', async () => {
    const conversation = await conversations.create();
    const mood = await conversationTagCategories.create();
    const place = await conversationTagCategories.create('Place');
    expect(mood.name).toBe('New Tag Category');
    const happy = await conversationTagValues.create(mood.id);
    const town = await conversationTagValues.create(place.id, 'Town');
    expect(happy.name).toBe('New Value');

    await conversations.setTag(conversation.id, mood.id, happy.id);
    await expect(conversations.setTag(conversation.id, mood.id, town.id)).rejects.toThrow(/does not belong/);
    await expect(conversationTagValues.updateOne(happy, { ...happy, category_id: place.id })).rejects.toThrow(/category_id/);
    await expect(conversationTagCategories.updateOne(mood, { ...mood, name: ' ' })).rejects.toThrow(/empty/);

    expect(await conversationTagValues.getRemovalImpact(happy.id)).toEqual({ assignments: 1 });
    await conversationTagValues.remove(happy.id, { confirmed: true });
    expect((await row<Record<string, unknown>>(TABLE_CONVERSATIONS, conversation.id))?.[`tag_category_${mood.id}`]).toBeNull();
    // Undo of the earlier assignment: the value is gone, so the tag stays cleared
    expect(await undo()).toBe(true);
  });

  it('undo after a tag category was deleted does not fail on the missing column', async () => {
    const conversation = await conversations.create();
    const mood = await conversationTagCategories.create('Mood');
    const happy = await conversationTagValues.create(mood.id, 'Happy');
    await conversations.setTag(conversation.id, mood.id, happy.id);
    await conversationTagCategories.remove(mood.id, { confirmed: true });
    // Steps on the stack before the category delete: set tag, create value, create category
    for (let i = 0; i < 3; i++) await undo();
    expect(testBridge.notifications.every((n) => !/no such column/i.test(n.message + (n.detail ?? '')))).toBe(true);
  });
});

describe('settings', () => {
  it('refuses generic updates to settings and lookup tables', async () => {
    const template = (await rows<{ id: number; value: string }>(TABLE_CODE_TEMPLATE))[0];
    await expect(common.updateOne(TABLE_CODE_TEMPLATE, template, { ...template, value: 'godot' }, 'x')).rejects.toThrow(/setCodeTemplate/);
    const type = (await rows<{ id: number; name: string }>(TABLE_PROPERTY_TYPES))[0];
    await expect(common.updateOne(TABLE_PROPERTY_TYPES, type, { ...type, name: 'x' }, 'x')).rejects.toThrow(/cannot be updated directly/);
  });

  it('checks folder paths and moves code files when the code folder changes', async () => {
    await expect(codeOutputFolder.setCodeOutputFolder('../outside')).rejects.toThrow(/inside the workspace/);
    await expect(codeOutputFolder.setCodeOutputFolder('C:/abs')).rejects.toThrow(/relative/);
    await expect(snapshotOutputPath.setSnapshotOutputPath('/abs')).rejects.toThrow(/relative/);
    await snapshotOutputPath.setSnapshotOutputPath('Export');

    await enableCodeFolder('Old');
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    await codeMethods.enableMethodForNode(a.id, 'condition');
    expect(testBridge.files.has(`Old/conv_${conversation.id}.cs`)).toBe(true);

    await codeOutputFolder.setCodeOutputFolder('New');
    expect(testBridge.files.has(`New/conv_${conversation.id}.cs`)).toBe(true);
    expect(testBridge.files.has(`Old/conv_${conversation.id}.cs`)).toBe(false);
    expect(await undo()).toBe(true);
    expect(testBridge.files.has(`Old/conv_${conversation.id}.cs`)).toBe(true);
  });

  it('blocks a template change while code exists', async () => {
    await enableCodeFolder();
    const { nodes: [a] } = await conversationWithNodes(1);
    await codeMethods.enableMethodForNode(a.id, 'action');
    await expect(codeTemplate.setCodeTemplate('godot')).rejects.toThrow(/conditions or actions/);
    await codeMethods.disableMethodForNode(a.id, 'action');
    await codeTemplate.setCodeTemplate('godot');
    expect(await codeTemplate.getCodeTemplate()).toBe('godot');
  });
});

describe('auto-layout', () => {
  it('lays out connected nodes of auto-layout conversations, except the one the Graph shows', async () => {
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    await conversations.updateOne(conversation, { ...conversation, is_layout_auto: true } as Conversation);
    await chain(conversation.id, root, [a, b]);
    const laidOut = await rows<Node>(TABLE_NODES, `WHERE parent = ${conversation.id} ORDER BY id`);
    const vertical = Boolean((await row<Conversation>(TABLE_CONVERSATIONS, conversation.id))?.is_layout_vertical);
    const along = (n: Node) => (vertical ? n.position_y : n.position_x);
    const [r, na, nb] = laidOut;
    expect(along(r)).toBeLessThan(along(na));
    expect(along(na)).toBeLessThan(along(nb));

    // While the Graph shows it, crud leaves layout to the Graph
    setConversationLaidOutByView(conversation.id);
    const before = await rows<Node>(TABLE_NODES, `WHERE id = ${b.id}`);
    const [c] = (await nodes.createMany([{ conversationId: conversation.id, position_x: 9999, position_y: 9999 }]));
    await chain(conversation.id, b, [c.node]);
    expect((await row<Node>(TABLE_NODES, c.node.id))?.position_x).toBe(9999);
    setConversationLaidOutByView(null);
    expect(before.length).toBe(1);
  });
});
