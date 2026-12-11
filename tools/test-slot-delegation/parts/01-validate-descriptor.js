'use strict';
const S = require('../state');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = 2;
const MAX_LEASE_AGE_MS = 7_200_000;
const STAMP_VERSION_FIELD = 'delegationVersion';
const UNUSABLE_DESCRIPTOR_MESSAGE = 'nested slot reservation descriptor is unusable here; update the parent test wrapper/worktree that produced it';



function admissionError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function isCoded(error, code) {
  return Boolean(error) && typeof error === 'object' && error.code === code;
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function ownerIdentity(record) {
  return {
    pid: record.pid,
    ppid: record.ppid,
    delegationNonce: record.delegationNonce,
    since: record.since,
  };
}

function sameIdentity(actual, expected) {
  return !!actual && !!expected
    && actual.pid === expected.pid
    && actual.ppid === expected.ppid
    && actual.delegationNonce === expected.delegationNonce
    && actual.since === expected.since;
}

function isValidIdentity(value) {
  return !!value && Number.isInteger(value.pid) && value.pid > 0
    && Number.isInteger(value.ppid) && value.ppid >= 0
    && typeof value.delegationNonce === 'string' && /^[a-f0-9]{32}$/.test(value.delegationNonce)
    && typeof value.since === 'string' && Number.isFinite(Date.parse(value.since));
}

// Normalized requester authority is pid/ppid ONLY: a caller-supplied nonce or since is
// never authority, and every attempt stamps its own fresh nonce/since.
function normalizeRequester(owner) {
  if (!owner) return Object.freeze({ pid: process.pid, ppid: process.ppid });
  return Object.freeze({ pid: owner.pid, ppid: owner.ppid });
}

function sameRequester(left, right) {
  return !!left && !!right && left.pid === right.pid && left.ppid === right.ppid;
}

function safeReadJson(file, fsImpl = fs) { // Physical stamps are the versioned 'owner' envelope; flat logical delegation markers stay accepted, and an unsupported/malformed envelope is "no record" (null), never a foreign owner
  try { return S.decodeBrokerRecord(JSON.parse(fsImpl.readFileSync(file, 'utf8')), 'owner'); } catch { return null; }
}

function isAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
}

function isStale(identity, now = Date.now, maxLeaseAgeMs = MAX_LEASE_AGE_MS) {
  return now() - Date.parse(identity.since) > maxLeaseAgeMs;
}

function markerPath(dir, issuer, slot) {
  return path.join(dir, 'delegations', `${issuer.pid}-${issuer.delegationNonce}`, String(slot));
}

function portsForSlot(slot) {
  const start = S.PORT_BASE + S.PORT_BLOCK_SIZE * slot;
  return { start, end: start + S.PORT_BLOCK_SIZE - 1 };
}

function sleep(ms, signal, { safeSignalHandling = false } = {}) {
  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    let listenerAttached = false;
    let listenerRegistrationInProgress = false;
    let settledDuringListenerRegistration = false;
    const safelySettle = (failed, error, clearTimer) => {
      if (settled) return;
      settled = true;
      if (clearTimer && timer !== undefined) {
        try { clearTimeout(timer); } catch (cleanupError) {
          if (!failed) { failed = true; error = cleanupError; }
        }
      }
      if (listenerAttached) {
        listenerAttached = false;
        if (listenerRegistrationInProgress) settledDuringListenerRegistration = true;
        try { signal.removeEventListener('abort', abort); } catch (cleanupError) {
          if (!failed) { failed = true; error = cleanupError; }
          try { S.NATIVE_REMOVE_EVENT_LISTENER?.call(signal, 'abort', abort); } catch { /* retain the original failure */ }
        }
      }
      if (failed) reject(error);
      else resolve();
    };
    const finish = () => {
      if (safeSignalHandling) { safelySettle(false, undefined, false); return; }
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      if (safeSignalHandling) { safelySettle(true, abortError(), true); return; }
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(abortError());
    };
    try { timer = setTimeout(finish, ms); }
    catch (error) {
      if (safeSignalHandling) safelySettle(true, error, false);
      else reject(error);
      return;
    }
    if (safeSignalHandling) {
      try {
        if (signal?.aborted) { abort(); return; }
        if (signal) {
          listenerAttached = true;
          listenerRegistrationInProgress = true;
          try { signal.addEventListener('abort', abort, { once: true }); }
          catch (error) {
            if (!settled) safelySettle(true, error, true);
          } finally {
            listenerRegistrationInProgress = false;
            if (settledDuringListenerRegistration) {
              settledDuringListenerRegistration = false;
              try { S.NATIVE_REMOVE_EVENT_LISTENER?.call(signal, 'abort', abort); } catch { /* preserve the first settled failure */ }
            }
          }
        }
      } catch (error) { safelySettle(true, error, true); }
      return;
    }
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

// The /proc reader lives in the platform seam (packages/shared/platform/procfs.js) -- the one place this tree
// spells a kernel interface. It is loaded LAZILY so a fixture world that copies tools/ WITHOUT
// packages/shared/platform/ still runs: the require fails, the seam is absent, and parentPidOf falls back to
// its `ps` call. `undefined` = not tried yet, `null` = the seam is not reachable from this tree.
let procfsSeam;
function loadProcfsSeam() {
  if (procfsSeam === undefined) {
    try { procfsSeam = require('../../../packages/shared/platform/procfs.js'); }
    catch { procfsSeam = null; /* expected: a fixture world that copies tools/ without packages/shared/platform -- parentPidOf falls back to `ps` */ }
  }
  return procfsSeam;
}

// `platform` and `procParentPid` are seams for callers/tests. The default source on Linux is the
// platform seam (no subprocess at all); an injected `procParentPid` wins, and an explicitly injected
// `execFileSync` keeps the OLD ps-only path (a caller that said how to read the parent is honoured).
// A null /proc answer -- or an unreachable seam -- falls through to the `ps` call, whose existing
// failure contract is unchanged: it THROWS here when `ps` itself fails.
function parentPidOf(pid, execFileSync, { platform, procParentPid } = {}) {
  const effectivePlatform = platform ?? (execFileSync === undefined ? process.platform : null);
  const reader = procParentPid ?? loadProcfsSeam()?.processParentPid;
  if (effectivePlatform === 'linux' && typeof reader === 'function') {
    const procPpid = reader(pid);
    if (procPpid !== null) return procPpid;
  }
  const read = execFileSync === undefined ? childProcess.execFileSync : execFileSync;
  const output = read('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const ppid = Number(String(output).trim());
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

function isDescendantOf(pid, ancestorPid, { parentOf = parentPidOf } = {}) {
  const seen = new Set();
  let current = pid;
  while (Number.isInteger(current) && current > 0 && !seen.has(current)) {
    if (current === ancestorPid) return true;
    seen.add(current);
    try { current = parentOf(current); } catch { return false; }
  }
  return false;
}

// --- structural / version validation, pure, before ANY filesystem work ---

function invalidDescriptor(message = 'invalid nested slot reservation descriptor') {
  return admissionError(S.CODE.PROTOCOL, message);
}

function unusableDescriptor() {
  return admissionError(S.CODE.PROTOCOL, UNUSABLE_DESCRIPTOR_MESSAGE);
}

function isPort(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 65535;
}

function validateDescriptorShape(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') throw invalidDescriptor();
  if (descriptor.version !== VERSION) throw unusableDescriptor();
  if (typeof descriptor.dir !== 'string' || descriptor.dir.length === 0) throw invalidDescriptor();
  if (!descriptor.root || typeof descriptor.root !== 'object') throw invalidDescriptor();
  const issuer = descriptor.root.issuer;
  if (!isValidIdentity(issuer)) throw invalidDescriptor();
  const slots = descriptor.root.slots;
  if (!Array.isArray(slots) || slots.length === 0) throw invalidDescriptor();
  const seen = new Set();
  for (const item of slots) {
    if (!item || typeof item !== 'object') throw invalidDescriptor();
    if (!Number.isInteger(item.slot) || item.slot < 0) throw invalidDescriptor('invalid nested physical slot descriptor');
    if (seen.has(item.slot)) throw invalidDescriptor('duplicate nested physical slot descriptor');
    seen.add(item.slot);
    if (!isValidIdentity(item.owner)) throw invalidDescriptor();
    if (item.owner.pid !== issuer.pid || item.owner.ppid !== issuer.ppid || item.owner.delegationNonce !== issuer.delegationNonce) {
      throw invalidDescriptor('nested physical slots do not belong to their declared issuer');
    }
  }
  if (!Array.isArray(descriptor.chain)) throw invalidDescriptor();
  let available = new Set(seen);
  let current = issuer;
  for (const stage of descriptor.chain) {
    if (!stage || typeof stage !== 'object') throw invalidDescriptor('invalid nested slot delegation chain');
    if (!sameIdentity(stage.issuer, current) || !isValidIdentity(stage.owner)) throw invalidDescriptor('invalid nested slot delegation chain');
    if (!Array.isArray(stage.slots) || stage.slots.length === 0) throw invalidDescriptor('invalid nested slot delegation chain');
    const stageSeen = new Set();
    for (const item of stage.slots) {
      if (!item || typeof item !== 'object' || !Number.isInteger(item.slot) || item.slot < 0) throw invalidDescriptor('invalid nested slot delegation subset');
      if (!available.has(item.slot) || stageSeen.has(item.slot)) throw invalidDescriptor('invalid nested slot delegation subset');
      if (!sameIdentity(item.owner, stage.owner)) throw invalidDescriptor('invalid nested slot delegation subset');
      stageSeen.add(item.slot);
    }
    available = stageSeen;
    current = stage.owner;
  }
  if (descriptor.exclusive !== null && descriptor.exclusive !== undefined) {
    if (typeof descriptor.exclusive !== 'object') throw invalidDescriptor('invalid nested exclusive reservation descriptor');
    if (typeof descriptor.exclusive.name !== 'string' || descriptor.exclusive.name.length === 0) throw invalidDescriptor('invalid nested exclusive reservation descriptor');
    if (!isValidIdentity(descriptor.exclusive.owner)) throw invalidDescriptor('invalid nested exclusive reservation descriptor');
  }
  if (descriptor.excludedPorts !== undefined) {
    if (!Array.isArray(descriptor.excludedPorts) || descriptor.excludedPorts.some((port) => !isPort(port))) throw invalidDescriptor();
  }
  // At least one physical record must BE the declared issuer by FULL identity, `since`
  // included (pure, before any filesystem work). Other records may carry a different stamp
  // age but must still agree on pid/ppid/nonce, which the loop above enforced.
  if (!slots.some((item) => sameIdentity(item.owner, issuer))) {
    throw invalidDescriptor('nested physical slots do not belong to their declared issuer');
  }
  if (descriptor.reservationCoverage !== undefined && descriptor.reservationCoverage !== null) {
    if (typeof descriptor.reservationCoverage !== 'object') throw invalidDescriptor();
    if (descriptor.reservationCoverage.cpuSlots !== undefined && !Number.isSafeInteger(descriptor.reservationCoverage.cpuSlots)) throw invalidDescriptor();
    if (descriptor.reservationCoverage.memoryBytes !== undefined && !Number.isSafeInteger(descriptor.reservationCoverage.memoryBytes)) throw invalidDescriptor();
  }
  // Representability is validated BEFORE any filesystem work: an encoded authority the wire cannot
  // carry (a BigInt, a cycle, a non-cloneable value) is the one fixed typed refusal. No arbitrary
  // depth authority is invented here.
  try {
    structuredClone(descriptor);
    JSON.stringify(descriptor);
  } catch {
    throw unusableDescriptor();
  }
}

// The ACTUAL on-disk tag must be the literal VERSION number: no Number coercion, so a
// string '2' or a legacy 1 is a foreign record, never this owner's.
function isOwnV2Stamp(record) {
  return typeof record?.[STAMP_VERSION_FIELD] === 'number' && record[STAMP_VERSION_FIELD] === VERSION;
}

function requireStampVersion(actual, what) {
  if (!isOwnV2Stamp(actual)) {
    throw invalidDescriptor(`nested slot reservation ${what} stamp is not version ${VERSION}`);
  }
}

// Shape first (pure), then the ACTUAL physical/chain/exclusive stamps on disk.
//
// NOTE: the issuer's run FAMILY is deliberately NOT read here. The issuer is
// the ancestor that minted the reservation, and with a narrow inherited reservation that
// ancestor is the OUTER wrapper, which runs outside any gate and so carries no family -- reading its
// claim would make the sibling rule inert. The run family is a property of the REQUESTER, read from
// the acquiring process's own env in parts/03-acquire-exact.js / init/01.js.
function validateDescriptor(descriptor, {
  fsImpl = fs, kill = process.kill, now = Date.now, maxLeaseAgeMs = MAX_LEASE_AGE_MS,
} = {}) {
  validateDescriptorShape(descriptor);
  const issuerIdentity = descriptor.root.issuer;
  const physicalMemory = new Map();
  const processRegistries = [];
  for (const item of descriptor.root.slots) {
    const actual = safeReadJson(path.join(descriptor.dir, String(item.slot), 'owner.json'), fsImpl);
    if (!sameIdentity(actual, item.owner) || !isAlive(actual?.pid, kill) || isStale(item.owner, now, maxLeaseAgeMs)) {
      throw new Error('nested slot reservation owner is unavailable');
    }
    requireStampVersion(actual, 'physical');
    if (actual.processRegistry) processRegistries.push(actual.processRegistry);
    const memory = actual.resource?.memoryBytes;
    physicalMemory.set(item.slot, Number.isSafeInteger(memory) && memory >= 0 ? memory : 0);
  }
  if (descriptor.exclusive !== null && descriptor.exclusive !== undefined) {
    const actual = safeReadJson(path.join(descriptor.dir, 'tokens', descriptor.exclusive.name, 'owner.json'), fsImpl);
    if (!sameIdentity(actual, descriptor.exclusive.owner) || !isAlive(actual?.pid, kill) || isStale(descriptor.exclusive.owner, now, maxLeaseAgeMs)) {
      throw new Error('nested exclusive reservation owner is unavailable');
    }
    requireStampVersion(actual, 'exclusive');
  }
  let issuer = issuerIdentity;
  let available = new Map(descriptor.root.slots.map((item) => [item.slot, { ...item, memoryBytes: physicalMemory.get(item.slot) }]));
  for (const stage of descriptor.chain) {
    const next = new Map();
    for (const item of stage.slots) {
      const actual = safeReadJson(path.join(markerPath(descriptor.dir, issuer, item.slot), 'owner.json'), fsImpl);
      if (!sameIdentity(actual, item.owner) || !isAlive(actual?.pid, kill) || isStale(item.owner, now, maxLeaseAgeMs)) {
        throw new Error('nested slot delegation owner is unavailable');
      }
      requireStampVersion(actual, 'delegation');
      next.set(item.slot, available.get(item.slot));
    }
    available = next;
    issuer = stage.owner;
  }
  const uniqueRegistries = [...new Map(processRegistries.map((entry) => [`${entry.path}\u0000${entry.generation}`, entry])).values()];
  return { issuer, available: [...available.values()], processRegistries: uniqueRegistries };
}
exports.admissionError = admissionError;
exports.isCoded = isCoded;
exports.abortError = abortError;
exports.ownerIdentity = ownerIdentity;
exports.sameIdentity = sameIdentity;
exports.isValidIdentity = isValidIdentity;
exports.normalizeRequester = normalizeRequester;
exports.sameRequester = sameRequester;
exports.safeReadJson = safeReadJson;
exports.isAlive = isAlive;
exports.isStale = isStale;
exports.markerPath = markerPath;
exports.portsForSlot = portsForSlot;
exports.sleep = sleep;
exports.parentPidOf = parentPidOf;
exports.isDescendantOf = isDescendantOf;
exports.invalidDescriptor = invalidDescriptor;
exports.unusableDescriptor = unusableDescriptor;
exports.isPort = isPort;
exports.validateDescriptorShape = validateDescriptorShape;
exports.isOwnV2Stamp = isOwnV2Stamp;
exports.requireStampVersion = requireStampVersion;
exports.validateDescriptor = validateDescriptor;
