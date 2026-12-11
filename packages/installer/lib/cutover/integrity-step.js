'use strict';

// Condition 3: the switch's DEFERRED INTEGRITY step -- the proof the delta apply transaction gave
// up on.
//
// `PRAGMA integrity_check` was moved OUT of the delta apply transaction, so the final in-window pass
// (`migrate --apply --from-staged`) NAMES the tables it wrote (`checks.integrityDeferred`) instead of
// proving them inside the window. This step is where that proof finally runs: AFTER the switch has made
// the new home live (the maintenance window is over). It runs IN-PROCESS at the end of the switch -- a
// true background process would need new service plumbing, and the check is a read-only PRAGMA over just
// the tables the final pass wrote, so it is cheap enough to run here and its result is durable in the
// cutover journal the switch already writes.
//
// It is a PROOF, never a rollback. On failure the switch prints a loud error naming the database and
// table and exits with INTEGRITY_EXIT_CODE, documented below. The action is FIX FORWARD: the new home
// is already live, so a rollback would throw away work the operator can repair. This step is never a
// silent pass.

const nodePath = require('node:path');
const { integrityCheck } = require('../migrate/sync/row-checks');
const { assertIdentityForDataDir, describeIdentityFailure } = require('./identity-assert');

// The exit code for a failed post-switch integrity check. The switch's other codes are 0 (ok), 1
// (refused/failed, nothing switched) and 2 (usage or safety problem, nothing written). 4 is DISTINCT on
// purpose: by the time this check runs the new home is ALREADY LIVE and the only runbook action is fix
// forward, so an operator or a wrapper can tell "the switch did not take" (1) from "the switch took, but
// the new home's data needs repair" (4).
const INTEGRITY_EXIT_CODE = 4;

// The databases whose integrity the final pass DEFERRED: `[{ file, path, tables }]`, recorded by
// from-staged.js on the migrate result (the in-process path) and copied onto the cutover journal (a
// resumed run, whose migrate step is skipped, so the result no longer carries it). Never derived from a
// directory listing: a database the final pass did not write wrote nothing, so nothing is deferred for it.
function integrityTargets(ctx) {
  const fromResult = ctx.result && ctx.result.migrate && ctx.result.migrate.fromStaged;
  if (fromResult && Array.isArray(fromResult.integrity)) return fromResult.integrity;
  const journal = ctx.result && ctx.result.journal;
  if (journal && Array.isArray(journal.integrityTargets)) return journal.integrityTargets;
  return [];
}

// Identity continuity: the stored identity is checked against the final data dir independently of
// the deferred-DB list -- an EMPTY `integrityTargets` is a legitimate "nothing deferred", never evidence
// that the identity is right, so this always runs. It is reported as its own entry, never folded into the
// per-database records. Stores and reasons only; never a fingerprint value.
function identityProof(ctx) {
  const { brand } = ctx;
  try {
    return assertIdentityForDataDir({
      dataDir: nodePath.join(ctx.home, brand.current.homeDirName, 'data'),
      port: ctx.port,
      brainDbName: brand.current.brainDbFile,
      brainIdentityFileName: brand.current.brainIdentityFile,
      fs: ctx.fs,
    });
  } catch (error) {
    // REPORT: an assertion that cannot run is a failed identity record, never a silent pass.
    return { ok: false, checks: [{ store: 'identity', ok: false, reason: `assertion could not run (${(error && error.code) || (error && error.name) || 'error'})` }] };
  }
}

/**
 * The post-switch integrity proof, in the switch's `prepare`-shape: returns `{ postcondition }` (green)
 * or `{ failed: true, postcondition }` (a failure, which the caller turns into INTEGRITY_EXIT_CODE).
 * Records `{ ok, at, dbs: [{ file, ok, tables, ms, failed: [table] }] }` on the result and the journal.
 * Never throws on a failed check; never rolls back.
 */
function integrityStep(ctx) {
  const targets = integrityTargets(ctx);
  const at = ctx.now();
  const dbs = [];
  for (const t of targets) {
    let res;
    try {
      res = integrityCheck({ targetDb: t.path, tables: t.tables || [] });
    } catch (error) {
      // REPORT: a database whose file cannot even be OPENED is a failed record, never a silent pass.
      res = { ok: false, tables: (t.tables || []).length, ms: 0, failed: [{ table: null, problems: [String((error && error.message) || error)] }] };
    }
    dbs.push({ file: t.file, ok: res.ok, tables: res.tables, ms: res.ms, failed: res.failed.map((f) => f.table) });
  }
  const dbOk = dbs.every((d) => d.ok);
  const identity = identityProof(ctx);
  const ok = dbOk && identity.ok;
  const integrity = { ok, at, dbs, identity };
  ctx.result.integrity = integrity;
  if (ctx.result.journal) ctx.result.journal.integrity = integrity;
  if (ok) {
    const checked = dbs.reduce((n, d) => n + d.tables, 0);
    const dbPart = dbs.length
      ? `integrity check green: ${dbs.length} database(s), ${checked} table(s)`
      : 'no database deferred an integrity check (every database was full-rendered, which checks itself)';
    return { postcondition: `${dbPart}; identity check green: ${identity.checks.length} store(s)` };
  }
  // LOUD, by name: the operator must see exactly which database and table need repair. NOT a rollback.
  const bad = dbs.filter((d) => !d.ok).map((d) => `${d.file} (${d.failed.map((t) => t || 'whole database').join(', ')})`);
  if (!identity.ok) bad.push(`identity (${describeIdentityFailure(identity)})`);
  ctx.note(`INTEGRITY FAILED after the switch: ${bad.join('; ')}`);
  ctx.note('the new home is live; do NOT roll back -- repair it forward (restore the named table from a backup, or re-run the staged apply)');
  // refusal-class: runtime the integrity proof outcome is only known after it runs
  ctx.result.refusals.push(`integrity_failed: ${bad.join('; ')}`);
  return { failed: true, postcondition: `integrity check FAILED: ${bad.join('; ')}` };
}

module.exports = { integrityStep, integrityTargets, INTEGRITY_EXIT_CODE };
