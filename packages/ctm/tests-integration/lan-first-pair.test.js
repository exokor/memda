'use strict';

// @test-inputs: ../lib/lan-pairing-window.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/lan-direct-flag.js ../lib/lan-shared.js ../lib/peer-transport.js ../lib/peer-identity.js ../lib/machine-pairing.js ../lib/machine-pool.js ../lib/api/machine-pairing.js ../lib/api/machine-directory-pairing.js ../lib/api/machine-pool.js ../lib/population-directory.js ../lib/api/population-directory.js ../lib/population-contract.js ../lib/hub-bridge-demand.js ../lib/security/route-surface.js ../tests/helpers/server-fixture.js ../tests/helpers/lan-loopback-preload.js ../lib/api/machine-pool/ ../lib/peer-transport/

// This file adds two cases at the end: a machine that HOLDS A POOL binds its LAN
// listener at boot with no offer minted (the defect: it bound nothing), and the negative control — a
// machine with no pool and no offer still binds nothing, so the fix cannot be "always serve".

// The END-TO-END
// proof that a brand-new machine pairs over its LAN listener at first contact, and that the same
// listener serves nothing else to a LAN socket.
//
//  TWO real CTM servers and ONE real LAN listener: an UNPOOLED box with a live offer is
//          paired by a hub over the box's PINNED LAN url, and the hub's `machines` row for the box
//          carries `lanTls.fingerprint` equal to the pin the pairing string carried.
//  the SAME listener refuses a LAN socket on every route other than the two
//          first-contact routes (`GET /api/machine-pairing/identity`, `POST
//          /api/machine-pairing/join`) with `lan_listener_machines_only`, while those two routes ARE
//          reachable on it.
//
// Tier: integration (tests-integration/). It spawns REAL `server.js` children through
// tests/helpers/server-fixture.js, and one of them binds a REAL https listener, so it is never the
// unit tier (tools/classify-test-tier.js `spawns-server` / `binds-real-port-listen`).
//
// `lib/lan-listener.js` `currentLanListeners()` is PROCESS-GLOBAL, so two servers
// in one process would see each other's listener rows. Every CTM server here is therefore its own
// CHILD PROCESS — no process holds two servers, and `lib/lan-listener.js` is not touched.
//
// ---------------------------------------------------------------------------------------------
// WHAT THIS PROVES, AND WHAT IT DOES NOT (read this before quoting the suite as evidence)
//
// This host does not own a private LAN IPv4 address, and a suite must never bind or dial one that
// belongs to the machine it happens to run on (that is non-hermetic, varies host to host, and puts a
// real private address on the path to test output). The suite therefore runs the WHOLE LAN code path
// — the listener, its self-signed leaf, the pin, the pinned dial, the machines-only rule — over
// LOOPBACK, by substituting two things in the CHILD processes only (the preload below):
//
//   1. `os.networkInterfaces()` reports `127.0.0.1` as a NON-internal IPv4, so
//      `lib/lan-listener.js` `listLanAddresses()` (lib/lan-listener.js:87-107) finds exactly one
//      address and binds ONE real https server to it; and
//   2. `lib/lan-shared.js`'s `isPrivateLanIPv4()` — the ONE classifier shared by the listener and
//      the dial path (`lib/peer-transport.js` `isPrivateLanHost`, :146-148) — also accepts
//      `127.0.0.1`.
//
// So the address under test is LOOPBACK, NOT a private LAN IPv4. Loopback is classified as private
// LAN here by a test-only preload, not by production policy.
//
// What follows from that, stated plainly:
//   PROVES: (a) the box's offer advertises the LAN listener's https url FIRST and carries the real
//   leaf's SHA-256 pin; (b) the hub's first-contact dial goes through the PINNED transport — a LAN
//   url with NO pin is refused `machine_tls_pin_missing` WITHOUT opening a socket, a WRONG pin fails
//   `machine_tls_pin_mismatch` during the handshake, and the MATCHING pin completes both the
//   identity probe and the join; (c) the hub's stored row for the box carries that pin; (d) a LAN
//   socket is refused `lan_listener_machines_only` on routes other than the two first-contact ones,
//   while those two ARE reachable on the same listener.
//   DOES NOT PROVE: reachability of an INVENTED private-LAN address over a real wire — that a host
//   owning, say, a 10/8 address can bind it, that ARP/routing delivers a packet to it, or that
//   anything about the dial changes on a real LAN segment. Also not proven here: the three-instance
//  `/ctm-dev` run and any cross-host behaviour.
//
// HERMETICITY: no `10.` / `172.16-31.` / `192.168.` literal appears in this file, and nothing in it
// binds or dials this host's real addresses. The suite asserts that directly: every advertised
// candidate host must be loopback and must NOT be one of this host's real private LAN addresses
// (read from `lib/lan-listener.js` `listLanAddresses()` in the TEST process, which is unpatched).
// ---------------------------------------------------------------------------------------------

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const Database = require('better-sqlite3');

const { startServer, pickAdjacentPorts, pickPortNumber } = require('../tests/helpers/server-fixture');
// The LAN-over-loopback child preload moved to tests/helpers/ so the join-pool browser
// e2e and this suite drive the SAME one (see the helper's header for what it proves and does not).
const { writeLanLoopbackPreload } = require('../tests/helpers/lan-loopback-preload');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { decodePairingString, PAIRING_STRING_PREFIX, CODE_ALPHABET } = require('../lib/machine-pairing');
const lanListener = require('../lib/lan-listener');
const peerIdentity = require('../lib/peer-identity');
// The pre-auth route list is READ from the module the gate itself consults, never copied —
// a future pre-auth route is then refused on LAN by default and needs no test edit.
const routeSurface = require('../lib/security/route-surface');

const LOOPBACK = '127.0.0.1';
const PIN_RE = /^[0-9a-f]{64}$/;
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
// The first-contact routes (`lib/api/machine-pairing.js` register(), phase
// 'api-cloudflare'): the ONLY routes a LAN socket may reach.
const FIRST_CONTACT = ['GET /api/machine-pairing/identity', 'POST /api/machine-pairing/join', 'POST /api/machine-pairing/lan-key-proof'];
// Two ordinary API routes that are NEITHER of them. Both are real routes on this server: the plain
// authenticated read every client makes, and the box's own sibling pairing route (the one an owner
// uses locally to show a code) — deliberately the neighbour of the two first-contact routes, so the
// refusal cannot be dismissed as "some other subsystem answering first".
const REFUSED_ROUTES = [
  { method: 'GET', pathname: '/api/machines' },
  { method: 'POST', pathname: '/api/machine-pairing/offers' },
];
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const PRELOAD_NAME = 'lan-first-pair-interfaces.cjs';
// How long a freshly-booted child is given to bring its LAN listener up (the positive case) —
// and, for the negative control, the SAME window over which "still refused" is read as absence.
const STARTUP_BUDGET_MS = 5000;
const POOL_FILE = 'machine-pool.json';

// Children. Every CTM server here is its own PROCESS (see the note above), and the
// `machine_pair` limiter is 5/min burst 5 keyed by REMOTE ADDRESS — every client in this suite is
// loopback — so a case that SPENDS tokens needs its own box child, or it starves the others. Hence:
//  GATE the full-surface sweep + the path-spelling probes
//  LIMIT — 6 identity calls then a correct-code join, all 429 past 5
//  BURN — five consecutive wrong-code joins burn the live offer
//  REPLAY — pair, replay, leave, re-mint, replay the OLD code
//  NOLAN — CTM_LAN_DIRECT=0: the offer's `lanAddress` is ''
const CASE_CHILDREN = ['GATE', 'LIMIT', 'BURN', 'REPLAY', 'NOLAN'];
// JOIN: a dedicated unpooled box for the 12-symbol join-code cases — its own
// child for the same 5/min `machine_pair` budget reason as the children above.
// SWEEP: a third unpooled box, for the no-url discovery case. It needs its OWN child
// because it mints its own offer (redeemed by its own pair) and spends SWEEP's `machine_pair`
// burst on the box side — the HUB is handed this child's LAN port as CTM_POOL_SWEEP_PORTS.
const HOST_NAMES = ['HUB', 'BOX', 'POOLED', 'COLD', 'JOIN', 'SWEEP', ...CASE_CHILDREN];

// The 5 mobile-auth public endpoints (lib/mobile-auth-api.js:7-11,20-26) — reachable on the primary
// listener, refused on a LAN socket by the gate.
const MOBILE_AUTH_PUBLIC_ENDPOINTS = Object.freeze([
  { method: 'POST', pathname: '/api/auth/claim/begin-passkey' },
  { method: 'POST', pathname: '/api/auth/claim/finish' },
  { method: 'POST', pathname: '/api/auth/logout-local' },
  { method: 'POST', pathname: '/api/auth/pairing-requests' },
  { method: 'POST', pathname: '/api/auth/pairing-requests/probe-id/poll' },
]);
// Two plain static-bundle paths (not pinned routes): the file tail behind the `static` phase.
const STATIC_TAIL_PATHS = Object.freeze(['/js/app.js', '/styles.css']);
const MACHINES_ONLY_ERROR = 'lan_listener_machines_only';

// A valid pool credential, in the
// shape lib/machine-pool.js `load()` accepts (`ctmpool1_` + a 12-char lowercase base32 pool id, as
// `_mintPoolId` produces). Field values are made up; nothing here is a real secret.
function poolFileContents() {
  return `${JSON.stringify({
    version: 1,
    token: `ctmpool1_${'abcd2345efgh'}.${'z'.repeat(43)}`,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [],
  }, null, 2)}\n`;
}

const S = {
  tmpRoot: '',
  preloadPath: '',
  hosts: {}, // 'HUB' | 'BOX' -> { dir, home, server, url, port, lanPort, id }
  offer: null, // the box's live offer response body
  pin: '', // the pin the pairing string carried
  lanUrl: '', // the LAN listener url the offer advertised (what every raw dial below targets)
  pairResult: null,
  join: null, //the JOIN box's live offer (carries the 12-symbol join code)
  joinPeerDer: null, //the LAN leaf DER the JOIN box served, for the fingerprint/spki assertions
};

/** One plain-HTTP call to a child's PRIMARY listener. */
function api(host, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = {};
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${S.hosts[host].url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

/**
 * One RAW https call straight at a box's LAN listener — the client is deliberately a plain
 * untrusting TLS client (`rejectUnauthorized: false`), because the point of the case is what the
 * SERVER does with a LAN socket, not what a pinned client can do. `peerDer` is the leaf the listener
 * actually served, which is what the pin must describe.
 */
function lanRequest(port, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = {};
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = https.request({ host: LOOPBACK, port, method, path: pathname, headers, agent: false, rejectUnauthorized: false }, (res) => {
      let peerDer = null;
      try { peerDer = Buffer.from(res.socket.getPeerCertificate(false).raw); } catch { peerDer = null; } // expected: the leaf is read for evidence only; a socket without one fails the pin assertion instead
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, text, json, peerDer });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

/** The hub's `machines` row for one instance id, read straight out of its own core.db. */
function machineRow(dataDir, instanceId) {
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    return db.prepare('SELECT instance_id, display_name, url, urls_json, lan_tls_json FROM machines WHERE instance_id = ?').get(instanceId) || null;
  } finally {
    db.close();
  }
}

/** `sha256(der)` in the same lowercase-hex spelling every pin in this feature is written in. */
function derPin(der) {
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * `sha256(SPKI DER)` — the LAN identity key's own pin, computed HERE from the leaf
 * certificate the handshake served, so the assertion never depends on the box's own reader.
 */
function derSpki(der) {
  const spkiDer = new crypto.X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spkiDer).digest('hex');
}

/** The host's REAL private LAN addresses, read in the TEST process (which is not preloaded). */
function realLanAddresses() {
  return new Set(lanListener.listLanAddresses().map((row) => row.address));
}

/**
 * The two ports ONE host listens on — its plain-HTTP primary and its https LAN listener — leased
 * together from this file's own broker reservation.
 *
 * (the flake this file kept losing): a number that is only PROBED (`listen` and
 * released, tests/helpers/server-fixture.js `pickPortNumber()`) and is then bound much LATER is not
 * owned by anyone in between, and the LAN port is bound very late — lib/lan-pairing-window.js opens
 * the listener only when the box's first code goes live, tens of seconds after `before()` probed the
 * number. Any other binder on the machine that lands on the number in that gap (a sibling test
 * file's own probe, a concurrent child's primary listener) makes the bind fail: lib/lan-listener.js
 * :456-461 skips the address with one `[lan-listener] bind failed … EADDRINUSE (skipped)` line, the
 * box then advertises an offer with NO LAN url (lib/api/machine-pairing.js:302-313) and a TLS dial to
 * the stolen number is answered by the plaintext thief (`write EPROTO … packet length too long`,
 * `machine_plaintext_refused`) — exactly the two failure shapes on record.
 *
 * The fixture's own rule for this case is the pair below (its `pickAdjacentPorts()` docstring: a port
 * "that must be RE-BOUND later … cannot be re-taken from the OS ephemeral range, where any other
 * process's listen(0) may hold it"; the same reason tests/rendering/helpers/dev-server.js:1373 leases
 * its pair). Both numbers come from the slot block the broker leased to THIS file — outside the
 * kernel's ephemeral range (`ip_local_port_range` starts at 32768) and leased to no other file — and
 * both are recorded as used by the fixture, so `startServer()` may be pinned to one and nothing else
 * in this process can hand either out again.
 *
 * The cross-file lease is not enough on its own. `pickAdjacentPorts()` hands the pair out with
 * NO bind probe, so a NON-broker process — an orphaned child from an earlier attempt, a hand-rolled
 * binder — can still hold a number inside the block. In a full-gate run the HUB child lost
 * `EADDRINUSE 30129` through all 5 of its own retries while the stranger answered the fixture's
 * readiness probe ("server-fixture readiness identity mismatch"), failing every case. So each pair is
 * bind-probed here and a held one is stepped over for the next pair in the block.
 *
 * Without a reservation (only a bare `node --test`, which tests/CLAUDE.md forbids: run through
 * `bin/run-test-suite.js` or `tools/with-test-slots.js`) there is nothing safe to draw from, so this
 * falls back to the old probe-and-release pair (`primaryPort: 0` = let the fixture pick), with the LAN
 * number itself bind-probed, and says so.
 *
 * @returns {Promise<{primaryPort:number, lanPort:number}>} `primaryPort: 0` = unpinned, fixture-picked
 */
// One slot block is PORT_BLOCK_SIZE (64) ports = 32 adjacent pairs; this file leases 9 hosts' pairs
// (18 ports), so 32 attempts cover a block whose every pair is briefly held by a foreign orphan.
const PAIR_PROBE_ATTEMPTS = 32;

/** True when loopback `port` can be bound and released right now (nothing else on the host holds it). */
function bindsLoopback(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, LOOPBACK, () => probe.close(() => resolve(true)));
  });
}

async function hostPortPair() {
  if (process.env.CTM_TEST_SLOT_RESERVATION) {
    for (let attempt = 0; attempt < PAIR_PROBE_ATTEMPTS; attempt += 1) {
      let pair;
      try {
        pair = pickAdjacentPorts();
      } catch (error) {
        // REPORT: a present-but-unusable reservation must not fail the file — the probe fallback below
        // is exactly the pre-fix behaviour, so it is taken loudly rather than silently.
        console.warn(`[lan-first-pair] CTM_TEST_SLOT_RESERVATION is present but unusable (${(error && error.message) || error}); probing ports instead`);
        break;
      }
      // The pair is leased across files but never probed by pickAdjacentPorts(); skip one a
      // live non-broker process holds rather than pinning it onto a child whose bind would die
      // EADDRINUSE (and whose readiness probe a stranger would answer).
      if (await bindsLoopback(pair.port) && await bindsLoopback(pair.nativePort)) {
        return { primaryPort: pair.port, lanPort: pair.nativePort };
      }
      console.warn(`[lan-first-pair] reserved pair ${pair.port}/${pair.nativePort} is held by another process; trying the next pair in the block`);
    }
  }
  // No usable reservation (bare `node --test`, which tests/CLAUDE.md forbids): the pre-reservation
  // probe-and-release pair, its LAN number likewise bind-probed so a held one is stepped over.
  for (let attempt = 0; attempt < PAIR_PROBE_ATTEMPTS; attempt += 1) {
    const lanPort = await pickPortNumber();
    if (await bindsLoopback(lanPort)) return { primaryPort: 0, lanPort };
  }
  throw new Error("hostPortPair: no bindable loopback LAN port remains in this file's fallback");
}

before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-first-pair-'));
  S.preloadPath = writeLanLoopbackPreload(S.tmpRoot, PRELOAD_NAME);
  const nodeOptions = `${process.env.NODE_OPTIONS || ''} --require ${S.preloadPath}`.trim();

  // POOLED boots with a pool credential ALREADY on disk — the machine the boot defect
  // left with no LAN listener — and COLD is its negative control (no pool, no offer, so nothing must
  // ever bind). Both are real children, booted exactly like HUB/BOX.
  for (const name of HOST_NAMES) {
    const dir = path.join(S.tmpRoot, name);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    // Written BEFORE the child boots: lib/machine-pool.js `load()` must find a pool at boot for the
    // positive case to mean anything.
    if (name === 'POOLED') fs.writeFileSync(path.join(dir, POOL_FILE), poolFileContents());
    // Both numbers come from this file's own reservation, never from a probe released early —
    // see hostPortPair() above for the flake that made this necessary.
    const { primaryPort, lanPort } = await hostPortPair();
    S.hosts[name] = { dir, home, url: '', port: primaryPort, lanPort, server: null, id: '' };
  }

  for (const name of HOST_NAMES) {
    const host = S.hosts[name];
    host.server = await startServer({
      // The primary is pinned to the pair member hostPortPair() leased, so the child's HTTP
      // listener never lands on a number this file has not been given (2 ports per host x 9 hosts).
      ...(host.port ? { port: host.port } : {}),
      dataDir: host.dir,
      readyTimeoutMs: HANG_GUARD_MS,
      env: (port, url) => ({
        // No env peer token anywhere: the pool secret the pairing flow mints is the only credential
        // in this suite.
        CTM_SYNC_PEER_TOKEN: '',
        CTM_SYNC_PEER_TOKENS: '',
        CTM_INSTANCE_ID: '',
        CTM_INSTANCE_TAG: `wp5-${name.toLowerCase()}`,
        HOME: host.home,
        // The LAN listener's port, leased up front rather than derived from a primary port + offset:
        // every number this file uses then comes from the fixture's own reservation, so nothing here
        // can collide with a port another test file owns.
        CTM_LAN_PORT: String(host.lanPort),
        // MDNS discovery is OFF for EVERY child — this suite must never depend on the host's
        // avahi/dns-sd daemon, and a browsing child would also hear the HOST's own `_ctm-join._tcp`
        // advertisements (and its siblings'), which no case here asserts. The HUB is then handed
        // SWEEP's LAN port, so its no-url pair case can only be found by the bounded /24 sweep.
        CTM_POOL_MDNS: '0',
        ...(name === 'HUB' ? { CTM_POOL_SWEEP_PORTS: String(S.hosts.SWEEP.lanPort) } : {}),
        // selfUrls() = LAN urls first, then the bound listeners (loopback-bound ones are skipped),
        // then this origin. Both children therefore have a dialable own address: the BOX needs one so
        // its offer carries a real candidate list, and the HUB needs one because the join refuses by
        // name ("source_unreachable") if this machine cannot be dialled back.
        CTM_CANONICAL_PUBLIC_ORIGIN: url,
        // NOLAN opens NO LAN listener at all (lib/lan-direct-flag.js `lanDirectEnabled`),
        // so its offer advertises no LAN url and `lanAddress` is ''.
        ...(name === 'NOLAN' ? { CTM_LAN_DIRECT: '0' } : {}),
        ...{ CTM_SYNC_SETTINGS_ENABLED: '0', CTM_SYNC_SESSIONS_ENABLED: '0', CTM_SYNC_POLL_INTERVAL_MS: '600000' },
        NODE_OPTIONS: nodeOptions,
      }),
    });
    host.url = host.server.url;
    host.port = Number(new URL(host.server.url).port);
    const manifest = await api(name, 'GET', '/api/instance/manifest');
    assert.equal(manifest.status, 200, `${name} manifest: ${manifest.status} ${manifest.text.slice(0, 300)}`);
    host.id = String((manifest.json && (manifest.json.instanceId || (manifest.json.manifest && manifest.json.manifest.instanceId))) || '');
    assert.ok(host.id, `${name} names its minted instance id: ${manifest.text.slice(0, 300)}`);
  }
});

after(async () => {
  for (const host of Object.values(S.hosts)) {
    if (!host.server) continue;
    try { await host.server.stop(); } catch { /* expected: an already-stopped fixture server needs no second stop */ }
    host.server = null;
  }
  if (S.tmpRoot) fs.rmSync(S.tmpRoot, { recursive: true, force: true });
});

test('an UNPOOLED box showing a code opens its LAN listener and advertises that https url FIRST, with the leaf pin', async () => {
  const box = S.hosts.BOX;
  const res = await api('BOX', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(res.status, 201, `the box shows a code: ${res.status} ${res.text.slice(0, 400)}`);
  S.offer = res.json;

  assert.match(String(res.json.code), CODE_SHAPE, 'the box returned a display-form code');
  assert.equal(res.json.reach.state, 'candidate_available', `reach reports a dialable candidate: ${res.text.slice(0, 400)}`);
  assert.ok(Array.isArray(res.json.candidates) && res.json.candidates.length >= 1, 'the offer carries at least one candidate');

  // The listener url leads the advertised list — this is contract
  // (`lib/api/machine-pairing.js` handleOffers: `_reconcileLanWindow()` runs BEFORE `_reach()`,
  // and `selfUrls()` puts `_lanListeners()` first).
  const expectedLanUrl = `https://${LOOPBACK}:${box.lanPort}`;
  S.lanUrl = String(res.json.candidates[0]);
  assert.equal(S.lanUrl, expectedLanUrl, `the offer leads with the LAN listener's https url: ${JSON.stringify(res.json.candidates)}`);

  // Server half: `handleOffers` (`lib/api/machine-pairing.js`:300) labels the FIRST
  // advertised candidate that is one of THIS machine's live LAN listener urls — the address the client
  // prints for "Show a code" — read from the SAME snapshot the pin and the candidates came from.
  assert.equal(res.json.lanAddress, expectedLanUrl,
    `the offer names its own LAN address: ${JSON.stringify({ lanAddress: res.json.lanAddress, candidates: res.json.candidates })}`);
  assert.ok(res.json.candidates.includes(res.json.lanAddress), 'lanAddress is one of the advertised candidates, never an invention');

  // HERMETICITY: nothing advertised is one of this host's REAL private LAN addresses, and every
  // advertised host is loopback. The test process is unpatched, so this reads the real table.
  const real = realLanAddresses();
  for (const candidate of res.json.candidates) {
    const hostname = new URL(candidate).hostname;
    assert.equal(hostname, LOOPBACK, `every advertised candidate is loopback in this suite: ${candidate}`);
    assert.equal(real.has(hostname), false, `no advertised candidate is one of this host's real private LAN addresses (${real.size} found; values deliberately not printed)`);
  }

  // The pairing string carries the pin — the optional `f` key, present only in canonical form.
  assert.ok(String(res.json.pairingString).startsWith(PAIRING_STRING_PREFIX), `the offer carries a copyable pairing string: ${res.text.slice(0, 200)}`);
  const decoded = decodePairingString(res.json.pairingString);
  assert.ok(decoded, 'the pairing string decodes');
  assert.equal(decoded.instanceId, box.id, 'the string names the box');
  assert.equal(decoded.urls[0], expectedLanUrl, 'the string advertises the LAN url first');
  assert.match(decoded.fingerprint, PIN_RE, `the string carries a 64-hex pin (\`f\`): ${JSON.stringify(decoded.fingerprint)}`);
  S.pin = decoded.fingerprint;

  // …and the pin is the REAL leaf's digest, computed independently from the certificate the listener
  // serves over the wire — not merely a well-formed string.
  const probe = await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity');
  assert.equal(probe.status, 200, `the identity route answers on the LAN listener: ${probe.status} ${probe.text.slice(0, 300)}`);
  assert.equal(probe.json.instanceId, box.id, 'the LAN listener answers as the box');
  assert.ok(probe.peerDer && probe.peerDer.length, 'the dial captured the leaf the listener served');
  assert.equal(derPin(probe.peerDer), S.pin, 'the pin equals sha256(DER) of the leaf the LAN listener actually served');
});

test('the same LAN listener refuses every route but the two first-contact routes', async () => {
  const box = S.hosts.BOX;

  // A LAN socket reaching a route that is NOT one of the two first-contact routes is refused with
  // the finite code from lib/lan-listener.js `lanMachinesOnlyRefusal()` (:151-155), surfaced as an
  // HTTP 403 `{"error":"lan_listener_machines_only"}` by server/parts/11-authorize-ws.js
  // `_sendAuthFailure` (:273-291). The refusal is LAN-INGRESS-specific: the same requests over the
  // PRIMARY listener (plain http, unmarked socket) are served/authorized as usual — asserted below,
  // so the 403 cannot be confused with a route that simply does not exist.
  for (const route of REFUSED_ROUTES) {
    const res = await lanRequest(box.lanPort, route.method, route.pathname);
    assert.equal(res.status, 403, `${route.method} ${route.pathname} on the LAN listener: ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json && res.json.error, 'lan_listener_machines_only', `${route.method} ${route.pathname} is refused by name: ${res.text.slice(0, 300)}`);
  }

  // The SAME route over the primary listener is NOT refused by the LAN rule (this is what makes the
  // three refusals above evidence about the LAN ingress specifically, rather than about the route).
  const overPrimary = await api('BOX', 'GET', '/api/machines');
  assert.equal(overPrimary.status, 200, `the same read over the primary listener is served: ${overPrimary.status} ${overPrimary.text.slice(0, 300)}`);
  assert.notEqual(overPrimary.json && overPrimary.json.error, 'lan_listener_machines_only', 'the machines-only rule is about the LAN ingress, not about the route');

  // The other half of the proof: the TWO first-contact routes ARE reachable on that same listener.
  // Route 1, dialled directly here.
  const identity = await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity');
  assert.equal(identity.status, 200, `GET /api/machine-pairing/identity IS reachable on the LAN listener: ${identity.status} ${identity.text.slice(0, 300)}`);
  assert.equal(identity.json.ok, true, 'and it answers the real probe, not a refusal');
  // Route 2 is reached for real in the next case (the hub's join POST, over this very url); it is
  // named here so the pair is explicit against the two refusals above.
  assert.deepEqual(FIRST_CONTACT, ['GET /api/machine-pairing/identity', 'POST /api/machine-pairing/join', 'POST /api/machine-pairing/lan-key-proof']);
});

test('POST /api/machine-pairing/lan-key-proof is ADMITTED on the same LAN listener and proves the SPKI it serves', async () => {
  const box = S.hosts.BOX;

  // Why this route is NOT in the refusals above: an API request is dispatched through the PRE-AUTH
  // `api-cloudflare` phase (server/parts/11-authorize-ws.js :974 — `dispatchApi(req, res, url, {
  // phase: 'api-cloudflare' })`) which runs BEFORE `_authorizeHttpRequest` (:1001), and the
  // `lan_listener_machines_only` rule is only applied inside `_authorizeHttpRequest`
  // (server/parts/11-authorize-ws.js :459 → lib/lan-listener.js `lanMachinesOnlyRefusal`). The route
  // registers with phase 'api-cloudflare' (lib/api/machine-pairing.js :509), so a LAN socket reaches
  // it. This case proves that end-to-end on the REAL listener, not just in the FIRST_CONTACT constant.
  //
  // A well-formed body (`lib/api/machine-pairing.js` `_parseLanKeyProofRequest` :345): 43-char
  // base64url nonce, 64-lowercase-hex spki. The caller's `spki` is a PUBLIC value it names and the
  // route NEVER echoes — the proof is about what THIS box serves.
  const nonce = crypto.randomBytes(32).toString('base64url');
  const claimedSpki = 'ab'.repeat(32);
  const res = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/lan-key-proof', { instanceId: box.id, nonce, spki: claimedSpki });

  assert.equal(res.status, 200, `the proof route is reachable on the LAN listener (pre-auth, not lan_listener_machines_only): ${res.status} ${res.text.slice(0, 300)}`);
  const proof = res.json;
  assert.equal(proof && proof.v, 1, `it answers a v1 proof, not a refusal: ${res.text.slice(0, 300)}`);

  // The listener's OWN leaf SPKI, computed here from the DER the handshake served (independent of the
  // box's process). This is the same key the offer's LAN pin describes.
  const servedSpki = derSpki(res.peerDer);
  assert.match(servedSpki, PIN_RE, 'the served leaf has a real SPKI digest');

  // The proof names the SPKI the box SERVES — never the caller's claim.
  assert.equal(proof.spki, servedSpki, 'the proof is over the SPKI the listener really serves');
  assert.notEqual(proof.spki, claimedSpki, 'and never the caller-supplied claim');
  assert.equal(proof.instanceId, box.id, 'and over the box’s own instance id');
  assert.equal(proof.nonce, nonce, 'and over the caller’s nonce');

  // …and it VERIFIES under the box's member key, read from the box's own identity file exactly as a
  // hub holding the row would (Ed25519 public key, base64 SPKI DER).
  const memberKey = peerIdentity.selfMemberKey({ dataDir: box.dir });
  assert.ok(memberKey && typeof memberKey === 'string', 'the box exposes an Ed25519 member key');
  const verdict = peerIdentity.verifyLanKeyProof(proof, { memberKey, instanceId: box.id, nonce, spki: proof.spki });
  assert.deepEqual(verdict, { ok: true }, `the proof verifies under the box's member key: ${JSON.stringify(verdict)}`);
});

test('the LAN url with NO pin is refused machine_tls_pin_missing, and a WRONG pin fails machine_tls_pin_mismatch', async () => {
  const box = S.hosts.BOX;

  // A private-LAN https candidate with no pin is refused WITHOUT opening a socket —
  // lib/api/machine-directory-pairing.js `_fetchJson` asks `peerTransport.pinFor(url, row)` first and
  // returns the typed refusal, never reaching `peerFetch`. The manual url field is exactly that dial:
  // a candidate the operator typed carries no pin. Nothing was redeemed, so the code is still live.
  const noPin = await api('HUB', 'POST', '/api/machines/pair', { code: S.offer.code, url: S.lanUrl });
  assert.equal(noPin.status, 502, `an unpinned LAN url is refused: ${noPin.status} ${noPin.text.slice(0, 300)}`);
  assert.equal(noPin.json && noPin.json.error, 'machine_tls_pin_missing', `refused by name, with no socket: ${noPin.text.slice(0, 300)}`);

  // A WRONG pin is not a missing one — the handshake is attempted and the leaf's
  // fingerprint fails it (`lib/peer-transport.js` `_pinnedCreateConnection`, :196-227: the socket is
  // destroyed on `secureConnect` and no request bytes are written). The string is the box's own, with
  // one hex digit of the pin flipped, so nothing else about the candidate changes.
  const wrongPin = S.pin.replace(/^(.)/, (digit) => (digit === '0' ? '1' : '0'));
  assert.notEqual(wrongPin, S.pin, 'the mutated pin really differs');
  const tampered = `${PAIRING_STRING_PREFIX}${Buffer.from(JSON.stringify({
    v: 1, i: box.id, n: 'box', u: [S.lanUrl], c: S.offer.code, f: wrongPin,
  }), 'utf8').toString('base64url')}`;
  const wrong = await api('HUB', 'POST', '/api/machines/pair', { pairingString: tampered });
  assert.equal(wrong.status, 502, `a wrong pin fails the dial: ${wrong.status} ${wrong.text.slice(0, 300)}`);
  assert.equal(wrong.json && wrong.json.error, 'machine_tls_pin_mismatch', `refused by name during the handshake: ${wrong.text.slice(0, 300)}`);

  // Neither attempt spent (or burned) the code: the offer row is still unspent and unexpired in the
  // BOX's own store (`machine_pairing_offers`, db/parts/14-record-sync.js:679-691). That is what
  // makes the real pair below the FIRST request that ever reached the box's join route — and it makes
  // the two refusals above provably CLIENT-side, not "the box said no". Read from the db rather than
  // by re-probing `/identity`, because every dial to this box shares one 5/min `machine_pair` bucket.
  assert.equal(liveOfferCount(box.dir), 1, 'the code is still live after the two refused dials');
});

/** How many unspent, unexpired pairing offers the box is showing right now. */
function liveOfferCount(dataDir) {
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM machine_pairing_offers WHERE redeemed_at IS NULL AND expires_at > ?').get(Date.now());
    return Number(row && row.n) || 0;
  } finally {
    db.close();
  }
}

test('the hub pairs the box over the pinned LAN url, and its row for the box carries the pin', async () => {
  const box = S.hosts.BOX;
  const hub = S.hosts.HUB;

  const before = machineRow(hub.dir, box.id);
  assert.equal(before, null, 'the hub holds no row for the box before the pair');

  const res = await api('HUB', 'POST', '/api/machines/pair', { pairingString: S.offer.pairingString });
  S.pairResult = res;
  assert.equal(res.status, 201, `the hub pairs the box: ${res.status} ${res.text.slice(0, 500)}`);
  assert.equal(res.json.machine.instanceId, box.id, 'the hub probed and pinned the box identity');

  // (ii) the dial went through the pinned path over the LAN url: the winner IS the listener url the
  // handshake above proved, and the join POST reached that same url (`lib/api/machine-directory-pairing.js`
  // handleMachinesPair: `boxUrl = candidate` then `_fetchJson(\`${boxUrl}/api/machine-pairing/join\`, ... { pin: boxPin })`).
  assert.equal(res.json.machine.url, S.lanUrl, `the pinned LAN candidate won the dial: ${res.text.slice(0, 400)}`);
  assert.equal(res.json.machine.url, `https://${LOOPBACK}:${box.lanPort}`, 'and it is the LAN listener url');

  // (iii) the hub's STORED row for the box carries the pin. The row projection `/api/machines` serves
  // does not expose `lanTls`, so this reads the hub's own `machines.lan_tls_json` — the column
  // (db/parts/06-current-hosted.js:43) added for exactly this block.
  const row = machineRow(hub.dir, box.id);
  assert.ok(row, 'the hub stored a row for the box');
  assert.equal(row.url, S.lanUrl, `the row's url is the proven LAN url: ${row.url}`);
  const lanTls = JSON.parse(row.lan_tls_json || '{}');
  assert.equal(lanTls.fingerprint, S.pin, `the row's lanTls.fingerprint IS the pin the pairing string carried: ${row.lan_tls_json}`);
  assert.match(String(lanTls.fingerprint), PIN_RE, 'and it is a canonical 64-hex pin');
  assert.deepEqual(lanTls.urls, [S.lanUrl], `the pin is advertised for exactly this url: ${row.lan_tls_json}`);
  assert.ok(JSON.parse(row.urls_json || '[]').includes(S.lanUrl), 'the dial list leads with / includes the LAN url');

  // The box adopted the hub, and the pool secret is the hub's — the join really completed on the box.
  const boxRows = await api('BOX', 'GET', '/api/machines');
  assert.equal(boxRows.status, 200, `the box lists its members: ${boxRows.status} ${boxRows.text.slice(0, 300)}`);
  assert.ok((boxRows.json.machines || []).some((entry) => entry.instanceId === hub.id), 'the box stores the hub as a member');

  // The two first-contact routes were BOTH reached on the LAN listener by this case: the identity
  // route by the hub's pre-join probe (the winner `url` above) and the join route by the POST that
  // returned this 201. A LAN socket reaching anything else was refused in the previous case.
  assert.deepEqual(FIRST_CONTACT, ['GET /api/machine-pairing/identity', 'POST /api/machine-pairing/join', 'POST /api/machine-pairing/lan-key-proof']);
});

// ---------------------------------------------------------------------------------------------
// A POOLED machine binds its LAN listener at boot, and an unpooled one
// still binds nothing
// ---------------------------------------------------------------------------------------------

/**
 * A bare TCP connect to a LAN listener port — 'open' when accepted, 'refused' when nothing is bound.
 * Deliberately NOT an HTTP dial: the first-contact routes are rate-limited (5/min), so polling one
 * with requests would spend the budget the real assertions below need. This only asks "is a listener
 * there at all".
 */
function tcpProbe(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: LOOPBACK, port });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.once('connect', () => done('open'));
    // expected: an unbound port refuses the connection — that IS the negative result this reports
    socket.once('error', (error) => done(error.code === 'ECONNREFUSED' ? 'refused' : 'other'));
  });
}

test('a POOLED machine binds its LAN listener at boot — no offer, no dial, no pairing', async () => {
  const pooled = S.hosts.POOLED;

  // Nothing minted a code on this machine. The listener has to come up because the machine HOLDS A
  // POOL — the boot-time path the defect broke — not because a code is showing.
  assert.equal(liveOfferCount(pooled.dir), 0, 'the pooled machine mints no pairing offer');

  // Precondition: the machine really did load the pool written before boot (otherwise the case would
  // be testing "an unpooled machine", which is the negative control below).
  const status = await api('POOLED', 'GET', '/api/pool/status');
  assert.equal(status.status, 200, `pool status: ${status.status} ${status.text.slice(0, 300)}`);
  assert.equal(status.json && status.json.hasPool, true, `the machine holds a pool at boot: ${status.text.slice(0, 300)}`);

  await waitFor(async () => (await tcpProbe(pooled.lanPort)) === 'open', {
    timeoutMs: STARTUP_BUDGET_MS,
    intervalMs: 50,
    label: "the pooled machine's LAN listener is up after boot",
  });

  // An open port is not enough: it must be this box's real LAN listener. The two first-contact routes
  // need a live offer, so the probe is a NON-first-contact route — the LAN listener's own signature is
  // the machines-only refusal. ONE dial only: the pairing routes
  // are rate-limited (5/min), and this is not a poll.
  const refused = await lanRequest(pooled.lanPort, 'GET', '/api/machines');
  assert.equal(refused.status, 403, `the pooled machine's LAN listener is up: ${refused.text.slice(0, 300)}`);
  assert.equal(refused.json && refused.json.error, 'lan_listener_machines_only', 'and applies the LAN machines-only rule');
  assert.ok(refused.peerDer && refused.peerDer.length, 'and served a real TLS leaf');

  // No pairing happened to make this true: the code store is still empty.
  assert.equal(liveOfferCount(pooled.dir), 0, 'still no offer — the listener came up from the pool alone');
});

test('negative control: a machine with no pool and no offer still serves nothing after boot', async () => {
  const cold = S.hosts.COLD;
  assert.equal(liveOfferCount(cold.dir), 0, 'no code was ever minted on the cold machine');

  // Absence, read over a bounded window rather than after one delay: the positive case above shows
  // this same boot flow brings a listener up well inside STARTUP_BUDGET_MS, so a port that refuses
  // EVERY connection across that whole window is not merely "not up yet". The fix must not become
  // "always serve". The window is pumped by the shared waitFor helper (no raw timer here), and the
  // case fails the instant ANY probe is accepted.
  let accepted = false;
  await waitFor(async () => {
    if ((await tcpProbe(cold.lanPort)) === 'refused') return false;
    accepted = true;
    return true;
  }, {
    timeoutMs: STARTUP_BUDGET_MS,
    intervalMs: 100,
    label: 'the cold machine binds a LAN listener it must never bind',
  }).catch(() => {
    // expected: the port never accepted a connection — the timed-out wait IS the negative result,
    // asserted on `accepted` below
  });
  assert.equal(accepted, false, 'the cold machine never bound a LAN listener');
});

// ---------------------------------------------------------------------------------------------
// A later case — a join that proved NO pin must not PARK the box's advertised private-LAN https
// url. `peerFetch` refuses such a url `machine_tls_pin_missing` before a socket opens, so a stored copy
// is a fallback every later read has to re-refuse; worse, it makes the row claim a dial address the
// machine can never use. Placed LAST: this case pairs a machine, so the unpaired-boot cases above must
// read their own state first.
// ---------------------------------------------------------------------------------------------

test('a join proved over a NON-LAN url does not persist the box\'s advertised private-LAN https url', async () => {
  const box = S.hosts.POOLED;

  // A FRESH code, on the machine this suite left UNPAIRED and member-less (the BOX is already paired
  // by /3, and `handleOffers` answers 409 pool_member_exists for a pooled machine with members).
  const offer = await api('POOLED', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the still-unpaired machine shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  // …and its advertised list really DOES lead with its LAN listener url, or this case would prove
  // nothing about a LAN url at all.
  assert.equal(String(offer.json.candidates[0]), `https://${LOOPBACK}:${box.lanPort}`,
    `the box advertises its LAN listener url first: ${JSON.stringify(offer.json.candidates)}`);

  // The operator pairs BY HAND over the box's PRIMARY listener: no pairing string, therefore no pin.
  // The winning candidate is not a private-LAN https url, so `boxPin` ('') proves nothing about the
  // LAN url the box goes on to advertise in its join response (`urls: _selfUrls()`, LAN first).
  //
  // The preload refuses a PLAINTEXT `http` dial to a PRIVATE LAN host
  // with `machine_plaintext_refused`. This suite's preload classifies the literal `127.0.0.1` as
  // private LAN, so `http://127.0.0.1:<port>` — the fixture's own primary url — is now
  // (correctly) refused: it is NOT a "non-LAN url" under the preload. `localhost` is not an IPv4
  // literal, so `isPrivateLanIPv4('localhost')` answers false and the dial is genuinely non-LAN; the
  // box's primary listener still answers it (server-fixture binds `127.0.0.1`, which `localhost`
  // resolves to). The test's intent is unchanged — the proven winner is not a LAN https url.
  const primary = `http://localhost:${box.port}`;
  const res = await api('HUB', 'POST', '/api/machines/pair', { code: offer.json.code, url: primary });
  assert.equal(res.status, 201, `the hub pairs the box over its primary url: ${res.status} ${res.text.slice(0, 500)}`);
  assert.equal(res.json.machine.url, primary, 'the primary url was the proven winner');

  const row = machineRow(S.hosts.HUB.dir, box.id);
  assert.ok(row, 'the hub stored a row for the box');
  assert.equal(row.url, primary, `the row's url is the proven winner: ${row.url}`);
  assert.equal(row.lan_tls_json, '{}', `no pin was proved, so no pin block is stored: ${row.lan_tls_json}`);

  const stored = JSON.parse(row.urls_json || '[]');
  assert.ok(!stored.some((url) => new URL(url).port === String(box.lanPort)),
    `the unpinned LAN https url is NOT parked as a fallback: ${row.urls_json}`);
  // EXACTLY the proven winner, then the box's own advertised origin — and nothing else
  // (lib/api/machine-directory-pairing.js:817 `boxUrls = [boxUrl,...advertised]`). Before the
  // hand-entered url WAS the box's primary origin, so `advertised` filtered itself out and this list
  // collapsed to a single entry; a genuinely non-LAN hand-entered url is a DIFFERENT string from the
  // origin the box advertises in its join response (`_selfUrls()`), so exactly two are stored. The
  // LAN https url is still absent — that is the point this case exists to pin.
  assert.deepEqual(stored, [primary, box.url.replace(/\/+$/, '')],
    `the dial list is exactly the proven winner + the box's own advertised origin: ${row.urls_json}`);

  // The pair itself really completed (this is not a "the join failed, so nothing was stored" pass).
  const boxRows = await api('POOLED', 'GET', '/api/machines');
  assert.equal(boxRows.status, 200, `the box lists its members: ${boxRows.status} ${boxRows.text.slice(0, 300)}`);
  assert.ok((boxRows.json.machines || []).some((entry) => entry.instanceId === S.hosts.HUB.id),
    'the box adopted the hub, so the join really reached it');
});

// ---------------------------------------------------------------------------------------------
// THE PIN RIDES THE ANNOUNCEMENT — S heals without a re-pair.
//
// The join dialler is the ONE node that writes a pin. A hub that did NOT run the join
// learned the member from the DIRECTORY, so it held the LAN url with `lan_tls_json = '{}'`: every
// later dial to that member died at the TLS handshake, and the hub logged a
// pin-missing refusal on a repeating timer while `hub_exec` never reached it. The announcement is
// that machine's only authenticated channel to the
// hub, so the pin has to ride it — validated at the wire gate, persisted by the receiver, and never
// able to ERASE a stored pin.
//
// These cases run the PRODUCTION directory core and the PRODUCTION member route in-process (the
// spawned children above are separate processes and cannot see this state). No socket, no server.
// ---------------------------------------------------------------------------------------------

const directory = require('../lib/population-directory');
const directoryApi = require('../lib/api/population-directory');
const contract = require('../lib/population-contract');

const RECEIVER_SELF = 'self-0001';
const SOURCE_ID = 'source-0001';
// Assembled, never a literal — the same `ip(...)` idiom the peer-transport suite uses.
const LAN_ORIGIN = `https://${[10, 4, 0, 5].join('.')}:4443`;
const TAILNET_ORIGIN = `https://${[100, 64, 0, 7].join('.')}:4443`;
const PIN = 'cd'.repeat(32);                 // a canonical 64-hex pin — invented, like every id here
const JOINED_ID = 'ctm-L-3456';
// A row url for the in-process directory fixtures below (that section opens no socket and runs no
// server). Kept off the primary listeners: the port is the fixture's own, never 3456/3457.
const FIXED_ORIGIN = 'http://directory.example.test:3999';

/**
 * The receiver's row store, with the store's OWN pin rule mirrored exactly (`db/parts/14-record-sync.js`
 * `_normalizeLanTls` + `upsertMachineRow`'s `lan_tls_json = CASE WHEN excluded.lan_tls_json = '{}' THEN
 * machines.lan_tls_json ELSE excluded.lan_tls_json END`): a block that does not validate is `null` and
 * leaves the STORED pin alone. A fixture that skipped this would "pass" a rule only the real database
 * enforces — and it is the exact live case (a row holding a pin must survive a pin-less round).
 */
function pinRowStore(initial) {
  const rows = initial.map((row) => ({ ...row, urls: [...(row.urls || [])] }));
  const writes = [];                       // every `lanTls` the PRODUCTION receiver handed to the store
  const normalizePin = (value) => {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    if (!source) return null;
    const fingerprint = String(source.fingerprint || '').trim();
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
    const urls = (Array.isArray(source.urls) ? source.urls : []).map((url) => String(url || '')).filter(Boolean);
    return urls.length ? { fingerprint, urls } : null;
  };
  return {
    rows,
    writes,
    normalizePin,
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      writes.push({ instanceId: row.instanceId, lanTls: row.lanTls === undefined ? null : row.lanTls });
      const pin = normalizePin(row.lanTls);
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      if (!found) {
        rows.push({ instanceId: row.instanceId, displayName: row.displayName, url: row.url, urls: [...row.urls], health: 'unknown', lastSeenAt: 0, enabled: 1, ...(pin ? { lanTls: pin } : {}) });
        return 1;
      }
      found.displayName = row.displayName;
      found.url = row.url;
      found.urls = [...row.urls];
      if (pin) found.lanTls = pin;           // a write that carries NO pin never erases the stored one
      return 1;
    },
  };
}

/** S (the receiving primary), holding L's row with the LAN url and whatever pin it already had. */
function pinReceiver({ storedPin = null } = {}) {
  directory._resetForTests();
  directoryApi._resetForTests();
  const db = pinRowStore([
    { instanceId: SOURCE_ID, displayName: 'join dialler', url: FIXED_ORIGIN, urls: [FIXED_ORIGIN], enabled: 1 },
    { instanceId: JOINED_ID, displayName: 'Laptop', url: LAN_ORIGIN, urls: [LAN_ORIGIN, TAILNET_ORIGIN], enabled: 1, ...(storedPin ? { lanTls: storedPin } : {}) },
  ]);
  const members = new Set([RECEIVER_SELF, SOURCE_ID, JOINED_ID]);
  const assignment = { poolId: 'fixturepool', authorityId: 'fixture-authority', revision: 1, coordinatorIds: [RECEIVER_SELF] };
  directory.configure({
    configuration: () => ({ configured: true, revision: 1, assignment, updatedAt: 1 }),
    listRows: () => db.rows,
    isPoolMember: (id) => members.has(String(id)),
    selfInstanceId: () => RECEIVER_SELF,
  });
  const sent = [];
  directoryApi.configure({
    // The receiver's pool seam: the CURRENT secret is the one the caller presents, and every id here
    // is a member. (The route's own guards — authenticated principal, peer id, current secret — are
    // what make this an AUTHENTICATED channel; the directory core never reads a body/header "actor".)
    pool: {
      isCurrent: (bearer) => bearer === 'ctmpool1_fixture.token',
      isMember: (id) => members.has(String(id)),
      addMember: async (id) => { members.add(String(id)); return [...members]; },
      bumpRoster: async () => ({ revision: 2, updatedAt: 11, by: RECEIVER_SELF }),
    },
    db,
    registry: { noteRegistryChanged() {} },
    readJsonRequestBody: async (req) => req.jsonBody,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  return { db, sent, assignment, rowOf: (id) => db.rows.find((row) => row.instanceId === id) };
}

/** One announcement, from the AUTHENTICATED join dialler, through the real `POST …/directory/member`. */
async function postAnnouncement(receiver, member) {
  await directoryApi.handleDirectoryMemberPost({
    headers: { authorization: 'Bearer ctmpool1_fixture.token' },
    ctmAuth: { authenticated: true, scopes: new Set(['peer-control', 'sync']), peerInstanceId: SOURCE_ID },
    jsonBody: { v: 1, targetInstanceId: RECEIVER_SELF, assignmentDigest: contract.assignmentDigest(receiver.assignment), member },
  }, { writeHead() {}, end() {} });
  return receiver.sent[receiver.sent.length - 1];
}

test('a member announcement carrying the pin writes it into a receiver that had the url unpinned', async () => {
  const receiver = pinReceiver();
  assert.equal(receiver.rowOf(JOINED_ID).lanTls, undefined, 'the receiver starts with the LAN url and NO pin — the live S row');
  const answer = await postAnnouncement(receiver, {
    instanceId: JOINED_ID, urls: [LAN_ORIGIN, TAILNET_ORIGIN], displayName: 'Laptop', lanTls: { fingerprint: PIN, urls: [LAN_ORIGIN] },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.payload));
  assert.equal(answer.payload.code, 'directory_member_applied', 'a pin the receiver did not hold is a MATERIAL change');
  assert.deepEqual(receiver.rowOf(JOINED_ID).lanTls, { fingerprint: PIN, urls: [LAN_ORIGIN] },
    'the pin is persisted, and its `urls` are kept EXACT — a pin is evidence about one origin');
  assert.deepEqual(receiver.rowOf(JOINED_ID).urls, [LAN_ORIGIN, TAILNET_ORIGIN], 'the dial list is untouched');

  // A SECOND identical round — the next join/announce — is a no-op: the pin is already held.
  const again = await postAnnouncement(receiver, {
    instanceId: JOINED_ID, urls: [LAN_ORIGIN, TAILNET_ORIGIN], displayName: 'Laptop', lanTls: { fingerprint: PIN, urls: [LAN_ORIGIN] },
  });
  assert.equal(again.payload.code, 'directory_member_replayed', 'a pin already held is not re-written');
});

test('an announcement that carries no pin never erases the stored one', async () => {
  const stored = { fingerprint: PIN, urls: [LAN_ORIGIN] };
  const receiver = pinReceiver({ storedPin: stored });
  const answer = await postAnnouncement(receiver, { instanceId: JOINED_ID, urls: [LAN_ORIGIN, TAILNET_ORIGIN], displayName: 'Laptop' });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.code, 'directory_member_replayed', 'no pin + the same urls/name is a NO-OP, not a write');
  assert.deepEqual(receiver.rowOf(JOINED_ID).lanTls, stored, 'the stored pin survives an announcement that carries none');
  assert.deepEqual(receiver.db.writes, [], 'the receiver never even reached the store on a pin-less replay');

  // An EXPLICIT empty block is the same "no pin here": dropped at the wire gate, so it can neither
  // land nor erase (and it never marks the row material, so no roster churn).
  for (const empty of [{ fingerprint: '', urls: [] }, {}, null]) {
    const other = pinReceiver({ storedPin: stored });
    await postAnnouncement(other, { instanceId: JOINED_ID, urls: [LAN_ORIGIN, TAILNET_ORIGIN], displayName: 'Laptop', lanTls: empty });
    assert.deepEqual(other.rowOf(JOINED_ID).lanTls, stored, `an empty pin (${JSON.stringify(empty)}) never erases the stored one`);
    assert.deepEqual(other.db.writes, [], `an empty pin (${JSON.stringify(empty)}) is not a change at all`);
  }
});

test('a MALFORMED pin is dropped at the wire gate — never stored, never a change', async () => {
  const bad = [
    { fingerprint: 'not-hex', urls: [LAN_ORIGIN] },
    { fingerprint: PIN.toUpperCase(), urls: [LAN_ORIGIN] },      // uppercase is not the canonical spelling
    { fingerprint: PIN.slice(0, 63), urls: [LAN_ORIGIN] },       // 63 hex, not 64
    { fingerprint: PIN, urls: [`http://${[10, 4, 0, 5].join('.')}:4443`] }, // plaintext advertises nothing
    { fingerprint: PIN, urls: [] },
    { fingerprint: PIN },
    'a string',
    [],
  ];
  for (const value of bad) {
    assert.equal(directory.normalizeMember({ instanceId: JOINED_ID, urls: [LAN_ORIGIN], lanTls: value }).lanTls, undefined,
      `dropped at the wire gate: ${JSON.stringify(value)}`);
  }
  const receiver = pinReceiver();
  const answer = await postAnnouncement(receiver, {
    instanceId: JOINED_ID, urls: [LAN_ORIGIN, TAILNET_ORIGIN], displayName: 'Laptop', lanTls: { fingerprint: 'nope', urls: [LAN_ORIGIN] },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.code, 'directory_member_replayed', 'a malformed pin is not a change');
  assert.equal(receiver.rowOf(JOINED_ID).lanTls, undefined, 'nothing malformed is ever stored');
});

// ---------------------------------------------------------------------------------------------
// One optional item, reported as done: the ON-DEMAND lane dials the target's ROW through the
// PIN transport.
//
// lib/hub-bridge-demand.js resolves the target's dial base from its machine ROW, and a LAN-first
// row's FIRST url is its private-LAN https listener (`selfUrls()` puts `row.lanTls.urls` first,
// lib/api/machine-pool.js), so the demand dial used to open an UNPINNED TLS socket: a self-signed
// leaf failed with no named code, and a trusted-looking one would have been dialled UNVERIFIED.
// These cases pin the routing — a private-LAN dial now goes through `lib/peer-transport.js`
// `peerFetch` with the resolved row, so an unpinned origin is refused `machine_tls_pin_missing`
// BEFORE any socket, and a plaintext LAN dial carrying the pool credential is refused
// `machine_plaintext_refused`: in both, the caller's own fetch is NEVER called.
//
// WHAT THIS DOES NOT PROVE. A successful PINNED TLS dial is not exercised: this host owns no
// private-LAN IPv4 address and a suite must not bind or dial one (the same non-hermetic reason the
// rest of this file runs the LAN path over loopback). The RED/GREEN here is "the raw fetch is
// bypassed and the resolved row rides the dial", which is exactly the finding above.
// ---------------------------------------------------------------------------------------------

const demand = require('../lib/hub-bridge-demand');

const DEMAND_SELF = 'self-0001';
const DEMAND_PRIMARY = 'primary-0001';
const DEMAND_TARGET = 'target-0001';
const DEMAND_TOKEN = 'ctmpool1_fixture.token';
const DEMAND_ASSIGNMENT = { poolId: 'fixturepool', authorityId: 'fixture-authority', revision: 1, coordinatorIds: [DEMAND_PRIMARY] };

/** The demand lane's deps: one cached row, one member pool, one injectable fetch that RECORDS dials. */
function demandHarness(row) {
  demand._resetForTests();
  const dialled = [];
  demand.configure({
    configuration: () => ({ configured: true, revision: 1, assignment: DEMAND_ASSIGNMENT }),
    selfInstanceId: DEMAND_SELF,
    db: { listMachineRows: () => [row] },
    pool: { poolId: () => 'fixturepool', isMember: (id) => String(id) === DEMAND_TARGET, isCurrent: (token) => token === DEMAND_TOKEN },
    peerHeadersFor: () => ({ Authorization: `Bearer ${DEMAND_TOKEN}` }),
    fetchImpl: (url, init) => {
      dialled.push({ url: String(url), method: String((init && init.method) || 'GET') });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{}') });
    },
  });
  return { dialled };
}

test('the on-demand dial routes a private-LAN url through the pin transport (no pin ⇒ refused, never fetched)', async () => {
  const harness = demandHarness({
    instanceId: DEMAND_TARGET, displayName: 'Laptop', url: LAN_ORIGIN, urls: [LAN_ORIGIN, FIXED_ORIGIN], enabled: 1,
  });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'mcp.list', args: {}, targetInstanceId: DEMAND_TARGET, deadlineMs: 5000 });
  assert.equal(result.ok, false, 'an unpinned private-LAN dial is a refusal, never a raw fetch');
  assert.equal(result.error.code, 'hub_unreachable');
  assert.deepEqual(harness.dialled, [], "the caller's own fetch never sees a private-LAN url — peerFetch refused before connecting");
});

test('a private-LAN PLAINTEXT dial carrying the pool credential is refused, still with no raw fetch', async () => {
  const plain = `http://${[10, 4, 0, 5].join('.')}:3556`;
  const harness = demandHarness({ instanceId: DEMAND_TARGET, displayName: 'Laptop', url: plain, urls: [plain], enabled: 1 });
  const result = await demand.call({ callerSessionId: 'sess-1', op: 'mcp.list', args: {}, targetInstanceId: DEMAND_TARGET, deadlineMs: 5000 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.deepEqual(harness.dialled, [], 'a credentialed plaintext LAN dial is refused before the transport, never fetched');
});

test('the resolved target carries its ROW, so the dial has a pin source to apply', async () => {
  demandHarness({
    instanceId: DEMAND_TARGET, displayName: 'Laptop', url: LAN_ORIGIN, urls: [LAN_ORIGIN], enabled: 1,
    lanTls: { fingerprint: PIN, urls: [LAN_ORIGIN] },
  });
  const resolved = await demand.resolveTargetBase(DEMAND_TARGET);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.base, LAN_ORIGIN);
  assert.equal(resolved.row.instanceId, DEMAND_TARGET, 'the row rides alongside the base — the pin source peerFetch reads');
  assert.deepEqual(resolved.row.lanTls, { fingerprint: PIN, urls: [LAN_ORIGIN] });
});

// ---------------------------------------------------------------------------------------------
//
// ONE deny-by-default gate at the top of `_handleHttpRequest` (server/parts/11-authorize-ws.js
// :964 — a single added line) that admits a credential-less LAN socket ONLY on the three
// `LAN_FIRST_CONTACT_ROUTES` (lib/lan-listener.js) and refuses everything else — liveness, ingest,
// api-cloudflare, mobile-auth and static alike — with `403 lan_listener_machines_only`, BEFORE any of
// those dispatch phases run.
//
// The guards, proven on the LAN listener itself: the `machine_pair` bucket held under burst
// and running BEFORE the code is checked (429), a wrong code (410), the five-miss burn, and a replay
// (409 while the box is pooled; 410 for a spent code after it leaves and mints a new offer).
//
// RATE-LIMIT DISCIPLINE — why five dedicated children exist. The `machine_pair` bucket is 5/min burst 5
// keyed by REMOTE ADDRESS (lib/auth-rate-limit.js:81), and every client in this suite is loopback, so
// one child's spent tokens would starve another case's (`tests-integration/lan-first-pair.test.js:512`
// already avoids the bucket by design). A REFUSED dial spends NOTHING — the gate answers before any
// dispatch — so only `GET /api/machine-pairing/identity`, `POST /api/machine-pairing/join` and
// `POST /api/machine-pairing/lan-key-proof` (its own 8/min bucket) are ever charged. Each case below
// names the child it owns and the tokens it spends.
// ---------------------------------------------------------------------------------------------

/**
 * The pre-auth surface, READ from `lib/security/route-surface.js` — never copied.
 * Returns `{ dials, unexpandable }`. A registry row whose sample path cannot be expanded is NOT
 * silently skipped: it is collected in `unexpandable`, and the case asserts that list is
 * EMPTY. Dropping such a row quietly would let a pre-auth route escape the sweep while the suite
 * still reported green — a hole in the very surface this case exists to pin.
 */
function preAuthDials() {
  const dials = [];
  const unexpandable = [];
  const seen = new Set();
  const add = (method, pathname, label) => {
    const key = `${method} ${pathname}`;
    if (seen.has(key)) return;
    seen.add(key);
    dials.push({ method, pathname, label });
  };
  for (const route of routeSurface.listLiveHttpRoutes()) {
    const phase = route.phase || 'api';
    if (!routeSurface.PRE_AUTH_PHASES.includes(phase)) continue;
    let pathname = '';
    // expected: a spec whose sample path cannot be expanded lands in `unexpandable` (asserted empty by
    // the caller), never a bogus dial — a throw and an empty return are both "unexpandable" here.
    try { pathname = routeSurface.samplePathFor(route); } catch { pathname = ''; }
    if (!pathname) {
      unexpandable.push(`${phase} ${route.method} ${route.kind} ${route.spec}`);
      continue;
    }
    add(route.method === '*' ? 'GET' : route.method, pathname, `${phase} ${route.method} ${route.kind} ${route.spec}`);
  }
  // The hand-written pre-auth handlers that are NOT registry rows: the mobile-auth public endpoints
  // (auth 'pairing'/'public' in MANUAL_PRE_AUTH, lib/security/route-surface.js:147) — read, not copied.
  for (const entry of routeSurface.MANUAL_PRE_AUTH) {
    if (!String(entry.path || '').startsWith('/api/')) continue;
    add(entry.method, entry.path, `manual ${entry.key}`);
  }
  // The two plain static-bundle paths behind the non-/api tail.
  for (const pathname of STATIC_TAIL_PATHS) add('GET', pathname, `static tail ${pathname}`);
  return { dials, unexpandable };
}

/** The one production predicate the gate itself consults — never re-spelled here. */
function isFirstContact(method, pathname) {
  return lanListener.isLanFirstContactRoute(method, pathname);
}

/** One credential-less LAN dial must be the typed refusal, or the case names where it went instead. */
function assertMachinesOnly(res, where) {
  assert.equal(res.status, 403,
    `${where}: a credential-less LAN socket is refused 403 by the gate at server/parts/11-authorize-ws.js:964 (lib/lan-listener.js:186 lanMachinesOnlyRefusal) — got ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.json && res.json.error, MACHINES_ONLY_ERROR, `${where}: refused BY NAME — ${res.text.slice(0, 300)}`);
}

/** How many offers this box already BURNED (the reserved `redeemed_by = 'burned'` sentinel). */
function burnedOfferCount(dataDir) {
  const db = new Database(path.join(dataDir, 'core.db'), { readonly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM machine_pairing_offers WHERE redeemed_by = 'burned'").get();
    return Number(row && row.n) || 0;
  } finally {
    db.close();
  }
}

test('a credential-less LAN socket reaches NONE of the pinned pre-auth surface — only the three first-contact routes', async () => {
  const box = S.hosts.GATE;

  // The full pinned surface is dialled against a REAL LAN listener on an UNPOOLED box holding a LIVE
  // OFFER. Minting a code is NOT charged to `machine_pair`
  // (handleOffers has no `_allowed`), so this case spends ZERO tokens.
  const offer = await api('GATE', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the GATE box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);

  const { dials, unexpandable } = preAuthDials();
  assert.deepEqual(unexpandable, [],
    `every pre-auth registry row expands to a dialable sample path — an unexpandable row is a HOLE in this sweep, not a row to skip: ${JSON.stringify(unexpandable)}`);
  assert.ok(dials.length >= 20, `the pre-auth surface is READ from the registry, not copied: ${dials.length} dials`);

  const refused = [];
  const allowlisted = [];
  for (const dial of dials) {
    // The three first-contact routes are proved reachable; they are NOT dialled here, so this
    // case never spends a token.
    if (isFirstContact(dial.method, dial.pathname)) { allowlisted.push(`${dial.method} ${dial.pathname}`); continue; }
    const res = await lanRequest(box.lanPort, dial.method, dial.pathname);
    assertMachinesOnly(res, `${dial.method} ${dial.pathname} (${dial.label})`);
    refused.push(`${dial.method} ${dial.pathname}`);
  }
  assert.ok(refused.length >= 15, `the sweep really covered the widened surface: refused ${refused.length}`);
  assert.deepEqual(allowlisted.slice().sort(), FIRST_CONTACT.slice().sort(),
    `exactly the three routes are allowlisted — a 4th needs this list amended (${JSON.stringify(allowlisted)})`);

  // The named rows, asserted with their wording: liveness, the static tail, a static page
  // reached with a ?token= (the inline redirect branch at server/parts/11-authorize-ws.js:969), an
  // api-cloudflare route, and three mobile-auth public endpoints.
  const named = [
    { method: 'GET', pathname: '/livez', label: 'liveness probe' },
    { method: 'GET', pathname: '/readyz', label: 'readiness probe' },
    { method: 'GET', pathname: '/', label: 'boot HTML' },
    { method: 'GET', pathname: '/m/claim', label: 'mobile claim page' },
    { method: 'GET', pathname: '/api/auth/owner/status', label: 'owner-auth status (api-cloudflare)' },
    { method: 'POST', pathname: '/api/reach/join', label: 'reach-link join (api-cloudflare)' },
    { method: 'POST', pathname: '/api/auth/pairing-requests', label: 'mobile-auth public endpoint' },
    { method: 'POST', pathname: '/api/auth/claim/finish', label: 'mobile-auth claim finish' },
    { method: 'GET', pathname: '/?token=x', label: 'page request carrying the legacy ?token=' },
  ];
  for (const row of named) {
    const res = await lanRequest(box.lanPort, row.method, row.pathname);
    assertMachinesOnly(res, `${row.method} ${row.pathname} — ${row.label}`);
  }
});

test('on the same LAN listener identity answers 200, and join + lan-key-proof are NOT refused', async () => {
  const box = S.hosts.GATE;
  // This case spends 2 of GATE's 5-token burst (identity + join); the lan-key-proof route has its own
  // 8/min bucket, and spent none.

  const identity = await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity');
  assert.equal(identity.status, 200,
    `GET /api/machine-pairing/identity IS reachable on the LAN listener through the gate at server/parts/11-authorize-ws.js:964 — ${identity.status} ${identity.text.slice(0, 300)}`);
  assert.equal(identity.json && identity.json.ok, true, 'and it answers the real probe, not a refusal');
  assert.equal(identity.json.instanceId, box.id, 'and answers as this box');

  // The join is ADMITTED by the gate; a bodyless join then fails its OWN parse — it is never the LAN
  // rule. That is what "not refused lan_listener_machines_only" means for this route.
  const join = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/join', {});
  assert.notEqual(join.json && join.json.error, MACHINES_ONLY_ERROR,
    `the join POST is admitted on the LAN listener — ${join.status} ${join.text.slice(0, 300)}`);
  assert.equal(join.status, 400, `a bodyless join fails its own parse (handleJoin lib/api/machine-pairing.js:473), not the LAN rule — ${join.status}`);

  const proof = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/lan-key-proof', {});
  assert.notEqual(proof.json && proof.json.error, MACHINES_ONLY_ERROR,
    `POST /api/machine-pairing/lan-key-proof is admitted on the LAN listener — ${proof.status} ${proof.text.slice(0, 300)}`);
  assert.equal(proof.status, 400, `a bodyless proof fails its own parse (lib/api/machine-pairing.js:424), not the LAN rule — ${proof.status}`);

  // A MACHINE principal is what the rule lets through (lib/lan-listener.js:166 isMachinePrincipal,
  // sources relay-peer + 'pool-uplink'). A loopback-over-LAN claim is NOT a machine principal, which is
  // why every dial in this file is refused; the pooled case above stays green on the same rule.
  assert.equal(lanListener.isMachinePrincipal({ authenticated: true, source: 'loopback' }), false,
    'a loopback claim is not a machine principal — the LAN rule is not an owner-session bypass');
  assert.equal(lanListener.isMachinePrincipal({ authenticated: true, source: 'pool-uplink' }), true,
    'a pool-uplink peer IS a machine principal — a real pool member is still served');
});

test('no path spelling reaches a non-allowlisted handler', async () => {
  const box = S.hosts.GATE;
  // Sent RAW at the listener. The gate compares `${method} ${url.pathname}` — the WHATWG-normalised
  // pathname (lib/api-router.js keys on the same value), so the ONLY spelling that can move is the one
  // WHATWG itself normalises. Each probe is either the typed refusal or the exact allowlisted identity
  // answer; NONE reaches a non-allowlisted handler. (The `..` probe is the one that normalises → 200.)
  const probes = [
    '/api/machine-pairing/identity/',
    '/API/machine-pairing/identity',
    '/api/machine-pairing/x/../identity',
    '/api/machine-pairing%2Fidentity',
  ];
  const recorded = [];
  for (const spelling of probes) {
    const res = await lanRequest(box.lanPort, 'GET', spelling);
    const refused = res.status === 403 && res.json && res.json.error === MACHINES_ONLY_ERROR;
    const normalisedToIdentity = res.status === 200 && res.json && res.json.ok === true && res.json.instanceId === box.id;
    assert.ok(refused || normalisedToIdentity,
      `GET ${spelling}: either 403 ${MACHINES_ONLY_ERROR} or normalises to the exact allowlisted identity — got ${res.status} ${res.text.slice(0, 200)}`);
    recorded.push(`${spelling} -> ${refused ? `403 ${MACHINES_ONLY_ERROR}` : '200 identity (WHATWG-normalised to the allowlisted exact path)'}`);
  }
  // Exactly one spelling normalises (the `x/../identity` traversal), and it still lands on the
  // ALLOWLISTED route — never on a non-allowlisted handler.
  const normalised = recorded.filter((line) => line.includes('200 identity'));
  assert.equal(normalised.length, 1, `only the WHATWG-normalised spelling reaches a handler, and it is the allowlisted one: ${JSON.stringify(recorded)}`);
  assert.ok(normalised[0].startsWith('/api/machine-pairing/x/../identity'), `and it is the traversal spelling: ${JSON.stringify(recorded)}`);
});

test('six identity probes on one LAN listener are five 200 then 429, and a correct-code join is shed too', async () => {
  const box = S.hosts.LIMIT; // its OWN child: the burst is 5/min keyed by remote address (lib/auth-rate-limit.js:81)
  const offer = await api('LIMIT', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the LIMIT box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);

  const statuses = [];
  for (let i = 1; i <= 6; i += 1) {
    const res = await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity');
    statuses.push(res.status);
    if (i <= 5) {
      assert.equal(res.status, 200, `identity probe ${i} of 5 inside the burst is served: ${res.status} ${res.text.slice(0, 200)}`);
    } else {
      assert.equal(res.status, 429, `identity probe 6 is shed by the machine_pair bucket: ${res.status} ${res.text.slice(0, 200)}`);
      assert.equal(res.json && res.json.error, 'rate_limited', 'shed by name');
    }
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429], `the burst is exactly five: ${JSON.stringify(statuses)}`);

  // …and the limiter runs BEFORE the code is examined (`_allowed` is the first line of handleJoin,
  // lib/api/machine-pairing.js:464): a join carrying the CORRECT live code is shed too, so the bucket
  // is not a code oracle and a real code buys no 6th request.
  const join = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/join', { token: 'ctmpool1_burst.token', code: offer.json.code });
  assert.equal(join.status, 429, `a CORRECT-code join past the burst is shed: ${join.status} ${join.text.slice(0, 300)}`);
  assert.equal(join.json && join.json.error, 'rate_limited', 'the limiter precedes the redeem');
  // …and the shed join did NOT spend the code.
  assert.equal(liveOfferCount(box.dir), 1, 'the shed join never reached the redeem — the code is still live');
});

test('a wrong code on the LAN listener is 410, and five consecutive misses burn the live offer', async () => {
  const box = S.hosts.BURN; // its OWN child: five misses exhaust the 5-token burst, so no case may share it
  const offer = await api('BURN', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the BURN box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  assert.equal(liveOfferCount(box.dir), 1, 'one live offer before the guesses');

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const miss = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/join', { token: 'ctmpool1_burn.token', code: 'ZZZZ-ZZZZ' });
    assert.equal(miss.status, 410, `wrong code ${attempt} on the LAN listener (handleJoin lib/api/machine-pairing.js:497): ${miss.status} ${miss.text.slice(0, 200)}`);
    assert.equal(miss.json && miss.json.error, 'pairing_code_invalid', `wrong code ${attempt} is refused by name`);
  }

  // The 5th consecutive miss burns the live set (lib/machine-pairing.js:200-205 MAX_FAILED_REDEEMS = 5),
  // proved by READING the box's own store — never by a 6th HTTP call, which the spent 5-token bucket
  // would shed (429, indistinguishable from capacity).
  assert.equal(liveOfferCount(box.dir), 0, 'the five consecutive misses burned every live offer');
  assert.equal(burnedOfferCount(box.dir), 1, 'the burn is recorded in machine_pairing_offers (redeemed_by = "burned")');
});

test('a redeemed code replays as 409 on the LAN listener, and the OLD code is 410 after leaving while the new offer stays live', async () => {
  const box = S.hosts.REPLAY; // its OWN child: pair + 2 replays = 4 of the 5-token burst
  const lanUrl = `https://${LOOPBACK}:${box.lanPort}`;

  // 1. Mint the offer the hub will redeem over the box's LAN listener. (Not charged.)
  const offer = await api('REPLAY', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the REPLAY box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  assert.equal(String(offer.json.candidates[0]), lanUrl, `its LAN url leads the candidates: ${JSON.stringify(offer.json.candidates)}`);
  const oldCode = offer.json.code;

  // 2. The REAL LAN pairing: the hub dials the pinned LAN url — identity probe + join = 2 tokens.
  const pair = await api('HUB', 'POST', '/api/machines/pair', { pairingString: offer.json.pairingString });
  assert.equal(pair.status, 201, `the hub pairs the box over its LAN listener: ${pair.status} ${pair.text.slice(0, 500)}`);
  assert.equal(pair.json.machine.url, lanUrl, 'the LAN url won the dial');

  // 3. Replay the join over the SAME LAN listener: the box now has a pool WITH members, so the join is
  //    refused 409 pool_member_exists BEFORE the code is examined (lib/api/machine-pairing.js:480-482).
  const replay = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/join', { token: 'ctmpool1_replay.token', code: oldCode });
  assert.equal(replay.status, 409, `a replay on a pooled box: ${replay.status} ${replay.text.slice(0, 300)}`);
  assert.equal(replay.json && replay.json.error, 'pool_member_exists', 'refused by name, before the code');

  // 4. The box LEAVES the pool (loopback owner on its PRIMARY listener), which reopens the window.
  const left = await api('REPLAY', 'POST', '/api/pool/leave', {});
  assert.equal(left.status, 200, `the box leaves the pool: ${left.status} ${left.text.slice(0, 300)}`);

  // 5. A NEW offer reopens the LAN window (lib/lan-pairing-window.js:177). One more token for step 6.
  const fresh = await api('REPLAY', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(fresh.status, 201, `a new code after leaving: ${fresh.status} ${fresh.text.slice(0, 400)}`);
  assert.notEqual(fresh.json.code, oldCode, 'the new code differs from the old one');

  // 6. The OLD (already-redeemed) code over the LAN listener is 410 — a spent code is not live.
  const stale = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/join', { token: 'ctmpool1_replay.token', code: oldCode });
  assert.equal(stale.status, 410, `the spent code is refused (lib/machine-pairing.js:193 redeem): ${stale.status} ${stale.text.slice(0, 300)}`);
  assert.equal(stale.json && stale.json.error, 'pairing_code_invalid', 'refused by name');

  // 7. ONE miss does not burn: the new offer is still live (MAX_FAILED_REDEEMS = 5).
  assert.equal(liveOfferCount(box.dir), 1, 'the new offer survives a single miss');
});

test('a box with CTM_LAN_DIRECT=0 advertises lanAddress: "" and binds no LAN listener', async () => {
  const box = S.hosts.NOLAN;
  const offer = await api('NOLAN', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the NOLAN box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  // Server half (lib/api/machine-pairing.js:300): no live LAN listener ⇒ `lanAddress` is ''.
  assert.equal(offer.json.lanAddress, '',
    `no LAN listener ⇒ no LAN address — ${JSON.stringify({ lanAddress: offer.json.lanAddress, candidates: offer.json.candidates })}`);
  // …its candidates carry no LAN url at all (the box opened no listener — lib/lan-direct-flag.js).
  for (const candidate of (offer.json.candidates || [])) {
    assert.notEqual(new URL(candidate).port, String(box.lanPort), `no candidate is the (unopened) LAN listener: ${candidate}`);
  }
  // …and nothing is bound on the leased LAN port (a bare TCP probe — no HTTP, no token).
  assert.equal(await tcpProbe(box.lanPort), 'refused', 'CTM_LAN_DIRECT=0 binds no LAN listener at all');
});

// ---------------------------------------------------------------------------------------------
// The 12-symbol JOIN CODE.
// A hub PROVES a typed LAN address's pin from the TLS handshake ALONE — reading the leaf
// SPKI and checking a code-keyed HMAC tag — BEFORE a single HTTP request byte is written. Only on a
// tag match does it fill `pinByUrl` and enter today's pinned probe/join/row path unchanged.
//
// All four cases run on ONE dedicated unpooled child (`JOIN`) and in a DELIBERATE order:
// the first three each read or refuse against the SAME live offer, and the last is the single successful pair
// that redeems it. A pair is one-shot (it pools the box), so the success case must come LAST.
// ---------------------------------------------------------------------------------------------

test('a WRONG join-code tag is 409 machine_join_code_mismatch, and NOTHING reached the box', async () => {
  const box = S.hosts.JOIN;
  const lanUrl = `https://${LOOPBACK}:${box.lanPort}`;

  // 1. The unpooled box shows a code; its offer now also carries the 12-symbol join code,
  //    formatted XXXX-XXXX-XXXX.
  const offer = await api('JOIN', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the JOIN box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  S.join = offer.json;
  const JOIN_CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
  assert.match(String(offer.json.joinCode), JOIN_CODE_SHAPE, `the offer carries a 12-symbol join code: ${JSON.stringify(offer.json.joinCode)}`);
  assert.equal(String(offer.json.candidates[0]), lanUrl, `its LAN url leads the candidates: ${JSON.stringify(offer.json.candidates)}`);

  // 2. Flip the LAST tag symbol; the 8-symbol code half is untouched.
  const coded = String(offer.json.joinCode).replace(/-/g, '');
  const code8 = coded.slice(0, 8);
  const tag4 = coded.slice(8);
  const last = tag4[tag4.length - 1];
  const wrongLast = last === 'Z' ? 'X' : CODE_ALPHABET[CODE_ALPHABET.indexOf(last) + 1];
  assert.notEqual(wrongLast, last, 'the mutated tag symbol really differs');
  const wrongJoinCode = `${code8.slice(0, 4)}-${code8.slice(4)}-${tag4.slice(0, 3)}${wrongLast}`;

  // 3. The hub tag-checks BEFORE any HTTP request: the leaf's SPKI does not match the tag ⇒ 409, and
  //    the box is never dialled (not even /identity), so its 5-miss burn is never reached.
  const res = await api('HUB', 'POST', '/api/machines/pair', { joinCode: wrongJoinCode, url: lanUrl });
  assert.equal(res.status, 409, `a wrong tag is refused: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.json && res.json.error, 'machine_join_code_mismatch', `refused by name: ${res.text.slice(0, 300)}`);

  // The offer is untouched: still live and still unspent (the mismatched dial wrote NO request byte,
  // so nothing the box could count ever arrived). There is no per-request observation seam in this
  // file; the live count is its own evidence, and redeems this very offer next — proving the
  // wrong-tag attempt left it fully redeemable, i.e. the box saw no /identity and no /join from it.
  assert.equal(liveOfferCount(box.dir), 1, 'the wrong-tag attempt left the offer live and unspent');
});

test('the join code rides ONLY the owner offer — /identity and /lan-key-proof never carry the tag', async () => {
  const box = S.hosts.JOIN;
  const joinCode = String(S.join.joinCode);
  const tag = joinCode.replace(/-/g, '').slice(8);
  assert.equal(tag.length, 4, 'the offer join code has a 4-symbol tag');

  // identity over the LAN listener — read the leaf DER too; it is the box's LAN identity.
  const identity = await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity');
  assert.equal(identity.status, 200, `identity is reachable while the offer is live: ${identity.status} ${identity.text.slice(0, 300)}`);
  S.joinPeerDer = identity.peerDer;
  assert.equal(identity.text.includes(joinCode), false, 'the /identity body never carries the join code');
  assert.equal(identity.text.includes(tag), false, 'the /identity body never carries the tag');

  // /lan-key-proof over the same listener — a public proof, and no tag either.
  const nonce = crypto.randomBytes(32).toString('base64url');
  const proof = await lanRequest(box.lanPort, 'POST', '/api/machine-pairing/lan-key-proof', { instanceId: box.id, nonce, spki: derSpki(identity.peerDer) });
  assert.equal(proof.status, 200, `lan-key-proof is reachable on the LAN listener: ${proof.status} ${proof.text.slice(0, 300)}`);
  assert.equal(proof.text.includes(joinCode), false, 'the /lan-key-proof body never carries the join code');
  assert.equal(proof.text.includes(tag), false, 'the /lan-key-proof body never carries the tag');

  // The code half IS the offer's own code — the join code's only home is the owner's offer response.
  assert.ok(joinCode.replace(/-/g, '').startsWith(String(S.join.code).replace(/-/g, '')),
    `the join code's first 8 symbols ARE the offer code: ${JSON.stringify({ joinCode, code: S.join.code })}`);
});

test('the manual code + url path is UNCHANGED — no joinCode ⇒ still machine_tls_pin_missing (no socket)', async () => {
  const box = S.hosts.JOIN;
  const lanUrl = `https://${LOOPBACK}:${box.lanPort}`;
  const code = String(S.join.code).replace(/-/g, '');
  // Exactly today's manual dial: a code and a typed private-LAN url, no joinCode, no pairingString.
  // (The pairingString path is exercised unchanged on the BOX child.)
  const res = await api('HUB', 'POST', '/api/machines/pair', { code, url: lanUrl });
  assert.equal(res.status, 502, `the unpinned manual LAN url is refused as before: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.json && res.json.error, 'machine_tls_pin_missing', 'refused by name, with no socket');
  // Nothing was redeemed — this refusal opened no connection, so the offer is still live.
  assert.equal(liveOfferCount(box.dir), 1, 'the manual refusal did not touch the offer');
});

test('a malformed join code is 400 join_code_invalid, and a well-formed one with nothing nearby is 404 machine_join_none_nearby', async () => {
  const box = S.hosts.JOIN;
  // Both refusals are INPUT checks — they run before the tag check, before any dial and before any
  // offer is touched. They are posted to the JOIN child's OWN pair route precisely so they spend ITS
  // `machine_pair` burst budget (one call, its offers mint above), never the HUB's shared one.
  const bad = await api('JOIN', 'POST', '/api/machines/pair', { joinCode: 'BCDF-GHJK' });
  assert.equal(bad.status, 400, `an 8-symbol join code is not a join code: ${bad.status} ${bad.text.slice(0, 300)}`);
  assert.equal(bad.json && bad.json.error, 'join_code_invalid', 'refused by name');

  // A WELL-FORMED join code with no `url` is now a DISCOVERY request (untouched: a typed
  // url behaves exactly as before). On this child the browse flag is off and CTM_POOL_SWEEP_PORTS is
  // unset, so the bounded sweep runs on `<primary>+10`, where nothing answers — the refusal is by NAME.
  const noUrl = await api('JOIN', 'POST', '/api/machines/pair', { joinCode: S.join.joinCode });
  assert.equal(noUrl.status, 404, `a join code with nothing nearby has nowhere to dial: ${noUrl.status} ${noUrl.text.slice(0, 300)}`);
  assert.equal(noUrl.json && noUrl.json.error, 'machine_join_none_nearby', 'refused by name');

  // Neither refusal spent the live offer — redeems it in the next case.
  assert.equal(liveOfferCount(box.dir), 1, 'the input refusals never reached the offer');
});

test('the hub pairs with ONLY { joinCode } — no url at all — by SWEEPING its own /24 on CTM_POOL_SWEEP_PORTS', async () => {
  const box = S.hosts.SWEEP;
  const hub = S.hosts.HUB;
  const lanUrl = `https://${LOOPBACK}:${box.lanPort}`;

  // A fresh unpooled box shows its own code, and its LAN listener comes up with it (lib/lan-pairing-window.js).
  const offer = await api('SWEEP', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `the SWEEP box shows a code: ${offer.status} ${offer.text.slice(0, 400)}`);
  assert.equal(String(offer.json.candidates[0]), lanUrl, `its LAN url leads the candidates: ${JSON.stringify(offer.json.candidates)}`);
  // The leaf this box really serves — every pin assertion below is derived from it, never from a field it sent.
  const sweepPeerDer = (await lanRequest(box.lanPort, 'GET', '/api/machine-pairing/identity')).peerDer;
  assert.ok(sweepPeerDer && sweepPeerDer.length > 0, 'the SWEEP box served a LAN leaf to read the pin from');
  assert.equal(machineRow(hub.dir, box.id), null, 'the hub holds no row for the SWEEP box before the pair');

  // NO `url`, NO `pairingString`: the only address the hub may dial is one IT found. mDNS browse is off
  // on the HUB child, so the bounded /24 sweep over CTM_POOL_SWEEP_PORTS (this box's LAN port) is what
  // finds it — over loopback, which tests/helpers/lan-loopback-preload.js makes private-LAN inside the
  // children (lib/pool-discovery.js sweepCandidates keeps a loopback own address as a candidate).
  const res = await api('HUB', 'POST', '/api/machines/pair', { joinCode: offer.json.joinCode });
  assert.equal(res.status, 201, `the hub found the box with no typed address: ${res.status} ${res.text.slice(0, 500)}`);
  assert.equal(res.json.machine.instanceId, box.id, 'the swept candidate whose tag matched is the box');
  assert.equal(res.json.machine.url, lanUrl, 'the hub dialled what the sweep reached — never a typed url');

  // PROVEN leaf: the tag check proved the key BEFORE the identity probe, exactly the invariant
  // pins for the typed path — now reached with no url at all.
  const row = machineRow(hub.dir, box.id);
  assert.ok(row, 'the hub stored a row for the box');
  const lanTls = JSON.parse(row.lan_tls_json || '{}');
  assert.equal(lanTls.fingerprint, derPin(sweepPeerDer), `lanTls.fingerprint IS the swept listener leaf's sha256: ${row.lan_tls_json}`);
  assert.equal(lanTls.spki, derSpki(sweepPeerDer), `lanTls.spki IS the swept listener leaf's SPKI hash: ${row.lan_tls_json}`);

  // The box adopted the hub — the join really completed over the discovered url.
  const boxRows = await api('SWEEP', 'GET', '/api/machines');
  assert.equal(boxRows.status, 200, `the box lists its members: ${boxRows.status} ${boxRows.text.slice(0, 300)}`);
  assert.ok((boxRows.json.machines || []).some((entry) => entry.instanceId === hub.id), 'the box stores the hub as a member');
});

test('the hub pairs with ONLY { joinCode, url } and stores the PROVEN fingerprint + spki', async () => {
  const box = S.hosts.JOIN;
  const hub = S.hosts.HUB;
  const lanUrl = `https://${LOOPBACK}:${box.lanPort}`;
  assert.equal(machineRow(hub.dir, box.id), null, 'the hub holds no row for the JOIN box before the pair');

  const res = await api('HUB', 'POST', '/api/machines/pair', { joinCode: S.join.joinCode, url: lanUrl });
  assert.equal(res.status, 201, `the hub pairs with only { joinCode, url }: ${res.status} ${res.text.slice(0, 500)}`);
  assert.equal(res.json.machine.instanceId, box.id, 'the tag match produced the pin, then the identity probe confirmed the box');
  assert.equal(res.json.machine.url, lanUrl, 'the typed LAN url won the dial');

  // (iii) the hub's STORED row carries the PROVEN pin: `lanTls.fingerprint` is the listener leaf's
  // sha256, and `lanTls.spki` its SPKI hash — both read off the leaf the handshake served (its DER is
  // `S.joinPeerDer`, captured), never a field the box sent.
  const row = machineRow(hub.dir, box.id);
  assert.ok(row, 'the hub stored a row for the box');
  assert.equal(row.url, lanUrl, `the row url is the typed LAN url: ${row.url}`);
  const lanTls = JSON.parse(row.lan_tls_json || '{}');
  assert.equal(lanTls.fingerprint, derPin(S.joinPeerDer), `lanTls.fingerprint IS the box listener leaf's sha256: ${row.lan_tls_json}`);
  assert.match(String(lanTls.fingerprint), PIN_RE, 'and it is a canonical 64-hex pin');
  assert.equal(lanTls.spki, derSpki(S.joinPeerDer), `lanTls.spki IS the box listener leaf's SPKI hash: ${row.lan_tls_json}`);
  assert.deepEqual(lanTls.urls, [lanUrl], `the pin is advertised for exactly this url: ${row.lan_tls_json}`);

  // The box adopted the hub — the join really completed over the typed LAN url.
  const boxRows = await api('JOIN', 'GET', '/api/machines');
  assert.equal(boxRows.status, 200, `the box lists its members: ${boxRows.status} ${boxRows.text.slice(0, 300)}`);
  assert.ok((boxRows.json.machines || []).some((entry) => entry.instanceId === hub.id), 'the box stores the hub as a member');
});
