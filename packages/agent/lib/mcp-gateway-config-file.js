'use strict';

// The gateway's OWN config file (mcp-gateway.json) writer.
//
// Memda boot reaches the gateway-config write on EVERY start
// (lib/mcp-gateway-migrate.js enableGateway — it
// covers a deleted or half-migrated file). But a byte-identical rewrite still
// bumps the file's mtime, which fires the gateway worker's fs.watch reload
// (workers/mcp-gateway-process.js installConfigWatcher), recycles every
// downstream MCP server for nothing, and — before the no-op guard — made an adopted
// survivor call process.send on a dead IPC channel and die. So the write is a
// no-op when the serialized text equals what is on disk; a missing file or any
// content difference still writes, atomically (tmp + rename via
// atomicWriteFileSync — a half-written config would corrupt a watch-triggered
// reload).
//
// Extracted from lib/mcp-gateway-migrate.js so that file stays under its
// file-size ratchet without shrinking the comments that record this history.

const { atomicWriteFileSync } = require('./client-config-lock');

// `currentText` is the file's current content (or null/undefined when missing),
// read by the caller with its own safe reader — this module deliberately owns
// no catch of its own.
//
// The additive fourth argument carries
// the migrator's ALREADY-CAPTURED physical target and the fresh lock DATA
// context under its one hold: `{ source, context }`. When a captured `source`
// is supplied the write goes through that held source (one physical-target
// replacement, exact existing mode, no reopened/uncaptured target). When it is
// not, the three-argument compatibility path is unchanged for other known
// callers. This module still owns the ONE canonical JSON serializer, the
// byte-identical no-op and the `{configPath,written}` result/log.
function writeGatewayConfigFile(configPath, gatewayConfig, currentText, { source, context } = {}) {
  const text = `${JSON.stringify(gatewayConfig, null, 2)}\n`;
  if (currentText === text) {
    console.log('[memda] MCP gateway config unchanged — no reload');
    return { configPath, written: false };
  }
  if (source) {
    // Every real mutator ALWAYS supplies source/context; the prepared target
    // comes from the capture, never from a second read of the pathname.
    void context;
    const result = source.replace(text);
    return { configPath: source.targetPath || configPath, written: result.written !== false };
  }
  atomicWriteFileSync(configPath, text);
  return { configPath, written: true };
}

module.exports = { writeGatewayConfigFile };
