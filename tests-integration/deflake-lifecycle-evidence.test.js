'use strict';
// @test-inputs: ../tools/deflake-source-snapshot.js ../tools/deflake-source-pin.js
// Immutable copied-script fixtures, partitioned from the gate routing contracts. The shell-mutation loop moved to tests-integration/deflake-shell-evidence.test.js (TM-4: 75 s per
// integration file); every remaining test name, assertion and fixture is unchanged, and the
// runner it mutates is still the shared SYNTHETIC_DEFLAKE_RUNNER.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { waitFor } = require('../tools/wait-for');
const { processStart } = require('../tools/test-broker-context');
const { extractFunctionSource } = require('../tools/source-slice');
const { sh, gitEnvFor, makeDeflakeFixture, installDeflakeSnapshotFixture, runDeflake, PASSING_DEFLAKE_RUNNER, SYNTHETIC_DEFLAKE_RUNNER, makeMutatingRunner, deflakeCampaignRoot, requireCampaignHistory, listDeflakeArchiveLeaves, CTM_DIR, AGENT_DIR, RUNNER_TO_SCRIPTS } = require('../tests/helpers/deflake-fixture');
const { validateTestResult } = require('../tools/test-result-schema');
const { hasCompleteTapSummary, parseTapRecords } = require('../tools/test-process-launcher');
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFLAKE = binScript('deflake.sh', __dirname, { root: REPO_ROOT });

// Per the no-session-data-in-source rule: every settled campaign also copies its
// final log into the content-addressed LOCAL evidence store
// (`${XDG_STATE_HOME}/ctm-memda/deflake-evidence/logs/<sha256>.log`). That copy is local evidence --
// what makes the printed `deflake sha256:<16hex>` string verifiable -- never a CAMPAIGN ARCHIVE, so
// "this campaign published no archive" measures the archive leaves alone: the evidence store excluded.
const EVIDENCE_STORE_REL = path.join('ctm-memda', 'deflake-evidence');
function archiveLeaves(stateHome) {
  return listDeflakeArchiveLeaves(stateHome).filter((leaf) => !leaf.startsWith(`${EVIDENCE_STORE_REL}${path.sep}`));
}

// The ACTUAL writeRecord body, evaluated in an isolated VM whose only capabilities
// are the sandbox-forwarded bindings the real module resolves for it (its own
// fs/path/crypto imports, plus process/Buffer). No module export, test hook or
// second writer implementation is added anywhere.
const WRITE_RECORD_TEXT = extractFunctionSource(fs.readFileSync(binScript('deflake-source-snapshot.js', __dirname, { root: REPO_ROOT }), 'utf8'), 'writeRecord').text;

function loadActualWriteRecord(operations, randomUUID = () => crypto.randomUUID()) {
  const sandbox = { fs: operations, path, crypto: { randomUUID }, process: { getuid: () => process.getuid() }, Buffer };
  vm.runInNewContext(`${WRITE_RECORD_TEXT}\nthis.writeRecord = writeRecord;`, sandbox);
  return sandbox.writeRecord;
}

function serialized(value) { return Buffer.from(`${JSON.stringify(value, null, 2)}\n`); }

// A SETTLED campaign -- state 'cleaned' -- discards its temporary
// record root, so a test may not read its record afterwards. The durable facts a settled campaign
// leaves behind are the ones it published itself: the `SOURCE:` provenance line and the `TALLY:`
// line in its owned evidence log, plus the removal of its temporary root. Refusals that exit
// before the settled cleanup still retain their records, and their tests still read them.
function settledCampaign(out, fixture, project = fixture.project) {
  const logPath = out.match(/\[deflake\] evidence log: (.+)/)?.[1];
  assert.ok(logPath, out);
  const logDir = path.join(project, 'tests', '.deflake');
  assert.equal(fs.realpathSync(path.dirname(logPath)), fs.realpathSync(logDir), 'the durable campaign body is the owned project evidence log');
  const text = fs.readFileSync(logPath, 'utf8');
  const sourceLine = /^SOURCE: (.+)$/m.exec(text);
  assert.ok(sourceLine, `the settled campaign published its source provenance: ${text.slice(0, 400)}`);
  const source = JSON.parse(sourceLine[1]);
  const tally = /^TALLY: (.+)$/m.exec(text)?.[1];
  assert.ok(tally, 'the settled campaign published its tally');
  const runs = (text.match(/^=== run \d+\/\d+: [A-Z]+ /gm) || []).length;
  const recordPath = out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, out);
  assert.equal(fs.existsSync(path.dirname(recordPath)), false, 'a settled campaign discards its temporary record root');
  return { logPath, text, source, tally, runs };
}

// The completion identity a SEALED campaign publishes on stdout -- the durable
// replacement for the discarded record's `historyCompleted` (`{manifestPath, manifestDigest}`).
// tools/deflake.sh prints this line only past the existing settled cleanup, strict-quarantine
// removal and post-cleanup interrupt guards, so it is never a claim that the observations of
// this run did not happen. A failed, incomplete, interrupted, unsealed or root/browser campaign
// prints nothing here.
function publishedCompletion(out) {
  const match = out.match(/\[deflake\] completed campaign \(historical-only\): (\S+) ([a-f0-9]{64})/);
  assert.ok(match, `a completed campaign publishes its archive identity: ${out}`);
  return { manifestPath: match[1], manifestDigest: match[2] };
}

// The per-run temporary files the campaign allocates under TMPDIR: raw log, run result and
// sanitized body. The settled campaign removes every one of them.
function perRunTemporaries(tmpRoot) {
  return fs.readdirSync(tmpRoot).filter((name) => /^deflake-(run|result|body)\./.test(name));
}

test('the deflake fixture contains every pinned split broker implementation file', t => {
  const { REQUIRED_FILES } = require('../tools/test-broker-protocol');
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const required = REQUIRED_FILES.filter(file => file === 'test-slot-broker.js' || file.startsWith('test-slot-broker/'));
  assert.ok(required.length > 1, 'the protocol pins the broker loader and its implementation');
  for (const file of required) assert.ok(fs.existsSync(path.join(fixture.scripts, file)), `fixture omitted ${file}`);
});

test('strict selected-input digest refuses a read failure after a positive stat', () => {
  // Execute the ACTUAL private CLI composition and digest owner with controlled
  // filesystem observations. This is a protocol witness, not a real native attempt.
  const owner = extractFunctionSource(fs.readFileSync(binScript('deflake-source-snapshot.js', __dirname, { root: REPO_ROOT }), 'utf8'), 'verifyNodeAttempt').text;
  const digest = extractFunctionSource(fs.readFileSync(binScript('test-process-launcher.js', __dirname, { root: REPO_ROOT }), 'utf8'), 'digestFiles').text;
  const record = { snapshotRoot: '/synthetic-owned-snapshot', selectedFile: path.join(CTM_DIR, 'tests/sample.test.js') };
  const readTargets = [];
  let statCalls = 0, composeCalls = 0;
  const sandbox = {
    fs: {
      statSync: () => { statCalls++; return { isFile: () => true }; },
      readFileSync: (target) => { readTargets.push(target); throw Object.assign(new Error('CONTROLLED_PRIVATE_READ_FAILURE'), { code: 'EIO' }); },
    },
    path, crypto,
    readRecord: () => record,
    check: () => {},
    descendantState: () => 'DEAD',
    require: (name) => {
      assert.equal(name, './strict-node-attempt-evidence');
      return { verifyStrictNodeAttempt: () => { composeCalls++; return { ok: true, errors: [] }; } };
    },
  };
  vm.runInNewContext(`${digest}\n${owner}\nthis.invoke = verifyNodeAttempt;`, sandbox);
  assert.throws(() => sandbox.invoke('source.json', 'result.json'), /strict Node attempt unverified: source attempt binding/);
  assert.equal(statCalls, 1);
  assert.deepEqual(readTargets, [path.resolve(record.snapshotRoot, record.selectedFile)]);
  assert.equal(composeCalls, 0, 'a failed required read never reaches proof composition with a missing marker');
});
function makeRecordWorld(t) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-publication-'));
  t.after(() => { resetWorld(world); fs.rmSync(world, { recursive: true, force: true }); });
  return { world, recordPath: path.join(world, 'source.json') };
}
// Node 25's recursive rm leaves a dangling top-level link in place, so known links
// are removed directly (by their own lstat type, never by readdir order).
function resetWorld(world) {
  for (const name of fs.readdirSync(world)) {
    const entry = path.join(world, name);
    if (fs.lstatSync(entry).isSymbolicLink()) fs.unlinkSync(entry);
    else fs.rmSync(entry, { recursive: true, force: true });
  }
}

test('simultaneous campaigns allocate distinct evidence without overwriting a collision', async (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-allocation-barrier-'));
  t.after(() => fs.rmSync(barrier, { recursive: true, force: true }));
  const bashEnv = path.join(barrier, 'bash-env');
  fs.writeFileSync(bashEnv, `function [() {
    if [[ "$1" == '-e' && "$2" == *'/sample-20991231.log' ]]; then
      builtin [ "$@"; local observed=$?
      : > "$DEFLAKE_BARRIER/ready-$$"
      while ! builtin [ -f "$DEFLAKE_BARRIER/release" ]; do :; done
      return "$observed"
    fi
    builtin [ "$@"
  }
`);
  const run = () => new Promise((resolve, reject) => {
    const child = spawn('bash', fixture.args, { cwd: fixture.root, env: { ...fixture.env, BASH_ENV: bashEnv, DEFLAKE_BARRIER: barrier } });
    let out = ''; child.stdout.on('data', (data) => { out += data; }); child.stderr.on('data', (data) => { out += data; });
    child.on('error', reject); child.on('close', (status) => resolve({ status, out }));
  });
  const campaigns = [run(), run()];
  // The old check-then-truncate allocator is held after both stale observations;
  // the atomic allocator never calls this shell test and needs no release.
  let barrierError;
  try { await waitFor(() => fs.readdirSync(barrier).filter((name) => name.startsWith('ready-')).length === 2 || fs.existsSync(path.join(fixture.project, 'tests', '.deflake', 'sample-20991231-1.log')), { label: 'allocation collision or atomic suffix' }); }
  catch (error) { barrierError = error; }
  finally { fs.writeFileSync(path.join(barrier, 'release'), 'release\n'); }
  const results = await Promise.all(campaigns);
  if (barrierError) throw barrierError;
  for (const result of results) if (result.status !== 0) assert.match(result.out, /source.*drift/i, 'other campaigns\' nonignored evidence remains an honest source drift');
  const logs = fs.readdirSync(path.join(fixture.project, 'tests', '.deflake'));
  assert.equal(logs.length, 2, 'simultaneous evidence must never share or overwrite a path');
  for (const log of logs) assert.ok((fs.readFileSync(path.join(fixture.project, 'tests', '.deflake', log), 'utf8').match(/TALLY:/g) || []).length <= 1, 'a refused concurrent drift can retain an empty reserved log, never combined campaign tallies');
});

test('exclusive allocation refuses symlink overwrite and cleanup refuses corrupted or active records', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const logDir = path.join(fixture.project, 'tests', '.deflake'); fs.mkdirSync(logDir);
  const foreign = path.join(fixture.tmpRoot, 'foreign.log'); fs.writeFileSync(foreign, 'foreign retained\n');
  fs.symlinkSync(foreign, path.join(logDir, 'sample-20991231.log'));
  const { allocateLog } = require('../tools/deflake-source-snapshot');
  assert.equal(path.basename(allocateLog(logDir, 'sample', fixture.stamp)), 'sample-20991231-1.log');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign retained\n');
  assert.throws(() => sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, CTM_DIR, 'tests/sample.test.js', 'sample', fixture.stamp, String(process.pid)], fixture.root, fixture.env), /source link boundary/,
    'an external pre-existing evidence reader is not a captured source exception');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign retained\n');
  // Remove only the fixture-owned collision link before the independent cleanup
  // record-corruption controls; its foreign referent remains untouched.
  fs.unlinkSync(path.join(logDir, 'sample-20991231.log'));
  const recordPath = sh('node', [path.join(fixture.scripts, 'deflake-source-snapshot.js'), 'prepare', fixture.root, CTM_DIR, 'tests/sample.test.js', 'sample', fixture.stamp, String(process.pid)], fixture.root, fixture.env).trim();
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(fs.statSync(record.snapshotRoot).mode & 0o777, 0o700, 'materialization normalizes the recreated snapshot root');
  const helper = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
  const save = (value) => fs.writeFileSync(recordPath, JSON.stringify(value), { mode: 0o600 });
  for (const bad of [{ ...record, snapshotCommit: record.originHEAD }, { ...record, runId: 'foreign-run' }, { ...record, active: true }, { ...record, interrupted: true }]) {
    save(bad);
    assert.throws(() => sh('node', [helper, 'cleanup', recordPath], fixture.root, fixture.env), /Command failed/);
    assert.equal(fs.existsSync(record.snapshotRoot), true, 'refused cleanup preserves the snapshot');
  }
  save({ ...record, snapshotTree: '0'.repeat(record.snapshotTree.length) });
  assert.throws(() => sh('node', [helper, 'check', recordPath, 'snapshot'], fixture.root, fixture.env), /Command failed/, 'reported snapshot tree must equal actual HEAD tree');
  assert.equal(fs.existsSync(record.snapshotRoot), true);
  save(record);
  sh('node', [helper, 'cleanup', recordPath], fixture.root, fixture.env);
  assert.equal(fs.existsSync(record.snapshotRoot), false);
});

test('cleanup IO failure preserves the owned worktree and never emits qualification', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const gitShim = path.join(fixture.tmpRoot, 'git-shim'); fs.mkdirSync(gitShim);
  const gitBinary = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(gitShim, 'git'), `#!/bin/bash\ncase "$*" in *'worktree remove'*) echo 'controlled cleanup IO failure' >&2; exit 86;; esac\nexec ${JSON.stringify(gitBinary)} "$@"\n`);
  fs.chmodSync(path.join(gitShim, 'git'), 0o755);
  const result = runDeflake(fixture, { PATH: `${gitShim}:${fixture.env.PATH}` });
  assert.notEqual(result.status, 0, result.out); assert.match(result.out, /snapshot cleanup failed/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  const snapshots = fs.readdirSync(path.join(fixture.root, '.worktrees'));
  assert.equal(snapshots.length, 1, 'cleanup failure retains its owned tree without an rm fallback');
  // The cleanup refusal is
  // terminal and happens after the attempt was executed, so the per-run raw evidence the source
  // record names must still be there. This is retained temporary diagnostic custody, not a
  // qualification and not a claim about a real application or native process close.
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(record.evidence.length, 1, 'the refused campaign recorded exactly its one attempt');
  const [evidence] = record.evidence;
  for (const [label, rawPath] of [['run log', evidence.runLog], ['run result', evidence.runResult]]) {
    const rawStat = fs.lstatSync(rawPath);
    assert.equal(rawStat.isFile() && !rawStat.isSymbolicLink(), true, `the refused campaign retained ${label} as an owned regular file`);
    assert.equal(fs.readFileSync(rawPath).length > 0, true, `the retained ${label} is readable`);
  }
  const retainedResult = JSON.parse(fs.readFileSync(evidence.runResult, 'utf8'));
  assert.equal(retainedResult.verdict, 'PASS', 'the retained run result is the synthetic producer\'s PASS receipt');
  assert.equal(retainedResult.lane, 'SYNTHETIC-deflake-fixture');
  assert.equal(retainedResult.tree, record.snapshotTree);
  assert.equal(retainedResult.tests.length, 1);
  assert.equal(retainedResult.tests[0].file, record.rel);
  assert.equal(retainedResult.tests[0].attempts[0].exitCode, 0);
  const bodies = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-body.'));
  assert.equal(bodies.length, 1, `exactly one sanitized body leaf remains under the owned TMPDIR: ${result.out}`);
  const bodyStat = fs.lstatSync(path.join(fixture.tmpRoot, bodies[0]));
  assert.equal(bodyStat.isFile() && !bodyStat.isSymbolicLink(), true, 'the retained sanitized body is an owned regular file');
  assert.equal(fs.readFileSync(path.join(fixture.tmpRoot, bodies[0]), 'utf8').length > 0, true, 'the retained sanitized body is readable');
});

test('active and interrupted owned attempts retain their tree until explicit later recovery', async (t) => {
  const fixture = makeDeflakeFixture(t, `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.DEFLAKE_READY, 'ready\\n');
    require('${RUNNER_TO_SCRIPTS}/wait-for').waitFor(() => fs.existsSync(process.env.DEFLAKE_RELEASE), { timeoutMs: 10000, label: 'owned fixture release' }).then(() => {
      ${SYNTHETIC_DEFLAKE_RUNNER}
    }).catch((error) => { console.error(error.message); process.exitCode = 1; });
  `);
  const ready = path.join(fixture.tmpRoot, 'ready'); const release = path.join(fixture.tmpRoot, 'release');
  let output = '';
  const child = spawn('bash', fixture.args, { cwd: fixture.root, env: { ...fixture.env, DEFLAKE_READY: ready, DEFLAKE_RELEASE: release } });
  child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
  const close = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code)); });
  let recordPath; let record;
  try {
    await waitFor(() => fs.existsSync(ready), { label: 'owned attempt ready' });
    recordPath = output.match(/\[deflake\] source records: (.+)/)?.[1];
    assert.ok(recordPath, output);
    record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    assert.equal(record.active, true);
    const helper = path.join(record.snapshotRoot, REPO_BIN_DIR, 'deflake-source-snapshot.js');
    assert.throws(() => sh('node', [helper, 'cleanup', recordPath], fixture.root, fixture.env), /Command failed/);
    assert.equal(fs.existsSync(record.snapshotRoot), true);
    assert.equal(processStart(record.registry.ownerPid), record.registry.ownerStart, 'only this owned helper\'s verified birth permits its controlled interrupt');
    process.kill(record.registry.ownerPid, 'SIGTERM');
    await waitFor(() => JSON.parse(fs.readFileSync(recordPath, 'utf8')).interrupted === true, { label: 'owned helper interrupted' });
  } finally {
    fs.writeFileSync(release, 'release\n');
    await close;
  }
  assert.notEqual(await close, 0, output);
  assert.doesNotMatch(output, /evidence string for quarantine\.json/);
  assert.equal(fs.existsSync(record.snapshotRoot), true, 'interrupt never deletes a campaign tree, even after later close');
  assert.equal(JSON.parse(fs.readFileSync(recordPath, 'utf8')).interrupted, true);
});

test('unknown descendant closure stops repetitions and preserves the original authority', (t) => {
  const fixture = makeDeflakeFixture(t, `
    ${PASSING_DEFLAKE_RUNNER}
    fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
    const { ChildProcessRegistry, PARENT_PROCESS_REGISTRY_ENV } = require('${RUNNER_TO_SCRIPTS}/test-process-launcher');
    const registry = new ChildProcessRegistry({ registryPath: process.env.DEFLAKE_CHILD_REGISTRY, controllerParent: process.env[PARENT_PROCESS_REGISTRY_ENV] });
    registry.register({ id: 'controlled-unknown-child' });
  `);
  fixture.args[2] = '2';
  const attempts = path.join(fixture.tmpRoot, 'attempts');
  const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts, DEFLAKE_CHILD_REGISTRY: path.join(fixture.tmpRoot, 'unknown-child.json') });
  assert.notEqual(result.status, 0, result.out); assert.match(result.out, /unknown.*closure|closure.*unknown/i);
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\n');
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(record.closure, 'UNKNOWN'); assert.equal(record.active, true);
  assert.equal(record.evidence.length, 1, 'no replacement authority or second run is created');
  assert.equal(fs.existsSync(record.registry.path), true); assert.equal(fs.existsSync(record.snapshotRoot), true);
  assert.equal(fs.existsSync(record.strictQuarantine), true, 'unresolved descendants retain their input');
});

// `check` refuses for two unrelated reasons -- its FIRST guard is the PRIOR RUNNER CLOSURE
// (`active, interrupted or unknown prior runner closure`), and only a later guard is the
// source/provenance comparison. The shell used to label BOTH "snapshot source drift", so a run whose
// process tree could not be proven closed read as a moved source and sent the reader after a source
// that never moved. This asserts the shell now reports the refusal it actually saw, names the phase,
// and prints the blocked record's own lifecycle so the two classes are told apart at a glance.
test('a refused source check is reported as the refusal it is, never as source drift', (t) => {
  const fixture = makeDeflakeFixture(t, `
    ${PASSING_DEFLAKE_RUNNER}
    fs.appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n');
    const { ChildProcessRegistry, PARENT_PROCESS_REGISTRY_ENV } = require('${RUNNER_TO_SCRIPTS}/test-process-launcher');
    const registry = new ChildProcessRegistry({ registryPath: process.env.DEFLAKE_CHILD_REGISTRY, controllerParent: process.env[PARENT_PROCESS_REGISTRY_ENV] });
    registry.register({ id: 'controlled-unknown-child' });
  `);
  fixture.args[2] = '2';
  const attempts = path.join(fixture.tmpRoot, 'attempts');
  const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts, DEFLAKE_CHILD_REGISTRY: path.join(fixture.tmpRoot, 'unknown-child.json') });
  assert.notEqual(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /source drift/i, `a runner-closure refusal must not be reported as drift: ${result.out}`);
  assert.match(result.out, /active, interrupted or unknown prior runner closure/, 'the helper\'s own refusal reason reaches the operator');
  assert.match(result.out, /source record lifecycle: state=prepared active=true interrupted=false closure=UNKNOWN/, 'the blocked record\'s lifecycle is printed, so closure and drift are distinguishable');
  assert.match(result.out, /snapshot source check refused after run 1/, 'the refusal names the phase it happened in');
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\n', 'the refusal is not a second run');
});

test('ordinary failing attempts with proven closure remain repeatable', (t) => {
  const fixture = makeDeflakeFixture(t, "require('node:fs').appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n'); process.exit(23);\n");
  fixture.args[2] = '2'; const attempts = path.join(fixture.tmpRoot, 'attempts');
  const result = runDeflake(fixture, { DEFLAKE_ATTEMPTS: attempts });
  assert.notEqual(result.status, 0, result.out);
  assert.equal(fs.readFileSync(attempts, 'utf8'), 'attempt\nattempt\n');
  assert.match(result.out, /TALLY: 0\/2 passed, 2\/2 failed, 0\/2 incomplete/);
  // The campaign is settled (its cleanup + evidence print happened) even though both attempts
  // failed, so its record is gone: the two attempts it recorded are the log's own two run
  // sections, and the input it owned is gone with its temporary files.
  const campaign = settledCampaign(result.out, fixture);
  assert.equal(campaign.tally, '0/2 passed, 2/2 failed, 0/2 incomplete');
  assert.equal(campaign.runs, 2, 'the settled campaign recorded exactly its two attempts');
  assert.equal(campaign.source.selectedFile, path.join(CTM_DIR, 'tests', 'sample.test.js'));
  assert.deepEqual(perRunTemporaries(fixture.tmpRoot), [], 'the settled campaign removed its per-run temporary files');
  assert.deepEqual(fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-quarantine.')), [],
    'the settled campaign removed its owned strict quarantine');
});

test('deflake records strict raw first attempts, refuses failures, and does not overwrite same-day evidence', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-strict-fixture-'));
  const project = path.join(root, CTM_DIR);
  const runner = path.join(project, 'bin', 'run-test-suite.js');
  const testFile = path.join(project, 'tests', 'sample.test.js');
  fs.mkdirSync(path.dirname(runner), { recursive: true });
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.copyFileSync(DEFLAKE, path.join(root, REPO_BIN_DIR, 'deflake.sh'));
  fs.copyFileSync(binScript('deflake-log-sanitize.js', __dirname, { root: REPO_ROOT }), path.join(root, REPO_BIN_DIR, 'deflake-log-sanitize.js'));
  fs.chmodSync(path.join(root, REPO_BIN_DIR, 'deflake.sh'), 0o755);
  fs.writeFileSync(testFile, '// fixture\n');
  fs.writeFileSync(runner, `
    const fs = require('node:fs');
    if (process.env.FAIL) process.exit(1);
    console.log('raw runner receipt');
    ${SYNTHETIC_DEFLAKE_RUNNER}
  `);
  installDeflakeSnapshotFixture(root);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-strict-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  // A private, canonical XDG_STATE_HOME beside the fixture (as makeDeflakeFixture gives every other case):
  // without it the history archive falls back to $HOME/.local/state, and HOME is this fixture checkout, so
  // the archive refuses to live inside the captured source tree. Under the hermetic runner XDG_STATE_HOME was
  // inherited and the case passed; under a plain `node --test` on a host without one it failed.
  const stateHomePath = path.join(tmpRoot, 'xdg-state');
  fs.mkdirSync(stateHomePath, { mode: 0o700 });
  const stateHome = fs.realpathSync(stateHomePath);
  const env = { ...sanitizedGitEnv(), ...gitEnvFor(root), TMPDIR: tmpRoot, XDG_STATE_HOME: stateHome, DEFLAKE_PRIVATE_SENTINEL: 'fixture-secret-not-for-evidence' };

  const args = [path.join(root, REPO_BIN_DIR, 'deflake.sh'), path.join(CTM_DIR, 'tests', 'sample.test.js'), '1'];
  const first = execFileSync('bash', args, { cwd: root, env, encoding: 'utf8' });
  assert.match(first, /strict-first-attempt/);
  const logDir = path.join(project, 'tests', '.deflake');
  const logsAfterFirst = fs.readdirSync(logDir);
  assert.equal(logsAfterFirst.length, 1);
  const log = fs.readFileSync(path.join(logDir, logsAfterFirst[0]), 'utf8');
  assert.match(log, /META: strict-first-attempt; fresh=no-cache; quarantine=disabled; rerun=disabled/);
  assert.match(log, /SOURCE:.*"abi"/);
  assert.doesNotMatch(log, /installedRoot|originRoot|recordPath|fixture-secret-not-for-evidence/);
  assert.equal(log.includes(tmpRoot), false, 'checked-in provenance omits private record paths');
  assert.match(log, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  // The sanitized campaign summary is persisted,
  // and the per-run raw tuple is pruned only once the terminal checks and the settled cleanup have
  // succeeded; a refusal before that point leaves those temporary diagnostics in place.
  assert.deepEqual(fs.readdirSync(tmpRoot).filter((name) => /^deflake-(run|result|body)\./.test(name)), []);

  execFileSync('bash', args, { cwd: root, env, encoding: 'utf8' });
  assert.equal(fs.readdirSync(logDir).length, 2, 'same-day evidence receives a suffix rather than being overwritten');
  assert.throws(() => execFileSync('bash', args, { cwd: root, env: { ...env, FAIL: '1' }, encoding: 'utf8' }));
  fs.writeFileSync(runner, 'console.log("zero-tap garbage");\n');
  assert.throws(() => execFileSync('bash', args, { cwd: root, env, encoding: 'utf8' }), /Command failed/);
});

// The fidelity checks the fixture's own synthetic producer must satisfy. They live in
// one function on purpose: the same code path that admits the upgraded producer is the
// one the control table below uses to reject a sparse receipt, a wrong file, a wrong
// tree, a non-zero exit and an unproven cleanup claim -- the acceptances the current
// shell predicate cannot see. The caller independently applies the measured digestFiles
// recipe to the original declared path and SHA-pinned bytes; no released path is recreated.
// Its facts are DURABLE ones the settled campaign published (`rel`, `snapshotTree`), not a
// read of a temporary record root the campaign has since discarded.
function assertStrictPassEvidence(receipt, { rel, snapshotTree, fixture, expectedArtifactDigest }) {
  assert.deepEqual(validateTestResult(receipt).errors, [], 'the receipt satisfies the production schema');
  assert.equal(receipt.verdict, 'PASS', 'the receipt verdict is PASS');
  assert.equal(receipt.cachedCount, 0, 'no cached row is claimed');
  assert.equal(receipt.planPath, null, 'a fixture run without --plan records an explicit null plan');
  assert.deepEqual(receipt.skips, [], 'no skips are claimed');
  assert.deepEqual(receipt.flaky, [], 'no flaky rows are claimed');
  assert.deepEqual(receipt.quarantined, [], 'no quarantined rows are claimed');
  assert.ok(receipt.phases.length >= 1, 'at least one phase receipt is recorded');
  for (const phase of receipt.phases) {
    assert.equal(typeof phase.id, 'string', 'phases are structured records with a file id');
    assert.ok(Date.parse(phase.startedAt) <= Date.parse(phase.finishedAt), 'phase timestamps are real and ordered');
    assert.ok(Number.isInteger(phase.durationMs) && phase.durationMs >= 0, 'phase duration is a non-negative integer');
  }
  assert.equal(receipt.tree, snapshotTree, 'the receipt tree is the frozen checkout HEAD tree');
  assert.equal(receipt.tests.length, 1, 'exactly one selected test row is recorded');
  const row = receipt.tests[0];
  assert.equal(row.file, rel, 'the row file is the exact selected test argv path');
  assert.equal(row.verdict, 'PASS', 'the row verdict is PASS');
  assert.equal(row.exitCode, 0, 'the row is a native PASS at exit 0');
  assert.equal(Object.hasOwn(row, 'cached'), false, 'a --no-cache row carries no cached field');
  assert.equal(Object.hasOwn(row, 'bundle'), false, 'a --no-cache row carries no bundle field');
  assert.equal(Object.hasOwn(row, 'qualification'), false, 'a --no-cache row carries no qualification field');
  assert.equal(Object.hasOwn(row, 'digest'), false, 'a --no-cache row stays digest-less');
  assert.equal(row.attempts.length, 1, 'exactly one native first attempt is recorded');
  const attempt = row.attempts[0];
  assert.equal(attempt.attempt, 1, 'the native attempt ordinal is 1');
  assert.equal(attempt.verdict, 'PASS', 'the native first attempt verdict is PASS');
  assert.equal(attempt.exitCode, 0, 'the native first attempt exited 0');
  assert.equal(attempt.signal, null, 'the native first attempt carries no signal');
  assert.equal(Object.hasOwn(attempt, 'cached'), false, 'the native attempt carries no cached field');
  assert.equal(Object.hasOwn(attempt, 'bundle'), false, 'the native attempt carries no bundle field');
  assert.equal(Object.hasOwn(attempt, 'qualification'), false, 'the native attempt carries no qualification field');
  for (const flag of ['timedOut', 'cancelled', 'terminalExitStall', 'postTestStall', 'exitHang', 'outputTruncated']) {
    assert.equal(attempt[flag], false, `the native attempt records ${flag} false explicitly`);
  }
  assert.equal(attempt.terminalSummaryComplete, true, 'the native attempt records a complete terminal summary');
  assert.ok(Number.isInteger(attempt.durationMs) && attempt.durationMs >= 0, 'the native attempt duration is a non-negative integer');
  assert.ok(Date.parse(attempt.startedAt) <= Date.parse(attempt.finishedAt), 'the native attempt timestamps are real and ordered');

  // Retained raw output: real owned bytes under this fixture's TMPDIR, re-hashed and
  // re-measured from the file itself rather than read back out of the receipt.
  assert.equal(fs.existsSync(attempt.outputPath), true, 'the retained raw output exists');
  const outputStat = fs.lstatSync(attempt.outputPath);
  assert.equal(outputStat.isFile() && !outputStat.isSymbolicLink(), true, 'the retained raw output is an owned regular file');
  assert.equal(fs.realpathSync(path.dirname(attempt.outputPath)).startsWith(fs.realpathSync(fixture.tmpRoot)), true, 'the retained raw output is private to this fixture TMPDIR');
  const raw = fs.readFileSync(attempt.outputPath);
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), attempt.outputDigest, 'outputDigest is the retained bytes\' own SHA-256');
  assert.equal(raw.length, attempt.outputBytes, 'outputBytes is the retained file\'s own length');
  assert.equal(attempt.stdout, raw.toString('utf8'), 'the recorded stdout is the retained raw output');
  assert.equal(attempt.stderr, '', 'no stderr is recorded');
  const tap = raw.toString('utf8');
  assert.equal(hasCompleteTapSummary(tap), true, 'the retained output carries a complete TAP footer');
  const footer = (name) => { const match = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(tap); return match ? Number(match[1]) : null; };
  assert.ok(footer('tests') >= 1, 'the TAP footer counts at least one test');
  assert.ok(footer('pass') >= 1, 'the TAP footer counts at least one pass');
  assert.equal(footer('fail'), 0, 'the TAP footer counts no failures');
  assert.equal(footer('cancelled'), 0, 'the TAP footer counts no cancellations');
  assert.equal(footer('skipped'), 0, 'the TAP footer counts no skips');
  assert.equal(footer('todo'), 0, 'the TAP footer counts no todos');
  assert.equal(/^# duration_ms [0-9.]+$/m.test(tap), true, 'the TAP footer carries a duration');
  assert.deepEqual(parseTapRecords(tap), attempt.records, 'the recorded rows are the TAP parser\'s own view of those bytes');
  assert.ok(attempt.records.length >= 1 && attempt.records.every((entry) => entry.ok === true && typeof entry.name === 'string' && entry.name.length > 0), 'the recorded TAP rows are healthy');
  assert.deepEqual(attempt.failed, [], 'no failed TAP row is recorded');

  // Cleanup: synthetic fixture bookkeeping for this fixture's OWN directory (never a
  // host broker record, and never a claim about native process closure).
  assert.deepEqual(attempt.cleanup, {
    ok: true,
    terminal: true,
    fixture: { ok: true, removed: true, root: attempt.cleanup.fixture.root, mode: 0o700 },
    lease: { ok: true, leaseId: null },
  }, 'cleanup proves a terminal removed private fixture with a settled lease');
  assert.equal(fs.realpathSync(path.dirname(attempt.cleanup.fixture.root)), fs.realpathSync(fixture.tmpRoot), 'the synthetic fixture root was created directly under this fixture TMPDIR');
  assert.throws(() => fs.lstatSync(attempt.cleanup.fixture.root), (error) => error.code === 'ENOENT', 'the synthetic fixture root is actually removed');

  assert.equal(receipt.resources.leases.length, 1, 'one synthetic lease row is recorded');
  const lease = receipt.resources.leases[0];
  assert.equal(lease.file, rel, 'the lease row names the selected file');
  assert.equal(lease.leaseId, null, 'no host broker lease id is claimed');
  assert.equal(lease.reservation, null, 'no reservation metric is claimed');
  assert.equal(lease.queueWaitMs, null, 'no queue wait metric is claimed');
  assert.deepEqual(lease.resources, [], 'no broker resource class is claimed');
  assert.deepEqual(lease.ports, [], 'no port lease is claimed');
  assert.equal(receipt.resources.usage.peakRssBytes, null, 'an unsampled RSS peak stays null, never zero');
  assert.equal(receipt.resources.usage.peakProcesses, null, 'an unsampled process peak stays null, never zero');
  assert.equal(receipt.artifactDigest, expectedArtifactDigest, 'artifactDigest binds the selected file at its executed absolute path');
}

test('the owned synthetic producer publishes strict-pass evidence bound to the frozen checkout', (t) => {
  const fixture = makeDeflakeFixture(t, `${PASSING_DEFLAKE_RUNNER}
  // Producer-side capture of the ACTUAL receipt bytes and of the absolute path the producer
  // itself declared to digestFiles: it runs in this fixture's own child, between the
  // producer's own writeTestResultAtomic and the campaign's settled cleanup, and copies both
  // into the attempt's own private retained raw-output directory (derived from the receipt
  // itself, never from a new flag, environment escape, retention policy change or second
  // receipt builder). The path is captured because the campaign's record is discarded, and
  // the frozen checkout it names is released with it.
  {
    const path = require('node:path');
    const actualReceipt = fs.readFileSync(process.env.CTM_TEST_RESULT_PATH);
    const rawOutputDir = path.dirname(JSON.parse(actualReceipt.toString('utf8')).tests[0].attempts[0].outputPath);
    fs.writeFileSync(path.join(rawOutputDir, 'producer-receipt.json'), actualReceipt, { mode: 0o600 });
    fs.writeFileSync(path.join(rawOutputDir, 'executed-path.txt'), path.resolve(process.argv[2]) + '\\n', { mode: 0o600 });
  }
  `);
  const result = runDeflake(fixture);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  // This campaign is settled, so its temporary record root is gone. Its durable facts are
  // the ones it published itself: the owned evidence log's SOURCE:/TALLY: lines.
  const campaign = settledCampaign(result.out, fixture);
  const source = campaign.source;
  const rel = path.relative(fixture.project, path.join(fixture.root, source.selectedFile));
  assert.equal(rel, path.join('tests', 'sample.test.js'), 'the settled campaign ran exactly the selected test');
  assert.equal(source.selectedFile, path.join(CTM_DIR, rel), 'the published selected file is that project-relative path');

  // The settled campaign removes every per-run temporary file once
  // its body and the tally are persisted in the durable evidence log. The run log and
  // run result it allocated under this fixture's TMPDIR must really be gone -- the
  // captured receipt below, not those, is what this test reads.
  assert.deepEqual(perRunTemporaries(fixture.tmpRoot), [], 'the settled campaign removed its per-run temporary files');

  // Exactly one owned synthetic raw-output directory under THIS fixture's TMPDIR (never
  // a global scan), holding the producer's own capture of the real receipt bytes.
  const syntheticOutputDirs = fs.readdirSync(fixture.tmpRoot, { withFileTypes: true })
    .filter((entry) => entry.name.startsWith('deflake-synthetic-output-'));
  assert.equal(syntheticOutputDirs.length, 1, `one owned synthetic raw-output directory; output:\n${result.out}`);
  assert.equal(syntheticOutputDirs[0].isDirectory() && !syntheticOutputDirs[0].isSymbolicLink(), true, 'the owned synthetic raw output is a real directory');
  const producerReceiptPath = path.join(fixture.tmpRoot, syntheticOutputDirs[0].name, 'producer-receipt.json');
  const producerReceiptStat = fs.lstatSync(producerReceiptPath);
  assert.equal(producerReceiptStat.isFile() && !producerReceiptStat.isSymbolicLink(), true, 'the captured producer receipt is an owned regular file');
  assert.equal(producerReceiptStat.mode & 0o777, 0o600, 'the captured producer receipt keeps its private mode');
  const receipt = JSON.parse(fs.readFileSync(producerReceiptPath, 'utf8'));
  assert.equal(path.dirname(receipt.tests[0].attempts[0].outputPath), path.dirname(producerReceiptPath), 'the capture sits beside the receipt\'s own retained raw output');
  // The released frozen checkout's own absolute path, exactly as the producer declared it to the
  // measured digestFiles recipe. It is captured beside the receipt, never reconstructed from a
  // record the settled campaign discarded, and the checkout it names is gone with that record.
  const executedPath = fs.readFileSync(path.join(fixture.tmpRoot, syntheticOutputDirs[0].name, 'executed-path.txt'), 'utf8').trim();
  const snapshotRoot = path.resolve(executedPath, ...source.selectedFile.split('/').map(() => '..')); // <snapshot>/<project>/<rel>
  assert.equal(executedPath, path.join(snapshotRoot, source.selectedFile), 'the captured path is the frozen checkout\'s own selected file');
  assert.equal(fs.existsSync(snapshotRoot), false, 'the campaign released its frozen checkout');
  const snapshotNames = fs.existsSync(path.join(fixture.root, '.worktrees'))
    ? fs.readdirSync(path.join(fixture.root, '.worktrees')).filter((name) => name.startsWith('deflake-snapshot-')) : [];
  assert.deepEqual(snapshotNames, [], 'the settled campaign left no snapshot checkout under .worktrees');

  // The durable campaign body: the run log's own sanitized copy inside the owned
  // evidence log. It is SANITIZED text, never a new native authority -- the captured
  // receipt stays the artifact, and this body is where the runner diagnostic and the
  // complete TAP summary now live, because the temporary run files are gone.
  const campaignBody = campaign.text;
  assert.match(campaignBody, /owned runner diagnostic/);
  assert.equal(hasCompleteTapSummary(campaignBody), true, 'the persisted campaign body carries the run log\'s complete TAP summary');
  assert.equal(campaignBody.includes(fs.readFileSync(receipt.tests[0].attempts[0].outputPath, 'utf8')), true, 'the campaign body contains the exact retained synthetic raw TAP');

  // Independent oracle for the measured digestFiles recipe: declared absolute path,
  // then actual bytes. The producer already called the real helper while its source
  // existed. After release, never recreate that source namespace or hash <missing>.
  const executed = fs.readFileSync(path.join(fixture.project, rel));
  assert.equal(crypto.createHash('sha256').update(executed).digest('hex'), source.testSha256, 'the origin bytes are the executed bytes');
  assert.throws(() => fs.lstatSync(executedPath), (error) => error.code === 'ENOENT', 'the frozen checkout is released');
  const expectedArtifactDigest = crypto.createHash('sha256').update(executedPath).update(executed).digest('hex');
  assert.throws(() => fs.lstatSync(snapshotRoot), (error) => error.code === 'ENOENT', 'the released snapshot remains absent');
  assertStrictPassEvidence(receipt, { rel, snapshotTree: source.snapshotTree, fixture, expectedArtifactDigest });

  // The recorded tree is the frozen checkout commit's own tree, read back from git: the
  // worktree is released, but its commit (and so its tree) is still in the object store.
  assert.equal(sh('git', ['rev-parse', `${source.snapshotCommit}^{tree}`], fixture.root, fixture.env).trim(), source.snapshotTree,
    'the recorded tree is the frozen checkout commit\'s own tree');
  // The frozen checkout's HEAD tree IS the captured source tree the receipt must name.
  assert.equal(source.snapshotTree, source.sourceTree, 'the frozen checkout HEAD tree is the captured source tree');

  // Negative controls: each bad acceptance fails for its own exact cause, not for a
  // generic non-zero exit or a setup refusal.
  const SPARSE_RECEIPT = { verdict: 'PASS', tests: [{ verdict: 'PASS', attempts: [{ verdict: 'PASS' }] }] };
  const mutated = (apply) => { const candidate = structuredClone(receipt); apply(candidate); return candidate; };
  const controls = [
    ['a sparse receipt', () => SPARSE_RECEIPT, /the receipt satisfies the production schema/],
    ['a wrong selected file', () => mutated((candidate) => { candidate.tests[0].file = 'tests/other.test.js'; }), /the row file is the exact selected test argv path/],
    ['a tree that is not the frozen checkout tree', () => mutated((candidate) => { candidate.tree = 'b'.repeat(40); }), /the receipt tree is the frozen checkout HEAD tree/],
    ['a non-zero row exit', () => mutated((candidate) => { candidate.tests[0].exitCode = 1; }), /the row is a native PASS at exit 0/],
    ['a non-zero native exit', () => mutated((candidate) => { candidate.tests[0].attempts[0].exitCode = 1; }), /the native first attempt exited 0/],
    ['a cleanup claim that is not proven', () => mutated((candidate) => { candidate.tests[0].attempts[0].cleanup.fixture.removed = false; }), /cleanup proves a terminal removed private fixture with a settled lease/],
    ['raw output that was never retained', () => mutated((candidate) => { candidate.tests[0].attempts[0].outputPath = path.join(fixture.tmpRoot, 'absent.tap'); }), /the retained raw output exists/],
    ['a hardcoded digest', () => mutated((candidate) => { candidate.artifactDigest = 'c'.repeat(64); }), /artifactDigest binds the selected file at its executed absolute path/],
  ];
  for (const [name, build, expected] of controls) {
    assert.throws(() => assertStrictPassEvidence(build(), { rel, snapshotTree: source.snapshotTree, fixture, expectedArtifactDigest }), expected, `${name} must not qualify as strict-pass evidence`);
  }
});

test('the strict campaign verifies a memda named-project attempt with the same producer', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  // The memda lane is the second named Node project; it reuses the ONE synthetic
  // producer through the project's own runner path, so its receipt is the same real
  // shape (its own frozen checkout tree, its own selected file's measured digest).
  const agentTests = path.join(fixture.root, AGENT_DIR, 'tests');
  fs.mkdirSync(agentTests, { recursive: true });
  fs.writeFileSync(path.join(agentTests, 'sample.test.js'), '// fixture\n');
  fs.writeFileSync(path.join(agentTests, 'run-hermetic.js'), PASSING_DEFLAKE_RUNNER);
  const result = runDeflake({ ...fixture, args: [fixture.args[0], path.join(AGENT_DIR, 'tests', 'sample.test.js'), '1'] });
  assert.equal(result.status, 0, result.out);
  assert.ok(result.out.includes(`project=${AGENT_DIR}`), `the campaign labels the agent project by this tree's own directory: ${result.out}`);
  assert.match(result.out, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  const campaign = settledCampaign(result.out, fixture, path.join(fixture.root, AGENT_DIR));
  assert.equal(campaign.source.selectedFile, path.join(AGENT_DIR, 'tests', 'sample.test.js'), 'the agent lane ran the agent project-relative selected file');
  assert.equal(campaign.tally, '1/1 passed, 0/1 failed, 0/1 incomplete');
  assert.equal(fs.existsSync(path.join(agentTests, '.deflake')), true);
});

test('paths outside packages/ctm/, packages/agent/ and the repo-root test tiers exit 2 before any snapshot', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  // Only the stable part of deflake.sh's refusal: the list of accepted directories is spelled by each
  // tree's own copy of the script, and the export re-spells the script and this test independently.
  // Never 'packages/shared/': it is a REAL, recognized project tier
  // (shared-storage, PROJECT_IDS) that the fixture's own copyBinClosure legitimately materializes in
  // the export layout the moment it carries module-link.js as test-process-launcher.js's dependency
  // (packages/shared/module-link.js), so a path under it is no longer guaranteed unrecognized here.
  const expected = /cannot determine project for '.*' \(expected a /;
  for (const file of ['not-a-real-project-tier/tests/x.test.js', 'docs/x.test.js', 'packages/installer/tests/x.test.js', path.join(fixture.root, 'not-a-real-project-tier', 'nope.test.js'), 'testsx/x.test.js', './docs/x.test.js']) {
    const result = runDeflake({ ...fixture, args: [fixture.args[0], file, '1'] });
    assert.equal(result.status, 2, `${file}: ${result.out}`);
    assert.match(result.out, expected, file);
  }
  assert.equal(fs.existsSync(path.join(fixture.root, '.worktrees')), false, 'refused input never materializes execution source');
  assert.equal(fs.existsSync(path.join(fixture.root, 'tests', '.deflake')), false, 'refused input allocates no evidence directory');
});

test('an occupied evidence directory fails before the copied runner starts', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const marker = path.join(fixture.root, 'runner-started');
  fs.writeFileSync(path.join(fixture.project, 'bin', 'run-test-suite.js'), `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'runner started');
    ${PASSING_DEFLAKE_RUNNER}
  `);
  fs.writeFileSync(path.join(fixture.project, 'tests', '.deflake'), 'occupied regular file\n');

  const result = runDeflake(fixture);
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /could not allocate evidence directory/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  assert.equal(fs.existsSync(marker), false, 'runner must not start after allocation failure');
});

test('body append failure retains the raw run log and cannot qualify evidence', (t) => {
  const fixture = makeDeflakeFixture(t, `
    ${PASSING_DEFLAKE_RUNNER}
    const log = process.env.DEFLAKE_TEST_LOGFILE;
    fs.rmSync(log);
    fs.mkdirSync(log);
  `);

  const result = runDeflake(fixture, { DEFLAKE_TEST_LOGFILE: path.join(fixture.project, 'tests', '.deflake', `sample-${fixture.stamp}.log`) });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /could not persist run 1 evidence/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  const rawLogs = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-run.'));
  assert.equal(rawLogs.length, 1, `expected retained raw run log; output:\n${result.out}`);
  assert.match(fs.readFileSync(path.join(fixture.tmpRoot, rawLogs[0]), 'utf8'), /owned runner diagnostic/);
  const rawResults = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-result.'));
  assert.equal(rawResults.length, 1, 'failed body persistence must retain the receipt');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.tmpRoot, rawResults[0]), 'utf8')).verdict, 'PASS');
});

test('a tally append failure after a successful copied cat cannot qualify evidence', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const shimDir = path.join(fixture.tmpRoot, 'cat-shim');
  const capture = path.join(fixture.tmpRoot, 'captured-run.log');
  const log = path.join(fixture.project, 'tests', '.deflake', `sample-${fixture.stamp}.log`);
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'cat'), `#!/bin/bash
/bin/cat "$@"
status=$?
if [ "$status" -eq 0 ]; then
  /bin/cp "$1" "$DEFLAKE_TEST_CAPTURE"
  /bin/rm -f "$DEFLAKE_TEST_LOGFILE"
  /bin/mkdir "$DEFLAKE_TEST_LOGFILE"
fi
exit "$status"
`);
  fs.chmodSync(path.join(shimDir, 'cat'), 0o755);

  const result = runDeflake(fixture, {
    PATH: `${shimDir}:${fixture.env.PATH}`,
    DEFLAKE_TEST_CAPTURE: capture,
    DEFLAKE_TEST_LOGFILE: log,
  });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /could not persist tally/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  assert.match(fs.readFileSync(capture, 'utf8'), /owned runner diagnostic/);
  assert.ok(fs.statSync(log).isDirectory(), 'the owned shim made only the durable log path unavailable');
});

test('a copied cat read failure is not masked by the following body echo', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const shimDir = path.join(fixture.tmpRoot, 'failing-cat-shim');
  const marker = path.join(fixture.tmpRoot, 'cat-was-called');
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'cat'), '#!/bin/bash\necho called > "$DEFLAKE_TEST_FAILURE_MARKER"\necho "controlled cat read failure" >&2\nexit 97\n');
  fs.chmodSync(path.join(shimDir, 'cat'), 0o755);

  const result = runDeflake(fixture, {
    PATH: `${shimDir}:${fixture.env.PATH}`,
    DEFLAKE_TEST_FAILURE_MARKER: marker,
  });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /could not persist run 1 evidence/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  assert.equal(fs.existsSync(marker), true, 'the controlled cat shim must execute');
  const durableLog = path.join(fixture.project, 'tests', '.deflake', `sample-${fixture.stamp}.log`);
  assert.match(fs.readFileSync(durableLog, 'utf8'), /=== run 1\/1: PASS/);
  const rawLogs = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-run.'));
  assert.equal(rawLogs.length, 1, 'failed read must retain the raw evidence');
  assert.match(fs.readFileSync(path.join(fixture.tmpRoot, rawLogs[0]), 'utf8'), /owned runner diagnostic/);
  const rawResults = fs.readdirSync(fixture.tmpRoot).filter((name) => name.startsWith('deflake-result.'));
  assert.equal(rawResults.length, 1, 'failed read must retain the receipt');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.tmpRoot, rawResults[0]), 'utf8')).verdict, 'PASS');
});

test('deflake browser evidence reads the JSON artifact independently of launcher logs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-browser-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, REPO_BIN_DIR);
  const scenario = path.join(root, CTM_DIR, 'tests/rendering/sample.spec.js');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(path.dirname(scenario), { recursive: true });
  fs.copyFileSync(DEFLAKE, path.join(scripts, 'deflake.sh'));
  fs.copyFileSync(binScript('deflake-log-sanitize.js', __dirname, { root: REPO_ROOT }), path.join(scripts, 'deflake-log-sanitize.js'));
  fs.writeFileSync(scenario, '// fixture\n');
  fs.writeFileSync(path.join(scripts, 'with-test-slots.js'), `
    const fs = require('node:fs');
    console.log('[render-test] isolated server startup diagnostic');
    if (process.env.PLAYWRIGHT_JSON_OUTPUT_FILE && !process.env.OMIT_BROWSER_RESULT) {
      fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
        suites: [{ specs: [{ tests: [{ results: [{ status: 'passed' }] }] }] }], errors: [],
      }));
    }
  `);
  const args = [path.join(scripts, 'deflake.sh'), path.join(CTM_DIR, 'tests/rendering/sample.spec.js'), '1'];
  installDeflakeSnapshotFixture(root);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-browser-output-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), ...gitEnvFor(root), TMPDIR: tmpRoot };
  const output = execFileSync('bash', args, { cwd: root, env, encoding: 'utf8' });
  assert.match(output, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  assert.throws(() => execFileSync('bash', args, { cwd: root,
    env: { ...env, OMIT_BROWSER_RESULT: '1' }, encoding: 'utf8' }), /Command failed/);
});

// The browser strict-pass proof in tools/deflake.sh must certify a run whose
// env-gated test skipped, while still refusing a report where NOTHING ran. Playwright
// grades a skipped test with exactly one result whose status is "skipped" -- never
// "passed" -- so the old `test.results[0].status === "passed"` predicate was
// unsatisfiable for any spec file containing a skip (in CTM, all 16
// tests/rendering/scenarios files). The sibling node-test proof already has the right
// shape: `# fail 0` and `# pass >= 1`, with `# skipped N` allowed and surfaced.
// A browser campaign is run here through the real tools/deflake.sh with the launcher
// stubbed, exactly as the case above does, so the assertion drives the SHIPPED verb.
function runBrowserCampaign(t, report) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-browser-skip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, REPO_BIN_DIR);
  const scenario = path.join(root, CTM_DIR, 'tests/rendering/sample.spec.js');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(path.dirname(scenario), { recursive: true });
  fs.copyFileSync(DEFLAKE, path.join(scripts, 'deflake.sh'));
  fs.copyFileSync(binScript('deflake-log-sanitize.js', __dirname, { root: REPO_ROOT }), path.join(scripts, 'deflake-log-sanitize.js'));
  fs.writeFileSync(scenario, '// fixture\n');
  fs.writeFileSync(path.join(scripts, 'with-test-slots.js'), `
    const fs = require('node:fs');
    if (process.env.PLAYWRIGHT_JSON_OUTPUT_FILE) {
      fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, ${JSON.stringify(JSON.stringify(report))});
    }
    console.log('[render-test] isolated server startup diagnostic');
  `);
  const args = [path.join(scripts, 'deflake.sh'), path.join(CTM_DIR, 'tests/rendering/sample.spec.js'), '1'];
  installDeflakeSnapshotFixture(root);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-browser-skip-output-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), ...gitEnvFor(root), TMPDIR: tmpRoot };
  try {
    return { status: 0, out: execFileSync('bash', args, { cwd: root, env, encoding: 'utf8' }) };
  } catch (error) {
    return { status: error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

test('the browser strict pass certifies a run whose test skipped, but never an all-skipped report', (t) => {
  const passAndSkip = runBrowserCampaign(t, {
    suites: [{ specs: [
      { tests: [{ results: [{ status: 'passed' }] }] },
      { tests: [{ results: [{ status: 'skipped' }] }] },
    ] }],
    errors: [],
  });
  assert.equal(passAndSkip.status, 0, `a report with one pass and one env-gated skip is a PASS: ${passAndSkip.out}`);
  assert.match(passAndSkip.out, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/, passAndSkip.out);
  // The persisted evidence must show that the strict pass covered only 1 of its 2 tests.
  const logPath = passAndSkip.out.match(/\[deflake\] evidence log: (.+)/)?.[1].trim();
  assert.ok(logPath, passAndSkip.out);
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /1 passed, 1 skipped/, `the durable log records the skip a PASS covered: ${log.slice(0, 600)}`);

  const allSkipped = runBrowserCampaign(t, {
    suites: [{ specs: [{ tests: [{ results: [{ status: 'skipped' }] }] }] }],
    errors: [],
  });
  assert.equal(allSkipped.status, 1, `an all-skipped report is never a vacuous PASS: ${allSkipped.out}`);
  assert.match(allSkipped.out, /TALLY: 0\/1 passed, 0\/1 failed, 1\/1 incomplete/, allSkipped.out);
});

test('source record updates publish old-complete bytes until one rename and new-complete bytes after it', (t) => {
  const { world, recordPath } = makeRecordWorld(t);
  const write = loadActualWriteRecord(Object.create(fs));
  const base = { schema: 1, kind: 'deflake-source-snapshot', runId: crypto.randomUUID(), state: 'preparing', active: true, closure: 'UNKNOWN', payload: 'x'.repeat(4096) };
  write(recordPath, base, true);
  assert.deepEqual(fs.readFileSync(recordPath), serialized(base), 'the first publication is the exact prepared bytes');
  assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600);

  for (const [shape, next] of [['growth', { ...base, interrupted: true }], ['shrink', { schema: 1, kind: 'deflake-source-snapshot', runId: base.runId, state: 'cleaned' }]]) {
    const previous = fs.readFileSync(recordPath);
    const nextBytes = serialized(next);
    assert.ok(shape === 'growth' ? nextBytes.length > previous.length : nextBytes.length < previous.length, `${shape} is a real ${shape} of the published record`);

    const observations = [];
    const observe = () => observations.push({
      revealed: fs.readFileSync(recordPath),
      siblings: fs.readdirSync(world).filter((name) => name !== 'source.json').map((name) => ({ name, mode: fs.lstatSync(path.join(world, name)).mode & 0o777 })),
    });
    const renames = [];
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      // A complete write may need several syscalls; force that seam locally.
      const bytes = Buffer.from(data);
      const chunk = Math.max(1, Math.floor(bytes.length / 2));
      fs.writeSync(target, bytes, 0, chunk, 0);
      observe();
      fs.writeSync(target, bytes, chunk, bytes.length - chunk, chunk);
    };
    operations.renameSync = (from, to) => { observe(); renames.push([from, to]); return fs.renameSync(from, to); };

    const oldFd = fs.openSync(recordPath, 'r');
    const oldSize = fs.fstatSync(oldFd).size;
    loadActualWriteRecord(operations)(recordPath, next);
    const readBack = Buffer.alloc(oldSize);
    assert.equal(fs.readSync(oldFd, readBack, 0, oldSize, 0), oldSize);
    fs.closeSync(oldFd);

    assert.equal(observations.length, 2, `${shape} exposes exactly the partial-write and pre-rename seams`);
    for (const row of observations) assert.deepEqual(row.revealed, previous, `the published path holds the exact previous bytes at every ${shape} seam`);
    assert.equal(observations[0].siblings.length, 1, 'exactly one same-parent temporary exists during the write');
    assert.equal(observations[0].siblings[0].mode, 0o600, 'the temporary is created private');
    assert.deepEqual(observations[1].siblings, observations[0].siblings, 'the same single temporary is still unpublished at the rename boundary');
    assert.equal(renames.length, 1, 'publication happens through exactly one rename');
    assert.equal(renames[0][1], recordPath);
    assert.equal(renames[0][0], path.join(world, observations[0].siblings[0].name), 'the renamed sibling is the created same-parent temporary');
    assert.deepEqual(fs.readFileSync(recordPath), nextBytes, `the published path is the exact new bytes after the ${shape} rename`);
    assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'no owned temporary residue remains');
    assert.deepEqual(readBack, previous, 'an already-open reader keeps the complete old bytes');
  }
});

test('source record publication refuses pre-publication faults without touching the published leaf', (t) => {
  const { world, recordPath } = makeRecordWorld(t);
  const write = loadActualWriteRecord(Object.create(fs));
  const base = { schema: 1, kind: 'deflake-source-snapshot', runId: crypto.randomUUID(), state: 'preparing', active: true, closure: 'UNKNOWN', payload: 'y'.repeat(2048) };
  const next = { ...base, interrupted: true };
  const publish = () => {
    resetWorld(world);
    write(recordPath, base, true);
    return fs.readFileSync(recordPath);
  };
  const fault = (name, code = 'EIO') => Object.assign(new Error(name), { code });

  {
    const previous = publish();
    const primary = fault('controlled temp write failure');
    let closeCount = 0; let tempFd = null;
    const operations = Object.create(fs);
    operations.openSync = (target, flag, mode) => (tempFd = fs.openSync(target, flag, mode));
    operations.closeSync = (fd) => { closeCount += 1; return fs.closeSync(fd); };
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      fs.writeSync(target, Buffer.from(data), 0, 4, 0);
      throw primary;
    };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), (error) => error === primary, 'the exact primary write failure propagates');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive a temp write failure');
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'only the call\'s own temporary is removed');
    assert.equal(closeCount, 1, 'the temp descriptor is closed exactly once');
    assert.ok(Number.isInteger(tempFd));
  }

  {
    const previous = publish();
    const primary = fault('controlled temp close failure');
    let closeCount = 0; let tempFd = null;
    const operations = Object.create(fs);
    operations.openSync = (target, flag, mode) => (tempFd = fs.openSync(target, flag, mode));
    operations.closeSync = () => { closeCount += 1; throw primary; };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), (error) => error === primary, 'the exact primary close failure propagates');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive an unconfirmed close');
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'an unconfirmed close is not publication');
    assert.equal(closeCount, 1, 'an unconfirmed close is never retried');
    if (Number.isInteger(tempFd)) fs.closeSync(tempFd); // release the descriptor the writer abandoned rather than double-closing
  }

  {
    const previous = publish();
    const primary = fault('controlled released-then-threw close failure');
    let closeCount = 0;
    const operations = Object.create(fs);
    operations.closeSync = (fd) => { closeCount += 1; fs.closeSync(fd); throw primary; };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), (error) => error === primary, 'the exact primary close failure propagates');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive a close that released before it threw');
    assert.deepEqual(fs.readdirSync(world), ['source.json']);
    assert.equal(closeCount, 1, 'a released descriptor is never closed a second time');
  }

  {
    const previous = publish();
    const primary = fault('controlled rename failure');
    let renameCount = 0;
    const operations = Object.create(fs);
    operations.renameSync = () => { renameCount += 1; throw primary; };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), (error) => error === primary, 'the exact primary rename failure propagates');
    assert.equal(renameCount, 1);
    assert.equal(fs.existsSync(recordPath), true, 'a failed rename never unlinks or rolls back the published path');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive a rename failure');
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'only the call\'s own temporary is removed');
  }

  {
    publish();
    const referent = path.join(world, 'replaced-referent');
    fs.writeFileSync(referent, 'replacement referent\n', { mode: 0o600 });
    let replaced = false;
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      fs.writeFileSync(target, data, options);
      if (!replaced) { replaced = true; fs.unlinkSync(recordPath); fs.symlinkSync(referent, recordPath); }
    };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), /source record is not an owned private file/, 'a leaf replaced before publication is refused, never adopted');
    assert.equal(fs.lstatSync(recordPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(referent, 'utf8'), 'replacement referent\n', 'the replacement is neither followed nor rewritten');
    assert.deepEqual(fs.readdirSync(world).sort(), ['replaced-referent', 'source.json'], 'the owned temporary is cleaned without touching the replacement');
  }

  {
    const previous = publish();
    const primary = fault('controlled temp write failure before cleanup');
    const cleanupFailure = fault('controlled unlink failure', 'EACCES');
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    operations.unlinkSync = () => { throw cleanupFailure; };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.ok(caught, 'a failed cleanup never reports success');
    assert.equal(caught.name, 'AggregateError');
    assert.equal(caught.errors[0], primary, 'the primary failure is retained rather than replaced');
    assert.equal(caught.errors[1], cleanupFailure, 'an uncertain cleanup stays explicit');
    assert.match(caught.message, /record temporary cleanup failed/);
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive regardless of cleanup');
    assert.equal(fs.readdirSync(world).filter((name) => name !== 'source.json').length, 1, 'an uncertain cleanup leaves its temporary rather than claiming removal');
  }

  {
    const previous = publish();
    const primary = fault('controlled identity-read failure');
    let closeCount = 0;
    const operations = Object.create(fs);
    operations.fstatSync = () => { throw primary; };
    operations.closeSync = (fd) => { closeCount += 1; return fs.closeSync(fd); };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.ok(caught, 'an identity that cannot be read is never reported as success');
    assert.equal(caught.name, 'AggregateError');
    assert.equal(caught.errors[0], primary, 'the open-success/identity-unknown primary failure comes first');
    assert.match(caught.errors[1].message, /identity unverified/, 'an unverifiable own temporary is retained as an explicit diagnostic');
    assert.equal(closeCount, 1, 'the temp descriptor is still closed exactly once when the identity cannot be read');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive an unreadable identity');
    assert.equal(fs.readdirSync(world).filter((name) => name !== 'source.json').length, 1, 'an unverifiable own temporary is never unlinked blindly');
  }

  {
    const previous = publish();
    const primary = fault('controlled temp write failure with secondary close failure');
    const closeFailure = fault('controlled cleanup close failure');
    let closeCount = 0; let tempFd = null;
    const operations = Object.create(fs);
    operations.openSync = (target, flag, mode) => (tempFd = fs.openSync(target, flag, mode));
    operations.closeSync = () => { closeCount += 1; throw closeFailure; };
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught.name, 'AggregateError');
    assert.equal(caught.errors[0], primary, 'the primary write failure still comes first');
    assert.equal(caught.errors[1], closeFailure, 'a failed cleanup close is retained, never swallowed');
    assert.equal(closeCount, 1, 'the abandoned descriptor is still closed exactly once');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive a retained close failure');
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'the verified own temporary is still cleaned');
    if (Number.isInteger(tempFd)) fs.closeSync(tempFd);
  }

  {
    const previous = publish();
    const primary = Object.freeze(fault('controlled frozen primary write failure'));
    const ownProperties = Object.getOwnPropertyNames(primary).join(',');
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    assert.throws(() => loadActualWriteRecord(operations)(recordPath, next), (error) => error === primary, 'a clean cleanup propagates a frozen primary unchanged');
    assert.equal(primary.message, 'controlled frozen primary write failure');
    assert.equal(Object.getOwnPropertyNames(primary).join(','), ownProperties, 'cleanup detail is never attached to the caller\'s primary error');
    assert.deepEqual(fs.readFileSync(recordPath), previous);
    assert.deepEqual(fs.readdirSync(world), ['source.json']);
  }

  {
    const previous = publish();
    const primary = fault('controlled write failure after temporary replacement');
    let replacement = null;
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      // Displace this call's own temporary and leave a foreign leaf at the same name.
      const [sibling] = fs.readdirSync(world).filter((name) => name !== 'source.json');
      replacement = path.join(world, sibling);
      fs.renameSync(replacement, `${replacement}.displaced`);
      fs.writeFileSync(replacement, 'foreign temporary bytes\n', { mode: 0o600 });
      throw primary;
    };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught.name, 'AggregateError', 'a replaced temporary is retained as an explicit cleanup diagnostic');
    assert.equal(caught.errors[0], primary, 'the primary failure still comes first');
    assert.match(caught.errors[1].message, /identity changed; retained/, 'the mismatch is reported, never acted on');
    assert.ok(replacement, 'the actual temp-write seam ran');
    assert.equal(fs.readFileSync(replacement, 'utf8'), 'foreign temporary bytes\n', 'a replaced leaf is never unlinked by identity-blind cleanup');
    assert.equal(fs.existsSync(`${replacement}.displaced`), true, 'the displaced own inode is left where the replacement put it');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive a replaced temporary');
  }

  {
    const previous = publish();
    let getterCalls = 0;
    const primary = new Error('hostile primary');
    Object.defineProperty(primary, 'message', { configurable: true, get() { getterCalls += 1; throw new Error('hostile message getter ran'); } });
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught, primary, 'a clean cleanup propagates the exact primary object');
    assert.equal(getterCalls, 0, 'the writer never reads an error message property');
    assert.deepEqual(fs.readFileSync(recordPath), previous);
    assert.deepEqual(fs.readdirSync(world), ['source.json']);
  }

  {
    const previous = publish();
    let getterCalls = 0;
    const primary = new Error('hostile primary');
    Object.defineProperty(primary, 'message', { configurable: true, get() { getterCalls += 1; throw new Error('hostile message getter ran'); } });
    const cleanupFailure = fault('controlled unlink failure', 'EACCES');
    const operations = Object.create(fs);
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    operations.unlinkSync = () => { throw cleanupFailure; };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught.name, 'AggregateError');
    assert.equal(caught.errors[0], primary, 'the hostile primary is retained unread, in first position');
    assert.equal(caught.errors[1], cleanupFailure);
    assert.equal(caught.message, 'record temporary cleanup failed', 'the aggregate message is a literal, never built from error properties');
    assert.equal(getterCalls, 0, 'a hostile message getter is never invoked by the aggregate');
    assert.deepEqual(fs.readFileSync(recordPath), previous);
  }

  for (const primaryKind of ['write', 'fstat']) for (const closeKind of ['before', 'after']) {
    const label = `${primaryKind} primary, cleanup close ${closeKind} the real close`;
    const previous = publish();
    const primary = fault(`controlled ${primaryKind} failure`);
    const closeFailure = fault(`controlled ${closeKind}-close failure`);
    let closeCount = 0; let tempFd = null;
    const operations = Object.create(fs);
    operations.openSync = (target, flag, mode) => (tempFd = fs.openSync(target, flag, mode));
    operations.fstatSync = (fd, options) => { if (primaryKind === 'fstat') throw primary; return fs.fstatSync(fd, options); };
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      if (primaryKind === 'write') throw primary;
      return fs.writeFileSync(target, data, options);
    };
    operations.closeSync = (fd) => { closeCount += 1; if (closeKind === 'after') fs.closeSync(fd); throw closeFailure; };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught.name, 'AggregateError', `${label}: a cleanup close failure is never swallowed`);
    assert.equal(caught.errors[0], primary, `${label}: the primary failure stays first`);
    assert.equal(caught.errors[1], closeFailure, `${label}: the secondary close failure is retained`);
    if (primaryKind === 'fstat') assert.match(caught.errors[2].message, /identity unverified/, `${label}: the unread identity is reported after the close diagnostic`);
    else assert.equal(caught.errors.length, 2, `${label}: a verified identity adds no further diagnostic`);
    assert.equal(closeCount, 1, `${label}: the abandoned descriptor is closed exactly once`);
    assert.deepEqual(fs.readFileSync(recordPath), previous, `${label}: old published bytes survive`);
    assert.equal(fs.readdirSync(world).filter((name) => name !== 'source.json').length, primaryKind === 'write' ? 0 : 1, `${label}: only a verified own temporary is cleaned`);
    if (closeKind === 'before' && Number.isInteger(tempFd)) fs.closeSync(tempFd);
  }

  {
    const above = 2n ** 53n;
    assert.equal(Number(above), Number(above + 1n), 'the trap: two distinct identities above 2^53 collapse to one Number');
    const previous = publish();
    const primary = fault('controlled write failure with a distinct identity above 2^53');
    let unlinks = 0;
    const operations = Object.create(fs);
    operations.fstatSync = (fd, options) => (options?.bigint ? { dev: above, ino: 1n } : fs.fstatSync(fd, options));
    operations.lstatSync = (target, options) => (options?.bigint ? { dev: above + 1n, ino: 1n } : fs.lstatSync(target, options));
    operations.unlinkSync = (target) => { unlinks += 1; return fs.unlinkSync(target); };
    operations.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw primary;
    };
    let caught;
    try { loadActualWriteRecord(operations)(recordPath, next); } catch (error) { caught = error; }
    assert.equal(caught.name, 'AggregateError');
    assert.equal(caught.errors[0], primary);
    assert.match(caught.errors[1].message, /identity changed; retained/, 'an exact identity difference above 2^53 is detected, not rounded away');
    assert.equal(unlinks, 0, 'no unlink is attempted for a leaf whose exact identity differs');
    assert.equal(fs.readdirSync(world).filter((name) => name !== 'source.json').length, 1, 'the unverified leaf is retained');
    assert.deepEqual(fs.readFileSync(recordPath), previous, 'old published bytes survive');

    const exact = publish();
    const exactPrimary = fault('controlled write failure with a matching identity above 2^53');
    let exactUnlinks = 0;
    const matching = Object.create(fs);
    matching.fstatSync = (fd, options) => (options?.bigint ? { dev: above, ino: 1n } : fs.fstatSync(fd, options));
    matching.lstatSync = (target, options) => (options?.bigint ? { dev: above, ino: 1n } : fs.lstatSync(target, options));
    matching.unlinkSync = (target) => { exactUnlinks += 1; return fs.unlinkSync(target); };
    matching.writeFileSync = (target, data, options) => {
      if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
      throw exactPrimary;
    };
    let exactCaught;
    try { loadActualWriteRecord(matching)(recordPath, next); } catch (error) { exactCaught = error; }
    assert.equal(exactCaught, exactPrimary, 'an exact BigInt identity match still cleans and propagates the primary unchanged');
    assert.equal(exactUnlinks, 1, 'the exact-identity own temporary is unlinked');
    assert.deepEqual(fs.readdirSync(world), ['source.json'], 'no residue remains after an exact-identity cleanup');
    assert.deepEqual(fs.readFileSync(recordPath), exact, 'old published bytes survive the exact-identity cleanup');
  }
});

test('source record publication refuses unsafe update leaves and exclusive first-create collisions', (t) => {
  const { world, recordPath } = makeRecordWorld(t);
  const write = loadActualWriteRecord(Object.create(fs));
  const base = { schema: 1, kind: 'deflake-source-snapshot', runId: crypto.randomUUID(), state: 'preparing', payload: 'z'.repeat(1024) };
  const next = { ...base, state: 'prepared' };

  for (const kind of ['regular', 'symlink']) {
    resetWorld(world);
    const referent = path.join(world, 'referent');
    fs.writeFileSync(referent, 'referent bytes\n', { mode: 0o600 });
    if (kind === 'regular') fs.writeFileSync(recordPath, 'occupied bytes\n', { mode: 0o600 });
    else fs.symlinkSync(referent, recordPath);
    assert.throws(() => write(recordPath, base, true), (error) => error.code === 'EEXIST', `an occupied ${kind} initial path is a collision, never adopted`);
    assert.equal(fs.readFileSync(referent, 'utf8'), 'referent bytes\n', 'the collided referent keeps its bytes');
    if (kind === 'regular') assert.equal(fs.readFileSync(recordPath, 'utf8'), 'occupied bytes\n');
    else assert.equal(fs.lstatSync(recordPath).isSymbolicLink(), true, 'the collided link is left exactly as found');
  }

  const unsafe = [
    { kind: 'missing', setup: () => {}, expected: (error) => error.code === 'ENOENT', verify: () => assert.equal(fs.existsSync(recordPath), false, 'a missing leaf is never recreated') },
    { kind: 'directory', setup: () => fs.mkdirSync(recordPath), expected: /source record is not an owned private file/, verify: () => assert.equal(fs.statSync(recordPath).isDirectory(), true, 'the refused directory is left exactly as found') },
    { kind: 'symlink', setup: () => fs.symlinkSync(path.join(world, 'referent'), recordPath), expected: /source record is not an owned private file/, verify: () => assert.equal(fs.lstatSync(recordPath).isSymbolicLink(), true, 'the refused link is left exactly as found') },
    { kind: 'unsafe mode', setup: () => { fs.writeFileSync(recordPath, 'unsafe mode\n'); fs.chmodSync(recordPath, 0o644); }, expected: /source record is not an owned private file/, verify: () => assert.equal(fs.statSync(recordPath).mode & 0o777, 0o644, 'an unsafe mode is refused, never repaired') },
  ];
  for (const { kind, setup, expected, verify } of unsafe) {
    resetWorld(world);
    setup();
    let opened = 0; let naming = 0;
    const operations = Object.create(fs);
    operations.openSync = (target, flag, mode) => { opened += 1; return fs.openSync(target, flag, mode); };
    const update = loadActualWriteRecord(operations, () => { naming += 1; return crypto.randomUUID(); });
    assert.throws(() => update(recordPath, next), expected, `an update onto a ${kind} leaf is refused`);
    assert.equal(opened, 0, `the ${kind} leaf is refused before any temporary is opened`);
    assert.equal(naming, 0, `the ${kind} leaf is refused before a temporary name is chosen`);
    verify();
  }

  // The sibling name comes from the module's own crypto import; pinning it in the
  // sandbox makes a file planted at that exact name a deterministic collision.
  resetWorld(world);
  write(recordPath, base, true);
  const observed = [];
  const operations = Object.create(fs);
  operations.writeFileSync = (target, data, options) => {
    if (typeof target !== 'number') return fs.writeFileSync(target, data, options);
    observed.push(...fs.readdirSync(world).filter((name) => name !== 'source.json'));
    return fs.writeFileSync(target, data, options);
  };
  const update = loadActualWriteRecord(operations, () => '00000000-0000-4000-8000-000000000000');
  update(recordPath, next);
  assert.equal(observed.length, 1, 'the update wrote through exactly one same-parent temporary');
  const published = fs.readFileSync(recordPath);
  fs.writeFileSync(path.join(world, observed[0]), 'foreign temporary bytes\n', { mode: 0o600 });
  assert.throws(() => update(recordPath, base), (error) => error.code === 'EEXIST', 'an occupied temporary name is a collision, never adopted');
  assert.equal(fs.readFileSync(path.join(world, observed[0]), 'utf8'), 'foreign temporary bytes\n', 'a collided sibling is never removed by this call');
  assert.deepEqual(fs.readFileSync(recordPath), published, 'the published leaf is unchanged by a temporary collision');
});

// ---------------------------------------------------------------------------
// The completed-history capture contract:
// the completed-history archive as a SHELL-CAMPAIGN property -- the frozen
// owner's capture verb after each strict PASS, the seal after the final source checks,
// and completion only from cleanup's own successful Git removal. HOME and
// XDG_STATE_HOME are private per fixture (tests/helpers/deflake-fixture.js); nothing
// here mutates process.env, and the producer stays the labelled synthetic one.
// ---------------------------------------------------------------------------

function sha256Hex(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

test('a two-attempt strict campaign archives contiguous attempts and reads offline after relocation', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  fixture.args[2] = '2';
  const result = runDeflake(fixture);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /TALLY: 2\/2 passed, 0\/2 failed, 0\/2 incomplete/);
  // The settled campaign discarded its temporary record root, so this test reads the
  // durable facts it published -- its owned evidence log and the identity it printed -- and
  // never the record object itself.
  const campaign = settledCampaign(result.out, fixture);
  const campaignRoot = deflakeCampaignRoot(fixture, campaign.source.runId);

  // The archive is this run's own history record...
  assert.equal(campaign.source.selectedFile, path.join(CTM_DIR, 'tests', 'sample.test.js'),
    'the source provenance names the one executed file');
  assert.equal(fs.statSync(campaignRoot).isDirectory(), true, 'the archive is published under this run\'s own identity');
  const sealBytes = fs.readFileSync(path.join(campaignRoot, 'seal.json'));
  const sealJson = JSON.parse(sealBytes.toString('utf8'));
  assert.equal(sealJson.runId, campaign.source.runId, 'the sealed campaign records its archive identity');
  const completed = publishedCompletion(result.out);
  assert.equal(completed.manifestPath, path.join(campaignRoot, 'completed.json'),
    'a sealed campaign that really cleaned publishes this run\'s own completion marker');

  // ...and the OLD settled-campaign cleanup is untouched: snapshot released, temporary tuple
  // pruned, both strict attempts still recorded in the campaign body.
  assert.equal(campaign.runs, 2, 'both strict attempts stay bound to the campaign');
  const worktrees = path.join(fixture.root, '.worktrees');
  assert.deepEqual(fs.existsSync(worktrees) ? fs.readdirSync(worktrees).filter((name) => name.startsWith('deflake-snapshot-')) : [],
    [], 'the frozen checkout was released');
  assert.deepEqual(perRunTemporaries(fixture.tmpRoot), [], 'the settled campaign pruned its temporary tuple');

  // Contiguous, complete attempt directories: no gap, no extra ordinal.
  assert.deepEqual(fs.readdirSync(path.join(campaignRoot, 'attempts')).sort(), ['1', '2']);
  for (const ordinal of ['1', '2']) {
    const directory = path.join(campaignRoot, 'attempts', ordinal);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700, `attempt ${ordinal} is a private directory`);
    for (const member of ['source.json', 'receipt.json', 'output.log', 'selected.bin', 'capture.json']) {
      const stat = fs.lstatSync(path.join(directory, member));
      assert.equal(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o600, true, `attempt ${ordinal} retains a private ${member}`);
    }
  }
  const captures = ['1', '2'].map((ordinal) => JSON.parse(fs.readFileSync(path.join(campaignRoot, 'attempts', ordinal, 'capture.json'), 'utf8')));
  assert.deepEqual(captures.map((capture) => capture.ordinal), [1, 2]);
  assert.equal(new Set(captures.map((capture) => capture.runId)).size, 1, 'every capture carries the one run identity');
  assert.equal(captures.every((capture) => capture.originalSelectedPath.endsWith(campaign.source.selectedFile)), true,
    'each capture keeps its own original execution path');
  assert.equal(sealJson.expectedAttempts, 2);
  const completedJson = JSON.parse(fs.readFileSync(path.join(campaignRoot, 'completed.json'), 'utf8'));
  assert.equal(completedJson.expectedAttempts, 2);
  assert.equal(completedJson.sealDigest, sha256Hex(sealBytes));
  assert.equal(completedJson.cleanupObserved.snapshotAbsent, true);
  assert.equal(completedJson.cleanupObserved.recordState, 'cleaned');
  assert.equal(sha256Hex(fs.readFileSync(completed.manifestPath)), completed.manifestDigest);
  // No raw private payload is checked into the campaign's own checkout.
  assert.equal(campaignRoot.startsWith(fs.realpathSync(fixture.root) + path.sep), false, 'the archive lives outside the campaign checkout');

  // Offline read once the archive has moved and the settled campaign has pruned its raw
  // tuple and released its snapshot. The fixture ORIGIN checkout is still present here
  // (nothing in this test moves it), so this is deliberately not a claim that every
  // original source path is gone.
  const relocated = path.join(fixture.tmpRoot, 'relocated-shell-campaign');
  fs.renameSync(campaignRoot, relocated);
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const read = inspectCompletedCampaign(path.join(relocated, 'completed.json'), { expectedDigest: completed.manifestDigest });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.kind, 'CAPTURED_HISTORY');
  assert.equal(read.runId, campaign.source.runId);
  assert.equal(read.sourceTree, campaign.source.sourceTree);
  assert.equal(read.selectedFile, campaign.source.selectedFile);
  assert.equal(read.attempts, 2);
  assert.equal(read.authority, 'historical-only');
  assert.equal(/(?:PASS|CACHED|FAIL)/.test(JSON.stringify(read)), false, 'a historical read is never a native verdict');
});

test('a capture refusal blocks the campaign before raw pruning and publishes no completion', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  // An unsafe existing state component: a regular file where the private state directory
  // belongs. The owner must refuse it -- never replace, chmod or adopt it.
  const foreign = path.join(fixture.stateHome, 'ctm-memda');
  fs.writeFileSync(foreign, 'not a directory\n');
  const result = runDeflake(fixture);
  assert.notEqual(result.status, 0, `a refused capture must block the campaign: ${result.out}`);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/, 'a refused capture never qualifies');
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(record.historyRoot, undefined, 'the refused capture records no archive root');
  assert.equal(record.historyCompleted, undefined, 'the refused capture publishes no completion');
  assert.equal(record.evidence.length, 1);
  // The temporary diagnostic tuple is retained: pruning happens only after every check.
  for (const [label, raw] of [['run log', record.evidence[0].runLog], ['run result', record.evidence[0].runResult]]) {
    const stat = fs.lstatSync(raw);
    assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `a refused capture retains its ${label}`);
    assert.equal(fs.readFileSync(raw).length > 0, true, `the retained ${label} is readable`);
  }
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'not a directory\n', 'an unsafe existing state path is never replaced or adopted');
  // The planted foreign file IS a leaf of the state root, so the claim is not "no leaves":
  // it is that the refused capture published nothing beside it.
  assert.deepEqual(listDeflakeArchiveLeaves(fixture.stateHome), ['ctm-memda'],
    'the refused capture published no archive leaf beside the planted foreign file');
});

test('a cleanup refusal keeps the sealed archive and publishes no completion', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const shimDir = path.join(fixture.tmpRoot, 'archive-git-shim');
  fs.mkdirSync(shimDir);
  const gitBinary = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/bash\ncase "$*" in *'worktree remove'*) echo 'controlled cleanup IO failure' >&2; exit 86;; esac\nexec ${JSON.stringify(gitBinary)} "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'git'), 0o755);
  const result = runDeflake(fixture, { PATH: `${shimDir}:${fixture.env.PATH}` });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /snapshot cleanup failed/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/);
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const campaignRoot = deflakeCampaignRoot(fixture, record.runId);

  // The sealed campaign is real; only its completion may not exist.
  assert.equal(record.historyRoot, campaignRoot);
  assert.equal(record.historySeal.root, campaignRoot, 'the seal precedes the cleanup it completes');
  assert.equal(record.historyCompleted, undefined, 'a refused cleanup never publishes completion');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false);
  assert.deepEqual(listDeflakeArchiveLeaves(fixture.stateHome).filter((leaf) => leaf.endsWith('completed.json')), [],
    'no completed marker anywhere under the state root');
  for (const member of ['seal.json', path.join('attempts', '1', 'capture.json'), path.join('attempts', '1', 'receipt.json')]) {
    assert.equal(fs.lstatSync(path.join(campaignRoot, member)).isFile(), true, `the sealed archive keeps ${member}`);
  }
  // The snapshot and the temporary tuple the refusal names are both retained.
  assert.equal(fs.existsSync(record.snapshotRoot), true, 'a refused cleanup retains its owned tree');
  for (const [label, raw] of [['run log', record.evidence[0].runLog], ['run result', record.evidence[0].runResult]]) {
    const stat = fs.lstatSync(raw);
    assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `a refused cleanup retains its ${label}`);
  }
});

test('failed, incomplete and interrupted campaigns publish no archive', async (t) => {
  // (1) A genuinely failing runner: a failure is repeatable evidence, never a capture.
  const failing = makeDeflakeFixture(t, "require('node:fs').appendFileSync(process.env.DEFLAKE_ATTEMPTS, 'attempt\\n'); process.exit(23);\n");
  const failed = runDeflake(failing, { DEFLAKE_ATTEMPTS: path.join(failing.tmpRoot, 'attempts') });
  assert.notEqual(failed.status, 0, failed.out);
  assert.match(failed.out, /TALLY: 0\/1 passed, 1\/1 failed, 0\/1 incomplete/);
  // Even a failing campaign settles and discards its temporary record, so the durable
  // facts here are the ones it published: its owned log/tally (asserted by the helper) and the
  // absence of both a completion line and any archive root for its own run identity.
  const failedCampaign = settledCampaign(failed.out, failing);
  assert.doesNotMatch(failed.out, /\[deflake\] completed campaign \(historical-only\):/, 'a failed campaign publishes no completion');
  assert.equal(fs.existsSync(deflakeCampaignRoot(failing, failedCampaign.source.runId)), false, 'a failed campaign records no archive root');
  assert.deepEqual(archiveLeaves(failing.stateHome), [], 'a failed campaign publishes no archive');

  // (2) An INCOMPLETE strict attempt: an exit-0 run whose proof the strict verb refuses.
  const incomplete = makeDeflakeFixture(t, makeMutatingRunner((receipt) => { receipt.tests[0].cached = true; }));
  const incompleteResult = runDeflake(incomplete);
  assert.notEqual(incompleteResult.status, 0, incompleteResult.out);
  assert.match(incompleteResult.out, /run 1\/1: INCOMPLETE/);
  const incompleteCampaign = settledCampaign(incompleteResult.out, incomplete);
  assert.doesNotMatch(incompleteResult.out, /\[deflake\] completed campaign \(historical-only\):/, 'an incomplete campaign publishes no completion');
  assert.equal(fs.existsSync(deflakeCampaignRoot(incomplete, incompleteCampaign.source.runId)), false, 'an incomplete campaign records no archive root');
  assert.deepEqual(archiveLeaves(incomplete.stateHome), [], 'an incomplete campaign publishes no archive');

  // (3) An interrupted campaign: the owned helper is signalled mid-attempt, then released.
  const interrupted = makeDeflakeFixture(t, `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.DEFLAKE_READY, 'ready\\n');
    require('${RUNNER_TO_SCRIPTS}/wait-for').waitFor(() => fs.existsSync(process.env.DEFLAKE_RELEASE), { label: 'archive interrupt release' }).then(() => {
      ${SYNTHETIC_DEFLAKE_RUNNER}
    }).catch((error) => { console.error(error.message); process.exitCode = 1; });
  `);
  const ready = path.join(interrupted.tmpRoot, 'ready');
  const release = path.join(interrupted.tmpRoot, 'release');
  let output = '';
  const child = spawn('bash', interrupted.args, { cwd: interrupted.root, env: { ...interrupted.env, DEFLAKE_READY: ready, DEFLAKE_RELEASE: release } });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code)); });
  let interruptedRecordPath;
  try {
    await waitFor(() => fs.existsSync(ready), { label: 'owned attempt ready' });
    interruptedRecordPath = output.match(/\[deflake\] source records: (.+)/)?.[1];
    assert.ok(interruptedRecordPath, output);
    const record = JSON.parse(fs.readFileSync(interruptedRecordPath, 'utf8'));
    assert.equal(processStart(record.registry.ownerPid), record.registry.ownerStart, "only this owned helper's verified birth permits its controlled interrupt");
    process.kill(record.registry.ownerPid, 'SIGTERM');
    await waitFor(() => JSON.parse(fs.readFileSync(interruptedRecordPath, 'utf8')).interrupted === true, { label: 'owned helper interrupted' });
  } finally {
    fs.writeFileSync(release, 'release\n');
    await closed;
  }
  assert.notEqual(await closed, 0, output);
  assert.doesNotMatch(output, /evidence string for quarantine\.json/, 'an interrupted campaign never qualifies');
  const interruptedRecord = JSON.parse(fs.readFileSync(interruptedRecordPath, 'utf8'));
  // An interrupt exits before the settled cleanup, so its record is retained and readable --
  // but no completion line is ever published for it.
  assert.doesNotMatch(output, /\[deflake\] completed campaign \(historical-only\):/, 'an interrupted campaign publishes no completion');
  assert.equal(interruptedRecord.historyCompleted, undefined);
  assert.equal(fs.existsSync(interruptedRecord.snapshotRoot), true, 'an interrupt never deletes a campaign tree');
  assert.deepEqual(listDeflakeArchiveLeaves(interrupted.stateHome), [], 'an interrupted campaign publishes no archive');
});
