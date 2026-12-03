import { describe, it, expect } from 'vitest';
import {
  coercePropertyValue,
  customPropertyValueColumns,
  propertyValueColumn,
  EMPTY_PROPERTY_VALUE_COLUMNS,
} from '../rules/property-values.js';
import {
  PROPERTY_TYPE_BOOLEAN,
  PROPERTY_TYPE_DECIMAL,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_STRING,
} from '../types/constants.js';

describe('coercePropertyValue', () => {
  it('matches what the editors stored before', () => {
    expect(coercePropertyValue(PROPERTY_TYPE_STRING.id, 'Happy')).toBe('Happy');
    expect(coercePropertyValue(PROPERTY_TYPE_STRING.id, 5)).toBe('5');
    expect(coercePropertyValue(PROPERTY_TYPE_STRING.id, null)).toBe('');
    expect(coercePropertyValue(PROPERTY_TYPE_INTEGER.id, '42')).toBe(42);
    expect(coercePropertyValue(PROPERTY_TYPE_INTEGER.id, 7)).toBe(7);
    expect(coercePropertyValue(PROPERTY_TYPE_INTEGER.id, '1.9')).toBe(1);
    expect(coercePropertyValue(PROPERTY_TYPE_INTEGER.id, 'abc')).toBe(0);
    expect(coercePropertyValue(PROPERTY_TYPE_DECIMAL.id, '2.5')).toBe(2.5);
    expect(coercePropertyValue(PROPERTY_TYPE_DECIMAL.id, 0.25)).toBe(0.25);
    expect(coercePropertyValue(PROPERTY_TYPE_DECIMAL.id, 'x')).toBe(0);
    expect(coercePropertyValue(PROPERTY_TYPE_DECIMAL.id, Infinity)).toBe(0);
    expect(coercePropertyValue(PROPERTY_TYPE_BOOLEAN.id, true)).toBe(true);
    expect(coercePropertyValue(PROPERTY_TYPE_BOOLEAN.id, 'true')).toBe(false);
  });
});

describe('customPropertyValueColumns', () => {
  it('sets only the column for the type', () => {
    expect(propertyValueColumn(PROPERTY_TYPE_INTEGER.id)).toBe('value_integer');
    expect(customPropertyValueColumns(PROPERTY_TYPE_INTEGER.id, '3')).toEqual({
      ...EMPTY_PROPERTY_VALUE_COLUMNS,
      value_integer: 3,
    });
    expect(customPropertyValueColumns(PROPERTY_TYPE_BOOLEAN.id, true)).toEqual({
      ...EMPTY_PROPERTY_VALUE_COLUMNS,
      value_boolean: true,
    });
  });
});
