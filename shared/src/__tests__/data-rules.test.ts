import { describe, it, expect } from 'vitest';
import {
  DataRuleError,
  checkActorDeletable,
  checkActorGender,
  checkActorUpdate,
  checkConversationDeletable,
  checkConversationPermanentlyDeletable,
  checkConversationUpdate,
  checkConversationWritable,
  checkEdgeCreate,
  checkEdgeUpdate,
  checkLocaleDeletable,
  checkLocaleName,
  checkLocaleUpdate,
  checkLocalizationDeletable,
  checkLocalizationSubject,
  checkLocalizationUpdate,
  checkNodeMethodEnable,
  checkNodeUpdate,
  checkNodesDeletable,
  checkPropertyAssignment,
  checkPropertyTemplateCreate,
  checkPropertyTemplateUpdate,
  checkPropertyUpdate,
  checkPropertyValue,
  checkPropertyValueUpdate,
  checkName,
  checkTagAssignments,
  checkTagCategoryUpdate,
  checkTagValueUpdate,
  getTagValueIds,
} from '../rules/data-rules.js';
import {
  PROPERTY_TYPE_BOOLEAN,
  PROPERTY_TYPE_DECIMAL,
  PROPERTY_TYPE_INTEGER,
  PROPERTY_TYPE_STRING,
  TABLE_CONVERSATIONS,
  TABLE_NODES,
} from '../types/constants.js';
import type {
  Actor,
  Conversation,
  Edge,
  Locale,
  Localization,
  Node,
  PropertyTemplate,
  PropertyValue,
} from '../types/entities.js';

// ============================================================================
// Fixtures
// ============================================================================

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 1,
    name: 'Conv',
    notes: null,
    is_deleted: false,
    is_system_created: false,
    is_layout_auto: true,
    is_layout_vertical: false,
    ...overrides,
  } as Conversation;
}

function node(overrides: Partial<Node> = {}): Node {
  return {
    id: 10,
    parent: 1,
    type: 'dialogue',
    actor: 1,
    voice_text: 100,
    ui_response_text: 101,
    is_prevent_response: false,
    position_x: 0,
    position_y: 0,
    has_condition: false,
    has_action: false,
    notes: null,
    is_system_created: false,
    ...overrides,
  } as Node;
}

function edge(overrides: Partial<Edge> = {}): Edge {
  return { id: 5, parent: 1, source: 10, target: 11, type: 'default', priority: 0, notes: null, ...overrides } as Edge;
}

function locale(overrides: Partial<Locale> = {}): Locale {
  return { id: 2, name: 'en-US', localized_name: 50, is_system_created: false, ...overrides } as Locale;
}

function localization(overrides: Partial<Localization> = {}): Localization {
  return {
    id: 100,
    parent: 1,
    name: null,
    is_system_created: false,
    subject_actor: null,
    subject_gender: null,
    is_templated: false,
    ...overrides,
  } as unknown as Localization;
}

function actor(overrides: Partial<Actor> = {}): Actor {
  return {
    id: 3,
    name: 'Hero',
    color: '#ffffff',
    localized_name: 60,
    grammatical_gender: 'other',
    notes: null,
    is_system_created: false,
    ...overrides,
  } as Actor;
}

function template(overrides: Partial<PropertyTemplate> = {}): PropertyTemplate {
  return { id: 7, name: 'Mood', parent: TABLE_NODES.id, type: PROPERTY_TYPE_STRING.id, ...overrides } as PropertyTemplate;
}

function value(overrides: Partial<PropertyValue> = {}): PropertyValue {
  return {
    id: 8,
    template_id: 7,
    value_string: 'Happy',
    value_integer: null,
    value_decimal: null,
    value_boolean: null,
    ...overrides,
  } as PropertyValue;
}

const rejects = (fn: () => void, message?: RegExp) => {
  expect(fn).toThrow(DataRuleError);
  if (message) expect(fn).toThrow(message);
};

// ============================================================================
// Conversations
// ============================================================================

describe('conversation rules', () => {
  it('only writes into existing, live conversations', () => {
    expect(() => checkConversationWritable(conversation(), 1)).not.toThrow();
    rejects(() => checkConversationWritable(null, 1), /not found/);
    rejects(() => checkConversationWritable(conversation({ is_deleted: true }), 1), /deleted/);
  });

  it('protects system conversations', () => {
    const system = conversation({ is_system_created: true });
    rejects(() => checkConversationDeletable(system, 1));
    rejects(() => checkConversationPermanentlyDeletable(system, 1));
    rejects(() => checkConversationUpdate(system, { is_deleted: true }));
    expect(() => checkConversationUpdate(system, { name: 'Renamed' })).not.toThrow();
    rejects(() => checkConversationUpdate(conversation(), { is_system_created: true }));
  });

  it('permanently deletes only conversations in the bin', () => {
    rejects(() => checkConversationPermanentlyDeletable(conversation({ is_deleted: false }), 1));
    expect(() => checkConversationPermanentlyDeletable(conversation({ is_deleted: true }), 1)).not.toThrow();
    expect(() =>
      checkConversationPermanentlyDeletable(conversation({ is_deleted: 1 as unknown as boolean }), 1)
    ).not.toThrow();
  });

  it('treats SQLite 0/1 booleans as booleans', () => {
    const fromSqlite = conversation({ is_deleted: 0 as unknown as boolean });
    expect(() => checkConversationUpdate(fromSqlite, { ...fromSqlite, is_deleted: false })).not.toThrow();
  });
});

// ============================================================================
// Nodes
// ============================================================================

describe('node rules', () => {
  it('allows position, actor, notes and is_prevent_response changes', () => {
    const n = node();
    expect(() =>
      checkNodeUpdate(n, { ...n, position_x: 5, actor: 2, notes: 'x', is_prevent_response: true })
    ).not.toThrow();
  });

  it.each([
    ['type', 'logic', /updateType/],
    ['parent', 2, undefined],
    ['voice_text', 999, /owned by the node/],
    ['ui_response_text', null, /owned by the node/],
    ['has_condition', true, /enableMethod/],
    ['has_action', true, /enableMethod/],
    ['is_system_created', true, undefined],
  ] as const)('rejects changing %s', (field, next, message) => {
    rejects(() => checkNodeUpdate(node(), { [field]: next }), message);
  });

  it('never deletes root nodes', () => {
    expect(() => checkNodesDeletable([node(), node({ type: 'logic' })])).not.toThrow();
    rejects(() => checkNodesDeletable([node(), node({ type: 'root' })]), /root/);
  });

  it('enables methods only on existing non-root nodes with a code folder', () => {
    expect(() => checkNodeMethodEnable(node(), 10, 'Assets/Dialogue')).not.toThrow();
    rejects(() => checkNodeMethodEnable(null, 10, 'Assets/Dialogue'), /not found/);
    rejects(() => checkNodeMethodEnable(node({ type: 'root' }), 10, 'Assets/Dialogue'), /Root/);
    rejects(() => checkNodeMethodEnable(node(), 10, null), /code output folder/);
    rejects(() => checkNodeMethodEnable(node(), 10, '  '), /code output folder/);
  });
});

// ============================================================================
// Edges
// ============================================================================

describe('edge rules', () => {
  const endpoints = () => ({
    conversation: conversation(),
    source: node({ id: 10 }),
    target: node({ id: 11 }),
  });

  it('accepts a valid edge', () => {
    expect(() => checkEdgeCreate({ parent: 1, source: 10, target: 11 }, endpoints())).not.toThrow();
    expect(() =>
      checkEdgeCreate({ parent: 1, source: 10, target: 11, type: 'hidden', priority: 255 }, endpoints())
    ).not.toThrow();
  });

  it('rejects self loops', () => {
    rejects(() => checkEdgeCreate({ parent: 1, source: 10, target: 10 }, endpoints()), /itself/);
  });

  it('rejects edges into a root node', () => {
    const e = { ...endpoints(), target: node({ id: 11, type: 'root' }) };
    rejects(() => checkEdgeCreate({ parent: 1, source: 10, target: 11 }, e), /root/);
  });

  it('allows edges out of a root node', () => {
    const e = { ...endpoints(), source: node({ id: 10, type: 'root' }) };
    expect(() => checkEdgeCreate({ parent: 1, source: 10, target: 11 }, e)).not.toThrow();
  });

  it('rejects edges across conversations', () => {
    const e = { ...endpoints(), target: node({ id: 11, parent: 2 }) };
    rejects(() => checkEdgeCreate({ parent: 1, source: 10, target: 11 }, e), /conversation/);
  });

  it('rejects missing nodes and deleted conversations', () => {
    rejects(() => checkEdgeCreate({ parent: 1, source: 10, target: 11 }, { ...endpoints(), source: null }));
    rejects(() =>
      checkEdgeCreate({ parent: 1, source: 10, target: 11 }, { ...endpoints(), conversation: conversation({ is_deleted: true }) })
    );
  });

  it.each([-1, 256, 1.5, NaN])('rejects priority %s', (priority) => {
    rejects(() => checkEdgeCreate({ parent: 1, source: 10, target: 11, priority }, endpoints()), /priority/);
    rejects(() => checkEdgeUpdate(edge(), { priority }), /priority/);
  });

  it('rejects unknown edge types', () => {
    rejects(() => checkEdgeUpdate(edge(), { type: 'dashed' }), /edge type/);
  });

  it('keeps endpoints fixed on update', () => {
    expect(() => checkEdgeUpdate(edge(), { ...edge(), priority: 3, type: 'hidden' })).not.toThrow();
    rejects(() => checkEdgeUpdate(edge(), { target: 12 }));
    rejects(() => checkEdgeUpdate(edge(), { source: 12 }));
    rejects(() => checkEdgeUpdate(edge(), { parent: 2 }));
  });
});

// ============================================================================
// Actors
// ============================================================================

describe('actor rules', () => {
  it('validates grammatical gender', () => {
    expect(() => checkActorGender(undefined)).not.toThrow();
    expect(() => checkActorGender('dynamic')).not.toThrow();
    rejects(() => checkActorGender('plural'));
    rejects(() => checkActorUpdate(actor(), { grammatical_gender: 'plural' }));
  });

  it('keeps the name localization and system flag fixed', () => {
    expect(() => checkActorUpdate(actor(), { ...actor(), name: 'Villain', color: '#000000' })).not.toThrow();
    rejects(() => checkActorUpdate(actor(), { localized_name: 61 }));
    rejects(() => checkActorUpdate(actor(), { is_system_created: true }));
  });

  it('never deletes the system actor', () => {
    expect(() => checkActorDeletable(actor(), 3)).not.toThrow();
    rejects(() => checkActorDeletable(null, 3));
    rejects(() => checkActorDeletable(actor({ is_system_created: true }), 3));
  });
});

// ============================================================================
// Locales
// ============================================================================

describe('locale rules', () => {
  const existing = [locale({ id: 1, name: 'x-source' }), locale({ id: 2, name: 'en-US' })];

  it('requires a non-empty, case-insensitively unique code', () => {
    expect(() => checkLocaleName('fr-FR', existing, null)).not.toThrow();
    rejects(() => checkLocaleName('  ', existing, null), /empty/);
    rejects(() => checkLocaleName('EN-us', existing, null), /already exists/);
    rejects(() => checkLocaleName(' en-US ', existing, null), /spaces/);
    rejects(() => checkLocaleName('EN-US', existing, null), /already exists/);
    expect(() => checkLocaleName('en-US', existing, 2)).not.toThrow();
  });

  it('requires a code that is safe as a file name', () => {
    expect(() => checkLocaleName('zh-Hant_TW', existing, null)).not.toThrow();
    for (const bad of ['../evil', 'a/b', 'a\\b', 'en:US', 'en*', '..', 'en\u0001']) {
      rejects(() => checkLocaleName(bad, existing, null), /file name/);
    }
  });

  it('blocks system locale updates and duplicate renames', () => {
    rejects(() => checkLocaleUpdate(locale({ id: 1, is_system_created: true }), { name: 'zz' }, existing), /system/);
    rejects(() => checkLocaleUpdate(locale(), { name: 'X-SOURCE' }, existing), /already exists/);
    expect(() => checkLocaleUpdate(locale(), { name: 'fr-FR' }, existing)).not.toThrow();
    rejects(() => checkLocaleUpdate(locale(), { localized_name: 51 }, existing));
  });

  it('never deletes system or primary locales', () => {
    expect(() => checkLocaleDeletable(locale(), 2, 1)).not.toThrow();
    rejects(() => checkLocaleDeletable(null, 2, 1), /not found/);
    rejects(() => checkLocaleDeletable(locale({ is_system_created: true }), 2, 1), /system/);
    rejects(() => checkLocaleDeletable(locale(), 2, 2), /primary/);
  });
});

// ============================================================================
// Localizations
// ============================================================================

describe('localization rules', () => {
  it('keeps subject actor and gender mutually exclusive', () => {
    expect(() => checkLocalizationSubject({ subject_actor: 3 }, true)).not.toThrow();
    expect(() => checkLocalizationSubject({ subject_gender: 'feminine' }, false)).not.toThrow();
    expect(() => checkLocalizationSubject({}, false)).not.toThrow();
    rejects(() => checkLocalizationSubject({ subject_actor: 3, subject_gender: 'feminine' }, true), /not both/);
  });

  it('requires the subject actor to exist and the gender to be valid', () => {
    rejects(() => checkLocalizationSubject({ subject_actor: 3 }, false), /not found/);
    rejects(() => checkLocalizationSubject({ subject_gender: 'dynamic' }, false), /gender/);
  });

  it('keeps system localizations attached to their owner', () => {
    const system = localization({ is_system_created: true });
    expect(() => checkLocalizationUpdate(system, { parent: 1, name: 'greeting' }, null)).not.toThrow();
    rejects(() => checkLocalizationUpdate(system, { parent: 2 }, null), /owned/);
    expect(() => checkLocalizationUpdate(localization(), { parent: 2 }, null)).not.toThrow();
    rejects(() => checkLocalizationUpdate(localization(), { is_system_created: true }, null));
  });

  it('keeps an actor name localization subject on its actor', () => {
    const name = localization({ is_system_created: true, parent: null, subject_actor: 3 });
    expect(() => checkLocalizationUpdate(name, { is_templated: true }, 3)).not.toThrow();
    rejects(() => checkLocalizationUpdate(name, { subject_actor: null }, 3), /actor name/);
    // An older row whose subject was changed can still be edited without touching the subject
    const legacy = localization({ is_system_created: true, parent: null, subject_actor: null });
    expect(() => checkLocalizationUpdate(legacy, { name: 'x', parent: null }, 3)).not.toThrow();
    rejects(() => checkLocalizationUpdate(name, { subject_actor: null, subject_gender: 'neuter' }, 3), /actor name/);
  });

  it('never deletes system localizations', () => {
    expect(() => checkLocalizationDeletable(localization(), 100)).not.toThrow();
    rejects(() => checkLocalizationDeletable(null, 100), /not found/);
    rejects(() => checkLocalizationDeletable(localization({ is_system_created: true }), 100), /owned/);
  });
});

// ============================================================================
// Tags
// ============================================================================

describe('tag rules', () => {
  const values = new Map([
    [1, { id: 1, category_id: 4 }],
    [2, { id: 2, category_id: 5 }],
  ]);

  it('requires tag values to match their category column', () => {
    expect(() => checkTagAssignments({ name: 'x', tag_category_4: 1, tag_category_5: null }, values)).not.toThrow();
    rejects(() => checkTagAssignments({ tag_category_4: 2 }, values), /does not belong/);
    rejects(() => checkTagAssignments({ tag_category_4: 9 }, values), /not found/);
  });

  it('collects referenced tag value ids', () => {
    expect(getTagValueIds({ id: 1, tag_category_4: 1, tag_category_5: null, name: 'x' })).toEqual([1]);
  });

  it('keeps a tag value in its category', () => {
    const v = { id: 1, name: 'A', category_id: 4 };
    expect(() => checkTagValueUpdate(v, { ...v, name: 'B' })).not.toThrow();
    rejects(() => checkTagValueUpdate(v, { category_id: 5 }));
  });

  it('requires tag names', () => {
    const v = { id: 1, name: 'A', category_id: 4 };
    rejects(() => checkTagValueUpdate(v, { name: ' ' }), /empty/);
    expect(() => checkTagCategoryUpdate({ id: 4 })).not.toThrow();
    expect(() => checkTagCategoryUpdate({ id: 4, name: 'Mood' })).not.toThrow();
    rejects(() => checkTagCategoryUpdate({ id: 4, name: '' }), /empty/);
    expect(() => checkName('Thing', 'ok')).not.toThrow();
    rejects(() => checkName('Thing', null), /empty/);
  });
});

// ============================================================================
// Properties
// ============================================================================

describe('property rules', () => {
  it('only defines templates for nodes and conversations, with known types', () => {
    expect(() => checkPropertyTemplateCreate({ name: 'Mood', parent: TABLE_NODES.id, type: PROPERTY_TYPE_STRING.id })).not.toThrow();
    expect(() =>
      checkPropertyTemplateCreate({ name: 'Done', parent: TABLE_CONVERSATIONS.id, type: PROPERTY_TYPE_BOOLEAN.id })
    ).not.toThrow();
    rejects(() => checkPropertyTemplateCreate({ name: 'Mood', parent: 999, type: PROPERTY_TYPE_STRING.id }));
    rejects(() => checkPropertyTemplateCreate({ name: ' ', parent: TABLE_NODES.id, type: PROPERTY_TYPE_STRING.id }), /empty/);
    rejects(() => checkPropertyTemplateUpdate(template(), { name: '' }), /empty/);
    rejects(() => checkPropertyTemplateCreate({ name: 'Mood', parent: TABLE_NODES.id, type: 99 }));
    rejects(() => checkPropertyTemplateUpdate(template(), { parent: TABLE_CONVERSATIONS.id }));
    rejects(() => checkPropertyTemplateUpdate(template(), { type: 99 }));
  });

  it('checks predefined values against the template type', () => {
    expect(() => checkPropertyValue(value(), template())).not.toThrow();
    rejects(() => checkPropertyValue(value(), null), /not found/);
    rejects(() => checkPropertyValue(value(), template({ type: PROPERTY_TYPE_BOOLEAN.id })), /Boolean/);
    rejects(() => checkPropertyValue(value({ value_string: null }), template()));
    rejects(() => checkPropertyValue(value({ value_string: '  ' }), template()), /non-empty/);
    expect(() =>
      checkPropertyValue(value({ value_integer: 3 }), template({ type: PROPERTY_TYPE_INTEGER.id }))
    ).not.toThrow();
    rejects(() => checkPropertyValue(value({ value_integer: 1.5 }), template({ type: PROPERTY_TYPE_INTEGER.id })));
    expect(() =>
      checkPropertyValue(value({ value_decimal: 1.5 }), template({ type: PROPERTY_TYPE_DECIMAL.id }))
    ).not.toThrow();
    rejects(() => checkPropertyValue(value(), template({ type: PROPERTY_TYPE_DECIMAL.id })));
    rejects(() => checkPropertyValueUpdate(value(), { template_id: 9 }));
  });

  it('uses templates for the right entity type', () => {
    const custom = { template: 7, is_reference: false, reference_value: null };
    expect(() => checkPropertyAssignment(custom, template(), TABLE_NODES.id, null)).not.toThrow();
    rejects(() => checkPropertyAssignment(custom, template(), TABLE_CONVERSATIONS.id, null), /not defined/);
    rejects(() => checkPropertyAssignment(custom, null, TABLE_NODES.id, null), /not found/);
  });

  it('references only values of the same template', () => {
    const ref = { template: 7, is_reference: true, reference_value: 8 };
    expect(() => checkPropertyAssignment(ref, template(), TABLE_NODES.id, value())).not.toThrow();
    rejects(() => checkPropertyAssignment(ref, template(), TABLE_NODES.id, value({ template_id: 70 })));
    rejects(() => checkPropertyAssignment(ref, template(), TABLE_NODES.id, null));
    // Empty reference: what deleting the predefined value leaves behind
    expect(() =>
      checkPropertyAssignment({ ...ref, reference_value: null }, template(), TABLE_NODES.id, null)
    ).not.toThrow();
    rejects(() =>
      checkPropertyAssignment({ ...ref, is_reference: false }, template(), TABLE_NODES.id, null),
      /cannot also set/
    );
  });

  it('keeps a property on its entity and template', () => {
    const p = { parent: 10, template: 7 };
    expect(() => checkPropertyUpdate(p, { ...p })).not.toThrow();
    rejects(() => checkPropertyUpdate(p, { parent: 11 }));
    rejects(() => checkPropertyUpdate(p, { template: 8 }));
  });
});
