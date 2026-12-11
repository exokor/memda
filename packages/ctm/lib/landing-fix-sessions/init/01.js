'use strict';
const S = require('../state');
const codeRed = require('../parts/01-code-red');
const pisAncestor = require('../parts/02-is-ancestor');
const DEFAULT_AGENT = 'claude';
const BASE_REF = 'main';
const FIXER_MAX_FAILED_ATTEMPTS = 2;
const DEFAULT_INTERVAL_MS = 30000;
const AUTO_CLOSE_MAX = 20;
const NODE_MODULES_RULE = '- node_modules in a worktree are symlinks into the main checkout: create them with ln -s from the main checkout (for each project directory that has node_modules there); never run npm ci or npm install.';
const CLUSTER_DETAIL_MAX = 8;
const UNIT_CASES_MAX = 20;
const ANCESTRY_MEMO_MAX = 4096;


// THE QUEUE-OWNED RED FIXER — the CTM half of the fix-request channel.
//
// The landing runner has no HTTP path to CTM (`lib/landing/queue-holds.js:13-15`), so a held FAIL the
// queue cannot resolve itself writes `<landing root>/fix-requests/<id>.json` (`lib/landing/fix-request.js`)
// and THIS module — a CTM timer — is its ONE consumer. Per pass it:
//
//   planFixer()          PURE. The whole decision for one pass, from facts only: which `code_red`
//                        requests the owner has not been told about (`notify`), whether the LIVE fixer
//                        must END (`end`), which requests are given up on (`escalate` — `'attempts'`
//                        or `'spawn_failed'`) and whether a new fixer attempt starts (`spawn` — ONE
//                        cluster of every open, non-escalated, unstamped request, newest `createdAt`
//                        first): the daily cap is NOT an escalation any more; it is `defer`,
//                        a non-terminal parking of the PASS, and a red main still spawns over the cap
//                        (`spawn.overCap`) once per `overCapSpacingMs()`.
//   clusterBriefFor()    PURE. The launch prompt for one attempt: every request in the cluster and the
//                        verdict protocol VERBATIM. It never starts with `-` (it rides the launch
//                        argv as the CLI's positional prompt).
//   createFixSessionTick the I/O: resolve the landing root, read the requests, close what the fence has
//                        passed, derive the live fixer FROM THE REQUEST FILES (so single-flight survives
//                        a CTM restart), then act in the order notify -> end -> escalate -> spawn. A
//                        spawn that fails (name collision, prepared-create, session create) is rolled
//                        back by lib/landing/fixer-spawn-guard.js, counted, and — after
//                        FIXER_MAX_SPAWN_FAILURES passes in a row for the same cluster — escalated
//                        `'spawn_failed'`. A spawn can never be silently unstarted.
//   createCodeRedNotifier the owner's phone: one push + one desktop notice per `code_red` request
//                        (`codeRed`) and one per escalation pass (`escalated`). NO session is told
//                        anything about a post-merge red — that is a removal, not a flag.
//
// `lib/program/attention-sweeps.js` deleted the per-member code-red notice; `decide`,
// `resolveSubmitters`, `culpritJobIdOf`, `readJob` and the `wake` op are gone with it: there is no
// submitter input at all any more.
//
// ASYNC I/O ONLY: this is CTM server code (`bin/main-thread-lint.js` scans `lib/**` as main-thread), so
// every read/write below is `fs.promises` and the one git call is `lib/fleet-resolver-tick.js`'s async
// `runGitAsync` — the same helpers the fleet-sync resolver tick uses. Every dependency the tick needs is
// injected (`effects`, `notifier`), so the unit tests drive the whole tick over a temp directory with
// fakes and start no session, open no port and touch no network.




{ const __split_t = require('../../env-flags'); S.boolFlag = __split_t.boolFlag; S.intFlag = __split_t.intFlag; S.strFlag = __split_t.strFlag; }
{ const __split_t = require('../../dev-fault-injection'); S.isDevInstanceTag = __split_t.isDevInstanceTag; }
S.fixRequest = require('../../landing/fix-request');
// Notice a fix ALREADY on the validated tip —
// `runLandedFixPass` is the tick's one call, `quarantineReaderAt` the at-revision ledger read the
// release-close path and that pass share (it moved out of `parts/02-is-ancestor.js`, which sits at its
// lint/file-size.config.json ceiling).
S.fixLanded = require('../../landing/fix-landed');
// The LEDGER RECONCILER's
// one entry point — its own module, because the tick's file sat at its lint/file-size.config.json ceiling.
{ const __split_t = require('../../landing/quarantine-reconcile'); S.reconcileQuarantineRequests = __split_t.reconcileQuarantineRequests; S.OVERDUE_REASON = __split_t.OVERDUE_REASON; S.createQuarantineOverdueNotifier = __split_t.createOverdueNotifier; S.discoverDestinationLedgers = __split_t.discoverDestinationLedgers; }
// "a landing job it submitted" is read off the JOB FILES, and "terminal" is the landing
// queue's own set — required rather than re-spelled, so a state the queue adds later is terminal here
// too (`lib/program/attention-sweeps.js` duplicates the same list for its own require-graph reasons).
{ const __split_t = require('../../landing/queue'); S.TERMINAL_STATES = __split_t.TERMINAL_STATES; }
// The landing root is `<git common dir>/landing` — resolved with the resolver tick's own async git
// runner and its memoised `resolveCommonDir`, so there is exactly one spelling of that rule on CTM's
// main thread and no second git probe.
{ const __split_t = require('../../fleet-resolver-tick'); S.resolveCommonDir = __split_t.resolveCommonDir; S.runGitAsync = __split_t.runGitAsync; }
// The ONE door a session
// may be created through. The fixer's spawn goes through it, so the intent row is written before the
// workspace exists and the door lint (bin/oneoff-door-lint.js) finds no second spawner here.
{ const __split_t = require('../../oneoff/spawn'); S.spawnOneOff = __split_t.spawnOneOff; }
// What the NEXT attempt's brief carries about the last one — the
// archive ref holding its unlanded commits and the reason it ended stuck (or nothing at all).
{ const __split_t = require('../../oneoff/ledger'); S.priorAttemptNoteOf = __split_t.priorAttemptNoteOf; }
//  The spawn guard — a free attempt name, and the rollback
// that removes the worktree+branch a failed spawn left behind. Its own module so neither this file nor
// lib/fleet-resolver-effects.js (the other caller) grows past its ceiling.
{ const __split_t = require('../../landing/fixer-spawn-guard'); S.freeAttemptNames = __split_t.freeAttemptNames; S.removeWorktreeAndBranch = __split_t.removeWorktreeAndBranch; }

// The queue-policy/default agent for an automatically created fixer session. `effects.resolvePick` folds
// it into the queue's own model rule (lib/fleet-resolver-effects.js), so no caller preference is read.

// A fresh worktree based on main: the fix lands through `land submit` like any other work.



// Give up on a request after this many FAILED attempts (`failedAttempts(record)`).

// a spawn that fails this many times IN A ROW for one cluster lead is given up on
// (`'spawn_failed'`) rather than retried for ever. Without a bound, spawn failures can retry for
// hours with nothing but a `logger.warn`, so the request stays `session: null` and the owner is
// never told; three passes is long enough to ride out a transient git/lock failure and short enough
// that a structural one is escalated inside 90 s.

// The idle verdict must hold this many consecutive passes before the attempt ends.

// The tick's period; `unref`'d, so it never holds the process open.

// Queue/job ids are Crockford-base32; this only keeps a corrupt name from aiming a read outside
// `<root>/jobs/`.

// The rename that tells the fixer a request was already closed by another pass of the same attempt.


// How many `git merge-base --is-ancestor` calls one pass may make while closing the requests
// the fence has moved past. A bound, not a target: the next pass takes the next twenty.


// The rule line the brief prints VERBATIM. A fix session running
// `npm ci` in a fresh worktree whose `node_modules` were symlinks into the main checkout can empty
// the main checkout through those links.


// VERBATIM: the verdict protocol every fixer brief carries. Kept as
// data so the wording has exactly one home and a test can assert every step is present.
S.RED_FIXER_PROTOCOL = Object.freeze([
  'Verdict protocol, in this order:',
  '1. Run each named unit as a single on current `main`. Green → `land fix-request close <id> --reason already_green`.',
  '2. Reproduces and the culprit is isolated and recent → `git revert` the culprit and land it. Isolated means the culprit commit is the only first-parent commit since the verifier base that touched any file the failing unit names. Recent means no later first-parent commit on `main` touched a file the culprit touched. Both are checked with `git log --first-parent --name-only`; no time constant.',
  '3. Reproduces otherwise → fix forward, including code owned by another program or oss-routed files (reason: fix in place).',
  '4. Intermittent → `bash tools/deflake.sh <file> 10` and a `quarantine.json` entry in its OWN commit, owner `land-verifier`, 7-day expiry.',
  '5. Submit with `land submit --priority urgent --reason "red-fixer <id>"`. When the job lands, close every request it fixed with `--reason fixed|reverted|quarantined`.',
]);

// The brief rides ONE launch argv entry (Linux MAX_ARG_STRLEN is 128 KiB), so its size is bounded by
// construction: full detail for the newest CLUSTER_DETAIL_MAX requests while the detail stays under
// BRIEF_DETAIL_BUDGET bytes, an id + file pointer for the rest, and at most UNIT_CASES_MAX case names
// per unit. An unbounded cluster would fail every spawn.


S.BRIEF_DETAIL_BUDGET = 64 * 1024;

// A rendered evidence/advisory value is bounded: the brief rides the launch argv, and a
// request naming 15 identities carries a long evidence object — the point is to NAME it, not to paste it.


// The ONE notifier
// object `createFixSessionTick` delivers through. `codeRed`/`conflict`/`escalated` are `parts/01-code-red.js`'s
// own factory, spread unchanged; `overdue` is the quarantine deadline's delivery on that same
// phone+desktop seam, with its own id (`landing_quarantine_overdue`), so a missed fix deadline can
// never overwrite, or be deduped against, a code-red or a gave-up push. ADDITIVE: every caller that only
// uses the three older methods (`lib/api/fleet.js`, `lib/program/conflict-escalate.js#conflict`) is
// unaffected, and a test that injects a notifier without `overdue` still gets the escalation through
// `escalated` — the tick never drops one for a missing method.
function createOwnerNotifier(deps = {}) {
  return { ...codeRed.createCodeRedNotifier(deps), ...S.createQuarantineOverdueNotifier(deps) };
}


// `is-ancestor A B`
// is a PURE function of two commit ids, so its answer for two FULL ids is kept for the life of the
// process and never re-asked. This is the behaviour half of the rule: the fence only moves forward, so an
// open request whose verifierTip is NOT an ancestor of the validated tip is re-probed on every 30 s pass
// — up to AUTO_CLOSE_MAX forks of a multi-GB main thread per pass, forever, for the same two ids.
//
// Non-hex refs are never cached: a branch name or a short id can be rewritten or resolve differently in
// another repository, and this module is handed a repoRoot per tick. The Map is insertion-ordered and a
// hit is re-inserted at the tail, so it is an LRU with a hard bound of ANCESTRY_MEMO_MAX entries.


S._ancestryMemo = new Map();

S.__module.exports = {
  DEFAULT_AGENT,
  DEFAULT_INTERVAL_MS,
  BASE_REF,
  AUTO_CLOSE_MAX,
  fixTickArmable: pisAncestor.fixTickArmable,
  // the landing-writer role set and its predicate — the ONE home `lib/api/fleet.js` and
  // `lib/fleet-origin-follower.js` share, so the writer gate has exactly one spelling of "primary/
  // installed (or `unknown` with CTM_LANDING_WRITER=1)".
  LANDING_WRITER_ROLES: pisAncestor.LANDING_WRITER_ROLES,
  isLandingWriterRole: pisAncestor.isLandingWriterRole,
  // The mirror half of the integrator gate — close this root's open
  // fix requests `not_integrator:<id>` once, at arm time.
  closeMirrorRequests: pisAncestor.closeMirrorRequests,
  CLUSTER_DETAIL_MAX,
  UNIT_CASES_MAX,
  BRIEF_DETAIL_BUDGET: S.BRIEF_DETAIL_BUDGET,
  FIXER_MAX_FAILED_ATTEMPTS,
  NODE_MODULES_RULE,
  RED_FIXER_PROTOCOL: S.RED_FIXER_PROTOCOL,
  redFixerEnabled: codeRed.redFixerEnabled,
  maxCallsPerAttempt: codeRed.maxCallsPerAttempt,
  maxSpawnsPerDay: codeRed.maxSpawnsPerDay,
  codeRedNotifyEnabled: codeRed.codeRedNotifyEnabled,
  codeRedSummary: codeRed.codeRedSummary,
  codeRedReason: codeRed.codeRedReason,
  codeRedNotifyIds: codeRed.codeRedNotifyIds,
  planFixer: codeRed.planFixer,
  // The over-cap spacing (ms) `planFixer` bounds the RATE of over-cap spawns with, and the
  // constant behind it — the tick passes `overCapSpacingMs()` as a fact, so the value has one home.
  overCapSpacingMs: codeRed.overCapSpacingMs,
  FIXER_OVER_CAP_SPACING_MS: codeRed.FIXER_OVER_CAP_SPACING_MS,
  // The BOUNDED re-arm's own bounds — the
  // `awaiting` claim's expiry, the ceiling on a request's growing re-arm backoff, and the cluster size cap.
  // Each is read by `planFixer` as its own flag default (`S.intFlag`), so a caller/host may override it.
  awaitingMaxMs: codeRed.awaitingMaxMs,
  FIXER_AWAITING_MAX_MS: codeRed.FIXER_AWAITING_MAX_MS,
  rearmMaxBackoffMs: codeRed.rearmMaxBackoffMs,
  FIXER_REARM_MAX_BACKOFF_MS: codeRed.FIXER_REARM_MAX_BACKOFF_MS,
  maxCluster: codeRed.maxCluster,
  FIXER_MAX_CLUSTER: codeRed.FIXER_MAX_CLUSTER,
  // The three pure readers the bounded re-arm is built from, exported so their own table tests need
  // no fs, no clock and no tick.
  awaitingUnexpired: codeRed.awaitingUnexpired,
  rearmWait: codeRed.rearmWait,
  rearmElapsed: codeRed.rearmElapsed,
  // The TRANSIENT vs PERMANENT
  // spawn-failure rule — the ONE classifier, the growing capped retry backoff built on it, and the
  // verdict `planFixer` reads. `parts/03-transient-spawn.js` owns them; they surface here so a test (and
  // the tick) reach them through the split entry like every other pure reader of this module family.
  isTransientSpawnError: codeRed.isTransientSpawnError,
  transientBackoffMs: codeRed.transientBackoffMs,
  spawnFailureVerdict: codeRed.spawnFailureVerdict,
  nextSpawnFailure: codeRed.nextSpawnFailure,
  FIXER_TRANSIENT_MAX_FAILURES: codeRed.FIXER_TRANSIENT_MAX_FAILURES,
  FIXER_TRANSIENT_BACKOFF_BASE_MS: codeRed.FIXER_TRANSIENT_BACKOFF_BASE_MS,
  FIXER_TRANSIENT_BACKOFF_MAX_MS: codeRed.FIXER_TRANSIENT_BACKOFF_MAX_MS,
  escalationReasonOf: codeRed.escalationReasonOf,
  // The newest attempt-START instant over every request (`null` when none) — the fact behind
  // `msSinceLastSpawn`, exported the same way `spawnsTodayOf` is.
  lastSpawnAtOf: pisAncestor.lastSpawnAtOf,
  spawnsTodayOf: pisAncestor.spawnsTodayOf,
  attemptForCluster: pisAncestor.attemptForCluster,
  awaitingVerdict: codeRed.awaitingVerdict, // The "waiting for a verdict" predicate the tick's cluster rule reads
  clusterBriefFor: codeRed.clusterBriefFor,
  fixerTitleFor: codeRed.fixerTitleFor,
  fixerWorkLabel: codeRed.fixerWorkLabel,
  nodeModulesLinks: pisAncestor.nodeModulesLinks,
  readValidatedTip: pisAncestor.readValidatedTip,
  // The fence state read ONCE per tick — `{validated, lastVerdict}` — of which `lastVerdict`
  // is the red fact the cap's defer path reads (`fenceRed = lastVerdict === 'FAIL'`).
  readFenceFacts: pisAncestor.readFenceFacts,
  // `createCodeRedNotifier` now returns the tick's whole notifier surface — the three older
  // methods exactly as `parts/01-code-red.js` builds them, plus `overdue`. The export NAME is unchanged,
  // so `lib/api/fleet.js` and `lib/program/conflict-escalate.js` need no edit.
  createCodeRedNotifier: createOwnerNotifier,
  // The owner-facing line of a landing escalation, pure and exported for its own test.
  conflictEscalationSummary: codeRed.conflictEscalationSummary,
  createFixSessionTick: pisAncestor.createFixSessionTick,
  // The full-id ancestry memo and its two test hooks (bound + reset).
  isAncestorMemo: pisAncestor.isAncestorMemo,
  ANCESTRY_MEMO_MAX,
  _resetAncestryMemoForTests: pisAncestor._resetAncestryMemoForTests,
  _ancestryMemoSizeForTests: pisAncestor._ancestryMemoSizeForTests,
};