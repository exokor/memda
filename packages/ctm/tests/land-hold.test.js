'use strict';
// Acceptance:
// "hold/resume: a drain stop that leaves a running gate intact".
//
// Three layers, all on SCRATCH repositories under os.tmpdir() (tests/helpers/landing-world.js): the
// state file itself, the drain decision driven end to end through `node bin/land.js run` with
// the blocking sentinel gate, and the CLI verbs + the `land status` line. The
// live landing queue (`<git-common-dir>/landing` of this repository) is never touched.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// One registry per test FILE (tests/helpers/landing-world.js): it owns this file's temp dirs and its
// spawned children, so cleanup touches exactly what these three describes created.
const { createWorldRegistry } = require('./helpers/landing-world');
const {
  runOk, mkTmp, mkWorld, seedJob, branchWith, sentinelPath, releaseGates, gateCount, landingDir,
  jobById, queueOrder, metricSequence, startLand, landSync, payloadOf, waitUntil, waitTerminal,
  killChildren, cleanup,
} = createWorldRegistry();

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const hold = require('../lib/landing/hold');

// One window of one, always: the hold is a statement about the NEXT train, so a case that wants two
// trains has to know the runner will not merge both jobs into one (the fill rule changes the
// window when it is not pinned).
const SERIAL_BATCH = { max: 1, waitSeconds: 0 };

// A job id at a chosen millisecond with a chosen random suffix (queue.newJobId's own time stamp; the
// suffix is the id's last BASE32 chars). The queue orders equal-priority jobs by id ascending,
// queue.js sortOrder, and an id is arrival-sortable only to the millisecond: two jobs seeded in the
// same millisecond are ordered by their random suffixes, not by seed order.
const SUFFIX_LOW = '000000';
const SUFFIX_HIGH = 'zzzzzz';
function idAt(ms, suffix) {
  return queue.newJobId(ms).slice(0, -suffix.length) + suffix;
}

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A queued `kind: 'sync'` job — the record `sync-cli.js` writes — built on the
// harness's ordinary job record so nothing but the marker differs.
function seedSyncJob(world, { branch, tip }) {
  const job = seedJob(world, { branch, tip });
  queue.updateJob(landingDir(world), job.id, { kind: 'sync', syncAttempt: 1 });
  return job;
}

function mainTip(world) {
  return runOk(world.repo, ['rev-parse', 'main']).trim();
}

// --- The record itself ---------------------------------------------------------------------

describe('the hold record', () => {
  test('setHold/readHold round-trip, an expired until reads as no hold and stays on disk, resume deletes', async () => {
    const root = mkTmp('land-hold-state-');
    const file = path.join(root, 'hold.json');
    assert.equal(hold.readHold(root), null, 'no file is no hold');

    const record = hold.setHold(root, { by: 'sess-1', reason: 'patching main' });
    assert.equal(record.contract, state.CONTRACT);
    assert.equal(record.by, 'sess-1');
    assert.equal(record.reason, 'patching main');
    assert.equal(record.until, null);
    assert.equal(record.includeSync, false);
    assert.deepEqual(hold.readHold(root), record);
    // Written the way every other state file is: tmp+rename under the queue mutex, contract-stamped.
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record);

    // An `until` in the PAST is no hold — and the record is left in place, so a reader can
    // still see who paused the queue and for how long.
    const now = Date.now();
    hold.setHold(root, { by: 'sess-2', until: '30m', nowMs: now });
    assert.ok(hold.readHold(root, now), 'a 30m hold is active now');
    assert.equal(hold.readHold(root, now + 31 * 60000), null, 'an expired until is no hold');
    assert.ok(fs.existsSync(file), 'an expired hold is NOT deleted');

    // `land resume` is the only path that deletes it — active or expired.
    const cleared = await hold.clearHold(root);
    assert.equal(cleared.by, 'sess-2');
    assert.equal(fs.existsSync(file), false, 'resume removes the file');
    assert.equal(await hold.clearHold(root), null, 'resuming with no hold is not an error');
    assert.equal(hold.readHold(root), null);
  });

  test('--until takes a duration or a timestamp, and refuses nonsense with a usage error', () => {
    const root = mkTmp('land-hold-until-');
    const now = Date.parse('2026-11-07T12:00:00.000Z');
    assert.equal(hold.normalizeUntil(null, now), null);
    assert.equal(hold.normalizeUntil('', now), null);
    assert.equal(hold.normalizeUntil('90', now), new Date(now + 90000).toISOString(), 'a bare number is seconds');
    assert.equal(hold.normalizeUntil('30m', now), new Date(now + 30 * 60000).toISOString());
    assert.equal(hold.normalizeUntil('4h', now), new Date(now + 4 * 3600000).toISOString());
    assert.equal(hold.normalizeUntil('2026-11-08T00:00:00.000Z', now), '2026-11-08T00:00:00.000Z');
    assert.throws(() => hold.normalizeUntil('soonish', now), (error) => error.code === 'usage');
    assert.throws(() => hold.setHold(root, { until: 'soonish' }), (error) => error.code === 'usage');
    assert.equal(hold.readHold(root), null, 'a refused --until writes nothing');
  });
});

// --- The sync exemption (the decision) ------------------------------------------------------

describe('the sync exemption', () => {
  test('the next runnable job decides: a sync job is exempt unless the hold includes sync', () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const tip = branchWith(world.repo, 'feat-sync', 'sync.txt', 'sync\n');
    const syncJob = seedSyncJob(world, { branch: 'feat-sync', tip });
    const root = landingDir(world);
    const record = hold.setHold(root, { by: 'sess-1', reason: 'queue pause' });

    assert.equal(hold.pendingHold(root, mainTip(world)), null, 'a queued sync job still runs under a hold');
    assert.equal(hold.blocksNextJob(root, record, mainTip(world)), false);

    const inclusive = hold.setHold(root, { by: 'sess-1', reason: 'everything stops', includeSync: true });
    assert.ok(hold.pendingHold(root, mainTip(world)), '--include-sync blocks the sync job too');
    assert.equal(hold.blocksNextJob(root, inclusive, mainTip(world)), true);

    // The SAME hold is not exempt from an ordinary job — the exemption is the job's, not the hold's.
    const plain = mkWorld({ batch: SERIAL_BATCH });
    seedJob(plain, { branch: 'feat-a', tip: branchWith(plain.repo, 'feat-a', 'a.txt', 'a\n') });
    const plainRoot = landingDir(plain);
    const plainHold = hold.setHold(plainRoot, { by: 'sess-1', reason: 'queue pause' });
    assert.ok(hold.pendingHold(plainRoot, mainTip(plain)), 'an ordinary job is blocked');
    assert.equal(hold.blocksNextJob(plainRoot, plainHold, mainTip(plain)), true);

    // An empty runnable order is not a block either: the runner stops on its own.
    const empty = mkWorld({ batch: SERIAL_BATCH });
    const emptyHold = hold.setHold(landingDir(empty), { by: 'sess-1', reason: 'idle' });
    assert.equal(hold.blocksNextJob(landingDir(empty), emptyHold, mainTip(empty)), false);
    assert.equal(hold.pendingHold(landingDir(empty), mainTip(empty)), null);
  });
});

// --- End to end: the drain decision --------------------------------------------------

describe('a hold starts no new train', () => {
  test('with a hold, `land run --once` gates nothing; resume brings the queue straight back', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const tip = branchWith(world.repo, 'feat-a', 'a.txt', 'a\n');
    const job = seedJob(world, { branch: 'feat-a', tip });

    const held = landSync(world, world.repo, ['hold', '--until', '1h', '--reason', 'freeze'], { CTM_SESSION_ID: 'sess-1' });
    assert.equal(held.status, 0, held.stderr);

    const run = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /hold active \(by sess-1, reason freeze\) — not starting a new train/);
    assert.equal(gateCount(world), 0, 'no train was started');
    assert.equal(jobById(world, job.id).state, 'queued');

    const resumed = landSync(world, world.repo, ['resume']);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(resumed.stdout, /^hold cleared: /);

    const run2 = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run2.status, 0, run2.stderr);
    const landed = await waitTerminal(world, job.id);
    assert.equal(landed.state, 'landed', JSON.stringify(landed));
    assert.equal(gateCount(world), 1, 'the resumed queue runs the job');
  });

  test('two equal-priority jobs seeded in the same millisecond queue by id, not by seed order', () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const atMs = Date.now();
    const seededFirst = seedJob(world, { id: idAt(atMs, SUFFIX_HIGH), atMs, branch: 'feat-a',
      tip: branchWith(world.repo, 'feat-a', 'a.txt', 'a\n') });
    const seededSecond = seedJob(world, { id: idAt(atMs, SUFFIX_LOW), atMs, branch: 'feat-b',
      tip: branchWith(world.repo, 'feat-b', 'b.txt', 'b\n') });
    assert.deepEqual(queueOrder(world), [seededSecond.id, seededFirst.id]);
  });

  test('a train already gating finishes and is recorded; the hold stops the train after it', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const tipA = branchWith(world.repo, 'feat-a', 'a.txt', 'a\n');
    const tipB = branchWith(world.repo, 'feat-b', 'b.txt', 'b\n');
    // Which job gates first must be decided by the queue, not by the clock: the two stamps are one
    // millisecond apart and the suffixes are inverted, so only the stamp can order them.
    const atMs = Date.now();
    const first = seedJob(world, { id: idAt(atMs, SUFFIX_HIGH), atMs, branch: 'feat-a', tip: tipA });
    const second = seedJob(world, { id: idAt(atMs + 1, SUFFIX_LOW), atMs: atMs + 1, branch: 'feat-b', tip: tipB });
    assert.deepEqual(queueOrder(world), [first.id, second.id]);

    // The sentinel gate blocks inside the train, so the hold is provably taken WHILE this train gates.
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    const running = startLand(world, world.repo, ['run']);
    await waitUntil(() => gateCount(world) >= 1, 60000, 'the first gate to start');

    const held = landSync(world, world.repo, ['hold', '--reason', 'patching main'], { CTM_SESSION_ID: 'sess-hold' });
    assert.equal(held.status, 0, held.stderr);
    releaseGates(world);

    const landed = await waitTerminal(world, first.id);
    assert.equal(landed.state, 'landed', JSON.stringify(landed));
    const done = await running.done;
    assert.equal(done.code, 0, done.err);
    assert.match(done.err, /hold active \(by sess-hold, reason patching main\) — not starting a new train/);
    assert.equal(gateCount(world), 1, 'the hold starts no second train');
    assert.ok(metricSequence(world, 'landed').includes(first.id), 'the in-flight train was recorded');
    assert.equal(jobById(world, second.id).state, 'queued', 'the next job waits for the resume');
  });
});

describe('a queued sync job still runs under a hold', () => {
  test('the sync job is gated unless the hold was taken with --include-sync', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const tip = branchWith(world.repo, 'feat-sync', 'sync.txt', 'sync\n');
    const syncJob = seedSyncJob(world, { branch: 'feat-sync', tip });
    landSync(world, world.repo, ['hold', '--reason', 'queue pause'], { CTM_SESSION_ID: 'sess-1' });

    const run = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run.status, 0, run.stderr);
    const job = await waitTerminal(world, syncJob.id);
    assert.equal(job.state, 'landed', JSON.stringify(job));
    assert.equal(gateCount(world), 1, 'the sync job ran under the hold');
  });

  test('--include-sync stops the sync job too', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const tip = branchWith(world.repo, 'feat-sync', 'sync.txt', 'sync\n');
    const syncJob = seedSyncJob(world, { branch: 'feat-sync', tip });
    landSync(world, world.repo, ['hold', '--include-sync', '--reason', 'everything stops'], { CTM_SESSION_ID: 'sess-1' });

    const run = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /hold active \(by sess-1, reason everything stops\) — not starting a new train/);
    assert.equal(gateCount(world), 0, 'the sync job is held too');
    assert.equal(jobById(world, syncJob.id).state, 'queued');
  });
});

// --- `land status` --------------------------------------------------------------------------

describe('land status prints the hold', () => {
  test('the human line and the --json field, and neither when there is no hold', () => {
    const world = mkWorld({ batch: SERIAL_BATCH });

    const none = landSync(world, world.repo, ['status']);
    assert.equal(none.status, 0, none.stderr);
    assert.doesNotMatch(none.stdout, /^hold: /m, 'no hold, no line');
    assert.equal(payloadOf(landSync(world, world.repo, ['status', '--json'])).hold, null);

    const held = landSync(world, world.repo, ['hold', '--reason', 'patching main', '--until', '2h'], { CTM_SESSION_ID: 'sess-7' });
    assert.equal(held.status, 0, held.stderr);

    const status = landSync(world, world.repo, ['status']);
    assert.equal(status.status, 0, status.stderr);
    const line = status.stdout.split('\n').find((value) => value.startsWith('hold: '));
    assert.ok(line, status.stdout);
    assert.match(line, /^hold: by sess-7 since \d{4}-\d{2}-\d{2}T[\d:.]+Z until \d{4}-\d{2}-\d{2}T[\d:.]+Z \(patching main\)$/);

    const payload = payloadOf(landSync(world, world.repo, ['status', '--json']));
    assert.equal(payload.hold.by, 'sess-7');
    assert.equal(payload.hold.reason, 'patching main');
    assert.equal(payload.hold.includeSync, false);
    assert.ok(Date.parse(payload.hold.until) > Date.now());

    // `until -` for a hold with no expiry, and no line once the record is gone.
    landSync(world, world.repo, ['hold', '--reason', 'no expiry']);
    const open = landSync(world, world.repo, ['status']).stdout.split('\n').find((value) => value.startsWith('hold: '));
    assert.match(open, /until - \(no expiry\)$/);
    landSync(world, world.repo, ['resume']);
    assert.doesNotMatch(landSync(world, world.repo, ['status']).stdout, /^hold: /m);
  });
});
