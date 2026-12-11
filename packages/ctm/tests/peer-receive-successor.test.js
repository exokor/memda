'use strict';

// The RECEIVE-side successor proof HINTS a successor — it never re-keys one.
//
// The bug: a pool member re-minted its CTM instance id but kept its Ed25519 member key, and signs peer
// requests with `keyid = its NEW id`. The receiver resolves the key BY ID (`lib/peer-sign.js`
// `_rosterKeyFor` -> the `machines` roster), which still pins the caller under the OLD id, so the lookup
// answers '' and the proof fails `unknown_key`.
//
// The failure: the receive prover re-keyed the winners row to the SIGned key id with no
// shape, lineage or claim check, so a key id equal to a member's own Ed25519 key
// renamed that member's row on two hubs. The fix makes the receive side HINT ONLY: a single winner is honoured
// as a hint (the request proceeds as the winner's OLD id and a pinned-channel PROBE is scheduled), and
// nothing is ever written. The PROBE side (`lib/machine-successor.js` `rekeyOrMismatch`) stays the ONE
// writer.
//
//   - keyid == a member's OWN key (base64 and base64url) -> refused keyid_malformed (a key id is
//     never a well-formed instance id), writing nothing; the machines table, machine_id_aliases
//     and the pool member list are byte-for-byte unchanged.
//   - keyid 'ctm-new-1' + `x-ctm-sync-peer: ctm-new-1`, signed by A's key -> admitted with
//     provenInstanceId === A.oldId and exactly ONE scheduled probe of A.oldId (hintedId 'ctm-new-1').
//   - keyid 'ctm-new-1' + `x-ctm-sync-peer: ctm-other` -> refused successor_hint_invalid.
//   - two candidate rows prove -> no proof, no write, no probe.
//   - CTM_PEER_RECEIVE_SUCCESSOR=0 -> today's `unknown_key`, nothing probed or written.
//   - the nonce is recorded once; a replay of the same request is refused replay.
//
// Tier: unit. No listen(), no real db: the leaf is driven directly (`peerIdentity.verifyPeerRequest`)
// and the roster/pool modules are stubbed through the module cache. The Ed25519 key is REAL (a temp
// data dir). The probe is an injected spy (`_setProbeNowForTests`), so no network is dialled.

// @test-inputs: ../lib/peer-sign.js ../lib/peer-identity.js ../lib/machine-successor.js ../lib/machine-identity-continuity.js ../lib/machine-pool.js ../lib/instance-id-shape.js ../lib/env-flags.js ../lib/auth-context.js ../lib/api/hub-bridge-demand.js ../lib/hub-bridge-demand.js ../lib/hub-bridge.js ../lib/machine-registry/state.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const peerIdentity = require('../lib/peer-identity');
const { PEER_SIG_CODES, PEER_PROOF_CODES } = require('../lib/peer-sign');
const { resolveAuthContext } = require('../lib/auth-context');
const demand = require('../lib/hub-bridge-demand');
const machineSuccessor = require('../lib/machine-successor');
// The leaf state object lib/hub-bridge-peer.js binds `renameTrustEntry` onto. The member-key
// tests bind a recording double here and assert the hint-only receive path never renames a trust entry.
const machineRegistryState = require('../lib/machine-registry/state');

const POOL_MOD_PATH = require.resolve('../lib/machine-pool.js');
const DB_OWNER_PATH = require.resolve('../db-owner-client.js');

const POOL_TOKEN = 'ctmpool1_receive.secret';
const SELF = 'hub-self';
const OLD_ID = 'machine-old';
const NEW_ID = 'ctm-new-1';
const OTHER_ID = 'machine-other';

let identityDir = '';
let identity = null;

test.before(() => {
  identityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-receive-successor-'));
  fs.chmodSync(identityDir, 0o700);
  identity = peerIdentity.loadMemberIdentity({ dataDir: identityDir });
  assert.ok(identity && identity.memberKey, 'fixture: the caller has a member key');
});

test.after(() => {
  peerIdentity._resetForTests();
  try { fs.rmSync(identityDir, { recursive: true, force: true }); } catch { /* expected: an already-removed temp dir */ }
});

test.beforeEach(() => {
  peerIdentity._resetForTests();
  // Never leave a bound trust writer on the shared state object.
  delete machineRegistryState.renameTrustEntry;
});
test.afterEach(() => { delete machineRegistryState.renameTrustEntry; });

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

/** RFC 4648 base64url of `value` — `+`->`-`, `/`->`_`, no padding. */
function b64url(value) {
  return String(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** One machines row, the shape the roster reads (`instanceId`, `enabled`, `peer.memberKey`). */
function machineRow(instanceId, over = {}) {
  return {
    instanceId, displayName: instanceId, enabled: 1, url: `http://${instanceId}.invalid`,
    urls: [`http://${instanceId}.invalid`], health: 'reachable', healthDetail: '', lastSeenAt: 0,
    peer: { memberKey: identity.memberKey }, ...over,
  };
}

/** The pool + owner-store doubles the prover reads, plus the call log the tests assert on. */
function makeWorld({ rows = [], members = [] } = {}) {
  const store = new Map();
  for (const row of rows) store.set(row.instanceId, { ...row });
  const memberSet = new Set(members);
  const calls = [];
  const pool = {
    isMember: (id) => memberSet.has(String(id)),
    isCurrent: () => true,
    poolId: () => 'pool-1',
    verify: () => true,
    noteAck: () => {},
    hasPool: () => true,
    renameMember: async (fromId, toId) => {
      calls.push(['renameMember', fromId, toId]);
      if (memberSet.has(fromId)) { memberSet.delete(fromId); memberSet.add(toId); }
      return [...memberSet];
    },
  };
  const db = {
    calls,
    listMachineRows() { calls.push(['listMachineRows']); return [...store.values()].map((row) => ({ ...row })); },
    async upsertMachineRow(row) { calls.push(['upsertMachineRow', row.instanceId]); store.set(row.instanceId, { ...row }); return 1; },
    async deleteMachineRow(instanceId) { calls.push(['deleteMachineRow', instanceId]); return store.delete(instanceId) ? 1 : 0; },
    // The durable alias surface, kept OFF `calls`, so the write-set assertions stay byte-exact.
    aliases: [],
    hubRoleStoreMutate(op, args = {}) {
      if (op === 'aliasRecord') {
        const row = { priorId: String(args.priorId), successorId: String(args.successorId), proof: String(args.proof || 'probe'), provenAt: Number(args.at) || 0 };
        const existing = this.aliases.find((alias) => alias.priorId === row.priorId);
        if (existing) Object.assign(existing, row); else this.aliases.push(row);
        return { ok: true, alias: row, replayed: false };
      }
      if (op === 'aliasList') return { ok: true, aliases: this.aliases.map((alias) => ({ ...alias })) };
      if (op === 'successorRekey') return { ok: true, changed: { responsibilities: [], coordinator: false, hubRole: false } };
      return { ok: true };
    },
  };
  // `trust` records any hub-bridge trust rename the prover path reaches. The merged hint-only prover
  // never renames trust (it only schedules the pinned probe), so the member-key tests assert it stays empty.
  return { store, memberSet, pool, db, calls, trust: [] };
}

/** Install the pool/owner-store doubles in the module cache for the whole (possibly async) body. */
async function withPeerModules(world, fn) {
  const stubs = {
    [POOL_MOD_PATH]: { TOKEN_PREFIX: 'ctmpool1_', getMachinePool: () => world.pool },
    [DB_OWNER_PATH]: world.db,
  };
  const saved = new Map();
  for (const [file, exports] of Object.entries(stubs)) {
    saved.set(file, require.cache[file]);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  }
  try {
    return await fn();
  } finally {
    for (const [file, prev] of saved) { if (prev) require.cache[file] = prev; else delete require.cache[file]; }
  }
}

/** The three signature headers of one request, signed with `keyid`. */
function signedHeaders({ keyid = NEW_ID, nonce = 'nonce-1' } = {}) {
  return peerIdentity.signRequest(
    { method: 'POST', path: demand.DEMAND_PATH, body: '{}', keyid, nonce },
    { dataDir: identityDir },
  );
}

/** A raw request the leaf can prove (pool bearer + signature headers). `claimed` sets the peer header. */
function wallRequest({ keyid = NEW_ID, nonce = 'nonce-1', claimed } = {}) {
  const headers = { authorization: `Bearer ${POOL_TOKEN}`, 'content-type': 'application/json', ...signedHeaders({ keyid, nonce }) };
  if (claimed !== undefined) headers['x-ctm-sync-peer'] = claimed;
  return { method: 'POST', url: demand.DEMAND_PATH, headers };
}

/** A probe spy: records `(instanceId, options)` and resolves. */
function probeSpy() {
  const calls = [];
  return { calls, fn: async (id, options) => { calls.push([id, options]); return { ok: true }; } };
}

/** Prove a request, await the hint it dispatched, both inside the module stubs. Returns the proof. */
function proveAndSettle(world, req, probe) {
  return withPeerModules(world, async () => {
    peerIdentity._setProbeNowForTests(probe ? probe.fn : null);
    const proof = peerIdentity.verifyPeerRequest(req, {});
    await peerIdentity._receiveRekeyPendingForTests();
    return proof;
  });
}

/** Capture `console.log` lines emitted while `fn` runs (the prover's own sink when no `log` is bound). */
async function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (line) => { lines.push(String(line)); };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

/** The writes a world saw (row/membership writes, never the roster read). */
const writes = (world) => world.calls.filter((call) => call[0] !== 'listMachineRows');
const UNKNOWN_KEY = PEER_PROOF_CODES[PEER_SIG_CODES.UNKNOWN_KEY];

/**
 * A FRESH copy of lib/peer-sign.js with NOTHING registered into it (no roster key provider, no
 * successor prover) — the process's real singleton is left untouched. It lets a test prove the leaf's
 * fail-closed direction without unregistering the hooks the rest of this file relies on.
 */
function freshPeerSign() {
  const file = require.resolve('../lib/peer-sign.js');
  const saved = require.cache[file];
  delete require.cache[file];
  try {
    return require('../lib/peer-sign.js');
  } finally {
    require.cache[file] = saved;
  }
}

// ---------------------------------------------------------------------------------------------
// A key id that is a member's OWN key is refused, and nothing is written
// ---------------------------------------------------------------------------------------------

test('keyid == member A\'s own key is refused keyid_malformed, writing nothing', async () => {
  for (const keyid of [identity.memberKey, b64url(identity.memberKey)]) {
    const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
    const probe = probeSpy();
    const proof = await proveAndSettle(world, wallRequest({ keyid, claimed: keyid, nonce: `ownkey-${keyid.length}` }), probe);

    assert.equal(proof.ok, false, `a member-key-shaped key id is never a successor: ${keyid}`);
    assert.equal(proof.code, UNKNOWN_KEY, 'the refusal is the original unknown_key');
    assert.deepEqual(probe.calls, [], 'no probe is scheduled for a refused hint');
    assert.deepEqual(writes(world), [], 'nothing was written');
    assert.deepEqual([...world.store.keys()], [OLD_ID], 'the machines table is unchanged');
    assert.deepEqual(world.db.aliases, [], 'no machine_id_aliases edge was written');
    assert.deepEqual([...world.memberSet], [OLD_ID], 'the pool member list is unchanged');
  }
});

test('the claim-mismatch refusal logs the exact hint_refused line', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  // A member-key-shaped keyid is refused EARLIER, silently (the `keyid_malformed` guard);
  // `successor_hint_invalid` now belongs to the CLAIM mismatch alone, and this is its exact log line.
  const lines = await captureLogs(() => proveAndSettle(
    world, wallRequest({ keyid: NEW_ID, claimed: OTHER_ID, nonce: 'log-refused' }), probe,
  ));
  assert.deepEqual(lines, [
    `[machine-relearn] machine=${OLD_ID} outcome=hint_refused reason=successor_hint_invalid via=receive`,
  ]);
});

// ---------------------------------------------------------------------------------------------
// A well-formed, claimed, proved successor is HINTED (admitted as the OLD id) and probed
// ---------------------------------------------------------------------------------------------

test('a claimed successor id is admitted as the OLD id and schedules exactly one probe', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'hint-1' }), probe);

  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.equal(proof.proven, true, 'the wall proved the caller from the member key');
  assert.equal(proof.provenInstanceId, OLD_ID, 'the proven identity is the WINNER row, i.e. the OLD id');
  assert.deepEqual(probe.calls, [[OLD_ID, { reason: 'receive_hint', hintedId: NEW_ID }]], 'exactly one probe of the winner row');

  // The receive side wrote NOTHING: no row move, no alias, no membership rename.
  assert.deepEqual(writes(world), [], 'the receive side never writes');
  assert.deepEqual([...world.store.keys()], [OLD_ID], 'the machines row is still the OLD id');
  assert.deepEqual(world.db.aliases, [], 'no machine_id_aliases edge');
  assert.deepEqual([...world.memberSet], [OLD_ID], 'the pool member list is unchanged');
});

test('the honoured hint logs the exact hint line', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const lines = await captureLogs(() => proveAndSettle(
    world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'log-hint' }), probe,
  ));
  assert.deepEqual(lines, [`[machine-relearn] machine=${OLD_ID} outcome=hint hinted=${NEW_ID} via=receive`]);
});

// ---------------------------------------------------------------------------------------------
// A key id that disagrees with the caller's own claim is refused
// ---------------------------------------------------------------------------------------------

test('a key id the caller does not claim is refused successor_hint_invalid', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: OTHER_ID, nonce: 'claim-mismatch' }), probe);

  assert.equal(proof.ok, false, 'a key id that contradicts the claimed id is no hint');
  assert.equal(proof.code, UNKNOWN_KEY);
  assert.deepEqual(probe.calls, [], 'no probe is scheduled');
  assert.deepEqual(writes(world), []);
  assert.deepEqual([...world.memberSet], [OLD_ID]);
});

test('a missing claim (no x-ctm-sync-peer / x-ctm-forwarded-by) is refused too', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, nonce: 'no-claim' }), probe);

  assert.equal(proof.ok, false);
  assert.equal(proof.code, UNKNOWN_KEY);
  assert.deepEqual(probe.calls, []);
  assert.deepEqual(writes(world), []);
});

test('x-ctm-forwarded-by is the fallback claim when x-ctm-sync-peer is absent', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const req = wallRequest({ keyid: NEW_ID, nonce: 'forwarded-1' });
  req.headers['x-ctm-forwarded-by'] = NEW_ID;
  const proof = await proveAndSettle(world, req, probe);

  assert.equal(proof.ok, true, 'the one-hop forwarded-by header is an accepted claim');
  assert.equal(proof.provenInstanceId, OLD_ID);
  assert.deepEqual(probe.calls, [[OLD_ID, { reason: 'receive_hint', hintedId: NEW_ID }]]);
  assert.deepEqual(writes(world), []);
});

// ---------------------------------------------------------------------------------------------
// THROUGH THE AUTH WALL — the consumer gap (peer-sign carries `hintedId`; auth-context admits
// the hinted claim as the proven OLD id and never answers `peer_id_mismatch` for it)
// ---------------------------------------------------------------------------------------------
//
// The leaf tests above pin the PROOF object; these drive the same request through the REAL auth wall
// (`resolveAuthContext`, the call `server/parts/11-authorize-ws.js` makes), so the CONSUMER is pinned
// too: an honest re-minted box signs `keyid = NEW` and sends `X-CTM-Sync-Peer: NEW`, and the wall must
// admit it as the row's OLD id (grants and roster lookups key on the pinned row) with no mismatch.

/** The REAL auth wall, the same call `server/parts/11-authorize-ws.js` makes. */
function wallProve(req) {
  return resolveAuthContext(req, new URL(`http://${SELF}.test:3556${demand.DEMAND_PATH}`), {
    config: {}, env: {}, getAuthToken: () => POOL_TOKEN, isLocalhost: () => false,
  });
}

/** Prove through the wall, then await the hint it dispatched, all inside the module stubs. */
async function wallProveAndSettle(world, req, probe) {
  return withPeerModules(world, async () => {
    peerIdentity._setProbeNowForTests(probe ? probe.fn : null);
    const ctx = wallProve(req);
    await peerIdentity._receiveRekeyPendingForTests();
    return ctx;
  });
}

test('AUTH WALL (a): a claimed successor is admitted as the OLD id, hinted NEW, one probe, no mismatch', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'wall-hint-1' }), probe);

  assert.equal(ctx.authenticated, true, JSON.stringify(ctx));
  assert.equal(ctx.proven, true, 'the caller is proved from the winner row key');
  assert.equal(ctx.provenInstanceId, OLD_ID, 'the principal is the WINNER row id, never the signed one');
  assert.equal(ctx.peerInstanceId, OLD_ID, 'grants and roster lookups key on the pinned OLD row');
  assert.equal(ctx.hintedId, NEW_ID, 'the id the caller signed rides the principal as a hint');
  assert.notEqual(ctx.provenIdentityMismatch, true, 'a claim equal to the hint is NOT a peer_id_mismatch');
  assert.equal(ctx.source, 'machine-pool');
  assert.deepEqual(probe.calls, [[OLD_ID, { reason: 'receive_hint', hintedId: NEW_ID }]], 'exactly one probe of the winner row');
  assert.deepEqual(writes(world), [], 'the auth wall itself writes nothing');
  assert.deepEqual([...world.memberSet], [OLD_ID], 'the pool member list is unchanged');
});

test('AUTH WALL (b): keyid NEW with a DIFFERENT claim is refused the hint (no proof, no probe, no write)', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: OTHER_ID, nonce: 'wall-mismatch-1' }), probe);

  // The prover refuses the hint (claim != keyid), so nothing is proved and no probe is scheduled. The
  // valid pool bearer still authenticates the box as an anonymous member, exactly as for an unsigned
  // caller — but it is never admitted under any id it named.
  assert.notEqual(ctx.proven, true, 'a key id that disagrees with the claim proves no identity');
  assert.equal(ctx.provenInstanceId, '', 'no proven id');
  assert.deepEqual(probe.calls, [], 'no probe is scheduled');
  assert.deepEqual(writes(world), []);
  assert.deepEqual([...world.store.keys()], [OLD_ID]);
});

test('AUTH WALL (c): keyid == A\'s own member key proves no identity and writes nothing', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const ctx = await wallProveAndSettle(
    world, wallRequest({ keyid: identity.memberKey, claimed: identity.memberKey, nonce: 'wall-ownkey-1' }), probe,
  );

  assert.notEqual(ctx.proven, true, 'a member-key-shaped key id proves no identity');
  assert.notEqual(ctx.provenInstanceId, identity.memberKey, 'the key id is never a proven identity');
  assert.deepEqual(probe.calls, [], 'no probe');
  assert.deepEqual(writes(world), [], 'nothing written');
  assert.deepEqual([...world.store.keys()], [OLD_ID], 'the machines row is untouched');
  assert.deepEqual(world.db.aliases, [], 'no alias edge');
});

test('AUTH WALL (d): an ordinary known-id signed call is unchanged (proven as itself, no hint)', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: OLD_ID, claimed: OLD_ID, nonce: 'wall-known-1' }), probe);

  assert.equal(ctx.authenticated, true, JSON.stringify(ctx));
  assert.equal(ctx.proven, true);
  assert.equal(ctx.provenInstanceId, OLD_ID);
  assert.equal(ctx.peerInstanceId, OLD_ID);
  assert.equal(ctx.hintedId, '', 'an ordinary proof carries no hint');
  assert.deepEqual(probe.calls, [], 'no escalation => no probe');
  assert.deepEqual(writes(world), []);
});

test('AUTH WALL: a claim that matches NEITHER the proven id nor the hint is still peer_id_mismatch', async () => {
  // The ordinary proof path (keyid is a KNOWN row id), so the ordinary mismatch rule is reached: the
  // claim names a third id, which is neither the proven OLD id nor any hint. Still refused.
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: OLD_ID, claimed: OTHER_ID, nonce: 'wall-mismatch-2' }), probe);

  assert.equal(ctx.authenticated, false, JSON.stringify(ctx));
  assert.equal(ctx.source, 'machine-pool-peer-id-mismatch');
  assert.equal(ctx.provenIdentityMismatch, true);
  assert.equal(ctx.provenInstanceId, OLD_ID, 'the proof is recorded on the refusal');
  assert.equal(ctx.hintedId, '', 'an ordinary proof carries no hint');
  assert.deepEqual(probe.calls, []);
  assert.deepEqual(writes(world), []);
});

// ---------------------------------------------------------------------------------------------
// Two candidates prove => ambiguous, no write, no probe
// ---------------------------------------------------------------------------------------------

test('two distinct rows proving the same request are ambiguous and write nothing', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID), machineRow(OTHER_ID)], members: [OLD_ID, OTHER_ID] });
  const probe = probeSpy();
  const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'ambiguous-1' }), probe);

  assert.equal(proof.ok, false, 'an ambiguous proof is not a proof');
  assert.equal(proof.code, UNKNOWN_KEY);
  assert.deepEqual(probe.calls, []);
  assert.deepEqual(writes(world), []);
  assert.deepEqual([...world.store.keys()].sort(), [OLD_ID, OTHER_ID], 'both rows are untouched');
});

// ---------------------------------------------------------------------------------------------
// A non-member / disabled row is never a candidate
// ---------------------------------------------------------------------------------------------

test('rows that are disabled or not current pool members are never candidates', async () => {
  const world = makeWorld({
    rows: [
      machineRow(OLD_ID, { enabled: 0 }),                 // disabled, though a member
      machineRow(OTHER_ID),                               // enabled, but NOT a member
      machineRow('keyless', { peer: { memberKey: '' } }), // member, but pins no key
    ],
    members: [OLD_ID, 'keyless'],
  });
  const probe = probeSpy();
  const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'nocandidate-1' }), probe);

  assert.equal(proof.ok, false);
  assert.equal(proof.code, UNKNOWN_KEY, "today's refusal, unchanged");
  assert.deepEqual(probe.calls, []);
  assert.deepEqual(writes(world), []);
});

// ---------------------------------------------------------------------------------------------
// The kill switch
// ---------------------------------------------------------------------------------------------

test("CTM_PEER_RECEIVE_SUCCESSOR=0 restores today's behaviour and writes nothing", async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const saved = process.env.CTM_PEER_RECEIVE_SUCCESSOR;
  process.env.CTM_PEER_RECEIVE_SUCCESSOR = '0';
  try {
    const proof = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'flagoff-1' }), probe);
    assert.equal(proof.ok, false);
    assert.equal(proof.code, UNKNOWN_KEY, 'the flag off keeps the exact unknown_key refusal');
    assert.deepEqual(probe.calls, [], 'nothing is probed');
    assert.deepEqual(writes(world), [], 'no write at all');
  } finally {
    if (saved === undefined) delete process.env.CTM_PEER_RECEIVE_SUCCESSOR;
    else process.env.CTM_PEER_RECEIVE_SUCCESSOR = saved;
  }
});

// ---------------------------------------------------------------------------------------------
// The nonce is recorded once; a replay is refused
// ---------------------------------------------------------------------------------------------

test('the nonce is recorded once and a replay of the same request is refused replay', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const probe = probeSpy();
  const first = await proveAndSettle(world, wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'replay-1' }), probe);
  assert.equal(first.ok, true, 'the first request is admitted (as the OLD id)');

  // The SAME nonce on a fresh request object is a replay: the escalation's record-verify reaches the
  // nonce cache and refuses replay — never a second probe.
  const probesBefore = probe.calls.length;
  const proof = await withPeerModules(world, async () => {
    peerIdentity._setProbeNowForTests(probe.fn);
    const p = peerIdentity.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'replay-1' }), {});
    await peerIdentity._receiveRekeyPendingForTests();
    return p;
  });
  assert.equal(proof.ok, false);
  assert.equal(proof.code, PEER_PROOF_CODES[PEER_SIG_CODES.REPLAY], 'a replayed nonce is refused, not re-proven');
  assert.equal(probe.calls.length, probesBefore, 'a replay schedules no probe');
  assert.deepEqual(writes(world), []);
});

// ---------------------------------------------------------------------------------------------
// A keyid that IS a member key can never be a successor id (the re-mint regression)
// ---------------------------------------------------------------------------------------------
//
// The bug: a sender signed with an EMPTY keyid, and lib/peer-sign.js `signRequest` put the sender's
// base64 SPKI member key in `keyid`. The prover proved the request with an enabled member row's stored
// key and treated the KEY as that machine's SUCCESSOR id, re-keying the row (and its alias / pool
// membership / pointers) to a public key. Every later call naming the real id then found no key.
// The prover must refuse a keyid that is not a well-formed instance id WITHOUT scanning candidates,
// writing a row or recording an alias — in BOTH the raw base64 shape and the `-`/`_`-normalised one.

test('a keyid that IS a base64 SPKI member key refuses keyid_malformed and writes nothing', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { world.trust.push([fromId, toId]); return true; };

  // This test proves through the AUTH WALL (`resolveAuthContext`) — the same path the
  // AUTH WALL (a)/(b) cases use — so the refusal ctx carries the normalised `provenInstanceId: ''`.
  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: identity.memberKey, nonce: 'keyid-raw-1' }));

  assert.equal(ctx.proven, false, 'a member key is not an instance id');
  assert.equal(ctx.provenInstanceId, '', 'no identity is proven from a key-shaped keyid');
  assert.equal(world.store.has(OLD_ID), true, 'the genuine row was never re-keyed');
  assert.deepEqual(writes(world), [], 'nothing was written');
  assert.deepEqual(world.db.aliases, [], 'no alias was recorded');
  assert.deepEqual(world.trust, [], 'no trust entry was renamed');
});

test('a keyid in the `-`/`_`-normalised base64url shape is refused too', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { world.trust.push([fromId, toId]); return true; };
  // The machines-row writer collapses `+`/`/`/`=` to `-`; the prover must refuse that shape as well
  // (it holds no `+`/`/`/`=` at all, so only the de-normalised prefix check catches it).
  const normalised = identity.memberKey.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.doesNotMatch(normalised, /[+/=]/, 'fixture: the normalised form carries no raw base64 punctuation');

  const ctx = await wallProveAndSettle(world, wallRequest({ keyid: normalised, nonce: 'keyid-url-1' }));

  assert.equal(ctx.proven, false, 'the normalised key is still not an instance id');
  assert.equal(world.store.has(OLD_ID), true, 'the genuine row was never re-keyed');
  assert.deepEqual(writes(world), [], 'nothing was written');
  assert.deepEqual(world.db.aliases, [], 'no alias was recorded');
});

// ---------------------------------------------------------------------------------------------
// Fail-closed leaf — nothing registered must keep today's refusal, and a throwing prover is a refusal
// ---------------------------------------------------------------------------------------------

test('fail-closed: with NO successor prover registered, an unknown keyid keeps unknown_key', () => {
  const fresh = freshPeerSign();
  const proof = fresh.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'unregistered-1' }), {});
  assert.equal(proof.ok, false);
  assert.equal(proof.code, fresh.PEER_PROOF_CODES[fresh.PEER_SIG_CODES.UNKNOWN_KEY], "today's refusal, byte for byte");
});

test('fail-closed: a THROWING successor prover is an unknown_key, never a pass', () => {
  const fresh = freshPeerSign();
  fresh.setSuccessorProver(() => { throw new Error('boom'); });
  const proof = fresh.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'throwing-1' }), {});
  assert.equal(proof.ok, false);
  assert.equal(proof.code, fresh.PEER_PROOF_CODES[fresh.PEER_SIG_CODES.UNKNOWN_KEY]);
});

test('candidate attempts never touch the replay cache: recordNonce:false verifies the same nonce twice', () => {
  const headers = signedHeaders({ nonce: 'multi-1' });
  const attempt = () => peerIdentity.verifyRequest({
    method: 'POST', path: demand.DEMAND_PATH, headers, keyFor: () => identity.memberKey,
    now: Date.now(), digestFromHeader: true, recordNonce: false,
  });
  assert.equal(attempt().ok, true);
  assert.equal(attempt().ok, true, 'a second candidate attempt is not a replay');
});

// ---------------------------------------------------------------------------------------------
// Negative cache — a keyid that found no candidate is not retried for 60 s
// ---------------------------------------------------------------------------------------------

test('negative cache: a no-candidate keyid is not re-scanned for 60 s, then is', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [] }); // A proves nothing (not a member)
  const scans = () => world.calls.filter((call) => call[0] === 'listMachineRows').length;

  const t0 = 1_700_000_000_000;
  await withPeerModules(world, () => { peerIdentity.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'neg-1' }), { now: t0 }); });
  const afterFirst = scans();
  assert.ok(afterFirst >= 1, 'the first attempt scanned the roster');

  await withPeerModules(world, () => { peerIdentity.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'neg-2' }), { now: t0 + 30_000 }); });
  assert.equal(scans(), afterFirst, 'inside the 60 s window the keyid is not re-scanned');

  await withPeerModules(world, () => { peerIdentity.verifyPeerRequest(wallRequest({ keyid: NEW_ID, claimed: NEW_ID, nonce: 'neg-3' }), { now: t0 + 61_000 }); });
  assert.ok(scans() > afterFirst, 'after the window the scan is attempted again');
});

// ---------------------------------------------------------------------------------------------
// The RETAINED writer (`rekeyOnReceive`) — its contract is still pinned even though the receive
// prover no longer calls it. It re-keys the row, the pool membership and hub-bridge trust.
// ---------------------------------------------------------------------------------------------

test('writer contract: rekeyOnReceive writes upsert -> delete -> member and logs via=receive', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const logs = [];
  const result = await withPeerModules(world, () => machineSuccessor.rekeyOnReceive(
    machineRow(OLD_ID), NEW_ID, { deps: { db: world.db }, machinePool: world.pool, log: (line) => logs.push(line) },
  ));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(
    world.calls.filter((call) => typeof call[1] === 'string'),
    [['upsertMachineRow', NEW_ID], ['deleteMachineRow', OLD_ID], ['renameMember', OLD_ID, NEW_ID]],
    'the row is upserted first, deleted second, and the membership renamed',
  );
  assert.deepEqual(logs, [`[machine-relearn] machine=${OLD_ID} outcome=renamed successor=${NEW_ID} via=receive`]);
});

test('writer contract: rekeyOnReceive REFUSES a member-key-shaped successor (successor_id_malformed)', async () => {
  const world = makeWorld({ rows: [machineRow(OLD_ID)], members: [OLD_ID] });
  const result = await withPeerModules(world, () => machineSuccessor.rekeyOnReceive(
    machineRow(OLD_ID), identity.memberKey, { deps: { db: world.db }, machinePool: world.pool },
  ));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'successor_id_malformed');
  assert.deepEqual(writes(world), [], 'the refused re-key wrote nothing');
  assert.deepEqual([...world.store.keys()], [OLD_ID]);
});
