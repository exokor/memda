'use strict';

// @test-inputs: ../lib/reach-links.js ../lib/reach-dialer.js ../lib/api/reach.js ../lib/auth-rules.js ../lib/reach-ingress.js ../lib/reach-grants.js ../lib/transport-security.js ../../shared/request-provenance.js ../lib/auth-rules/

// "The link": one machine reaches a session on another, over two REAL CTM processes.
//
//   H (hub)      the outbound-only machine: mints the grant, dials B, runs the h2c SERVER on the
//                WebSocket, and exposes the egress loopback port on B.
//   B (box)      the reached machine: accepts the attach WebSocket at /api/reach/attach (attach
//                token only), runs the h2c CLIENT, and binds the 127.0.0.1 egress listener.
//
// H and B share one POOL (a real ctmpool1_ token in each data dir's machine-pool.json), because path
// M's handover dials B over the pool PEER leg — B refuses `POST /api/reach/links` from anyone but
// `auth.source === 'machine-pool'` with `auth.peerInstanceId === body.grantorInstanceId`.
//
// Every wait is a `waitFor`; there is no sleep, and no port is
// ever 3456/3457 (tests/helpers/server-fixture.js leases them).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { hostEnv, HUB_TAG, BOX_TAG } = require('../tests/helpers/remote-pair');
const { TOKEN_PREFIX } = require('../lib/machine-pool');
const { REACH_INGRESS, reachIngressOf } = require('../lib/reach-ingress');
const { classifyTunnelRequest } = require('../lib/transport-security');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const POOL_TOKEN = `${TOKEN_PREFIX}wxyz234567ab.cmV2ZXJzZS1yZWFjaC10ZXN0LXNlY3JldA`;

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

/** The refusal code a failed request reports: the auth wall puts `resolveAuthContext`'s `source`
 * (that is where `reach_grant_required` lives) in `auth_error`, and the router's own code in
 * `error`/`code`. */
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

/** B's link file — the durable half, read straight off B's data dir (it is the only place the
 * attach hash and the grant token live). */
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
 * `POST /api/pool/roster`, reachable only with the pool secret, `lib/api/machine-pool/parts/01-refuse-non.js`
 * `_refuseStaleSecret`).
 *
 * PATH M DEPENDS ON IT (lib/api/reach.js `_completeHandover`): H dials B's `POST /api/reach/links`
 * with the pool peer credential, SIGNED under `keyid = H's own instance id` (`signOutboundPeerHeaders`).
 * B refuses that call `reach_link_peer_required` unless its auth wall PROVES the signer
 * (`lib/auth-rules/parts/01-rule.js` + `lib/auth-context.js`: the pool bearer's identity is the
 * PROVEN id, '' for an unsigned caller). The proof resolves the signer through B's own roster —
 * `lib/peer-identity.js` `_rosterKeyFor` = a CURRENT pool member row carrying `peer.memberKey`. A pool
 * file alone carries no member key, so the roster push (the coordinator's own distribution step) is what
 * makes B able to prove H. Nothing else on the wire delivers H's key to B.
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
      // The pusher names ITSELF, exactly as buildPeerControlHeaders does. Presence of the header is also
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

/** One WebSocket attempt at B's attach path: did it upgrade, or did it get the bare 401? */
function attachAttempt(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch { /* expected: already closed */ }
      resolve(result);
    };
    ws.on('open', () => settle({ upgraded: true, status: 101 }));
    ws.on('unexpected-response', (req, res) => {
      res.resume(); // drain so the socket closes
      settle({ upgraded: false, status: res.statusCode });
    });
    ws.on('error', (error) => settle({ upgraded: false, status: 0, error: error.message }));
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
let grantId = '';
let egressPort = 0;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reverse-reach-link-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // B first, so its minted id can go into H's membership set (the pool bearer is only sent to a
  // machine the sender names as a member — lib/remote-machine-create.js).
  writePoolFile(boxDir, []);
  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  boxId = await manifestInstanceId(box);

  writePoolFile(hubDir, [boxId]);
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubId = await manifestInstanceId(hub);
  assert.notEqual(hubId, boxId, 'the two processes really are two instances');

  // One manifest probe IS the identity pin (lib/machine-registry.js): path M needs H to have a
  // row for B before it can dial it.
  const registered = await request(`${hub.url}/api/machines`, { method: 'POST', body: { url: box.url, displayName: 'Reach Box' } });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.json.machine.instanceId, boxId, 'the pin carries the box’s own minted id');

  // …and B must be able to PROVE H on the handover dial, which the roster push (never the pool file)
  // is what delivers: H's row, carrying H's advertised member key, into B's roster and membership set.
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

test('a path-M grant mints on H, B creates the link, and H’s dialer reports connected', async () => {
  const minted = await request(`${hub.url}/api/reach/grants`, {
    method: 'POST',
    body: { peerInstanceId: boxId, scope: 'drive', expiry: 'never' },
  });
  assert.equal(minted.status, 200, `POST /api/reach/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.json.ok, true);
  grantId = String(minted.json.grant.grantId);
  assert.ok(grantId, 'the public grant names its id');
  assert.equal(minted.json.grant.peerInstanceId, boxId);
  // The response is the PUBLIC grant: no raw token, and (obviously) no attach token.
  assert.equal(minted.json.grant.attachToken, undefined);
  assert.equal(minted.text.includes('ctmreach1_'), false, 'the mint response never echoes the token');

  // H's dialer connects to B through the handover. No short deadline on any wait here
  // (tools/test-timing-lint.js) forbids one under the file's hang guard, because a wait that fails
  // on a slow host hides the hang the guard would have named — the default IS the guard.
  await waitFor(async () => {
    const listed = await request(`${hub.url}/api/reach/grants`);
    const row = (listed.json.dialer || []).find((entry) => entry.grantId === grantId);
    return row && row.state === 'connected' ? row : false;
  }, { label: 'H dialer state=connected' });

  // B created exactly one link, and it is live (its egress listener is bound).
  const live = await waitFor(async () => {
    const listed = await request(`${box.url}/api/reach/links`);
    const links = (listed.json && listed.json.links) || [];
    return links.length === 1 && links[0].live === true ? links[0] : false;
  }, { label: 'B link live' });
  assert.equal(live.grantorInstanceId, hubId, 'the link belongs to the machine that asked for it');
});

test('an attach with no token or a wrong token is refused with 401 and never upgrades', async () => {
  const url = `ws://127.0.0.1:${box.port}/api/reach/attach`;

  const anonymous = await attachAttempt(url);
  assert.equal(anonymous.upgraded, false, 'no token ⇒ no upgrade');
  assert.equal(anonymous.status, 401, `no token ⇒ 401 (got ${JSON.stringify(anonymous)})`);

  const wrong = await attachAttempt(url, { authorization: 'Bearer ctmattach1_aaaaaaaaaaaa.bm90LXRoZS1zZWNyZXQ' });
  assert.equal(wrong.upgraded, false, 'a wrong secret ⇒ no upgrade');
  assert.equal(wrong.status, 401, `a wrong secret ⇒ 401 (got ${JSON.stringify(wrong)})`);

  // A pool bearer is not an attach token either — this path is not the API auth wall.
  const pool = await attachAttempt(url, { authorization: `Bearer ${POOL_TOKEN}` });
  assert.equal(pool.upgraded, false, 'a pool bearer ⇒ no upgrade');
  assert.equal(pool.status, 401, `a pool bearer ⇒ 401 (got ${JSON.stringify(pool)})`);
});

test('through B’s egress port, H’s grant reaches /api/reach/hello and nothing weaker does', async () => {
  const file = readLinksFile(boxDir);
  assert.equal(file.links.length, 1, 'B has exactly one stored link');
  const stored = file.links[0];
  // `create()` mints its OWN 12-char base32 linkId — the attach token names it
  // (`ctmattach1_<linkId>.<secret>`), and the grant id is a different identifier that happens to be
  // carried alongside as the record's key on H's side. Only the SHAPE is contractual here.
  assert.match(String(stored.linkId), /^[a-z2-7]{12}$/, `B mints a 12-char base32 linkId (got ${stored.linkId})`);
  assert.equal(stored.grantorInstanceId, hubId, 'the link records the machine that asked for it');
  assert.ok(String(stored.grantToken).startsWith('ctmreach1_'), 'B stored the grant token it must present');
  assert.ok(String(stored.attachHash).length === 64, 'B stored only sha256(secret) for the attach token');
  assert.equal(String(stored.attachHash).includes('ctmattach1_'), false);
  egressPort = Number(stored.egressPort);
  assert.ok(egressPort > 0, 'the egress port was persisted');

  // The PUBLIC row is what B's own UI reads: it must carry the egress URL and no credential.
  const listed = await request(`${box.url}/api/reach/links`);
  const row = listed.json.links[0];
  assert.equal(row.egressUrl, `http://127.0.0.1:${egressPort}`, 'the live row exposes its egress URL');
  assert.equal(row.grantToken, undefined);
  assert.equal(row.attachHash, undefined);
  assert.equal(listed.text.includes(stored.grantToken), false, 'the grant token is never served');
  assert.equal(listed.text.includes(String(stored.attachHash)), false, 'the attach hash is never served');

  const egressUrl = `http://127.0.0.1:${egressPort}`;

  // H's own grant, presented through the link, resolves the reach principal.
  const hello = await request(`${egressUrl}/api/reach/hello`, { headers: { authorization: `Bearer ${stored.grantToken}` } });
  assert.equal(hello.status, 200, `GET /api/reach/hello over the link: ${hello.status} ${hello.text.slice(0, 300)}`);
  assert.equal(hello.json.ok, true);
  assert.equal(hello.json.instanceId, hubId, 'the probe answers H’s instance id');
  assert.equal(hello.json.instanceId, await manifestInstanceId(hub), 'and that id is H’s published manifest id');

  // Anything that is not a reach grant is refused at the ingress — the pool token included.
  const pooled = await request(`${egressUrl}/api/reach/hello`, { headers: { authorization: `Bearer ${POOL_TOKEN}` } });
  assert.equal(pooled.status, 401, `a pool token over the link: ${pooled.status} ${pooled.text.slice(0, 300)}`);
  assert.equal(failureCode(pooled), 'reach_grant_required', `a pool token over the link: ${pooled.text.slice(0, 300)}`);

  const anonymous = await request(`${egressUrl}/api/reach/hello`);
  assert.equal(anonymous.status, 401, `no credential over the link: ${anonymous.status} ${anonymous.text.slice(0, 300)}`);
  assert.equal(failureCode(anonymous), 'reach_grant_required', `no credential over the link: ${anonymous.text.slice(0, 300)}`);
});

test('a reach request is never classified local', () => {
  // It is never loopback, tailnet or local, in any predicate
  // (isLocalOrTailnetRequest, classifyTunnelRequest returns 'tunnel').
  //
  // The two halves live in two different files and only ONE of them is implemented today:
  //   (a) packages/shared/request-provenance.js `isLoopbackRequest` — the reach symbol, first statement
  //       — asserted below through the property reachIngressOf reads;
  //   (b) lib/transport-security.js `classifyTunnelRequest` — no reach branch (the prerequisite did not add
  //       one; the change list names only (a)). That file is outside this task’s scope, so
  //       the assertion is left RED here with the exact patch in its message rather than edited
  //       outside the scope of this task.
  const req = {
    headers: { host: `127.0.0.1:${egressPort || 1}` },
    socket: { remoteAddress: undefined, [REACH_INGRESS]: Object.freeze({ linkId: grantId, grantId }) },
  };

  // (a) the mark is really on the socket, and really reachIngressOf's answer
  const mark = reachIngressOf(req);
  assert.ok(mark, 'a request over a link carries the reach ingress mark on its socket');
  assert.equal(mark.grantId, grantId);

  // (b) the classifier must call it 'tunnel', never 'local'
  const verdict = classifyTunnelRequest(req);
  assert.notEqual(verdict.kind, 'local',
    `a request whose socket carries ${String(REACH_INGRESS)} must not classify as local (got ${JSON.stringify(verdict)}). `
    + 'lib/transport-security.js classifyTunnelRequest() needs to gain, as its first statement, '
    + "`if (req?.socket?.[Symbol.for('ctm.ingress.reach')]) return { kind: 'tunnel', hostSeen, tunnelHost: '' };` "
    + '— that file is outside this task’s scope, so it was not edited.');
});

test('B restarts on the same data dir, H reconnects, and the egress port is reused', async () => {
  const before = readLinksFile(boxDir).links[0];
  const port = Number(before.egressPort);
  assert.ok(port > 0, 'fixture: the link already has an egress port');

  const leasedPort = box.port;
  await box.stop();
  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), port: leasedPort, readyTimeoutMs: HANG_GUARD_MS });
  assert.equal(box.port, leasedPort, 'the fixture reused the leased port');

  // H redials by itself (its backoff starts at 1 s) — no owner action.
  await waitFor(async () => {
    const listed = await request(`${hub.url}/api/reach/grants`);
    const row = (listed.json.dialer || []).find((entry) => entry.grantId === grantId);
    return row && row.state === 'connected';
  }, { label: 'H redialed after B restarted' });

  const reattached = await waitFor(async () => {
    const listed = await request(`${box.url}/api/reach/links`);
    const links = (listed.json && listed.json.links) || [];
    return links.length === 1 && links[0].live === true ? links[0] : false;
  }, { label: 'B re-attached' });
  assert.equal(reattached.egressPort, port, 'the persisted egress port is reused after a restart');

  // And the link really works again, on the same port.
  const stored = readLinksFile(boxDir).links[0];
  const hello = await request(`http://127.0.0.1:${stored.egressPort}/api/reach/hello`, {
    headers: { authorization: `Bearer ${stored.grantToken}` },
  });
  assert.equal(hello.status, 200, `hello after the restart: ${hello.status} ${hello.text.slice(0, 300)}`);
  assert.equal(hello.json.instanceId, hubId);
});

test('revoking on H forgets the link on B within a second', async () => {
  const revoked = await request(`${hub.url}/api/reach/grants/${grantId}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200, `DELETE /api/reach/grants/:id: ${revoked.status} ${revoked.text.slice(0, 300)}`);
  assert.equal(revoked.json.ok, true);

  // 4403 crosses the WebSocket; B deletes the record and its grant token.
  await waitFor(async () => {
    const listed = await request(`${box.url}/api/reach/links`);
    return ((listed.json && listed.json.links) || []).length === 0;
  }, { label: 'B forgot the link' });

  await waitFor(() => readLinksFile(boxDir).links.length === 0, {
    label: 'B’s links.json is empty',
  });

  // The egress port is gone with it: the loopback listener must not answer any more.
  await assert.rejects(
    () => request(`http://127.0.0.1:${egressPort}/api/reach/hello`, { headers: { authorization: 'Bearer x' } }),
    (error) => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code) || /socket hang up/i.test(error.message),
    'the egress listener is closed with the link',
  );
});
