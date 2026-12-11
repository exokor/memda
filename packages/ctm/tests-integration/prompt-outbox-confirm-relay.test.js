'use strict';
// @test-inputs: ../public/js/prompt-outbox-confirm.js ../public/js/prompt-outbox.js ../lib/phone-owner-route.js

// The confirm loop over TWO REAL CTM
// INSTANCES: it reads the OWNING machine's durable submission row.
//
// Topology (the one tests-integration/remote-relayed-prompt-status.test.js uses, reused through
// tests/helpers/remote-pair.js — no new fixture is invented here):
//   hub (A)   the BROWSER-SIDE CTM. It holds a MIRROR session of a box-owned session. This is the
//             machine the browser talks to: the confirm module's `fetchJson` GETs
//             `/api/remote/submissions?session_id=<box id>` on the HUB, whose real route forwards it
//             to the box that owns the session (lib/phone-owner-route.js routeSubmissionsRead).
//   box (B)   owns the PTY, the session row and the submission lifecycle. Its row carries
//             `message_id === clientMessageId` (the raw id) and reaches `accepted_by_terminal`
//             (the final PTY status) because `/bin/cat` echoes the typed text.
//
// The module under test is driven for REAL: the committed public/js/prompt-outbox-confirm.js with an
// in-memory outbox (the real public/js/prompt-outbox.js on a Map-backed store). It is never edited
// here, and no fetch is stubbed for the confirm leg — the GET travels the hub's HTTP gate and the
// real relay to the box.
//
// Measured facts this test is built on: one delivered `/bin/cat` send echoes the text TWICE
// on the box's screen (the tty line-discipline echo plus cat's own write), and a same-id repeat is
// NOT typed again (count stays 2). The assertions therefore cover the box screen carrying the prompt
// exactly 2 occurrences (== exactly one delivered send).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const PromptOutbox = require('../public/js/prompt-outbox');
const Confirm = require('../public/js/prompt-outbox-confirm');
const {
  HUB_TAG,
  BOX_TAG,
  PEER_TOKENS,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  openHubSocket,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The second box needs its OWN tag: the fixture's identity is the instance tag when CTM_INSTANCE_ID
// is blank, so two `ctm-box` hosts would share one instance id and the hub could not tell them apart.
const BOX2_TAG = 'ctm-box2';
const BOX2_PEER_TOKENS = `${PEER_TOKENS},${BOX2_TAG}=box2-peer-token`;

// The four statuses that mean "the owning machine has the prompt".
const DELIVERED_STATUSES = new Set(Confirm.DELIVERED_STATUSES);
// The relay's own TERMINAL vocabulary (lib/remote-machine-link/init/01.js SUBMIT_TERMINAL_STATUSES),
// a test-local copy so this file pins the wire contract rather than importing a server internal.
const SUBMIT_TERMINAL_STATUSES = new Set(['sent', 'needs_attention', 'blocked', 'failed']);
// How many times one delivered `/bin/cat` send leaves the prompt text on the box's screen.
const ECHOES_PER_SEND = 2;

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let box2Dir = '';
let hub = null;
let box = null;
let box2 = null;
let hubInstanceId = '';
let boxInstanceId = '';
let box2InstanceId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-confirm-relay-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  box2Dir = path.join(tmpRoot, 'box2');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });
  fs.mkdirSync(box2Dir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  box2 = await startServer({
    dataDir: box2Dir,
    env: { ...hostEnv(BOX2_TAG), CTM_SYNC_PEER_TOKENS: BOX2_PEER_TOKENS },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  box2InstanceId = await readInstanceId(box2);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');
  assert.notEqual(boxInstanceId, box2InstanceId, 'the two boxes are distinct machines');
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // The REAL pin: the manifest probe is the identity, so the row's instance id is the box's own
  // minted id. The hub can now relay `create` / `submit-prompt` / read submissions for both boxes.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Confirm Relay Box' });
  assert.equal(registered.status, 200, `POST /api/machines (box): ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId);
  const registered2 = await api(hub, 'POST', '/api/machines', { url: box2.url, displayName: 'Confirm Relay Box 2' });
  assert.equal(registered2.status, 200, `POST /api/machines (box2): ${registered2.status} ${registered2.text.slice(0, 400)}`);
  assert.equal(registered2.body.machine.instanceId, box2InstanceId);
});

after(async () => {
  for (const srv of [box2, box, hub]) {
    if (!srv) continue;
    try {
      await srv.stop();
    } catch {
      // expected: best-effort teardown of a server that already exited (box2 is already stopped)
    }
  }
  box = null;
  box2 = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** A Map-backed storage with the localStorage surface the outbox and the confirm module read. */
function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    values,
  };
}

function countOf(haystack, needle) {
  return String(haystack == null ? '' : haystack).split(needle).length - 1;
}

/** The hub's real relayed read for a box-owned session: what the confirm module's fetchJson calls. */
async function hubSubmissions(sessionId) {
  const res = await api(hub, 'GET', `/api/remote/submissions?session_id=${encodeURIComponent(sessionId)}&limit=200`);
  return res;
}

/** The owning box's row for one clientMessageId, as the hub's relayed read answers it. */
async function relayedRow(sessionId, clientMessageId) {
  const res = await hubSubmissions(sessionId);
  assert.equal(res.status, 200, `GET /api/remote/submissions (hub) for ${sessionId}: ${res.status} ${res.text.slice(0, 400)}`);
  const rows = (res.body && res.body.submissions) || [];
  return rows.find((row) => String(row.message_id) === String(clientMessageId)) || null;
}

/** Wait until the owning box has the prompt and its row reached a delivered status. */
async function waitForDeliveredRow(sessionId, clientMessageId, label) {
  return waitFor(
    () => relayedRow(sessionId, clientMessageId).then((row) => (
      row && DELIVERED_STATUSES.has(String(row.status)) ? row : null
    )),
    { intervalMs: 100, label },
  );
}

/**
 * A live reader of the BOX session's rendered screen, over the box's own `subscribe-terminal-tail`
 * WS (the same read tests-integration/remote-send-lost-response.test.js uses). The frame's `text`
 * is the rendered viewport, so occurrences of a marker in it count how many times the prompt was
 * actually typed into the PTY.
 */
async function openBoxTail(t, server, sessionId) {
  const frames = [];
  const ws = new WebSocket(`${server.url.replace(/^http/u, 'ws')}`);
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(String(raw)); } catch { return; /* expected: non-JSON protocol bytes */ }
    frames.push(msg);
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const hello = await waitFor(() => frames.find((frame) => frame.type === 'hello'),
    { intervalMs: 25, label: `${sessionId}: box hello frame` });
  ws.send(JSON.stringify({
    type: 'client-info',
    terminalProtocol: Number(hello.terminalProtocol || 0),
    assetEpoch: String((hello.appVersion && hello.appVersion.assetEpoch) || ''),
    surface: 'wp2-confirm-relay',
  }));
  ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', sessionId }));
  await waitFor(() => frames.find((frame) => frame.type === 'terminal-tail' && frame.id === sessionId),
    { intervalMs: 25, label: `${sessionId}: box terminal-tail subscription` });
  t.after(() => { try { ws.close(); } catch { /* expected: already-closed socket */ } });
  const latestText = () => {
    const tails = frames.filter((frame) => frame.type === 'terminal-tail' && frame.id === sessionId);
    return String((tails[tails.length - 1] || {}).text || '');
  };
  return { ws, frames, latestText };
}

/** Submit one prompt over the hub's WS relay, exactly as the browser's submit-prompt client does. */
async function submitViaHub(t, sessionId, clientMessageId, text) {
  const ws = await openHubSocket(t);
  ws.send(JSON.stringify({
    type: 'submit-prompt', id: sessionId, clientMessageId, data: text, source: 'composer',
  }));
  await waitForDeliveredRow(sessionId, clientMessageId, `${clientMessageId}: the relayed submit reached the box`);
  return ws;
}

/** One outbox row in the exact state the builder owns: unconfirmed / ack_deadline. */
function seedUnconfirmed(outbox, sessionId, clientMessageId, text) {
  const appended = outbox.append(sessionId, text, [], { clientMessageId });
  assert.ok(appended, `outbox row appended for ${clientMessageId}`);
  const marked = outbox.markUnconfirmed(sessionId, clientMessageId, 'ack_deadline');
  assert.equal(marked, true, `outbox row ${clientMessageId} moved to unconfirmed/ack_deadline`);
  const row = outbox.list(sessionId).find((entry) => entry.clientMessageId === clientMessageId);
  assert.equal(row.state, 'unconfirmed');
  assert.equal(row.stateReason, 'ack_deadline');
  return row;
}

/**
 * The SLOW-LINK window: the routed reply frame reaches the browser 12 s late. The test never waits it
 * out on the wall clock — the module's own injected `now` clock is advanced by this much, so "the
 * reply finally arrived" is deterministic and free.
 */
const RELAY_DELAY_MS = 12_000;

/**
 * A hub WS that VIEWS the mirror session — `attach` is the frame the desktop page sends when a session
 * is open — and records every frame the relay delivers to it, exactly the way the page's
 * `ws.onmessage` switch sees them (the fan-out reaches every viewer socket of the mirror).
 *
 * The socket that SUBMITS is a different one, so what lands here is a FAN-OUT frame, never a routed
 * reply (`submit-prompt-status` is in the relay's REPLY_TYPES: it goes to the originating socket
 * only). `waitForLive` blocks until a relayed frame proves the machine link is up — the causal
 * barrier tests-integration/remote-machine-create.test.js uses, instead of a sleep.
 */
async function openHubViewerRecorder(t, sessionId) {
  const frames = [];
  const ws = await openHubSocket(t);
  ws.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(String(raw)); } catch { return; /* expected: non-JSON protocol bytes */ }
    frames.push(msg);
  });
  ws.send(JSON.stringify({ type: 'attach', id: sessionId }));
  await waitFor(() => (frames.length > 0 ? frames : null),
    { intervalMs: 50, label: `${sessionId}: the hub's relayed frames, i.e. a live machine link` });
  return { ws, frames };
}

/** A compact dump of what a viewer socket actually saw, for a failure message. */
function frameDigest(frames) {
  return JSON.stringify(frames.map((m) => ({ t: m.type, id: m.id || m.sessionId, cm: m.clientMessageId, mid: m.messageId, s: m.status }))).slice(0, 900);
}

/** Build a plain outbox with call spies, the shape every fan-out/poll case uses. */
function buildSpiedOutbox(storage, clock, clientMessageId, calls) {
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: clock.now, createId: () => clientMessageId, setTimer: () => 0, clearTimer: () => {},
  });
  const realRetry = outbox.retry.bind(outbox);
  const realDismiss = outbox.dismiss.bind(outbox);
  const realAppend = outbox.append.bind(outbox);
  outbox.retry = (sid, cmid) => { calls.retry.push([sid, cmid]); return realRetry(sid, cmid); };
  outbox.dismiss = (sid, cmid) => { calls.dismiss.push([sid, cmid]); return realDismiss(sid, cmid); };
  outbox.append = (sid, value, attachments, opts) => {
    calls.append.push([sid, value, opts && opts.clientMessageId]);
    return realAppend(sid, value, attachments, opts);
  };
  return outbox;
}

/** Build the confirm controller against the HUB's real route, with call spies on the public API. */
function buildConfirm({ storage, now, outbox, calls, drain }) {
  return Confirm.createPromptOutboxConfirm({
    outbox,
    storage,
    now,
    random: () => 0.5,
    setTimer: () => 0,
    clearTimer: () => {},
    locks: null, // node has no navigator.locks; the store-lease path still runs
    // The confirm loop's clock is the injected test clock above (`now`), never wall clock, so this
    // small grace window is deterministic and never a real 15 s wait.
    absentGraceMs: 1000, /* fake-clock: the confirm clock is injected via now, so this never waits */
    maxAutoResends: 1,
    fetchJson: (url) => hubSubmissionsFromUrl(url),
    drain: (sessionId) => {
      calls.drain.push(sessionId);
      return drain ? drain(sessionId) : Promise.resolve([]);
    },
  });
}

/** fetchJson receives the module-built path; the hub fixture api() takes (server, method, pathname). */
async function hubSubmissionsFromUrl(url) {
  const res = await api(hub, 'GET', url);
  return { status: res.status, payload: res.body };
}

/** A small clock the test advances by hand, so the absence-grace window is deterministic. */
function makeClock(base) {
  const clock = { t: base };
  return {
    now: () => clock.t,
    advance: (ms) => { clock.t += Number(ms); },
    set: (value) => { clock.t = Number(value); },
    get: () => clock.t,
  };
}

// ---------------------------------------------------------------------------------------------
// The prompt reached the box; the confirm loop reads the box's row and retires the row
// ---------------------------------------------------------------------------------------------
test('a box-delivered prompt is confirmed from the hub relayed read and typed once', async (t) => {
  const sessionId = 'wp2-confirm-relay-session-a-0000-000001';
  const clientMessageId = 'wp2-confirm-relay-cmid-a-0000-000001';
  const text = 'wp2-confirm-relay-marker-alpha-0001';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: boxInstanceId, label: 'wp2 confirm relay a', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30 },
    'the box\'s created frame relayed by the hub (the happy path)',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  t.after(() => { try { created.ws.close(); } catch { /* expected: best-effort */ } });

  const tail = await openBoxTail(t, box, sessionId);

  // The "browser" submitted the prompt; the status frame is NOT delivered to it (the hub socket is
  // closed right after the box is proven to have the row), so the outbox row can only leave
  // `unconfirmed` through the confirm loop's read of the owning machine.
  const ws = await submitViaHub(t, sessionId, clientMessageId, text);
  ws.close();

  // The first half: the box typed the prompt exactly once — the two expected occurrences.
  const row = await waitForDeliveredRow(sessionId, clientMessageId, `${clientMessageId}: box row reached a delivered status`);
  assert.ok(row, 'the owning box has a submission row for the clientMessageId');
  assert.equal(row.status, 'accepted_by_terminal', `the PTY path settles accepted_by_terminal: ${JSON.stringify(row)}`);
  await waitFor(() => countOf(tail.latestText(), text) >= ECHOES_PER_SEND,
    { intervalMs: 50, label: `${clientMessageId}: the box screen shows the typed prompt` });
  assert.equal(countOf(tail.latestText(), text), ECHOES_PER_SEND,
    `the box typed the prompt exactly once (${ECHOES_PER_SEND} screen occurrences):\n${tail.latestText()}`);

  // The browser outbox holds the row in the state the frame never updated (the frame never arrived).
  const storage = memoryStorage();
  const clock = makeClock(Date.now());
  const calls = { retry: [], dismiss: [], append: [], drain: [] };
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: clock.now, createId: () => clientMessageId, setTimer: () => 0, clearTimer: () => {},
  });
  const realRetry = outbox.retry.bind(outbox);
  const realDismiss = outbox.dismiss.bind(outbox);
  outbox.retry = (sid, cmid) => { calls.retry.push([sid, cmid]); return realRetry(sid, cmid); };
  outbox.dismiss = (sid, cmid) => { calls.dismiss.push([sid, cmid]); return realDismiss(sid, cmid); };
  seedUnconfirmed(outbox, sessionId, clientMessageId, text);

  const confirm = buildConfirm({ storage, now: clock.now, outbox, calls });

  const results = await confirm.checkSession(sessionId);
  assert.deepEqual(results, [{ clientMessageId, kind: 'delivered' }],
    `the hub's relayed read classifies the box row delivered: ${JSON.stringify(results)}`);
  assert.equal(outbox.list(sessionId).length, 0, 'the unconfirmed row is dismissed');
  assert.deepEqual(calls.dismiss, [[sessionId, clientMessageId]]);
  assert.equal(confirm.stateFor(sessionId, clientMessageId).status, 'delivered');
  assert.equal(calls.retry.length, 0, 'nothing was re-sent for a delivered prompt');

  // (second half): the confirm loop itself typed nothing — the count is unchanged.
  assert.equal(countOf(tail.latestText(), text), ECHOES_PER_SEND,
    `the confirm loop typed nothing; the box still shows one send:\n${tail.latestText()}`);
  t.diagnostic(`hub relayed read classified the box row ${row.status} and dismissed the row; box screen occurrences=${ECHOES_PER_SEND}.`);
});

// ---------------------------------------------------------------------------------------------
// A prompt whose frame never reached the box: one automatic same-id resend, typed once total
// ---------------------------------------------------------------------------------------------
test('two absences past grace resend once, the box types it once, the next check delivers', async (t) => {
  const sessionId = 'wp2-confirm-relay-session-d-0000-000004';
  const clientMessageId = 'wp2-confirm-relay-cmid-d-0000-000004';
  const text = 'wp2-confirm-relay-marker-delta-0004';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: boxInstanceId, label: 'wp2 confirm relay d', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30 },
    'the box\'s created frame relayed by the hub (a dropped inline answer)',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  t.after(() => { try { created.ws.close(); } catch { /* expected: best-effort */ } });

  const tail = await openBoxTail(t, box, sessionId);

  // Nothing has reached the box yet: the frame was dropped before the forward.
  assert.equal(await relayedRow(sessionId, clientMessageId), null, 'the box has no row before the resend');

  const storage = memoryStorage();
  const clock = makeClock(Date.now());
  const calls = { retry: [], dismiss: [], append: [], drain: [] };
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: clock.now, createId: () => clientMessageId, setTimer: () => 0, clearTimer: () => {},
  });
  const realRetry = outbox.retry.bind(outbox);
  outbox.retry = (sid, cmid) => { calls.retry.push([sid, cmid]); return realRetry(sid, cmid); };
  const seedRow = seedUnconfirmed(outbox, sessionId, clientMessageId, text);

  // The module's drain is wired to ACTUALLY send the WS submit-prompt through the hub with the SAME
  // clientMessageId: the resend reuses the id, and the box dedupes a genuine repeat.
  let drainPromise = null;
  const drain = (sid) => {
    const send = (async () => {
      const ws = await openHubSocket(t);
      ws.send(JSON.stringify({
        type: 'submit-prompt', id: sid, clientMessageId, data: text, source: 'composer',
      }));
      await waitForDeliveredRow(sid, clientMessageId, `${clientMessageId}: the resent prompt reached the box`);
      ws.close();
      // The status frame is lost again by hypothesis: the outbox's own ack deadline would
      // move the row back to unconfirmed. Model that transition so the next confirm check re-selects it.
      outbox.markUnconfirmed(sid, clientMessageId, 'ack_deadline');
    })();
    drainPromise = send;
    return send;
  };
  const confirm = buildConfirm({ storage, now: clock.now, outbox, calls, drain });

  // Keep the absence grace satisfied from the first check onward.
  clock.set(Number(seedRow.createdAt) + 5000);

  const first = await confirm.checkSession(sessionId);
  assert.deepEqual(first, [{ clientMessageId, kind: 'absent' }], `first absence: ${JSON.stringify(first)}`);
  assert.equal(calls.retry.length, 0, 'the first absence is inside the two-check rule');

  const second = await confirm.checkSession(sessionId);
  assert.deepEqual(second, [{ clientMessageId, kind: 'absent' }], `second absence: ${JSON.stringify(second)}`);
  assert.deepEqual(calls.retry, [[sessionId, clientMessageId]], 'exactly one automatic resend, same id');
  assert.equal(confirm.stateFor(sessionId, clientMessageId).autoResends, 1);

  await drainPromise; // the module fired the drain; wait for the real resend to land
  await waitFor(() => countOf(tail.latestText(), text) >= ECHOES_PER_SEND,
    { intervalMs: 50, label: `${clientMessageId}: the box screen shows the resent prompt` });
  assert.equal(countOf(tail.latestText(), text), ECHOES_PER_SEND,
    `the box typed the prompt exactly once in total:\n${tail.latestText()}`);

  const third = await confirm.checkSession(sessionId);
  assert.deepEqual(third, [{ clientMessageId, kind: 'delivered' }],
    `the next check classifies the box row delivered: ${JSON.stringify(third)}`);
  assert.equal(outbox.list(sessionId).length, 0, 'the row retires after the box proves delivery');
  assert.equal(calls.retry.length, 1, 'no second automatic resend');
  assert.equal(countOf(tail.latestText(), text), ECHOES_PER_SEND,
    `still exactly one delivered send after the confirm loop finished:\n${tail.latestText()}`);
  t.diagnostic(`retries=${calls.retry.length}, box screen occurrences=${ECHOES_PER_SEND}, final=${JSON.stringify(third)}.`);
});

// ---------------------------------------------------------------------------------------------
// The box is stopped: cannot_check with the 503 code, nothing sent
// ---------------------------------------------------------------------------------------------
test('a stopped owning box classifies cannot_check (503) and sends nothing', async (t) => {
  const sessionId = 'wp2-confirm-relay-session-c-0000-000003';
  const clientMessageId = 'wp2-confirm-relay-cmid-c-0000-000003';
  const text = 'wp2-confirm-relay-marker-charlie-0003';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: box2InstanceId, label: 'wp2 confirm relay c', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 100, rows: 30 },
    'the box2\'s created frame relayed by the hub (the owning box stops)',
  );
  assert.equal(created.frame.type, 'created', `box2 created the session: ${JSON.stringify(created.frame)}`);
  try { created.ws.close(); } catch { /* expected: best-effort */ }

  // Stop the owning box: the hub's relayed read can no longer reach it (a 503 + a code).
  await box2.stop();
  box2 = null;

  const storage = memoryStorage();
  const clock = makeClock(Date.now());
  const calls = { retry: [], dismiss: [], append: [], drain: [] };
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: clock.now, createId: () => clientMessageId, setTimer: () => 0, clearTimer: () => {},
  });
  const realRetry = outbox.retry.bind(outbox);
  const realAppend = outbox.append.bind(outbox);
  const realDismiss = outbox.dismiss.bind(outbox);
  outbox.retry = (sid, cmid) => { calls.retry.push([sid, cmid]); return realRetry(sid, cmid); };
  outbox.append = (sid, value, attachments, opts) => {
    calls.append.push([sid, value, opts && opts.clientMessageId]);
    return realAppend(sid, value, attachments, opts);
  };
  outbox.dismiss = (sid, cmid) => { calls.dismiss.push([sid, cmid]); return realDismiss(sid, cmid); };
  seedUnconfirmed(outbox, sessionId, clientMessageId, text);
  // The seed append is fixture setup, not a module-initiated send: count only what the module does.
  calls.append.length = 0;
  clock.advance(60_000);

  const confirm = buildConfirm({ storage, now: clock.now, outbox, calls });
  const results = await confirm.checkSession(sessionId);
  assert.deepEqual(results, [{ clientMessageId, kind: 'cannot_check' }],
    `an unreachable owning box classifies cannot_check: ${JSON.stringify(results)}`);
  const state = confirm.stateFor(sessionId, clientMessageId);
  assert.equal(state.status, 'cannot_check');
  assert.ok(state.code && state.code !== 'network',
    `the hub's 503 code is recorded, got ${JSON.stringify(state.code)}`);
  assert.match(state.code, /machine_unreachable|machine_restarting/,
    `the recorded code is the relay's own unreachable code, got ${JSON.stringify(state.code)}`);

  // Nothing was sent, and the row is untouched (not dismissed, not re-appended, no auto resend).
  assert.equal(calls.retry.length, 0, 'no resend for an unconfirmable owner');
  assert.equal(calls.dismiss.length, 0, 'the row is not dismissed');
  assert.equal(calls.append.length, 0, 'nothing appended');
  assert.equal(calls.drain.length, 0, 'the drain is never invoked');
  assert.equal(outbox.list(sessionId).length, 1, 'the unconfirmed row is still there');
  assert.equal(confirm.lineFor(outbox.list(sessionId)[0]).action, null, 'no "Send again" offered');
  t.diagnostic(`cannot_check code=${state.code}; no send performed.`);
});

// ---------------------------------------------------------------------------------------------
// The slow relay: the hub-page row settles from the FAN-OUT frame, not from the (12 s late) routed
// reply.
//
// The prompt text below is SYNTHETIC. It is deliberately awkward — two spaces before "for", mixed
// case — so a re-render that normalises whitespace cannot pass by accident. It names no real machine,
// person, host or company.
// ---------------------------------------------------------------------------------------------
const SLOW_LINK_TEXT = 'please still tidy the Q3 notes, but they must not hold back the next draft. park sample-tool  until later';

/** The fan-out frame the desktop page's `remote-submission-status` case receives for this submission. */
function findStatusFrame(frames, sessionId, clientMessageId) {
  return frames.find((frame) => frame && frame.type === 'remote-submission-status'
    && String(frame.sessionId) === String(sessionId)
    && String(frame.messageId) === String(clientMessageId)) || null;
}

/** The first fan-out frame for this submission that NAMES a delivered status (the accepted set). */
function findDeliveredStatusFrame(frames, sessionId, clientMessageId) {
  return frames.find((frame) => frame && frame.type === 'remote-submission-status'
    && String(frame.sessionId) === String(sessionId)
    && String(frame.messageId) === String(clientMessageId)
    && DELIVERED_STATUSES.has(String(frame.status))) || null;
}

test('the hub-page row is dismissed by the hub fan-out frame, typed once, never resent', async (t) => {
  const sessionId = 'wp5-confirm-relay-session-a-0000-000005';
  const clientMessageId = 'wp5-confirm-relay-cmid-a-0000-000005';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: boxInstanceId, label: 'wp5 confirm relay a', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 200, rows: 40 },
    'the box\'s created frame relayed by the hub',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  t.after(() => { try { created.ws.close(); } catch { /* expected: best-effort */ } });

  const tail = await openBoxTail(t, box, sessionId);
  const recorder = await openHubViewerRecorder(t, sessionId);
  t.after(() => { try { recorder.ws.close(); } catch { /* expected: best-effort */ } });

  // The browser outbox holds the row `unconfirmed`/`ack_deadline`: the ack frame was lost on the slow
  // link. This is the row conv-composer.js renders with Dismiss instead of Cancel.
  const storage = memoryStorage();
  const clock = makeClock(Date.now());
  const calls = { retry: [], dismiss: [], append: [], drain: [] };
  const outbox = buildSpiedOutbox(storage, clock, clientMessageId, calls);
  seedUnconfirmed(outbox, sessionId, clientMessageId, SLOW_LINK_TEXT);
  calls.append.length = 0;
  const confirm = buildConfirm({ storage, now: clock.now, outbox, calls });

  // ONE real send, over the hub's own WS relay; the socket that sent it is NOT the viewing recorder.
  const ws = await submitViaHub(t, sessionId, clientMessageId, SLOW_LINK_TEXT);
  ws.close();

  // The hub fans the box's own status out to every VIEWER socket. The FIRST frame names the box's
  // pre-delivery status (`typed_to_pty`) — deliberately NOT one of the four accepted statuses, so
  // it must NOT settle the row. This is the "an unknown answer is not a negative answer" negative.
  let firstFrame = null;
  try {
    firstFrame = await waitFor(() => findStatusFrame(recorder.frames, sessionId, clientMessageId),
      { intervalMs: 50, label: `${clientMessageId}: the hub's remote-submission-status fan-out frame` });
  } catch (error) {
    throw new Error(`${error.message}\nviewer frames: ${frameDigest(recorder.frames)}\nbox log tail:\n${box.getLog().slice(-1500)}`, { cause: error });
  }
  t.diagnostic(`first fan-out frame status=${firstFrame.status}`);
  if (!DELIVERED_STATUSES.has(String(firstFrame.status))) {
    assert.equal(confirm.handleRemoteSubmissionStatus(firstFrame), false,
      `a non-delivered fan-out status never settles the row: ${JSON.stringify(firstFrame.status)}`);
    assert.equal(outbox.list(sessionId).length, 1, 'the row survives a non-delivered status');
  }

  // The box then advances the row to its terminal, delivered status, which fans out the same way.
  let frame = null;
  try {
    frame = await waitFor(() => findDeliveredStatusFrame(recorder.frames, sessionId, clientMessageId),
      { intervalMs: 50, label: `${clientMessageId}: a DELIVERED remote-submission-status fan-out frame` });
  } catch (error) {
    throw new Error(`${error.message}\nviewer frames: ${frameDigest(recorder.frames)}\nbox log tail:\n${box.getLog().slice(-1500)}`, { cause: error });
  }
  t.diagnostic(`delivered fan-out frame ${JSON.stringify({ status: frame.status, messageId: frame.messageId, sessionId: frame.sessionId })}`);

  // The desktop page's own dispatcher (public/index.html `case 'remote-submission-status'`) calls this.
  assert.equal(confirm.handleRemoteSubmissionStatus(frame), true,
    'the delivered fan-out frame settles the row');
  assert.equal(outbox.list(sessionId).length, 0, 'the hub-page outbox row is dismissed');
  assert.deepEqual(calls.dismiss, [[sessionId, clientMessageId]], 'dismissed by id, exactly once');
  assert.equal(calls.retry.length, 0, 'the frame path never resends');
  assert.equal(confirm.stateFor(sessionId, clientMessageId).status, 'delivered');

  // The box typed the prompt exactly once (two `/bin/cat` echoes).
  await waitFor(() => countOf(tail.latestText(), SLOW_LINK_TEXT) >= ECHOES_PER_SEND,
    { intervalMs: 50, label: `${clientMessageId}: the box screen shows the typed prompt` });
  assert.equal(countOf(tail.latestText(), SLOW_LINK_TEXT), ECHOES_PER_SEND,
    `the box typed the prompt exactly once:\n${tail.latestText()}`);

  // Now let the ROUTED reply arrive 12 s late (the slow-link window). The row is already gone, so the
  // late reply changes nothing: no re-append, no resend, the box screen is unchanged.
  clock.advance(RELAY_DELAY_MS);
  const late = await confirm.checkSession(sessionId);
  assert.deepEqual(late, [], 'nothing left for the late poll to check');
  assert.equal(countOf(tail.latestText(), SLOW_LINK_TEXT), ECHOES_PER_SEND,
    `after the ${RELAY_DELAY_MS}ms reply window the box still shows exactly one send:\n${tail.latestText()}`);
  assert.equal(calls.append.length, 0, 'the late reply re-appended nothing');
  assert.equal(calls.retry.length, 0, 'the late reply resent nothing');
  t.diagnostic(`settled from the fan-out frame; ${RELAY_DELAY_MS}ms late poll found nothing; box occurrences=${ECHOES_PER_SEND}.`);
});

test('with the routed reply dropped, the poll still dismisses the row — typed once', async (t) => {
  const sessionId = 'wp5-confirm-relay-session-b-0000-000006';
  const clientMessageId = 'wp5-confirm-relay-cmid-b-0000-000006';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: boxInstanceId, label: 'wp5 confirm relay b', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 200, rows: 40 },
    'the box\'s created frame relayed by the hub',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  t.after(() => { try { created.ws.close(); } catch { /* expected: best-effort */ } });

  const tail = await openBoxTail(t, box, sessionId);

  const storage = memoryStorage();
  const clock = makeClock(Date.now());
  const calls = { retry: [], dismiss: [], append: [], drain: [] };
  const outbox = buildSpiedOutbox(storage, clock, clientMessageId, calls);
  const seedRow = seedUnconfirmed(outbox, sessionId, clientMessageId, SLOW_LINK_TEXT);
  calls.append.length = 0;

  // ONE real send. Both the fan-out frame AND the routed reply are treated as dropped: the row's only
  // way out is the confirm loop's own relayed read of the owning machine.
  const ws = await submitViaHub(t, sessionId, clientMessageId, SLOW_LINK_TEXT);
  ws.close();
  await waitFor(() => countOf(tail.latestText(), SLOW_LINK_TEXT) >= ECHOES_PER_SEND,
    { intervalMs: 50, label: `${clientMessageId}: the box screen shows the typed prompt` });

  // Keep the absence grace satisfied: this is the desktop page's own poll, not a wall-clock wait.
  clock.set(Number(seedRow.createdAt) + RELAY_DELAY_MS);
  const confirm = buildConfirm({ storage, now: clock.now, outbox, calls });

  const results = await confirm.checkSession(sessionId);
  assert.deepEqual(results, [{ clientMessageId, kind: 'delivered' }],
    `the poll's relayed read classifies the box row delivered: ${JSON.stringify(results)}`);
  assert.equal(outbox.list(sessionId).length, 0, 'the row is dismissed by the poll');
  assert.equal(calls.retry.length, 0, 'no resend — the prompt was already delivered');
  assert.equal(calls.append.length, 0, 'nothing re-appended');
  assert.equal(countOf(tail.latestText(), SLOW_LINK_TEXT), ECHOES_PER_SEND,
    `still exactly one typed send:\n${tail.latestText()}`);
  t.diagnostic(`dropped-reply path settled via the poll; box occurrences=${ECHOES_PER_SEND}.`);
});

test('a forced same-id resend after delivery types nothing new; the box replays its receipt', async (t) => {
  const sessionId = 'wp5-confirm-relay-session-c-0000-000007';
  const clientMessageId = 'wp5-confirm-relay-cmid-c-0000-000007';

  const created = await createOnBox(
    t,
    { type: 'create', id: sessionId, machine: boxInstanceId, label: 'wp5 confirm relay c', cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 200, rows: 40 },
    'the box\'s created frame relayed by the hub',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  t.after(() => { try { created.ws.close(); } catch { /* expected: best-effort */ } });

  const tail = await openBoxTail(t, box, sessionId);
  const recorder = await openHubViewerRecorder(t, sessionId);
  t.after(() => { try { recorder.ws.close(); } catch { /* expected: best-effort */ } });

  // First send, over the real relay: reaches a delivered status and is typed once.
  const first = await submitViaHub(t, sessionId, clientMessageId, SLOW_LINK_TEXT);
  first.close();
  const deliveredRow = await waitForDeliveredRow(sessionId, clientMessageId, `${clientMessageId}: first send delivered`);
  await waitFor(() => countOf(tail.latestText(), SLOW_LINK_TEXT) >= ECHOES_PER_SEND,
    { intervalMs: 50, label: `${clientMessageId}: the box screen shows the first typed send` });
  assert.equal(countOf(tail.latestText(), SLOW_LINK_TEXT), ECHOES_PER_SEND, 'one delivered send');

  // The delivered status reached the page (the fan-out frame), and the outbox row is gone.
  await waitFor(() => findDeliveredStatusFrame(recorder.frames, sessionId, clientMessageId),
    { intervalMs: 50, label: `${clientMessageId}: the delivered fan-out frame` });

  // FORCE a same-id resend: the resend reuses the clientMessageId — it is the idempotency key that
  // crosses. The inference: the box replays the stored receipt instead of typing again.
  // The resend's own socket is the route ORIGIN, so the box's `submit-prompt-status` answer comes
  // back to IT. Waiting for a TERMINAL status (the same vocabulary the relay's own route holds until
  // — 01-configure.js SUBMIT_TERMINAL_STATUSES) is the causal barrier: the box states the prompt is
  // settled, and a duplicate that WOULD type again would have typed before it stated that. No sleep.
  const forced = await openHubSocket(t);
  const forcedFrames = [];
  forced.on('message', (raw) => {
    let msg = null;
    try { msg = JSON.parse(String(raw)); } catch { return; /* expected: non-JSON protocol bytes */ }
    forcedFrames.push(msg);
  });
  forced.send(JSON.stringify({
    type: 'submit-prompt', id: sessionId, clientMessageId, data: SLOW_LINK_TEXT, source: 'composer',
  }));
  const forcedReply = await waitFor(
    () => forcedFrames.find((m) => m.type === 'submit-prompt-status'
      && String(m.clientMessageId) === clientMessageId
      && SUBMIT_TERMINAL_STATUSES.has(String(m.status || ''))) || null,
    { intervalMs: 50, label: `${clientMessageId}: the box's TERMINAL answer to the forced same-id resend` });
  t.diagnostic(`forced resend answered status=${forcedReply.status} signal=${forcedReply.signal || ''}`);

  assert.equal(countOf(tail.latestText(), SLOW_LINK_TEXT), ECHOES_PER_SEND,
    `the forced same-id resend typed the prompt exactly once in total:\n${tail.latestText()}`);
  const after = await relayedRow(sessionId, clientMessageId);
  assert.ok(after, 'the box row still exists after the forced resend');
  assert.notEqual(String(after.status), 'failed',
    `the replay did not fail the submission (was ${deliveredRow.status}, now ${after.status})`);
  forced.close();
  t.diagnostic(`forced same-id resend replayed status=${after.status}; box occurrences=${ECHOES_PER_SEND}.`);
});
