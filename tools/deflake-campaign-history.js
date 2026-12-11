#!/usr/bin/env node
'use strict';

// The persistent custody of an ALREADY-completed strict named-Node
// deflake campaign, plus the offline reader that inspects one afterwards.
//
// Scope, deliberately narrow:
//   * this module OWNS ARCHIVE STORAGE ONLY. It is not a second process lifecycle, it
//     never runs, cleans, retries or quarantines anything, and no rule here changes what
//     the shell qualifies;
//   * it takes an already-executed attempt (the frozen source record plus that attempt's
//     run receipt) and copies the DECLARED bytes -- the original receipt, the original
//     native spool and the executed selected source -- into a private archive, verifying
//     the copied bytes through the existing strict predicate before publishing;
//   * the reader returns a HISTORICAL OBSERVATION (CAPTURED_HISTORY), never PASS/CACHED
//     and never a fresh verification: it opens no old origin/snapshot/result/output or
//     fixture path, runs no Git, executes no archived code, and synthesizes nothing.
//
// Trust follows the rest of this harness: cooperative local evidence plus owner/mode and
// no-follow checks and an externally retained completed-manifest SHA256. A same-UID actor
// able to replace BOTH the archive and the caller's expected digest is outside this trust
// model -- hashes do not solve that, and no claim of full closure, power-loss durability
// or a release/PASS verdict is made anywhere here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateTestResult, validateNativeSourceRow, inspectNativeOutput } = require('./test-result-schema');
const { TAP_PARSE_BYTES } = require('./test-process-launcher');

const SCHEMA = 1;
const CAPTURE_KIND = 'deflake-node-attempt-capture';
const SEAL_KIND = 'deflake-node-campaign-seal';
const COMPLETED_KIND = 'deflake-node-campaign-completed';
const POLICY_REVISION = 'strict-node-attempt-v1';
// "Record policy revision and hashes of source helper, strict verifier, schema and
// launcher". This is POLICY IDENTITY, not a dependency-closure claim: a hash of the four
// files that took part in the decision, nothing about their transitive imports.
const POLICY_FILES = Object.freeze([
  'deflake-source-snapshot.js',
  'strict-node-attempt-evidence.js',
  'test-result-schema.js',
  'test-process-launcher.js',
]);
const ATTEMPT_MEMBERS = Object.freeze(['source.json', 'receipt.json', 'output.log', 'selected.bin']);
const STATE_NAMESPACE = Object.freeze(['ctm-memda', 'deflake-campaigns']);
const DIGEST_RE = /^[a-f0-9]{64}$/;
const TREE_RE = /^[a-f0-9]{40}$/;
const RUN_ID_RE = /^[a-f0-9-]{36}$/;
const COPY_CHUNK_BYTES = 64 * 1024;

// the reader's fixed, content-free refusal vocabulary. A refusal never carries a path,
// a run identity, a test name, an argument or a caught raw message.
const HISTORY_ERRORS = Object.freeze({
  identity: 'history identity',
  manifest: 'history manifest',
  members: 'history members',
  binding: 'history binding',
  completion: 'history completion',
});

class HistoryRefusal extends Error {
  constructor(category) {
    super(category);
    this.name = 'HistoryRefusal';
    this.category = category;
  }
}
function refuse(category) { throw new HistoryRefusal(category); }

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
// tools/test-process-launcher.js#digestFiles' recipe for ONE declared path: the path string
// itself, then the bytes at it. Recomputed here -- never re-written into digestFiles and
// never relabelled to an archive path -- so the reader can prove the recipe offline
// without opening the original file.
function declaredArtifactDigest(declaredPath, bytes) {
  return crypto.createHash('sha256').update(declaredPath).update(bytes).digest('hex');
}
function insidePath(root, candidate) {
  if (typeof root !== 'string' || typeof candidate !== 'string') return false;
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function isOwnedPrivateDirectory(stat) {
  return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700;
}
function isOwnedPrivateLeaf(stat) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600;
}
function assertPrivateDirectoryAt(target, fsImpl, category) {
  if (category !== undefined) {
    let stat;
    try { stat = fsImpl.lstatSync(target); } catch { refuse(category); }
    if (!isOwnedPrivateDirectory(stat)) refuse(category);
    return;
  }
  if (!isOwnedPrivateDirectory(fsImpl.lstatSync(target))) throw new Error('archive directory is not an owned private directory');
}
// A module-owned level below the state base: created 0700 exclusively when absent, and
// validated (never chmod'd, never adopted) when it already exists. An unsafe existing
// level is a refusal, not something this module repairs.
function ensurePrivateLevel(target, fsImpl) {
  let stat = null;
  try { stat = fsImpl.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat === null) {
    try {
      fsImpl.mkdirSync(target, { mode: 0o700 });
      fsImpl.chmodSync(target, 0o700);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // A SHARED namespace level is a creation race, not an exclusive allocation. A
      // concurrent winner that published it first is re-lstat'd and VALIDATED -- safe 0700,
      // same UID, not a link -- and reused. Nothing unsafe is adopted and nothing is chmod'd.
      stat = fsImpl.lstatSync(target);
    }
  }
  if (!isOwnedPrivateDirectory(stat)) throw new Error('archive level is not an owned private directory');
}

// PER-RUN levels are the opposite: strictly exclusive. An EEXIST is a collision, never
// adopted, never retried and never inspected for reusable bytes.
function allocateExclusive(target, fsImpl, message) {
  try {
    fsImpl.mkdirSync(target, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(message);
    throw error;
  }
  fsImpl.chmodSync(target, 0o700);
}

// The canonical spelling of a requested archive path is derived from its nearest
// EXISTING ancestor BEFORE anything is created, so an absent base reached through a
// symlinked parent cannot silently land inside the captured checkout. The requested path is
// NOT required to exist; `existed` says whether it already did.
function canonicalCandidate(requested, fsImpl) {
  const segments = [];
  let prefix = path.resolve(requested);
  for (;;) {
    let stat = null;
    try { stat = fsImpl.lstatSync(prefix); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat !== null) {
      // An ancestor may legitimately be an alias (macOS /var -> /private/var); it is resolved
      // exactly as the OS would resolve it, and the resolution must be a directory.
      const resolved = fsImpl.realpathSync(prefix);
      if (!isOwnedDirectory(fsImpl.lstatSync(resolved))) throw new Error('archive state base is not a directory');
      return { canonical: segments.length ? path.join(resolved, ...segments) : resolved, existed: segments.length === 0 };
    }
    const parent = path.dirname(prefix);
    if (parent === prefix) throw new Error('archive state base has no existing ancestor');
    segments.unshift(path.basename(prefix));
    prefix = parent;
  }
}

function isOwnedDirectory(stat) {
  return stat.isDirectory();
}

// A resolved archive path may never land inside the tree this campaign is capturing: that
// would mutate the very source the campaign is about to re-check.
function rejectInsideCapturedSource(record, canonical) {
  for (const root of [record.originRoot, record.snapshotRoot]) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    if (canonical === path.resolve(root) || insidePath(root, canonical)) {
      throw new Error('archive state base is inside the captured source tree');
    }
  }
}

// Creating (or reusing) a path is not the same as owning the identity that ends up there.
// Whatever now occupies the planned canonical spelling must still BE that spelling -- an ordinary
// directory, not a link to somewhere else -- before any namespace level is formed beneath it. A
// changed identity is refused; nothing is adopted, retried or repaired.
function assertCanonicalIdentity(record, planned, fsImpl) {
  let actual;
  try { actual = fsImpl.realpathSync(planned); } catch { throw new Error('archive state base identity changed after creation'); }
  if (actual !== planned) throw new Error('archive state base identity changed after creation');
  const stat = fsImpl.lstatSync(actual);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive state base is not an ordinary directory');
  rejectInsideCapturedSource(record, actual);
}

function requestedIsSymlink(requested, fsImpl) {
  let stat = null;
  try { stat = fsImpl.lstatSync(path.resolve(requested)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return stat !== null && stat.isSymbolicLink();
}

function resolveCampaignParent(record, archiveRoot, fsImpl) {
  if (archiveRoot !== undefined) {
    if (typeof archiveRoot !== 'string' || !path.isAbsolute(archiveRoot)) throw new Error('archive root must be an absolute path');
    // An explicit archiveRoot IS itself a module-owned level, so a direct symlink there is
    // refused rather than followed into a foreign referent. Ancestor aliases stay valid.
    if (requestedIsSymlink(archiveRoot, fsImpl)) throw new Error('archive root is a symbolic link');
    const { canonical, existed } = canonicalCandidate(archiveRoot, fsImpl);
    rejectInsideCapturedSource(record, canonical);
    // An explicit archiveRoot IS a module-owned private level, so it is created 0700 when
    // absent -- tolerating a concurrent winner only by re-validating it -- and validated when
    // it already exists. Its own ancestors are ordinary directories.
    if (existed) assertPrivateDirectoryAt(canonical, fsImpl);
    else {
      fsImpl.mkdirSync(path.dirname(canonical), { recursive: true, mode: 0o700 });
      ensurePrivateLevel(canonical, fsImpl);
    }
    // Final identity/directory/private validation of what the requested path actually is now:
    // an archiveRoot that became a link (or stopped being the planned directory) is refused
    // here, before any per-run root is formed beneath it. No adoption, no retry.
    assertCanonicalIdentity(record, canonical, fsImpl);
    assertPrivateDirectoryAt(canonical, fsImpl);
    return { parent: canonical, ownedLevels: [] };
  }
  const configured = process.env.XDG_STATE_HOME;
  const requested = typeof configured === 'string' && configured.length > 0 && path.isAbsolute(configured)
    ? configured
    : path.join(os.homedir(), '.local', 'state');
  const { canonical, existed } = canonicalCandidate(requested, fsImpl);
  rejectInsideCapturedSource(record, canonical);
  if (!existed) {
    // The state base is the CALLER'S directory, not a module-owned private leaf, so an
    // ordinary (umask-derived) mode is correct here. Created only by its canonical spelling.
    fsImpl.mkdirSync(canonical, { recursive: true });
  }
  // Re-read the realpath and the directory type of the base that now exists and require it to
  // BE the planned canonical base, repeating the in-source rejection before any namespace level
  // is formed from that spelling. This is the post-creation identity check: a base that was
  // created and then replaced (or that resolved elsewhere) refuses rather than being written
  // through, and the caller's own directory is never chmod'd or adopted.
  assertCanonicalIdentity(record, canonical, fsImpl);
  const levels = STATE_NAMESPACE.map((_, index) => path.join(canonical, ...STATE_NAMESPACE.slice(0, index + 1)));
  return { parent: levels[levels.length - 1], ownedLevels: levels };
}
function assertNoFollowOpenAvailable(fsImpl) {
  const flags = fsImpl.constants;
  if (!flags || !Number.isInteger(flags.O_RDONLY) || !Number.isInteger(flags.O_NOFOLLOW) || flags.O_NOFOLLOW <= 0) {
    throw new Error('archive no-follow open unavailable');
  }
  return flags;
}

// The single no-follow, single-close read of one private leaf. Every caller either needs
// the bytes (a member comparison) or the digest of exactly those bytes.
//
// The read is METADATA-BOUND. The leaf is observed before it is opened; the descriptor is
// then required to BE that observation (device, inode, type, owner, mode, length); exactly
// one length is read -- the caller's recorded length when it has one, otherwise the length
// just observed -- plus a single EOF probe byte. Nothing is allocated from an untrusted
// size and nothing is accumulated past that bound, so a leaf whose length changes under the
// reader is refused instead of being buffered whole into an expanding spool. The bound is
// integrity checking in a cooperative local model, never containment of a hostile actor.
function readOwnedLeaf(target, fsImpl, expectedBytes) {
  const flags = assertNoFollowOpenAvailable(fsImpl);
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)) {
    throw new Error('archive leaf recorded length is not a safe nonnegative integer');
  }
  const observed = fsImpl.lstatSync(target);
  if (!isOwnedPrivateLeaf(observed)) throw new Error('archive leaf is not an owned private regular file');
  if (!Number.isSafeInteger(observed.size) || observed.size < 0) throw new Error('archive leaf length is not a safe nonnegative integer');
  // METADATA FIRST: a caller that already holds this member's recorded length decides from
  // the observation alone -- a disagreement is refused before the payload is ever opened.
  if (expectedBytes !== undefined && observed.size !== expectedBytes) throw new Error('archive leaf length disagrees with its record');
  const bound = expectedBytes !== undefined ? expectedBytes : observed.size;
  const chunks = [];
  let fd, failed = false, primary;
  try {
    fd = fsImpl.openSync(target, flags.O_RDONLY | flags.O_NOFOLLOW);
    const opened = fsImpl.fstatSync(fd);
    if (!isOwnedPrivateLeaf(opened) || opened.dev !== observed.dev || opened.ino !== observed.ino
      || opened.uid !== observed.uid || opened.mode !== observed.mode || opened.size !== observed.size) {
      throw new Error('archive leaf identity changed before the read');
    }
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0;
    while (total < bound) {
      const requested = Math.min(buffer.length, bound - total);
      const count = fsImpl.readSync(fd, buffer, 0, requested, null);
      if (!Number.isInteger(count) || count < 0 || count > requested) throw new Error('archive leaf read count');
      if (count === 0) throw new Error('archive leaf ended before its recorded length');
      chunks.push(Buffer.from(buffer.subarray(0, count)));
      total += count;
    }
    const probe = fsImpl.readSync(fd, buffer, 0, 1, null);
    if (!Number.isInteger(probe) || probe < 0 || probe > 1) throw new Error('archive leaf read count');
    if (probe > 0) throw new Error('archive leaf exceeds its recorded length');
    const settled = fsImpl.fstatSync(fd);
    if (!isOwnedPrivateLeaf(settled) || settled.dev !== observed.dev || settled.ino !== observed.ino
      || settled.uid !== observed.uid || settled.mode !== observed.mode || settled.size !== observed.size) {
      throw new Error('archive leaf identity changed during the read');
    }
  } catch (error) {
    failed = true; primary = error;
  } finally {
    if (fd !== undefined) {
      const owned = fd; fd = undefined;
      try { fsImpl.closeSync(owned); } catch (error) { if (!failed) { failed = true; primary = error; } }
    }
  }
  if (failed) throw primary;
  return Buffer.concat(chunks);
}

// A cooperative ORIGINAL input (the run receipt the shell already wrote): regular file,
// no symlink. Its own producer convention is not re-invented here.
function readOriginalLeaf(target, fsImpl) {
  const flags = assertNoFollowOpenAvailable(fsImpl);
  const stat = fsImpl.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('history capture source is not a regular file');
  return fsImpl.readFileSync(target, { encoding: null, flag: flags.O_RDONLY | flags.O_NOFOLLOW });
}

// Exclusive 0600 leaf from bytes already in memory (source.json, receipt.json).
function writeLeaf(target, bytes, fsImpl) {
  const fd = fsImpl.openSync(target, 'wx', 0o600);
  let failed = false, primary;
  try {
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
  } catch (error) {
    failed = true; primary = error;
  } finally {
    try { fsImpl.closeSync(fd); } catch (error) { if (!failed) { failed = true; primary = error; } }
  }
  if (failed) throw primary;
  return { bytes: bytes.length, sha256: sha256(bytes) };
}

// /D2: a STREAMING no-follow copy. The native spool is never buffered whole, never
// embedded in JSON/base64 and never re-encoded through UTF-8 to manufacture raw bytes; the
// digest is taken over exactly the bytes that were written.
function copyNoFollow(source, destination, fsImpl) {
  const flags = assertNoFollowOpenAvailable(fsImpl);
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let sourceFd, destinationFd, total = 0, failed = false, primary;
  try {
    sourceFd = fsImpl.openSync(source, flags.O_RDONLY | flags.O_NOFOLLOW);
    const before = fsImpl.fstatSync(sourceFd);
    if (!before.isFile()) throw new Error('archive member source is not a regular file');
    destinationFd = fsImpl.openSync(destination, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
    for (;;) {
      const count = fsImpl.readSync(sourceFd, buffer, 0, buffer.length, null);
      if (!Number.isInteger(count) || count < 0 || count > buffer.length) throw new Error('archive member copy read count');
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      total += count;
      let written = 0;
      while (written < count) {
        const step = fsImpl.writeSync(destinationFd, buffer, written, count - written);
        if (!Number.isInteger(step) || step <= 0) throw new Error('archive member copy write count');
        written += step;
      }
    }
    fsImpl.fsyncSync(destinationFd);
    const after = fsImpl.fstatSync(sourceFd);
    if (total !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) {
      throw new Error('archive member source changed during copy');
    }
  } catch (error) {
    failed = true; primary = error;
  } finally {
    if (destinationFd !== undefined) {
      const owned = destinationFd; destinationFd = undefined;
      try { fsImpl.closeSync(owned); } catch (error) { if (!failed) { failed = true; primary = error; } }
    }
    if (sourceFd !== undefined) {
      const owned = sourceFd; sourceFd = undefined;
      try { fsImpl.closeSync(owned); } catch (error) { if (!failed) { failed = true; primary = error; } }
    }
  }
  if (failed) throw primary;
  return { bytes: total, sha256: hash.digest('hex') };
}

// /D6: the ONLY metadata publication primitive. Exclusive temporary in the SAME private
// owner directory, exact serialized bytes, fsync, exactly one close, then a hard link
// (no-replace) as the single visible boundary, then unlink of this call's own temporary. An
// occupied target is never overwritten or adopted; an ambiguous failure is reported and its
// unadvertised residue retained, never recursively swept.
function publishExclusive(target, bytes, fsImpl) {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
  const diagnostics = [];
  let fd = null, ownTemporary = false, created = null, closeAttempted = false;
  const removeOwnTemporary = () => {
    if (!ownTemporary) return;
    ownTemporary = false;
    if (created === null) { diagnostics.push(new Error('owned archive temporary identity unverified; retained')); return; }
    try {
      const current = fsImpl.lstatSync(temporary, { bigint: true });
      if (current.dev !== created.dev || current.ino !== created.ino) {
        diagnostics.push(new Error('owned archive temporary identity changed; retained'));
        return;
      }
      fsImpl.unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') diagnostics.push(error);
    }
  };
  const abandon = (error) => {
    // An ambiguous close is never retried, so no second close can target a reused fd.
    if (fd !== null && !closeAttempted) {
      closeAttempted = true;
      const owned = fd; fd = null;
      try { fsImpl.closeSync(owned); } catch (closeError) { diagnostics.push(closeError); }
    }
    removeOwnTemporary();
    if (diagnostics.length) throw new AggregateError([error, ...diagnostics], 'archive temporary cleanup failed');
    throw error;
  };
  try {
    fd = fsImpl.openSync(temporary, 'wx', 0o600);
    ownTemporary = true;
    created = fsImpl.fstatSync(fd, { bigint: true });
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
    closeAttempted = true;
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.linkSync(temporary, target);
    fsImpl.unlinkSync(temporary);
    ownTemporary = false;
  } catch (error) {
    abandon(error);
  }
}

// the NARROW capture-time facade. Ledger identity is exact: only the one result path
// and the one original native output path are mapped onto the copied leaves; constants and
// descriptor operations are delegated and every other observation -- including the actual
// fixture-root ENOENT the strict predicate checks -- reaches the real/injected fs.
function captureFacade(mapping, fsImpl) {
  const resolve = (target) => {
    if (target === mapping.resultPath) return mapping.receiptLeaf;
    if (target === mapping.outputPath) return mapping.outputLeaf;
    return target;
  };
  return {
    constants: fsImpl.constants,
    lstatSync: (target, options) => fsImpl.lstatSync(resolve(target), options),
    openSync: (target, flags, mode) => fsImpl.openSync(resolve(target), flags, mode),
    fstatSync: (fd, options) => fsImpl.fstatSync(fd, options),
    readSync: (...args) => fsImpl.readSync(...args),
    closeSync: (fd) => fsImpl.closeSync(fd),
    readFileSync: (target, options) => fsImpl.readFileSync(resolve(target), options),
  };
}

function policyHashes(fsImpl) {
  const files = {};
  for (const name of POLICY_FILES) files[name] = sha256(fsImpl.readFileSync(path.join(__dirname, name)));
  return { revision: POLICY_REVISION, files };
}

function parseObject(bytes, label) {
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw new Error(`${label} is not readable JSON`); }
  if (!isPlainObject(parsed)) throw new Error(`${label} is not an object`);
  return parsed;
}

function attemptDirectory(campaignRoot, ordinal, fsImpl) {
  const directory = path.join(campaignRoot, 'attempts', String(ordinal));
  assertPrivateDirectoryAt(directory, fsImpl);
  return directory;
}

// the retained NATIVE SPOOL is the one member whose payload may be large, so it never
// passes through the generic member reader (which concatenates the whole file before any
// comparison). The decision is taken from METADATA first -- the RECORDED identity must be a
// positive byte length with a SHA-256 that fits the existing canonical parse envelope, and
// the leaf must be an owned private regular file whose size equals that recorded length --
// and only then does the existing inspectNativeOutput read it. Callers compare the VERIFIED
// bytes/digest this returns; they never index a raw buffer.
function inspectRetainedOutput(target, recorded, fsImpl) {
  if (!isPlainObject(recorded) || !Number.isSafeInteger(recorded.bytes) || recorded.bytes <= 0
    || typeof recorded.sha256 !== 'string' || !DIGEST_RE.test(recorded.sha256)) {
    throw new Error('archive output index is not a positive recorded identity');
  }
  if (recorded.bytes > TAP_PARSE_BYTES) throw new Error('archive output exceeds the canonical parse envelope');
  const stat = fsImpl.lstatSync(target);
  if (!isOwnedPrivateLeaf(stat)) throw new Error('archive output is not an owned private regular file');
  if (stat.size !== recorded.bytes) throw new Error('archive output length disagrees with its record');
  const inspected = inspectNativeOutput(target, {
    expectedDigest: recorded.sha256, expectedBytes: recorded.bytes, parseBytes: TAP_PARSE_BYTES, fsImpl,
  });
  if (inspected.ok !== true) throw new Error('archive output unverified');
  return { bytes: inspected.bytes, sha256: inspected.digest };
}

// One member's measured identity, from the spool inspector for output.log and from the
// ordinary private-leaf reader for everything else.
function measureMember(member, fsImpl, directory, recorded) {
  if (member === 'output.log') return inspectRetainedOutput(path.join(directory, member), recorded, fsImpl);
  const bytes = readOwnedLeaf(path.join(directory, member), fsImpl, recorded.bytes);
  return { bytes: bytes.length, sha256: sha256(bytes) };
}

// The selected source's own containment rule, mirroring the frozen source owner's
// `assertSnapshotSelectedTest`: the declared selected path is resolved through whatever
// internal aliases the materialized project legitimately contains, and the RESOLUTION must
// still be a regular file inside that project. An alias that leaves the project is refused
// here rather than followed. One fixed, content-free category.
function resolveSelectedSource(record, fsImpl) {
  const project = path.join(record.snapshotRoot, record.project);
  let resolved;
  try {
    if (fsImpl.realpathSync(project) !== project) throw new Error('unowned project');
    resolved = fsImpl.realpathSync(path.resolve(record.snapshotRoot, record.selectedFile));
  } catch {
    throw new Error('history capture selected source is not an owned file');
  }
  if (!insidePath(project, resolved) || !isOwnedRegularFile(fsImpl.lstatSync(resolved))) {
    throw new Error('history capture selected source is not an owned file');
  }
  return resolved;
}

function isOwnedRegularFile(stat) {
  return stat.isFile() && !stat.isSymbolicLink();
}

// / capture ONE already-executed strict attempt at ordinal record.evidence.length.
// Returns { campaignRoot, attempt, captureDigest }; the caller owns the record update.
function captureNodeAttempt(input = {}, options = {}) {
  const fsImpl = options?.fsImpl ?? fs;
  const { record, resultPath, artifactDigest } = input;
  const archiveRoot = input.archiveRoot;
  if (!isPlainObject(record)) throw new Error('history capture requires a source record');
  if (typeof record.runId !== 'string' || !RUN_ID_RE.test(record.runId)) throw new Error('history capture requires a run identity');
  if (typeof record.snapshotRoot !== 'string' || !path.isAbsolute(record.snapshotRoot) || typeof record.selectedFile !== 'string' || !record.selectedFile.length) {
    throw new Error('history capture requires a materialized source tree');
  }
  if (!Array.isArray(record.evidence) || record.evidence.length === 0) throw new Error('history capture requires a bound attempt');
  if (typeof resultPath !== 'string' || !path.isAbsolute(resultPath)) throw new Error('history capture requires an absolute result path');
  if (typeof artifactDigest !== 'string' || !DIGEST_RE.test(artifactDigest)) throw new Error('history capture requires a derived artifact digest');
  const ordinal = record.evidence.length;
  const bound = record.evidence[ordinal - 1];
  if (!isPlainObject(bound) || bound.runResult !== resultPath) throw new Error('history capture is not the record\'s own last attempt');

  const { parent, ownedLevels } = resolveCampaignParent(record, archiveRoot, fsImpl);
  const campaignRoot = path.join(parent, record.runId);
  if (record.historyRoot !== undefined && record.historyRoot !== campaignRoot) {
    throw new Error('history capture archive root disagrees with the record');
  }
  for (const level of ownedLevels) ensurePrivateLevel(level, fsImpl);
  if (record.historyRoot === undefined) {
    // First allocation for this run identity is EXCLUSIVE: an occupied path is a collision,
    // never adopted, never retried and never inspected for reusable bytes.
    allocateExclusive(campaignRoot, fsImpl, 'history capture archive already exists');
  } else {
    assertPrivateDirectoryAt(campaignRoot, fsImpl);
  }
  ensurePrivateLevel(path.join(campaignRoot, 'attempts'), fsImpl);
  const directory = path.join(campaignRoot, 'attempts', String(ordinal));
  allocateExclusive(directory, fsImpl, 'history capture attempt already exists');

  // The ORIGINAL facts: the receipt is read once, and every later comparison is against
  // these bytes rather than a re-read of any original path.
  const receiptBytes = readOriginalLeaf(resultPath, fsImpl);
  const receipt = parseObject(receiptBytes, 'history capture receipt');
  const row = Array.isArray(receipt.tests) && receipt.tests.length === 1 ? receipt.tests[0] : null;
  const native = isPlainObject(row) && Array.isArray(row.attempts) && row.attempts.length === 1 ? row.attempts[0] : null;
  if (!isPlainObject(native) || typeof native.outputPath !== 'string' || !path.isAbsolute(native.outputPath)) {
    throw new Error('history capture requires a native output spool');
  }
  const originalSelectedPath = path.resolve(record.snapshotRoot, record.selectedFile);
  const sourceBytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);

  // /D5: `originalSelectedPath` stays the DECLARED execution path -- it is the identity the
  // strict artifactDigest recipe was derived from and it is never relabelled -- but the
  // selected SOURCE may legitimately be an internal in-project alias, which the source owner
  // already validates (`assertSnapshotSelectedTest`) and which the runner itself executes
  // through. A no-follow open of the declared path would therefore ELOOP on a legal alias, so
  // resolve it first, require the resolution to stay inside the materialized named project,
  // and then copy that regular file no-follow. The receipt and spool keep their exact
  // no-follow rules: only the selected source is resolved.
  const resolvedSelected = resolveSelectedSource(record, fsImpl);
  const members = {
    'source.json': writeLeaf(path.join(directory, 'source.json'), sourceBytes, fsImpl),
    'receipt.json': writeLeaf(path.join(directory, 'receipt.json'), receiptBytes, fsImpl),
    'output.log': copyNoFollow(native.outputPath, path.join(directory, 'output.log'), fsImpl),
    'selected.bin': copyNoFollow(resolvedSelected, path.join(directory, 'selected.bin'), fsImpl),
  };
  // Positive COPIED-BYTE verification, in the existing owners' own layers.
  const inspected = inspectNativeOutput(path.join(directory, 'output.log'), {
    expectedDigest: native.outputDigest, expectedBytes: native.outputBytes, parseBytes: TAP_PARSE_BYTES, fsImpl,
  });
  if (inspected.ok !== true) throw new Error('history capture refused the copied native output');
  if (members['selected.bin'].sha256 !== record.testSha256) throw new Error('history capture refused the copied selected source');
  if (declaredArtifactDigest(originalSelectedPath, readOwnedLeaf(path.join(directory, 'selected.bin'), fsImpl)) !== artifactDigest) {
    throw new Error('history capture artifact digest mismatch');
  }
  const { verifyStrictNodeAttempt } = require('./strict-node-attempt-evidence');
  const verified = verifyStrictNodeAttempt(record, resultPath, {
    artifactDigest,
    fsImpl: captureFacade({ resultPath, receiptLeaf: path.join(directory, 'receipt.json'), outputPath: native.outputPath, outputLeaf: path.join(directory, 'output.log') }, fsImpl),
  });
  if (verified.ok !== true) throw new Error('history capture refused the copied attempt');

  const capture = {
    schema: SCHEMA,
    kind: CAPTURE_KIND,
    runId: record.runId,
    ordinal,
    project: record.project,
    rel: record.rel,
    selectedFile: record.selectedFile,
    sourceTree: record.sourceTree,
    snapshotCommit: record.snapshotCommit,
    originalSelectedPath,
    // the ONE independent fact that ties this ordinal to the attempt it captured. The
    // archived source.json also names it, but a value that only exists inside that same file
    // cannot corroborate it, so the result path is recorded here in its own right -- compared
    // by the reader against exactly `source.evidence[ordinal - 1].runResult`, never guessed
    // from a filename and never aliased to the archive copy.
    originalResultPath: resultPath,
    artifactDigest,
    policy: policyHashes(fsImpl),
    members: {
      'source.json': members['source.json'],
      'receipt.json': members['receipt.json'],
      'output.log': members['output.log'],
      'selected.bin': members['selected.bin'],
    },
    observed: { strictVerified: true, fixtureAbsent: true, closure: 'DEAD' },
  };
  const captureBytes = Buffer.from(`${JSON.stringify(capture, null, 2)}\n`);
  // Published LAST: an interrupted or refused capture may leave private unadvertised member
  // bytes behind, but it can never leave a capture marker that claims them.
  publishExclusive(path.join(directory, 'capture.json'), captureBytes, fsImpl);
  return { campaignRoot, attempt: ordinal, captureDigest: sha256(captureBytes) };
}

function requireSealedRecord(record) {
  if (!isPlainObject(record)) throw new Error('campaign seal requires a source record');
  if (record.state !== 'prepared' || record.materialized !== true) throw new Error('campaign seal requires a prepared source tree');
  if (record.active !== false || record.closure !== 'DEAD') throw new Error('campaign seal requires a settled campaign');
  if (record.interrupted !== undefined && record.interrupted !== false) throw new Error('campaign seal refuses an interrupted campaign');
}

// seal exactly the contiguous captures this run published. No arbitrary N cap, no
// retry, and no capture is re-derived -- every entry is re-read and re-verified.
function sealNodeCampaign(input = {}, options = {}) {
  const fsImpl = options?.fsImpl ?? fs;
  const record = input?.record;
  const expectedAttempts = input?.expectedAttempts;
  requireSealedRecord(record);
  if (!Number.isInteger(expectedAttempts) || expectedAttempts <= 0) throw new Error('campaign seal requires a positive attempt count');
  if (typeof record.historyRoot !== 'string' || !path.isAbsolute(record.historyRoot)) throw new Error('campaign seal requires captured attempts');
  if (!Array.isArray(record.evidence) || record.evidence.length !== expectedAttempts) throw new Error('campaign seal requires every attempt captured');
  const campaignRoot = record.historyRoot;
  if (path.basename(campaignRoot) !== record.runId) throw new Error('campaign seal archive identity mismatch');
  assertPrivateDirectoryAt(campaignRoot, fsImpl);
  assertPrivateDirectoryAt(path.join(campaignRoot, 'attempts'), fsImpl);

  const captures = [];
  for (let ordinal = 1; ordinal <= expectedAttempts; ordinal += 1) {
    const directory = attemptDirectory(campaignRoot, ordinal, fsImpl);
    const captureBytes = readOwnedLeaf(path.join(directory, 'capture.json'), fsImpl);
    const capture = parseObject(captureBytes, 'campaign seal capture descriptor');
    if (capture.schema !== SCHEMA || capture.kind !== CAPTURE_KIND || capture.ordinal !== ordinal) throw new Error('campaign seal found an unexpected capture descriptor');
    if (capture.runId !== record.runId || capture.sourceTree !== record.sourceTree
      || capture.project !== record.project || capture.rel !== record.rel || capture.selectedFile !== record.selectedFile) {
      throw new Error('campaign seal capture descriptor does not bind this campaign');
    }
    const declared = isPlainObject(capture.members) ? capture.members : null;
    if (declared === null) throw new Error('campaign seal found a corrupt capture member index');
    for (const member of ATTEMPT_MEMBERS) {
      const meta = declared[member];
      if (!isPlainObject(meta) || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || typeof meta.sha256 !== 'string' || !DIGEST_RE.test(meta.sha256)) {
        throw new Error('campaign seal found a corrupt capture member index');
      }
      const measured = measureMember(member, fsImpl, directory, meta);
      if (measured.bytes !== meta.bytes || measured.sha256 !== meta.sha256) throw new Error('campaign seal found corrupt captured bytes');
    }
    captures.push({ ordinal, captureDigest: sha256(captureBytes) });
  }
  const present = fsImpl.readdirSync(path.join(campaignRoot, 'attempts')).sort();
  const expected = captures.map((entry) => String(entry.ordinal));
  if (present.length !== expected.length || !expected.every((name) => present.includes(name))) {
    throw new Error('campaign seal found an unexpected archive entry');
  }

  const seal = {
    schema: SCHEMA,
    kind: SEAL_KIND,
    runId: record.runId,
    expectedAttempts,
    project: record.project,
    rel: record.rel,
    selectedFile: record.selectedFile,
    sourceTree: record.sourceTree,
    captures,
  };
  const sealBytes = Buffer.from(`${JSON.stringify(seal, null, 2)}\n`);
  publishExclusive(path.join(campaignRoot, 'seal.json'), sealBytes, fsImpl);
  return { campaignRoot, sealDigest: sha256(sealBytes) };
}

// completion is published ONLY for a sealed record whose source owner has already
// released the tree. It performs NO cleanup of any kind: an I/O failure here is reported
// loudly rather than rolled back, retried or swept.
function completeNodeCampaign(input = {}, options = {}) {
  const fsImpl = options?.fsImpl ?? fs;
  const record = input?.record;
  if (!isPlainObject(record)) throw new Error('campaign completion requires a source record');
  const seal = record.historySeal;
  if (!isPlainObject(seal) || typeof seal.root !== 'string' || !path.isAbsolute(seal.root)
    || typeof seal.digest !== 'string' || !DIGEST_RE.test(seal.digest)) {
    throw new Error('campaign completion requires a sealed campaign');
  }
  if (record.state !== 'cleaned' || record.materialized !== false) throw new Error('campaign completion requires the released source tree');
  // POSITIVE evidence only. A missing or null flag is an unknown lifecycle fact, never a
  // falsy proxy for "settled".
  if (record.active !== false || record.closure !== 'DEAD') throw new Error('campaign completion requires a settled campaign');
  if (record.interrupted !== undefined && record.interrupted !== false) throw new Error('campaign completion refuses an interrupted campaign');
  if (typeof record.snapshotRoot !== 'string' || !path.isAbsolute(record.snapshotRoot)) throw new Error('campaign completion requires the released source tree');
  let present = true;
  try { fsImpl.lstatSync(record.snapshotRoot); } catch (error) { if (error.code !== 'ENOENT') throw error; present = false; }
  if (present) throw new Error('campaign completion requires the released source tree');
  const campaignRoot = seal.root;
  if (path.basename(campaignRoot) !== record.runId) throw new Error('campaign completion archive identity mismatch');
  assertPrivateDirectoryAt(campaignRoot, fsImpl);
  const sealBytes = readOwnedLeaf(path.join(campaignRoot, 'seal.json'), fsImpl);
  if (sha256(sealBytes) !== seal.digest) throw new Error('campaign completion seal identity mismatch');
  const sealed = parseObject(sealBytes, 'campaign completion seal');
  if (sealed.schema !== SCHEMA || sealed.kind !== SEAL_KIND || sealed.runId !== record.runId
    || sealed.sourceTree !== record.sourceTree || sealed.selectedFile !== record.selectedFile
    || !Number.isInteger(sealed.expectedAttempts) || sealed.expectedAttempts <= 0) {
    throw new Error('campaign completion seal identity mismatch');
  }
  const manifest = {
    schema: SCHEMA,
    kind: COMPLETED_KIND,
    runId: record.runId,
    sealDigest: seal.digest,
    expectedAttempts: sealed.expectedAttempts,
    sourceTree: record.sourceTree,
    selectedFile: record.selectedFile,
    cleanupObserved: { snapshotAbsent: true, recordState: 'cleaned' },
    authority: 'historical-only',
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const manifestPath = path.join(campaignRoot, 'completed.json');
  publishExclusive(manifestPath, manifestBytes, fsImpl);
  return { manifestPath, manifestDigest: sha256(manifestBytes) };
}

// the reader maps EXACTLY the recorded native output path onto the retained copy and
// refuses (fail-closed) anything else, so no old origin/snapshot/result/output/fixture path
// is ever opened and no archived code is ever executed.
function readOnlyOutputFacade(directory, outputPath, fsImpl) {
  const leaf = path.join(directory, 'output.log');
  const map = (target) => {
    if (target !== outputPath) throw new Error('archive reader refuses an unmapped path');
    return leaf;
  };
  return {
    constants: fsImpl.constants,
    lstatSync: (target) => fsImpl.lstatSync(map(target)),
    openSync: (target, flags) => fsImpl.openSync(map(target), flags),
    fstatSync: (fd) => fsImpl.fstatSync(fd),
    readSync: (...args) => fsImpl.readSync(...args),
    closeSync: (fd) => fsImpl.closeSync(fd),
  };
}

function readLeafOr(target, fsImpl, category, expectedBytes) {
  try { return readOwnedLeaf(target, fsImpl, expectedBytes); } catch { return refuse(category); }
}
function parseOr(bytes, category) {
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { refuse(category); }
  if (!isPlainObject(parsed)) refuse(category);
  return parsed;
}

// a HISTORICAL observation, never a verdict. The caller's expected completed-manifest
// SHA256 is required; a mismatch, a missing marker, an unexpected member or a broken
// cross-binding refuses with one fixed content-free category.
function inspectCompletedCampaign(manifestPath, options = {}) {
  try {
    const fsImpl = options?.fsImpl ?? fs;
    const expectedDigest = options?.expectedDigest;
    if (typeof manifestPath !== 'string' || !path.isAbsolute(manifestPath) || path.basename(manifestPath) !== 'completed.json') refuse(HISTORY_ERRORS.identity);
    if (typeof expectedDigest !== 'string' || !DIGEST_RE.test(expectedDigest)) refuse(HISTORY_ERRORS.identity);
    const campaignRoot = path.dirname(manifestPath);
    assertPrivateDirectoryAt(campaignRoot, fsImpl, HISTORY_ERRORS.identity);

    const manifestBytes = readLeafOr(manifestPath, fsImpl, HISTORY_ERRORS.manifest);
    if (sha256(manifestBytes) !== expectedDigest) refuse(HISTORY_ERRORS.manifest);
    const manifest = parseOr(manifestBytes, HISTORY_ERRORS.manifest);
    if (manifest.schema !== SCHEMA || manifest.kind !== COMPLETED_KIND) refuse(HISTORY_ERRORS.manifest);
    if (typeof manifest.runId !== 'string' || !RUN_ID_RE.test(manifest.runId)) refuse(HISTORY_ERRORS.manifest);
    if (typeof manifest.sourceTree !== 'string' || !TREE_RE.test(manifest.sourceTree)) refuse(HISTORY_ERRORS.manifest);
    if (typeof manifest.selectedFile !== 'string' || !manifest.selectedFile.length) refuse(HISTORY_ERRORS.manifest);
    if (typeof manifest.sealDigest !== 'string' || !DIGEST_RE.test(manifest.sealDigest)) refuse(HISTORY_ERRORS.manifest);
    if (!Number.isInteger(manifest.expectedAttempts) || manifest.expectedAttempts <= 0) refuse(HISTORY_ERRORS.manifest);
    if (manifest.authority !== 'historical-only') refuse(HISTORY_ERRORS.manifest);
    if (!isPlainObject(manifest.cleanupObserved)
      || manifest.cleanupObserved.snapshotAbsent !== true
      || manifest.cleanupObserved.recordState !== 'cleaned') refuse(HISTORY_ERRORS.completion);

    const sealBytes = readLeafOr(path.join(campaignRoot, 'seal.json'), fsImpl, HISTORY_ERRORS.manifest);
    if (sha256(sealBytes) !== manifest.sealDigest) refuse(HISTORY_ERRORS.completion);
    const seal = parseOr(sealBytes, HISTORY_ERRORS.manifest);
    if (seal.schema !== SCHEMA || seal.kind !== SEAL_KIND) refuse(HISTORY_ERRORS.manifest);
    if (seal.runId !== manifest.runId || seal.sourceTree !== manifest.sourceTree || seal.selectedFile !== manifest.selectedFile) refuse(HISTORY_ERRORS.manifest);
    if (seal.expectedAttempts !== manifest.expectedAttempts) refuse(HISTORY_ERRORS.manifest);
    if (!Array.isArray(seal.captures) || seal.captures.length !== manifest.expectedAttempts) refuse(HISTORY_ERRORS.manifest);
    for (const [index, entry] of seal.captures.entries()) {
      if (!isPlainObject(entry) || entry.ordinal !== index + 1 || typeof entry.captureDigest !== 'string' || !DIGEST_RE.test(entry.captureDigest)) {
        refuse(HISTORY_ERRORS.manifest);
      }
    }

    const attemptsDir = path.join(campaignRoot, 'attempts');
    assertPrivateDirectoryAt(attemptsDir, fsImpl, HISTORY_ERRORS.members);
    let present;
    try { present = fsImpl.readdirSync(attemptsDir); } catch { refuse(HISTORY_ERRORS.members); }
    const expectedNames = seal.captures.map((entry) => String(entry.ordinal));
    if (present.length !== expectedNames.length || !expectedNames.every((name) => present.includes(name))) refuse(HISTORY_ERRORS.members);

    for (const entry of seal.captures) {
      const directory = path.join(attemptsDir, String(entry.ordinal));
      assertPrivateDirectoryAt(directory, fsImpl, HISTORY_ERRORS.members);
      const captureBytes = readLeafOr(path.join(directory, 'capture.json'), fsImpl, HISTORY_ERRORS.members);
      if (sha256(captureBytes) !== entry.captureDigest) refuse(HISTORY_ERRORS.binding);
      const capture = parseOr(captureBytes, HISTORY_ERRORS.binding);
      if (capture.schema !== SCHEMA || capture.kind !== CAPTURE_KIND || capture.ordinal !== entry.ordinal) refuse(HISTORY_ERRORS.binding);
      if (capture.runId !== manifest.runId || capture.sourceTree !== manifest.sourceTree || capture.selectedFile !== manifest.selectedFile) refuse(HISTORY_ERRORS.binding);
      if (typeof capture.originalSelectedPath !== 'string' || !path.isAbsolute(capture.originalSelectedPath)) refuse(HISTORY_ERRORS.binding);
      if (typeof capture.originalResultPath !== 'string' || !path.isAbsolute(capture.originalResultPath)) refuse(HISTORY_ERRORS.binding);
      if (typeof capture.artifactDigest !== 'string' || !DIGEST_RE.test(capture.artifactDigest)) refuse(HISTORY_ERRORS.binding);
      if (!isPlainObject(capture.observed) || capture.observed.strictVerified !== true
        || capture.observed.fixtureAbsent !== true || capture.observed.closure !== 'DEAD') refuse(HISTORY_ERRORS.binding);
      if (!isPlainObject(capture.policy) || capture.policy.revision !== POLICY_REVISION || !isPlainObject(capture.policy.files)
        || POLICY_FILES.some((name) => typeof capture.policy.files[name] !== 'string' || !DIGEST_RE.test(capture.policy.files[name]))) {
        refuse(HISTORY_ERRORS.binding);
      }
      const declared = isPlainObject(capture.members) ? capture.members : null;
      if (declared === null) refuse(HISTORY_ERRORS.members);
      const parsed = {};
      const measured = {};
      for (const member of ATTEMPT_MEMBERS) {
        const meta = declared[member];
        if (!isPlainObject(meta) || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || typeof meta.sha256 !== 'string' || !DIGEST_RE.test(meta.sha256)) {
          refuse(HISTORY_ERRORS.members);
        }
        if (member === 'output.log') {
          // The metadata-gated member read: this is the one place THIS reader opens the spool,
          // and it keeps only the verified identity -- never a raw buffer. The shared native-row
          // validation further below performs its own bounded hash read of the same leaf.
          let identity;
          try { identity = inspectRetainedOutput(path.join(directory, member), meta, fsImpl); } catch { refuse(HISTORY_ERRORS.members); }
          if (identity.bytes !== meta.bytes || identity.sha256 !== meta.sha256) refuse(HISTORY_ERRORS.members);
          measured[member] = identity;
          continue;
        }
        // The indexed non-output members carry their exact recorded length, so the read is
        // bounded (and refused) by metadata before any payload byte is returned.
        const bytes = readLeafOr(path.join(directory, member), fsImpl, HISTORY_ERRORS.members, meta.bytes);
        if (bytes.length !== meta.bytes || sha256(bytes) !== meta.sha256) refuse(HISTORY_ERRORS.members);
        measured[member] = { bytes: bytes.length, sha256: sha256(bytes) };
        parsed[member] = bytes;
      }

      const source = parseOr(parsed['source.json'], HISTORY_ERRORS.binding);
      // the archived SOURCE must be the exact contemporaneous record of the attempt this
      // ordinal claims -- identity, lifecycle, terminal outcome and the evidence entry whose
      // result path the capture independently recorded (never inferred from a filename).
      if (source.schema !== SCHEMA || source.kind !== 'deflake-source-snapshot') refuse(HISTORY_ERRORS.binding);
      if (source.runId !== manifest.runId || source.sourceTree !== manifest.sourceTree || source.selectedFile !== manifest.selectedFile) refuse(HISTORY_ERRORS.binding);
      if (source.project !== capture.project || source.rel !== capture.rel) refuse(HISTORY_ERRORS.binding);
      if (source.selectedFile !== path.join(source.project, source.rel)) refuse(HISTORY_ERRORS.binding);
      if (source.state !== 'prepared' || source.materialized !== true) refuse(HISTORY_ERRORS.binding);
      if (source.active !== false || source.closure !== 'DEAD') refuse(HISTORY_ERRORS.binding);
      if (source.interrupted !== undefined && source.interrupted !== false) refuse(HISTORY_ERRORS.binding);
      if (typeof source.snapshotRoot !== 'string' || !path.isAbsolute(source.snapshotRoot)) refuse(HISTORY_ERRORS.binding);
      if (!isPlainObject(source.terminal) || source.terminal.code !== 0
        || source.terminal.signal !== null || source.terminal.error !== null) refuse(HISTORY_ERRORS.binding);
      if (source.snapshotCommit !== capture.snapshotCommit) refuse(HISTORY_ERRORS.binding);
      if (!Array.isArray(source.evidence) || source.evidence.length !== capture.ordinal) refuse(HISTORY_ERRORS.binding);
      const bound = source.evidence[capture.ordinal - 1];
      if (!isPlainObject(bound) || bound.runResult !== capture.originalResultPath) refuse(HISTORY_ERRORS.binding);
      if (path.resolve(source.snapshotRoot, source.selectedFile) !== capture.originalSelectedPath) refuse(HISTORY_ERRORS.binding);
      if (typeof source.testSha256 !== 'string' || source.testSha256 !== measured['selected.bin'].sha256) refuse(HISTORY_ERRORS.binding);
      if (declaredArtifactDigest(capture.originalSelectedPath, parsed['selected.bin']) !== capture.artifactDigest) refuse(HISTORY_ERRORS.binding);

      const receipt = parseOr(parsed['receipt.json'], HISTORY_ERRORS.binding);
      if (validateTestResult(receipt).ok !== true) refuse(HISTORY_ERRORS.binding);
      // The recorded strict-capture identity is the WHOLE receipt, not just one PASS row.
      if (receipt.verdict !== 'PASS' || receipt.cachedCount !== 0) refuse(HISTORY_ERRORS.binding);
      for (const key of ['flaky', 'quarantined', 'skips']) {
        if (!Array.isArray(receipt[key]) || receipt[key].length) refuse(HISTORY_ERRORS.binding);
      }
      if (receipt.tree !== source.sourceTree || receipt.artifactDigest !== capture.artifactDigest) refuse(HISTORY_ERRORS.binding);
      if (!Array.isArray(receipt.tests) || receipt.tests.length !== 1) refuse(HISTORY_ERRORS.binding);
      const row = receipt.tests[0];
      const native = isPlainObject(row) && Array.isArray(row.attempts) && row.attempts.length === 1 ? row.attempts[0] : null;
      if (!isPlainObject(native) || typeof native.outputPath !== 'string' || !path.isAbsolute(native.outputPath)) refuse(HISTORY_ERRORS.binding);
      if (native.outputBytes !== measured['output.log'].bytes || native.outputDigest !== measured['output.log'].sha256) refuse(HISTORY_ERRORS.binding);
      if (validateNativeSourceRow(row, { file: source.rel, fsImpl: readOnlyOutputFacade(directory, native.outputPath, fsImpl) }).ok !== true) {
        refuse(HISTORY_ERRORS.binding);
      }
    }

    return {
      ok: true,
      kind: 'CAPTURED_HISTORY',
      runId: manifest.runId,
      sourceTree: manifest.sourceTree,
      selectedFile: manifest.selectedFile,
      attempts: manifest.expectedAttempts,
      authority: 'historical-only',
    };
  } catch (error) {
    return { ok: false, errors: [error instanceof HistoryRefusal ? error.category : HISTORY_ERRORS.binding] };
  }
}

module.exports = { captureNodeAttempt, sealNodeCampaign, completeNodeCampaign, inspectCompletedCampaign };
