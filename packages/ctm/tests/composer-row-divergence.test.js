'use strict';

// Report-only Codex composer-row divergence diagnostics. The
// observer must answer, per Codex composer delta, whether the xterm BUFFER diverged
// from the frame (composer-row-divergence) or the buffer was right and the RENDERER
// never repainted the row (composer-row-no-repaint). No healing, no behaviour change.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ComposerRowDivergence = require('../public/js/terminal/composer-row-divergence');
const { lineCount, frozenCeiling } = require('./helpers/file-size-ceiling');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const presentationIntegration = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal-presentation-integration.js'), 'utf8');

// ---- fixtures ---------------------------------------------------------------------------

function fakeTerminal(overrides = {}) {
  const line = {
    translateToString: () => '› "I updated the example file" – it runs',
    getCell: () => ({ char: 'x' }),
  };
  return Object.assign({
    cols: 120,
    rows: 40,
    buffer: {
      active: {
        baseY: 0,
        cursorY: 11,
        cursorX: 3,
        getLine: () => line,
      },
    },
    onRender: null,
  }, overrides);
}

function fakeSession(overrides = {}) {
  const term = overrides.term || fakeTerminal();
  return Object.assign({
    _id: 'session-1',
    term,
  }, overrides);
}

function deltaFrame(overrides = {}) {
  return Object.assign({
    id: 'session-1',
    seq: 42,
    kind: 'delta',
    surface: { id: 'live', epoch: 7, top: 1, rows: 40, cols: 120, mouse: null },
    changedRows: [12, 13],
    rowDigests: { algorithm: 'sha256-cell-v1', values: ['digest-row-12', 'digest-row-13'] },
    cursor: { row: 12, col: 4, visible: true },
    ansiPatch: '\x1b[12;1Htext',
  }, overrides);
}

function fakeClock(start = 1000) {
  let now = start;
  const timers = [];
  let timerSeq = 0;
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
    setTimeout: (fn, ms) => {
      timerSeq += 1;
      const handle = { seq: timerSeq, fn, at: now + ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (!handle) return;
      handle.cleared = true;
    },
    firePending: () => {
      const pending = timers.filter(timer => !timer.cleared && timer.at <= now);
      for (const timer of pending) { timer.cleared = true; timer.fn(); }
      return pending.length;
    },
    pendingCount: () => timers.filter(timer => !timer.cleared).length,
  };
}

function observerWith(overrides = {}) {
  const clock = overrides.clock || fakeClock();
  const sent = [];
  const observer = ComposerRowDivergence.createObserver(Object.assign({
    isCodexSession: () => true,
    verify: () => ({ ok: true }),
    send: (payload) => sent.push(payload),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (handle) => clock.clearTimeout(handle),
    isHidden: () => false,
    activeTab: () => 'session-1',
    repaintWaitMs: 300,
    rateLimitMs: 2000,
  }, overrides));
  return { observer, sent, clock };
}

async function settleVerify() {
  // The observer resolves the verify call through two microtask hops
  // (Promise.resolve().then -> .then handler); draining the queue once suffices
  // because both hops are already-scheduled microtasks in the same tick.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

// ---- Preconditions gate everything ------------------------------------------------

test('non-Codex, keyframe, cursor-row not changed, hidden, or inactive tab: verify never called, no timer armed', async () => {
  const cases = [
    { name: 'non-Codex session', session: fakeSession(), msg: deltaFrame(), override: { isCodexSession: () => false } },
    { name: 'keyframe kind', session: fakeSession(), msg: deltaFrame({ kind: 'keyframe' }) },
    {
      name: 'cursor row not in changedRows',
      session: fakeSession(),
      msg: deltaFrame({ changedRows: [13, 14], rowDigests: { algorithm: 'sha256-cell-v1', values: ['d13', 'd14'] } }),
    },
    { name: 'hidden document', session: fakeSession(), msg: deltaFrame(), override: { isHidden: () => true } },
    { name: 'inactive tab', session: fakeSession(), msg: deltaFrame(), override: { activeTab: () => 'other-session' } },
    { name: 'no terminal', session: fakeSession({ term: null }), msg: deltaFrame() },
  ];
  for (const testCase of cases) {
    let verifyCalls = 0;
    const { observer, sent, clock } = observerWith(Object.assign({
      verify: () => { verifyCalls += 1; return { ok: true }; },
    }, testCase.override || {}));
    observer.observeFrame(testCase.session, testCase.msg);
    await settleVerify();
    clock.advance(1000);
    clock.firePending();
    assert.equal(verifyCalls, 0, `${testCase.name}: verify must not be called`);
    assert.equal(sent.length, 0, `${testCase.name}: nothing may be sent`);
    assert.equal(clock.pendingCount(), 0, `${testCase.name}: no timer may be armed`);
    assert.equal(observer._state.observed, 0, `${testCase.name}: not observed`);
  }
});

// ---- Content mismatch emits exactly one composer-row-divergence -------------------

test('content_mismatch emits one client-diag composer-row-divergence with rowText and renderer', async () => {
  const { observer, sent } = observerWith({
    verify: () => ({
      ok: false, reason: 'content_mismatch', row: 12,
      expectedDigestPrefix: 'abc', actualDigestPrefix: 'def',
    }),
  });
  const session = fakeSession({ _webglAddon: {} });
  const msg = deltaFrame();
  observer.observeFrame(session, msg);
  await settleVerify();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].event, 'composer-row-divergence');
  assert.equal(sent[0].id, 'session-1');
  assert.equal(sent[0].details.seq, 42);
  assert.equal(sent[0].details.row, 12);
  assert.equal(sent[0].details.reason, 'content_mismatch');
  assert.equal(sent[0].details.expectedDigestPrefix, 'abc');
  assert.equal(sent[0].details.actualDigestPrefix, 'def');
  assert.equal(sent[0].details.rowText, '› "I updated the example file" – it runs');
  assert.equal(sent[0].details.renderer, 'webgl');
  assert.equal(sent[0].details.cursorCol, 4);
  assert.equal(sent[0].details.termCols, 120);
  assert.equal(sent[0].details.termRows, 40);
  assert.equal(sent[0].details.frameCols, 120);
  assert.equal(sent[0].details.frameRows, 40);
});

test('verify receives the narrowed cursor-row frame with noBudget', async () => {
  let seenFrame = null;
  let seenOptions = null;
  const { observer, sent } = observerWith({
    verify: (term, frame, options) => {
      seenFrame = frame;
      seenOptions = options;
      return { ok: false, reason: 'content_mismatch', row: 12 };
    },
  });
  const session = fakeSession();
  observer.observeFrame(session, deltaFrame());
  await settleVerify();
  assert.deepEqual(seenFrame.changedRows, [12]);
  assert.deepEqual(seenFrame.rowDigests.values, ['digest-row-12']);
  assert.equal(seenFrame.rowDigests.algorithm, 'sha256-cell-v1');
  assert.equal(seenFrame.kind, 'delta');
  assert.equal(seenFrame.seq, 42);
  assert.deepEqual(seenOptions, { noBudget: true });
  assert.equal(sent.length, 1);
});

// ---- Other ok:false reasons are counted, not reported ----------------------------

test('dimensions_mismatch is counted in _state.skipped and never sent', async () => {
  const { observer, sent } = observerWith({
    verify: () => ({ ok: false, reason: 'dimensions_mismatch', row: 0 }),
  });
  observer.observeFrame(fakeSession(), deltaFrame());
  await settleVerify();
  assert.equal(sent.length, 0);
  assert.equal(observer._state.skipped.dimensions_mismatch, 1);
  assert.equal(observer._state.emitted, 0);
});

// ---- ok:true plus a covering onRender means no report ----------------------------

test('ok:true with a covering onRender before repaintWaitMs sends nothing', async () => {
  const { observer, sent, clock } = observerWith({ verify: () => ({ ok: true }) });
  const session = fakeSession();
  const renders = [];
  session.term.onRender = (listener) => {
    renders.push(listener);
    return { dispose: () => {} };
  };
  observer.observeFrame(session, deltaFrame());
  await settleVerify();
  assert.equal(clock.pendingCount(), 1, 'the repaint probe timer must be armed');
  // A repaint covering the cursor row's viewport index (12 - 1 + (1 - 1) = 11).
  clock.advance(50);
  for (const listener of renders) listener({ start: 10, end: 12 });
  clock.advance(300);
  clock.firePending();
  assert.equal(sent.length, 0);
  assert.equal(observer._state.emitted, 0);
});

// ---- ok:true with no covering onRender reports composer-row-no-repaint ----------

test('ok:true with no covering onRender emits composer-row-no-repaint after repaintWaitMs', async () => {
  const { observer, sent, clock } = observerWith({ verify: () => ({ ok: true }) });
  const session = fakeSession({ _webglAddon: {} });
  const renders = [];
  session.term.onRender = (listener) => {
    renders.push(listener);
    return { dispose: () => {} };
  };
  observer.observeFrame(session, deltaFrame());
  await settleVerify();
  assert.equal(clock.pendingCount(), 1);
  clock.advance(300);
  clock.firePending();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].event, 'composer-row-no-repaint');
  assert.equal(sent[0].id, 'session-1');
  assert.equal(sent[0].details.seq, 42);
  assert.equal(sent[0].details.row, 12);
  assert.equal(sent[0].details.waitedMs, 300);
  assert.equal(sent[0].details.renderer, 'webgl');
  assert.ok(Number.isFinite(sent[0].details.lastRenderAgeMs), 'lastRenderAgeMs must be a number');
  assert.ok('lastRenderRange' in sent[0].details, 'lastRenderRange must be present');
});

test('an onRender outside the armed window does not disarm the probe', async () => {
  const { observer, sent, clock } = observerWith({ verify: () => ({ ok: true }) });
  const session = fakeSession();
  const renders = [];
  session.term.onRender = (listener) => { renders.push(listener); return { dispose: () => {} }; };
  observer.observeFrame(session, deltaFrame());
  await settleVerify();
  clock.advance(50);
  for (const listener of renders) listener({ start: 30, end: 35 });   // misses row 12's viewport index 11
  clock.advance(250);
  clock.firePending();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'composer-row-no-repaint');
});

test('a repaint that predates the arm does not disarm the probe', async () => {
  const { observer, sent, clock } = observerWith({ verify: () => ({ ok: true }) });
  const session = fakeSession();
  const renders = [];
  session.term.onRender = (listener) => { renders.push(listener); return { dispose: () => {} }; };
  observer.observeFrame(session, deltaFrame());
  await settleVerify();
  // Render BEFORE the arm (clock reads the same now for armedAt and the render).
  for (const listener of renders) listener({ start: 0, end: 39 });
  clock.advance(300);
  clock.firePending();
  assert.equal(sent.length, 1, 'a render at or before armedAt cannot cover the armed probe');
  assert.equal(sent[0].event, 'composer-row-no-repaint');
});

test('only one probe per session: a new frame replaces the old timer', async () => {
  const { observer, sent, clock } = observerWith({ verify: () => ({ ok: true }) });
  const session = fakeSession();
  const renders = [];
  session.term.onRender = (listener) => { renders.push(listener); return { dispose: () => {} }; };
  observer.observeFrame(session, deltaFrame({ seq: 1 }));
  await settleVerify();
  observer.observeFrame(session, deltaFrame({ seq: 2 }));
  await settleVerify();
  assert.equal(clock.pendingCount(), 1, 'the second frame must replace, not stack, the probe');
  clock.advance(300);
  clock.firePending();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.seq, 2, 'the surviving probe reports the newest frame');
});

// ---- Rate limiting ----------------------------------------------------------------

test('two divergences within rateLimitMs send once; the next emission carries suppressedSinceLast', async () => {
  const { observer, sent, clock } = observerWith({
    verify: () => ({ ok: false, reason: 'content_mismatch', row: 12 }),
  });
  const session = fakeSession();
  observer.observeFrame(session, deltaFrame({ seq: 1 }));
  await settleVerify();
  clock.advance(100);                                     // inside the 2000 ms window
  observer.observeFrame(session, deltaFrame({ seq: 2 }));
  await settleVerify();
  assert.equal(sent.length, 1, 'the second divergence within rateLimitMs is suppressed');
  assert.equal(observer._state.suppressed['session-1\u0000composer-row-divergence'], 1);
  clock.advance(2000);                                    // past the window
  observer.observeFrame(session, deltaFrame({ seq: 3 }));
  await settleVerify();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].details.suppressedSinceLast, 1);
  assert.equal(sent[1].details.seq, 3);
});

// ---- A throwing verify never propagates -------------------------------------------

test('a throwing verify is contained; _state.errors === 1', async () => {
  const { observer, sent } = observerWith({
    verify: () => { throw new Error('verify exploded'); },
  });
  observer.observeFrame(fakeSession(), deltaFrame());
  await settleVerify();
  assert.equal(observer._state.errors, 1);
  assert.equal(sent.length, 0);
});

test('a rejecting verify promise is contained as an error, never thrown', async () => {
  const { observer, sent } = observerWith({
    verify: () => Promise.reject(new Error('verify rejected')),
  });
  observer.observeFrame(fakeSession(), deltaFrame());
  await settleVerify();
  assert.equal(observer._state.errors, 1);
  assert.equal(sent.length, 0);
});

// ---- module surface ---------------------------------------------------------------------

test('the module exposes a lazily built default observer and createObserver', async () => {
  assert.equal(typeof ComposerRowDivergence.createObserver, 'function');
  assert.equal(typeof ComposerRowDivergence.observeFrame, 'function');
  // The default observer runs with browser defaults: without _isClientCodexSession
  // injected, a non-Codex default predicate means no observation happens at all.
  const before = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'composer-row-divergence.js'), 'utf8');
  assert.match(before, /module\.exports = factory\(\)/);
  assert.match(before, /root\.ComposerRowDivergence = factory\(\)/);
});

test('per-call deps merge over the observer defaults without sharing state', async () => {
  const { observer, sent } = observerWith({});
  const session = fakeSession();
  observer.observeFrame(session, deltaFrame(), { isCodexSession: () => false });
  await settleVerify();
  assert.equal(observer._state.observed, 0, 'per-call isCodexSession=false must gate the frame');
  assert.equal(sent.length, 0);
});

// ---- Wiring, asserted from the files ----------------------------------------------

test('index.html loads composer-row-divergence.js exactly once, before the presentation integration', () => {
  const tag = '<script src="js/terminal/composer-row-divergence.js?v=__CTM_ASSET_EPOCH__"></script>';
  const count = (html.match(new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  assert.equal(count, 1, 'exactly one composer-row-divergence script tag');
  assert.ok(
    html.indexOf(tag) < html.indexOf('<script src="js/terminal-presentation-integration.js?v=__CTM_ASSET_EPOCH__"></script>'),
    'the divergence observer must load before terminal-presentation-integration.js',
  );
});

test('recordStateSyncPaintCandidate hands every frame to the observer as its last statement', () => {
  const start = presentationIntegration.indexOf('function recordStateSyncPaintCandidate(');
  assert.ok(start >= 0, 'recordStateSyncPaintCandidate must exist');
  const bodyEnd = presentationIntegration.indexOf('\n  }', start);
  const body = presentationIntegration.slice(start, bodyEnd);
  const call = 'window.ComposerRowDivergence.observeFrame(session, msg, { isCodexSession: _isClientCodexSession });';
  assert.ok(body.includes(call), 'the exact one-line observeFrame wiring must be present');
  assert.match(body, /typeof window !== 'undefined' && window\.ComposerRowDivergence && typeof _isClientCodexSession === 'function'/,
    'the wiring must guard the module-global lookup so node requires stay safe');
  assert.ok(
    body.indexOf(call) > body.indexOf('schedulePaint(session);'),
    'the observeFrame call must be the last statement of the function',
  );
  // And the node side of that guard: the module stays require-able and callable.
  const { recordStateSyncPaintCandidate } = require('../public/js/terminal-presentation-integration');
  let scheduled = null;
  recordStateSyncPaintCandidate({}, { id: 's', seq: 1 }, (value) => { scheduled = value; });
  assert.ok(scheduled !== null, 'the paint candidate still schedules in node (no ReferenceError)');
});

// ---- line-count ratchet -----------------------------------------------------------

test('index.html stays within its file-size exception ceiling (the probe added exactly one script tag)', () => {
  // The ceiling is the one the file-size lint enforces: the file-level exception in
  // lint/file-size.config.json when the config carries one, else the freeze ledger
  // (freezePath) the lint checks the file against. Both move only in isolated ratchet
  // commits; pinning a literal here would break on every bump.
  const INDEX_HTML = path.join(__dirname, '..', 'public', 'index.html');
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'file-size.config.json'), 'utf8'));
  const exception = (config.exceptions || []).find((entry) => entry.file === 'public/index.html' && !entry.function);
  // The freeze ledger is read by tests/helpers/file-size-ceiling.js alone, never here.
  const ceiling = (exception && exception.maxLines) || frozenCeiling('public/index.html');
  assert.ok(Number.isInteger(ceiling) && ceiling > 0, 'public/index.html has a file-size ceiling');
  // The ceiling is about the PHYSICAL file, not the virtual source a split entry reassembles:
  // a Buffer read (no encoding) is not routed through any split-source reader.
  const physical = fs.readFileSync(INDEX_HTML).toString('utf8');
  const lines = lineCount(physical);
  assert.ok(lines <= ceiling, `public/index.html is ${lines} lines, over the ${ceiling}-line ceiling`);
});

// ---- default observer wiring: browser globals -------------------------------------------

test('the module-level default observer attaches window.ComposerRowDivergence and uses browser globals', async () => {
  const vm = require('node:vm');
  const sent = [];
  const scope = {
    StateSyncClient: {
      verifyFrameContent: () => ({ ok: false, reason: 'content_mismatch', row: 12, expectedDigestPrefix: 'abc', actualDigestPrefix: 'def' }),
    },
    send: (payload) => { sent.push(payload); return true; },
    state: { activeTab: 'session-1' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Date,
  };
  scope.window = scope;
  scope.self = scope;
  scope.globalThis = scope;
  scope.document = { hidden: false };
  vm.createContext(scope);
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'composer-row-divergence.js'), 'utf8');
  vm.runInContext(source, scope);
  assert.equal(typeof scope.window.ComposerRowDivergence, 'object');
  assert.equal(typeof scope.window.ComposerRowDivergence.observeFrame, 'function');
  // index.html's wiring passes { isCodexSession: _isClientCodexSession } per call; the
  // default observer merges it over the browser defaults (send/verify/hidden/activeTab).
  const session = { _id: 'session-1', term: fakeTerminal(), _webglAddon: {} };
  scope.window.ComposerRowDivergence.observeFrame(session, deltaFrame(), { isCodexSession: () => true });
  await settleVerify();
  assert.equal(sent.length, 1, 'the default observer sends through window.send');
  assert.equal(sent[0].event, 'composer-row-divergence');
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].id, 'session-1');
  assert.equal(sent[0].details.renderer, 'webgl');
  assert.equal(sent[0].details.rowText, '› "I updated the example file" – it runs');
});

test('the module-level default observer reports nothing without a per-call isCodexSession', async () => {
  const vm = require('node:vm');
  const sent = [];
  const scope = {
    StateSyncClient: { verifyFrameContent: () => ({ ok: true }) },
    send: (payload) => { sent.push(payload); return true; },
    state: { activeTab: 'session-1' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Date,
  };
  scope.window = scope;
  scope.self = scope;
  scope.globalThis = scope;
  scope.document = { hidden: false };
  vm.createContext(scope);
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'composer-row-divergence.js'), 'utf8');
  vm.runInContext(source, scope);
  scope.window.ComposerRowDivergence.observeFrame(fakeSession(), deltaFrame());
  await settleVerify();
  assert.equal(sent.length, 0, 'browser-default isCodexSession is false: no observation');
});
