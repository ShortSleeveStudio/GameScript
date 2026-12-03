import { describe, it, expect } from 'vitest';
import { conversations, nodes } from '$lib/crud';
import { undo, redo } from '$lib/undo';

describe('harness smoke test', () => {
  it('creates a conversation and a node, and undoes/redoes the node', async () => {
    const conversation = await conversations.create();
    expect(conversation.name).toBe('New Conversation');

    const [created] = await nodes.createMany([{ conversationId: conversation.id }]);
    expect((await nodes.getByParent(conversation.id)).length).toBe(2); // root + new node

    expect(await undo()).toBe(true);
    expect((await nodes.getById(created.node.id))).toBeNull();

    expect(await redo()).toBe(true);
    expect((await nodes.getById(created.node.id))?.type).toBe('dialogue');
  });
});
