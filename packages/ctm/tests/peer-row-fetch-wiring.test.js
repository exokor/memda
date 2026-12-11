'use strict';

// @test-inputs: ../lib/peer-row-fetch.js ../lib/peer-transport.js ../lib/peer-identity.js ../lib/peer-sign.js ../lib/auth-rules.js ../lib/remote-session-forward.js ../lib/fleet-fsevents-watch.js ../lib/machine-host-history.js ../lib/remote-machine-proxy.js ../lib/api/machines/parts/02-handle-machine.js ../lib/api/machine-pool.js ../lib/api/machines/parts/01-self-hub.js ../lib/population-data-transport.js ../lib/population-history-transport.js ../lib/population-readthrough.js ../lib/population-directory.js ../lib/memory-sync.js ../lib/memory-sync-verify.js ../lib/memory-join.js ../lib/pool-uplink-boot.js ../server/init/01.js ../lib/api/sessions/init/01.js ../server/parts/47-refresh-session.js ../lib/api/machine-pool/ ../lib/peer-transport/

// The WIRING proof that
// every remaining machine-row dial falls back to the process row-pinned fetch (lib/peer-row-fetch.js),
// never plain `global.fetch` (a member's LAN https row is self-signed ⇒ DEPTH_ZERO_SELF_SIGNED_CERT).
//
//   Every changed module reaches `peer-row-fetch` and carries no `|| global.fetch` fallback.
//   lib/peer-row-fetch.js itself is a real dial: with a stubbed rows list and no `isLanHost`
//          seam, an `http://127.0.0.1:<port>` dial passes straight through to a real local HTTP server.
//   The module never requires the DB: its rows come from the source the composition root
//          (server/init/01.js) installs, and with none installed the rows list is empty (pins nothing).
//
// Tier: unit. The local server is the shared tests/helpers/recording-upstream.js fixture (it owns its
// own bind, so no `.listen(` lives here); the only network is loopback. A stub rows source keeps the
// module's `listMachineRows()` reader out of this box's DB.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startRecordingUpstream } = require('./helpers/recording-upstream');
// The manifest-aware reader (contributing/split-files.md §"What not to do"): a split
// entry (lib/api/machine-pool.js) is now a loader whose body moved to its parts/init, so a raw
// readFileSync of the entry would miss the moved code. readLogicalSource reassembles the entry's
// logical text and returns the plain file text for an unsplit file, so this stays a no-op until a
// split lands and the CHANGED_MODULES rows keep naming the module.
const { readLogicalSource } = require('./helpers/source-slice');
const peerRowFetchModule = require('../lib/peer-row-fetch');
const { peerRowFetch } = peerRowFetchModule;

const ROOT = path.resolve(__dirname, '..');

// Every module changed to dial through the row-pinned fetch (lib/hosted-sync-worker.js is NOT
// here: its production caller server/parts/47-refresh-session.js still injects `global.fetch` and is
// outside this task's owned files — see the sibling report).
const CHANGED_MODULES = [
  'server/init/01.js',
  'lib/api/sessions/init/01.js',
  'lib/api/machine-pool.js',
  'lib/api/machines/parts/01-self-hub.js',
  'lib/population-data-transport.js',
  'lib/population-history-transport.js',
  'lib/population-readthrough.js',
  'lib/population-directory.js',
  'lib/memory-sync.js',
  'lib/memory-sync-verify.js',
  'lib/memory-join.js',
  'lib/pool-uplink-boot.js',
];

// A row whose LAN https url is a DIFFERENT origin than the dial below, so the row lookup is exercised
// but never matches a loopback dial — the passthrough below is the fallback path, not the pin path.
const STUB_ROWS = [
  { instanceId: 'row-lan-member', url: 'http://192.0.2.10:3466', lanTls: { fingerprint: 'ab'.repeat(32), urls: ['https://192.0.2.10:3466'] } },
];

let upstream = null;

before(async () => {
  // Install a stub rows source in place of the registry reader, so this test never opens a DB.
  peerRowFetchModule.setMachineRowsSource(() => STUB_ROWS);
  upstream = await startRecordingUpstream({ reply: () => ({ pong: true }) });
});

after(async () => {
  peerRowFetchModule.setMachineRowsSource(null);
  if (upstream) await upstream.stop();
  upstream = null;
});

test('every changed module dials through the row-pinned fetch, never plain global.fetch', () => {
  for (const rel of CHANGED_MODULES) {
    // Module LOGICAL source, so a split entry (lib/api/machine-pool.js: entry + parts/init) is
    // judged as the module it names, not as its 19-line loader.
    const source = readLogicalSource(path.resolve(path.join(ROOT, rel)));
    assert.ok(source.includes('peer-row-fetch'), `${rel} must reach the row-pinned fetch (peer-row-fetch)`);
    assert.ok(!/\|\|\s*global(?:This)?\.fetch/.test(source), `${rel} must not fall back to plain global.fetch`);
  }
});

test('composition roots never inject plain global.fetch into a row dialer', () => {
  // The module fallbacks above are dead code when a composition root injects its own fetch:
  // server/init/13.js once passed `fetchImpl: global.fetch` to population-data and population-history,
  // so the hub's memory upload to a LAN TLS row kept failing population_transport_failed.
  for (const dir of ['server/init', 'server/parts', 'lib/api/sessions/init']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.js'))) {
      const source = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
      assert.ok(!/\b(?:fetch|fetchImpl)\s*:\s*global(?:This)?\.fetch\b/.test(source), `${dir}/${name} injects plain global.fetch`);
    }
  }
});

test('peerRowFetch passes a loopback http dial straight through to a real local server', async () => {
  const response = await peerRowFetch(`${upstream.url}/wiring-proof?x=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { pong: true });
});

test('the rows come from the installed source, never a DB require in the module itself', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'peer-row-fetch.js'), 'utf8');
  assert.ok(!/require\(\s*['"][^'"]*db(?:-owner-client)?['"]/.test(source), 'lib/peer-row-fetch.js must not require the DB');
  const root = fs.readFileSync(path.join(ROOT, 'server', 'init', '01.js'), 'utf8');
  assert.match(root, /setMachineRowsSource\(/, 'the composition root installs the rows source');
  assert.deepEqual(peerRowFetchModule.listMachineRows(), STUB_ROWS);
  peerRowFetchModule.setMachineRowsSource(null);
  assert.deepEqual(peerRowFetchModule.listMachineRows(), [], 'no installed source pins nothing');
  peerRowFetchModule.setMachineRowsSource(() => STUB_ROWS);
});

// --- Per-sender proof of the signing seam -----------------------------
//
// The five named senders could have bypassed the signing seam. Each is proved here: the
// sender reaches lib/peer-row-fetch.js `peerRowFetch` in production (directly, through a composition
// root that pins it, or through a delegate that dials it), and ONE real dial through that seam (the
// behavioural test below) is signed so the receiver's `verifyPeerRequest` proves the sender's id. The
// one genuine bypasser — lib/peer-stream-forward.js, whose web-stream body cannot be hashed — is
// proved to hit PROOF-FREE (`peerControl`) receiver routes only, so its un-hashable dial is
// authorised unchanged and no new signing scheme is needed (the lead decides any follow-up).

const os = require('node:os');
const { getHttpAuthRule } = require('../lib/auth-rules');
// `verifyPeerRequest` is DEFINED in the leaf proof core (lib/peer-sign.js) but this test needs
// lib/peer-identity.js LOADED too: registering the leaf's roster read (`setRosterKeyProvider`) happens
// there, and the stub below replaces the roster modules it reads. Requiring the leaf alone would leave
// the provider unregistered, so the proof below would refuse `unknown_key`.
const peerIdentity = require('../lib/peer-identity');
const { verifyPeerRequest } = peerIdentity;
const { FORWARDED_SESSION_ROUTES } = require('../lib/remote-session-forward');

/** lower-case a header object the way Node lower-cases an incoming request's header names. */
function lowerCaseHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
}

const MACHINE_POOL_PATH = require.resolve('../lib/machine-pool');
const DB_OWNER_PATH = require.resolve('../db-owner-client');
const POPCONF_PATH = require.resolve('../lib/population-configuration');

/** Run `fn` with lib/peer-identity.js's lazy roster deps stubbed, then restore exactly. */
function withPeerModules(stubs, fn) {
  const saved = new Map();
  for (const [p, exp] of Object.entries(stubs)) {
    saved.set(p, require.cache[p]);
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
  }
  try { return fn(); } finally {
    for (const [p, prev] of saved) {
      if (prev) require.cache[p] = prev; else delete require.cache[p];
    }
  }
}

/** A roster whose only member is `memberId` (its key is `memberKey`), coordinator-pinned. */
function rosterStub({ memberId, memberKey, coordinatorId = 'hub-a' }) {
  return {
    [MACHINE_POOL_PATH]: {
      TOKEN_PREFIX: 'ctmpool1_',
      getMachinePool: () => ({
        isMember: (id) => id === memberId,
        poolId: () => 'p-1',
        hasPool: () => true,
        token: () => 'ctmpool1_fixture',
        verify: () => true,
        isCurrent: () => true,
        noteAck: () => {},
      }),
    },
    [DB_OWNER_PATH]: { listMachineRows: () => [{ instanceId: memberId, enabled: 1, peer: { memberKey } }] },
    [POPCONF_PATH]: { currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: [coordinatorId] } }) },
  };
}

test('every named sender reaches the signing seam in production', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  // (a) the sender dials the seam itself (its own `peerRowFetch` fallback).
  for (const rel of ['lib/memory-sync.js', 'lib/memory-sync-verify.js']) {
    assert.match(read(rel), /peer-row-fetch['"]\s*\)\.peerRowFetch/, `${rel} must dial the seam (peerRowFetch)`);
    assert.ok(!/\|\|\s*global(?:This)?\.fetch/.test(read(rel)), `${rel} must not fall back to plain global.fetch`);
  }
  // (b) the sender's production composition root pins the row-pinned fetch. lib/fleet-fsevents-watch.js
  //     itself defaults to `meshFetch`; its ONLY production caller is the hosted-sync sweep, whose root
  //     (server/parts/47-refresh-session.js) injects `peerRowFetch` — so the default is never the dial.
  assert.match(read('server/parts/47-refresh-session.js'), /peer-row-fetch['"]\s*\)\.peerRowFetch/, 'the hosted-sync root pins peerRowFetch (fleet-fsevents-watch + memory-sync deps)');
  assert.match(read('lib/api/sessions/init/01.js'), /fetchImpl:\s*\(url, init\)\s*=>\s*S\.peerRowFetch/, 'the session-forward root pins peerRowFetch');
  // (c) the sender delegates its dial to a seam dialer.
  assert.match(read('lib/machine-host-history.js'), /forwardMachineHttp/, 'machine-host-history delegates its dial');
  assert.match(read('lib/remote-machine-proxy.js'), /peerFetch\(/, 'remote-machine-proxy dials peerFetch (the seam)');
  assert.match(read('lib/api/machines/parts/02-handle-machine.js'), /_fetchJson/, '02-handle-machine delegates to selfHub._fetchJson');
  assert.match(read('lib/api/machines/parts/01-self-hub.js'), /peer-row-fetch['"]\s*\)\.peerRowFetch/, 'selfHub._fetchJson dials peerRowFetch');
});

test('a dial through the row-pinned fetch is signed, and the receiver proves the sender id', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-item3-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  let proofUpstream = null;
  try {
    const SENDER = 'ctm-item3-sender';
    const identity = peerIdentity.loadMemberIdentity({ dataDir });
    const body = JSON.stringify({ v: 1, members: [] });
    // A real loopback dial with the pool bearer + the sender's own claim. The upstream records the
    // headers the wire would carry — exactly what the receiver's auth wall would see.
    let captured = null;
    proofUpstream = await startRecordingUpstream({ reply: (_parsed, req) => { captured = req.headers; return { pong: true }; } });
    const res = await peerRowFetch(`${proofUpstream.url}/api/pool/roster`, {
      method: 'POST',
      headers: { authorization: 'Bearer ctmpool1_abc', 'x-ctm-sync-peer': SENDER },
      body,
    });
    assert.equal(res.status, 200, 'the seam still hands the dial to the transport');
    assert.ok(captured && captured.signature, 'the row-pinned dial reached the wire SIGNED');
    assert.equal(captured['x-ctm-sync-peer'], SENDER, 'the claimed sender id rides the wire');
    withPeerModules(rosterStub({ memberId: SENDER, memberKey: identity.memberKey }), () => {
      const verdict = verifyPeerRequest({ method: 'POST', url: '/api/pool/roster', headers: lowerCaseHeaders(captured) }, { rawBody: body, now: Date.now() });
      assert.equal(verdict.ok, true, `the receiver proves the seam-signed dial (${JSON.stringify(verdict)})`);
      assert.equal(verdict.provenInstanceId, SENDER, 'the proven id is the SENDER, from the signature');
    });
  } finally {
    if (proofUpstream) await proofUpstream.stop();
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    peerIdentity._resetForTests();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the stream-body dial\'s receiver routes are proof-free (peerControl), so it needs no new signing scheme', () => {
  // lib/peer-stream-forward.js dials with a web-stream body (Readable.toWeb(req)) — bytes that do not
  // exist until the transport produces them — so lib/peer-sign.js `signOutboundPeerHeaders` refuses it
  // (`unstreamable_body`) rather than sign a digest the receiver would never see. This test proves that
  // is SAFE: every route in lib/remote-session-forward.js FORWARDED_SESSION_ROUTES (the closed receiver
  // set for that dial) resolves to a proof-free `peerControl` row — NOT a proof-required `peerOwner`
  // row — so an unsigned pool bearer is authorised exactly as before and no new scheme is needed.
  // (The owner-asserted subset is signed at header-build time by buildPeerControlHeaders — see
  // lib/remote-session-forward.js; this test only concerns the non-owner forwards.)
  const samplePath = (pattern) => pattern.source.replace(/\\\//g, '/').replace(/^\^/, '').replace(/\$$/, '').replace(/\[\^\/\]\+/g, 'x');
  let checked = 0;
  for (const [method, pattern] of FORWARDED_SESSION_ROUTES) {
    const sample = samplePath(pattern);
    const rule = getHttpAuthRule(method, sample);
    assert.ok(rule, `a row must exist for ${method} ${sample}`);
    assert.equal(rule.peerControl, true, `${method} ${sample} is reached by a proof-free peerControl row`);
    assert.notEqual(rule.peerOwner, true, `${method} ${sample} must not be a proof-required peerOwner row`);
    checked += 1;
  }
  assert.ok(checked >= 20, `expected the closed forwarded set, got ${checked}`);
});

// --- The DEFAULT dial signs -----------------------
//
// Two senders default to `meshFetch` (the plain global fetch) when no composition root injects a
// transport: lib/fleet-fsevents-watch.js's per-box health GET and lib/remote-session-forward.js's
// mirror forward (its `configure` seam unset). Both now wrap `meshFetch` in the shared signing seam
// (`signPeerDialInit`), so an unconfigured process still sends a PROVABLE identity instead of an
// unsigned pool bearer. This test dials a real loopback upstream through each DEFAULT transport and
// proves the sender id from the signature the wire carries — the same synthetic-key pattern as the
// row-pinned dial test above.

test('the default dial of fleet-fsevents-watch AND remote-session-forward SIGNS a pool-bearer dial', async () => {
  const fleetWatch = require('../lib/fleet-fsevents-watch');
  const remoteSessionForward = require('../lib/remote-session-forward');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-part-d-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  let upstream = null;
  try {
    const SENDER = 'ctm-part-d-sender';
    const identity = peerIdentity.loadMemberIdentity({ dataDir });
    const captured = [];
    upstream = await startRecordingUpstream({ reply: (_parsed, req) => { captured.push(req.headers); return { pong: true }; } });
    const headers = { authorization: 'Bearer ctmpool1_partd', 'x-ctm-sync-peer': SENDER };
    const dials = [
      ['fleet-fsevents-watch defaultPeerFetch', fleetWatch.defaultPeerFetch, `${upstream.url}/api/host/fsevents-health`],
      ['remote-session-forward signedMeshFetch', remoteSessionForward.signedMeshFetch, `${upstream.url}/api/session/fixture/scrollback`],
    ];
    for (const [label, transport, url] of dials) {
      assert.equal(typeof transport, 'function', `${label} is the exported default transport`);
      const res = await transport(url, { method: 'GET', headers });
      assert.equal(res.status, 200, `${label} hands the dial to the transport`);
    }
    assert.equal(captured.length, dials.length, 'every default dial reached the wire');
    for (const [index, [label, , url]] of dials.entries()) {
      const wire = captured[index];
      assert.ok(wire.signature, `${label}: the default dial reached the wire SIGNED`);
      assert.equal(wire['x-ctm-sync-peer'], SENDER, `${label}: the claimed sender id rides the wire`);
      withPeerModules(rosterStub({ memberId: SENDER, memberKey: identity.memberKey }), () => {
        const verdict = verifyPeerRequest(
          { method: 'GET', url: new URL(url).pathname, headers: lowerCaseHeaders(wire) },
          { rawBody: '', now: Date.now() },
        );
        assert.equal(verdict.ok, true, `${label}: the receiver proves the default-signed dial (${JSON.stringify(verdict)})`);
        assert.equal(verdict.provenInstanceId, SENDER, `${label}: the proven id is the SENDER, from the signature`);
      });
    }
  } finally {
    if (upstream) await upstream.stop();
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    peerIdentity._resetForTests();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
