'use strict';
// The landing queue: what a SETTLED verify run owes the requests it PROVED green.
//
// WHY THIS EXISTS. `stream-red.js` mints a PROVISIONAL `quarantine_fix` request the moment a phase
// finishes red, and the end settle CONFIRMS it (`promote`: `provisional.confirmed = true` + the ledger row
// `confirmed = true`). `finishRun` closes only the rows this run created and no settle ever confirmed, so a
// CONFIRMED request is correctly left OPEN — but NOTHING ever closes it afterwards. The result is a ledger
// of hundreds of open requests whose file ran green in a later PASS verify and which only a human
// `land fix-request close <id> --reason already_green --fix-commit <sha>` can retire.
//
// Closes them, with EXACTLY the rule the manual claim uses: the write goes through
// `fix-request.js#closeFixRequest` with `reason: 'already_green'` and `fixCommit` = the request's own
// verifier tip, so the request's `closed.provenBy` is the proof (`{ tip, at, verdict }` of the
// newest containing verdict) and NOT a second, weaker rule. Two things make the automatic call STRICTER
// than a bare claim, never looser:
//
//   * a PASS verdict is REQUIRED (a FAIL observed a red; a verdict this build cannot read proves nothing);
//   * every unit's FILE must have been EXECUTED in that run. A run that did not select a file proves
//     nothing about it: while a unit is quarantined the runner reclassifies its failure as QUARANTINED, so
//     its identity never appears red AND a narrow selection may skip the file entirely. The executed set is
//     read from the run's own gate log — see `parseExecutedFiles`.
//
// The remaining two conditions are inside `closeFixRequest` itself and are not re-implemented here:
// `quarantineClaimUnproven` (a `quarantine_fix` closes only when no unit still has an active ledger entry
// at the proving verdict's own tip) and the containment/red-list test of `readFixProof`. A `claimed` or
// `still_red` result means the request STAYS OPEN.
//
// This is the ORPHAN SWEEP. A stream-red ledger whose run never settled (its job id has no `{event:'verify'}`
// verdict row) leaves its `created:true, confirmed:false` rows open for ever — `finishRun` never runs for a
// job id that produced no verdict. When a LATER run settles on a descendant tip, the orphan's red has been
// re-observed on a line of history that contains it, so each of its rows whose unit file THIS run executed is
// closed `superseded` (a NON-claim close, exactly the shape `finishRun` writes). It is deliberately
// conservative: the ledger's tip must have NO verdict row at all and must be an ancestor of the settled tip.
//
// WHERE THE EXECUTED SET COMES FROM. There is no structured per-run executed list: the gate's
// `--selection-out` record carries `executed: null` (an explicit placeholder) and its `files.byVerdict`
// holds COUNTS, not a file list, while `tests/.timings.json` accumulates entries across runs. The run log is
// what `auditCoverage` already trusts for the run's own reds, and the runner prints one
// `\n▶ <file>\n` per completed LOGICAL file (`tools/test-runner-adapter/parts/02-read-delegated.js:690`,
// gated on `!quiet`, and the gate never passes `--quiet`). Those rows are relative to the phase's LAUNCHER
// directory, so they are mapped to repository-relative paths with the SAME routing table the red-file
// attribution uses (`train-log-parser.js#normalizeTestPath`, keyed off the enclosing
// `[test-gate] >>> <phase>` header). Verified read-only against the live integrator's log: under
// `>>> ctm-unit`, `▶ tests/access-card-relay-title.test.js` maps to
// `packages/ctm/tests/access-card-relay-title.test.js`; under `>>> test-substrate`,
// `▶ tests-integration/dependency-lint-scanner.test.js` maps to itself. Nested-run transcripts are prefixed
// with `#` (`# ▶ ...`) and are never at column 0, so the anchored row regex skips them.
//
// EVERYTHING IS INJECTED (fix-request reads/writes, the metrics stream, the ledgers, the git containment
// probe and the at-revision quarantine reader), so a unit test drives the whole decision with no repository
// and no log. A dependency this module does not have is a SKIP, never a throw: it runs in the verifier's
// tail, where a failure must not disturb the run's settlement (every catch reports and returns).

const trainLogParser = require('./train-log-parser');

// The request kind this module acts on. Nothing else (`main_red`, `code_red`, `fix_forward`, `conflict`,
// `queue_rule`) is proved green by a test verdict, so nothing else is touched.
const REQUEST_KIND = 'quarantine_fix';
// The claim word. `by` differs from the CLI's (`land`) only in attribution — the RULE is
// `closeFixRequest`'s, spelled once, so the automatic close can never write a shape a manual claim could not.
const ALREADY_GREEN = 'already_green';
// The NON-claim reason: the orphan's own run never settled, so this close claims nothing about the red.
const SUPERSEDED = 'superseded';
const BY = 'verifier';

// The gate's own phase header (`train-log-parser.js#GATE_PHASE_HEADER`, same shape) — it decides which
// LAUNCHER directory a `▶` row is relative to.
const GATE_PHASE_HEADER = /^\[test-gate\] >>> (\S+)\s*$/;
// The runner's per-completed-file marker, at column 0: `\n▶ tests/x.test.js\n`. A TAP-relayed copy is
// prefixed with `#` and never matches, so a nested run's transcript is never read as this run's execution.
const EXECUTED_FILE_ROW = /^▶\s+(\S.*?)\s*$/;

function report(text) {
  try {
    process.stderr.write(`[settled-green-close] ${text}\n`);
  } catch (error) {
    /* expected: stderr itself is gone (a closed stream) — nothing further to do */
    void error;
  }
}

function messageOf(error) {
  return (error && error.message) || String(error);
}

/** Two spellings of ONE repository path (`normalizeTestPath`'s prefix rule, read the other way). Pure. */
function samePath(a, b) {
  const x = String(a === undefined || a === null ? '' : a).replace(/\\/g, '/');
  const y = String(b === undefined || b === null ? '' : b).replace(/\\/g, '/');
  if (!x || !y) return false;
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/**
 * The repository-relative set of files the run EXECUTED, read from its own gate log.
 *
 * A `[test-gate] >>> <phase>` header sets the phase the following rows belong to; every `▶ <file>` row is
 * mapped through `train-log-parser.js#normalizeTestPath(raw, null, phase, {root})` — the SAME routing
 * `parseLogFailures`/`failure-identity.js` use, so a row is spelled exactly as the request's `units[].file`.
 * Duplicates are dropped (a bundle fires the marker once per member row, and a phase can repeat a file).
 *
 * PURE: no I/O, no clock. An empty/unreadable text yields an empty set, which closes nothing.
 *
 * @param {string} logText the run's gate-log window (`[startOffset, EOF)`)
 * @param {{repoRoot?: string}} [options] `repoRoot` selects the VERIFIED repository's layout table
 * @returns {Set<string>}
 */
function parseExecutedFiles(logText, { repoRoot = '' } = {}) {
  const files = new Set();
  const opts = repoRoot ? { root: repoRoot } : {};
  let phase = null;
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    const header = GATE_PHASE_HEADER.exec(line);
    if (header) {
      phase = header[1];
      continue;
    }
    const row = EXECUTED_FILE_ROW.exec(line);
    if (!row) continue;
    const file = trainLogParser.normalizeTestPath(row[1], null, phase, opts);
    if (file) files.add(file);
  }
  return files;
}

/** Is this file one the run executed? Exact match first, then the `normalizeTestPath` tail rule. Pure. */
function wasExecuted(executedFiles, file) {
  if (!executedFiles || typeof executedFiles.has !== 'function') return false;
  if (executedFiles.has(file)) return true;
  for (const candidate of executedFiles) {
    if (samePath(candidate, file)) return true;
  }
  return false;
}

/** EVERY unit names a file the run executed. A unit with no file proves nothing, so it never closes. Pure. */
function unitsExecuted(record, executedFiles) {
  const units = Array.isArray(record && record.units) ? record.units.filter((unit) => unit && unit.file) : [];
  if (!units.length) return false;
  return units.every((unit) => wasExecuted(executedFiles, unit.file));
}

/** The commit the request's claim is decided on: its own `verifierTip`, then the evidence's tip. Pure. */
function requestTipOf(record) {
  const evidence = record && record.evidence;
  const candidates = [
    record && record.verifierTip,
    evidence && evidence.verifierTip,
    evidence && evidence.tip,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/** A request a person (or a session) owns is never closed automatically: the fixer's channel. */
function hasOwnerSession(record) {
  const session = record && record.session;
  if (!session) return false;
  if (typeof session === 'string') return session.trim() !== '';
  return Boolean(session.id);
}

/** The injected containment probe, made safe: no probe, or a probe that throws, is the conservative false. */
async function isContained(isAncestor, ancestor, descendant) {
  if (typeof isAncestor !== 'function' || !ancestor || !descendant) return false;
  try {
    return Boolean(await isAncestor(ancestor, descendant));
  } catch (error) {
    /* REPORT: a probe that cannot answer proves nothing — the request is left open, never closed */
    report(`ancestor probe failed (${ancestor}, ${descendant}): ${messageOf(error)}`);
    return false;
  }
}

/**
 * Decide ONE request. Returns `{bucket, id}` when this call acted on it (`closed` = the write landed,
 * `skipped` = the claim did not prove), or `null` when the request is not this module's business.
 *
 * The gates, in order (each is a reason to leave the request OPEN, never to close it): the kind, an
 * existing close, a named owner session, a decidable fix commit, every unit executed, and the fix commit
 * contained in the settled tip. The final arbiter is `closeFixRequest` itself.
 */
async function considerGreen(record, ctx, deps) {
  if (!record || String(record.kind || '') !== REQUEST_KIND) return null;
  if (record.closed) return null;
  if (hasOwnerSession(record)) return null;
  const fixCommit = requestTipOf(record);
  if (!fixCommit) return null;
  if (!unitsExecuted(record, ctx.executedFiles)) return null;
  if (!(await isContained(deps.isAncestor, fixCommit, ctx.tip))) return null;
  if (typeof deps.closeFixRequest !== 'function') return null;
  const id = String(record.id);
  const closed = await deps.closeFixRequest(ctx.root, id, {
    reason: ALREADY_GREEN,
    by: BY,
    fixCommit,
    // The SAME containment seam this module was handed is threaded into the proof read, so the two
    // containment questions ("is the fix commit in this tip" and "does the proving verdict contain it") are
    // answered the same way — one probe, one answer, in production and in a unit test alike.
    isAncestor: deps.isAncestor,
    repoRoot: deps.repoRoot,
    readActiveAt: deps.readActiveAt,
  });
  // Branch on `code`, NEVER on `ok` — a `claimed` close is `ok:true` and writes nothing.
  return { bucket: closed && closed.code === 'closed' ? 'closed' : 'skipped', id };
}

/**
 * The run identities a PASS/FAIL `{event:'verify'}` row names (the "has settled" test). A settled run
 * is identified by its `tip` — the field the verifier's rows always carry — and, when a row also names
 * its `jobId`, by that too, so a run that settled is never mistaken for an orphan however its row is
 * spelled. A row with any other verdict (or none) settles nothing.
 */
function settledRunsFromRows(rows) {
  const settled = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'verify') continue;
    const verdict = row.verdict === undefined || row.verdict === null ? '' : String(row.verdict);
    if (verdict !== 'PASS' && verdict !== 'FAIL') continue;
    if (typeof row.tip === 'string' && row.tip) settled.add(row.tip);
    if (typeof row.jobId === 'string' && row.jobId) settled.add(row.jobId);
  }
  return settled;
}

/**
 * Close the orphan rows of ONE ledger whose run will never settle. Mutates `ledger.units` in place
 * for the rows it closes and returns their request ids; the caller persists the ledger.
 */
async function closeOrphanRows(ctx, ledger, deps) {
  const closed = [];
  let dirty = false;
  for (const row of Array.isArray(ledger.units) ? ledger.units : []) {
    if (!row || row.closed || row.confirmed || row.created !== true) continue;
    const record = ctx.byId.get(String(row.requestId));
    if (!record || record.closed) continue;
    if (!unitsExecuted(record, ctx.executedFiles)) continue;
    try {
      await deps.closeFixRequest(ctx.root, String(row.requestId), { reason: SUPERSEDED, by: BY });
    } catch (error) {
      /* REPORT: one row that cannot be closed is left for the next settled run (the close is idempotent) */
      report(`orphan close of ${row.requestId} failed: ${messageOf(error)}`);
      continue;
    }
    row.closed = true;
    dirty = true;
    closed.push(String(row.requestId));
  }
  if (dirty && typeof deps.writeLedger === 'function') {
    try {
      await deps.writeLedger(ctx.root, ledger);
    } catch (error) {
      /* REPORT: unmarked rows are simply re-examined next pass — the requests are already closed on disk */
      report(`orphan ledger write failed: ${messageOf(error)}`);
    }
  }
  return closed;
}

/**
 * Every OTHER ledger whose job id has no verdict and whose tip is an ancestor of the settled tip.
 * Conservative by construction: no metrics read, or no ledger list, sweeps nothing.
 */
async function sweepOrphans(ctx, deps) {
  if (typeof deps.listLedgers !== 'function' || typeof deps.closeFixRequest !== 'function') return [];
  let rows = [];
  try {
    rows = typeof deps.readMetrics === 'function' ? (((await deps.readMetrics(ctx.root)) || {}).rows) || [] : [];
  } catch (error) {
    /* REPORT: "settled" cannot be decided without the metrics stream, so nothing is swept this pass */
    report(`metrics read failed: ${messageOf(error)}`);
    return [];
  }
  const settled = settledRunsFromRows(rows);
  const ledgers = await deps.listLedgers(ctx.root);
  const closedIds = [];
  for (const entry of Array.isArray(ledgers) ? ledgers : []) {
    const id = entry && entry.verifyJobId ? String(entry.verifyJobId) : '';
    const ledger = entry && entry.ledger;
    if (!id || !ledger || id === ctx.verifyJobId) continue;
    const ledgerTip = typeof ledger.tip === 'string' ? ledger.tip : '';
    if (!ledgerTip || settled.has(ledgerTip) || settled.has(id)) continue; // a verdict exists for this run — `finishRun` owns it
    if (!(await isContained(deps.isAncestor, ledgerTip, ctx.tip))) continue;
    const ids = await closeOrphanRows(ctx, ledger, deps);
    if (ids.length) closedIds.push(...ids);
  }
  return closedIds;
}

/**
 * The verifier tail's one entry point (called from `stream-red.js#settleRequests`, which owns the log read
 * and the production seams). Never throws: the settlement of the run must not depend on this pass.
 *
 * @param {{root: string, tip?: string|null, verdict?: string|null, verifyJobId?: string|null,
 *          executedFiles?: Set<string>|null, nowMs?: number}} options
 *        `executedFiles` is the repository-relative set the run executed (`parseExecutedFiles`); an empty or
 *        missing set closes nothing.
 * @param {{repoRoot?: string|null, readFixRequests?: Function, readMetrics?: Function, listLedgers?: Function,
 *          writeLedger?: Function, closeFixRequest?: Function, isAncestor?: Function,
 *          readActiveAt?: Function}} [deps]
 * @returns {Promise<{closed: string[], orphans: string[], skipped: string[]}>}
 */
async function settleRequests(options, deps = {}) {
  const root = options && options.root;
  const result = { closed: [], orphans: [], skipped: [] };
  if (!root) return result;
  const tip = options && options.tip ? String(options.tip) : '';
  const verdict = options && options.verdict ? String(options.verdict) : '';
  const verifyJobId = options && options.verifyJobId ? String(options.verifyJobId) : '';
  const executedFiles = options && options.executedFiles instanceof Set ? options.executedFiles : new Set();
  let requests = [];
  try {
    requests = typeof deps.readFixRequests === 'function' ? await deps.readFixRequests(root) : [];
  } catch (error) {
    /* REPORT: an unreadable fix-request store proves nothing — no close is made this pass */
    report(`read fixes failed: ${messageOf(error)}`);
    return result;
  }
  const byId = new Map();
  for (const record of Array.isArray(requests) ? requests : []) {
    if (record && record.id) byId.set(String(record.id), record);
  }
  if (verdict === 'PASS') {
    for (const record of byId.values()) {
      try {
        const outcome = await considerGreen(record, { root, tip, executedFiles }, deps);
        if (outcome) result[outcome.bucket].push(outcome.id);
      } catch (error) {
        /* REPORT: one request that cannot be closed must not disturb the settlement, nor the others */
        report(`close of ${record && record.id} failed: ${messageOf(error)}`);
      }
    }
  }
  try {
    result.orphans = await sweepOrphans({ root, tip, verifyJobId, executedFiles, byId }, deps);
  } catch (error) {
    /* REPORT: the orphan sweep is best-effort; a failure must not disturb the run's own settlement */
    report(`orphan sweep failed: ${messageOf(error)}`);
  }
  return result;
}

module.exports = {
  ALREADY_GREEN,
  SUPERSEDED,
  // Exported for the tests and for `stream-red.js#settleRequests`: the log reader and the decision's pure
  // pieces, so a case can pin each rule without a repository, a log or a verdict row.
  parseExecutedFiles,
  settleRequests,
  samePath,
  unitsExecuted,
  requestTipOf,
  hasOwnerSession,
  settledRunsFromRows,
};
