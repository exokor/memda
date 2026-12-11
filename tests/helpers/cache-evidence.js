'use strict';

// Native source and owned-consumer fixtures; all artifacts stay in a private temporary root.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const resultCache = require('../../tools/test-result-cache');
const { createTestResult } = require('../../tools/test-result-schema');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function fCacheEWorld({ digest = 'a'.repeat(64), tree = 'b'.repeat(40) } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f-cache-e-'));
  const producerRoot = path.join(root, 'producer-output');
  const consumerRoot = path.join(root, 'consumer-output');
  const dir = path.join(root, 'cache');
  fs.mkdirSync(path.join(producerRoot, 'results'), { recursive: true });
  fs.mkdirSync(path.join(consumerRoot, 'results'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const outputBytes = Buffer.from('TAP version 13\nok 1 - synthetic fixture\n1..1\n');
  const outputPath = path.join(producerRoot, 'attempt-1.output');
  fs.writeFileSync(outputPath, outputBytes);
  return {
    root,
    dir,
    producerRoot,
    consumerRoot,
    consumerReceiptPath: path.join(consumerRoot, 'results', 'ctm-unit-result.json'),
    receiptPath: path.join(producerRoot, 'results', 'ctm-unit-result.json'),
    file: 'tests/f-cache-e-fixture.test.js',
    tree,
    digest,
    outputPath,
    outputBytes,
    outputDigest: sha256(outputBytes),
  };
}

function cleanAttempt(world, overrides = {}) {
  return {
    attempt: 1,
    verdict: 'PASS',
    exitCode: 0,
    cached: false,
    signal: null,
    timedOut: false,
    cancelled: false,
    outputTruncated: false,
    terminalSummaryComplete: true,
    outputPath: world.outputPath,
    outputDigest: world.outputDigest,
    startedAt: '2026-10-18T00:00:00.000Z',
    finishedAt: '2026-10-18T00:00:01.000Z',
    durationMs: 1000,
    cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } },
    resources: {},
    records: [],
    failed: [],
    skips: [],
    quarantined: [],
    ...overrides,
  };
}

function nativePassRow(world, overrides = {}) {
  return {
    file: world.file,
    verdict: 'PASS',
    exitCode: 0,
    reasons: [],
    digest: world.digest,
    skips: [],
    quarantined: [],
    attempts: [cleanAttempt(world)],
    ...overrides,
  };
}

function failedNativeRow(world, overrides = {}) {
  return nativePassRow(world, {
    verdict: 'FAIL',
    exitCode: 1,
    reasons: ['synthetic fixture failure'],
    attempts: [cleanAttempt(world, { verdict: 'FAIL', exitCode: 1, records: [{ ok: false, name: 'fixture' }] })],
    ...overrides,
  });
}

function writeSourceReceipt(world, { receiptPath = world.receiptPath, rows, ...overrides } = {}) {
  const receipt = createTestResult({
    tree: world.tree,
    artifactDigest: 'c'.repeat(64),
    lane: 'ctm/unit',
    phases: [{ id: world.file, startedAt: '2026-10-18T00:00:00.000Z', finishedAt: '2026-10-18T00:00:01.000Z', durationMs: 1000, verdict: 'PASS' }],
    tests: rows || [nativePassRow(world)],
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { usage: null, leases: [] },
    startedAt: '2026-10-18T00:00:00.000Z',
    finishedAt: '2026-10-18T00:00:01.000Z',
    verdict: 'PASS',
    planPath: null,
    cachedCount: 0,
    ...overrides,
  });
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  return { receipt, bytes: fs.readFileSync(receiptPath) };
}

function recordMetadata(world, overrides = {}) {
  return resultCache.record(world.digest, {
    verdict: 'PASS', file: world.file, tree: world.tree, receiptPath: world.receiptPath, ...overrides,
  }, { dir: world.dir });
}

/**
 * Record a metadata row for `world` whose `recordedAt` is `ageDays` before `now`, and age the row
 * file's mtime to the same instant. prune() stat-skips a row file newer than its cutoff, so a
 * fixture row is only eligible for pruning once its mtime is old too.
 */
function recordAgedRow(world, digest, ageDays, now, overrides = {}) {
  const at = new Date(now.getTime() - ageDays * 864e5);
  resultCache.record(digest, { ...overrides, recordedAt: at.toISOString() }, { dir: world.dir });
  fs.utimesSync(resultCache.cachePathFor(digest, world.dir), at, at);
}

function consumerOptions(world, overrides = {}) {
  return {
    dir: world.dir,
    file: world.file,
    evidenceRoot: world.consumerRoot,
    consumerReceiptPath: world.consumerReceiptPath,
    context: world.cacheLookupContext,
    ...overrides,
  };
}

module.exports = { fCacheEWorld, cleanAttempt, nativePassRow, failedNativeRow, writeSourceReceipt, recordMetadata, recordAgedRow, consumerOptions };
