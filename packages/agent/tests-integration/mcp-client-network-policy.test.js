'use strict';
/**
 * Dev hermeticity — loadMcpConfigs() must not fan out to the REAL
 * ~/.claude.json/settings.json/mcp.json/.credentials.json under
 * CTM_NETWORK_MODE=local-only (tools/dev.sh's default). A dev mcp-scan
 * reading those files would connect to production corporate MCP endpoints
 * from inside a throwaway dev process.
 *
 * mcp-client.js resolves CLAUDE_DIR from process.env.HOME at require time,
 * so HOME must be set before the require() below (same pattern as
 * tests/mcp-client.test.js).
 */
const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const originalHome = process.env.HOME;
// A real-looking temp HOME with a fake .claude.json containing a plausible
// corporate MCP server entry — this is what local-only mode must never read.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-netpolicy-'));
const testClaudeDir = path.join(testHome, '.claude');
fs.mkdirSync(testClaudeDir, { recursive: true });
fs.writeFileSync(
  path.join(testClaudeDir, 'settings.json'),
  JSON.stringify({ mcpServers: { 'corp-gateway': { type: 'http', url: 'https://mcp.corp.example.com' } } })
);
fs.writeFileSync(
  path.join(testHome, '.claude.json'),
  JSON.stringify({ mcpServers: { 'acme-search': { type: 'http', url: 'https://acme-search.corp.example.com' } } })
);
fs.writeFileSync(path.join(testClaudeDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testClaudeDir, '.credentials.json'), JSON.stringify({ mcpOAuth: {} }));
process.env.HOME = testHome;

const { loadMcpConfigs } = require('../skills/mcp-client');

after(() => {
  if (originalHome == null) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('loadMcpConfigs network policy gate', () => {
  let savedMode;
  beforeEach(() => { savedMode = process.env.CTM_NETWORK_MODE; });
  afterEach(() => {
    if (savedMode === undefined) delete process.env.CTM_NETWORK_MODE;
    else process.env.CTM_NETWORK_MODE = savedMode;
  });

  it('returns {} without reading real-looking config files under local-only mode', () => {
    process.env.CTM_NETWORK_MODE = 'local-only';
    const configs = loadMcpConfigs();
    assert.deepEqual(configs, {});
  });

  it('reads the real-looking temp HOME config when mode is unrestricted (unset)', () => {
    delete process.env.CTM_NETWORK_MODE;
    const configs = loadMcpConfigs();
    assert.ok(Object.keys(configs).length > 0, 'expected at least one configured server');
    assert.ok(configs['corp-gateway'], 'expected the settings.json server to be present');
    assert.ok(configs['acme-search'], 'expected the .claude.json server to be present');
  });

  it('also returns {} against an empty HOME under local-only mode (hermetic-style control)', () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-empty-'));
    const savedHome = process.env.HOME;
    process.env.HOME = emptyHome;
    process.env.CTM_NETWORK_MODE = 'local-only';
    try {
      const configs = loadMcpConfigs();
      assert.deepEqual(configs, {});
    } finally {
      process.env.HOME = savedHome;
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('other modes (allowlist/audit) still read real config — only local-only short-circuits', () => {
    for (const mode of ['allowlist', 'audit']) {
      process.env.CTM_NETWORK_MODE = mode;
      const configs = loadMcpConfigs();
      assert.ok(Object.keys(configs).length > 0, `mode=${mode} should still read config files`);
    }
  });
});
