'use strict';

// The conflict resolver: decide a conflict hold WITHOUT a session of its own.
//
// THE PROBLEM. The only automatic conflict action in this repo is
// `train.matchingRegenerateEntries`, which returns `null` the moment ONE conflicting path is unowned —
// and the incident's conflicting path WAS unowned, so nothing happened: the job sat on a `conflict`
// hold until the 24 h park, silently. The rule is to fix it in place rather than ask around, and the
// machine for that already exists — lib/landing-fix-sessions.js already spawns a bounded session,
// retries with a ceiling and notifies on code-red. It simply had no conflict input.
//
// THE THREE DECIDABLE CLASSES (the verdict's signature is the contract):
//
//   Retry the merge against the tip the job was imported as. Resolve it ONLY if it merges
//         cleanly — and a resolved commit lands through the EXISTING validator as `kind:"resolve"`
//         (`lib/landing/resolve-cli.js#submitResolve`, the very record builder a hand-made resolve
//         uses), so the gate treats a queue-made resolve exactly like a human one. No session.
//   Every conflicting path owned by a `landing.regenerate[]` entry → the EXISTING
//         `train.regenerateTrain` path. This module does NOT invent a second coverage rule: it calls
//         `train.matchingRegenerateEntries`, the same function the runner calls, so the precheck and
//         this resolve cannot disagree. (`landing.refresh[]` is read through the same
//         `submit.pathCoverage` rule the submit precheck uses — see `decidableEntries` below.)
//   Otherwise EXACTLY ONE `conflict` fix request. `fix-request.js#writeFixRequest` is idempotent
//         per `(kind, units)`, so a second attempt returns the SAME request rather than a second one;
//         the existing planner (`lib/landing-fix-sessions.js#planFixer`) picks it up with no change.
//   And the whole thing is BOUNDED: `LAND_CONFLICT_FIX_ATTEMPTS` (default 2) failed fix attempts,
//         or `LAND_CONFLICT_ESCALATE_MS` (default 2 h) of ATTEMPTS on the hold — the bound clocks from
//         the hold's write-once `firstAttemptAt`, never from its age
//         (a hold that has never been attempted is always attempted, however old it is) —
//         ESCALATES instead of re-attempting silently.
//
// Anti-goal: rule-based and bounded — never a general conflict resolver, never an LLM, and
// `git rerere` is not the gate.
//
// ISOLATION: `attemptConflictResolve` NEVER throws. A git failure, an unreadable config or a
// refused submission comes back as one of the four verdicts and it is the caller's to record; the rest
// of the queue keeps landing.

const path = require('node:path');

const { revParseOrNull, mergeTree, commitTree, commonDir } = require('./git');
const train = require('./train');
const fixRequest = require('./fix-request');
// THE HOLD IS WHAT STARTS THE RESOLUTION: the paths come from the hold's own reader, in the module that
// writes the hold (lib/landing/queue-holds.js#heldConflictOf) — one rule, so the writer and this resolver
// cannot drift. (That module requires nothing from here, so the edge is acyclic; `./resolve-cli` and
// `./submit` below stay LAZY for the same reason.)
const { heldConflictOf } = require('./queue-holds');
const flags = require('../env-flags');

// The two numeric knobs, read PER CALL — the same pattern `conflictParkMs`
// (lib/program/attention-sweeps.js) established for this family, so an operator can retune a box
// without a restart. They are `LAND_*`, not `CTM_*`, so `tools/flag-lint.js` does not own them (its
// prefixes are CTM/MEMDA); the two CTM_* switches are read through lib/env-flags.js#boolFlag alone.
const DEFAULT_ESCALATE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_FIX_ATTEMPTS = 2;

/** A finite non-negative integer wins; anything else (blank, unparseable, negative) falls back. */
function readKnob(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value;
}

/** How long the ATTEMPTS on a conflict hold may run before the job ESCALATES instead (default 2 h).
 *  The clock is the hold's write-once `firstAttemptAt` (`resolveHeldConflict`, not this module),
 *  so a hold that has never been attempted is attempted first and escalates only after that long. */
function conflictEscalateMs() {
  return readKnob(process.env.LAND_CONFLICT_ESCALATE_MS, DEFAULT_ESCALATE_MS);
}

/** How many FAILED fix attempts the `conflict` request may accumulate (default 2). */
function conflictFixAttempts() {
  return readKnob(process.env.LAND_CONFLICT_FIX_ATTEMPTS, DEFAULT_FIX_ATTEMPTS);
}

/** `CTM_LANDING_CONFLICT_RESOLVE=0` ⇒ exactly today's hold. Read through env-flags.js only. */
function conflictResolveEnabled() {
  return flags.landingConflictResolveEnabled();
}

/** Whether the pass may open the `conflict` fix request (the escalation still happens). */
function conflictFixEnabled() {
  return flags.landingConflictFixEnabled();
}

// --- THE OUTCOME OF EVERY
// ATTEMPT.
//
// THE PROBLEM. Conflict holds cost 29.9 job-hours in a recent window, and the resolver
// (default ON) attempted 12 of them — but `job.conflictAttempt = { at, tip }` carries no outcome:
// 7 of those jobs ended canceled, 2 failed, 1 landed and 2 are still queued, and nothing on the
// record says WHY — so no fix for the sink can rest on evidence.
//
// THE RULE. Every exit path of a resolve pass writes `job.conflictAttempt.outcome` — one of
// `CONFLICT_OUTCOMES` — plus `outcomeAt` (ISO), and appends ONE metric row
// `{ contract: 2, event: 'conflict_attempt', jobId, outcome, seconds }`, `seconds` measured from the
// attempt's own write-once `at` to `outcomeAt`. This is INSTRUMENTATION: the verdict is computed
// exactly as before and this only records it (recording is isolated — it never throws out of the pass,
// and a root it cannot read writes nothing at all).
const CONFLICT_OUTCOMES = Object.freeze(['resolved_retip', 'fix_request', 'escalated', 'undecidable', 'canceled']);
// The event row's contract is the metrics-schema EVENT version (`queue.appendMetric`'s `refused`/`batch`
// rows), not the state contract — the same convention `lib/landing/forward.js` records.
const CONFLICT_METRIC_CONTRACT = 2;
const CONFLICT_METRIC_EVENT = 'conflict_attempt';

/** The attempt record a job carries (`conflictAttempt`, `{ at, tip, ... }`), or `null`. Read-only; the
 *  hold's own reader (`queue-holds/parts/01-queue-owned.js#conflictFirstAttempt`) reads the same field. */
function conflictAttemptOf(job) {
  return job && job.conflictAttempt && typeof job.conflictAttempt === 'object' && !Array.isArray(job.conflictAttempt)
    ? job.conflictAttempt
    : null;
}

/**
 * The OUTCOME a resolver verdict maps to — the one place that mapping lives, so the record and
 * the metric row can never disagree. A null/unknown verdict is `'undecidable'` (the resolver could not
 * decide), never a silent skip.
 *
 * `'escalated'` is the resolver's OWN escalate verdict — the caller
 * (`lib/program/conflict-escalate.js#resolveHeldConflict`) delivers every one of those to a human
 * (`action: 'escalate'`). The single exception is its `resolve_error:*` arm, which that caller
 * deliberately does NOT deliver (`action: 'none'`, `why: 'attempt_failed'`): the attempt never reached a
 * decision, so it records `'undecidable'`.
 *
 * @param {{ok?: boolean, kind?: string, why?: string}|null} verdict
 * @returns {'resolved_retip'|'fix_request'|'escalated'|'undecidable'}
 */
function conflictOutcomeForVerdict(verdict) {
  if (!verdict || typeof verdict !== 'object') return 'undecidable';
  if (verdict.ok === true) return 'resolved_retip';
  if (verdict.kind === 'fixer') return 'fix_request';
  if (verdict.kind === 'escalate') {
    return typeof verdict.why === 'string' && verdict.why.startsWith('resolve_error:') ? 'undecidable' : 'escalated';
  }
  return 'undecidable';
}

/**
 * Write an attempt's `outcome`/`outcomeAt` onto the job record and append the ONE
 * `conflict_attempt` metric row. BEST-EFFORT BY CONSTRUCTION (the `holdJobAsync`/`stampFirstAttempt`
 * contract): an unwritable job file or a failed metrics append is telemetry lost, never a throw out of
 * the pass — the verdict it records is already computed.
 *
 * The job's EXISTING `conflictAttempt` fields are kept (`at`, `tip`): only `outcome`/`outcomeAt` are
 * added, so the write-once attempt clock the escalation bound runs on is never disturbed. A job with no
 * record on disk (a unit test's synthetic job, a root this pass cannot read) is left alone — there is
 * nothing to annotate, and the metric claims nothing that was not observed.
 *
 * @param {string|null} root the landing root (the dir holding `jobs/` and `metrics/`)
 * @param {object} job the job record the pass ran against
 * @param {'resolved_retip'|'fix_request'|'escalated'|'undecidable'|'canceled'} outcome
 * @param {object} [deps] optional seams (`readJob`/`writeJob`/`appendMetric`/`nowIso`) — production
 *   passes none and reaches the queue's own writers
 * @returns {object|null} the written record, or `null` when nothing was written
 */
function recordConflictOutcome(root, job, outcome, deps = {}) {
  if (!root || !job || job.id === undefined || job.id === null) return null;
  if (!CONFLICT_OUTCOMES.includes(outcome)) return null;
  try {
    // Lazy, exactly like `defaultSubmit`: `./queue` loads `./queue-holds`, so a top-level edge from
    // here would be the load-order cycle this module's header warns about.
    const queue = require('./queue');
    const readJob = typeof deps.readJob === 'function' ? deps.readJob : queue.readJob;
    const writeJob = typeof deps.writeJob === 'function' ? deps.writeJob : queue.writeJob;
    const appendMetric = typeof deps.appendMetric === 'function' ? deps.appendMetric : queue.appendMetric;
    const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso : () => new Date().toISOString();
    const current = readJob(root, job.id);
    if (!current) return null;
    const prior = conflictAttemptOf(current) || conflictAttemptOf(job) || null;
    const attemptAt = prior && typeof prior.at === 'string' && prior.at ? prior.at : null;
    const outcomeAt = nowIso();
    const startedMs = attemptAt === null ? NaN : Date.parse(attemptAt);
    const endedMs = Date.parse(outcomeAt);
    const seconds = Number.isFinite(startedMs) && Number.isFinite(endedMs)
      ? Number(((endedMs - startedMs) / 1000).toFixed(3))
      : null;
    const next = {
      ...current,
      conflictAttempt: {
        ...(prior || {}),
        // A pass that meets a job with no attempt record at all (a stamp that never landed) still
        // records an outcome; it just has no `at` to measure from, so the tip is carried and
        // `seconds` is null rather than a fabricated zero.
        ...(attemptAt === null ? { tip: current.tip === undefined ? null : current.tip } : {}),
        outcome,
        outcomeAt,
      },
    };
    // Lead review: the pass runs after async git work, OUTSIDE `.mutex`, so the production write is
    // `queue.updateJob` -- it re-reads the job and merges ONLY `conflictAttempt` under the lock, and can
    // never overwrite a hold/release another writer made meanwhile. An injected `writeJob` is a test seam.
    if (typeof deps.writeJob === 'function') writeJob(root, next);
    else if (!queue.updateJob(root, current.id, { conflictAttempt: next.conflictAttempt })) return null;
    appendMetric(root, {
      contract: CONFLICT_METRIC_CONTRACT,
      event: CONFLICT_METRIC_EVENT,
      jobId: String(current.id),
      outcome,
      seconds,
      at: outcomeAt,
    });
    return next;
  } catch (error) {
    // expected: recording an attempt is telemetry, so an unwritable job file or a
    // failed metrics append must never throw out of a resolve pass (the verdict is already computed).
    void error;
    return null;
  }
}

/**
 * The paths a conflict hold is ABOUT, read one way. A hold writes `paths` (the
 * conflict-verdict sweep does), the job may carry the submit-time
 * `conflictPaths`, and a preview may be the only record left — first non-empty wins, and every reader
 * (this module, the parked-conflict notice) reads the same list.
 * @param {object} job a landing job record
 * @returns {string[]}
 */
function conflictPathsOf(job) {
  // The LIVE HOLD first, through the writer's own reader (queue-holds.js#heldConflictOf) — a job the
  // sweep is driving off its hold is the case this module exists for. The two fallbacks below cover the
  // job that got here another way: a submit-time `conflictPaths`, or a `conflictPreview` written by
  // a preview pass that ran before any hold existed.
  const held = heldConflictOf(job);
  if (held && held.paths.length) return held.paths;
  const preview = job && job.conflictPreview && typeof job.conflictPreview === 'object' ? job.conflictPreview : null;
  const own = job && Array.isArray(job.conflictPaths) ? job.conflictPaths : null;
  const list = own && own.length ? own
    : preview && Array.isArray(preview.paths) && preview.paths.length ? preview.paths
      : [];
  return list.map(String);
}

/** The `conflict` fix request this hold already owns, or `null`. IDENTITY, not a scan of kinds.
 *  ASYNC: `readFixRequests` is (CTM's main thread reads the request directory asynchronously). */
async function conflictFixRequestFor(root, paths) {
  if (!root) return null;
  const id = fixRequest.requestId('conflict', paths);
  const requests = await fixRequest.readFixRequests(root);
  const found = (Array.isArray(requests) ? requests : []).find((request) => request && request.id === id);
  return found || null;
}

/**
 * The real merge attempt, over the git layer this module already requires: is the job's tip
 * mergeable with the CURRENT target tip, cleanly? `git.mergeTree` is the runner's own oracle and
 * writes no commit object, so an unclean attempt leaves nothing behind; the commit is created ONLY on
 * the clean path, with parents `[tip, targetTip]` — the two sides that were merged.
 * @returns {{ok: true, commit: string}|{ok: false, conflicts: string[], reason?: string}}
 */
function defaultTryMerge({ cwd, tip, target }) {
  const targetTip = revParseOrNull(cwd, `refs/heads/${target}`) || revParseOrNull(cwd, target);
  if (!targetTip) return { ok: false, conflicts: [], reason: 'no_target_tip' };
  const merged = mergeTree(cwd, tip, targetTip);
  if (merged.conflicts.length) return { ok: false, conflicts: merged.conflicts };
  const commit = commitTree(cwd, merged.tree, [tip, targetTip], `conflict resolve: merge ${target} into ${tip.slice(0, 12)}`);
  if (!commit) return { ok: false, conflicts: [], reason: 'no_commit' };
  return { ok: true, commit };
}

/** The real regeneration: the EXISTING `regenerateTrain`, in its own task worktree, removed after. */
async function defaultRegenerate({ cwd, common, job, base, conflicts, entries }) {
  const dir = path.join(train.trainsRoot(cwd, common).dir, `land-conflict-${job.id}`);
  try {
    const built = await train.regenerateTrain({ cwd, dir, job, base, conflicts, entries });
    return { commit: built.train, tree: built.tree };
  } finally {
    train.removeTrainWorktree(cwd, dir);
  }
}

/** The ONE submission — the existing validator's record builder, never a second path. */
function defaultSubmit(ctx, job, options) {
  // Required lazily: resolve-cli.js requires ./queue, and ./queue loads ./queue-holds, so a top-level
  // edge from here would be a load-order cycle the moment another landing module requires this one.
  // (`lint/dependency-baseline.json` pins `cycles: 0`.)
  const resolveCli = require('./resolve-cli');
  return resolveCli.submitResolve(ctx, job, options);
}

/** `submit.pathCoverage` — the submit precheck's own "can the queue resolve this alone" rule. */
function defaultPathCoverage(config, conflicts) {
  // Lazily required: ./submit pulls in ./queue, which this module must not load at import time
  // (lib/program/attention-sweeps.js requires this module on CTM's own start path).
  const { pathCoverage } = require('./submit');
  return pathCoverage(config, conflicts);
}

/** The landing config that decides the regeneration rule (`landing.regenerate[]` / `landing.refresh[]`). */
// The validated landing
// config, memoized per KEY -- the caller passes `<cwd>\0<targetTip>` -- capped at 16 entries, evicting the
// OLDEST INSERTION. Rationale: one stuck conflict hold re-validated the config on every
// sweep pass (`loadLandingConfig` → `git ls-files` per glob + `git check-ignore`, all synchronous),
// which dominated the pass, with nothing changed between passes. Validation now runs ONCE per
// (worktree, target tip); a new target tip re-validates. A THROW is NEVER memoized -- today's catch
// return stands, so a transient read failure is retried on the next pass.
const _configMemo = new Map();
const CONFIG_MEMO_MAX = 16;

/** Test hook: forget every memoized config. */
function _resetConfigMemo() {
  _configMemo.clear();
}

function defaultConfig(cwd, deps = {}) {
  if (deps.config && typeof deps.config === 'object') return deps.config;
  // Only a caller that names a key AND supplies its own loader is excluded: `deps.loadConfig` is the
  // caller's own read (tests inject a counting loader through it), so it is never memoized by key.
  const configKey = typeof deps.configKey === 'string' && deps.configKey ? deps.configKey : null;
  const memoizable = configKey !== null && typeof deps.loadConfig !== 'function';
  if (memoizable && _configMemo.has(configKey)) return _configMemo.get(configKey);
  try {
    let config;
    if (typeof deps.loadConfig === 'function') {
      config = deps.loadConfig(cwd);
    } else {
      // Required lazily for the same reason as `defaultSubmit`: ./config is a leaf, but nothing here needs
      // it until a resolve is actually attempted.
      const { loadLandingConfig } = require('./config');
      config = loadLandingConfig(cwd);
    }
    if (memoizable) {
      if (_configMemo.size >= CONFIG_MEMO_MAX) _configMemo.delete(_configMemo.keys().next().value);
      _configMemo.set(configKey, config);
    }
    return config;
  } catch (error) {
    // expected: a repo with no readable `landing` config — or a job whose `repo` is not a git
    // repository at all — OWNS no conflicting path. The regeneration rule therefore finds nothing decidable and
    // writes the one `conflict` request, which is the honest answer: an empty policy is not an
    // attempt that failed, and it must not become an escalation alarm on a hold seconds old.
    return { regenerate: [], refresh: [] };
  }
}

/**
 * THE contract. Attempt to resolve a conflict-held job, with no session of its own.
 *
 * This is the INNER pass — it decides, and nothing else. `attemptConflictResolve` below wraps it
 * to record the verdict as the attempt's outcome; every `return` here is one of the exit paths
 * that gets recorded.
 *
 * @param {{root?: string, cwd?: string, common?: string, top?: string}} ctx
 * @param {object} job the held job record
 * @param {{target?: string, deps?: object}} options
 * @returns {Promise<{ok: true, kind: 'merge', commit: string}
 *   | {ok: true, kind: 'regenerate', entries: object[]}
 *   | {ok: false, kind: 'fixer', request: object}
 *   | {ok: false, kind: 'escalate', why: string}>}
 */
async function attemptConflictResolvePass(ctx = {}, job = {}, { target = 'main', deps = {} } = {}) {
  const root = ctx.root || deps.root || null;
  const cwd = ctx.cwd || deps.cwd || null;
  const paths = conflictPathsOf(job);
  try {
    // --- first: the bound is a verdict, not something to re-attempt around -------------------
    const attempts = typeof deps.failedAttempts === 'function'
      ? await deps.failedAttempts(root, paths) || 0
      : fixRequest.failedAttempts(await conflictFixRequestFor(root, paths));
    if (attempts >= conflictFixAttempts()) return { ok: false, kind: 'escalate', why: 'fix_attempts_exhausted' };

    const config = defaultConfig(cwd, deps);
    const base = job.base || job.tip || null;
    const branch = job.branch || target;

    // --- The clean merge --------------------------------------------------------------------
    const tried = await (typeof deps.tryMerge === 'function' ? deps.tryMerge : defaultTryMerge)({
      cwd,
      tip: job.tip,
      base,
      paths,
      target,
      job,
    });
    if (tried && tried.ok === true && tried.commit) {
      const submit = typeof deps.submit === 'function' ? deps.submit : defaultSubmit;
      const submitted = await submit(
        { cwd, root, common: ctx.common || deps.common || (cwd ? commonDir(cwd) : null), top: ctx.top || deps.top || null },
        job,
        { branch, tip: tried.commit, worktree: cwd, config, gateLane: 'fast' },
      );
      if (!submitted) return { ok: false, kind: 'escalate', why: 'resolve_not_submitted' };
      return { ok: true, kind: 'merge', commit: tried.commit };
    }

    // --- The decidable class — every conflicting path owned (one coverage rule, reused) -----
    //
    // The rule is `submit.pathCoverage` — the SAME function the submit-time precheck uses to decide
    // whether the queue can resolve a conflict without a human — so this module does not own a second,
    // drifting notion of "owned". The entries handed to the generator are the runner's own matches:
    // `train.matchingRegenerateEntries` (regenerate[] only; the one automatic conflict action the repo
    // already had) and `train.matchingRefreshEntries` for a refresh[]-only config (a refresh entry runs
    // on every train, so it owns whatever the train touches).
    const conflicts = paths.length ? paths : (tried && tried.conflicts) || [];
    const coverage = (typeof deps.pathCoverage === 'function' ? deps.pathCoverage : defaultPathCoverage)(config, conflicts);
    let entries = null;
    if (conflicts.length && coverage.uncovered.length === 0) {
      entries = train.matchingRegenerateEntries(config, conflicts);
      if (!Array.isArray(entries) || !entries.length) entries = train.matchingRefreshEntries(config);
    }
    if (Array.isArray(entries) && entries.length) {
      const conflictsForRegen = conflicts;
      const regenerate = typeof deps.regenerate === 'function' ? deps.regenerate : defaultRegenerate;
      const built = await regenerate({
        cwd,
        common: ctx.common || deps.common || (cwd ? commonDir(cwd) : null),
        job,
        base,
        conflicts: conflictsForRegen,
        entries,
        config,
      });
      if (!built || !built.commit) return { ok: false, kind: 'escalate', why: 'regenerate_produced_no_commit' };
      const submit = typeof deps.submit === 'function' ? deps.submit : defaultSubmit;
      const submitted = await submit(
        { cwd, root, common: ctx.common || deps.common || (cwd ? commonDir(cwd) : null), top: ctx.top || deps.top || null },
        job,
        { branch, tip: built.commit, worktree: cwd, config, gateLane: 'fast' },
      );
      if (!submitted) return { ok: false, kind: 'escalate', why: 'resolve_not_submitted' };
      return { ok: true, kind: 'regenerate', entries };
    }

    // --- Exactly one `conflict` fix request -------------------------------------------------
    //
    // The request NAMES its units — a request is what the fixer is told to work ON — so a hold with no readable
    // paths (a job file that vanished under the pass, a record written before `paths` existed) has
    // nothing to ask for: it escalates rather than writing an empty request nobody can act on.
    if (!paths.length) return { ok: false, kind: 'escalate', why: 'no_conflict_paths' };
    if (!conflictFixEnabled()) return { ok: false, kind: 'escalate', why: 'fix_disabled' };
    const write = typeof deps.writeFixRequest === 'function' ? deps.writeFixRequest : fixRequest.writeFixRequest;
    const request = write(root, {
      kind: 'conflict',
      units: paths,
      evidence: {
        jobId: job.id || null,
        branch: job.branch || null,
        target,
        base,
        tip: job.tip || null,
        conflicts: (tried && tried.conflicts) || paths,
      },
      culpritJobId: job.id || null,
      reason: 'landing:conflict',
    });
    return { ok: false, kind: 'fixer', request };
  } catch (error) {
    // expected: a resolver failure is a VERDICT for the caller, never a throw out of
    // the pass; the job is escalated (or left held) and every other job keeps landing.
    return { ok: false, kind: 'escalate', why: `resolve_error:${(error && (error.code || error.message)) || 'unknown'}` };
  }
}

/**
 * THE contract, plus the outcome record. Attempt to resolve a conflict-held job, with no
 * session of its own, and write the attempt's OUTCOME on EVERY exit path.
 *
 * The decision itself is `attemptConflictResolvePass` above, untouched: this wrapper only maps its
 * verdict to one of `CONFLICT_OUTCOMES`, records it on the job and appends the metric row, then
 * returns the verdict EXACTLY as the pass produced it. That is what makes this an instrumentation
 * change — nothing here decides whether a conflict is resolved, held or escalated.
 *
 * @param {{root?: string, cwd?: string, common?: string, top?: string}} ctx
 * @param {object} job the held job record
 * @param {{target?: string, deps?: object}} options
 * @returns {Promise<{ok: true, kind: 'merge', commit: string}
 *   | {ok: true, kind: 'regenerate', entries: object[]}
 *   | {ok: false, kind: 'fixer', request: object}
 *   | {ok: false, kind: 'escalate', why: string}>}
 */
async function attemptConflictResolve(ctx = {}, job = {}, options = {}) {
  const deps = options && options.deps && typeof options.deps === 'object' ? options.deps : {};
  const verdict = await attemptConflictResolvePass(ctx, job, options);
  recordConflictOutcome(ctx.root || deps.root || null, job, conflictOutcomeForVerdict(verdict), deps);
  return verdict;
}

/** The paths a resolve attempt was about, for the caller's own record. */
module.exports = {
  attemptConflictResolve,
  conflictPathsOf,
  conflictFixRequestFor,
  conflictEscalateMs,
  conflictFixAttempts,
  conflictResolveEnabled,
  conflictFixEnabled,
  _resetConfigMemo,
  // The outcome record and its metric row.
  recordConflictOutcome,
  conflictOutcomeForVerdict,
  conflictAttemptOf,
  CONFLICT_OUTCOMES,
  CONFLICT_METRIC_CONTRACT,
  CONFLICT_METRIC_EVENT,
  CONFIG_MEMO_MAX,
  DEFAULT_ESCALATE_MS,
  DEFAULT_FIX_ATTEMPTS,
};
