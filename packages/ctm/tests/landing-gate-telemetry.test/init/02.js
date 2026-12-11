'use strict';
const S = require('../state');
const pskipAtom = require('../parts/01-skip-atom');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');



// The hold itself — one progress line and one requeue per hold, nothing at all once spent.
test('queue.holdInconclusive requeues with attempts+1, and returns null at the cap', () => {
  const root = pskipAtom.tmpRoot('landing-inconclusive-hold-fn-');
  S.state.ensureDirs(root);
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-h1', state: 'in_progress' }));
  const lines = [];
  const held = S.queue.holdInconclusive(root, S.queue.readJob(root, 'job-h1'), { gateLog: '/w/b.log' }, { gateSeconds: 2.5 }, (line) => lines.push(line));
  assert.strictEqual(held.id, 'job-h1');
  assert.strictEqual(held.state, 'queued');
  assert.strictEqual(held.inconclusiveAttempts, 1);
  assert.strictEqual(held.gateLog, '/w/b.log');
  assert.strictEqual(lines.length, 1, 'exactly one progress line per hold');
  assert.match(lines[0], /gate INCONCLUSIVE \(host\); held 10 min, attempt 1\/6$/);

  // At the cap: no progress, no requeue, no metric row — the caller falls through to the failure path.
  S.queue.updateJob(root, 'job-h1', { state: 'in_progress', inconclusiveAttempts: S.queue.INCONCLUSIVE_MAX_ATTEMPTS });
  const rowsBefore = pskipAtom.metricRows(root).length;
  const spent = [];
  assert.strictEqual(S.queue.holdInconclusive(root, S.queue.readJob(root, 'job-h1'), {}, {}, (line) => spent.push(line)), null);
  assert.deepStrictEqual(spent, [], 'an exhausted hold reports nothing');
  assert.strictEqual(pskipAtom.metricRows(root).length, rowsBefore, 'an exhausted hold writes no metric row');
  assert.strictEqual(S.queue.readJob(root, 'job-h1').state, 'in_progress', 'the caller owns the terminal transition');
  // Default progress is optional: the helper must not need one to hold a job.
  S.queue.updateJob(root, 'job-h1', { state: 'in_progress', inconclusiveAttempts: 0 });
  assert.strictEqual(S.queue.holdInconclusive(root, S.queue.readJob(root, 'job-h1')).inconclusiveAttempts, 1);
});

test('a batch whose gate exited 3 holds every member instead of bisecting it', () => {
  const src = require('../../helpers/source-slice').readLogicalSource(S.BATCH_RUNNER_JS);
  assert.match(src, /if \(reason === 'gate_inconclusive'\) \{/);
  assert.match(src, /queue\.holdInconclusive\(ctx\.root, fresh, \{ gateLog: logFile \}, \{ gateSeconds \}, deps\.progress\)/);
  assert.ok(src.indexOf("reason === 'gate_inconclusive'") < src.indexOf("if (verdict !== 'PASS')"),
    'the hold must run before the FAIL/bisect path');
});

// The `land status` cell, at the boundary the CLI prints from.
test('the status cell names the hold, and a job that never held keeps the plain cell', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const at = new Date(now + S.queue.INCONCLUSIVE_RETRY_MS);
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  assert.strictEqual(S.queue.heldCell({ state: 'queued', retryNotBefore: now + S.queue.INCONCLUSIVE_RETRY_MS, inconclusiveAttempts: 1 }, now),
    `held (inconclusive 1/6, retry ${hhmm})`);
  assert.strictEqual(S.queue.heldCell({ state: 'queued' }, now), null, 'a job that never held has no held cell');
  assert.strictEqual(S.queue.heldCell({ state: 'queued', retryNotBefore: now - 1, inconclusiveAttempts: 1 }, now), null,
    'an expired hold is not held');

  const plain = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-x' }));
  assert.strictEqual(plain.retryNotBefore, null, 'a job that never held reports an explicit null');
  assert.strictEqual(plain.inconclusiveAttempts, 0);
  const held = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-y', retryNotBefore: now, inconclusiveAttempts: 3 }));
  assert.strictEqual(held.retryNotBefore, now);
  assert.strictEqual(held.inconclusiveAttempts, 3);

  assert.match(S.read(S.LAND_JS), /const stateCell = queue\.stateCell\(job\);/,
    'the status row must print the state cell through the queue formatter');

  // The whole cell expression (`land status` prints exactly this string), in its three shapes.
  assert.strictEqual(S.queue.stateCell({ state: 'queued', retryNotBefore: now + S.queue.INCONCLUSIVE_RETRY_MS, inconclusiveAttempts: 2 }, now),
    `held (inconclusive 2/6, retry ${hhmm})`, 'a held job is `held`, never `queued`');
  assert.strictEqual(S.queue.stateCell({ state: 'queued', retryAfterTargetMoves: true, retryNotBefore: now - 1 }, now),
    'base_broken (waiting for main to move)', 'the base_broken cell is unchanged');
  assert.strictEqual(S.queue.stateCell({ state: 'failed', reason: 'gate_inconclusive' }, now), 'failed (gate_inconclusive)');
  assert.strictEqual(S.queue.stateCell({ state: 'queued' }, now), 'queued');
});

S.landingWindow = require('../../../lib/landing/window');
S.BATCH_RUNNER_PATH = S.__require.resolve('../lib/landing/batch-runner');

S.BATCH_CONFIG = {
  target: 'main',
  gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }],
  batch: { max: 8, waitSeconds: 0 },
  cachePaths: [],
};

for (const reason of ['gate_spawn_failed', 'gate_dirtied_tree']) {
  test(`a batch gate that returned ${reason} fails every member with that reason and never bisects`, async (t) => {
    const { root, observed, results, windowBefore } = await pskipAtom.runBatchWithReason(t, reason, 8);
    const ids = Array.from({ length: 8 }, (_, i) => `job-${String.fromCharCode(97 + i)}`);

    assert.strictEqual(observed.gates.length, 1, 'the batch is gated exactly once');
    assert.deepStrictEqual(observed.runJobs, [], 'the singleton path is never taken for a batch');
    assert.deepStrictEqual(observed.lands, [], 'nothing reaches the CAS: the target is never updated');
    assert.strictEqual(observed.sweeps, 0, 'a batch that never landed sweeps no conflict previews');
    assert.strictEqual(observed.after, 0, 'nothing is published for a batch that never landed');
    assert.deepStrictEqual(results.map((job) => job.id), ids, 'every member is settled, not requeued');

    const logFile = path.join(root, 'logs', 'batch-1.log');
    for (const id of ids) {
      const job = S.queue.readJob(root, id);
      assert.strictEqual(job.state, 'failed', `${id}: a gate that never ran is not a test failure`);
      assert.strictEqual(job.reason, reason, `${id}: the gate's own reason is kept`);
      assert.strictEqual(job.verdict, 'FAIL');
      assert.strictEqual(job.gateLog, logFile, `${id}: the batch's one gate log`);
    }

    assert.strictEqual(S.landingWindow.readWindow(root).size, windowBefore, 'nothing was judged, so the window is untouched');
    assert.deepStrictEqual(S.queue.peekRunnable(root, {}), [], 'no member is requeued');

    const rows = pskipAtom.metricRows(root).filter((row) => row.batchId === 'batch-1');
    assert.strictEqual(rows.length, 1, `expected one batch row, got ${JSON.stringify(rows)}`);
    assert.deepStrictEqual(rows[0].members, ids);
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].reason, reason);
    assert.strictEqual(rows[0].windowAfter, rows[0].windowBefore);
  });
}

for (const reason of ['gate_failed', 'gate_timeout']) {
test(`${reason} still bisects`, async (t) => {
  const { root, observed } = await pskipAtom.runBatchWithReason(t, reason);
  assert.deepStrictEqual(observed.runJobs, ['job-a'], 'the first half is re-gated alone, never failed as a batch');
  assert.strictEqual(S.queue.readJob(root, 'job-a').state, 'landed');
  assert.strictEqual(S.queue.readJob(root, 'job-b').state, 'queued');
});

}


test('landing telemetry preserves validated file accounting and rejects malformed totals', () => {
  const { gateSelectionTelemetry } = require('../../../bin/land');
  const { VERDICTS } = require('../../../../../tools/task-verdict');
  const files = { contract: 2, unit: 'logical-file', evidence: 'validated', required: 4, covered: 3, missing: 1, cacheDecisions: { hit: 1, 'no-entry': 2 },
    byVerdict: Object.fromEntries(VERDICTS.map((key) => [key, key === 'PASS' ? 2 : key === 'CACHED' ? 1 : 0])) };
  const selection = { files, selected: 4, cached: 1, executed: null };
  const telemetry = gateSelectionTelemetry(selection);
  assert.deepEqual(telemetry.files, files);
  assert.notEqual(telemetry.files, files);
  for (const reason of require('../../../../../tools/test-result-schema').CACHE_DECISION_REASONS) {
    assert.deepEqual(gateSelectionTelemetry({ files: { ...files, cacheDecisions: { [reason]: 3 } } }).files.cacheDecisions, { [reason]: 3 });
  }
  const { cacheDecisions, ...olderFiles } = files;
  assert.equal(gateSelectionTelemetry({ files: olderFiles }).files.cacheDecisions, null);
  assert.equal(telemetry.executed, null);
  assert.equal(gateSelectionTelemetry({ files: { ...files, cacheDecisions: { invented: 3 } } }).files.cacheDecisions, null);
  assert.equal(gateSelectionTelemetry({ selected: 7 }).files, null, 'old selection files remain supported');
  assert.equal(gateSelectionTelemetry(null), null);
  for (const patch of [{ contract: 1 }, { evidence: 'unavailable' }, { covered: 4 }, { missing: -1 },
    { required: 10 }, { required: null }, { byVerdict: { PASS: 3 } },
    { byVerdict: { ...files.byVerdict, CACHED: Infinity } }]) {
    assert.equal(gateSelectionTelemetry({ files: { ...files, ...patch } }).files, null);
  }
  assert.deepEqual(gateSelectionTelemetry({ files: { ...files, required: null, missing: null } }).files,
    { ...files, required: null, missing: null });
});

test('sync policy identity is key-order independent and includes every gate/publish input', () => {
  const { syncPolicyDigest } = require('../../../lib/landing/sync-cli');
  const policy = { target: 'main', publish: { remote: 'origin', branch: 'main', maxRetrains: 2 },
    gates: [{ command: ['node', 'gate.js'], env: { B: '2', A: '1' } }], refresh: [] };
  const reordered = { refresh: [], gates: [{ env: { A: '1', B: '2' }, command: ['node', 'gate.js'] }],
    publish: { maxRetrains: 2, branch: 'main', remote: 'origin' }, target: 'main' };
  assert.equal(syncPolicyDigest(policy), syncPolicyDigest(reordered));
  for (const change of [{ target: 'release' }, { publish: { ...policy.publish, maxRetrains: 3 } },
    { gates: [{ command: ['gate.js', 'node'], env: { B: '2', A: '1' } }] }, { refresh: ['generated.json'] }]) {
    assert.notEqual(syncPolicyDigest(policy), syncPolicyDigest({ ...policy, ...change }));
  }
});

test('sync settlement groups compatible attempts while legacy and mismatched policies stay separate', () => {
  const { groupSyncJobs } = require('../../../lib/landing/sync-cli');
  const key = { common: '/fixture/repo', target: 'main', remote: 'origin', remoteBranch: 'main',
    policyDigest: 'a'.repeat(64), tip: 'b'.repeat(40), syncAttempt: 1 };
  const job = (id, syncIdentity = key) => ({ id, state: 'landed', kind: 'sync',
    syncAttempt: syncIdentity ? syncIdentity.syncAttempt : 1, syncIdentity });
  const jobs = [job('a'), job('b', { ...key, tip: 'c'.repeat(40) }), job('legacy', null),
    job('legacy2', null), job('attempt', { ...key, syncAttempt: 2 }),
    job('policy', { ...key, policyDigest: 'd'.repeat(64) }), job('target', { ...key, target: 'release' }),
    job('remote', { ...key, remote: 'mirror' }), job('branch', { ...key, remoteBranch: 'release' }),
    job('repo', { ...key, common: '/other' }), job('malformed', { ...key, policyDigest: 'bad' })];
  assert.deepEqual(groupSyncJobs(jobs).map((group) => group.jobs.map((member) => member.id)),
    [['a', 'b'], ['legacy'], ['legacy2'], ['attempt'], ['policy'], ['target'], ['remote'], ['branch'], ['repo'], ['malformed']]);
});

// ---------------------------------------------------------------------------
// The selection writer emits BOTH telemetry fields on every run
// that had a plan -- the cache-decision map on the record itself, and the
// per-file miss-identity sidecar beside it.
//
// The code under test is the writer PROGRAM ITSELF, lifted out of
// tools/test-gate.sh (never a copy that could drift from the gate). Two reasons
// this is the right seam: the unit tier cannot afford two whole gate worlds (a
// fixture gate run is ~11 s of this file's 60 s budget), and the writer is a
// self-contained `node -e` program whose entire input is its argv -- the same
// argv tools/test-gate.sh builds. The evidence it reads is REAL: it is produced
// with the same coverage module the gate calls (prepare/start/complete), so the
// walk under test is the walk.
// ---------------------------------------------------------------------------

function selectionWriterProgram() {
  // `require.resolve` (a `..`-relative specifier) rather than a literal join: the layout-literal
  // lint forbids a test spelling this repo's layout, and a resolved specifier is also what makes
  // the gate script a declared input of this test's result digest.
  const source = S.read(require.resolve('../../../../../tools/test-gate.sh'));
  const functionStart = source.indexOf('write_gate_selection_out() {');
  const opener = "node -e '\n";
  const start = functionStart === -1 ? -1 : source.indexOf(opener, functionStart);
  const end = start === -1 ? -1 : source.indexOf("\n' \"$GATE_TMP\"", start);
  assert.ok(start !== -1 && end > start,
    'could not lift the selection-writer program out of tools/test-gate.sh (the writer moved or changed shape)');
  return source.slice(start + opener.length, end);
}

// One private invocation whose receipt carries exactly `rows`, through the same public API the
// gate's own accounting drives. `repoRoot` is real (the walk stats every file it is handed).
function writerEvidenceWorld(t, rows) {
  const evidence = require('../../../../../tools/test-gate-coverage');
  const { createTestResult, writeTestResultAtomic } = require('../../../../../tools/test-result-schema');
  const root = pskipAtom.tmpRoot('landing-selection-writer-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  const tree = 'f'.repeat(40);
  for (const row of rows) {
    const file = path.join(repoRoot, ...row.file.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// fixture file\n');
  }
  // The invocation directory is CREATED by prepareGateInvocation (mode 0o700, exclusive), so only
  // its private parent is made here -- the same shape the gate's own world builds.
  const directory = path.join(root, 'gate', 'root-tests');
  fs.mkdirSync(path.dirname(directory), { mode: 0o700 });
  evidence.prepareGateInvocation(directory, { phase: 'root-tests', repoRoot, tree, planPath: null });
  const handle = evidence.startGateInvocation(directory, {
    repoRoot, projectRoot: repoRoot, tree, planPath: null, files: rows.map((row) => row.file),
  });
  const receiptPath = path.join(root, 'receipt.json');
  writeTestResultAtomic(createTestResult({
    tree, artifactDigest: 'b'.repeat(64), lane: 'example-lane',
    phases: [], tests: rows, skips: [], flaky: [], quarantined: [], resources: { leases: [] },
    startedAt: '2026-11-14T00:00:00.000Z', finishedAt: '2026-11-14T00:00:01.000Z',
    verdict: 'PASS', planPath: null,
  }), receiptPath);
  evidence.completeGateInvocation(handle, { receiptPath });
  return { root, repoRoot, tree, directory };
}

// Run the writer exactly as the gate does -- `node -e <program>` with the script's own argument
// order -- and return the record it printed plus the sidecar path it was handed.
function runSelectionWriter({ world, mode, planPath, sidecarPath, modulePath, invocationDirs = [world.directory] }) {
  const dir = path.join(world.root, `gate-tmp-${mode}`);
  fs.mkdirSync(dir, { recursive: true });
  const argv = [
    dir, 'PASS', mode, '', '', '', 'ctm-unit\n', '0\n', '1.5\n', 'null', path.join(dir, 'phase-occurrences.tsv'),
    modulePath || require.resolve('../../../../../tools/test-gate-coverage'), world.repoRoot, world.tree, planPath,
    '1', planPath ? '1' : '0', sidecarPath, ...invocationDirs,
  ];
  const result = spawnSync(process.execPath, ['-e', selectionWriterProgram(), ...argv], { encoding: 'utf8' });
  assert.equal(result.status, 0, `the selection writer exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('the cache-decision map and the miss-identity sidecar exist on a narrow run and a broad run', (t) => {
  const rows = [
    { file: 'tests/cache-hit.test.js', verdict: 'PASS', cacheDecision: 'hit', digest: 'a'.repeat(64), attempts: [{ verdict: 'PASS' }] },
    { file: 'tests/cache-no-entry.test.js', verdict: 'PASS', cacheDecision: 'no-entry', digest: 'b'.repeat(64), attempts: [{ verdict: 'PASS' }] },
    { file: 'plugins/cache-bundle.test.js', verdict: 'PASS', cacheDecision: 'bundle', attempts: [{ verdict: 'PASS' }] },
  ];
  const world = writerEvidenceWorld(t, rows);

  // NARROW: no plan at all -- the shape a `--fast`/doc-lint run produces.
  const narrowSidecarPath = path.join(world.root, 'narrow.selection.cache-misses.json');
  const narrow = runSelectionWriter({ world, mode: 'narrow', planPath: '', sidecarPath: narrowSidecarPath });
  assert.equal(narrow.mode, 'narrow');
  assert.equal(narrow.files.evidence, 'validated');
  assert.deepEqual(narrow.files.cacheDecisions, { hit: 1, 'no-entry': 1, bundle: 1 },
    'the narrow run carries the walk\'s own cache-decision map');
  const narrowSidecar = JSON.parse(fs.readFileSync(narrowSidecarPath, 'utf8'));
  assert.equal(narrowSidecar.contract, 1);
  assert.equal(narrowSidecar.at, narrow.at, 'the sidecar shares the record write time (the reader trusts it on `at`)');
  assert.equal(narrowSidecar.error, null);
  // One row per non-hit file, each carrying its repo-root-relative identity (whose FIRST path
  // segment is the owning root, its reason, and its digest when it has one.
  assert.deepEqual(narrowSidecar.rows, [
    ['plugins/cache-bundle.test.js', 'bundle', null],
    ['tests/cache-no-entry.test.js', 'no-entry', 'b'.repeat(64)],
  ]);
  assert.equal(narrowSidecar.truncated, false);
  assert.equal(narrowSidecar.rowsDropped, 0);

  // BROAD: the run HAD a plan and its evidence walk cannot be made (a whole-tree run whose
  // receipts are gone). The map must still be present -- an explicitly EMPTY object, never null --
  // and the sidecar must still be written, with the reason recorded.
  const planPath = path.join(world.root, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ plannerMs: 12, phaseObligations: [] }));
  const broadSidecarPath = path.join(world.root, 'broad.selection.cache-misses.json');
  const broad = runSelectionWriter({
    world, mode: 'broad', planPath, sidecarPath: broadSidecarPath,
    invocationDirs: [path.join(world.root, 'no-such-invocation')],
  });
  assert.equal(broad.mode, 'broad');
  assert.equal(broad.files.evidence, 'unavailable');
  assert.deepEqual(broad.files.cacheDecisions, {},
    'a run that had a plan never reports a null cache-decision map');
  const broadSidecar = JSON.parse(fs.readFileSync(broadSidecarPath, 'utf8'));
  assert.equal(broadSidecar.contract, 1);
  assert.equal(broadSidecar.at, broad.at);
  assert.deepEqual(broadSidecar.rows, [], 'an unavailable walk claims no miss identity');
  assert.equal(typeof broadSidecar.error, 'string');
  assert.ok(broadSidecar.error.length > 0, 'the unavailability is named, not silent');
  assert.equal(broadSidecar.truncated, false);
  assert.equal(broadSidecar.rowsDropped, 0);
});

test('the sidecar is bounded, and an overflow is recorded rather than silently dropped', (t) => {
  const world = writerEvidenceWorld(t, [{ file: 'tests/cache-plain.test.js', verdict: 'PASS', cacheDecision: 'disabled', attempts: [{ verdict: 'PASS' }] }]);
  // A producer that reports MORE non-hit rows than any ordinary run has: the cap is a property of
  // the WRITER, so the fixture stands in for the walk rather than for the code under test.
  const produced = 40001;
  const modulePath = path.join(world.root, 'stub-coverage.js');
  fs.writeFileSync(modulePath, [
    "'use strict';",
    `const PRODUCED = ${produced};`,
    "exports.collectGateFileAccounting = () => ({ contract: 2, unit: 'logical-file', required: null,",
    "  covered: PRODUCED, missing: null, byVerdict: { PASS: PRODUCED }, cacheDecisions: { disabled: PRODUCED },",
    "  evidence: 'validated' });",
    "exports.collectGateCacheMissRows = () => ({ rows: Array.from({ length: PRODUCED },",
    "  (_, index) => [`tests/overflow-${String(index).padStart(5, '0')}.test.js`, 'disabled', null]) });",
    '',
  ].join('\n'));

  const sidecarPath = path.join(world.root, 'overflow.selection.cache-misses.json');
  const record = runSelectionWriter({ world, mode: 'narrow', planPath: '', sidecarPath, modulePath, invocationDirs: [] });
  assert.equal(record.files.cacheDecisions.disabled, produced);

  // Parseable, bounded, and honest about what it left out -- never a shorter array with no marker.
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
  assert.ok(Number.isSafeInteger(sidecar.rowsLimit) && sidecar.rowsLimit > 1000,
    `the cap must be a stated bound: ${sidecar.rowsLimit}`);
  assert.equal(sidecar.truncated, true);
  assert.equal(sidecar.rows.length, sidecar.rowsLimit);
  assert.equal(sidecar.rowsDropped, produced - sidecar.rows.length);
  assert.deepEqual(sidecar.rows[0], ['tests/overflow-00000.test.js', 'disabled', null],
    'the rows that are kept are the walk\'s own rows, in its own order');
});