'use strict';

// The hub relay's terminal-only release for a relayed `submit-prompt`.
//
// A submit-prompt produces SEVERAL `submit-prompt-status` frames for one clientMessageId (accepted,
// sometimes many with a reason, then one terminal `sent` | `needs_attention` | `blocked` |
// `failed`). Previously the FIRST `accepted` consumed the pending route, and a socket that
// submitted WITHOUT viewing (zero viewers on its link — the forward-only link
// tests/remote-machine-link.test.js:710 pins) then fell to `_fanout`, whose silent no-viewer return
// dropped the terminal status on the floor: the hub browser sat on "Sending prompt..." for a prompt
// the box had already delivered.
//
// These are the unit pins. They live in their own file because
// tests/remote-machine-link.test.js is FROZEN at 2233 lines (lint/file-size.config.json) — growing
// it would be a ratchet bump, and the submit-route contract deserves its own pin. Hermetic by
// construction, the same way the sibling file is: lib/remote-machine-link.js is driven with an
// injected WebSocket, an injected timer harness (NO real sleep) and an injected mirror-session
// lookup, so this file never loads db.js / server.js and never opens a socket.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const link = require('../lib/remote-machine-link');

const BOX = 'box-instance-wp2-submit-route';
const BOX_URL = 'http://127.0.0.1:9';
const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

// ---------------------------------------------------------------------------------------------
// Harness (the minimal subset of tests/remote-machine-link.test.js this file needs)
// ---------------------------------------------------------------------------------------------

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeBoxSocket.instances.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  ping() {}
  close() { this.closed = true; this.emit('close'); }
  terminate() {}
  /** Drive the box's own handshake the way a real box does. */
  hello(terminalProtocol = 7, assetEpoch = 'epoch-1') {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol, appVersion: { assetEpoch } })));
  }
  frame(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };
FakeBoxSocket.last = () => FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1];

/** No real timer is ever armed: every delay is an id the test never fires. */
function timerHarness() {
  let seq = 0;
  return {
    setTimeoutFn: () => { seq += 1; return seq; },
    clearTimeoutFn: () => {},
    setIntervalFn: () => { seq += 1; return seq; },
    clearIntervalFn: () => {},
  };
}

function makeDeps(overrides = {}) {
  const mirrors = new Map();
  return {
    mirrors,
    deps: {
      env: { CTM_INSTANCE_TAG: 'ctm-hub' },
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => HUB_PEER,
      machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: BOX_URL, enabled: true, health: 'reachable' } : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      log: { warn() {} },
      ...timerHarness(),
      ...overrides,
    },
  };
}

/** A hub ctx: `ws.send` is the LOCAL frame write, `ctx.send` the admission path; both record. */
function fakeCtx(id = 'tab-1') {
  const frames = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = `client-${id}`;
  ws.socketGeneration = 1;
  ws.send = (payload) => { frames.push(JSON.parse(payload)); };
  const ctx = { ws, send: (payload) => frames.push(JSON.parse(payload)) };
  return { id, frames, ctx, ws };
}

/** A controllable clock, injected as `d.now` (the module's ONE clock — no second clock is added). */
function clockHarness(start = 1000000) {
  const state = { t: start };
  return { now: () => state.t, at: () => state.t, advance: (ms) => { state.t += ms; } };
}

/**
 * A forward-only link: the hub socket relays a frame for a MIRROR session it never viewed, so its
 * link holds ZERO viewers — the exact shape of the hole (see the sibling file's leak
 * test). Returns `{ h, a, l, socket }`.
 */
function forwardOnlyLink(h, frame = { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' }) {
  h.mirrors.set('s1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
  const a = fakeCtx('a');
  assert.equal(link.interceptRelay(a.ctx, frame, h.deps), true, 'the mirror frame is relayed');
  const l = link.linkFor(BOX, a.ctx);
  assert.ok(l, 'the forward opened this hub socket\'s own viewer link');
  assert.equal(l.viewers.size, 0, 'the socket never viewed the session — its link holds NO viewer');
  const socket = FakeBoxSocket.last();
  socket.hello();
  return { h, a, l, socket };
}

// ---------------------------------------------------------------------------------------------

test('a socket that submits WITHOUT viewing still receives every status of its relayed prompt, in order, and the route is released only on the terminal one', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  const { a, l, socket } = forwardOnlyLink(h, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1', data: { text: 'x' } });
  assert.equal(l.pending.size, 1, 'the submit is remembered as this socket\'s pending reply route');

  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted' });
  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted', reason: 'waiting_for_confirmation' });
  assert.equal(a.frames.length, 2, 'both NON-terminal frames reached the originating socket');
  assert.equal(l.pending.size, 1, '…and the route is still in place — a non-terminal status never consumes it');

  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'sent' });
  assert.deepEqual(a.frames.map((f) => f.status), ['accepted', 'accepted', 'sent'],
    'all three frames arrived, in the order the box sent them, with the terminal `sent` last');
  assert.equal(l.pending.size, 0, 'the TERMINAL status releases the route');
  link._resetForTests();
});

test('(control): the pending route is released even when the terminal status is the FIRST frame the socket hears', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  const { a, l, socket } = forwardOnlyLink(h, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' });

  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'failed', reason: 'refused' });
  assert.deepEqual(a.frames, [{ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'failed', reason: 'refused' }],
    'a terminal status with no non-terminal predecessor is delivered and releases the route');
  assert.equal(l.pending.size, 0);
  link._resetForTests();
});

test('a non-terminal status refreshes the pending entry\'s `at` to d.now(); an entry untouched for longer than PENDING_TTL_MS is still pruned by the next _rememberPending', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const clock = clockHarness();
  const h = makeDeps({ now: clock.now });
  const { a, l, socket } = forwardOnlyLink(h, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' });
  const entry = [...l.pending.values()][0];
  const t0 = clock.at();
  assert.equal(entry.at, t0, 'the entry is stamped at remember time');

  // A non-terminal status 30 s in REFRESHES `at` — this is what keeps the route alive across a long
  // `waiting_for_confirmation` ladder instead of ageing it out mid-prompt.
  clock.advance(30000);
  socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted', reason: 'typed_to_pty' });
  assert.equal(entry.at, t0 + 30000, 'the entry\'s `at` moved to d.now()');
  assert.equal(l.pending.size, 1, 'and the entry is still routable');

  // 61 s of silence after that refresh: the NEXT remember prunes it (`now - at > PENDING_TTL_MS`;
  // the constant is 60000, lib/remote-machine-link.js).
  clock.advance(61000);
  link.interceptRelay(a.ctx, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-2' }, h.deps);
  assert.equal(l.pending.size, 1, 'the stale entry was pruned, leaving only the new one');
  assert.deepEqual([...l.pending.keys()], ['s1\u0000cm:cm-2'], 'and the surviving entry is the new clientMessageId');
  assert.equal(l.pending.get('s1\u0000cm:cm-2').at, t0 + 91000, 'stamped at the refresh-time clock, not any wall clock');
  link._resetForTests();
});

test('approval/model/lifecycle results still release on the FIRST reply — a SECOND identical result is NOT routed to the origin socket', () => {
  FakeBoxSocket.reset();
  link._resetForTests();
  const h = makeDeps();
  const { a, l, socket } = forwardOnlyLink(h, { type: 'approval-resolve', id: 's1', approvalId: 'ap-1', decision: 'allow' });

  socket.frame({ type: 'approval-resolution-result', id: 's1', approvalId: 'ap-1', ok: true });
  assert.equal(a.frames.length, 1, 'the approval result reaches the origin socket');
  socket.frame({ type: 'approval-resolution-result', id: 's1', approvalId: 'ap-1', ok: true });
  assert.equal(a.frames.length, 1, 'the entry was released on the first reply — a second identical result is not routed to the origin');
  assert.equal(l.pending.size, 0, 'and no route is left behind');

  link.interceptRelay(a.ctx, { type: 'model-change', id: 's1', model_id: 'opus-4', clientMessageId: 'cm-model-1' }, h.deps);
  socket.frame({ type: 'model-change-result', id: 's1', clientMessageId: 'cm-model-1', ok: true });
  assert.equal(a.frames.length, 2, 'the model-change result reaches the origin socket');
  socket.frame({ type: 'model-change-result', id: 's1', clientMessageId: 'cm-model-1', ok: true });
  assert.equal(a.frames.length, 2, 'EXPLICIT: release-on-first-reply keeps a second model-change-result off the origin socket');
  assert.equal(l.pending.size, 0);

  link.interceptRelay(a.ctx, { type: 'park', id: 's1' }, h.deps);
  socket.frame({ type: 'session-lifecycle-result', id: 's1', action: 'park', ok: true });
  assert.equal(a.frames.length, 3, 'the session-lifecycle result reaches the origin socket');
  socket.frame({ type: 'session-lifecycle-result', id: 's1', action: 'park', ok: true });
  assert.equal(a.frames.length, 3, 'release-on-first-reply: the second lifecycle result is not routed to the origin');
  link._resetForTests();
});

test('SUBMIT_TERMINAL_STATUSES equals the client\'s TERMINAL set (parsed from public/js/prompt-submission-client.js)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'prompt-submission-client.js'), 'utf8');
  const match = src.match(/var TERMINAL = new Set\(\[([^\]]*)\]\)/);
  assert.ok(match, 'the client declares its terminal-status set as a `var TERMINAL = new Set([...])` literal');
  const clientTerminal = new Set(
    match[1].split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean),
  );
  assert.ok(clientTerminal.size >= 4, `the client set parsed non-empty: ${JSON.stringify([...clientTerminal])}`);
  assert.deepEqual(
    [...link.SUBMIT_TERMINAL_STATUSES].sort(),
    [...clientTerminal].sort(),
    'the relay\'s terminal vocabulary must equal the client\'s — a drift re-creates the stuck pending entry',
  );
});
