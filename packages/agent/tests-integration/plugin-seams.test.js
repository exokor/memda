'use strict';

// The plugin-host seams on Memda's MCP + chat paths.
//
// Every MCP assertion runs in a CHILD node process started with MEMDA_PLUGINS pointing at the
// `seam-fixture` test plugin, so the parent process never loads a plugin into its own module
// cache and the real hermetic env is never mutated.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'fixtures', 'plugins', 'seam-fixture');

// The plugin-host module is shared by both packages, so its location is a property of this tree,
// not of the agent package: resolve it here (from this file's own directory) and hand the
// resolved path to the child through the environment rather than re-deriving a repo-relative
// path from ROOT inside the child script.
const PLUGIN_HOST_PATH = require.resolve('@memda/shared/plugin-host');

// Seeded brain row + every seam the test asserts on, printed as one JSON document.
const CHILD_SCRIPT = `
const path = require('path');
const R = process.env.SEAM_TEST_ROOT;
process.env.MEMDA_DATA_DIR = process.env.SEAM_TEST_DATA;
process.env.MEMDA_BACKUP_DIR = path.join(process.env.SEAM_TEST_DATA, 'backups');
delete process.env.CTM_PROCESS_ROLE;
delete process.env.MEMDA_MCP_LOOKUP_WORKER;
const brain = require(R + '/brain');
brain.initDb();
brain.insertMemory({ source: 'test', source_id: 'seam-seed', memory_type: 'note', content: 'seeded zebra-quartz brain memory', timestamp: '2026-01-01T00:00:00.000Z' });
const { handleMcpMessage, executeTool, routeMemdaQuery } = require(R + '/mcp-server');
// Count every call into a plugin search provider by wrapping the stored provider objects
// (listSearchProviders hands back the live registry entries, so the fan-out calls our wrapper).
const pluginHost = require(process.env.SEAM_TEST_PLUGIN_HOST);
let providerCalls = 0;
for (const provider of pluginHost.listSearchProviders()) {
  const realSearch = provider.search;
  provider.search = (...args) => { providerCalls += 1; return realSearch.apply(provider, args); };
}
(async () => {
  const tools = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const echo = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'seam_fixture_echo', arguments: { text: 'hi' } } });
  const searchStartedAt = Date.now();
  const search = await executeTool('search_memories', { query: 'zebra', limit: 10 });
  const searchMs = Date.now() - searchStartedAt;
  const lookup = await executeTool('memda_lookup_context', { query: 'zebra-quartz note', force_memory: true, include_sessions: false });
  const chat = await require(R + '/lib/chat-read-operations').searchMemories(brain, { query: 'zebra', limit: 10 });
  const route = routeMemdaQuery('what was the zebra-quartz thing');
  const beforeSession = providerCalls;
  const sessionStartedAt = Date.now();
  const sessions = await executeTool('memda_search_sessions', { query: 'zebra', limit: 5, prefer_db: false });
  const sessionMs = Date.now() - sessionStartedAt;
  const sessionProviderCalls = providerCalls - beforeSession;
  process.stdout.write(JSON.stringify({ tools, echo, search, searchMs, lookup, chat, route, sessions, sessionMs, sessionProviderCalls, providerCalls }));
})().catch((err) => { console.error(err && (err.stack || err.message) || err); process.exit(1); });
`;

function runChild({ env = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-seams-data-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-plugin-seams-home-'));
  const childEnv = { ...process.env, HOME: homeDir, SEAM_TEST_ROOT: ROOT, SEAM_TEST_DATA: dataDir, SEAM_TEST_PLUGIN_HOST: PLUGIN_HOST_PATH };
  for (const key of ['MEMDA_PLUGINS', 'MEMDA_PLUGINS_CONFIG', 'MEMDA_NO_PLUGINS', 'MEMDA_PLUGINS', 'CTM_PROCESS_ROLE', 'MEMDA_MCP_LOOKUP_WORKER']) {
    delete childEnv[key];
  }
  Object.assign(childEnv, env);
  const child = spawnSync(process.execPath, ['-e', CHILD_SCRIPT], {
    cwd: ROOT,
    env: childEnv,
    encoding: 'utf8',
    timeout: 60000,
  });
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

const withFixture = () => runChild({ env: { MEMDA_PLUGINS: FIXTURE_DIR } });

function toolNames(listResult) {
  return listResult.response.result.tools.map((tool) => tool.name);
}

describe('plugin seams: MCP tools/list + tools/call', () => {
  const child = withFixture();

  it('advertises the exposed plugin tool with its read-only annotation', () => {
    const tool = child.tools.response.result.tools.find((t) => t.name === 'seam_fixture_echo');
    assert.ok(tool, `seam_fixture_echo missing from tools/list: ${toolNames(child.tools).join(',')}`);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.title, 'Seam Fixture Echo');
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: { text: { type: 'string' } } });
  });

  it('never advertises the chat-only plugin tool', () => {
    assert.ok(!toolNames(child.tools).includes('seam_fixture_chat_only'));
  });

  it('dispatches tools/call seam_fixture_echo through the local-tool path', () => {
    assert.equal(child.echo.response.result.structuredContent.echo, 'hi');
    assert.equal(child.echo.response.result.isError, undefined);
  });
});

describe('plugin seams: memory fan-out', () => {
  const child = withFixture();

  it('search_memories returns the fixture provider row', () => {
    assert.ok(child.search.results.some((row) => row.source === 'seam-fixture'), JSON.stringify(child.search.results));
    assert.equal(child.search.sources_plugins['seam-fixture'].ok, true);
    // Warnings are `<code>:<provider>` (mcp-server.js). The fixture provider must add none of its
    // own; a warning from a DIFFERENT in-tree provider (e.g. `owner_unreachable:voice`, whose store
    // is not on this machine) is not this test's business.
    assert.ok(!child.search.warnings.some((warning) => String(warning).endsWith(':seam-fixture')),
      JSON.stringify(child.search.warnings));
  });

  it('memda_lookup_context includes it and reports sources.plugins', () => {
    assert.ok(child.lookup.memory_results.some((row) => row.source === 'seam-fixture'), JSON.stringify(child.lookup.memory_results));
    assert.equal(child.lookup.sources.plugins['seam-fixture'].ok, true);
    assert.equal(child.lookup.sources.plugins['seam-fixture'].count, 1);
  });

  it('the chat read path fuses the fixture row too', () => {
    assert.ok(child.chat.memories.some((row) => row.source === 'seam-fixture'), JSON.stringify(child.chat.memories));
    assert.equal(child.chat.plugin_sources['seam-fixture'].ok, true);
  });
});

describe('plugin seams: provider failure isolation', () => {
  it('a slow provider times out inside the fan-out deadline and names itself in warnings', () => {
    const child = runChild({ env: { MEMDA_PLUGINS: FIXTURE_DIR, SEAM_FIXTURE_MODE: 'slow' } });
    assert.ok(child.searchMs < 2500, `search_memories took ${child.searchMs}ms`);
    assert.ok(child.search.warnings.includes('plugin_provider_timeout:seam-fixture'), JSON.stringify(child.search.warnings));
    assert.equal(child.search.sources_plugins['seam-fixture'].timed_out, true);
    assert.ok(child.search.results.length >= 1, 'brain results still returned');
  });

  it('a throwing provider fails the call safely and names itself in warnings', () => {
    const child = runChild({ env: { MEMDA_PLUGINS: FIXTURE_DIR, SEAM_FIXTURE_MODE: 'throw' } });
    assert.ok(child.search.warnings.includes('plugin_provider_failed:seam-fixture'), JSON.stringify(child.search.warnings));
    assert.equal(child.search.sources_plugins['seam-fixture'].ok, false);
    assert.ok(child.search.results.length >= 1, 'brain results still returned');
  });
});

describe('plugin seams: session search stays off the plugin fan-out', () => {
  it('memda_search_sessions does not consult the fixture provider, even with SEAM_FIXTURE_MODE=slow', () => {
    const child = runChild({ env: { MEMDA_PLUGINS: FIXTURE_DIR, SEAM_FIXTURE_MODE: 'slow' } });
    // Positive control: the same child's search_memories/lookup/chat calls did reach the provider,
    // so a zero below is a real opt-out and not a broken counter.
    assert.ok(child.providerCalls >= 1, `fixture provider was never called at all (counter broken): ${child.providerCalls}`);
    assert.equal(child.sessionProviderCalls, 0, 'memda_search_sessions must not fan out to plugin providers');
    // The memory half really ran (not skipped), and it did not wait on the slow provider's deadline.
    assert.equal(child.sessions.sources.memda_memory.searched, true);
    assert.ok(child.sessionMs < 1500, `session search waited on the plugin deadline: ${child.sessionMs}ms`);
  });
});

describe('plugin seams: query routing', () => {
  const child = withFixture();

  it('routes a matching query to memda_private_memory with the plugin tool appended', () => {
    assert.equal(child.route.route, 'memda_private_memory');
    assert.ok(child.route.matched.some((m) => m.name === 'seam_fixture_rule'), JSON.stringify(child.route.matched));
    assert.ok(child.route.primary_tools.includes('seam_fixture_echo'), JSON.stringify(child.route.primary_tools));
  });
});

describe('plugin seams: no-plugin parity', () => {
  it('the registry is byte-identical to the pre-change call shape when no plugin tool is passed', () => {
    const { buildMcpToolRegistry } = require('../mcp-tool-registry');
    const baseTools = [{ name: 'core_tool', description: 'x', inputSchema: { type: 'object' } }];
    const annotationsFor = () => ({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const headPath = buildMcpToolRegistry({ baseTools, annotationsFor });
    const newPath = buildMcpToolRegistry({ baseTools, annotationsFor, pluginTools: [] });
    assert.equal(JSON.stringify(newPath), JSON.stringify(headPath));
  });

  it('with MEMDA_NO_PLUGINS=1 nothing from the fan-out reaches tools/list or search_memories', () => {
    const child = runChild({ env: { MEMDA_NO_PLUGINS: '1' } });
    const names = toolNames(child.tools);
    assert.ok(!names.some((name) => name.startsWith('seam_fixture')), names.join(','));
    assert.ok(!Object.prototype.hasOwnProperty.call(child.search, 'sources_plugins'));
    assert.deepEqual(child.search.warnings, []);
  });

  it('a tree with no explicit plugin config only ADDS tools: no core tool changes or disappears', () => {
    const noPlugins = runChild({ env: { MEMDA_NO_PLUGINS: '1' } });
    const defaultTree = runChild();
    const a = noPlugins.tools.response.result.tools;
    const b = defaultTree.tools.response.result.tools;
    const bByName = new Map(b.map((tool) => [tool.name, tool]));
    // Every tool the no-plugin run advertises is byte-identical in the default run...
    for (const tool of a) {
      assert.ok(bByName.has(tool.name), `${tool.name} disappeared when plugins load`);
      assert.equal(JSON.stringify(bByName.get(tool.name)), JSON.stringify(tool), `${tool.name} changed when plugins load`);
    }
    // ...and the default run adds only tool names the no-plugin run never had.
    assert.equal(b.length, new Set(b.map((t) => t.name)).size);
    assert.ok(b.length >= a.length);
    // The seam fixture is not in either run here (it is only reachable via MEMDA_PLUGINS).
    assert.ok(!b.some((tool) => tool.name.startsWith('seam_fixture')));
  });
});
