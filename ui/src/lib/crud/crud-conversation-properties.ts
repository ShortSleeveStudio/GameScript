import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  type ConversationProperty,
  TABLE_CONVERSATION_PROPERTIES,
  TABLE_CONVERSATIONS,
} from '@gamescript/shared';
import { validatePropertyAssignments, validateReferences, validateRestore, validateRestoreOne, selectByIds } from './crud-rules.js';
import { updateRowsTracked } from './crud-common.js';
import { addProperty, setPropertyValue, type PropertyRow, type PropertyValueChange } from './crud-property-assignments.js';

// ============================================================================
// Types
// ============================================================================

export interface CreateConversationPropertyParams {
  parent: number;
  template: number;
  is_reference: boolean;
  reference_value: number | null;
  value_string?: string;
  value_integer?: number;
  value_decimal?: number;
  value_boolean?: boolean;
}

// ============================================================================
// Create
// ============================================================================

export async function create(params: CreateConversationPropertyParams): Promise<ConversationProperty> {
  await validatePropertyAssignments(TABLE_CONVERSATIONS, [params]);
  await validateReferences(TABLE_CONVERSATIONS, [params.parent], 'Conversation');
  const property = await db.insert<ConversationProperty>(
    TABLE_CONVERSATION_PROPERTIES,
    {
      parent: params.parent,
      template: params.template,
      is_reference: params.is_reference,
      reference_value: params.reference_value,
      value_string: params.value_string ?? '',
      value_integer: params.value_integer ?? 0,
      value_decimal: params.value_decimal ?? 0,
      value_boolean: params.value_boolean ?? false,
    }
  );

  const capturedProperty = { ...property };

  registerUndoable(
    new Undoable(
      'Create conversation property',
      async () => {
        await db.delete(TABLE_CONVERSATION_PROPERTIES, capturedProperty.id);
      },
      async () => {
        await validateRestoreOne('conversationProperties', capturedProperty, 'property');
        await db.insertWithId<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, capturedProperty);
      }
    )
  );

  return property;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(
  oldProperties: ConversationProperty[],
  newProperties: ConversationProperty[]
): Promise<ConversationProperty[]> {
  return updateRowsTracked<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, oldProperties, newProperties, oldProperties.length > 1 ? 'Update conversation properties' : 'Update conversation property');
}

export async function updateOne(
  oldProperty: ConversationProperty,
  newProperty: ConversationProperty
): Promise<ConversationProperty> {
  const results = await updateMany([oldProperty], [newProperty]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(propertyId: number): Promise<void> {
  const property = await db.selectById<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, propertyId);
  if (!property) throw new Error(`Conversation property ${propertyId} not found`);

  await db.delete(TABLE_CONVERSATION_PROPERTIES, propertyId);

  const capturedProperty = { ...property };

  registerUndoable(
    new Undoable(
      'Delete conversation property',
      async () => {
        await validateRestoreOne('conversationProperties', capturedProperty, 'property');
        await db.insertWithId<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, capturedProperty);
      },
      async () => {
        await db.delete(TABLE_CONVERSATION_PROPERTIES, capturedProperty.id);
      }
    )
  );
}

export async function removeMany(properties: ConversationProperty[]): Promise<void> {
  if (properties.length === 0) return;

  // Delete and capture the stored rows, never the caller's copies
  const stored = await selectByIds<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, properties.map((p) => p.id));
  const ids = [...stored.keys()];
  if (ids.length === 0) return;
  const capturedProperties = [...stored.values()].map((p) => ({ ...p }));

  await db.delete(TABLE_CONVERSATION_PROPERTIES, ids);

  registerUndoable(
    new Undoable(
      properties.length > 1 ? 'Delete conversation properties' : 'Delete conversation property',
      async () => {
        await validateRestore({ conversationProperties: capturedProperties });
        await db.insertMany<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, capturedProperties);
      },
      async () => {
        await db.delete(TABLE_CONVERSATION_PROPERTIES, capturedProperties.map((p) => p.id));
      }
    )
  );
}

// ============================================================================
// Editing (shared rules for both property kinds, see crud-property-assignments.ts)
// ============================================================================

/** Add a property; starts on the template's first predefined value if it has any. */
export async function add(parent: number, templateId: number): Promise<ConversationProperty> {
  return (await addProperty((params) => create(params) as Promise<PropertyRow>, parent, templateId)) as unknown as ConversationProperty;
}

/** Set a property's value to a predefined value or a custom value (converted to the template's type). */
export async function setValue(propertyId: number, change: PropertyValueChange): Promise<ConversationProperty> {
  return (await setPropertyValue(TABLE_CONVERSATION_PROPERTIES, propertyId, change)) as unknown as ConversationProperty;
}
