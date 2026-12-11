'use strict';

// session-create-accept-then-complete.
//
// The client's settled-pending-create frame (`client-diag` / `create-ready`) gets one server
// branch that prints a single [create-client] line, named like the box's [create] and the
// hub's [remote-create] so one create can be followed hop by hop. The numbers come from the
// client's own clock, so they are coerced (non-finite → -1) and the strings cut — display
// only, never parsed back.
//
// The branch runs BEFORE the session-existence gate: the frame names a pending-create id, and
// that id is frequently not a session on this machine at all (outcome failed/expired never
// became one; on the hub the created session belongs to the box). Its own bounded 1 s window
// replaces the per-session throttle, which a session-less id cannot reach.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { createClientDiagHandler } = require('../lib/client-diag-handler');

// The branch writes through console.log directly (it is a log line, not a diagnostic row),
// so capture it for the duration of this file and put it back afterwards.
const logged = [];
let realLog = null;
before(() => {
  realLog = console.log;
  console.log = (...args) => { logged.push(args.join(' ')); };
});
after(() => {
  console.log = realLog;
});

function harness() {
  const session = {};
  const records = [];
  // A stable socket object: the 1 s throttle is keyed per (event, client, id), so a fresh
  // object per call would silently opt out of the very throttle these tests exercise.
  const ws = {};
  let now = 1000;
  const handle = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? session : null),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    now: () => now,
  });
  return { handle, ws, records, advance: (ms) => { now += ms; } };
}

function createReadyLines() {
  return logged.filter((line) => line.startsWith('[create-client]'));
}

function screenshotLines() {
  return logged.filter((line) => line.startsWith('[screenshot-client]'));
}

test('a create-ready frame logs one [create-client] line with numeric fields', () => {
  const h = harness();
  const seen = createReadyLines().length;
  h.handle(h.ws, {
    id: 's1',
    event: 'create-ready',
    details: { machine: 'laptop-a', outcome: 'created', clickToAcceptedMs: 12, clickToSettledMs: 345 },
  });
  const lines = createReadyLines();
  assert.equal(lines.length, seen + 1, 'exactly one [create-client] line per frame');
  assert.equal(lines[lines.length - 1],
    '[create-client] id=s1 machine=laptop-a outcome=created clickToAcceptedMs=12 clickToSettledMs=345 '
    + 'worktreeMs=-1 worktreeJobMs=-1 worktreeToSendMs=-1');
});

test('non-numeric and missing numbers log -1, and long strings are cut', () => {
  const h = harness();
  h.handle(h.ws, {
    id: 's1',
    event: 'create-ready',
    details: { machine: 'x'.repeat(200), outcome: 'y'.repeat(100), clickToAcceptedMs: 'nope' },
  });
  h.advance(1001); // the branch's own 1000 ms window
  h.handle(h.ws, { id: 's1', event: 'create-ready', details: { machine: 'laptop-a', outcome: 'adopted' } });

  const lines = createReadyLines();
  const [longOne, missingOne] = lines.slice(-2);
  assert.match(longOne, /^\[create-client\] id=s1 machine=x{160} outcome=y{40} clickToAcceptedMs=-1 clickToSettledMs=-1 worktreeMs=-1 worktreeJobMs=-1 worktreeToSendMs=-1$/,
    `unparseable/missing numbers become -1 and strings are cut: ${longOne}`);
  assert.equal(missingOne,
    '[create-client] id=s1 machine=laptop-a outcome=adopted clickToAcceptedMs=-1 clickToSettledMs=-1 '
    + 'worktreeMs=-1 worktreeJobMs=-1 worktreeToSendMs=-1');
});

test('the branch does not fall through to the generic diagnostic row', () => {
  const h = harness();
  h.handle(h.ws, {
    id: 's1',
    event: 'create-ready',
    details: { machine: 'laptop-a', outcome: 'expired', clickToAcceptedMs: 1, clickToSettledMs: 2 },
  });
  assert.deepEqual(h.records, [], 'create-ready is a log line, not a recorded diagnostic');
});

test('an id that is not a session on this machine still logs (failed create, remote box)', () => {
  const h = harness();
  const seen = createReadyLines().length;
  // getSession('pending-42') === null: the create never produced a session here (and on the hub
  // the session belongs to the box), which is exactly the frame the session gate used to drop.
  h.handle(h.ws, {
    id: 'pending-42',
    event: 'create-ready',
    details: { machine: 'box-a', outcome: 'failed', clickToAcceptedMs: 9, clickToSettledMs: 2001 },
  });
  const lines = createReadyLines();
  assert.equal(lines.length, seen + 1, 'exactly one [create-client] line for an unknown session id');
  assert.equal(lines[lines.length - 1],
    '[create-client] id=pending-42 machine=box-a outcome=failed clickToAcceptedMs=9 clickToSettledMs=2001 '
    + 'worktreeMs=-1 worktreeJobMs=-1 worktreeToSendMs=-1');
  assert.deepEqual(h.records, []);
});

test('a duplicate create-ready frame for the same id inside 1 s logs nothing', () => {
  const h = harness();
  const frame = {
    id: 's1',
    event: 'create-ready',
    details: { machine: 'laptop-a', outcome: 'created', clickToAcceptedMs: 1, clickToSettledMs: 2 },
  };
  const seen = createReadyLines().length;
  h.handle(h.ws, frame);
  h.advance(999);
  h.handle(h.ws, frame);
  assert.equal(createReadyLines().length, seen + 1, 'the 999 ms duplicate is throttled');

  h.advance(1); // now 1000 ms after the first frame: outside the window
  h.handle(h.ws, frame);
  assert.equal(createReadyLines().length, seen + 2, 'the next frame past the window logs again');
});

// The three worktree numbers a create that FOLLOWED a worktree job carries. They are appended AFTER clickToSettledMs
// (so every pre-existing key keeps its position) and coerced exactly like the two before them.
// A create that followed no job (the common case) prints -1s, which the exact-equality cases above
// already pin: their expected strings end in the three -1s.

test('worktree numbers print after clickToSettledMs; unparseable ones print -1', () => {
  const h = harness();
  h.handle(h.ws, {
    id: 's1',
    event: 'create-ready',
    details: {
      machine: 'laptop-a', outcome: 'created', clickToAcceptedMs: 5, clickToSettledMs: 9000,
      worktreeMs: 8200, worktreeJobMs: 7900, worktreeToSendMs: 800,
    },
  });
  h.advance(1001); // the branch's own 1000 ms window
  h.handle(h.ws, {
    id: 's1',
    event: 'create-ready',
    details: {
      machine: 'laptop-a', outcome: 'created', clickToAcceptedMs: 5, clickToSettledMs: 9000,
      worktreeMs: 'nope', worktreeJobMs: Infinity, worktreeToSendMs: undefined,
    },
  });

  const [withWorktree, garbage] = createReadyLines().slice(-2);
  assert.equal(withWorktree,
    '[create-client] id=s1 machine=laptop-a outcome=created clickToAcceptedMs=5 clickToSettledMs=9000 '
    + 'worktreeMs=8200 worktreeJobMs=7900 worktreeToSendMs=800');
  assert.equal(garbage,
    '[create-client] id=s1 machine=laptop-a outcome=created clickToAcceptedMs=5 clickToSettledMs=9000 '
    + 'worktreeMs=-1 worktreeJobMs=-1 worktreeToSendMs=-1');
});

// The sibling branch for the screenshot capture → annotate-overlay path. The client names one outcome
// per route call (public/js/screenshot-capture-route.js); this side turns it into one
// [screenshot-client] line. Same shape as create-ready, and for the same reason: the frame names a
// capture id, not a session, so it is answered before the session-existence gate.

test('a screenshot-route frame logs one [screenshot-client] line with the coerced fields', () => {
  const h = harness();
  const seen = screenshotLines().length;
  h.handle(h.ws, {
    id: 'screenshot:screenshot-1.png',
    event: 'screenshot-route',
    details: { outcome: 'opened', ms: 12, focused: true, visibility: 'visible', key: 'screenshot-1.png' },
  });
  const lines = screenshotLines();
  assert.equal(lines.length, seen + 1, 'exactly one [screenshot-client] line per frame');
  assert.equal(lines[lines.length - 1],
    '[screenshot-client] outcome=opened ms=12 focused=1 visibility=visible key=screenshot-1.png');
  assert.deepEqual(h.records, [], 'screenshot-route is a log line, not a recorded diagnostic');
});

test('an id that is not a session on this machine still logs (capture id, box-owned session)', () => {
  const h = harness();
  const seen = screenshotLines().length;
  // getSession('screenshot:some-image-id') === null: the id is an image id, not a session.
  h.handle(h.ws, {
    id: 'screenshot:none',
    event: 'screenshot-route',
    details: { outcome: 'superseded', ms: 4, focused: false, visibility: 'hidden', key: '' },
  });
  const lines = screenshotLines();
  assert.equal(lines.length, seen + 1);
  assert.equal(lines[lines.length - 1],
    '[screenshot-client] outcome=superseded ms=4 focused=0 visibility=hidden key=');
  assert.deepEqual(h.records, []);
});

test('non-numeric, missing and over-long fields are coerced and cut', () => {
  const h = harness();
  h.handle(h.ws, {
    id: 'screenshot:x',
    event: 'screenshot-route',
    details: { outcome: 'y'.repeat(80), ms: 'nope', focused: 'yes', visibility: 'z'.repeat(40), key: 'k'.repeat(40) },
  });
  const line = screenshotLines()[screenshotLines().length - 1];
  assert.equal(line,
    `[screenshot-client] outcome=${'y'.repeat(24)} ms=-1 focused=0 visibility=${'z'.repeat(12)} key=${'k'.repeat(16)}`);
});

test('a duplicate screenshot-route frame for the same client+id inside 1 s logs nothing', () => {
  const h = harness();
  const frame = {
    id: 'screenshot:screenshot-2.png',
    event: 'screenshot-route',
    details: { outcome: 'deferred', ms: 1, focused: false, visibility: 'visible', key: 'screenshot-2.png' },
  };
  const seen = screenshotLines().length;
  h.handle(h.ws, frame);
  h.advance(999);
  h.handle(h.ws, frame);
  assert.equal(screenshotLines().length, seen + 1, 'the 999 ms duplicate is throttled');

  h.advance(1); // now 1000 ms after the first frame: outside the window
  h.handle(h.ws, frame);
  assert.equal(screenshotLines().length, seen + 2, 'the next frame past the window logs again');
});

test('10,000 distinct ids keep the screenshot-route throttle map at its 512-key bound', () => {
  const h = harness();
  const seen = screenshotLines().length;
  for (let i = 0; i < 10000; i += 1) {
    h.handle(h.ws, {
      id: `screenshot:cap-${i}`,
      event: 'screenshot-route',
      details: { outcome: 'opened', ms: i, focused: true, visibility: 'visible', key: `cap-${i}` },
    });
  }
  assert.equal(screenshotLines().length, seen + 10000, 'each distinct id was still logged');
  // MAX_DIAG_THROTTLE_KEYS (lib/client-diag-handler.js): the eviction loop settles at exactly the
  // bound — see the mirror-holder bound test for the same shape.
  assert.equal(h.handle._screenshotThrottleCount(), 512);
});
