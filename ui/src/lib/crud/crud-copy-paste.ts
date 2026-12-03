/**
 * Copy/paste functionality for graph nodes and edges.
 *
 * Uses db methods directly (not other CRUD modules) because:
 * 1. Paste needs a single undo action for the entire operation, not per-item
 * 2. We need transaction wrapping for atomicity
 * 3. Other CRUD modules register their own undoables which would conflict
 *
 * Paste keeps the data rules intact:
 * - Conditions/actions are copied as code: each pasted node gets its own method,
 *   rewritten for its new id, so has_condition/has_action always have a method.
 * - Logic nodes get no text localizations; dialogue nodes get copies of their text
 *   in every locale that still exists.
 * - References that no longer exist (actors, locales, tags, properties) are dropped
 *   or reset rather than failing the paste.
 */

import type { Node as FlowNode, Edge as FlowEdge, Viewport } from '@xyflow/svelte';
import {
  query,
  checkConversationWritable,
  generateMethodStub,
  getMethodNameForTemplate,
  isLocaleFormColumn,
  isTagCategoryColumn,
  parseLocaleFormColumn,
  retargetMethodCode,
  tagCategoryColumnToId,
  DB_DEFAULT_ACTOR_ID,
  METHOD_TYPE_ACTION,
  METHOD_TYPE_CONDITION,
  NODE_TYPE_LOGIC,
  NODE_TYPE_ROOT,
  TABLE_ACTORS,
  TABLE_CONVERSATIONS,
  TABLE_EDGES,
  TABLE_LOCALES,
  TABLE_LOCALIZATIONS,
  TABLE_LOCALIZATION_TAG_VALUES,
  TABLE_NODES,
  TABLE_NODE_PROPERTIES,
  TABLE_PROPERTY_TEMPLATES,
  TABLE_PROPERTY_VALUES,
  type Actor,
  type CodeTemplateType,
  type Conversation,
  type Edge as DbEdge,
  type Locale,
  type Localization,
  type LocalizationTagValue,
  type MethodType,
  type Node as DbNode,
  type NodeProperty,
  type PropertyTemplate,
  type PropertyValue,
} from '@gamescript/shared';
import { db } from '$lib/db';
import { relayoutIfAuto, registerUndoableWithLayout } from './crud-layout.js';
import { bridge } from '$lib/api/bridge';
import { registerUndoable, Undoable } from '$lib/undo';
import { connectionEpoch } from '$lib/stores/connection.js';
import type { NodeData, EdgeData } from '$lib/components/graph/utils/types.js';
import { selectByIds, validateRestore } from './crud-rules.js';
import { getCodeTemplate } from './crud-code-template.js';
import { getCodeOutputFolder } from './crud-code-output-folder.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Information about a copied node and its associated data.
 */
export interface NodeInfo {
  node: Partial<DbNode>;
  voiceText: Partial<Localization> | null;
  uiResponseText: Partial<Localization> | null;
  properties: Partial<NodeProperty>[];
  /** Id of the node this was copied from (its method code refers to this id) */
  sourceNodeId: number;
  /** Full method code (with attribute) at copy time, or null if none could be read */
  conditionCode: string | null;
  actionCode: string | null;
}

/**
 * Information about a copied edge with source/target indices into the nodes array.
 * Using indices instead of object references so structuredClone works correctly.
 */
export interface CopyEdge {
  edge: Partial<DbEdge>;
  sourceIndex: number;
  targetIndex: number;
}

/**
 * Complete copy data including nodes, edges, and viewport state.
 */
export interface CopyData {
  nodes: NodeInfo[];
  edges: CopyEdge[];
  viewport: Viewport;
  /** Code template the method code was written for */
  codeTemplate: CodeTemplateType;
}

// ============================================================================
// Module State
// ============================================================================

let isCopying = false;
let copyData: CopyData | null = null;

// Copied rows reference actors, tags and properties by id, which mean different rows in
// another database. Forget the clipboard whenever the connection changes.
connectionEpoch.subscribe(() => {
  copyData = null;
});

// ============================================================================
// Copy Operation
// ============================================================================

async function readMethodCode(
  conversationId: number,
  nodeId: number,
  methodType: MethodType,
  template: CodeTemplateType
): Promise<string | null> {
  try {
    const result = await bridge.getMethodBody(
      conversationId,
      getMethodNameForTemplate(nodeId, methodType, template),
      template
    );
    return result.fullText || null;
  } catch {
    // Method missing or IDE unavailable: paste falls back to a fresh stub
    return null;
  }
}

function stripIds<T extends object>(row: T, keys: string[]): Partial<T> {
  const copy = { ...row } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as Partial<T>;
}

/**
 * Copy selected nodes and edges to the internal clipboard.
 *
 * Gathers all node data including associated localizations, properties and
 * condition/action code, then strips IDs and foreign keys to prepare for paste.
 */
export async function createCopyData(
  nodesSelected: FlowNode[],
  edgesSelected: FlowEdge[],
  viewport: Viewport
): Promise<void> {
  if (isCopying) return;
  if (nodesSelected.length === 0 && edgesSelected.length === 0) return;

  isCopying = true;
  try {
    const codeTemplate = await getCodeTemplate();

    // Map from original node ID to index in the nodes array
    const nodeIdToIndex = new Map<number, number>();
    const copyNodes: NodeInfo[] = [];
    const copyEdges: CopyEdge[] = [];

    for (const flowNode of nodesSelected) {
      const nodeData = flowNode.data as NodeData;
      const dbNode: DbNode = { ...nodeData.rowView.getValue() };

      // Skip root nodes - they can't be copied
      if (dbNode.type === NODE_TYPE_ROOT.name) continue;

      const localizationIds = [dbNode.voice_text, dbNode.ui_response_text];
      const localizations = await selectByIds<Localization>(TABLE_LOCALIZATIONS, localizationIds);
      const copyLocalization = (id: number | null): Partial<Localization> | null => {
        const loc = id === null ? undefined : localizations.get(id);
        return loc ? stripIds(loc, ['id', 'parent']) : null;
      };

      const properties = await db.select<NodeProperty>(
        TABLE_NODE_PROPERTIES,
        query<NodeProperty>().where('parent').eq(dbNode.id).build()
      );

      const nodeInfo: NodeInfo = {
        node: stripIds(dbNode, ['id', 'parent', 'voice_text', 'ui_response_text']),
        voiceText: copyLocalization(dbNode.voice_text),
        uiResponseText: copyLocalization(dbNode.ui_response_text),
        properties: properties.map((p) => stripIds(p, ['id', 'parent'])),
        sourceNodeId: dbNode.id,
        conditionCode: dbNode.has_condition
          ? await readMethodCode(dbNode.parent, dbNode.id, METHOD_TYPE_CONDITION, codeTemplate)
          : null,
        actionCode: dbNode.has_action
          ? await readMethodCode(dbNode.parent, dbNode.id, METHOD_TYPE_ACTION, codeTemplate)
          : null,
      };

      nodeIdToIndex.set(dbNode.id, copyNodes.length);
      copyNodes.push(nodeInfo);
    }

    // Process edges - only include edges where both source and target are copied
    for (const flowEdge of edgesSelected) {
      const edgeData = flowEdge.data as EdgeData;
      const dbEdge: DbEdge = { ...edgeData.rowView.getValue() };

      const sourceIndex = nodeIdToIndex.get(dbEdge.source);
      const targetIndex = nodeIdToIndex.get(dbEdge.target);

      if (sourceIndex !== undefined && targetIndex !== undefined) {
        copyEdges.push({
          edge: stripIds(dbEdge, ['id', 'source', 'target']),
          sourceIndex,
          targetIndex,
        });
      }
    }

    copyData = {
      nodes: copyNodes,
      edges: copyEdges,
      viewport: { ...viewport },
      codeTemplate,
    };
  } finally {
    isCopying = false;
  }
}

// ============================================================================
// Paste Operation
// ============================================================================

/** What exists now, used to drop references that went away since the copy. */
interface PasteContext {
  localeIds: Set<number>;
  actorIds: Set<number>;
  tagValues: Map<number, LocalizationTagValue>;
  templates: Map<number, PropertyTemplate>;
  propertyValues: Map<number, PropertyValue>;
}

async function loadPasteContext(data: CopyData): Promise<PasteContext> {
  const localizations = data.nodes.flatMap((n) => [n.voiceText, n.uiResponseText]).filter((l) => l !== null);
  const locales = await db.select<Locale>(TABLE_LOCALES, query<Locale>().build());

  const actorIds = [
    ...data.nodes.map((n) => n.node.actor),
    ...localizations.map((l) => l.subject_actor),
  ];
  const tagValueIds = localizations.flatMap((l) =>
    Object.entries(l)
      .filter(([key, value]) => isTagCategoryColumn(key) && value !== null && value !== undefined)
      .map(([, value]) => Number(value))
  );
  const properties = data.nodes.flatMap((n) => n.properties);

  return {
    localeIds: new Set(locales.map((l) => l.id)),
    actorIds: new Set((await selectByIds<Actor>(TABLE_ACTORS, actorIds)).keys()),
    tagValues: await selectByIds<LocalizationTagValue>(TABLE_LOCALIZATION_TAG_VALUES, tagValueIds),
    templates: await selectByIds<PropertyTemplate>(TABLE_PROPERTY_TEMPLATES, properties.map((p) => p.template)),
    propertyValues: await selectByIds<PropertyValue>(TABLE_PROPERTY_VALUES, properties.map((p) => p.reference_value)),
  };
}

/** Copy a localization's text, subject and tags, keeping only what still exists. */
function buildLocalization(
  copied: Partial<Localization> | null,
  parent: number,
  ctx: PasteContext
): Omit<Localization, 'id'> {
  const row: Record<string, unknown> = {
    parent,
    name: copied?.name ?? null,
    // Node text is owned by the node, whatever the source row said
    is_system_created: true,
    subject_actor: null,
    subject_gender: copied?.subject_gender ?? null,
    is_templated: copied?.is_templated ?? false,
  };
  if (!copied) return row as Omit<Localization, 'id'>;

  const subjectActor = copied.subject_actor ?? null;
  if (subjectActor !== null && ctx.actorIds.has(subjectActor)) row.subject_actor = subjectActor;

  for (const [key, value] of Object.entries(copied)) {
    if (isLocaleFormColumn(key)) {
      const parsed = parseLocaleFormColumn(key);
      if (parsed && ctx.localeIds.has(parsed.localeId)) row[key] = value;
    } else if (isTagCategoryColumn(key) && value !== null && value !== undefined) {
      const tagValue = ctx.tagValues.get(Number(value));
      if (tagValue && tagValue.category_id === tagCategoryColumnToId(key)) row[key] = tagValue.id;
    }
  }
  return row as Omit<Localization, 'id'>;
}

type NewNodeProperty = Pick<
  NodeProperty,
  'parent' | 'template' | 'is_reference' | 'reference_value' | 'value_string' | 'value_integer' | 'value_decimal' | 'value_boolean'
>;

type NewNode = Pick<
  DbNode,
  | 'parent' | 'type' | 'actor' | 'voice_text' | 'ui_response_text' | 'is_prevent_response'
  | 'position_x' | 'position_y' | 'has_condition' | 'has_action' | 'notes' | 'is_system_created'
>;

/** Copy a node property if its template still exists; drop a reference whose value is gone. */
function buildProperty(
  copied: Partial<NodeProperty>,
  parent: number,
  ctx: PasteContext
): NewNodeProperty | null {
  const template = copied.template === undefined ? undefined : ctx.templates.get(copied.template);
  if (!template || template.parent !== TABLE_NODES.id) return null;

  const row = { ...copied, parent } as NewNodeProperty;
  if (row.is_reference) {
    const value = row.reference_value === null ? undefined : ctx.propertyValues.get(row.reference_value);
    if (!value || value.template_id !== template.id) row.reference_value = null;
  } else {
    row.reference_value = null;
  }
  return row;
}

interface PastedMethod {
  name: string;
  code: string;
}

interface PastedRows {
  localizations: Localization[];
  nodes: DbNode[];
  properties: NodeProperty[];
  edges: DbEdge[];
  methods: PastedMethod[];
}

async function deletePastedRows(rows: PastedRows): Promise<void> {
  await db.transaction(async (tx) => {
    if (rows.edges.length > 0) await db.delete(TABLE_EDGES, rows.edges.map((e) => e.id), tx);
    if (rows.properties.length > 0) await db.delete(TABLE_NODE_PROPERTIES, rows.properties.map((p) => p.id), tx);
    if (rows.nodes.length > 0) await db.delete(TABLE_NODES, rows.nodes.map((n) => n.id), tx);
    if (rows.localizations.length > 0) await db.delete(TABLE_LOCALIZATIONS, rows.localizations.map((l) => l.id), tx);
  });
}

async function restorePastedRows(rows: PastedRows): Promise<void> {
  await db.transaction(async (tx) => {
    if (rows.localizations.length > 0) await db.insertMany<Localization>(TABLE_LOCALIZATIONS, rows.localizations, tx);
    if (rows.nodes.length > 0) await db.insertMany<DbNode>(TABLE_NODES, rows.nodes, tx);
    if (rows.properties.length > 0) await db.insertMany<NodeProperty>(TABLE_NODE_PROPERTIES, rows.properties, tx);
    if (rows.edges.length > 0) await db.insertMany<DbEdge>(TABLE_EDGES, rows.edges, tx);
  });
}

async function writeMethods(
  conversationId: number,
  methods: PastedMethod[],
  template: CodeTemplateType
): Promise<void> {
  const written: string[] = [];
  try {
    for (const method of methods) {
      await bridge.restoreMethod(conversationId, method.name, method.code, template);
      written.push(method.name);
    }
  } catch (error) {
    if (written.length > 0) await bridge.deleteMethodsSilent(conversationId, written, template);
    throw error;
  }
}

/**
 * Paste copied nodes and edges into the specified conversation.
 *
 * Clones the copy data, updates parent references to the target conversation,
 * adjusts positions based on viewport differences, inserts all records, and
 * writes the condition/action code for the pasted nodes.
 *
 * All inserts are wrapped in a transaction; if writing code fails, the paste is
 * rolled back. A single undo action is registered for the entire paste.
 */
export async function pasteCopyData(
  parentConversationId: number,
  viewport: Viewport
): Promise<void> {
  if (!copyData || copyData.nodes.length === 0) return;

  checkConversationWritable(
    await db.selectById<Conversation>(TABLE_CONVERSATIONS, parentConversationId),
    parentConversationId
  );

  const clonedData: CopyData = structuredClone(copyData);
  const ctx = await loadPasteContext(clonedData);

  const codeTemplate = await getCodeTemplate();
  // Without a code folder (or outside an IDE) no method can be written, so none is pasted
  const canWriteCode = bridge.isIde && (await getCodeOutputFolder()) !== null;
  const reuseCopiedCode = clonedData.codeTemplate === codeTemplate;

  // Calculate position adjustment based on viewport differences
  const xDiff =
    viewport.x / viewport.zoom - clonedData.viewport.x / clonedData.viewport.zoom;
  const yDiff =
    viewport.y / viewport.zoom - clonedData.viewport.y / clonedData.viewport.zoom;
  const scaleDiff = clonedData.viewport.zoom / viewport.zoom;

  const pasted: PastedRows = { localizations: [], nodes: [], properties: [], edges: [], methods: [] };
  const newNodeIds: number[] = [];

  await db.transaction(async (tx) => {
    for (const nodeInfo of clonedData.nodes) {
      const node = { ...nodeInfo.node } as NewNode;
      node.parent = parentConversationId;
      node.position_x = (node.position_x ?? 0) * scaleDiff - xDiff;
      node.position_y = (node.position_y ?? 0) * scaleDiff - yDiff;
      if (!ctx.actorIds.has(node.actor)) node.actor = DB_DEFAULT_ACTOR_ID;
      node.has_condition = Boolean(node.has_condition) && canWriteCode;
      node.has_action = Boolean(node.has_action) && canWriteCode;
      node.voice_text = null;
      node.ui_response_text = null;

      // Only dialogue nodes have text
      if (node.type !== NODE_TYPE_LOGIC.name) {
        const voiceText = await db.insert<Localization>(
          TABLE_LOCALIZATIONS,
          buildLocalization(nodeInfo.voiceText, parentConversationId, ctx),
          tx
        );
        const uiResponseText = await db.insert<Localization>(
          TABLE_LOCALIZATIONS,
          buildLocalization(nodeInfo.uiResponseText, parentConversationId, ctx),
          tx
        );
        pasted.localizations.push({ ...voiceText }, { ...uiResponseText });
        node.voice_text = voiceText.id;
        node.ui_response_text = uiResponseText.id;
      }

      const inserted = await db.insert<DbNode>(TABLE_NODES, node as Omit<DbNode, 'id'>, tx);
      pasted.nodes.push({ ...inserted });
      newNodeIds.push(inserted.id);

      for (const copied of nodeInfo.properties) {
        const property = buildProperty(copied, inserted.id, ctx);
        if (!property) continue;
        pasted.properties.push({
          ...(await db.insert<NodeProperty>(TABLE_NODE_PROPERTIES, property as Omit<NodeProperty, 'id'>, tx)),
        });
      }

      // Code for the pasted node: the copied method rewritten for the new id, or a fresh stub
      const methods: Array<[boolean, MethodType, string | null]> = [
        [node.has_condition, METHOD_TYPE_CONDITION, nodeInfo.conditionCode],
        [node.has_action, METHOD_TYPE_ACTION, nodeInfo.actionCode],
      ];
      for (const [enabled, methodType, copiedCode] of methods) {
        if (!enabled) continue;
        const name = getMethodNameForTemplate(inserted.id, methodType, codeTemplate);
        const code = reuseCopiedCode && copiedCode
          ? retargetMethodCode(copiedCode, nodeInfo.sourceNodeId, inserted.id, methodType, codeTemplate)
          : generateMethodStub(name, methodType, codeTemplate);
        pasted.methods.push({ name, code });
      }
    }

    // Insert edges using indices to look up new node IDs
    for (const copyEdge of clonedData.edges) {
      const source = newNodeIds[copyEdge.sourceIndex];
      const target = newNodeIds[copyEdge.targetIndex];
      if (source === undefined || target === undefined) continue;

      const edge = { ...copyEdge.edge, parent: parentConversationId, source, target } as Omit<DbEdge, 'id'>;
      pasted.edges.push({ ...(await db.insert<DbEdge>(TABLE_EDGES, edge, tx)) });
    }
  });

  // Write code after the rows exist; roll the paste back if that fails
  try {
    await writeMethods(parentConversationId, pasted.methods, codeTemplate);
  } catch (error) {
    await deletePastedRows(pasted);
    throw error;
  }

  const nodeCount = pasted.nodes.length;
  const edgeCount = pasted.edges.length;

  registerUndoableWithLayout([parentConversationId], 
    new Undoable(
      `Paste ${nodeCount} node${nodeCount === 1 ? '' : 's'}${edgeCount > 0 ? ` and ${edgeCount} connection${edgeCount === 1 ? '' : 's'}` : ''}`,
      async () => {
        // Undo: remove the code (keeping any edits for redo), then the rows
        if (pasted.methods.length > 0) {
          const result = await bridge.deleteMethodsSilent(
            parentConversationId,
            pasted.methods.map((m) => m.name),
            codeTemplate
          );
          for (const method of pasted.methods) {
            method.code = result.deletedMethods[method.name] || method.code;
          }
        }
        await deletePastedRows(pasted);
      },
      async () => {
        // Redo: restore the same rows (same ids), then their code
        await validateRestore({
          localizations: pasted.localizations,
          nodes: pasted.nodes,
          edges: pasted.edges,
          nodeProperties: pasted.properties,
        });
        await restorePastedRows(pasted);
        await writeMethods(parentConversationId, pasted.methods, codeTemplate);
      }
    )
  );
  await relayoutIfAuto([parentConversationId]);
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Check if there is data available to paste.
 */
export function hasCopyData(): boolean {
  return copyData !== null && copyData.nodes.length > 0;
}

/**
 * Clear the copy data.
 */
export function clearCopyData(): void {
  copyData = null;
}
