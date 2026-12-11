'use strict';

// The PATH-EQUIVALENCE MATRIX for the four transport rows.
//
// The rule under test: every feature case must answer IDENTICALLY
// whether the member is reached over a LAN-shaped route or a relay-shaped route. A transport that
// diverges fails the row.
//
// The pinned-LAN rules are the production model this file pins:
//   * a row with a PINNED LAN url dials ONLY that url (`lib/hub-bridge-peer.js` `peerCandidates`
//     → `applicationDialCandidates`). Its relay origin is a TUNNEL VIA under that one dial, never an
//     application candidate: `lib/peer-transport.js` `_pinnedCreateConnection` races the direct pinned
//     connect against `lib/peer-path.js`'s tunnel attempts, so off-LAN the request still arrives with
//     every header intact.
//   * only a row with NO `lanTls.fingerprint` keeps a relay origin as a candidate, and only on a
//     route that authenticates itself: that is this lane's bootstrap.
// So a relay-shaped route is NOT "a second candidate answered" — it is the SAME one dial whose direct
// leg failed PRE-WIRE and whose TUNNEL leg / relay bootstrap candidate carried it.
//
//   route 'lan'   : the direct pinned candidate answers; no tunnel is dialled.
//   route 'relay' : the direct leg fails PRE-WIRE ({code:'EHOSTDOWN'}, and once buried on
//                   {cause:{code:'EHOSTDOWN'}}); the tunnel/bootstrap leg answers. Modes per row:
//                     'up'      answers immediately;
//                     'down'    rejects ECONNREFUSED (`refusedError`) — nothing answers;
//                     'delayed' answers after DELAY_MS, under the call's own deadline.
//
// Hermetic: no server, no port, no real network. Every dial is an injected fetch/dialer that models
// the race `lib/peer-transport.js` `_pinnedCreateConnection` runs; the VIA ORDER and the pre-wire
// CLASSIFICATION are the real production functions (`lib/peer-path.js` `viasFor`,
// `lib/dial-outcome.js` `classifyDialError`), never a copy. Row 2 documents the asymmetry (a
// pool-bearer dial is NEVER offered a relay ingress) as INTENDED — it says so on the tin.
//
// The four rows:
//   row 1  signed peer-lane op          lib/hub-bridge-peer.js `peerCall`
//   row 2  pool-bearer proxied request  lib/remote-machine-proxy.js `forwardMachineHttp`
//   row 3  program op                   lib/program/peer-transport.js `sendToMachine` over the row-1 lane
//   row 4  probe verdict                lib/machine-registry/parts/01-probe-agent.js `_probeMachineManifest`
//
// ASK/REPLY/ATTESTATION rows are part 2 — see the pointer at the end.

const test = require('node:test');
const assert = require('node:assert/strict');

const peer = require('../lib/hub-bridge-peer');
const peerPath = require('../lib/peer-path');
const { classifyDialError } = require('../lib/dial-outcome');
const { forwardMachineHttp } = require('../lib/remote-machine-proxy');
const { bearerDialCandidates } = require('../lib/member-dial-candidates');
const { sendToMachine } = require('../lib/program/peer-transport');
// The split aggregator FIRST (it populates the registry state object the probe part reads at call
// time), then the part itself — exactly as tests/fleet-peer-lane.test.js does.
require('../lib/machine-registry');
const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');

// =============================================================================================
// the route URL space and the shared fixtures
// =============================================================================================

const SELF_ID = 'machine-A';
const PEER_PATH = '/api/hub-bridge/peer';         // the signed peer lane's route
const LAN_URL = 'https://box-b.lan.invalid:3656'; // the DIRECT pinned LAN candidate
const ROW_URL = 'http://box-b.lan.invalid:3556';  // the row's own direct url
const RELAY_URL = 'https://b.r.memda.sh';         // the relay origin: a tunnel VIA, or the bootstrap
const FINGERPRINT = 'a'.repeat(64);
const ROW_ID = 'machine-B';
const OTHER_ID = 'machine-elsewhere';
const DELAY_MS = 20;
const PEER_RESULT = Object.freeze({ stdout: 'B\n' });
// A fixed Signature header set: this matrix is about the PATH, not about peer-identity signatures
// (their own suite is tests/hub-bridge-peer.test.js); `peerCall` only needs the three names present.
const SIGNED_HEADERS = Object.freeze({
  'content-digest': 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:',
  'signature-input': 'sig1=("@method");keyid="machine-A"',
  signature: 'sig1=:AAAAAA==:',
});

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A PRE-WIRE refusal: the request byte never reached the peer. `buried` uses the fetch shape. */
function preWireError(buried) {
  const err = Object.assign(new Error('EHOSTDOWN'), { code: 'EHOSTDOWN' });
  return buried ? Object.assign(new Error('fetch failed'), { cause: err }) : err;
}
/** A POST-WIRE failure: a byte was written, so the walk is FINAL. */
function postWireError() {
  return Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
}
/** A connect(2) refusal — the tunnel/bootstrap leg in `down` mode. */
function refusedError() {
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}

/** The 200 answer of `POST /api/hub-bridge/peer`: a `hub-bridge-response` frame (lib/hub-bridge-peer.js `_readReply`). */
function peerResponse(result) {
  const text = JSON.stringify({ v: 1, rid: 'rid-1', ok: true, result });
  return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
}
/** A platform-`fetch`-shaped answer (lib/remote-machine-proxy.js reads `.status`/`.headers`/`.text()`). */
function proxyResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (key) => (String(key).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => text,
  };
}
/** A manifest read's answer (lib/machine-registry/parts/01-probe-agent.js `_getJsonBox`). */
function manifestResponse(instanceId) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ manifest: { instanceId } }) };
}

/**
 * The TUNNEL/bootstrap leg — the ONE forwarding stub every row routes through: the tunnel VIA under a
 * pinned dial, or the relay bootstrap candidate. Three modes
 * 'up' answers `answer(url)` immediately
 * 'down' rejects ECONNREFUSED (a connect(2) refusal — pre-wire)
 *   'delayed' answers `answer(url)` after DELAY_MS, under the call's own deadline.
 * `calls` records every hit, so a test can prove the leg was (or was never) dialled.
 */
function forwardingStub(mode, answer) {
  const calls = [];
  const dial = async (url) => {
    calls.push(url);
    if (mode === 'down') throw refusedError();
    if (mode === 'delayed') await delay(DELAY_MS);
    return answer(url);
  };
  dial.calls = calls;
  return dial;
}

/** The target row — `lanTls` + `peer.relayOrigins` + a pinned `peer.memberKey`. */
function targetRow(overrides = {}) {
  return {
    instanceId: ROW_ID,
    displayName: 'Box B',
    url: ROW_URL,
    urls: [ROW_URL],
    lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
    peer: { memberKey: 'member-key-B', relayOrigins: [RELAY_URL] },
    ...overrides,
  };
}

// =============================================================================================
// the matrix comparator — the two routes must be deep-equal once route-only fields are gone
// =============================================================================================

// Route-only fields: the url/candidate that answered (and the identity it presented) is not part of
// the FEATURE's result — it is the shape of the path that carried it, which is exactly what must not
// matter. A url inside a message string is scrubbed to `<url>` for the same reason (lib/hub-bridge-peer.js
// `_unreachable` names each candidate's url in its message).
const ROUTE_ONLY_KEYS = new Set(['url', 'urls', 'candidates', 'kind', 'via', 'presentedSpki', 'presentedFingerprint']);
const URL_RE = /https?:\/\/[^\s)"']+/g;

function scrub(value) {
  if (typeof value === 'string') return value.replace(URL_RE, '<url>');
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (ROUTE_ONLY_KEYS.has(key)) continue;
      out[key] = scrub(entry);
    }
    return out;
  }
  return value;
}

/**
 * The matrix comparator: after `row.project` (the feature's own verdict, when the transport's raw
 * shape differs between the two legs — the probe carries manifest blocks on one and not the other)
 * and after route-only fields are scrubbed, the two routes' results must be `deepEqual`. THROWS on
 * divergence, so a matrix row can never silently pass.
 */
function equivalent(row, lanResult, relayResult) {
  const project = typeof row.project === 'function' ? row.project : (value) => value;
  const lan = scrub(project(lanResult));
  const relay = scrub(project(relayResult));
  try {
    assert.deepEqual(lan, relay);
  } catch {
    throw new Error(`${row.id}: the LAN-shaped and relay-shaped routes disagree (lan=${JSON.stringify(lan)} relay=${JSON.stringify(relay)})`);
  }
}

// =============================================================================================
// row 1 — the signed peer-lane op (lib/hub-bridge-peer.js `peerCall`)
// =============================================================================================

/**
 * ONE application dial, in production's shape. `lib/peer-transport.js` `_pinnedCreateConnection` RACES,
 * under the SAME pinned LAN dial, the direct connect against `lib/peer-path.js`'s tunnel attempts, so
 * this models the OUTCOME: the direct leg first, then the tunnel VIA only when the direct leg failed
 * PRE-WIRE (the real `lib/dial-outcome.js` verdict). `dialled` records every url the walk tried;
 * `tunnelDialled` records every hit on the tunnel leg or the bootstrap candidate.
 */
function makePeerLane(route, row = targetRow()) {
  const dialled = [];
  const tunnel = forwardingStub(route.mode || 'up', () => peerResponse(PEER_RESULT));
  const directDown = route.shape === 'relay' || route.mode === 'down';
  // The tunnel races only a dial that is PINNED (lib/peer-transport.js `pinnedDialOptions` hands a
  // `createConnection` to a pinned LAN url only), so the tunnel VIA rides the pinned LAN url.
  const pinnedLanDial = (url) => !!((row.lanTls || {}).fingerprint) && url.startsWith(`${LAN_URL}${PEER_PATH}`);
  const deps = {
    peerFetch: async (url) => {
      dialled.push(url);
      const base = url.endsWith(PEER_PATH) ? url.slice(0, url.length - PEER_PATH.length) : url;
      // The relay bootstrap: only a PIN-LESS row lists a relay url as an application endpoint.
      if (base === RELAY_URL) return tunnel(url);
      let direct = null;
      try {
        if (route.fail === 'postwire') throw postWireError(); // a byte was written — FINAL, never retried
        if (directDown) throw preWireError(route.buried);
        direct = peerResponse(PEER_RESULT);
      } catch (error) {
        // The tunnel VIA answers under the SAME pinned dial — but only for a pre-wire failure.
        if (route.shape === 'relay' && pinnedLanDial(url) && classifyDialError(error) === 'pre_wire') return tunnel(url);
        throw error;
      }
      return direct;
    },
    signRequest: () => ({ ...SIGNED_HEADERS }),
    selfInstanceId: () => SELF_ID,
    poolBearer: () => '',
    randomUUID: () => 'rid-1',
    now: () => 1,
  };
  return {
    dialled,
    tunnelDialled: tunnel.calls,
    call: (req = {}) => peer.peerCall({
      callerSessionId: 'sess-1',
      op: req.op || 'exec',
      args: req.args === undefined ? { command: 'hostname' } : req.args,
      targetRow: row,
      deadlineMs: 1000,
    }, deps),
  };
}

async function runRow1(route, row = targetRow()) {
  // The peer lane keeps a PROCESS-LEVEL negative cache keyed by target instanceId. Every row
  // here dials `machine-B`, so a pre-wire failure in one run would skip that candidate for the next
  // 60 s (lib/hub-bridge-peer.js NEGATIVE_TTL_MS) and make the matrix read the wrong path by accident.
  // Each route run starts from a clean cache, exactly as tests/hub-bridge-peer.test.js does per test.
  peer._resetForTests();
  const lane = makePeerLane(route, row);
  const out = await lane.call({ op: 'exec', args: { command: 'hostname' } });
  return { out, dialled: lane.dialled, tunnelDialled: lane.tunnelDialled };
}

// =============================================================================================
// row 2 — the pool-bearer proxied request (lib/remote-machine-proxy.js `forwardMachineHttp`)
// =============================================================================================

async function runRow2(route, method = 'GET') {
  const dialled = [];
  const tunnel = forwardingStub(route.mode || 'up', () => proxyResponse({ sessions: ['b1'] }));
  const fetchImpl = async (url) => {
    dialled.push(url);
    // A bearer dial is never offered a relay INGRESS, so this branch is unreachable in production
    // the assertion below is what proves it was never taken.
    if (url.startsWith(RELAY_URL)) return tunnel(url);
    // Under the bearer: the pinned LAN dial races direct vs tunnel exactly as row 1's lane does.
    let direct = null;
    try {
      if (route.fail === 'postwire') throw postWireError();
      if (route.shape === 'relay' || route.tunnel) throw preWireError(route.buried);
      direct = proxyResponse({ sessions: ['b1'] });
    } catch (error) {
      if (route.tunnel && classifyDialError(error) === 'pre_wire') return tunnel(url);
      throw error;
    }
    return direct;
  };
  const out = await forwardMachineHttp({
    machine: targetRow(),
    pathname: '/api/sessions',
    method,
    // The pool bearer this proxy carries is what refuses at a relay ingress; the header builder
    // is stubbed so the walk reaches the dial list (its own suite is the proxy's).
    deps: { fetchImpl, buildPeerControlHeaders: () => ({ 'x-ctm-machine': ROW_ID }) },
  });
  return { out, dialled, tunnelDialled: tunnel.calls };
}

// =============================================================================================
// row 3 — the program op (lib/program/peer-transport.js `sendToMachine` over the row-1 lane)
// =============================================================================================

/**
 * The `hubBridgeBox.call` seam: it runs the row-1 signed peer lane and adapts its answer into the box
 * lane's `{ok,result|error}` envelope. The peer lane's PRE-WIRE refusals (every candidate failed before
 * the wire — reports them as `peer_no_key` | `peer_no_candidate` | `peer_dial_failed`, plus the
 * unclassified `peer_unreachable`, all `preWire: true`) are the program lane's `machine_unreachable`
 * (retryable); its `outcome_unknown` (post-wire) maps through unchanged and stays NON-retryable (a
 * reconciler must not resend an op that may already have run).
 *
 * This is a hand-rolled copy of the classification in `lib/fleet-session-lists.js` `peerLegResult`: the
 * lane marks pre-wire with `error.preWire === true` (with the bare legacy `peer_unreachable` honoured for
 * an unmarked reply), so it is the flag — never one code string — that decides retryability.
 */
function adaptPeerReply(reply) {
  if (reply.ok) return { ok: true, ...(reply.truncated ? { truncated: true } : {}), result: reply.result };
  const error = reply.error || {};
  const preWire = error.preWire === true || (error.preWire === undefined && error.code === 'peer_unreachable');
  const code = preWire ? 'machine_unreachable' : error.code;
  return { ok: false, error: { code, message: code } };
}

async function runRow3(route) {
  peer._resetForTests(); // the row-1 lane's process-level negative cache — see runRow1
  const lane = makePeerLane(route);
  const box = { call: async (req) => adaptPeerReply(await lane.call({ op: req.op, args: req.args })) };
  const out = await sendToMachine(
    { machineInstanceId: ROW_ID, callerSessionId: 'sess-1', op: 'program.join', args: {}, deadlineMs: 1000 },
    { hubBridgeBox: box, poolEnabled: () => true },
  );
  return { out, dialled: lane.dialled, tunnelDialled: lane.tunnelDialled };
}

// =============================================================================================
// row 4 — the probe verdict (lib/machine-registry/parts/01-probe-agent.js `_probeMachineManifest`)
// =============================================================================================

/** A KEYED row with a direct (non-loopback) address: a LAN leg AND a relay-only leg both exist. */
function probeRow() {
  return {
    instanceId: 'ctm-member-e-3456',
    displayName: 'Box E',
    url: 'http://ctm-member-e-3456.lan.invalid:3456',
    urls: [],
    lanTls: {},
    peer: { memberKey: 'mk-e', relayOrigins: ['https://ctm-member-e-3456.r.example.test'] },
  };
}

/** The probe's verdict reduced to identity (a direct answer carries manifest blocks; the lane does not). */
const probeProject = (value) => ({ ok: value.ok === true, instanceId: value.instanceId ?? null, code: value.code ?? null });

function makeProbeRoute(route) {
  const laneCalls = [];
  const identity = route.identity || probeRow().instanceId;
  // The signed lane is the probe's relay/tunnel candidate — the forwarding stub, reduced to this
  // probe's verdict shape by lib/member-peer-probe.js `proveOverPeerLane`.
  const lane = forwardingStub(route.mode || 'up', () => ({ ok: true, instanceId: identity, displayName: 'Box E', url: '' }));
  const fetchImpl = async () => {
    if (route.fail === 'postwire') throw postWireError();         // a byte was written before the drop
    if (route.shape === 'lan') return manifestResponse(identity); // the direct address answers
    throw preWireError(route.buried);                            // no direct answer at all
  };
  const peerProbe = async (machine) => { laneCalls.push(machine.instanceId); return lane('peer-lane'); };
  return { laneCalls, run: () => probeAgent._probeMachineManifest(probeRow(), { peerProbe, fetchImpl }) };
}

async function runRow4(route) {
  const scaffold = makeProbeRoute(route);
  const out = await scaffold.run();
  return { out, laneCalls: scaffold.laneCalls };
}

// =============================================================================================
// Row 1: the signed peer-lane op
// =============================================================================================

test('row 1: the signed peer-lane op answers identically over LAN and relay routes (up)', async () => {
  const lan = await runRow1({ shape: 'lan', mode: 'up' });
  const relay = await runRow1({ shape: 'relay', mode: 'up' });

  assert.equal(lan.out.ok, true);
  assert.deepEqual(lan.out.result, PEER_RESULT);
  equivalent({ id: 'row 1 peer-lane op' }, lan.out, relay.out);

  // The pinned row's own dial list — the relay origin is a tunnel VIA, never an application
  // candidate — and the ONE production module that orders it (`applicationDialCandidates`) is what says so.
  assert.deepEqual(peer.peerCandidates(targetRow()), [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: ROW_URL },
  ], 'a pinned row dials its lan url then its own url — no relay candidate');
  // …and that same origin is the VIA the production path layer races under this dial (`lib/peer-path.js`).
  assert.deepEqual(peerPath.viasFor(targetRow(), { rows: [targetRow()], isOriginProven: () => true }), [
    { origin: RELAY_URL, viaId: ROW_ID, targetId: ROW_ID, path: `via:${ROW_ID}` },
  ], 'the relay origin is the tunnel VIA beside that one dial');
  // The request itself rides exactly ONE dial on both shapes; the tunnel is what carried the relay one.
  assert.deepEqual(lan.dialled, [`${LAN_URL}${PEER_PATH}`]);
  assert.deepEqual(relay.dialled, [`${LAN_URL}${PEER_PATH}`], 'ONE dial carries the request — the tunnel rides under it');
  assert.equal(lan.tunnelDialled.length, 0, 'the LAN route never dials the tunnel');
  assert.equal(relay.tunnelDialled.length, 1, 'the relay route is carried by the tunnel leg');
});

test('row 1: a buried-cause EHOSTDOWN ({cause:{code}}) on the direct leg is still PRE-WIRE', async () => {
  // `classifyDialError` is the ONE production verdict (lib/dial-outcome.js) the race consults, and it
  // reads the buried fetch shape (`{cause:{code}}`) exactly as the bare one — so the tunnel is reached.
  assert.equal(classifyDialError(preWireError(false)), 'pre_wire');
  assert.equal(classifyDialError(preWireError(true)), 'pre_wire');

  const plain = await runRow1({ shape: 'relay', mode: 'up' });
  const buried = await runRow1({ shape: 'relay', mode: 'up', buried: true });

  equivalent({ id: 'row 1 peer-lane op' }, plain.out, buried.out);
  assert.equal(buried.tunnelDialled.length, 1, 'the buried cause still falls through to the tunnel VIA');
});

test('row 1: a PIN-LESS row keeps the relay bootstrap candidate, and it answers like the LAN', async () => {
  const row = targetRow({ lanTls: undefined });
  assert.deepEqual(peer.peerCandidates(row), [
    { kind: 'other', url: ROW_URL },
    { kind: 'relay', url: RELAY_URL },
  ], 'only a row with no pin keeps the relay origin as an application candidate');

  const lan = await runRow1({ shape: 'lan', mode: 'up' }, row);
  const relay = await runRow1({ shape: 'relay', mode: 'up' }, row);

  assert.equal(lan.out.ok, true);
  equivalent({ id: 'row 1 pin-less peer-lane op' }, lan.out, relay.out);
  assert.deepEqual(lan.dialled, [`${ROW_URL}${PEER_PATH}`], 'the LAN route dials the row’s own url');
  assert.deepEqual(relay.dialled, [`${ROW_URL}${PEER_PATH}`, `${RELAY_URL}${PEER_PATH}`],
    'the relay route falls through to the bootstrap candidate');
  assert.equal(relay.tunnelDialled.length, 1);
});

test('row 1: the tunnel answering DELAYED gives the same result (under the call deadline)', async () => {
  const lan = await runRow1({ shape: 'lan', mode: 'up' });
  const relay = await runRow1({ shape: 'relay', mode: 'delayed' });

  equivalent({ id: 'row 1 peer-lane op' }, lan.out, relay.out);
  assert.equal(relay.tunnelDialled.length, 1);
});

test('row 1: a POST-WIRE failure (ECONNRESET) is FINAL on both shapes — outcome_unknown, no tunnel dial', async () => {
  const lan = await runRow1({ shape: 'lan', mode: 'up', fail: 'postwire' });
  const relay = await runRow1({ shape: 'relay', mode: 'up', fail: 'postwire' });

  assert.equal(lan.out.ok, false);
  assert.equal(lan.out.error.code, 'outcome_unknown');
  assert.equal(lan.tunnelDialled.length, 0, 'a post-wire failure never retries on the tunnel');
  assert.equal(relay.tunnelDialled.length, 0);
  equivalent({ id: 'row 1 peer-lane op' }, lan.out, relay.out);
});

// =============================================================================================
// Row 2: the pool-bearer proxied request
// =============================================================================================

test('row 2 (intended asymmetry): a pool-bearer dial is NEVER offered the relay', async () => {
  // The relay ingress refuses the pool bearer, so `bearerDialCandidates` drops it. This is
  // the dial list `lib/remote-machine-proxy.js` `machineDialCandidates` delegates to.
  const candidates = bearerDialCandidates(targetRow()).map((c) => c.url);
  assert.deepEqual(candidates, [LAN_URL, ROW_URL], 'the relay origin is never a bearer candidate');
  assert.ok(!candidates.includes(RELAY_URL));

  // The LAN-shaped route succeeds — the pinned direct candidate carries the request.
  const lan = await runRow2({ shape: 'lan', mode: 'up' });
  assert.equal(lan.out.ok, true);
  assert.equal(lan.tunnelDialled.length, 0);
  assert.ok(!lan.dialled.some((url) => url.startsWith(RELAY_URL)));

  // The relay-shaped route refuses IDENTICALLY whether the tunnel is up or down — because no relay
  // INGRESS is ever dialled. This is the documented asymmetry: the two routes do NOT agree here, by design.
  const up = await runRow2({ shape: 'relay', mode: 'up' });
  const down = await runRow2({ shape: 'relay', mode: 'down' });
  assert.equal(up.out.ok, false);
  assert.equal(up.out.code, 'machine_unreachable');
  assert.deepEqual(up.out, down.out, 'the tunnel being up cannot change a walk that never dials a relay ingress');
  assert.equal(up.tunnelDialled.length, 0);
  assert.equal(down.tunnelDialled.length, 0);
  assert.ok(!up.dialled.some((url) => url.startsWith(RELAY_URL)), 'no relay URL was ever dialled');
  assert.ok(!down.dialled.some((url) => url.startsWith(RELAY_URL)));
});

test('row 2: a PINNED bearer row is reached over the TUNNEL — the same result as the LAN', async () => {
  // The pinned-LAN rule holds under the bearer too: the dial list stays relay-free (above), and an off-LAN bearer
  // row is reached through the tunnel UNDER its pinned LAN dial — never through a relay ingress.
  const lan = await runRow2({ shape: 'lan', mode: 'up' });
  const offLan = await runRow2({ shape: 'lan', mode: 'up', tunnel: true });

  assert.equal(lan.out.ok, true);
  equivalent({ id: 'row 2 pinned bearer over the tunnel' }, lan.out, offLan.out);
  assert.equal(offLan.tunnelDialled.length, 1, 'the tunnel leg carried the bearer request');
  assert.ok(!offLan.dialled.some((url) => url.startsWith(RELAY_URL)), 'still no relay ingress url is dialled');
});

test('row 2: a POST-WIRE failure on a write (POST) is FINAL — no tunnel dial on either shape', async () => {
  // A NON-GET forward walks on ONLY for a failure that provably never reached the box;
  // a post-wire one is reported, never re-sent (no double write). The relay ingress is still never
  // dialled, and both shapes report the same refusal.
  const lan = await runRow2({ shape: 'lan', mode: 'up', fail: 'postwire' }, 'POST');
  const relay = await runRow2({ shape: 'relay', mode: 'up', fail: 'postwire' }, 'POST');

  assert.equal(lan.out.ok, false);
  assert.equal(lan.out.code, 'machine_unreachable');
  assert.equal(lan.tunnelDialled.length, 0);
  assert.equal(relay.tunnelDialled.length, 0);
  assert.deepEqual(lan.out, relay.out, 'the two routes agree on the write that may have landed');
});

// =============================================================================================
// Row 3: the program op
// =============================================================================================

test('row 3: the program op answers identically over LAN and relay routes (up)', async () => {
  const lan = await runRow3({ shape: 'lan', mode: 'up' });
  const relay = await runRow3({ shape: 'relay', mode: 'up' });

  assert.deepEqual(lan.out, { ok: true, result: PEER_RESULT });
  equivalent({ id: 'row 3 program op' }, lan.out, relay.out);
  assert.equal(relay.tunnelDialled.length, 1);
});

test('row 3: the tunnel answering DELAYED gives the same result', async () => {
  const lan = await runRow3({ shape: 'lan', mode: 'up' });
  const relay = await runRow3({ shape: 'relay', mode: 'delayed' });

  equivalent({ id: 'row 3 program op' }, lan.out, relay.out);
});

test('row 3: with every candidate down, both shapes answer machine_unreachable (retryable)', async () => {
  const lan = await runRow3({ shape: 'lan', mode: 'down' });
  const relay = await runRow3({ shape: 'relay', mode: 'down' });

  assert.deepEqual(lan.out, { ok: false, code: 'machine_unreachable', message: 'machine_unreachable', retryable: true });
  equivalent({ id: 'row 3 program op' }, lan.out, relay.out);
});

test('row 3: a POST-WIRE failure is FINAL on both shapes — outcome_unknown, NOT retryable', async () => {
  const lan = await runRow3({ shape: 'lan', mode: 'up', fail: 'postwire' });
  const relay = await runRow3({ shape: 'relay', mode: 'up', fail: 'postwire' });

  assert.deepEqual(lan.out, { ok: false, code: 'outcome_unknown', message: 'outcome_unknown', retryable: false });
  assert.equal(lan.tunnelDialled.length, 0);
  assert.equal(relay.tunnelDialled.length, 0);
  equivalent({ id: 'row 3 program op' }, lan.out, relay.out);
});

// =============================================================================================
// Row 4: the probe verdict
// =============================================================================================

test('row 4: the probe reads reachable on both shapes', async () => {
  const lan = await runRow4({ shape: 'lan', mode: 'up' });
  const relay = await runRow4({ shape: 'relay', mode: 'up' });

  assert.equal(lan.out.ok, true);
  assert.equal(lan.laneCalls.length, 0, 'a direct answer never consults the signed lane (LAN unchanged)');
  assert.equal(relay.laneCalls.length, 1, 'the relay route is proved over the signed lane');
  // This probe row carries no pin, so it is what makes the signed lane dialable at all: the relay
  // origin IS one of its application candidates (the sweep’s only route to a pin-less member).
  assert.deepEqual(peer.peerCandidates(probeRow()).map((c) => c.kind), ['other', 'relay']);
  equivalent({ id: 'row 4 probe verdict', project: probeProject }, lan.out, relay.out);
});

test('row 4: an identity mismatch is the SAME verdict on both shapes', async () => {
  const lan = await runRow4({ shape: 'lan', mode: 'up', identity: OTHER_ID });
  const relay = await runRow4({ shape: 'relay', mode: 'up', identity: OTHER_ID });

  assert.equal(lan.out.ok, false);
  assert.equal(lan.out.code, 'machine_identity_mismatch');
  assert.equal(relay.out.code, 'machine_identity_mismatch');
  equivalent({ id: 'row 4 probe verdict', project: probeProject }, lan.out, relay.out);
});

test('row 4: a POST-WIRE direct failure is no answer either — both shapes reach the SAME verdict', async () => {
  // The probe is a read-only GET, so its own rule is "no HTTP answer ⇒ try the signed
  // lane ONCE"; a post-wire fault on the direct address is no answer, so neither shape treats it as final —
  // and, critically, both shapes agree (the equivalence invariant this row exists to pin).
  const lan = await runRow4({ shape: 'lan', mode: 'up', fail: 'postwire' });
  const relay = await runRow4({ shape: 'relay', mode: 'up', fail: 'postwire' });

  assert.equal(lan.out.ok, true);
  assert.equal(relay.out.ok, true);
  equivalent({ id: 'row 4 probe verdict', project: probeProject }, lan.out, relay.out);
});

// =============================================================================================
// the meta-check — the comparator itself cannot silently pass
// =============================================================================================

test('meta: the matrix comparator THROWS when a divergent transport answers a different result', async () => {
  const row = { id: 'meta divergence' };

  // Identical results pass (the comparator is not vacuously throwing) …
  equivalent(row, { ok: true, result: { v: 1 } }, { ok: true, result: { v: 1 } });
  // … and a route-only difference (a different url answered) is NOT a divergence on its own.
  equivalent(row, { ok: true, result: { v: 1 }, url: LAN_URL }, { ok: true, result: { v: 1 }, url: RELAY_URL });

  // A deliberately divergent fake transport: the relay answers a DIFFERENT result. This must fail.
  assert.throws(
    () => equivalent(row, { ok: true, result: { v: 1 } }, { ok: true, result: { v: 2 } }),
    /disagree/,
    'a divergent relay answer must fail the comparator',
  );

  // Driven through a real row too: a LAN result vs a diverging relay result fails.
  const lan = await runRow1({ shape: 'lan', mode: 'up' });
  assert.throws(
    () => equivalent({ id: 'row 1 peer-lane op' }, lan.out, { ok: true, result: { stdout: 'DIFFERENT\n' } }),
    /disagree/,
  );
});

// Reference rows (ask/reply with a cited ruling/grant) live in tests/relay-lan-path-equivalence-refs.test.js.
