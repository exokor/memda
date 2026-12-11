'use strict';

// The TTL
// grants — read/exec in `_grants`, and the chrome-door per-origin rows — now live in
// `<dataDir>/hub-bridge-ttl-grants.json` with their ABSOLUTE expiry, so a hub CTM RESTART keeps an
// approval. Only a HOST reboot revokes one (a row minted before the host booted is dropped), plus
// the ordinary expiry. Before this file, both maps were memory-only and a restart forgot them.
//
//   A TTL read/exec grant survives a restart with the SAME expiresAt.
//   A generic browser TTL grant AND a door grant (origins/mode/developer) both survive; the door
//          row reads `sharedPageIds:[]` / `sharedGeneration:null`.
//   A pre-boot row, an expired row and a future-dated row are dropped at hydrate, and the
//          `grants_restore` row counts each reason.
//   `revokeGrants` and the door's `dropDerived` rewrite the file; after a restart the row is gone.
//   The file is mode 0600, written tmp + fsync + rename; a corrupt file hydrates empty with
//          `grants_restore ok:false`, and `decide()` falls back to the ask flow.
//   A resolved `grantGrants` promise is honoured by the very next `decide()` — before AND after a
//          restart.
//   Two concurrent TTL mints both land on disk.
//   meta-test: 200 concurrent mints (20 sessions × 2 tiers × 5 rounds), then a restart: every one
//          restores, and the file parses.
//
// Everything is driven directly — a temp data dir, an injected clock AND an injected `hostBootMs`.
// No server, no port, no child process; the real hub restart is tests-integration/hub-bridge-ttl-grants-restart.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');

const MACHINE = 'box-instance-1';
const SESSION = 'caller-session-1';
const WORKER = 'worker-session-1';
const OTHER = 'caller-session-2';

let tmpRoot = '';
let clock = 1_000_000;
// The host-boot instant, INJECTED so a pre-boot row is deterministic (never os.uptime()).
let hostBootMs = 900_000;
let prevDataDir = null;

function makeDeps(overrides = {}) {
  return { dataDir: tmpRoot, now: () => clock, hostBootMs, ...overrides };
}

/**
 * A process restart: the in-memory maps and the hydrate flag go, the file on disk stays.
 *
 * The recall writer is drained FIRST, before `_resetForTests()` replaces the stores' write chains.
 * `_lastAllowed.reset()` restarts its chain, so any `hub-bridge-last-allowed.json` write still in flight
 * is dropped from every later `settled()` — its `.<file>.tmp-<pid>-<hex>` then stays visible until its
 * rename lands. Draining here keeps the write deterministic (never a sleep): the meta-test fires 200
 * un-awaited `note()` writes and then restarts, which is exactly the orphan the atomic-write case
 * used to catch in its `readdirSync`. A real `restart-ctm.sh` loses those writes; a test must not.
 */
async function restart() {
  await access._lastAllowed.settled();
  access._resetForTests({ keepDisk: true });
  access.configure(makeDeps());
}

/** The TTL file, parsed. Throws (loudly) if it is missing or not JSON — the file must always parse. */
function readTtlFile() {
  return JSON.parse(fs.readFileSync(access.ttlGrantsPath(), 'utf8'));
}

/** Every line of the real audit file, parsed, oldest first (after flushing the async writer). */
async function auditLines() {
  await access.flushAudit();
  const file = path.join(tmpRoot, access.AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function restoreRows() {
  return (await auditLines()).filter((row) => row.kind === 'grants_restore');
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-ttl-'));
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = tmpRoot;
  access.configure(makeDeps());
});

test.beforeEach(async () => {
  // Drain the previous test's async audit writer BEFORE deleting its file, or a late append lands in
  // the fresh file and every `kind:'grants_restore'` count below is off by the prior test's row.
  await access.flushAudit();
  // The same drain for the recall's async writer, and it must happen BEFORE `_resetForTests()`
  // below REPLACES the write chain: a test that ends without awaiting `_lastAllowed.settled()`
  // (e.g. the per-tier recall case) may still have a `hub-bridge-last-allowed.json` write in flight, and
  // `reset()` starts the next test on a FRESH chain that no longer tracks it. That orphan's tmp file
  // (`.<file>.tmp-<pid>-<hex>`) would then still be on disk when the atomic-write case lists the
  // directory, so "no tmp file is left behind" flaked. Settling the writer here reaps it deterministically
  // (never a sleep): by the time `rmSync` deletes the file the rename has already consumed the tmp.
  await access._lastAllowed.settled();
  clock = 1_000_000;
  hostBootMs = 900_000;
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  fs.rmSync(access.ttlGrantsPath(), { force: true });
  // The recall file too — a `{keepDisk:true}` restart (the row below) READS it back, so a test that
  // left one behind would colour the next test's recall.
  fs.rmSync(path.join(tmpRoot, access.LAST_ALLOWED_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
});

test.after(async () => {
  // Same drain as `beforeEach`/`restart()` — a last write still in flight would otherwise be
  // dropped by `_resetForTests()` and could re-create the temp dir after the `rmSync` below.
  await access._lastAllowed.settled();
  access._resetForTests();
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// A TTL grant is on disk before the mint resolves, and survives a restart
// ---------------------------------------------------------------------------------------------

test('a TTL read grant is written {v:1, rows} with its absolute expiry and survives a restart', async () => {
  const minted = await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  // The ack says the file write succeeded (the temp data dir makes it so).
  assert.equal(minted.persisted, true, 'the mint acks after the durable write');
  assert.equal(fs.existsSync(access.ttlGrantsPath()), true, 'the TTL file exists');
  assert.deepEqual(readTtlFile(), {
    v: 1,
    rows: [{ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', expiresAt: clock + 600_000, at: clock }],
  });

  // The restart (in-memory maps + hydrate flag gone, file kept).
  await restart();
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' }),
    { allow: true, via: 'grant' },
    'the restored grant answers the very next decide()',
  );
  // …with the SAME absolute expiry, not a re-computed one.
  assert.deepEqual(access.listGrants().map((row) => row.expiresAt), [clock + 600_000]);
  // And the one hydrate row records the restore.
  assert.deepEqual((await restoreRows()).map((row) => [row.ok, row.kept, row.dropped]), [[true, 1, { expired: 0, preBoot: 0, futureDated: 0, invalid: 0 }]]);
});

test('an exec grant expires against the INJECTED clock after a restart (per-row)', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', ttlSec: 60 });
  await restart();
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec' }), { allow: true, via: 'grant' });
  clock += 61_000; // past the expiry
  const after = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec' });
  assert.equal(after.code, 'hub_grant_required', 'an expired restored row is swept and the ask flow runs');
  assert.equal((await restoreRows()).length, 1, 'exactly one hydrate happened (once per process)');
});

test('a resolved mint is honoured by the next decide() before AND after a restart', async () => {
  const pending = access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  // The in-memory write is synchronous, so decide() sees it before the promise resolves.
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' }),
    { allow: true, via: 'grant' },
    'the synchronous in-memory write is already visible',
  );
  await pending;
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' }), { allow: true, via: 'grant' });
  await restart();
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' }), { allow: true, via: 'grant' });
});

// ---------------------------------------------------------------------------------------------
// The generic browser row AND the door row both survive (shared fields are not persisted)
// ---------------------------------------------------------------------------------------------

test('a generic browser TTL grant and a door grant both survive; the door row drops the shared fields', async () => {
  // The GENERIC gate's ask: origin-less, so no door row — stored exactly like a read/exec row.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 600 });
  // The DOOR card's answer: per-origin, act, developer — the row the chrome door reads.
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: OTHER, tier: 'browser', ttlSec: 900,
    origins: ['https://example.com'], mode: 'act', developer: true,
  });

  const file = readTtlFile();
  const genericRow = file.rows.find((row) => row.callerSessionId === SESSION);
  const doorRow = file.rows.find((row) => row.callerSessionId === OTHER);
  assert.equal(Object.prototype.hasOwnProperty.call(genericRow, 'door'), false, 'a generic browser row carries no door sub-object');
  assert.deepEqual(doorRow.door, { leadSessionId: null, origins: ['https://example.com'], mode: 'act', developer: true });

  await restart();

  // The generic row is a plain `_grants` browser row: decide() allows it.
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser' }), { allow: true, via: 'grant' });
  // The door row is restored into the door store with everything the door reads.
  const door = access.browserGrantFor(MACHINE, OTHER);
  assert.equal(door.mode, 'act');
  assert.equal(door.developer, true);
  assert.deepEqual(door.origins, ['https://example.com']);
  assert.equal(door.expiresAt, clock + 900_000);
  // The two owner-shared fields are NOT persisted — a restore reads their "none shared" defaults.
  assert.deepEqual(door.sharedPageIds, []);
  assert.equal(door.sharedGeneration, null);
  assert.deepEqual((await restoreRows()).map((row) => row.kept), [2]);
});

// ---------------------------------------------------------------------------------------------
// The three drop reasons, each counted in the one restore row
// ---------------------------------------------------------------------------------------------

test('a pre-boot row, an expired row, a future-dated row and a malformed row are dropped, each counted', async () => {
  // Hand-write the file, one row per reason plus one good row. `at` is the mint time.
  const good = { machineId: MACHINE, callerSessionId: 'keep-me', tier: 'read', expiresAt: clock + 600_000, at: clock };
  const preBoot = { machineId: MACHINE, callerSessionId: 'pre-boot', tier: 'read', expiresAt: clock + 600_000, at: hostBootMs - 120_000 };
  const expired = { machineId: MACHINE, callerSessionId: 'expired', tier: 'exec', expiresAt: clock - 1, at: clock };
  const futureDated = {
    machineId: MACHINE, callerSessionId: 'future', tier: 'read',
    expiresAt: clock + access.MAX_TTL_SEC * 1000 + 120_000, at: clock,
  };
  const malformed = { machineId: MACHINE, callerSessionId: 'bad', tier: 'sudo', expiresAt: clock + 1000, at: clock };
  fs.writeFileSync(access.ttlGrantsPath(), JSON.stringify({ v: 1, rows: [good, preBoot, expired, futureDated, malformed] }));

  await restart();
  // The first TTL read hydrates.
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'keep-me', tier: 'read' }), { allow: true, via: 'grant' });
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 'pre-boot', tier: 'read' }).code, 'hub_grant_required');
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: 'expired', tier: 'exec' }).code, 'hub_grant_required');

  const rows = await restoreRows();
  assert.equal(rows.length, 1, 'exactly one hydrate row for the process');
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].kept, 1);
  assert.deepEqual(rows[0].dropped, { expired: 1, preBoot: 1, futureDated: 1, invalid: 1 });
});

// ---------------------------------------------------------------------------------------------
// A revoke and a derived drop rewrite the file
// ---------------------------------------------------------------------------------------------

test('revokeGrants removes the TTL row from disk and does not touch the TRUST file', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  assert.equal(readTtlFile().rows.length, 1);

  const removed = await access.revokeGrants({ machineId: MACHINE, callerSessionId: SESSION });
  assert.equal(removed, 1);
  // The TTL file was rewritten (empty), and the TRUST file was never created.
  assert.deepEqual(readTtlFile(), { v: 1, rows: [] });
  assert.equal(fs.existsSync(access.trustPath()), false, 'an hour-only revoke never writes the trust file');

  await restart();
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' }).code, 'hub_grant_required');
});

test('revoking a lead drops its derived worker browser row from disk (door dropDerived)', async () => {
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 3600,
    origins: ['https://example.com'], mode: 'act',
  });
  const derived = await access.grantDerived({
    machineId: MACHINE, leadSessionId: SESSION, workerSessionId: WORKER,
    origins: ['https://example.com'], mode: 'act', ttlSec: 600,
  });
  assert.equal(derived.ok, true);
  const before = readTtlFile().rows.map((row) => row.callerSessionId).sort();
  assert.deepEqual(before, [SESSION, WORKER], 'both the lead and its derived worker are on disk');

  await access.revokeGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser' });
  assert.deepEqual(readTtlFile().rows, [], 'the lead AND its derived worker rows are gone from disk');

  await restart();
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null);
  assert.equal(access.browserGrantFor(MACHINE, WORKER), null, 'the derived row does not come back');
});

// ---------------------------------------------------------------------------------------------
// Atomic 0600 file; a corrupt file hydrates empty and falls back to the ask flow
// ---------------------------------------------------------------------------------------------

test('the TTL file is mode 0600 and written via a tmp file that is renamed away', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  assert.equal(fs.statSync(access.ttlGrantsPath()).mode & 0o777, 0o600, 'the TTL file is owner-only');
  assert.deepEqual(
    fs.readdirSync(tmpRoot).filter((name) => name.includes('.tmp-')),
    [],
    'no tmp file is left behind (tmp -> fsync -> rename)',
  );
});

test('a corrupt TTL file hydrates empty with grants_restore ok:false, and decide() falls back to the ask flow', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 600 });
  fs.writeFileSync(access.ttlGrantsPath(), '{ this is not json');

  await restart();
  const decision = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' });
  assert.equal(decision.code, 'hub_grant_required', 'the corrupt file restores nothing');
  assert.equal(typeof decision.pendingId, 'string', 'the ordinary ask flow ran');
  const rows = await restoreRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].reason, 'invalid');
});

// ---------------------------------------------------------------------------------------------
// A MISSING file still writes its one restore row ("hydrate ran and found nothing")
// ---------------------------------------------------------------------------------------------

test('a missing TTL file hydrates empty and writes exactly one grants_restore row with ok:true, kept:0, reason:absent', async () => {
  // A configured store, a clean data dir and NO TTL file on disk (beforeEach removed it). The restart
  // clears the in-memory maps and the hydrate flag and marks the (absent) disk state live, so the next
  // TTL read hydrates and must RECORD the absent file rather than returning silently.
  assert.equal(fs.existsSync(access.ttlGrantsPath()), false, 'no TTL file exists on disk');
  await restart();

  // The first TTL read hydrates: nothing restored, so the ordinary ask flow runs…
  const decision = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' });
  assert.equal(decision.code, 'hub_grant_required', 'nothing was restored from an absent file');
  // …and one row records that hydrate ran and found nothing (the whole point: "never ran" ≠ "found nothing").
  const rows = await restoreRows();
  assert.equal(rows.length, 1, 'exactly one hydrate row for the absent file');
  assert.equal(rows[0].ok, true, 'a missing file is a normal first boot, not a fault');
  assert.equal(rows[0].kept, 0);
  assert.equal(rows[0].reason, 'absent');
  assert.deepEqual(rows[0].dropped, { expired: 0, preBoot: 0, futureDated: 0, invalid: 0 });

  // Once per process: a second TTL read re-runs no hydrate, so no second row.
  access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read' });
  assert.equal((await restoreRows()).length, 1, 'the hydrate row is written once per process, never again');
});

// ---------------------------------------------------------------------------------------------
// Two concurrent mints serialize on the write chain and both land
// ---------------------------------------------------------------------------------------------

test('two concurrent TTL mints both land on disk', async () => {
  await Promise.all([
    access.grantGrants({ machineId: MACHINE, callerSessionId: 'a-session', tier: 'read', ttlSec: 60 }),
    access.grantGrants({ machineId: MACHINE, callerSessionId: 'b-session', tier: 'exec', ttlSec: 60 }),
  ]);
  const file = readTtlFile();
  assert.deepEqual(file.rows.map((row) => row.callerSessionId).sort(), ['a-session', 'b-session']);
  await restart();
  assert.deepEqual(access.listGrants().map((row) => row.callerSessionId).sort(), ['a-session', 'b-session'], 'both restored');
});

// ---------------------------------------------------------------------------------------------
// meta-test — 200 concurrent mints stress the chain; every one restores
// ---------------------------------------------------------------------------------------------

test('meta-test: 200 concurrent mints (20 sessions x 2 tiers x 5 rounds) all restore, and the file parses', async () => {
  const sessions = Array.from({ length: 20 }, (_, i) => `session-${i}`);
  const jobs = [];
  for (let round = 0; round < 5; round += 1) {
    for (const session of sessions) {
      for (const tier of ['read', 'exec']) {
        jobs.push(access.grantGrants({ machineId: MACHINE, callerSessionId: session, tier, ttlSec: 3600 }));
      }
    }
  }
  assert.equal(jobs.length, 200, '20 sessions x 2 tiers x 5 rounds');
  const results = await Promise.all(jobs);
  assert.equal(results.every((row) => row.persisted === true), true, 'every mint reported a durable write');

  // 20 x 2 = 40 distinct triples (each round re-mints the same triple to the same expiry).
  const file = readTtlFile();
  assert.equal(file.v, 1);
  assert.equal(file.rows.length, 40, 'one row per distinct triple — no torn or duplicated rows');

  await restart();
  const restored = access.listGrants();
  assert.equal(restored.length, 40, 'every one restores');
  assert.equal(restored.every((row) => row.always === false && row.expiresAt === clock + 3_600_000), true);
  // Every session of the machine is covered on both tiers after the restart.
  for (const session of sessions) {
    assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: session, tier: 'read' }), { allow: true, via: 'grant' });
    assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: session, tier: 'exec' }), { allow: true, via: 'grant' });
  }
  assert.equal((await restoreRows()).length, 1, 'one hydrate row for the whole process');
});

// ---------------------------------------------------------------------------------------------
// The last-Allow RECALL:
// every read/exec grant records when the owner said yes and for how long, in its own file beside the TTL
// grants, so a re-ask can say "You allowed this session N min ago for 1 h — it ran out." A browser grant
// is the DOOR's record and is never recalled. Entries older than 24 h are ignored and pruned.
// ---------------------------------------------------------------------------------------------

test('a read/exec grant is recalled per (machine, session, tier) with its own ttl; a browser grant is not', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 3600 });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: WORKER, tier: 'exec', ttlSec: 28800 });
  await access.grantGrants({ machineId: MACHINE, callerSessionId: OTHER, tier: 'browser', ttlSec: 600 });

  assert.deepEqual(access.lastAllowedFor(MACHINE, SESSION, 'read'), { at: clock, ttlSec: 3600, always: false });
  assert.deepEqual(access.lastAllowedFor(MACHINE, WORKER, 'exec'), { at: clock, ttlSec: 28800, always: false });
  assert.equal(access.lastAllowedFor(MACHINE, OTHER, 'browser'), null, 'a browser grant is the door row, never a recall');
  assert.equal(access.lastAllowedFor(MACHINE, SESSION, 'exec'), null, 'the recall is per tier, not per session');
  assert.equal(access.lastAllowedFor('another-machine', SESSION, 'read'), null);
});

test('the recall file is {v:1, rows}, mode 0600, atomic — and a restart keeps the recall (a durable one too)', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 3600 });
  await access._lastAllowed.settled();

  const file = path.join(tmpRoot, access.LAST_ALLOWED_FILE);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    v: 1,
    rows: [{ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', at: clock, ttlSec: 3600, always: false }],
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the recall file is owner-only');
  assert.deepEqual(fs.readdirSync(tmpRoot).filter((name) => name.includes('.tmp-')), [], 'no tmp file is left behind');

  await restart();
  assert.deepEqual(access.lastAllowedFor(MACHINE, SESSION, 'read'), { at: clock, ttlSec: 3600, always: false },
    'the recall survives a hub CTM restart');

  // A DURABLE Allow is recalled too — with no TTL, which is what a card renders as "… min ago — it ran out."
  await access.grantGrants({ machineId: MACHINE, callerSessionId: WORKER, tier: 'exec', always: true });
  await access._lastAllowed.settled();
  assert.deepEqual(access.lastAllowedFor(MACHINE, WORKER, 'exec'), { at: clock, ttlSec: null, always: true });
  await restart();
  assert.deepEqual(access.lastAllowedFor(MACHINE, WORKER, 'exec'), { at: clock, ttlSec: null, always: true },
    'a durable recall restores as a durable one (it is read, never re-authorising)');
});

test('a recall older than 24 h is ignored, pruned on read, and never restored', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 3600 });
  await access._lastAllowed.settled();
  const grantedAt = clock;
  assert.deepEqual(access.lastAllowedFor(MACHINE, SESSION, 'read'), { at: grantedAt, ttlSec: 3600, always: false });

  // 24 h later the memory is past the window: not recalled…
  clock = grantedAt + 24 * 60 * 60 * 1000;
  assert.equal(access.lastAllowedFor(MACHINE, SESSION, 'read'), null, 'a 24 h-old recall is not recalled');
  // …and a restart does not read it back either: the window is applied at hydrate, not only in memory.
  clock += 1;
  await restart();
  assert.equal(access.lastAllowedFor(MACHINE, SESSION, 'read'), null, 'the window holds across a restart too');
});
