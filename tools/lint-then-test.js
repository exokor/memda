#!/usr/bin/env node
'use strict';

// Lint and tests are independent signals. The old
// `npm test` shape (`npm run lint && <test command>`) meant a red lint short-circuited
// the ENTIRE test run -- a developer investigating a test regression got zero test
// output until they separately fixed or worked around lint. This wrapper always runs
// both and reports both; `npm test` still exits nonzero if either is red, but the
// tests always execute.
//
// Lint and tests used to run as two SEQUENTIAL
// spawnSync calls -- lint's full wall time was added in front of the test phase even
// though the two are independent signals. They now run CONCURRENTLY via spawn() +
// Promise.all. Lint's output is buffered (never inherited) and printed only after
// both finish, so it never interleaves with the test command's TAP stream; the test
// command keeps whatever stdio the caller passed (default 'inherit', so its output
// stays live).
//
// Shared by packages/ctm/package.json and packages/agent/package.json (see their
// "test" scripts) -- same shape as the other cross-project tools/ scripts
// (silent-catch-lint.js, flag-lint.js, file-size-lint.js).

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HostSlotBroker, isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('./test-slot-broker');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, decodeDescriptor, validateDescriptor, DelegatedSlotBroker } = require('./test-slot-delegation');
const { contextEnv, resolveBrokerContext } = require('./test-broker-context');
const { ChildProcessRegistry, safeKillTree } = require('./test-process-launcher');

// Fixed, test-pinned admission code for the new guard-uncertainty path. A plain Error carrying only
// this code (no cause, no details) is the whole public shape.
const GUARD_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';

// The caller outcome table's two fixed caller-specific codes. The native-incomplete Error is an
// ORDINARY Error (never an admission failure); the logical release-cleanup Error is this pair's
// typed admission failure. Neither carries a raw secondary cleanup value.
const NATIVE_FAILURE_INCOMPLETE_CODE = 'TEST_LINT_NATIVE_FAILURE_INCOMPLETE';
const LOGICAL_RELEASE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';

// Module-private native provenance, keyed by the result object `spawnTracked` produced: the PUBLIC
// fields stay exactly `{status,error,stdout,stderr}`, and a plain injected result carries no entry at
// all -- which reads as UNKNOWN, never as proof.
const NATIVE_PROVENANCE = new WeakMap();

// ONE module-private map from the PROMISE runCommand returned to that command's local outcome facts.
// The returned promise -- never an error identity, an Error property or a global registry -- is the
// transport, so a rejection reason of `undefined`/`0`/`null` survives intact. Facts are recorded with
// EXPLICIT boolean flags and the raw operation/release values, and nothing here is serialized.
const COMMAND_OUTCOMES = new WeakMap();

function newCommandOutcome() {
  return {
    operationThrew: false,
    operationValue: undefined,
    releaseAttempted: false,
    releaseAttempts: 0,
    releasePositive: false,
    // The ACTUAL command result plus an EXPLICIT availability flag are recorded BEFORE the cleanup
    // may reject, and the SAME public handle that failed is retained here -- never on an Error, never in
    // a public result field.
    result: null,
    resultAvailable: false,
    releaseHandle: null,
    releaseThrew: false,
    releaseValue: undefined,
    releaseRefused: false,
    guardDoubt: false,
    // STICKY: the first refused/thrown/non-literal-true logical release keeps this pair unqualified even
    // if the bounded post-join retry later heals the handle. Distinct from `guardDoubt`.
    cleanupObservedUnverified: false,
    cleanupNotified: false,
    nativeProven: false,
    ownCancelledAcquire: false,
  };
}

// The standard cancellation error a queued acquisition receives when THIS pair's own abort reaches it.
// Only that positively identified shape, at the ACQUIRE stage, may ever be classified as our own
// derived cancellation.
function isStandardAbortError(error) {
  if (!error || typeof error !== 'object') return false;
  // The property READS stay inside this one boundary: a hostile or unreadable `name`/`code` getter must
  // never escape this predicate and replace a genuine acquisition rejection. Anything this
  // classification cannot positively read is NOT provably this pair's own standard abort, so it returns
  // false and the genuine primary survives by its exact identity.
  try {
    return error.name === 'AbortError' || error.code === 'ABORT_ERR';
  } catch {
    return false;
  }
}

function guardCleanupError() {
  const error = new Error('lint-then-test: the logical reservation guard could not prove its rollback');
  error.code = GUARD_CLEANUP_CODE;
  return error;
}

function nativeFailureIncompleteError() {
  const error = new Error('lint-then-test: native command failed; sibling results incomplete during cleanup');
  error.code = NATIVE_FAILURE_INCOMPLETE_CODE;
  return error;
}

function logicalReleaseCleanupError() {
  const error = new Error('lint-then-test: logical reservation cleanup is unverified');
  error.code = LOGICAL_RELEASE_CLEANUP_CODE;
  return error;
}

// ONE raw LOGICAL release attempt on the SAME public handle. For an actual delegated owner the LITERAL
// true is the sole positive proof: literal false, a thrown value, undefined and a malformed answer all
// leave the handle owned and record the STICKY uncertainty fact. The raw value never leaves this module
// (it is not attached to the public outcome, the receipt or any Error).
function attemptLogicalRelease(outcome, held, { strict }) {
  outcome.releaseAttempts += 1;
  try {
    const value = held.release();
    if (value === true) return true;
    // Root/injected physical handles keep their existing non-false convention; only an actual delegated
    // logical owner requires the literal true.
    return strict ? false : value !== false;
  } catch (error) {
    if (!outcome.releaseThrew) { outcome.releaseThrew = true; outcome.releaseValue = error; }
    return false;
  }
}

// A RELIABLE native failure was latched at the terminal event BEFORE any cancellation; an injected
// result has no provenance, so its status alone is never proof.
function hasProvenNativeFailure(result) {
  if (!result || typeof result !== 'object') return false;
  const record = NATIVE_PROVENANCE.get(result);
  return Boolean(record && record.beforeCancellation === true);
}

// --- strict, NON-THROWING proof observation (small private readers, no public API) --------------
function readSummaryProof(read) {
  try {
    const value = read();
    if (!value || typeof value !== 'object') return { readable: false, clean: false };
    const { ok, guardPending, pending } = value;
    if (typeof ok !== 'boolean' || typeof guardPending !== 'boolean' || !Array.isArray(pending)) {
      return { readable: false, clean: false };
    }
    return { readable: true, clean: ok === true && guardPending === false && pending.length === 0 };
  } catch {
    return { readable: false, clean: false };
  }
}

function readCloseProof(read) {
  try {
    const value = read();
    if (!value || typeof value !== 'object') return { readable: false, clean: false, ok: null, reason: null };
    const { ok, reason, recovery } = value;
    const recoveryOk = recovery && typeof recovery === 'object' ? recovery.ok : undefined;
    const recoveryGuardPending = recovery && typeof recovery === 'object' ? recovery.guardPending : undefined;
    const recoveryPending = recovery && typeof recovery === 'object' ? recovery.pending : undefined;
    const recoveryReadable = typeof recoveryOk === 'boolean' && typeof recoveryGuardPending === 'boolean' && Array.isArray(recoveryPending);
    return {
      readable: typeof ok === 'boolean',
      ok: typeof ok === 'boolean' ? ok : null,
      reason: typeof reason === 'string' ? reason : null,
      clean: recoveryReadable && recoveryOk === true && recoveryGuardPending === false && recoveryPending.length === 0,
    };
  } catch {
    return { readable: false, clean: false, ok: null, reason: null };
  }
}

// Non-throwing read of the owner's LIVE proof, used ONLY to decide whether a release refusal is the
// new guard-uncertainty signal. Anything unreadable counts as uncertain (fail closed), so one
// known-false flag can never be inferred as clean.
function guardIsUncertain(owner) {
  try {
    const proof = readSummaryProof(() => owner.snapshotRecovery());
    return !proof.readable || !proof.clean;
  } catch {
    return true;
  }
}

// ONE CPU budget shared between the lint pool and
// the test lane instead of each sizing itself as if it owned the whole host --
// tools/lint-parallel.js's default was min(8, avail-2) and CTM's run-test-suite.js was
// min(MAX, avail-2); running both concurrently (as this file does) put more CPU-bound workers on the
// host than it has cores, oversubscribing a host that also runs the live primary CTM + Memda.
// No adaptivity: computed once, from availableParallelism, at process start.
// `budget` is now an explicit input -- the
// caller (runLintThenTests below) computes it from the host slot broker's
// capacity rather than each caller re-deriving its own `availableParallelism -
// reserve`. The old `availableParallelism`/`reserve` inputs still work
// unchanged (splitCpuBudget's own unit test calls it that way) when `budget`
// is omitted.
function splitCpuBudget({
  budget,
  availableParallelism = os.availableParallelism(),
  reserve = 2,
  lintShare = 0.25,
  minLint = 2,
  minTests = 2,
} = {}) {
  const resolvedBudget = budget ?? Math.max(minLint + minTests, availableParallelism - reserve);
  const lintWorkers = Math.max(minLint, Math.floor(resolvedBudget * lintShare));
  const testConcurrency = Math.max(minTests, resolvedBudget - lintWorkers);
  return { lintWorkers, testConcurrency };
}

// Spawn lifecycle is shared so a registry failure never releases a still-live child.
function spawnTracked(command, {
  cwd, env, stdio, registry, registryEntry, signal,
  spawnImpl = spawn, killTreeImpl = safeKillTree, captured = false,
} = {}) {
  return new Promise((resolve) => {
    let error = null;
    let stdout = '';
    let stderr = '';
    let child;
    let registered = false;
    try {
      registry?.register(registryEntry);
      registered = !!registry;
      child = spawnImpl(command[0], command.slice(1), { cwd, env, detached: process.platform !== 'win32', stdio });
    } catch (value) {
      if (registered) {
        try { registry.finish(registryEntry.id, { code: null, error: value.message }); }
        catch { /* The original spawn failure remains the command error. */ }
      }
      resolve({ status: null, error: value, stdout, stderr });
      return;
    }
    let nativeBeforeCancellation = false;
    const abort = () => killTreeImpl(child, 'SIGTERM');
    // Handlers are installed the moment the real child exists -- BEFORE the fallible markSpawned --
    // so a post-spawn setup refusal can neither strand the join nor settle the promise early.
    child.on('error', value => {
      error ||= value;
      // Latched at the ACTUAL event: only a cancellation that had ALREADY happened makes a native
      // failure non-independent.
      if (!signal?.aborted) nativeBeforeCancellation = true;
    });
    child.on('exit', (code, exitSignal) => {
      if ((code !== 0 && code !== null && code !== undefined) || exitSignal != null) {
        if (!signal?.aborted) nativeBeforeCancellation = true;
      }
    });
    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', abort);
      try { registry?.finish(registryEntry.id, { code, signal: exitSignal }); }
      catch (value) { error ||= value; }
      const result = { status: code, error, stdout, stderr };
      NATIVE_PROVENANCE.set(result, { beforeCancellation: nativeBeforeCancellation });
      resolve(result);
    });
    if (captured) {
      child.stdout?.on('data', chunk => { stdout += chunk; });
      child.stderr?.on('data', chunk => { stderr += chunk; });
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      registry?.markSpawned(registryEntry.id, child.pid, { pgid: process.platform !== 'win32' ? child.pid : null, detached: process.platform !== 'win32' });
    } catch (value) { error ||= value; abort(); }
    if (signal?.aborted) abort();
  });
}
function spawnCaptured(command, options = {}) { return spawnTracked(command, { ...options, stdio: ['ignore', 'pipe', 'pipe'], captured: true }); }
function spawnLive(command, options = {}) { return spawnTracked(command, { ...options, captured: false }); }


function isBrokerAwareCommand(command, cwd = process.cwd()) {
  if (command[0] === 'npm' && command[1] === 'run' && command[2] === 'lint' && command.length === 3) {
    try { return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts?.lint === 'node ../../tools/lint-parallel.js --config lint/lint-chain.json' && path.resolve(cwd, '../../tools/lint-parallel.js') === path.resolve(__dirname, 'lint-parallel.js'); } catch { return false; }
  }
  // `env NAME=VALUE... node <dispatcher>` (CTM's `npm test` sets CTM_ASSERT_NO_MAIN_WRITES this way) is
  // the same dispatcher. Read as opaque it got a ONE-slot descriptor, and its first 2-slot file failed
  // "nested slot reservation requests 2 CPU slots but ancestor capacity is 1". Only bare assignments
  // are skipped; any `env` flag keeps the command opaque.
  let at = 0;
  if (command[0] === 'env') {
    at = 1;
    while (typeof command[at] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command[at])) at += 1;
  }
  const executable = path.basename(command[at] || '');
  if (executable !== 'node' && executable !== path.basename(process.execPath)) return false;
  const known = new Set([path.resolve(__dirname, 'lint-parallel.js'), path.resolve(__dirname, 'test-runner-adapter.js'), path.resolve(__dirname, '../packages/ctm/bin/run-test-suite.js'), path.resolve(__dirname, '../packages/agent/tests/run-hermetic.js')]);
  return typeof command[at + 1] === 'string' && known.has(path.resolve(cwd, command[at + 1]));
}

// Thin ordinary wrapper: it touches NOTHING on the options object, so every fallible destructure,
// command lookup, registry entry, operation and setup stays inside the private async function below --
// even a pre-acquire failure therefore REJECTS the returned promise instead of throwing synchronously.
function runCommand(command, options) {
  const outcome = newCommandOutcome();
  const promise = runCommandAsync(command, options, outcome);
  COMMAND_OUTCOMES.set(promise, outcome);
  return promise;
}


async function runCommandAsync(command, options, outcome) {
  // Only the bindings the unwind and the catch below need are declared here; every fallible read --
  // the options destructure and the registry-entry creation INCLUDED -- happens inside the explicit
  // primary try, so even those rejections are caught and recorded rather than escaping unrecorded.
  let cwd;
  let env;
  let start;
  let broker;
  let phase;
  let signal;
  let registry;
  let owner = null;
  // Which stage the operation had reached, so a derived cancellation can be told from a genuine primary.
  let stage = 'options';
  let held = null;
  let unwound = false;
  // The original operation outcome is tracked with an EXPLICIT flag and value, so a frozen or falsy
  // rejection survives the release path untouched.
  let hasPrimary = false;
  let primary = null;
  let result = null;
  let onCleanupFailure = null;
  try {
    ({ cwd, env, start, broker, phase, signal, registry, owner = null, onCleanupFailure = null } = options);
    const registryEntry = { id: `${phase}-${crypto.randomUUID()}`, phase, pid: process.pid };
    stage = 'recognize';
    if (isBrokerAwareCommand(command, cwd)) {
      // The broker-aware branch produces a REAL result too, so its native provenance is retained
      result = await start(command, { cwd, env, registry, registryEntry, signal });
    } else {
      stage = 'acquire';
      // The commands of ONE pair already share the ONE actual owner: an opaque command borrows one CPU
      // through that owner, and a root pair keeps its existing physical broker reservation. There is no
      // ownerless raw fallback and no per-command owner.
      held = owner
        ? await owner.acquire({ resource: { cpuSlots: 1 }, signal })
        : await broker.acquire({ phase, signal });
      stage = 'setup';
      const descriptor = held.descriptor || descriptorFromGrant({
        dir: broker.dir, grant: { slots: [held], resource: held.resource, exclusive: held.exclusive }, owner: held.records[0].record,
      });
      stage = 'start';
      result = await start(command, { cwd, env: { ...env, [DESCRIPTOR_ENV]: encodeDescriptor(descriptor) }, registry, registryEntry, signal });
    }
  } catch (error) {
    hasPrimary = true;
    primary = error;
    outcome.operationThrew = true;
    outcome.operationValue = error;
    // ONLY a standard AbortError at the ACQUIRE stage, with THIS pair's supplied signal already
    // aborted, can be this pair's own derived cancellation. Script/start/setup errors and plain
    // statuses are never classified as our own cancellation.
    outcome.ownCancelledAcquire = stage === 'acquire'
      && Boolean(signal) && signal.aborted === true
      && isStandardAbortError(error);
  } finally {
    // This command's own native provenance AND the ACTUAL result (with an explicit availability flag)
    // are retained the moment they exist, whatever branch produced them -- including a broker-aware
    // command that never held a lease -- and BEFORE the unwind can reject.
    outcome.nativeProven = hasProvenNativeFailure(result);
    outcome.result = result;
    outcome.resultAvailable = result !== null && result !== undefined;
    // The acquired-lease unwind starts IMMEDIATELY after acquisition -- before descriptor construction,
    // descriptor encoding and start setup -- and always through THIS SAME public handle, once per
    // in-process path.
    if (held && !unwound) {
      unwound = true;
      outcome.releaseAttempted = true;
      // Retain the SAME public handle BEFORE the first fallible release, so a refusal/throw/unknown
      // answer stays owned and reachable for the pair's ONE bounded post-join retry.
      outcome.releaseHandle = held;
      // The raw logical proof is the LITERAL boolean. Only true is positive for an actual delegated
      // owner; a literal refusal keeps the legacy `releaseRefused` fact for the root path.
      outcome.releasePositive = attemptLogicalRelease(outcome, held, { strict: Boolean(owner) });
      if (!outcome.releasePositive && !outcome.releaseThrew) outcome.releaseRefused = true;
      outcome.cleanupObservedUnverified = Boolean(owner) && !outcome.releasePositive;
      // The strict LIVE guard proof is read AFTER EVERY release attempt -- including a positive one.
      outcome.guardDoubt = Boolean(owner) && guardIsUncertain(owner);
      // The internal observer is notified SYNCHRONOUSLY, here, before this command settles -- even
      // when it goes on to return a genuine native-failed result instead of rejecting. It is contained:
      // a throwing observer can never replace a primary, a result or another cleanup fact, and the raw
      // secondary value is never handed to it.
      if (outcome.cleanupObservedUnverified && !outcome.cleanupNotified) {
        outcome.cleanupNotified = true;
        if (typeof onCleanupFailure === 'function') {
          try { onCleanupFailure(); } catch { /* a throwing observer replaces nothing */ }
        }
      }
    }
  }
  // Caller outcome table, in order:
  // 1. the genuine operation primary (frozen/undefined/null/0 included) survives EVERY cleanup/guard
  //    path exactly, and is never replaced by a secondary cleanup value;
  // 2. a positively independent native failure returns the ACTUAL native result, whatever the secondary
  //    cleanup did;
  // 3. an ever-unverified logical cleanup is this caller's fixed typed admission failure;
  // 4. the root/injected physical path keeps its existing ordinary cleanup behaviour unchanged.
  if (hasPrimary) throw primary;
  // The new native-result precedence belongs to an ACTUAL delegated owner ONLY; a ROOT/injected
  // physical command keeps its own legacy ordinary cleanup outcome below, unchanged.
  if (owner && outcome.nativeProven) return result;
  if (outcome.cleanupObservedUnverified) throw logicalReleaseCleanupError();
  if (outcome.guardDoubt) throw guardCleanupError();
  if (outcome.releaseThrew) throw outcome.releaseValue;
  if (outcome.releaseRefused) throw new Error('lint-then-test: failed to release opaque command reservation');
  return result;
}

// command = [file, ...args], passed straight to spawn (no shell) -- a meta-test
// can point `lintCommand` at a tiny throwaway stub instead of the real lint chain.
//
// Lint's worker count is no longer this
// file's own `availableParallelism - reserve` guess -- it is a grant from the
// host-wide slot broker (bin/test-slot-broker.js). `phase` identifies this
// call to the broker/ledger (default: basename of cwd); `broker` is
// injectable for tests. The broker's own capacity is the budget split into
// lint/test shares; only the lint share is actually HELD as broker slots (for
// lint's lifetime) -- the test lane's own runner takes its own per-lease
// broker slots, so holding lint's share here is not double-counting.
// CTM_TEST_CONCURRENCY/MEMDA_TEST_CONCURRENCY are both exported as the test
// lane's UPPER BOUND (never itself a slot claim) unless the caller already
// set one explicitly.
async function runLintThenTests({
  lintCommand, testCommand, cwd = process.cwd(), env = process.env, stdio = 'inherit', phase, broker,
  // The approved default ACTUAL owner factory. An injected broker stays the hermetic test hook
  // for the root path; every default caller gets the real DelegatedSlotBroker.
  createDelegatedBroker = (options) => new DelegatedSlotBroker(options),
} = {}) {
  if (!Array.isArray(lintCommand) || !lintCommand.length) {
    throw new Error('runLintThenTests: lintCommand must be a non-empty array');
  }
  if (!Array.isArray(testCommand) || !testCommand.length) {
    throw new Error('runLintThenTests: testCommand must be a non-empty array');
  }

  console.log(`[lint-then-test] lint: ${lintCommand.join(' ')}`);
  console.log(`[lint-then-test] test: ${testCommand.join(' ')}`);

  const resolvedPhase = phase || path.basename(cwd);
  // An injected broker is the hermetic test hook, so it must ignore an ambient
  // parent descriptor exactly as a private --slot-dir world does.
  const inherited = broker ? null : decodeDescriptor(env[DESCRIPTOR_ENV]);
  const owner = { pid: process.pid, ppid: process.ppid };
  // LIVE validation of the inherited authority BEFORE the factory: an unusable inheritance refuses
  // here, so it can never reach the owner factory and can never degrade into a physical fallback. The
  // validated record is reused below instead of being re-derived.
  const validatedInheritance = inherited ? validateDescriptor(inherited) : null;
  // The ONE persistent owner for this whole pair. The inheritance was validated immediately
  // above, so an unusable one can never degrade into a root claim; the factory's return is retained
  // before any further fallible setup, and runLintThenTests (never runCommand) owns its lifetime.
  let delegatedOwner = null;
  // Sticky: once the guard could not prove its rollback, a later healed observation never demotes it.
  let guardUncertain = false;
  let ownerFinalized = false;
  // The private command outcomes whose logical release was not positively proven, in the order this
  // pair observed them (filled after the join, read by the bounded retry inside finalization).
  let retainedOutcomes = [];
  // Only a REAL delegated owner carries a logical proof obligation.
  const observeSummaryProof = (read) => {
    if (!delegatedOwner) return;
    const proof = readSummaryProof(read);
    if (!proof.readable || !proof.clean) guardUncertain = true;
  };
  // Failed-only retry + ONE close, strictly observed, AFTER both commands settled and BEFORE any
  // outcome is selected. Successful loans are never released here -- that stays runCommand's own
  // unwind -- and every observation runs even when an earlier one faults.
  const finalizeDelegatedOwner = () => {
    if (!delegatedOwner || ownerFinalized) return;
    ownerFinalized = true;
    // Bounded-retry order: ONE retry of each retained failed handle, on the SAME public
    // handle, AFTER both commands settled -- then the existing failed-borrow retry, ONE STRICT successful
    // close and the live recovery read. Every observation runs even when an earlier one faults, and the
    // raw release value never escapes this boundary.
    const retried = new Set();
    for (const entry of retainedOutcomes) {
      const record = entry.outcome;
      if (!record || !record.releaseHandle || record.releasePositive === true) continue;
      if (retried.has(record.releaseHandle)) continue;
      retried.add(record.releaseHandle);
      const positive = attemptLogicalRelease(record, record.releaseHandle, { strict: true });
      if (positive) { record.releasePositive = true; }
      else { record.cleanupObservedUnverified = true; }
      record.guardDoubt = record.guardDoubt || guardIsUncertain(delegatedOwner);
    }
    observeSummaryProof(() => delegatedOwner.retryFailedBorrows());
    const close = readCloseProof(() => delegatedOwner.close());
    const positiveClose = close.readable && close.ok === true && close.clean;
    // Closure must be POSITIVELY successful. A clean `active-loans` refusal is no longer accepted as
    // proof, and a retained successful loan is never implicitly released here.
    if (!positiveClose) guardUncertain = true;
    observeSummaryProof(() => delegatedOwner.snapshotRecovery());
  };
  try {
    if (validatedInheritance) delegatedOwner = createDelegatedBroker({ descriptor: inherited, owner: { pid: process.pid, ppid: process.ppid } });
  // Register before the real broker is built so the project pair shares one
  // host directory and tenant/run identity. Injected brokers remain hermetic.
  const brokerContext = resolveBrokerContext({
    cwd,
    env,
    owner,
    brokerDir: broker?.dir || inherited?.dir,
  });
  const registry = new ChildProcessRegistry({ registryPath: path.join(brokerContext.brokerDir, 'process-registries', `lint-then-test-${process.pid}-${crypto.randomUUID()}.json`), parentRegistries: validatedInheritance ? validatedInheritance.processRegistries : [] });
  const slotBroker = validatedInheritance ? null : (broker || new HostSlotBroker({
    dir: brokerContext.brokerDir,
    owner: { ...owner, worktree: cwd, phase: resolvedPhase, tenantId: brokerContext.tenantId, runId: brokerContext.runId, processRegistry: registry.ownershipDescriptor() },
  }));
  const capacity = validatedInheritance ? validatedInheritance.available.length : slotBroker.capacity;
  const { lintWorkers, testConcurrency } = splitCpuBudget({ budget: capacity });
  // A root lint-parallel takes ONE grant per run (capped by the LINT_PARALLEL_WORKERS
  // we hand it) and returns each slot as soon as its worker finds no unclaimed script.
  // Do not pre-claim a whole lint share here: it would keep idle slots through a slow
  // sibling and defeat that release boundary inside the child dispatcher. An inherited
  // descriptor remains available for nested logical partitioning; a root lint
  // process acquires from the shared broker itself.
  console.log(`[lint-then-test] cpu budget: ${capacity} slots available → lint cap ${lintWorkers} workers, tests ${testConcurrency} files at once`);

  const lintEnv = { ...env, ...contextEnv(brokerContext) };
  if (!lintEnv.LINT_PARALLEL_WORKERS) lintEnv.LINT_PARALLEL_WORKERS = String(lintWorkers);

  let testEnv = { ...(inherited ? env : { ...env }), ...contextEnv(brokerContext) };
  if (!inherited) delete testEnv[DESCRIPTOR_ENV];
  if (!testEnv.CTM_TEST_CONCURRENCY) testEnv = { ...testEnv, CTM_TEST_CONCURRENCY: String(testConcurrency) };
  if (!testEnv.MEMDA_TEST_CONCURRENCY) testEnv = { ...testEnv, MEMDA_TEST_CONCURRENCY: String(testConcurrency) };

  // Lint and tests retain their original concurrent contract. Their child
  // dispatchers each acquire and release capacity at their own work boundaries.
  const abortController = new AbortController();
  // The ONE internal cleanup observer for this pair. It closes over the EXISTING pair
  // abort controller and is contained -- a throw from it replaces nothing. It UNCONDITIONALLY preserves
  // this entry point's previous cancellation policy, so a queued OR already-running sibling is cancelled
  // promptly before the all-settled join; nothing here waits for a result that may never come, and no
  // result that already exists is discarded (it was captured before the cleanup could reject).
  const onCleanupFailure = () => abortController.abort();
  const lintPromise = runCommand(lintCommand, { cwd, env: lintEnv, start: spawnCaptured, broker: slotBroker, inherited, phase: `${resolvedPhase}:lint`, signal: abortController.signal, registry, owner: delegatedOwner, onCleanupFailure });
  const testPromise = runCommand(testCommand, {
    cwd, env: testEnv,
    start: stdio === 'pipe' ? spawnCaptured : (command, options) => spawnLive(command, { ...options, stdio }),
    broker: slotBroker, inherited, phase: `${resolvedPhase}:test`, signal: abortController.signal, registry, owner: delegatedOwner, onCleanupFailure,
  });
  // The ACTUAL first-rejected command is captured by observing each promise, so no `undefined`-return
  // sentinel is ever consulted and a rejection reason of `undefined` cannot be lost.
  let firstRejectionSeen = false;
  let firstRejectionLabel = null;
  let firstRejectionValue = undefined;
  const observeRejection = (label, promise) => {
    promise.then(
      () => {},
      (error) => {
        if (firstRejectionSeen) return;
        firstRejectionSeen = true;
        firstRejectionLabel = label;
        firstRejectionValue = error;
      },
    );
  };
  observeRejection('lint', lintPromise);
  observeRejection('test', testPromise);
  // Both commands are JOINED before any finalization: a rejection first aborts promptly, then waits for
  // the sibling, so the owner is never finalized over a live command and no sibling is left unsettled.
  let pair = null;
  try {
    pair = await Promise.all([lintPromise, testPromise]);
  } catch {
    abortController.abort();
  }
  await Promise.allSettled([lintPromise, testPromise]);
  // The two private outcome records are read AFTER the join and BEFORE the final retry/close.
  const lintEntry = { label: 'lint', promise: lintPromise, outcome: COMMAND_OUTCOMES.get(lintPromise) };
  const testEntry = { label: 'test', promise: testPromise, outcome: COMMAND_OUTCOMES.get(testPromise) };
  const entries = [lintEntry, testEntry];
  // Chronological order: the actually first-rejected command, then the other.
  const entryOrder = firstRejectionLabel === 'test' ? [testEntry, lintEntry] : [lintEntry, testEntry];
  // The private outcomes whose logical release was not positively proven, in the order this pair
  // observed them. The bounded retry below visits the SAME public handles and nothing else.
  retainedOutcomes = entryOrder.filter((entry) => entry.outcome && entry.outcome.cleanupObservedUnverified === true);
  let nativeProven = false;
  let cleanupObservedUnverified = false;
  // Sticky: the final retry/close healing can never erase a release-time proof, and a rejected
  // command's own native evidence is NOT lost. The two facts stay SEPARATE.
  if (entries.some((entry) => entry.outcome && entry.outcome.guardDoubt)) guardUncertain = true;
  if (entries.some((entry) => entry.outcome && entry.outcome.cleanupObservedUnverified)) cleanupObservedUnverified = true;
  if (entries.some((entry) => entry.outcome && entry.outcome.nativeProven)) nativeProven = true;
  // Complete-coverage proof: EXPLICIT per-command availability flags -- never a truthiness test on a
  // returned value, and never a scan over a sparse array's holes.
  const everyResultAvailable = entries.every((entry) => entry.outcome && entry.outcome.resultAvailable === true);
  // A genuine operation primary is an operation rejection that is NOT this pair's own derived
  // queued-acquisition cancellation, selected in ACTUAL first-promise-rejection order.
  const isGenuineOperation = (record) => Boolean(record) && record.operationThrew === true && record.ownCancelledAcquire !== true;
  let genuineEntry = null;
  for (const entry of entryOrder) {
    if (isGenuineOperation(entry.outcome)) { genuineEntry = entry; break; }
  }
  finalizeDelegatedOwner();
  // Post-finalization re-read: the ONE bounded retry can heal a handle, but it can never demote the
  // sticky release-time facts observed before it.
  if (entries.some((entry) => entry.outcome && entry.outcome.guardDoubt)) guardUncertain = true;
  if (entries.some((entry) => entry.outcome && entry.outcome.cleanupObservedUnverified)) cleanupObservedUnverified = true;
  const buildAggregate = (lintResult, testResult) => {
    if (lintResult.stdout) process.stdout.write(lintResult.stdout);
    if (lintResult.stderr) process.stderr.write(lintResult.stderr);
    const lintFailed = Boolean(lintResult.error) || lintResult.status !== 0;
    const testsFailed = Boolean(testResult.error) || testResult.status !== 0;
    console.log(`[lint-then-test] lint ${lintFailed ? 'FAILED' : 'passed'}; tests ${testsFailed ? 'FAILED' : 'passed'}`);
    return {
      lintFailed,
      testsFailed,
      exitCode: (lintFailed || testsFailed) ? 1 : 0,
      lintStdout: lintResult.stdout,
      lintStderr: lintResult.stderr,
      testStdout: testResult.stdout,
      testStderr: testResult.stderr,
    };
  };
  // Caller outcome table, in order:
  // 1. the genuine operation primary survives EXACTLY (frozen/undefined/null/0 included);
  if (genuineEntry) throw genuineEntry.outcome.operationValue;
  // 2. a positively independent native failure with EVERY requested result available keeps the
  //    unchanged complete aggregate;
  // The native-complete/native-incomplete precedence is an ACTUAL delegated-owner table only. A ROOT
  // physical pair falls through to its own legacy chronological rejection below, unchanged.
  if (delegatedOwner && nativeProven) {
    if (everyResultAvailable) return buildAggregate(lintEntry.outcome.result, testEntry.outcome.result);
    // 3. ... but a native failure with a missing, owned-cancelled result is the fixed ordinary Error.
    throw nativeFailureIncompleteError();
  }
  // 4. no native failure, and an ever-unverified logical release: this caller's typed admission failure,
  //    even after the bounded retry healed the handle.
  if (cleanupObservedUnverified) throw logicalReleaseCleanupError();
  // 5. guard-only uncertainty keeps its existing guard-specific code.
  if (guardUncertain) throw guardCleanupError();
  // 6. otherwise the existing chronological first rejection survives by exact value (ordinary
  //    masking behaviour -- no semantic repair, no lint-index ordering).
  if (firstRejectionSeen) throw firstRejectionValue;
  const [lintResult, testResult] = pair;

  return buildAggregate(lintResult, testResult);
  } finally {
    // A run that never reached the explicit finalization (e.g. a failing broker-context/registry
    // setup) still finalizes here; the call is idempotent and non-throwing, so the exact primary is
    // never masked.
    try { finalizeDelegatedOwner(); } catch { /* never masks the primary */ }
  }
}

// CLI shape: lint-then-test.js [--phase name] <lintCmd...> -- <testCmd...>
async function runCli(argv = process.argv.slice(2)) {
  const sep = argv.indexOf('--');
  if (sep === -1) {
    console.error('[lint-then-test] usage: lint-then-test.js [--phase name] <lintCmd...> -- <testCmd...>');
    process.exitCode = 1;
    return;
  }
  let lintCommand = argv.slice(0, sep);
  const testCommand = argv.slice(sep + 1);
  let phase;
  const phaseIdx = lintCommand.indexOf('--phase');
  if (phaseIdx !== -1) {
    phase = lintCommand[phaseIdx + 1];
    lintCommand = lintCommand.slice(0, phaseIdx).concat(lintCommand.slice(phaseIdx + 2));
  }
  let exitCode;
  try {
    ({ exitCode } = await runLintThenTests({ lintCommand, testCommand, phase }));
  } catch (error) {
    const admission = isAdmissionError(error);
    console.error(admission ? formatAdmissionFailure('lint-then-test', error) : (error && error.stack || error));
    process.exitCode = admission ? ADMISSION_EXIT_CODE : 1;
    return;
  }
  process.exitCode = exitCode;
}

if (require.main === module) runCli();

module.exports = { runLintThenTests, runCli, splitCpuBudget, isBrokerAwareCommand, runCommand, spawnTracked };
