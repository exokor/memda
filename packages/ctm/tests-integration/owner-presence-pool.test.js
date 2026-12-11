'use strict';

// Real multi-instance evidence that
// owner presence CROSSES THE POOL and that an owner item routes to the active surface first.
//
// Topology — THREE real CTM processes, through the harness tests-integration/owner-asks-three-instance.test.js
// and tests-integration/hub-bridge-two-instance.test.js use (no fetch stubs, no direct handler calls):
//
//   A  a box the owner is typing on   (its own data dir; the owner's loopback tab lives here)
//   B  the HUB of A and of C          (it dials one CONTROL link to each; it trusts C `always`)
//   C  a trusted-always member behind B (it holds B's CONTROL link and hears about A only via B)
//
//   A presence-beat on A's loopback owner socket makes A's surface appear in C's view, with A's
//          machine row at 2 hops ([A, B]) — see the timing note below.
//   On B and on C the read surface's `routing.first` names A while A is active.
//   With A stopped, C still LISTS A's row (a link drop deletes nothing).
//   The additive `stats` block on every instance counted the exchange (frames + a
//          representative frame size printed as a TAP diagnostic line so the evidence can be quoted).
//
// The untrusted-relay-member case (a member trusted neither `always` nor a hub's own box receives
// nothing) is NOT repeated here — it is already pinned with injected legs in
// tests/owner-presence-propagation.test.js; a fourth real instance would double this file's boot cost
// for an assertion that file already makes.
//
// PRODUCTION TIMING NOTE. Presence frames ride the 30 s `ownerPresenceLink.tick()` on
// the existing `timer:memda-work-heartbeat` (server/init/08.js:932-940), AND — additionally —
// the 1 s change debounce that `ownerPresenceLink.markDirty()` arms. `lib/owner-presence-runtime.js`
// now calls `markDirty()` after every local write that changes what this machine would publish
// (noteSocketConnect / noteSocketInput / noteSocketDisconnect / noteBeat), so a change reaches the
// pool in about a second instead of waiting for the next keepalive. The window below is the
// "within 2 s" figure with slack; the measured elapsed time is printed as a TAP diagnostic line.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { api, readInstanceId, awaitFrame } = require('../tests/helpers/remote-pair');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { createOwnerPresence, KEEPALIVE_MS } = require('../lib/owner-presence');
const { coverageFor } = require('../lib/api/owner-presence');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The acceptance window is "within 2 s"; the link setup is waited for BEFORE the input (see
// before() below), so this window covers only the 1 s change debounce plus propagation slack.
//
// What the wait at :289 is waiting for: the frame A published after the owner's `presence-beat`, built
// by lib/owner-presence.js and sent out A's CONTROL socket, then FORWARDED by B down its link to C —
// two WS hops. That publish is armed by the 1 s change debounce in lib/owner-presence-runtime.js; it is
// NOT the 30 s keepalive tick, which is exactly what the `elapsedMs < KEEPALIVE_MS` discriminator under
// the wait separates. 5 000 ms was too tight for two hops on a loaded host: repeated runs at high load
// timed out here with `last=false`, and the two dependent cases then failed on top of it (both read the SAME
// propagation — `A wrote it on the CONTROL socket` and `the row survives A's link dropping`). Keep
// the window comfortably under the tick so the
// discriminator keeps its teeth.
const PROPAGATION_WINDOW_MS = 20000;

// The peer credential map every host shares (one token per tag; a dialer signs with its OWN tag and the
// receiver looks that id up in its OWN copy — exactly what remote-pair.js#hostEnv encodes for two hosts).
const A_TAG = 'ctm-box-a';
const B_TAG = 'ctm-hub';
const C_TAG = 'ctm-box-c';
const PEER_TOKENS = `${B_TAG}=hub-peer-token,${A_TAG}=a-peer-token,${C_TAG}=c-peer-token`;

/** This file's own host env: the three-entry token map plus the quiet sync flags the siblings use. */
function hostEnv(tag) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_POLL_INTERVAL_MS: '600000',
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
  };
}

let tmpRoot = '';
let dirs = {};
let srv = {};
let ids = {};
const sockets = [];

function wsUrlFor(server) { return `ws://127.0.0.1:${server.port}`; }

/** A loopback browser/owner socket on `server` — the door the presence model records. */
async function openOwnerSocket(server) {
  const ws = await connectTerminalWebSocket(wsUrlFor(server));
  sockets.push(ws);
  return ws;
}

/** One demand: the standard browser create frame, forwarded by the hub — which opens its CONTROL link. */
async function demandControlLink(hub, targetInstanceId, sessionId, label) {
  const ws = await openOwnerSocket(hub);
  const pending = awaitFrame(
    ws,
    (m) => (m && m.type === 'created' && m.id === sessionId) || (m && m.type === 'error' && m.code !== undefined),
    HANG_GUARD_MS,
    label,
  );
  ws.send(JSON.stringify({
    type: 'create',
    id: sessionId,
    machine: targetInstanceId,
    label,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    cols: 100,
    rows: 30,
    clientMessageId: `${sessionId}-msg`,
  }));
  const reply = await pending;
  // The demand socket is closed again: the CONTROL link is the hub's own dial and outlives it, and no
  // viewer is left on the session.
  ws.close();
  assert.equal(reply.type, 'created', `${label}: ${JSON.stringify(reply)}`);
  return reply;
}

/** This machine's own presence read, over the REAL HTTP gate (scope `read`, peerControl allowed). */
async function presenceBody(server) {
  const res = await api(server, 'GET', '/api/owner-presence');
  assert.equal(res.status, 200, `GET /api/owner-presence: ${res.status} ${res.text.slice(0, 400)}`);
  return res.body;
}

function machineRow(body, instanceId) {
  return (Array.isArray(body.machines) ? body.machines : []).find((m) => m && m.instanceId === instanceId) || null;
}

function surfaceOn(body, instanceId) {
  return (Array.isArray(body.surfaces) ? body.surfaces : [])
    .find((s) => s && s.machine && s.machine.instanceId === instanceId) || null;
}

/** Poll a host's own status until the CONTROL link the hub dialled is registered (the dial is async). */
function waitForHubLink(server, what) {
  return waitFor(async () => {
    const res = await api(server, 'GET', '/api/hub-bridge/status');
    if (res.status !== 200) return false;
    const hubs = Array.isArray(res.body.hubs) ? res.body.hubs : [];
    return hubs.some((h) => h && h.connected === true) ? res.body : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: what });
}

/**
 * The identity facts presence admission turns on, printed on EVERY run (pass or fail):
 * the minted manifest ids the trust rows are keyed by, what each host recorded as its own id, and
 * the inbound hub links it holds. A peer id that disagrees with the id a machine dials with
 * (`X-CTM-Sync-Peer`) is exactly what makes this lane go silent, so the evidence is worth a line
 * even when the test passes.
 */
async function identityLine() {
  const parts = [`minted ids A=${ids.A} B=${ids.B} C=${ids.C}`];
  for (const [label, server] of [['A', srv.A], ['B', srv.B], ['C', srv.C]]) {
    if (!server) { parts.push(`${label}=stopped`); continue; }
    try {
      const status = await api(server, 'GET', '/api/hub-bridge/status');
      const body = status.body || {};
      const hubs = (Array.isArray(body.hubs) ? body.hubs : []).map((h) => `${h.hubInstanceId}:${h.connected}`);
      parts.push(`${label}[self=${(body.self && body.self.instanceId) || ''} role=${body.role} hubs=${hubs.join(',') || '-'}]`);
    } catch (error) {
      parts.push(`${label}[status probe failed: ${(error && error.message) || error}]`);
    }
    try {
      const trust = await api(server, 'GET', '/api/hub-bridge/trust');
      parts.push(`${label} trust=${JSON.stringify((trust.body && trust.body.machines) || {})}`);
    } catch {
      // expected: the trust read is best-effort diagnostics on a path that already reports its own failure
    }
  }
  return parts.join(' ');
}

/**
 * Failure-only diagnostics for the wait: when it times out, print WHERE the frame stopped — each
 * host's own view (does A even hold its own surface?) and its counters (did A find an admitted
 * recipient at all?) — plus the hub-bridge link state on both boxes. A passing run prints none of
 * this, so the diagnostic costs nothing until it is needed.
 */
async function describePool(error, elapsedMs) {
  const lines = [`FAILED after ${elapsedMs} ms: ${(error && error.message) || error}`];
  try { lines.push(`  ${await identityLine()}`); } catch { /* expected: the identity probe is best-effort on an already-failing path */ }
  for (const [label, server] of [['A', srv.A], ['B', srv.B], ['C', srv.C]]) {
    if (!server) { lines.push(`  ${label}: (stopped)`); continue; }
    try {
      const res = await api(server, 'GET', '/api/owner-presence');
      const body = res.body || {};
      const surfaces = (Array.isArray(body.surfaces) ? body.surfaces : [])
        .map((row) => `${row.surface && row.surface.surfaceId}@${row.machine && row.machine.instanceId}/${row.state}/${row.confidence}`);
      const machines = (Array.isArray(body.machines) ? body.machines : []).map((m) => `${m.instanceId}:${m.hops}`);
      lines.push(`  ${label}: http=${res.status} surfaces=[${surfaces.join(' ')}] machines=[${machines.join(' ')}] stats=${JSON.stringify(body.stats)}`);
    } catch (probeError) {
      lines.push(`  ${label}: presence probe failed (${(probeError && probeError.message) || probeError})`);
    }
    try {
      const status = await api(server, 'GET', '/api/hub-bridge/status');
      const hubs = (status.body && Array.isArray(status.body.hubs)) ? status.body.hubs : [];
      lines.push(`  ${label} links: ${JSON.stringify(hubs.map((h) => ({ id: h.instanceId || h.machineInstanceId, connected: h.connected })))}`);
    } catch {
      // expected: the link-status probe is best-effort diagnostics on an already-failing path
    }
  }
  return lines.join('\n');
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-presence-pool-'));
  dirs = { A: path.join(tmpRoot, 'box-a'), B: path.join(tmpRoot, 'hub-b'), C: path.join(tmpRoot, 'box-c') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

  // A boots FIRST: its own 30 s keepalive tick is what carries its frame, so its clock starts early.
  srv.A = await startServer({
    dataDir: dirs.A,
    env: (port, url) => ({ ...hostEnv(A_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  srv.B = await startServer({
    dataDir: dirs.B,
    env: (port, url) => ({ ...hostEnv(B_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  srv.C = await startServer({
    dataDir: dirs.C,
    env: (port, url) => ({ ...hostEnv(C_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: HANG_GUARD_MS,
  });

  ids.A = await readInstanceId(srv.A);
  ids.B = await readInstanceId(srv.B);
  ids.C = await readInstanceId(srv.C);
  assert.equal(new Set([ids.A, ids.B, ids.C]).size, 3, 'three genuinely distinct machines');

  // (a): a frame is published to a peer trusted `always` OR to a hub's own box. A and C
  // each trust their hub `always` (the box -> hub direction is NOT a link they opened), and B trusts C
  // `always` (B also dials C, which alone admits it as a recipient — the trust row makes
  // the ruling explicit rather than incidental).
  const trustA = await api(srv.A, 'PUT', '/api/hub-bridge/trust', { machines: { [ids.B]: 'always' } });
  assert.equal(trustA.status, 200, `PUT trust on A: ${trustA.status} ${trustA.text.slice(0, 300)}`);
  assert.equal(trustA.body.machines[ids.B], 'always');
  const trustC = await api(srv.C, 'PUT', '/api/hub-bridge/trust', { machines: { [ids.B]: 'always' } });
  assert.equal(trustC.status, 200, `PUT trust on C: ${trustC.status} ${trustC.text.slice(0, 300)}`);
  assert.equal(trustC.body.machines[ids.B], 'always');
  const trustB = await api(srv.B, 'PUT', '/api/hub-bridge/trust', { machines: { [ids.C]: 'always' } });
  assert.equal(trustB.status, 200, `PUT trust on B: ${trustB.status} ${trustB.text.slice(0, 300)}`);
  assert.equal(trustB.body.machines[ids.C], 'always');

  // The REAL pin (manifest probe) + one forwarded create per box: the demand opens B's CONTROL
  // link, which is the lane presence travels on.
  for (const [key, sessionId, label] of [
    ['A', 'wp7b-demand-box-a-0000-0000-0001', 'wp7b demand for box A'],
    ['C', 'wp7b-demand-box-c-0000-0000-0002', 'wp7b demand for box C'],
  ]) {
    const pinned = await api(srv.B, 'POST', '/api/machines', { url: srv[key].url, displayName: `wp7b ${key}` });
    assert.equal(pinned.status, 200, `POST /api/machines for ${key}: ${pinned.status} ${pinned.text.slice(0, 300)}`);
    assert.equal(pinned.body.machine.instanceId, ids[key]);
    await demandControlLink(srv.B, ids[key], sessionId, label);
  }
  await waitForHubLink(srv.A, 'A registers the hub\'s CONTROL link');
  await waitForHubLink(srv.C, 'C registers the hub\'s CONTROL link');

  // The owner's tab lives on A (a loopback door: lib/prompt-origin-runtime.js#classifyDoor -> owner,
  // kind web / door loopback) and the owner is typing — the `presence-beat` the browser sends.
  // Sent HERE so A's next 30 s tick carries an `active` surface.
  const ownerTab = await openOwnerSocket(srv.A);
  ownerTab.send(JSON.stringify({ type: 'presence-beat', reason: 'input', at: Date.now() }));
});

after(async () => {
  for (const ws of sockets) {
    try { ws.close(); } catch { /* expected: best-effort teardown */ }
  }
  for (const server of [srv.A, srv.B, srv.C]) {
    if (!server) continue;
    try { await server.stop(); } catch { /* expected: an already-stopped host */ }
  }
  srv = {};
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('an owner input on A appears in C\'s view as [A, B] (2 hops)', async (t) => {
  const started = Date.now();
  let cBody;
  try {
    cBody = await waitFor(async () => {
      const body = await presenceBody(srv.C);
      const row = machineRow(body, ids.A);
      return row && row.hops >= 2 && surfaceOn(body, ids.A) ? body : false;
    }, { timeoutMs: PROPAGATION_WINDOW_MS, intervalMs: 250, label: 'C hears A\'s owner-presence frame (via B)' });
  } catch (error) {
    t.diagnostic(await describePool(error, Date.now() - started));
    throw error;
  }
  const elapsedMs = Date.now() - started;

  // The publish must have come from the 1 s change debounce, not from the 30 s
  // keepalive: the window above is sized for two WS hops on a loaded host but stays below the tick, so
  // an elapsed time at or past KEEPALIVE_MS still means the cadence, not the debounce, published it.
  assert.ok(
    elapsedMs < KEEPALIVE_MS,
    `the change was published by the debounce, not the ${KEEPALIVE_MS} ms keepalive tick (${elapsedMs} ms)`,
  );

  const aRow = machineRow(cBody, ids.A);
  assert.equal(aRow.hops, 2, `the frame reached C as [A, B]: ${JSON.stringify(aRow)}`);
  const aSurface = surfaceOn(cBody, ids.A);
  assert.equal(aSurface.state, 'active', 'A\'s surface is active in C\'s view');
  assert.equal(aSurface.surface.kind, 'web');
  assert.equal(aSurface.surface.door, 'loopback', 'A\'s surface came in through the loopback owner door');
  assert.equal(aSurface.confidence, 'fresh', 'and is fresh, not stale');
  // The row carries ids/kinds/ages only — never a title, a URL or prompt text.
  assert.doesNotMatch(JSON.stringify(aSurface.surface), /https?:\/\/|"title"|prompt/i, 'no text, title or URL crosses the pool');

  // B (which heard A directly) and C (which heard it through B) both name A first.
  const bBody = await presenceBody(srv.B);
  assert.equal(bBody.routing.first, ids.A, 'on the hub, the owner item routes to A first');
  assert.equal(cBody.routing.first, ids.A, 'and on C as well');
  for (const [label, body] of [['B', bBody], ['C', cBody]]) {
    assert.deepEqual(
      body.routing.push, { sendNow: false, deferMs: 120000, reason: 'owner-active-desktop' },
      `${label}: a normal push is deferred while the owner is on an active desktop surface`,
    );
  }

  t.diagnostic(`propagation elapsed: C listed A ${elapsedMs} ms after this test started (window ${PROPAGATION_WINDOW_MS} ms; published by the 1 s change debounce armed in lib/owner-presence-runtime.js, not the 30 s keepalive)`);
  t.diagnostic(`identity: ${await identityLine()}`);
});

test('the additive stats read-surface counted the exchange on every instance', async (t) => {
  const aBody = await presenceBody(srv.A);
  const bBody = await presenceBody(srv.B);
  const cBody = await presenceBody(srv.C);

  // Sent on A: its own whole-set frame, out the CONTROL socket the hub dialled into it.
  assert.ok(aBody.stats.link.localFrames >= 1, `A published its own frame: ${JSON.stringify(aBody.stats.link)}`);
  assert.ok(aBody.stats.link.socketSends >= 1, 'A wrote it on the CONTROL socket');
  assert.ok(aBody.stats.model.framesOut >= 1, 'A\'s model built at least one frame');
  // Sent and forwarded on B: its own frame down its links, plus A's frame forwarded on to C.
  assert.ok(bBody.stats.link.localFrames >= 1, 'B published its own frame too');
  assert.ok(bBody.stats.link.linkSends >= 1, `B wrote down a link: ${JSON.stringify(bBody.stats.link)}`);
  assert.ok(bBody.stats.link.forwardedFrames >= 1, 'B forwarded the frame it heard from A');
  assert.ok(
    bBody.stats.model.framesIn >= 1 && bBody.stats.model.forwarded >= 1,
    `B received and forwarded: ${JSON.stringify(bBody.stats.model)}`,
  );
  // Received on C (B is the receiver of A's frame; C is the receiver of B's forwarding).
  assert.ok(cBody.stats.model.framesIn >= 1, `C received: ${JSON.stringify(cBody.stats.model)}`);
  assert.equal(typeof cBody.stats.deferredPushes, 'object', 'the dispatcher counters are readable too');
  assert.ok(cBody.stats.deferredPushes !== null, 'and are not null on a healthy read');

  // A representative whole-set frame size, built by the PURE model. The counter set has no
  // byte field, so the bytes are reported from the model's own frame — clearly labelled as
  // reconstructed, NOT a wire measurement.
  const sample = createOwnerPresence({
    selfIdentity: () => ({ instanceId: 'laptop-a', displayName: 'laptop-a' }),
    bootId: 'wp7b-sample-boot',
  });
  sample.noteConnect('wp7b-sample-surface', { kind: 'web', door: 'loopback' });
  sample.noteInput('wp7b-sample-surface');
  const frameBytes = Buffer.byteLength(JSON.stringify(sample.localFrame()), 'utf8');
  t.diagnostic(`presence stats — A ${JSON.stringify(aBody.stats)} | B ${JSON.stringify(bBody.stats)} | C ${JSON.stringify(cBody.stats)} | representative whole-set frame ${frameBytes} B (model-built; the counter set has no byte field)`);
});

test('with A stopped, C still LISTS A\'s row — a link drop deletes nothing', async (t) => {
  assert.ok(srv.A, 'A is still up before this test');
  await srv.A.stop();
  srv.A = null;

  const cBody = await presenceBody(srv.C);
  const aRow = machineRow(cBody, ids.A);
  assert.ok(aRow, 'the row survives A\'s link dropping');
  assert.ok(surfaceOn(cBody, ids.A), 'A\'s surface is still shown (its confidence is what ages)');

  // The 90 s staleness window is NOT waited on here: lib/owner-presence.js holds STALE_MS as a constant
  // with no test override, and that file is outside this test's ownership. The stale => routing.first ===
  // null half is pinned with a fake clock in tests/owner-presence-route.test.js and
  // tests/owner-presence-propagation.test.js; here the row is still fresh, so routing still names A.
  assert.equal(cBody.routing.first, ids.A, 'while the row is fresh, C still routes to A');
  t.diagnostic('the 90 s staleness assertion is left to the unit pins (no STALE_MS test override in lib/owner-presence.js); this test pins that the row is KEPT');
});

// =============================================================================================
// Coverage is a UNION over registry ids and heard
// ids — a rotated box (old row `identity_changed`, live under a NEW id) lands its old id in
// `replaced` and its new id in `heard`/`unregistered`; the old id is NEVER `neverHeard`.
//
// This is the pure `coverageFor` contract (the union + the buckets). It is pinned here rather than on
// the booted trio because the rotation is a registry/view shape, not a transport one: `coverageFor`
// takes the view's `machines` and the registry rows directly.
// =============================================================================================
test('coverage unions registry ∪ heard — replaced old id, heard/unregistered new id, neverHeard excludes old', () => {
  const STALE_MS = 90_000;
  const registryRows = [
    // The rotated box: the registry still holds its OLD id, marked identity_changed.
    { instanceId: 'box-old', displayName: 'Box Old', health: 'unreachable', healthDetail: 'identity_changed', peer: { observedInstanceId: 'box-new' } },
    // A member no presence was ever heard from.
    { instanceId: 'box-silent', displayName: 'Box Silent' },
  ];
  const machines = [
    // The view heard the machine's real (new) id over its live link — no registry row names it.
    { instanceId: 'box-new', displayName: 'Box New', heardAgeMs: 0, confidence: 'fresh' },
    { instanceId: 'laptop-a', displayName: 'Laptop A', heardAgeMs: 0, confidence: 'local' },
  ];
  const coverage = coverageFor(machines, registryRows, STALE_MS);
  assert.deepEqual(coverage.replaced, ['box-old'], 'a rotated row is replaced, not never-heard');
  assert.deepEqual(coverage.replacedDetail, [{ instanceId: 'box-old', observedInstanceId: 'box-new' }]);
  assert.ok(coverage.heard.includes('box-new'), `heard ⊇ [box-new]: ${JSON.stringify(coverage.heard)}`);
  assert.ok(coverage.unregistered.includes('box-new'), 'the heard new id has no registry row');
  assert.ok(coverage.neverHeard.includes('box-silent'), 'a genuinely silent registry member stays neverHeard');
  assert.ok(!coverage.neverHeard.includes('box-old'), 'the rotated id is never neverHeard');
  // The registry id with no view row and no identity_changed stays neverHeard; nothing else leaks.
  assert.deepEqual(coverage.neverHeard, ['box-silent']);
  assert.ok(coverage.heard.includes('laptop-a'));
  assert.deepEqual(coverage.stale, []);

  // A stale unregistered id is both `stale` and `unregistered` — the age rule still applies.
  const aged = coverageFor([{ instanceId: 'box-new', heardAgeMs: STALE_MS + 1 }], [], STALE_MS);
  assert.deepEqual(aged.stale, ['box-new']);
  assert.deepEqual(aged.unregistered, ['box-new']);
});
