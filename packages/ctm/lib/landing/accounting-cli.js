'use strict';
// The
// `land account` verb — the box-local ACCOUNTING PASS's front door.
//
//   land account [--json]   classify every record this box holds into the four buckets, write
//                           `<landing root>/accounting.json`, and print the summary
//
// It lives in its own module for the same reason `fix-request-cli.js` and `integrator-cli.js` do:
// `bin/land.js` sits at its file-size freeze, so the dispatcher carries only the `FLAG_SPECS` row and
// the one `case`. The classifier and the pass themselves are `lib/landing/accounting.js` — this file
// only resolves WHERE (the landing root), WHO (this box's role) and WHAT TO PROVE (the target's tip).
//
// Read-only over the store: the only file written is `<root>/accounting.json` (the pass
// never repairs, gates, merges or pushes, and never touches `queue.json`). No `requireIntegrator`
// here: the pass deliberately runs on a MIRROR too, which is the whole point (a mirror
// is where the stranded jobs were invisible).
//
// Riding this verb: after the census, the RECOVERY PASS
// (`lib/landing/recovery.js`) repairs the terminal-but-unfinished jobs it can prove stranded in
// `order`. It is INTEGRATOR-gated — a mirror has no runner to pick a repaired job up, and its role is
// to forward, not to drain — so on a mirror this verb stays byte-for-byte the read-only census it was.
// The census itself is unchanged: it still never touches `queue.json`; the repair is a
// separate, mutex-held write the accounting module knows nothing about.
//
// Adds the READ side of the same file: `unaccountedStatus` reads
// `<root>/accounting.json` and `unaccountedLines` renders it for `land status`, so the count the pass
// computes is visible where an operator actually looks. It is a reader, never a second classifier.
// The rows are the census's own, and only `ageMs` is recomputed, on every read.

const fs = require('node:fs');
const path = require('node:path');
const integrator = require('./integrator');
const accounting = require('./accounting');
const recovery = require('./recovery');
const readModels = require('./queue-read-models');
// The status line's age formatter: the SAME one `parkedLines` uses (`queue-holds.js#formatAge`), so two
// ages in one `land status` reading are never spelled two ways. Module-level export, no queue state.
const { formatAge } = require('./queue-holds');
const state = require('./state');
const { loadLandingConfig } = require('./config');
const { revParseOrNull, isAncestor } = require('./git');

// The row `bin/land.js` spreads into its own `FLAG_SPECS`. `--json` is the only flag: the verb
// resolves its repository from the cwd (like `land submit`) and its role from the policy — there is
// deliberately no `--repo` and no `--role`, so nobody can point the census at another box's store.
const FLAG_SPECS = Object.freeze({ bool: ['json'], value: [] });

// The target ref spelling, character for character what `bin/land.js#branchRef` uses; kept local
// because the dispatcher does not export it and a second branch spelling is a bug waiting to happen.
function branchRef(name) {
  return `refs/heads/${name}`;
}

/**
 * This box's role, read from the SAME reader `forward.requireIntegrator` uses, minus its refusal.
 * A mirror must still run the pass, so the refusal is exactly what must not happen here.
 * No usable landing policy means no integrator is configured, so this box integrates — the
 * rule the rest of the subsystem uses.
 */
function boxRoleOf(cwd) {
  try {
    return integrator.role(loadLandingConfig(cwd), cwd).role === 'mirror' ? 'mirror' : 'integrator';
  } catch (error) {
    return 'integrator'; /* HANDLE: no usable landing policy ⇒ no integrator configured */
  }
}

/**
 * The target's tip, or null. A pass with no tip proves no containment and invents none, so a
 * missing target is a degraded census, never a wrong one.
 */
function targetTipOf(cwd) {
  try {
    const config = loadLandingConfig(cwd);
    return revParseOrNull(cwd, branchRef(config.target));
  } catch (error) {
    return null; /* HANDLE: no policy or no target ⇒ nothing to probe against */
  }
}

/**
 * The target branch NAME, or null. Kept apart from `targetTipOf` only so the recovery pass can name
 * the target in a report line; a missing policy is a degraded pass, never a wrong one.
 */
function targetNameOf(cwd) {
  try {
    const name = loadLandingConfig(cwd).target;
    return typeof name === 'string' && name ? name : null;
  } catch (error) {
    return null; /* HANDLE: no usable landing policy ⇒ no target name */
  }
}

/**
 * Everything the pass resolves about this box in one place: the landing root (null ⇒ no store, so a
 * census never creates the store it reports on), this box's role, the target's name and its tip. The
 * verb and the recovery pass read the SAME context, so the two can never disagree about WHICH box or
 * WHICH target they are looking at.
 */
function passContext(cwd) {
  const root = state.landingDir(cwd);
  if (!fs.existsSync(root)) return null;
  return { root, boxRole: boxRoleOf(cwd), target: targetNameOf(cwd), targetTip: targetTipOf(cwd) };
}

/**
 * Run the pass over this checkout: the landing root, this box's role, the target's tip, and the
 * ancestry probe bound to the CHECKOUT (never to the landing dir — `git` must run in a work tree).
 * Shared by the verb and by the follower tick (`lib/fleet-origin-follower.js`), so the two callers
 * cannot drift into two different censuses.
 *
 * Returns the summary, or `null` when this box has no landing store at all: the pass takes the queue
 * mutex, which mkdirs `<root>`, and a CENSUS must never create the store it reports on.
 *
 * @param {string} cwd
 * @param {object|null} [ctx]  a `passContext(cwd)` result, when the caller already resolved one
 * @returns {object|null}
 */
function runPass(cwd, ctx = passContext(cwd)) {
  if (!ctx) return null;
  return accounting.accountJobs({
    root: ctx.root,
    boxRole: ctx.boxRole,
    targetTip: ctx.targetTip,
    probe: (tip, oid) => isAncestor(cwd, tip, oid),
  });
}

/**
 * The recovery pass, riding the same beat (`land account`, spawned by the follower tick). A
 * throwing pass is REPORTED, never fatal — the census output is still printed, because a repair that
 * failed must not cost the report the operator needs to see why.
 */
function runRecovery(cwd, ctx) {
  try {
    return recovery.recoverStrandedJobs({
      root: ctx.root,
      cwd,
      target: ctx.target || undefined,
      targetTip: ctx.targetTip,
      boxRole: ctx.boxRole,
    });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    return { settled: [], recovered: [], flagged: [], scanned: 0, error: message };
  }
}

/**
 * Make the escalation VISIBLE in the census the operator reads. A job the pass refused because it
 * is already at the rescue bound is NOT repaired — it stays exactly where it is, so the classifier still
 * lists it (that is the report arm working). This annotates that job's `unaccounted[]` reason with the
 * number of rescues it has already had (`<reason>:rescued-<count>`), so a human sees "rescued N times",
 * not a job that merely looks stranded. It rewrites NOTHING on disk (`accounting.json` is already
 * written by `accountJobs` with the classifier's own reason) and touches no count: only the returned
 * payload's rows change, and only for the jobs the pass escalated THIS run.
 *
 * @param {object} summary  the census summary (`runPass`)
 * @param {object} result   the recovery result (`runRecovery`)
 * @returns {object} the same summary, with escalated rows annotated
 */
function annotateEscalations(summary, result) {
  const rescues = new Map();
  for (const row of result.flagged || []) {
    if (row && row.reason === recovery.REPORT_REASON.RESCUE_BOUND_REACHED && Number.isSafeInteger(row.count)) {
      rescues.set(row.id, row.count);
    }
  }
  if (rescues.size === 0) return summary;
  summary.unaccounted = summary.unaccounted.map((row) => (
    rescues.has(row.id) ? { ...row, reason: `${row.reason}:rescued-${rescues.get(row.id)}` } : row
  ));
  return summary;
}

// The census the pass wrote,
// as `land status` reads it. `land status` never re-runs the pass (one classifier, in
// `accounting.js`); it reads `<root>/accounting.json` and renders it. The file is therefore the beat:
// The staleness rule says "if the beat is removed, accounting.json goes stale and land status reports accounting.at
// age", which the staleness line below does.
const CENSUS_FILENAME = 'accounting.json';
// How old the census may be before the status line says so. The follower tick runs the pass every
// fifteen minutes, so an hour is four missed beats — stale by any reading, and quiet on a normal box.
const UNACCOUNTED_CENSUS_STALE_MS = 60 * 60 * 1000;

/**
 * The census, shaped for `land status`. Rows come from `queue-read-models.js#unaccountedRows`
 * which recomputes every `ageMs` from the row's own `firstSeenAt` and the caller's `now` — the
 * age is never stored, exactly as `parkedRows` recomputes its own.
 *
 * A missing store, a missing file or a torn one is NOT an error here: the status surface must render
 * with or without a census, so an unreadable census is `present: false` and zero rows. Nothing is
 * created by a read.
 *
 * @param {string} root  the landing dir
 * @param {number} [now] injectable clock, default `Date.now`
 * @returns {{present:boolean, at:number|null, boxRole:string|null, counts:object|null, accounting:object|null,
 *            structural:number, residual:number, oldestStructuralAgeMs:number|null, rows:Array}}
 */
function unaccountedStatus(root, now = Date.now()) {
  const census = root ? state.readJsonSafe(path.join(root, CENSUS_FILENAME)) : null;
  if (!census || typeof census !== 'object' || Array.isArray(census)) {
    return {
      present: false,
      at: null,
      boxRole: null,
      counts: null,
      accounting: null,
      structural: 0,
      residual: 0,
      oldestStructuralAgeMs: null,
      rows: [],
    };
  }
  const rows = readModels.unaccountedRows(census, { now });
  const counts = readModels.unaccountedCounts(rows);
  const accountingBlock = {
    at: Number.isFinite(census.at) ? census.at : null,
    boxRole: typeof census.boxRole === 'string' ? census.boxRole : null,
    counts: census.counts && typeof census.counts === 'object' ? census.counts : null,
  };
  return { present: true, ...accountingBlock, accounting: accountingBlock, ...counts, rows };
}

/**
 * The `land status` lines: the count line `unaccounted: N structural (oldest Xd), M residual`
 * in the shape of the existing `parked: N` line, then ONE line per structural row — structural is the
 * number that must be zero, so it is normally just the count line — and a line saying so when the
 * census is stale or absent. RESIDUAL rows are never listed here: a busy host can hold hundreds of
 * them, and printing that many lines of dead jobs is the noise that gets a real
 * alarm ignored. Their COUNT is still on the line, and `land account` lists them all.
 *
 * @param {object} status  a `unaccountedStatus` result
 * @param {number} [now]   injectable clock, default `Date.now`
 * @returns {string[]}
 */
function unaccountedLines(status, now = Date.now()) {
  const oldest = status.oldestStructuralAgeMs === null ? 'none' : formatAge(status.oldestStructuralAgeMs);
  const lines = [`unaccounted: ${status.structural} structural (oldest ${oldest}), ${status.residual} residual`];
  for (const row of status.rows) {
    if (!row || row.severity !== readModels.UNACCOUNTED_ALARM_SEVERITY) continue;
    lines.push(`  ${row.id} ${row.state || '?'} ${row.branch} ${row.reason} ${formatAge(row.ageMs)}`);
  }
  if (!status.present) {
    lines.push('  (no accounting.json — the census pass has not run on this box)');
  } else if (Number.isFinite(status.at) && now - status.at > UNACCOUNTED_CENSUS_STALE_MS) {
    lines.push(`  (census is ${formatAge(now - status.at)} old — the census pass has not run recently)`);
  }
  return lines;
}

/**
 * `land account [--json]`. Always exit 0: the pass is a report, and "there are stranded jobs" is the
 * report's CONTENT, not a failure of the verb (the report owns the alarm).
 */
async function cmdAccount(opts, cwd) {
  const json = Boolean(opts && opts.flags && opts.flags.has('json'));
  const ctx = passContext(cwd);
  if (!ctx) {
    // No store ⇒ nothing to classify. Say so instead of creating one (see `runPass`).
    if (json) process.stdout.write(`${JSON.stringify({ at: null, boxRole: null, counts: null, unaccounted: [], contract: null })}\n`);
    else process.stdout.write('account: no landing store in this repository\n');
    return 0;
  }
  const summary = runPass(cwd, ctx);
  // Integrator-only. On a mirror this stays `null`, so the JSON keeps exactly the five census
  // keys the census pins; on an integrator the repair rides the pass and its outcome is reported BESIDE the
  // census (the census summary itself is unchanged — `recovery` is not part of it).
  const recoveryResult = ctx.boxRole === 'integrator' ? runRecovery(cwd, ctx) : null;
  // A refused-at-the-bound job must be visible with its count wherever the census is printed, so
  // the annotation happens BEFORE either renderer reads `summary`. On a mirror `recoveryResult` is null
  // — this is a no-op, so the mirror JSON is byte-for-byte what it was.
  if (recoveryResult) annotateEscalations(summary, recoveryResult);
  if (json) {
    process.stdout.write(`${JSON.stringify(recoveryResult ? { ...summary, recovery: recoveryResult } : summary)}\n`);
    return 0;
  }
  // The human line mirrors the `parked: N (oldest Xd)` shape `land status` already prints, split by
  // severity: structural is the number that must be zero, residual is a work list.
  const structural = summary.unaccounted.filter((row) => row.severity === 'structural').length;
  process.stdout.write(`account: box ${summary.boxRole} at ${new Date(summary.at).toISOString()}\n`);
  process.stdout.write(`  drainable ${summary.counts.drainable}  handed-off ${summary.counts.handedOff}  closed ${summary.counts.closed}  unaccounted ${summary.counts.unaccounted} (structural ${structural}, residual ${summary.counts.unaccounted - structural})\n`);
  for (const row of summary.unaccounted) {
    process.stdout.write(`  ${row.severity} ${row.id} ${row.state || '?'} ${row.branch} ${row.reason} ${row.ageMs === null ? 'age unknown' : `${Math.floor(row.ageMs / 86400000)}d`}\n`);
  }
  if (recoveryResult) {
    // Escalations are named apart from the other reports, so an operator sees a job the pass has
    // STOPPED repairing (it is at the rescue bound) rather than a job it merely could not repair.
    const escalated = (recoveryResult.flagged || []).filter((row) => row.reason === recovery.REPORT_REASON.RESCUE_BOUND_REACHED).length;
    process.stdout.write(`  recovery: repaired ${recoveryResult.recovered.length}, settled ${recoveryResult.settled.length}, reported ${recoveryResult.flagged.length} (escalated ${escalated})${recoveryResult.error ? ` (error: ${recoveryResult.error})` : ''}\n`);
  }
  return 0;
}

module.exports = {
  FLAG_SPECS,
  boxRoleOf,
  targetTipOf,
  passContext,
  runPass,
  cmdAccount,
  // The read side `land status` renders — the census as data (`unaccountedStatus`) and as
  // lines (`unaccountedLines`). Kept here, not in `bin/land.js`, because that file is size-frozen.
  CENSUS_FILENAME,
  UNACCOUNTED_CENSUS_STALE_MS,
  unaccountedStatus,
  unaccountedLines,
};
