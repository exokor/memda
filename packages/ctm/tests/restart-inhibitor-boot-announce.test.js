'use strict';

// The boot announce of
// declared work a restart or reboot interrupted.
//
// Unit tier (tools/classify-test-tier.js): no `child_process` literal, no real process spawn, no sleep.
// The dead holder is a REAL non-running pid read through the REAL default liveness reader
// (packages/shared/platform/proc-info.js#readProcessStartTimeSync) -- the repo's own idiom
// (tests/restart-inhibitor-doors.test.js:76 `DEAD_PID = 999999`). A `require('node:child_process')`
// would classify this file `integration`, and tests/ is the unit-tier root
// (tools/tier-placement-lint.js), so the spawn-the-brief-suggests lives in the report, not here.
//
// The registry dir, the snapshot file and the ledger path are all under one `fs.mkdtempSync(os.tmpdir())`
// root; nothing here ever touches the real registry or the real ledger.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const announce = require('../lib/restart-inhibitor-announce');
const registry = require('../lib/restart-inhibitors');
const procInfo = require('@memda/shared/platform/proc-info');
const { createRestartGate } = require('../lib/restart-gate');
const { waitFor } = require('../../../tools/wait-for');

let tmpRoot = '';
let saved = {};

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-announce-'));
  // Defence in depth: even a call that forgets to pass `dir` resolves inside the temp root.
  saved = {
    CTM_RESTART_INHIBITOR_DIR: process.env.CTM_RESTART_INHIBITOR_DIR,
    CTM_RESTART_LEDGER_PATH: process.env.CTM_RESTART_LEDGER_PATH,
  };
  process.env.CTM_RESTART_INHIBITOR_DIR = path.join(tmpRoot, 'default-registry');
  process.env.CTM_RESTART_LEDGER_PATH = path.join(tmpRoot, 'default-ledger.jsonl');
});

test.after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

let seq = 0;
function freshCase() {
  seq += 1;
  const dir = path.join(tmpRoot, `reg-${seq}`);
  const ledgerPath = path.join(tmpRoot, `ledger-${seq}.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, ledgerPath, snapshotPath: path.join(dir, announce.SNAPSHOT_FILE) };
}

/** A pid that is genuinely not running: the REAL reader says so (never a mocked liveness answer). */
let cachedDeadPid = null;
function deadPid() {
  if (cachedDeadPid != null) return cachedDeadPid;
  for (let pid = 999999; pid > 999000; pid -= 1) {
    if (procInfo.readProcessStartTimeSync(pid) == null) { cachedDeadPid = pid; return pid; }
  }
  throw new Error('no dead pid found in [999000, 999999]');
}

function entryFor({ id, reason = 'declared work', pid, startToken, createdMs, expiresMs }) {
  return {
    v: 1,
    id,
    scopes: ['restart'],
    reason,
    holder: { pid, start_token: startToken, host: 'test-host', cmd: 'test-holder' },
    session_id: null,
    created_at: new Date(createdMs).toISOString(),
    renewed_at: new Date(createdMs).toISOString(),
    expires_at: new Date(expiresMs).toISOString(),
  };
}

function writeEntryFile(dir, entry) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(registry.entryPath(dir, entry.id), `${JSON.stringify(entry)}\n`);
  return entry;
}

function writeSnapshotFile(snapshotPath, live, extra = {}) {
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
  fs.writeFileSync(snapshotPath, `${JSON.stringify({ v: 1, written_at: new Date().toISOString(), live, ...extra })}\n`);
}

function snapshotLiveRow(entry) {
  return { id: entry.id, reason: entry.reason, holder: entry.holder, created_at: entry.created_at, expires_at: entry.expires_at };
}

function readLedger(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function readSnapshot(snapshotPath) {
  return JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
}

// ── A holder killed while CTM was down ────────────────────────────────────────────────────

test.describe('a holder that died while CTM was down is announced once', () => {
  test('holder_exit: exactly one row, cause holder_exit, and the inhibitor file survives', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000a1', pid: deadPid(), startToken: 'ticks:424242',
      createdMs, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);
    const notices = [];

    // The host booted long BEFORE the hold was created => this was a holder exit, not a reboot.
    const result = await announce.announceInterruptedAtBoot({
      dir, ledgerPath, now: () => Date.now(), bootTimeMs: createdMs - 10 * 60 * 1000,
      notice: (payload) => notices.push(payload), log: { warn() {}, log() {} },
    });

    assert.equal(result.announced, 1);
    assert.equal(result.snapshotRead, 'ok');
    assert.equal(result.rewritten, true);

    const rows = readLedger(ledgerPath);
    assert.equal(rows.length, 1, 'exactly ONE restart-ledger row');
    assert.equal(rows[0].stage, 'inhibitor_interrupted');
    assert.equal(rows[0].id, entry.id);
    assert.equal(rows[0].reason, entry.reason);
    assert.equal(rows[0].cause, 'holder_exit');
    assert.ok(rows[0].holder && rows[0].holder.pid === entry.holder.pid);

    assert.equal(notices.length, 1, 'exactly ONE owner notice');
    assert.equal(notices[0].count, 1);
    assert.deepEqual(notices[0].reasons, [entry.reason]);

    // The holder's own recovery still finds its file.
    assert.ok(fs.existsSync(registry.entryPath(dir, entry.id)), 'the inhibitor file is NOT deleted');
  });

  test('reboot: a host boot time after created_at writes cause reboot', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000a2', pid: deadPid(), startToken: 'ticks:7',
      createdMs, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);

    await announce.announceInterruptedAtBoot({
      dir, ledgerPath, bootTimeMs: createdMs + 10 * 60 * 1000,
      notice: () => {}, log: { warn() {}, log() {} },
    });

    const rows = readLedger(ledgerPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cause, 'reboot');
  });

  test('a second boot after the first announce writes no new row', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000a3', pid: deadPid(), startToken: 'ticks:9',
      createdMs, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);

    const first = await announce.announceInterruptedAtBoot({ dir, ledgerPath, notice: () => {}, log: { warn() {}, log() {} } });
    assert.equal(first.announced, 1);
    assert.equal(readLedger(ledgerPath).length, 1);

    // The rewrite dropped the stale id, so the NEXT boot compares an empty live set.
    const second = await announce.announceInterruptedAtBoot({ dir, ledgerPath, notice: () => {}, log: { warn() {}, log() {} } });
    assert.equal(second.announced, 0);
    assert.equal(readLedger(ledgerPath).length, 1, 'no second row');
    assert.deepEqual(readSnapshot(snapshotPath).live, [], 'the snapshot was rewritten from the current state');
  });
});

// ── the "not announced" rules ────────────────────────────────────────────────────────────

test.describe('what is NOT announced', () => {
  test('nothing was live => no row and no notice', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    writeSnapshotFile(snapshotPath, []);
    const notices = [];
    const result = await announce.announceInterruptedAtBoot({
      dir, ledgerPath, notice: (payload) => notices.push(payload), log: { warn() {}, log() {} },
    });
    assert.equal(result.announced, 0);
    assert.deepEqual(readLedger(ledgerPath), []);
    assert.equal(notices.length, 0);
  });

  test('a holder that SURVIVED (still live) is not announced', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000b1', reason: 'durable job', pid: process.pid,
      startToken: procInfo.readProcessStartTimeSync(process.pid),
      createdMs, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);
    const result = await announce.announceInterruptedAtBoot({ dir, ledgerPath, notice: () => {}, log: { warn() {}, log() {} } });
    assert.equal(result.announced, 0);
    assert.deepEqual(readLedger(ledgerPath), []);
  });

  test('an EXPIRED hold (holder alive, deadline lapsed) is not an interruption', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000b2', pid: process.pid,
      startToken: procInfo.readProcessStartTimeSync(process.pid),
      createdMs, expiresMs: Date.now() - 60 * 1000,
    }));
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);
    const result = await announce.announceInterruptedAtBoot({ dir, ledgerPath, notice: () => {}, log: { warn() {}, log() {} } });
    assert.equal(result.announced, 0);
    assert.deepEqual(readLedger(ledgerPath), []);
  });

  test('a missing snapshot announces nothing (first boot)', async () => {
    const { dir, ledgerPath } = freshCase();
    const result = await announce.announceInterruptedAtBoot({ dir, ledgerPath, notice: () => {}, log: { warn() {}, log() {} } });
    assert.equal(result.announced, 0);
    assert.equal(result.snapshotRead, 'missing');
    assert.deepEqual(readLedger(ledgerPath), []);
  });
});

// ── failure dispositions ────────────────────────────────────────────────────────────

test.describe('failure dispositions: a broken snapshot never crashes the boot', () => {
  test('a corrupt .last-live.json gives ONE report line, no row, no notice, and still rewrites', async () => {
    const { dir, ledgerPath, snapshotPath } = freshCase();
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000c1', pid: deadPid(), startToken: 'ticks:1',
      createdMs: Date.now() - 60 * 1000, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    fs.writeFileSync(snapshotPath, '{ this is not json');
    const warnings = [];
    const notices = [];
    const result = await announce.announceInterruptedAtBoot({
      dir, ledgerPath,
      notice: (payload) => notices.push(payload),
      log: { warn: (line) => warnings.push(line), log() {} },
    });
    assert.equal(result.snapshotRead, 'failed');
    assert.equal(result.announced, 0);
    assert.equal(warnings.length, 1, 'exactly ONE REPORT line');
    assert.equal(notices.length, 0);
    assert.deepEqual(readLedger(ledgerPath), []);
    // The rewrite still happens, so the NEXT boot has a valid snapshot to compare.
    assert.equal(readSnapshot(snapshotPath).live.length, 0);
    assert.ok(fs.existsSync(registry.entryPath(dir, entry.id)));
  });

  test('readSnapshot never throws on an unreadable dir path', async () => {
    const { dir } = freshCase();
    const missing = path.join(dir, 'not-a-dir');
    fs.writeFileSync(missing, 'file, not dir');
    const read = await announce.readSnapshot({ dir: path.join(missing, 'nested') });
    assert.equal(read.ok, false);
    assert.ok(read.error);
  });
});

// ── the notice ───────────────────────────────────────────────────────────────────────────────────

test.describe('the one owner notice lists reasons (capped) plus a count', () => {
  test('buildNotice caps the reasons at 3 and still reports the total count', () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, reason: `work ${id}`, cause: i % 2 ? 'reboot' : 'holder_exit' }));
    const notice = announce.buildNotice(rows, { cap: 3 });
    assert.equal(notice.count, 5);
    assert.deepEqual(notice.reasons, ['work a', 'work b', 'work c']);
    assert.match(notice.body, /5 declared hold/);
    assert.match(notice.body, /\+2 more/);
  });

  test('defaultInhibitorNotice never throws without a dispatch transport', () => {
    assert.doesNotThrow(() => announce.defaultInhibitorNotice({ count: 2, reasons: ['x'], ids: ['i'] }));
    assert.doesNotThrow(() => announce.defaultInhibitorNotice({ count: 1, reasons: ['x'] }, { dispatch: () => { throw new Error('transport down'); } }));
  });
});

// ── the notice ───────────────────────────────────────────────────────────────────────────────────

test.describe('the boot notice rides the restart_interrupted category', () => {
  test('defaultInhibitorNotice dispatches a count-only restart_interrupted push', () => {
    const dispatched = [];
    const payload = announce.buildNotice([
      { id: 'inh_a', reason: 'migrate the db', cause: 'holder_exit' },
      { id: 'inh_b', reason: 'run the smoke test', cause: 'reboot' },
    ]);
    assert.equal(payload.count, 2);
    assert.doesNotThrow(() => announce.defaultInhibitorNotice(
      payload,
      { dispatch: (message) => { dispatched.push(message); } },
    ));
    assert.equal(dispatched.length, 1);
    const [message] = dispatched;
    assert.equal(message.category, 'restart_interrupted', 'the new category, not `crashed`');
    assert.equal(message.severity, 'high', 'high = the class quiet hours never suppress');
    assert.equal(message.count, 2);
    assert.equal(message.title, undefined, 'the category owns the title, so the caller sends none');
    assert.equal(message.body, undefined, 'the generic body is the dispatcher’s own count-only copy');
    assert.match(String(message.privatePreview), /migrate the db/, 'the reasons ride privatePreview alone');
  });
});

// ── the boot-compare window (race fix) ──────────────────────────────────────────────────────────

test.describe('the boot compare cannot be raced by a concurrent snapshot writer', () => {
  test('a writer firing while the compare reads waits, and the dead holder is still announced', async () => {
    const { dir, snapshotPath } = freshCase();
    const createdMs = Date.now() - 60 * 60 * 1000;
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000e1', reason: 'run the pending migration', pid: deadPid(), startToken: 'ticks:11',
      createdMs, expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    // The PRE-restart snapshot: what the compare must see.
    writeSnapshotFile(snapshotPath, [snapshotLiveRow(entry)]);

    // The seam: a read whose resolution THIS test owns. It reads the FILE only once released, so it
    // observes exactly what a writer had put there by then.
    let releaseRead;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    let observedAtRead = null;
    const readSnapshotImpl = async ({ dir: d }) => {
      await readGate;
      observedAtRead = fs.readFileSync(announce.snapshotPath(d), 'utf8');
      return announce.readSnapshot({ dir: d });
    };

    const appended = [];
    const notices = [];
    const announced = announce.announceInterruptedAtBoot({
      dir,
      readSnapshotImpl,
      appendRow: (row) => { appended.push(row); return true; },
      notice: (payload) => { notices.push(payload); },
      recordLiveSnapshotImpl: async () => {}, // step (c) is a no-op spy; the RACE writer below is the real one
      log: { warn() {}, log() {} },
    });

    // The window opens SYNCHRONOUSLY on entry, before the first await, so it is open already.
    assert.equal(announce.bootComparePending(), true, 'the compare holds its read window open');

    // The concurrent writer: exactly what the restart gate fires from a /api/services/status poll right
    // after listen, and what the 30 s job fires. Its current state is EMPTY (the holder is dead).
    const writer = announce.recordLiveSnapshot({ dir });

    releaseRead();
    await announced;
    await writer;

    assert.deepEqual(
      JSON.parse(observedAtRead).live.map((row) => row.id),
      [entry.id],
      'the compare read the PRE-restart snapshot, not the writer’s empty current state',
    );
    assert.equal(appended.length, 1, 'the interrupted holder is still announced -- the race lost nothing');
    assert.equal(appended[0].id, entry.id);
    assert.equal(appended[0].cause, 'holder_exit');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].count, 1);
    assert.equal(announce.bootComparePending(), false, 'the window is closed once the compare returns');
    // The writer still wrote the CURRENT (empty) state once the compare let it through.
    assert.deepEqual(readSnapshot(snapshotPath).live, []);
  });

  test('a read that THROWS still releases the window, so a later writer is never wedged', async () => {
    const { dir } = freshCase();
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000e2', reason: 'later writer', pid: process.pid,
      startToken: procInfo.readProcessStartTimeSync(process.pid),
      createdMs: Date.now(), expiresMs: Date.now() + 60 * 60 * 1000,
    }));

    const result = await announce.announceInterruptedAtBoot({
      dir,
      readSnapshotImpl: async () => { throw new Error('reader exploded'); },
      notice: () => {},
      log: { warn() {}, log() {} },
    });

    assert.equal(result.snapshotRead, 'failed');
    assert.equal(announce.bootComparePending(), false, 'the failed read closed the window');
    // A writer after the failed compare still writes -- and resolves rather than hanging on a dead window.
    const snapshot = await announce.recordLiveSnapshot({ dir, bootId: 'after-failure' });
    assert.equal(snapshot.boot_id, 'after-failure');
    assert.deepEqual(snapshot.live.map((row) => row.id), [entry.id]);
  });
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

test.describe('pure helpers', () => {
  test('classifyCause: reboot iff the host booted after created_at', () => {
    const created = '2026-12-01T10:00:00.000Z';
    assert.equal(announce.classifyCause(created, Date.parse(created) + 1), 'reboot');
    assert.equal(announce.classifyCause(created, Date.parse(created) - 1), 'holder_exit');
    assert.equal(announce.classifyCause(created, 0), 'holder_exit');
    assert.equal(announce.classifyCause(null, Date.now()), 'holder_exit');
  });

  test('hostBootTimeMs is a plausible instant in the past', () => {
    const boot = announce.hostBootTimeMs();
    assert.ok(boot > 0 && boot <= Date.now() && boot > Date.now() - 400 * 24 * 60 * 60 * 1000);
  });

  test('interruptedRows keeps only prev-live ids that are now stale', () => {
    const prev = [
      { id: 'inh_a', reason: 'a', holder: { pid: 1 }, created_at: '2026-12-01T00:00:00.000Z' },
      { id: 'inh_b', reason: 'b', holder: { pid: 2 }, created_at: '2026-12-01T00:00:00.000Z' },
      { id: 'inh_c', reason: 'c', holder: { pid: 3 }, created_at: '2026-12-01T00:00:00.000Z' },
    ];
    const entries = [
      { id: 'inh_a', state: 'live' },
      { id: 'inh_b', state: 'stale', stale_reason: 'holder_exit' },
      { id: 'inh_c', state: 'expired' },
    ];
    const rows = announce.interruptedRows(prev, entries, { bootTimeMs: Date.parse('2026-12-02T00:00:00.000Z') });
    assert.deepEqual(rows.map((row) => row.id), ['inh_b']);
    assert.equal(rows[0].cause, 'reboot');
    assert.equal(rows[0].reason, 'b');
  });

  test('buildSnapshot keeps only live entries and the five expected fields', () => {
    const snapshot = announce.buildSnapshot([
      { id: 'inh_x', state: 'live', reason: 'r', holder: { pid: 5 }, created_at: 'c', expires_at: 'e', file: '/tmp/x' },
      { id: 'inh_y', state: 'stale', reason: 'r2', holder: { pid: 6 }, created_at: 'c', expires_at: 'e' },
    ], { now: () => 0, bootId: 'boot-1' });
    assert.equal(snapshot.v, 1);
    assert.equal(snapshot.boot_id, 'boot-1');
    assert.deepEqual(Object.keys(snapshot.live[0]).sort(), ['created_at', 'expires_at', 'holder', 'id', 'reason']);
    assert.deepEqual(snapshot.live.map((row) => row.id), ['inh_x']);
  });
});

// ── the snapshot write sites ─────────────────────────────────────────────────────────────────────

test.describe('the snapshot write sites', () => {
  test('recordLiveSnapshot persists the live list atomically to .last-live.json', async () => {
    const { dir, snapshotPath } = freshCase();
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000d1', reason: 'gate snapshot', pid: process.pid,
      startToken: procInfo.readProcessStartTimeSync(process.pid),
      createdMs: Date.now(), expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    const snapshot = await announce.recordLiveSnapshot({ dir, now: () => Date.now(), bootId: 'boot-x' });
    assert.equal(snapshot.boot_id, 'boot-x');
    assert.deepEqual(snapshot.live.map((row) => row.id), [entry.id]);
    assert.deepEqual(readSnapshot(snapshotPath).live.map((row) => row.id), [entry.id]);
  });

  test('the restart GATE writes the snapshot when it actually reads the registry', async () => {
    const { dir, snapshotPath } = freshCase();
    const entry = writeEntryFile(dir, entryFor({
      id: 'inh_00000000000000d2', reason: 'gate read', pid: process.pid,
      startToken: procInfo.readProcessStartTimeSync(process.pid),
      createdMs: Date.now(), expiresMs: Date.now() + 60 * 60 * 1000,
    }));
    const gate = createRestartGate({
      guardSnapshot: () => ({ blockingCount: 0 }), backupInfo: () => null, lastReceipt: () => null,
      memdaSkew: () => false,
      inhibitors: () => registry.coveringSync({ kind: 'ctm' }, { dir }),
      snapshotLive: () => announce.recordLiveSnapshot({ dir, bootId: 'gate-boot' }),
    });
    await gate.read();
    // The write is fired OFF the poll (it is never awaited there), so wait for it. A bare
    // `setImmediate` drain is NOT enough: a pending immediate pins libuv's poll timeout at 0, so the
    // multi-round-trip fs/promises chain (open -> writeFile -> sync -> close -> rename) is starved --
    // measured: still unresolved after 500 immediate turns, complete in ~10 ms under this poll.
    await waitFor(() => fs.existsSync(snapshotPath), { label: 'the gate persisted .last-live.json' });
    assert.ok(fs.existsSync(snapshotPath), 'the gate read persisted .last-live.json');
    assert.deepEqual(readSnapshot(snapshotPath).live.map((row) => row.id), [entry.id]);
  });

  test('the gate does NOT write a snapshot when the registry read failed', async () => {
    const { dir, snapshotPath } = freshCase();
    let snapshotCalls = 0;
    const gate = createRestartGate({
      guardSnapshot: () => ({ blockingCount: 0 }), backupInfo: () => null, lastReceipt: () => null,
      memdaSkew: () => false,
      inhibitors: () => { throw new Error('registry unreadable'); },
      snapshotLive: () => { snapshotCalls += 1; },
    });
    await gate.read();
    // The snapshot seam is called SYNCHRONOUSLY inside the evaluation, so `read()` resolving already
    // proves it did not fire; a couple of turns is belt-and-braces for a future async reshape.
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(snapshotCalls, 0);
    assert.equal(fs.existsSync(snapshotPath), false);
    assert.equal(fs.existsSync(dir), true);
  });
});
