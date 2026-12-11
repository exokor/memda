'use strict';

// The identity
// contract of the receive surface, integration tier.
//
// A box's instance id is re-minted at every cut-over, so the coordinator's slot must be keyed by
// the box's STABLE uuid, never the id the caller happens to announce. This file pins the three rules of
// that contract ON THE ROUTE (lib/api/box-replica.js), driven with a fake AUTHENTICATED pool request —
// the id comes only from `req.ctmAuth.peerInstanceId`, and the body can never move it:
//
//   * a re-minted id that a proven `machine_id_aliases` row links to the same box lands in the SAME
//     box_uuid slot (the box's second id, resolved through `propagateAliasProofs`, writes where the
//     first one did);
//   * an authenticated peer that resolves to no box is refused `box_unknown`;
//   * a body `box_uuid` that disagrees with the authenticated peer's is refused `box_uuid_mismatch`;
//   * a caller that is not the pool peer (no peer credential) is refused 403 `replica_peer_required`.
//
// The route is driven with the REAL receiver core as its client, so the assertions are about the disk
// the coordinator actually writes (one slot directory, named for the box uuid), not a mock's view.
//
// Temp dirs only; no port, no network, no live home.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const Database = require('better-sqlite3');
const { scanPages } = require('@memda/shared/page-map');
const { ensureDbIdentity, readDbIdentity } = require('@memda/shared/db-identity');

const { withClonedDb } = require('../tests/helpers/temp-db');
const dbModule = require('../db'); // the aggregated CTM db module: getDomainDb('core')
const { createReplicaReceiver } = require('../lib/box-replica-receiver');
const boxIdentity = require('../lib/box-identity');
const boxReplicaApi = require('../lib/api/box-replica');

const V1 = 'ctm-test-laptop-v1'; // the id the box used before its id was re-minted
const V2 = 'ctm-test-laptop-v2'; // the re-minted id after it
const BOX_UUID = '11111111-2222-4333-8444-555555555555';
const OTHER_UUID = '99999999-8888-4777-8666-555555555555';
const DB_NAME = 'core.db';

function tmpDir(prefix = 'box-replica-id-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A small, self-contained source DB (not the migrated set — this file cares only about identity). */
function buildSourceDb(dir, { boxUuid = BOX_UUID, rows = 800, valueLen = 200 } = {}) {
  const file = path.join(dir, DB_NAME);
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
    const fill = 'x'.repeat(valueLen);
    db.transaction((n) => { for (let i = 0; i < n; i += 1) ins.run(i, fill); })(rows);
    ensureDbIdentity(db, { dbName: DB_NAME, boxUuid, nowMs: 1700000000000 });
  } finally {
    db.close();
  }
  return file;
}

function identityDbUuid(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try { return String((readDbIdentity(db) || {}).db_uuid || ''); } finally { db.close(); }
}

/** A fake authenticated pool PEER request (its `ctmAuth` is what `_peerAuth` reads). */
function peerReq(instanceId, body) {
  return {
    method: 'POST',
    url: '/api/pool/replica/v1/begin',
    headers: {},
    bodyJson: body,
    ctmAuth: instanceId ? { source: 'machine-pool', peerInstanceId: instanceId } : null,
  };
}

function makeRes() {
  return { status: 0, payload: null };
}

/**
 * A fake AUTHENTICATED *and PROVEN* pool peer request whose body is BOUND to a `content-digest` — the
 * readable-stream shape a real box dial has on the wire (`canBindPeerBody` -> `readJsonBodyBoundToProof`
 * accepts it). `body` is serialized ONCE so the streamed bytes are exactly the digest's bytes.
 */
function boundPeerReq(instanceId, body) {
  const raw = JSON.stringify(body === undefined || body === null ? {} : body);
  const digest = `sha-256=:${crypto.createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('base64')}:`;
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.method = 'POST';
  req.url = '/api/pool/replica/v1/begin';
  req.headers = { 'content-digest': digest };
  req.ctmAuth = { source: 'machine-pool', peerInstanceId: instanceId, proven: true };
  return req;
}

/** Point the route at `core` + a REAL receiver over `coordDir`; returns the receiver. */
function drive({ core, coordDir }) {
  boxReplicaApi._resetBoxReplicaApiForTests();
  const receiver = createReplicaReceiver({ dataDir: coordDir });
  boxReplicaApi.configure({
    sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
    readJsonRequestBody: async (req) => req.bodyJson || {},
    getClient: () => receiver,
    getDb: () => core,
  });
  return receiver;
}

/** Upload every page of `file` through the `pages` route, batched under the 2 MiB cap. */
async function uploadPagesViaRoute(instanceId, passId, file, scan) {
  const send = async (pages) => {
    const res = makeRes();
    await boxReplicaApi.handlePages(peerReq(instanceId, { pass_id: passId, pages }), res);
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true, 'a pages batch is accepted');
  };
  const fd = await fs.promises.open(file, 'r');
  try {
    let batch = [];
    let bytes = 0;
    for (let no = 1; no <= scan.pageCount; no += 1) {
      const buf = Buffer.allocUnsafe(scan.pageSize);
      await fd.read(buf, 0, scan.pageSize, (no - 1) * scan.pageSize);
      const entry = { no, b64: buf.toString('base64') };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (batch.length && bytes + entryBytes > 1.8 * 1024 * 1024) { await send(batch); batch = []; bytes = 0; }
      batch.push(entry);
      bytes += entryBytes;
    }
    if (batch.length) await send(batch);
  } finally {
    await fd.close();
  }
}

test('the authenticated peer id decides the slot: a re-minted id lands in the same box_uuid slot', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    // A proven declaration for the OLD id, then an alias edge to the re-minted id, propagated once.
    assert.equal(boxIdentity.recordDeclaredBoxId(core, { instanceId: V1, boxUuid: BOX_UUID, nowMs: 1 }).recorded, true);
    core.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?, ?, ?, ?)')
      .run(V2, V1, 'receive', 2);
    assert.equal(boxIdentity.propagateAliasProofs(core, { nowMs: 2 }).mapped, 1);
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, V2), { boxUuid: BOX_UUID, source: 'alias_proof' });

    const boxDir = tmpDir('box-src-');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const sourceFile = buildSourceDb(boxDir);
    const dbUuid = identityDbUuid(sourceFile);
    const scan = await scanPages(sourceFile, { threads: 1 });
    const snapshotSha = crypto.hash('sha256', scan.hashes, 'hex');
    const beginBody = {
      box_uuid: BOX_UUID, db_uuid: dbUuid, db_name: DB_NAME, generation: 1,
      page_size: scan.pageSize, page_count: scan.pageCount,
    };

    // Pass 1 under the OLD id: the route files it under the resolved box uuid.
    const first = makeRes();
    await boxReplicaApi.handleBegin(peerReq(V1, beginBody), first);
    assert.equal(first.status, 200);
    assert.equal(first.payload.slot, 'new', 'a fresh slot is a full re-seed');

    await uploadPagesViaRoute(V1, first.payload.pass_id, sourceFile, scan);
    const commit1 = makeRes();
    await boxReplicaApi.handleCommit(peerReq(V1, {
      pass_id: first.payload.pass_id, snapshot_sha: snapshotSha, page_count: scan.pageCount, snapshot_at_ms: 1,
    }), commit1);
    assert.equal(commit1.payload.outcome, 'applied');

    const slotDir = path.join(coordDir, 'box-replicas', BOX_UUID);
    assert.ok(fs.existsSync(path.join(slotDir, DB_NAME)), 'the replica is written under the box uuid, not the id');
    assert.deepEqual(fs.readdirSync(path.join(coordDir, 'box-replicas')), [BOX_UUID], 'exactly one box slot, named for the box uuid');

    // Pass 2 under the RE-MINTED id: same box uuid ⇒ the same slot, now a match.
    const second = makeRes();
    await boxReplicaApi.handleBegin(peerReq(V2, beginBody), second);
    assert.equal(second.status, 200);
    assert.equal(second.payload.slot, 'match', 'the re-minted id lands in the SAME box_uuid slot');
    assert.equal(second.payload.page_count, scan.pageCount);
  });
});

test('an authenticated peer that resolves to no box is refused box_unknown', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const res = makeRes();
    await boxReplicaApi.handleBegin(peerReq('ctm-test-ghost', {
      box_uuid: BOX_UUID, db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_unknown' });
    assert.equal(fs.existsSync(path.join(coordDir, 'box-replicas')), false, 'no slot is created for an unknown box');
  });
});

test('a body box_uuid that disagrees with the authenticated peer is refused box_uuid_mismatch', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    boxIdentity.recordDeclaredBoxId(core, { instanceId: V1, boxUuid: BOX_UUID, nowMs: 1 });
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const res = makeRes();
    await boxReplicaApi.handleBegin(peerReq(V1, {
      box_uuid: OTHER_UUID, db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_uuid_mismatch' });
    // The peer's own uuid is what the slot would use; the disagreement is the refusal, never a silent move.
    assert.equal(fs.existsSync(path.join(coordDir, 'box-replicas')), false);
  });
});

test('a caller that is not the pool peer is refused replica_peer_required', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    for (const auth of [null, { source: 'session' }, { source: 'loopback' }]) {
      const res = makeRes();
      const req = peerReq(null, { box_uuid: BOX_UUID, db_name: DB_NAME, page_size: 4096, page_count: 1 });
      req.ctmAuth = auth;
      await boxReplicaApi.handleBegin(req, res);
      assert.equal(res.status, 403);
      assert.equal(res.payload.error, 'replica_peer_required');
    }
  });
});

// --- LAN-direct declaration -----------------------------------------------------------------------
// A box reached directly on the LAN never runs the reach announce, so its `pool_box_ids` row never
// exists. The begin route files the box's own declared uuid under the AUTHENTICATED id when (a) the
// peer resolves to NO box and (b) the body was BOUND to the peer's signature — never an unbound body.

test('a peer-bound body box_uuid from an unknown peer is declared under the authenticated id and begin proceeds', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const sourceFile = buildSourceDb(tmpDir('box-src-'));
    const dbUuid = identityDbUuid(sourceFile);
    const scan = await scanPages(sourceFile, { threads: 1 });
    const res = makeRes();
    await boxReplicaApi.handleBegin(boundPeerReq('ctm-test-lan-direct', {
      box_uuid: BOX_UUID, db_uuid: dbUuid, db_name: DB_NAME, generation: 1,
      page_size: scan.pageSize, page_count: scan.pageCount,
    }), res);
    assert.equal(res.status, 200);
    assert.notEqual(res.payload.error_code, 'box_unknown', 'a bound declaration is filed, not refused');
    assert.equal(res.payload.slot, 'new', 'begin proceeds with a fresh slot');
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, 'ctm-test-lan-direct'), { boxUuid: BOX_UUID, source: 'declared' });
  });
});

test('an unknown peer whose bound body carries no box_uuid is still refused box_unknown', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const res = makeRes();
    await boxReplicaApi.handleBegin(boundPeerReq('ctm-test-no-decl', {
      db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_unknown' });
    assert.equal(fs.existsSync(path.join(coordDir, 'box-replicas')), false, 'no slot is created for an unknown box');
  });
});

test('a known peer with a disagreeing body box_uuid keeps box_uuid_mismatch and never rewrites the ledger', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    boxIdentity.recordDeclaredBoxId(core, { instanceId: V1, boxUuid: BOX_UUID, nowMs: 1 });
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const res = makeRes();
    await boxReplicaApi.handleBegin(boundPeerReq(V1, {
      box_uuid: OTHER_UUID, db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_uuid_mismatch' });
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, V1), { boxUuid: BOX_UUID, source: 'declared' }, 'the stored row is unchanged');
  });
});

test('a bound body naming another instance id files only the AUTHENTICATED id', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    const res = makeRes();
    await boxReplicaApi.handleBegin(boundPeerReq('ctm-test-auth-id', {
      instance_id: 'ctm-test-body-id', box_uuid: BOX_UUID, db_uuid: 'db-uuid', db_name: DB_NAME,
      generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.notEqual(res.payload.error_code, 'box_unknown');
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, 'ctm-test-auth-id'), { boxUuid: BOX_UUID, source: 'declared' });
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, 'ctm-test-body-id'), { boxUuid: '', source: 'unknown' }, 'the body id is never trusted');
  });
});

test('an UNBOUND body box_uuid from an unknown peer files nothing and is still refused box_unknown', async () => {
  await withClonedDb(async () => {
    const core = dbModule.getDomainDb('core');
    const coordDir = tmpDir();
    drive({ core, coordDir });
    // `peerReq` is the in-process/unproven shape (no readable stream, not proven): its body is unbound.
    const res = makeRes();
    await boxReplicaApi.handleBegin(peerReq('ctm-test-unbound', {
      box_uuid: BOX_UUID, db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_unknown' });
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, 'ctm-test-unbound'), { boxUuid: '', source: 'unknown' }, 'an unbound body never files a declaration');
  });
});

test('an unreadable identity ledger leaves the box_unknown refusal (never throws out of the route)', async () => {
  await withClonedDb(async () => {
    const coordDir = tmpDir();
    // A core handle whose every statement throws: both the resolve and the best-effort filing fail.
    boxReplicaApi._resetBoxReplicaApiForTests();
    const receiver = createReplicaReceiver({ dataDir: coordDir });
    boxReplicaApi.configure({
      sendJsonResponse: (res, status, payload) => { res.status = status; res.payload = payload; },
      readJsonRequestBody: async (req) => req.bodyJson || {},
      getClient: () => receiver,
      getDb: () => ({ prepare() { throw new Error('ledger unavailable'); } }),
    });
    const res = makeRes();
    await boxReplicaApi.handleBegin(boundPeerReq('ctm-test-broken', {
      box_uuid: BOX_UUID, db_uuid: 'db-uuid', db_name: DB_NAME, generation: 1, page_size: 4096, page_count: 1,
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, { slot: 'refused', error_code: 'box_unknown' });
    assert.equal(fs.existsSync(path.join(coordDir, 'box-replicas')), false);
  });
});
