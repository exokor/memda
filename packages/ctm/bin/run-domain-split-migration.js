#!/usr/bin/env node
'use strict';

/*
 * Stage 3c-part-2 of the CTM main-loop / DB-lock "once-for-all" fix —
 * ("Copy phase — resumable subprocess"), modeled directly on the existing
 * Pattern-A spawner (bin/run-row-store-upgrade.js).
 *
 * Bounded-batch CLI driver for lib/domain-split-migration.js's copy/verify/
 * flip/reclaim engine. NOT wired into server.js by this stage — that
 * integration (an unref'd, self-rescheduling spawn loop analogous to
 * server.js's scheduleLegacyRowStoreUpgrade) is follow-up work for whoever
 * runs the live /ctm-dev soak; this script is the piece that spawner would
 * invoke, and is independently runnable/testable today.
 *
 * SAFETY: like every consumer of lib/domain-split-migration.js, this script
 * only ever touches core.db/telemetry.db and (at flip) task-manager.db's own
 * extracted-table set — it never runs unless explicitly pointed at a --db
 * path, and the caller is responsible for gating invocation on
 * CTM_DB_DOMAIN_SPLIT=1 (this script itself does not read that env var — it
 * is a dumb, explicit, single-purpose worker, matching bin/run-row-store-
 * upgrade.js's own posture).
 */

const path = require('path');

const Database = require('better-sqlite3');
const domainSplitMigration = require('../lib/domain-split-migration');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');

function usage() {
  console.error([
    'Usage: run-domain-split-migration.js [--domain core|telemetry] [--db PATH] [--backup-dir PATH] [--health] [--batch-size N] [--max-batches N] [--reclaim-grace-ms N] [--reclaim-only] [--sweep-base-resident] [--rollback-flip] [--restore-backup] [--unpark core|telemetry]',
    '',
    'Internal CTM domain-split migration worker.',
    'Advances one domain (core or telemetry) through copy -> verify -> flip,',
    'or performs a grace-guarded reclaim of an already-flipped domain, or an',
    'explicit rollback (--rollback-flip: in-file, --restore-backup: whole-file).',
    '',
    '--unpark <domain>: offline repair for a domain parked by',
    'DOMAIN_SPLIT_CLASSIFICATION_UNSAFE.',
    'Recomputes the current classification delta and, ONLY if every drifted',
    'table is either a known legacy-guard shell or empty in the sibling, teaches',
    'table_list + classification_hash and clears classification_error. Refuses (non-zero',
    'exit) otherwise, leaving state untouched. Idempotent: a second run is a no-op success.',
  ].join('\n'));
}

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] || fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function defaultDbPath() {
  return path.join(require('../lib/data-dir').getDataDir(), 'task-manager.db');
}

function main() {
  if (hasFlag('--help') || hasFlag('-h')) {
    usage();
    process.exit(0);
  }
  // Lazy: defaultDbPath() calls into lib/data-dir.js, which is only needed
  // when --db is actually omitted. Eagerly evaluating it (as an argument
  // expression) required that module unconditionally, breaking the
  // pragma-failure-exits-nonzero control flow under the test's restricted
  // require sandbox — the process never even got to constructing baseDb.
  const dbPath = path.resolve(arg('--db', '') || defaultDbPath());
  if (hasFlag('--health')) {
    const { checkDomainSplitHealth } = require('../lib/domain-split-health');
    const backupDir = path.resolve(
      arg('--backup-dir', path.join(path.dirname(dbPath), 'backups')),
    );
    return checkDomainSplitHealth({ dbPath, backupDir }).then((report) => {
      console.log(JSON.stringify(report, null, 2));
    });
  }
  if (hasFlag('--unpark')) {
    const unparkDomain = arg('--unpark', '');
    if (unparkDomain !== 'core' && unparkDomain !== 'telemetry') {
      usage();
      process.exit(1);
      return;
    }
    return runUnpark(dbPath, unparkDomain);
  }
  const domain = arg('--domain', '');
  if (domain !== 'core' && domain !== 'telemetry') {
    usage();
    process.exit(1);
  }
  const batchSize = Math.max(1, Number(arg('--batch-size', '500')) || 500);
  const maxBatchesArg = arg('--max-batches', '');
  const maxBatches = maxBatchesArg ? Math.max(1, Number(maxBatchesArg) || 1) : Infinity;
  const reclaimGraceMs = Math.max(0, Number(arg('--reclaim-grace-ms', '0')) || 0);

  if (hasFlag('--restore-backup')) {
    const restored = domainSplitMigration.restorePreSplitBackup(dbPath);
    console.log(JSON.stringify({ ok: true, action: 'restore-backup', dbPath, restoredFrom: restored }, null, 2));
    return;
  }

  const baseDb = new Database(dbPath);
  try {
    baseDb.pragma('journal_mode = WAL');
    baseDb.pragma('busy_timeout = 5000');
    baseDb.pragma('foreign_keys = ON');

    if (hasFlag('--rollback-flip')) {
      const result = domainSplitMigration.rollbackFlip(baseDb, domain);
      console.log(JSON.stringify({ ok: true, action: 'rollback-flip', domain, result }, null, 2));
      return;
    }

    if (hasFlag('--sweep-base-resident')) {
      const fs = require('fs');
      const { sweepBaseResidentStrays } = require('../lib/domain-base-resident-sweep');
      const destPath = resolveDomainDbPath(domain, dbPath, {
        splitEnabled: true,
        flipped: true,
      });
      if (!fs.existsSync(destPath)) {
        console.log(JSON.stringify({
          ok: true,
          action: 'sweep-base-resident',
          domain,
          result: { domain, dropped: [], refused: [], failed: [], ok: true },
          reason: 'sibling file does not exist',
        }, null, 2));
        return;
      }
      const destDb = new Database(destPath, { fileMustExist: true });
      try {
        destDb.pragma('journal_mode = WAL');
        destDb.pragma('foreign_keys = ON');
        const result = sweepBaseResidentStrays({
          baseDb,
          siblingDb: destDb,
          domain,
          logger: { warn() {}, error() {} },
        });
        console.log(JSON.stringify({
          ok: result.ok,
          action: 'sweep-base-resident',
          domain,
          result,
        }, null, 2));
        if (!result.ok) process.exitCode = 1;
      } finally {
        destDb.close();
      }
      return;
    }

    const state = domainSplitMigration.getDomainSplitState(baseDb, domain);
    if (!state) {
      console.log(JSON.stringify({
        ok: true, action: 'noop', domain,
        reason: 'domain is not enrolled yet — the boot-enroll step (db.js migrateToV18) has not run, or CTM_DB_DOMAIN_SPLIT is off',
      }, null, 2));
      return;
    }

    if (state.phase === 'flipped') {
      const result = domainSplitMigration.reclaimDomain(baseDb, domain, { graceMs: reclaimGraceMs });
      console.log(JSON.stringify({ ok: true, action: 'reclaim', domain, result }, null, 2));
      return;
    }
    if (state.phase === 'reclaimed') {
      console.log(JSON.stringify({ ok: true, action: 'noop', domain, reason: 'already reclaimed' }, null, 2));
      return;
    }

    // --reclaim-only: never start (or resume) the copy/verify/flip pipeline. Callers like
    // create-memda's update-time offline reclaim only want the cheap phase-5 DROP when a domain
    // is already flipped — kicking off a pre-split backup + full copy from an updater context
    // would race the caller's timeout mid-migration for no benefit (the in-server auto-driver
    // owns that pipeline). Pre-flip phases are a noop under this flag.
    if (hasFlag('--reclaim-only')) {
      console.log(JSON.stringify({
        ok: true, action: 'noop', domain,
        reason: `not flipped yet (phase=${state.phase}) — reclaim-only run leaves the migration to the in-server driver`,
      }, null, 2));
      return;
    }

    const destPath = resolveDomainDbPath(domain, dbPath, { splitEnabled: true, flipped: true });
    const destDb = new Database(destPath);
    try {
      destDb.pragma('journal_mode = WAL');
      destDb.pragma('foreign_keys = ON');

      domainSplitMigration.ensurePreSplitBackup(baseDb, dbPath);

      if (state.phase === 'enrolled' || state.phase === 'copying') {
        const copyResult = domainSplitMigration.runCopyToCompletion(baseDb, destDb, domain, { batchSize, maxBatches });
        console.log(JSON.stringify({ ok: true, action: 'copy', domain, result: copyResult }, null, 2));
        if (!copyResult.done) return; // ran out of maxBatches this invocation — resume on next run
      }

      const refreshed = domainSplitMigration.getDomainSplitState(baseDb, domain);
      if (refreshed.phase === 'copied') {
        const verifyResult = domainSplitMigration.verifyDomain(baseDb, destDb, domain);
        console.log(JSON.stringify({ ok: verifyResult.ok, action: 'verify', domain, result: verifyResult }, null, 2));
        if (!verifyResult.ok) return; // stays at 'copied' — safe to re-run after investigation
      }

      const afterVerify = domainSplitMigration.getDomainSplitState(baseDb, domain);
      if (afterVerify.phase === 'verified') {
        const flipResult = domainSplitMigration.flipDomain(baseDb, domain);
        console.log(JSON.stringify({ ok: true, action: 'flip', domain, result: flipResult }, null, 2));
      }
    } finally {
      destDb.close();
    }
  } finally {
    baseDb.close();
  }
}

// Explicit, offline unpark repair. Same
// open/locking recipe as every other offline mode in this file (WAL +
// busy_timeout=5000) — a primary holding the base file mid-write blocks this
// open/write for up to 5s then throws SQLITE_BUSY, caught by fail() below
// (non-zero exit); this script never forces past another process's lock.
function runUnpark(dbPath, domain) {
  const baseDb = new Database(dbPath);
  try {
    baseDb.pragma('journal_mode = WAL');
    baseDb.pragma('busy_timeout = 5000');
    baseDb.pragma('foreign_keys = ON');

    const state = domainSplitMigration.getDomainSplitState(baseDb, domain);
    if (!state) {
      console.log(JSON.stringify({
        ok: true, action: 'unpark', domain, noop: true,
        reason: 'domain is not enrolled — nothing to unpark',
      }, null, 2));
      return;
    }

    const fs = require('fs');
    const destPath = resolveDomainDbPath(domain, dbPath, { splitEnabled: true, flipped: true });
    if (!fs.existsSync(destPath)) {
      console.error(JSON.stringify({
        ok: false, action: 'unpark', domain,
        reason: `sibling file ${destPath} does not exist — cannot evaluate drift safety`,
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    const destDb = new Database(destPath, { fileMustExist: true });
    try {
      destDb.pragma('busy_timeout = 5000');
      destDb.pragma('foreign_keys = ON');

      const plan = domainSplitMigration.computeUnparkPlan(baseDb, destDb, domain);
      if (!plan.ok) {
        console.error(JSON.stringify({ ok: false, action: 'unpark', domain, ...plan }, null, 2));
        process.exitCode = 1;
        return;
      }
      if (plan.noop) {
        console.log(JSON.stringify({ ok: true, action: 'unpark', domain, noop: true, tableList: plan.tableList }, null, 2));
        return;
      }
      const applied = domainSplitMigration.applyUnpark(baseDb, plan);
      console.log(JSON.stringify({
        ok: true, action: 'unpark', domain, applied: true,
        tableList: applied.table_list, drift: plan.drift,
      }, null, 2));
    } finally {
      destDb.close();
    }
  } finally {
    baseDb.close();
  }
}

function fail(e) {
  console.error(JSON.stringify({ ok: false, error: e.message }, null, 2));
  process.exit(1);
}

try {
  const result = main();
  if (result && typeof result.then === 'function') result.catch(fail);
} catch (e) {
  fail(e);
}
