/**
 * Stand-in for the webview bridge in integration tests.
 *
 * Database calls go to the VS Code extension's real DatabaseManager on a temporary SQLite
 * file, so SQL, foreign keys (ON, as in production) and the strict SQLite transaction
 * rules behave exactly as in the extension. Code-file calls (conditions/actions) use an
 * in-memory model of the conversation files.
 */

import { DatabaseManager } from '../../../plugins/vscode/src/database.js';
import {
  generateMethodStub,
  generateSchemaStatements,
  getFileExtension,
  type CodeTemplateType,
  type DbResult,
  type TransactionContext,
} from '@gamescript/shared';

type Listener = (...args: unknown[]) => void;

/** Methods in one conversation code file: method name -> full code. */
type CodeFile = Map<string, string>;

export class TestBridge {
  readonly isIde = true;
  private dm: DatabaseManager | null = null;
  private listeners = new Map<string, Set<Listener>>();

  /** Conversation code files, by workspace-relative path */
  readonly files = new Map<string, CodeFile>();
  /** Other files written (export output), by workspace-relative path */
  readonly dataFiles = new Map<string, string | Uint8Array>();
  /** Folders created with makeDirectory */
  readonly folders = new Set<string>();
  /** What the IDE's delete preview answers (disableMethod with confirm) */
  acceptDeletePreview = true;
  /** false: no language extension reports methods, so deletes refuse as the extension does */
  methodsLocatable = true;

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /** Open a fresh SQLite database at `filepath` and create the schema. */
  async open(filepath: string): Promise<void> {
    this.dm = new DatabaseManager();
    await this.dm.open({ type: 'sqlite', filepath } as never);
    for (const statement of generateSchemaStatements('sqlite')) {
      if (statement.isDDL) await this.dm.exec(statement.sql);
      else await this.dm.run(statement.sql, statement.params ?? []);
    }
    this.files.clear();
    this.dataFiles.clear();
    this.folders.clear();
    this.notifications.length = 0;
    this.acceptDeletePreview = true;
    this.methodsLocatable = true;
    this.omitNulls = process.env.GAMESCRIPT_TEST_OMIT_NULLS === '1';
  }

  async close(): Promise<void> {
    await this.dm?.close();
    this.dm = null;
  }

  private get db(): DatabaseManager {
    if (!this.dm) throw new Error('TestBridge: database not open');
    return this.dm;
  }

  // ==========================================================================
  // Database (same contract as ExtensionBridge)
  // ==========================================================================

  /** Rows exactly as stored, for test assertions (never has NULL columns left out). */
  async rawQuery<T = unknown>(sql: string): Promise<T[]> {
    return this.db.query<T>(sql, [], undefined);
  }

  /** true: leave NULL columns out of rows, as the Rider plugin's database bridge does */
  omitNulls = process.env.GAMESCRIPT_TEST_OMIT_NULLS === '1';

  async query<T = unknown>(sql: string, params?: unknown[], context?: TransactionContext): Promise<T[]> {
    const rows = await this.db.query<T>(sql, params, context?.id);
    if (!this.omitNulls) return rows;
    return rows.map((row) =>
      Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([, v]) => v !== null))
    ) as T[];
  }

  async exec(sql: string, _meta?: unknown, context?: TransactionContext): Promise<void> {
    await this.db.exec(sql, context?.id);
  }

  async run(
    sql: string,
    params?: unknown[],
    returning?: boolean,
    _meta?: unknown,
    context?: TransactionContext
  ): Promise<DbResult> {
    const result = (await this.db.run(sql, params, returning, context?.id)) as DbResult & { rows?: unknown[] };
    if (this.omitNulls && Array.isArray(result.rows)) {
      result.rows = result.rows.map((row) =>
        Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([, v]) => v !== null))
      ) as DbResult['rows'];
    }
    return result;
  }

  async batch(statements: Array<{ sql: string; params?: unknown[] }>): Promise<number[]> {
    const changes: number[] = [];
    await this.transaction(async (tx) => {
      for (const s of statements) changes.push((await this.run(s.sql, s.params, false, undefined, tx)).changes);
    });
    return changes;
  }

  async transaction(fn: (tx: TransactionContext) => Promise<void>): Promise<void> {
    const id = await this.db.beginTransaction();
    try {
      await fn({ id });
      await this.db.commitTransaction(id);
    } catch (error) {
      await this.db.rollbackTransaction(id);
      throw error;
    }
  }

  // ==========================================================================
  // Events
  // ==========================================================================

  on(event: string, callback: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(callback);
    return () => set!.delete(callback);
  }

  // ==========================================================================
  // Notifications (recorded so tests can check what the user would be told)
  // ==========================================================================

  readonly notifications: Array<{ level: string; message: string; detail?: string }> = [];

  notify(level: string, message: string, detail?: string): void {
    this.notifications.push({ level, message, detail });
  }

  showStatus(): void {}

  // ==========================================================================
  // Code files (conditions/actions)
  // ==========================================================================

  /** The configured code folder, read the way the extension learns it (from the DB). */
  private async codeFolder(): Promise<string> {
    const rows = await this.db.query<{ value: string | null }>('SELECT value FROM code_output_folder WHERE id = 1');
    const folder = rows[0]?.value?.trim();
    if (!folder) throw new Error('Code output folder not configured');
    return folder.replace(/[\\/]+$/, '');
  }

  async codeFilePath(conversationId: number, template: CodeTemplateType): Promise<string> {
    return `${await this.codeFolder()}/conv_${conversationId}${getFileExtension(template)}`;
  }

  private async file(conversationId: number, template: CodeTemplateType, create: boolean): Promise<CodeFile | undefined> {
    const path = await this.codeFilePath(conversationId, template);
    let file = this.files.get(path);
    if (!file && create) this.files.set(path, (file = new Map()));
    return file;
  }

  /** Test helper: the code of a method, or undefined. */
  async methodCode(conversationId: number, methodName: string, template: CodeTemplateType = 'unity'): Promise<string | undefined> {
    return (await this.file(conversationId, template, false))?.get(methodName);
  }

  async createMethod(conversationId: number, methodName: string, methodType: 'condition' | 'action', template: CodeTemplateType = 'unity'): Promise<boolean> {
    const file = (await this.file(conversationId, template, true))!;
    file.set(methodName, generateMethodStub(methodName, methodType, template));
    return true;
  }

  async getMethodBody(conversationId: number, methodName: string, template: CodeTemplateType = 'unity') {
    const code = (await this.file(conversationId, template, false))?.get(methodName);
    if (code === undefined) throw new Error(`Method ${methodName} not found`);
    return { body: code, fullText: code, filePath: await this.codeFilePath(conversationId, template), lineNumber: 1 };
  }

  private unlocated(methodName: string): string {
    return `Could not locate ${methodName}: install the language extension`;
  }

  async deleteMethod(conversationId: number, methodName: string, template: CodeTemplateType = 'unity') {
    const present = (await this.file(conversationId, template, false))?.has(methodName) ?? false;
    if (present && !this.methodsLocatable) return { accepted: false, error: this.unlocated(methodName) };
    if (!this.acceptDeletePreview) return { accepted: false };
    (await this.file(conversationId, template, false))?.delete(methodName);
    return { accepted: true };
  }

  async deleteMethodsSilent(conversationId: number, methodNames: string[], template: CodeTemplateType = 'unity') {
    const file = await this.file(conversationId, template, false);
    const missing = methodNames.find((name) => file?.has(name));
    if (missing && !this.methodsLocatable) throw new Error(this.unlocated(missing));
    const deletedMethods: Record<string, string> = {};
    for (const name of methodNames) {
      const code = file?.get(name);
      if (code !== undefined) {
        deletedMethods[name] = code;
        file!.delete(name);
      }
    }
    return { deletedMethods };
  }

  async restoreMethod(conversationId: number, methodName: string, code: string, template: CodeTemplateType = 'unity'): Promise<void> {
    if (!code) return;
    (await this.file(conversationId, template, true))!.set(methodName, code);
  }

  async deleteCodeFile(conversationId: number, template: CodeTemplateType = 'unity') {
    const path = await this.codeFilePath(conversationId, template);
    const file = this.files.get(path);
    this.files.delete(path);
    return { deletedContent: file ? [...file.values()].join('\n\n') : '' };
  }

  async openMethod(): Promise<void> {}

  // ==========================================================================
  // Files
  // ==========================================================================

  async fileExists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dataFiles.has(path);
  }

  async renameFile(from: string, to: string): Promise<void> {
    const data = this.dataFiles.get(from);
    if (data !== undefined) {
      this.dataFiles.delete(from);
      this.dataFiles.set(to, data);
      return;
    }
    const file = this.files.get(from);
    if (!file) throw new Error(`No such file: ${from}`);
    this.files.delete(from);
    this.files.set(to, file);
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.dataFiles.set(path, content);
  }

  async writeBinaryFile(path: string, content: Uint8Array): Promise<void> {
    this.dataFiles.set(path, content);
  }

  async readFile(path: string): Promise<string> {
    const data = this.dataFiles.get(path);
    if (typeof data !== 'string') throw new Error(`No such text file: ${path}`);
    return data;
  }

  async makeDirectory(path: string): Promise<void> {
    this.folders.add(path);
  }
}

export const testBridge = new TestBridge();
