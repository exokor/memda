'use strict';

// HTTP-level tests for GET /api/session/:id/scrollback -- the read API in front of
// lib/scrollback-archive-store.js / lib/scrollback-archive-capture.js.
//
// This spawns a REAL dev server process (never the primary, never ports 3456/3457) and seeds
// archive shard files directly on disk with lib/scrollback-archive-store.js's own writer --
// the same store the HTTP route's read-pool op (workers/read-pool-worker.js's
// 'readScrollbackArchive') reads back with. That gives HTTP-layer coverage of gaps/clamp/missing-
// archive behavior without needing a live PTY session or the capture hook.
//
// Heavy (spawns a real server, writes/gzips real shard files); the runner's spawns-server
// classification bounds how many such files run at once.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startServer } = require('../tests/helpers/server-fixture');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { testFetch } = require('../../../tools/test-http');

let DATA_DIR;
let ARCHIVE_DIR;
let BASE_URL;
let server;

function uuid() { return crypto.randomUUID(); }

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scrollback-http-'));
  ARCHIVE_DIR = path.join(DATA_DIR, 'scrollback-archive');
  // Boots via the shared server-fixture on the port the
  // scheduler leased for this file (H-3: never Math.random() a port).
  server = await startServer({
    dataDir: DATA_DIR,
    env: {
      // Finer histogram resolution than the 20ms default so the lag measurement is not
      // itself dominated by the sampling interval.
      CTM_EVENT_LOOP_DELAY_RESOLUTION_MS: '5',
    },
  });
  BASE_URL = server.url;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

// `t` must track the store's own `now()` clock, not a fixed/epoch value: the row's bucket AND
// the retention age sweep both key off `t`/bucket-start vs `now()` -- a row stamped `t: 0`
// against a 2026 `now()` reads as 56 years stale and _enforceRetention deletes the shard again
// immediately after _sealShard seals it (maxAgeMs default 14 days), leaving nothing on disk.
function makeRow(r, t) {
  return { r, t, c: 80, a: `\x1b[32mrow ${r}\x1b[0m` };
}

// Seeds `count` rows for `sessionId`, sealed (gzipped) into one shard, using the SAME store
// module the worker reads back with -- this test process's own store instance, writing to the
// same on-disk directory the server's read-pool worker resolves via CTM_DATA_DIR. `shardMs`
// small + an explicit clock advance is the same technique tests/scrollback-archive-store.test.js
// uses to force a shard to seal deterministically instead of racing a background timer.
async function seedSealedShard(sessionId, count) {
  let clock = Date.UTC(2026, 7, 12, 10, 0, 0);
  const store = createScrollbackArchive({
    dir: ARCHIVE_DIR, now: () => clock, flushMs: 0, shardMs: 1000,
  });
  const rows = [];
  for (let i = 0; i < count; i++) rows.push(makeRow(i, clock));
  store.append(sessionId, rows);
  clock += 2000; // past the shard boundary so flush() seals it (see _sealDueShards)
  await store.flush(sessionId);
  return store;
}

async function getJson(url) {
  const res = await testFetch(url);
  const body = await res.json();
  return { status: res.status, body };
}

// The runtime
// reset merge deleted the live pool-child mirror-depth measurement
// (_getMeasuredMirrorScrollbackRows) this endpoint used to await in its Promise.all, which
// would have made the WHOLE endpoint reject (503) rather than just report a wrong number --
// this pins the actual live contract: 200, and `mirrorRows` a real, normalized number.
test('mirrorRows is a normalized number and the endpoint stays 200 with no live session', async () => {
  const sessionId = uuid(); // never a live PTY session -- sessions.get(sessionId) is undefined
  await seedSealedShard(sessionId, 10);
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=10`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(typeof body.mirrorRows, 'number');
  assert.ok(Number.isFinite(body.mirrorRows) && body.mirrorRows > 0,
    'mirrorRows must be the normalized default depth, not NaN/0/undefined, when no live session exists');
  assert.equal(body.mirrorRowsSource, 'snapshot-recorded');
});

test('returns the requested absolute range with complete/gaps surfaced', async () => {
  const sessionId = uuid();
  await seedSealedShard(sessionId, 500);
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=500`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.rows.length, 500);
  assert.equal(body.firstRow, 0);
  assert.equal(body.lastRow, 499);
  assert.equal(body.complete, true);
  assert.deepEqual(body.gaps, []);
  assert.equal(body.rows[0].r, 0);
  assert.equal(body.rows[0].a, makeRow(0).a);
  assert.equal(body.archiveBounds.firstRow, 0);
  assert.equal(body.archiveBounds.lastRow, 499);
  assert.ok(body.archiveBounds.bytes > 0);
});

test('metadataOnly=1 probes archive bounds without loading row zero', async () => {
  const sessionId = uuid();
  await seedSealedShard(sessionId, 500);
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?metadataOnly=1&fromRow=0&count=500`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.metadataOnly, true);
  assert.deepEqual(body.rows, []);
  assert.equal(body.archiveBounds.firstRow, 0);
  assert.equal(body.archiveBounds.lastRow, 499);
  assert.equal(body.bytesRead, 0);
});

test('count above the cap clamps to ARCHIVE_READ_MAX_ROWS, no error', async () => {
  const sessionId = uuid();
  // Seed MORE rows than the cap so a clamp is the only thing that can explain getting back
  // exactly 2000, not "that's all there was".
  await seedSealedShard(sessionId, 2500);
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=999999`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.maxRows, 2000);
  assert.equal(body.count, 2000);
  assert.equal(body.requestedCount, 999999);
  assert.equal(body.rows.length, 2000);
  assert.equal(body.lastRow, 1999);
  assert.equal(body.complete, true); // the clamped range itself has no hole
});

test('a sealed gzipped shard returns all 2000 rows in order', async () => {
  const sessionId = uuid();
  await seedSealedShard(sessionId, 2000);
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=2000`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.complete, true);
  assert.deepEqual(body.rows.map(row => row.r), Array.from({ length: 2000 }, (_, i) => i));
  assert.deepEqual(body.rows.map(row => row.a), Array.from({ length: 2000 }, (_, i) => makeRow(i).a));
});

test('a session with no archive returns 200, empty rows, zero bounds', async () => {
  const sessionId = uuid(); // never seeded
  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=100`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.deepEqual(body.rows, []);
  assert.equal(body.firstRow, null);
  assert.equal(body.lastRow, null);
  assert.equal(body.complete, true);
  assert.deepEqual(body.gaps, []);
  assert.equal(body.archiveBounds.firstRow, null);
  assert.equal(body.archiveBounds.lastRow, null);
  assert.equal(body.archiveBounds.bytes, 0);
});

test('a deleted middle shard makes a spanning read report complete:false with the exact gap', async () => {
  const sessionId = uuid();
  let clock = Date.UTC(2026, 7, 12, 10, 0, 0);
  const store = createScrollbackArchive({
    dir: ARCHIVE_DIR, now: () => clock, flushMs: 0, shardMs: 1000,
  });
  // Shard A: rows 0..999 (bucket 0)
  store.append(sessionId, Array.from({ length: 1000 }, (_v, i) => makeRow(i, clock)));
  clock += 1000;
  // Shard B: rows 1000..1999 (bucket 1) -- this is the one we delete after sealing.
  store.append(sessionId, Array.from({ length: 1000 }, (_v, i) => makeRow(1000 + i, clock)));
  clock += 2000; // past both boundaries
  await store.flush(sessionId); // seals both due shards + writes index.json

  // Find shard B's sealed .gz file and delete it -- the index still references it (same
  // "index says the shard exists, disk disagrees" scenario scrollback-archive-store.js's own
  // read() contract documents: report a gap, never silently drop rows).
  const sdir = path.join(ARCHIVE_DIR, sessionId);
  const files = fs.readdirSync(sdir).filter((f) => f.endsWith('.rows.jsonl.gz')).sort();
  assert.equal(files.length, 2, `expected 2 sealed shards, found: ${files.join(', ')}`);
  fs.unlinkSync(path.join(sdir, files[1])); // the later-bucket shard covers rows 1000..1999

  const { status, body } = await getJson(
    `${BASE_URL}/api/session/${sessionId}/scrollback?fromRow=0&count=2000`,
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.complete, false);
  assert.deepEqual(body.gaps, [{ from: 1000, to: 1999 }]);
  assert.equal(body.rows.length, 1000);
  assert.equal(body.rows[0].r, 0);
  assert.equal(body.rows[body.rows.length - 1].r, 999);
});

test('rejects a bad/unknown session id the same way the sibling session routes do', async () => {
  const { status, body } = await getJson(`${BASE_URL}/api/session/not-a-uuid/scrollback?fromRow=0&count=10`);
  assert.equal(status, 400);
  assert.equal(body.error, 'Invalid session id');
});

// GET /api/session/:id/painted-rows against the real server. There is no live
// alternate-screen session in this fixture, so 200 (a real recorder) and 503 (a silent host) are proved with a stubbed
// host in tests/headless-missing-reply.test.js; here: the route exists, validates, and answers a session the host does
// not know with 404 through the real router -> headless worker -> 'painted-read' op path.
test('painted-rows answers 400 for bad input and 404 no-session for a session the host does not know', async () => {
  const sessionId = uuid();
  const url = (query) => `${BASE_URL}/api/session/${sessionId}/painted-rows?${query}`;
  for (const query of ['', 'epoch=1&from=0', 'epoch=1&from=0&count=abc', 'epoch=1&from=1.5&count=5', 'epoch=-1&from=0&count=5']) {
    const { status, body } = await getJson(url(query));
    assert.deepEqual([query, status, body], [query, 400, { ok: false, reason: 'bad-request' }]);
  }
  const badId = await getJson(`${BASE_URL}/api/session/not-a-uuid/painted-rows?epoch=1&from=0&count=5`);
  assert.deepEqual([badId.status, badId.body], [400, { ok: false, reason: 'bad-request' }]);
  const res = await testFetch(url('epoch=1&from=0&count=5'));
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { ok: false, reason: 'no-session' });
});
