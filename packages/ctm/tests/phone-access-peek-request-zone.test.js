'use strict';

// `lib/phone-access.js#_peekPairingRows` read `ctm_pairing_requests` with `db.prepare(...).all()` on
// the MAIN-THREAD handle — and `phone_access.pending` is answered inside the `POST /api/hub-bridge/peer`
// REQUEST zone, where lib/main-db-census.js refuses that op (`CTM_MAIN_DB_REQUEST_FORBIDDEN`). The peek
// therefore answered "nothing pending" on every peer call and logged
// `[phone-access] pairing peek failed: Main DB all is forbidden in request zone` — the live symptom
// this file pins.
//
// The peek now goes through the store's REQUEST-PATH reader, `store.readPairingRequestsForRequestPath`,
// i.e. the DECLARED read-pool op `readMobileAuthStore` (lib/read-pool-op-registry.js) — the same op the
// server's own `runCtm._readMobileAuthStore` reads this store through — with an in-process fallback
// only when no pool was ever started (the lib/api/session-asks.js#productionOwnerEvidence split).
//
//   `phone_access.pending` run inside a request zone returns the stored pending row (seeded here)
//   and logs NO `pairing peek failed`.
//
// The test arms the REAL guard (lib/main-db-census.js `maybeInstrument` + `runInRequestZone`), exactly
// as tests/native-subagent-runtime.test.js does, so it fails on the unfixed code in BOTH the default
// 'throw' mode (the in-zone read throws) and an 'observe' mode (the violation is counted).

// @test-inputs: ../lib/phone-access.js ../lib/mobile-auth-store.js ../lib/main-db-census.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const phoneAccess = require('../lib/phone-access');
const store = require('../lib/mobile-auth-store');
const mainDbCensus = require('../lib/main-db-census');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { withClonedDb } = require('./helpers/temp-db');
// The db entry is already loaded by ./helpers/temp-db (above), so S is fully wired
// (S.isMainThread, S._mainDbCensus, S.loadSqliteDriver/installSqliteWriteLock).
const S = require('../db/state');
const writeLock = require('../db/parts/03-write-lock');

// The store the clone opens first — tests/helpers/temp-db.js `cloneDb`'s default name.
const CLONE_DB_NAME = 'task-manager.db';
let Database = null;

const SELF = Object.freeze({ instanceId: 'ctm-hub-a', displayName: 'Hub' });
const ZONE = Object.freeze({ method: 'POST', pathname: '/api/hub-bridge/peer' });
const NOW = 1_760_000_000_000;

// Set in before(), restored in after() — never at module top level.
let _prevTripwire;
test.before(() => {
  _prevTripwire = process.env.CTM_MAIN_DB_TRIPWIRE;
  process.env.CTM_MAIN_DB_TRIPWIRE = '1';
  Database = loadSqliteDriver({ source: 'phone-access-peek-request-zone-test' });
  // Arming is lazy (the first maybeInstrument call). Arm deterministically here so a
  // domain-handle test that opens an OFF-MAIN handle — which by design never calls maybeInstrument —
  // still sees the census armed, independent of which test ran first. A throwaway handle is
  // enough; its Proxy is discarded.
  mainDbCensus.maybeInstrument({ name: 'domain-handle-arm-probe' });
});
test.after(() => {
  if (_prevTripwire === undefined) delete process.env.CTM_MAIN_DB_TRIPWIRE;
  else process.env.CTM_MAIN_DB_TRIPWIRE = _prevTripwire;
});

/** One request in the store — the same call lib/mobile-auth-api.js makes. */
function seedRequest(db) {
  return store.createPairingRequest(db, {
    origin: 'https://phone.example.sh',
    label: 'Phone',
    scopes: ['read', 'respond'],
  });
}

/**
 * The read pool's own worker connection, stood in for IN PROCESS:
 * workers/read-pool-worker/parts/04-run-op.js:339-345 runs exactly
 * `authStore.readMobileAuthStore(_readonlyDb(payload.dbPath), payload.method, payload.args)` — a
 * SEPARATE read-only handle, out of the request zone. The double records the op frame so the test can
 * pin WHICH op and payload the peek dispatches.
 */
function poolDouble(dbPath, reads) {
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  return {
    reader,
    offthreadRead: async ({ op, payload }) => {
      reads.push({ op, payload });
      return { value: store.readMobileAuthStore(reader, payload.method, payload.args) };
    },
  };
}

/** The DB file the clone just opened (tests/helpers/temp-db.js cloneDb's own name). */
function cloneDbPath(dir) {
  return path.join(dir, CLONE_DB_NAME);
}

test('phone_access.pending inside a request zone returns the seeded row and logs no peek failure', async () => {
  await withClonedDb(async (db, dir) => {
    const created = seedRequest(db);
    const dbPath = cloneDbPath(dir);
    const instrumented = mainDbCensus.maybeInstrument(db);

    const reads = [];
    const pool = poolDouble(dbPath, reads);
    const warns = [];
    const deps = {
      store,
      dbModule: { getDb: () => instrumented, getDbPath: () => dbPath },
      selfIdentity: () => ({ instanceId: SELF.instanceId, name: SELF.displayName }),
      offthreadRead: pool.offthreadRead,
      now: () => NOW,
      logger: { warn: (line) => warns.push(String(line)) },
    };

    const before = mainDbCensus.getRequestGuard().violations;
    let result;
    try {
      result = await mainDbCensus.runInRequestZone(ZONE, () => phoneAccess.pendingOp({}, deps));
    } finally {
      pool.reader.close();
    }

    assert.equal(result.ok, true, 'the op resolves');
    assert.equal(result.pending.length, 1, 'the machine’s own pending row came back THROUGH the request zone');
    assert.equal(result.pending[0].requestId, created.request.id);
    assert.equal(result.pending[0].code, created.request.code);
    assert.equal(result.pending[0].instanceId, SELF.instanceId);
    assert.equal(result.pending[0].isAnchor, false, 'the holder does not decide where the phone enters');

    assert.equal(reads.length, 1, 'the peek left the request thread exactly once');
    assert.equal(reads[0].op, 'readMobileAuthStore', 'through the DECLARED read-pool op');
    assert.equal(reads[0].payload.method, 'listPairingRequests');
    assert.deepEqual(reads[0].payload.args, [{ limit: 100, includeResolved: true, skipCleanup: true }],
      'a pure read: resolved rows included, no expired-row sweep on a request path');

    assert.deepEqual(warns, [], 'and nothing logged `pairing peek failed`');
    assert.equal(mainDbCensus.getRequestGuard().violations, before,
      'no main-DB op ran inside the request zone (holds in throw AND observe modes)');
  });
});

test('a decided row is still visible to the peek (resolved rows are included)', async () => {
  await withClonedDb(async (db, dir) => {
    const created = seedRequest(db);
    store.approvePairingRequest(db, created.request.id, { decisionBy: 'test' });
    const dbPath = cloneDbPath(dir);
    const reads = [];
    const pool = poolDouble(dbPath, reads);
    const deps = {
      store,
      dbModule: { getDb: () => mainDbCensus.maybeInstrument(db), getDbPath: () => dbPath },
      selfIdentity: () => ({ instanceId: SELF.instanceId, name: SELF.displayName }),
      offthreadRead: pool.offthreadRead,
      now: () => NOW,
    };
    try {
      const byId = await mainDbCensus.runInRequestZone(ZONE,
        () => phoneAccess.decideLocal({ requestId: created.request.id, decision: 'approve' }, deps));
      assert.deepEqual(byId, { ok: false, code: 'already_decided' },
        'the by-id peek found the RESOLVED row — a queue that hid it would answer request_unknown');
    } finally {
      pool.reader.close();
    }
  });
});

test('the pre-fix read path really is refused inside the request zone (the guard this fix routes around)', async (t) => {
  const mode = mainDbCensus.getRequestGuard().mode;
  if (mode === 'off') {
    t.skip('the main-DB request guard is off in this environment');
    return;
  }
  await withClonedDb(async (db) => {
    seedRequest(db);
    const instrumented = mainDbCensus.maybeInstrument(db);
    const before = mainDbCensus.getRequestGuard().violations;
    const direct = () => store.listPairingRequests(instrumented, { limit: 10, includeResolved: true });

    if (mode === 'throw') {
      await mainDbCensus.runInRequestZone(ZONE, async () => {
        assert.throws(direct, (error) => {
          assert.equal(error.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN', 'the bare in-zone read is refused');
          return true;
        });
      });
    } else {
      await mainDbCensus.runInRequestZone(ZONE, async () => { direct(); });
      assert.ok(mainDbCensus.getRequestGuard().violations > before,
        `mode=${mode}: the bare in-zone read is recorded as a violation`);
    }
  });
});

test('a store fault still answers an empty queue and warns once per minute, never throws', async () => {
  await withClonedDb(async (db, dir) => {
    seedRequest(db);
    const dbPath = cloneDbPath(dir);
    const warns = [];
    const faults = [
      Object.assign(new Error('read pool exploded'), { code: 'CTM_READ_POOL_TIMEOUT' }),
      Object.assign(new Error('read pool exploded'), { code: 'CTM_READ_POOL_TIMEOUT' }),
    ];
    const clock = { t: NOW };
    const deps = {
      store,
      dbModule: { getDb: () => db, getDbPath: () => dbPath },
      selfIdentity: () => ({ instanceId: SELF.instanceId, name: SELF.displayName }),
      offthreadRead: async () => { throw faults.shift(); },
      now: () => clock.t,
      logger: { warn: (line) => warns.push(String(line)) },
    };

    const first = await phoneAccess.pendingOnSelf(deps);
    assert.deepEqual(first, [], 'a fault answers "nothing pending", never a throw');
    assert.equal(warns.length, 1, 'and names it');
    assert.match(warns[0], /pairing peek failed: read pool exploded/);

    clock.t += 5_000;
    await phoneAccess.pendingOnSelf(deps);
    assert.equal(warns.length, 1, 'a second fault inside the same minute is silent');

    clock.t += 60_000;
    await phoneAccess.pendingOnSelf(deps);
    assert.equal(warns.length, 2, 'a minute later it warns again');
  });
});

test('with no pool reachable the peek falls back to the caller’s own handle (and still reads)', async () => {
  await withClonedDb(async (db, dir) => {
    const created = seedRequest(db);
    const inactive = Object.assign(new Error('CTM read pool is not active'), { code: 'CTM_READ_POOL_INACTIVE' });
    const deps = {
      store,
      dbModule: { getDb: () => db, getDbPath: () => cloneDbPath(dir) },
      selfIdentity: () => ({ instanceId: SELF.instanceId, name: SELF.displayName }),
      offthreadRead: async () => { throw inactive; },
      now: () => NOW,
    };
    // No request zone here: this is the standalone-process/unit-fixture case the fallback exists for.
    const rows = await phoneAccess.pendingOnSelf(deps);
    assert.equal(rows.length, 1, 'the fallback reads the caller’s handle');
    assert.equal(rows[0].requestId, created.request.id);
  });
});

/* ------------------------------------------------------------------------------------------------
 * The main-thread DB census and the domain-sibling handle.
 *
 * `db/parts/03-write-lock.js#_openDomainHandle` is the ONE construction seam for every
 * domain-sibling handle (core.db / telemetry.db / the base-resident handle). Before the census fix it
 * returned the raw better-sqlite3 connection, so every `getDomainDb('core')` / `dbFor(<core
 * table>)` read ran uncounted — and `core.db` is the biggest off-CPU cause of primary
 * main-thread stalls (repeated sampled 100 ms pread64 waits). These tests pin the three
 * decisions that fix it:
 *   - main thread + armed census ⇒ the returned handle IS the instrumented Proxy, and a
 *     statement on it is recorded with the FILE it ran on (`db: 'core.db'`).
 *   - main thread + census NOT armed ⇒ the RAW connection is returned unchanged.
 *   - off-main (worker) ⇒ the RAW connection, even with the census armed.
 *
 * The tests use the file's own arming seam (`CTM_MAIN_DB_TRIPWIRE='1'` in `before()`), the raw
 * instance is captured by standing in for `S.loadSqliteDriver` (identity, not `instanceof` —
 * a Proxy over a better-sqlite3 Database IS `instanceof` the class, so only identity
 * distinguishes the two), and the off-main path is exercised through the `S.isMainThread` seam
 * (`03-write-lock.js` reads it at call time). No Worker is spawned: the seam is the exact
 * predicate the code branches on.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Open a domain handle, capturing the raw better-sqlite3 instance the driver constructs, and
 * optionally forcing the thread predicate. Returns `{ handle, raw }`; `handle === raw` iff the
 * connection was returned unwrapped.
 */
function openCapturingRaw(domain, dbPath, { isMainThread = true } = {}) {
  const savedLoader = S.loadSqliteDriver;
  const savedIsMainThread = S.isMainThread;
  let raw = null;
  S.loadSqliteDriver = (options) => {
    const Raw = savedLoader.call(S, options);
    return function CapturedDatabase(...args) { raw = new Raw(...args); return raw; };
  };
  S.isMainThread = isMainThread;
  try {
    return { handle: writeLock._openDomainHandle(domain, dbPath), raw };
  } finally {
    S.loadSqliteDriver = savedLoader;
    S.isMainThread = savedIsMainThread;
  }
}

function domainHandleTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-handle-'));
}

test('a main-thread domain-sibling statement is recorded with db=core.db', () => {
  assert.equal(S.isMainThread, true, 'this test process runs on the main thread');
  const dir = domainHandleTempDir();
  const dbPath = path.join(dir, 'core.db');
  const { handle, raw } = openCapturingRaw('core', dbPath);
  try {
    assert.ok(mainDbCensus.isEnabled(), 'the census/tripwire is armed (before() sets CTM_MAIN_DB_TRIPWIRE=1)');
    assert.notEqual(handle, raw, 'armed census ⇒ _openDomainHandle returns the instrumented Proxy, not the raw connection');

    const probe = 'SELECT 1 AS domain_core_probe';
    handle.prepare(probe).get();

    const row = mainDbCensus.getRecentOps({ limit: 64 }).find((r) => /domain_core_probe/.test(String(r.sql)));
    assert.ok(row, 'the statement run on the core.db handle was recorded');
    assert.equal(row.db, 'core.db', 'the census row names the file the statement ran on');

    const top = mainDbCensus.getTripwireTop({ limit: 256 }).top.find((r) => /domain_core_probe/.test(String(r.sql)));
    assert.ok(top, 'the statement is also in the ranked tripwire top');
    assert.equal(top.db, 'core.db');
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A box incident: once the census wrapped core.db, the throw-mode request-zone guard refused every
// program route's core.db read (lane report, grant check, board). The domain wrap is census-only.
test('a main-thread domain-sibling read inside a request zone is recorded and never refused', async () => {
  const dir = domainHandleTempDir();
  const { handle, raw } = openCapturingRaw('core', path.join(dir, 'core.db'));
  try {
    assert.notEqual(handle, raw, 'armed census ⇒ the instrumented Proxy');
    const row = await mainDbCensus.runInRequestZone(
      { method: 'POST', pathname: '/api/programs/lanes/report' },
      () => handle.prepare('SELECT 1 AS domain_zone_probe').get(),
    );
    assert.equal(row.domain_zone_probe, 1, 'the in-zone core.db read answers instead of throwing');
    const rec = mainDbCensus.getRecentOps({ limit: 64 }).find((r) => /domain_zone_probe/.test(String(r.sql)));
    assert.ok(rec && rec.db === 'core.db', 'the read is still counted by the census');
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with the census not armed, _openDomainHandle returns the raw handle', () => {
  const censusPath = require.resolve('../lib/main-db-census');
  const savedCensus = S._mainDbCensus;
  const cachedModule = require.cache[censusPath];
  const savedEnv = {
    tripwire: process.env.CTM_MAIN_DB_TRIPWIRE,
    devPort: process.env.DEV_CTM_PORT,
    census: process.env.CTM_DB_CENSUS,
  };
  const dir = domainHandleTempDir();
  const dbPath = path.join(dir, 'core.db');
  try {
    // A FRESH census module instance, never armed: the singleton armed by before() is sticky
    // (nothing un-arms it), so this is the only honest "not armed" on the main thread.
    process.env.CTM_MAIN_DB_TRIPWIRE = '0';
    delete process.env.DEV_CTM_PORT;
    delete process.env.CTM_DB_CENSUS;
    delete require.cache[censusPath];
    const freshCensus = require('../lib/main-db-census');
    S._mainDbCensus = freshCensus;
    assert.equal(freshCensus.isEnabled(), false, 'the fresh census instance starts unarmed');

    const { handle, raw } = openCapturingRaw('core', dbPath);
    try {
      assert.equal(handle, raw, 'unarmed census ⇒ the raw connection is returned unchanged');
      assert.ok(handle instanceof loadSqliteDriver({ source: 'domain-handle-raw-check' }),
        'the raw return is still a real better-sqlite3 handle');
      assert.equal(handle.prepare, handle.prepare, 'a raw handle has a stable .prepare identity (no Proxy)');
    } finally {
      raw.close();
    }
  } finally {
    S._mainDbCensus = savedCensus;
    if (cachedModule) require.cache[censusPath] = cachedModule;
    else delete require.cache[censusPath];
    if (savedEnv.tripwire === undefined) delete process.env.CTM_MAIN_DB_TRIPWIRE;
    else process.env.CTM_MAIN_DB_TRIPWIRE = savedEnv.tripwire;
    if (savedEnv.devPort === undefined) delete process.env.DEV_CTM_PORT;
    else process.env.DEV_CTM_PORT = savedEnv.devPort;
    if (savedEnv.census === undefined) delete process.env.CTM_DB_CENSUS;
    else process.env.CTM_DB_CENSUS = savedEnv.census;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a domain handle opened off the main thread is never wrapped', () => {
  assert.ok(mainDbCensus.isEnabled(), 'the census is armed on the main thread');
  const dir = domainHandleTempDir();
  const dbPath = path.join(dir, 'core.db');
  const { handle, raw } = openCapturingRaw('core', dbPath, { isMainThread: false });
  try {
    assert.equal(handle, raw, 'off-main ⇒ the raw connection, even with the census armed');
    const before = mainDbCensus.getRecentOps({ limit: 64 }).length;
    handle.prepare('SELECT 1 AS domain_worker_probe').get();
    const after = mainDbCensus.getRecentOps({ limit: 64 });
    assert.equal(after.filter((r) => /domain_worker_probe/.test(String(r.sql))).length, 0,
      'the off-main statement never reaches the main-thread census');
    assert.equal(after.length >= before, true, 'the main-thread ring is untouched by the off-main handle');
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.afterEach(() => {
  phoneAccess._resetForTests();
});
