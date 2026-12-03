/**
 * Identity of the open VS Code workspace, for keeping per-project state apart (the MCP
 * server's port and token, the webview's saved database connection).
 */

import * as vscode from 'vscode';
import { createHash } from 'node:crypto';

/** SHA-256 of the open workspace (workspace file or first folder), or null for a window without one. */
export function workspaceHash(): string | null {
  const uri = vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0]?.uri;
  return uri ? createHash('sha256').update(uri.toString()).digest('hex') : null;
}

/** Short key for the open workspace ('' for a window without one). */
export function workspaceKey(): string {
  return workspaceHash()?.slice(0, 16) ?? '';
}
