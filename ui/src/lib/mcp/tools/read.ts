/**
 * Read-only tools: browse conversations and read a conversation's graph.
 * Definitions: MCP_TOOL_DEFINITIONS in @gamescript/shared.
 */

import {
  GENDER_CATEGORIES,
  isTagCategoryColumn,
  localeIdToColumns,
  PLURAL_CATEGORIES,
  query,
  tagCategoryColumnToId,
  DB_DEFAULT_LOCALE_ID,
  TABLE_CONVERSATION_PROPERTIES,
  TABLE_EDGES,
  TABLE_NODE_PROPERTIES,
  TABLE_NODES,
  type ConversationProperty,
  type Edge,
  type Locale,
  type Localization,
  type NodeProperty,
} from '@gamescript/shared';
import {
  actors,
  common,
  conversations,
  conversationTagCategories,
  conversationTagValues,
  localizations,
  localizationTagCategories,
  localizationTagValues,
  locales,
  nodes,
  propertyTemplates,
  propertyValues,
} from '$lib/crud';
import { get } from 'svelte/store';
import { connectedDatabase } from '$lib/stores/connection.js';
import { findLocaleByCode, requireActor, requireConversation } from '../lookups.js';
import {
  McpInputError,
  optionalBoolean,
  optionalInt,
  optionalIntArray,
  optionalString,
  optionalStringArray,
  requireEnum,
  requireInt,
} from '../registry.js';
import { PROPERTY_TARGETS, propertyTypeName, TAG_KINDS, tagCrud } from './properties.js';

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
  const database = get(connectedDatabase);
  return {
    database:
      database?.type === 'sqlite'
        ? { type: 'sqlite', path: database.filepath ?? null }
        : database?.type === 'postgres'
          ? { type: 'postgres', host: database.host ?? null, port: database.port ?? null, database: database.database ?? null }
          : null,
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

  const conversation = await requireConversation(conversationId);
  const extraLocaleId = localeCode === undefined ? null : (await findLocaleByCode(localeCode)).id;

  const conversationNodes = await nodes.getByParent(conversationId);
  const conversationEdges = await common.fetchRowsRaw<Edge>(
    TABLE_EDGES,
    query<Edge>().where('parent').eq(conversationId).build()
  );
  const texts = new Map((await localizations.getByParent(conversationId)).map((l) => [l.id, l]));
  const actorNames = new Map((await actors.getAll()).map((a) => [a.id, a.name]));

  // A NULL column can arrive as null or be missing (Rider's database bridge leaves it out)
  const text = (localizationId: number | null | undefined) => {
    if (localizationId == null) return undefined;
    const loc = texts.get(localizationId);
    return {
      textId: localizationId,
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

// ============================================================================
// Actors, locales, text
// ============================================================================

export async function listActors(): Promise<unknown> {
  return {
    actors: (await actors.getAll()).map((a) => ({
      actorId: a.id,
      name: a.name,
      color: a.color ?? null,
      gender: a.grammatical_gender ?? null,
      notes: a.notes ?? null,
      localizedNameTextId: a.localized_name ?? null,
    })),
  };
}

export async function listLocales(): Promise<unknown> {
  return {
    locales: (await locales.getAll()).map((l) => ({
      localeId: l.id,
      code: l.name,
      source: l.id === DB_DEFAULT_LOCALE_ID,
      localizedNameTextId: l.localized_name ?? null,
    })),
  };
}

/** Non-empty forms of one localization in one locale, keyed "plural/gender". */
function formsIn(localization: Localization, localeId: number): Record<string, string> {
  const columns = localeIdToColumns(localeId);
  const forms: Record<string, string> = {};
  for (const plural of PLURAL_CATEGORIES) {
    for (const gender of GENDER_CATEGORIES) {
      const value = (localization as Record<string, unknown>)[columns.form(plural, gender)];
      if (typeof value === 'string' && value !== '') forms[`${plural}/${gender}`] = value;
    }
  }
  return forms;
}

/** Tag assignments of a row, keyed by category id. */
function tagsOf(row: Record<string, unknown>): Record<number, number> {
  const tags: Record<number, number> = {};
  for (const [column, value] of Object.entries(row)) {
    const categoryId = isTagCategoryColumn(column) ? tagCategoryColumnToId(column) : null;
    if (categoryId !== null && typeof value === 'number') tags[categoryId] = value;
  }
  return tags;
}

const TEXT_PAGE_SIZE = 200;

export async function getText(args: Record<string, unknown>): Promise<unknown> {
  const textIds = optionalIntArray(args, 'textIds');
  const conversationId = optionalInt(args, 'conversationId');
  const standalone = optionalBoolean(args, 'standalone') ?? false;
  const codes = optionalStringArray(args, 'locales');
  const offset = optionalInt(args, 'offset') ?? 0;
  if ([textIds !== undefined, conversationId !== undefined, standalone].filter(Boolean).length !== 1) {
    throw new McpInputError('Give exactly one of "textIds", "conversationId" or "standalone": true');
  }

  let rows: Localization[];
  if (textIds !== undefined) {
    const found = await localizations.getByIdsChunked(textIds);
    const missing = textIds.find((id) => !found.has(id));
    if (missing !== undefined) throw new McpInputError(`Text ${missing} not found`);
    rows = textIds.map((id) => found.get(id)!);
  } else if (conversationId !== undefined) {
    await requireConversation(conversationId);
    rows = await localizations.getByParent(conversationId);
  } else {
    rows = (await localizations.getAll()).filter((l) => l.parent == null && !l.is_system_created);
  }
  rows.sort((a, b) => a.id - b.id);

  const wanted: Locale[] = codes === undefined ? await locales.getAll() : await Promise.all(codes.map(findLocaleByCode));
  const page = rows.slice(offset, offset + TEXT_PAGE_SIZE);
  return {
    total: rows.length,
    offset,
    ...(offset + page.length < rows.length ? { nextOffset: offset + page.length } : {}),
    texts: page.map((l) => ({
      textId: l.id,
      name: l.name ?? null,
      conversationId: l.parent ?? null,
      systemOwned: Boolean(l.is_system_created),
      subjectActorId: l.subject_actor ?? null,
      subjectGender: l.subject_gender ?? null,
      templated: Boolean(l.is_templated),
      tags: tagsOf(l),
      text: Object.fromEntries(wanted.map((locale) => [locale.name, formsIn(l, locale.id)])),
    })),
  };
}

// ============================================================================
// Properties and tags
// ============================================================================

export async function listProperties(): Promise<unknown> {
  const templates = await propertyTemplates.getAll();
  const values = await propertyValues.getAll();
  return {
    properties: templates.map((t) => ({
      propertyId: t.id,
      name: t.name,
      appliesTo: t.parent === TABLE_NODES.id ? 'node' : 'conversation',
      type: propertyTypeName(t.type),
      predefinedValues: values
        .filter((v) => v.template_id === t.id)
        .map((v) => ({ predefinedValueId: v.id, value: propertyValues.getRawValue(v, t.type) ?? null })),
    })),
  };
}

export async function getProperties(args: Record<string, unknown>): Promise<unknown> {
  const target = requireEnum(args, 'target', PROPERTY_TARGETS);
  const ownerId = requireInt(args, 'ownerId');
  const rows: Array<NodeProperty | ConversationProperty> =
    target === 'node'
      ? await common.fetchRowsRaw<NodeProperty>(TABLE_NODE_PROPERTIES, query<NodeProperty>().where('parent').eq(ownerId).build())
      : await common.fetchRowsRaw<ConversationProperty>(
          TABLE_CONVERSATION_PROPERTIES,
          query<ConversationProperty>().where('parent').eq(ownerId).build()
        );
  const templates = new Map((await propertyTemplates.getAll()).map((t) => [t.id, t]));
  return {
    target,
    ownerId,
    properties: rows.map((p) => {
      const template = templates.get(p.template);
      return {
        propertyValueId: p.id,
        propertyId: p.template,
        name: template?.name ?? null,
        ...(p.is_reference
          ? { predefinedValueId: p.reference_value ?? null }
          : { value: template ? (propertyValues.getRawValue({ ...p, template_id: p.template }, template.type) ?? null) : null }),
      };
    }),
  };
}

export async function listTags(): Promise<unknown> {
  const describe = async (
    categories: { getAll(): Promise<Array<{ id: number; name: string }>> },
    values: { getAll(): Promise<Array<{ id: number; name: string; category_id: number }>> }
  ) => {
    const allValues = await values.getAll();
    return (await categories.getAll()).map((c) => ({
      categoryId: c.id,
      name: c.name,
      values: allValues.filter((v) => v.category_id === c.id).map((v) => ({ tagValueId: v.id, name: v.name })),
    }));
  };
  return {
    conversation: await describe(conversationTagCategories, conversationTagValues),
    text: await describe(localizationTagCategories, localizationTagValues),
  };
}

// ============================================================================
// Impact of deletes that cannot be undone
// ============================================================================

const IMPACT_KINDS = ['conversation', 'actor', 'tag_category', 'tag_value', 'property', 'predefined_value'] as const;

export async function getDeleteImpact(args: Record<string, unknown>): Promise<unknown> {
  const what = requireEnum(args, 'what', IMPACT_KINDS);
  const id = requireInt(args, 'id');
  switch (what) {
    case 'conversation': {
      const conversation = await requireConversation(id);
      const impact = await conversations.getPermanentDeleteImpact(id);
      return {
        what,
        id,
        name: conversation.name,
        lost: impact,
        note: 'Everything in the conversation is deleted, including its code file. Cannot be undone.',
      };
    }
    case 'actor': {
      const actor = await requireActor(id);
      return {
        what,
        id,
        name: actor.name,
        lost: await actors.getRemovalImpact(id),
        note: 'Nodes spoken by this actor move to the default actor; texts lose it as subject. Cannot be undone.',
      };
    }
    case 'tag_category':
    case 'tag_value': {
      const kind = requireEnum(args, 'tagKind', TAG_KINDS);
      const crud = tagCrud(kind);
      if (what === 'tag_category') {
        const category = await crud.categories.getById(id);
        if (!category) throw new McpInputError(`Tag category ${id} not found`);
        return {
          what,
          id,
          name: category.name,
          lost: await crud.categories.getRemovalImpact(id),
          note: 'The category, its values and every assignment are deleted. Cannot be undone.',
        };
      }
      const value = await crud.values.getById(id);
      if (!value) throw new McpInputError(`Tag value ${id} not found`);
      return {
        what,
        id,
        name: value.name,
        lost: await crud.values.getRemovalImpact(id),
        note: 'Rows tagged with this value lose the tag. Cannot be undone.',
      };
    }
    case 'property': {
      const template = await propertyTemplates.getById(id);
      if (!template) throw new McpInputError(`Property ${id} not found`);
      return {
        what,
        id,
        name: template.name,
        lost: await propertyTemplates.getRemovalImpact(id),
        note: 'The property, its predefined values and every node/conversation value are deleted. Cannot be undone.',
      };
    }
    case 'predefined_value': {
      if (!(await propertyValues.getById(id))) throw new McpInputError(`Predefined value ${id} not found`);
      return {
        what,
        id,
        lost: await propertyValues.getRemovalImpact([id]),
        note: 'Properties using this value are left with no value. Cannot be undone.',
      };
    }
  }
}
