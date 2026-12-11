'use strict';

// Instrumentation for the altscreen wheel mouse-report truth: before any behaviour changes, the server must be able to SAY,
// per session, when the app's mouse-tracking mode flipped and whether the out-of-band `tui-mode`
// WebSocket channel would have missed that flip.
//
// The gate being named: `tui-mode` is scanned from the RAW pty chunk in the main process
// (lib/session-create/response.js) and broadcast only on change, with an attach-time replay
// (server.js handleAttach). That channel structurally misses (a) an ADOPTED pty whose DECSETs were
// emitted before this server process existed, and (b) a DECSET torn across chunks in a way the
// scanner's `pending` carry-over did not recover. The headless mirror's own parsed
// `term.modes.mouseTrackingMode` cannot miss either, so a disagreement between the two is exactly
// the evidence the gate is asked to produce.
//
// This tracker is pure bookkeeping: it records, it never repairs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createMouseModeFlipTracker } = require('../lib/state-sync/mouse-mode-flip');

function tracker(overrides) {
  let t = 100000;
  const api = createMouseModeFlipTracker({ now: () => t, ...(overrides || {}) });
  return { api, advance: (ms) => { t += ms; } };
}

test('the first observation of an already-tracking mirror is a flip from unknown, and names the tui-mode channel as having missed it', () => {
  const { api } = tracker();
  // shape: an ADOPTED pty. The mirror was fed ?1000h/?1006h before this server process
  // existed, so `_tuiModes.appMouse` is false -- the tui-mode channel has nothing to broadcast.
  const record = api.note('adopted-session', {
    tracking: 'vt200',
    encoding: 'sgr',
    tuiAppMouse: false,
    tuiMouseEnc: 'DEFAULT',
    frameKind: 'keyframe',
    seq: 1,
  });
  assert.ok(record, 'a first non-none observation must be reported');
  assert.equal(record.tracking, 'vt200');
  assert.equal(record.previousTracking, 'unknown');
  assert.equal(record.encoding, 'sgr');
  assert.equal(record.firstObservation, true);
  assert.equal(record.tuiAppMouse, false);
  assert.equal(record.tuiChannelWouldMiss, true, 'the mirror proves tracking; the tui-mode channel says no mouse');
  assert.equal(record.frameKind, 'keyframe');
  assert.equal(record.seq, 1);
  assert.equal(record.flipsSinceLastRecord, 1);
});

test('a first observation of a NOT-tracking mirror is not a flip and is not reported', () => {
  const { api } = tracker();
  assert.equal(
    api.note('plain-shell', { tracking: 'none', encoding: 'x10', tuiAppMouse: false }),
    null,
    'the common case -- a plain shell that never asked for the mouse -- must be silent',
  );
});

test('repeating the same tracking value is silent; only a real flip is reported', () => {
  const { api, advance } = tracker();
  assert.ok(api.note('s', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }));
  advance(60000);
  assert.equal(api.note('s', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }), null);
  advance(60000);
  assert.equal(api.note('s', { tracking: 'any', encoding: 'x10', tuiAppMouse: true }), null,
    'tracking is the gate; an encoding-only change is not a tracking flip');
  advance(60000);
  const off = api.note('s', { tracking: 'none', encoding: 'x10', tuiAppMouse: false });
  assert.ok(off, 'tracking going back to none is a flip');
  assert.equal(off.previousTracking, 'any');
  assert.equal(off.tracking, 'none');
  assert.equal(off.tuiChannelWouldMiss, false, 'both sources agree that the mouse is gone');
});

test('tuiChannelWouldMiss is a disagreement in EITHER direction', () => {
  const { api, advance } = tracker();
  // Mirror says no mouse, the byte scanner thinks there is one (a stale `?1000h` the scanner
  // never saw disabled because the disable was torn across chunks).
  const stale = api.note('s', { tracking: 'none', encoding: 'x10', tuiAppMouse: true });
  assert.equal(stale, null, 'a first none observation is still not a flip');
  advance(60000);
  const flip = api.note('s', { tracking: 'drag', encoding: 'sgr', tuiAppMouse: true });
  assert.equal(flip.tuiChannelWouldMiss, false, 'both agree a mouse is present');
  advance(60000);
  const back = api.note('s', { tracking: 'none', encoding: 'sgr', tuiAppMouse: true });
  assert.equal(back.tracking, 'none');
  assert.equal(back.tuiChannelWouldMiss, true, 'the scanner still believes in a mouse the mirror has dropped');
});

test('unknown tracking strings are normalized to none rather than recorded raw', () => {
  const { api } = tracker();
  assert.equal(api.note('s', { tracking: 'bogus', encoding: 'nonsense', tuiAppMouse: false }), null);
  const record = api.note('s', { tracking: 'x10', encoding: undefined, tuiAppMouse: false });
  assert.equal(record.previousTracking, 'none');
  assert.equal(record.encoding, 'x10', 'a missing encoding defaults to the X10 fallback');
});

test('at most one record per session per throttle window; suppressed flips are counted, never lost', () => {
  const { api, advance } = tracker({ throttleMs: 10000 });
  assert.ok(api.note('s', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }));
  advance(1000);
  assert.equal(api.note('s', { tracking: 'none', encoding: 'sgr', tuiAppMouse: false }), null,
    'a second flip inside the window is throttled');
  advance(1000);
  assert.equal(api.note('s', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }), null);
  advance(10000);
  const record = api.note('s', { tracking: 'none', encoding: 'sgr', tuiAppMouse: false });
  assert.ok(record, 'the next flip after the window reopens is reported');
  assert.equal(record.flipsSinceLastRecord, 3, 'it carries the flips the window swallowed');
});

test('the throttle is per session, not global', () => {
  const { api } = tracker({ throttleMs: 10000 });
  assert.ok(api.note('a', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }));
  assert.ok(api.note('b', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true }),
    'session b must not be silenced by session a');
});

test('forget() drops a session, and the tracker is bounded so a long-lived worker cannot grow it forever', () => {
  const { api } = tracker({ maxSessions: 3 });
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    api.note(id, { tracking: 'any', encoding: 'sgr', tuiAppMouse: true });
  }
  assert.equal(api.size(), 3, 'oldest entries are evicted at the cap');
  api.forget('e');
  assert.equal(api.size(), 2);
  // A forgotten session's next observation is a first observation again.
  const record = api.note('e', { tracking: 'any', encoding: 'sgr', tuiAppMouse: true });
  assert.equal(record.firstObservation, true);
});

test('wiring: the frame relay in server.js notes every frame`s surface mouse state as a mouse-mode diagnostic', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /require\('\.\/lib\/state-sync\/mouse-mode-flip'\)/,
    'server.js must use the shared tracker rather than inlining a second copy of the rule');
  const relay = source.slice(source.indexOf("if (msg.type === 'frame') {"));
  const relayBody = relay.slice(0, relay.indexOf('const commonFrameV1'));
  assert.match(relayBody, /_noteMouseModeFromFrame\(session, msg\)/,
    'the frame relay is the one site that sees every keyframe and delta for every session');
  const helper = source.slice(source.indexOf('function _noteMouseModeFromFrame('));
  const helperBody = helper.slice(0, helper.indexOf('\n}\n'));
  assert.match(helperBody, /_mouseModeFlips\.note\(/);
  assert.match(helperBody, /recordSessionDiagnostic\(msg\.sessionId, 'mouse-mode', record\)/,
    'a named flip must land as a session diagnostic, not only a console line');
  assert.match(helperBody, /session\._tuiModes/,
    'the diagnostic is only evidence if it compares the mirror against the tui-mode channel');
});

test('probe: a Codex/Claude TUI`s FIRST observation `none` is recorded with its agentKind; a shell stays silent', () => {
  const { api, advance } = tracker();
  const rec = api.note('codex-1', { tracking: 'none', encoding: 'x10', agentKind: 'codex', tuiAppMouse: true });
  assert.ok(rec, 'first none for a codex session is recorded');
  assert.equal(rec.firstObservation, true);
  assert.equal(rec.tracking, 'none');
  assert.equal(rec.agentKind, 'codex');
  assert.equal(api.note('shell-1', { tracking: 'none', agentKind: '' }), null, 'a shell never asked for the mouse: silent');
  assert.equal(api.note('shell-2', { tracking: 'none' }), null, 'no agentKind at all stays silent');
  assert.equal(api.note('claude-1', { tracking: 'none', agentKind: 'claude' }).agentKind, 'claude');
  // Later flips are unchanged (past the throttle) and carry the kind too.
  advance(11000);
  const flip = api.note('codex-1', { tracking: 'any', encoding: 'sgr', agentKind: 'codex', tuiAppMouse: true });
  assert.equal(flip.previousTracking, 'none');
  assert.equal(flip.firstObservation, false);
});

test('probe wiring: server.js passes agentKind to the tracker, relays mirror-mode-change, and surfaces mirror + tuiModes on the scrollback metadata GET', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const helper = source.slice(source.indexOf('function _noteMouseModeFromFrame('));
  assert.match(helper.slice(0, helper.indexOf('\n}\n')), /agentKind: detectAgentType\(/);
  assert.match(source, /RELAYED_HEADLESS_DIAGNOSTIC_TYPES = new Set\(\[[^\]]*'mirror-mode-change'/);
  assert.match(source, /mirror: \(mirrorRowsMeasured && mirrorStatus\.mirror\) \|\| null,\s*tuiModes: _tuiModesProbe\(/);
  assert.match(source, /onSessionDiagnostic: \(sessionId, event, details\) => recordSessionDiagnostic\(/);
});
