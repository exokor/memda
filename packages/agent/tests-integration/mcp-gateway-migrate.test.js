'use strict';
// Discovery, gateway-config
// generation, and the enable/disable migration round-trip. Every test uses a
// fixture HOME (fs.mkdtemp) — the real ~/.claude.json, ~/.codex/config.toml,
// and ~/.memda/* are NEVER read or written by this suite.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// managedServers() = the built-ins plus every managed MCP server a plugin registers
// (packages/shared/plugin-host api.mcp.registerManagedServer). This suite registers its OWN fixture
// plugin so the discovery/migration coverage never depends on an in-tree plugin being
// installed (an open-source tree ships none). It must load BEFORE the module below is
// required: MANAGED_SERVERS is a getter, so destructuring snapshots it at require time.
const fixturePluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-migrate-plugin-'));
fs.writeFileSync(path.join(fixturePluginDir, 'package.json'),
  JSON.stringify({ name: 'example-plugin', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
fs.writeFileSync(path.join(fixturePluginDir, 'index.js'),
  "module.exports = { id: 'example-plugin', apiVersion: 1, activate(api) {" +
  " api.mcp.registerManagedServer({ name: 'example-helpers', serverClass: 'shared', censusPattern: /example-helpers/i }); } };");
require('@memda/shared/plugin-host').loadPlugins({
  force: true, host: 'test', env: { MEMDA_PLUGINS: fixturePluginDir },
  home: fixturePluginDir, repoRoot: fixturePluginDir, logger: { log() {}, warn() {}, error() {} },
});

const {
  MANAGED_SERVERS,
  discoverMigratableServers,
  buildGatewayConfig,
  enableGateway,
  disableGateway,
  gatewayStatus,
  bootAutoMigrate,
  readGatewayConfig,
} = require('../lib/mcp-gateway-migrate');

// Point the client-config lock at a fixture dir for this whole suite —
// the real ~/.memda/locks must never be touched by a test run. Set once
// (before) / restored once (after), never at module top level.
let prevLocksDir;
let locksDir;
before(() => {
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-migrate-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});
after(() => {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  try { fs.rmSync(locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  try { require('@memda/shared/plugin-host').resetPluginHost(); } catch { /* expected: reset is idempotent; teardown must not mask an earlier failure */ }
  try { fs.rmSync(fixturePluginDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-migrate-'));
}

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeClaudeJson(homeDir, obj) {
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify(obj, null, 2) + '\n');
}

function writeCodexToml(homeDir, text) {
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), text);
}

// NEW third-party CLIENT MIGRATION admits only a literal
// native-platform ABSOLUTE command plus an EXPLICIT literal absolute cwd (with
// literal string args and string->string env). Every MANAGED entry below is
// therefore written in the admitted subset; the decoys (`sendgrid` url-form,
// `node_repl`/`pagerduty-mcp` non-managed PATH commands) stay exactly as an
// operator would have authored them, because untouched entries are never
// re-validated. The rejected shapes are proved in the typed-refusal tests
// further down.
const FIXTURE_CLAUDE_JSON = {
  mcpServers: {
    'memda': { type: 'http', url: 'http://localhost:3457/mcp' },
    'codebase-memory-mcp': {
      command: '/usr/local/bin/codebase-memory-mcp',
      args: [],
      cwd: '/opt/mcp-fixtures/codebase-memory',
    },
    'sendgrid': { type: 'http', url: 'https://sendgrid.example/mcp' },
    'node_repl': { command: 'node', args: ['--repl'] },
  },
  projects: {
    '/repo': {
      mcpServers: {
        // `--isolated` is DECLARED by the owner here: the implicit append is
        // gone, so the args below are exactly what the gateway must carry.
        'playwright': {
          command: '/opt/homebrew/bin/npx',
          args: ['-y', '@playwright/mcp@latest', '--isolated'],
          cwd: '/repo',
        },
      },
    },
  },
};

const FIXTURE_CODEX_TOML = `[mcp_servers."context7"]
command = "/opt/homebrew/bin/npx"
args = ["-y", "@upstash/context7-mcp"]
cwd = "/repo"
enabled = true

[mcp_servers."example-helpers"]
command = "/usr/bin/node"
args = ["/Users/tester/ws/example-helpers/index.mjs"]
cwd = "/Users/tester/ws/example-helpers"
enabled = true

[mcp_servers."sendgrid"]
url = "https://sendgrid.example/mcp"
enabled = true

[mcp_servers."pagerduty-mcp"]
command = "pagerduty-mcp"
args = []
enabled = true

[mcp_servers."node_repl"]
command = "node"
args = ["--repl"]
enabled = true
`;

function seedFixtures(homeDir) {
  writeClaudeJson(homeDir, FIXTURE_CLAUDE_JSON);
  writeCodexToml(homeDir, FIXTURE_CODEX_TOML);
}

test('discovery: finds managed stdio entries (global + project-scoped), leaves decoys alone', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  const discovered = discoverMigratableServers({ homeDir });
  const names = discovered.map((e) => `${e.client}:${e.scope}:${e.name}`).sort();

  assert.deepEqual(names, [
    'claude:global:codebase-memory-mcp',
    'claude:project:/repo:playwright',
    'codex:global:context7',
    'codex:global:example-helpers',
  ]);

  // Decoys never appear: memda (already http), sendgrid (url-form, both
  // clients), node_repl (command-form but NOT in the managed set),
  // pagerduty-mcp (command-form but not managed).
  for (const entry of discovered) {
    assert.notEqual(entry.name, 'memda');
    assert.notEqual(entry.name, 'sendgrid');
    assert.notEqual(entry.name, 'node_repl');
    assert.notEqual(entry.name, 'pagerduty-mcp');
  }

  const codebaseMemory = discovered.find((e) => e.name === 'codebase-memory-mcp');
  assert.equal(codebaseMemory.command, '/usr/local/bin/codebase-memory-mcp');
});

test('gateway config: playwright gets per-session + --isolated, codebase-memory gets maxRssMb', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const discovered = discoverMigratableServers({ homeDir });
  const { config } = buildGatewayConfig(discovered, { port: 3458 });

  assert.equal(config.port, 3458);
  assert.equal(config.servers.playwright.class, 'per-session');
  // No implicit `--isolated` is appended: the DECLARED args are carried exactly.
  assert.deepEqual(config.servers.playwright.args, ['-y', '@playwright/mcp@latest', '--isolated']);
  assert.equal(config.servers.playwright.command, '/opt/homebrew/bin/npx');
  assert.equal(config.servers.playwright.cwd, '/repo');
  assert.equal(config.servers['codebase-memory-mcp'].class, 'shared');
  assert.equal(config.servers['codebase-memory-mcp'].maxRssMb, 1536);
  assert.equal(config.servers['codebase-memory-mcp'].cwd, '/opt/mcp-fixtures/codebase-memory');
  assert.equal(config.servers.context7.class, 'shared');
  assert.equal(config.servers['example-helpers'].class, 'shared');
});

// The load-bearing reversibility gate: enable() rewrites, disable()
// restores every touched file to be BYTE-IDENTICAL to its pre-enable
// snapshot. Demonstrated failing below by asserting the hash check would
// catch a broken restore (a deliberately wrong splice — see the final
// sub-test in this block).
test('reversibility gate: enable rewrites, disable restores byte-identical', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  const claudeBefore = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  const codexBefore = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  const claudeHashBefore = hashFile(path.join(homeDir, '.claude.json'));
  const codexHashBefore = hashFile(path.join(homeDir, '.codex', 'config.toml'));

  const enableResult = await enableGateway({ homeDir, port: 3458 });
  assert.equal(enableResult.migrated, 4);
  assert.equal(enableResult.alreadyMigrated, false);

  // Exact url forms per client.
  const claudeAfter = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(claudeAfter.mcpServers['codebase-memory-mcp'], {
    type: 'http',
    url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp',
  });
  assert.deepEqual(claudeAfter.projects['/repo'].mcpServers.playwright, {
    type: 'http',
    url: 'http://127.0.0.1:3458/mcp/playwright',
  });
  // Untouched entries stay untouched.
  assert.deepEqual(claudeAfter.mcpServers['memda'], { type: 'http', url: 'http://localhost:3457/mcp' });
  assert.deepEqual(claudeAfter.mcpServers['sendgrid'], { type: 'http', url: 'https://sendgrid.example/mcp' });
  assert.deepEqual(claudeAfter.mcpServers['node_repl'], { command: 'node', args: ['--repl'] });

  const codexAfter = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.match(codexAfter, /\[mcp_servers\."context7"\]\nurl = "http:\/\/127\.0\.0\.1:3458\/mcp\/context7"/);
  assert.match(codexAfter, /\[mcp_servers\."example-helpers"\]\nurl = "http:\/\/127\.0\.0\.1:3458\/mcp\/example-helpers"/);
  // Untouched codex entries stay untouched.
  assert.match(codexAfter, /\[mcp_servers\."sendgrid"\]\nurl = "https:\/\/sendgrid\.example\/mcp"/);
  assert.match(codexAfter, /\[mcp_servers\."pagerduty-mcp"\]\ncommand = "pagerduty-mcp"/);
  assert.match(codexAfter, /\[mcp_servers\."node_repl"\]\ncommand = "node"/);

  // Gateway config correct.
  const gatewayConfig = JSON.parse(fs.readFileSync(path.join(homeDir, '.memda', 'mcp-gateway.json'), 'utf8'));
  assert.equal(gatewayConfig.servers.playwright.class, 'per-session');
  assert.deepEqual(gatewayConfig.servers.playwright.args, ['-y', '@playwright/mcp@latest', '--isolated']);
  assert.equal(gatewayConfig.servers['codebase-memory-mcp'].maxRssMb, 1536);

  // Snapshot was written before any write.
  const snapshotRoot = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  const snapshotDirs = fs.readdirSync(snapshotRoot);
  assert.equal(snapshotDirs.length, 1);
  const snapshotClaude = fs.readFileSync(path.join(snapshotRoot, snapshotDirs[0], 'claude.json'), 'utf8');
  assert.equal(snapshotClaude, claudeBefore);

  const disableResult = await disableGateway({ homeDir });
  assert.equal(disableResult.restored, 4);

  const claudeHashAfterDisable = hashFile(path.join(homeDir, '.claude.json'));
  const codexHashAfterDisable = hashFile(path.join(homeDir, '.codex', 'config.toml'));
  assert.equal(claudeHashAfterDisable, claudeHashBefore, '.claude.json must be byte-identical after enable->disable');
  assert.equal(codexHashAfterDisable, codexHashBefore, 'config.toml must be byte-identical after enable->disable');
  assert.equal(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'), claudeBefore);
  assert.equal(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8'), codexBefore);
});

// Proves the hash-compare assertion above is load-bearing: same enable, but
// with the manifest's ACTIVE proof field — the recorded emitted region that
// schema2B actually consults — deliberately corrupted before disable() reads
// it. The restore must then REFUSE with its fixed typed code and touch neither
// client document. (The previous version of this test mutated the legacy
// `rawValue` field, which schema2B never reads, so the mutation did nothing and
// the assertion was vacuous.)
test('reversibility gate is falsifiable: a corrupted ACTIVE emitted proof refuses the restore with zero effects', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');

  await enableGateway({ homeDir, port: 3458 });

  const snapshotRoot = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  const snapshotDir = path.join(snapshotRoot, fs.readdirSync(snapshotRoot)[0]);
  const manifestPath = path.join(snapshotDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const target = manifest.entries.find((e) => e.name === 'codebase-memory-mcp' && e.client === 'claude');
  assert.ok(target, 'the fixture records an active claude row for codebase-memory-mcp');
  assert.equal(typeof target.emittedRaw, 'string', 'the row binds the emitted region schema2B reads');
  assert.equal(target.emittedPresent, true);
  target.emittedRaw = '"codebase-memory-mcp": { "type": "http", "url": "http://127.0.0.1:9999/mcp/codebase-memory-mcp" }';
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const claudeBefore = { text: fs.readFileSync(claudePath, 'utf8'), stat: fs.statSync(claudePath) };
  const codexBefore = { text: fs.readFileSync(codexPath, 'utf8'), stat: fs.statSync(codexPath) };

  await assert.rejects(
    () => disableGateway({ homeDir }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  // ZERO effects on BOTH current client documents: bytes AND inodes.
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeBefore.text, 'no byte changes');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore.text, 'no byte changes');
  assert.equal(fs.statSync(claudePath).ino, claudeBefore.stat.ino, '.claude.json inode unchanged');
  assert.equal(fs.statSync(codexPath).ino, codexBefore.stat.ino, 'config.toml inode unchanged');
  assert.equal(fs.statSync(claudePath).mtimeMs, claudeBefore.stat.mtimeMs, 'not even an mtime touch');
});

test('idempotence: enable twice is a no-op the second time; disable twice is a no-op the second time', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  const first = await enableGateway({ homeDir, port: 3458 });
  assert.equal(first.alreadyMigrated, false);
  assert.equal(first.migrated, 4);

  const snapshotRoot = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  const snapshotDirsAfterFirst = fs.readdirSync(snapshotRoot);
  assert.equal(snapshotDirsAfterFirst.length, 1);

  const second = await enableGateway({ homeDir, port: 3458 });
  assert.equal(second.alreadyMigrated, true);
  const snapshotDirsAfterSecond = fs.readdirSync(snapshotRoot);
  assert.deepEqual(snapshotDirsAfterSecond, snapshotDirsAfterFirst, 'second enable must not write a new snapshot');

  const firstDisable = await disableGateway({ homeDir });
  assert.equal(firstDisable.restored, 4);
  const claudeAfterFirstDisable = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');

  const secondDisable = await disableGateway({ homeDir });
  assert.equal(secondDisable.restored, 4); // same manifest, surgical restore is idempotent on already-restored bytes
  const claudeAfterSecondDisable = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  assert.equal(claudeAfterSecondDisable, claudeAfterFirstDisable, 'second disable must not change the file further');
});

test('disable works with the gateway down and makes zero network calls', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  await enableGateway({ homeDir, port: 3458 });

  // Point status at a dead port to prove disable() never reaches for it —
  // await disableGateway() takes no network options at all; this just documents
  // that a live gatewayStatus() call against a dead port does not throw and
  // is fully independent of disable()'s (purely filesystem) code path.
  const deadPort = 65500;
  const status = await gatewayStatus({ homeDir, port: deadPort, fetchStatus: ({ port }) => new Promise((resolve) => {
    const http = require('node:http');
    const req = http.get({ host: '127.0.0.1', port, path: '/_status', timeout: 200 }, () => resolve({ reachable: true }));
    req.on('error', () => resolve({ reachable: false }));
    req.on('timeout', () => { req.destroy(); resolve({ reachable: false }); });
  }) });
  assert.equal(status.live.reachable, false);

  const disableResult = await disableGateway({ homeDir });
  assert.equal(disableResult.restored, 4);
});

test('boot auto-migrate: primary predicate true enables on fixture home; false leaves it untouched', async () => {
  const primaryHome = tmpHome();
  seedFixtures(primaryHome);
  const primaryResult = await bootAutoMigrate({ homeDir: primaryHome, port: 3458, env: { MEMDA_MCP_GATEWAY: '1' }, isPrimary: true });
  assert.equal(primaryResult.action, 'enable');
  assert.equal(primaryResult.result.migrated, 4);

  const nonPrimaryHome = tmpHome();
  seedFixtures(nonPrimaryHome);
  const claudeBefore = fs.readFileSync(path.join(nonPrimaryHome, '.claude.json'), 'utf8');
  const nonPrimaryResult = await bootAutoMigrate({ homeDir: nonPrimaryHome, port: 3458, env: { MEMDA_MCP_GATEWAY: '1' }, isPrimary: false });
  assert.equal(nonPrimaryResult.skipped, true);
  assert.equal(nonPrimaryResult.reason, 'not_primary');
  assert.equal(fs.readFileSync(path.join(nonPrimaryHome, '.claude.json'), 'utf8'), claudeBefore, 'non-primary must never touch configs');
});

test('boot auto-migrate: MEMDA_MCP_GATEWAY=0 restores on next boot', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudeBefore = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');

  await bootAutoMigrate({ homeDir, port: 3458, env: { MEMDA_MCP_GATEWAY: '1' }, isPrimary: true });
  const claudeAfterEnable = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  assert.notEqual(claudeAfterEnable, claudeBefore);

  const disableResult = await bootAutoMigrate({ homeDir, port: 3458, env: { MEMDA_MCP_GATEWAY: '0' }, isPrimary: true });
  assert.equal(disableResult.action, 'disable');
  assert.equal(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'), claudeBefore);
});

test('boot auto-migrate: predicate seam is injectable (never reads real process.env by default in tests)', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  // No env passed to isPrimary as a function -> falls back to
  // getMcpAutoConfigSkipReason(env), but we pass an explicit fixture env with
  // NODE_TEST_CONTEXT set (as this suite's own process has), proving the
  // real default predicate treats a test process as non-primary and skips.
  const result = await bootAutoMigrate({ homeDir, port: 3458, env: { MEMDA_MCP_GATEWAY: '1', NODE_TEST_CONTEXT: '1' } });
  assert.equal(result.skipped, true);
  const claudeAfter = fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8');
  assert.equal(claudeAfter, JSON.stringify(FIXTURE_CLAUDE_JSON, null, 2) + '\n');
});

test('MANAGED_SERVERS is exactly the visible const set', async () => {
  assert.deepEqual([...MANAGED_SERVERS].sort(), ['codebase-memory-mcp', 'context7', 'example-helpers', 'playwright']);
});

// Test
// (f) — enableGateway with ZERO newly-discovered servers must still (re)write
// mcp-gateway.json, never silently skip it (the pre-change behavior).
test('(f): enableGateway with zero newly-discovered servers still writes the gateway config (not skipped)', async () => {
  const homeDir = tmpHome();
  // Only Memda's own (already-HTTP) entry — nothing managed left to migrate.
  writeClaudeJson(homeDir, { mcpServers: { 'memda': { type: 'http', url: 'http://localhost:3457/mcp' } } });
  const gatewayConfigPath = path.join(homeDir, '.memda', 'mcp-gateway.json');
  assert.equal(fs.existsSync(gatewayConfigPath), false);

  const result = await enableGateway({ homeDir, port: 3458 });
  assert.equal(result.alreadyMigrated, true);
  assert.equal(result.migrated, 0);
  assert.equal(result.discovered, 0);

  // The old behavior left the file entirely absent here — the new behavior
  // always writes SOMETHING, even if it's just an empty server set.
  assert.equal(fs.existsSync(gatewayConfigPath), true, 'gateway config must be written even with nothing newly discovered');
  const gatewayConfig = JSON.parse(fs.readFileSync(gatewayConfigPath, 'utf8'));
  assert.equal(gatewayConfig.port, 3458);
  assert.deepEqual(gatewayConfig.servers, {});
});

// Test (g) — the gateway config file is deleted (e.g. by hand)
// AFTER a successful migration, but the client configs are still
// gateway-routed. The next enableGateway() must regenerate entries for those
// already-migrated servers from the newest snapshot manifest's recorded
// command/args, re-applying the SAME class-defaults table buildGatewayConfig
// uses (playwright -> per-session, codebase-memory-mcp ->
// maxRssMb) rather than leaving the gateway silently serving nothing for
// them.
test('(g): mcp-gateway.json deleted + clients already migrated -> regenerated from the snapshot with the original defaults', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  const first = await enableGateway({ homeDir, port: 3458 });
  assert.equal(first.migrated, 4);

  const gatewayConfigPath = path.join(homeDir, '.memda', 'mcp-gateway.json');
  assert.equal(fs.existsSync(gatewayConfigPath), true);
  fs.rmSync(gatewayConfigPath);

  // Client configs are STILL gateway-routed (enable already rewrote them);
  // discoverMigratableServers() finds nothing newly-stdio, so this hits the
  // alreadyMigrated/regenerate path.
  const second = await enableGateway({ homeDir, port: 3458 });
  assert.equal(second.alreadyMigrated, true);
  assert.equal(second.migrated, 0);

  assert.equal(fs.existsSync(gatewayConfigPath), true, 'the deleted config must be regenerated');
  const regenerated = JSON.parse(fs.readFileSync(gatewayConfigPath, 'utf8'));

  assert.equal(regenerated.servers.playwright.class, 'per-session');
  assert.deepEqual(regenerated.servers.playwright.args, ['-y', '@playwright/mcp@latest', '--isolated']);
  assert.equal(regenerated.servers.playwright.command, '/opt/homebrew/bin/npx');
  assert.equal(regenerated.servers.playwright.cwd, '/repo');

  assert.equal(regenerated.servers['codebase-memory-mcp'].class, 'shared');
  assert.equal(regenerated.servers['codebase-memory-mcp'].maxRssMb, 1536);
  assert.equal(regenerated.servers['codebase-memory-mcp'].command, '/usr/local/bin/codebase-memory-mcp');

  assert.equal(regenerated.servers.context7.class, 'shared');
  assert.equal(regenerated.servers.context7.command, '/opt/homebrew/bin/npx');
  assert.equal(regenerated.servers.context7.cwd, '/repo');
  assert.equal(regenerated.servers['example-helpers'].class, 'shared');
  assert.equal(regenerated.servers['example-helpers'].command, '/usr/bin/node');
  assert.equal(regenerated.servers['example-helpers'].cwd, '/Users/tester/ws/example-helpers');
});

// Test (h) — an operator's hand-added/edited server entry in
// mcp-gateway.json (not one of MANAGED_SERVERS, or hand-tuned fields on a
// managed one) must survive a re-enable verbatim — enableGateway() only ever
// touches names it's actively migrating or regenerating, never blows away
// the whole file.
test('(h): a hand-added custom gateway server entry survives re-enable verbatim', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  await enableGateway({ homeDir, port: 3458 });

  const gatewayConfigPath = path.join(homeDir, '.memda', 'mcp-gateway.json');
  const beforeCustom = JSON.parse(fs.readFileSync(gatewayConfigPath, 'utf8'));
  beforeCustom.servers['my-custom-tool'] = {
    class: 'shared', command: '/opt/homebrew/bin/my-custom-tool', args: ['--flag'], env: { FOO: 'bar' }, idleMs: 900000,
  };
  // Also hand-tune a MANAGED entry's idleMs — this must survive too, since
  // nothing is newly discovered for it on the next call (still gateway-routed).
  beforeCustom.servers.context7.idleMs = 123456;
  fs.writeFileSync(gatewayConfigPath, JSON.stringify(beforeCustom, null, 2) + '\n');

  // Re-enable with nothing newly discovered (clients already migrated).
  const second = await enableGateway({ homeDir, port: 3458 });
  assert.equal(second.alreadyMigrated, true);

  const afterCustom = JSON.parse(fs.readFileSync(gatewayConfigPath, 'utf8'));
  assert.deepEqual(afterCustom.servers['my-custom-tool'], beforeCustom.servers['my-custom-tool']);
  assert.equal(afterCustom.servers.context7.idleMs, 123456, 'hand-tuned idleMs on a managed entry must survive');
});

// Sanity check that readGatewayConfig() (used by _mergedGatewayConfig) really
// does read what writeGatewayConfig() wrote — guards against the two helpers
// silently drifting out of sync.
test('readGatewayConfig round-trips what writeGatewayConfig-driven enableGateway() wrote', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  await enableGateway({ homeDir, port: 3458 });
  const config = readGatewayConfig(homeDir);
  assert.equal(config.port, 3458);
  assert.ok(config.servers.playwright);
});

// ---------------------------------------------------------------------------
// The typed-refusal side of the NEW third-party client-migration
// admission contract. An unsupported migration tuple never writes a client
// config, never writes/updates mcp-gateway.json and never spawns anything; it
// reaches the caller as ONE fixed ClientConfigError. These cases are the
// complement of the admitted-subset fixtures above.
// ---------------------------------------------------------------------------

const { ClientConfigError, isClientConfigError, parseClientConfig } = require('../lib/mcp-client-config');

function codeOf(error) {
  return isClientConfigError(error) ? error.code : `RAW:${error && error.constructor && error.constructor.name}`;
}

test('a PATH/relative command for a MANAGED entry is refused before any write', async () => {
  const homeDir = tmpHome();
  writeClaudeJson(homeDir, {
    mcpServers: { 'codebase-memory-mcp': { command: 'codebase-memory-mcp', args: [], cwd: '/opt/mcp-fixtures' } },
  });
  const claudePath = path.join(homeDir, '.claude.json');
  const before = fs.readFileSync(claudePath, 'utf8');
  const gatewayPath = path.join(homeDir, '.memda', 'mcp-gateway.json');

  // Discovery keeps its observation contract (it reports what is on disk)...
  assert.equal(discoverMigratableServers({ homeDir }).length, 1);
  // ...but the MUTATION plan refuses the tuple.
  assert.throws(() => buildGatewayConfig(discoverMigratableServers({ homeDir }), { port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  await assert.rejects(
    () => enableGateway({ homeDir, port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), before, 'a refused migration must not rewrite the client config');
  assert.equal(fs.existsSync(gatewayPath), false, 'a refused migration must not write the gateway config');
});

test('an inferred/relative/missing cwd is refused; an omitted cwd is never inferred from HOME', async () => {
  for (const tuple of [
    { command: '/usr/local/bin/codebase-memory-mcp', args: [] },               // missing cwd
    { command: '/usr/local/bin/codebase-memory-mcp', args: [], cwd: 'rel/dir' }, // relative cwd
    { command: '/usr/local/bin/codebase-memory-mcp', args: [], cwd: '' },       // empty cwd
  ]) {
    const homeDir = tmpHome();
    writeClaudeJson(homeDir, { mcpServers: { 'codebase-memory-mcp': tuple } });
    const claudePath = path.join(homeDir, '.claude.json');
    const before = fs.readFileSync(claudePath, 'utf8');
    await assert.rejects(
      () => enableGateway({ homeDir, port: 3458 }),
      (error) => codeOf(error) === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
      JSON.stringify(tuple),
    );
    assert.equal(fs.readFileSync(claudePath, 'utf8'), before);
  }
});

test('inherited/remote env_vars and unknown affected controls are refused', async () => {
  const cases = [
    // Codex `env_vars` is an inherited/remote requirement: unsupported here.
    `[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/opt"\nenv_vars = ["CTM_SESSION_ID"]\n`,
    // An unknown affected control on an entry being converted.
    `[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/opt"\nurl = "https://remote.example/mcp"\n`,
    `[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/opt"\noauth = { scopes = ["a"] }\n`,
  ];
  for (const toml of cases) {
    const homeDir = tmpHome();
    writeCodexToml(homeDir, toml);
    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    const before = fs.readFileSync(codexPath, 'utf8');
    await assert.rejects(
      () => enableGateway({ homeDir, port: 3458 }),
      (error) => codeOf(error) === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
      toml,
    );
    assert.equal(fs.readFileSync(codexPath, 'utf8'), before);
  }
});

test('conflicting same-name migration tuples refuse instead of merging (no Claude-wins)', async () => {
  const homeDir = tmpHome();
  // Same managed name, DIFFERENT cwd across the two clients: the old behavior
  // silently picked one; the contract refuses the whole plan before writes.
  writeClaudeJson(homeDir, {
    mcpServers: { 'codebase-memory-mcp': { command: '/usr/local/bin/codebase-memory-mcp', args: [], cwd: '/opt/a' } },
  });
  writeCodexToml(homeDir, '[mcp_servers."codebase-memory-mcp"]\ncommand = "/usr/local/bin/codebase-memory-mcp"\nargs = []\ncwd = "/opt/b"\n');
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  const claudeBefore = fs.readFileSync(claudePath, 'utf8');
  const codexBefore = fs.readFileSync(codexPath, 'utf8');

  assert.throws(() => buildGatewayConfig(discoverMigratableServers({ homeDir }), { port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_CONFLICT');
  await assert.rejects(
    () => enableGateway({ homeDir, port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_CONFLICT',
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeBefore, 'a conflict refuses ALL writes');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore, 'a conflict refuses ALL writes');
});

test('identical same-name tuples merge into one gateway entry (duplicate_identical note)', async () => {
  const homeDir = tmpHome();
  const tuple = { command: '/usr/local/bin/codebase-memory-mcp', args: ['--serve'], cwd: '/opt/mcp-fixtures/codebase-memory' };
  writeClaudeJson(homeDir, { mcpServers: { 'codebase-memory-mcp': tuple } });
  writeCodexToml(homeDir, '[mcp_servers."codebase-memory-mcp"]\ncommand = "/usr/local/bin/codebase-memory-mcp"\nargs = ["--serve"]\ncwd = "/opt/mcp-fixtures/codebase-memory"\n');

  const { config, notes } = buildGatewayConfig(discoverMigratableServers({ homeDir }), { port: 3458 });
  assert.deepEqual(Object.keys(config.servers), ['codebase-memory-mcp']);
  assert.deepEqual(config.servers['codebase-memory-mcp'].args, ['--serve']);
  assert.equal(config.servers['codebase-memory-mcp'].cwd, '/opt/mcp-fixtures/codebase-memory');
  assert.ok(notes.some((note) => note.note === 'duplicate_identical'));
});

test('declared args are carried EXACTLY — no implicit --isolated for playwright', async () => {
  const homeDir = tmpHome();
  writeClaudeJson(homeDir, {
    mcpServers: {},
    projects: {
      '/w': {
        mcpServers: {
          playwright: { command: '/opt/homebrew/bin/npx', args: ['-y', '@playwright/mcp@latest'], cwd: '/w' },
        },
      },
    },
  });
  const { config } = buildGatewayConfig(discoverMigratableServers({ homeDir }), { port: 3458 });
  assert.deepEqual(config.servers.playwright.args, ['-y', '@playwright/mcp@latest']);
  assert.ok(!config.servers.playwright.args.includes('--isolated'));
});

test('a disabled managed entry stays byte/inode-identical and is not gateway-routed', async () => {
  const homeDir = tmpHome();
  writeCodexToml(homeDir, '[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/opt"\nenabled = false\n');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  const before = fs.readFileSync(codexPath, 'utf8');
  const statBefore = fs.statSync(codexPath);

  const result = await enableGateway({ homeDir, port: 3458 });
  assert.equal(result.migrated, 0, 'a disabled entry is never migrated');

  const after = fs.readFileSync(codexPath, 'utf8');
  assert.equal(after, before, 'a disabled entry keeps its exact bytes');
  assert.equal(fs.statSync(codexPath).ino, statBefore.ino, 'a disabled entry is not rewritten at all');
  const gatewayConfig = JSON.parse(fs.readFileSync(path.join(homeDir, '.memda', 'mcp-gateway.json'), 'utf8'));
  assert.deepEqual(gatewayConfig.servers, {}, 'a disabled entry never becomes a gateway server');
});

test('a refused migration leaves the gateway config untouched and reports one fixed error', async () => {
  const homeDir = tmpHome();
  writeClaudeJson(homeDir, {
    mcpServers: {
      // Admitted entry first, then an unsupported one: the whole plan refuses.
      'codebase-memory-mcp': { command: '/usr/local/bin/codebase-memory-mcp', args: [], cwd: '/opt/a' },
      'context7': { command: 'npx', args: [], cwd: '/opt/a' },
    },
  });
  const claudePath = path.join(homeDir, '.claude.json');
  const before = fs.readFileSync(claudePath, 'utf8');
  const gatewayPath = path.join(homeDir, '.memda', 'mcp-gateway.json');

  await assert.rejects(() => enableGateway({ homeDir, port: 3458 }), (error) => {
    assert.ok(error instanceof ClientConfigError);
    assert.equal(codeOf(error), 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    // The message is the FIXED map text: no path, tuple or raw cause.
    assert.equal(error.message, 'client configuration is outside the supported subset; nothing was changed');
    assert.ok(!error.message.includes(homeDir));
    return true;
  });
  assert.equal(fs.readFileSync(claudePath, 'utf8'), before);
  assert.equal(fs.existsSync(gatewayPath), false);
});

// ---------------------------------------------------------------------------
// Regeneration proof and restore-row composition.
//
// The earlier regeneration path silently SKIPPED a gateway-routed managed server
// whose original tuple it could not prove, then wrote a gateway config that
// looked perfectly healthy while that server was missing. The contract is a
// typed REFUSAL before any effect. Restore rows recorded twice for the same
// operation/target/proof must coalesce into one edit instead of colliding on
// the same span.
// ---------------------------------------------------------------------------

test('a routed managed server with NO provable original tuple refuses before any effect', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');

  const first = await enableGateway({ homeDir, port: 3458 });
  assert.equal(first.migrated, 4);
  const claudeRouted = fs.readFileSync(claudePath, 'utf8');
  const codexRouted = fs.readFileSync(codexPath, 'utf8');

  const gatewayConfigPath = path.join(homeDir, '.memda', 'mcp-gateway.json');
  fs.rmSync(gatewayConfigPath);
  // The clients are still gateway-routed, but every recorded ownership proof is
  // gone: regeneration must REFUSE, never emit a healthy-looking config that
  // silently omits the required servers.
  fs.rmSync(path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots'), { recursive: true, force: true });

  await assert.rejects(
    () => enableGateway({ homeDir, port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );

  assert.equal(fs.existsSync(gatewayConfigPath), false, 'no partial/empty gateway config is written');
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeRouted, 'client bytes are unchanged');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexRouted);
});

test('a CHANGED emitted region (proof lost) refuses before effects', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  await enableGateway({ homeDir, port: 3458 });

  const gatewayConfigPath = path.join(homeDir, '.memda', 'mcp-gateway.json');
  fs.rmSync(gatewayConfigPath);

  // Hand-edit INSIDE the region we recorded (whitespace only, so the semantic
  // url — and therefore the routing detection — still resolves).
  const claudePath = path.join(homeDir, '.claude.json');
  const text = fs.readFileSync(claudePath, 'utf8');
  const edited = text.replace(
    '"codebase-memory-mcp": { "type": "http"',
    '"codebase-memory-mcp": { "type" : "http"',
  );
  assert.notEqual(edited, text, 'the fixture must really have been edited');
  fs.writeFileSync(claudePath, edited);

  await assert.rejects(
    () => enableGateway({ homeDir, port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );

  assert.equal(fs.existsSync(gatewayConfigPath), false, 'still no gateway config');
  assert.equal(fs.readFileSync(claudePath, 'utf8'), edited, 'the user edit is never overwritten');
});

test('duplicate IDENTICAL restore rows coalesce into ONE edit (byte-exact restore)', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  const claudeBefore = fs.readFileSync(claudePath, 'utf8');
  const codexBefore = fs.readFileSync(codexPath, 'utf8');

  await enableGateway({ homeDir, port: 3458 });

  // Record every row TWICE (the same operation/target/proof twice over). An
  // exact duplicate must coalesce; a naive application would collide on the
  // same span and refuse the whole restore.
  const root = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  const dirs = fs.readdirSync(root);
  assert.equal(dirs.length, 1);
  const manifestPath = path.join(root, dirs[0], 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const unique = manifest.entries.length;
  manifest.entries = [...manifest.entries, ...manifest.entries.map((entry) => JSON.parse(JSON.stringify(entry)))];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const disableResult = await disableGateway({ homeDir });
  assert.equal(disableResult.restored, unique, 'each distinct entry is restored exactly once');
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeBefore, 'restore stays byte-exact');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore);
});

test('a managed entry declaring BOTH url and command refuses (no silent transport choice)', async () => {
  const homeDir = tmpHome();
  writeClaudeJson(homeDir, {
    mcpServers: {
      'codebase-memory-mcp': {
        url: 'https://remote.example/mcp',
        command: '/usr/local/bin/codebase-memory-mcp',
        args: [],
        cwd: '/opt/mcp-fixtures/codebase-memory',
      },
    },
  });
  const claudePath = path.join(homeDir, '.claude.json');
  const before = fs.readFileSync(claudePath, 'utf8');

  await assert.rejects(
    () => enableGateway({ homeDir, port: 3458 }),
    (error) => codeOf(error) === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
  );
  assert.equal(fs.readFileSync(claudePath, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(homeDir, '.memda', 'mcp-gateway.json')), false, 'zero effects');
});

// ---------------------------------------------------------------------------
// A converted TOML table must not add a newline.
//
// `_computeTomlTableRegion` ends at the last CONTENT node and excludes the line
// break that follows it, so the separator belongs to bytes OUTSIDE the owned
// region. The replacement therefore has to end at its own last content byte;
// emitting a forced terminal newline doubled the separator (one blank line per
// converted table) and, because the row's recorded `emittedRaw` is derived from
// the emitted region (which excludes that newline too), the restore could never
// delete it — breaking byte-identical reversibility. These cases pin the fixed
// extent for LF, CRLF, no-final-newline and user-neighbour shapes.
// ---------------------------------------------------------------------------

test('conversion adds no newline and enable->disable is byte-exact (LF / CRLF / no-EOF-newline / neighbour control)', async () => {
  const managed = [
    '[mcp_servers."context7"]',
    'command = "/opt/homebrew/bin/npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    'cwd = "/repo"',
    'enabled = true',
  ].join('\n');
  const neighbour = [
    '',
    '[mcp_servers."keep-me"]',
    'url = "https://keep.example/mcp"',
    '',
    '# a user comment about the next table',
    '[projects."/repo"]',
    'trust_level = "trusted"',
  ].join('\n');

  const cases = [
    // LF, blank-line separator, trailing newline, unrelated neighbours.
    { label: 'lf', eol: '\n', text: `${managed}\n${neighbour}\n` },
    // CRLF document.
    { label: 'crlf', eol: '\r\n', text: `${managed}\n${neighbour}\n`.replace(/\n/g, '\r\n') },
    // The converted table is LAST and the file does not end with a newline.
    { label: 'no-eof-newline', eol: '\n', text: `# leading comment\n${managed}` },
    // A trailing comment on the converted table's own last line: those bytes
    // are OUTSIDE the region, so they are preserved and never counted as ours.
    { label: 'trailing-comment', eol: '\n', text: `${managed} # keep this\n${neighbour}\n` },
  ];

  for (const testCase of cases) {
    const homeDir = tmpHome();
    writeCodexToml(homeDir, testCase.text);
    const codexPath = path.join(homeDir, '.codex', 'config.toml');

    const enableResult = await enableGateway({ homeDir, port: 3458 });
    assert.equal(enableResult.migrated, 1, testCase.label);

    const after = fs.readFileSync(codexPath, 'utf8');
    // The transport really was rewritten (parsed proof, not a text proxy).
    const parsed = parseClientConfig(after, { format: 'toml' }).valueAt(['mcp_servers', 'context7']);
    assert.equal(parsed.url, 'http://127.0.0.1:3458/mcp/context7', testCase.label);
    assert.equal(parsed.command, undefined, `${testCase.label}: no stdio leftovers`);
    // The separator was NOT doubled: exactly the original blank line remains.
    assert.equal(after.includes('enabled = true\n\n\n'), false, `${testCase.label}: no added LF`);
    assert.equal(after.includes('enabled = true\r\n\r\n\r\n'), false, `${testCase.label}: no added CRLF`);
    if (testCase.label === 'no-eof-newline') {
      assert.equal(after.endsWith('\n'), false, 'the natural missing final newline is preserved');
      assert.ok(after.startsWith('# leading comment\n'), 'the leading comment survives verbatim');
    } else {
      const neighbourTable = ['[mcp_servers."keep-me"]', 'url = "https://keep.example/mcp"'].join(testCase.eol);
      assert.ok(after.includes(neighbourTable), `${testCase.label}: the neighbour table survives verbatim`);
      assert.ok(after.includes('# a user comment about the next table'), `${testCase.label}: the comment survives`);
    }
    if (testCase.label === 'trailing-comment') {
      // A same-line trailing comment is only inside the owned region if the
      // pinned parser's key-value extent swallows trailing trivia; root's own
      // diagnosis is that it does not. Either way the losslessness contract is
      // the byte-exact restore asserted below, so this case pins that the
      // intermediate write stays valid TOML and never doubles/triples a
      // separator (a comment inside the region would be carried by raw
      // original/emitted region proof).
      assert.equal(parsed.enabled, true, 'the converted table keeps its enabled flag');
      assert.equal(after.includes('\n\n\n'), false, 'no tripled separator');
    }

    const disableResult = await disableGateway({ homeDir });
    assert.equal(disableResult.restored, 1, testCase.label);
    assert.equal(fs.readFileSync(codexPath, 'utf8'), testCase.text, `${testCase.label}: byte-exact restore`);
  }
});

// ---------------------------------------------------------------------------
// Every restore is PLANNED before the first
// physical write, so a refusal on a LATER document has ZERO effect. This is the
// control for the Codex side of the pair: the manifest's ACTIVE Codex proof is
// corrupted, and the disable must refuse while claude.json — the document that
// used to be restored FIRST — keeps its exact bytes AND its inode.
// ---------------------------------------------------------------------------

test('a Codex proof planning failure refuses the whole disable with zero effects', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');

  const enableResult = await enableGateway({ homeDir, port: 3458 });
  assert.equal(enableResult.migrated, 4);

  const snapshotRoot = path.join(homeDir, '.memda', 'live-data', 'mcp-gateway-snapshots');
  const manifestPath = path.join(snapshotRoot, fs.readdirSync(snapshotRoot)[0], 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const codexRow = manifest.entries.find((row) => row.client === 'codex' && row.name === 'context7');
  assert.ok(codexRow, 'the fixture records an active Codex row for context7');
  assert.equal(typeof codexRow.emittedRaw, 'string', 'the row binds the emitted region the restore consults');
  codexRow.emittedRaw = '[mcp_servers."context7"]\nurl = "http://127.0.0.1:9999/mcp/context7"';
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const claudeBefore = { text: fs.readFileSync(claudePath, 'utf8'), stat: fs.statSync(claudePath) };
  const codexBefore = { text: fs.readFileSync(codexPath, 'utf8'), stat: fs.statSync(codexPath) };
  assert.match(claudeBefore.text, /"type": "http"/, 'the enable really routed claude.json');

  await assert.rejects(
    () => disableGateway({ homeDir }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_RESTORE_REFUSED',
  );

  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeBefore.text, 'the Claude document is NOT restored first');
  assert.equal(fs.statSync(claudePath).ino, claudeBefore.stat.ino, 'not even an inode replacement on claude.json');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore.text, 'the Codex document is untouched');
  assert.equal(fs.statSync(codexPath).ino, codexBefore.stat.ino);
});
