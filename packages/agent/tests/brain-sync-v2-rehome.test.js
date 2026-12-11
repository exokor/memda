'use strict';

// The
// Memda half of the coordinator switch — the memory-home MARKER's monotone clock, the `rehome`
// MOVE ceremony and the derived-work placement that follows the marker.
//
// Rehome's decision table: writes, same-step idempotence, stale 409 with `homeRevision`,
//        the closed role set, the identity rules and the "this node is always its own home" fact
// markMembership never demotes a `home`/`paused` marker and never resets its homeRevision
// homeRevisionOf: a legacy marker without the clock counts as 0
// readVector: key-for-key unchanged without the option, one added `embeddingModel` with it
// The HTTP route end-to-end — loopback + bearer, the owner-call seam, the 400/409 mapping —
//        plus the three owner registration surfaces (whitelist, priority class, worker entry)
//
// UNIT TIER, NO CLOCK, NO PORT, NO CHILD PROCESS, NO REAL BRAIN. The database is an in-memory
// better-sqlite3 handle carrying only the three host-local tables this contract reads
// (`kv_store`, `brain_vv`, `owner`); `process.env` is never touched (the route reads an INJECTED
// env), and nothing here opens a socket.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Database = require('better-sqlite3');

const v2 = require('../brain/brain-sync-v2');
const membership = require('../brain/brain-sync-membership');
const sync = require('../http/sync-api');
const { BRAIN_CALL_WHITELIST, OWNER_METHOD_PRIORITY } = require('../brain/owner-call-whitelist');
const { waitFor } = require('../../../tools/wait-for');
const requestProvenance = require('@memda/shared/internal-caller-proof');

const LOCAL = 'inst-local';
const HOME = 'hub-home';
const OTHER = 'hub-other';
const THIRD = 'hub-third';
const TOKEN = 'local-token';

const open = [];

/** The three host-local tables this contract reads, and nothing else. */
function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE brain_vv (origin_instance_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE owner (key TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))`)
    .run(JSON.stringify({ instanceId: LOCAL }));
  open.push(db);
  return db;
}

function storedMarker(db) {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(membership.MEMBERSHIP_KEY);
  return row ? JSON.parse(row.value) : null;
}

function throwsCode(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, code, `expected ${code}, got ${error.code || error.message}`);
    return error;
  }
  throw new Error(`expected ${code} to be thrown`);
}

after(() => {
  sync._setOwnerClientForTests(null);
  while (open.length) {
    const db = open.pop();
    try { db.close(); } catch { /* expected: an already-closed handle is not an error */ }
  }
});

// --- The revision reader is a read ---------------------------------------

describe('homeRevisionOf', () => {
  it('reads a legacy marker (no clock) as 0 and a valid clock as itself', () => {
    assert.equal(membership.homeRevisionOf(null), 0);
    assert.equal(membership.homeRevisionOf({ role: 'member', homeInstanceId: HOME }), 0, 'legacy marker');
    assert.equal(membership.homeRevisionOf({ homeRevision: '3' }), 0, 'a string is not a clock');
    assert.equal(membership.homeRevisionOf({ homeRevision: -1 }), 0);
    assert.equal(membership.homeRevisionOf({ homeRevision: 1.5 }), 0);
    assert.equal(membership.homeRevisionOf({ homeRevision: 0 }), 0);
    assert.equal(membership.homeRevisionOf({ homeRevision: 4 }), 4);
  });
});

// --- The rehome decision table -------------------------------------------

describe('rehome', () => {
  it('writes the marker once and answers {ok, changed, marker}', () => {
    const db = makeDb();
    const result = v2.rehome(db, { homeInstanceId: HOME, revision: 3, role: 'member' });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.marker.role, 'member');
    assert.equal(result.marker.homeInstanceId, HOME);
    assert.equal(result.marker.homeRevision, 3);
    assert.ok(typeof result.marker.since === 'string' && result.marker.since.length > 0);
    assert.deepEqual(storedMarker(db), result.marker, 'the marker is what fills kv_store');
    assert.deepEqual(membership.readMembership(db), result.marker);
  });

  it('is idempotent for a re-delivered step and refuses a different one out of order (409)', () => {
    const db = makeDb();
    v2.rehome(db, { homeInstanceId: HOME, revision: 3, role: 'member' });

    const retry = v2.rehome(db, { homeInstanceId: HOME, revision: 3, role: 'member' });
    assert.equal(retry.changed, false, 'the same step at the same revision wrote nothing');
    assert.equal(retry.marker.homeRevision, 3);
    assert.equal(storedMarker(db).homeRevision, 3);

    const stale = throwsCode(
      () => v2.rehome(db, { homeInstanceId: OTHER, revision: 3, role: 'member' }),
      'BRAIN_REHOME_STALE',
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.homeRevision, 3, 'the 409 carries the revision this node already holds');
    assert.equal(storedMarker(db).homeInstanceId, HOME, 'a refused move wrote nothing');

    // A LOWER revision is stale for the same reason — the clock is monotone, never last-writer-wins.
    throwsCode(() => v2.rehome(db, { homeInstanceId: THIRD, revision: 2, role: 'member' }), 'BRAIN_REHOME_STALE');
  });

  it('is the one writer allowed to REPLACE a recorded home, at a higher revision', () => {
    const db = makeDb();
    v2.rehome(db, { homeInstanceId: HOME, revision: 3, role: 'member' });
    const moved = v2.rehome(db, { homeInstanceId: OTHER, revision: 4, role: 'member' });
    assert.equal(moved.changed, true);
    assert.equal(moved.marker.homeInstanceId, OTHER);
    assert.equal(moved.marker.homeRevision, 4);
    assert.deepEqual(membership.readMembership(db), moved.marker);
  });

  it('moves the compare-and-set with it: the new home passes assertMemoryHome, the old one 409s', () => {
    // The acceptance shape: the move ceremony is what makes the NEXT join's compare-and-set
    // land on the new home. After rehoming T at rev 7, a plain `assertMemoryHome(T)` (the path
    // brain-join.js runs) must be a no-op success, and the machine that lost the home must be
    // refused with the coded 409 rather than silently re-claiming it.
    const db = makeDb();
    v2.rehome(db, { homeInstanceId: OTHER, revision: 6, role: 'member' });
    v2.rehome(db, { homeInstanceId: HOME, revision: 7, role: 'member' });

    assert.deepEqual(v2.assertMemoryHome(db, HOME), { ok: true, changed: false });
    const lost = throwsCode(() => v2.assertMemoryHome(db, OTHER), 'BRAIN_MEMORY_HOME_CONFLICT');
    assert.equal(lost.status, 409);
    assert.equal(lost.homeInstanceId, HOME, 'the 409 names the home that now holds the record');
    assert.equal(storedMarker(db).homeInstanceId, HOME, 'and the refused claim wrote nothing');
  });

  it('forces role home when the move names THIS node, whatever the caller said', () => {
    const db = makeDb();
    const result = v2.rehome(db, { homeInstanceId: LOCAL, revision: 7, role: 'member' });
    assert.equal(result.marker.role, 'home', 'being this node’s own home is a fact, not a claim');
    assert.equal(result.marker.homeInstanceId, LOCAL);
  });

  it('accepts paused and member for another node, and refuses home for one (400)', () => {
    const paused = v2.rehome(makeDb(), { homeInstanceId: HOME, revision: 1, role: 'paused' });
    assert.equal(paused.marker.role, 'paused');

    const error = throwsCode(
      () => v2.rehome(makeDb(), { homeInstanceId: HOME, revision: 1, role: 'home' }),
      'BRAIN_REHOME_INVALID',
    );
    assert.equal(error.status, 400);
  });

  it('refuses a bad home identity with BRAIN_MEMORY_HOME_INVALID (400)', () => {
    for (const homeInstanceId of ['', '   ', ' hub ', 'x'.repeat(161), 7, null, undefined]) {
      const error = throwsCode(
        () => v2.rehome(makeDb(), { homeInstanceId, revision: 1, role: 'member' }),
        'BRAIN_MEMORY_HOME_INVALID',
      );
      assert.equal(error.status, 400);
    }
  });

  it('refuses a non-positive, non-integer or non-number revision and an unknown role (400)', () => {
    for (const revision of [0, -1, 1.5, '3', null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
      const error = throwsCode(
        () => v2.rehome(makeDb(), { homeInstanceId: HOME, revision, role: 'member' }),
        'BRAIN_REHOME_INVALID',
      );
      assert.equal(error.status, 400);
    }
    for (const role of ['', 'HOME', 'owner', null, undefined, 1]) {
      const error = throwsCode(
        () => v2.rehome(makeDb(), { homeInstanceId: HOME, revision: 1, role }),
        'BRAIN_REHOME_INVALID',
      );
      assert.equal(error.status, 400);
    }
  });
});

// --- markMembership never demotes ----------------------------------------


describe('markMembership', () => {
  it('writes a member marker with the legacy shape when nothing was recorded', () => {
    const db = makeDb();
    const result = v2.markMembership(db, { homeInstanceId: HOME });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(storedMarker(db).role, 'member');
    assert.equal(storedMarker(db).homeInstanceId, HOME);
    // The clock is never INVENTED here: a fresh mark has no move history, so it stays byte-identical
    // to the legacy marker and reads as revision 0 (the same answer `homeRevisionOf` gives for both).
    assert.equal('homeRevision' in storedMarker(db), false);
    assert.equal(membership.homeRevisionOf(storedMarker(db)), 0);
  });

  it('carries a clock over when it replaces a marker that has one', () => {
    const db = makeDb();
    // A marker with a clock but no readable home: the one shape `markMembership` may still replace.
    db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(membership.MEMBERSHIP_KEY, JSON.stringify({ role: 'member', homeInstanceId: '', homeRevision: 5 }));
    const result = v2.markMembership(db, { homeInstanceId: HOME });
    assert.equal(result.changed, true);
    assert.equal(storedMarker(db).homeInstanceId, HOME);
    assert.equal(storedMarker(db).homeRevision, 5, 'the clock survives the re-mark');
  });

  it('keeps a member/paused marker and its revision on a same-home re-mark', () => {
    for (const role of ['member', 'paused']) {
      const db = makeDb();
      v2.rehome(db, { homeInstanceId: OTHER, revision: 5, role: 'member' });
      v2.rehome(db, { homeInstanceId: HOME, revision: 6, role });
      const before = storedMarker(db);
      const remark = v2.markMembership(db, { homeInstanceId: HOME });
      assert.equal(remark.changed, false, `${role}: a same-home re-mark is a no-op`);
      assert.deepEqual(storedMarker(db), before, `${role}: the marker was not rewritten`);
      assert.equal(storedMarker(db).role, role);
      assert.equal(storedMarker(db).homeRevision, 6, `${role}: the clock is preserved`);
    }
  });

  it('never touches a home marker: a node does not mark itself', () => {
    const db = makeDb();
    v2.rehome(db, { homeInstanceId: LOCAL, revision: 6, role: 'member' }); // role forced to 'home'
    const before = storedMarker(db);
    assert.equal(before.role, 'home');
    const remark = v2.markMembership(db, { homeInstanceId: LOCAL });
    assert.equal(remark.ok, false);
    assert.equal(remark.changed, false);
    assert.deepEqual(storedMarker(db), before, 'the home marker is untouched');
  });

  it('still refuses a DIFFERENT home with BRAIN_MEMORY_HOME_CONFLICT (409)', () => {
    const db = makeDb();
    v2.rehome(db, { homeInstanceId: HOME, revision: 2, role: 'member' });
    const error = throwsCode(() => v2.markMembership(db, { homeInstanceId: OTHER }), 'BRAIN_MEMORY_HOME_CONFLICT');
    assert.equal(error.status, 409);
    assert.equal(storedMarker(db).homeInstanceId, HOME);
  });
});

// --- readVector ----------------------------------------------------------

describe('readVector', () => {
  /** The one thing the route reads from the embeddings module — mirrored, never re-implemented. */
  function liveEmbeddingModel() {
    try {
      const info = require('../embeddings').getActiveEmbeddingModelInfo();
      return info && typeof info.model === 'string' ? info.model : null;
    } catch {
      return null; // HANDLE: no embeddings module in this process — the route reports null too
    }
  }

  it('is key-for-key unchanged when the option is absent', () => {
    const db = makeDb();
    assert.deepEqual(Object.keys(v2.readVector(db)), ['instanceId', 'vector', 'clockSeedDone']);
    assert.deepEqual(Object.keys(v2.readVector(db, {})), ['instanceId', 'vector', 'clockSeedDone']);
    assert.equal(v2.readVector(db).instanceId, LOCAL);
  });

  it('adds exactly one embeddingModel field when asked', () => {
    const db = makeDb();
    const result = v2.readVector(db, { includeEmbeddingModel: true });
    assert.deepEqual(Object.keys(result).sort(), ['clockSeedDone', 'embeddingModel', 'instanceId', 'vector']);
    assert.deepEqual(Object.keys(result.embeddingModel), ['model']);
    assert.equal(result.embeddingModel.model, liveEmbeddingModel());
  });

  it('refuses a non-boolean includeEmbeddingModel (400)', () => {
    const db = makeDb();
    for (const value of ['true', 1, 0, null]) {
      const error = throwsCode(
        () => v2.readVector(db, { includeEmbeddingModel: value }),
        'BRAIN_SYNC_INVALID_INCLUDE_EMBEDDING_MODEL',
      );
      assert.equal(error.status, 400);
    }
  });
});

// --- The HTTP route over the owner-call seam -----------------------------

function fakeReq({ method = 'POST', url = '/', headers = {}, body = null, remoteAddress = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress };
  setImmediate(() => {
    if (body != null) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function fakeRes() {
  return {
    statusCode: null,
    headersSent: false,
    chunks: '',
    writeHead(status) { this.statusCode = status; this.headersSent = true; return this; },
    end(chunk) { if (chunk) this.chunks += chunk; this.ended = true; },
  };
}

const REHOME_URL = '/api/memda/sync/v2/rehome';
const ENV = { MEMDA_API_TOKEN: TOKEN };

async function callRehome(opts = {}) {
  const res = fakeRes();
  const handled = sync.handleSyncApi(
    fakeReq({
      url: REHOME_URL,
      // A bearer alone is what CTM's generic proxy relays; the v2 leaves also demand the proof.
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [requestProvenance.INTERNAL_CALLER_PROOF_HEADER]: requestProvenance.internalCallerProof(TOKEN),
      },
      ...opts,
    }),
    res,
    new URL(REHOME_URL, 'http://127.0.0.1'),
    { env: opts.env || ENV },
  );
  assert.equal(handled, true, 'the sync module must own this path');
  await waitFor(() => res.ended === true, { label: 'rehome route response' });
  return { status: res.statusCode, json: JSON.parse(res.chunks) };
}

describe('POST /api/memda/sync/v2/rehome through the owner call', () => {
  let db = null;

  before(() => {
    db = makeDb();
    // The OWNER seam, in the shape the owner worker's CUSTOM_BRAIN_CALLS entry has: the route hands
    // the method and the payload to the owner, and the owner runs brain-sync-v2's rehome on ITS
    // connection. Nothing here reaches a second process — this is the same seam the real worker fills.
    sync._setOwnerClientForTests({
      brainCall: async (method, args) => {
        assert.equal(method, 'brainSyncV2Rehome');
        if (method === 'brainSyncV2Rehome') return { result: v2.rehome(db, args[0]) };
        return null;
      },
    });
  });

  after(() => sync._setOwnerClientForTests(null));

  it('answers 200 for a move the node may record', async () => {
    const { status, json } = await callRehome({ body: { homeInstanceId: HOME, revision: 1, role: 'member' } });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.changed, true);
    assert.equal(json.marker.homeInstanceId, HOME);
    assert.equal(json.marker.homeRevision, 1);
    assert.deepEqual(storedMarker(db), json.marker);
  });

  it('answers 409 brain_rehome_stale with the revision this node holds', async () => {
    const { status, json } = await callRehome({ body: { homeInstanceId: OTHER, revision: 1, role: 'member' } });
    assert.equal(status, 409);
    assert.deepEqual(json, { ok: false, error: 'brain_rehome_stale', homeRevision: 1 });
  });

  it('answers 400 for an invalid home or revision, and for a malformed body', async () => {
    const bad = await callRehome({ body: { homeInstanceId: ' padded ', revision: 2, role: 'member' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);

    const badRevision = await callRehome({ body: { homeInstanceId: HOME, revision: '2', role: 'member' } });
    assert.equal(badRevision.status, 400);

    const badJson = await callRehome({ body: '{not json' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error, 'invalid_json');
  });

  it('keeps the v2 gate: loopback only, bearer required, POST only', async () => {
    const offBox = await callRehome({ body: { homeInstanceId: HOME, revision: 9, role: 'member' }, remoteAddress: '10.0.0.5' });
    assert.equal(offBox.status, 403);
    assert.equal(offBox.json.error, 'loopback_required');

    const noToken = await callRehome({ body: {}, headers: {} });
    assert.ok(noToken.status === 401 || noToken.status === 403, `saw ${noToken.status}`);
    assert.equal(noToken.json.ok, false);

    const wrongMethod = await callRehome({ method: 'GET', body: null });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json.error, 'method_not_allowed');
  });

  it('is registered on all three owner surfaces, so the owner can execute it', () => {
    assert.equal(BRAIN_CALL_WHITELIST.has('brainSyncV2Rehome'), true, 'owner-call-whitelist');
    assert.equal(OWNER_METHOD_PRIORITY.brainSyncV2Rehome, 'background', 'owner op class');
    // CUSTOM_BRAIN_CALLS moved out of workers/brain-owner-worker.js into its own module
    // (the worker's file-size ceiling).
    const customCalls = fs.readFileSync(path.join(__dirname, '..', 'workers', 'brain-owner-custom-calls.js'), 'utf8');
    assert.match(
      customCalls,
      /^\s*brainSyncV2Rehome: \(args\) => require\('\.\.\/brain\/brain-sync-v2'\)\.rehome\(brain\.getDb\(\), args\[0\]\)/m,
      'workers/brain-owner-custom-calls.js CUSTOM_BRAIN_CALLS',
    );
  });
});
