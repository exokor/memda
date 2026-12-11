'use strict';

//
// A create click can sit on "Starting …" with the hub logging NOTHING for it.
// Two paths can drop a create with no hub line at all; this file pins the
// protocol-gate one at the wire:
//
//   A `create` the gate drops is ALWAYS answered with its OWN id
//     ({type:'error', code:'terminal_protocol_incompatible', id, machine, message}), once per create,
//     while the legacy once-per-socket `terminal-protocol-incompatible` banner keeps its own semantics
//     (exactly one per socket, unchanged).
//   Every `create` frame logs exactly one `[create-ingress]` line at the door, BEFORE the
//     gate, so "arrived but stuck" (ingress line, no [remote-create]) is distinguishable from "never
//     arrived" (no line at all). Nothing else logs there.
//   A compatible socket's create path gains no extra frame.
//
// Driven against a REAL booted box (tests/helpers/server-fixture): the gate is reached from the
// per-connection WS message path in server/init/08.js, and the ingress line exists only in that
// child's stdout, read back through the fixture's getLog(). A fake `ws` would prove the gate function
// in isolation but not that the door log and the gate are wired in the right order — the incompatible
// socket below sends a create the gate DROPS, and the line still has to be there.
//
// No create here is admissible and none can spawn: the incompatible socket is refused by the gate
// before any handler runs, and the compatible socket's create carries no PTY startup transaction
// (lib/session-create/identity.js:35-39 returns/refuses before any spawn) -- and it is unauthenticated,
// so authorization may refuse it before that. The assertions below are about the gate and the door
// line, never about what the create path answered.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('./helpers/server-fixture');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// ids are exactly 8 characters: the ingress line slices the id to 8, so an assertion on the logged
// id is a real assertion on the frame's id rather than on a truncation artefact.
const CREATE_A = { id: 'create-a', machine: 'test-machine-a' };
const CREATE_B = { id: 'create-b', machine: 'test-machine-b' };
const CREATE_C = { id: 'create-c', machine: 'test-machine-c' };
// A frame that is NOT a create: it logs nothing new. Deliberately an unknown type the WS
// router simply drops, so the only observable effect of sending it would be a stray ingress line.
const NON_CREATE = { type: 'ingress-probe-noncreate', id: 'create-x' };

const INGRESS_RE = /\[create-ingress\] id=(\S+) machine=(\S+) gen=(\d+) proto=([01])/g;

function ingressRows(log) {
  return [...String(log || '').matchAll(INGRESS_RE)]
    .map((match) => ({ id: match[1], machine: match[2], gen: Number(match[3]), proto: Number(match[4]) }));
}

/**
 * A browser-shaped socket whose frames are recorded from the first byte. `declareCompatible` mirrors
 * tests/ws-terminal-handshake.js (echo the server's own `hello.terminalProtocol`/`assetEpoch` back in
 * `client-info`), so the socket lands on the compatible side of the same negotiation a real tab runs;
 * it resolves once that `client-info` is on the wire.
 *
 * Order is what makes the compatible socket deterministic: a ws connection delivers its frames in
 * order and server/init/08.js applies `client-info` synchronously, so a create sent after this
 * resolves is read AFTER `ws.terminalProtocolCompatible` became true -- no negotiate race to sleep on.
 */
function openSocket(url, { declareCompatible }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    let hello = false;
    let done = false;
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* expected: best-effort teardown of a socket that never opened */ }
      reject(new Error('ws handshake timeout'));
    }, HANG_GUARD_MS);
    const settle = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ws, frames, send: (payload) => ws.send(JSON.stringify(payload)) });
    };
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { /* expected: a non-JSON lane is never a create answer */ }
      if (!msg) return;
      // Every frame is recorded, before AND after the handshake settles -- the create answers under
      // test all arrive after it.
      frames.push(msg);
      if (done || msg.type !== 'hello' || hello) return;
      hello = true;
      if (declareCompatible) {
        const appVersion = msg.appVersion || {};
        ws.send(JSON.stringify({
          type: 'client-info',
          terminalProtocol: Number(msg.terminalProtocol || appVersion.terminalProtocol || 0),
          assetEpoch: String(appVersion.assetEpoch || ''),
          surface: 'test',
        }));
      }
      // No `client-info` on the incompatible socket: ws.terminalProtocolCompatible stays false
      // (server/init/08.js:405), the state a stale build reaches the hub in.
      settle();
    });
    ws.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

const gateErrors = (frames) => frames.filter((f) => f.type === 'error' && f.code === 'terminal_protocol_incompatible');
const bannerFrames = (frames) => frames.filter((f) => f.type === 'terminal-protocol-incompatible');
// Any answer at all to a create: the frames the gate itself would send always precede it on the same
// socket, so one arrival is a causal barrier for "no gate frame was sent" (never a sleep).
const isCreateAnswer = (f) => f.type === 'error' || f.type === 'request-error' || f.type === 'created';

let box = null;
let tmpRoot = '';
let incompat = null;
let compat = null;
let compatFrames = [];

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-create-ingress-'));
  box = await startServer({
    dataDir: path.join(tmpRoot, 'box'),
    readyTimeoutMs: HANG_GUARD_MS,
    env: {
      CTM_INSTANCE_ID: '',
      CTM_INSTANCE_TAG: 'ctm-ingress',
      CTM_SYNC_SETTINGS_ENABLED: '0',
      CTM_SYNC_SESSIONS_ENABLED: '0',
      CTM_SYNC_POLL_INTERVAL_MS: '600000',
    },
  });
  const url = `ws://127.0.0.1:${box.port}`;

  incompat = await openSocket(url, { declareCompatible: false });
  compat = await openSocket(url, { declareCompatible: true });
  compatFrames = compat.frames;

  // The non-create frame goes FIRST: an ingress line for it would show up as a fourth row and an
  // unaccounted id in the exact-count assertion below (frames on one socket are handled in order, so
  // its line, if any, precedes the creates').
  incompat.send(NON_CREATE);

  incompat.send({ type: 'create', ...CREATE_A });
  incompat.send({ type: 'create', ...CREATE_B });

  // BARRIER, not a settle window: the banner for create B is written AFTER B's own error frame in the
  // same synchronous refusal, and a socket delivers in order, so `error B` arriving is proof that
  // nothing the server wrote before it -- the banner included -- is still in flight.
  await waitFor(() => gateErrors(incompat.frames).length >= 2, { label: 'two per-create refusal frames' });

  compat.send({ type: 'create', ...CREATE_C });
  await waitFor(() => compat.frames.some(isCreateAnswer), { label: 'the compatible create was answered' });
  // The ingress line is written by the CHILD process, so its arrival in the piped stdout is what this
  // waits on (it is written BEFORE the gate, which is why a refused create still has one).
  await waitFor(() => ingressRows(box.getLog()).length >= 3, { label: 'three ingress lines' });
});

after(async () => {
  for (const ws of [incompat && incompat.ws, compat]) {
    try { ws?.close(); } catch { /* expected: best-effort teardown */ }
  }
  if (box) await box.stop();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('every gated create is answered with its own id, plus exactly one banner frame', () => {
  const errors = gateErrors(incompat.frames);
  assert.equal(errors.length, 2, 'one id-carrying refusal per create, never one per socket');
  assert.deepEqual(errors.map((f) => f.id), [CREATE_A.id, CREATE_B.id]);
  assert.deepEqual(errors.map((f) => f.machine), [CREATE_A.machine, CREATE_B.machine]);
  for (const frame of errors) {
    assert.equal(frame.type, 'error');
    assert.match(String(frame.message || ''), /reload this page/, 'the frame carries the reload instruction');
  }
  // Exactly one: the second create's error frame is the barrier (see before()), so a duplicate banner
  // written by either refusal would already have arrived.
  assert.equal(bannerFrames(incompat.frames).length, 1, 'the legacy banner stays once per socket');
  assert.equal(bannerFrames(incompat.frames)[0].blockedMessage, 'create');
});

test('each create frame logs exactly one [create-ingress] line, and nothing else logs one', () => {
  const rows = ingressRows(box.getLog());
  assert.equal(rows.length, 3, 'exactly the three create frames log; the non-create frame logs nothing');

  const byId = new Map();
  for (const row of rows) byId.set(row.id, (byId.get(row.id) || 0) + 1);
  assert.deepEqual([...byId.entries()].sort(), [[CREATE_A.id, 1], [CREATE_B.id, 1], [CREATE_C.id, 1]]);

  const rowA = rows.find((row) => row.id === CREATE_A.id);
  const rowC = rows.find((row) => row.id === CREATE_C.id);
  assert.equal(rowA.machine, CREATE_A.machine, 'the machine on the frame is what the line reports');
  assert.equal(rowC.machine, CREATE_C.machine);
  // The refused creates arrive on a socket the gate refuses, so their line can only have been written
  // ABOVE the gate; the compatible socket's create proves the other proto value.
  assert.equal(rowA.proto, 0, 'a gate-refused create logs proto=0');
  assert.equal(rowC.proto, 1, 'a compatible create logs proto=1');
  assert.ok(rowA.gen > 0 && rowC.gen > 0, 'the socket generation is reported');
});

test('a compatible socket\'s create gets no gate frame at all', () => {
  assert.deepEqual(gateErrors(compatFrames), []);
  assert.deepEqual(bannerFrames(compatFrames), []);
});
