'use strict';

// A hook-park decision that travels the box's OWN pool uplink — the connection the box dialled —
// against TWO REAL CTM instances.
//
// Topology (the wiring a rig measured, reused here as a test):
//
//   box  boots with its own data dir, a `machine-pool.json` naming the hub as a member, and no
//        roster row for the hub. It PINS the hub through the real `POST /api/machines` (the
//        manifest probe is the identity) and then applies the population assignment
//        (`PUT /api/population-assignment`, coordinator = hub), which is what makes its pool uplink
//        DIAL OUT: `lib/pool-uplink.js createPoolDialer` -> `lib/reach-dialer.js` -> a WebSocket to
//        the hub carrying the `ctmpool1_` bearer, with `lib/reach-ingress.js serveLink` serving the
//        h2 CONNECT streams inside it under `linkId === POOL_LINK_ID`.
//   hub  the same pool file, its own data dir. Its registry carries the box's roster row (the
//        coordinator push production makes — see `pushRosterRow`), which the box's SIGNED uplink
//        `_announce` needs so the hub can resolve its keyid; the row names a PLACEHOLDER address
//        (`http://0.0.0.0:1`), never the box's real url. So the ONLY address the hub can reach the box
//        at is the loopback egress port its own `lib/reach-links.js` binds when the box's uplink
//        attaches (`lib/machine-registry-reach.js` `viewFields` overlays a live link's egress) — and
//        that egress is the address the hub's OWN manifest probe of the box is dialled at (the
//        `POST /api/machines` below), so the hub's row for the box is `reachable` without ever naming
//        the box's real address. That is the whole point — every byte the hub sends the box, including
//        the control WebSocket the owner-ask outbox frames to and the decide it forwards back, rides
//        the box's OWN uplink.
//
// NO fetch is stubbed and no handler is called directly: the boot is the real `server.js`, the
// uplink is the real dial loop, the park is the real `POST /api/approval/hook` ingest (a protected
// `.claude/hooks/` write -> the deterministic terminal `ask` -> `_parkHookApproval`), and the
// decision is the real `POST /api/owner-asks/decide` on BOTH machines.
//
// WHAT EACH TEST PROVES (and why it is red before the change — the numbers are the measurement):
//   topology  the hub's only row for the box is its own loopback egress (kind `pool`, live) and the
//             box's real url is in NO hub row, so the control link below really rode the uplink.
//   the hub's Allow reaches the box over that uplink and RESOLVES the park (200), and the
//             parked hook POST is finally answered `allow`. At HEAD the same click is refused
//             `403 owner_required`: `lib/program/owner-auth.js:48` admits only
//             `machine-pool`, the uplink arrives as `pool-uplink`).
//   neither the hub's merged inbox (`GET /api/owner-asks`) nor its local snapshot carries a
//             `decideToken`; the token is server-side only.
//   the same for Deny, on a fresh park.
//   a DIRECT decide to the box (this process, loopback, no ingress mark) is refused
//             `403 owner_required` and the park is left pending — the uplink door is not a second
//             way in.
//   a second decide on a settled ask is `409 already_decided`, never a second answer.
//
// EVERY park is seeded for the ONE session the hub demanded: `lib/claude-approval-hook-route.js:24`
// parks only when `session?.id` names a live session, so a seed for an id the box does not know is
// answered inline (`permissionDecision: 'ask'`) and no owner ask is ever published — measured, and the
// reason this file opens the control link BEFORE the first seed.
//
// Tier: integration. Real sockets on 127.0.0.1 (leased ports), two child processes, nothing written
// inside the tree (H-7: every data dir and HOME lives under the OS temp dir).
//
// The seam is closed: the positive path was failing on
// the box's `403 owner_required` (`token_missing`): the hub attaches `x-ctm-owner-decide-token` (unit
// tier: `the hub forwards the token …`), but `lib/remote-machine-proxy.js::_ownerAssertOnly`
// admitted ONLY `x-ctm-owner-assert`, so the token never left the hub. That rule is now
// `_ownerHeadersOnly`, which forwards exactly `x-ctm-owner-assert` and `x-ctm-owner-decide-token`
// (each bounded to 200 chars) and still drops every other caller header.
//
// its settled case needed a second, independent fix: a decide for an ask that has LEFT the box's
// set was refused by the uplink door with the uniform `403 owner_required`, but the route's own contract
// is `409 already_decided` for a gone (settled/expired) ask
// (`lib/owner-ask-decide-tokens.js`
// `createUplinkDecideDoor`), answered only after every identity check passed.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/reach-dialer.js ../lib/reach-ingress.js
//               ../lib/owner-ask-decide-tokens.js ../lib/owner-asks.js ../lib/owner-asks-hub.js
//               ../lib/owner-asks-decide.js ../lib/api/owner-asks.js ../server/parts/27-state-sync.js
//               ../lib/remote-machine-proxy.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { createMicrosoftOwnerWireFixture } = require('../tests/helpers/microsoft-owner-wire-fixture');
// The REAL owner-session login (this change removed the fetch-metadata owner proof; see the module).
const { ownerWireHubEnv, loginOwnerWire, mintOwnerSession } = require('../tests/helpers/owner-session-wire');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');

const HANG_GUARD_MS = hangGuardMsFor(__filename) || 120000;
// The boot itself, and the uplink formation, get the whole guard; a satisfied poll exits immediately.
const BOOT_MS = Math.min(HANG_GUARD_MS, 90000);
// ONE request's own deadline. `waitFor` (tools/wait-for.js) counts ATTEMPTS, not milliseconds, so a
// predicate awaiting a socket that never answers would never reach its attempt budget: the wait would
// have no deadline at all and the file would be killed silently by the launcher's stall guard. Every
// request therefore settles whatever the peer does (see `request`), which keeps every poll's deadline
// real. Well under the integration tier budget (300 s) and under the launcher's post-test stall grace.
const REQUEST_DEADLINE_MS = 30000;
// `lib/pool-uplink.js` TICK_MS is 30 s and CONSECUTIVE_TICKS is 2, so the box's dial loop reaches its
// first dial ~60 s after the assignment lands. The link therefore takes about a minute to exist; every
// later wait is seconds.
const WIRE_MS = Math.min(HANG_GUARD_MS, 120000);

const HUB_TAG = 'ctm-fx4-hub';
const BOX_TAG = 'ctm-fx4-box';
// A SECOND peer instance, D, with its OWN registry row naming the box's REAL address
// (a direct `machine-pool` dial, `lib/remote-machine-create/parts/02-peer-credential.js`
// `_isPoolMember` -> the pool secret because the box's id is in D's own `machine-pool.json` members).
// The hub U stays uplink-only: U holds NO row for the box at all.
const D_TAG = 'ctm-fx4-hub-d';
const PEER_TOKENS = `${HUB_TAG}=${HUB_TAG}-tok,${BOX_TAG}=${BOX_TAG}-tok`;
// `ctmpool1_` (UNDERSCORE) is what takes `resolveSyncPeerToken`'s POOL branch — a dot after the prefix
// silently falls back to the sync-peer bearer and the uplink is never a `pool` link.
const POOL_TOKEN = 'ctmpool1_ownerasks.fx4-uplink-decide-secret';
const POOL_ID = POOL_TOKEN.slice('ctmpool1_'.length).split('.')[0];
const BOX_DISPLAY = 'fx4 box';

// THE OWNER'S CLICK IS A REAL OWNER SESSION — NOT a header pair.
// `lib/program/owner-auth.js` `ownerAuthOf` no longer accepts fetch metadata
// (`Sec-Fetch-Site` + `Sec-Fetch-Mode`), the shared `ctm_token` cookie, or a bare loopback request as
// owner proof; the ONLY desktop/mobile proof left is a real Microsoft owner session
// (`lib/owner-policy.js` `isVerifiedOwner`). So the hub (and peer D, which also takes an owner click)
// boot with the owner-wire fixture below, and every owner CLICK carries a session logged in over real
// HTTP (tests/helpers/owner-session-wire.js). A case that asserts a REFUSAL of an UNPROVEN caller keeps
// its raw, header-less request — see the direct/`replayed` cases.
//
// TWO HUB SESSIONS, because an owner mutation is charged to a PER-SESSION bucket
// (`server/parts/11-authorize-ws.js` `_rateLimitDecision`: principal `owner:<sessionId>`, kind
// `mutation` → burst 5 / 30 per minute). This file spends SIX owner mutations on the hub, so it mints a
// second session rather than loosening the limiter — A carries the direct cases (3), B carries
// its two decides and the reconnect decide (3).
let hubOwnerFixture = null;
let dOwnerFixture = null;
let hubOwnerHeadersA = null;
let hubOwnerHeadersB = null;
let dOwnerHeaders = null;

let tmpRoot = '';
let boxDir = '';
let hubDir = '';
let dDir = '';
let home = '';
let box = null;
let hub = null;
let d = null;
let boxId = '';
let hubId = '';
let dId = '';
// The session the hub's control link into the box is opened for: the box frames every ask to it.
const SESSION_ID = 'fx4-uplink-decide-0000-0000-00000001';
// The reconnect case: the session the RESTARTED box is demanded for, and the peer-D one beside it.
const SESSION_ID_R = 'fx4-uplink-decide-0000-0000-00000002';
const SESSION_ID_D = 'fx4-uplink-decide-0000-0000-00000003';
// how many ORDINARY creates this file has issued. The healthy path needs exactly one (the
// `before` hook's), never a re-demand — a re-demand is the workaround removed.
let createCount = 0;

// ------------------------------------------------------------------------------------------------
// tiny HTTP helpers (no test-only fetch shim: the real gate, the real router)
// ------------------------------------------------------------------------------------------------

function request(url, { method = 'GET', headers = {}, body, timeoutMs = REQUEST_DEADLINE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      agent: false,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      // A refused/destroyed response body must settle this promise too, never surface as an
      // unhandled stream 'error' (which would abort the whole file).
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body stays null */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    // The deadline: a socket that never answers is destroyed, so `request` REJECTS (named) instead of
    // hanging a `waitFor` predicate past its attempt budget — see REQUEST_DEADLINE_MS.
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`${method} ${url} did not answer within ${timeoutMs}ms`));
    });
    req.end(payload || undefined);
  });
}

const api = (server, method, pathname, body) => request(`${server.url}${pathname}`, { method, body });

function baseEnv(tag) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    // The two chatty sync kinds are irrelevant here and only blur "which host wrote the row".
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
    CTM_SYNC_POLL_INTERVAL_MS: '600000',
  };
}

function writePoolFile(dir) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: [HUB_TAG, BOX_TAG],
  }, null, 2), { mode: 0o600 });
}

/**
 * One real roster push over the pool bearer — the SAME
 * call a paired member makes to hand the receiver its own `peer.memberKey`
 * (tests-integration/box-peer-direct.test.js `pushRoster`; receiver lib/api/machine-pool.js
 * `handleRosterPost` -> `replaceRosterMachines`).
 *
 * WHY THE HUB NOW NEEDS IT. The box's uplink `_announce` (`lib/pool-uplink.js`) is a SIGNED pool call:
 * it presents an Ed25519 RFC 9421 signature whose keyid the hub resolves through its OWN registry
 * (`lib/peer-identity.js` `_rosterKeyFor` -> `db.listMachineRows()` `peer.memberKey`). With no row for
 * the box the hub cannot resolve the key, `lib/auth-context.js`'s pool branch yields an EMPTY
 * `peerInstanceId`, and `handleLinksCreate` (`lib/api/reach.js`) answers `403 reach_link_peer_required`
 * — no link ever forms and every test below hangs on the `before` wait. Production has this row (the
 * coordinator pushes the roster); this rig was built before that write path existed and never wrote it.
 *
 * The pushed url is a PLACEHOLDER (`http://0.0.0.0:1`, the same "a member row that names no real
 * address" spelling tests-integration/coordinator-reach-matrix.test.js uses), never the box's real
 * address: the row exists only so the hub can VERIFY the box's signature. Where the hub DIALS the box
 * is unchanged — a live link overlays the row's dial address (`lib/machine-registry-reach.js`
 * `viewFields`), and the topology assertion below still proves the hub's registry names no row carrying
 * the box's real url.
 *
 * THE REVISION IS THE RECEIVER'S OWN + 1, NEVER A CONSTANT. The handler applies a push only when it is
 * NEWER than the revision the receiver already holds (`lib/machine-pool.js` `isNewer`); a stale
 * revision is answered 200 with `applied:false` and writes NOTHING, so a hardcoded `revision: 1` is a
 * silent no-op on any hub whose roster has already advanced — the box's key never lands and the uplink
 * announce stays unproven. Carry the receiver's OWN value forward exactly as the production pusher and
 * the other rigs do (`tests-integration/reverse-reach-link.test.js` `pushRoster`,
 * `tests-integration/hub-bridge-two-instance.test.js` `pushRosterWithKeys`).
 */
async function pushRosterRow(server, member) {
  const status = await api(server, 'GET', '/api/pool/status');
  assert.equal(status.status, 200, `GET /api/pool/status: ${status.status} ${status.text.slice(0, 300)}`);
  const current = Number((status.body && status.body.roster && status.body.roster.revision) || 0);
  const res = await request(`${server.url}/api/pool/roster`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': `${HUB_TAG}-push` },
    body: { version: { revision: current + 1 }, members: [member] },
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/**
 * One host's manifest identity: its minted instance id, the member key it advertises (`peer.memberKey`),
 * and the display name its own manifest publishes. The same document the roster push carries.
 */
async function manifestIdentity(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && res.body.instanceId) || '');
  const memberKey = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  const displayName = String((res.body && res.body.executionHost && res.body.executionHost.displayName) || '');
  assert.ok(instanceId, `the manifest names the host’s minted id: ${res.text.slice(0, 300)}`);
  assert.ok(memberKey, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return { instanceId, memberKey, displayName };
}

// EVERY server this file boots, in start order, recorded AT SPAWN TIME — not at test end. `after()`
// stops them all through their own fixture handles (server-fixture's `stop()` is idempotent, and a
// child that already died resolves at once), so a test that throws mid-flight, or the reconnect test
// reassigning `box` and thereby dropping the PRE-restart handle, can never leave a child process (and
// its stdio pipes) holding this file's event loop open — the EXIT-HANG this file was fixed for.
const spawned = [];
async function stopSpawned() {
  for (const server of spawned.splice(0).reverse()) {
    try { await server.stop(); } catch { /* teardown: a dead child is never a test failure */ }
  }
}

/** The `--require` flags inside a NODE_OPTIONS string, minus the run's inherited options (which are
 * re-added once by `boot`), so two preload sources can be concatenated without duplicating them. */
function ownRequireFlags(nodeOptions) {
  return String(nodeOptions || '').replace(String(process.env.NODE_OPTIONS || ''), '').trim();
}

/**
 * Boot ONE host. `extraEnv` is either a plain object or a `(port, url) => object` function (the
 * `captureEnv(name)` instrument, box-side). When `ownerFixture` is given the boot ALSO carries the
 * owner-wire fixture's env, so this host serves a REAL Microsoft owner session
 * (`tests/helpers/owner-session-wire.js`).
 *
 * NODE_OPTIONS IS CONCATENATED, NEVER REPLACED. The fixture's `serverEnv` carries its own `NODE_OPTIONS`
 * (the OIDC preload) and `ownerWireHubEnv` spreads it LAST, so a naive merge would silently drop this
 * file's `captureEnv` preload — the decide-token instrument D's own assertions read. Both sources'
 * `--require` flags are therefore re-listed explicitly, in front of the run's inherited options.
 *
 * `port` (optional) rebinds a specific port — a RESTART passes the one the host held. The identity is
 * port-anchored (`lib/instance-identity-access.js`: the minted id carries the bind port, and a
 * DIFFERENT port on the same data dir is read as a clone and re-minted `<id>-<6hex>`), and the hub
 * resolves a member's signature through the roster row keyed by that id, so a restart that moves port
 * comes back as a stranger the hub cannot verify.
 */
async function boot(dir, tag, extraEnv = null, ownerFixture = null, port = null) {
  const localEnv = (port, url) => ({
    ...baseEnv(tag),
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    HOME: home,
    ...(typeof extraEnv === 'function' ? extraEnv(port, url) : (extraEnv || {})),
  });
  let env = localEnv;
  if (ownerFixture) {
    const wired = ownerWireHubEnv(localEnv, ownerFixture);
    env = (port, url) => ({
      ...wired(port, url),
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        ownRequireFlags(localEnv(port, url).NODE_OPTIONS),
        ownRequireFlags(ownerFixture.serverEnv.NODE_OPTIONS),
      ].filter(Boolean).join(' '),
    });
  }
  const server = await startServer({
    dataDir: dir,
    env,
    ...(port ? { port } : {}),
    readyTimeoutMs: BOOT_MS,
  });
  // Registered the instant the boot resolves, so teardown owns it from then on.
  spawned.push(server);
  return server;
}

// ------------------------------------------------------------------------------------------------
// every WebSocket client this file opens (teardown owns them all)
// ------------------------------------------------------------------------------------------------

// A client socket is a handle like a child process: it must be terminated even when the test that
// opened it threw before its own close. Tracked at OPEN time; `after()` terminates anything left.
const openSockets = new Set();
function trackSocket(ws) {
  openSockets.add(ws);
  ws.once('close', () => openSockets.delete(ws));
  return ws;
}
/** Unconditional teardown for one client socket: `terminate()` never waits for a close handshake. */
function closeSocket(ws) {
  openSockets.delete(ws);
  try { ws.terminate(); } catch { /* teardown: an already-dead socket is not a test failure */ }
}

// ------------------------------------------------------------------------------------------------
// the ONE wait: waitFor + a liveness heartbeat + an optional two-instance diagnosis
// ------------------------------------------------------------------------------------------------

// WHY A HEARTBEAT. tools/test-process-launcher.js kills a file that produced NO output for its
// post-test-stall grace (max(30 s, floor(integration 300 s / 2)) = 150 s here) once it has seen a TAP
// record, and ONE test is ONE silent window: this file legitimately spends ~60-120 s per uplink
// formation (lib/pool-uplink.js TICK_MS 30 s x CONSECUTIVE_TICKS 2), and the reconnect test pays it
// again after a restart — under load that can pass the grace while every wait is progressing normally.
// Output is what re-arms that guard, so a poll says "still waiting" while it works. The heartbeat is
// never a verdict: every wait below keeps its own deadline and still fails with its own label.
const HEARTBEAT_MS = 20000;
let lastBeatAt = 0;
function beat(label) {
  const now = Date.now();
  if (now - lastBeatAt < HEARTBEAT_MS) return;
  lastBeatAt = now;
  try { process.stdout.write(`# still waiting: ${label}\n`); } catch { /* a lost progress line is never a test failure */ }
}

/**
 * `wait(label, predicate, opts)` — the file's ONLY wait, so no call site can silently drop either
 * half. The deadline is a hang guard well under the integration tier budget; `diagnose` appends
 * `diagnoseUplink()`'s two-instance report on failure (uplink waits), never a bare timeout.
 *
 * @param {string} label what is being waited for — carried into the heartbeat AND the failure.
 * @param {() => any} predicate polled until truthy (may be async; a rejection is the verdict).
 * @param {{timeoutMs?:number, intervalMs?:number, diagnose?:boolean}} [opts]
 */
function wait(label, predicate, { timeoutMs = Math.min(HANG_GUARD_MS, 45000), intervalMs = 250, diagnose = false } = {}) {
  return waitFor(async () => {
    beat(label);
    return predicate();
  }, { timeoutMs, intervalMs, label }).catch(async (error) => {
    throw diagnose ? new Error(`${error.message}\n${await diagnoseUplink()}`) : error;
  });
}

// ------------------------------------------------------------------------------------------------
// the in-process decide-token capture
// ------------------------------------------------------------------------------------------------
//
// WHY. The decide token is a SERVER-SIDE capability by construction, so "what token did the box hand
// this uplink connection, and was it the one presented?" is unobservable from outside — which is the
// property the test asserts, and the reason a replay/reconnect proof needs an instrument INSIDE the
// box. This one is written into the test's OWN tmp dir (`tmpRoot`, H-7: nothing in the tree) and
// loaded into the BOX process only, through the inherited `NODE_OPTIONS` (concatenated, never
// replaced — the run's own guard preloads stay loaded).
//
// It patches `Module._load` for exactly ONE file, `lib/owner-ask-decide-tokens.js`, and wraps the
// store it builds: `frameForSocket` (which token left the box on which uplink connection, for which
// ask — the store's own `mint` is an INTERNAL closure `frameForSocket` calls directly, so wrapping
// the returned object's `mint` observes nothing of a real frame; the returned frame is the only
// external witness of the hand-off), `admit` (the presented token, the authenticated `source`, and
// the verdict), and `dropLink`. It never changes a verdict, never writes anything but its own JSONL,
// and injects nothing into the server's objects.
const CAPTURE_PRELOAD_SRC = `
'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const TARGET = String(process.env.CTM_DECIDE_TOKEN_MODULE || '');
const OUT = String(process.env.CTM_DECIDE_TOKEN_CAPTURE || '');
const HEADER = 'x-ctm-owner-decide-token';
function rec(record) {
  if (!OUT) return;
  try { fs.appendFileSync(OUT, JSON.stringify({ at: Date.now(), pid: process.pid, ...record }) + '\\n'); } catch { /* an observation write must never break a boot */ }
}
if (TARGET) {
  const wrapCache = new Map();
  const real = (p) => { try { return fs.realpathSync(p); } catch { return String(p || ''); } };
  const targetReal = real(TARGET);
  const isTarget = (resolved) => !!resolved && (real(resolved) === targetReal || resolved.endsWith('/lib/owner-ask-decide-tokens.js'));
  const wrap = (mod) => {
    const api = { ...mod };
    api.createDecideTokenStore = function (deps) {
      const store = mod.createDecideTokenStore(deps);
      const out = { ...store };
      // The frame the store RETURNS for a socket is the hand-off: the decideToken field is present on
      // exactly the asks (and only the socket) it should be. Every other socket gets the frame
      // unchanged, so a record here means a token really left the box on that connection.
      out.frameForSocket = function (frame, ws) {
        const result = store.frameForSocket(frame, ws);
        try {
          const asks = result && Array.isArray(result.asks) ? result.asks : [];
          const tokens = asks
            .filter((a) => a && typeof a.decideToken === 'string' && a.decideToken)
            .map((a) => ({ id: String(a.id || ''), token: String(a.decideToken) }));
          if (tokens.length) {
            const auth = ws && ws.auth;
            rec({ ev: 'frame', link: String((ws && ws.reachLinkInstanceId) || ''), source: String((auth && auth.source) || ''), tokens });
          }
        } catch { /* an observation write must never break a frame */ }
        return result;
      };
      out.admit = function (input) {
        const auth = input && input.req && input.req.ctmAuth;
        const headers = (input && input.req && input.req.headers) || {};
        const verdict = store.admit(input);
        rec({ ev: 'admit', askId: String((input && input.body && input.body.id) || ''), source: String((auth && auth.source) || ''), loopback: !!(auth && auth.isLoopback === true), presented: String(headers[HEADER] || ''), ok: verdict.ok === true, reason: String(verdict.reason || '') });
        return verdict;
      };
      out.dropLink = function (linkInstanceId) {
        rec({ ev: 'dropLink', link: String(linkInstanceId || '') });
        return store.dropLink(linkInstanceId);
      };
      return Object.freeze(out);
    };
    return api;
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    let resolved = '';
    try { resolved = Module._resolveFilename(request, parent, isMain); } catch { resolved = ''; }
    if (!isTarget(resolved)) return origLoad.apply(this, arguments);
    if (!wrapCache.has(resolved)) wrapCache.set(resolved, wrap(origLoad.apply(this, arguments)));
    return wrapCache.get(resolved);
  };
}
`;

const CAPTURE_PRELOAD_PATH = () => path.join(tmpRoot, 'capture-decide-token.js');

/** The capture JSONL for one boot phase (see `captureEnv`). */
function capFile(name) { return path.join(tmpRoot, `decide-token-${name}.jsonl`); }

/** The env that loads the capture into a child, with its own JSONL file (one per boot phase). */
function captureEnv(name) {
  return {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${CAPTURE_PRELOAD_PATH()}`.trim(),
    CTM_DECIDE_TOKEN_MODULE: require.resolve('../lib/owner-ask-decide-tokens'),
    CTM_DECIDE_TOKEN_CAPTURE: capFile(name),
  };
}

function readCapture(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

/** Every frame the box handed out WITH a token on it (a non-uplink socket gets the frame unchanged). */
function tokenFrames(file) {
  return readCapture(file).filter((r) => r.ev === 'frame' && Array.isArray(r.tokens) && r.tokens.length > 0);
}

/** Every DISTINCT token the box handed to a socket for `askId` (minted, or reused on a re-send). */
function mintedTokens(file, askId) {
  const out = [];
  for (const r of tokenFrames(file)) {
    for (const t of r.tokens) if (t && t.id === askId && t.token) out.push(t.token);
  }
  return [...new Set(out)];
}

/** The distinct uplink-connection ids the box handed a token for `askId` on. */
function mintedLinks(file, askId) {
  return [...new Set(tokenFrames(file)
    .filter((r) => r.tokens.some((t) => t && t.id === askId && t.token))
    .map((r) => String(r.link || '')))];
}

/** The decide-token door verdicts the box recorded for `askId` (presented token + authenticated source). */
function doorAdmits(file, askId) {
  return readCapture(file).filter((r) => r.ev === 'admit' && r.askId === askId);
}

const readInstanceIdOnce = async (server) => {
  const res = await api(server, 'GET', '/api/instance/manifest');
  if (res.status !== 200) throw new Error(`GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  return String((res.body && (res.body.instanceId || (res.body.manifest && res.body.manifest.instanceId))) || '');
};

/**
 * The host's SETTLED identity: the minted row wins over the env-derived one as soon as boot loads it.
 * Waits on the CONDITION (two consecutive reads that agree), never on a fixed delay — a hand-rolled
 * `setTimeout` poll is the timing-ratchet violation this check exists for.
 */
async function readInstanceId(server) {
  let prev = '';
  return wait(`the identity of ${server.url} settles`, async () => {
    const id = await readInstanceIdOnce(server);
    if (id && id === prev) return id;
    prev = id;
    return false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 500 });
}

// ------------------------------------------------------------------------------------------------
// the owner-ask surface
// ------------------------------------------------------------------------------------------------

const asksOf = (body, machineId, pred) => (Array.isArray(body && body.asks) ? body.asks : [])
  .filter((a) => a && a.machine === machineId && (!pred || pred(a)));
const machineEntry = (body, machineId) => (Array.isArray(body && body.machines) ? body.machines : [])
  .find((m) => m && m.machine === machineId) || null;

async function hubMergedAsks() { return api(hub, 'GET', '/api/owner-asks'); }
async function hubLocalAsks() { return api(hub, 'GET', '/api/owner-asks?scope=local'); }
async function boxLocalAsks() { return api(box, 'GET', '/api/owner-asks?scope=local'); }

let seedSeq = 0;
/**
 * Each seed's hook-POST outcome, keyed by the seed's OWN file. One shared cell is not enough: a parked
 * call is answered only when its park deadline lapses, so a later test would read an EARLIER test's
 * answer and fail its own assertion on it. Every test therefore reads only the seed it parked.
 */
const seedResponses = new Map();
let currentSeed = null;
function seedResponse() { return (currentSeed && seedResponses.get(currentSeed)) || null; }
/**
 * Seed ONE approval-shaped owner ask on the box through its OWN HTTP surface. Fired WITHOUT awaiting
 * the response — a PARKED hook call answers only when the human decides or the park deadline lapses.
 * Returns the seed's key; `currentSeed` names the seed of the park just made, for `seedResponse()`.
 */
function seedApprovalAsk(sessionId) {
  seedSeq += 1;
  const key = `seed-${seedSeq}`;
  currentSeed = key;
  seedResponses.set(key, null);
  const payload = {
    session_id: sessionId,
    cwd: '/tmp',
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    // `.claude/hooks/` is a PROTECTED path (lib/approval-scope.js): a deterministic terminal `ask`
    // with no model call and no pre-existing rule. Unique per seed so no dedupe can swallow it.
    tool_input: { file_path: `~/.claude/hooks/fx4-uplink-seed-${seedSeq}.sh`, content: '#!/bin/sh\n' },
  };
  const raw = Buffer.from(JSON.stringify(payload));
  const req = http.request(`${box.url}/api/approval/hook`, {
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': raw.length },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => { seedResponses.set(key, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8').slice(0, 400) }); });
    // REPORT: a torn response is recorded the same way a connection error is — the barrier then reads
    // `{status: 0}` and the assertion names it, instead of an unhandled 'error' crashing the file.
    res.on('error', (error) => { seedResponses.set(key, { status: 0, text: String((error && error.message) || error) }); });
  });
  // REPORT: a seed that never connects is diagnosed by the barrier (the ask never appears), never
  // swallowed into a false pass.
  req.on('error', (error) => { seedResponses.set(key, { status: 0, text: String((error && error.message) || error) }); });
  req.end(raw);
  return key;
}

/**
 * Seed on the box, then wait until the box's OWN inbox publishes a **new** parked approval for it.
 *
 * NEW, not "any": a decide the door REFUSED settles nothing (the seam gap), so an earlier test's ask
 * stays pending, and a bare `[0]` match would latch onto it — reading an already-answered id turns this
 * test's real failure into a phantom one. Each test decides the ask its own seed created.
 */
async function parkOnBox(sessionId, machineId = boxId) {
  const isMine = (a) => a.kind === 'approval' && a.sessionId === sessionId;
  const seen = new Set();
  const prev = await boxLocalAsks().catch(() => ({ status: 0 }));
  if (prev.status === 200) for (const a of asksOf(prev.body, machineId, isMine)) seen.add(a.id);
  seedApprovalAsk(sessionId);
  const ask = await wait(`the box publishes a NEW parked approval for ${sessionId}`, async () => {
    const res = await boxLocalAsks();
    if (res.status !== 200) return false;
    return asksOf(res.body, machineId, (a) => isMine(a) && !seen.has(a.id))[0] || false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 200 })
    .catch((error) => ({ __error: String(error.message) }));
  if (ask && ask.__error) assert.fail(`the box never published the park: ${ask.__error}; seed=${JSON.stringify(seedResponse())}`);
  return ask;
}

/**
 * REPORT: every failure below names BOTH instances' own surfaces and both logs, never a bare
 * timeout. The three questions it answers, in order: does the hub hold a link/row for the box at
 * all, does it hold a FRAME-SET entry for it (i.e. did the box's own outbox reach it), and what did
 * each side's own log say about a link, a frame or a refusal.
 */
async function diagnoseUplink() {
  // The IDENTITY pair is the first question a failed uplink answers: `lib/pool-uplink.js` `_announce`
  // is a SIGNED pool call whose keyid the hub resolves through its OWN registry (`lib/peer-identity.js`
  // `_rosterKeyFor`), so a box whose (re-minted) id has no roster row on the hub can never be proven
  // and its row is never filed. `boxId` is the id this file pinned at boot; `box manifest` is the id
  // the box presents NOW (a restart re-mints it — see its own note), and `hub roster` is what the
  // hub can resolve a key for. Read all three or the refusal is invisible.
  const [merged, hubLocal, links, hubRows, boxRows, boxBridge, boxManifest, hubRoster] = await Promise.all([
    hubMergedAsks().catch((e) => ({ status: 0, text: String(e.message) })),
    hubLocalAsks().catch((e) => ({ status: 0, text: String(e.message) })),
    api(hub, 'GET', '/api/reach/links').catch((e) => ({ status: 0, text: String(e.message) })),
    api(hub, 'GET', '/api/machines').catch((e) => ({ status: 0, text: String(e.message) })),
    api(box, 'GET', '/api/machines').catch((e) => ({ status: 0, text: String(e.message) })),
    api(box, 'GET', '/api/hub-bridge/status').catch((e) => ({ status: 0, text: String(e.message) })),
    api(box, 'GET', '/api/instance/manifest').catch((e) => ({ status: 0, text: String(e.message) })),
    api(hub, 'GET', '/api/pool/status').catch((e) => ({ status: 0, text: String(e.message) })),
  ]);
  const pick = (server, n) => String(server.getLog ? server.getLog() : '').split('\n')
    .filter((l) => /owner-ask|reach|peer|link|uplink|ignoring|forward|announce/i.test(l)).slice(-n).join('\n');
  const rawTail = (server, n) => String(server.getLog ? server.getLog() : '').split('\n').slice(-n).join('\n');
  return `hubId=${hubId} boxId=${boxId}`
    + `\n  hub merged: ${String(merged.text).slice(0, 900)}`
    + `\n  hub local: ${String(hubLocal.text).slice(0, 600)}`
    + `\n  hub links: ${String(links.text).slice(0, 500)}`
    + `\n  hub machines: ${String(hubRows.text).slice(0, 800)}`
    + `\n  box machines: ${String(boxRows.text).slice(0, 500)}`
    // THE decisive probe: the CONTROL links the box itself holds. `lib/remote-machine-link` on the hub
    // dials the box and the box files that socket here, so an empty list means the box has no socket
    // to frame an ask to — the failure is entirely upstream of this.
    + `\n  box hub-bridge/status: ${String(boxBridge.text).slice(0, 800)}`
    + `\n  box manifest: ${String(boxManifest.text).slice(0, 400)}`
    // The box's OWN uplink verdict (`lib/api/machines/parts/01-self-hub.js` `_selfUplinkSummary`): the
    // one field that says whether its dial loop is armed at all (`{state, coordinatorId, linked}`).
    + `\n  box uplink: ${JSON.stringify((boxRows.body && boxRows.body.selfHub && boxRows.body.selfHub.uplink) || null)}`
    + `\n  hub roster (pool/status): ${String(hubRoster.text).slice(0, 900)}`
    + `\n  HUB LOG (link/frame lines):\n${pick(hub, 40)}`
    + `\n  BOX LOG (link/frame lines):\n${pick(box, 30)}`
    + `\n  BOX LOG (RAW TAIL):\n${rawTail(box, 80)}`;
}

/** Wait for the ask to reach the HUB's merged inbox (its only path there is the box's own uplink). */
function waitForAskOnHub(askId) {
  return wait(`the ask ${askId} reaches the hub over the uplink`, async () => {
    const res = await hubMergedAsks();
    if (res.status !== 200) return false;
    return asksOf(res.body, boxId, (a) => a.id === askId)[0] || false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 300, diagnose: true });
}

function waitForAskGoneFromHub(askId) {
  return wait(`the ask ${askId} leaves the hub`, async () => {
    const res = await hubMergedAsks();
    if (res.status !== 200) return false;
    return asksOf(res.body, boxId, (a) => a.id === askId).length === 0 ? true : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 300, diagnose: true });
}

/** The same, for an arbitrary instance's merged inbox (peer D, restarted box). */
function waitForAskOn(server, machineId, askId, label) {
  return wait(label, async () => {
    const res = await api(server, 'GET', '/api/owner-asks');
    if (res.status !== 200) return false;
    return asksOf(res.body, machineId, (a) => a.id === askId)[0] || false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 300, diagnose: true });
}

/**
 * The box's OWN view of one connected hub bridge — the half every framing path below depends on.
 *
 * This wait NO LONGER re-issues the production demand while it polls. It used to, because
 * the hub's ONE opener (the post-create catalog refresh) was fire-and-forget and a single stale
 * snapshot read became a permanent miss — which is exactly the product defect this fixes (a
 * reach route change is registry news: a bounded open demand re-runs the refresh). The re-demand
 * masked that defect, so it is gone: ONE ordinary create must now be enough (the boundary asserts the create
 * count is exactly 1).
 *
 * WHY IT TAKES THE PEER, NOT AN ID. The `hubInstanceId` the box files for a control link is the id
 * that PEER presented in its own `hub-bridge-hello` — its MINTED instance id
 * (`shared/host-identity.js mintInstanceId`): the bare `CTM_INSTANCE_TAG` on the first mint, and
 * `<tag>-<6hex>` once the identity is re-minted (`ensureHostIdentity`'s file/row-mismatch branch, and
 * any later `initDb`/`connectDb` invalidation — `lib/instance-identity-access.js
 * invalidateInstanceIdentity`). It is therefore NOT a value this file may compare against a
 * boot-time constant or a boot-time snapshot: `HUB_TAG` (or an id read before the re-mint) misses the
 * id the box actually recorded, and the wait fails even while the link is UP.
 *
 * So the ids this peer is KNOWN BY are read from the peer's OWN manifest: once before the first poll,
 * and again on every poll that has not already matched — a re-mint moves the id and the box keeps the
 * older one, so both spellings must be accepted. The assertion is unchanged: a hub-bridge row that is
 * `connected` and is carried by THIS peer (and only this peer) must appear.
 *
 * @param {{url:string}} peer the hub / peer instance whose control link into `box` is awaited
 * @param {string} label carried into the heartbeat and the failure
 * @param {string[]} [seedIds] ids this peer was already known by (boot tag, earlier snapshot)
 */
async function waitForControlLink(peer, label, seedIds = []) {
  // Seed with the id(s) the caller already knows (the boot tag / an earlier snapshot): if the peer re-mints
  // before the first manifest read, the box may still hold the OLD spelling.
  const known = new Set(seedIds.filter(Boolean).map(String));
  // REPORT: a manifest read that fails is retried on the next poll; the wait still fails (labelled)
  // if the row never appears, so a transient read fault can never read as a false pass.
  const learn = async () => {
    try {
      const id = String((await readInstanceIdOnce(peer)) || '');
      if (id) known.add(id);
    } catch { /* expected: the peer's manifest is briefly unreadable while it boots */ }
  };
  await learn();
  return wait(label, async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    if (res.status !== 200) return false;
    const hubs = Array.isArray(res.body && res.body.hubs) ? res.body.hubs : [];
    const connected = () => hubs.some((h) => h && h.connected === true && known.has(String(h.hubInstanceId || '')));
    if (connected()) return true;
    await learn(); // a re-mint (or a boot-time id) may be the one the box recorded — pick it up
    return connected();
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 90000), intervalMs: 300, diagnose: true });
}

/**
 * The hub's own click, as its browser sends it — a REAL owner session on the hub (see the
 * header above). `headers` selects the session, because an owner mutation is charged per SESSION: the
 * cases use session A, two decides and the reconnect decide use session B.
 */
function hubDecide(body, headers = hubOwnerHeadersA) {
  return request(`${hub.url}/api/owner-asks/decide`, { method: 'POST', headers, body });
}

/**
 * The box's OWN door log for this ask. It answers every refusal with the same 403 `owner_required`
 * (deliberately: the reason is server-side), so a refused decide is otherwise undiagnosable from
 * outside. This hands the reader the box's own line for the ask.
 */
function boxDoorTail(askId) {
  const log = String((box && box.getLog && box.getLog()) || '');
  const lines = log.split('\n').filter((l) => l.includes('uplink decide') && (!askId || l.includes(askId)));
  return lines.length ? `\n  box door: ${lines.slice(-2).join('\n  box door: ')}` : '';
}

/**
 * The hub's click, asserted to be ADMITTED by the box's door over the uplink — the one positive path
 * exists for. A failure carries the box's own door line for the ask, so the reason
 * (`token_missing` / `no_local_ask` / …) is always in the message: the door deliberately answers the
 * same `403 owner_required` for every refusal and never puts the reason on the wire.
 */
async function expectUplinkDecide(body, label, headers = hubOwnerHeadersA) {
  const res = await hubDecide(body, headers);
  if (res.status !== 200) {
    const tail = boxDoorTail(body && body.id);
    throw new Error(`${label}: the hub’s decide was not admitted by the box’s door: ${res.status} ${res.text.slice(0, 200)}${tail}`
      + (tail.includes('token_missing')
        ? '\n  token_missing = the box saw NO token: the reach forward dropped `x-ctm-owner-decide-token`'
          + ' (`lib/remote-machine-proxy.js::_ownerHeadersOnly` is the rule that forwards it)'
        : ''));
  }
  return res;
}

/** The box's approval row for a settled ask, read through the real owner surface the UI uses. */
async function boxApprovalState(askId, machineId = boxId) {
  const res = await boxLocalAsks();
  if (res.status !== 200) return null;
  return asksOf(res.body, machineId, (a) => a.id === askId)[0] || null;
}

/** Wait for `askId` to leave `machineId`'s set as served by `server` (the reconnect case included). */
function waitForAskGone(server, machineId, askId, label) {
  return wait(label, async () => {
    const res = await api(server, 'GET', '/api/owner-asks');
    if (res.status !== 200) return false;
    return asksOf(res.body, machineId, (a) => a.id === askId).length === 0 ? true : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 300, diagnose: true });
}

/**
 * Open the hub's CONTROL link into the box by the production demand path.
 *
 * The session is created WITHOUT `agentRole: 'worker'`: `lib/session-class.js` CLASS_POLICY gives a
 * worker `approvalPark: false` ("a headless worker has no human to park for"), so a worker session
 * would answer the hook inline and never park, and no owner ask would ever appear. This file is about
 * the DECIDE path, so the session is an interactive one — exactly the class `_parkHookApproval` exists for.
 */
async function demandSessionOnBox(boxMachineId, sessionId, label, via = hub) {
  createCount += 1; // every call is ONE ordinary create — the count must stay 1 on the healthy path
  const ws = trackSocket(await connectTerminalWebSocket(`ws://127.0.0.1:${via.port}`));
  const frame = {
    type: 'create', id: sessionId, machine: boxMachineId, label,
    cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30,
    env: {}, clientMessageId: `fx4-${label}`,
  };
  let timer = null;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`create reply timeout for ${sessionId}`)), Math.min(HANG_GUARD_MS, 60000));
      ws.on('message', (raw) => {
        let m = null;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if ((m.type === 'created' && m.id === sessionId) || m.type === 'error' || m.type === 'terminal-protocol-incompatible') {
          clearTimeout(timer);
          resolve(m);
        }
      });
      ws.send(JSON.stringify(frame));
    });
  } finally {
    // Unconditional: a rejected reply (or a throw above) must not leave the client socket — and the
    // box's peer leg behind it — open, nor an armed reply timer behind.
    if (timer) clearTimeout(timer);
    closeSocket(ws);
  }
}

// ------------------------------------------------------------------------------------------------
// boot
// ------------------------------------------------------------------------------------------------

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fx4-uplink-decide-'));
  home = path.join(tmpRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  boxDir = path.join(tmpRoot, 'box');
  hubDir = path.join(tmpRoot, 'hub');
  dDir = path.join(tmpRoot, 'hub-d');
  for (const dir of [boxDir, hubDir]) { fs.mkdirSync(dir, { recursive: true }); writePoolFile(dir); }
  // The capture instrument — written into the test's own tmp dir, loaded by the
  // BOX process only (see `CAPTURE_PRELOAD_SRC`).
  fs.writeFileSync(CAPTURE_PRELOAD_PATH(), CAPTURE_PRELOAD_SRC, { mode: 0o600 });

  box = await boot(boxDir, BOX_TAG, captureEnv('box'));
  boxId = await readInstanceId(box);

  // The HUB boots with the owner-wire fixture: its owner click presents a REAL owner
  // session. The subject list is keyed by `/api/auth/microsoft/start` APPEND index, one per start — the
  // enrollment candidate + the bound login (`loginOwnerWire`, 2 starts) + the second session
  // (`mintOwnerSession`, 1 start) = 3 — and every one must be the SAME owner subject.
  hubOwnerFixture = createMicrosoftOwnerWireFixture({
    dataDir: hubDir,
    subjects: new Array(3).fill('fx4-owner-wire-subject'),
  });
  hub = await boot(hubDir, HUB_TAG, null, hubOwnerFixture);
  await hubOwnerFixture.waitForPreload();
  hubId = await readInstanceId(hub);
  assert.ok(boxId && hubId, `both instances have an identity (box=${boxId} hub=${hubId})`);
  assert.notEqual(boxId, hubId, 'the two instances are distinct');

  // Log the owner in on the hub: every click below carries a real session. Two sessions (A and B)
  // because an owner mutation is charged per SESSION — see the header above.
  hubOwnerHeadersA = await loginOwnerWire(hub, hubOwnerFixture, 'hub A');
  hubOwnerHeadersB = await mintOwnerSession(hub, hubOwnerFixture, 'hub B');

  // ---- the hub learns the box's member key (the roster row production pushes) --------------------
  // root fix: the box's uplink `_announce` is a SIGNED pool call now, so the hub must be able to
  // resolve the signer's keyid — its registry needs the box's row carrying `peer.memberKey`
  // (see `pushRosterRow`). Pushed BEFORE the assignment so the box's first dial is already verifiable.
  // The box's own id IS its tag here (`CTM_INSTANCE_ID || CTM_INSTANCE_TAG`, lib/remote-machine-create).
  const boxIdentity = await manifestIdentity(box);
  assert.equal(boxIdentity.instanceId, boxId, 'the box’s manifest id is the id this rig pinned');
  await pushRosterRow(hub, {
    instanceId: boxIdentity.instanceId,
    displayName: boxIdentity.displayName || BOX_DISPLAY,
    url: 'http://0.0.0.0:1',
    urls: ['http://0.0.0.0:1'],
    peer: { memberKey: boxIdentity.memberKey, relayOrigins: [] },
  });

  // ---- wire the uplink: the box pins the hub, then applies the assignment ------------------------
  const pin = await api(box, 'POST', '/api/machines', { url: hub.url, displayName: 'fx4 hub' });
  assert.equal(pin.status, 200, `POST box /api/machines {url: hub}: ${pin.status} ${pin.text.slice(0, 300)}`);
  assert.equal(pin.body.machine.instanceId, hubId, 'the manifest probe settled on the hub’s own id');

  const put = await request(`${box.url}/api/population-assignment`, {
    method: 'PUT',
    body: { expectedRevision: 0, assignment: { poolId: POOL_ID, authorityId: 'fx4-uplink-decide', revision: 1, coordinatorIds: [hubId] } },
  });
  assert.equal(put.status, 200, `PUT box /api/population-assignment: ${put.status} ${put.text.slice(0, 300)}`);

  // ---- the box dials OUT; the hub binds its loopback egress and holds a LIVE pool link ------------
  const link = await wait('the hub holds a LIVE pool link for the box', async () => {
    const res = await api(hub, 'GET', '/api/reach/links');
    if (res.status !== 200) return false;
    const row = ((res.body && res.body.links) || []).find((x) => x && x.grantorInstanceId === boxId);
    return row && row.live ? row : false;
  }, { timeoutMs: WIRE_MS, intervalMs: 500 })
    .catch(async (error) => {
      // REPORT: the failure is diagnosed from the two instances' own surfaces, never a bare timeout.
      const [links, machines, uplink] = await Promise.all([
        api(hub, 'GET', '/api/reach/links').catch((e) => ({ status: 0, text: String(e.message) })),
        api(box, 'GET', '/api/machines').catch((e) => ({ status: 0, text: String(e.message) })),
        api(box, 'GET', '/api/pool-uplink').catch((e) => ({ status: 0, text: String(e.message) })),
      ]);
      throw new Error(`${error.message}\n  hub links: ${String(links.text).slice(0, 600)}`
        + `\n  box machines: ${String(machines.text).slice(0, 600)}`
        + `\n  box uplink: ${String(uplink.text).slice(0, 600)}`
        + `\n  HUB LOG (attach side): ${String(hub.getLog ? hub.getLog() : '').slice(-3000)}`
        + `\n  box log tail: ${String(box.getLog ? box.getLog() : '').slice(-3000)}`);
    });
  assert.equal(link.kind, 'pool', 'the link the box dialled is a POOL link (the ctmpool1_ bearer resolved)');
  assert.ok(link.egressUrl || link.egressPort, `the hub bound a loopback egress for the link: ${JSON.stringify(link)}`);

  // topology: the hub can reach the box ONLY through the uplink it just bound — its own
  // registry holds no row carrying the box's real url.
  const hubRows = await api(hub, 'GET', '/api/machines');
  assert.equal(hubRows.status, 200, `GET hub /api/machines: ${hubRows.status}`);
  assert.equal(
    JSON.stringify(hubRows.body || {}).includes(`127.0.0.1:${box.port}`),
    false,
    'the hub holds NO row naming the box’s real address — every byte it sends the box rides the uplink',
  );

  // ---- the hub probes the box THROUGH the uplink it just bound ------------------------------------
  // WHY THIS IS NEEDED HERE (interaction). The ONE opener is the post-create catalog
  // refresh, whose FIRST gate is the row's health (`lib/remote-machine-catalog/parts/02-last-good.js`
  // `_fetchCatalogInner`: a row that is not `reachable` answers `machine_unreachable` and dials
  // nothing). The roster row pushed above is what lets the hub VERIFY the box's signed uplink
  // announce, but a roster push writes NO health (`db/parts/14-record-sync.js`
  // `replaceRosterMachines`: url/urls/displayName/lanTls/peer only), so until something probes the box
  // the hub's row reads `health: 'unknown'` — and `lib/machine-registry-reach.js`
  // `appendLinkOnlyMachines` no longer speaks for it (it synthesises a `reachable` row ONLY for a
  // grantor the registry holds NO row for; the rig relied on exactly that fallback). Without
  // this probe the refresh reads `machine_unreachable`, records its one bounded demand, and the
  // demand is consumed only by the box's NEXT live route change — there is none, because the uplink
  // attached BEFORE the create, so the hub's log ends at
  // `[machine-open-demand] awaiting route machine=<box> via=fresh-read`, the box's `/api/hub-bridge/status`
  // stays `hubs: []`, and the control-link wait times out at 90 s.
  //
  // WHAT THIS IS: the PRODUCTION probe, not a rig device — `lib/machine-registry.js#registerMachine`,
  // the same `POST /api/machines` the box itself uses to pin the hub above (and the same call
  // tests-integration/hub-bridge-two-instance.test.js makes to give its hub a `reachable` row). One
  // manifest read IS the row's `reachable` (`recordMachineProbe` on a successful probe), and it is
  // dialled at the LOOPBACK EGRESS the hub just bound — the only address the hub has for this box — so
  // the hub STILL names no row carrying the box's real address (the topology assertion above), and the
  // read itself every byte rides the box's own uplink.
  const egressUrl = String(link.egressUrl || (link.egressPort ? `http://127.0.0.1:${link.egressPort}` : ''));
  assert.ok(egressUrl, `the hub bound an egress url for the box: ${JSON.stringify(link)}`);
  const probed = await api(hub, 'POST', '/api/machines', { url: egressUrl, displayName: boxIdentity.displayName || BOX_DISPLAY });
  assert.equal(probed.status, 200, `POST hub /api/machines {url: ${egressUrl}} (the probe through the uplink): ${probed.status} ${probed.text.slice(0, 400)}`);
  assert.equal(probed.body.machine.instanceId, boxId, 'the probe settled on the box’s own id');
  assert.equal(probed.body.machine.health, 'reachable', `the hub’s row for the box is reachable — the catalog gate’s precondition: ${probed.text.slice(0, 400)}`);

  // ---- open the hub's CONTROL link into the box over that uplink ---------------------------------
  const created = await demandSessionOnBox(boxId, SESSION_ID, 'fx4 uplink decide');
  assert.equal(created.type, 'created', `the hub created a session on the box over the uplink: ${JSON.stringify(created).slice(0, 300)}`);

  // ---- the box frames its OWN set to that control link ------------------------------------------
  // TWO preconditions, named separately so a failure says WHICH half is missing.
  //
  // 1. The hub's CONTROL link into the box. Nothing below can pass without it: the owner-ask outbox
  //    frames only to a control socket, so the box's ask has no path to the hub until this link exists.
  //
  //    WHY THIS RIG HAS EXACTLY ONE OPENER. This rig gives the hub exactly ONE opener: the POST-CREATE catalog refresh —
  //    `lib/remote-machine-create/parts/03-send-frame.js:284 _refreshCatalog` ->
  //    `.../02-peer-credential.js` `refreshCatalog` ->
  //    `lib/remote-machine-catalog/parts/02-last-good.js link.openLink(row)`. Both periodic openers are
  //    provably gated off here: the mesh (`lib/hub-bridge-mesh.js:99 desiredMembers` over the EMPTY
  //    `lib/population-runtime.js:483 admittedPeerIds()` — this rig assigns a population to the BOX
  //    only) and the ambient sweep (`lib/remote-machine-catalog-watch.js:359 _resolveScope` fails
  //    closed to zero dials). That one read then went through the 2 s registry snapshot `machineRows()`
  //    (`.../02-last-good.js:317`, key = `registryRevision()` alone, and a reach-link attach never
  //    bumped it), so a snapshot taken while the box's link was created-but-not-yet-`live` (the
  //    link-only row, `url: ''`, `health: 'unreachable'`) was served as `machine_unreachable` and the
  //    single dial was lost — the hub's own log held NO `[machine-link]` line at all, while its row for
  //    the box was `live: true`, `health: 'reachable'` and the box's reach HTTP worked.
  //
  //    THE FIX makes a reach route
  //    change registry news (`lib/machine-registry-reach.js` subscribes to `reach-links.onRouteChange`
  //    and calls `noteRegistryChanged`), so the snapshot is invalidated the moment the uplink attaches.
  //    records a bounded OPEN DEMAND when the post-create refresh reads `machine_unreachable` and
  //    consumes it on the box's next live route change (`lib/remote-machine-open-demand.js`). Either
  //    ordering therefore opens the link on the ONE create below — the waiter no longer re-demands, and
  //    asserts the create count stayed exactly 1.
  //
  //    HERE the route is ALREADY live when the create runs, so have nothing left to recover
  //    from: the refresh reads a CURRENT row, and that row is `reachable` because the hub's own manifest
  //    probe of the box over the uplink (above) put it there. That is the production ordering — the
  //    uplink is up, the hub has probed the member through it, and one ordinary create opens the
  //    control link. Nothing here re-demands, and no periodic opener is enabled.
  await waitForControlLink(hub, `the hub's control link into the box (${hubId})`, [HUB_TAG, hubId]);

  // 2. The box's own frame reaching the hub over it (a hub that never merges ONE frame from the box
  //    cannot merge the park either).
  await wait(`the hub merges the box's own frame-set entry (${boxId})`, async () => {
    const res = await hubMergedAsks();
    if (res.status !== 200) return false;
    return machineEntry(res.body, boxId) || false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 45000), intervalMs: 300, diagnose: true });
  // The outbox frames the ask to that control socket as soon as it exists; nothing below depends on
  // the exact moment, because `waitForAskOnHub` is the barrier.
});

after(async () => {
  // Unconditional and COMPLETE: every spawn this file made, stopped through its own fixture handle —
  // including the reconnect test's PRE-restart box, which `box` no longer names once it is replaced
  // (see `spawned`). Runs even when a test above threw, so no child, stdio pipe or timer is left
  // holding this file's event loop open.
  await stopSpawned();
  for (const ws of [...openSockets]) closeSocket(ws);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* teardown */ }
});

// ------------------------------------------------------------------------------------------------
// ONE ordinary create is enough: the hub opens its control link and the box's card arrives
// ------------------------------------------------------------------------------------------------

/**
 * The whole-rig proof.
 *
 * The `before` hook above does the ONE ordinary create (`demandSessionOnBox(boxId, SESSION_ID, …)`) and
 * then waits for the hub's control link. Nothing in this file re-issues a create (removed the
 * re-demand `waitForControlLink` used to carry — see its own comment), so `createCount` MUST still be 1
 * here: the periodic openers are provably off in this rig (the mesh's `desiredMembers` reads the EMPTY
 * `admittedPeerIds()` — only the BOX is assigned a population — and the ambient sweep fails closed to
 * zero dials), which leaves the post-create catalog refresh as the hub's only opener. With (a reach
 * route change is registry news) and (a bounded open demand re-runs the refresh) that ONE create
 * opens the link on either ordering; without them the `before` hook's wait would have timed out instead
 * of reaching this test at all.
 *
 * The park is the ordinary owner surface: a protected-path hook POST parked on the box, framed to the
 * hub over the control socket, and served as a pending card on the hub's own `/api/owner-asks`. It is
 * deliberately NOT settled here — owns the decide path; this test only proves the card exists
 * after exactly one create.
 */
test('with the periodic openers off, ONE ordinary create opens the hub’s control link and the box’s parked card appears in the hub’s /api/owner-asks', async () => {
  assert.equal(createCount, 1, `exactly one ordinary create was issued (got ${createCount}) — no re-demand`);

  const ask = await parkOnBox(SESSION_ID);
  assert.equal(ask.kind, 'approval', `the box parked an approval-shaped ask: ${JSON.stringify(ask).slice(0, 200)}`);
  const onHub = await waitForAskOnHub(ask.id);
  assert.equal(onHub.machine, boxId, 'the hub serves the box’s parked ask');
  assert.equal(onHub.derived, undefined, 'the ask is the box’s own, framed over the control link');

  // The one image of the write that matters: no create was issued to open the link or to keep it open.
  assert.equal(createCount, 1, `the card arrived without a second create (got ${createCount})`);
});

// ------------------------------------------------------------------------------------------------
// a decision over the uplink
// ------------------------------------------------------------------------------------------------

test('Allow on the hub reaches the box over its own uplink, resolves the park, and the token is never served', async () => {
  const ask = await parkOnBox(SESSION_ID);
  const onHub = await waitForAskOnHub(ask.id);
  assert.equal(onHub.machine, boxId, 'the hub serves the box’s ask');
  assert.notEqual(onHub.derived, true, 'the ask is the box’s own, not a derived one');

  // the capability the hub will hand the box is server-side only — never on the served surface.
  for (const [label, res] of [['merged', await hubMergedAsks()], ['local', await hubLocalAsks()]]) {
    assert.equal(res.status, 200, `hub ${label} inbox: ${res.status} ${res.text.slice(0, 200)}`);
    assert.equal(JSON.stringify(res.body).includes('decideToken'), false, `the hub’s ${label} payload carries no decideToken field`);
  }

  const decision = await expectUplinkDecide(
    { machine: boxId, id: ask.id, decision: 'allow' },
    'the hub’s Allow over the box’s own uplink',
  );
  assert.equal(decision.body && decision.body.ok, true, `the box answered ok: ${decision.text.slice(0, 200)}`);

  // The card clears on the hub and the park is gone from the box.
  await waitForAskGoneFromHub(ask.id);
  assert.equal(await boxApprovalState(ask.id), null, 'the box no longer serves the settled ask');

  // The parked hook POST is finally answered — with the owner’s own decision.
  const answer = await wait('the parked hook POST is answered',
    () => (seedResponse() ? seedResponse() : false),
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 200 });
  assert.equal(answer.status, 200, `the hook POST was answered: ${JSON.stringify(answer).slice(0, 300)}`);
  assert.match(answer.text, /allow/, `the hook’s final answer is the owner’s decision: ${answer.text.slice(0, 300)}`);
});

test('Deny on the hub resolves a fresh park the same way', async () => {
  const ask = await parkOnBox(SESSION_ID);
  await waitForAskOnHub(ask.id);

  await expectUplinkDecide({ machine: boxId, id: ask.id, decision: 'deny' }, 'the hub’s Deny over the box’s own uplink');
  await waitForAskGoneFromHub(ask.id);

  const answer = await wait('the denied hook POST is answered',
    () => (seedResponse() ? seedResponse() : false),
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 200 });
  assert.equal(answer.status, 200, `the hook POST was answered: ${JSON.stringify(answer).slice(0, 300)}`);
  assert.match(answer.text, /deny/, `the hook’s final answer is the owner’s denial: ${answer.text.slice(0, 300)}`);
});

// ------------------------------------------------------------------------------------------------
// negative + — the door is narrow, and single-use
// ------------------------------------------------------------------------------------------------

test('a DIRECT decide to the box (no owner markers, no ingress mark) is refused 403 and the park stays pending', async () => {
  const ask = await parkOnBox(SESSION_ID);
  await waitForAskOnHub(ask.id);

  // The same body the hub sends, presented by this process to the box itself, with NO owner markers:
  // `ownerAuthOf` refuses every caller but a real owner session, a device token and a pool peer with the
  // hub's own assertion (lib/program/owner-auth.js). So this arrival REACHES the door — and the door
  // refuses it too: a direct arrival carries no reach ingress mark, so `admit()` cannot match the token
  // entry's `linkInstanceId`. The uplink is not a second way in.
  //
  // WHY THIS CALLER HAS NO OWNER MARKERS AT ALL. A bare loopback caller presenting
  // `Sec-Fetch-Site: same-origin` + `Sec-Fetch-Mode: cors` USED to be admitted as the browser owner.
  // That fetch-metadata principal is REMOVED, so the header pair is no longer
  // proof anywhere — loopback or not. This case therefore exercises the honest refusal of a caller that
  // proves nothing; it does NOT claim a header-only bypass still exists.
  const direct = await request(`${box.url}/api/owner-asks/decide`, {
    method: 'POST',
    body: { machine: boxId, id: ask.id, decision: 'allow' },
  });
  assert.equal(direct.status, 403, `a direct decide is refused: ${direct.status} ${direct.text.slice(0, 200)}`);
  assert.equal(direct.body && direct.body.error, 'owner_required', `refused as owner_required: ${direct.text.slice(0, 200)}`);

  // …and a second pool-credential client dialling the box DIRECTLY, presenting the pool bearer (the
  // strongest credential a peer holds): still 403. The lift is scoped to the uplink ARRIVAL, never
  // to the bearer, and the token itself is unobtainable from either HTTP surface (test 1 asserts the
  // hub serves none; the unit tier replays REAL tokens against the door).
  const poolDirect = await request(`${box.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}` },
    body: { machine: boxId, id: ask.id, decision: 'allow' },
  });
  assert.equal(poolDirect.status, 403, `a direct pool-credential decide is refused: ${poolDirect.status} ${poolDirect.text.slice(0, 200)}`);

  // The park is untouched: still served by the box, still on the hub.
  const still = await boxApprovalState(ask.id);
  assert.ok(still, 'the park is still pending on the box after the refusals');
  // THIS park's own POST, not a shared cell: an earlier test's `ask` (answered ~46 s late) must not
  // read as this test's answer.
  assert.equal(seedResponse(), null, 'the parked hook POST was NOT answered by the refused decides');

  // Clean up over the one door that works.
  await expectUplinkDecide({ machine: boxId, id: ask.id, decision: 'allow' }, 'cleanup: the decide over the uplink');
  await waitForAskGoneFromHub(ask.id);
});

test('a second decide on an already-settled ask is 409, never a second answer', async () => {
  const ask = await parkOnBox(SESSION_ID);
  await waitForAskOnHub(ask.id);

  await expectUplinkDecide({ machine: boxId, id: ask.id, decision: 'allow' }, 'the first decide', hubOwnerHeadersB);
  await waitForAskGoneFromHub(ask.id);

  const second = await hubDecide({ machine: boxId, id: ask.id, decision: 'allow' }, hubOwnerHeadersB);
  assert.equal(second.status, 409, `the second decide is refused: ${second.status} ${second.text.slice(0, 200)}${boxDoorTail(ask.id)}`);
  assert.equal(second.body && second.body.error, 'already_decided', `refused as already_decided: ${second.text.slice(0, 200)}`);
  assert.equal(await boxApprovalState(ask.id), null, 'the settled ask is not back on the box');
});

// ------------------------------------------------------------------------------------------------
// The advisory peer-link header is NOT an auth input, on the REAL server
// ------------------------------------------------------------------------------------------------

/**
 * Integration, the real `server.js`: `ws.peerLink` comes from the request header
 * `x-ctm-peer-link` ("advisory, never an auth input", `peerLinkOf(req)`). Before this change the box wrote
 * one full owner-ask snapshot to such a socket from `server/parts/27-state-sync.js`'s `handleUpgrade`
 * callback — i.e. BEFORE `server/init/08.js` authenticated it and closed it 4001 — so any client could
 * declare the header and be handed ask titles, session labels and bounded command details (and, with
 * a `decideToken`). This opens exactly that socket against the real box and proves it receives
 * NOTHING and is closed.
 */
test('a raw WS declaring x-ctm-peer-link: control with no credential is never framed an owner ask', async () => {
  const WebSocket = require('ws');
  const frames = [];
  let closeCode = null;
  // Registered at OPEN time (`trackSocket`), so this raw client is terminated by `after()` even if an
  // assertion below throws — the pre-fix file only terminated it on the success path.
  const ws = trackSocket(new WebSocket(`ws://127.0.0.1:${box.port}`, { headers: { 'x-ctm-peer-link': 'control' } }));
  try {
    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { /* a non-JSON frame is still a leak — record it */ }
      frames.push(msg || { __unparsed: String(raw).slice(0, 120) });
    });
    ws.on('close', (code) => { closeCode = code; });
    ws.on('error', () => { /* an ECONNRESET on the way out is part of the refusal */ });

    // CAUSAL BARRIER (no short deadline, test-timing-lint): the box's connection handler sends its
    // own handshake `hello` on every socket, and the pre-fix snapshot was written SYNCHRONOUSLY before
    // that handler ran — so once `hello` (or a close) is observed, any leak would already be in `frames`.
    // Bounded well under the integration tier budget: a socket that never speaks is not this test's subject.
    await wait(
      'the raw control socket finishes its handshake (hello or close)',
      () => frames.some((m) => m && m.type === 'hello') || closeCode !== null,
      { timeoutMs: Math.min(HANG_GUARD_MS, 45000) },
    ).catch(() => { /* a box that never says hello is not this test's subject; the assertion below stands */ });

    // THE security property: whatever the socket's disposition, no owner-ask frame reached it.
    const leaked = frames.filter((m) => m && m.type === 'owner-asks');
    assert.deepEqual(leaked, [], `no owner-ask frame reached the unauthenticated client; got ${JSON.stringify(frames).slice(0, 400)}`);
    // Disposition, recorded for the report: `server/init/08.js` closes a NON-loopback unauthenticated
    // socket 4001 (line 423). This test process is loopback, so the box admits it as an anonymous local
    // principal and leaves it open — it still gets nothing, because `_isControlSocket` requires the
    // `peer-control` scope that only `server/init/08.js`'s peer path resolves. Either way: zero frames.
    assert.ok(closeCode === null || closeCode === 4001, `if it closed, it closed 4001 (got ${closeCode})`);
  } finally {
    closeSocket(ws);
  }
});

// ------------------------------------------------------------------------------------------------
// TWO peers at once: the hub over the uplink, D over its OWN direct dial
// ------------------------------------------------------------------------------------------------

/**
 * D is a SECOND instance with its own data dir, its own `machine-pool.json` (the box is a member, so
 * D dials the box with the POOL secret — `lib/remote-machine-create/parts/02-peer-credential.js`
 * `_isPoolMember`) and its OWN registry row naming the box's real address. It is the peer axis the hub
 * deliberately does not have: (`lib/program/owner-auth.js`) admits a `machine-pool` caller that
 * presents the hub's own assertion, and nothing else.
 *
 * The token the box mints for its uplink connection is captured in-process (see `CAPTURE_PRELOAD_SRC`)
 * because the whole point of it is that it is unobservable from outside — which is exactly what makes
 * the replay assertions below meaningful rather than decorative.
 */
test('two peers: a non-coordinator peer D’s forwarded Allow is refused 502 owner_refused_relay and leaves the box’s ask untouched, while the box’s uplink token is refused 403 on D’s axis and the coordinator hub resolves it', async () => {
  fs.mkdirSync(dDir, { recursive: true });
  writePoolFile(dDir);
  // D ALSO takes an owner click below (`viaDAllow`), so it boots with the owner-wire fixture too: its
  // click presents a real owner session on D. Two starts (the enrollment candidate + the bound login),
  // both the same subject. The boot keeps D's own capture preload as well (see `boot`).
  dOwnerFixture = createMicrosoftOwnerWireFixture({
    dataDir: dDir,
    subjects: new Array(2).fill('fx4-owner-wire-subject'),
  });
  d = await boot(dDir, D_TAG, captureEnv('d'), dOwnerFixture);
  await dOwnerFixture.waitForPreload();
  dId = await readInstanceId(d);
  dOwnerHeaders = await loginOwnerWire(d, dOwnerFixture, 'hub D');
  const pinD = await api(d, 'POST', '/api/machines', { url: box.url, displayName: 'fx4 box (direct dial)' });
  assert.equal(pinD.status, 200, `POST D /api/machines {url: box}: ${pinD.status} ${pinD.text.slice(0, 300)}`);
  assert.equal(pinD.body.machine.instanceId, boxId, 'D’s manifest probe settled on the box’s own id');

  // D opens its OWN control link into the box, by the production demand path, over the direct dial.
  const createdD = await demandSessionOnBox(boxId, SESSION_ID_D, 'fx4 uplink decide (peer D)', d);
  assert.equal(createdD.type, 'created', `D created a session on the box: ${JSON.stringify(createdD).slice(0, 300)}`);
  await waitForControlLink(d, `D's control link into the box (${dId})`, [D_TAG, dId]);

  const ask = await parkOnBox(SESSION_ID_D);
  // BOTH peers see the ask at the same time — the hub over the box's own uplink, D over its direct dial.
  await waitForAskOnHub(ask.id);
  const onD = await waitForAskOn(d, boxId, ask.id, `the ask ${ask.id} reaches D over D's own direct dial`);

  // D's socket is a `machine-pool` dial, never the box's uplink, so the box mints it NO token.
  assert.equal(JSON.stringify(onD).includes('decideToken'), false, 'D’s copy of the ask carries no decideToken field');
  assert.deepEqual(
    tokenFrames(capFile('d')),
    [],
    'D’s own decide-token store never handed out a token (its socket is not the box’s uplink connection)',
  );

  // The ONE token the box handed its uplink connection for this ask, and the connection it bound it to.
  const tokens = mintedTokens(capFile('box'), ask.id);
  assert.equal(tokens.length, 1, `the box handed exactly one token to its uplink for ${ask.id} (got ${tokens.length})`);
  assert.deepEqual(
    [...new Set(tokenFrames(capFile('box')).map((r) => r.source))],
    ['pool-uplink'],
    'every token the box handed out left on its OWN pool uplink, on no other connection',
  );
  const T_u = tokens[0];

  // ---- "U's token sent via D": D is asked to forward it, WITHOUT any owner marker → D's own owner
  //      gate refuses (403) and NOTHING is forwarded, so the park is untouched.
  const viaD = await request(`${d.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: { 'x-ctm-owner-decide-token': T_u },
    body: { machine: boxId, id: ask.id, decision: 'allow' },
  });
  assert.equal(viaD.status, 403, `the token sent to D without owner marks is refused: ${viaD.status} ${viaD.text.slice(0, 200)}`);
  assert.equal(viaD.body && viaD.body.error, 'owner_required', `refused as owner_required: ${viaD.text.slice(0, 200)}`);

  // ---- The same token presented to the BOX on D's own dial axis — the pool bearer plus the peer id
  //      D's `buildPeerControlHeaders` writes, the strongest credential a peer holds — is refused the
  //      same way: needs the hub's own assertion and the token is not an authority. The uplink
  //      door is not even consulted (a `machine-pool` arrival is not `_isPoolUplink`), which the
  //      in-process capture shows directly.
  const admitsBefore = readCapture(capFile('box')).filter((r) => r.ev === 'admit').length;
  const replayed = await request(`${box.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': dId, 'x-ctm-owner-decide-token': T_u },
    body: { machine: boxId, id: ask.id, decision: 'allow' },
  });
  assert.equal(replayed.status, 403, `the token replayed on D's axis is refused: ${replayed.status} ${replayed.text.slice(0, 200)}`);
  assert.equal(replayed.body && replayed.body.error, 'owner_required', `refused as owner_required: ${replayed.text.slice(0, 200)}`);
  assert.equal(
    readCapture(capFile('box')).filter((r) => r.ev === 'admit').length,
    admitsBefore,
    'the replayed token never reached the uplink door (a machine-pool arrival is not the box’s uplink)',
  );

  // The park is untouched by both refusals.
  assert.ok(await boxApprovalState(ask.id), 'the park is still pending on the box after the refusals');
  assert.equal(seedResponse(), null, 'the parked hook POST was NOT answered by the refused decides');

  // ---- D's Allow over: the browser at D IS the owner (a REAL owner session on D),
  //      and D mints its OWN assertion and forwards to the box — but D is NOT the box's pool
  //      coordinator (the box's assignment pins `coordinatorIds: [hubId]`), so `lib/program/owner-auth.js`
  //      branch (c) refuses the credential ON THE BOX's OWN DOOR (`auth.proven !== true ||
  //      !isOwnerMachine(provenId)`, `lib/peer-sign.js`), the box answers 403 `owner_required`, and D
  //      stamps the relay 502 `owner_refused_relay` (`lib/owner-asks-relay-stamp.js` `_stampForwarded`,
  //      RFC 9110 gateway semantics) — exactly the refusal its sibling
  //      `tests-integration/owner-asks-three-instance.test.js` asserts for a NON-coordinator hub.
  const viaDAllow = await request(`${d.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: dOwnerHeaders,
    body: { machine: boxId, id: ask.id, decision: 'allow' },
  });
  assert.equal(viaDAllow.status, 502, `D’s Allow over is refused by the box: ${viaDAllow.status} ${viaDAllow.text.slice(0, 400)}`);
  assert.equal(viaDAllow.body && viaDAllow.body.ok, false);
  assert.equal(viaDAllow.body && viaDAllow.body.error, 'owner_refused_relay');
  assert.equal(viaDAllow.body && viaDAllow.body.machine, boxId, 'the body names the box that refused');
  assert.equal(viaDAllow.body && viaDAllow.body.answeredBy, boxId, 'the BOX answered — the credential it refused is its own');
  assert.equal(viaDAllow.body && viaDAllow.body.relayedBy, dId, 'peer D relayed it');
  assert.equal(viaDAllow.body && viaDAllow.body.upstream && viaDAllow.body.upstream.status, 403, `the box’s own status is kept: ${JSON.stringify(viaDAllow.body && viaDAllow.body.upstream)}`);
  assert.equal(viaDAllow.body && viaDAllow.body.upstream && viaDAllow.body.upstream.error, 'owner_required', 'the box’s owner gate is what refused');
  // The refused relay left the box's ask UNTOUCHED — a refusal changes nothing.
  assert.ok(await boxApprovalState(ask.id), 'the park is still pending on the box after D’s refused relay');
  assert.equal(seedResponse(), null, 'the parked hook POST was NOT answered by the refused relay');

  // ---- The owner's click on the COORDINATOR hub (session A), carrying a REAL owner session on the hub
  //      itself → `ownerAuthOf` branch (a) — resolves the park over the box's own uplink. Decision C
  //      admits only the box's coordinator's forward, so the hub is the one peer whose click lands.
  const viaHubAllow = await expectUplinkDecide({ machine: boxId, id: ask.id, decision: 'allow' },
    'two peers: the coordinator hub’s Allow over the box’s own uplink', hubOwnerHeadersA);
  assert.equal(viaHubAllow.body && viaHubAllow.body.ok, true, `the box answered ok: ${viaHubAllow.text.slice(0, 200)}`);
  await waitForAskGoneFromHub(ask.id);
  assert.equal(await boxApprovalState(ask.id), null, 'the box no longer serves the settled ask');

  const answer = await wait('the parked hook POST is answered',
    () => (seedResponse() ? seedResponse() : false),
    { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 200 });
  assert.equal(answer.status, 200, `the hook POST was answered: ${JSON.stringify(answer).slice(0, 300)}`);
  assert.match(answer.text, /allow/, `the hook’s final answer is the owner’s decision: ${answer.text.slice(0, 300)}`);

  // The arrival is NOT a token arrival: no admit the box recorded for this ask came from a
  // non-uplink caller. (D's relay never reached the door at all — its refusal left the admission count
  // unchanged above — so the hub's own uplink is the only arrival.)
  assert.deepEqual(
    doorAdmits(capFile('box'), ask.id).filter((r) => r.source !== 'pool-uplink'),
    [],
    'no arrive-through decide reached the uplink door',
  );
  // D's OWN merged view drops it too — read MERGED, not `scope=local`: D's local set is D's own asks,
  // so a `local` read would filter on the box's id and pass trivially.
  await waitForAskGone(d, boxId, ask.id, 'D drops the settled ask as well');
});

// ------------------------------------------------------------------------------------------------
// a reconnect re-mints: the old token is refused, the new frame's is admitted
// ------------------------------------------------------------------------------------------------

/**
 * The token is bound to (ask, uplink connection) and dies with both (`lib/owner-ask-decide-tokens.js`
 * `dropLink`/`retain`). Restarting the box on the SAME data dir is the honest way to exercise
 * that: every in-memory capability goes with the process, the assignment re-dials from disk, and the
 * next park is framed over a NEW connection with a NEW token.
 *
 * IT MUST COME BACK ON THE SAME PORT. The host identity the hub files and verifies is PORT-ANCHORED
 * (`lib/instance-identity-access.js`: the minted id carries the bind port, and a DIFFERENT port on the
 * SAME data dir is read as a clone and re-minted as `<id>-<6hex>`). That matters here because the
 * box's uplink announce is a SIGNED pool call (`lib/pool-uplink.js` `_announce` → `lib/peer-sign.js`)
 * whose keyid the hub resolves through its OWN registry (`lib/peer-identity.js` `_rosterKeyFor`): with
 * no roster row for the re-minted id, `lib/auth-context.js`'s pool branch proves no peer,
 * `lib/api/reach.js` `handleLinksCreate` answers `403 reach_link_peer_required`, and the pool row is
 * never filed — the reconnect never happens at all. A restart on a NEW port re-mints the id; a restart
 * on the SAME port keeps it. A service restart rebinds the port it held, which is what the sibling rig
 * does too
 * (`tests-integration/owner-asks-three-instance.test.js`: "restart on the SAME data dir … and
 * the SAME leased port", then asserts the identity is KEPT). The reconnect re-mints the CAPABILITY —
 * the token and the uplink connection — never the machine's identity.
 */
test('reconnect: after the box restarts on the same data dir the OLD token is refused 403 and the NEW frame’s token is the one admitted', async (t) => {
  // Pre-restart park: capture the capability, then ABANDON it — the restart is the subject.
  const ask1 = await parkOnBox(SESSION_ID);
  await waitForAskOnHub(ask1.id);
  const tok1 = mintedTokens(capFile('box'), ask1.id);
  const link1 = mintedLinks(capFile('box'), ask1.id);
  assert.equal(tok1.length, 1, `the box handed one token to its uplink for the pre-restart park (got ${tok1.length})`);
  assert.equal(link1.length, 1, `…bound to one uplink connection: ${JSON.stringify(link1)}`);

  // Restart the box — SAME data dir, SAME pool file, SAME port (see this case's note: the identity is
  // port-anchored, and the hub can only verify a signature for an id its roster holds a key for).
  const stopped = box;
  const boxPort = stopped.port;
  await stopped.stop();
  box = await boot(boxDir, BOX_TAG, captureEnv('box-r'), null, boxPort);
  const restartedId = await readInstanceId(box);
  assert.ok(restartedId, `the restarted box has an identity (${restartedId})`);
  t.diagnostic(`pinned=${boxId} restarted=${restartedId} same=${restartedId === boxId}`);
  assert.equal(restartedId, boxId, 'a restart that rebinds the port it held keeps the box’s identity');

  // It re-dials the hub by itself: the assignment is loaded from the data dir. `diagnose` so a failure
  // names the two-box uplink report instead of a bare timeout.
  const link = await wait('the hub holds a LIVE pool link for the RESTARTED box', async () => {
    const res = await api(hub, 'GET', '/api/reach/links');
    if (res.status !== 200) return false;
    const row = ((res.body && res.body.links) || []).find((x) => x && x.grantorInstanceId === restartedId);
    return row && row.live ? row : false;
  }, { timeoutMs: WIRE_MS, intervalMs: 500, diagnose: true });
  assert.equal(link.kind, 'pool', 'the restarted box dials the same POOL uplink');

  // A NEW park, framed over the NEW uplink connection.
  const created = await demandSessionOnBox(restartedId, SESSION_ID_R, 'fx4 uplink decide (after restart)');
  assert.equal(created.type, 'created', `the hub created a session on the restarted box: ${JSON.stringify(created).slice(0, 300)}`);
  await waitForControlLink(hub, `the hub's control link into the restarted box (${hubId})`, [HUB_TAG, hubId]);
  const ask2 = await parkOnBox(SESSION_ID_R, restartedId);
  await waitForAskOn(hub, restartedId, ask2.id, `the ask ${ask2.id} reaches the hub after the restart`);

  const tok2 = mintedTokens(capFile('box-r'), ask2.id);
  const link2 = mintedLinks(capFile('box-r'), ask2.id);
  assert.equal(tok2.length, 1, `the restarted box handed one token to its NEW uplink for the new park (got ${tok2.length})`);
  assert.notEqual(tok2[0], tok1[0], 'the new frame carries a FRESH token — a reconnect re-mints');
  assert.notEqual(link2[0], link1[0], 'the new token is bound to a DIFFERENT uplink connection');

  // "The old token gives 403 and the park stays pending": the abandoned capability is worth nothing on
  // the one other axis the restarted box serves — and the uplink door never even sees it.
  const admitsBefore = readCapture(capFile('box-r')).filter((r) => r.ev === 'admit').length;
  const stale = await request(`${box.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${POOL_TOKEN}`, 'X-CTM-Sync-Peer': D_TAG, 'x-ctm-owner-decide-token': tok1[0] },
    body: { machine: restartedId, id: ask2.id, decision: 'allow' },
  });
  assert.equal(stale.status, 403, `the pre-restart token is refused: ${stale.status} ${stale.text.slice(0, 200)}`);
  assert.equal(stale.body && stale.body.error, 'owner_required', `refused as owner_required: ${stale.text.slice(0, 200)}`);
  assert.equal(
    readCapture(capFile('box-r')).filter((r) => r.ev === 'admit').length,
    admitsBefore,
    'the stale token never reached the uplink door',
  );
  assert.ok(await boxApprovalState(ask2.id, restartedId), 'the park stays pending after the stale-token refusal');
  assert.equal(seedResponse(), null, 'the parked hook POST was NOT answered by the stale token');

  // …while the NEW frame's token is exactly what the box admits, over the new connection.
  const ok = await expectUplinkDecide({ machine: restartedId, id: ask2.id, decision: 'allow' },
    'the decide over the NEW uplink connection', hubOwnerHeadersB);
  assert.equal(ok.body && ok.body.ok, true, `the box answered ok: ${ok.text.slice(0, 200)}`);
  const admits = doorAdmits(capFile('box-r'), ask2.id);
  assert.equal(admits.length, 1, `exactly one arrival reached the uplink door (got ${admits.length})`);
  assert.equal(admits[0].presented, tok2[0], 'the token the door admitted is the one the NEW frame carried');
  assert.equal(admits[0].source, 'pool-uplink', `the admitted arrival is the box’s own uplink (${admits[0].source})`);
  assert.equal(admits[0].ok, true, 'and it was admitted');
  await waitForAskGone(hub, restartedId, ask2.id, `the ask ${ask2.id} leaves the hub after the reconnect decide`);
});
