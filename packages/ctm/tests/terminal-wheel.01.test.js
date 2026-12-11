'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  wheelFacts, decideWheel, createWheelGestureRecorder,
  createWheelSender, classifyClick, attachClickForwarder,
  wheelStepsForEvent, MAX_STEPS_PER_FRAME, DEFAULT_ROW_HEIGHT_PX,
} = require('../public/js/terminal-wheel');
const {
  terminalMouseState, terminalWheelRoute, altScreenWheelReport, altScreenClickReports,
} = require('../public/js/state-sync-client');
const { isPureMouseReportInput, countMouseReports, outputIsMouseProvoked, MOUSE_PROVOKED_OUTPUT_WINDOW_MS } = require('../public/js/mouse-input-class');
const { createWheelRttSampler } = require('../lib/wheel-rtt-sampler');
const deps = { terminalMouseState, terminalWheelRoute };
function decide(overrides) {
  const facts = wheelFacts({
    deltaY: -10,
    wheelStartViewportY: 0,
    bufferType: 'normal',
    baseY: 0,
    viewportY: 0,
    tuiAltScreen: false,
    frameMouse: undefined,
    tuiAppMouse: undefined,
    tuiMouseEnc: undefined,
    xtermProtocol: undefined,
    xtermEncoding: undefined,
    exited: false,
    agentKind: '',
    hasScrollback: false,
    ...overrides,
  });
  return decideWheel(facts, deps);
}
// --- Part B.2: wheel-rtt-sampler (server-side, pure, fake clock) ---

function makeSampler(overrides = {}) {
  let clock = 0;
  const recorded = [];
  const sampler = createWheelRttSampler({
    now: () => clock,
    record: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    minIntervalMs: 300,
    ...overrides,
  });
  return { sampler, recorded, advance: (ms) => { clock += ms; } };
}
// --- (replaces the mouse-provoked stamping tests) the client
// markOutputActivity no longer stamps ANY status evidence -- no Codex/provider running hold, no
// _lastAgentOutputAt, no output-driven list render. Bytes paint; the server ledger classifies agent vs
// viewer output (classifyPtyChunk) and sends the verdict row. The only surviving side effect is
// _lastOutputAt, the terminal's own write/geometry quiet clock. Extracted verbatim from runtime-16.js.
function _extractBraceBlock(source, startNeedle) {
  const start = source.indexOf(startNeedle);
  if (start < 0) throw new Error(`${startNeedle} not found`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated block for ${startNeedle}`);
}
function _loadMarkOutputActivity(deps) {
  const fs = require('node:fs'); const path = require('node:path');
  const runtime16 = fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-16.js'), 'utf8');
  const arrowSrc = _extractBraceBlock(runtime16, 'const markOutputActivity = (data, derivations) => {');
  const names = Object.keys(deps);
  const factory = new Function('s', 'msg', 'currentActiveSort', ...names,
    `${arrowSrc};\nreturn markOutputActivity;`);
  return (s, msg, currentActiveSort) => factory(s, msg, currentActiveSort, ...names.map((n) => deps[n]));
}
function _markOutputActivityHarness(overrides = {}) {
  const deps = Object.assign({
    window: {},
    _shouldSuppressClientUiRefreshOutput: () => false,
    _resumeStateForSession: () => null,
    _isClientActiveOutput: () => true,
    _isClientCodexStatusOnlyOutput: () => false,
    _clientAgentTypeForSession: () => 'claude',
  }, overrides);
  return { markOutputActivity: _loadMarkOutputActivity(deps) };
}
const DOM_DELTA_LINE = 1, DOM_DELTA_PAGE = 2;
// decideWheel is
// the pure extraction of the wheel listener's route/effect decision (public/index.html's
// screenEl.addEventListener('wheel', ...), moved to public/js/terminal-wheel.js). These cases pin
// TODAY's behavior; the normal-buffer scrollback shape changes (native/history-handoff -> forward).

test('decideWheel is pure: no thrown access to DOM/window globals given only plain facts', () => {
  assert.doesNotThrow(() => decide({}));
});
// alt-buffer proven-mouse shape: alternate buffer, baseY 0, claude, proven mouse (any/sgr) -> forward ROUTE
// (the wheelRoute fact), but wheel-UP over this exact appView shape
// opens the continuous reader on this tick instead of forwarding a mouse report -- action is
// now 'reader-enter', not 'forward'. `shouldForward` (the underlying "the app owns this wheel"
// fact) stays true; it is `action` that the reader-enter branch pre-empts (index.html's wheel
// listener checks `decision.action`, not `shouldForward`, to decide whether to build/send).
test('alternate buffer with a proven mouse: wheel-up opens the continuous reader, no dead-zone (alt-buffer proven-mouse shape)', () => {
  const d = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10, historyReader: true,
  });
  assert.equal(d.route, 'forward');
  assert.equal(d.mouseActive, true);
  assert.equal(d.providerOwnsWheel, true);
  assert.equal(d.parkedInLocalScrollback, false);
  assert.equal(d.shouldForward, true);
  assert.equal(d.readerEnterEligible, true);
  assert.equal(d.deadZoneEligible, false);
  assert.equal(d.action, 'reader-enter');
});
// normal-buffer scrollback shape: normal buffer, baseY 143 = viewportY 143 (at the bottom/following, the STUCK
// bug's live pre-scroll state -- scrollback exists but the viewport has not been scrolled off it),
// server-reported alt-screen, claude, proven mouse (any/sgr). The rule: the wheel follows the proven
// mouse claim, not baseY/agentKind/client
// buffer type. Wheel-UP over this appView shape now opens the continuous
// reader instead of forwarding (action 'reader-enter'); wheel-DOWN is unchanged (still 'forward',
// "Claude may have its own downward state; do not change it"). That still means no dead-zone/
// history-handoff eligibility either direction.
test('normal buffer with server-alt scrollback and a proven mouse: wheel-up opens the reader, wheel-down still forwards, no handoff, no dead-zone (normal-buffer scrollback shape)', () => {
  const up = decide({
    bufferType: 'normal', baseY: 143, viewportY: 143, wheelStartViewportY: 143,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10, historyReader: true,
  });
  assert.equal(up.route, 'forward');
  assert.equal(up.isAlt, true);
  assert.equal(up.mouseActive, true);
  assert.equal(up.providerOwnsWheel, true);
  assert.equal(up.parkedInLocalScrollback, false);
  assert.equal(up.shouldForward, true);
  assert.equal(up.readerEnterEligible, true);
  assert.equal(up.isNativeRoute, false);
  assert.equal(up.historyHandoffEligible, false);
  assert.equal(up.deadZoneEligible, false);
  assert.equal(up.action, 'reader-enter');

  const down = decide({
    bufferType: 'normal', baseY: 143, viewportY: 143, wheelStartViewportY: 143,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: 10, historyReader: true,
  });
  assert.equal(down.route, 'forward');
  assert.equal(down.shouldForward, true);
  assert.equal(down.readerEnterEligible, false, 'wheel-down never opens the reader');
  assert.equal(down.action, 'forward');
  assert.equal(down.historyHandoffEligible, false);
});
// Dedicated coverage for the new 'reader-enter' action -- the
// readerOpen:true short-circuit still wins over it (dominance, unchanged), a downward
// wheel or a non-appView session never gets it, and an exited session's wheel-up still
// forwards (there is no live screen left to snapshot into a continuous reader).
test("decideWheel returns action 'reader-enter' only for an appView wheel-up with the reader closed", () => {
  const appViewUp = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -3, readerOpen: false, historyReader: true,
  });
  assert.equal(appViewUp.action, 'reader-enter');
  assert.equal(appViewUp.readerEnterEligible, true);

  const readerAlreadyOpen = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -3, readerOpen: true, historyReader: true,
  });
  assert.equal(readerAlreadyOpen.action, 'reader', 'readerOpen dominates reader-enter too');

  const appViewDown = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: 3, historyReader: true,
  });
  assert.equal(appViewDown.action, 'forward');
  assert.equal(appViewDown.readerEnterEligible, false);

  const notAppView = decide({
    bufferType: 'normal', baseY: 20, viewportY: 20, wheelStartViewportY: 20,
    tuiAltScreen: false, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: false,
    deltaY: -10, historyReader: true,
  });
  assert.equal(notAppView.readerEnterEligible, false);
  assert.notEqual(notAppView.action, 'reader-enter');

  const exitedAppView = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false, exited: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10, historyReader: true,
  });
  assert.equal(exitedAppView.readerEnterEligible, false, 'an exited session has no live screen to snapshot');
  assert.equal(exitedAppView.action, 'forward');
});
// The
// continuous reader opens ONLY for a provider whose history CTM owns (historyReader === true:
// claude/codex). An OpenCode-like pane -- agentKind '' , so neither the codex nor any other
// provider arm matches -- on the alternate buffer with a proven mouse, wheel-up, live, must FORWARD
// its wheel to the app. Before this change the same facts returned 'reader-enter', the reader found no
// source and exited (source-missing), and the wheel was never sent. The same facts with
// historyReader:true keep today's 'reader-enter'.
test('reader entry is gated on the historyReader capability', () => {
  const opencodeLike = {
    bufferType: 'alternate', baseY: 0, viewportY: 0, wheelStartViewportY: 0,
    agentKind: '', hasScrollback: false, exited: false, readerOpen: false,
    tuiAppMouse: true, xtermEncoding: 'sgr', deltaY: -10,
  };
  // No reader source -> forward (the app owns its own wheel).
  const noReader = decide({ ...opencodeLike, historyReader: false });
  assert.equal(noReader.action, 'forward');
  assert.equal(noReader.shouldForward, true);
  assert.equal(noReader.readerEnterEligible, false);
  assert.equal(noReader.historyReader, false);
  // A missing fact is the same as false (fail closed -- no reader source assumed).
  assert.equal(decide({ ...opencodeLike }).action, 'forward');

  // A reader-capable provider is unchanged -> reader-enter.
  const withReader = decide({ ...opencodeLike, historyReader: true });
  assert.equal(withReader.action, 'reader-enter');
  assert.equal(withReader.shouldForward, true);
  assert.equal(withReader.readerEnterEligible, true);
  assert.equal(withReader.historyReader, true);
});
// Codex with local scrollback (composed `> prompt` history): route is 'native' (wheel-up climbs the
// local scrollback), not mid-scrollback so no history-handoff.
test('codex local history: normal buffer with scrollback, mid-scroll, wheel-up -> native, not at the top', () => {
  const d = decide({
    bufferType: 'normal', baseY: 20, viewportY: 10, wheelStartViewportY: 10,
    tuiAltScreen: true, agentKind: 'codex', hasScrollback: true,
    tuiAppMouse: true,
    deltaY: -10,
  });
  assert.equal(d.codexLocalHistory, true);
  assert.equal(d.route, 'native');
  assert.equal(d.historyHandoffEligible, false);
  assert.equal(d.action, 'native-fallthrough');
});
// Claude local scrollback (composed transcript), analogous to codexLocalHistory.
test('claude local scrollback flag is set alongside codexLocalHistory being false', () => {
  const d = decide({
    bufferType: 'normal', baseY: 20, viewportY: 10, wheelStartViewportY: 10,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: true,
    deltaY: -10,
  });
  assert.equal(d.claudeLocalScrollback, true);
  assert.equal(d.codexLocalHistory, false);
});
// Parked in local scrollback: normal buffer, server still reports alt, but the client viewport is
// behind baseY (a scrollbar drag up). The wheel is handled locally, never forwarded.
test('parked in local scrollback: wheel-down below baseY does not forward and is not mouse-unknown', () => {
  const d = decide({
    bufferType: 'normal', baseY: 10, viewportY: 5, wheelStartViewportY: 5,
    tuiAltScreen: true, agentKind: '', hasScrollback: true,
    tuiAppMouse: true,
    deltaY: 10,
  });
  assert.equal(d.parkedInLocalScrollback, true);
  assert.equal(d.shouldForward, false);
  assert.equal(d.mouseUnknown, false);
});
// The only exception: a scrollbar-parked app-mouse alt-screen session stays 'native' (scrolls
// locally to its edges) and NEVER hands off, even at the top of the parked scrollback (wheelStartViewportY
// <= 0) where the (non-parked) normal-buffer scrollback shape above now forwards instead.
test('scrollbar-parked app-mouse alt-screen session: native, never a hand-off, even at the parked top', () => {
  const midScroll = decide({
    bufferType: 'normal', baseY: 10, viewportY: 5, wheelStartViewportY: 5,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10,
  });
  assert.equal(midScroll.parkedInLocalScrollback, true);
  assert.equal(midScroll.route, 'native');
  assert.equal(midScroll.shouldForward, false);
  assert.equal(midScroll.historyHandoffEligible, false);
  assert.equal(midScroll.action, 'native-fallthrough');

  const parkedAtTop = decide({
    bufferType: 'normal', baseY: 10, viewportY: 1, wheelStartViewportY: 0,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10,
  });
  assert.equal(parkedAtTop.parkedInLocalScrollback, true);
  assert.equal(parkedAtTop.route, 'native');
  assert.equal(parkedAtTop.historyHandoffEligible, false, 'a parked viewport never hands off, even at wheelStartViewportY <= 0');
});
// REGRESSION GUARD: the exception removes the row-0 hand-off ONLY for a mouse-claiming alt-screen session
// (appMouse && isAlt). A plain shell or classic Claude (no alt screen, no proven app mouse) scrolled
// to the top of its OWN local scrollback is the native-first shape: parkedInLocalScrollback is TRUE
// for that shape too (viewportY < baseY at viewportY 0), but it must still hand off to the durable
// archive, byte-identical to HEAD.
test('plain shell, no app mouse, no alt: row-0 wheel-up still hands off to the archive (HEAD-unchanged, NOT the exception)', () => {
  const d = decide({
    bufferType: 'normal', baseY: 50, viewportY: 0, wheelStartViewportY: 0,
    tuiAltScreen: false, agentKind: '', hasScrollback: true,
    tuiAppMouse: false,
    deltaY: -10,
  });
  assert.equal(d.parkedInLocalScrollback, true, 'viewportY 0 < baseY 50 is still "parked" by the raw flag');
  assert.equal(d.isAlt, false);
  assert.equal(d.mouseActive, false);
  assert.equal(d.route, 'native');
  assert.equal(d.isNativeRoute, true);
  assert.equal(d.historyHandoffEligible, true, 'not appMouse && isAlt -- the exception must not apply here');
  assert.equal(d.action, 'history-handoff');
});
// Same shape but codex/claude with tracking claimed via tuiAltScreen (isAlt true) and NO proven
// mouse (tuiAppMouse undefined/false): mouse-unknown, not the exception either -- but this
// exercises isAlt true with parkedInLocalScrollback true and appMouse false, the other half of the
// "must be BOTH true" gate.
test('isAlt true but no proven app mouse: parkedInLocalScrollback true does not by itself block the hand-off gate', () => {
  const d = decide({
    bufferType: 'normal', baseY: 50, viewportY: 0, wheelStartViewportY: 0,
    tuiAltScreen: true, agentKind: 'claude', hasScrollback: true,
    tuiAppMouse: false,
    deltaY: -10,
  });
  assert.equal(d.parkedInLocalScrollback, true);
  assert.equal(d.mouseActive, false);
  assert.equal(d.isAlt, true);
  assert.equal(d.route, 'native');
  assert.equal(d.historyHandoffEligible, true, 'appMouse is false, so the exception (appMouse && isAlt) does not apply');
});
// REGRESSION GUARD (sweep): for every cell that is NOT (appMouse && isAlt), historyHandoffEligible
// must equal HEAD's own formula verbatim -- `isNativeRoute && hasScrollback && deltaY < 0 &&
// wheelStartViewportY <= 0` -- with NO extra exclusion (not parkedInLocalScrollback, not anything
// else). This is what a `&& !parkedInLocalScrollback` regression breaks silently:
// it disables the row-0 archive hand-off for every plain-shell/classic-Claude/codex-tracking-none
// session scrolled to the top of its own local scrollback, not just app-owned ones.
test('sweep: historyHandoffEligible === HEAD formula for every cell that is NOT (appMouse && isAlt)', () => {
  let sampled = 0;
  for (const bufferType of ['normal', 'alternate']) {
    for (const tuiAltScreen of [false, true]) {
      for (const tuiAppMouse of [false, true, undefined]) {
        for (const agentKind of ['', 'codex', 'claude']) {
          for (const baseY of [0, 50]) {
            for (const viewportY of [0, 5, 50]) {
              for (const wheelStartViewportY of [0, 5, 50]) {
                for (const deltaY of [-10, 10]) {
                  const hasScrollback = baseY > 0;
                  const facts = {
                    bufferType, baseY, viewportY, wheelStartViewportY, tuiAltScreen, tuiAppMouse,
                    xtermEncoding: tuiAppMouse ? 'sgr' : undefined, agentKind, hasScrollback, deltaY,
                  };
                  const d = decide(facts);
                  // Skip the exception cell itself: that shape is covered by its own tests above
                  // and is the one case this formula is NOT expected to match HEAD on.
                  if (d.mouseActive && d.isAlt) continue;
                  sampled += 1;
                  const headFormula = d.isNativeRoute && hasScrollback
                    && deltaY < 0 && wheelStartViewportY <= 0;
                  assert.equal(
                    d.historyHandoffEligible, headFormula,
                    `${JSON.stringify(facts)} -> historyHandoffEligible ${d.historyHandoffEligible}, HEAD formula ${headFormula}`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(sampled > 0, 'the sweep must actually exercise cells outside that table');
});
// readerOpen dominates every other
// fact -- reuse the exact same matrix sweep above, but with readerOpen:true, and assert the
// ONLY possible outcome is action 'reader' (native route, preventDefault, no send).
test('readerOpen:true is action "reader" for every row of the historyHandoffEligible matrix', () => {
  let sampled = 0;
  for (const bufferType of ['normal', 'alternate']) {
    for (const tuiAltScreen of [false, true]) {
      for (const tuiAppMouse of [false, true, undefined]) {
        for (const agentKind of ['', 'codex', 'claude']) {
          for (const baseY of [0, 50]) {
            for (const viewportY of [0, 5, 50]) {
              for (const wheelStartViewportY of [0, 5, 50]) {
                for (const deltaY of [-10, 10]) {
                  const hasScrollback = baseY > 0;
                  const facts = {
                    bufferType, baseY, viewportY, wheelStartViewportY, tuiAltScreen, tuiAppMouse,
                    xtermEncoding: tuiAppMouse ? 'sgr' : undefined, agentKind, hasScrollback, deltaY,
                    readerOpen: true,
                  };
                  const d = decide(facts);
                  sampled += 1;
                  assert.equal(d.action, 'reader', `${JSON.stringify(facts)} -> action ${d.action}`);
                  assert.equal(d.route, 'native');
                  assert.equal(d.preventNoScrollbackNativeOrSnapshot, true);
                  assert.equal(d.shouldForward, false);
                  assert.equal(d.nativeDelegate, false);
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(sampled > 0, 'the sweep must actually exercise readerOpen cells');
});
// Exited session: terminalWheelRoute rule 1 forces 'forward' regardless of other facts.
test('exited session always routes forward', () => {
  const d = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: 'claude', hasScrollback: false, exited: true,
    tuiAppMouse: true, xtermEncoding: 'sgr',
    deltaY: -10,
  });
  assert.equal(d.route, 'forward');
  assert.equal(d.providerOwnsWheel, true);
});
// Mouse-unknown: alt-screen surface with no proven mouse mode. Fails closed -- nothing forwarded,
// nothing scrolled locally.
test('mouse-unknown: alt-screen surface with no proven mouse forwards nothing', () => {
  const d = decide({
    bufferType: 'alternate', baseY: 0, viewportY: 0,
    agentKind: '', hasScrollback: false,
    tuiAppMouse: undefined, xtermProtocol: undefined,
    deltaY: -10,
  });
  assert.equal(d.mouseActive, false);
  assert.equal(d.isAlt, true);
  assert.equal(d.mouseUnknown, true);
  assert.equal(d.action, 'mouse-unknown');
});
// Dead-zone eligible: no scrollback, wheel-up, non-alt non-mouse surface with no agent history to
// request a snapshot for -- 'forward' is still the route (rule 6), but the dead-zone snapshot
// attempt (owned by the listener, not decideWheel) is what the outer `!hasScrollback` branch covers.
test('no scrollback, wheel-up, no agent kind: forwards (rule 6), not dead-zone (no composed history to seed)', () => {
  const d = decide({
    bufferType: 'normal', baseY: 0, viewportY: 0,
    agentKind: '', hasScrollback: false,
    deltaY: -10,
  });
  assert.equal(d.route, 'forward');
  assert.equal(d.deadZoneEligible, true);
});
test('native-delegate: route native with a real xterm mouse protocol active', () => {
  const d = decide({
    bufferType: 'normal', baseY: 5, viewportY: 5, wheelStartViewportY: 5,
    agentKind: '', hasScrollback: true,
    xtermProtocol: 'VT200',
    deltaY: -10,
  });
  assert.equal(d.route, 'native');
  assert.equal(d.nativeDelegate, true);
});
test('preventNoScrollbackNativeOrSnapshot: no scrollback + native or snapshot-request route', () => {
  const snap = decide({
    bufferType: 'normal', baseY: 0, viewportY: 0,
    agentKind: 'codex', hasScrollback: false,
    deltaY: -10,
  });
  assert.equal(snap.route, 'snapshot-request');
  assert.equal(snap.preventNoScrollbackNativeOrSnapshot, true);
});
test('normal Claude composer isolation uses the real wheel facts for every mouse authority shape', () => {
  for (const frameMouse of [undefined, { tracking: 'vt200', encoding: 'sgr' }, { tracking: 'none', encoding: 'sgr' }]) {
    for (const baseY of [0, 5]) {
      for (const deltaY of [-10, 10]) {
        const d = decide({
          bufferType: 'normal', baseY, viewportY: baseY, wheelStartViewportY: baseY,
          agentKind: 'claude', hasScrollback: baseY > 0, deltaY,
          frameMouse, tuiAppMouse: true, xtermProtocol: 'VT200', xtermEncoding: 'SGR',
        });
        assert.equal(d.route, 'native', JSON.stringify({ frameMouse, baseY, deltaY }));
        assert.equal(d.nativeDelegate, true, JSON.stringify({ frameMouse, baseY, deltaY }));
        assert.equal(d.shouldForward, false, JSON.stringify({ frameMouse, baseY, deltaY }));
        assert.equal(d.preventNoScrollbackNativeOrSnapshot, baseY === 0, JSON.stringify({ frameMouse, baseY, deltaY }));
      }
    }
  }
});
test('decideWheel never returns a thrown error when deps are missing (defensive default)', () => {
  const facts = wheelFacts({
    deltaY: -10, wheelStartViewportY: 0, bufferType: 'normal', baseY: 0, viewportY: 0,
    tuiAltScreen: false, exited: false, agentKind: '', hasScrollback: false,
  });
  const d = decideWheel(facts, {});
  assert.equal(d.route, null);
  assert.equal(typeof d.action, 'string');
});
// --- Part B: gesture recorder (fake clock; no real-time waits) ---

test('createWheelGestureRecorder: aggregates events into one emit per gesture, ends on idle', () => {
  let clock = 0;
  const now = () => clock;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  // reportsSent is counted ONLY via noteReportsSent now (the forwarder's send callback),
  // decoupled from record()'s per-event details -- record() no longer accepts a reportsSent field.
  recorder.record('forward', { bufferType: 'alternate', baseY: 0, appMouse: true, isAlt: true });
  recorder.noteReportsSent(1);
  clock += 50;
  recorder.record('forward', {});
  recorder.noteReportsSent(1);
  assert.equal(emitted.length, 0, 'no emit before idle timeout fires');

  // Advance the fake clock past idleMs and fire the pending timer (simulating the idle callback).
  clock += 300;
  const pending = timers.slice();
  for (const t of pending) t.fn();

  assert.equal(emitted.length, 1);
  const msg = emitted[0];
  assert.equal(msg.type, 'client-diag');
  assert.equal(msg.event, 'wheel-gesture-summary');
  assert.equal(msg.details.events, 2);
  assert.equal(msg.details.routes.forward, 2);
  assert.equal(msg.details.reportsSent, 2);
  assert.equal(msg.details.reportsPerEvent, 1);
  assert.equal(msg.details.bufferType, 'alternate');
});
test('createWheelGestureRecorder: reportsPerEvent is reportsSent/events rounded to 2 decimals, 0 when events is 0', () => {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.record('forward', {});
  recorder.record('forward', {});
  recorder.record('forward', {});
  recorder.noteReportsSent(1);
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.events, 3);
  assert.equal(emitted[0].details.reportsSent, 1);
  assert.equal(emitted[0].details.reportsPerEvent, 0.33);
});
test('createWheelGestureRecorder: rttP50/rttP99 computed from send->applied pairs', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  recorder.record('forward', {});
  recorder.noteSendAt(clock);
  clock += 20;
  recorder.noteApplied(clock);

  recorder.record('forward', {});
  recorder.noteSendAt(clock);
  clock += 40;
  recorder.noteApplied(clock);

  clock += 300;
  for (const t of timers.slice()) t.fn();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.rttP50, 20);
  assert.equal(emitted[0].details.rttP99, 40);
});
// rttP95 sits alongside rttP50/rttP99, strictly between them for a
// spread-out 20-sample gesture (terminal-history-viewport.js's history-scroll-latency reads it).
test('createWheelGestureRecorder: rttP95 is present and lies between rttP50 and rttP99 for a 20-sample gesture', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  for (let i = 1; i <= 20; i += 1) {
    recorder.record('forward', {});
    recorder.noteSendAt(clock);
    clock += i; // rtts: 1, 2, ..., 20ms -- a real spread, not a degenerate single value
    recorder.noteApplied(clock);
  }

  clock += 300;
  for (const t of timers.slice()) t.fn();

  assert.equal(emitted.length, 1);
  const { rttP50, rttP95, rttP99 } = emitted[0].details;
  assert.equal(typeof rttP95, 'number');
  assert.ok(rttP50 <= rttP95 && rttP95 <= rttP99, `expected rttP50 <= rttP95 <= rttP99, got ${rttP50} <= ${rttP95} <= ${rttP99}`);
  assert.ok(rttP50 < rttP99, 'sanity: the 20-sample spread is not degenerate');
});
test('createWheelGestureRecorder: a new gesture starts after the idle gap ends the previous one', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  recorder.record('forward', {});
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.events, 1);

  recorder.record('native', {});
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].details.events, 1);
  assert.equal(emitted[1].details.routes.native, 1);
});
// noteEvent feeds
// the delta/steps/mode measurement fields into the gesture rollup.
test('createWheelGestureRecorder: noteEvent samples feed deltaPxP50/P95, stepsPerEventP95, and the dominant deltaMode', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  recorder.noteEvent({ deltaPx: 10, deltaMode: 0, steps: 1 });
  recorder.noteEvent({ deltaPx: 20, deltaMode: 0, steps: 1 });
  recorder.noteEvent({ deltaPx: 100, deltaMode: 0, steps: 6 });

  clock += 300;
  for (const t of timers.slice()) t.fn();

  assert.equal(emitted.length, 1);
  const d = emitted[0].details;
  assert.equal(typeof d.deltaPxP50, 'number');
  assert.equal(typeof d.deltaPxP95, 'number');
  assert.ok(d.deltaPxP50 > 0, 'deltaPxP50 should be positive given non-zero samples');
  assert.ok(d.deltaPxP95 >= d.deltaPxP50, 'P95 should be at least P50');
  assert.equal(d.stepsPerEventP95, 6);
  assert.equal(d.deltaMode, 0, 'the only deltaMode seen (0/PIXEL) is dominant');
});
// Wheel events the OPEN reader's native scroller consumed are sampled
// with route 'reader' (deltaPx recorded, steps 0) and counted as readerEvents in the rollup.
test('createWheelGestureRecorder: noteEvent({route:"reader"}) counts readerEvents and samples deltaPx with steps 0; other events do not count', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.noteEvent({ deltaPx: 600, deltaMode: 0, steps: 0, route: 'reader' });
  recorder.noteEvent({ deltaPx: 600, deltaMode: 0, steps: 0, route: 'reader' });
  recorder.noteEvent({ deltaPx: 40, deltaMode: 0, steps: 2 });
  clock += 300;
  for (const t of timers.slice()) t.fn();
  const d = emitted[0].details;
  assert.equal(d.readerEvents, 2);
  assert.equal(d.deltaPxP95, 600);
  assert.equal(d.stepsPerEventP95, 2, 'the forwarded event still reports its steps; the reader events report 0');
  // A gesture with no reader events reports 0 (not undefined).
  recorder.noteEvent({ deltaPx: 10, deltaMode: 0, steps: 1 });
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted[1].details.readerEvents, 0);
});
test('createWheelGestureRecorder: deltaMode is -1 when a gesture has no noteEvent samples', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  recorder.record('forward', {});
  clock += 300;
  for (const t of timers.slice()) t.fn();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.deltaMode, -1);
  assert.equal(emitted[0].details.deltaPxP50, 0);
  assert.equal(emitted[0].details.stepsPerEventP95, 0);
});
test('createWheelGestureRecorder: droppedSteps is per-gesture -- a gesture that dropped 24 then a later gesture with no new drops reports 0', () => {
  let clock = 0;
  const timers = [];
  const emitted = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });

  // First gesture: the sender's cumulative dropped counter goes from 0 -> 24 within this gesture.
  recorder.noteEvent({ deltaPx: 500, deltaMode: 0, steps: 16 });
  recorder.noteDroppedSteps(0);
  recorder.noteDroppedSteps(24);
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.droppedSteps, 24);

  // Second gesture: the cumulative counter starts at 24 and never grows -- 0 NEW drops this gesture.
  recorder.noteEvent({ deltaPx: 10, deltaMode: 0, steps: 1 });
  recorder.noteDroppedSteps(24);
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].details.droppedSteps, 0);
});
// --- Part B.2: mouse-input-class (report-only classifier, reused here) ---
// Encodings mirror public/js/state-sync-client.js altScreenWheelInput's output exactly
// (SGR/urxvt/x10): this classifier's job is to recognize a raw PTY-input string the client's
// wheel encoder could have produced -- and nothing else (a mixed batch, a keystroke) is a
// false positive.

test('mouse-input-class: SGR (DECSET 1006) single report is a pure mouse report', () => {
  assert.equal(isPureMouseReportInput('\x1b[<64;12;3M'), true);
  assert.equal(isPureMouseReportInput('\x1b[<65;1;1m'), true);
});
test('mouse-input-class: SGR multiple reports concatenated (a batch) are still pure', () => {
  assert.equal(isPureMouseReportInput('\x1b[<64;12;3M\x1b[<64;12;3M\x1b[<64;12;3M'), true);
});
test('mouse-input-class: urxvt (DECSET 1015) report is a pure mouse report', () => {
  assert.equal(isPureMouseReportInput('\x1b[96;12;3M'), true);
  assert.equal(isPureMouseReportInput('\x1b[96;12;3M\x1b[97;12;3M'), true);
});
test('mouse-input-class: x10 byte-form report is a pure mouse report', () => {
  // ESC [ M <32+btn><32+col><32+row> -- three raw bytes after 'M', not necessarily printable.
  const one = '\x1b[M' + String.fromCharCode(96) + String.fromCharCode(44) + String.fromCharCode(35);
  assert.equal(isPureMouseReportInput(one), true);
  assert.equal(isPureMouseReportInput(one + one), true);
});
test('mouse-input-class: a mixed batch (mouse report + keystroke) is NOT pure', () => {
  assert.equal(isPureMouseReportInput('\x1b[<64;12;3Ma'), false);
  assert.equal(isPureMouseReportInput('a\x1b[<64;12;3M'), false);
});
test('mouse-input-class: a plain keystroke or arbitrary text is not a mouse report', () => {
  assert.equal(isPureMouseReportInput('a'), false);
  assert.equal(isPureMouseReportInput('\r'), false);
  assert.equal(isPureMouseReportInput('\x1b[A'), false); // cursor-up, not a mouse report
});
test('mouse-input-class: encodings never cross-match each other\'s pattern', () => {
  assert.equal(isPureMouseReportInput('\x1b[64;12;3M'), true); // valid urxvt shape
  assert.equal(isPureMouseReportInput('\x1b[<64;12;3'), false); // missing trailing M/m
});
test('mouse-input-class: empty or non-string input is never classified as a mouse report', () => {
  assert.equal(isPureMouseReportInput(''), false);
  assert.equal(isPureMouseReportInput(undefined), false);
  assert.equal(isPureMouseReportInput(null), false);
  assert.equal(isPureMouseReportInput(123), false);
});
// --- Part B.1: countMouseReports (report-only counter for wheel-gesture-summary) ---

test('countMouseReports: counts SGR reports in a batch', () => {
  assert.equal(countMouseReports('\x1b[<64;12;3M'), 1);
  assert.equal(countMouseReports('\x1b[<64;12;3M\x1b[<64;12;3M\x1b[<64;12;3M'), 3);
});
test('countMouseReports: counts urxvt and x10 reports too', () => {
  assert.equal(countMouseReports('\x1b[96;12;3M\x1b[97;12;3M'), 2);
  const one = '\x1b[M' + String.fromCharCode(96) + String.fromCharCode(44) + String.fromCharCode(35);
  assert.equal(countMouseReports(one + one), 2);
});
test('countMouseReports: zero for empty/non-string/no-report input', () => {
  assert.equal(countMouseReports(''), 0);
  assert.equal(countMouseReports(undefined), 0);
  assert.equal(countMouseReports(null), 0);
  assert.equal(countMouseReports('a'), 0);
});
test('wheel-rtt-sampler: pure mouse-report input then output records recvToFirstOutputMs', () => {
  const { sampler, recorded, advance } = makeSampler();
  sampler.onInput('s1', '\x1b[<64;12;3M');
  advance(25);
  sampler.onOutput('s1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].event, 'wheel-rtt-split');
  assert.equal(recorded[0].sessionId, 's1');
  assert.equal(recorded[0].details.recvToFirstOutputMs, 25);
  assert.equal(recorded[0].details.reportsInBatch, 1);
});
test('wheel-rtt-sampler: onInput ignores non-mouse-report input (a keystroke)', () => {
  const { sampler, recorded } = makeSampler();
  sampler.onInput('s1', 'a');
  sampler.onOutput('s1');
  assert.equal(recorded.length, 0);
});
test('wheel-rtt-sampler: onOutput with no pending sample is a no-op', () => {
  const { sampler, recorded } = makeSampler();
  sampler.onOutput('s1');
  assert.equal(recorded.length, 0);
});
test('wheel-rtt-sampler: a second onInput before minIntervalMs elapses does not start a new sample', () => {
  const { sampler, recorded, advance } = makeSampler();
  sampler.onInput('s1', '\x1b[<64;12;3M');
  advance(10);
  sampler.onOutput('s1'); // consumes the first sample
  advance(50); // well under minIntervalMs (300) since the first sample started
  sampler.onInput('s1', '\x1b[<64;12;3M'); // throttled: no new sample armed
  advance(10);
  sampler.onOutput('s1');
  assert.equal(recorded.length, 1, 'only the first onInput/onOutput pair recorded');
});
test('wheel-rtt-sampler: a sample already pending for a session is not replaced by a second onInput', () => {
  const { sampler, recorded, advance } = makeSampler();
  sampler.onInput('s1', '\x1b[<64;12;3M\x1b[<64;12;3M');
  advance(5);
  sampler.onInput('s1', '\x1b[96;12;3M'); // ignored -- one already pending
  advance(20);
  sampler.onOutput('s1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].details.recvToFirstOutputMs, 25, 'timed from the FIRST onInput, not the second');
  assert.equal(recorded[0].details.reportsInBatch, 2, 'reportsInBatch is from the first (kept) sample');
});
test('wheel-rtt-sampler: sessions are sampled independently', () => {
  const { sampler, recorded, advance } = makeSampler();
  sampler.onInput('s1', '\x1b[<64;12;3M');
  advance(5);
  sampler.onInput('s2', '\x1b[<64;12;3M');
  advance(10);
  sampler.onOutput('s2');
  advance(10);
  sampler.onOutput('s1');
  assert.equal(recorded.length, 2);
  assert.equal(recorded.find(r => r.sessionId === 's2').details.recvToFirstOutputMs, 10);
  assert.equal(recorded.find(r => r.sessionId === 's1').details.recvToFirstOutputMs, 25);
});
test('wheel-rtt-sampler: bounded memory -- evicts the oldest pending sample beyond maxPending', () => {
  const { sampler, recorded } = makeSampler({ maxPending: 2 });
  sampler.onInput('a', '\x1b[<64;12;3M');
  sampler.onInput('b', '\x1b[<64;12;3M');
  sampler.onInput('c', '\x1b[<64;12;3M'); // evicts 'a' (oldest)
  sampler.onOutput('a');
  sampler.onOutput('b');
  sampler.onOutput('c');
  assert.equal(recorded.length, 2, 'the evicted session never records');
  assert.deepEqual(recorded.map(r => r.sessionId).sort(), ['b', 'c']);
});
test('wheel-rtt-sampler: onInput/onOutput never throw on an empty or missing sessionId', () => {
  const { sampler } = makeSampler();
  assert.doesNotThrow(() => sampler.onInput('', 'x'));
  assert.doesNotThrow(() => sampler.onInput(undefined, '\x1b[<64;12;3M'));
  assert.doesNotThrow(() => sampler.onOutput(''));
  assert.doesNotThrow(() => sampler.onOutput(undefined));
});
test('mouse-input-class: exposes MouseInputClass on the global object when loaded as a browser script (no module system)', () => {
  const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/mouse-input-class.js'), 'utf8'), sandbox);
  assert.strictEqual(typeof sandbox.MouseInputClass.isPureMouseReportInput, 'function');
});
// outputIsMouseProvoked truth table -- a scroll repaint is not work. ---

test('outputIsMouseProvoked: no mouse input ever seen -> false', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 0, lastNonMouseInputAtMs: 0, nowMs: 1_000 }), false);
});
test('outputIsMouseProvoked: mouse input then output inside the window -> true', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 0, nowMs: 1_000 + MOUSE_PROVOKED_OUTPUT_WINDOW_MS - 1 }), true);
});
test('outputIsMouseProvoked: mouse input then output AT/OUTSIDE the window -> false', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 0, nowMs: 1_000 + MOUSE_PROVOKED_OUTPUT_WINDOW_MS }), false);
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 0, nowMs: 1_000 + MOUSE_PROVOKED_OUTPUT_WINDOW_MS + 500 }), false);
});
test('outputIsMouseProvoked: non-mouse input AFTER the mouse input cancels mouse-provoked (real work wins)', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 1_050, nowMs: 1_100 }), false);
});
test('outputIsMouseProvoked: equal timestamps (mouse and non-mouse stamped in the same tick) -> mouse still wins', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 1_000, nowMs: 1_100 }), true);
});
test('outputIsMouseProvoked: non-mouse input BEFORE the mouse input does not cancel it', () => {
  assert.equal(outputIsMouseProvoked({ lastMouseInputAtMs: 1_000, lastNonMouseInputAtMs: 900, nowMs: 1_100 }), true);
});
test('outputIsMouseProvoked: defaults are non-provoking (missing fields)', () => {
  assert.equal(outputIsMouseProvoked({}), false);
  assert.equal(outputIsMouseProvoked(), false);
});
test('markOutputActivity: output never stamps status evidence, whatever the input history (mouse, keystroke, none)', () => {
  const NOW = 10_000;
  const cases = [
    { _lastMouseInputAt: NOW - 100, _lastNonMouseInputAt: 0 },
    { _lastMouseInputAt: NOW - 200, _lastNonMouseInputAt: NOW - 50 },
    { _lastMouseInputAt: 0, _lastNonMouseInputAt: 0 },
  ];
  for (const input of cases) {
    const { markOutputActivity } = _markOutputActivityHarness();
    const s = { _waitingForInput: false, ...input };
    const msg = { id: 'sess1', codexNativeSkillRedraw: false };
    const dateNowSpy = Date.now;
    Date.now = () => NOW;
    try {
      markOutputActivity(s, msg, 'by_activity')('x'.repeat(200), {});
    } finally { Date.now = dateNowSpy; }
    assert.equal(s._lastAgentOutputAt, undefined, 'no client-side agent-output clock');
    assert.equal(s._codexRunningHoldUntil, undefined, 'no Codex running hold');
    assert.equal(s._providerRunningHoldUntil, undefined, 'no provider running hold');
    assert.equal(s._lastOutputAt, NOW, 'the terminal write/geometry quiet clock still advances');
  }
});
test('markOutputActivity: suppressed ui-refresh output does not even advance the quiet clock', () => {
  const { markOutputActivity } = _markOutputActivityHarness({ _shouldSuppressClientUiRefreshOutput: () => true });
  const s = { _waitingForInput: false };
  const suppressed = markOutputActivity(s, { id: 'sess1' }, 'by_activity')('x'.repeat(200), {});
  assert.equal(suppressed, true);
  assert.equal(s._lastOutputAt, undefined);
});
test('_noteClientInputRecency stamps only accepted sends, mouse and non-mouse on separate clocks', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const runtime07 = fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-07.js'), 'utf8');
  const note = new Function(`${_extractBraceBlock(runtime07, 'function _noteClientInputRecency(')}\nreturn _noteClientInputRecency;`)();
  const s = {};
  note(s, 'mouse', true, 100);
  assert.equal(s._lastMouseInputAt, 100);
  assert.equal(s._lastNonMouseInputAt, undefined);
  note(s, 'key', true, 200);
  assert.equal(s._lastNonMouseInputAt, 200);
  assert.equal(s._lastMouseInputAt, 100);
  note(s, undefined, true, 250);
  assert.equal(s._lastNonMouseInputAt, 250, 'an input with no kind is non-mouse');
  note(s, 'mouse', false, 300);
  assert.equal(s._lastMouseInputAt, 100, 'a rejected/held send never happened: no clock moves');
  note(null, 'mouse', true, 400); // no session: no throw
});
// ---- wheelStepsForEvent per deltaMode ----

test('PIXEL deltaMode table (steps floor to 1 when own lines != 0)', () => {
  const cases = [
    [17, 17, 1], [51, 17, 3], [8, 17, 1], [200, 17, 12], [-34, 17, -2],
  ];
  for (const [deltaY, rowHeightPx, steps] of cases) {
    const r = wheelStepsForEvent({ deltaY, rowHeightPx });
    assert.equal(r.steps, steps, `deltaY ${deltaY} / rowHeightPx ${rowHeightPx}`);
  }
});
test('LINE deltaMode passes deltaY through as whole lines', () => {
  assert.equal(wheelStepsForEvent({ deltaY: 3, deltaMode: DOM_DELTA_LINE }).steps, 3);
  assert.equal(wheelStepsForEvent({ deltaY: -1, deltaMode: DOM_DELTA_LINE }).steps, -1);
});
test('PAGE deltaMode multiplies by rows (default 24)', () => {
  assert.equal(wheelStepsForEvent({ deltaY: 1, deltaMode: DOM_DELTA_PAGE, rows: 24 }).steps, 24);
});
test('rowHeightPx 0 or NaN falls back to DEFAULT_ROW_HEIGHT_PX (17)', () => {
  assert.equal(DEFAULT_ROW_HEIGHT_PX, 17);
  const zero = wheelStepsForEvent({ deltaY: 17, rowHeightPx: 0 });
  const nan = wheelStepsForEvent({ deltaY: 17, rowHeightPx: NaN });
  const explicit = wheelStepsForEvent({ deltaY: 17, rowHeightPx: 17 });
  assert.equal(zero.steps, explicit.steps);
  assert.equal(nan.steps, explicit.steps);
});
test('non-finite deltaY refuses cleanly, carry passed through untouched', () => {
  for (const deltaY of [NaN, Infinity, -Infinity, undefined, 'nope']) {
    const r = wheelStepsForEvent({ deltaY, carry: 0.25 });
    assert.deepEqual(r, { steps: 0, carry: 0.25, lines: 0 }, String(deltaY));
  }
});
test('deltaY 0 -> steps 0', () => {
  assert.equal(wheelStepsForEvent({ deltaY: 0 }).steps, 0);
});
