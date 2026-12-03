import { describe, it, expect } from 'vitest';
import {
  TABLE_EDGES,
  TABLE_LOCALIZATIONS,
  TABLE_NODES,
  TABLE_NODE_PROPERTIES,
  type Edge,
  type Localization,
  type Node,
} from '@gamescript/shared';
import { common, conversations, deleteGraphSelection, edges, nodes } from '$lib/crud';
import * as codeMethods from '$lib/crud/crud-code-methods';
import { redo, undo } from '$lib/undo';
import { chain, conversationWithNodes, count, enableCodeFolder, row, rows } from './fixtures.js';
import { testBridge } from './test-bridge.js';

describe('nodes', () => {
  it('places nodes without a position after the existing ones', async () => {
    const { conversation, nodes: existing } = await conversationWithNodes(2);
    const [a, b] = await nodes.createMany([{ conversationId: conversation.id }, { conversationId: conversation.id }]);
    const maxExisting = Math.max(...existing.map((n) => (conversation.is_layout_vertical ? n.position_y : n.position_x)));
    for (const created of [a, b]) {
      const node = created.node;
      expect(Number.isFinite(node.position_x) && Number.isFinite(node.position_y)).toBe(true);
      const along = conversation.is_layout_vertical ? node.position_y : node.position_x;
      expect(along).toBeGreaterThan(maxExisting);
    }
    expect(a.node.position_x === b.node.position_x && a.node.position_y === b.node.position_y).toBe(false);
  });

  it('writes initial text to the source language and owns it', async () => {
    const conversation = await conversations.create();
    const [created] = await nodes.createMany([{ conversationId: conversation.id, voiceText: 'Hello' }]);
    const voice = await row<Localization>(TABLE_LOCALIZATIONS, created.voiceTextLocalizationId!);
    expect((voice as Record<string, unknown>).locale_1_form_other_other).toBe('Hello');
    expect(voice?.name).toBeNull();
    expect(Boolean(voice?.is_system_created)).toBe(true);
  });

  it('refuses nodes in a deleted conversation, and unknown actors', async () => {
    const conversation = await conversations.create();
    await expect(nodes.createMany([{ conversationId: conversation.id, actor: 999 }])).rejects.toThrow(/Actor 999 not found/);
    await conversations.setDeleted([conversation.id], true);
    await expect(nodes.createMany([{ conversationId: conversation.id }])).rejects.toThrow(/deleted/);
  });

  it('changes type dialogue -> logic -> dialogue without losing the node, with undo/redo', async () => {
    const { nodes: [node] } = await conversationWithNodes(1);
    const texts = [node.voice_text!, node.ui_response_text!];

    await nodes.updateType(node.id, 'logic');
    const logic = await row<Node>(TABLE_NODES, node.id);
    expect(logic?.type).toBe('logic');
    expect(logic?.voice_text).toBeNull();
    for (const id of texts) expect(await row(TABLE_LOCALIZATIONS, id)).toBeUndefined();

    expect(await undo()).toBe(true);
    const back = await row<Node>(TABLE_NODES, node.id);
    expect(back?.type).toBe('dialogue');
    expect([back?.voice_text, back?.ui_response_text]).toEqual(texts);
    for (const id of texts) expect(await row(TABLE_LOCALIZATIONS, id)).toBeDefined();

    expect(await redo()).toBe(true);
    expect((await row<Node>(TABLE_NODES, node.id))?.type).toBe('logic');

    await nodes.updateType(node.id, 'dialogue');
    const dialogue = await row<Node>(TABLE_NODES, node.id);
    expect(dialogue?.voice_text).not.toBeNull();
    expect(await row(TABLE_LOCALIZATIONS, dialogue!.voice_text!)).toBeDefined();
  });

  it('refuses changes to owned columns through generic updates', async () => {
    const { nodes: [node] } = await conversationWithNodes(1);
    await expect(common.updateOne(TABLE_NODES, node, { ...node, type: 'logic' }, 'x')).rejects.toThrow(/updateType/);
    await expect(common.updateOne(TABLE_NODES, node, { ...node, has_condition: true }, 'x')).rejects.toThrow(/enableMethod/);
    await expect(common.updateOne(TABLE_NODES, node, { ...node, position_x: Number.NaN }, 'x')).rejects.toThrow(/finite/);
  });

  it('writes only changed columns, so a stale copy does not overwrite newer data', async () => {
    const { nodes: [node] } = await conversationWithNodes(1);
    const stale = { ...node };
    await nodes.updateOne(node, { ...node, notes: 'newer notes' });
    // A drag computed from the stale copy only changes the position
    await nodes.updateMany([stale], [{ ...stale, position_x: 500 }]);
    const stored = await row<Node>(TABLE_NODES, node.id);
    expect(stored?.position_x).toBe(500);
    expect(stored?.notes).toBe('newer notes');
    // Undo of the drag restores only the position
    expect(await undo()).toBe(true);
    const undone = await row<Node>(TABLE_NODES, node.id);
    expect(undone?.position_x).toBe(node.position_x);
    expect(undone?.notes).toBe('newer notes');
  });
});

describe('edges', () => {
  it('enforces connection rules', async () => {
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    const other = await conversationWithNodes(1, 'Other');

    await expect(edges.create({ conversationId: conversation.id, source: a.id, target: a.id })).rejects.toThrow(/itself/);
    await expect(edges.create({ conversationId: conversation.id, source: a.id, target: root.id })).rejects.toThrow(/root/);
    await expect(edges.create({ conversationId: conversation.id, source: a.id, target: other.nodes[0].id })).rejects.toThrow(/conversation/);
    await expect(edges.create({ conversationId: conversation.id, source: a.id, target: b.id, priority: 300 })).rejects.toThrow(/priority/);

    const edge = await edges.create({ conversationId: conversation.id, source: a.id, target: b.id });
    await expect(edges.create({ conversationId: conversation.id, source: a.id, target: b.id })).rejects.toThrow();
    await expect(edges.updateOne(edge, { ...edge, target: root.id })).rejects.toThrow(/target/);
    await expect(edges.updateOne(edge, { ...edge, priority: -1 })).rejects.toThrow(/priority/);
    await edges.updateOne(edge, { ...edge, priority: 5, type: 'hidden' });
    expect((await row<Edge>(TABLE_EDGES, edge.id))?.type).toBe('hidden');
  });

  it('deletes and restores edges with undo/redo', async () => {
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    const [e1, e2] = await chain(conversation.id, root, [a, b]);
    await edges.removeMany([e1.id, e2.id]);
    expect(await count(TABLE_EDGES)).toBe(0);
    expect(await undo()).toBe(true);
    expect(await count(TABLE_EDGES)).toBe(2);
    expect(await redo()).toBe(true);
    expect(await count(TABLE_EDGES)).toBe(0);
  });

  it('refuses to restore an edge whose node is gone, with a clear message', async () => {
    const { conversation, root, nodes: [a] } = await conversationWithNodes(1);
    const [edge] = await chain(conversation.id, root, [a]);
    await edges.remove(edge.id);
    // Delete the target node directly at the database (as another user might)
    await testBridge.run(`DELETE FROM localizations WHERE id IN (${a.voice_text}, ${a.ui_response_text})`, []);
    expect(await row(TABLE_NODES, a.id)).toBeUndefined();
    expect(await undo()).toBe(false);
    expect(await count(TABLE_EDGES)).toBe(0);
  });
});

describe('graph delete', () => {
  it('deletes nodes with their edges, text, properties and code, and undo/redo restores them', async () => {
    await enableCodeFolder();
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    await chain(conversation.id, root, [a, b]);
    await codeMethods.enableMethodForNode(a.id, 'condition');
    // write user code into the method
    const name = `Node_${a.id}_Condition`;
    await testBridge.restoreMethod(conversation.id, name, '    [NodeCondition(' + a.id + ')]\n    public static bool ' + name + '(IDialogueContext ctx) => false;');
    const before = await testBridge.methodCode(conversation.id, name);

    await deleteGraphSelection([(await row<Node>(TABLE_NODES, a.id))!], []);
    expect(await row(TABLE_NODES, a.id)).toBeUndefined();
    expect(await row(TABLE_LOCALIZATIONS, a.voice_text!)).toBeUndefined();
    expect(await count(TABLE_EDGES)).toBe(0);
    expect(await testBridge.methodCode(conversation.id, name)).toBeUndefined();

    expect(await undo()).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))?.has_condition).toBeTruthy();
    expect(await row(TABLE_LOCALIZATIONS, a.voice_text!)).toBeDefined();
    expect(await count(TABLE_EDGES)).toBe(2);
    expect(await testBridge.methodCode(conversation.id, name)).toBe(before);

    expect(await redo()).toBe(true);
    expect(await row(TABLE_NODES, a.id)).toBeUndefined();
    expect(await count(TABLE_NODE_PROPERTIES)).toBe(0);
  });

  it('uses the stored rows, not the caller\'s copies', async () => {
    const { nodes: [a] } = await conversationWithNodes(1);
    const actorName = (await rows<{ localized_name: number }>('actors'))[0].localized_name;
    // A forged copy pointing at the default actor's name text
    await deleteGraphSelection([{ ...a, voice_text: actorName }], []);
    expect(await row(TABLE_LOCALIZATIONS, actorName)).toBeDefined();
    expect(await count('actors')).toBe(1);
  });

  it('never deletes the root node', async () => {
    const { root } = await conversationWithNodes(0);
    await expect(deleteGraphSelection([root], [])).rejects.toThrow(/root/);
    await expect(nodes.remove(root.id)).rejects.toThrow(/root/);
  });

  it('nodes.remove removes the node\'s code too', async () => {
    await enableCodeFolder();
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    await codeMethods.enableMethodForNode(a.id, 'action');
    expect(await testBridge.methodCode(conversation.id, `Node_${a.id}_Action`)).toBeDefined();
    await nodes.remove(a.id);
    expect(await testBridge.methodCode(conversation.id, `Node_${a.id}_Action`)).toBeUndefined();
  });
});
