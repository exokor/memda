'use strict';

/*
 * Shared SQLite migration-runner primitive — one runner per database file
 * Wraps a numbered-migration ladder + a pluggable
 * version-store adapter behind a single createMigrationRunner(spec) API.
 *
 * Canonical: packages/shared/db-migration-runner.js — the former byte-identical copy at
 * packages/agent/shared/db-migration-runner.js has been removed;
 * memda now requires this file directly, same as packages/shared/storage/contract.js.
 *
 * Frozen API. Do not change the
 * shape of createMigrationRunner()'s return value or the
 * version-store adapter signatures. The one
 * addition since: `prepareBackup()`, which
 * also adds the async variant of the backup to the frozen surface.
 *
 * Design binding:
 *  - Fresh DB = baseline(db) + stamp targetVersion; never replay.
 *  - rerunSafe steps only, on a forced re-run of a rewound range.
 *  - Step + version bump commit atomically unless ownTransaction.
 *  - pre-migration backup (VACUUM INTO), default ON, belt not gate.
 *  - prepareBackup() takes that same backup
 *    OFF the caller's synchronous path with better-sqlite3's stepped db.backup(),
 *    bounded by an abort rule; apply() reuses the file instead of VACUUM INTO.
 *  - No down(). Synchronous, better-sqlite3 Database handles only. No deps (node
 *    builtins only).
 */

const fs = require('fs');
const path = require('path');

/** Thrown on the first migration-step failure. `version` is the step that
 * failed; the version store is left at version-1 (the last fully-committed
 * step). `cause` is the original error. */
class MigrationFailedError extends Error {
  constructor(name, version, label, cause) {
    super(
      `[${name}] migration v${version}${label ? ` (${label})` : ''} failed: ` +
        (cause && cause.message ? cause.message : String(cause))
    );
    this.name = 'MigrationFailedError';
    this.version = version;
    this.cause = cause;
  }
}

/** The database is at a HIGHER
 * version than this code's ladder — a newer process already migrated it. Never
 * silently no-op: the caller's code does not understand the schema it is looking
 * at. Thrown before any backup or step runs, so the store is untouched. */
class SchemaAheadError extends Error {
  constructor({ version, targetVersion, name, dbPath } = {}) {
    super(
      `[${name}] database schema v${version} is ahead of this code's v${targetVersion}` +
        (dbPath ? ` (db=${dbPath})` : '') +
        ' — refusing to migrate; run code at least as new as the database'
    );
    this.name = 'SchemaAheadError';
    this.code = 'BRAIN_SCHEMA_AHEAD';
    this.version = version;
    this.targetVersion = targetVersion;
    if (dbPath) this.dbPath = dbPath;
  }
}

/** VersionStore backed by SQLite's built-in PRAGMA user_version. */
function pragmaVersionStore() {
  return {
    get(db) {
      return db.pragma('user_version', { simple: true }) || 0;
    },
    set(db, v) {
      db.pragma(`user_version = ${v}`);
    },
  };
}

/** VersionStore backed by a `settings` row: key TEXT PRIMARY KEY, value TEXT.
 * Matches CTM's existing format exactly (packages/ctm/db.js
 * _getSchemaVersionOnHandle / setSchemaVersion): the version is serialized
 * with String(version) and parsed back with parseInt(value, 10); a missing
 * row reads as 0. */
function settingsRowVersionStore({ getDb, key = 'schema_version' }) {
  return {
    get(db) {
      const d = getDb ? getDb(db) : db;
      const row = d.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? parseInt(row.value, 10) : 0;
    },
    set(db, v) {
      const d = getDb ? getDb(db) : db;
      d.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
      ).run(key, String(v));
    },
  };
}

function boolFlagDefaultOn(envVar) {
  return process.env[envVar] !== '0';
}

function backupEnabled(backup) {
  if (!backup) return false;
  if (!backup.dir) return false;
  if (backup.enabled === false) return false;
  if (backup.enabled === true) return true;
  // default: on unless CTM_MIGRATE_BACKUP === '0'
  return boolFlagDefaultOn('CTM_MIGRATE_BACKUP');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function timestampStamp(d) {
  return (
    String(d.getFullYear()) +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

function errorMessage(err) {
  return err && err.message ? err.message : err;
}

/** Headroom clause, shared by the synchronous (VACUUM INTO) and asynchronous
 * (db.backup) paths: a backup writes a full copy of the live db, so require at
 * least 2x the current db file's size free on the backup dir's filesystem.
 * Returns null when there IS headroom, or the reason text when there is not.
 *
 * `backup.minFreeBytes` is a test-only override: when set, it replaces the
 * 2x-dbsize computation entirely (statfsSync free-space numbers aren't reliably
 * fakeable on tmpfs). */
function backupHeadroomFailure({ db, backup }) {
  const threshold = backup.minFreeBytes != null
    ? backup.minFreeBytes
    : (() => {
        // db.name is ':memory:' (or similarly non-file) for in-memory/temp handles —
        // there is no on-disk size to gate on, so treat as 0 (no headroom requirement).
        const isRealFile = db.name && db.name !== ':memory:' && fs.existsSync(db.name);
        const dbSize = isRealFile ? fs.statSync(db.name).size : 0;
        return dbSize * 2;
      })();
  const stat = fs.statfsSync(backup.dir);
  const freeBytes = stat.bsize * stat.bavail;
  if (freeBytes >= threshold) return null;
  return (
    'insufficient disk headroom ' +
    `(free=${freeBytes} bytes, need>=${threshold} bytes on ${backup.dir})`
  );
}

function backupFileName({ name, targetVersion }) {
  return `${name}-pre-v${targetVersion}-${timestampStamp(new Date())}.db`;
}

/** Keep only the newest `backup.keep` (default 2) files of this runner's own
 * backup series, by mtime. */
function pruneBackups({ backup, name }) {
  const keep = backup.keep == null ? 2 : backup.keep;
  const prefix = `${name}-pre-v`;
  const entries = fs
    .readdirSync(backup.dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.db'))
    .map((f) => ({ f, mtime: fs.statSync(path.join(backup.dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const stale of entries.slice(keep)) {
    fs.unlinkSync(path.join(backup.dir, stale.f));
  }
}

/** A failed backup (e.g. the target path already exists as a directory, or the
 * write dies partway through / is aborted) must never leave a partial file
 * sitting in the backup dir — it would pollute the keep-N prune set (mtime-sorted,
 * so a partial can shove a real prior backup out) or simply be silently corrupt if
 * ever restored from. */
function removePartialBackup(fullPath) {
  if (!fullPath) return;
  try {
    fs.unlinkSync(fullPath);
  } catch {
    /* expected: fullPath may not exist (the copy never got to create it, or the
     * engine already removed it), or the failure mode IS the unlink itself (e.g.
     * fullPath is a directory) — either way there is nothing more this cleanup can
     * do, and the caller's own log line already reports the real failure. */
  }
}

/** Attempt a pre-migration backup via VACUUM INTO. Belt, not gate: any error
 * (mkdir failure, disk full, dir-is-a-file, etc.) is logged and swallowed —
 * the caller proceeds with migrations regardless. Returns the backup path on
 * success, or null. */
function attemptBackup({ db, name, targetVersion, backup, log }) {
  const logger = log || console;
  let fullPath = null;
  try {
    fs.mkdirSync(backup.dir, { recursive: true });

    const headroom = backupHeadroomFailure({ db, backup });
    if (headroom) {
      logger.error(`[db-migration-runner] ${name}: pre-migration backup skipped — ${headroom}`);
      return null;
    }

    fullPath = path.join(backup.dir, backupFileName({ name, targetVersion }));
    db.exec(`VACUUM INTO '${fullPath.replace(/'/g, "''")}'`);

    pruneBackups({ backup, name });

    return fullPath;
  } catch (err) {
    logger.error(
      `[db-migration-runner] ${name}: pre-migration backup skipped — ${errorMessage(err)}`
    );
    removePartialBackup(fullPath);
    return null;
  }
}

/**
 * @param {object} spec
 * @param {string} spec.name
 * @param {Object<number, {up(db, ctx): void, label?: string, rerunSafe?: boolean, ownTransaction?: boolean}>} spec.migrations
 * @param {(db) => void} spec.baseline
 * @param {Array<{label: string, run(db): void}>} [spec.ensures]
 * @param {{get(db): number, set(db, v: number): void}} spec.versionStore
 * @param {Array<{version: number, table: string, column: string}>} [spec.invariants]
 * @param {{dir: string, keep?: number, enabled?: boolean}} [spec.backup]
 * @param {Console} [spec.log]
 * @param {boolean} [spec.allowSchemaAhead] escape hatch, default false (fail
 *   closed). Set it ONLY when this runner's ladder is a deliberate SUBSET of the
 *   version space it shares a version store with — CTM splits its ladder at the
 *   v18 boundary and drives the pre-v18 half through a runner whose targetVersion
 *   is 17 while `settings.schema_version` is already past it, so a stored version
 *   above the ladder max is normal there, not a newer process's footprint.
 */
function createMigrationRunner(spec) {
  const {
    name,
    migrations,
    baseline,
    ensures = [],
    versionStore,
    invariants = [],
    backup,
    log = console,
    allowSchemaAhead = false,
  } = spec;

  const keys = Object.keys(migrations || {}).map(Number);
  if (keys.length === 0 || keys.some((k) => !Number.isInteger(k))) {
    throw new TypeError(
      `[db-migration-runner] ${name}: spec.migrations must be a non-empty map of integer versions`
    );
  }
  const targetVersion = Math.max(...keys);

  const ensuresRanFor = new WeakSet();

  /** The one pending-step computation, shared by apply() and prepareBackup() — the
   * two must agree on "is there migration work to do", or the async backup could be
   * taken for a boot that then skips the migration (or vice versa). Pure read: it
   * never mutates the store, so callers stay free to compute it before their own
   * guards (the schema-ahead refusal in apply() is thrown by the caller, after
   * this, exactly where it always was). */
  function planPendingSteps(db, opts = {}) {
    const from = versionStore.get(db) || 0;
    const startVersion = opts.forceFromVersion != null ? opts.forceFromVersion : from + 1;
    const pendingSteps = [];
    for (let v = startVersion; v <= targetVersion; v++) {
      if (migrations[v]) pendingSteps.push(v);
    }
    return { from, startVersion, pendingSteps };
  }

  // The async backup's result, held until the apply() that consumes it. One
  // slot is enough — a boot prepares at most one backup, and any value left over
  // from an earlier call is cleared on the next apply() rather than reused.
  let preparedBackup = null;

  /** Consume the remembered prepareBackup() result for THIS handle, if it fits.
   * Always clears the slot: a stale path must never be handed to a later apply(). */
  function takePreparedBackup(db) {
    const prepared = preparedBackup;
    preparedBackup = null;
    if (!prepared) return null;
    if (prepared.targetVersion !== targetVersion) return null;
    // Normalised: the async handle and initDb's handle are opened by different code
    // paths, so the same file can reach them as an absolute path and a relative one.
    if (path.resolve(prepared.dbName) !== path.resolve(String(db.name || ''))) return null;
    if (!fs.existsSync(prepared.path)) return null;
    return prepared.path;
  }

  /** Take the pre-migration backup on the event loop instead of in one synchronous
   * statement. VACUUM INTO holds the main
   * thread for its whole duration, which starves every main-thread timer in the
   * process, the liveness heartbeat included. better-sqlite3's stepped
   * `db.backup()` copies `opts.pagesPerStep` pages per event-loop cycle instead.
   *
   * Never throws: a failed or abandoned backup returns null and the next apply()
   * takes the synchronous VACUUM INTO path (worst case = today's behaviour, never
   * worse). On success the path is remembered on this runner, so apply() reuses the
   * file instead of taking a second copy.
   *
   * The bound: a write from another connection restarts the copy from page 0, so
   * `remainingPages` jumps back up and, restarted often enough, the backup "may
   * never run to completion" (sqlite.org/backup.html). Either that or exceeding
   * `opts.maxMs` (default 60000) aborts it. */
  async function prepareBackup(db, opts = {}) {
    const startedAt = Date.now();
    let fullPath = null;
    try {
      if (!backupEnabled(backup)) return null;
      const { from, pendingSteps } = planPendingSteps(db, {});
      // Same "is there work" rule as apply() — nothing pending, or the
      // fresh-install/baseline shape (user_version 0, which apply({isFresh:true})
      // baselines rather than migrates) means there is nothing worth copying.
      if (pendingSteps.length === 0 || from === 0) return null;

      fs.mkdirSync(backup.dir, { recursive: true });

      const headroom = backupHeadroomFailure({ db, backup });
      if (headroom) {
        log.error(`[db-migration-runner] ${name}: pre-migration backup (async) skipped — ${headroom}`);
        return null;
      }

      fullPath = path.join(backup.dir, backupFileName({ name, targetVersion }));
      const maxMs = opts.maxMs ?? 60000;
      const pagesPerStep = opts.pagesPerStep ?? 100;
      let previousRemaining = Infinity;
      await db.backup(fullPath, {
        progress: ({ remainingPages }) => {
          if (remainingPages > previousRemaining) {
            throw new Error(
              'a concurrent write restarted the copy ' +
                `(remaining=${remainingPages}, previous=${previousRemaining})`
            );
          }
          previousRemaining = remainingPages;
          if (Date.now() - startedAt > maxMs) {
            throw new Error(`exceeded the ${maxMs}ms bound`);
          }
          return pagesPerStep;
        },
      });

      pruneBackups({ backup, name });
      preparedBackup = { path: fullPath, targetVersion, dbName: db.name };
      log.log(
        `[db-migration-runner] ${name}: pre-migration backup (async) ${fullPath} in ${Date.now() - startedAt}ms`
      );
      return fullPath;
    } catch (err) {
      removePartialBackup(fullPath);
      log.error(
        `[db-migration-runner] ${name}: pre-migration backup (async) abandoned — ${errorMessage(err)}; ` +
          'the synchronous backup will run'
      );
      return null;
    }
  }

  function apply(db, opts = {}) {
    const { isFresh, forceFromVersion } = opts;
    // Consumed on every apply(), including the paths that will not use it, so a
    // prepared backup from an earlier call can never be mistaken for this one's.
    const preparedPath = takePreparedBackup(db);

    if (isFresh) {
      baseline(db);
      versionStore.set(db, targetVersion);
      runEnsures(db);
      return {
        from: 0,
        to: targetVersion,
        applied: [],
        baselined: true,
        skippedNotRerunSafe: [],
        backupPath: null,
      };
    }

    const { from, startVersion, pendingSteps } = planPendingSteps(db, opts);
    // Fail closed BEFORE the backup and before any step. A forced re-run of
    // a rewound range is refused too — the rewind cannot make older code able to
    // understand a newer schema.
    if (from > targetVersion && !allowSchemaAhead) {
      throw new SchemaAheadError({ version: from, targetVersion, name, dbPath: db.name });
    }

    let backupPath = null;
    if (pendingSteps.length > 0 && backupEnabled(backup)) {
      backupPath = preparedPath || attemptBackup({ db, name, targetVersion, backup, log });
    }

    const applied = [];
    const skippedNotRerunSafe = [];
    const isForcedRerun = forceFromVersion != null;

    // On a forced re-run the walk can start below `from` (a rewind), so the
    // store must be monotonic: never write a version below the pre-call
    // `from`, or a skipped non-rerunSafe step (or a gap, or an executed
    // step) could LOWER an already-advanced stamp. A crash right after that
    // would leave the NEXT (normal) boot re-applying from the lowered
    // version — re-running the very non-rerunSafe steps this mechanism
    // exists to protect.
    const stamp = (v) => {
      if (!isForcedRerun || v > from) versionStore.set(db, v);
    };

    for (let v = startVersion; v <= targetVersion; v++) {
      const step = migrations[v];
      if (!step) {
        // Gap tolerance: no registered step at this version — just advance
        // the stamp (matches memda brain.js:2046-2049).
        stamp(v);
        continue;
      }

      if (isForcedRerun && step.rerunSafe === false) {
        skippedNotRerunSafe.push(v);
        log.warn(
          `[db-migration-runner] ${name}: skipping non-rerunSafe step v${v}` +
            (step.label ? ` (${step.label})` : '') +
            ' on forced re-run'
        );
        continue;
      }

      const ctx = { log, isForcedRerun };

      if (step.ownTransaction) {
        try {
          step.up(db, ctx);
          stamp(v);
          applied.push(v);
        } catch (cause) {
          throw new MigrationFailedError(name, v, step.label, cause);
        }
      } else {
        try {
          const txn = db.transaction(() => {
            step.up(db, ctx);
            stamp(v);
          });
          txn();
          applied.push(v);
        } catch (cause) {
          throw new MigrationFailedError(name, v, step.label, cause);
        }
      }
    }

    runEnsures(db);

    return {
      from,
      to: targetVersion,
      applied,
      baselined: false,
      skippedNotRerunSafe,
      backupPath,
    };
  }

  function status(db) {
    const freshRow = db.prepare('SELECT count(*) n FROM sqlite_master').get();
    const fresh = freshRow.n === 0;
    const version = fresh ? 0 : versionStore.get(db) || 0;

    const pending = [];
    for (let v = version + 1; v <= targetVersion; v++) {
      if (migrations[v]) pending.push(v);
    }

    const invariantIssues = [];
    for (const inv of invariants) {
      const info = db.prepare(`PRAGMA table_info(${inv.table})`).all();
      const hasColumn = info.some((c) => c.name === inv.column);
      if (!hasColumn) {
        invariantIssues.push({ table: inv.table, column: inv.column, version: inv.version });
      }
    }

    // `ahead` lets a read-only opener serve reads while saying, honestly,
    // that the database was written by newer code than this process runs.
    return { version, targetVersion, pending, invariantIssues, fresh, ahead: version > targetVersion };
  }

  function runEnsures(db) {
    if (ensuresRanFor.has(db)) return;
    for (const ensure of ensures) {
      try {
        ensure.run(db);
      } catch (err) {
        // Leave the handle unmarked so the NEXT call retries every ensure
        // (including ones that already succeeded this call) — ensures must
        // be idempotent/additive-only, so re-running is safe.
        throw err;
      }
    }
    ensuresRanFor.add(db);
  }

  return { targetVersion, apply, prepareBackup, status, runEnsures };
}

module.exports = {
  createMigrationRunner,
  pragmaVersionStore,
  settingsRowVersionStore,
  MigrationFailedError,
  SchemaAheadError,
};
