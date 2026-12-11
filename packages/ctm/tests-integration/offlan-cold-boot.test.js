'use strict';

// tests-integration/offlan-cold-boot.test.js — a member comes up off-LAN holding only local state.
//
// THE SCENARIO THIS PINS. A member comes up off the local network with NO cached proof verdict — a cold
// boot — and holds ONLY local state:
//   * its coordinator row (relayOrigins: [] — the manifest never carried one, or a bad refresh
//     emptied it);
//   * the pool-uplink origin MEMORY (lib/pool-uplink-origin-memory.js `pool-uplink-origins.json`)
//     naming the one origin O a PAST proof passed for that coordinator;
//   * the pool file (its bearer);
//   * the member's own signing key.
// The coordinator's LAN url is a CLOSED loopback port (off-LAN, so the LAN dial black-holes).
//
// What must happen: `startPoolUplinkAtBoot` reads O back from the memory, seeds it dialable at
// once, re-proves it off the tick, links the reach loop to it, and its announce
// (`POST /api/reach/links`) comes back 200 — all within the first dial, with the process starting from
// nothing but local state. An off-LAN member boots and links over a remembered
// origin".
//
// Topology, and the ONE seam. O is a real `node:https` server on 127.0.0.1, carrying a self-signed
// leaf MINTED IN-PROCESS by lib/lan-tls.js (`ensureLanTlsMaterial` — no openssl binary, no checked-in
// PEM, no embedded private key). Its manifest, announce and `/api/reach/attach` upgrade are the three
// real endpoints the production code calls. Because the memory store normalises every origin to
// `https:` (lib/pool-uplink-origin-memory.js `_normalizeHttpsOrigin`), O cannot be plain-http loopback
// the way the alias-bootstrap fixture spells its anchor — so the ONE departure from production wiring
// is TLS trust, injected exactly where the code already allows it:
//   * the DIALER: `startPoolUplinkAtBoot`'s `dialer` dep (lib/pool-uplink-boot.js:414, forwarded at
//     :669, where production builds `uplink.createPoolDialer({...})`) — here the SAME production
//     `createPoolDialer` (lib/pool-uplink.js:810) with `WebSocketImpl` (reaches lib/reach-dialer.js
//     `createReachDialer` at :174, used at :548) and `fetchImpl` that accept the self-signed loopback
//     leaf. Rejecting an unverified leaf is right for a REAL relay; it is noise for a loopback stub.
//   * the PROOF: `startPoolUplinkAtBoot`'s `verifyOriginIdentity` dep (lib/pool-uplink-boot.js:414) —
//     the SAME production `verifyOriginIdentity` (lib/peer-identity.js:985) with a loopback fetchImpl.
// Everything else — the memory read, the plan, the reach transport, the announce, the row — is the
// production path. No real network, no port 3456/3457, no CLI login.
//
// Tier: integration (real loopback sockets). Nothing is written inside the tree.
//
// @test-inputs: ../lib/pool-uplink-boot.js ../lib/pool-uplink.js ../lib/reach-dialer.js
//   ../lib/pool-uplink-origin-memory.js ../lib/peer-identity.js ../lib/lan-tls.js ../lib/machine-pool.js
//   ../lib/machine-registry.js ../lib/peer-sign.js ../db.js

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const { WebSocket, WebSocketServer } = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const tempDb = require('../tests/helpers/temp-db');

const db = require('../db');
const { startPoolUplinkAtBoot, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const { createPoolDialer } = require('../lib/pool-uplink');
const { ensureLanTlsMaterial } = require('../lib/lan-tls');
const { verifyOriginIdentity } = require('../lib/peer-identity');
const { loadMemberIdentity } = require('../lib/peer-sign');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename) || 30000;
const WAIT_MS = Math.min(HANG_GUARD_MS, 15000);

// Generic fixtures only.
const COORD = 'coord-a';
const MEMBER = 'member-b';
const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
const COORD_MEMBER_KEY = crypto.generateKeyPairSync('ed25519').publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64');

let dir = '';
let savedDataDir;
let stub = null;
let stubOrigin = '';
let stubPort = 0;
let lanDead = '';
let uplinks = [];
let manifestRequests = 0;
let announceRequests = 0;
let attachRequests = 0;

/** A `ws` whose TLS dials accept the self-signed loopback leaf (the `WebSocketImpl` seam). */
class LooseWebSocket extends WebSocket {
  constructor(url, options = {}) {
    super(url, { ...options, rejectUnauthorized: false });
  }
}

/** The loopback fetch the proof and announce dial with: real `https.request`, no leaf verification. */
function looseFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(String(url), {
      method: init.method || 'GET',
      headers: init.headers || {},
      rejectUnauthorized: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: async () => Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (init.body !== undefined && init.body !== null) req.write(init.body);
    req.end();
  });
}

/** The coordinator stub O: the identity manifest, the announce, and the attach upgrade, over TLS. */
function startCoordinatorStub(tls) {
  const sockets = new Set();
  const server = https.createServer({ key: tls.keyPem, cert: tls.certPem }, (req, res) => {
    const pathname = new URL(req.url || '/', 'https://127.0.0.1').pathname;
    if (pathname === '/api/instance/manifest') {
      manifestRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ instanceId: COORD, peer: { memberKey: COORD_MEMBER_KEY, relayOrigins: [] } }));
      return;
    }
    if (pathname === '/api/reach/links') {
      req.resume();
      req.on('end', () => {
        announceRequests += 1;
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
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    attachRequests += 1;
    wss.handleUpgrade(req, socket, head, () => { /* keep the socket open: a live loop */ });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, wss, sockets }));
  });
}

/** The boot state the real wiring reads. */
function bootState() {
  return {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: POOL_ID, coordinatorIds: [COORD] } }),
      activePoolId: () => POOL_ID,
    },
    machineRegistry: require('../lib/machine-registry'),
    dbModule: db,
    populationSelfInstanceId: () => MEMBER,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: http.createServer((req, res) => { res.writeHead(404); res.end(); }),
    poolUplink: null,
  };
}

/** Boot ONE member: the production wiring, the production dialer, TLS relaxed for the loopback stub. */
function bootMember() {
  const S = bootState();
  const clock = { t: 1_000_000 };
  const dialer = createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => MEMBER,
    selfName: () => 'Member A',
    httpServer: S._reachAppServer,
    fetchImpl: looseFetch,
    WebSocketImpl: LooseWebSocket,
  });
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member A' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member A' }) },
    now: () => clock.t,
    aliasOrigin: '', // no alias anchor — the ONLY way home is the remembered origin O
    dialer,
    verifyOriginIdentity: (origin, expectedId) => verifyOriginIdentity(origin, expectedId, { fetchImpl: looseFetch }),
  });
  uplinks.push(uplink);
  return { uplink, clock };
}

function dialerRows(uplink) {
  const status = uplink.status() || {};
  return Array.isArray(status.dialer) ? status.dialer : [];
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cold-boot-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  // Local state, and NOTHING else: the pool file, then the member's own signing key.
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: POOL_TOKEN, previous: null, roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  tempDb.cloneDb(dir, { dbModule: db });
  await getMachinePool().load();
  loadMemberIdentity({ dataDir: dir }); // the member key pair, minted under the temp data dir
  const tls = await ensureLanTlsMaterial({ dataDir: dir, ips: ['127.0.0.1'], hostname: 'localhost' });
  stub = await startCoordinatorStub(tls);
  stubPort = stub.server.address().port;
  stubOrigin = `https://127.0.0.1:${stubPort}`;
  lanDead = `https://127.0.0.1:${await pickPortNumber()}`; // a closed loopback port: the dead LAN address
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
  manifestRequests = 0;
  announceRequests = 0;
  attachRequests = 0;
  // The ONLY local dial state: the coordinator row with NO relay origin...
  db.upsertMachineRow({
    instanceId: COORD, displayName: 'Coord', url: lanDead, urls: [lanDead],
    peer: { memberKey: COORD_MEMBER_KEY, relayOrigins: [] },
  }, { peerSource: 'manifest' });
  // ...and the origin memory naming O.
  fs.writeFileSync(path.join(dir, 'pool-uplink-origins.json'), JSON.stringify({
    version: 2,
    coordinators: { [COORD]: [{ url: stubOrigin, at: 1_000_000, provenAt: 1_000_000 }] },
  }, null, 2), { mode: 0o600 });
});

afterEach(() => {
  for (const uplink of uplinks) {
    try { uplink.stop(); } catch { /* expected: an uplink that never armed */ }
  }
  uplinks = [];
  db.deleteMachineRow(COORD);
});

test('a cold off-LAN boot links over the remembered origin, and the announce returns 200', async () => {
  assert.ok(stubOrigin, 'the remembered origin points at the loopback stub');
  const { uplink, clock } = bootMember();

  // Boot tick: inside the boot grace, so the probe is UNKNOWN and nothing is dialled yet — but the
  // remembered origin is already in the plan, and the proof is kicked off the tick.
  const planUrls = (uplink.status() || {}).urls || [];
  assert.ok(planUrls.includes(stubOrigin), `the remembered origin is in the boot plan: ${JSON.stringify(planUrls)}`);

  // Past the grace: dial. The dead LAN url is tried, refused, and the loop walks to O.
  clock.t += 120_000;
  uplink.tick();
  assert.equal(uplink.status().state, 'dialing', 'the uplink dials after the boot grace');

  // The REAL reach transport links to O.
  const loop = await waitFor(() => {
    const rows = dialerRows(uplink);
    return rows.find((row) => row.state === 'connected') || false;
  }, { timeoutMs: WAIT_MS, intervalMs: 50, label: 'the reach loop links over the remembered origin' });
  assert.equal(loop.url, `wss://127.0.0.1:${stubPort}/api/reach/attach`, 'the live loop is the remembered origin O');
  assert.ok(attachRequests >= 1, 'the attach upgrade really reached O');

  // The announce (`POST /api/reach/links`) came back 200 — the coordinator accepted the link row.
  const announced = await waitFor(() => {
    const verdict = (uplink.status() || {}).lastAnnounce;
    return verdict && verdict.status === 200 ? verdict : false;
  }, { timeoutMs: WAIT_MS, intervalMs: 50, label: 'the announce returns 200' });
  assert.equal(announced.status, 200, 'O accepted the announce');
  assert.ok(announceRequests >= 1, 'the announce really reached O');

  // And the proof really read O's manifest (identity re-checked off the tick).
  assert.ok(manifestRequests >= 1, 'the identity proof read O');
});

test('the row alone would not do it — the memory is what carries the member home', async () => {
  // With no remembered origin the plan is the dead LAN url ONLY: the memory file is the whole
  // difference (this is the negative half of the invariant, on the same local state).
  fs.rmSync(path.join(dir, 'pool-uplink-origins.json'), { force: true });
  _resetOriginVerdictsForTests();
  const { uplink, clock } = bootMember();
  clock.t += 120_000;
  uplink.tick();
  const urls = (uplink.status() || {}).urls || [];
  assert.equal(urls.includes(stubOrigin), false, `without the memory, O is not dialled: ${JSON.stringify(urls)}`);
  assert.deepEqual(urls, [lanDead], 'only the dead LAN url remains');
});
