'use strict';
// Acceptance: "a handing-off runner starts nothing
// new; one train claim per machine; a wedged runner can be reaped".
//
//   A drain iteration whose `observe` returns stop:true calls neither `chooseWindow` nor
//          `takeNextBatch`.
//   An idle runner with stop:true hands off within one loop.
//   `--once` / `LAND_TRAIN_ASYNC=0` with a live foreign claim does not call `runGateFirst` —
//          and the inline path also takes the machine's claim around its own gate and gives it back.
//   A lease record of a live `land` pid whose heartbeat is 31 min old is dead; 29 min old is
//          not.
//
// WHY THIS FILE (loudly): the first two cases are drain-loop cases and the third is a
// `lease.isDead` case, so the natural home was to EXTEND the files that already cover them —
// `tests/landing-runner-code.test.js` (whose "the observer is the ONE place the revision decides" case
// pins the drain order as source) and `tests-integration/landing-lease.test.js` (the dead-holder
// reaping). Both writes were denied by the file permissions in force (only these files are
// writable), so the cases live here. Two consequences, both reported with this change:
//   1. `tests/landing-runner-code.test.js:248` asserts `handOff = true` appears EXACTLY ONCE in
//      `bin/land.js`; the idle branch adds a second site, so that count must become 2 there —
//      a one-line edit this change cannot make.
//   2. The two-FORKED-acquirers case (behind a barrier, 50 rounds) needs child processes, and
//      `tools/classify-test-tier.js` classifies any `tests/` file that spawns one as integration-tier, so
//      it cannot live here; its home is `tests-integration/landing-lease.test.js`, beside the
//      two-process lease race, which this change also cannot write. The atomic-publish contract it
//      would exercise is unit-tested in `tests/landing-train-claim.test.js` ("how `acquire` writes the
//      claim").
//
// Fakes and a scratch landing root only: no git, no gate, no runner process, no real landing state.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const queue = require('../lib/landing/queue');
const lease = require('../lib/landing/lease');
const state = require('../lib/landing/state');
const trainAsync = require('../lib/landing/train-async');
const trainClaim = require('../lib/landing/train-claim');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed — the OS tmp dir is swept regardless */
    }
  }
});

function mkRoot(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `landing-runner-exclusive-${name}-`));
  tmpDirs.push(dir);
  return dir;
}

// The environment is touched only inside a case, and restored before it returns.
async function withFlag(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// A real job record through the real enqueue path, so `requeueHalf` has something to hand back and the
// record it writes is the one a runner would see.
function seedJob(root, id) {
  queue.enqueue(root, {
    id,
    branch: `re/${id}`,
    tip: `tip-${id}`,
    state: 'queued',
    title: id,
    priority: 'normal',
    submittedBy: { session: 'runner-exclusive-test', kind: 'test' },
    timestamps: { queued: queue.nowIso() },
  });
  return { id, tip: `tip-${id}`, branch: `re/${id}` };
}

// The OLD runner's claim, taken by a process that is unambiguously ALIVE (`kill -0` answers 0 for the
// test parent) and is not this one — exactly the state a handoff leaves behind.
function foreignClaim(root, { token = 'old-token', trainId = 'train-old', jobIds = [], base = null } = {}) {
  assert.strictEqual(
    trainClaim.acquire(root, { token, trainId, jobIds, base, pid: process.ppid }),
    true,
    'the foreign runner takes the claim',
  );
  return trainClaim.read(root);
}

// ================================================================================================
// The stop is decided before the draw
// ================================================================================================

// `drain()` is not exported (`bin/land.js` is size-frozen and its export list is pinned), so these two
// cases pin the ORDER of the loop's own statements — the form `tests/landing-runner-code.test.js` and
// `tests/landing-verifier-nonblocking.test.js` already use for the same loop. The order IS the
// acceptance: the hand-off sits between `settle.observe(...)` and the first statement that can start
// work, so a stopped observation draws nothing and starts nothing.
describe('the drain loop honours the stop before it draws', () => {
  const landSource = () => fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
  const STOP_CHECK = 'if (take.stop) { progress(take.line); handOff = true; break; }';

  test('the stop sits between the observation and chooseWindow/takeNextBatch', () => {
    const source = landSource();
    const observe = source.indexOf('const take = settle.observe(');
    const stop = source.indexOf(STOP_CHECK);
    const choose = source.indexOf('await batchRunner.chooseWindow(ctx, targetTip)');
    const take = source.indexOf('queue.takeNextBatch(ctx.root, {');
    assert.ok(observe > 0, 'the loop observes the revision once per iteration');
    assert.ok(stop > observe, 'and decides the stop immediately after that observation');
    assert.ok(choose > stop, 'chooseWindow comes after it');
    assert.ok(take > choose, 'and so does the draw itself');
  });

  test('the empty-draw branch makes the same decision before it waits and loops', () => {
    const source = landSource();
    const idle = source.indexOf('if (!members.length) {');
    const stop = source.indexOf(STOP_CHECK, idle);
    const wait = source.indexOf('await delay(targetDirty.pollMs()', idle);
    const cont = source.indexOf('continue;', idle);
    assert.ok(idle > 0, 'the empty-draw branch is still there');
    assert.ok(stop > idle, 'and it makes the stop decision itself, not one poll later');
    assert.ok(wait > stop, 'so the idle wait is never entered by a runner that must hand off');
    assert.ok(cont > stop, 'and neither is the next iteration');
  });

  test('the `--once`/deferral decision is untouched by the move, and no third stop was added', () => {
    const source = landSource();
    assert.match(source, /if \(opts\.once && !take\.defer\) break;/, 'the `--once` stop is the same line');
    // Where `--once` stops (one train, then out; an empty queue at once) is pinned by what `land run`
    // does in tests-integration/landing-drain-once.test.js, not by counting `if (opts.once` here: the
    // Redo re-spelled the idle exit with `opts.once` and that count went red with no behaviour change.
    assert.strictEqual((source.match(/take\.defer/g) || []).length, 1, 'and one deferral site');
    assert.strictEqual((source.match(/if \(take\.stop\)/g) || []).length, 2, 'the take-time check and the idle branch');
  });
});

// ================================================================================================
// The inline gate takes the machine's claim
// ================================================================================================

const noop = () => {};

describe('the inline path (`--once`, `LAND_TRAIN_ASYNC=0`) is claim-guarded too', () => {
  test('LAND_TRAIN_ASYNC=0 with a live foreign claim never calls runGateFirst', async () => {
    const root = mkRoot('inline-off');
    const member = seedJob(root, 'syninlineoff00001');
    foreignClaim(root, { token: 'old-token', trainId: 'train-old', jobIds: ['someone-else'] });

    await withFlag('LAND_TRAIN_ASYNC', '0', async () => {
      assert.strictEqual(trainAsync.enabled(), false, 'the flag is off for this case');
      const lines = [];
      let gates = 0;
      const result = await trainAsync.tick({ root }, [member], 'runner-token', {}, {
        admitInline: async (ctx, members) => ({ settled: [], rest: members }),
        runGateFirst: async () => { gates += 1; return []; },
        progress: (line) => lines.push(line),
      });
      assert.strictEqual(result.started, false, 'no train started');
      assert.strictEqual(result.trainId, null);
      assert.strictEqual(gates, 0, 'a live foreign claim refuses the inline gate');
      assert.ok(lines.some((line) => line.includes('already in flight')), JSON.stringify(lines));
      assert.strictEqual(queue.readJob(root, member.id).state, 'queued', 'the member is handed straight back');
    });
    // ...and the refusal did not touch the OLD runner's claim: it is still gating.
    assert.strictEqual(trainClaim.read(root).token, 'old-token');
    fs.rmSync(trainClaim.claimPath(root), { force: true });
  });

  test('a `--once` pass with a live foreign claim never calls runGateFirst either', async () => {
    const root = mkRoot('once');
    const member = seedJob(root, 'synonce000000001');
    foreignClaim(root, { token: 'old-token', trainId: 'train-old', jobIds: ['someone-else'] });

    let gates = 0;
    const result = await trainAsync.tick({ root }, [member], 'runner-token', { once: true }, {
      admitInline: async (ctx, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { gates += 1; return []; },
      progress: noop,
    });
    assert.strictEqual(result.started, false);
    assert.strictEqual(gates, 0, 'a `--once` pass waits out a foreign train like the background path');
    assert.strictEqual(queue.readJob(root, member.id).state, 'queued');
    fs.rmSync(trainClaim.claimPath(root), { force: true });
  });

  test('with no foreign claim the inline path TAKES the claim around its gate and gives it back', async () => {
    const root = mkRoot('inline-on');
    const member = seedJob(root, 'syninlineon000001');
    let heldDuringGate = null;
    await withFlag('LAND_TRAIN_ASYNC', '0', async () => {
      const result = await trainAsync.tick({ root }, [member], 'runner-token', {}, {
        admitInline: async (ctx, members) => ({ settled: [], rest: members }),
        runGateFirst: async () => {
          heldDuringGate = trainClaim.read(root);
          return ['gated'];
        },
        progress: noop,
      });
      assert.strictEqual(result.started, true);
      assert.deepStrictEqual(result.settled, ['gated']);
      assert.ok(heldDuringGate, 'the claim is on disk for as long as the gate runs');
      assert.strictEqual(heldDuringGate.token, 'runner-token', 'carrying this runner’s live lease token');
      assert.strictEqual(heldDuringGate.trainId, `train-${member.id}`);
    });
    assert.strictEqual(trainClaim.read(root), null, 'and it goes with the gate');
  });

  test('the claim is released even when the gate throws', async () => {
    const root = mkRoot('inline-throw');
    const member = seedJob(root, 'syninlinethrow0001');
    await withFlag('LAND_TRAIN_ASYNC', '0', async () => {
      await assert.rejects(
        trainAsync.tick({ root }, [member], 'runner-token', {}, {
          admitInline: async (ctx, members) => ({ settled: [], rest: members }),
          runGateFirst: async () => { throw new Error('gate exploded'); },
          progress: noop,
        }),
        /gate exploded/,
        'the inline gate’s failure is the caller’s to handle, exactly as before',
      );
    });
    assert.strictEqual(trainClaim.read(root), null, 'a thrown gate still leaves no claim behind');
  });
});

// ================================================================================================
// A live `land` pid past the heartbeat ceiling is WEDGED, not busy
// ================================================================================================

// What a real `land run` process looks like on the command line.
const LAND_COMMAND = `node ${path.join(__dirname, '..', 'bin', 'land.js')} run`;

describe('the live-`land`-pid heartbeat ceiling', () => {
  // A lease record as `claim`/`heartbeat` write it, with the heartbeat aged by hand.
  function agedLiveRecord(root, heartbeatAgoMs) {
    const record = lease.claim(root, { jobId: 'wedged' });
    assert.ok(record, 'the lease is taken');
    const heartbeatAt = new Date(Date.now() - heartbeatAgoMs).toISOString();
    state.writeJsonAtomic(lease.leasePath(root), { ...record, heartbeatAt });
    return { ...record, heartbeatAt };
  }

  test('31 min old is dead, 29 min old is not — the pid is a live `land` process either way', () => {
    const now = Date.now();
    const processCommand = () => LAND_COMMAND;
    const root = mkRoot('ceiling');
    assert.strictEqual(lease.leaseDeadMs(), 1800000, 'the source default (30 min)');
    const wedged = agedLiveRecord(root, 31 * 60 * 1000);
    assert.strictEqual(lease.isStale(wedged, { now }), true, 'past the 3x window');
    assert.strictEqual(lease.isDead(wedged, { now, processCommand }), true, '31 min quiet is wedged');
    assert.strictEqual(lease.reapIfDead(root, { now, processCommand }), true, 'and it is reapable');
    assert.strictEqual(lease.read(root), null);

    const fresh = agedLiveRecord(root, 29 * 60 * 1000);
    assert.strictEqual(lease.isDead(fresh, { now: Date.now(), processCommand }), false, '29 min is still a working runner');
    assert.strictEqual(lease.reapIfDead(root, { now: Date.now(), processCommand }), false);
    assert.ok(lease.read(root), 'a runner inside the ceiling keeps its lease');
  });

  test('the ceiling is `opts.deadMs`, then LAND_LEASE_DEAD_MS, read per call', async () => {
    const now = Date.now();
    const processCommand = () => LAND_COMMAND;
    const root = mkRoot('deadms');
    const record = agedLiveRecord(root, 5 * 60 * 1000); // 5 min
    assert.strictEqual(lease.isDead(record, { now, processCommand }), false, 'inside the 30 min default');
    assert.strictEqual(lease.isDead(record, { now, processCommand, deadMs: 60 * 1000 }), true, 'a 1 min ceiling makes 5 min wedged');
    await withFlag('LAND_LEASE_DEAD_MS', '60000', () => {
      assert.strictEqual(lease.leaseDeadMs(), 60000);
      assert.strictEqual(lease.isDead(record, { now, processCommand }), true, 'the env read is per call, never at load');
    });
    assert.strictEqual(lease.isDead(record, { now, processCommand }), false, 'and the flag is not left set');
    await withFlag('LAND_LEASE_DEAD_MS', 'not-a-number', () => {
      assert.strictEqual(lease.leaseDeadMs(), 1800000, 'unreadable keeps the source default');
    });
    await withFlag('LAND_LEASE_DEAD_MS', '0', () => {
      assert.strictEqual(lease.leaseDeadMs(), 1800000, 'never "dead at once"');
    });
  });

  test('a heartbeat inside the staleness window is never dead, however the command line reads', () => {
    const root = mkRoot('window');
    const record = lease.claim(root, { jobId: 'fresh' });
    const now = Date.parse(record.heartbeatAt) + 2 * lease.LAND_HEARTBEAT_MS;
    // The ceiling is a CEILING on top of, never a replacement: a runner starting up is safe.
    assert.strictEqual(lease.isDead(record, { now, processCommand: () => LAND_COMMAND }), false);
    assert.strictEqual(lease.isDead(record, { now, processCommand: () => '/usr/bin/unrelated --serve' }), false);
  });
});

// ================================================================================================
// The sync wait's BOUNDED liveness verdict (`lease.isResponsive`)
// ================================================================================================
//
// `land sync`'s wait for a sync verdict used `!lease.isDead(holder)` as "a runner is still working".
// `isDead` is the TAKEOVER rule and its live-`land`-pid ceiling is 30 minutes (proved above),
// and an unreadable `ps` is deliberately read as "not dead" — so a runner that went QUIET
// (heartbeat stale, e.g. a starved heartbeat loop) or whose `ps` read failed under load looked live,
// and `waitForSyncJob` polled to the 30 min ceiling (WAIT_TIMEOUT_MS is 4 h) instead of applying its
// 120 s orphan bound.
//
// The fix is a SEPARATE, bounded verdict — `lease.isResponsive` — used only by the sync wait, which
// tells three states apart: alive (a fresh heartbeat, and not dead), dead (isDead), and quiet/unknown
// (a heartbeat at/older than 6 x LAND_HEARTBEAT_MS = 60 s, or no record at all), with quiet/unknown
// NOT alive. `isDead` is untouched, so no takeover path changed — the suite above proves it.
//
//   A  live `land` pid, heartbeat 60 s old   isDead false (old rule)  isResponsive false (fixed: quiet)
//   B  live `land` pid, heartbeat 31 min old isDead true               isResponsive false
//   C  live non-`land` pid (pid reuse)       isDead true               isResponsive false
//   D  live `land` pid, heartbeat 3 s old    isDead false              isResponsive true
//   E  pid gone (ESRCH)                      isDead true               isResponsive false
//   F  `ps` unreadable (EAGAIN), 60 s old    isDead false              isResponsive false

const NON_LAND_COMMAND = '/usr/bin/unrelated --serve';
const W9_PID = 4242;
// A frozen clock, so every case is exact and none reads the wall clock.
const W9_NOW = Date.parse('2026-12-06T00:00:00.000Z');

function w9RecordAged(heartbeatAgoMs, { pid = W9_PID } = {}) {
  return { contract: 1, pid, token: 'w9-token', heartbeatAt: new Date(W9_NOW - heartbeatAgoMs).toISOString(), jobId: null };
}

const killAlive = () => {};
function killEsrch() {
  const error = new Error('kill ESRCH');
  error.code = 'ESRCH';
  throw error;
}
const probeLand = () => LAND_COMMAND;
const probeNonLand = () => NON_LAND_COMMAND;
const probeUnknown = () => null; // `ps` unreadable under load (EAGAIN): the probe's "unknown"

describe('the responsive-window A–F liveness matrix (production defaults: 10 s heartbeat, 30 min ceiling)', () => {
  test('the two windows are the source defaults, and the sync window is 6 heartbeats', () => {
    assert.strictEqual(lease.LAND_HEARTBEAT_MS, 10000);
    assert.strictEqual(lease.leaseDeadMs(), 1800000, 'isDead keeps its 30 min takeover ceiling');
    assert.strictEqual(lease.LAND_RESPONSIVE_MS, 60000, 'the sync wait bounds at 6 x the cadence');
    assert.ok(
      lease.LAND_RESPONSIVE_MS < lease.leaseDeadMs(),
      'the waiting window is strictly inside the takeover ceiling — they answer different questions',
    );
  });

  test('A: a live `land` pid quiet for 60 s stops being waited on (isDead still reads alive)', () => {
    const rec = w9RecordAged(60 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(lease.isDead(rec, opts), false, 'unchanged takeover rule: a live land pid is not dead');
    assert.strictEqual(lease.isResponsive(rec, opts), false, 'but the sync wait no longer polls for 30 min');
  });

  test('B: a live `land` pid quiet for 31 min is dead and not responsive', () => {
    const rec = w9RecordAged(31 * 60 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(lease.isDead(rec, opts), true, 'the ceiling still wedges it');
    assert.strictEqual(lease.isResponsive(rec, opts), false);
  });

  test('C: a live NON-`land` pid (the OS reused it) is dead and not responsive', () => {
    // Stale stamp on purpose: the reuse probe only runs once the record is stale (isStale), which
    // is the state a reused pid always leaves behind — nothing is refreshing the heartbeat any more.
    const rec = w9RecordAged(31 * 60 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeNonLand };
    assert.strictEqual(lease.isDead(rec, opts), true, 'pid reuse is still caught by the command line');
    assert.strictEqual(lease.isResponsive(rec, opts), false);
  });

  test('D: a live `land` pid heartbeating 3 s ago is alive and responsive', () => {
    const rec = w9RecordAged(3 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(lease.isDead(rec, opts), false);
    assert.strictEqual(lease.isResponsive(rec, opts), true, 'the ordinary working runner is still waited on');
  });

  test('E: a gone pid (ESRCH) is dead and not responsive', () => {
    const rec = w9RecordAged(3 * 1000);
    const opts = { now: W9_NOW, kill: killEsrch, processCommand: probeLand };
    assert.strictEqual(lease.isDead(rec, opts), true);
    assert.strictEqual(lease.isResponsive(rec, opts), false);
  });

  test('F: an unreadable `ps` (EAGAIN) does not read as alive for the wait', () => {
    const rec = w9RecordAged(60 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeUnknown };
    assert.strictEqual(lease.isDead(rec, opts), false, 'keeps "unknown is never dead" for takeover');
    assert.strictEqual(lease.isResponsive(rec, opts), false, 'but unknown is NOT alive for the sync wait');
  });

  test('F (fresh): an unreadable `ps` under the staleness window is decided by the heartbeat alone', () => {
    // Below 3 x LAND_HEARTBEAT_MS the probe is not consulted at all (isStale is false), so there is
    // no "unknown" read to mistake for life: a heartbeat written 5 s ago is a live owner, and isDead
    // never probed. Recorded here so the boundary is not a silent surprise — the unreadable-`ps` case is at
    // 60 s, and the fix makes EVERY quiet record (probe readable, unreadable or absent) not-live.
    const rec = w9RecordAged(5 * 1000);
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeUnknown };
    assert.strictEqual(lease.isDead(rec, opts), false);
    assert.strictEqual(lease.isResponsive(rec, opts), true, 'a fresh heartbeat is the alive signal');
  });
});

describe('the responsive window boundary and its total cases', () => {
  test('the window is inclusive: 59 999 ms is alive, 60 000 ms is quiet', () => {
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(lease.isResponsive(w9RecordAged(lease.LAND_RESPONSIVE_MS - 1), opts), true);
    assert.strictEqual(lease.isResponsive(w9RecordAged(lease.LAND_RESPONSIVE_MS), opts), false);
    assert.strictEqual(lease.isResponsive(w9RecordAged(lease.LAND_RESPONSIVE_MS * 10), opts), false);
  });

  test('a clock behind the stamp (negative age) is alive, never quiet', () => {
    const rec = w9RecordAged(-5000);
    assert.strictEqual(lease.isResponsive(rec, { now: W9_NOW, kill: killAlive, processCommand: probeLand }), true);
  });

  test('no record, a non-record and an unparsable stamp are all NOT responsive', () => {
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(lease.isResponsive(null, opts), false, 'no holder is not a live runner');
    assert.strictEqual(lease.isResponsive(undefined, opts), false);
    assert.strictEqual(lease.isResponsive({}, opts), false, 'a non-record is not a live runner');
    assert.strictEqual(lease.isResponsive({ pid: W9_PID, token: 't', heartbeatAt: 'not-a-date' }, opts), false);
    assert.strictEqual(lease.isResponsive({ pid: W9_PID, token: 't' }, opts), false, 'a missing stamp is quiet');
  });

  test('it returns a strict boolean, never a record or a string', () => {
    const opts = { now: W9_NOW, kill: killAlive, processCommand: probeLand };
    assert.strictEqual(typeof lease.isResponsive(w9RecordAged(1000), opts), 'boolean');
    assert.strictEqual(typeof lease.isResponsive(null, opts), 'boolean');
  });
});

describe('takeover safety did not move', () => {
  test('a fresh-heartbeat runner still blocks takeover and keeps its lease', () => {
    const root = mkRoot('w9-fresh');
    const record = lease.claim(root, { jobId: 'w9-fresh' });
    assert.ok(record, 'the lease is taken');
    const opts = { now: Date.now(), processCommand: probeLand };
    assert.strictEqual(lease.isDead(record, opts), false, 'a live runner is never reaped');
    assert.strictEqual(lease.reapIfDead(root, opts), false, 'so takeover is refused');
    assert.ok(lease.read(root), 'and the lease is still on disk');
    assert.strictEqual(lease.isResponsive(lease.read(root), opts), true, 'and it reads as working');
  });

  test('the same record QUIET past the ceiling is still reapable (the takeover path is untouched)', () => {
    const root = mkRoot('w9-wedged');
    const record = lease.claim(root, { jobId: 'w9-wedged' });
    assert.ok(record, 'the lease is taken');
    const opts = { now: Date.parse(record.heartbeatAt) + 31 * 60 * 1000, processCommand: probeLand };
    assert.strictEqual(lease.isDead(record, opts), true, '31 min of a live land pid is wedged');
    assert.strictEqual(lease.isResponsive(record, opts), false);
    assert.strictEqual(lease.reapIfDead(root, opts), true, 'and a later runner may take over');
    assert.strictEqual(lease.read(root), null);
  });

  test('reapIfDead does not use the responsive rule: a 60 s-quiet live runner is NOT reaped', () => {
    // The whole point of a separate verdict: the 60 s window bounds a WAITER, never a takeover. A
    // runner quiet for 60 s must still keep its lease (it may be mid-gate), so reapIfDead must answer
    // exactly as isDead does — false here. The quiet stamp is put ON DISK, because reapIfDead reads
    // the record itself.
    const root = mkRoot('w9-quiet-not-reaped');
    const record = lease.claim(root, { jobId: 'w9-quiet' });
    const now = Date.parse(record.heartbeatAt);
    const quiet = { ...record, heartbeatAt: new Date(now - 60 * 1000).toISOString() };
    state.writeJsonAtomic(lease.leasePath(root), quiet);
    const opts = { now, processCommand: probeLand };
    assert.strictEqual(lease.isResponsive(quiet, opts), false, 'not a live waiter');
    assert.strictEqual(lease.isDead(quiet, opts), false, 'but not dead either');
    assert.strictEqual(lease.reapIfDead(root, opts), false, 'so nobody reaps it');
    assert.ok(lease.read(root), 'the quiet holder keeps its lease');
  });
});
