import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  type PropertyValue,
  TABLE_PROPERTY_VALUES,
  PROPERTY_TYPE_STRING,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_DECIMAL,
  PROPERTY_TYPE_BOOLEAN,
  TABLE_PROPERTY_TEMPLATES,
  TABLE_NODE_PROPERTIES,
  TABLE_CONVERSATION_PROPERTIES,
  type NodeProperty,
  type ConversationProperty,
  DataRuleError,
  coercePropertyValue,
  propertyValueColumn,
  type PropertyTemplate,
} from '@gamescript/shared';
import { validatePropertyValues } from './crud-rules.js';
import { requireConfirmed, type Confirmed } from './crud-common.js';
import { updateRowsTracked } from './crud-common.js';

// ============================================================================
// Types
// ============================================================================

export interface CreatePropertyValueParams {
  template_id: number;
  value_string?: string | null;
  value_integer?: number | null;
  value_decimal?: number | null;
  value_boolean?: boolean | null;
}

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<PropertyValue[]> {
  return db.select<PropertyValue>(TABLE_PROPERTY_VALUES, query<PropertyValue>().build());
}

export async function getById(id: number): Promise<PropertyValue | null> {
  return db.selectById<PropertyValue>(TABLE_PROPERTY_VALUES, id);
}

export async function getByTemplate(templateId: number): Promise<PropertyValue[]> {
  return db.select<PropertyValue>(
    TABLE_PROPERTY_VALUES,
    query<PropertyValue>().where('template_id').eq(templateId).build()
  );
}

// ============================================================================
// Create
// ============================================================================

export async function create(params: CreatePropertyValueParams): Promise<PropertyValue> {
  await validatePropertyValues([params]);
  const value = await db.insert<PropertyValue>(TABLE_PROPERTY_VALUES, {
    template_id: params.template_id,
    value_string: params.value_string ?? null,
    value_integer: params.value_integer ?? null,
    value_decimal: params.value_decimal ?? null,
    value_boolean: params.value_boolean ?? null,
  });

  const capturedValue = { ...value };

  registerUndoable(
    new Undoable(
      'Create property value',
      async () => {
        await db.delete(TABLE_PROPERTY_VALUES, capturedValue.id);
      },
      async () => {
        await validatePropertyValues([capturedValue]);
        await db.insertWithId<PropertyValue>(TABLE_PROPERTY_VALUES, capturedValue);
      }
    )
  );

  return value;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(
  oldValues: PropertyValue[],
  newValues: PropertyValue[]
): Promise<PropertyValue[]> {
  return updateRowsTracked<PropertyValue>(TABLE_PROPERTY_VALUES, oldValues, newValues, oldValues.length > 1 ? 'Update property values' : 'Update property value');
}

export async function updateOne(
  oldValue: PropertyValue,
  newValue: PropertyValue
): Promise<PropertyValue> {
  const results = await updateMany([oldValue], [newValue]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

/** How many node/conversation properties use these predefined values (they are left with no value). */
export async function getRemovalImpact(valueIds: number[]): Promise<{ properties: number }> {
  if (valueIds.length === 0) return { properties: 0 };
  const nodeProperties = await db.count<NodeProperty>(
    TABLE_NODE_PROPERTIES,
    query<NodeProperty>().where('reference_value').in(valueIds).build()
  );
  const conversationProperties = await db.count<ConversationProperty>(
    TABLE_CONVERSATION_PROPERTIES,
    query<ConversationProperty>().where('reference_value').in(valueIds).build()
  );
  return { properties: nodeProperties + conversationProperties };
}

/** Delete a predefined value. Cannot be undone; see getRemovalImpact. */
export async function remove(valueId: number, options: Confirmed): Promise<void> {
  requireConfirmed(options, 'Deleting a predefined value');
  const value = await db.selectById<PropertyValue>(TABLE_PROPERTY_VALUES, valueId);
  if (!value) throw new Error(`Property value ${valueId} not found`);

  await db.delete(TABLE_PROPERTY_VALUES, valueId);

  // Note: ON DELETE SET NULL on reference_value handles cleanup in node_properties
  // and conversation_properties. Properties referencing this value will have
  // reference_value set to null. UI should detect is_reference=true + reference_value=null
  // as a "broken reference" state.

  // Not undoable - user confirms via modal since this affects all properties using this value
}

/** Delete predefined values. Cannot be undone; see getRemovalImpact. */
export async function removeMany(values: PropertyValue[], options: Confirmed): Promise<void> {
  requireConfirmed(options, 'Deleting predefined values');
  if (values.length === 0) return;

  const ids = values.map((v) => v.id);
  await db.delete(TABLE_PROPERTY_VALUES, ids);

  // Not undoable - destructive operation confirmed by user
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Get the display value for a PropertyValue based on its template type.
 */
export function getDisplayValue(value: PropertyValue, templateType: number): string {
  switch (templateType) {
    case PROPERTY_TYPE_STRING.id:
      return value.value_string ?? '';
    case PROPERTY_TYPE_INTEGER.id:
      return value.value_integer?.toString() ?? '';
    case PROPERTY_TYPE_DECIMAL.id:
      return value.value_decimal?.toString() ?? '';
    case PROPERTY_TYPE_BOOLEAN.id:
      return value.value_boolean ? 'Yes' : 'No';
    default:
      return '';
  }
}

/**
 * Get the raw value for a PropertyValue based on its template type.
 */
export function getRawValue(
  value: PropertyValue,
  templateType: number
): string | number | boolean | null {
  switch (templateType) {
    case PROPERTY_TYPE_STRING.id:
      return value.value_string;
    case PROPERTY_TYPE_INTEGER.id:
      return value.value_integer;
    case PROPERTY_TYPE_DECIMAL.id:
      return value.value_decimal;
    case PROPERTY_TYPE_BOOLEAN.id:
      return value.value_boolean;
    default:
      return null;
  }
}

// ============================================================================
// Editing (the conversion the template inspector used to do inline)
// ============================================================================

/** Default value for a new predefined value of each type. Boolean properties have none. */
const DEFAULT_PREDEFINED_INPUT: Record<number, string | number> = {
  [PROPERTY_TYPE_STRING.id]: 'New Value',
  [PROPERTY_TYPE_INTEGER.id]: 0,
  [PROPERTY_TYPE_DECIMAL.id]: 0,
};

async function getTemplateType(templateId: number): Promise<number> {
  const template = await db.selectById<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, templateId);
  if (!template) throw new DataRuleError(`Property ${templateId} not found`);
  return template.type;
}

/** Add a predefined value with the default for the property's type. */
export async function createDefault(templateId: number): Promise<PropertyValue> {
  const type = await getTemplateType(templateId);
  const column = propertyValueColumn(type);
  return create({ template_id: templateId, [column]: coercePropertyValue(type, DEFAULT_PREDEFINED_INPUT[type]) });
}

/** Set a predefined value from typed input, converted to the property's type. */
export async function setValueFromInput(valueId: number, input: string | number): Promise<PropertyValue> {
  const current = await getById(valueId);
  if (!current) throw new DataRuleError(`Property value ${valueId} not found`);
  const type = await getTemplateType(current.template_id);
  const next = { ...current, [propertyValueColumn(type)]: coercePropertyValue(type, input) };
  return updateOne(current, next);
}
