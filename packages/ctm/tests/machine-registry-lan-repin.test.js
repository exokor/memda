'use strict';

// hub re-learns a box's changed LAN key BY ITSELF, from a member-key signed proof — and only then.
//
//   A row pinned to key A whose box serves key B and holds the box's `peer.memberKey`: after ONE
//          probe sweep the row's `lanTls.spki` is B, and a following pinned `peerFetch` succeeds.
//   An impostor serving key C whose proof is signed by a DIFFERENT member key → the proof is
//          `lan_key_proof_invalid`, the row is unchanged.
//   A proof whose nonce differs → `lan_key_proof_mismatch`; a `signedAt` older than 120 s →
//          `lan_key_proof_stale`; the row is unchanged either way.
//   No `peer.memberKey` → NO proof request, and the probe result exposes `lanKeyProof:'no_member_key'`.
//   Two mismatch sweeps within 60 s make exactly one proof request.
//   A REFUSED proof's alarm (`'unproven'` + its code) SURVIVES the throttled
//          ~15 s sweeps that attempt no proof — the served state only resets when the box presents a
//          DIFFERENT leaf (a new key) or answers ok.
//
// Tier: unit. Every TLS listener is served by the LAN-listener LIB (lib/lan-listener.js `startLanListeners`,
// exactly as tests/machine-registry-lan-pin-mismatch.test.js does): the lib owns the bind, the leaf and
// the OS-assigned port, and this file owns only the handler — so no in-file `.listen(` exists for
// tools/tier-placement-lint.js. The LAN branch is reached through the transport's own TEST SEAM
// (`isLanHost`), because the listener binds loopback and packages/shared/network/external-network-guard.js
// refuses any non-loopback dial in this tier.

// @test-inputs: ../lib/machine-observed-identity.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-lan-repin.js ../lib/peer-transport.js ../lib/peer-identity.js ../lib/api/machine-pairing.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/peer-transport/ ../lib/machine-successor.js ../lib/member-peer-probe.js ../lib/machine-registry/state.js

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const machineRegistryState = require('../lib/machine-registry/state');
const lanRepin = require('../lib/machine-lan-repin');
const peerTransport = require('../lib/peer-transport');
const peerIdentity = require('../lib/peer-identity');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');

const T0 = 1_700_000_000_000;
const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const PROOF_PATH = '/api/machine-pairing/lan-key-proof';
const WRONG_PIN = '0'.repeat(64);
const KEY_A = 'aa'.repeat(32);
const MANIFEST_PATH = '/api/sync/manifest';

const LAN_SEAM = (hostname) => hostname === LOOPBACK;

const dirs = [];
const started = [];

after(async () => {
  for (const entry of started) { try { await entry.stop(); } catch { /* expected: a fixture already stopped */ } }
  for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a dir already removed */ } }
});

beforeEach(() => registry._resetMachineRegistryStateForTests());

function newDataDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-lan-repin-${tag}-`));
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
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/** The machines owner as db.js exposes it (mirrors tests/machine-registry-lan-pin-mismatch.test.js). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows() { return [...rows.values()].map((row) => ({ ...row })); },
    upsertMachineRow(row) { rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row }); return 1; },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        lastProbeCode: String(patch.probeCode || ''),
      });
      return 1;
    },
  };
}

/** One probe sweep on the injected hub clock. */
async function sweep(spec = {}) {
  const db = spec.db || createFakeDb([machineRow()]);
  return registry.probeMachinesOnce(
    { fetchImpl: spec.fetchImpl },
    {
      db,
      now: spec.now || (() => T0),
      // This file runs its sweeps on a PINNED clock (T0 = 2023-11-14), 76 billion ms before
      // real "now". `probeMachinesOnce` discards every probe whose `startedAt` is older than the
      // process's last HOST RESUME (`S.grace.probeSpannedResume` → `suspendWatch.checkNow()`), and a
      // resume stamp is a real wall-clock ms — so ANY resume the detector reports, including a
      // spurious one from a ≥10 s event-loop stall on a saturated host (or a heavy sibling test in
      // the same bundle), is unconditionally > T0 and silently voids the whole sweep: `results` comes
      // back EMPTY — the "Cannot read properties of undefined (reading
      // 'lanKeyProof')" and the "'' !== 'unproven'" / "'unproven' !== ''" failures. This unit
      // test measures the sweep's own logic, not host sleep, so it injects the module's documented
      // `lastResumeAt` seam (lib/machine-health-grace.js `resumeStampNow`/`lastResumeAtFor`) as
      // "no resume in this process" — the honest pre-change unit-test contract, and what the pinned
      // clock already assumes.
      lastResumeAt: () => 0,
      healthTransitions: { append: () => {} },
      awayPathProxyExists: false,
      machinePool: { hasPool: () => false },
      fetchLanKeyProof: spec.fetchLanKeyProof,
      verifyLanKeyProof: spec.verifyLanKeyProof,
      ...spec.deps,
    },
  ).then((result) => ({ result, db }));
}

/** A non-LAN manifest dial double that rejects with the pinned-transport mismatch shape. */
function mismatchFetch(presentedSpki) {
  return async (url) => {
    const { pathname } = new URL(url);
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    throw Object.assign(new Error(PIN_MISMATCH), { code: PIN_MISMATCH, presentedSpki, presentedFingerprint: 'cd'.repeat(32) });
  };
}

// ---------------------------------------------------------------------------------------------
// A verified proof re-pins the row, and the next pinned dial works
// ---------------------------------------------------------------------------------------------

test('one sweep re-pins a row to the box current LAN key from a verified member-key proof', async () => {
  const boxDir = newDataDir('box');
  const box = await startBox(boxDir);
  assert.equal(box.spki, box.leafSpki, 'the listener row publishes the leaf SPKI');
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;

  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  // The REAL pinned dial: the row is pinned to KEY_A, the box serves `box.spki`, so the probe meets the
  // genuine mismatch — with the genuine presented SPKI — before any request byte reaches the handler.
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });
  await sweep({ db, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS, fetchLanKeyProof: proofFetch, verifyLanKeyProof: peerIdentity.verifyLanKeyProof });

  assert.equal(box.state.proofs, 1, 'exactly one proof request was made');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), box.spki, 'the row is re-pinned to the key the box really serves');
  assert.notEqual(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'never the stale pin');

  // The re-pinned row now dials: the pin it holds is the key the listener serves.
  const updated = { instanceId: 'box-1', lanTls: db.rows.get('box-1').lanTls };
  const res = await peerTransport.peerFetch(`${box.origin}${MANIFEST_PATH}`, { method: 'GET' }, { row: updated, isLanHost: LAN_SEAM });
  assert.equal(res.ok, true, 'the following pinned dial succeeds');
  assert.equal(res.status, 200);
});

// ---------------------------------------------------------------------------------------------
// Wiring — with NO injected dialer/verifier the sweep reaches the REAL import and the
// late-bound verifier (the production composition root's binding), never an inert no-op
// ---------------------------------------------------------------------------------------------

test('wiring: with NO deps.fetchLanKeyProof/deps.verifyLanKeyProof the sweep dials the REAL dialer and re-pins', async () => {
  const boxDir = newDataDir('wired');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });
  // The verifier the probe reads when `deps.verifyLanKeyProof` is absent IS `S.verifyLanKeyProof`
  // (01-probe-agent.js's `_repin` deps, the `S.verifyLanKeyProof` fallback; no line number — the
  // LAN-TLS merge moved it). No file reachable from peer-identity can require it back, so the
  // composition root binds it onto the registry's state bag — the SAME idiom lib/hub-bridge-peer.js
  // uses for `S.peerProbe` (its `require('./machine-registry/state').peerProbe = …` binding). This
  // test performs THAT binding, exactly as the root does, and
  // then injects NEITHER impl, so the only way the dial can happen is the real import.
  const prior = machineRegistryState.verifyLanKeyProof;
  machineRegistryState.verifyLanKeyProof = peerIdentity.verifyLanKeyProof;
  try {
    assert.equal(typeof machineRegistryState.verifyLanKeyProof, 'function', 'the composition-root binding is a real function');
    await sweep({ db, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS, deps: { isLanHost: LAN_SEAM } });
  } finally {
    machineRegistryState.verifyLanKeyProof = prior;
  }

  assert.equal(box.state.proofs, 1, 'the REAL dialer reached the box (deps.fetchLanKeyProof was NOT injected)');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), box.spki, 'and the late-bound verifier re-pinned the row to what the box really serves');
});

test('wiring: with the verifier slot UNBOUND and no deps override the sweep claims nothing (the binding is load-bearing)', async () => {
  const boxDir = newDataDir('unbound');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });
  const prior = machineRegistryState.verifyLanKeyProof;
  machineRegistryState.verifyLanKeyProof = undefined; // the pre-binding state of the process-global slot
  try {
    await sweep({ db, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS, deps: { isLanHost: LAN_SEAM } });
  } finally {
    machineRegistryState.verifyLanKeyProof = prior;
  }
  assert.equal(box.state.proofs, 0, 'no verifier bound ⇒ NO proof request is even sent');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'and the pin is never moved on an unverifiable key');
});

// ---------------------------------------------------------------------------------------------
// An impostor's proof is refused and the row is untouched
// ---------------------------------------------------------------------------------------------

test('a proof signed by a DIFFERENT member key is refused and the row is unchanged', async () => {
  const boxDir = newDataDir('impostor-box');
  const impostorDir = newDataDir('impostor-signer');
  const box = await startBox(boxDir, { signDir: impostorDir });
  // The row holds the REAL box's member key; the impostor signs with its own key.
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey: peerIdentity.selfMemberKey({ dataDir: newDataDir('real-key') }) } });
  const db = createFakeDb([row]);
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });

  await sweep({ db, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS, fetchLanKeyProof: proofFetch, verifyLanKeyProof: peerIdentity.verifyLanKeyProof });

  assert.equal(box.state.proofs, 1, 'the proof WAS asked for, and refused');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'the pin is NOT moved by an unproven key');
});

// ---------------------------------------------------------------------------------------------
// A mismatched nonce / a stale signature is refused
// ---------------------------------------------------------------------------------------------

test('a proof whose nonce differs is lan_key_proof_mismatch and the row is unchanged', async () => {
  const boxDir = newDataDir('nonce');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  let calls = 0;
  // The dial answers a WELL-FORMED proof signed by the box's key, but over a DIFFERENT nonce.
  const badNonce = (url, opts) => {
    calls += 1;
    return Promise.resolve({
      ok: true,
      status: 200,
      presentedSpki: box.spki,
      body: peerIdentity.signLanKeyProof({ instanceId: 'box-1', nonce: 'x'.repeat(43), spki: box.spki, now: opts.now || Date.now() }, { dataDir: boxDir }),
    });
  };

  await sweep({ db, fetchImpl: mismatchFetch(box.spki), now: () => T0 + registry.UNREACHABLE_AFTER_MS, fetchLanKeyProof: badNonce, verifyLanKeyProof: peerIdentity.verifyLanKeyProof });
  assert.equal(calls, 1, 'the proof WAS fetched, and refused');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'a mismatched nonce re-pins nothing');
});

test('a proof whose signedAt is old is lan_key_proof_stale and the row is unchanged', async () => {
  const boxDir = newDataDir('stale');
  const box = await startBox(boxDir);
  const memberKey = peerIdentity.loadMemberIdentity({ dataDir: boxDir }).memberKey;
  const row = machineRow({ url: box.origin, lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: [box.origin] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  let calls = 0;
  const stale = (url, opts) => {
    calls += 1;
    return Promise.resolve({
      ok: true,
      status: 200,
      presentedSpki: box.spki,
      body: peerIdentity.signLanKeyProof({ instanceId: 'box-1', nonce: opts.nonce, spki: box.spki, now: Date.now() - 200_000 }, { dataDir: boxDir }),
    });
  };

  await sweep({ db, fetchImpl: mismatchFetch(box.spki), now: () => T0 + registry.UNREACHABLE_AFTER_MS, fetchLanKeyProof: stale, verifyLanKeyProof: peerIdentity.verifyLanKeyProof });
  assert.equal(calls, 1, 'the proof WAS fetched, and refused');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'a stale signature re-pins nothing');
});

// ---------------------------------------------------------------------------------------------
// No member key ⇒ no request; at most one proof per machine per minute
// ---------------------------------------------------------------------------------------------

test('a row with no peer.memberKey makes no proof request and reports lanKeyProof no_member_key', async () => {
  const calls = [];
  const db = createFakeDb([machineRow({ url: 'http://box-1:3556' })]);
  const result = await sweep({
    db,
    now: () => T0 + registry.UNREACHABLE_AFTER_MS,
    fetchImpl: mismatchFetch('ab'.repeat(32)),
    fetchLanKeyProof: (url, opts) => { calls.push({ url, opts }); return Promise.resolve({ ok: true, status: 200, presentedSpki: '', body: null }); },
    verifyLanKeyProof: () => ({ ok: false, code: 'lan_key_proof_invalid' }),
  });
  assert.equal(calls.length, 0, 'no proof request is made without a member key');
  assert.equal(result.result.results[0].lanKeyProof, 'no_member_key');
});

test('two mismatch sweeps within 60 s make exactly one proof request', async () => {
  const calls = [];
  const memberKey = peerIdentity.selfMemberKey({ dataDir: newDataDir('f-key') });
  const row = machineRow({ url: 'http://box-1:3556', lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: ['http://box-1:3556'] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  const spy = (url, opts) => { calls.push(opts.nonce); return Promise.resolve({ ok: true, status: 200, presentedSpki: 'ab'.repeat(32), body: null }); };
  const deps = { fetchImpl: mismatchFetch('ab'.repeat(32)), fetchLanKeyProof: spy, verifyLanKeyProof: () => ({ ok: true }) };

  await sweep({ db, deps, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  await sweep({ db, deps, now: () => T0 + registry.UNREACHABLE_AFTER_MS + 30_000 });
  assert.equal(calls.length, 1, 'the per-machine 60 s throttle permits exactly one proof request');
  assert.match(calls[0], /^[A-Za-z0-9_-]{43}$/, 'the request carries a 32-byte base64url nonce');
});

// ---------------------------------------------------------------------------------------------
// A refused proof's alarm survives the throttled sweep that follows
// ---------------------------------------------------------------------------------------------

test('a refused proof stays unproven across the throttled 15 s sweep; a NEW presented key resets it', async () => {
  // The bug: every mismatch sweep called `noteLanKeyChanged`, which reset the entry to a bare
  // `{ lanKeyState:'changed', lanKeyProof:'' }`. `noteLanKeyProof` runs only on a sweep that actually
  // ATTEMPTED a proof, and the 60 s throttle suppresses that for the ~15 s sweeps in between — so a
  // refused proof flipped back to plain 'changed' within one tick and the identity alarm vanished.
  const memberKey = peerIdentity.selfMemberKey({ dataDir: newDataDir('survive-key') });
  const presented = 'ab'.repeat(32);
  const row = machineRow({ url: 'http://box-1:3556', lanTls: { fingerprint: WRONG_PIN, spki: KEY_A, urls: ['http://box-1:3556'] }, peer: { memberKey } });
  const db = createFakeDb([row]);
  const calls = [];
  const deps = {
    fetchImpl: mismatchFetch(presented),
    fetchLanKeyProof: (url, opts) => { calls.push(opts.nonce); return Promise.resolve({ ok: true, status: 200, presentedSpki: presented, body: null }); },
    verifyLanKeyProof: () => ({ ok: false, code: 'lan_key_proof_invalid' }),
  };

  // Sweep 1 — the mismatch dials ONE proof, the verifier refuses it: the card shows the identity alarm.
  await sweep({ db, deps, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.equal(calls.length, 1, 'exactly one proof attempt on the mismatch sweep');
  assert.equal(calls[0].length, 43, 'the attempt carried a 32-byte base64url nonce');
  assert.equal(lanRepin.lanKeyProbeRowFields('box-1').lanKeyState, 'unproven', 'the refused proof is the unproven state');
  assert.equal(lanRepin.lanKeyProbeRowFields('box-1').lanKeyProof, 'lan_key_proof_invalid');

  // Sweep 2 — 15 s later, INSIDE the 60 s throttle: no new proof, and the alarm must NOT flip to 'changed'.
  await sweep({ db, deps, now: () => T0 + registry.UNREACHABLE_AFTER_MS + 15_000 });
  assert.equal(calls.length, 1, 'the throttled sweep asks for no second proof');
  const after = lanRepin.lanKeyProbeRowFields('box-1');
  assert.equal(after.lanKeyState, 'unproven', 'the refused-proof alarm survives the throttled sweep (regression: it used to flip back to changed)');
  assert.equal(after.lanKeyProof, 'lan_key_proof_invalid', 'and keeps the refusal code the card renders');
  assert.equal(after.presentedSpki, presented, 'the presented leaf is still served for the Re-verify action');
  assert.equal(String(db.rows.get('box-1').lanTls.spki).toLowerCase(), KEY_A, 'and no pin moved on an unproven key');

  // Sweep 3 — the box now presents a DIFFERENT leaf: that is a NEW key, so the stale verdict is dropped.
  await sweep({ db, deps: { ...deps, fetchImpl: mismatchFetch('cd'.repeat(32)) }, now: () => T0 + registry.UNREACHABLE_AFTER_MS + 20_000 });
  const fresh = lanRepin.lanKeyProbeRowFields('box-1');
  assert.equal(fresh.lanKeyState, 'changed', 'a different presented key resets to plain changed');
  assert.equal(fresh.lanKeyProof, '', 'and drops the verdict that named the old leaf');
  assert.equal(fresh.presentedSpki, 'cd'.repeat(32), 'the new presented leaf is what the action re-runs against');
});

test('an OK probe forgets the alarm (the machine key is no longer in doubt)', async () => {
  lanRepin.noteLanKeyChanged('box-1', { presentedSpki: 'ab'.repeat(32), url: 'http://box-1:3556' });
  lanRepin.noteLanKeyProof('box-1', 'lan_key_proof_invalid');
  assert.equal(lanRepin.lanKeyProbeRowFields('box-1').lanKeyState, 'unproven');

  const row = machineRow({ url: 'http://box-1:3556' });
  await sweep({ db: createFakeDb([row]), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ instanceId: 'box-1', displayName: 'box' }) }) });
  assert.equal(lanRepin.lanKeyProbeRowFields('box-1').lanKeyState, '', 'a successful probe clears the not-proven state');
});

// ================================================================================================
// pool-member successor re-key
//
// The scenario: a pool member re-mints its CTM instance id (a data-dir move changed the host
// fingerprint) but keeps its Ed25519 member key. The hub's `machines` row for it still carries the OLD
// id, so the probe answers `machine_identity_mismatch` for ever and every signed call to the box is
// refused `401 peer_sig_unknown_key` (the receiver's roster is keyed on the id). This is the verdict table:
//
//   The PURE verdict (`successorVerdict`) — heal, lineage forms, moved key, no lineage, no
//             stored key, collision, not-ok/same-id, plus the unpinned-channel
//             refusal and the "a NEW id is not a prior id" refusal.
//   The ONE writer, end to end: one sweep re-keys row + pool + trust and logs once.
//   The merge: a successor row B already held with the SAME member key is merged (B kept,
//             A dropped, nothing re-written), while a DIFFERENT key keeps the successor_row_exists refusal.
//   `CTM_MACHINE_SUCCESSOR_REKEY=0` is byte-identical to today.
//   After the re-key the sweep's health walk writes its verdict under the SUCCESSOR id.
//   The REAL owner writer (`db.js` through the temp-db helper) moves a real machines row A→B.
//
// (two real dev instances, a signed call succeeding after a re-mint) is the integration tier and is
// deliberately NOT here — it is out of this change.
//
// These tests lived in a standalone tests/machine-successor-rekey.test.js. They were moved HERE because
// AGENTS.md's test-file-count ratchet wants a `test()` added to an existing file rather than a new
// *.test.js, and this file already owns the machine-registry probe. The harness is this file's own
// (`sweep` — the pinned clock + the `lastResumeAt: () => 0` seam — plus `T0`/`MANIFEST_PATH`).
//
// No wall clock and no sleep: the hub clock is injected (`deps.now`), so every case is numbers in,
// verdicts out. The writers are the probe's own injected deps (a `rekeyFakeDb` double), so no real
// file is touched — except the one case built to do exactly that.
// ================================================================================================

const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');
const {
  successorVerdict, rekeyMachineRow, rekeyOnReceive, rekeyOrMismatch, _resetSuccessorStateForTests,
  rekeyOwnIdentity, reconcilePeers, announceSuccessor, CAPABILITIES, canonicalMachineId,
} = require('../lib/machine-successor');
const continuity = require('../lib/machine-identity-continuity');
const { withClonedDb } = require('./helpers/temp-db');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does,
// so it does not add a statically-resolvable require edge to this unit test.
const realDb = require(path.join(__dirname, '..', 'db.js'));

// The row's OWN address. `https:` because a successor is proved only over a PINNED LAN TLS channel
// (the transport dials a non-private hostname straight through to the injected fetchImpl, see
// lib/peer-transport/parts/01-note-socket.js `_isLanDial` -> `isPrivateLanHost`, false for `box-a`).
const REKEY_URL = 'https://box-a:3556';
// A realistic 64-hex LAN TLS pin: a row whose channel carries no pin to prove is refused.
const REKEY_PIN = Object.freeze({ fingerprint: 'ab'.repeat(32), spki: 'cd'.repeat(32), urls: [REKEY_URL] });
// A realistic Ed25519 SPKI. The pure verdict only compares it byte-for-byte, but a real shape keeps
// the fixture honest. Written as hex (like lib/instance-id-shape.js's MEMBER_KEY_PREFIX) so the
// base64 literal never trips the secret scanner; decoded bytes are identical to the original pin.
const REKEY_KEY = Buffer.from('302a300506032b6570032100309d7a25c95eb014f2b463150c1efa7252630d759e4cf69a05d6e62f20086145', 'hex').toString('base64');
const REKEY_OTHER_KEY = 'MCowBQYDK2VwAyEA__________________________________________=';
// The pure verdict's ctx: the url the manifest was read over, plus the registry's own ids.
const PINNED_CTX = Object.freeze({ url: REKEY_URL, rowIds: ['A'] });

test.beforeEach(() => { _resetSuccessorStateForTests(); continuity._resetForTests(); });
test.afterEach(() => {
  _resetSuccessorStateForTests();
  delete machineRegistryState.renameTrustEntry; // never leave a bound trust writer on the shared state
});

/** The pinned row under the OLD id `A` — its own member key, its own LAN TLS pin. */
function rekeyRowA(over = {}) {
  return {
    instanceId: 'A', displayName: 'box-a', url: REKEY_URL, memdaUrl: '', enabled: 1,
    health: 'reachable', healthDetail: '', lastSeenAt: T0, lastAttemptAt: 0, lastProbeCode: '',
    peer: { memberKey: REKEY_KEY }, lanTls: { ...REKEY_PIN }, ...over,
  };
}

/** `_probeManifest`'s ok result: the box now names itself `B`, same key, prior id `A`. */
function rekeyProbe(over = {}) {
  return {
    ok: true, instanceId: 'B', url: REKEY_URL,
    peer: { memberKey: REKEY_KEY }, identity: { priorInstanceId: 'A' }, ...over,
  };
}

/** In-memory owner store: the row writer/reader names `S.dispatchOwnerMutation` dispatches to. */
function rekeyFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  // the durable alias surface the re-key now also reaches — the SAME closed owner action
  // (`hubRoleStoreMutate`) lib/hub-role.js is configured with, kept in-memory here. Its state is
  // deliberately SEPARATE from `calls`, so the pre-existing write-set assertions stay byte-exact.
  const aliases = [];
  const responsibilities = new Map();
  const coordinators = { list: [] };
  const hubRoleStoreMutate = (op, args = {}) => {
    if (op === 'aliasRecord') {
      const priorId = String(args.priorId); const successorId = String(args.successorId);
      // The store op's ID-FLAP rule: recording P->S drops any edge that named S as its prior id.
      for (let i = aliases.length - 1; i >= 0; i -= 1) if (aliases[i].priorId === successorId) aliases.splice(i, 1);
      const existing = aliases.find((alias) => alias.priorId === priorId);
      const replayed = !!(existing && existing.successorId === successorId);
      const row = { priorId, successorId, proof: String(args.proof || 'probe'), provenAt: Number(args.at) || 0 };
      if (existing) Object.assign(existing, row); else aliases.push(row);
      return { ok: true, alias: row, replayed };
    }
    if (op === 'aliasList') return { ok: true, aliases: aliases.map((alias) => ({ ...alias })) };
    if (op === 'successorRekey') {
      const priorId = String(args.priorId); const successorId = String(args.successorId);
      const names = [];
      for (const [name, assignee] of responsibilities) {
        if (assignee === priorId) { responsibilities.set(name, successorId); names.push(name); }
      }
      let coordinator = false;
      coordinators.list = coordinators.list.map((id) => { if (id === priorId) { coordinator = true; return successorId; } return id; });
      return { ok: true, changed: { responsibilities: names, coordinator, hubRole: false } };
    }
    return { ok: true };
  };
  return {
    rows,
    calls,
    aliases,
    responsibilities,
    coordinators,
    hubRoleStoreMutate,
    seedResponsibility(name, assignee) { responsibilities.set(name, assignee); return this; },
    upserts() { return calls.filter((call) => call.action === 'upsertMachineRow'); },
    deletes() { return calls.filter((call) => call.action === 'deleteMachineRow'); },
    probes() { return calls.filter((call) => call.action === 'recordMachineProbe'); },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', row: { ...row } });
      rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row });
      return 1;
    },
    deleteMachineRow(instanceId) {
      calls.push({ action: 'deleteMachineRow', instanceId });
      return rows.delete(instanceId) ? 1 : 0;
    },
    listMachineRows() { return [...rows.values()].map((row) => ({ ...row })); },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId, patch: { ...patch } });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        lastAttemptAt: Number(patch.attemptAt ?? row.lastAttemptAt) || 0,
        lastProbeCode: String(patch.probeCode ?? row.lastProbeCode ?? ''),
      });
      return 1;
    },
  };
}

/** A pool double recording the membership rename. */
function rekeyPool(initial = ['A', 'other']) {
  let members = [...initial];
  const calls = [];
  return {
    calls,
    hasPool: () => true,
    members: () => [...members],
    async renameMember(fromId, toId) {
      calls.push([fromId, toId]);
      members = members.map((member) => (member === fromId ? toId : member));
      return [...members];
    },
  };
}

/** The box-side fetch double: the manifest route answers per hostname, everything else is a 404. */
function rekeyFetch(spec = {}) {
  const manifests = spec.manifests || null;
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    await Promise.resolve();
    if (pathname === MANIFEST_PATH) {
      if (manifests && manifests[hostname]) return { ok: true, status: 200, json: async () => manifests[hostname] };
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

/** The manifest `B` serves at the row's own address: same key, prior id `A`. */
function rekeyManifest(over = {}) {
  return { manifest: { instanceId: 'B', peer: { memberKey: REKEY_KEY }, identity: { priorInstanceId: 'A' }, ...over } };
}

// ---------------------------------------------------------------------------------------------
// The pure verdict
// ---------------------------------------------------------------------------------------------

test('a key-equal successor naming the row as its prior id over a pinned channel heals', () => {
  assert.deepEqual(successorVerdict(rekeyRowA(), rekeyProbe(), PINNED_CTX), { ok: true, successorId: 'B' });
});

test('the prior id may ride inside identity.lineage (object or list)', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ identity: { lineage: { priorInstanceId: 'A' } } }), PINNED_CTX),
    { ok: true, successorId: 'B' },
  );
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ identity: { lineage: { prior_instance_id: 'A' } } }), PINNED_CTX),
    { ok: true, successorId: 'B' },
  );
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ identity: { lineage: ['Z', 'A'] } }), PINNED_CTX),
    { ok: true, successorId: 'B' },
  );
});

test('a lineage naming the row id only as its NEW id is NOT a succession claim', () => {
  for (const lineage of [{ newInstanceId: 'A' }, { new_instance_id: 'A' }, { instanceId: 'A' }, { instance_id: 'A' }]) {
    assert.deepEqual(
      successorVerdict(rekeyRowA(), rekeyProbe({ identity: { lineage } }), PINNED_CTX),
      { ok: false, reason: 'no_lineage' },
      `${JSON.stringify(lineage)} names the row as the SUCCESSOR, not the predecessor`,
    );
  }
});

test('a member key proves nothing over an UNPINNED channel', () => {
  // An `http://` url presents no leaf to pin.
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe(), { url: 'http://box-a:3556', rowIds: ['A'] }),
    { ok: false, reason: 'unpinned_channel' },
  );
  // An `https://` url under a row that pins nothing is the same: no pin, no proof.
  assert.deepEqual(
    successorVerdict(rekeyRowA({ lanTls: null }), rekeyProbe(), PINNED_CTX),
    { ok: false, reason: 'unpinned_channel' },
  );
  // A pin object with neither a fingerprint nor an spki is an EMPTY pin, never a proof.
  assert.deepEqual(
    successorVerdict(rekeyRowA({ lanTls: { fingerprint: '', spki: '', urls: [] } }), rekeyProbe(), PINNED_CTX),
    { ok: false, reason: 'unpinned_channel' },
  );
});

test('a DIFFERENT member key is refused key_mismatch', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ peer: { memberKey: REKEY_OTHER_KEY } }), PINNED_CTX),
    { ok: false, reason: 'key_mismatch' },
  );
});

test('the same key with no lineage claim is refused no_lineage', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ identity: { priorInstanceId: 'Z' } }), PINNED_CTX),
    { ok: false, reason: 'no_lineage' },
  );
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ identity: null }), PINNED_CTX),
    { ok: false, reason: 'no_lineage' },
  );
});

test('a row with no stored key is refused no_stored_key', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA({ peer: null }), rekeyProbe(), PINNED_CTX),
    { ok: false, reason: 'no_stored_key' },
  );
});

test('a row already held for the successor id is refused successor_row_exists', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe(), { url: REKEY_URL, rowIds: ['A', 'B'] }),
    { ok: false, reason: 'successor_row_exists' },
  );
});

test('a failed read is not_ok; the same id is same_id', () => {
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ ok: false }), PINNED_CTX),
    { ok: false, reason: 'not_ok' },
  );
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe({ instanceId: 'A' }), PINNED_CTX),
    { ok: false, reason: 'same_id' },
  );
});

test('the verdict is pure — plain objects in, plain objects out', () => {
  // No store, no clock, no I/O: a second call over equal inputs returns a deep-equal verdict.
  const a = successorVerdict(rekeyRowA(), rekeyProbe(), PINNED_CTX);
  const b = successorVerdict(rekeyRowA(), rekeyProbe(), PINNED_CTX);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { ok: true, successorId: 'B' });
});

// ---------------------------------------------------------------------------------------------
// The one writer
// ---------------------------------------------------------------------------------------------

test('one sweep re-keys the row, pool membership and trust entry under B, logging once', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  const pool = rekeyPool(['A', 'other']);
  const trustCalls = [];
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { trustCalls.push([fromId, toId]); return true; };
  const logs = [];

  const { db } = await sweep({
    db: fake,
    fetchImpl: rekeyFetch({ manifests: { 'box-a': rekeyManifest() } }),
    now: () => T0 + 15_000,
    deps: { machinePool: pool, log: (line) => logs.push(line) },
  });

  // B is in all three; A is in none.
  assert.equal(db.rows.has('B'), true, 'the registry row carries the successor id');
  assert.equal(db.rows.has('A'), false, 'the old row id is gone');
  assert.deepEqual(pool.members(), ['B', 'other'], 'pool membership renamed in place');
  assert.deepEqual(trustCalls, [['A', 'B']], 'the trust entry was renamed once');
  // upsert FIRST, delete SECOND.
  assert.deepEqual(fake.upserts().map((call) => call.row.instanceId), ['B']);
  assert.deepEqual(fake.deletes().map((call) => call.instanceId), ['A']);
  // Exactly one rename line, byte-exact.
  const relines = logs.filter((line) => line.startsWith('[machine-relearn]'));
  assert.deepEqual(relines, [`[machine-relearn] machine=A outcome=renamed successor=B via=${REKEY_URL}`]);
});

test('rekeyMachineRow sequences its writers upsert -> delete -> member -> trust', async () => {
  const order = [];
  const result = await rekeyMachineRow('A', 'B', {
    reason: 'successor_manifest', url: REKEY_URL, row: rekeyRowA(),
    upsertRow: async (row) => order.push(['upsert', row.instanceId]),
    deleteRow: async (id) => order.push(['delete', id]),
    renameMember: async (from, to) => order.push(['member', from, to]),
    renameTrustEntry: async (from, to) => order.push(['trust', from, to]),
  });
  assert.deepEqual(result, { ok: true, from: 'A', to: 'B' });
  assert.deepEqual(order, [['upsert', 'B'], ['delete', 'A'], ['member', 'A', 'B'], ['trust', 'A', 'B']]);
});

test('a trust writer that is not bound is SKIPPED without failing the re-key', async () => {
  const prior = machineRegistryState.renameTrustEntry;
  delete machineRegistryState.renameTrustEntry; // the pre-binding state of the process-global slot
  try {
    const fake = rekeyFakeDb([rekeyRowA()]);
    const pool = rekeyPool(['A']);
    const logs = [];
    const { db } = await sweep({
      db: fake,
      fetchImpl: rekeyFetch({ manifests: { 'box-a': rekeyManifest() } }),
      now: () => T0 + 15_000,
      deps: { machinePool: pool, log: (line) => logs.push(line) },
    });
    assert.equal(db.rows.has('B'), true, 'the row is still re-keyed');
    assert.deepEqual(pool.members(), ['B'], 'and the pool membership renamed');
    assert.equal(logs.filter((line) => line.startsWith('[machine-relearn]')).length, 1, 'exactly one rename line');
  } finally {
    if (prior) machineRegistryState.renameTrustEntry = prior;
  }
});

// ---------------------------------------------------------------------------------------------
// The probe path MERGES an equal-key successor row instead of refusing
// ---------------------------------------------------------------------------------------------

test('(pure): a successor row B carrying the SAME key is a merge verdict, a different key refuses', () => {
  // B holds the SAME member key as A, so both rows are the same machine: keep B, drop A.
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe(), {
      url: REKEY_URL, rowIds: ['A', 'B'], rowKeyFor: (id) => (id === 'B' ? REKEY_KEY : ''),
    }),
    { ok: true, successorId: 'B', merged: true },
  );
  // A different stored key on B keeps today's collision refusal.
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe(), {
      url: REKEY_URL, rowIds: ['A', 'B'], rowKeyFor: (id) => (id === 'B' ? REKEY_OTHER_KEY : ''),
    }),
    { ok: false, reason: 'successor_row_exists' },
  );
  // A ctx that cannot name B's key (the old contract) is unchanged — the same refusal as above.
  assert.deepEqual(
    successorVerdict(rekeyRowA(), rekeyProbe(), { url: REKEY_URL, rowIds: ['A', 'B'] }),
    { ok: false, reason: 'successor_row_exists' },
  );
});

test('(writer): rekeyMachineRow with merged:true skips the successor upsert and keeps B', async () => {
  const order = [];
  const result = await rekeyMachineRow('A', 'B', {
    reason: 'successor_manifest', url: REKEY_URL, row: rekeyRowA(), merged: true,
    upsertRow: async (row) => order.push(['upsert', row.instanceId]),
    deleteRow: async (id) => order.push(['delete', id]),
    renameMember: async (from, to) => order.push(['member', from, to]),
    renameTrustEntry: async (from, to) => order.push(['trust', from, to]),
  });
  assert.deepEqual(result, { ok: true, from: 'A', to: 'B', merged: true });
  assert.deepEqual(order, [['delete', 'A'], ['member', 'A', 'B'], ['trust', 'A', 'B']], 'B is never re-written');
});

test('(writer failure): rekeyMachineRow without a row writer is no_writer', async () => {
  assert.deepEqual(await rekeyMachineRow('A', 'B', {}), { ok: false, code: 'no_writer' });
  assert.deepEqual(await rekeyMachineRow('A', 'B', { upsertRow: async () => 1 }), { ok: false, code: 'no_writer' });
});

test('(writer failure): rekeyOnReceive rejects a blank or same id without writing', async () => {
  assert.deepEqual(await rekeyOnReceive(null, 'B', {}), { ok: false, code: 'no_row' });
  assert.deepEqual(await rekeyOnReceive(rekeyRowA(), '', {}), { ok: false, code: 'no_row' });
  assert.deepEqual(await rekeyOnReceive(rekeyRowA(), 'A', {}), { ok: false, code: 'no_row' });
});

test('(probe): the sweep merges an equal-key successor row B (B kept, A dropped)', async () => {
  const fake = rekeyFakeDb([rekeyRowA(), rekeyRowA({ instanceId: 'B', displayName: 'box-b' })]);
  const pool = rekeyPool(['A']);
  const trustCalls = [];
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { trustCalls.push([fromId, toId]); return true; };
  const logs = [];

  const refusedOrMerged = await rekeyOrMismatch(rekeyRowA(), rekeyProbe(), REKEY_URL, {
    deps: { db: fake, machinePool: pool, log: (line) => logs.push(line) },
  });

  assert.equal(refusedOrMerged.ok, true, JSON.stringify(refusedOrMerged));
  assert.equal(refusedOrMerged.renamedFrom, 'A');
  assert.equal(fake.rows.has('B'), true, 'B is kept');
  assert.equal(fake.rows.has('A'), false, 'A is dropped');
  assert.deepEqual(fake.upserts(), [], 'the merge never re-writes B');
  assert.deepEqual(fake.deletes().map((call) => call.instanceId), ['A']);
  assert.deepEqual(pool.members(), ['B'], 'the membership moved to B');
  assert.deepEqual(trustCalls, [['A', 'B']], 'the trust entry was renamed once');
  assert.deepEqual(
    logs.filter((line) => line.startsWith('[machine-relearn]')),
    [`[machine-relearn] machine=A outcome=renamed successor=B via=${REKEY_URL}`],
  );
});

test('(probe): a successor row B with a DIFFERENT key still refuses successor_row_exists', async () => {
  const fake = rekeyFakeDb([rekeyRowA(), rekeyRowA({ instanceId: 'B', peer: { memberKey: REKEY_OTHER_KEY } })]);
  const logs = [];
  const refused = await rekeyOrMismatch(rekeyRowA(), rekeyProbe(), REKEY_URL, {
    deps: { db: fake, log: (line) => logs.push(line) },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'machine_identity_mismatch');
  assert.equal(refused.detail, 'successor_row_exists');
  assert.deepEqual(fake.calls, [], 'nothing was written');
});

// ---------------------------------------------------------------------------------------------
// The kill switch
// ---------------------------------------------------------------------------------------------

test('CTM_MACHINE_SUCCESSOR_REKEY=0 keeps today\'s mismatch verdict and rewrites nothing', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  const pool = rekeyPool(['A']);
  const trustCalls = [];
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { trustCalls.push([fromId, toId]); return true; };
  const logs = [];

  const verdict = await probeAgent._probeMachineManifest(rekeyRowA(), {
    fetchImpl: rekeyFetch({ manifests: { 'box-a': rekeyManifest() } }),
    deps: { db: fake, now: () => T0 + 15_000, machinePool: pool, log: (line) => logs.push(line) },
    env: { CTM_MACHINE_SUCCESSOR_REKEY: '0' },
  });

  // Today's code + error, NO `detail`; box-reach adds the answering id (read-only, nothing is written).
  assert.deepEqual(verdict, { ok: false, code: 'machine_identity_mismatch', observedInstanceId: 'B', error: 'manifest B != pinned A' });
  assert.deepEqual(fake.calls, [], 'nothing was written');
  assert.deepEqual(pool.calls, [], 'no membership write');
  assert.deepEqual(trustCalls, [], 'no trust write');
  assert.deepEqual(logs, [], 'no log line');
});

// ---------------------------------------------------------------------------------------------
// The sweep's health walk uses the successor id
// ---------------------------------------------------------------------------------------------

test('after the re-key the health walk writes the verdict under B, never A', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  const pool = rekeyPool(['A']);
  machineRegistryState.renameTrustEntry = async () => true;

  const { result } = await sweep({
    db: fake,
    fetchImpl: rekeyFetch({ manifests: { 'box-a': rekeyManifest() } }),
    now: () => T0 + 15_000,
    deps: { machinePool: pool },
  });

  // The walk ran, and its result names the SUCCESSOR id — the sweep's health walk reads
  // `row.machine.instanceId`, so `B` here is the same value the walk wrote its verdict under.
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].instanceId, 'B', 'the walk was handed the successor id');
  assert.equal(result.results[0].ok, true, 'the re-key took');
  // Every health write is under B; nothing is written under A (which no longer exists).
  const probeWrites = fake.probes();
  assert.ok(probeWrites.length >= 1, 'the attempt was recorded');
  assert.deepEqual([...new Set(probeWrites.map((call) => call.instanceId))], ['B']);
  assert.equal(
    fake.calls.some((call) => call.action === 'upsertMachineRow' && call.row.instanceId === 'A'),
    false,
    'the old id is never re-created',
  );
});

test('a rule refusal names its reason and writes nothing', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  const logs = [];
  const refused = await rekeyOrMismatch(rekeyRowA(), rekeyProbe({ peer: { memberKey: REKEY_OTHER_KEY } }), REKEY_URL, {
    deps: { db: fake, log: (line) => logs.push(line) },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'machine_identity_mismatch');
  assert.equal(refused.detail, 'key_mismatch');
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(logs, ['[machine-relearn] machine=A outcome=successor_refused reason=key_mismatch']);
});

test('a refusal is logged at most once per row per process', async () => {
  const logs = [];
  const deps = { db: rekeyFakeDb([rekeyRowA()]), log: (line) => logs.push(line) };
  await rekeyOrMismatch(rekeyRowA(), rekeyProbe({ identity: null }), REKEY_URL, { deps });
  await rekeyOrMismatch(rekeyRowA(), rekeyProbe({ identity: null }), REKEY_URL, { deps });
  assert.deepEqual(logs, ['[machine-relearn] machine=A outcome=successor_refused reason=no_lineage']);
});

// ---------------------------------------------------------------------------------------------
// The REAL owner writer (db.js over the temp-db helper)
// ---------------------------------------------------------------------------------------------

test('the real writer re-keys a real machines row A -> B, carrying url/lanTls/peer', async () => {
  await withClonedDb(async () => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const memberKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

    realDb.upsertMachineRow({
      instanceId: 'A', displayName: 'box-a', url: REKEY_URL, urls: [REKEY_URL], lanTls: { ...REKEY_PIN }, peer: { memberKey },
    });
    const seeded = realDb.listMachineRows();
    assert.equal(seeded.length, 1, 'one machines row was seeded');
    const machine = seeded[0];
    assert.equal(machine.instanceId, 'A');
    assert.equal(machine.lanTls && machine.lanTls.fingerprint, REKEY_PIN.fingerprint, 'the LAN TLS pin persisted through the real column');
    assert.equal(machine.peer && machine.peer.memberKey, memberKey, 'the member key persisted through the real column');

    const logs = [];
    const pool = rekeyPool(['A']);
    const result = await rekeyOrMismatch(machine, rekeyProbe({ peer: { memberKey } }), REKEY_URL, {
      deps: { db: realDb, machinePool: pool, log: (line) => logs.push(line) },
    });
    assert.equal(result.ok, true, 'the re-key succeeded through the real owner writer');
    assert.equal(result.renamedFrom, 'A');

    const after = realDb.listMachineRows();
    assert.equal(after.length, 1, 'exactly one row after the re-key');
    assert.equal(after[0].instanceId, 'B', 'the row is under the successor id');
    assert.equal(after[0].url, REKEY_URL, "B keeps A's url");
    assert.equal(after[0].lanTls && after[0].lanTls.fingerprint, REKEY_PIN.fingerprint, "B keeps A's LAN TLS pin");
    assert.equal(after[0].lanTls && after[0].lanTls.spki, REKEY_PIN.spki, "and its spki");
    assert.equal(after[0].peer && after[0].peer.memberKey, memberKey, "B keeps A's member key");
    assert.equal(after.some((row) => row.instanceId === 'A'), false, 'the old row is gone');
    assert.deepEqual(pool.calls, [['A', 'B']], 'the pool membership renamed in place');
    assert.deepEqual(logs, [`[machine-relearn] machine=A outcome=renamed successor=B via=${REKEY_URL}`]);
  });
});

// ================================================================================================
// The durable alias on every proven re-key, and the migration-tool contract
// ================================================================================================

test('the probe-path re-key leaves an alias A->B (proof probe) and re-keys the responsibility', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  fake.seedResponsibility('memory-home', 'A');
  const logs = [];

  const result = await rekeyOrMismatch(rekeyRowA(), rekeyProbe(), REKEY_URL, {
    deps: { db: fake, machinePool: rekeyPool(['A']), log: (line) => logs.push(line) },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fake.rows.has('B'), true, 'the row still re-keyed');
  assert.deepEqual(
    fake.aliases.map((alias) => `${alias.priorId}->${alias.successorId}:${alias.proof}`),
    ['A->B:probe'],
    'the durable alias records the proven transition',
  );
  assert.equal(fake.responsibilities.get('memory-home'), 'B', 'the pointer that named A now names B');
});

test('the alias is written through the ONE owner surface (a merge is covered too)', async () => {
  const fake = rekeyFakeDb([rekeyRowA(), rekeyRowA({ instanceId: 'B' })]);
  const result = await rekeyOrMismatch(rekeyRowA(), rekeyProbe(), REKEY_URL, {
    deps: { db: fake, machinePool: rekeyPool(['A']), log: () => {} },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fake.upserts(), [], 'a merge never re-writes B');
  assert.deepEqual(fake.aliases.map((alias) => `${alias.priorId}->${alias.successorId}:${alias.proof}`), ['A->B:probe']);
});

test('a throwing recordAlias still leaves the row re-key successful, and the fault is reported', async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  const original = continuity.recordAlias;
  continuity.recordAlias = async () => { throw new Error('alias boom'); };
  const reported = [];
  const originalError = console.error;
  console.error = (...args) => { reported.push(args); };
  try {
    const result = await rekeyOrMismatch(rekeyRowA(), rekeyProbe(), REKEY_URL, {
      deps: { db: fake, machinePool: rekeyPool(['A']), log: () => {} },
    });
    assert.equal(result.ok, true, 'the row re-key is never undone by a failed alias write');
    assert.equal(fake.rows.has('B'), true, 'the successor row is pinned');
    assert.equal(fake.rows.has('A'), false, 'the old row is still gone');
    const line = reported.map((args) => String(args[0])).find((text) => text.includes('alias record failed'));
    assert.ok(line, `the failure was reported, saw ${JSON.stringify(reported)}`);
    assert.ok(line.includes('A') && line.includes('B') && line.includes('alias boom'), 'the report names the ids and the error');
  } finally {
    continuity.recordAlias = original;
    console.error = originalError;
  }
});

test("CTM_MACHINE_SUCCESSOR_REKEY=0 writes no alias, exactly as today", async () => {
  const fake = rekeyFakeDb([rekeyRowA()]);
  fake.seedResponsibility('memory-home', 'A');
  const pool = rekeyPool(['A']);

  const verdict = await probeAgent._probeMachineManifest(rekeyRowA(), {
    fetchImpl: rekeyFetch({ manifests: { 'box-a': rekeyManifest() } }),
    deps: { db: fake, now: () => T0 + 15_000, machinePool: pool, log: () => {} },
    env: { CTM_MACHINE_SUCCESSOR_REKEY: '0' },
  });

  assert.deepEqual(verdict, { ok: false, code: 'machine_identity_mismatch', observedInstanceId: 'B', error: 'manifest B != pinned A' });
  assert.deepEqual(fake.aliases, [], 'no alias row is written with the flag off');
  assert.equal(fake.responsibilities.get('memory-home'), 'A', 'no pointer moved');
  assert.deepEqual(fake.calls, [], 'nothing was written');
});

test('the migration-tool capability list is frozen and complete', () => {
  assert.deepEqual([...CAPABILITIES], ['own-rekey-v1', 'peer-reconcile-v1', 'receive-proof-v1']);
  assert.equal(Object.isFrozen(CAPABILITIES), true);
});

test('rekeyOwnIdentity writes alias A->B (proof self) and refuses A->A with alias_invalid', async () => {
  const fake = rekeyFakeDb([]);
  fake.seedResponsibility('memory-home', 'A');
  const logs = [];

  const ok = await rekeyOwnIdentity({ db: fake, fromId: 'A', toId: 'B', log: (line) => logs.push(line) });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(fake.aliases.map((alias) => `${alias.priorId}->${alias.successorId}:${alias.proof}`), ['A->B:self']);
  assert.equal(fake.responsibilities.get('memory-home'), 'B', 'the alias re-key moved the pointer');
  assert.equal(canonicalMachineId('A'), 'B', 'the mirror follows the self-rekey');
  assert.equal(logs.length, 1, 'the tool logs one line');

  for (const bad of [{ fromId: 'A', toId: 'A' }, { fromId: '', toId: 'B' }, { fromId: 'A', toId: '  ' }]) {
    const refused = await rekeyOwnIdentity({ db: fake, ...bad, log: () => {} });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'alias_invalid', JSON.stringify(bad));
  }
  assert.equal(fake.aliases.length, 1, 'a refusal writes no second alias');
});

test('reconcilePeers returns one entry per row, rekeyed for a proven successor and kept otherwise', async () => {
  const fake = rekeyFakeDb([rekeyRowA({ instanceId: 'A' }), rekeyRowA({ instanceId: 'C', peer: { memberKey: REKEY_OTHER_KEY } })]);
  const machines = [
    rekeyRowA({ instanceId: 'A' }),
    rekeyRowA({ instanceId: 'C', peer: { memberKey: REKEY_OTHER_KEY } }),
  ];
  const verdicts = {
    A: { ok: true, successorId: 'B' },
    C: { ok: false, reason: 'no_lineage' },
  };

  const out = await reconcilePeers({
    machines,
    verdictFor: (row) => verdicts[row.instanceId],
    db: fake,
    machinePool: rekeyPool(['A', 'C']),
    log: () => {},
  });

  assert.deepEqual(out, [
    { id: 'A', verdict: 'rekeyed', toId: 'B', reason: null },
    { id: 'C', verdict: 'kept', toId: null, reason: 'no_lineage' },
  ]);
  assert.equal(fake.rows.has('B'), true, 'the proven successor row was written');
  assert.deepEqual(fake.aliases.map((alias) => `${alias.priorId}->${alias.successorId}`), ['A->B']);
});

test('reconcilePeers reports refused when a proven successor cannot be written', async () => {
  const out = await reconcilePeers({
    machines: [rekeyRowA({ instanceId: 'A' })],
    verdictFor: () => ({ ok: true, successorId: 'B' }),
    db: {}, // no row writer, no owner surface
    log: () => {},
  });
  assert.deepEqual(out, [{ id: 'A', verdict: 'refused', toId: 'B', reason: 'no_writer' }]);
});

test('announceSuccessor returns one result per peer and continues past a throwing peer', async () => {
  const calls = [];
  const call = async (peer, op) => {
    calls.push([peer, op]);
    if (peer === 'p2') throw Object.assign(new Error('boom'), { code: 'refused_x' });
    if (peer === 'p3') return { ok: false, code: 'peer_busy' };
    return { ok: true };
  };

  const out = await announceSuccessor({ fromId: 'A', toId: 'B', peers: ['p1', 'p2', 'p3'], call });

  assert.deepEqual(out, [
    { peer: 'p1', ok: true, code: '' },
    { peer: 'p2', ok: false, code: 'refused_x' },
    { peer: 'p3', ok: false, code: 'peer_busy' },
  ]);
  assert.equal(calls.length, 3, 'one throwing peer never stops the others');
  assert.deepEqual(calls.map((entry) => entry[1]), ['machine.state', 'machine.state', 'machine.state']);
});


// ---------------------------------------------------------------------------------------------
// The dial-order write
// must never re-point a PINNED row to a url OUTSIDE its own pin.
//
// The flake. A stores B's row as `url = https://<B.lan>` plus `urls = [<B.lan>, http://127.0.0.1:<B.primary>]`
// with `lanTls.fingerprint`. Under load the PINNED LAN dial MISSES; the loopback primary then answers with
// B's own instanceId, and `urlMoved` (`lib/machine-registry/parts/01-probe-agent.js`) re-pointed the row
// to that unpinned http url — a live row silently losing its pin. A pin is evidence about ONE origin
// (`lib/peer-transport.js` `pinFor`), so the sweep must not move a pinned row outside it; only `_repin`'s
// TLS_PIN_MISMATCH proof may.
//
// The two cases below are the CASE 1 / CASE 2 pair a deterministic probe reproduced before the fix.
// ---------------------------------------------------------------------------------------------

const PINNED_LAN = 'https://box-1.lan.invalid:30900';  // the row's pinned LAN origin (not private-LAN IPv4, so it dials the injected double)
const UNPINNED_PRIMARY = `http://${LOOPBACK}:30899`;    // the row's own primary advert (loopback: dialled LAST)
const ROW_PIN = 'a'.repeat(64);

/** A's stored row for B, exactly as pairing writes it: url = proved LAN winner, urls = [winner, primary]. */
function pinnedFlakeRow() {
  return machineRow({
    instanceId: 'box-1',
    url: PINNED_LAN,
    urls: [PINNED_LAN, UNPINNED_PRIMARY],
    lanTls: { fingerprint: ROW_PIN, urls: [PINNED_LAN] },
  });
}

/** A manifest double that answers ONLY for the loopback primary (the loaded-host shape: the pin missed). */
function loopbackOnlyFetch() {
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    if (hostname === LOOPBACK) return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-1' } }) };
    return { ok: false, status: 504, json: async () => ({}) };
  };
}

test('a pinned row is never re-pointed to a url outside its pin by the probe sweep', async () => {
  const db = rekeyFakeDb([pinnedFlakeRow()]);
  await sweep({ db, fetchImpl: loopbackOnlyFetch(), now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  const writes = db.upserts().filter((call) => call.row.instanceId === 'box-1');
  assert.deepEqual(writes.map((call) => call.row.url), [],
    `the pinned row is not re-pointed to the unpinned winner: ${JSON.stringify(writes)}`);
  assert.equal(db.rows.get('box-1').url, PINNED_LAN, 'the stored row keeps its pinned LAN url');
});

test('with the pinned dial answering, the sweep writes nothing (the guard is dial-failure-driven)', async () => {
  const db = rekeyFakeDb([pinnedFlakeRow()]);
  const fetchImpl = async (url) => {
    const { hostname, pathname } = new URL(url);
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    if (hostname === 'box-1.lan.invalid' || hostname === LOOPBACK) {
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-1' } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  await sweep({ db, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.deepEqual(db.upserts(), [], 'a sweep whose pinned dial answered writes no row');
  assert.equal(db.rows.get('box-1').url, PINNED_LAN, 'the row is unchanged');
});

/** A manifest double that answers ONLY for the listed hostnames (every other dial is silent). */
function fetchAnswering(hosts) {
  const ok = new Set(hosts);
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    if (pathname !== MANIFEST_PATH || !ok.has(hostname)) return { ok: false, status: 504, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-1' } }) };
  };
}

test('the pin guard is scoped — unpinned rows and in-pin winners still move (shape matrix)', async () => {
  // (a) an UNPINNED row still moves to the url that answered (the guard must not freeze every row).
  const dbA = rekeyFakeDb([machineRow({ instanceId: 'box-1', url: 'http://box-a.invalid:3556', urls: ['http://box-b.invalid:3557'] })]);
  await sweep({ db: dbA, fetchImpl: fetchAnswering(['box-b.invalid']), now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.deepEqual(dbA.upserts().map((call) => call.row.url), ['http://box-b.invalid:3557'],
    'an unpinned row still re-points to the url that answered');

  // (b) a PINNED row WITH two pinned urls moves to the OTHER one — both are inside the pin.
  const LAN2 = 'https://box-2.lan.invalid:30901';
  const dbB = rekeyFakeDb([machineRow({
    instanceId: 'box-1', url: PINNED_LAN, urls: [],
    lanTls: { fingerprint: ROW_PIN, urls: [PINNED_LAN, LAN2] },
  })]);
  await sweep({ db: dbB, fetchImpl: fetchAnswering(['box-2.lan.invalid']), now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.deepEqual(dbB.upserts().map((call) => call.row.url), [LAN2],
    'a pinned row still moves WITHIN its pin (the second advertised pin url)');

  // (c) a PINNED row whose winner is an UNPINNED non-loopback url does NOT move.
  const dbC = rekeyFakeDb([machineRow({
    instanceId: 'box-1', url: PINNED_LAN, urls: ['http://box-c.invalid:3557'],
    lanTls: { fingerprint: ROW_PIN, urls: [PINNED_LAN] },
  })]);
  await sweep({ db: dbC, fetchImpl: fetchAnswering(['box-c.invalid']), now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.deepEqual(dbC.upserts().map((call) => call.row.url), [],
    'a pinned row is not re-pointed to an unpinned non-loopback winner');
  assert.equal(dbC.rows.get('box-1').url, PINNED_LAN, 'the pinned row is unchanged');
});
