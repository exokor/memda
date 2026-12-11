'use strict';

const test = require('node:test');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  terminalWheelRoute,
  terminalMouseState,
  wheelDeadZoneSnapshotRequest,
  coldSeedSatisfied,
} = require('../public/js/state-sync-client');
const { decideWheel, wheelFacts } = require('../public/js/terminal-wheel');
const {
  parseArgs,
  buildGestureG1,
  buildGestureG2,
  buildGestureG3,
  percentile,
  matchRtts,
  summarizeGesture,
} = require('../bin/wheel-timeline-probe');

// terminalWheelRoute's rules, checked in rule order.
//   0. deltaY===0 || exited                                           -> forward
//   1. appMouse && isAlt                                               -> scrollbarParked ? native : forward
//   2. bufferType === 'alternate'                                     -> forward
//   3. NORMAL buffer + claude + isAlt !== true                        -> native (input isolation)
//   4. baseY>0 && deltaY>0 && viewportY>=baseY && providerOwnsViewport -> forward
//   5. baseY>0                                                        -> native
//   6. baseY===0 && deltaY<0 && agentKind === 'codex'                 -> snapshot-request
//   7. else                                                           -> forward

test('wheel-up routing matrix never resolves to a no-op', () => {
  const decisions = new Set(['native', 'forward', 'snapshot-request']);
  for (const bufferType of ['normal', 'alternate']) {
    for (const baseY of [0, 10]) {
      for (const agentKind of ['', 'codex', 'claude']) {
        for (const appMouse of [false, true]) {
          for (const isAlt of [false, true]) {
            for (const scrollbarParked of [false, true]) {
              for (const exited of [false, true]) {
                const facts = { deltaY: -10, bufferType, baseY, agentKind, appMouse, isAlt, scrollbarParked, exited };
                const route = terminalWheelRoute(facts);
                assert.ok(decisions.has(route), `${JSON.stringify(facts)} resolved to ${route}`);
                if (route === 'snapshot-request') {
                  assert.equal(wheelDeadZoneSnapshotRequest({
                    ...facts,
                    lastRequestAtMs: 0,
                    nowMs: 10000,
                  }), true, `${JSON.stringify(facts)} must issue a reachable snapshot request`);
                }
              }
            }
          }
        }
      }
    }
  }
});

// Every appMouse && isAlt
// cell forwards regardless of baseY/agentKind/bufferType/viewportY/exited, except a scrollbar-parked
// viewport (native). This is the closed-set sweep the gate table pins: "the closed-set
// matrix gains appMouse x isAlt x bufferType x baseY x agentKind. Every appMouse && isAlt cell is
// forward, except scrollbarParked (native)."
test('every appMouse && isAlt cell forwards, except scrollbarParked (native)', () => {
  for (const bufferType of ['normal', 'alternate']) {
    for (const baseY of [0, 10, 143]) {
      for (const viewportY of [0, 5, 10, 143]) {
        for (const agentKind of ['', 'codex', 'claude']) {
          for (const deltaY of [-10, 10]) {
            for (const scrollbarParked of [false, true]) {
              const facts = {
                deltaY, bufferType, baseY, viewportY, agentKind,
                appMouse: true, isAlt: true, scrollbarParked,
                providerOwnsViewport: true, exited: false,
              };
              const route = terminalWheelRoute(facts);
              const expected = scrollbarParked ? 'native' : 'forward';
              assert.equal(route, expected, `${JSON.stringify(facts)} resolved to ${route}, expected ${expected}`);
            }
          }
        }
      }
    }
  }
});

// Companion to the sweep above: no appMouse && isAlt cell (parked or not) ever requests a
// dead-zone snapshot -- the app owns its whole history in-app, so there is nothing to seed.
test('every appMouse && isAlt cell refuses the dead-zone snapshot request', () => {
  for (const bufferType of ['normal', 'alternate']) {
    for (const baseY of [0, 10]) {
      for (const agentKind of ['', 'codex', 'claude']) {
        for (const deltaY of [-10, 10]) {
          assert.equal(wheelDeadZoneSnapshotRequest({
            deltaY, baseY, bufferType, agentKind, appMouse: true, isAlt: true,
            lastRequestAtMs: 0, nowMs: 10000,
          }), false);
        }
      }
    }
  }
});

test('rule 1: deltaY===0 or exited forwards regardless of other facts', () => {
  assert.equal(terminalWheelRoute({ deltaY: 0, bufferType: 'normal', baseY: 10 }), 'forward');
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'normal', baseY: 10, exited: true }), 'forward');
  assert.equal(terminalWheelRoute({ deltaY: 10, bufferType: 'normal', baseY: 0, agentKind: 'codex', exited: true }), 'forward');
});

test('rule 2: alternate buffer always forwards', () => {
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'alternate', baseY: 0 }), 'forward');
  assert.equal(terminalWheelRoute({ deltaY: 10, bufferType: 'alternate', baseY: 2 }), 'forward');
});

// The routing input
// is now the session's PROVEN mouse state (`mouse: { tracking, encoding } | null`, the
// `frame.surface.mouse` vocabulary), not the retired `mouseProtocol` string. Routing is unchanged by
// it on purpose: rule 2 forwards every alternate-buffer wheel either way, and what an unproven mouse
// changes is the BYTES — a mouse report or nothing — which altScreenWheelInput owns and
// tests/altscreen-wheel-input.test.js pins. A route that started depending on `mouse` would be
// re-introducing the original regression's fourth wheel destination by another name.
test('rule 2: alternate buffer always forwards — claude with no proven mouse, both directions, sgr too', () => {
  const unsupportedClaudeAlt = {
    bufferType: 'alternate', agentKind: 'claude', mouse: null,
    providerOwnsViewport: true, baseY: 0, viewportY: 0,
  };
  assert.equal(terminalWheelRoute({ ...unsupportedClaudeAlt, deltaY: -1 }), 'forward');
  assert.equal(terminalWheelRoute({ ...unsupportedClaudeAlt, deltaY: 1 }), 'forward');
  // A proven-OFF mouse is still a forward at the ROUTE level; the handler's fail-closed drop
  // (nothing sent + the mouse_mode_unknown toast) lives downstream of this decision.
  assert.equal(terminalWheelRoute({
    ...unsupportedClaudeAlt, deltaY: -1, mouse: { tracking: 'none', encoding: 'x10' },
  }), 'forward');
  assert.equal(terminalWheelRoute({
    ...unsupportedClaudeAlt, deltaY: -1, mouse: { tracking: 'vt200', encoding: 'sgr' },
  }), 'forward');
});

test('result set is closed: every route is forward|native|snapshot-request', () => {
  const decisions = new Set(['forward', 'native', 'snapshot-request']);
  for (const bufferType of ['normal', 'alternate']) {
    for (const agentKind of ['', 'codex', 'claude']) {
      for (const mouse of [null, undefined, { tracking: 'none', encoding: 'x10' },
        { tracking: 'vt200', encoding: 'sgr' }, { tracking: 'any', encoding: 'x10' }]) {
        for (const deltaY of [-1, 1]) {
          for (const baseY of [0, 5]) {
            for (const viewportY of [0, 5]) {
              for (const providerOwnsViewport of [true, false]) {
                for (const exited of [true, false]) {
                  const facts = {
                    bufferType, agentKind, mouse, deltaY, baseY, viewportY, providerOwnsViewport, exited,
                  };
                  const route = terminalWheelRoute(facts);
                  assert.ok(decisions.has(route), `${JSON.stringify(facts)} resolved to ${route}`);
                }
              }
            }
          }
        }
      }
    }
  }
});

test('rule 3: wheel-down at the local bottom with a provider-owned viewport forwards', () => {
  assert.equal(terminalWheelRoute({
    deltaY: 10,
    bufferType: 'normal',
    baseY: 2,
    viewportY: 2,
    providerOwnsViewport: true,
  }), 'forward');
});

test('rule 4: baseY>0 is native in every other case (wheel-up, or wheel-down not owned by a provider)', () => {
  assert.equal(terminalWheelRoute({
    deltaY: 10,
    bufferType: 'normal',
    baseY: 2,
    viewportY: 1,
    providerOwnsViewport: true,
  }), 'native');
  assert.equal(terminalWheelRoute({
    deltaY: 10,
    bufferType: 'normal',
    baseY: 2,
    viewportY: 2,
    providerOwnsViewport: false,
  }), 'native');
  assert.equal(terminalWheelRoute({
    deltaY: -10,
    bufferType: 'normal',
    baseY: 20,
    viewportY: 20,
    providerOwnsViewport: true,
  }), 'native');
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'normal', baseY: 1 }), 'native');
});

test('rule 5: empty scrollback wheel-up on codex requests a snapshot', () => {
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'normal', baseY: 0, agentKind: 'codex' }), 'snapshot-request');
});

// Retiring Claude's composed seed did not retire its normal-composer input isolation: this route
// is native rather than a snapshot request, so a wheel cannot become PTY input.
test('normal Claude composer keeps empty-scrollback wheel-up native without restoring a composed seed', () => {
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'normal', baseY: 0, agentKind: 'claude' }), 'native');
});

test('rule 6: everything else forwards', () => {
  assert.equal(terminalWheelRoute({ deltaY: -10, bufferType: 'normal', baseY: 0, agentKind: '' }), 'forward');
  assert.equal(terminalWheelRoute({ deltaY: 10, bufferType: 'normal', baseY: 0, agentKind: 'codex' }), 'forward');
});

// A SERVER-alt surface with no local scrollback (bufferType 'normal' +
// isAlt true + baseY 0) was short-circuited to 'forward' in BOTH directions. For codex (which still
// has a composed seed) that starves the wheel-up re-request that lazily seeds it; forwarding instead
// sent SGR mouse reports to the app and nothing was ever seeded. The route is the pre-branch one:
// wheel-up with no scrollback re-requests the snapshot; wheel-down is the app's.
// Claude's composed seed is
// retired, so this shape's wheel-up for claude is no longer distinguishable from "an agent with no
// server-composed history has nothing to request" below -- both now forward.
test('server-alt surface with no local scrollback: codex wheel-up requests the composed-history snapshot, wheel-down forwards', () => {
  const serverAlt = { bufferType: 'normal', isAlt: true, baseY: 0, viewportY: 0, providerOwnsViewport: true };
  assert.equal(terminalWheelRoute({ ...serverAlt, agentKind: 'codex', deltaY: -10 }), 'snapshot-request', 'codex up');
  assert.equal(terminalWheelRoute({ ...serverAlt, agentKind: 'codex', deltaY: 10 }), 'forward', 'codex down');
  // An agent with no server-composed history (unrecognized, or claude after that work) has nothing to
  // request: the wheel is the app's.
  assert.equal(terminalWheelRoute({ ...serverAlt, agentKind: '', deltaY: -10 }), 'forward');
  assert.equal(terminalWheelRoute({ ...serverAlt, agentKind: 'claude', deltaY: -10 }), 'forward', 'claude up');
  assert.equal(terminalWheelRoute({ ...serverAlt, agentKind: 'claude', deltaY: 10 }), 'forward', 'claude down');
  // The dead-zone predicate agrees: codex still fires, claude no longer does.
  assert.equal(wheelDeadZoneSnapshotRequest({
    deltaY: -10, baseY: 0, bufferType: 'normal', agentKind: 'codex', isAlt: true,
    lastRequestAtMs: 0, nowMs: 10000,
  }), true);
  assert.equal(wheelDeadZoneSnapshotRequest({
    deltaY: -10, baseY: 0, bufferType: 'normal', agentKind: 'claude', isAlt: true,
    lastRequestAtMs: 0, nowMs: 10000,
  }), false);
});

test('normal Claude composer matrix isolates both wheel directions at empty and populated scrollback', () => {
  for (const baseY of [0, 8]) {
    for (const deltaY of [-10, 10]) {
      for (const isAlt of [undefined, false]) {
        assert.equal(terminalWheelRoute({
          deltaY, bufferType: 'normal', baseY, viewportY: baseY,
          agentKind: 'claude', isAlt, providerOwnsViewport: true,
        }), 'native', `normal claude ${JSON.stringify({ deltaY, baseY, isAlt })}`);
      }
    }
  }
  // A genuine server-reported alternate viewport remains owned by its established app path.
  const normal = { bufferType: 'normal', agentKind: 'claude', isAlt: true, providerOwnsViewport: true };
  assert.equal(terminalWheelRoute({ ...normal, isAlt: true, deltaY: 10, baseY: 8, viewportY: 8 }), 'forward');
  assert.equal(terminalWheelRoute({ ...normal, isAlt: true, deltaY: -10, baseY: 8, viewportY: 8 }), 'native');
  assert.equal(terminalWheelRoute({ ...normal, isAlt: true, deltaY: 10, baseY: 8, viewportY: 4 }), 'native');
});

// Addendum (terminal-scroll-native-first, the reload regression's warm-
// switch sibling): a rendered keyframe is a VIEWPORT PAINT, not a cold seed -- it never carries
// scrollback, unlike a finalized terminal-bootstrap base/keyframe result. Before this predicate,
// `_afterWarmSessionSelectionPaint`'s `hasProjection` check treated ANY rendered frame (content-
// AppliedSeq/renderedSeq > 0) on the current socket as proof a cold bootstrap was unnecessary --
// The active tab after a reload never sent terminal-bootstrap because a state-sync
// keyframe reached the projection first, leaving the buffer viewport-only forever. A cold seed is
// satisfied only once THIS socket generation's own terminal-bootstrap has actually finalized
// (`_finalizeTerminalBootstrap` stamps `seedSocketGeneration`), never merely because some content
// was painted.
test('coldSeedSatisfied: a rendered keyframe with no bootstrap seed on this socket is NOT satisfied', () => {
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 5, renderedSeq: 0,
    seedSocketGeneration: 0, socketGeneration: 3,
  }), false);
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 0, renderedSeq: 7,
    seedSocketGeneration: 0, socketGeneration: 3,
  }), false);
  // A seed stamped on a STALE (prior) socket generation must not satisfy the CURRENT one --
  // e.g. a reload bumps socketGeneration but the field was never reset.
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 5, renderedSeq: 0,
    seedSocketGeneration: 2, socketGeneration: 3,
  }), false);
});

test('coldSeedSatisfied: a finalized bootstrap on this socket IS satisfied', () => {
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 5, renderedSeq: 0,
    seedSocketGeneration: 3, socketGeneration: 3,
  }), true);
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 0, renderedSeq: 7,
    seedSocketGeneration: 3, socketGeneration: 3,
  }), true);
});

test('coldSeedSatisfied: never satisfied without a current projection or a real socket generation', () => {
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: false, contentAppliedSeq: 5, renderedSeq: 0,
    seedSocketGeneration: 3, socketGeneration: 3,
  }), false);
  // socketGeneration 0 means the socket has never been assigned a generation at all -- never
  // treat that as "matching" a seed field that also defaults to 0.
  assert.equal(coldSeedSatisfied({
    projectionIsCurrent: true, contentAppliedSeq: 5, renderedSeq: 0,
    seedSocketGeneration: 0, socketGeneration: 0,
  }), false);
  assert.equal(coldSeedSatisfied(), false);
  assert.equal(coldSeedSatisfied({}), false);
});

// readerOpen:true wins over this
// file's own terminalWheelRoute-driven matrix too -- decideWheel never reaches routing at all.
test('readerOpen:true short-circuits decideWheel to action "reader" over the route matrix', () => {
  const decisions = new Set(['native', 'forward', 'snapshot-request']);
  for (const bufferType of ['normal', 'alternate']) {
    for (const baseY of [0, 10]) {
      for (const agentKind of ['', 'codex', 'claude']) {
        for (const appMouse of [false, true]) {
          for (const exited of [false, true]) {
            // Sanity: the underlying route facts are still a real matrix cell (never reached).
            const routeFacts = { deltaY: -10, bufferType, baseY, agentKind, appMouse, isAlt: false, scrollbarParked: false, exited };
            assert.ok(decisions.has(terminalWheelRoute(routeFacts)));
            const d = decideWheel(wheelFacts({
              deltaY: -10, wheelStartViewportY: 0, bufferType, baseY, viewportY: baseY,
              tuiAltScreen: false, tuiAppMouse: appMouse, xtermEncoding: appMouse ? 'sgr' : undefined,
              agentKind, hasScrollback: baseY > 0, exited, readerOpen: true,
            }));
            assert.equal(d.action, 'reader');
          }
        }
      }
    }
  }
});

// shouldEnterAboveApp is superseded and deleted: the
// reader now opens on the FIRST wheel-up tick over an appView session (decideWheel's
// 'reader-enter' action, terminal-wheel.test.js), so there is no ack-observer/appTop ring
// left to name a "crossed" moment for.

// The probe
// tool's pure helpers, exercised directly (no browser, no dev instance) so the tool has a
// selectable test membership without becoming a *.test.js of its own.
describe('wheel-timeline-probe (pure helpers)', () => {
  it('seeded gestures are deterministic: same build call twice yields identical arrays', () => {
    assert.deepEqual(buildGestureG1(), buildGestureG1());
    assert.deepEqual(buildGestureG2(-1), buildGestureG2(-1));
    assert.deepEqual(buildGestureG3(), buildGestureG3());
  });

  it('G1 is 120 trackpad-shaped events (deltaY in [-30,-6], 8ms apart) plus a 20-event momentum tail (|deltaY| 6->1, 16ms apart)', () => {
    const g1 = buildGestureG1();
    assert.equal(g1.name, 'G1-trackpad');
    assert.equal(g1.events.length, 140);
    const body = g1.events.slice(0, 120);
    const tail = g1.events.slice(120);
    for (let i = 0; i < body.length; i++) {
      assert.equal(body[i].t, i * 8);
      assert.ok(body[i].deltaY <= -6 && body[i].deltaY >= -30, `body[${i}].deltaY=${body[i].deltaY} out of [-30,-6]`);
    }
    assert.equal(tail.length, 20);
    assert.equal(tail[0].deltaY, -6);
    assert.equal(tail[tail.length - 1].deltaY, -1);
    for (let i = 1; i < tail.length; i++) {
      assert.equal(tail[i].t - tail[i - 1].t, 16);
      assert.ok(Math.abs(tail[i].deltaY) <= Math.abs(tail[i - 1].deltaY), 'tail magnitude must not increase');
    }
  });

  it('G2 is 10 notch events at +-100, 120ms apart', () => {
    const up = buildGestureG2(-1);
    assert.equal(up.name, 'G2-notch');
    assert.equal(up.events.length, 10);
    assert.ok(up.events.every((e) => e.deltaY === -100));
    for (let i = 1; i < up.events.length; i++) assert.equal(up.events[i].t - up.events[i - 1].t, 120);

    const down = buildGestureG2(1);
    assert.equal(down.name, 'G2-notch-down');
    assert.equal(down.events.length, 10);
    assert.ok(down.events.every((e) => e.deltaY === 100));
  });

  it('G3 is 600 fling events at -20, 8ms apart', () => {
    const g3 = buildGestureG3();
    assert.equal(g3.name, 'G3-fling');
    assert.equal(g3.events.length, 600);
    assert.ok(g3.events.every((e) => e.deltaY === -20));
    for (let i = 1; i < g3.events.length; i++) assert.equal(g3.events[i].t - g3.events[i - 1].t, 8);
  });

  it('percentile on a known 10-element array', () => {
    const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    assert.equal(percentile(arr, 50), 5);
    assert.equal(percentile(arr, 99), 10);
    assert.equal(percentile([], 50), null);
  });

  it('matchRtts pairs each send FIFO with the next seq-changed render at or after it', () => {
    const sendTimes = [10, 20, 30];
    const renders = [{ t: 15, seq: 1 }, { t: 25, seq: 2 }, { t: 35, seq: 3 }];
    assert.deepEqual(matchRtts(sendTimes, renders), [5, 5, 5]);
    // A send with no later render is dropped, not padded with a bogus 0.
    assert.deepEqual(matchRtts([10, 20, 100], renders), [5, 5]);
  });

  it('summarizeGesture derives events/reportsSent/frames/reportsPerEvent/rtts/maxFrameSeqJump from a small synthetic raw record', () => {
    const raw = {
      wheelEvents: [{ t: 0, deltaY: -10 }, { t: 50, deltaY: -10 }],
      sends: [{ t: 0, reports: 2 }, { t: 50, reports: 3 }],
      renders: [{ t: 10, seq: 1 }, { t: 60, seq: 2 }],
      gestureStart: 0,
      gestureEnd: 100,
      timeOrigin: 0,
    };
    const summary = summarizeGesture('G-test', raw, []);
    assert.equal(summary.events, 2);
    assert.equal(summary.reportsSent, 5);
    assert.equal(summary.reportsPerEvent, 2.5);
    assert.equal(summary.frames, 2);
    assert.equal(summary.maxFrameSeqJump, 1);
    assert.equal(summary.rttP50, 10);
    assert.equal(summary.rttP99, 10);
    assert.equal(summary.drainMs, null); // only computed for name === 'G3-fling'
    assert.equal(summary.server.recvToFirstOutputMsP50, null);
    assert.equal(summary.server.reportsInBatchMax, 0);
    assert.equal(summary.server.sampleCount, 0);
  });

  it('parseArgs refuses the primary CTM/Memda ports (3456/3457/3458) as a returned error, never process.exit', () => {
    for (const forbidden of [3456, 3457, 3458]) {
      const args = parseArgs(['--port', String(forbidden)]);
      assert.equal(args.port, forbidden);
      assert.match(args.error, /refusing port/);
    }
    const missing = parseArgs([]);
    assert.ok(missing.error, 'missing --port must be a returned error');
    const ok = parseArgs(['--port', '4200', '--create']);
    assert.equal(ok.error, null);
    assert.equal(ok.port, 4200);
    assert.equal(ok.create, true);
  });
});

// --- The action axis over the whole closed matrix ---
// The table below is the PRE-CHANGE action for
// every cell, captured by running this exact enumeration against unmodified code (96 cells =
// agentKind {codex, claude, shell} x screen {alt, normal} x mouse {proven, unproven} x exited
// {live, exited} x sign(deltaY) {up, down} x locale {parked, flow}). The change is exactly ONE cell:
// codex + alt screen + proven mouse + live + wheel-down + viewport following (not parked) -- CTM
// owns that wheel, so the action becomes 'swallow' instead of 'forward'. Every other cell must be
// byte-identical to the table (Claude, plain shells, exited sessions, an unproven mouse, a parked
// viewport and every wheel-up keep exactly today's action).
const PRE_CHANGE_ACTION_TABLE = {
  'codex|alt|mouse|exited|up|parked': 'noop',
  'codex|alt|mouse|exited|up|flow': 'forward',
  'codex|alt|mouse|exited|down|parked': 'noop',
  'codex|alt|mouse|exited|down|flow': 'forward',
  'codex|alt|mouse|live|up|parked': 'native-fallthrough',
  'codex|alt|mouse|live|up|flow': 'reader-enter',
  'codex|alt|mouse|live|down|parked': 'native-fallthrough',
  'codex|alt|mouse|live|down|flow': 'forward',
  'codex|alt|nomouse|exited|up|parked': 'noop',
  'codex|alt|nomouse|exited|up|flow': 'mouse-unknown',
  'codex|alt|nomouse|exited|down|parked': 'noop',
  'codex|alt|nomouse|exited|down|flow': 'mouse-unknown',
  'codex|alt|nomouse|live|up|parked': 'history-handoff',
  'codex|alt|nomouse|live|up|flow': 'native-fallthrough',
  'codex|alt|nomouse|live|down|parked': 'native-fallthrough',
  'codex|alt|nomouse|live|down|flow': 'mouse-unknown',
  'codex|normal|mouse|exited|up|parked': 'noop',
  'codex|normal|mouse|exited|up|flow': 'forward',
  'codex|normal|mouse|exited|down|parked': 'noop',
  'codex|normal|mouse|exited|down|flow': 'forward',
  'codex|normal|mouse|live|up|parked': 'history-handoff',
  'codex|normal|mouse|live|up|flow': 'native-fallthrough',
  'codex|normal|mouse|live|down|parked': 'native-fallthrough',
  'codex|normal|mouse|live|down|flow': 'forward',
  'codex|normal|nomouse|exited|up|parked': 'noop',
  'codex|normal|nomouse|exited|up|flow': 'noop',
  'codex|normal|nomouse|exited|down|parked': 'noop',
  'codex|normal|nomouse|exited|down|flow': 'noop',
  'codex|normal|nomouse|live|up|parked': 'history-handoff',
  'codex|normal|nomouse|live|up|flow': 'native-fallthrough',
  'codex|normal|nomouse|live|down|parked': 'native-fallthrough',
  'codex|normal|nomouse|live|down|flow': 'native-fallthrough',
  'claude|alt|mouse|exited|up|parked': 'noop',
  'claude|alt|mouse|exited|up|flow': 'forward',
  'claude|alt|mouse|exited|down|parked': 'noop',
  'claude|alt|mouse|exited|down|flow': 'forward',
  'claude|alt|mouse|live|up|parked': 'native-fallthrough',
  'claude|alt|mouse|live|up|flow': 'reader-enter',
  'claude|alt|mouse|live|down|parked': 'native-fallthrough',
  'claude|alt|mouse|live|down|flow': 'forward',
  'claude|alt|nomouse|exited|up|parked': 'noop',
  'claude|alt|nomouse|exited|up|flow': 'mouse-unknown',
  'claude|alt|nomouse|exited|down|parked': 'noop',
  'claude|alt|nomouse|exited|down|flow': 'mouse-unknown',
  'claude|alt|nomouse|live|up|parked': 'history-handoff',
  'claude|alt|nomouse|live|up|flow': 'native-fallthrough',
  'claude|alt|nomouse|live|down|parked': 'native-fallthrough',
  'claude|alt|nomouse|live|down|flow': 'mouse-unknown',
  'claude|normal|mouse|exited|up|parked': 'noop',
  'claude|normal|mouse|exited|up|flow': 'forward',
  'claude|normal|mouse|exited|down|parked': 'noop',
  'claude|normal|mouse|exited|down|flow': 'forward',
  'claude|normal|mouse|live|up|parked': 'history-handoff',
  'claude|normal|mouse|live|up|flow': 'native-fallthrough',
  'claude|normal|mouse|live|down|parked': 'native-fallthrough',
  'claude|normal|mouse|live|down|flow': 'native-fallthrough',
  'claude|normal|nomouse|exited|up|parked': 'noop',
  'claude|normal|nomouse|exited|up|flow': 'noop',
  'claude|normal|nomouse|exited|down|parked': 'noop',
  'claude|normal|nomouse|exited|down|flow': 'noop',
  'claude|normal|nomouse|live|up|parked': 'history-handoff',
  'claude|normal|nomouse|live|up|flow': 'native-fallthrough',
  'claude|normal|nomouse|live|down|parked': 'native-fallthrough',
  'claude|normal|nomouse|live|down|flow': 'native-fallthrough',
  'shell|alt|mouse|exited|up|parked': 'noop',
  'shell|alt|mouse|exited|up|flow': 'forward',
  'shell|alt|mouse|exited|down|parked': 'noop',
  'shell|alt|mouse|exited|down|flow': 'forward',
  'shell|alt|mouse|live|up|parked': 'native-fallthrough',
  'shell|alt|mouse|live|up|flow': 'reader-enter',
  'shell|alt|mouse|live|down|parked': 'native-fallthrough',
  'shell|alt|mouse|live|down|flow': 'forward',
  'shell|alt|nomouse|exited|up|parked': 'noop',
  'shell|alt|nomouse|exited|up|flow': 'mouse-unknown',
  'shell|alt|nomouse|exited|down|parked': 'noop',
  'shell|alt|nomouse|exited|down|flow': 'mouse-unknown',
  'shell|alt|nomouse|live|up|parked': 'history-handoff',
  'shell|alt|nomouse|live|up|flow': 'native-fallthrough',
  'shell|alt|nomouse|live|down|parked': 'native-fallthrough',
  'shell|alt|nomouse|live|down|flow': 'mouse-unknown',
  'shell|normal|mouse|exited|up|parked': 'noop',
  'shell|normal|mouse|exited|up|flow': 'forward',
  'shell|normal|mouse|exited|down|parked': 'noop',
  'shell|normal|mouse|exited|down|flow': 'forward',
  'shell|normal|mouse|live|up|parked': 'history-handoff',
  'shell|normal|mouse|live|up|flow': 'native-fallthrough',
  'shell|normal|mouse|live|down|parked': 'native-fallthrough',
  'shell|normal|mouse|live|down|flow': 'forward',
  'shell|normal|nomouse|exited|up|parked': 'noop',
  'shell|normal|nomouse|exited|up|flow': 'noop',
  'shell|normal|nomouse|exited|down|parked': 'noop',
  'shell|normal|nomouse|exited|down|flow': 'noop',
  'shell|normal|nomouse|live|up|parked': 'history-handoff',
  'shell|normal|nomouse|live|up|flow': 'native-fallthrough',
  'shell|normal|nomouse|live|down|parked': 'native-fallthrough',
  'shell|normal|nomouse|live|down|flow': 'native-fallthrough',
};
const D4_CHANGED_CELLS = { 'codex|alt|mouse|live|down|flow': 'swallow' };

function matrixCellFacts({ agentKind, alt, mouse, exited, sign, parked }, historyReader = true) {
  return wheelFacts({
    deltaY: sign,
    wheelStartViewportY: parked ? 0 : 10,
    bufferType: 'normal',
    baseY: 10,
    viewportY: parked ? 0 : 10,
    tuiAltScreen: alt,
    tuiAppMouse: mouse ? true : undefined,
    tuiMouseEnc: undefined,
    xtermProtocol: undefined,
    xtermEncoding: mouse ? 'sgr' : undefined,
    frameMouse: undefined,
    exited,
    agentKind: agentKind === 'shell' ? '' : agentKind,
    hasScrollback: true,
    // The reader-source capability. Defaults to true so the table above keeps pinning
    // the reader-capable (claude/codex) shapes; the axis test below sweeps the false value.
    historyReader,
  });
}

function forEachMatrixCell(fn) {
  for (const agentKind of ['codex', 'claude', 'shell']) {
    for (const alt of [true, false]) {
      for (const mouse of [true, false]) {
        for (const exited of [true, false]) {
          for (const sign of [-1, 1]) {
            for (const parked of [true, false]) {
              const cell = { agentKind, alt, mouse, exited, sign, parked };
              const key = `${agentKind}|${alt ? 'alt' : 'normal'}|${mouse ? 'mouse' : 'nomouse'}|${exited ? 'exited' : 'live'}|${sign < 0 ? 'up' : 'down'}|${parked ? 'parked' : 'flow'}`;
              fn(cell, key);
            }
          }
        }
      }
    }
  }
}

test('exactly the codex app-view wheel-down cell changes to "swallow" and nothing else', () => {
  const seen = new Set();
  const changed = [];
  forEachMatrixCell((cell, key) => {
    seen.add(key);
    const expected = PRE_CHANGE_ACTION_TABLE[key];
    assert.ok(expected, `cell ${key} is missing from the captured pre-change table`);
    const d = decideWheel(matrixCellFacts(cell), { terminalMouseState, terminalWheelRoute });
    if (d.action !== expected) changed.push({ key, expected, actual: d.action });
    assert.equal(
      d.action,
      D4_CHANGED_CELLS[key] || expected,
      `cell ${key}: expected ${D4_CHANGED_CELLS[key] || expected}, got ${d.action}`,
    );
    if (D4_CHANGED_CELLS[key]) {
      assert.equal(d.shouldForward, false, `${key}: a swallowed wheel is never forwarded`);
      assert.equal(d.codexOwnedDown, true, `${key}: codexOwnedDown`);
    } else {
      assert.equal(d.codexOwnedDown, false, `${key}: codexOwnedDown must only claim that cell`);
    }
  });
  assert.equal(seen.size, 96, 'the matrix enumeration is closed at 96 cells');
  assert.equal(Object.keys(PRE_CHANGE_ACTION_TABLE).length, 96, 'the captured table has one row per cell');
  assert.deepEqual(changed, [{ key: 'codex|alt|mouse|live|down|flow', expected: 'forward', actual: 'swallow' }],
    'exactly one cell changed, and it is the codex app-view wheel-down');
});

// --- The historyReader axis ---
// historyReader:true is the reader-capable set the server can answer
// (claude, codex) -- every such cell must equal the table above byte-for-byte (that is what the
// table already pins, since matrixCellFacts defaults historyReader to true). historyReader:false
// is a provider with NO reader source (opencode, gemini, shell, ...): the same facts must equal the
// table EXCEPT that 'reader-enter' -- opening a reader that would exit at once -- falls through to
// whatever the remaining chain yields ('forward' for the proven-mouse / live / wheel-up / following
// cell). claude + codex are modelled with the real value (true); the agentKind '' ("shell") column is
// checked with BOTH values, because the gate is a declared fact, not derived from agentKind.
test('the historyReader axis changes only no-source reader-enter cells, and only those', () => {
  const seen = new Set();
  let noReaderChanged = 0;
  forEachMatrixCell((cell, key) => {
    const readerExpected = D4_CHANGED_CELLS[key] || PRE_CHANGE_ACTION_TABLE[key];
    // claude/codex only ever carry their real capability; the '' (shell) column is swept both ways.
    const readerValues = cell.agentKind === 'shell' ? [true, false] : [true];
    for (const historyReader of readerValues) {
      const id = `${key}|historyReader:${historyReader}`;
      assert.ok(!seen.has(id), `duplicate matrix cell ${id}`);
      seen.add(id);
      const d = decideWheel(matrixCellFacts(cell, historyReader), { terminalMouseState, terminalWheelRoute });
      assert.equal(d.historyReader, historyReader, `${id}: the decision echoes the capability`);
      if (historyReader) {
        assert.equal(d.action, readerExpected, `${id}: a reader-capable provider is byte-identical to the table`);
      } else {
        const expected = readerExpected === 'reader-enter' ? 'forward' : readerExpected;
        if (expected !== readerExpected) noReaderChanged += 1;
        assert.equal(d.action, expected, `${id}: with no reader source, reader-enter falls through to forward`);
      }
    }
  });
  // Meta-assert (computed from the table, not from the loop above): the number of no-reader cells
  // that actually moved equals the number of cells whose reader-capable twin is 'reader-enter'. A
  // future edit that lets a no-source provider reach 'reader-enter' -- or that silently widens the
  // gate -- fails here.
  let readerEnterTwins = 0;
  for (const key of Object.keys(PRE_CHANGE_ACTION_TABLE)) {
    if (!key.startsWith('shell|')) continue; // only the no-reader column is swept with false
    if ((D4_CHANGED_CELLS[key] || PRE_CHANGE_ACTION_TABLE[key]) === 'reader-enter') readerEnterTwins += 1;
  }
  assert.equal(readerEnterTwins, 1, 'exactly one no-reader cell is a reader-enter cell in the table');
  assert.equal(noReaderChanged, readerEnterTwins,
    'only the reader-enter cell of a no-source provider may change, and it must move');
});
