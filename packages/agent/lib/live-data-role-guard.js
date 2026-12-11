'use strict';

// "A DB write lock has an identified, bounded
// holder" also means the DATA DIR itself has an identified, legitimate owner.
// A process with NO MEMDA_PROCESS_ROLE opening a dir whose realpath is
// ~/.memda/live-data is refused — that role is set by every legitimate
// daemon-side opener, so this never refuses production traffic:
//   - agent.js:1                              MEMDA_PROCESS_ROLE = 'memda-daemon' (default)
//   - server.js:2                             MEMDA_PROCESS_ROLE = 'memda-daemon' (default)
//   - bin/memda-mcp-stdio.js:16                'memda-mcp-stdio'
//   - lib/brain-owner-worker-client.js:42      'brain-owner-worker'
//   - lib/brain-read-pool-client.js:113        'brain-query-service'
//   - lib/runtime-worker-pool.js:125           'memda-runtime-worker'
//   - lib/worker-thread-pool.js:163            `${this.name}-worker` (defaults to caller's own role)
//   - lib/runtime-process-pool.js:73           this.role (pool-specific, always set)
//   - lib/event-loop-watchdog-client.js:95     'event-loop-watchdog'
//   - lib/telemetry-process-client.js:39       'memda-telemetry-process'
//   - lib/mcp-gateway-client.js:236            'memda-mcp-gateway-process'
//   - lib/coding-journal-writer-child-client.js:34  'coding-journal-writer-child'
//   - lib/action-memory-writer-client.js:236   'action-memory-writer'
//   - skills/internal-skill-registry.js:43     `memda-bundled-skill:${name}`
//   - hooks/session-memory.js:243              'session-ingest-child'
// The "owner?" column of that
// table — only 'memda-daemon' and 'brain-owner-worker' may take the MIGRATING
// (read-write) open. Every other role above is read-only and routes its writes
// through the owner IPC bridge (lib/parent-brain-owner-client.js) or the
// daemon's HTTP API. (Bundled skills have no write path at all since Listening
// was deleted.) This is
// path-independent: a role-bearing non-owner may not migrate ANY brain db, not
// just the live one, because the child loads whatever code is on disk while the
// daemon that owns the file is still running older code.
//
// Complements packages/shared/sqlite-owner-guard.js's assertNoForeignSqliteOwner (which
// blocks a CTM-owned shell via CTM_PROCESS_ROLE, opposite polarity — "blocked
// when SET") with the same SQLITE_OWNER_VIOLATION error code: this one blocks a
// role-LESS process. `opts.liveDataDir` is a DI seam so tests never touch the
// real ~/.memda/live-data (see tests/brain-live-data-guard.test.js).

const fs = require('node:fs');
const path = require('node:path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

// The only two roles allowed to run migrations.
const OWNER_ROLES = new Set(['memda-daemon', 'brain-owner-worker']);

function _auditedRepairSwitchOn(env) {
  return /^(1|true|yes|on)$/i.test(String(env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '').trim());
}

/** 'owner' (may migrate; read-write open) or 'readonly'.
 *
 * MEMDA_BRAIN_OPEN is a spawner->child contract set in source, never an
 * operator switch: 'readonly' is belt to the role check's braces, 'owner' is the
 * explicit grant the daemon hands the one-shot journal-writer child.
 *
 * A process with NO role at all (a test, tools/migrate.js, an audited standalone
 * repair) stays 'owner': role-less openers of the LIVE data dir are already
 * refused by assertLiveDataRoleOwnership below, so the authority rule only has
 * to bind the role-BEARING processes — which is every daemon-spawned child. */
function brainOpenMode(env = process.env, ownerRoles = OWNER_ROLES) {
  if (env.MEMDA_BRAIN_OPEN === 'readonly') return 'readonly';
  if (env.MEMDA_BRAIN_OPEN === 'owner') return 'owner';
  if (_auditedRepairSwitchOn(env)) return 'owner';
  const role = String(env.MEMDA_PROCESS_ROLE || '');
  if (!role) return 'owner';
  return ownerRoles.has(role) ? 'owner' : 'readonly';
}

/** Refuse the migrating open from any process that is not the brain's
 * owner. Callers that only need to read must use ensureDb()/initReadonlyDb(). */
function assertMigrationAuthority(dbPath, { env = process.env, ownerRoles = OWNER_ROLES } = {}) {
  if (brainOpenMode(env, ownerRoles) === 'owner') return;
  const role = String(env.MEMDA_PROCESS_ROLE || '') || '(unset)';
  const error = new Error(
    `Memda brain migrations run only in the daemon or brain-owner-worker (role=${role}); `
    + 'open read-only (ensureDb) or route writes through the owner',
  );
  error.code = 'SQLITE_OWNER_VIOLATION';
  error.reason = 'migration_authority';
  error.role = role;
  error.dbPath = dbPath;
  throw error;
}

function assertLiveDataRoleOwnership(dbPath, opts = {}) {
  if (_auditedRepairSwitchOn(process.env)) return;
  if (process.env.MEMDA_PROCESS_ROLE) return;
  const home = homeDir();
  const liveDataDir = opts.liveDataDir || path.join(home, '.memda', 'live-data');
  let realLiveDataDir = liveDataDir;
  try { realLiveDataDir = fs.realpathSync(liveDataDir); } catch { /* expected: live-data doesn't exist yet — nothing to resolve */ }
  const dir = path.dirname(path.resolve(dbPath));
  let realDir = dir;
  try { realDir = fs.realpathSync(dir); } catch { /* expected: target dir doesn't exist yet — compare the literal path below */ }
  if (realDir !== realLiveDataDir && dir !== liveDataDir) return;
  const error = new Error(
    'Memda brain DB must be opened by the Memda daemon or its workers (MEMDA_PROCESS_ROLE unset); '
    + `refusing direct access to live data (dir=${dir}). `
    + 'Set MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM=1 for explicit standalone repair.',
  );
  error.code = 'SQLITE_OWNER_VIOLATION';
  throw error;
}

// Host-spawned openers (the MCP stdio
// fallback, the hook ingest child) must resolve the data dir the daemon is
// ACTUALLY serving, or open nothing — never brain.js's own DEFAULT_DB_PATH
// default (~/.memda/data), which no daemon may be serving at all. Kept here
// rather than in brain.js because brain.js requires this module (a reverse
// require would be a cycle) — BRAIN_DB_FILENAME below must stay in sync with
// brain.js's exported BRAIN_DB_FILENAME (asserted equal in
// tests-integration/host-opener-data-dir.test.js).
//
// Resolution order (first match wins):
//   1. an explicit --db-path the caller was given
//   2. MEMDA_DATA_DIR (the same env var brain.js's own DATA_DIR honors)
//   3. resolveLiveDataDir(env) (packages/agent/lib/health.js), but ONLY when that dir
//      actually holds instance-id.json — i.e. a daemon is really serving it
//   4. refuse: { dbPath: null, reason: 'no_served_brain' }
// Never mkdir, never create a db file — callers open with fileMustExist:true
// (brain.initReadonlyDb) so a missing file throws rather than getting created.
const BRAIN_DB_FILENAME = 'memda-brain.db';

function resolveServedBrainDbPath({ explicitDbPath = null, env = process.env } = {}) {
  if (explicitDbPath) {
    return { dbPath: path.resolve(String(explicitDbPath)), source: 'explicit' };
  }
  if (env.MEMDA_DATA_DIR && String(env.MEMDA_DATA_DIR).trim()) {
    return { dbPath: path.resolve(path.join(String(env.MEMDA_DATA_DIR), BRAIN_DB_FILENAME)), source: 'env' };
  }
  const { resolveLiveDataDir } = require('./health');
  const liveDataDir = resolveLiveDataDir(env);
  const servedMarkerPath = path.join(liveDataDir, 'instance-id.json');
  if (fs.existsSync(servedMarkerPath)) {
    return { dbPath: path.join(liveDataDir, BRAIN_DB_FILENAME), source: 'live-data' };
  }
  return { dbPath: null, reason: 'no_served_brain' };
}

module.exports = {
  assertLiveDataRoleOwnership,
  assertMigrationAuthority,
  brainOpenMode,
  OWNER_ROLES,
  resolveServedBrainDbPath,
  BRAIN_DB_FILENAME,
};
