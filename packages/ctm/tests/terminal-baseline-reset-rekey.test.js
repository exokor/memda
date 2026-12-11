'use strict';

// A pane that loses its frame baseline asks for a keyframe AT ONCE.
//
// The real page pieces run here, sliced from their own files (the idiom
// tests/state-sync-upstream-lineage.test.js and
// tests/terminal-restore-visible-view-policy-facts.test.js use):
//   * public/js/state-sync-client/parts/01-verify-frame.js — the ONE baseline null-writer
//     `resetFrameApplyState`, exercised through the real client module
//     (`require('../public/js/state-sync-client')`, which exposes it from init/01.js);
//   * public/js/terminal/runtime-16.js — `_requestStateSyncKeyframe` (the one keyframe-req
//     sender) and `_noteStateSyncUpstreamLineage` (whose reset carries `keyframeInHand`);
//   * public/js/terminal/runtime-01.js — `_installBaselineKeyframeHook` (the once-per-session rekey
//     sender installer, which lives in runtime-01 because runtime-16 is at its file-size ceiling),
//     plus `_resetStateSyncSequenceWatermarks` /
//     `_stateSyncRecoveryMinimumFrameSeq` (the socket-generation / recovery-minimum reset branch);
//   * public/js/terminal/runtime-13.js + public/index.html — the REAL pinned visible-view restore
//     seam `_ensureTerminalRestoreForVisibleView` and the REAL `_terminalBootstrapRequired` gate
//     its policy facts come from, plus the REAL `decideTerminalSurfaceResume`
//     (public/js/terminal-surface-resume-policy.js). The rekey routes through that seam, so the request
//     asserted on the wire below is produced by production code end to end; only the two senders
//     UNDER the seam
//     (`_requestStateSyncKeyframe` -- the real one is loaded too -- and `_requestTerminalBootstrap`)
//     and the surface-runtime fact are stubbed, because index.html is frozen and its bootstrap
//     sender needs a live socket + `window._terminalBootstrapClient`.
//
// The delta-drop half of the incident test drives the REAL `applyFrame` (`StateSyncClient.applyFrame`), the same
// entry the page's `onStateSyncFrame` uses, so the "no second request at the drop" claim is about
// production code and not a re-implementation of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const StateSyncClient = require('../public/js/state-sync-client');

const ROOT = path.join(__dirname, '..');
const PART_01 = path.join(ROOT, 'public/js/state-sync-client/parts/01-verify-frame.js');
const RUNTIME_16 = path.join(ROOT, 'public/js/terminal/runtime-16.js');
const RUNTIME_01 = path.join(ROOT, 'public/js/terminal/runtime-01.js');
const RUNTIME_13 = path.join(ROOT, 'public/js/terminal/runtime-13.js');
const INDEX_HTML = path.join(ROOT, 'public/index.html');

const part01 = fs.readFileSync(PART_01, 'utf8');
const runtime16 = fs.readFileSync(RUNTIME_16, 'utf8');
const runtime01 = fs.readFileSync(RUNTIME_01, 'utf8');
const runtime13 = fs.readFileSync(RUNTIME_13, 'utf8');

const { decideTerminalSurfaceResume } = require('../public/js/terminal-surface-resume-policy');

function slice(source, name, sourcePath) {
  return extractFunctionSource(source, name, { kind: 'function', sourcePath }).text;
}

// index.html is an HTML document, so the acorn-based slicer cannot read it; the brace-matching
// extractor is the idiom tests/terminal-restore-visible-view-policy-facts.test.js already uses for
// the same function.
function htmlFunctionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in index.html`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && (depth -= 1) === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const BOOTSTRAP_REQUIRED_SOURCE = htmlFunctionSource(
  fs.readFileSync(INDEX_HTML, 'utf8'),
  '_terminalBootstrapRequired',
);

// Cross-realm objects (a literal built inside a vm context) carry that context's prototypes, so
// deepStrictEqual against a host literal would compare prototypes. Every assertion on a captured
// wire message goes through this instead.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// The page's beacon sink. `_recordBaselineResetDiagnostic` runs in THIS realm (the module was
// require()d here), so it reads `globalThis.window`; the vm context gets its own `window` holding
// only the StateSyncClient module the sliced reset helpers call.
function withPageWindow(fn) {
  const beacons = [];
  const previous = globalThis.window;
  globalThis.window = { send: (msg) => { beacons.push(msg); return true; } };
  try {
    return fn(beacons);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

// runtime-16 + runtime-01 + runtime-13 in one context, exactly as the page loads them: the real
// keyframe sender, the real session-hook installer, the real lineage rule, the real watermark
// resets, and the real pinned visible-view restore seam (with the real resume policy and the real
// `_terminalBootstrapRequired` gate). Only the surface-runtime fact and the seam's two senders are
// supplied by the harness.
function pageHarness({ socketGeneration = 7, warm = true } = {}) {
  const sent = [];
  const bootstraps = [];
  const facts = { warm };
  const state = {
    _socketGeneration: socketGeneration, activeTab: 'sess-1', splitRoot: null, sessions: new Map(),
  };
  const context = {
    Number, String, Math,
    state,
    isSessionVisibleInSplit: (id) => !!state.splitRoot && state.splitRoot === String(id),
    send: (msg) => { sent.push(msg); return true; },
    window: { StateSyncClient, TerminalSurfaceResumePolicy: { decideTerminalSurfaceResume } },
    _getSessionSurfaceRuntime: () => ({ hasWarm: () => facts.warm }),
    _terminalBootstrapRequired: new Function(`return (${BOOTSTRAP_REQUIRED_SOURCE});`)(),
    _requestTerminalBootstrap: (session, id) => { bootstraps.push([session, id]); return true; },
    _terminalUserScrollHoldActive: () => true,
    _sendTerminalResizeIfChanged: () => {},
    _sendTerminalRestoreRequest: () => {},
  };
  vm.createContext(context);
  vm.runInContext([
    slice(runtime16, '_requestStateSyncKeyframe', RUNTIME_16),
    slice(runtime13, '_ensureTerminalRestoreForVisibleView', RUNTIME_13),
    slice(runtime01, '_installBaselineKeyframeHook', RUNTIME_01),
    slice(runtime01, '_resetStateSyncSequenceWatermarks', RUNTIME_01),
    slice(runtime01, '_stateSyncRecoveryMinimumFrameSeq', RUNTIME_01),
    slice(runtime16, '_noteStateSyncUpstreamLineage', RUNTIME_16),
    'this.install = _installBaselineKeyframeHook;',
    'this.lineage = _noteStateSyncUpstreamLineage;',
    'this.recoveryMinimum = _stateSyncRecoveryMinimumFrameSeq;',
  ].join('\n'), context);
  return {
    context, state, sent, bootstraps, facts,
    // The seam resolves its session through the page's session map, so every session the harness
    // installs is registered there first.
    install: (s) => { state.sessions.set(s._id, s); return context.install(s); },
    lineage: context.lineage,
    recoveryMinimum: context.recoveryMinimum,
  };
}

// A live, viewed pane: has a terminal and is the page's active tab (runtime-17.js
// `_terminalPaintNudgeVisible`, runtime-06.js:393, core/session-selectors.js:367), with route proof
// on the harness's socket generation (the seam's `hasCurrentRouteProof` facts).
function liveSession(id = 'sess-1', { socketGeneration = 7 } = {}) {
  return {
    _id: id,
    term: { cols: 100, rows: 30 },
    meta: {},
    writer: {},
    _exited: false,
    _stateSyncSequenceSocketGeneration: socketGeneration,
    _terminalRouteBootstrapSocketGeneration: socketGeneration,
    _stateSyncLastReceivedSeq: 42,
    _terminalBootstrapPending: false,
  };
}

function keyframesSent(sent) {
  return sent.filter((msg) => msg && msg.type === 'keyframe-req');
}

// A base-mismatched delta (base 5192) as the wire delivers it. `applyFrame` only runs
// `validateFrameEnvelope` on a `frame-v2` input, so a bare provisional frame reaches the desync
// branch -- the same shape tests/state-sync-client-apply-accounting.test.js drives.
function deltaFrame(seq, baseSeq) {
  return { seq, baseSeq, baseGridRevision: 4, surface: { epoch: 3, cols: 100, rows: 30 } };
}

// ---------------------------------------------------------------------------------------------
// The incident, end to end
// ---------------------------------------------------------------------------------------------

// The incident's own core, with no page-global slicing at all: the ONE null-writer
// (`StateSyncClient.resetFrameApplyState`) must ask for the keyframe it just made unavoidable. On
// unmodified code this is the behavioural failure -- the reset returns true and calls nothing, so
// the pane sits blank until the owner types.
test('the baseline null-writer requests a keyframe at the reset, exactly once, and the next dropped delta adds nothing', () => {
  const asked = [];
  const s = {
    _id: 'sess-1',
    term: { cols: 100, rows: 30 },
    _requestBaselineKeyframe: (why) => { asked.push(why); return true; },
  };
  assert.equal(StateSyncClient.commitBaseline(s, {
    seq: 5190, baseSeq: 0, gridRevision: 12, baseGridRevision: 0,
    surface: { epoch: 4 }, socketGeneration: 3,
  }), true);
  assert.equal(asked.length, 0, 'applying a keyframe asks for nothing');

  // The destructive attach-snapshot branch (runtime-19.js:138).
  assert.equal(StateSyncClient.resetFrameApplyState(s, 'snapshot-restore'), true);
  assert.equal(s._stateSyncBaseline, null);
  assert.deepEqual(asked, ['baseline-reset:snapshot-restore'], 'the reset asks ONCE, at once');
  assert.equal(s._stateSyncDesyncReqHaveSeq, 0, 'and the episode is latched so the drop cannot repeat it');

  // The owner's next key arrives as delta 5193 (base 5192) while no baseline is held: the delta is
  // still refused, and it must not ask a second time for the same episode.
  const extra = [];
  const action = StateSyncClient.applyFrame(s, s.term, deltaFrame(5193, 5192), {
    requestKeyframe: (...args) => { extra.push(args); },
    onSkipped: () => {},
  });
  assert.equal(action, 'request-keyframe', 'the base-mismatched delta is still never applied');
  assert.equal(extra.length, 0, 'no second request for the same episode');
  assert.deepEqual(asked, ['baseline-reset:snapshot-restore']);
});

test('on the wire: keyframe 5190 then a destructive snapshot replay sends exactly one keyframe-req, and the beacon reports it', () => {
  withPageWindow((beacons) => {
    const h = pageHarness();
    const s = liveSession();
    h.install(s);

    // Step 1: the box's keyframe 5190 applies and commits the baseline (02-note-episode's
    // `_writeAndComplete` -> commitBaseline).
    assert.equal(StateSyncClient.commitBaseline(s, {
      seq: 5190, baseSeq: 0, gridRevision: 12, baseGridRevision: 0,
      surface: { epoch: 4 }, socketGeneration: 3,
    }), true);
    assert.equal(s._stateSyncBaseline.seq, 5190);
    assert.equal(h.sent.length, 0, 'applying a keyframe asks for nothing');

    // Step 2: the attach snapshot takes the destructive branch (runtime-19.js:138) and nulls the
    // baseline. This is the reset the 1000 ms throttle hid.
    assert.equal(StateSyncClient.resetFrameApplyState(s, 'snapshot-restore'), true);
    assert.equal(s._stateSyncBaseline, null, 'the reset clears the tuple');
    assert.deepEqual(plain(keyframesSent(h.sent)), [{
      type: 'keyframe-req',
      id: 'sess-1',
      claimVisible: false,
      requestToken: '',
      priority: true,
      reason: 'baseline-reset:snapshot-restore',
      haveSeq: 0,
    }], 'the reset itself sends exactly one request, with the reason and haveSeq 0, through the pinned seam');
    assert.equal(s._stateSyncDesyncReqHaveSeq, 0, 'the desync latch is primed for this episode');

    // The beacon says what the reset destroyed and that it asked.
    assert.equal(beacons.length, 1);
    assert.deepEqual(beacons[0].details, {
      reason: 'snapshot-restore', priorSeq: 5190, keyframeInHand: false, requested: true,
    });

    // Step 3: the owner's first key arrives as delta 5193 (base 5192). The page holds no baseline,
    // so the delta is still dropped -- but it must NOT ask a second time.
    const skipped = [];
    const action = StateSyncClient.applyFrame(s, s.term, deltaFrame(5193, 5192), {
      requestKeyframe: (...args) => { skipped.push(args); },
      onSkipped: () => {},
    });
    assert.equal(action, 'request-keyframe', 'the base-mismatched delta is still refused, never applied');
    assert.equal(skipped.length, 0, 'no second request: the reset already asked for this episode');
    assert.equal(keyframesSent(h.sent).length, 1, 'exactly one keyframe-req for the whole episode');
  });
});

// ---------------------------------------------------------------------------------------------
// "About to apply a keyframe" is known only at the receipt
// ---------------------------------------------------------------------------------------------

test('a socket-generation reset on a KEYFRAME receipt sends nothing; on a DELTA receipt it sends one', () => {
  withPageWindow((beacons) => {
    // A keyframe receipt (baseSeq 0) carries the new base itself, so it is exempt.
    const keyframeCase = pageHarness();
    const kfSession = liveSession();
    keyframeCase.install(kfSession);
    assert.equal(keyframeCase.lineage(kfSession, {
      baseSeq: 0, upstreamSocketGeneration: 42, socketGeneration: 7,
    }), false, 'first sight adopts the lineage without a reset');
    // Same local socket, new upstream: this frame's receipt is the reset.
    assert.equal(keyframeCase.lineage(kfSession, {
      baseSeq: 0, upstreamSocketGeneration: 43, socketGeneration: 7,
    }), true, 'a changed upstream on the same local socket resets');
    assert.equal(keyframesSent(keyframeCase.sent).length, 0, 'a keyframe in hand asks for nothing');
    assert.equal(beacons.length, 1);
    assert.deepEqual(plain(beacons[0].details), {
      reason: 'socket-generation', priorSeq: 0, keyframeInHand: true, requested: false,
    });

    // A delta receipt (baseSeq > 0) is a frame that needs the base this reset just discarded.
    const deltaCase = pageHarness();
    const dSession = liveSession();
    deltaCase.install(dSession);
    deltaCase.lineage(dSession, { baseSeq: 0, upstreamSocketGeneration: 42, socketGeneration: 7 });
    assert.equal(deltaCase.lineage(dSession, {
      baseSeq: 5192, upstreamSocketGeneration: 43, socketGeneration: 7,
    }), true);
    assert.deepEqual(plain(keyframesSent(deltaCase.sent)), [{
      type: 'keyframe-req',
      id: 'sess-1',
      claimVisible: false,
      requestToken: '',
      priority: true,
      reason: 'baseline-reset:socket-generation',
      haveSeq: 0,
    }]);
    assert.deepEqual(plain(beacons[1].details), {
      reason: 'socket-generation', priorSeq: 0, keyframeInHand: false, requested: true,
    });

    // The recovery-minimum branch (runtime-01.js) funnels through the same reset with the same fact.
    const recoveryCase = pageHarness();
    const rSession = liveSession();
    recoveryCase.install(rSession);
    rSession._stateSyncSequenceSocketGeneration = 3; // an older generation is still in scope
    recoveryCase.recoveryMinimum(rSession, 9, { keyframeInHand: false });
    assert.equal(keyframesSent(recoveryCase.sent).length, 1, 'the generation-change branch asks once');
    assert.equal(
      keyframesSent(recoveryCase.sent)[0].reason,
      'baseline-reset:socket-generation',
    );

    // ...and an UNCHANGED lineage resets nothing, so it asks nothing.
    const steadyCase = pageHarness();
    const sSession = liveSession();
    steadyCase.install(sSession);
    steadyCase.lineage(sSession, { baseSeq: 0, upstreamSocketGeneration: 42, socketGeneration: 7 });
    assert.equal(steadyCase.lineage(sSession, {
      baseSeq: 5192, upstreamSocketGeneration: 42, socketGeneration: 7,
    }), false, 'the same upstream is not a new lineage');
    assert.equal(steadyCase.sent.length, 0);
    // Same generation in scope, so the branch resets nothing: it just reports the session's own
    // high-water mark back (42 was received on this generation) and asks for nothing.
    assert.equal(steadyCase.recoveryMinimum(sSession, 7, { keyframeInHand: false }), 42);
    assert.equal(steadyCase.sent.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// The exemptions: bootstrap, no terminal, not viewed
// ---------------------------------------------------------------------------------------------

test('bootstrap resets never request, and neither does a session with no term or outside the view set', () => {
  withPageWindow((beacons) => {
    // The bootstrap seed owns its own base transaction (`_seedTerminalBootstrapSequence`).
    const h = pageHarness();
    const s = liveSession();
    h.install(s);
    assert.equal(StateSyncClient.resetFrameApplyState(s, 'bootstrap'), true);
    assert.equal(h.sent.length, 0, 'bootstrap never spends a request');
    assert.deepEqual(beacons[0].details, {
      reason: 'bootstrap', priorSeq: 0, keyframeInHand: false, requested: false,
    });

    // No terminal: there is no pane to re-key.
    const noTerm = pageHarness();
    const t = { _id: 'sess-1' };
    noTerm.install(t);
    assert.equal(StateSyncClient.resetFrameApplyState(t, 'snapshot-restore'), true);
    assert.equal(noTerm.sent.length, 0, 'a session with no term asks for nothing');
    assert.deepEqual(beacons[1].details, {
      reason: 'snapshot-restore', priorSeq: 0, keyframeInHand: false, requested: false,
    });

    // A terminal in a session the page is not viewing: not the pane the owner is looking at.
    const hidden = pageHarness();
    hidden.state.activeTab = 'sess-other';
    const off = liveSession('sess-offscreen');
    hidden.install(off);
    assert.equal(StateSyncClient.resetFrameApplyState(off, 'l0-rehydrate'), true);
    assert.equal(hidden.sent.length, 0, 'an unviewed session asks for nothing');
    assert.deepEqual(beacons[2].details, {
      reason: 'l0-rehydrate', priorSeq: 0, keyframeInHand: false, requested: false,
    });

    // The same session in a split pane IS viewed.
    const split = pageHarness();
    split.state.activeTab = 'sess-other';
    split.state.splitRoot = 'sess-split';
    const pane = liveSession('sess-split');
    split.install(pane);
    assert.equal(StateSyncClient.resetFrameApplyState(pane, 'l0-rehydrate'), true);
    assert.equal(split.sent.length, 1, 'a split pane is in the view set');
    assert.equal(split.sent[0].reason, 'baseline-reset:l0-rehydrate');

    // The hook is installed once per session: a second receipt does not replace it.
    const once = pageHarness();
    const o = liveSession();
    once.install(o);
    const first = o._requestBaselineKeyframe;
    once.install(o);
    assert.equal(o._requestBaselineKeyframe, first);
  });
});

// ---------------------------------------------------------------------------------------------
// Which branch of the pinned seam the reset reaches, and what the hook reports
// ---------------------------------------------------------------------------------------------

test('rekey seam routing: the pinned visible-view seam carries the request, and only its keyframe branch reports true', () => {
  withPageWindow((beacons) => {
    // (1) THE INCIDENT'S OWN STATE: a live, viewed pane whose state-sync scope is still CURRENT
    // (route proof on this socket generation, LastReceivedSeq > 0, not bootstrap-pending) -- the
    // reset is emptying a pane the route proof still describes as current. Without `explicit: true`
    // `decideTerminalSurfaceResume` answers 'none' here and the rekey would send nothing at all.
    const warm = pageHarness();
    const s = liveSession();
    warm.install(s);
    assert.equal(StateSyncClient.resetFrameApplyState(s, 'snapshot-restore'), true);
    assert.equal(keyframesSent(warm.sent).length, 1, 'a warm, current pane still asks (explicitRecovery)');
    assert.equal(warm.bootstraps.length, 0, 'and it is a keyframe request, not a bootstrap');
    assert.equal(beacons[0].details.requested, true);

    // (2) No warm surface: the seam's own facts route it to 'bootstrap' (or 'none'), which is NOT
    // the keyframe request the one-shot latch belongs to, so the hook reports requested:false and
    // the latch is left unprimed. (On this branch the rekey's keyframe request
    // does not go out; closing it needs `opts` in runtime-13.js.)
    const cold = pageHarness({ warm: false });
    const c = liveSession();
    cold.install(c);
    assert.equal(StateSyncClient.resetFrameApplyState(c, 'snapshot-restore'), true);
    assert.equal(keyframesSent(cold.sent).length, 0, 'a cold surface is not re-keyed by the hook');
    assert.equal(cold.bootstraps.length, 0, '...and this session needs no bootstrap either');
    assert.equal(c._stateSyncDesyncReqHaveSeq, undefined, 'the latch is not spent on a non-keyframe branch');
    assert.equal(beacons[1].details.requested, false);

    // (3) The rekey adds no caller to the keyframe-caller set: runtime-01 holds no direct call.
    assert.doesNotMatch(
      slice(runtime01, '_installBaselineKeyframeHook', RUNTIME_01),
      /_requestStateSyncKeyframe\s*\(/,
      'the request must come from the pinned seam, never from runtime-01',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// No new timer on the reset path
// ---------------------------------------------------------------------------------------------

test('the reset and the request it makes add no timer and no polling', () => {
  const resetBody = slice(part01, 'resetFrameApplyState', PART_01);
  const installBody = slice(runtime01, '_installBaselineKeyframeHook', RUNTIME_01);
  const lineageBody = slice(runtime16, '_noteStateSyncUpstreamLineage', RUNTIME_16);
  const watermarksBody = slice(runtime01, '_resetStateSyncSequenceWatermarks', RUNTIME_01);
  // The pinned seam the rekey routes through is on the request path now, so it is checked with the rest.
  const seamBody = slice(runtime13, '_ensureTerminalRestoreForVisibleView', RUNTIME_13);
  for (const [name, body] of [
    ['01-verify-frame.resetFrameApplyState', resetBody],
    ['runtime-01._installBaselineKeyframeHook', installBody],
    ['runtime-16._noteStateSyncUpstreamLineage', lineageBody],
    ['runtime-01._resetStateSyncSequenceWatermarks', watermarksBody],
    ['runtime-13._ensureTerminalRestoreForVisibleView', seamBody],
  ]) {
    assert.doesNotMatch(body, /\bset(?:Timeout|Interval)\s*\(/, `${name} must not arm a timer`);
  }
});

// ---------------------------------------------------------------------------------------------
// The happy path is untouched
// ---------------------------------------------------------------------------------------------

test('a normal delta still applies on a held baseline and never arms the latch or asks', () => {
  const s = { _id: 'sess-1', term: { cols: 80, rows: 24 } };
  assert.equal(StateSyncClient.commitBaseline(s, {
    seq: 40, baseSeq: 0, gridRevision: 12, baseGridRevision: 0,
    surface: { epoch: 3 }, socketGeneration: 1,
  }), true);
  assert.equal(s._stateSyncDesyncReqHaveSeq, undefined, 'a committed baseline does not prime the latch');
  const action = StateSyncClient.applyFrame(s, s.term, {
    seq: 41, baseSeq: 40, baseGridRevision: 12, surface: { epoch: 3, cols: 80, rows: 24 }, kind: 'delta',
  }, {
    requestKeyframe: () => { throw new Error('a matching delta must not ask for a keyframe'); },
    onSkipped: () => {},
  });
  assert.equal(action, 'apply', 'the delta applies and moves the baseline');
  assert.equal(s._stateSyncBaseline.seq, 41);
  assert.equal(s._stateSyncDesyncReqHaveSeq, undefined, 'still unarmed: nothing was ever requested');
});

// ---------------------------------------------------------------------------------------------
// The latch bounds the page to one request per reset
// ---------------------------------------------------------------------------------------------

test('200 resets of mixed reasons in a burst produce one request each and no drop-triggered duplicate', () => {
  withPageWindow(() => {
    const h = pageHarness();
    const s = liveSession();
    h.install(s);
    const reasons = ['socket-generation', 'snapshot-restore', 'l0-rehydrate'];
    for (let i = 0; i < 200; i += 1) {
      assert.equal(StateSyncClient.resetFrameApplyState(s, reasons[i % reasons.length]), true);
    }
    assert.equal(h.sent.length, 200, 'one request per reset -- the page adds no floor of its own');
    for (const [i, msg] of h.sent.entries()) {
      assert.equal(msg.reason, 'baseline-reset:' + reasons[i % reasons.length]);
      assert.equal(msg.type, 'keyframe-req');
      assert.equal(msg.haveSeq, 0, 'the page holds no base at a reset, and says so');
    }
    assert.equal(s._stateSyncDesyncReqHaveSeq, 0, 'the latch is primed, not stale');

    // Every dropped delta after the burst stays silent: the latch already names this episode.
    let drops = 0;
    for (let i = 0; i < 5; i += 1) {
      StateSyncClient.applyFrame(s, s.term, deltaFrame(6000 + i, 5999), {
        requestKeyframe: () => { drops += 1; },
      });
    }
    assert.equal(drops, 0, 'the latch prevents any drop-triggered duplicate');
    assert.equal(h.sent.length, 200);
    // The reason is bounded to the 48-char wire cap the sender applies.
    for (const msg of h.sent) assert.ok(msg.reason.length <= 48);
  });
});
