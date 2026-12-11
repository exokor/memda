'use strict';
// @test-inputs: ../../../lint/split-plans/*.json ../../../lint/split-manifests/*.json
// writeGatewayConfig() must skip the actual file write
// when the serialized content is byte-identical to what's already on disk —
// a byte-identical rewrite otherwise fires the gateway worker's fs.watch
// reload for no reason (see workers/mcp-gateway-process.js), and after an
// HTTP adoption that spurious reload's status push used to hit a dead IPC
// channel and silently kill an otherwise-healthy gateway. Every test uses a
// fixture HOME; the real ~/.claude.json, ~/.codex/config.toml, and
// ~/.memda/* are NEVER read or written by this suite.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const { enableGateway, disableGateway } = require('../lib/mcp-gateway-migrate');
const { ClientConfigError } = require('../lib/mcp-client-config');

test('unrepresentable Codex table regions refuse with a typed error before migration', async t => {
  const { discoverMigratableServers } = require('../lib/mcp-gateway-migrate');
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const codexDir = path.join(homeDir, '.codex'); fs.mkdirSync(codexDir);
  const codexPath = path.join(codexDir, 'config.toml');
  const original = '[mcp_servers]\nplaywright.command = "/usr/bin/npx"\n';
  fs.writeFileSync(codexPath, original);
  assert.throws(() => discoverMigratableServers({ homeDir }), error => error instanceof ClientConfigError
    && error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  await assert.rejects(enableGateway({ homeDir, port: 19018 }), error => error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), original);
});

// The SECOND legal TOML shape with no provable whole-entry region — a
// non-contiguous table, where another table's bytes sit inside the span between
// this entry's header and its last owned descendant. The refusal must be the
// same fixed typed code, it must happen BEFORE the plan records or writes
// anything (no snapshot dir, no gateway config, byte-identical client files),
// and it must never surface as a raw TypeError from an unguarded region read.
test('a non-contiguous Codex table region refuses typed, with zero effects', async t => {
  const { discoverMigratableServers } = require('../lib/mcp-gateway-migrate');
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const codexDir = path.join(homeDir, '.codex'); fs.mkdirSync(codexDir);
  const codexPath = path.join(codexDir, 'config.toml');
  const claudePath = path.join(homeDir, '.claude.json');
  seedFixtures(homeDir);
  const originalCodex = '[mcp_servers."playwright"]\ncommand = "/usr/bin/npx"\n'
    + '[unrelated]\nkey = "value"\n'
    + '[mcp_servers."playwright".env]\nDEMO = "value"\n';
  fs.writeFileSync(codexPath, originalCodex);
  const claudeOriginal = fs.readFileSync(claudePath, 'utf8');
  const claudeIno = fs.statSync(claudePath).ino;

  assert.throws(() => discoverMigratableServers({ homeDir }), error => error instanceof ClientConfigError
    && error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  await assert.rejects(enableGateway({ homeDir, port: 19018 }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    assert.doesNotMatch(error.message, /Cannot read propert|raw|TypeError/);
    return true;
  });

  assert.equal(fs.readFileSync(codexPath, 'utf8'), originalCodex, 'the Codex document is never rewritten');
  assert.equal(fs.readFileSync(claudePath, 'utf8'), claudeOriginal, 'the Claude document is never rewritten');
  assert.equal(fs.statSync(claudePath).ino, claudeIno, 'not even an inode replacement');
  assert.equal(fs.existsSync(path.join(homeDir, '.memda')), false, 'no snapshot and no gateway config were written');
});

// The read-only status probe must REPORT the same unrepresentable region
// as drift-unknown (`discoveryRefused`) with the fixed code — never escalate a
// status read into a failure, never reach the network, and never touch a byte.
test('gatewayStatus reports discoveryRefused (inert fetchStatus, no effects)', async t => {
  const { gatewayStatus } = require('../lib/mcp-gateway-migrate');
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const codexDir = path.join(homeDir, '.codex'); fs.mkdirSync(codexDir);
  const codexPath = path.join(codexDir, 'config.toml');
  const original = '[mcp_servers]\nplaywright.command = "/usr/bin/npx"\n';
  fs.writeFileSync(codexPath, original);

  const fetchCalls = [];
  const status = await gatewayStatus({
    homeDir,
    port: 19019,
    fetchStatus: ({ port }) => { fetchCalls.push(port); return { reachable: false, inert: true }; },
  });

  assert.equal(status.discoveryRefused, 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  assert.deepEqual(status.drift, []);
  assert.deepEqual(status.live, { reachable: false, inert: true }, 'the injected inert probe is what was called');
  assert.deepEqual(fetchCalls, [19019], 'the probe receives only the resolved port');
  assert.equal(fs.readFileSync(codexPath, 'utf8'), original, 'status is observational: no bytes changed');
  assert.equal(fs.existsSync(path.join(homeDir, '.memda')), false, 'no snapshot/gateway config was created');
});

test('a refusal on the second migrated file reports partial application after the first changed', async t => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  // The refusal must land on the SECOND migrated document, so this fixture home
  // needs a second, genuinely migratable client file: an admitted Codex stdio
  // entry (literal absolute command + explicit literal absolute cwd). The
  // Claude document is always planned and written FIRST.
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  fs.writeFileSync(codexPath, '[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/repo"\n');
  const before = fs.readFileSync(codexPath);
  let firstChanged = false;
  const migrate = loadMigrateWithCapture(capture => (logicalPath, options) => {
    const source = capture(logicalPath, options);
    return Object.assign({}, source, { replace(text) {
      if (logicalPath === codexPath) {
        firstChanged = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'))).mcpServers['codebase-memory-mcp'].type === 'http';
        throw new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
      }
      return source.replace(text);
    } });
  });
  await assert.rejects(migrate.enableGateway({ homeDir, port: 19018 }), error => {
    assert.equal(firstChanged, true, 'the first physical configuration write really completed');
    assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY');
    assert.equal(error.operationCompleted, undefined);
    return true;
  });
  assert.deepEqual(fs.readFileSync(codexPath), before);
});

let prevLocksDir;
let locksDir;
before(() => {
  prevLocksDir = process.env.MEMDA_LOCKS_DIR;
  locksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-migrate-idempotent-locks-'));
  process.env.MEMDA_LOCKS_DIR = locksDir;
});
after(() => {
  if (prevLocksDir === undefined) delete process.env.MEMDA_LOCKS_DIR;
  else process.env.MEMDA_LOCKS_DIR = prevLocksDir;
  try { fs.rmSync(locksDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-migrate-idempotent-')));
}

function writeClaudeJson(homeDir, obj) {
  fs.writeFileSync(path.join(homeDir, '.claude.json'), `${JSON.stringify(obj, null, 2)}\n`);
}

function seedFixtures(homeDir) {
  writeClaudeJson(homeDir, {
    mcpServers: {
      // The admitted migration subset is a literal absolute
      // command PLUS an explicit literal absolute cwd.
      'codebase-memory-mcp': {
        command: '/usr/local/bin/codebase-memory-mcp',
        args: ['--serve'],
        cwd: '/opt/mcp-fixtures/codebase-memory',
      },
    },
  });
}

function gatewayConfigPath(homeDir) {
  return path.join(homeDir, '.memda', 'mcp-gateway.json');
}

test('enableGateway twice: second call skips the write (written:false, mtime/ino unchanged)', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);

  const first = await enableGateway({ homeDir, port: 3458 });
  assert.equal(first.ok, true);
  const configPath = gatewayConfigPath(homeDir);
  const statAfterFirst = fs.statSync(configPath);

  // Second call: nothing changed on disk between calls, so the serialized
  // gateway config must be byte-identical and the write must be skipped.
  const second = await enableGateway({ homeDir, port: 3458 });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyMigrated, true);
  const statAfterSecond = fs.statSync(configPath);

  assert.equal(statAfterSecond.mtimeMs, statAfterFirst.mtimeMs, 'unchanged content must not touch mtime');
  assert.equal(statAfterSecond.ino, statAfterFirst.ino, 'unchanged content must not replace the inode (no atomic-rename write happened)');
});

test('a one-byte difference in the on-disk gateway config triggers a write', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  await enableGateway({ homeDir, port: 3458 });

  const configPath = gatewayConfigPath(homeDir);
  const statBefore = fs.statSync(configPath);
  // Corrupt exactly one byte of the on-disk file (flip the port) so the next
  // enableGateway()'s regenerated content differs from disk by one byte.
  const text = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(configPath, text.replace('3458', '3459'));

  const result = await enableGateway({ homeDir, port: 3458 });
  assert.equal(result.ok, true);
  const statAfter = fs.statSync(configPath);
  assert.notEqual(statAfter.ino, statBefore.ino, 'a content difference must trigger the atomic-rename write (new inode)');
  const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(restored.port, 3458, 'the write must restore the correct (regenerated) content, not the corrupted one');
});

test('a deleted gateway config file triggers a write', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  await enableGateway({ homeDir, port: 3458 });

  const configPath = gatewayConfigPath(homeDir);
  assert.ok(fs.existsSync(configPath));
  fs.rmSync(configPath);
  assert.ok(!fs.existsSync(configPath));

  const result = await enableGateway({ homeDir, port: 3458 });
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(configPath), 'a missing config file must always be (re)written');
});

// ---------------------------------------------------------------------------
// A second enable must be a true no-op for BOTH documents (the
// gateway config AND the client config), and must not fabricate ownership
// recovery. The frozen legacy source threw ReferenceError before the callback, so
// none of this lane could run at all.
// ---------------------------------------------------------------------------

test('a second enable preserves the client config AND gateway config inodes', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');

  const first = await enableGateway({ homeDir, port: 3458 });
  assert.equal(first.migrated, 1);
  const claudeAfterFirst = fs.statSync(claudePath);
  const gatewayAfterFirst = fs.statSync(gatewayConfigPath(homeDir));
  const gatewayTextAfterFirst = fs.readFileSync(gatewayConfigPath(homeDir), 'utf8');

  const second = await enableGateway({ homeDir, port: 3458 });
  assert.equal(second.alreadyMigrated, true);
  assert.equal(second.migrated, 0);

  const claudeAfterSecond = fs.statSync(claudePath);
  const gatewayAfterSecond = fs.statSync(gatewayConfigPath(homeDir));
  assert.equal(claudeAfterSecond.ino, claudeAfterFirst.ino, 'the migrated client config is not rewritten');
  assert.equal(claudeAfterSecond.mtimeMs, claudeAfterFirst.mtimeMs, 'nor touched in mtime');
  assert.equal(gatewayAfterSecond.ino, gatewayAfterFirst.ino, 'the gateway config is byte-identical and not rewritten');
  assert.equal(fs.readFileSync(gatewayConfigPath(homeDir), 'utf8'), gatewayTextAfterFirst);
  // The composed gateway entry carries the DECLARED args/cwd exactly.
  const config = JSON.parse(gatewayTextAfterFirst);
  assert.deepEqual(config.servers['codebase-memory-mcp'].args, ['--serve']);
  assert.equal(config.servers['codebase-memory-mcp'].cwd, '/opt/mcp-fixtures/codebase-memory');
  assert.equal(config.servers['codebase-memory-mcp'].command, '/usr/local/bin/codebase-memory-mcp');
});

test('an explicit lockDir option is honored (undefined lock seams = omitted)', async () => {
  const homeDir = tmpHome();
  seedFixtures(homeDir);
  const lockDir = path.join(homeDir, 'explicit-locks');
  fs.mkdirSync(lockDir, { mode: 0o700 });

  // The declared optional lock seams must be accepted — the frozen source
  // destructured only {homeDir, port} while passing lockDir to the lock, so the
  // whole lane died with ReferenceError before the callback.
  //
  // The call used to pass lockTimeoutMs: 5000, below the lock's
  // production default (DEFAULT_TIMEOUT_MS 10000, lib/client-config-lock.js:48).
  // The uncontended lock is admitted on its first attempt, so the option is left
  // off here and falls back to that default — no test-side deadline.
  const result = await enableGateway({ homeDir, port: 3458, lockDir });
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(path.join(lockDir, 'client-config.sqlite')), 'the mutex lives in the supplied lockDir');

  // undefined means omitted (the default lock location), not a refusal.
  const second = await enableGateway({ homeDir, port: 3458, lockDir: undefined, lockTimeoutMs: undefined });
  assert.equal(second.ok, true);
});

// ---------------------------------------------------------------------------
// The migration's capture settlement. A capture reports a FAILED
// close by RETURNING `{ok:false, issues}` (it does not throw), so the old
// `finally` loop discarded the real cleanup fact in both directions. These
// cases exercise the actual owner behavior: the injected fault is in the real
// `fs` seam the capture already uses, so the observed failure is produced by
// the production close path, not by a mirrored expectation.
// ---------------------------------------------------------------------------

const MIGRATE_MODULE_PATH = require.resolve('../lib/mcp-gateway-migrate');

test('an observed first write followed by refusal cannot claim later planned writes completed', async t => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  const codexPath = path.join(homeDir, '.codex/config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, '[mcp_servers.context7]\ncommand = "/usr/bin/npx"\ncwd = "/repo"\n');
  const originalCodex = fs.readFileSync(codexPath);
  const migrate = loadMigrateWithCapture(capture => (logicalPath, options) => {
    const source = capture(logicalPath, options);
    return { ...source,
      get applied() { return source.applied; },
      get appliedUnknown() { return source.appliedUnknown; },
      replace(text) {
        const result = source.replace(text);
        if (logicalPath === path.join(homeDir, '.claude.json')) {
          assert.equal(result.written, true);
          throw new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
        }
        return result;
      },
    };
  });
  await assert.rejects(migrate.enableGateway({ homeDir, port: 19018 }), error => {
    assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY');
    assert.equal(error.operationCompleted, undefined, 'the known first effect cannot complete the unattempted Codex/gateway plan');
    return true;
  });
  assert.deepEqual(fs.readFileSync(codexPath), originalCodex);
});

// The migrator reaches its capture collaborator through its own `require`, so a
// fresh migrator instance is loaded against a wrapped `captureClientConfigFile`
// that still runs the REAL capture (genuine open/close observations, genuine
// `{ok:false, issues}` returns) with this test's fs fault. No production
// permission flag exists or is needed, and the seam is restored before the
// calling test returns.
function migrationFamilyFiles() {
  const root = path.resolve(__dirname, '..', '..', '..');
  const { manifestOwnership } = require('../../../tools/forwarded-require-sites');
  const logical = require('../../../tools/logical-source');
  const { readPlan } = require('../../../tools/split-file/emit-cjs');
  const entry = path.relative(root, MIGRATE_MODULE_PATH).split(path.sep).join('/');
  const ownership = manifestOwnership({ root });
  assert.ok(!ownership.malformed, 'fresh migrator ownership requires readable manifests');
  const manifest = ownership.manifests.get(entry);
  if (!manifest) {
    assert.doesNotMatch(fs.readFileSync(MIGRATE_MODULE_PATH, 'utf8'), /^\/\/ Split entry loader /m,
      'a generated migrator requires its ownership manifest');
    return [MIGRATE_MODULE_PATH];
  }
  const { plan, planSha256 } = readPlan(path.join(root, logical.planPathFor(entry)));
  assert.equal(manifest.version, 1);
  assert.equal(plan.version, 1);
  assert.equal(manifest.kind, 'cjs');
  assert.equal(plan.kind || 'cjs', 'cjs');
  assert.equal(plan.entry, entry);
  assert.equal(manifest.planSha256, planSha256, 'fresh migrator must bind the current plan');
  const layout = plan.layout;
  assert.ok(layout && typeof layout.dir === 'string' && !path.posix.isAbsolute(layout.dir)
    && layout.dir !== '.' && !layout.dir.startsWith('../') && path.posix.normalize(layout.dir) === layout.dir);
  const expected = [entry, path.posix.join(layout.dir, layout.state || 'state.js'),
    ...(plan.parts || []).map(part => path.posix.join(layout.dir, layout.parts || 'parts', part.id + '.js')),
    ...(plan.init || []).map(part => path.posix.join(layout.dir, layout.init || 'init', part.id + '.js'))];
  assert.deepEqual(manifest.files, expected, 'fresh migrator requires the exact ordered canonical family');
  assert.equal(manifest.state, expected[1]);
  assert.equal(new Set(expected).size, expected.length);
  for (const file of expected) {
    assert.ok(file && !path.posix.isAbsolute(file) && !file.startsWith('../') && path.posix.normalize(file) === file,
      'fresh migrator members must remain inside the repository');
    assert.deepEqual(ownership.claimants.get(file), [entry], 'fresh migrator members must have a unique owner');
    assert.ok(fs.statSync(path.join(root, file)).isFile());
  }
  return expected.map(file => path.join(root, file));
}

function loadMigrateWithCapture(wrap) {
  const realExports = require('../lib/client-config-lock');
  const lockPath = require.resolve('../lib/client-config-lock');
  const owned = new Set(migrationFamilyFiles());
  const saved = new Map([...owned].map(file => [file, { present: Object.hasOwn(require.cache, file), value: require.cache[file] }]));
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (typeof request === 'string' && request.startsWith('.') && parent && owned.has(parent.filename)
      && Module._resolveFilename(request, parent, isMain) === lockPath) {
      return Object.assign({}, realExports, { captureClientConfigFile: wrap(realExports.captureClientConfigFile) });
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    for (const file of owned) delete require.cache[file];
    return require('../lib/mcp-gateway-migrate');
  } finally {
    Module._load = originalLoad;
    for (const file of owned) {
      delete require.cache[file];
      if (saved.get(file).present) require.cache[file] = saved.get(file).value;
    }
  }
}

// The captured sources hold their admitted PARENT DIRECTORY (`<home>` itself,
// for the client files and — before the snapshot — the gateway config). The
// lock's own guards live under the separate lock dir, so failing exactly those
// parent closes faults the capture settlement and nothing else. `failRenameTo`
// additionally makes the physical replacement of one target fail with a RAW
// error that never moved anything — the migrate body then sees a raw failure.
function captureFsFault(homeDir, { failRenameTo } = {}) {
  const realHome = fs.realpathSync(homeDir);
  const openedFor = new Map();
  const attempts = new Map();
  return {
    attempts,
    ops: {
      openSync(target, ...rest) {
        const fd = fs.openSync(target, ...rest);
        openedFor.set(fd, String(target));
        return fd;
      },
      closeSync(fd) {
        const target = openedFor.get(fd);
        attempts.set(target, (attempts.get(target) || 0) + 1);
        if (target === realHome) {
          fs.closeSync(fd); // the real descriptor is released; the OBSERVATION still fails
          const error = new Error('EBADF: injected capture close failure');
          error.code = 'EBADF';
          throw error;
        }
        return fs.closeSync(fd);
      },
      renameSync(from, to) {
        if (failRenameTo && String(to) === failRenameTo) {
          const error = new Error('EACCES: injected rename failure');
          error.code = 'EACCES';
          throw error; // nothing moved: the raw failure reaches the migrate body
        }
        return fs.renameSync(from, to);
      },
    },
  };
}

function captureUsing(fault) {
  return (capture) => (logicalPath, options) => capture(logicalPath, Object.assign({}, options, { fsOps: fault.ops }));
}

test('an enable whose capture close RETURNS failure rejects LOCK_CLEANUP_REQUIRED with operationCompleted:true', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  const fault = captureFsFault(homeDir);
  const migrate = loadMigrateWithCapture(captureUsing(fault));

  await assert.rejects(migrate.enableGateway({ homeDir, port: 3458 }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED');
    assert.equal(error.operationCompleted, true, 'the configuration work DID complete');
    assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
    return true;
  });

  // The body genuinely completed before the settlement failure: the migrated
  // client config and the composed gateway config are both on disk.
  const claude = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.equal(claude.mcpServers['codebase-memory-mcp'].type, 'http');
  assert.ok(fs.existsSync(gatewayConfigPath(homeDir)));
  assert.ok(fault.attempts.get(fs.realpathSync(homeDir)) >= 3, 'every acquired capture was still settled');
});

test('a body failure plus a cleanup failure preserves the SAFE primary code and merges the observation', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  // A managed entry the shared leaf cannot admit (relative command, no proven
  // context): the enable body refuses with a fixed CONTEXT_UNSUPPORTED.
  writeClaudeJson(homeDir, { mcpServers: { 'codebase-memory-mcp': { command: 'codebase-memory-mcp' } } });
  const fault = captureFsFault(homeDir);
  const migrate = loadMigrateWithCapture(captureUsing(fault));

  await assert.rejects(migrate.enableGateway({ homeDir, port: 3458 }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
      'a cleanup-only success must never replace the real primary');
    assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
    return true;
  });
  assert.ok(fault.attempts.get(fs.realpathSync(homeDir)) >= 3, 'a failed body still settles every capture');
});

test('a RAW body failure with a cleanup failure too becomes the safe UPDATE_FAILED, never a cleanup-only verdict', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  // The claude replacement fails with a RAW fs error that moved nothing, so the
  // body fails with an unclassified value WHILE the close fault below also
  // makes settlement fail. The raw primary must be converted to the fixed
  // UPDATE_FAILED (never exported, never replaced by a cleanup-only success),
  // and the cleanup observation must still be merged in.
  const fault = captureFsFault(homeDir, { failRenameTo: path.join(fs.realpathSync(homeDir), '.claude.json') });
  const migrate = loadMigrateWithCapture(captureUsing(fault));

  await assert.rejects(migrate.enableGateway({ homeDir, port: 3458 }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.equal(error.cause, undefined, 'the raw primary is never exported as a cause');
    assert.doesNotMatch(error.message, /EACCES|injected/);
    assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
    return true;
  });
});

test('a disable whose capture close RETURNS failure rejects LOCK_CLEANUP_REQUIRED (operationCompleted:true)', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  const fault = captureFsFault(homeDir);
  const migrate = loadMigrateWithCapture(captureUsing(fault));

  await assert.rejects(migrate.disableGateway({ homeDir }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED');
    assert.equal(error.operationCompleted, true);
    assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
    return true;
  });
});

test('one source THROWING on close never prevents the remaining acquired sources from being settled', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);

  const closes = [];
  const migrate = loadMigrateWithCapture((capture) => (logicalPath, options) => {
    const source = capture(logicalPath, options);
    const realClose = source.close;
    const index = closes.length;
    closes.push({ target: source.targetPath, calls: 0 });
    source.close = () => {
      closes[index].calls += 1;
      const observation = realClose(); // the REAL settlement still happens
      if (index === 0) throw new Error('injected close throw');
      return observation;
    };
    return source;
  });

  await assert.rejects(migrate.enableGateway({ homeDir, port: 3458 }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED');
    assert.equal(error.operationCompleted, true);
    assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'UNAVAILABLE' }],
      'a thrown close is an unrepresentable observation, reported as the fixed fallback row');
    return true;
  });

  assert.equal(closes.length, 3, 'all three captures were acquired');
  for (const entry of closes) assert.equal(entry.calls, 1, `source ${entry.target} was settled exactly once`);
});

// ---------------------------------------------------------------------------
// Disable PLANS every restore before the first
// physical write, so a planning refusal has zero effect (proved in
// mcp-gateway-migrate.test.js against the Codex proof), and a failure that
// really does land mid-sequence reports honest progress.
//
// Here the FIRST document (claude.json) is really restored and the SECOND
// (Codex) then refuses. The reported code must be the fixed PARTIAL_APPLY —
// never OWNERSHIP_LOST's "...nothing was changed" — and it must NOT claim
// `operationCompleted`. The partial state it leaves behind is asserted directly.
// ---------------------------------------------------------------------------

test('a disable whose second restoration fails reports partial application after the first changed', async (t) => {
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  const claudePath = path.join(homeDir, '.claude.json');
  const codexPath = path.join(homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, '[mcp_servers."context7"]\ncommand = "/opt/homebrew/bin/npx"\nargs = []\ncwd = "/repo"\n');

  await enableGateway({ homeDir, port: 3458 });
  const claudeRouted = fs.readFileSync(claudePath, 'utf8');
  const codexRouted = fs.readFileSync(codexPath, 'utf8');
  assert.match(claudeRouted, /"type": "http"/, 'the enable really routed claude.json');
  assert.match(codexRouted, /url = "http:\/\/127\.0\.0\.1:3458\/mcp\/context7"/, 'the enable really routed Codex');

  let firstRestored = false;
  const closeCalls = [];
  const migrate = loadMigrateWithCapture(capture => (logicalPath, options) => {
    const source = capture(logicalPath, options);
    return Object.assign({}, source, {
      replace(text) {
        if (logicalPath === codexPath) {
          firstRestored = !fs.readFileSync(claudePath, 'utf8').includes('"type": "http"');
          throw new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
        }
        return source.replace(text);
      },
      // The REAL settlement still runs: every acquired capture is closed once.
      close() {
        closeCalls.push(logicalPath);
        return source.close();
      },
    });
  });

  await assert.rejects(migrate.disableGateway({ homeDir }), (error) => {
    assert.equal(firstRestored, true, 'the first document really was restored before the second failed');
    assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY');
    assert.equal(error.operationCompleted, undefined);
    return true;
  });

  // A genuine partial application stays visible: claude.json IS restored, and
  // the Codex document is still exactly what the enable wrote.
  assert.equal(fs.readFileSync(claudePath, 'utf8').includes('"type": "http"'), false);
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexRouted);
  assert.deepEqual(closeCalls.slice().sort(), [claudePath, codexPath].sort(),
    'both real captures were settled exactly once on the partial path');
});

test('fresh capture fixture reaches real split collaborators and restores exactly its previous family cache', async t => {
  const files = migrationFamilyFiles();
  const saved = new Map(files.map(file => [file, require.cache[file]]));
  const savedLoad = Module._load;
  const original = require('../lib/mcp-gateway-migrate');
  const homeDir = tmpHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  seedFixtures(homeDir);
  let captures = 0;
  const realLockExports = require('../lib/client-config-lock');
  const injected = loadMigrateWithCapture(capture => {
    assert.equal(require('../lib/client-config-lock'), realLockExports,
      'an unrelated parent requiring the same target must not be intercepted');
    return (...args) => {
      captures++;
      return capture(...args);
    };
  });
  assert.notEqual(injected.enableGateway, original.enableGateway, 'the fixture must receive fresh family functions');
  assert.equal(Module._load, savedLoad);
  for (const file of files) assert.equal(require.cache[file], saved.get(file), file + ': original cache entry restored');
  const result = await injected.enableGateway({ homeDir, port: 19018 });
  assert.equal(result.ok, true);
  assert.ok(captures > 0, 'the real capture collaborator was actually wrapped');
  assert.equal(require('../lib/mcp-gateway-migrate'), original);
  for (const file of files) assert.equal(require.cache[file], saved.get(file), file + ': later work must not overwrite restored cache');
  const beforeThrow = new Map(files.map(file => [file, require.cache[file]]));
  assert.throws(() => loadMigrateWithCapture(() => { throw new Error('fixture-wrap-refusal'); }), /fixture-wrap-refusal/);
  assert.equal(Module._load, savedLoad, 'a failed fresh load must restore the interception');
  for (const file of files) assert.equal(require.cache[file], beforeThrow.get(file), file + ': failed load restores old entries');
});
