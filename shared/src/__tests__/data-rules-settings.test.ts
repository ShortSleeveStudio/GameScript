import { describe, it, expect } from 'vitest';
import {
  DataRuleError,
  checkActorColor,
  checkCodeTemplate,
  checkNodePosition,
  checkNodeUpdate,
  checkWorkspaceRelativePath,
  checkActorUpdate,
  checkLocaleUpdate,
  checkTagCategoryUpdate,
  sameColumnValue,
} from '../rules/data-rules.js';
import type { Node } from '../types/entities.js';

const rejects = (fn: () => void, message?: RegExp) => {
  expect(fn).toThrow(DataRuleError);
  if (message) expect(fn).toThrow(message);
};

describe('sameColumnValue', () => {
  it('treats SQLite 0/1 as booleans and null as undefined', () => {
    expect(sameColumnValue(0, false)).toBe(true);
    expect(sameColumnValue(1, true)).toBe(true);
    expect(sameColumnValue(null, undefined)).toBe(true);
    expect(sameColumnValue(1, 2)).toBe(false);
    expect(sameColumnValue('a', 'a')).toBe(true);
  });
});

describe('node positions', () => {
  it('requires finite numbers', () => {
    expect(() => checkNodePosition({ position_x: -5.5, position_y: 1e5 })).not.toThrow();
    expect(() => checkNodePosition({})).not.toThrow();
    rejects(() => checkNodePosition({ position_x: NaN }), /finite/);
    rejects(() => checkNodePosition({ position_y: Infinity }), /finite/);
    rejects(() => checkNodePosition({ position_x: '3' as unknown as number }), /finite/);
    rejects(() => checkNodeUpdate({ id: 1, type: 'dialogue' } as Node, { position_x: NaN }), /finite/);
  });
});

describe('actor colors', () => {
  it('requires #rrggbb', () => {
    expect(() => checkActorColor(undefined)).not.toThrow();
    expect(() => checkActorColor('#a0B1c2')).not.toThrow();
    for (const bad of ['red', '#fff', '#12345g', '123456', '#1234567']) {
      rejects(() => checkActorColor(bad), /#rrggbb/);
    }
  });
});

describe('code template', () => {
  it('accepts only the supported engines', () => {
    for (const ok of ['unity', 'godot', 'unreal']) expect(() => checkCodeTemplate(ok)).not.toThrow();
    for (const bad of ['Unity', 'cocos', '', null]) rejects(() => checkCodeTemplate(bad));
  });
});

describe('workspace relative paths', () => {
  const backslash = String.fromCharCode(92);

  it('accepts paths inside the workspace', () => {
    for (const ok of ['.', 'Assets/Dialogue', `Assets${backslash}Dialogue`, './out', 'a..b']) {
      expect(() => checkWorkspaceRelativePath('Folder', ok)).not.toThrow();
    }
  });

  it('rejects empty, absolute and escaping paths', () => {
    rejects(() => checkWorkspaceRelativePath('Folder', ''), /empty/);
    rejects(() => checkWorkspaceRelativePath('Folder', null), /empty/);
    for (const bad of ['/etc', 'C:/out', `C:${backslash}out`, `${backslash}${backslash}server${backslash}share`]) {
      rejects(() => checkWorkspaceRelativePath('Folder', bad), /relative/);
    }
    for (const bad of ['..', '../out', `Assets${backslash}..${backslash}..${backslash}x`, 'a/../../b']) {
      rejects(() => checkWorkspaceRelativePath('Folder', bad), /inside the workspace/);
    }
  });
});

describe('restoring mode (undo putting back stored values)', () => {
  const restoring = { restoring: true };

  it('skips format rules but keeps integrity rules', () => {
    const locale = { id: 2, name: 'en-US', localized_name: 5, is_system_created: false };
    const others = [{ id: 3, name: 'fr' }];
    // An older code with a trailing space can be put back...
    expect(() => checkLocaleUpdate(locale, { name: 'en ' }, others, restoring)).not.toThrow();
    rejects(() => checkLocaleUpdate(locale, { name: 'en ' }, others), /spaces/);
    // ...but not one another locale has taken
    rejects(() => checkLocaleUpdate(locale, { name: 'FR' }, others, restoring), /already exists/);
    // Immutable columns stay immutable
    rejects(() => checkLocaleUpdate(locale, { localized_name: 6 }, others, restoring));

    const actor = { id: 3, name: 'A', color: '#ffffff', localized_name: 9, grammatical_gender: 'other', notes: null, is_system_created: false };
    expect(() => checkActorUpdate(actor as never, { color: 'red' }, restoring)).not.toThrow();
    rejects(() => checkActorUpdate(actor as never, { color: 'red' }), /#rrggbb/);
    expect(() => checkTagCategoryUpdate({ name: '' }, restoring)).not.toThrow();
  });
});
