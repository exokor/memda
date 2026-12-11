// @a4-section release-filesystem/part-01 -- moved verbatim from ../release-filesystem.js (V lines 41-1228) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let canonicalInstallRoot, containedIn, crypto, fs, heldDirectoryMatches, issueCodeOf, normalizeIssueCode,
  ownershipRefusal, path, releaseFilesystemRefusal, safeErrorCode;
srv.$mirrors({
  canonicalInstallRoot: (v) => { canonicalInstallRoot = v; }, containedIn: (v) => { containedIn = v; },
  crypto: (v) => { crypto = v; }, fs: (v) => { fs = v; },
  heldDirectoryMatches: (v) => { heldDirectoryMatches = v; }, issueCodeOf: (v) => { issueCodeOf = v; },
  normalizeIssueCode: (v) => { normalizeIssueCode = v; }, ownershipRefusal: (v) => { ownershipRefusal = v; },
  path: (v) => { path = v; }, releaseFilesystemRefusal: (v) => { releaseFilesystemRefusal = v; },
  safeErrorCode: (v) => { safeErrorCode = v; },
});
// @a4-prelude-end

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*/;
const MAX_ID_LENGTH = 128;
const MAX_COMPONENT_LENGTH = 255;
// The label is an INTERNAL fixed enum: a refusal names the role, never a caller-supplied value.
const ID_LABEL_PHRASES = Object.freeze({
  'release-slot': 'release slot',
  archive: 'archive',
  transaction: 'transaction',
});
// Group ids are an internal fixed enum too -- there is no arbitrary relative-path capability.
const OWNED_GROUP_LAYOUT_FIELDS = Object.freeze({
  release: 'releasesDir',
  staging: 'stagingDir',
  backup: 'backupDir',
});
const METADATA_KINDS = Object.freeze(['receipt', 'failure', 'in-progress', 'stale-lease']);
// ── The ONE durable storage-anchor leaf ──────────────────────────────────────────────────────
// It is NOT a metadata kind: it is a single named owned leaf directly under the canonical state
// owner (an internally contained `.state` alias is still the same owner). The schema is CLOSED and
// deliberately carries no preference, no runtime fact and no ledger.
const STORAGE_ANCHOR_FILE = 'storage-context.json';
const STORAGE_ANCHOR_SCHEMA_VERSION = 1;
const STORAGE_ANCHOR_MAX_BYTES = 65536;

// ── Immutable-publication vocabulary ────────────────────────────────────────────────────────
// The ONE fixed phase enum. At most ONE issue is recorded per phase, so a caller reads `issues` as
// a bounded map rather than an unbounded log.
const IMMUTABLE_ISSUE_PHASES = Object.freeze([
  'admission', 'create', 'write', 'file-sync', 'writer-close', 'guard',
  'link', 'reconcile', 'link-sync', 'temp-cleanup', 'cleanup-sync', 'descriptor-close',
]);
const IMMUTABLE_PUBLICATIONS = Object.freeze(['published', 'not-published', 'unknown']);
const IMMUTABLE_SYNC_STATES = Object.freeze(['acknowledged', 'uncertain']);
const IMMUTABLE_CLEANUP_STATES = Object.freeze(['complete', 'retained']);
// The ONLY labels an issue may carry: a fixed set of OS error codes plus two internal roles. Raw
// errno text, paths, tokens and bytes are never exposed to a caller.
const ALLOWED_ISSUE_CODES = Object.freeze(new Set([
  'ENOENT', 'EEXIST', 'EIO', 'EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EINTR',
  'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EBADF', 'IO_ERROR', 'OWNERSHIP',
]));
const DEFAULT_ISSUE_CODE = 'IO_ERROR';
const OWNERSHIP_ISSUE_CODE = 'OWNERSHIP';
// The immutable publisher must RETAIN evidence (never claim a clean cleanup) whenever one of these
// phases recorded an issue. `writer-close` belongs here even though the writer descriptor is
// release-on-close: an AMBIGUOUS close leaves an unresolved resource behind, and "retained" means
// "incomplete/uncertain resources", not merely "a scratch pathname is still present".
const RETAINING_CLEANUP_PHASES = Object.freeze([
  'writer-close', 'link-sync', 'temp-cleanup', 'cleanup-sync', 'descriptor-close',
]);

// ── Created-operation vocabulary ───────────────────────────────────────────────────────────
// The ONE fixed operation-kind enum, and the ONE mapping from a kind onto an already admitted
// owned layout group. There is deliberately no arbitrary target: a kind is an internal role.
const OPERATION_KINDS = Object.freeze(['stage', 'backup', 'archive']);
const OPERATION_GROUP_FOR_KIND = Object.freeze({
  stage: 'staging',
  backup: 'backup',
  archive: 'backup',
});
const OPERATION_MOVEMENTS = Object.freeze(['not-moved', 'moved', 'unknown']);
const OPERATION_CLEANUP_STATES = Object.freeze(['complete', 'retained', 'unknown']);
// The ONE fixed operation phase enum. At most ONE issue is recorded per phase, so a caller reads
// `cleanup.issues` as a bounded map rather than an unbounded log.
const OPERATION_ISSUE_PHASES = Object.freeze([
  'admission', 'create', 'write', 'file-sync', 'writer-close', 'guard', 'inventory', 'reader',
  'reader-close', 'copy', 'destination-inventory', 'alias', 'seal', 'reconcile', 'cleanup',
  'remove', 'rename', 'move', 'link', 'hold', 'descriptor-close',
]);
// An operation must RETAIN its obligation whenever one of these phases recorded an issue. A
// descriptor/path close is AMBIGUOUS even when the name is gone, a failed identity recheck or hold
// means the operation lost the authority it was acting under, and the descriptive cleanup phases are
// explicit retention decisions -- never a silently clean outcome.
const RETAINING_OPERATION_PHASES = Object.freeze([
  'writer-close', 'descriptor-close', 'reader-close', 'cleanup', 'remove', 'reconcile', 'hold',
]);

// ── The ONE leaf/read-resource diagnostic carrier ───────────────────────────────────────────
// A created LEAF or read resource is deliberately NOT a fourth directory-operation kind. Its
// bounded diagnostic rides on the fixed `filesystemCleanup` DATA shape instead, using the same
// fixed-phase/normalized-code vocabulary, so no caller can mistake it for directory ownership.
const FILESYSTEM_CLEANUP_STATES = Object.freeze(['complete', 'retained', 'unknown']);
const FILESYSTEM_EFFECTS = Object.freeze(['none', 'created', 'replaced', 'unknown']);

function filesystemCleanup({ state = 'unknown', effect = 'unknown', issues = [] } = {}) {
  const bounded = [];
  const seen = new Set();
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== 'object' || !OPERATION_ISSUE_PHASES.includes(issue.phase)) continue;
    if (seen.has(issue.phase)) continue;
    seen.add(issue.phase);
    bounded.push(Object.freeze({ phase: issue.phase, code: normalizeIssueCode(issue.code) }));
  }
  return Object.freeze({
    state: FILESYSTEM_CLEANUP_STATES.includes(state) ? state : 'unknown',
    effect: FILESYSTEM_EFFECTS.includes(effect) ? effect : 'unknown',
    issues: Object.freeze(bounded),
  });
}

/** The ONE bounded phase recorder for a leaf/read call: a fixed phase set with at most one issue per
 *  phase, so a caller never receives an unbounded or raw-OS-text diagnostic. */
function createPhaseRecorder() {
  const issues = [];
  const seen = new Set();
  return {
    record(phase, code) {
      if (!OPERATION_ISSUE_PHASES.includes(phase) || seen.has(phase)) return;
      seen.add(phase);
      issues.push({ phase, code: normalizeIssueCode(code) });
    },
    issues,
    seen,
  };
}

/** Attach the bounded `filesystemCleanup` DATA to a fixed typed refusal WITHOUT masking the primary.
 *  The primary's own code/message identity is preserved exactly; a frozen/sealed/primitive/falsy
 *  primary keeps its identity as this refusal's `cause`. */
function attachFilesystemCleanup(primary, cleanup, code, message) {
  const error = releaseOperationFailure(primary, undefined, code, message);
  try { delete error.releaseOperation; } catch { /* not our carrier to keep */ }
  try {
    Object.defineProperty(error, 'filesystemCleanup', {
      value: cleanup, enumerable: false, writable: false, configurable: true,
    });
  } catch { /* the typed refusal below is still the outcome */ }
  return error;
}

/** Re-raise a refused read/resource primary under the CALLER'S own fixed refusal phrase while
 *  CARRYING the original primary as `cause` and its bounded `filesystemCleanup` DATA. A wrapper may
 *  legitimately keep its public message, but it may never drop the read-resource diagnostic, flatten
 *  an uncertainty into a bare ownership refusal, or invent a clean state the primary never observed. */
function carryReadRefusal(primary, code, message, fallback = {}) {
  // The read-resource carrier is read as OWN DATA only -- a hostile getter or a nested
  // unvalidated object is never executed or trusted.
  const carried = readOwnCleanupData(readOwnDataProperty(primary, 'filesystemCleanup'));
  const cleanup = carried !== null
    ? carried
    : filesystemCleanup({
      state: fallback.state ?? 'retained',
      effect: fallback.effect ?? 'none',
      issues: [{ phase: fallback.phase ?? 'reader', code: fallback.code ?? OWNERSHIP_ISSUE_CODE }],
    });
  return attachFilesystemCleanup(primary, cleanup, code, message);
}
/** Read ONE own DATA property without ever executing a getter, an accessor or a Proxy trap
 *  on a nested object. `undefined` means "not a trusted own DATA value". */
function readOwnDataProperty(object, key) {
  if (object === null || (typeof object !== 'object' && typeof object !== 'function')) return undefined;
  let descriptor;
  try {
    descriptor = Object.getOwnPropertyDescriptor(object, key);
  } catch {
    return undefined;
  }
  return descriptor !== undefined && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/** Snapshot a bounded `filesystemCleanup` carrier as FRESH, VALIDATED DATA using own
 *  descriptors only. A hostile getter/iterator never executes and an unvalidated nested object is
 *  never trusted: anything that is not the exact bounded shape is simply absent (null). */
function readOwnCleanupData(carrier) {
  if (carrier === null || typeof carrier !== 'object') return null;
  const state = readOwnDataProperty(carrier, 'state');
  const effect = readOwnDataProperty(carrier, 'effect');
  const rawIssues = readOwnDataProperty(carrier, 'issues');
  if (typeof state !== 'string' || typeof effect !== 'string' || !Array.isArray(rawIssues)) return null;
  return filesystemCleanup({ state, effect, issues: readOwnBoundedIssues(rawIssues) });
}

/** Read an own-DATA issue list without executing a getter/iterator on a nested object. */
/** Read an array's `length` through ONE own DATA descriptor. A raw `.length` read would invoke a
 *  Proxy/accessor `get` trap during a supposedly safe earlier-carrier projection and could mask the
 *  original business primary. `Object.getOwnPropertyDescriptor` still fires a Proxy's own
 *  `getOwnPropertyDescriptor` trap, so a THROWING reflection trap is refused (null) rather than
 *  propagated: the enforceable contract is "no accessor invocation plus safe trap refusal", and the
 *  caller keeps its original primary either way. */
function readOwnArrayLength(value) {
  let descriptor;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, 'length');
  } catch {
    return null;
  }
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
  const length = descriptor.value;
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

function readOwnBoundedIssues(rawIssues) {
  const length = readOwnArrayLength(rawIssues);
  if (length === null) return [];
  // Bound the walk by the ACTUAL fixed phase inventory BEFORE the loop -- one issue per phase is
  // the existing carrier contract (both `filesystemCleanup` and `operationObservation` fold on that
  // inventory). An own-DATA length OUTSIDE that bounded row inventory is unrepresentable earlier
  // evidence: it is dropped without masking the primary, no sparse multi-billion-element array is ever
  // walked, and no unrelated universal cap is invented.
  const bound = Math.min(length, OPERATION_ISSUE_PHASES.length);
  const issues = [];
  for (let index = 0; index < bound; index += 1) {
    const issue = readOwnDataProperty(rawIssues, index);
    if (issue === null || typeof issue !== 'object') continue;
    const phase = readOwnDataProperty(issue, 'phase');
    const code = readOwnDataProperty(issue, 'code');
    if (typeof phase === 'string' && typeof code === 'string') issues.push({ phase, code });
  }
  return issues;
}

/** Snapshot an EARLIER finite DIRECTORY cleanup `{state, issues}` as fresh validated DATA using
 *  own descriptors only. A directory observation has NO `effect` field -- `effect` belongs to the
 *  leaf/read-resource `filesystemCleanup` shape. Requiring it here (as the Gen5 revision accidentally
 *  did) rejected EVERY ordinary `releaseOperation` and silently discarded earlier operation truth. */
function readOwnDirectoryCleanup(carrier) {
  if (carrier === null || typeof carrier !== 'object') return null;
  const state = readOwnDataProperty(carrier, 'state');
  const rawIssues = readOwnDataProperty(carrier, 'issues');
  if (!OPERATION_CLEANUP_STATES.includes(state) || !Array.isArray(rawIssues)) return null;
  return Object.freeze({ state, issues: Object.freeze(readOwnBoundedIssues(rawIssues)) });
}

/** Snapshot an EARLIER finite BACKUP operation observation as FRESH, VALIDATED DATA using own
 *  descriptors only. This helper has exactly ONE production caller -- production-update's
 *  `attachBoundedDiagnostic` -- and every ACTUAL case there is a BACKUP observation. The selected
 *  contract is that a backup carries NO archive progress, so `progress` is set to null WITHOUT reading
 *  the caller's progress value AT ALL: a caller array's iterator/accessor/length traps therefore never
 *  execute. This is a narrowing to actual production use, not a new registry/API/framework, and real
 *  ARCHIVE progress stays with its actual operation/transaction owner, unchanged.
 *
 *  A foreign kind, an inherited/accessor field, an absent `{state, issues}` cleanup or an invalid
 *  enum/digest is REJECTED (null) rather than coerced, so a cleaner read-guard settlement can never
 *  overwrite stronger earlier operation truth -- and an absent carrier is never turned into a
 *  fabricated clean observation. */
function readOwnBackupOperationData(carrier) {
  if (carrier === null || typeof carrier !== 'object') return null;
  const kind = readOwnDataProperty(carrier, 'kind');
  const movement = readOwnDataProperty(carrier, 'movement');
  const operationPath = readOwnDataProperty(carrier, 'path');
  const sourceDigest = readOwnDataProperty(carrier, 'sourceDigest');
  const destinationDigest = readOwnDataProperty(carrier, 'destinationDigest');
  const cleanup = readOwnDirectoryCleanup(readOwnDataProperty(carrier, 'cleanup'));
  if (kind !== 'backup') return null;
  if (!OPERATION_MOVEMENTS.includes(movement)) return null;
  if (cleanup === null) return null;
  if (operationPath !== undefined && operationPath !== null && typeof operationPath !== 'string') return null;
  if (sourceDigest !== null && !(typeof sourceDigest === 'string' && SHA256_HEX.test(sourceDigest))) return null;
  if (destinationDigest !== null && !(typeof destinationDigest === 'string' && SHA256_HEX.test(destinationDigest))) return null;
  return operationObservation({
    kind: 'backup',
    path: operationPath ?? null,
    movement,
    cleanup: cleanup.state,
    sourceDigest: sourceDigest ?? null,
    destinationDigest: destinationDigest ?? null,
    issues: cleanup.issues,
    progress: null,
  });
}

/** Merge two DIRECTORY cleanup `{state, issues}` values monotonically -- retention, uncertainty
 *  and every recorded issue survive; a later settlement can never overwrite a stronger earlier truth.
 *  There is deliberately NO `effect` field here: that belongs to the leaf/read-resource carrier. */
function mergeDirectoryCleanup(earlier, later) {
  const issues = [];
  const seen = new Set();
  for (const issue of [...(earlier?.issues ?? []), ...(later?.issues ?? [])]) {
    if (!issue || typeof issue !== 'object' || !OPERATION_ISSUE_PHASES.includes(issue.phase)) continue;
    if (seen.has(issue.phase)) continue;
    seen.add(issue.phase);
    issues.push(Object.freeze({ phase: issue.phase, code: normalizeIssueCode(issue.code) }));
  }
  return Object.freeze({
    state: worstEnumLabel(earlier?.state, later?.state, CLEANUP_STATE_ORDER, 'unknown'),
    issues: Object.freeze(issues),
  });
}

// Monotone orderings: an unvalidated or absent value is NEVER cleaner than a real observation.
const CLEANUP_STATE_ORDER = Object.freeze({ complete: 0, unknown: 1, retained: 2 });
const CLEANUP_EFFECT_ORDER = Object.freeze({ none: 0, created: 1, replaced: 2, unknown: 3 });

function worstEnumLabel(left, right, order, fallback) {
  const normalize = (value) => (typeof value === 'string' && Object.hasOwn(order, value) ? value : fallback);
  const a = normalize(left);
  const b = normalize(right);
  return order[a] >= order[b] ? a : b;
}

/** Merge two bounded cleanup carriers monotonically -- retention, uncertainty and every
 *  recorded issue survive; a later settlement can never overwrite a stronger earlier truth. */
function mergeFilesystemCleanup(earlier, later) {
  return filesystemCleanup({
    state: worstEnumLabel(earlier?.state, later?.state, CLEANUP_STATE_ORDER, 'unknown'),
    effect: worstEnumLabel(earlier?.effect, later?.effect, CLEANUP_EFFECT_ORDER, 'unknown'),
    issues: [...(earlier?.issues ?? []), ...(later?.issues ?? [])],
  });
}

/** Carry the bounded `filesystemCleanup` DATA of an INNER refusal onto an OUTER public
 *  refusal, merging monotonically. The OUTER refusal's own identity/message is preserved exactly; an
 *  outer target that cannot take the carrier is returned unchanged rather than replaced, so a fixed
 *  public refusal shape is never silently swapped for a wrapper. */
function carryFilesystemCleanupOnto(target, source) {
  const inner = readOwnCleanupData(readOwnDataProperty(source, 'filesystemCleanup'));
  if (inner === null) return target;
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return target;
  const existing = readOwnCleanupData(readOwnDataProperty(target, 'filesystemCleanup'));
  const merged = existing === null ? inner : mergeFilesystemCleanup(existing, inner);
  try {
    Object.defineProperty(target, 'filesystemCleanup', {
      value: merged, enumerable: false, writable: false, configurable: true,
    });
  } catch { /* the outer refusal is still the outcome */ }
  return target;
}
const SHA256_HEX = /^[a-f0-9]{64}$/u;
// The ONE finite per-entry archive progress vocabulary, carried as bounded own DATA
// through the raw transaction map (there is no journal file, registry or map).
const OPERATION_PROGRESS_MOVES = Object.freeze(['not-moved', 'moved', 'unknown']);
const OPERATION_PROGRESS_LINKS = Object.freeze(['not-created', 'created', 'unknown']);
const OPERATION_PROGRESS_KINDS = Object.freeze(['absent', 'file', 'dir', 'link', 'unknown']);

/** Fold arbitrary rows into the fixed finite progress shape, dropping anything that is not a finite
 *  row rather than leaking a caller object, exception or private path. */
function boundedProgress(rows) {
  if (!Array.isArray(rows)) return null;
  const bounded = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.entry !== 'string' || row.entry.length === 0 || row.entry.length > MAX_COMPONENT_LENGTH) continue;
    if (!OPERATION_PROGRESS_MOVES.includes(row.move)) continue;
    if (!OPERATION_PROGRESS_LINKS.includes(row.link)) continue;
    bounded.push(Object.freeze({
      entry: row.entry,
      priorKind: OPERATION_PROGRESS_KINDS.includes(row.priorKind) ? row.priorKind : 'unknown',
      move: row.move,
      link: row.link,
    }));
  }
  return Object.freeze(bounded);
}

/** The ONE plain, fresh, bounded operation observation. Every field is folded into its fixed enum
 *  and the issue list is bounded to one issue per fixed phase, so an operation can never leak raw
 *  OS text, a caller path it did not earn, config bytes or a descriptor. */
function operationObservation({
  kind = null,
  path: operationPath = null,
  movement = 'not-moved',
  cleanup = 'unknown',
  sourceDigest = null,
  destinationDigest = null,
  issues = [],
  progress = null,
} = {}) {
  const bounded = [];
  const seen = new Set();
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== 'object' || !OPERATION_ISSUE_PHASES.includes(issue.phase)) continue;
    if (seen.has(issue.phase)) continue;
    seen.add(issue.phase);
    bounded.push(Object.freeze({ phase: issue.phase, code: normalizeIssueCode(issue.code) }));
  }
  return Object.freeze({
    kind: OPERATION_KINDS.includes(kind) ? kind : null,
    path: typeof operationPath === 'string' ? operationPath : null,
    movement: OPERATION_MOVEMENTS.includes(movement) ? movement : 'unknown',
    cleanup: Object.freeze({
      state: OPERATION_CLEANUP_STATES.includes(cleanup) ? cleanup : 'unknown',
      issues: Object.freeze(bounded),
    }),
    sourceDigest: typeof sourceDigest === 'string' && SHA256_HEX.test(sourceDigest) ? sourceDigest : null,
    destinationDigest: typeof destinationDigest === 'string' && SHA256_HEX.test(destinationDigest)
      ? destinationDigest
      : null,
    progress: boundedProgress(progress),
  });
}

/** The ONE fixed typed operation refusal for a created-operation failure that is a REAL phase
 *  failure: the message is static/typed, the ORIGINAL primary is preserved as `cause`, and the
 *  prepared finite `releaseOperation` observation is carried WITHOUT granting any cleanup
 *  authority to whoever reads it. */
function releaseOperationFailure(primary, operation, code, message) {
  const error = new Error(message);
  error.code = code;
  error.cause = primary;
  error.releaseOperation = operation;
  return error;
}

/**
 * The ONE private per-operation descriptor ledger.
 *
 * Every descriptor a created operation opens is tracked here. A close is marked ATTEMPTED *before*
 * the syscall, so a throwing close is never retried against a descriptor number the runtime may
 * already have reused; the closed/error state is STICKY per entry; and each entry is settled
 * independently, so a close failure in one phase can never be aggregated into a different phase's
 * label. `recordIssue` is the caller's own bounded recorder (the publisher's `record`, the
 * operation owner's `record`), so the fixed issue vocabulary is unchanged.
 */
function createDescriptorLedger(fsOps, recordIssue) {
  const record = typeof recordIssue === 'function' ? recordIssue : () => {};
  const entries = [];
  const close = (entry, phase = 'descriptor-close') => {
    if (!entry || entry.attempted) return Boolean(entry && entry.closed);
    // Mark attempted BEFORE the syscall: a close is never retried.
    entry.attempted = true;
    try {
      fsOps.closeSync(entry.fd);
      entry.closed = true;
    } catch (error) {
      entry.closed = false;
      record(phase, safeErrorCode(error));
    }
    return entry.closed;
  };
  return {
    track(fd, label) {
      const entry = { fd, label: typeof label === 'string' ? label : '', attempted: false, closed: false };
      entries.push(entry);
      return entry;
    },
    close,
    /** Settle EVERY tracked entry exactly once and report whether every entry is now CLOSED. An
     *  entry whose earlier close failed is never retried, and its sticky failure keeps `closeAll`
     *  false -- a prior close failure can never be reported as a clean settlement. */
    closeAll() {
      for (const entry of entries) {
        if (entry.attempted) continue;
        close(entry);
      }
      return entries.every((entry) => entry.closed === true);
    },
    failed() {
      return entries.some((entry) => entry.attempted && entry.closed !== true);
    },
    settled() {
      return entries.every((entry) => entry.attempted);
    },
  };
}

/** Open a REAL, non-link directory and retain its exact BigInt device/inode identity. The
 *  descriptor is tracked by the caller's ledger, so it is settled exactly once by `closeAll`. */
function openHeldDirectory(fsOps, dir, ledger, label) {
  const fd = fsOps.openSync(dir, 'r');
  const entry = ledger.track(fd, label);
  let stat;
  try {
    stat = fsOps.fstatSync(fd, { bigint: true });
  } catch {
    throw ownershipRefusal();
  }
  if (!stat.isDirectory()) throw ownershipRefusal();
  return { fd, dir, entry, dev: stat.dev, ino: stat.ino, label };
}

/**
 * The ONE admission-then-hold directory primitive shared by the owned-leaf chain and the
 * created-directory operation.
 *
 * The directory is ADMITTED with a read-only `lstat` identity FIRST, and the FINAL `open`+`fstat` must
 * agree with that admitted identity (and the current path must still be a REAL non-link directory).
 * A directory REPLACED between admission and the final hold is therefore refused instead of being
 * adopted as this caller's authority -- and the check happens BEFORE any later mkdir/`wx` effect, so a
 * substituted root/group/relevant canonical ancestor can never receive a new child.
 */
function admitAndHoldDirectory(fsOps, dir, ledger, label) {
  let admitted;
  try {
    admitted = fsOps.lstatSync(dir, { bigint: true });
  } catch {
    throw ownershipRefusal();
  }
  if (admitted.isSymbolicLink() || !admitted.isDirectory()) throw ownershipRefusal();
  const hold = openHeldDirectory(fsOps, dir, ledger, label);
  if (hold.dev !== admitted.dev || hold.ino !== admitted.ino
      || !heldDirectoryMatches(fsOps, dir, hold)) {
    throw ownershipRefusal();
  }
  return hold;
}

/** The ONE owned-LEAF name grammar: exactly one ordinary path component. It is deliberately
 *  LOOSER than the release-identifier grammar, because a legitimate owned leaf is often dot-prefixed
 *  (`.env`, a `.name.<random>.tmp` scratch) while still never being a separator, a dot component,
 *  a NUL or an over-long name. Callers that need an identifier policy still use `assertReleaseId`. */
function isSafeLeafName(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_COMPONENT_LENGTH
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\u0000');
}

/** Lexical (code-unit) ordering: never locale ordering, so an inventory is reproducible. */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The ONE checked regular-file reader, shared by the tree inventory and the
 * source copy plan so no second EOF-hash implementation exists.
 *
 * Bounded contract: bind the CURRENT lstat and the HELD fstat (regular type, exact BigInt dev/ino,
 * mode, representable size) before reading; read completely up to the admitted size; re-check the
 * held descriptor and the current path after reading and reject any observed identity/type/size/
 * growth/replacement change. Every descriptor this reader acquires is settled EXACTLY ONCE through
 * the caller's ledger, and a close failure is reported as bounded uncertainty instead of being
 * swallowed -- there is NO other ledger that owns this descriptor. `captureBytes` additionally
 * returns the exact raw bytes for callers that must copy them verbatim.
 *
 * `maxBytes` is an OPTIONAL caller bound. It is checked against the ADMITTED lstat size
 * and again against the HELD fstat size, both BEFORE a single byte is read, so an oversized leaf is
 * refused without being consumed -- and it weakens none of the exact-size read contract above.
 */
function readCheckedRegularFile(fsOps, target, { ledger = null, record = () => {}, captureBytes = false, maxBytes = null } = {}) {
  if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw releaseFilesystemRefusal('owned read admission failed');
  }
  const withinBound = (size) => maxBytes === null || Number(size) <= maxBytes;
  // This call ALWAYS owns its own bounded recorder and forwards every phase to the caller's recorder.
  // The reader's own descriptor is settled exactly once here; a caller-supplied ledger is never
  // settled wholesale, because it holds descriptors this call does not own.
  const local = createPhaseRecorder();
  const note = (phase, code) => {
    local.record(phase, code);
    if (typeof record === 'function') record(phase, code);
  };
  const owned = ledger || createDescriptorLedger(fsOps, note);
  let retained = false;
  /** The ONE once-only reader-close observation. EVERY branch that closes the acquired reader
   *  descriptor records the reader's own close outcome in its LOCAL carrier (and forwards it to the
   *  caller's recorder) -- including the EARLY fstat and held-identity/mismatch refusals, which
   *  previously set `retained` without noting the phase. The caller's ledger is never settled
   *  wholesale, and a numeric FD is never retried. */
  const closeReader = (readerEntry) => {
    if (owned.close(readerEntry, 'reader-close')) return true;
    retained = true;
    note('reader-close', OWNERSHIP_ISSUE_CODE);
    return false;
  };
  /** The ONE read-resource refusal: the ORIGINAL primary is `cause`, the bounded `filesystemCleanup`
   *  DATA is always attached (never a bare Error), and the state reflects actual descriptor
   *  settlement rather than the failure kind. */
  const refuse = (primary, message, effect = 'none') => attachFilesystemCleanup(
    primary,
    filesystemCleanup({ state: retained ? 'retained' : 'complete', effect, issues: local.issues }),
    'RELEASE_FILESYSTEM_INVALID',
    message,
  );
  let current;
  try {
    current = fsOps.lstatSync(target, { bigint: true });
  } catch (error) {
    note('reader', safeErrorCode(error));
    throw refuse(error, 'owned read admission failed');
  }
  if (current.isSymbolicLink() || !current.isFile() || !Number.isSafeInteger(Number(current.size))) {
    note('reader', OWNERSHIP_ISSUE_CODE);
    throw refuse(null, 'owned read admission failed');
  }
  if (!withinBound(current.size)) {
    note('reader', OWNERSHIP_ISSUE_CODE);
    throw refuse(null, 'owned read exceeds its bound');
  }
  const admitted = {
    dev: current.dev, ino: current.ino, size: Number(current.size), mode: Number(current.mode & 0o777n),
  };
  let fd;
  try {
    fd = fsOps.openSync(target, 'r');
  } catch (error) {
    note('reader', safeErrorCode(error));
    throw refuse(error, 'owned read admission failed');
  }
  const entry = owned.track(fd, 'reader');
  let held;
  try {
    held = fsOps.fstatSync(fd, { bigint: true });
  } catch (error) {
    note('reader', safeErrorCode(error));
    closeReader(entry);
    throw refuse(error, 'owned read admission failed');
  }
  // The HELD descriptor must agree with the current path on regular type, exact dev/ino AND the
  // representable mode/size; a disagreement is an observed substitution, never a silent adoption.
  if (!held.isFile() || held.dev !== admitted.dev || held.ino !== admitted.ino
      || Number(held.mode & 0o777n) !== admitted.mode || Number(held.size) !== admitted.size) {
    note('reader', OWNERSHIP_ISSUE_CODE);
    closeReader(entry);
    throw refuse(null, 'owned read admission failed');
  }
  if (!withinBound(held.size)) {
    note('reader', OWNERSHIP_ISSUE_CODE);
    closeReader(entry);
    throw refuse(null, 'owned read exceeds its bound');
  }
  const hash = crypto.createHash('sha256');
  const chunks = captureBytes ? [] : null;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  // The admitted size is the READ BOUND: exactly that many bytes are consumed in remaining-count
  // chunks, so a source appended on every read can never keep this loop (or `captureBytes`) growing
  // without a bound. There is deliberately no guessed universal size cap.
  let remaining = admitted.size;
  let total = 0;
  let failed = null;
  let primary = null;
  while (remaining > 0) {
    const want = Math.min(buffer.length, remaining);
    let read;
    try {
      read = fsOps.readSync(fd, buffer, 0, want, null);
    } catch (error) {
      primary = error;
      note('reader', safeErrorCode(error));
      failed = 'owned read failed';
      break;
    }
    if (!Number.isSafeInteger(read) || read < 0) {
      note('reader', 'EIO');
      failed = 'owned read failed';
      break;
    }
    if (read === 0) {
      // Premature EOF: fewer bytes than were admitted were actually readable.
      note('reader', OWNERSHIP_ISSUE_CODE);
      failed = 'owned read changed while being read';
      break;
    }
    total += read;
    remaining -= read;
    hash.update(buffer.subarray(0, read));
    if (chunks) chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
  if (failed === null) {
    // Exactly ONE bounded one-byte growth probe after the admitted bytes: a file that legitimately
    // grew is an OBSERVED change and refuses rather than being silently truncated or silently
    // accepted. The reader never chases an arbitrarily growing stream to EOF.
    let probe = 0;
    try {
      probe = fsOps.readSync(fd, buffer, 0, 1, null);
    } catch (error) {
      primary = error;
      note('reader', safeErrorCode(error));
      failed = 'owned read verification failed';
    }
    if (failed === null && (!Number.isSafeInteger(probe) || probe !== 0)) {
      note('reader', OWNERSHIP_ISSUE_CODE);
      failed = 'owned read changed while being read';
    }
  }
  if (failed === null) {
    let afterHeld;
    let afterCurrent;
    try {
      afterHeld = fsOps.fstatSync(fd, { bigint: true });
      afterCurrent = fsOps.lstatSync(target, { bigint: true });
    } catch (error) {
      primary = error;
      note('reader', safeErrorCode(error));
      failed = 'owned read verification failed';
    }
    if (failed === null
        && (!afterHeld.isFile() || afterCurrent.isSymbolicLink() || !afterCurrent.isFile()
          || afterHeld.dev !== admitted.dev || afterHeld.ino !== admitted.ino
          || afterCurrent.dev !== admitted.dev || afterCurrent.ino !== admitted.ino
          || Number(afterHeld.mode & 0o777n) !== admitted.mode
          || Number(afterCurrent.mode & 0o777n) !== admitted.mode
          || Number(afterHeld.size) !== admitted.size
          || Number(afterCurrent.size) !== admitted.size
          || total !== admitted.size)) {
      note('reader', OWNERSHIP_ISSUE_CODE);
      failed = 'owned read changed while being read';
    }
  }
  if (failed !== null) {
    // This reader's OWN close issue is included in its LOCAL bounded carrier even when the
    // descriptor was tracked by a caller-supplied ledger, so a body+close fault never omits the
    // actual secondary from `filesystemCleanup`.
    closeReader(entry);
    throw refuse(primary, failed);
  }
  if (!closeReader(entry)) {
    // A close failure is explicit bounded uncertainty: the bytes were read, but the resource was NOT
    // provably released, so the caller must not treat this as a clean settlement.
    throw refuse(null, 'owned read close is uncertain');
  }
  return Object.freeze({
    sha256: hash.digest('hex'),
    size: admitted.size,
    mode: admitted.mode,
    dev: String(admitted.dev),
    ino: String(admitted.ino),
    bytes: chunks === null ? null : Buffer.concat(chunks),
  });
}

/** The ONE type-specific CONTENT projection. Fields that do not APPLY to an entry's type are
 *  normalized to `null` here, so a SOURCE directory/link row (which records `size:0`/`sha256:null`)
 *  and the matching DESTINATION row (which omits them) project and hash IDENTICALLY. There is
 *  deliberately only one codec: a second projection would silently produce two different digests for
 *  one semantic tree. Device/inode identity is NOT content and is kept separate below. */
function contentProjectionRow(entry) {
  return [
    entry.rel,
    entry.type,
    Number.isFinite(entry.mode) ? entry.mode & 0o777 : null,
    entry.type === 'file' ? entry.size : null,
    entry.type === 'file' ? entry.sha256 : null,
    entry.type === 'link' ? entry.target : null,
  ];
}

/** The canonical digest of one inventory: fixed field ORDER, lexical entry order, and an explicit
 *  choice about whether the (pathname-bound) device/inode identity participates. */
function digestInventory(entries, { includeIdentity = true } = {}) {
  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    const row = contentProjectionRow(entry);
    if (includeIdentity) row.push(entry.dev ?? null, entry.ino ?? null);
    hash.update(`${JSON.stringify(row)}\n`);
  }
  return hash.digest('hex');
}

/**
 * One complete lexical inventory of a real directory TREE. Every included regular file is read to
 * EOF and hashed; every directory (including an empty one) and every literal symlink target is
 * recorded. A special entry (FIFO/socket/device) is an ownership refusal, because it is neither a
 * product file nor a reviewed dependency link.
 */
function captureTreeInventory(fsOps, root, { record = () => {}, phase = 'inventory', ledger = null } = {}) {
  const entries = [];
  const walk = (dir, prefix) => {
    let names;
    try {
      names = [...fsOps.readdirSync(dir)].sort(compareCodeUnits);
    } catch (error) {
      record(phase, safeErrorCode(error));
      throw ownershipRefusal();
    }
    for (const name of names) {
      const absolute = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let stat;
      try {
        stat = fsOps.lstatSync(absolute, { bigint: true });
      } catch (error) {
        record(phase, safeErrorCode(error));
        throw ownershipRefusal();
      }
      if (stat.isDirectory()) {
        entries.push({ rel, type: 'dir', mode: Number(stat.mode & 0o777n), dev: String(stat.dev), ino: String(stat.ino) });
        walk(absolute, rel);
        continue;
      }
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = fsOps.readlinkSync(absolute);
        } catch (error) {
          record(phase, safeErrorCode(error));
          throw ownershipRefusal();
        }
        // The link's OWN BigInt identity is recorded SEPARATELY from its literal text: a replacement
        // link carrying the same text is a different inode and must never satisfy the comparison.
        entries.push({
          rel, type: 'link', target, mode: Number(stat.mode & 0o777n), dev: String(stat.dev), ino: String(stat.ino),
        });
        continue;
      }
      if (stat.isFile()) {
        let read;
        try {
          read = readCheckedRegularFile(fsOps, absolute, { record, ledger });
        } catch (error) {
          // A read/close uncertainty is NEVER silently dropped: the caller must retain rather than
          // delete on an inventory it could not establish, and the read-resource carrier travels
          // with this refusal instead of being flattened into a bare ownership refusal.
          record(phase, OWNERSHIP_ISSUE_CODE);
          throw carryReadRefusal(error, 'RELEASE_FILESYSTEM_INVALID', 'invalid owned release path', {
            state: 'retained', effect: 'none', phase, code: OWNERSHIP_ISSUE_CODE,
          });
        }
        entries.push({
          rel, type: 'file', mode: read.mode, size: read.size, sha256: read.sha256,
          dev: read.dev, ino: read.ino,
        });
        continue;
      }
      // FIFO/socket/device/unknown: never an owned or reviewed entry.
      record(phase, OWNERSHIP_ISSUE_CODE);
      throw ownershipRefusal();
    }
  };
  walk(root, '');
  return Object.freeze({
    entries: Object.freeze(entries),
    digest: digestInventory(entries, { includeIdentity: true }),
    contentDigest: digestInventory(entries, { includeIdentity: false }),
  });
}

/** Compare two inventories entry-for-entry. `includeIdentity` participates in the comparison for a
 *  SAME-tree bookend (source before/after) and is deliberately false for a destination projection,
 *  whose regular files and directories are new inodes by construction. */
function inventoryDifference(before, after, { includeIdentity = true } = {}) {
  if (before.length !== after.length) return 'length';
  for (let index = 0; index < before.length; index += 1) {
    const left = before[index];
    const right = after[index];
    if (left.rel !== right.rel) return 'order';
    if (left.type !== right.type) return `type:${left.rel}`;
    if ((left.mode & 0o777) !== (right.mode & 0o777)) return `mode:${left.rel}`;
    if (left.type === 'link') {
      if (left.target !== right.target) return `link:${left.rel}`;
    } else if (left.type === 'file') {
      if (left.size !== right.size || left.sha256 !== right.sha256) return `bytes:${left.rel}`;
    }
    // A LINK's and a DIRECTORY's own identity participate exactly like a file's: a same-text
    // replacement link is a different inode and must not satisfy a same-tree comparison.
    if (includeIdentity && (left.dev !== right.dev || left.ino !== right.ino)) return `identity:${left.rel}`;
  }
  return null;
}

/** Assert that `dir` is a directory whose whole chain up to (and including) the canonical `root`
 *  resolves to REAL directories that stay INSIDE the canonical root, and return `dir`'s canonical
 *  form. A contained internal alias (`.state` -> `state-real`) stays legitimate exactly as the
 *  existing ownership admission already permits; an escaping/dangling/non-directory component
 *  refuses. This NEVER creates a parent directory and never follows an alias outside the root. */
function assertRealParentsWithin(fsOps, root, dir) {
  const resolvedRoot = canonicalInstallRoot(root);
  let current = path.resolve(dir);
  for (;;) {
    let real;
    let realStat;
    try {
      real = fsOps.realpathSync(current);
      realStat = fsOps.statSync(real);
    } catch {
      throw ownershipRefusal();
    }
    if (!realStat.isDirectory()) throw ownershipRefusal();
    if (!containedIn(resolvedRoot, real)) throw ownershipRefusal();
    if (current === resolvedRoot) return resolvedRoot;
    const parent = path.dirname(current);
    if (parent === current) throw ownershipRefusal();
    current = parent;
  }
}

/**
 * The PRIVATE owned-new-leaf preparation.
 *
 * It returns an OPAQUE per-call handle whose ORIGINAL install root, canonical parent chain and live
 * own-leaf read guard remain held for as long as the caller needs them -- through a mutable guarded
 * rename and its failure cleanup -- instead of closing and re-adopting whichever parent happens to
 * occupy the pathname later. There is no fourth directory-operation kind: every refusal carries the
 * bounded `filesystemCleanup` DATA (state/effect/issues), never a fake operation observation.
 *
 * Guarantees: `open(name,'wx',0600)` is exclusive (an occupied leaf of any type is never followed,
 * replaced or adopted; a KNOWN EEXIST regular non-link winner is reported as `created:false` and is
 * never removed by this call); the created inode is captured from the writer descriptor immediately
 * and a matching read guard is opened and compared while the writer is still held; the exact
 * prepared bytes are written with a complete short-write loop; the writer is closed exactly once,
 * attempted-marked; every acquired descriptor is settled exactly once by `settle()`; and a close
 * failure is reported as retained uncertainty instead of a clean success.
 */
function prepareOwnedNewLeaf({ installRoot = null, dir, name, payload, assertAuthority = null } = {}, { fsOps = fs, record = null } = {}) {
  if (typeof dir !== 'string' || !dir) throw releaseFilesystemRefusal('invalid owned leaf');
  if (!isSafeLeafName(name)) throw releaseFilesystemRefusal('invalid owned leaf');
  if (typeof fsOps.writeSync !== 'function' || typeof fsOps.readSync !== 'function') {
    throw releaseFilesystemRefusal('invalid owned leaf');
  }
  const bytes = typeof payload === 'string'
    ? Buffer.from(payload, 'utf8')
    : (Buffer.isBuffer(payload) ? Buffer.copyBytesFrom(payload) : null);
  if (bytes === null) throw releaseFilesystemRefusal('invalid owned leaf');

  // One bounded recorder is ALWAYS owned here (never a no-op), and it additionally forwards every
  // phase to the caller's recorder when one was supplied.
  const local = createPhaseRecorder();
  const note = (phase, code) => {
    local.record(phase, code);
    if (typeof record === 'function') record(phase, code);
  };
  const ledger = createDescriptorLedger(fsOps, note);
  let retained = false;
  const settle = () => {
    const allClosed = ledger.closeAll();
    if (!allClosed) {
      retained = true;
      note('descriptor-close', OWNERSHIP_ISSUE_CODE);
    }
    return Object.freeze({
      state: retained ? 'retained' : 'complete',
      issues: Object.freeze(local.issues.map((issue) => Object.freeze({ phase: issue.phase, code: issue.code }))),
    });
  };
  const cleanup = (state, effect) => filesystemCleanup({
    state: retained ? 'retained' : state, effect, issues: local.issues,
  });
  const refuse = (primary, state, effect) =>
    attachFilesystemCleanup(primary, cleanup(state, effect), 'RELEASE_FILESYSTEM_INVALID', 'invalid owned leaf');

  const target = path.join(dir, name);
  let resolvedRoot = null;
  // The PARENT hold is taken on the CANONICAL parent, so a contained internal alias (`.state` ->
  // `state-real`) stays legitimate while an escaping/dangling component already refused above.
  let canonicalDir = null;
  try {
    canonicalDir = fsOps.realpathSync(dir);
    if (installRoot !== null) resolvedRoot = assertRealParentsWithin(fsOps, installRoot, dir);
  } catch (error) {
    note('admission', issueCodeOf(error));
    retained = true;
    settle();
    throw refuse(error, 'retained', 'none');
  }
  // EVERY relevant ORIGINAL physical canonical ancestor between the install root and the leaf
  // parent is retained and rechecked -- not just the root and the terminal parent. An original state
  // ancestor moved outside the installation and replaced by a symlink back is a CHANGED canonical
  // chain, and a same-inode hard-linked leaf under a replaced root must never authorize cleanup in a
  // foreign namespace.
  const ancestorDirs = [];
  if (resolvedRoot !== null) {
    let current = canonicalDir;
    for (;;) {
      ancestorDirs.unshift(current);
      if (current === resolvedRoot) break;
      const parent = path.dirname(current);
      if (parent === current || !containedIn(resolvedRoot, parent)) {
        ancestorDirs.length = 0;
        break;
      }
      current = parent;
    }
    if (ancestorDirs.length === 0) ancestorDirs.push(resolvedRoot, canonicalDir);
  }
  let rootHold = null;
  let parentHold = null;
  const ancestorHolds = [];
  try {
    if (resolvedRoot !== null) {
      rootHold = admitAndHoldDirectory(fsOps, resolvedRoot, ledger, 'leaf-root');
    }
    // Every canonical ancestor is ADMITTED and then held: an original state ancestor that is moved
    // aside and replaced (by a new directory OR by a symlink back to the moved one) is a CHANGED
    // canonical chain, not a fresh admission.
    for (const ancestor of ancestorDirs) {
      if (ancestor === resolvedRoot || ancestor === canonicalDir) continue;
      const hold = admitAndHoldDirectory(fsOps, ancestor, ledger, 'leaf-ancestor');
      ancestorHolds.push({ dir: ancestor, hold });
    }
    parentHold = admitAndHoldDirectory(fsOps, canonicalDir, ledger, 'leaf-parent');
    // The caller may bind authority it ALREADY holds (for example the prepared backup read guards)
    // before any effect of this leaf.
    if (typeof assertAuthority === 'function') assertAuthority();
  } catch (error) {
    note('hold', issueCodeOf(error));
    retained = true;
    settle();
    throw refuse(error, 'retained', 'none');
  }

  const parentIdentity = { dev: parentHold.dev, ino: parentHold.ino };
  // ── the ONE lexical original-authority predicate ─────────────────────────────────────────────
  // `makeHandle` below is a FACTORY, so nothing inside the returned instance may call back through
  // the factory function itself. Every predicate is bound to an explicit per-instance STATE record
  // and the returned object closes over that SAME record, so `assertOriginal`/`removeOwnLeaf`/
  // `ownInodeAt` always operate on the instance they were returned from instead of throwing a
  // TypeError out of a cleanup path (which would replace the real primary and skip `settle`).
  /** Does a LIVE, not-yet-attempted descriptor of this instance still name the created inode? The
   *  read guard is preferred, but the WRITER is an equally valid proof while it is still held: a
   *  guard-acquisition failure must not force this call to close its only proven handle and then
   *  re-adopt whatever later occupies the pathname. */
  const liveOwnIdentity = (state) => {
    for (const entry of [state.guardEntry, state.writerEntry]) {
      if (!entry || entry.attempted) continue;
      let stat;
      try {
        stat = fsOps.fstatSync(entry.fd, { bigint: true });
      } catch {
        continue;
      }
      if (stat.isFile() && stat.dev === state.identity.dev && stat.ino === state.identity.ino) return true;
    }
    return false;
  };
  /** The COMPLETE original canonical chain: the retained install root, EVERY relevant canonical
   *  ancestor and the terminal parent still name their admitted paths. This is rechecked immediately
   *  before `wx`, before every mutation/cleanup observation and before a one-shot clean return. */
  const chainHeld = () => {
    if (rootHold && !heldDirectoryMatches(fsOps, resolvedRoot, rootHold)) return false;
    if (!heldDirectoryMatches(fsOps, canonicalDir, parentHold)) return false;
    for (const { dir: ancestorDir, hold } of ancestorHolds) {
      if (!heldDirectoryMatches(fsOps, ancestorDir, hold)) return false;
    }
    return true;
  };
  /** Live original-authority check: the retained root/canonical-ancestor/parent descriptors still
   *  name their admitted paths, and (for a leaf this call created) a live own descriptor plus the
   *  current non-link path still name the captured inode. A race winner is NOT this call's inode to
   *  prove. */
  const authoritative = (state) => {
    if (!chainHeld()) return false;
    if (!state.created) return true;
    if (!liveOwnIdentity(state)) return false;
    return ownInodeHeld(state, target);
  };
  /** Narrow trusted predicate: does the CURRENT non-link inode at `candidate` equal the inode this
   *  call created? It never leaks the identity, and it answers false once this call holds no live
   *  descriptor for that inode. */
  const ownInodeHeld = (state, candidate) => {
    if (!state.created) return false;
    if (!liveOwnIdentity(state)) return false;
    let current;
    try {
      current = fsOps.lstatSync(candidate, { bigint: true });
    } catch {
      return false;
    }
    return !current.isSymbolicLink() && current.isFile()
      && current.dev === state.identity.dev && current.ino === state.identity.ino;
  };
  /** Remove ONLY the leaf this call created, and only while the ORIGINAL root/parent AND a live own
   *  descriptor still prove the captured inode. Returns the ACTUAL namespace effect of this attempt:
   *  `none` when this call's leaf is gone, `created` when the created leaf is retained in place, and
   *  `unknown` when this call cannot prove what the pathname now names (a collided, replaced,
   *  unidentified or foreign leaf is RETAINED, never unlinked by remembered pathname). */
  const removeHeldLeaf = (state) => {
    // An exclusive `wx` open that never succeeded created NOTHING and holds no descriptor,
    // so the namespace effect of THIS call is `none` -- there is no leaf to remove and no ambiguity
    // about what this call made. A creation that DID succeed but whose identity could not be captured
    // (the writer is held) is a genuinely ambiguous case and stays `unknown`.
    if (!state.created) return state.writerEntry ? 'unknown' : 'none';
    if (!authoritative(state)) {
      note('cleanup', OWNERSHIP_ISSUE_CODE);
      retained = true;
      return 'unknown';
    }
    try {
      fsOps.unlinkSync(target);
      return 'none';
    } catch (error) {
      const code = safeErrorCode(error);
      note('cleanup', code === 'ENOENT' ? OWNERSHIP_ISSUE_CODE : issueCodeOf(error));
      retained = true;
      return code === 'ENOENT' ? 'none' : 'created';
    }
  };
  /** Cleanup + INDEPENDENT settlement for a failure branch. The ORIGINAL primary is never masked by
   *  a cleanup or close fault, every acquired descriptor is still settled exactly once, and the
   *  reported namespace EFFECT is what actually happened rather than the failure kind: a failed own
   *  leaf that was successfully removed is `none`, a retained created leaf is `created`, and an
   *  ambiguous namespace is `unknown`. */
  const cleanupFailure = (state) => {
    let effect = 'unknown';
    try {
      effect = removeHeldLeaf(state);
    } catch (error) {
      note('cleanup', issueCodeOf(error));
      retained = true;
      effect = 'unknown';
    }
    let settledState = 'retained';
    try {
      settledState = settle().state;
    } catch (error) {
      note('descriptor-close', issueCodeOf(error));
      retained = true;
    }
    // `complete` is reported ONLY when every descriptor settled AND the namespace really is clean:
    // any residual own leaf (`created`/`unknown`) is a retained obligation even if the resources
    // closed cleanly.
    return {
      state: retained || effect !== 'none' ? 'retained' : settledState,
      effect,
    };
  };
  const makeHandle = (state) => {
    const bound = Object.freeze({
      created: state.created, identity: state.identity,
      writerEntry: state.writerEntry ?? null, guardEntry: state.guardEntry ?? null,
    });
    return Object.freeze({
      path: target,
      created: bound.created,
      settle,
      assertOriginal: () => authoritative(bound),
      ownInodeAt: (candidate) => ownInodeHeld(bound, candidate),
      removeOwnLeaf: () => removeHeldLeaf(bound) === 'none',
      parentIdentity,
    });
  };

  let writer = null;
  // The COMPLETE original canonical chain is rechecked IMMEDIATELY BEFORE the exclusive
  // `wx` creation. A replacement observed during the final open/fstat therefore never receives a new
  // child, and the check is not deferred into a later (or inside-mkdir) bounded substitution seam.
  if (!chainHeld()) {
    note('create', OWNERSHIP_ISSUE_CODE);
    retained = true;
    settle();
    throw refuse(null, 'retained', 'none');
  }
  try {
    writer = ledger.track(fsOps.openSync(target, 'wx', 0o600), 'leaf-writer');
  } catch (error) {
    // A race winner is ONLY a KNOWN EEXIST with an admitted regular non-link current leaf; every
    // other open error is a refusal, never a clean regular win.
    let raced = null;
    try { raced = fsOps.lstatSync(target); } catch { raced = null; }
    if (safeErrorCode(error) === 'EEXIST' && raced !== null && !raced.isSymbolicLink() && raced.isFile()) {
      // A KNOWN regular winner is never removed, replaced or adopted, but its descriptor
      // settlement is still REPORTED: an ambiguous close is uncertainty, never a clean race win.
      const winner = makeHandle({ created: false, identity: null, guardEntry: null });
      if (winner.settle().state !== 'complete') {
        retained = true;
        throw refuse(null, 'retained', 'none');
      }
      return winner;
    }
    note('create', safeErrorCode(error));
    throw refuse(error, cleanupFailure({ created: false, identity: null }).state, 'none');
  }
  let identity = null;
  let guardEntry = null;
  try {
    const stat = fsOps.fstatSync(writer.fd, { bigint: true });
    if (!stat.isFile()) throw ownershipRefusal();
    identity = { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    // An UNIDENTIFIED own leaf: nothing may be removed. The writer descriptor is still settled
    // exactly once, and the refusal reports the retained obligation.
    note('create', issueCodeOf(error));
    const outcome = cleanupFailure({ created: false, identity: null, writerEntry: writer });
    throw refuse(error, outcome.state === 'complete' ? 'complete' : 'retained', 'created');
  }
  try {
    guardEntry = ledger.track(fsOps.openSync(target, 'r'), 'leaf-guard');
    const guardStat = fsOps.fstatSync(guardEntry.fd, { bigint: true });
    if (!guardStat.isFile() || guardStat.dev !== identity.dev || guardStat.ino !== identity.ino) {
      throw ownershipRefusal();
    }
  } catch (error) {
    note('guard', issueCodeOf(error));
    // The WRITER is deliberately still held here: this call reconciles/removes only while a matching
    // ORIGINAL handle actually proves the created inode, and never closes its sole proven handle and
    // then re-adopts whatever occupies the pathname.
    const outcome = cleanupFailure({ created: true, identity, writerEntry: writer, guardEntry });
    throw refuse(error, outcome.state, outcome.effect);
  }
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = fsOps.writeSync(writer.fd, bytes, offset, bytes.length - offset);
      if (!Number.isSafeInteger(written) || written <= 0) {
        const error = new Error('incomplete owned write');
        error.code = 'EIO';
        throw error;
      }
      offset += written;
    }
  } catch (error) {
    note('write', issueCodeOf(error));
    // A fully cleaned write failure (own leaf removed, every descriptor closed) IS `complete` with
    // effect `none`; only a real residual obligation is `retained`.
    const outcome = cleanupFailure({ created: true, identity, writerEntry: writer, guardEntry });
    throw refuse(error, outcome.state === 'complete' ? 'complete' : 'retained', outcome.effect);
  }
  // Writer close exactly once, attempted-marked: an ambiguous close retains the obligation.
  if (!ledger.close(writer, 'writer-close')) {
    const outcome = cleanupFailure({ created: true, identity, writerEntry: writer, guardEntry });
    throw refuse(null, 'retained', outcome.effect);
  }
  // The ORIGINAL root/parent holds and the LIVE own read guard stay open for the caller: a mutable
  // caller must be able to prove its original authority right up to its one rename.
  return makeHandle({ created: true, identity, writerEntry: writer, guardEntry });
}
// @a4-epilogue-begin
srv.$provide({
  get ID_PATTERN() { return ID_PATTERN; }, get MAX_ID_LENGTH() { return MAX_ID_LENGTH; },
  get MAX_COMPONENT_LENGTH() { return MAX_COMPONENT_LENGTH; },
  get ID_LABEL_PHRASES() { return ID_LABEL_PHRASES; },
  get OWNED_GROUP_LAYOUT_FIELDS() { return OWNED_GROUP_LAYOUT_FIELDS; },
  get METADATA_KINDS() { return METADATA_KINDS; }, get STORAGE_ANCHOR_FILE() { return STORAGE_ANCHOR_FILE; },
  get STORAGE_ANCHOR_SCHEMA_VERSION() { return STORAGE_ANCHOR_SCHEMA_VERSION; },
  get STORAGE_ANCHOR_MAX_BYTES() { return STORAGE_ANCHOR_MAX_BYTES; },
  get IMMUTABLE_ISSUE_PHASES() { return IMMUTABLE_ISSUE_PHASES; },
  get IMMUTABLE_PUBLICATIONS() { return IMMUTABLE_PUBLICATIONS; },
  get IMMUTABLE_SYNC_STATES() { return IMMUTABLE_SYNC_STATES; },
  get IMMUTABLE_CLEANUP_STATES() { return IMMUTABLE_CLEANUP_STATES; },
  get ALLOWED_ISSUE_CODES() { return ALLOWED_ISSUE_CODES; },
  get DEFAULT_ISSUE_CODE() { return DEFAULT_ISSUE_CODE; },
  get OWNERSHIP_ISSUE_CODE() { return OWNERSHIP_ISSUE_CODE; },
  get RETAINING_CLEANUP_PHASES() { return RETAINING_CLEANUP_PHASES; },
  get OPERATION_KINDS() { return OPERATION_KINDS; },
  get OPERATION_GROUP_FOR_KIND() { return OPERATION_GROUP_FOR_KIND; },
  get RETAINING_OPERATION_PHASES() { return RETAINING_OPERATION_PHASES; },
  get filesystemCleanup() { return filesystemCleanup; },
  get createPhaseRecorder() { return createPhaseRecorder; },
  get attachFilesystemCleanup() { return attachFilesystemCleanup; },
  get carryReadRefusal() { return carryReadRefusal; },
  get readOwnDataProperty() { return readOwnDataProperty; },
  get readOwnCleanupData() { return readOwnCleanupData; },
  get readOwnBackupOperationData() { return readOwnBackupOperationData; },
  get mergeDirectoryCleanup() { return mergeDirectoryCleanup; },
  get mergeFilesystemCleanup() { return mergeFilesystemCleanup; },
  get carryFilesystemCleanupOnto() { return carryFilesystemCleanupOnto; },
  get SHA256_HEX() { return SHA256_HEX; }, get operationObservation() { return operationObservation; },
  get releaseOperationFailure() { return releaseOperationFailure; },
  get createDescriptorLedger() { return createDescriptorLedger; },
  get openHeldDirectory() { return openHeldDirectory; },
  get admitAndHoldDirectory() { return admitAndHoldDirectory; },
  get readCheckedRegularFile() { return readCheckedRegularFile; },
  get digestInventory() { return digestInventory; },
  get captureTreeInventory() { return captureTreeInventory; },
  get inventoryDifference() { return inventoryDifference; },
  get prepareOwnedNewLeaf() { return prepareOwnedNewLeaf; },
}, 'ccccccccccccccccccccffffffffffcffffffffff');
}; // @a4-epilogue-end
