// Container entrypoint: runs both PiBop services in a single Node process.
//   - MCP streamable HTTP bridge  -> http://0.0.0.0:8788/mcp
//   - OpenAI-compatible model API -> http://0.0.0.0:8787/v1  (+ /admin credentials UI)
// Each bridge keeps its own vibe-acp child process.

import fs from 'node:fs';

process.env.PIBOP_MCP_HTTP = process.env.PIBOP_MCP_HTTP || '1';
process.env.PIBOP_MCP_HOST = process.env.PIBOP_MCP_HOST || '0.0.0.0';
process.env.VIBE_MODEL_HOST = process.env.VIBE_MODEL_HOST || '0.0.0.0';

// Unraid's docker healthcheck exec inherits XDG_RUNTIME_DIR=/run/user/0, which runc then
// tries to use inside the container. Make sure the directory exists so exec keeps working.
try {
  fs.mkdirSync(`/run/user/${process.getuid?.() ?? 0}`, { recursive: true, mode: 0o700 });
} catch {
  // Non-POSIX hosts: ignore.
}

await import('./pibop-mcp-bridge.mjs');
await import('./pibop-openai-bridge.mjs');
