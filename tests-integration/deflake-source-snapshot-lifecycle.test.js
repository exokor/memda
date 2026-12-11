'use strict';
// Snapshot lifecycle cases, partitioned out of
// tests-integration/deflake-source-integrity.test.js (TM-4: 75 s per integration file). Every test
// name, assertion and fixture behaviour is preserved verbatim, and the liveness question is still
// answered by real processes and real Git: no process, lock or path here is mocked.
// @test-inputs: ../tools/deflake-source-snapshot.js ../tools/deflake-source-pin.js ../tools/wait-for.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { sh, gitEnvFor, makeDeflakeFixture, runDeflake, PASSING_DEFLAKE_RUNNER, deflakeCampaignRoot, CTM_DIR, RUNNER_TO_SCRIPTS } = require('../tests/helpers/deflake-fixture');
const { runOwnedCapturedWorld, runFrozenVerb, SOURCE_PIN_UNVERIFIED, sourcePinRef, sourcePinIdentity, sealCapturedWorld, assertSealedSourcePin } = require('../tests/helpers/deflake-source-world');

// ---------------------------------------------------------------------------
// The temp-leaks follow-ups: the snapshot's owner identity lives in Git's OWN worktree lock, a reaper
// collects the snapshots of a repository whose owner is provably gone, and a settled
// campaign discards its temporary record root.
//
// The liveness question is answered by real processes and real Git: no process, lock or
// path here is mocked. Where a verdict needs an answer the host cannot give (no lsof, a
// foreign clock) the test injects it through the module's own documented options.
// ---------------------------------------------------------------------------
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { waitFor } = require('../tools/wait-for');
const { processStart } = require('../tools/test-broker-context');
const { reap, lockReason, collectClosureEvidence, registryGroupIds } = require('../tools/deflake-source-snapshot');

const SNAPSHOT_HELPER = 'deflake-source-snapshot.js';
// A pid no live process can hold: macOS caps pids at 99998, so `ps -p 4194303` cannot answer.
const DEAD_PID = 4194303;
const DEAD_START = 'Thu Jan  1 00:00:00 1970';
const SNAPSHOT_IDENTITY = (runId) => `deflake immutable source snapshot ${runId} (temporary, unreferenced)`;

// A fixture runner that parks mid-attempt until the test releases it, so a campaign can be
// inspected (and killed) while its snapshot is genuinely in use.
const PARKED_PASSING_RUNNER = `
  const fs = require('node:fs');
  fs.writeFileSync(process.env.DEFLAKE_READY, 'ready\\n');
  require('${RUNNER_TO_SCRIPTS}/wait-for').waitFor(() => fs.existsSync(process.env.DEFLAKE_RELEASE), { timeoutMs: 30000, label: 'fixture release' }).then(() => {
    ${PASSING_DEFLAKE_RUNNER}
  }).catch((error) => { console.error(error.message); process.exitCode = 1; });
`;

function fixtureGit(fixture, args, extraEnv = {}) {
  return execFileSync('git', ['-C', fixture.root, ...args], { env: { ...sanitizedGitEnv(), ...extraEnv }, encoding: 'utf8' });
}

function runSnapshotCli(fixture, args) {
  const result = spawnSync('node', [path.join(fixture.scripts, SNAPSHOT_HELPER), ...args], { cwd: fixture.root, env: fixture.env, encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

// The test's own read of Git's porcelain list: `worktree <path>` plus the entry's `locked` line.
function porcelainEntries(fixture) {
  const entries = [];
  for (const line of fixtureGit(fixture, ['worktree', 'list', '--porcelain']).split('\n')) {
    if (line.startsWith('worktree ')) entries.push({ path: line.slice('worktree '.length), locked: null });
    else if (line === 'locked') entries[entries.length - 1].locked = '';
    else if (line.startsWith('locked ')) entries[entries.length - 1].locked = line.slice('locked '.length);
  }
  return entries;
}

// One registered worktree under .worktrees/, whose HEAD message is the deflake identity for
// `runId` (or `head` when the caller wants a foreign commit), optionally locked with `reason`.
function addSnapshotWorktree(fixture, { name, runId, reason, head }) {
  const tree = fixtureGit(fixture, ['rev-parse', 'HEAD^{tree}']).trim();
  const commit = head || execFileSync('git', ['-C', fixture.root, 'commit-tree', tree, '-p', 'HEAD', '-m', SNAPSHOT_IDENTITY(runId)], {
    env: { ...sanitizedGitEnv(), GIT_AUTHOR_NAME: 'Deflake snapshot', GIT_AUTHOR_EMAIL: 'deflake@localhost', GIT_COMMITTER_NAME: 'Deflake snapshot', GIT_COMMITTER_EMAIL: 'deflake@localhost' },
    encoding: 'utf8',
  }).trim();
  const snapshot = path.join(fixture.root, '.worktrees', name);
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  fixtureGit(fixture, ['worktree', 'add', '--detach', '--quiet', ...(reason === undefined ? [] : ['--lock', '--reason', reason]), snapshot, commit]);
  // Git records the CANONICAL path it created (macOS /var -> /private/var), and that is the path
  // `git worktree list --porcelain` reports -- so that is the path a caller can compare against.
  return fs.realpathSync(snapshot);
}

test('a campaign locks its snapshot to the shell owner, then releases it and discards the settled record', async (t) => {
  const fixture = makeDeflakeFixture(t, PARKED_PASSING_RUNNER);
  const ready = path.join(fixture.tmpRoot, 'ready');
  const release = path.join(fixture.tmpRoot, 'release');
  let output = '';
  const child = spawn('bash', fixture.args, { cwd: fixture.root, env: { ...fixture.env, DEFLAKE_READY: ready, DEFLAKE_RELEASE: release } });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code)); });
  let record; let recordPath; let ownerStart; let status;
  try {
    await waitFor(() => fs.existsSync(ready), { label: 'parked fixture attempt' });
    recordPath = output.match(/\[deflake\] source records: (.+)/)?.[1];
    assert.ok(recordPath, output);
    record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    ownerStart = processStart(child.pid);
    assert.ok(ownerStart, 'the campaign shell is a live process while its snapshot is in use');
    // The record names the OWNER (the deflake.sh shell, not the $(...) subshell).
    assert.equal(record.ownerPid, child.pid, output);
    assert.equal(record.ownerStart, ownerStart, output);
    const entry = porcelainEntries(fixture).find((candidate) => candidate.path === record.snapshotRoot);
    assert.ok(entry, `the snapshot is registered: ${output}`);
    assert.equal(entry.locked, lockReason(record.runId, child.pid, ownerStart), 'the snapshot carries its owner in Git\'s own lock');
    // Every prepare reaps first, and says so, even when it collects nothing.
    assert.match(output, /\[deflake\] reap: removed 0, kept 0, records discarded 0/, output);
  } finally {
    fs.writeFileSync(release, 'release\n');
    status = await closed;
  }
  // A settled campaign ends with the snapshot unregistered and its record root gone.
  assert.equal(status, 0, output);
  assert.match(output, /TALLY: 1\/1 passed/);
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the released snapshot directory is gone');
  assert.equal(fs.existsSync(recordPath), false, 'the settled record root is discarded');
  assert.equal(porcelainEntries(fixture).some((candidate) => candidate.path === record.snapshotRoot), false, 'the snapshot is unregistered');
});

// A campaign killed mid-attempt: its shell dies without its EXIT trap, so the snapshot stays
// registered and locked, and nothing has collected it yet.
async function killCampaignMidAttempt(fixture) {
  const ready = path.join(fixture.tmpRoot, 'ready');
  const release = path.join(fixture.tmpRoot, 'release');
  let output = '';
  const child = spawn('bash', fixture.args, { cwd: fixture.root, env: { ...fixture.env, DEFLAKE_READY: ready, DEFLAKE_RELEASE: release } });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code)); });
  await waitFor(() => fs.existsSync(ready), { label: 'parked fixture attempt' });
  const recordPath = output.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, output);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  process.kill(child.pid, 'SIGKILL');
  await closed;
  // Release the parked attempt so the runner and its frozen helper finish on their own; its
  // record then publishes the closure the reaper reads.
  fs.writeFileSync(release, 'release\n');
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(recordPath, 'utf8')).closure === 'DEAD';
    } catch { return false; }
  }, { label: 'killed campaign closure' });
  return { output, recordPath, record };
}

test('a killed campaign keeps its locked snapshot, and the next prepare collects it once nothing holds a cwd there', async (t) => {
  const fixture = makeDeflakeFixture(t, PARKED_PASSING_RUNNER);
  const { recordPath, record } = await killCampaignMidAttempt(fixture);
  // The kill left the snapshot registered and locked: the shell died, nothing unlocked it.
  assert.equal(fs.existsSync(record.snapshotRoot), true, 'SIGKILL never removes a campaign tree');
  assert.equal(porcelainEntries(fixture).find((candidate) => candidate.path === record.snapshotRoot)?.locked, lockReason(record.runId, record.ownerPid, record.ownerStart));
  // A record that is not settled is not evidence of a settled campaign either: refuse it.
  const refused = runSnapshotCli(fixture, ['discard', recordPath]);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /not settled/);
  assert.equal(fs.existsSync(recordPath), true, 'a refused discard retains the record');

  // A process with a cwd inside the snapshot is a live user of it, so the owner's death is not
  // enough on its own: the reap keeps it and says why.
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: path.join(record.snapshotRoot, CTM_DIR), stdio: 'ignore' });
  try {
    const inUse = runSnapshotCli(fixture, ['reap', fixture.root]);
    assert.equal(inUse.status, 0, inUse.out);
    assert.match(inUse.out, /\[deflake\] reap: removed 0, kept 1 \(cwd-in-use 1\)/, inUse.out);
    assert.equal(fs.existsSync(record.snapshotRoot), true, 'a snapshot in use is never removed');
  } finally {
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.once('exit', resolve));
  }

  // The next prepare in the same repository reaps FIRST, so the killed campaign's snapshot
  // is collected by the campaign that follows it -- no scheduler, no separate sweep.
  const released = path.join(fixture.tmpRoot, 'second-release');
  fs.writeFileSync(released, 'release\n');
  const second = spawnSync('bash', fixture.args, {
    cwd: fixture.root,
    env: { ...fixture.env, DEFLAKE_READY: path.join(fixture.tmpRoot, 'second-ready'), DEFLAKE_RELEASE: released },
    encoding: 'utf8',
  });
  const secondOut = `${second.stdout || ''}${second.stderr || ''}`;
  assert.equal(second.status, 0, secondOut);
  assert.match(secondOut, /\[deflake\] reap: removed 1, kept 0, records discarded 0/, secondOut);
  assert.match(secondOut, /TALLY: 1\/1 passed/, secondOut);
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the dead owner\'s snapshot is collected by the next prepare');
  assert.equal(porcelainEntries(fixture).some((candidate) => candidate.path === record.snapshotRoot), false, 'and unregistered');
  assert.equal(fs.existsSync(recordPath), true, 'a killed campaign\'s own record is not a settled record');
});

test('reap keeps live owners, foreign locks and foreign worktrees, and refuses an identity it cannot match', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const liveRunId = crypto.randomUUID();
  const live = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Live01', runId: liveRunId, reason: lockReason(liveRunId, process.pid, processStart(process.pid)) });
  const foreign = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Frgn02', runId: crypto.randomUUID(), reason: 'locked by another tool' });
  // The commit subject names one run and the lock names another: the lock may not contradict the
  // identity Git recorded, and neither may be assumed to belong to this run.
  const mismatchIdentity = crypto.randomUUID();
  const mismatch = addSnapshotWorktree(fixture, {
    name: 'deflake-snapshot-Mism03', runId: mismatchIdentity,
    reason: lockReason(crypto.randomUUID(), DEAD_PID, DEAD_START),
  });
  const outsider = addSnapshotWorktree(fixture, { name: 'push-failure-integrated-abc', runId: crypto.randomUUID() });
  const shortName = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-abc', runId: crypto.randomUUID() });

  const result = reap(fixture.root, { processStart, cwdUsers: () => [] });
  assert.deepEqual(result.removed, []);
  const reasons = Object.fromEntries(result.kept.map(({ path: keptPath, reason }) => [keptPath, reason]));
  assert.equal(reasons[live], 'live-owner', 'the test process is a live owner');
  assert.equal(reasons[foreign], 'foreign-lock');
  assert.equal(reasons[mismatch], 'identity-mismatch');
  assert.equal(Object.hasOwn(reasons, outsider), false, 'a non-snapshot worktree is never a candidate');
  assert.equal(Object.hasOwn(reasons, shortName), false, 'a snapshot name that is not a 6-character suffix is never a candidate');
  for (const kept of [live, foreign, mismatch, outsider, shortName]) assert.equal(fs.existsSync(kept), true);
});

test('an unlocked legacy snapshot is reaped past 24 h, kept while young, and kept when the cwd answer is unknown', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const old = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Old001', runId: crypto.randomUUID() });
  const young = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Yng002', runId: crypto.randomUUID() });
  const unknown = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Unk003', runId: crypto.randomUUID() });
  const now = Date.now();
  fs.utimesSync(old, new Date(now - 25 * 60 * 60 * 1000), new Date(now - 25 * 60 * 60 * 1000));
  fs.utimesSync(unknown, new Date(now - 25 * 60 * 60 * 1000), new Date(now - 25 * 60 * 60 * 1000));
  fs.utimesSync(young, new Date(now - 60 * 60 * 1000), new Date(now - 60 * 60 * 1000));

  // No cwd answer at all: every candidate that reached the question is kept, never removed.
  const blind = reap(fixture.root, { now, cwdUsers: () => null });
  assert.deepEqual(blind.removed, []);
  const blindReasons = Object.fromEntries(blind.kept.map(({ path: keptPath, reason }) => [keptPath, reason]));
  assert.equal(blindReasons[old], 'cwd-unknown');
  assert.equal(blindReasons[unknown], 'cwd-unknown');
  assert.equal(blindReasons[young], 'young-legacy', 'the legacy floor is decided before the cwd question');
  for (const kept of [old, young, unknown]) assert.equal(fs.existsSync(kept), true);

  const result = reap(fixture.root, { now, cwdUsers: () => [] });
  assert.deepEqual([...result.removed].sort(), [old, unknown].sort());
  assert.deepEqual(result.kept, [{ path: young, reason: 'young-legacy' }]);
  for (const removed of [old, unknown]) {
    assert.equal(fs.existsSync(removed), false);
    assert.equal(porcelainEntries(fixture).some((candidate) => candidate.path === removed), false);
  }
  assert.equal(fs.existsSync(young), true);
});

test('--dry-run reports the same verdict as a real reap, and removes nothing', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  // A real orphan: the identity Git recorded and the lock's owner agree, and that owner is gone.
  const runId = crypto.randomUUID();
  const stale = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Dry001', runId, reason: lockReason(runId, DEAD_PID, DEAD_START) });

  const dry = runSnapshotCli(fixture, ['reap', fixture.root, '--dry-run']);
  assert.equal(dry.status, 0, dry.out);
  const line = dry.out.trim().split('\n').at(-1);
  assert.equal(line, '[deflake] reap: removed 1, kept 0, records discarded 0', dry.out);
  assert.equal(fs.existsSync(stale), true, '--dry-run removes nothing');
  assert.equal(typeof porcelainEntries(fixture).find((candidate) => candidate.path === stale)?.locked, 'string', '--dry-run leaves the lock in place');

  // tools/deflake.sh --reap [--dry-run] is the same verb through the campaign entry point.
  const shellDry = spawnSync('bash', [fixture.args[0], '--reap', '--dry-run'], { cwd: fixture.root, env: fixture.env, encoding: 'utf8' });
  assert.equal(shellDry.status, 0, `${shellDry.stdout}${shellDry.stderr}`);
  assert.match(shellDry.stderr, /\[deflake\] reap: removed 1, kept 0, records discarded 0/);
  assert.equal(fs.existsSync(stale), true);
  assert.equal(spawnSync('bash', [fixture.args[0], '--dry-run'], { cwd: fixture.root, env: fixture.env, encoding: 'utf8' }).status, 2, '--dry-run is only meaningful with --reap');

  const real = runSnapshotCli(fixture, ['reap', fixture.root]);
  assert.equal(real.status, 0, real.out);
  assert.equal(real.out.trim().split('\n').at(-1), line, 'the dry run prints the verdict the real run prints');
  assert.equal(fs.existsSync(stale), false);
  assert.equal(porcelainEntries(fixture).some((candidate) => candidate.path === stale), false);
});

test('a reap reports exactly one verdict line through its own logger and collects a dead-owner snapshot', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const runId = crypto.randomUUID();
  const stale = addSnapshotWorktree(fixture, { name: 'deflake-snapshot-Gone04', runId, reason: lockReason(runId, DEAD_PID, DEAD_START) });
  const lines = [];
  // The records count is host state (os.tmpdir()), not fixture state: this test owns the
  // verdict shape, the removal and the single-line contract, not somebody else's records.
  const result = reap(fixture.root, { cwdUsers: () => [], log: (line) => lines.push(line) });
  assert.deepEqual(result.removed, [stale]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[deflake\] reap: removed 1, kept 0, records discarded \d+$/);
  assert.equal(fs.existsSync(stale), false);
});

// ---------------------------------------------------------------------------
// Snapshot RETIREMENT (cleanup). Moved here with its cases from
// tests-integration/deflake-source-integrity.test.js: this suite owns worktree retirement, and
// the integrity suite was over the TM-4 per-file headroom. Every test name, assertion and
// fixture behaviour is preserved verbatim; the seal/claim half of the retirement contract stays
// in the integrity suite.
// ---------------------------------------------------------------------------

// Rewrite ONE record's `historySourcePin` field to the given value, preserving everything else
// about the record: the malformed-descriptor and property-order cases below are record-level
// mutations, so they can only be about the descriptor itself.
function writePinField(recordPath, value) {
  const next = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  next.historySourcePin = value;
  fs.writeFileSync(recordPath, `${JSON.stringify(next, null, 2)}\n`);
}

test('cleanup retains a sealed snapshot when its source pin is missing or replaced', (t) => {
  // (0) POSITIVE CONTROL: a captured + sealed world whose pin is intact cleans up exactly as
  // before, so no refusal below can be satisfied by a generic Git or harness failure here.
  const control = runOwnedCapturedWorld(t);
  assert.equal(sealCapturedWorld(control).seal.status, 0, 'the positive control campaign seals');
  const controlRecord = assertSealedSourcePin(control, 'positive control');
  // PROPERTY-ORDER POSITIVE: the same four exact fields written in a DIFFERENT key order are the
  // same descriptor -- identity is the field values, never the JSON property order -- so this
  // control must still clean up.
  const controlPin = controlRecord.historySourcePin;
  writePinField(control.recordPath, { tree: controlPin.tree, commit: controlPin.commit, ref: controlPin.ref, kind: controlPin.kind });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(control.recordPath, 'utf8')).historySourcePin),
    ['tree', 'commit', 'ref', 'kind'], 'the reordered descriptor really is in a different property order');
  // …and the same valid ref, written by a fixture-only pack (no new fixture, no reachability
  // change), still reads as the exact DIRECT pin this record claims.
  sh('git', ['pack-refs', '--all'], control.fixture.root, gitEnvFor(control.fixture.root));
  assert.deepEqual(sourcePinIdentity(control.fixture, sourcePinRef(controlRecord)), { oid: controlRecord.snapshotCommit, symref: null },
    'the reordered-and-packed control pin is still the exact direct ref at the captured commit');
  const controlCleanup = runFrozenVerb(control.fixture, [control.frozen, 'cleanup', control.recordPath]);
  assert.equal(controlCleanup.status, 0, `a sealed campaign with its pin intact still cleans up: ${controlCleanup.out}`);
  const controlCompleted = JSON.parse(fs.readFileSync(control.recordPath, 'utf8'));
  assert.equal(controlCompleted.historyCompleted.manifestPath, path.join(deflakeCampaignRoot(control.fixture, controlRecord.runId), 'completed.json'),
    'a reordered descriptor is accepted semantically: the control really completed, not merely exited 0');
  assert.equal(fs.existsSync(controlRecord.snapshotRoot), false, 'the positive control really released its snapshot');

  // (0b) An OLD record -- sealed, but with no RECORDED pin -- keeps exactly its previous
  // cleanup semantics: only a recorded pin is ever verified.
  const legacy = runOwnedCapturedWorld(t);
  assert.equal(sealCapturedWorld(legacy).seal.status, 0, 'the legacy campaign seals');
  const legacyRecord = JSON.parse(fs.readFileSync(legacy.recordPath, 'utf8'));
  assert.ok(legacyRecord.historySourcePin, 'the legacy case starts from a real pin, then drops it from the record');
  delete legacyRecord.historySourcePin;
  fs.writeFileSync(legacy.recordPath, `${JSON.stringify(legacyRecord, null, 2)}\n`);
  const legacyCleanup = runFrozenVerb(legacy.fixture, [legacy.frozen, 'cleanup', legacy.recordPath]);
  assert.equal(legacyCleanup.status, 0, `a record with no recorded pin keeps its previous cleanup semantics: ${legacyCleanup.out}`);
  assert.equal(fs.existsSync(legacyRecord.snapshotRoot), false, 'the legacy campaign released its snapshot');

  // A recorded pin field that is PRESENT but not a descriptor is a present claim, never old
  // absence: `null` and `false` are written straight into the record, so the refusal cannot be
  // satisfied by truthiness alone, and the three well-formed-but-wrong descriptors below pin the
  // comparison to the four exact VALUES (a different commit, a different real tree, one extra own
  // field) rather than to any truthy object or to JSON text.
  const mutations = [
    ['a deleted pin name', (fixture, record, ref) => sh('git', ['update-ref', '--no-deref', '-d', ref], fixture.root, gitEnvFor(fixture.root))],
    ['a repointed pin name', (fixture, record, ref) => sh('git', ['update-ref', '--no-deref', ref, record.originHEAD], fixture.root, gitEnvFor(fixture.root))],
    ['a pin name replaced by a symbolic ref', (fixture, record, ref) => {
      sh('git', ['update-ref', '--no-deref', '-d', ref], fixture.root, gitEnvFor(fixture.root));
      const head = sh('git', ['symbolic-ref', 'HEAD'], fixture.root, gitEnvFor(fixture.root)).trim();
      sh('git', ['symbolic-ref', ref, head], fixture.root, gitEnvFor(fixture.root));
    }],
    ['a record whose pin field is present and null', (fixture, record, ref, recordPath) => writePinField(recordPath, null), false],
    ['a record whose pin field is present and false', (fixture, record, ref, recordPath) => writePinField(recordPath, false), false],
    ['a record whose pin descriptor names a different commit', (fixture, record, ref, recordPath) =>
      writePinField(recordPath, { ...record.historySourcePin, commit: record.originHEAD }), false],
    ['a record whose pin descriptor names a different tree', (fixture, record, ref, recordPath) => {
      // A REAL object identity in this fixture's own store that is not its captured tree: the
      // canonical empty tree, written through the object store's own writer.
      const emptyTree = execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'], {
        cwd: fixture.root, env: { ...sanitizedGitEnv(), ...gitEnvFor(fixture.root) }, input: '', encoding: 'utf8',
      }).trim();
      assert.match(emptyTree, /^[a-f0-9]{40}$/, 'the alternate tree is a well-formed object identity');
      assert.notEqual(emptyTree, record.sourceTree, 'the alternate tree really is unequal to the captured tree');
      writePinField(recordPath, { ...record.historySourcePin, tree: emptyTree });
    }, false],
    ['a record whose pin descriptor carries an extra own field', (fixture, record, ref, recordPath) =>
      writePinField(recordPath, { ...record.historySourcePin, extra: 'not-a-descriptor-field' }), false],
  ];
  for (const [label, mutate, pinNameDamaged = true] of mutations) {
    const world = runOwnedCapturedWorld(t);
    assert.equal(sealCapturedWorld(world).seal.status, 0, `${label}: the world seals`);
    const record = assertSealedSourcePin(world, label);
    const ref = sourcePinRef(record);
    const campaignRoot = deflakeCampaignRoot(world.fixture, record.runId);
    const recordBytes = fs.readFileSync(world.recordPath);
    mutate(world.fixture, record, ref, world.recordPath);
    if (pinNameDamaged) {
      assert.notDeepEqual(sourcePinIdentity(world.fixture, ref), { oid: record.snapshotCommit, symref: null },
        `${label}: the pin really no longer names the captured snapshot commit`);
    }

    const cleanup = runFrozenVerb(world.fixture, [world.frozen, 'cleanup', world.recordPath]);
    assert.notEqual(cleanup.status, 0, `${label}: cleanup must refuse an unverifiable pin: ${cleanup.out}`);
    assert.match(cleanup.out, new RegExp(SOURCE_PIN_UNVERIFIED), `${label}: the refusal reports the one fixed content-free category`);
    // The materialized source is RETAINED, the record is not falsely cleaned, and no completion
    // marker is published.
    assert.equal(fs.existsSync(record.snapshotRoot), true, `${label}: an unverifiable pin retains the materialized source`);
    const held = JSON.parse(fs.readFileSync(world.recordPath, 'utf8'));
    assert.equal(held.state, 'prepared', `${label}: the record is not falsely cleaned`);
    assert.equal(held.materialized, true, `${label}: the record still describes a materialized tree`);
    assert.equal(held.historyCompleted, undefined, `${label}: a refused cleanup publishes no completion pointer`);
    assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, `${label}: a refused cleanup publishes no completion marker`);

    // RESTORE exactly this disposable ref and record, then prove the legitimate cleanup still
    // succeeds.
    fs.writeFileSync(world.recordPath, recordBytes, { mode: 0o600 });
    sh('git', ['update-ref', '--no-deref', '-d', ref], world.fixture.root, gitEnvFor(world.fixture.root));
    sh('git', ['update-ref', '--no-deref', ref, record.snapshotCommit], world.fixture.root, gitEnvFor(world.fixture.root));
    assert.deepEqual(sourcePinIdentity(world.fixture, ref), { oid: record.snapshotCommit, symref: null }, `${label}: the restored name is the exact direct pin`);
    const restored = runFrozenVerb(world.fixture, [world.frozen, 'cleanup', world.recordPath]);
    assert.equal(restored.status, 0, `${label}: the restored world cleans up: ${restored.out}`);
    assert.equal(fs.existsSync(record.snapshotRoot), false, `${label}: the restored world releases its snapshot`);
  }
});

test('cleanup refuses a pin repointed after the Git removal without recreating the source', (t) => {
  const world = runOwnedCapturedWorld(t);
  assert.equal(sealCapturedWorld(world).seal.status, 0, 'the world seals');
  const record = assertSealedSourcePin(world, 'post-removal repoint world');
  const { fixture, recordPath, frozen } = world;
  const ref = sourcePinRef(record);
  const campaignRoot = deflakeCampaignRoot(fixture, record.runId);
  const worktrees = path.join(fixture.root, '.worktrees');

  // A CHILD-ONLY fault scoped to this one private fixture: the frozen owner's own `git worktree
  // remove` really runs -- so the first pin verification has already passed -- and only THEN the
  // exact fixture pin name is repointed. The verification that must catch it is the one before
  // completion, i.e. after the cleaned state has already been written durably.
  const preload = path.join(fixture.tmpRoot, 'fault-pin-repoint-after-removal.cjs');
  fs.writeFileSync(preload, `
    const cp = require('node:child_process');
    const execFileSync = cp.execFileSync;
    let repointed = false;
    cp.execFileSync = (file, args, options) => {
      const result = execFileSync(file, args, options);
      if (!repointed && file === 'git' && Array.isArray(args) && args.includes('worktree') && args.includes('remove')) {
        repointed = true;
        execFileSync('git', ['-C', ${JSON.stringify(fixture.root)}, 'update-ref', '--no-deref', ${JSON.stringify(ref)}, ${JSON.stringify(record.originHEAD)}],
          { env: process.env, encoding: 'utf8' });
      }
      return result;
    };
  `);
  const cleanup = runFrozenVerb(fixture, [frozen, 'cleanup', recordPath],
    { NODE_OPTIONS: `${fixture.env.NODE_OPTIONS || ''} --require=${preload}`.trim() });

  assert.notEqual(cleanup.status, 0, `a pin repointed after the removal must refuse the completion: ${cleanup.out}`);
  assert.match(cleanup.out, new RegExp(SOURCE_PIN_UNVERIFIED), 'the refusal reports the one fixed content-free category');
  // The fault really fired, and the Git removal really happened before it.
  assert.deepEqual(sourcePinIdentity(fixture, ref), { oid: record.originHEAD, symref: null }, 'the fault really repointed the pin');
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the released source tree is really absent');
  assert.deepEqual(fs.readdirSync(worktrees), [], 'the released checkout is never recreated');
  // The cleaned state was durable BEFORE the refusal, and the refusal publishes no completion.
  const held = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(held.state, 'cleaned', 'the cleaned state is durably written before the second verification');
  assert.equal(held.materialized, false, 'the record already reports the released tree');
  assert.equal(held.historyCompleted, undefined, 'a refused completion publishes no completion pointer');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, 'a refused completion publishes no manifest');
});

// ---------------------------------------------------------------------------
// (measurement only): when the runner closure is not DEAD, the source record now names the
// live members of the process groups the registry rows name, plus whether they drained ~2 s later.
// The verdict (`record.closure` / `record.active`) is computed by descendantState exactly as
// before and is never fed back from the evidence. Every fixture child started here is killed by
// the test that started it.
// ---------------------------------------------------------------------------

// A runner that leaves a child alive in the runner's own process group (spawned without
// `detached`, so it inherits the runner's pgid) and reports that child's pid for cleanup. The
// runner exits immediately; the child outlives it.
function leakingRunnerSource(childExpression) {
  return `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const leaked = spawn(process.execPath, ['-e', ${JSON.stringify(childExpression)}], { stdio: 'ignore' });
    leaked.unref();
    fs.writeFileSync(process.env.DEFLAKE_LEAK_PID, String(leaked.pid));
  `;
}

// Kill the fixture child a leaking runner started. A missing file or an already-exited child is
// not a failure: the test only ever kills the pid it started.
function killLeakedChild(pidFile) {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
  } catch {
    /* expected: the fixture child already exited (or the runner never reached its write) --
       nothing is left to kill */
  }
}

function readSourceRecord(result) {
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  return { recordPath, record: JSON.parse(fs.readFileSync(recordPath, 'utf8')) };
}

test('a LIVE closure records the live process in the group the registry row names', (t) => {
  const fixture = makeDeflakeFixture(t, leakingRunnerSource('setInterval(() => {}, 1000) /* deflake-fixture-leak */'));
  const leakPidFile = path.join(fixture.tmpRoot, 'deflake-fixture-leak.pid');
  try {
    const result = runDeflake(fixture, { DEFLAKE_LEAK_PID: leakPidFile });
    assert.notEqual(result.status, 0, result.out);
    const { record } = readSourceRecord(result);
    // The verdict is exactly what it is today: a process in a recorded group is still alive.
    assert.equal(record.closure, 'LIVE', result.out);
    assert.equal(record.active, true);
    const leakedPid = Number(fs.readFileSync(leakPidFile, 'utf8'));
    assert.ok(Number.isInteger(leakedPid) && leakedPid > 1, 'the fixture runner reported its child pid');
    const member = record.closureEvidence.groups.flatMap((group) => group.members).find((row) => row.pid === leakedPid);
    assert.ok(member, `the leaked child is named: ${JSON.stringify(record.closureEvidence)}`);
    assert.match(member.command, /deflake-fixture-leak/, 'the member carries its command line');
    assert.ok(record.closureEvidence.groups.some((group) => group.pgid === member.pgid), 'the member belongs to a named group');
    assert.equal(typeof record.closureEvidence.sampledAt, 'string', 'the sample is timestamped');
    assert.ok(record.closureEvidence.resample && Array.isArray(record.closureEvidence.resample.firstSample), 'a second sample is recorded');
    // The same process, its pid and command, reach the campaign's stderr line.
    assert.match(result.out, /\[deflake\] runner closure LIVE: \d+ live process\(es\) in group\(s\) \d+/);
    assert.ok(result.out.includes(`${leakedPid} `) && result.out.includes('deflake-fixture-leak'), result.out);
  } finally {
    killLeakedChild(leakPidFile);
  }
});

test('a child that exits is shown drained at the resample while the verdict stays LIVE', (t) => {
  const fixture = makeDeflakeFixture(t, leakingRunnerSource('setTimeout(() => {}, 1000) /* deflake-fixture-drain */'));
  const leakPidFile = path.join(fixture.tmpRoot, 'deflake-fixture-drain.pid');
  try {
    const result = runDeflake(fixture, { DEFLAKE_LEAK_PID: leakPidFile });
    assert.notEqual(result.status, 0, result.out);
    const { record } = readSourceRecord(result);
    // The child is alive when the closure is decided, so the verdict is LIVE ...
    assert.equal(record.closure, 'LIVE', result.out);
    const leakedPid = Number(fs.readFileSync(leakPidFile, 'utf8'));
    assert.ok(record.closureEvidence.groups.flatMap((group) => group.members).some((row) => row.pid === leakedPid),
      `the child is live in the first sample: ${JSON.stringify(record.closureEvidence)}`);
    // ... and ~2 s later it has drained, WITHOUT the recorded verdict moving (option d).
    assert.equal(record.closureEvidence.resample.groups.flatMap((group) => group.members).some((row) => row.pid === leakedPid), false,
      'the child drained by the resample');
    assert.deepEqual(record.closureEvidence.resample.firstSample.find((row) => row.pid === leakedPid), { pid: leakedPid, alive: false });
    assert.equal(record.closure, 'LIVE', 'the resample never rewrites the recorded verdict');
    assert.equal(record.active, true, 'the resample never rewrites the recorded active flag');
  } finally {
    killLeakedChild(leakPidFile);
  }
});

test('a DEAD closure records no evidence and prints no line', async (t) => {
  const fixture = makeDeflakeFixture(t, PARKED_PASSING_RUNNER);
  const { output, recordPath } = await killCampaignMidAttempt(fixture);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(record.closure, 'DEAD', output);
  assert.equal(record.closureEvidence, undefined, 'a DEAD closure records no closure evidence');
  assert.doesNotMatch(output, /\[deflake\] runner closure/, output);
});

test('a failed group read leaves the verdict unchanged and records the error', (t) => {
  const fixture = makeDeflakeFixture(t, leakingRunnerSource('setInterval(() => {}, 1000) /* deflake-fixture-readfail */'));
  // A `ps` that fails ONLY the closure-evidence group listing (its `pgid=` column): the injected
  // read failure is scoped to the sampler, and every other `ps` caller still answers.
  const psShim = path.join(fixture.tmpRoot, 'date-shim', 'ps');
  fs.writeFileSync(psShim, [
    '#!/bin/bash',
    'for arg in "$@"; do case "$arg" in *pgid=*) echo "ps: injected read failure" >&2; exit 1;; esac; done',
    'for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && exec "$real" "$@"; done',
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(psShim, 0o755);
  const leakPidFile = path.join(fixture.tmpRoot, 'deflake-fixture-readfail.pid');
  try {
    const result = runDeflake(fixture, { DEFLAKE_LEAK_PID: leakPidFile });
    assert.notEqual(result.status, 0, result.out);
    const { record } = readSourceRecord(result);
    assert.equal(record.closure, 'LIVE', 'a failed read never changes the verdict');
    assert.equal(record.active, true);
    assert.match(String(record.closureEvidence.error), /ps: injected read failure/, JSON.stringify(record.closureEvidence));
    assert.match(String(record.closureEvidence.resample.error), /ps: injected read failure/, JSON.stringify(record.closureEvidence.resample));
    // The line is ONE line: the error text (which carries the child's own stderr) is collapsed.
    assert.match(result.out, /\[deflake\] runner closure LIVE: 0 live process\(es\) in group\(s\) \d+: none; at resample: none; read error: /);
    assert.ok(result.out.includes('injected read failure'), result.out);
  } finally {
    killLeakedChild(leakPidFile);
  }
});

test('closure evidence reaches a delegate-linked registry the top row does not name', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-fixture-delegate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000) /* deflake-fixture-delegate */'], { stdio: 'ignore', detached: true });
  child.unref();
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* expected: the fixture child already exited */ } });
  // A top registry with no rows of its own, and a delegate link naming the registry that holds the
  // live detached group -- the shape a campaign that starts session hosts produces.
  const topPath = path.join(root, 'top.json');
  fs.writeFileSync(topPath, JSON.stringify({ generation: 'top', ownerPid: process.pid, ownerStart: 'x', children: [] }));
  const top = { path: topPath, generation: 'top', ownerPid: process.pid, ownerStart: 'x' };
  const delegatePath = path.join(root, 'delegate.json');
  fs.writeFileSync(delegatePath, JSON.stringify({
    generation: 'delegate', ownerPid: process.pid, ownerStart: 'y',
    children: [{ id: 'host', pid: child.pid, pgid: child.pid, detached: true, state: 'running' }],
  }));
  fs.mkdirSync(`${topPath}.delegates`);
  fs.writeFileSync(path.join(`${topPath}.delegates`, 'delegate.json'), JSON.stringify({ path: delegatePath, generation: 'delegate', ownerPid: process.pid, ownerStart: 'y' }));

  assert.deepEqual(registryGroupIds(top), [{ pgid: child.pid, rowPid: child.pid }], 'the linked registry\'s group is reached');
  const evidence = await collectClosureEvidence(top, { delay: async () => {} });
  const member = evidence.groups.flatMap((group) => group.members).find((row) => row.pid === child.pid);
  assert.ok(member, `the delegate group's live member is named: ${JSON.stringify(evidence)}`);
  assert.match(member.command, /deflake-fixture-delegate/);
  assert.equal(evidence.error, null, 'a successful read records no error');
});
