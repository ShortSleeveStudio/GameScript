/**
 * CRUD operations for the code_output_folder table.
 *
 * This is a singleton table with a single row (id = 1) that stores the
 * relative path to the code output folder within the workspace.
 * The row is created during schema initialization.
 */

import { db, TABLE_CODE_OUTPUT_FOLDER } from '$lib/db';
import { bridge } from '$lib/api/bridge';
import { registerUndoable, Undoable } from '$lib/undo';
import {
    query,
    checkWorkspaceRelativePath,
    getFileExtension,
    DataRuleError,
    TABLE_NODES,
    type CodeOutputFolder,
    type Node,
} from '@gamescript/shared';
import { getCodeTemplate } from './crud-code-template.js';

/** The singleton row ID (always 1, created during schema initialization) */
const SINGLETON_ID = 1;

// ============================================================================
// Write
// ============================================================================

/** Conversations whose nodes have conditions or actions, i.e. that have a code file. */
export async function getConversationsWithCode(): Promise<number[]> {
    const nodes = await db.select<Node>(
        TABLE_NODES,
        query<Node>().where('has_condition').eq(true).or('has_action').eq(true).build()
    );
    return [...new Set(nodes.map((n) => n.parent))];
}

function codeFilePath(folder: string, conversationId: number, extension: string): string {
    return `${folder.replace(/[\\/]+$/, '')}/conv_${conversationId}${extension}`;
}

/**
 * Move the conversation code files from one folder to another. Refuses before moving
 * anything if a target file already exists, so no code is overwritten.
 */
async function moveCodeFiles(from: string, to: string): Promise<void> {
    if (!bridge.isIde) return;
    const extension = getFileExtension(await getCodeTemplate());
    const moves: Array<[string, string]> = [];
    for (const conversationId of await getConversationsWithCode()) {
        const source = codeFilePath(from, conversationId, extension);
        if (!(await bridge.fileExists(source))) continue;
        const target = codeFilePath(to, conversationId, extension);
        if (await bridge.fileExists(target)) {
            throw new DataRuleError(`Cannot move code to "${to}": ${target} already exists`);
        }
        moves.push([source, target]);
    }
    if (moves.length === 0) return;
    await bridge.makeDirectory(to);
    for (const [source, target] of moves) await bridge.renameFile(source, target);
}

/**
 * Set the code output folder with undo support.
 * The row always exists (created during schema initialization).
 *
 * Existing conversation code files move to the new folder, so nodes with conditions or
 * actions keep their methods. Undo moves them back.
 *
 * @param folderPath - The workspace-relative path to the code output folder
 */
export async function setCodeOutputFolder(folderPath: string): Promise<void> {
    checkWorkspaceRelativePath('Code output folder', folderPath);
    const newValue = folderPath.trim();
    const oldValue = await getCodeOutputFolder();
    if (oldValue === newValue) return;

    const apply = async (from: string | null, to: string | null): Promise<void> => {
        if (from && to) await moveCodeFiles(from, to);
        await db.updatePartial<CodeOutputFolder>(TABLE_CODE_OUTPUT_FOLDER, SINGLETON_ID, { value: to });
    };

    await apply(oldValue, newValue);

    registerUndoable(
        new Undoable(
            'Set code output folder',
            () => apply(newValue, oldValue),
            () => apply(oldValue, newValue)
        )
    );
}

// ============================================================================
// Read
// ============================================================================

/** The configured code output folder, or null when none is set. */
export async function getCodeOutputFolder(): Promise<string | null> {
    const row = await db.selectById<CodeOutputFolder>(TABLE_CODE_OUTPUT_FOLDER, SINGLETON_ID);
    const value = row?.value?.trim();
    return value ? value : null;
}
