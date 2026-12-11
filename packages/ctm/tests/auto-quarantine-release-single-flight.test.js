'use strict';
// THE RELEASE
// SINGLE-FLIGHT.
//
// THE DEFECT. Several queued jobs could be copies of ONE auto-generated quarantine release
// (`land-quarantine-release/root-*`), each held `quarantine_release_unvalidated`. The APPEND path
// had an in-flight check (`inFlightQuarantineKeys`), the RELEASE path had none: every sweep rebuilt the
// same release for a row another queued release already carried.
//
// This file pins the release twin, `inFlightReleaseKeys`, and the sweep's use of it: a row an already
// in-flight (queued/in_progress) RELEASE job for this ledger carries is left out of the next release, so
// the queue stops minting copies. Row identity is the guard's own `entryKey` (`file\ttest`).
//
// Every case runs against a SCRATCH repository under os.tmpdir() (`tests/helpers/landing-world.js`
// `mkWorld`); the CTM ledger path comes from `tools/lib-repo-layout.js#projectDirs()`, never a literal.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const autoQuarantine = require('../lib/landing/auto-quarantine');
const queue = require('../lib/landing/queue');
const releaseRefusals = require('../lib/landing/release-refusals');
const quarantineLib = require('../../../tools/quarantine-lib');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { runGitRaw } = require('../lib/landing/git');

const {
  mkWorld, commitFile, landingDir, jobs, jobById, metricLines, cleanup, killChildren,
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

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const streakKey = (file, test) => `${file}\t${test}`;
const ledgerText = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;
const SHA = (c) => String(c).repeat(40);

// A six-field quarantine entry — the shape every ledger row has.
function entryFor(file, test, extra) {
  return {
    file,
    test,
    evidence: 'tests/.deflake/example.log 10/10 pass',
    owner: 'maintainer',
    created: day(-30),
    expires: day(30),
    ...(extra || {}),
  };
}

function gitIn(repo, args) {
  const res = runGitRaw(repo, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return String(res.stdout || '');
}

const head = (world) => gitIn(world.repo, ['rev-parse', 'HEAD']).trim();

// The persistent per-project streak store the sweep reads (`<landing root>/quarantine-streaks/...`).
function writePersistentStreaks(world, ledger, streaks) {
  const rel = path.dirname(path.dirname(ledger));
  const file = quarantineLib.persistentStreaksPath(
    path.join(landingDir(world), 'quarantine-streaks'),
    rel === '.' ? '' : rel,
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(streaks, null, 2));
  return file;
}

// A world whose CTM ledger carries `entries`, with a REAL fix after the quarantine commit and V moved
// onto it — the fence's own proof (`carriesFixInV`): the landing commit is a strict ancestor of V and a
// non-ledger path changed since. The rows also carry a 3-pass tally, so every entry is a candidate.
function provenWorld(entries) {
  const world = mkWorld();
  commitFile(world.repo, CTM_LEDGER, ledgerText(entries), 'ctm ledger');
  commitFile(world.repo, 'lib/fix.js', 'module.exports = 1;\n', 'fix: the real fix');
  const v = head(world);
  gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', v]);
  writePersistentStreaks(world, CTM_LEDGER, Object.fromEntries(entries.map((e) => [streakKey(e.file, e.test), 3])));
  return { world, v, root: landingDir(world) };
}

// Enqueue an already-in-flight RELEASE job for `ledger` carrying `removed`, exactly as the sweep writes
// one (`buildReleaseRecord`) — so the single-flight filter sees a real record, not a hand-shaped stub.
function enqueueReleaseJob(world, root, { id, tip, ledger = CTM_LEDGER, removed }) {
  const record = autoQuarantine.buildReleaseRecord({
    workdir: world.repo,
    commit: tip,
    ref: `refs/heads/land-quarantine-release/root-${id}`,
    branch: `land-quarantine-release/root-${id}`,
    ledger,
    removed,
  });
  record.id = id;
  queue.enqueue(root, record);
  return record;
}

// An APPEND job for the same ledger naming `entries` — `quarantineOf.release` is absent, so it is NOT a
// release and must never suppress one.
function enqueueAppendJob(world, root, { id, tip, ledger = CTM_LEDGER, entries }) {
  const at = queue.nowIso();
  const record = {
    contract: 1,
    id,
    repo: path.join(world.repo, '.git'),
    branch: `land-quarantine/root-${id}`,
    tip,
    title: 'Quarantine 1 case(s) (auto)',
    submittedBy: { session: null, pid: process.pid, cwd: world.repo },
    state: 'queued',
    reason: null,
    priority: 'urgent',
    priorityHistory: [{ from: 'normal', to: 'urgent', reason: 'auto_quarantine', via: 'auto_quarantine', at, by: 'land-verifier' }],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: null,
    runnerPid: null,
    timestamps: { queued: at },
    gateLog: null,
    kind: 'quarantine',
    quarantineOf: { fixRequestId: 'fr-000000000000', entries, ledger, ref: `refs/heads/land-quarantine/root-${id}` },
  };
  queue.enqueue(root, record);
  return record;
}

// Await `fn` with `console.error` captured, returning its lines.
async function captureError(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => { lines.push(args.map((value) => String(value)).join(' ')); };
  try {
    const value = await fn();
    return { value, lines };
  } finally {
    console.error = real;
  }
}

describe('inFlightReleaseKeys — the release single-flight predicate (pure)', () => {
  const ROOT_LEDGER = 'tests/quarantine.json';
  const X = { file: 'tests/x.test.js', test: 'the X case' };
  const Y = { file: 'tests/y.test.js', test: 'the Y case' };
  const Z = { file: 'tests/z.test.js', test: 'the Z case' };
  const W = { file: 'tests/w.test.js', test: 'the W case' };
  const release = (id, state, removed, ledger = CTM_LEDGER) => ({
    id, state, quarantineOf: { release: true, removed, ledger, ref: `refs/heads/land-quarantine-release/${id}` },
  });

  test('a queued and an in_progress release for this ledger are in flight; a terminal one is not', () => {
    const all = [
      release('a', 'queued', [X]),
      release('b', 'in_progress', [Z]),
      release('c', 'canceled', [W]),
      release('d', 'landed', [W]),
    ];
    assert.deepStrictEqual(
      [...autoQuarantine.inFlightReleaseKeys(all, CTM_LEDGER)].sort(),
      [streakKey(X.file, X.test), streakKey(Z.file, Z.test)].sort(),
    );
  });

  test('a release for ANOTHER ledger, and a non-release job naming the same rows, are not releases in flight', () => {
    const all = [
      release('a', 'queued', [X], ROOT_LEDGER),
      { id: 'b', state: 'queued', kind: 'quarantine', quarantineOf: { release: false, ledger: CTM_LEDGER, entries: [Y] } },
      { id: 'c', state: 'queued', kind: 'quarantine', quarantineOf: { entries: [Y], ledger: CTM_LEDGER } },
    ];
    assert.deepStrictEqual([...autoQuarantine.inFlightReleaseKeys(all, CTM_LEDGER)], []);
    assert.deepStrictEqual([...autoQuarantine.inFlightReleaseKeys(all, ROOT_LEDGER)].sort(), [streakKey(X.file, X.test)]);
  });

  test('malformed input is empty, never a throw', () => {
    assert.deepStrictEqual([...autoQuarantine.inFlightReleaseKeys(null, CTM_LEDGER)], []);
    assert.deepStrictEqual([...autoQuarantine.inFlightReleaseKeys([null, {}, { quarantineOf: null }], CTM_LEDGER)], []);
    assert.deepStrictEqual([...autoQuarantine.inFlightReleaseKeys([release('a', 'queued', [{ file: 'f' }])], CTM_LEDGER)], []);
  });
});

describe('releaseExecute — the sweep drops a row an in-flight release already carries', () => {
  test('with a queued release removing X, the sweep releases Y only, and logs why X was skipped', async () => {
    const X = entryFor('tests/x.test.js', 'the X case');
    const Y = entryFor('tests/y.test.js', 'the Y case');
    const { world, v, root } = provenWorld([X, Y]);

    enqueueReleaseJob(world, root, { id: 'rel-x', tip: v, removed: [{ file: X.file, test: X.test }] });
    assert.strictEqual(jobById(world, 'rel-x').state, 'queued');

    const { value: out, lines } = await captureError(() => autoQuarantine.releaseExecute({
      ctx: { root, cwd: world.repo }, due: { tip: v },
    }));

    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.strictEqual(out.released[0].ledger, CTM_LEDGER);
    // X is carried by the queued release: it is NOT rebuilt. Y is the only row this release removes.
    assert.deepStrictEqual(out.released[0].removed, [{ file: Y.file, test: Y.test }]);
    assert.ok(
      lines.some((line) => line.includes('release skipped (in_flight)') && line.includes(X.file) && line.includes(X.test)),
      JSON.stringify(lines),
    );
    // The report keeps the append twin's own vocabulary: the release for X already EXISTS (in flight).
    assert.ok(
      out.skipped.some((row) => row.skipped === 'exists' && row.pending === true && row.file === X.file && row.test === X.test),
      JSON.stringify(out.skipped),
    );
    // The in-flight release is untouched — it keeps its queue position.
    assert.strictEqual(jobById(world, 'rel-x').state, 'queued');
    assert.strictEqual(jobs(world).length, 2, 'the new release beside the one already in flight');
  });

  test('an APPEND job naming the same row never suppresses a release (the filters are distinct)', async () => {
    const X = entryFor('tests/x.test.js', 'the X case');
    const Y = entryFor('tests/y.test.js', 'the Y case');
    const { world, v, root } = provenWorld([X, Y]);

    enqueueAppendJob(world, root, { id: 'app-x', tip: v, entries: [{ file: X.file, test: X.test }] });

    const out = await autoQuarantine.releaseExecute({ ctx: { root, cwd: world.repo }, due: { tip: v } });
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(out.released[0].removed, [{ file: X.file, test: X.test }, { file: Y.file, test: Y.test }]);
  });

  test('a row the re-cut memo refuses at the CURRENT V is left out of the release', async () => {
    const X = entryFor('tests/x.test.js', 'the X case');
    const Y = entryFor('tests/y.test.js', 'the Y case');
    const { world, v, root } = provenWorld([X, Y]);

    // Admission refused X at exactly this V (the re-cut memo `release-refusals.js` writes).
    releaseRefusals.recordRefusals(root, {
      v, ledger: CTM_LEDGER, rows: [{ file: X.file, test: X.test }], jobId: 'rel-recut', nowIso: '2026-01-01T00:00:00.000Z',
    });

    const { value: out, lines } = await captureError(() => autoQuarantine.releaseExecute({
      ctx: { root, cwd: world.repo }, due: { tip: v },
    }));

    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(out.released[0].removed, [{ file: Y.file, test: Y.test }]);
    assert.ok(lines.some((line) => line.includes('release skipped (refused_at_v)') && line.includes(X.file)), JSON.stringify(lines));
    assert.ok(out.skipped.some((row) => row.skipped === 'refused_at_v' && row.file === X.file && row.v === v), JSON.stringify(out.skipped));

    // A V change retires the memo: writing it at a DIFFERENT V replaces the map, so a fresh world's
    // sweep at the CURRENT V no longer refuses its row (nothing in the repository moved).
    const X2 = entryFor('tests/x.test.js', 'the X case');
    const Y2 = entryFor('tests/y.test.js', 'the Y case');
    const second = provenWorld([X2, Y2]);
    releaseRefusals.recordRefusals(second.root, {
      v: second.v, ledger: CTM_LEDGER, rows: [{ file: X2.file, test: X2.test }], jobId: 'rel-old', nowIso: '2026-01-01T00:00:00.000Z',
    });
    releaseRefusals.recordRefusals(second.root, { v: SHA('9'), ledger: CTM_LEDGER, rows: [] });
    const after = await autoQuarantine.releaseExecute({ ctx: { root: second.root, cwd: second.world.repo }, due: { tip: second.v } });
    assert.strictEqual(after.released.length, 1, JSON.stringify(after));
    assert.deepStrictEqual(after.released[0].removed.map((row) => row.file).sort(), [X2.file, Y2.file].sort());
    assert.ok(!after.skipped.some((row) => row.skipped === 'refused_at_v'), JSON.stringify(after.skipped));
  });

  test('a landed release does not suppress: its rows are free to be released again', async () => {
    const X = entryFor('tests/x.test.js', 'the X case');
    const { world, v, root } = provenWorld([X]);

    const record = enqueueReleaseJob(world, root, { id: 'rel-done', tip: v, removed: [{ file: X.file, test: X.test }] });
    queue.finishJob(root, record.id, { state: 'landed', reason: null, timestamps: { ...record.timestamps, landed: queue.nowIso() } });

    const out = await autoQuarantine.releaseExecute({ ctx: { root, cwd: world.repo }, due: { tip: v } });
    assert.strictEqual(out.released.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(out.released[0].removed, [{ file: X.file, test: X.test }]);
    assert.ok(metricLines(world).length > 0, 'the terminal transition is still on the record');
  });
});
