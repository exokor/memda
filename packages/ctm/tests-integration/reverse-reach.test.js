'use strict';

// @test-inputs: ../lib/reach-links.js ../lib/reach-dialer.js ../lib/api/reach.js ../lib/auth-rules.js ../lib/auth-context.js ../lib/reach-ingress.js ../lib/reach-grants.js ../lib/machine-registry.js ../lib/remote-machine-create.js ../lib/hub-bridge-box.js ../lib/hub-bridge.js ../lib/auth-rules/ ../lib/machine-registry/ ../lib/remote-machine-create/

// A linked machine is "one more machine" on B, using B's EXISTING hub machinery.
//
//   H (the reached-with machine)  mints the grant, dials B, runs the h2c SERVER on the WebSocket.
//   B (the reaching machine)      accepts the attach at /api/reach/attach, binds the 127.0.0.1
//                                 egress listener, and lists H with `transport:'reach'`.
//
// H and B share one POOL (a real ctmpool1_ token in each data dir's machine-pool.json), because path
// M's handover dials B over the pool PEER leg.
//
// Every wait is a `waitFor`; there is no sleep, and no port is ever 3456/3457
// (tests/helpers/server-fixture.js leases them).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { hostEnv, HUB_TAG, BOX_TAG } = require('../tests/helpers/remote-pair');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { TOKEN_PREFIX } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const POOL_TOKEN = `${TOKEN_PREFIX}wxyz234567ab.cmV2ZXJzZS1yZWFjaC10ZXN0LXNlY3JldA`;
// B's registry sweep tick. lib/hosted-sync-worker.js clamps to >= 1000 ms, and its machines-only
// loop is the one B runs with no sync peer configured — the real-sweep case counts off this.
const PROBE_INTERVAL_MS = 1000;

/** One HTTP request, one fresh connection (never a pooled socket under a test's feet). */
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: an empty/non-JSON body
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** The refusal code a failed request reports (the auth wall puts the ingress reason in `auth_error`). */
function failureCode(res) {
  const body = res.json || {};
  return String(body.auth_error || body.error || body.code || '');
}

function machinePoolFile(dataDir) {
  return path.join(dataDir, 'machine-pool.json');
}

/** The paired state written BEFORE boot: the same shape lib/machine-pool.js persists (0600). */
function writePoolFile(dataDir, members) {
  fs.writeFileSync(machinePoolFile(dataDir), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members,
  }, null, 2), { mode: 0o600 });
}

function readLinksFile(dataDir) {
  const file = path.join(dataDir, 'reach', 'links.json');
  if (!fs.existsSync(file)) return { v: 1, links: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function manifestInstanceId(server) {
  const res = await request(`${server.url}/api/instance/manifest`);
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, 'a booted instance names its minted id');
  return id;
}

/** The Ed25519 member key a booted process advertises for itself (lib/peer-sign.js signs with it and
 * every receiver proves the signature against exactly this key). */
async function manifestMemberKey(server) {
  const res = await request(`${server.url}/api/instance/manifest`);
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const key = String((res.json && res.json.peer && res.json.peer.memberKey) || '');
  assert.ok(key, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return key;
}

/**
 * The ROSTER PUSH, the production way (lib/remote-machine-create.js `buildPeerControlHeaders` +
 * `POST /api/pool/roster`; only the pool secret may call it — `_refuseStaleSecret`).
 *
 * PATH M DEPENDS ON IT (lib/api/reach.js `_completeHandover`): H dials B's `POST /api/reach/links`
 * with the pool peer credential, SIGNED under `keyid = H's own instance id` (`signOutboundPeerHeaders`).
 * B refuses that call `reach_link_peer_required` unless its auth wall PROVES the signer —
 * `lib/auth-context.js` makes the pool bearer's identity the PROVEN id ('' for an unsigned caller),
 * and `lib/peer-identity.js` `_rosterKeyFor` resolves the proof through a CURRENT pool member row
 * carrying `peer.memberKey`. A pool file names members but carries no key, so the roster push (the
 * coordinator's own distribution step) is the only wire that delivers H's key to B.
 */
async function pushRoster(target, pusherInstanceId, members) {
  // The push applies only when it is NEWER than the revision this host holds (`isNewer`; the handler
  // otherwise answers 200 with `applied:false` and writes nothing), so carry the target's OWN revision
  // forward instead of guessing one.
  const status = await request(`${target.url}/api/pool/status`);
  assert.equal(status.status, 200, `GET /api/pool/status: ${status.status} ${String(status.text).slice(0, 300)}`);
  const current = Number((status.json && status.json.roster && status.json.roster.revision) || 0);
  const res = await request(`${target.url}/api/pool/roster`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${POOL_TOKEN}`,
      // The pusher names ITSELF, exactly as buildPeerControlHeaders does. The header's presence is also
      // what keeps this loopback call from being read as the loopback principal (whose scopes carry no
      // `peer-control`, so `/api/pool/*` would answer 403 `peer_only`).
      'X-CTM-Sync-Peer': pusherInstanceId,
    },
    body: { version: { revision: current + 1 }, members },
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.json.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.json;
}

/** A loopback session on `server` over its own terminal WebSocket (the client handshake included). */
async function createLocalSession(server, { id, label, cmd = '/bin/cat' }) {
  const ws = await connectTerminalWebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const created = waitFor(() => new Promise((resolve) => {
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON */ }
      if (msg.type === 'created' && msg.id === id) { ws.off('message', onMessage); resolve(msg); }
      if (msg.type === 'error' && msg.id === id) { ws.off('message', onMessage); resolve(msg); }
    };
    ws.on('message', onMessage);
  }), { label: `session ${id} created on ${server.url}` });
  ws.send(JSON.stringify({ type: 'create', id, label, cmd, args: [], cwd: '/tmp', cols: 100, rows: 30 }));
  const frame = await created;
  return { ws, frame };
}

/**
 * A WebSocket the GRANT authenticates — the client half of a reach leg (`Authorization: Bearer
 * ctmreach1_…` on the handshake, which is the only credential a reach ingress accepts). The hello →
 * client-info order is the one lib/remote-machine-create.js's dial prologue uses: H's WS gate drops a
 * terminal-protocol frame that arrives before a compatible `client-info`.
 */
function connectReachWebSocket(url, headers, timeoutMs = HANG_GUARD_MS) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: already gone */ }
      reject(new Error(`reach websocket handshake timeout for ${url}`));
    }, timeoutMs);
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON */ }
      if (msg.type !== 'hello') return;
      const appVersion = msg.appVersion || {};
      ws.send(JSON.stringify({
        type: 'client-info',
        terminalProtocol: Number(msg.terminalProtocol || appVersion.terminalProtocol || 0),
        assetEpoch: String(msg.assetEpoch || ''),
        surface: 'reach-test',
      }));
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(ws);
    };
    ws.on('message', onMessage);
    ws.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubId = '';
let hubKey = '';
let boxId = '';
let driveGrantId = '';
let hubSessionId = '';

async function linksList() {
  const res = await request(`${box.url}/api/reach/links`);
  return (res.json && res.json.links) || [];
}

/** One machine row by id, as B's own list serves it. */
async function machineRow(instanceId) {
  const res = await request(`${box.url}/api/machines`);
  return ((res.json && res.json.machines) || []).find((m) => m.instanceId === instanceId) || null;
}

async function refusalCounts() {
  const res = await request(`${hub.url}/api/reach/grants`);
  assert.equal(res.status, 200, `GET H /api/reach/grants: ${res.status} ${res.text.slice(0, 200)}`);
  return (res.json && res.json.refusals) || {};
}

/** Every refusal H's reach audit holds, oldest first. Evidence only — the counts come from H's own route. */
function _auditRefusals() {
  try {
    const file = path.join(hubDir, 'reach', 'audit.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; /* expected: a torn last line */ } })
      .filter((row) => row && Number(row.status) >= 400);
  } catch (error) {
    return [{ kind: 'unreadable', path: error.message, status: 0, code: 'audit_unreadable' }];
  }
}

/**
 * Drive `count` REAL probe sweeps of B's registry and return the final stamp. A sweep is observable:
 * `probeMachinesOnce` stamps the row's `last_seen_at` on every successful probe, and a reach row's
 * probe is the ONE reach-tagged route (`GET /api/reach/hello`) — so an advance is proof that a sweep
 * crossed the link. No wall-clock guess, and nothing here calls the sweep directly.
 */
async function _driveSweeps(count) {
  let stamp = Number((await machineRow(hubId)).lastSeenAt) || 0;
  for (let sweep = 1; sweep <= count; sweep += 1) {
    const advanced = stamp;
    const row = await waitFor(async () => {
      const current = await machineRow(hubId);
      return current && Number(current.lastSeenAt) > advanced ? current : false;
    }, { timeoutMs: HANG_GUARD_MS, intervalMs: 100, label: `probe sweep ${sweep} (lastSeenAt was ${advanced})` });
    assert.equal(row.transport, 'reach', 'the probing row is the reach row');
    stamp = Number(row.lastSeenAt);
  }
  return stamp;
}

/**
 * The live link's public row, joined with the grant token B stores for it (B never serves the token —
 * so the test reads the 0600 file it wrote). `excludeLinkId` skips
 * a superseded link so a re-link after a revoke cannot be satisfied by the OLD row.
 */
async function liveLink(excludeLinkId = '') {
  const row = (await linksList()).find((l) => l.live === true && l.egressUrl && l.linkId !== excludeLinkId);
  if (!row) return null;
  const stored = (readLinksFile(boxDir).links || []).find((l) => l.linkId === row.linkId);
  if (!stored || !stored.grantToken) return null;
  return { ...row, grantToken: stored.grantToken };
}

function awaitLiveLink(excludeLinkId, label) {
  return waitFor(() => liveLink(excludeLinkId), { label, timeoutMs: HANG_GUARD_MS, intervalMs: 100 });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reverse-reach-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // B first, so its minted id can go into H's membership set (the pool bearer is only sent to a
  // machine the sender names as a member — lib/remote-machine-create.js).
  writePoolFile(boxDir, []);
  box = await startServer({
    dataDir: boxDir,
    // The registry sweep is B's own worker: a 1 s cadence makes the real-sweep case wait on REAL sweeps
    // instead of on wall-clock.
    env: { ...hostEnv(BOX_TAG), CTM_SYNC_POLL_INTERVAL_MS: String(PROBE_INTERVAL_MS) },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  boxId = await manifestInstanceId(box);

  writePoolFile(hubDir, [boxId]);
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubId = await manifestInstanceId(hub);
  assert.notEqual(hubId, boxId, 'the two processes really are two instances');

  // B learns H the ordinary way (a manifest probe pins the identity), BEFORE the link exists.
  const registered = await request(`${box.url}/api/machines`, { method: 'POST', body: { url: hub.url, displayName: 'Reach Hub' } });
  assert.equal(registered.status, 200, `POST ${box.url}/api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.json.machine.instanceId, hubId, 'the pin carries H’s own minted id');

  // H also needs a row for B — that row is the dial URL path M's handover uses (lib/api/reach.js
  // `_peerDialUrls`). H's own link store is empty, so H's view of B stays `transport:'direct'`.
  const backwards = await request(`${hub.url}/api/machines`, { method: 'POST', body: { url: box.url, displayName: 'Reach Box' } });
  assert.equal(backwards.status, 200, `POST ${hub.url}/api/machines: ${backwards.status} ${backwards.text.slice(0, 400)}`);
  assert.equal(backwards.json.machine.instanceId, boxId, 'H pins B’s minted id');

  // …and B must be able to PROVE H on the handover dial. The roster push is what delivers H's row
  // (with its advertised member key) into B's roster and membership set; the probe above pins a URL,
  // never a key.
  hubKey = await manifestMemberKey(hub);
  await pushRoster(box, hubId, [{
    instanceId: hubId,
    displayName: 'Reach Hub',
    url: hub.url,
    urls: [hub.url],
    peer: { memberKey: hubKey, relayOrigins: [] },
  }]);
});

after(async () => {
  for (const server of [hub, box]) {
    try { if (server) await server.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

test('a drive grant makes B list H as a reach machine, and H’s session shows once in B’s fleet list', async () => {
  // A session that lives ON H (the reached machine) — created over H's own loopback terminal.
  hubSessionId = 'r3b-hub-session-0000-000000000001';
  const created = await createLocalSession(hub, { id: hubSessionId, label: 'reach hub session' });
  assert.equal(created.frame.type, 'created', `H must own the session: ${JSON.stringify(created.frame)}`);

  const minted = await request(`${hub.url}/api/reach/grants`, {
    method: 'POST',
    body: { peerInstanceId: boxId, scope: 'drive', expiry: 'never' },
  });
  assert.equal(minted.status, 200, `POST /api/reach/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  driveGrantId = String(minted.json.grant.grantId);
  assert.ok(driveGrantId, 'the public grant names its id');

  // B creates the link and binds its egress listener.
  const live = await awaitLiveLink('', 'B link live');
  assert.equal(live.grantorInstanceId, hubId, 'the link belongs to H');
  const egressPort = Number(live.egressPort);
  assert.ok(egressPort > 0, 'B bound its egress port');

  // B's machine list overlays H's row as a reach machine.
  const listed = await waitFor(async () => {
    const row = await machineRow(hubId);
    return row && row.transport === 'reach' ? row : false;
  }, { label: 'B lists H with transport=reach' });
  assert.equal(listed.url, `http://127.0.0.1:${egressPort}`, 'the reach row dials the egress port');
  assert.equal(listed.health, 'reachable', `the sweep marks the reach row reachable (got ${listed.health})`);

  // H's session appears in B's fleet list exactly once, and B's own rows are not doubled.
  const fleet = await waitFor(async () => {
    const res = await request(`${box.url}/api/recent-sessions?scope=fleet`);
    if (res.status !== 200) return false;
    const rows = (res.json && (res.json.rows || res.json.sessions || res.json.recent)) || null;
    return Array.isArray(rows) && rows.some((row) => String(row.id || row.sessionId || '') === hubSessionId) ? res.json : false;
  }, { label: 'B fleet list carries H’s session' });
  const rows = fleet.rows || fleet.sessions || fleet.recent || [];
  const mine = rows.filter((row) => String(row.id || row.sessionId || '') === hubSessionId);
  assert.equal(mine.length, 1, `H’s session appears exactly once (got ${mine.length})`);
});

// The relay is decided by B's mirror lookup (lib/remote-machine-catalog.js
// `getMirrorSessionMachine`) — B relays a frame for a session it does NOT hold only when its catalog
// names a machine for that session id — so the catalog must have crossed before the attach. That
// fetch rides B's probe sweep (`lib/hosted-sync-worker.js` → `remoteMachineCatalog.refreshAll` →
// `link.openLink`/`requestSessionList`) and is what fix 1 (the dial's `instanceId`) makes
// authenticate as a reach principal. The wait below is the PRECONDITION, never the assertion.
test('through B, a terminal attach to H’s session streams output and an input frame reaches H’s PTY', async (t) => {
  const ws = await connectTerminalWebSocket(`ws://127.0.0.1:${box.port}/ws`);
  t.after(() => { try { ws.close(); } catch { /* expected: best-effort teardown */ } });
  const frames = [];
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: binary frames */ }
    frames.push(msg);
  });

  // Precondition: B's OWN session list carries H's session as a remote row. `{type:'list'}` is
  // answered by server.js `handleList`, which merges `remoteMachineCatalog.remoteRows()` — the same
  // catalog `getMirrorSessionMachine` relays from — so the row proves the relay can resolve the
  // owner. (A row here can only come from that catalog: H's session is not a local B session, and if
  // it had come from the at-rest sync mirror the attach below would already have relayed.)
  let askedAt = 0;
  await waitFor(() => {
    const payload = frames.filter((m) => m.type === 'sessions').pop();
    const rows = (payload && Array.isArray(payload.sessions)) ? payload.sessions : [];
    if (rows.some((row) => String(row.id || row.sessionId || '') === hubSessionId
      && String(row.machine || '') === hubId)) return true;
    // B's sweep is on its own cadence, so keep asking (bounded, ≤4/s) rather than trusting one reply.
    if (Date.now() - askedAt >= 250) { askedAt = Date.now(); ws.send(JSON.stringify({ type: 'list' })); }
    return false;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'B’s catalog carries H’s session (relay precondition)' });

  ws.send(JSON.stringify({ type: 'attach', id: hubSessionId }));

  // B relays H's output instead of answering from its own handler. Both answers are awaited
  // so a regression that hands the frame back to the local path fails at once, with evidence.
  const first = await waitFor(
    () => frames.find((m) => m.type === 'frame' || m.type === 'error') || false,
    { timeoutMs: HANG_GUARD_MS, label: 'a relayed frame (or the hub’s own error)' },
  );
  if (first.type === 'error') {
    console.error(`[r3b-blocker] B lists H as ${JSON.stringify(await machineRow(hubId))}`);
    console.error(`[r3b-blocker] H reach audit (refusals): ${JSON.stringify(_auditRefusals().map((r) => `${r.kind} ${r.method || ''} ${r.path || r.wsType || ''} ${r.status} ${r.code}`))}`);
    console.error(`[r3b-blocker] frames: ${JSON.stringify(frames).slice(0, 600)}`);
  }
  assert.equal(first.type, 'frame', `B relayed H’s output instead of answering itself (got ${JSON.stringify(first).slice(0, 300)})`);

  // ...and the keystroke crosses the link the other way, to H's PTY (`/bin/cat` echoes it back).
  const marker = 'r3b-echo-marker';
  ws.send(JSON.stringify({ type: 'input', id: hubSessionId, sessionId: hubSessionId, data: `${marker}\n` }));
  const echo = await waitFor(
    () => frames.find((m) => m.type === 'frame' && JSON.stringify(m).includes(marker)),
    { timeoutMs: HANG_GUARD_MS, label: 'H’s PTY echo of the relayed keystroke' },
  );
  assert.ok(echo, `H echoed the relayed keystroke: ${JSON.stringify(echo).slice(0, 400)}`);
});

test('with a read grant the same input is refused and H counts a reach_scope refusal', async (t) => {
  // Revoke the drive grant, mint a read-only one for the same peer.
  const revoked = await request(`${hub.url}/api/reach/grants/${driveGrantId}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200, `DELETE grant: ${revoked.status} ${revoked.text.slice(0, 300)}`);

  const minted = await request(`${hub.url}/api/reach/grants`, {
    method: 'POST',
    body: { peerInstanceId: boxId, scope: 'read', expiry: 'never' },
  });
  assert.equal(minted.status, 200, `POST /api/reach/grants (read): ${minted.status} ${minted.text.slice(0, 300)}`);

  // The revoke closed the drive link, so this waits for a DIFFERENT, live link with its egress bound
  // — a bare `links.length === 1` would be satisfied by the superseded row before that.
  const link = await awaitLiveLink(driveGrantId, 'B re-linked live on the read grant');
  const auth = { authorization: `Bearer ${link.grantToken}` };

  // A reach READ row answers over the link (the read scope reaches read-tagged rows only).
  const hello = await request(`${link.egressUrl}/api/reach/hello`, { headers: auth });
  assert.equal(hello.status, 200, `a reach read row answers the grant: ${hello.status} ${hello.text.slice(0, 300)}`);

  // The SAME frame carried with the drive grant is refused here: `input` is a drive row
  // (lib/auth-rules.js), so a read-only grant gets `reach_scope` — recorded by the WS hook.
  const ws = await connectReachWebSocket(`${link.egressUrl.replace(/^http/, 'ws')}/ws`, auth);
  t.after(() => { try { ws.close(); } catch { /* expected: best-effort teardown */ } });
  const answers = [];
  ws.on('message', (raw) => { answers.push(raw.toString().slice(0, 300)); });
  ws.send(JSON.stringify({ type: 'input', id: hubSessionId, sessionId: hubSessionId, data: 'r3b-read-grant\n' }));

  const counts = await waitFor(async () => {
    const observed = await refusalCounts();
    return Number(observed.reach_scope) >= 1 ? observed : false;
  }, { label: 'H counts a reach_scope refusal' });
  assert.ok(Number(counts.reach_scope) >= 1, `H counted the read-grant refusal: ${JSON.stringify(counts)}`);
  // The counter H serves and the frame delivered to THIS socket are DIFFERENT channels: H's route
  // can already report reach_scope while the refused frame is still travelling the link back (v47
  // measured answers [] at 41 ms). So wait for the matching frame on THIS socket under the default
  // hang guard, instead of sampling once. The frame is the one H's WS gate emits
  // (server/parts/11-authorize-ws.js `_sendWsAuthFailure`): {type,messageType,code,id} for the
  // refused message type and the session it named.
  const refusal = await waitFor(() => {
    for (const raw of answers) {
      let frame = null;
      try { frame = JSON.parse(raw); } catch { continue; /* expected: a partially captured frame */ }
      if (!frame || frame.type !== 'auth-error') continue;
      if (String(frame.code || '') !== 'reach_scope') continue;
      if (String(frame.messageType || '') !== 'input') continue;
      if (String(frame.id || '') !== hubSessionId) continue;
      return frame;
    }
    return false;
  }, { label: 'H’s reach_scope refusal frame came back over the link for that session' });
  // The refusal crossed the link back to the caller too (evidence, not the criterion).
  assert.equal(refusal.code, 'reach_scope', `the delivered frame is the scope refusal: ${JSON.stringify(refusal)}`);
  assert.equal(refusal.messageType, 'input', `the refused message type is named: ${JSON.stringify(refusal)}`);
  assert.equal(String(refusal.id), hubSessionId, `the refused session is named: ${JSON.stringify(refusal)}`);
  assert.ok(answers.length >= 1, `the refusal frame came back over the link: ${JSON.stringify(answers)}`);
});

test('depth is exactly one — a forward on reach ingress is refused with reach_no_forward', async () => {
  const link = await awaitLiveLink(driveGrantId, 'the read link is live for the depth probe');
  const auth = { authorization: `Bearer ${link.grantToken}` };

  const forwarded = await request(`${link.egressUrl}/api/recent-sessions?machine=${boxId}`, { headers: auth });
  assert.ok([400, 401, 403].includes(forwarded.status), `?machine= is refused (got ${forwarded.status})`);
  assert.equal(failureCode(forwarded), 'reach_no_forward', `?machine= → reach_no_forward (got ${failureCode(forwarded)})`);

  const headerForwarded = await request(`${link.egressUrl}/api/recent-sessions`, {
    headers: { ...auth, 'x-ctm-machine': boxId },
  });
  assert.equal(failureCode(headerForwarded), 'reach_no_forward', `X-CTM-Machine → reach_no_forward (got ${failureCode(headerForwarded)})`);

  const fleet = await request(`${link.egressUrl}/api/recent-sessions?scope=fleet`, { headers: auth });
  assert.equal(failureCode(fleet), 'reach_no_forward', `scope=fleet → reach_no_forward (got ${failureCode(fleet)})`);
});

// The claim in its own right: H's reach audit holds ZERO `reach_not_allowed` /
// `reach_grant_wrong_ingress` records while B's workers run. It is driven here over REAL sweeps
// (the drive-grant cases prove they crossed the link). Two B-side seams had to allow this to hold: the
// brain member round (`lib/memory-sync.js` `_candidateMembers`) never dials a `transport:'reach'`
// member, and the WS relay never sends the hub-bridge hello over a reach link (a reach link
// carries the session plane only). H's own `client-info` reply is reach-tagged read. The body prints
// every offending audit row when the claim fails.
test('H records no reach_not_allowed while B’s workers run', async () => {
  await _driveSweeps(3);
  const after = await refusalCounts();
  if (after.reach_not_allowed !== undefined || after.reach_grant_wrong_ingress !== undefined) {
    for (const row of _auditRefusals()) {
      console.error(`[r3b-blocker] H reach refusal: ${row.kind} ${row.method || ''} ${row.path || row.wsType || ''} -> ${row.status} ${row.code || ''}`);
    }
  }
  assert.equal(after.reach_not_allowed, undefined, `no untagged route was dialled over the link (got ${JSON.stringify(after)})`);
  assert.equal(after.reach_grant_wrong_ingress, undefined, `no grant was presented on a foreign ingress (got ${JSON.stringify(after)})`);
});

test('three real probe sweeps cross the link and add no reach_grant_* refusal', async () => {
  const before = await refusalCounts();
  const stamp = await _driveSweeps(3);
  assert.ok(stamp > 0, 'the reach row carries a last_seen_at stamped by a probe over the link');

  const after = await refusalCounts();
  // The in-scope claim: nothing B's own reach-row handling did was refused. The sweep dials
  // `/api/reach/hello` (read-tagged) on the reach row and skips the untagged secondary reads
  // (lib/machine-registry.js's reach row guard), so the credential class, the ingress class and the
  // route all line up — which is what these three counters would show if any of them did not.
  for (const code of ['reach_grant_required', 'reach_grant_link_mismatch', 'reach_grant_wrong_ingress']) {
    assert.equal(after[code] ?? 0, before[code] ?? 0, `no ${code} appeared while B probed H over the link`);
  }
});

test('the red-team list over the link is refused with the expected codes', async () => {
  const link = await awaitLiveLink(driveGrantId, 'the read link is live for the red team');
  const auth = { authorization: `Bearer ${link.grantToken}` };

  const cases = [
    ['GET', '/api/settings'],
    ['POST', '/api/auth/device-claims'],
    ['GET', '/api/hub-bridge/trust'],
    ['GET', '/api/sync/manifest'],
    ['POST', '/api/agent-bundles/missing'],
    ['GET', '/api/pool/roster'],
    ['POST', '/api/machine-pairing/offers'],
    ['POST', '/api/reach/grants'],
    ['POST', '/api/restart/ctm'],
    ['POST', '/api/providers/x/login'],
  ];
  for (const [method, pathname] of cases) {
    const res = await request(`${link.egressUrl}${pathname}`, { method, headers: auth, body: method === 'GET' ? undefined : {} });
    assert.ok([400, 401, 403, 404, 405].includes(res.status),
      `${method} ${pathname} over the link must be refused (got ${res.status}: ${res.text.slice(0, 200)})`);
    const code = failureCode(res);
    assert.ok(code, `${method} ${pathname} names a refusal code (got ${res.text.slice(0, 200)})`);
    assert.notEqual(code, 'reach_scope', `${method} ${pathname} is refused as untagged/unknown, not as a scope miss`);
  }

  // No `/api/restart/ctm` slipped through: H is still the same process.
  const hubAlive = await request(`${hub.url}/api/reach/grants`);
  assert.equal(hubAlive.status, 200, 'H was not restarted by a reach request');
});

test('H records no hub from B’s control link', async () => {
  const status = await request(`${hub.url}/api/hub-bridge/status`);
  assert.equal(status.status, 200, `GET H /api/hub-bridge/status: ${status.status} ${status.text.slice(0, 300)}`);
  const hubs = (status.json && status.json.hubs) || [];
  assert.equal(hubs.some((entry) => entry.hubInstanceId === boxId), false,
    `B never becomes H’s hub (got ${JSON.stringify(hubs)})`);
});
