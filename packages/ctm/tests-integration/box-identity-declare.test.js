'use strict';

// The box identity over a REAL database and the member→coordinator declaration, integration tier.
//
// The unit file (tests/box-identity.test.js) drives the modules over a synthetic handle. This one runs
// the REAL `db.initDb()` (via the shared temp-db helper, which clones a template built by the repo's own
// init code) so it proves the two objects and the mint actually exist on the schema a live install has —
// the property the unit test cannot see. It also pins the RECEIVER-side contract at
// lib/api/reach.js#handleLinksCreate: the declaration may only ever be filed under the AUTHENTICATED
// peer id, never a body-supplied one.
//
// No port is opened; no network; the clone is under os.tmpdir() and the helper's own live-data guard.
//
// The helper's callback receives whatever `initDb()` returned, NOT the module — so, like the other
// integration tests here, the module is required explicitly inside the callback.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('../tests/helpers/temp-db');
const boxIdentity = require('../lib/box-identity');
const machineSelf = require('../lib/machine-self');

const CORE = 'core';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LAPTOP_V1 = 'ctm-test-laptop-v1';
const LAPTOP_V2 = 'ctm-test-laptop-v2';
const WORKHOST_V1 = 'ctm-test-workhost-v1';
const BOX_A_V1 = 'ctm-test-box-a-v1';
const LAPTOP_UUID = '11111111-2222-4333-8444-555555555555';
const BOX_A_UUID = '99999999-8888-4777-8666-555555555555';

function tableNames(core) {
  return core.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
}

function aliasRow(core, priorId, successorId) {
  core.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?, ?, ?, ?)')
    .run(priorId, successorId, 'receive', 1765000000000);
}

test('a real initDb carries both box objects, and a declaration + alias rows resolve to one uuid', async () => {
  await withClonedDb(async () => {
    const db = require('../db');
    const core = db.getDomainDb(CORE);
    const tables = tableNames(core);
    assert.ok(tables.includes('pool_box_ids'), 'the boot ensure creates pool_box_ids on a fresh database');
    assert.ok(core.prepare('PRAGMA table_info(machine_self)').all().map((c) => c.name).includes('box_uuid'),
      'the boot ensure adds machine_self.box_uuid on a fresh database');

    // A member declares over the authenticated link (the receiver passes the authenticated id).
    const declared = boxIdentity.recordDeclaredBoxId(core, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
    assert.equal(declared.recorded, true);
    aliasRow(core, LAPTOP_V2, LAPTOP_V1);
    const propagated = boxIdentity.propagateAliasProofs(core, { nowMs: 2 });
    assert.equal(propagated.mapped, 1);
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, LAPTOP_V2), { boxUuid: LAPTOP_UUID, source: 'alias_proof' });
    // …and the row is durable on the real table, not just in the module.
    assert.deepEqual(
      core.prepare('SELECT box_uuid, source FROM pool_box_ids WHERE instance_id = ?').get(LAPTOP_V2),
      { box_uuid: LAPTOP_UUID, source: 'alias_proof' },
    );
  });
});

test('the box uuid is minted exactly once on a real core.db, across two boots', async () => {
  await withClonedDb(async () => {
    const db = require('../db');
    machineSelf._resetForTests();
    machineSelf.configure({ db });
    await machineSelf.load();
    const first = machineSelf.getBoxUuid();
    assert.match(first, UUID_RE);

    // A second boot: the module's cache is dropped, the row keeps the value.
    machineSelf._resetForTests();
    machineSelf.configure({ db });
    await machineSelf.load();
    assert.equal(machineSelf.getBoxUuid(), first, 'a second boot re-reads the same uuid');
    const core = db.getDomainDb(CORE);
    assert.equal(core.prepare('SELECT COUNT(*) AS n FROM machine_self WHERE id = 1').get().n, 1);
    assert.equal(core.prepare('SELECT box_uuid FROM machine_self WHERE id = 1').get().box_uuid, first);
    machineSelf._resetForTests();
  });
});

test('on the real schema: an unproven id is unknown, and a cross-host lineage edge maps nothing', async () => {
  await withClonedDb(async () => {
    const db = require('../db');
    const core = db.getDomainDb(CORE);
    // The false 12-05 successor on the REAL instance_lineage (its cross_host column is added by the boot).
    core.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
      .run(WORKHOST_V1, BOX_A_V1, 'receive', '2026-12-05T00:00:00.000Z', 1);
    boxIdentity.recordDeclaredBoxId(core, { instanceId: BOX_A_V1, boxUuid: BOX_A_UUID, nowMs: 1 });

    assert.deepEqual(boxIdentity.propagateAliasProofs(core, { nowMs: 2 }), { mapped: 0, conflicts: [] });
    assert.deepEqual(boxIdentity.resolveBoxUuid(core, WORKHOST_V1), { boxUuid: '', source: 'unknown' },
      'a cross-host id must never inherit the coordinator uuid through instance_lineage');
  });
});

test('MEMDA_BOX_DB_REPLICA=0: the member declares nothing (and the map stays empty)', async () => {
  await withClonedDb(async () => {
    const db = require('../db');
    machineSelf._resetForTests();
    machineSelf.configure({ db });
    await machineSelf.load();
    const uuid = machineSelf.getBoxUuid();
    assert.match(uuid, UUID_RE);
    // Default ON: the announce body carries this box's minted uuid.
    assert.deepEqual(machineSelf.boxUuidDeclaration(), { boxUuid: uuid });

    const saved = process.env.MEMDA_BOX_DB_REPLICA;
    try {
      process.env.MEMDA_BOX_DB_REPLICA = '0';
      assert.equal(boxIdentity.boxDbReplicaEnabled(), false);
      assert.deepEqual(machineSelf.boxUuidDeclaration(), {}, 'with the flag off the announce body carries no declaration');
      // The sender skips the declaration, so the coordinator's map stays empty for this box's ids.
      const core = db.getDomainDb(CORE);
      assert.equal(core.prepare('SELECT COUNT(*) AS n FROM pool_box_ids').get().n, 0);
    } finally {
      if (saved === undefined) delete process.env.MEMDA_BOX_DB_REPLICA;
      else process.env.MEMDA_BOX_DB_REPLICA = saved;
      machineSelf._resetForTests();
    }
  });
});

test('receiver: handleLinksCreate files the declaration under the AUTHENTICATED peer id only', async () => {
  // The RECEIVER half, driven through the real handler on the real core.db — the
  // rig follows tests/reach-links-known-peer.test.js (configure the module's seams, capture responses).
  await withClonedDb(async () => {
    const db = require('../db');
    const core = db.getDomainDb(CORE);
    const reachApi = require('../lib/api/reach');
    const { createLinkStore } = require('../lib/reach-links');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-box-declare-'));
    const sent = [];
    reachApi.configure({
      linkStore: createLinkStore({ dataDir: dir }),
      readJsonRequestBody: async (req) => req._body || {},
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
      now: () => 4242,
      warn: () => {},
    });
    try {
      const A = 'ctm-test-laptop-v1';
      const B = 'ctm-test-other-box-v1';
      // The authenticated peer declares its box uuid. Note the body ALSO names a different id: the
      // handler must ignore it entirely and file under the credential's peerInstanceId.
      await reachApi.handleLinksCreate({
        method: 'POST',
        ctmAuth: { source: 'machine-pool', peerInstanceId: A },
        _body: { grantorInstanceId: A, boxUuid: LAPTOP_UUID, instanceId: B },
      }, {});
      assert.equal(sent.length, 1, 'the link create answered');
      assert.equal(sent[0].status, 200);
      assert.deepEqual(boxIdentity.resolveBoxUuid(core, A), { boxUuid: LAPTOP_UUID, source: 'declared' });
      assert.deepEqual(
        core.prepare('SELECT box_uuid, source FROM pool_box_ids WHERE instance_id = ?').get(A),
        { box_uuid: LAPTOP_UUID, source: 'declared' },
        'the row is durable on the real table, with the receiver-stamped time',
      );
      assert.deepEqual(boxIdentity.resolveBoxUuid(core, B), { boxUuid: '', source: 'unknown' },
        'a body-named id never gets a row');

      // A body id that DISAGREES with the credential is refused outright and files nothing at all.
      sent.length = 0;
      await reachApi.handleLinksCreate({
        method: 'POST',
        ctmAuth: { source: 'machine-pool', peerInstanceId: A },
        _body: { grantorInstanceId: B, boxUuid: BOX_A_UUID },
      }, {});
      assert.equal(sent[0].status, 403);
      assert.equal(sent[0].payload.error, 'reach_link_peer_mismatch');
      assert.deepEqual(boxIdentity.resolveBoxUuid(core, A), { boxUuid: LAPTOP_UUID, source: 'declared' },
        'the refusal did not overwrite the earlier declaration');
      assert.deepEqual(boxIdentity.resolveBoxUuid(core, B), { boxUuid: '', source: 'unknown' });
    } finally {
      reachApi._resetReachApiForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('receiver: the handler calls recordPeerBoxDeclaration with peerInstanceId (wiring pin)', () => {
  // The behavioural test above proves the outcome; this pins the wiring so a future edit cannot pass
  // grantorInstanceId (or a body id) where the authenticated peer id belongs.
  const text = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'reach.js'), 'utf8');
  const start = text.indexOf('async function handleLinksCreate');
  assert.notEqual(start, -1, 'handleLinksCreate must exist');
  const handler = text.slice(start, text.indexOf('\nasync function ', start + 10));
  assert.match(handler, /const peerInstanceId = String\(\(auth && auth\.peerInstanceId\) \|\| ''\)/);
  assert.match(handler, /auth\.source !== 'machine-pool'/);
  assert.match(handler, /grantorInstanceId !== peerInstanceId/);
  assert.match(handler, /reach_link_peer_mismatch/);
  assert.match(handler, /recordPeerBoxDeclaration\(_coreDb\(\), peerInstanceId, source,/,
    'the declaration is filed under peerInstanceId, never grantorInstanceId');
});
