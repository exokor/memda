#!/usr/bin/env node
'use strict';

// The strict Node deflake campaign's exact attempt verifier.
//
// It COMPOSES the already-executed native/raw owners rather than reimplementing
// them: tools/test-result-schema.js's validateNativeSourceRow/inspectNativeOutput (the
// no-follow, bounded, single-close hash owner) and tools/test-process-launcher.js's
// TAP_PARSE_BYTES/parseTapRecords/classifyAttempt (the canonical TAP boundary). What
// is added here is only what a strict Node campaign needs and the shared APIs
// deliberately do not assert: the private frozen source record's own published
// facts, the selected-file/tree binding of the receipt, the strict-only lifecycle
// flags, TAP agreement with the recorded rows, and the fixture's actual absence.
//
// This module performs NO writes and NO permission, cleanup, history, cache or
// provider action: it only reads and decides. It is not an endpoint and does not
// authenticate hostile same-UID actors -- it consumes cooperative local JSON written
// by the owned runner. Every refusal is ONE fixed, content-free category (never a
// path, a payload or a caught raw message), and an unavailable fact is a refusal,
// never a positive.
const fs = require('node:fs');
const path = require('node:path');
const { validateTestResult, validateNativeSourceRow, inspectNativeOutput } = require('./test-result-schema');
const { TAP_PARSE_BYTES, parseTapRecords, classifyAttempt } = require('./test-process-launcher');

const CATEGORIES = Object.freeze({
  source: 'source attempt binding',
  receipt: 'receipt binding',
  native: 'native outcome',
  raw: 'raw output',
  tap: 'TAP evidence',
  cleanup: 'fixture cleanup',
});

// The two NAMED Node projects tools/deflake.sh can run a strict campaign for. The
// repo-root tier ('.') writes no receipt JSON and the browser branch is unchanged by
// this contract, so neither is a strict Node attempt here.
const STRICT_NODE_PROJECTS = Object.freeze(['packages/ctm', 'packages/agent']);
const DIGEST_RE = /^[a-f0-9]{64}$/;
const FOOTER_FIELDS = Object.freeze(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']);

const refused = (category) => ({ ok: false, errors: [category] });
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Runs the layers in order and stops at the FIRST refusal, so a one-field mutation
// always reports its own exact category. A layer may name a more specific category
// than its own (see the attempt-history selection below); a thrown or unreadable fact
// is the layer's own category, never a positive.
function firstRefusal(layers) {
  for (const [fallback, layer] of layers) {
    let outcome;
    try {
      outcome = layer();
    } catch {
      return refused(fallback);
    }
    if (typeof outcome === 'string' && outcome) return refused(outcome);
  }
  return null;
}

// Source/invocation: the private frozen record's own published facts. Absence of
// `interrupted` is the current producer's valid "was not interrupted" form; any other
// value is an unknown lifecycle fact and is refused rather than coerced.
function sourceBindingUnverified(record, resultPath) {
  if (!isPlainObject(record)) return true;
  if (!STRICT_NODE_PROJECTS.includes(record.project)) return true;
  if (record.state !== 'prepared' || record.materialized !== true) return true;
  if (record.active !== false || record.closure !== 'DEAD') return true;
  if (record.interrupted !== undefined && record.interrupted !== false) return true;
  const terminal = record.terminal;
  if (!isPlainObject(terminal)) return true;
  if (terminal.code !== 0 || terminal.signal !== null || terminal.error !== null) return true;
  if (!Array.isArray(record.evidence) || record.evidence.length === 0) return true;
  const last = record.evidence[record.evidence.length - 1];
  if (!isPlainObject(last) || typeof last.runResult !== 'string') return true;
  // The LAST attempt's own receipt: an earlier evidence path is a different attempt.
  return typeof resultPath !== 'string' || !path.isAbsolute(resultPath) || resultPath !== last.runResult;
}

// The receipt is cooperative local JSON produced by the owned runner, so it keeps the
// existing regular-file convention -- and no arbitrary payload cap is added.
function readReceipt(resultPath, fsImpl) {
  const entry = fsImpl.lstatSync(resultPath);
  if (!entry.isFile() || entry.isSymbolicLink()) return null;
  return JSON.parse(fsImpl.readFileSync(resultPath, 'utf8'));
}

// Receipt: the existing structural schema, the frozen source tree, the
// owner-derived artifactDigest, and exactly one subject row. planPath keeps its
// schema semantics (null OR a valid plan pointer) -- there is no null-only rule.
function receiptBindingUnverified(receipt, record, artifactDigest) {
  if (typeof artifactDigest !== 'string' || !DIGEST_RE.test(artifactDigest)) return true;
  if (!isPlainObject(receipt) || !validateTestResult(receipt).ok) return true;
  if (receipt.tree !== record.sourceTree) return true;
  if (receipt.artifactDigest !== artifactDigest) return true;
  if (receipt.verdict !== 'PASS' || receipt.cachedCount !== 0) return true;
  if (!Array.isArray(receipt.flaky) || receipt.flaky.length) return true;
  if (!Array.isArray(receipt.quarantined) || receipt.quarantined.length) return true;
  if (!Array.isArray(receipt.skips) || receipt.skips.length) return true;
  if (!Array.isArray(receipt.tests) || receipt.tests.length !== 1) return true;
  const row = receipt.tests[0];
  return !isPlainObject(row) || row.file !== record.rel;
}

// Native row: what the shared native-only API deliberately does not assert for a
// strict campaign. Its own file/verdict/marker/history/raw checks still run, and no
// cache digest is read or synthesized anywhere on this path.
function nativeRowFactsUnverified(row, attempt) {
  if (row.exitCode !== 0) return true;
  // Legacy cache validation permits some omitted optional flags; strict campaign
  // credit requires positive false evidence, never a missing or truthy/falsy proxy.
  for (const flag of ['timedOut', 'cancelled', 'postTestStall', 'terminalExitStall', 'exitHang', 'outputTruncated']) {
    if (attempt[flag] !== false) return true;
  }
  if (!Array.isArray(attempt.records) || attempt.records.length === 0) return true;
  for (const raw of attempt.records) {
    if (!isPlainObject(raw) || raw.ok !== true) return true;
    if (raw.skip !== null && raw.skip !== undefined) return true;
    if (typeof raw.name !== 'string' || !raw.name.trim()) return true;
  }
  for (const key of ['failed', 'quarantined', 'skips']) {
    if (!Array.isArray(attempt[key]) || attempt[key].length) return true;
  }
  return false;
}

function footerCounts(output) {
  const counts = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    // Strict footer field only: `# fail` alone, or `# fail in exactly one of them; …`
    // (a test's own prose, republished by node's TAP reporter), is a diagnostic.
    const match = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/.exec(line);
    if (!match) continue;
    if (Object.hasOwn(counts, match[1])) return null; // a duplicated footer field is not evidence
    counts[match[1]] = Number(match[2]);
  }
  for (const field of FOOTER_FIELDS) if (!Number.isSafeInteger(counts[field])) return null;
  return counts;
}

// Raw/TAP: the canonical launcher classification over the raw bytes, the footer's
// own counts, and the ordered name/ok/skip facts of the recorded rows. A logical
// bundle DTO is never equated with a native attempt: extra diagnostic record fields
// are ignored, the three published facts must agree in order.
function tapEvidenceUnverified(output, attempt, record) {
  const classified = classifyAttempt({
    mode: 'development',
    output,
    exitCode: 0,
    error: null,
    timedOut: false,
    postTestStall: false,
    terminalExitStall: false,
    file: record.rel,
    rootDir: typeof record.snapshotRoot === 'string' ? record.snapshotRoot : '',
    quarantineIndex: null,
  });
  if (classified.verdict !== 'PASS') return true;
  if (classified.tapAttribution !== null || classified.terminalSummaryComplete !== true) return true;
  if (classified.exitHang !== false) return true;
  const counts = footerCounts(output);
  if (counts === null) return true;
  if (counts.tests < 1 || counts.pass < 1) return true;
  if (counts.fail !== 0 || counts.cancelled !== 0 || counts.skipped !== 0 || counts.todo !== 0) return true;
  const parsed = parseTapRecords(output);
  if (parsed.length === 0 || parsed.length !== attempt.records.length) return true;
  for (let index = 0; index < parsed.length; index += 1) {
    const expected = parsed[index], recorded = attempt.records[index];
    if (recorded.name !== expected.name || recorded.ok !== expected.ok) return true;
    if ((recorded.skip ?? null) !== (expected.skip ?? null)) return true;
  }
  return false;
}

// Cleanup: the recorded cleanup must be affirmative AND the fixture root must
// actually be absent right now -- a retained directory, a dangling link, EACCES or any
// other unreadable state is a refusal. This module never signals or removes anything.
function cleanupUnverified(cleanup, fsImpl) {
  if (!isPlainObject(cleanup)) return true;
  if (cleanup.ok !== true || cleanup.terminal !== true) return true;
  const fixture = cleanup.fixture;
  if (!isPlainObject(fixture) || fixture.ok !== true || fixture.removed !== true) return true;
  if (typeof fixture.root !== 'string' || !path.isAbsolute(fixture.root)) return true;
  if (!isPlainObject(cleanup.lease) || cleanup.lease.ok !== true) return true;
  try {
    fsImpl.lstatSync(fixture.root);
    return true; // still reachable: the removal was never proven
  } catch (error) {
    return !(error && error.code === 'ENOENT');
  }
}

function verifyStrictNodeAttempt(record, resultPath, options = {}) {
  let artifactDigest, fsImpl;
  try { ({ artifactDigest, fsImpl = fs } = options); }
  catch { return refused(CATEGORIES.source); }
  const facts = { receipt: null, attempt: null, output: null };
  const refusal = firstRefusal([
    [CATEGORIES.source, () => (sourceBindingUnverified(record, resultPath) ? CATEGORIES.source : null)],
    [CATEGORIES.receipt, () => {
      facts.receipt = readReceipt(resultPath, fsImpl);
      return receiptBindingUnverified(facts.receipt, record, artifactDigest) ? CATEGORIES.receipt : null;
    }],
    // Raw first, through the SAME no-follow bounded owner as the native API, so a
    // damaged raw leaf keeps its own category instead of surfacing as a native one.
    [CATEGORIES.raw, () => {
      const attempts = facts.receipt.tests[0].attempts;
      if (!Array.isArray(attempts) || attempts.length !== 1 || !isPlainObject(attempts[0])) return CATEGORIES.native;
      facts.attempt = attempts[0];
      const inspected = inspectNativeOutput(facts.attempt.outputPath, {
        expectedDigest: facts.attempt.outputDigest,
        expectedBytes: facts.attempt.outputBytes,
        parseBytes: TAP_PARSE_BYTES,
        fsImpl,
      });
      if (inspected.ok !== true) return CATEGORIES.raw;
      facts.output = inspected.output;
      return null;
    }],
    [CATEGORIES.native, () => {
      if (validateNativeSourceRow(facts.receipt.tests[0], { file: record.rel, fsImpl }).ok !== true) return CATEGORIES.native;
      return nativeRowFactsUnverified(facts.receipt.tests[0], facts.attempt) ? CATEGORIES.native : null;
    }],
    [CATEGORIES.tap, () => (tapEvidenceUnverified(facts.output, facts.attempt, record) ? CATEGORIES.tap : null)],
    [CATEGORIES.cleanup, () => (cleanupUnverified(facts.attempt.cleanup, fsImpl) ? CATEGORIES.cleanup : null)],
  ]);
  return refusal || { ok: true, errors: [] };
}

module.exports = { verifyStrictNodeAttempt, footerCounts };
