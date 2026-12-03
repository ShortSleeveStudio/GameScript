/**
 * The tools GameScript's MCP server offers to Claude.
 *
 * Definitions live here (pure data) so the IDE extension can list them without the
 * GameScript panel being open; the implementations live in the UI (ui/src/lib/mcp), which
 * runs them through the crud layer. Every definition here must have an implementation there
 * (checked by ui/src/test/mcp-tools.test.ts).
 *
 * Annotations: read tools are readOnlyHint. Changes that can be undone in the editor
 * (Ctrl+Z) are destructiveHint: false; only changes that cannot be undone are
 * destructiveHint: true, and those also require "confirmed": true.
 */

import type { McpToolDefinition, McpToolInputSchema } from '../types/messages.js';

/** Instructions sent to MCP clients when they connect. */
export const MCP_SERVER_INSTRUCTIONS =
  'GameScript is a dialogue editor. These tools read and change the GameScript project open in ' +
  'the user\'s IDE: conversations are graphs of nodes (dialogue lines or logic) joined by ' +
  'connections, starting from a root node. Every change goes through the same rules as the ' +
  'editor, shows up live in the GameScript panel, and can be undone there (Ctrl+Z), except the ' +
  'tools marked destructive. Before calling one of those, call get_delete_impact, tell the user ' +
  'what will be lost, and pass "confirmed": true only after they agree. ' +
  'Text (dialogue lines, actor and locale names, other strings) is stored as texts with a textId; ' +
  'each text has a value per locale and, where a language needs it, per plural/gender form. ' +
  'Text written without a locale goes to the source language. Conditions and actions are ' +
  'methods in the conversation\'s code file: enable one with set_node_code, then edit the method ' +
  'it names in that file. If a tool reports that no database is open, ask the user to connect one ' +
  'in the GameScript panel.';

// ============================================================================
// Schema helpers
// ============================================================================

const int = (description: string) => ({ type: 'integer', description });
const num = (description: string) => ({ type: 'number', description });
const str = (description: string) => ({ type: 'string', description });
const bool = (description: string) => ({ type: 'boolean', description });
const nullable = (type: string, description: string) => ({ type: [type, 'null'], description });
const oneOf = (values: readonly string[], description: string) => ({ type: 'string', enum: values, description });
const listOf = (items: unknown, description: string) => ({ type: 'array', items, description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});
const input = (properties: Record<string, unknown> = {}, required: string[] = []): McpToolInputSchema =>
  object(properties, required) as McpToolInputSchema;

const READ = { readOnlyHint: true, openWorldHint: false };
/** Adds content; undoable. */
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Changes or removes content; undoable in the editor. */
const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Cannot be undone; requires "confirmed": true. */
const IRREVERSIBLE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const CONFIRMED = {
  type: 'boolean',
  const: true,
  description: 'Must be true, and only after the user agreed to what get_delete_impact reported',
};
const PLURALS = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
const GENDERS = ['other', 'masculine', 'feminine', 'neuter'] as const;
const ACTOR_GENDERS = ['other', 'masculine', 'feminine', 'neuter', 'dynamic'] as const;
const PROPERTY_TARGET = oneOf(['node', 'conversation'], 'Whether the owner is a node or a conversation');
const TAG_KIND = oneOf(['conversation', 'text'], 'Conversation tags or text tags');
const POSITION = {
  x: num('Graph x position (give with y; omitted: placed after the existing nodes)'),
  y: num('Graph y position (give with x)'),
};

const TEXT_VALUE = object(
  {
    locale: str('Locale code (default: source)'),
    plural: oneOf(PLURALS, 'Plural form (default "other")'),
    gender: oneOf(GENDERS, 'Gender form (default "other")'),
    text: nullable('string', 'The text (null clears)'),
  },
  ['text']
);
const IMPORT_INPUT = input(
  {
    rows: listOf(
      object(
        {
          textId: int('Text id'),
          name: str('Key/name'),
          conversationId: nullable('integer', 'Conversation (null: none)'),
          text: listOf(TEXT_VALUE, 'Values to write'),
        },
        ['textId', 'text']
      ),
      'Texts to write'
    ),
    mode: oneOf(['update', 'upsert'], 'Default "update"'),
  },
  ['rows']
);

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  // ==========================================================================
  // Read
  // ==========================================================================
  {
    name: 'list_conversations',
    title: 'List conversations',
    description:
      'List the conversations in the open GameScript project (id, name, node count), and which ' +
      'database is open (check it is the project the user means). ' +
      'Deleted conversations (in the bin) are left out unless includeDeleted is true.',
    inputSchema: input({ includeDeleted: bool('Also list conversations in the bin') }),
    annotations: READ,
  },
  {
    name: 'get_conversation_graph',
    title: 'Get conversation graph',
    description:
      'Read one conversation: its nodes (type, actor, text, conditions/actions, position) and ' +
      'the connections between them. Text is the source-language text; pass a locale code ' +
      '(e.g. "fr") to also get that locale\'s text. The root node is where the conversation ' +
      'starts; dialogue nodes have text, logic nodes do not. A node with hasCondition/hasAction ' +
      'has a method in the conversation\'s code file (conv_<id>).',
    inputSchema: input(
      {
        conversationId: int('Conversation id (from list_conversations)'),
        locale: str('Optional locale code to include translated text for'),
      },
      ['conversationId']
    ),
    annotations: READ,
  },
  {
    name: 'get_text',
    title: 'Get text',
    description:
      'Read texts with every locale and plural/gender form that has a value (keyed "plural/gender", ' +
      'e.g. "other/other"), plus name, subject, templated flag and tags. Give exactly one of ' +
      'textIds, conversationId (all texts of a conversation, including its nodes\') or ' +
      'standalone: true (texts not in any conversation). Returns up to 200 at a time; pass ' +
      'nextOffset as offset for more.',
    inputSchema: input({
      textIds: listOf({ type: 'integer' }, 'Text ids'),
      conversationId: int('All texts of this conversation'),
      standalone: bool('Texts that belong to no conversation'),
      locales: listOf({ type: 'string' }, 'Only these locale codes (default: all)'),
      offset: int('Start position for paging'),
    }),
    annotations: READ,
  },
  {
    name: 'list_actors',
    title: 'List actors',
    description: 'List actors (who speaks a node): id, name, color, grammatical gender.',
    inputSchema: input(),
    annotations: READ,
  },
  {
    name: 'list_locales',
    title: 'List locales',
    description: 'List locales (languages): id and code. The source locale holds the original text.',
    inputSchema: input(),
    annotations: READ,
  },
  {
    name: 'list_properties',
    title: 'List properties',
    description:
      'List property definitions (custom fields for nodes or conversations): id, name, what they ' +
      'apply to, type, and predefined values to choose from.',
    inputSchema: input(),
    annotations: READ,
  },
  {
    name: 'get_properties',
    title: 'Get properties',
    description: 'Read the property values assigned to one node or conversation.',
    inputSchema: input({ target: PROPERTY_TARGET, ownerId: int('Node or conversation id') }, ['target', 'ownerId']),
    annotations: READ,
  },
  {
    name: 'list_tags',
    title: 'List tags',
    description: 'List tag categories and their values, for conversations and for texts.',
    inputSchema: input(),
    annotations: READ,
  },
  {
    name: 'get_delete_impact',
    title: 'Get delete impact',
    description:
      'What a delete that cannot be undone would destroy. Call before any destructive tool and ' +
      'show the result to the user.',
    inputSchema: input(
      {
        what: oneOf(
          ['conversation', 'actor', 'tag_category', 'tag_value', 'property', 'predefined_value'],
          'Kind of item; conversation means a permanent delete'
        ),
        id: int('Id of the item'),
        tagKind: { ...TAG_KIND, description: 'Required for tag_category and tag_value: conversation tags or text tags' },
      },
      ['what', 'id']
    ),
    annotations: READ,
  },

  {
    name: 'get_import_impact',
    title: 'Get import impact',
    description:
      'What import_texts would do with the same rows and mode: texts updated, inserted and ' +
      'skipped, and how many existing values would be replaced. Call before import_texts and ' +
      'show the result to the user.',
    inputSchema: IMPORT_INPUT,
    annotations: READ,
  },

  // ==========================================================================
  // Conversations
  // ==========================================================================
  {
    name: 'create_conversation',
    title: 'Create conversation',
    description:
      'Create a conversation with its root node. Layout options default to the user\'s settings; ' +
      'with auto-layout on, node positions are computed from the connections.',
    inputSchema: input({
      name: str('Name (default "New Conversation")'),
      notes: str('Notes'),
      autoLayout: bool('Lay out nodes automatically'),
      verticalLayout: bool('Lay out top to bottom instead of left to right'),
    }),
    annotations: ADD,
  },
  {
    name: 'update_conversation',
    title: 'Update conversation',
    description: 'Change a conversation\'s name, notes or layout options. Only the fields given change.',
    inputSchema: input(
      {
        conversationId: int('Conversation id'),
        name: str('New name'),
        notes: nullable('string', 'Notes (null clears)'),
        autoLayout: bool('Lay out nodes automatically'),
        verticalLayout: bool('Lay out top to bottom'),
      },
      ['conversationId']
    ),
    annotations: EDIT,
  },
  {
    name: 'set_conversation_deleted',
    title: 'Move conversation to or from the bin',
    description:
      'Move a conversation to the bin (deleted: true) or restore it (deleted: false). Content is kept; ' +
      'use permanently_delete_conversation to destroy it.',
    inputSchema: input({ conversationId: int('Conversation id'), deleted: bool('true: to the bin; false: restore') }, [
      'conversationId',
      'deleted',
    ]),
    annotations: EDIT,
  },
  {
    name: 'permanently_delete_conversation',
    title: 'Permanently delete conversation',
    description:
      'Permanently delete a conversation in the bin with all its nodes, connections, texts, ' +
      'properties and code file. Cannot be undone: call get_delete_impact (what: "conversation") ' +
      'first and confirm with the user.',
    inputSchema: input({ conversationId: int('Conversation id (must be in the bin)'), confirmed: CONFIRMED }, [
      'conversationId',
      'confirmed',
    ]),
    annotations: IRREVERSIBLE,
  },

  // ==========================================================================
  // Nodes and connections
  // ==========================================================================
  {
    name: 'add_nodes',
    title: 'Add nodes',
    description:
      'Add nodes to a conversation (one undo step, plus one per logic node). Dialogue nodes have voice text (the spoken ' +
      'line) and response text (what the player picks, if it differs); text goes to the source ' +
      'language. Logic nodes have no text. Returns node ids and their text ids. Connect them with ' +
      'connect_nodes.',
    inputSchema: input(
      {
        conversationId: int('Conversation id'),
        nodes: listOf(
          object({
            type: oneOf(['dialogue', 'logic'], 'Default dialogue'),
            actorId: int('Speaking actor (default: the default actor)'),
            voiceText: str('Spoken line'),
            responseText: str('Player choice text'),
            ...POSITION,
          }),
          'Nodes to add'
        ),
      },
      ['conversationId', 'nodes']
    ),
    annotations: ADD,
  },
  {
    name: 'update_nodes',
    title: 'Update nodes',
    description:
      'Change nodes\' actor, notes, prevent-response flag or position in one undo step. Only the ' +
      'fields given change. Change text with set_text (node text ids are in get_conversation_graph).',
    inputSchema: input(
      {
        updates: listOf(
          object(
            {
              nodeId: int('Node id'),
              actorId: int('Speaking actor'),
              notes: nullable('string', 'Notes (null clears)'),
              preventResponse: bool('Skip showing the response text'),
              ...POSITION,
            },
            ['nodeId']
          ),
          'Node changes'
        ),
      },
      ['updates']
    ),
    annotations: EDIT,
  },
  {
    name: 'set_node_type',
    title: 'Set node type',
    description:
      'Turn a node into a dialogue or logic node. Becoming logic deletes its text; becoming ' +
      'dialogue gives it new, empty text. The root node cannot change.',
    inputSchema: input({ nodeId: int('Node id'), type: oneOf(['dialogue', 'logic'], 'New type') }, ['nodeId', 'type']),
    annotations: EDIT,
  },
  {
    name: 'connect_nodes',
    title: 'Connect nodes',
    description:
      'Add connections from source to target nodes (same conversation). Hidden connections are ' +
      'followed at runtime but not shown as choices. Priority orders choices (higher first).',
    inputSchema: input(
      {
        connections: listOf(
          object(
            {
              source: int('Source node id'),
              target: int('Target node id'),
              type: oneOf(['default', 'hidden'], 'Default "default"'),
              priority: int('Default 0'),
            },
            ['source', 'target']
          ),
          'Connections to add'
        ),
      },
      ['connections']
    ),
    annotations: ADD,
  },
  {
    name: 'update_connections',
    title: 'Update connections',
    description: 'Change connections\' type, priority or notes in one undo step.',
    inputSchema: input(
      {
        updates: listOf(
          object(
            {
              connectionId: int('Connection id'),
              type: oneOf(['default', 'hidden'], 'Connection type'),
              priority: int('Priority'),
              notes: nullable('string', 'Notes (null clears)'),
            },
            ['connectionId']
          ),
          'Connection changes'
        ),
      },
      ['updates']
    ),
    annotations: EDIT,
  },
  {
    name: 'delete_graph_items',
    title: 'Delete nodes and connections',
    description:
      'Delete nodes (with their connections, text, properties and condition/action code) and ' +
      'connections, in one undo step. The root node cannot be deleted.',
    inputSchema: input({
      nodeIds: listOf({ type: 'integer' }, 'Nodes to delete'),
      connectionIds: listOf({ type: 'integer' }, 'Connections to delete'),
    }),
    annotations: EDIT,
  },
  {
    name: 'set_node_code',
    title: 'Enable or disable a condition/action',
    description:
      'Add (enabled: true) or remove a node\'s condition or action method in the conversation\'s ' +
      'code file. Returns the method name and file; edit the method body there. Removing deletes ' +
      'the method\'s code (undo restores it). Needs a code folder set in GameScript settings.',
    inputSchema: input(
      {
        nodeId: int('Node id'),
        kind: oneOf(['condition', 'action'], 'Condition (decides if the node is available) or action (runs on it)'),
        enabled: bool('true: add the method; false: remove it'),
      },
      ['nodeId', 'kind', 'enabled']
    ),
    annotations: EDIT,
  },

  // ==========================================================================
  // Actors and locales
  // ==========================================================================
  {
    name: 'create_actor',
    title: 'Create actor',
    description: 'Create an actor. Its localized name is a text (localizedNameTextId) you can translate with set_text.',
    inputSchema: input({
      name: str('Name (default "New Actor")'),
      color: str('Color as #rrggbb (default: one picked at random)'),
      gender: oneOf(ACTOR_GENDERS, 'Grammatical gender, used to pick gendered text forms (default "other")'),
      notes: str('Notes'),
    }),
    annotations: ADD,
  },
  {
    name: 'update_actor',
    title: 'Update actor',
    description: 'Change an actor\'s name, color, grammatical gender or notes.',
    inputSchema: input(
      {
        actorId: int('Actor id'),
        name: str('Name'),
        color: str('Color as #rrggbb'),
        gender: oneOf(ACTOR_GENDERS, 'Grammatical gender'),
        notes: nullable('string', 'Notes (null clears)'),
      },
      ['actorId']
    ),
    annotations: EDIT,
  },
  {
    name: 'delete_actor',
    title: 'Delete actor',
    description:
      'Delete an actor; its nodes move to the default actor. Cannot be undone: call ' +
      'get_delete_impact (what: "actor") first and confirm with the user.',
    inputSchema: input({ actorId: int('Actor id'), confirmed: CONFIRMED }, ['actorId', 'confirmed']),
    annotations: IRREVERSIBLE,
  },
  {
    name: 'create_locale',
    title: 'Create locale',
    description: 'Add a locale (language) by code, e.g. "fr" or "pt-BR".',
    inputSchema: input({ code: str('Locale code') }, ['code']),
    annotations: ADD,
  },
  {
    name: 'rename_locale',
    title: 'Rename locale',
    description: 'Change a locale\'s code.',
    inputSchema: input({ localeId: int('Locale id'), code: str('New code') }, ['localeId', 'code']),
    annotations: EDIT,
  },
  {
    name: 'delete_locale',
    title: 'Delete locale',
    description: 'Delete a locale and its text in every row (undo brings it back). The source and primary locales cannot be deleted.',
    inputSchema: input({ localeId: int('Locale id') }, ['localeId']),
    annotations: EDIT,
  },

  // ==========================================================================
  // Text
  // ==========================================================================
  {
    name: 'create_text',
    title: 'Create text',
    description:
      'Create a standalone text (e.g. UI strings, or text referenced from code), optionally in a ' +
      'conversation. Node text is created with the node; do not use this for it. With text, ' +
      'this is two undo steps (create, then set text).',
    inputSchema: input({
      name: str('Key/name to find it by'),
      conversationId: int('Conversation it belongs to (default none)'),
      text: str('Source-language text'),
      subjectActorId: int('Actor whose gender picks gendered forms'),
      subjectGender: oneOf(GENDERS, 'Fixed gender for gendered forms (instead of subjectActorId)'),
      templated: bool('Text contains {placeholders} filled in at runtime'),
    }),
    annotations: ADD,
  },
  {
    name: 'update_text',
    title: 'Update text settings',
    description:
      'Change a text\'s name, conversation, subject (actor or fixed gender; at most one) or ' +
      'templated flag. Change the words themselves with set_text.',
    inputSchema: input(
      {
        textId: int('Text id'),
        name: str('Key/name'),
        conversationId: nullable('integer', 'Conversation (null: none)'),
        subjectActorId: nullable('integer', 'Subject actor (null clears)'),
        subjectGender: { type: ['string', 'null'], enum: [...GENDERS, null], description: 'Fixed gender (null clears)' },
        templated: bool('Text contains {placeholders}'),
      },
      ['textId']
    ),
    annotations: EDIT,
  },
  {
    name: 'set_text',
    title: 'Set text',
    description:
      'Write text values in one undo step. Each change sets one text in one locale (default: the ' +
      'source locale) and one plural/gender form (default "other"/"other", the form used when no ' +
      'other applies). null clears the value.',
    inputSchema: input(
      {
        changes: listOf(
          object(
            {
              textId: int('Text id (e.g. a node\'s voiceText.textId)'),
              text: nullable('string', 'The text (null clears)'),
              locale: str('Locale code (default: source)'),
              plural: oneOf(PLURALS, 'Plural form (default "other")'),
              gender: oneOf(GENDERS, 'Gender form (default "other")'),
            },
            ['textId', 'text']
          ),
          'Text changes'
        ),
      },
      ['changes']
    ),
    annotations: EDIT,
  },
  {
    name: 'delete_text',
    title: 'Delete text',
    description: 'Delete a standalone text. Text owned by a node, actor or locale cannot be deleted on its own.',
    inputSchema: input({ textId: int('Text id') }, ['textId']),
    annotations: EDIT,
  },

  {
    name: 'import_texts',
    title: 'Import texts',
    description:
      'Write many texts at once by id, like a CSV import: name, conversation and text values. ' +
      'Mode "update" changes existing texts and skips unknown ids; "upsert" also creates texts ' +
      'with the given ids. Prefer set_text, which can be undone. Cannot be undone: call ' +
      'get_import_impact first and confirm with the user.',
    inputSchema: {
      ...IMPORT_INPUT,
      properties: { ...IMPORT_INPUT.properties, confirmed: CONFIRMED },
      required: ['rows', 'confirmed'],
    },
    annotations: IRREVERSIBLE,
  },

  // ==========================================================================
  // Properties
  // ==========================================================================
  {
    name: 'create_property',
    title: 'Create property',
    description:
      'Define a custom property for nodes or conversations. Add predefined values with ' +
      'add_predefined_value to make it a choice list.',
    inputSchema: input(
      {
        appliesTo: PROPERTY_TARGET,
        name: str('Name (default "New Property")'),
        type: oneOf(['string', 'integer', 'decimal', 'boolean'], 'Value type (default string)'),
      },
      ['appliesTo']
    ),
    annotations: ADD,
  },
  {
    name: 'rename_property',
    title: 'Rename property',
    description: 'Rename a property definition.',
    inputSchema: input({ propertyId: int('Property id'), name: str('New name') }, ['propertyId', 'name']),
    annotations: EDIT,
  },
  {
    name: 'add_predefined_value',
    title: 'Add predefined value',
    description:
      'Add a value to a property\'s choice list (converted to the property\'s type). With a value, ' +
      'this is two undo steps (add, then set).',
    inputSchema: input(
      { propertyId: int('Property id'), value: { type: ['string', 'number'], description: 'The value (default: a placeholder)' } },
      ['propertyId']
    ),
    annotations: ADD,
  },
  {
    name: 'delete_property',
    title: 'Delete property',
    description:
      'Delete a property definition, its predefined values and every node/conversation value of it. ' +
      'Cannot be undone: call get_delete_impact (what: "property") first and confirm with the user.',
    inputSchema: input({ propertyId: int('Property id'), confirmed: CONFIRMED }, ['propertyId', 'confirmed']),
    annotations: IRREVERSIBLE,
  },
  {
    name: 'delete_predefined_value',
    title: 'Delete predefined value',
    description:
      'Delete a predefined value; properties using it are left with no value. Cannot be undone: call ' +
      'get_delete_impact (what: "predefined_value") first and confirm with the user.',
    inputSchema: input({ predefinedValueId: int('Predefined value id'), confirmed: CONFIRMED }, [
      'predefinedValueId',
      'confirmed',
    ]),
    annotations: IRREVERSIBLE,
  },
  {
    name: 'assign_property',
    title: 'Assign property',
    description:
      'Give a node or conversation a property. It starts on the first predefined value, or empty. ' +
      'Returns propertyValueId for set_property_value.',
    inputSchema: input(
      { target: PROPERTY_TARGET, ownerId: int('Node or conversation id'), propertyId: int('Property id') },
      ['target', 'ownerId', 'propertyId']
    ),
    annotations: ADD,
  },
  {
    name: 'set_property_value',
    title: 'Set property value',
    description:
      'Set an assigned property to one of its predefined values (predefinedValueId) or to a custom ' +
      'value (value, converted to the property\'s type). Give exactly one.',
    inputSchema: input(
      {
        target: PROPERTY_TARGET,
        propertyValueId: int('Assigned property id (from assign_property or get_properties)'),
        predefinedValueId: int('Predefined value id'),
        value: { type: ['string', 'number', 'boolean', 'null'], description: 'Custom value' },
      },
      ['target', 'propertyValueId']
    ),
    annotations: EDIT,
  },
  {
    name: 'unassign_property',
    title: 'Unassign property',
    description: 'Remove a property from a node or conversation.',
    inputSchema: input({ target: PROPERTY_TARGET, propertyValueId: int('Assigned property id') }, [
      'target',
      'propertyValueId',
    ]),
    annotations: EDIT,
  },

  // ==========================================================================
  // Tags
  // ==========================================================================
  {
    name: 'create_tag_category',
    title: 'Create tag category',
    description: 'Add a tag category for conversations or texts.',
    inputSchema: input({ kind: TAG_KIND, name: str('Category name') }, ['kind', 'name']),
    annotations: ADD,
  },
  {
    name: 'create_tag_value',
    title: 'Create tag value',
    description: 'Add a value to a tag category.',
    inputSchema: input({ kind: TAG_KIND, categoryId: int('Tag category id'), name: str('Value name') }, [
      'kind',
      'categoryId',
      'name',
    ]),
    annotations: ADD,
  },
  {
    name: 'rename_tag_category',
    title: 'Rename tag category',
    description: 'Rename a tag category.',
    inputSchema: input({ kind: TAG_KIND, categoryId: int('Tag category id'), name: str('New name') }, [
      'kind',
      'categoryId',
      'name',
    ]),
    annotations: EDIT,
  },
  {
    name: 'rename_tag_value',
    title: 'Rename tag value',
    description: 'Rename a tag value.',
    inputSchema: input({ kind: TAG_KIND, tagValueId: int('Tag value id'), name: str('New name') }, [
      'kind',
      'tagValueId',
      'name',
    ]),
    annotations: EDIT,
  },
  {
    name: 'set_tag',
    title: 'Set tag',
    description: 'Tag a conversation or text with a value of a category, or clear that category with null.',
    inputSchema: input(
      {
        kind: TAG_KIND,
        id: int('Conversation id or text id'),
        categoryId: int('Tag category id'),
        tagValueId: nullable('integer', 'Tag value id in that category (null clears)'),
      },
      ['kind', 'id', 'categoryId', 'tagValueId']
    ),
    annotations: EDIT,
  },
  {
    name: 'delete_tag_category',
    title: 'Delete tag category',
    description:
      'Delete a tag category, its values and every assignment. Cannot be undone: call ' +
      'get_delete_impact (what: "tag_category") first and confirm with the user.',
    inputSchema: input({ kind: TAG_KIND, categoryId: int('Tag category id'), confirmed: CONFIRMED }, [
      'kind',
      'categoryId',
      'confirmed',
    ]),
    annotations: IRREVERSIBLE,
  },
  {
    name: 'delete_tag_value',
    title: 'Delete tag value',
    description:
      'Delete a tag value; rows tagged with it lose the tag. Cannot be undone: call ' +
      'get_delete_impact (what: "tag_value") first and confirm with the user.',
    inputSchema: input({ kind: TAG_KIND, tagValueId: int('Tag value id'), confirmed: CONFIRMED }, [
      'kind',
      'tagValueId',
      'confirmed',
    ]),
    annotations: IRREVERSIBLE,
  },

  // ==========================================================================
  // Export
  // ==========================================================================
  {
    name: 'export_snapshot',
    title: 'Export snapshot',
    description:
      'Write the runtime snapshot files (one .gsb per locale and manifest.json) to the snapshot ' +
      'output path set in GameScript settings, like Ctrl+S in the editor. Unchanged locales are skipped.',
    inputSchema: input(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];
