'use strict';

// The two sharp
// edges, against real servers.
//
//   A member that LOST its pool file is REPAIRED by "Upgrade connection": the member
//                 side asks the target whether it still holds our pool before it answers the local
//                 idempotency ack, and a target that answers 401 falls through to the real join.
//   add-by-URL keeps working once a pool exists: POST /api/machines dials a box whose
//                 identity — and therefore whose membership — is not known yet, so it carries the
//                 env credential, never the pool secret.
//
// Topology (three REAL servers, no stubs):
//   A  the hub the operator is on. Holds the pool after the repair, and the env token both cases need.
//   B  the member. Paired by A, then RESTARTED with its pool file deleted — which is the only
//      honest way to make "the pool file is gone" real: lib/machine-pool.js keeps the loaded state
//      in memory, so deleting the file under a live process would change nothing (the box would
//      still answer /api/pool/roster). The restart reuses B's leased port, so the row A holds —
//      address AND instance id — still points at it: the instance id lives in B's core.db.
//   C  a fresh box with ONLY the legacy env token (CTM_SYNC_PEER_TOKEN) and no pool at all. It is
//      the "never-joined box": the same token A sends is the one C verifies, so the dial succeeds
//      exactly when A uses the env credential and 401s when A hands it the pool secret instead.
//
// The pool bearer is exercised over the real loopback auth path: every machine-to-machine call here
// carries `X-CTM-Sync-Peer`, which makes lib/auth-context.js resolve the PEER identity instead of
// the loopback blanket — so a box that cannot verify the `ctmpool1_` bearer really answers 401.
//
// No CTM_SYNC_PEER_TOKENS, no stubs, no wall-clock waits: every assertion is on a response.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { poolIdOf } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};
// The one legacy credential in this file. A and C share it: C is the "only the env token
// configured" box, and the token is a shared secret by construction (the fallback).
const SHARED_ENV_TOKEN = 'env-peer-token';

const HOSTS = ['A', 'B', 'C'];
const hosts = {}; // 'A' | 'B' | 'C' -> { dir, home, server, id }
let tmpRoot = '';

function envFor(name) {
  return (port, url) => ({
    // B is the paired member: it needs no env credential at all once it holds the pool, and it must
    // hold NONE after its pool file is deleted — that is what makes A's 401 the real answer.
    CTM_SYNC_PEER_TOKEN: name === 'B' ? '' : SHARED_ENV_TOKEN,
    CTM_SYNC_PEER_TOKENS: '',
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: `pool-repair-${name}`,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: hosts[name].home,
    ...KIND_OPTOUT,
  });
}

function api(host, method, pathname, body, extraHeaders = null) {
  const target = typeof host === 'string' ? hosts[host].server : host;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { ...(extraHeaders || {}) };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is read as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

async function readInstanceId(host) {
  const res = await api(host, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest on ${host}: ${res.status} ${res.text.slice(0, 300)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, `the manifest names the box's instance id: ${res.text.slice(0, 300)}`);
  return id;
}

function poolFile(host) {
  return path.join(hosts[host].dir, 'machine-pool.json');
}

function readPool(host) {
  return JSON.parse(fs.readFileSync(poolFile(host), 'utf8'));
}

function mintOffer(host) {
  return api(host, 'POST', '/api/machine-pairing/offers', {});
}

/** The member side of pairing: redeem a code at the target, over the target's own URL. */
function pairFrom(host, body) {
  return api(host, 'POST', '/api/machines/pair', body);
}

/** A member-to-member read, exactly as lib/api/machines.js `_peerHeadersFor` sends it. */
function peerHeaders(poolToken, peerId) {
  return {
    Authorization: `Bearer ${poolToken}`,
    'X-CTM-Sync-Peer': peerId,
    'X-CTM-Forwarded-By': peerId,
  };
}

function rosterOn(host, poolToken, peerId) {
  return api(host, 'GET', '/api/pool/roster', undefined, peerHeaders(poolToken, peerId));
}

async function listedMachines(host) {
  const res = await api(host, 'GET', '/api/machines');
  assert.equal(res.status, 200, `GET /api/machines on ${host}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.json.machines;
}

async function startHost(name) {
  hosts[name].server = await startServer({
    dataDir: hosts[name].dir,
    readyTimeoutMs: HANG_GUARD_MS,
    // A caller-pinned port is started exactly once, so the RESTART of B passes the port this
    // process already leased for it.
    ...(hosts[name].port ? { port: hosts[name].port } : {}),
    env: envFor(name),
  });
  hosts[name].port = hosts[name].server.port;
  hosts[name].id = await readInstanceId(name);
}

test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-repair-'));
  for (const name of HOSTS) {
    const dir = path.join(tmpRoot, name);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    hosts[name] = { dir, home, server: null, id: '', port: 0 };
  }
  for (const name of HOSTS) await startHost(name);
  assert.equal(new Set(HOSTS.map((name) => hosts[name].id)).size, HOSTS.length, 'three distinct instances');
});

test.after(async () => {
  for (const host of Object.values(hosts)) {
    if (!host.server) continue;
    try { await host.server.stop(); } catch { /* expected: already stopped */ }
    host.server = null;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('"Upgrade connection" REPAIRS a member that lost its pool file instead of acking it', async () => {
  // 1. A pairs B. This is the ordinary flow; the pairing burns B's offers, which is why the repeat below
  //    cannot be answered by dialling B's identity probe.
  const firstOffer = await mintOffer('B');
  assert.equal(firstOffer.status, 201, `offer on the unpaired box B: ${firstOffer.status} ${firstOffer.text.slice(0, 300)}`);
  const paired = await pairFrom('A', { code: firstOffer.json.code, url: hosts.B.server.url });
  assert.equal(paired.status, 201, `A pairs B: ${paired.status} ${paired.text.slice(0, 400)}`);
  assert.equal(paired.json.machine.instanceId, hosts.B.id);
  assert.equal(readPool('B').token, readPool('A').token, 'B adopted the secret A minted');

  // The pool B holds is A's — asked the way every member-to-member read asks it.
  const token = readPool('A').token;
  const before_ = await rosterOn('B', token, hosts.A.id);
  assert.equal(before_.status, 200, `B answers roster with A's pool bearer: ${before_.status} ${before_.text.slice(0, 300)}`);
  assert.equal(before_.json.poolId, poolIdOf(readPool('A').token),
    'and it names the pool both machines share');

  // 2. B loses its pool file — a reinstall / `reset-local`. The file is the ONLY persistence, so the
  //    box has to come back up without it for the loss to be real.
  await hosts.B.server.stop();
  hosts.B.server = null;
  fs.rmSync(poolFile('B'));
  assert.equal(fs.existsSync(poolFile('B')), false, 'B no longer has a pool file');
  await startHost('B');
  assert.equal(hosts.B.id, paired.json.machine.instanceId,
    'the restart keeps B\'s identity — the row A holds is still keyed on it');
  assert.equal(fs.existsSync(poolFile('B')), false, 'and the pool is still gone after the restart');

  // The precondition that makes the local ack a LIE: A's own credential no longer authenticates
  // against B (B cannot verify a `ctmpool1_` bearer it has no state for).
  const gone = await rosterOn('B', token, hosts.A.id);
  assert.equal(gone.status, 401, `B has no pool, so A's bearer is refused: ${gone.status} ${gone.text.slice(0, 300)}`);

  // 3. The operator hits "Upgrade connection" on B's row: the UI always sends `expectedInstanceId`
  //    (public/js/app/machines-page.js machinesPageUpgradeConnection) plus a fresh code from B.
  const offer = await mintOffer('B');
  assert.equal(offer.status, 201, `B mints a fresh code now that it holds no pool: ${offer.status} ${offer.text.slice(0, 300)}`);
  const upgrade = await pairFrom('A', {
    code: offer.json.code,
    url: hosts.B.server.url,
    expectedInstanceId: hosts.B.id,
  });
  assert.equal(upgrade.status, 201, `the upgrade: ${upgrade.status} ${upgrade.text.slice(0, 400)}`);
  assert.notEqual(upgrade.json.already, true,
    'the target does not hold our pool, so this is a REAL join — not the local "already" ack');
  assert.equal(upgrade.json.machine.instanceId, hosts.B.id);

  // …and the repair is real: B holds A's pool again, and answers A's credential with the poolId.
  assert.equal(fs.existsSync(poolFile('B')), true, 'B has a pool file again');
  assert.equal(readPool('B').token, token, 'B adopted the shared secret once more');
  const after_ = await rosterOn('B', token, hosts.A.id);
  assert.equal(after_.status, 200, `B answers A's pool bearer again: ${after_.status} ${after_.text.slice(0, 300)}`);
  assert.equal(after_.json.poolId, poolIdOf(readPool('A').token));
  assert.deepEqual(readPool('B').members, [hosts.A.id], 'and stores the membership set MINUS itself');
});

test('the idempotent control: a repeat upgrade of a HEALTHY member is still the local ack', async () => {
  // B is repaired and healthy again, so the second "Upgrade connection" is the case the local
  // ack exists for — its offers are burned, so dialling would answer `machine_unreachable`.
  const offer = await mintOffer('B');
  assert.equal(offer.status, 409, `a pooled B refuses to mint: ${offer.status} ${offer.text.slice(0, 300)}`);
  assert.equal(offer.json.error, 'pool_member_exists');

  const repeat = await pairFrom('A', {
    code: 'BCDF-GHJK', // never minted: the local ack is reached before any code is redeemed
    url: hosts.B.server.url,
    expectedInstanceId: hosts.B.id,
  });
  assert.equal(repeat.status, 201, repeat.text.slice(0, 300));
  assert.equal(repeat.json.already, true, 'a completed matching upgrade stays idempotent');
  assert.equal(repeat.json.verified, true, 'and it is verified against the target, not assumed');
  assert.equal(repeat.json.machine.instanceId, hosts.B.id);
  assert.deepEqual(repeat.json.pushed, [], 'nothing is pushed by an ack');

  // The address the row does not know is still never short-circuited (the limit, unchanged).
  const unknown = await pairFrom('A', {
    code: 'BCDF-GHJK',
    url: 'http://127.0.0.1:1',
    expectedInstanceId: hosts.B.id,
  });
  assert.equal(unknown.status, 502, `an unknown address is not short-circuited: ${unknown.status} ${unknown.text.slice(0, 300)}`);
  assert.equal(unknown.json.error, 'machine_unreachable');
});

test('with a pool on A, POST /api/machines to a box holding only the env token succeeds', async () => {
  // A holds a pool by now, and C has never joined one: only the shared env token.
  assert.equal(fs.existsSync(poolFile('C')), false, 'C is a fresh box with no pool file');
  const poolToken = readPool('A').token;

  // The credential really is the question here: A's POOL secret is refused by C (which has no pool
  // to verify it against) — which is exactly what made add-by-URL answer machine_unreachable.
  const withPoolSecret = await rosterOn('C', poolToken, hosts.A.id);
  assert.equal(withPoolSecret.status, 401, `C cannot verify the pool secret: ${withPoolSecret.status} ${withPoolSecret.text.slice(0, 300)}`);

  const registered = await api('A', 'POST', '/api/machines', { url: hosts.C.server.url, displayName: 'fresh-box' });
  assert.equal(registered.status, 200, `A registers C while holding a pool: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.json.ok, true);
  assert.equal(registered.json.machine.instanceId, hosts.C.id, 'the probe pinned C by its manifest identity');

  // The row is A's, and C stayed a NON-member: it holds no pool and A dials it with the env bearer.
  const rows = await listedMachines('A');
  const row = rows.find((entry) => entry.instanceId === hosts.C.id);
  assert.ok(row, `C is registered on A: ${JSON.stringify(rows).slice(0, 400)}`);
  assert.equal(row.peerCredential, 'env', 'an unknown box is dialled with the env credential, not the pool secret');
  assert.equal(fs.existsSync(poolFile('C')), false, 'and C was never handed a pool');
  assert.equal(readPool('A').members.includes(hosts.C.id), false, 'C is not a member of A\'s pool');
});
