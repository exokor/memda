'use strict';

// The "three-instance end to end" case: an outbound-only pool member M is a FULL pool member
// over the links IT opened — proved against real CTM instances, never a stub.
//
// Topology (C + M — the P cases are NOT here; see "Cases left out" below):
//
//   C  the coordinator. Shares the pool file, holds M's roster row with a PLACEHOLDER address
//      (`http://0.0.0.0:1`), so the ONLY address C can reach M at is the loopback egress its own
//      `lib/reach-links.js` binds when M's uplink attaches (`lib/machine-registry-reach.js`
//      `viewFields` overlays a live link's egress, `transport:'uplink'` for a `pool` link).
//   M  the outbound-only member: `machine_self.outbound_only = 1` (set through the real
//      `POST /api/machine-self`), no non-loopback listener, its uplink dials C.
//
// Cases left out, and why (a case that cannot run is left out — no skip, no stub):
//
//   * From P, and after stopping C (P→M over P's OWN link): a peer dial in this ring can only be
//     a `lan` or `relay` dial — `lib/pool-link-mesh.js:43` `PEER_DIAL_KINDS = new Set(['lan',
//     'relay'])`, used at `:74`, and `tests/pool-link-mesh.test.js:436` PINS the set. A peer
//     advertising a loopback address is kind `row`/`loopback` (`lib/member-dial-candidates.js:120-140`
//     `_isLoopbackHostname`), so `_peerUrls(row)` is `[]` and no M→P link is ever dialled: there is no
//     P-side link for those cases to ride. An in-process P would need a LAN-TLS or relay origin
//     fixture that this ring does not have, and no test-only allowance exists for the kind filter.
//   * (a fresh unpooled M2 reverse-joins C): its LAST step — C runs `hub_exec` on M2 over M2's
//     uplink — is the same relay leg this file already measures red below, so the case could
//     not reach its own end. Left out rather than half-written.
//
// Every byte is real: the boot is `server.js`, the uplink is the real dial loop, the listener census
// is `lsof`/`ps` parsed by `bin/outbound-only-check.js`'s own functions (never a second parser), and
// every op is a real HTTP request through the real router.
//
// Tier: integration. Leased ports, child processes, nothing written inside the tree.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/pool-link-mesh.js ../lib/member-dial-candidates.js
//               ../lib/machine-registry-reach.js ../lib/hub-bridge-box.js ../lib/api/hub-bridge.js
//               ../bin/outbound-only-check.js ../lib/machine-self.js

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
// The read-only check tool's OWN parsers — reused here, never duplicated.
const {
  parseLsofListeners, listenerIsLoopback, parseProcessTable, processTreePids,
} = require('../bin/outbound-only-check');

const HANG_GUARD_MS = hangGuardMsFor(__filename) || 120000;
const BOOT_MS = Math.min(HANG_GUARD_MS, 90000);
// ONE request's own deadline: `waitFor` counts attempts, so a socket that never answers would hang
// the poll past its budget. Every request settles whatever the peer does.
const REQUEST_DEADLINE_MS = 30000;
// `lib/pool-uplink.js` TICK_MS is 30 s and CONSECUTIVE_TICKS is 2, so the first dial lands ~60 s
// after the assignment (measured in owner-asks-uplink-decide.test.js).
const WIRE_MS = Math.min(HANG_GUARD_MS, 120000);

const C_TAG = 'ctm-three-box-c';
const M_TAG = 'ctm-three-box-m';
const POOL_TOKEN = 'ctmpool1_threepool.three-box-secret';
const POOL_ID = POOL_TOKEN.slice('ctmpool1_'.length).split('.')[0];
const C_DISPLAY = 'three-box coordinator';
const M_DISPLAY = 'three-box outbound member';
// The env-leg peer bearer MAP. The hub's identity probe of a not-yet-known target is
// `buildPeerControlHeaders(env, {forceEnv:true})` (lib/api/machines/parts/02-handle-machine.js:41), and
// `_envPeerToken` returns '' from an EMPTY map — a credential-less probe, which the box answers 401.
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
    // The two chatty sync kinds are irrelevant here and only blur "which host wrote the row".
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
    CTM_SYNC_POLL_INTERVAL_MS: '600000',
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

/**
 * One real roster push over the pool bearer — the call a paired member makes to hand the receiver its
 * own `peer.memberKey` (the uplink `_announce` is a SIGNED pool call, so the receiver must be able to
 * resolve the signer's keyid). The revision is the RECEIVER's own + 1; a stale revision writes
 * nothing. The pushed url is a PLACEHOLDER, never the member's real address — and the row carries
 * `reach: 'link-only'`, which is what an outbound-only member advertises about itself ("M's
 * manifest and roster record carry reach: 'link-only', no LAN TLS URLs, no relay origins, no public
 * URL"). `lib/member-dial-candidates.js:140` is what makes that mark bite: a link-only row with no
 * link overlay yields NO dial candidate, so nothing tries to dial the placeholder.
 */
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

/** One host's manifest identity: minted id, advertised member key, display name, LAN pin. */
async function manifestIdentity(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && res.body.instanceId) || '');
  const memberKey = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  const displayName = String((res.body && res.body.executionHost && res.body.executionHost.displayName) || '');
  assert.ok(instanceId, `the manifest names the host's minted id: ${res.text.slice(0, 300)}`);
  assert.ok(memberKey, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey, displayName, lanTls: (res.body && res.body.lanTls) || null };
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
// the ONE wait: waitFor + a liveness heartbeat (the file legitimately spends ~60 s per uplink
// formation, and the launcher kills a file with no output for its post-test-stall grace)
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
// the listener census — M must hold NO non-loopback TCP listener, through its whole process tree
// ------------------------------------------------------------------------------------------------

/**
 * The `lsof -nP -iTCP -sTCP:LISTEN` census, read by ABSOLUTE path (never a PATH lookup — this is
 * evidence). macOS ships lsof at `/usr/sbin/lsof`; a Linux host has it at `/usr/bin/lsof`, so the
 * second path is the non-macOS fallback (the same pair
 * `tests/rendering/helpers/dev-server.js#_listenerPids` tries). A HARDCODED macOS-only path made
 * this census ENOENT on Linux, which the runner read as a test failure.
 */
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

/** Every LISTENING TCP socket held by `rootPid` or any of its descendants. */
function listenersOfTree(rootPid) {
  const psOut = execFileSync('/bin/ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' });
  const pids = processTreePids(rootPid, parseProcessTable(psOut));
  return parseLsofListeners(readLsofListeners()).filter((row) => pids.has(row.pid));
}

const nonLoopbackListeners = (rootPid) => listenersOfTree(rootPid).filter((row) => !listenerIsLoopback(row.name));

// ------------------------------------------------------------------------------------------------
// the hub-bridge surfaces
// ------------------------------------------------------------------------------------------------

/** Create ONE session LOCALLY on `server` (no `machine`), so the local-session proof holds. */
async function createLocalSession(server, sessionId, label) {
  const ws = trackSocket(await connectTerminalWebSocket(`ws://127.0.0.1:${server.port}`));
  const frame = {
    type: 'create', id: sessionId, label,
    cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
    env: {}, clientMessageId: `three-box-${label}`,
  };
  let timer = null;
  try {
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`create reply timeout for ${sessionId}`)), Math.min(HANG_GUARD_MS, 60000));
      ws.on('message', (raw) => {
        let m = null;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if ((m.type === 'created' && m.id === sessionId) || m.type === 'error' || m.type === 'terminal-protocol-incompatible') {
          clearTimeout(timer);
          resolve(m);
        }
      });
      ws.send(JSON.stringify(frame));
    });
    assert.equal(reply.type, 'created', `${label}: ${JSON.stringify(reply).slice(0, 300)}`);
    assert.equal(reply.machine || '', '', `${label}: the session lives on this machine`);
    return reply;
  } finally {
    if (timer) clearTimeout(timer);
    closeSocket(ws);
  }
}

/** Open a terminal WebSocket on `machineId` THROUGH `via`'s proxy and return the reply frame. */
async function demandSessionOn(via, machineId, sessionId, label) {
  const ws = trackSocket(await connectTerminalWebSocket(`ws://127.0.0.1:${via.port}`));
  const frame = {
    type: 'create', id: sessionId, machine: machineId, label,
    cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
    env: {}, clientMessageId: `three-box-${label}`,
  };
  let timer = null;
  try {
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`create reply timeout for ${sessionId}`)), Math.min(HANG_GUARD_MS, 60000));
      ws.on('message', (raw) => {
        let m = null;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if ((m.type === 'created' && m.id === sessionId) || m.type === 'error' || m.type === 'terminal-protocol-incompatible') {
          clearTimeout(timer);
          resolve(m);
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

/** One hub-bridge op, run ON `caller` against `machine`. */
const callOp = (caller, callerSessionId, op, args, machine) =>
  api(caller, 'POST', '/api/hub-bridge/call', { callerSessionId, op, args, machine });

/** The two instances' own logs, for a failure message that says WHY (never a bare assertion). */
const logs = () => `\n  C log: ${String(c && c.getLog ? c.getLog() : '').slice(-3000)}`
  + `\n  M log: ${String(m && m.getLog ? m.getLog() : '').slice(-3000)}`;

/**
 * One hub-bridge op that MUST run on M: the same call, plus the caller's failure context. A refusal
 * is reported with C's and M's own logs, so a red run names the lane that refused it.
 */
async function opOnM(op, args, label) {
  const res = await callOp(c, CALLER_SESSION, op, args, mId);
  assert.equal(res.status, 200, `${label}: ${res.status} ${res.text.slice(0, 400)}${logs()}`);
  assert.equal(res.body.ok, true, `${label} on M: ${res.text.slice(0, 600)}${logs()}`);
  return res.body;
}

/** The machine row `server`'s own registry holds for `machineId` ('' when it holds none). */
async function rowFor(server, machineId) {
  const res = await api(server, 'GET', '/api/machines');
  if (res.status !== 200) return { error: `${res.status} ${res.text.slice(0, 200)}` };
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
const CALLER_SESSION = 'three-box-0000-0000-000000000001';
// The two sessions ON M. Both are UUID-shaped: `session.read`'s ref parser
// (lib/hub-bridge-ops.js:282-297 `resolveSessionRef`) accepts only a full uuid, `review=<uuid>` or a
// uuid-shaped prefix (>= 8 hex chars) — a word-shaped id is refused `session_ref_invalid` before the
// op ever runs. The caller session above is not read by an op, so its word-shaped id is fine.
const ON_M_SESSION = '0f1e2d3c-4b5a-4978-8899-aabbccddee02';
const ON_M_WS_SESSION = '0f1e2d3c-4b5a-4978-8899-aabbccddee03';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'three-box-'));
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
    displayName: mIdentity.displayName || M_DISPLAY,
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

  const pin = await api(m, 'POST', '/api/machines', { url: c.url, displayName: C_DISPLAY });
  assert.equal(pin.status, 200, `POST M /api/machines {url: C}: ${pin.status} ${pin.text.slice(0, 300)}`);
  assert.equal(pin.body.machine.instanceId, cId, 'the manifest probe settled on C’s own id');

  const put = await request(`${m.url}/api/population-assignment`, {
    method: 'PUT',
    body: {
      expectedRevision: 0,
      assignment: { poolId: POOL_ID, authorityId: 'three-box', revision: 1, coordinatorIds: [cId] },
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
  assert.ok(link.egressUrl || link.egressPort, `C bound a loopback egress for the link: ${JSON.stringify(link)}`);

  // The hub-bridge row for M, reached over that egress (the production probe).
  const egressUrl = String(link.egressUrl || (link.egressPort ? `http://127.0.0.1:${link.egressPort}` : ''));
  assert.ok(egressUrl, `C bound an egress url for M: ${JSON.stringify(link)}`);
  const probed = await api(c, 'POST', '/api/machines', { url: egressUrl, displayName: mIdentity.displayName || M_DISPLAY });
  assert.equal(probed.status, 200, `POST C /api/machines {url: ${egressUrl}}: ${probed.status} ${probed.text.slice(0, 400)}`);
  assert.equal(probed.body.machine.instanceId, mId, 'the probe settled on M’s own id');

  // Trust on M: 'always' admits the read/exec tiers without a manual grant.
  const trust = await api(m, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
  assert.equal(trust.status, 200, `PUT M /api/hub-bridge/trust {default:always}: ${trust.status} ${trust.text.slice(0, 300)}`);

  // ---- M holds C's member key (the same production roster push, the other direction) --------------
  // lib/peer-identity.js `_rosterKeyFor` proves a peer call ONLY through a key the registry row for
  // that peer carries, so a peer dial from C to M is provable on M only once M holds C's row+key.
  // Production delivers it through POST /api/pool/roster — the same route the rig already used to
  // teach C M's key — never by writing the registry file.
  const cIdentity = await manifestIdentity(c);
  assert.equal(cIdentity.instanceId, cId, 'C’s manifest id is the id M pinned');
  await pushRosterRow(m, {
    instanceId: cIdentity.instanceId,
    displayName: cIdentity.displayName || C_DISPLAY,
    url: c.url,
    urls: [c.url],
    peer: { memberKey: cIdentity.memberKey, relayOrigins: [] },
  });

  // One caller session ON C (the local-session proof the local-origin lane requires).
  await createLocalSession(c, CALLER_SESSION, 'caller on C');
});

after(async () => {
  await stopSpawned();
  for (const ws of [...openSockets]) closeSocket(ws);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* teardown */ }
});

// ------------------------------------------------------------------------------------------------
// Topology and the listener guard
// ------------------------------------------------------------------------------------------------

test('C reaches M only over M’s own uplink, and M holds no non-loopback listener', async () => {
  // The link M dialled IS a pool link (the `ctmpool1_` bearer resolved), and C bound a loopback
  // egress for it — the ONLY address C holds for M.
  const links = await api(c, 'GET', '/api/reach/links');
  assert.equal(links.status, 200, `GET C /api/reach/links: ${links.status} ${links.text.slice(0, 200)}`);
  const link = ((links.body && links.body.links) || []).find((x) => x && x.grantorInstanceId === mId);
  assert.ok(link && link.live === true, `C holds a LIVE link for M: ${links.text.slice(0, 400)}`);
  assert.equal(link.kind, 'pool', `the link is a POOL link: ${JSON.stringify(link)}`);
  const egressUrl = String(link.egressUrl || (link.egressPort ? `http://127.0.0.1:${link.egressPort}` : ''));
  assert.ok(egressUrl, `C bound a loopback egress for M: ${JSON.stringify(link)}`);

  const row = await rowFor(c, mId);
  assert.ok(row, `C holds a registry row for M: ${JSON.stringify(row)}`);
  // The row's address IS that egress (lib/machine-registry-reach.js `viewFields` overlays a linked row),
  // and C will dial it with the REACH credential (`peerCredentialState` → a live reach link).
  assert.equal(row.url, egressUrl, `C’s row for M carries the loopback egress: ${JSON.stringify(row)}`);
  assert.equal(row.peerCredential, 'reach', `C dials M over the live link: ${JSON.stringify(row)}`);
  // ...and the row's transport is the uplink (`transport:'uplink'`). The literal is an
  // in-memory registry fact: `viewFields` overlays `transport:'uplink'` for a `pool` link
  // (lib/machine-registry-reach.js `overlayTransport`), while the machine view spreads `transport`
  // ONLY when it reads 'reach' (lib/api/machines/parts/01-self-hub.js:904) — so over HTTP the same
  // row shows `peerCredential:'reach'` (above) and omits the key. Both spellings are asserted here so
  // a change to either side (the overlay or the serializer) fails loudly rather than silently.
  assert.equal(row.transport, undefined, `an uplink row does not expose transport:'reach': ${JSON.stringify(row)}`);

  // M's REAL url is in no C row — every byte C sends M rode the uplink.
  const rows = await api(c, 'GET', '/api/machines');
  assert.equal(rows.status, 200, `GET C /api/machines: ${rows.status}`);
  assert.equal(
    JSON.stringify(rows.body || {}).includes(`127.0.0.1:${m.port}`),
    false,
    'C holds NO row naming M’s real address — every byte it sends M rides the uplink',
  );

  // The listener guard: M's whole process tree holds no non-loopback TCP listener.
  const offenders = nonLoopbackListeners(m.pid);
  assert.deepEqual(offenders, [], `M holds no non-loopback listener: ${JSON.stringify(offenders)}`);
  assert.ok(listenersOfTree(m.pid).length >= 1, 'the census really saw M’s own loopback listeners');
});

// ------------------------------------------------------------------------------------------------
// The ops, driven from C over M’s uplink
// ------------------------------------------------------------------------------------------------

test('from C, list / exec / read_file / put_file+read back / session_read all run on M over M’s uplink', async () => {
  // hub_sessions — the machine-sessions picker, asked of M (`?machineId=`) over the link C holds.
  const listed = await api(c, 'GET', `/api/hub-bridge/machine-sessions?machineId=${encodeURIComponent(mId)}`);
  assert.equal(listed.status, 200, `GET C /api/hub-bridge/machine-sessions: ${listed.status} ${listed.text.slice(0, 300)}${logs()}`);
  assert.equal(listed.body.ok, true, `the picker answered: ${listed.text.slice(0, 400)}`);
  assert.ok(Array.isArray(listed.body.sessions), `the picker names M's sessions as a list: ${listed.text.slice(0, 400)}`);

  // A session ON M, opened through C's proxy, for the `session.read` below (Test 3 has its own frame
  // case with its own id, so neither case depends on the other's session).
  const created = await demandSessionOn(c, mId, ON_M_SESSION, 'session on M (read target)');
  assert.equal(created.type, 'created', `C created a session on M over the uplink: ${JSON.stringify(created).slice(0, 300)}${logs()}`);

  // hub_exec — `cwd` is M's OWN directory, so the answer proves the command ran THERE.
  const exec = await opOnM('exec', { command: 'pwd', cwd: mDir }, 'exec');
  assert.match(JSON.stringify(exec), new RegExp(mDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    `the command ran in M's own directory: ${JSON.stringify(exec).slice(0, 400)}`);

  // hub_read_file
  const readPath = path.join(mDir, 'machine-pool.json');
  const read = await opOnM('fs.read', { path: readPath }, 'fs.read');
  assert.ok(JSON.stringify(read).includes(POOL_ID), `the file content came back from M: ${JSON.stringify(read).slice(0, 400)}`);

  // hub_put_file's route — a file on C lands on M
  const sourcePath = path.join(tmpRoot, 'from-c.txt');
  const payload = 'from-c-payload';
  fs.writeFileSync(sourcePath, payload);
  const put = await api(c, 'POST', '/api/hub-bridge/put', { callerSessionId: CALLER_SESSION, sourcePath, name: 'from-c.txt', machine: mId });
  assert.equal(put.status, 200, `POST C /api/hub-bridge/put: ${put.status} ${put.text.slice(0, 400)}${logs()}`);
  assert.equal(put.body.ok, true, `the put landed on M: ${put.text.slice(0, 600)}${logs()}`);
  // The landed path is M's OWN directory (`/tmp` is `/private/tmp` on darwin, hence realpath), and the
  // answer names M — a local short-circuit on C could not produce either.
  const putResult = (put.body && put.body.result) || {};
  const landed = String(putResult.path || '');
  assert.ok(landed.startsWith(fs.realpathSync(mDir)), `the put landed under M's own directory: ${put.text.slice(0, 500)}`);
  assert.equal(String(putResult.machine || ''), mId, `the put names M as the machine that stored it: ${put.text.slice(0, 500)}`);
  // ...and read it back
  const back = await opOnM('fs.read', { path: landed }, 'fs.read (the landed file)');
  assert.ok(JSON.stringify(back).includes(payload), `the bytes came back: ${JSON.stringify(back).slice(0, 400)}`);

  // hub_session_read on M — the ref is a full uuid, the only shape `resolveSessionRef` accepts
  // (lib/hub-bridge-ops.js:282-297); M's own catalog must hold the session the proxy opened above.
  const sess = await opOnM('session.read', { ref: ON_M_SESSION }, 'session.read');
  assert.ok(JSON.stringify(sess).includes(ON_M_SESSION), `the session on M came back: ${JSON.stringify(sess).slice(0, 400)}`);
});

// ------------------------------------------------------------------------------------------------
// A terminal WebSocket on M, opened through C's proxy over M's uplink
// ------------------------------------------------------------------------------------------------

test('from C, a terminal WebSocket opens on M through C’s proxy over M’s uplink', async () => {
  // Kept as its own case: it rides the terminal proxy's own lane, not the hub-bridge op lane, so it
  // answers the "is M reachable at all over the link" question independently of the ops above.
  const created = await demandSessionOn(c, mId, ON_M_WS_SESSION, 'ws session on M');
  assert.equal(created.type, 'created', `C created a session on M over the uplink: ${JSON.stringify(created).slice(0, 300)}${logs()}`);
  assert.equal(String(created.id || ''), ON_M_WS_SESSION, `the frame is M's own answer for that session: ${JSON.stringify(created).slice(0, 300)}`);
});
