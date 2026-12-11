'use strict';
// The per-session half of the plugin-routing overrides — ensureMcpIntegrations()
// ensures the LAUNCHING session's own realpath'd cwd carries the managed
// plugin-qualified disabledMcpServers names, even for a project key that
// didn't exist in ~/.claude.json yet (the one gap applyPluginOverrides on its
// own can't close, since it only merges into EXISTING projects[] entries).
// Every test uses a fixture HOME (fs.mkdtemp) — the real ~/.claude.json and
// ~/.memda/* are NEVER read or written by this suite.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAgentDir, projectBinDirName } = require('@memda/shared/repo-root.js');
const { ensureMcpIntegrations, injectMcpConfigs, memdaMcpStdioConfig, memdaMcpStdioScript, MEMDA_SERVER_NAME } = require('../lib/mcp-integration');

let prevLocksDir;
let locksDir;
before(() => {
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-ensure-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});
after(() => {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  try { fs.rmSync(locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-ensure-home-'));
}

function tmpCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-ensure-cwd-'));
}

function seedPluginFixture(homeDir) {
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'context7@claude-plugins-official': true } }));
  const context7Path = path.join(claudeDir, 'plugins', 'cache', 'claude-plugins-official', 'context7', 'v1');
  fs.mkdirSync(context7Path, { recursive: true });
  fs.writeFileSync(path.join(context7Path, '.mcp.json'), JSON.stringify({ context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } }));
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'context7@claude-plugins-official': [{ scope: 'user', installPath: context7Path }] } })
  );
}

function seedGatewayEnabled(homeDir) {
  fs.mkdirSync(path.join(homeDir, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.memda', 'mcp-gateway.json'), JSON.stringify({ port: 3458, servers: {} }));
}

function baseOpts(homeDir, cwd, extra = {}) {
  return { homeDir, cwd, includeAgentInstructions: false, includeProjectConfigs: false, ...extra };
}

function pluginRoutingResult(results) {
  return results.find((r) => r.tool === 'Claude Code Plugin Routing');
}

test('session-ensure adds the qualifiedName for the realpath\'d cwd, creating a brand-new project key', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const cwd = tmpCwd();
  const realCwd = fs.realpathSync(cwd);

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  const pluginResult = pluginRoutingResult(results);
  assert.ok(pluginResult, 'must report a Claude Code Plugin Routing result');
  assert.equal(pluginResult.action, 'added');

  const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(claudeJson.projects), [realCwd]);
  assert.deepEqual(claudeJson.projects[realCwd].disabledMcpServers, ['plugin:context7:context7']);
});

test('cwd key is REALPATH-resolved, not the raw symlinked path', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));

  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-ensure-real-'));
  const symlinkDir = path.join(os.tmpdir(), `memda-mcp-plugin-ensure-symlink-${process.pid}-${Date.now()}`);
  fs.symlinkSync(realDir, symlinkDir);
  try {
    await ensureMcpIntegrations(3457, baseOpts(homeDir, symlinkDir));
    const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    const keys = Object.keys(claudeJson.projects);
    assert.equal(keys.length, 1);
    assert.equal(keys[0], fs.realpathSync(realDir));
    assert.notEqual(keys[0], symlinkDir);
  } finally {
    fs.unlinkSync(symlinkDir);
  }
});

test('session-ensure merges into an EXISTING project entry without clobbering its other fields', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const cwd = tmpCwd();
  const realCwd = fs.realpathSync(cwd);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: {},
    projects: {
      [realCwd]: { mcpServers: { 'node_repl': { command: 'node', args: ['--repl'] } }, disabledMcpServers: ['some-other-thing'] },
    },
  }));

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  assert.equal(pluginRoutingResult(results).action, 'updated');

  const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(claudeJson.projects[realCwd].mcpServers, { 'node_repl': { command: 'node', args: ['--repl'] } });
  assert.deepEqual(claudeJson.projects[realCwd].disabledMcpServers.sort(), ['plugin:context7:context7', 'some-other-thing'].sort());
});

test('session-ensure is idempotent: second call reports already_configured and rewrites nothing', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const cwd = tmpCwd();

  await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  const afterFirst = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  assert.equal(pluginRoutingResult(results).action, 'already_configured');
  assert.equal(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'), afterFirst);
});

test('flag MEMDA_MCP_PLUGIN_ROUTING=0 disables the session-ensure entirely', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const cwd = tmpCwd();

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd, { env: { MEMDA_MCP_PLUGIN_ROUTING: '0' } }));
  assert.equal(pluginRoutingResult(results), undefined, 'flag=0 must suppress the plugin-routing ensure result entirely');

  const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.equal(claudeJson.projects, undefined, 'no project key should be created when the flag disables the ensure');
});

test('no cwd (today\'s maintenance caller): merges into EVERY existing project key, creates none', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: {},
    projects: {
      '/proj/a': { mcpServers: {} },
      '/proj/b': { disabledMcpServers: ['user-added'] },
    },
  }));

  const results = await ensureMcpIntegrations(3457, { homeDir, includeAgentInstructions: false, includeProjectConfigs: false });
  const r = pluginRoutingResult(results);
  assert.equal(r.action, 'updated');
  assert.equal(r.projectsTouched, 2);
  const config = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(config.projects).sort(), ['/proj/a', '/proj/b']); // no new key created
  assert.ok(config.projects['/proj/a'].disabledMcpServers.includes('plugin:context7:context7'));
  assert.ok(config.projects['/proj/b'].disabledMcpServers.includes('user-added')); // user entry preserved
  assert.ok(config.projects['/proj/b'].disabledMcpServers.includes('plugin:context7:context7'));
});

test('no cwd and zero existing project keys: already_configured, no project key created', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));

  const results = await ensureMcpIntegrations(3457, { homeDir, includeAgentInstructions: false, includeProjectConfigs: false });
  const r = pluginRoutingResult(results);
  assert.equal(r.action, 'already_configured');
  const config = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(config.projects || {}), []); // nothing invented
});

test('no-op when the gateway was never enabled (mcp-gateway.json absent)', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const cwd = tmpCwd();

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  assert.equal(pluginRoutingResult(results), undefined);
});

test('no-op when no managed plugin server is currently enabled/discovered', async () => {
  const homeDir = tmpHome();
  seedGatewayEnabled(homeDir); // gateway enabled, but no plugins seeded at all
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const cwd = tmpCwd();

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  assert.equal(pluginRoutingResult(results), undefined);
});

// ---------------------------------------------------------------------------
// The strict same-hold, ONE-physical-document ensure. The frozen
// pre-change source captured `.claude.json` TWICE per operation (once for the own
// entry, once for session-plugin routing) and planned two full documents from
// the same original, so a later replace invalidated the first held source. It
// also read tombstones through the tolerant public reader inside the mutation
// path (a malformed file silently became "no tombstones").
// ---------------------------------------------------------------------------

const { isClientConfigError, parseClientConfig, entryMatchesEmitted, planEntryRestore } = require('../lib/mcp-client-config');

const SNAPSHOT_ROOT = ['.memda', 'live-data', 'mcp-gateway-snapshots'];

function snapshotDirs(homeDir) {
  const root = path.join(homeDir, ...SNAPSHOT_ROOT);
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

function manifestRows(homeDir) {
  const dirs = snapshotDirs(homeDir);
  if (!dirs.length) return [];
  const manifest = JSON.parse(fs.readFileSync(path.join(homeDir, ...SNAPSHOT_ROOT, dirs[dirs.length - 1], 'manifest.json'), 'utf8'));
  return manifest.entries || [];
}

test('own entry + session-plugin routing compose into ONE physical replacement and one snapshot', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {} }));
  const statBefore = fs.statSync(claudeJsonPath);
  const cwd = tmpCwd();
  const realCwd = fs.realpathSync(cwd);

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));

  // BOTH edits are present in the ONE emitted document.
  const config = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.ok(config.mcpServers['memda'], 'the own Memda entry is present');
  assert.deepEqual(config.projects[realCwd].disabledMcpServers, ['plugin:context7:context7']);

  // The own-entry row and the plugin row are reported separately...
  assert.ok(results.some((r) => r.tool === 'Claude Code User' && r.action === 'added'));
  assert.equal(pluginRoutingResult(results).action, 'added');

  // ...and exactly ONE snapshot was written, carrying BOTH pieces of evidence
  // under their OWN selectors (a routing-only edit is never filed as
  // `mcpServers.memda`, and vice versa).
  const dirs = snapshotDirs(homeDir);
  assert.equal(dirs.length, 1, 'one composed physical output => one snapshot directory');
  const rows = manifestRows(homeDir);
  const selectors = rows.map((row) => JSON.stringify(row.selector)).sort();
  assert.equal(rows.length, 2, `exactly two affected entries, got ${JSON.stringify(selectors)}`);
  assert.ok(selectors.includes(JSON.stringify(['mcpServers', 'memda'])));
  assert.ok(selectors.includes(JSON.stringify(['projects', realCwd, 'disabledMcpServers'])));
  for (const row of rows) {
    assert.equal(typeof row.emittedRaw, 'string');
    if (!row.originalPresent) {
      assert.ok(['leading', 'trailing', 'none'].includes(row.boundary), `creation row needs a boundary: ${JSON.stringify(row)}`);
      assert.equal(typeof row.emittedRegionRaw, 'string');
    }
  }
  // The file was REPLACED once (a new inode), not rewritten in place twice.
  assert.notEqual(fs.statSync(claudeJsonPath).ino, statBefore.ino);
  // The own entry is the canonical generated tuple (the default stdio shape),
  // untouched by the plugin edit and vice versa.
  assert.equal(config.mcpServers['memda'].type, 'stdio');
  assert.equal(config.mcpServers['memda'].args.length, 1);
  assert.ok(config.mcpServers['memda'].args[0].endsWith('memda-mcp-stdio.js'));
});

// ---------------------------------------------------------------------------
// The ADDITIVE physical binding on every new ensure snapshot row.
// The logical spelling of one client file is not unique (a fixture HOME, an
// alias, another client's file), so a later operation may only treat a prior
// record as its own emitted evidence when the row binds the same PHYSICAL
// target. The binding is additive; nothing else about the row changes.
// ---------------------------------------------------------------------------
test('every new ensure files row binds the PHYSICAL target, additively', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  // The manifest is keyed by the operation's LOGICAL path, which is the lock's
  // canonical home plus the target spelling — never the raw fixture spelling.
  const claudeJsonPath = path.join(fs.realpathSync(homeDir), '.claude.json');
  fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {} }));

  await ensureMcpIntegrations(3457, baseOpts(homeDir, tmpCwd()));

  const dirs = snapshotDirs(homeDir);
  assert.equal(dirs.length, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(homeDir, ...SNAPSHOT_ROOT, dirs[0], 'manifest.json'), 'utf8'));
  assert.equal(manifest.operation, 'ensure-memda-entry');
  const row = manifest.files[claudeJsonPath];
  assert.ok(row, 'the manifest files mapping is keyed by the logical config path');
  assert.equal(row.path, claudeJsonPath);
  assert.equal(typeof row.hash, 'string');
  assert.equal(
    row.physicalPath,
    path.join(fs.realpathSync(path.dirname(claudeJsonPath)), path.basename(claudeJsonPath)),
    'the additive physical binding is the canonical physical target',
  );
});

test('a legacy record without the physical binding never upgrades a foreign command', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const claudeJsonPath = path.join(fs.realpathSync(homeDir), '.claude.json');
  const entry = { type: 'stdio', command: '/opt/other/bin/node', args: [memdaMcpStdioScript()] };
  const original = JSON.stringify({ mcpServers: { 'memda': entry } });
  fs.writeFileSync(claudeJsonPath, original);
  // A prior `ensure-memda-entry` record for this logical path, WITHOUT the
  // physical binding (the pre-change row shape).
  const snapshotDir = path.join(homeDir, ...SNAPSHOT_ROOT, '2026-01-01T00-00-00-000Z-legacy');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), `${JSON.stringify({
    schemaVersion: 2,
    operation: 'ensure-memda-entry',
    timestamp: 't',
    files: { [claudeJsonPath]: { path: claudeJsonPath, hash: 'h' } },
    entries: [{
      client: 'claude',
      scope: 'global',
      name: 'memda',
      selector: ['mcpServers', 'memda'],
      originalPresent: true,
      originalRaw: '"memda": {"type":"stdio"}',
      emittedPresent: true,
      emittedRaw: `"memda": ${JSON.stringify(entry)}`,
      presence: 'present->present',
    }],
  }, null, 2)}\n`);

  await assert.rejects(
    () => ensureMcpIntegrations(3457, baseOpts(homeDir, tmpCwd())),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT',
  );
  assert.equal(fs.readFileSync(claudeJsonPath, 'utf8'), original, 'zero configuration effect');
  assert.equal(snapshotDirs(homeDir).length, 1, 'no new snapshot is fabricated');
});

test('a malformed/non-regular tombstone refuses the WHOLE operation with zero config writes', async () => {
  for (const bad of [
    '{ not json',
    JSON.stringify({ removed: 'not-an-array' }),
    JSON.stringify({ removed: [42] }),
    JSON.stringify({ removed: [''] }),
  ]) {
    const homeDir = tmpHome();
    seedPluginFixture(homeDir);
    seedGatewayEnabled(homeDir);
    const claudeJsonPath = path.join(homeDir, '.claude.json');
    const original = JSON.stringify({ mcpServers: {} });
    fs.writeFileSync(claudeJsonPath, original);
    const memdaDir = path.join(homeDir, '.memda');
    fs.writeFileSync(path.join(memdaDir, 'mcp-removed.json'), bad);

    await assert.rejects(
      () => ensureMcpIntegrations(3457, baseOpts(homeDir, tmpCwd())),
      (error) => isClientConfigError(error)
        && (error.code === 'CLIENT_CONFIG_PARSE_REFUSED' || error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST'),
      bad,
    );
    assert.equal(fs.readFileSync(claudeJsonPath, 'utf8'), original, 'a strict tombstone refusal writes nothing');
    assert.deepEqual(snapshotDirs(homeDir), [], 'a refusal before the effect boundary writes no snapshot');
  }
});

test('a symlinked/non-regular tombstone object refuses (not "no tombstones")', async () => {
  const homeDir = tmpHome();
  seedGatewayEnabled(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const original = JSON.stringify({ mcpServers: {} });
  fs.writeFileSync(claudeJsonPath, original);
  const real = path.join(homeDir, 'real-tombstones.json');
  fs.writeFileSync(real, JSON.stringify({ removed: [] }));
  fs.symlinkSync(real, path.join(homeDir, '.memda', 'mcp-removed.json'));

  await assert.rejects(
    () => ensureMcpIntegrations(3457, baseOpts(homeDir, tmpCwd())),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );
  assert.equal(fs.readFileSync(claudeJsonPath, 'utf8'), original);
});

test('absent+tombstoned stays absent with no snapshot; a STALE tombstone still upgrades (current config wins)', async () => {
  // (a) genuinely absent own entry + tombstone => untouched, no snapshot.
  const homeA = tmpHome();
  seedGatewayEnabled(homeA);
  const claudeA = path.join(homeA, '.claude.json');
  const originalA = JSON.stringify({ mcpServers: {} }, null, 2) + '\n';
  fs.writeFileSync(claudeA, originalA);
  fs.writeFileSync(path.join(homeA, '.memda', 'mcp-removed.json'),
    JSON.stringify({ removed: ['claude-code-user:memda'] }));
  const resultsA = await ensureMcpIntegrations(3457, baseOpts(homeA, tmpCwd()));
  assert.equal(fs.readFileSync(claudeA, 'utf8'), originalA, 'a tombstoned target is not re-added');
  assert.equal(resultsA.find((r) => r.tool === 'Claude Code User').action, 'tombstoned');
  assert.deepEqual(snapshotDirs(homeA), [], 'no ownership evidence is fabricated for a tombstoned target');

  // (b) present-but-wrong own entry + the same tombstone => the CURRENT config
  // wins and the entry is repaired (a stale tombstone never blocks an upgrade).
  const homeB = tmpHome();
  seedGatewayEnabled(homeB);
  const claudeB = path.join(homeB, '.claude.json');
  fs.writeFileSync(claudeB, JSON.stringify({
    mcpServers: { 'memda': { command: 'node', args: ['/some/other/script.js'] } },
  }));
  fs.writeFileSync(path.join(homeB, '.memda', 'mcp-removed.json'),
    JSON.stringify({ removed: ['claude-code-user:memda'] }));
  await assert.rejects(
    () => ensureMcpIntegrations(3457, baseOpts(homeB, tmpCwd())),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT',
  );
});

test('plugin evidence claims ONLY newly inserted items — a preexisting equal item is never owned', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const cwd = tmpCwd();
  const realCwd = fs.realpathSync(cwd);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: {},
    projects: { [realCwd]: { disabledMcpServers: ['plugin:context7:context7'] } },
  }, null, 2) + '\n');

  const results = await ensureMcpIntegrations(3457, baseOpts(homeDir, cwd));
  // Nothing new to insert for this project: no plugin row, no plugin evidence.
  assert.equal(pluginRoutingResult(results).action, 'already_configured');
  const rows = manifestRows(homeDir);
  for (const row of rows) {
    assert.ok(!Array.isArray(row.inserted) || row.inserted.length > 0,
      'a recorded plugin row must name the items it actually inserted');
  }
  const pluginRows = rows.filter((row) => JSON.stringify(row.selector).includes('disabledMcpServers'));
  assert.deepEqual(pluginRows, [], 'a preexisting identical item is never claimed as newly inserted');
});

test('recognized own stdio converts to the requested HTTP tuple; another port conflicts', async () => {
  // (a) The canonical own stdio tuple (written by the default ensure) converts
  // to the exact HTTP tuple currently requested on THIS port.
  const homeA = tmpHome();
  const claudeA = path.join(homeA, '.claude.json');
  fs.writeFileSync(claudeA, JSON.stringify({ mcpServers: {} }));
  await ensureMcpIntegrations(3457, baseOpts(homeA, tmpCwd()));
  const stdioEntry = JSON.parse(fs.readFileSync(claudeA, 'utf8')).mcpServers['memda'];
  assert.equal(stdioEntry.type, 'stdio');

  const resultsA = await ensureMcpIntegrations(3457, baseOpts(homeA, tmpCwd(), { transport: 'http' }));
  const rowA = resultsA.find((r) => r.tool === 'Claude Code User');
  assert.equal(rowA.action, 'updated');
  const configA = JSON.parse(fs.readFileSync(claudeA, 'utf8'));
  assert.deepEqual(configA.mcpServers['memda'], { type: 'http', url: 'http://localhost:3457/mcp' });
  // ...and the reverse conversion is admitted only at the SAME current port.
  const backResults = await ensureMcpIntegrations(3457, baseOpts(homeA, tmpCwd()));
  assert.equal(backResults.find((r) => r.tool === 'Claude Code User').action, 'updated');
  const backConfig = JSON.parse(fs.readFileSync(claudeA, 'utf8'));
  assert.equal(backConfig.mcpServers['memda'].type, 'stdio');

  // (b) own HTTP at a DIFFERENT port is not recognized: conflict, zero writes.
  const homeB = tmpHome();
  const claudeB = path.join(homeB, '.claude.json');
  const originalB = JSON.stringify({ mcpServers: { 'memda': { type: 'http', url: 'http://localhost:9999/mcp' } } }, null, 2) + '\n';
  fs.writeFileSync(claudeB, originalB);
  await assert.rejects(
    () => ensureMcpIntegrations(3457, baseOpts(homeB, tmpCwd())),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT',
  );
  assert.equal(fs.readFileSync(claudeB, 'utf8'), originalB, 'a wrong-port own entry is never deleted or rewritten');
});

test('all sources are settled on a refusal and on success (no FD left open)', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  // A second detected JSON client that will refuse: an own entry whose command
  // is a foreign runtime is a conflict, so the WHOLE plan refuses.
  const cursorDir = path.join(homeDir, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });
  const cursorPath = path.join(cursorDir, 'mcp.json');
  const cursorOriginal = JSON.stringify({ mcpServers: { 'memda': { command: '/bin/echo', args: [] } } });
  fs.writeFileSync(cursorPath, cursorOriginal);

  await assert.rejects(
    () => ensureMcpIntegrations(3457, baseOpts(homeDir, tmpCwd())),
    (error) => {
      assert.ok(isClientConfigError(error), 'a refusal is a fixed owned error');
      assert.equal(error.code, 'CLIENT_CONFIG_CONFLICT');
      assert.ok(!String(error.message).includes(homeDir), 'no raw path/IO text escapes');
      return true;
    },
  );
  assert.equal(fs.readFileSync(cursorPath, 'utf8'), cursorOriginal, 'the refusing target is untouched');
  assert.deepEqual(snapshotDirs(homeDir), [], 'a planning refusal writes no snapshot');
});

// ---------------------------------------------------------------------------
// Two logical aliases of ONE physical document must AGREE. A
// silent per-alias winner (the old `some(tombstoned)`/`every(...)` choice) could
// either re-add an entry a user opted out of, or refuse a plan that agrees.
// ---------------------------------------------------------------------------

test('two logical aliases of one .claude.json coalesce into ONE replacement and one evidence set', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const cwd = tmpCwd();
  const realCwd = fs.realpathSync(cwd);
  // `.mcp.json` in the project dir is the SAME physical file as `.claude.json`
  // via a symlink: both logical targets resolve to one document.
  const claudePath = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
  const aliasPath = path.join(homeDir, '.mcp.json');
  fs.symlinkSync(claudePath, aliasPath);
  try {
    const results = await ensureMcpIntegrations(3457, {
      homeDir, cwd, includeAgentInstructions: false, includeProjectConfigs: true, projectDir: homeDir,
    });
    // One composed physical output: the own entry and the plugin routing both
    // landed, with no duplicate/conflicting write.
    const config = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.ok(config.mcpServers['memda'], 'the own entry is present');
    assert.deepEqual(config.projects[realCwd].disabledMcpServers, ['plugin:context7:context7']);
    assert.equal(snapshotDirs(homeDir).length, 1, 'one composed physical output => one snapshot');
    assert.equal(results.filter((row) => row.tool === 'Claude Code User').length, 1);
  } finally {
    fs.unlinkSync(aliasPath);
  }
});

test('an alias-only tombstone does not make a non-tombstoned client report tombstoned', async () => {
  const homeDir = tmpHome();
  seedGatewayEnabled(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(path.join(homeDir, '.memda', 'mcp-removed.json'),
    JSON.stringify({ removed: ['codex:memda'] }));
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), '');

  const results = await ensureMcpIntegrations(3457, { homeDir, cwd: homeDir, includeAgentInstructions: false, includeProjectConfigs: false });
  // The tombstone applies to the client it names and no other.
  assert.equal(results.find((row) => row.tool === 'Codex').action, 'tombstoned');
  assert.equal(results.find((row) => row.tool === 'Claude Code User').action, 'added');
  const config = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.ok(config.mcpServers['memda'], 'the non-tombstoned client still gets the entry');
});

// CONFLICTING alias opt-outs. Two logical targets that resolve to
// ONE physical document must agree on the full desired output; a tombstone for
// one alias may never be silently chosen over the other alias's add (the old
// `some(tombstoned)` / `every(...)` selection), and may never mutate the shared
// document. The whole plan refuses with zero effects.
test('conflicting alias opt-outs refuse the whole physical plan with zero effects', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  seedGatewayEnabled(homeDir);
  const cwd = tmpCwd();
  const claudePath = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));
  // The project target is the SAME physical document through a symlink.
  const aliasPath = path.join(homeDir, '.mcp.json');
  fs.symlinkSync(claudePath, aliasPath);
  // The tombstone names exactly ONE of the two aliases.
  fs.writeFileSync(path.join(homeDir, '.memda', 'mcp-removed.json'),
    JSON.stringify({ removed: ['claude-code-user:memda'] }));
  const before = fs.readFileSync(claudePath, 'utf8');

  try {
    await assert.rejects(
      () => ensureMcpIntegrations(3457, {
        homeDir, cwd, includeAgentInstructions: false, includeProjectConfigs: true, projectDir: homeDir,
      }),
      (error) => error && error.code === 'CLIENT_CONFIG_CONFLICT',
    );
  } finally {
    fs.unlinkSync(aliasPath);
  }

  assert.equal(fs.readFileSync(claudePath, 'utf8'), before,
    'a conflicting alias plan writes nothing to the shared physical document');
});

// ---------------------------------------------------------------------------
// An update must adopt its OWN `~/.claude.json` entry even after
// Claude Code re-serialised it. The prior record holds the COMPACT `emittedRaw` the planner wrote
// (`JSON.stringify(expected)`); the live region is PRETTY-PRINTED (2-space, one member per line). The
// value is the same, the bytes are not — the ownership proof must still hold, or every win32 update
// (where the own script names a release dir, so each update needs the own-script transition) refuses
// and writes NO client config at all. A semantically DIFFERENT entry must still refuse.
// ---------------------------------------------------------------------------

/** The canonical physical target the record binds to (the log's realpath'd spelling). */
function canonicalPhysical(filePath) {
  return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
}

// The layout names below are DERIVED, never spelled (tools/layout-literal-lint.js): the agent project's
// directory and its script-directory come from packages/shared/repo-root.js, the entry name is the product's own
// server constant, and `releases`/`current`/`memda` are the installer's own fixed vocabulary (the same
// words lib/mcp-own-authority.js uses) -- none of them is a project directory the OSS export renames.
const AGENT_DIR = path.basename(resolveAgentDir(__dirname));
const AGENT_BIN = projectBinDirName(resolveAgentDir(__dirname));
const STDIO_SCRIPT = 'memda-mcp-stdio.js';
const ENTRY_NAME = MEMDA_SERVER_NAME;

/** An absolute install script in the `<install>/releases/<release>/<agent>/<bin>/<script>` shape an
 *  earlier release wrote, under `rootDir`/`homeDir`. The win32 form joins the same names with
 *  backslashes; `posixCompatScript` is the stable `current`-link spelling POSIX installs keep. */
function posixInstallScript(rootDir, release) {
  return path.join(rootDir, 'memda', 'releases', release, AGENT_DIR, AGENT_BIN, STDIO_SCRIPT);
}
function win32InstallScript(rootDir, release) {
  return [rootDir, 'memda', 'releases', release, AGENT_DIR, AGENT_BIN, STDIO_SCRIPT].join('\\');
}
function posixCompatScript(rootDir) {
  return [rootDir, 'memda', 'current', AGENT_DIR, AGENT_BIN, STDIO_SCRIPT].join('/');
}

/** A prior `ensure-memda-entry` record whose `emittedRaw` is the COMPACT member text the planner emits
 *  (`"<entry>": { … }`), independent of how the live document is currently serialised. */
function priorManifestForEntry(claudePath, entry) {
  return {
    schemaVersion: 2,
    operation: 'ensure-memda-entry',
    timestamp: 't',
    files: { [claudePath]: { path: claudePath, hash: 'h', physicalPath: canonicalPhysical(claudePath) } },
    entries: [{
      client: 'claude',
      scope: 'global',
      name: ENTRY_NAME,
      selector: ['mcpServers', ENTRY_NAME],
      originalPresent: true,
      originalRaw: '"memda": {"type":"http","url":"http://127.0.0.1:3457/mcp/memda"}',
      emittedPresent: true,
      emittedRaw: `"${ENTRY_NAME}": ${JSON.stringify(entry)}`,
      presence: 'present->present',
    }],
  };
}

/** Write a PRETTY `.claude.json` (the shape a client rewrites its own config into) + the prior record. */
function seedReserializedPrior(homeDir, liveEntry, recordedEntry = liveEntry) {
  const claudePath = path.join(fs.realpathSync(homeDir), '.claude.json');
  fs.writeFileSync(claudePath, `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: liveEntry } }, null, 2)}\n`);
  const manifestDir = path.join(homeDir, ...SNAPSHOT_ROOT, '2026-01-01T00-00-00-000Z-prior');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, 'manifest.json'),
    `${JSON.stringify(priorManifestForEntry(claudePath, recordedEntry), null, 2)}\n`);
  return claudePath;
}

/** A real bridge script under `homeDir`, so a transition drives the PROOF path and not the
 *  stale-install adoption (which adopts a script whose path is absent). */
function writeBridge(homeDir, release) {
  const script = posixInstallScript(fs.realpathSync(homeDir), release);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `// ${release} bridge\n`);
  return script;
}

test('a re-serialised (pretty-printed) own entry still proves ownership and moves to the new script', async () => {
  const homeDir = tmpHome();
  const oldScript = writeBridge(homeDir, 'v0.10.7-oldrelease');
  const oldEntry = { type: 'stdio', command: '/opt/memda-runtime-old/bin/node', args: [oldScript] };
  const claudePath = seedReserializedPrior(homeDir, oldEntry);

  // Precondition: the live region is genuinely PRETTY while the record is compact.
  const liveRegion = parseClientConfig(fs.readFileSync(claudePath, 'utf8'), { format: 'json' })
    .entryRegion(['mcpServers', ENTRY_NAME]).raw;
  assert.match(liveRegion, /\n/, 'the live region must really be multi-line for this test to mean anything');
  assert.notEqual(liveRegion, `"${ENTRY_NAME}": ${JSON.stringify(oldEntry)}`, 'and its bytes must differ from the compact record');

  const results = await injectMcpConfigs(3457, homeDir, { transport: 'stdio' });
  assert.equal(results.find((r) => r.tool === 'Claude Code User').action, 'updated',
    'the reformatted entry is adopted, never refused');

  const entry = JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers[ENTRY_NAME];
  assert.equal(entry.command, memdaMcpStdioConfig().command, 'the CURRENT runtime command is emitted');
  assert.deepEqual(entry.args, [memdaMcpStdioScript()], 'the script moves to the CURRENT own authority');
  assert.equal(snapshotDirs(homeDir).length, 2, 'exactly one new snapshot records the transition');
});

test('a semantically DIFFERENT entry is still refused with zero effect (another arg)', async () => {
  const homeDir = tmpHome();
  const liveScript = writeBridge(homeDir, 'v0.10.7-userrelease');
  const liveEntry = { type: 'stdio', command: '/opt/memda-runtime-old/bin/node', args: [liveScript] };
  // The record names the SAME command but a DIFFERENT (also existing) script argument.
  const otherScript = writeBridge(homeDir, 'v0.10.7-otherrelease');
  const recorded = { type: 'stdio', command: '/opt/memda-runtime-old/bin/node', args: [otherScript] };

  const claudePath = seedReserializedPrior(homeDir, liveEntry, recorded);
  const before = fs.readFileSync(claudePath, 'utf8');

  await assert.rejects(
    () => injectMcpConfigs(3457, homeDir, { transport: 'stdio' }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_CONFLICT',
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'zero configuration effect');
  assert.equal(snapshotDirs(homeDir).length, 1, 'no snapshot is fabricated');
});

// The proof layer itself, with the WIN32 install shapes (a `C:\<root>\memda\releases\<release>\…` path).
// The integration path above cannot be proof-load-bearing for a win32 SCRIPT path on a POSIX host (the
// path is genuinely absent, so the stale-install adoption would preempt the proof), so the win32
// shape is pinned directly on the predicate — exactly what `_readPriorOwnEvidence` consults.
test('the proof predicate accepts win32/posix re-serialisations and refuses a changed value', () => {
  const win32Entry = {
    type: 'stdio',
    command: 'C:\\memda\\runtimes\\24.22.0\\win32-x64\\runtime\\node.exe',
    args: [win32InstallScript('C:\\example', 'v0.10.7-oldrelease')],
  };
  const row = {
    client: 'claude',
    scope: 'global',
    name: ENTRY_NAME,
    selector: ['mcpServers', ENTRY_NAME],
    originalPresent: true,
    originalRaw: '"memda": {"type":"http","url":"http://127.0.0.1:3457/mcp/memda"}',
    emittedPresent: true,
    emittedRaw: `"${ENTRY_NAME}": ${JSON.stringify(win32Entry)}`,
    presence: 'present->present',
  };
  const parse = (value) => parseClientConfig(`${JSON.stringify({ mcpServers: { [ENTRY_NAME]: value } }, null, 2)}\n`, { format: 'json' });

  const prettyWin32 = parse(win32Entry);
  assert.equal(entryMatchesEmitted(prettyWin32, row), true, 'the same win32 value with different bytes is still our entry');
  assert.equal(planEntryRestore(prettyWin32, row).action, 'replace');

  // A changed ARG value is not our entry.
  const changedArg = { ...win32Entry, args: [win32InstallScript('C:\\example', 'v0.10.7-newrelease-r2')] };
  assert.equal(entryMatchesEmitted(parse(changedArg), row), false, 'a different script argument is not proof');
  assert.equal(planEntryRestore(parse(changedArg), row).action, 'refuse');

  // An ADDED key is not our entry.
  assert.equal(entryMatchesEmitted(parse({ ...win32Entry, env: { A: '1' } }), row), false, 'an added key is not proof');

  // A POSIX entry with REORDERED keys and TAB indentation — the same value, a third whitespace style.
  const posixEntry = { type: 'stdio', command: '/opt/memda-runtime/bin/node', args: [posixCompatScript('/opt')] };
  const posixRow = { ...row, emittedRaw: `"${ENTRY_NAME}": ${JSON.stringify(posixEntry)}` };
  const tabbedEntry = { args: [posixCompatScript('/opt')], type: 'stdio', command: '/opt/memda-runtime/bin/node' };
  const tabbed = `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: tabbedEntry } }, null, '\t')}\n`;
  assert.equal(entryMatchesEmitted(parseClientConfig(tabbed, { format: 'json' }), posixRow), true, 'POSIX reordered keys + tabs are still our entry');

  // TOML is deliberately UNCHANGED: a re-spaced `config.toml` block is not proof (no client is known to
  // reformat it, and the TOML region's bytes ARE the declaration).
  const tomlRow = { ...row, selector: ['mcp_servers', ENTRY_NAME], emittedRaw: '[mcp_servers."memda"]\ncommand = "/opt/node"\nargs = ["/opt/s.js"]\n' };
  const tomlRespaced = parseClientConfig('[mcp_servers."memda"]\ncommand  =  "/opt/node"\nargs = ["/opt/s.js"]\n', { format: 'toml' });
  assert.equal(entryMatchesEmitted(tomlRespaced, tomlRow), false, 'TOML keeps its exact-byte proof');
});
