'use strict';

// The bottom-line reach matrix proved against REAL CTM processes — one configured pool, FOUR instances,
// and any ONE hub stopped.
//
// For every box B, the coordinator C and every hub
// H — B→C, C→B, B→H and H→B — with all hubs up and with each single hub down. "Free access" means
// REACH and AUTHENTICATION; the per-session read/exec approval ask stays, and it is granted as an
// EXPECTED step.
//
// Topology, all from tests/helpers/server-fixture.js `startServer`:
//
//   C   the coordinator: assignment.coordinatorIds[0]. A box of H1.
//   H1  a hub.
//   H2  a hub (role none — no hub of its own).
//   B   a box of H1.
//
// Each member advertises a relay origin with a NEUTRAL fixture label (`https://<label>.relay.test`),
// carried on its registry row's `peer.relayOrigins` so the ONE name resolver (lib/machine-labels.js
// via lib/machine-ref.js) accepts the relay label as well as the instance id, the display name and
// the word `coordinator`.
//
// WHAT THIS FILE PROVES, AND WHAT IT HONESTLY DOES NOT (read this before trusting a green run):
//
//   Proved, over REAL HTTP and the REAL dispatcher: the name space resolves (relay label, display
//   name, instance id, and the word `coordinator`) and the call REACHES the named instance and comes
//   back carrying its OWN instance id — with H1 stopped and with H2 stopped, on every lane the
//   dispatcher can pick. No fetch is stubbed and no handler is called directly.
//
//   NOT covered here, stated plainly rather than faked: the HUB-RELAY column — a box calling through
//   a CONNECTED hub's control link (lib/hub-bridge-relay-ops.js `relay.<op>` over the hub's WS
//   link). Opening a real control link needs a hub-side WebSocket create (the machinery
//   tests-integration/owner-asks-three-instance.test.js spends ~200 lines on), and this file does NOT
//   open one: no host here holds a control link, so the hub-relay lane is not exercised and the
//   matrix cells run on the direct lanes the dispatcher falls to instead. The live relay
//   column is covered by the coordinator-switch tests.
//
// Nothing is ever written inside the tree — every byte is under a per-run mkdtemp root.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
// The ONE assignment identity the directory wire gates compare against — the coordinator's
// own `validateMemberUpsert` digests the SAME object through this module, so the test never mirrors it.
const { assignmentDigest, canonicalAssignmentJson } = require('../lib/population-contract');
const { startServer } = require('../tests/helpers/server-fixture');
const { api, readInstanceId } = require('../tests/helpers/remote-pair');
// Shared peer-proof fixtures (the over-HTTP group): the manifest read, the roster push, the peer-dial
// signer and the header-carrying `api()` — one copy for every fixture that proves a pool identity.
const { apiWithHeaders } = require('../tests/helpers/peer-proof-fixture');
// A pool peer dial is PROVED by an Ed25519 signature over the exact request bytes, and
// the proof (hence the authenticated `peerInstanceId` the directory route reads) is `signRequest`'s —
// the SAME core lib/remote-machine-create/parts/02-peer-credential.js `_signedPeerHeaders` calls.
const { signRequest } = require('../lib/peer-sign');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// One shared pool secret, written into every data dir BEFORE boot. `members` names the tags,
// which are the instance ids (CTM_INSTANCE_ID is blank and the TAG is what each host mints).
const POOL_ID = 'wp4reachmatrix';
const POOL_TOKEN = `ctmpool1_${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
const TAG_C = 'wp4-coordinator';
const TAG_H1 = 'wp4-hub-one';
const TAG_H2 = 'wp4-hub-two';
const TAG_B = 'wp4-box-b';
const TAG_GHOST = 'wp4-ghost-member';
const ALL_TAGS = [TAG_C, TAG_H1, TAG_H2, TAG_B, TAG_GHOST];
const PEER_TOKENS = ALL_TAGS.map((tag) => `${tag}=${tag}-peer-token`).join(',');
// The id this process presents as the roster push's peer (keeps the loopback shortcut from shadowing
// the pool principal — see lib/auth-context.js resolveSyncPeerToken and the loopback note in the peer fixtures).
const SELF_PEER_ID = 'wp4-reach-matrix';

// Relay labels — the first DNS label of each member's advertised origin. NEUTRAL fixture names
// only (oss-isolation / privacy lints): nothing here names a real fleet machine.
const LABEL_C = 'wp4-coordinator';
const LABEL_H1 = 'wp4-hub-one';
const LABEL_H2 = 'wp4-hub-two';
const LABEL_B = 'wp4-box-b';
const ORIGIN_C = `https://${LABEL_C}.relay.test`;
const ORIGIN_H1 = `https://${LABEL_H1}.relay.test`;
const ORIGIN_H2 = `https://${LABEL_H2}.relay.test`;
const ORIGIN_B = `https://${LABEL_B}.relay.test`;
// Display names are distinct from the labels so a test can tell which step of the resolver matched.
const DISPLAY_C = 'Coordinator Box';
const DISPLAY_H1 = 'Hub One Box';
const DISPLAY_H2 = 'Hub Two Box';
const DISPLAY_B = 'Box Bravo';
const DISPLAY_GHOST = 'Ghost Member';

// The caller session every call is attributed to. No agent is ever spawned, so this suite seeds ONE
// `ctm_sessions` row per host — the local-session proof the COORDINATOR's local-origin lane needs
// (lib/hub-bridge-box.js createLocalSessionProof → S.dbModule.getStartupTask, the session's own row).
const CALLER_SESSION = 'c4c4c4c4-1111-4222-8333-44445555cc04';

const HOSTS = [TAG_C, TAG_H1, TAG_H2, TAG_B];

let tmpRoot = '';
const dirs = {};
const servers = {}; // tag -> handle
const ids = {}; // tag -> instance id
const keys = {}; // tag -> memberKey
const dials = {}; // tag -> non-loopback dial spelling the peer lane accepts

const TAG_LABEL = {
  [TAG_C]: [LABEL_C, ORIGIN_C, DISPLAY_C],
  [TAG_H1]: [LABEL_H1, ORIGIN_H1, DISPLAY_H1],
  [TAG_H2]: [LABEL_H2, ORIGIN_H2, DISPLAY_H2],
  [TAG_B]: [LABEL_B, ORIGIN_B, DISPLAY_B],
};

function writePoolFile(dir) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: ALL_TAGS,
  }, null, 2), { mode: 0o600 });
}

function hostEnv(tag) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_POLL_INTERVAL_MS: '600000',
  };
}

async function manifestIdentity(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && res.body.instanceId) || '');
  const memberKey = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  assert.ok(instanceId, `the manifest names the host's minted id: ${res.text.slice(0, 300)}`);
  assert.ok(memberKey, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey };
}

/**
 * ONE real roster push over the peer bearer — the same call a paired member makes. Each entry carries
 * the member's own manifest `peer` block, so its relay origin (hence its relay label) is persisted on
 * the receiving host's registry row (lib/api/machine-pool.js `rosterMembers`).
 */
async function pushRoster(server, members, revision = 1) {
  const res = await apiWithHeaders(server, 'POST', '/api/pool/roster', { version: { revision }, members }, {
    Authorization: `Bearer ${POOL_TOKEN}`,
    'X-CTM-Sync-Peer': SELF_PEER_ID,
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/**
 * The peer proof a real pool dial carries — the three RFC 9421 headers over the
 * EXACT bytes `apiWithHeaders` will send (`JSON.stringify(body)`, the same call), signed by `tag`'s
 * own identity (`dataDir`) with `keyid` = its instance id (the roster row `_rosterKeyFor` resolves).
 * This is what lib/remote-machine-create/parts/02-peer-credential.js `_signedPeerHeaders` builds on a
 * production dial, reached from lib/peer-transport.js `peerFetch`. Without it the auth wall mints a
 * principal with an empty `peerInstanceId` and the directory route refuses `directory_peer_required`.
 */
function signedPeerDialHeaders(method, pathname, body, { tag } = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  return signRequest({ method, path: pathname, body: payload, keyid: ids[tag] }, { dataDir: dirs[tag] });
}

/** ONE host's db file, found by TABLE — read-only unless a caller asks otherwise (no journal pragma). */
function hostDbFor(dataDir, table, { readonly = false } = {}) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    const db = new Database(file, { readonly, timeout: 5000 });
    const has = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (has) return db;
    db.close();
  }
  return null;
}

/**
 * Seed ONE session row — the local-session proof the coordinator's local-origin lane reads. That
 * proof is `S.dbModule.getStartupTask(id)` (server/init/13.js → db/parts/23-load-messages.js
 * `_taskForSession`: `SELECT * FROM startup_tasks WHERE ctm_session_id = ?`), so the durable row is
 * `startup_tasks`, not `ctm_sessions`. Both are written — the ask fixtures seed `ctm_sessions`, and a
 * real session has both — so whichever table a lane reads, the caller is present.
 */
function seedSession(dataDir, id, title) {
  const db = hostDbFor(dataDir, 'startup_tasks');
  assert.ok(db, `a startup_tasks table exists in ${dataDir}`);
  try {
    db.prepare('INSERT OR REPLACE INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, title, '', '[]', tmpRoot, '2026-11-01 01:00:00');
  } finally {
    db.close();
  }
  const sessions = hostDbFor(dataDir, 'ctm_sessions');
  if (!sessions) return;
  try {
    sessions.prepare('INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, 'claude', tmpRoot, tmpRoot, title, '2026-11-01 01:00:00', '2026-11-01 10:00:00');
  } finally {
    sessions.close();
  }
}

/** The wire call — one host's own loopback surface, `machine` naming a pool member. */
function callOn(server, machine, { op = 'machine.state', args = {} } = {}) {
  return api(server, 'POST', '/api/hub-bridge/call', { callerSessionId: CALLER_SESSION, op, args, machine });
}

/** A host's default trust. `always` is the shape the peer fixtures use for a pool member. */
async function setTrust(server, value) {
  const res = await api(server, 'PUT', '/api/hub-bridge/trust', { default: value });
  assert.equal(res.status, 200, `PUT /api/hub-bridge/trust {default:${value}}: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.body.default, value);
}

async function bootHost(tag) {
  dirs[tag] = path.join(tmpRoot, tag);
  fs.mkdirSync(dirs[tag], { recursive: true });
  writePoolFile(dirs[tag]);
  const server = await startServer({ dataDir: dirs[tag], env: hostEnv(tag), readyTimeoutMs: HANG_GUARD_MS });
  servers[tag] = server;
  const identity = await manifestIdentity(server);
  ids[tag] = identity.instanceId;
  keys[tag] = identity.memberKey;
  assert.equal(ids[tag], tag, `the minted id is the tag (CTM_INSTANCE_ID blank): ${identity.instanceId}`);
  // lib/hub-bridge-peer.js refuses every loopback row url, and the fixture binds loopback — so
  // the row's dial address is the wildcard literal (the same listener, a spelling the peer guard does not drop).
  dials[tag] = `http://0.0.0.0:${server.port}`;
  seedSession(dirs[tag], CALLER_SESSION, `wp4 caller on ${tag}`);
  return server;
}

/** The registry row each OTHER member holds for `tag` — id, display name, dial, key and relay origin. */
function rowFor(tag) {
  return { instanceId: ids[tag], displayName: TAG_LABEL[tag][2], url: dials[tag], urls: [dials[tag]], peer: { memberKey: keys[tag], relayOrigins: [TAG_LABEL[tag][1]] } };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-reach-matrix-'));
  for (const tag of HOSTS) await bootHost(tag);
  assert.equal(new Set(HOSTS.map((tag) => ids[tag])).size, HOSTS.length, 'the four hosts are distinct machines');

  // Every host learns every OTHER member from the roster: a row with the other's own url + peer block.
  for (const tag of HOSTS) {
    const members = HOSTS.filter((other) => other !== tag).map(rowFor);
    await pushRoster(servers[tag], members);
  }
  // The trust default admits a caller the callee has never exchanged a link with. A later test
  // flips ONE host to `ask` on purpose and grants the ask.
  for (const tag of HOSTS) await setTrust(servers[tag], 'always');

  // The configured population: coordinator = C, on every member (a name the assignment names must be
  // a KNOWN id — lib/population-configuration.js `knownIds()` is this machine plus verified registry
  // rows, which the roster push above just wrote).
  for (const tag of HOSTS) {
    const res = await api(servers[tag], 'PUT', '/api/population-assignment', {
      expectedRevision: 0,
      assignment: { poolId: POOL_ID, authorityId: 'wp4-reach-matrix', revision: 1, coordinatorIds: [ids[TAG_C]] },
    });
    assert.equal(res.status, 200, `PUT /api/population-assignment on ${tag}: ${res.status} ${res.text.slice(0, 400)}`);
    assert.equal(res.body.assignment.coordinatorIds[0], ids[TAG_C], `${tag} pins C as coordinator`);
  }
});

after(async () => {
  for (const tag of Object.keys(servers)) {
    const server = servers[tag];
    if (server && typeof server.stop === 'function') await server.stop();
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

/** Restart a stopped host on its OWN data dir and port (identity, rows and keys come back from disk). */
async function restartHost(tag) {
  const server = await startServer({ dataDir: dirs[tag], port: servers[tag].port, env: hostEnv(tag), readyTimeoutMs: HANG_GUARD_MS });
  servers[tag] = server;
  const identity = await manifestIdentity(server);
  assert.equal(identity.instanceId, ids[tag], `${tag} came back with the same minted id`);
  await setTrust(server, 'always');
  return server;
}

/** With everything up, B reaches C by the word `coordinator` and by C's relay label. */
test('all up: B → C by "coordinator" and by C\'s relay label', async () => {
  for (const name of ['coordinator', LABEL_C, DISPLAY_C, ids[TAG_C]]) {
    const res = await callOn(servers[TAG_B], name);
    assert.equal(res.body.ok, true, `B → C by '${name}': ${JSON.stringify(res.body).slice(0, 400)}`);
    assert.equal(res.body.result.instanceId, ids[TAG_C], `the snapshot came from C when named '${name}'`);
  }
});

/** An op that needs a per-session approval answers `hub_grant_required`; the grant is an
 *  expected step, after which the SAME call answers C's instance id. */
test('the per-session approval answers hub_grant_required, then the granted retry reaches C', async () => {
  // The callee's policy is the one that asks: flip C to the shipped `ask` default for this case.
  await setTrust(servers[TAG_C], 'ask');
  try {
    const asked = await callOn(servers[TAG_B], LABEL_C);
    assert.equal(asked.body.ok, false, `expected an ask, got: ${JSON.stringify(asked.body).slice(0, 400)}`);
    assert.equal(asked.body.error.code, 'hub_grant_required', `the ask is the named code: ${JSON.stringify(asked.body).slice(0, 400)}`);
    assert.ok(String(asked.body.error.tier || '').length, 'the ask names its tier');

    // The SAME grant API the existing three-instance tests use: the owner's answer, once.
    const granted = await api(servers[TAG_C], 'POST', '/api/hub-bridge/grants', {
      machineId: ids[TAG_B], callerSessionId: CALLER_SESSION, tier: asked.body.error.tier || 'read', always: true,
    });
    assert.equal(granted.status, 200, `POST /api/hub-bridge/grants: ${granted.status} ${granted.text.slice(0, 400)}`);

    const retried = await callOn(servers[TAG_B], LABEL_C);
    assert.equal(retried.body.ok, true, `the granted retry reaches C: ${JSON.stringify(retried.body).slice(0, 400)}`);
    assert.equal(retried.body.result.instanceId, ids[TAG_C]);
  } finally {
    await setTrust(servers[TAG_C], 'always');
  }
});

/** With H1 STOPPED, B (whose hub is gone) and H2 (a hub) both reach C by label and by
 *  the word `coordinator`. Stopping is the fixture's own `stop()`, never a stray kill. */
test('with H1 stopped: B → C and H2 → C by label and by "coordinator"', async () => {
  await servers[TAG_H1].stop();
  servers[TAG_H1] = { ...servers[TAG_H1], stopped: true };
  try {
    for (const [who, tag] of [['B', TAG_B], ['H2', TAG_H2]]) {
      for (const name of ['coordinator', LABEL_C]) {
        const res = await callOn(servers[tag], name);
        assert.equal(res.body.ok, true, `${who} → C by '${name}' with H1 stopped: ${JSON.stringify(res.body).slice(0, 400)}`);
        assert.equal(res.body.result.instanceId, ids[TAG_C], `${who} reached C by '${name}'`);
      }
    }
  } finally {
    await restartHost(TAG_H1);
  }
});

/** With H1 stopped, an unknown name is `machine_unknown` listing C's alias and its coordinator
 *  mark; naming SELF is `relay_target_is_caller`. */
test('with H1 stopped: unknown name lists C\'s alias; naming self is relay_target_is_caller', async () => {
  await servers[TAG_H1].stop();
  servers[TAG_H1] = { ...servers[TAG_H1], stopped: true };
  try {
    const unknown = await callOn(servers[TAG_B], 'wp4-nobody-nowhere');
    assert.equal(unknown.body.ok, false, 'an unknown name is refused');
    assert.equal(unknown.body.error.code, 'machine_unknown', `the refusal is machine_unknown: ${JSON.stringify(unknown.body).slice(0, 400)}`);
    assert.match(unknown.body.error.message, new RegExp(LABEL_C), 'the refusal lists C\'s relay alias');
    assert.match(unknown.body.error.message, /\[coordinator\]/, 'the refusal marks C as the coordinator');

    const self = await callOn(servers[TAG_B], ids[TAG_B]);
    assert.equal(self.body.ok, false, 'naming self is refused');
    assert.equal(self.body.error.code, 'relay_target_is_caller', `naming self: ${JSON.stringify(self.body).slice(0, 400)}`);
  } finally {
    await restartHost(TAG_H1);
  }
});

/**
 * The bottom-line matrix, ONE table-driven test, one row per cell. Each cell runs
 * `machine.state` on the named instance and asserts the ANSWERING instance id, so a failure names the
 * cell. Two passes — H1 stopped and H2 stopped — with each host restarted between passes.
 */
test('the reach matrix, one row per cell, with H1 stopped then with H2 stopped', async () => {
  // Pass 1: H1 stopped. cells B→C, C→B, B→H2, H2→B.
  await servers[TAG_H1].stop();
  servers[TAG_H1] = { ...servers[TAG_H1], stopped: true };
  try {
    const cells = [
      ['with H1 stopped: B → C', TAG_B, TAG_C, LABEL_C],
      ['with H1 stopped: C → B', TAG_C, TAG_B, ids[TAG_B]],
      ['with H1 stopped: B → H2', TAG_B, TAG_H2, LABEL_H2],
      ['with H1 stopped: H2 → B', TAG_H2, TAG_B, ids[TAG_B]],
    ];
    for (const [label, from, to, name] of cells) {
      const res = await callOn(servers[from], name);
      assert.equal(res.body.ok, true, `${label}: ${JSON.stringify(res.body).slice(0, 500)}`);
      assert.equal(res.body.result.instanceId, ids[to], `${label}: the snapshot came from ${to}`);
    }
  } finally {
    await restartHost(TAG_H1);
  }

  // Pass 2: H2 stopped (H1 back up). cells B→C, C→B, B→H1, H1→B.
  await servers[TAG_H2].stop();
  servers[TAG_H2] = { ...servers[TAG_H2], stopped: true };
  try {
    const cells = [
      ['with H2 stopped: B → C', TAG_B, TAG_C, 'coordinator'],
      ['with H2 stopped: C → B', TAG_C, TAG_B, LABEL_B],
      ['with H2 stopped: B → H1', TAG_B, TAG_H1, LABEL_H1],
      ['with H2 stopped: H1 → B', TAG_H1, TAG_B, LABEL_B],
    ];
    for (const [label, from, to, name] of cells) {
      const res = await callOn(servers[from], name);
      assert.equal(res.body.ok, true, `${label}: ${JSON.stringify(res.body).slice(0, 500)}`);
      assert.equal(res.body.result.instanceId, ids[to], `${label}: the snapshot came from ${to}`);
    }
  } finally {
    await restartHost(TAG_H2);
  }
});

/** A cell that cannot be reached (a member with no address and no key — the unenrolled-
 *  member shape) is asserted as a NAMED refusal, never skipped. */
test('the unenrolled-member cells are named refusals, not skips', async () => {
  // (1) The "no address on any machine" cell, as a caller SEES it: a member the local registry cannot
  // name at all is refused `machine_unknown`, and the refusal lists the members it CAN name. (A roster
  // push cannot even carry a member with no url — db/parts/14-record-sync.js skips it — which is why
  // an addressless member is simply not in the name space.)
  const unknown = await callOn(servers[TAG_B], 'wp4-z9examplex');
  assert.equal(unknown.body.ok, false, `an addressless member is refused: ${JSON.stringify(unknown.body).slice(0, 400)}`);
  assert.equal(unknown.body.error.code, 'machine_unknown', 'the refusal is the named machine_unknown');
  assert.ok(String(unknown.body.error.message || '').includes('no pool member matches'), 'the refusal names the lookup');

  // (2) The "no key on the coordinator" cell: a registry row that EXISTS but carries no member key and
  // an address nothing listens on. The name resolves; the call is refused with a NAMED reach code —
  // never silently skipped. `0.0.0.0:1` has nothing bound, so the dial refuses at once (no hang).
  await pushRoster(servers[TAG_B],
    [{ instanceId: TAG_GHOST, displayName: DISPLAY_GHOST, url: 'http://0.0.0.0:1', urls: ['http://0.0.0.0:1'], peer: { memberKey: '', relayOrigins: [] } }],
    2);
  const res = await callOn(servers[TAG_B], DISPLAY_GHOST);
  assert.equal(res.body.ok, false, `a keyless, unreachable member is refused: ${JSON.stringify(res.body).slice(0, 500)}`);
  assert.equal(typeof res.body.error.code, 'string', 'the refusal carries a named code');
  assert.ok(res.body.error.code.length, 'the refusal code is non-empty');
  assert.ok(String(res.body.error.message || '').length, 'the refusal carries a message');
  // The name RESOLVED (the refusal is about reach, not the name): an id the registry does not hold
  // would answer machine_unknown, which this must not be.
  assert.notEqual(res.body.error.code, 'machine_unknown', `the ghost name resolves, the refusal is about reach: ${JSON.stringify(res.body).slice(0, 400)}`);
});

/* ------------------------------------------------------------------------------------------------
 * The TWO cells that prove
 * the coordinator ISSUES the credentials members reach each other with, in the real four-process pool
 *
 *   One cell proves the coordinator issues the row (hence the `peer.memberKey`) a member needs to
 *     reach another member: B has LOST a hub's row but still lists it as a pool member, so the hub's
 *     frame is admitted by an ASK to the coordinator — B looks the row up, WRITES it, then verifies the
 *     signature with the issued key. Without the ask the same call is `401 peer_sig_unknown_key`.
 *   The other proves the coordinator writes a member row and POKES its members, so B pulls the new
 *     row — and its credential — well inside the 300 s pull that was the only path before.
 *
 * Both run after the wildcard-roster-replace cell, where a legacy full-replace roster push left B holding only the unenrolled
 * ghost row and shrank B's pool membership to [ghost] (lib/api/machine-pool.js handleRosterPost).
 * `restoreB()` puts B back the way before() left it, and each test asserts that before going on.
 * ---------------------------------------------------------------------------------------------- */

const POKE_MEMBER_ID = 'wp4-poke-member';
const POKE_MEMBER_NAME = 'Poke Member';
// A wildcard dial literal, the SAME spelling this file's other rows carry (lib/hub-bridge-peer.js
// refuses a loopback ROW url). It is not a loopback url, so `_applyLearnedRows` keeps it; nothing is
// bound on port 1, so the coordinator's own fan-out failure for this row is harmless (logged once).
const POKE_MEMBER_URL = 'http://0.0.0.0:1';

/** The assignment before() pinned on every host — the object every directory wire gate digests. */
function pinnedAssignment() {
  return { poolId: POOL_ID, authorityId: 'wp4-reach-matrix', revision: 1, coordinatorIds: [ids[TAG_C]] };
}

/** One host's OWN roster revision, read from its machine-pool.json — the input to the `isNewer` fence. */
function rosterRevisionOn(tag) {
  const parsed = JSON.parse(fs.readFileSync(path.join(dirs[tag], 'machine-pool.json'), 'utf8'));
  return Number((parsed.roster && parsed.roster.revision) || 0);
}

/** A host's machine-pool.json membership set — the address book `isMember` (`_isPoolMember`) reads. */
function poolMembersOn(tag) {
  const parsed = JSON.parse(fs.readFileSync(path.join(dirs[tag], 'machine-pool.json'), 'utf8'));
  return Array.isArray(parsed.members) ? parsed.members.map(String) : [];
}

/** ONE registry row on a host, by table — read-only unless a caller asks otherwise. */
function machineRowOn(tag, instanceId, { readonly = true } = {}) {
  const db = hostDbFor(dirs[tag], 'machines', { readonly });
  assert.ok(db, `${tag} holds a machines table in ${dirs[tag]}`);
  try {
    return db.prepare('SELECT instance_id, display_name, peer_json FROM machines WHERE instance_id = ?').get(instanceId) || null;
  } finally {
    db.close();
  }
}

/**
 * A full-replace push can leave B to [ghost] alone. Re-push C/H1/H2's rows to B at a revision
 * NEWER than the one B holds (so `isNewer` applies them), re-assert the `always` trust before() set,
 * then assert B's membership holds all three again before a caller goes on.
 */
async function restoreB() {
  await pushRoster(servers[TAG_B], [rowFor(TAG_C), rowFor(TAG_H1), rowFor(TAG_H2)], rosterRevisionOn(TAG_B) + 1);
  await setTrust(servers[TAG_B], 'always');
  const members = poolMembersOn(TAG_B);
  for (const tag of [TAG_C, TAG_H1, TAG_H2]) {
    assert.ok(members.includes(ids[tag]), `B's pool membership holds ${tag} again: [${members.join(', ')}]`);
  }
}

/**
 * The learn case: the row a hub is reached by is one the COORDINATOR issued. B is made
 * to forget H2's row ONLY — H2 stays in B's pool membership, which is what `_learnKey`'s `_isPoolMember`
 * gate requires (lib/api/hub-bridge-peer.js), and the registry read behind `_keyFor` is per-call with no
 * cache. The next frame H2 sends is then admitted only if B asks the pinned coordinator for the row,
 * writes it and verifies the signature with the issued key; the failure would be `401 peer_sig_unknown_key`.
 * `_learnKey` keeps a 60 s negative cache, so this first call is the real one and is never retried.
 */
test('B learns a hub\'s key from the coordinator after losing its row', async () => {
  await restoreB();

  const writer = hostDbFor(dirs[TAG_B], 'machines', { readonly: false });
  assert.ok(writer, `B holds a machines table in ${dirs[TAG_B]}`);
  let removed = 0;
  try {
    removed = Number(writer.prepare('DELETE FROM machines WHERE instance_id = ?').run(ids[TAG_H2]).changes);
  } finally {
    writer.close();
  }
  assert.equal(removed, 1, 'B\'s row for H2 was removed');
  assert.equal(machineRowOn(TAG_B, ids[TAG_H2]), null, 'B no longer holds H2\'s row');
  assert.ok(poolMembersOn(TAG_B).includes(ids[TAG_H2]), 'B still lists H2 as a pool member (the ask gate)');

  const res = await callOn(servers[TAG_H2], ids[TAG_B]);
  assert.equal(res.body.ok, true, `H2 → B with H2's key learned from the coordinator: ${JSON.stringify(res.body).slice(0, 500)}`);
  assert.equal(res.body.result.instanceId, ids[TAG_B], 'the answering instance is B');

  // The ask WROTE the issued row: B holds H2 again, with the coordinator-issued member key.
  const learned = machineRowOn(TAG_B, ids[TAG_H2]);
  assert.ok(learned, 'B holds H2\'s row again (the learned row was written)');
  assert.equal(JSON.parse(learned.peer_json).memberKey, keys[TAG_H2], 'the learned row carries H2\'s member key');
});

/**
 * The poke case: the coordinator says "the directory moved" instead of waiting for the
 * member's 5-minute pull. C (the configured primary) writes one member row over the real member route,
 * which bumps the roster revision and fans out a row-less poke; B's own conditional read then writes
 * the new row. The assertion is B's OWN machines table holding the member, polled well inside 300 s.
 */
test('the coordinator\'s poke makes B pull the new member row', async () => {
  await restoreB();

  // The digest is the SAME one lib/population-directory.js `validateMemberUpsert` compares against,
  // computed by the module itself over the object before() pinned — never mirrored here.
  const assignment = pinnedAssignment();
  assert.ok(canonicalAssignmentJson(assignment).includes(String(ids[TAG_C])), 'the pinned assignment names C as its coordinator');

  // (1) The write: a member announcement from a source C already holds as a verified, enabled row (H1).
  const memberBody = {
    v: 1,
    targetInstanceId: ids[TAG_C],
    assignmentDigest: assignmentDigest(assignment),
    member: { instanceId: POKE_MEMBER_ID, displayName: POKE_MEMBER_NAME, urls: [POKE_MEMBER_URL], rev: 5 },
  };
  const posted = await apiWithHeaders(servers[TAG_C], 'POST', '/api/pool/directory/member', memberBody, {
    Authorization: `Bearer ${POOL_TOKEN}`,
    'X-CTM-Sync-Peer': ids[TAG_H1],
    ...signedPeerDialHeaders('POST', '/api/pool/directory/member', memberBody, { tag: TAG_H1 }),
  });
  assert.equal(posted.status, 200, `POST /api/pool/directory/member on C: ${posted.status} ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, `the member row was applied on C: ${posted.text.slice(0, 400)}`);

  // (2) The material write bumped C's roster revision, so C (primary) pokes every member (~2 s
  // coalesce) and B runs its own read. Poll B's OWN db with waitFor's default hang guard (a hang
  // guard, not a verdict — test-timing-lint TM-5); the poke lands in single-digit seconds, far inside
  // the 300 s pull, so a row that appears is the poke, not the cadence.
  //
  // B files the pulled member in TWO surfaces that are written by different paths: the `machines`
  // sqlite row (`machineRowOn`) and the on-disk `machine-pool.json` membership set (`poolMembersOn`).
  // The membership file can trail the row by a tick under load, so the wait below requires BOTH and
  // the assertions under it are then the proof rather than a second, unwaited race (2026-11-27 flake:
  // the row was found and the membership assertion on the next line failed).
  const row = await waitFor(() => {
    const found = machineRowOn(TAG_B, POKE_MEMBER_ID);
    if (!found || String(found.display_name) !== POKE_MEMBER_NAME) return false;
    return poolMembersOn(TAG_B).includes(POKE_MEMBER_ID) ? found : false;
  }, { intervalMs: 500, label: `B pulls ${POKE_MEMBER_ID} and files it in its pool membership` });

  assert.equal(String(row.display_name), POKE_MEMBER_NAME, 'B pulled the new member with its display name');
  assert.ok(poolMembersOn(TAG_B).includes(POKE_MEMBER_ID), 'B added the learned member to its pool membership');
});
