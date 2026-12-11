'use strict';
// THE FIX-REQUEST FILE — the second channel a held FAIL reaches a person
// through when no live submitter exists.
//
// A held FAIL the queue cannot resolve itself (a quarantine, a fix-forward or a code red) writes
// `<landing root>/fix-requests/<id>.json`. Such a file gets
// exactly ONE consumer: the queue-owned red fixer tick
// (`lib/landing-fix-sessions.js`), which spawns ONE session per attempt over a CLUSTER of open requests.
// Nothing here wakes, notifies or asks any submitter or member session. Idempotent per
// `(kind, units)`: a re-run of the same decision returns the SAME file, and a request that was CLOSED
// whose red recurs on a NEW verifier tip is REOPENED with the old close kept under `history[]`.
//
// The landing-runner writes go through `state.writeJsonAtomic` — the SAME tmp-file-then-rename helper
// the landing queue uses for its own state (`lib/landing/state.js`, cited rather than re-implemented),
// so a reader never sees a half-written request. The directory READS are asynchronous on purpose:
// `bin/main-thread-lint.js` flags every sync fs call under a project's `lib/`, and `lib/landing/stats.js`
// already documents the same choice for its own metrics reader.
//
// The CTM-side writers below — `recordNotified`/`recordAttempt`/`recordEscalated` — are called by
// `lib/landing-fix-sessions.js` on CTM's MAIN THREAD, so they are asynchronous end to end
// (`fs.promises` + rename), never `state.writeJsonAtomic`. The legacy `session` field such records may
// carry (written by the deleted `recordSession`) is still READ — `fix-request-cli.js`
// prints it and `never-block-status.js` counts an open request without one — this module just no longer
// writes one.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// The sanctioned server-side launcher (`bin/main-thread-lint.js`'s own remedy: "launch through
// lib/process-launch instead"): it hands the fork to the broker process, so the 3-4 GB CTM main thread
// never pays libuv's blocking `fork()` for the one git probe below.
const { execFile } = require('../process-launch');

const state = require('./state');
const stats = require('./stats');
const { createJsonDirCache } = require('./json-dir-cache');

// ONE module-level cache over `<root>/fix-requests`. Before this,
// every `readFixRequests` re-read and `JSON.parse`d every request file (hundreds of files each pass,
// profile). `isFinal` is `() => false`: a fix-request has NO provably final state — a closed request can
// be REOPENED on a recurring red (`reopenRecurredRequests`, which deletes `closed`), so every cached name
// is re-validated with a `stat` rather than trusted unread.
const _fixRequestsJsonCache = createJsonDirCache();

// The record contract `readFixRequests` refuses to misread (refuse state written by a contract this
// build does not understand). Spelled here rather than required from a module that does not exist yet.
const CONTRACT = 1;

// The request kinds a decision can produce. `main_red` is the static/lint/unattributable
// fix-forward; `fix_forward` is the revert-conflict / generic one; `quarantine_fix` is the quarantine's session;
// `code_red` is the stop-the-line notification. `conflict` is the green-landing conflict
// whose conflicting paths NO
// `landing.regenerate[]`/`refresh[]` entry owns, so the queue resolves it by hand instead of holding it
// for ever — a new enum value the EXISTING fixer already spawns, retries, bounds and notifies for
// (lib/landing-fix-sessions.js#planFixer reads this list, never a second one).
//
// `queue_rule` is the self-check's own
// request — a fault in an ADMISSION RULE (hold dominance, starts burned with no gate), whose units
// name the rule's module (`[{kind:'queue_rule', identityKey: signature, phase:null, file, cases:[],
// paths}]`). It rides the EXISTING fixer: `planFixer` switches on nothing but `code_red` (verified), so
// no planner change is needed and the rule's own repair becomes a normal fixer job.
const REQUEST_KINDS = Object.freeze(['quarantine_fix', 'fix_forward', 'main_red', 'code_red', 'conflict', 'queue_rule']);

// --- a claiming close is PROVEN by a VERDICT ------------------------
//
// The close reasons that CLAIM the red is gone, as against the ones that only retire a request for
// another reason (`fence_advanced` — the fence passed the request's own `verifierTip`, which is itself
// the proof; `not_integrator:<id>` — the red is another box's work; a withdrawal the operator names).
// `by` is NOT part of the test: the defect is the CLAIM, whoever makes it.
//
// The observed incident: many requests were opened and NONE closed on proof. The
// few closes this repository's landing root recorded are `fix-request-0000` — `{reason:'fixed',
// by:'land', proven:false}`, written by a LANDING right after a fixer landed a commit
// while the request's own fixer attempt was still open — and `0feed1cec0ffee11`, closed
// `{reason:'already_green', by:'land'}` while main was red on the very identities it named.
//
// The request ids and the fixer's session id in this comment are REDACTED placeholders: both are
// session-derived tokens, and `tools/audit/check-public-session-ids.js` refuses to let one reach a
// public-bound file (`lib/`, `tests/`). Do not "correct" them back to a real id -- the incident is
// identified by the commit that landed it and the timestamps, which is enough to find it in
// `landing/fix-requests/`.
//
// The old rule read the `landing/main-red` ledger for proof. That ledger's only verifier-side writer
// (`merge-first.js:1254`) sits behind the `LAND_NEVER_BLOCK` early return (`:1236-1240`, ON in source —
// `never-block.js:174-176`) and is dead code, so its newest rows are stale and it proves
// nothing about today's main. The ledger reader is DELETED rather than shadowed — a second,
// unreachable proof source is the exact class of defect this module exists to remove.
//
// The proof now comes from the ONE stream that records what the verifier OBSERVED: the
// `{event:'verify'}` metrics rows (`stats.readMetrics` → oldest-first by `at`). Each row
// carries BOTH the `tip` it verified and the `identities` it found red, which is what makes it usable
// as proof. Three outcomes, and no fourth:
//
//   * an identity is listed in the NEWEST verdict whose `tip` CONTAINS the fix commit
//     (`git merge-base --is-ancestor <fixCommit> <tip>`, exit 0) -> the claim is contradicted: the close
//     is REFUSED (`{ok:false, code:'still_red'}`), the request stays OPEN, so `land status`, the fixer
//     tick and every later recurrence keep seeing the red.
//   * no verdict contains the fix commit at all -> the claim is not yet PROVEN, so the request stays
//     OPEN and the close is `claimed` (`{ok:true, state:'claimed'}`). Never a silent `proven:false`
//     close, and never a re-dispatch: the verifier tick closes it under this same rule once a verdict
//     contains the fix.
//   * a containing verdict lists NONE of the identities -> the close is PROVEN, and the record carries
//     `closed.provenBy = { tip, at, verdict }`.
const CLAIM_REASONS = Object.freeze(['fixed', 'already_green']);

function isClaimReason(reason) {
  return reason !== undefined && reason !== null && CLAIM_REASONS.includes(String(reason).trim());
}

function unitIdentities(record) {
  const keys = (Array.isArray(record && record.units) ? record.units : [])
    .map((unit) => String((unit && unit.identityKey) || ''))
    .filter(Boolean);
  return [...new Set(keys)];
}

// The default containment probe: `git merge-base --is-ancestor <ancestor> <descendant>` (exit 0 = yes),
// run against the repository the landing root belongs to — `<common>/landing` -> `--git-dir <common>`
// so no worktree and no cwd is needed. ASYNC (`execFile`, never `spawnSync`): this module
// is required by CTM's main thread, where `bin/main-thread-lint.js` bans sync fs/child_process. A git
// that cannot answer (an unknown object, a `root` outside any repository, no git on PATH) exits
// non-zero, which reads as "not contained" — a proof that cannot be read leaves a request CLAIMED and
// never closes one.
const GIT_PROBE_TIMEOUT_MS = 5000;
function gitIsAncestor(ancestor, descendant, gitDir) {
  const argv = ['--no-optional-locks'];
  if (gitDir) argv.push(`--git-dir=${gitDir}`);
  argv.push('merge-base', '--is-ancestor', String(ancestor), String(descendant));
  return new Promise((resolve) => {
    execFile('git', argv, { timeout: GIT_PROBE_TIMEOUT_MS }, (error) => {
      /* HANDLE: a non-zero exit is "not an ancestor" (git's own answer for a pair it cannot contain),
         and a spawn failure is "cannot prove it" — both are the conservative false, never a throw */
      resolve(!error);
    });
  });
}

/**
 * The proof behind a claiming close — the `{event:'verify'}` metrics rows, and nothing else.
 * The `landing/main-red` ledger this used to read is gone. ASYNC (`stats.readMetrics` is
 * `fs.promises`), because CTM's main thread calls this.
 *
 * @param {string} root the landing root (`<git common dir>/landing`)
 * @param {object} record the fix request being closed
 * @param {{fixCommit?: string|null, isAncestor?: Function}} [options]
 *        `fixCommit` the commit the claim says fixed the red; `isAncestor(ancestor, descendant)` answers
 *        containment (default: `git merge-base --is-ancestor` against `<root>/..`), injectable so a test
 *        needs no repository.
 * @returns {Promise<{identities: string[], red: string[], tip: string|null, at: string|null,
 *                    verdict: string|null}>} `red` is the identities the NEWEST containing verdict still
 *          lists red (the close is contradicted); `tip`/`at`/`verdict` name that verdict, or are null
 *          when no verdict contains the fix commit at all.
 */
async function readFixProof(root, record, { fixCommit = null, isAncestor = null } = {}) {
  const identities = unitIdentities(record);
  const unproven = { identities, red: [], tip: null, at: null, verdict: null };
  const commit = fixCommit === undefined || fixCommit === null ? '' : String(fixCommit);
  if (!commit) return unproven;
  const probe = typeof isAncestor === 'function'
    ? isAncestor
    : (ancestor, descendant) => gitIsAncestor(ancestor, descendant, path.dirname(String(root)));
  const { rows } = await stats.readMetrics(root);
  // `rows` is oldest-first (`stats.readMetrics` sorts by `at`), so the walk starts at the END and
  // returns on the FIRST row that qualifies: the NEWEST containing verdict decides, and an older one is
  // never allowed to outrank it (the same ordering rule `strict-changed-base.js` uses for its tip).
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.event !== 'verify') continue;
    const tip = typeof row.tip === 'string' ? row.tip : '';
    if (!tip) continue;
    let contains = false;
    try {
      contains = Boolean(await probe(commit, tip));
    } catch (error) {
      /* HANDLE: an injected probe may throw; "cannot prove containment" is the conservative false */
      void error;
    }
    if (!contains) continue;
    const listed = new Set((Array.isArray(row.identities) ? row.identities : []).map((key) => String(key)));
    return {
      identities,
      red: identities.filter((key) => listed.has(key)),
      tip,
      at: typeof row.at === 'string' ? row.at : null,
      verdict: row.verdict === undefined || row.verdict === null ? null : String(row.verdict),
    };
  }
  return unproven;
}

// The ONE quarantine-ledger read, and the one async git tree read it needs.
//
// WHERE THE LEDGERS ARE is the repository layout's own answer, asked of the layout table directly
// (`tools/lib-repo-layout.js#projectDirs`, plus the ROOT project's own ledger — the root is not a workspace
// and so has no project id). The ledger FILE NAME is spelled here exactly as every other reader spells it
// (`quarantine-reconcile.js#LEDGER_REL`, `gate.js#QUARANTINE_LEDGER_REL`,
// `auto-quarantine.js#LEDGER_REL` are the same constant).
//
// WHY NOT `quarantine-reconcile.js#discoverQuarantineLedgers`, which already answers this question: that
// module requires THIS one at its own top (`quarantine-reconcile.js:71`), so a `require` back is a CYCLE
// inside `lib/**`, and `tools/dependency-lint.js` (`lint/dependency-rules.json`, `cycleScope: ["lib/**", …]`)
// counts the edge wherever it sits — top level or inside a function — so the lazy idiom that keeps the
// LOAD order safe does not keep the graph clean (it was this very edge that turned the chain red).
// This module is the side the queue's ledgers are reconciled AGAINST (`writeFixRequest`/`closeFixRequest`),
// so it is the side that must not reach back: the candidate paths below come from the layout table, never
// from a scan of whatever directories happen to exist.
const LEDGER_REL = path.posix.join('tests', 'quarantine.json');

/** A lazy `tools/lib-repo-layout.js` — the one table that resolves a project id to its own directory in
 *  EITHER layout (tools' top-level `packages/ctm/`, … or the OSS export's `packages/ctm/`, …), and
 *  the same loader `quarantine-reconcile.js#loadRepoLayout` already uses. */
function loadRepoLayout() {
  try {
    return require('../../../../tools/lib-repo-layout');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no ledger can be named */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/** The ledger SCHEMA and its expiry rule (`tools/quarantine-lib.js`), reached lazily for the same reason. */
function loadQuarantineLib() {
  try {
    return require('../../../../tools/quarantine-lib');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — no ledger can be read */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * The ACTIVE quarantine entries AS OF A REVISION.
 *
 * WHY A REVISION AND NOT THE WORKING CHECKOUT. A claim is proven by a VERDICT, and a verdict only ever
 * reports what its own run OBSERVED: while a unit is quarantined the runner reclassifies its failure as
 * QUARANTINED, never FAIL (`tools/test-runner-adapter/parts/01-load-cache.js:270`), so its identity can
 * never appear in `identities`, and a narrow run may not select the file at all. Its ABSENCE proves
 * nothing. The ledger that decides whether the run COULD have seen it is the one at the VERDICT'S OWN
 * tip — reading today's checkout answers a different question (the entry may have been released since,
 * or quarantined since).
 *
 * The PATHS are the ONE layout table's (`tools/lib-repo-layout.js#projectDirs` — never a hardcoded project
 * dir — plus the root project's own ledger) and the VALIDATION is the lib's own
 * (`tools/quarantine-lib.js#validateQuarantine`); only the I/O SOURCE differs (`git show <rev>:<rel>`
 * instead of `fs.readFile`), because nothing on disk is that revision. So the candidates are named, not
 * discovered: a revision that HAS a ledger the checkout does not is read exactly like any other, and one
 * whose every candidate is missing is the `known:false` above. See `LEDGER_REL` for why the naming is
 * local rather than `quarantine-reconcile.js#discoverQuarantineLedgers`'s.
 *
 * THE REVISION READ IS INJECTED — this module adds no process launch of its own.
 * `bin/main-thread-lint.js` ledgers each launch site INDIVIDUALLY (key `rel\tkind\tname\ttext`), so a
 * second `execFile` here would need its own entry in `lib/main-thread-lint-exemptions.json` — a file
 * outside this change's scope. The one launch this module already owns is `gitIsAncestor`'s containment
 * probe; the production CALLER of this reader is the fixer tick, which already holds an async git runner
 * and already injects `isAncestor` into `closeFixRequest` — it passes `showFile` beside it (see
 * `lib/landing-fix-sessions/parts/02-is-ancestor.js#gitShowAt`). A caller that supplies no reader gets
 * `known:false`, i.e. the claim stays `claimed`; it is never a close.
 *
 * @param {string} root the landing root (`<git common dir>/landing`)
 * @param {string} revision the commit whose ledgers are read
 * @param {{showFile?: Function, repoRoot?: string}} [options] `showFile(revision, relPath)` -> text|null is
 *   the required read seam (in production, the caller's own async `git show <rev>:<path>`); `repoRoot`
 *   overrides the discovered checkout (default `<git common dir>/..`), which is what the fixer tick holds.
 *   `discoverDestinations(checkout)` injects the per-destination ledger records (tests).
 * @returns {Promise<{known: boolean, active: Array<{repoFile: string, test: string}>, destLedgers?: string[],
 *   ledgers?: string[], rev?: string}>}
 *   `ledgers` names each TOOLS ledger read at that revision (root project's own included), `rev` the
 *   revision string that was read, and `destLedgers` names each per-destination ledger read at that revision
 *   (its rows are in `active`, mapped to the tools file). `known:false` is
 *   the FAIL-CLOSED answer — no reader supplied, no layout to name a ledger, nothing readable at that
 *   revision, or a ledger this build cannot validate. A caller must NEVER read it as "not quarantined".
 */
async function readActiveQuarantineEntriesAt(root, revision, { showFile = null, repoRoot = '', discoverDestinations = null } = {}) {
  const rev = revision === undefined || revision === null ? '' : String(revision).trim();
  if (!rev || typeof showFile !== 'function') return { known: false, active: [] };
  const layout = loadRepoLayout();
  const quarantineLib = loadQuarantineLib();
  if (!layout || typeof layout.projectDirs !== 'function' || !quarantineLib
    || typeof quarantineLib.validateQuarantine !== 'function') return { known: false, active: [] };
  // `<landing root>` is `<git common dir>/landing` (`lib/landing/state.js#landingDir`), so the git dir is
  // one level up and the checkout that owns the ledgers is two — the checkout the fixer tick holds as `repoRoot`.
  const gitDir = path.dirname(path.resolve(root));
  const checkout = repoRoot ? path.resolve(String(repoRoot)) : path.dirname(gitDir);
  let dirs;
  try {
    dirs = layout.projectDirs(checkout);
  } catch (error) {
    /* REPORT: a checkout whose layout cannot be read names no ledger to read */
    void error;
    return { known: false, active: [] };
  }
  // `''` is the ROOT project's own ledger: the root is not a workspace, so the table never names it.
  const candidates = ['', ...Object.values(dirs && typeof dirs === 'object' ? dirs : {})];
  const show = showFile;
  const active = [];
  // The tools ledgers this revision actually HAS, by repository-relative path — the
  // same "what did the read cover" fact `destLedgers` already reports for the per-destination ledgers, so a
  // close can record WHICH ledgers proved the row absent (`closeFixRequest`'s `checked`).
  const ledgers = [];
  for (const candidate of candidates) {
    const projectDir = candidate ? String(candidate) : '';
    const rel = path.posix.join(projectDir, LEDGER_REL);
    let text;
    try {
      text = await show(rev, rel);
    } catch (error) {
      /* REPORT: a revision this build cannot read proves nothing */
      void error;
      return { known: false, active: [] };
    }
    if (text === null || text === undefined) continue; // no ledger at this path in this revision
    ledgers.push(rel);
    let validated;
    try {
      validated = quarantineLib.validateQuarantine(JSON.parse(String(text)), { now: new Date() });
    } catch (error) {
      /* REPORT: a ledger this build cannot validate proves nothing for itself */
      void error;
      return { known: false, active: [] };
    }
    for (const entry of Array.isArray(validated.entries) ? validated.entries : []) {
      if (!entry || typeof entry !== 'object') continue;
      active.push({
        repoFile: projectDir ? path.posix.join(projectDir, String(entry.file)) : String(entry.file),
        test: entry.test,
      });
    }
  }
  if (!ledgers.length) return { known: false, active: [] }; // nothing readable at that revision proves nothing
  const destLedgers = await readDestinationEntriesAt(rev, { show, checkout, quarantineLib, active, discover: discoverDestinations });
  return { known: true, active, destLedgers, ledgers, rev };
}

// The PER-DESTINATION ledgers (the destination quarantine ledger) at `rev`, their rows mapped
// back to the TOOLS file through the export's own routing inverse (`quarantine-reconcile.js#
// discoverDestinationLedgers`'s `locator` — the same map the reconcile opened the request with), pushed onto
// `active`. Returns the tools-relative ledger paths it READ (absent at `rev` counts: it names no row), so a
// caller can tell "absent from a ledger that was read" from "never looked" (the close/reopen loop). An
// unreadable or invalid destination ledger is left out of the answer — it never costs the tools ledgers
// their `known:true`, and the requests it holds simply stay open.
async function readDestinationEntriesAt(rev, { show, checkout, quarantineLib, active, discover = null }) {
  // The caller injects `quarantine-reconcile.js#discoverDestinationLedgers` (that module requires this one,
  // so requiring it here is a cycle); a caller that injects none covers no destination ledger.
  if (typeof discover !== 'function') return [];
  let records;
  try {
    records = await discover(checkout);
  } catch (error) {
    /* REPORT: no destination routing is not a quarantine decision — the tools ledgers stand */
    void error;
    return [];
  }
  const covered = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || !record.ledgerRel || typeof record.locator !== 'function') continue;
    let validated = { entries: [] };
    try {
      const text = await show(rev, record.ledgerRel);
      if (text !== null && text !== undefined) {
        validated = quarantineLib.validateQuarantine(JSON.parse(String(text)), { now: new Date() });
      }
    } catch (error) {
      /* REPORT: a destination ledger this build cannot read proves nothing for its own requests */
      void error;
      continue;
    }
    for (const entry of Array.isArray(validated.entries) ? validated.entries : []) {
      const toolsFile = entry && typeof entry === 'object' ? record.locator(String(entry.file)) : null;
      if (toolsFile) active.push({ repoFile: toolsFile, test: entry.test });
    }
    covered.push(record.ledgerRel);
  }
  return covered;
}

/**
 * An `overdue` request whose entry lived in a DESTINATION ledger the at-revision read COVERED
 * (`readActiveQuarantineEntriesAt`'s `destLedgers`) and no longer names it IS released — the answer a
 * destination-ledger overdue row gets. A ledger the read did not cover proves nothing; the caller has
 * already established the unit is absent from `read.active`.
 *
 * The release additionally needs V committed STRICTLY AFTER the request's `createdAt` —
 * condition (c). A freshly quarantined entry is on MAIN but not yet in V (`refs/landing/validated/main`
 * is older than the quarantine merge), so "absent at V" alone released a one-minute-old request on every
 * pass, and the reconciler (reading main's ledger) wrote it again — a close/reopen loop. A reopened request
 * carries a fresh `createdAt`, so an old V can no longer close it; once a V cut after the release lands, it
 * closes.
 *
 * PURE: one record, the caller's read, and V's committer instant in ms (`NaN`/absent ⇒ false).
 *
 * @param {object} request the fix-request record
 * @param {{destLedgers?: string[]}} read the at-V read (`readActiveQuarantineEntriesAt`)
 * @param {number} tipCommittedAtMs V's committer instant (ms epoch)
 */
function overdueReleasedFromReadLedger(request, read, tipCommittedAtMs) {
  const ledger = request && request.evidence && request.evidence.ledger;
  if (!(request && request.reason === 'overdue' && typeof ledger === 'string'
    && read && Array.isArray(read.destLedgers) && read.destLedgers.includes(ledger))) return false;
  const committedMs = Number(tipCommittedAtMs);
  const createdMs = Date.parse(String((request && request.createdAt) || ''));
  return Number.isFinite(committedMs) && Number.isFinite(createdMs) && committedMs > createdMs;
}

/**
 * Is `request` an overdue ALARM — the record `quarantine-reconcile.js#writeOverdueEscalation`
 * writes for ONE entry past its fix deadline? Its own `reason` is `overdue` (its escalation stamp says the
 * same), and its ONE unit sits in the alarm phase `quarantine-reconcile.js#OVERDUE_PHASE`, whose identity key
 * is per FILE. The alarm is written from the LANDING TARGET's own ledger rows, so the target read — never V,
 * never the working tree — is the one authority that can answer it (`overdueAlarmReleasedAtTarget`).
 *
 * NOT an alarm: a DISPATCH request (`quarantine-reconcile.js` stamps a COVERING request with
 * `recordEscalated({reason:'overdue'})`, so a `quarantine_ledger`/no-reason request can CARRY the stamp) —
 * its unit is the dispatch phase, and `closeReleasedQuarantineRequests` must never release it through this
 * path (its own release is gated on the fence). A `verifierTip` request is never an alarm either
 * (the tip probes decide those). PURE.
 *
 * @param {object} request the fix-request record
 * @returns {boolean}
 */
function isOverdueAlarm(request) {
  if (!request || request.verifierTip) return false; // a request with a tip is decided by the tip probe
  const reason = String(request.reason || '').trim();
  const escalatedReason = String((request.escalated && request.escalated.reason) || '').trim();
  if (reason !== 'overdue' && escalatedReason !== 'overdue') return false;
  const units = Array.isArray(request.units) ? request.units : [];
  return units.some((unit) => unit && String(unit.phase || '') === 'overdue');
}

/**
 * Is this overdue ALARM RELEASED — its unit's FILE named by NO row of the LANDING TARGET's
 * ledgers? A row absent at the target is released BY DEFINITION, and an overdue alarm claims no fix: an OLD
 * worktree's stale ledger can re-mint the alarm (`writeOverdueEscalation`'s `reopenClosed`) with a FRESH
 * `createdAt`, which today's `overdueReleasedFromReadLedger`/`releaseFenceProbe` (V committed AFTER
 * `createdAt`) can never retire until the fence advances — hours of lag.
 *
 * The FILE-level match is deliberate and matches the alarm's own per-FILE id and the reconcile's `live`
 * filter (`quarantine-reconcile.js`): while ANY row for the file is live at the target the alarm must stay
 * open, or the reconcile's next pass would re-mint it — a close/reopen loop.
 *
 * FAILS CLOSED. Not an alarm (see `isOverdueAlarm`), no read, a read that is not `known`, or a request
 * naming no unit ⇒ `false`: an alarm whose target read this build cannot complete stays open (its tip-probe close
 * still applies). PURE.
 *
 * A `true` here is the caller's licence to close the alarm `ALARM_RELEASED_REASON` with the read's own
 * `alarmReleaseCheck` as its `checked` evidence — the reason and the proof travel together.
 *
 * @param {object} request the fix-request record
 * @param {{known?: boolean, active?: Array<{repoFile: string}>}} read the LANDING TARGET's ledger read
 */
function overdueAlarmReleasedAtTarget(request, read) {
  if (!isOverdueAlarm(request)) return false;
  if (!read || read.known !== true) return false; // an unknown target read proves nothing
  const units = Array.isArray(request.units) ? request.units : [];
  if (!units.length) return false; // a request naming nothing is never proven released
  const files = new Set((Array.isArray(read.active) ? read.active : [])
    .map((row) => row && row.repoFile).filter(Boolean).map(String));
  return !units.some((unit) => unit && files.has(String(unit.file)));
}

// The reason that close is written with — `released`'s PRECISE form for an overdue ALARM.
// It says WHICH write went stale (a row absent at the landing target) instead of the generic `released`, and
// the `checked` stamp beside it records what proved it. Like `released` it CLAIMS NO FIX: it is absent from
// `CLAIM_REASONS`, so it is written byte-for-byte and can never come back `claimed`.
const ALARM_RELEASED_REASON = 'row_absent_at_target';

/**
 * The `checked` stamp an ALARM close carries — the ref the landing-target read resolved and
 * every ledger repository path that read covered (the tools ledgers it read, plus each per-destination ledger
 * whose routing it found). This is the close's EVIDENCE: a consumer can re-read exactly those ledgers at
 * exactly that ref and see the row is not there.
 *
 * PURE, and `null` unless the read names the revision it read — the stamp IS the proof, so a read that cannot
 * name its ref cannot be recorded, and the caller must not take the close at all (`04-pass-helpers.js` skips
 * that request). Never invents a ref: `readActiveQuarantineEntriesAt` carries `rev` on every `known:true`
 * answer.
 *
 * @param {{rev?: string, ledgers?: string[], destLedgers?: string[]}} read the landing target's read
 * @returns {{ref: string, ledgers: string[]}|null}
 */
function alarmReleaseCheck(read) {
  if (!read || typeof read !== 'object') return null;
  const ref = String(read.rev || '').trim();
  if (!ref) return null;
  const paths = [
    ...(Array.isArray(read.ledgers) ? read.ledgers : []),
    ...(Array.isArray(read.destLedgers) ? read.destLedgers : []),
  ];
  return { ref, ledgers: paths.map(String) };
}

// The reason prefix `quarantine-reconcile.js` writes for a row that came from an EXPORT DESTINATION
// ledger (`tools/export/quarantine/<dest>/quarantine.json`): the destination name follows the prefix.
const DEST_QUARANTINE_REASON_PREFIX = 'export dest quarantine ';
// The pre-rename spelling. A row (or a fix request) written before the rename still names it, so every
// READ accepts it: a reason is recognised by EITHER spelling, never the new one alone.
const LEGACY_DEST_QUARANTINE_REASON_PREFIX = 'oss-sync dest quarantine ';
// The tools-relative, POSIX-spelled directory the per-destination quarantine ledgers live under. The ONE
// spelling: `quarantine-reconcile.js` and the fix-sessions passes read it from here rather than repeat it.
const DEST_LEDGER_DIR = path.posix.join('tools', 'export', 'quarantine');
// Its pre-rename spelling, kept only so a READ of evidence written before the rename still resolves; it is
// never WRITTEN (the writer above emits `DEST_QUARANTINE_REASON_PREFIX` and `DEST_LEDGER_DIR`).
const LEGACY_DEST_LEDGER_DIR = path.posix.join('tools', 'oss-sync', 'quarantine');
const DEST_LEDGER_DIR_RE = new RegExp(`^(?:${DEST_LEDGER_DIR}|${LEGACY_DEST_LEDGER_DIR})/`);

/** The destination-quarantine reason prefix `reason` carries — the current spelling or its predecessor —
 *  or '' when `reason` names no destination. PURE. */
function destQuarantineReasonPrefixOf(reason) {
  const text = String(reason || '');
  if (text.startsWith(DEST_QUARANTINE_REASON_PREFIX)) return DEST_QUARANTINE_REASON_PREFIX;
  if (text.startsWith(LEGACY_DEST_QUARANTINE_REASON_PREFIX)) return LEGACY_DEST_QUARANTINE_REASON_PREFIX;
  return '';
}

/** Whether `rel` is a per-destination quarantine ledger path (either spelling). PURE. */
function isDestLedgerPath(rel) {
  return DEST_LEDGER_DIR_RE.test(String(rel || ''));
}

/** The destination ledger a destination-quarantine request's row lives in, tools-relative, or ''
 *  when the record does not name a destination. PURE. */
function destQuarantineLedgerOf(request) {
  const reason = String((request && request.reason) || '').trim();
  const prefix = destQuarantineReasonPrefixOf(reason);
  if (!prefix) return '';
  const dest = reason.slice(prefix.length).trim();
  return dest ? `${DEST_LEDGER_DIR}/${dest}/quarantine.json` : '';
}

/**
 * A
 * DESTINATION-quarantine request (`reason` a destination-quarantine prefix) is released exactly
 * like the `overdue` row, and for the same reason: its ledger entry lives in the DESTINATION's own
 * quarantine ledger, not in the tools ledgers, so the tools-only fence
 * probe (`releaseFenceProbe`'s no-tip arm knows `overdue` and `quarantine_ledger` only) can never pass it
 * — such a request stayed open for ever once its row was gone from a ledger that had been read.
 *
 * All three conditions are required, and (a) is the CALLER's (`closeReleasedQuarantineRequests` already
 * skipped any request whose unit is still active at V — a request is never closed while its entry lives):
 *   (b) the at-V read COVERED the request's own destination ledger (`read.destLedgers`) — the rule: a
 *       ledger nobody read proves nothing, and its absence is exactly how a close/reopen loop starts;
 *   (c) V was committed STRICTLY AFTER the request's `createdAt` — the request is written BEFORE its
 *       `land-quarantine/<id>-*` job merges, so only a V cut later sits in the world the reconcile read
 *       (the same `tipCommittedAt` fact the `quarantine_ledger` arm uses).
 * A request WITH a `verifierTip` keeps the tip probe — this predicate never answers for one.
 *
 * PURE: one record, the caller's read, and V's committer instant in ms (`NaN`/absent ⇒ false: an
 * unreadable clock proves nothing).
 *
 * @param {object} request the fix-request record
 * @param {{destLedgers?: string[]}} read the at-V read (`readActiveQuarantineEntriesAt`)
 * @param {number} tipCommittedAtMs V's committer instant (ms epoch)
 */
function destQuarantineReleasedFromReadLedger(request, read, tipCommittedAtMs) {
  if (request && request.verifierTip) return false; // a request with a tip is decided by the tip probe
  const ledger = destQuarantineLedgerOf(request);
  if (!ledger) return false;
  if (!read || !Array.isArray(read.destLedgers) || !read.destLedgers.includes(ledger)) return false;
  const committedMs = Number(tipCommittedAtMs);
  const createdMs = Date.parse(String((request && request.createdAt) || ''));
  return Number.isFinite(committedMs) && Number.isFinite(createdMs) && committedMs > createdMs;
}

/**
 * Is any of this request's units STILL quarantined AT `revision`? `true` is the
 * FAIL-CLOSED answer (no reader, no ledger, an unreadable ledger, a request naming nothing), and it is
 * what keeps a claim `claimed`: units are matched EXACTLY as `stillQuarantined` (`repoFile` plus
 * `cases`) so the two close paths can never disagree about what "the same unit" means.
 *
 * @param {string} root the landing root
 * @param {object} record the fix-request record
 * @param {string} revision the revision whose ledgers decide it
 * @param {{showFile?: Function, repoRoot?: string, readActiveAt?: Function}} [options]
 */
async function quarantineUnitActiveAt(root, record, revision, { showFile = null, repoRoot = '', readActiveAt = null } = {}) {
  const units = Array.isArray(record && record.units) ? record.units : [];
  if (!units.length) return true; // a request naming nothing is never proven gone
  let read;
  try {
    read = typeof readActiveAt === 'function'
      ? await readActiveAt(revision)
      : await readActiveQuarantineEntriesAt(root, revision, { showFile, repoRoot });
  } catch (error) {
    /* REPORT: an unreadable ledger proves nothing — the claim stays `claimed`, and the next verdict retries */
    void error;
    return true;
  }
  if (!read || read.known !== true) return true;
  const active = Array.isArray(read.active) ? read.active : [];
  return units.some((unit) => unit && active.some((row) => row && row.repoFile === unit.file
    && (!Array.isArray(unit.cases) || !unit.cases.length || unit.cases.map(String).includes(String(row.test)))));
}

/**
 * Is this proving verdict DISQUALIFIED for a `quarantine_fix`? The rule, in one
 * place: *a `quarantine_fix` may close only after its entry is released AND a verdict that actually
 * ran the test passes*. So the verdict must be (i) a `PASS` — a FAIL, or a verdict this build cannot
 * read, OBSERVED a red — and (ii) at its own `tip` no unit may still have an active ledger entry
 * (`quarantineUnitActiveAt`). Anything else is "not proven", never "proven".
 *
 * PURE of every other kind: a non-`quarantine_fix` record is never disqualified here, so `main_red`,
 * `code_red`, `fix_forward` and `conflict` keep closing exactly as before.
 */
async function quarantineClaimUnproven(root, record, proof, { showFile = null, repoRoot = '', readActiveAt = null } = {}) {
  if (!record || String(record.kind || '') !== 'quarantine_fix') return false;
  const verdict = proof && proof.verdict !== undefined && proof.verdict !== null ? String(proof.verdict) : '';
  if (verdict !== 'PASS') return true;
  return quarantineUnitActiveAt(root, record, proof.tip, { showFile, repoRoot, readActiveAt });
}

function fixRequestsDir(root) {
  return path.join(root, 'fix-requests');
}

function fixRequestFile(root, id) {
  return path.join(fixRequestsDir(root), `${id}.json`);
}

// The identity of one unit inside a request: `kind:identityKey:file`. Two decisions that name the same
// failing unit produce the same key, so a re-run is idempotent.
function unitKey(unit) {
  const kind = (unit && unit.kind) || '';
  const identityKey = (unit && unit.identityKey) || '';
  const file = (unit && unit.file === undefined) ? '' : (unit && unit.file) || '';
  return `${kind}:${identityKey}:${file}`;
}

// `sha256(kind + '\n' + sorted unit keys joined '\n').slice(0, 16)`. Pure.
//
// An EMPTY unit list hashes to the same constant for every decision, so two different reds
// that named no unit collided on one request (a later red reused an earlier
// request, which already carried a session — no push, no session). The fix has two halves:
// a request's units always carry its unattributable identities as phase-level units (never-block-settle),
// and this last-resort one — when the list is STILL empty the verifier tip is hashed instead, so two
// verdict-less reds on different tips are two requests. Every non-empty input hashes exactly as before.
function requestId(kind, units, { verifierTip = null } = {}) {
  const keys = (Array.isArray(units) ? units : []).map(unitKey).sort();
  const fingerprint = keys.length ? keys.join('\n') : `tip:${verifierTip === undefined || verifierTip === null ? '' : verifierTip}`;
  return crypto.createHash('sha256').update(`${kind}\n${fingerprint}`).digest('hex').slice(0, 16);
}

/**
 * The MEANING of the refusal: *refuse a
 * `code_red` request that carries nothing actionable* — no file to open and no command to run. The
 * pathology is a fixer handed "main is red" and nothing else: `units: []`, or units that are
 * only a phase's OUTPUT rather than a facet anyone can act on. Those inert kinds are:
 *   * `phase`  — an unattributable identity (no file, no command);
 *   * `static` — a phase-output row (`failure-attribution.js#staticUnits`);
 *   * `lint`   — a phase-output violation row (`failure-attribution.js`).
 * The kinds that ARE actionable, and therefore never refused, are `test` (a failing TEST file, which the
 * fixer opens) and `infra` (a COMMAND that could not RUN — `train-never-block.js#infraUnit`
 * which the fixer repairs in the runner).
 *
 * WHY A DENY-LIST AND NOT AN ALLOW-LIST (`test`/`infra` only). An allow-list is safe only if it is
 * COMPLETE, and it is not: `code_red` is written by two families of caller — the main-red
 * escalation (`never-block-settle.js#executeDecision`, `#defaultHoldAttention`; unit kinds test/phase/
 * static/lint) and the queue's own infrastructure self-report (`train-never-block.js#raiseInfraCodeRed`
 * → also reached by `successor-health.js#raiseSuccessorCodeRed`; unit kind infra). A third kind already
 * exists, and a kind this function has never heard of is NOT evidence of that pathology. Failing OPEN
 * on an unknown kind honours the lesson ("the queue never said so"): a future actionable facet must
 * never be dropped silently because a list here was stale. So this refuses exactly the empty and
 * known-inert shapes and writes everything else. PURE; a non-array — or a falsy unit — is
 * "nothing named" and never a throw.
 */
const INERT_UNIT_KINDS = Object.freeze(['phase', 'static', 'lint']);

function namesNothingActionable(units) {
  const list = Array.isArray(units) ? units : [];
  return !list.some((unit) => unit && !INERT_UNIT_KINDS.includes(unit.kind));
}

/**
 * Write one fix request, idempotently.
 *
 * The id is derived from `(kind, units)`. When a file with that id already exists the EXISTING record is
 * returned and nothing is written — in particular a `session` a tick already recorded is never
 * overwritten, so a second tick for the same decision cannot start a second session.
 *
 * The ONE exception is a CLOSED record whose `verifierTip` DIFFERS from the tip this call
 * names — the red came back on a new tip after the request was closed (incident 4: the mass close
 * swallowed every later recurrence of the same units, because the id matched a closed file). That record
 * is OVERWRITTEN by a fresh one, same id, carrying `history: [...(old.history||[]), {closed, verifierTip,
 * attempts}]` — and the caller learns it happened from `reopened: true`. A CLOSED record on the SAME tip
 * is untouched (still idempotent), and an OPEN record is untouched whatever tip it names.
 *
 * `reason` is the DECISION's own reason (`per_verify`/`per_hour`/`per_day` for a code red,
 * `same_tree_pass` for a quarantine, …). It is deliberately NOT part of the id — the identity of a
 * request stays `(kind, units)`, so re-deciding the same failure finds the same file — but the code-red
 * notification reads it, so the owner is told WHICH cap was passed.
 *
 * THE WRITER-SIDE BACKSTOP: a main-red escalation that names NOTHING ACTIONABLE —
 * units `[]`, or only inert phase-output kinds (`phase`/`static`/`lint`) — is REFUSED here: nothing is
 * written, and the refusal is SURFACED, never swallowed (the derived `id`/`path` come back with
 * `created: false` and `refused: 'main_red_no_units'` — the same token the decision layer names —
 * plus a line on stderr). It is a DEGRADATION, not a wait — nothing here defers, blocks or delays a
 * landing. The predicate is `namesNothingActionable`, whose doc states exactly which kinds are inert and
 * why it is a deny-list: an ACTIONABLE `code_red` — one naming a failing `test` file, or the queue's own
 * `infra` COMMAND facet (`train-never-block.js#raiseInfraCodeRed`, `successor-health.js`
 * ) — is WRITTEN, because silencing the queue's self-report is the incident.
 *
 * SCOPED STRICTLY TO `kind === 'code_red'`: `writeFixRequest`'s other callers (`never-block-settle.js`'s
 * fix_forward/main_red/quarantine_fix, `conflict-resolve.js`'s `conflict`, `train-never-block.js`'s
 * test_multi_toucher, and a `code_red` recurrence) are unchanged, and a fix_forward/quarantine_fix/
 * conflict request with no test unit still writes exactly as before. The PRIMARY seam is the
 * DECISION layer (`never-block.js#decide`), which no longer CHOOSES `code_red` without a test unit; this
 * makes the forbidden shape unwritable even if some future caller asks for it.
 *
 * @param {string} root the landing root (`ctx.root`)
 * @param {{kind: string, units?: object[], evidence?: object|string|null, culpritJobId?: string|null,
 *          members?: string[], quarantineJobId?: string|null, verifierTip?: string|null,
 *          advisory?: object|null, reason?: string|null, reopenClosed?: boolean}} request
 *        `reopenClosed` is a NARROW opt-in, `false` for every caller but the overdue alarm (
 *        `quarantine-reconcile.js#writeOverdueEscalation`): that record carries NO `verifierTip`, so the
 *        recurrence test can never see it, and a CLOSED alarm would otherwise be reused for ever
 *        (`created:false`) while its entry is still quarantined and overdue — the alarm silenced for good.
 *        With it, a CLOSED record reopens on the recurrence path (close pushed to `history[]`, fresh record,
 *        `created:true, reopened:true`). An OPEN record and every other caller are unchanged, byte for byte.
 * @returns {{id: string, path: string, created: boolean, reopened?: boolean, refused?: string}}
 *          `refused` is present ONLY on the refusal, where nothing was written.
 */
function writeFixRequest(root, { kind, units = [], evidence = null, culpritJobId = null, members = [], quarantineJobId = null, verifierTip = null, advisory = null, reason = null, reopenClosed = false } = {}) {
  const id = requestId(kind, units, { verifierTip });
  const file = fixRequestFile(root, id);
  // An escalation that carries nothing actionable (no file, no command) is refused before
  // anything is read or written. An `infra` COMMAND unit — the queue's own self-report — is actionable
  // and writes; see `namesNothingActionable`.
  if (kind === 'code_red' && namesNothingActionable(units)) {
    process.stderr.write(`[fix-request] refusing code_red request ${id}: nothing actionable (main_red_no_units)\n`);
    return { id, path: file, created: false, refused: 'main_red_no_units' };
  }
  const existing = state.readJsonSafe(file);
  // The default is unchanged — an existing record is reused unless it is a recurrence (a
  // DIFFERENT `verifierTip`). `reopenClosed` is the ONE narrow opt-in (the overdue alarm, whose record has
  // no `verifierTip` at all, so a recurrence can never reopen it): a CLOSED record reopens on the SAME path below.
  const reopen = reopenClosed === true && Boolean(existing && existing.closed);
  if (existing && !reopen && !isRecurrenceOnNewTip(existing, verifierTip)) return { id, path: file, created: false };
  const record = {
    contract: CONTRACT,
    id,
    kind,
    reason: reason === undefined || reason === null ? null : String(reason),
    units: Array.isArray(units) ? units : [],
    evidence,
    culpritJobId,
    members: Array.isArray(members) ? members : [],
    quarantineJobId,
    verifierTip,
    advisory,
    session: null,
    createdAt: new Date().toISOString(),
  };
  if (!existing) {
    // state.writeJsonAtomic stamps `contract` only when absent and mkdirs the parent, so the dir is
    // created lazily on the first request in a repository.
    state.writeJsonAtomic(file, record);
    return { id, path: file, created: true };
  }
  // The closed record is history now — the fresh record is what the fixer acts on, and the old
  // close (and its attempt list) survives under `history[]` so the red's lineage is still readable.
  const history = Array.isArray(existing.history) ? [...existing.history] : [];
  history.push({
    closed: existing.closed,
    verifierTip: existing.verifierTip === undefined ? null : existing.verifierTip,
    attempts: Array.isArray(existing.attempts) ? existing.attempts : [],
  });
  state.writeJsonAtomic(file, { ...record, history });
  return { id, path: file, created: true, reopened: true };
}

/**
 * Is this write a RECURRENCE — an existing record that is CLOSED and names a DIFFERENT verifier
 * tip than the one being written? PURE. An open record, or a closed one on the same tip, is not.
 */
function isRecurrenceOnNewTip(existing, verifierTip) {
  if (!existing || !existing.closed) return false;
  const previous = existing.verifierTip === undefined || existing.verifierTip === null ? '' : String(existing.verifierTip);
  const next = verifierTip === undefined || verifierTip === null ? '' : String(verifierTip);
  return previous !== next;
}

/**
 * REOPEN a request whose PROVEN close a NEWER verdict contradicts — the red came back on a
 * tip that CONTAINS the tip the request was raised on. `isRecurrenceOnNewTip` above reopens on a
 * DIFFERENT `verifierTip` only (a new decision), so a red that recurs on the SAME line of history
 * kept a stale close for ever: nothing in the request file changes when the red comes back.
 *
 * A record qualifies when it is closed with a `provenBy` AND a `{event:'verify'}` row
 * exists that
 *   (a) is NEWER than the proof (`row.at` later than `closed.provenBy.at`) — the verdict that proved the
 *       fix cannot also be the one that contradicts it;
 *   (b) has a `tip` that CONTAINS the record's own `verifierTip`
 *       (`git merge-base --is-ancestor <verifierTip> <tip>`, exit 0 — the red is back on this line of
 *       history, not on an unrelated branch); and
 *   (c) lists at least one of the record's identities red again.
 * The NEWEST such row wins (the rows are oldest-first, so the walk starts at the end). The reopen writes
 * the SAME shape `writeFixRequest`'s recurrence reopen writes: the close and its attempts move under
 * `history[]`, the fresh record carries no `closed`, and `reopened` names the verdict that brought it
 * back. A request that did not recur is never written to.
 *
 * ASYNC (the metrics stream and the git probe are), and it reads the stream once for the whole batch.
 * Needs a caller on the verifier side (the fixer tick's pass); nothing else writes a request open.
 *
 * @param {string} root the landing root
 * @param {{isAncestor?: Function, requests?: object[], rows?: object[]}} [options]
 *        `requests` reuses a batch the caller already read; `rows` reuses a metrics read; `isAncestor`
 *        is the containment seam (default `git merge-base --is-ancestor` against `<root>/..`).
 * @returns {Promise<{reopened: string[]}>} the ids THIS call reopened
 */
async function reopenRecurredRequests(root, { isAncestor = null, requests = null, rows = null } = {}) {
  const records = Array.isArray(requests) ? requests : await readFixRequests(root);
  const closedProven = (Array.isArray(records) ? records : []).filter(
    (record) => record && record.id && record.closed && record.closed.provenBy,
  );
  if (!closedProven.length) return { reopened: [] };
  const probe = typeof isAncestor === 'function'
    ? isAncestor
    : (ancestor, descendant) => gitIsAncestor(ancestor, descendant, path.dirname(String(root)));
  const verdicts = Array.isArray(rows) ? rows : (await stats.readMetrics(root)).rows;
  const reopened = [];
  for (const record of closedProven) {
    const identities = unitIdentities(record);
    const raisedTip = record.verifierTip === undefined || record.verifierTip === null ? '' : String(record.verifierTip);
    if (!identities.length || !raisedTip) continue;
    const provedAt = Date.parse(String((record.closed.provenBy && record.closed.provenBy.at) || ''));
    let recurred = null;
    for (let index = verdicts.length - 1; index >= 0; index -= 1) {
      const row = verdicts[index];
      if (!row || row.event !== 'verify') continue;
      const rowAt = Date.parse(String(row.at || ''));
      // (a) a NEW row: the verdict that proved the fix is not the verdict that contradicts it.
      if (Number.isFinite(provedAt) && Number.isFinite(rowAt) && rowAt <= provedAt) continue;
      const tip = typeof row.tip === 'string' ? row.tip : '';
      if (!tip) continue;
      const listed = new Set((Array.isArray(row.identities) ? row.identities : []).map((key) => String(key)));
      const red = identities.filter((key) => listed.has(key));
      if (!red.length) continue;
      let contains = false;
      try {
        contains = Boolean(await probe(raisedTip, tip));
      } catch (error) {
        /* HANDLE: an injected probe may throw; "cannot prove containment" is the conservative false */
        void error;
      }
      if (!contains) continue;
      recurred = { row, tip, red };
      break;
    }
    if (!recurred) continue;
    const file = fixRequestFile(root, record.id);
    const history = Array.isArray(record.history) ? [...record.history] : [];
    history.push({
      closed: record.closed,
      verifierTip: record.verifierTip === undefined ? null : record.verifierTip,
      attempts: Array.isArray(record.attempts) ? record.attempts : [],
      recurredAt: typeof recurred.row.at === 'string' ? recurred.row.at : null,
    });
    const fresh = { ...record, session: null, verifierTip: recurred.tip, history };
    delete fresh.closed;
    delete fresh.resolvedByVerdictTip;
    delete fresh.fixer;
    delete fresh.attempts;
    fresh.reopened = {
      at: typeof recurred.row.at === 'string' ? recurred.row.at : null,
      tip: recurred.tip,
      identities: recurred.red,
    };
    await writeJsonAtomicAsync(file, fresh);
    reopened.push(String(record.id));
  }
  return { reopened };
}

/**
 * Every record under `<root>/fix-requests/`, oldest filename first. A malformed file is
 * SKIPPED and named (REPORT), never swallowed silently and never fatal: one torn request must not hide
 * the requests beside it. A missing directory is an empty list, never an error.
 *
 * @param {string} root
 * @returns {Promise<Array<object>>}
 */
async function readFixRequests(root) {
  const dir = fixRequestsDir(root);
  // `_fixRequestsJsonCache` reads every `*.json` once and re-reads only what changed (stat-validated
  // — no request state is provably final). A missing directory yields an empty list and a torn/unreadable
  // file is skipped and named through the SAME `reportSkip` sink as before, then retried next call.
  const entries = await _fixRequestsJsonCache.read(dir, { isFinal: () => false, onSkip: reportSkip });
  const records = [];
  for (const { record } of entries) {
    // A fresh shallow copy per call: callers assign onto the records they get back (`request.closed = …` in
    // `lib/landing-fix-sessions/parts/02-is-ancestor.js` and `lib/landing/fix-landed.js`), and the cache
    // must never hand out the object it holds.
    if (record && typeof record === 'object') records.push({ ...record });
  }
  return records;
}

// One REPORT sink, so the disposition is identical on both skips above.
function reportSkip(file, error) {
  process.stderr.write(`[fix-request] skipping unreadable ${file}: ${(error && error.message) || error}\n`);
}

/**
 * Merge an advisory culprit result into an existing request. The advisory scan (`never-block-settle.js`)
 * runs AFTER the request is written and only annotates it — it never reverts. A request that is not
 * there is `null` (nothing to annotate), never a throw.
 *
 * @param {string} root
 * @param {string} id
 * @param {{advisory: object|null}} annotation
 * @returns {object|null} the updated record
 */
function annotateFixRequest(root, id, { advisory = null } = {}) {
  const file = fixRequestFile(root, id);
  const record = state.readJsonSafe(file);
  if (!record) return null;
  const updated = { ...record, advisory };
  state.writeJsonAtomic(file, updated);
  return updated;
}

// The CTM-side atomic JSON writer: `<file>.<pid>.<rand>.tmp` then rename, ASYNCHRONOUSLY, because the
// tick that calls it runs on CTM's main thread (`bin/main-thread-lint.js` bans every sync fs call
// there). Same tmp-then-rename shape `state.writeJsonAtomic` uses for the landing runner; a reader
// never sees a half-written request.
async function writeJsonAtomicAsync(file, obj) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  try {
    await fs.promises.rename(tmp, file);
  } catch (error) {
    try {
      await fs.promises.rm(tmp, { force: true });
    } catch (cleanupError) {
      /* REPORT: our own tmp file could not be removed; the rename failure below is the error that
         matters and the caller's REPORT sink names it, so the cleanup failure itself adds nothing */
      void cleanupError;
    }
    throw error;
  }
  return file;
}

// Read one request record for a writer below; a missing/unreadable/torn file is `null` ("nothing to
// update"), never a throw — the same disposition `readFixRequests` gives a malformed file.
async function readRequestRecord(file) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    /* expected: the request was never written, or is mid-rename/torn — there is nothing to update */
    void error;
    return null;
  }
}

/**
 * Record that the code-red notification for this request has been sent, so a
 * second tick notifies nobody again. ASYNC: CTM's main thread. Idempotent: an existing `notified` is
 * returned unchanged, and a request that is not there is `null`.
 *
 * @param {string} root
 * @param {string} id
 * @param {{at?: string}} args
 * @returns {Promise<object|null>}
 */
async function recordNotified(root, id, { at = '' } = {}) {
  const file = fixRequestFile(root, id);
  const record = await readRequestRecord(file);
  if (!record) return null;
  if (record.notified) return record;
  const updated = { ...record, notified: { at: at || new Date().toISOString() } };
  await writeJsonAtomicAsync(file, updated);
  return updated;
}

/**
 * The ONE attempt-stamping rule, MUTATING the record it is handed and returning it.
 * Pure but for the clock (the caller's `at`, else now).
 *
 *   outcome 'started'  the attempt began: `fixer = {sessionId, attempt, at, startedAt}` — the
 *                      single-flight stamp `<landing root>/fix-requests/*` carries across a CTM restart
 *                      `startedAt` is the attempt's START; `at` is kept byte-for-byte
 *                      for every older reader.
 *   outcome 'ok'       the attempt finished and this request was CLOSED: `fixer` is cleared and
 *   outcome 'failed'   `{sessionId, attempt, at, outcome, why, outcomeAt, startedAt?}` is APPENDED to
 *                      `attempts[]` (`why` is the end reason: 'budget' | 'idle' | 'gone' |
 *                      'superseded' | '').
 *
 * WHY the two instants: an attempt used to carry one `at`, so FAIL -> fixer-start -> fix-landed ->
 * next-PASS was not computable. `startedAt` and `outcomeAt` name the two ends of ONE attempt, and the
 * finished entry carries `startedAt` too — taken from the open `fixer` stamp when that stamp is THIS
 * attempt's own start — so the pair survives the stamp being cleared. Both fields are ADDITIVE:
 * `fix-request-cli.js`, `never-block-status.js` and `failedAttempts()` read `outcome`/`at`/`attempt` and
 * are untouched, and a record written before this change still reads (the fields are simply absent).
 *
 * `landing-fix-sessions.js#applyAttemptLocally` — the in-memory twin a tick's own pass reads — calls
 * THIS function, so the record the pass sees is the record the next pass reads from disk.
 */
function stampAttempt(record, entry = {}) {
  const instant = entry.at || new Date().toISOString();
  const sessionId = String(entry.sessionId === undefined || entry.sessionId === null ? '' : entry.sessionId);
  const outcome = String(entry.outcome || '');
  if (outcome === 'started') {
    record.fixer = { sessionId, attempt: entry.attempt, at: instant, startedAt: instant };
    return record;
  }
  const open = record.fixer;
  const startedAt = open && open.attempt === entry.attempt && String(open.sessionId) === sessionId
    ? (open.startedAt || open.at || null)
    : null;
  delete record.fixer;
  const attempts = Array.isArray(record.attempts) ? [...record.attempts] : [];
  attempts.push({
    sessionId,
    attempt: entry.attempt,
    at: instant,
    outcome,
    why: entry.why === undefined || entry.why === null ? '' : String(entry.why),
    outcomeAt: instant,
    ...(startedAt ? { startedAt } : {}),
  });
  record.attempts = attempts;
  return record;
}

/**
 * Record ONE fixer attempt against a request. ASYNC: CTM's main thread.
 * The stamping rule itself is `stampAttempt` above; this is its disk half.
 *
 * `attempts` is an ARRAY: `failedAttempts(record)` counts the `'failed'` entries, which is
 * what the escalation counts. A request that is not there (or is torn) is `null`, never a throw.
 *
 * @param {string} root the landing root
 * @param {string} id   the fix-request id
 * @param {{sessionId?: string, attempt?: number, at?: string, outcome?: 'started'|'ok'|'failed',
 *          why?: string}} args
 * @returns {Promise<object|null>} the record as written, or null when there is no record
 */
async function recordAttempt(root, id, entry = {}) {
  const file = fixRequestFile(root, id);
  const record = await readRequestRecord(file);
  if (!record) return null;
  const updated = stampAttempt({ ...record }, entry || {});
  await writeJsonAtomicAsync(file, updated);
  return updated;
}

/** How many of this request's finished attempts FAILED. PURE. */
function failedAttempts(record) {
  const attempts = record && Array.isArray(record.attempts) ? record.attempts : [];
  return attempts.filter((attempt) => attempt && attempt.outcome === 'failed').length;
}

/**
 * Is this record's escalation TERMINAL — i.e. does the STORE record that the owner
 * was told the fixer gave up on this request? ONE predicate, read by `planFixer` (every `escalated` check),
 * `recordEscalated` below and `never-block-status.js`, so the answer has exactly one home. PURE.
 *
 * This predicate
 * is NOT the answer to "may a fixer be spawned for it again". A terminal stamp is a RECORD, not a
 * life sentence: the queue's red-fixer planner RE-ARMS a `'attempts'`/`'spawn_failed'` request after a
 * bounded, growing backoff (`planFixer`'s re-arm set — see `rearmWait` in
 * `lib/landing-fix-sessions/parts/01-code-red.js`), on a green fence as well as a red one. That is what
 * keeps a stamp from parking a request for ever: many open `quarantine_fix` requests were
 * parked by terminal stamps the planner would never look at again, and no fixer started for hours while the
 * fence was green. The terminal/non-terminal split below is therefore about which reasons may be REPLACED
 * by a later write (`recordEscalated`), never about whether the request is ever dispatched.
 *
 * A legacy `reason:'daily_cap'` stamp is NOT terminal. The cap was once a parking state (`recordEscalated`
 * wrote it and `planFixer` then skipped the request for ever), and on that left main red with
 * ZERO fixers: one tick stamped many requests `daily_cap`, more passes followed, and many
 * such stamps sit in the store. The cap is a NON-TERMINAL `defer` instead, so any request
 * that still carries the old stamp must be spawnable again rather than counted as given up on.
 *
 * `reason:'overdue'` (the missed-deadline alarm, written by
 * `lib/landing/quarantine-reconcile.js#writeOverdueEscalation`) is the SAME KIND of parking stamp as
 * `daily_cap` — an alarm about a deadline nobody has met, not a record that the fixer gave up. It was read
 * as terminal, so `planFixer` skipped every overdue entry for ever: reconcile wrote a batch of such
 * stamps and not one of them was ever spawned for, while main was red. Design rule: fix the failures in
 * parallel and keep main green — both parking reasons are non-terminal, so the entry keeps taking fixer
 * attempts and the record keeps the alarm.
 *
 * A record with NO escalation is `false`; `'attempts'` and `'spawn_failed'` (and every other reason) stay
 * terminal, so a later write may never replace the instant the owner was first told — the first terminal
 * writer wins (see `recordEscalated`).
 *
 * @param {object} record a fix-request record
 * @returns {boolean}
 */
function isTerminalEscalation(record) {
  if (!record || !record.escalated) return false;
  const reason = record.escalated.reason;
  return reason !== 'daily_cap' && reason !== 'overdue';
}

/**
 * Mark a request ESCALATED — 2 failed attempts (`reason:'attempts'`), or 3 consecutive
 * spawns that never started (`reason:'spawn_failed'`, the silent-unstarted incident). The stamp
 * is the RECORD that the owner was told the fixer gave up, so this is idempotent on purpose: a second call
 * KEEPS the first stamp (the instant the owner was first told). ASYNC: CTM's main thread. A request that is
 * not there is `null`.
 *
 * A terminal stamp no longer means "never spawned for again" — the queue's red-fixer
 * planner re-arms a `'attempts'`/`'spawn_failed'` request after a bounded, growing backoff.
 * The
 * write below is unchanged; only what the tick does with the stamp is.
 *
 * The guard is `isTerminalEscalation`, not a bare truthiness read. A LEGACY
 * `reason:'daily_cap'` stamp is not terminal, so it may be REPLACED by a real terminal reason
 * (`'attempts'`/`'spawn_failed'`) — otherwise `planFixer` would re-propose an escalation on every tick
 * and the store would refuse it for ever. Once a terminal reason is written, it is never replaced.
 *
 * `error` is the OPTIONAL last error of a `spawn_failed` escalation (the git/session message the pass
 * gave up on). It is ADDITIVE and written only when it is non-empty, so a record written without one is
 * byte-for-byte the shape every older reader knows. Written by nobody any more for `'daily_cap'` — the
 * cap no longer escalates — but a caller may still pass it, and the reason is stored verbatim.
 *
 * @param {string} root the landing root
 * @param {string} id   the fix-request id
 * @param {{at?: string, reason?: 'attempts'|'spawn_failed'|string, attempts?: number, error?: string}} args
 * @returns {Promise<object|null>}
 */
async function recordEscalated(root, id, { at = '', reason = '', attempts = 0, error = '' } = {}) {
  const file = fixRequestFile(root, id);
  const record = await readRequestRecord(file);
  if (!record) return null;
  if (isTerminalEscalation(record)) return record;
  const escalated = {
    at: at || new Date().toISOString(),
    reason: reason === undefined || reason === null ? '' : String(reason),
    attempts: Number.isFinite(Number(attempts)) ? Number(attempts) : 0,
  };
  const lastError = error === undefined || error === null ? '' : String(error);
  if (lastError) escalated.error = lastError;
  const updated = { ...record, escalated };
  await writeJsonAtomicAsync(file, updated);
  return updated;
}

/**
 * CLOSE a fix request. Until recently there was no close path at all, so both
 * requests the first live code reds opened stayed "open" for ever: `land status` over-counted them and
 * the `landing:code_red` CTM attention never went away. Closing writes `closed: { reason, by, at }`
 * into the record and nothing else (an optional `checked` is added below) — the record itself stays on
 * disk (it is the history of the red).
 *
 * A close whose reason CLAIMS the red is gone (`fixed`,
 * `already_green`) is checked against the `{event:'verify'}` metrics rows first (see `readFixProof`):
 *   * `{ok:false, code:'still_red', red:[...]}` when the newest verdict containing `fixCommit` still
 *     lists any of this request's identities — the request stays OPEN, because the claim is contradicted
 *     by a run that OBSERVED the red. Nothing is written;
 *   * `{ok:true, state:'claimed'}` when NO verdict contains `fixCommit` — the claim is not yet proven,
 *     the request stays OPEN and nothing is written, so `land status`, the fixer tick and every later
 *     recurrence keep seeing it. This is the branch a LANDING now lands in: a landing is
 *     never proof by itself;
 *   * `closed.provenBy = { tip, at, verdict }` plus the record's `resolvedByVerdictTip` when the newest
 *     containing verdict lists NONE of the identities — the proof, on the record.
 *
 * A `quarantine_fix` is held to one rule — *it may close only after
 * its entry is released AND a verdict that actually RAN the test passes*. Concretely, its claim is
 * proven only when BOTH hold of the proving verdict: (i) `verdict === 'PASS'`, and (ii) at that verdict's
 * OWN `tip` no unit of the request has an active ledger entry (`readActiveQuarantineEntriesAt`, the
 * revision-aware read). A quarantined test is reported QUARANTINED, never FAIL, so a run that skipped it
 * cannot prove it green — and a verdict whose tip still quarantines it did exactly that. Anything less is
 * `claimed`, nothing is written, and the request stays OPEN; `released` (at the validated tip) is the
 * other close path. Every other kind and every non-claiming close is untouched, byte for byte.
 *
 * A close that does not claim a fix (`fence_advanced`, `not_integrator:<id>`, a withdrawal) is written
 * exactly as before — byte for byte — and reads no verdict at all.
 *
 * ASYNC end to end (`fs.promises` + tmp+rename, exactly like `recordNotified`/`recordAttempt`): the
 * CTM tick calls it on the main thread, where `bin/main-thread-lint.js` bans every sync fs call.
 * Refuses to REOPEN or re-stamp an already closed request (`{ ok: false, code: 'already_closed' }`), and
 * a request that is not there (or is torn) is `{ ok: false, code: 'not_found' }`, never a throw.
 *
 * @param {string} root the landing root
 * @param {string} id   the fix-request id
 * @param {{reason?: string, by?: string, at?: string, fixCommit?: string|null, isAncestor?: Function,
 *          showFile?: Function, repoRoot?: string, readActiveAt?: Function,
 *          checked?: {ref: string, ledgers: string[]}|null}} args
 *        `fixCommit` is the commit the claim says fixed the red — the containment test with a verdict's
 *        `tip` is what turns a claim into a proof. `isAncestor` is the test seam for that probe;
 *        `showFile`/`repoRoot` are the seams for the at-revision ledger read, and `readActiveAt`
 *        replaces it wholesale. `checked` is the close's EVIDENCE — the ref read and the ledgers that
 *        read covered — written onto `closed` ONLY when the caller supplies it, so every other close keeps
 *        its byte-for-byte shape.
 * @returns {Promise<{ok: boolean, code: string, state?: string, id: string, path: string,
 *                    closed?: object, red?: string[]}>}
 */
async function closeFixRequest(root, id, {
  reason = null, by = 'land', at = '', fixCommit = null, isAncestor = null,
  showFile = null, repoRoot = '', readActiveAt = null, checked = null,
} = {}) {
  const file = fixRequestFile(root, id);
  const record = await readRequestRecord(file);
  if (!record) return { ok: false, code: 'not_found' };
  if (record.closed) return { ok: false, code: 'already_closed' };
  const claimed = reason === undefined || reason === null ? null : String(reason);
  const closed = {
    reason: claimed,
    by: by === undefined || by === null ? 'land' : String(by),
    at: at || new Date().toISOString(),
  };
  // The close may carry its EVIDENCE — the ref that was read and the ledgers that read
  // covered (`alarmReleaseCheck`). Two plain strings and a list, so the record stays readable; written ONLY
  // when the caller provides it, so every close that does not (`released`, `fence_advanced`, a claim) keeps
  // its byte-for-byte `{ reason, by, at }` shape.
  if (checked && typeof checked === 'object') {
    closed.checked = {
      ref: String(checked.ref || ''),
      ledgers: (Array.isArray(checked.ledgers) ? checked.ledgers : []).map(String),
    };
  }
  let resolvedByVerdictTip;
  if (isClaimReason(claimed)) {
    const proof = await readFixProof(root, record, { fixCommit, isAncestor });
    if (proof.red.length) {
      return { ok: false, code: 'still_red', id: String(id), path: file, red: proof.red };
    }
    // No verdict has yet observed this fix green. The request STAYS OPEN — a landing (or any
    // other claimant) is never proof of its own fix — and the close is reported as `claimed`, not written,
    // so the next verdict or the verifier tick decides it under this same rule.
    //
    // One more way to land here, for a `quarantine_fix` only: the
    // proving verdict's tip must be PAST the release (no unit still quarantined THERE) and the verdict
    // itself must be a PASS. A verdict that ran while the unit was still quarantined skipped it, so it
    // proves nothing about the fix; a FAIL observed a red. Both keep the request OPEN.
    const unproven = !proof.tip
      || await quarantineClaimUnproven(root, record, proof, { showFile, repoRoot, readActiveAt });
    if (unproven) {
      return {
        ok: true,
        code: 'claimed',
        state: 'claimed',
        id: String(id),
        path: file,
        claimed: {
          fixCommit: fixCommit === undefined || fixCommit === null ? null : String(fixCommit),
          identities: proof.identities,
        },
      };
    }
    closed.provenBy = { tip: proof.tip, at: proof.at, verdict: proof.verdict };
    resolvedByVerdictTip = proof.tip;
  }
  const updated = { ...record, closed };
  if (resolvedByVerdictTip) updated.resolvedByVerdictTip = resolvedByVerdictTip;
  await writeJsonAtomicAsync(file, updated);
  return { ok: true, code: 'closed', id: String(id), path: file, closed };
}

/**
 * REOPEN a fix request by hand — the operator's undo for a close.
 *
 * A close (`closeFixRequest`) is terminal: once `closed` is stamped, every reader that decides a
 * request's liveness (`land status`, the fixer tick's `writeFixRequest` recurrence test, the
 * `landing:code_red` attention) reads it closed, and no verb could put it back. So a request closed by
 * accident — a wrong reason, a mistaken claim — stayed closed and `land status` under-counted the reds
 * still open. This is the ONE writer that CLEARS the closed state.
 *
 * WHAT IT CLEARS is the close and the proof back-reference beside it (`resolvedByVerdictTip`, written
 * only by a proven claim — see `closeFixRequest`). Everything else on the record (units, session,
 * `fixer`, `attempts`, `escalated`) is left exactly as it was: a reopen is "this close was wrong", not
 * "forget this request was ever seen".
 *
 * APPEND, NEVER REWRITE (the same rule the automatic reopens follow): the prior `closed` record is
 * pushed onto `history[]` inside the audit entry's `priorClosed`, so the close that was undone is still
 * readable and no earlier `history[]` entry is touched. The audit entry carries
 * `{ at, by, action: 'reopen', reason, priorClosed }` — `action` tells an operator reopen apart from the
 * automatic reopens, and its `by` defaults to `land`, matching `closeFixRequest`.
 *
 * ASYNC end to end (`fs.promises` + tmp+rename, exactly like its siblings), because both the CTM tick
 * and the CLI call it. A request that is not there (or is torn) is `{ ok: false, code: 'not_found' }`;
 * a request that is not closed is `{ ok: false, code: 'not_closed' }` — never a throw, and never a
 * silent rewrite of an already-open record.
 *
 * @param {string} root the landing root
 * @param {string} id   the fix-request id
 * @param {{reason?: string, by?: string, at?: string}} args
 * @returns {Promise<{ok: boolean, code: string, id: string, path?: string, reason?: string|null,
 *                    history?: number}>}
 */
async function reopenFixRequest(root, id, { reason = null, by = 'land', at = '' } = {}) {
  const file = fixRequestFile(root, id);
  const record = await readRequestRecord(file);
  if (!record) return { ok: false, code: 'not_found', id: String(id) };
  if (!record.closed) return { ok: false, code: 'not_closed', id: String(id), path: file };
  const entry = {
    at: at || new Date().toISOString(),
    by: by === undefined || by === null ? 'land' : String(by),
    action: 'reopen',
    reason: reason === undefined || reason === null ? null : String(reason),
    priorClosed: record.closed,
  };
  const history = Array.isArray(record.history) ? [...record.history] : [];
  history.push(entry);
  const updated = { ...record, history };
  delete updated.closed;
  delete updated.resolvedByVerdictTip;
  await writeJsonAtomicAsync(file, updated);
  return { ok: true, code: 'reopened', id: String(id), path: file, reason: entry.reason, history: history.length };
}

module.exports = {
  CONTRACT,
  REQUEST_KINDS,
  fixRequestsDir,
  fixRequestFile,
  unitKey,
  requestId,
  writeFixRequest,
  readFixRequests,
  annotateFixRequest,
  closeFixRequest,
  // The operator's undo for a close — clears `closed`/the proof marker and appends
  // one `{action:'reopen'}` audit entry to `history[]`. Exported so `fix-request-cli.js`'s `reopen` verb
  // is the one writer, and the tests decide it without a tick.
  reopenFixRequest,
  // What counts as a CLAIM, and the VERDICT read behind it. Exported so the CLI can explain a
  // refusal in the same terms the module decides it in — never a second rule.
  CLAIM_REASONS,
  isClaimReason,
  readFixProof,
  // The at-REVISION ledger read — the release-close path (`02-is-ancestor.js`) reads
  // the validated tip's ledgers through it, so both close paths answer "is this unit quarantined" the
  // same way and neither spells a project directory.
  readActiveQuarantineEntriesAt,
  overdueReleasedFromReadLedger,
  // The overdue ALARM and its LANDING-TARGET release rule — the alarm's row gone from the
  // landing target's ledgers IS released, decided on the next tick without waiting for a fence pass. Exported
  // so `04-pass-helpers.js`'s release-close path spells the rule once, and the tests can decide it directly.
  isOverdueAlarm,
  overdueAlarmReleasedAtTarget,
  // The close an alarm released that way is written with (`row_absent_at_target`, never
  // the generic `released` — it names the stale write) and the `checked` stamp that records what proved it.
  ALARM_RELEASED_REASON,
  alarmReleaseCheck,
  // The DESTINATION-ledger release rule — a destination-quarantine row whose
  // ledger the read covered, on a V committed after the request. Exported so `02-is-ancestor.js`'s
  // release-close path spells the rule once, and its own tests can decide it without a tick.
  destQuarantineReleasedFromReadLedger,
  // The ONE spelling of the per-destination ledger directory, plus the predicate every caller shares.
  // Exported so `quarantine-reconcile.js` (the directory), `quarantine-target-defer.js` and
  // `04-pass-helpers.js` (the path predicate) reuse one constant rather than repeat the literal. The
  // predecessor spelling and the reason-prefix detector stay module-private: only these functions read them.
  DEST_LEDGER_DIR,
  isDestLedgerPath,
  // Platform seam: the ONE CTM-side atomic JSON writer. `fix-landed.js` used to carry its own
  // tmp-then-rename copy, which put a second `fs.promises.rename` call site in the tree (over the seam
  // ceiling); it now writes its `fixLanded` stamp through this one.
  writeJsonAtomicAsync,
  // The reopen a recurring red at the SAME verifier tip owes (the verifier side calls this).
  reopenRecurredRequests,
  recordNotified,
  recordAttempt,
  // The attempt-stamping rule on its own, so `landing-fix-sessions.js`'s in-memory twin writes
  // exactly what `recordAttempt` writes to disk.
  stampAttempt,
  failedAttempts,
  // The ONE "this escalation is terminal" predicate — `planFixer`, `recordEscalated` and
  // `never-block-status.js` all read it, so a legacy `daily_cap` parking stamp is non-terminal everywhere.
  isTerminalEscalation,
  recordEscalated,
};
