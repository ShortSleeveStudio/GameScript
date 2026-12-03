/**
 * Starts GameScript's MCP server with the extension and keeps it in line with the settings
 * (`gamescript.mcp.enabled`, `gamescript.mcp.port`).
 *
 * Each project (VS Code workspace) gets its own server address and token, so Claude Code in
 * one project cannot reach the GameScript window of another:
 * - the port defaults to one derived from the workspace (stable across sessions), or the
 *   `gamescript.mcp.port` setting when set;
 * - the bearer token is generated once per workspace and kept in VS Code's secret storage,
 *   so the command given to Claude Code (`GameScript: Copy Claude MCP Command`) stays valid
 *   across restarts. Claude Code stores it per project folder (`--scope local`).
 */

import * as vscode from 'vscode';
import { createHash, randomBytes } from 'node:crypto';
import { GameScriptMcpServer } from './server.js';

const TOKEN_KEY = 'gamescript.mcp.token';
/** Automatic ports are BASE_PORT .. BASE_PORT + PORT_RANGE - 1; windows without a folder use BASE_PORT. */
const BASE_PORT = 47801;
const PORT_RANGE = 1000;

let server: GameScriptMcpServer | null = null;

/** Hash of the open workspace (file or first folder), or null for a window without one. */
function workspaceHash(): string | null {
  const uri = vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0]?.uri;
  return uri ? createHash('sha256').update(uri.toString()).digest('hex') : null;
}

/** The port a workspace uses when the setting is 0: stable for the workspace, different across them. */
function automaticPort(): number {
  const hash = workspaceHash();
  return hash ? BASE_PORT + (parseInt(hash.slice(0, 8), 16) % PORT_RANGE) : BASE_PORT;
}

function settings() {
  const config = vscode.workspace.getConfiguration('gamescript.mcp');
  return {
    enabled: config.get<boolean>('enabled', true),
    port: config.get<number>('port', 0) || automaticPort(),
  };
}

function tokenKey(): string {
  return `${TOKEN_KEY}.${workspaceHash()?.slice(0, 16) ?? 'no-workspace'}`;
}

async function getToken(context: vscode.ExtensionContext, regenerate = false): Promise<string> {
  const key = tokenKey();
  let token = regenerate ? undefined : await context.secrets.get(key);
  if (!token) {
    token = randomBytes(32).toString('hex');
    await context.secrets.store(key, token);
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
    project: vscode.workspace.name,
  });
  try {
    await candidate.start();
    server = candidate;
  } catch (error) {
    const inUse = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
    const reason = inUse ? `port ${port} is already in use, by another program or GameScript window` : String(error);
    void vscode.window.showWarningMessage(
      `GameScript: the MCP server for Claude could not start (${reason}). Set "gamescript.mcp.port" in this workspace's settings.`
    );
  }
}

function claudeCommand(url: string, token: string): string {
  return `claude mcp add --scope local --transport http gamescript ${url} --header "Authorization: Bearer ${token}"`;
}

export function activateMcp(context: vscode.ExtensionContext): void {
  // Tokens used to be shared by all workspaces; each workspace now has its own
  void context.secrets.delete(TOKEN_KEY);
  void restart(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gamescript.mcp')) void restart(context);
    }),
    // The first folder decides the automatic port and the token
    vscode.workspace.onDidChangeWorkspaceFolders(() => void restart(context)),

    vscode.commands.registerCommand('gamescript.copyMcpCommand', async () => {
      if (!server) {
        void vscode.window.showWarningMessage('GameScript: the MCP server is not running. Check "gamescript.mcp.enabled" in Settings.');
        return;
      }
      await vscode.env.clipboard.writeText(claudeCommand(server.url, await getToken(context)));
      void vscode.window.showInformationMessage(
        "GameScript: copied the command that connects Claude Code to this window's GameScript. Run it in a terminal in this project's folder."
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
