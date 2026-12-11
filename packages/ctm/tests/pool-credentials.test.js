'use strict';

// @test-inputs: ../lib/pool-credentials.js ../lib/api/pool-credentials.js ../lib/pool-credential-adapters.js ../lib/migrations/v95-pool-credentials.js ../lib/pool-credential-crypto.js ../lib/pool-config.js ../lib/pool-config-adapters.js ../lib/pool-config-registry.js

// The credential-group engine — capture, seal, hub sweep, peer apply, the share switch,
// unshare and forget — plus the canary proof.
//
// Tier: UNIT. Every node is an in-process pool built with INJECTED deps only: a raw better-sqlite3
// handle (in-memory, except the canary case which uses a private temp dir), the REAL envelope crypto
// (lib/pool-credential-crypto.js: X25519 + Ed25519 + ChaCha20-Poly1305), fake in-memory group adapters
// and a fake `forward` that dispatches GET/PUT straight to the target node's engine. No server, no
// port, no real timer, and no file written inside the tree.
//
// Machine names are neutral placeholders (hub-h / box-a / box-b) — never a real box.
//
// The encKey-fill-in block that drove the ONE row writer over the REAL machines store
// MOVED to tests/machine-row-names.test.js (which already imports `db.js` and lib/population-directory) —
// keeping this file inside the test-reach ceiling. All four block files still live there.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createPoolCredentials } = require('../lib/pool-credentials');
const poolCredentialsApi = require('../lib/api/pool-credentials');
const credCrypto = require('../lib/pool-credential-crypto');
// The capture-by-digest salt lives beside `loadEncIdentity` in the envelope-crypto module.
const { loadCredSalt } = credCrypto;
const { POOL_CREDENTIALS_DDL } = require('../lib/migrations/v95-pool-credentials');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const BASE_NOW = 1_700_000_000_000;
const ITEM = 'google:alice@example.test';

// ── per-node key material ──────────────────────────────────────────────────────────────────────────

// One machine's identity: an Ed25519 member key (signs the encKey binding and envelope headers) and an
// X25519 encryption key (the `encKey` a wrap is addressed to). Real keys, real crypto — no stubs.
function makeIdentity(instanceId) {
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const memberKey = ed.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const encKey = x.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const signDetached = (text) => crypto.sign(null, Buffer.from(String(text), 'utf8'), ed.privateKey).toString('base64');
  const encKeySig = credCrypto.signEncKey({ instanceId, encKey }, { signDetached });
  return { instanceId, privateKey: x.privateKey, encKey, memberKey, signDetached, peer: { memberKey, encKey, encKeySig } };
}

// ── fake group adapter (the adapter face the real ones implement) ────────────────────────────────

function makeGroupAdapter(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    list: async () => [...store.keys()].map((itemKey) => ({ itemKey })),
    export: async (itemKey) => (store.has(itemKey) ? store.get(itemKey) : undefined),
    import: async (itemKey, bundle) => { store.set(itemKey, bundle); return { ok: true }; },
    remove: async (itemKey) => { store.delete(itemKey); return { ok: true }; },
    health: async () => [...store.keys()].map((itemKey) => ({ itemKey, usable: true, code: '' })),
  };
}

// ── db helper ─────────────────────────────────────────────────────────────────────────────────────

// Each node gets its OWN database file in `dir` (a machine never shares the hub's file); the hub's is
// the `hub.db` the canary assertion reads. With no `dir` every node is an independent in-memory database.
function makeDb({ dir = null, name = 'hub' } = {}) {
  const db = dir ? new Database(path.join(dir, `${name}.db`)) : new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  db.exec(POOL_CREDENTIALS_DDL);
  return db;
}

function envelopeRows(node) {
  return node.db.prepare('SELECT item_key, group_id, rev, origin_instance_id, tombstone, header_json, payload_json, sig, wraps_json FROM pool_credential_envelopes').all();
}
function localRows(node) {
  return node.db.prepare('SELECT item_key, group_id, rev, origin_instance_id, digest, provenance, label, status, status_code FROM pool_credential_local').all();
}
function registerRows(node) {
  return node.db.prepare('SELECT key, value_json, store_json, rev, origin_instance_id FROM pool_config_registers').all();
}

// ── a 3-member fixture ─────────────────────────────────────────────────────────────────────────────

// Builds hub-h (the hub) plus box-a / box-b (members). Every node's `members()` returns all OTHER
// nodes' roster rows (with their real peer block) — in production every machine holds the full roster;
// here it is the in-process node map. A node's own db is a raw handle the engine ensures the two
// credential tables on.
// `ownAccountsOf(instanceId)` injects each node's own Google account count; absent → the engine
// default (`{google:null, googleReauth:null}` → the `unknown` word).
function makeFixture({ canary = null, dir = null, ownAccountsOf = null } = {}) {
  const nodes = new Map();
  const forwardCalls = [];
  const captured = [];

  const build = (instanceId) => {
    const seed = {};
    if (canary && instanceId === 'box-a') {
      seed[ITEM] = { email: 'alice@example.test', authorized_user: { refresh_token: canary }, client: { client_id: 'cid' } };
    }
    const identity = makeIdentity(instanceId);
    const node = {
      instanceId,
      identity,
      db: makeDb({ dir, name: instanceId === 'hub-h' ? 'hub' : instanceId }),
      groups: { google: makeGroupAdapter(seed), ai_keys: makeGroupAdapter() },
      switches: new Map(),
      captured,
    };
    node.peerRow = () => ({ instanceId, displayName: instanceId, peer: identity.peer });
    nodes.set(instanceId, node);
    return node;
  };

  for (const id of ['hub-h', 'box-a', 'box-b']) build(id);

  const forward = async ({ machine, pathname, method, body }) => {
    forwardCalls.push({ instanceId: machine && machine.instanceId, pathname, method, body });
    const node = nodes.get(machine && machine.instanceId);
    if (!node) return { ok: false, code: 'machine_unreachable' };
    if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(node.engine.snapshot()) };
    if (method === 'PUT') {
      const parsed = JSON.parse(body || '{}');
      const result = await node.engine.applyIncoming({ envelopes: parsed.envelopes || [], rewrapRequests: parsed.rewrapRequests || [] });
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(result) };
    }
    if (method === 'POST') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, removed: 0 }) };
    return { ok: false, code: 'bad_method' };
  };

  // Create the engine only after every node exists, so `members()` sees the whole roster.
  for (const node of nodes.values()) {
    node.members = () => [...nodes.values()].filter((n) => n.instanceId !== node.instanceId).map((n) => n.peerRow());
    node.engine = createPoolCredentials({
      db: node.db,
      adapters: node.groups,
      crypto: credCrypto,
      identity: { instanceId: node.instanceId, privateKey: node.identity.privateKey, encKey: node.identity.encKey, memberKey: node.identity.memberKey, signDetached: node.identity.signDetached },
      members: node.members,
      readSwitch: (groupId) => node.switches.get(groupId) === true,
      forward,
      ownAccounts: ownAccountsOf ? { read: () => ownAccountsOf(node.instanceId) } : undefined,
      now: () => BASE_NOW,
      participant: true,
      log: { warn: (m) => captured.push(String(m)), info: (m) => captured.push(String(m)), error: (m) => captured.push(String(m)) },
    });
  }
  return { nodes, forwardCalls, captured, forward };
}

// ── The canary proof ──────────────────────────────────────────────────────────────────────

describe('the sealed canary never reaches a CTM row, a log line or any /api/pool/* body', () => {
  test('raw/base64/hex canary is absent from the hub DB file + -wal, both credential tables, the registers, the logs and every route body — and present in each member store', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-cred-'));
    // The canary is a real secret SHAPE (a base64 refresh-token string, what a google bundle holds);
    // `raw`/`hex` are its other encodings, so a leak in any form is caught.
    const canary = crypto.randomBytes(32).toString('base64');
    const raw = Buffer.from(canary, 'base64').toString('latin1');
    const hex = Buffer.from(canary, 'base64').toString('hex');
    try {
      const { nodes } = makeFixture({ canary, dir });
      const H = nodes.get('hub-h'); const A = nodes.get('box-a'); const B = nodes.get('box-b');
      for (const n of nodes.values()) n.switches.set('google', true);
      await A.engine.capture();
      await H.engine.sweepMember(A.peerRow());
      await H.engine.sweepMember(B.peerRow());
      H.db.pragma('wal_checkpoint(TRUNCATE)');

      // Sanity: the item really travelled (box-a own, box-b from the pool) and the hub holds a ciphertext.
      assert.ok(A.groups.google.store.get(ITEM), 'box-a keeps its own bundle');
      assert.ok(B.groups.google.store.get(ITEM), 'box-b received the bundle');
      assert.ok(envelopeRows(H).length >= 1, 'the hub holds the (ciphertext) envelope');

      // (1) The hub DB file bytes + its WAL are canary-free.
      const fileBytes = [path.join(dir, 'hub.db'), path.join(dir, 'hub.db-wal')]
        .filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p)).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
      assert.equal(fileBytes.length > 0, true, 'the DB file was actually read');
      assert.equal(fileBytes.includes(canary), false, 'the raw canary appears in the hub DB file/-wal');

      // (2) Every CTM table surface is canary-free.
      const tableText = [
        ...envelopeRows(H).map((r) => JSON.stringify(r)),
        ...registerRows(H).map((r) => JSON.stringify(r)),
        ...localRows(H).map((r) => JSON.stringify(r)),
        ...localRows(A).map((r) => JSON.stringify(r)),
        ...localRows(B).map((r) => JSON.stringify(r)),
      ].join('\n');
      for (const needle of [canary, hex, raw]) assert.equal(tableText.includes(needle), false, `a CTM table leaked the canary (${needle.slice(0, 8)}…)`);
      assert.equal(envelopeRows(H)[0].payload_json.includes(canary), false, 'the sealed payload is not the plaintext');

      // (3) Captured log lines are canary-free.
      for (const needle of [canary, hex, raw]) assert.equal(capturedText(nodes).includes(needle), false, 'a log line leaked the canary');

      // (4) Every /api/pool/* response body is canary-free.
      const bodies = poolBodies(nodes);
      for (const body of bodies) for (const needle of [canary, hex, raw]) assert.equal(body.includes(needle), false, 'a route body leaked the canary');

      // (5) It DOES appear in each member's native store (the exact secret the adapter received).
      assert.equal(A.groups.google.store.get(ITEM).authorized_user.refresh_token, canary, 'box-a native store has the bundle');
      assert.equal(B.groups.google.store.get(ITEM).authorized_user.refresh_token, canary, 'box-b native store has the bundle');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function capturedText(nodes) {
  return [...nodes.values()].flatMap((n) => n.captured || []).join('\n');
}

function poolBodies(nodes) {
  const out = [];
  for (const n of nodes.values()) {
    out.push(JSON.stringify(n.engine.snapshot()));
    out.push(JSON.stringify(n.engine.status()));
  }
  return out;
}

// ── Switch off, unshare, and the offline member ───────────────────────────────────────

describe('the switch off removes pool items, keeps own items, and reaches a late member', () => {
  async function shareOneItem(fx) {
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    return { H, A, B };
  }

  test('box-b drops the shared item, box-a keeps its own', async () => {
    const fx = makeFixture();
    const { A, B } = await shareOneItem(fx);
    assert.ok(B.groups.google.store.has(ITEM), 'B received the item');
    assert.equal(localRows(B).find((r) => r.item_key === ITEM).provenance, 'pool', 'B records it as pool-provenance');

    for (const n of fx.nodes.values()) n.switches.set('google', false);
    await B.engine.capture();
    await A.engine.capture();
    assert.equal(B.groups.google.store.has(ITEM), false, 'B dropped the pool item');
    // The row is kept as a TOMBSTONE (status 'removed') — a durable rev floor against replay — so it
    // is no longer deleted; the observable contract is "no LIVE row".
    assert.equal(localRows(B).filter((r) => r.status !== 'removed').length, 0, 'B keeps no live local row');
    assert.ok(A.groups.google.store.has(ITEM), 'A kept its OWN item');
    assert.equal(localRows(A).find((r) => r.item_key === ITEM).provenance, 'own', 'A still owns it');
  });

  test('a member offline during the switch-off cleans up on its next pass', async () => {
    const fx = makeFixture();
    const { H, A, B } = await shareOneItem(fx);
    // The hub turns the switch off; box-b misses it (its own readSwitch still says on).
    await H.engine.setShare('google', false);
    assert.equal(envelopeRows(H).length, 0, 'the hub dropped every envelope of the group');
    assert.ok(A.groups.google.store.has(ITEM), 'A still has its own');
    assert.ok(B.groups.google.store.has(ITEM), 'B still holds the item while offline');
    // The replicated register finally reaches B: its next capture pass honours the OFF switch.
    B.switches.set('google', false);
    await B.engine.capture();
    assert.equal(B.groups.google.store.has(ITEM), false, 'B cleaned up on its next pass');
  });
});

// ── A new member's wrap, waiting_for_holder, member_too_old ───────────────────────────

describe('a new member is wrapped for by a holder, else waiting_for_holder / member_too_old', () => {
  // Registers a fresh member node into an existing fixture (its members() = all OTHER nodes).
  function addMember(fx, instanceId, { peer = true } = {}) {
    const identity = makeIdentity(instanceId);
    const node = {
      instanceId, identity, db: makeDb(),
      groups: { google: makeGroupAdapter(), ai_keys: makeGroupAdapter() },
      switches: new Map([['google', true]]),
    };
    node.peerRow = () => (peer ? { instanceId, displayName: instanceId, peer: identity.peer } : { instanceId, displayName: instanceId });
    fx.nodes.set(instanceId, node);
    node.members = () => [...fx.nodes.values()].filter((n) => n.instanceId !== node.instanceId).map((n) => n.peerRow());
    node.engine = createPoolCredentials({
      db: node.db, adapters: node.groups, crypto: credCrypto,
      identity: { instanceId, privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members: node.members, readSwitch: (g) => node.switches.get(g) === true, forward: fx.forward, now: () => BASE_NOW, participant: true,
    });
    return node;
  }

  test('a member that joins after the seal gets a rewrap from the holder', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    const C = addMember(fx, 'box-c');
    const res = await H.engine.sweepMember(C.peerRow());
    assert.equal(res.ok, true);
    assert.ok(C.groups.google.store.has(ITEM), 'box-c got the item (rewrapped by the holder box-a)');
  });

  test('with no holder holding the plaintext the member reads waiting_for_holder', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    A.groups.google.store.clear(); // the only holder wipes its native store: nothing to re-derive from
    const C = addMember(fx, 'box-c');
    await H.engine.sweepMember(C.peerRow());
    assert.equal(C.groups.google.store.has(ITEM), false, 'no plaintext to rewrap');
    const row = H.engine.status().groups.find((g) => g.groupId === 'google').machines.find((m) => m.instanceId === 'box-c');
    assert.equal(row && row.code, 'waiting_for_holder', `box-c should read waiting_for_holder (${JSON.stringify(row)})`);
  });

  test('a member with no encKey is member_too_old and receives nothing', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    const OLD = addMember(fx, 'box-old', { peer: false });
    await H.engine.sweepMember(OLD.peerRow());
    assert.equal(OLD.groups.google.store.has(ITEM), false, 'box-old received nothing');
    const row = H.engine.status().groups.find((g) => g.groupId === 'google').machines.find((m) => m.instanceId === 'box-old');
    assert.equal(row && row.code, 'member_too_old');
  });

  test('an unverified member receives NOTHING — the hub pushes zero PUTs to it', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    const OLD = addMember(fx, 'box-old', { peer: false });
    const before = fx.forwardCalls.length;
    await H.engine.sweepMember(OLD.peerRow());
    const puts = fx.forwardCalls.slice(before).filter((c) => c.instanceId === 'box-old' && c.method === 'PUT');
    assert.equal(puts.length, 0, 'the hub sent zero PUTs to a member without a verified encKey');
    assert.equal(OLD.groups.google.store.has(ITEM), false, 'box-old received nothing');
  });

  // ── The per-machine state is a THIS-sweep fact, and status() speaks owner words ──────
  // The stale-verdict bug this guards: a member that has successfully shared a credential still reads
  // `cant_use/member_too_old`, because the end-of-sweep write read the
  // PREVIOUS sweep's verdict out of the long-lived machineStates map.
  describe('the member state is re-derived per sweep, and status() emits only owner words', () => {
    // The one status row for one group's one machine, or undefined.
    function machineRow(H, groupId, instanceId) {
      const group = H.engine.status().groups.find((g) => g.groupId === groupId);
      return group && group.machines.find((m) => m.instanceId === instanceId);
    }

    test('a member first unverified (member_too_old) recovers on the next sweep once its encKey pair lands', async () => {
      const fx = makeFixture();
      const H = fx.nodes.get('hub-h');
      for (const n of fx.nodes.values()) n.switches.set('google', true);
      // The hub owns the item and therefore holds its OWN wrap — it is the holder that can rewrap for a
      // late member, so the recovery below does not depend on a third node being a holder.
      H.groups.google.store.set(ITEM, { email: 'hub-h@example.test' });
      await H.engine.capture();

      // Sweep 1: the roster row carries no peer block → no verified encKey → member_too_old.
      const OLD = addMember(fx, 'box-old', { peer: false });
      await H.engine.sweepMember(OLD.peerRow());
      assert.equal(machineRow(H, 'google', 'box-old').code, 'member_too_old', 'sweep 1 reads member_too_old');

      // Sweep 2: the verified pair has landed on the roster row (every node's members() reads peerRow()
      // live, so box-old is now a verified recipient). The hub must RE-DERIVE its verdict — before
      // it replayed sweep 1's `cant_use` out of machineStates and never returned to reachable.
      OLD.peerRow = () => ({ instanceId: 'box-old', displayName: 'box-old', peer: OLD.identity.peer });
      await H.engine.sweepMember(OLD.peerRow());
      const after = machineRow(H, 'google', 'box-old');
      assert.notEqual(after.state, 'cant_use', `the member recovered once its pair landed (got ${JSON.stringify(after)})`);
      assert.equal(after.code, '', 'no stale code survives the recovery');
      assert.equal(after.state, 'using_shared', 'switch on + the group has items → using_shared');
      assert.ok(OLD.groups.google.store.has(ITEM), 'and it really received the item on that sweep');
    });

    test('status() never emits the internal reachable/unreachable words', async () => {
      const fx = makeFixture();
      const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a');
      for (const n of fx.nodes.values()) n.switches.set('google', true);
      // The hub owns a shared item, so the google group genuinely "has items" (the `using_shared` rule).
      H.groups.google.store.set(ITEM, { email: 'hub-h@example.test' });
      await H.engine.capture();
      await H.engine.sweepMember(A.peerRow()); // box-a answered its GET and took the push → internal 'reachable'
      // box-b's peer GET fails this sweep → the internal 'unreachable' with a named code.
      await H.engine.sweepMember(
        { instanceId: 'box-b', displayName: 'box-b' },
        { forward: async () => ({ ok: false, status: 0, code: 'machine_unreachable' }) },
      );

      const status = H.engine.status();
      for (const group of status.groups) {
        for (const machine of group.machines) {
          assert.equal(['reachable', 'unreachable'].includes(machine.state), false,
            `the internal state word leaked into status(): ${JSON.stringify(machine)}`);
          assert.equal(['using_shared', 'own_account', 'no_account', 'cant_use', 'unknown'].includes(machine.state), true,
            `unexpected owner state: ${JSON.stringify(machine)}`);
        }
      }
      // reachable → using_shared (switch on, items present).
      assert.equal(machineRow(H, 'google', 'box-a').state, 'using_shared');
      // unreachable → cant_use with the recorded code (unreachable is one recorded reason).
      assert.deepEqual(
        { state: machineRow(H, 'google', 'box-b').state, code: machineRow(H, 'google', 'box-b').code },
        { state: 'cant_use', code: 'machine_unreachable' },
      );
      // A reachable member with the switch OFF and NO reported own count is `unknown` (never a false
      // own_account): own_account requires a count ≥ 1.
      for (const n of fx.nodes.values()) n.switches.set('google', false);
      await H.engine.sweepMember(A.peerRow());
      assert.equal(machineRow(H, 'google', 'box-a').state, 'unknown');
      // And a member that REPORTS 0 own accounts with the switch off reads no_account.
      await H.engine.sweepMember(A.peerRow(), { forward: async () => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ...A.engine.snapshot(), ownAccounts: { google: 0, googleReauth: 0 } }) }) });
      assert.equal(machineRow(H, 'google', 'box-a').state, 'no_account');
    });
  });
});

// ── A higher rev from another origin overwrites an own item → using_shared ───────────────────

describe('a higher rev from another origin overwrites an own item and the row reads using_shared', () => {
  test('box-a applies a newer pool value from box-b over its own row', async () => {
    const fx = makeFixture();
    const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test', v: 1 });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    assert.equal(localRows(A).find((r) => r.item_key === ITEM).provenance, 'own');
    // box-b captures the SAME item at a higher HLC rev; box-a receives it.
    B.groups.google.store.set(ITEM, { email: 'alice@example.test', v: 2 });
    await B.engine.capture();
    const bEnvelope = B.engine.snapshot().localEnvelopes.find((e) => e.itemKey === ITEM);
    const res = await A.engine.applyIncoming([bEnvelope]);
    assert.ok(res.applied.includes(ITEM), 'the newer rev applied');
    const row = localRows(A).find((r) => r.item_key === ITEM);
    assert.equal(row.provenance, 'own', 'an item that was own stays own (never deleted by unshare/forget)');
    assert.equal(row.status, 'using_shared', 'the row reads using_shared');
    assert.deepEqual(A.groups.google.store.get(ITEM), { email: 'alice@example.test', v: 2 });
  });
});

// ── the routes ──────────────────────────────────────────────────────────────────────────────

describe('the routes', () => {
  function harness(engine) {
    const sent = [];
    poolCredentialsApi.configure({
      credentials: engine,
      readJsonRequestBody: async () => ({}),
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload, text: JSON.stringify(payload) }); },
    });
    return sent;
  }
  after(() => poolCredentialsApi.configure({ credentials: null }));

  test('GET status answers the group shape and never a bundle', async () => {
    const sent = harness(makeFixture().nodes.get('hub-h').engine);
    await poolCredentialsApi.handleStatus({}, {});
    assert.equal(sent[0].status, 200);
    assert.deepEqual(sent[0].payload.groups.map((g) => g.groupId).sort(), ['ai_keys', 'google']);
  });

  // The owner status read refreshes BOTH per-machine readers before the sync
  // status(), so the words are never a stale count. A throwing collect must not fail the route.
  test('GET status collects the own-account counter before instance.status()', async () => {
    const order = [];
    const engine = { status() { order.push('status'); return { groups: [], machineOnly: [] }; } };
    poolCredentialsApi.configure({
      credentials: engine,
      machineOnly: { refresh: async () => { order.push('machineOnly'); } },
      ownAccounts: { collect: async () => { order.push('collect'); } },
      sendJsonResponse: () => {},
    });
    await poolCredentialsApi.handleStatus({}, {});
    assert.deepEqual(order, ['machineOnly', 'collect', 'status'], 'both readers refresh before the sync status()');

    poolCredentialsApi.configure({ credentials: engine, ownAccounts: { collect: async () => { throw new Error('econnrefused'); } }, sendJsonResponse: () => {} });
    await poolCredentialsApi.handleStatus({}, {}); // the failure path of the call we added: never throws
  });

  test('PUT share flips the switch register and answers {ok,group,shared}', async () => {
    const h = makeFixture().nodes.get('hub-h');
    const engine = h.engine;
    const sent = [];
    poolCredentialsApi.configure({ credentials: engine, readJsonRequestBody: async () => ({ group: 'google', shared: true }), sendJsonResponse: (r, s, p) => sent.push({ status: s, payload: p, text: JSON.stringify(p) }) });
    await poolCredentialsApi.handleShare({}, {});
    assert.equal(sent[0].status, 200, JSON.stringify(sent[0]));
    assert.equal(sent[0].payload.ok, true);
    assert.equal(registerRows(h).find((r) => r.key === 'pool.share.google').value_json, 'true');
  });

  test('POST forget answers {ok,removed}', async () => {
    const sent = harness(makeFixture().nodes.get('hub-h').engine);
    await poolCredentialsApi.handleForget({}, {});
    assert.equal(sent[0].status, 200);
    assert.equal(sent[0].payload.ok, true);
    assert.equal(typeof sent[0].payload.removed, 'number');
  });

  test('a non-participant answers 409 pool_dev_instance on every verb', async () => {
    const sent = harness({ participant: false, snapshot() { throw new Error('x'); }, status() {}, setShare() {}, forget() {}, applyIncoming() {} });
    await poolCredentialsApi.handleGet({}, {}); await poolCredentialsApi.handleStatus({}, {});
    await poolCredentialsApi.handleShare({}, {}); await poolCredentialsApi.handleForget({}, {});
    assert.equal(sent.length, 4, 'all four owner/peer verbs refused');
    for (const entry of sent) {
      assert.equal(entry.status, 409, JSON.stringify(entry));
      assert.equal(entry.payload.code, 'pool_dev_instance');
    }
  });
});

// ── The independent review's regression tests (each fails before its fix) ──────────────

describe('unshare durability, own-item preservation, tombstone churn, wrap deletion', () => {
  test('switching a group off STICKS — the hub never re-adopts/re-pushes the unshared envelope', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    assert.ok(B.groups.google.store.has(ITEM), 'B received the item while shared');

    // The owner unshares; every machine honours the OFF switch on its next pass.
    await H.engine.setShare('google', false);
    for (const n of fx.nodes.values()) n.switches.set('google', false);
    await A.engine.capture();
    await B.engine.capture();
    assert.equal(B.groups.google.store.has(ITEM), false, 'B dropped the pool item');
    assert.equal(envelopeRows(H).length, 0, 'the hub holds no envelope after the unshare');

    // A later hub sweep must NOT resurrect the credential (the hub used to re-adopt A's stale copy).
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    assert.equal(envelopeRows(H).length, 0, 'the hub did not re-adopt the unshared envelope');
    assert.equal(B.groups.google.store.has(ITEM), false, 'B did not re-acquire the unshared item');
  });

  test('a replayed older envelope cannot re-apply over a forget tombstone (durable rev floor)', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    const staleEnvelope = A.engine.snapshot().localEnvelopes.find((e) => e.itemKey === ITEM);
    assert.ok(staleEnvelope, 'the origin still holds its own envelope');

    await B.engine.forget();
    assert.equal(B.groups.google.store.has(ITEM), false, 'B dropped the pool item on forget');
    const res = await B.engine.applyIncoming([staleEnvelope]);
    assert.equal(res.applied.includes(ITEM), false, 'the replayed older rev was refused');
    assert.ok(res.refused.some((r) => r.itemKey === ITEM), 'the replay is reported as refused');
    assert.equal(B.groups.google.store.has(ITEM), false, 'B stayed clean after the replay');
  });

  test('a remote tombstone never deletes an item this machine owned before the pool', async () => {
    const fx = makeFixture();
    const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    // B owns the item locally (own provenance from its own capture).
    B.groups.google.store.set(ITEM, { email: 'alice@example.test', mine: true });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await B.engine.capture();
    assert.equal(localRows(B).find((r) => r.item_key === ITEM).provenance, 'own');
    // A captures the same item, then A's store empties → A emits a TOMBSTONE at a higher rev.
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    await A.engine.capture();
    A.groups.google.store.clear();
    await A.engine.capture();
    const tombstone = A.engine.snapshot().localEnvelopes.find((e) => e.itemKey === ITEM);
    assert.equal(Number(tombstone.tombstone), 1, 'A sealed a tombstone');

    const res = await B.engine.applyIncoming([tombstone]);
    assert.ok(res.applied.includes(ITEM), 'B accepted the higher-rev tombstone');
    assert.ok(B.groups.google.store.has(ITEM), 'B KEPT its own item');
    assert.equal(B.groups.google.store.get(ITEM).mine, true, 'the native store is untouched');
    const row = localRows(B).find((r) => r.item_key === ITEM);
    assert.equal(row.provenance, 'own', 'the row stays own-provenance');
    assert.equal(row.status, 'removed', 'the pool state reads removed');
  });

  test('a vanished own item does not re-tombstone (and bump the rev) on every capture pass', async () => {
    const fx = makeFixture();
    const A = fx.nodes.get('box-a');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    A.switches.set('google', true);
    await A.engine.capture();
    A.groups.google.store.clear();
    await A.engine.capture();
    const first = localRows(A).find((r) => r.item_key === ITEM);
    assert.equal(first.status, 'removed', 'the disconnect wrote a tombstone');
    await A.engine.capture();
    const second = localRows(A).find((r) => r.item_key === ITEM);
    assert.equal(second.rev, first.rev, 'the second pass did not bump the tombstone rev');
  });

  test('forgetMemberWraps drops the departing machine wrap from every hub envelope', async () => {
    const fx = makeFixture();
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    const before = JSON.parse(envelopeRows(H).find((r) => r.item_key === ITEM).wraps_json);
    assert.ok(before['box-b'], 'the hub stored a wrap for box-b');
    assert.ok(before['box-a'], 'the hub stored a wrap for box-a');

    const removed = H.engine.forgetMemberWraps('box-b');
    assert.equal(removed, 1, 'one envelope carried a box-b wrap');
    const after = JSON.parse(envelopeRows(H).find((r) => r.item_key === ITEM).wraps_json);
    assert.equal('box-b' in after, false, 'the box-b wrap is gone');
    assert.ok(after['box-a'], "another machine's wrap is untouched");
  });

  test('loadCredSalt mints a stable 32-byte owner-only salt file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cred-salt-'));
    try {
      const first = loadCredSalt({ dataDir: dir });
      assert.ok(Buffer.isBuffer(first) && first.length === 32, 'a 32-byte salt');
      const filePath = path.join(dir, 'peer-identity', 'pool-cred-salt');
      assert.ok(fs.existsSync(filePath), 'the salt file was created under peer-identity/');
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600, 'the salt file is owner-only (0600)');
      assert.deepEqual(loadCredSalt({ dataDir: dir }), first, 'the salt is stable across calls');
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cred-salt2-'));
      try { assert.notDeepEqual(loadCredSalt({ dataDir: otherDir }), first, 'a different data dir gets a different salt'); }
      finally { fs.rmSync(otherDir, { recursive: true, force: true }); }
      // Failure path: a "data dir" that cannot hold the file (a plain file on the path) answers null —
      // the loader NEVER throws, and the engine falls back to its derived per-instance salt.
      const notADir = path.join(dir, 'plain-file');
      fs.writeFileSync(notADir, 'x');
      assert.equal(loadCredSalt({ dataDir: notADir }), null, 'an unwritable data dir answers null, never a throw');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── The CTM adapters + machine-only status ──────────────────────
describe('credential group adapters', () => {
  const { createPoolCredentialAdapters, createMachineOnlyStatus } = require('../lib/pool-credential-adapters');
  const quiet = { warn() {}, info() {}, error() {} };

  // A fake `memdaOwnerWrite`: records every call and answers (or throws) per the test.
  function makeWriter(handler) {
    const calls = [];
    const writer = async (pathname, opts = {}) => { calls.push({ pathname, method: opts.method, body: opts.body }); return handler(pathname, opts); };
    writer.calls = calls;
    return writer;
  }

  test('exposes the {list, export, import, remove, health} face for both groups', () => {
    const adapters = createPoolCredentialAdapters({ memdaOwnerWrite: async () => ({ ok: true }) });
    for (const group of ['google', 'ai_keys']) {
      for (const method of ['list', 'export', 'import', 'remove', 'health']) {
        assert.equal(typeof adapters[group][method], 'function', `${group}.${method}`);
      }
    }
  });

  test('list dials GET /<group>/list and keeps only well-formed item keys', async () => {
    const writer = makeWriter(async () => ({ group: 'google', items: [{ itemKey: 'google:a@x.test', label: 'a@x.test', digest: 'd' }, { label: 'no key' }, { itemKey: '' }] }));
    const adapters = createPoolCredentialAdapters({ memdaOwnerWrite: writer });
    const items = await adapters.google.list();
    assert.deepEqual(items.map((i) => i.itemKey), ['google:a@x.test']);
    assert.ok(writer.calls[0].pathname.endsWith('/pool-credentials/google/list'), writer.calls[0].pathname);
    assert.equal(writer.calls[0].method, 'GET');
  });

  test('export returns the bundle, and undefined when the route refuses or is unreachable', async () => {
    const writer = makeWriter(async () => ({ itemKey: 'ai_keys:x', bundle: { id: 'x', api_key: 'k' } }));
    const adapters = createPoolCredentialAdapters({ memdaOwnerWrite: writer });
    assert.deepEqual(await adapters.ai_keys.export('ai_keys:x'), { id: 'x', api_key: 'k' });

    const refused = createPoolCredentialAdapters({ memdaOwnerWrite: async () => { throw Object.assign(new Error('nope'), { status: 404, upstream: { code: 'not_found' } }); } });
    assert.equal(await refused.google.export('google:a@x.test'), undefined, 'a refused export is skipped, never thrown');
  });

  test('import rethrows a 4xx refusal with the upstream code, and 5xx/none as import_unavailable', async () => {
    const four = createPoolCredentialAdapters({ memdaOwnerWrite: async () => { throw Object.assign(new Error('nope'), { status: 409, upstream: { code: 'client_mismatch' } }); } });
    await assert.rejects(() => four.google.import('google:a@x.test', {}), (e) => e.code === 'client_mismatch');

    const five = createPoolCredentialAdapters({ memdaOwnerWrite: async () => { throw Object.assign(new Error('down'), { status: 503 }); } });
    await assert.rejects(() => five.google.import('google:a@x.test', {}), (e) => e.code === 'import_unavailable');

    const none = createPoolCredentialAdapters({ memdaOwnerWrite: async () => { throw new Error('econnrefused'); } });
    await assert.rejects(() => none.google.import('google:a@x.test', {}), (e) => e.code === 'import_unavailable');
  });

  test('remove dials the remove route and health maps {ok, code}', async () => {
    const writer = makeWriter(async (pathname) => (pathname.endsWith('/health') ? { group: 'ai_keys', ok: true, code: 'ready' } : { ok: true }));
    const adapters = createPoolCredentialAdapters({ memdaOwnerWrite: writer });
    await adapters.ai_keys.remove('ai_keys:x');
    assert.ok(writer.calls[0].pathname.endsWith('/pool-credentials/ai_keys/remove'), writer.calls[0].pathname);
    assert.deepEqual(await adapters.ai_keys.health(), { ok: true, code: 'ready' });

    const down = createPoolCredentialAdapters({ memdaOwnerWrite: async () => { throw new Error('econnrefused'); } });
    assert.deepEqual(await down.google.health(), { ok: false, code: 'unreachable' });
  });

  test('machine-only status returns one non-empty-coded row per surface', async () => {
    const agg = createMachineOnlyStatus({ probes: {
      claude_cli: async () => ({ provider: 'claude_cli', code: 'signed_in' }),
      codex: async () => ({ provider: 'codex', code: 'signed_out' }),
      github: async () => ({ provider: 'github', code: 'signed_in' }),
      slack: async () => ({ provider: 'slack', code: 'signed_out' }),
      imessage: async () => ({ provider: 'imessage', code: 'not_installed' }),
    } });
    assert.deepEqual(agg.rows(), [], 'no rows before a refresh');
    const rows = await agg.refresh();
    assert.deepEqual(rows.map((r) => r.provider), ['claude_cli', 'codex', 'github', 'slack', 'imessage']);
    for (const row of rows) assert.ok(row.code && row.code.length > 0, `${row.provider} has a non-empty code`);
    assert.deepEqual(agg.rows(), rows, 'rows() is the cached sync reader');
  });

  test('a throwing probe reads unknown, and a missing probe is unknown too', async () => {
    const agg = createMachineOnlyStatus({ probes: {
      claude_cli: async () => { throw new Error('boom'); },
      codex: async () => ({ code: 'not_installed' }),
    } });
    const rows = await agg.refresh();
    assert.equal(rows.find((r) => r.provider === 'claude_cli').code, 'unknown');
    assert.equal(rows.find((r) => r.provider === 'codex').code, 'not_installed');
    assert.equal(rows.find((r) => r.provider === 'github').code, 'unknown', 'a missing probe is unknown, never a fake state');
  });
});

describe('machine-only rows through the engine and the status route', () => {
  const { createMachineOnlyStatus } = require('../lib/pool-credential-adapters');
  const quiet = { warn() {}, info() {}, error() {} };

  function makeEngine(instanceId, { machineOnly = () => [], members = () => [], forward = null } = {}) {
    const identity = makeIdentity(instanceId);
    return createPoolCredentials({
      db: makeDb(),
      adapters: { google: makeGroupAdapter(), ai_keys: makeGroupAdapter() },
      crypto: credCrypto,
      identity: { instanceId, privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members,
      forward,
      machineOnly,
      readSwitch: () => true,
      participant: true,
      now: () => BASE_NOW,
      log: quiet,
    });
  }

  test('status() and snapshot() carry this machine\'s own rows', () => {
    const rows = [{ provider: 'claude_cli', code: 'signed_in' }, { provider: 'codex', code: 'signed_out' }];
    const engine = makeEngine('self', { machineOnly: () => rows });
    const st = engine.status();
    assert.deepEqual(
      st.machineOnly.map((r) => [r.instanceId, r.provider, r.code]),
      [['self', 'claude_cli', 'signed_in'], ['self', 'codex', 'signed_out']],
    );
    assert.deepEqual(
      engine.snapshot().machineOnly.map((r) => [r.provider, r.code]),
      [['claude_cli', 'signed_in'], ['codex', 'signed_out']],
      'the peer snapshot carries the same rows (provider + code)',
    );
  });

  test('the hub shows a swept member\'s own rows', async () => {
    const aIdentity = makeIdentity('box-a');
    const memberRows = [{ provider: 'github', code: 'signed_in' }, { provider: 'slack', code: 'signed_out' }];
    const memberEngine = createPoolCredentials({
      db: makeDb(), adapters: { google: makeGroupAdapter(), ai_keys: makeGroupAdapter() }, crypto: credCrypto,
      identity: { instanceId: 'box-a', privateKey: aIdentity.privateKey, encKey: aIdentity.encKey, memberKey: aIdentity.memberKey, signDetached: aIdentity.signDetached },
      members: () => [], machineOnly: () => memberRows, readSwitch: () => true, participant: true, now: () => BASE_NOW, log: quiet,
    });
    const peer = { instanceId: 'box-a', displayName: 'box-a', peer: aIdentity.peer };
    const forward = async ({ method }) => (method === 'GET'
      ? { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(memberEngine.snapshot()) }
      : { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true }) });
    const hub = makeEngine('hub-h', { members: () => [peer], forward });
    const swept = await hub.sweepMember(peer);
    assert.equal(swept.ok, true);
    const rows = hub.status().machineOnly.filter((r) => r.instanceId === 'box-a');
    assert.deepEqual(rows.map((r) => [r.provider, r.code]), [['github', 'signed_in'], ['slack', 'signed_out']]);
  });

  test('the status route refreshes the machine-only aggregator before status()', async () => {
    let refreshed = false;
    let captured = null;
    const instance = {
      participant: true,
      status: () => ({ groups: [], machineOnly: [{ instanceId: 'self', provider: 'slack', code: 'signed_out' }] }),
    };
    const agg = createMachineOnlyStatus({ probes: { slack: async () => ({ provider: 'slack', code: 'signed_out' }) } });
    poolCredentialsApi.configure({
      credentials: instance,
      machineOnly: { refresh: async () => { refreshed = true; return agg.refresh(); } },
      sendJsonResponse: (res, status, payload) => { captured = { status, payload }; },
    });
    await poolCredentialsApi.handleStatus({}, {});
    assert.equal(refreshed, true, 'the route refreshed the probes first');
    assert.equal(captured.status, 200);
    assert.equal(captured.payload.machineOnly[0].provider, 'slack');
  });
});

// The DEFAULT iMessage probe's code vocabulary, over an injected writer.
describe('the default iMessage machine-only probe', () => {
  const { createMachineOnlyStatus } = require('../lib/pool-credential-adapters');

  test('not_installed / needs_permission / signed_in / unknown by db presence + full disk access', async () => {
    let messages;
    const writer = async (pathname) => {
      if (pathname.endsWith('/gws/accounts')) return { macosNative: { messages } };
      if (pathname.endsWith('/github/accounts')) return { accounts: [] };
      if (pathname.endsWith('/slack/status')) return { data: { authenticated: false } };
      throw new Error(`unexpected ${pathname}`);
    };
    // Stub the coding-agent probes (they shell out); let github/slack/imessage use their default factories.
    const agg = createMachineOnlyStatus({
      memdaOwnerWrite: writer,
      probes: { claude_cli: async () => ({ provider: 'claude_cli', code: 'unknown' }), codex: async () => ({ provider: 'codex', code: 'unknown' }) },
    });
    const imessage = async () => (await agg.refresh()).find((r) => r.provider === 'imessage');

    messages = { dbPresent: false };
    assert.equal((await imessage()).code, 'not_installed');

    messages = { dbPresent: true, fullDiskAccess: false };
    const perm = await imessage();
    assert.equal(perm.code, 'needs_permission');
    assert.equal(perm.detail, 'no_full_disk_access');

    messages = { dbPresent: true, fullDiskAccess: true };
    assert.equal((await imessage()).code, 'signed_in');

    messages = undefined;
    assert.equal((await imessage()).code, 'unknown', 'a missing block is unknown, never a fake state');
  });
});

// The
// two-engine participation guard. A dev instance joins a pool ONLY when CTM_DEV_POOL_SANDBOX is on AND
// every machine row's dial origin is loopback; a non-loopback row logs `pool_sandbox_refused` once and
// keeps the instance a non-participant, re-evaluated on every call.
describe('the dev-sandbox participant guard', () => {
  const { isLoopbackOrigin, allRowsLoopback, createPoolSandboxGuard } = require('../lib/pool-config');

  test('isLoopbackOrigin: 127/8, ::1, localhost and *.localhost are loopback; anything else is not', () => {
    for (const good of ['http://127.0.0.1:4131', 'http://127.0.0.5', '127.0.0.1:3456', 'http://[::1]:4131', '::1', '0:0:0:0:0:0:0:1', 'http://localhost:8080', 'localhost:3456', 'http://foo.localhost:9']) {
      assert.equal(isLoopbackOrigin(good), true, `${good} should be loopback`);
    }
    for (const bad of ['http://192.0.2.5:4131', 'http://198.51.100.2:80', 'http://0.0.0.0:1', 'example.com:1234', 'http://203.0.113.9', '', null, undefined, 'http://[2001:db8::1]:80']) {
      assert.equal(isLoopbackOrigin(bad), false, `${JSON.stringify(bad)} should NOT be loopback`);
    }
  });

  test('allRowsLoopback: empty is loopback; one non-loopback row (or a row with no readable origin) refuses', () => {
    assert.equal(allRowsLoopback([]), true, 'a --fresh dev instance has no rows until it pairs');
    assert.equal(allRowsLoopback(undefined), true);
    assert.equal(allRowsLoopback([{ url: 'http://127.0.0.1:4131' }, { urls: ['http://[::1]:4132'] }]), true);
    assert.equal(allRowsLoopback([{ url: 'http://127.0.0.1:4131' }, { url: 'http://192.0.2.5:4132' }]), false);
    assert.equal(allRowsLoopback([{ url: 'http://127.0.0.1:4131' }, { displayName: 'no-origin-row' }]), false, 'a row with no readable origin is NOT provably loopback');
  });

  test('a real (non-dev) instance is always a participant', () => {
    const guard = createPoolSandboxGuard({ devInstance: false, sandbox: false, machineRows: () => [{ url: 'http://192.0.2.5:1' }] });
    assert.equal(guard.isParticipant(), true);
  });

  test('dev + sandbox OFF stays a non-participant (today’s default)', () => {
    const logs = [];
    const guard = createPoolSandboxGuard({ devInstance: true, sandbox: false, machineRows: () => [], log: { warn: (m) => logs.push(String(m)) } });
    assert.equal(guard.isParticipant(), false);
    assert.equal(logs.length, 0, 'sandbox-off is the plain default: no refusal log');
  });

  test('dev + sandbox ON + all-loopback rows is a participant', () => {
    const logs = [];
    const guard = createPoolSandboxGuard({ devInstance: true, sandbox: true, machineRows: () => [{ url: 'http://127.0.0.1:4131' }, { urls: ['http://[::1]:4132', 'http://localhost:4133'] }], log: { warn: (m) => logs.push(String(m)) } });
    assert.equal(guard.isParticipant(), true);
    assert.equal(logs.length, 0);
  });

  test('dev + sandbox ON + a non-loopback row refuses ONCE and stays refused', () => {
    const logs = [];
    let rows = [{ url: 'http://192.0.2.5:4131' }];
    const guard = createPoolSandboxGuard({ devInstance: true, sandbox: true, machineRows: () => rows, log: { warn: (m) => logs.push(String(m)) } });
    assert.equal(guard.isParticipant(), false);
    assert.equal(logs.length, 1, 'pool_sandbox_refused logged exactly once');
    assert.match(logs[0], /pool_sandbox_refused/);
    // The refusal is STICKY: even after the bad row is gone the instance does not re-join.
    rows = [{ url: 'http://127.0.0.1:4131' }];
    assert.equal(guard.isParticipant(), false);
    assert.equal(logs.length, 1, 'still exactly one refusal line');
  });

  test('a non-loopback row added AFTER a good read drops participation on the next call (re-evaluated)', () => {
    const logs = [];
    let rows = [{ url: 'http://127.0.0.1:4131' }];
    const guard = createPoolSandboxGuard({ devInstance: true, sandbox: true, machineRows: () => rows, log: { warn: (m) => logs.push(String(m)) } });
    assert.equal(guard.isParticipant(), true, 'loopback-only at first');
    rows = [{ url: 'http://127.0.0.1:4131' }, { url: 'http://198.51.100.5:4131' }];
    assert.equal(guard.isParticipant(), false, 'the later non-loopback row drops participation');
    assert.equal(logs.length, 1);
  });
});

// The ENGINE half — a function-valued `participant` gates capture, and the exposed
// `participant` field still reads back as a boolean for the route's `=== false` refusal check.
describe('a function-valued participant gates the credential engine', () => {
  function nodeWithParticipant(participant) {
    const db = makeDb();
    const groups = { google: makeGroupAdapter({ [ITEM]: { email: 'alice@example.test' } }), ai_keys: makeGroupAdapter() };
    const identity = makeIdentity('dev-a');
    let on = true;
    const engine = createPoolCredentials({
      db, adapters: groups, crypto: credCrypto,
      identity: { instanceId: 'dev-a', privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members: () => [], readSwitch: () => on, forward: async () => ({ ok: false, code: 'machine_unreachable' }),
      now: () => BASE_NOW, participant,
    });
    return { db, engine, setSwitch: (v) => { on = v; } };
  }

  test('participant: () => false never captures and the field reads back as false', async () => {
    const { db, engine } = nodeWithParticipant(() => false);
    await engine.capture();
    assert.equal(engine.participant, false, 'the exposed field is a boolean for the route refusal check');
    assert.equal(envelopeRows({ db }).length, 0, 'no envelopes sealed');
    assert.equal(localRows({ db }).length, 0, 'no local rows written');
  });

  test('participant: () => true captures normally; a flip to false stops the next pass', async () => {
    let flag = true;
    const { db, engine, setSwitch } = nodeWithParticipant(() => flag);
    setSwitch(true);
    await engine.capture();
    assert.equal(engine.participant, true);
    assert.ok(envelopeRows({ db }).length > 0, 'a participant seals the group');
    flag = false;
    await engine.capture();
    // capture() early-returns for a non-participant; the previously sealed envelopes are left as-is.
    assert.equal(engine.participant, false);
    assert.ok(envelopeRows({ db }).length > 0, 'the non-participant pass did not add or clear rows');
  });
});

// The SHARE SWITCH must survive the pool-config capture loop. The CTM settings store
// (`pool.share.<group>`) is the ONE source of truth (lib/pool-config-adapters.js `poolShareSwitch`)
// — turning the switch on writes the setting AND mirrors it onto the register, so the pool-config
// capture loop reads `true` back through its `poolShareSwitch` adapter and leaves the register alone.
//
// REGRESSION (the two-store clobber): with a register-ONLY write the capture loop read the (unset)
// setting as `false`, normalised it to `'false'` and OVERWROTE the register on the very next tick — the
// switch silently turned itself off and no envelope was ever sealed on any machine. This test drives a
// REAL `createPoolConfig` local pass with the REAL `createAdapters` over one shared db facade.
describe('the share switch is the settings store and survives one pool-config capture tick', () => {
  const { createPoolConfig } = require('../lib/pool-config');
  const { createAdapters } = require('../lib/pool-config-adapters');
  const registry = require('../lib/pool-config-registry');

  // A db in the shape the engines expect: every better-sqlite3 call delegates to the raw handle, and the
  // CTM settings store is a Map — the exact surface `poolShareSwitch` reads (`db.getSetting`) and writes
  // (`db.setSetting`), so a register-only write is reproduced faithfully.
  function makeDbFacade(raw) {
    const settings = new Map();
    const own = {
      settings,
      getSetting: (key, dflt) => (settings.has(key) ? settings.get(key) : dflt),
      setSetting: (key, value) => { settings.set(key, value); return value; },
      deleteSetting: (key) => { settings.delete(key); },
    };
    return new Proxy(own, {
      get(target, prop) {
        if (prop in target) return target[prop];
        const value = raw[prop];
        return typeof value === 'function' ? value.bind(raw) : value;
      },
      has(target, prop) { return prop in target || prop in raw; },
    });
  }

  function switchRegister(db) {
    const row = db.prepare('SELECT value_json FROM pool_config_registers WHERE key = ?').get('pool.share.google');
    return row ? row.value_json : undefined;
  }

  test('share on -> one real pool-config tick leaves the setting true, the register true and _isSwitchOn true', async () => {
    const db = makeDbFacade(makeDb());
    const identity = makeIdentity('dev-a');
    const groups = { google: makeGroupAdapter({ [ITEM]: { email: 'alice@example.test' } }), ai_keys: makeGroupAdapter() };
    const credentials = createPoolCredentials({
      db, adapters: groups, crypto: credCrypto,
      identity: { instanceId: 'dev-a', privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members: () => [], forward: async () => ({ ok: false, code: 'machine_unreachable' }),
      now: () => BASE_NOW, participant: true,
    });
    const adapters = createAdapters({ db, memdaOwnerWrite: async () => ({}), broadcastUiPrefs: () => {} });
    const poolConfig = createPoolConfig({
      db, registry, adapters, selfInstanceId: 'dev-a', machineRows: () => [],
      forward: async () => ({ ok: false, code: 'machine_unreachable' }), credentials,
      now: () => BASE_NOW, log: { warn() {}, info() {}, error() {} },
    });

    // The SETTINGS write is the source of truth and comes first; the register mirrors it.
    await credentials.setShare('google', true);
    assert.equal(db.settings.get('pool.share.google'), true, 'the settings store holds the switch');
    assert.equal(switchRegister(db), 'true', 'the register mirrors the setting');
    assert.equal(credentials.status().groups.find((g) => g.groupId === 'google').shared, true, '_isSwitchOn is true right after the write');

    // One REAL pool-config local capture pass over the SAME db.
    await poolConfig.tickLocal();

    // The capture loop must read the switch back as `true` (its `poolShareSwitch` adapter) — never clobber.
    assert.equal(db.settings.get('pool.share.google'), true, 'the tick did not clear the setting');
    assert.equal(switchRegister(db), 'true', 'the register still reads true after the tick (no clobber)');
    assert.equal(credentials.status().groups.find((g) => g.groupId === 'google').shared, true, '_isSwitchOn is still true after one tick');
  });

  test('the reverse: a register-only write (setting unset) is clobbered back to false by one tick', async () => {
    // This is the pre-fix write shape: the register says true, the settings store is empty. It is what
    // the capture loop used to see (and overwrite) every 15 s.
    const db = makeDbFacade(makeDb());
    const raw = db;
    raw.exec(`INSERT INTO pool_config_registers (key, value_json, store_json, rev, origin_instance_id, override, status)
              VALUES ('pool.share.google', 'true', 'true', 1, 'dev-a', 0, 'served')`);
    const adapters = createAdapters({ db, memdaOwnerWrite: async () => ({}), broadcastUiPrefs: () => {} });
    const identity = makeIdentity('dev-a');
    const credentials = createPoolCredentials({
      db, adapters: { google: makeGroupAdapter({ [ITEM]: { email: 'alice@example.test' } }), ai_keys: makeGroupAdapter() }, crypto: credCrypto,
      identity: { instanceId: 'dev-a', privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members: () => [], forward: async () => ({ ok: false, code: 'machine_unreachable' }), now: () => BASE_NOW, participant: true,
    });
    const poolConfig = createPoolConfig({
      db, registry, adapters, selfInstanceId: 'dev-a', machineRows: () => [],
      forward: async () => ({ ok: false, code: 'machine_unreachable' }), credentials,
      now: () => BASE_NOW, log: { warn() {}, info() {}, error() {} },
    });

    assert.equal(switchRegister(db), 'true', 'the register starts true (the pre-fix "setShare" state)');
    await poolConfig.tickLocal();
    // The bug: the loop reads the unset setting as false and rewrites the register.
    assert.equal(switchRegister(db), 'false', 'the register-only write is clobbered to false by the capture loop');
    assert.equal(credentials.status().groups.find((g) => g.groupId === 'google').shared, false, 'and _isSwitchOn flips off');
  });
});

// ── The per-machine Google state ───────────
//
// A machine's Google state comes from THAT machine's own account list, never from the hub's pool
// row count. The words are: using_shared > cant_use > own_account (>0) > no_account (===0) >
// unknown (null / missing). An earlier status() said `own_account` for any machine with zero pool
// items, so a machine with no Google account at all read "own account".
describe('the per-machine Google state is honest about own accounts', () => {
  const { createOwnAccountCounter, MACHINE_ONLY_PROVIDERS } = require('../lib/pool-credential-adapters');
  const quiet = { warn() {}, info() {}, error() {} };

  // A single-node pool with an injected own-account counter (the `ownAccounts` dependency).
  // `counter` (optional) replaces the plain reader — e.g. a spy with both `read()` and `collect()`.
  function makeNode(nodeId, { own = null, items = {}, switchOn = false, counter = null } = {}) {
    const identity = makeIdentity(nodeId);
    const engine = createPoolCredentials({
      db: makeDb(),
      adapters: { google: makeGroupAdapter(items), ai_keys: makeGroupAdapter() },
      crypto: credCrypto,
      identity: { instanceId: nodeId, privateKey: identity.privateKey, encKey: identity.encKey, memberKey: identity.memberKey, signDetached: identity.signDetached },
      members: () => [], forward: null, readSwitch: () => switchOn,
      ownAccounts: counter || { read: () => own },
      participant: true, now: () => BASE_NOW, log: quiet,
    });
    return { id: nodeId, engine, identity };
  }

  function googleSelf(engine, id) {
    return engine.status().groups.find((g) => g.groupId === 'google').machines.find((m) => m.instanceId === id);
  }

  function groupRow(engine, groupId, id) {
    return engine.status().groups.find((g) => g.groupId === groupId).machines.find((m) => m.instanceId === id);
  }

  // The own count is a GOOGLE-group fact — an `ai_keys` machine row must not carry it.
  test('ownAccounts rides only the google group rows, never ai_keys (self and swept member)', async () => {
    const fx = makeFixture({ ownAccountsOf: () => ({ google: 2, googleReauth: 1 }) });
    const H = fx.nodes.get('hub-h');
    const A = fx.nodes.get('box-a');

    const selfGoogle = groupRow(H.engine, 'google', 'hub-h');
    const selfAi = groupRow(H.engine, 'ai_keys', 'hub-h');
    assert.deepEqual(selfGoogle.ownAccounts, { google: 2, googleReauth: 1 }, 'the google self row carries the count');
    assert.equal(Object.prototype.hasOwnProperty.call(selfAi, 'ownAccounts'), false, `ai_keys self row: ${JSON.stringify(selfAi)}`);

    await H.engine.sweepMember(A.peerRow());
    const memberGoogle = groupRow(H.engine, 'google', 'box-a');
    const memberAi = groupRow(H.engine, 'ai_keys', 'box-a');
    assert.ok(memberGoogle && memberAi, 'both member rows exist after the sweep');
    assert.equal(Object.prototype.hasOwnProperty.call(memberGoogle, 'ownAccounts'), true, `google member row: ${JSON.stringify(memberGoogle)}`);
    assert.equal(Object.prototype.hasOwnProperty.call(memberAi, 'ownAccounts'), false, `ai_keys member row: ${JSON.stringify(memberAi)}`);
  });

  // The engine's tick (pool-config runs it immediately before the same pass's sweep) refreshes
  // the counter, so a member's snapshot carries a fresh count and not just the last owner read.
  test('tickLocal() collects the own-account counter before capturing', async () => {
    let collected = 0;
    const counter = {
      read: () => ({ google: 1, googleReauth: 0 }),
      collect: async () => { collected += 1; return { google: 1, googleReauth: 0 }; },
    };
    const { engine } = makeNode('self', { counter });
    await engine.tickLocal();
    assert.equal(collected, 1, 'tickLocal refreshed the counter once');
    assert.equal(googleSelf(engine, 'self').state, 'own_account');

    // A counter whose collect() throws must not fail the tick (the failure path of the call we added).
    const throwing = { read: () => ({ google: null, googleReauth: null }), collect: async () => { throw new Error('econnrefused'); } };
    const bad = makeNode('self', { counter: throwing });
    await bad.engine.tickLocal();
    assert.equal(googleSelf(bad.engine, 'self').state, 'unknown', 'a failed refresh leaves the unknown word');
  });

  test('self with 0 own accounts and no items reads no_account (never own_account)', () => {
    const { engine } = makeNode('self', { own: { google: 0, googleReauth: 0 } });
    const row = googleSelf(engine, 'self');
    assert.equal(row.state, 'no_account', `got ${JSON.stringify(row)}`);
    assert.deepEqual(row.ownAccounts, { google: 0, googleReauth: 0 });
  });

  test('self with 1 own account reads own_account', () => {
    const { engine } = makeNode('self', { own: { google: 1, googleReauth: 0 } });
    assert.equal(googleSelf(engine, 'self').state, 'own_account');
  });

  test('a swept member with ownAccounts.google=0 reads no_account; no ownAccounts reads unknown', async () => {
    const { engine: hub } = makeNode('hub-h', {});
    const peer = { instanceId: 'box-a', displayName: 'box-a', peer: makeIdentity('box-a').peer };
    const base = { instanceId: 'box-a', items: [], localEnvelopes: [], machineOnly: [] };
    const sweep = (snap) => hub.sweepMember(peer, { forward: async () => ({ ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(snap) }) });

    await sweep({ ...base, ownAccounts: { google: 0, googleReauth: 0 } });
    const zero = googleSelf(hub, 'box-a');
    assert.equal(zero.state, 'no_account', `got ${JSON.stringify(zero)}`);
    assert.deepEqual(zero.ownAccounts, { google: 0, googleReauth: 0 });

    await sweep({ ...base }); // an OLDER member sends no ownAccounts at all
    const missing = googleSelf(hub, 'box-a');
    assert.equal(missing.state, 'unknown', `got ${JSON.stringify(missing)}`);
  });

  test('an applied pool item reads using_shared regardless of the own count', async () => {
    const fx = makeFixture({ ownAccountsOf: (id) => (id === 'box-b' ? { google: 0, googleReauth: 0 } : { google: null, googleReauth: null }) });
    const H = fx.nodes.get('hub-h'); const A = fx.nodes.get('box-a'); const B = fx.nodes.get('box-b');
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    for (const n of fx.nodes.values()) n.switches.set('google', true);
    await A.engine.capture();
    await H.engine.sweepMember(A.peerRow());
    await H.engine.sweepMember(B.peerRow());
    assert.equal(localRows(B).find((r) => r.item_key === ITEM).provenance, 'pool', 'B holds the item from the pool');
    const row = googleSelf(B.engine, 'box-b');
    assert.equal(row.state, 'using_shared', `got ${JSON.stringify(row)}`);
    assert.deepEqual(row.ownAccounts, { google: 0, googleReauth: 0 });
  });

  test('the own-account counter excludes pool-imported accounts and splits reauth', async () => {
    assert.equal(MACHINE_ONLY_PROVIDERS.includes('google'), false, 'the counter is NOT a machine-only provider');
    const writer = async (pathname) => {
      assert.ok(pathname.endsWith('/gws/accounts'), pathname);
      return {
        accounts: [
          { email: 'own@example.test', tokenValid: true, reauthRequired: false },
          { email: 'own-reauth@example.test', tokenValid: false, reauthRequired: true },
          { email: 'pooled@example.test', tokenValid: true, reauthRequired: false, provenance: 'pool' },
          { email: 'pooled-reauth@example.test', tokenValid: false, reauthRequired: true, provenance: 'pool' },
        ],
      };
    };
    const counter = createOwnAccountCounter({ memdaOwnerWrite: writer });
    assert.deepEqual(counter.read(), { google: null, googleReauth: null }, 'no read before collect');
    assert.deepEqual(await counter.collect(), { google: 1, googleReauth: 1 }, 'only the non-pool accounts count');
    assert.deepEqual(counter.read(), { google: 1, googleReauth: 1 }, 'read() is the cached sync reader');
  });

  test('a failed / malformed accounts read answers nulls, never a throw', async () => {
    const thrown = createOwnAccountCounter({ memdaOwnerWrite: async () => { throw new Error('econnrefused'); } });
    assert.deepEqual(await thrown.collect(), { google: null, googleReauth: null });
    const malformed = createOwnAccountCounter({ memdaOwnerWrite: async () => ({ notAccounts: true }) });
    assert.deepEqual(await malformed.collect(), { google: null, googleReauth: null });
  });

  test('a malformed own count reads unknown, never a false word', () => {
    // A reader that answers a string, a negative, a float or a missing field must not become
    // own_account / no_account — `_ownCounts` normalizes a bad `google` to null → the `unknown`
    // word. A well-formed companion field (reauth 0) is still carried as the fact it is.
    const cases = [
      [{ google: '1', googleReauth: 0 }, { google: null, googleReauth: 0 }],
      [{ google: -1, googleReauth: 0 }, { google: null, googleReauth: 0 }],
      [{ google: 1.5, googleReauth: 0 }, { google: null, googleReauth: 0 }],
      [{}, { google: null, googleReauth: null }],
      [null, { google: null, googleReauth: null }],
    ];
    for (const [own, expected] of cases) {
      const { engine } = makeNode('self', { own });
      const row = googleSelf(engine, 'self');
      assert.equal(row.state, 'unknown', `own=${JSON.stringify(own)} → ${JSON.stringify(row)}`);
      assert.deepEqual(row.ownAccounts, expected, `own=${JSON.stringify(own)}`);
    }
  });

  test('a pool with NO counter dep reads unknown (the default reader)', () => {
    const engine = createPoolCredentials({
      db: makeDb(),
      adapters: { google: makeGroupAdapter(), ai_keys: makeGroupAdapter() },
      crypto: credCrypto,
      identity: (() => { const i = makeIdentity('self'); return { instanceId: 'self', privateKey: i.privateKey, encKey: i.encKey, memberKey: i.memberKey, signDetached: i.signDetached }; })(),
      members: () => [], forward: null, readSwitch: () => false,
      participant: true, now: () => BASE_NOW, log: quiet,
    });
    assert.equal(googleSelf(engine, 'self').state, 'unknown', 'no counter wired → never a claimed account');
  });

  test('a refusal outranks the own count', async () => {
    // A self row flagged cant_use with a non-empty own count: the refusal word still wins.
    const fx = makeFixture({ ownAccountsOf: () => ({ google: 1, googleReauth: 0 }) });
    const A = fx.nodes.get('box-a');
    A.switches.set('google', true);
    A.groups.google.store.set(ITEM, { email: 'alice@example.test' });
    await A.engine.capture();
    // Force a refusal status onto the local row (origin unknown → cant_use) while the count stays 1.
    await A.engine.applyIncoming([{ itemKey: ITEM, groupId: 'google', rev: BASE_NOW + 99, origin: 'ghost', tombstone: 0, wraps: {} }]);
    const row = googleSelf(A.engine, 'box-a');
    assert.equal(row.state, 'cant_use', `got ${JSON.stringify(row)}`);
    assert.equal(row.ownAccounts.google, 1, 'the count is still carried alongside the refusal word');
  });
});
