'use strict';

// Shared `withTestHome()` + `skipIfNo*()`
// vocabulary, required directly by both projects' tests/helpers/lib-test-home.js thin
// re-exports (same pattern as tools/lib-env-flags-core.js, tools/quarantine-lib.js).
//
// withTestHome(t, { seed }) gives a test its OWN per-test tmp home directory
// (auto-removed via t.after), independent of whatever HOME the runner's child env
// set (fake by default now) -- for a test that wants to control/inspect a
// realistic-looking $HOME without touching the runner-level tmp root every other
// test in the same file shares. `seed` copies named fixture files/dirs into the new
// home before the test body runs, for a test that needs "a home with some existing
// config" rather than a bare empty directory.
//
// tempDataDir(t, prefix) is `node:test`'s
// missing `t.TempDir()`: a framework-owned, `.memda-disposable`-tagged data dir under os.tmpdir(),
// never adopted from the environment.
//
// skipIfNo*(t, ...) is the "environment gap" vocabulary: every existing ad-hoc `if (missingThing) { console.log('SKIP...'); return;
// }` / `process.exit(0)` silent-skip becomes one of these, so a skip for a missing
// dependency/credential/binary always PRINTS its reason and is visible to `node
// --test`'s own skip accounting (t.skip(reason)) rather than reading as an
// unattributed pass. These are AUDITED skips (counted separately from a
// silent skip, which is a lint failure).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function withTestHome(t, { seed } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-home-')));
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-home-data-')));
  if (seed && typeof seed === 'object') {
    for (const [relPath, content] of Object.entries(seed)) {
      const dest = path.join(home, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (typeof content === 'string') {
        fs.writeFileSync(dest, content);
      } else if (content && content.copyFrom) {
        fs.cpSync(content.copyFrom, dest, { recursive: true });
      }
    }
  }
  const gitEnv = {
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  if (t && typeof t.after === 'function') {
    t.after(() => {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
  }
  return { home, dataDir, gitEnv };
}

/** The tag a `tempDataDir(t)` directory carries. The
 *  inverted CACHEDIR.TAG idea: only a dir with this tag is known-disposable. */
const DISPOSABLE_TAG = '.memda-disposable';

/** A disposable data dir owned by the test: realpath(mkdtemp(os.tmpdir()/prefix)), tagged with
 *  `.memda-disposable` (JSON {pid, createdAt}), removed in t.after(). Never reads env. */
function tempDataDir(t, prefix = 'memda-test-data-') {
  if (!t || typeof t.after !== 'function') {
    throw new TypeError('tempDataDir(t): t must be a node:test context exposing after()');
  }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.writeFileSync(
    path.join(dir, DISPOSABLE_TAG),
    `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`,
  );
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

// A single reason-carrying skip -- prefers node:test's own t.skip() (marks the test
// SKIPPED in the TAP/reporter output, distinct from a pass) when a test context is
// given; otherwise prints and returns a boolean so a caller outside a `test(...)`
// callback (e.g. a top-level `if (skipIfNoNetwork()) return;` guard) can still branch.
function reportSkip(t, reason) {
  if (t && typeof t.skip === 'function') {
    t.skip(reason);
    return true;
  }
  process.stdout.write(`SKIP ${reason}\n`);
  return true;
}

function hasNetwork() {
  // Hermetic tests run with CTM_NETWORK_MODE=local-only (external-network-guard.js)
  // -- "no network" here means the guard is armed, not a live connectivity probe
  // (which would itself be non-hermetic and slow).
  return process.env.CTM_NETWORK_MODE !== 'local-only' && process.env.MEMDA_RUN_E2E === '1';
}

function skipIfNoNetwork(t) {
  if (hasNetwork()) return false;
  return reportSkip(t, 'no live network (CTM_NETWORK_MODE=local-only or MEMDA_RUN_E2E unset) -- audited skip, not a silent one');
}

function hasSqliteVec(rootDir = process.cwd()) {
  try {
    require.resolve('sqlite-vec', { paths: [rootDir] });
    return true;
  } catch {
    /* expected: require.resolve throws MODULE_NOT_FOUND when the optional native
       dep isn't installed -- that IS the signal this function exists to detect. */
    return false;
  }
}

function skipIfNoSqliteVec(t, rootDir) {
  if (hasSqliteVec(rootDir)) return false;
  return reportSkip(t, 'sqlite-vec not installed -- audited skip, not a silent one');
}

function hasAgentBin(name) {
  const result = spawnSync('which', [name], { encoding: 'utf8' });
  return result.status === 0 && !!(result.stdout || '').trim();
}

function skipIfNoAgentBin(t, name) {
  if (hasAgentBin(name)) return false;
  return reportSkip(t, `agent binary "${name}" not found on PATH -- audited skip, not a silent one`);
}

function hasBrowser() {
  // CTM_TEST_URL is exported by the e2e phase once it has started a dev instance
  // -- a puppeteer-driving test's own presence check.
  return !!process.env.CTM_TEST_URL;
}

function skipIfNoBrowser(t) {
  if (hasBrowser()) return false;
  return reportSkip(t, 'CTM_TEST_URL not set (e2e phase did not start a dev instance) -- audited skip, not a silent one');
}

module.exports = {
  withTestHome,
  tempDataDir,
  DISPOSABLE_TAG,
  reportSkip,
  hasNetwork,
  skipIfNoNetwork,
  hasSqliteVec,
  skipIfNoSqliteVec,
  hasAgentBin,
  skipIfNoAgentBin,
  hasBrowser,
  skipIfNoBrowser,
};
