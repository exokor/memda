'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const DEEP_COVERAGE_LEVELS = 12;
const F_ADMIT_MAX_SLOT_ROWS = 32;
const F_ADMIT_RUNAWAY_READ_GUARD = 3;



function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'with-test-slots-'));
}

// Every artifact root the wrapper creates carries a
// `producer.json` sibling with EXACTLY these seven fields -- a stale root on the
// host is attributed to the code that wrote it, and a missing stamp attributes
// it to pre-change code. `result.json` is deliberately not part of this
// contract (its digest is gate evidence).
function assertProducerStamp(stampPath, gateInvocation) {
  assert.equal(fs.existsSync(stampPath), true, `producer.json exists at ${stampPath}`);
  const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
  assert.deepEqual(Object.keys(stamp).sort(),
    ['createdAt', 'cwd', 'gateInvocation', 'pid', 'producer', 'receiptRootPolicy', 'version'],
    'the stamp carries exactly the documented fields');
  assert.equal(stamp.version, 1);
  assert.equal(stamp.producer, 'with-test-slots');
  assert.equal(stamp.receiptRootPolicy, 2);
  assert.equal(stamp.gateInvocation, gateInvocation);
  assert.equal(stamp.cwd, process.cwd(), 'the stamp records the producer process cwd');
  assert.equal(stamp.pid, process.pid, 'the stamp records the producer pid');
  assert.equal(typeof stamp.createdAt, 'string');
  assert.equal(Number.isNaN(Date.parse(stamp.createdAt)), false, 'createdAt is an ISO timestamp');
}

// EXPLICITLY SYNTHETIC logical-authority world: the owner.json records are written by
// hand, never by the physical producer, so nothing here proves what HostSlotBroker
// actually stamps. A fixture that claims a REAL grant must go through the producer
// instead (see the "producer:" case below, which reads the producer's own bytes).
function nestedDescriptor(tmpRoot, slots = [0, 1], since = new Date().toISOString()) {
  // Canonical root: the owner resolves its broker directory through the realpath
  // seam, so a /var -> /private/var alias must not desync a fixture predicate from
  // the canonical pool path the owner actually uses.
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = path.join(fs.realpathSync(tmpRoot), 'slots');
  // Physical records carry the V2 producer tag: the logical owner validates the
  // ACTUAL stamp, never a descriptor-copied tag.
  const root = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since, resource: { memoryBytes: 512 }, delegationVersion: S.VERSION };
  for (const slot of slots) {
    const slotDir = path.join(dir, String(slot));
    fs.mkdirSync(slotDir, { recursive: true });
    fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(root));
  }
  return { version: S.VERSION, dir, root: { issuer: root, slots: slots.map((slot) => ({ slot, owner: root, memoryBytes: 512, delegationVersion: S.VERSION })) }, chain: [], reservationCoverage: { cpuSlots: slots.length, memoryBytes: slots.length * 512 } };
}

function ownerOptions(options) {
  const picked = {};
  for (const key of S.OWNER_OPTION_KEYS) if (options[key] !== undefined) picked[key] = options[key];
  return picked;
}

// Test-only tracked owner: the production owner instance a raw fixture call must
// name. It is bound to the SAME descriptor/filesystem/owner authority as the call
// and is recorded in `sink` so the fixture releases and closes it in `finally`.
// There is deliberately no production fallback: an unowned raw borrow refuses.
function trackedOwner({ descriptor, owner, mutationGuardFactory = S.pureMutationGuardFactory, sink, ...options }) {
  const instance = new S.DelegatedSlotBroker({ descriptor, owner, ...ownerOptions(options), mutationGuardFactory });
  sink?.push(instance);
  return instance;
}

// Raw fixture borrow WITH its tracked owner. Positive-path convenience only: the
// negative controls below construct their owner explicitly so a constructor refusal
// can never stand in for (or conceal) the refusal under test.
function rawBorrow(descriptor, { owner, sink, mutationGuardFactory, ...options }) {
  const instance = trackedOwner({
    descriptor, owner, sink, mutationGuardFactory: mutationGuardFactory || S.pureMutationGuardFactory, ...ownerOptions(options),
  });
  return S.borrowReservation(descriptor, { ...options, owner, recoveryOwner: instance });
}

function rawAcquireExact(descriptor, { owner, sink, mutationGuardFactory, ...options }) {
  const instance = trackedOwner({
    descriptor, owner, sink, mutationGuardFactory: mutationGuardFactory || S.pureMutationGuardFactory, ...ownerOptions(options),
  });
  return S.acquireExactReservation(descriptor, { ...options, owner, recoveryOwner: instance });
}

// Fixture teardown for every tracked owner: release what it holds, reconcile failed
// claims, then close it so no exit callback or retained ownership survives.
function closeTrackedOwners(sink) {
  for (const instance of sink || []) {
    try { instance.releaseAll(); } catch { /* private-world cleanup only */ }
    try { instance.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { instance.close(); } catch { /* private-world cleanup only */ }
  }
}

function fakeAncestorMap(entries) {
  const parents = new Map(entries);
  return (pid) => parents.get(pid) ?? null;
}

function errnoError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

// Fails only for the exact path a scenario armed; every other call reaches the
// real fs untouched.
function markerFaultFs(faults) {
  return {
    ...fs,
    readFileSync(target, ...args) {
      if (faults.read && String(target) === faults.read.path) throw errnoError(faults.read.code, 'injected marker owner read failure');
      return fs.readFileSync(target, ...args);
    },
    lstatSync(target, ...args) {
      if (faults.lstat && String(target) === faults.lstat.path) throw errnoError(faults.lstat.code, 'injected marker directory lstat failure');
      return fs.lstatSync(target, ...args);
    },
  };
}

function readMarkerBytes(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function thrownBy(fn) {
  try { fn(); return null; } catch (error) { return error; }
}

function runGuardSeamProbe({ label, fsImpl }) {
  const tmpRoot = makeTmpDir();
  const calls = { factory: 0, callback: 0 };
  const sentinel = new Error(`${label}: the database factory must never be reached`);
  sentinel.code = 'SEAM_PROBE_SENTINEL';
  const guard = S.createLogicalMutationGuard({
    poolDir: path.join(tmpRoot, 'delegations', `100-${'a'.repeat(32)}`),
    fsImpl,
    databaseFactory: () => { calls.factory += 1; throw sentinel; },
  });
  const thrown = thrownBy(() => guard.tryRun(() => { calls.callback += 1; return 'never'; }));
  return { tmpRoot, calls, sentinel, thrown };
}

// Non-throwing reader for the owner's recovery summary, so a missing or non-array
// field is an assertion failure with a message instead of a TypeError in the body.
function recoveryView(result) {
  return {
    ok: Boolean(result) && result.ok === true,
    pending: Array.isArray(result && result.pending) ? result.pending.length : null,
    guardPending: Boolean(result) && result.guardPending === true,
  };
}

// Counts the ONLY operations that can publish a canonical logical claim: the
// staging-directory rename into the issuer pool and the owner.json write inside it.
// Reads are counted separately and are never the evidence -- descriptor validation
// legitimately reads an owner stamp, and a refusal that happens before publication
// may still read. `removals` counts SUCCESSFUL removals of one exact canonical
// marker path (the "reconciled exactly once" proof); an injected refusal on that
// same path is counted as a refusal instead, never as a removal.
function claimCountingFs(poolDir, fault = {}) {
  const calls = { renames: 0, writes: 0, reads: 0, removals: 0, refusals: 0 };
  const underPool = (target) => String(target).startsWith(`${poolDir}${path.sep}`);
  const isOwnerFile = (target) => path.basename(String(target)) === 'owner.json';
  return {
    calls,
    shim: {
      ...fs,
      readFileSync(target, ...args) { calls.reads += 1; return fs.readFileSync(target, ...args); },
      writeFileSync(target, ...args) {
        if (isOwnerFile(target) && underPool(path.dirname(String(target)))) calls.writes += 1;
        return fs.writeFileSync(target, ...args);
      },
      renameSync(from, to, ...args) {
        if (underPool(to)) calls.renames += 1;
        return fs.renameSync(from, to, ...args);
      },
      rmSync(target, ...args) {
        if (fault.armed && String(target) === fault.path) {
          calls.refusals += 1;
          throw errnoError(fault.code || 'EACCES', 'injected refusal of a canonical logical marker removal');
        }
        const result = fs.rmSync(target, ...args);
        if (String(target) === fault.path) calls.removals += 1;
        return result;
      },
    },
  };
}

// Test double: the REAL pure guard underneath, with the caller's
// rollback confirmation deliberately lost AFTER the underlying mutex has actually
// released (never a supposedly still-held lock). It implements the whole existing
// guard API -- poolDir, tryRun, assertCurrent, snapshot, retryTeardown, close -- and
// opens no SQLite and spawns no child, so the owner under test cannot tell it apart
// from the seam it injects in production.
function createLostConfirmationGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  const uncertain = () => ({ ok: false, transactionPending: true, closePending: false });
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      // Uncertain teardown refuses the next guarded operation BEFORE running it, exactly
      // like the real guard's transactionPending/closePending refusal. The loss itself is
      // still injected only AFTER an underlying call really completed (below).
      if (state.pending) throw guardCleanupError();
      const result = inner.tryRun(callback);      // the mutex really releases here
      if (state.armed && result && result.entered) {
        state.armed = false;
        state.pending = true;
        throw guardCleanupError();
      }
      return result;
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot() {
      const observed = inner.snapshot();
      return state.pending ? { ...observed, transactionPending: true } : observed;
    },
    retryTeardown() {
      if (!state.pending) return inner.retryTeardown();
      if (!state.healed) return uncertain();
      state.pending = false;
      return inner.retryTeardown();
    },
    close() {
      if (state.pending && !state.healed) return uncertain();
      state.pending = false;
      return inner.close();
    },
  };
}

function guardCleanupError() {
  const error = new Error('injected: the logical mutation guard could not prove its rollback');
  error.code = CODE_GUARD_CLEANUP;
  return error;
}

// ---------------------------------------------------------------------------
// Logical OWNER correction batch (tests-only). These pin the spec edges the first
// source patch left uncovered and are authored RED: several assertions below are
// expected to fail against the current source (each failing assertion names the
// uncovered edge). Nothing here runs real SQLite, spawns a child, binds a port, or
// emits/exits a process; every world is a private canonical os.tmpdir() fixture with
// the reviewed pure guard injected through `mutationGuardFactory`.
// ---------------------------------------------------------------------------

// A pure-guard wrapper for the "primary escapes while confirmation is lost" edge: the
// underlying mutex REALLY releases, the ORIGINAL error escapes `tryRun` unchanged, and
// the wrapper reports unproved teardown through the guard's own observation surface.
// It implements the whole existing guard API and opens no SQLite and spawns no child.
function createLostConfirmationOnThrowGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  const uncertain = () => ({ ok: false, transactionPending: true, closePending: false });
  const pending = () => state.lost === true || state.guardOnly === true;
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      // Uncertain teardown refuses the next guarded operation UNTIL an explicit
      // retryTeardown() proves it: a set `healed` flag alone never reopens the lock.
      if (pending()) throw guardCleanupError();
      try {
        return inner.tryRun((token) => {
          state.activeToken = token;
          try {
            return callback(token);
          } finally {
            state.activeToken = null;
          }
        });
      } catch (error) {
        state.lost = true;                 // rollback proof lost; the PRIMARY still escapes
        throw error;
      }
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot() {
      const observed = inner.snapshot();
      return pending() ? { ...observed, transactionPending: true } : observed;
    },
    retryTeardown() {
      if (!pending()) return inner.retryTeardown();
      if (!state.healed) return uncertain();
      state.lost = false;
      state.guardOnly = false;
      return inner.retryTeardown();
    },
    close() {
      if (pending() && !state.healed) return uncertain();
      state.lost = false;
      state.guardOnly = false;
      return inner.close();
    },
  };
}

// A signal whose `aborted` observation throws a FROZEN primary once the canonical
// marker for this attempt really exists on disk: the failure therefore happens AFTER
// the first publication, inside the guarded callback.
function frozenPrimaryAfterPublication(markerDir) {
  const primary = new Error('injected frozen primary after the first canonical publication');
  primary.code = 'INJECTED_PRIMARY';
  Object.freeze(primary);
  const reads = { count: 0 };
  return {
    primary,
    reads,
    signal: {
      get aborted() {
        reads.count += 1;
        if (fs.existsSync(path.join(markerDir, 'owner.json'))) throw primary;
        return false;
      },
      addEventListener() {},
      removeEventListener() {},
    },
  };
}

// ---------------------------------------------------------------------------
// Logical OWNER proof batch (tests-only). These pin the remaining bounded
// edges; they are authored RED where the current owner does not yet honour them.
// Private canonical worlds, fake-alive owners, fake ancestry, reviewed pure guard.
// ---------------------------------------------------------------------------

// A guard double whose snapshot can be made NOT to be a literal boolean proof, whose
// teardown/close can disagree with the live proof, and which captures the error escaping
// the guarded callback. The underlying pure mutex really releases.
function proofGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      if (state.pending) throw guardCleanupError();
      let result;
      try {
        result = inner.tryRun((token) => {
          state.activeToken = token;
          try { return callback(token); } finally { state.activeToken = null; }
        });
      } catch (error) {
        state.lastError = error;
        throw error;
      }
      if (state.arm && result && result.entered === true) { state.arm = false; state.pending = true; }
      return result;
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot() {
      const observed = inner.snapshot();
      if (!state.pending) return observed;
      // Model the flags EXPLICITLY: drop both properties, then assign only what the
      // variant supplies, so a missing/null/'false' flag is really missing from the proof.
      const merged = { ...observed };
      delete merged.transactionPending;
      delete merged.closePending;
      return { ...merged, ...state.flags };
    },
    retryTeardown() {
      state.teardownCalls += 1;
      if (!state.pending) return inner.retryTeardown();
      if (state.teardownMode === 'okButPending') return { ok: true, transactionPending: true, closePending: false };
      if (state.teardownMode === 'okCleanButLivePending') return { ok: true, transactionPending: false, closePending: false };
      if (state.healed) { state.pending = false; return inner.retryTeardown(); }
      return { ok: false, transactionPending: true, closePending: false };
    },
    close() {
      state.closeCalls += 1;
      if (state.closeMode === 'okWhilePending' && state.pending) {
        // Claims success while the LIVE proof is still pending.
        return { ok: true, transactionPending: false, closePending: false };
      }
      if (state.pending && !state.healed) return { ok: false, transactionPending: true, closePending: false };
      state.pending = false;
      return inner.close();
    },
  };
}

function proofState(overrides = {}) {
  return Object.assign({
    arm: false, pending: false, healed: false, flags: {}, teardownMode: 'real', closeMode: 'real',
    activeToken: null, lastError: null, teardownCalls: 0, closeCalls: 0,
  }, overrides);
}

function deepCoverageChain() {
  const root = { cpuSlots: 4, memoryBytes: 4096, ports: false };
  let cursor = root;
  for (let level = 0; level < DEEP_COVERAGE_LEVELS; level += 1) {
    cursor.reservationCoverage = { level, memoryBytes: 4096 - level, ports: false, nested: { leaf: `L${level}` } };
    cursor = cursor.reservationCoverage;
  }
  return { root, leaf: cursor };
}

function coverageNodeAt(value, levels = DEEP_COVERAGE_LEVELS) {
  let node = value;
  for (let level = 0; level < levels; level += 1) {
    if (!node || typeof node !== 'object') return null;
    node = node.reservationCoverage;
  }
  return node && typeof node === 'object' ? node : null;
}

// Rebuilds a value with reversed key insertion order at every level (deep-equal, different order).
function reorderKeysDeep(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => reorderKeysDeep(entry));
  const out = {};
  for (const key of Object.keys(value).reverse()) out[key] = reorderKeysDeep(value[key]);
  return out;
}

// ---------------------------------------------------------------------------
// Logical OWNER proof batch, part 4 (tests-only): the last two bounded contract
// misses — an unknown POST-proof after a successful acquisition, and an unreadable
// close/teardown proof (a frozen primary thrown from a result getter). Real production
// owner, reviewed pure guard, private canonical worlds; no source pin.
// ---------------------------------------------------------------------------

// A pure guard whose result objects can be replaced by an "unreadable proof" object whose
// `ok` getter throws a frozen primary, and whose retryTeardown/close can be told to hand
// that object back instead of a real result.
function unreadableProofGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  const unreadable = () => Object.defineProperty({}, 'ok', {
    get() { throw state.primary; },
    enumerable: false,
    configurable: false,
  });
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      if (state.pending) throw guardCleanupError();
      return inner.tryRun(callback);
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot() {
      const observed = inner.snapshot();
      if (!state.pending) return observed;
      const merged = { ...observed };
      delete merged.transactionPending;
      delete merged.closePending;
      return { ...merged, ...state.flags };
    },
    retryTeardown() {
      state.teardownCalls += 1;
      if (state.unreadable && state.pending) return unreadable();
      if (!state.pending) return inner.retryTeardown();
      if (!state.healed) return { ok: false, transactionPending: true, closePending: false };
      state.pending = false;
      return inner.retryTeardown();
    },
    close() {
      state.closeCalls += 1;
      if (state.unreadable && state.pending) return unreadable();
      if (state.pending && !state.healed) return { ok: false, transactionPending: true, closePending: false };
      state.pending = false;
      return inner.close();
    },
  };
}

function unreadableProofState() {
  return {
    pending: false, healed: false, unreadable: false, flags: { transactionPending: true, closePending: false },
    teardownCalls: 0, closeCalls: 0,
    primary: Object.freeze(Object.assign(new Error('injected unreadable guard proof'), { code: 'INJECTED_UNREADABLE_PROOF' })),
  };
}

// ---------------------------------------------------------------------------
// Logical OWNER proof batch, part 5 (tests-only): the original outcome-exception
// edge. A recovery pass whose CURRENT tryRun throws (before the callback runs) while the
// live proof is clean must report the CURRENT outcome ('threw') and count that attempt —
// it can never keep the historical 'busy'/'foreign' of an earlier pass.
// ---------------------------------------------------------------------------

function throwingTryRunGuard({ poolDir, state }) {
  const inner = S.createPureLogicalMutationGuard({ poolDir });
  return {
    poolDir: inner.poolDir,
    innerSnapshot: () => inner.snapshot(),
    tryRun(callback) {
      // Thrown BEFORE the callback runs, with the live proof still clean.
      if (state.mode === 'throw') throw state.primary;
      return inner.tryRun(callback);
    },
    assertCurrent(token) { return inner.assertCurrent(token); },
    snapshot: () => inner.snapshot(),
    retryTeardown: () => inner.retryTeardown(),
    close: () => inner.close(),
  };
}

function makeLogicalReleaseDiagnosticWorld(t, { mainSlots = 1, guardMode = 'pure' } = {}) {
  const tmpRoot = fs.realpathSync(makeTmpDir());
  const owners = [];
  const behavior = {
    notEntered: 0,
    throwNext: 0,
    throwValue: Object.freeze(Object.assign(new Error('SECRET_RELEASE_SECTION_FAILURE'), { code: 'SECRET_SECTION' })),
    reenterNext: false,
    callbackStartedNotEntered: 0,
    nestedRelease: null,
  };
  const proof = proofState();
  const fsCounts = { readFileSync: 0, lstatSync: 0, statSync: 0, realpathSync: 0, existsSync: 0 };
  const guardCounts = { tryRun: 0, assertCurrent: 0, snapshot: 0, retryTeardown: 0, close: 0 };
  const world = {
    tmpRoot, owners, behavior, proof, fsCounts, guardCounts, rmFault: null,
    foreignSlots: [], markerBytes: new Map(), cleanupProven: false,
  };
  world.heal = () => {
    behavior.notEntered = 0;
    behavior.throwNext = 0;
    behavior.reenterNext = false;
    behavior.callbackStartedNotEntered = 0;
    behavior.positiveReasonGetter = false;
    if (world.rmFault) world.rmFault = null;
    proof.healed = true;
    if (typeof world.markerFile === 'function') {
      for (const slot of world.foreignSlots) {
        if (fs.existsSync(world.markerFile(slot))) fs.writeFileSync(world.markerFile(slot), world.markerBytes.get(slot));
      }
    }
    world.foreignSlots = [];
  };
  world.cleanup = () => cleanupLogicalReleaseDiagnosticWorld(world);
  t.after(() => {
    assert.equal(world.cleanup(), true, 'private release-diagnostic fixture closes positively before removing its world');
  });

  try {
    const fsImpl = {
      ...fs,
      readFileSync(target, ...args) { fsCounts.readFileSync += 1; return fs.readFileSync(target, ...args); },
      lstatSync(target, ...args) { fsCounts.lstatSync += 1; return fs.lstatSync(target, ...args); },
      statSync(target, ...args) { fsCounts.statSync += 1; return fs.statSync(target, ...args); },
      realpathSync(target, ...args) { fsCounts.realpathSync += 1; return fs.realpathSync(target, ...args); },
      existsSync(target) { fsCounts.existsSync += 1; return fs.existsSync(target); },
      rmSync(target, ...args) {
        if (world.rmFault && String(target) === world.rmFault.path) {
          world.rmFault.calls += 1;
          throw Object.freeze(Object.assign(new Error('SECRET_RELEASE_REMOVE_FAILURE'), { code: world.rmFault.code || 'EACCES' }));
        }
        return fs.rmSync(target, ...args);
      },
    };
    world.fsImpl = fsImpl;
    const descriptor = nestedDescriptor(tmpRoot, [0, 1, 2]);
    const owner = { pid: 200, ppid: 100 };
    const parentOf = fakeAncestorMap([[100, 1], [200, 100]]);
    const mutationGuardFactory = ({ poolDir }) => {
      const inner = guardMode === 'proof'
        ? proofGuard({ poolDir, state: proof })
        : S.createPureLogicalMutationGuard({ poolDir, fsImpl });
      return {
        poolDir: inner.poolDir,
        tryRun(callback) {
          guardCounts.tryRun += 1;
          if (behavior.reenterNext && world.grant) {
            behavior.reenterNext = false;
            behavior.nestedRelease = world.grant.release();
            return { entered: false, reason: 'busy' };
          }
          if (behavior.notEntered > 0) {
            behavior.notEntered -= 1;
            return { entered: false, reason: 'busy' };
          }
          if (behavior.callbackStartedNotEntered > 0) {
            behavior.callbackStartedNotEntered -= 1;
            const outcome = inner.tryRun(callback);
            if (outcome && outcome.entered === true) return { entered: false, reason: 'busy' };
            return outcome;
          }
          if (behavior.throwNext > 0) {
            behavior.throwNext -= 1;
            throw behavior.throwValue;
          }
          const outcome = inner.tryRun(callback);
          if (behavior.positiveReasonGetter && outcome?.entered === true) {
            return Object.defineProperty({ entered: true, value: outcome.value }, 'reason', {
              get() { throw new Error('SECRET_UNUSED_POSITIVE_REASON'); },
            });
          }
          return outcome;
        },
        assertCurrent(token) { guardCounts.assertCurrent += 1; return inner.assertCurrent(token); },
        snapshot() { guardCounts.snapshot += 1; return inner.snapshot(); },
        retryTeardown() { guardCounts.retryTeardown += 1; return inner.retryTeardown(); },
        close() { guardCounts.close += 1; return inner.close(); },
      };
    };
    const tracked = trackedOwner({
      descriptor, owner, parentOf, kill: () => {}, fsImpl, mutationGuardFactory, sink: owners,
    });
    world.owner = tracked;
    world.descriptor = descriptor;
    world.marker = (slot) => S.markerPath(descriptor.dir, descriptor.root.issuer, slot);
    world.markerFile = (slot) => path.join(world.marker(slot), 'owner.json');
    world.restoreMarker = (slot) => fs.writeFileSync(world.markerFile(slot), world.markerBytes.get(slot));
    world.grant = tracked.borrowUpTo({ max: mainSlots });
    world.sibling = tracked.borrowUpTo({ max: 1 });
    world.markerBytes = new Map([...world.grant.slots, ...world.sibling.slots].map((slot) => [
      slot,
      fs.readFileSync(world.markerFile(slot)),
    ]));
    return world;
  } catch (error) {
    // A setup failure is the primary outcome. Remove the known private world only
    // if any constructed tracked owner proves its loans and guard are closed.
    try { cleanupLogicalReleaseDiagnosticWorld(world); } catch { /* preserve the setup exception */ }
    throw error;
  }
}

function cleanupLogicalReleaseDiagnosticWorld(world) {
  try { world.heal?.(); } catch { /* cleanup remains bounded and cannot replace setup assertions */ }
  let closureProven = true;
  for (const owner of world.owners || []) {
    try {
      if (owner.releaseAll() !== true) closureProven = false;
      const recovered = owner.retryFailedBorrows();
      if (!recovered || recovered.ok !== true || recovered.pending.length !== 0 || recovered.guardPending !== false) closureProven = false;
      if (owner.held() !== 0) closureProven = false;
      const closed = owner.close();
      if (!closed || closed.ok !== true || closed.reason !== null
          || closed.recovery?.ok !== true || closed.recovery.pending.length !== 0 || closed.recovery.guardPending !== false) {
        closureProven = false;
      }
    } catch {
      closureProven = false;
    }
  }
  if (closureProven) {
    try {
      fs.rmSync(world.tmpRoot, { recursive: true, force: true });
      world.cleanupProven = true;
    } catch { /* retain the world if teardown/removal did not complete */ }
  }
  return world.cleanupProven;
}

function logicalReleaseDiagnosticCounts(world) {
  return { fs: { ...world.fsCounts }, guard: { ...world.guardCounts } };
}

function installLogicalReleaseNoteProbe(world, { onNote = null, throwOnNote = false } = {}) {
  const originalWriteSync = fs.writeSync;
  const originalWrite = fs.write;
  const originalStderrWrite = process.stderr.write;
  const notes = [];
  const writeEffects = [];
  const probe = { notes, writeEffects, asyncFsWrites: 0, asyncStderrWrites: 0 };
  let inNoteCallback = false;
  fs.writeSync = function (...args) {
    const [fd, data, offset, length] = args;
    const bytes = Buffer.isBuffer(data)
      ? data.subarray(Number.isInteger(offset) ? offset : 0, Number.isInteger(length) ? (Number.isInteger(offset) ? offset : 0) + length : undefined)
      : Buffer.from(String(data));
    const text = bytes.toString('utf8');
    if (fd === 2 && text.startsWith('[logical-release-note]')) {
      const before = logicalReleaseDiagnosticCounts(world);
      notes.push(text);
      if (onNote && !inNoteCallback) {
        inNoteCallback = true;
        try { onNote(); } finally { inNoteCallback = false; }
      }
      writeEffects.push({ before, after: logicalReleaseDiagnosticCounts(world) });
      if (throwOnNote) throw Object.freeze(Object.assign(new Error('SECRET_RELEASE_NOTE_WRITE_FAILURE'), { code: 'SECRET_NOTE_WRITE' }));
      return bytes.length;
    }
    return originalWriteSync.apply(this, args);
  };
  fs.write = function (...args) {
    probe.asyncFsWrites += 1;
    return originalWrite.apply(this, args);
  };
  process.stderr.write = function (...args) {
    probe.asyncStderrWrites += 1;
    return originalStderrWrite.apply(this, args);
  };
  probe.restore = () => {
    fs.writeSync = originalWriteSync;
    fs.write = originalWrite;
    process.stderr.write = originalStderrWrite;
  };
  return probe;
}

function logicalReleaseGrantSnapshot(grant) {
  return {
    granted: grant.granted,
    slots: [...grant.slots],
    ports: [...grant.ports],
    resource: structuredClone(grant.resource),
    exclusive: structuredClone(grant.exclusive),
    descriptor: structuredClone(grant.descriptor),
    release: grant.release,
  };
}

function assertLogicalReleaseGrantUnchanged(grant, before) {
  assert.equal(grant.granted, before.granted);
  assert.deepEqual(grant.slots, before.slots);
  assert.deepEqual(grant.ports, before.ports);
  assert.deepEqual(grant.resource, before.resource);
  assert.deepEqual(grant.exclusive, before.exclusive);
  assert.deepEqual(grant.descriptor, before.descriptor);
  assert.equal(grant.release, before.release);
}

function assertLogicalReleaseNote(probe, reason) {
  assert.deepEqual(probe.notes, [`[logical-release-note] reason=LREL_${reason}\n`]);
  assert.doesNotMatch(probe.notes.join(''), /SECRET_RELEASE_|SECRET_SECTION/);
  assert.equal(probe.asyncFsWrites, 0, 'release diagnostics never use async fs.write');
  assert.equal(probe.asyncStderrWrites, 0, 'release diagnostics never use async stderr');
  for (const effect of probe.writeEffects) {
    assert.deepEqual(effect.after, effect.before, 'the diagnostic write itself causes no extra reads or guard calls');
  }
}

function runLogicalReleaseNoteCell(t, { reason, configure = null, onNote = null, throwOnNote = false, mode = 'pure' }) {
  const world = makeLogicalReleaseDiagnosticWorld(t, { guardMode: mode, mainSlots: reason === 'CLAIM_MIXED' ? 2 : 1 });
  let probe = null;
  const exitCodeBefore = Object.getOwnPropertyDescriptor(process, 'exitCode') || null;
  try {
    configure?.(world);
    const grantBefore = logicalReleaseGrantSnapshot(world.grant);
    const siblingBytes = fs.readFileSync(world.markerFile(world.sibling.slots[0]));
    probe = installLogicalReleaseNoteProbe(world, { onNote, throwOnNote });
    const beforeFirstRelease = logicalReleaseDiagnosticCounts(world);
    const first = world.grant.release();
    const afterFirstRelease = logicalReleaseDiagnosticCounts(world);
    assert.equal(first, false, `${reason}: the initial negative release stays false`);
    assertLogicalReleaseNote(probe, reason);
    if (reason === 'SECTION_NOT_ENTERED' || reason === 'SECTION_THREW') {
      assert.equal(afterFirstRelease.guard.tryRun - beforeFirstRelease.guard.tryRun, 1,
        `${reason}: exactly one existing guarded attempt occurs`);
      assert.equal(afterFirstRelease.guard.snapshot - beforeFirstRelease.guard.snapshot, 1,
        `${reason}: exactly one existing post-outcome snapshot occurs`);
      for (const method of ['assertCurrent', 'retryTeardown', 'close']) {
        assert.equal(afterFirstRelease.guard[method], beforeFirstRelease.guard[method],
          `${reason}: diagnostic adds no ${method} call`);
      }
      assert.deepEqual(afterFirstRelease.fs, beforeFirstRelease.fs,
        `${reason}: diagnostic adds no filesystem read`);
    }
    assertLogicalReleaseGrantUnchanged(world.grant, grantBefore);
    assert.equal(world.owner.held(), 2, `${reason}: the successful loans remain held during diagnosis`);
    for (const slot of world.grant.slots) {
      const remains = reason !== 'GUARD_PROOF_UNVERIFIED';
      assert.equal(fs.existsSync(world.markerFile(slot)), remains,
        `${reason}: marker presence remains the independent filesystem fact`);
    }
    assert.equal(fs.readFileSync(world.markerFile(world.sibling.slots[0]), 'utf8'), siblingBytes.toString('utf8'),
      `${reason}: diagnosis leaves the untouched sibling marker unchanged`);

    const second = world.grant.release();
    assert.equal(second, false, `${reason}: repeating the faulted release remains false`);
    assert.deepEqual(probe.notes, [`[logical-release-note] reason=LREL_${reason}\n`],
      `${reason}: the same private loan emits no second note`);

    world.heal();
    assert.equal(world.grant.release(), true, `${reason}: the same grant releases after the fault is healed`);
    assert.equal(world.grant.release(), true, `${reason}: the completed grant remains idempotent`);
    assert.deepEqual(probe.notes, [`[logical-release-note] reason=LREL_${reason}\n`]);
    assertLogicalReleaseGrantUnchanged(world.grant, grantBefore);
    assert.equal(world.owner.held(), 1, `${reason}: only the primary loan was released`);
    assert.equal(fs.readFileSync(world.markerFile(world.sibling.slots[0]), 'utf8'), siblingBytes.toString('utf8'),
      `${reason}: releasing the primary never releases its sibling`);
    assert.equal(world.sibling.release(), true);
    assert.equal(world.owner.held(), 0);
    assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'exitCode') || null, exitCodeBefore,
      'the diagnostic does not mutate process.exitCode');
  } finally {
    probe?.restore();
  }
}

// The contract's version-1 shape assertion: the exact allowlist, in the exact declared order, with
// numeric metadata only as validated nonnegative safe integers (null when unknown), a frozen value,
// and every unretained slot counted rather than silently dropped.
function assertLogicalAdmissionDiagnostic(details, { requestedCpu, requestedMemoryBytes, slotCount }) {
  assert.ok(details && typeof details === 'object', 'the terminal timeout carries the retained logical diagnostic');
  assert.equal(Object.isFrozen(details), true, 'the diagnostic is an immutable value');
  assert.deepEqual(Object.keys(details), S.F_ADMIT_DIAGNOSTIC_KEYS, 'exactly the version-1 allowlist is retained, in contract order');
  assert.equal(details.version, 1);
  assert.equal(details.observationsAtomic, false, 'the observation is point-in-time, never an atomic availability proof');
  assert.equal(typeof details.guardPending, 'boolean', 'the guard flag is a literal boolean');
  assert.ok(S.F_ADMIT_RETRIED_CODES.includes(details.lastCode),
    `lastCode names one of the two retried admission codes, got ${JSON.stringify(details.lastCode)}`);
  for (const key of S.F_ADMIT_COUNTER_KEYS) {
    assert.ok(Number.isSafeInteger(details[key]) && details[key] >= 0,
      `${key} is a validated nonnegative safe integer, got ${JSON.stringify(details[key])}`);
  }
  assert.equal(details.requestedCpu, requestedCpu, 'the requested CPU comes from the caller of THIS wait');
  assert.equal(details.requestedMemoryBytes, requestedMemoryBytes, 'and so does the requested memory');
  assert.equal(Object.isFrozen(details.slots), true, 'the retained slot rows are immutable too');
  assert.ok(Array.isArray(details.slots) && details.slots.length <= F_ADMIT_MAX_SLOT_ROWS,
    `at most ${F_ADMIT_MAX_SLOT_ROWS} slot rows are retained`);
  assert.equal(details.slots.length + details.omittedSlots, slotCount, 'every unretained slot is counted, never dropped');
  for (const row of details.slots) {
    assert.deepEqual(Object.keys(row), S.F_ADMIT_SLOT_KEYS, 'each row is the fixed {slot,state,pid,ppid,version} shape');
    assert.ok(Number.isSafeInteger(row.slot) && row.slot >= 0, 'a slot index is a nonnegative safe integer');
    assert.ok(S.F_ADMIT_SLOT_STATES.includes(row.state),
      `the slot state is one of ${S.F_ADMIT_SLOT_STATES.join('/')}, got ${JSON.stringify(row.state)}`);
    if (row.state === 'present') {
      assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0, 'a present row reports a positive owner pid');
      assert.ok(Number.isSafeInteger(row.ppid) && row.ppid >= 0, 'and a nonnegative owner ppid');
      assert.ok(Number.isSafeInteger(row.version), 'and the numeric record version');
    } else {
      assert.deepEqual([row.pid, row.ppid, row.version], [null, null, null],
        `a ${row.state} row carries no owner metadata at all`);
    }
  }
  const serialized = JSON.stringify(details);
  assert.doesNotMatch(serialized, /[0-9a-f]{32}/, 'no delegation nonce is retained');
  assert.doesNotMatch(serialized, /\d{4}-\d{2}-\d{2}T/, 'no timestamp is retained');
  return details;
}
function ownerReadProbeFs() {
  const calls = { opens: [], fstats: [], reads: [], closes: [] };
  const faults = {
    ownerFile: null, openCode: null, readCode: null, closeCode: null, truncatedRead: false, truncatedReads: 0,
    lstatPath: null, lstatCode: null,
  };
  const paths = new Map();
  const fsImpl = {
    ...fs,
    lstatSync(target, ...rest) {
      if (faults.lstatPath !== null && String(target) === faults.lstatPath) {
        throw errnoError(faults.lstatCode, 'injected marker observation failure');
      }
      return fs.lstatSync(target, ...rest);
    },
    openSync(target, flags, ...rest) {
      const file = String(target);
      const noFollow = Boolean(flags & fs.constants.O_NOFOLLOW);
      // A targeted simulated refusal happens BEFORE the real open: no fd is created and therefore
      // no close may ever be observed for it.
      if (faults.ownerFile === file && faults.openCode !== null) {
        calls.opens.push({ path: file, noFollow, failed: true });
        throw errnoError(faults.openCode, 'injected owner record open failure');
      }
      let fd;
      try {
        fd = fs.openSync(target, flags, ...rest);
      } catch (error) {
        calls.opens.push({ path: file, noFollow, failed: true });
        throw error;
      }
      calls.opens.push({ path: file, noFollow, failed: false });
      paths.set(fd, file);
      return fd;
    },
    fstatSync(fd, ...rest) {
      const stat = fs.fstatSync(fd, ...rest);
      calls.fstats.push({ path: paths.get(fd) ?? null, size: stat.size, isFile: stat.isFile() });
      return stat;
    },
    readSync(fd, buffer, offset, length, position) {
      const file = paths.get(fd) ?? null;
      calls.reads.push({ path: file, length });
      if (faults.ownerFile === file && faults.readCode !== null) {
        throw errnoError(faults.readCode, 'injected owner record read failure');
      }
      if (faults.ownerFile === file && faults.truncatedRead) {
        // An explicit truncated/early-EOF record: the FIRST call serves a short prefix and every
        // later call reports EOF (0). No read strategy can accumulate the full record from this
        // file, so "truncated bytes are never reported as a valid record" is strategy-independent.
        faults.truncatedReads += 1;
        if (faults.truncatedReads > F_ADMIT_RUNAWAY_READ_GUARD) {
          throw errnoError('EIO', 'injected runaway read guard: the reader ignored EOF');
        }
        return faults.truncatedReads === 1 ? fs.readSync(fd, buffer, offset, Math.min(length, 1), position) : 0;
      }
      return fs.readSync(fd, buffer, offset, length, position);
    },
    closeSync(fd) {
      const file = paths.get(fd) ?? null;
      calls.closes.push({ path: file });
      const result = fs.closeSync(fd);
      // Close the real fixture descriptor first; simulate an unverified native close result.
      if (faults.ownerFile === file && faults.closeCode !== null) {
        throw errnoError(faults.closeCode, 'injected owner record close uncertainty');
      }
      return result;
    },
  };
  return {
    calls,
    fs: fsImpl,
    armFaults(next = {}) {
      faults.truncatedReads = 0;
      Object.assign(faults, next);
      return fsImpl;
    },
    disarm() {
      Object.assign(faults, {
        ownerFile: null, openCode: null, readCode: null, closeCode: null, truncatedRead: false, truncatedReads: 0,
        lstatPath: null, lstatCode: null,
      });
      return fsImpl;
    },
  };
}
exports.makeTmpDir = makeTmpDir;
exports.assertProducerStamp = assertProducerStamp;
exports.nestedDescriptor = nestedDescriptor;
exports.ownerOptions = ownerOptions;
exports.trackedOwner = trackedOwner;
exports.rawBorrow = rawBorrow;
exports.rawAcquireExact = rawAcquireExact;
exports.closeTrackedOwners = closeTrackedOwners;
exports.fakeAncestorMap = fakeAncestorMap;
exports.errnoError = errnoError;
exports.markerFaultFs = markerFaultFs;
exports.readMarkerBytes = readMarkerBytes;
exports.thrownBy = thrownBy;
exports.runGuardSeamProbe = runGuardSeamProbe;
exports.recoveryView = recoveryView;
exports.claimCountingFs = claimCountingFs;
exports.createLostConfirmationGuard = createLostConfirmationGuard;
exports.guardCleanupError = guardCleanupError;
exports.createLostConfirmationOnThrowGuard = createLostConfirmationOnThrowGuard;
exports.frozenPrimaryAfterPublication = frozenPrimaryAfterPublication;
exports.proofGuard = proofGuard;
exports.proofState = proofState;
exports.deepCoverageChain = deepCoverageChain;
exports.coverageNodeAt = coverageNodeAt;
exports.reorderKeysDeep = reorderKeysDeep;
exports.unreadableProofGuard = unreadableProofGuard;
exports.unreadableProofState = unreadableProofState;
exports.throwingTryRunGuard = throwingTryRunGuard;
exports.makeLogicalReleaseDiagnosticWorld = makeLogicalReleaseDiagnosticWorld;
exports.cleanupLogicalReleaseDiagnosticWorld = cleanupLogicalReleaseDiagnosticWorld;
exports.logicalReleaseDiagnosticCounts = logicalReleaseDiagnosticCounts;
exports.installLogicalReleaseNoteProbe = installLogicalReleaseNoteProbe;
exports.logicalReleaseGrantSnapshot = logicalReleaseGrantSnapshot;
exports.assertLogicalReleaseGrantUnchanged = assertLogicalReleaseGrantUnchanged;
exports.assertLogicalReleaseNote = assertLogicalReleaseNote;
exports.runLogicalReleaseNoteCell = runLogicalReleaseNoteCell;
exports.assertLogicalAdmissionDiagnostic = assertLogicalAdmissionDiagnostic;
exports.ownerReadProbeFs = ownerReadProbeFs;
