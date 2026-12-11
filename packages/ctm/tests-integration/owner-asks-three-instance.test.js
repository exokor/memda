'use strict';

// The owner-ask lane: every permission a session raises on any machine is shown, and answerable
// on ALL hubs — against THREE REAL CTM instances.
//
//
// Topology — the harness of tests-integration/hub-bridge-two-instance.test.js (whose proof
// already boots three instances, H + A + B), turned into TWO HUBS + ONE BOX
//
// hub A boots with its own data dir, pins the box through the REAL `POST /api/machines` (the
// manifest probe is the identity), then forwards a real create — which
// triggers the catalogue refresh that opens A's own CONTROL link to the box.
// hub B the same, its own CONTROL link. This is the whole point of the file: A and B are BOTH
//          hubs, and a box ask must reach BOTH of them with NO hub browser viewing the session.
//   box    its own data dir, the same three-entry CTM_SYNC_PEER_TOKENS map, so it authorises A's
//          and B's peer bearers (`X-CTM-Sync-Peer: ctm-hub-a` / `ctm-hub-b`).
//
// No fetch is stubbed and no handler is called directly: every request travels the real HTTP gate,
// the real auth context, the real router, the real WS dispatch and the real peer leg on all hosts.
//
// HOW THE APPROVAL IS SEEDED (driving a real one). `POST /api/approval/hook`
// (lib/api/permissions.js `handleApprovalHook`) is the box's OWN PreToolUse ingest — no test seam,
// no direct handler call. The call writes under `~/.claude/hooks/`, one of lib/approval-scope.js
// PROTECTED_RULES' `claude-hooks` entries, which the cascade answers with a TERMINAL `ask`
// (`protectedWriteGate` -> `reasonCode: 'protected_path_write'`, decidedBy `heuristic`) — a
// deterministic escalation needing no model call and no pre-existing permission rule.
// `resolveClaudeApprovalHookResponse` then PARKS it (server/parts/30-wait-state.js
// `_parkHookApproval`), and the park publishes the approval attention (`_raiseHookApprovalCard` ->
// `publishApprovalAttention` -> the outbox's `markDirty('attention')`), which is the ask asserted
// on below. The route does not answer until a human decides or the 590 s park deadline lapses, so
// the POST is fired WITHOUT awaiting its response; the box's own `GET /api/owner-asks?scope=local`
// is the barrier that proves the park landed.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { createMicrosoftOwnerWireFixture } = require('../tests/helpers/microsoft-owner-wire-fixture');
// The REAL owner-session login (the fetch-metadata owner proof was removed; see the module).
const { ownerWireHubEnv, loginOwnerWire, mintOwnerSession } = require('../tests/helpers/owner-session-wire');
// The peer-proof fixtures this file used to carry its own copies of (manifest key, roster push, the
// owner's coordinator pin, `apiWithHeaders`) — ONE copy, shared with the sibling integration files.
const {
  apiWithHeaders,
  manifestMemberKey,
  poolTokenOf,
  pushRosterWithKeys,
  pinCoordinator,
} = require('../tests/helpers/peer-proof-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const {
  BOX_TAG,
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
  configureRemotePair,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The three-machine peer credential map: every host carries the SAME map, signs with its own
// tag, and looks an inbound bearer up by the `X-CTM-Sync-Peer` id it presents. remote-pair.js's own
// two-host constant is replaced here through the same env key, so the fixture module needs no change.
const HUB_A_TAG = 'ctm-hub-a';
const HUB_B_TAG = 'ctm-hub-b';
const BOX_OFF_TAG = 'ctm-box-off';
const ALL_TAGS = [HUB_A_TAG, HUB_B_TAG, BOX_TAG, BOX_OFF_TAG];
const THREE_PEER_TOKENS = ALL_TAGS.map((tag) => `${tag}=${tag}-peer-token`).join(',');
const BOX_DISPLAY = 'wp6 box';

// --- The box-reach routing shadow -------------------------------------------------------------
//
// A FIFTH instance, `A2`, booted by the case at the END of this file: a box that is genuinely
// part of a CONFIGURED POPULATION (its own `machine-pool.json` plus an owner-pinned population
// assignment) AND holds a connected hub link to hub A — the exact fleet combination that broke
// (a configured population whose on-demand lane would refuse, and a connected hub). The
// case lives here rather than in hub-bridge-two-instance.test.js because that file is at its
// 1500-line cap AND carries a file-level quarantine entry (tests/quarantine.json) that would mute
// the regression; this file has headroom and is not quarantined.
const A2_TAG = 'ctm-box-a2';
const A2_DISPLAY = 'Box A A2';
// The pool id is the public half of the `ctmpool1_<poolId>.<secret>` token: 12 chars of the RFC 4648
// lowercase base32 alphabet (lib/machine-pool.js POOL_ID_RE), so `poolIdOf(token) === A2_POOL_ID`.
const A2_POOL_ID = 'wpa2brpoolab';
const A2_POOL_TOKEN = `ctmpool1_${A2_POOL_ID}.wp-a2-three-instance-secret`;
// A2's OWN env peer bearer. The add-by-URL pin (`POST /api/machines {url}`) probes the target with
// the DIALER's env peer id/token (lib/remote-machine-create/parts/02-peer-credential.js `forceEnv`,
// and a receiver authenticates an `X-CTM-Sync-Peer`-carrying request AS that peer — never as
// loopback — so hub A (which A2 pins by URL, and which pins A2 back) must carry A2's entry.
// This is the real fleet shape: one CTM_SYNC_PEER_TOKENS map shared by every machine, each host
// named by its own tag.
const A2_PEER_ENTRY = `${A2_TAG}=ctm-box-a2-peer-token`;
// Every host in this file ALSO carries A2's entry (the tests that booted before it simply never see
// a dial from A2, so the extra row is inert for them).
const PEER_TOKENS_WITH_A2 = `${THREE_PEER_TOKENS},${A2_PEER_ENTRY}`;
// The relay names B by THIS label — unique on hub A's registry, unlike the file's shared BOX_DISPLAY
// ('wp6 box'), which BOTH `box` and `boxOff` share. A label that is
// not in a box's cached hub roster simply yields no roster match and every connected hub stays a
// candidate (lib/hub-bridge-box.js `_relayCandidateHubs`), so the frame still reaches hub A,
// which resolves names against its LIVE registry (lib/hub-bridge-relay-ops.js step (b)).
const LABEL_B = 'wp2 relay box B';
const WP2_CALLER_SESSION = 'wp2-box-reach-caller-0000-00000001';
const WP2_B_SESSION = 'wp2-box-reach-b-target-0000-00001';
// The PAIRED state, written into every data dir BEFORE boot (the shape lib/machine-pool.js
// persists — tests-integration/box-peer-direct.test.js:402 and
// tests-integration/member-relay-advertise.test.js:236 are the same fixture).
//
// WHY A REAL POOL IS REQUIRED HERE AND A PEER-TOKEN MAP IS NOT ENOUGH. `ownerAuthOf`
// (lib/program/owner-auth.js) admits a PEER's owner assertion only when the inbound request
// authenticated as `source === 'machine-pool'`, which lib/auth-context.js
// `resolveSyncPeerToken` produces ONLY for a `ctmpool1_` pool secret — an env `CTM_SYNC_PEER_TOKENS`
// bearer resolves to `source: 'sync-peer-token'` and is refused (that refusal is exactly what
// tests/owner-asks-decide.test.js pins at the unit level). And lib/remote-machine-create.js
// `buildPeerControlHeaders` sends the pool secret to a target only when the pool lists that target as
// a MEMBER, so the member list has to name the boxes. Ids are fixed by CTM_INSTANCE_TAG, not minted
// at boot (see member-relay-advertise.test.js's own note), which is what makes this writable up
// front.
const POOL_TOKEN = 'ctmpool1_wp6ownerasks.wp6-owner-asks-three-instance-secret';
function writePoolFile(dir) {
  const poolFile = JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: ALL_TAGS,
  }, null, 2);
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), poolFile, { mode: 0o600 });
}

// The 2 s acceptance window used for the hub-side reads.
const HUB_WINDOW_MS = 2000;
// The seed itself is a real approval cascade on the box, so its own barrier gets the usual guard.
const SEED_WINDOW_MS = Math.min(HANG_GUARD_MS, 30000);

let tmpRoot = '';
let boxDir = '';
let hubADir = '';
let hubBDir = '';
let box = null;
let hubA = null;
let hubB = null;
let boxInstanceId = '';
let hubAInstanceId = '';
let hubBInstanceId = '';
// The two HUBS' real Microsoft-owner wire fixtures (tests/helpers/microsoft-owner-wire-fixture.js):
// each hub boots its OIDC adapter against the fixture (CTM_OWNER_WIRE_ENABLED=1), so the owner's
// inbox click can present a REAL `__Host-ctm_owner` session — `ownerAuthOf` branch (a), the desktop/
// mobile owner proof kept in place (lib/program/owner-auth.js).
let hubAOwnerFixture = null;
let hubBOwnerFixture = null;
// The owner's own click headers (real owner cookie + csrf + the fixture Host/Origin), one per hub —
// `loginOwnerWire` builds them in the before hook. `null` until that login has run.
let ownerHeadersA = null;
let ownerHeadersB = null;
// Extra hub-A owner sessions, minted in the before hook (`mintOwnerSession`). A FRESH owner session is
// a FRESH `owner:<sessionId>` principal, so each case's owner-session mutations are charged to their
// OWN rate bucket (lib/auth-rate-limit.js `mutation`: burst 5 / 30 per min, lib/microsoft-owner-runtime.js
// `deviceId`). The routing plan isolates the cases that would otherwise crowd one bucket: the flood
// gets a session of its own, that case's real calls get another, and the phone-decision case gets its own so it can no
// longer be starved by the flood. `null` until the before hook mints them.
let ownerHeaders6f = null;
let ownerHeaders6fFlood = null;
let ownerHeaders5a = null;
// The flag-off box (CTM_OWNER_ASKS=0), booted by its test.
let boxOff = null;
let boxOffDir = '';
let boxOffInstanceId = '';
// A configured population with a connected hub, booted by its test at the end.
let boxA2 = null;
let boxA2Dir = '';
let boxA2InstanceId = '';
// The member for that case: a real CTM instance whose tag is deliberately NOT in hub A's pool member
// list (ALL_TAGS), booted by the test. See the block comment.
let boxFar = null;
let boxFarDir = '';
let boxFarInstanceId = '';
// Every browser socket this file opens, so the "no viewer link" assertion and `after()` can see them.
const browserSockets = [];

const SESSION_VIA_A = 'wp6-owner-asks-via-a-0000-0000-0001';
const SESSION_VIA_B = 'wp6-owner-asks-via-b-0000-0000-0002';
const RESTART_SESSION_VIA_A = 'wp6-owner-asks-restart-a-0000-00000001';
const RESTART_SESSION_VIA_B = 'wp6-owner-asks-restart-b-0000-00000002';
// The flood test's own demands: fresh sessions so its control links are its own.
const SESSION_6F_A = 'wp6-owner-asks-6f-a-0000-0000-000a';
const SESSION_6F_B = 'wp6-owner-asks-6f-b-0000-0000-000b';
// The hostile-dial test's own sessions: a pending park on each is the payload a pre-auth frame would have leaked.
const SESSION_F1_A = 'wp6-owner-asks-f1-a-0000-0000-000f';
const SESSION_F1_B = 'wp6-owner-asks-f1-b-0000-0000-0010';
const SESSION_F1_C = 'wp6-owner-asks-f1-c-0000-0000-0011';
// The sessions for that case (see the block below). The `*_CALLER` pair live LOCALLY on hub B — that is
// what satisfies the local-origin lane's proof (`localSession`, the session's own startup row)
// and the `*_BOX` pair are created on the box THROUGH hub B, which is what opens the CONTROL link the
// relay travels on.
const SESSION_5A_CALLER = 'wp5-caller-on-hub-b-0000-00000501';
const SESSION_5B_CALLER = 'wp5-caller-on-hub-b-0000-00000502';
const SESSION_5A_BOX = 'wp5-box-session-a-0000-00000005';
const SESSION_5B_BOX = 'wp5-box-session-b-0000-00000006';
// The far-member case's own member. Its tag is NOT one of hub A's pool members (`ALL_TAGS`), which is exactly the
// property it needs: hub A then dials it with its ENV peer bearer rather than the pool secret
// (lib/remote-machine-create/parts/02-peer-credential.js `buildPeerControlHeaders`).
const FAR_TAG = 'ctm-box-far';
const FAR_DISPLAY = 'wp5 far box';

function wsUrlFor(server) {
  return `ws://127.0.0.1:${server.port}`;
}

// The raw peer-link dial. `x-ctm-peer-link: control` is the ADVISORY role header a hub sends
// (lib/remote-machine-create.js), never an auth input, so a hostile client can send it alone. The
// `x-ctm-test-remote` header (honoured only because the box boots CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1)
// makes the box read this dial as a NON-loopback client, exactly as a real foreign attacker would be
// read — without it the test's own 127.0.0.1 socket takes the trusted-loopback shortcut instead.
const RAW_REMOTE_HEADERS = Object.freeze({ 'x-ctm-test-remote': '1' });
/** The peer-control headers of an AUTHORISED dial: the pool bearer + the peer id (buildPeerControlHeaders). */
function authorisedPeerHeaders() {
  return { Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': HUB_A_TAG, 'x-ctm-peer-link': 'control' };
}

/**
 * Open a raw WebSocket with explicit headers and record EVERY frame it is written and its close code.
 * The window is the socket's own life: nothing is scripted and no handler is called directly.
 */
function openRawControlSocket(server, headers) {
  const ws = new WebSocket(`${wsUrlFor(server)}/`, { headers });
  const seen = { frames: [], closeCode: null, closeReason: '' };
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(raw.toString()); } catch { /* expected: an unknown or non-JSON frame */ }
    if (msg) seen.frames.push(msg);
  });
  ws.on('close', (code, reason) => { seen.closeCode = code; seen.closeReason = String(reason || ''); });
  // A refused handshake surfaces as the close code; never let it reject this helper's own promise.
  ws.on('error', () => { /* expected: the verdict is the close code */ });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw control socket did not open')), Math.min(HANG_GUARD_MS, 15000));
    ws.once('open', () => { clearTimeout(timer); resolve({ ws, seen }); });
  });
}

function ownerAskFrames(seen) {
  return seen.frames.filter((frame) => frame && frame.type === 'owner-asks');
}

function openBrowserSocket(wsUrl) {
  return connectTerminalWebSocket(wsUrl).then((ws) => {
    browserSockets.push(ws);
    return ws;
  });
}

// The owner's own click, as a browser sends it, and the peer-proof fixtures this file used to carry
// its own copies of, both live in shared modules now:
//
//   * `ownerWireHubEnv` / `loginOwnerWire` / `mintOwnerSession` (tests/helpers/owner-session-wire.js):
//     the REAL Microsoft owner session a click must present. An earlier review removed the old header-only
//     proof (`Sec-Fetch-Site` + `Sec-Fetch-Mode`); lib/program/owner-auth.js `ownerAuthOf` branch (a)
//     is the only desktop/mobile proof left, so a test must log a real owner session in.
//   * `manifestMemberKey` / `poolTokenOf` / `pushRosterWithKeys` / `pinCoordinator` / `apiWithHeaders`
//     (tests/helpers/peer-proof-fixture.js): the proven-peer seeding the relay binding needs.
//
// `apiWithHeaders` is imported from peer-proof-fixture and returns `{status, body, text}` (no response
// headers); the owner-session-wire module carries its own header-reading request helper because an
// owner login is proven by `Location`/`Set-Cookie`.

// ---------------------------------------------------------------------------------------------
// The relay actor binding, seeded the PRODUCTION way (lib/api/hub-bridge.js `handleRelay`).
// Copied from tests-integration/hub-bridge-two-instance.test.js.
//
// A relay dial is a PEER DIAL: it carries an Ed25519 RFC 9421 signature and the receiver proves it
// against the signer's `peer.memberKey`, resolved through a registry row that BOTH is a pool member
// AND carries the key (lib/peer-identity.js `_rosterKeyFor`). A registry row written by a manifest
// probe (`POST /api/machines {url}`) or a pairing carries NO key, so without the roster push below
// every relay dial arrives UNSIGNED — `lib/api/hub-bridge.js` `handleRelay` then reads an empty
// `provenInstanceId` and answers 403 `relay_actor_untrusted`, which the dialling hub reports as
// `machine_unreachable`. The push is the only production channel that carries a key.
// ---------------------------------------------------------------------------------------------
// The relay actor binding is seeded the PRODUCTION way (lib/api/hub-bridge.js `handleRelay`).
//
// A relay dial is a PEER DIAL: it carries an Ed25519 RFC 9421 signature and the receiver proves it
// against the signer's `peer.memberKey`, resolved through a registry row that BOTH is a pool member
// AND carries the key (lib/peer-identity.js `_rosterKeyFor`). A registry row written by a manifest
// probe (`POST /api/machines {url}`) or a pairing carries NO key, so without the roster push every
// relay dial arrives UNSIGNED — `lib/api/hub-bridge.js` `handleRelay` then reads an empty
// `provenInstanceId` and answers 403 `relay_actor_untrusted`, which the dialling hub reports as
// `machine_unreachable`. The push is the only production channel that carries a key.
//
// The four helpers that do this — `manifestMemberKey`, `poolTokenOf`, `pushRosterWithKeys` and
// `pinCoordinator` — live in tests/helpers/peer-proof-fixture.js (one copy, shared with the sibling
// integration files) and are imported at the top of this file. The `before` hook below wires them.
// ---------------------------------------------------------------------------------------------

let seedSeq = 0;
// Diagnostic capture (never an assertion input): the hook route's own answer, when it ANSWERS. A
// PARKED hook call never answers (it waits for the human or the 590 s deadline), so a captured
// response here means the seed did NOT park — the barrier below then reports it verbatim.
let lastSeedResponse = null;

/**
 * Seed ONE approval-shaped owner ask on `server` for `sessionId`, through that instance's OWN HTTP
 * surface (see the file header). Fired WITHOUT awaiting the response — the route answers only when
 * the park resolves.
 */
function seedApprovalAsk(server, sessionId) {
  seedSeq += 1;
  const payload = {
    session_id: sessionId,
    cwd: '/tmp',
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    // A protected path (`.claude/hooks/`): the deterministic terminal-`ask` escalation. The name is
    // unique per seed so no session-level dedupe can swallow a second seed.
    tool_input: { file_path: `~/.claude/hooks/wp6-owner-asks-seed-${seedSeq}.sh`, content: '#!/bin/sh\n' },
  };
  const raw = Buffer.from(JSON.stringify(payload));
  lastSeedResponse = null;
  const req = http.request(`${server.url}/api/approval/hook`, {
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': raw.length },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => { lastSeedResponse = { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8').slice(0, 400) }; });
  });
  // REPORT: a seed that never connects is diagnosed by the barrier below (the ask never appears),
  // never swallowed into a false pass.
  req.on('error', (error) => { lastSeedResponse = { status: 0, text: String((error && error.message) || error) }; });
  req.end(raw);
}

/** This machine's OWN frame (`?scope=local`) — the box-side read of lib/api/owner-asks.js. */
async function localOwnerAsks(server) {
  const res = await api(server, 'GET', '/api/owner-asks?scope=local');
  assert.equal(res.status, 200, `GET /api/owner-asks?scope=local: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body;
}

/** The merged inbox a hub serves (lib/owner-asks-hub.js `merged()`). */
async function mergedOwnerAsks(server) {
  const res = await api(server, 'GET', '/api/owner-asks');
  assert.equal(res.status, 200, `GET /api/owner-asks: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body;
}

function asksOf(body, machineId, predicate = () => true) {
  const asks = Array.isArray(body && body.asks) ? body.asks : [];
  return asks.filter((ask) => ask && ask.machine === machineId && predicate(ask));
}

function machineEntry(body, machineId) {
  const machines = Array.isArray(body && body.machines) ? body.machines : [];
  return machines.find((entry) => entry && entry.machine === machineId) || null;
}

/** Poll a box's OWN inbox until the parked approval for `sessionId` is there (the seed barrier). */
function waitForLocalAsk(server, machineId, sessionId) {
  return waitFor(async () => {
    const body = await localOwnerAsks(server);
    return asksOf(body, machineId, (ask) => ask.kind === 'approval' && ask.sessionId === sessionId)[0] || false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 100, label: `the box publishes the parked approval for ${sessionId}` });
}

/** Poll BOTH hubs until each one's merged inbox carries `askId` for `machineId`. */
function waitForAskOnBothHubs(machineId, askId, timeoutMs = HUB_WINDOW_MS) {
  return waitFor(async () => {
    const [a, b] = await Promise.all([mergedOwnerAsks(hubA), mergedOwnerAsks(hubB)]);
    const onA = asksOf(a, machineId, (ask) => ask.id === askId)[0];
    const onB = asksOf(b, machineId, (ask) => ask.id === askId)[0];
    if (!onA || !onB) return false;
    return { a, b, onA, onB };
  }, { timeoutMs, intervalMs: 100, label: `the ask ${askId} reaches BOTH hubs` });
}

/** Poll BOTH hubs until `askId` is gone from each one's merged inbox. */
function waitForAskGoneFromBothHubs(machineId, askId, timeoutMs = HUB_WINDOW_MS) {
  return waitFor(async () => {
    const [a, b] = await Promise.all([mergedOwnerAsks(hubA), mergedOwnerAsks(hubB)]);
    const onA = asksOf(a, machineId, (ask) => ask.id === askId)[0];
    const onB = asksOf(b, machineId, (ask) => ask.id === askId)[0];
    return (!onA && !onB) ? { a, b } : false;
  }, { timeoutMs, intervalMs: 100, label: `the ask ${askId} leaves BOTH hubs` });
}

/** Poll BOTH hubs until the box's machine entry carries `stale` as asked. */
function waitForBoxStale(stale, what, timeoutMs = Math.min(HANG_GUARD_MS, 60000)) {
  return waitFor(async () => {
    const [a, b] = await Promise.all([mergedOwnerAsks(hubA), mergedOwnerAsks(hubB)]);
    const onA = machineEntry(a, boxInstanceId);
    const onB = machineEntry(b, boxInstanceId);
    if (!onA || !onB) return false;
    if (onA.stale !== stale || onB.stale !== stale) return false;
    return { a, b, onA, onB };
  }, { timeoutMs, intervalMs: 100, label: what });
}

/** The env every host in this file boots with: the three-entry map plus A2's own entry (see above). */
function threeHostEnv(tag) {
  return (port, url) => ({
    ...hostEnv(tag),
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS_WITH_A2,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
  });
}

/**
 * The BOX's own env, at boot AND at the restart. The raw hostile dial must reach it as a
 * NON-loopback client (lib/auth-context.js `shouldForceRemoteForTest`, honoured only when the box
 * declares CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1 and the request carries `x-ctm-test-remote: 1`), so the
 * bare 127.0.0.1 trusted-loopback shortcut is skipped for that one client exactly as it is for a real
 * foreign dialer. Applied to EVERY box boot so a restart cannot silently drop the seam.
 */
function boxEnv() {
  return (port, url) => ({ ...threeHostEnv(BOX_TAG)(port, url), CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1' });
}

/** Pin a `box`-like server on `hub` (the REAL manifest probe) and open its CONTROL link with one
 * demand. The demand's browser socket is closed again, so no viewer is left on the session. */
async function pinAndDemand(hub, target, sessionId, label) {
  const registered = await api(hub, 'POST', '/api/machines', { url: target.url, displayName: BOX_DISPLAY });
  assert.equal(registered.status, 200, `POST /api/machines on ${label}: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, await readInstanceId(target));
  assert.equal(registered.body.machine.health, 'reachable');
  const ws = await openBrowserSocket(wsUrlFor(hub));
  const created = await createOnBox(undefined, {
    ...liveCreateFrame({ id: sessionId, label }),
    machine: registered.body.machine.instanceId,
  }, `${label}: the box creates the session`, ws);
  assert.equal(created.frame.type, 'created', `${label}: the box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, registered.body.machine.instanceId, `${label}: the session lives on the box`);
  ws.close();
  return created.frame.id;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-asks-3-hub-'));
  boxDir = path.join(tmpRoot, 'box');
  hubADir = path.join(tmpRoot, 'hub-a');
  hubBDir = path.join(tmpRoot, 'hub-b');
  for (const dir of [boxDir, hubADir, hubBDir]) {
    fs.mkdirSync(dir, { recursive: true });
    writePoolFile(dir);
  }

  box = await startServer({
    dataDir: boxDir,
    env: boxEnv(),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  // The two hubs boot with the owner-wire fixture (see the helper block): the owner's inbox click on
  // either hub presents a REAL owner session — `ownerAuthOf` branch (a), the only desktop/mobile proof
  // kept (lib/program/owner-auth.js).
  hubAOwnerFixture = createMicrosoftOwnerWireFixture({
    // Six subjects because hub A logs the owner in FIVE times (the enrollment login + four bound
    // logins): the fixture keys each `/api/auth/microsoft/start` to `subjects[index]`, and every one
    // must be the SAME owner subject (the bound account) or the later logins would mint a stranger.
    dataDir: hubADir, subjects: new Array(6).fill('wp6-owner-wire-subject'),
  });
  hubBOwnerFixture = createMicrosoftOwnerWireFixture({
    // Hub B logs the owner in once (two starts: the enrollment candidate + the bound login).
    dataDir: hubBDir, subjects: new Array(2).fill('wp6-owner-wire-subject'),
  });
  hubA = await startServer({ dataDir: hubADir, env: ownerWireHubEnv(threeHostEnv(HUB_A_TAG), hubAOwnerFixture), readyTimeoutMs: HANG_GUARD_MS });
  hubB = await startServer({ dataDir: hubBDir, env: ownerWireHubEnv(threeHostEnv(HUB_B_TAG), hubBOwnerFixture), readyTimeoutMs: HANG_GUARD_MS });
  await hubAOwnerFixture.waitForPreload();
  await hubBOwnerFixture.waitForPreload();

  boxInstanceId = await readInstanceId(box);
  hubAInstanceId = await readInstanceId(hubA);
  hubBInstanceId = await readInstanceId(hubB);
  assert.equal(new Set([boxInstanceId, hubAInstanceId, hubBInstanceId]).size, 3, 'three genuinely distinct machines');

  // The owner is logged in on BOTH hubs, so a click on either hub's inbox is a real owner session.
  ownerHeadersA = await loginOwnerWire(hubA, hubAOwnerFixture, 'hub A');
  ownerHeadersB = await loginOwnerWire(hubB, hubBOwnerFixture, 'hub B');
  // ...plus the per-case hub-A sessions the decision isolates (see the declaration block): the flood's
  // real calls, the flood, and the phone-decision case each mint their OWN session so they cannot starve one another.
  ownerHeaders6f = await mintOwnerSession(hubA, hubAOwnerFixture, 'flood case');
  ownerHeaders6fFlood = await mintOwnerSession(hubA, hubAOwnerFixture, 'flood burst');
  ownerHeaders5a = await mintOwnerSession(hubA, hubAOwnerFixture, 'phone decision');

  // --- relay actor binding, seeded the production way (see the helper block above) ------------
  // The BOX is the box whose inbox A and B relay into. It must
  // (1) hold a registry row for each hub — the manifest probe is the identity — so the roster
  // push below has a row to layer the hub's member key onto, and (2) know that hub A is its
  // pool COORDINATOR, because there the relayed actor (A2) is not the proven caller (hub A).
  //
  // boxFar is deliberately NOT seeded: its whole point is to REFUSE hub A's forward, and a
  // proven hub A it trusts would admit it instead.
  for (const [hub, label] of [[hubA, 'hub A'], [hubB, 'hub B']]) {
    const probed = await api(box, 'POST', '/api/machines', { url: hub.url });
    assert.equal(probed.status, 200, `the box probes ${label}'s manifest: ${probed.status} ${probed.text.slice(0, 300)}`);
  }
  const hubAMemberKey = await manifestMemberKey(hubA);
  const hubBMemberKey = await manifestMemberKey(hubB);
  // Two pushes, one per hub: each push layers ONLY its own hub's key (the sender's own row), and the
  // other hub's row rides back with no `peer` block, which the upsert keeps (see the helper).
  await pushRosterWithKeys(box, boxDir, hubAInstanceId, { [hubAInstanceId]: { memberKey: hubAMemberKey, relayOrigins: [] } });
  await pushRosterWithKeys(box, boxDir, hubBInstanceId, { [hubBInstanceId]: { memberKey: hubBMemberKey, relayOrigins: [] } });
  await pinCoordinator(box, boxInstanceId, hubAInstanceId, 'the box names hub A (which brokers A2\'s relayed call) as its pool coordinator');

  // remote-pair.js's per-file values are bound to hub A (this file opens its own sockets).
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: wsUrlFor(hubA), boxInstanceId });
});

after(async () => {
  for (const ws of browserSockets) {
    try { ws.close(); } catch { /* expected: best-effort teardown */ }
  }
  for (const srv of [boxTap, boxFar, boxA2, boxOff, box, hubA, hubB]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: an already-stopped host */ }
  }
  box = null;
  hubA = null;
  hubB = null;
  boxOff = null;
  boxA2 = null;
  boxFar = null;
  boxTap = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a parked approval on the box reaches BOTH hubs, with no viewer link open', async () => {
  // The two demands: each hub pins the box and opens its OWN CONTROL link to it.
  await pinAndDemand(hubA, box, SESSION_VIA_A, 'wp6 via A');
  await pinAndDemand(hubB, box, SESSION_VIA_B, 'wp6 via B');

  // The box now knows TWO hubs — the two CONTROL links the demands opened.
  const status = await waitFor(async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    if (res.status !== 200) return false;
    const hubIds = (res.body.hubs || []).map((entry) => entry.hubInstanceId).sort();
    return hubIds.length === 2 && hubIds.includes(hubAInstanceId) && hubIds.includes(hubBInstanceId) ? res.body : false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 100, label: 'the box registers BOTH hubs\' CONTROL links' });
  assert.equal(status.hubs.length, 2);

  // Precondition, asserted rather than assumed: NO viewer link is open. Every browser socket
  // this file opened carried one create demand and is closed again. No deadline of its own: the
  // condition has no acceptance window (it is the harness's own teardown), so the file's hang guard
  // is the right bound — a short literal here would be a load verdict, not a verdict about the code.
  await waitFor(() => browserSockets.every((ws) => ws.readyState === 3), {
    intervalMs: 50, label: 'every demand socket is CLOSED (no hub browser views the session)',
  });

  // Seed the approval through the box's own PreToolUse ingest, then wait on the box's OWN inbox for
  // the park (the seed's causal barrier — a real cascade, never a fixed sleep).
  seedApprovalAsk(box, SESSION_VIA_A);
  const local = await waitForLocalAsk(box, boxInstanceId, SESSION_VIA_A);
  assert.equal(local.machine, boxInstanceId, 'the ask is attributed to the box');
  assert.equal(local.id.startsWith('approval:'), true, local.id);
  // A hook park carries `actionable: false` for the in-session chip (it is answered from the Pending
  // card), but it is decidable from a hub: lib/owner-asks.js offers Allow/Deny for kind hook_park, and
  // Below resolves this very item through POST /api/owner-asks/decide.
  assert.deepEqual(local.actions, ['allow', 'deny', 'open'], 'a hook park is decidable from a hub');
  assert.equal(local.ref.approvalId, local.id.slice('approval:'.length));

  // Both hubs see it inside the 2 s window, attributed to the box, from a FRAME (not the
  // Row bridge) with the link up.
  const seen = await waitForAskOnBothHubs(boxInstanceId, local.id, HUB_WINDOW_MS);
  for (const [label, body, ask] of [['A', seen.a, seen.onA], ['B', seen.b, seen.onB]]) {
    assert.equal(ask.machine, boxInstanceId, `hub ${label}: the ask's machine is the box`);
    assert.equal(ask.kind, 'approval', `hub ${label}: the ask is an approval`);
    const entry = machineEntry(body, boxInstanceId);
    assert.ok(entry, `hub ${label}: the box has a machine entry`);
    assert.equal(entry.derived, false, `hub ${label}: the entry came from a FRAME, not the row bridge`);
    assert.equal(entry.stale, false, `hub ${label}: the box's link is up`);
    // The box's default display name is its hostname with the mDNS `.local` dropped
    // (lib/instance-manifest.js hostLabel), so a `.local` host must not fail this check.
    assert.equal(entry.machineName, os.hostname().replace(/\.local$/i, ''), `hub ${label}: the entry is named by the box's own display name`);
  }
});

test('a decide that fails the owner predicate is 403 and the box\'s item is untouched', async () => {
  const ask = await waitForLocalAsk(box, boxInstanceId, SESSION_VIA_A);
  await waitForAskOnBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);

  // No `Sec-Fetch-*` metadata, no owner assertion, no device token: `ownerAuthOf` refuses, and the
  // route must refuse BEFORE it decides or forwards anything.
  const unauth = await api(hubA, 'POST', '/api/owner-asks/decide', { machine: boxInstanceId, id: ask.id, decision: 'allow' });
  assert.equal(unauth.status, 403, `${unauth.status} ${unauth.text.slice(0, 300)}`);
  assert.equal(unauth.body.error, 'owner_required');

  // "Untouched" asserted on the OWNING machine and on both hubs.
  assert.equal(asksOf(await localOwnerAsks(box), boxInstanceId, (item) => item.id === ask.id).length, 1, 'the box still holds the ask');
  const [a, b] = await Promise.all([mergedOwnerAsks(hubA), mergedOwnerAsks(hubB)]);
  assert.equal(asksOf(a, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub A still holds the ask');
  assert.equal(asksOf(b, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub B still holds the ask');
});

test('a non-coordinator hub B decide resolves the ask; a late answer on coordinator hub A is 409', async () => {
  const ask = await waitForLocalAsk(box, boxInstanceId, SESSION_VIA_A);
  await waitForAskOnBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);

  // (hub-browser-approve): hub B is NOT the box's pool coordinator — the before
  // hook pins hub A — but it is a PROVEN pool member, so the owner credential it vouches for is admitted
  // on the box (lib/program/owner-auth.js branch (c) no longer narrows to an owner machine). Before
  // this relay was 502 owner_refused_relay.
  const decided = await apiWithHeaders(hubB, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'allow' }, ownerHeadersB);
  assert.equal(decided.status, 200, `hub B decide: ${decided.status} ${decided.text.slice(0, 400)}`);
  assert.equal(decided.body.ok, true);
  assert.equal(decided.body.state, 'resolved', 'the box resolved the parked hook approval');
  assert.equal(decided.body.relayedBy, hubBInstanceId, 'hub B relayed it');

  // The decision changed the box's set, so the next snapshot drops the id on BOTH hubs.
  await waitForAskGoneFromBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);

  // A LATE answer, routed through the coordinator hub A, is a clean refusal mapped from the
  // owner's own outcome (the item is gone from the box's set, and no hub stores a decision).
  const late = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'allow' }, ownerHeadersA);
  assert.equal(late.status, 409, `hub A late decide: ${late.status} ${late.text.slice(0, 400)}`);
  assert.equal(late.body.error, 'already_decided');
});

test('stopping the box marks its entry stale on both hubs (items kept); a restart clears it', async () => {
  // A SECOND ask, so the restart case has a live item to keep while the box is down (the first is resolved).
  seedApprovalAsk(box, SESSION_VIA_A);
  const ask = await waitFor(async () => {
    const body = await localOwnerAsks(box);
    const pending = asksOf(body, boxInstanceId, (item) => item.kind === 'approval' && item.sessionId === SESSION_VIA_A);
    return pending.length ? pending[pending.length - 1] : false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 100, label: 'the box publishes the restart-case ask' });
  await waitForAskOnBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);

  const boxPort = box.port;
  await box.stop();
  box = null;

  // The CONTROL link drops, the set is KEPT and marked stale — on BOTH hubs.
  const stale = await waitForBoxStale(true, 'both hubs mark the stopped box stale');
  assert.equal(asksOf(stale.a, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub A kept the box\'s item');
  assert.equal(asksOf(stale.b, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub B kept the box\'s item');

  // Restart on the SAME data dir (hence the same minted identity) and the SAME leased port.
  box = await startServer({ dataDir: boxDir, port: boxPort, env: boxEnv(), readyTimeoutMs: HANG_GUARD_MS });
  assert.equal(await readInstanceId(box), boxInstanceId, 'the restarted box keeps its own identity');

  // The hub re-dials on a fresh DEMAND: the real manifest pin heals the row the dropped link left
  // unreachable, and a newly opened CONTROL link is handed the current snapshot immediately.
  await pinAndDemand(hubA, box, RESTART_SESSION_VIA_A, 'wp6 restart via A');
  await pinAndDemand(hubB, box, RESTART_SESSION_VIA_B, 'wp6 restart via B');

  const cleared = await waitForBoxStale(false, 'both hubs clear the stale flag after the box restarts');
  assert.ok(cleared.onA.bootId.length > 0, 'the restarted box framed a new boot id');
  assert.equal(cleared.onA.machine, boxInstanceId, 'the cleared entry is still the same machine identity');
  // NO replay: the park died with the old process (attention state is in-process by design, and the flag adds
  // no duration and this lane has no durable log), so the restarted box reports its own empty set.
  assert.deepEqual(asksOf(cleared.a, boxInstanceId), [], 'hub A holds the restarted box\'s own (empty) set');
  assert.deepEqual(asksOf(cleared.b, boxInstanceId), [], 'hub B holds the restarted box\'s own (empty) set');
});

/* ================================================================================================
 * `CTM_OWNER_ASKS=0` on a box means NO outbox at all — no frame is ever sent and no
 * route is registered. The flag is read once at boot (lib/owner-asks.js
 * `createOwnerAskOutboxIfEnabled`), so this needs its OWN instance, booted here and pinned +
 * demanded exactly like the other box.
 *
 * The test asserts WHICHEVER the code does and documents it. The observed
 * behaviour on this revision is the second branch: the hub serves that machine through the row
 * bridge — `derived: true` on the machine entry and on its items — because the approval CASCADE is
 * untouched by the flag, so the park still publishes attention and the box's mirrored session row
 * still carries `wait.approval.requestId`. No frame exists (the outbox was never constructed).
 * ============================================================================================== */

test('with CTM_OWNER_ASKS=0 the box sends no frame — the hub shows it only through the row bridge', async () => {
  boxOffDir = path.join(tmpRoot, 'box-off');
  fs.mkdirSync(boxOffDir, { recursive: true });
  writePoolFile(boxOffDir);
  boxOff = await startServer({
    dataDir: boxOffDir,
    env: (port, url) => ({ ...threeHostEnv(BOX_OFF_TAG)(port, url), CTM_OWNER_ASKS: '0' }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  boxOffInstanceId = await readInstanceId(boxOff);
  assert.notEqual(boxOffInstanceId, boxInstanceId, 'a fourth, distinct machine');

  // On the wire: the lane's read surface does not exist on this box (no route was registered).
  const offRoute = await api(boxOff, 'GET', '/api/owner-asks?scope=local');
  assert.equal(offRoute.status, 404, `a CTM_OWNER_ASKS=0 box does not register the route: ${offRoute.status} ${offRoute.text.slice(0, 200)}`);

  // Its OWN CONTROL link to hub A, opened by the same real demand.
  const offSessionId = await pinAndDemand(hubA, boxOff, 'wp6-owner-asks-off-0000-00000001', 'wp6 flag-off via A');
  // The SAME real seed on this box: the approval cascade is untouched by the flag (only the FRAME
  // is), so the park still happens, its attention is still published, and the session row the hub
  // mirrors still carries `wait.approval.requestId`.
  seedApprovalAsk(boxOff, offSessionId);

  // The seed's barrier, read from the BOX's own ledger (`GET /api/runtime/approvals`,
  // lib/api/runtime-approvals.js) — the durable row `_parkHookApproval` writes for the park. It is
  // the same park whose ATTENTION the row bridge reads off the session row, and it proves the park
  // landed on a box whose owner-ask lane is off (the approval cascade is untouched by the flag).
  const OFF_LEDGER = `/api/runtime/approvals?session_id=${encodeURIComponent(offSessionId)}&status=pending`;
  let lastLedger = null;
  const parked = await waitFor(async () => {
    const res = await api(boxOff, 'GET', OFF_LEDGER);
    lastLedger = res;
    if (res.status !== 200) return false;
    const rows = (res.body && res.body.approvals) || [];
    return rows.find((row) => String((row && row.approval_id) || '').startsWith('hook:')) || false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 100, label: 'the flag-off box parked the approval (its own ledger names the hook row)' })
    .catch((error) => assert.fail(`${error.message}\nledger read: ${lastLedger && lastLedger.status} ${lastLedger && String(lastLedger.text).slice(0, 600)}\nhook answer: ${JSON.stringify(lastSeedResponse)}`));
  assert.equal(parked.status, 'pending');

  // A fresh demand re-fetches that box's catalogue on hub A (the SAME real create path the first
  // demand used), so the hub's mirrored row — not just this box's own state — carries the wait.
  await pinAndDemand(hubA, boxOff, 'wp6-owner-asks-off-2-0000-0000-0002', 'wp6 flag-off refresh demand');

  // OBSERVED, AND THEREFORE ASSERTED: the hub shows this box ONLY through the row bridge —
  // a `derived:true` entry and `derived:true` items, never a frame. Wait for the bridge to
  // see the park, then pin the exact shape.
  const observed = await waitFor(async () => {
    const merged = await mergedOwnerAsks(hubA);
    return asksOf(merged, boxOffInstanceId).length ? merged : false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 200, label: 'the flag-off box shows through the hub\'s row bridge' });

  const entry = machineEntry(observed, boxOffInstanceId);
  assert.ok(entry, 'the flag-off box still has a machine entry (from the catalogue rows)');
  assert.equal(entry.derived, true, 'the entry is DERIVED — a CTM_OWNER_ASKS=0 box never framed');
  assert.equal(entry.bootId, '', 'a derived entry carries no boot id (nothing framed one)');
  assert.equal(entry.machine, boxOffInstanceId);
  const derived = asksOf(observed, boxOffInstanceId);
  assert.equal(derived.length, 1, `exactly one derived ask: ${JSON.stringify(derived)}`);
  assert.equal(derived[0].derived, true);
  assert.equal(derived[0].kind, 'approval');
  assert.equal(derived[0].sessionId, offSessionId);
  assert.deepEqual(
    asksOf(observed, boxOffInstanceId, (ask) => ask.derived !== true), [],
    'no FRAMED ask exists for a CTM_OWNER_ASKS=0 box (the outbox was never constructed)',
  );
});

/* ================================================================================================
 * Opening a session must
 * NOT hide an undecided hook park. The browser's session-open dismiss travels the REAL HTTP gate on the
 * coordinator hub A, the REAL pool peer leg to the box, and the box's own decide route — which refuses
 * it 409 `not_dismissible`. Every request rides hub A (the only hub the box admits as an owner machine)
 * on a per-case fresh owner session; the item stays on BOTH hubs; the ONE real decision still resolves
 * the park; a late answer is the same 409 already_decided the first case pins.
 * ============================================================================================== */

test('a session-open dismiss of a hook park is refused on the box, and the item stays on BOTH hubs', async () => {
  // Fresh demands open A's and B's OWN CONTROL links to the (restarted) box and create the
  // sessions this park lands on — no other test's links or sessions are relied on.
  await pinAndDemand(hubA, box, SESSION_6F_A, 'wp6 6f via A');
  await pinAndDemand(hubB, box, SESSION_6F_B, 'wp6 6f via B');

  seedApprovalAsk(box, SESSION_6F_A);
  const ask = await waitForLocalAsk(box, boxInstanceId, SESSION_6F_A);
  // The producer marks a hook park non-dismissible; every other kind stays dismissible.
  assert.equal(ask.dismissible, false, 'a hook park is not dismissible');
  const seen = await waitForAskOnBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);
  assert.equal(seen.onA.dismissible, false, 'hub A relays the field to its browsers');
  assert.equal(seen.onB.dismissible, false, 'hub B relays the field to its browsers');

  // The browser's session-open dismiss, exactly as owner-asks-inbox-dismiss.js posts it, on hub A —
  // hub A is the box's pool COORDINATOR, the only hub the box admits as an owner machine (ownerAuthOf
  // branch (c)), so the dismiss really reaches the box's own decide route.
  const refused = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'dismiss', sessionId: SESSION_6F_A }, ownerHeaders6f);
  assert.equal(refused.status, 409, `hub A dismiss: ${refused.status} ${refused.text.slice(0, 400)}`);
  assert.equal(refused.body.error, 'not_dismissible');

  // 2 s later the ask is STILL on both hubs — the box refused, so nothing was hidden anywhere.
  await new Promise((resolve) => setTimeout(resolve, HUB_WINDOW_MS));
  const [afterA, afterB] = await Promise.all([mergedOwnerAsks(hubA), mergedOwnerAsks(hubB)]);
  assert.equal(asksOf(afterA, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub A still holds the ask');
  assert.equal(asksOf(afterB, boxInstanceId, (item) => item.id === ask.id).length, 1, 'hub B still holds the ask');

  // Abuse: 50 CONCURRENT session-open dismisses, ALL on the coordinator hub A, each
  // carrying the FLOOD's OWN fresh owner session — a distinct `owner:<sessionId>` principal, hence its
  // OWN `mutation` bucket (burst 5 / 30 per min; lib/auth-rate-limit.js, lib/microsoft-owner-runtime.js
  // `deviceId`). The first few reach the box and are refused 409 `not_dismissible`; the rest are refused
  // 429 `rate_limited` at hub A's own gate. No request is a 2xx, every status is 409 or 429, and the
  // item survives — on the box and on BOTH hubs.
  const flood = await Promise.all(Array.from({ length: 50 }, () => apiWithHeaders(
    hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'dismiss', sessionId: SESSION_6F_A },
    ownerHeaders6fFlood,
  )));
  const floodStatuses = [...new Set(flood.map((res) => res.status))].sort((left, right) => left - right);
  assert.ok(
    flood.every((res) => res.status < 200 || res.status >= 300),
    `no session-open dismiss is a 2xx: ${JSON.stringify(floodStatuses)}`,
  );
  assert.ok(
    floodStatuses.every((status) => status === 409 || status === 429),
    `every session-open dismiss is refused 409 or 429: ${JSON.stringify(floodStatuses)}`,
  );
  assert.ok(
    flood.every((res) => res.body && (res.status === 409
      ? res.body.error === 'not_dismissible'
      : res.body.error === 'rate_limited')),
    'each refusal names its own code (409 not_dismissible / 429 rate_limited)',
  );
  const survived = await waitForAskOnBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);
  assert.equal(survived.onA.id, ask.id, 'hub A still holds it after the flood');
  assert.equal(survived.onB.id, ask.id, 'hub B still holds it after the flood');
  assert.equal(
    asksOf(await localOwnerAsks(box), boxInstanceId, (item) => item.id === ask.id).length, 1,
    'the box still holds it after the flood (no dismiss wrote anything)',
  );

  // The ONE real decision still works: Allow on the coordinator hub A resolves the park exactly once...
  const allowed = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'allow' }, ownerHeaders6f);
  assert.equal(allowed.status, 200, `hub A allow: ${allowed.status} ${allowed.text.slice(0, 400)}`);
  assert.equal(allowed.body.state, 'resolved', 'the box resolved the parked hook approval');
  await waitForAskGoneFromBothHubs(boxInstanceId, ask.id, HUB_WINDOW_MS);

  // ...and a late Allow on hub A is the same clean refusal as the earlier case (the executor is idempotent, so a
  // second resolve of the SAME park can only ever report already_resolved — 409).
  const late = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: ask.id, decision: 'allow' }, ownerHeaders6f);
  assert.equal(late.status, 409, `hub A late allow: ${late.status} ${late.text.slice(0, 400)}`);
  assert.equal(late.body.error, 'already_decided');
});

/* ================================================================================================
 * (security): NO owner-ask frame may reach a socket BEFORE it authenticates as a peer-control
 * principal. The defect was one snapshot sent from server/parts/27-state-sync.js inside the
 * `handleUpgrade` callback — i.e. before server/init/08.js resolved the principal — to ANY client
 * that merely declared the advisory header `x-ctm-peer-link: control`. `peerLink` is not an auth
 * input, so an unauthenticated client was handed ask titles, session labels and bounded command
 * details before being refused 4001. These cases drive the REAL box: real upgrade, real auth wall,
 * real outbox. `x-ctm-test-remote` (see RAW_REMOTE_HEADERS) makes the hostile dial non-loopback, so
 * it is refused 4001 exactly as a foreign attacker is.
 * ============================================================================================== */

test('an UNAUTHENTICATED peer-link:control dial is refused 4001 and written ZERO owner-asks frames', async () => {
  // A pending park on the box is precisely the payload a pre-auth frame leaked. The session is created
  // through the REAL demand path (hub A pins the box), so the park is attributed to a live session.
  await pinAndDemand(hubA, box, SESSION_F1_A, 'wp6 f1 via A');
  seedApprovalAsk(box, SESSION_F1_A);
  const ask = await waitForLocalAsk(box, boxInstanceId, SESSION_F1_A);
  assert.ok(ask && ask.id, 'the box published a park for the leak to carry');

  // (a) The hostile dial: the advisory role header and NOTHING else.
  const hostile = await openRawControlSocket(box, { ...RAW_REMOTE_HEADERS, 'x-ctm-peer-link': 'control' });
  await waitFor(() => hostile.seen.closeCode !== null, { intervalMs: 50, label: 'the unauthenticated peer-link dial is refused' });
  assert.equal(hostile.seen.closeCode, 4001, `an unauthenticated peer-link dial is closed 4001: ${hostile.seen.closeCode} ${hostile.seen.closeReason}`);
  assert.deepEqual(ownerAskFrames(hostile.seen), [], 'no owner-asks frame before authentication — the park payload never leaves the box');
  assert.equal(
    ownerAskFrames(hostile.seen).some((frame) => (frame.asks || []).some((item) => item.id === ask.id)), false,
    'the pending ask id specifically is never written to the unauthenticated dial',
  );

  // (b) A LATER update: a freshly created park must not leak to a fresh hostile dial either.
  await pinAndDemand(hubA, box, SESSION_F1_B, 'wp6 f1 via A (later update)');
  seedApprovalAsk(box, SESSION_F1_B);
  const askB = await waitForLocalAsk(box, boxInstanceId, SESSION_F1_B);
  const hostile2 = await openRawControlSocket(box, { ...RAW_REMOTE_HEADERS, 'x-ctm-peer-link': 'control' });
  await waitFor(() => hostile2.seen.closeCode !== null, { intervalMs: 50, label: 'the second unauthenticated dial is refused' });
  assert.equal(hostile2.seen.closeCode, 4001, `the second dial is 4001: ${hostile2.seen.closeCode}`);
  assert.equal(
    ownerAskFrames(hostile2.seen).some((frame) => (frame.asks || []).some((item) => item.id === askB.id)), false,
    'a later producer update never reaches an unauthenticated dial',
  );
});

test('an AUTHENTICATED peer-control link still gets the immediate snapshot — on reconnect too — while a hostile dial gets nothing', async () => {
  await pinAndDemand(hubA, box, SESSION_F1_C, 'wp6 f1 via A (reconnect)');
  seedApprovalAsk(box, SESSION_F1_C);
  const ask = await waitForLocalAsk(box, boxInstanceId, SESSION_F1_C);
  const headers = authorisedPeerHeaders();

  // preserved, POST-auth: an AUTHORISED peer-control dial is handed the current snapshot at once.
  const first = await openRawControlSocket(box, headers);
  await waitFor(() => ownerAskFrames(first.seen).length > 0, { label: 'the authenticated control link gets its snapshot' });
  const snapshot = ownerAskFrames(first.seen)[0];
  assert.ok((snapshot.asks || []).some((item) => item.id === ask.id), 'the snapshot carries the pending ask');
  first.ws.close();
  await waitFor(() => first.ws.readyState === 3, { intervalMs: 50, label: 'the authenticated link drops' });

  // Reconnect: a NEW authorised dial authenticates again and is handed the snapshot again.
  const second = await openRawControlSocket(box, headers);
  await waitFor(() => ownerAskFrames(second.seen).length > 0, { label: 'the reconnected authenticated link gets the snapshot again' });
  assert.ok(ownerAskFrames(second.seen)[0].asks.some((item) => item.id === ask.id), 'the reconnected snapshot carries the ask');
  second.ws.close();
  await waitFor(() => second.ws.readyState === 3, { intervalMs: 50, label: 'the reconnected link drops' });

  // The unauthenticated dial, reconnected the same way, is still refused and still written nothing.
  const hostile = await openRawControlSocket(box, { ...RAW_REMOTE_HEADERS, 'x-ctm-peer-link': 'control' });
  await waitFor(() => hostile.seen.closeCode !== null, { intervalMs: 50, label: 'the hostile reconnect is refused' });
  assert.equal(hostile.seen.closeCode, 4001, `the hostile reconnect is 4001: ${hostile.seen.closeCode}`);
  assert.deepEqual(ownerAskFrames(hostile.seen), [], 'the unauthenticated dial is still written nothing after a hub reconnect');
});

/* ================================================================================================
 * The phone-approval path on the coordinator:
 * a phone-shaped Allow/Deny on the COORDINATOR (hub A) resolves a REAL `access:` ask
 * that is pending ON THE BOX — and a member whose OWNER GATE refuses hub A's forward
 * is a 502 `owner_refused_relay` on the phone, never the phone's own 401/403.
 *
 * HOW THE ACCESS ASK IS PARKED ON THE BOX — how tests/owner-asks-allow-effect.test.js seeds an
 * access ask: `tests/owner-asks-allow-effect.test.js`
 * seeds one by calling the producer IN PROCESS (`lib/hub-bridge-access.js#requestBrowserPending`), which
 * cannot reach a SEPARATE box process. Over HTTP the only lane that runs the BOX's own op gate is the
 * relay (`POST /api/hub-bridge/relay` -> lib/api/hub-bridge.js `handleRelay` -> lib/hub-bridge.js
 * `handleRequest`, whose `_decide()` calls `_requestPending` on THIS machine). So the test drives a real
 * relay: hub B is a machine that DIALS pool members and holds NO hub of its own, so a `machine`-naming
 * `POST /api/hub-bridge/call` on it takes the LOCAL-ORIGIN lane (lib/hub-bridge-box.js `_selectAndSend`
 * ~:1201) and runs `relay.exec` LOCALLY, forwarding to the box with hub B attested as the actor. The
 * box's trust for hub B is the default `'ask'`, so its gate refuses `hub_grant_required` AND parks the
 * row — a real `access:<pendingId>` item on the box's own inbox, produced by the real producer.
 * ============================================================================================== */

/** Create ONE session LOCALLY on `hub` (no `machine`), so its startup row is on that machine. */
async function createLocalSession(hub, sessionId, label) {
  const ws = await openBrowserSocket(wsUrlFor(hub));
  const created = await createOnBox(undefined, {
    ...liveCreateFrame({ id: sessionId, label }),
    // Falsy = the local path: the create is this machine's own, so the `localSession` proof
    // (the session's core-db startup row) is satisfied for the local-origin relay lane.
    machine: undefined,
  }, `${label}: the local session`, ws);
  assert.equal(created.frame.type, 'created', `${label}: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine || '', '', `${label}: the session lives on this machine`);
  ws.close();
  await waitFor(() => ws.readyState === 3, { intervalMs: 50, label: `${label}: the demand socket is closed` });
  return created.frame.id;
}

/**
 * Park ONE real ACCESS ask on the BOX (see the block comment) and return its inbox id (`access:<rc>`).
 * The refusal ITSELF is the proof the ask exists — the pending row's id rides the box's own answer.
 */
async function parkAccessAskOnBox(callerSessionId) {
  // `cwd: boxDir` makes the re-run's `pwd` name the BOX's own directory (the test's own
  // convention): without it the op runs in the fixture HOME and the effect assertion could not tell the
  // box's execution from any other machine's.
  const res = await api(hubB, 'POST', '/api/hub-bridge/call', {
    callerSessionId, op: 'exec', args: { command: 'pwd', cwd: boxDir }, machine: boxInstanceId,
  });
  assert.equal(res.status, 200, `hub B relayed call: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, false, `the box gate asks before it runs: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.error.code, 'hub_grant_required', `the park's own code: ${JSON.stringify(res.body)}`);
  const pendingId = String(res.body.error.pendingId || '');
  assert.ok(pendingId, `the refusal names the pending row it raised: ${JSON.stringify(res.body)}`);
  return { askId: `access:${pendingId}`, pendingId };
}

/** Poll the BOX's own inbox until its parked `access:` ask is there (the park's causal barrier). */
function waitForAccessAskOnBox(askId, callerSessionId) {
  return waitFor(async () => {
    const body = await localOwnerAsks(box);
    return asksOf(body, boxInstanceId, (ask) => ask.id === askId && ask.ref && ask.ref.callerSessionId === callerSessionId)[0] || false;
  }, { timeoutMs: SEED_WINDOW_MS, intervalMs: 100, label: `the box publishes the parked access ask ${askId}` });
}

/** Poll the BOX's own inbox until `askId` is resolved OFF it (the decision's post-condition). */
function waitForAskResolvedOnBox(askId) {
  return waitFor(async () => {
    const body = await localOwnerAsks(box);
    return asksOf(body, boxInstanceId, (ask) => ask.id === askId).length === 0 ? body : false;
  }, { timeoutMs: HUB_WINDOW_MS, intervalMs: 100, label: `the box resolves ${askId}` });
}

/** Every queued decision hub `server` is still holding, across every machine entry of its merged view. */
async function queuedDecisionsOn(server) {
  const body = await mergedOwnerAsks(server);
  const machines = Array.isArray(body && body.machines) ? body.machines : [];
  return machines.flatMap((entry) => (Array.isArray(entry && entry.queued) ? entry.queued : []));
}

async function runPhoneDecisionFlow({ callerSession, boxSession, decision, ownerHeaders = ownerHeadersA }) {
  await pinAndDemand(hubB, box, boxSession, `wp5 via B (${decision})`);
  const callerSessionId = await createLocalSession(hubB, callerSession, `wp5 caller on hub B (${decision})`);
  const { askId } = await parkAccessAskOnBox(callerSessionId);
  const parked = await waitForAccessAskOnBox(askId, callerSessionId);
  // The ask is a REAL `access:` item on the BOX, attributed to the box, made by the box's own producer.
  assert.equal(parked.machine, boxInstanceId, 'the ask is attributed to the box that owes the answer');
  assert.equal(parked.kind, 'access', `the parked item is an access ask: ${JSON.stringify(parked)}`);
  assert.equal(parked.ref.tier, 'exec', 'the ask names the tier the gate refused');
  // ...and it reaches BOTH hubs, so the owner's phone can see it wherever it is pointed.
  await waitForAskOnBothHubs(boxInstanceId, askId, HUB_WINDOW_MS);

  // The phone's click, through hub A: a real owner session (ownerAuthOf branch (a)) — the proof
  // the owner gate leaves for a desktop/mobile click. `ownerHeaders` is a caller's OWN session (the routing plan gives this
  // case its own so it never shares that bucket with the flood); the next case keeps the default hub-A session.
  const decided = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxInstanceId, id: askId, decision, ttlSec: 3600 }, ownerHeaders);
  assert.equal(decided.status, 200, `hub A decide (${decision}): ${decided.status} ${decided.text.slice(0, 400)}`);
  assert.equal(decided.body.ok, true);
  assert.equal(decided.body.state, 'resolved');
  // The answer came from the MACHINE THAT OWNS THE ASK, relayed by hub A.
  assert.equal(decided.body.decision, decision, `the box answered '${decision}'`);
  assert.equal(decided.body.answeredBy, boxInstanceId, 'the box answered, not the hub A it was relayed through');

  // The box's own pending row is resolved, and the item leaves BOTH hubs.
  await waitForAskResolvedOnBox(askId);
  await waitForAskGoneFromBothHubs(boxInstanceId, askId, HUB_WINDOW_MS);
  return { askId, callerSessionId, decided };
}

test('a phone-shaped Allow on hub A resolves the box\'s ACCESS ask, and the grant is live on the box', async () => {
  const { callerSessionId, decided } = await runPhoneDecisionFlow({
    callerSession: SESSION_5A_CALLER, boxSession: SESSION_5A_BOX, decision: 'allow',
    // The routing plan gives this case its OWN owner session so it no longer shares a `mutation` rate bucket.
    ownerHeaders: ownerHeaders5a,
  });
  // The box proved the grant is live before it answered (its own `tierGrantLive` read), and says so.
  assert.ok(decided.body.granted && typeof decided.body.granted === 'object',
    `the answer names what was granted: ${JSON.stringify(decided.body)}`);
  assert.equal(decided.body.granted.tier, 'exec');
  assert.equal(decided.body.granted.ttlSec, 3600);

  // The EFFECT, not the write: the SAME relayed op, from the SAME caller session, now RUNS on the
  // box with no ask. This is the whole point of the flow, asserted on the box's own execution.
  const again = await api(hubB, 'POST', '/api/hub-bridge/call', {
    callerSessionId, op: 'exec', args: { command: 'pwd', cwd: boxDir }, machine: boxInstanceId,
  });
  assert.equal(again.status, 200, `the second relayed call: ${again.status} ${again.text.slice(0, 400)}`);
  assert.equal(again.body.ok, true, `the grant is effective on the box: ${JSON.stringify(again.body)}`);
  assert.equal(
    fs.realpathSync(String((again.body.result || {}).stdout || '').trim()),
    fs.realpathSync(boxDir),
    'the granted command really ran in the box\'s own directory',
  );
});

test('a phone-shaped Deny on hub A resolves the box\'s ACCESS ask as deny', async () => {
  const { askId, callerSessionId, decided } = await runPhoneDecisionFlow({
    callerSession: SESSION_5B_CALLER, boxSession: SESSION_5B_BOX, decision: 'deny',
  });
  // A deny grants nothing (a `granted` payload belongs to an allow only); the OWNING machine's own
  // tombstone is what a late answer would name, so it is not asserted here — the resolved ROW is, and
  // the box keeping the pair REFUSED is (a deny is a real answer, not a transient failure).
  assert.equal(decided.body.granted, undefined, 'a deny carries no granted payload');
  assert.equal(asksOf(await localOwnerAsks(box), boxInstanceId, (ask) => ask.id === askId).length, 0,
    'the box\'s own pending row is gone');
  const again = await api(hubB, 'POST', '/api/hub-bridge/call', {
    callerSessionId, op: 'exec', args: { command: 'pwd', cwd: boxDir }, machine: boxInstanceId,
  });
  assert.equal(again.status, 200, `the call after the deny: ${again.status} ${again.text.slice(0, 300)}`);
  assert.equal(again.body.ok, false, `a denied pair is refused, never run: ${JSON.stringify(again.body)}`);
});

/* ================================================================================================
 * (server half): "B refusing (auth wall) -> 502".
 *
 * THE REFUSAL USED, AND WHY IT IS THE LEAST INVASIVE REAL ONE THIS FIXTURE SUPPORTS. The case wants the
 * member's OWNER GATE to refuse the coordinator's forward — i.e. `lib/program/owner-auth.js`
 * `ownerAuthOf` answering `{ok:false}` on the box, so the box's decide route answers `403
 * owner_required` and hub A stamps it 502 (the code is in `RELAY_REFUSAL_CODES`).
 *
 * `ownerAuthOf` admits exactly three principals: the browser's `Sec-Fetch-*` pair (hub A's forward
 * never carries it — it is a server-to-server dial), a NON-loopback device token, or a
 * `source === 'machine-pool'` peer carrying the hub's `x-ctm-owner-assert`. So the refusal is produced
 * by making hub A dial the member with a DIFFERENT credential class: `buildPeerControlHeaders`
 * (lib/remote-machine-create/parts/02-peer-credential.js) sends the shared POOL secret only
 * when the target is one of hub A's OWN pool members, and its ENV peer bearer (`Authorization: Bearer
 * <CTM_SYNC_PEER_TOKENS entry>` + `X-CTM-Sync-Peer`) otherwise. A member whose machine id is not in
 * hub A's pool therefore arrives as `source:'sync-peer-token'` — a principal the box's owner gate does
 * NOT accept — and is refused `403 owner_required` before any decision is read.
 *
 * That is exactly the incident's shape (a hub reaching a member over a credential class the member's
 * owner gate refuses; the canonical example is the sibling `401 peer_via_phone_ingress` from the
 * relay-ingress refusal, which this fixture cannot produce because no plugin ingress socket exists here).
 * It needs ONE extra instance and NO restart and NO mutation of the shared hub A pool, so it is the
 * least invasive real refusal available. The local case is UNCHANGED and is not touched by it: its refusal is
 * LOCAL to hub A (no `Sec-Fetch-*`, so hub A's OWN `ownerAuthOf` refuses and the answer is stamped
 * `answeredBy: self`); this one is the MEMBER's gate, reached only after hub A admitted the phone.
 * ============================================================================================== */

test('a member whose OWNER GATE refuses hub A\'s forward is a 502 owner_refused_relay, and nothing is queued', async () => {
  boxFarDir = path.join(tmpRoot, 'box-far');
  fs.mkdirSync(boxFarDir, { recursive: true });
  // Its OWN env: A2's/box's peer map (so hub A CAN pin and dial it) but NO pool membership on hub A.
  boxFar = await startServer({ dataDir: boxFarDir, env: threeHostEnv(FAR_TAG), readyTimeoutMs: HANG_GUARD_MS });
  boxFarInstanceId = await readInstanceId(boxFar);
  assert.equal(boxFarInstanceId, FAR_TAG, 'the instance id is fixed by CTM_INSTANCE_TAG, not minted at boot');
  assert.equal(ALL_TAGS.includes(boxFarInstanceId), false, 'the member is deliberately NOT one of hub A\'s pool members');

  // Hub A pins it over the REAL manifest probe, which is what makes `_dialTarget` able to resolve
  // a forward target for it at all.
  const pinned = await api(hubA, 'POST', '/api/machines', { url: boxFar.url, displayName: FAR_DISPLAY });
  assert.equal(pinned.status, 200, `POST /api/machines on hub A: ${pinned.status} ${pinned.text.slice(0, 400)}`);
  assert.equal(pinned.body.machine.instanceId, boxFarInstanceId);
  assert.equal(pinned.body.machine.health, 'reachable');

  // The phone-shaped decision, through hub A. The owner gate on hub A PASSES (a real owner session),
  // so this is not the local refusal: the request is forwarded to the member and is refused THERE.
  const refused = await apiWithHeaders(hubA, 'POST', '/api/owner-asks/decide',
    { machine: boxFarInstanceId, id: 'access:5c5c5c5c', decision: 'allow', ttlSec: 3600 }, ownerHeadersA);
  assert.equal(refused.status, 502, `hub A decide: ${refused.status} ${refused.text.slice(0, 500)}`);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.error, 'owner_refused_relay', 'RFC 9110 section 15.6.3 gateway semantics');
  assert.equal(refused.body.machine, boxFarInstanceId, 'the body names the member that refused');
  assert.equal(refused.body.answeredBy, boxFarInstanceId, 'the MEMBER answered — the credential it refused is its own');
  assert.equal(refused.body.relayedBy, hubAInstanceId, 'hub A relayed it');
  assert.equal(refused.body.upstream.status, 403, `the member's own status is kept: ${JSON.stringify(refused.body.upstream)}`);
  assert.equal(refused.body.upstream.error, 'owner_required', 'the member\'s owner gate is what refused');
  assert.equal(refused.body.upstream.auth_error, '');

  // NOTHING IS QUEUED ("a refusal will refuse again, so it is NEVER queued" — queueing is
  // transport-only). Three independent reads: (a) the answer is synchronous, not a queued 202;
  // (b) hub A's own merged view holds no queued decision for ANY machine; (c) the member's own inbox
  // is empty — no ask was resolved or recorded on it.
  assert.notEqual(refused.status, 202, 'a credential refusal is answered now, never accepted for retry');
  assert.equal('queued' in (refused.body || {}), false, 'the refusal carries no queue marker');
  assert.deepEqual(await queuedDecisionsOn(hubA), [], 'hub A is holding no queued decision');
  assert.deepEqual(asksOf(await localOwnerAsks(boxFar), boxFarInstanceId), [], 'the member recorded nothing');
});
/* ================================================================================================
 * The box-to-box RELAY on the fleet combination that broke: the
 * THREE-INSTANCE proof of that relay —
 * a box that is part of a CONFIGURED POPULATION and holds a connected hub, naming a machine that is
 * NOT a hub.
 *
 * Topology: hub A (`hubA`, the relay's hub), box B (`box`, the file's own box, which holds a
 * connected hub link to A), and A2 (booted below). A2 differs from box B in exactly the way that
 * matters: it has its OWN `machine-pool.json` and an owner-pinned population assignment, so
 * lib/hub-bridge-demand.js#isConfigured() is TRUE and the on-demand lane really runs — and really
 * refuses (`no pool credential for …`), because the target is not one of A2's own pool members. The
 * proof therefore cannot be satisfied by "the demand lane answered null": A2's demand lane is live
 * and would answer an error.
 *
 *   A2 `exec`s on B by name → ok, and the command ran on B: hub A's OWN audit row is
 *          `relay.exec` for that target, and B's OWN audit row names A2 as the machine on the
 *          `relay` lane. The non-relayable call that precedes it is the POSITIVE control: with
 *          `hubs.length && relayable` false the demand lane is the one that runs, and its refusal
 *          names `target_unavailable` / `no pool credential for '<B's instance id>'` — so the
 *          population assignment is not inert.
 *   A2's OWN registry holds a row for B, and the exec STILL reaches B through the relay. The
 *          stricter wording (that row's candidates are dialled and refuse before the wire) is not
 *          expressible in this single-host fixture — see the note at the A2 block below.
 * ============================================================================================== */

/**
 * A2's own pool file, written BEFORE it boots (lib/machine-pool.js reads it once, during the boot
 * ladder). Its members are the box itself and hub A — deliberately NOT the relay target B: the
 * on-demand lane authenticates to a target with the pool secret ONLY when the target is one of this
 * machine's OWN pool members (`_isPoolMember`, lib/remote-machine-create/parts/02-peer-credential.js),
 * so a target the pool does not list is exactly the "no pool credential for '<target>'" pre-wire
 * refusal the regression produced.
 */
function writeA2PoolFile(dir) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: A2_POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [A2_TAG, HUB_A_TAG],
  }, null, 2), { mode: 0o600 });
}

/** ONE instance's OWN hub-bridge audit file (JSONL), oldest first — the target keeps its own record. */
function readAuditRows(dataDir) {
  const file = path.join(dataDir, 'hub-bridge-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // expected: a torn tail line (a read that raced an append) is not a row
    }
  }
  return rows;
}

/** The first audit row matching `predicate`, or false — the shape `waitFor` polls on. */
function auditRow(dataDir, predicate) {
  return readAuditRows(dataDir).find(predicate) || false;
}

/** Poll a host's own hub-bridge status until `predicate` passes (the hub's dials are fire-and-forget). */
function waitForStatusOn(server, predicate, what) {
  return waitFor(async () => {
    const res = await api(server, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && predicate(res.body) ? res.body : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: what });
}

test('three-instance: a box in a CONFIGURED population, with a connected hub, relays exec to box B', async (t) => {
  // --- boot A2: a box whose pool file exists BEFORE the boot ladder reads it ----------------------
  boxA2Dir = path.join(tmpRoot, 'box-a2');
  fs.mkdirSync(boxA2Dir, { recursive: true });
  writeA2PoolFile(boxA2Dir);
  boxA2 = await startServer({
    dataDir: boxA2Dir,
    env: (port, url) => ({
      ...hostEnv(A2_TAG),
      CTM_SYNC_PEER_TOKENS: PEER_TOKENS_WITH_A2,
      CTM_CANONICAL_PUBLIC_ORIGIN: url,
    }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  boxA2InstanceId = await readInstanceId(boxA2);
  assert.notEqual(boxA2InstanceId, boxInstanceId, 'A2 is a distinct machine');
  assert.equal(new Set([boxA2InstanceId, boxInstanceId, hubAInstanceId]).size, 3, 'A2, B and hub A are three distinct machines');

  // The operator label is machine-owned and is what hub A's registry row carries.
  const namedA2 = await api(boxA2, 'POST', '/api/machine-self', { displayName: A2_DISPLAY });
  assert.equal(namedA2.status, 200, `POST /api/machine-self on A2: ${namedA2.status} ${namedA2.text.slice(0, 300)}`);
  assert.equal(namedA2.body.self.displayName, A2_DISPLAY);

  // Hub A must be a KNOWN machine id on A2 before it can be named a coordinator: lib/population-
  // configuration.js#knownIds() is "this machine plus every verified ENABLED registered row".
  const pinHonA2 = await api(boxA2, 'POST', '/api/machines', { url: hubA.url });
  assert.equal(pinHonA2.status, 200, `POST /api/machines (hub A) on A2: ${pinHonA2.status} ${pinHonA2.text.slice(0, 400)}`);
  assert.equal(pinHonA2.body.machine.instanceId, hubAInstanceId, 'A2 pinned hub A\'s own minted identity');

  // THE configured population: coordinator = hub A, so A2 is a NON-coordinator and its direct-peer
  // lane is reached (lib/peer-direct-rows.js#isCoordinator is false). This is the real fleet shape.
  const assignment = await api(boxA2, 'PUT', '/api/population-assignment', {
    expectedRevision: 0,
    assignment: { poolId: A2_POOL_ID, authorityId: 'wp-a2-three-instance', revision: 1, coordinatorIds: [hubAInstanceId] },
  });
  assert.equal(assignment.status, 200, `PUT /api/population-assignment on A2: ${assignment.status} ${assignment.text.slice(0, 500)}`);
  assert.equal(assignment.body.assignment.poolId, A2_POOL_ID, 'A2 now holds the pinned assignment');

  // Hub A pins A2 (the manifest probe is the identity) so its registry row is `reachable` and
  // the forwarded create below can open hub A's CONTROL link to A2.
  const pinA2 = await api(hubA, 'POST', '/api/machines', { url: boxA2.url, displayName: A2_DISPLAY });
  assert.equal(pinA2.status, 200, `POST /api/machines (A2) on hub A: ${pinA2.status} ${pinA2.text.slice(0, 400)}`);
  assert.equal(pinA2.body.machine.instanceId, boxA2InstanceId);
  assert.equal(pinA2.body.machine.health, 'reachable');

  // Trust all machines — the hub-side loopback write sets the policy. Every
  // gate on hub A that would otherwise raise an ask for this run is answered ONCE here: hub A's own
  // op gate (`decide({machineId: <caller>})`, lib/hub-bridge.js `handleRequest`) and the PAIR gate
  // (`decideRelay` -> `relayTrust(actor, target)`, lib/hub-bridge-access.js) both fall back to this
  // default. This is the real fleet's precondition and this file's hub starts at the 'ask' default.
  const hubTrust = await api(hubA, 'PUT', '/api/hub-bridge/trust', { default: 'always' });
  assert.equal(hubTrust.status, 200, `PUT /api/hub-bridge/trust {default:always} on hub A: ${hubTrust.status} ${hubTrust.text.slice(0, 400)}`);
  assert.equal(hubTrust.body.default, 'always');

  // B's own gate judges the ACTOR: an unknown actor is asked, so trust A2
  // 'always'. This is the MACHINE-scoped row (`trustFor(actorId)`), not the pair entry — the relay
  // frame B receives carries the hub-attested actor as the LINK identity, so B's `decide()` is keyed
  // by that machine id (lib/hub-bridge.js `handleRequest`).
  const bTrustsA2 = await api(box, 'PUT', '/api/hub-bridge/trust', { machines: { [boxA2InstanceId]: 'always' } });
  assert.equal(bTrustsA2.status, 200, `PUT /api/hub-bridge/trust on B: ${bTrustsA2.status} ${bTrustsA2.text.slice(0, 400)}`);
  assert.equal(bTrustsA2.body.machines[boxA2InstanceId], 'always');

  // B's side of the topology: hub A pins B and forwards one real create, which opens A's OWN CONTROL
  // link to B (trust + pairing alone dials nothing). B is then re-pinned under its own unique relay label (LABEL_B).
  await pinAndDemand(hubA, box, WP2_B_SESSION, 'wp2: hub A demands box B');
  const relabelB = await api(hubA, 'POST', '/api/machines', { url: box.url, displayName: LABEL_B });
  assert.equal(relabelB.status, 200, `re-pin B under its relay label: ${relabelB.status} ${relabelB.text.slice(0, 400)}`);
  assert.equal(relabelB.body.machine.instanceId, boxInstanceId);

  // A2's side: the caller session lives on A2 and is mirrored on hub A (hub A owns the caller by
  // the LINK) — created THROUGH hub A, which is what makes hub A open its CONTROL link to A2.
  const wsA2 = await openBrowserSocket(wsUrlFor(hubA));
  const created = await createOnBox(undefined, {
    ...liveCreateFrame({ id: WP2_CALLER_SESSION, label: 'wp2 configured-population caller' }),
    machine: boxA2InstanceId,
  }, 'wp2: the A2-side caller session hub A mirrors', wsA2);
  assert.equal(created.frame.type, 'created', `A2 created the caller session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, boxA2InstanceId, 'the caller session lives on A2');
  const callerSessionId = created.frame.id;
  wsA2.close();

  const statusA2 = await waitForStatusOn(boxA2, (body) => body.role === 'box' && body.hubs.length === 1, 'A2 registers hub A\'s CONTROL link');
  assert.equal(statusA2.hubs[0].hubInstanceId, hubAInstanceId, 'the one link A2 holds is hub A');
  assert.equal(statusA2.hubs[0].connected, true);
  const statusB = await waitForStatusOn(box, (body) => (body.hubs || []).some((entry) => entry.hubInstanceId === hubAInstanceId && entry.connected === true),
    'B holds a connected CONTROL link to hub A');
  assert.ok(statusB.hubs.some((entry) => entry.hubInstanceId === hubAInstanceId), 'B\'s link to hub A is the relay target');

  // --- the POSITIVE control: the demand lane is live, and refuses --------------------------------
  // A NON-relayable op is the one call with a connected hub that still reaches the demand lane.
  // The target is an INSTANCE ID that A2's pool does NOT list, so the name is refused
  // `machine_unknown` — never reinterpreted as an id and never turned into a credential story. The
  // demand lane's own matcher (`lib/hub-bridge-demand.js#resolveNamedTarget`) applies the pool-membership
  // check to a strict, whitespace-free string. The `ref` is inert: the refusal happens before any read.
  const nonRelayable = await api(boxA2, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'session.context',
    args: { ref: '11111111-2222-3333-4444-555555555555' },
    machine: boxInstanceId,
  });
  assert.equal(nonRelayable.status, 200, 'a bridge refusal is data with HTTP 200');
  assert.equal(nonRelayable.body.ok, false, `A2's demand lane really refuses: ${JSON.stringify(nonRelayable.body)}`);
  assert.equal(nonRelayable.body.error.code, 'machine_unknown', 'a non-member id is a name miss, not an auth failure');
  assert.match(
    nonRelayable.body.error.message,
    /no pool member matches '/,
    `the refusal names the miss: ${nonRelayable.body.error.message}`,
  );

  // --- The SAME configured box, a RELAYABLE op, reaches B through the relay ---------------
  // The relay is the proven lane, so it is tried FIRST — the demand lane above is never consulted.
  const res = await api(boxA2, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'exec',
    args: { command: 'pwd', cwd: boxDir },
    machine: LABEL_B,
  });
  assert.equal(res.status, 200, `POST /api/hub-bridge/call: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, true, `exec over the relay failed: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.result.exit_code, 0, `pwd exited 0: ${JSON.stringify(res.body.result)}`);
  // The command ran on B: `pwd` prints the cwd B was given, and B is the only machine whose data dir
  // that path names.
  assert.equal(
    fs.realpathSync(String(res.body.result.stdout || '').trim()),
    fs.realpathSync(boxDir),
    'the command really ran in B\'s directory',
  );

  // Hub A's OWN record: the RELAY lane. The name is canonicalized BEFORE the lane choice, so
  // the frame's `args.target` — and this row — names the INSTANCE ID the label resolved to, not the
  // label the caller typed (lib/hub-bridge-box.js `_relayAnyCandidate`).
  const hRow = await waitFor(
    () => auditRow(hubADir, (row) => row.op === 'relay.exec' && row.target === boxInstanceId && row.ok === true),
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: 'hub A writes its own relay.exec audit row' },
  );
  assert.equal(hRow.ok, true, `hub A audited the relay: ${JSON.stringify(hRow)}`);
  assert.equal(hRow.target, boxInstanceId, 'hub A names the resolved instance id it forwarded to');

  // B's OWN record: the run names A2 as the machine that asked, and B's own lane.
  const bRow = await waitFor(
    () => auditRow(boxDir, (row) => row.op === 'exec' && row.machineId === boxA2InstanceId && row.ok === true),
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B writes its own relay audit row for the A2-origin run' },
  );
  assert.equal(bRow.lane, 'relay', 'the row is marked as the relay lane');
  assert.equal(bRow.callerSessionId, callerSessionId, 'B names the caller session that asked');

  // --- A2's OWN registry holds a row for B, and the exec STILL reaches B via the relay -----
  // As written ("A's registry has a peer row for B whose candidates fail BEFORE the wire
  // (connection refused) → still reaches B via the relay") is NOT expressible in this fixture, and no
  // assertion below is a substitute for it — it is pinned at unit level instead (tests/hub-bridge-
  // peer.test.js drives `peerCall` over injected candidates that refuse pre-wire and
  // assert the walk advances to the relay origin; lib/hub-bridge-box.js `_tryPeerLane`'s documented
  // contract is the fall-through itself). The reason it cannot be expressed here: A2's peer lane only
  // ever sees a row that (a) survives `_peerRegistryRows()`'s pool-MEMBERSHIP filter and (b) yields a
  // NON-loopback dial candidate (`lib/hub-bridge-peer.js#peerCandidates`), while every host in this
  // fixture binds 127.0.0.1 — and a row can only enter the registry through a manifest probe that
  // actually reached its own loopback address. So a dialled-and-refused candidate cannot coexist with
  // a registered row in one process.
  //
  // The expressible half is worth pinning anyway, because the real fleet always has such rows: pin B
  // into A2's registry (the manifest probe is the identity) and show the row does NOT divert the
  // exec off the relay — the target is still outside A2's pool, so the peer lane matches nothing and
  // the hub relay carries it as before.
  const pinBonA2 = await api(boxA2, 'POST', '/api/machines', { url: box.url, displayName: LABEL_B });
  assert.equal(pinBonA2.status, 200, `POST /api/machines (B) on A2: ${pinBonA2.status} ${pinBonA2.text.slice(0, 400)}`);
  assert.equal(pinBonA2.body.machine.instanceId, boxInstanceId, 'A2 pinned B\'s own minted identity');
  const a2Rows = await api(boxA2, 'GET', '/api/machines');
  assert.equal(a2Rows.status, 200, `GET /api/machines on A2: ${a2Rows.status} ${a2Rows.text.slice(0, 300)}`);
  assert.ok(
    (a2Rows.body.machines || []).some((row) => row.instanceId === boxInstanceId),
    `A2's OWN registry carries a row for B: ${a2Rows.text.slice(0, 400)}`,
  );

  const a2RunsBefore = readAuditRows(boxDir).filter((row) => row.op === 'exec' && row.machineId === boxA2InstanceId).length;
  const res2 = await api(boxA2, 'POST', '/api/hub-bridge/call', {
    callerSessionId,
    op: 'exec',
    args: { command: 'pwd', cwd: boxDir },
    machine: LABEL_B,
  });
  assert.equal(res2.status, 200, `POST /api/hub-bridge/call with a B row present: ${res2.status} ${res2.text.slice(0, 400)}`);
  assert.equal(res2.body.ok, true, `exec over the relay with a B row present failed: ${JSON.stringify(res2.body)}`);
  assert.equal(
    fs.realpathSync(String(res2.body.result.stdout || '').trim()),
    fs.realpathSync(boxDir),
    'the registry row for B did not divert the call: it still ran in B\'s directory',
  );
  // B's OWN record grew by exactly one: the second run is a NEW run on B, not the first row re-read.
  await waitFor(
    () => readAuditRows(boxDir).filter((row) => row.op === 'exec' && row.machineId === boxA2InstanceId).length === a2RunsBefore + 1,
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: 'B writes a second relay audit row for the A2-origin run' },
  );
  const bRow2 = readAuditRows(boxDir)
    .filter((row) => row.op === 'exec' && row.machineId === boxA2InstanceId && row.ok === true)
    .pop();
  assert.equal(bRow2.lane, 'relay', 'even with a registry row for B, A2\'s run on B is the relay lane');
});

/* ================================================================================================
 * Cross-machine owner-auth banner, on REAL servers, extending THIS file (600-file ceiling; hub-bridge-two-instance
 * is at its 1500-line cap). "The box never received that path" needs an access log CTM does not keep,
 * so a FRESH box is pinned through a TRANSPARENT TAP (no re-pointing); the hub's manifest probe
 * on the wire is the positive control, the absent owner path the negative.
 * ============================================================================================== */

const TAP_TAG = 'ctm-box-tap';
const TAP_DISPLAY = 'wp1 tap box';
const TAP_SESSION = 'wp1-owner-gate-tap-0000-0000-0001';
let boxTap = null; // booted by the case below; the module `after()` stops it

/** A transparent TCP recorder in front of `targetUrl`: every client→target byte is recorded verbatim. */
async function startTcpTap(targetUrl) {
  const target = new URL(targetUrl);
  const seen = [];
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: target.hostname, port: Number(target.port) });
    const drop = () => { client.destroy(); upstream.destroy(); };
    client.on('data', (chunk) => { seen.push(chunk.toString('latin1')); upstream.write(chunk); }); // both directions must flow: the DB is only a mirror
    upstream.on('data', (chunk) => client.write(chunk));
    client.on('error', drop); upstream.on('error', drop);
    client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
  });
  // A LEASED port (H-8: no abandoned `listen(0)` probe) — released with the listener below.
  const port = await pickPortNumber();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      seen,
      stop: () => new Promise((done) => { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); server.close(() => done()); }),
    }));
  });
}

test('an unprovable owner route is refused BY THE HUB (403 owner_session_required, answeredBy hub) and the box behind the tap never received the path', async (t) => {
  // 1. A FRESH box, behind the tap; hub A pins the TAP's URL through the REAL manifest probe.
  const tapDir = path.join(tmpRoot, 'box-tap');
  fs.mkdirSync(tapDir, { recursive: true });
  writePoolFile(tapDir);
  boxTap = await startServer({
    dataDir: tapDir,
    // `threeHostEnv` carries hub A's peer entry; the trust header makes a forged direct call NON-loopback.
    env: (port, url) => ({ ...threeHostEnv(TAP_TAG)(port, url), CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1' }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  const boxTapInstanceId = await readInstanceId(boxTap);
  assert.equal(boxTapInstanceId, TAP_TAG, 'the instance id is fixed by CTM_INSTANCE_TAG, not minted at boot');
  const tap = await startTcpTap(boxTap.url);
  t.after(() => tap.stop());
  const registered = await api(hubA, 'POST', '/api/machines', { url: tap.url, displayName: TAP_DISPLAY });
  assert.equal(registered.status, 200, `POST /api/machines through the tap: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxTapInstanceId, 'the hub pinned the identity it dialled THROUGH the tap');
  assert.equal(registered.body.machine.health, 'reachable');
  assert.ok(tap.seen.join('').includes('/api/sync/manifest'), 'positive control: the tap is on the hub\'s dial path — it saw the hub\'s manifest probe');
  // 2. A BOX-owned session hub A mirrors, created THROUGH hub A — the shape the owner opens from the hub page.
  const ws = await openBrowserSocket(wsUrlFor(hubA));
  const created = await createOnBox(undefined, {
    ...liveCreateFrame({ id: TAP_SESSION, label: 'wp1 owner-gate tap session' }),
    machine: boxTapInstanceId,
  }, 'wp1: the tap box creates the session hub A mirrors', ws);
  assert.equal(created.frame.type, 'created', `the tap box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, boxTapInstanceId, 'the session lives on the tap box');
  ws.close();
  tap.seen.length = 0; // the setup the hub legitimately dials is over; only what follows is judged
  // 3. A LOOPBACK owner route with no owner proof — on the base commit the hub forwards it (the BOX answers, the tap records the path); with this change the HUB answers 403 and never dials.
  const res = await api(hubA, 'GET', `/api/programs/grants/pending?session=${TAP_SESSION}`);
  const wire = tap.seen.join('');
  assert.equal(res.status, 403, `the hub answers the refusal itself: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'owner_session_required');
  assert.equal(res.body.answeredBy, 'hub', 'the refusal says the HUB decided it — not the box');
  assert.equal(res.body.machineName, TAP_DISPLAY, `the refusal names the box it did not dial: ${res.text.slice(0, 300)}`);
  assert.equal(wire.includes('/api/programs/grants/pending'), false, `the hub never forwarded the unprovable owner route. tap tail: ${wire.slice(-600)}`);
  // 4. Hub side: a forged inbound `x-ctm-owner-assert` is stripped and buys nothing.
  tap.seen.length = 0;
  const forgedHdr = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/pending?session=${TAP_SESSION}`, undefined,
    { 'x-ctm-owner-assert': 'pending' });
  assert.equal(forgedHdr.status, 403, `a forged inbound assert is refused by the hub: ${forgedHdr.status} ${forgedHdr.text.slice(0, 300)}`);
  assert.equal(forgedHdr.body.code, 'owner_session_required');
  assert.equal(forgedHdr.body.answeredBy, 'hub');
  assert.equal(tap.seen.join('').includes('/api/programs/grants/pending'), false, 'the forged assert is never forwarded to the box');
  // 5. Box side: a DIRECT, UNSIGNED pool call with a forged assert is refused by the box itself — branch (c) admits an assertion only for a caller proven by its Ed25519 signature. No tap is involved.
  const ownerPath = `/api/programs/grants/pending?session=${TAP_SESSION}`;
  const forgedPool = await apiWithHeaders(boxTap, 'GET', ownerPath, undefined,
    { Authorization: `Bearer ${POOL_TOKEN}`, 'x-ctm-test-remote': '1', 'x-ctm-owner-assert': 'pending' });
  assert.equal(forgedPool.status, 403, `the box refuses an unsigned pool call: ${forgedPool.status} ${forgedPool.text.slice(0, 400)}`);
  assert.equal(forgedPool.body.ok, false);
  assert.equal(forgedPool.body.code, 'owner_session_required', `the box names its own refusal: ${forgedPool.text.slice(0, 300)}`);
  const forgedPeer = await apiWithHeaders(boxTap, 'GET', ownerPath, undefined,
    { Authorization: 'Bearer ctm-hub-a-peer-token', 'X-CTM-Sync-Peer': HUB_A_TAG, 'x-ctm-test-remote': '1', 'x-ctm-owner-assert': 'pending' });
  assert.equal(forgedPeer.status, 403, `the box refuses an unsigned peer bearer too: ${forgedPeer.status} ${forgedPeer.text.slice(0, 400)}`);
  assert.equal(forgedPeer.body.code, 'owner_session_required');
});
