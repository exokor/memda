'use strict';

// The LINK MESH on the REAL boot wiring, and the MEASUREMENT.
//
// TOPOLOGY — two roles, both in this process, over the production modules:
//
//   M  the MEMBER. The REAL `lib/pool-uplink-boot.js startPoolUplinkAtBoot` over a REAL cloned temp DB
//      (tests/helpers/temp-db.js, H-4), a REAL primed machine-pool singleton, REAL registry rows and
//      the REAL `machine_self.outbound_only` cache. It starts BOTH chains: the coordinator UPLINK and
//      the link MESH. `S.poolLinkMesh` is the shipped object — this file asserts on it directly.
//   T  the RELAY TERMINATOR. The fixture of tests-integration/fleet-relay-only-member.test.js, reduced
//      to what this test needs: an origin in front of C that forwards every request and — the whole
//      point — DROPS every `x-ctm-*` / forwarding header (that box's `RELAY_STRIPPED_RE`), exactly as
//      `plugins/relay/src/client.js` does. It records what it saw.
//   C  the COORDINATOR. A stub serving the routes M's dial loop really calls (`GET
//      /api/instance/manifest`, `POST /api/reach/links`, the `/api/reach/attach` upgrade), behind the
//      REAL auth wall: every connection is MARKED as a plugin ingress before the handler runs, and the
//      handler calls the REAL `lib/auth-context.js resolveAuthContext`. The answer is therefore measured
//      against the shipped decision, not a re-implementation.
//
// WHY THE MARK IS THE WHOLE TEST. (`lib/auth-context.js` ~:440) refuses a PEER credential on a
// plugin ingress socket unless one of five exemptions matches; the mark is
// `socket[Symbol.for('ctm.ingress.plugin')]` (lib/plugin-ingress.js:25). The same mark also vetoes
// `isLoopbackRequest` (`@memda/shared/request-provenance.js` ~:392) — the loopback-trust shortcut
// would otherwise authenticate the request before the decision is reached. So marking the accepted socket is
// both necessary and sufficient to put the request in front of the real decision.
//
// WHAT IT PROVES:
//   With the fact in force, M holds ONE link per pool peer ≠ self ≠ coordinator, keyed by
//          roster INSTANCE ID, dialling exactly the peer's `lan`|`relay` candidates.
//   A peer removed from the roster has its link stopped within one reconcile.
//   The fact going OFF stops every mesh link; the coordinator uplink is not the mesh's.
//   The link-row announce (`lib/pool-uplink.js` `_announce`, the real signed
//          `POST /api/reach/links`) reaches C through the relay terminator and is ADMITTED. The
//          measured answer on the pre-exemption tree was a refusal — `peer-via-phone-ingress`, 401 —
//          and the exemption added for it (`_isSignedLinkAnnounceRoute`) is SIGNATURE-GATED,
//          which the control below pins on the same ingress.
//   Through the REAL manifest builder: `executionHost.reach === 'link-only'` and no `lanTls`
//          pin, with the fact in force; today's manifest with it off.
//
// FIXTURE DEPARTURES, stated up front:
//   * The terminator is a PLAIN-HTTP origin. A production relay origin is `https://…`, but M dials the
//     coordinator row's url verbatim (`lib/pool-uplink.js` `_announce` → `${base}/api/reach/links`),
//     and an in-process test cannot make the process trust a throwaway CA (`NODE_EXTRA_CA_CERTS` is
//     read at process start). The decision under measurement depends only on the ingress SOCKET MARK
//     and the `Signature-Input` header — neither is affected by TLS — so the departure does not touch
//     the thing measured.
//   * C's registry is this process's registry (one DB). M's own row is therefore written here the way
//     a COORDINATOR would hold it — id + advertised `memberKey` — because that is the row the auth
//     wall reads to resolve the announce's signing key (`lib/peer-identity.js` `_rosterKeyFor`).
//
// Tier: integration. Real sockets on 127.0.0.1 (ephemeral), no child process, nothing written in-tree.

// @test-inputs: ../lib/pool-uplink-boot.js ../lib/pool-uplink.js ../lib/pool-link-mesh.js
//               ../lib/member-dial-candidates.js ../lib/instance-manifest.js ../lib/auth-context.js
//               ../lib/peer-identity.js ../lib/peer-sign.js ../lib/machine-self.js ../lib/machine-pool.js ../db.js
//               ../lib/machine-access-status.js ../lib/server-config.js
//               ../tests/helpers/temp-db.js ../../../shared/request-provenance.js

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { WebSocketServer } = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const tempDb = require('../tests/helpers/temp-db');

const db = require('../db');
const machineSelf = require('../lib/machine-self');
const accessStatus = require('../lib/machine-access-status');
const { bindHostClass } = require('../lib/server-config');
const { startPoolUplinkAtBoot, outboundLinkStatus, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const poolUplink = require('../lib/pool-uplink');
const machineRegistry = require('../lib/machine-registry');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');
const { buildInstanceManifest } = require('../lib/instance-manifest');
const { resolveAuthContext } = require('../lib/auth-context');
const { selfMemberKey } = require('../lib/peer-identity');
const peerSign = require('../lib/peer-sign');
const reachApi = require('../lib/api/reach');

// A waitFor that can never outlive the file's own hang guard.
const HANG_GUARD_MS = hangGuardMsFor(__filename) || 20000;

const MEMBER = 'ctm-wp2-member-3456';
const COORD = 'ctm-wp2-coord-3456';
const PEER1 = 'ctm-wp2-peer-1-3456';
const PEER2 = 'ctm-wp2-peer-2-3456';
const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.${crypto.randomBytes(32).toString('base64url')}`;
// The off-LAN address an outbound-only sibling advertises about itself (its relay origin).
const PEER1_ORIGIN = 'https://wp2-peer-1.r.example.test';
const PEER2_ORIGIN = 'https://wp2-peer-2.r.example.test';
// Peer 2 also advertises a PINNED LAN listener, so the `lan` kind is exercised beside `relay`.
const PEER2_LAN = 'https://wp2-peer-2.lan.example.test:3556';
const LAN_FINGERPRINT = 'ab'.repeat(32);
const PEER_KEY = () => crypto.generateKeyPairSync('ed25519').publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64');
// A loopback forward (a copied hub ssh forward) and a bare LAN url: neither is a member↔member address.
const LOOPBACK_FORWARD = 'http://127.0.0.1:4556';
const BARE_LAN_URL = 'http://192.0.2.5:3556';

let PEER1_KEY = '';
let PEER2_KEY = '';

const INGRESS_PLUGIN_MARK = Symbol.for('ctm.ingress.plugin');
/** The relay's own header rule (plugins/relay/src/client.js PROXY_HEADER_RE); the fixture copies it. */
const RELAY_STRIPPED_RE = /^(x-ctm-|x-forwarded-|x-real-ip$|forwarded$|cf-connecting-ip$|true-client-ip$|x-original-host$|x-ms-original-host$)/i;

let dir = '';
let savedDataDir = '';
let terminator = null;
let coordStub = null;
let authCalls = [];
let boots = [];

// ------------------------------------------------------------------------------------------------
// C — the coordinator: the real routes, behind the real auth wall
// ------------------------------------------------------------------------------------------------

/** The one bearer reader, spelled as the real request path spells it. */
function getAuthToken(req, url) {
  const bearer = /^bearer\s+(\S+)/i.exec(String((req && req.headers && req.headers.authorization) || ''));
  if (bearer) return bearer[1];
  return (url && url.searchParams && url.searchParams.get('token')) || null;
}

/**
 * The coordinator stub. Every accepted socket carries the plugin-ingress mark BEFORE a handler sees it,
 * and the handler asks the REAL `resolveAuthContext` — so every branch behind it decides.
 */
function startCoordinatorStub() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'coord.example'}`);
    const auth = resolveAuthContext(req, url, {
      config: {},
      env: {},
      getAuthToken,
      isLocalhost: isLoopbackRequest,
    });
    authCalls.push({ method: req.method, url: url.pathname, authenticated: auth.authenticated === true, source: String(auth.source || '') });
    if (auth.authenticated !== true) {
      req.resume();
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: auth.source || 'unauthorized' }));
      return;
    }
    if (url.pathname === '/api/instance/manifest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ instanceId: COORD, displayName: 'Coordinator' }));
      return;
    }
    if (url.pathname === '/api/reach/links') {
      // The REAL route handler, not a 200 stub. The fifth exemption
      // (`_isSignedLinkAnnounceRoute`) admits this POST on the PRESENCE of a `Signature-Input`; the
      // handler is the SECOND shipped decision, and it refuses a caller whose signature did not prove
      // an identity (`reach_link_peer_required`) — so the forged cases below are measured against the
      // real answer, not the wall's presence gate.
      req.ctmAuth = auth;
      reachApi.handleLinksCreate(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'handler_error' }));
      });
      return;
    }
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  server.on('connection', (socket) => {
    // The plugin-ingress mark (lib/plugin-ingress.js:25): what keys on, and what vetoes
    // `isLoopbackRequest` so the loopback shortcut cannot authenticate ahead of it.
    socket[INGRESS_PLUGIN_MARK] = { pluginId: 'relay', listenerId: 'relay' };
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  // The reach transport M's dialer opens — accepted and kept, so a live loop is what M sees.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => { /* keep the socket: a live loop */ });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, wss, sockets, port: server.address().port }));
  });
}

// ------------------------------------------------------------------------------------------------
// T — the relay terminator (fleet-relay-only-member.test.js, reduced)
// ------------------------------------------------------------------------------------------------

/** The relay origin: forwards every request to C, DROPS every `x-ctm-*`/forwarding header, records. */
function startTerminator({ targetPort }) {
  const observed = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = {};
      let authorizationSeen = false;
      let signatureSeen = false;
      for (const [name, value] of Object.entries(req.headers)) {
        if (RELAY_STRIPPED_RE.test(name)) continue; // the relay's anti-spoofing rule
        if (name === 'connection' || name === 'content-length' || name === 'transfer-encoding' || name === 'upgrade') continue;
        if (name === 'authorization') authorizationSeen = true;
        if (name === 'signature-input' || name === 'signature') signatureSeen = true;
        headers[name] = value;
      }
      const record = { method: req.method, url: String(req.url || ''), authorizationSeen, signatureSeen, status: 0 };
      observed.push(record);
      const upstream = http.request({
        host: '127.0.0.1', port: targetPort, method: req.method, path: req.url,
        headers: { ...headers, 'content-length': body.length },
      }, (up) => {
        const out = [];
        up.on('data', (chunk) => out.push(chunk));
        up.on('end', () => {
          record.status = up.statusCode || 502;
          res.writeHead(up.statusCode || 502, { 'content-type': (up.headers && up.headers['content-type']) || 'application/json' });
          res.end(Buffer.concat(out));
        });
      });
      upstream.on('error', (error) => {
        record.status = 502;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String((error && error.message) || error) }));
      });
      upstream.end(body);
    });
  });
  // The dial loop's WS upgrade is not what this file measures; accept and keep it so the loop is live.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => { /* keep the socket: a live loop */ });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server, wss, observed, port: server.address().port, origin: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

// ------------------------------------------------------------------------------------------------
// M — the member's boot state, rows and helpers
// ------------------------------------------------------------------------------------------------

/** The boot state the real wiring reads, over the process's own primed pool + cloned DB. */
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
 * A MESH dialer double. The transport is not what this file measures — the WIRING and the roster are —
 * so read the real `_peerUrls` plan through a dialer that only records what it was asked
 * to dial. `isLive()`/`status()` report a live attach so `status()` reads `linked`.
 */
function makeMeshDialerFactory() {
  const created = [];
  return {
    created,
    factory() {
      const record = { starts: [], stops: 0 };
      const dialer = {
        record,
        start({ urls = [], coordinatorId = '' } = {}) { record.starts.push({ urls: [...urls], coordinatorId }); return true; },
        stop() { record.stops += 1; },
        isLive() { return true; },
        status() { return [{ grantId: 'wp2-mesh', state: 'connected' }]; },
        lastError() { return ''; },
      };
      created.push(dialer);
      return dialer;
    },
  };
}

/**
 * Boot M through the REAL wiring. `dialer` replaces the UPLINK's transport (a double for the tests that
 * do not exercise the announce); the mesh always gets the recording double above.
 */
function bootMember({ dialer } = {}) {
  const S = bootState();
  const meshDialers = makeMeshDialerFactory();
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member' }) },
    now: () => 1_000_000,
    aliasOrigin: '',
    meshDialerFactory: meshDialers.factory,
    logger: null,
    ...(dialer ? { dialer } : {}),
  });
  const boot = { S, uplink, meshDialers };
  boots.push(boot);
  return boot;
}

const meshStatus = (boot) => (boot.S.poolLinkMesh ? boot.S.poolLinkMesh.status() : null);

/** The `machines` DB file, found by name (the reader tests-integration/fleet-relay-only-member.test.js uses). */
function boxDbFor(table, { readonly = false } = {}) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    const handle = new Database(file, { readonly, timeout: 5000 });
    const has = handle.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (has) return handle;
    handle.close();
  }
  return null;
}

/** One registry row, written directly: a RELAY-ONLY row has no url, which `db.upsertMachineRow` refuses. */
function putMachineRow({ instanceId, displayName = '', url = '', urls = [], lanTls = null, peer = null }) {
  const handle = boxDbFor('machines');
  assert.ok(handle, `a machines table exists in ${dir}`);
  try {
    handle.prepare(`INSERT OR REPLACE INTO machines
        (instance_id, display_name, url, memda_url, enabled, health, health_detail, last_seen_at, created_at, updated_at, urls_json, lan_tls_json, peer_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(instanceId, displayName, url, '', 1, 'reachable', '', Date.now(),
        '2026-12-01 00:00:00', '2026-12-01 00:00:00', JSON.stringify(urls),
        JSON.stringify(lanTls || {}), JSON.stringify(peer || {}));
  } finally {
    handle.close();
  }
}

function deleteMachineRow(instanceId) {
  const handle = boxDbFor('machines');
  assert.ok(handle, `a machines table exists in ${dir}`);
  try {
    handle.prepare('DELETE FROM machines WHERE instance_id = ?').run(instanceId);
  } finally {
    handle.close();
  }
}

/** Put the fact in force (or not) through the REAL cache + its own notifier. */
async function primeFact(outboundOnly) {
  machineSelf.configure({
    db: {
      getMachineSelf: async () => ({ display_name: 'Member', outbound_only: outboundOnly }),
      setMachineSelf: async (patch) => ({ display_name: 'Member', outbound_only: patch.outbound_only }),
    },
  });
  await machineSelf.load();
  assert.equal(machineSelf.current().outboundOnly, outboundOnly === 1, 'the fixture primed the fact');
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp2-outbound-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  // The mesh's roster is the POOL membership — every host here is a member.
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 1, updatedAt: Date.now(), by: '' },
    members: [MEMBER, COORD, PEER1, PEER2],
  }, null, 2), { mode: 0o600 });
  tempDb.cloneDb(dir, { dbModule: db });
  await getMachinePool().load();
  assert.deepEqual(getMachinePool().members().sort(), [COORD, MEMBER, PEER1, PEER2].sort(), 'the fixture pool holds all four hosts');

  coordStub = await startCoordinatorStub();
  terminator = await startTerminator({ targetPort: coordStub.port });
  PEER1_KEY = PEER_KEY();
  PEER2_KEY = PEER_KEY();
});

after(async () => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  for (const fixture of [terminator, coordStub]) {
    if (!fixture) continue;
    for (const socket of fixture.sockets || []) { try { socket.destroy(); } catch { /* expected: best-effort teardown */ } }
    try { fixture.wss.close(); } catch { /* expected: best-effort teardown */ }
    await new Promise((resolve) => fixture.server.close(resolve));
  }
  terminator = null;
  coordStub = null;
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch cleanup */ }
});

beforeEach(async () => {
  machineSelf._resetForTests();
  poolUplink._resetForTests();
  _resetOriginVerdictsForTests();
  authCalls = [];
  if (terminator) terminator.observed.length = 0;
  for (const boot of boots) { try { boot.uplink.stop(); } catch { /* expected: never armed */ } }
  boots = [];
  for (const id of [COORD, PEER1, PEER2, MEMBER]) deleteMachineRow(id);

  // The fact IN FORCE, the coordinator reachable through the RELAY TERMINATOR, and two peers
  // reachable off-LAN over the addresses each advertises about itself. A peer row's `peer` block
  // reads back only with a valid Ed25519 `memberKey` (db/parts/08-migrate-to-2.js `_machinePeer`), so
  // each peer pins one — exactly as a roster push from that box would.
  await primeFact(1);
  putMachineRow({ instanceId: COORD, displayName: 'Coordinator', url: terminator.origin });
  putMachineRow({
    instanceId: PEER1,
    displayName: 'Peer 1',
    // A loopback forward the row also carries: it is never dialled when a real address exists.
    url: LOOPBACK_FORWARD,
    peer: { memberKey: PEER1_KEY, relayOrigins: [PEER1_ORIGIN] },
  });
  putMachineRow({
    instanceId: PEER2,
    displayName: 'Peer 2',
    lanTls: { fingerprint: LAN_FINGERPRINT, urls: [PEER2_LAN] },
    peer: { memberKey: PEER2_KEY, relayOrigins: [PEER2_ORIGIN] },
  });
});

afterEach(() => {
  for (const boot of boots) {
    try { if (boot.S.poolLinkMesh) boot.S.poolLinkMesh.stop(); } catch { /* expected: never armed */ }
    try { boot.uplink.stop(); } catch { /* expected: never armed */ }
  }
  boots = [];
});

// ------------------------------------------------------------------------------------------------
// One link per pool peer, keyed by instance id
// ------------------------------------------------------------------------------------------------

test('M holds ONE link per pool peer ≠ self ≠ coordinator, keyed by instance id, on the peer dial list', async () => {
  const boot = bootMember();
  await waitFor(() => meshStatus(boot) && meshStatus(boot).length >= 2, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the mesh reconciles at boot' });
  const status = meshStatus(boot);
  assert.deepEqual(status.map((row) => row.peerId), [PEER1, PEER2], 'one link per peer, in peer-id order');
  assert.equal(status.some((row) => row.peerId === MEMBER), false, 'a member never dials itself');
  assert.equal(status.some((row) => row.peerId === COORD), false, 'the coordinator link is the UPLINK’s, not the mesh’s');
  assert.equal(status.filter((row) => row.state === 'linked').length, 2, `both links report the dialer’s live attach: ${JSON.stringify(status)}`);
  // Exactly the peer's `lan`|`relay` candidates, in the one ordering's own order — peer 1's
  // relay origin (its loopback forward is never dialled), peer 2's pinned LAN listener THEN its relay.
  const dialed = Object.fromEntries(boot.meshDialers.created.map((dialer) => [dialer.record.starts[0].coordinatorId, dialer.record.starts[0].urls]));
  assert.deepEqual(dialed[PEER1], [PEER1_ORIGIN], 'peer 1 is dialled at its relay origin, never its loopback forward');
  assert.deepEqual(dialed[PEER2], [PEER2_LAN, PEER2_ORIGIN], 'peer 2 is dialled at its pinned LAN listener, then its relay origin');
  assert.equal(boot.meshDialers.created.length, 2, 'ONE dialer per peer — never one shared loop');
});

test('a peer with no `lan`/`relay` candidate (a bare LAN url only) is never dialled', async () => {
  // `row`/`loopback`/`alias` are the UPLINK's bootstrap, never a member↔member address — a peer
  // reachable on the LAN advertises a PINNED listener (`lanTls`), which is the `lan` kind.
  putMachineRow({ instanceId: PEER1, displayName: 'Peer 1', url: BARE_LAN_URL, peer: { memberKey: PEER1_KEY } });
  const boot = bootMember();
  await waitFor(() => meshStatus(boot) && meshStatus(boot).some((row) => row.peerId === PEER1), { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the mesh reconciles' });
  const row = meshStatus(boot).find((entry) => entry.peerId === PEER1);
  assert.equal(row.state, 'no_url', `a row with no peer dial address holds no link: ${JSON.stringify(row)}`);
  assert.equal(
    boot.meshDialers.created.some((dialer) => dialer.record.starts.some((start) => start.coordinatorId === PEER1)),
    false,
    'and no dialer was ever started for it',
  );
});

// ------------------------------------------------------------------------------------------------
// A departure stops within one reconcile
// ------------------------------------------------------------------------------------------------

test('a peer removed from the roster has its link stopped within one reconcile', async () => {
  const boot = bootMember();
  await waitFor(() => meshStatus(boot) && meshStatus(boot).length >= 2, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'two links up' });
  const before = boot.meshDialers.created.slice();
  const peerOneDialer = before.find((dialer) => dialer.record.starts[0].coordinatorId === PEER1);
  const peerTwoDialer = before.find((dialer) => dialer.record.starts[0].coordinatorId === PEER2);

  deleteMachineRow(PEER1);
  boot.S.poolLinkMesh.reconcile();

  assert.deepEqual(meshStatus(boot).map((row) => row.peerId), [PEER2], 'the departed peer’s link is gone');
  assert.equal(peerOneDialer.record.stops, 1, 'and its dialer was stopped');
  assert.equal(peerTwoDialer.record.stops, 0, 'the surviving peer’s link is untouched');
});

// ------------------------------------------------------------------------------------------------
// The fact going off stops every mesh link
// ------------------------------------------------------------------------------------------------

test('the fact going OFF stops every mesh link, and the coordinator uplink is not the mesh’s', async () => {
  const boot = bootMember();
  await waitFor(() => meshStatus(boot) && meshStatus(boot).length >= 2, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'two links up' });
  const dialers = boot.meshDialers.created.slice();
  // The real write path: lib/machine-self.js setSelf → the fact's own notifier → the mesh reconciles.
  await machineSelf.setSelf({ outbound_only: 0 });
  assert.equal(machineSelf.current().outboundOnly, false, 'the fact is off');
  assert.deepEqual(meshStatus(boot), [], 'the mesh holds nothing');
  assert.equal(dialers.length, 2, 'both peers had a link');
  assert.equal(dialers.every((dialer) => dialer.record.stops === 1), true, 'every link was stopped');
  assert.ok(boot.S.poolUplink, 'the coordinator uplink is a SEPARATE chain and still exists');
});

test('control: with the fact off from the start the mesh dials nothing at all', async () => {
  machineSelf._resetForTests();
  await primeFact(0);
  const boot = bootMember();
  assert.deepEqual(meshStatus(boot), [], 'a normal member holds no mesh links');
  assert.equal(boot.meshDialers.created.length, 0, 'and creates no dialer');
  boot.S.poolLinkMesh.reconcile();
  assert.equal(boot.meshDialers.created.length, 0, 'a later reconcile changes nothing either');
});

// ------------------------------------------------------------------------------------------------
// The advertisement, through the real manifest builder
// ------------------------------------------------------------------------------------------------

test('the manifest marks executionHost.reach = link-only and publishes no lanTls pin', async () => {
  const on = buildInstanceManifest({ env: {}, machineSelf: machineSelf.current() });
  assert.equal(on.executionHost.reach, 'link-only', `the manifest carries the link-only mark: ${JSON.stringify(on.executionHost)}`);
  assert.equal(on.executionHost.outboundOnly, true, 'and the fact itself');
  assert.equal(on.lanTls, undefined, 'a link-only machine publishes NO LAN TLS pin');

  await machineSelf.setSelf({ outbound_only: 0 });
  const off = buildInstanceManifest({ env: {}, machineSelf: machineSelf.current() });
  assert.equal('reach' in off.executionHost, false, 'with the fact off the mark is absent (today’s manifest)');
  assert.equal(off.executionHost.outboundOnly, false);
});

// ------------------------------------------------------------------------------------------------
// The announce through the relay terminator
// ------------------------------------------------------------------------------------------------

test('the signed link-row announce reaches the coordinator through the relay origin and is ADMITTED', async () => {
  // The auth wall resolves the announce's signing key from M's own roster row (`_rosterKeyFor`), so
  // this process — playing C — holds M's row exactly as a coordinator would.
  putMachineRow({ instanceId: MEMBER, displayName: 'Member', peer: { memberKey: selfMemberKey() } });
  assert.ok(selfMemberKey(), 'this process has a member identity to sign with');

  const boot = bootMember(); // the REAL uplink dialer: `_announce` runs the shipped code path
  boot.uplink.tick();

  const hit = await waitFor(() => terminator.observed.find((entry) => entry.method === 'POST' && entry.url === '/api/reach/links') || false,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the announce reached the terminator' });
  await waitFor(() => (hit.status ? hit : false), { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the coordinator answered the announce' });

  // MEASUREMENT: the recorded status of the signed announce on the plugin ingress.
  assert.equal(hit.status, 200, `a signed POST /api/reach/links on the relay ingress is ADMITTED (recorded ${hit.status}); before this change’s exemption it was refused 401 peer-via-phone-ingress`);
  assert.equal(hit.signatureSeen, true, 'the announce is SIGNED (Signature-Input/Signature) — the exemption is signature-gated, not route-only');
  assert.equal(hit.authorizationSeen, true, 'the pool bearer rides through (a real relay does not strip authorization)');
  const admitted = authCalls.find((call) => call.method === 'POST' && call.url === '/api/reach/links');
  assert.ok(admitted, `the announce was judged by the REAL auth wall: ${JSON.stringify(authCalls)}`);
  assert.equal(admitted.source, 'machine-pool', `and admitted on the pool principal: ${JSON.stringify(admitted)}`);
});

test('control: the SAME announce on the SAME ingress WITHOUT a signature is still refused 401', async () => {
  // The exemption is gated on a present `Signature-Input`, exactly as the signed peer route is.
  // An unsigned announce on the plugin ingress takes the refusal — the answer measured before
  // the exemption existed.
  const body = JSON.stringify({ grantorInstanceId: MEMBER, grantorName: 'Member', grantToken: POOL_TOKEN });
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${terminator.origin}/api/reach/links`, {
      method: 'POST',
      headers: { authorization: `Bearer ${POOL_TOKEN}`, 'x-ctm-sync-peer': MEMBER, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(status, 401, `an unsigned announce on the relay ingress is refused (got ${status})`);
  const refused = authCalls.find((call) => call.method === 'POST' && call.url === '/api/reach/links' && call.authenticated === false);
  assert.ok(refused, `the real auth wall produced the refusal: ${JSON.stringify(authCalls)}`);
  assert.equal(refused.source, 'peer-via-phone-ingress', `and the refusal names ${JSON.stringify(refused)}`);
});

// ------------------------------------------------------------------------------------------------
// Every link dead: M is NAMED isolated, a peer names it member_link_down, and
// nothing opens a listener. This is the state read through the REAL wiring, and the peer-side
// half through the REAL `lib/machine-access-status.js` `viewFields` the registry health read uses.
// ------------------------------------------------------------------------------------------------

/** A mesh dialer factory whose loop is NEVER live: every link reads the named down state, never linked. */
function makeDeadMeshDialerFactory() {
  const created = [];
  return {
    created,
    factory() {
      const record = { starts: [], stops: 0, live: false };
      const dialer = {
        record,
        start({ urls = [], coordinatorId = '' } = {}) { record.starts.push({ urls: [...urls], coordinatorId }); return true; },
        stop() { record.stops += 1; record.live = false; },
        isLive() { return record.live === true; },
        status() { return record.live ? [{ grantId: 'wp6-mesh', state: 'connected' }] : []; },
        lastError() { return 'attach_refused'; },
      };
      created.push(dialer);
      return dialer;
    },
  };
}

/** A pool dialer double whose loop never attaches — the coordinator uplink reads down too. */
function deadPoolDialer() {
  const record = { starts: 0, stops: 0, live: false };
  return {
    record,
    start() { record.starts += 1; return true; },
    stop() { record.stops += 1; },
    isLive() { return record.live === true; },
    status() { return record.live ? [{ state: 'connected' }] : []; },
    lastError() { return 'attach_refused'; },
  };
}

test('with every link dead M reads isolated and a peer names it member_link_down (since), and no non-loopback listener opens', async () => {
  const S = bootState();
  const meshDialers = makeDeadMeshDialerFactory();
  const uplink = startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Member' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Member' }) },
    now: () => 1_000_000,
    aliasOrigin: '',
    dialer: deadPoolDialer(),
    meshDialerFactory: meshDialers.factory,
    logger: null,
  });
  boots.push({ S, uplink });
  await waitFor(() => S.poolLinkMesh && S.poolLinkMesh.status().length >= 2, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the mesh reconciles over both peers' });

  // On M: the fact in force, EVERY row down ⇒ isolated, and every row is named down (never 'linked').
  const link = outboundLinkStatus({ inForce: true, mesh: S.poolLinkMesh, uplink: S.poolUplink });
  assert.equal(link.inForce, true, 'the fact is in force');
  assert.equal(link.isolated, true, `no row is linked ⇒ isolated: ${JSON.stringify(link)}`);
  assert.equal(link.links.length >= 3, true, `both mesh rows plus the uplink row are listed: ${JSON.stringify(link.links)}`);
  assert.equal(link.links.every((row) => row.state !== 'linked'), true, 'no link reached a live attach');

  // On a PEER: this hub holds M as a LINK-ONLY row with no live link ⇒ unreachable/member_link_down
  // with `since` = the row's last-seen time. Read through the REAL `viewFields` the registry health uses.
  const linkOnlyRow = { last_seen_at: 1_700_000_000_000, executionHost: { reach: 'link-only' } };
  const downView = accessStatus.viewFields(MEMBER, { row: linkOnlyRow, live: false, now: 1_700_000_100_000 });
  assert.equal(downView.health, 'unreachable', `a link-only row with no live link is unreachable: ${JSON.stringify(downView)}`);
  assert.equal(downView.reason, 'member_link_down', 'and the state is NAMED, never silently healed');
  assert.equal(downView.since, 1_700_000_000_000, '`since` is when the link was last seen');
  assert.ok(accessStatus.REASON_VALUES.includes('member_link_down'), 'the reason is in the closed enum');

  // control: a LIVE link is not down — the reach overlay reports it reachable (transport:'uplink').
  const upView = accessStatus.viewFields(MEMBER, { row: linkOnlyRow, live: true, now: 1_700_000_100_000 });
  assert.equal('reason' in upView, false, `a live link carries no down reason: ${JSON.stringify(upView)}`);
  // A row that is NOT link-only is untouched even with no live link (today's shape).
  const plainView = accessStatus.viewFields(PEER1, { row: { last_seen_at: 5 }, live: false, now: 1_700_000_100_000 });
  assert.equal('reason' in plainView, false, 'a non-link-only row reads no down state');

  // Nothing in this path opened a non-loopback listener (the enumeration, over this process).
  const servers = (typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [])
    .filter((handle) => handle instanceof net.Server);
  const addresses = [];
  for (const server of servers) {
    let address = null;
    try { address = server.address(); } catch { /* expected: a closing handle has no address — not a listener to police */ }
    if (address && typeof address === 'object' && typeof address.address === 'string') addresses.push(address.address);
  }
  for (const address of addresses) {
    assert.equal(bindHostClass(address), 'loopback', `bound address ${address} is not loopback — a link failure must never open one`);
  }
});

// ------------------------------------------------------------------------------------------------
// Exemption (5) SECURITY — a present signature is not a PROVEN one
// ------------------------------------------------------------------------------------------------
//
// The fifth exemption (`lib/auth-context.js` `_isSignedLinkAnnounceRoute`) admits a `POST
// /api/reach/links` past the plugin-ingress refusal on the PRESENCE of a `Signature-Input`, exactly as
// the signed peer route does. Presence is not proof: the pool bearer on the route is still proved
// by the Ed25519 signature over the request (`lib/peer-sign.js`), whose keyid must name a current pool
// member. These two cases pin that — a forged pair must be REFUSED, and the refusal must be the
// PROOF's, not the ingress refusal the exemption was widened past.

/** POST `body` to `/api/reach/links` THROUGH the relay terminator, returning `{ status, body }`. */
function postAnnounceThroughTerminator(body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${terminator.origin}/api/reach/links`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('exemption security: a signed announce made with the WRONG KEY is REFUSED', async () => {
  // C holds M's row with the advertised memberKey — the key the auth wall resolves the signature against.
  putMachineRow({ instanceId: MEMBER, displayName: 'Member', peer: { memberKey: selfMemberKey() } });
  const body = JSON.stringify({ grantorInstanceId: MEMBER, grantorName: 'Member', grantToken: POOL_TOKEN });

  // A GENUINE announce signature, then the SAME RFC 9421 base re-signed by a key the roster does not
  // name for MEMBER: a present, well-formed `Signature-Input`/`Signature` pair that cannot verify.
  const genuine = peerSign.signRequest({ method: 'POST', path: '/api/reach/links', body, keyid: MEMBER });
  const created = Number(/created=(\d+)/.exec(genuine['signature-input'])[1]);
  const nonce = /nonce="([^"]*)"/.exec(genuine['signature-input'])[1];
  const keyid = /keyid="([^"]*)"/.exec(genuine['signature-input'])[1];
  const base = peerSign.signatureBase({
    method: 'POST', path: '/api/reach/links', contentDigest: genuine['content-digest'], created, nonce, keyid,
  });
  const foreign = crypto.generateKeyPairSync('ed25519');
  const forged = `peer=:${crypto.sign(null, Buffer.from(base, 'utf8'), foreign.privateKey).toString('base64')}:`;

  const { status, body: reply } = await postAnnounceThroughTerminator(body, {
    authorization: `Bearer ${POOL_TOKEN}`,
    'content-digest': genuine['content-digest'],
    'signature-input': genuine['signature-input'],
    signature: forged,
  });
  const call = authCalls.find((entry) => entry.method === 'POST' && entry.url === '/api/reach/links');
  assert.equal(status, 403, `a wrong-key signature must never be admitted (got ${status}, source=${call && call.source})`);
  assert.equal(reply && reply.error, 'reach_link_peer_required',
    `the ROUTE refuses a caller whose signature proved no identity: ${JSON.stringify(reply)}`);
  // RECORDED PROVENANCE: the exemption is presence-only at the WALL (it admitted the bearer on
  // `machine-pool` without a proof — the exact reason the handler must gate), and the refusal is the
  // handler's, not the ingress refusal the exemption was widened past.
  assert.equal(call && call.source, 'machine-pool', 'the wall admitted the bearer on the pool principal');
  assert.notEqual(call && call.source, 'peer-via-phone-ingress', 'the present Signature-Input carried it past the refusal');
});

test('exemption security: a signed announce whose BODY was TAMPERED is REFUSED', async () => {
  putMachineRow({ instanceId: MEMBER, displayName: 'Member', peer: { memberKey: selfMemberKey() } });
  // Sign ONE body, then send a DIFFERENT one with the original `content-digest`/`Signature` — the
  // signature no longer covers the bytes on the wire.
  const signedBody = JSON.stringify({ grantorInstanceId: MEMBER, grantorName: 'Member', grantToken: POOL_TOKEN });
  const genuine = peerSign.signRequest({ method: 'POST', path: '/api/reach/links', body: signedBody, keyid: MEMBER });
  const tampered = JSON.stringify({ grantorInstanceId: PEER1, grantorName: 'attacker', grantToken: POOL_TOKEN });
  assert.notEqual(tampered, signedBody, 'the tampered body really differs');

  const { status, body: reply } = await postAnnounceThroughTerminator(tampered, {
    authorization: `Bearer ${POOL_TOKEN}`,
    'content-digest': genuine['content-digest'],
    'signature-input': genuine['signature-input'],
    signature: genuine.signature,
  });
  const call = authCalls.find((entry) => entry.method === 'POST' && entry.url === '/api/reach/links');
  assert.equal(status, 401, `a tampered body must never be admitted (got ${status}, source=${call && call.source})`);
  // OBSERVED refusal (recorded): the wall proved the request from the DECLARED digest, so the bytes on
  // the wire are caught by the content-digest binding (`readJsonBodyBoundToProof`) BEFORE the handler
  // reads them — 401 `peer_digest_mismatch`, not the grantor-check 403 it produced before the binding.
  assert.ok(reply && reply.ok === false, `the ROUTE refused the tampered announce: ${JSON.stringify(reply)}`);
  // The refusal is the CONTENT-DIGEST binding's, not the grantor check's: the wall proves the request
  // from the DECLARED digest (a covered component), so the tampered bytes are caught by
  // `readJsonBodyBoundToProof` before the handler reads them. Recorded: 401 `peer_digest_mismatch`.
  assert.equal(reply.error, 'peer_digest_mismatch', `the refusal the route produced: ${JSON.stringify(reply)}`);
  assert.equal(call && call.source, 'machine-pool', 'the wall admitted the bearer on the pool principal');
  assert.notEqual(call && call.source, 'peer-via-phone-ingress', 'the present Signature-Input carried it past the refusal');
});

test('exemption security: a signed announce whose NON-GRANTOR body field was TAMPERED is REFUSED', async () => {
  putMachineRow({ instanceId: MEMBER, displayName: 'Member', peer: { memberKey: selfMemberKey() } });
  // Sign ONE body, then send a DIFFERENT one that still names the SAME grantor (`grantorInstanceId`
  // unchanged) and changes only a field the route merely STORES (`grantorName`). The grantor check that
  // caught the PEER1 case above PASSES here — so without the content-digest binding the route would FILE
  // the attacker's `grantorName`, bytes the signature never covered (the vulnerability this case pins).
  const signedBody = JSON.stringify({ grantorInstanceId: MEMBER, grantorName: 'Member', grantToken: POOL_TOKEN });
  const genuine = peerSign.signRequest({ method: 'POST', path: '/api/reach/links', body: signedBody, keyid: MEMBER });
  const tampered = JSON.stringify({ grantorInstanceId: MEMBER, grantorName: 'attacker-name', grantToken: POOL_TOKEN });
  assert.notEqual(tampered, signedBody, 'the tampered body really differs');

  const { status, body: reply } = await postAnnounceThroughTerminator(tampered, {
    authorization: `Bearer ${POOL_TOKEN}`,
    'content-digest': genuine['content-digest'],
    'signature-input': genuine['signature-input'],
    signature: genuine.signature,
  });
  const call = authCalls.find((entry) => entry.method === 'POST' && entry.url === '/api/reach/links');
  assert.equal(status, 401,
    `a non-grantor tampered body must be refused with the DIGEST error (got ${status}, body=${JSON.stringify(reply)}, source=${call && call.source})`);
  assert.equal(reply && reply.error, 'peer_digest_mismatch',
    `the content-digest binding refuses the bytes the signature never covered: ${JSON.stringify(reply)}`);
  assert.equal(call && call.source, 'machine-pool', 'the wall admitted the bearer on the pool principal');
  assert.notEqual(call && call.source, 'peer-via-phone-ingress', 'the present Signature-Input carried it past the refusal');
});
