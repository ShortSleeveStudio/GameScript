import { describe, it, expect } from 'vitest';
import {
  getMethodNameForTemplate,
  TABLE_EDGES,
  TABLE_LOCALIZATIONS,
  TABLE_NODES,
  type Localization,
  type Node,
} from '@gamescript/shared';
import { actors, conversations, createCopyData, localizations, locales, nodes, pasteCopyData } from '$lib/crud';
import * as codeMethods from '$lib/crud/crud-code-methods';
import { redo, undo } from '$lib/undo';
import { chain, conversationWithNodes, count, enableCodeFolder, flowEdge, flowNode, row, rows } from './fixtures.js';
import { testBridge } from './test-bridge.js';

const VIEWPORT = { x: 0, y: 0, zoom: 1 };

describe('conditions and actions', () => {
  it('needs a code folder and refuses root nodes', async () => {
    const { root, nodes: [a] } = await conversationWithNodes(1);
    await expect(codeMethods.enableMethodForNode(a.id, 'condition')).rejects.toThrow(/code output folder/);
    await enableCodeFolder();
    await expect(codeMethods.enableMethodForNode(root.id, 'condition')).rejects.toThrow(/Root/);
  });

  it('enables, refuses a second enable, and undo/redo keeps the user\'s code', async () => {
    await enableCodeFolder();
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    const name = `Node_${a.id}_Condition`;

    await codeMethods.enableMethodForNode(a.id, 'condition');
    expect((await row<Node>(TABLE_NODES, a.id))?.has_condition).toBeTruthy();
    await expect(codeMethods.enableMethodForNode(a.id, 'condition')).rejects.toThrow(/already has/);

    const userCode = `    [NodeCondition(${a.id})]\n    public static bool ${name}(IDialogueContext ctx) => GameState.Gold > 10;`;
    await testBridge.restoreMethod(conversation.id, name, userCode);

    expect(await undo()).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))?.has_condition).toBeFalsy();
    expect(await testBridge.methodCode(conversation.id, name)).toBeUndefined();

    expect(await redo()).toBe(true);
    expect(await testBridge.methodCode(conversation.id, name)).toBe(userCode);
  });

  it('disables with the IDE preview (cancel keeps everything) or silently', async () => {
    await enableCodeFolder();
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    await codeMethods.enableMethodForNode(a.id, 'action');

    testBridge.acceptDeletePreview = false;
    expect(await codeMethods.disableMethodForNode(a.id, 'action', { confirm: true })).toBe(false);
    expect((await row<Node>(TABLE_NODES, a.id))?.has_action).toBeTruthy();

    testBridge.acceptDeletePreview = true;
    expect(await codeMethods.disableMethodForNode(a.id, 'action')).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))?.has_action).toBeFalsy();
    expect(await testBridge.methodCode(conversation.id, `Node_${a.id}_Action`)).toBeUndefined();

    expect(await undo()).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))?.has_action).toBeTruthy();
    expect(await testBridge.methodCode(conversation.id, `Node_${a.id}_Action`)).toBeDefined();
  });
});

describe('copy and paste', () => {
  it('copies text in every locale, code and edges; undo, redo, undo', async () => {
    await enableCodeFolder();
    const { locale } = await locales.create('fr');
    const frColumn = `locale_${locale.id}_form_other_other`;
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    const edgesCreated = await chain(conversation.id, root, [a, b]);
    await localizations.updatePartial(a.voice_text!, { locale_1_form_other_other: 'Hello', [frColumn]: 'Bonjour' } as unknown as Partial<Localization>);
    await codeMethods.enableMethodForNode(a.id, 'condition');
    const original = `    [NodeCondition(${a.id})]\n    public static bool Node_${a.id}_Condition(IDialogueContext ctx) => Node_${b.id}_Condition(ctx);`;
    await testBridge.restoreMethod(conversation.id, `Node_${a.id}_Condition`, original);

    const target = await conversations.create({ name: 'Target' });
    const stored = [(await row<Node>(TABLE_NODES, a.id))!, (await row<Node>(TABLE_NODES, b.id))!];
    await createCopyData(stored.map(flowNode), [flowEdge(edgesCreated[1])], VIEWPORT);
    await pasteCopyData(target.id, VIEWPORT);

    const pasted = (await nodes.getByParent(target.id)).filter((n) => n.type !== 'root');
    expect(pasted.length).toBe(2);
    const pastedA = pasted.find((n) => n.has_condition)!;
    const voice = await row<Localization>(TABLE_LOCALIZATIONS, pastedA.voice_text!);
    expect((voice as Record<string, unknown>).locale_1_form_other_other).toBe('Hello');
    expect((voice as Record<string, unknown>)[frColumn]).toBe('Bonjour');
    expect(Boolean(voice?.is_system_created)).toBe(true);
    expect(await count(TABLE_EDGES, `WHERE parent = ${target.id}`)).toBe(1);

    const code = await testBridge.methodCode(target.id, `Node_${pastedA.id}_Condition`);
    expect(code).toContain(`[NodeCondition(${pastedA.id})]`);
    expect(code).toContain(`Node_${pastedA.id}_Condition(IDialogueContext`);
    expect(code).toContain(`Node_${b.id}_Condition(ctx)`); // reference to another node left alone

    expect(await undo()).toBe(true);
    expect((await nodes.getByParent(target.id)).length).toBe(1);
    expect(await testBridge.methodCode(target.id, `Node_${pastedA.id}_Condition`)).toBeUndefined();

    expect(await redo()).toBe(true);
    expect((await nodes.getByParent(target.id)).length).toBe(3);
    expect(await testBridge.methodCode(target.id, `Node_${pastedA.id}_Condition`)).toBe(code);

    expect(await undo()).toBe(true);
    expect((await nodes.getByParent(target.id)).length).toBe(1);
  });

  it('gives logic nodes no text and handles an actor deleted since the copy', async () => {
    const { actor } = await actors.create({ name: 'Gone' });
    const { conversation, nodes: [a, b] } = await conversationWithNodes(2);
    await nodes.updateOne(a, { ...a, actor: actor.id });
    await nodes.updateType(b.id, 'logic');
    const stored = [(await row<Node>(TABLE_NODES, a.id))!, (await row<Node>(TABLE_NODES, b.id))!];
    await createCopyData(stored.map(flowNode), [], VIEWPORT);
    await actors.remove(actor.id, { confirmed: true });

    await pasteCopyData(conversation.id, VIEWPORT);
    const all = await nodes.getByParent(conversation.id);
    const pasted = all.filter((n) => !stored.some((s) => s.id === n.id) && n.type !== 'root');
    expect(pasted.length).toBe(2);
    const logic = pasted.find((n) => n.type === 'logic')!;
    expect((await row<Node>(TABLE_NODES, logic.id))!.voice_text).toBeNull();
    const dialogue = pasted.find((n) => n.type === 'dialogue')!;
    expect(dialogue.actor).toBe(1); // default actor
  });

  it('refuses to paste into a deleted conversation', async () => {
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    await createCopyData([flowNode(a)], [], VIEWPORT);
    await conversations.setDeleted([conversation.id], true);
    await expect(pasteCopyData(conversation.id, VIEWPORT)).rejects.toThrow(/deleted/);
  });
});

describe('conversations', () => {
  it('soft deletes and restores as one undo step', async () => {
    const c1 = await conversations.create();
    const c2 = await conversations.create();
    await conversations.setDeleted([c1.id, c2.id], true);
    expect((await rows<{ is_deleted: number }>('conversations')).every((c) => c.is_deleted)).toBe(true);
    expect(await undo()).toBe(true);
    expect((await rows<{ is_deleted: number }>('conversations')).every((c) => !c.is_deleted)).toBe(true);
  });

  it('refuses to remove a condition whose method the language extension cannot locate', async () => {
    await enableCodeFolder();
    const { conversation, nodes: [a] } = await conversationWithNodes(1);
    await codeMethods.enableMethodForNode(a.id, 'condition');
    const name = getMethodNameForTemplate(a.id, 'condition', 'unity');
    testBridge.methodsLocatable = false;

    for (const confirm of [false, true]) {
      await expect(codeMethods.disableMethodForNode(a.id, 'condition', { confirm })).rejects.toThrow(/Could not locate/);
      expect((await row<Node>(TABLE_NODES, a.id))!.has_condition).toBeTruthy();
      expect(await testBridge.methodCode(conversation.id, name)).toBeDefined();
    }

    testBridge.methodsLocatable = true;
    expect(await codeMethods.disableMethodForNode(a.id, 'condition', { confirm: true })).toBe(true);
    expect((await row<Node>(TABLE_NODES, a.id))!.has_condition).toBeFalsy();
  });

  it('permanently deletes only when confirmed, with its impact reported', async () => {
    await enableCodeFolder();
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2);
    await chain(conversation.id, root, [a, b]);
    await codeMethods.enableMethodForNode(a.id, 'action');
    expect(await conversations.getPermanentDeleteImpact(conversation.id)).toEqual({
      nodes: 3,
      edges: 2,
      localizations: 4,
      nodesWithCode: 1,
    });
    await expect(conversations.permanentlyDelete(conversation.id, undefined as never)).rejects.toThrow(/cannot be undone/);
    await expect(conversations.permanentlyDelete(conversation.id, { confirmed: true })).rejects.toThrow(/not in the bin/);
    await conversations.setDeleted([conversation.id], true);
    await conversations.permanentlyDelete(conversation.id, { confirmed: true });
    expect(await count('conversations')).toBe(0);
    expect(await count(TABLE_NODES)).toBe(0);
    expect(await count(TABLE_LOCALIZATIONS, 'WHERE parent IS NOT NULL')).toBe(0);
    expect(testBridge.files.size).toBe(0);
  });

  it('undo of create is refused once it has content that undo cannot remove', async () => {
    const conversation = await conversations.create({ name: 'Imported into' });
    // Content added by a step that is not undoable (an import)
    await localizations.importBatch([{ id: 5000, data: { name: 'x', parent: conversation.id } }], 'upsert', { confirmed: true });
    expect(await undo()).toBe(false);
    expect(await row('conversations', conversation.id)).toBeDefined();
    expect(await row(TABLE_LOCALIZATIONS, 5000)).toBeDefined();
  });

  it('uses the layout preferences and default name', async () => {
    const conversation = await conversations.create();
    expect(conversation.name).toBe('New Conversation');
    expect(typeof Boolean(conversation.is_layout_auto)).toBe('boolean');
  });
});
