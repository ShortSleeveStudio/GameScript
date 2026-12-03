/**
 * Request/response channel from the extension's MCP server to the GameScript webview.
 *
 * The webview runs the tools (ui/src/lib/mcp). This sends `mcp:call` / `mcp:listTools`
 * messages and resolves each with the matching `mcp:result` (registered on the panel's
 * message mediator).
 */

import * as vscode from 'vscode';
import type { IncomingMessage, McpResultMessage } from '@gamescript/shared';
import { GameScriptPanel } from '../panel.js';

export type McpOutcome = { ok: true; data: unknown } | { ok: false; error: string };

interface Pending {
  resolve: (outcome: McpOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** How long a tool call may run in the webview. */
const CALL_TIMEOUT_MS = 60_000;
/** How long to wait for a freshly opened panel's webview to start answering. */
const PANEL_START_TIMEOUT_MS = 20_000;
const PING_TIMEOUT_MS = 1_000;

class WebviewRpc {
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;

  /** Called by the panel when the webview answers. */
  handleResult(message: McpResultMessage): void {
    const pending = this.pending.get(message.requestId);
    if (!pending) return; // timed out already
    this.pending.delete(message.requestId);
    clearTimeout(pending.timer);
    pending.resolve(message.ok ? { ok: true, data: message.data } : { ok: false, error: message.error ?? 'Unknown error' });
  }

  /** Called when the panel closes: nothing pending will be answered. */
  failAll(reason: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: reason });
      this.pending.delete(id);
    }
  }

  private send(build: (requestId: string) => IncomingMessage, timeoutMs: number): Promise<McpOutcome> {
    if (!GameScriptPanel.isOpen()) {
      return Promise.resolve({ ok: false, error: 'The GameScript panel is not open.' });
    }
    const requestId = `mcp_${this.nextId++}`;
    return new Promise<McpOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({
          ok: false,
          error:
            'GameScript did not answer in time. The change may still have been applied: read the current state before retrying.',
        });
      }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      GameScriptPanel.sendToPanel(build(requestId));
    });
  }

  /**
   * Make sure the panel is open and its webview answers. Opens the panel if needed (a tool
   * call is an explicit request to work in GameScript) and waits for the webview to load.
   */
  private async ensurePanel(): Promise<McpOutcome | null> {
    if (!GameScriptPanel.isOpen()) {
      await vscode.commands.executeCommand('gamescript.openEditor');
    }
    const deadline = Date.now() + PANEL_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const ping = await this.send((requestId) => ({ type: 'mcp:listTools', requestId }), PING_TIMEOUT_MS);
      if (ping.ok) return null;
      if (!GameScriptPanel.isOpen()) break;
    }
    return { ok: false, error: 'The GameScript panel did not start. Ask the user to open GameScript.' };
  }

  async call(tool: string, args: Record<string, unknown>): Promise<McpOutcome> {
    const notReady = await this.ensurePanel();
    if (notReady) return notReady;
    return this.send((requestId) => ({ type: 'mcp:call', requestId, tool, args }), CALL_TIMEOUT_MS);
  }
}

export const webviewRpc = new WebviewRpc();
