'use strict';
const S = require('../state');
const pvalidateDescriptor = require('../parts/01-validate-descriptor');
const preleaseLoan = require('../parts/02-release-loan');
const acquireExact = require('../parts/03-acquire-exact');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// The REQUESTER's run family comes from THIS process's own
// environment (CTM_TEST_SLOT_FAMILY, exported once per gate run by tools/test-gate.sh) -- never from the
// issuer's claim. The issuer of a nested reservation is whatever ancestor minted it (with a
// narrow inherited reservation, the OUTER wrapper, which runs outside any gate and so carries no
// family), while the phases that actually contend for it are the gate's own REQUESTERS, whose env DOES
// carry the family. `familyOf` is the one normalizer already used by the host broker.
// `processStart` is the SAME host-identity reader the broker registry already
// uses (tools/test-broker-context.js). A claim stamps it so a later claimant can tell a live holder from
// a REUSED pid (parts/02-release-loan.js#reapDeadPoolClaims); it is a construction option so a test
// can inject a deterministic identity.
const { familyOf, processStart } = require('../../test-broker-context');
const DESCRIPTOR_ENV = 'CTM_TEST_SLOT_RESERVATION';
const VERSION = 2;



// Nested test runners borrow slots already reserved by an ancestor wrapper. The
// physical HostSlotBroker lease stays owned by that wrapper; this module creates a
// separate, atomically claimed LOGICAL pool per descendant level, scoped by the
// issuer pid+nonce.
//
// Logical OWNER contract:
//   * complete structural/version validation happens BEFORE any filesystem call, with a
//     typed fixed-code refusal that never leaks raw details (no JSON.stringify);
//   * the private authority is a deep VALUE snapshot (root/chain/exclusive/coverage/
//     excluded ports, canonical dir, requester pid+ppid, the exact fs object); the
//     caller's objects are never frozen or mutated; raw adapters must match the COMPLETE
//     canonical authority value plus the exact fs before any claim, then use the private
//     snapshot exclusively;
//   * all borrow machinery is module-private: no overridable this.method(state, ...)
//     surface exposes private state, and no caller option can override authority;
//   * an attempt is registered ACQUIRING before its first publication, every claim is
//     recorded the moment it is published, the exact primary error is selected with
//     explicit threw/hasPrimary flags, retention is installed before exactly ONE
//     same-token cleanup pass, and the outer catch never repeats that pass;
//   * canonical claim/read/compare/remove helpers each assert the current opaque token,
//     and cleanup never deletes a record whose ACTUAL stamp is not this owner's V2 record;
//   * failed claims live in a per-id Map (no global reentrancy latch), counts are truthful,
//     and a summary row is only {attemptId, claims, attempts, outcome};
//   * exactly one temporary synchronous exit listener exists while failed claims or real
//     guard uncertainty remain.





{ const __split_t = require('node:perf_hooks'); S.performance = __split_t.performance; }
{ const __split_t = require('node:util'); S.isDeepStrictEqual = __split_t.isDeepStrictEqual; }
{ const __split_t = require('../../test-slot-broker'); S.PORT_BASE = __split_t.PORT_BASE; S.PORT_BLOCK_SIZE = __split_t.PORT_BLOCK_SIZE; S.decodeBrokerRecord = __split_t.decodeBrokerRecord; }
S.NATIVE_REMOVE_EVENT_LISTENER = typeof EventTarget === 'function'
  ? EventTarget.prototype.removeEventListener
  : null;








S.CODE = Object.freeze({
  RECOVERY_OWNER: 'TEST_RESOURCE_ADMISSION_BORROW_RECOVERY_OWNER',
  OWNER_CLOSED: 'TEST_RESOURCE_ADMISSION_BORROW_OWNER_CLOSED',
  PROTOCOL: 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL',
  INITIALIZATION: 'TEST_RESOURCE_ADMISSION_DELEGATION_INITIALIZATION',
  EXHAUSTED: 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED',
  BUSY: 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY',
  GUARD_CLEANUP: 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP',
  TIMEOUT: 'TEST_RESOURCE_ADMISSION_TIMEOUT',
});

// ONE fixed actionable message for every unusable declared authority: it never echoes the
// supplied value, so a secret-looking string, a version and a payload all stay unquoted.


// --- public owner ----------------------------------------------------------------

S.PRIVATE = new WeakMap();
S.LOGICAL_RELEASE_WAITERS = new WeakMap();

// --- Retained, redacted evidence at the terminal admission timeout ---------------------------
//
// The caller's deadline is the one information-loss boundary: today every poll of a blocked
// exact acquisition is discarded and the wait ends with a bare coded timeout, so a real host
// failure at that boundary leaves nothing behind to inspect. This block retains a bounded,
// redacted, point-in-time observation ON the freshly minted terminal timeout ONLY. It is
// diagnostic completion, never a repair: the pre-existing deadline, the retry set, the claim/
// release/guard machinery and every other thrown value are untouched, and nothing here
// mutates, recovers, retries, closes or claims anything it observes.
//
// The observation is deliberately NOT atomic: a directory lstat and a later owner-record read
// are separate syscalls (and O_NOFOLLOW only refuses to FOLLOW a link at open time -- it can
// never prove that no path component was replaced between the lstat and the open), so a row
// proves only what one look saw. It makes no liveness or availability promise and never
// substitutes a failure for the already-selected timeout.






S.DelegatedSlotBroker = class DelegatedSlotBroker {
  constructor({ descriptor, owner, ...options } = {}) {
    // Complete structural/version validation BEFORE any filesystem call.
    pvalidateDescriptor.validateDescriptorShape(descriptor);
    const fsImpl = options.fsImpl || fs;
    const kill = options.kill || process.kill;
    const now = options.now || Date.now;
    // The host process-start reader a claim stamps (parts/02-release-loan.js
    // #readClaimStart) and the reaper compares against, so a REUSED pid is never mistaken for the
    // holder that wrote the claim. Injectable for a deterministic test.
    const processStartOf = options.processStart || processStart;
    // The run FAMILY this REQUESTER belongs to. It is read
    // from the ACQUIRING process's own environment (`options.env` for a caller that virtualizes env,
    // else `process.env`), or from an explicit `options.family` for a hermetic caller. The issuer's
    // family is deliberately NOT consulted: the issuer is the ancestor that minted the reservation, and
    // its family is often null while the requester's is the gate's. See
    // parts/03-acquire-exact.js#siblingPhasesHoldShortfall for how the rule consumes it.
    const family = typeof options.family === 'string' && options.family
      ? options.family
      : familyOf(options.env ?? process.env);
    const requester = pvalidateDescriptor.normalizeRequester(owner);
    const guardFactory = options.mutationGuardFactory || preleaseLoan.defaultGuardFactory();
    let canonicalDir;
    try {
      canonicalDir = fsImpl.realpathSync(descriptor.dir);
      if (typeof canonicalDir !== 'string' || canonicalDir.length === 0 || !path.isAbsolute(canonicalDir)) {
        throw new Error('canonical broker directory is not an absolute path');
      }
    } catch (error) {
      throw pvalidateDescriptor.admissionError(S.CODE.INITIALIZATION, 'nested slot reservation directory canonicalization failed', error);
    }
    // The private authority is an immutable VALUE: a deep copy of the declared authority that the
    // caller can never reach, and the caller's own objects are never frozen or mutated.
    const authority = preleaseLoan.freezeOwnedValue(preleaseLoan.authorityCopy({ ...descriptor, dir: canonicalDir }));
    // Actual stamp validation + effective issuer, before any directory is prepared.
    const validated = pvalidateDescriptor.validateDescriptor(authority, { fsImpl, kill, now, maxLeaseAgeMs: options.maxLeaseAgeMs });
    // Initial requester ancestry, still before preparation.
    if (!pvalidateDescriptor.isDescendantOf(requester.pid, validated.issuer.pid, options.parentOf ? { parentOf: options.parentOf } : undefined)) {
      throw new Error('nested slot reservation issuer is not an ancestor');
    }
    // Prepare ONLY the effective issuer's pool, through the SAME filesystem.
    const poolDir = path.join(canonicalDir, 'delegations', `${validated.issuer.pid}-${validated.issuer.delegationNonce}`);
    let resolvedPool;
    try {
      fsImpl.mkdirSync(poolDir, { recursive: true });
      resolvedPool = fsImpl.realpathSync(poolDir);
      if (typeof resolvedPool !== 'string' || resolvedPool.length === 0 || !path.isAbsolute(resolvedPool)) {
        throw new Error('canonical pool directory is not an absolute path');
      }
    } catch (error) {
      throw pvalidateDescriptor.admissionError(S.CODE.INITIALIZATION, 'nested slot reservation pool preparation failed', error);
    }
    // Store the lazy guard immediately after the factory returns and hand it the EXACT
    // filesystem object (a factory refusal propagates unchanged).
    const guard = guardFactory({ poolDir: resolvedPool, fsImpl });
    const state = {
      ownerLabel: requester.pid,
      requester,
      canonicalDir,
      authority,
      fsImpl,
      kill,
      now,
      processStart: processStartOf,
      randomBytes: options.randomBytes || crypto.randomBytes,
      parentOf: options.parentOf,
      maxLeaseAgeMs: options.maxLeaseAgeMs,
      admissionTimeoutMs: options.admissionTimeoutMs,
      pollMs: options.pollMs,
      guard,
      issuer: validated.issuer,
      // The gate-run FAMILY of THIS REQUESTER, from this
      // process's own env (`family`, resolved above). It is stamped on every claim this owner publishes
      // (parts/02-release-loan.js#attemptBorrow) and is the id the sibling rule matches holders
      // against (parts/03-acquire-exact.js#siblingPhasesHoldShortfall). null for a session/nightly or a
      // older run -- and no sibling rule may ever fire off a null family.
      family,
      capacity: validated.available.length,
      memoryBytes: validated.available.reduce((sum, item) => sum + (item.memoryBytes || 0), 0),
      leases: new Set(),
      acquiring: new Map(),
      // A queued exact acquisition owns no synchronous attempt between polls, so its lifetime is
      // tracked here for the whole operation.
      pendingExact: 0,
      failed: new Map(),
      attemptSeq: 0,
      guardPending: false,
      terminal: false,
      exitListener: null,
      // True only while `installExitListener` is inside its synchronous `process.on` call. Kept
      // separate from `exitListener` (the published reference) and from debt: it lets a nested
      // removal be suppressed rather than clearing a reference that is not attached yet.
      installing: false,
    };
    S.PRIVATE.set(this, state);
    // Public compatibility views only; authority lives in `state` and is never the
    // caller's object graph.
    this.descriptor = preleaseLoan.authorityCopy(authority);
    this.owner = requester;
    this.options = { ...options };
    this.available = validated.available.map((item) => ({ ...item, owner: preleaseLoan.identityCopy(item.owner) }));
    this.capacity = state.capacity;
    this.memoryBytes = state.memoryBytes;
    this.excludedPorts = new Set(authority.excludedPorts || []);
  }

  held() { return preleaseLoan.privateState(this).leases.size; }

  // Synchronous opportunistic borrow, approved arguments only.
  borrowUpTo({ max = 1, memoryBytes = 0, exclusive = null, signal } = {}) {
    const state = preleaseLoan.privateState(this);
    if (state.terminal) throw pvalidateDescriptor.admissionError(S.CODE.OWNER_CLOSED, 'nested slot reservation owner is closed');
    return preleaseLoan.attemptBorrow(state, {
      max, memoryBytes, exclusive, exact: false, signal, requester: state.requester,
    });
  }

  async acquire({ resource, exclusive = null, signal } = {}) {
    const state = preleaseLoan.privateState(this);
    // The closed check first, then the old strict CPU/memory validation.
    if (state.terminal) throw pvalidateDescriptor.admissionError(S.CODE.OWNER_CLOSED, 'nested slot reservation owner is closed');
    const requested = resource?.cpuSlots || 1;
    const requestedMemory = resource?.memoryBytes || 0;
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > state.capacity) {
      throw new Error(`nested slot reservation requests ${requested} CPU slots but ancestor capacity is ${state.capacity}`);
    }
    if (!Number.isSafeInteger(requestedMemory) || requestedMemory < 0 || requestedMemory > state.memoryBytes) {
      throw new Error(`nested slot reservation requests ${requestedMemory} bytes but ancestor reservation covers ${state.memoryBytes}`);
    }
    const raw = await acquireExact.acquireExactOf(state, { max: requested, memoryBytes: requestedMemory, exclusive, signal });
    const wrapped = {
      slot: raw.slots[0],
      slots: raw.slots,
      ports: raw.ports[0],
      resource: raw.resource,
      descriptor: raw.descriptor,
      release: raw.release,
    };
    const waiter = S.LOGICAL_RELEASE_WAITERS.get(raw);
    if (waiter) preleaseLoan.registerLogicalReleaseGrant(wrapped, waiter);
    return wrapped;
  }

  releaseAll() {
    let complete = true;
    for (const loan of [...preleaseLoan.privateState(this).leases]) if (!loan.release()) complete = false;
    return complete;
  }

  snapshotRecovery() {
    const state = S.PRIVATE.get(this);
    return state ? preleaseLoan.recoverySnapshot(state) : { ok: true, pending: [], guardPending: false };
  }

  retryFailedBorrows() {
    const state = S.PRIVATE.get(this);
    if (!state) return { ok: true, pending: [], guardPending: false };
    try {
      preleaseLoan.retryFailedBorrowsOf(state);
    } catch {
      /* never throws by contract */
    }
    return preleaseLoan.recoverySnapshot(state);
  }

  close() {
    const state = S.PRIVATE.get(this);
    if (!state) return { ok: true, reason: null, recovery: { ok: true, pending: [], guardPending: false } };
    if (state.terminal) return { ok: true, reason: null, recovery: preleaseLoan.recoverySnapshot(state) };
    // Refuse for the WHOLE operation, before any other cleanup or terminal transition.
    if (state.pendingExact > 0 || state.acquiring.size > 0) {
      return { ok: false, reason: 'active-acquisition', recovery: preleaseLoan.recoverySnapshot(state) };
    }
    if (state.leases.size > 0) return { ok: false, reason: 'active-loans', recovery: preleaseLoan.recoverySnapshot(state) };
    preleaseLoan.retryFailedBorrowsOf(state);
    if (state.failed.size > 0) return { ok: false, reason: 'cleanup-pending', recovery: preleaseLoan.recoverySnapshot(state) };
    if (state.guardPending) return { ok: false, reason: 'guard-uncertain', recovery: preleaseLoan.recoverySnapshot(state) };
    const teardown = preleaseLoan.safeGuardClose(state);
    if (!teardown.ok) {
      state.guardPending = true;
      preleaseLoan.syncExitListener(state);
      return { ok: false, reason: 'guard-uncertain', recovery: preleaseLoan.recoverySnapshot(state) };
    }
    state.terminal = true;
    preleaseLoan.syncExitListener(state);
    return { ok: true, reason: null, recovery: preleaseLoan.recoverySnapshot(state) };
  }
};

S.__module.exports = {
  DESCRIPTOR_ENV, VERSION, descriptorFromGrant: acquireExact.descriptorFromGrant, withExcludedPorts: acquireExact.withExcludedPorts, encodeDescriptor: acquireExact.encodeDescriptor, decodeDescriptor: acquireExact.decodeDescriptor, getLogicalReleaseWaiter: preleaseLoan.getLogicalReleaseWaiter,
  validateDescriptor: pvalidateDescriptor.validateDescriptor, borrowReservation: acquireExact.borrowReservation, acquireExactReservation: acquireExact.acquireExactReservation, DelegatedSlotBroker: S.DelegatedSlotBroker, isDescendantOf: pvalidateDescriptor.isDescendantOf,
  markerPath: pvalidateDescriptor.markerPath, portsForSlot: pvalidateDescriptor.portsForSlot, ownerIdentity: pvalidateDescriptor.ownerIdentity, sameIdentity: pvalidateDescriptor.sameIdentity,
};