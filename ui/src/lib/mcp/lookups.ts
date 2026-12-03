/**
 * Lookups shared by the MCP tools: rows by id or code, with errors Claude can act on.
 * All reads go through the crud layer.
 */

import type { Actor, Conversation, Edge, Locale, Localization, Node } from '@gamescript/shared';
import { TABLE_EDGES, query } from '@gamescript/shared';
import { actors, common, conversations, locales, localizations, nodes } from '$lib/crud';
import { McpInputError } from './registry.js';

export async function requireConversation(id: number): Promise<Conversation> {
  const conversation = await conversations.getById(id);
  if (!conversation) throw new McpInputError(`Conversation ${id} not found`);
  return conversation;
}

export async function requireNode(id: number): Promise<Node> {
  const node = await nodes.getById(id);
  if (!node) throw new McpInputError(`Node ${id} not found`);
  return node;
}

export async function requireEdge(id: number): Promise<Edge> {
  const [edge] = await common.fetchRowsRaw<Edge>(TABLE_EDGES, query<Edge>().where('id').eq(id).build());
  if (!edge) throw new McpInputError(`Connection ${id} not found`);
  return edge;
}

export async function requireActor(id: number): Promise<Actor> {
  const actor = await actors.getById(id);
  if (!actor) throw new McpInputError(`Actor ${id} not found`);
  return actor;
}

export async function requireLocalization(id: number): Promise<Localization> {
  const localization = await localizations.getById(id);
  if (!localization) throw new McpInputError(`Text ${id} not found`);
  return localization;
}

export async function requireLocale(id: number): Promise<Locale> {
  const locale = await locales.getById(id);
  if (!locale) throw new McpInputError(`Locale ${id} not found`);
  return locale;
}

/** A locale by its code (case-insensitive). */
export async function findLocaleByCode(code: string): Promise<Locale> {
  const wanted = code.trim().toLowerCase();
  const match = (await locales.getAll()).find((l) => l.name.trim().toLowerCase() === wanted);
  if (!match) throw new McpInputError(`Locale "${code}" not found (list_locales shows the codes)`);
  return match;
}
