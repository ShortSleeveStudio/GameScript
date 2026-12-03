/**
 * CRUD operations for the code_template table.
 *
 * This is a singleton table with a single row (id = 1) that stores the
 * selected code template type: 'unity' | 'godot' | 'unreal'.
 * The row is created during schema initialization with default value 'unity'.
 */

import { db, TABLE_CODE_TEMPLATE } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import { query, checkCodeTemplate, DataRuleError, TABLE_NODES, type CodeTemplate, type Node } from '@gamescript/shared';

/** The singleton row ID (always 1, created during schema initialization) */
const SINGLETON_ID = 1;

/** Valid code template values */
export type CodeTemplateValue = 'unity' | 'godot' | 'unreal';

// ============================================================================
// Write
// ============================================================================

/**
 * Code cannot be converted between engines, and methods are looked up by the template's
 * file extension and naming. So the template can only change while no node has a
 * condition or action (otherwise those nodes would point at methods that no longer resolve).
 */
async function checkNoCodeExists(template: CodeTemplateValue): Promise<void> {
    const current = await getCodeTemplate();
    if (current === template) return;
    const nodes = await db.select<Node>(
        TABLE_NODES,
        query<Node>().where('has_condition').eq(true).or('has_action').eq(true).limit(1).build()
    );
    if (nodes.length > 0) {
        throw new DataRuleError(
            `Cannot change the code template while nodes have conditions or actions (node ${nodes[0].id}). Remove them first.`
        );
    }
}

/**
 * Set the code template value with undo support.
 * The row always exists (created during schema initialization).
 *
 * @param template - The code template type: 'unity' | 'godot' | 'unreal'
 */
export async function setCodeTemplate(template: CodeTemplateValue): Promise<void> {
    checkCodeTemplate(template);
    await checkNoCodeExists(template);
    // Get the current value for undo
    const currentRow = await db.selectById<CodeTemplate>(TABLE_CODE_TEMPLATE, SINGLETON_ID);
    const oldValue = (currentRow?.value as CodeTemplateValue | null) ?? 'unity';

    // Update the singleton row
    await db.updatePartial<CodeTemplate>(TABLE_CODE_TEMPLATE, SINGLETON_ID, {
        value: template,
    });

    registerUndoable(
        new Undoable(
            'Set code template',
            async () => {
                // Undo: restore old value
                await checkNoCodeExists(oldValue);
                await db.updatePartial<CodeTemplate>(TABLE_CODE_TEMPLATE, SINGLETON_ID, {
                    value: oldValue,
                });
            },
            async () => {
                // Redo: set new value again
                await checkNoCodeExists(template);
                await db.updatePartial<CodeTemplate>(TABLE_CODE_TEMPLATE, SINGLETON_ID, {
                    value: template,
                });
            }
        )
    );
}

// ============================================================================
// Read
// ============================================================================

/** The configured code template ('unity' when unset). */
export async function getCodeTemplate(): Promise<CodeTemplateValue> {
    const row = await db.selectById<CodeTemplate>(TABLE_CODE_TEMPLATE, SINGLETON_ID);
    const value = row?.value;
    return value === 'godot' || value === 'unreal' || value === 'unity' ? value : 'unity';
}
