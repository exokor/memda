'use strict';

// The STATIC-STABILITY proof
// for the box-to-box DIRECT peer lane — TWO real CTM instances, A and B, and NO hub instance at all.
//
// Topology. A and B are two real servers (tests/helpers/server-fixture.js `startServer`), each with
// its own data dir, its own minted instance id (`CTM_INSTANCE_TAG`) and its own Ed25519 member key
// (lib/peer-identity.js, minted on first use inside each host's data dir). They are joined into ONE
// pool by writing the SAME `machine-pool.json` into both data dirs before boot, and then each is told
// about the other with a real `POST /api/pool/roster` push carrying the other's OWN manifest `peer`
// block — so A knows B's member key and address from its own registry, exactly as a paired member
// does. NO coordinator runs (`coordinatorIds` names nothing here: neither host has a configured
// population assignment, and lib/hub-bridge-box.js `_isCoordinator()` fails closed to `false`), and NO
// hub instance exists at all.
//
// What it proves:
//   POST A/api/hub-bridge/call {callerSessionId, op, args, machine:'Peer Box B'} — `machine.state`,
//          `exec`, `fs.read` and `fs.put` (2 chunks, a > 160 KiB file) all come back from B, and the
//          file lands in B's own hub-inbox.
//   B's OWN hub-bridge audit (`<B dataDir>/hub-bridge-audit.jsonl`) carries one row per executed
//          call with `machineId` = A's instance id AND `lane: 'peer'` — the marker the dispatcher sets
//          (lib/hub-bridge.js) and the real sink writes (lib/hub-bridge-access.js `audit()`). The first
//          integration run of this file found the sink dropping the marker; the fix is in this change.
//   With B STOPPED the same call answers `peer_unreachable` (hub 'down'), never
//          `hub_unreachable: no hub control link`.
//   A signed request replayed byte-for-byte to B/api/hub-bridge/peer is refused 401
//          `peer_sig_replay` the second time.
//   A restarted on the SAME data dir (still no hub) reaches B — rows and keys came from disk.
//
// THE ONE FIXTURE DEPARTURE, stated up front: the row url is `http://0.0.0.0:<port>`, not
// `http://127.0.0.1:<port>`. lib/hub-bridge-peer.js `peerCandidates` drops every loopback
// spelling — `localhost`, `*.localhost`, `127.*`, `::1` — because the row a box holds for a SIBLING is
// the HUB's ssh forward (a `*.localhost` name), and dialling it would be a dead forward.
// This fixture binds its servers on loopback (tests/helpers/server-fixture.js pins `CTM_HOST=127.0.0.1`),
// so a loopback row url would leave the peer lane with ZERO candidates and the call would never leave
// lib/hub-bridge-peer.js. The wildcard literal is the same listener reached by a spelling the loopback filter does not
// filter and lib/peer-transport.js does not refuse (it is not a private-LAN IPv4, so the plaintext
// credential rule does not apply): the request still arrives at B's real handler, over real
// HTTP, carrying A's real signature. Everything else — identity, key, pool secret, signature, audit —
// is the production path.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { api } = require('../tests/helpers/remote-pair');
const { signRequest } = require('../lib/peer-identity');
// Shared peer-proof fixtures (the over-HTTP group); the module also loads lib/peer-identity, already
// required just above, so this adds no new side effect.
const { apiWithHeaders } = require('../tests/helpers/peer-proof-fixture');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// `ctmpool1_<poolId>.<secret>` — one shared secret, written into both data dirs before boot.
const POOL_ID = 'peerbox234567';
const POOL_TOKEN = `ctmpool1_${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
// Two distinct minted identities: the manifest id is `CTM_INSTANCE_ID || CTM_INSTANCE_TAG`.
const TAG_A = 'peer-direct-box-a';
const TAG_B = 'peer-direct-box-b';
// A and B run on the same host, so their default display name (the hostname) is not unique: each is
// given an operator label BEFORE it is pushed into the other's roster, so `machine` names one row.
const DISPLAY_A = 'Peer Box A';
const DISPLAY_B = 'Peer Box B';
// Flake, pinned here. The fixture used to push these
// labels while each box's OWN manifest published the shared hostname (e.g. `build-host-01` — neither box has a
// machine-self name), so the ~15 s machine-registry sweep on A re-labelled its row for B from B's
// identity-proved manifest name ("the peer owns its name",
// lib/machine-registry/parts/01-probe-agent.js:1080-1102) and `machine: 'Peer Box B'` began refusing
// `machine_unknown ... (members: build-host-01)`. Whether that tick landed before or after the call was
// decided by host load and by the restart — that is the flake. Each box therefore BOOTS
// publishing the very label the fixture pushes and resolves by, so manifest, roster push and
// resolution agree (the production shape: a real peer's push carries its own manifest name) and the
// sweep has no name to write.
const NAME_ENV_A = Object.freeze({ CTM_EXECUTION_HOST_DISPLAY_NAME: DISPLAY_A });
const NAME_ENV_B = Object.freeze({ CTM_EXECUTION_HOST_DISPLAY_NAME: DISPLAY_B });
// The caller session the calls are attributed to. The peer lane needs no local-session proof (the
// callee attributes the caller by the SIGNATURE, and lib/hub-bridge-box.js checks `localSession` only
// on its local-origin lane), so a uuid the caller host has never seen is the honest shape here.
const CALLER_SESSION_ID = 'deadbeef-1111-4222-8333-444455556666';
// A file over the 160 KiB chunk size (lib/hub-bridge-put-op.js PUT_CHUNK_BYTES) ⇒ 2 chunks.
const PUT_CHUNK_BYTES = 160 * 1024;
// The id this process presents as the push's peer (`X-CTM-Sync-Peer`). The pool branch of
// lib/auth-context.js `resolveSyncPeerToken` resolves the BEARER, not this id; the header's only job
// here is to keep the loopback shortcut from shadowing the pool principal.
const SELF_PEER_ID = 'box-peer-direct-self';
const PUT_NAME = 'peer-direct-payload.bin';
const READ_FILE_NAME = 'only-on-box-b.txt';
const READ_FILE_TEXT = 'direct peer read\n';

// ---------------------------------------------------------------------------------------------
// The ASK LEGS:
// the two session-ask ops ride the SAME program peer transport this file
// already proves for `machine.state`/`exec`/`fs.*` — no hub, no relay, no new wire.
//
// The ask surface needs a caller identity and its runtime bearer, so each box is booted with
// CTM_TOKEN (lib/runtime-goal-api.js#resolveRuntimeGoalToken: the ask doors' `requireRuntimeBearer`),
// and each box is given its own `ctm_sessions` row (the durable half of the ask facts —
// lib/api/session-asks.js#defaultSessionFacts reads `sessionExistsIn` over exactly this table).
//
// THE ONE FIXTURE LIMITATION, stated up front: "live" for the drain's liveness gate is the runtime
// map (server-state.js#getSession), and this suite never spawns an agent — the hermetic guard blocks
// every coding-agent binary — so neither box has a session the DRAIN considers live. That is what
// makes the ask legs deterministic (the target is "gone" the moment the row is written) and it is
// why the reply is issued through B's OWN reply door the instant B has taken the ask: the row is
// still `queued`/`delivered` then, and the door is the real producer of the `ask.settle` outbox row
// (lib/program/session-asks.js#replyAsk → #enqueueAskSettleOutbox).
//
// B's OWN DRAIN then carries that row home — the production path, end to end: the row is
// claimed by the 2 s tick, lib/program/events.js#deliverOutOfBand hands it to
// lib/program/events-remote.js#deliverAskSettle, and that calls the real sendToMachine over the real
// peer lane into A's real /api/hub-bridge/peer route. No test hand-builds the settle frame on that leg
// (settleFrameFromB says which two assertions still do, and why). Both halves of the path used to be
// broken — see that docblock and the wiring pin in tests/program-peer-transport.test.js.
// ---------------------------------------------------------------------------------------------
const RUNTIME_TOKEN = 'box-peer-runtime-bearer';
// The asker runs on A, the target on B — one row each, in each box's own `ctm_sessions`.
const ASKER_A = 'a5a5a5a5-1111-4222-8333-44445555aa01';
const TARGET_B = 'b5b5b5b5-1111-4222-8333-44445555bb02';
// The deadline: the origin's own grace is a registered flag, read at CALL time, so a test can
// shrink it (lib/program/session-asks.js#settleGraceMs) instead of waiting the 2-minute default.
const ASK_SETTLE_GRACE_MS = 1_000;
// Both boxes boot with the ask surface's runtime bearer and the shrunk origin grace.
const ASK_ENV = Object.freeze({
  CTM_TOKEN: RUNTIME_TOKEN,
  CTM_ASK_SETTLE_GRACE_MS: String(ASK_SETTLE_GRACE_MS),
});
// This fixture is about the hub-bridge PEER lanes, not pool configuration. A box with a roster row
// answers `isHub() === true`, so its pool-config / pool-credentials PARTICIPANT loops sweep the other
// box (lib/pool-config.js `TICK_MS`; server/init/09.js passes `participant: !flags.ctmDevInstance()`).
// That background fan-out is harmless until a test MUTATES an owner config (step 2's coordinator pin
// below writes the population assignment): the change-kick then makes the loop dial a member's
// `GET /api/pool/config`, whose read is not a row in tests/request-zone-baseline.json — so the file
// fails its request-zone assert intermittently, on whatever test happens to be running. Booting both
// boxes as NON-PARTICIPANTS (`CTM_DEV_INSTANCE=1`; lib/env-flags.js `ctmDevInstance`, whose only two
// consumers are these two participant flags) removes that unrelated background loop while leaving the
// peer-lane topology this file exercises untouched.
const NON_PARTICIPANT_ENV = Object.freeze({ CTM_DEV_INSTANCE: '1' });

let tmpRoot = '';
let dirA = '';
let dirB = '';
let serverA = null;
let serverB = null;
let idA = '';
let idB = '';
let keyA = '';
let keyB = '';
let dialA = '';
let dialB = '';
let sourcePath = '';

/**
 * One host's manifest identity: its minted instance id, the member key it advertises, and the
 * display name its OWN manifest publishes (the label the registry sweep reads back — NAME_ENV_A/B).
 * Read over the host's own loopback API — the same document the roster push carries.
 */
async function manifestIdentity(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && res.body.instanceId) || '');
  const memberKey = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  const displayName = String((res.body && res.body.executionHost && res.body.executionHost.displayName) || '');
  assert.ok(instanceId, `the manifest names the host's minted id: ${res.text.slice(0, 300)}`);
  assert.ok(memberKey, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey, displayName };
}

/** ONE host's OWN hub-bridge audit file (JSONL), oldest first — the target keeps its own record. */
function readAuditRows(dataDir) {
  const file = path.join(dataDir, 'hub-bridge-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // expected: a torn tail line (a read that raced an append) is not a row
    }
  }
  return rows;
}

/**
 * The rows of that file that describe an EXECUTED call, oldest first. The same file also carries the
 * store's own LIFECYCLE rows — every one of them `kind`-marked (the boot hydrate's
 * `{kind:'grants_restore'}` from lib/hub-bridge-ttl-grants.js, a gate `{kind:'refusal'}`, an
 * owner `{kind:'decide'}`/`{kind:'grant'}`). They ride `audit()` (lib/hub-bridge-access.js) but
 * record no call, so an executed row is exactly the one that carries no `kind` at all.
 */
function executedRows(dataDir) {
  return readAuditRows(dataDir).filter((row) => row.kind === undefined);
}

/**
 * One real roster push, over the peer bearer — the same call a paired member makes. The body is
 * the receiving host's own membership set (less itself), and each entry carries the member's own
 * manifest `peer` block, which is what `replaceRosterMachines` persists into `machines.peer_json`.
 */
async function pushRoster(server, members) {
  const res = await apiWithHeaders(server, 'POST', '/api/pool/roster', { version: { revision: 1 }, members }, {
    Authorization: `Bearer ${POOL_TOKEN}`,
    // (packages/shared/request-provenance.js isLoopbackRequest): a loopback request that PRESENTS a sync
    // credential is authenticated as the peer it claims, never as the loopback principal (whose
    // scopes are read/respond/create/admin/sync — no `peer-control`, so `/api/pool/*` refuses it
    // `peer_only`). This header is what the production push (lib/remote-machine-create.js
    // buildPeerControlHeaders) sends.
    'X-CTM-Sync-Peer': SELF_PEER_ID,
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/** The ask wire call: the box's own loopback surface, `machine` naming a pool member. */
function callOnBox(server, body) {
  return api(server, 'POST', '/api/hub-bridge/call', { callerSessionId: CALLER_SESSION_ID, ...body });
}

// --- Ask legs: this box's own files, read/written the way the other two-instance fixtures do --

/**
 * ONE booted box's own database file, found by TABLE (core.db today, task-manager.db before the
 * domain split) — the same reader tests-integration/cross-machine-session-context.test.js uses.
 * Read-only unless a caller asks otherwise, and never given a journal-mode pragma.
 */
function boxDbFor(dataDir, table, { readonly = false } = {}) {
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

/** One `ctm_sessions` row on ONE box — the durable half of the ask facts. */
function seedSession(dataDir, id, title) {
  const db = boxDbFor(dataDir, 'ctm_sessions');
  assert.ok(db, `a ctm_sessions table exists in ${dataDir}`);
  try {
    db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, 'claude', tmpRoot, tmpRoot, title, '2026-11-01 01:00:00', '2026-11-01 01:10:00');
  } finally {
    db.close();
  }
}

/** The rows one box wrote for a kind, oldest first, payload parsed (`program_events` — the outbox). */
function eventRows(dataDir, kind) {
  const db = boxDbFor(dataDir, 'program_events', { readonly: true });
  if (!db) return [];
  try {
    return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  } finally {
    db.close();
  }
}

/**
 * Move ONE ask row's own deadline into the past. `expires_in_min` has a 1-minute FLOOR
 * (lib/program/session-asks.js#parseExpiresInMin), and the deadline this writes is the one the
 * sweep reads — so this is exactly "the asker's clock, read later", never a second clock.
 */
function backdateAskDeadline(dataDir, askId, agoMs) {
  const db = boxDbFor(dataDir, 'session_asks');
  assert.ok(db, `a session_asks table exists in ${dataDir}`);
  try {
    const changed = db.prepare('UPDATE session_asks SET expires_at_ms = ? WHERE id = ?')
      .run(Date.now() - agoMs, String(askId)).changes;
    assert.equal(changed, 1, `the ask row ${askId} was backdated`);
  } finally {
    db.close();
  }
}

/** The ask doors: the runtime bearer (CTM_TOKEN) + the caller's own session id (`X-CTM-Session-Id`). */
function askApi(server, method, pathname, body, sessionId) {
  return apiWithHeaders(server, method, pathname, body, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`,
    'X-CTM-Session-Id': sessionId,
  });
}

/** ONE session's asks on ONE box, read through the box's OWN ask door (never a store handle here). */
async function asksOn(server, sessionId, direction) {
  const res = await askApi(server, 'GET', `/api/session-asks?direction=${direction}`, undefined, sessionId);
  assert.equal(res.status, 200, `GET /api/session-asks on ${server.url}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body.asks;
}

/** Poll ONE ask row until its state is one of `wanted` — the only place the test waits on a clock. */
function waitForAskState(server, sessionId, askId, wanted, label) {
  return waitFor(async () => {
    const rows = await asksOn(server, sessionId, 'out');
    const row = rows.find((entry) => entry.id === askId);
    return row && wanted.includes(row.state) ? row : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 20000), intervalMs: 150, label });
}

/** A asks TARGET_B on box B — the real ask door, `machine` naming B's own row in A's registry. */
function askFromA(body) {
  return askApi(serverA, 'POST', '/api/session-asks', { to: TARGET_B, machine: DISPLAY_B, ...body }, ASKER_A);
}

/** B answers ONE ask — the real reply door, the caller being the ask's own target session. */
function replyOnB(askId, body) {
  return askApi(serverB, 'POST', `/api/session-asks/${askId}/reply`, body, TARGET_B);
}

/**
 * B's half of the peer lane: ONE `ask.settle` frame signed with B's OWN key (lib/peer-identity.js),
 * posted to A's real peer route over real HTTP — the same signature, route and handler A sees in
 * production when lib/program/events-remote.js#deliverAskSettle builds the request.
 *
 * WHERE THE DRAIN CARRIES IT INSTEAD: the leg this change is about lets B's OWN drain deliver
 * its verdict (no frame is built there at all — the row is the delivery, and the assertion on B's row
 * being terminal `delivered` is what proves the lane took it). The helper survives for the two cases
 * the drain cannot produce or cannot yet produce:
 *
 *   - the replay: a SECOND delivery of an already-settled verdict needs a fresh `rid` on
 *     purpose (A's lane refuses a byte-for-byte replay `peer_sig_replay`, and idempotence is a property
 *     of the HANDLER, not of the transport) — B's outbox row is terminal after the first, so the drain
 *     can never send one.
 *   - Its verdict comes from lib/program/ask-undeliverable.js#failAskRow, which does not write
 *     `from_ctm_session_id`, so B's drain would send an empty caller and A's route would refuse the
 *     whole frame `bad_request` (lib/api/hub-bridge-peer.js#_validateFrame). REPORTED: that file is
 *     outside this change's scope; the producer fix is one field per enqueue there.
 *
 * THE TWO GAPS THIS HELPER USED TO DOCUMENT, both fixed and both pinned by the assertions above:
 *   1. lib/program/events-wiring.js passed `hubBridgeBox: S.hubBridge` — lib/hub-bridge.js, the LOCAL
 *      dispatcher, which exports no `call` — where the dialer is lib/hub-bridge-box.js (`S.hubBridgeBox`,
 *      assigned beside it in server/init/13.js:733). lib/program/peer-transport.js#sendToMachine answered
 *      `bridge_not_wired` for EVERY program op the drain sent, before any lane was chosen — and because
 *      that code is in NO_ROUTE_CODES, that rule made an `ask.settle` row terminal on its FIRST
 *      attempt: the pinned shape. Now `S.hubBridgeBox`, pinned by
 *      tests/program-peer-transport.test.js's wiring case.
 *   2. The producer named no caller, so `deliverAskSettle`'s `callerSessionId` was '' (it reads
 *      `payload.from_ctm_session_id`), and A's peer route refuses an empty one
 *      (lib/api/hub-bridge-peer.js `_validateFrame`). lib/program/session-asks.js#enqueueAskSettleOutbox
 *      now writes the replying target session.
 */
function settleFrameFromB({ askId, state, answer, reason, callerSessionId = TARGET_B, rid }) {
  const body = JSON.stringify({
    v: 1,
    rid,
    target: idA,
    callerSessionId,
    op: 'ask.settle',
    args: {
      ask_id: String(askId),
      state,
      answer: answer === undefined || answer === null ? null : String(answer),
      from_title: 'target on B',
      ...(reason ? { reason: String(reason) } : {}),
    },
    deadlineMs: 30000,
  });
  const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: idB }, { dataDir: dirB });
  return {
    body,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: `Bearer ${POOL_TOKEN}`,
      // The presented peer id must be the SIGNER's own id — a `X-CTM-Sync-Peer`
      // that contradicts the signature's keyid is refused 401 peer_id_mismatch. The peer lane's own
      // dial (lib/hub-bridge-peer.js) sends exactly this: `X-CTM-Sync-Peer: <its own instance id>`.
      'X-CTM-Sync-Peer': idB,
      ...signed,
    },
  };
}

/** Post ONE signed frame to A's peer route (the same non-loopback spelling the fixture's rows carry). */
function postToAPeerRoute({ body, headers }) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${dialA}/api/hub-bridge/peer`, { method: 'POST', agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(Buffer.from(body, 'utf8'));
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-box-peer-direct-'));
  dirA = path.join(tmpRoot, 'box-a');
  dirB = path.join(tmpRoot, 'box-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  // The paired state, written before boot: the shape lib/machine-pool.js persists. `members` is
  // filled in by the roster push below (instance ids are minted at boot).
  const poolFile = JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [],
  }, null, 2);
  for (const dir of [dirA, dirB]) fs.writeFileSync(path.join(dir, 'machine-pool.json'), poolFile, { mode: 0o600 });

  // Each box BOOTS with the label the fixture pushes and resolves by (NAME_ENV_A/B) — see the
  // flake note on those constants. Without it the sweep re-labels A's row for B from B's own manifest.
  serverA = await startServer({ dataDir: dirA, env: { CTM_INSTANCE_TAG: TAG_A, ...NAME_ENV_A, ...ASK_ENV, ...NON_PARTICIPANT_ENV }, readyTimeoutMs: HANG_GUARD_MS });
  serverB = await startServer({ dataDir: dirB, env: { CTM_INSTANCE_TAG: TAG_B, ...NAME_ENV_B, ...ASK_ENV, ...NON_PARTICIPANT_ENV }, readyTimeoutMs: HANG_GUARD_MS });

  const identityA = await manifestIdentity(serverA);
  const identityB = await manifestIdentity(serverB);
  idA = identityA.instanceId;
  idB = identityB.instanceId;
  keyA = identityA.memberKey;
  keyB = identityB.memberKey;
  assert.notEqual(idA, idB, 'the two hosts are distinct machines');
  // The label this fixture resolves by IS the label each box's own manifest publishes. A
  // mismatch is exactly what the registry sweep repoints the row to (and what made `machine: 'Peer Box
  // B'` refuse) — asserted here so the fixture can never drift back into racing its own sweep.
  assert.equal(identityA.displayName, DISPLAY_A, 'box A publishes the label the roster push and every call use');
  assert.equal(identityB.displayName, DISPLAY_B, 'box B publishes the label the roster push and every call use');

  // The dial address each host publishes for itself. `0.0.0.0` is this fixture's one departure (see
  // the file header): the loopback filter refuses every loopback spelling, and the fixture binds loopback only.
  dialA = `http://0.0.0.0:${serverA.port}`;
  dialB = `http://0.0.0.0:${serverB.port}`;

  // The target's default trust is what admits a caller the callee has never exchanged a link
  // with. `always` is the shape the two-instance fixtures use for a pool member.
  for (const server of [serverA, serverB]) {
    const trust = await api(server, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
    assert.equal(trust.status, 200, `PUT /api/hub-bridge/trust: ${trust.status} ${trust.text.slice(0, 400)}`);
    assert.equal(trust.body.default, 'always');
  }

  // Each host learns the other from the roster: a row carrying the other's own url + peer block.
  await pushRoster(serverA, [{ instanceId: idB, displayName: DISPLAY_B, url: dialB, urls: [dialB], peer: { memberKey: keyB, relayOrigins: [] } }]);
  await pushRoster(serverB, [{ instanceId: idA, displayName: DISPLAY_A, url: dialA, urls: [dialA], peer: { memberKey: keyA, relayOrigins: [] } }]);

  // A file that exists ONLY inside B's data dir: an `fs.read` answer naming it can only be B's.
  fs.writeFileSync(path.join(dirB, READ_FILE_NAME), READ_FILE_TEXT);
  // The ask legs: one session row per box — the asker's on A, the target's on B. The ask facts
  // read exactly these rows (lib/program/program-ops.js#sessionExistsIn), so the ask surface can
  // resolve a caller and a target with no live session anywhere in this topology.
  seedSession(dirA, ASKER_A, 'asker on A');
  seedSession(dirB, TARGET_B, 'target on B');
  // The put source: a real > 160 KiB file in this process's temp root (lib/hub-bridge-put.js
  // confines the source to the caller session's roots plus the temp roots; H-7: never in-tree).
  sourcePath = path.join(tmpRoot, 'peer-direct-source.bin');
  const chunk = Buffer.alloc(PUT_CHUNK_BYTES, 0x41);
  fs.writeFileSync(sourcePath, Buffer.concat([chunk, Buffer.alloc(4096, 0x42)]));
});

after(async () => {
  for (const server of [serverB, serverA]) {
    if (!server) continue;
    try {
      await server.stop();
    } catch {
      // expected: B was already stopped.
    }
  }
  serverA = null;
  serverB = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('with no hub at all, A reaches B directly for machine.state, exec, fs.read and fs.put', async () => {
  // 0. The precondition, proved rather than assumed: A holds NO hub link of any kind, so nothing
  //    below can have travelled a relay.
  const status = await api(serverA, 'GET', '/api/hub-bridge/status');
  assert.equal(status.status, 200, `GET /api/hub-bridge/status: ${status.status} ${status.text.slice(0, 300)}`);
  assert.equal(status.body.role, 'none', `A is a box with no hub: ${JSON.stringify(status.body.hubs)}`);
  assert.deepEqual(status.body.hubs, [], 'no hub CONTROL link exists in this topology');

  // 1. machine.state — a typed read, no arguments, and B's OWN instance id in the answer.
  const state = await callOnBox(serverA, { op: 'machine.state', args: {}, machine: DISPLAY_B });
  assert.equal(state.status, 200, `POST /api/hub-bridge/call: ${state.status} ${state.text.slice(0, 400)}`);
  assert.equal(state.body.ok, true, `machine.state over the peer lane: ${JSON.stringify(state.body)}`);
  assert.equal(state.body.result.instanceId, idB, 'the snapshot came from B');

  // 2. exec — B runs it and its stdout comes back verbatim. `machine` by INSTANCE ID this time, so
  //    both spellings `_peerRow` accepts are exercised.
  const exec = await callOnBox(serverA, { op: 'exec', args: { command: 'echo peer-ok' }, machine: idB });
  assert.equal(exec.body.ok, true, `exec over the peer lane: ${JSON.stringify(exec.body)}`);
  assert.equal(String(exec.body.result.stdout).trim(), 'peer-ok');
  assert.equal(exec.body.result.exit_code, 0);

  // 3. fs.read — the file lives only in B's data dir.
  const read = await callOnBox(serverA, { op: 'fs.read', args: { path: path.join(dirB, READ_FILE_NAME) }, machine: DISPLAY_B });
  assert.equal(read.body.ok, true, `fs.read over the peer lane: ${JSON.stringify(read.body)}`);
  assert.equal(read.body.result.path, path.join(dirB, READ_FILE_NAME));
  assert.equal(read.body.result.lines[0], READ_FILE_TEXT.trim(), 'B read its own file');

  // 4. fs.put — 2 chunks (> 160 KiB) land in B's own hub-inbox.
  const put = await api(serverA, 'POST', '/api/hub-bridge/put', {
    callerSessionId: CALLER_SESSION_ID,
    sourcePath,
    name: PUT_NAME,
    machine: DISPLAY_B,
    overwrite: true,
  });
  assert.equal(put.status, 200, `POST /api/hub-bridge/put: ${put.status} ${put.text.slice(0, 400)}`);
  assert.equal(put.body.ok, true, `fs.put over the peer lane: ${JSON.stringify(put.body)}`);
  assert.equal(put.body.result.chunks, 2, 'the > 160 KiB source crossed as two chunks');
  assert.equal(put.body.result.machine, DISPLAY_B);
  assert.equal(put.body.result.path, path.join(dirB, 'hub-inbox', CALLER_SESSION_ID, PUT_NAME), 'the target names its own landing path');
  assert.deepEqual(
    fs.readFileSync(path.join(dirB, 'hub-inbox', CALLER_SESSION_ID, PUT_NAME)),
    fs.readFileSync(sourcePath),
    'the file landed byte-for-byte in B\'s hub-inbox',
  );
  // Nothing landed on A's own inbox: the bytes went to B.
  assert.equal(fs.existsSync(path.join(dirA, 'hub-inbox', CALLER_SESSION_ID, PUT_NAME)), false, 'A kept no copy');
});

test('B\'s own audit has one row per executed call, and every row names A', async () => {
  // One row per EXECUTED op. The two `fs.put` chunks are deliberately unaudited (lib/hub-bridge-put-op.js
  // `def.audit`: a successful chunk is the one filtered case — the commit row names the file), so the
  // put contributes exactly its commit row. `executedRows` drops B's own lifecycle row (the boot
  // hydrate's `{kind:'grants_restore'}`, lib/hub-bridge-ttl-grants.js), which shares this file
  // and records no call.
  const expected = ['machine.state', 'exec', 'fs.read', 'fs.put'];
  const rows = await waitFor(
    () => {
      const found = executedRows(dirB);
      return found.length >= expected.length ? found : false;
    },
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B writes its own audit rows' },
  );
  assert.deepEqual(rows.map((row) => row.op), expected, `every row B wrote: ${JSON.stringify(rows)}`);
  for (const row of rows) {
    assert.equal(row.machineId, idA, `the row names the caller machine A: ${JSON.stringify(row)}`);
    assert.equal(row.callerSessionId, CALLER_SESSION_ID, `the row names the caller session: ${JSON.stringify(row)}`);
    assert.equal(row.ok, true, `the row records a successful run: ${JSON.stringify(row)}`);
    // `via` is the ACCESS decision's word, and no hub exists here: the relay lane would have written
    // `relay:<hubInstanceId>` and the caller's local-origin lane would have written `local-origin`.
    // With no WS CONTROL link anywhere in this topology, the signed peer route is the only ingress
    // that can produce these rows — see the defect block below for the one field that would say
    // so out loud and is currently dropped before it reaches the file.
    assert.equal(row.via, 'trust', `the row is a direct trust decision: ${JSON.stringify(row)}`);
    // The executed peer call is marked as such in the file an operator reads. The first run of
    // this test found lib/hub-bridge-access.js `audit()` rebuilding its row from a fixed field list and
    // dropping `entry.lane`; the sink now copies it through (additive, absent on every other lane).
    assert.equal(row.lane, 'peer', `the row names the peer lane: ${JSON.stringify(row)}`);
  }
});

test('the real audit sink writes lane:"peer", so a peer execution is identifiable', async () => {
  // The dispatcher marks the row (lib/hub-bridge.js: `lane: _isAttestedPeerLink(link) ? 'peer' : ''`);
  // the FILE only carries it because lib/hub-bridge-access.js `audit()` copies `entry.lane` through.
  // This is the integration-level check for that write path — the unit test in
  // tests/hub-bridge-peer-route.test.js injects its own sink and therefore cannot see it.
  const rows = executedRows(dirB);
  const marked = rows.filter((row) => row.lane === 'peer');
  assert.equal(marked.length, rows.length, `every executed row is marked lane:'peer': ${JSON.stringify(rows)}`);
  assert.ok(rows.some((row) => row.op === 'exec'), `the executed ops are covered: ${JSON.stringify(rows.map((r) => r.op))}`);
});

test('a signed request replayed byte-for-byte on B/api/hub-bridge/peer is refused peer_sig_replay', async () => {
  // ONE request, built with A's own key from A's data dir (lib/peer-identity.js signRequest), signed
  // exactly as lib/hub-bridge-peer.js signs: keyid = A's instance id, path = the peer route.
  const body = JSON.stringify({
    v: 1,
    rid: 'peer-replay-rid-0001',
    target: idB,
    callerSessionId: CALLER_SESSION_ID,
    op: 'machine.state',
    args: {},
    deadlineMs: 30000,
  });
  const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: idA }, { dataDir: dirA });
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Authorization: `Bearer ${POOL_TOKEN}`,
    // Present the peer the same way the peer lane's own dial does: B then authenticates the
    // bearer as the pool principal, which is what the route's admission requires.
    // the presented id is the SIGNER's own (keyid = A's instance id above), never a constant — a
    // contradicting `X-CTM-Sync-Peer` is refused 401 peer_id_mismatch.
    'X-CTM-Sync-Peer': idA,
    ...signed,
  };
  const send = () => new Promise((resolve, reject) => {
    // The same non-loopback spelling the fixture's rows carry (see the file header), so B reads the
    // request as remote and resolves the presented bearer instead of the loopback blanket.
    const req = http.request(`${dialB}/api/hub-bridge/peer`, { method: 'POST', agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(Buffer.from(body, 'utf8'));
  });

  const first = await send();
  assert.equal(first.status, 200, `the first signed call is served: ${first.status} ${first.text.slice(0, 400)}`);
  assert.equal(first.body.ok, true, `B answered the signed call: ${first.text.slice(0, 400)}`);
  assert.equal(first.body.result.instanceId, idB);

  const replay = await send();
  assert.equal(replay.status, 401, `the byte-for-byte replay is refused: ${replay.status} ${replay.text.slice(0, 400)}`);
  assert.equal(replay.body.code, 'peer_sig_replay', `the refusal names the replay: ${replay.text.slice(0, 400)}`);
});

// ---------------------------------------------------------------------------------------------
// Owner option C: the receiver's admission is UNCHANGED — a coordinator exemption on the SENDER
// may never widen what /api/hub-bridge/peer accepts. An unsigned frame, and a frame whose keyid is not
// a current pool member, are both still refused with ZERO execution for the remote-shard ops the
// coordinator now sends over this lane (machine.state, job.start, ...).
// ---------------------------------------------------------------------------------------------

/** Post ONE raw frame to B's peer route, mirroring postToAPeerRoute (same non-loopback spelling). */
function postToBPeerRoute({ body, headers }) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${dialB}/api/hub-bridge/peer`, { method: 'POST', agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(Buffer.from(body, 'utf8'));
  });
}

for (const op of ['machine.state', 'job.start']) {
  test(`owner option C: an UNSIGNED ${op} frame on B/api/hub-bridge/peer is refused 401 peer_sig_missing`, async () => {
    const body = JSON.stringify({ v: 1, rid: `unsigned-${op}`, target: idB, callerSessionId: CALLER_SESSION_ID, op, args: {}, deadlineMs: 30000 });
    const res = await postToBPeerRoute({
      // Admission (pool bearer + the peer principal) is satisfied; only the SIGNATURE is missing.
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${POOL_TOKEN}`,
        'X-CTM-Sync-Peer': SELF_PEER_ID,
      },
      body,
    });
    assert.equal(res.status, 401, `an unsigned frame is refused: ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.body.code, 'peer_sig_missing', `the refusal names the missing signature: ${res.text.slice(0, 300)}`);
  });
}

for (const op of ['machine.state', 'job.start']) {
  test(`owner option C: a ${op} frame signed with a key that is NOT a pool member is refused 401 peer_sig_unknown_key`, async () => {
    const body = JSON.stringify({ v: 1, rid: `nonmember-${op}`, target: idB, callerSessionId: CALLER_SESSION_ID, op, args: {}, deadlineMs: 30000 });
    // A real signature (A's own key), but the presented keyid is no current pool member: B resolves no
    // key for it and refuses BEFORE the digest/signature is even checked.
    const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: 'nonmember-box' }, { dataDir: dirA });
    const res = await postToBPeerRoute({
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${POOL_TOKEN}`,
        'X-CTM-Sync-Peer': SELF_PEER_ID,
        ...signed,
      },
      body,
    });
    assert.equal(res.status, 401, `a non-member key is refused: ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.body.code, 'peer_sig_unknown_key', `the refusal names the unknown key: ${res.text.slice(0, 300)}`);
  });
}

// ---------------------------------------------------------------------------------------------
// The ASK LEGS:
// the three ask legs over this SAME two-box, no-hub topology.
// ---------------------------------------------------------------------------------------------

test('(ask leg): A asks a session on B — ask.deliver travels the peer lane, and B\'s reply comes home as ask.settle', async () => {
  // 0. The topology, re-proved here because every leg below depends on it: NO hub exists.
  const status = await api(serverA, 'GET', '/api/hub-bridge/status');
  assert.deepEqual(status.body.hubs, [], 'no hub CONTROL link exists in this topology');

  // 1. A asks a session that B holds. `machine` names B's own registry row, so this is the program
  //    transport (lib/program/session-asks.js#createRemoteAsk → sendToMachine), not a local ask.
  const created = await askFromA({ question: 'is the gate green?', expires_in_min: 30 });
  assert.equal(created.status, 201, `POST A/api/session-asks: ${created.status} ${created.text.slice(0, 600)}`);
  assert.equal(created.body.ok, true, `the ask was accepted: ${created.text.slice(0, 600)}`);
  assert.equal(created.body.state, 'delivered', 'the member took the ask');
  const askId = String(created.body.ask_id);
  assert.ok(askId, 'the ask names its row id');

  // 2. B holds its OWN row for the same ask id: the op really crossed, and B's own handler resolved
  //    the target against B's own sessions.
  const onB = await asksOn(serverB, TARGET_B, 'in');
  assert.equal(onB.length, 1, `B holds exactly one ask: ${JSON.stringify(onB)}`);
  assert.equal(onB[0].id, askId, 'the same ask id on both machines');
  assert.equal(onB[0].question, 'is the gate green?');
  assert.equal(onB[0].fromCtmSessionId, ASKER_A, 'B records the asker as A\'s session');
  assert.equal(onB[0].fromMachineInstanceId, idA, 'B records the asker\'s MACHINE — the reply address');

  // 3. A's own shadow row: bound to B's machine, still open.
  const openOnA = await asksOn(serverA, ASKER_A, 'out');
  assert.equal(openOnA[0].id, askId);
  assert.equal(openOnA[0].toMachineInstanceId, idB, 'the shadow names the machine that owns the ask');
  assert.deepEqual(openOnA[0].delivery, { machine: idB, state: 'open', reason: null }, 'open, and no reason yet');

  // 4. B answers through its own reply door. The ask row is open at this instant: B's drain settles a
  //    row for a target it cannot see as live (see the fixture-limitation note above), so if the tick
  //    beat the reply the ask is already `unanswered` and this attempt proves nothing — retry with a
  //    fresh ask rather than assert on a race.
  const answer = 'green, 4123 passed';
  let replied = null;
  let replyRes = null;
  let attemptId = askId;
  for (let attempt = 0; attempt < 6 && !replied; attempt += 1) {
    if (attempt > 0) {
      const next = await askFromA({ question: `is the gate green? (attempt ${attempt + 1})` });
      assert.equal(next.status, 201, `retry ask: ${next.status} ${next.text.slice(0, 300)}`);
      attemptId = String(next.body.ask_id);
    }
    replyRes = await replyOnB(attemptId, { answer, state: 'answered' });
    if (replyRes.status === 200) replied = attemptId;
  }
  assert.ok(replied, `B answered one ask: ${replyRes && replyRes.status} ${replyRes && replyRes.text.slice(0, 400)}`);
  assert.equal(replyRes.body.state, 'answered');

  // 5. B's outbox holds ONE ask.settle row for that ask, addressed to A's machine — the verdict B's
  //    DRAIN must carry home over the peer lane (lib/program/session-asks.js#enqueueAskSettleOutbox →
  //    lib/program/events.js#deliverOutOfBand → lib/program/events-remote.js#deliverAskSettle).
  const settles = eventRows(dirB, 'ask.settle').filter((row) => String(row.payload.ask_id) === replied);
  assert.equal(settles.length, 1, `B wrote exactly one ask.settle row: ${JSON.stringify(settles)}`);
  assert.equal(settles[0].payload.machine_instance_id, idA, 'addressed to A\'s machine');
  assert.equal(settles[0].payload.state, 'answered');
  assert.equal(settles[0].payload.answer, answer);
  // The caller fix (lib/program/session-asks.js#enqueueAskSettleOutbox): the payload names the
  // REPLIER — the session this op speaks for. The drain builds the frame's `callerSessionId` from this
  // exact field, and A's peer route refuses an empty one (lib/api/hub-bridge-peer.js#_validateFrame),
  // so without it the verdict crossed the lane and died `bad_request` on arrival.
  assert.equal(settles[0].payload.from_ctm_session_id, TARGET_B, 'the settle names the session that answered');

  // 6. NO FRAME IS HAND-SIGNED HERE: B's OWN drain sends the row. `sendToMachine` is the
  //    production wiring (lib/program/events-wiring.js — the hub-bridge-box dialer, the module with
  //    `call`), the lane is the real peer lane, and A's REAL peer route runs A's REAL `ask.settle`
  //    handler (lib/program/session-ask-peer.js#askSettleHandler, the one origin-side settlement).
  const settled = await waitForAskState(serverA, ASKER_A, replied, ['answered'], `ask ${replied} reads answered on A (B's drain sent it)`);
  assert.equal(settled.answer, answer, 'the answer travelled home verbatim, over the real drain');
  assert.equal(settled.toMachineInstanceId, idB);
  assert.deepEqual(settled.delivery, { machine: idB, state: 'settled', reason: null }, 'terminal, and the verdict IS the answer');

  // ...and B's OWN outbox row is terminal `delivered`: the transport TOOK it and recorded no refusal.
  // The mis-wired dialer this change repairs would instead have left it `target_gone` /
  // `ask_settle_undelivered` on the FIRST attempt (`bridge_not_wired` is in NO_ROUTE_CODES), which is
  // the pinned shape — so this is the assertion that pins the fix.
  const carried = await waitFor(() => {
    const row = eventRows(dirB, 'ask.settle').find((entry) => String(entry.payload.ask_id) === replied);
    return row && row.state === 'delivered' ? row : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 20000), intervalMs: 150, label: `B's ask.settle row for ${replied} is delivered` });
  assert.equal(carried.last_error, null, 'the lane carried it: no refusal was recorded');
  assert.equal(Number(carried.attempt_count), 0, 'and it never had to be re-pended to get there');

  // 7. Idempotent receiver: the SAME verdict again changes nothing — A answers `duplicate:true`
  //    and neither the row nor the notices grow. The frame is built here rather than re-sent by the
  //    drain because B's row is terminal now; this is the only way to drive a second delivery at A's
  //    door, and it is a REPLAY, not the delivery under test above.
  const replay = await postToAPeerRoute(settleFrameFromB({ askId: replied, state: 'answered', answer, rid: 'settle-replay-1' }));
  assert.equal(replay.status, 200, `the resend is served: ${replay.status} ${replay.text.slice(0, 300)}`);
  assert.equal(replay.body.ok, true, `the peer route served the resend: ${replay.text.slice(0, 300)}`);
  assert.deepEqual(replay.body.result, { ok: true, settled: true, duplicate: true }, 'a second verdict is a no-op');

  // 8. Exactly ONE terminal verdict reaches the asker, on A's own machine, addressed to it — and no
  //    later tick adds a second one.
  const repliesOnA = eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === replied);
  assert.equal(repliesOnA.length, 1, `exactly one local session.reply: ${JSON.stringify(repliesOnA.map((r) => r.payload))}`);
  assert.equal(repliesOnA[0].target_ctm_session_id, ASKER_A, 'the verdict is addressed to the asker');
  assert.equal(repliesOnA[0].payload.from, TARGET_B, 'the reply names the session that answered');
  assert.equal(repliesOnA[0].payload.answer, answer, 'and carries the text');
  await waitForAskState(serverA, ASKER_A, replied, ['answered'], 'the verdict holds');
  assert.equal(eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === replied).length, 1);
});

test('(ask leg): with the target session gone on B, A is told ONCE, with a reason, on A\'s own machine', async () => {
  // A asks TARGET_B again. B's drain finds no live session for it (the fixture's own liveness rule),
  // so the ask's delivery row is terminal on B and B's "tell the asker at once" path runs
  // (lib/program/ask-undeliverable.js#failAskRow): ONE `ask.settle` row addressed to A's machine.
  const created = await askFromA({ question: 'anyone there on B?', expires_in_min: 30 });
  assert.equal(created.status, 201, `POST A/api/session-asks: ${created.status} ${created.text.slice(0, 600)}`);
  const askId = String(created.body.ask_id);

  // B's own row is settled `unanswered` by B — never by A.
  const onB = await waitFor(async () => {
    const rows = await asksOn(serverB, TARGET_B, 'in');
    const row = rows.find((entry) => entry.id === askId);
    return row && row.state === 'unanswered' ? row : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 20000), intervalMs: 150, label: `ask ${askId} settles unanswered on B` });
  assert.equal(onB.answer, null, 'the verdict never invents an answer');

  // Exactly ONE ask.settle row addressed to A's machine carries it home. The ask ROW settles first:
  // lib/program/ask-undeliverable.js#failAskRow awaits the store, then reads the row, and only then
  // enqueues this event — so the wait above (which polls the row over B's HTTP API) can return while
  // the outbox row is still unwritten. Poll for the row THIS assertion reads, then assert on it; the
  // count check still fails on a missing row (the wait times out) or on a duplicate one.
  const settles = await waitFor(() => {
    const rows = eventRows(dirB, 'ask.settle').filter((row) => String(row.payload.ask_id) === askId);
    return rows.length > 0 ? rows : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 20000), intervalMs: 100, label: `B writes its one ask.settle row for ${askId}` });
  assert.equal(settles.length, 1, `B wrote exactly one ask.settle row: ${JSON.stringify(settles)}`);
  assert.equal(settles[0].payload.machine_instance_id, idA, 'addressed to the asker\'s machine');
  assert.match(String(settles[0].payload.reason), /^target_unreachable:/, 'the verdict says WHY');

  // A settles its SHADOW row from that verdict, and enqueues exactly ONE local session.reply. The
  // verdict B wrote is replayed here as the frame B's transport builds (see settleFrameFromB, which
  // names the caller itself): THIS row is produced by lib/program/ask-undeliverable.js#failAskRow,
  // which does not yet write `from_ctm_session_id` — so B's drain cannot carry it (its frame would be
  // refused `bad_request` for an empty caller; reported, and a one-field fix in that file). The ask leg is
  // the one that proves the DRAIN path end to end.
  const verdict = settles[0].payload;
  const settle = await postToAPeerRoute(settleFrameFromB({
    askId,
    state: String(verdict.state),
    answer: verdict.answer === null || verdict.answer === undefined ? null : String(verdict.answer),
    reason: String(verdict.reason || ''),
    rid: 'settle-1',
  }));
  assert.equal(settle.status, 200, `POST A/api/hub-bridge/peer: ${settle.status} ${settle.text.slice(0, 400)}`);
  assert.equal(settle.body.ok, true, `the peer route served the frame: ${settle.text.slice(0, 400)}`);
  assert.deepEqual(settle.body.result, { ok: true, settled: true }, `A took the verdict: ${settle.text.slice(0, 400)}`);

  const settled = await waitForAskState(serverA, ASKER_A, askId, ['unanswered', 'expired'], `ask ${askId} is terminal on A`);
  assert.equal(settled.answer, null, 'A never invents an answer');
  assert.equal(settled.toMachineInstanceId, idB, 'the shadow still names the target machine');
  assert.match(String(settled.delivery.reason), /^(target_unreachable|target_gone|machine_unreachable|no_reply)/,
    `the asker-visible reason names which link failed (got ${JSON.stringify(settled.delivery)})`);

  const repliesOnA = eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === askId);
  assert.equal(repliesOnA.length, 1, `exactly ONE terminal verdict reaches the asker: ${JSON.stringify(repliesOnA.map((r) => r.payload))}`);
  assert.equal(repliesOnA[0].target_ctm_session_id, ASKER_A);
  assert.match(String(repliesOnA[0].payload.reason), /^(target_unreachable|target_gone|machine_unreachable|no_reply)/,
    'the local verdict carries the reason word');

  // No second verdict, however many ticks run: the ask is terminal on both machines.
  await waitForAskState(serverA, ASKER_A, askId, ['unanswered', 'expired'], 'the verdict holds');
  const stillOne = eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === askId);
  assert.equal(stillOne.length, 1, 'a later tick adds no verdict');
});

test('A restarted on the same data dir (still no hub) still reaches B', async () => {
  const port = serverA.port;
  await serverA.stop();
  serverA = await startServer({ dataDir: dirA, port, env: { CTM_INSTANCE_TAG: TAG_A, ...NAME_ENV_A, ...ASK_ENV }, readyTimeoutMs: HANG_GUARD_MS });

  const after = await manifestIdentity(serverA);
  assert.equal(after.instanceId, idA, 'the same machine came back');
  assert.equal(after.displayName, DISPLAY_A, 'and it comes back publishing its own label');

  const state = await callOnBox(serverA, { op: 'machine.state', args: {}, machine: DISPLAY_B });
  assert.equal(state.status, 200, `POST /api/hub-bridge/call: ${state.status} ${state.text.slice(0, 400)}`);
  assert.equal(state.body.ok, true, `the peer lane still works after a restart: ${JSON.stringify(state.body)}`);
  assert.equal(state.body.result.instanceId, idB, 'the snapshot is still B\'s — row and key came from disk');
});


// ---------------------------------------------------------------------------------------------
// The COORDINATOR AS SENDER, end to end.
//
// The production caller (tools/remote-shard/hub-transport.js, the post-merge verifier) is a COORDINATOR:
// it calls a pool member's CTM with `machine=<member>` for machine.state and the four job ops. Step 2
// makes those SHARD_PEER_OPS take the signed peer lane BEFORE any hub match, on a coordinator or not,
// so the member's own session-mirror check (lib/hub-bridge.js handleRequest) is never reached for
// them. This test pins the coordinator half of that: with A PINNED COORDINATOR (a real
// PUT /api/population-assignment, the same owner door the settings UI uses), the shard ops still ride
// /api/hub-bridge/peer and succeed, and B's OWN audit names lane:'peer'.
//
// THE ONE THING THIS FIXTURE CANNOT MODEL: a CONNECTED HUB on the sender. A hub link is a live WS
// CONTROL connection that lib/hub-bridge-box.js records via noteHello; standing one up here would need
// a peer-control WS handshake (CTM_SYNC_PEER_TOKENS + `X-CTM-Sync-Peer` + a `hub-bridge-hello` frame —
// see tests-integration/peer-socket-frame-protocol.test.js) and, once A held B as a hub, the ask
// `exec` above would route over the HUB link and be refused by B's mirror check — the very bug under
// repair would then break an earlier test in this same file. The connected-hub half is therefore
// modelled at UNIT level (tests/hub-bridge-peer.test.js: "reaches a shard op over the PEER lane even
// when the member IS a connected hub", asserted for BOTH `coordinator` values with `ws.sent.length===0`),
// and the hub-first ordering that step 2 changes is exactly what that unit test discriminates.
// ---------------------------------------------------------------------------------------------

/** The current population configuration's local CAS revision (0 while unconfigured). */
async function populationRevision(server) {
  const res = await api(server, 'GET', '/api/population-assignment');
  assert.equal(res.status, 200, `GET /api/population-assignment: ${res.status} ${res.text.slice(0, 300)}`);
  return typeof res.body.revision === 'number' ? res.body.revision : 0;
}

/** Poll for a job to leave `running`, and return its terminal status result. */
function waitForJobTerminal(server, jobId) {
  return waitFor(async () => {
    const res = await callOnBox(server, { op: 'job.status', args: { jobId }, machine: idB });
    const result = res.body && res.body.ok ? res.body.result : null;
    return result && result.state && result.state !== 'running' ? result : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 60, label: `job ${jobId} reaches a terminal state` });
}

test('a COORDINATOR sender reaches B over the PEER lane for machine.state + a job.start/status/read round trip', async () => {
  // 0. The precondition: A is NOT a coordinator yet, so the write below is the thing that flips it.
  const before = await api(serverA, 'GET', '/api/population-assignment');
  assert.equal(before.body.configured, false, `A starts unconfigured: ${before.text.slice(0, 300)}`);

  // 1. Pin A as the population coordinator through the real owner door. `coordinatorIds` must name a
  //    KNOWN enabled machine of this pool — A's own registry row qualifies (lib/population-configuration.js
  //    `knownIds()` always includes self) — and `poolId` must equal this machine's active pool.
  const revision = await populationRevision(serverA);
  const set = await api(serverA, 'PUT', '/api/population-assignment', {
    expectedRevision: revision,
    assignment: { poolId: POOL_ID, authorityId: 'coordinator-sender-box-peer-direct', revision: 1, coordinatorIds: [idA] },
  });
  assert.equal(set.status, 200, `PUT /api/population-assignment: ${set.status} ${set.text.slice(0, 400)}`);
  assert.equal(set.body.configured, true, `A is configured now: ${set.text.slice(0, 300)}`);
  assert.deepEqual(set.body.assignment.coordinatorIds, [idA], `A is the coordinator: ${set.text.slice(0, 300)}`);

  try {
    const auditBefore = executedRows(dirB).length;

    // 2. machine.state — a SHARD op. A is a coordinator AND holds no hub, so this is the coordinator
    //    sender path the production verifier takes.
    const state = await callOnBox(serverA, { op: 'machine.state', args: {}, machine: idB });
    assert.equal(state.status, 200, `machine.state: ${state.status} ${state.text.slice(0, 400)}`);
    assert.equal(state.body.ok, true, `machine.state over the peer lane: ${JSON.stringify(state.body)}`);
    assert.equal(state.body.result.instanceId, idB, 'the snapshot came from B');

    // 3. job.start -> job.status -> job.read, all under the SAME non-empty caller session (job
    //    ownership is (machineInstanceId, callerSessionId), so every leg must present it — and the
    //    receiver admits a non-empty session on the attested peer link with NO mirror lookup).
    const started = await callOnBox(serverA, {
      op: 'job.start',
      args: { argv: ['/bin/echo', 'step2-job-ok'], name: 'step2-job', deadlineMs: 30000 },
      machine: idB,
    });
    assert.equal(started.status, 200, `job.start: ${started.status} ${started.text.slice(0, 400)}`);
    assert.equal(started.body.ok, true, `job.start over the peer lane: ${JSON.stringify(started.body)}`);
    const jobId = started.body.result && started.body.result.jobId;
    assert.ok(jobId, `job.start returned a jobId: ${JSON.stringify(started.body)}`);

    const terminal = await waitForJobTerminal(serverA, jobId);
    assert.equal(terminal.state, 'exited', `the job ended cleanly: ${JSON.stringify(terminal)}`);
    assert.equal(terminal.rc, 0, `the job exited 0: ${JSON.stringify(terminal)}`);

    const read = await callOnBox(serverA, { op: 'job.read', args: { jobId }, machine: idB });
    assert.equal(read.status, 200, `job.read: ${read.status} ${read.text.slice(0, 400)}`);
    assert.equal(read.body.ok, true, `job.read over the peer lane: ${JSON.stringify(read.body)}`);
    assert.match(String((read.body.result && read.body.result.data) || ''), /step2-job-ok/, `the job log came home: ${JSON.stringify(read.body)}`);

    // 4. B's OWN audit proves the lane: every shard op this test made is marked lane:'peer' and names
    //    the CALLER machine A and the caller session — no hub relay and no local-origin row. The audit
    //    sink appends asynchronously, so the LAST op's row (job.read, issued a moment ago) is WAITED
    //    for rather than raced — the same reason the leg above polls.
    const shardOps = new Set(['machine.state', 'job.start', 'job.status', 'job.read']);
    const wanted = ['machine.state', 'job.start', 'job.read'];
    const rows = await waitFor(
      () => {
        const found = executedRows(dirB).slice(auditBefore).filter((row) => shardOps.has(row.op));
        return wanted.every((op) => found.some((row) => row.op === op)) ? found : false;
      },
      { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 50, label: "B writes this test's shard-op audit rows" },
    );
    for (const op of wanted) {
      assert.ok(rows.some((row) => row.op === op), `${op} is on B's audit: ${JSON.stringify(rows.map((r) => r.op))}`);
    }
    for (const row of rows) {
      assert.equal(row.lane, 'peer', `op ${row.op} rode the peer lane: ${JSON.stringify(row)}`);
      assert.equal(row.machineId, idA, `the row names the caller machine A: ${JSON.stringify(row)}`);
      assert.equal(row.callerSessionId, CALLER_SESSION_ID, `the row names the caller session: ${JSON.stringify(row)}`);
      assert.equal(row.ok, true, `the row records a successful run: ${JSON.stringify(row)}`);
    }
  } finally {
    // Restore: A is no longer the coordinator. coordinatorIds may not be empty (the contract requires
    // 1..2), so B is named — A's own registry knows B, so this is a valid assignment.
    const restoreRevision = await populationRevision(serverA);
    const restored = await api(serverA, 'PUT', '/api/population-assignment', {
      expectedRevision: restoreRevision,
      assignment: { poolId: POOL_ID, authorityId: 'coordinator-sender-box-peer-direct', revision: 2, coordinatorIds: [idB] },
    });
    assert.equal(restored.status, 200, `restore the assignment: ${restored.status} ${restored.text.slice(0, 300)}`);
    assert.deepEqual(restored.body.assignment.coordinatorIds, [idB], 'A handed the coordinator role to B');
  }
});

// ---------------------------------------------------------------------------------------------
// Re-assertion: the receiver's session rule is
// UNCHANGED — a shard-op frame with an EMPTY callerSessionId is still refused `bad_request`, even when
// the signature is a valid pool member's (i.e. admission and identity pass; only the session is empty).
// The option-C blocks above already pin the unsigned / non-member-key 401s for these same ops.
// ---------------------------------------------------------------------------------------------
for (const op of ['machine.state', 'job.start']) {
  test(`an EMPTY-session ${op} frame (properly signed by a pool member) is still refused bad_request`, async () => {
    const body = JSON.stringify({ v: 1, rid: `emptysess-${op}`, target: idB, callerSessionId: '', op, args: {}, deadlineMs: 30000 });
    // A's own key: B resolves it to a current pool member, so the signature verifies and the frame
    // reaches _validateFrame. The empty session is refused there — not by admission, not by signature.
    const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: idA }, { dataDir: dirA });
    const res = await postToBPeerRoute({
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${POOL_TOKEN}`,
        // The presented id is the signer's own (keyid = idA above).
        'X-CTM-Sync-Peer': idA,
        ...signed,
      },
      body,
    });
    assert.equal(res.status, 200, `the signed frame is dispatched (not a 401): ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.body.ok, false, `no op ran on an empty session: ${res.text.slice(0, 300)}`);
    assert.equal(res.body.error.code, 'bad_request', `the empty session is refused: ${res.text.slice(0, 300)}`);
    assert.match(String(res.body.error.message), /callerSessionId/, `the refusal names the session: ${res.text.slice(0, 300)}`);
  });
}

// The ask leg runs LAST, just before the peer-unreachable call below: it needs a LIVE B to write
// the ask (a transport that cannot take the ask at all is refused synchronously — "a provably
// undeliverable ask never leaves a row"), and then takes B away itself.
test('(ask leg): with B unreachable, A\'s OWN deadline settles the ask, with a reason — no third machine involved', async () => {
  const created = await askFromA({ question: 'will B ever answer?', expires_in_min: 1 });
  assert.equal(created.status, 201, `POST A/api/session-asks: ${created.status} ${created.text.slice(0, 600)}`);
  const askId = String(created.body.ask_id);

  // B goes away — the exact incident shape: the target machine can no longer be reached.
  await serverB.stop();
  // The deadline passes. `expires_in_min` has a 1-minute floor, and the sweep reads `expires_at_ms`
  // and nothing else — so this is the asker's own clock, read 60 s later (see backdateAskDeadline).
  backdateAskDeadline(dirA, askId, 10 * 60_000);

  // A settles its OWN shadow row at `expires_at_ms + settleGraceMs()` — the ORIGIN owns the
  // deadline, so this fires with the target machine stopped and no hub to relay through.
  const settled = await waitForAskState(serverA, ASKER_A, askId, ['expired', 'unanswered'], `ask ${askId} expires on A with B down`);
  assert.equal(settled.answer, null);
  assert.deepEqual(settled.delivery, { machine: idB, state: 'settled', reason: 'no_reply' },
    'the asker sees the machine AND the reason word for a deadline-expired ask');

  // Exactly ONE local verdict, addressed to the asker, carrying that reason.
  const repliesOnA = eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === askId);
  assert.equal(repliesOnA.length, 1, `exactly one local session.reply: ${JSON.stringify(repliesOnA.map((r) => r.payload))}`);
  assert.equal(repliesOnA[0].target_ctm_session_id, ASKER_A);
  assert.equal(repliesOnA[0].payload.state, 'expired');
  assert.equal(repliesOnA[0].payload.reason, 'no_reply', 'the verdict says the target never answered');

  // The ask never re-opens, with B still stopped.
  const later = await waitForAskState(serverA, ASKER_A, askId, ['expired', 'unanswered'], 'the ask stays terminal');
  assert.equal(later.state, 'expired');
  assert.equal(eventRows(dirA, 'session.reply').filter((row) => String(row.payload.ask_id) === askId).length, 1);
});

test('with B stopped the call answers peer_unreachable, never "no hub control link"', async () => {
  await serverB.stop();

  const state = await callOnBox(serverA, { op: 'machine.state', args: {}, machine: DISPLAY_B });
  assert.equal(state.status, 200, `POST /api/hub-bridge/call: ${state.status} ${state.text.slice(0, 400)}`);
  assert.equal(state.body.ok, false, `the call cannot succeed with B down: ${state.text.slice(0, 400)}`);
  assert.equal(state.body.error.code, 'peer_unreachable', `the refusal names the peer lane: ${JSON.stringify(state.body.error)}`);
  assert.equal(state.body.error.hub, 'down', 'the hub is reported as down, because there is none');
  assert.notEqual(state.body.error.message, 'no hub control link', 'the caller is not told the hub is missing');
  assert.ok(Array.isArray(state.body.error.candidates), `the refusal carries a dial list: ${JSON.stringify(state.body.error)}`);
  for (const candidate of state.body.error.candidates) {
    assert.equal(candidate.code, 'ECONNREFUSED', `a dialled candidate never reached B: ${JSON.stringify(candidate)}`);
  }
  // WHY THE LIST MAY BE EMPTY HERE: the peer lane keeps a 60 s NEGATIVE CACHE per
  // candidate (lib/hub-bridge-peer.js `NEGATIVE_TTL_MS`) and skips a cached candidate WITHOUT dialling
  // it again — so a list of zero entries means "this call dialled nothing", not "nothing was dialled
  // ever". That state is now reachable in THIS fixture: with the drain's program transport wired
  // correctly, A's own drain sends its `ask.settle` rows over this same lane, and one of them (the
  // `asker_gone` notice home to B, lib/program/ask-undeliverable.js#failReplyRow) retries B while it
  // is down — recording ECONNREFUSED a moment before this call. The fact the leg is about is
  // therefore read from A's OWN peer status, which holds it either way: B was REFUSED, not "missing a
  // hub". (Subtracting the drain's retry instead would need the test to reach into the lane's cache.)
  const after = await api(serverA, 'GET', '/api/hub-bridge/status');
  const bRow = (after.body.peers || []).find((peer) => peer.instanceId === idB);
  assert.ok(bRow, `A holds a peer-lane row for B: ${JSON.stringify(after.body.peers)}`);
  const refused = bRow.candidates.filter((candidate) => candidate.lastError === 'ECONNREFUSED');
  assert.ok(
    refused.length >= 1,
    `the lane recorded B as refused (what was dialled, from the lane's own status): ${JSON.stringify(bRow.candidates)}`,
  );
});

// =============================================================================================
// The REAL ws/pinned dials under an active
// env proxy. The two pinned dials (`lib/peer-transport.js` `_pinnedFetch`; `lib/remote-machine-create.js` /
// `lib/reach-dialer.js`) are MESH dials — they must reach the box DIRECTLY, so the proxy records
// ZERO hits from them. The child runs with `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`/`HTTP_PROXY` and
// `NO_PROXY` EMPTY — empty on purpose, because a loopback entry in NO_PROXY would bypass the proxy
// and the comparison would prove nothing. Every server is a 127.0.0.1 port-0 listener in THIS
// process; no other host is contacted and no Codex binary is started. The inactive/active OPTION
// pairs for the two dials live beside their modules (tests/peer-transport.test.js,
// tests/reach-dialer-link-watch.test.js, tests/remote-create-push-timings.test.js).
// =============================================================================================

const net = require('node:net');
const childProcess = require('node:child_process');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const EGRESS_LOOPBACK = '127.0.0.1';
const EGRESS_FAKE_PIN = 'a'.repeat(64);
const EGRESS_MODULE_ROOT = path.join(__dirname, '..');
// The shared workspace directory comes from the layout table (tools/lib-repo-layout.js), never from a
// literal: the OSS export re-spells `packages/shared/` as `packages/shared/` and this path is handed to a
// child `require` verbatim.
const EGRESS_SHARED_EGRESS = path.join(path.resolve(__dirname, '..', '..', '..'),
  projectDirs(path.resolve(__dirname, '..', '..', '..'))['shared-storage'], 'network', 'egress-proxy.js');
const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map();
  for (const key of EGRESS_PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of EGRESS_PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

const egressServers = [];
after(() => {
  for (const server of egressServers) {
    try { server.close(); } catch { /* expected: a fixture server already closed */ }
  }
});

function listenOnLoopback(server) {
  egressServers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, EGRESS_LOOPBACK, () => resolve(server.address().port));
  });
}

/**
 * A counting forward proxy: it records every request line the client sends it — an absolute-URI GET
 * for an `http:` target, a `CONNECT` for an `https:` one (Node's proxyEnv agent does both). It never
 * tunnels, so a proxied `https:` dial fails its TLS handshake AFTER the count, which is all the
 * counting tests need.
 */
async function countingProxy() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('PROXY');
  });
  server.on('connect', (req, clientSocket) => {
    hits.push(`CONNECT ${req.url}`);
    clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    clientSocket.on('error', () => { /* expected: the client abandons after the count */ });
    // Answer, then hang up: the count is the whole point, and a tunnel that is never completed keeps
    // the TLS leg from hanging on a ServerHello this proxy will never send.
    setImmediate(() => clientSocket.destroy());
  });
  const port = await listenOnLoopback(server);
  return { hits, port };
}

/** A plain HTTP responder that counts requests and answers 200 with a JSON body every leg parses. */
async function httpJsonTarget() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: {}, prefixes: [], ctmPlugin: false }));
  });
  const port = await listenOnLoopback(server);
  return { port, hits };
}

/** A plain TCP listener that counts connections and immediately lets them go (nothing TLS-aware). */
async function countingTarget() {
  const connections = { count: 0 };
  const server = net.createServer((socket) => {
    connections.count += 1;
    socket.on('error', () => { /* expected: a TLS handshake against a non-TLS listener */ });
    socket.destroy();
  });
  const port = await listenOnLoopback(server);
  return { port, connections };
}

/** A real WebSocket server (the `ws` package, loopback, OS-assigned port). */
async function countingWsServer() {
  const state = { upgrades: 0 };
  const httpServer = http.createServer((req, res) => { res.writeHead(426); res.end(); });
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ server: httpServer });
  wss.on('connection', (socket) => { state.upgrades += 1; socket.close(); });
  const port = await listenOnLoopback(httpServer);
  egressServers.push({ close: () => wss.close() });
  return { port, state };
}

/** A one-line JSON reporter, flushed before exit so a failure is never mistaken for a pass. */
const EGRESS_REPORT = 'const report = (v) => { process.stdout.write("CTM_RESULT " + JSON.stringify(v) + "\\n", () => process.exit(0)); };';
/** How long a real-dial child may take before it is killed and the test fails. */
const EGRESS_CHILD_DEADLINE_MS = 15_000;

function runEgressChild(code, extraEnv) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(process.execPath, ['-e', code], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    // A child that never reports is a FAILED test, never a hung suite: the deadline is its own cap.
    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* expected: the child already exited */ }
    }, EGRESS_CHILD_DEADLINE_MS);
    killTimer.unref();
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', () => {
      clearTimeout(killTimer);
      resolve({ out: out.trim(), err: err.trim(), timedOut });
    });
  });
}

function parseEgressReport(result) {
  const line = result.out.split('\n').find((entry) => entry.startsWith('CTM_RESULT '));
  assert.ok(line, `the child reported nothing${result.timedOut ? ' (it hit the deadline)' : ''}; stderr=${result.err}`);
  return JSON.parse(line.slice('CTM_RESULT '.length));
}

test('a real pinned dial under an active proxy opens ZERO connections to the proxy', async () => {
  const proxy = await countingProxy();
  const target = await countingTarget();
  const origin = `https://${EGRESS_LOOPBACK}:${target.port}`;
  const child = `
    const { peerFetch } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, 'lib', 'peer-transport.js'))});
    const origin = ${JSON.stringify(origin)};
    const row = { instanceId: 'box-a', lanTls: { fingerprint: ${JSON.stringify(EGRESS_FAKE_PIN)}, urls: [origin] } };
    ${EGRESS_REPORT}
    peerFetch(origin + '/x', { method: 'GET' }, { row, isLanHost: (h) => h === ${JSON.stringify(EGRESS_LOOPBACK)} })
      .then(() => report({ settled: 'resolved' }), (error) => report({ settled: 'rejected', code: (error && error.code) || String(error) }));
  `;
  const report = parseEgressReport(await runEgressChild(child, activeEgressEnv(proxy.port)));
  assert.equal(report.settled, 'rejected', 'the pin handshake cannot complete against a non-TLS listener');
  assert.equal(proxy.hits.length, 0, `the pinned dial must not touch the proxy, saw ${JSON.stringify(proxy.hits)}`);
  assert.ok(target.connections.count >= 1, 'the pinned dial reaches the box directly');

  // The control: the SAME child shape with the default agent DOES reach the proxy, so the zero above
  // is a property of the fix and not of a proxy that was never in the path.
  const controlProxy = await countingProxy();
  const controlTarget = await countingTarget();
  const control = `
    const https = require('node:https');
    ${EGRESS_REPORT}
    const req = https.get('https://${EGRESS_LOOPBACK}:${controlTarget.port}/x', () => report({ settled: 'resolved' }));
    req.on('error', (error) => report({ settled: 'rejected', code: (error && error.code) || String(error) }));
  `;
  parseEgressReport(await runEgressChild(control, activeEgressEnv(controlProxy.port)));
  assert.ok(controlProxy.hits.length >= 1, `the control must reach the proxy, saw ${JSON.stringify(controlProxy.hits)}`);
});

test('a real ws dial with that option opens ZERO connections to the proxy', async () => {
  const wsServer = await countingWsServer();
  const proxy = await countingProxy();
  // The child dials the box with the create option, then makes ONE plain `http` request that the SAME
  // env proxy does intercept. The proxy therefore records exactly that one request: the ws dial's
  // contribution is the difference, and it is zero. (A `ws:` dial is not env-proxied by this runtime
  // on its own, which is why the in-path proof is the trailing request rather than a ws control.)
  const child = `
    const http = require('node:http');
    const { directAgent } = require(${JSON.stringify(EGRESS_SHARED_EGRESS)});
    const { WebSocket } = require('ws');
    ${EGRESS_REPORT}
    const ws = new WebSocket('ws://${EGRESS_LOOPBACK}:${wsServer.port}/ws', { agent: directAgent('http:') });
    ws.on('error', (error) => report({ settled: 'error', message: String(error && error.message) }));
    ws.on('open', () => {
      ws.close();
      const probe = http.get('http://${EGRESS_LOOPBACK}:${wsServer.port}/in-path-proof', (res) => {
        res.resume();
        report({ settled: 'open', probeStatus: res.statusCode });
      });
      probe.on('error', (error) => report({ settled: 'open', probeError: String(error && error.message) }));
    });
  `;
  const report = parseEgressReport(await runEgressChild(child, activeEgressEnv(proxy.port)));
  assert.equal(report.settled, 'open', `the ws dial must reach the box directly, got ${JSON.stringify(report)}`);
  assert.equal(report.probeStatus, 200, `the in-path proof must go through the proxy, got ${JSON.stringify(report)}`);
  assert.equal(wsServer.state.upgrades, 1, 'the ws dial reached the real box');
  assert.deepEqual(proxy.hits, [`GET http://${EGRESS_LOOPBACK}:${wsServer.port}/in-path-proof`],
    'the proxy is in the path (the plain request) and the ws dial contributed nothing');
});

test('four mesh-fetch sites dial DIRECT under an active proxy and ride the global fetch without one', async () => {
  // Four call sites whose default fetchImpl is now `meshFetch` (packages/shared/network/egress-proxy.js).
  // Each `drive(origin)` runs in the child after `globalThis.fetch` has been wrapped with a counting
  // sentinel, so one run answers BOTH halves of the acceptance criterion:
  //   proxy active  -> 0 proxy hits, the loopback target is reached directly, sentinel count 0 (meshFetch
  //                    took the `directFetch` branch — the global fetch is never consulted);
  //   no proxy      -> the sentinel count is >= 1 (meshFetch delegated to the process's own global fetch —
  //                    the "nothing changes without a proxy" identity).
  const sites = [
    {
      name: 'lib/agent-bundle/push.js#boxBundleCapabilities',
      drive: (origin) => `
        const { boxBundleCapabilities } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, 'lib', 'agent-bundle', 'push.js'))});
        boxBundleCapabilities({ url: ${JSON.stringify(origin)} }, {})
          .then(() => rpt({ mode: 'resolved' }), (e) => rpt({ mode: 'rejected', message: String(e && e.message) }));`,
    },
    {
      name: 'lib/landing/forward-pool-transport.js#createCtmBridgeClient',
      drive: (origin) => `
        process.env.CTM_API_BASE_URL = ${JSON.stringify(origin)};
        const { createCtmBridgeClient } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, 'lib', 'landing', 'forward-pool-transport.js'))});
        createCtmBridgeClient().callBridge({ op: 'relay.landing.forward', deadlineMs: 2000 })
          .then((r) => rpt({ mode: 'resolved', ok: !!(r && r.ok) }), (e) => rpt({ mode: 'rejected', message: String(e && e.message) }));`,
    },
    {
      name: 'lib/hosted-sync-worker.js#pollSyncPeerOnce',
      drive: (origin) => `
        const { pollSyncPeerOnce } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, 'lib', 'hosted-sync-worker.js'))});
        pollSyncPeerOnce({ peer: { url: ${JSON.stringify(origin)} }, db: {}, env: { CTM_SYNC_PEER_TOKEN: 'test-token' } })
          .then((r) => rpt({ mode: 'resolved', ok: !!(r && r.ok) }), (e) => rpt({ mode: 'rejected', message: String(e && e.message) }));`,
    },
    {
      name: 'lib/peer-stream-forward.js#streamForward',
      drive: (origin) => `
        const { EventEmitter } = require('node:events');
        const { Writable } = require('node:stream');
        const { streamForward } = require(${JSON.stringify(path.join(EGRESS_MODULE_ROOT, 'lib', 'peer-stream-forward.js'))});
        const req = new EventEmitter(); req.method = 'GET'; req.headers = {}; req.complete = true;
        const res = new Writable({ write(_c, _e, cb) { cb(); } }); res.writeHead = () => {};
        streamForward(req, res, {
          targetUrl: new URL(${JSON.stringify(`${origin}/api/forward`)}),
          peerHeaders: {}, requestHeaders: [], responseHeaders: ['content-type'],
          refuse: (detail) => rpt({ mode: 'refused', detail }),
        }).then((ok) => rpt({ mode: ok ? 'forwarded' : 'denied' }), (e) => rpt({ mode: 'threw', message: String(e && e.message) }));`,
    },
  ];

  for (const site of sites) {
    for (const mode of ['proxy', 'none']) {
      const proxy = mode === 'proxy' ? await countingProxy() : null;
      const target = await httpJsonTarget();
      const origin = `http://${EGRESS_LOOPBACK}:${target.port}`;
      // Wrap the global fetch BEFORE the site is required, so a `meshFetch` delegation is observable as
      // the sentinel count while the real fetch still dials the target. `rpt` splices that count onto
      // every report so the two branches are distinguishable from the one child run.
      const child = `
        globalThis.__globalFetchHits = 0;
        const realFetch = globalThis.fetch;
        globalThis.fetch = (...args) => { globalThis.__globalFetchHits += 1; return realFetch(...args); };
        ${EGRESS_REPORT}
        const rpt = (v) => report({ globalFetchHits: globalThis.__globalFetchHits, ...v });
        ${site.drive(origin)}
      `;
      const env = mode === 'proxy' ? activeEgressEnv(proxy.port) : {};
      const report = parseEgressReport(await runEgressChild(child, env));
      const label = `${site.name} [${mode}]`;

      assert.ok(target.hits.length >= 1, `${label}: the site reached the loopback target directly, report=${JSON.stringify(report)}`);
      if (mode === 'proxy') {
        assert.equal(proxy.hits.length, 0, `${label}: the dial must NOT touch the proxy, saw ${JSON.stringify(proxy.hits)}`);
        assert.equal(report.globalFetchHits, 0, `${label}: meshFetch took directFetch and never called the global fetch`);
      } else {
        assert.ok((report.globalFetchHits || 0) >= 1, `${label}: with no proxy the site's default fetch IS the global fetch, report=${JSON.stringify(report)}`);
      }
    }
  }
});