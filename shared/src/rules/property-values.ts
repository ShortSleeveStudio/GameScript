/**
 * Turning user input into stored property values.
 *
 * A property's value lives in the column for its template's type. These helpers do the
 * conversion the editors used to do inline, so every client stores values the same way.
 */

import {
  PROPERTY_TYPE_BOOLEAN,
  PROPERTY_TYPE_DECIMAL,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_STRING,
} from '../types/constants.js';

/** The four value columns shared by property values, node properties and conversation properties. */
export interface PropertyValueColumns {
  value_string: string;
  value_integer: number;
  value_decimal: number;
  value_boolean: boolean;
}

/** Column values for a property with no value of its own (a reference, or a fresh property). */
export const EMPTY_PROPERTY_VALUE_COLUMNS: Readonly<PropertyValueColumns> = Object.freeze({
  value_string: '',
  value_integer: 0,
  value_decimal: 0,
  value_boolean: false,
});

/**
 * Convert input to the value for a property type: text for strings, a whole number for
 * integers (invalid input becomes 0), a number for decimals (invalid becomes 0), and
 * `true` only for booleans given exactly `true`.
 */
export function coercePropertyValue(type: number, input: unknown): string | number | boolean {
  switch (type) {
    case PROPERTY_TYPE_INTEGER.id:
      return parseInt(String(input ?? ''), 10) || 0;
    case PROPERTY_TYPE_DECIMAL.id: {
      const parsed = typeof input === 'number' ? input : parseFloat(String(input ?? ''));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case PROPERTY_TYPE_BOOLEAN.id:
      return input === true;
    case PROPERTY_TYPE_STRING.id:
    default:
      return input === null || input === undefined ? '' : String(input);
  }
}

/** The name of the value column a property type stores into. */
export function propertyValueColumn(type: number): keyof PropertyValueColumns {
  switch (type) {
    case PROPERTY_TYPE_INTEGER.id:
      return 'value_integer';
    case PROPERTY_TYPE_DECIMAL.id:
      return 'value_decimal';
    case PROPERTY_TYPE_BOOLEAN.id:
      return 'value_boolean';
    case PROPERTY_TYPE_STRING.id:
    default:
      return 'value_string';
  }
}

/** All four value columns for a custom value: the type's column set, the others empty. */
export function customPropertyValueColumns(type: number, input: unknown): PropertyValueColumns {
  return { ...EMPTY_PROPERTY_VALUE_COLUMNS, [propertyValueColumn(type)]: coercePropertyValue(type, input) };
}
