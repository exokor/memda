'use strict';
// The TIP RERUN before a `new_failure` or `load_attributed` hold.
//
// The post-merge verifier (`merge-first.js#runVerifier`) gates the target's newest tip and classifies the
// FAIL's identities against the validated base V (`classifiedNewIdentities` — a rerun at V). Anything V
// does not reproduce is "introduced", and `fence.js#fenceDecision`/`fenceHoldReason` then HOLD the origin
// fence with reason `new_failure`. One-off flakes therefore hold the fence for hours — a suite that passes
// on several bases still holds the fence, and the target can fall many commits behind the origin while the
// origin stands still.
//
// So the hold gets the SAME second chance the gate's own runners already give a file
// (`CTM_TEST_RERUN_FAILED_ONCE`): each identity of the RERUN SET (`tipReplaySet`, below — every
// re-runnable identity of the FAIL the base did not prove red at V) is re-run ONCE, in isolation, ON THE
// TIP the gate just failed (`due.tip`) — never on V, which is where the base classification already ran it. The
// mechanism is not invented here: `train.rerunOnBase` and `triage.rerunLintsInWorktree` are the very calls
// `triage.triageFailures` makes, rooted at the tip instead of the base, and the verdict rule is the same
// question read the other way ("does this tree still reproduce the identity?").
//
// `load_attributed` holds: the reason whose whole meaning is "these failures were caused by
// MACHINE LOAD, not by the code" — the ONE reason most worth an isolated replay — is now answered with
// EXACTLY the `new_failure` semantics. Its fence code is `hold_load` (`fence-decision.js#fenceDecision`
// pairs the reason with it), so the applicability rule matches each reason to its own code; nothing else
// about the replay, the verdict or the flake row differs. A load hold whose identities still fail alone
// keeps holding.
//
// Three outcomes, and no fourth:
//   * every identity OF THE RUN accounts for itself and every identity of the RERUN SET PASSES alone ->
//     it is a FLAKE. One flake event per identity is appended to the one machine-level store the runners
//     write (`tools/flaky-ledger-lib.js#appendFlakeEvents`, source `verifier-tip-rerun`), and the fence
//     ADVANCES onto the tip the gate saw, exactly as `advance_no_new` does (`advanceValidated` +
//     `afterValidated`).
//   * any identity FAILS again              -> the hold stands (`new_failure`), with the rerun's results
//     on the run's row.
//   * the rerun could not reach a verdict   -> the hold stands. Never advance on missing evidence.
//
// THE ACCOUNTING RULE, and it is the one the first bullet now
// reads: the fence may advance only when every identity in the FAIL is accounted for. Each one must be
// replayed and pass, be quarantined with evidence, or be proven pre-existing against V. Anything else
// keeps the hold. No admission brake is added, and landings keep flowing while the fence holds.
//
// The RERUN SET IS THE ACCOUNTING SET. It used to be narrow on purpose
// (`classifiedNewIdentities`'s `newFailing`, or the run's load-attributed subset) while the FAIL's own
// identity list was NOT — and that mismatch was a fence-stall: `advance` requires every identity in
// the run's list to account for itself (`unaccountedIdentities` below), but a narrow replay set left the
// run's other rows never replayed, so they stayed `unaccounted` for ever and the fence held every time —
// e.g. it could hold for hours on identities (`test-substrate`, `create-memda-unit`, `root-selected`) that
// were green at V and never replayed at the tip. So the rerun
// set is now EXACTLY the set the accounting judges: `introduced` first (its order is the run's own), then
// every other identity of the run this module can replay and the base did NOT prove red at V — deduped by
// `accountKey`, a `phase` identity never added (it names no command and no file). `tipReplaySet` below
// holds the rule; `LAND_VERIFIER_TIP_RERUN_MAX` caps its size (beyond the cap the rerun falls back to
// `introduced` alone — the old behaviour — and the hold stands with its `unaccounted` list, the
// conservative path).
//
// The accounting rule exists because a run can name a `phase\0oss-isolation-lint` row and a
// `lint\0oss-isolation-lint\0<file>` row the classified set does not carry, so one green replay of the
// file cleared the fence while the ratchet still exited 1 on
// the tip the fence certified. Now those rows are replayed too, so `advance` requires every identity in the
// run's own list to ACCOUNT for itself (`unaccountedIdentities` below — three ways, and the fourth is
// allowed is skipped with its reason recorded there). A run that cannot account for one row keeps the
// hold it already had: same `hold`/`hold_load` fence code, same row, no admission brake, landings
// unaffected.
//
// Scope: a rerun happens when every identity the run named is either re-runnable in isolation, or a
// `phase` identity those re-runnable identities COVER. An identity of kind `phase` names no command and no
// directory, so it can never be re-run itself — but `tools/test-gate.sh:687` prints
// `[test-gate] failing: phase=<name> rc=<n>` for EVERY failing phase, and
// `failure-identity.js:126-128` turns that line into a `phase` identity, so a real verifier FAIL on a
// flaky test ALWAYS names `{test …/flaky.test.js, phase ctm-tests}`. With a rerunnable identity naming the
// same phase, that line is REDUNDANCY: the phase failed because the test the run already named failed, and
// re-running that test answers the question. An UNCOVERED phase identity — one whose phase no test or lint
// identity in the same run names, e.g. a phase that died before printing a row — is different evidence
// entirely: nothing here can re-run it, so the run holds as today rather than advancing on a measurement
// nobody made.
//
// A `test` identity whose PHASE ran the file through a harness this runner cannot reproduce is refused
// too (`foreignHarnessPhase`, below): the phase — `export-layout`, the render phases — decided HOW the
// file was run, and replaying it here would answer a different question than the phase did (a green native
// replay clearing an exported tree's red). Refusing it is
// conservative: the identity simply drops out, and a run whose only identities are refused reruns
// nothing and holds as today.
//
// `LAND_VERIFIER_TIP_RERUN=0` restores today's behaviour byte for byte. Read per call (`!== '0'`), like
// every sibling `LAND_*` switch.

const path = require('path');

const train = require('./train');
const triage = require('./triage');
const failureIdentity = require('./failure-identity');
const { boolFlag, intFlag } = require('../env-flags');
// The ONE machine-level flake store (`<defaultCacheDir()>/flake-events.jsonl`, both projects, every
// worktree). Its writer is reused, never re-implemented — a second append path would be a second schema.
// It lives in the repository's bin/, which the public create-memda payload does not ship
// (runtime-closure-policy.json declares tools/flaky-ledger-lib optional-absent), so it is loaded on first
// use, inside the store write's own try: a missing writer becomes the row's `storeError`, never a load crash.
let flakyLedgerModule = null;
function flakyLedger() {
  if (!flakyLedgerModule) flakyLedgerModule = require('../../../../tools/flaky-ledger-lib');
  return flakyLedgerModule;
}

// The store row's `source` (the field `tools/test-render-lane.js` spells `render-lane-rerun`), so a reader
// can tell a verifier-tip flake from a runner's own rerun.
const FLAKE_SOURCE = 'verifier-tip-rerun';
// The flake store is shared by both projects; this row is CTM's landing runner's.
const FLAKE_PROJECT = 'ctm';
// The header the tip rerun appends its own output under, so one log still holds every run of this job.
const TIP_LINT_HEADER = '[triage] tip rerun on ';

// On in source (`!== '0'`), off only when the operator says so — read per call, never at load, so a
// long-lived runner and a test each see the environment their process was started with.
function tipRerunEnabled() {
  return boolFlag('LAND_VERIFIER_TIP_RERUN', true);
}

// The most identities ONE tip rerun will replay, read per call like every sibling `LAND_*` switch.
// Positive integer, default 24; absent/invalid (non-numeric, a float, `0`, negative) falls back to 24.
// The cap is the one brake that survives: above it `tipReplaySet` answers `capped: true` and the rerun
// falls back to `introduced` alone, so a run naming hundreds of identities cannot turn one verify into
// hours of serial replays — the fence simply keeps the hold it already had (conservative by construction,
// never an admission brake).
const TIP_RERUN_MAX_DEFAULT = 24;
function tipRerunMax() {
  const value = intFlag('LAND_VERIFIER_TIP_RERUN_MAX', TIP_RERUN_MAX_DEFAULT);
  return Number.isInteger(value) && value > 0 ? value : TIP_RERUN_MAX_DEFAULT;
}

// ── phases this module's own runner cannot replay ────────────────────────────────────────────────
//
// A `test` identity names a FILE, but the gate phase it was observed under decides HOW that file was
// run. This module replays a `test` identity through this repository's own runner for the file's
// project (`train.rerunOnBase`, in a worktree of THIS tree), which is faithful only for a phase that
// ran the file that same way. A phase whose command runs the file through a DIFFERENT harness would be
// re-measured as something else — and a green replay of it would clear a red the probe never actually
// reproduced. A `test\u0000export-layout\u0000<repo>/tests/<file>.test.js` row can have a
// native replay that is green while the exported tree's run is red; a probe would then clear it and the
// fence advance past a real red.
//
// The phases below are read off tools/test-gate.sh's own phase commands (grep the `run_phase` /
// `G0_ARGS+=` / `run_render_phase` lines), never invented:
//   * `export-layout` (tools/test-gate.sh:3651) exports the whole tree, `npm ci`s it apart and runs the
//     changed OSS-routed test files INSIDE the export (`packages/ctm/tests/…`) — the same
//     repo-relative path names a DIFFERENT tree AND a different layout;
//   * the render phases (`ctm-render-selected`, `ctm-render-smoke`, `ctm-render-smoke-image`,
//     `ctm-render-smoke-curated`, `ctm-render-edited`; tools/test-gate.sh:4191/4259/4269/4284/4338) run
//     Playwright specs, not the node test runner.
const FOREIGN_HARNESS_PHASES = Object.freeze(new Set(['export-layout']));
const FOREIGN_HARNESS_PHASE_PREFIXES = Object.freeze(['ctm-render-']);

// True when `phase` names a gate phase this module's runner cannot faithfully replay (see above). An
// EMPTY phase — a `test` identity minted with no enclosing gate phase, or a hand-written fixture — is
// not one of these: it is the ordinary pre-gate shape and stays re-runnable. Pure.
function foreignHarnessPhase(phase) {
  const name = String(phase === undefined || phase === null ? '' : phase);
  return FOREIGN_HARNESS_PHASES.has(name)
    || FOREIGN_HARNESS_PHASE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

// Can THIS identity be re-run alone? A `test` identity names the file `train.rerunOnBase` routes to its
// launcher — UNLESS its phase ran that file through a harness this module cannot reproduce (see
// `foreignHarnessPhase`: refusing it makes the probe set empty, so the caller answers `inconclusive` and
// the full gate decides, the designed conservative path). A `lint` identity names a command whose
// directory is `failure-identity.PHASE_PROJECT`'s (never the identity's own `project`, which is where the
// identity was OBSERVED, not where the command runs). A `phase` identity — the
// `[test-gate] failing: phase=<name>` line, or a lint under an unknown phase — names neither, so it is
// never re-runnable. Pure.
function rerunnable(identity) {
  if (!identity || typeof identity !== 'object') return false;
  if (identity.kind === 'test') return Boolean(identity.key) && !foreignHarnessPhase(identity.phase);
  if (identity.kind !== 'lint') return false;
  return failureIdentity.PHASE_PROJECT[identity.phase] !== undefined && Boolean(identity.key) && Boolean(identity.phase);
}

// Is this `phase` identity REDUNDANT — i.e. does the run's own identity set already carry a re-runnable
// identity that names the same phase? The gate's `failing: phase=<name>` line and the test/lint rows under
// that phase header are two spellings of one failure (see the module header). Pure.
function phaseCovered(identity, identities) {
  if (!identity || identity.kind !== 'phase') return false;
  const phase = String(identity.phase || '');
  if (!phase) return false; // a phase identity with no name covers nothing
  return identities.some((candidate) => rerunnable(candidate) && String(candidate.phase || '') === phase);
}

// Is a tip rerun DUE for this run? PURE + the flag: the decision is a HOLD for a reason this module
// answers — `new_failure` or `load_attributed`, each paired below with its own fence code — at least one
// identity was named (a classification that never reached a verdict is not "one identity"), and every
// identity the run NAMED is either re-runnable itself or a `phase` identity the re-runnable ones cover
// (`phaseCovered` — never re-run, never blocking). An UNCOVERED phase identity holds as today.
// `identities` are the run's own identity OBJECTS; `introduced` is the SEED of the replay set — the
// classified subset `classifiedNewIdentities` returned for `new_failure`, and the run's own load-attributed
// identities for `load_attributed` (merge-first.js passes those). `tipReplaySet` grows it to the whole
// accounting set; this predicate only needs `introduced` non-empty to know the run reached a verdict.
//
// The fence code `fence-decision.js#fenceDecision` pairs with each reason — `new_failure` -> `hold`,
// `load_attributed` -> `hold_load`. Matching each reason to ITS OWN code keeps `new_failure` byte for byte
// and adds the load arm with EXACTLY the same semantics.
const TIP_RERUN_HOLD_DECISIONS = Object.freeze({ new_failure: 'hold', load_attributed: 'hold_load' });
// `unmeasured` are the phases the RUN ITSELF reported INCONCLUSIVE
// (`failure-identity.js#identitiesFromLog`'s `inconclusivePhases`). A phase nobody measured is not a red a
// replay can disprove, so its presence keeps the hold — no rerun, no advance. Same conservative rule the
// Uncovered-phase guard below already states; this is the run-level spelling of it.
function tipRerunApplies({ decision = null, holdReason = null, identities = null, introduced = null, unmeasured = null } = {}) {
  if (!tipRerunEnabled()) return false;
  if (!Object.prototype.hasOwnProperty.call(TIP_RERUN_HOLD_DECISIONS, holdReason)
    || decision !== TIP_RERUN_HOLD_DECISIONS[holdReason]) return false;
  if (!Array.isArray(introduced) || !introduced.length) return false;
  if (!Array.isArray(identities) || !identities.length) return false;
  // A phase the run never measured cannot be re-proven green here — advancing past it would certify
  // a tip a phase of which was never run.
  if (Array.isArray(unmeasured) && unmeasured.length) return false;
  return identities.every((identity) => rerunnable(identity) || phaseCovered(identity, identities));
}

// The worktree ONE tip replay runs in: the base rerun's own directory (`train.baseWorktreeDir`, the same
// one `triage.triageFailures` uses for V), with a `-tip` suffix so the two runs of one verifier job can
// never share a worktree — a concurrent base rerun of the same job would otherwise be rebuilt underneath.
function tipWorktreeDir(workdir, jobId) {
  return train.baseWorktreeDir(workdir, `${jobId}-tip`);
}

// What the run's own log says about ONE identity — the first-attempt failure the flake row carries. The
// store is read by humans and by `flaky-report`, so a row that names its evidence beats one that does not.
function firstAttemptText(logText, identity) {
  const needle = String(identity.key || '');
  const name = needle ? path.basename(needle) : '';
  for (const line of String(logText === undefined || logText === null ? '' : logText).split('\n')) {
    if (line.includes(needle) || (name && line.includes(name))) return line.trim().slice(0, 1000);
  }
  return `${identity.kind} ${needle} failed in the verifier run and passed when re-run alone on the tip`;
}

// One identity, re-run once, in isolation, at `tip`. Returns the same shape whatever the kind:
//   { identity, key, file, seconds, passed, logPath }                     — a verdict
//   { identity, key, file, seconds, inconclusive: <why>, logPath }         — no verdict (never a flake)
// The test half is `train.rerunOnBase` rooted at the tip (the file must EXIST there, else nothing ran and
// there is nothing to conclude); the lint half is `triage.rerunLintsInWorktree` at the tip, whose verdict
// is the command's OWN exit — a lint that is still red is still red, whatever its violation lines say.
// WHICH command is `triage.lintRerunPlan`'s answer: the identity's own command when its `key`
// is one, the phase's command otherwise (the chain's, or the gate's own for `oss-isolation-lint`, which
// the chain does not carry), and an INCONCLUSIVE rerun when it is neither or this tree cannot run it — a
// lint identity whose key is a FILE PATH is never shelled, which is the `run_unresolved` source this fixes.
//
// `timeoutMs` is an OPTIONAL bound.
// `null`/absent keeps today's bounds exactly (the gate's own timeout for a test, `triage.lintTimeoutMs`
// for a lint) — every existing caller is unchanged. A caller that passes one (the hold probe, whose
// per-identity budget is `LAND_VERIFIER_PROBE_TIMEOUT_S`) threads it to EITHER branch, so a probe replay
// is bounded the same way a test and a lint are, and never silently by a different number.
//
// This module passes NO `env` to `rerunOnBase`, and `rerunOnBase` forces
// BOTH release-mode env vars to `0` itself (a replay is diagnostic, never a release attempt). So a
// `tests/quarantine.json` entry is EXCUSED here, and the file reports the third outcome `quarantined`
// (see below) rather than a pass or a failure. The `skipped` field below is the companion defence: a
// file the launcher did not EXECUTE (every case skipped) is inconclusive, never a pass.
async function rerunIdentityAtTip({ workdir, tip, identity, root, jobId, signal, config, timeoutMs = null }) {
  const started = Date.now();
  const elapsed = () => Number(((Date.now() - started) / 1000).toFixed(3));
  const base = { identity: failureIdentity.identityKey(identity), key: identity.key, file: identity.key, kind: identity.kind };
  const boundedMs = (fallback) => (timeoutMs === null || timeoutMs === undefined ? fallback : timeoutMs);
  if (identity.kind === 'test') {
    let res;
    try {
      res = await train.rerunOnBase(workdir, {
        base: tip,
        files: [identity.key],
        root,
        jobId,
        signal,
        cachePaths: Array.isArray(config.cachePaths) ? config.cachePaths : [],
        // Bounded by the gate's own timeout, exactly as the base classification bounds its rerun.
        timeoutMs: boundedMs(triage.gateTimeoutMs(config)),
      });
    } catch (error) {
      /* REPORT: a rerun that threw judged nothing — the caller holds the fence on it */
      return { ...base, seconds: elapsed(), inconclusive: `tip rerun failed: ${error.message}` };
    }
    if (res.aborted) return { ...base, seconds: elapsed(), inconclusive: 'the tip rerun was stopped', logPath: res.logPath };
    // A file the tip cannot run proves nothing about the tip: `rerunOnBase` skips a path that is not in
    // the worktree (a new test the branch never committed), and "not run" is never "passed".
    if (!res.ranFiles.includes(identity.key)) {
      return { ...base, seconds: elapsed(), inconclusive: `${identity.key} is not on the tip tree`, logPath: res.logPath };
    }
    const outcome = res.outcomes ? res.outcomes[identity.key] : null;
    // A file the base replay reports QUARANTINED is a known, excused
    // failure — never a pass. Its own shape (a flag plus the `inconclusive` reason) keeps it out of
    // `passed`, and `probeOutcome` maps it to the `quarantined` row that never advances.
    if (outcome === 'quarantined') {
      return { ...base, seconds: elapsed(), quarantined: true, inconclusive: `${identity.key} is quarantined at the tip — the full gate decides`, logPath: res.logPath };
    }
    // A file the launcher did not EXECUTE — every case quarantined or
    // skipped, so the receipt reached no per-case verdict — is never a pass. `rerunOnBase` already
    // parses this: such a file is `unproven` in `outcomes` and named in `unknown`. "No executed case"
    // is not "green", so the replay is INCONCLUSIVE (the caller holds rather than advancing).
    if (outcome === 'unproven' || (Array.isArray(res.unknown) && res.unknown.includes(identity.key))) {
      return { ...base, seconds: elapsed(), skipped: true, inconclusive: `${identity.key} was not executed on the tip (skipped or quarantined)`, logPath: res.logPath };
    }
    return { ...base, seconds: elapsed(), passed: outcome ? outcome === 'passed' : !res.failedOnBase.includes(identity.key), logPath: res.logPath };
  }
  // A lint identity is re-run AS ITS LINT — the identity's own command when its
  // `key` is one, else the phase's chain command (`triage.lintRerunPlan`). A key that resolves to no
  // command at all (a bare file path under a phase the chain does not carry, which is what
  // `tests/egress-fence.test.js` under `oss-isolation-lint` is) is INCONCLUSIVE: the probe must never
  // shell a path (`/bin/sh: 1: tests/egress-fence.test.js: not found`) and never read that as a pass.
  const plan = await triage.lintRerunPlan(identity, workdir);
  if (!plan) {
    return { ...base, seconds: elapsed(), inconclusive: await triage.lintUnresolvedReason(identity, workdir) };
  }
  let res;
  try {
    res = await triage.rerunLintsInWorktree(workdir, {
      dir: tipWorktreeDir(workdir, jobId),
      commit: tip,
      lints: [{ phase: plan.phase, cmd: plan.cmd, detail: Array.isArray(identity.detail) ? identity.detail : [] }],
      root,
      jobId,
      signal,
      env: null,
      cachePaths: Array.isArray(config.cachePaths) ? config.cachePaths : [],
      timeoutMs: boundedMs(triage.lintTimeoutMs(config)),
      header: TIP_LINT_HEADER,
    });
  } catch (error) {
    /* REPORT: a rerun that threw judged nothing — the caller holds the fence on it */
    return { ...base, seconds: elapsed(), inconclusive: `tip rerun failed: ${error.message}` };
  }
  if (res.aborted) return { ...base, seconds: elapsed(), inconclusive: 'the tip rerun was stopped', logPath: res.logPath };
  const run = res.runs.get(triage.runKey(identity));
  if (!run) return { ...base, seconds: elapsed(), inconclusive: `${identity.key} did not run on the tip`, logPath: res.logPath };
  if (run.timedOut || run.error) {
    return { ...base, seconds: elapsed(), inconclusive: `${identity.key} did not finish on the tip`, logPath: res.logPath };
  }
  return { ...base, seconds: elapsed(), passed: run.status === 0, logPath: res.logPath };
}

// One flake row per identity — the SAME store, the SAME writer and the SAME shape the runners write
// (`buildLedgerRecords`), with this run's own provenance added: the source, the tip that was replayed and
// the identity. One `buildLedgerRecords` call per identity on purpose: the writer collapses 20+ distinct
// files in one call into a single `burst` row, which would lose exactly the per-identity evidence a
// verifier flake exists to leave behind.
function flakeRecordsFor({ tip, results, logText, runId, worktree, at }) {
  return results.map((result) => {
    const [record] = flakyLedger().buildLedgerRecords([{
      file: result.file,
      // A flake identity here is "this check", not a named case: the gate named a file (or a lint command),
      // and the rerun never saw a case name.
      test: '',
      at,
      attempt: 1,
      concurrency: 1,
      tier: 'verifier',
      failureText: firstAttemptText(logText, result),
      // The run's own output, so a row from another checkout still points at the log that produced it.
      resultsPath: result.logPath || null,
    }], { project: FLAKE_PROJECT, runId, worktree, burstThresholdFiles: Number.POSITIVE_INFINITY });
    return {
      ...record,
      source: FLAKE_SOURCE,
      tip,
      identity: result.identity,
      logPath: result.logPath || null,
    };
  });
}

// ── ACCOUNTING ──────────────────────────────────────────────────────────────────────
//
// The `kind\u0000key` an identity accounts by — `phase` deliberately dropped, because the run spells a
// file under its gate phase (`test\u0000ctm-tests\u0000<file>`) while `newIdentities` mints the SAME file
// with none (`test\u0000\u0000<file>`); a phase-sensitive match would make every real run unaccountable
// (see the module header). Pure.
function accountKey(identity) {
  return `${identity && identity.kind}\u0000${identity && identity.key}`;
}

// The tip rerun replays exactly the set the accounting judges —
// every re-runnable identity of the FAIL that the base rerun did not prove red at V. A replay set
// narrower than the accounting set can never advance the fence (it can hold for hours on
// never-replayed identities that were green at V). Every identity is still measured at the
// tip, alone, before the validated ref moves; a red one keeps the hold. No admission brake: landing is
// never paused by this rule.
//
// The set, in order: `introduced` FIRST (its order is the run's own verdict order — `classifiedNewIdentities`
// for `new_failure`, the run's load-attributed identities for `load_attributed`), then every identity of
// `identities` that `rerunnable` accepts and whose `accountKey` is neither already in the set nor in
// `baseRed` (a `Set` of accountKeys; `null` = nothing proven red). Deduped by `accountKey`, so the run's
// `test\u0000<phase>\u0000<file>` row and the classified `test\u0000\u0000<file>` row for the SAME file
// are one replay. A `phase` identity is never added (`rerunnable` refuses it: it names no command and no
// file). If the result is longer than `max`, the rerun does not start at all — `{ set: introduced, capped:
// true }` is today's behaviour, and the caller's `unaccounted` list keeps the hold. Pure.
function tipReplaySet({ identities = null, introduced = null, baseRed = null, max } = {}) {
  const seed = Array.isArray(introduced) ? introduced : [];
  const limit = Number.isInteger(max) && max > 0 ? max : TIP_RERUN_MAX_DEFAULT;
  const set = [];
  const seen = new Set();
  const add = (identity) => {
    const key = accountKey(identity);
    if (seen.has(key)) return;
    if (baseRed && baseRed.has(key)) return;
    seen.add(key);
    set.push(identity);
  };
  for (const identity of seed) add(identity);
  for (const identity of (Array.isArray(identities) ? identities : [])) {
    if (!rerunnable(identity)) continue;
    add(identity);
  }
  if (set.length > limit) return { set: seed, capped: true };
  return { set, capped: false };
}

// What the base rerun at V PROVED red — `triaged.baseRed` (files) and `triaged.lintBaseRed` (lint
// commands), the two lists `triage.triageFailures` fills from the rerun's own failed-on-base set. A
// `classified` that never reached a verdict (`triaged.skipped`, or no classification at all) proves
// NOTHING and returns `null`, so no caller can read an unmeasured base as "base is clean" — the same rule
// `fence-decision.js#fenceDecision` follows for a missing classification. Pure.
function baseRedProvenAtV(classified) {
  const triaged = classified && classified.triaged;
  if (!triaged || triaged.skipped) return null;
  const proven = new Set();
  for (const file of (Array.isArray(triaged.baseRed) ? triaged.baseRed : [])) proven.add(`test\u0000${file}`);
  for (const cmd of (Array.isArray(triaged.lintBaseRed) ? triaged.lintBaseRed : [])) proven.add(`lint\u0000${cmd}`);
  return proven;
}

// Did THIS identity's replay PASS at the tip? `results` are `rerunIdentityAtTip`'s rows, each carrying
// the `kind` and the `key`/`file` it re-ran, so the match is on `kind`+`key` (phase-insensitively, per
// `accountKey`). Deliberately NOT an identityKey comparison: the rerun set and the run's list are minted
// by two different modules (see `accountKey`). Pure.
function replayedGreen(results, identity) {
  const key = identity && identity.key;
  return results.some((row) => row && row.passed === true && row.kind === identity.kind
    && (row.file === key || row.key === key));
}

// The identities of the RUN's own list that account for nothing — each one is a red this
// rerun left unmeasured, and their presence is the whole reason the fence keeps its hold. An identity
// accounts for itself in one of three ways, and there is no fourth:
//   (a) its replay passed at the tip (`replayedGreen`);
//   (b) it is a `phase` identity COVERED by an accounted non-`phase` identity of the SAME phase — a
//       `phase` names no command and no file, so it can never be replayed itself, and it is the
//       `[test-gate] failing: phase=<name>` line, redundant whenever the run also names a row in that
//       phase (`fence-decision.js#hasUncoveredPhase` reads the same coverage);
//   (c) the base rerun PROVED it red at V (`baseRedProvenAtV`). `null` (base never answered) proves
//       nothing. An identity the base rerun could not judge — `triaged.unknown`,
//       `triaged.inconclusiveOnBase` — is NOT proven: it is absent from `baseRed` by construction
//       (`triage.js`'s `newFailing` filter), so it lands here: a failure must be
//       measured red on V, not merely absent from `introduced`.
// The fourth escape — a quarantine-ledger excuse — is SKIPPED, because a quarantined row never
// reaches the identity list: the gate's own runner reclassifies a quarantined failure out of the failing
// set and prints no `[test-suite] FAILED` row and no `[test-gate] failing:` line for it
// (`packages/ctm/bin/run-test-suite.js:614-618`; `tools/test-process-launcher.js#classifyRecordFacts`),
// so `failureIdentity.identitiesFromLog` never sees one; the render lane's config-level quarantine
// reporter is a Playwright phase, which `foreignHarnessPhase` already refuses above. Pure.
function unaccountedIdentities({ identities, results = [], baseRed = null, unmeasured = null } = {}) {
  const accounted = (identity) => {
    if (identity.kind === 'phase') {
      const phase = String(identity.phase || '');
      if (!phase) return false; // a phase identity with no name covers nothing
      return identities.some((candidate) => candidate !== identity && candidate.kind !== 'phase'
        && String(candidate.phase || '') === phase && accounted(candidate));
    }
    if (replayedGreen(results, identity)) return true;
    return Boolean(baseRed && baseRed.has(accountKey(identity)));
  };
  const out = [];
  const seen = new Set();
  // The phases the run reported INCONCLUSIVE are ALWAYS unaccounted — a replay proves
  // nothing about a phase that never reached a verdict. Listing them here (as well as the `tipRerunApplies`
  // guard) keeps the rule stated in the accounting function even if that guard is ever widened.
  const runList = [
    ...(Array.isArray(identities) ? identities : []),
    ...(Array.isArray(unmeasured) ? unmeasured : []),
  ];
  for (const identity of runList) {
    if (!identity || typeof identity !== 'object') continue;
    if (accounted(identity)) continue;
    const key = failureIdentity.identityKey(identity);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * The tip rerun itself, and the verdict it reaches.
 *
 * @param {object} o
 * @param {object} o.ctx            the runner context (`ctx.root`, `ctx.cwd`)
 * @param {object} o.due            `verifierNeeded`'s due facts (`tip`, `config`)
 * @param {string} o.workdir        the repository the rerun runs in
 * @param {string} o.jobId          the verifier run's own id (`verify-<target>-<tip12>`)
 * @param {string|null} o.logText   THIS run's log bytes (the first-attempt evidence)
 * @param {Array<object>} o.identities  the run's identity OBJECTS (`identitiesFromLog`)
 * @param {Array<object>} [o.unmeasured] the phases the RUN reported INCONCLUSIVE
 *          (`failure-identity.js#identitiesFromLog`'s `inconclusivePhases`). Non-empty ⇒
 *          no rerun at all: a phase nobody measured keeps the hold. Absent/empty is byte-for-byte today.
 * @param {Array<object>} o.introduced  the SEED of the RERUN SET — the classified NEW identities
 *          (`classifiedNewIdentities`) for `new_failure`, or the run's own load-attributed identities for
 *          `load_attributed`. `tipReplaySet` appends the run's other re-runnable, not-base-red identities
 *          (capped by `LAND_VERIFIER_TIP_RERUN_MAX`); it is NOT the whole replay set on its own.
 * @param {string} o.decision       `fenceDecision`'s answer (`hold`, or `hold_load` for a load hold)
 * @param {string|null} o.holdReason `fenceHoldReason`'s answer
 * @param {object|null} [o.classified] the base classification this run already paid for
 *          (`classifiedNewIdentities`: `{triaged, identities, base}`). Its `triaged.baseRed` /
 *          `triaged.lintBaseRed` are the ONLY source of "proven pre-existing against V";
 *          `null`/a skipped classification proves nothing, so nothing is excused by it — and nothing is
 *          dropped from the replay set either (an unproven base leaves every re-runnable identity in it).
 * @param {AbortSignal} [o.signal]
 * @param {object} [o.deps]         test seam: `rerunIdentity` and `appendFlakeRecords`
 * @returns {Promise<{applies: boolean, ran: boolean, advance: boolean, flaky: string[]|null,
 *                    unaccounted?: string[], row: object|null}>} `advance` true ONLY when every identity
 *          of the replay set passed alone, the flake events were built, AND every identity of the
 *          run's own list accounted for itself (`unaccounted` empty); `unaccounted` is
 *          the canonical keys of the run's identities that accounted for nothing, present whenever a
 *          rerun was due; `row` is what the run's metric row carries (`null` when no rerun was due at
 *          all — an absent field is never a row of zeros), including `replayed` (the replay set's size)
 *          and, only when the cap was hit, `capped: true`.
 */
async function rerunTipIdentities({
  ctx, due, workdir, jobId, logText = '', identities = null, introduced = null, unmeasured = null,
  decision = null, holdReason = null, classified = null, signal = null, deps = {},
} = {}) {
  if (!tipRerunApplies({ decision, holdReason, identities, introduced, unmeasured })) {
    return { applies: false, ran: false, advance: false, flaky: null, row: null };
  }
  const started = Date.now();
  const rerun = typeof deps.rerunIdentity === 'function' ? deps.rerunIdentity : rerunIdentityAtTip;
  // The base rerun's own verdict at V, computed ONCE and read by BOTH the replay set and the accounting:
  // an identity proven red at V is neither replayed here nor counted unaccounted below.
  const baseRed = baseRedProvenAtV(classified);
  const { set: replaySet, capped } = tipReplaySet({ identities, introduced, baseRed, max: tipRerunMax() });
  const results = [];
  let inconclusive = null;
  for (const identity of replaySet) {
    // eslint-disable-next-line no-await-in-loop -- identities share the machine and are re-run one at a time
    const result = await rerun({ workdir, tip: due.tip, identity, root: ctx.root, jobId, signal, config: due.config });
    results.push(result);
    if (result.inconclusive) { inconclusive = result.inconclusive; break; }
    if (!result.passed) break; // one identity that fails again is the whole verdict; do not spend the rest
  }
  const seconds = Number(((Date.now() - started) / 1000).toFixed(3));
  // The replay SET's size (the loop stops at the first red; the row still says how many the set held).
  const replayed = replaySet.length;
  // Shared row prefix: the evidence, the set size and (only when the cap was hit) the cap marker.
  const rowBase = { seconds, results, replayed, ...(capped ? { capped: true } : {}) };
  // The run's OWN list — the reds the replay did not account for.
  const unaccounted = unaccountedIdentities({ identities, results, baseRed, unmeasured });
  if (inconclusive || results.some((result) => result.passed === false)) {
    return {
      applies: true,
      ran: true,
      advance: false,
      flaky: null,
      unaccounted,
      reason: inconclusive || undefined,
      row: { ...rowBase, ...(unaccounted.length ? { unaccounted } : {}), ...(inconclusive ? { inconclusive: true, reason: inconclusive } : {}) },
    };
  }
  // The replayed set passed, but the run NAMED identities nothing here accounted for. The
  // hold stays (the fence code is unchanged: `hold`, or `hold_load` for a load reason), and the row says
  // exactly which rows; nothing about admission or the landing flow moves.
  if (unaccounted.length) {
    const why = `the tip rerun did not account for ${unaccounted.length} identit${unaccounted.length === 1 ? 'y' : 'ies'} of the FAIL`;
    return {
      applies: true,
      ran: true,
      advance: false,
      flaky: null,
      unaccounted,
      reason: why,
      row: { ...rowBase, unaccounted },
    };
  }
  const flaky = replaySet.map(failureIdentity.identityKey);
  let storeError = null;
  try {
    const records = flakeRecordsFor({
      tip: due.tip,
      results,
      logText,
      runId: `${process.pid}-${FLAKE_SOURCE}-${String(due.tip).slice(0, 12)}`,
      worktree: workdir,
      at: new Date().toISOString(),
    });
    if (typeof deps.appendFlakeRecords === 'function') deps.appendFlakeRecords(records);
    else flakyLedger().appendFlakeEvents(records, { storePath: flakyLedger().flakeStorePath() });
  } catch (error) {
    /* REPORT: the flake STORE is a record, not the verdict — the rerun is the evidence, so an unwritable
       store is reported on the row and the fence still advances */
    storeError = error.message;
  }
  return { applies: true, ran: true, advance: true, flaky, unaccounted, row: { ...rowBase, ...(storeError ? { storeError } : {}) } };
}

module.exports = {
  tipRerunEnabled,
  tipRerunMax,
  tipReplaySet,
  tipRerunApplies,
  TIP_RERUN_HOLD_DECISIONS,
  rerunnable,
  phaseCovered,
  baseRedProvenAtV,
  unaccountedIdentities,
  tipWorktreeDir,
  firstAttemptText,
  flakeRecordsFor,
  rerunIdentityAtTip,
  rerunTipIdentities,
  FLAKE_SOURCE,
  TIP_LINT_HEADER,
};
