'use strict';

// The sqlite-driver repair path used to spawn real `npm rebuild`/`npm install`
// as a CHILD OF `node --test` processes whenever `require('better-sqlite3')`
// failed inside a worktree (e.g. a missing node_modules symlink) — writing
// through the symlink into the primary checkout's node_modules and rewriting
// its package.json/package-lock.json. This file proves `defaultRepairRunner`
// (the ONLY function that spawns npm) now refuses to run (1) from a test
// process and (2) into a shared/symlinked node_modules tree, and that neither
// guard ever calls execFileSync — see lib/sqlite-driver.js `isTestProcess` /
// `hasSharedNodeModules`.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
// These module-path variables were
// invisible to the static require graph -- literal specifiers below resolve
// to the exact same files, no behaviour change.

let cleanupFns = [];

function mkDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sqlite-repair-refusal-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Reload lib/sqlite-driver.js fresh with child_process.execFileSync stubbed
// BEFORE the module's own top-level `const { execFileSync } = require('child_process')`
// destructure runs, so the stub is what defaultRepairRunner would actually call
// if a guard failed to refuse.
function loadDriverWithStubbedExecFileSync() {
  delete require.cache[require.resolve('../lib/sqlite-driver.js')];
  const calls = [];
  const original = childProcess.execFileSync;
  childProcess.execFileSync = (...args) => {
    calls.push(args);
    throw new Error('TEST GUARD: execFileSync must never be called from this test');
  };
  cleanupFns.push(() => {
    childProcess.execFileSync = original;
    delete require.cache[require.resolve('../lib/sqlite-driver.js')];
  });
  const sqliteDriver = require('../lib/sqlite-driver.js');
  return { sqliteDriver, calls };
}

const missingModuleError = Object.assign(
  new Error("Cannot find module 'better-sqlite3'"),
  { code: 'MODULE_NOT_FOUND' }
);

afterEach(() => {
  for (const fn of cleanupFns.splice(0)) fn();
  cleanupFns = [];
  delete process.env.CTM_DATA_DIR;
});

describe('sqlite-driver repair refusal', () => {
  it('refuses to spawn npm from a test process (NODE_TEST_CONTEXT is set by node --test itself)', () => {
    const dataDir = mkDataDir();
    process.env.CTM_DATA_DIR = dataDir;
    const { sqliteDriver, calls } = loadDriverWithStubbedExecFileSync();
    sqliteDriver.resetSqliteDriverForTests();

    assert.ok(process.env.NODE_TEST_CONTEXT, 'sanity: node --test stamps NODE_TEST_CONTEXT on this very process');

    let threw = null;
    try {
      sqliteDriver.loadSqliteDriver({
        forceReload: true,
        source: 'test',
        requireFn() { throw missingModuleError; },
      });
    } catch (error) {
      threw = error;
    }

    assert.ok(threw, 'loadSqliteDriver must throw when the repair is refused');
    assert.equal(threw.code, 'CTM_SQLITE_DRIVER_UNAVAILABLE');
    assert.match(threw.message, /repair refused: test process/);
    assert.equal(calls.length, 0, 'npm must never be spawned when the guard refuses');
  });

  it('refuses to spawn npm into a shared/symlinked node_modules tree (even with test-process env stripped)', () => {
    // Build the tree the guard must refuse to write through -- a project root whose
    // node_modules is a symlink into another checkout -- as a tmpdir fixture, so the
    // proof does not depend on whether THIS checkout's node_modules is a symlink (it
    // is a real directory in the primary checkout and in most worktrees). Strip the
    // test-process signals from a COPY of env (passed via the injected `env` option)
    // so this test exercises the shared-tree guard specifically, independent of the
    // test-process guard.
    const strippedEnv = { ...process.env };
    delete strippedEnv.NODE_TEST_CONTEXT;
    delete strippedEnv.CTM_TEST_HERMETIC;

    const fixtureRoot = mkDataDir();
    fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(fixtureRoot, 'node_modules'), 'dir');
    assert.ok(fs.lstatSync(path.join(fixtureRoot, 'node_modules')).isSymbolicLink(), 'sanity: fixture node_modules is a symlink');

    const dataDir = mkDataDir();
    process.env.CTM_DATA_DIR = dataDir;
    const { sqliteDriver, calls } = loadDriverWithStubbedExecFileSync();
    sqliteDriver.resetSqliteDriverForTests();

    let threw = null;
    try {
      sqliteDriver.loadSqliteDriver({
        forceReload: true,
        source: 'test',
        env: strippedEnv,
        projectRoot: fixtureRoot,
        requireFn() { throw missingModuleError; },
      });
    } catch (error) {
      threw = error;
    }

    assert.ok(threw, 'loadSqliteDriver must throw when the repair is refused');
    assert.equal(threw.code, 'CTM_SQLITE_DRIVER_UNAVAILABLE');
    assert.match(threw.message, /repair refused: shared node_modules/);
    assert.equal(calls.length, 0, 'npm must never be spawned when the guard refuses');
  });

  it('leaves the injected-repairRunner path untouched (db-hardening.test.js:106-147 contract)', () => {
    const dataDir = mkDataDir();
    process.env.CTM_DATA_DIR = dataDir;
    const sqliteDriver = require('../lib/sqlite-driver.js');
    sqliteDriver.resetSqliteDriverForTests();

    let repairCount = 0;
    let requireCount = 0;
    class FakeDatabase {
      pragma() { return [{ quick_check: 'ok' }]; }
      close() {}
    }
    const driver = sqliteDriver.loadSqliteDriver({
      forceReload: true,
      source: 'test',
      requireFn() {
        requireCount += 1;
        if (requireCount === 1) throw missingModuleError;
        return FakeDatabase;
      },
      repairRunner() {
        repairCount += 1;
        return { ok: true, action: 'injected repair', attempts: [{ label: 'injected', ok: true }] };
      },
    });

    assert.equal(driver, FakeDatabase);
    assert.equal(repairCount, 1, 'an injected repairRunner must still run — the guards only live in defaultRepairRunner');
  });

  it('buildRepairCommands: install commands carry --no-save, rebuild commands do not', () => {
    const sqliteDriver = require('../lib/sqlite-driver.js');
    const commands = sqliteDriver.buildRepairCommands('^11.0.0');

    const installCommands = commands.filter((c) => c.args[0] === 'install');
    const rebuildCommands = commands.filter((c) => c.args[0] === 'rebuild');

    assert.ok(installCommands.length > 0, 'sanity: at least one install command exists');
    assert.ok(rebuildCommands.length > 0, 'sanity: at least one rebuild command exists');
    for (const command of installCommands) {
      assert.ok(command.args.includes('--no-save'), `install command must carry --no-save: ${command.label}`);
    }
    for (const command of rebuildCommands) {
      assert.ok(!command.args.includes('--no-save'), `rebuild command must NOT carry --no-save: ${command.label}`);
    }
  });

  it('defaultRepairRunner refuses directly (unit-level, no loadSqliteDriver wrapper) and spawns nothing', () => {
    const { sqliteDriver, calls } = loadDriverWithStubbedExecFileSync();
    const result = sqliteDriver.defaultRepairRunner(missingModuleError, {});
    assert.equal(result.ok, false);
    assert.ok(result.attempts.some((a) => /repair refused: test process/.test(a.label)));
    assert.equal(calls.length, 0);
  });
});
