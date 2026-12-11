'use strict';
const S = require('../state');
const pvalidateDescriptor = require('./01-validate-descriptor');
// The two moves in `reclaimPoolClaim` reach the rename primitive through the
// platform seam (packages/shared/platform/fs-replace.js), never raw, so they carry its win32 retry schedule and
// stay inside the seam lint's ceiling. `renameReplaceSync` is node's own rename on POSIX (one call,
// no added behaviour) and a retrying rename on win32; its `fs` option threads our injected filesystem.
const { renameReplaceSync } = require('../../../packages/shared/platform/fs-replace.js');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = 2;
const STAMP_VERSION_FIELD = 'delegationVersion';
const EXIT_CODE = 3;
const EXIT_TAG = '[logical-owner]';
// The one reap diagnostic tag, in the host broker's `[slot-broker] ...` form.
const REAP_TAG = '[nested-slot-pool]';
// The key a claim carries the holder's PROCESS-START identity under (see reapDeadPoolClaims).
const CLAIM_START_FIELD = 'processStart';



// --- private value authority -------------------------------------------------------

function identityCopy(identity) {
  return identity && typeof identity === 'object' ? { ...identity } : identity;
}

function coverageCopy(coverage) {
  if (coverage === undefined) return null;
  if (!coverage || typeof coverage !== 'object') return coverage;
  return cloneOwnedValue(coverage);
}

function slotsCopy(slots) {
  return (slots || []).map((item) => ({ ...item, owner: identityCopy(item.owner) }));
}

// A complete independent value copy of a caller-supplied graph, using the standard structured
// clone. No depth cap and no truncation: an uncloneable value is the one fixed typed protocol
// refusal, never a shared tail or a silent collapse.
function cloneOwnedValue(value) {
  try {
    return structuredClone(value);
  } catch {
    throw pvalidateDescriptor.unusableDescriptor();
  }
}

// Freezes ONLY an owner-owned clone, iteratively, with a WeakSet so cycles terminate and no
// depth authority is invented. The caller's graph is never frozen or referenced by it.
function freezeOwnedValue(root) {
  const seen = new WeakSet();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const key of Object.keys(value)) stack.push(value[key]);
    Object.freeze(value);
  }
  return root;
}

function authorityCopy(authority) {
  if (!authority || typeof authority !== 'object') return authority;
  // The COMPLETE retained graph is cloned, so unknown nested metadata is independent too and no
  // public view or grant can ever reference (or freeze) the caller's objects.
  return cloneOwnedValue({ ...authority });
}

// Normalized comparable value of a declared authority (its directory already canonicalized):
// known shapes only, optional defaults normalized as before, coverage retained in full.
function declaredAuthorityValue(descriptor, canonicalDir) {
  return {
    version: descriptor.version,
    dir: canonicalDir,
    issuer: pvalidateDescriptor.ownerIdentity(descriptor.root.issuer),
    slots: descriptor.root.slots.map((item) => ({
      slot: item.slot,
      owner: pvalidateDescriptor.ownerIdentity(item.owner),
      memoryBytes: Number.isSafeInteger(item.memoryBytes) ? item.memoryBytes : null,
    })),
    chain: (descriptor.chain || []).map((stage) => ({
      issuer: pvalidateDescriptor.ownerIdentity(stage.issuer),
      owner: pvalidateDescriptor.ownerIdentity(stage.owner),
      slots: stage.slots.map((item) => ({ slot: item.slot, owner: pvalidateDescriptor.ownerIdentity(item.owner) })),
    })),
    exclusive: descriptor.exclusive ? { name: descriptor.exclusive.name, owner: pvalidateDescriptor.ownerIdentity(descriptor.exclusive.owner) } : null,
    coverage: descriptor.reservationCoverage === undefined ? null : descriptor.reservationCoverage,
    excludedPorts: [...(descriptor.excludedPorts || [])].sort((left, right) => left - right),
  };
}

function sameAuthorityValue(authority, descriptor, canonicalDir) {
  try {
    // Standard structural equality: plain key order does not matter, the full nested coverage does.
    return S.isDeepStrictEqual(declaredAuthorityValue(descriptor, canonicalDir), declaredAuthorityValue(authority, authority.dir));
  } catch {
    return false;
  }
}

// --- guard observation ------------------------------------------------------------

// Unknown or unreadable guard proof FAILS CLOSED (treated as pending) and never replaces
// the primary error the caller already selected.
// The proof is a LITERAL boolean pair: 'clean' only when BOTH flags are `false`, `pending` when
// either is `true`, and UNKNOWN for anything else (missing, null, a string, an unreadable
// snapshot) — unknown fails closed, so one known-false flag can never be inferred as clean.
function observeGuardProof(state) {
  try {
    const snapshot = state.guard.snapshot();
    if (!snapshot || typeof snapshot !== 'object') return 'unknown';
    const { transactionPending, closePending } = snapshot;
    if (transactionPending === true || closePending === true) return 'pending';
    if (transactionPending === false && closePending === false) return 'clean';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

// Records the LIVE proof after an operation: unknown or pending installs the uncertainty and the
// single exit listener, a clean proof clears a previously recorded uncertainty. Returns true when
// the proof is NOT clean.
function recordGuardObservation(state) {
  const clean = observeGuardProof(state) === 'clean';
  state.guardPending = !clean;
  syncExitListener(state);
  return !clean;
}

// A teardown/close claim counts only when it reports ok:true, returns BOTH flags as literal
// false, AND agrees with the live proof. The whole read — the result's own getters included — is
// inside the catch, so an unreadable proof is never clean and never escapes a caller.
function proofIsClean(state, result) {
  try {
    if (!result || result.ok !== true) return false;
    if (result.transactionPending !== false || result.closePending !== false) return false;
    return observeGuardProof(state) === 'clean';
  } catch {
    return false;
  }
}

function safeRetryTeardown(state) {
  let result;
  try { result = state.guard.retryTeardown(); } catch { return { ok: false }; }
  return { ok: proofIsClean(state, result) };
}

function safeGuardClose(state) {
  let result;
  try { result = state.guard.close(); } catch { return { ok: false }; }
  return { ok: proofIsClean(state, result) };
}

// --- exactly one temporary synchronous exit listener -------------------------------

function emitExitDiagnostic(state) {
  try {
    const ids = [...state.failed.keys()].slice(0, 8).join(',');
    fs.writeSync(2, `${EXIT_TAG} unresolved owner=${state.ownerLabel} failed=${state.failed.size} attempts=${ids || 'none'} guardPending=${state.guardPending === true} releaseRequested=${outstandingRequestedLoans(state).length}\n`);
  } catch {
    /* the diagnostic is best effort, synchronous, and never throws */
  }
}

function releaseExitListener(state) {
  // An install is mid-flight: its own finally reconciles AFTER `process.on` returns, so a nested
  // removal here would unregister a reference that is not attached yet and leave a leaked callback
  // behind. Suppressed, never a silent drop: `installExitListener` re-checks live eligibility once
  // the registration call returns.
  if (state.installing === true) return;
  // Capture the published reference, then CLEAR it BEFORE the callout: `process.removeListener`
  // emits `removeListener` synchronously (after detachment, before it returns), and a nested
  // requested release inside that window must be free to install a REPLACEMENT listener. Remove
  // only the captured reference and never touch the published state after the callout, so a
  // replacement published by a nested install is preserved rather than clobbered.
  const listener = state.exitListener;
  if (!listener) return;
  state.exitListener = null;
  process.removeListener('exit', listener);
}

function installExitListener(state) {
  if (state.exitListener || state.installing === true) return;
  const listener = () => {
    // Bounded, synchronous, same-private repair, failed-claim cleanup and requested-loan retry
    // only: no admission, no polling, no async work, no timers, no queue and no new registry.
    try {
      if (state.guardPending) {
        const teardown = safeRetryTeardown(state);
        if (teardown.ok) state.guardPending = false;
      }
      if (state.failed.size > 0) cleanupFailedOnce(state);
      // Then -- and only then -- ONE retry of each loan the caller explicitly asked to release and
      // which is still unfinished, exactly once per callback/pass, through the SAME private release
      // and with a live-set membership/identity and busy check. An untouched successful sibling is
      // never selected, so this is never a releaseAll.
      for (const loan of outstandingRequestedLoans(state)) {
        if (state.leases.has(loan) && loan.busy !== true) releaseLoan(state, loan);
      }
    } catch {
      /* exit-path cleanup is best effort */
    }
    if (!hasEligibleDebt(state)) return;
    // The status is settled BEFORE the diagnostic is attempted, so a refused or closed fd 2 can
    // never change the exit contract, and nothing async is ever used for it.
    const current = process.exitCode;
    if (current === undefined || current === null || current === 0 || current === '0') process.exitCode = EXIT_CODE;
    emitExitDiagnostic(state);
  };
  // Publish the EXACT reference BEFORE `process.on`: Node emits `newListener` synchronously before
  // the listener is attached, so a nested recovery can run in that window. `installing` separates
  // "an install is in flight" from "there is eligible debt" (and suppresses the nested removal
  // above); the recheck below reconciles the two, so an interrupted registration never leaves a
  // stale reference and a nested recovery that already healed the debt never leaves the newly
  // attached callback behind.
  state.exitListener = listener;
  state.installing = true;
  let attached = false;
  try {
    process.on('exit', listener);
    attached = true;
  } finally {
    state.installing = false;
    if (!attached || !hasEligibleDebt(state)) {
      if (state.exitListener === listener) state.exitListener = null;
      process.removeListener('exit', listener);
    }
  }
}

// ONE shared eligibility rule over the EXISTING private lease set: a live loan is outstanding debt
// only when the caller explicitly requested its release (releaseRequested) and it has not completed.
// An untouched successful sibling is not debt, and nothing here keeps a second registry.
function outstandingRequestedLoans(state) {
  const outstanding = [];
  for (const loan of state.leases) {
    if (loan.releaseRequested === true && loan.completed !== true) outstanding.push(loan);
  }
  return outstanding;
}

// The single eligible-debt predicate: live failed claims, real guard uncertainty, or a requested
// but unfinished successful loan. Used for listener install/removal AND the final unresolved check.
function hasEligibleDebt(state) {
  return state.failed.size > 0 || state.guardPending === true || outstandingRequestedLoans(state).length > 0;
}

// The listener exists EXACTLY while live failed claims, real guard uncertainty or a requested
// unfinished loan remain, which also covers a guard-only release/close failure with no entries.
function syncExitListener(state) {
  // A user/foreign EventEmitter observer can throw synchronously: `process.on` runs its
  // `newListener` observers BEFORE the listener is attached, and `process.removeListener` runs its
  // `removeListener` observers AFTER detachment but BEFORE it returns -- both inside this owner's own
  // registration/removal callout. Contain that here so it can never escape the public release.
  // `installExitListener`'s own finally has already reconciled the published reference (an
  // interrupted install clears it), and `releaseExitListener` clears the reference before its
  // callout, so state stays consistent whether the observer throws or not.
  try {
    if (hasEligibleDebt(state)) installExitListener(state);
    else releaseExitListener(state);
  } catch {
    /* an observer exception is contained; the caller's own state reconciliation stands */
  }
}

// --- canonical claim helpers (each asserts the CURRENT opaque token) ---------------

function claimOwnClaim(state, claim, token) {
  state.guard.assertCurrent(token);
  const parent = path.dirname(claim.marker);
  try { state.fsImpl.mkdirSync(parent, { recursive: true }); } catch { /* a racing issuer may create it */ }
  let staging;
  try {
    staging = state.fsImpl.mkdtempSync(path.join(parent, '.claim-'));
    state.fsImpl.writeFileSync(path.join(staging, 'owner.json'), JSON.stringify(claim.record));
    state.fsImpl.renameSync(staging, claim.marker);
    return true;
  } catch {
    // Private .claim-* staging residue stays outside the recovery contract.
    if (staging) try { state.fsImpl.rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    return false;
  }
}

// 'removed'  this owner's own V2 record was removed
// 'absent'   no marker there (proved by lstat ENOENT): positive completion
// 'foreign'  a readable record that is not this owner's V2 stamp: retained
// 'retained' unreadable / unprovable: retained, never a false absence
function releaseOwnClaim(state, claim, token) {
  state.guard.assertCurrent(token);
  let current;
  try {
    current = JSON.parse(state.fsImpl.readFileSync(path.join(claim.marker, 'owner.json'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      try {
        state.fsImpl.lstatSync(claim.marker);
        return 'retained';
      } catch (observed) {
        return observed?.code === 'ENOENT' ? 'absent' : 'retained';
      }
    }
    return 'retained';
  }
  if (!pvalidateDescriptor.sameIdentity(current, claim.record) || !pvalidateDescriptor.isOwnV2Stamp(current)) return 'foreign';
  try {
    state.fsImpl.rmSync(claim.marker, { recursive: true });
    return 'removed';
  } catch {
    return 'retained';
  }
}

// --- attempt + recovery bookkeeping -----------------------------------------------

function markFailed(state, attempt) {
  if (!state.failed.has(attempt.id)) state.failed.set(attempt.id, attempt);
  syncExitListener(state);
}

function drainIfClean(state, attempt) {
  if (attempt.claims.size === 0 && state.failed.get(attempt.id) === attempt) state.failed.delete(attempt.id);
  syncExitListener(state);
}

// ONE nonreentrant pass for the attempt currently latched busy (the initial same-token
// pass) or for every non-busy entry (recovery). There is no global reentrancy latch, so a
// nested pass can still complete ANOTHER entry while the outer one stays busy.
function runCleanupPass(state, attempt, token) {
  let sawForeign = false;
  let sawUnreadable = false;
  for (const [marker, claim] of [...attempt.claims]) {
    const result = releaseOwnClaim(state, claim, token);
    if (result === 'removed' || result === 'absent') attempt.claims.delete(marker);
    else if (result === 'foreign') sawForeign = true;
    else sawUnreadable = true;
  }
  return { remaining: attempt.claims.size, sawForeign, sawUnreadable };
}

function cleanupFailedOnce(state) {
  for (const [id, entry] of [...state.failed.entries()]) {
    if (state.failed.get(id) !== entry) continue;      // live identity check BEFORE processing
    if (entry.busy) continue;                           // busy: its owner counts/overwrites it
    entry.busy = true;
    entry.attempts += 1;                                // once per nonreentrant invocation, incl. BUSY
    try {
      const outcome = state.guard.tryRun((token) => {
        state.guard.assertCurrent(token);
        const live = state.failed.get(id);
        return runCleanupPass(state, live === entry ? entry : { claims: new Map(), outcome: null, attempts: 0, id }, token);
      });
      // The LIVE proof is observed after EVERY outcome — BUSY and a successful pass included —
      // before any continue or drain, and without undoing filesystem facts already achieved.
      const uncertain = recordGuardObservation(state);
      if (state.failed.get(id) !== entry) continue;      // re-check before write/delete
      if (!outcome.entered) { entry.outcome = 'busy'; continue; }
      if (uncertain) { entry.outcome = 'guard-uncertain'; continue; }
      if (entry.claims.size === 0) { drainIfClean(state, entry); continue; }
      // An ENTERED pass that still owns claims recomputes the outcome truthfully for THIS pass,
      // so a stale 'busy' or 'foreign' can never survive a later refusal.
      entry.outcome = outcome.value && outcome.value.sawForeign && !outcome.value.sawUnreadable ? 'foreign' : 'refused';
    } catch {
      if (state.failed.get(id) === entry) {
        // The CURRENT invocation decides: a clean live proof means this pass threw (never a stale
        // 'busy'/'foreign'), while an unreadable or pending proof is the current 'guard-uncertain'.
        entry.outcome = recordGuardObservation(state) ? 'guard-uncertain' : 'threw';
      }
    } finally {
      entry.busy = false;
    }
  }
  syncExitListener(state);
}

// Failed-only recovery: repairs guard teardown, drains failed claims, and never finalizes
// a successful loan.
function retryFailedBorrowsOf(state) {
  if (state.guardPending) {
    const teardown = safeRetryTeardown(state);
    if (!teardown.ok) return;                            // still uncertain: retain the facts
    recordGuardObservation(state);                        // the LIVE proof decides, never the claim alone
  }
  if (state.failed.size === 0) return;
  cleanupFailedOnce(state);
}

function recoverySnapshot(state) {
  const pending = [...state.failed.values()].map((attempt) => ({
    attemptId: attempt.id,
    claims: attempt.claims.size,
    attempts: attempt.attempts,
    outcome: attempt.outcome || 'threw',
  }));
  return {
    ok: pending.length === 0 && state.guardPending !== true,
    pending,
    guardPending: state.guardPending === true,
  };
}

// --- result construction and release ----------------------------------------------

// The COMPLETE result — loan, its release closure and the raw grant — is built inside the guarded
// callback, before any proof. The loan itself is never attached to the public object: it is handed
// back through an attempt-local holder that no caller can reach.
function buildLoan(state, attempt, coveredMemory) {
  const loan = {
    attemptId: attempt.id,
    remaining: attempt.claims,
    busy: false,
    completed: false,
    releaseRequested: false,
    definitiveNegative: false,
    releaseNoteWritten: false,
    waitPromise: null,
    waiter: null,
    release: null,
  };
  loan.release = () => releaseLoan(state, loan);
  const slots = [...attempt.claims.values()].map((claim) => claim.slot);
  const childIdentity = pvalidateDescriptor.ownerIdentity(attempt.child);
  const grant = {
    granted: slots.length,
    slots,
    ports: slots.map((slot) => pvalidateDescriptor.portsForSlot(slot)),
    resource: {
      cpuSlots: slots.length,
      memoryBytes: coveredMemory,
      reservationCoverage: coverageCopy(state.authority.reservationCoverage),
    },
    exclusive: state.authority.exclusive
      ? { name: state.authority.exclusive.name, owner: identityCopy(state.authority.exclusive.owner) }
      : null,
    descriptor: {
      ...authorityCopy(state.authority),
      chain: [
        ...(state.authority.chain || []).map((stage) => ({
          ...stage,
          issuer: identityCopy(stage.issuer),
          owner: identityCopy(stage.owner),
          slots: slotsCopy(stage.slots),
        })),
        { issuer: identityCopy(state.issuer), owner: childIdentity, slots: slots.map((slot) => ({ slot, owner: { ...childIdentity } })) },
      ],
    },
    release: loan.release,
  };
  loan.grant = grant;
  return loan;
}

function completeLoan(state, loan) {
  state.leases.delete(loan);
  loan.completed = true;
  syncExitListener(state);
}

function releaseFailure(loan, category) {
  loan.definitiveNegative = true;
  if (loan.releaseNoteWritten !== true) {
    loan.releaseNoteWritten = true;
    try { fs.writeSync(2, `[logical-release-note] reason=LREL_${category}\n`); } catch { /* diagnosis never changes release */ }
  }
  return false;
}

function unverifiedReleasePass(loan, reason) {
  releaseFailure(loan, reason);
  return { status: 'UNVERIFIED', reason };
}

function unchangedRemainingClaims(loan, before) {
  if (loan.remaining.size !== before.size) return false;
  for (const [marker, claim] of before) {
    if (!loan.remaining.has(marker) || loan.remaining.get(marker) !== claim) return false;
  }
  return true;
}

// One existing synchronous cleanup pass. Only the exact callback-free, clean `busy`
// refusal is distinguishable from a hard negative; no additional proof observation is
// made beyond the original post-pass guard observation.
function releaseLoanPass(state, loan, { noteCleanDeferral = false } = {}) {
  if (loan.completed) return { status: 'COMPLETED' };
  // The caller explicitly asked to release THIS loan. Record it, then mark the loan busy
  // BEFORE the busy refusal is observable and BEFORE any synchronous callout -- the temporary
  // listener registration below runs user-visible EventEmitter code synchronously -- so a reentrant
  // release of the SAME loan is refused as busy instead of racing the outer call. Only loans the
  // caller requested are owned this way, never every held loan. Idempotent: a repeat call for an
  // already-requested loan is a no-op here (and an already-busy one is refused the same way).
  const firstRequest = loan.releaseRequested !== true;
  if (firstRequest) loan.releaseRequested = true;
  if (loan.busy) return unverifiedReleasePass(loan, 'LOAN_BUSY'); // reentrancy refused
  loan.busy = true;
  try {
    if (firstRequest) syncExitListener(state);
    if (state.guardPending) {
      const teardown = safeRetryTeardown(state);
      if (!teardown.ok) { syncExitListener(state); return unverifiedReleasePass(loan, 'TEARDOWN_UNVERIFIED'); }
      state.guardPending = false;
      syncExitListener(state);
    }
    if (loan.remaining.size === 0) { completeLoan(state, loan); return { status: 'COMPLETED' }; }
    const remainingBefore = new Map(loan.remaining);
    let entered = false;
    let enteredExactlyFalse = false;
    let reason;
    let callbackStarted = false;
    let sectionThrew = false;
    let sawForeign = false;
    let sawRetained = false;
    try {
      const outcome = state.guard.tryRun((token) => {
        callbackStarted = true;
        state.guard.assertCurrent(token);
        for (const [marker, claim] of [...loan.remaining]) {
          const result = releaseOwnClaim(state, claim, token);
          if (result === 'removed' || result === 'absent') loan.remaining.delete(marker);
          else if (result === 'foreign') sawForeign = true;
          else sawRetained = true;
        }
        return loan.remaining.size;
      });
      const enteredValue = outcome.entered;
      entered = enteredValue === true;
      enteredExactlyFalse = enteredValue === false;
      if (enteredExactlyFalse) reason = outcome.reason;
    } catch {
      sectionThrew = true;
      entered = false;
    }
    if (recordGuardObservation(state)) return unverifiedReleasePass(loan, 'GUARD_PROOF_UNVERIFIED'); // keep the SAME loan
    if (sectionThrew) return unverifiedReleasePass(loan, 'SECTION_THREW');
    if (!entered) {
      if (enteredExactlyFalse && reason === 'busy' && callbackStarted === false
          && unchangedRemainingClaims(loan, remainingBefore)) {
        if (noteCleanDeferral) releaseFailure(loan, 'SECTION_NOT_ENTERED');
        return { status: 'CLEAN_DEFERRED' };
      }
      return unverifiedReleasePass(loan, 'SECTION_NOT_ENTERED');
    }
    const complete = loan.remaining.size === 0;
    if (complete) completeLoan(state, loan);
    if (complete) return { status: 'COMPLETED' };
    if (sawForeign && sawRetained) return unverifiedReleasePass(loan, 'CLAIM_MIXED');
    if (sawForeign) return unverifiedReleasePass(loan, 'CLAIM_FOREIGN');
    return unverifiedReleasePass(loan, 'CLAIM_RETAINED');
  } finally {
    // Bounded backstop re-check WHILE this loan is still busy: it only re-derives the eligible exit
    // listener (never reattempts the release itself), so a one-shot failed registration gets ONE
    // bounded repair attempt, and a registration-hook reentry cannot retry the SAME raw entry
    // (`loan.busy` is still true for its refusal). `loan.busy` is reset in a guaranteed finally.
    try {
      syncExitListener(state);
    } finally {
      loan.busy = false;
    }
  }
}

// Public compatibility path remains synchronous boolean and keeps the same fixed note
// categories. A synchronous negative is definitive even if later raw recovery succeeds.
function releaseLoan(state, loan) {
  const outcome = releaseLoanPass(state, loan, { noteCleanDeferral: true });
  if (outcome.status === 'COMPLETED') return true;
  return releaseFailure(loan, outcome.reason || 'SECTION_NOT_ENTERED');
}

function waiterPollInterval(state) {
  if (state.pollMs === undefined) return 25;
  if (typeof state.pollMs !== 'number' || !Number.isFinite(state.pollMs) || state.pollMs <= 0) return null;
  return Math.max(1, Math.floor(state.pollMs));
}

function readReleaseWaitPolicy(options, state) {
  if (options === null || typeof options !== 'object') return null;
  const deadlineMs = options.deadlineMs;
  const signal = options.signal;
  if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs < 0) return null;
  if (signal !== undefined && (typeof AbortSignal !== 'function' || !(signal instanceof AbortSignal))) return null;
  const pollMs = waiterPollInterval(state);
  if (pollMs === null) return null;
  return { deadlineMs, signal, pollMs };
}

function finishReleaseWaitFailure(loan, category) {
  releaseFailure(loan, category);
  return false;
}

async function driveLogicalReleaseWait(state, loan, policy) {
  try {
    if (loan.definitiveNegative === true) return false;
    for (;;) {
      if (loan.completed) return loan.definitiveNegative !== true;
      if (!state.leases.has(loan)) return finishReleaseWaitFailure(loan, 'WAIT_UNVERIFIED');
      const outcome = releaseLoanPass(state, loan);
      // A reentrant synchronous raw release can publish a definitive negative during
      // this pass even when the outer guard result itself is cleanly deferred.
      if (loan.definitiveNegative === true) return false;
      if (outcome.status === 'COMPLETED') return loan.definitiveNegative !== true;
      if (outcome.status !== 'CLEAN_DEFERRED') {
        return finishReleaseWaitFailure(loan, outcome.reason || 'WAIT_UNVERIFIED');
      }

      let now;
      let aborted;
      try {
        aborted = policy.signal?.aborted === true;
        now = S.performance.now();
      } catch {
        return finishReleaseWaitFailure(loan, 'WAIT_CONFIGURATION');
      }
      if (typeof now !== 'number' || !Number.isFinite(now)) return finishReleaseWaitFailure(loan, 'WAIT_CONFIGURATION');
      if (aborted) return finishReleaseWaitFailure(loan, 'WAIT_CANCELLED');
      if (now >= policy.deadlineMs) return finishReleaseWaitFailure(loan, 'WAIT_DEADLINE');
      const remainingMs = policy.deadlineMs - now;
      const delayMs = Math.min(policy.pollMs, remainingMs);
      if (!Number.isFinite(delayMs) || delayMs <= 0) return finishReleaseWaitFailure(loan, 'WAIT_DEADLINE');

      try { await pvalidateDescriptor.sleep(delayMs, policy.signal, { safeSignalHandling: true }); }
      catch {
        let aborted = false;
        try { aborted = policy.signal?.aborted === true; } catch { /* contained below as unknown */ }
        return finishReleaseWaitFailure(loan, aborted ? 'WAIT_CANCELLED' : 'WAIT_UNVERIFIED');
      }

      if (loan.definitiveNegative === true) return false;
      // The first pass gives completion precedence over interruption. After an actual
      // sleep, however, cancellation/deadline are checked before accepting concurrent
      // completion, so the first caller's bounded authority remains authoritative.
      try {
        if (policy.signal?.aborted === true) return finishReleaseWaitFailure(loan, 'WAIT_CANCELLED');
        now = S.performance.now();
      } catch {
        return finishReleaseWaitFailure(loan, 'WAIT_CONFIGURATION');
      }
      if (typeof now !== 'number' || !Number.isFinite(now)) return finishReleaseWaitFailure(loan, 'WAIT_CONFIGURATION');
      if (now >= policy.deadlineMs) return finishReleaseWaitFailure(loan, 'WAIT_DEADLINE');
      if (loan.completed) return loan.definitiveNegative !== true;
      if (!state.leases.has(loan)) return finishReleaseWaitFailure(loan, 'WAIT_UNVERIFIED');
    }
  } catch {
    return finishReleaseWaitFailure(loan, 'WAIT_UNVERIFIED');
  }
}

function logicalReleaseWaiter(state, loan) {
  if (loan.waiter) return loan.waiter;
  loan.waiter = function waitRelease(options) {
    if (loan.waitPromise) return loan.waitPromise;
    let resolveProof;
    loan.waitPromise = new Promise((resolve) => { resolveProof = resolve; });

    const firstRequest = loan.releaseRequested !== true;
    if (firstRequest) loan.releaseRequested = true;
    if (firstRequest) {
      try { syncExitListener(state); }
      catch { resolveProof(finishReleaseWaitFailure(loan, 'WAIT_UNVERIFIED')); return loan.waitPromise; }
    }

    let policy;
    try { policy = readReleaseWaitPolicy(options, state); }
    catch { policy = null; }
    if (!policy) {
      resolveProof(finishReleaseWaitFailure(loan, 'WAIT_CONFIGURATION'));
      return loan.waitPromise;
    }
    driveLogicalReleaseWait(state, loan, policy).then(resolveProof, () => {
      resolveProof(finishReleaseWaitFailure(loan, 'WAIT_UNVERIFIED'));
    });
    return loan.waitPromise;
  };
  return loan.waiter;
}

function registerLogicalReleaseGrant(grant, waiter) {
  if (grant && (typeof grant === 'object' || typeof grant === 'function')) {
    S.LOGICAL_RELEASE_WAITERS.set(grant, waiter);
  }
}

function getLogicalReleaseWaiter(grant) {
  return S.LOGICAL_RELEASE_WAITERS.get(grant) || null;
}

// --- module-private attempt machinery ----------------------------------------------

// The whole guarded body (including result construction) runs inside this ONE callback, so
// a failure at ANY point after publication retains the unresolved claims and runs the
// single initial cleanup pass under the SAME token.
function attemptBorrow(state, { max, memoryBytes, exclusive = null, exact = false, signal, requester }) {
  // The closed check precedes even invalid request options.
  if (state.terminal) throw pvalidateDescriptor.admissionError(S.CODE.OWNER_CLOSED, 'nested slot reservation owner is closed');
  if (signal?.aborted) throw pvalidateDescriptor.abortError();
  const count = normalizeCount(max);
  const requestedMemory = normalizeMemory(memoryBytes);
  if (exclusive && state.authority.exclusive?.name !== exclusive) throw new Error(`nested slot reservation does not inherit exclusive ${exclusive}`);
  // Failed state is reconciled before a new admission; the caller's deadline is untouched.
  retryFailedBorrowsOf(state);
  // Per-attempt ancestry observation, OUTSIDE the guard.
  if (!pvalidateDescriptor.isDescendantOf(requester.pid, state.issuer.pid, state.parentOf ? { parentOf: state.parentOf } : undefined)) {
    throw new Error('nested slot reservation issuer is not an ancestor');
  }
  const attempt = {
    id: `borrow-${(state.attemptSeq += 1)}`,
    claims: new Map(),
    attempts: 0,
    outcome: null,
    busy: false,
    primary: undefined,
    hasPrimary: false,
    child: {
      pid: requester.pid,
      ppid: requester.ppid,
      // Fresh per attempt, always: a caller-supplied nonce is never authority.
      delegationNonce: state.randomBytes(16).toString('hex'),
      since: new Date(state.now()).toISOString(),
      // The HOLDER's own run family -- the family THIS
      // acquiring process carries in its env (state.family, resolved in init/01.js) -- is stamped on
      // every logical claim it publishes. A phase of a later group then tells a sibling phase of its
      // OWN run apart from a foreign holder of the same pool by comparing the holder's record against
      // its own family (parts/03-acquire-exact.js#siblingPhasesHoldShortfall). null when the holder is
      // an ordinary session/nightly, so no sibling rule can ever fire off it.
      family: state.family ?? null,
      // The HOLDER's process-start identity, read from this host when the claim
      // is written. It is what lets a later claimant tell a LIVE holder from a REUSED pid (see
      // reapDeadPoolClaims); an identity this host cannot read is stamped null, and null is never
      // evidence of reuse. Additive to the record: the canonical identity stays the four fields
      // `sameIdentity` compares.
      [CLAIM_START_FIELD]: readClaimStart(state, requester.pid),
      [STAMP_VERSION_FIELD]: VERSION,
    },
  };
  if (!pvalidateDescriptor.isValidIdentity(attempt.child)) throw new Error('invalid nested slot reservation owner');
  // Registered ACQUIRING before the first canonical publication.
  state.acquiring.set(attempt.id, attempt);
  // Attempt-local holder for the prepared loan: populated inside the guarded callback, consumed
  // only after a positive proof, and never attached to any public object.
  const prepared = { loan: null };
  try {
    const outcome = state.guard.tryRun((token) => {
      state.guard.assertCurrent(token);
      let failure;
      let threw = false;
      let built = null;
      try {
        built = guardedBorrow(state, attempt, { token, count, requestedMemory, exact, signal, prepared });
      } catch (error) {
        failure = error;
        threw = true;
      }
      if (!threw && built !== null) return built;
      // Failure INSIDE the active callback: select the exact primary with explicit flags
      // (a falsy throw survives), mark failed + install retention FIRST, then run exactly
      // ONE unresolved-claim cleanup pass under THIS SAME token.
      attempt.primary = threw ? failure : pvalidateDescriptor.admissionError(S.CODE.EXHAUSTED, 'nested slot reservation is exhausted');
      attempt.hasPrimary = true;
      attempt.outcome = threw ? 'threw' : 'refused';
      markFailed(state, attempt);
      attempt.busy = true;
      attempt.attempts += 1;
      try {
        const pass = runCleanupPass(state, attempt, token);
        if (attempt.claims.size > 0 && pass.sawForeign && !pass.sawUnreadable) attempt.outcome = 'foreign';
      } finally { attempt.busy = false; }
      drainIfClean(state, attempt);
      throw attempt.primary;
    });
    // Every guard outcome is observed, including a BUSY contention and a successful section.
    recordGuardObservation(state);
    if (!outcome.entered) {
      state.acquiring.delete(attempt.id);
      // BUSY: no callback ran, so there is no synthetic failed claim.
      throw pvalidateDescriptor.admissionError(S.CODE.BUSY, 'nested slot reservation is exhausted');
    }
    if (state.guardPending) {
      // The section ran but its rollback was not proven clean: the attempt stays retained and no
      // loan is ever handed off on an unproven teardown. With no primary selected (the section
      // itself succeeded) the fixed guard-cleanup code is the honest answer, and resource polling
      // must not retry it as if it were exhaustible capacity.
      if (!attempt.hasPrimary) attempt.outcome = 'guard-uncertain';
      markFailed(state, attempt);
      state.acquiring.delete(attempt.id);
      syncExitListener(state);
      throw attempt.hasPrimary
        ? attempt.primary
        : pvalidateDescriptor.admissionError(S.CODE.GUARD_CLEANUP, 'logical mutation guard could not prove its rollback');
    }
    // Positive proof: register the prepared loan exactly once and drop acquiring ownership,
    // synchronously and in that order, with no callback in between.
    const loan = prepared.loan;
    if (!loan) throw pvalidateDescriptor.admissionError(S.CODE.GUARD_CLEANUP, 'logical mutation guard could not prove its rollback');
    state.leases.add(loan);
    loan.waiter = logicalReleaseWaiter(state, loan);
    registerLogicalReleaseGrant(loan.grant, loan.waiter);
    state.acquiring.delete(attempt.id);
    syncExitListener(state);
    return outcome.value;
  } catch (error) {
    state.acquiring.delete(attempt.id);
    recordGuardObservation(state);
    // Any failure after publication retains the unresolved claims. The outer catch never
    // repeats the filesystem pass that already ran under the callback's token.
    if (attempt.claims.size > 0) {
      if (attempt.outcome === null) attempt.outcome = 'guard-uncertain';
      markFailed(state, attempt);
    }
    syncExitListener(state);
    throw attempt.hasPrimary ? attempt.primary : error;
  }
}

// --- Reclaim a pool claim whose HOLDER is provably gone --------------------------
//
// WHY. `claimOwnClaim` publishes with ONE `renameSync`, which fails onto an existing non-empty
// directory, and only a claim's OWN owner ever removes it (`releaseOwnClaim`). A phase killed by
// SIGTERM runs no 'exit' listener (this module installs only that disposition), so its LOGICAL claim
// survives it for the LIFE of the issuer's pool, and every later phase of the same reservation then
// burns its whole admission budget polling behind a dead holder and aborts with
// TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED. This is the nested pool's missing counterpart to the
// host broker's dead-owner reap (tools/test-slot-broker/init/02.js#_reapIfDead, #_verifiedRemove).
//
// WHAT IS RECLAIMED -- AND WHAT NEVER IS. Only a WELL-FORMED V2 record in THIS issuer's pool whose
// recorded holder is PROVABLY gone: its pid is not alive, or its pid is alive but its PROCESS-START
// identity differs from the one stamped when the claim was written (PID REUSE; an identity that
// cannot be read is never evidence of reuse). The ANCESTOR's physical/exclusive claims are a
// different directory and a different contract -- parts/01-validate-descriptor.js already refuses a
// dead one -- and are never touched here. Neither is anything else: a free slot, an unreadable or
// foreign record, THIS process's own claim, and every LIVE holder are all left exactly where they
// are. Fail closed, never a speculative removal.

// The holder's process-start identity at claim time, or null when this host cannot read it.
function readClaimStart(state, pid) {
  try {
    const start = state.processStart(pid);
    return typeof start === 'string' && start.length > 0 ? start : null;
  } catch { return null; /* expected: an unreadable start identity is stamped null, never a guess */ }
}

// The exact identity of a claim record: the four canonical fields the whole module already compares
// on, plus the two additive ones that decide a reap (the holder's family and its start identity), so
// a claim re-stamped by a newer owner between the decision and the move is never the one removed.
function sameClaimRecord(current, expected) {
  return pvalidateDescriptor.sameIdentity(current, expected)
    && pvalidateDescriptor.isOwnV2Stamp(current) && pvalidateDescriptor.isOwnV2Stamp(expected)
    && (current.family ?? null) === (expected.family ?? null)
    && (current[CLAIM_START_FIELD] ?? null) === (expected[CLAIM_START_FIELD] ?? null);
}

// 'dead' | 'pid-reuse' | null (retained). ONE verdict from ONE observation.
function holderGoneReason(state, record) {
  if (!pvalidateDescriptor.isAlive(record.pid, state.kill)) return 'dead';
  const recorded = typeof record[CLAIM_START_FIELD] === 'string' && record[CLAIM_START_FIELD].length > 0
    ? record[CLAIM_START_FIELD]
    : null;
  if (recorded === null) return null;
  let current = null;
  try { current = state.processStart(record.pid); }
  catch { return null; /* expected: a start identity this host cannot read is not evidence of reuse */ }
  return typeof current === 'string' && current.length > 0 && current !== recorded ? 'pid-reuse' : null;
}

// The removal is TOCTOU-guarded exactly like the host broker's: re-read the claim IMMEDIATELY before
// moving it, move it into a PRIVATE container in ONE platform-seam move (never an rm of the live path,
// so the path is either fully-formed or already gone, never transiently empty), prove the moved record
// is still the one the decision was made on, and restore it untouched if a newer owner displaced it.
//
// REPLACE SEMANTICS CONFIRMED HARMLESS, both moves: the first target (`<container>/claim`) is a FRESH
// child of a private mkdtemp directory, so it never exists and there is nothing to replace; the second
// target (`marker`) is the path this call just vacated, and if a newer owner re-created it in the
// window the move fails (a rename cannot land on a non-empty directory) exactly as before, so
// `restored` stays false and the container is kept. On win32 the seam only ADDS a retry on
// EPERM/EACCES/EBUSY -- it never weakens the POSIX guarantee.
function reclaimPoolClaim(state, marker, expected, reason, slot) {
  if (!sameClaimRecord(pvalidateDescriptor.safeReadJson(path.join(marker, 'owner.json'), state.fsImpl), expected)) return false;
  let container;
  try { container = state.fsImpl.mkdtempSync(path.join(path.dirname(marker), '.reap-')); }
  catch { return false; /* handled: a pool this owner cannot stage in is not one it may reap from */ }
  const moved = path.join(container, 'claim');
  try { renameReplaceSync(marker, moved, { fs: state.fsImpl }); }
  catch {
    try { state.fsImpl.rmdirSync(container); } catch { /* handled: a private, empty container is all that can remain */ }
    return false;
  }
  if (!sameClaimRecord(pvalidateDescriptor.safeReadJson(path.join(moved, 'owner.json'), state.fsImpl), expected)) {
    let restored = false;
    try { renameReplaceSync(moved, marker, { fs: state.fsImpl }); restored = true; }
    catch { /* handled: keep the container; it still protects the displaced live claim until owner-aware recovery */ }
    if (restored) { try { state.fsImpl.rmdirSync(container); } catch { /* handled: a private, empty container is all that can remain */ } }
    return false;
  }
  try { state.fsImpl.rmSync(container, { recursive: true, force: true }); }
  catch { /* handled: an unremoved private .reap-* container is never enumerable and never claimable */ }
  state.reapedClaims = (state.reapedClaims || 0) + 1;
  try {
    process.stderr.write(`${REAP_TAG} reclaimed nested slot claim slot=${slot}`
      + ` pid=${expected.pid} reason=${reason} total=${state.reapedClaims}\n`);
  } catch { /* handled: a refused or closed fd 2 never changes the reap */ }
  return true;
}

// The scan runs under the caller's SAME per-pool mutation guard as the claim it precedes, over
// EXACTLY the slots and the effective issuer `guardedBorrow` is about to claim from -- never a
// directory listing, so no unrelated pool is ever enumerated.
function reapDeadPoolClaims(state, available, issuer) {
  let reaped = 0;
  for (const item of available) {
    const marker = pvalidateDescriptor.markerPath(state.canonicalDir, issuer, item.slot);
    const record = pvalidateDescriptor.safeReadJson(path.join(marker, 'owner.json'), state.fsImpl);
    if (record === null) continue;   // free, or unreadable/unprovable: nothing this owner may act on
    if (!pvalidateDescriptor.isValidIdentity(record) || !pvalidateDescriptor.isOwnV2Stamp(record)) continue;
    if (record.pid === state.requester.pid) continue;   // this process's OWN claim is never reaped
    const reason = holderGoneReason(state, record);
    if (reason !== null && reclaimPoolClaim(state, marker, record, reason, item.slot)) reaped += 1;
  }
  return reaped;
}

// The guarded body: revalidate actual stamps, publish claims (recording each one the
// moment it is published), build the COMPLETE result, and decide sufficiency. Returns the
// built result on success and null on insufficiency (the caller marks the failure).
function guardedBorrow(state, attempt, { token, count, requestedMemory, exact, signal, prepared }) {
  const fresh = pvalidateDescriptor.validateDescriptor(state.authority, {
    fsImpl: state.fsImpl, kill: state.kill, now: state.now, maxLeaseAgeMs: state.maxLeaseAgeMs,
  });
  if (exact && count > state.capacity) throw pvalidateDescriptor.admissionError(S.CODE.EXHAUSTED, 'nested slot reservation is exhausted');
  // First give back anything a DEAD holder leaked (the caller's own pool only),
  // so a claim nobody will ever release cannot wedge this reservation for the life of the issuer. The
  // scan is fail-closed and never touches a live holder or the ancestor's physical claims.
  reapDeadPoolClaims(state, fresh.available, fresh.issuer);
  for (const item of fresh.available) {
    if (attempt.claims.size >= count) break;
    // An abort observed after publication is selected as the PRIMARY inside this callback.
    if (signal?.aborted === true) throw pvalidateDescriptor.abortError();
    const claim = { marker: pvalidateDescriptor.markerPath(state.canonicalDir, fresh.issuer, item.slot), slot: item.slot, record: attempt.child, memoryBytes: item.memoryBytes || 0 };
    if (claimOwnClaim(state, claim, token)) attempt.claims.set(claim.marker, claim);
  }
  const coveredMemory = [...attempt.claims.values()].reduce((sum, claim) => sum + claim.memoryBytes, 0);
  const sufficient = attempt.claims.size > 0 && (!exact || attempt.claims.size === count)
    && coveredMemory >= requestedMemory;
  const loan = buildLoan(state, attempt, coveredMemory);
  prepared.loan = loan;
  if (signal?.aborted === true) throw pvalidateDescriptor.abortError();
  return sufficient ? loan.grant : null;
}

function privateState(instance) {
  const state = S.PRIVATE.get(instance);
  if (!state) throw pvalidateDescriptor.admissionError(S.CODE.RECOVERY_OWNER, 'nested slot reservation recoveryOwner is not a tracked owner instance');
  return state;
}

function defaultGuardFactory() {
  // Lazy on purpose: nothing loads node:sqlite until an owner really exists.
  const { createLogicalMutationGuard } = require('../../test-logical-slot-mutation');
  return ({ poolDir, fsImpl }) => createLogicalMutationGuard({ poolDir, fsImpl });
}

function normalizeCount(max) {
  const count = Number(max);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('invalid nested slot reservation CPU request');
  return count;
}

function normalizeMemory(memoryBytes) {
  const requested = Number(memoryBytes) || 0;
  if (!Number.isSafeInteger(requested) || requested < 0) throw new Error('invalid nested slot reservation memory request');
  return requested;
}
exports.identityCopy = identityCopy;
exports.coverageCopy = coverageCopy;
exports.slotsCopy = slotsCopy;
exports.cloneOwnedValue = cloneOwnedValue;
exports.freezeOwnedValue = freezeOwnedValue;
exports.authorityCopy = authorityCopy;
exports.declaredAuthorityValue = declaredAuthorityValue;
exports.sameAuthorityValue = sameAuthorityValue;
exports.observeGuardProof = observeGuardProof;
exports.recordGuardObservation = recordGuardObservation;
exports.proofIsClean = proofIsClean;
exports.safeRetryTeardown = safeRetryTeardown;
exports.safeGuardClose = safeGuardClose;
exports.emitExitDiagnostic = emitExitDiagnostic;
exports.releaseExitListener = releaseExitListener;
exports.installExitListener = installExitListener;
exports.outstandingRequestedLoans = outstandingRequestedLoans;
exports.hasEligibleDebt = hasEligibleDebt;
exports.syncExitListener = syncExitListener;
exports.claimOwnClaim = claimOwnClaim;
exports.releaseOwnClaim = releaseOwnClaim;
exports.readClaimStart = readClaimStart;
exports.sameClaimRecord = sameClaimRecord;
exports.holderGoneReason = holderGoneReason;
exports.reclaimPoolClaim = reclaimPoolClaim;
exports.reapDeadPoolClaims = reapDeadPoolClaims;
exports.markFailed = markFailed;
exports.drainIfClean = drainIfClean;
exports.runCleanupPass = runCleanupPass;
exports.cleanupFailedOnce = cleanupFailedOnce;
exports.retryFailedBorrowsOf = retryFailedBorrowsOf;
exports.recoverySnapshot = recoverySnapshot;
exports.buildLoan = buildLoan;
exports.completeLoan = completeLoan;
exports.releaseFailure = releaseFailure;
exports.unverifiedReleasePass = unverifiedReleasePass;
exports.unchangedRemainingClaims = unchangedRemainingClaims;
exports.releaseLoanPass = releaseLoanPass;
exports.releaseLoan = releaseLoan;
exports.waiterPollInterval = waiterPollInterval;
exports.readReleaseWaitPolicy = readReleaseWaitPolicy;
exports.finishReleaseWaitFailure = finishReleaseWaitFailure;
exports.driveLogicalReleaseWait = driveLogicalReleaseWait;
exports.logicalReleaseWaiter = logicalReleaseWaiter;
exports.registerLogicalReleaseGrant = registerLogicalReleaseGrant;
exports.getLogicalReleaseWaiter = getLogicalReleaseWaiter;
exports.attemptBorrow = attemptBorrow;
exports.guardedBorrow = guardedBorrow;
exports.privateState = privateState;
exports.defaultGuardFactory = defaultGuardFactory;
exports.normalizeCount = normalizeCount;
exports.normalizeMemory = normalizeMemory;
