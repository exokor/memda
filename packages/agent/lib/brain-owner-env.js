'use strict';
const path = require('node:path');
const os = require('node:os');
const { pinSqliteTempDir, TMP_DIR_NAME } = require('@memda/shared/sqlite-tmpdir');
const OWNER_ENV_KEYS = ['HOME', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'NODE_ENV', 'DEV_CTM_PORT', 'CTM_ALLOW_PRIMARY_DB', 'CTM_MANAGED_BY_LAUNCHD', 'CTM_ALLOW_PG_SHADOW_ON_PRIMARY', 'MEMDA_MANAGED_BY_LAUNCHD', 'SQLITE_TMPDIR'];
function defaultBrainDbPath(env = process.env) { const dataDir = env.MEMDA_DATA_DIR || path.join(env.HOME || os.homedir(), '.memda', 'data'); return path.join(dataDir, 'memda-brain.db'); }
function buildOwnerEnv(dbPath, initDb, sourceEnv = process.env) {
  const env = {};
  for (const key of OWNER_ENV_KEYS) if (sourceEnv[key] != null && sourceEnv[key] !== '') env[key] = String(sourceEnv[key]);
  for (const [key, value] of Object.entries(sourceEnv)) if (/^MEMDA_(DB_|SQLITE_|BRAIN_OWNER_WORKER_|BRAIN_BOOT_LOCK_WAIT_MS$|BACKUP_DIR$)/.test(key) && value != null && value !== '') env[key] = String(value);
  env.MEMDA_PROCESS_ROLE = 'brain-owner-worker'; env.MEMDA_DATA_DIR = path.dirname(path.resolve(dbPath)); env.MEMDA_BRAIN_OWNER_DB_PATH = path.resolve(dbPath); env.MEMDA_BRAIN_OWNER_INIT_DB = initDb === false ? '0' : '1';
  // SQLite's temp-file placement (packages/shared/sqlite-tmpdir.js). The daemon pins $SQLITE_TMPDIR at boot and
  // the forked owner must inherit it: without it the owner falls back to $TMPDIR and can die with
  // `SQLITE_CANTOPEN`/"unable to open database file" -- reported against the DATABASE path, never the
  // temp path -- on its first spilling statement under a write fence. The key is allowlisted above, so a
  // caller value passes through unchanged; with none, the owner gets the data home's own placement. The
  // owner process never creates that directory itself, so it is created 0700 here, through the same
  // helper the daemons use.
  if (env.SQLITE_TMPDIR == null || env.SQLITE_TMPDIR === '') {
    const dataDir = path.dirname(path.resolve(dbPath));
    const pinned = pinSqliteTempDir({ dataDir, env });
    // A pin that could not be created is still stated (never $TMPDIR): SQLite then falls back to its
    // own default exactly as it did before this line existed, which is the behaviour the helper keeps.
    if (!pinned.dir) env.SQLITE_TMPDIR = path.join(dataDir, TMP_DIR_NAME);
  }
  if (path.resolve(dbPath) !== path.resolve(defaultBrainDbPath(sourceEnv))) { env.MEMDA_DB_BACKEND = 'sqlite'; env.MEMDA_DB_SHADOW_SAMPLE = '0'; for (const key of ['MEMDA_DB_SHADOW_OPS', 'MEMDA_DB_SHADOW_ALLOW_WILDCARD', 'MEMDA_DB_SHADOW_DURABLE_OPS', 'MEMDA_DB_PG_URL', 'MEMDA_DB_SHADOW_REPLAY']) delete env[key]; }
  return env;
}
module.exports = { defaultBrainDbPath, buildOwnerEnv };
