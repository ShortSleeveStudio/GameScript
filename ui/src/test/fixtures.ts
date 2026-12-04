/**
 * Helpers for crud integration tests: read rows straight from the test database and
 * build common starting states.
 */

import type { Node as FlowNode, Edge as FlowEdge } from '@xyflow/svelte';
import type { Edge, Localization, Node, Row, TableRef } from '@gamescript/shared';
import { conversations, nodes, edges, codeOutputFolder } from '$lib/crud';
import { testBridge } from './test-bridge.js';

/** All rows of a table (straight from the database). */
export async function rows<T = Row>(table: TableRef | string, where = ''): Promise<T[]> {
  const name = typeof table === 'string' ? table : table.name;
  return testBridge.rawQuery<T>(`SELECT * FROM "${name}" ${where}`);
}

export async function row<T = Row>(table: TableRef | string, id: number): Promise<T | undefined> {
  return (await rows<T>(table, `WHERE id = ${Number(id)}`))[0];
}

export async function count(table: TableRef | string, where = ''): Promise<number> {
  return (await rows(table, where)).length;
}

/** A conversation with its root node and `dialogueCount` dialogue nodes. */
export async function conversationWithNodes(dialogueCount = 2, name = 'Test') {
  const conversation = await conversations.create({ name });
  const all = await nodes.getByParent(conversation.id);
  const root = all.find((n) => n.type === 'root')!;
  const created = await nodes.createMany(
    Array.from({ length: dialogueCount }, (_, i) => ({
      conversationId: conversation.id,
      position_x: 100 * i,
      position_y: 100,
    }))
  );
  return { conversation, root, nodes: created.map((c) => c.node) };
}

/** Connect root -> n0 -> n1 -> ... */
export async function chain(conversationId: number, root: Node, chainNodes: Node[]): Promise<Edge[]> {
  const result: Edge[] = [];
  let previous = root;
  for (const node of chainNodes) {
    result.push(await edges.create({ conversationId, source: previous.id, target: node.id }));
    previous = node;
  }
  return result;
}

export async function enableCodeFolder(folder = 'Dialogue'): Promise<void> {
  await codeOutputFolder.setCodeOutputFolder(folder);
}

/** Graph-selection stand-ins: the copy/paste code reads rows from `data.rowView`. */
export function flowNode(node: Node): FlowNode {
  return { id: String(node.id), position: { x: node.position_x, y: node.position_y }, data: { rowView: { getValue: () => ({ ...node }) } } } as unknown as FlowNode;
}

export function flowEdge(edge: Edge): FlowEdge {
  return { id: String(edge.id), source: String(edge.source), target: String(edge.target), data: { rowView: { getValue: () => ({ ...edge }) } } } as unknown as FlowEdge;
}

/** The x-source (source language) text column of a localization. */
export const SOURCE_TEXT = 'locale_1_form_other_other';

export function sourceText(localization: Localization | undefined): string | null {
  return (localization as Record<string, unknown> | undefined)?.[SOURCE_TEXT] as string | null;
}
