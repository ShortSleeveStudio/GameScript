/**
 * Helpers for MCP tool implementations.
 *
 * Tool definitions (names, descriptions, input schemas) are in @gamescript/shared
 * (MCP_TOOL_DEFINITIONS) so the extension can list them without the panel open. The
 * implementations live here in the UI because they run through the crud layer, which
 * enforces every data rule and records undo steps.
 */

/** Runs one tool. Its result must be JSON-serializable. */
export type McpToolImplementation = (args: Record<string, unknown>) => Promise<unknown>;

/** Bad tool input (wrong type, missing field). Reported to Claude as the tool's error. */
export class McpInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpInputError';
  }
}

// ============================================================================
// Argument readers (clients may send anything; check before using)
// ============================================================================

export function requireInt(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new McpInputError(`"${name}" must be an integer`);
  }
  return value;
}

export function optionalInt(args: Record<string, unknown>, name: string): number | undefined {
  return args[name] === undefined || args[name] === null ? undefined : requireInt(args, name);
}

export function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new McpInputError(`"${name}" must be a string`);
  return value;
}

export function optionalBoolean(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new McpInputError(`"${name}" must be true or false`);
  return value;
}
