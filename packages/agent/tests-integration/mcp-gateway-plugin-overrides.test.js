'use strict';
// applyPluginOverrides()/revertPluginOverrides() — the
// disable+shadow write path for plugin-bundled MCP servers. Every test
// operates on a fixture HOME (fs.mkdtemp) built as a COPY of a
// real-shaped ~/.claude.json — the real one is NEVER read or written.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MANAGED_SERVERS,
  applyPluginOverrides,
  revertPluginOverrides,
  discoverPluginProvidedServers,
  enableGateway,
  disableGateway,
} = require('../lib/mcp-gateway-migrate');

// Point the client-config lock at a fixture dir for this whole suite —
// the real ~/.memda/locks must never be touched by a test run. Set once
// (before) / restored once (after), never at module top level.
let prevLocksDir;
let locksDir;
before(() => {
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-overrides-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});
after(() => {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  try { fs.rmSync(locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-plugin-overrides-'));
}

function seedPluginFixture(homeDir) {
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'context7@claude-plugins-official': true, 'playwright@claude-plugins-official': true } })
  );
  const cacheDir = path.join(claudeDir, 'plugins', 'cache', 'claude-plugins-official');
  const context7Path = path.join(cacheDir, 'context7', 'v1');
  const playwrightPath = path.join(cacheDir, 'playwright', 'v1');
  fs.mkdirSync(context7Path, { recursive: true });
  fs.mkdirSync(playwrightPath, { recursive: true });
  fs.writeFileSync(path.join(context7Path, '.mcp.json'), JSON.stringify({ context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } }));
  fs.writeFileSync(path.join(playwrightPath, '.mcp.json'), JSON.stringify({ playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] } }));
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'context7@claude-plugins-official': [{ scope: 'user', installPath: context7Path }],
        'playwright@claude-plugins-official': [{ scope: 'user', installPath: playwrightPath }],
      },
    })
  );
}

// A COPY of a realistically-shaped ~/.claude.json — same bar as the
// reversibility test (mcp-gateway-migrate.test.js): real-looking
// untouched neighbors (memda, sendgrid), a project that ALREADY disables an
// unrelated server (user-added value that must survive revert), and a
// project with no mcpServers/disabledMcpServers at all.
function writeClaudeJsonFixture(homeDir) {
  const claudeJson = {
    mcpServers: {
      'memda': { type: 'http', url: 'http://localhost:3457/mcp' },
      sendgrid: { type: 'http', url: 'https://sendgrid.example/mcp' },
    },
    projects: {
      '/Users/example-tester/src/project': {
        mcpServers: { 'node_repl': { command: 'node', args: ['--repl'] } },
        disabledMcpServers: ['some-other-thing'],
      },
      '/Users/example-tester/ws/other': {},
    },
  };
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify(claudeJson, null, 2) + '\n');
  return claudeJson;
}

test('apply writes both halves — user-scope http entries + realpath-keyed disabledMcpServers', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  writeClaudeJsonFixture(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');

  const result = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.equal(result.snapshots.length, 1);
  assert.equal(result.skipped.length, 0);

  const after1 = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.deepEqual(after1.mcpServers.context7, { type: 'http', url: 'http://127.0.0.1:3458/mcp/context7' });
  assert.deepEqual(after1.mcpServers.playwright, { type: 'http', url: 'http://127.0.0.1:3458/mcp/playwright' });
  // Untouched entries stay untouched.
  assert.deepEqual(after1.mcpServers['memda'], { type: 'http', url: 'http://localhost:3457/mcp' });
  assert.deepEqual(after1.mcpServers.sendgrid, { type: 'http', url: 'https://sendgrid.example/mcp' });

  // (b): EVERY existing project key gets the qualified names merged in.
  assert.deepEqual(
    after1.projects['/Users/example-tester/src/project'].disabledMcpServers.sort(),
    ['plugin:context7:context7', 'plugin:playwright:playwright', 'some-other-thing'].sort()
  );
  assert.deepEqual(after1.projects['/Users/example-tester/src/project'].mcpServers, { 'node_repl': { command: 'node', args: ['--repl'] } });
  assert.deepEqual(
    after1.projects['/Users/example-tester/ws/other'].disabledMcpServers.sort(),
    ['plugin:context7:context7', 'plugin:playwright:playwright'].sort()
  );

  // Still valid JSON, obviously — every assertion above already required it.
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')));
});

test('dedupe on re-apply — idempotent, no duplicate qualifiedNames, no new snapshot/write', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  writeClaudeJsonFixture(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');

  const first = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.ok(first.snapshots.length >= 1);
  const afterFirst = fs.readFileSync(claudeJsonPath, 'utf8');

  const second = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.snapshots, []);
  const afterSecond = fs.readFileSync(claudeJsonPath, 'utf8');
  assert.equal(afterSecond, afterFirst, 're-apply must not rewrite an already-correct file');

  const parsed = JSON.parse(afterSecond);
  const list = parsed.projects['/Users/example-tester/src/project'].disabledMcpServers;
  const countOf = (v) => list.filter((x) => x === v).length;
  assert.equal(countOf('plugin:context7:context7'), 1);
  assert.equal(countOf('plugin:playwright:playwright'), 1);
});

test('dryRun plans writes without touching disk', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  writeClaudeJsonFixture(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const before1 = fs.readFileSync(claudeJsonPath, 'utf8');

  const result = await applyPluginOverrides({ homeDir, port: 3458, dryRun: true });
  assert.ok(result.written.length > 0);
  assert.deepEqual(result.snapshots, []);

  const after1 = fs.readFileSync(claudeJsonPath, 'utf8');
  assert.equal(after1, before1, 'dryRun must never touch disk');

  const snapshotRoot = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-plugin-snapshots');
  assert.equal(fs.existsSync(snapshotRoot), false, 'dryRun must not write a snapshot either');
});

// Byte-identical restore on a COPY of the real configs — same bar as
// the reversibility gate for the legacy stdio migration.
test('revert restores BYTE-IDENTICAL content vs the pre-apply copy; user-added disabledMcpServers entries survive', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  writeClaudeJsonFixture(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const before1 = fs.readFileSync(claudeJsonPath, 'utf8');

  await applyPluginOverrides({ homeDir, port: 3458 });
  const afterApply = fs.readFileSync(claudeJsonPath, 'utf8');
  assert.notEqual(afterApply, before1);

  const revertResult = await revertPluginOverrides({ homeDir });
  assert.equal(revertResult.ok, true);
  assert.ok(revertResult.reverted > 0);

  const afterRevert = fs.readFileSync(claudeJsonPath, 'utf8');
  assert.equal(afterRevert, before1, '.claude.json must be byte-identical to the pre-apply copy after revert');

  // Falsifiability check: revert on an unrelated fixture that never had
  // anything applied must be a true no-op (reverted: 0), proving the
  // byte-identity assertion above is not vacuous.
  const untouchedHome = tmpHome();
  writeClaudeJsonFixture(untouchedHome);
  const untouchedBefore = fs.readFileSync(path.join(untouchedHome, '.claude.json'), 'utf8');
  const untouchedRevert = await revertPluginOverrides({ homeDir: untouchedHome });
  assert.equal(untouchedRevert.reverted, 0);
  assert.equal(fs.readFileSync(path.join(untouchedHome, '.claude.json'), 'utf8'), untouchedBefore);
});

test('revert leaves user-added disabledMcpServers entries and unrelated project keys alone', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  writeClaudeJsonFixture(homeDir);
  const claudeJsonPath = path.join(homeDir, '.claude.json');

  await applyPluginOverrides({ homeDir, port: 3458 });
  await revertPluginOverrides({ homeDir });

  const after1 = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.deepEqual(after1.projects['/Users/example-tester/src/project'].disabledMcpServers, ['some-other-thing']);
  assert.deepEqual(after1.projects['/Users/example-tester/ws/other'], {});
});

test('revert never creates a NEW project key (applyPluginOverrides never does either)', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  const claudeJson = {
    mcpServers: {},
    projects: {
      '/only/existing/project': {},
    },
  };
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify(claudeJson, null, 2) + '\n');

  await applyPluginOverrides({ homeDir, port: 3458 });
  const after1 = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(after1.projects), ['/only/existing/project']);
});

// `memda-mcp-gateway disable` (disableGateway()) is the single
// rollback action for BOTH the legacy stdio migration AND these plugin
// overrides.
test('disableGateway() reverts both the legacy stdio migration AND the plugin overrides in one call', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);

  // Fixture also has a genuinely-managed LEGACY stdio entry
  // (codebase-memory-mcp) so enableGateway() has something real to migrate,
  // proving the two mechanisms don't step on each other's restore.
  //
  // The tuple is written in the ADMITTED third-party migration
  // subset — a literal absolute command PLUS an explicit literal absolute cwd.
  // A PATH command (`npx`) or an omitted cwd is a typed refusal with zero
  // effects, proved separately in mcp-gateway-migrate.test.js, so it
  // cannot be the healthy baseline for the composed enable+plugin revert here.
  const claudeJson = {
    mcpServers: {
      'memda': { type: 'http', url: 'http://localhost:3457/mcp' },
      'codebase-memory-mcp': {
        command: '/usr/local/bin/codebase-memory-mcp',
        args: [],
        cwd: '/opt/mcp-fixtures/codebase-memory',
      },
    },
    projects: {
      '/Users/example-tester/src/project': {},
    },
  };
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify(claudeJson, null, 2) + '\n');
  const before1 = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');

  const enableResult = await enableGateway({ homeDir, port: 3458 });
  assert.equal(enableResult.migrated, 1);
  const applyResult = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.ok(applyResult.written.length > 0);

  const afterBoth = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(afterBoth.mcpServers['codebase-memory-mcp'], { type: 'http', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp' });
  assert.deepEqual(afterBoth.mcpServers.context7, { type: 'http', url: 'http://127.0.0.1:3458/mcp/context7' });

  const disableResult = await disableGateway({ homeDir });
  assert.equal(disableResult.restored, 1, 'legacy stdio restore must still restore its one migrated entry');
  assert.ok(disableResult.pluginResult, 'disable must also report the plugin-override revert result');
  assert.ok(disableResult.pluginResult.reverted > 0);

  const afterDisable = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  assert.equal(afterDisable, before1, 'a single disable() call must restore BOTH mechanisms to byte-identical pre-apply state');
});

test('sanity: discovered managed servers on the fixture are exactly context7 + playwright', () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  const discovered = discoverPluginProvidedServers({ homeDir }).filter((e) => e.managed);
  assert.deepEqual(discovered.map((e) => e.name).sort(), ['context7', 'playwright']);
  for (const e of discovered) assert.ok(MANAGED_SERVERS.includes(e.name));
});

// ---------------------------------------------------------------------------
// Operation-scoped schema2B evidence for the plugin-override
// path: a row must name the OPERATION it belongs to, a newest own-inject record
// must never become another operation's restore proof, and a URL lookalike or a
// preexisting identical disable item must never be deleted by revert.
// ---------------------------------------------------------------------------

const { isClientConfigError, validateOwnershipManifest } = require('../lib/mcp-client-config');

// applyPluginOverrides writes into its OWN snapshot root (deliberately distinct
// from the gateway-migration root, so a plugin record can never become the
// "newest" stdio-migration manifest).
function snapshotRootFor(homeDir) {
  return path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-plugin-snapshots');
}

function gatewaySnapshotRootFor(homeDir) {
  return path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
}

function snapshotDirsFor(homeDir) {
  const root = snapshotRootFor(homeDir);
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

test('plugin-override snapshot rows carry the operation discriminator and a complete boundary proof', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));

  const result = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.ok(result.written.length > 0, 'the fixture actually needs plugin overrides');

  const dirs = snapshotDirsFor(homeDir);
  assert.ok(dirs.length >= 1, 'a snapshot must record the ownership evidence');
  const manifestPath = path.join(snapshotRootFor(homeDir), dirs[dirs.length - 1], 'plugin-overrides-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.operation, 'plugin-override');
  assert.equal(manifest.schemaVersion, 2);
  assert.ok(manifest.entries.length > 0);

  // Every row is self-describing and validated by the SHARED validator for ITS
  // OWN operation...
  assert.doesNotThrow(() => validateOwnershipManifest(manifest, { operation: 'plugin-override' }));
  for (const row of manifest.entries) {
    assert.equal(typeof row.client, 'string');
    assert.equal(typeof row.selector[0], 'string');
    assert.equal(typeof row.emittedRaw, 'string');
    assert.equal(typeof row.presence, 'string');
    if (!row.originalPresent) {
      assert.ok(['leading', 'trailing', 'none', 'entry'].includes(row.boundary), JSON.stringify(row));
      assert.equal(typeof row.emittedRegionRaw, 'string');
    }
  }
  // ...and the SAME record is refused as another operation's proof.
  for (const operation of ['gateway-enable', 'ensure-memda-entry']) {
    assert.throws(
      () => validateOwnershipManifest(manifest, { operation }),
      (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
      operation,
    );
  }
});

test('a newest own-inject record is never adopted as another operation\'s proof', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  const root = gatewaySnapshotRootFor(homeDir);
  // A NEWER, foreign-operation record (as ensureMcpIntegrations would write)
  // sits above any plugin-override record: readers must select by operation,
  // never by recency alone.
  const foreignDir = path.join(root, '2099-01-01T00-00-00-000Z-9999-deadbeef');
  fs.mkdirSync(foreignDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(foreignDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 2,
    operation: 'ensure-memda-entry',
    timestamp: '2099-01-01',
    files: {},
    entries: [{
      client: 'claude',
      scope: 'global',
      name: 'memda',
      selector: ['mcpServers', 'memda'],
      originalPresent: false,
      originalRaw: '',
      emittedPresent: true,
      emittedRaw: '"memda": {}',
      presence: 'absent->present',
      boundary: 'leading',
      emittedRegionRaw: ',"memda": {}',
    }],
  }, null, 2) + '\n', { mode: 0o600 });

  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const claudeBefore = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');

  // With NO plugin-override record of its own, revert must not use the newer
  // own-inject record: it reports nothing to revert and changes no bytes.
  const revertResult = await revertPluginOverrides({ homeDir });
  assert.equal(revertResult.reverted, 0);
  assert.equal(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'), claudeBefore);
});

test('dryRun produces the same plan but writes no snapshot and no config', async () => {
  const homeDir = tmpHome();
  seedPluginFixture(homeDir);
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const claudePath = path.join(homeDir, '.claude.json');
  const before = fs.readFileSync(claudePath, 'utf8');

  const dry = await applyPluginOverrides({ homeDir, port: 3458, dryRun: true });
  assert.ok(dry.written.length > 0, 'the dry run still PLANS the overrides');
  assert.deepEqual(dry.snapshots, [], 'a dry run writes no snapshot');
  assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'a dry run writes no configuration');
  const pluginRoot = snapshotRootFor(homeDir);
  assert.equal(fs.existsSync(pluginRoot) ? fs.readdirSync(pluginRoot).length : 0, 0,
    'a dry run creates no snapshot directory');

  // The real run then performs exactly that plan.
  const real = await applyPluginOverrides({ homeDir, port: 3458 });
  assert.deepEqual(real.written.map((row) => row.key).sort(), dry.written.map((row) => row.key).sort());
  assert.ok(snapshotDirsFor(homeDir).length >= 1);
});
