// Writes dist/mcp-tools.json (MCP server instructions and tool definitions) for IDE hosts
// that cannot import this package, such as the Rider plugin, which bundles the file.
import { writeFileSync } from 'node:fs';
import { MCP_SERVER_INSTRUCTIONS, MCP_TOOL_DEFINITIONS } from '../dist/index.js';

const manifest = { instructions: MCP_SERVER_INSTRUCTIONS, tools: MCP_TOOL_DEFINITIONS };
writeFileSync(new URL('../dist/mcp-tools.json', import.meta.url), `${JSON.stringify(manifest, null, 2)}\n`);
