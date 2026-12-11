'use strict';
const S = require('../state');
const pvalidateDescriptor = require('./01-validate-descriptor');
const preleaseLoan = require('./02-release-loan');
const siblingFamily = require('../../test-slot-broker/sibling-family');
// The nested pool's own admission-wait record. Inert outside a gate (its writer
// is a no-op unless $CTM_GATE_ADMISSION_LOG is set), so no ordinary nested acquisition changes.
const admissionLog = require('../../test-slot-broker/admission-log');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = 2;
const STAMP_VERSION_FIELD = 'delegationVersion';
const LOGICAL_DIAGNOSTIC_VERSION = 1;
const LOGICAL_DIAGNOSTIC_MAX_SLOTS = 32;
const LOGICAL_DIAGNOSTIC_MAX_RECORD_BYTES = 4096;
const LOGICAL_DIAGNOSTIC_TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';



// A regular file, never a symlink. Read from the live module at CALL time and fail closed: a
// runtime without a real O_NOFOLLOW has no safe way to open the record it just lstat'd, so the
// row is reported unreadable rather than silently downgraded to a following open. There is no
// fallback for an unknown flag: BOTH O_RDONLY and O_NOFOLLOW must already be usable integer
// constants: O_RDONLY may legitimately be zero, while O_NOFOLLOW must be positive. An
// unusable value refuses the read rather than substituting an unknown flag with zero.
function observedRecordOpenFlags() {
  const constants = fs.constants || {};
  const readOnly = constants.O_RDONLY;
  const noFollow = constants.O_NOFOLLOW;
  if (!Number.isSafeInteger(readOnly) || readOnly < 0) return null;
  if (!Number.isSafeInteger(noFollow) || noFollow <= 0) return null;
  return readOnly | noFollow;
}

// Strict, private, already-known counters ONLY: no Number() coercion, no parsing and no
// catch-and-default. A fact this owner cannot read is a fact it does not report -- the terminal
// error then carries an explicit `null` diagnostic (formatter: `unavailable`) instead of an
// invented zero.
function requireObservedCounter(value, what) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`logical admission observation could not measure ${what}`);
  }
  return value;
}

// The effective-authority slot order comes from the PRIVATE value snapshot (its last chain
// stage, else its root), never from a writable public compatibility view and never from a
// directory listing: no unrelated pool directory is ever enumerated. Every declared id is
// validated and an authority this owner cannot represent refuses the whole observation -- an
// unrepresentable or malformed slot is never silently dropped from the rows OR from the
// omission count.
function effectiveAuthoritySlots(authority) {
  if (!authority || typeof authority !== 'object' || !Array.isArray(authority.chain)) {
    throw new Error('logical admission observation has no private authority chain');
  }
  const declared = authority.chain.length > 0
    ? authority.chain[authority.chain.length - 1]?.slots
    : authority.root?.slots;
  if (!Array.isArray(declared)) {
    throw new Error('logical admission observation has no private authority slot list');
  }
  const slots = [];
  for (const item of declared) {
    if (!item || typeof item !== 'object') {
      throw new Error('logical admission observation found a malformed private authority slot');
    }
    if (!Number.isSafeInteger(item.slot) || item.slot < 0) {
      throw new Error('logical admission observation found an unrepresentable private authority slot id');
    }
    slots.push(item.slot);
  }
  return slots;
}

function unobservedSlotRow(slot, state) {
  return { slot, state, pid: null, ppid: null, version: null };
}

// ONE owner record, read through an explicit bounded descriptor: the link itself must be a
// regular file (lstat, never followed), the opened descriptor must be a regular file no larger
// than the cap (fstat), exactly one bounded readSync must return the declared length, and the
// descriptor is closed exactly ONCE on every path. The result is returned only AFTER that close,
// and only when the close itself was verified: an unverified close is an unreadable record (the
// fd is never retried, so an uncertain descriptor is never touched twice). Every refusal --
// absent, symlinked, nonregular, oversized, short/truncated, unreadable, malformed, unverified
// close -- is null. The decoded, length-checked text stays PRIVATE to this observation and is
// never serialized or handed outside it; the raw record bytes are never read wholesale, never
// returned and never rendered.
function readObservedOwnerRecord(fsImpl, file) {
  const openFlags = observedRecordOpenFlags();
  if (openFlags === null) return null;
  let linkStat;
  try { linkStat = fsImpl.lstatSync(file); } catch { return null; }
  if (!linkStat || typeof linkStat.isFile !== 'function' || linkStat.isFile() !== true) return null;
  const declared = linkStat.size;
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > LOGICAL_DIAGNOSTIC_MAX_RECORD_BYTES) return null;
  let descriptor;
  try { descriptor = fsImpl.openSync(file, openFlags); } catch { return null; }
  let text = null;
  let closed = false;
  try {
    const opened = fsImpl.fstatSync(descriptor);
    if (opened && typeof opened.isFile === 'function' && opened.isFile() === true) {
      const size = opened.size;
      if (Number.isSafeInteger(size) && size > 0 && size <= LOGICAL_DIAGNOSTIC_MAX_RECORD_BYTES) {
        const buffer = Buffer.allocUnsafe(size);
        const read = fsImpl.readSync(descriptor, buffer, 0, size, 0);
        if (Number.isSafeInteger(read) && read === size) text = buffer.toString('utf8', 0, read);
      }
    }
  } catch {
    text = null;
  } finally {
    try { fsImpl.closeSync(descriptor); closed = true; } catch { closed = false; }
  }
  if (!closed) return null;
  return text;
}

// Only the three numeric metadata fields are ever read, and only as validated safe integers
// (pid positive, ppid and the record version nonnegative). Anything else -- a missing, string,
// fractional, negative or oversized value -- makes the record unreadable rather than trusted.
function observedOwnerMetadata(text) {
  let record;
  try { record = JSON.parse(text); } catch { return null; }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const pid = record.pid;
  const ppid = record.ppid;
  const version = record[STAMP_VERSION_FIELD];
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!Number.isSafeInteger(ppid) || ppid < 0) return null;
  if (!Number.isSafeInteger(version) || version < 0) return null;
  return { pid, ppid, version };
}

// The marker DIRECTORY decides the row state, and the only proof of absence is lstat ENOENT:
// a present directory whose owner.json is missing or malformed is unreadable, never absent. A
// stat this owner cannot classify is reported as the declared `unknown` state rather than
// guessed at.
function observedSlotRow(state, slot) {
  const marker = pvalidateDescriptor.markerPath(state.canonicalDir, state.issuer, slot);
  let markerStat;
  try {
    markerStat = state.fsImpl.lstatSync(marker);
  } catch (error) {
    return unobservedSlotRow(slot, error && error.code === 'ENOENT' ? 'absent' : 'unknown');
  }
  if (!markerStat || typeof markerStat.isDirectory !== 'function') return unobservedSlotRow(slot, 'unknown');
  if (markerStat.isDirectory() !== true) return unobservedSlotRow(slot, 'nonregular');
  const text = readObservedOwnerRecord(state.fsImpl, path.join(marker, 'owner.json'));
  if (text === null) return unobservedSlotRow(slot, 'unreadable');
  const metadata = observedOwnerMetadata(text);
  if (!metadata) return unobservedSlotRow(slot, 'unreadable');
  return { slot, state: 'present', pid: metadata.pid, ppid: metadata.ppid, version: metadata.version };
}

// Private authority only: every resource number comes from this owner's own state, never from
// the writable public compatibility views a caller can falsify. Every counter is validated
// strictly (safe nonnegative integer), so an unreadable fact propagates instead of being
// reported as zero; `memoryBytes` keeps its EXISTING documented undefined-means-zero default.
function logicalAdmissionFacts(state, { max, memoryBytes, started, polls }) {
  const waitedMs = requireObservedCounter(Date.now() - started, 'the elapsed wait');
  let retainedClaims = 0;
  for (const attempt of state.failed.values()) {
    retainedClaims = requireObservedCounter(retainedClaims + attempt.claims.size, 'the retained claims');
  }
  return {
    waitedMs,
    polls: requireObservedCounter(polls.polls, "this wait's poll count"),
    busyPolls: requireObservedCounter(polls.busyPolls, "this wait's contended poll count"),
    exhaustedPolls: requireObservedCounter(polls.exhaustedPolls, "this wait's exhausted poll count"),
    lastCode: polls.lastCode,
    requestedCpu: requireObservedCounter(max, 'the requested CPU'),
    requestedMemoryBytes: requireObservedCounter(memoryBytes === undefined ? 0 : memoryBytes, 'the requested memory'),
    ancestorCpu: requireObservedCounter(state.capacity, 'the ancestor CPU reservation'),
    ancestorMemoryBytes: requireObservedCounter(state.memoryBytes, 'the ancestor memory reservation'),
    heldLoans: requireObservedCounter(state.leases.size, 'the held loans'),
    failedBorrows: requireObservedCounter(state.failed.size, 'the failed borrows'),
    retainedClaims,
    guardPending: state.guardPending === true,
  };
}

// The version-1 value, in the contract's declared order, deep-frozen: rows, array and the
// value itself. At most 32 rows are retained and every unretained slot is counted, never
// silently dropped.
function assembleLogicalAdmissionDetails(facts, rows, omittedSlots) {
  const slots = rows.slice();
  for (const row of slots) Object.freeze(row);
  Object.freeze(slots);
  return Object.freeze({
    version: LOGICAL_DIAGNOSTIC_VERSION,
    waitedMs: facts.waitedMs,
    polls: facts.polls,
    busyPolls: facts.busyPolls,
    exhaustedPolls: facts.exhaustedPolls,
    lastCode: facts.lastCode,
    requestedCpu: facts.requestedCpu,
    requestedMemoryBytes: facts.requestedMemoryBytes,
    ancestorCpu: facts.ancestorCpu,
    ancestorMemoryBytes: facts.ancestorMemoryBytes,
    heldLoans: facts.heldLoans,
    failedBorrows: facts.failedBorrows,
    retainedClaims: facts.retainedClaims,
    guardPending: facts.guardPending,
    observationsAtomic: false,
    omittedSlots,
    slots,
  });
}

function buildLogicalAdmissionDetails(state, facts) {
  const slotIds = effectiveAuthoritySlots(state.authority);
  const rows = [];
  for (let index = 0; index < slotIds.length && rows.length < LOGICAL_DIAGNOSTIC_MAX_SLOTS; index += 1) {
    rows.push(observedSlotRow(state, slotIds[index]));
  }
  return assembleLogicalAdmissionDetails(facts, rows, slotIds.length - rows.length);
}

// Exactly ONE caller: the pre-existing deadline condition below. The ORIGINAL terminal error is
// minted first and byte-for-byte as before -- the diagnostic is attached to it with a
// non-writable property, and can never replace its code, its message or the cleanup that already
// ran, whatever the observation does. The property is ALWAYS defined: facts this owner cannot
// observe are reported as an explicit `null` (never a fabricated measurement), which the shared
// formatter renders as the fixed `unavailable` token.
function mintLogicalAdmissionTimeout(state, context) {
  const error = pvalidateDescriptor.admissionError(S.CODE.TIMEOUT, LOGICAL_DIAGNOSTIC_TIMEOUT_MESSAGE);
  let details = null;
  try {
    details = buildLogicalAdmissionDetails(state, logicalAdmissionFacts(state, context));
  } catch {
    details = null;
  }
  try {
    Object.defineProperty(error, 'logicalAdmissionDetails', { value: details });
  } catch { /* the selected timeout is thrown with no diagnostic rather than replaced */ }
  return error;
}

async function acquireExactOf(state, { max, memoryBytes, exclusive = null, signal, admissionTimeoutMs, pollMs }) {
  // The WHOLE wait is registered — option normalization, setup, every poll and every sleep — so an
  // owner can never be closed (or become terminal) underneath a queued exact acquisition. The
  // counter is released exactly once, whatever settles the operation.
  state.pendingExact += 1;
  try {
    return await runExactAcquisition(state, { max, memoryBytes, exclusive, signal, admissionTimeoutMs, pollMs });
  } finally {
    state.pendingExact -= 1;
  }
}

// The DELEGATED half of the sibling-family rule (the host-broker half, and the full
// rationale, live in tools/test-slot-broker/sibling-family.js).
//
// WHY IT IS NEEDED HERE. With CTM_GATE_OVERLAP_GROUPS on (the default), a later group's phase runs
// while its own run's earlier group still holds the gate's reserved slots. Under a NARROW inherited
// reservation that contention reaches the nested path instead: every logical claim of one reservation
// lands in ONE issuer pool (`delegations/<issuer.pid>-<issuer.nonce>/<slot>`), and
// parts/02-release-loan.js#attemptBorrow proves each claimant is a DESCENDANT of that issuer before it
// may claim at all -- so within one pool every holder is a phase of the same gate RUN, and a later
// phase polls behind it. Before this rule that wait consumed the 120 s admission budget and ended in
// TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED while the holder was still running (a
// reproduced failure). The host broker's sibling rule cannot see it: this is a different pool.
//
// WHAT MAKES A SHORTFALL LOCAL. The per-run identity is the FAMILY of the REQUESTER -- the gate run
// that launched THIS acquiring process (tools/test-gate.sh exports CTM_TEST_SLOT_FAMILY once; the
// acquiring process reads it from its own env in init/01.js as `state.family` and stamps it on every
// claim it publishes). The ISSUER's family is deliberately NOT used: the issuer is the ancestor that
// minted the reservation, and with group overlap on and a narrow inherited reservation that ancestor is the OUTER
// wrapper, which runs outside any gate and carries no family at all. A shortfall is a SIBLING's to
// release exactly when EVERY declared slot is either FREE or held by a LIVE, UNSTALE, WELL-FORMED
// claim record that (a) names this requester's non-empty family and (b) was written by ANOTHER
// process. Rule (b) matters: a claim of THIS process is not something this owner can wait out -- it is
// the wait itself, so it would deadlock. One unreadable, foreign, dead, stale or own-process holder
// means the shortfall is not a sibling's to release, and the caller's own deadline decides -- exactly
// as before.
//
// BOUNDED, NEVER AN INFINITE SPIN. A sibling lease is still bounded: past `maxLeaseAgeMs` its record
// is stale (or its pid is dead), it stops being a sibling, and this deadline applies again. Recall
// also that an IMPOSSIBLE request (count > capacity) never reaches this rule at all -- it is refused at
// once by DelegatedSlotBroker#acquire, and by parts/02-release-loan.js#guardedBorrow for a raw caller.
function siblingPhasesHoldShortfall(state, count) {
  const family = state.family;
  if (typeof family !== 'string' || family.length === 0) return false;
  if (!Number.isSafeInteger(count) || count < 1 || count > state.capacity) return false;
  let slots;
  try { slots = effectiveAuthoritySlots(state.authority); } catch { return false; }
  let siblings = 0;
  for (const slot of slots) {
    const marker = pvalidateDescriptor.markerPath(state.canonicalDir, state.issuer, slot);
    const record = pvalidateDescriptor.safeReadJson(path.join(marker, 'owner.json'), state.fsImpl);
    if (record === null) continue; // free: nothing holds it, so there is nothing to wait for
    if (!pvalidateDescriptor.isValidIdentity(record) || !pvalidateDescriptor.isOwnV2Stamp(record)) return false;
    if (record.pid === state.requester.pid) return false;
    if (!pvalidateDescriptor.isAlive(record.pid, state.kill)) return false;
    if (pvalidateDescriptor.isStale(record, state.now, state.maxLeaseAgeMs)) return false;
    if (!siblingFamily.familyHolderIsSibling(record, family)) return false;
    siblings += 1;
  }
  return siblings > 0;
}

async function runExactAcquisition(state, { max, memoryBytes, exclusive = null, signal, admissionTimeoutMs, pollMs }) {
  // The caller's policy wins; the owner's construction-time policy is the default, and the
  // deadline keeps using the GLOBAL clock (injected `now` only stamps).
  const timeoutMs = Math.max(1, Number(admissionTimeoutMs ?? state.admissionTimeoutMs) || 120000);
  const pollIntervalMs = Math.max(1, Number(pollMs ?? state.pollMs) || 25);
  // The ADMISSION clock: restartable, exactly like the host broker's sibling deferral. The deadline
  // below is the only reader; `waitedMs` in the terminal diagnostic therefore measures the CURRENT
  // admission window (the rule above documents why a sibling wait is local).
  // `requestedAt` times the WHOLE nested acquisition from this entry, so a phase that polled
  // behind a sibling before its borrow landed records the real wait it paid. Deliberately separate
  // from the restartable `started` admission clock below: a sibling deferral restarts the DEADLINE,
  // never the WAIT. The phase comes from $CTM_GATE_ADMISSION_PHASE (published by tools/with-test-slots.js
  // for its descendants), which admissionLog reads when no explicit phase is passed.
  const requestedAt = Date.now();
  let started = Date.now();
  // This wait's OWN poll ledger: one code per retried poll, and the last literal code retained.
  // Nothing else observes it and it never influences the deadline, the retry set or the sleep.
  const polls = { polls: 0, busyPolls: 0, exhaustedPolls: 0, lastCode: null };
  for (;;) {
    if (signal?.aborted) throw pvalidateDescriptor.abortError();
    try {
      const borrowed = preleaseLoan.attemptBorrow(state, { max, memoryBytes, exclusive, exact: true, signal, requester: state.requester });
      admissionLog.recordAdmissionWait({ waitedMs: Date.now() - requestedAt });
      return borrowed;
    } catch (error) {
      // Coded retry ONLY: genuine exhaustion and proven logical-mutation contention. Both
      // decisions are taken EXACTLY as they were before this diagnostic existed -- the same
      // short-circuited `!exhausted && isCoded(BUSY)` evaluation, i.e. at most one code read
      // per test and never a second look at `error.code` -- and the counting below reuses those
      // saved booleans instead of re-testing the error.
      const exhausted = pvalidateDescriptor.isCoded(error, S.CODE.EXHAUSTED);
      const busy = !exhausted && pvalidateDescriptor.isCoded(error, S.CODE.BUSY);
      if (!exhausted && !busy) throw error;
      polls.polls += 1;
      if (busy) {
        polls.busyPolls += 1;
        polls.lastCode = S.CODE.BUSY;
      } else {
        polls.exhaustedPolls += 1;
        polls.lastCode = S.CODE.EXHAUSTED;
      }
      if (Date.now() - started >= timeoutMs) {
        // Sibling-family rule, delegated half: a shortfall held ONLY by live, unstale SIBLING phases of this
        // run is a LOCAL wait -- the same rule the host broker already applies to a sibling deferral
        // (tools/test-slot-broker/sibling-family.js). The admission clock RESTARTS and this wait keeps
        // polling for the sibling's release instead of being refused, so a nested gate whose later
        // group waits behind its own earlier group no longer dies of
        // TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED while the holder is still running. Every other
        // wait -- a foreign/unreadable/dead/stale holder, an own-process holder, and any request that
        // cannot fit at all -- is UNCHANGED: the deadline decides, and only then does this wait look
        // at the world, and only to describe what it saw.
        if (siblingPhasesHoldShortfall(state, max)) started = Date.now();
        else throw mintLogicalAdmissionTimeout(state, { max, memoryBytes, started, polls });
      }
      await pvalidateDescriptor.sleep(pollIntervalMs, signal);
    }
  }
}

// --- point 2/4: raw adapters (complete canonical value binding, then private snapshot)

function requireOwnerBinding(descriptor, options) {
  // Shape first: a malformed declared authority refuses as a protocol error before any fs
  // work, and can never be masked by an owner-mismatch refusal.
  pvalidateDescriptor.validateDescriptorShape(descriptor);
  if (options.signal?.aborted) throw pvalidateDescriptor.abortError();
  const candidate = options.recoveryOwner;
  const state = candidate ? S.PRIVATE.get(candidate) : null;
  if (!state) {
    throw pvalidateDescriptor.admissionError(S.CODE.RECOVERY_OWNER, 'raw nested reservation borrow requires an explicit matching recoveryOwner');
  }
  if (state.terminal) throw pvalidateDescriptor.admissionError(S.CODE.OWNER_CLOSED, 'nested slot reservation owner is closed');
  const fsImpl = options.fsImpl || fs;
  if (fsImpl !== state.fsImpl) {
    throw pvalidateDescriptor.admissionError(S.CODE.RECOVERY_OWNER, 'raw nested reservation borrow recoveryOwner does not match the filesystem authority');
  }
  let canonicalDir;
  try {
    canonicalDir = fsImpl.realpathSync(descriptor.dir);
  } catch {
    // Fail closed: never fall back to the literal path.
    throw pvalidateDescriptor.admissionError(S.CODE.RECOVERY_OWNER, 'raw nested reservation borrow could not canonicalize the declared directory');
  }
  if (canonicalDir !== state.canonicalDir
      || !pvalidateDescriptor.sameRequester(pvalidateDescriptor.normalizeRequester(options.owner), state.requester)
      || !preleaseLoan.sameAuthorityValue(state.authority, descriptor, canonicalDir)) {
    throw pvalidateDescriptor.admissionError(S.CODE.RECOVERY_OWNER,
      'raw nested reservation borrow recoveryOwner does not match the canonical descriptor, filesystem and owner authority');
  }
  return state;
}

function borrowReservation(descriptor, options = {}) {
  const state = requireOwnerBinding(descriptor, options);
  return preleaseLoan.attemptBorrow(state, {
    max: options.max ?? 1,
    memoryBytes: options.memoryBytes ?? 0,
    exclusive: options.exclusive ?? null,
    exact: options.exact === true,
    signal: options.signal,
    requester: state.requester,
  });
}

async function acquireExactReservation(descriptor, options = {}) {
  const state = requireOwnerBinding(descriptor, options);
  return acquireExactOf(state, {
    max: options.max ?? 1,
    memoryBytes: options.memoryBytes ?? 0,
    exclusive: options.exclusive ?? null,
    signal: options.signal,
    // Raw callers keep their own 75/25-style policy overrides.
    admissionTimeoutMs: options.admissionTimeoutMs,
    pollMs: options.pollMs,
  });
}

// --- descriptor production --------------------------------------------------------

function descriptorFromGrant({ dir, grant, owner }) {
  if (!dir || !grant || !owner) throw new Error('delegation descriptor requires dir, grant, and owner');
  const physical = (grant.slots || [grant]).flatMap((lease) => lease.records || []).map(({ slot, record }) => {
    // Every supplied physical record must carry the literal numeric V2 tag: missing,
    // legacy, string and mixed tags are refused, never upgraded.
    if (typeof record?.[STAMP_VERSION_FIELD] !== 'number' || record[STAMP_VERSION_FIELD] !== VERSION) {
      throw pvalidateDescriptor.admissionError(S.CODE.PROTOCOL,
        `delegation descriptor requires every physical record to carry a numeric ${STAMP_VERSION_FIELD} ${VERSION}`);
    }
    return {
      slot,
      owner: pvalidateDescriptor.ownerIdentity(record),
      memoryBytes: Number.isSafeInteger(record.resource?.memoryBytes) ? record.resource.memoryBytes : 0,
      [STAMP_VERSION_FIELD]: VERSION,
    };
  });
  if (!physical.length || physical.some(({ slot, owner: record }) => !Number.isInteger(slot) || !pvalidateDescriptor.isValidIdentity(record))) {
    throw new Error('delegation descriptor requires stamped physical slots');
  }
  return {
    version: VERSION,
    dir,
    root: { issuer: pvalidateDescriptor.ownerIdentity(owner), slots: physical },
    chain: [],
    reservationCoverage: preleaseLoan.coverageCopy(grant.resource) || {
      cpuSlots: physical.length,
      memoryBytes: physical.reduce((sum, item) => sum + item.memoryBytes, 0),
    },
    exclusive: grant.exclusive || grant.slots?.[0]?.exclusive || null,
    excludedPorts: [],
  };
}

function withExcludedPorts(descriptor, ports) {
  const excludedPorts = [...new Set([...(descriptor.excludedPorts || []), ...(ports || [])])].sort((a, b) => a - b);
  if (excludedPorts.some((port) => !pvalidateDescriptor.isPort(port))) throw new Error('invalid nested reservation excluded port');
  return { ...descriptor, excludedPorts };
}

function encodeDescriptor(descriptor) {
  try {
    return JSON.stringify(descriptor);
  } catch {
    // Never surface a raw JSON/TypeError from the encoding path.
    throw pvalidateDescriptor.unusableDescriptor();
  }
}

function decodeDescriptor(value) {
  // Absence (undefined / null / '') stays absence; anything actually supplied must decode AND
  // be a descriptor-shaped authority, otherwise it is the one fixed typed protocol refusal.
  if (value === undefined || value === null || value === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw pvalidateDescriptor.unusableDescriptor();
  }
  try {
    pvalidateDescriptor.validateDescriptorShape(parsed);
  } catch {
    throw pvalidateDescriptor.unusableDescriptor();
  }
  return parsed;
}
exports.observedRecordOpenFlags = observedRecordOpenFlags;
exports.requireObservedCounter = requireObservedCounter;
exports.effectiveAuthoritySlots = effectiveAuthoritySlots;
exports.unobservedSlotRow = unobservedSlotRow;
exports.readObservedOwnerRecord = readObservedOwnerRecord;
exports.observedOwnerMetadata = observedOwnerMetadata;
exports.observedSlotRow = observedSlotRow;
exports.logicalAdmissionFacts = logicalAdmissionFacts;
exports.assembleLogicalAdmissionDetails = assembleLogicalAdmissionDetails;
exports.buildLogicalAdmissionDetails = buildLogicalAdmissionDetails;
exports.mintLogicalAdmissionTimeout = mintLogicalAdmissionTimeout;
exports.acquireExactOf = acquireExactOf;
exports.siblingPhasesHoldShortfall = siblingPhasesHoldShortfall;
exports.runExactAcquisition = runExactAcquisition;
exports.requireOwnerBinding = requireOwnerBinding;
exports.borrowReservation = borrowReservation;
exports.acquireExactReservation = acquireExactReservation;
exports.descriptorFromGrant = descriptorFromGrant;
exports.withExcludedPorts = withExcludedPorts;
exports.encodeDescriptor = encodeDescriptor;
exports.decodeDescriptor = decodeDescriptor;
