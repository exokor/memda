'use strict';

// The ACCESS LOG store — rotation, the fair per-machine read, the 24 h summary and the
// audited clear.
//
//   Appends past 2x an injected cap leave exactly `<file>` and `<file>.1`, each <= cap + one row.
//   Fair read: the busy machine's rows before and after B put B > 256 KiB before EOF — B's 3
//          rows all come back, and the old 256 KiB tail read could not have returned them.
//   The summary counts only the last 24 h, excludes `audit.cleared` markers, and `lastAt` is
//          the newest real row.
//   200 concurrent appends across a rotation boundary: count and parse every line in both files.
//   A pre-existing file bigger than the cap is rotated on the first append (migration-free).
//   A per-machine clear removes only that machine's rows from both generations; other
//          machines' lines stay byte-identical.
//   Exactly one marker is appended and `summary.clearedAt` equals its `at`.
//   An append queued right after a clear (not awaited in between) is preserved.
//   An injected rename failure leaves the original file intact, rejects, and leaves no `.tmp`.
//
// Everything is driven directly against a temp data dir (no in-tree writes) with an injected
// clock, an injected `fsp` and an injected `rotateBytes`. No server, no port, no child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAuditStore, AUDIT_MAX_LIMIT, countPoll, _resetPollsForTests } = require('../lib/hub-bridge-audit-store');
// The poll counter is
// exercised through the REAL lane (`runLocalOp` + the registered ops), not a stand-in, so "a poll
// writes no row" is proved against the same `_shouldAudit` code path production runs.
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const access = require('../lib/hub-bridge-access');


const FILE = 'hub-bridge-audit.jsonl';
const HOUR_MS = 60 * 60 * 1000;

let tmpRoot = '';
let clock = 0;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-audit-store-'));
});

test.after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test.beforeEach(() => {
  clock = 1_000_000;
  for (const name of fs.readdirSync(tmpRoot)) fs.rmSync(path.join(tmpRoot, name), { force: true });
  // The poll counter is process-wide (see its comment in the store module), so every case starts
  // from zero buckets — exactly what a CTM restart does to it in production.
  _resetPollsForTests();
});

function makeStore(overrides = {}) {
  return createAuditStore({ filePath: () => path.join(tmpRoot, FILE), now: () => clock, ...overrides });
}

/** A row in the shape lib/hub-bridge-access.audit() builds (`label` doubles as the byte-size knob). */
function makeRow(overrides = {}) {
  return {
    at: clock,
    machineId: 'A',
    callerSessionId: 'caller-1',
    op: 'exec',
    tier: 'exec',
    via: 'grant',
    argsDigest: 'a'.repeat(64),
    ok: true,
    code: '',
    ms: 1,
    ...overrides,
  };
}

function fileSize(name) {
  try {
    return fs.statSync(path.join(tmpRoot, name)).size;
  } catch {
    return -1;
  }
}

/** Every non-empty line on disk, `.1` first then the current file — the log's true order. */
function allLines() {
  const out = [];
  for (const name of [`${FILE}.1`, FILE]) {
    const file = path.join(tmpRoot, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line) out.push(line);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Rotation
// ---------------------------------------------------------------------------------------------

test('appends past 2x the injected cap leave exactly two generations, each <= cap + one row', async () => {
  const cap = 4096;
  const store = makeStore({ rotateBytes: cap });
  const rows = Array.from({ length: 200 }, (_, i) => makeRow({ at: 1000 + i, ms: i, label: `x${'y'.repeat(60)}` }));
  for (const row of rows) store.append(row);
  await store.flush();

  assert.deepEqual(fs.readdirSync(tmpRoot).sort(), [FILE, `${FILE}.1`].sort(), 'exactly one rotated generation');
  const maxRowBytes = Math.max(...rows.map((row) => Buffer.byteLength(`${JSON.stringify(row)}\n`)));
  for (const name of [FILE, `${FILE}.1`]) {
    const size = fileSize(name);
    assert.ok(size > 0, `${name} is a real generation`);
    assert.ok(size <= cap + maxRowBytes, `${name} is ${size} B, bounded by cap + one row (${cap + maxRowBytes} B)`);
  }

  // Bounded does not mean torn: every surviving line parses, and the newest row is the current
  // file's last line.
  const lines = allLines();
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), `torn line: ${line.slice(0, 80)}`);
  assert.equal(JSON.parse(lines[lines.length - 1]).ms, rows.length - 1, 'the newest row is on disk last');
});

test('200 concurrent appends across a rotation boundary lose no row and tear no line', async () => {
  // 200 rows of ~230 B = ~46 KB: one rotation at 30 KB, and the ~16 KB tail cannot reach the cap
  // again, so both generations together hold exactly the 200 rows.
  const cap = 30_000;
  const store = makeStore({ rotateBytes: cap });
  const rows = Array.from({ length: 200 }, (_, i) => makeRow({ at: 1000 + i, ms: i, label: `x${'y'.repeat(60)}` }));
  for (const row of rows) store.append(row);
  await store.flush();

  assert.ok(fs.existsSync(path.join(tmpRoot, `${FILE}.1`)), 'the scenario really crossed a rotation boundary');
  const lines = allLines();
  assert.equal(lines.length, rows.length, 'no row was lost and none was duplicated');
  const seen = lines.map((line) => JSON.parse(line).ms).sort((a, b) => a - b);
  assert.deepEqual(seen, rows.map((row) => row.ms).sort((a, b) => a - b));
});

test('a pre-existing file over the cap is rotated on the first append (no migration)', async () => {
  const cap = 1024;
  const store = makeStore({ rotateBytes: cap });
  const legacy = `${Array.from({ length: 40 }, (_, i) => JSON.stringify(makeRow({ at: i, machineId: 'OLD' }))).join('\n')}\n`;
  assert.ok(Buffer.byteLength(legacy) > cap, 'the legacy file is over the cap');
  fs.writeFileSync(path.join(tmpRoot, FILE), legacy);

  store.append(makeRow({ at: 999, machineId: 'NEW' }));
  await store.flush();

  assert.equal(fs.readFileSync(path.join(tmpRoot, `${FILE}.1`), 'utf8'), legacy, 'the legacy file moved to .1 verbatim');
  assert.equal(allLines().length, 41);
  assert.equal((await store.recent({ machineId: 'NEW' })).length, 1, 'the new row is readable');
  assert.equal((await store.recent({ machineId: 'OLD', limit: 200 })).length, 40, 'the legacy rows are still readable from .1');
});

// ---------------------------------------------------------------------------------------------
// The audit JSONL is owner-only (0600), under a permissive umask
// ---------------------------------------------------------------------------------------------

/** Permission bits of a file under tmpRoot (or -1 when it does not exist). */
function modeOf(name) {
  try {
    return fs.statSync(path.join(tmpRoot, name)).mode & 0o777;
  } catch {
    return -1;
  }
}

test('the audit file is 0600 on create, on a pre-existing file, and after rotation (umask 022)', async () => {
  const previousUmask = process.umask(0o022);
  try {
    const store = makeStore({ rotateBytes: 256 });

    // 1. A file the store creates is 0600. (`mode` is the value passed to appendFile; the umask only
    //    clears bits we do not want set anyway, so 0600 survives.)
    store.append(makeRow({ at: 1, machineId: 'A' }));
    await store.flush();
    assert.equal(modeOf(FILE), 0o600, 'a freshly created audit file is 0600');

    // 2. A pre-existing 0644 generation is forced back to 0600 by the next append — appendFile's
    //    `mode` is IGNORED for a file that already exists, so the explicit chmod is what covers this.
    fs.chmodSync(path.join(tmpRoot, FILE), 0o644);
    store.append(makeRow({ at: 2, machineId: 'A' }));
    await store.flush();
    assert.equal(modeOf(FILE), 0o600, 'an existing 0644 file is re-chmod-ed to 0600');

    // 3. Crossing the rotation boundary leaves both generations 0600.
    for (let i = 0; i < 40; i += 1) store.append(makeRow({ at: 100 + i, machineId: 'A', label: 'z'.repeat(40) }));
    await store.flush();
    assert.ok(fs.existsSync(path.join(tmpRoot, `${FILE}.1`)), 'the scenario really crossed a rotation');
    assert.equal(modeOf(FILE), 0o600, 'the post-rotation current file is 0600');
    assert.equal(modeOf(`${FILE}.1`), 0o600, 'the rotated .1 generation is 0600');

    // 4. A LEGACY 0644 generation that triggers rotation on its first append must not leave the rotated
    //    `.1` readable: the rename carries the mode onto `.1`, so only the chmod AFTER the rename covers
    //    it (a file this build created is already 0600, so the legacy file is what exposes the gap).
    fs.chmodSync(path.join(tmpRoot, FILE), 0o644);
    fs.appendFileSync(path.join(tmpRoot, FILE), `${'y'.repeat(300)}\n`); // push it past rotateBytes
    store.append(makeRow({ at: 200, machineId: 'A' }));
    await store.flush();
    assert.equal(modeOf(`${FILE}.1`), 0o600, 'a rotated-out legacy 0644 generation is 0600');
    assert.equal(modeOf(FILE), 0o600, 'and the new current file is 0600');
  } finally {
    process.umask(previousUmask);
  }
});

test('the clear rewrite and its marker are 0600 too (per-machine and all-clear)', async () => {
  const previousUmask = process.umask(0o022);
  try {
    const store = makeStore({ rotateBytes: 64 * 1024 });
    for (let i = 0; i < 6; i += 1) store.append(makeRow({ at: i, machineId: i % 2 ? 'M' : 'OTHER' }));
    await store.flush();

    // Per-machine clear: the rewrite goes through `<file>.tmp` + rename, so the tmp's mode is what
    // the surviving file inherits — it must be 0600, not the process umask default.
    fs.chmodSync(path.join(tmpRoot, FILE), 0o644);
    await store.clear({ machineId: 'M' });
    assert.equal(modeOf(FILE), 0o600, 'a per-machine clear leaves a 0600 file');
    assert.ok(fs.readFileSync(path.join(tmpRoot, FILE), 'utf8').includes('audit.cleared'), 'the marker landed in the 0600 file');

    // All-clear: the truncate + marker append.
    fs.chmodSync(path.join(tmpRoot, FILE), 0o644);
    await store.clear({ all: true });
    assert.equal(modeOf(FILE), 0o600, 'an all-clear leaves a 0600 file');
  } finally {
    process.umask(previousUmask);
  }
});

// ---------------------------------------------------------------------------------------------
// The fair read
// ---------------------------------------------------------------------------------------------

test('a quiet machine\'s rows survive a busy machine\'s volume — the 256 KiB tail could not', async () => {
  // The incident: 1,057 rows for one machine pushed 21 of a quiet machine's 62 rows out of the old
  // 256 KiB tail window. The geometry is what carries the proof — a busy machine's volume between B and
  // EOF larger than 256 KiB, B still on disk — so it is stated in rows and bytes, not in the incident's
  // raw counts: the run must stay far below the launcher's 30 s post-test-stall grace
  // (../../tools/test-process-launcher.js DEFAULT_POST_TEST_STALL_GRACE_MS), which a 10,003-append silence
  // crosses on a loaded box (an exit-hang event: starved=true, a
  // ~30 s window). Each appended row is ~1.4 KiB (a 1200-char `label` on top of the fixed fields), so
  // the counts below are a scale-invariant restatement of the incident, not a weaker one.
  const cap = 300_000;
  const store = makeStore({ rotateBytes: cap });
  const pad = 'p'.repeat(1200);
  const A_ROWS_BEFORE = 5;
  const A_ROWS_AFTER = 230;
  const A_ROWS_TOTAL = A_ROWS_BEFORE + A_ROWS_AFTER;
  const started = Date.now();
  for (let i = 0; i < A_ROWS_BEFORE; i += 1) store.append(makeRow({ at: 1_000_000 + i, machineId: 'A', label: pad }));
  for (let i = 0; i < 3; i += 1) store.append(makeRow({ at: 2_000_000 + i, machineId: 'B', label: pad }));
  for (let i = 0; i < A_ROWS_AFTER; i += 1) store.append(makeRow({ at: 3_000_000 + i, machineId: 'A', label: pad }));
  await store.flush();
  const elapsedMs = Date.now() - started;

  assert.ok(fs.existsSync(path.join(tmpRoot, `${FILE}.1`)), 'the scenario rotated, so B lives in a generation');
  const mine = await store.recent({ machineId: 'B', limit: 20 });
  assert.deepEqual(mine.map((row) => row.at), [2_000_002, 2_000_001, 2_000_000], 'all three of B\'s rows come back, newest first');

  // Prove the old behaviour would have missed them: B is far outside the last 256 KiB of the log.
  const whole = [`${FILE}.1`, FILE]
    .map((name) => fs.readFileSync(path.join(tmpRoot, name), 'utf8'))
    .join('');
  assert.equal(whole.slice(-(256 * 1024)).includes('"machineId":"B"'), false, 'B is > 256 KiB before EOF');
  // The appends above: the run cost is dominated by the per-append stat+appendFile pair, so it is kept
  // to a few hundred rows (see the note at the top of this case) instead of the incident's 10,003.
  console.error(`[appends] ${A_ROWS_TOTAL + 3} appends in ${elapsedMs} ms (${fs.statSync(path.join(tmpRoot, `${FILE}.1`)).size + fs.statSync(path.join(tmpRoot, FILE)).size} B on disk)`);

  // The ring is per machine and capped, so a busy machine can never crowd out a quiet one.
  const aRows = await store.recent({ machineId: 'A', limit: 1000 });
  assert.equal(aRows.length, AUDIT_MAX_LIMIT, 'the ring is capped at AUDIT_MAX_LIMIT rows per machine');
  assert.equal(aRows[0].at, 3_000_000 + A_ROWS_AFTER - 1, 'the ring holds the NEWEST rows of the busy machine');
  assert.equal(aRows[0].at, 3_000_229, 'the newest busy-machine row is the last one appended');
});

// ---------------------------------------------------------------------------------------------
// The summary
// ---------------------------------------------------------------------------------------------

test('the summary counts only the last 24 h, excludes markers, and lastAt is the newest real row', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0); // an exact hour, so hour buckets are unambiguous
  clock = T;
  const store = makeStore();
  store.append(makeRow({ at: T - 48 * HOUR_MS, machineId: 'M', ok: true }));
  store.append(makeRow({ at: T - 25 * HOUR_MS, machineId: 'M', ok: false }));
  store.append(makeRow({ at: T - 23 * HOUR_MS, machineId: 'M', ok: true }));
  store.append(makeRow({ at: T - 2 * HOUR_MS, machineId: 'M', ok: false }));
  store.append(makeRow({ at: T - 30 * HOUR_MS, machineId: 'OTHER', ok: false }));
  // The clear marker: a row for the counts, but never a call, a failure or a `lastAt`.
  store.append(makeRow({ at: T - HOUR_MS, machineId: 'M', op: 'audit.cleared', via: 'user', label: '0 rows' }));
  await store.flush();

  assert.deepEqual(await store.summary({ machineId: 'M' }), {
    calls24h: 2,
    // No poll was counted in this case, so the tally is a plain 0 — it is never derived from rows.
    polls24h: 0,
    fails24h: 1,
    lastAt: T - 2 * HOUR_MS,
    retainedRows: 4,
    oldestAt: T - 48 * HOUR_MS,
    clearedAt: T - HOUR_MS,
  });
  // The other machine is counted on its own row only.
  assert.deepEqual(await store.summary({ machineId: 'OTHER' }), {
    calls24h: 0,
    polls24h: 0,
    fails24h: 0,
    lastAt: T - 30 * HOUR_MS,
    retainedRows: 1,
    oldestAt: T - 30 * HOUR_MS,
    clearedAt: null,
  });
  // An unknown machine is an empty summary, never a throw.
  assert.deepEqual(await store.summary({ machineId: 'nobody' }), {
    calls24h: 0, polls24h: 0, fails24h: 0, lastAt: null, retainedRows: 0, oldestAt: null, clearedAt: null,
  });
  // The marker is visible as a row (it is only excluded from the COUNTS) — the card renders it as
  // "History cleared", never as a call.
  assert.equal((await store.recent({ machineId: 'M' }))[0].op, 'audit.cleared');
});

test('the summary is right for counts older than the 200-row ring (hour buckets, not the ring)', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  const store = makeStore();
  // 500 rows inside one hour — more than the 200-row ring — of which every 4th failed.
  for (let i = 0; i < 500; i += 1) store.append(makeRow({ at: T - 2 * HOUR_MS + i, machineId: 'M', ok: i % 4 !== 0 }));
  await store.flush();

  const summary = await store.summary({ machineId: 'M' });
  assert.equal(summary.calls24h, 500, 'the bucket count is not truncated by the 200-row ring');
  assert.equal(summary.fails24h, 125);
  assert.equal(summary.retainedRows, 500, 'retention counts every retained row, not just the ring');
  assert.equal((await store.recent({ machineId: 'M', limit: 500 })).length, AUDIT_MAX_LIMIT, 'the READ is ring-capped');
});

// ---------------------------------------------------------------------------------------------
// The audited clear
// ---------------------------------------------------------------------------------------------

test('a per-machine clear touches only that machine, keeps others byte-identical, and appends one marker', async () => {
  const store = makeStore({ rotateBytes: 800 });
  for (let i = 0; i < 20; i += 1) {
    store.append(makeRow({ at: 1000 + i, machineId: i % 2 ? 'M' : 'OTHER', label: `L${i}` }));
  }
  await store.flush();
  assert.ok(fs.existsSync(path.join(tmpRoot, `${FILE}.1`)), 'both generations exist before the clear');

  const before = allLines();
  const otherBefore = before.filter((line) => JSON.parse(line).machineId === 'OTHER');
  const mineBefore = before.filter((line) => JSON.parse(line).machineId === 'M');
  assert.ok(otherBefore.length > 0 && mineBefore.length > 0);

  clock = 5_000_000;
  const { removed } = await store.clear({ machineId: 'M' });
  assert.equal(removed, mineBefore.length, 'every one of this machine\'s rows was removed');

  const after = allLines();
  assert.equal(after.some((line) => JSON.parse(line).machineId === 'M' && JSON.parse(line).op !== 'audit.cleared'), false,
    'no real row of the cleared machine survives');
  assert.deepEqual(after.filter((line) => JSON.parse(line).machineId === 'OTHER'), otherBefore,
    'other machines\' lines are byte-identical (the raw text was copied, not re-serialised)');
  assert.equal(fs.existsSync(path.join(tmpRoot, `${FILE}.1`)), false, 'the rotated generation is gone');

  const markers = after.filter((line) => JSON.parse(line).op === 'audit.cleared');
  assert.equal(markers.length, 1, 'exactly one marker is appended');
  const marker = JSON.parse(markers[0]);
  assert.equal(marker.machineId, 'M');
  assert.equal(marker.via, 'user');
  assert.equal(marker.tier, 'none');
  assert.equal(marker.label, `${removed} rows`);
  assert.equal(marker.at, 5_000_000);
  assert.equal(marker.argsDigest, crypto.createHash('sha256').update(JSON.stringify({ removed }), 'utf8').digest('hex'));

  const summary = await store.summary({ machineId: 'M' });
  assert.equal(summary.clearedAt, marker.at, 'summary.clearedAt is the marker\'s at');
  assert.equal(summary.retainedRows, 0);
  assert.equal(summary.lastAt, null);
  assert.equal(summary.calls24h, 0);
  // The other machine's summary is untouched, and the marker is NOT its `clearedAt`.
  assert.equal((await store.summary({ machineId: 'OTHER' })).clearedAt, null);
});

test('an all-clear removes every row (markers included) and its "*" marker is every machine\'s clearedAt', async () => {
  const store = makeStore();
  store.append(makeRow({ at: 1, machineId: 'M' }));
  store.append(makeRow({ at: 2, machineId: 'OTHER' }));
  await store.flush();

  clock = 9_000_000;
  assert.equal((await store.clear({ all: true })).removed, 2, 'every line counted, markers included');
  assert.deepEqual(fs.readdirSync(tmpRoot), [FILE], 'no rotated generation survives an all-clear');

  const left = allLines();
  assert.equal(left.length, 1);
  assert.equal(JSON.parse(left[0]).machineId, '*');
  assert.equal((await store.summary({ machineId: 'OTHER' })).clearedAt, 9_000_000, 'the "*" marker is machine OTHER\'s clearedAt');
  assert.equal((await store.summary({ machineId: 'M' })).retainedRows, 0);
  assert.equal((await store.recent({ machineId: '' })).length, 1, 'the marker is the only row left');
});

test('clear requires exactly one of machineId / all', async () => {
  const store = makeStore();
  await assert.rejects(() => store.clear({}), (error) => error.code === 'machineId_or_all_required');
  await assert.rejects(() => store.clear({ machineId: '', all: false }), (error) => error.code === 'machineId_or_all_required');
  await assert.rejects(() => store.clear({ machineId: 'M', all: true }), (error) => error.code === 'machineId_or_all_required');
  await assert.rejects(() => store.clear({ machineId: 'M', all: true }), /machineId or all required/);
});

test('an append queued right after a clear is preserved (one chain, no loss, no tear)', async () => {
  const store = makeStore();
  store.append(makeRow({ at: 1, machineId: 'M', label: 'before' }));
  store.append(makeRow({ at: 2, machineId: 'OTHER', label: 'other' }));
  await store.flush();

  clock = 7_000_000;
  const cleared = store.clear({ machineId: 'M' }); // deliberately NOT awaited
  store.append(makeRow({ at: 7_000_001, machineId: 'M', label: 'after-clear' })); // queued behind it
  assert.equal((await cleared).removed, 1);
  await store.flush();

  const rows = await store.recent({ machineId: 'M' });
  assert.deepEqual(rows.map((row) => row.at), [7_000_001, 7_000_000], 'newest first: the racing append, then the marker');
  assert.equal(rows[0].label, 'after-clear', 'the racing append was neither lost nor rewritten');
  assert.equal(allLines().some((line) => JSON.parse(line).label === 'other'), true, 'the other machine is untouched');
});

test('an injected rename failure leaves the original file intact, rejects, and leaves no .tmp', async () => {
  const failing = {
    ...fs.promises,
    rename: async () => { throw Object.assign(new Error('injected rename failure'), { code: 'EIO' }); },
  };
  const store = makeStore({ fsp: failing });
  store.append(makeRow({ at: 1, machineId: 'M' }));
  store.append(makeRow({ at: 2, machineId: 'OTHER' }));
  await store.flush();
  const file = path.join(tmpRoot, FILE);
  const before = fs.readFileSync(file, 'utf8');

  await assert.rejects(() => store.clear({ machineId: 'M' }), /injected rename failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the rename is the commit point — the original file is untouched');
  assert.deepEqual(fs.readdirSync(tmpRoot).filter((name) => name.endsWith('.tmp')), [], 'a leftover .tmp is unlinked');
  // ...and the store is still usable: the failure did not wedge the chain.
  store.append(makeRow({ at: 3, machineId: 'M', label: 'after-failure' }));
  await store.flush();
  assert.equal(allLines().some((line) => JSON.parse(line).label === 'after-failure'), true);
});

// ---------------------------------------------------------------------------------------------
// The tool-list poll counter — polls become ONE number, never rows
// ---------------------------------------------------------------------------------------------

const STUB_TOOLS = Object.freeze([{ name: 'browser_navigate', description: 'x', inputSchema: { type: 'object' } }]);

/** The `deps.mcp` seam: a non-door server never touches Chrome, so no executor is needed here. */
function stubMcp() {
  return {
    listTools: async (server) => {
      if (server !== 'stub') throw Object.assign(new Error(`server not allowed: ${server}`), { code: 'mcp_server_not_allowed' });
      return STUB_TOOLS;
    },
    callTool: async (server, tool, args) => ({ content: [{ type: 'text', text: `${tool}:${JSON.stringify(args || {})}` }], isError: false }),
  };
}

/**
 * The two MCP ops on the REAL lane, with the lane's audit sink wired to the REAL access module — so
 * "a poll writes no row" is proved through the same `_shouldAudit` path production runs, and the rows
 * that DO get written carry the audit shape (`argsDigest`, never raw args).
 */
function installOpsOnLane() {
  access._resetForTests();
  access.configure({ dataDir: tmpRoot, now: () => clock });
  hubBridge._resetForTests();
  hubBridge.configure({
    audit: (entry) => access.audit(entry),
    decide: () => ({ allow: true, via: 'grant' }),
    now: () => clock,
  });
  hubBridge.registerOp('mcp.list', hubBridgeOps.createMcpListOp({ mcp: stubMcp(), now: () => clock }));
  hubBridge.registerOp('mcp.call', hubBridgeOps.createMcpCallOp({ mcp: stubMcp() }));
}

/** The rows the real store has on disk (`access.auditPath()` is this file's temp `FILE`). */
function loggedRows() {
  return allLines().map((line) => JSON.parse(line));
}

async function auditSummary(machineId) {
  await access.flushAudit();
  return access.auditSummary({ machineId });
}

test('countPoll buckets per machine and per hour, and summary() reports the window', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 30, 0);
  clock = T;
  const store = makeStore();

  countPoll('M', T);
  countPoll('M', T + 1000); // the same hour bucket
  countPoll('OTHER', T);
  countPoll('M', T - 25 * HOUR_MS); // outside the 24 h window
  countPoll('M', T - 23 * HOUR_MS); // inside it (the window is hour-granular, like calls24h)

  assert.equal((await store.summary({ machineId: 'M' })).polls24h, 3);
  assert.equal((await store.summary({ machineId: 'OTHER' })).polls24h, 1);
  assert.equal((await store.summary({ machineId: 'nobody' })).polls24h, 0, 'an unknown machine is 0, never a throw');
  assert.equal((await store.summary({ machineId: 'M' })).calls24h, 0, 'a poll is never a row, so it never a call');
});

test('at most 25 poll buckets are kept per machine — the oldest hour-start is dropped first', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  const store = makeStore();
  // 30 distinct hourly buckets, all naming hours the 24 h window would keep (a `nowMs` ahead of the
  // injected clock is how a bucket written before a clock correction looks): the CAP — not the window
  // — is what has to bound them, or an unread registry would grow without limit.
  for (let h = 0; h < 30; h += 1) countPoll('M', T + h * HOUR_MS);

  assert.equal((await store.summary({ machineId: 'M' })).polls24h, 25, 'the 25 newest buckets survive');
  // The bucket for T+29 is still counted, so the cap really kept the NEWEST ones.
  countPoll('M', T + 29 * HOUR_MS);
  assert.equal((await store.summary({ machineId: 'M' })).polls24h, 26, 'the newest bucket is still live');
});

test('100 mcp.list runs write 0 audit rows and count 100 polls; calls24h is untouched', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  installOpsOnLane();

  // One real ACTION first, so "calls24h unchanged" is said about a non-zero count.
  const called = await hubBridge.runLocalOp('mcp.call',
    { server: 'stub', tool: 'browser_navigate', arguments: { url: 'https://example.com/' } },
    { machineInstanceId: 'M', callerSessionId: 's-1', via: 'grant' });
  assert.equal(called.ok, true, `mcp.call failed: ${JSON.stringify(called)}`);

  for (let i = 0; i < 100; i += 1) {
    const listed = await hubBridge.runLocalOp('mcp.list', { server: 'stub' },
      { machineInstanceId: 'M', callerSessionId: `s-${i + 1}`, via: 'grant' });
    assert.equal(listed.ok, true, `mcp.list #${i} failed: ${JSON.stringify(listed)}`);
    assert.deepEqual(listed.result.tools, STUB_TOOLS);
  }
  await access.flushAudit();

  const rows = loggedRows();
  assert.equal(rows.filter((row) => row.op === 'mcp.list').length, 0, 'no poll row reaches the log');
  assert.deepEqual(rows.map((row) => row.op), ['mcp.call'], 'exactly the one ACTION is logged');
  // ...the same answer through the read path the API route uses.
  assert.deepEqual((await access.recentAudit({ machineId: 'M', limit: 200 })).map((row) => row.op), ['mcp.call']);

  const summary = await auditSummary('M');
  assert.equal(summary.polls24h, 100, 'every poll is counted');
  assert.equal(summary.calls24h, 1, 'the action is counted; the polls never were');
});

test('a REFUSED mcp.list run is still counted and still writes no row', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  installOpsOnLane();
  // A server the hub's mcp module refuses is the ordinary refusal here: the op throws
  // `mcp_server_not_allowed` after the call was attempted — a run that HAPPENED, and was refused.
  const refused = await hubBridge.runLocalOp('mcp.list', { server: 'shell' },
    { machineInstanceId: 'M', callerSessionId: 's-1', via: 'grant' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'mcp_server_not_allowed');
  await access.flushAudit();

  assert.equal(loggedRows().length, 0, 'a refused poll writes no row either');
  const summary = await auditSummary('M');
  assert.equal(summary.polls24h, 1, 'but it IS counted — the door was asked');
  assert.equal(summary.calls24h, 0, 'a refused poll was never a call');
});

test('a mcp.call op run still writes its audit row (sha256 args digest, never raw args)', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  installOpsOnLane();
  const args = { server: 'stub', tool: 'browser_navigate', arguments: { url: 'https://example.com/x' } };

  const called = await hubBridge.runLocalOp('mcp.call', args, { machineInstanceId: 'M', callerSessionId: 's-1', via: 'grant' });
  assert.equal(called.ok, true);
  await access.flushAudit();

  const rows = loggedRows();
  assert.equal(rows.length, 1, 'the call is the one row');
  assert.equal(rows[0].op, 'mcp.call');
  assert.equal(rows[0].machineId, 'M');
  assert.equal(rows[0].callerSessionId, 's-1');
  assert.equal(rows[0].tier, 'browser');
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].argsDigest, crypto.createHash('sha256').update(JSON.stringify(args), 'utf8').digest('hex'));
  assert.equal(rows[0].args, undefined, 'the raw args never reach the row');
  assert.equal((await auditSummary('M')).polls24h, 0, 'a call is not a poll');
});

test('1,000 mcp.list runs across 50 sessions are 0 rows and polls24h 1000, one interleaved call logged', async () => {
  const T = Date.UTC(2026, 0, 15, 12, 0, 0);
  clock = T;
  installOpsOnLane();
  const sessions = Array.from({ length: 50 }, (_, i) => `poll-session-${i + 1}`);

  let callsLogged = 0;
  for (let i = 0; i < 1000; i += 1) {
    const listed = await hubBridge.runLocalOp('mcp.list', { server: 'stub' },
      { machineInstanceId: 'M', callerSessionId: sessions[i % sessions.length], via: 'grant' });
    assert.equal(listed.ok, true);
    if (i === 500) {
      const called = await hubBridge.runLocalOp('mcp.call', { server: 'stub', tool: 'browser_navigate', arguments: {} },
        { machineInstanceId: 'M', callerSessionId: sessions[0], via: 'grant' });
      assert.equal(called.ok, true);
      callsLogged += 1;
    }
  }
  await access.flushAudit();

  const rows = loggedRows();
  assert.equal(rows.length, callsLogged, 'only the interleaved call is on disk');
  assert.deepEqual(rows.map((row) => row.op), ['mcp.call']);
  const summary = await auditSummary('M');
  assert.equal(summary.polls24h, 1000);
  assert.equal(summary.calls24h, 1);
  // The polls are attributed to the MACHINE, never to a session — the count is one number per machine.
  assert.equal((await auditSummary('nobody')).polls24h, 0);
});
