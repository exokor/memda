'use strict';
// NOTICE A FIX THAT IS
// ALREADY ON MAIN — the queue's missing half of the red-fixer loop.
//
// WHAT IT DOES. A red fixer lands its work as a commit whose SUBJECT (or body) names the fix request it
// answers, in the fixed token `red-fixer <16 lowercase hex>` — e.g. a commit
// `<sha> fix(<scope>): <subject> (red-fixer <request-id>)`. Nothing in the queue read
// commit messages for that token, so a landed fix left its request OPEN and the planner kept dispatching
// fixers for a red that was already fixed. This module reads ONE commit
// stream — the newest commits reachable from the verifier's validated tip — and for every OPEN request
// whose id appears in it either CLOSES it (a `code_red`, through the one proven-close rule in
// `fix-request.js#closeFixRequest`) or MARKS it `fixLanded` (every other kind).
//
// WHY `fixLanded` AND NOT A CLOSE. Only `closeFixRequest` may CLOSE a request, and it closes a `code_red`
// only on PROOF (a verify row whose tip contains the fix and lists none of the request's identities,
// `fix-request.js`). A `quarantine_fix` is held even tighter: it may close only after its
// quarantine-ledger entry is RELEASED, which the queue's own sweep decides
// (`lib/landing/auto-quarantine.js#releaseExecute`, reason `'released'`). So this module never invents a
// second close — it stamps the fact it can prove ("this request's fix is on the validated tip as commit
// X") on the record as `fixLanded: { commit, at, detectedAt }`.
//
// WHAT READS `fixLanded`. The planner uses it to STOP DISPATCHING fixers for the request (the filter is
// added by a separate change; this module only writes the field), while the quarantine release + the
// `released` close still decide WHEN the request actually closes. Nothing here blocks, wakes or notifies
// anyone; it is one extra read on the tick and one field on the record.
//
// ONE GIT CALL, ASYNC. This runs on CTM's MAIN THREAD, where `bin/main-thread-lint.js` bans sync
// fs/child_process, so the git read goes through the injected `runGit(args, { cwd }) -> stdout` (never
// `child_process` here) and every write is `fs.promises` + tmp-then-rename. A `runGit` that throws (no
// git, a bad ref, a timeout) is REPORTED and returns the empty result — never a throw out of the tick.
//
// WHY THE AT-REVISION READER LIVES HERE. `gitShowAt`/`quarantineReaderAt` below were
// moved out of `lib/landing-fix-sessions/parts/02-is-ancestor.js`, which sits AT its
// `lint/file-size.config.json` ceiling (1500 lines). They are this pass's own seam as much as the release
// path's: both hand the SAME at-revision ledger read to `fix-request.js` (`readActiveAt`), so it is one
// rule in one place — and the tick reaches it through the split entry's injection (`S.fixLanded`).

const fs = require('fs');

const fixRequest = require('./fix-request');
const queue = require('./queue');
const { discoverDestinationLedgers } = require('./quarantine-reconcile');
// The ledger's LANDING TARGET — the branch the queue lands into — comes from
// the program watchdog's own async policy reader, never a hardcoded `main`.
const { readLandingPolicy, resolveMainBranchAsync } = require('../program/main-divergence');

// The fixed token a red fixer writes into its commit message: `red-fixer` then exactly 16 lowercase hex.
// Anchored on word boundaries so a longer hex run or a path fragment cannot be misread as an id.
const RED_FIXER_RE = /\bred-fixer ([0-9a-f]{16})\b/g;

// The git log is bounded: a request older than the newest N commits on the validated tip is not something
// this pass can prove, and an unbounded log over a busy main is not worth the main-thread time.
const DEFAULT_MAX_COMMITS = 2000;

function messageOf(error) {
  return (error && error.message) || String(error);
}

// One REPORT sink, so every skip below chooses the same disposition (`logger.warn`, never a throw).
function warn(logger, line) {
  if (logger && typeof logger.warn === 'function') logger.warn(line);
  else console.warn(line); // eslint-disable-line no-console -- REPORT fallback when no logger is injected
}

// The `red-fixer <id>` ids a commit message names, subject and body alike. A global regex is stateful, so
// `matchAll` is used (it clones the pattern) rather than `exec` in a loop that mutates `lastIndex`.
function mentionsIn(text) {
  const out = [];
  for (const match of String(text == null ? '' : text).matchAll(RED_FIXER_RE)) out.push(match[1]);
  return out;
}

/**
 * Parse `git log --format=%H%x1f%s%x1f%b%x1e` output into `Map<requestId, commitSha>` where the sha is the
 * NEWEST commit naming that id. `git log` prints newest first, so the FIRST time an id is seen is the
 * newest commit that mentions it and every later mention is ignored. Records are separated by `\x1e`
 * (given back to us with git's own trailing newline), fields inside a record by `\x1f`.
 *
 * Pure. A commit whose sha cannot be read is skipped; a body that happens to carry more `\x1f` than
 * expected is rejoined rather than dropped.
 *
 * @param {string} stdout
 * @returns {Map<string, string>}
 */
function newestCommitByName(stdout) {
  const byId = new Map();
  for (const rawRecord of String(stdout == null ? '' : stdout).split('\x1e')) {
    const record = rawRecord.replace(/^\n+/, '').replace(/\n+$/, '');
    if (!record) continue;
    const fields = record.split('\x1f');
    const sha = String(fields[0] || '').trim();
    if (!sha) continue;
    const subject = fields[1] || '';
    const body = fields.slice(2).join('\x1f');
    for (const id of mentionsIn(`${subject}\n${body}`)) {
      if (!byId.has(id)) byId.set(id, sha); // newest first wins
    }
  }
  return byId;
}

/**
 * Stamp `fixLanded` onto one request record, idempotently. The record is re-read from disk
 * (`fixRequest.fixRequestFile(root, id)`) so the merge writes what is actually on disk, not a stale copy
 * the caller read earlier; a record that cannot be re-read falls back to the caller's in-memory object
 * (REPORTed). Nothing is written when the record already carries this exact `fixLanded.commit`.
 *
 * @returns {Promise<boolean>} `true` when a write happened (caller pushes the id to `marked`)
 */
async function writeFixLanded(root, request, fixCommit, detectedAt, logger) {
  const file = fixRequest.fixRequestFile(root, request.id);
  let record = null;
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    record = parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    /* REPORT: the record we were handed could not be re-read (missing, torn, or mid-rename) — fall back
       to the in-memory object so the marker is still written under the same id, and name the failure */
    warn(logger, `[fix-landed] re-reading ${file} failed: ${messageOf(error)}; using the in-memory record`);
    record = request && typeof request === 'object' ? request : null;
  }
  if (!record) return false;
  const existing = record.fixLanded;
  if (existing && typeof existing === 'object' && String(existing.commit) === String(fixCommit)) return false;
  const fixLanded = { commit: fixCommit, at: detectedAt, detectedAt };
  // The ONE atomic writer (`fix-request.js`) — this module carries no `fs.promises.rename` of its own.
  await fixRequest.writeJsonAtomicAsync(file, { ...record, fixLanded });
  request.fixLanded = fixLanded; // the pass's own in-memory copy matches what the next pass reads
  return true;
}

// ONE `git show <revision>:<path>` through the caller's own async runner. A path not in
// that revision (or a git that cannot answer) is `null` — "no ledger there", never proof of a release.
function gitShowAt(runGit, repoRoot, revision, relPath) {
  return Promise.resolve()
    .then(() => runGit(['--no-optional-locks', 'show', `${revision}:${relPath}`], { cwd: repoRoot }))
    .catch((error) => {
      /* expected: this path is not in that revision (or git cannot answer) — not proof of anything */
      void error;
      return null;
    });
}

/**
 * The release-close's read of the VALIDATED TIP's ledgers — `fix-request.js`'s
 * ONE at-revision reader, with the caller's git runner and `repoRoot` handed in (never the working
 * checkout). The destination ledgers come from `quarantine-reconcile.js`'s discovery — the same routing
 * the reconcile opened the request with — so the read's `destLedgers` (what the decision uses) names
 * exactly the ledgers that were READ at V.
 *
 * @param {string} root the landing root
 * @param {string} repoRoot the checkout the git reads run in
 * @param {(args: string[], o: {cwd: string}) => Promise<string>} runGit the injected async git
 * @returns {(revision: string) => Promise<{known: boolean, active: object[], destLedgers: string[]}>}
 */
function quarantineReaderAt(root, repoRoot, runGit) {
  return (revision) => fixRequest.readActiveQuarantineEntriesAt(root, revision, {
    repoRoot,
    showFile: (rev, rel) => gitShowAt(runGit, repoRoot, rev, rel),
    discoverDestinations: discoverDestinationLedgers,
  });
}

/**
 * `readLandingPolicy`/`resolveMainBranchAsync` take node's `execFile` shape
 * `(file, args, options) -> { stdout }`, while the tick's injected runner is `(args, { cwd }) -> stdout`.
 * This is the ONE adapter between the two — it launches nothing of its own, so no new `child_process`
 * spawn site appears in this module (the runner the caller hands in still owns every child).
 */
function execFileAsyncFor(runGit) {
  return (file, args, options) => Promise.resolve(runGit(args, options)).then((stdout) => ({ stdout }));
}

/**
 * `quarantineReaderAt` bound to the repository's LANDING TARGET branch
 * (`.ctm.json`'s `.landing.target`), never a hardcoded `refs/heads/main` — a repository whose target is
 * `trunk` must reconcile against `trunk`. The reconcile is the one caller that must read the ledgers at
 * the branch the queue ACTUALLY lands into; reading `main` there dispatches (and re-alarms) rows the real
 * target released long ago, and skips rows it has not.
 *
 * The returned async reader resolves the target ONCE per call, through the program watchdog's own readers:
 * `readLandingPolicy(repoRoot, { cache })` (one `stat` + a parse cached on `(mtimeMs, size)` — the cache
 * is ONE object per returned reader, so a 30 s tick never re-parses an unchanged file) and, when that
 * policy names no target, `resolveMainBranchAsync(repoRoot, execFileAsync)`. The fallback is REQUIRED and
 * not belt-and-braces: a repository with no `.ctm.json` returns `{ target: null }` WITHOUT probing (the
 * rule: no policy file ⇒ no git child), so the caller is the only place that can answer.
 *
 * FAILS CLOSED. A policy that throws (unreadable/invalid `.ctm.json`), a probe that throws (no git), or an
 * empty target name is ONE `warn` line and `{ known: false, active: [] }` — the shape the reconciler reads
 * as "write nothing this pass". Nothing here invents a branch: a target this build cannot learn is never
 * guessed as `main`.
 *
 * @param {string} root the landing root
 * @param {string} repoRoot the checkout the git reads run in (and where `.ctm.json` lives)
 * @param {(args: string[], o: {cwd: string}) => Promise<string>} runGit the injected async git
 * @param {{readTarget?: () => Promise<string>, cache?: object, logger?: object}} [deps] `readTarget`
 *        replaces the whole resolution step (the test seam); `cache` reuses a policy cache across readers;
 *        `logger` is the REPORT sink (`console`)
 * @returns {() => Promise<{known: boolean, active: object[], destLedgers?: string[]}>}
 */
function quarantineReaderAtTarget(root, repoRoot, runGit, deps = {}) {
  const logger = deps.logger || console;
  // ONE policy cache per returned reader (closure): `readLandingPolicy` is then a single `stat` on each
  // unchanged `.ctm.json`, never a re-parse per 30 s pass.
  const cache = deps.cache || {};
  const readAt = quarantineReaderAt(root, repoRoot, runGit);
  const readTarget = typeof deps.readTarget === 'function' ? deps.readTarget : async () => {
    const execFileAsync = execFileAsyncFor(runGit);
    const policy = await readLandingPolicy(repoRoot, { execFileAsync, cache });
    if (policy && policy.target) return policy.target;
    return resolveMainBranchAsync(repoRoot, execFileAsync);
  };
  return async () => {
    let target = null;
    try {
      target = await readTarget();
    } catch (error) {
      /* REPORT: the landing target could not be resolved (an unreadable/invalid `.ctm.json`, or a git that
         cannot probe for main/master) — one line, then nothing is read, so the reconciler writes nothing
         this pass. An open request costs a fixer session; a request written against the wrong branch loses
         the fix, so this never falls back to a guess. */
      warn(logger, `[fix-landed] landing target not resolved: ${messageOf(error)}; writing nothing this pass`);
      return { known: false, active: [] };
    }
    const branch = text(target).trim();
    if (!branch) {
      // REPORT: a policy that parses but names no branch is the same fact as a throw — nothing readable.
      warn(logger, '[fix-landed] landing target is empty; writing nothing this pass');
      return { known: false, active: [] };
    }
    return readAt(`refs/heads/${branch}`);
  };
}

function text(value) { return value === undefined || value === null ? '' : String(value); }

/**
 * Is the request's own quarantine PROVEN inside the validated tip V? A
 * `quarantine_fix` is written BEFORE its quarantine lands, and a commit is its own ancestor
 * (`git merge-base --is-ancestor X X` exits 0), so "the request's `verifierTip` is an ancestor of V" is
 * ALSO true in the pre-landing window when `tip === V` — strictly-descended is the caller's guard
 * (`releaseFenceProbe`); this proves the quarantine is IN V. Two independent proofs, either suffices:
 *   b1  the `quarantineJobId` job (`<root>/jobs/<id>.json`, the queue's OWN reader) is `state:'landed'`,
 *       names a non-empty `landedCommit`, and that commit is an ancestor of V; OR
 *   b2  the quarantine ledger read AT the request's `verifierTip` (the same at-revision reader
 *       `closeReleasedQuarantineRequests` uses) has an active row for one of the request's units — the
 *        audit found requests whose files were ALREADY in the ledger when the verify ran, so no
 *       new job was minted (`reason` null, `quarantineJobId` null, `advisory.ledgerNotHonoured`). Rows
 *       match `stillQuarantined`/`quarantineUnitActiveAt` exactly (`repoFile` + `cases`).
 *
 * FAILS CLOSED: a missing job, a job that did not land, a read that is not `known`, or a reader/probe
 * that throws is `false` — an open request only costs a fixer session, while a wrong close loses the fix.
 *
 * @param {string} root the landing root
 * @param {object} request the fix request (reads `quarantineJobId`, `verifierTip`, `units`)
 * @param {string} V the validated fence tip
 * @param {{isAncestor?: Function, readJob?: Function, readActiveAt?: Function}} [deps] `isAncestor(a, b)` may be async
 * @returns {Promise<boolean>}
 */
async function quarantineLandedIn(root, request, V, { isAncestor = null, readJob = queue.readJob, readActiveAt = null } = {}) {
  const tip = text(V);
  if (!tip || typeof isAncestor !== 'function') return false;
  if (await jobLandedInside(root, request, tip, { isAncestor, readJob })) return true; // (b1)
  return ledgerRowActiveAt(request, request && request.verifierTip, readActiveAt); // (b2)
}

/** (b1): the `quarantineJobId` job LANDED with a `landedCommit` inside V — the independent fact. */
async function jobLandedInside(root, request, V, { isAncestor, readJob }) {
  const id = text(request && request.quarantineJobId);
  if (!id) return false;
  let job = null;
  try {
    job = readJob(root, id);
  } catch (error) {
    // REPORT: an unreadable job record proves nothing — the request stays open.
    warn(null, `[fix-landed] quarantine job ${id} not read: ${messageOf(error)}`);
    return false;
  }
  if (!job || job.state !== 'landed') return false;
  const landed = text(job.landedCommit);
  if (!landed) return false;
  try {
    return Boolean(await isAncestor(landed, V));
  } catch (error) {
    // REPORT: a probe that cannot run proves nothing (fail closed).
    void error;
    return false;
  }
}

/**
 * (b2): did the ledger read AT `revision` hold an active row for any request unit? Matched exactly as
 * `02-is-ancestor.js#stillQuarantined` and `fix-request.js#quarantineUnitActiveAt`: `repoFile` equals the
 * unit's file AND (the unit names no cases OR its cases include the row's test). A read that is not `known`,
 * a request naming no units, or a reader that throws is `false` (fail closed).
 */
async function ledgerRowActiveAt(request, revision, readActiveAt) {
  if (typeof readActiveAt !== 'function') return false;
  const rev = text(revision);
  if (!rev) return false;
  let read;
  try {
    read = await readActiveAt(rev);
  } catch (error) {
    // REPORT: a ledger this build cannot read proves nothing — the request stays open.
    warn(null, `[fix-landed] quarantine ledgers not read at ${rev}: ${messageOf(error)}`);
    return false;
  }
  if (!read || read.known !== true) return false; // an unknown read proves nothing (fail closed)
  const active = Array.isArray(read.active) ? read.active : [];
  const units = Array.isArray(request && request.units) ? request.units : [];
  if (!units.length) return false;
  return units.some((unit) => unit && active.some((row) => row && row.repoFile === unit.file
    && (!Array.isArray(unit.cases) || !unit.cases.length || unit.cases.map(String).includes(String(row.test)))));
}

/**
 * The tick's ONE call for this pass — `markLandedFixes` plus the disposition the tick owes it:
 * a throw is REPORTED (`logger.warn`) and the pass CONTINUES with the empty result, never out of the tick
 * (the tick's other reads choose the same disposition; an unreadable landed-fix read loses one pass, not
 * the record or the timer).
 *
 * @param {string} root the landing root
 * @param {object[]} requests the open requests the pass read
 * @param {object} opts `markLandedFixes`' own options
 * @returns {Promise<{closed: string[], marked: string[]}>}
 */
async function runLandedFixPass(root, requests, opts = {}) {
  try {
    return await markLandedFixes(root, requests, opts);
  } catch (error) {
    // REPORT: nothing is claimed, nothing is closed, and the next tick tries again.
    warn(opts.logger, `[fix-landed] pass failed: ${messageOf(error)}`);
    return { closed: [], marked: [] };
  }
}

/**
 * The tick's pass: for every OPEN fix request whose id a commit on the validated tip names, either close
 * it (`code_red`, through `closeFixRequest`) or mark it `fixLanded`.
 *
 * @param {string} root the landing root (`ctx.root`) — where the `fix-requests/` records live
 * @param {object[]} requests the OPEN requests the caller already read (`fix-request.js#readFixRequests`)
 * @param {object} opts
 * @param {string} opts.repoRoot          the checkout the `git log` runs in
 * @param {(args: string[], o: {cwd: string}) => Promise<string>} opts.runGit the injected async git
 * @param {string} opts.validatedTip      the verifier fence tip (`refs/landing/validated/main`); empty ⇒
 *                                        no fence, so nothing is claimed and both arrays come back empty
 * @param {() => number} [opts.nowMs]     the clock (ms epoch), so the stamp is deterministic in a test
 * @param {object} [opts.logger]          REPORT sink (`console`); `warn(line)` only
 * @param {Function} [opts.isAncestor]    containment seam, passed straight to `closeFixRequest`
 * @param {Function} [opts.readActiveAt]  at-revision ledger seam, passed straight to `closeFixRequest`
 * @param {Function} [opts.closeFixRequest] the one proven-close rule (`fix-request.js#closeFixRequest`)
 * @param {number} [opts.maxCommits]      bound on the `git log`
 * @param {{key?: string, byId?: Map}} [opts.cache] the caller's per-process memo (one fence tip); omit to read every call
 * @returns {Promise<{closed: string[], marked: string[]}>}
 */
async function markLandedFixes(root, requests, {
  repoRoot = '', runGit = null, validatedTip = '', nowMs = Date.now, logger = console,
  isAncestor = null, readActiveAt = null, closeFixRequest = fixRequest.closeFixRequest,
  maxCommits = DEFAULT_MAX_COMMITS, cache = null,
} = {}) {
  const closed = [];
  const marked = [];
  const tip = validatedTip === undefined || validatedTip === null ? '' : String(validatedTip).trim();
  // No validated tip ⇒ no fence and no proof; the pass claims nothing (the only safe direction: a
  // request is never closed, and nothing is marked, on a tip the verifier has not proven).
  if (!tip) return { closed, marked };
  const list = Array.isArray(requests) ? requests : [];
  if (!list.length) return { closed, marked };
  if (typeof runGit !== 'function') {
    warn(logger, '[fix-landed] no runGit injected; landed fixes cannot be read this pass');
    return { closed, marked };
  }

  const bound = Number.isInteger(maxCommits) && maxCommits > 0 ? maxCommits : DEFAULT_MAX_COMMITS;
  // The tick runs every 30 s and V moves a few times an hour: the commit stream is a pure function of
  // (repoRoot, tip, bound), so it is read ONCE per fence tip and reused, never re-launched every pass.
  const cacheKey = `${repoRoot}\0${tip}\0${bound}`;
  let byId = cache && cache.key === cacheKey ? cache.byId : null;
  if (!byId) {
    let stdout;
    try {
      stdout = await runGit(['log', '--format=%H%x1f%s%x1f%b%x1e', '-n', String(bound), tip], { cwd: repoRoot });
    } catch (error) {
      // REPORT: git could not answer (no git, an unknown ref, a timeout). Nothing is claimed — the request
      // stays open and the next tick tries again; a read that cannot be made never closes or marks one.
      warn(logger, `[fix-landed] git log over ${tip} failed: ${messageOf(error)}; no landed fixes detected this pass`);
      return { closed, marked };
    }
    byId = newestCommitByName(stdout);
    if (cache) { cache.key = cacheKey; cache.byId = byId; }
  }

  const detectedAt = new Date(nowMs()).toISOString();

  for (const request of list) {
    if (!request || typeof request !== 'object' || !request.id) continue;
    if (request.closed) continue; // a closed request is never reopened or re-stamped here
    const fixCommit = byId.get(String(request.id));
    if (!fixCommit) continue; // this request's fix is not on the validated tip
    try {
      if (String(request.kind) === 'code_red') {
        const result = await closeFixRequest(root, request.id, {
          reason: 'fixed', by: 'fix-landed', fixCommit, isAncestor, readActiveAt,
        });
        // `closed` is the only proven outcome; `claimed`/`still_red`/`already_closed` write nothing and
        // are fine — the verifier tick or a later recurrence decides them under the same rule.
        if (result && result.code === 'closed') {
          closed.push(request.id);
          // Mirror the write on the in-memory record (as the `quarantine_fix` path does with `fixLanded`),
          // so the rest of THIS pass sees the request as closed, not just the next read. Only truthiness is
          // read here (the planner's `!request.closed`), so a plain boolean is enough.
          request.closed = true;
        }
      } else {
        // `quarantine_fix` and every other kind: stamp the landed fix and let the release + `released`
        // close (or a later proven close) decide when the request actually closes.
        const wrote = await writeFixLanded(root, request, fixCommit, detectedAt, logger);
        if (wrote) marked.push(request.id);
      }
    } catch (error) {
      // REPORT: one request's failure never stops the pass — the others are still processed, and the
      // request stays open for the next tick.
      warn(logger, `[fix-landed] request ${request.id} (${request.kind}) not processed: ${messageOf(error)}`);
    }
  }

  return { closed, marked };
}

module.exports = {
  markLandedFixes,
  // wiring: the pass the tick calls (REPORT-on-throw), and the at-revision ledger read it and the
  // release-close path share (see the file header for why they live here).
  runLandedFixPass,
  gitShowAt,
  quarantineReaderAt,
  // The same read, bound to the repository's LANDING TARGET branch — the tick's
  // `readLive` (never `refs/heads/main`, which is wrong for a repo that lands into `trunk`).
  quarantineReaderAtTarget,
  // The quarantine proof the release-close fence predicate reads (`02-is-ancestor.js`) —
  // b1 the landing job landed inside V, or b2 a row is active at the request's own `verifierTip`.
  quarantineLandedIn,
  // Exported for the parse test: the commit-message → newest-commit map on its own.
  newestCommitByName,
};
