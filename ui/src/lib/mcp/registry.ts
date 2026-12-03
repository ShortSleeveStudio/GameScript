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

export function requireString(args: Record<string, unknown>, name: string): string {
  const value = optionalString(args, name);
  if (value === undefined) throw new McpInputError(`"${name}" is required`);
  return value;
}

export function requireBoolean(args: Record<string, unknown>, name: string): boolean {
  const value = optionalBoolean(args, name);
  if (value === undefined) throw new McpInputError(`"${name}" is required`);
  return value;
}

export function optionalNumber(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new McpInputError(`"${name}" must be a number`);
  return value;
}

/** A string, or null to clear (undefined when left out). */
export function optionalNullableString(args: Record<string, unknown>, name: string): string | null | undefined {
  if (args[name] === null) return null;
  return optionalString(args, name);
}

/** An integer, or null to clear (undefined when left out). */
export function optionalNullableInt(args: Record<string, unknown>, name: string): number | null | undefined {
  if (args[name] === null) return null;
  return optionalInt(args, name);
}

export function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  name: string,
  allowed: readonly T[]
): T | undefined {
  const value = optionalString(args, name);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new McpInputError(`"${name}" must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export function requireEnum<T extends string>(args: Record<string, unknown>, name: string, allowed: readonly T[]): T {
  const value = optionalEnum(args, name, allowed);
  if (value === undefined) throw new McpInputError(`"${name}" is required`);
  return value;
}

/** A list of objects (each checked by the caller with the readers above). */
export function requireObjectArray(args: Record<string, unknown>, name: string): Array<Record<string, unknown>> {
  const value = args[name];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'object' || v === null || Array.isArray(v))) {
    throw new McpInputError(`"${name}" must be a list of objects`);
  }
  return value as Array<Record<string, unknown>>;
}

export function optionalIntArray(args: Record<string, unknown>, name: string): number[] | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'number' || !Number.isInteger(v))) {
    throw new McpInputError(`"${name}" must be a list of integers`);
  }
  return value as number[];
}

export function optionalStringArray(args: Record<string, unknown>, name: string): string[] | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new McpInputError(`"${name}" must be a list of strings`);
  }
  return value as string[];
}

/**
 * The `confirmed` argument of a tool that cannot be undone. The crud layer refuses without
 * it too; this gives Claude a message that says what to do first.
 */
export function requireConfirmation(args: Record<string, unknown>, impactTool: string): { confirmed: true } {
  if (args.confirmed !== true) {
    throw new McpInputError(
      `This cannot be undone. Call ${impactTool} first, tell the user what will be lost, and call again with "confirmed": true only after they agree.`
    );
  }
  return { confirmed: true };
}

/** Item `index` of a list argument, for error messages. */
export function itemError(name: string, index: number, error: unknown): McpInputError {
  const message = error instanceof Error ? error.message : String(error);
  return new McpInputError(`${name}[${index}]: ${message}`);
}
