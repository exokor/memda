'use strict';

// The page
// typed-paint recorder. The real module (public/js/terminal/typed-paint-recorder.js) is evaluated
// in a vm with a fake clock, a recording client-diag sink and a stub session map, so every assertion
// is about the executed production code, not its source text.
//
// Fake timers: the episode timer is the only timer the module arms (one setTimeout per episode).
//
// The end condition is THIS episode's painted echo, not "the pane moved". The tests
// below pin both halves -- a moving render tick with no echo for the episode's interaction must
// report, and a painted receipt naming the interaction must not.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const RECORDER_SOURCE = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'typed-paint-recorder.js'), 'utf8');

// The diagnostic row shape, verbatim -- the exact key set the recorder must send.
const SECTION_6_1_KEYS = [
  'ageMs', 'keysTyped', 'keysSent', 'stdinDisabled', 'inputBlocker', 'inputHold',
  'framesReceived', 'refusedGateBase', 'refusedGateAck', 'refusedGateReady', 'refusedOther',
  'writesIssued', 'writeCallbacks', 'renderSerialAtKey',
  'renderSerialNow', 'renderTicksSinceKey', 'paintedReceiptsSinceKey', 'fpDiverged',
  'baselineSeq', 'bootstrapPhase', 'bootstrapPending',
  'snapshotRestoreInProgress', 'restoreHeld', 'visibility', 'socketGeneration',
];

function makeClock() {
  let now = 1000000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + Number(ms || 0) }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pendingCount: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.at)) next = { id, at: timer.at, fn: timer.fn };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
  };
}

function makeSession(id, overrides = {}) {
  return Object.assign({
    _id: id,
    term: { element: { contains: () => true }, options: { disableStdin: false }, _clientFp: null },
    _terminalRenderSerial: 5,
    _stateSyncLastReceivedSeq: 100,
    _contentAppliedSeq: 50,
    _stateSyncBaseline: { seq: 40 },
    _terminalInputOwnership: { blockerCode: '', hold: false },
    _terminalBootstrapPending: false,
    _snapshotRestoreInProgress: false,
    _serverFp: '',
  }, overrides);
}

function loadRecorder() {
  const clock = makeClock();
  const diagnostics = [];
  const sessions = new Map();
  const windowObj = {
    _ctmState: { sessions, activeTab: '', _socketGeneration: 7 },
    _terminalBootstrapClient: { snapshot: (id) => (id === 's1' ? { phase: 'reserved', baseSeq: 9 } : { phase: '', baseSeq: 0 }) },
    // The real reconciler (public/js/terminal-reconciler.js:74). `term._clientFp` is the test's
    // stand-in for the visible-buffer fingerprint; `term._throwFp` exercises the throw path.
    TerminalReconciler: {
      clientFingerprint: (term) => {
        if (term && term._throwFp) throw new Error('fingerprint read blew up');
        return String(term && term._clientFp != null ? term._clientFp : '');
      },
    },
  };
  const documentObj = { visibilityState: 'visible', addEventListener() {} };
  const sandbox = {
    window: windowObj,
    document: documentObj,
    Date: { now: () => clock.now() },
    setTimeout: clock.setTimeoutFn,
    clearTimeout: clock.clearTimeoutFn,
    _recordTerminalGridClientDiagnostic: (s, id, event, details) => { diagnostics.push({ s, id, event, details }); return true; },
  };
  vm.createContext(sandbox);
  vm.runInContext(RECORDER_SOURCE, sandbox, { filename: 'typed-paint-recorder.js' });
  const api = windowObj.CTMTypedPaintRecorder;
  assert.ok(api && typeof api.noteKeyTyped === 'function', 'the module exposes CTMTypedPaintRecorder.noteKeyTyped');
  assert.ok(typeof api.noteInteractionPainted === 'function', 'the module exposes CTMTypedPaintRecorder.noteInteractionPainted');
  return { api, clock, diagnostics, sessions, windowObj, documentObj };
}

function rowsOf(diagnostics) {
  return diagnostics.filter((row) => row.event === 'typed-not-painted');
}

// The incident is "my typed characters did not appear, the REST of the pane still moved". Agent
// output moves `_terminalRenderSerial`, so a moved render tick must NOT suppress the row.
test('agent output moves the render tick but the episode echo never painted -> one row, renderTicksSinceKey > 0', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  const s1 = makeSession('s1');
  sessions.set('s1', s1);

  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-mine');
  s1._terminalRenderSerial = 42;                  // agent output painted: the pane is moving
  api.noteInteractionPainted('s1', ['ix-other']); // a receipt, but not for THIS episode's echo
  clock.advance(2000);

  const rows = rowsOf(diagnostics);
  assert.equal(rows.length, 1, 'a moving pane is not a healthy paint -- the echo is what matters');
  assert.equal(rows[0].details.renderSerialAtKey, 5);
  assert.equal(rows[0].details.renderSerialNow, 42);
  assert.ok(rows[0].details.renderTicksSinceKey > 0, 'pane moving, my echo missing');
  assert.equal(rows[0].details.paintedReceiptsSinceKey, 1, 'other receipts are counted, not matched');
});

test('a painted receipt naming the episode interaction within 2000 ms sends no row', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-mine');
  clock.advance(1999);
  api.noteInteractionPainted('s1', ['ix-mine']);
  clock.advance(1);

  assert.equal(rowsOf(diagnostics).length, 0, 'the echo painted before the window closed: end silently');
});

test('a painted receipt for an interaction this episode did not send still reports', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-mine');
  api.noteInteractionPainted('s1', ['ix-someone-else']);
  clock.advance(2000);

  assert.equal(rowsOf(diagnostics).length, 1, 'only THIS episode\'s own echo ends the episode');
});

test('a stalled episode sends exactly one row carrying every expected field', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  const s1 = makeSession('s1');
  sessions.set('s1', s1);

  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-mine');
  clock.advance(2000);

  const rows = rowsOf(diagnostics);
  assert.equal(rows.length, 1, 'exactly one row per stalled episode');
  assert.equal(rows[0].id, 's1');
  assert.equal(rows[0].s, s1, 'the row is sent through _recordTerminalGridClientDiagnostic with the session entry');
  assert.deepEqual(Object.keys(rows[0].details).sort(), [...SECTION_6_1_KEYS].sort(), 'exactly the expected key set');
  const details = rows[0].details;
  assert.equal(details.ageMs, 2000);
  assert.equal(details.keysTyped, 1);
  assert.equal(details.keysSent, 1);
  assert.equal(details.stdinDisabled, false);
  assert.equal(details.inputBlocker, '');
  assert.equal(details.inputHold, false);
  assert.equal(details.renderSerialAtKey, 5);
  assert.equal(details.renderSerialNow, 5);
  assert.equal(details.renderTicksSinceKey, 0, 'nothing painted at all: the pane is frozen, not just the echo');
  assert.equal(details.paintedReceiptsSinceKey, 0);
  assert.equal(details.fpDiverged, 'unknown', 'neither fingerprint present in this sandbox: "unknown", never invented');
  assert.equal(details.baselineSeq, 40);
  assert.equal(details.bootstrapPhase, 'reserved');
  assert.equal(details.bootstrapPending, false);
  assert.equal(details.snapshotRestoreInProgress, false);
  assert.equal(details.restoreHeld, -1, 'not exposed in this sandbox: -1, never invented');
  assert.equal(details.visibility, 'visible');
  assert.equal(details.socketGeneration, 7);
  // The refusal tally is FLAT scalars (nested objects do not survive the hub's client-diag
  // passthrough): one number per gate reason, plus refusedOther.
  assert.equal(details.refusedGateBase, 0);
  assert.equal(details.refusedGateAck, 0);
  assert.equal(details.refusedGateReady, 0);
  assert.equal(details.refusedOther, 0);
});

test('fpDiverged: a boolean only when both fingerprints are present, else "unknown" (a throw too)', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  const absent = makeSession('s-absent');                          // neither side present
  const equal = makeSession('s-equal', { _serverFp: 'fpA' });
  const diverged = makeSession('s-diverged', { _serverFp: 'fpB' });
  const throwing = makeSession('s-throw', { _serverFp: 'fpA' });
  equal.term._clientFp = 'fpA';
  diverged.term._clientFp = 'fpZ';
  throwing.term._throwFp = true;
  for (const s of [absent, equal, diverged, throwing]) sessions.set(s._id, s);

  for (const s of [absent, equal, diverged, throwing]) { api.noteKeyTyped(s._id); api.noteKeySent(s._id, `ix-${s._id}`); }
  clock.advance(2000);

  const byId = new Map(rowsOf(diagnostics).map((row) => [row.id, row.details]));
  assert.equal(byId.size, 4);
  assert.equal(byId.get('s-absent').fpDiverged, 'unknown', 'client fp absent -> unknown');
  assert.equal(byId.get('s-equal').fpDiverged, false, 'same fingerprint -> false');
  assert.equal(byId.get('s-diverged').fpDiverged, true, 'different fingerprint -> true');
  assert.equal(byId.get('s-throw').fpDiverged, 'unknown', 'a throwing fingerprint read yields "unknown", never suppresses the row');
});

test('a second key in the same episode adds no second row', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  api.noteKeyTyped('s1');
  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-mine');
  clock.advance(2000);

  const rows = rowsOf(diagnostics);
  assert.equal(rows.length, 1, 'one row per episode, not per key');
  assert.equal(rows[0].details.keysTyped, 2);
  assert.equal(rows[0].details.keysSent, 1);
});

test('episodes are independent per session', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));
  sessions.set('s2', makeSession('s2', { _terminalRenderSerial: 11 }));

  api.noteKeyTyped('s1');
  api.noteKeySent('s1', 'ix-s1');
  api.noteKeyTyped('s2');
  api.noteKeySent('s2', 'ix-s2');
  api.noteInteractionPainted('s1', ['ix-s1']); // only s1's echo paints
  clock.advance(2000);

  const rows = rowsOf(diagnostics);
  assert.deepEqual(rows.map((row) => row.id), ['s2'], 'only the session whose echo never painted reports');
  assert.equal(rows[0].details.renderSerialAtKey, 11);
});

test('at most one row per session per 30 s', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  api.noteKeyTyped('s1');
  clock.advance(2000);
  assert.equal(rowsOf(diagnostics).length, 1, 'the first stall reports');

  api.noteKeyTyped('s1'); // immediately inside the cooldown
  clock.advance(2000);
  assert.equal(rowsOf(diagnostics).length, 1, 'no second row inside the 30 s cap');

  clock.advance(30000);
  api.noteKeyTyped('s1'); // past the cap: a fresh episode may report again
  clock.advance(2000);
  assert.equal(rowsOf(diagnostics).length, 2, 'a new episode after the cap reports again');
});

test('refused: gate refusals are counted per reason since the first key, others fold into refusedOther', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  api.noteFrameRefused('s1', 'gate-base'); // before any key: no episode, nothing counted
  api.noteKeyTyped('s1');
  api.noteFrameRefused('s1', 'gate-base');
  api.noteFrameRefused('s1', 'gate-base');
  api.noteFrameRefused('s1', 'gate-ack');
  api.noteFrameRefused('s1', 'not-a-gate-reason');
  clock.advance(2000);

  const rows = rowsOf(diagnostics);
  assert.equal(rows.length, 1);
  const details = rows[0].details;
  assert.equal(details.refusedGateBase, 2);
  assert.equal(details.refusedGateAck, 1);
  assert.equal(details.refusedGateReady, 0);
  assert.equal(details.refusedOther, 1, 'a non-gate reason folds into refusedOther, never dropped');
});

test('the document keydown listener counts a printable key inside the session terminal', () => {
  const { api, clock, diagnostics, sessions } = loadRecorder();
  sessions.set('s1', makeSession('s1'));

  const holder = { dataset: { sessionId: 's1' } };
  const target = { closest: () => holder };
  api._onKeydownCapture({ key: 'a', target, ctrlKey: false, metaKey: false, altKey: false });
  api._onKeydownCapture({ key: 'Escape', target, ctrlKey: false, metaKey: false, altKey: false });
  clock.advance(2000);
  assert.equal(rowsOf(diagnostics).length, 1, 'the printable key started an episode; the named key did not');
  assert.equal(rowsOf(diagnostics)[0].details.keysTyped, 1);
});
