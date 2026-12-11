'use strict';
// The automatic whole-file pass receipt producer — the queue-side TRIGGER
// (`lib/landing/receipt-producer.js`) and the detached DRIVER (`tools/receipt-producer.js`).
//
// Everything runs on a SCRATCH directory under os.tmpdir(): no landing root, no refs/landing, no real
// deflake. The trigger's spawn is injected; the driver's runner/runner-worktree hooks are injected, so
// the green/red/store/history paths are driven without a repository.

const { test, describe, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const producer = require('../lib/landing/receipt-producer');
const driver = require('../../../tools/receipt-producer');
const receiptLib = require('../../../tools/whole-file-pass-receipt');
const { binDirName, binScript } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The driver script's ABSOLUTE path: a fixture this file writes into a scratch dir requires it, and
// the OSS export renames the repo-root script dir (`tools/`), so the literal `bin` segment is never
// spelled here (packages/shared/repo-root.js#binScript resolves it, repo-root-join-lint).
const DRIVER_SCRIPT = binScript('receipt-producer.js', __dirname);
// The launcher the driver is started through, the same absolute path `spawnDetached` computes.
const DURABLE_JOB_SCRIPT = binScript('durable-job.js', __dirname);

// The repository's script directory as THIS tree spells it (`bin` here, `tools` in the OSS export):
// the driver resolves its own producer script through the same helper, so the stub must sit where it
// will look for it.
const REPO_BIN_DIR = binDirName(__dirname);

const FILE = 'tests/bounded-label.test.js';
const TIP = 'a'.repeat(40);
const OTHER_TIP = 'b'.repeat(40);

let scratchRoots = [];

function mkScratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-producer-test-'));
  scratchRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort scratch cleanup — never fail the suite over a temp dir */
    }
  }
  scratchRoots = [];
});

// The store path the trigger and the sweep both compute, from the producer's own rule.
function receiptRel(repoRoot, file = FILE, layout = 'tools') {
  return receiptLib.receiptPath(file, layout, { repoRoot });
}

function receiptText(file, layout, sha) {
  return `${JSON.stringify(receiptLib.buildReceipt({
    file, layout, sha, testBlob: '', runs: 3, passed: 3, failed: 0, at: '2026-12-01T00:00:00.000Z', producer: 'test-fixture',
  }), null, 2)}\n`;
}

function writeStoreReceipt(store, repoRoot, file, layout, sha) {
  const rel = receiptRel(repoRoot, file, layout);
  const abs = path.join(store, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, receiptText(file, layout, sha));
  return rel;
}

// The git runner the receipt reader uses: "everything is an ancestor" and "nothing changed between".
const greenGit = () => ({ status: 0, stdout: '' });

// ── lib/landing/receipt-producer.js — claimIsLive ──────────────────────────────────────────────

describe('receipt-producer — claimIsLive', () => {
  const future = new Date(Date.now() + 60000).toISOString();
  const past = new Date(Date.now() - 60000).toISOString();

  test('live only when the pid is alive AND the deadline has not lapsed', () => {
    assert.strictEqual(producer.claimIsLive({ pid: 1, deadlineAt: future }, Date.now(), () => true), true);
    assert.strictEqual(producer.claimIsLive({ pid: 1, deadlineAt: future }, Date.now(), () => false), false);
    assert.strictEqual(producer.claimIsLive({ pid: 1, deadlineAt: past }, Date.now(), () => true), false);
    assert.strictEqual(producer.claimIsLive({ pid: 'x', deadlineAt: future }, Date.now(), () => true), false);
    assert.strictEqual(producer.claimIsLive(null, Date.now(), () => true), false);
  });

  // The durable-job launch means the claim carries a UNIT while the driver has not re-stamped yet.
  test('a claim naming a unit but no usable pid is live until its deadline (launcher-to-driver window)', () => {
    assert.strictEqual(producer.claimIsLive({ pid: null, unit: 'ctm-job-receipt-producer-x-1', deadlineAt: future }, Date.now(), () => false), true);
    assert.strictEqual(producer.claimIsLive({ unit: 'ctm-job-receipt-producer-x-1', deadlineAt: past }, Date.now(), () => false), false, 'an expired claim is reclaimed even with a unit');
    assert.strictEqual(producer.claimIsLive({ pid: null, deadlineAt: future }, Date.now(), () => false), false, 'neither pid nor unit is never live');
    assert.strictEqual(producer.claimIsLive({ pid: 0, unit: '', deadlineAt: future }, Date.now(), () => false), false, 'an empty unit name is not an owner');
  });

  test('once the driver re-stamps its own pid, a dead driver is reclaimed at once (unit is not a shield)', () => {
    assert.strictEqual(producer.claimIsLive({ pid: 4242, unit: 'ctm-job-receipt-producer-x-1', deadlineAt: future }, Date.now(), () => false), false);
    assert.strictEqual(producer.claimIsLive({ pid: 4242, unit: 'ctm-job-receipt-producer-x-1', deadlineAt: future }, Date.now(), () => true), true);
  });
});

// ── lib/landing/receipt-producer.js — the ABSENT-tooling path (`bin/` outside the public payload) ─
//
// The create-memda public runtime does not carry the repo-root `bin/`, so BOTH lazy loaders
// (`receiptLib`, `driverModule`) must return null on MODULE_NOT_FOUND, and every caller must read that
// null as "no producer tooling here": `request` reports `unavailable` and spawns nothing, and
// `satisfiedInStore` reads no store. A module that is present-but-broken is a real error and rethrows.

describe('receipt-producer — absent tooling (create-memda public runtime)', () => {
  test('the two lazy loaders resolve at head (bin/ is present in this tree)', () => {
    // The loaders are direct literal `require(…)` inside a try/catch (the `releaseGuard()` shape the
    // public-runtime-closure guard reviewed), so the ONLY null case is a runtime without the repo-root
    // bin/, which cannot be produced in-tree. Here they must resolve.
    assert.ok(producer.receiptLib(), 'the real receipt lib resolves at head');
    assert.ok(producer.driverModule(), 'the real driver resolves at head');
    // The phase predicate's module resolves too (its one home is tools/quarantine-lib.js).
    assert.ok(producer.quarantineLib(), 'the real quarantine lib resolves at head');
  });

  test('request reports `unavailable` and spawns nothing when the driver module is absent', async () => {
    const base = mkScratch();
    const landing = path.join(base, 'landing');
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      driver: () => null, // what driverModule() returns in a payload without tools/receipt-producer
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'unavailable', JSON.stringify(out));
    assert.strictEqual(out.skipped, 'unavailable');
    assert.strictEqual(producer.readClaim(producer.producerRoot(landing)), null, 'no claim is written when nothing can run');
  });

  test('request still spawns when a spawn is injected even though the driver module is absent', async () => {
    const base = mkScratch();
    const landing = path.join(base, 'landing');
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      driver: () => null, // absent tooling must NOT veto an injected spawn (the unit-test seam)
      spawn: () => ({ pid: 4242, logPath: '/log/producer.log' }),
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.pid, 4242);
  });

  test('a THROWING driver loader is NOT swallowed — a present-but-broken module is a defect', async () => {
    const base = mkScratch();
    await assert.rejects(
      producer.request({ workdir: base, root: path.join(base, 'landing'), tip: TIP, rows: [{ file: FILE, layout: 'tools' }], driver: () => { throw new Error('boom'); } }),
      /boom/,
    );
  });

  test('defaultSpawn returns null (no throw, nothing spawned) when its loader finds no driver', () => {
    assert.strictEqual(producer.defaultSpawn({}, () => null), null);
  });

  test('satisfiedInStore reads no store and is unsatisfied when the receipt lib is absent', async () => {
    const base = mkScratch();
    // Even though a store copy EXISTS on disk, a null lib means we cannot name its path — so nothing is
    // read and the row is treated as unsatisfied (the sweep then holds it, exactly as before).
    const store = producer.storeDir(producer.producerRoot(path.join(base, 'landing')));
    writeStoreReceipt(store, base, FILE, 'tools', TIP);
    const ok = await producer.satisfiedInStore({
      base: producer.producerRoot(path.join(base, 'landing')), workdir: base, tip: TIP, file: FILE, layout: 'tools', run: greenGit, lib: null,
    });
    assert.strictEqual(ok, false, 'a null receipt lib means no store read and no satisfaction');
  });
});

// ── lib/landing/receipt-producer.js — request (the non-blocking trigger) ────────────────────────

describe('receipt-producer — request', () => {
  let base; let landing; let calls;

  beforeEach(() => {
    base = mkScratch();
    landing = path.join(base, 'landing');
    calls = [];
  });

  const fakeSpawn = (res = { pid: 4242, logPath: '/log/producer.log' }) => (opts) => {
    calls.push(opts);
    return res;
  };

  test('spawns ONCE with the store/claim/base and returns synchronously-started', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(),
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.file, FILE);
    assert.strictEqual(out.layout, 'tools');
    assert.strictEqual(out.pid, 4242);
    assert.strictEqual(calls.length, 1, 'exactly one spawn');
    const opts = calls[0];
    assert.strictEqual(opts.tip, TIP);
    assert.strictEqual(opts.file, FILE);
    assert.strictEqual(opts.layout, 'tools');
    assert.strictEqual(opts.store, producer.storeDir(producer.producerRoot(landing)));
    assert.strictEqual(opts.claim, producer.claimPath(producer.producerRoot(landing)));
    // The claim was written, naming the SPAWNED child and carrying a future deadline.
    const claim = producer.readClaim(producer.producerRoot(landing));
    assert.strictEqual(claim.pid, 4242);
    assert.strictEqual(claim.file, FILE);
    assert.strictEqual(claim.tip, TIP);
    assert.ok(Date.parse(claim.deadlineAt) > Date.now(), 'deadline is in the future');
  });

  test('the claim names the SPAWNED child pid, not the runner pid', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      spawn: fakeSpawn({ pid: 987654, logPath: '/log/child.log' }),
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.pid, 987654);
    const claim = producer.readClaim(producer.producerRoot(landing));
    assert.strictEqual(claim.pid, 987654, 'claim carries the child pid, not the runner pid');
    assert.notStrictEqual(claim.pid, process.pid, 'the runner pid is never the claim owner');
  });

  test('a spawn that returns no pid writes NO claim and reports spawn_failed', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      spawn: fakeSpawn({}), // no pid
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'spawn_failed');
    assert.match(out.error, /no pid/);
    assert.strictEqual(producer.readClaim(producer.producerRoot(landing)), null, 'no claim written for a pid-less spawn');
  });

  test('a spawn that returns pid 0 writes NO claim and reports spawn_failed', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      spawn: fakeSpawn({ pid: 0 }),
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'spawn_failed');
    assert.strictEqual(producer.readClaim(producer.producerRoot(landing)), null, 'a non-positive pid is never a claim owner');
  });

  test('a second request while the claim is LIVE makes no second spawn', async () => {
    await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    calls = [];
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(), isAlive: () => true,
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'running');
    assert.strictEqual(out.file, FILE);
    assert.strictEqual(calls.length, 0, 'no second spawn while the claim is live');
  });

  // Under systemd the launcher is a durable-job UNIT whose pid is already gone by the time the
  // driver starts, so the claim names the unit and NO pid until the driver re-stamps. No `isAlive` is
  // injected here: the real pid rule would read the null pid as dead and start a SECOND producer.
  test('the claim stays live across the launcher-to-driver handoff (unit claim, no pid yet)', async () => {
    const first = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      spawn: fakeSpawn({ pid: null, unit: 'ctm-job-receipt-producer-20261204t000000z-1', logPath: '/log/producer.log' }),
    });
    assert.strictEqual(first.started, true, JSON.stringify(first));
    assert.strictEqual(first.unit, 'ctm-job-receipt-producer-20261204t000000z-1');
    const claim = producer.readClaim(producer.producerRoot(landing));
    assert.strictEqual(claim.pid, null, 'no launcher pid is recorded as the owner');
    assert.strictEqual(claim.unit, 'ctm-job-receipt-producer-20261204t000000z-1');

    calls = [];
    const second = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(),
    });
    assert.strictEqual(second.started, false, JSON.stringify(second));
    assert.strictEqual(second.reason, 'running', 'the unit keeps the claim live through the handoff');
    assert.strictEqual(calls.length, 0, 'no second producer starts in the handoff window');
  });

  test('a unit-only claim whose deadline has lapsed is reclaimed', async () => {
    const claim = producer.claimPath(producer.producerRoot(landing));
    fs.mkdirSync(path.dirname(claim), { recursive: true });
    producer.writeClaim(producer.producerRoot(landing), {
      contract: 1, pid: null, unit: 'ctm-job-receipt-producer-old-1', file: FILE, layout: 'tools', tip: TIP,
      startedAt: '2026-01-01T00:00:00.000Z', deadlineAt: '2026-01-01T00:10:00.000Z',
    });
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(),
    });
    assert.strictEqual(out.started, true, `an expired unit claim is reclaimed: ${JSON.stringify(out)}`);
    assert.strictEqual(calls.length, 1);
  });

  test('a claim whose pid is DEAD (or whose deadline lapsed) is reclaimed and respawned', async () => {
    await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    calls = [];
    const dead = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(), isAlive: () => false,
    });
    assert.strictEqual(dead.started, true, `dead-pid claim should be reclaimed: ${JSON.stringify(dead)}`);
    assert.strictEqual(calls.length, 1);

    // Now an EXPIRED deadline (pid alive) — also reclaimed.
    const claimPath = producer.claimPath(producer.producerRoot(landing));
    producer.writeClaim(producer.producerRoot(landing), {
      contract: 1, pid: process.pid, file: FILE, layout: 'tools', tip: TIP,
      startedAt: '2026-01-01T00:00:00.000Z', deadlineAt: '2026-01-01T00:10:00.000Z',
    });
    calls = [];
    const expired = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(), isAlive: () => true,
    });
    assert.strictEqual(expired.started, true, `expired claim should be reclaimed: ${JSON.stringify(expired)}`);
    assert.strictEqual(calls.length, 1);
    assert.ok(fs.existsSync(claimPath), 'the reclaimed claim was rewritten for the new run');
  });

  test('a RED run within the 6 h back-off is skipped, naming the log path', async () => {
    const at = new Date(Date.now() - 3600 * 1000).toISOString();
    fs.mkdirSync(producer.producerRoot(landing), { recursive: true });
    fs.writeFileSync(producer.historyPath(producer.producerRoot(landing)), `${JSON.stringify({
      file: FILE, layout: 'tools', tip: TIP, verdict: 'red', logPath: 'tests/.deflake/bounded-label.test-20261201.log', at,
    })}\n`);
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(),
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'backing_off');
    assert.match(out.logPath, /bounded-label.test-20261201\.log$/);
    assert.strictEqual(calls.length, 0, 'no spawn while backing off');
  });

  test('a red run OLDER than the back-off window is retried', async () => {
    const at = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
    fs.mkdirSync(producer.producerRoot(landing), { recursive: true });
    fs.writeFileSync(producer.historyPath(producer.producerRoot(landing)), `${JSON.stringify({ file: FILE, layout: 'tools', verdict: 'red', logPath: null, at })}\n`);
    const out = await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    assert.strictEqual(out.started, true, JSON.stringify(out));
  });

  // A `not_run` line says the campaign judged NOTHING (the broker never admitted a
  // test), so it is host-load noise rather than a verdict about the file -- it earns the SHORT back-off
  // and the next sweep or two retries it, instead of sitting out the red 6 h.
  function writeHistory(verdict, at) {
    fs.mkdirSync(producer.producerRoot(landing), { recursive: true });
    fs.writeFileSync(producer.historyPath(producer.producerRoot(landing)), `${JSON.stringify({
      file: FILE, layout: 'tools', verdict, logPath: 'tests/.deflake/bounded-label.test-20261201.log', at,
    })}\n`);
  }

  test('the back-off rule names its two windows', () => {
    assert.strictEqual(producer.BACKOFF_MS, 6 * 60 * 60 * 1000);
    assert.strictEqual(producer.NOT_RUN_BACKOFF_MS, 30 * 60 * 1000);
    assert.strictEqual(producer.backoffMsFor('not_run'), producer.NOT_RUN_BACKOFF_MS);
    assert.strictEqual(producer.backoffMsFor('red'), producer.BACKOFF_MS);
    assert.strictEqual(producer.backoffMsFor('incomplete'), producer.BACKOFF_MS);
    assert.strictEqual(producer.backoffMsFor('invalid_receipt'), producer.BACKOFF_MS);
  });

  test('a not_run line is backed off inside its 30 min window, naming its log path', async () => {
    writeHistory('not_run', new Date(Date.now() - 20 * 60 * 1000).toISOString());
    const out = await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'backing_off');
    assert.match(out.logPath, /bounded-label\.test-20261201\.log$/);
    assert.strictEqual(calls.length, 0, 'no spawn while backing off');
  });

  test('a not_run line OLDER than 30 min is retried, though it is far inside the red window', async () => {
    writeHistory('not_run', new Date(Date.now() - 45 * 60 * 1000).toISOString());
    const out = await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    assert.strictEqual(out.started, true, `a 45 min-old not_run must be retried: ${JSON.stringify(out)}`);
    assert.strictEqual(calls.length, 1);
  });

  test('a not_run line whose timestamp cannot be read is retried, never trusted as a back-off', async () => {
    writeHistory('not_run', 'not-a-date');
    const out = await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    assert.strictEqual(out.started, true, JSON.stringify(out));
  });

  test('a row already satisfied in the store is skipped (no spawn)', async () => {
    const store = producer.storeDir(producer.producerRoot(landing));
    writeStoreReceipt(store, base, FILE, 'tools', TIP);
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn(), run: greenGit,
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'satisfied');
    assert.strictEqual(out.satisfied, 1);
    assert.strictEqual(calls.length, 0);
  });

  test('an empty worklist and a missing tip are no-ops', async () => {
    assert.strictEqual((await producer.request({ workdir: base, root: landing, tip: TIP, rows: [] })).reason, 'nothing_to_do');
    assert.strictEqual((await producer.request({ root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }] })).reason, 'invalid_input');
  });

  // A `phase:<name>` row quarantines a LINT PHASE, not a test file
  // (`tools/quarantine-lib.js#isPhaseFile`), so there is no whole-file pass for the producer to run. The
  // guard already keeps phase rows off this worklist; `normalizeRows` drops them defensively so no
  // producer run is ever spawned for one. Neutral phase names: no project directory is spelled here.
  test('normalizeRows drops phase rows and keeps test rows', () => {
    assert.deepStrictEqual(
      producer.normalizeRows([
        { file: 'phase:lint-phase', layout: 'tools' },
        { file: FILE, layout: 'tools' },
        { file: 'phase:other-phase', layout: 'tools' },
        { file: FILE, layout: 'export' },
      ]),
      [{ file: FILE, layout: 'tools' }, { file: FILE, layout: 'export' }],
    );
  });

  test('normalizeRows with no phase predicate (null lib) drops nothing — the runtime-snapshot path', () => {
    // `quarantineLib()` returns null in a public runtime without the repo-root bin/ (the two loaders'
    // shared null case). Nothing can be classified then, so a row is carried through unchanged — and
    // that runtime has no release guard, so no phase row is put on this worklist there anyway.
    assert.deepStrictEqual(
      producer.normalizeRows([{ file: 'phase:lint-phase', layout: 'tools' }], null),
      [{ file: 'phase:lint-phase', layout: 'tools' }],
    );
  });

  test('request with ONLY phase rows reports nothing_to_do and spawns nothing', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP,
      rows: [{ file: 'phase:lint-phase', layout: 'tools' }, { file: 'phase:other-phase', layout: 'tools' }],
      spawn: fakeSpawn(),
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'nothing_to_do', JSON.stringify(out));
    assert.strictEqual(calls.length, 0, 'no producer run is spawned for a phase row');
    assert.strictEqual(producer.readClaim(producer.producerRoot(landing)), null, 'no claim is written for a phase row');
  });

  test('a phase row beside a real row is dropped, and the real row still spawns', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP,
      rows: [{ file: 'phase:lint-phase', layout: 'tools' }, { file: FILE, layout: 'tools' }],
      spawn: fakeSpawn(),
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.file, FILE, 'the real row is the one spawned, never the phase row');
    assert.strictEqual(calls.length, 1);
  });

  test('a THROWING spawn is reported as spawn_failed and the claim is released', async () => {
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }],
      spawn: () => { throw new Error('boom'); },
    });
    assert.strictEqual(out.started, false);
    assert.strictEqual(out.reason, 'spawn_failed');
    assert.match(out.error, /boom/);
    assert.strictEqual(producer.readClaim(producer.producerRoot(landing)), null, 'claim released after a failed spawn');
  });

  // ONE launch drains EVERY usable row, serially. Before this, `request` picked a
  // single row and spawned a single-file driver, so ~74 held rows took ~74 launches. Now the trigger
  // writes the ORDERED worklist and spawns ONCE with ONE claim; the detached driver drains it one file
  // at a time. This drives the whole seam chain (trigger -> worklist -> driver batch) on a scratch store.
  test('ONE launch drains TWO queued rows — one spawn, one claim, two per-file receipts', async () => {
    const FILE_A = 'tests/alpha.test.js';
    const FILE_B = 'tests/beta.test.js';
    let spawned = null;
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP,
      rows: [{ file: FILE_A, layout: 'tools' }, { file: FILE_B, layout: 'tools' }],
      spawn: (opts) => { spawned = opts; return { pid: 4242, logPath: '/log/producer.log' }; },
      run: greenGit,
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.count, 2, 'both rows are handed to the one launch');
    assert.strictEqual(out.file, FILE_A, 'the response names the first row');
    assert.deepStrictEqual(spawned.rows,
      [{ file: FILE_A, layout: 'tools' }, { file: FILE_B, layout: 'tools' }], 'the whole worklist in order');
    // ONE claim (naming the spawned child) and ONE worklist file carrying both rows in order.
    const root = producer.producerRoot(landing);
    assert.strictEqual(producer.readClaim(root).pid, 4242, 'exactly one claim for the batch');
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(spawned.worklist, 'utf8')).rows,
      [{ file: FILE_A, layout: 'tools' }, { file: FILE_B, layout: 'tools' }],
      'the worklist the driver reads carries both rows',
    );
    // The detached driver (its own seam) drains the worklist serially.
    const rows = driver.readWorklist(spawned.worklist);
    const results = await driver.runBatch({
      repo: base, tip: TIP, store: spawned.store, claim: spawned.claim, rows,
      prepareWorktree: () => {}, cleanupWorktree: () => {}, git: greenGit,
      run: ({ file, layout }) => ({ verdict: 'green', logPath: null, receiptText: receiptText(file, layout, TIP) }),
    });
    assert.deepStrictEqual(results.map((r) => [r.file, r.verdict]),
      [[FILE_A, 'green'], [FILE_B, 'green']], `both rows produced: ${JSON.stringify(results)}`);
    // TWO store copies (one per row) — the whole point: two receipts from ONE launch.
    for (const rel of results.map((r) => r.stored)) {
      assert.ok(rel && fs.existsSync(path.join(spawned.store, rel)), `receipt stored at ${rel}`);
    }
    // TWO history lines, one per file.
    const history = fs.readFileSync(producer.historyPath(root), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(history.length, 2, 'one history line per row');
    assert.deepStrictEqual(history.map((h) => h.file).sort(), [FILE_A, FILE_B].sort());
  });

  test('a two-row batch request spawns nothing while a LIVE claim exists (single flight kept)', async () => {
    // The single-flight invariant is unchanged by the batch: while a claim is live, a second `request`
    // that would hand over TWO rows still spawns nothing.
    await producer.request({ workdir: base, root: landing, tip: TIP, rows: [{ file: FILE, layout: 'tools' }], spawn: fakeSpawn() });
    calls = [];
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP,
      rows: [{ file: 'tests/a.test.js', layout: 'tools' }, { file: 'tests/b.test.js', layout: 'tools' }],
      spawn: fakeSpawn(), isAlive: () => true,
    });
    assert.strictEqual(out.started, false, JSON.stringify(out));
    assert.strictEqual(out.reason, 'running');
    assert.strictEqual(calls.length, 0, 'no second spawn while the claim is live');
  });

  test('the worklist skips a store-satisfied row and a backing-off row, handing over the rest in order', async () => {
    const SAT = 'tests/satisfied.test.js';
    const OFF = 'tests/backing-off.test.js';
    const OK = 'tests/ok.test.js';
    // SAT already has a stored receipt; OFF is inside its red back-off window; OK is fresh.
    writeStoreReceipt(producer.storeDir(producer.producerRoot(landing)), base, SAT, 'tools', TIP);
    fs.mkdirSync(producer.producerRoot(landing), { recursive: true });
    fs.writeFileSync(producer.historyPath(producer.producerRoot(landing)), `${JSON.stringify({
      file: OFF, layout: 'tools', verdict: 'red', logPath: null, at: new Date(Date.now() - 3600 * 1000).toISOString(),
    })}\n`);
    let spawned = null;
    const out = await producer.request({
      workdir: base, root: landing, tip: TIP,
      rows: [{ file: SAT, layout: 'tools' }, { file: OFF, layout: 'tools' }, { file: OK, layout: 'tools' }],
      spawn: (opts) => { spawned = opts; return { pid: 7, logPath: null }; },
      run: greenGit,
    });
    assert.strictEqual(out.started, true, JSON.stringify(out));
    assert.strictEqual(out.satisfied, 1, 'the satisfied row is counted, not handed over');
    assert.deepStrictEqual(spawned.rows, [{ file: OK, layout: 'tools' }], 'only the usable row is handed over');
  });
});

// ── tools/receipt-producer.js — runProducer (the detached driver) ─────────────────────────────────

describe('receipt-producer — runProducer', () => {
  let base; let store; let claim;

  beforeEach(() => {
    base = mkScratch();
    store = path.join(base, 'store');
    claim = path.join(base, 'claim.json');
  });

  const noop = () => {};
  const opts = (run) => ({
    repo: base, wt: base, tip: TIP, file: FILE, layout: 'tools', store, claim,
    prepareWorktree: noop, cleanupWorktree: noop, run, git: greenGit,
  });

  test('GREEN writes the store copy at the receipt path and records a green history line', async () => {
    const result = await driver.runProducer(opts(() => ({ verdict: 'green', logPath: 'tests/.deflake/x.log', receiptText: receiptText(FILE, 'tools', TIP) })));
    assert.strictEqual(result.verdict, 'green', JSON.stringify(result));
    const rel = receiptRel(base, FILE, 'tools');
    assert.strictEqual(result.stored, rel);
    assert.ok(fs.existsSync(path.join(store, rel)), 'store copy written');
    assert.strictEqual(fs.readFileSync(path.join(store, rel), 'utf8'), receiptText(FILE, 'tools', TIP));
    const history = fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0].verdict, 'green');
    assert.strictEqual(history[0].stored, rel);
  });

  test('RED writes NO store copy and records a red history line with the log path', async () => {
    const result = await driver.runProducer(opts(() => ({ verdict: 'red', logPath: 'tests/.deflake/bounded-label.test-20261201.log', reason: 'exit 1' })));
    assert.strictEqual(result.verdict, 'red');
    assert.strictEqual(result.stored, null);
    assert.ok(!fs.existsSync(store), 'no store directory for a red run');
    const history = JSON.parse(fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8').trim());
    assert.strictEqual(history.verdict, 'red');
    assert.match(history.logPath, /bounded-label\.test-20261201\.log$/);
  });

  test('a receipt that does NOT verify against the tip is not stored (`invalid_receipt`)', async () => {
    // The receipt names a DIFFERENT sha than the tip, and the fake git reports the file CHANGED since
    // that sha — the range reader's `stale_tip` condition.
    const staleGit = (cwd, args) => ({ status: 0, stdout: args[0] === 'diff' ? `${FILE}\n` : '' });
    const result = await driver.runProducer({
      ...opts(() => ({ verdict: 'green', logPath: null, receiptText: receiptText(FILE, 'tools', OTHER_TIP) })),
      git: staleGit,
    });
    assert.strictEqual(result.verdict, 'invalid_receipt', JSON.stringify(result));
    assert.strictEqual(result.stored, null);
    assert.ok(!fs.existsSync(store), 'a stale receipt is never stored');
  });

  test('a THROWING runner is recorded as incomplete and the claim is released', async () => {
    producer.writeClaim(base, { contract: 1, pid: process.pid, file: FILE, layout: 'tools', tip: TIP, startedAt: 'x', deadlineAt: 'y' });
    const result = await driver.runProducer(opts(() => { throw new Error('deflaky'); }));
    assert.strictEqual(result.verdict, 'incomplete');
    assert.match(result.reason, /deflaky/);
    assert.strictEqual(result.stored, null);
    assert.strictEqual(producer.readClaim(base), null, 'a crashed run releases its own claim');
  });
});

// ── tools/receipt-producer.js — runBatch (ONE launch, MANY rows, serially) ────────────────────────

describe('receipt-producer — runBatch', () => {
  let base; let store; let claim;
  const FILE_A = 'tests/alpha.test.js';
  const FILE_B = 'tests/beta.test.js';

  beforeEach(() => {
    base = mkScratch();
    store = path.join(base, 'store');
    claim = path.join(base, 'claim.json');
  });

  const noop = () => {};
  // A batch whose every row goes green, writing the per-file receipt into the store.
  const greenBatch = (rows) => ({
    repo: base, wt: base, tip: TIP, store, claim, rows,
    prepareWorktree: noop, cleanupWorktree: noop, git: greenGit,
    run: ({ file, layout }) => ({ verdict: 'green', logPath: null, receiptText: receiptText(file, layout, TIP) }),
  });

  test('drains every row serially, ONE store copy and ONE history line per row, and releases the claim once', async () => {
    producer.writeClaim(base, { contract: 1, pid: process.pid, file: FILE_A, layout: 'tools', tip: TIP, startedAt: 'x', deadlineAt: 'y' });
    const results = await driver.runBatch(greenBatch([{ file: FILE_A, layout: 'tools' }, { file: FILE_B, layout: 'tools' }]));
    assert.strictEqual(results.length, 2, JSON.stringify(results));
    assert.deepStrictEqual(results.map((r) => [r.file, r.verdict]), [[FILE_A, 'green'], [FILE_B, 'green']]);
    for (const rel of results.map((r) => r.stored)) {
      assert.ok(rel && fs.existsSync(path.join(store, rel)), `store copy at ${rel}`);
    }
    const history = fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(history.length, 2, 'one history line per row');
    assert.strictEqual(producer.readClaim(base), null, 'the batch releases its claim ONCE, at the end');
  });

  test('stops cleanly when the deadline is near, leaving the remaining rows for the next sweep', async () => {
    // A 90 min budget and a clock that advances 40 min per read: the check before row 3 sees only
    // -30 min left (well inside the margin), so rows 1-2 run and row 3 is left for the next sweep.
    let t = 0;
    const step = 40 * 60 * 1000;
    const clock = () => { const value = t; t += step; return value; };
    const rows = [{ file: FILE_A, layout: 'tools' }, { file: FILE_B, layout: 'tools' }, { file: 'tests/gamma.test.js', layout: 'tools' }];
    const results = await driver.runBatch({ ...greenBatch(rows), deadlineMs: 90 * 60 * 1000, clock });
    assert.deepStrictEqual(results.map((r) => r.file), [FILE_A, FILE_B], `row 3 waits for the next sweep: ${JSON.stringify(results)}`);
    const history = fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(history.length, 2, 'only the started rows wrote a history line');
  });

  test('leaves rows unstarted once less than the margin remains (deadline stop)', async () => {
    // The FIRST check already sees the deadline at hand (budget == margin, elapsed 0), so NO row starts.
    const results = await driver.runBatch({ ...greenBatch([{ file: FILE_A, layout: 'tools' }]), deadlineMs: driver.DEADLINE_MARGIN_MS, clock: () => 0 });
    assert.deepStrictEqual(results, [], 'nothing starts inside the margin');
    assert.strictEqual(fs.existsSync(path.join(base, 'history.jsonl')), false, 'no history line for a skipped row');
  });

  test('a row whose runner throws is recorded incomplete and the claim is still released', async () => {
    producer.writeClaim(base, { contract: 1, pid: process.pid, file: FILE_A, layout: 'tools', tip: TIP, startedAt: 'x', deadlineAt: 'y' });
    const results = await driver.runBatch({
      ...greenBatch([{ file: FILE_A, layout: 'tools' }]),
      run: () => { throw new Error('boom-batch'); },
    });
    assert.strictEqual(results.length, 1, JSON.stringify(results));
    assert.strictEqual(results[0].verdict, 'incomplete');
    assert.match(results[0].reason, /boom-batch/);
    assert.strictEqual(producer.readClaim(base), null, 'the claim is released even when a row throws');
  });
});

// ── tools/receipt-producer.js — readWorklist (the worklist reader, and its failure paths) ─────────

describe('receipt-producer — readWorklist', () => {
  test('reads the ordered rows and drops nothing', () => {
    const dir = mkScratch();
    const file = path.join(dir, 'worklist.json');
    fs.writeFileSync(file, JSON.stringify({ contract: 1, tip: TIP, rows: [{ file: FILE, layout: 'tools' }, { file: 'tests/x.test.js', layout: 'export' }] }));
    assert.deepStrictEqual(driver.readWorklist(file), [{ file: FILE, layout: 'tools' }, { file: 'tests/x.test.js', layout: 'export' }]);
  });

  test('returns null for a MISSING file, a TORN file, an empty list, and a bad row', () => {
    const dir = mkScratch();
    assert.strictEqual(driver.readWorklist(path.join(dir, 'nope.json')), null, 'missing file');
    const torn = path.join(dir, 'torn.json');
    fs.writeFileSync(torn, '{ not json');
    assert.strictEqual(driver.readWorklist(torn), null, 'torn JSON');
    const empty = path.join(dir, 'empty.json');
    fs.writeFileSync(empty, JSON.stringify({ rows: [] }));
    assert.strictEqual(driver.readWorklist(empty), null, 'empty worklist');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ rows: [{ file: FILE, layout: 'no-such-layout' }] }));
    assert.strictEqual(driver.readWorklist(bad), null, 'an unknown layout is not a runnable row');
    const noFile = path.join(dir, 'nofile.json');
    fs.writeFileSync(noFile, JSON.stringify({ rows: [{ layout: 'tools' }] }));
    assert.strictEqual(driver.readWorklist(noFile), null, 'a row with no file is not runnable');
  });
});

// ── tools/receipt-producer.js — a campaign that judged NOTHING is `not_run`, not `red` ───────────
//
// When every repetition executed no test (the broker never admitted one: admission expiry, a launcher
// that never spawned), the producer campaigns exit 1 and write no receipt -- which the driver read as
// `red`. That is the same verdict a real failure gets, so host-load noise cost the row the 6 h red
// back-off and read to an operator as "this file fails". The producer's OWN tally already
// distinguishes the two (`inconclusive` for tools/deflake.sh, `not run` for the export producer), so the
// driver reads it: a positive not-run count with no `=== run i/N: FAIL` line is `not_run`. A real
// failure, a run with no log at all, and a torn/absent TALLY all keep their earlier verdict.
describe('receipt-producer — realRun reports a campaign that judged nothing as not_run', () => {
  const RUN_LOG = 'tests/.deflake/bounded-label-20261201.log';

  // A worktree with its own producer script: `tools` runs `tools/deflake.sh` through the platform shell
  // (so the script carries a shebang and +x), `export` runs `tools/export-layout-deflake.js` on node.
  function mkProducerWorktree(layout, scriptSource) {
    const wt = mkScratch();
    const script = layout === 'export' ? 'export-layout-deflake.js' : 'deflake.sh';
    fs.mkdirSync(path.join(wt, REPO_BIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(wt, REPO_BIN_DIR, script), scriptSource);
    if (layout !== 'export') fs.chmodSync(path.join(wt, REPO_BIN_DIR, script), 0o755);
    return wt;
  }

  // The tools stub: writes the evidence log the real tools/deflake.sh would have written, then exits 1.
  const toolsStub = (logName, logText, exitCode) => `#!/bin/sh
mkdir -p tests/.deflake
cat > tests/.deflake/${logName} <<'DEFLAKE_LOG'
${logText}
DEFLAKE_LOG
exit ${exitCode}
`;

  // The export stub: the same, as a node script (tools/receipt-producer.js spawns it via process.execPath).
  const exportStub = (logName, logText, exitCode) => `'use strict';
const fs = require('node:fs');
fs.mkdirSync('tests/.deflake', { recursive: true });
fs.writeFileSync('tests/.deflake/${logName}', ${JSON.stringify(logText)});
process.exit(${exitCode});
`;

  test('campaignNotRun reads the producer tally, and never overrides a FAIL run line', () => {
    assert.strictEqual(driver.campaignNotRun(''), false, 'no log is never evidence of "not run"');
    assert.strictEqual(driver.campaignNotRun('TALLY: 3/3 passed, 0/3 failed, 0/3 incomplete'), false);
    assert.strictEqual(
      driver.campaignNotRun('TALLY: 0/1 passed, 0/1 failed, 0/1 incomplete, 0/1 inconclusive'),
      false, 'a zero count is not the signal (the field is only written when non-zero)',
    );
    assert.strictEqual(
      driver.campaignNotRun('=== run 1/3: FAIL (failed; 2026-12-01T00:00:00.000Z, exit 1, 1.0s) ===\nTALLY: 2/3 passed, 1/3 failed, 0/3 incomplete'),
      false, 'a JUDGED failure is the news: a not-run count beside it must not soften it',
    );
    assert.strictEqual(driver.campaignNotRun('=== run 1/1: INCONCLUSIVE (2026-12-01T00:00:00Z) ===\nTALLY: 0/1 passed, 0/1 failed, 0/1 incomplete, 1/1 inconclusive'), true);
    assert.strictEqual(driver.campaignNotRun('=== run 1/3: NOT RUN (not run; 2026-12-01T00:00:00.000Z, exit 0, 1.0s) ===\nTALLY: 0/3 passed, 0/3 failed, 5 not run'), true);
  });

  test('a tools campaign that executed nothing is not_run with its log path, and a real FAIL stays red', () => {
    const notRunLog = `META: strict-first-attempt\n=== run 1/3: INCONCLUSIVE (2026-12-01T00:00:00Z) ===\n\nTALLY: 0/3 passed, 0/3 failed, 0/3 incomplete, 3/3 inconclusive\n`;
    const notRun = driver.realRun({ wt: mkProducerWorktree('tools', toolsStub('bounded-label-20261201.log', notRunLog, 1)), file: FILE, layout: 'tools' });
    assert.strictEqual(notRun.verdict, 'not_run', JSON.stringify(notRun));
    assert.strictEqual(notRun.logPath, RUN_LOG, 'the not-run verdict still names the evidence log');
    assert.strictEqual(notRun.receiptText, undefined, 'a not-run campaign has no receipt to store');
    assert.match(notRun.reason, /judged no run/);

    const failLog = `META: strict-first-attempt\n=== run 1/3: PASS (2026-12-01T00:00:00Z) ===\n\n=== run 2/3: FAIL (failed; 2026-12-01T00:00:00Z) ===\n\nTALLY: 2/3 passed, 1/3 failed, 0/3 incomplete\n`;
    const red = driver.realRun({ wt: mkProducerWorktree('tools', toolsStub('bounded-label-20261201.log', failLog, 1)), file: FILE, layout: 'tools' });
    assert.strictEqual(red.verdict, 'red', JSON.stringify(red));
    assert.strictEqual(red.logPath, RUN_LOG);
  });

  test('an export campaign that never judged is not_run; a run with no log at all keeps its old verdict', () => {
    const exportLog = `META: export-layout; runs=3; rev=HEAD\n=== run 1/3: NOT RUN (inconclusive (exit 3); 2026-12-01T00:00:00.000Z, exit 3, 1.0s) ===\n\nTALLY: 0/3 passed, 0/3 failed, 5 not run\n`;
    const notRun = driver.realRun({ wt: mkProducerWorktree('export', exportStub('bounded-label-export-20261201.log', exportLog, 1)), file: FILE, layout: 'export' });
    assert.strictEqual(notRun.verdict, 'not_run', JSON.stringify(notRun));
    assert.strictEqual(notRun.logPath, 'tests/.deflake/bounded-label-export-20261201.log');

    // No evidence log: nothing says a test did not run, so the earlier verdict stands -- exit 0 without
    // a receipt is `incomplete`, a non-zero exit without a receipt is `red`.
    const silent = '#!/bin/sh\nexit 0\n';
    const incomplete = driver.realRun({ wt: mkProducerWorktree('tools', silent), file: FILE, layout: 'tools' });
    assert.strictEqual(incomplete.verdict, 'incomplete', JSON.stringify(incomplete));
    assert.strictEqual(incomplete.logPath, null);
    const silentFail = '#!/bin/sh\nexit 1\n';
    const red = driver.realRun({ wt: mkProducerWorktree('tools', silentFail), file: FILE, layout: 'tools' });
    assert.strictEqual(red.verdict, 'red', JSON.stringify(red));
  });

  test('runProducer records a not_run history line with its log path', async () => {
    const base = mkScratch();
    const noop = () => {};
    const result = await driver.runProducer({
      repo: base, wt: base, tip: TIP, file: FILE, layout: 'tools', store: path.join(base, 'store'), claim: path.join(base, 'claim.json'),
      prepareWorktree: noop, cleanupWorktree: noop,
      run: () => ({ verdict: 'not_run', logPath: RUN_LOG, reason: 'campaign judged no run' }),
      git: greenGit,
    });
    assert.strictEqual(result.verdict, 'not_run');
    assert.strictEqual(result.stored, null, 'a not-run campaign stores nothing');
    const history = JSON.parse(fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8').trim());
    assert.strictEqual(history.verdict, 'not_run');
    assert.strictEqual(history.logPath, RUN_LOG, 'the history line names the log a reader can open');
  });
});

// ── tools/receipt-producer.js — the evidence-log stem ─────────────────────────────────────────────

describe('receipt-producer — fileStem / newestLog', () => {
  test('fileStem matches the producers\' `<basename>.test.js` rule', () => {
    // Both producers strip the literal `.test.js`: `tools/deflake.sh` (`${BASENAME%.test.js}`) and
    // `tools/export-layout-deflake.js`. The old `\.[^.]+$` left `bounded-label.test`, so no log matched.
    assert.strictEqual(driver.fileStem('tests/bounded-label.test.js'), 'bounded-label');
    assert.strictEqual(driver.fileStem('some/dir/tests/foo.test.js'), 'foo');
    assert.strictEqual(driver.fileStem('tests/plain.js'), 'plain.js', 'a non-.test.js file is left whole');
  });

  test('newestLog finds the tools log named by the producer, not the mis-stemmed one', () => {
    const dir = mkScratch();
    fs.writeFileSync(path.join(dir, 'bounded-label-20261201.log'), 'x');
    fs.writeFileSync(path.join(dir, 'bounded-label-20261202.log'), 'y');
    fs.writeFileSync(path.join(dir, 'other-20261201.log'), 'z');
    const found = driver.newestLog(dir, driver.fileStem('tests/bounded-label.test.js'));
    assert.strictEqual(path.basename(found), 'bounded-label-20261202.log');
    // The pre-fix stem finds nothing here — the exact symptom the e2e run exposed (a null history logPath).
    assert.strictEqual(driver.newestLog(dir, 'bounded-label.test'), null);
  });

  test('deflakeDir is ABSOLUTE under wt — a repo-relative dir read against the driver cwd misses', () => {
    // The e2e bug: `deflakeDir` returned `tests/.deflake` (relative), so `newestLog`'s readdirSync
    // resolved it against the DRIVER's cwd (the repo root), not the dedicated worktree -> null logPath.
    const wt = mkScratch();
    const dir = driver.deflakeDir(wt, 'tests/bounded-label.test.js');
    assert.ok(path.isAbsolute(dir), `deflakeDir must be absolute, got ${dir}`);
    assert.ok(dir.startsWith(wt), 'deflakeDir must live under wt');
    // A log the producer actually wrote under wt is found by the same (dir, stem) pair realRun uses.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bounded-label-20261201.log'), 'x');
    const found = driver.newestLog(dir, driver.fileStem('tests/bounded-label.test.js'));
    assert.strictEqual(path.basename(found), 'bounded-label-20261201.log');
  });

  test('newestLog finds the export-layout log (`<stem>-export-<date>.log`)', () => {
    const dir = mkScratch();
    fs.writeFileSync(path.join(dir, 'bounded-label-export-20261201.log'), 'x');
    const found = driver.newestLog(dir, `${driver.fileStem('tests/bounded-label.test.js')}-export`);
    assert.strictEqual(path.basename(found), 'bounded-label-export-20261201.log');
  });
});

// ── tools/receipt-producer.js — dependencySource / treeSubs (the TREE_SUBS read) ──────────────────
//
// Fix-forward: TREE_SUBS is read through the shell loader's own child-process probe
// instead of a literal `require('./deps-doctor')`, so the test-reach graph no longer folds
// deps-doctor's whole closure into every test that reaches this driver.

describe('receipt-producer — dependencySource / treeSubs', () => {
  test('treeSubs parses the probe output, mapping the repo root "." back to the empty string', () => {
    const run = () => ({ status: 0, stdout: '.\ntree-a\ntree-b\n' });
    assert.deepStrictEqual(driver.treeSubs(run), ['', 'tree-a', 'tree-b']);
  });

  test('treeSubs returns null when the probe fails (a tree without the materializer)', () => {
    assert.strictEqual(driver.treeSubs(() => ({ status: 1, stdout: '' })), null);
  });

  test('the real probe resolves in-tree with the repo root first', () => {
    const subs = driver.treeSubs();
    assert.ok(Array.isArray(subs), 'the real deps-doctor probe resolves in this tree');
    assert.strictEqual(subs[0], '', 'the repo-root tree is the empty string, first');
    assert.ok(subs.length > 1, 'the project trees follow the repo root');
  });

  test('an unreadable list borrows from the tree itself', () => {
    const base = mkScratch();
    assert.strictEqual(driver.dependencySource(base, () => null), base);
  });

  test('returns root when a TREE_SUBS tree under it already carries an install', () => {
    const base = mkScratch();
    fs.mkdirSync(path.join(base, 'node_modules'), { recursive: true });
    assert.strictEqual(driver.dependencySource(base, () => ['', 'tree-b']), base);
    // A SUB-tree's install also counts (the shell rule's non-root entries).
    const other = mkScratch();
    fs.mkdirSync(path.join(other, 'tree-b', 'node_modules'), { recursive: true });
    assert.strictEqual(driver.dependencySource(other, () => ['', 'tree-b']), other);
  });

  test('falls back to the canonical checkout when no tree under root has node_modules', () => {
    const base = mkScratch();
    const wt = path.join(base, 'wt');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const git = () => ({ status: 0, stdout: `${path.join(repo, '.git')}\n` });
    assert.strictEqual(driver.dependencySource(wt, () => [''], git), repo);
    // No canonical checkout (git failed): root again, never a silent switch.
    assert.strictEqual(driver.dependencySource(wt, () => [''], () => ({ status: 128, stdout: '' })), wt);
  });
});

// ── tools/receipt-producer.js — argument parsing ──────────────────────────────────────────────────

describe('receipt-producer — parseArgs', () => {
  test('reads the documented flags and rejects an unknown one', () => {
    const o = driver.parseArgs(['--tip', TIP, '--file', FILE, '--layout', 'export', '--store', '/s', '--claim', '/c']);
    assert.deepStrictEqual({ tip: o.tip, file: o.file, layout: o.layout, store: o.store, claim: o.claim },
      { tip: TIP, file: FILE, layout: 'export', store: '/s', claim: '/c' });
    assert.match(driver.parseArgs(['--nope']).error, /unknown argument/);
  });

  test('reads --worklist (the batch form)', () => {
    const o = driver.parseArgs(['--tip', TIP, '--worklist', '/w/worklist.json', '--store', '/s', '--claim', '/c']);
    assert.strictEqual(o.worklist, '/w/worklist.json');
    assert.strictEqual(o.tip, TIP);
  });
});

// ── tools/receipt-producer.js — spawnDetached launches the driver through tools/durable-job.js ───────
// The launch is a transient systemd --user SERVICE (`tools/durable-job.js start`), not
// a `tools/bounded.js` child of the caller, so the producer is in its OWN cgroup and a landing-runner
// scope teardown cannot SIGTERM it mid-file. 2026-12-04 also remembered: the driver is checked in as
// mode 100644, so it is always exec'd THROUGH node (never argv[0]), else every launch died EACCES
// (`outcome=spawn_error code=126`). An invalid layout/worklist makes the real driver exit 2 at
// argument parsing, so the launch is proven without a producer run; the driver appends its own output
// to the `logs/` file it is handed (`--log`), which is what these tests read.
//
// These two cases must not depend on a real systemd --user unit, so they drive `spawnDetached`'s
// `launch` seam: it runs the SAME `tools/durable-job.js` with its manager-less fallback forced
// (`DURABLE_JOB_MODE=detached`, the mode a manager-less host takes) and records the argv. The launch
// stays real -- real durable-job, real `receipt.json`, real per-launch log -- and the DEFAULT launcher
// (a transient unit where a manager exists, the detached fallback where it does not) is still exercised
// for real by the cgroup case below, which branches on that capability and asserts in BOTH branches.
describe('receipt-producer — spawnDetached', () => {
  // The seam runs `spawnDetached`'s own DEFAULT launcher (`driver.defaultLaunch`), so the test needs no
  // `child_process` import of its own -- which would re-classify this unit-tier file as e2e
  // (`tools/tier-placement-lint.js`: `uses-child-process`, `spawn-server-entrypoint`).
  function detachedLaunchSeam(record) {
    return (args, options) => {
      record.args = args;
      return driver.defaultLaunch(args, { ...options, env: { ...options.env, DURABLE_JOB_MODE: 'detached' } });
    };
  }

  test('launches the driver as a durable-job job (exit 2 on a bad layout), never spawn_error', async () => {
    const { waitFor } = require('../../../tools/wait-for');
    const base = mkScratch();
    const claim = path.join(base, 'claim.json');
    const store = path.join(base, 'store');
    const record = {};
    const out = driver.spawnDetached({
      base, workdir: base, tip: TIP, file: FILE, layout: 'no-such-layout',
      claim, store, deadlineMs: 30000, launch: detachedLaunchSeam(record),
    });
    // The launch contract: `durable-job start` for a producer unit; the driver reached THROUGH node by
    // absolute path (it is a mode-100644 module), then its OWN argv after the `--` separator.
    assert.deepStrictEqual(record.args, [
      DURABLE_JOB_SCRIPT, 'start', '--name', out.name, '--deadline-ms', '30000',
      '--cwd', base, '--out-dir', path.join(base, 'jobs'),
      '--', process.execPath, DRIVER_SCRIPT, '--tip', TIP, '--file', FILE, '--layout', 'no-such-layout',
      '--store', store, '--claim', claim, '--deadline-ms', '30000', '--log', out.logPath,
    ]);
    assert.ok(out.unit || (Number.isInteger(out.pid) && out.pid > 0), `a pid is returned: ${JSON.stringify(out)}`);
    await waitFor(() => fs.existsSync(out.logPath) && /usage: node tools\/receipt-producer\.js/.test(fs.readFileSync(out.logPath, 'utf8')), {
      label: 'driver usage line in the per-launch log',
    });
    const log = fs.readFileSync(out.logPath, 'utf8');
    assert.doesNotMatch(log, /spawn_error/, log);
    assert.match(log, /\[receipt-producer\]/, log);
    // The launch really ran the driver to its exit-2 usage path (durable-job's own receipt is the record).
    const receipt = path.join(out.dir, 'receipt.json');
    await waitFor(() => fs.existsSync(receipt), { label: 'durable-job receipt' });
    assert.strictEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')).exitCode, 2, 'the driver exited 2');
  });

  // The batch form passes `--worklist` to the driver. An invalid row makes the real driver exit 2
  // (its usage path), proving the flag reached main() without a producer run.
  test('launches the driver with --worklist (exit 2 on an invalid worklist)', async () => {
    const { waitFor } = require('../../../tools/wait-for');
    const base = mkScratch();
    const worklist = path.join(base, 'worklist.json');
    fs.writeFileSync(worklist, JSON.stringify({ contract: 1, tip: TIP, rows: [{ file: FILE, layout: 'no-such-layout' }] }));
    const claim = path.join(base, 'claim.json');
    const store = path.join(base, 'store');
    const record = {};
    const out = driver.spawnDetached({
      base, workdir: base, tip: TIP, worklist,
      claim, store, deadlineMs: 30000, launch: detachedLaunchSeam(record),
    });
    assert.deepStrictEqual(record.args, [
      DURABLE_JOB_SCRIPT, 'start', '--name', out.name, '--deadline-ms', '30000',
      '--cwd', base, '--out-dir', path.join(base, 'jobs'),
      '--', process.execPath, DRIVER_SCRIPT, '--tip', TIP, '--worklist', worklist,
      '--store', store, '--claim', claim, '--deadline-ms', '30000', '--log', out.logPath,
    ]);
    await waitFor(() => fs.existsSync(out.logPath) && /unreadable worklist/.test(fs.readFileSync(out.logPath, 'utf8')), {
      label: 'driver unreadable-worklist line in the per-launch log',
    });
    const log = fs.readFileSync(out.logPath, 'utf8');
    assert.doesNotMatch(log, /spawn_error/, log);
  });

  // The seam's FAILURE path: a launcher that exits non-zero is REPORTED on the returned object (its
  // stderr, bounded), never thrown -- and no unit/pid is invented. No process is started here.
  test('reports a failed launch on the returned error instead of throwing', () => {
    const base = mkScratch();
    const out = driver.spawnDetached({
      base, workdir: base, tip: TIP, file: FILE, layout: 'tools',
      launch: () => ({ status: 1, stdout: '', stderr: 'durable-job: nope\n' }),
    });
    assert.strictEqual(out.error, 'durable-job: nope');
    assert.strictEqual(out.pid, null);
    assert.strictEqual(out.unit, null);
    assert.strictEqual(out.dir, null);
  });
});

// ── tools/receipt-producer.js — the durable-job launch line, the name, and the log redirect ────────
describe('receipt-producer — durable-job launch seam', () => {
  test('parseDurableJobLine reads dir/unit/pid and maps the "-" placeholders to null', () => {
    const line = 'DURABLE_JOB dir=/d receipt=/d/receipt.json unit=ctm-job-x-1 pid=-\n';
    assert.deepStrictEqual(driver.parseDurableJobLine(line), { dir: '/d', unit: 'ctm-job-x-1', pid: null });
    const direct = 'DURABLE_JOB dir=/d receipt=/d/receipt.json unit=- pid=4242\n';
    assert.deepStrictEqual(driver.parseDurableJobLine(direct), { dir: '/d', unit: null, pid: 4242 });
    assert.deepStrictEqual(driver.parseDurableJobLine('garbage\n'), {});
    assert.deepStrictEqual(driver.parseDurableJobLine(''), {});
  });

  test('producerUnitName lower-cases the stamp so it matches durable-job NAME_RE', () => {
    const { NAME_RE } = require('../../../tools/durable-job');
    const name = driver.producerUnitName('20261204T145604Z');
    assert.strictEqual(name, 'receipt-producer-20261204t145604z');
    assert.ok(NAME_RE.test(name), `${name} must match ${NAME_RE}`);
  });

  test('parseArgs reads --log', () => {
    const o = driver.parseArgs(['--tip', TIP, '--file', FILE, '--layout', 'tools', '--store', '/s', '--claim', '/c', '--log', '/l/p.log']);
    assert.strictEqual(o.log, '/l/p.log');
  });

  // The launch env: a systemd unit gets PATH + the declared `--setenv` entries and never the caller's
  // NODE_OPTIONS, so the manager-less fallback must not hand it over either — that leak is what killed
  // the detached job under the test runner (its parent-death guard preload fires when `start` reaps).
  test('jobLaunchEnv drops NODE_OPTIONS and leaves every other key alone', () => {
    assert.deepStrictEqual(driver.jobLaunchEnv({ PATH: '/usr/bin', NODE_OPTIONS: '--require=x', HOME: '/h' }),
      { PATH: '/usr/bin', HOME: '/h' });
    // The live process env is COPIED, never mutated, and the caller's env object is left intact.
    const caller = { NODE_OPTIONS: '--require=y', PATH: '/p' };
    const out = driver.jobLaunchEnv(caller);
    assert.strictEqual(Object.hasOwn(out, 'NODE_OPTIONS'), false);
    assert.strictEqual(caller.NODE_OPTIONS, '--require=y', 'the caller env is not mutated');
    assert.strictEqual(driver.jobLaunchEnv().NODE_OPTIONS, undefined, 'process.env is never forwarded with NODE_OPTIONS');
  });

  // The SUCCESS path (the driver's own stdout/stderr really landing in the per-launch `logs/` file) is
  // driven end-to-end by the `spawnDetached` cases above, which read the driver's own usage output back
  // out of `--log`'s file. Only the failure path needs a case of its own, and it is decided IN PROCESS:
  // an unwritable path must report `false` rather than throw (and never leave stdout patched).
  test('redirectOutput reports false on an unwritable path instead of throwing', () => {
    const dir = mkScratch();
    const unwritable = path.join(dir, 'no-such-dir', 'x.log');
    assert.strictEqual(driver.redirectOutput(unwritable), false, 'an unwritable log path reports false');
    assert.strictEqual(fs.existsSync(unwritable), false, 'nothing was created');
  });
});

// ── tools/receipt-producer.js — the launch outlives the caller's cgroup ───────────────────────────
// The failure this fixes: the landing runner runs in a transient systemd --user SCOPE, and a
// `detached: true` producer child is still in that scope's CGROUP, so the scope's teardown SIGTERMs the
// producer mid-file (three `outcome=cancelled code=143` producer logs). The launch is now a
// durable-job unit of its own, so the producer is NOT in the caller's cgroup and that teardown cannot
// reach it.
//
// The caller here is launched the same way the fix launches the producer — a durable-job unit, so
// systemd owns its cgroup and tears it down (KillMode=control-group) when the caller exits, exactly as
// a runner-scope stop does. The producer is then launched from INSIDE that cgroup through the
// `driverCommand` seam: a stub driver writes `.started` at once and `.survived` only once the CALLER's
// own pid is gone, so `.survived` can only appear if the producer outlived its caller.
//
// `spawnDetached` reports a unit where a user manager works and a detached pid where it does not; the
// test branches on which one it got and asserts in BOTH branches (never a skip — a strict deflake
// refuses a file with skips). Nothing is stopped or killed here: every process this test starts ends on
// its own (`durable-job` reaps its own unit), so no unit of anyone else's is ever touched.
describe('receipt-producer — the launch outlives the caller cgroup', () => {
  // The stub driver: argv-compatible with the real one (it ignores the producer flags), env-driven.
  const STUB_DRIVER = `'use strict';
const fs = require('node:fs');
const marker = process.env.PRODUCER_TEST_MARKER;
const callerPid = Number(process.env.PRODUCER_TEST_CALLER_PID || 0);
fs.writeFileSync(marker + '.started', '1');
const startedAt = Date.now();
function tick() {
  let alive = callerPid > 1;
  if (alive) { try { process.kill(callerPid, 0); } catch (error) { alive = false; } }
  if (!alive) { fs.writeFileSync(marker + '.survived', '1'); process.exit(0); }
  // A caller that never exits must not leave this probe running: give up WITHOUT the marker, so the
  // wait below fails on its own label instead of outliving the file budget.
  if (Date.now() - startedAt > 20000) process.exit(1);
  setTimeout(tick, 100);
}
setTimeout(tick, 100);
`;

  // The caller: launches the producer through the REAL `spawnDetached`, records what it returned, then
  // exits a beat later — which is what makes systemd tear its own cgroup down.
  const CALLER = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const driver = require(${JSON.stringify(DRIVER_SCRIPT)});
const base = process.env.PRODUCER_TEST_BASE;
const out = driver.spawnDetached({
  base, workdir: base, tip: ${JSON.stringify(TIP)}, file: 'tests/producer.test.js', layout: 'tools',
  claim: path.join(base, 'claim.json'), store: path.join(base, 'store'), deadlineMs: 60000,
  driverCommand: [process.execPath, path.join(base, 'stub-driver.js')],
  env: { PRODUCER_TEST_MARKER: path.join(base, 'producer'), PRODUCER_TEST_CALLER_PID: String(process.pid) },
});
fs.writeFileSync(path.join(base, 'launched.json'), JSON.stringify(out));
setTimeout(() => process.exit(0), 2000);
`;

  test('a producer launched from a caller cgroup keeps running after the caller is gone', async () => {
    const { waitFor } = require('../../../tools/wait-for');
    const base = mkScratch();
    fs.writeFileSync(path.join(base, 'stub-driver.js'), STUB_DRIVER);
    fs.writeFileSync(path.join(base, 'caller.js'), CALLER);
    const marker = path.join(base, 'producer');
    const launchedPath = path.join(base, 'launched.json');

    const callerOut = driver.spawnDetached({
      base, workdir: base, tip: TIP, file: 'tests/caller.test.js', layout: 'tools',
      claim: path.join(base, 'claim.json'), store: path.join(base, 'store'), deadlineMs: 60000,
      driverCommand: [process.execPath, path.join(base, 'caller.js')],
      env: { PRODUCER_TEST_BASE: base },
    });
    await waitFor(() => fs.existsSync(launchedPath), { label: 'the caller recorded its launch', timeoutMs: 30000 });
    const inner = JSON.parse(fs.readFileSync(launchedPath, 'utf8'));
    await waitFor(() => fs.existsSync(`${marker}.started`), { label: 'the producer started', timeoutMs: 30000 });

    if (callerOut.unit) {
      // A user manager is available: the launcher is a transient unit of its own, never a child inside
      // the caller's cgroup — which is the whole fix.
      assert.ok(inner.unit, `the producer is its own durable-job unit: ${JSON.stringify(inner)}`);
      assert.notStrictEqual(inner.unit, callerOut.unit, 'the producer unit is not the caller unit');
    } else {
      // No user manager: durable-job's detached fallback, recorded in the job file it wrote.
      assert.ok(Number.isInteger(callerOut.pid) && callerOut.pid > 0, `the caller reports a detached pid: ${JSON.stringify(callerOut)}`);
      assert.ok(Number.isInteger(inner.pid) && inner.pid > 0, `the producer reports a detached pid: ${JSON.stringify(inner)}`);
      const job = JSON.parse(fs.readFileSync(path.join(inner.dir, 'job.json'), 'utf8'));
      assert.strictEqual(job.mode, 'detached', 'the manager-less fallback mode is recorded');
    }

    // ... and it is still running after the caller is gone (systemd tears the caller's cgroup down).
    await waitFor(() => fs.existsSync(`${marker}.survived`), {
      label: 'the producer outlived its caller cgroup',
      timeoutMs: 30000,
    });
  });
});

// ── lib/landing/receipt-producer.js — the release-BUILD gate ───────────────────────────────
//
// `partitionByReceipt` splits release candidates into the rows whose receipt verifies in the store and the
// rows that do not; `requireWholeFileReceipts` is the sweep's side-effecting wrapper. Both take the guard
// and the receipt/phase modules as injectable seams, so the pure rule is driven here without a repository.

describe('receipt-producer — the release-build gate', () => {
  const CTM_DIR = projectDirs().ctm;
  const LEDGER = `${CTM_DIR}/tests/quarantine.json`;
  const TIP = 'c'.repeat(40);
  const present = { blobAt: () => 'd'.repeat(40) }; // the release tree carries the test file
  const absent = { blobAt: () => null }; // the file was deleted
  const phaseLib = { isPhaseFile: (f) => String(f).startsWith('phase:') };
  const run = () => ({ status: 0, stdout: '' });

  function fakeGuard({ folded = null, toolsLedger = true } = {}) {
    return {
      isToolsLedgerPath: () => toolsLedger,
      makeOssRouted: () => null,
      isExpiredEntry: (entry, now) => Boolean(entry.expires) && new Date(entry.expires).getTime() < now.getTime(),
      rowToolsPath: (ledger, entry) => `${CTM_DIR}/${entry.file}`,
      receiptsFromStore: () => folded,
    };
  }

  test('a row with a verifying store receipt is releasable and carries the folded receipts', () => {
    const entry = { file: 'tests/x.test.js', test: 'a case' };
    const folded = [{ path: 'x.tools.json', text: '{}' }];
    const out = producer.partitionByReceipt({
      guard: fakeGuard({ folded }), run, cwd: '/r', ledger: LEDGER, candidates: [entry], tip: TIP, receiptStore: '/store', lib: present, phaseLib,
    });
    assert.deepStrictEqual(out.releasable, [entry]);
    assert.strictEqual(entry.receipts, folded);
    assert.deepStrictEqual(out.missing, []);
  });

  test('no store, no receipt, and a null guard all yield NO releasable row (the safe direction)', () => {
    const noStore = producer.partitionByReceipt({
      guard: fakeGuard(), run, cwd: '/r', ledger: LEDGER, candidates: [{ file: 'tests/x.test.js', test: 'a case' }], tip: TIP, receiptStore: null, lib: present, phaseLib,
    });
    assert.deepStrictEqual(noStore.releasable, []);
    assert.deepStrictEqual(noStore.missing, [{ file: 'tests/x.test.js', test: 'a case', tools: `${CTM_DIR}/tests/x.test.js`, layout: 'tools' }]);
    const noGuard = producer.partitionByReceipt({
      guard: null, run, cwd: '/r', ledger: LEDGER, candidates: [{ file: 'tests/x.test.js', test: 'a case' }], tip: TIP, receiptStore: '/store', lib: present, phaseLib,
    });
    assert.deepStrictEqual(noGuard.releasable, []);
    assert.strictEqual(noGuard.missing.length, 1);
  });

  test('a non-tools ledger, a phase row, an expired row and a deleted file need NO tools receipt', () => {
    const dest = producer.partitionByReceipt({
      guard: fakeGuard({ toolsLedger: false }), run, cwd: '/r', ledger: 'packages/ctm-oss/tests/quarantine.json', candidates: [{ file: 'tests/x.test.js', test: 'a case' }], tip: TIP, receiptStore: '/store', lib: present, phaseLib,
    });
    assert.deepStrictEqual(dest.releasable, [{ file: 'tests/x.test.js', test: 'a case' }]);
    assert.deepStrictEqual(dest.missing, []);
    const phase = { file: 'phase:ctm-lint', test: '(phase)' };
    const expired = { file: 'tests/x.test.js', test: 'a case', expires: '2000-01-01' };
    const skip = producer.partitionByReceipt({
      guard: fakeGuard(), run, cwd: '/r', ledger: LEDGER, candidates: [phase, expired], tip: TIP, receiptStore: null, lib: present, phaseLib,
    });
    assert.strictEqual(skip.releasable.length, 2);
    assert.deepStrictEqual(skip.missing, []);
    const deleted = { file: 'tests/gone.test.js', test: 'a case' };
    const del = producer.partitionByReceipt({
      guard: fakeGuard(), run, cwd: '/r', ledger: LEDGER, candidates: [deleted], tip: TIP, receiptStore: null, lib: absent, phaseLib,
    });
    assert.deepStrictEqual(del.releasable, [deleted]);
    assert.deepStrictEqual(del.missing, []);
  });

  test('requireWholeFileReceipts reports each held row and names it for the producer trigger', () => {
    const skipped = [];
    const missingReceipts = [];
    const realError = console.error;
    console.error = () => {};
    try {
      const releasable = producer.requireWholeFileReceipts({
        guard: fakeGuard(), run, cwd: '/r', ledger: LEDGER, candidates: [{ file: 'tests/x.test.js', test: 'a case' }], tip: TIP, receiptStore: null, skipped, missingReceipts, lib: present, phaseLib,
      });
      assert.deepStrictEqual(releasable, []);
    } finally {
      console.error = realError;
    }
    assert.deepStrictEqual(skipped, [{ ledger: LEDGER, skipped: 'receipt_missing', file: 'tests/x.test.js', test: 'a case' }]);
    assert.deepStrictEqual(missingReceipts, [{ ledger: LEDGER, file: `${CTM_DIR}/tests/x.test.js`, layout: 'tools' }]);
  });
});
