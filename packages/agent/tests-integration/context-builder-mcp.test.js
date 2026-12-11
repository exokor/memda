'use strict';
/**
 * Acceptance coverage for the context-builder MCP surface.
 *
 * context/context-builder.js's buildMcpContext() renders the MCP block of chat
 * context. Previously it listed tool names out of the brain's `mcp_tools_cache`
 * table — a second writer of "what tools does this server expose", owned by the
 * (now deleted) MCP scan. The shared MCP gateway owns that fact today, so
 * buildMcpContext reads the gateway's persisted inventory
 * (lib/mcp-gateway-inventory.js -> lib/mcp-gateway-downstream.js's
 * loadInventoryCache) and touches no brain table at all.
 *
 * Server NAMES still come from the client-side MCP configs: a configured but
 * never-connected server must still list, with its [authenticated]/[needs auth]
 * marker and no tool list.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { buildMcpContext } = require('../context/context-builder');
const mcpInventory = require('../lib/mcp-gateway-inventory');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-inventory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The gateway's persisted shape (DownstreamManager.saveInventoryCache).
const SNAPSHOT = { srv: { serverName: 'srv', tools: [{ name: 'a' }, { name: 'b' }], cachedAt: 1 } };

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value), 'utf8');
  return filePath;
}

// A config naming `srv` the way skills/mcp-client.js's loadMcpConfigs() returns
// one, with no other server in it.
function stubConfigs(cfg) {
  return () => ({ srv: Object.assign({ url: 'http://127.0.0.1:9/mcp' }, cfg || {}) });
}

test('buildMcpContext lists configured servers with the gateway inventory tool names', (t) => {
  const dir = tempDir(t);
  const inventoryPath = writeJson(path.join(dir, 'mcp-gateway-inventory.json'), SNAPSHOT);

  const out = buildMcpContext({
    loadConfigs: stubConfigs({ oauth: { accessToken: 'fixture-token' } }),
    inventoryPath,
  });

  assert.strictEqual(out, '- srv [authenticated] — a, b');
});

test('buildMcpContext never reads the brain: the mcp_tools_cache table is not consulted', (t) => {
  const dir = tempDir(t);
  const inventoryPath = writeJson(path.join(dir, 'mcp-gateway-inventory.json'), SNAPSHOT);

  // Any brain access now throws. The call below must still render.
  const original = brain.getDb;
  brain.getDb = () => { throw new Error('buildMcpContext must not read the brain'); };
  let out;
  try {
    out = buildMcpContext({
      loadConfigs: stubConfigs({ oauth: { accessToken: 'fixture-token' } }),
      inventoryPath,
    });
  } finally {
    brain.getDb = original;
  }

  assert.strictEqual(out, '- srv [authenticated] — a, b');

  // And the source itself names no brain cache table.
  const source = fs.readFileSync(path.join(__dirname, '..', 'context', 'context-builder.js'), 'utf8');
  const body = source.slice(source.indexOf('function buildMcpContext('), source.indexOf('function searchSkillReferences('));
  assert.ok(body.length > 0, 'the helper is found in the source');
  assert.ok(!body.includes('mcp_tools_cache'), 'the brain cache table is not consulted');
  assert.ok(!/\bbrain\./.test(body), 'the helper makes no brain call at all');
});

test('buildMcpContext falls back to the gateway config\'s inventoryCachePath, exactly as the gateway worker does', (t) => {
  const dir = tempDir(t);
  const inventoryPath = writeJson(path.join(dir, 'inventory.json'), SNAPSHOT);
  const configPath = writeJson(path.join(dir, 'mcp-gateway.json'), {
    inventoryCachePath: inventoryPath,
    servers: { srv: { command: 'fixture' } },
  });

  const out = buildMcpContext({
    loadConfigs: stubConfigs({ oauth: { accessToken: 'fixture-token' } }),
    configPath,
  });

  assert.strictEqual(out, '- srv [authenticated] — a, b');
});

test('a configured server with no inventory entry lists without tools, and a missing inventory is not an error', (t) => {
  const dir = tempDir(t);

  const out = buildMcpContext({
    loadConfigs: () => ({ 'never-connected': { url: 'http://127.0.0.1:9/mcp' } }),
    inventoryPath: path.join(dir, 'does-not-exist.json'),
  });

  assert.strictEqual(out, '- never-connected [needs auth]');
});

test('the tool list truncates to 8 names with a "+N more" tail', (t) => {
  const dir = tempDir(t);
  const tools = [];
  for (let i = 0; i < 11; i += 1) tools.push({ name: 't' + i });
  const inventoryPath = writeJson(path.join(dir, 'inv.json'), {
    srv: { serverName: 'srv', tools, cachedAt: 1 },
  });

  const out = buildMcpContext({ loadConfigs: stubConfigs(), inventoryPath });

  assert.strictEqual(out, '- srv [needs auth] — t0, t1, t2, t3, t4, t5, t6, t7 +3 more');
});

test('readInventorySnapshot({path}) reads a status-file snapshot and tolerates a missing file', (t) => {
  const dir = tempDir(t);
  const inventoryPath = writeJson(path.join(dir, 'inv.json'), SNAPSHOT);

  assert.deepStrictEqual(mcpInventory.readInventorySnapshot({ path: inventoryPath }), SNAPSHOT);
  // loadInventoryCache's contract: an absent/unreadable cache is {}, not a throw.
  assert.deepStrictEqual(mcpInventory.readInventorySnapshot({ path: path.join(dir, 'nope.json') }), {});
});

test('readInventorySnapshot() with no options resolves the shared default path, never throwing', () => {
  // No config, no env override: the module resolves the gateway's own default
  // and reads whatever is (or is not) there. The only contract is "returns an
  // object, never throws" — the file belongs to the live host.
  const snapshot = mcpInventory.readInventorySnapshot({ configPath: path.join(os.tmpdir(), 'memda-absent-gateway-config.json') });
  assert.strictEqual(typeof snapshot, 'object');
  assert.ok(!Array.isArray(snapshot));
});

test('inventoryToolNames is null (not []) when the server has no entry or no tools', () => {
  assert.strictEqual(mcpInventory.inventoryToolNames(SNAPSHOT, 'srv').join(','), 'a,b');
  assert.strictEqual(mcpInventory.inventoryToolNames(SNAPSHOT, 'other'), null);
  assert.strictEqual(mcpInventory.inventoryToolNames({ srv: { tools: [] } }, 'srv'), null);
  assert.strictEqual(mcpInventory.inventoryToolNames(null, 'srv'), null);
  // A nameless tool entry is dropped rather than rendered as a blank name.
  assert.deepStrictEqual(mcpInventory.inventoryToolNames({ srv: { tools: [{ name: 'a' }, {}] } }, 'srv'), ['a']);
});
