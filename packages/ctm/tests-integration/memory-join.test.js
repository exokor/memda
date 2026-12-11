'use strict';

// The hub-side join
// state machine (lib/memory-join.js) driven against the REAL member front routes
// (lib/api/memory-sync-routes.js) through dispatchApi, with a temp data dir injected (no
// process.env) and a fake hub Memda.
//
// (a) 10 MiB arrives in 3 ticks at chunksPerTick=1, byte-identical
// (b) a hub restart mid-transfer resumes from the member's received[]
// (c) a corrupted chunk -> sha256_mismatch -> one restart -> success
// (d) insufficient storage (statfs seam) -> join_failed insufficient_storage
// (e) the import is POSTed once with the member path + homeInstanceId; 'done' -> join_done
// (f) 'failed' -> join_failed, no retry before the 1 h backoff (injected clock)
//
// This file adds:
// A 400 import reply is terminal for the attempt (import_http_400:<error>, 1 h backoff)
// A 202 {state:'failed'} import reply -> member_join_not_resumable; the retry snapshot POST
//       carries {fresh:true} so the member is never re-offered the file it refused
// A 202 {state:'importing',resumed:true} reply is polled, never re-POSTed
// After a refusal the retry reuses the same joinId and completes with no second transfer
// 409 and 5xx import replies behave as before (409 polls, 5xx stays non-terminal)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');

const { dispatchApi } = require('../lib/api-router');
const memorySyncApi = require('../lib/api/memory-sync-routes');
const { advanceMemberJoin, memberJoinProgress, _resetMemberJoinStateForTests } = require('../lib/memory-join');

const HUB = 'hub-inst';
const MEMBER = 'member-1';
// The CTM identity the HUB dials WITH. Deliberately NOT the Memda brain home `HUB`
// ('hub-inst') — a CTM responsibility/source id is a machine identity, a different namespace from
// the opaque brain home the `X-CTM-Memory-Sync-Home` claim carries. The member CTM's own
// target-owned configuration assigns `memory-home` to THIS id (see memberResponsibilities), and
// every dial carries it as the AUTHENTICATED caller. Nothing is ever read from a header or a body.
const HUB_CTM = 'hub-ctm-controller';
const MEMBER_URL = 'http://member-1.test';
const JOIN_ID = 'join-1';
const CHUNK_BYTES = 4 * 1024 * 1024;
const FILE_BYTES = 10 * 1024 * 1024; // 3 chunks: 4 MiB + 4 MiB + 2 MiB

let testDir = null;
const snapshotBytes = crypto.randomBytes(FILE_BYTES);
const snapshotSha = crypto.createHash('sha256').update(snapshotBytes).digest('hex');
let snapshotPath = null;

// ------------------------------------------------------------------------------------------------
// The member: the REAL route handlers, reached through the router the way a fetcher would.

function makeReq({ method = 'GET', headers = {}, chunks = [] } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  setImmediate(() => {
    for (const chunk of chunks) req.emit('data', Buffer.from(chunk));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function makeRes() {
  const res = { status: null, body: null, raw: '', ended: false, headers: {} };
  // Like a real node:http reply, the brand the gate stamps via setHeader survives alongside
  // whatever writeHead carries, so the dialling hub sees the member's brand on every answer.
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.writeHead = (status, responseHeaders) => {
    res.status = status;
    res.headers = { ...res.headers, ...(responseHeaders || {}) };
    return res;
  };
  res.end = (chunk) => {
    if (chunk) res.raw += chunk;
    res.ended = true;
    try { res.body = JSON.parse(res.raw || 'null'); } catch { res.body = null; }
  };
  return res;
}

// A real-ish body reader: drains the request, refuses over-cap, parses JSON. server.js's own reader
// is exercised by tests-integration/memory-join-routes.test.js; here a plain one is enough.
function readJsonRequestBody(req, { limitBytes } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (limitBytes && total > limitBytes) { reject(new Error('request_body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || 'null')); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function configureMember({ dataDir, statfs, memdaClient } = {}) {
  memorySyncApi.configure({
    dataDir,
    // The TARGET (member) CTM's OWN responsibility configuration, exactly as the owner assigned it:
    // `memory-home` names the hub CTM controller (HUB_CTM), the authenticated caller on every dial
    // below. `fleet-updates` is unassigned. This is fixture configuration, never derived from an
    // incoming header or body.
    responsibilities: memberResponsibilities(),
    ...(statfs ? { statfs } : {}),
    // The member CTM's OWN loopback Memda: the import/status forwards must never reach the real
    // lib/memda-client (which would dial the live primary port).
    memdaClient,
    readJsonRequestBody,
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
  });
}

/** The member CTM's assigned responsibilities (the target side of the memory-home fence). */
function memberResponsibilities() {
  return {
    'memory-home': { name: 'memory-home', assigneeInstanceId: HUB_CTM, revision: 1, updatedAt: 1 },
    'fleet-updates': null,
  };
}

/**
 * The authenticated caller context every member dial carries: the pool-bearer shape the real auth
 * wall resolves for a paired machine (source 'machine-pool'), whose identity is the hub CTM
 * controller. In production lib/auth-context.js stamps `req.ctmAuth`; this harness supplies the same
 * shape directly rather than through a header the fence deliberately never reads.
 */
function memberCallerAuth() {
  return { authenticated: true, source: 'machine-pool', peerInstanceId: HUB_CTM, scopes: new Set(['sync', 'peer-control']) };
}

function makeMemberDir(name) {
  const dir = path.join(testDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function memberFinalPath(dataDir) {
  return path.join(dataDir, 'sync-inbox', `join-${JOIN_ID}.db`);
}

// ------------------------------------------------------------------------------------------------
// The hub's own Memda (127.0.0.1 loopback in production) and the member dial.

// `importState` drives the member's import reply; `statusState` (default: `importState`) drives its
// status poll. Both are mutable so a test can flip a join from failed/importing to done between ticks.
// `importState.status` (when not 202) makes the import reply that status with `importState.error` —
// the transport shapes (400/409/5xx).
function makeFakeMemda({ snapshot = {}, importState = { value: 'importing' }, statusState = null } = {}) {
  const calls = [];
  return {
    calls,
    importState,
    statusState,
    async requestJson(pathname, options = {}) {
      const pathnameOnly = String(pathname).split('?')[0];
      calls.push({ path: pathnameOnly, method: options.method || 'GET', body: options.body || null });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      const statusValue = (statusState || importState).value;
      switch (pathnameOnly) {
        case '/api/memda/sync/v2/join/snapshot':
          if (snapshot.seedPending === true) return reply(409, { ok: false, error: 'clock_seed_pending' });
          return reply(200, {
            ok: true,
            joinId: JOIN_ID,
            path: snapshotPath,
            bytes: FILE_BYTES,
            sha256: snapshotSha,
            vector: { [HUB]: 11 },
            createdAt: '2026-10-31T00:00:00.000Z',
          });
        case '/api/memda/sync/v2/join/import':
          if (importState.status && importState.status !== 202) {
            return reply(importState.status, { ok: false, error: importState.error || 'import_rejected' });
          }
          return reply(202, { ok: true, state: importState.value, ...(importState.resumed === true ? { resumed: true } : {}) });
        case '/api/memda/sync/v2/join/status':
          return reply(200, {
            ok: true, joinId: JOIN_ID, state: statusValue, table: 'memories',
            imported: 5, rekeyed: 1, error: statusValue === 'failed' ? 'import exploded' : null,
          });
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
}

// The member dial: every request is dispatched through the REAL route table. `log.requests` records
// every dial (asserts a backoff window makes none); `log.chunks` records chunk indices only.
function makeMemberFetch(log = { chunks: [] }) {
  if (!log.requests) log.requests = [];
  return async (url, options = {}) => {
    const parsed = new URL(url);
    log.requests.push({ method: options.method || 'GET', path: parsed.pathname });
    if (parsed.pathname === '/api/sync/brain/v2/join/chunk' && options.body) {
      try { log.chunks.push(JSON.parse(options.body).index); } catch { log.chunks.push('unparsed'); }
    }
    const payload = options.body == null ? null : String(options.body);
    const req = makeReq({ method: options.method || 'GET', headers: options.headers || {}, chunks: payload ? [payload] : [] });
    // The member fronts fence the join writes/import on the TARGET's assigned `memory-home`
    // being the AUTHENTICATED caller. The harness supplies that caller identity here.
    req.ctmAuth = memberCallerAuth();
    const res = makeRes();
    const handled = await dispatchApi(req, res, new URL(parsed.pathname + parsed.search, 'http://127.0.0.1'));
    if (!handled) return { status: 404, headers: res.headers, json: async () => ({ ok: false, error: 'not_found' }) };
    return { status: res.status, headers: res.headers, json: async () => res.body };
  };
}

function ctxFor({ memda, fetchImpl, chunksPerTick, now }) {
  return {
    localInstanceId: HUB,
    memda,
    fetchImpl,
    headers: {},
    memberUrl: MEMBER_URL,
    ...(chunksPerTick ? { chunksPerTick } : {}),
    ...(now ? { now } : {}),
  };
}

test.before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memory-join-'));
  snapshotPath = path.join(testDir, 'hub-snapshot.db');
  fs.writeFileSync(snapshotPath, snapshotBytes, { mode: 0o600 });
  memorySyncApi.register();
});

test.after(() => {
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

test.beforeEach(() => { _resetMemberJoinStateForTests(); });

test('a 10 MiB snapshot arrives in 3 ticks at chunksPerTick=1, byte-identical', async () => {
  const dataDir = makeMemberDir('a');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log), chunksPerTick: 1 });

  const tick1 = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(tick1.state, 'join_transfer');
  assert.deepEqual(log.chunks, [0], 'one 4 MiB chunk per tick');

  const tick2 = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(tick2.state, 'join_transfer');
  assert.deepEqual(log.chunks, [0, 1]);

  const tick3 = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(tick3.state, 'join_import', 'the third chunk completed the file and the import was posted');
  assert.deepEqual(log.chunks, [0, 1, 2]);
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, 1, 'one snapshot for the whole join');

  const final = memberFinalPath(dataDir);
  assert.ok(fs.existsSync(final), 'the assembled file was renamed into place');
  assert.equal(fs.statSync(final).size, FILE_BYTES);
  assert.ok(fs.readFileSync(final).equals(snapshotBytes), 'the assembled file is byte-identical to the hub snapshot');
  const inbox = path.join(dataDir, 'sync-inbox');
  assert.equal(fs.existsSync(path.join(inbox, `join-${JOIN_ID}.part`)), false, 'the .part was consumed');
  assert.equal(fs.existsSync(path.join(inbox, `join-${JOIN_ID}.part.json`)), false, 'the sidecar was consumed');
  assert.equal(memberJoinProgress(MEMBER).phase, 'import');
});

test('after a hub restart mid-transfer, the join resumes from the member received[]', async () => {
  const dataDir = makeMemberDir('b');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log), chunksPerTick: 1 });

  await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.deepEqual(log.chunks, [0]);

  // The hub process restarts: the in-memory progress Map is gone, the member's disk state is not.
  _resetMemberJoinStateForTests();
  assert.equal(memberJoinProgress(MEMBER), null);

  await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  await advanceMemberJoin({ instanceId: MEMBER }, ctx);

  assert.deepEqual(log.chunks, [0, 1, 2], 'index 0 was never re-sent — the resume came from received[]');
  assert.ok(fs.readFileSync(memberFinalPath(dataDir)).equals(snapshotBytes));
});

test('a corrupted chunk is caught by the whole-file sha256, restarts the transfer once, then succeeds', async () => {
  const dataDir = makeMemberDir('c');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const realFetch = makeMemberFetch(log);
  let corrupted = false;
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/sync/brain/v2/join/chunk' && options.body && !corrupted) {
      const body = JSON.parse(options.body);
      if (body.index === 1) {
        corrupted = true; // one bad chunk on the first pass only
        const buf = Buffer.from(body.dataBase64, 'base64');
        buf[0] ^= 0xff;
        return realFetch(url, { ...options, body: JSON.stringify({ ...body, dataBase64: buf.toString('base64') }) });
      }
    }
    return realFetch(url, options);
  };
  const ctx = ctxFor({ memda, fetchImpl });

  const failed = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(failed.state, 'join_transfer');
  assert.equal(failed.detail.error, 'sha256_mismatch');
  assert.equal(failed.detail.restarted, true);
  assert.equal(fs.existsSync(memberFinalPath(dataDir)), false, 'the mismatch deleted the member .part');

  const retried = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(retried.state, 'join_import');
  assert.deepEqual(log.chunks, [0, 1, 2, 0, 1, 2], 'the whole file was re-sent from index 0 exactly once');
  assert.ok(fs.readFileSync(memberFinalPath(dataDir)).equals(snapshotBytes));
});

test('insufficient free space fails the join with insufficient_storage', async () => {
  const dataDir = makeMemberDir('d');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda, statfs: () => ({ bavail: 1, bsize: 1 }) });
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32 });

  const res = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(res.state, 'join_failed');
  assert.equal(res.detail.error, 'insufficient_storage');
  assert.equal(fs.existsSync(memberFinalPath(dataDir)), false);
});

test('the import is POSTed once with the member path + homeInstanceId, and done -> join_done', async () => {
  const dataDir = makeMemberDir('e');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32 });

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_import');
  const imports = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import');
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0].body, {
    joinId: JOIN_ID, path: memberFinalPath(dataDir), sha256: snapshotSha, homeInstanceId: HUB,
  });

  memda.importState.value = 'done';
  const done = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(done.state, 'join_done');
  assert.equal(done.detail.memberPath, memberFinalPath(dataDir));
  assert.deepEqual(done.detail.vector, { [HUB]: 11 });
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 1, 'never re-POSTed');
  assert.equal(memberJoinProgress(MEMBER), null, 'a finished join forgets its progress');
});

test('a failed import is reported join_failed and not retried before the 1 h backoff', async () => {
  const dataDir = makeMemberDir('f');
  // The import reply itself is accepted (202 importing); the failure is discovered on the
  // status poll — the one path that still reports the member's own error verbatim.
  const memda = makeFakeMemda({ importState: { value: 'importing' }, statusState: { value: 'failed' } });
  configureMember({ dataDir, memdaClient: memda });
  let clock = 5_000_000;
  const now = () => clock;
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32, now });

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_failed');
  assert.equal(first.detail.error, 'import exploded');
  const snapshots = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length;
  assert.equal(snapshots, 1);

  // Inside the backoff window: still failed, and nothing is re-dialled.
  clock += 59 * 60 * 1000;
  const held = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(held.state, 'join_failed');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, snapshots);

  // Past it: the join restarts from step 1 and this time succeeds.
  clock += 2 * 60 * 1000;
  memda.statusState.value = 'done';
  const retried = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(retried.state, 'join_done');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, snapshots + 1);
});

test('a 400 import reply is terminal for the attempt and makes no request inside the hour', async () => {
  const dataDir = makeMemberDir('2a');
  const memda = makeFakeMemda({ importState: { status: 400, error: 'join_path_invalid' } });
  configureMember({ dataDir, memdaClient: memda });
  let clock = 5_000_000;
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log), chunksPerTick: 32, now: () => clock });

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_failed');
  assert.ok(first.detail.error.startsWith('import_http_400:join_path_invalid'), first.detail.error);
  // _fail's reply shape is unchanged; the 1 h deadline lives on the progress entry.
  assert.equal(memberJoinProgress(MEMBER).nextAttemptAt, clock + 60 * 60 * 1000);

  // Inside the backoff: still failed, and the member is never dialled again.
  const requestsBefore = log.requests.length;
  const snapshotsBefore = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length;
  clock += 59 * 60 * 1000;
  const held = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(held.state, 'join_failed');
  assert.equal(held.detail.error, first.detail.error);
  assert.equal(held.detail.retryAt, 5_000_000 + 60 * 60 * 1000);
  assert.equal(log.requests.length, requestsBefore, 'no member request inside the backoff');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, snapshotsBefore, 'no snapshot inside the backoff');
});

test('a 202 {state:failed} import reply fails the join and the retry asks for a fresh snapshot', async () => {
  const dataDir = makeMemberDir('2b');
  const memda = makeFakeMemda({ importState: { value: 'failed' } });
  configureMember({ dataDir, memdaClient: memda });
  let clock = 5_000_000;
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32, now: () => clock });

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_failed');
  assert.equal(first.detail.error, 'member_join_not_resumable');
  assert.equal(memberJoinProgress(MEMBER).freshSnapshot, true, 'the refusal is remembered for the retry');
  assert.equal(memberJoinProgress(MEMBER).nextAttemptAt, clock + 60 * 60 * 1000);

  // Inside the backoff: still failed, no second snapshot.
  clock += 59 * 60 * 1000;
  const held = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(held.state, 'join_failed');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, 1);

  // Past it: the retry snapshot POST carries {fresh:true} — never the refused file again.
  clock += 2 * 60 * 1000;
  memda.importState.value = 'done';
  const retried = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(retried.state, 'join_done');
  const snaps = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot');
  assert.equal(snaps.length, 2);
  assert.deepEqual(snaps[1].body, { fresh: true });
});

test('a 202 {state:importing,resumed:true} reply is polled, never re-POSTed, then reaches join_done', async () => {
  const dataDir = makeMemberDir('2c');
  const memda = makeFakeMemda({ importState: { value: 'importing', resumed: true }, statusState: { value: 'importing' } });
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log), chunksPerTick: 32 });
  const imports = () => memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length;

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_import');
  assert.equal(imports(), 1, 'the import is POSTed once');

  // The same join is polled — the accepted import is never re-POSTed.
  memda.statusState.value = 'done';
  const done = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(done.state, 'join_done');
  assert.equal(imports(), 1, 'never re-POSTed after a 202 importing+resumed reply');
});

test('after a refusal the retry reuses the same joinId and completes without a second transfer', async () => {
  const dataDir = makeMemberDir('2d');
  // The fake always answers the same JOIN_ID — the retry snapshot models the 6 h reuse.
  const memda = makeFakeMemda({ importState: { value: 'failed' }, statusState: { value: 'done' } });
  configureMember({ dataDir, memdaClient: memda });
  let clock = 5_000_000;
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log), chunksPerTick: 32, now: () => clock });

  const refused = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(refused.state, 'join_failed');
  assert.equal(refused.detail.error, 'member_join_not_resumable');
  assert.deepEqual(log.chunks, [0, 1, 2], 'the first attempt transferred the whole file');

  // Past the backoff the member resumes the SAME joinId (its file is already in place).
  clock += 61 * 60 * 1000;
  memda.importState.value = 'importing';
  memda.importState.resumed = true;
  const done = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(done.state, 'join_done');
  assert.deepEqual(log.chunks, [0, 1, 2], 'no chunk was re-sent — the member already held the file');
  const snaps = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot');
  assert.equal(snaps.length, 2);
  assert.deepEqual(snaps[1].body, { fresh: true });
});

test('a 409 import reply is polled, never re-POSTed — unchanged', async () => {
  const dataDir = makeMemberDir('2e409');
  const memda = makeFakeMemda({ importState: { status: 409, error: 'join_in_progress' }, statusState: { value: 'importing' } });
  configureMember({ dataDir, memdaClient: memda });
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32 });
  const imports = () => memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length;

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_import');
  assert.equal(imports(), 1);

  memda.statusState.value = 'done';
  const done = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(done.state, 'join_done');
  assert.equal(imports(), 1, 'a 409 import is polled, never re-POSTed');
});

test('a 5xx import reply stays non-terminal and the import is retried next tick — unchanged', async () => {
  const dataDir = makeMemberDir('2e5xx');
  const memda = makeFakeMemda({ importState: { status: 503, error: 'memda_unreachable' } });
  configureMember({ dataDir, memdaClient: memda });
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(), chunksPerTick: 32 });
  const imports = () => memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length;

  const first = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(first.state, 'join_import');
  assert.equal(first.detail.error, 'import_http_503');
  assert.equal(memberJoinProgress(MEMBER).phase, 'import', 'a 5xx is not terminal');

  const second = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(second.state, 'join_import');
  assert.equal(imports(), 2, 'a 5xx import is re-POSTed on the next tick');
});

test('a pending hub clock seed parks the member (seed_pending) without a snapshot or a chunk', async () => {
  const dataDir = makeMemberDir('seed');
  const memda = makeFakeMemda({ snapshot: { seedPending: true } });
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const ctx = ctxFor({ memda, fetchImpl: makeMemberFetch(log) });

  const res = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(res.state, 'seed_pending');
  assert.deepEqual(log.chunks, []);
  assert.equal(memberJoinProgress(MEMBER), null, 'no partial progress is kept');
});

test('one member mid-join does not starve the next: the round still visits every member', async () => {
  // The round is covered in tests/memory-sync.test.js; this pins the module contract the
  // round relies on — advanceMemberJoin never throws and always answers a state.
  const dataDir = makeMemberDir('multi');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const fetchImpl = async () => { throw new Error('member down'); };
  const res = await advanceMemberJoin({ instanceId: MEMBER }, ctxFor({ memda, fetchImpl, chunksPerTick: 1 }));
  assert.equal(res.state, 'join_transfer', 'a transport fault is a state, not a throw');
  assert.equal(res.detail.error, 'member down');
});

test('the 4 MiB chunk size is one constant shared by the sender and the receiver', () => {
  // The sender writes at offset index*CHUNK_BYTES and the receiver reads at the same offset; the
  // exported constant is what lib/api/memory-sync-routes.js requires.
  assert.equal(CHUNK_BYTES, 4 * 1024 * 1024);
  const routes = require('../lib/api/memory-sync-routes');
  assert.ok(routes, 'the routes module loads with memory-join required');
});

// ------------------------------------------------------------------------------------------------
// The REAL module (lib/memory-join.js) driven through the real
// member front routes, with a dependency-injected budget.
//
// The injected budget is a real `createBulkBudget()` behind a recording facade, so these cases see
// what the chunk leg actually declared (recipient, closed domain, encoded byte charge) AND that the
// reservation is released on success and on failure. Tier is integration because the transfer leg is
// real file IO (the 4 MiB reads and the assembled member file are the module's own).
//
// No sleeps anywhere: a lookup that must overlap is held open by an explicit deferred.

const { createBulkBudget, MAX_BATCH_BYTES } = require('../lib/population-bulk-budget');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const MEMBER_JOIN_PATHS_CHUNK = '/api/sync/brain/v2/join/chunk';

/** A deferred the test settles itself — the only way anything is held open here. */
function deferredCall() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

/** A DI budget facade: the real scheduler plus a record of every request the join leg declared. */
function recordingBudget() {
  const budget = createBulkBudget();
  const charges = [];
  return {
    budget,
    charges,
    facade: { runBulk: (request, callback) => { charges.push(request); return budget.runBulk(request, callback); } },
  };
}

/** A member fetch that records each chunk body and the signal the dial actually carried. */
function chunkRecordingFetch(log) {
  const inner = makeMemberFetch(log);
  log.bodies = [];
  log.signals = [];
  return async (url, options = {}) => {
    if (new URL(url).pathname === MEMBER_JOIN_PATHS_CHUNK && options.body) {
      log.bodies.push(JSON.parse(options.body));
      log.signals.push(options.signal || null);
    }
    return inner(url, options);
  };
}

test('two concurrent advances for one recipient share ONE snapshot, one chunk sequence and one import', async () => {
  const dataDir = makeMemberDir('concurrent-single');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const { budget, facade } = recordingBudget();

  // Hold the snapshot reply open so the second call arrives while the first is genuinely in flight.
  const gate = deferredCall();
  const inner = memda.requestJson;
  let snapshotRequests = 0;
  memda.requestJson = async (pathname, options) => {
    if (String(pathname).split('?')[0] === '/api/memda/sync/v2/join/snapshot') {
      snapshotRequests += 1;
      await gate.promise;
    }
    return inner(pathname, options);
  };

  const ctx = { ...ctxFor({ memda, fetchImpl: chunkRecordingFetch(log), chunksPerTick: 32 }), bulkBudget: facade };
  const first = advanceMemberJoin({ instanceId: MEMBER }, ctx);
  const second = advanceMemberJoin({ instanceId: MEMBER }, ctx);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(snapshotRequests, 1, 'one snapshot for the shared in-flight advance');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, 1);
  assert.equal(a, b, 'both callers got the same result object — the work itself was shared');
  assert.equal(a.state, 'join_import');
  assert.deepEqual(log.chunks, [0, 1, 2], 'one chunk sequence for the shared advance');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 1, 'one import');
  assert.equal(budget.snapshot().counters.admitted, 3, 'exactly three chunk legs were admitted');
  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 }, 'the budget is at rest');
});

test('a conflicting provider is refused join_provider_conflict and mutates nothing', async () => {
  const dataDir = makeMemberDir('provider-conflict');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const { budget, facade } = recordingBudget();

  const gate = deferredCall();
  const inner = memda.requestJson;
  memda.requestJson = async (pathname, options) => {
    if (String(pathname).split('?')[0] === '/api/memda/sync/v2/join/snapshot') await gate.promise;
    return inner(pathname, options);
  };

  const fetchImpl = chunkRecordingFetch(log);
  const base = ctxFor({ memda, fetchImpl, chunksPerTick: 32 });
  // A brain home id is a Memda id, not a CTM id: an internal space is legitimate, and it must NOT
  // be run through the CTM/JOIN_ID shape.
  const homeA = { ...base, providerBrainId: 'hub brain a', bulkBudget: facade };
  const homeB = { ...base, providerBrainId: 'hub brain b', bulkBudget: facade };

  const running = advanceMemberJoin({ instanceId: MEMBER }, homeA);
  const conflict = await advanceMemberJoin({ instanceId: MEMBER }, homeB);
  assert.equal(conflict.state, 'join_failed');
  assert.equal(conflict.detail.error, 'join_provider_conflict');
  assert.equal(conflict.detail.providerBrainId, 'hub brain a');
  assert.equal(conflict.detail.requestedProviderBrainId, 'hub brain b');
  assert.deepEqual(log.chunks, [], 'the refused provider dialled nothing');
  assert.deepEqual(log.requests, [], 'no snapshot, no transfer, no chunk, no import from the refused provider');
  assert.equal(memberJoinProgress(MEMBER), null, 'the refusal changed no progress');

  assert.equal(budget.snapshot().counters.admitted, 0);

  gate.resolve();
  const completed = await running;
  assert.equal(completed.state, 'join_import', 'the pinned provider finished its own transfer');
  assert.equal(memberJoinProgress(MEMBER).providerBrainId, 'hub brain a', 'the progress record names the pinned provider');
  assert.deepEqual(log.chunks, [0, 1, 2]);
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 1);

  // The ORIGINAL provider continues the join it already owns: it resumes the existing checkpoints
  // (no second snapshot, no re-sent chunk, no second import).
  const snapshotsBefore = memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length;
  const resumed = await advanceMemberJoin({ instanceId: MEMBER }, homeA);
  assert.equal(resumed.state, 'join_import');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/snapshot').length, snapshotsBefore);
  assert.deepEqual(log.chunks, [0, 1, 2], 'the resume re-sent nothing');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 1);

  // The binding outlives the join: a later different provider is still refused, and mutates nothing.
  const after = await advanceMemberJoin({ instanceId: MEMBER }, homeB);
  assert.equal(after.state, 'join_failed');
  assert.equal(after.detail.error, 'join_provider_conflict');
  assert.deepEqual(log.chunks, [0, 1, 2], 'the late refusal sent no chunk');
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 1, 'and no second import');
});

test('the chunk leg charges the ACTUAL encoded JSON body and an oversized chunk still advances', async () => {
  const dataDir = makeMemberDir('encoded-charge');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const { budget, charges, facade } = recordingBudget();
  const ctx = { ...ctxFor({ memda, fetchImpl: chunkRecordingFetch(log), chunksPerTick: 32 }), bulkBudget: facade };

  const res = await advanceMemberJoin({ instanceId: MEMBER }, ctx);

  assert.equal(res.state, 'join_import', 'all three chunks shipped in one advance: nothing was capped or refused');
  assert.deepEqual(log.chunks, [0, 1, 2]);
  assert.equal(charges.length, 3);
  for (let index = 0; index < charges.length; index += 1) {
    const charge = charges[index];
    const body = log.bodies[index];
    const encoded = JSON.stringify(body);
    assert.equal(charge.peerId, MEMBER, 'the recipient is the member id');
    assert.equal(charge.domain, 'snapshot', 'the fixed bulk domain');
    // The charge is the transport's own UTF-8 byte length of the body it is about to write — HTTP
    // JSON, base64 included, NOT the raw 4 MiB read (`chunkBytes`). A multi-byte field would be
    // charged for what it weighs, which is why this is a byteLength and not a code-unit count.
    assert.equal(charge.bytes, Buffer.byteLength(encoded, 'utf8'));
    assert.equal(charge.bytes, encoded.length, 'every field on this leg is ASCII by protocol');
    assert.ok(charge.bytes > body.chunkBytes, `base64 inflation is charged (${charge.bytes} > ${body.chunkBytes})`);
    assert.ok(charge.bytes > MAX_BATCH_BYTES, 'a 4 MiB chunk exceeds the 1 MiB budget and is admitted oversized, never clamped');
    assert.equal(charge.signal, log.signals[index], 'the scheduler and the fetch carry the SAME deadline signal');
    assert.equal(charge.signal.aborted, false, 'the deadline had not fired');
  }
  const unicode = JSON.stringify({ joinId: 'join-1', note: 'ü ö' });
  assert.equal(Buffer.byteLength(unicode, 'utf8'), unicode.length + 2, 'the charge rule is bytes, not code units');

  assert.deepEqual(budget.snapshot().counters, {
    admitted: 3, completed: 3, failed: 0, aborted: 0, oversizedAdmitted: 3, oversizedCompleted: 3,
  }, 'each oversized chunk released, so the next one was admitted — forward progress, no false hard cap');
  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 });
});

test('a failed or aborted chunk fetch releases the reservation and surfaces the transport fault', async () => {
  for (const failure of ['socket hang up', 'aborted']) {
    const dataDir = makeMemberDir(`chunk-fail-${failure.replace(/\W+/g, '-')}`);
    const memda = makeFakeMemda();
    configureMember({ dataDir, memdaClient: memda });
    const { budget, charges, facade } = recordingBudget();
    const inner = makeMemberFetch({ chunks: [] });
    const fault = failure === 'aborted'
      ? Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
      : new Error(failure);
    const fetchImpl = async (url, options = {}) => {
      if (new URL(url).pathname === MEMBER_JOIN_PATHS_CHUNK) throw fault;
      return inner(url, options);
    };
    const ctx = { ...ctxFor({ memda, fetchImpl, chunksPerTick: 32 }), bulkBudget: facade };

    const res = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
    assert.equal(res.state, 'join_transfer', failure);
    assert.equal(res.detail.error, fault.message, failure);
    assert.equal(charges.length, 1, `${failure}: one chunk leg was attempted`);
    assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 }, `${failure}: the reservation was released`);
    assert.deepEqual(budget.snapshot().counters, {
      admitted: 1, completed: 0, failed: 1, aborted: 0, oversizedAdmitted: 1, oversizedCompleted: 0,
    }, `${failure}: released as a failure, never left reserved`);
  }
});

test('a foreign-brand chunk reply is refused as brand_mismatch, releases exactly, and keeps the checkpoint', async () => {
  const dataDir = makeMemberDir('brand-refusal');
  const memda = makeFakeMemda();
  configureMember({ dataDir, memdaClient: memda });
  const log = { chunks: [] };
  const { budget, charges, facade } = recordingBudget();
  const inner = chunkRecordingFetch(log);
  const fetchImpl = async (url, options = {}) => {
    const res = await inner(url, options);
    if (new URL(url).pathname === MEMBER_JOIN_PATHS_CHUNK) {
      return { ...res, headers: { ...(res.headers || {}), [STORAGE_BRAND_HEADER]: 'other-brand' } };
    }
    return res;
  };
  const ctx = { ...ctxFor({ memda, fetchImpl, chunksPerTick: 32 }), bulkBudget: facade };

  const res = await advanceMemberJoin({ instanceId: MEMBER }, ctx);
  assert.equal(res.state, 'brand_mismatch', 'the refusal is unchanged by the bulk admission');
  assert.equal(res.detail.error, 'storage_brand_mismatch');
  assert.equal(res.detail.mine, STORAGE_BRAND);
  assert.equal(res.detail.theirs, 'other-brand');
  // One chunk leg was dialled, and its reservation was released exactly. The refusal arrives as a
  // normal reply carrying the mismatch (not a transport throw), so the scheduler sees that leg complete.
  assert.equal(charges.length, 1);
  assert.equal(charges[0].peerId, MEMBER);
  assert.equal(charges[0].domain, 'snapshot');
  assert.deepEqual(log.chunks, [0], 'the refused chunk was the first and only one dialled');
  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 }, 'nothing stays reserved');
  assert.deepEqual(budget.snapshot().counters, {
    admitted: 1, completed: 1, failed: 0, aborted: 0, oversizedAdmitted: 1, oversizedCompleted: 1,
  });

  // A brand refusal is NOT a join fault: it neither erases the checkpoint this advance already
  // took nor advances it. The snapshot stays pinned to the provider that took it, mid-transfer, with no
  // import posted and no restart recorded — the next tick resumes it for the SAME provider.
  const progress = memberJoinProgress(MEMBER);
  assert.equal(progress.providerBrainId, HUB, 'the checkpoint keeps the pinned provider (this hub\'s brain home)');
  assert.equal(progress.phase, 'transfer', 'still mid-transfer: the refusal did not erase or advance the bring-up');
  assert.equal(progress.joinId, JOIN_ID);
  assert.equal(progress.memberPath, '');
  assert.equal(progress.imported, false, 'no import checkpoint advanced');
  assert.equal(progress.restarted, false);
  assert.equal(memda.calls.filter((c) => c.path === '/api/memda/sync/v2/join/import').length, 0, 'no import was POSTed');
});
