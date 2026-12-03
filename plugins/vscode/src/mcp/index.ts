/**
 * Starts GameScript's MCP server with the extension and keeps it in line with the settings
 * (`gamescript.mcp.enabled`, `gamescript.mcp.port`).
 *
 * The bearer token is generated once and kept in VS Code's secret storage, so the command
 * given to Claude Code (`GameScript: Copy Claude MCP Command`) stays valid across restarts.
 */

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { GameScriptMcpServer } from './server.js';

const TOKEN_KEY = 'gamescript.mcp.token';
const DEFAULT_PORT = 47801;

let server: GameScriptMcpServer | null = null;

function settings() {
  const config = vscode.workspace.getConfiguration('gamescript.mcp');
  return {
    enabled: config.get<boolean>('enabled', true),
    port: config.get<number>('port', DEFAULT_PORT),
  };
}

async function getToken(context: vscode.ExtensionContext, regenerate = false): Promise<string> {
  let token = regenerate ? undefined : await context.secrets.get(TOKEN_KEY);
  if (!token) {
    token = randomBytes(32).toString('hex');
    await context.secrets.store(TOKEN_KEY, token);
  }
  return token;
}

/** Restarts run one after another, so two cannot both start a server. */
let restarting: Promise<void> = Promise.resolve();

function restart(context: vscode.ExtensionContext): Promise<void> {
  const next = restarting.then(() => restartNow(context));
  restarting = next.catch(() => undefined);
  return next;
}

async function restartNow(context: vscode.ExtensionContext): Promise<void> {
  await server?.stop();
  server = null;
  const { enabled, port } = settings();
  if (!enabled) return;

  const candidate = new GameScriptMcpServer({
    port,
    token: await getToken(context),
    version: String(context.extension.packageJSON.version ?? '0.0.0'),
  });
  try {
    await candidate.start();
    server = candidate;
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `port ${port} is already in use` : String(error);
    void vscode.window.showWarningMessage(
      `GameScript: the MCP server for Claude could not start (${reason}). Change "gamescript.mcp.port" in Settings.`
    );
  }
}

function claudeCommand(url: string, token: string): string {
  return `claude mcp add --transport http gamescript ${url} --header "Authorization: Bearer ${token}"`;
}

export function activateMcp(context: vscode.ExtensionContext): void {
  void restart(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gamescript.mcp')) void restart(context);
    }),

    vscode.commands.registerCommand('gamescript.copyMcpCommand', async () => {
      if (!server) {
        void vscode.window.showWarningMessage('GameScript: the MCP server is not running. Check "gamescript.mcp.enabled" in Settings.');
        return;
      }
      await vscode.env.clipboard.writeText(claudeCommand(server.url, await getToken(context)));
      void vscode.window.showInformationMessage(
        'GameScript: copied the command that connects Claude Code to GameScript. Run it in a terminal.'
      );
    }),

    vscode.commands.registerCommand('gamescript.regenerateMcpToken', async () => {
      await getToken(context, true);
      await restart(context);
      void vscode.window.showInformationMessage(
        'GameScript: new MCP token created. Run "GameScript: Copy Claude MCP Command" again and re-add the server in Claude Code.'
      );
    }),

    { dispose: () => void server?.stop() }
  );
}
