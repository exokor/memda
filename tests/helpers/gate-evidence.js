'use strict';

// Synthetic gate evidence fixtures, shared by completion and accounting tests.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTestResult, writeTestResultAtomic } = require('../../tools/test-result-schema');

function gateEvidenceFixture(t, { dispositions = [], uncertainty = [] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-invocation-evidence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  const gateRoot = path.join(root, 'private-gate');
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  const planPath = path.join(root, 'execution-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ version: 1, changes: [], dispositions, uncertainty }));
  return { root, repoRoot, gateRoot, planPath };
}

function gateEvidenceFile(repoRoot, relative, contents = '// fixture\n') {
  const file = path.join(repoRoot, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

function gateEvidenceReceipt(receiptPath, { tree, files, verdict = 'PASS', planPath = null }) {
  const { createTestResult, writeTestResultAtomic } = require('../../tools/test-result-schema');
  const rows = files.map((file) => ({ file, verdict, attempts: [{ verdict }] }));
  const result = createTestResult({
    tree,
    artifactDigest: 'b'.repeat(64),
    lane: 'synthetic-fixture-lane',
    phases: [], tests: rows, skips: [], flaky: [], quarantined: [], resources: { leases: [] },
    startedAt: '2026-10-17T00:00:00.000Z', finishedAt: '2026-10-17T00:00:01.000Z',
    verdict, planPath,
  });
  writeTestResultAtomic(result, receiptPath);
  return result;
}

function expectGateEvidenceError(assert, operation) {
  let captured;
  try { operation(); } catch (error) { captured = error; }
  assert.equal(captured?.code, 'TEST_GATE_EVIDENCE_INVALID');
  assert.equal(captured?.exitCode, 3);
  return captured;
}

function gateCachedRow(file, digest, sourcePath, { verdict = 'CACHED', cached = true } = {}) {
  return {
    file,
    verdict,
    cached,
    digest,
    exitCode: 0,
    source: sourcePath,
    attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, exitCode: 0, source: sourcePath, digest }],
  };
}

function writeGateCachedReceipt(receiptPath, { tree, planPath, rows, cacheEvidenceRoot }) {
  const receipt = createTestResult({
    tree,
    artifactDigest: 'b'.repeat(64),
    lane: 'synthetic-fixture-lane',
    phases: [],
    tests: rows,
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { leases: [] },
    startedAt: '2026-10-18T00:00:00.000Z',
    finishedAt: '2026-10-18T00:00:01.000Z',
    verdict: 'PASS',
    planPath,
    cachedCount: rows.filter((row) => row.verdict === 'CACHED').length,
  });
  if (cacheEvidenceRoot !== undefined) receipt.cacheEvidenceRoot = cacheEvidenceRoot;
  writeTestResultAtomic(receipt, receiptPath);
  return receipt;
}

module.exports = { gateEvidenceFixture, gateEvidenceFile, gateEvidenceReceipt, expectGateEvidenceError, gateCachedRow, writeGateCachedReceipt };
