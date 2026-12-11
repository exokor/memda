'use strict';

// @test-inputs: ../lib/machine-successor.js ../lib/machine-identity-continuity.js ../lib/peer-identity.js ../lib/hub-role.js ../lib/machine-pool.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/hosted-sync-worker/parts/02-resolve-population.js ../lib/api/machine-pairing.js ../lib/api/machine-directory-pairing.js ../lib/api/hub-bridge-peer.js ../db/parts/06-current-hosted.js ../db/parts/08-migrate-to-2.js ../tests/helpers/server-fixture.js ../tests/helpers/lan-loopback-preload.js

// A REAL two-process test of the false successor and its heal.
//
// THE INCIDENT. A hub re-keyed its `machines` row for a peer from the peer's real
// CTM instance id to the peer's Ed25519 member PUBLIC KEY (`MCowBQYDK2Vw…`), wrote a `receive` alias
// naming that key as the successor, and renamed the peer's pool member to the key. Nothing could undo
// it: the peer's manifest never names the key-shaped id in its lineage, so the probe-side successor
// rule (`_namesPrior`) refused for ever.
//
// WHAT THIS FILE PROVES. Two real CTM processes, A (hub) and B (pool member), on scratch data dirs,
// sandboxed HOMEs and leased ports (never 3456/3457), paired over B's pinned LAN TLS channel:
//
//   T1  the shutdown race's request shape (a request signed by B's own member key with that key as its
//       `keyid`) is REFUSED by A, and A writes nothing — no row id change, no alias, no pool rename.
//   T2  a hub seeded with the EXACT false state heals on the next probe over the row's own pinned
//       LAN TLS channel: the row is back under B's real id, the false alias is retracted, the pool
//       member is restored, and A logs `outcome=rolled_back restored=<B.realId>`.
//   T3  a GENUINE re-mint (B's identity file re-fingerprinted, so the boot mints a new id whose
//       lineage NAMES the old one) re-keys A's row through the probe (`proof:'probe'`).
//   T4  a forged hint from a THIRD Ed25519 key C (not a member) is refused and writes nothing.
//   T5  after T3, further probe ticks never roll a genuine re-key back (zero `outcome=rolled_back`).
//
// THE PINNED CHANNEL (the important part). `rollbackVerdict` and `successorVerdict`
// (lib/machine-successor.js) accept a proof ONLY over the row's OWN pinned LAN TLS channel
// (`_pinnedChannel`: an `https://` url AND a stored `lanTls.fingerprint`/`spki`). A plain-HTTP
// fixture cannot produce that, and the pin is NEVER faked here. Instead this file reuses the repo's
// own LAN-OVER-LOOPBACK preload (tests/helpers/lan-loopback-preload.js): each child patches
// `os.networkInterfaces()` and `lib/lan-shared.js` so `lib/lan-listener.js` binds ONE REAL https
// listener on `127.0.0.1:<CTM_LAN_PORT>`. B's pairing offer therefore advertises an https candidate
// with a real leaf pin, A's pairing DIAL pins it, and A's stored row for B carries
// `url = https://127.0.0.1:<B_lanPort>` plus `lan_tls_json = { fingerprint, spki, urls }`. A's probe
// then dials that exact pinned url, so T2/T3 exercise the real rollback/successor rules over the real
// pinned channel (the same harness tests-integration/lan-first-pair.test.js uses).
//
// WHY A IS AN ACCESS HUB. The machines probe sweep is SCOPED (`probeMachinesOnce`): a fresh boot whose
// population configuration is unknown has an EMPTY session scope, so nothing would be probed. A real
// hub that owns a fleet is a coordinator or an access hub, and `_coordinatorRoster` widens the scope to
// every enabled registry row for either. This file seeds A's OWN `hub_role` row (`enabled = 1`, state
// `ready`) while A is stopped — the owner-committed state a production hub carries — so A's ambient
// sweep probes B every tick. That is a fixture seed on A's scratch `core.db`, never a write to a live
// box, and the ONLY enabling fact the harness needs; no production code is edited.
//
// ADAPTATIONS:
//   * T1 says "on B, set the shutdown latch / close the DB the way a clean exit does, then trigger one
//     pool-config member sweep". The shutdown latch is PROCESS-GLOBAL and B is a child process, so it
//     cannot be set from here; what the incident actually produced is the REQUEST SHAPE (a signer whose
//     identity is gone substitutes its member key as `keyid`). This file sends that exact shape to A and
//     asserts the A-side invariant (refusal + nothing written). "B made zero dials after the latch" is
//     likewise not observable across processes, so T1 asserts A received no state change instead.
//   * T3's genuine re-mint is driven by re-fingerprinting B's `instance-id.json` so the boot's mismatch
//     branch mints a new id AND records a lineage edge naming the old one
//     (packages/shared/host-identity.js `ensureHostIdentity` + db/parts/06-current-hosted.js
//     `_recordInstanceLineage`). B keeps its member key and its pool, so its manifest proves the
//     succession over the SAME pinned channel.
//   * T3's "A resolves B by the OLD id through `resolveNamedTarget`/hub-bridge machine resolution" is
//     asserted through the durable alias edge + the machines list; the read paths themselves are
//     covered by tests-integration/successor-pointer-rekey.test.js.
//
// TIER: integration — it spawns REAL `server.js` children, two of which bind a real https LAN listener.
// HERMETICITY: no test spawns a real `claude`/`codex`/`gh` login; every child gets a sandboxed HOME.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer, pickAdjacentPorts, pickPortNumber } = require('../tests/helpers/server-fixture');
const { writeLanLoopbackPreload } = require('../tests/helpers/lan-loopback-preload');
const { signRequest, loadMemberIdentity } = require('../lib/peer-identity');

// RFC 4648 base64url of a member key (`+`→`-`, `/`→`_`, no padding) — the form a `machines` row stores
// an instance id in. Kept LOCAL to this file on purpose: a base tree this test is run against for its
// red run has no `lib/instance-id-shape.js`, and a test that cannot LOAD proves nothing.
// This is the same pure transform that leaf exports.
function toB64url(value) {
  return String(value == null ? '' : value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const LOOPBACK = '127.0.0.1';
const PIN_RE = /^[0-9a-f]{64}$/;
const PRELOAD_NAME = 'wp5-false-successor-interfaces.cjs';
const IDENTITY_FILE = 'instance-id.json';
const POOL_FILE = 'machine-pool.json';
const CORE_DB = 'core.db';
// The probe tick the worker honours (`Math.max(1000, CTM_SYNC_POLL_INTERVAL_MS)`), and a bounded
// budget for the tick-counted wait in T5.
const TICK_MS = '1000';
const TICKS_BUDGET_MS = 90_000;
// Every wait that is not a tick count gets its own purpose-scoped budget, well under the file's
// hangGuardMsFor budget (135 s at the integration tier), so a genuine hang fails with a NAMED label.
const HEAL_BUDGET_MS = 60_000;
const QUIET = '600000';
const SPKI_PREFIX = 'MCowBQYDK2Vw';

const S = { tmpRoot: '', preloadPath: '', nodeOptions: '', hosts: {}, poolToken: '', seededMembers: null };

// ---------------------------------------------------------------------------------------------
// Local helpers (the same shapes the existing two-process suites use)
// ---------------------------------------------------------------------------------------------

/** One plain-HTTP call to a child's PRIMARY listener (`agent:false`, one connection per call). */
function api(host, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = {};
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${host.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', (error) => reject(new Error(
      `${method} ${pathname} on ${host.url}: ${error.code || '?'}: ${error.message}\n`
      + `server log tail:\n${host.server ? host.server.getLog().slice(-3000) : '(no server)'}`, { cause: error })));
    req.end(payload === null ? undefined : payload);
  });
}

/** One POST to a host's `/api/hub-bridge/peer` with explicit (signed) headers. */
function postPeerRoute(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${url}/api/hub-bridge/peer`, { method: 'POST', agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; /* expected: an absent/unparseable fixture file */ }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** Open a data dir's `core.db` (read-only unless `write`). Every table this file reads is CORE. */
function coreDb(dataDir, { write = false } = {}) {
  const file = path.join(dataDir, CORE_DB);
  assert.ok(fs.existsSync(file), `the child's core.db exists at ${file}`);
  return new Database(file, write ? { timeout: 5000 } : { readonly: true, fileMustExist: true, timeout: 5000 });
}

/** A machine row (raw), or null. */
function machineRow(dataDir, id) {
  const db = coreDb(dataDir);
  try {
    return db.prepare('SELECT * FROM machines WHERE instance_id = ?').get(id) || null;
  } finally { db.close(); }
}

/** Every registry id, sorted. */
function machineIds(dataDir) {
  const db = coreDb(dataDir);
  try {
    return db.prepare('SELECT instance_id FROM machines ORDER BY instance_id').all().map((r) => String(r.instance_id));
  } finally { db.close(); }
}

/** Every durable alias edge, sorted. */
function aliasRows(dataDir) {
  const db = coreDb(dataDir);
  try {
    return db.prepare('SELECT prior_id, successor_id, proof FROM machine_id_aliases ORDER BY prior_id').all()
      .map((r) => ({ priorId: String(r.prior_id), successorId: String(r.successor_id), proof: String(r.proof) }));
  } finally { db.close(); }
}

/**
 * A machine row's IDENTITY projection — the "nothing was written" fingerprint T1 compares.
 *
 * DELIBERATELY EXCLUDES `health` (and `last_attempt_at`). Those are written by A's OWN ambient probe
 * sweep on its ~1 s tick, entirely independent of the forged request T1 sends, so a fingerprint that
 * carried them compared a moving target and T1 failed whenever a tick landed between the snapshot and
 * the re-read (observed diff: `health` `reachable` → `unknown`). T1's invariant is "the REFUSED request
 * wrote nothing about B's IDENTITY", so the compared fields are exactly the ones the attack would
 * change: the row id, its urls, its TLS pin, its stored peer/key, and its enabled flag. It is NOT a
 * wait-for-quiescence test: the sweep keeps running by design, and quiescing it would weaken the very
 * "A is live and probing" property the rest of this file relies on.
 */
function machineIdentityFingerprint(dataDir, id) {
  const row = machineRow(dataDir, id);
  if (!row) return null;
  return JSON.stringify({
    id: row.instance_id, url: row.url, urls: row.urls_json, lanTls: row.lan_tls_json, peer: row.peer_json,
    enabled: row.enabled,
  });
}

/** The pool file's member ids (a `string[]` in the pool's own shape), or null when no pool is held. */
function poolMembers(dataDir) {
  const file = readJson(path.join(dataDir, POOL_FILE));
  if (!file || !Array.isArray(file.members)) return null;
  return file.members.map((m) => String(m || '')).filter(Boolean);
}

/** A host's own manifest identity: its minted id and the member key it advertises. */
async function manifestIdentity(host) {
  const res = await api(host, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest on ${host.url}: ${res.status} ${res.text.slice(0, 300)}`);
  const body = res.json || {};
  const instanceId = String(body.instanceId || (body.identity && body.identity.instanceId) || '');
  const memberKey = String((body.peer && body.peer.memberKey) || '');
  assert.ok(instanceId, `the manifest names the host's minted id: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey, json: body };
}

/**
 * The two ports ONE host listens on — its plain-HTTP primary and its https LAN listener — leased
 * together from this file's own broker reservation (the H-8 rule lan-first-pair.test.js documents: a
 * number that must be RE-BOUND later cannot come from a probe released early).
 */
async function hostPortPair() {
  if (process.env.CTM_TEST_SLOT_RESERVATION) {
    try {
      const { port, nativePort } = pickAdjacentPorts();
      return { primaryPort: port, lanPort: nativePort };
    } catch (error) {
      // REPORT: a present-but-unusable reservation falls back to the probe, loudly.
      console.warn(`[wp5] CTM_TEST_SLOT_RESERVATION present but unusable (${(error && error.message) || error}); probing a port instead`);
    }
  }
  return { primaryPort: 0, lanPort: await pickPortNumber() };
}

function hostEnv(host, name) {
  return {
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    // No forced id: `CTM_INSTANCE_ID`/`CTM_INSTANCE_TAG` WIN in `resolveInstanceId`
    // (lib/instance-manifest.js:170) AND seed `_defaultHostedInstanceId`
    // (db/parts/01-sync-outbox.js:344), so a tag would pin the id and defeat T3's genuine re-mint
    // (`mintInstanceId` returns the fallback unchanged when the fallback IS the prior id). Left
    // blank, the id is the identity row's own `ctm-<host>-<port>` — stable across a restart on the
    // same leased port, and free to re-mint when the host identity genuinely changes.
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: '',
    HOME: host.home,
    // B opens a REAL https LAN listener on this leased number; A dials it under the pin.
    CTM_LAN_PORT: String(host.lanPort),
    CTM_POOL_MDNS: '0',
    CTM_CANONICAL_PUBLIC_ORIGIN: `http://${LOOPBACK}:${host.port || 0}`,
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
    CTM_SYNC_POLL_INTERVAL_MS: name === 'A' ? TICK_MS : QUIET,
    // This fixture is about identity, not pool-config fan-out: a non-participant client (the same reason
    // box-peer-direct.test.js boots with CTM_DEV_INSTANCE=1) keeps the unrelated pool-config loop off the
    // request-zone assert.
    CTM_DEV_INSTANCE: '1',
    NODE_OPTIONS: S.nodeOptions,
  };
}

async function bootHost(name) {
  const host = S.hosts[name];
  host.server = await startServer({
    ...(host.port ? { port: host.port } : {}),
    dataDir: host.dir,
    readyTimeoutMs: hangGuardMsFor(__filename),
    env: (port, url) => ({ ...hostEnv(host, name), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
  });
  host.url = host.server.url;
  host.port = Number(new URL(host.server.url).port);
  const identity = await manifestIdentity(host);
  host.id = identity.instanceId;
  host.memberKey = identity.memberKey;
  return host;
}

/** Seed A's OWN hub_role row so its ambient sweep covers every enabled registry row (B included). */
function seedAccessHub(dataDir) {
  const db = coreDb(dataDir, { write: true });
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hub_role'").get();
    assert.ok(exists, 'A exposes a hub_role table after its first boot');
    db.prepare(`INSERT OR REPLACE INTO hub_role
        (id, enabled, revision, history_mode, coordinator_ids_json, state, updated_at)
      VALUES (1, 1, 1, 'existing', '[]', 'ready', ?)`).run(Date.now());
  } finally { db.close(); }
}

/** Stop A, run `mutate(host)` against its scratch store, then boot A again on the SAME leased port. */
async function restartA(mutate) {
  const host = S.hosts.A;
  await host.server.stop();
  host.server = null;
  if (typeof mutate === 'function') mutate(host);
  await bootHost('A');
  return host;
}

/** Wait until A's probe has set `last_attempt_at` on `id` at least `n` distinct times (real ticks). */
async function waitForProbeTicks(dataDir, id, n) {
  let count = 0;
  let last = null;
  await waitFor(() => {
    const row = machineRow(dataDir, id);
    const at = row ? Number(row.last_attempt_at) : 0;
    if (at > 0 && at !== last) { last = at; count += 1; }
    return count >= n;
  }, { timeoutMs: TICKS_BUDGET_MS, intervalMs: 200, label: `${n} probe ticks on ${id}` });
  return count;
}

/** The log A has written since `mark` (a `getLog().length` snapshot). */
function logSince(host, mark) {
  return host.server.getLog().slice(mark);
}

// ---------------------------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------------------------

before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp5-false-successor-'));
  S.preloadPath = writeLanLoopbackPreload(S.tmpRoot, PRELOAD_NAME);
  S.nodeOptions = `${process.env.NODE_OPTIONS || ''} --require ${S.preloadPath}`.trim();

  for (const name of ['A', 'B']) {
    const dir = path.join(S.tmpRoot, name);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const { primaryPort, lanPort } = await hostPortPair();
    S.hosts[name] = { dir, home, url: '', port: primaryPort, lanPort, server: null, id: '', memberKey: '' };
  }

  await bootHost('A');
  await bootHost('B');
  assert.ok(S.hosts.A.id && S.hosts.B.id, 'both hosts mint an instance id');
  assert.notEqual(S.hosts.A.id, S.hosts.B.id, 'the two hosts have distinct ids');
  assert.ok(String(S.hosts.B.memberKey).startsWith(SPKI_PREFIX),
    `B advertises an Ed25519 member key: ${JSON.stringify(S.hosts.B.memberKey)}`);

  // Pair A to B over B's pinned LAN offer (the same two calls lan-first-pair.test.js makes).
  const offer = await api(S.hosts.B, 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `B shows a pairing offer: ${offer.status} ${offer.text.slice(0, 400)}`);
  const lanUrl = `https://${LOOPBACK}:${S.hosts.B.lanPort}`;
  assert.equal(String(offer.json.candidates[0]), lanUrl,
    `B advertises its LAN https url first: ${JSON.stringify(offer.json.candidates)}`);
  const pair = await api(S.hosts.A, 'POST', '/api/machines/pair', { pairingString: offer.json.pairingString });
  assert.equal(pair.status, 201, `A pairs B over the pinned LAN url: ${pair.status} ${pair.text.slice(0, 500)}`);
  assert.equal(pair.json.machine.url, lanUrl, `the pinned LAN candidate won the dial: ${pair.text.slice(0, 300)}`);

  // The pinned channel is REAL: A's stored row for B carries the LAN https url, the leaf pin AND B's
  // member key (the key `rollbackVerdict`/`successorVerdict` compare against the manifest's).
  const row = machineRow(S.hosts.A.dir, S.hosts.B.id);
  assert.ok(row, 'A stored a machines row for B');
  assert.equal(row.url, lanUrl, `the row url is the pinned LAN url: ${row.url}`);
  const lanTls = JSON.parse(row.lan_tls_json || '{}');
  assert.match(String(lanTls.fingerprint || ''), PIN_RE, `the row carries a real LAN leaf pin: ${row.lan_tls_json}`);
  const peer = JSON.parse(row.peer_json || '{}');
  assert.equal(String(peer.memberKey || ''), S.hosts.B.memberKey,
    `the row stores B's member key (the successor proof): ${row.peer_json}`);

  // The pool secret the peer lane authenticates with (A adopted B's pool at the join).
  S.poolToken = String((readJson(path.join(S.hosts.A.dir, POOL_FILE)) || {}).token || '')
    || String((readJson(path.join(S.hosts.B.dir, POOL_FILE)) || {}).token || '');

  // Seed A as an access hub, then boot it fresh so its ambient sweep scope covers B.
  await restartA((host) => seedAccessHub(host.dir));
});

after(async () => {
  for (const host of Object.values(S.hosts)) {
    if (!host || !host.server) continue;
    try { await host.server.stop(); } catch { /* expected: an already-stopped fixture server needs no second stop */ }
    host.server = null;
  }
  if (S.tmpRoot) fs.rmSync(S.tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// T1 — the shutdown race's request shape is refused, and A writes nothing.
// ---------------------------------------------------------------------------------------------

test('T1: a request signed by B\'s own member key with that key as its keyid is refused, and A writes nothing', async () => {
  const A = S.hosts.A;
  const B = S.hosts.B;

  const beforeRow = machineIdentityFingerprint(A.dir, B.id);
  const beforeAliases = aliasRows(A.dir);
  const beforeMembers = poolMembers(A.dir);
  const beforeIds = machineIds(A.dir);
  assert.ok(beforeRow, 'A holds B under its real id before the attack');

  // The attack: sign with B's member private key (its dataDir holds it) but present the KEY as the
  // keyid and the claimed peer id — exactly the shape a dying signer with no identity produces.
  const body = JSON.stringify({ v: 1, rid: `wp5-t1-${Date.now()}`, target: A.id, callerSessionId: '', op: 'ping', args: {} });
  const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: B.memberKey }, { dataDir: B.dir });
  const res = await postPeerRoute(A.url, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...(S.poolToken ? { Authorization: `Bearer ${S.poolToken}` } : {}),
    'X-CTM-Sync-Peer': B.memberKey,
    ...signed,
  }, body);

  assert.ok(res.status >= 400, `the forged-keyid request is refused: ${res.status} ${res.text.slice(0, 400)}`);
  assert.doesNotMatch(res.text, /"ok"\s*:\s*true/, `the refusal is not a success envelope: ${res.text.slice(0, 400)}`);

  // Nothing was written: the row is intact under the real id, no alias exists, the pool is unchanged.
  assert.equal(machineIdentityFingerprint(A.dir, B.id), beforeRow, 'A\'s row for B keeps its identity byte-for-byte (id/url/urls/lanTls/peer/enabled; health is the sweep\'s, not the attack\'s)');
  assert.equal(machineRow(A.dir, toB64url(B.memberKey)), null, 'no row was created under the key-shaped id');
  assert.deepEqual(aliasRows(A.dir), beforeAliases, 'no alias edge was recorded');
  assert.deepEqual(machineIds(A.dir), beforeIds, 'the registry id set is unchanged');
  assert.deepEqual(poolMembers(A.dir), beforeMembers, 'the pool member list is unchanged');

  // The refusal is named: A refuses the member-key keyid as a MALFORMED instance id BEFORE any
  // candidate is scanned or hint formed (lib/peer-identity.js `keyid_malformed`), so the shape guard is
  // silent — no `hint_refused` line is written, and the request never reaches the claim check.
  const log = A.server.getLog();
  assert.doesNotMatch(log, /outcome=hint_refused/, `A wrote no hint line for a key-shaped keyid: ${log.slice(-1200)}`);
});

// ---------------------------------------------------------------------------------------------
// T2 — the exact false state heals on the next probe over the pinned channel.
// ---------------------------------------------------------------------------------------------

test('T2: the false state is rolled back on the next pinned-channel probe', async () => {
  const A = S.hosts.A;
  const B = S.hosts.B;
  const realId = B.id;
  const keyB64url = toB64url(B.memberKey);
  assert.notEqual(keyB64url, realId, 'the key-shaped id differs from the real id');
  assert.ok(machineRow(A.dir, realId), 'A holds B under its real id before the seed');

  // Stop A, seed the EXACT false state on its scratch store, and assert the seed WHILE A IS STOPPED.
  // The assertion must live HERE, not after the restart: a real hub probes the row on its very next
  // tick (~1 s), so the healed state can already be on disk by the time a restarted server answers —
  // an assertion after the boot would race the very heal it is meant to precede.
  await A.server.stop();
  A.server = null;
  {
    const db = coreDb(A.dir, { write: true });
    try {
      db.prepare(`INSERT OR REPLACE INTO machine_id_aliases (prior_id, successor_id, proof, proven_at)
        VALUES (?, ?, 'receive', ?)`).run(realId, B.memberKey, Date.now());
      const moved = db.prepare('UPDATE machines SET instance_id = ?, last_attempt_at = 0 WHERE instance_id = ?')
        .run(keyB64url, realId);
      assert.equal(moved.changes, 1, 'the false re-key moved exactly one row');
    } finally { db.close(); }
    const poolFile = path.join(A.dir, POOL_FILE);
    const pool = readJson(poolFile);
    if (pool && Array.isArray(pool.members)) {
      pool.members = pool.members.map((m) => (String(m) === realId ? keyB64url : m));
      writeJson(poolFile, pool);
    }
    S.seededMembers = poolMembers(A.dir);

    // The false state IS on the stopped store.
    assert.equal(machineRow(A.dir, realId), null, 'the row is no longer under the real id (A stopped)');
    assert.ok(machineRow(A.dir, keyB64url), 'the row is under the key-shaped id (A stopped)');
    assert.deepEqual(aliasRows(A.dir).map((a) => `${a.priorId}->${a.proof}`), [`${realId}->receive`],
      'the false receive alias is seeded (A stopped)');
  }
  await bootHost('A');

  // Within a bounded wait the probe heals it. The heal is a PAIR of writes — the false `receive` edge is
  // retracted FIRST and the forward `key -> real` edge is recorded next (`_tryRollback` steps 1 then 2,
  // each its own awaited alias write) — so the wait must see BOTH: a wait that stopped at the retraction
  // raced the forward edge and observed an empty alias list mid-heal.
  await waitFor(() => {
    if (!machineRow(S.hosts.A.dir, realId)) return false;
    const rows = aliasRows(S.hosts.A.dir);
    if (rows.some((a) => a.priorId === realId && a.proof === 'receive')) return false;
    return rows.some((a) => a.priorId === keyB64url && a.successorId === realId);
  }, { timeoutMs: HEAL_BUDGET_MS, intervalMs: 250, label: 'the false successor is rolled back' });

  const healed = machineRow(S.hosts.A.dir, realId);
  assert.ok(healed, 'the row is back under B\'s real id');
  assert.equal(machineRow(S.hosts.A.dir, keyB64url), null, 'the false key-shaped row is gone');
  assert.equal(healed.url, `https://${LOOPBACK}:${S.hosts.B.lanPort}`, 'the restored row keeps the pinned LAN url');
  const aliases = aliasRows(S.hosts.A.dir);
  assert.ok(!aliases.some((a) => a.priorId === realId && a.proof === 'receive'),
    `the false receive alias is retracted: ${JSON.stringify(aliases)}`);
  assert.ok(aliases.some((a) => a.priorId === keyB64url && a.successorId === realId),
    `the corrected alias names the real id: ${JSON.stringify(aliases)}`);

  const members = poolMembers(S.hosts.A.dir);
  if (S.seededMembers && S.seededMembers.length) {
    assert.ok(members.includes(realId) && !members.includes(keyB64url),
      `the pool member is restored: seeded ${JSON.stringify(S.seededMembers)} -> now ${JSON.stringify(members)}`);
  }

  // The rollback line names the restore id. WAIT for it (bounded) instead of asserting on one
  // snapshot: A's row/alias writes are synchronous, but the `rolled_back` line reaches THIS process
  // through the child's stdout PIPE, so a single read taken right after the DB fact can race the
  // flush. The assertion below is unchanged and still fails if the line never arrives.
  const rollbackRe = new RegExp(`outcome=rolled_back restored=${realId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  await waitFor(() => rollbackRe.test(S.hosts.A.server.getLog()),
    { timeoutMs: HEAL_BUDGET_MS, intervalMs: 250, label: 'A logged the rollback with the restored id' });
  const log = S.hosts.A.server.getLog();
  assert.match(log, rollbackRe,
    `A logged the rollback with the restored id: ${log.slice(-1500)}`);

  // A lists B under its real id.
  const listed = await api(S.hosts.A, 'GET', '/api/machines');
  assert.equal(listed.status, 200, `A lists its machines: ${listed.status} ${listed.text.slice(0, 300)}`);
  const ids = (listed.json.machines || []).map((m) => String(m.instanceId));
  assert.ok(ids.includes(realId), `A lists B under its real id: ${JSON.stringify(ids)}`);
});

// ---------------------------------------------------------------------------------------------
// T3 — a GENUINE re-mint re-keys the row through the probe.
// ---------------------------------------------------------------------------------------------

test('T3: a genuine re-mint with lineage naming the old id re-keys B\'s row via the probe', async () => {
  const B = S.hosts.B;
  const oldId = B.id;
  const oldMemberKey = B.memberKey;

  // Stop B, re-fingerprint its identity file (a moved/copied data dir), and restart B. The boot's
  // mismatch branch mints a NEW id AND records a lineage edge naming the old one; the member key is
  // untouched, so the manifest proves the succession over the SAME pinned channel.
  await B.server.stop();
  B.server = null;
  const identityPath = path.join(B.dir, IDENTITY_FILE);
  const identity = readJson(identityPath);
  assert.ok(identity && String(identity.instanceId) === oldId,
    `B's identity file names its live id: ${JSON.stringify(identity)}`);
  // Force the MINT branch, not the HOST-RENAME branch. `_isHostRename`
  // (packages/shared/host-identity.js:332) KEEPS the id when every stored machine fact still agrees
  // with the live one — so a fingerprint change alone reads as a rename here and the id would not
  // move. A stored `machineId` that disagrees makes it a clone: `ensureHostIdentity` mints a NEW id
  // (`mintInstanceId`) and returns `priorInstanceId = oldId`, which the boot writes to
  // `instance_lineage` and publishes as `identity.priorInstanceId` in the manifest — the succession proof.
  identity.hostFingerprint = 'wp5-forced-mismatch-fingerprint';
  identity.machineId = 'wp5-forced-other-machine';
  writeJson(identityPath, identity);
  await bootHost('B');

  assert.notEqual(B.id, oldId, 'B minted a new id after the re-fingerprint');
  assert.equal(B.memberKey, oldMemberKey, 'B kept its member key across the re-mint');

  // The manifest names the OLD id as its prior — the proof of succession.
  const manifest = await api(B, 'GET', '/api/instance/manifest');
  const prior = String((manifest.json && manifest.json.identity && manifest.json.identity.priorInstanceId)
    || (manifest.json && manifest.json.lineage && manifest.json.lineage.priorInstanceId)
    || (manifest.json && manifest.json.priorInstanceId) || '');
  assert.equal(prior, oldId, `B's manifest names the old id as prior: ${manifest.text.slice(0, 600)}`);

  // Within a bounded wait A re-keys the row through the probe.
  await waitFor(() => machineRow(S.hosts.A.dir, B.id) !== null,
    { timeoutMs: HEAL_BUDGET_MS, intervalMs: 250, label: 'A re-keys B to the new id' });

  assert.ok(machineRow(S.hosts.A.dir, B.id), 'the row is under the new id');
  assert.equal(machineRow(S.hosts.A.dir, oldId), null, 'the old row is gone');
  const aliases = aliasRows(S.hosts.A.dir);
  assert.ok(aliases.some((a) => a.priorId === oldId && a.successorId === B.id && a.proof === 'probe'),
    `the re-key recorded a probe alias: ${JSON.stringify(aliases)}`);
  // WAIT for the line (bounded): the row/alias writes above are synchronous, but A's `renamed` line
  // reaches this process through the child's stdout PIPE, so one snapshot read can race the flush
  // (observed: T3 flaked on exactly this read while the row + probe alias were already correct).
  const esc = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rekeyRe = new RegExp(`machine=${esc(oldId)} outcome=renamed successor=${esc(B.id)}`);
  await waitFor(() => rekeyRe.test(S.hosts.A.server.getLog()),
    { timeoutMs: HEAL_BUDGET_MS, intervalMs: 250, label: 'A logged the probe re-key' });
  const log = S.hosts.A.server.getLog();
  assert.match(log, rekeyRe, `A logged the probe re-key: ${log.slice(-1500)}`);

  // A resolves B by the OLD id through the durable alias (the continuity fact).
  const listed = await api(S.hosts.A, 'GET', '/api/machines');
  const ids = (listed.json.machines || []).map((m) => String(m.instanceId));
  assert.ok(ids.includes(B.id), `A lists B under its new id: ${JSON.stringify(ids)}`);

  S.rekeyed = { oldId, newId: B.id };
});

// ---------------------------------------------------------------------------------------------
// T4 — a forged hint from a third key is refused.
// ---------------------------------------------------------------------------------------------

test('T4: a third Ed25519 key C, not a member, cannot steer a re-key of B', async () => {
  const A = S.hosts.A;
  assert.ok(S.rekeyed, 'T3 recorded the re-keyed ids (a named failure, not a destructure TypeError)');
  const { oldId, newId } = S.rekeyed;

  const dirC = path.join(S.tmpRoot, 'C');
  fs.mkdirSync(dirC, { recursive: true });
  const keyC = loadMemberIdentity({ dataDir: dirC });
  assert.ok(keyC && keyC.memberKey, 'minted a third member key C');
  assert.notEqual(keyC.memberKey, S.hosts.B.memberKey, 'C is a different key from B');

  const beforeIds = machineIds(A.dir);
  const beforeAliases = aliasRows(A.dir);

  // C signs but claims B's OLD id as its keyid and its peer id — a forged succession claim.
  const body = JSON.stringify({ v: 1, rid: `wp5-t4-${Date.now()}`, target: A.id, callerSessionId: '', op: 'ping', args: {} });
  const signed = signRequest({ method: 'POST', path: '/api/hub-bridge/peer', body, keyid: oldId }, { dataDir: dirC });
  const res = await postPeerRoute(A.url, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...(S.poolToken ? { Authorization: `Bearer ${S.poolToken}` } : {}),
    'X-CTM-Sync-Peer': oldId,
    ...signed,
  }, body);

  assert.ok(res.status >= 400, `the forged hint is refused: ${res.status} ${res.text.slice(0, 400)}`);
  assert.deepEqual(machineIds(A.dir), beforeIds, 'the registry id set is unchanged');
  assert.deepEqual(aliasRows(A.dir), beforeAliases, 'no alias edge was recorded');
  assert.ok(machineRow(A.dir, newId), 'B is still held under its current id');
});

// ---------------------------------------------------------------------------------------------
// T5 — a genuine re-key is never undone by later probes.
// ---------------------------------------------------------------------------------------------

test('T5: further probe ticks never roll a genuine re-key back', async () => {
  const A = S.hosts.A;
  assert.ok(S.rekeyed, 'T3 recorded the re-keyed ids (a named failure, not a destructure TypeError)');
  const { newId } = S.rekeyed;
  const mark = A.server.getLog().length;

  await waitForProbeTicks(A.dir, newId, 5);

  const rolled = (logSince(A, mark).match(/outcome=rolled_back/g) || []).length;
  assert.equal(rolled, 0, `no probe rolled the genuine re-key back: ${logSince(A, mark).slice(-1500)}`);
  assert.ok(machineRow(A.dir, newId), 'B is still held under its new id');
});
