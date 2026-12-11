'use strict';

// The owner "Re-verify" action — `POST /api/machines/:id/lan-repin` — replaces the operator sqlite3 pin
// write. It re-runs the pin check on demand for a row whose pinned LAN dial last met a DIFFERENT leaf
// and reports the proof verdict. OWNER-ONLY: the auth row is the SAME `admin + step-up remote` tuple as
// `POST /api/machines/:id/remove`, so a pool bearer / machine principal (peer-control scope) is refused
// — there is no "trust anyway" path.
//
//   - a row in mismatch state with a valid box proof → 200 { ok:true, spki } and the row's stored
//     `lanTls.spki` equals the box's SPKI.
//   - the route IGNORES the sweep's 60 s throttle (a sweep attempt 5 s earlier does not block it).
//   - an invalid proof → 409 with the code and the row unchanged.
//   - no mismatch state → 409 `lan_key_not_changed`; unknown id → 404.
//   - a machine/pool-bearer principal → refused with the SAME status/​code the remove route gives.
//   - the served row carries `lanKeyState` / `presentedSpki` / `lanKeyProof` for the card to read.
//
// Tier: unit. Every TLS listener is served by lib/lan-listener.js (`startLanListeners`,
// exactly as tests/machine-registry-lan-repin.test.js does), so no in-file `.listen(` exists for
// tools/tier-placement-lint.js. The LAN branch is reached through the transport's own TEST SEAM
// (`isLanHost`), because the listener binds loopback and packages/shared/network/external-network-guard.js
// refuses any non-loopback dial in this tier.

// @test-inputs: ../lib/machine-lan-repin.js ../lib/machine-observed-identity.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/api/machines.js ../lib/api/machines/parts/01-self-hub.js ../lib/api/machines/parts/02-handle-machine.js ../lib/api/machines/init/01.js ../lib/auth-rules.js ../lib/auth-rules/init/02.js ../lib/peer-transport.js ../lib/peer-identity.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/security/auth-matrix.json ../lib/peer-transport/

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const machinesApi = require('../lib/api/machines');
const registry = require('../lib/machine-registry');
const machineRegistryState = require('../lib/machine-registry/state');
const lanRepin = require('../lib/machine-lan-repin');
const peerIdentity = require('../lib/peer-identity');
const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');
const { authorize, getHttpAuthRule, PEER_CONTROL_SCOPE } = require('../lib/auth-rules');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const PROOF_PATH = '/api/machine-pairing/lan-key-proof';
const WRONG_PIN = '0'.repeat(64);
const KEY_A = 'aa'.repeat(32);
const NOW = 1_700_000_000_000;

const LAN_SEAM = (hostname) => hostname === LOOPBACK;

const dirs = [];
const started = [];

after(async () => {
  for (const entry of started) { try { await entry.stop(); } catch { /* expected: a fixture already stopped */ } }
  for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a dir already removed */ } }
});

beforeEach(() => registry._resetMachineRegistryStateForTests());

function newDataDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-lan-repin-route-${tag}-`));
  fs.chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/** sha256 of the served leaf's DER SubjectPublicKeyInfo, computed HERE from the PEM lan-tls.js wrote. */
function spkiSha256(certPem) {
  const der = new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * A REAL LAN listener over `boxDir` whose handler answers the proof route with the REAL
 * `signLanKeyProof` for `signDir`'s member identity (the box's own key, or an impostor's), and `{}`
 * 200 for every other path. Records how many proof requests reached it.
 */
async function startBox(boxDir, { instanceId = 'box-1', signDir = boxDir } = {}) {
  const state = { proofs: 0, spki: '' };
  const handle = await lanListener.startLanListeners({
    dataDir: boxDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => {
      const { pathname } = new URL(req.url, 'https://x');
      if (pathname === PROOF_PATH && req.method === 'POST') {
        state.proofs += 1;
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          let proof = null;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            proof = peerIdentity.signLanKeyProof({ instanceId, nonce: body.nonce, spki: state.spki }, { dataDir: signDir });
          } catch {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(proof));
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  started.push({ stop: () => handle.stop() });
  const row = handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  state.spki = row.spki;
  const certPem = fs.readFileSync(lanTls.lanTlsPaths(boxDir).certPath, 'utf8');
  return { origin: `https://${LOOPBACK}:${row.port}`, spki: row.spki, leafSpki: spkiSha256(certPem), state };
}

/** The real proof dialer, with this file's loopback LAN test seam. */
const proofFetch = (url, opts) => peerTransport.fetchLanKeyProof(url, { ...opts, isLanHost: LAN_SEAM });

// --- fakes ---------------------------------------------------------------------------------------

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: NOW, ...overrides,
  };
}

/** The machines owner as db.js exposes it (mirrors tests/machine-registry-lan-repin.test.js). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows() { return [...rows.values()].map((row) => ({ ...row })); },
    upsertMachineRow(row) { rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row }); return 1; },
  };
}

/** Configure the machines API cluster with a fake db and the loopback LAN proof seams. */
function configure(db, lanProof = { fetchLanKeyProof: proofFetch, verifyLanKeyProof: peerIdentity.verifyLanKeyProof, isLanHost: LAN_SEAM }) {
  machinesApi.configure({
    db,
    registry,
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    ready: Promise.resolve(),
    lanProof,
  });
}

const RE_URL = new URL('https://hub.test/api/machines/box-1/lan-repin');

// ---------------------------------------------------------------------------------------------
// A verified proof re-pins the row on demand
// ---------------------------------------------------------------------------------------------

test('a valid box proof re-pins the row and answers 200 { ok:true, spki }', async () => {
  const boxDir = newDataDir('ok');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  // The sweep last saw the mismatch: the state names the presented SPKI + the LAN url.
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: box.spki, url: box.origin });
  configure(db);

  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, RE_URL, ['box-1']);

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { ok: true, spki: box.spki });
  assert.equal(box.state.proofs, 1, 'the route dialled the box for exactly one proof');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), box.spki, "the row's stored spki equals the box's SPKI");
  assert.equal(lanRepin.lanKeyProbeStateFor('box-1').lanKeyState, 'repinned', 'the served state reflects the verified proof');
});

// ---------------------------------------------------------------------------------------------
// The owner act ignores the 60 s sweep throttle
// ---------------------------------------------------------------------------------------------

test('the route ignores the sweep 60 s throttle (force), while the throttle itself stays live', async () => {
  const boxDir = newDataDir('throttle');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: box.spki, url: box.origin });

  // A SWEEP attempt this instant (its dial suppressed) stamps the per-machine 60 s window.
  const sweepDeps = {
    db, dispatchOwnerMutation: machineRegistryState.dispatchOwnerMutation, noteRegistryChanged() {},
    verifyLanKeyProof: peerIdentity.verifyLanKeyProof,
    fetchLanKeyProof: () => Promise.reject(new Error('sweep-dial-suppressed')),
  };
  const stamped = await lanRepin.repinLanKeyByProof(row, { url: box.origin, presentedSpki: box.spki, persistedUrl: row.url, now: Date.now() }, sweepDeps);
  assert.equal(stamped, 'lan_key_proof_failed', 'the sweep attempt is stamped');
  // A SECOND non-forced attempt in the same window is throttled to '' — proving the stamp is live.
  assert.equal(
    await lanRepin.repinLanKeyByProof(row, { url: box.origin, presentedSpki: box.spki, persistedUrl: row.url, now: Date.now() }, sweepDeps),
    '', 'the 60 s throttle still holds a plain sweep attempt');
  assert.equal(box.state.proofs, 0, 'the suppressed sweep dials never reached the box');

  // The OWNER act passes force:true and re-pins even inside that window.
  configure(db);
  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, RE_URL, ['box-1']);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(box.state.proofs, 1, 'the owner act dialled through the still-open throttle window');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), box.spki);
});

// ---------------------------------------------------------------------------------------------
// An invalid proof is refused and the row is unchanged
// ---------------------------------------------------------------------------------------------

test('a proof signed by a DIFFERENT member key is refused with the code and the row unchanged', async () => {
  const boxDir = newDataDir('impostor-box');
  const impostorDir = newDataDir('impostor-signer');
  const box = await startBox(boxDir, { signDir: impostorDir });
  // The row holds the REAL box's member key; the impostor signs with its own.
  const memberKey = peerIdentity.selfMemberKey({ dataDir: newDataDir('real-key') });
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: box.spki, url: box.origin });
  configure(db);

  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, RE_URL, ['box-1']);

  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'lan_key_proof_invalid', 'the verifier refusal code is passed through');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'an unproven key never moves the pin');
  assert.equal(lanRepin.lanKeyProbeStateFor('box-1').lanKeyState, 'unproven', 'the card reads the failed-proof state');
  assert.equal(lanRepin.lanKeyProbeStateFor('box-1').lanKeyProof, 'lan_key_proof_invalid');
});

test('a row with no member key is refused lan_key_proof_no_member_key', async () => {
  const boxDir = newDataDir('no-key');
  const box = await startBox(boxDir);
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] } });
  const db = createFakeDb([row]);
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: box.spki, url: box.origin });
  configure(db);

  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, RE_URL, ['box-1']);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'lan_key_proof_no_member_key');
  assert.equal(box.state.proofs, 0, 'no member key ⇒ no proof request is even sent');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A);
});

// ---------------------------------------------------------------------------------------------
// No mismatch state → 409; unknown id → 404
// ---------------------------------------------------------------------------------------------

test('a row with no mismatch state is refused lan_key_not_changed', async () => {
  const db = createFakeDb([machineRow({ url: 'http://box-1:3556' })]);
  configure(db);
  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, RE_URL, ['box-1']);
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { ok: false, code: 'lan_key_not_changed' });
});

test('an unknown instance id is 404', async () => {
  const db = createFakeDb([machineRow({ url: 'http://box-1:3556' })]);
  configure(db);
  const res = {};
  await machinesApi.handleMachineLanRepin({ method: 'POST', headers: {} }, res, new URL('https://hub.test/api/machines/nope/lan-repin'), ['nope']);
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { ok: false, code: 'machine_not_found' });
});

// ---------------------------------------------------------------------------------------------
// OWNER-ONLY: a machine/pool bearer is refused exactly as the remove route refuses it
// ---------------------------------------------------------------------------------------------

test('a pool bearer / machine principal is refused the SAME status the remove route gives it', () => {
  const repinRule = getHttpAuthRule('POST', '/api/machines/box-1/lan-repin');
  const removeRule = getHttpAuthRule('POST', '/api/machines/box-1/remove');
  assert.ok(repinRule, 'the lan-repin route has an auth rule');
  // The tuple is copied verbatim from the remove row (owner-only, phone-reachable, no peer flag).
  assert.equal(repinRule.scope, 'admin');
  assert.equal(repinRule.mutation, true);
  assert.equal(repinRule.stepUp, 'remote');
  assert.notEqual(repinRule.peerControl, true, 'the peer-control flag is deliberately absent');
  assert.notEqual(repinRule.loopbackOnly, true);
  assert.equal(repinRule.path.source, '^\\/api\\/machines\\/[^/]+\\/(?:remove|lan-repin)$'); // one row, the remove tuple

  // A machine principal holds ONLY the peer-control scope (unmintable elsewhere) — it reaches exactly
  // the rules that declare `peerControl`, so both routes refuse it.
  const machinePrincipal = { authenticated: true, isLoopback: false, scopes: new Set([PEER_CONTROL_SCOPE]), stepUpFresh: false };
  const repinVerdict = authorize(machinePrincipal, repinRule, { enforceStepUp: true });
  const removeVerdict = authorize(machinePrincipal, removeRule, { enforceStepUp: true });
  assert.equal(repinVerdict.ok, false, 'the pool bearer is refused on lan-repin');
  assert.equal(repinVerdict.status, removeVerdict.status, 'the SAME HTTP status the remove route gives it');
  assert.equal(repinVerdict.code, removeVerdict.code, 'and the same refusal code');
  assert.equal(repinVerdict.status, 403);
  assert.equal(repinVerdict.code, 'insufficient_scope');

  // A remote admin holding `admin` is admitted with no passkey ceremony — exactly like the remove row
  // (step-up retired; freshness no longer changes the answer).
  const adminRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'admin']), stepUpFresh: false };
  assert.equal(authorize(adminRemote, repinRule, { enforceStepUp: true }).ok, true);
  assert.equal(
    authorize({ ...adminRemote, stepUpFresh: true }, repinRule, { enforceStepUp: true }).ok, true,
    'a human admin passes with or without a fresh step-up');
});

// ---------------------------------------------------------------------------------------------
// The served row carries the three fields the card reads
// ---------------------------------------------------------------------------------------------

test('/api/machines carries lanKeyState / presentedSpki / lanKeyProof on the not-proven row', async () => {
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: KEY_A, url: 'https://192.0.2.5:3556' });
  lanRepin.noteLanKeyProof('box-1', 'lan_key_proof_invalid');
  const okRow = machineRow({ instanceId: 'box-2', displayName: 'box two' });
  const badRow = machineRow({ instanceId: 'box-1', displayName: 'box one' });
  machinesApi.configure({
    db: { listMachineRows: () => [] },
    registry: {
      listMachines: () => ({ machines: [
        { ...badRow, lanKeyState: 'unproven', presentedSpki: KEY_A, lanKeyProof: 'lan_key_proof_invalid' },
        { ...okRow, lanKeyState: '', presentedSpki: '', lanKeyProof: '' },
      ], hubNetworkSuspect: false }),
    },
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    ready: Promise.resolve(),
  });
  const res = {};
  await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
  const notProven = res.body.machines.find((row) => row.instanceId === 'box-1');
  assert.equal(notProven.lanKeyState, 'unproven');
  assert.equal(notProven.presentedSpki, KEY_A);
  assert.equal(notProven.lanKeyProof, 'lan_key_proof_invalid');
  const ok = res.body.machines.find((row) => row.instanceId === 'box-2');
  assert.equal(ok.lanKeyState, '', 'a machine whose key is not in doubt reads the empty state');
  assert.equal(ok.presentedSpki, '');
});
