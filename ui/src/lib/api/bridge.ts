/**
 * PostMessage bridge for communication between UI webview and IDE extension backend.
 *
 * This module provides a typed, promise-based API for:
 * - Database queries and mutations
 * - File operations (open, create)
 * - Registry scanning
 *
 * Supports multiple IDE environments:
 * - VSCode: acquireVsCodeApi() + postMessage
 * - Visual Studio (WebView2): window.chrome.webview
 * - Rider (JCEF): jbCefBrowser / cefQuery
 *
 * Falls back gracefully to standalone mode when running outside an IDE.
 */

import type {
  OutgoingMessage,
  IncomingMessage,
  DbQueryMessage,
  DbExecMessage,
  DbRunMessage,
  DbBatchMessage,
  DbBatchStatement,
  DbNotificationMeta,
  DialogOpenSqliteMessage,
  DialogSaveSqliteMessage,
  DialogOpenCsvMessage,
  DialogSaveCsvMessage,
  DialogSelectFolderMessage,
  FileReadMessage,
  FileWriteMessage,
  FileCreateMessage,
  FileAppendMessage,
  FileMakeDirMessage,
  FileWriteBinaryMessage,
  FileRenameMessage,
  FileExistsMessage,
  ScannedAction,
  ScannedCondition,
  ChangeOperation,
  FocusableTable,
  FocusItem,
  FocusSetMessage,
  CodeGetMethodMessage,
  CodeCreateMethodMessage,
  CodeDeleteMethodMessage,
  CodeDeleteMethodsSilentMessage,
  CodeRestoreMethodMessage,
  CodeDeleteFileMessage,
  CodeRestoreFileMessage,
  CodeTemplateType,
  DbResult,
  TransactionContext,
  DataChangeEvent,
  FocusChangeEvent,
  CodeFileChangeEvent,
  BridgeEvents,
  BridgeEventName,
  GoogleSheetsSpreadsheetInfo,
} from '@gamescript/shared';

import {
  generateMethodStub,
  generateConversationFile,
  getFileExtension,
  getSchemaCheckSQL,
  getTableCountSQL,
  generateSchemaStatements,
  CURRENT_SCHEMA_VERSION,
  generateMigrationSQL_0_0_0_to_0_1_0,
  generateMigrationSQL_0_1_0_to_0_2_0,
} from '@gamescript/shared';

import type { DatabaseConfig } from '@gamescript/shared';

// Notifications
import { toastError, toastWarning } from '$lib/stores/notifications.js';

// ============================================================================
// Utilities
// ============================================================================

/**
 * Convert a Uint8Array to a base64 string for transport over postMessage.
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface DialogResult {
  cancelled: boolean;
  filePath?: string;
}

// ============================================================================
// Types
// ============================================================================

export interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout> | null;
}


// ============================================================================
// Bridge Implementation
// ============================================================================

// ============================================================================
// IDE Detection and Abstraction
// ============================================================================

// 'cef-pending' means we're in JCEF but the bridge hasn't been injected yet
type IdeType = 'vscode' | 'webview2' | 'cef' | 'cef-pending' | 'standalone';

interface IdeAdapter {
  type: IdeType;
  postMessage: (message: unknown) => void;
  addMessageListener: (handler: (event: MessageEvent) => void) => void;
}

/**
 * Fire the bridge-ready event on next microtask.
 * Using queueMicrotask ensures the event fires AFTER the event listener
 * is registered in the ExtensionBridge constructor.
 */
function fireBridgeReady(): void {
  queueMicrotask(() => {
    window.dispatchEvent(new CustomEvent('gamescript-bridge-ready'));
  });
}

/**
 * Detect which IDE environment we're running in and return an adapter.
 *
 * For all IDE types where the bridge is immediately available, we fire
 * 'gamescript-bridge-ready' via queueMicrotask. This creates a unified
 * protocol where all IDEs follow the same activation path:
 *
 * 1. detectIde() returns the adapter
 * 2. 'gamescript-bridge-ready' event fires
 * 3. ExtensionBridge._activateBridge() sets up listeners
 *
 * The only difference is timing:
 * - vscode/webview2/cef/standalone: Event fires on next microtask
 * - cef-pending: Event fires when Kotlin injects the bridge
 */
function detectIde(): IdeAdapter {
  if (typeof window === 'undefined') {
    return { type: 'standalone', postMessage: () => {}, addMessageListener: () => {} };
  }

  // VSCode webview
  if (typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === 'function') {
    // Initialize VSCode API
    if (!window.vscode) {
      const acquireVsCodeApi = (window as unknown as { acquireVsCodeApi: () => VsCodeApi }).acquireVsCodeApi;
      window.vscode = acquireVsCodeApi();
    }
    fireBridgeReady();
    return {
      type: 'vscode',
      postMessage: (msg) => window.vscode?.postMessage(msg),
      addMessageListener: (handler) => window.addEventListener('message', handler),
    };
  }

  // Visual Studio WebView2
  const chrome = (window as unknown as { chrome?: { webview?: { postMessage: (msg: unknown) => void; addEventListener: (type: string, handler: (event: MessageEvent) => void) => void } } }).chrome;
  if (chrome?.webview) {
    fireBridgeReady();
    return {
      type: 'webview2',
      postMessage: (msg) => chrome.webview!.postMessage(msg),
      addMessageListener: (handler) => chrome.webview!.addEventListener('message', handler),
    };
  }

  // JetBrains JCEF - check for jbCefBrowser (injected by Rider plugin)
  const jbBrowser = (window as unknown as { jbCefBrowser?: { postMessage: (msg: string) => void } }).jbCefBrowser;
  if (jbBrowser) {
    fireBridgeReady();
    return {
      type: 'cef',
      postMessage: (msg) => jbBrowser.postMessage(JSON.stringify(msg)),
      addMessageListener: (handler) => window.addEventListener('message', handler),
    };
  }

  // Check for JCEF environment hint (set via query param before bridge injection)
  // This allows us to distinguish "JCEF waiting for injection" from "true standalone"
  // Note: Do NOT fire bridge-ready here - Kotlin will fire it when bridge is injected
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('env') === 'jcef') {
    return {
      type: 'cef-pending',
      postMessage: () => {}, // No-op until bridge is injected
      addMessageListener: (handler) => window.addEventListener('message', handler),
    };
  }

  // Standalone mode (dev server, browser)
  fireBridgeReady();
  return { type: 'standalone', postMessage: () => {}, addMessageListener: () => {} };
}

// ============================================================================
// Bridge Implementation
// ============================================================================

class ExtensionBridge {
  private pendingRequests = new Map<string, PendingRequest<unknown>>();
  private listeners = new Map<BridgeEventName, Set<(...args: unknown[]) => void>>();
  private requestIdCounter = 0;
  private readonly defaultTimeout = 30000; // 30 seconds

  private _ide: IdeAdapter;

  // Bridge readiness state
  private _readyPromise: Promise<void>;
  private _resolveReady!: () => void;
  private _isReady = false;

  constructor() {
    this._readyPromise = new Promise((resolve) => {
      this._resolveReady = resolve;
    });

    // Listen for bridge-ready event BEFORE detectIde() to handle all timing scenarios.
    // The event is fired by:
    // - detectIde() via queueMicrotask for vscode/webview2/cef/standalone
    // - Kotlin's injectBridge() for cef-pending → cef transition
    if (typeof window !== 'undefined') {
      window.addEventListener('gamescript-bridge-ready', () => {
        this._activateBridge();
      });
    }

    this._ide = detectIde();
  }

  /**
   * Activate the bridge - set up message listeners and mark as ready.
   * Called when 'gamescript-bridge-ready' event fires.
   *
   * This is the single activation path for ALL IDE types:
   * - vscode/webview2/cef/standalone: Called on next microtask after constructor
   * - cef-pending: Called when Kotlin injects the bridge
   *
   * The method is idempotent - safe to call multiple times.
   */
  private _activateBridge(): void {
    if (this._isReady) return;

    // Re-detect IDE in case we transitioned from cef-pending to cef
    if (this._ide.type === 'cef-pending') {
      this._ide = detectIde();
    }

    // Set up message listener (all IDE types except standalone)
    if (this._ide.type !== 'standalone') {
      this._ide.addMessageListener(this.handleMessage.bind(this));
      this.postMessage({ type: 'ready' });
    }

    this._isReady = true;
    this._resolveReady();
  }

  /**
   * Returns a promise that resolves when the bridge is ready to send/receive messages.
   * All IDE types follow the same activation protocol via 'gamescript-bridge-ready' event.
   */
  ready(): Promise<void> {
    return this._readyPromise;
  }

  /**
   * Check if running in an IDE webview context (any IDE).
   * Returns true for cef-pending since we know we're in an IDE, just waiting for bridge.
   */
  get isIde(): boolean {
    return this._ide.type !== 'standalone';
  }

  /**
   * Check if running in VSCode webview context.
   * @deprecated Use isIde for IDE-agnostic checks
   */
  get isVsCode(): boolean {
    return this._ide.type === 'vscode';
  }

  /**
   * Get the detected IDE type.
   */
  get ideType(): IdeType {
    return this._ide.type;
  }

  // ==========================================================================
  // Event System
  // ==========================================================================

  /**
   * Subscribe to bridge events.
   */
  on<E extends BridgeEventName>(event: E, callback: BridgeEvents[E]): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback as (...args: unknown[]) => void);

    // Return unsubscribe function
    return () => {
      this.listeners.get(event)?.delete(callback as (...args: unknown[]) => void);
    };
  }

  /**
   * Emit an event to all subscribers.
   */
  private emit<E extends BridgeEventName>(event: E, ...args: Parameters<BridgeEvents[E]>): void {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      callbacks.forEach((cb) => cb(...args));
    }
  }

  // ==========================================================================
  // Message Handling
  // ==========================================================================

  private handleMessage(event: MessageEvent<IncomingMessage>): void {
    const message = event.data;

    switch (message.type) {
      case 'connected':
        this.emit('connected', message.dbType);
        break;

      case 'disconnected':
        this.emit('disconnected');
        break;

      case 'db:queryResult':
        this.resolveRequest(message.id, message.success ? message.data : new Error(message.error));
        break;

      case 'db:execResult':
        this.resolveRequest(message.id, message.success ? undefined : new Error(message.error));
        break;

      case 'db:runResult':
        if (message.success) {
          this.resolveRequest(message.id, { lastID: message.lastID, changes: message.changes, rows: message.rows });
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'db:batchResult':
        if (message.success) {
          this.resolveRequest(message.id, message.insertIds ?? []);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'db:transactionBeginResult':
        this.resolveRequest(message.id, message.success ? message.context : new Error(message.error));
        break;

      case 'db:transactionCommitResult':
        this.resolveRequest(message.id, message.success ? undefined : new Error(message.error));
        break;

      case 'db:transactionRollbackResult':
        this.resolveRequest(message.id, message.success ? undefined : new Error(message.error));
        break;

      case 'db:openResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true });
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'db:closeResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'db:startNotificationsResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'db:error':
        this.emit('error', message.error);
        break;

      case 'scanner:results':
        this.emit('registryUpdated', message.actions, message.conditions);
        break;

      case 'scanner:error':
        this.emit('error', message.error);
        break;

      case 'registryUpdated':
        this.emit('registryUpdated', message.actions, message.conditions);
        break;

      case 'db:changed':
        this.emit('dataChanged', {
          table: message.table,
          operation: message.operation,
          rows: message.rows,
          timestamp: message.timestamp,
        });
        break;

      case 'dialog:result':
        this.resolveRequest(message.id, {
          cancelled: message.cancelled,
          filePath: message.filePath,
        } as DialogResult);
        break;

      case 'focus:broadcast':
        this.emit('focusChanged', {
          table: message.table,
          items: message.items,
        });
        break;

      case 'code:methodResult':
        if (message.success) {
          this.resolveRequest(message.id, {
            body: message.body,
            fullText: message.fullText,
            filePath: message.filePath,
            lineNumber: message.lineNumber,
          });
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:createResult':
        if (message.success) {
          this.resolveRequest(message.id, true);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:deleteResult':
        this.resolveRequest(message.id, {
          accepted: message.accepted,
          error: message.error,
        });
        break;

      case 'code:deleteMethodsSilentResult':
        if (message.success) {
          this.resolveRequest(message.id, { deletedMethods: message.deletedMethods });
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:restoreMethodResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:deleteFileResult':
        if (message.success) {
          this.resolveRequest(message.id, { deletedContent: message.deletedContent });
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:restoreFileResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'code:fileChanged':
        this.emit('codeFileChanged', { conversationId: message.conversationId });
        break;

      case 'theme:changed':
        this.emit('themeChanged', message.isDark);
        break;

      case 'file:readResult':
        if (message.success) {
          this.resolveRequest(message.id, message.content);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:writeResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:createResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:appendResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:mkdirResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:writeBinaryResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:renameResult':
        if (message.success) {
          this.resolveRequest(message.id, undefined);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      case 'file:existsResult':
        if (message.success) {
          this.resolveRequest(message.id, message.exists);
        } else {
          this.resolveRequest(message.id, new Error(message.error));
        }
        break;

      // Edit commands from IDE (keyboard shortcuts intercepted by plugin)
      case 'edit:undo':
        this.emit('editUndo');
        break;

      // Requests from the extension's MCP server (answered by $lib/mcp)
      case 'mcp:listTools':
        this.emit('mcpRequest', { kind: 'listTools', requestId: message.requestId });
        break;

      case 'mcp:call':
        this.emit('mcpRequest', { kind: 'call', requestId: message.requestId, tool: message.tool, args: message.args ?? {} });
        break;

      case 'edit:redo':
        this.emit('editRedo');
        break;

      case 'edit:save':
        this.emit('editSave');
        break;

      // Google Sheets result messages
      case 'googleSheets:setCredentialsResult':
        this.resolveRequest(message.id, { success: message.success });
        break;

      case 'googleSheets:getCredentialsResult':
        this.resolveRequest(message.id, { hasCredentials: message.hasCredentials });
        break;

      case 'googleSheets:signInResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true, email: message.email });
          // Emit auth changed event to update stores (consolidates with signInResult)
          this.emit('googleSheetsAuthChanged', true, message.email);
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'googleSheets:signOutResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true });
          // Emit auth changed event to update stores (consolidates with signOutResult)
          this.emit('googleSheetsAuthChanged', false, undefined);
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'googleSheets:statusResult':
        this.resolveRequest(message.id, {
          authenticated: message.authenticated,
          email: message.email,
        });
        break;

      case 'googleSheets:selectSpreadsheetResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true, spreadsheet: message.spreadsheet });
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'googleSheets:clearSpreadsheetResult':
        this.resolveRequest(message.id, { success: true });
        break;

      case 'googleSheets:pushResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true });
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'googleSheets:pullResult':
        if (message.success) {
          this.resolveRequest(message.id, { success: true, data: message.data });
        } else {
          this.resolveRequest(message.id, { success: false, error: message.error });
        }
        break;

      case 'googleSheets:authChanged':
        this.emit('googleSheetsAuthChanged', message.authenticated, message.email);
        break;

      case 'googleSheets:spreadsheetChanged':
        this.emit('googleSheetsSpreadsheetChanged', message.spreadsheet);
        break;
    }
  }

  private resolveRequest(id: string, result: unknown): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      toastWarning('[Bridge] No pending request for id', id);
      return;
    }

    if (pending.timeout !== null) {
      clearTimeout(pending.timeout);
    }
    this.pendingRequests.delete(id);

    if (result instanceof Error) {
      pending.reject(result);
    } else {
      pending.resolve(result);
    }
  }

  /** Answer a request from the extension's MCP server (see $lib/mcp). */
  sendMcpResult(requestId: string, result: { ok: true; data: unknown } | { ok: false; error: string }): void {
    this.postMessage({ type: 'mcp:result', requestId, ...result });
  }

  private postMessage(message: OutgoingMessage): void {
    if (!this.isIde) {
      toastWarning('[Bridge] Cannot post message: not in IDE context');
      return;
    }
    this._ide.postMessage(message);
  }

  private generateRequestId(): string {
    return `req_${++this.requestIdCounter}_${Date.now()}`;
  }

  private createRequest<T>(timeout: number | null = this.defaultTimeout): { id: string; promise: Promise<T> } {
    const id = this.generateRequestId();

    const promise = new Promise<T>((resolve, reject) => {
      // null timeout = no timeout (for dialogs waiting on user interaction)
      const timeoutId = timeout === null
        ? null
        : setTimeout(() => {
            this.pendingRequests.delete(id);
            reject(new Error(`Request ${id} timed out after ${timeout}ms`));
          }, timeout);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout: timeoutId,
      });
    });

    return { id, promise };
  }

  // ==========================================================================
  // Database Operations
  // ==========================================================================

  /**
   * Execute a SELECT query and return rows.
   * @param sql - SQL query to execute
   * @param params - Optional parameters for the SQL query
   * @param context - Optional transaction context
   */
  async query<T = unknown>(sql: string, params?: unknown[], context?: TransactionContext): Promise<T[]> {
    if (!this.isIde) {
      throw new Error('Database queries not available in standalone mode');
    }

    const { id, promise } = this.createRequest<T[]>();

    const message: DbQueryMessage = {
      type: 'db:query',
      id,
      sql,
      params,
      context,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Execute a DDL statement (CREATE TABLE, ALTER TABLE, DROP, etc.).
   * DDL only - no parameters supported. For DML with params, use run().
   * @param sql - SQL statement to execute
   * @param notificationMeta - Optional notification metadata (auto-generated by CRUD methods)
   * @param context - Optional transaction context
   */
  async exec(sql: string, notificationMeta?: DbNotificationMeta, context?: TransactionContext): Promise<void> {
    if (!this.isIde) {
      throw new Error('Database operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: DbExecMessage = {
      type: 'db:exec',
      id,
      sql,
      notificationMeta,
      context,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Execute an INSERT, UPDATE, or DELETE statement.
   * Returns the last inserted ID (if available) and number of affected rows.
   * @param sql - SQL statement to execute
   * @param params - Optional parameters for the SQL statement
   * @param returning - If true, expects SQL to have RETURNING clause and will return rows
   * @param notificationMeta - Optional notification metadata (auto-generated by CRUD methods)
   * @param context - Optional transaction context
   */
  async run(sql: string, params?: unknown[], returning?: boolean, notificationMeta?: DbNotificationMeta, context?: TransactionContext): Promise<DbResult> {
    if (!this.isIde) {
      throw new Error('Database operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<DbResult>();

    const message: DbRunMessage = {
      type: 'db:run',
      id,
      sql,
      params,
      returning,
      notificationMeta,
      context,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Execute multiple statements in a single transaction.
   * All statements succeed or all fail together.
   *
   * @param statements - Array of SQL statements with optional params
   * @returns Array of inserted IDs (for INSERT statements)
   */
  async batch(statements: DbBatchStatement[]): Promise<number[]> {
    if (!this.isIde) {
      throw new Error('Database operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<number[]>();

    const message: DbBatchMessage = {
      type: 'db:batch',
      id,
      statements,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Execute a function within a database transaction.
   * All operations within the transaction are executed atomically.
   * If any operation fails, all changes are rolled back.
   *
   * Matches Electron's transaction pattern where the backend manages the connection.
   * Pass the transaction context to CRUD operations to execute them within the transaction.
   *
   * @example
   * ```ts
   * await bridge.transaction(async (txContext) => {
   *     // Pass txContext to CRUD operations
   *     await db.createRow('nodes', { name: 'Test' }, txContext);
   *     await db.updateRow('conversations', 1, { updated_at: Date.now() }, txContext);
   * });
   * ```
   */
  async transaction(fn: (txContext: TransactionContext) => Promise<void>): Promise<void> {
    if (!this.isIde) {
      throw new Error('Database transactions not available in standalone mode');
    }

    // Begin transaction - backend creates connection and starts transaction
    const { id: beginId, promise: beginPromise } = this.createRequest<TransactionContext>();
    this.postMessage({
      type: 'db:transaction:begin',
      id: beginId,
    });
    const txContext = await beginPromise;

    // Execute transaction callback
    try {
      await fn(txContext);

      // Commit transaction
      const { id: commitId, promise: commitPromise } = this.createRequest<void>();
      this.postMessage({
        type: 'db:transaction:commit',
        id: commitId,
        context: txContext,
      });
      await commitPromise;
    } catch (error) {
      // Rollback on error
      try {
        const { id: rollbackId, promise: rollbackPromise } = this.createRequest<void>();
        this.postMessage({
          type: 'db:transaction:rollback',
          id: rollbackId,
          context: txContext,
        });
        await rollbackPromise;
      } catch (rollbackError) {
        toastError('[Bridge] Failed to rollback transaction:', rollbackError);
      }
      throw error;
    }
  }

  /**
   * Notify that a table's schema has been altered (e.g., column added/removed).
   * This triggers a reload of all table views for that table.
   *
   * This matches Electron's DB_OP_ALTER notification pattern.
   */
  notifyTableAltered(tableName: string): void {
    this.emit('dataChanged', {
      table: tableName,
      operation: 'alter',
      rows: [],
      timestamp: Date.now(),
    });
  }

  /**
   * Connect to a database with full validation and initialization.
   * This is the new async connect flow that handles schema validation in the UI layer.
   *
   * @param config - Database configuration
   * @param createNew - If true, always initialize schema (for new databases)
   */
  async connect(config: DatabaseConfig, createNew = false): Promise<void> {
    if (!this.isIde) {
      throw new Error('Database connection not available in standalone mode');
    }

    const dialect = config.type === 'postgres' ? 'postgres' : 'sqlite';

    // Step 1: Open raw connection
    const openResult = await this._openConnection(config);
    if (!openResult.success) {
      throw new Error(openResult.error || 'Failed to open database connection');
    }

    try {
      // Step 2: Check if schema exists
      const schemaResult = await this.query<{ name?: string; table_name?: string }>(
        getSchemaCheckSQL(dialect)
      );
      const schemaExists = schemaResult.length > 0;

      if (schemaExists && !createNew) {
        // Schema exists — check version and run migration if needed
        await this._migrateIfNeeded(dialect);

        // Start notifications and emit connected
        await this._startNotifications();
        this.emit('connected', config.type);
        return;
      }

      if (!schemaExists) {
        // Check if database is empty
        const countResult = await this.query<{ count: number }>(getTableCountSQL(dialect));
        const tableCount = countResult[0]?.count ?? 0;

        if (tableCount > 0 && !createNew) {
          // Has tables but wrong schema - invalid database
          await this._closeConnection();
          throw new Error(
            'Database schema is invalid. The database contains data but is missing required tables.'
          );
        }
      }

      // Step 3: Initialize schema (empty db or createNew)
      await this._initializeSchema(dialect);

      // Step 4: Start notifications and emit connected
      await this._startNotifications();
      this.emit('connected', config.type);
    } catch (error) {
      // Close connection on any error
      await this._closeConnection().catch(() => {});
      throw error;
    }
  }

  /**
   * Open a raw database connection (no validation).
   * @internal
   */
  private async _openConnection(
    config: DatabaseConfig
  ): Promise<{ success: boolean; error?: string }> {
    const { id, promise } = this.createRequest<{ success: boolean; error?: string }>();
    this.postMessage({ type: 'db:open', id, config });
    return promise;
  }

  /**
   * Close the database connection.
   * @internal
   */
  private async _closeConnection(): Promise<void> {
    const { id, promise } = this.createRequest<void>();
    this.postMessage({ type: 'db:close', id });
    return promise;
  }

  /**
   * Initialize the database schema.
   * @internal
   */
  private async _initializeSchema(dialect: 'sqlite' | 'postgres'): Promise<void> {
    const statements = generateSchemaStatements(dialect);

    for (const stmt of statements) {
      if (stmt.isDDL) {
        await this.exec(stmt.sql);
      } else {
        await this.run(stmt.sql, stmt.params);
      }
    }
  }

  /**
   * Check database version and run migrations if needed.
   * @internal
   */
  private async _migrateIfNeeded(dialect: 'sqlite' | 'postgres'): Promise<void> {
    // Read the current schema version
    const rows = await this.query<{ version: string }>('SELECT version FROM version WHERE id = 1');
    let currentVersion = rows[0]?.version ?? '0.0.0';

    if (currentVersion === CURRENT_SCHEMA_VERSION) {
      return; // Already up to date
    }

    // Migrate from 0.0.0 to 0.1.0
    if (currentVersion === '0.0.0') {
      // Discover existing locale IDs for the migration
      const locales = await this.query<{ id: number }>('SELECT id FROM locales ORDER BY id');
      const localeIds = locales.map(l => l.id);

      await this._runMigrationStatements(generateMigrationSQL_0_0_0_to_0_1_0(localeIds));
      currentVersion = '0.1.0';
    }

    // Migrate from 0.1.0 to 0.2.0
    if (currentVersion === '0.1.0') {
      await this._runMigrationStatements(generateMigrationSQL_0_1_0_to_0_2_0());
    }
  }

  /**
   * Execute an array of migration statements, routing DDL and DML appropriately.
   * @internal
   */
  private async _runMigrationStatements(statements: { sql: string; params: unknown[] }[]): Promise<void> {
    for (const stmt of statements) {
      const trimmed = stmt.sql.trim().toUpperCase();
      const isDDL = trimmed.startsWith('ALTER') || trimmed.startsWith('CREATE') || trimmed.startsWith('DROP');
      if (isDDL) {
        await this.exec(stmt.sql);
      } else {
        await this.run(stmt.sql, stmt.params);
      }
    }
  }

  /**
   * Start change notifications (LISTEN/NOTIFY for PostgreSQL).
   * Called after schema validation/initialization completes.
   * @internal
   */
  private async _startNotifications(): Promise<void> {
    const { id, promise } = this.createRequest<void>();
    this.postMessage({ type: 'db:startNotifications', id });
    return promise;
  }

  /**
   * Disconnect from the current database.
   */
  async disconnect(): Promise<void> {
    if (!this.isIde) {
      return;
    }

    await this._closeConnection();
    this.emit('disconnected');
  }

  // ==========================================================================
  // Dialog Operations
  // ==========================================================================

  /**
   * Show a file open dialog for SQLite databases.
   * @returns Promise with the selected file path, or cancelled: true if cancelled
   */
  async openSqliteDialog(): Promise<DialogResult> {
    if (!this.isIde) {
      return { cancelled: true };
    }

    const { id, promise } = this.createRequest<DialogResult>(null);

    const message: DialogOpenSqliteMessage = {
      type: 'dialog:openSqlite',
      id,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Show a file save dialog for creating a new SQLite database.
   * @returns Promise with the selected file path, or cancelled: true if cancelled
   */
  async saveSqliteDialog(): Promise<DialogResult> {
    if (!this.isIde) {
      return { cancelled: true };
    }

    const { id, promise } = this.createRequest<DialogResult>(null);

    const message: DialogSaveSqliteMessage = {
      type: 'dialog:saveSqlite',
      id,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Show a file open dialog for CSV files.
   * @returns Promise with the selected file path, or cancelled: true if cancelled
   */
  async openCsvDialog(): Promise<DialogResult> {
    if (!this.isIde) {
      return { cancelled: true };
    }

    const { id, promise } = this.createRequest<DialogResult>(null);

    const message: DialogOpenCsvMessage = {
      type: 'dialog:openCsv',
      id,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Show a file save dialog for CSV files.
   * @param defaultFilename - Optional default filename to suggest
   * @returns Promise with the selected file path, or cancelled: true if cancelled
   */
  async saveCsvDialog(defaultFilename?: string): Promise<DialogResult> {
    if (!this.isIde) {
      return { cancelled: true };
    }

    const { id, promise } = this.createRequest<DialogResult>(null);

    const message: DialogSaveCsvMessage = {
      type: 'dialog:saveCsv',
      id,
      defaultFilename,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Show a folder selection dialog.
   * @param title - Optional title for the dialog
   * @returns Promise with the selected folder path, or cancelled: true if cancelled
   */
  async selectFolderDialog(title?: string): Promise<DialogResult> {
    if (!this.isIde) {
      return { cancelled: true };
    }

    const { id, promise } = this.createRequest<DialogResult>(null);

    const message: DialogSelectFolderMessage = {
      type: 'dialog:selectFolder',
      id,
      title,
    };

    this.postMessage(message);
    return promise;
  }

  // ==========================================================================
  // File Operations
  // ==========================================================================

  /**
   * Read a file's content.
   * @param filePath - Absolute path to the file
   * @returns Promise with file content as string
   */
  async readFile(filePath: string): Promise<string> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<string>();

    const message: FileReadMessage = {
      type: 'file:read',
      id,
      filePath,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Write content to a file.
   * @param filePath - Absolute path to the file
   * @param content - Content to write
   */
  async writeFile(filePath: string, content: string): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: FileWriteMessage = {
      type: 'file:write',
      id,
      filePath,
      content,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Create an empty file (for streaming writes).
   * Overwrites if file exists.
   * @param filePath - Absolute path to the file
   */
  async createEmptyFile(filePath: string): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: FileCreateMessage = {
      type: 'file:create',
      id,
      filePath,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Append content to a file (for streaming writes).
   * Creates file if it doesn't exist.
   * @param filePath - Absolute path to the file
   * @param content - Content to append
   */
  async appendFile(filePath: string, content: string): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: FileAppendMessage = {
      type: 'file:append',
      id,
      filePath,
      content,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Create a directory (and parent directories if needed).
   * @param dirPath - Absolute path to the directory
   */
  async makeDirectory(dirPath: string): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: FileMakeDirMessage = {
      type: 'file:mkdir',
      id,
      dirPath,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Write binary content to a file.
   * @param filePath - Absolute path to the file
   * @param content - Binary content as Uint8Array
   */
  async writeBinaryFile(filePath: string, content: Uint8Array): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    // Convert Uint8Array to base64 for transport over postMessage
    const contentBase64 = uint8ArrayToBase64(content);

    const message: FileWriteBinaryMessage = {
      type: 'file:writeBinary',
      id,
      filePath,
      contentBase64,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Rename/move a file atomically.
   * @param oldPath - Current file path
   * @param newPath - New file path
   */
  async renameFile(oldPath: string, newPath: string): Promise<void> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<void>();

    const message: FileRenameMessage = {
      type: 'file:rename',
      id,
      oldPath,
      newPath,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Check if a file exists.
   * @param filePath - Absolute path to check
   */
  async fileExists(filePath: string): Promise<boolean> {
    if (!this.isIde) {
      throw new Error('File operations not available in standalone mode');
    }

    const { id, promise } = this.createRequest<boolean>();

    const message: FileExistsMessage = {
      type: 'file:exists',
      id,
      filePath,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Open a file in the IDE editor.
   */
  openFile(filePath: string, lineNumber?: number): void {
    this.postMessage({
      type: 'editor:openFile',
      filePath,
      lineNumber,
    });
  }

  /**
   * Create a new file with content and open it.
   */
  createFile(filePath: string, content: string): void {
    this.postMessage({
      type: 'editor:createFile',
      filePath,
      content,
    });
  }

  // ==========================================================================
  // Registry Operations
  // ==========================================================================

  /**
   * Trigger a scan of the workspace for actions and conditions.
   */
  scanRegistry(): void {
    this.postMessage({ type: 'scanner:scan' });
  }

  // ==========================================================================
  // Native Notifications
  // ==========================================================================

  /**
   * Show a native IDE notification (info/warning/error popup).
   * Use for important messages that need user attention.
   */
  notify(level: 'info' | 'warning' | 'error', message: string, detail?: string): void {
    this.postMessage({ type: 'notify', level, message, detail });
  }

  /**
   * Show a brief status bar message.
   * Use for low-priority feedback (e.g., "Saved", "Node created").
   */
  showStatus(message: string, timeoutMs = 3000): void {
    this.postMessage({ type: 'status', message, timeoutMs });
  }

  /**
   * Open a URL in the system's default browser.
   */
  openExternal(url: string): void {
    this.postMessage({ type: 'openExternal', url });
  }

  // ==========================================================================
  // Focus Operations (cross-panel selection sync)
  // ==========================================================================

  /**
   * Set focus on items of a specific table.
   * This broadcasts the focus change to all panels via the extension.
   */
  setFocus(table: FocusableTable, items: FocusItem[]): void {
    if (!this.isIde) {
      // In standalone mode, just emit locally
      this.emit('focusChanged', { table, items });
      return;
    }

    const message: FocusSetMessage = {
      type: 'focus:set',
      table,
      items,
    };

    this.postMessage(message);
  }

  // ==========================================================================
  // Code Operations (IDE integration for node/edge methods)
  // ==========================================================================

  /**
   * Get the body of a method for preview display.
   * Uses IDE symbol provider to find and extract the method body.
   * Returns both `body` (for display) and `fullText` (includes attributes, for undo).
   */
  async getMethodBody(
    conversationId: number,
    methodName: string,
    template: CodeTemplateType = 'unity'
  ): Promise<{ body: string; fullText: string; filePath: string; lineNumber: number }> {
    if (!this.isIde) {
      throw new Error('Code operations not available in standalone mode');
    }

    const fileExtension = getFileExtension(template);
    const { id, promise } = this.createRequest<{ body: string; fullText: string; filePath: string; lineNumber: number }>();

    const message: CodeGetMethodMessage = {
      type: 'code:getMethod',
      id,
      conversationId,
      methodName,
      fileExtension,
      template,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Create a method stub and open it in the IDE.
   * Generates the code in the UI and sends it to the IDE plugin for writing.
   */
  async createMethod(
    conversationId: number,
    methodName: string,
    methodType: 'condition' | 'action',
    template: CodeTemplateType = 'unity'
  ): Promise<boolean> {
    if (!this.isIde) {
      throw new Error('Code operations not available in standalone mode');
    }

    // Generate the code in the UI (shared across all IDE plugins)
    const methodStub = generateMethodStub(methodName, methodType, template);
    const fileContent = generateConversationFile(conversationId, methodStub, template);
    const fileExtension = getFileExtension(template);

    const { id, promise } = this.createRequest<boolean>();

    const message: CodeCreateMethodMessage = {
      type: 'code:createMethod',
      id,
      conversationId,
      methodName,
      fileExtension,
      template,
      methodStub,
      fileContent,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Delete a method with diff preview.
   * Returns whether the user accepted or rejected the deletion.
   */
  async deleteMethod(
    conversationId: number,
    methodName: string,
    template: CodeTemplateType = 'unity'
  ): Promise<{ accepted: boolean; error?: string }> {
    if (!this.isIde) {
      return { accepted: false, error: 'Code operations not available in standalone mode' };
    }

    const fileExtension = getFileExtension(template);
    const { id, promise } = this.createRequest<{ accepted: boolean; error?: string }>();

    const message: CodeDeleteMethodMessage = {
      type: 'code:deleteMethod',
      id,
      conversationId,
      methodName,
      fileExtension,
      template,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Delete multiple methods without confirmation (for programmatic deletion during node delete).
   * Returns a map of method name to deleted code for undo.
   * All methods are deleted in a single file operation to avoid stale symbol issues.
   */
  async deleteMethodsSilent(
    conversationId: number,
    methodNames: string[],
    template: CodeTemplateType = 'unity'
  ): Promise<{ deletedMethods: Record<string, string> }> {
    if (!this.isIde || methodNames.length === 0) {
      return { deletedMethods: {} };
    }

    const fileExtension = getFileExtension(template);
    const { id, promise } = this.createRequest<{ deletedMethods: Record<string, string> }>();

    const message: CodeDeleteMethodsSilentMessage = {
      type: 'code:deleteMethodsSilent',
      id,
      conversationId,
      methodNames,
      fileExtension,
      template,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Restore a previously deleted method (for undo after node delete).
   * Generates the file wrapper in case the file was completely deleted.
   */
  async restoreMethod(
    conversationId: number,
    methodName: string,
    code: string,
    template: CodeTemplateType = 'unity'
  ): Promise<void> {
    if (!this.isIde || !code) {
      return;
    }

    // Generate file content in case the file was deleted and needs to be recreated
    const fileContent = generateConversationFile(conversationId, code.trim(), template);
    const fileExtension = getFileExtension(template);

    const { id, promise } = this.createRequest<void>();

    const message: CodeRestoreMethodMessage = {
      type: 'code:restoreMethod',
      id,
      conversationId,
      methodName,
      code,
      fileExtension,
      template,
      fileContent,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Delete an entire conversation code file (for permanent conversation delete).
   * Returns the deleted content for undo.
   */
  async deleteCodeFile(
    conversationId: number,
    template: CodeTemplateType = 'unity'
  ): Promise<{ deletedContent: string }> {
    if (!this.isIde) {
      return { deletedContent: '' };
    }

    const fileExtension = getFileExtension(template);
    const { id, promise } = this.createRequest<{ deletedContent: string }>();

    const message: CodeDeleteFileMessage = {
      type: 'code:deleteFile',
      id,
      conversationId,
      fileExtension,
      template,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Restore an entire conversation code file (for undo after permanent delete).
   */
  async restoreCodeFile(
    conversationId: number,
    content: string,
    template: CodeTemplateType = 'unity'
  ): Promise<void> {
    if (!this.isIde || !content) {
      return;
    }

    const fileExtension = getFileExtension(template);
    const { id, promise } = this.createRequest<void>();

    const message: CodeRestoreFileMessage = {
      type: 'code:restoreFile',
      id,
      conversationId,
      content,
      fileExtension,
      template,
    };

    this.postMessage(message);
    return promise;
  }

  /**
   * Open a method in the IDE (go to symbol).
   */
  openMethod(
    conversationId: number,
    methodName: string,
    template: CodeTemplateType = 'unity'
  ): void {
    const fileExtension = getFileExtension(template);
    this.postMessage({
      type: 'code:openMethod',
      conversationId,
      methodName,
      fileExtension,
      template,
    });
  }

  /**
   * Set up file watcher for code files.
   * Called when the code output folder is known/changes.
   * Pass null to clear the watcher.
   */
  watchCodeFolder(folderPath: string | null, fileExtension?: string): void {
    this.postMessage({
      type: 'code:watchFolder',
      folderPath,
      fileExtension,
    });
  }

  /**
   * Set up file watcher for snapshot command files.
   * Watches for command.tmp files written by game engine plugins (Unity, Godot).
   * Called when the snapshot output folder is known/changes.
   * Pass null to clear the watcher.
   */
  watchSnapshotFolder(folderPath: string | null): void {
    this.postMessage({
      type: 'snapshot:watchFolder',
      folderPath,
    });
  }

  // ==========================================================================
  // Google Sheets Operations
  // ==========================================================================

  /**
   * Store Google API credentials in SecretStorage.
   * @param clientId - Google OAuth client ID
   * @param clientSecret - Google OAuth client secret
   * @param apiKey - Google API key (optional, for Picker)
   */
  async googleSheetsSetCredentials(clientId: string, clientSecret: string, apiKey: string): Promise<{ success: boolean }> {
    if (!this.isIde) {
      return { success: false };
    }

    const { id, promise } = this.createRequest<{ success: boolean }>();
    this.postMessage({ type: 'googleSheets:setCredentials', id, clientId, clientSecret, apiKey });
    return promise;
  }

  /**
   * Check if Google API credentials are stored.
   * Returns hasCredentials (boolean), not the actual values.
   */
  async googleSheetsGetCredentials(): Promise<{ hasCredentials: boolean }> {
    if (!this.isIde) {
      return { hasCredentials: false };
    }

    const { id, promise } = this.createRequest<{ hasCredentials: boolean }>();
    this.postMessage({ type: 'googleSheets:getCredentials', id });
    return promise;
  }

  /**
   * Sign in to Google Sheets via OAuth.
   * Opens browser for authentication.
   */
  async googleSheetsSignIn(): Promise<{ success: boolean; email?: string; error?: string }> {
    if (!this.isIde) {
      return { success: false, error: 'Not available in standalone mode' };
    }

    const { id, promise } = this.createRequest<{ success: boolean; email?: string; error?: string }>(null);
    this.postMessage({ type: 'googleSheets:signIn', id });
    return promise;
  }

  /**
   * Sign out from Google Sheets.
   * Clears stored OAuth tokens.
   */
  async googleSheetsSignOut(): Promise<{ success: boolean; error?: string }> {
    if (!this.isIde) {
      return { success: false, error: 'Not available in standalone mode' };
    }

    const { id, promise } = this.createRequest<{ success: boolean; error?: string }>();
    this.postMessage({ type: 'googleSheets:signOut', id });
    return promise;
  }

  /**
   * Get current Google Sheets authentication status.
   */
  async googleSheetsGetStatus(): Promise<{ authenticated: boolean; email?: string }> {
    if (!this.isIde) {
      return { authenticated: false };
    }

    const { id, promise } = this.createRequest<{ authenticated: boolean; email?: string }>();
    this.postMessage({ type: 'googleSheets:getStatus', id });
    return promise;
  }

  /**
   * Open browser with Google Picker to select a spreadsheet.
   */
  async googleSheetsSelectSpreadsheet(): Promise<{
    success: boolean;
    spreadsheet?: GoogleSheetsSpreadsheetInfo;
    error?: string;
  }> {
    if (!this.isIde) {
      return { success: false, error: 'Not available in standalone mode' };
    }

    const { id, promise } = this.createRequest<{
      success: boolean;
      spreadsheet?: GoogleSheetsSpreadsheetInfo;
      error?: string;
    }>(null); // No timeout - user interaction
    this.postMessage({ type: 'googleSheets:selectSpreadsheet', id });
    return promise;
  }

  /**
   * Clear the currently selected spreadsheet.
   */
  async googleSheetsClearSpreadsheet(): Promise<{ success: boolean }> {
    if (!this.isIde) {
      return { success: false };
    }

    const { id, promise } = this.createRequest<{ success: boolean }>();
    this.postMessage({ type: 'googleSheets:clearSpreadsheet', id });
    return promise;
  }

  /**
   * Push localization data to the configured Google Sheets spreadsheet.
   * @param spreadsheetId - The spreadsheet ID to push to
   * @param data - CSV-formatted data to push
   */
  async googleSheetsPush(spreadsheetId: string, data: string): Promise<{ success: boolean; error?: string }> {
    if (!this.isIde) {
      return { success: false, error: 'Not available in standalone mode' };
    }

    const { id, promise } = this.createRequest<{ success: boolean; error?: string }>(120000); // 2 minute timeout for large data
    this.postMessage({ type: 'googleSheets:push', id, spreadsheetId, data });
    return promise;
  }

  /**
   * Pull localization data from the configured Google Sheets spreadsheet.
   * @param spreadsheetId - The spreadsheet ID to pull from
   */
  async googleSheetsPull(spreadsheetId: string): Promise<{ success: boolean; data?: string; error?: string }> {
    if (!this.isIde) {
      return { success: false, error: 'Not available in standalone mode' };
    }

    const { id, promise } = this.createRequest<{ success: boolean; data?: string; error?: string }>(60000); // 1 minute timeout
    this.postMessage({ type: 'googleSheets:pull', id, spreadsheetId });
    return promise;
  }
}

// Singleton instance
export const bridge = new ExtensionBridge();
