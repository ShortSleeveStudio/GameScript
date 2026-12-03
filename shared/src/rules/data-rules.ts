/**
 * Data integrity rules for GameScript entities.
 *
 * These are pure checks with no database access. The CRUD layer loads the rows
 * a rule needs and calls these before writing, so every caller (UI panels,
 * graph, grids, and any automation such as an MCP server) gets the same rules.
 *
 * Every check throws a DataRuleError when a rule is broken.
 */

import {
  ACTOR_GENDERS,
  EDGE_TYPES,
  GENDER_CATEGORIES,
  NODE_TYPE_ROOT,
  PROPERTY_TYPES,
  PROPERTY_TYPE_BOOLEAN,
  PROPERTY_TYPE_DECIMAL,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_STRING,
  TABLE_CONVERSATIONS,
  TABLE_NODES,
  isTagCategoryColumn,
  tagCategoryColumnToId,
} from '../types/constants.js';
import type {
  Actor,
  BaseTagValue,
  Conversation,
  Edge,
  Locale,
  Localization,
  Node,
  PropertyTemplate,
  PropertyValue,
} from '../types/entities.js';

// ============================================================================
// Error
// ============================================================================

export class DataRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataRuleError';
  }
}

function fail(message: string): never {
  throw new DataRuleError(message);
}

// ============================================================================
// Helpers
// ============================================================================

/** Compare column values. Booleans may arrive as 0/1 from SQLite. */
export function sameColumnValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return Boolean(a) === Boolean(b);
  return (a ?? null) === (b ?? null);
}

/**
 * Throw if any of `fields` present in `next` differs from `current`.
 * `reasons` gives a per-field explanation (e.g. which API to use instead).
 */
function assertUnchanged<T extends object>(
  entity: string,
  current: T,
  next: Partial<T>,
  fields: readonly (keyof T)[],
  reasons: Partial<Record<keyof T, string>> = {}
): void {
  for (const field of fields) {
    if (!(field in next)) continue;
    if (!sameColumnValue(current[field], next[field])) {
      const reason = reasons[field];
      fail(`Cannot change ${entity} ${String(field)}${reason ? `: ${reason}` : ''}`);
    }
  }
}

/**
 * How an update is being applied.
 * restoring: undo is putting back a value that was stored before (it may predate the
 * format rules, e.g. an older locale code with a trailing space). Format checks are
 * skipped; integrity checks (immutable columns, uniqueness, references) still apply.
 */
export interface RuleMode {
  restoring?: boolean;
}

/** Names shown as labels or exported as keys (properties, tag categories, tag values) cannot be blank. */
export function checkName(entity: string, name: unknown): void {
  if (typeof name !== 'string' || !name.trim()) fail(`${entity} name cannot be empty`);
}

// ============================================================================
// Conversations
// ============================================================================

/** Nodes, edges and pasted content can only be added to a live conversation. */
export function checkConversationWritable(
  conversation: Conversation | null,
  conversationId: number
): asserts conversation is Conversation {
  if (!conversation) fail(`Conversation ${conversationId} not found`);
  if (conversation.is_deleted) fail(`Conversation ${conversationId} is deleted`);
}

export function checkConversationUpdate(current: Conversation, next: Partial<Conversation>): void {
  assertUnchanged('conversation', current, next, ['is_system_created']);
  if (current.is_system_created && 'is_deleted' in next && !sameColumnValue(current.is_deleted, next.is_deleted)) {
    fail('Cannot delete or restore a system conversation');
  }
}

export function checkConversationDeletable(
  conversation: Conversation | null,
  conversationId: number
): asserts conversation is Conversation {
  if (!conversation) fail(`Conversation ${conversationId} not found`);
  if (conversation.is_system_created) fail('Cannot delete a system conversation');
}

/** Only conversations in the bin (soft-deleted) can be deleted permanently. */
export function checkConversationPermanentlyDeletable(
  conversation: Conversation | null,
  conversationId: number
): asserts conversation is Conversation {
  checkConversationDeletable(conversation, conversationId);
  if (!conversation.is_deleted) {
    fail(`Conversation ${conversationId} is not in the bin; delete it first, then delete it permanently`);
  }
}

// ============================================================================
// Nodes
// ============================================================================

const NODE_IMMUTABLE_FIELDS = [
  'parent',
  'type',
  'voice_text',
  'ui_response_text',
  'has_condition',
  'has_action',
  'is_system_created',
] as const satisfies readonly (keyof Node)[];

/** Positions come from the graph canvas; anything else (NaN, strings) breaks layout and export. */
export function checkNodePosition(node: Partial<Pick<Node, 'position_x' | 'position_y'>>): void {
  for (const axis of ['position_x', 'position_y'] as const) {
    if (axis in node && (typeof node[axis] !== 'number' || !Number.isFinite(node[axis]))) {
      fail(`Node ${axis} must be a finite number`);
    }
  }
}

export function checkNodeUpdate(current: Node, next: Partial<Node>, mode: RuleMode = {}): void {
  if (!mode.restoring) checkNodePosition(next);
  assertUnchanged('node', current, next, NODE_IMMUTABLE_FIELDS, {
    type: 'use nodes.updateType',
    voice_text: 'node text localizations are owned by the node',
    ui_response_text: 'node text localizations are owned by the node',
    has_condition: 'use enableMethod/disableMethod so the code stays in sync',
    has_action: 'use enableMethod/disableMethod so the code stays in sync',
  });
}

export function checkNodesDeletable(nodes: Node[]): void {
  if (nodes.some((n) => n.type === NODE_TYPE_ROOT.name)) {
    fail('Cannot delete a root node');
  }
}

/** Conditions and actions live in code files, so a code folder is required and root nodes have none. */
export function checkNodeMethodEnable(
  node: Node | null,
  nodeId: number,
  codeOutputFolder: string | null
): asserts node is Node {
  if (!node) fail(`Node ${nodeId} not found`);
  if (node.type === NODE_TYPE_ROOT.name) fail('Root nodes cannot have conditions or actions');
  if (!codeOutputFolder?.trim()) fail('Set a code output folder before enabling conditions or actions');
}

// ============================================================================
// Edges
// ============================================================================

export const EDGE_PRIORITY_MIN = 0;
export const EDGE_PRIORITY_MAX = 255;

const EDGE_TYPE_NAMES: ReadonlySet<string> = new Set(EDGE_TYPES.map((t) => t.name));

function checkEdgeFields(edge: Partial<Pick<Edge, 'type' | 'priority'>>): void {
  if (edge.type !== undefined && !EDGE_TYPE_NAMES.has(edge.type)) {
    fail(`Invalid edge type "${edge.type}"`);
  }
  if (edge.priority !== undefined) {
    const p = edge.priority;
    if (!Number.isInteger(p) || p < EDGE_PRIORITY_MIN || p > EDGE_PRIORITY_MAX) {
      fail(`Edge priority must be an integer from ${EDGE_PRIORITY_MIN} to ${EDGE_PRIORITY_MAX}`);
    }
  }
}

export interface EdgeEndpoints {
  conversation: Conversation | null;
  source: Node | null;
  target: Node | null;
}

export function checkEdgeCreate(
  edge: Pick<Edge, 'parent' | 'source' | 'target'> & Partial<Pick<Edge, 'type' | 'priority'>>,
  { conversation, source, target }: EdgeEndpoints
): void {
  checkConversationWritable(conversation, edge.parent);
  if (edge.source === edge.target) fail('A node cannot connect to itself');
  if (!source) fail(`Source node ${edge.source} not found`);
  if (!target) fail(`Target node ${edge.target} not found`);
  if (source.parent !== edge.parent || target.parent !== edge.parent) {
    fail('Both nodes must belong to the edge\'s conversation');
  }
  if (target.type === NODE_TYPE_ROOT.name) fail('A root node cannot be the target of a connection');
  checkEdgeFields(edge);
}

export function checkEdgeUpdate(current: Edge, next: Partial<Edge>, mode: RuleMode = {}): void {
  assertUnchanged('edge', current, next, ['parent', 'source', 'target'], {
    source: 'delete the edge and create a new one',
    target: 'delete the edge and create a new one',
  });
  if (!mode.restoring) checkEdgeFields(next);
}

// ============================================================================
// Actors
// ============================================================================

const ACTOR_GENDER_SET: ReadonlySet<string> = new Set(ACTOR_GENDERS);

export function checkActorGender(gender: string | undefined): void {
  if (gender !== undefined && !ACTOR_GENDER_SET.has(gender)) {
    fail(`Invalid grammatical gender "${gender}"`);
  }
}

/** Actor colors come from a color picker (#rrggbb) and are exported for the runtimes to parse. */
export function checkActorColor(color: string | undefined): void {
  if (color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(color)) {
    fail(`Actor color must be #rrggbb, not "${color}"`);
  }
}

export function checkActorUpdate(current: Actor, next: Partial<Actor>, mode: RuleMode = {}): void {
  assertUnchanged('actor', current, next, ['localized_name', 'is_system_created']);
  if (mode.restoring) return;
  checkActorGender(next.grammatical_gender);
  checkActorColor(next.color);
}

export function checkActorDeletable(actor: Actor | null, actorId: number): asserts actor is Actor {
  if (!actor) fail(`Actor ${actorId} not found`);
  if (actor.is_system_created) fail('Cannot delete the default actor');
}

// ============================================================================
// Project settings
// ============================================================================

const CODE_TEMPLATES: ReadonlySet<string> = new Set(['unity', 'godot', 'unreal']);

export function checkCodeTemplate(template: unknown): void {
  if (typeof template !== 'string' || !CODE_TEMPLATES.has(template)) {
    fail(`Code template must be unity, godot or unreal, not "${String(template)}"`);
  }
}

/**
 * Code and snapshot folders are picked from a dialog that only returns paths inside the
 * workspace, relative to it ('.' for the root). Snapshot export writes there unchecked.
 */
export function checkWorkspaceRelativePath(label: string, value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} cannot be empty`);
  const path = value.trim();
  if (/^([\\/]|[A-Za-z]:)/.test(path)) fail(`${label} must be relative to the workspace`);
  if (path.split(/[\\/]/).includes('..')) fail(`${label} must stay inside the workspace`);
}

// ============================================================================
// Locales
// ============================================================================

/** Characters that cannot appear in a file name on Windows, macOS or Linux. */
const UNSAFE_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/;

/**
 * Locale codes name the exported snapshot files (locales/<code>.gsb), so they must be
 * non-empty, safe as a file name, and unique (case-insensitive).
 */
/** A locale code names its exported snapshot file (locales/<code>.gsb), so it must be a safe file name. */
export function checkLocaleFileName(name: string): void {
  const trimmed = (name ?? '').trim();
  if (!trimmed) fail('Locale name cannot be empty');
  if (UNSAFE_FILE_NAME.test(trimmed) || trimmed === '.' || trimmed === '..') {
    fail(`Locale "${trimmed}" contains characters that cannot be used in a file name`);
  }
}

export function checkLocaleName(name: string, existing: Pick<Locale, 'id' | 'name'>[], selfId: number | null): void {
  const trimmed = (name ?? '').trim();
  if (!trimmed) fail('Locale name cannot be empty');
  if (trimmed !== name) fail(`Locale "${trimmed}" cannot start or end with spaces`);
  if (UNSAFE_FILE_NAME.test(trimmed) || trimmed === '.' || trimmed === '..') {
    fail(`Locale "${trimmed}" contains characters that cannot be used in a file name`);
  }
  checkLocaleNameUnique(trimmed, existing, selfId);
}

/** No other locale uses this code (compared trimmed and case-insensitively). */
export function checkLocaleNameUnique(name: string, existing: Pick<Locale, 'id' | 'name'>[], selfId: number | null): void {
  const lower = (name ?? '').trim().toLowerCase();
  if (existing.some((l) => l.id !== selfId && (l.name ?? '').trim().toLowerCase() === lower)) {
    fail(`Locale "${(name ?? '').trim()}" already exists`);
  }
}

export function checkLocaleUpdate(
  current: Locale,
  next: Partial<Locale>,
  allLocales: Pick<Locale, 'id' | 'name'>[],
  mode: RuleMode = {}
): void {
  if (current.is_system_created) fail('Cannot update a system locale');
  assertUnchanged('locale', current, next, ['localized_name', 'is_system_created']);
  if ('name' in next && !sameColumnValue(current.name, next.name)) {
    if (mode.restoring) checkLocaleNameUnique(next.name as string, allLocales, current.id);
    else checkLocaleName(next.name as string, allLocales, current.id);
  }
}

export function checkLocaleDeletable(
  locale: Locale | null,
  localeId: number,
  principalLocaleId: number | null
): asserts locale is Locale {
  if (!locale) fail(`Locale ${localeId} not found`);
  if (locale.is_system_created) fail('Cannot delete a system locale');
  if (principalLocaleId === localeId) {
    fail('Cannot delete the primary locale. Set another locale as primary first.');
  }
}

// ============================================================================
// Localizations
// ============================================================================

const GENDER_SET: ReadonlySet<string> = new Set(GENDER_CATEGORIES);

/** Gender subject: at most one of subject_actor / subject_gender, and the actor must exist. */
export function checkLocalizationSubject(
  row: Partial<Pick<Localization, 'subject_actor' | 'subject_gender'>>,
  subjectActorExists: boolean
): void {
  const actor = row.subject_actor ?? null;
  const gender = row.subject_gender ?? null;
  if (actor !== null && gender !== null) {
    fail('A localization subject is either an actor or a gender, not both');
  }
  if (gender !== null && !GENDER_SET.has(gender)) fail(`Invalid subject gender "${gender}"`);
  if (actor !== null && !subjectActorExists) fail(`Subject actor ${actor} not found`);
}

/**
 * @param ownerActorId - id of the actor whose localized_name this is, or null.
 *   An actor's name localization always uses that actor as its subject.
 */
export function checkLocalizationUpdate(
  current: Localization,
  next: Partial<Localization>,
  ownerActorId: number | null
): void {
  assertUnchanged('localization', current, next, ['is_system_created']);
  if (current.is_system_created) {
    assertUnchanged('localization', current, next, ['parent'], {
      parent: 'it is owned by a node, actor or locale',
    });
  }
  // Only when the subject is being changed, so older rows with another subject can still be edited
  if (ownerActorId !== null && ('subject_actor' in next || 'subject_gender' in next)) {
    const merged = { ...current, ...next };
    if (merged.subject_actor !== ownerActorId || (merged.subject_gender ?? null) !== null) {
      fail('An actor name localization must use its actor as the subject');
    }
  }
}

export function checkLocalizationDeletable(
  localization: Localization | null,
  localizationId: number
): asserts localization is Localization {
  if (!localization) fail(`Localization ${localizationId} not found`);
  if (localization.is_system_created) {
    fail('Cannot delete a localization owned by a node, actor or locale');
  }
}

// ============================================================================
// Tags
// ============================================================================

/** Every tag_category_N column must be null or hold a tag value of category N. */
export function checkTagAssignments(
  row: object,
  valuesById: ReadonlyMap<number, Pick<BaseTagValue, 'id' | 'category_id'>>
): void {
  for (const [column, raw] of Object.entries(row)) {
    if (!isTagCategoryColumn(column) || raw === null || raw === undefined) continue;
    const categoryId = tagCategoryColumnToId(column);
    const value = valuesById.get(Number(raw));
    if (!value) fail(`Tag value ${String(raw)} not found`);
    if (value.category_id !== categoryId) {
      fail(`Tag value ${value.id} does not belong to tag category ${categoryId}`);
    }
  }
}

/** Ids referenced by tag columns in a row, for loading before checkTagAssignments. */
export function getTagValueIds(row: object): number[] {
  const ids: number[] = [];
  for (const [column, raw] of Object.entries(row)) {
    if (isTagCategoryColumn(column) && raw !== null && raw !== undefined) ids.push(Number(raw));
  }
  return ids;
}

export function checkTagValueUpdate(current: BaseTagValue, next: Partial<BaseTagValue>, mode: RuleMode = {}): void {
  assertUnchanged('tag value', current, next, ['category_id']);
  if ('name' in next && !mode.restoring) checkName('Tag value', next.name);
}

export function checkTagCategoryUpdate(next: object, mode: RuleMode = {}): void {
  if ('name' in next && !mode.restoring) checkName('Tag category', (next as { name?: unknown }).name);
}

// ============================================================================
// Properties
// ============================================================================

const PROPERTY_TYPE_IDS: ReadonlySet<number> = new Set(PROPERTY_TYPES.map((t) => t.id));
const PROPERTY_ENTITY_TABLE_IDS: ReadonlySet<number> = new Set([TABLE_NODES.id, TABLE_CONVERSATIONS.id]);

export function checkPropertyTemplateCreate(template: Pick<PropertyTemplate, 'parent' | 'type' | 'name'>): void {
  checkName('Property', template.name);
  if (!PROPERTY_ENTITY_TABLE_IDS.has(template.parent)) {
    fail(`Properties cannot be defined for table ${template.parent}`);
  }
  if (!PROPERTY_TYPE_IDS.has(template.type)) fail(`Invalid property type ${template.type}`);
}

export function checkPropertyTemplateUpdate(
  current: PropertyTemplate,
  next: Partial<PropertyTemplate>,
  mode: RuleMode = {}
): void {
  assertUnchanged('property', current, next, ['parent']);
  if ('name' in next && !mode.restoring) checkName('Property', next.name);
  if (next.type !== undefined && !PROPERTY_TYPE_IDS.has(next.type)) fail(`Invalid property type ${next.type}`);
}

/** Predefined values: never for boolean templates, and the column for the template's type must be set. */
export function checkPropertyValue(
  value: Partial<Pick<PropertyValue, 'template_id' | 'value_string' | 'value_integer' | 'value_decimal' | 'value_boolean'>>,
  template: PropertyTemplate | null
): void {
  if (!template) fail(`Property ${value.template_id} not found`);
  switch (template.type) {
    case PROPERTY_TYPE_BOOLEAN.id:
      fail('Boolean properties do not have predefined values');
      break;
    case PROPERTY_TYPE_STRING.id:
      if (typeof value.value_string !== 'string' || !value.value_string.trim()) {
        fail('String property values need a non-empty value_string');
      }
      break;
    case PROPERTY_TYPE_INTEGER.id:
      if (!Number.isInteger(value.value_integer)) fail('Integer property values need an integer value_integer');
      break;
    case PROPERTY_TYPE_DECIMAL.id:
      if (typeof value.value_decimal !== 'number' || Number.isNaN(value.value_decimal)) {
        fail('Decimal property values need value_decimal');
      }
      break;
  }
}

export function checkPropertyValueUpdate(current: PropertyValue, next: Partial<PropertyValue>): void {
  assertUnchanged('property value', current, next, ['template_id']);
}

interface PropertyAssignment {
  template: number;
  is_reference: boolean;
  reference_value: number | null;
}

/**
 * A node or conversation property must use a template defined for its entity type,
 * and a reference must point at one of that template's predefined values.
 */
export function checkPropertyAssignment(
  property: PropertyAssignment,
  template: PropertyTemplate | null,
  entityTableId: number,
  referenceValue: PropertyValue | null
): void {
  if (!template) fail(`Property ${property.template} not found`);
  if (template.parent !== entityTableId) fail(`Property "${template.name}" is not defined for this kind of item`);
  if (property.is_reference) {
    // An empty reference is what deleting the predefined value leaves behind (ON DELETE SET NULL).
    // It is a valid stored state: export skips it and the editor shows it as unset.
    if (property.reference_value === null || property.reference_value === undefined) return;
    if (!referenceValue || referenceValue.template_id !== template.id) {
      fail(`Value ${property.reference_value} is not a predefined value of property "${template.name}"`);
    }
  } else if (property.reference_value !== null && property.reference_value !== undefined) {
    fail('A custom property value cannot also set reference_value');
  }
}

export function checkPropertyUpdate(
  current: { parent: number; template: number },
  next: Partial<{ parent: number; template: number }>
): void {
  assertUnchanged('property', current, next, ['parent', 'template']);
}
