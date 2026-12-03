/**
 * Read-only tools: browse conversations and read a conversation's graph.
 * Definitions: MCP_TOOL_DEFINITIONS in @gamescript/shared.
 */

import {
  localeIdToColumns,
  query,
  DB_DEFAULT_LOCALE_ID,
  TABLE_EDGES,
  type Edge,
  type Localization,
} from '@gamescript/shared';
import { actors, common, conversations, localizations, locales, nodes } from '$lib/crud';
import { McpInputError, optionalBoolean, optionalString, requireInt } from '../registry.js';

/** Text of a localization in one locale's default form (other/other), or null. */
function textIn(localization: Localization | undefined, localeId: number): string | null {
  if (!localization) return null;
  const value = (localization as Record<string, unknown>)[localeIdToColumns(localeId).default];
  return typeof value === 'string' && value !== '' ? value : null;
}

export async function listConversations(args: Record<string, unknown>): Promise<unknown> {
  const includeDeleted = optionalBoolean(args, 'includeDeleted') ?? false;
  const all = await conversations.getAll();
  const allNodes = await nodes.getAll();
  const counts = new Map<number, number>();
  for (const node of allNodes) counts.set(node.parent, (counts.get(node.parent) ?? 0) + 1);
  return {
    conversations: all
      .filter((c) => includeDeleted || !c.is_deleted)
      .map((c) => ({
        id: c.id,
        name: c.name,
        deleted: Boolean(c.is_deleted),
        nodeCount: counts.get(c.id) ?? 0,
        notes: c.notes ?? null,
      })),
  };
}

export async function getConversationGraph(args: Record<string, unknown>): Promise<unknown> {
  const conversationId = requireInt(args, 'conversationId');
  const localeCode = optionalString(args, 'locale');

  const conversation = await conversations.getById(conversationId);
  if (!conversation) throw new McpInputError(`Conversation ${conversationId} not found`);

  let extraLocaleId: number | null = null;
  if (localeCode !== undefined) {
    const match = (await locales.getAll()).find((l) => l.name.trim().toLowerCase() === localeCode.trim().toLowerCase());
    if (!match) throw new McpInputError(`Locale "${localeCode}" not found`);
    extraLocaleId = match.id;
  }

  const conversationNodes = await nodes.getByParent(conversationId);
  const conversationEdges = await common.fetchRowsRaw<Edge>(
    TABLE_EDGES,
    query<Edge>().where('parent').eq(conversationId).build()
  );
  const texts = new Map((await localizations.getByParent(conversationId)).map((l) => [l.id, l]));
  const actorNames = new Map((await actors.getAll()).map((a) => [a.id, a.name]));

  const text = (localizationId: number | null) => {
    if (localizationId === null) return undefined;
    const loc = texts.get(localizationId);
    return {
      localizationId,
      text: textIn(loc, DB_DEFAULT_LOCALE_ID),
      ...(extraLocaleId !== null ? { [`text_${localeCode}`]: textIn(loc, extraLocaleId) } : {}),
    };
  };

  return {
    conversation: {
      id: conversation.id,
      name: conversation.name,
      deleted: Boolean(conversation.is_deleted),
      autoLayout: Boolean(conversation.is_layout_auto),
      verticalLayout: Boolean(conversation.is_layout_vertical),
      notes: conversation.notes ?? null,
    },
    nodes: conversationNodes.map((n) => ({
      id: n.id,
      type: n.type,
      actor: { id: n.actor, name: actorNames.get(n.actor) ?? null },
      voiceText: text(n.voice_text),
      responseText: text(n.ui_response_text),
      hasCondition: Boolean(n.has_condition),
      hasAction: Boolean(n.has_action),
      preventResponse: Boolean(n.is_prevent_response),
      notes: n.notes ?? null,
      position: { x: n.position_x, y: n.position_y },
    })),
    edges: conversationEdges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      type: e.type,
      priority: e.priority,
    })),
  };
}
