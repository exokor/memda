'use strict';

// @test-inputs: ../lib/api/machine-pool.js ../lib/machine-pool.js ../lib/data-dir.js ../db.js ../db/ ../lib/api/machine-pool/
//
// Leave deletes ONLY the rows whose instanceId is a pool member.
//
// THE BUG. `POST /api/pool/leave` unlinked the pool file and then called `db.deleteAllMachineRows()`,
// which deletes EVERY registry row. On the live hub that is two working boxes — reachable over the
// env token, never in a pool — thrown away by one button. This is a bug fix, so it is NOT behind
// CTM_POOL_EASY.
//
// The fix has one ordering rule that is easy to get wrong: the membership set must be read BEFORE
// `pool.leave()`, because leave() is what drops it (lib/machine-pool.js). This file drives the real
// handler (lib/api/machine-pool.js), the real pool object and a REAL db (tests/helpers/temp-db.js),
// over a REAL machine-pool.json in this file's own temp data dir — a Leave that could reach the
// developer's own pool file would be a destructive test, so CTM_DATA_DIR is pinned in before().

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('../tests/helpers/temp-db');
// The db MODULE (its row helpers are the same open handle withClonedDb() just initialised on the
// clone — `initDb()` itself returns the raw better-sqlite3 handle, not the module).
const db = require('../db');
const machinePoolApi = require('../lib/api/machine-pool');
const { createMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');

const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.bGVnYWN5LXJvd3Mtc3Vydml2ZS1sZWF2ZS0wMDAwMDA`;

let tmpDir = '';
let savedDataDir;

function poolFile() {
  return path.join(tmpDir, 'machine-pool.json');
}

function machineIds(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => String(row.instanceId || '')).sort();
}

/** The handler's reply, captured through the module's own sendJsonResponse seam. */
function captureReply() {
  const sent = [];
  return {
    sent,
    send: (res, status, payload) => { sent.push({ status, payload }); },
    reply: () => sent[0],
  };
}

/** Boot-time pin: every pool path in this file resolves inside `tmpDir`, never the real data dir. */
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-leave-unit-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = tmpDir;
});

after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('Leave on a machine with one pool member row and one legacy row deletes only the member row', async () => {
  await withClonedDb(async () => {
    assert.equal(db.upsertMachineRow({ instanceId: 'member-1', displayName: 'Member 1', url: 'http://member-1.localhost:3456' }), 1);
    assert.equal(db.upsertMachineRow({ instanceId: 'legacy-box', displayName: 'Legacy box', url: 'http://legacy-box.localhost:3456' }), 1);
    assert.deepEqual(machineIds(db.listMachineRows()), ['legacy-box', 'member-1']);

    // A real pool file, the shape lib/machine-pool.js persists: one member (the OTHER
    // machines), written 0600 exactly as _defaultWriteAtomic does.
    fs.writeFileSync(poolFile(), JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 3, updatedAt: 1_700_000_000_000, by: 'member-1' },
      members: ['member-1'],
    }, null, 2), { mode: 0o600 });

    const pool = createMachinePool();
    await pool.load();
    assert.equal(pool.hasPool(), true, 'the fix is exercised against a REAL pool file');
    assert.deepEqual(pool.members(), ['member-1']);
    assert.equal(fs.statSync(poolFile()).mode & 0o777, 0o600);

    let changed = 0;
    const reply = captureReply();
    machinePoolApi.configure({
      db,
      pool,
      registry: { noteRegistryChanged: () => { changed += 1; } },
      sendJsonResponse: reply.send,
    });
    await machinePoolApi.handleLeave({ method: 'POST', headers: {} }, {});

    assert.equal(reply.reply().status, 200);
    assert.deepEqual(reply.reply().payload, { ok: true, removed: 1 }, 'exactly one row was a pool member');
    assert.deepEqual(machineIds(db.listMachineRows()), ['legacy-box'],
      'the legacy env-token row is still registered');
    assert.equal(changed, 1, 'the registry refresh is noted once (the UI re-reads)');

    // …and the pool itself really is gone.
    assert.equal(fs.existsSync(poolFile()), false, 'leave() unlinked the pool file');
    assert.equal(pool.hasPool(), false);
    assert.deepEqual(pool.members(), [], 'the membership set went with the file');
  });
});

test('regression: Leave on a POOL-LESS machine deletes nothing at all', async () => {
  // The live hub's exact state: no pool file, two legacy rows. This is the case the old handler got
  // wrong — it would have reported `removed: 2` and left the hub with no machines.
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: 'legacy-a', url: 'http://legacy-a.localhost:3456' });
    db.upsertMachineRow({ instanceId: 'legacy-b', url: 'http://legacy-b.localhost:3456' });
    if (fs.existsSync(poolFile())) fs.rmSync(poolFile());

    const pool = createMachinePool();
    await pool.load();
    assert.equal(pool.hasPool(), false);
    assert.deepEqual(pool.members(), []);

    const reply = captureReply();
    machinePoolApi.configure({ db, pool, sendJsonResponse: reply.send });
    await machinePoolApi.handleLeave({ method: 'POST', headers: {} }, {});

    assert.equal(reply.reply().status, 200);
    assert.equal(reply.reply().payload.removed, 0, 'nothing was a pool member');
    assert.deepEqual(machineIds(db.listMachineRows()), ['legacy-a', 'legacy-b'], 'both rows survive Leave');

    // What the OLD handler called, on the same table, for contrast: the primitive wipes everything.
    // (Its return value is the row count the old response reported as `removed`.)
    assert.equal(db.deleteAllMachineRows(), 2, 'deleteAllMachineRows() is the bug: it deletes non-members too');
    assert.deepEqual(machineIds(db.listMachineRows()), []);
  });
});

test('a member row with no db row is simply not counted, and Leave never throws', async () => {
  // The membership set is the source of truth for WHAT TO DELETE, so a member the db has never seen
  // (e.g. its row was removed by hand) must not turn Leave into a 500 — it just removes 0 rows.
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: 'legacy-box', url: 'http://legacy-box.localhost:3456' });
    fs.writeFileSync(poolFile(), JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 1, updatedAt: 1, by: '' },
      members: ['ghost-box'],
    }, null, 2), { mode: 0o600 });

    const pool = createMachinePool();
    await pool.load();

    const reply = captureReply();
    machinePoolApi.configure({ db, pool, sendJsonResponse: reply.send });
    await machinePoolApi.handleLeave({ method: 'POST', headers: {} }, {});

    assert.equal(reply.reply().status, 200);
    assert.equal(reply.reply().payload.removed, 0);
    assert.deepEqual(machineIds(db.listMachineRows()), ['legacy-box']);
    assert.equal(fs.existsSync(poolFile()), false);
  });
});

test('the pool file path this file touches is its own temp dir (a guard on the test itself)', () => {
  assert.ok(poolFile().startsWith(tmpDir + path.sep), 'the pool file lives under this file’s temp dir');
  assert.equal(path.dirname(poolFile()), tmpDir);
  assert.equal(String(require('../lib/data-dir').getDataDir()), tmpDir,
    'and lib/data-dir.js agrees, so leave() unlinks a temp file and never the developer’s own pool');
});
