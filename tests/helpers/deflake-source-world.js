'use strict';
// Shared owned deflake worlds, partitioned out of tests-integration/deflake-source-integrity.test.js
// (the 300 s integration budget allows 75 s per file). Every function below is the
// EXISTING production-verb helper, moved verbatim: no production byte, timer budget, baseline or
// quarantine entry changes and no fault under test is simulated. Only helpers with more than one
// consuming suite live here; a single-consumer helper stays suite-private in the file that uses it,
// so nothing here is a shared dependency of exactly one caller. The module declares no
// @test-inputs of its own: the paths it hands the frozen fixtures are resolved from a fixture root
// at run time and are never read as text here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { binDirName } = require('../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { sh, gitEnvFor, makeDeflakeFixture, PASSING_DEFLAKE_RUNNER, deflakeCampaignRoot, CTM_DIR } = require('./deflake-fixture');

const ROOT_TEST_REL = 'tests/sample.test.js';
// prepare takes the OWNER pid as its 6th argument -- the campaign shell ($$) when
// tools/deflake.sh calls it. These direct helper calls own their own snapshots, so the test
// process is the owner, and its own live start time is what the lock reason carries.
const OWNER_PID = String(process.pid);

// The repo root is deflake's third project, and its runner is the gate's root-tier shape
// (tools/test-gate.sh's `root-selected` lane): tools/with-test-slots.js wrapping a bare
// `node --test`. Root-tier fixtures therefore stand a stub in for that wrapper -- exactly
// the convention PASSING_DEFLAKE_RUNNER already uses for a project runner -- which records
// the command it was handed and then runs it unchanged, so the exit status and the output
// in the run log are the real `node --test` ones.
const ROOT_WRAPPER_STUB = `
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const argv = process.argv.slice(2);
  fs.writeFileSync(process.env.DEFLAKE_ROOT_COMMAND, JSON.stringify({ argv, cwd: process.cwd() }));
  if (process.env.DEFLAKE_ROOT_STUB_EXIT) process.exit(Number(process.env.DEFLAKE_ROOT_STUB_EXIT));
  const separator = argv.indexOf('--');
  if (separator === -1) process.exit(2);
  const command = argv[separator + 1];
  const env = { ...process.env };
 // tools/with-test-slots.js strips NODE_TEST_CONTEXT from its child for the same reason:
 // a nested node --test skips every file and exits 0 with no report at all.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(command, argv.slice(separator + 2), { stdio: 'inherit', env });
  process.exit(result.status === null ? 1 : result.status);
`;

function makeRootTierFixture(t, testSource) {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  fs.writeFileSync(path.join(fixture.root, REPO_BIN_DIR, 'with-test-slots.js'), ROOT_WRAPPER_STUB);
  const testFile = path.join(fixture.root, ROOT_TEST_REL);
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(testFile, testSource);
  fixture.args = [path.join(fixture.scripts, 'deflake.sh'), ROOT_TEST_REL, '1'];
  return fixture;
}

// ---------------------------------------------------------------------------
// The frozen source owner's own production verb
//
// (`verify-node-attempt <recordPath> <resultPath>`), exercised through a REAL
// prepare + attempt in a private owned world -- the same helper path tools/deflake.sh
// runs, never a rewritten copy of the predicate. Nothing here fabricates a native
// close or deletes a live registry: the attempt is the owned synthetic producer, and
// every refusal is asserted on the verb's own fixed content-free category.
// ---------------------------------------------------------------------------

// A real attempt: the frozen helper prepares the snapshot, runs the fixture's own
// runner under the same environment tools/deflake.sh sets, and publishes the record.
// The project defaults to the CTM project's directory as the layout table spells it -- the
// fixture's own directory, never a literal.
function runOwnedStrictAttempt(t, project = CTM_DIR) {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  fs.mkdirSync(path.join(fixture.root, project, 'tests', '.deflake'), { recursive: true });
  const recordPath = sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, project, 'tests/sample.test.js', 'sample', fixture.stamp, OWNER_PID], fixture.root, fixture.env).trim();
  const prepared = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const frozen = path.join(prepared.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  const runLog = path.join(fixture.tmpRoot, 'owned-attempt.log');
  const runResult = path.join(fixture.tmpRoot, 'owned-attempt.json');
  const quarantine = path.join(fixture.tmpRoot, 'owned-strict-quarantine.json');
  fs.writeFileSync(quarantine, '{"entries":[]}\n');
  sh('node', [frozen, 'attempt', recordPath, runLog, runResult, quarantine, 'node', 'bin/run-test-suite.js', 'tests/sample.test.js', '--no-cache'], fixture.root, {
    ...fixture.env,
    CTM_TEST_RERUN_FAILED_ONCE: '0', MEMDA_TEST_FILE_ATTEMPTS: '1',
    CTM_TEST_QUARANTINE_PATH: quarantine, MEMDA_TEST_QUARANTINE_PATH: quarantine,
    CTM_TEST_RESULT_PATH: runResult, MEMDA_TEST_RESULT_PATH: runResult,
  });
 // Read the record back AFTER the attempt: its evidence/terminal/closure facts are
 // published by that call, and the verb (like the shell) is handed that live record.
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  return { fixture, record, recordPath, frozen, runLog, runResult, quarantine };
}

// `env` is merged over the fixture's own child environment, so a caller can append to the
// inherited NODE_OPTIONS guard chain for THIS child only (never the host or the test process).
function runFrozenVerb(fixture, args, env = {}) {
  try {
    return { status: 0, out: sh('node', args, fixture.root, { ...fixture.env, ...env }) };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

// One real completed campaign through the frozen owner: the shared owned synthetic
// attempt, one capture, one seal, then the EXISTING cleanup. Every byte compared later is
// read from the live world HERE, before the archive is inspected.
function runOwnedCapturedCampaign(t) {
  const world = runOwnedStrictAttempt(t);
  const { fixture, record, recordPath, frozen, runResult } = world;
  const receiptBytes = fs.readFileSync(runResult);
  const liveAttempt = JSON.parse(receiptBytes.toString('utf8')).tests[0].attempts[0];
  const rawOutputBytes = fs.readFileSync(liveAttempt.outputPath);
 // The executed selected source, read while the frozen checkout is still materialized.
 // cleanup below REMOVES that checkout, so this control is the only legitimate comparison
 // target: no assertion may reopen the removed source path.
  const selectedSourceBytes = fs.readFileSync(path.resolve(record.snapshotRoot, record.selectedFile));

  const capture = runFrozenVerb(fixture, [frozen, 'capture-node-attempt', recordPath, runResult]);
  assert.equal(capture.status, 0, `capture-node-attempt must accept a real strict attempt: ${capture.out}`);
  const capturedRecord = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const seal = runFrozenVerb(fixture, [frozen, 'seal-node-campaign', recordPath, '1']);
  assert.equal(seal.status, 0, `seal-node-campaign must accept the one contiguous capture: ${seal.out}`);
  const sealedRecord = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const cleaned = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath]);
  assert.equal(cleaned.status, 0, `cleanup must complete a sealed campaign: ${cleaned.out}`);
  return {
    ...world,
    receiptBytes,
    rawOutputBytes,
    selectedSourceBytes,
    liveAttempt,
    capturedRecord,
    sealedRecord,
    completedRecord: JSON.parse(fs.readFileSync(recordPath, 'utf8')),
    capture: JSON.parse(capture.out.trim()),
    seal: JSON.parse(seal.out.trim()),
  };
}

// The same real attempt and real capture, but stopped BEFORE the seal: the archive-seam
// cases below need a campaign that is captured and not yet sealed, so they can drive the
// publication primitive with an injected filesystem and then prove the real publication
// still works. No cleanup is performed either, so the source tree stays materialized.
function runOwnedCapturedWorld(t) {
  const world = runOwnedStrictAttempt(t);
  const captured = runFrozenVerb(world.fixture, [world.frozen, 'capture-node-attempt', world.recordPath, world.runResult]);
  assert.equal(captured.status, 0, `capture-node-attempt must accept a real strict attempt: ${captured.out}`);
  return { ...world, record: JSON.parse(fs.readFileSync(world.recordPath, 'utf8')), capture: JSON.parse(captured.out.trim()) };
}

// ---------------------------------------------------------------------------
// Source-pin custody: the half of the pin contract whose cases now span the
// integrity and snapshot-lifecycle suites. Moved verbatim; the full contract is documented
// in both suites' own banners.
// ---------------------------------------------------------------------------
const SOURCE_PIN_REF_PREFIX = 'refs/ctm-memda/deflake/';
// The two fixed, content-free categories the new refusals report: a pin that cannot be
// verified retains the source, and an occupied name refuses the seal.
const SOURCE_PIN_UNVERIFIED = 'campaign source retention unverified';

function sourcePinRef(record) {
  return `${SOURCE_PIN_REF_PREFIX}${record.runId}`;
}

// One fixture ref's OWN identity, read WITHOUT dereferencing: `{ oid, symref }` with
// `symref` non-null exactly for a symbolic ref, or `null` when the ref does not exist.
// `for-each-ref` reports a symbolic ref's target in its third field, but it OMITS a symbolic
// ref whose target does not resolve -- a dangling symref has no object to show, yet the name is
// still occupied -- and a self-referential symref is the same shape one level deeper, which the
// listing may refuse outright rather than report. A name that cannot be RESOLVED is still an
// occupied name, so an unusable listing is simply not an answer here: both cases are read from
// the ref itself, whose own identity is exactly "a symbolic ref to <target>" (never an object ID).
function sourcePinIdentity(fixture, ref) {
  let rows = [];
  try {
    rows = sh('git', ['for-each-ref', '--format=%(objectname)|%(symref)', ref], fixture.root, gitEnvFor(fixture.root))
      .split('\n').filter(Boolean);
  } catch {
    rows = [];
  }
  if (rows.length) {
    const [oid, symref] = rows[0].split('|');
    return { oid, symref: symref || null };
  }
  try {
    return { oid: null, symref: sh('git', ['symbolic-ref', '--no-recurse', '-q', ref], fixture.root, gitEnvFor(fixture.root)).trim() };
  } catch {
    return null;
  }
}

// The LOOSE ref leaf of this fixture repository: "never overwritten or adopted" is
// asserted on the bytes themselves, not only through a resolved OID.
function sourcePinLeaf(record) {
  return path.join(record.commonGitDir, 'refs', 'ctm-memda', 'deflake', record.runId);
}

function sealCapturedWorld(world) {
  const seal = runFrozenVerb(world.fixture, [world.frozen, 'seal-node-campaign', world.recordPath, '1']);
  return { seal, record: JSON.parse(fs.readFileSync(world.recordPath, 'utf8')) };
}

// The exact pin the seal must publish, asserted against the live ref as well as the record.
function assertSealedSourcePin(world, label) {
  const record = JSON.parse(fs.readFileSync(world.recordPath, 'utf8'));
  const ref = sourcePinRef(record);
  assert.deepEqual(record.historySourcePin, { kind: 'local-git-ref', ref, commit: record.snapshotCommit, tree: record.sourceTree },
    `${label}: the record carries the exact local-git-ref source pin`);
  assert.equal(record.historySeal.root, deflakeCampaignRoot(world.fixture, record.runId), `${label}: the pin rides the same record write as the existing seal`);
  assert.deepEqual(sourcePinIdentity(world.fixture, ref), { oid: record.snapshotCommit, symref: null },
    `${label}: the pin is a DIRECT ref at the captured snapshot commit`);
  assert.equal(sh('git', ['rev-parse', `${ref}^{tree}`], world.fixture.root, gitEnvFor(world.fixture.root)).trim(), record.sourceTree,
    `${label}: the pin commits exactly the captured source tree`);
  const leaf = sourcePinLeaf(record);
  assert.equal(fs.existsSync(leaf), true, `${label}: the pin is a loose ref leaf in the record's own common Git dir`);
  assert.equal(fs.readFileSync(leaf, 'utf8').trim(), record.snapshotCommit, `${label}: the leaf is a direct OID, never a symbolic target`);
  return record;
}


module.exports = {
  ROOT_TEST_REL,
  OWNER_PID,
  makeRootTierFixture,
  runOwnedStrictAttempt,
  runFrozenVerb,
  runOwnedCapturedCampaign,
  runOwnedCapturedWorld,
  SOURCE_PIN_REF_PREFIX,
  SOURCE_PIN_UNVERIFIED,
  sourcePinRef,
  sourcePinIdentity,
  sourcePinLeaf,
  sealCapturedWorld,
  assertSealedSourcePin,
};
