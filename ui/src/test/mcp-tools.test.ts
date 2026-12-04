import { describe, it, expect } from 'vitest';
import {
  MCP_TOOL_DEFINITIONS,
  TABLE_ACTORS,
  TABLE_CONVERSATIONS,
  TABLE_EDGES,
  TABLE_LOCALIZATIONS,
  TABLE_NODES,
  type Localization,
  type Node,
} from '@gamescript/shared';
import { localizations, locales, snapshotOutputPath } from '$lib/crud';
import { connectedDatabase, dbConnected, isConnecting } from '$lib/stores/connection.js';
import { undo } from '$lib/undo';
import { callTool, handleMcpRequest, listToolDefinitions, MCP_TOOL_IMPLEMENTATIONS } from '$lib/mcp/index.js';
import { chain, conversationWithNodes, count, enableCodeFolder, row } from './fixtures.js';
import { testBridge } from './test-bridge.js';

/** Run a tool that must succeed; returns its data. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const outcome = await callTool(name, args);
  if (!outcome.ok) throw new Error(`${name} failed: ${outcome.error}`);
  return outcome.data;
}

/** Run a tool that must fail; returns its error message. */
async function fails(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const outcome = await callTool(name, args);
  if (outcome.ok) throw new Error(`${name} succeeded but should have failed`);
  return outcome.error;
}

async function newConversation(name = 'Test') {
  return call('create_conversation', { name }) as Promise<{ conversationId: number; rootNodeId: number }>;
}

describe('MCP tools: definitions', () => {
  it('lists tool definitions with object input schemas', async () => {
    const outcome = await handleMcpRequest({ kind: 'listTools', requestId: '1' });
    expect(outcome.ok).toBe(true);
    expect(listToolDefinitions().length).toBe(MCP_TOOL_DEFINITIONS.length);
    for (const tool of listToolDefinitions()) expect(tool.inputSchema.type).toBe('object');
  });

  it('implements every defined tool, and defines every implemented one', () => {
    expect(Object.keys(MCP_TOOL_IMPLEMENTATIONS).sort()).toEqual(MCP_TOOL_DEFINITIONS.map((d) => d.name).sort());
  });

  it('annotates reads, undoable changes and irreversible deletes', () => {
    for (const tool of MCP_TOOL_DEFINITIONS) {
      const a = tool.annotations!;
      const required = tool.inputSchema.required ?? [];
      if (a.readOnlyHint) continue;
      if (a.destructiveHint) {
        expect(required, tool.name).toContain('confirmed');
      } else {
        expect(a.destructiveHint, tool.name).toBe(false);
        expect(required, tool.name).not.toContain('confirmed');
      }
    }
    const irreversible = MCP_TOOL_DEFINITIONS.filter((t) => t.annotations?.destructiveHint).map((t) => t.name);
    expect(irreversible.sort()).toEqual([
      'delete_actor',
      'delete_predefined_value',
      'delete_property',
      'delete_tag_category',
      'delete_tag_value',
      'import_texts',
      'permanently_delete_conversation',
    ]);
    const reads = MCP_TOOL_DEFINITIONS.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
    expect(reads).toContain('get_delete_impact');
    expect(reads.every((name) => /^(get|list)_/.test(name))).toBe(true);
  });
});

describe('MCP tools: read', () => {
  it('list_conversations and get_conversation_graph read the project', async () => {
    const { locale } = await locales.create('fr');
    const { conversation, root, nodes: [a, b] } = await conversationWithNodes(2, 'Intro');
    await chain(conversation.id, root, [a, b]);
    await localizations.updatePartial(a.voice_text!, {
      locale_1_form_other_other: 'Hello',
      [`locale_${locale.id}_form_other_other`]: 'Bonjour',
    } as unknown as Partial<Localization>);

    connectedDatabase.set({ type: 'sqlite', filepath: '/projects/game/dialogue.db' });
    expect(await call('list_conversations')).toEqual({
      database: { type: 'sqlite', path: '/projects/game/dialogue.db' },
      conversations: [{ id: conversation.id, name: 'Intro', deleted: false, nodeCount: 3, notes: null }],
    });
    connectedDatabase.set(null);
    expect((await call('list_conversations')).database).toBeNull();

    const data = await call('get_conversation_graph', { conversationId: conversation.id, locale: 'fr' });
    expect(data.nodes.length).toBe(3);
    expect(data.edges.length).toBe(2);
    const nodeA = data.nodes.find((n: any) => n.id === a.id);
    expect(nodeA.voiceText).toEqual({ textId: a.voice_text, text: 'Hello', text_fr: 'Bonjour' });
    expect(nodeA.actor).toEqual({ id: 1, name: expect.any(String) });
    expect(data.nodes.find((n: any) => n.type === 'root').voiceText).toBeUndefined();
  });

  it('reads rows whose NULL columns are left out (as Rider sends them)', async () => {
    testBridge.omitNulls = true;
    const { conversationId } = await newConversation();
    const { textId } = await call('create_text', { name: 'ui.ok', text: 'OK' });
    const graph = await call('get_conversation_graph', { conversationId });
    expect(graph.nodes[0].type).toBe('root');
    expect(graph.nodes[0].voiceText).toBeUndefined();
    expect(graph.nodes[0].notes).toBeNull();
    const standalone = await call('get_text', { standalone: true });
    expect(standalone.texts.map((t: any) => t.textId)).toEqual([textId]);
    expect(standalone.texts[0]).toMatchObject({ conversationId: null, subjectActorId: null });
  });

  it('reports bad input, unknown tools and a closed database as errors', async () => {
    expect(await fails('get_conversation_graph', { conversationId: 'x' })).toBe('"conversationId" must be an integer');
    expect(await fails('get_conversation_graph', { conversationId: 999 })).toBe('Conversation 999 not found');
    expect(await fails('nope')).toBe('Unknown tool "nope"');
    expect(await fails('set_node_type', { nodeId: 1, type: 'root' })).toBe('"type" must be one of: dialogue, logic');
    expect(await fails('update_nodes', { updates: [{ nodeId: 1, actor: 2 }] })).toBe('Unknown argument: updates[0].actor');
    expect(await fails('list_conversations', { include_deleted: true })).toBe('Unknown argument: include_deleted');
    dbConnected.set(false);
    expect(await fails('list_conversations')).toMatch(/No database is open/);
  });

  it('waits for a connection that is being made', async () => {
    dbConnected.set(false);
    isConnecting.set(true);
    setTimeout(() => {
      dbConnected.set(true);
      isConnecting.set(false);
    }, 300);
    expect((await call('list_conversations')).conversations).toEqual([]);
  });

  it('runs calls one at a time when several arrive together', async () => {
    const { conversationId } = await newConversation();
    const requests = [
      { tool: 'add_nodes', args: { conversationId, nodes: [{ voiceText: 'a' }] } },
      { tool: 'create_conversation', args: { name: 'Second' } },
      { tool: 'add_nodes', args: { conversationId, nodes: [{ type: 'logic' }, { voiceText: 'b' }] } },
      { tool: 'create_actor', args: { name: 'Parallel' } },
    ];
    const outcomes = await Promise.all(
      requests.map((r, i) => handleMcpRequest({ kind: 'call', requestId: String(i), tool: r.tool, args: r.args }))
    );
    expect(outcomes.filter((o) => !o.ok)).toEqual([]);
    expect(await count(TABLE_NODES, `WHERE parent = ${conversationId}`)).toBe(4);
  });
});

describe('MCP tools: conversations and graph', () => {
  it('builds a conversation: nodes, text, connections, types, then deletes with undo', async () => {
    const { conversationId, rootNodeId } = await newConversation('Shop');
    const { actorId } = await call('create_actor', { name: 'Merchant' });

    const added = await call('add_nodes', {
      conversationId,
      nodes: [
        { actorId, voiceText: 'Welcome!', responseText: 'Hi' },
        { voiceText: 'Bye', x: 500, y: 40 },
        { type: 'logic' },
      ],
    });
    const [a, b, logic] = added.nodes;
    expect(logic).toEqual({ nodeId: expect.any(Number), type: 'logic', voiceTextId: null, responseTextId: null });
    expect((await row<Node>(TABLE_NODES, b.nodeId))!.position_x).toBe(500);
    expect((await row<Node>(TABLE_NODES, logic.nodeId))!.type).toBe('logic');

    const { connectionIds } = await call('connect_nodes', {
      connections: [
        { source: rootNodeId, target: a.nodeId },
        { source: a.nodeId, target: b.nodeId, priority: 2 },
        { source: a.nodeId, target: logic.nodeId, type: 'hidden' },
      ],
    });
    expect(connectionIds.length).toBe(3);

    const graph = await call('get_conversation_graph', { conversationId });
    const nodeA = graph.nodes.find((n: any) => n.id === a.nodeId);
    expect(nodeA.voiceText.text).toBe('Welcome!');
    expect(nodeA.responseText.text).toBe('Hi');
    expect(nodeA.actor.name).toBe('Merchant');
    expect(graph.edges.find((e: any) => e.target === logic.nodeId).type).toBe('hidden');

    await call('update_nodes', { updates: [{ nodeId: b.nodeId, notes: 'farewell', preventResponse: true }] });
    expect((await row<Node>(TABLE_NODES, b.nodeId))!.notes).toBe('farewell');
    await call('update_connections', { updates: [{ connectionId: connectionIds[1], type: 'hidden', priority: 5 }] });
    expect((await row<any>(TABLE_EDGES, connectionIds[1]))!.priority).toBe(5);

    const typed = await call('set_node_type', { nodeId: b.nodeId, type: 'logic' });
    expect(typed).toEqual({ nodeId: b.nodeId, type: 'logic', voiceTextId: null, responseTextId: null });
    expect(await row(TABLE_LOCALIZATIONS, b.voiceTextId)).toBeUndefined();

    expect(await fails('delete_graph_items', { nodeIds: [rootNodeId] })).toMatch(/root/i);
    await call('delete_graph_items', { nodeIds: [a.nodeId] });
    expect(await row(TABLE_NODES, a.nodeId)).toBeUndefined();
    expect(await count(TABLE_EDGES, `WHERE parent = ${conversationId}`)).toBe(0);
    await undo();
    expect(await row(TABLE_NODES, a.nodeId)).toBeDefined();
    expect(await count(TABLE_EDGES, `WHERE parent = ${conversationId}`)).toBe(3);
  });

  it('checks node and connection input, and reports partial connect failures', async () => {
    const { conversationId, rootNodeId } = await newConversation();
    const other = await newConversation('Other');
    expect(await fails('add_nodes', { conversationId, nodes: [{ x: 1 }] })).toBe('nodes[0]: Give both "x" and "y", or neither');
    expect(await fails('add_nodes', { conversationId, nodes: [{ type: 'logic', voiceText: 'x' }] })).toBe(
      'nodes[0]: Logic nodes have no text'
    );
    expect(await fails('add_nodes', { conversationId, nodes: [{ actorId: 999 }] })).toMatch(/Actor/);

    const { nodes: [a] } = await call('add_nodes', { conversationId, nodes: [{}] });
    const error = await fails('connect_nodes', {
      connections: [
        { source: rootNodeId, target: a.nodeId },
        { source: a.nodeId, target: other.rootNodeId },
      ],
    });
    expect(error).toMatch(/^connections\[1\]: /);
    expect(error).toMatch(/were created before it/);
    expect(await count(TABLE_EDGES, `WHERE parent = ${conversationId}`)).toBe(1);
  });

  it('updates, bins and permanently deletes conversations with confirmation', async () => {
    const { conversationId } = await newConversation('Draft');
    const updated = await call('update_conversation', { conversationId, name: 'Final', notes: 'n', autoLayout: false });
    expect(updated).toMatchObject({ name: 'Final', notes: 'n', autoLayout: false });
    await call('add_nodes', { conversationId, nodes: [{ voiceText: 'x' }] });

    expect(await fails('permanently_delete_conversation', { conversationId, confirmed: true })).toMatch(/not in the bin/);
    await call('set_conversation_deleted', { conversationId, deleted: true });
    expect((await call('list_conversations')).conversations).toEqual([]);

    const impact = await call('get_delete_impact', { what: 'conversation', id: conversationId });
    expect(impact.lost).toMatchObject({ nodes: 2, edges: 0 });
    expect(await fails('permanently_delete_conversation', { conversationId })).toMatch(/get_delete_impact/);
    await call('permanently_delete_conversation', { conversationId, confirmed: true });
    expect(await row(TABLE_CONVERSATIONS, conversationId)).toBeUndefined();
  });

  it('enables and disables conditions/actions in the code file', async () => {
    const { conversationId } = await newConversation();
    const { nodes: [a] } = await call('add_nodes', { conversationId, nodes: [{}] });
    expect(await fails('set_node_code', { nodeId: a.nodeId, kind: 'condition', enabled: true })).toMatch(/code output folder/);

    await enableCodeFolder('Dialogue');
    const result = await call('set_node_code', { nodeId: a.nodeId, kind: 'condition', enabled: true });
    expect(result).toMatchObject({ enabled: true, codeFolder: 'Dialogue', codeFile: `conv_${conversationId}` });
    expect(await testBridge.methodCode(conversationId, result.methodName)).toBeDefined();
    expect((await row<Node>(TABLE_NODES, a.nodeId))!.has_condition).toBeTruthy();

    // Already enabled: nothing changes
    await call('set_node_code', { nodeId: a.nodeId, kind: 'condition', enabled: true });
    await call('set_node_code', { nodeId: a.nodeId, kind: 'condition', enabled: false });
    expect(await testBridge.methodCode(conversationId, result.methodName)).toBeUndefined();
    expect((await row<Node>(TABLE_NODES, a.nodeId))!.has_condition).toBeFalsy();
  });
});

describe('MCP tools: actors, locales and text', () => {
  it('creates, updates and deletes actors (delete needs confirmation)', async () => {
    const { actorId } = await call('create_actor', { name: 'Guard', color: '#112233', gender: 'feminine' });
    expect(await fails('create_actor', { color: 'red' })).toMatch(/color/i);
    await call('update_actor', { actorId, name: 'Captain', notes: 'boss' });
    expect((await call('list_actors')).actors.find((a: any) => a.actorId === actorId)).toMatchObject({
      name: 'Captain',
      color: '#112233',
      gender: 'feminine',
      notes: 'boss',
    });

    const { conversationId } = await newConversation();
    const { nodes: [n] } = await call('add_nodes', { conversationId, nodes: [{ actorId }] });
    const impact = await call('get_delete_impact', { what: 'actor', id: actorId });
    expect(impact.lost).toEqual({ nodes: 1, localizationSubjects: 1 });
    expect(await fails('delete_actor', { actorId })).toMatch(/cannot be undone/);
    expect(await fails('delete_actor', { actorId: 1, confirmed: true })).toMatch(/default actor/);
    await call('delete_actor', { actorId, confirmed: true });
    expect(await row(TABLE_ACTORS, actorId)).toBeUndefined();
    expect((await row<Node>(TABLE_NODES, n.nodeId))!.actor).toBe(1);
  });

  it('manages locales', async () => {
    const { localeId } = await call('create_locale', { code: 'fr' });
    expect(await fails('create_locale', { code: 'fr' })).toMatch(/fr/);
    await call('rename_locale', { localeId, code: 'fr-FR' });
    const codes = (await call('list_locales')).locales.map((l: any) => l.code);
    expect(codes).toContain('fr-FR');
    expect((await call('list_locales')).locales.find((l: any) => l.source).localeId).toBe(1);
    expect(await fails('delete_locale', { localeId: 1 })).toMatch(/system|primary/i);
    await call('delete_locale', { localeId });
    expect((await call('list_locales')).locales.map((l: any) => l.code)).not.toContain('fr-FR');
    await undo();
    expect((await call('list_locales')).locales.map((l: any) => l.code)).toContain('fr-FR');
  });

  it('writes text in locales and forms, and edits text settings', async () => {
    await call('create_locale', { code: 'de' });
    const { conversationId } = await newConversation();
    const { nodes: [a] } = await call('add_nodes', { conversationId, nodes: [{ voiceText: 'Apple' }] });

    await call('set_text', {
      changes: [
        { textId: a.voiceTextId, locale: 'de', text: 'Apfel' },
        { textId: a.voiceTextId, locale: 'de', plural: 'one', text: 'ein Apfel' },
        { textId: a.voiceTextId, text: 'Apples' },
      ],
    });
    const read = await call('get_text', { textIds: [a.voiceTextId] });
    expect(read.texts[0].text).toEqual({
      'x-source': { 'other/other': 'Apples' },
      de: { 'other/other': 'Apfel', 'one/other': 'ein Apfel' },
    });
    expect(read.texts[0].systemOwned).toBe(true);
    await undo();
    expect((await call('get_text', { textIds: [a.voiceTextId], locales: ['x-source'] })).texts[0].text).toEqual({
      'x-source': { 'other/other': 'Apple' },
    });

    expect(await fails('set_text', { changes: [{ textId: a.voiceTextId }] })).toMatch(/"text" is required/);
    expect(await fails('set_text', { changes: [{ textId: a.voiceTextId, locale: 'xx', text: '' }] })).toMatch(/Locale "xx"/);

    const { actorId } = await call('create_actor', { name: 'Hero' });
    const { textId } = await call('create_text', { name: 'ui.greeting', text: 'Hello {name}', templated: true, subjectActorId: actorId });
    const standalone = await call('get_text', { standalone: true });
    expect(standalone.texts.map((t: any) => t.textId)).toEqual([textId]);
    expect(standalone.texts[0]).toMatchObject({ name: 'ui.greeting', templated: true, subjectActorId: actorId });
    expect(await fails('update_text', { textId, subjectGender: 'feminine' })).toMatch(/subject/i);
    await call('update_text', { textId, subjectActorId: null, subjectGender: 'feminine', conversationId });
    expect((await call('get_text', { textIds: [textId] })).texts[0]).toMatchObject({
      subjectActorId: null,
      subjectGender: 'feminine',
      conversationId,
    });
    expect((await call('get_text', { conversationId })).total).toBe(3);

    expect(await fails('delete_text', { textId: a.voiceTextId })).toMatch(/.+/);
    await call('delete_text', { textId });
    expect(await row(TABLE_LOCALIZATIONS, textId)).toBeUndefined();
    expect(await fails('get_text', {})).toMatch(/exactly one/);
  });

  it('imports texts only after confirmation, with the impact reported first', async () => {
    await call('create_locale', { code: 'es' });
    const { textId } = await call('create_text', { name: 'a', text: 'Yes' });
    const rows = [
      { textId, name: 'ui.yes', text: [{ text: 'Yes!' }, { locale: 'es', text: 'Sí' }] },
      { textId: 9001, text: [{ text: 'New' }] },
    ];
    expect(await call('get_import_impact', { rows })).toMatchObject({ mode: 'update', updated: 1, inserted: 0, skipped: 1, valuesReplaced: 2 });
    expect(await call('get_import_impact', { rows, mode: 'upsert' })).toMatchObject({ inserted: 1, skipped: 0 });
    expect(await fails('import_texts', { rows })).toMatch(/get_import_impact/);
    expect(await fails('import_texts', { rows: [{ textId, text: [{ locale: 'zz', text: 'x' }] }], confirmed: true })).toBe(
      'rows[0]: text[0]: Locale "zz" not found (list_locales shows the codes)'
    );

    expect(await call('import_texts', { rows, mode: 'upsert', confirmed: true })).toEqual({
      mode: 'upsert',
      updated: 1,
      inserted: 1,
      skipped: 0,
    });
    const read = await call('get_text', { textIds: [textId, 9001] });
    expect(read.texts[0]).toMatchObject({ name: 'ui.yes', text: { 'x-source': { 'other/other': 'Yes!' }, es: { 'other/other': 'Sí' } } });
    expect(read.texts[1].text['x-source']).toEqual({ 'other/other': 'New' });
  });
});

describe('MCP tools: properties and tags', () => {
  it('defines, assigns and sets properties; irreversible deletes need confirmation', async () => {
    const unnamed = await call('create_property', { appliesTo: 'conversation' });
    expect(unnamed).toMatchObject({ name: 'New Property', type: 'string' });
    await call('delete_property', { propertyId: unnamed.propertyId, confirmed: true });
    const { propertyId } = await call('create_property', { appliesTo: 'node', name: 'Mood', type: 'string' });
    const { predefinedValueId: happy } = await call('add_predefined_value', { propertyId, value: 'happy' });
    const { predefinedValueId: sad } = await call('add_predefined_value', { propertyId, value: 'sad' });
    await call('rename_property', { propertyId, name: 'Emotion' });
    expect((await call('list_properties')).properties).toEqual([
      {
        propertyId,
        name: 'Emotion',
        appliesTo: 'node',
        type: 'string',
        predefinedValues: [
          { predefinedValueId: happy, value: 'happy' },
          { predefinedValueId: sad, value: 'sad' },
        ],
      },
    ]);

    const { conversationId } = await newConversation();
    const { nodes: [a] } = await call('add_nodes', { conversationId, nodes: [{}] });
    const { propertyValueId } = await call('assign_property', { target: 'node', ownerId: a.nodeId, propertyId });
    expect(await fails('assign_property', { target: 'conversation', ownerId: conversationId, propertyId })).toMatch(/.+/);
    await call('set_property_value', { target: 'node', propertyValueId, predefinedValueId: sad });
    expect((await call('get_properties', { target: 'node', ownerId: a.nodeId })).properties).toEqual([
      { propertyValueId, propertyId, name: 'Emotion', predefinedValueId: sad },
    ]);
    await call('set_property_value', { target: 'node', propertyValueId, value: 'calm' });
    expect((await call('get_properties', { target: 'node', ownerId: a.nodeId })).properties[0].value).toBe('calm');
    expect(await fails('set_property_value', { target: 'node', propertyValueId })).toMatch(/either/);

    await call('set_property_value', { target: 'node', propertyValueId, predefinedValueId: happy });
    expect((await call('get_delete_impact', { what: 'predefined_value', id: happy })).lost).toEqual({ properties: 1 });
    expect(await fails('delete_predefined_value', { predefinedValueId: happy })).toMatch(/cannot be undone/);
    await call('delete_predefined_value', { predefinedValueId: happy, confirmed: true });

    await call('unassign_property', { target: 'node', propertyValueId });
    expect((await call('get_properties', { target: 'node', ownerId: a.nodeId })).properties).toEqual([]);
    await undo();
    expect((await call('get_properties', { target: 'node', ownerId: a.nodeId })).properties.length).toBe(1);

    expect((await call('get_delete_impact', { what: 'property', id: propertyId })).lost).toEqual({
      values: 1,
      nodeProperties: 1,
      conversationProperties: 0,
    });
    await call('delete_property', { propertyId, confirmed: true });
    expect((await call('list_properties')).properties).toEqual([]);
  });

  it('creates tags, tags conversations and texts, and deletes tags with confirmation', async () => {
    const { conversationId } = await newConversation();
    const { categoryId } = await call('create_tag_category', { kind: 'conversation', name: 'Chapter' });
    const { tagValueId } = await call('create_tag_value', { kind: 'conversation', categoryId, name: 'First' });
    await call('set_tag', { kind: 'conversation', id: conversationId, categoryId, tagValueId });
    expect((await row<any>(TABLE_CONVERSATIONS, conversationId))![`tag_category_${categoryId}`]).toBe(tagValueId);

    const text = await call('create_tag_category', { kind: 'text', name: 'Status' });
    const final = await call('create_tag_value', { kind: 'text', categoryId: text.categoryId, name: 'Final' });
    const { textId } = await call('create_text', { name: 'k' });
    expect(await fails('set_tag', { kind: 'text', id: textId, categoryId: text.categoryId, tagValueId: 999 })).toMatch(/.+/);
    await call('set_tag', { kind: 'text', id: textId, categoryId: text.categoryId, tagValueId: final.tagValueId });
    expect((await call('get_text', { textIds: [textId] })).texts[0].tags).toEqual({ [text.categoryId]: final.tagValueId });

    await call('rename_tag_category', { kind: 'conversation', categoryId, name: 'Act' });
    await call('rename_tag_value', { kind: 'conversation', tagValueId, name: 'One' });
    expect(await fails('rename_tag_value', { kind: 'text', tagValueId: 999, name: 'x' })).toBe('Tag value 999 not found');
    expect(await call('list_tags')).toEqual({
      conversation: [{ categoryId, name: 'Act', values: [{ tagValueId, name: 'One' }] }],
      text: [{ categoryId: text.categoryId, name: 'Status', values: [{ tagValueId: final.tagValueId, name: 'Final' }] }],
    });

    expect(await fails('get_delete_impact', { what: 'tag_value', id: tagValueId })).toMatch(/tagKind/);
    expect(
      (await call('get_delete_impact', { what: 'tag_value', id: tagValueId, tagKind: 'conversation' })).lost
    ).toEqual({ assignments: 1 });
    await call('delete_tag_value', { kind: 'conversation', tagValueId, confirmed: true });
    expect((await row<any>(TABLE_CONVERSATIONS, conversationId))![`tag_category_${categoryId}`]).toBeNull();

    expect(
      (await call('get_delete_impact', { what: 'tag_category', id: text.categoryId, tagKind: 'text' })).lost
    ).toEqual({ values: 1, assignments: 1 });
    expect(await fails('delete_tag_category', { kind: 'text', categoryId: text.categoryId })).toMatch(/cannot be undone/);
    await call('delete_tag_category', { kind: 'text', categoryId: text.categoryId, confirmed: true });
    expect((await call('list_tags')).text).toEqual([]);
  });
});

describe('MCP tools: export', () => {
  it('exports snapshots to the configured path', async () => {
    expect(await fails('export_snapshot')).toMatch(/No snapshot output path/);
    await snapshotOutputPath.setSnapshotOutputPath('Export');
    const { conversationId } = await newConversation();
    await call('add_nodes', { conversationId, nodes: [{ voiceText: 'Hi' }] });

    const result = await call('export_snapshot');
    expect(result).toMatchObject({ outputPath: 'Export', localesWritten: 1, localesUnchanged: 0 });
    expect(testBridge.dataFiles.has('Export/locales/x-source.gsb')).toBe(true);
    expect(testBridge.dataFiles.has('Export/manifest.json')).toBe(true);

    // Nothing changed: the locale file is skipped
    expect(await call('export_snapshot')).toMatchObject({ localesWritten: 0, localesUnchanged: 1 });
  });
});
