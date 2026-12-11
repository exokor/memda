#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { VERDICTS } = require('./task-verdict');

// Explicit cache-evidence I/O boundaries. Structural validation below stays pure.
const SNAPSHOT_LANE = 'cache-source-file-snapshot';
const CACHE_EVIDENCE_KIND = 'first-attempt-source-file-snapshot';
const DIGEST_RE = /^[a-f0-9]{64}$/;
const HASH_CHUNK_BYTES = 64 * 1024;
const badEvidence = reason => ({ ok: false, errors: [reason] });
const goodEvidence = () => ({ ok: true, errors: [] });

// Fixed, non-sensitive diagnostic categories. The cache entrypoint and the
// native-only entrypoint share one implementation below but each keeps its own
// exact, content-free message set.
const CACHE_ROW_ERRORS = Object.freeze({
  shape: 'cache source row shape',
  binding: 'cache source row binding or qualification',
  attempts: 'cache source native attempts missing',
  history: 'cache source native history shape',
  attempt: 'cache source native attempt shape',
  outcome: 'cache source native outcome or cleanup unverified',
  raw: 'cache source raw output unverified',
  unavailable: 'cache source evidence unavailable',
});
const NATIVE_ROW_ERRORS = Object.freeze({
  shape: 'native source row shape',
  binding: 'native source row binding or qualification',
  attempts: 'native source attempts missing',
  history: 'native source history shape',
  attempt: 'native source attempt shape',
  outcome: 'native source outcome or cleanup unverified',
  raw: 'native source raw output unverified',
  unavailable: 'native source evidence unavailable',
});
const STRICT_OUTPUT_UNVERIFIED = 'strict native output unverified';

function samePath(a, b, fsImpl) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  if (path.resolve(a) === path.resolve(b)) return true;
  try { return fsImpl.realpathSync(a) === fsImpl.realpathSync(b); } catch { return false; }
}

function isOwnedRegularFile(target, fsImpl) {
  const stat = fsImpl.lstatSync(target);
  return stat.isFile() && !stat.isSymbolicLink();
}

function ownedRegularFileInRoot(root, candidate, fsImpl) {
  if (typeof root !== 'string' || !path.isAbsolute(root)
    || typeof candidate !== 'string' || !path.isAbsolute(candidate)) return null;
  const rootStat = fsImpl.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
  // The root's system ancestors may have aliases; no link INSIDE the owned root
  // (including the supplied leaf) may import another artifact's authority.
  let cursor = path.resolve(root);
  const segments = relative.split(path.sep);
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]);
    const stat = fsImpl.lstatSync(cursor);
    if (stat.isSymbolicLink() || (index < segments.length - 1 && !stat.isDirectory())) return null;
    if (index === segments.length - 1 && !stat.isFile()) return null;
  }
  const realRoot = fsImpl.realpathSync(root), canonical = fsImpl.realpathSync(candidate);
  const canonicalRelative = path.relative(realRoot, canonical);
  if (!canonicalRelative || path.isAbsolute(canonicalRelative)
    || canonicalRelative === '..' || canonicalRelative.startsWith('..' + path.sep)) return null;
  return canonical;
}

// `captureBytes` is an OPTIONAL INTERNAL bound (never a public option and never an
// application request/value limit): when it is supplied the SAME read loop also
// retains at most that many leading bytes and returns them with the hash, so a
// strict caller never needs a second read loop. Digest-only callers pass nothing
// and keep their exact streaming behaviour.
function hashFileBounded(target, fsImpl, captureBytes) {
  const flags = fsImpl.constants;
  if (!flags || !Number.isInteger(flags.O_RDONLY) || !Number.isInteger(flags.O_NOFOLLOW)
    || flags.O_NOFOLLOW <= 0) throw new Error('cache evidence no-follow open unavailable');
  const capturing = captureBytes !== undefined;
  const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const captured = capturing ? [] : null;
  let capturedBytes = 0, total = 0, fd, failed = false, primary;
  try {
    fd = fsImpl.openSync(target, flags.O_RDONLY | flags.O_NOFOLLOW);
    const before = fsImpl.fstatSync(fd);
    if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size < 0) throw new Error('cache evidence output type');
    for (;;) {
      const count = fsImpl.readSync(fd, buffer, 0, buffer.length, null);
      if (!Number.isInteger(count) || count < 0 || count > buffer.length) throw new Error('cache evidence read count');
      if (count === 0) break;
      total += count;
      hash.update(buffer.subarray(0, count));
      if (capturing && capturedBytes < captureBytes) {
        const take = Math.min(count, captureBytes - capturedBytes);
        captured.push(Buffer.from(buffer.subarray(0, take)));
        capturedBytes += take;
      }
    }
    const after = fsImpl.fstatSync(fd);
    if (total !== before.size || !after.isFile() || before.dev !== after.dev
      || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error('cache evidence output changed during read');
    }
  } catch (error) {
    failed = true; primary = error;
  } finally {
    // fd 0 is owned too. A close failure is uncertainty, never a positive hash;
    // no second close may target a subsequently reused descriptor.
    if (fd !== undefined) {
      const ownedFd = fd; fd = undefined;
      try { fsImpl.closeSync(ownedFd); } catch (error) {
        if (!failed) { failed = true; primary = error; }
      }
    }
  }
  if (failed) throw primary;
  if (!capturing) return hash.digest('hex');
  // Decoded once, over the concatenation -- a multibyte character split across two
  // bounded reads is never decoded per chunk.
  return { digest: hash.digest('hex'), bytes: total, captured: Buffer.concat(captured, capturedBytes) };
}

// Strict Node campaign raw inspection: the SAME no-follow / bounded-read / identity
// / single-close owner above, with the bytes retained only up to the caller's
// canonical parse window. Positive output is returned ONLY once the complete hash,
// byte length and descriptor closure have verified; every failure is one fixed
// category, never partial text and never raw exception detail.
function inspectNativeOutput(target, options = {}) {
  try {
    const { expectedDigest, expectedBytes, parseBytes, fsImpl = fs } = options;
    if (typeof target !== 'string' || !path.isAbsolute(target)
      || typeof expectedDigest !== 'string' || !DIGEST_RE.test(expectedDigest)
      || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0
      || !Number.isSafeInteger(parseBytes) || parseBytes <= 0
      || expectedBytes > parseBytes) return badEvidence(STRICT_OUTPUT_UNVERIFIED);
    const measured = hashFileBounded(target, fsImpl, parseBytes);
    if (measured.bytes !== expectedBytes || measured.digest !== expectedDigest) {
      return badEvidence(STRICT_OUTPUT_UNVERIFIED);
    }
    return { ok: true, errors: [], output: measured.captured.toString('utf8'), bytes: measured.bytes, digest: measured.digest };
  } catch {
    return badEvidence(STRICT_OUTPUT_UNVERIFIED);
  }
}

function positiveCleanupProof(cleanup) {
  return cleanup && cleanup.ok === true && cleanup.terminal === true
    && cleanup.fixture?.ok === true && cleanup.lease?.ok === true;
}

function isCachedMarkedRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('cache evidence row shape');
  const verdict = row.verdict, cached = row.cached, attempts = row.attempts;
  if (verdict === 'CACHED' || cached === true) return true;
  if (!Array.isArray(attempts)) throw new Error('cache evidence attempts shape');
  const length = attempts.length;
  for (let index = 0; index < length; index += 1) {
    const attempt = attempts[index];
    if (!attempt || typeof attempt !== 'object') throw new Error('cache evidence attempt shape');
    if (attempt.cached === true || attempt.verdict === 'CACHED') return true;
  }
  return false;
}

const CACHE_DECISION_REASONS = Object.freeze(['hit', 'ineligible-tier', 'ineligible-resource', 'quarantine',
  'recent-flake', 'undeclared-input', 'unknown-authority', 'no-entry', 'invalid-evidence', 'unknown',
  'disabled', 'bundle', 'historical-failure', 'historical-pass']);

// Cache descriptors may be injected by tests or unavailable. Disabled caching
// never reads them; malformed diagnostic metadata cannot change execution.
function initialCacheDecision(cacheInfo, { disabled, available }) {
  if (disabled) return 'disabled';
  if (!available) return 'unknown';
  try {
    const reason = cacheInfo?.reason;
    const aliases = { 'unknown-blob': 'unknown-authority', 'undeclared-source-read': 'undeclared-input',
      'declared-input-missing': 'undeclared-input' };
    const normalized = aliases[reason] || reason;
    return CACHE_DECISION_REASONS.includes(normalized) ? normalized : 'unknown';
  } catch { return 'unknown'; }
}

function captureCacheHit(hit, file, digest) {
  try {
    if (!hit || typeof hit !== 'object' || Array.isArray(hit)) return null;
    const { version, tree, verdict, file: actualFile, inputDigest, receiptPath, recordedAt, hostId } = hit;
    if (version !== 2 || typeof tree !== 'string' || !/^[a-f0-9]{40}$/.test(tree)
      || verdict !== 'PASS' || actualFile !== file || inputDigest !== digest
      || typeof receiptPath !== 'string' || !path.isAbsolute(receiptPath)
      || typeof recordedAt !== 'string' || Number.isNaN(Date.parse(recordedAt))
      || typeof hostId !== 'string' || !hostId.trim() || /[\u0000-\u001f\u007f]/.test(hostId)) return null;
    return { receiptPath, recordedAt, hostId };
  } catch {
    return null; // returned data uncertainty is a miss, not an operation throw
  }
}

const RESULT_KEYS = Object.freeze([
  'tree', 'artifactDigest', 'lane', 'phases', 'tests', 'skips', 'flaky',
  'quarantined', 'resources', 'startedAt', 'finishedAt', 'verdict', 'planPath',
  'cachedCount',
]);

function createTestResult(input = {}) {
  const result = {};
  for (const key of RESULT_KEYS) result[key] = input[key];
  result.phases = Array.isArray(result.phases) ? result.phases : [];
  result.tests = Array.isArray(result.tests) ? result.tests : [];
  result.skips = Array.isArray(result.skips) ? result.skips : [];
  result.flaky = Array.isArray(result.flaky) ? result.flaky : [];
  result.quarantined = Array.isArray(result.quarantined) ? result.quarantined : [];
  result.resources = result.resources && typeof result.resources === 'object' ? result.resources : { leases: [] };
  // A receipt without a plan pointer is a schema error -- a runner
  // invoked with no --plan (a meta-test, a bare `node --test`, a run that never
  // went through the gate) still gets an explicit null, never `undefined`.
  result.planPath = Object.hasOwn(input, 'planPath') && input.planPath !== undefined ? input.planPath : null;
  // The count of tests[] rows whose verdict is CACHED, so the verdict
  // line/receipt can report `cached: N` without re-scanning tests[] itself. Not
  // schema-required to equal a recount (tools/test-result-schema.js's own test
  // enforces that); defaults to a recount when the caller does not pass one.
  result.cachedCount = Object.hasOwn(input, 'cachedCount') && input.cachedCount !== undefined
    ? input.cachedCount
    : result.tests.filter((row) => row?.verdict === 'CACHED').length;
  return result;
}

function validateTestResult(result) {
  const errors = [];
  for (const key of RESULT_KEYS) {
    if (!Object.hasOwn(result || {}, key)) errors.push(`missing ${key}`);
  }
  if (!/^[a-f0-9]{40}$/.test(String(result?.tree || ''))) errors.push('tree must be a 40-character commit/tree digest');
  if (!/^[a-f0-9]{64}$/.test(String(result?.artifactDigest || ''))) errors.push('artifactDigest must be a SHA-256 digest');
  if (!String(result?.lane || '').trim()) errors.push('lane is required');
  for (const key of ['phases', 'tests', 'skips', 'flaky', 'quarantined']) {
    if (!Array.isArray(result?.[key])) errors.push(`${key} must be an array`);
  }
  if (!result?.resources || typeof result.resources !== 'object' || Array.isArray(result.resources)) errors.push('resources must be an object');
  for (const key of ['startedAt', 'finishedAt']) {
    if (!result?.[key] || Number.isNaN(Date.parse(result[key]))) errors.push(`${key} must be an ISO timestamp`);
  }
  if (!VERDICTS.includes(result?.verdict)) errors.push(`verdict must be one of ${VERDICTS.join(', ')}`);
  if (result?.planPath !== null && typeof result?.planPath !== 'string') errors.push('planPath must be a string or null');
  const cachedRowCount = (result?.tests || []).filter((row) => row?.verdict === 'CACHED').length;
  if (!Number.isInteger(result?.cachedCount) || result.cachedCount !== cachedRowCount) errors.push(`cachedCount must equal the number of CACHED tests[] rows (${cachedRowCount})`);
  for (const [index, row] of (result?.tests || []).entries()) {
    if (!String(row?.file || '').trim()) errors.push(`tests[${index}].file is required`);
    if (!Array.isArray(row?.attempts) || !row.attempts.length) errors.push(`tests[${index}].attempts must be non-empty`);
    if (!VERDICTS.includes(row?.verdict)) errors.push(`tests[${index}].verdict is invalid`);
    if (Object.hasOwn(row || {}, 'cacheDecision') && !CACHE_DECISION_REASONS.includes(row.cacheDecision)) {
      errors.push(`tests[${index}].cacheDecision is invalid`);
    }
    // Both optional, present only on a FAIL row that red attribution actually
    // reached. preExisting.sameDigest is a boolean, never inferred/omitted; the
    // verdict itself is untouched by either field (pre-existing is a diagnosis,
    // never an exemption).
    if (Object.hasOwn(row || {}, 'preExisting') && row.preExisting !== undefined) {
      const pe = row.preExisting;
      if (!pe || typeof pe !== 'object' || typeof pe.tree !== 'string' || !pe.tree.trim() || typeof pe.sameDigest !== 'boolean') {
        errors.push(`tests[${index}].preExisting must be { tree: string, sameDigest: boolean }`);
      }
    }
    if (Object.hasOwn(row || {}, 'fixedOn') && row.fixedOn !== undefined) {
      if (typeof row.fixedOn !== 'string' || !row.fixedOn.trim()) errors.push(`tests[${index}].fixedOn must be a non-empty string`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function writeTestResultAtomic(result, target) {
  const validation = validateTestResult(result);
  if (!validation.ok) throw new Error(`invalid test result: ${validation.errors.join('; ')}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`);
  fs.renameSync(temp, target);
  return target;
}

// The ONE native-history/raw-output implementation, over plain captured facts. It
// reads no property off the row it was called about, so a hostile or throwing getter
// is observed exactly once by the capturing entrypoint and never re-read here.
function validateCapturedNativeRow({ actualVerdict, cached, bundle, qualification, rowExitCode, attempts },
  { verdict, labels, fsImpl }) {
  if (actualVerdict !== verdict || cached === true || bundle || qualification != null) return badEvidence(labels.binding);
  if (!Array.isArray(attempts)) return badEvidence(labels.attempts);
  const length = attempts.length;
  if (!length || (verdict === 'PASS' && (length !== 1 || rowExitCode !== 0))
    || (verdict === 'FAIL' && (!Number.isInteger(rowExitCode) || rowExitCode <= 0))) {
    return badEvidence(labels.history);
  }
  for (let index = 0; index < length; index += 1) {
    const attempt = attempts[index];
    if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) return badEvidence(labels.attempt);
    const { attempt: ordinal, verdict: nativeVerdict, cached: nativeCached,
      bundle: nativeBundle, qualification: nativeQualification, timedOut, cancelled,
      terminalExitStall, exitHang, outputTruncated, signal, terminalSummaryComplete,
      exitCode, durationMs, startedAt, finishedAt, outputPath, outputDigest, cleanup } = attempt;
    if (ordinal !== index + 1 || nativeCached === true || nativeBundle || nativeQualification != null
      || nativeVerdict !== verdict || timedOut !== false || cancelled !== false
      || terminalExitStall === true || exitHang === true || outputTruncated !== false
      || signal !== null || terminalSummaryComplete !== true || !positiveCleanupProof(cleanup)
      || !Number.isFinite(durationMs) || durationMs < 0
      || typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))
      || typeof finishedAt !== 'string' || Number.isNaN(Date.parse(finishedAt))
      || (verdict === 'PASS' ? exitCode !== 0 : !Number.isInteger(exitCode) || exitCode <= 0)) {
      return badEvidence(labels.outcome);
    }
    if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath)
      || typeof outputDigest !== 'string' || !DIGEST_RE.test(outputDigest)
      || !isOwnedRegularFile(outputPath, fsImpl)
      || hashFileBounded(outputPath, fsImpl) !== outputDigest) return badEvidence(labels.raw);
  }
  return goodEvidence();
}

// Source rows retain the producer's native execution, never a cached replay.
function validateCacheSourceRow(row, { file, digest, verdict = 'PASS', fsImpl = fs } = {}) {
  try {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return badEvidence(CACHE_ROW_ERRORS.shape);
    const actualFile = row.file, actualDigest = row.digest, actualVerdict = row.verdict;
    const cached = row.cached, bundle = row.bundle, qualification = row.qualification;
    const rowExitCode = row.exitCode, attempts = row.attempts;
    if (typeof file !== 'string' || !file.trim() || actualFile !== file
      || typeof digest !== 'string' || !DIGEST_RE.test(digest) || actualDigest !== digest
      || !['PASS', 'FAIL'].includes(verdict)) return badEvidence(CACHE_ROW_ERRORS.binding);
    return validateCapturedNativeRow({ actualVerdict, cached, bundle, qualification, rowExitCode, attempts },
      { verdict, labels: CACHE_ROW_ERRORS, fsImpl });
  } catch {
    return badEvidence(CACHE_ROW_ERRORS.unavailable);
  }
}

// Strict Node campaign entrypoint: the same file/verdict/marker/native/raw checks as
// the cache source row WITHOUT the cache input digest. A no-cache attempt has no
// digest and is never handed one -- row.digest is neither read nor synthesized here.
// Structural validateTestResult above stays I/O-free.
function validateNativeSourceRow(row, options = {}) {
  try {
    const { file, verdict = 'PASS', fsImpl = fs } = options;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return badEvidence(NATIVE_ROW_ERRORS.shape);
    const actualFile = row.file, actualVerdict = row.verdict;
    const cached = row.cached, bundle = row.bundle, qualification = row.qualification;
    const rowExitCode = row.exitCode, attempts = row.attempts;
    if (typeof file !== 'string' || !file.trim() || actualFile !== file
      || !['PASS', 'FAIL'].includes(verdict)) return badEvidence(NATIVE_ROW_ERRORS.binding);
    return validateCapturedNativeRow({ actualVerdict, cached, bundle, qualification, rowExitCode, attempts },
      { verdict, labels: NATIVE_ROW_ERRORS, fsImpl });
  } catch {
    return badEvidence(NATIVE_ROW_ERRORS.unavailable);
  }
}

function validateCachedSourceEvidence(row, { consumerReceiptPath, cacheEvidenceRoot, fsImpl = fs } = {}) {
  try {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return badEvidence('cached row shape');
    const file = row.file, digest = row.digest, source = row.source;
    const verdict = row.verdict, cached = row.cached, attempts = row.attempts;
    if (typeof file !== 'string' || !file.trim() || typeof digest !== 'string' || !DIGEST_RE.test(digest)
      || verdict !== 'CACHED' || cached !== true || !Array.isArray(attempts) || attempts.length !== 1) {
      return badEvidence('cached row binding or markers');
    }
    const attempt = attempts[0];
    if (!attempt || attempt.attempt !== 0 || attempt.verdict !== 'CACHED'
      || attempt.cached !== true || attempt.source !== source) return badEvidence('cached attempt binding or markers');
    if (typeof consumerReceiptPath !== 'string' || !path.isAbsolute(consumerReceiptPath)) return badEvidence('cached consumer identity');
    const snapshotPath = ownedRegularFileInRoot(cacheEvidenceRoot, source, fsImpl);
    if (!snapshotPath) return badEvidence('cached source is not owned regular evidence');
    const snapshot = JSON.parse(fsImpl.readFileSync(snapshotPath, 'utf8'));
    if (!validateTestResult(snapshot).ok || snapshot.lane !== SNAPSHOT_LANE
      || snapshot.artifactDigest !== digest || snapshot.verdict !== 'PASS'
      || snapshot.cachedCount !== 0 || snapshot.planPath !== null || snapshot.tests.length !== 1) {
      return badEvidence('cached source snapshot schema or binding');
    }
    const evidence = snapshot.cacheEvidence;
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
      || evidence.version !== 1 || evidence.kind !== CACHE_EVIDENCE_KIND || evidence.inputDigest !== digest
      || !samePath(evidence.consumerReceiptPath, consumerReceiptPath, fsImpl)
      || typeof evidence.sourceReceiptPath !== 'string' || !path.isAbsolute(evidence.sourceReceiptPath)
      || typeof evidence.sourceReceiptDigest !== 'string' || !DIGEST_RE.test(evidence.sourceReceiptDigest)
      || typeof evidence.sourceLane !== 'string' || !evidence.sourceLane.trim() || evidence.sourceLane === SNAPSHOT_LANE
      || !VERDICTS.includes(evidence.sourceVerdict)
      || (evidence.sourcePlanPath !== null && typeof evidence.sourcePlanPath !== 'string')) {
      return badEvidence('cached source provenance');
    }
    const copied = snapshot.tests[0], copiedAttempts = copied?.attempts;
    if (!Array.isArray(copiedAttempts) || copiedAttempts.length !== 1) return badEvidence('cached native row shape');
    // Resolve containment BEFORE opening any copied output for hashing.
    const copiedPath = ownedRegularFileInRoot(cacheEvidenceRoot, copiedAttempts[0]?.outputPath, fsImpl);
    if (!copiedPath || path.dirname(copiedPath) !== path.dirname(snapshotPath)) return badEvidence('cached output belongs to another capsule');
    const native = validateCacheSourceRow(copied, { file, digest, verdict: 'PASS', fsImpl });
    if (!native.ok) return badEvidence('cached native source unverified');
    return goodEvidence();
  } catch {
    return badEvidence('cached source evidence unavailable');
  }
}

function validateCachedResultEvidence(receipt, { receiptPath, fsImpl = fs } = {}) {
  try {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return badEvidence('cached receipt shape');
    const rows = receipt.tests;
    if (!Array.isArray(rows)) return badEvidence('cached receipt rows unavailable');
    const length = rows.length;
    let root, rootCaptured = false;
    for (let index = 0; index < length; index += 1) {
      const row = rows[index];
      if (!isCachedMarkedRow(row)) continue;
      if (!rootCaptured) { root = receipt.cacheEvidenceRoot; rootCaptured = true; }
      const validation = validateCachedSourceEvidence(row, { consumerReceiptPath: receiptPath, cacheEvidenceRoot: root, fsImpl });
      if (!validation.ok) return badEvidence('receipt cached evidence unverified');
    }
    return goodEvidence();
  } catch {
    return badEvidence('receipt cached evidence unavailable');
  }
}

module.exports = {
  RESULT_KEYS,
  CACHE_DECISION_REASONS,
  captureCacheHit,
  initialCacheDecision,
  createTestResult,
  validateTestResult,
  writeTestResultAtomic,
  validateCacheSourceRow,
  validateNativeSourceRow,
  inspectNativeOutput,
  validateCachedSourceEvidence,
  validateCachedResultEvidence,
};
