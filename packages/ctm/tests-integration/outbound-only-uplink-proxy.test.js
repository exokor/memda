'use strict';

// The owner-reach path
// for an OUTBOUND-ONLY member, driven end to end through the COORDINATOR's HTTP.
//
// Topology (C + M — the SAME rig as tests-integration/outbound-only-three-box.test.js, whose
// bootstrap this file reuses verbatim, and NOT a grant link):
//
//   C  the coordinator. Shares the pool file and holds M's roster row with a PLACEHOLDER address
//      (`http://0.0.0.0:1`), so the ONLY address C can reach M at is the loopback egress its own
//      `lib/reach-links.js` binds when M's uplink attaches. `lib/machine-registry-reach.js
//      viewFields` overlays that egress on the row and reports `transport:'uplink'` for a `pool`
//      link (`overlayTransport`) — deliberately NOT the bare `'reach'` a grant link reports, so a
//      `'uplink'` row is NOT a reach row (`isReachRow`) and takes the FULL machine plane.
//   M  the outbound-only member: `machine_self.outbound_only = 1` (written through the real
//      `POST /api/machine-self`), no non-loopback listener, its uplink dials C.
//
// What this file proves that NO other test does: the coordinator's HTTP `?machine=` gate, the fleet
// fan-out and one machineRouted POST all reach an outbound-only member over the uplink the MEMBER
// dialled. The census found the code path works by inspection but had no test driving these four
// surfaces against this topology.
//
// Cases:
//   (i)   GET /api/recent-sessions?machine=<M>     lists M's own session
//   (ii)  GET /api/recent-sessions?scope=fleet     lists it, envelope status 'ok', row.machine = M
//   (iii) GET /api/hub-bridge/machine-sessions?machineId=<M>  lists it
//   (iv)  a terminal WS create + input through C lands on M's PTY (/bin/cat echoes the keystroke)
//   (v)   POST /api/machine-self?machine=<M> through C's machineRouted gate lands on M, not C
//   (vi)  C holds NO row naming M's real address — the row url is C's loopback egress
//
// NOTE on (i)'s `machine===M`. The SERVER never stamps a `machine` key on a box's own rows; that is
// stamped by the CLIENT from the request's provenance (public/js/core/recent-machine-source.js
// `stampRecentRowsFromMachine`, "a box's own rows carry no machine key"), and
// lib/recent-catalog-query.js `machineFactsForRecentRow` returns null for a row whose execution host
// is LOCAL (`machineTags.localIds`) — which is exactly M answering for its OWN sessions. (i) therefore
// asserts the stubstantive server contract (M's session is listed through the gate) and that no row is
// mislabelled with a foreign machine id; the `machine===M` stamp itself is the CLIENT contract, proven
// server-side only on the FLEET path (ii), where lib/fleet-session-lists.js `dedupeFleetRows` stamps
// `machine: list.machine_id` on every box row.
//
// Tier: integration. Leased ports, child processes, nothing written inside the tree.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/pool-link-mesh.js ../lib/member-dial-candidates.js
//               ../lib/machine-registry-reach.js ../lib/remote-machine-proxy.js ../lib/fleet-session-lists.js
//               ../lib/hub-bridge-browser-access.js ../lib/remote-machine-catalog.js ../lib/machine-self.js
//               ../lib/api/session-messages/parts/01-functions.js ../bin/outbound-only-check.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
// The read-only check tool's OWN parsers — reused, never duplicated.
const {
  parseLsofListeners, listenerIsLoopback, parseProcessTable, processTreePids,
} = require('../bin/outbound-only-check');

const HANG_GUARD_MS = hangGuardMsFor(__filename) || 120000;
const BOOT_MS = Math.min(HANG_GUARD_MS, 90000);
const REQUEST_DEADLINE_MS = 30000;
// `lib/pool-uplink.js` TICK_MS is 30 s and CONSECUTIVE_TICKS is 2, so the first dial lands ~60 s after
// the assignment (measured in owner-asks-uplink-decide.test.js).
const WIRE_MS = Math.min(HANG_GUARD_MS, 120000);
// C's registry/catalog sweep tick. `lib/hosted-sync-worker` clamps to >= 1000 ms, and the hub-bridge
// catalog refresh (iii) rides this same tick — so case (iii) waits on REAL sweeps, never wall-clock.
// (three-box runs at 600000 because it never needs the catalog; this file DOES, so it runs at 1 s.)
const SWEEP_MS = 1000;
const CATALOG_WAIT_MS = Math.min(HANG_GUARD_MS, 45000);

const C_TAG = 'ctm-wp6u-c';
const M_TAG = 'ctm-wp6u-m';
const POOL_TOKEN = 'ctmpool1_wp6uplinkproxy.wp6-uplink-secret';
const POOL_ID = POOL_TOKEN.slice('ctmpool1_'.length).split('.')[0];

// The env-leg peer bearer MAP (the hub's identity probe of a not-yet-known target is
// `buildPeerControlHeaders(env, {forceEnv:true})`).
const PEER_TOKENS = `${C_TAG}=${C_TAG}-tok,${M_TAG}=${M_TAG}-tok`;

// ------------------------------------------------------------------------------------------------
// tiny HTTP helpers
// ------------------------------------------------------------------------------------------------

function request(url, { method = 'GET', headers = {}, body, timeoutMs = REQUEST_DEADLINE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      agent: false,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body stays null */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`${method} ${url} did not answer within ${timeoutMs}ms`));
    });
    req.end(payload || undefined);
  });
}

const api = (server, method, pathname, body, headers) =>
  request(`${server.url}${pathname}`, { method, body, headers });

function baseEnv(tag) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
    CTM_SYNC_POLL_INTERVAL_MS: String(SWEEP_MS),
  };
}

function writePoolFile(dir) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [C_TAG, M_TAG],
  }, null, 2), { mode: 0o600 });
}

/** One real roster push over the pool bearer (the call a paired member makes to hand the receiver its
 *  own `peer.memberKey`). The pushed url is a PLACEHOLDER, never the member's real address, and the
 *  row carries `reach: 'link-only'` — what an outbound-only member advertises about itself. */
async function pushRosterRow(server, member) {
  const status = await api(server, 'GET', '/api/pool/status');
  assert.equal(status.status, 200, `GET /api/pool/status: ${status.status} ${status.text.slice(0, 300)}`);
  const current = Number((status.body && status.body.roster && status.body.roster.revision) || 0);
  const res = await request(`${server.url}/api/pool/roster`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': `${C_TAG}-push` },
    body: { version: { revision: current + 1 }, members: [member] },
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/** One host's manifest identity: minted id, advertised member key, display name. */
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

const readInstanceIdOnce = async (server) => {
  const res = await api(server, 'GET', '/api/instance/manifest');
  if (res.status !== 200) throw new Error(`GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  return String((res.body && (res.body.instanceId || (res.body.manifest && res.body.manifest.instanceId))) || '');
};

/** The host's SETTLED identity: two consecutive reads that agree. */
async function readInstanceId(server) {
  let prev = '';
  return wait(`the identity of ${server.url} settles`, async () => {
    const id = await readInstanceIdOnce(server);
    if (id && id === prev) return id;
    prev = id;
    return false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 500 });
}

// ------------------------------------------------------------------------------------------------
// teardown: every child and client socket this file opens
// ------------------------------------------------------------------------------------------------

const spawned = [];
async function stopSpawned() {
  for (const server of spawned.splice(0).reverse()) {
    try { await server.stop(); } catch { /* teardown: a dead child is never a test failure */ }
  }
}

async function boot(dir, tag, extraEnv = null, port = null) {
  const env = (p, url) => ({
    ...baseEnv(tag),
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: home,
    ...(typeof extraEnv === 'function' ? extraEnv(p, url) : (extraEnv || {})),
  });
  const server = await startServer({
    dataDir: dir, env, ...(port ? { port } : {}), readyTimeoutMs: BOOT_MS,
  });
  spawned.push(server);
  return server;
}

const openSockets = new Set();
function trackSocket(ws) {
  openSockets.add(ws);
  ws.once('close', () => openSockets.delete(ws));
  return ws;
}
function closeSocket(ws) {
  openSockets.delete(ws);
  try { ws.terminate(); } catch { /* teardown: an already-dead socket is not a test failure */ }
}

// ------------------------------------------------------------------------------------------------
// the ONE wait: waitFor + a liveness heartbeat (uplink formation legitimately spends ~60 s)
// ------------------------------------------------------------------------------------------------

const HEARTBEAT_MS = 20000;
let lastBeatAt = 0;
function beat(label) {
  const now = Date.now();
  if (now - lastBeatAt < HEARTBEAT_MS) return;
  lastBeatAt = now;
  try { process.stdout.write(`# still waiting: ${label}\n`); } catch { /* a lost progress line is never a test failure */ }
}

function wait(label, predicate, { timeoutMs = Math.min(HANG_GUARD_MS, 45000), intervalMs = 250 } = {}) {
  return waitFor(async () => {
    beat(label);
    return predicate();
  }, { timeoutMs, intervalMs, label });
}

// ------------------------------------------------------------------------------------------------
// the listener census — M must hold NO non-loopback TCP listener
// ------------------------------------------------------------------------------------------------

function listenersOfTree(rootPid) {
  const psOut = execFileSync('/bin/ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' });
  const pids = processTreePids(rootPid, parseProcessTable(psOut));
  const lsofOut = readLsofListeners();
  return parseLsofListeners(lsofOut).filter((row) => pids.has(row.pid));
}

// The `lsof -nP -iTCP -sTCP:LISTEN` census, read by ABSOLUTE path (never a PATH lookup — this is
// evidence). macOS ships lsof at `/usr/sbin/lsof`; a Linux host has it at `/usr/bin/lsof`, so the
// second path is the non-macOS fallback (the same pair the sibling outbound-only-three-box.test.js
// tries). A hardcoded macOS-only path made this census ENOENT on Linux, which the runner read as a
// test failure.
function readLsofListeners() {
  let missing = null;
  for (const lsof of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    try {
      return execFileSync(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
    } catch (error) {
      // A missing binary at this path moves on to the next candidate; any other fault (lsof exits 1
      // when the filter matches nothing — a real, common outcome) still carries the answer on stdout.
      if (error && error.code === 'ENOENT') { missing = error; continue; }
      if (!error || !error.stdout) throw error;
      return String(error.stdout);
    }
  }
  throw missing;
}

const nonLoopbackListeners = (rootPid) => listenersOfTree(rootPid).filter((row) => !listenerIsLoopback(row.name));

// ------------------------------------------------------------------------------------------------
// recent-session / machine-self reads
// ------------------------------------------------------------------------------------------------

/** Every session row a recent/standup body carries, whichever key the route uses. */
const rowsOf = (body) => (body && (body.sessions || body.rows || body.recent)) || [];

/** The machine row `server`'s own registry holds for `machineId` (null when it holds none). */
async function rowFor(server, machineId) {
  const res = await api(server, 'GET', '/api/machines');
  if (res.status !== 200) return null;
  const rows = (res.body && res.body.machines) || [];
  return rows.find((m) => String((m && m.instanceId) || '') === machineId) || null;
}

// ------------------------------------------------------------------------------------------------
// boot
// ------------------------------------------------------------------------------------------------

let tmpRoot = '';
let home = '';
let cDir = '';
let mDir = '';
let c = null;
let m = null;
let cId = '';
let mId = '';
let egressUrl = '';

// The session ON M for the listing cases (i)/(ii)/(iii). UUID-shaped is not required here (no
// `session.read` op), but a distinctive id makes the provenance assertions unambiguous.
const ON_M_SESSION = 'wp6u-on-m-listed-session-0001';
// The session ON M for the terminal case (iv), created with its OWN live socket.
const ON_M_WS_SESSION = 'wp6u-on-m-terminal-session-0001';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-uplink-proxy-'));
  home = path.join(tmpRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  cDir = path.join(tmpRoot, 'c');
  mDir = path.join(tmpRoot, 'm');
  for (const dir of [cDir, mDir]) { fs.mkdirSync(dir, { recursive: true }); writePoolFile(dir); }

  c = await boot(cDir, C_TAG, null);
  cId = await readInstanceId(c);
  m = await boot(mDir, M_TAG, null);
  mId = await readInstanceId(m);
  assert.ok(cId && mId, `both instances have an identity (c=${cId} m=${mId})`);
  assert.notEqual(cId, mId, 'the two instances are distinct');

  // ---- C learns M's member key (the roster row production pushes) ---------------------------------
  const mIdentity = await manifestIdentity(m);
  assert.equal(mIdentity.instanceId, mId, 'M’s manifest id is the id this rig pinned');
  await pushRosterRow(c, {
    instanceId: mIdentity.instanceId,
    displayName: mIdentity.displayName || 'wp6u outbound member',
    url: 'http://0.0.0.0:1',
    urls: ['http://0.0.0.0:1'],
    reach: 'link-only',
    peer: { memberKey: mIdentity.memberKey, relayOrigins: [] },
  });

  // ---- M becomes outbound-only (the real owner fact write) and pins C ----------------------------
  const fact = await request(`${m.url}/api/machine-self`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}` },
    body: { outboundOnly: true },
  });
  assert.equal(fact.status, 200, `POST M /api/machine-self {outboundOnly:true}: ${fact.status} ${fact.text.slice(0, 300)}`);
  assert.equal(fact.body.self.outboundOnly, true, `the fact is in force: ${fact.text.slice(0, 300)}`);

  const pin = await api(m, 'POST', '/api/machines', { url: c.url, displayName: 'wp6u coordinator' });
  assert.equal(pin.status, 200, `POST M /api/machines {url: C}: ${pin.status} ${pin.text.slice(0, 300)}`);
  assert.equal(pin.body.machine.instanceId, cId, 'the manifest probe settled on C’s own id');

  const put = await request(`${m.url}/api/population-assignment`, {
    method: 'PUT',
    body: {
      expectedRevision: 0,
      assignment: { poolId: POOL_ID, authorityId: 'wp6-uplink-proxy', revision: 1, coordinatorIds: [cId] },
    },
  });
  assert.equal(put.status, 200, `PUT M /api/population-assignment: ${put.status} ${put.text.slice(0, 300)}`);

  // ---- C binds a loopback egress for M's uplink ---------------------------------------------------
  const link = await wait('C holds a LIVE pool link for M', async () => {
    const res = await api(c, 'GET', '/api/reach/links');
    if (res.status !== 200) return false;
    const row = ((res.body && res.body.links) || []).find((x) => x && x.grantorInstanceId === mId);
    return row && row.live ? row : false;
  }, { timeoutMs: WIRE_MS, intervalMs: 500 });

  assert.equal(link.kind, 'pool', 'the link M dialled is a POOL link (the ctmpool1_ bearer resolved)');
  egressUrl = String(link.egressUrl || (link.egressPort ? `http://127.0.0.1:${link.egressPort}` : ''));
  assert.ok(egressUrl, `C bound an egress url for M: ${JSON.stringify(link)}`);

  // The registry row for M, reached over that egress (the production probe): this is what makes M
  // dialable (health 'reachable') for the fleet fan-out and the machineRouted gate.
  const probed = await api(c, 'POST', '/api/machines', { url: egressUrl, displayName: mIdentity.displayName || 'wp6u outbound member' });
  assert.equal(probed.status, 200, `POST C /api/machines {url: ${egressUrl}}: ${probed.status} ${probed.text.slice(0, 400)}`);
  assert.equal(probed.body.machine.instanceId, mId, 'the probe settled on M’s own id');

  // Trust on M: 'always' admits the hub-bridge tiers without a manual grant.
  const trust = await api(m, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
  assert.equal(trust.status, 200, `PUT M /api/hub-bridge/trust {default:always}: ${trust.status} ${trust.text.slice(0, 300)}`);

  // ---- M holds C's member key (the same production roster push, the other direction) --------------
  const cIdentity = await manifestIdentity(c);
  assert.equal(cIdentity.instanceId, cId, 'C’s manifest id is the id M pinned');
  await pushRosterRow(m, {
    instanceId: cIdentity.instanceId,
    displayName: cIdentity.displayName || 'wp6u coordinator',
    url: c.url,
    urls: [c.url],
    peer: { memberKey: cIdentity.memberKey, relayOrigins: [] },
  });

  // ONE session that lives ON M, created through C's proxy, for cases (i)/(ii)/(iii).
  const created = await demandSessionOn(c, mId, ON_M_SESSION, 'wp6u on M (listed)');
  assert.equal(created.type, 'created', `C created a session on M over the uplink: ${JSON.stringify(created).slice(0, 300)}`);
});

after(async () => {
  await stopSpawned();
  for (const ws of [...openSockets]) closeSocket(ws);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* teardown */ }
});

// ------------------------------------------------------------------------------------------------
// terminal helpers (create + input through C's proxy)
// ------------------------------------------------------------------------------------------------

/** Open a terminal WebSocket on `machineId` THROUGH `via`'s proxy and return the reply frame. */
async function demandSessionOn(via, machineId, sessionId, label) {
  const ws = trackSocket(await connectTerminalWebSocket(`ws://127.0.0.1:${via.port}`));
  const frame = {
    type: 'create', id: sessionId, machine: machineId, label,
    cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
    env: {}, clientMessageId: `wp6u-${label}`,
  };
  let timer = null;
  try {
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`create reply timeout for ${sessionId}`)), Math.min(HANG_GUARD_MS, 60000));
      ws.on('message', (raw) => {
        let msg = null;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if ((msg.type === 'created' && msg.id === sessionId) || msg.type === 'error' || msg.type === 'terminal-protocol-incompatible') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      ws.send(JSON.stringify(frame));
    });
    return reply;
  } finally {
    if (timer) clearTimeout(timer);
    closeSocket(ws);
  }
}

/** A compact diagnostic for a case-(iv) failure: what C's and M's own logs say, plus the frames. */
const diag = (frames) => `\n  C log: ${String(c && c.getLog ? c.getLog() : '').slice(-2000)}`
  + `\n  M log: ${String(m && m.getLog ? m.getLog() : '').slice(-2000)}`
  + `\n  frames: ${JSON.stringify((frames || []).map((x) => ({ t: x.type, id: x.id, c: x.code }))).slice(0, 600)}`;

/**
 * Case (iv): create a session ON M through C's proxy, ATTACH (which opens the machine link), then TYPE
 * into it and wait for M's PTY echo. The socket stays OPEN for the whole case (unlike `demandSessionOn`),
 * because an input frame has no reply type of its own — the observable is the relayed `frame` carrying
 * `/bin/cat`'s echo. Mirrors tests-integration/remote-machine-create.test.js and
 * tests-integration/reverse-reach.test.js: the relay dials lazily on the first frame that names
 * a MIRROR id, so `attach` + a wait for the link to go live must precede the keystroke.
 */
async function openTypingSessionThroughC(sessionId, label) {
  const ws = trackSocket(await connectTerminalWebSocket(`ws://127.0.0.1:${c.port}`));
  const frames = [];
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a binary/non-JSON lane is not a relay frame */ }
    frames.push(msg);
  });
  ws.send(JSON.stringify({
    type: 'create', id: sessionId, machine: mId, label,
    cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
    env: {}, clientMessageId: `wp6u-${label}`,
  }));
  const created = await wait(`C creates ${sessionId} on M`, () =>
    frames.find((m) => (m.type === 'created' || m.type === 'error' || m.type === 'terminal-protocol-incompatible') && m.id === sessionId) || false,
    { timeoutMs: Math.min(HANG_GUARD_MS, 60000) }).catch((error) => { throw new Error(`${error.message}${diag(frames)}`, { cause: error }); });
  assert.equal(created.type, 'created', `C created ${sessionId} on M: ${JSON.stringify(created).slice(0, 300)}`);

  // `attach` on C names a MIRROR session: the relay diverts it, opens/reuses the machine link and
  // issues the upstream attach — C holds no local session for this id.
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await wait('the machine link goes live for M’s session (a relayed frame or snapshot)', () =>
    frames.some((m) => m.type === 'frame' || m.type === 'snapshot' || m.type === 'frame-v2') || false,
    { timeoutMs: Math.min(HANG_GUARD_MS, 60000) }).catch((error) => { throw new Error(`${error.message}${diag(frames)}`, { cause: error }); });

  const marker = `wp6u-echo-${Date.now()}`;
  ws.send(JSON.stringify({ type: 'input', id: sessionId, sessionId, data: `${marker}\n` }));
  const echo = await wait('M’s PTY echoes the relayed keystroke', () =>
    frames.find((m) => (m.type === 'frame' || m.type === 'frame-v2') && JSON.stringify(m).includes(marker)) || false,
    { timeoutMs: Math.min(HANG_GUARD_MS, 60000) }).catch((error) => { throw new Error(`${error.message}${diag(frames)}`, { cause: error }); });
  return { ws, frames, created, marker, echo };
}

// ------------------------------------------------------------------------------------------------
// (vi) — topology: C reaches M only over M's own uplink, and C never holds M's real address
// ------------------------------------------------------------------------------------------------

test('(vi) C holds a LIVE pool (uplink) link for M, whose row url is C’s loopback egress — never M’s real address', async () => {
  const links = await api(c, 'GET', '/api/reach/links');
  assert.equal(links.status, 200, `GET C /api/reach/links: ${links.status} ${links.text.slice(0, 200)}`);
  const link = ((links.body && links.body.links) || []).find((x) => x && x.grantorInstanceId === mId);
  assert.ok(link && link.live === true, `C holds a LIVE link for M: ${links.text.slice(0, 400)}`);
  assert.equal(link.kind, 'pool', `the link is a POOL link — the uplink, not a grant link: ${JSON.stringify(link)}`);
  assert.ok(egressUrl, `C bound a loopback egress for M: ${JSON.stringify(link)}`);

  const row = await rowFor(c, mId);
  assert.ok(row, `C holds a registry row for M: ${JSON.stringify(row)}`);
  // The row's address IS that egress (lib/machine-registry-reach.js `viewFields` overlays a linked
  // row), and C dials M with the REACH credential (a live reach/uplink link).
  assert.equal(row.url, egressUrl, `C’s row for M carries the loopback egress: ${JSON.stringify(row)}`);
  assert.equal(row.peerCredential, 'reach', `C dials M over the live link: ${JSON.stringify(row)}`);
  // The literal `transport:'uplink'` is an in-memory registry fact (`viewFields` overlays it for a
  // `pool` link, `overlayTransport`); over HTTP the machine view spreads `transport` ONLY when it
  // reads 'reach' (lib/api/machines/parts/01-self-hub.js), so the serializer omits the key and shows
  // `peerCredential:'reach'` instead. Both spellings are asserted so a change to either side is loud.
  assert.equal(row.transport, undefined, `an uplink row does not expose transport:'reach': ${JSON.stringify(row)}`);

  // C's real address for M is in NO row: every byte C sends M rode the uplink.
  const rows = await api(c, 'GET', '/api/machines');
  assert.equal(rows.status, 200, `GET C /api/machines: ${rows.status}`);
  assert.equal(
    JSON.stringify(rows.body || {}).includes(`127.0.0.1:${m.port}`),
    false,
    'C holds NO row naming M’s real address — every byte it sends M rides the uplink',
  );

  // The outbound-only guard: M's whole process tree holds no non-loopback TCP listener.
  const offenders = nonLoopbackListeners(m.pid);
  assert.deepEqual(offenders, [], `M holds no non-loopback listener: ${JSON.stringify(offenders)}`);
  assert.ok(listenersOfTree(m.pid).length >= 1, 'the census really saw M’s own loopback listeners');
});

// ------------------------------------------------------------------------------------------------
// (i) — C's ?machine= gate reaches M's own recent list
// ------------------------------------------------------------------------------------------------

test('(i) GET C /api/recent-sessions?machine=<M> lists M’s session (verbatim from M; no foreign machine tag)', async () => {
  const listed = await wait('C’s ?machine= Recent list carries M’s session', async () => {
    const res = await api(c, 'GET', `/api/recent-sessions?machine=${encodeURIComponent(mId)}`);
    if (res.status !== 200) return false;
    return rowsOf(res.body).some((row) => String(row.id || row.sessionId || '') === ON_M_SESSION) ? res : false;
  }, { timeoutMs: CATALOG_WAIT_MS, intervalMs: 250 });

  const mine = rowsOf(listed.body).filter((row) => String(row.id || row.sessionId || '') === ON_M_SESSION);
  assert.equal(mine.length, 1, `M’s session appears exactly once through C’s gate (got ${mine.length})`);
  // The SERVER returns M's own rows VERBATIM (lib/remote-machine-proxy.js `maybeProxyMachineRequest`),
  // and M's own rows carry no `machine` key (lib/recent-catalog-query.js `machineFactsForRecentRow`
  // returns null for a LOCAL execution host; the client stamps it — public/js/core/recent-machine-source.js
  // `stampRecentRowsFromMachine`). Assert what is TRUE of the wire: no row is mislabelled as another
  // machine. The `machine===M` stamp is the client/picker contract (proven server-side on the fleet
  // path in (ii)); see this file's header note.
  assert.ok(
    mine[0].machine === undefined || mine[0].machine === '' || mine[0].machine === mId,
    `no row is mislabelled as a foreign machine (got ${JSON.stringify(mine[0].machine)})`,
  );

  // ...and the row really is M's: M's OWN list, read directly (no proxy), carries the same session.
  const direct = await api(m, 'GET', '/api/recent-sessions');
  assert.equal(direct.status, 200, `GET M /api/recent-sessions: ${direct.status} ${direct.text.slice(0, 200)}`);
  assert.ok(
    rowsOf(direct.body).some((row) => String(row.id || row.sessionId || '') === ON_M_SESSION),
    `M’s own list carries the session too: ${direct.text.slice(0, 400)}`,
  );
});

// ------------------------------------------------------------------------------------------------
// (ii) — the fleet fan-out lists M's session with status 'ok' and machine = M
// ------------------------------------------------------------------------------------------------

test('(ii) GET C /api/recent-sessions?scope=fleet lists M’s session, machine = M, envelope status ok', async () => {
  // 202 `pending` / 503 deferral are the list's documented "retry" answers on a busy host, never the
  // contract — wait them out (the WAIT is not the assertion).
  const res = await wait('C’s fleet Recent answer settles past a pending/deferred catalog', async () => {
    const answer = await api(c, 'GET', '/api/recent-sessions?scope=fleet');
    if (answer.status === 503 || answer.status === 202) return false;
    if (answer.status !== 200) return false;
    return rowsOf(answer.body).some((row) => String(row.id || row.sessionId || '') === ON_M_SESSION) ? answer : false;
  }, { timeoutMs: CATALOG_WAIT_MS, intervalMs: 250 });

  const mine = rowsOf(res.body).filter((row) => String(row.id || row.sessionId || '') === ON_M_SESSION);
  assert.equal(mine.length, 1, `M’s session appears exactly once in C’s fleet list (got ${mine.length})`);
  // The hub STAMPS every box row `machine: list.machine_id` (lib/fleet-session-lists.js `dedupeFleetRows`)
  // — this is the server-side spelling of the `machine===M` stamp.
  assert.equal(String(mine[0].machine), mId, `the fleet row is stamped with M’s instance id: ${JSON.stringify(mine[0]).slice(0, 300)}`);

  const machines = (res.body && res.body.machines) || [];
  const entry = machines.find((machine) => machine.machine_id === mId);
  assert.ok(entry, `the fleet envelope names M: ${JSON.stringify(machines).slice(0, 400)}`);
  assert.equal(entry.status, 'ok', `M answered its own list over the uplink (got ${entry.status})`);
  assert.ok(Number(entry.count) >= 1, `M’s entry counts its session(s) (got ${entry.count})`);
});

// ------------------------------------------------------------------------------------------------
// (iii) — the hub-bridge cached catalog lists M's session
// ------------------------------------------------------------------------------------------------

test('(iii) GET C /api/hub-bridge/machine-sessions?machineId=<M> lists M’s session', async () => {
  const listed = await wait('C’s hub-bridge catalog carries M’s session', async () => {
    const res = await api(c, 'GET', `/api/hub-bridge/machine-sessions?machineId=${encodeURIComponent(mId)}`);
    if (res.status !== 200 || !res.body || res.body.ok !== true) return false;
    return res.body.sessions.some((s) => String((s && s.id) || '') === ON_M_SESSION) ? res : false;
  }, { timeoutMs: CATALOG_WAIT_MS, intervalMs: 250 });

  const sessions = listed.body.sessions;
  assert.ok(Array.isArray(sessions), `the picker names M's sessions as a list: ${listed.text.slice(0, 400)}`);
  assert.ok(
    sessions.some((s) => String((s && s.id) || '') === ON_M_SESSION),
    `M’s session is in the picker: ${listed.text.slice(0, 500)}`,
  );
});

// ------------------------------------------------------------------------------------------------
// (iv) — a terminal WS on M through C's proxy: create AND input
// ------------------------------------------------------------------------------------------------

test('(iv) through C, a terminal create + input on M lands on M’s PTY (the keystroke is echoed back)', async () => {
  const { frames, marker, echo } = await openTypingSessionThroughC(ON_M_WS_SESSION, 'on M (terminal)');
  assert.ok(echo, `M’s PTY echoed the relayed keystroke ${marker}: ${JSON.stringify(frames).slice(0, 500)}`);
  // The input frame has no reply type of its own; the observable is M's own `/bin/cat` echo, which no
  // local C session could produce for this session id (C holds no such session).
  const localOnC = await api(c, 'GET', '/api/recent-sessions');
  assert.equal(
    rowsOf(localOnC.body).some((row) => String(row.id || row.sessionId || '') === ON_M_WS_SESSION),
    false,
    'the session exists on M, not on C — the echo really crossed the uplink',
  );
});

// ------------------------------------------------------------------------------------------------
// (v) — one machineRouted POST lands on M, not on C
// ------------------------------------------------------------------------------------------------

test('(v) POST C /api/machine-self?machine=<M> lands on M (M is favorite, C is not)', async () => {
  const before = await api(m, 'GET', '/api/machine-self');
  assert.equal(before.status, 200, `GET M /api/machine-self: ${before.status} ${before.text.slice(0, 200)}`);
  assert.equal(!!(before.body.self && before.body.self.favorite), false, `M starts unfavorited: ${before.text.slice(0, 300)}`);

  // The machineRouted gate (lib/api/machine-pool/parts/01-refuse-non.js `_machineRouted` →
  // lib/remote-machine-proxy.js `maybeProxyMachineRequest`): C forwards the POST to M over the
  // peer-control credential, and M's own handler writes M's machine_self row. The answer is M's,
  // returned VERBATIM.
  const posted = await api(c, 'POST', `/api/machine-self?machine=${encodeURIComponent(mId)}`, { favorite: true });
  assert.equal(posted.status, 200, `POST C /api/machine-self?machine=<M>: ${posted.status} ${posted.text.slice(0, 400)}`);
  assert.equal(posted.body.ok, true, `the forward was handled: ${posted.text.slice(0, 400)}`);
  assert.equal(!!(posted.body.self && posted.body.self.favorite), true, `the body is M’s own answer: ${posted.text.slice(0, 400)}`);

  // ...and it REALLY landed on M: M's own row changed...
  const onM = await api(m, 'GET', '/api/machine-self');
  assert.equal(onM.status, 200, `GET M /api/machine-self: ${onM.status}`);
  assert.equal(!!(onM.body.self && onM.body.self.favorite), true, `M’s own row now carries favorite: ${onM.text.slice(0, 300)}`);

  // ...while C's own row did NOT (a local short-circuit on C could not produce both).
  const onC = await api(c, 'GET', '/api/machine-self');
  assert.equal(onC.status, 200, `GET C /api/machine-self: ${onC.status}`);
  assert.equal(!!(onC.body.self && onC.body.self.favorite), false, `C’s own row is untouched: ${onC.text.slice(0, 300)}`);
});

// ------------------------------------------------------------------------------------------------
// Unlisted shapes + the FAILURE PATH of the gate this file drives
// ------------------------------------------------------------------------------------------------

test('(probes) unlisted shapes: the gate refuses an unknown machine, forwards a GET, honours the picker URL, and answers C’s own id locally', async () => {
  // 1. An UNKNOWN machine id → the gate refuses with its own code (lib/remote-machine-proxy.js
  //    `maybeProxyMachineRequest`: `machine_unknown`), never falling through to C's local handler
  //    (which would answer 200 as if the machine existed).
  const unknownId = 'ctm-not-a-machine-0000';
  const unknownRecent = await api(c, 'GET', `/api/recent-sessions?machine=${encodeURIComponent(unknownId)}`);
  assert.equal(unknownRecent.status, 404, `unknown machine on the Recent gate: ${unknownRecent.status} ${unknownRecent.text.slice(0, 300)}`);
  assert.equal(unknownRecent.body.code, 'machine_unknown', `...named machine_unknown: ${unknownRecent.text.slice(0, 300)}`);

  const unknownSelf = await api(c, 'POST', `/api/machine-self?machine=${encodeURIComponent(unknownId)}`, { favorite: true });
  assert.equal(unknownSelf.status, 404, `unknown machine on the machine-self gate: ${unknownSelf.status} ${unknownSelf.text.slice(0, 300)}`);
  assert.equal(unknownSelf.body.code, 'machine_unknown', `...named machine_unknown: ${unknownSelf.text.slice(0, 300)}`);

  // 2. The gate's GET verb (the cases above drive only the POST): C forwards `GET /api/machine-self?machine=<M>`
  //    to M and returns M's own settings verbatim.
  const gateGet = await api(c, 'GET', `/api/machine-self?machine=${encodeURIComponent(mId)}`);
  assert.equal(gateGet.status, 200, `GET C /api/machine-self?machine=<M>: ${gateGet.status} ${gateGet.text.slice(0, 300)}`);
  const onM = await api(m, 'GET', '/api/machine-self');
  assert.equal(!!gateGet.body.self.favorite, !!onM.body.self.favorite, 'the GET gate returns M’s own settings');
  assert.equal(!!gateGet.body.self.outboundOnly, true, `the answer is M’s outbound-only row: ${gateGet.text.slice(0, 300)}`);

  // 3. The picker's EXACT URL (the client appends `owner=self` — public/js/core/recent-machine-source.js
  //    `recentRequestUrl`) still lists M's session through the gate.
  const pickerUrl = await api(c, 'GET', `/api/recent-sessions?machine=${encodeURIComponent(mId)}&owner=self`);
  assert.equal(pickerUrl.status, 200, `GET C /api/recent-sessions?machine=<M>&owner=self: ${pickerUrl.status} ${pickerUrl.text.slice(0, 300)}`);
  assert.ok(
    rowsOf(pickerUrl.body).some((row) => String(row.id || row.sessionId || '') === ON_M_SESSION),
    `the picker URL lists M’s session: ${pickerUrl.text.slice(0, 400)}`,
  );

  // 4. The "I am the box" spelling: `?machine=<C>` is answered LOCALLY (lib/remote-machine-proxy.js
  //    `maybeProxyMachineRequest` returns false when `machine === localId`), never 404 and never dialled.
  const selfGate = await api(c, 'GET', `/api/recent-sessions?machine=${encodeURIComponent(cId)}`);
  assert.notEqual(selfGate.status, 404, `C does not refuse its own id: ${selfGate.status} ${selfGate.text.slice(0, 200)}`);
  assert.equal(selfGate.status, 200, `C answers its own id locally: ${selfGate.status} ${selfGate.text.slice(0, 200)}`);
});
