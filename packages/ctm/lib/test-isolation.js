'use strict';
// Derives an isolated data dir for e2e/integration tests. Never reads
// env.CTM_DATA_DIR (or any inherited env) -- a shell spawned from a CTM tab
// inherits the primary's CTM_DATA_DIR, and treating that as a hint is
// exactly the hazard this module exists to close. The `env` parameter is
// accepted so call sites read naturally but is deliberately ignored.
const os = require('node:os');
const path = require('node:path');
// The shared marker walk, so this
// module's own name-based home rules are backed by "does the data carry its own identity".
const { isProtected } = require('@memda/shared/live-data-guard');
// The brand table (packages/installer/lib/brand.js): the current home name AND the legacy one, which the oss
// export never renames. Loaded OPTIONALLY -- a tree that carries no table keeps the current-brand
// literal below, so the rule is never weaker than it is today. The LEGACY name is never spelt here.
let BRAND = null;
try {
  BRAND = require('create-memda/lib/brand.js');
} catch (error) {
  // HANDLE: no table in this tree (a payload fragment copied without it) -- the literal below still
  // refuses this build's own home.
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

/** This build's home directory name: a literal the export renames, so it is never legacy residue. */
const CURRENT_HOME_DIR_NAME = '.memda';

function realTmp(tmpdir) {
  return path.resolve(tmpdir || os.tmpdir());
}

function assertIsolatedPath(candidate, { tmpdir } = {}) {
  // An empty/non-string candidate must never fall through to path.resolve('') --
  // that resolves to process.cwd(), which could spuriously pass (or fail) depending on
  // where the test runner happens to be invoked from. Reject it outright instead.
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const resolved = path.resolve(candidate);
  const tmp = realTmp(tmpdir);
  if (!resolved.startsWith(tmp + path.sep) && resolved !== tmp) return false;
  // Also reject a path that IS a data home itself (a trailing segment with no child), not
  // just one with a real subpath underneath it. Both brands count: this build's home and the
  // pre-rename home (brand.js LEGACY), which the migration leaves on disk as the rollback point.
  const homeNames = [...new Set([
    CURRENT_HOME_DIR_NAME,
    ...(BRAND ? [BRAND.CURRENT.homeDirName, BRAND.LEGACY.homeDirName] : []).filter(Boolean),
  ])];
  if (resolved.split(/[\\/]/).some((segment) => homeNames.includes(segment))) return false;
  // The shared marker walk on top of the name-based rules above --
  // a live data dir at any configured location (not just under a home dir) is not isolated.
  // Delegates to the guard's boolean predicate (this function returns booleans; it never throws).
  if (isProtected(resolved).protected) return false;
  return true;
}

function resolveIsolatedDataDir({ tmpdir, tag } = {}) {
  const tmp = realTmp(tmpdir);
  const dir = path.join(tmp, `ctm-${String(tag || process.pid)}`);
  if (!assertIsolatedPath(dir, { tmpdir: os.tmpdir() })) {
    throw new Error(`isolated data dir must live under os.tmpdir(): ${dir}`);
  }
  return dir;
}

function isolatedHomeFor(dataDir) {
  return path.join(dataDir, 'home');
}

module.exports = { resolveIsolatedDataDir, assertIsolatedPath, isolatedHomeFor };
