/**
 * Adding properties to nodes/conversations and setting their values.
 *
 * Shared by crud-node-properties and crud-conversation-properties. The editors used to
 * decide these details themselves; doing it here means every caller gets the same result.
 */

import { db } from '$lib/db';
import {
  query,
  customPropertyValueColumns,
  DataRuleError,
  EMPTY_PROPERTY_VALUE_COLUMNS,
  TABLE_PROPERTY_TEMPLATES,
  TABLE_PROPERTY_VALUES,
  type PropertyTemplate,
  type PropertyValue,
  type Row,
  type TableRef,
} from '@gamescript/shared';
import { updateRowsTracked } from './crud-common.js';

/** A node or conversation property row. */
export interface PropertyRow extends Row {
  parent: number;
  template: number;
  is_reference: boolean;
  reference_value: number | null;
  value_string: string | null;
  value_integer: number | null;
  value_decimal: number | null;
  value_boolean: boolean | null;
}

/** New value for a property: one of the template's predefined values, or a custom value. */
export type PropertyValueChange =
  | { kind: 'reference'; valueId: number }
  | { kind: 'custom'; value: string | number | boolean | null };

export interface CreatePropertyRow {
  parent: number;
  template: number;
  is_reference: boolean;
  reference_value: number | null;
  value_string?: string;
  value_integer?: number;
  value_decimal?: number;
  value_boolean?: boolean;
}

async function getTemplate(templateId: number): Promise<PropertyTemplate> {
  const template = await db.selectById<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, templateId);
  if (!template) throw new DataRuleError(`Property ${templateId} not found`);
  return template;
}

/**
 * Add a property to a node or conversation. If the template has predefined values the
 * property starts on the first one; otherwise it starts with an empty custom value.
 */
export async function addProperty(
  create: (params: CreatePropertyRow) => Promise<PropertyRow>,
  parent: number,
  templateId: number
): Promise<PropertyRow> {
  await getTemplate(templateId);
  const predefined = await db.select<PropertyValue>(
    TABLE_PROPERTY_VALUES,
    query<PropertyValue>().where('template_id').eq(templateId).orderBy('id', 'asc').limit(1).build()
  );
  return create({
    parent,
    template: templateId,
    is_reference: predefined.length > 0,
    reference_value: predefined[0]?.id ?? null,
    ...EMPTY_PROPERTY_VALUE_COLUMNS,
  });
}

/**
 * Set a property's value. A reference clears the custom columns; a custom value is
 * converted to the template's type and stored in that type's column.
 */
export async function setPropertyValue(
  table: TableRef,
  propertyId: number,
  change: PropertyValueChange
): Promise<PropertyRow> {
  const current = await db.selectById<PropertyRow>(table, propertyId);
  if (!current) throw new DataRuleError(`Property ${propertyId} not found`);
  const template = await getTemplate(current.template);

  const next: PropertyRow =
    change.kind === 'reference'
      ? { ...current, is_reference: true, reference_value: change.valueId, ...EMPTY_PROPERTY_VALUE_COLUMNS }
      : {
          ...current,
          is_reference: false,
          reference_value: null,
          ...customPropertyValueColumns(template.type, change.value),
        };

  const [updated] = await updateRowsTracked<PropertyRow>(table, [current], [next], 'Update property value');
  return updated;
}
