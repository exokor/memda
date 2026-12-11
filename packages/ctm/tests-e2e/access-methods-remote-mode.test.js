'use strict';

// The question:
// does a coordinator box (C) set and READ another pool box's (M) access MODE over the ?machine= proxy?
//
// This file boots its OWN two real CTM instances on scheduler-leased ports (tests/helpers/
// server-fixture.js), pairs them with the REAL pairing route, pins the population assignment, and then
// drives the EXACT set/read/apply/rollback sequence — nothing here calls an internal apply function directly.
//
//   C  the coordinator / normal box (the operator's own box; the pool primary)
//   M  the member box that is switched to outbound-only (away mode)
//
// Measured here: `POST /api/machine-self?machine=<M>` really writes M's `machine_self.outbound_only`
// row through the peer leg, and `GET /api/access-methods?machine=<M>` reads M's descriptor back from C.
// Measured here: after M restarts with the fact in force, M's descriptor reads `mode.applied:"away"`,
// `mode.pending:false`, and a `pool_links` row carrying at least one link.
//
// Hermetic: temp data dirs under os.tmpdir(), leased ports, a per-child preload that reports
// only loopback interfaces (so no box binds this host's real private IPv4), and every child stopped in
// `after`. Ports 3456/3457 are never touched. This file MEASURES; it changes no production behaviour.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { poolIdOf } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const C_TAG = 'coordinator';
const M_TAG = 'member';
const AUTHORITY_ID = 'e2e-fleet';

// The two chatty sync kinds are irrelevant here (the same opt-out the other two-instance fixtures use).
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

// Loopback-ONLY interfaces in the child: lib/lan-listener.js `listLanAddresses()` finds no private LAN
// IPv4, so no box opens a listener on this host's real addresses (hermetic on any host; the same stub
// tests-integration/machine-pool-pairing.test.js uses).
const LOOPBACK_ONLY_PRELOAD_NAME = 'loopback-only.cjs';
const LOOPBACK_ONLY_PRELOAD_SOURCE = `'use strict';
const os = require('node:os');
const realNetworkInterfaces = os.networkInterfaces;
os.networkInterfaces = function networkInterfacesLoopbackOnly() {
  const table = realNetworkInterfaces.call(os) || {};
  const out = {};
  for (const [name, entries] of Object.entries(table)) {
    const kept = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.internal === true);
    if (kept.length) out[name] = kept;
  }
  return out;
};
`;

let tmpRoot = '';
let preloadPath = '';
let c = null;
let m = null;
let cDir = '';
let mDir = '';
let cHome = '';
let mHome = '';
let mPort = 0;
let mEnvFn = null;
let cId = '';
let mId = '';

/** One HTTP request over a fresh connection; JSON body parsed when possible. */
function api(server, method, pathname, body, extraHeaders = null) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { ...(extraHeaders || {}) };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON error body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', (error) => reject(new Error(`${method} ${pathname} on ${server.url}: ${error.code || '?'}: ${error.message}`
      + `\nserver log tail:\n${server.getLog ? server.getLog().slice(-2000) : ''}`, { cause: error })));
    req.end(payload === null ? undefined : payload);
  });
}

async function readInstanceId(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, `the manifest names the minted instance id: ${res.text.slice(0, 300)}`);
  return id;
}

/** The child env for one host: no env peer token (pairing mints the only secret), a dialable public origin. */
function hostEnv(tag, home) {
  return (port, url) => ({
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: home,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${preloadPath}`.trim(),
    ...KIND_OPTOUT,
  });
}

function readPool(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'machine-pool.json'), 'utf8'));
}

/** The owner-pinned population assignment, written through the real owner route (as the pairing fixture does). */
function configurePopulation(server, dir, coordinatorIds, revision = 1) {
  return api(server, 'PUT', '/api/population-assignment', {
    expectedRevision: 0,
    assignment: { poolId: poolIdOf(readPool(dir).token), authorityId: AUTHORITY_ID, revision, coordinatorIds },
  });
}

async function startMember() {
  m = await startServer({ dataDir: mDir, port: mPort, env: mEnvFn, readyTimeoutMs: HANG_GUARD_MS });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-remote-mode-'));
  preloadPath = path.join(tmpRoot, LOOPBACK_ONLY_PRELOAD_NAME);
  fs.writeFileSync(preloadPath, LOOPBACK_ONLY_PRELOAD_SOURCE);

  cDir = path.join(tmpRoot, 'coordinator');
  mDir = path.join(tmpRoot, 'member');
  cHome = path.join(cDir, 'home');
  mHome = path.join(mDir, 'home');
  for (const dir of [cDir, mDir, cHome, mHome]) fs.mkdirSync(dir, { recursive: true });

  c = await startServer({ dataDir: cDir, env: hostEnv(C_TAG, cHome), readyTimeoutMs: HANG_GUARD_MS });
  mEnvFn = hostEnv(M_TAG, mHome);
  m = await startServer({ dataDir: mDir, env: mEnvFn, readyTimeoutMs: HANG_GUARD_MS });
  mPort = m.port;

  cId = await readInstanceId(c);
  mId = await readInstanceId(m);
  assert.notEqual(cId, mId, 'two distinct instances');

  // The member shows a code; the coordinator redeems it (the "Add machine" direction). The member
  // is the one that joins the pool — it stores membership MINUS itself ([C]).
  const offer = await api(m, 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `offer on the member: ${offer.status} ${offer.text.slice(0, 300)}`);
  const paired = await api(c, 'POST', '/api/machines/pair', { code: offer.json.code, url: m.url });
  assert.equal(paired.status, 201, `the coordinator pairs the member: ${paired.status} ${paired.text.slice(0, 400)}`);
  assert.equal(paired.json.machine.instanceId, mId, 'C pinned M by its probed manifest identity');

  // The owner pins the coordinator. M's dial to C is then the pool uplink that becomes M's only way in
  // once it is outbound-only.
  const cPop = await configurePopulation(c, cDir, [cId]);
  assert.equal(cPop.status, 200, `population on C: ${cPop.status} ${cPop.text.slice(0, 300)}`);
  const mPop = await configurePopulation(m, mDir, [cId]);
  assert.equal(mPop.status, 200, `population on M: ${mPop.status} ${mPop.text.slice(0, 300)}`);
});

after(async () => {
  for (const srv of [m, c]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped by the restart case */ }
  }
  m = null;
  c = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('access methods — set and read a member box mode from the coordinator', () => {
  test('C lists M, and the pre-mode descriptor is the LAN shape', async () => {
    const listed = await api(c, 'GET', '/api/machines');
    assert.equal(listed.status, 200, `GET /api/machines on C: ${listed.status} ${listed.text.slice(0, 300)}`);
    const rows = Array.isArray(listed.json.machines) ? listed.json.machines : [];
    assert.ok(rows.some((row) => row.instanceId === mId), `C must list M: ${JSON.stringify(rows).slice(0, 400)}`);

    const descriptor = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
    assert.equal(descriptor.status, 200, `GET /api/access-methods?machine=M: ${descriptor.status} ${descriptor.text.slice(0, 400)}`);
    assert.equal(descriptor.json.instanceId, mId, 'the descriptor is M\'s, read from C');
    assert.equal(descriptor.json.mode.stored, 'lan', 'M starts in the stored LAN mode');
    assert.equal(descriptor.json.mode.applied, 'lan', 'M starts in the applied LAN mode');
    assert.equal(descriptor.json.mode.pending, false);
  });

  test('preview writes nothing; the remote machine-self set flips the stored mode; the read shows pending', async () => {
    const before = await api(c, 'GET', `/api/machine-self?machine=${encodeURIComponent(mId)}`);
    assert.equal(before.status, 200, `GET /api/machine-self?machine=M: ${before.status} ${before.text.slice(0, 300)}`);
    const beforeSelf = JSON.stringify(before.json.self);
    const beforeChanges = (await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`)).json.changes.length;

    // The preview must write nothing on M.
    const preview = await api(c, 'POST', `/api/access-methods/preview?machine=${encodeURIComponent(mId)}`, { mode: 'away' });
    assert.equal(preview.status, 200, `preview: ${preview.status} ${preview.text.slice(0, 400)}`);
    assert.equal(preview.json.ok, true);
    assert.ok(preview.json.closes.includes('lan_listener'), `the preview closes the LAN listener: ${JSON.stringify(preview.json.closes)}`);

    const afterPreviewSelf = await api(c, 'GET', `/api/machine-self?machine=${encodeURIComponent(mId)}`);
    assert.equal(JSON.stringify(afterPreviewSelf.json.self), beforeSelf, 'the preview wrote nothing to machine_self');
    const afterPreview = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
    assert.equal(afterPreview.json.changes.length, beforeChanges, 'the preview appended no ledger row');

    // The remote set, over the proxy, for the member box.
    const set = await api(c, 'POST', `/api/machine-self?machine=${encodeURIComponent(mId)}`, { outboundOnly: true });
    assert.equal(set.status, 200, `POST /api/machine-self?machine=M: ${set.status} ${set.text.slice(0, 400)}`);
    assert.equal(set.json.self.outboundOnly, true, 'M\'s stored outbound-only fact is now on');

    // Read back from C — stored away, applied still lan, pending true.
    const descriptor = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
    assert.equal(descriptor.status, 200, `read-back: ${descriptor.status} ${descriptor.text.slice(0, 400)}`);
    assert.equal(descriptor.json.outboundOnly, true, 'the descriptor reads the fact in force');
    assert.equal(descriptor.json.mode.stored, 'away', 'stored mode is away');
    assert.equal(descriptor.json.mode.applied, 'lan', 'the running process is still the LAN shape');
    assert.equal(descriptor.json.mode.pending, true, 'a restart is pending');
  });

  test('after M restarts, the read shows applied away, pending false, and >= 1 pool link', async () => {
    await m.stop();
    await startMember();

    // The boot fact (applied=away) and the uplink's link row settle at different moments: `applied`
    // is written by the boot ladder, while the uplink arms only after the machine-pool read settles
    // (server/init/13.js). So wait for BOTH — the honest settled state.
    const descriptor = await waitFor(async () => {
      const res = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
      if (res.status !== 200 || !res.json.mode || res.json.mode.applied !== 'away') return null;
      const row = (res.json.methods || []).find((m) => m.id === 'pool_links');
      const links = (row && row.detail && Array.isArray(row.detail.links)) ? row.detail.links : [];
      return links.length >= 1 ? res.json : null;
    }, { timeoutMs: HANG_GUARD_MS, what: 'M\'s descriptor to read applied=away with a pool link after its restart' });

    assert.equal(descriptor.mode.stored, 'away');
    assert.equal(descriptor.mode.applied, 'away', 'the restart bound M outbound-only');
    assert.equal(descriptor.mode.pending, false, 'nothing is pending after the restart');

    const poolLinks = descriptor.methods.find((row) => row.id === 'pool_links');
    assert.ok(poolLinks, 'the descriptor carries a pool_links row');
    assert.equal(poolLinks.state, 'on', 'a link makes the row read on');
    const links = poolLinks.detail.links;
    assert.ok(links.length >= 1, `pool_links carries at least one link: ${JSON.stringify(poolLinks.detail)}`);
    assert.ok(links.some((link) => link.peerId === cId), `M dials its coordinator C: ${JSON.stringify(links)}`);
  });

  test('rollback: the rollback names the change it undoes, and a restart returns M to lan', async () => {
    // The "(or set outboundOnly false)" reset: return the STORED mode to lan, so the next
    // change is a real off->on transition the ledger can record.
    const reset = await api(c, 'POST', `/api/machine-self?machine=${encodeURIComponent(mId)}`, { outboundOnly: false });
    assert.equal(reset.status, 200, `reset stored mode: ${reset.status} ${reset.text.slice(0, 300)}`);

    // The ledger-recording write is the access-methods apply (machine-self above is the
    // alternative; it writes only the fact, never a ledger row).
    const applied = await api(c, 'POST', `/api/access-methods/apply?machine=${encodeURIComponent(mId)}`, { mode: 'away' });
    assert.equal(applied.status, 200, `apply away: ${applied.status} ${applied.text.slice(0, 400)}`);
    assert.equal(applied.json.ok, true);
    assert.equal(applied.json.changeIds.length, 1, `the apply recorded one change: ${JSON.stringify(applied.json)}`);
    const changeId = applied.json.changeIds[0];

    const rolled = await api(c, 'POST', `/api/access-methods/rollback?machine=${encodeURIComponent(mId)}`, { changeId });
    assert.equal(rolled.status, 200, `rollback: ${rolled.status} ${rolled.text.slice(0, 400)}`);
    assert.equal(rolled.json.ok, true);

    const afterRollback = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
    const undoRow = afterRollback.json.changes.find((row) => row.reverts === changeId);
    assert.ok(undoRow, `the ledger names the change it undoes: ${JSON.stringify(afterRollback.json.changes)}`);
    assert.equal(undoRow.method, 'outbound_only', 'the undo row names the method it restored');
    assert.equal(afterRollback.json.mode.stored, 'lan', 'the stored mode is back to lan');

    await m.stop();
    await startMember();

    const descriptor = await waitFor(async () => {
      const res = await api(c, 'GET', `/api/access-methods?machine=${encodeURIComponent(mId)}`);
      return res.status === 200 && res.json.mode && res.json.mode.applied === 'lan' ? res.json : null;
    }, { timeoutMs: HANG_GUARD_MS, what: 'M\'s descriptor to read applied=lan after the rollback restart' });

    assert.equal(descriptor.mode.applied, 'lan', 'the restart returned M to the LAN shape');
    assert.equal(descriptor.mode.pending, false);
  });
});
