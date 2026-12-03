import { describe, it, expect } from 'vitest';
import type { Localization } from '@gamescript/shared';
import { localizations, locales } from '$lib/crud';
import { dbConnected } from '$lib/stores/connection.js';
import { MCP_TOOL_DEFINITIONS } from '@gamescript/shared';
import { callTool, handleMcpRequest, listToolDefinitions, MCP_TOOL_IMPLEMENTATIONS } from '$lib/mcp/index.js';
import { chain, conversationWithNodes } from './fixtures.js';

describe('MCP tools (UI side)', () => {
  it('lists tool definitions with object input schemas', async () => {
    const outcome = await handleMcpRequest({ kind: 'listTools', requestId: '1' });
    expect(outcome.ok).toBe(true);
    const names = listToolDefinitions().map((t) => t.name);
    expect(names).toEqual(['list_conversations', 'get_conversation_graph']);
    for (const tool of listToolDefinitions()) expect(tool.inputSchema.type).toBe('object');
  });

  it('implements every defined tool, and defines every implemented one', () => {
    expect(Object.keys(MCP_TOOL_IMPLEMENTATIONS).sort()).toEqual(MCP_TOOL_DEFINITIONS.map((d) => d.name).sort());
  });

  it('list_conversations and get_conversation_graph read the project', async () => {
    const { locale } = await locales.create('fr');
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2, 'Intro');
    await chain(conversation.id, root, [a, b]);
    await localizations.updatePartial(a.voice_text!, {
      locale_1_form_other_other: 'Hello',
      [`locale_${locale.id}_form_other_other`]: 'Bonjour',
    } as unknown as Partial<Localization>);

    const list = await callTool('list_conversations', {});
    expect(list).toEqual({
      ok: true,
      data: { conversations: [{ id: conversation.id, name: 'Intro', deleted: false, nodeCount: 3, notes: null }] },
    });

    const graph = await callTool('get_conversation_graph', { conversationId: conversation.id, locale: 'fr' });
    expect(graph.ok).toBe(true);
    const data = (graph as { data: { nodes: Array<Record<string, any>>; edges: unknown[] } }).data;
    expect(data.nodes.length).toBe(3);
    expect(data.edges.length).toBe(2);
    const nodeA = data.nodes.find((n) => n.id === a.id)!;
    expect(nodeA.voiceText).toEqual({ localizationId: a.voice_text, text: 'Hello', text_fr: 'Bonjour' });
    expect(nodeA.actor).toEqual({ id: 1, name: expect.any(String) });
    expect(data.nodes.find((n) => n.type === 'root')!.voiceText).toBeUndefined();
  });

  it('reports bad input, unknown tools and a closed database as errors', async () => {
    expect(await callTool('get_conversation_graph', { conversationId: 'x' })).toEqual({ ok: false, error: '"conversationId" must be an integer' });
    expect(await callTool('get_conversation_graph', { conversationId: 999 })).toEqual({ ok: false, error: 'Conversation 999 not found' });
    expect(await callTool('nope', {})).toEqual({ ok: false, error: 'Unknown tool "nope"' });
    dbConnected.set(false);
    const closed = await callTool('list_conversations', {});
    expect(closed.ok).toBe(false);
  });
});
