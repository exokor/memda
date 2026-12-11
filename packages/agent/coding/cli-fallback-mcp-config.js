'use strict';

// The CLI fallback (agent-runners/claude-code.js
// runCliFallback path) spawns a real `claude` process. Without --strict-mcp-config that
// child inherits EVERY interactive-auth MCP connector the human user has configured
// (Atlassian, Slack, Google, ...) — a headless coding turn should only ever see memda's
// own MCP server. Build a minimal `{"mcpServers": {...}}` config, written to a private
// tmp file, for the CLI to load via --strict-mcp-config --mcp-config <path>.
//
// "Contained beats convenient": if the memda stdio server path can't be resolved for any
// reason, fall back to an EMPTY config rather than skip the strict flag — an unreachable
// memda server is a worse outcome than a locked-down CLI, but a leaked human connector
// set is worse still.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const EMPTY_CONFIG = Object.freeze({ mcpServers: {} });

function buildStrictMcpConfig() {
  let mcpIntegration;
  try {
    mcpIntegration = require('../lib/mcp-integration');
  } catch (err) {
    // expected: lib/mcp-integration.js failed to load (e.g. missing dep in some
    // stripped deployment) — empty config is the contained fallback, not a crash.
    console.warn(`[cli-fallback-mcp-config] lib/mcp-integration unavailable: ${err.message}`);
    return EMPTY_CONFIG;
  }
  try {
    const stdioConfig = mcpIntegration.memdaMcpStdioConfig();
    const script = Array.isArray(stdioConfig?.args) ? stdioConfig.args[0] : null;
    if (!script || !fs.existsSync(script)) {
      console.warn(`[cli-fallback-mcp-config] memda stdio script not found at ${script || '(unresolved)'}; using empty MCP config`);
      return EMPTY_CONFIG;
    }
    return { mcpServers: { [mcpIntegration.MEMDA_SERVER_NAME]: stdioConfig } };
  } catch (err) {
    // expected: resolving the memda stdio config is best-effort here — any failure
    // (missing real-node binary, etc.) must degrade to empty, never throw into the
    // CLI-fallback spawn path.
    console.warn(`[cli-fallback-mcp-config] failed to build memda MCP entry: ${err.message}`);
    return EMPTY_CONFIG;
  }
}

// Writes the strict MCP config to a private (0600) file in os.tmpdir(). Never writes
// into the repo or a data dir — the CLI only needs this file for the lifetime of one
// spawned process, then the caller is responsible for cleanupStrictMcpConfigFile().
function writeStrictMcpConfigFile() {
  const config = buildStrictMcpConfig();
  const filePath = path.join(os.tmpdir(), `memda-cli-fallback-mcp-${crypto.randomBytes(8).toString('hex')}.json`);
  fs.writeFileSync(filePath, JSON.stringify(config), { mode: 0o600 });
  try {
    // Belt-and-suspenders: writeFileSync's mode option is subject to umask on some
    // platforms, so force the bits explicitly.
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    // expected: chmod is a best-effort hardening step on top of writeFileSync's own
    // mode; some filesystems (e.g. certain network mounts) reject chmod outright.
    console.warn(`[cli-fallback-mcp-config] chmod 0600 failed for ${filePath}: ${err.message}`);
  }
  return filePath;
}

function cleanupStrictMcpConfigFile(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return; // expected: already removed, nothing to report
    // expected: best-effort tmp-file cleanup; log rather than throw so a cleanup
    // failure never surfaces as a coding-turn error.
    console.warn(`[cli-fallback-mcp-config] cleanup failed for ${filePath}: ${err.message}`);
  }
}

module.exports = {
  EMPTY_CONFIG,
  buildStrictMcpConfig,
  writeStrictMcpConfigFile,
  cleanupStrictMcpConfigFile,
};
