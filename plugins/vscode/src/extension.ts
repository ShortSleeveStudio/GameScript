import * as vscode from 'vscode';
import { GameScriptPanel } from './panel.js';
import { DatabaseManager } from './database.js';
import { GameScriptSidebarProvider } from './sidebar.js';
import { activateMcp } from './mcp/index.js';

let databaseManager: DatabaseManager | undefined;

export function activate(context: vscode.ExtensionContext) {
  console.log('GameScript extension activating...');

  // Initialize managers
  databaseManager = new DatabaseManager();

  // Register sidebar webview provider (Activity Bar button)
  const sidebarProvider = new GameScriptSidebarProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      GameScriptSidebarProvider.viewType,
      sidebarProvider
    )
  );

  // Register main editor command - opens the single GameScript panel with Golden Layout
  context.subscriptions.push(
    vscode.commands.registerCommand('gamescript.openEditor', () => {
      GameScriptPanel.createOrShow(context, databaseManager!);
    })
  );

  // Register edit commands that forward to the webview
  context.subscriptions.push(
    vscode.commands.registerCommand('gamescript.undo', () => {
      GameScriptPanel.sendToPanel({ type: 'edit:undo' });
    }),
    vscode.commands.registerCommand('gamescript.redo', () => {
      GameScriptPanel.sendToPanel({ type: 'edit:redo' });
    }),
    vscode.commands.registerCommand('gamescript.save', () => {
      GameScriptPanel.sendToPanel({ type: 'edit:save' });
    })
  );

  // MCP server so Claude can read and edit the project (tools run in the GameScript panel)
  activateMcp(context);

  console.log('GameScript extension activated');
}

export function deactivate() {
  databaseManager?.dispose();
  databaseManager = undefined;
}
