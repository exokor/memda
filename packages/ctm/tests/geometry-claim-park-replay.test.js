'use strict';

// A geometry claim that
// fails a precondition the SAME socket controls ('not-subscribed', 'not-visible') is
// parked on the socket with its original expectedOwnerGeneration and replayed -- letting
// the CAS decide -- once set-visible/subscribe makes the precondition true, instead of
// being dropped on the floor forever (the warm-switch race this file addresses).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const handler = require('../lib/session-geometry-authority-handler');

function makeClaimMsg({ id = 's1', socketGeneration = 1, intent = 'activation', expectedOwnerGeneration = 0, measurementId = 1, cols = 80, rows = 24 } = {}) {
  return {
    type: 'terminal-geometry-claim-v2',
    id,
    socketGeneration,
    intent,
    expectedOwnerGeneration,
    measurement: {
      schemaVersion: 2, measurementId, socketGeneration, layoutEpoch: 1, visibilityEpoch: 1, cols, rows, source: 'fit',
    },
  };
}

// Builds a fresh fake-deps environment satisfying every REQUIRED_DEPS entry with the
// minimum behavior needed to drive a claim to 'accepted' when preconditions hold, plus
// hooks the tests use to observe/override behavior (acks, diagnostics, isSubscribed,
// and the current lease).
function makeEnv({ ptyCols = 80, ptyRows = 24 } = {}) {
  const acks = [];
  const diagnostics = [];
  const commits = [];
  let subscribed = true;
  let lease = null; // no incumbent owner by default -- ownerGeneration 0
  const session = { id: 's1', _ptyCols: ptyCols, _ptyRows: ptyRows, ptyProcess: {}, clients: [] };
  const sessions = new Map([['s1', session]]);

  const deps = {
    _applyForcedClaimConvergence: () => null,
    _applyPrimaryPtyResize: () => true,
    _broadcastViewerRoles: () => {},
    _cancelGeometryRevokeGrace: () => {},
    _claimGeometryFocus: () => false,
    _clearRowsFlapDebounce: () => {},
    _commitGeometryLease: (_session, _id, nextLease) => {
      commits.push(nextLease);
      lease = nextLease;
      return { status: 'accepted' };
    },
    _executeGeometryRevokeGrace: () => {},
    _geometryDepartGraceUntil: () => 0,
    _geometryFocusClaimedAt: () => 0,
    _geometryFocusClient: () => null,
    _geometryLease: () => lease,
    _geometryRevokeGraceTracker: { has: () => false },
    _lifecycleClientKind: () => 'browser',
    _providerIdFromCmd: () => 'shell',
    _ptyOutputInFlight: () => false,
    _recordTerminalGeometryClaimDiagnostic: () => {},
    _recordViewerDims: () => {},
    _scheduleDeferredRestoreStart: () => {},
    _scheduleGeometryFocusClaim: () => {},
    _scheduleSecondaryPush: () => {},
    _sendTerminalGeometryClaimAckV2: (_ws, payload) => { acks.push(payload); },
    _sessionHasEligibleGeometryCandidate: () => false,
    _viewerDimensions: () => null,
    CTM_FRESH_PROCESS_ADOPT_ENABLED: false,
    CTM_FRESH_PROCESS_ADOPT_MS: 0,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED: false,
    CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED: true,
    GEOMETRY_OWNER_MIN_HOLD_MS: 5000,
    getSession: (id) => sessions.get(id) || null,
    isSubscribed: () => subscribed,
    isSecondaryViewer: () => false,
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
  };
  handler.configure(deps);

  return {
    acks,
    diagnostics,
    commits,
    session,
    setSubscribed: (value) => { subscribed = value; },
    setLease: (nextLease) => { lease = nextLease; },
    lastAck: () => acks[acks.length - 1],
  };
}

function makeWs({ visible = false, subscribedSurface = 's1' } = {}) {
  return {
    readyState: 1,
    socketGeneration: 1,
    clientId: 'client-1',
    clientBuild: {},
    viewing: visible ? new Set([subscribedSurface]) : new Set(),
  };
}

test('(a) claim from a subscribed but not-visible socket is rejected and parked', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  const ack = env.lastAck();
  assert.equal(ack.disposition, 'rejected');
  assert.equal(ack.reason, 'not-visible');
  assert.ok(ws._geometryClaimAwaitingPrecondition instanceof Map);
  assert.equal(ws._geometryClaimAwaitingPrecondition.get('s1').reason, 'not-visible');
});

test('(b) making the surface visible and replaying re-runs the claim to acceptance', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  assert.equal(env.acks.length, 1);

  ws.viewing.add('s1');
  const outcome = handler.replayParkedGeometryClaim(ws, 's1');
  assert.equal(outcome.replayed, true);
  assert.equal(outcome.disposition, 'accepted');

  assert.equal(env.acks.length, 2);
  assert.equal(env.acks[1].disposition, 'accepted');
  assert.equal(ws._geometryClaimAwaitingPrecondition.has('s1'), false);
  // a park now records a diagnostic too (retained-viewer design, replay-drop evidence); assert by event
  assert.deepEqual(env.diagnostics.map((d) => d.event), ['terminal-geometry-claim-parked', 'terminal-geometry-claim-replayed']);
});

test('(c) replay after the lease has moved on is rejected on owner-generation-mismatch and never commits', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ expectedOwnerGeneration: 0 }));
  assert.equal(env.acks[0].reason, 'not-visible');

  // The lease moved to ownerGeneration 1 while the claim sat parked.
  env.setLease({ clientId: '', socketGeneration: 0, ownerGeneration: 1, measurementId: 0, layoutEpoch: 0, cols: 0, rows: 0 });
  ws.viewing.add('s1');
  const commitsBefore = env.commits.length;
  const outcome = handler.replayParkedGeometryClaim(ws, 's1');
  assert.equal(outcome.replayed, true);
  assert.equal(outcome.disposition, 'rejected');
  assert.equal(env.lastAck().reason, 'owner-generation-mismatch');
  assert.equal(env.commits.length, commitsBefore, 'lease commit must not be invoked on a rejected replay');
});

test('(d) an expired park is dropped without replaying or acking', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  const parkedAt = ws._geometryClaimAwaitingPrecondition.get('s1').parkedAt;
  ws.viewing.add('s1');
  const acksBefore = env.acks.length;
  const outcome = handler.replayParkedGeometryClaim(ws, 's1', { now: parkedAt + handler.GEOMETRY_CLAIM_PARK_TTL_MS + 1 });
  assert.deepEqual(outcome, { replayed: false, reason: 'expired' });
  assert.equal(env.acks.length, acksBefore, 'an expired park must never ack');
  assert.equal(ws._geometryClaimAwaitingPrecondition.has('s1'), false);
});

test('(e) two parks for the same session replay only the newest claim', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ measurementId: 1 }));
  handler.handleSessionGeometryClaim(ws, makeClaimMsg({ measurementId: 2 }));
  assert.equal(ws._geometryClaimAwaitingPrecondition.size, 1, 'newest park replaces the older one for the same session');
  assert.equal(ws._geometryClaimAwaitingPrecondition.get('s1').claim.measurement.measurementId, 2);

  ws.viewing.add('s1');
  handler.replayParkedGeometryClaim(ws, 's1');
  const replayAck = env.lastAck();
  assert.equal(replayAck.measurementId, 2, 'only the newest parked claim is replayed');
});

test('(f) a not-subscribed park replays only once isSubscribed returns true', () => {
  const env = makeEnv();
  env.setSubscribed(false);
  const ws = makeWs({ visible: true }); // surface already visible; only subscription is missing
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  assert.equal(env.lastAck().reason, 'not-subscribed');
  assert.equal(ws._geometryClaimAwaitingPrecondition.get('s1').reason, 'not-subscribed');

  // Still not subscribed: replay must refuse to fire.
  let outcome = handler.replayParkedGeometryClaim(ws, 's1');
  assert.equal(outcome.replayed, false);
  assert.equal(outcome.reason, 'precondition-still-false');
  assert.equal(ws._geometryClaimAwaitingPrecondition.has('s1'), true, 'a still-failing replay leaves the park in place');

  // Flip isSubscribed true -- the SAME park must now replay (no re-park needed).
  env.setSubscribed(true);
  outcome = handler.replayParkedGeometryClaim(ws, 's1');
  assert.equal(outcome.replayed, true);
  assert.equal(outcome.disposition, 'accepted');
});

test('(g) a replay whose precondition is still false leaves the park in place; the next replay once visible succeeds', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  handler.handleSessionGeometryClaim(ws, makeClaimMsg());
  assert.ok(ws._geometryClaimAwaitingPrecondition.has('s1'));

  // Still not visible: a subscribe-path replay can fire shortly after the park while the socket is
  // still not visible and CONSUME the park, so a set-visible that follows has nothing to replay
  // (terminal-geometry-claim-replay-dropped precondition-still-false subscribed:true visible:false).
  const outcome = handler.replayParkedGeometryClaim(ws, 's1');
  assert.deepEqual(outcome, { replayed: false, reason: 'precondition-still-false' });
  assert.equal(ws._geometryClaimAwaitingPrecondition.size, 1, 'the park must survive a premature replay');
  assert.ok(env.diagnostics.some((d) => d.event === 'terminal-geometry-claim-replay-dropped' && d.detail?.reason === 'precondition-still-false'));

  ws.viewing.add('s1');
  const second = handler.replayParkedGeometryClaim(ws, 's1');
  assert.equal(second.replayed, true);
  assert.equal(ws._geometryClaimAwaitingPrecondition.size, 0);
  assert.equal(env.acks.length, 2);
  assert.equal(env.acks[1].disposition, 'accepted');
});

test('(h) 200 alternating visible/hidden flips never grow the park map past one entry, and replays never exceed visible transitions', () => {
  const env = makeEnv();
  const ws = makeWs({ visible: false });
  let visibleTransitions = 0;
  let replayCount = 0;
  for (let i = 0; i < 200; i += 1) {
    // Claim while hidden -- parks.
    handler.handleSessionGeometryClaim(ws, makeClaimMsg({ measurementId: i + 1 }));
    assert.ok(ws._geometryClaimAwaitingPrecondition.size <= 1, `park map grew past one entry at iteration ${i}`);
    // Flip visible and replay (mirrors handleSetVisible's nextVisible loop).
    ws.viewing.add('s1');
    visibleTransitions += 1;
    const outcome = handler.replayParkedGeometryClaim(ws, 's1');
    if (outcome.replayed) replayCount += 1;
    assert.equal(ws._geometryClaimAwaitingPrecondition.size, 0);
    // Flip hidden again for the next iteration.
    ws.viewing.delete('s1');
  }
  assert.ok(replayCount <= visibleTransitions, 'replays must never exceed the number of visible transitions');
});

// bin/delivery-contract-lint.js's `analyze()` takes a Map<relPath, text> so a fixture can
// drive it without touching disk (same pattern as bin/keyframe-req-sender-lint.js's `analyze()`,
// tested the same way). This file is repurposed as the lint's own test home.
//
// The fixture below uses `bootstrapOwnsProjection` (a config-listed forbidden identifier) rather
// than the illustrative `visibleSessions` example: `visibleSessions` collides with
// unrelated legitimate local variables already live in public/index.html (sidebar list
// expand/collapse) and lib/client-health-ingest.js (a renderer health-report field) -- the SAME
// class of false positive the lint's addendum already excluded
// `activeSessionId`/`clientVisibility`/etc. for. The lint's forbidden-identifier list is the
// proven-safe subset for exactly that reason (see the lint's own file header);
// `bootstrapOwnsProjection` demonstrates the same "a forbidden identifier fails the lint" bite
// without reintroducing a false positive on the real tree.
const delivery = require('../bin/delivery-contract-lint');

const _deliveryConfig = delivery.loadConfig(path.join(__dirname, '..', 'lint', 'delivery-contract.config.json'));
// Walking the whole public/lib/workers tree is a few seconds; do it once for this file's whole
// suite rather than once per test (each test only needs a shallow Map clone to mutate).
const _realSources = delivery.collectSources();
// Comment-stripping the ~1000-file, ~5 MB tree is the dominant cost of
// analyze() -- without sharing the mask cache across these 8 tests, each one re-strips the WHOLE
// tree from scratch even though only 1-2 files differ from the pristine baseline, which is what
// made this file run 21-31s per tools/deflake.sh run (2/5 over 30s -- half the unit tier's 60s
// budget). Warm it ONCE here; each test clones it (cheap: reference copies) and deletes only the
// file(s) it mutates, so analyze() only re-strips what actually changed.
const _realMaskCache = delivery.warmMaskCache(_realSources);

function deliveryConfig() {
  return _deliveryConfig;
}

function realSources() {
  return _realSources;
}

// mutatedRels: the relPath(s) a test is about to change in its cloned `sources` Map -- those
// entries are dropped from the cloned cache so analyze() recomputes them; every other file's
// mask is reused from the pristine warm cache.
function cacheFor(...mutatedRels) {
  const cache = new Map(_realMaskCache);
  for (const rel of mutatedRels) cache.delete(rel);
  return cache;
}

test('a fixture forbidden identifier fails the lint; the real tree passes', () => {
  const config = deliveryConfig();
  const clean = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(clean.ok, true, `real tree must pass: ${clean.violations.join('; ')}`);

  const dirty = new Map(realSources());
  dirty.set('lib/fixture-t10-forbidden.js', 'const x = bootstrapOwnsProjection;\n');
  const result = delivery.analyze(dirty, config, cacheFor('lib/fixture-t10-forbidden.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /^lib\/fixture-t10-forbidden\.js:1:/.test(v)), `expected a file:line violation, got: ${result.violations.join('; ')}`);
});

test('a second type: \'view\' in public/ fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const indexHtml = dirty.get('public/index.html');
  dirty.set('public/index.html', `${indexHtml}\nfunction _t10Extra() { send({ type: 'view', ids: [] }); }\n`);
  const result = delivery.analyze(dirty, config, cacheFor('public/index.html'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /type: 'view' occurs 2 time\(s\)/.test(v)), `expected a second-sender violation, got: ${result.violations.join('; ')}`);
});

test('a try inside _declareView fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const indexHtml = dirty.get('public/index.html');
  const anchor = 'function _declareView(reason) {';
  const insertAt = indexHtml.indexOf(anchor) + anchor.length;
  dirty.set('public/index.html', `${indexHtml.slice(0, insertAt)}\n  try { void 0; } catch (e) { void e; }\n${indexHtml.slice(insertAt)}`);
  const result = delivery.analyze(dirty, config, cacheFor('public/index.html'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /_declareView body must not contain try/.test(v)), `expected a try-in-body violation, got: ${result.violations.join('; ')}`);
});

test('an unpinned _requestStateSyncKeyframe( caller fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('public/js/terminal/fixture-t10-caller.js', "function f(id){ _requestStateSyncKeyframe(id, { reason: 'x' }); }\n");
  const result = delivery.analyze(dirty, config, cacheFor('public/js/terminal/fixture-t10-caller.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /unexpected _requestStateSyncKeyframe\(/.test(v)), `expected an unpinned-caller violation, got: ${result.violations.join('; ')}`);
});

test('a disposition literal outside {emitted, declined, unknown-session} fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const svc = dirty.get('lib/headless-term-service.js');
  dirty.set('lib/headless-term-service.js', `${svc}\nconst _t10Bogus = { disposition: 'timed-out' };\n`);
  const result = delivery.analyze(dirty, config, cacheFor('lib/headless-term-service.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /disposition 'timed-out' outside the pinned enum/.test(v)), `expected a disposition violation, got: ${result.violations.join('; ')}`);
});

test('channel: \'frame\' resurrected anywhere fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('lib/fixture-t10-channel.js', "wsSend(ws, payload, { channel: 'frame' });\n");
  const result = delivery.analyze(dirty, config, cacheFor('lib/fixture-t10-channel.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /'channel: frame' admission tag/.test(v)), `expected a channel:frame violation, got: ${result.violations.join('; ')}`);
});

test('a raw client.send( inside the frame fan-out body fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  // The fan-out body lives in config.frameFanoutFile (server.js before the split, a server/init/
  // file after it); the mutation must land in the file the check reads.
  const fanoutRel = config.frameFanoutFile;
  const serverJs = dirty.get(fanoutRel);
  const anchor = "if (msg.type === 'frame') {";
  const insertAt = serverJs.indexOf(anchor) + anchor.length;
  assert.ok(insertAt > anchor.length, `frame fan-out anchor not found in ${fanoutRel}`);
  dirty.set(fanoutRel, `${serverJs.slice(0, insertAt)}\n    client.send(JSON.stringify({}));\n${serverJs.slice(insertAt)}`);
  const result = delivery.analyze(dirty, config, cacheFor(fanoutRel));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /must route through sendFrame\(\), not client\.send\(/.test(v)), `expected a raw-send violation, got: ${result.violations.join('; ')}`);
});

// checkS45Order pins the ordering invariant --
// `_reserveColdSurfaceBootstrap(` must run BEFORE `_declareView('activate')` in the SAME
// activation function, on both s45Pairs entries. Swapping the order in one of them (here,
// _selectWarmSession, the warm path) must fail the lint.
test('order swapped (declare before reserve) fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const indexHtml = dirty.get('public/index.html');
  const reserveCall = '_reserveColdSurfaceBootstrap(s, id, _lastDeclaredView.ids.has(id));';
  const declareCall = "_declareView('activate');";
  const fnAnchor = 'function _selectWarmSession(id) {';
  const fnStart = indexHtml.indexOf(fnAnchor);
  assert.notEqual(fnStart, -1, '_selectWarmSession must exist');
  const reserveIdx = indexHtml.indexOf(reserveCall, fnStart);
  const declareIdx = indexHtml.indexOf(declareCall, fnStart);
  assert.notEqual(reserveIdx, -1, 'fixture assumption: reserve call text must match the live source');
  assert.notEqual(declareIdx, -1, 'fixture assumption: declare call text must match the live source');
  assert.ok(reserveIdx < declareIdx, 'fixture assumption: reserve currently precedes declare on the real tree');
  const before = indexHtml.slice(0, reserveIdx);
  const between = indexHtml.slice(reserveIdx + reserveCall.length, declareIdx);
  const after = indexHtml.slice(declareIdx + declareCall.length);
  // Swap: declare first, then reserve -- reproduces the exact race this check exists to catch.
  const swapped = before + declareCall + between + reserveCall + after;
  dirty.set('public/index.html', swapped);
  const result = delivery.analyze(dirty, config, cacheFor('public/index.html'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /must reserve the base transaction .* BEFORE declaring the view/.test(v)), `expected an order violation, got: ${result.violations.join('; ')}`);
});

// The keyframe-caller pin is FILE + ENCLOSING FUNCTION. A heal added elsewhere in an
// already-pinned file (here: index.html, outside onSnapshot/_requestVisibleSessionAttach/
// _stateSyncFrameDeps) fails even though the file's total count is not the point.
test('a _requestStateSyncKeyframe( caller outside the pinned functions of a pinned file fails', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const indexHtml = dirty.get('public/index.html');
  dirty.set('public/index.html', `${indexHtml}\nfunction _s10Heal(id) { _requestStateSyncKeyframe(id, { reason: 'heal' }); }\n`);
  const result = delivery.analyze(dirty, config, cacheFor('public/index.html'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /caller outside the pinned functions/.test(v)), result.violations.join('; '));
});

test('a pinned function that disappears (renamed) fails instead of silently passing', () => {
  const config = { ...deliveryConfig(), keyframeCallers: [...deliveryConfig().keyframeCallers, { file: 'public/index.html', fn: '_s10NoSuchFunction', count: 1 }] };
  const result = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /pinned keyframe caller function _s10NoSuchFunction not found/.test(v)), result.violations.join('; '));
});

test('a missing frame-fanout anchor or disposition file is a violation, not a skip', () => {
  const noAnchor = delivery.analyze(realSources(), { ...deliveryConfig(), frameFanoutAnchor: "if (msg.type === 's10-renamed') {" }, new Map(_realMaskCache));
  assert.equal(noAnchor.ok, false);
  assert.ok(noAnchor.violations.some((v) => /frame fan-out anchor .* not found/.test(v)), noAnchor.violations.join('; '));
  const dirty = new Map(realSources());
  dirty.delete('lib/headless-term-service.js');
  const noFile = delivery.analyze(dirty, deliveryConfig(), cacheFor('lib/headless-term-service.js'));
  assert.equal(noFile.ok, false);
  assert.ok(noFile.violations.some((v) => /lib\/headless-term-service\.js: file not found/.test(v)), noFile.violations.join('; '));
});

test('a computed disposition carrying an out-of-enum literal, or no literal at all, fails', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const svc = dirty.get('lib/headless-term-service.js');
  dirty.set('lib/headless-term-service.js', `${svc}\nconst _s10a = { disposition: ok ? 'emitted' : 'nacked' };\nconst _s10b = { disposition: someVar };\n`);
  const result = delivery.analyze(dirty, config, cacheFor('lib/headless-term-service.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /disposition 'nacked' outside the pinned enum/.test(v)), result.violations.join('; '));
  assert.ok(result.violations.some((v) => /disposition value 'someVar' is not built from enum literals/.test(v)), result.violations.join('; '));
});

test('an anchor quoted in a comment earlier in the file never shadows the real function', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const indexHtml = dirty.get('public/index.html');
  // A comment quoting the anchor ABOVE an unrelated function, then the REAL _declareView with a
  // try in its body: a raw-text anchor search would land on the comment and brace-walk into
  // _s10Other's body, missing the try entirely.
  const anchor = 'function _declareView(reason) {';
  const at = indexHtml.indexOf(anchor);
  const withComment = `${indexHtml.slice(0, at)}// see ${anchor}\nfunction _s10Other() { return 1; }\n${indexHtml.slice(at, at + anchor.length)}\n  try { void 0; } catch (e) { void e; }\n${indexHtml.slice(at + anchor.length)}`;
  dirty.set('public/index.html', withComment);
  const result = delivery.analyze(dirty, config, cacheFor('public/index.html'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /_declareView body must not contain try/.test(v)), result.violations.join('; '));
});

test('the delegated keyframe-req sender lint must stay in the lint chain', () => {
  const dirty = new Map(realSources());
  dirty.set('lint/lint-chain.json', dirty.get('lint/lint-chain.json').replace('"bin/keyframe-req-sender-lint.js"', '"bin/s10-removed.js"'));
  const result = delivery.analyze(dirty, deliveryConfig(), cacheFor('lint/lint-chain.json'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /required delegate lint bin\/keyframe-req-sender-lint\.js is not in the lint chain/.test(v)), result.violations.join('; '));
});

// The lint's two new funnel-reaching pins -- `recoveryCallers` (callers of
// `_requestStateSyncAuthoritativeRecovery(`) and `restoreRequestCallers.{state,heal}` (callers of
// `_sendTerminalRestoreRequest(` whose type argument is funnel-shaped: a literal 'reflow'/
// 'reconcile', or a non-literal expression that could resolve to one). The following red fixtures pin them.

test('a new unpinned _sendTerminalRestoreRequest(id, \'reflow\') caller fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('public/js/terminal/fixture-t0-restore.js', "function f(id){ _sendTerminalRestoreRequest(id, 'reflow', {}); }\n");
  const result = delivery.analyze(dirty, config, cacheFor('public/js/terminal/fixture-t0-restore.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /unexpected literal 'reflow'\/'reconcile' _sendTerminalRestoreRequest\(/.test(v)), `expected an unpinned funnel violation, got: ${result.violations.join('; ')}`);
});

test('a computed _sendTerminalRestoreRequest( type argument outside a pinned function fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('public/js/terminal/fixture-t0-computed.js', "function f(id, cond){ _sendTerminalRestoreRequest(id, cond ? 'reflow' : 'reconcile', {}); }\n");
  const result = delivery.analyze(dirty, config, cacheFor('public/js/terminal/fixture-t0-computed.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /unexpected computed _sendTerminalRestoreRequest\(/.test(v)), `expected a computed-type violation, got: ${result.violations.join('; ')}`);
});

test('an unpinned _requestStateSyncAuthoritativeRecovery( caller fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('public/js/terminal/fixture-t0-recovery.js', "function f(s, id){ _requestStateSyncAuthoritativeRecovery(s, id, 'x', {}); }\n");
  const result = delivery.analyze(dirty, config, cacheFor('public/js/terminal/fixture-t0-recovery.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /unexpected _requestStateSyncAuthoritativeRecovery\( caller outside the pinned recovery set/.test(v)), `expected an unpinned recovery violation, got: ${result.violations.join('; ')}`);
});

test('a count increase at a pinned restoreRequestCallers function fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  const runtime20 = dirty.get('public/js/terminal/runtime-20.js');
  const anchor = 'function _reloadCodexResumeRender(s) {';
  const insertAt = runtime20.indexOf(anchor) + anchor.length;
  assert.notEqual(insertAt, -1 + anchor.length, '_reloadCodexResumeRender must exist');
  dirty.set('public/js/terminal/runtime-20.js',
    `${runtime20.slice(0, insertAt)}\n  _sendTerminalRestoreRequest(s && s.id, 'reflow', {});\n${runtime20.slice(insertAt)}`);
  const result = delivery.analyze(dirty, config, cacheFor('public/js/terminal/runtime-20.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /expected exactly 1 funnel-shaped _sendTerminalRestoreRequest\( call site\(s\) in _reloadCodexResumeRender \(state\), found 2/.test(v)), `expected a count-mismatch violation, got: ${result.violations.join('; ')}`);
});

test('a stale/renamed recoveryCallers pin is a violation, not a silent skip', () => {
  const config = { ...deliveryConfig(), recoveryCallers: [...deliveryConfig().recoveryCallers, { file: 'public/js/terminal/runtime-19.js', fn: '_t0NoSuchRecoveryFn', count: 1 }] };
  const result = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /pinned _requestStateSyncAuthoritativeRecovery\( caller function _t0NoSuchRecoveryFn not found/.test(v)), result.violations.join('; '));
});

// The real tree's
// heal list is now empty and healMustBeEmpty is true, so this no longer proves anything against
// the real config -- inject a heal pin to prove the enforcement itself still fires.
test('config.healMustBeEmpty=true fails while restoreRequestCallers.heal is non-empty', () => {
  const base = deliveryConfig();
  const config = {
    ...base,
    healMustBeEmpty: true,
    restoreRequestCallers: {
      ...base.restoreRequestCallers,
      // A synthetic pin (not one of the real, now-deleted heal sites) so this proves only the
      // healMustBeEmpty gate itself, independent of whatever function name would resolve.
      heal: [{ file: 'public/js/terminal/runtime-19.js', fn: '_t0SyntheticHealFn', count: 1 }],
    },
  };
  const result = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /restoreRequestCallers\.heal must be empty/.test(v)), result.violations.join('; '));
});

test('the real tree passes with healMustBeEmpty=true and an empty heal list', () => {
  const config = deliveryConfig();
  assert.deepEqual(config.restoreRequestCallers.heal, [], 'empties restoreRequestCallers.heal');
  assert.equal(config.healMustBeEmpty, true, 'flips healMustBeEmpty to true');
  const result = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(result.ok, true, `real tree must pass: ${result.violations.join('; ')}`);
});

test('the real tree\'s recoveryCallers and restoreRequestCallers pins are internally consistent', () => {
  const config = deliveryConfig();
  const result = delivery.analyze(realSources(), config, new Map(_realMaskCache));
  assert.equal(result.ok, true, `real tree must pass: ${result.violations.join('; ')}`);
});

// The false 'held'
// input outcome and its deferred-queue/resend workarounds are forbidden identifiers now -- a
// resurrected reference to any of the four fails the lint, same mechanism as the
// bootstrapOwnsProjection fixture above.
test('a resurrected _deferredInputQueue reference fails the lint', () => {
  const config = deliveryConfig();
  const dirty = new Map(realSources());
  dirty.set('lib/fixture-t0-deferred-input-queue.js', 'session._deferredInputQueue = [];\n');
  const result = delivery.analyze(dirty, config, cacheFor('lib/fixture-t0-deferred-input-queue.js'));
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => /^lib\/fixture-t0-deferred-input-queue\.js:1:.*forbidden identifier '_deferredInputQueue'/.test(v)),
    `expected a forbidden-identifier violation, got: ${result.violations.join('; ')}`);
});
