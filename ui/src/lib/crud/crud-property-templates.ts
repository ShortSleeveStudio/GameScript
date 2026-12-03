import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  type PropertyTemplate,
  type PropertyValue,
  type NodeProperty,
  type ConversationProperty,
  TABLE_PROPERTY_TEMPLATES,
  TABLE_PROPERTY_VALUES,
  TABLE_NODE_PROPERTIES,
  TABLE_CONVERSATION_PROPERTIES,
  checkPropertyTemplateCreate,
  PROPERTY_TYPE_STRING,
} from '@gamescript/shared';
import { validateRowUpdates } from './crud-rules.js';
import { updateRowsTracked, requireConfirmed, type Confirmed } from './crud-common.js';
import { selectByIds } from './crud-rules.js';

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<PropertyTemplate[]> {
  return db.select<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, query<PropertyTemplate>().build());
}

export async function getById(id: number): Promise<PropertyTemplate | null> {
  return db.selectById<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, id);
}

// ============================================================================
// Types
// ============================================================================

export interface CreatePropertyTemplateParams {
  /** Entity table the property is for (TABLE_NODES.id or TABLE_CONVERSATIONS.id) */
  parent: number;
  /** Defaults to "New Property" */
  name?: string;
  /** Defaults to String */
  type?: number;
}

// ============================================================================
// Create
// ============================================================================

export async function create(input: CreatePropertyTemplateParams): Promise<PropertyTemplate> {
  const params = { ...input, name: input.name ?? 'New Property', type: input.type ?? PROPERTY_TYPE_STRING.id };
  checkPropertyTemplateCreate(params);
  const template = await db.insert<PropertyTemplate>(
    TABLE_PROPERTY_TEMPLATES,
    {
      parent: params.parent,
      name: params.name,
      type: params.type,
    }
  );

  const capturedTemplate = { ...template };

  registerUndoable(
    new Undoable(
      `Create property "${params.name}"`,
      async () => {
        await db.delete(TABLE_PROPERTY_TEMPLATES, capturedTemplate.id);
      },
      async () => {
        await db.insertWithId<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, capturedTemplate);
      }
    )
  );

  return template;
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldTemplates: PropertyTemplate[], newTemplates: PropertyTemplate[]): Promise<PropertyTemplate[]> {
  return updateRowsTracked<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, oldTemplates, newTemplates, oldTemplates.length > 1 ? 'Update properties' : 'Update property');
}

export async function updateOne(oldTemplate: PropertyTemplate, newTemplate: PropertyTemplate): Promise<PropertyTemplate> {
  const results = await updateMany([oldTemplate], [newTemplate]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

/** What deleting a property destroys: its predefined values and every node/conversation value. */
export async function getRemovalImpact(
  templateId: number
): Promise<{ values: number; nodeProperties: number; conversationProperties: number }> {
  return {
    values: await db.count<PropertyValue>(
      TABLE_PROPERTY_VALUES,
      query<PropertyValue>().where('template_id').eq(templateId).build()
    ),
    nodeProperties: await db.count<NodeProperty>(
      TABLE_NODE_PROPERTIES,
      query<NodeProperty>().where('template').eq(templateId).build()
    ),
    conversationProperties: await db.count<ConversationProperty>(
      TABLE_CONVERSATION_PROPERTIES,
      query<ConversationProperty>().where('template').eq(templateId).build()
    ),
  };
}

/** Delete a property and all its values. Cannot be undone; see getRemovalImpact. */
export async function remove(templateId: number, options: Confirmed): Promise<void> {
  requireConfirmed(options, 'Deleting a property');
  const template = await db.selectById<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, templateId);
  if (!template) throw new Error(`Property template ${templateId} not found`);

  // Hard delete: delete all related data, then delete the template
  // This is intentionally NOT undoable - there could be thousands of properties
  // and the user is warned with a confirmation modal before proceeding
  await db.transaction(async (tx) => {
    // Delete all node properties using this template
    await db.deleteWhere(TABLE_NODE_PROPERTIES, query<NodeProperty>().where('template').eq(templateId).build(), tx);
    // Delete all conversation properties using this template
    await db.deleteWhere(TABLE_CONVERSATION_PROPERTIES, query<ConversationProperty>().where('template').eq(templateId).build(), tx);
    // Delete all predefined values for this template
    await db.deleteWhere(TABLE_PROPERTY_VALUES, query<PropertyValue>().where('template_id').eq(templateId).build(), tx);
    // Delete template
    await db.delete(TABLE_PROPERTY_TEMPLATES, templateId, tx);
  });

  // No undo registered - this is a destructive operation that the user confirmed
}

/**
 * Why each property's type cannot be changed right now (it is in use), keyed by template id.
 * Templates whose type can change are left out. For disabling a type picker.
 */
export async function getTypeLockReasons(templateIds: number[]): Promise<Map<number, string>> {
  const reasons = new Map<number, string>();
  if (templateIds.length === 0) return reasons;
  const templates = await selectByIds<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, templateIds);
  // One query per kind of use, for all templates at once
  const uses: Array<[string, () => Promise<Array<{ template?: number; template_id?: number }>>]> = [
    ['predefined values', () => db.select<PropertyValue>(TABLE_PROPERTY_VALUES, query<PropertyValue>().where('template_id').in(templateIds).build())],
    ['nodes', () => db.select<NodeProperty>(TABLE_NODE_PROPERTIES, query<NodeProperty>().where('template').in(templateIds).build())],
    ['conversations', () => db.select<ConversationProperty>(TABLE_CONVERSATION_PROPERTIES, query<ConversationProperty>().where('template').in(templateIds).build())],
  ];
  for (const [label, load] of uses) {
    for (const row of await load()) {
      const id = row.template_id ?? row.template;
      const template = id === undefined ? undefined : templates.get(id);
      if (template && !reasons.has(template.id)) {
        reasons.set(
          template.id,
          `Cannot change the type of property "${template.name}" while it is used by ${label}. Remove those first.`
        );
      }
    }
  }
  return reasons;
}
