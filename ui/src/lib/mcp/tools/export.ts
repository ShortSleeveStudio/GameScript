/**
 * Export tool: write the runtime snapshot files (.gsb per locale), like Ctrl+S in the editor.
 * Definition: MCP_TOOL_DEFINITIONS in @gamescript/shared.
 */

import { snapshotOutputPath } from '$lib/crud';
import { exportController } from '$lib/export/export-controller.js';
import { McpInputError } from '../registry.js';

export async function exportSnapshot(): Promise<unknown> {
  const outputPath = await snapshotOutputPath.getSnapshotOutputPath();
  if (outputPath === null) {
    throw new McpInputError('No snapshot output path is set. Ask the user to set one in GameScript settings.');
  }
  if (exportController.isRunning) throw new McpInputError('An export is already running; try again shortly.');
  const result = await exportController.exportAll(outputPath);
  if (!result.success) throw new McpInputError(`Export failed: ${result.error ?? 'unknown error'}`);
  return {
    outputPath,
    localesWritten: result.localesExported,
    localesUnchanged: result.localesSkipped,
    bytesWritten: result.bytesWritten,
  };
}
