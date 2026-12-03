/**
 * Write tools for properties (templates, predefined values, node/conversation values) and tags.
 * Definitions: MCP_TOOL_DEFINITIONS in @gamescript/shared. Every change goes through crud.
 */

import { PROPERTY_TYPES, TABLE_CONVERSATIONS, TABLE_NODES, type PropertyTemplate } from '@gamescript/shared';
import {
  conversationProperties,
  conversations,
  conversationTagCategories,
  conversationTagValues,
  localizations,
  localizationTagCategories,
  localizationTagValues,
  nodeProperties,
  propertyTemplates,
  propertyValues,
} from '$lib/crud';
import type { PropertyValueChange } from '$lib/crud/crud-property-assignments.js';
import {
  McpInputError,
  optionalEnum,
  optionalInt,
  optionalString,
  requireConfirmation,
  requireEnum,
  requireInt,
  requireString,
} from '../registry.js';

export const PROPERTY_TARGETS = ['node', 'conversation'] as const;
export const PROPERTY_TYPE_NAMES = ['string', 'integer', 'decimal', 'boolean'] as const;
export const TAG_KINDS = ['conversation', 'text'] as const;

export function propertyTypeName(typeId: number): string {
  return PROPERTY_TYPES.find((t) => t.id === typeId)?.name.toLowerCase() ?? 'unknown';
}

function propertyTypeId(name: (typeof PROPERTY_TYPE_NAMES)[number]): number {
  return PROPERTY_TYPES.find((t) => t.name.toLowerCase() === name)!.id;
}

async function requireTemplate(id: number): Promise<PropertyTemplate> {
  const template = await propertyTemplates.getById(id);
  if (!template) throw new McpInputError(`Property ${id} not found`);
  return template;
}

// ============================================================================
// Property templates and predefined values
// ============================================================================

export async function createPropertyTemplate(args: Record<string, unknown>): Promise<unknown> {
  const appliesTo = requireEnum(args, 'appliesTo', PROPERTY_TARGETS);
  const type = optionalEnum(args, 'type', PROPERTY_TYPE_NAMES) ?? 'string';
  const template = await propertyTemplates.create({
    parent: appliesTo === 'node' ? TABLE_NODES.id : TABLE_CONVERSATIONS.id,
    name: optionalString(args, 'name'),
    type: propertyTypeId(type),
  });
  return { propertyId: template.id, name: template.name, appliesTo, type };
}

export async function renamePropertyTemplate(args: Record<string, unknown>): Promise<unknown> {
  const stored = await requireTemplate(requireInt(args, 'propertyId'));
  const updated = await propertyTemplates.updateOne(stored, { ...stored, name: requireString(args, 'name') });
  return { propertyId: updated.id, name: updated.name };
}

export async function addPredefinedValue(args: Record<string, unknown>): Promise<unknown> {
  const propertyId = requireInt(args, 'propertyId');
  const input = args.value;
  if (input !== undefined && typeof input !== 'string' && typeof input !== 'number') {
    throw new McpInputError('"value" must be a string or a number');
  }
  await requireTemplate(propertyId);
  let value = await propertyValues.createDefault(propertyId);
  if (input !== undefined) value = await propertyValues.setValueFromInput(value.id, input);
  return { predefinedValueId: value.id };
}

export async function deletePropertyTemplate(args: Record<string, unknown>): Promise<unknown> {
  const propertyId = requireInt(args, 'propertyId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "property")');
  await requireTemplate(propertyId);
  await propertyTemplates.remove(propertyId, confirmed);
  return { propertyId, deleted: true };
}

export async function deletePredefinedValue(args: Record<string, unknown>): Promise<unknown> {
  const predefinedValueId = requireInt(args, 'predefinedValueId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "predefined_value")');
  if (!(await propertyValues.getById(predefinedValueId))) {
    throw new McpInputError(`Predefined value ${predefinedValueId} not found`);
  }
  await propertyValues.remove(predefinedValueId, confirmed);
  return { predefinedValueId, deleted: true };
}

// ============================================================================
// Property values on nodes and conversations
// ============================================================================

export async function addProperty(args: Record<string, unknown>): Promise<unknown> {
  const target = requireEnum(args, 'target', PROPERTY_TARGETS);
  const ownerId = requireInt(args, 'ownerId');
  const propertyId = requireInt(args, 'propertyId');
  const row =
    target === 'node'
      ? await nodeProperties.add(ownerId, propertyId)
      : await conversationProperties.add(ownerId, propertyId);
  return { propertyValueId: row.id, target, ownerId, propertyId };
}

export async function setPropertyValue(args: Record<string, unknown>): Promise<unknown> {
  const target = requireEnum(args, 'target', PROPERTY_TARGETS);
  const propertyValueId = requireInt(args, 'propertyValueId');
  const predefinedValueId = optionalInt(args, 'predefinedValueId');
  const hasValue = 'value' in args;
  if ((predefinedValueId !== undefined) === hasValue) {
    throw new McpInputError('Give either "predefinedValueId" or "value"');
  }
  const value = args.value;
  if (hasValue && value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
    throw new McpInputError('"value" must be a string, number, boolean or null');
  }
  const change: PropertyValueChange =
    predefinedValueId !== undefined
      ? { kind: 'reference', valueId: predefinedValueId }
      : { kind: 'custom', value: value as string | number | boolean | null };
  const row =
    target === 'node'
      ? await nodeProperties.setValue(propertyValueId, change)
      : await conversationProperties.setValue(propertyValueId, change);
  return { propertyValueId: row.id, target };
}

export async function removeProperty(args: Record<string, unknown>): Promise<unknown> {
  const target = requireEnum(args, 'target', PROPERTY_TARGETS);
  const propertyValueId = requireInt(args, 'propertyValueId');
  if (target === 'node') await nodeProperties.remove(propertyValueId);
  else await conversationProperties.remove(propertyValueId);
  return { propertyValueId, target, removed: true };
}

// ============================================================================
// Tags
// ============================================================================

export function tagCrud(kind: (typeof TAG_KINDS)[number]) {
  return kind === 'conversation'
    ? { categories: conversationTagCategories, values: conversationTagValues }
    : { categories: localizationTagCategories, values: localizationTagValues };
}

export async function createTagCategory(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const category = await tagCrud(kind).categories.create(requireString(args, 'name'));
  return { kind, categoryId: category.id, name: category.name };
}

export async function createTagValue(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const value = await tagCrud(kind).values.create(requireInt(args, 'categoryId'), requireString(args, 'name'));
  return { kind, tagValueId: value.id, categoryId: value.category_id, name: value.name };
}

export async function renameTagCategory(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const categoryId = requireInt(args, 'categoryId');
  const crud = tagCrud(kind).categories;
  const stored = await crud.getById(categoryId);
  if (!stored) throw new McpInputError(`Tag category ${categoryId} not found`);
  const updated = await crud.updateOne(stored, { ...stored, name: requireString(args, 'name') });
  return { kind, categoryId, name: updated.name };
}

export async function renameTagValue(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const tagValueId = requireInt(args, 'tagValueId');
  const crud = tagCrud(kind).values;
  const stored = await crud.getById(tagValueId);
  if (!stored) throw new McpInputError(`Tag value ${tagValueId} not found`);
  const updated = await crud.updateOne(stored, { ...stored, name: requireString(args, 'name') });
  return { kind, tagValueId, name: updated.name };
}

export async function setTag(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const id = requireInt(args, 'id');
  const categoryId = requireInt(args, 'categoryId');
  if (!('tagValueId' in args)) throw new McpInputError('"tagValueId" is required (null clears the tag)');
  const valueId = args.tagValueId === null ? null : requireInt(args, 'tagValueId');
  if (kind === 'conversation') await conversations.setTag(id, categoryId, valueId);
  else await localizations.setTag(id, categoryId, valueId);
  return { kind, id, categoryId, tagValueId: valueId };
}

export async function deleteTagCategory(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const categoryId = requireInt(args, 'categoryId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "tag_category")');
  const crud = tagCrud(kind).categories;
  if (!(await crud.getById(categoryId))) throw new McpInputError(`Tag category ${categoryId} not found`);
  await crud.remove(categoryId, confirmed);
  return { kind, categoryId, deleted: true };
}

export async function deleteTagValue(args: Record<string, unknown>): Promise<unknown> {
  const kind = requireEnum(args, 'kind', TAG_KINDS);
  const tagValueId = requireInt(args, 'tagValueId');
  const confirmed = requireConfirmation(args, 'get_delete_impact (what: "tag_value")');
  const crud = tagCrud(kind).values;
  if (!(await crud.getById(tagValueId))) throw new McpInputError(`Tag value ${tagValueId} not found`);
  await crud.remove(tagValueId, confirmed);
  return { kind, tagValueId, deleted: true };
}
