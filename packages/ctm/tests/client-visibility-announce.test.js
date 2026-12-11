'use strict';
// Repurposed from
// the retired client-visibility-announce pin (client-visibility transport deleted).
//
// The full server-fixture version (a real socket asserting ws.viewing after each
// activation path) is exercised by tests/create-subscribe-race.test.js and
// tests/session-paint-authority.test.js against the server's handleView. This file is the
// source-shape half: for every code path the client offers (warm, cold,
// split-restore, split-assign, overview, hello/socket-open, close, renderPaneTree), the call to
// _declareView(reason) is SYNCHRONOUS -- on the same line or within a few statements of the
// state.activeTab/splitRoot mutation, never behind a requestAnimationFrame. A regression that
// puts _declareView back behind an rAF fails this file, not a live census days later.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
// (test hygiene): reads production source text (index.html + its inlined runtime scripts,
// runtime-17.js among them) for pure text-shape assertions -- go through the sanctioned reader/
// extractor pair rather than a bare readFileSync, same pattern as e.g.
// tests/activation-grid-reports-resize.test.js.
const { readDashboardClientSource } = require('../bin/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const html = readDashboardClientSource(root);
// runtime-17.js's own source is inlined into `html` above (EXTRACTED_SOURCE_RE) -- the
// checks below run against the composed blob directly rather than re-reading the file.

function functionBody(source, name) {
  const result = extractFunctionSource(source, name);
  assert.ok(result && result.text, `${name} must exist`);
  return result.text;
}

test('_declareView is the single writer of the view message', () => {
  const matches = html.match(/type:\s*'view'/g) || [];
  assert.equal(matches.length, 1, 'exactly one type: \'view\' sender in index.html');
});

// A synchronous _reserveColdSurfaceBootstrap() call now sits
// between state.activeTab = id; and _declareView('activate') -- reserving the cold surface's
// base transaction before the declaration triggers the worker's keyframes. Still the same
// synchronous tick, still zero rAF between the mutation and the declaration; only the exact
// adjacency changed, not the "no deferral" guarantee this test exists to pin.
test('_selectWarmSession (warm path) declares synchronously, no rAF', () => {
  const body = functionBody(html, '_selectWarmSession');
  const activeTabIdx = body.indexOf('state.activeTab = id;');
  const declareIdx = body.indexOf("_declareView('activate');");
  assert.ok(activeTabIdx >= 0 && declareIdx > activeTabIdx,
    '_declareView must come after state.activeTab = id, both present');
  const between = body.slice(activeTabIdx, declareIdx + "_declareView('activate');".length);
  assert.match(between, /_reserveColdSurfaceBootstrap\(/,
    'the reservation must be the thing standing between the mutation and the declaration');
  assert.doesNotMatch(between, /requestAnimationFrame|setTimeout/,
    '_declareView must be called synchronously, no rAF/timer between activeTab and the declaration');
  assert.doesNotMatch(body, /requestAnimationFrame/, 'the warm path must not defer through rAF');
});

test('the cold path (_commitSurfaceVisibility) declares synchronously and unconditionally', () => {
  const body = functionBody(html, '_commitSurfaceVisibility');
  assert.match(body, /_declareView\('activate'\);/);
  // The old deferSubscriptionUntilL0 conditional gate is gone -- the call is unconditional.
  assert.doesNotMatch(body, /deferSubscriptionUntilL0/);
});

test('all three split-assign/split-restore routes in _routeSurfaceResumeInSplit declare synchronously', () => {
  const body = functionBody(html, '_routeSurfaceResumeInSplit');
  const calls = body.match(/_declareView\('split'\)/g) || [];
  assert.equal(calls.length, 3, 'all three routes (active split, saved-layout revival, focused-pane assign) must declare');
  assert.doesNotMatch(body, /requestAnimationFrame\(\s*\)\s*=>\s*{[^}]*_declareView/, 'no route may defer the declaration through rAF');
});

test('showStandupDashboard (overview) declares view for the overview activation', () => {
  const start = html.indexOf('state.activeTab = SESSIONS_OVERVIEW_TAB_ID;');
  assert.notEqual(start, -1);
  const nearby = html.slice(start, start + 600);
  assert.match(nearby, /_declareView\('overview'\)/);
});

test('hello re-declares the view once, synchronously, resetting the dedupe key', () => {
  const body = functionBody(html, 'handleServerHello');
  assert.match(body, /_lastDeclaredViewKey = null;\s*\n\s*_declareView\('socket-open'\);/);
});

test('renderPaneTree declares view on both the no-split and split-built exits', () => {
  const body = functionBody(html, 'renderPaneTree');
  const calls = body.match(/_declareView\('split'\)/g) || [];
  assert.equal(calls.length, 2, 'both the early no-split return and the split-built tail must declare');
});

test('the old subscription functions and their per-socket dedupe ledgers are gone', () => {
  for (const dead of ['_subscribeVisibleSessions', '_desiredSubscribedSessionIds', '_lastSentVisibleKey', '_sendClientVisibility', '_sendClientVisibilityDebounced', '_flushClientVisibilityOnReconnect']) {
    assert.doesNotMatch(html, new RegExp(`function ${dead}\\(`), `${dead} must be deleted, not aliased`);
  }
});

test('the liveness watchdog no longer re-subscribes before its keyframe request (runtime-17.js)', () => {
  assert.doesNotMatch(html, /type:\s*'subscribe'/);
});

// ---------------------------------------------------------------------------------------------
// The client half of "a hidden window is not a frame viewer". The REAL _declareView body is sliced out
// of the composed dashboard client source (the readDashboardClientSource + extractFunctionSource
// pair this file already uses) and evaluated with `new Function` against fakes for every free
// identifier it reads, so the assertions are about the shipped function, not a re-implementation.
// Lives in this file (not a new tests/ file) because tests/ sits at its file-count ratchet ceiling.
//
// Pinned here:
//   * hidden -> { type:'view', ids: [], activeId, shownIds, reason:'window-hidden' } (exactly);
//   * The local ledger (_lastDeclaredView), the bootstrap retirement and the WebGL upgrade
//     are untouched by a window-hidden declaration; the key is written so the next visible
//     declaration is never deduped against it;
//   * a repeat hidden call is deduped (no second send);
//   * visible -> { type:'view', ids, activeId, reason } with NO shownIds key, and the ledger is
//     written as before;
//   * source shape: the visibilitychange hidden branch calls _declareView('window-hidden') before
//     its early return.
const DECLARE_VIEW_SRC = extractFunctionSource(html, '_declareView', { kind: 'function' }).text;

// Builds one isolated instance of the real _declareView with every free identifier faked.
// `ledgerSeed` stands in for the module-scope `let _lastDeclaredView` binding.
function makeDeclareView(opts = {}) {
  const sent = [];
  const calls = { retire: [], webgl: [] };
  const ledgerSeed = opts.ledgerSeed || { ids: new Set(['seed']), activeId: 'seed' };
  const state = { activeTab: 'a', _socketGeneration: 'g1' };
  const documentStub = { visibilityState: opts.visibilityState || 'hidden' };
  const shown = opts.shown || ['b', 'a'];
  const reviewIds = opts.reviewIds || [];
  const sendResult = opts.sendResult !== undefined ? opts.sendResult : true;
  const factory = new Function(
    'document', 'state', 'send', '_collectVisibleSessionIds', '_collectReviewIds', '_scheduleActiveTerminalWebglUpgrade',
    '_retireDepartedTerminalBootstrapAwaitingLive', '__ledgerSeed',
    `let _lastDeclaredViewKey = null;
let _lastDeclaredViewSocketGeneration = null;
let _lastDeclaredView = __ledgerSeed;
${DECLARE_VIEW_SRC}
return {
  declare: _declareView,
  snapshot: () => ({ key: _lastDeclaredViewKey, gen: _lastDeclaredViewSocketGeneration, ledger: _lastDeclaredView }),
};`,
  );
  const api = factory(
    documentStub,
    state,
    (payload) => { sent.push(payload); return sendResult; },
    () => shown,
    () => reviewIds,
    (id, reason) => { calls.webgl.push([id, reason]); return true; },
    (previousIds, nextIds) => { calls.retire.push([previousIds, nextIds]); },
    ledgerSeed,
  );
  return { api, sent, calls, state, documentStub, ledgerSeed, reviewIds };
}

test('a hidden window declares ids [] + shownIds and leaves the local ledger alone', () => {
  const h = makeDeclareView({ visibilityState: 'hidden', shown: ['b', 'a'] });

  assert.equal(h.api.declare('window-hidden'), true);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    type: 'view', ids: [], activeId: 'a', shownIds: ['a', 'b'], reason: 'window-hidden', reviewIds: [],
  }, 'exactly the window-hidden shape: sorted shownIds, empty frame subscription, reviewIds declared');
  assert.equal(h.api.snapshot().ledger, h.ledgerSeed, '_lastDeclaredView is never written on the hidden path');
  assert.deepEqual(h.api.snapshot().ledger.ids, new Set(['seed']));
  assert.equal(h.state._lastDeclaredView, undefined, 'state._lastDeclaredView mirror untouched too');
  assert.deepEqual(h.calls.retire, [], 'bootstrap retirement must not run for a hidden declaration');
  assert.deepEqual(h.calls.webgl, [], 'no WebGL upgrade scheduling while hidden');
  assert.equal(h.api.snapshot().key, 'window-hidden|a|a,b|', 'the hidden key is written for dedupe (reviewIds joined)');
  assert.equal(h.api.snapshot().gen, 'g1');

  // A repeat hidden declaration (same generation) is deduped -- no second send.
  assert.equal(h.api.declare('window-hidden'), true);
  assert.equal(h.sent.length, 1, 'the hidden key dedupes a repeat hidden declaration');
});

test('the visible declaration sends the old shape (no shownIds), updates the ledger, retires bootstraps', () => {
  const h = makeDeclareView({ visibilityState: 'hidden', shown: ['b', 'a'] });
  h.api.declare('window-hidden');

  h.documentStub.visibilityState = 'visible';
  assert.equal(h.api.declare('activate'), true);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[1], { type: 'view', ids: ['a', 'b'], activeId: 'a', reason: 'activate', reviewIds: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(h.sent[1], 'shownIds'), false,
    'the visible path must not carry shownIds');
  const snap = h.api.snapshot();
  assert.notEqual(snap.ledger, h.ledgerSeed, 'the visible path writes the ledger');
  assert.deepEqual(snap.ledger, { ids: new Set(['a', 'b']), activeId: 'a' });
  assert.equal(h.state._lastDeclaredView, snap.ledger, 'state mirror updated');
  assert.equal(snap.key, 'a|a,b|', 'the visible key never equals the hidden key');
  assert.equal(h.calls.retire.length, 1, 'bootstrap retirement runs once on the visible ledger change');
  assert.equal(h.calls.webgl.length, 1, 'the WebGL upgrade is scheduled on the visible path');
});

test('a hidden declaration whose send fails reports false without scheduling the WebGL upgrade', () => {
  const h = makeDeclareView({ visibilityState: 'hidden', sendResult: false });
  assert.equal(h.api.declare('window-hidden'), false);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.calls.webgl, [], 'a hidden send failure must not schedule a WebGL upgrade');
  assert.equal(h.api.snapshot().ledger, h.ledgerSeed);
});

// Review readers are not sessions, so
// ids/shownIds cannot carry them and the server would read an open reader row as unviewed. The frame
// therefore carries `_collectReviewIds()`'s own list on BOTH paths, and the dedupe key includes it so a
// reader opened or closed while the tab set is unchanged still re-declares.
test('reviewIds ride the frame on both paths and take part in the dedupe key', () => {
  const reviewIds = ['native:lead-1:k1', 'worker-9'];
  const h = makeDeclareView({ visibilityState: 'hidden', shown: ['b', 'a'], reviewIds });

  assert.equal(h.api.declare('window-hidden'), true);
  assert.deepEqual(h.sent[0].reviewIds, reviewIds, 'the hidden path declares the open readers');
  assert.equal(h.api.snapshot().key, 'window-hidden|a|a,b|native:lead-1:k1,worker-9',
    'the review ids are part of the hidden dedupe key');
  // A second hidden call with the same readers is deduped; a new reader changes the key and re-sends.
  assert.equal(h.api.declare('window-hidden'), true);
  assert.equal(h.sent.length, 1, 'an unchanged reader set is deduped');

  h.documentStub.visibilityState = 'visible';
  assert.equal(h.api.declare('activate'), true);
  assert.deepEqual(h.sent[1].reviewIds, reviewIds, 'the visible path declares the open readers too');
  assert.deepEqual(h.sent[1].ids, ['a', 'b'], 'the visible path still sends its session ids');
});

test('the visibilitychange hidden branch declares the window-hidden view before its return', () => {
  const start = html.indexOf("if (document.visibilityState !== 'visible') {");
  assert.notEqual(start, -1, 'the hidden branch must exist');
  const end = html.indexOf('return;', start);
  assert.notEqual(end, -1);
  const branch = html.slice(start, end);
  assert.match(branch, /_declareView\('window-hidden'\);/, 'the hidden branch must declare the empty view');
  assert.ok(branch.indexOf("_declareView('window-hidden')") > branch.indexOf("_flowReset("),
    'the declaration is the last statement before the early return');
  // Exactly one type: 'view' literal is pinned by the test above too.
  assert.equal((html.match(/type:\s*'view'/g) || []).length, 1);
});
