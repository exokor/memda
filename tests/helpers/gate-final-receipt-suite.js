'use strict';

// Prerequisite: the FINAL GATE
// RECORD's refusal and honesty surface, driven through the REAL gate inside
// tests/helpers/gate-native-counter-fixture.js's private Git world and through the helper's own
// module API on the evidence that run produced.
//
// What is proved here, behaviourally rather than by matching production source text:
// * the render wrapper (CTM_RENDER_RUN_ID / CTM_RENDER_OUTPUT_DIR) really is part of the
// EXECUTED bytes -- proved by a stub render phase that records the two variables it was
// handed -- AND part of the resolved construction digest: the record only reads PASS when
// resolved == executed for that phase, which can only hold if phase_cmd hashed the wrapper.
// * a terminal HOST FAULT cannot produce PASS, and a native phase FAIL is preserved as FAIL.
// * the identity boundaries (stale target, uncommitted tracked mutation, missing/absent
// coverage, an existing destination, a symlinked or tampered record) all refuse with a typed
// error, and a provenance gap is INCONCLUSIVE rather than PASS.
//
// What is NOT proved, by construction: this is not a certificate and never claims one. The
// render phases are non-node stubs, so the browser obligation is only ever the smoke row the run
// itself recorded; policy, toolchain, platform and lint obligations beyond what the run recorded
// stay open. A green run here is not publication approval.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const finalReceipt = require('../../tools/test-gate-final-receipt');
const { binScript } = require('../../packages/shared/repo-root');
const { makeGateNativeCounterFixture } = require('./gate-native-counter-fixture');

const FINAL_PREFIX = '[test-gate] final receipt: ';
// The helper CLI, resolved through the shared bin-dir PROBE (`tools/` here, `tools/` in the OSS
// export) rather than a spelled layout segment, so the spawned path exists in both trees.
const RECEIPT_MODULE = binScript('test-gate-final-receipt.js', __dirname, { root: path.resolve(__dirname, '..', '..') });
const PROBE_FILE = 'render-probe.txt';
// A stub render phase that records the wrapper it was handed (outside the Git tree, so it can
// never make the candidate dirty) and still prints the fixture's own marker.
const RENDER_PROBE_COMMAND = [
  "printf '%s|%s\\n' \"$CTM_RENDER_RUN_ID\" \"$CTM_RENDER_OUTPUT_DIR\" > \"$TMPDIR/render-probe.txt\"",
  "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-render-smoke'",
].join(' && ');
// A terminal host fault: the phase succeeds, but it records the degraded-FSEvents precondition
// record the gate's own report_host_preconditions reads before the verdict.
const HOST_FAULT_COMMAND = [
  "mkdir -p \"$CTM_HOST_PRECONDITION_DIR\"",
  "printf '%s\\n' '{\"file\":\"tests/fixture.test.js\",\"test\":\"fixture host fault\"}' > \"$CTM_HOST_PRECONDITION_DIR/doc-lint.json\"",
  "printf '%s\\n' 'FIXTURE_NON_NODE:doc-lint'",
].join(' && ');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const baselineArgs = (world) => ['--full', '--no-cache', '--certification-baseline', '--evidence-root', world.evidenceRoot];

function assertJoined(result, label) {
  assert.equal(result.errorCode, null, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: signal`);
  assert.ok(Number.isSafeInteger(result.status), `${label}: numeric exit status`);
  assert.equal(result.joined, true, `${label}: joined child close`);
}

function finalPathFrom(result, label) {
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(FINAL_PREFIX));
  assert.equal(lines.length, 1, `${label}: exactly one anchored final receipt line (stderr tail: ${result.stderr.slice(-1200)})`);
  const finalPath = lines[0].slice(FINAL_PREFIX.length);
  assert.ok(path.isAbsolute(finalPath), `${label}: the record path is absolute`);
  assert.equal(path.basename(finalPath), 'final.json');
  return finalPath;
}

// A typed refusal, never an untyped crash: the code is the contract a caller switches on.
function refusalCode(fn, code, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof finalReceipt.FinalReceiptError, `${label}: typed refusal (got ${error && error.constructor && error.constructor.name})`);
    assert.equal(error.code, code, `${label}: refusal code (${error.message})`);
    return true;
  }, label);
}

// The publish inputs of a COMPLETED run, reconstructed from the evidence the run itself left:
// the coverage report names the invocation directories, and the record names the plan, the
// commit and the run. Nothing here is a guess about a path the gate did not write.
function inputsFromRun(world, result, label) {
  const finalPath = finalPathFrom(result, label);
  const record = finalReceipt.readFinalReceipt(finalPath);
  const report = JSON.parse(fs.readFileSync(record.coveragePath, 'utf8'));
  const scratch = makeScratch('final-receipt-scratch-');
  const phaseSummaryPath = path.join(scratch, 'phase-summary.json');
  const occurrencesPath = path.join(scratch, 'phase-occurrences.tsv');
  const writeScratch = (phases) => {
    fs.writeFileSync(phaseSummaryPath, JSON.stringify({
      phases: phases.map((phase) => ({ name: phase.name, status: phase.status, seconds: phase.seconds })),
      invocationDirs: report.invocationDirs,
    }));
    fs.writeFileSync(occurrencesPath, phases.flatMap((phase) => phase.occurrences.map((row) => [
      phase.name, row.verdict, row.seconds === null ? 'null' : String(row.seconds),
      row.resolvedCommandSha256 || 'null', row.defaultCommandSha256 || 'null',
      row.executedCommandSha256 || 'null', row.overridden === null ? 'null' : String(row.overridden),
    ].join('\t'))).join('\n').concat('\n'));
  };
  writeScratch(record.phases);
  const options = {
    repoRoot: world.repoRoot,
    sourceRoot: world.repoRoot,
    expectedOid: record.oid,
    planPath: record.planPath,
    coveragePath: record.coveragePath,
    occurrencesPath,
    phaseSummaryPath,
    invocationDirs: report.invocationDirs,
    overallStatus: 0,
    outputDir: path.dirname(record.coveragePath),
    runId: record.runId,
  };
  return { finalPath, record, report, options, writeScratch };
}

function runCliCapture(argv) {
  const out = { value: '' };
  const err = { value: '' };
  const sink = (into) => ({ write: (text) => { into.value += text; return true; } });
  const code = finalReceipt.runCli(argv, { stdout: sink(out), stderr: sink(err) });
  return { code, stdout: out.value, stderr: err.value };
}

function cliPublishArgs(options) {
  const args = ['publish',
    '--repo-root', options.repoRoot, '--source-root', options.sourceRoot,
    '--expected-oid', options.expectedOid, '--plan', options.planPath,
    '--coverage', options.coveragePath, '--occurrences', options.occurrencesPath,
    '--phase-summary', options.phaseSummaryPath, '--output-dir', options.outputDir,
    '--run-id', options.runId, '--overall-status', String(options.overallStatus)];
  for (const dir of options.invocationDirs) args.push('--invocation-dir', dir);
  return args;
}

// Every scratch record dir this suite allocates: `writeRehashed` is called
// a dozen times per case and the host TMPDIR has no sweep, so the suite registers each dir and removes
// them all from the file-level `test.after` hook below.
const SCRATCH_DIRS = [];

function makeScratch(prefix, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  SCRATCH_DIRS.push(dir);
  if (mode) fs.chmodSync(dir, mode);
  return dir;
}

// A REHASHED malformed record: mutate the parsed record and recompute its canonical digest the
// same way the writer does, so the file is self-consistent. A self-consistent digest must not be
// enough -- the record's own rows have to prove the verdict it claims.
function writeRehashed(sourcePath, mutate) {
  const dir = makeScratch('final-receipt-rehash-', 0o700);
  const record = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  mutate(record);
  record.digest = finalReceipt.recordDigest(record);
  const file = path.join(dir, 'final.json');
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return file;
}

function registerFinalReceiptCases(test) {
 // The suite's own scratch dirs go with the file that registers it (this runs at the entry file's
 // top level, so the hook lands on that file's root test).
  test.after(() => {
    for (const dir of SCRATCH_DIRS) fs.rmSync(dir, { recursive: true, force: true });
  });
  test('gate final receipt: identity, producer provenance and the render wrapper are re-derived, and the record outlives the checkout', async (t) => {
    const world = makeGateNativeCounterFixture(t, {
      planMode: true, certificationBaseline: true,
      extraPhaseCommands: { 'ctm-render-smoke': RENDER_PROBE_COMMAND },
    });
    const result = await world.runGate('final-receipt-identity', baselineArgs(world));
    assertJoined(result, 'final receipt identity');
    assert.equal(result.status, 0, `final receipt identity: ${result.stderr.slice(-2000)}\n${result.stdout.slice(-2000)}`);
    assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);

    const { finalPath, record } = inputsFromRun(world, result, 'final receipt identity');
 // The record is inside the run's own node-evidence directory, under the explicit root.
    const evidenceDir = path.dirname(finalPath);
    assert.match(path.basename(evidenceDir), /^node-evidence\./);
    assert.equal(path.dirname(evidenceDir), world.evidenceRoot);

 // Identity: the actual checked-out commit and tree, never a caller claim.
    assert.equal(record.oid, world.headOid);
    assert.equal(record.tree, world.tree);
    assert.equal(record.mode, 'baseline');
    assert.equal(record.verdict, 'PASS');
 // The plan and coverage digests are of the real bytes on disk.
    assert.equal(record.planDigest, sha256(fs.readFileSync(record.planPath)));
    assert.equal(record.coverageDigest, sha256(fs.readFileSync(record.coveragePath)));
 // Producer facts come from the running process and the ACTUAL source bytes.
    assert.equal(record.producer.nodeVersion, process.version);
    assert.equal(record.producer.platform, process.platform);
    assert.equal(record.producer.arch, process.arch);
    assert.equal(record.producer.gateSha256, sha256(fs.readFileSync(path.join(world.binDir, 'test-gate.sh'))));
    assert.equal(record.producer.summarySha256, sha256(fs.readFileSync(path.join(world.binDir, 'lib-test-gate-summary.sh'))));
    assert.equal(record.producer.plannerSha256, sha256(fs.readFileSync(path.join(world.binDir, 'test-plan.js'))));

 // The render wrapper really was part of the EXECUTED bytes: the stub recorded what it was
 // handed. And resolved == executed for that phase, which only holds if the construction
 // digest covered the same wrapper bytes -- so the metadata carries it too.
    const probe = fs.readFileSync(path.join(world.tempRoot, PROBE_FILE), 'utf8').trim();
    const [runId, outputDir] = probe.split('|');
    assert.match(runId, /^gate-\d+-ctm-render-smoke$/, 'the wrapper exports a gate-owned run id');
    assert.ok(path.isAbsolute(outputDir) && path.basename(outputDir).startsWith('ctm-render-ctm-render-smoke.'), `the wrapper exports an external artifact dir (${outputDir})`);
    const smoke = record.phases.find((phase) => phase.name === 'ctm-render-smoke');
    assert.ok(smoke, 'the smoke render phase is in the record');
    assert.equal(smoke.status, 0);
    assert.equal(smoke.occurrences.length, 1, 'exactly one occurrence per construction');
    assert.equal(smoke.occurrences[0].overridden, true, 'the fixture stub is recorded as an override, never as a certification proof');
    assert.equal(smoke.occurrences[0].resolvedCommandSha256, smoke.occurrences[0].executedCommandSha256);
    assert.match(smoke.occurrences[0].executedCommandSha256, /^[0-9a-f]{64}$/);
 // ... and every other phase row is recorded with its own three digests.
    for (const phase of record.phases) {
      if (phase.status !== 0) continue;
      assert.ok(phase.occurrences.length >= 1, `${phase.name}: a PASS row has at least one occurrence`);
      for (const row of phase.occurrences) {
        assert.equal(typeof row.overridden, 'boolean', `${phase.name}: the override is recorded explicitly`);
        assert.equal(row.resolvedCommandSha256, row.executedCommandSha256, `${phase.name}: resolved == executed`);
      }
    }
 // An unoverridden phase proves default == resolved as well; the fixture's own node lanes
 // are the ones that are neither stubbed nor overridden.
    const ctmFull = record.phases.find((phase) => phase.name === 'ctm-full');
    assert.ok(ctmFull && ctmFull.status === 0, 'ctm-full is part of the record');
    assert.equal(ctmFull.occurrences[0].overridden, false);
    assert.equal(ctmFull.occurrences[0].defaultCommandSha256, ctmFull.occurrences[0].resolvedCommandSha256);

 // The reader validates the canonical digest and the caller's own expectation.
    assert.equal(finalReceipt.readFinalReceipt(finalPath, record.digest).digest, record.digest);
    refusalCode(() => finalReceipt.readFinalReceipt(finalPath, 'f'.repeat(64)), 'receipt-expected-digest-mismatch', 'wrong expected digest');
 // Two DISTINCT digests: the file-byte hash (what verifyPublishedBytes returns) and the
 // canonical record digest (sorted-key JSON excluding `digest`). They are different values,
 // and the reader is the one that validates the canonical one.
    const fileDigest = sha256(fs.readFileSync(finalPath));
    assert.notEqual(fileDigest, record.digest, 'file-byte digest and canonical record digest are different values');
    assert.equal(finalReceipt.readFinalReceipt(finalPath, record.digest).digest, record.digest);
 // A REHASHED record whose rows contradict its verdict is refused even though its digest is
 // self-consistent: a PASS claim needs PASS rows and proven provenance.
    const proven = record.phases.find((phase) => phase.status === 0 && phase.occurrences.length > 0);
    assert.ok(proven, 'the run recorded at least one proven status-0 phase');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => { r.phases[0].status = 1; })),
      'record-verdict-inconsistent', 'rehashed FAIL phase under a PASS verdict');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.phases.find((phase) => phase.status === 0).occurrences = [];
    })), 'record-verdict-inconsistent', 'rehashed missing provenance under a PASS verdict');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => { r.coverage.missingFiles = 3; })),
      'record-verdict-inconsistent', 'rehashed missing coverage under a PASS verdict');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => { r.phases = []; })),
      'record-phases-empty', 'rehashed empty phase list');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => { r.producer.gateSha256 = 'deadbeef'; })),
      'record-producer-hash', 'rehashed short producer hash');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.phases.find((phase) => phase.status === 0).occurrences[0].verdict = 'probably';
    })), 'record-occurrence-verdict', 'rehashed unknown occurrence verdict');
 // A FAIL occurrence under a status-0 phase is a failure, not a pass with a blemish.
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.phases.find((phase) => phase.status === 0).occurrences[0].verdict = 'FAIL';
    })), 'record-verdict-inconsistent', 'rehashed FAIL occurrence under a status-0 PASS phase');
 // UNKNOWN/INCONCLUSIVE occurrences reach no verdict, so they cannot support a PASS either.
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.phases.find((phase) => phase.status === 0).occurrences[0].verdict = 'UNKNOWN';
    })), 'record-verdict-inconsistent', 'rehashed UNKNOWN occurrence under a PASS verdict');
 // Coverage count coherence: the counts must agree with the accounting walk that produced
 // them, and a run cannot cover fewer files than its own obligation set.
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.coverage.coveredFiles = r.coverage.requiredFiles + 5;
    })), 'record-verdict-inconsistent', 'rehashed covered count that disagrees with its accounting');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.coverage.coveredFiles = Math.max(0, r.coverage.requiredFiles - 1);
      r.coverage.accounting.covered = r.coverage.coveredFiles;
    })), 'record-verdict-inconsistent', 'rehashed covered count below the obligation set');
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.coverage.accounting.byVerdict = null;
    })), 'record-verdict-inconsistent', 'rehashed PASS with unknown per-verdict counts');
 // An occurrence FAIL outranks the phase row: a claimed INCONCLUSIVE over a FAIL occurrence is
 // still a downgrade, however the row itself reads.
    refusalCode(() => finalReceipt.readFinalReceipt(writeRehashed(finalPath, (r) => {
      r.verdict = 'INCONCLUSIVE';
      const phase = r.phases.find((row) => row.occurrences.length > 0);
      phase.status = 3;
      phase.occurrences[0].verdict = 'FAIL';
    })), 'record-verdict-inconsistent', 'rehashed status-3 phase with a FAIL occurrence under an INCONCLUSIVE verdict');
 // Positive control: an UNKNOWN stays readable as unknown. The same record marked
 // INCONCLUSIVE with null counts and an unavailable accounting walk is honest, not malformed.
    const unknownPath = writeRehashed(finalPath, (r) => {
      r.verdict = 'INCONCLUSIVE';
      r.coverage = {
        requiredFiles: null, coveredFiles: null, missingFiles: null,
        accounting: { ...r.coverage.accounting, required: null, covered: null, missing: null, byVerdict: null, cacheDecisions: null, evidence: 'unavailable' },
      };
    });
    const unknown = finalReceipt.readFinalReceipt(unknownPath, undefined);
    assert.equal(unknown.verdict, 'INCONCLUSIVE');
    assert.equal(unknown.coverage.requiredFiles, null);
    assert.equal(unknown.coverage.accounting.evidence, 'unavailable');
 // A symlinked record and a tampered copy are both refused.
    const linkPath = path.join(evidenceDir, 'final-link.json');
    fs.symlinkSync(finalPath, linkPath);
    refusalCode(() => finalReceipt.readFinalReceipt(linkPath), 'receipt-not-a-file', 'symlinked record');
    const tamperedDir = makeScratch('final-receipt-tamper-', 0o700);
    const tamperedPath = path.join(tamperedDir, 'final.json');
    const tampered = JSON.parse(fs.readFileSync(finalPath, 'utf8'));
    tampered.runId = `${tampered.runId}-tampered`;
    fs.writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`, { mode: 0o600 });
    refusalCode(() => finalReceipt.readFinalReceipt(tamperedPath), 'receipt-digest', 'tampered record');
 // Read AFTER the checkout is gone: the record never needs the tree it describes.
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
    assert.equal(fs.existsSync(world.repoRoot), false, 'the checkout is really gone');
    assert.deepEqual(finalReceipt.readFinalReceipt(finalPath, record.digest).phases, record.phases);
    world.cleanupSafe = true;
  });

  test('gate final receipt: a terminal host fault cannot produce PASS, and a native phase failure stays a failure', async (t) => {
    const faulted = makeGateNativeCounterFixture(t, {
      planMode: true, certificationBaseline: true,
      extraPhaseCommands: { 'doc-lint': HOST_FAULT_COMMAND },
    });
    const hostFault = await faulted.runGate('final-receipt-host-fault', baselineArgs(faulted));
    assertJoined(hostFault, 'terminal host fault');
    assert.equal(hostFault.status, 3, `a host fault is INCONCLUSIVE: ${hostFault.stdout.slice(-1200)}`);
    assert.match(hostFault.stdout, /\[test-gate\] VERDICT: INCONCLUSIVE/);
    assert.doesNotMatch(hostFault.stdout, /\[test-gate\] VERDICT: PASS/);
    const faultRecord = finalReceipt.readFinalReceipt(finalPathFrom(hostFault, 'terminal host fault'));
    assert.equal(faultRecord.verdict, 'INCONCLUSIVE', 'the record never says PASS for a faulted host');
    assert.equal(faultRecord.oid, faulted.headOid);
    faulted.cleanupSafe = true;

    const failing = makeGateNativeCounterFixture(t, {
      planMode: true, certificationBaseline: true,
      extraPhaseCommands: { 'doc-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:doc-lint' && exit 1" },
    });
    const phaseFail = await failing.runGate('final-receipt-phase-fail', baselineArgs(failing));
    assertJoined(phaseFail, 'native phase failure');
    assert.equal(phaseFail.status, 1, `a native phase failure stays FAIL: ${phaseFail.stdout.slice(-1200)}`);
    assert.match(phaseFail.stdout, /\[test-gate\] VERDICT: FAIL/);
    const failRecord = finalReceipt.readFinalReceipt(finalPathFrom(phaseFail, 'native phase failure'));
    assert.equal(failRecord.verdict, 'FAIL', 'a real failure is never rewritten as PASS or INCONCLUSIVE');
    assert.equal(failRecord.phases.find((phase) => phase.name === 'doc-lint').status, 1);
 // An existing destination is refused even for the run that owns it: publishing twice would
 // mean two records claim one evidence directory.
    const inputs = inputsFromRun(failing, phaseFail, 'native phase failure');
    refusalCode(() => finalReceipt.publishFinalReceipt(inputs.options), 'final-receipt-already-present', 'existing destination');
    failing.cleanupSafe = true;
  });

  test('gate final receipt: stale target, dirty candidate, missing coverage and a provenance gap all fail closed', async (t) => {
    const world = makeGateNativeCounterFixture(t, { planMode: true, certificationBaseline: true });
    const result = await world.runGate('final-receipt-refusals', baselineArgs(world));
    assertJoined(result, 'final receipt refusals');
    assert.equal(result.status, 0, `final receipt refusals: ${result.stderr.slice(-2000)}`);
    const { finalPath, record, options, writeScratch } = inputsFromRun(world, result, 'final receipt refusals');

 // A target that is not the checked-out commit is refused before anything is written.
    refusalCode(() => finalReceipt.publishFinalReceipt({ ...options, expectedOid: 'a'.repeat(40) }), 'candidate-mismatch', 'stale target');
 // Coverage that is not there is not evidence.
    refusalCode(() => finalReceipt.publishFinalReceipt({ ...options, coveragePath: path.join(options.outputDir, 'absent.json') }), 'coverage-unreadable', 'missing coverage');

 // A provenance gap: a PASS phase with no occurrence row cannot be certified, so the record
 // is published as INCONCLUSIVE and the CLI exits 3 even though the run's own status is 0.
    fs.rmSync(finalPath);
    writeScratch(record.phases.map((phase) => (phase.name === 'ctm-render-smoke' ? { ...phase, occurrences: [] } : phase)));
    const cli = runCliCapture(cliPublishArgs(options));
    assert.equal(cli.code, 3, `a record stricter than the run status exits 3 (stderr: ${cli.stderr})`);
    const gapRecord = finalReceipt.readFinalReceipt(finalPath);
    assert.equal(gapRecord.verdict, 'INCONCLUSIVE');
    assert.equal(gapRecord.phases.find((phase) => phase.name === 'ctm-render-smoke').occurrences.length, 0);
 // The same published record is accepted (exit 0) when the caller states the stricter status.
    assert.equal(runCliCapture(['read', '--path', finalPath, '--digest', gapRecord.digest]).code, 0);

 // The ACTUAL CLI, end to end, over the exact argv the gate builds -- including
 // --overall-status, which the gate always passes, and the argument-integrity rules.
    assert.equal(runCliCapture(cliPublishArgs({ ...options, overallStatus: 2 })).code, 3, 'a status outside 0|1|3 is refused');
    assert.equal(runCliCapture([...cliPublishArgs(options), '--overall-status', '0']).code, 3, 'a duplicated flag is refused');
    assert.equal(runCliCapture(['publish']).code, 3, 'a publish with no arguments is refused');
    fs.rmSync(finalPath);
    writeScratch(record.phases);
    const cliPublish = runCliCapture(cliPublishArgs(options));
    assert.equal(cliPublish.code, 0, `a clean record publishes through the CLI (stderr: ${cliPublish.stderr})`);
    assert.equal(cliPublish.stdout.trim(), finalPath);
    const publishedRecord = finalReceipt.readFinalReceipt(finalPath);
    assert.equal(publishedRecord.verdict, 'PASS');
 // The module's own process entry point reads the same bytes back: no in-process-only path.
    const spawned = spawnSync(process.execPath, [RECEIPT_MODULE, 'read', '--path', finalPath, '--digest', publishedRecord.digest], { encoding: 'utf8' });
    assert.equal(spawned.status, 0, `read through the module entry point (stderr: ${spawned.stderr})`);
    assert.equal(JSON.parse(spawned.stdout).digest, publishedRecord.digest);

 // A tracked file mutated AFTER the run makes the candidate unclean: the planner's own
 // assertion is reused, so no record can describe a tree nobody ran -- and the refusal never
 // removes or rewrites the record the run already published.
    fs.appendFileSync(path.join(world.repoRoot, world.files.ctmUnit), '\n// mutated after the run\n');
    refusalCode(() => finalReceipt.publishFinalReceipt(options), 'candidate-unclean', 'post-run tracked mutation');
    assert.equal(fs.existsSync(finalPath), true, 'the refusal never overwrites or removes the run record');
 // The surviving file is the one the CLI published last (the clean PASS record), untouched.
    assert.equal(finalReceipt.readFinalReceipt(finalPath).digest, publishedRecord.digest);
    assert.notEqual(publishedRecord.digest, gapRecord.digest, 'the gap record and the clean record are different records');
    world.cleanupSafe = true;
  });
}

module.exports = { registerFinalReceiptCases, FINAL_PREFIX, RENDER_PROBE_COMMAND, HOST_FAULT_COMMAND };
