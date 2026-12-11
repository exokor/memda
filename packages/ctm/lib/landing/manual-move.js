'use strict';
// The record of a
// MANUAL move of the landing target — hand plumbing (`git commit-tree` + `LAND_ALLOW_MANUAL=1 git
// update-ref`) that previously left no receipt, no metrics row and no
// post-merge check.
//
// The guard (`tools/landing-ref-guard.sh`) is the only caller in production, and it calls it from the
// reference-transaction hook's `committed` phase — the phase that cannot abort. Two consequences this
// module owns:
//
//   * the move HAS happened, so nothing here may undo it, and an error is REPORTED (a stderr line plus
//     one row in `<common>/landing/manual-moves.failed.jsonl`, which `lib/landing/status.js` reads),
//     never thrown at a transaction that already committed;
//   * the receipt is the SAME `om-` receipt an owner-directed merge writes, with `kind: 'manual'`
//     so `runMergeCheck`, `land status` and the CTM chip then work with no new reader.
//
// The reason is the whole point of the record (the rule is enforced in the guard): the ordering
// text, in `quote`, exactly as an owner-directed merge carries it.

const os = require('os');
const path = require('path');

const { boolFlag } = require('../env-flags');
const { commonDir, runGitRaw } = require('./git');
const ownerMerge = require('./owner-merge');
const status = require('./status');

const ZERO_OID_RE = /^0+$/;
// This module's own vocabulary: a manual move has no session and no branch; both are stated, never guessed.
const MANUAL_BRANCH = '(manual)';
const LANDING_DIRNAME = 'landing';

function recordEnabled() {
  return boolFlag('LAND_MANUAL_RECORD', true);
}

function toMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const parsed = Date.parse(now);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

function currentUser() {
  try {
    return os.userInfo().username;
  } catch (error) {
    /* expected: no passwd entry for this uid (a container) — USER is the shell's own answer */
    return process.env.USER || process.env.LOGNAME || null;
  }
}

// The branch name a receipt's `target` field carries (`main`, not `refs/heads/main`): the guard hands
// us the full ref because that is what git's transaction names.
function shortTarget(target) {
  const clean = String(target || '').replace(/^refs\/heads\//, '');
  return clean || 'main';
}

function targetRef(target) {
  return `refs/heads/${shortTarget(target)}`;
}

function allZero(oid) {
  return typeof oid === 'string' && oid.length > 0 && ZERO_OID_RE.test(oid);
}

// One oid from the repository, or null — a resolution failure is "not knowable here", never a throw
// (this runs after the move committed; there is nothing to abort).
function revParseOrNull(cwd, rev) {
  const res = runGitRaw(cwd, ['rev-parse', '--verify', '--quiet', rev]);
  if (res.status !== 0) return null;
  const oid = res.stdout.trim();
  return oid && !allZero(oid) ? oid : null;
}

// The pre-move value of the target. Git hands the hook an all-zero old oid for a bare
// `git update-ref <ref> <new>` on an existing ref, so the transaction's own value is only trustworthy
// when it is non-zero; otherwise the reflog's previous entry is the honest answer, and `null` when
// even that is gone (a fresh ref, or a reflog that was pruned).
function previousValue(cwd, target, from) {
  if (from && !allZero(from)) return from;
  return revParseOrNull(cwd, `${targetRef(target)}@{1}`);
}

// A move that moved nothing (an identity write, or a deletion to the null oid) is not a manual move
// and gets no receipt: this records MOVES, and a receipt for "main is main" would be a lie on
// `land status`.
function isMove(fromOid, toOid) {
  if (!toOid || allZero(toOid)) return false;
  return fromOid !== toOid;
}

/**
 * Record one manual move of the target: the receipt, the metrics row, the containment settle and the
 * deferred post-merge check — the same four steps `runOwnerMerge` performs after its own move.
 *
 * `startCheck(receipt, { cwd })` is the injection seam (default `ownerMerge.defaultStartCheck`), so the
 * focused test never starts a real gate.
 *
 * @returns {Promise<{receiptId:string|null, checkDir:string|null, settledJobs:string[], skipped?:string}>}
 */
async function recordManualMove({
  cwd = process.cwd(),
  from = null,
  to = null,
  target = 'main',
  reason = null,
  host = null,
  user = null,
  pid = null,
  now,
  startCheck = ownerMerge.defaultStartCheck,
} = {}) {
  const nowMs = toMs(now);
  const common = commonDir(cwd);
  const root = path.join(common, LANDING_DIRNAME);
  const targetName = shortTarget(target);
  const toOid = to || revParseOrNull(cwd, targetRef(targetName));
  const fromOid = previousValue(cwd, targetName, from);
  if (!isMove(fromOid, toOid)) {
    return { receiptId: null, checkDir: null, settledJobs: [], skipped: 'no_move' };
  }

  // The receipt CTM writes for an owner-directed merge, with the manual facts on it.
  const created = ownerMerge.createReceipt({
    common,
    session: null,
    quote: reason === undefined ? null : reason,
    branch: MANUAL_BRANCH,
    tip: toOid,
    target: targetName,
    now: nowMs,
  });
  let receipt = ownerMerge.writeReceipt(common, {
    ...created.receipt,
    kind: 'manual',
    state: 'merged',
    from: fromOid,
    to: toOid,
    shape: 'manual',
    host: host || os.hostname(),
    user: user || currentUser(),
    pid: pid === null || pid === undefined ? process.pid : pid,
    finished_at: isoOf(nowMs),
    error: null,
  });
  ownerMerge.appendOwnerMergeMetric({
    root, receiptId: receipt.id, session: null, branch: MANUAL_BRANCH, from: fromOid, to: toOid, shape: 'manual', nowMs,
  });

  // REPORT rather than fail the record — the target has already moved, and "merged" is the
  // honest answer even when the queue or the check could not be updated. An error here is re-thrown
  // only as a typed failure the CLI turns into the failed-moves row.
  try {
    receipt = ownerMerge.writeReceipt(common, {
      ...receipt,
      settledJobs: ownerMerge.settleContainedJobs({ cwd, root, to: toOid, receiptId: receipt.id, nowMs }),
    });
  } catch (error) {
    const failure = { code: typeof error.code === 'string' ? error.code : 'settle_failed', message: String(error.message || error) };
    receipt = ownerMerge.writeReceipt(common, { ...receipt, settledJobs: [], settleError: failure });
  }

  let checkDir = null;
  try {
    const started = await startCheck(receipt, { cwd });
    checkDir = started && started.dir ? started.dir : null;
    receipt = ownerMerge.writeReceipt(common, {
      ...receipt,
      check: { state: 'pending', dir: checkDir, log: null, failedPhases: [] },
    });
  } catch (error) {
    /* expected: no service manager, no durable-job script or a refused unit — the move stands and the
       check records why it never started */
    receipt = ownerMerge.writeReceipt(common, {
      ...receipt,
      check: {
        state: 'skipped',
        dir: null,
        log: null,
        failedPhases: [],
        error: { code: typeof error.code === 'string' ? error.code : 'check_start_failed', message: String(error.message || error) },
      },
    });
  }

  return { receiptId: receipt.id, checkDir, settledJobs: (receipt.settledJobs || []).slice() };
}

// --- CLI -----------------------------------------------------------------------------------------
// `node packages/ctm/lib/landing/manual-move.js record --from O --to N --target REF`
// Reason from LAND_MANUAL_REASON (the guard passes its own environment through). Exit 0 recorded,
// 1 failed — and a failed record is a ROW, the move stands.

const USAGE = 'usage: manual-move.js record --to <oid> [--from <oid>] [--target <ref>] [--reason <text>]';

function parseArgs(argv) {
  const args = { command: null, from: null, to: null, target: 'main', reason: null };
  const rest = Array.isArray(argv) ? argv.filter((entry) => entry !== undefined) : [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === 'record') { args.command = 'record'; continue; }
    const next = () => rest[index + 1];
    if (arg === '--from') { args.from = next(); index += 1; continue; }
    if (arg === '--to') { args.to = next(); index += 1; continue; }
    if (arg === '--target') { args.target = next(); index += 1; continue; }
    if (arg === '--reason') { args.reason = next(); index += 1; continue; }
    return { ok: false, error: `unknown argument: ${arg}` };
  }
  if (args.command !== 'record') return { ok: false, error: 'missing subcommand: record' };
  if (!args.to) return { ok: false, error: 'missing --to' };
  return { ok: true, args };
}

/**
 * The CLI. `startCheck`/`now`/`cwd` are seams for the focused test, which drives this the same way the
 * guard's detached launch does (and never starts a real gate).
 */
async function main(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, startCheck, now } = {}) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`manual-move: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const reason = parsed.args.reason !== null && parsed.args.reason !== undefined
    ? parsed.args.reason
    : (env.LAND_MANUAL_REASON || '');
  // The same flag the guard reads, read once more here — with the feature off, a manual move
  // is exactly what it was before this module existed (nothing written), whatever launched this.
  if (!recordEnabled()) return 0;

  let result;
  try {
    result = await recordManualMove({ cwd, from: parsed.args.from, to: parsed.args.to, target: parsed.args.target, reason, startCheck, now });
  } catch (error) {
    const row = status.failedMoveRow({
      target: shortTarget(parsed.args.target),
      // The transaction's own old oid is all-zero for the bare `git update-ref` form the hand path
      // uses; the row should still name the value main had BEFORE it moved.
      from: previousValue(cwd, parsed.args.target, parsed.args.from),
      to: parsed.args.to || null,
      reason,
      host: os.hostname(),
      user: currentUser(),
      pid: process.pid,
      error,
    });
    // One row on the failed-record ledger `land status` prints. A repository that cannot be
    // resolved at all is the one case with no ledger — the stderr line is then the whole record.
    let common = null;
    try {
      common = commonDir(cwd);
    } catch (resolveError) {
      /* expected: cwd is not a repository (or git is unreadable) — the stderr line below stands alone */
      common = null;
    }
    const file = common ? status.appendFailedMove(common, row) : null;
    const code = typeof error.code === 'string' ? error.code : 'record_failed';
    process.stderr.write(
      `manual-move: FAILED to record ${row.target} ${String(row.from || '-').slice(0, 12)} -> ${String(row.to || '-').slice(0, 12)}: ${code}: ${String(error.message || error)}`
      + `${file ? ` (row: ${file})` : ' (row could not be written)'}\n`
      + 'the move stands and is UNRECORDED; write the reason down by hand\n',
    );
    return 1;
  }
  if (result.receiptId) {
    process.stdout.write(`manual-move: recorded ${result.receiptId} (${shortTarget(parsed.args.target)} -> ${String(parsed.args.to).slice(0, 12)})\n`);
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`manual-move: ${String((error && error.stack) || error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  MANUAL_BRANCH,
  USAGE,
  recordEnabled,
  shortTarget,
  targetRef,
  previousValue,
  isMove,
  parseArgs,
  recordManualMove,
  main,
};
