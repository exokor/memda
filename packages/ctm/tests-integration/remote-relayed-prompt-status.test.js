'use strict';
// @test-inputs: ../lib/remote-command-runtime.js ../lib/remote-machine-link.js ../lib/remote-submission-status.js ../lib/remote-machine-link/

// END TO END
// across TWO REAL CTM INSTANCES: a hub relays a box-owned session's `submit-prompt` over the sync
// peer bearer, and every status of that prompt — the FIRST `accepted` reply AND each later one,
// ending in a terminal status — comes back to the ORIGINATING hub socket.
//
// The bug: the box's first status (`accepted`) is delivered by `freshRootPromptContext`, which
// already had a `sync-peer-token` branch, so a single frame always arrived and the relay looked
// healthy. Every LATER status is fanned out by `broadcastSubmissionStatus` through
// `freshStatusSocketAuth` (lib/remote-command-runtime.js), which had NO peer branch: a legitimate
// peer-control socket fell into the final `else if (!(… 'loopback' …)) { return null; }` and its
// terminal `sent` frame was silently dropped on the box — the hub browser sat on "Sending prompt…"
// forever even though the prompt had been typed and answered.
//
// Topology (the one tests-integration/hub-relay-conversation-updated.test.js uses, reused through
// tests/helpers/remote-pair.js — no new fixture is invented here):
//   hub (A)  boots, registers the box through the REAL `POST /api/machines` pin, and its browser
//            socket creates + attaches the session; the create is relayed to the box.
//   box (B)  its own data dir and the same CTM_SYNC_PEER_TOKENS, so it authorises A's peer bearer.
//            B owns the PTY, the session row and the submission lifecycle.
//
// No fetch is stubbed and no handler is called directly: the create, the attach, the relayed
// keystroke probe and the submit all travel the real HTTP gate, the real auth context, the real WS
// dispatch and the real relay on both hosts.
//
// Naming: this test is the sibling of the other relay cases; it adds its own case
// to this file rather than growing the frozen tests-integration/remote-machine-create.test.js.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG,
  BOX_TAG,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
  openHubSocket,
  recordSessionFrames,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

const BOX_SESSION_ID = 'wp1-relayed-status-session-0000-000001';
const CLIENT_MESSAGE_ID = 'wp1-relayed-status-client-message-0001';
// A SECOND session for the submit-only socket (this test never attaches).
const BOX_SESSION_ID_2 = 'wp2-relayed-status-session-0000-000002';
const CLIENT_MESSAGE_ID_2 = 'wp2-relayed-status-client-message-0002';
// A `submit-prompt-status` is TERMINAL when the box has stopped working on the prompt: the prompt
// was delivered (`sent`), the agent needs the user (`needs_attention`), or it was refused
// (`blocked` / `failed`). `accepted` / `queued*` are the intermediate frames.
const TERMINAL_STATUSES = new Set(['sent', 'needs_attention', 'blocked', 'failed']);

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relayed-prompt-status-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // The REAL pin: the manifest probe is the identity, so the row's instance id is the box's own
  // minted id. The hub now has a machine it can relay `create`/`attach`/`submit-prompt` for.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Relay Status Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId);
  assert.equal(registered.body.machine.health, 'reachable');
});

after(async () => {
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try {
      await srv.stop();
    } catch {
      // expected: best-effort teardown of a server that already exited
    }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('(live): an ATTACHED hub socket receives every status of its relayed prompt, ending in a terminal one', async (t) => {
  // --- 1. create the session ON THE BOX, through the hub -------------------------------
  const created = await createOnBox(
    t,
    liveCreateFrame({ id: BOX_SESSION_ID, label: 'wp1 relayed prompt status', cmd: '/bin/cat' }),
    'the box\'s created frame relayed by the hub',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, boxInstanceId, 'the relayed frame names the box');
  const ws = created.ws;

  // Everything the hub relays for this session, in arrival order, plus the whole socket history.
  const relayed = recordSessionFrames(ws, [BOX_SESSION_ID]);
  const allFrames = recordSessionFrames(ws, null);
  const statusFrames = () => allFrames.filter(
    (m) => m.type === 'submit-prompt-status' && m.clientMessageId === CLIENT_MESSAGE_ID,
  );
  // The whole frame story, small enough to read in a red run: type + clientMessageId + status.
  const describe = () => JSON.stringify(
    allFrames.map((m) => ({ t: m.type, cm: m.clientMessageId, s: m.status, code: m.code })),
  ).slice(0, 1200);
  const diag = (what) => `${what}\nsubmit-prompt-status frames: ${JSON.stringify(statusFrames().map((m) => ({ s: m.status, r: m.reason })))}`
    + `\nall frames: ${describe()}`
    + `\nbox log tail:\n${box.getLog().slice(-1500)}`;

  // `attach` naming a MIRROR session is diverted by the hub relay, which dials the viewer link to
  // the box and issues the upstream attach + keyframe-req — no hub-local session is created.
  ws.send(JSON.stringify({ type: 'attach', id: BOX_SESSION_ID }));

  // CAUSAL LINK-READY BARRIER (no sleep, no guessed delay): only a hub socket the relay has
  // registered as a viewer of this session can receive a relayed fan-out frame, and `/bin/cat`
  // echoes every relayed keystroke, so "the echo arrived" IS "the viewer link is live and the box
  // holds the relay socket in session.clients". A `submit-prompt` sent while the link is still
  // dialling is dropped by design (the box is the authority).
  const probe = 'wp1-relay-probe';
  ws.send(JSON.stringify({ type: 'input', id: BOX_SESSION_ID, sessionId: BOX_SESSION_ID, data: `${probe}\n` }));
  await waitFor(
    () => relayed.some((m) => m.type === 'frame' && JSON.stringify(m).includes(probe)),
    { intervalMs: 50, label: 'the box echo of a relayed keystroke (the viewer link is live)' },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('waiting for the viewer link to go live')}`, { cause: error }); });
  t.diagnostic('viewer link live: the box echoed the relayed keystroke back to the hub socket.');

  // --- 2. the prompt crosses the hop -----------------------------------------------
  // The ORIGINAL clientMessageId crosses the hop — the box's reply is matched back to this
  // socket by the id the browser minted, never by a re-minted one. `data` is the composer text
  // itself (public/js/prompt-submission-client.js sends a bare string).
  ws.send(JSON.stringify({
    type: 'submit-prompt', id: BOX_SESSION_ID, clientMessageId: CLIENT_MESSAGE_ID, data: 'wp1 relayed prompt', source: 'composer',
  }));

  // --- 3. the FIRST status arrives (this leg passed even before the fix) --------------
  const first = await waitFor(
    () => statusFrames()[0],
    { intervalMs: 100, label: `the box's submit-prompt-status routed back to the originating hub socket (clientMessageId=${CLIENT_MESSAGE_ID})` },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('the relayed submit-prompt-status frame')}`, { cause: error }); });
  assert.equal(first.id, BOX_SESSION_ID, `the status frame names the session the browser submitted to: ${JSON.stringify(first)}`);
  assert.equal(typeof first.status, 'string', `the box states a status: ${JSON.stringify(first)}`);
  assert.ok(first.status.length > 0, `the box states a status: ${JSON.stringify(first)}`);
  // The box answered with its own policy verdict, not a peer-scope refusal.
  assert.notEqual(first.code, 'insufficient_scope', `the box admits the peer-control prompt: ${JSON.stringify(first)}`);

  // --- 4. the TERMINAL status follows (this is the leg the fix added) ------------------
  // Every status after the first is fanned out by `broadcastSubmissionStatus` through
  // `freshStatusSocketAuth`; before the fix that function had no `sync-peer-token` branch and dropped
  // them on the box, so this wait timed out with exactly one frame for the id.
  const terminal = await waitFor(
    () => statusFrames().find((m) => TERMINAL_STATUSES.has(m.status)),
    { intervalMs: 100, label: `the box's TERMINAL submit-prompt-status for clientMessageId=${CLIENT_MESSAGE_ID} (${[...TERMINAL_STATUSES].join('/')})` },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('the relayed terminal submit-prompt-status frame')}`, { cause: error }); });
  assert.equal(terminal.id, BOX_SESSION_ID, `the terminal frame names the session: ${JSON.stringify(terminal)}`);
  assert.ok(statusFrames().length >= 2,
    `the hub socket received the prompt's FIRST status AND its later statuses (>=2 frames), got ${JSON.stringify(statusFrames().map((m) => ({ status: m.status, reason: m.reason })))}`);
  t.diagnostic(`relay CONFIRMED: ${statusFrames().length} submit-prompt-status frames for clientMessageId=${CLIENT_MESSAGE_ID}`
    + ` (first=${first.status}, terminal=${terminal.status}${terminal.reason ? `, reason=${terminal.reason}` : ''}).`);
});

// The SUBMIT-ONLY case: a hub socket that sends `submit-prompt` and never `attach`s. Its
// relay link holds ZERO viewers, so before the fix the second and every later `submit-prompt-status`
// matched no pending entry (the first `accepted` had consumed it) and fell to the relay's no-viewer
// fan-out, which returned silently: the terminal `sent` never came back and the hub browser sat on
// "Sending prompt...". The fix keeps the pending route until a terminal status.
// (The no-viewer COUNT was dropped by lead review: after the fix the box broadcasts every status to
// every hub link in the namespace, so an unrouted reply on a non-originating link is the normal
// case and counting it would tick on every prompt.)
test('(live): a hub socket that submits WITHOUT ever attaching still receives a TERMINAL submit-prompt-status', async (t) => {
  // --- 1. the session is created ON THE BOX, through the hub ---------------------------
  const created = await createOnBox(
    t,
    liveCreateFrame({ id: BOX_SESSION_ID_2, label: 'wp2 submit-only relayed prompt', cmd: '/bin/cat' }),
    'the box\'s created frame relayed by the hub (submit-only socket)',
  );
  assert.equal(created.frame.type, 'created', `the box created the session: ${JSON.stringify(created.frame)}`);
  assert.equal(created.frame.machine, boxInstanceId, 'the relayed frame names the box');

  // --- 2. a SECOND hub socket that NEVER sends `attach` --------------------------------
  // It never views the session, so its relay link has no viewer entry — exactly the hole.
  const ws = await openHubSocket(t);
  const allFrames = recordSessionFrames(ws, null);
  const statusFrames = () => allFrames.filter(
    (m) => m.type === 'submit-prompt-status' && m.clientMessageId === CLIENT_MESSAGE_ID_2,
  );
  const diag = (what) => `${what}\nsubmit-prompt-status frames: ${JSON.stringify(statusFrames().map((m) => ({ s: m.status, r: m.reason })))}`
    + `\nall frames: ${JSON.stringify(allFrames.map((m) => ({ t: m.type, cm: m.clientMessageId, s: m.status }))).slice(0, 1200)}`
    + `\nbox log tail:\n${box.getLog().slice(-1500)}`;

  // No attach, no input probe: the submit itself is the first frame this socket relays, and the
  // relay dials + queues it for the box's handshake (lib/remote-machine-link.js `forward`).
  ws.send(JSON.stringify({
    type: 'submit-prompt', id: BOX_SESSION_ID_2, clientMessageId: CLIENT_MESSAGE_ID_2, data: 'wp2 submit-only prompt', source: 'composer',
  }));

  // --- 3. the first status arrives (this leg passed even before the fix) ---------------
  const first = await waitFor(
    () => statusFrames()[0],
    { intervalMs: 100, label: `the box's first submit-prompt-status routed back to the submit-only hub socket (clientMessageId=${CLIENT_MESSAGE_ID_2})` },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('the relayed first submit-prompt-status frame')}`, { cause: error }); });
  assert.equal(first.id, BOX_SESSION_ID_2, `the status frame names the session the browser submitted to: ${JSON.stringify(first)}`);
  assert.equal(typeof first.status, 'string', `the box states a status: ${JSON.stringify(first)}`);

  // --- 4. the TERMINAL status follows on the SAME socket --------------------------------
  // Every status after the first is fanned out by the box and matched here by the pending route
  // The route keeps alive; before the fix it was gone after frame 1 and this wait timed out.
  const terminal = await waitFor(
    () => statusFrames().find((m) => TERMINAL_STATUSES.has(m.status)),
    { intervalMs: 100, label: `the box's TERMINAL submit-prompt-status for clientMessageId=${CLIENT_MESSAGE_ID_2} (${[...TERMINAL_STATUSES].join('/')})` },
  ).catch((error) => { throw new Error(`${error.message}\n${diag('the relayed terminal submit-prompt-status frame')}`, { cause: error }); });
  assert.equal(terminal.id, BOX_SESSION_ID_2, `the terminal frame names the session: ${JSON.stringify(terminal)}`);
  assert.ok(statusFrames().length >= 2,
    `the submit-only socket received the first status AND later ones (>=2 frames), got ${JSON.stringify(statusFrames().map((m) => ({ status: m.status, reason: m.reason })))}`);
  t.diagnostic(`relay CONFIRMED: ${statusFrames().length} submit-prompt-status frames for clientMessageId=${CLIENT_MESSAGE_ID_2}`
    + ` on a socket that never attached (first=${first.status}, terminal=${terminal.status}${terminal.reason ? `, reason=${terminal.reason}` : ''}).`);
});
