'use strict';
// THE RE-CUT.
//
// THE INCIDENT. Six of twelve queued jobs were copies of ONE auto-generated quarantine release, each held
// `quarantine_release_unvalidated` because of ONE untraceable row (`tests/quarantine.json:
// tests/remote-shard-core.test.js :: (file)`). Admission held the WHOLE job for the one row the fence had
// not proved, and nothing remembered which row it was — so the next sweep rebuilt the same release and it
// was refused again.
//
// Breaks the loop: a QUEUE-OWNED release whose refusal names a STRICT SUBSET of the rows it removes
// is not held — the queue cancels it (`reason: release_recut`), memoizes the refused rows at V
// (`lib/landing/release-refusals.js`), and the next sweep rebuilds the release WITHOUT them. Everything
// else keeps today's hold: a session-owned release, a refusal covering every row, a row the job does not
// remove, or a memo written at an older V.
//
// Every case runs against a SCRATCH repository under os.tmpdir() (`tests/helpers/landing-world.js`
// `mkWorld`); the refusal rule is stubbed (`gate.releaseFenceRefusal`) so the disposition is what is
// measured — the guard's own verdict logic is owned by another lane and is not exercised here.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const admission = require('../lib/landing/quarantine-release-admission');
const autoQuarantine = require('../lib/landing/auto-quarantine');
const gate = require('../lib/landing/gate');
const queue = require('../lib/landing/queue');
const queueHolds = require('../lib/landing/queue-holds');
const releaseRefusals = require('../lib/landing/release-refusals');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const {
  mkWorld, landingDir, jobById, queueOrder, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;
const CTM_LEDGER = `${CTM_DIR}/tests/quarantine.json`;

const X = { file: 'tests/x.test.js', test: 'the X case' };
const Y = { file: 'tests/y.test.js', test: 'the Y case' };
const keyOf = (entry) => `${entry.file}\t${entry.test}`;
const refusalName = (row) => `${CTM_LEDGER}: ${row.file} :: ${row.test}`;
const SHA = (c) => String(c).repeat(40);

// A queued RELEASE job, built by the production factory `buildReleaseRecord` so the record shape is the
// real one, with `session` overridden to make it queue-owned (null) or session-owned.
function seedRelease(world, { id, tip, removed, ledger = CTM_LEDGER, session = null }) {
  const record = autoQuarantine.buildReleaseRecord({
    workdir: world.repo,
    commit: tip,
    ref: `refs/heads/land-quarantine-release/root-${id}`,
    branch: `land-quarantine-release/root-${id}`,
    ledger,
    removed,
  });
  record.id = id;
  record.submittedBy = { session, pid: process.pid, cwd: world.repo };
  queue.enqueue(landingDir(world), record);
  return record;
}

// Run `refuseUnvalidated` with the fence stubbed to return `refusal` for every member.
function withRefusal(refusal, fn) {
  const real = gate.releaseFenceRefusal;
  gate.releaseFenceRefusal = () => refusal;
  try {
    return fn();
  } finally {
    gate.releaseFenceRefusal = real;
  }
}

function runAdmission({ world, id, tip, progress = () => {} }) {
  return admission.refuseUnvalidated({
    ctx: { root: landingDir(world) },
    deps: { progress },
    workdir: world.repo,
    config: { target: 'main' },
    members: [{ id, tip, batch: null }],
  });
}

// A world whose `main` head is the world base — `mergeBase` resolves and `refusalForMember` measures a
// real range; the verdict itself comes from the stub.
function baseWorld() {
  return mkWorld();
}

describe('refusalRows / recutRowsFor — the strict-subset rule (pure)', () => {
  test('refusalRows reads the guard\'s `<ledger>: <file> :: <test>` spelling apart', () => {
    assert.deepStrictEqual(admission.refusalRows([refusalName(X), 'a fix-revert sentence with no identity']), [
      { ledger: CTM_LEDGER, file: X.file, test: X.test },
    ]);
    assert.deepStrictEqual(admission.refusalRows(null), []);
  });

  const job = (removed, extra = {}) => ({
    kind: 'quarantine',
    quarantineOf: { release: true, removed, ledger: CTM_LEDGER, ref: 'refs/heads/x', ...extra },
  });

  test('a strict subset of the job\'s removed rows is a re-cut; anything else is a hold', () => {
    const refusal = (rows) => ({ rows });
    // strict subset -> the refused rows
    assert.deepStrictEqual(
      admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }]), job([X, Y])),
      [{ file: X.file, test: X.test }],
    );
    // every row refused -> nothing left to release -> hold
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }, { ledger: CTM_LEDGER, ...Y }]), job([X, Y])), null);
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }]), job([X])), null);
    // a row the job does not remove -> hold
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...Y }]), job([X])), null);
    // a row in another ledger -> hold
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: 'tests/quarantine.json', ...X }]), job([X, Y])), null);
    // a duplicate identity -> hold
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }, { ledger: CTM_LEDGER, ...X }]), job([X, Y])), null);
    // not a release job, and a release with nothing removed -> hold
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }]), { kind: 'quarantine', quarantineOf: { entries: [X], ledger: CTM_LEDGER } }), null);
    assert.strictEqual(admission.recutRowsFor(refusal([{ ledger: CTM_LEDGER, ...X }]), job([])), null);
  });
});

describe('release-refusals — the memo file', () => {
  test('missing and corrupt files read as empty, never throw; corruption is reported', () => {
    const world = baseWorld();
    const root = landingDir(world);
    assert.deepStrictEqual(releaseRefusals.readRefusals(root), { v: null, rows: {} });

    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(releaseRefusals.refusalsFile(root), '{ not json at all\n');
    const lines = [];
    const real = console.error;
    console.error = (...args) => { lines.push(args.map(String).join(' ')); };
    try {
      assert.deepStrictEqual(releaseRefusals.readRefusals(root), { v: null, rows: {} });
    } finally {
      console.error = real;
    }
    assert.ok(lines.some((line) => line.includes('release-refusals')), JSON.stringify(lines));

    // A well-formed JSON document of the WRONG shape is also empty, never a partial read.
    fs.writeFileSync(releaseRefusals.refusalsFile(root), JSON.stringify({ contract: 1, v: 7, rows: [] }));
    const realErr = console.error;
    console.error = () => {};
    try {
      assert.deepStrictEqual(releaseRefusals.readRefusals(root), { v: null, rows: {} });
    } finally {
      console.error = realErr;
    }
  });

  test('recordRefusals writes atomically: the same V merges, a different V REPLACES', () => {
    const world = baseWorld();
    const root = landingDir(world);
    const v1 = SHA('a');
    const v2 = SHA('b');

    releaseRefusals.recordRefusals(root, { v: v1, ledger: CTM_LEDGER, rows: [X], jobId: 'job-1', nowIso: '2026-01-01T00:00:00.000Z' });
    assert.deepStrictEqual(Object.keys(releaseRefusals.readRefusals(root).rows), [releaseRefusals.rowKey(CTM_LEDGER, keyOf(X))]);

    releaseRefusals.recordRefusals(root, { v: v1, ledger: CTM_LEDGER, rows: [Y], jobId: 'job-2', nowIso: '2026-01-01T00:01:00.000Z' });
    const merged = releaseRefusals.readRefusals(root);
    assert.deepStrictEqual(Object.keys(merged.rows).sort(), [releaseRefusals.rowKey(CTM_LEDGER, keyOf(X)), releaseRefusals.rowKey(CTM_LEDGER, keyOf(Y))].sort());

    releaseRefusals.recordRefusals(root, { v: v2, ledger: CTM_LEDGER, rows: [X], jobId: 'job-3', nowIso: '2026-01-01T00:02:00.000Z' });
    const replaced = releaseRefusals.readRefusals(root);
    assert.strictEqual(replaced.v, v2);
    assert.deepStrictEqual(Object.keys(replaced.rows), [releaseRefusals.rowKey(CTM_LEDGER, keyOf(X))], 'a V change drops the older memo');
    assert.strictEqual(replaced.rows[releaseRefusals.rowKey(CTM_LEDGER, keyOf(X))].jobId, 'job-3');
  });

  test('isRefused fires only for the V the memo was written at', () => {
    const world = baseWorld();
    const root = landingDir(world);
    const v1 = SHA('a');
    releaseRefusals.recordRefusals(root, { v: v1, ledger: CTM_LEDGER, rows: [X], jobId: 'job-1', nowIso: '2026-01-01T00:00:00.000Z' });
    const memo = releaseRefusals.readRefusals(root);
    assert.strictEqual(releaseRefusals.isRefused(memo, v1, CTM_LEDGER, keyOf(X)), true);
    assert.strictEqual(releaseRefusals.isRefused(memo, SHA('b'), CTM_LEDGER, keyOf(X)), false, 'a different V ignores the memo');
    assert.strictEqual(releaseRefusals.isRefused(memo, null, CTM_LEDGER, keyOf(X)), false, 'an unproved fence has no memo');
    assert.strictEqual(releaseRefusals.isRefused(memo, v1, CTM_LEDGER, keyOf(Y)), false);
    assert.strictEqual(releaseRefusals.isRefused(null, v1, CTM_LEDGER, keyOf(X)), false);
  });
});

describe('refuseUnvalidated — the re-cut', () => {
  test('a strict-subset refusal on a queue-owned release cancels it with reason release_recut and memoizes the refused rows', () => {
    const world = baseWorld();
    const tip = world.base;
    const v = SHA('c');
    seedRelease(world, { id: 'rel-recut', tip, removed: [X, Y] });

    const lines = [];
    const kept = withRefusal(
      { reason: 'quarantine_release_unvalidated\n(the fence refused this range)', ledgers: [CTM_LEDGER], entries: [refusalName(X)], validated: v },
      () => runAdmission({ world, id: 'rel-recut', tip, progress: (line) => lines.push(line) }),
    );

    assert.deepStrictEqual(kept, [], 'a re-cut job is not kept — it is canceled');
    const job = jobById(world, 'rel-recut');
    assert.strictEqual(job.state, 'canceled');
    assert.strictEqual(job.reason, 'release_recut');
    assert.deepStrictEqual(job.canceledBy, { by: 'queue', reason: 'release_recut' });
    assert.ok(!job.hold, 'a canceled job is not held');
    assert.deepStrictEqual(queueOrder(world), [], 'the id leaves queue.json order');
    assert.ok(lines.some((line) => /release_recut/.test(line)), JSON.stringify(lines));

    const memo = releaseRefusals.readRefusals(landingDir(world));
    assert.strictEqual(memo.v, v);
    assert.deepStrictEqual(Object.keys(memo.rows), [releaseRefusals.rowKey(CTM_LEDGER, keyOf(X))], 'only the refused row is memoized');
    assert.strictEqual(memo.rows[releaseRefusals.rowKey(CTM_LEDGER, keyOf(X))].jobId, 'rel-recut');

    const row = metricLines(world).find((line) => line.event === 'release_recut');
    assert.ok(row, JSON.stringify(metricLines(world)));
    assert.strictEqual(row.contract, 2);
    assert.strictEqual(row.jobId, 'rel-recut');
    assert.strictEqual(row.refused, 1);
    assert.strictEqual(row.kept, 1);
  });

  test('a session-owned release is HELD, never canceled, even on a strict-subset refusal', () => {
    const world = baseWorld();
    const tip = world.base;
    seedRelease(world, { id: 'rel-session', tip, removed: [X, Y], session: 'session-owner' });

    const kept = withRefusal(
      { reason: 'quarantine_release_unvalidated\n(the fence refused this range)', ledgers: [CTM_LEDGER], entries: [refusalName(X)], validated: SHA('d') },
      () => runAdmission({ world, id: 'rel-session', tip }),
    );

    assert.deepStrictEqual(kept, [], 'a refused member is not admitted');
    const job = jobById(world, 'rel-session');
    assert.strictEqual(job.state, 'queued', 'a session-owned release is never canceled by the queue');
    assert.strictEqual(job.hold.reason, queueHolds.HOLD_REASON_QUARANTINE_RELEASE);
    assert.deepStrictEqual(job.hold.quarantineRelease.entries, [refusalName(X)]);
    assert.deepStrictEqual(releaseRefusals.readRefusals(landingDir(world)), { v: null, rows: {} }, 'nothing is memoized for a session-owned release');
  });

  test('an ALL-rows refusal is HELD, not canceled (nothing would be left to release)', () => {
    const world = baseWorld();
    const tip = world.base;
    seedRelease(world, { id: 'rel-all', tip, removed: [X, Y] });

    withRefusal(
      { reason: 'quarantine_release_unvalidated', ledgers: [CTM_LEDGER], entries: [refusalName(X), refusalName(Y)], validated: SHA('e') },
      () => runAdmission({ world, id: 'rel-all', tip }),
    );

    const job = jobById(world, 'rel-all');
    assert.strictEqual(job.state, 'queued');
    assert.strictEqual(job.hold.reason, queueHolds.HOLD_REASON_QUARANTINE_RELEASE);
    assert.deepStrictEqual(releaseRefusals.readRefusals(landingDir(world)), { v: null, rows: {} });
  });

  test('a refusal naming a row the job does not remove is HELD, not canceled', () => {
    const world = baseWorld();
    const tip = world.base;
    seedRelease(world, { id: 'rel-foreign', tip, removed: [X, Y] });

    withRefusal(
      { reason: 'quarantine_release_unvalidated', ledgers: [CTM_LEDGER], entries: [`${CTM_LEDGER}: tests/other.test.js :: a foreign case`], validated: SHA('f') },
      () => runAdmission({ world, id: 'rel-foreign', tip }),
    );

    const job = jobById(world, 'rel-foreign');
    assert.strictEqual(job.state, 'queued');
    assert.strictEqual(job.hold.reason, queueHolds.HOLD_REASON_QUARANTINE_RELEASE);
  });

  test('a refusal that names nothing is kept, never held and never canceled (the pre-existing empty-refusal rule)', () => {
    const world = baseWorld();
    const tip = world.base;
    seedRelease(world, { id: 'rel-empty', tip, removed: [X, Y] });

    const kept = withRefusal(
      { reason: 'quarantine_release_unvalidated', ledgers: [], entries: [], validated: null },
      () => runAdmission({ world, id: 'rel-empty', tip }),
    );

    assert.deepStrictEqual(kept.map((m) => m.id), ['rel-empty']);
    const job = jobById(world, 'rel-empty');
    assert.strictEqual(job.state, 'queued');
    assert.ok(!job.hold);
  });
});
