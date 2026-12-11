'use strict';

// Hermetic test environment.
//
// CTM is normally developed from a shell SPAWNED BY the primary instance, which
// inherits the primary's launchd environment (CTM_DATA_DIR, CTM_SESSION_ROWS,
// CTM_DUAL_WRITE_BLOB, MEMDA_*, ...). Those flags change storage behavior, so a
// suite that assumes defaults goes red for reasons that have nothing to do with
// the code under test — and worse, an inherited CTM_DATA_DIR=~/.memda/data points
// any bare initDb() at the LIVE primary database.
//
// Preloaded via `node --require ./tests/env-guard.js --test` (see the npm
// "test" script) so every test process starts from a known-clean baseline. Tests
// that genuinely exercise a flag still set it explicitly in their own before().
//
// We DELETE rather than overwrite so a test reading process.env sees "unset"
// (the production default), and so an isolated data dir is never silently shared.
//
// WORKER THREADS: Node propagates --require to worker threads. Re-running this
// guard in a worker would NUKE flags the parent test had just set to exercise a
// legacy path (CTM_DUAL_WRITE_SESSION_MESSAGES, etc.) — the worker spawns AFTER
// the parent set them, then env-guard immediately deletes them. Skip in workers:
// they inherit the already-clean parent env at spawn time, plus whatever the
// test set.

// A test child whose runner was SIGKILLed (tool-call timeout) can keep spinning — a
// dead parent cannot kill its children, so the CHILD watches its parent. Unref'd so it
// never keeps an otherwise-finished test alive; exits 75 (EX_TEMPFAIL) once re-parented.
// CTM_TEST_PARENT_WATCHDOG_MS is a test seam for the interval only (default 2000).
(function installParentDeathWatchdog() {
  let inWorker = false;
  try { inWorker = !require('node:worker_threads').isMainThread; } catch { /* keep false */ }
  if (inWorker) return;
  // One implementation for runner and leaf:
  // it also exits a child orphaned before it loaded, which `ppid === 1` misses under a
  // Linux subreaper. A leaf watches even with a TTY stdin, as this guard always has.
  require('../../../tools/lib-test-parent-watchdog.js').installParentDeathWatchdog({ label: 'env-guard', skipTty: false });
})();

let inWorkerThread = false;
try { inWorkerThread = !require('node:worker_threads').isMainThread; } catch { /* keep false */ }

if (!inWorkerThread) {
  // data directories — must never default to the live primary. Stripped
  // separately from STRIP below: this guard rides
  // NODE_OPTIONS --require into every spawned server child too (see
  // tools/lib-test-env.js's CTM_ENV_GUARD_PATH), so a boot-smoke test that hands
  // its child an explicit CTM_DATA_DIR/MEMDA_DATA_DIR gets it stripped right
  // back out by THIS SAME FILE re-running inside that child — the child then
  // falls back to lib/data-dir.js's os.homedir()-relative default, which under
  // the fake-HOME env (tools/lib-test-env.js sets HOME to <tmpRoot>/home) lands
  // every concurrent child of the SAME test run on one shared DB file.
  //
  // Fix: after stripping (the primary's real value can never leak through),
  // give the child a fresh, private data dir of its own — unless the test
  // itself set CTM_TEST_CHILD_DATA_DIR, in which case that exact path is
  // honored verbatim and none of the three keys are touched at all (a test
  // that wants deterministic, shared-with-parent storage opts in explicitly).
  const DATA_DIR_KEYS = ['CTM_DATA_DIR', 'MEMDA_DATA_DIR'];
  const explicitChildDataDir = process.env.CTM_TEST_CHILD_DATA_DIR;
  const dataDirStripped = [];
  if (explicitChildDataDir) {
    process.env.CTM_DATA_DIR = explicitChildDataDir;
  } else {
    for (const key of DATA_DIR_KEYS) {
      if (process.env[key] !== undefined) {
        dataDirStripped.push(key);
        delete process.env[key];
      }
    }
    const os = require('node:os');
    const path = require('node:path');
    const fs = require('node:fs');
    const perChildDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-child-data-'));
    process.env.CTM_DATA_DIR = perChildDataDir;
    // The host TMPDIR has no sweep, so one of these per test process would accumulate entries
    // without bound. Nothing reads the path after THIS process exits -- it is
    // minted here, handed to children through the env, and a test that wants a dir it can inspect
    // afterwards opts in with CTM_TEST_CHILD_DATA_DIR (the branch above, whose path it owns).
    process.once('exit', () => {
      try {
        fs.rmSync(perChildDataDir, { recursive: true, force: true });
      } catch { /* expected: best-effort cleanup at exit -- a locked/busy entry must not change the exit code */ }
    });
  }

  const STRIP = [
    // storage / migration behavior flags
    'CTM_SESSION_ROWS',
    'CTM_DUAL_WRITE_BLOB',
    'CTM_DUAL_WRITE_SESSION_MESSAGES',
    'CTM_RETIRE_LEGACY_STORES',
    'CTM_KEEP_LEGACY_STORES',
    'CTM_STRUCTURED_CAPTURE',
    // runtime/role wiring that only makes sense for the live server
    'CTM_APPROVAL_HOOK',
    'CTM_MANAGED_BY_LAUNCHD',
    'CTM_PROCESS_ROLE',
    // A test process spawned from a Memda tool process inherits this role, and
    // db.js's assertNoForeignSqliteOwner then refuses every embedded CTM DB open
    // (SQLITE_OWNER_VIOLATION). The suite IS the CTM owner, not a foreign host.
    'MEMDA_PROCESS_ROLE',
    'MEMDA_SQLITE_STORAGE_POLICY',
  ];

  // Only STRIP-list hits are genuinely "inherited primary env" worth a log line.
  // dataDirStripped is EXPECTED on every nested spawn (a parent env-guard run
  // just set CTM_DATA_DIR for itself; this re-run strips that own-set value
  // again to mint a private child dir) -- logging it here pollutes stdout of
  // any test harness that spawns a plain node child and JSON.parse()s its output.
  const stripped = [];
  for (const key of STRIP) {
    if (process.env[key] !== undefined) {
      stripped.push(key);
      delete process.env[key];
    }
  }
  if (stripped.length && !process.env.CTM_TEST_ENV_GUARD_QUIET) {
    console.log('[test-env-guard] cleared inherited primary env: ' + stripped.join(', '));
  }

  // Fleet-managed system Git configuration can install executable hooks for
  // every repository on the host. Fixture repositories must not inherit those
  // hooks: a plain `git commit` in a unit test would otherwise run host policy
  // code (and its runtime-config network requests) outside Node's socket guard.
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  // CRITICAL: git exports GIT_DIR/
  // GIT_WORK_TREE/GIT_INDEX_FILE/etc into every process it spawns, including a hook
  // that eventually runs this test process. ANY test that spawns its own `git`
// subprocess against a tmpdir fixture (mkRepo()-style helpers) inherits
// process.env by default -- a leaked GIT_DIR would make
// `git init`/`git add .`/`git commit` in a test's fixture directory silently
// operate on the REAL repo instead of the fixture. Stripped here, once, for every CTM test
  // process (this guard is `--require`d before any test file's own code runs) --
  // the SAME structural fix as buildChildEnvWithNetworkGuard's GIT_CONTEXT_ENV_KEYS
  // scrub one process boundary up, so a leaked GIT_DIR can never survive to reach
  // an individual test file's own `git` calls, whether they use a shared helper or
  // not.
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY',
    'GIT_COMMON_DIR',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) {
    delete process.env[key];
  }

  process.env.CTM_NETWORK_MODE = 'local-only';
  process.env.CTM_NETWORK_GUARD_CONTEXT = 'ctm-tests';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
  require('@memda/shared/network/external-network-guard');
}
