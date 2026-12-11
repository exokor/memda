'use strict';

// Uplink bootstrap via the alias anchor (two dev instances):
//
//   A member whose coordinator row is a DEAD loopback forward (`{urls:['http://coord.localhost:3556'],
//          peer:{}}`) finds the coordinator over the alias anchor and forms a live loop — the deadlock
//          is broken — and the coordinator's `peer.{memberKey,relayOrigins}` is persisted into its row.
//   An alias whose manifest names ANOTHER instance id is never dialled (`origin_foreign`): the
//          member stays on the dead forward, and nothing is persisted.
//
// Topology: TWO instances, both in this process.
//   * C — the COORDINATOR STUB: a real `node:http` server on loopback that answers the three real
//     endpoints the member's production code calls — `GET /api/instance/manifest` (the identity
//     document), `POST /api/reach/links` (the announce) and the `/api/reach/attach` WebSocket upgrade
//     (the reach transport the dial loop opens). Its manifest id is scripted per test.
//   * H — the MEMBER: the REAL boot wiring (`lib/pool-uplink-boot.js startPoolUplinkAtBoot`) over the
//     REAL dial transport (`lib/pool-uplink.js createPoolDialer` → `lib/reach-dialer.js` → `ws`) and
//     the REAL identity proof (`lib/peer-identity.js verifyOriginIdentity`), reading a REAL cloned temp
//     DB (tests/helpers/temp-db.js, H-4) and the machine-pool singleton primed from this file's own
//     temp data dir.
//
// The ONE fixture departure, stated up front: the alias anchor is pointed at the loopback stub through
// `startPoolUplinkAtBoot`'s `aliasOrigin` seam instead of `coordinatorAliasOrigin()`'s
// `https://<slug>.r.memda.sh` (which would need the live relay and a trusted certificate to reach). The
// anchor is configuration-derived, never a remote row's claim, so an http loopback origin is a harness
// spelling of the same value — everything else (proof, dial list, transport, announce, row upsert) is
// the production path.
//
// Tier: integration. Real sockets on 127.0.0.1 (ephemeral), no child process, nothing written inside
// the tree.
//
// @test-inputs: ../lib/pool-uplink-boot.js ../lib/pool-uplink.js ../lib/member-dial-candidates.js
//               ../lib/peer-identity.js ../lib/machine-registry.js ../lib/machine-pool.js ../db.js

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { WebSocketServer } = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const tempDb = require('../tests/helpers/temp-db');

const db = require('../db');
const { startPoolUplinkAtBoot, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const machineRegistry = require('../lib/machine-registry');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');
const { verifyOriginIdentity } = require('../lib/peer-identity');

const HANG_GUARD_MS = hangGuardMsFor(__filename) || 20000;

const COORD = 'ctm-1c-coord-3456';
const MEMBER = 'ctm-1c-member-3456';
const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
// A dead hub ssh forward: loopback, and nothing on this machine listens there.
const DEAD_FORWARD = 'http://coord.localhost:3556';
// The relay origin the stub's manifest advertises — a DIFFERENT origin from the anchor, so "origins
// learned through the alias" is observable.
const LEARNED_ORIGIN = 'https://coord.r.example.test';
const COORD_MEMBER_KEY = crypto.generateKeyPairSync('ed25519').publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64');

let dir = '';
let savedDataDir;
let stub = null;
let stubOrigin = '';
let stubPort = 0;
let uplinks = [];
let manifestId = COORD;
let manifestRequests = 0;

/** The coordinator stub: the three real endpoints, over plain loopback HTTP. */
function startCoordinatorStub() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/instance/manifest') {
      manifestRequests += 1;
      const body = JSON.stringify({
        instanceId: manifestId,
        peer: manifestId === COORD ? { memberKey: COORD_MEMBER_KEY, relayOrigins: [LEARNED_ORIGIN] } : {},
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    if (pathname === '/api/reach/links') {
      // Drain the announce body, then accept it — the real route answers `{ok:true}`.
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  // The reach transport the member's dial loop opens. Nothing is served back: the MEMBER wraps this
  // duplex in its own h2 server (lib/reach-ingress.js serveLink) — a live loop is what we prove.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => { /* keep the socket open: a live loop */ });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, wss, sockets }));
  });
}

/** The boot state the real wiring reads, with the process's own machine-pool singleton behind it. */
function bootState() {
  return {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: POOL_ID, coordinatorIds: [COORD] } }),
      activePoolId: () => POOL_ID,
    },
    machineRegistry,
    dbModule: db,
    populationSelfInstanceId: () => MEMBER,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: http.createServer((req, res) => { res.writeHead(404); res.end(); }),
    poolUplink: null,
  };
}

/**
 * Boot ONE member against the stub, with an injected clock so the boot grace costs no wall time.
 *
 * `verifyOriginIdentity` is the seam: the real proof by default, a gated one in the re-aim test that
 * must observe the production ordering (a first dial taken BEFORE the proof lands).
 */
function bootMember({ verifyOriginIdentity: verifyDep } = {}) {
  const S = bootState();
  const clock = { t: 1_000_000 };
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member A' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member A' }) },
    now: () => clock.t,
    aliasOrigin: stubOrigin,
    ...(verifyDep ? { verifyOriginIdentity: verifyDep } : {}),
  });
  uplinks.push(uplink);
  return { uplink, clock };
}

function dialerRows(uplink) {
  const status = uplink.status() || {};
  return Array.isArray(status.dialer) ? status.dialer : [];
}

function coordRow() {
  return db.listMachineRows().find((row) => String(row.instanceId) === COORD) || null;
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-1c-alias-boot-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: POOL_TOKEN, previous: null, roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  tempDb.cloneDb(dir, { dbModule: db });
  await getMachinePool().load();
  stub = await startCoordinatorStub();
  stubPort = stub.server.address().port;
  stubOrigin = `http://127.0.0.1:${stubPort}`;
});

after(async () => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (stub) {
    for (const socket of stub.sockets) { try { socket.destroy(); } catch { /* expected: best-effort teardown */ } }
    try { stub.wss.close(); } catch { /* expected: best-effort teardown */ }
    await new Promise((resolve) => stub.server.close(resolve));
  }
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

beforeEach(() => {
  _resetOriginVerdictsForTests();
  manifestId = COORD;
  manifestRequests = 0;
  db.upsertMachineRow({ instanceId: COORD, url: DEAD_FORWARD, urls: [DEAD_FORWARD], displayName: 'Coord' });
  assert.equal(coordRow().peer, null, 'the fixture starts with no coordinator peer block');
});

afterEach(() => {
  for (const uplink of uplinks) {
    try { uplink.stop(); } catch { /* expected: an uplink that never armed */ }
  }
  uplinks = [];
  db.deleteMachineRow(COORD);
});

test('a dead-loopback member finds the coordinator over the alias, and the row keeps what the alias taught it', async () => {
  assert.ok(stubOrigin, 'the alias anchor points at the stub');
  const { uplink, clock } = bootMember();

  // Tick 1 (boot): the identity proof is kicked and the probe is UNKNOWN inside the boot grace — so
  // nothing is dialled yet.
  assert.equal(uplink.status().state, 'waiting', 'the boot grace dials nothing');

  // The alias is proven by the REAL identity proof against the REAL stub manifest (2xx, same instanceId).
  const taught = await waitFor(() => {
    const row = coordRow();
    return row && row.peer && row.peer.memberKey ? row.peer : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 15000), intervalMs: 50, label: 'the alias proof persists the coordinator peer' });
  assert.equal(taught.memberKey, COORD_MEMBER_KEY, 'the manifest key is the one stored');
  assert.deepEqual(taught.relayOrigins, [LEARNED_ORIGIN], 'the manifest origins are learned through the alias');
  assert.ok(manifestRequests >= 1, 'the proof really called the stub');

  // Tick 2: past the boot grace, the alias candidate is identity-proven, so the dial list is
  // [alias, dead-forward] — the deadlock is broken.
  clock.t += 120_000;
  uplink.tick();
  assert.equal(uplink.status().state, 'dialing', `the uplink dials: ${JSON.stringify(uplink.status().urls)}`);
  assert.deepEqual(uplink.status().urls, [stubOrigin, DEAD_FORWARD], 'the alias is dialled first, the dead forward last');

  // The REAL WS transport connects over the alias — the loop is LIVE, not merely "dialing".
  const loop = await waitFor(() => {
    const rows = dialerRows(uplink);
    return rows.length && rows[0].state === 'connected' ? rows[0] : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 15000), intervalMs: 50, label: 'the reach loop connects to the alias' });
  assert.equal(loop.url, `ws://127.0.0.1:${stubPort}/api/reach/attach`, 'the live loop is the alias, never the dead forward');
});

test('review fix: a proof that lands only AFTER the first dial moves the standing loop to the alias and links', async () => {
  // The GATE is the whole point: the production ordering is "dial the list as it is, then the proof
  // lands". A fixture that waits for the proof first hides the bug — the boot tick dials the dead
  // loopback forward ALONE, and every later tick hits `_startDial`'s idempotency guard.
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const gated = async (url, expectedId) => { await gate; return verifyOriginIdentity(url, expectedId); };

  const { uplink, clock } = bootMember({ verifyOriginIdentity: gated });

  // Tick 1 (boot): the boot grace dials nothing, and the gated proof is still in flight.
  assert.equal(uplink.status().state, 'waiting');

  clock.t += 120_000;
  uplink.tick(); // tick 2 — past the grace, the proof NOT landed: the plan is the dead forward alone.
  assert.deepEqual(uplink.status().urls, [DEAD_FORWARD], 'the first dial has only the dead loopback forward');
  assert.equal(uplink.status().state, 'dialing');

  // The proof lands now — the REAL identity proof against the REAL stub manifest, so the alias precedes it.
  release();
  const taught = await waitFor(() => {
    const row = coordRow();
    return row && row.peer && row.peer.memberKey ? row.peer : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 15000), intervalMs: 50, label: 'the alias proof persists the coordinator peer' });
  assert.equal(taught.memberKey, COORD_MEMBER_KEY);

  // Tick 3: the plan names the alias first, and the STANDING loop is re-aimed onto it.
  clock.t += 120_000;
  uplink.tick();
  assert.deepEqual(uplink.status().urls, [stubOrigin, DEAD_FORWARD],
    'the verified alias is dialled first, the dead forward last');

  // The REAL WS transport links on the alias — within the two ticks the fix allows.
  const loop = await waitFor(() => {
    const rows = dialerRows(uplink);
    return rows.length && rows[0].state === 'connected' ? rows[0] : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 15000), intervalMs: 50, label: 'the reach loop moves to the alias and links' });
  assert.equal(loop.url, `ws://127.0.0.1:${stubPort}/api/reach/attach`, 'the live loop is the alias, never the dead forward');

  // Tick 4: the loop is linked, so it stays put — the change is applied ONCE, never re-applied.
  clock.t += 120_000;
  uplink.tick();
  const after = dialerRows(uplink);
  assert.equal(after.filter((row) => row.state === 'connected').length, 1, 'exactly one live attach');
  assert.equal(after[0].url, `ws://127.0.0.1:${stubPort}/api/reach/attach`, 'still the alias');
});

test('an alias that answers ANOTHER instance id is never dialled, and nothing is persisted', async () => {
  manifestId = 'ctm-someone-else-3456';
  // The real proof against the real stub manifest: another id is `origin_foreign`, never a pass.
  const verdict = await verifyOriginIdentity(stubOrigin, COORD);
  assert.equal(verdict.ok, false, 'a manifest naming another instance is not verified');
  assert.equal(verdict.code, 'origin_foreign');

  const { uplink, clock } = bootMember();
  await waitFor(() => manifestRequests >= 1, { timeoutMs: Math.min(HANG_GUARD_MS, 15000), intervalMs: 25, label: 'the boot proof reached the stub' });

  assert.equal(coordRow().peer, null, 'a foreign manifest pins no key and stores no origin');

  clock.t += 120_000;
  uplink.tick();
  assert.deepEqual(uplink.status().urls, [DEAD_FORWARD], 'the unproven alias never enters the dial list');

  // And the loop never reaches the stub: no live attachment to a foreign origin.
  assert.equal(dialerRows(uplink).some((row) => row.state === 'connected' && String(row.url).includes(`:${stubPort}/`)), false,
    'the member never attaches to a foreign origin');
});
