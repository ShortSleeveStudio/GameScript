import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  type NodeProperty,
  TABLE_NODE_PROPERTIES,
  TABLE_NODES,
} from '@gamescript/shared';
import { validatePropertyAssignments, validateReferences, validateRestore, validateRestoreOne, selectByIds } from './crud-rules.js';
import { updateRowsTracked } from './crud-common.js';
import { addProperty, setPropertyValue, type PropertyRow, type PropertyValueChange } from './crud-property-assignments.js';

// ============================================================================
// Types
// ============================================================================

export interface CreateNodePropertyParams {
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

export async function create(params: CreateNodePropertyParams): Promise<NodeProperty> {
  await validatePropertyAssignments(TABLE_NODES, [params]);
  await validateReferences(TABLE_NODES, [params.parent], 'Node');
  const nodeProperty = await db.insert<NodeProperty>(
    TABLE_NODE_PROPERTIES,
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

  const capturedNodeProperty = { ...nodeProperty };

  registerUndoable(
    new Undoable(
      'Create node property',
      async () => {
        await db.delete(TABLE_NODE_PROPERTIES, capturedNodeProperty.id);
      },
      async () => {
        await validateRestoreOne('nodeProperties', capturedNodeProperty, 'property');
        await db.insertWithId<NodeProperty>(TABLE_NODE_PROPERTIES, capturedNodeProperty);
      }
    )
  );

  return nodeProperty;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldProperties: NodeProperty[], newProperties: NodeProperty[]): Promise<NodeProperty[]> {
  return updateRowsTracked<NodeProperty>(TABLE_NODE_PROPERTIES, oldProperties, newProperties, oldProperties.length > 1 ? 'Update node properties' : 'Update node property');
}

export async function updateOne(oldProperty: NodeProperty, newProperty: NodeProperty): Promise<NodeProperty> {
  const results = await updateMany([oldProperty], [newProperty]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

export async function remove(nodePropertyId: number): Promise<void> {
  const nodeProperty = await db.selectById<NodeProperty>(TABLE_NODE_PROPERTIES, nodePropertyId);
  if (!nodeProperty) throw new Error(`Node property ${nodePropertyId} not found`);

  await db.delete(TABLE_NODE_PROPERTIES, nodePropertyId);

  const capturedNodeProperty = { ...nodeProperty };

  registerUndoable(
    new Undoable(
      'Delete node property',
      async () => {
        await validateRestoreOne('nodeProperties', capturedNodeProperty, 'property');
        await db.insertWithId<NodeProperty>(TABLE_NODE_PROPERTIES, capturedNodeProperty);
      },
      async () => {
        await db.delete(TABLE_NODE_PROPERTIES, capturedNodeProperty.id);
      }
    )
  );
}

export async function removeMany(nodeProperties: NodeProperty[]): Promise<void> {
  if (nodeProperties.length === 0) return;

  // Delete and capture the stored rows, never the caller's copies
  const stored = await selectByIds<NodeProperty>(TABLE_NODE_PROPERTIES, nodeProperties.map((p) => p.id));
  const ids = [...stored.keys()];
  if (ids.length === 0) return;
  const capturedNodeProperties = [...stored.values()].map((p) => ({ ...p }));

  await db.delete(TABLE_NODE_PROPERTIES, ids);

  registerUndoable(
    new Undoable(
      nodeProperties.length > 1 ? 'Delete node properties' : 'Delete node property',
      async () => {
        await validateRestore({ nodeProperties: capturedNodeProperties });
        await db.insertMany<NodeProperty>(TABLE_NODE_PROPERTIES, capturedNodeProperties);
      },
      async () => {
        await db.delete(TABLE_NODE_PROPERTIES, capturedNodeProperties.map((p) => p.id));
      }
    )
  );
}

// ============================================================================
// Editing (shared rules for both property kinds, see crud-property-assignments.ts)
// ============================================================================

/** Add a property; starts on the template's first predefined value if it has any. */
export async function add(parent: number, templateId: number): Promise<NodeProperty> {
  return (await addProperty((params) => create(params) as Promise<PropertyRow>, parent, templateId)) as unknown as NodeProperty;
}

/** Set a property's value to a predefined value or a custom value (converted to the template's type). */
export async function setValue(propertyId: number, change: PropertyValueChange): Promise<NodeProperty> {
  return (await setPropertyValue(TABLE_NODE_PROPERTIES, propertyId, change)) as unknown as NodeProperty;
}
