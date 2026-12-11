'use strict';

// The gate artifact-authority contract: the shared native-browser phase
// artifact RECEIPT PUBLISHER.
//
// The gate's browser phases (selected / curated / release) each produce their OWN
// native report files and their OWN native exit code. This module publishes ONE
// reference-only manifest and ONE `gate-phase-artifact` receipt beside those native
// bytes, so the push-failure summary can bind a browser phase to durable evidence
// without scanning a console log and without inventing case rows.
//
// It is a REFERENCE publisher, never a results interpreter. The manifest carries no
// synthesized case rows, no statuses, no guessed test titles and no PASS claim: it
// names the native files by relative path with their sha256 and byte length and
// nothing else. The native bytes are never rewritten -- they are hashed in place
// through one fixed read window and left exactly as the native runner left them.
//
// Authority chain (fail closed; nothing here trusts a caller-supplied claim):
//   1. the controller's captured bindings are format-checked (64-hex nonce, 40/64
//      hex OIDs, a safe phase identifier) before use;
//   2. artifactParent / receiptsDir / artifactRoot must be canonical, same-UID,
//      non-symlink, 0700 directories, and artifactRoot a STRICT descendant of
//      artifactParent with no symlinked path member. The captured artifactParent and
//      receiptsDir DIRECTORY IDENTITIES (dev/ino) are reused to revalidate both
//      before the receipt is written and again after it exists -- a directory swapped
//      for a fresh inode mid-publication cannot be receipted;
//   3. every native reference is a unique safe role token and a unique relative path
//      under artifactRoot, whose EVERY ancestor directory identity is retained and
//      revalidated before and after each hash and again before the receipt -- a
//      newly substituted (or symlinked) ancestor is refused rather than read through;
//   4. publication requires the ACTUAL closed process result (lifecycle 'closed',
//      integer code 0..255, no signal) and an ACTUAL `descendantState()` of exactly
//      'DEAD' from the process registry. A caller-supplied closure claim is never
//      read as authority, and LIVE/UNKNOWN/LEGACY refuses;
//   5. the manifest and the receipt are each created EXCLUSIVELY (O_EXCL, 0600),
//      fsynced, closed, and identity-verified. The bytes actually on disk are then
//      READ BACK through one bounded O_NOFOLLOW descriptor and their real digest
//      compared to the intended bytes -- the returned digests are of the VERIFIED
//      published bytes, never of an intended buffer alone. A failed close is an
//      UNKNOWN publication and is never silently accepted.
//
// There is no process spawning, no timer, no environment flag and no shell command
// in this module.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { descendantState: registryDescendantState } = require('./test-process-registry');

const SCHEMA = 2;
const MANIFEST_KIND = 'browser-phase-native-references';
const RECEIPT_KIND = 'gate-phase-artifact';
const MANIFEST_FILE = 'phase-manifest.json';
const MAX_REFERENCES = 64;
const MAX_METADATA_BYTES = 64 * 1024;
const HASH_WINDOW_BYTES = 64 * 1024;
const MAX_PATH_BYTES = 1024;
const NATIVE_FORMATS = Object.freeze(['selected', 'curated', 'release']);
const NONCE_RE = /^[0-9a-f]{64}$/;
const OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Phase names: total length <= 64, 63-char suffix.
const PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

class BrowserPhaseReceiptError extends Error {
  constructor(message, { code = 'browser-phase-receipt-failed', cause } = {}) {
    super(message);
    this.name = 'BrowserPhaseReceiptError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}
function fail(code, message = code) { throw new BrowserPhaseReceiptError(message, { code }); }
function missingEntry(error) { return !!error && error.code === 'ENOENT'; }
function selfUid() { return typeof process.getuid === 'function' ? process.getuid() : null; }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

// --- canonical private directories -------------------------------------------

// A canonical 0700 same-UID directory: `realpathSync(dir) === dir` already excludes
// a symlink anywhere in the path, so a symlinked or foreign directory is refused
// before any reference inside it is opened.
function assertPrivateDirectory(dir, { fsImpl = fs, uid = selfUid(), label = 'dir' } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) fail(`${label}-not-absolute`);
  if (CONTROL_RE.test(dir)) fail(`${label}-invalid`);
  let stat;
  try { stat = fsImpl.lstatSync(dir); } catch (error) { fail(`${label}-unreadable:${missingEntry(error) ? 'missing' : 'io'}`); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label}-not-a-directory`);
  if ((stat.mode & 0o777) !== 0o700) fail(`${label}-not-private`);
  if (uid !== null && stat.uid !== uid) fail(`${label}-not-owned`);
  let real;
  try { real = fsImpl.realpathSync(dir); } catch { fail(`${label}-not-canonical`); }
  if (real !== dir) fail(`${label}-not-canonical`);
  return stat;
}

// Revalidate a captured directory against the dev/ino identity recorded when it was
// first accepted: a directory replaced by a fresh inode is a drifted capture.
function assertSameDirectory(dir, expected, { fsImpl = fs, uid = selfUid(), label = 'dir' } = {}) {
  const stat = assertPrivateDirectory(dir, { fsImpl, uid, label });
  if (stat.dev !== expected.dev || stat.ino !== expected.ino) fail(`${label}-identity-drift`);
  return stat;
}

// Every path member between the approved parent and the root must exist and be a real
// directory -- no symlinked member, however the canonical check above was reached.
function assertNoSymlinkMembers(root, parent, { fsImpl = fs } = {}) {
  const relative = path.relative(parent, root);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) fail('artifact-root-not-a-descendant');
  let current = parent;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try { stat = fsImpl.lstatSync(current); } catch (error) { fail(`artifact-root-member-missing:${missingEntry(error) ? 'missing' : 'io'}`); }
    if (stat.isSymbolicLink()) fail(`artifact-root-symlink-member:${part}`);
    if (!stat.isDirectory()) fail(`artifact-root-non-directory-member:${part}`);
  }
}

function assertAbsent(file, { fsImpl = fs, label = 'file' } = {}) {
  try { fsImpl.lstatSync(file); } catch (error) { if (missingEntry(error)) return; fail(`${label}-unreadable`); }
  fail(`${label}-already-present`);
}

// --- captured bindings -------------------------------------------------------

function normalizeContext(context, { fsImpl = fs, uid = selfUid() } = {}) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) fail('context-invalid');
  const { runNonce, phase, targetOid, targetTreeOid, sourceTreeOid, artifactParent, receiptsDir } = context;
  if (typeof runNonce !== 'string' || !NONCE_RE.test(runNonce)) fail('context-nonce-invalid');
  if (typeof phase !== 'string' || !PHASE_RE.test(phase) || phase === '.' || phase === '..' || CONTROL_RE.test(phase)) fail('context-phase-invalid');
  if (typeof targetOid !== 'string' || !OID_RE.test(targetOid)) fail('context-target-invalid');
  if (typeof targetTreeOid !== 'string' || !OID_RE.test(targetTreeOid)) fail('context-target-tree-invalid');
  if (typeof sourceTreeOid !== 'string' || !OID_RE.test(sourceTreeOid)) fail('context-source-invalid');
  const parentStat = assertPrivateDirectory(artifactParent, { fsImpl, uid, label: 'artifact-parent' });
  const receiptsStat = assertPrivateDirectory(receiptsDir, { fsImpl, uid, label: 'receipts-dir' });
  const receiptPath = path.join(receiptsDir, `${phase}.json`);
  assertAbsent(receiptPath, { fsImpl, label: 'receipt' });
  return { runNonce, phase, targetOid, targetTreeOid, sourceTreeOid, artifactParent, receiptsDir, receiptPath, parentStat, receiptsStat };
}

function assertArtifactRoot(artifactRoot, artifactParent, { fsImpl = fs, uid = selfUid() } = {}) {
  if (typeof artifactRoot !== 'string' || !path.isAbsolute(artifactRoot)) fail('artifact-root-not-absolute');
  const stat = assertPrivateDirectory(artifactRoot, { fsImpl, uid, label: 'artifact-root' });
  assertNoSymlinkMembers(artifactRoot, artifactParent, { fsImpl });
  return stat;
}

function normalizeNativeFormat(value) {
  if (typeof value !== 'string' || !NATIVE_FORMATS.includes(value)) fail('native-format-invalid');
  return value;
}

// --- native references -------------------------------------------------------

// The identity of every INTERMEDIATE directory between artifactRoot and the leaf.
// artiactRoot itself is covered by the captured root identity; each remaining
// ancestor is recorded here and revalidated later, so a substituted (or symlinked)
// ancestor is refused instead of being read through.
function nativeAncestors(parts, artifactRoot, { fsImpl = fs, uid = selfUid() } = {}) {
  const ancestors = [];
  let current = artifactRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = fsImpl.lstatSync(current); } catch (error) { fail(`native-reference-member-missing:${index}:${missingEntry(error) ? 'missing' : 'io'}`); }
    if (stat.isSymbolicLink()) fail(`native-reference-symlink-member:${index}`);
    if (!stat.isDirectory()) fail(`native-reference-non-directory-member:${index}`);
    if (uid !== null && stat.uid !== uid) fail(`native-reference-ancestor-not-owned:${index}`);
    ancestors.push({ path: current, dev: stat.dev, ino: stat.ino });
  }
  return ancestors;
}

function normalizeNativeFiles(nativeFiles, { fsImpl = fs, uid = selfUid(), artifactRoot } = {}) {
  if (!Array.isArray(nativeFiles) || nativeFiles.length === 0) fail('native-references-empty');
  if (nativeFiles.length > MAX_REFERENCES) fail('native-references-too-many');
  const roles = new Set();
  const paths = new Set();
  const references = [];
  for (let index = 0; index < nativeFiles.length; index += 1) {
    const entry = nativeFiles[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`native-reference-not-an-object:${index}`);
    const role = entry.role;
    if (typeof role !== 'string' || !ROLE_RE.test(role)) fail(`native-reference-role-invalid:${index}`);
    if (roles.has(role)) fail(`native-reference-role-duplicate:${role}`);
    roles.add(role);
    const relative = entry.path;
    if (typeof relative !== 'string' || relative.length === 0) fail(`native-reference-path-empty:${index}`);
    if (Buffer.byteLength(relative, 'utf8') > MAX_PATH_BYTES) fail(`native-reference-path-too-long:${index}`);
    if (CONTROL_RE.test(relative)) fail(`native-reference-path-control:${index}`);
    if (relative.includes('\\')) fail(`native-reference-path-backslash:${index}`);
    if (path.isAbsolute(relative)) fail(`native-reference-path-absolute:${index}`);
    const parts = relative.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) fail(`native-reference-path-traversal:${index}`);
    if (paths.has(relative)) fail(`native-reference-path-duplicate:${relative}`);
    paths.add(relative);
    const ancestors = nativeAncestors(parts, artifactRoot, { fsImpl, uid });
    references.push({ role, path: parts.join('/'), resolved: path.join(artifactRoot, ...parts), ancestors });
  }
  return references;
}

function assertAncestors(ancestors, role, { fsImpl = fs } = {}) {
  for (const ancestor of ancestors || []) {
    let stat;
    try { stat = fsImpl.lstatSync(ancestor.path); } catch (error) { fail(`native-reference-ancestor-vanished:${role}:${missingEntry(error) ? 'missing' : 'io'}`); }
    if (stat.isSymbolicLink()) fail(`native-reference-ancestor-symlink:${role}`);
    if (!stat.isDirectory()) fail(`native-reference-ancestor-not-a-directory:${role}`);
    if (stat.dev !== ancestor.dev || stat.ino !== ancestor.ino) fail(`native-reference-ancestor-identity-drift:${role}`);
  }
}

// One fixed window, one descriptor, two identity snapshots, a pathname recheck and a
// digest of exactly the bytes read. Allocation is bounded by HASH_WINDOW_BYTES, never
// by the file's size, so a multi-megabyte native artifact costs no proportional heap.
function hashNativeFile(reference, { fsImpl = fs, uid = selfUid() } = {}) {
  const constants = fsImpl.constants || fs.constants;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  // Every ancestor is revalidated immediately BEFORE the leaf is opened: a directory
  // substituted since normalization is refused, never read through.
  assertAncestors(reference.ancestors, reference.role, { fsImpl });
  let named;
  try { named = fsImpl.lstatSync(reference.resolved); } catch { fail(`native-reference-missing:${reference.role}`); }
  if (named.isSymbolicLink()) fail(`native-reference-symlink:${reference.role}`);
  if (!named.isFile()) fail(`native-reference-not-a-regular-file:${reference.role}`);
  let fd = null;
  try {
    fd = fsImpl.openSync(reference.resolved, flags);
  } catch (error) {
    if (missingEntry(error)) fail(`native-reference-missing:${reference.role}`);
    if (error && error.code === 'ELOOP') fail(`native-reference-symlink:${reference.role}`);
    if (error && (error.code === 'EISDIR' || error.code === 'ENOTDIR')) fail(`native-reference-not-a-regular-file:${reference.role}`);
    fail(`native-reference-unreadable:${reference.role}`);
  }
  let closeFailed = false;
  try {
    const before = fsImpl.fstatSync(fd);
    if (!before.isFile()) fail(`native-reference-not-a-regular-file:${reference.role}`);
    assertAncestors(reference.ancestors, reference.role, { fsImpl });
    if (before.dev !== named.dev || before.ino !== named.ino) fail(`native-reference-identity-drift:${reference.role}`);
    if ((before.mode & 0o777) !== 0o600) fail(`native-reference-not-private:${reference.role}`);
    if (uid !== null && before.uid !== uid) fail(`native-reference-not-owned:${reference.role}`);
    const hash = crypto.createHash('sha256');
    const window = Buffer.allocUnsafe(HASH_WINDOW_BYTES);
    let total = 0;
    // Bounded by the size fstat reported: a file that grows while it is hashed stops
    // at one window past that size and is refused by the `total !== before.size` check
    // below, so the loop can never run away on a mutating file.
    while (total <= before.size) {
      const read = fsImpl.readSync(fd, window, 0, Math.min(window.length, before.size + 1 - total), total);
      if (read === 0) break;
      hash.update(window.subarray(0, read));
      total += read;
    }
    const after = fsImpl.fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || after.mode !== before.mode || after.uid !== before.uid
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail(`native-reference-identity-drift:${reference.role}`);
    if (total !== before.size) fail(`native-reference-partial-read:${reference.role}`);
    let pathStat;
    try { pathStat = fsImpl.lstatSync(reference.resolved); } catch { fail(`native-reference-vanished:${reference.role}`); }
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.dev !== before.dev || pathStat.ino !== before.ino
      || pathStat.size !== after.size || pathStat.mode !== after.mode || pathStat.uid !== after.uid
      || pathStat.mtimeMs !== after.mtimeMs || pathStat.ctimeMs !== after.ctimeMs) fail(`native-reference-path-identity-drift:${reference.role}`);
    // ...and again AFTER the read: an ancestor swapped mid-hash is not a clean read.
    assertAncestors(reference.ancestors, reference.role, { fsImpl });
    try { fsImpl.closeSync(fd); } catch { closeFailed = true; }
    if (closeFailed) fail(`native-reference-close-unknown:${reference.role}`);
    return {
      role: reference.role, path: reference.path, resolved: reference.resolved, ancestors: reference.ancestors,
      sha256: hash.digest('hex'), bytes: total,
      dev: before.dev, ino: before.ino, size: before.size, mode: before.mode & 0o777, uid: before.uid,
      mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs,
    };
  } catch (error) {
    if (fd !== null && !closeFailed) { try { fsImpl.closeSync(fd); } catch { /* expected: the descriptor may already be released */ } }
    throw error;
  }
}

// Re-verify a hashed reference -- every ancestor directory identity and the leaf's own
// identity fields -- against what was recorded at hash time.
function assertNativeIdentities(records, { fsImpl = fs, uid = selfUid() } = {}) {
  for (const record of records) {
    assertAncestors(record.ancestors, record.role, { fsImpl });
    let stat;
    try { stat = fsImpl.lstatSync(record.resolved); } catch (error) { fail(`native-reference-vanished:${record.role}:${missingEntry(error) ? 'missing' : 'io'}`); }
    if (stat.isSymbolicLink() || !stat.isFile()) fail(`native-reference-not-a-regular-file:${record.role}`);
    if ((stat.mode & 0o777) !== 0o600) fail(`native-reference-not-private:${record.role}`);
    if (uid !== null && stat.uid !== uid) fail(`native-reference-not-owned:${record.role}`);
    if (stat.dev !== record.dev || stat.ino !== record.ino || stat.size !== record.size
      || (stat.mode & 0o777) !== record.mode || stat.uid !== record.uid
      || stat.mtimeMs !== record.mtimeMs || stat.ctimeMs !== record.ctimeMs) fail(`native-reference-identity-drift:${record.role}`);
  }
}

// --- process result and registry descriptor ----------------------------------

function normalizeProcessResult(processResult) {
  if (!processResult || typeof processResult !== 'object' || Array.isArray(processResult)) fail('process-result-invalid');
  if (processResult.lifecycle !== 'closed') fail(`process-result-not-closed:${processResult.lifecycle === undefined ? 'unknown' : String(processResult.lifecycle)}`);
  if (!Number.isInteger(processResult.code) || processResult.code < 0 || processResult.code > 255) fail('process-result-code-invalid');
  if (processResult.signal !== null && processResult.signal !== undefined && processResult.signal !== false) fail(`process-result-signal:${String(processResult.signal)}`);
  return processResult.code;
}

// The existing ChildProcessRegistry ownershipDescriptor shape: {path, generation,
// ownerPid, ownerStart}. Validation is local (no launcher import); the DESCENDANT
// PROBE below is the lifetime authority -- a registry path or inode is not proof.
function normalizeRegistryDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) fail('registry-descriptor-invalid');
  const { path: descriptorPath, generation, ownerPid, ownerStart } = descriptor;
  if (typeof descriptorPath !== 'string' || !path.isAbsolute(descriptorPath) || CONTROL_RE.test(descriptorPath)) fail('registry-descriptor-path-invalid');
  if (typeof generation !== 'string' || generation.length === 0 || generation.length > 128 || CONTROL_RE.test(generation)
    || generation.includes('/') || generation.includes('\\') || generation === '.' || generation === '..') fail('registry-descriptor-generation-invalid');
  if (!Number.isInteger(ownerPid) || ownerPid < 1) fail('registry-descriptor-owner-invalid');
  if (typeof ownerStart !== 'string' || ownerStart.length === 0 || ownerStart.length > 256 || CONTROL_RE.test(ownerStart)) fail('registry-descriptor-start-invalid');
  return { path: descriptorPath, generation, ownerPid, ownerStart };
}

// The ACTUAL closure probe. `undefined`/null/garbage from the probe is not DEAD.
function assertDeadClosure(descriptor, descendantState, stage) {
  let state;
  try { state = descendantState(descriptor); } catch { fail(`descendant-state-unavailable:${stage}`); }
  if (state !== 'DEAD') fail(`descendant-not-dead:${stage}:${state === undefined ? 'unknown' : String(state)}`);
}

// --- exclusive, identity-verified publication --------------------------------

function removeScratch(file, identity, { fsImpl = fs } = {}) {
  if (!identity) return;
  try {
    const stat = fsImpl.lstatSync(file);
    if (!stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino) fsImpl.unlinkSync(file);
  } catch { /* expected: best-effort cleanup of THIS invocation's own scratch; never a close-error decision */ }
}

function writeExclusivePrivateFile(file, bytes, { fsImpl = fs, uid = selfUid(), label = 'file' } = {}) {
  const constants = fsImpl.constants || fs.constants;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
  let fd = null;
  let identity = null;
  try {
    fd = fsImpl.openSync(file, flags, 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') fail(`${label}-already-present`);
    if (missingEntry(error)) fail(`${label}-parent-missing`);
    if (error && error.code === 'ELOOP') fail(`${label}-symlink`);
    fail(`${label}-open-failed`);
  }
  try {
    identity = fsImpl.fstatSync(fd);
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
  } catch (error) {
    // ONLY the incomplete scratch file this invocation just created is removed.
    removeScratch(file, identity, { fsImpl });
    try { fsImpl.closeSync(fd); } catch { /* expected: the descriptor may already be released */ }
    fail(`${label}-write-failed`);
  }
  // A failed close is NOT "already released": the publication state is unknown, so it is
  // reported as such rather than accepted.
  let closeFailed = false;
  try { fsImpl.closeSync(fd); } catch { closeFailed = true; }
  if (closeFailed) fail(`${label}-close-unknown`);
  let stat;
  try { stat = fsImpl.lstatSync(file); } catch { fail(`${label}-vanished`); }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino || stat.size !== bytes.length) fail(`${label}-identity-drift`);
  if ((stat.mode & 0o777) !== 0o600) fail(`${label}-not-private`);
  if (uid !== null && stat.uid !== uid) fail(`${label}-not-owned`);
  return { dev: stat.dev, ino: stat.ino, size: stat.size };
}

// Read back EXACTLY what is on disk for a file this invocation just created: one
// bounded O_NOFOLLOW descriptor whose fd identity must equal the created inode, an
// independent pathname identity recheck, and a digest of the ACTUAL bytes read. The
// returned digest is the VERIFIED published digest -- never the intended buffer's.
function verifyPublishedBytes(file, expectedBytes, created, { fsImpl = fs, uid = selfUid(), label = 'file' } = {}) {
  const constants = fsImpl.constants || fs.constants;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  let fd = null;
  let closeFailed = false;
  let digest;
  try {
    try { fd = fsImpl.openSync(file, flags); }
    catch (error) {
      if (missingEntry(error)) fail(`${label}-vanished`);
      if (error && error.code === 'ELOOP') fail(`${label}-symlink`);
      fail(`${label}-unreadable`);
    }
    const first = fsImpl.fstatSync(fd);
    if (!first.isFile()) fail(`${label}-not-a-regular-file`);
    if (first.dev !== created.dev || first.ino !== created.ino) fail(`${label}-identity-drift`);
    if (first.size !== created.size || first.size !== expectedBytes.length || first.size > MAX_METADATA_BYTES) fail(`${label}-identity-drift`);
    if ((first.mode & 0o777) !== 0o600) fail(`${label}-not-private`);
    if (uid !== null && first.uid !== uid) fail(`${label}-not-owned`);
    const hash = crypto.createHash('sha256');
    const window = Buffer.allocUnsafe(HASH_WINDOW_BYTES);
    let total = 0;
    while (total <= first.size) {
      const read = fsImpl.readSync(fd, window, 0, Math.min(window.length, first.size + 1 - total), total);
      if (read === 0) break;
      hash.update(window.subarray(0, read));
      total += read;
    }
    const second = fsImpl.fstatSync(fd);
    if (second.dev !== first.dev || second.ino !== first.ino || second.size !== first.size
      || second.mode !== first.mode || second.uid !== first.uid
      || second.mtimeMs !== first.mtimeMs || second.ctimeMs !== first.ctimeMs) fail(`${label}-identity-drift`);
    if (total !== first.size) fail(`${label}-partial-read`);
    let pathStat;
    try { pathStat = fsImpl.lstatSync(file); } catch { fail(`${label}-vanished`); }
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.dev !== first.dev || pathStat.ino !== first.ino
      || pathStat.size !== second.size || pathStat.mode !== second.mode) fail(`${label}-path-identity-drift`);
    digest = hash.digest('hex');
    try { fsImpl.closeSync(fd); } catch { closeFailed = true; }
    if (closeFailed) fail(`${label}-close-unknown`);
  } catch (error) {
    if (fd !== null && !closeFailed) { try { fsImpl.closeSync(fd); } catch { /* expected: the descriptor may already be released */ } }
    throw error;
  }
  if (digest !== sha256(expectedBytes)) fail(`${label}-content-drift`);
  return digest;
}

function encodeMetadata(value, label) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > MAX_METADATA_BYTES) fail(`${label}-metadata-too-large`);
  return bytes;
}

function buildManifest({ bindings, nativeFormat, descriptor, nativeExit, hashed }) {
  return {
    schema: SCHEMA,
    kind: MANIFEST_KIND,
    runNonce: bindings.runNonce,
    phase: bindings.phase,
    targetOid: bindings.targetOid,
    targetTreeOid: bindings.targetTreeOid,
    sourceTreeOid: bindings.sourceTreeOid,
    nativeFormat,
    registryDescriptor: { ...descriptor },
    nativeExit,
    nativeFiles: hashed.map((record) => ({ role: record.role, path: record.path, sha256: record.sha256, bytes: record.bytes })),
  };
}

function buildReceipt({ bindings, nativeFormat, descriptor, nativeExit, manifestSha256, rootStat }) {
  return {
    schema: SCHEMA,
    kind: RECEIPT_KIND,
    runNonce: bindings.runNonce,
    phase: bindings.phase,
    targetOid: bindings.targetOid,
    targetTreeOid: bindings.targetTreeOid,
    sourceTreeOid: bindings.sourceTreeOid,
    canonicalArtifactRoot: bindings.canonicalArtifactRoot,
    manifestPath: MANIFEST_FILE,
    manifestSha256,
    lifetimeDescriptor: { dev: rootStat.dev, ino: rootStat.ino },
    nativeExit,
    registryDescriptor: { ...descriptor },
    reporter: nativeFormat,
    member: bindings.phase,
  };
}

// publishBrowserPhaseReceipt({context, artifactRoot, nativeFormat, nativeFiles,
//   registryDescriptor, processResult}, {fsImpl, descendantState, uid}) ->
//   {receiptPath, manifestPath, receiptSha256, manifestSha256}.
//
// On ANY refusal the native artifacts are left untouched; only an incomplete scratch
// file this invocation just created is removed. A receipt is never published after a
// native file, a directory identity, a registry descriptor or a captured binding
// failed validation.
function publishBrowserPhaseReceipt(input = {}, injected = {}) {
  const fsImpl = injected.fsImpl || fs;
  const descendantState = typeof injected.descendantState === 'function' ? injected.descendantState : registryDescendantState;
  const uid = Object.hasOwn(injected, 'uid') ? injected.uid : selfUid();
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('input-not-an-object');
  const { context, artifactRoot, nativeFormat, nativeFiles, registryDescriptor, processResult } = input;

  const bindings = normalizeContext(context, { fsImpl, uid });
  const rootStat = assertArtifactRoot(artifactRoot, bindings.artifactParent, { fsImpl, uid });
  bindings.canonicalArtifactRoot = artifactRoot;
  const format = normalizeNativeFormat(nativeFormat);
  const references = normalizeNativeFiles(nativeFiles, { fsImpl, uid, artifactRoot });
  const nativeExit = normalizeProcessResult(processResult);
  const descriptor = normalizeRegistryDescriptor(registryDescriptor);

  // 1. The ACTUAL closure before anything is published: no manifest for a phase whose
  //    owned process tree is not witnessed DEAD. A caller's closure claim is never read.
  assertDeadClosure(descriptor, descendantState, 'pre-manifest');

  const hashed = references.map((reference) => hashNativeFile(reference, { fsImpl, uid }));

  const manifestPath = path.join(artifactRoot, MANIFEST_FILE);
  const manifestBytes = encodeMetadata(buildManifest({ bindings, nativeFormat: format, descriptor, nativeExit, hashed }), 'manifest');
  const manifestCreated = writeExclusivePrivateFile(manifestPath, manifestBytes, { fsImpl, uid, label: 'manifest' });
  // The bytes on disk are READ BACK and their real digest compared to the intended
  // bytes: the returned digest is of the verified publication, not of a buffer alone.
  const manifestSha256 = verifyPublishedBytes(manifestPath, manifestBytes, manifestCreated, { fsImpl, uid, label: 'manifest' });

  // 2. Re-evaluate the process closure, the captured directory identities, the root
  //    identity and every native file/ancestor identity after the manifest exists: a
  //    swap during publication cannot be receipted.
  assertDeadClosure(descriptor, descendantState, 'pre-receipt');
  const rootAfter = assertArtifactRoot(artifactRoot, bindings.artifactParent, { fsImpl, uid });
  if (rootAfter.dev !== rootStat.dev || rootAfter.ino !== rootStat.ino) fail('artifact-root-identity-drift');
  assertSameDirectory(bindings.artifactParent, bindings.parentStat, { fsImpl, uid, label: 'artifact-parent' });
  assertSameDirectory(bindings.receiptsDir, bindings.receiptsStat, { fsImpl, uid, label: 'receipts-dir' });
  assertNativeIdentities(hashed, { fsImpl, uid });

  const receiptBytes = encodeMetadata(buildReceipt({ bindings, nativeFormat: format, descriptor, nativeExit, manifestSha256, rootStat }), 'receipt');
  const receiptCreated = writeExclusivePrivateFile(bindings.receiptPath, receiptBytes, { fsImpl, uid, label: 'receipt' });
  const receiptSha256 = verifyPublishedBytes(bindings.receiptPath, receiptBytes, receiptCreated, { fsImpl, uid, label: 'receipt' });

  // 3. Revalidate the captured receipt directory AFTER its own publication: a directory
  //    swapped after the write means the receipt landed in the wrong place.
  assertSameDirectory(bindings.receiptsDir, bindings.receiptsStat, { fsImpl, uid, label: 'receipts-dir' });
  assertSameDirectory(bindings.artifactParent, bindings.parentStat, { fsImpl, uid, label: 'artifact-parent' });

  return { receiptPath: bindings.receiptPath, manifestPath, receiptSha256, manifestSha256 };
}

module.exports = {
  SCHEMA,
  MANIFEST_KIND,
  RECEIPT_KIND,
  MANIFEST_FILE,
  MAX_REFERENCES,
  MAX_METADATA_BYTES,
  HASH_WINDOW_BYTES,
  NATIVE_FORMATS,
  BrowserPhaseReceiptError,
  publishBrowserPhaseReceipt,
  assertPrivateDirectory,
  assertSameDirectory,
  assertNoSymlinkMembers,
  normalizeContext,
  assertArtifactRoot,
  normalizeNativeFormat,
  nativeAncestors,
  normalizeNativeFiles,
  assertAncestors,
  hashNativeFile,
  assertNativeIdentities,
  normalizeProcessResult,
  normalizeRegistryDescriptor,
  assertDeadClosure,
  writeExclusivePrivateFile,
  verifyPublishedBytes,
};
