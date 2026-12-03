/**
 * CRUD operations for code methods (conditions and actions).
 *
 * Handles both database flag updates and code file operations with proper undo support.
 * When a method is enabled/disabled, both the DB flag and the code file are updated atomically.
 */

import { db } from '$lib/db';
import { bridge } from '$lib/api/bridge';
import { registerUndoable, Undoable } from '$lib/undo';
import type { Node, CodeTemplateType, CodeOutputFolder } from '@gamescript/shared';
import {
    TABLE_NODES,
    TABLE_CODE_OUTPUT_FOLDER,
    type MethodType,
    METHOD_TYPE_CONDITION,
    DataRuleError,
    checkNodeMethodEnable,
    getMethodNameForTemplate,
} from '@gamescript/shared';
import { getCodeTemplate } from './crud-code-template.js';
import { validateConversationsWritable } from './crud-rules.js';

/** code_output_folder is a singleton table; its row is created during schema initialization. */
const CODE_OUTPUT_FOLDER_ROW_ID = 1;

/**
 * The method must be the one generated for this node, in the node's own conversation file,
 * for the project's code template.
 */
async function checkMethodTarget(
    node: Node,
    conversationId: number,
    methodName: string,
    methodType: MethodType,
    codeTemplate: CodeTemplateType
): Promise<void> {
    const storedTemplate = await getCodeTemplate();
    if (codeTemplate !== storedTemplate) {
        throw new DataRuleError(`The code template is "${storedTemplate}", not "${codeTemplate}"`);
    }
    if (node.parent !== conversationId) {
        throw new DataRuleError(`Node ${node.id} does not belong to conversation ${conversationId}`);
    }
    const expected = getMethodNameForTemplate(node.id, methodType, codeTemplate);
    if (methodName !== expected) {
        throw new DataRuleError(`Method name for node ${node.id} must be "${expected}"`);
    }
}

export type { MethodType };

/**
 * Rules for writing a method: the node exists in a live conversation, the target matches,
 * and the flag is in the expected state. Writing a method (not removing one) also needs a
 * code folder and a non-root node.
 */
async function checkMethodState(
    nodeId: number,
    conversationId: number,
    methodName: string,
    methodType: MethodType,
    codeTemplate: CodeTemplateType,
    expectEnabled: boolean
): Promise<Node> {
    const node = await db.selectById<Node>(TABLE_NODES, nodeId);
    if (!expectEnabled) {
        const folder = await db.selectById<CodeOutputFolder>(TABLE_CODE_OUTPUT_FOLDER, CODE_OUTPUT_FOLDER_ROW_ID);
        checkNodeMethodEnable(node, nodeId, folder?.value ?? null);
    } else if (!node) {
        throw new DataRuleError(`Node ${nodeId} not found`);
    }
    await validateConversationsWritable([node.parent]);
    await checkMethodTarget(node, conversationId, methodName, methodType, codeTemplate);
    const columnName = methodType === METHOD_TYPE_CONDITION ? 'has_condition' : 'has_action';
    if (Boolean(node[columnName]) !== expectEnabled) {
        throw new DataRuleError(
            expectEnabled ? `Node ${nodeId} has no ${methodType}` : `Node ${nodeId} already has a ${methodType}`
        );
    }
    return node;
}


export interface EnableMethodParams {
    /** The node to update */
    node: Node;
    /** The conversation ID (for file operations) */
    conversationId: number;
    /** The method name (e.g., "Node_123_Condition") */
    methodName: string;
    /** The type of method */
    methodType: MethodType;
    /** The code template to use */
    codeTemplate: CodeTemplateType;
    /** Description for undo */
    undoDescription: string;
}

export interface DisableMethodParams {
    /** The node to update */
    node: Node;
    /** The conversation ID (for file operations) */
    conversationId: number;
    /** The method name (e.g., "Node_123_Condition") */
    methodName: string;
    /** The type of method */
    methodType: MethodType;
    /** The code template to use */
    codeTemplate: CodeTemplateType;
    /**
     * true: show the IDE's delete preview and let the user cancel (interactive UI).
     * false: delete without asking (automation).
     */
    confirm: boolean;
    /** Description for undo */
    undoDescription: string;
}

// ============================================================================
// Enable Method
// ============================================================================

/**
 * Enable a method (condition or action) on a node.
 * Creates the method stub in the code file and sets the DB flag.
 * Registers undo that deletes the method and reverts the flag.
 */
export async function enableMethod(params: EnableMethodParams): Promise<void> {
    const { conversationId, methodName, methodType, codeTemplate, undoDescription } = params;
    const columnName = methodType === METHOD_TYPE_CONDITION ? 'has_condition' : 'has_action';
    const nodeId = params.node.id;

    await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, false);

    // Create the method stub, then set only the flag column
    await bridge.createMethod(conversationId, methodName, methodType, codeTemplate);
    await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: true } as Node]);

    // Code the user wrote after enabling, kept by undo so redo brings it back
    let code = '';

    registerUndoable(
        new Undoable(
            undoDescription,
            async () => {
                await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, true);
                const result = await bridge.deleteMethodsSilent(conversationId, [methodName], codeTemplate);
                code = result.deletedMethods[methodName] ?? '';
                await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: false } as Node]);
            },
            async () => {
                await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, false);
                if (code) {
                    await bridge.restoreMethod(conversationId, methodName, code, codeTemplate);
                } else {
                    await bridge.createMethod(conversationId, methodName, methodType, codeTemplate);
                }
                await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: true } as Node]);
            }
        )
    );
}

// ============================================================================
// Disable Method
// ============================================================================

/**
 * Disable a method (condition or action) on a node: delete its code and clear the flag.
 * The deleted code is kept so undo can restore it.
 *
 * @returns false if the user cancelled the delete preview (nothing changed)
 */
export async function disableMethod(params: DisableMethodParams): Promise<boolean> {
    const { conversationId, methodName, methodType, codeTemplate, confirm, undoDescription } = params;
    const columnName = methodType === METHOD_TYPE_CONDITION ? 'has_condition' : 'has_action';
    const nodeId = params.node.id;

    await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, true);

    let capturedCode = '';
    if (confirm) {
        // Capture the code (with attributes) before the preview deletes it
        try {
            const method = await bridge.getMethodBody(conversationId, methodName, codeTemplate);
            capturedCode = method.fullText || method.body || '';
        } catch {
            // Method missing from the file: nothing to capture
        }
        const result = await bridge.deleteMethod(conversationId, methodName, codeTemplate);
        // An error (e.g. the method could not be located) is not a cancel: report it
        if (result.error) throw new Error(result.error);
        if (!result.accepted) return false;
    } else {
        const result = await bridge.deleteMethodsSilent(conversationId, [methodName], codeTemplate);
        capturedCode = result.deletedMethods[methodName] ?? '';
    }

    await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: false } as Node]);

    registerUndoable(
        new Undoable(
            undoDescription,
            async () => {
                // Undo: restore the deleted method and set the flag again
                await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, false);
                if (capturedCode) {
                    await bridge.restoreMethod(conversationId, methodName, capturedCode, codeTemplate);
                } else {
                    await bridge.createMethod(conversationId, methodName, methodType, codeTemplate);
                }
                await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: true } as Node]);
            },
            async () => {
                // Redo: delete the method again (keeping edits made after undo) and clear the flag
                await checkMethodState(nodeId, conversationId, methodName, methodType, codeTemplate, true);
                const result = await bridge.deleteMethodsSilent(conversationId, [methodName], codeTemplate);
                capturedCode = result.deletedMethods[methodName] || capturedCode;
                await db.updateRows<Node>(TABLE_NODES, [{ id: nodeId, [columnName]: false } as Node]);
            }
        )
    );
    return true;
}

// ============================================================================
// By node id (the name, file and template are derived, so they cannot mismatch)
// ============================================================================

async function resolveMethodTarget(nodeId: number, methodType: MethodType) {
    const node = await db.selectById<Node>(TABLE_NODES, nodeId);
    if (!node) throw new DataRuleError(`Node ${nodeId} not found`);
    const codeTemplate = await getCodeTemplate();
    return {
        node,
        conversationId: node.parent,
        methodName: getMethodNameForTemplate(node.id, methodType, codeTemplate),
        methodType,
        codeTemplate,
    };
}

/** Add a condition or action stub to a node. */
export async function enableMethodForNode(
    nodeId: number,
    methodType: MethodType,
    undoDescription = `Add ${methodType} to node ${nodeId}`
): Promise<void> {
    const target = await resolveMethodTarget(nodeId, methodType);
    await enableMethod({ ...target, undoDescription });
}

/**
 * Remove a node's condition or action and delete its code.
 * @param options.confirm - show the IDE's delete preview first (interactive UI); default false
 * @returns false if the user cancelled the preview
 */
export async function disableMethodForNode(
    nodeId: number,
    methodType: MethodType,
    options: { confirm?: boolean; undoDescription?: string } = {}
): Promise<boolean> {
    const target = await resolveMethodTarget(nodeId, methodType);
    return disableMethod({
        ...target,
        confirm: options.confirm ?? false,
        undoDescription: options.undoDescription ?? `Remove ${methodType} from node ${nodeId}`,
    });
}
