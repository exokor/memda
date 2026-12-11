// Frame fan-out drop visibility.
//
// The headlessWorker 'frame' message handler in server.js used to drop a computed state-sync
// frame silently for a session with connected clients: via the restore hold (already counted),
// a targetClientId matching none of the session's clients, or every client failing the
// readyState/attachment-authority gate. Production incident had a mirror frozen for
// 10+ minutes with ZERO console output because none of these paths logged anything.
//
// planFrameFanout (lib/state-sync/frame-fanout.js) is the pure delivery-decision extracted from
// that handler; createDropThrottle (lib/state-sync/drop-throttle.js) is the pure per-key
// accumulate-then-throttled-warn counter used to surface repeated drops without spamming.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { planFrameFanout: planFrameFanoutWithAuthority } = require('../lib/state-sync/frame-fanout');
const { createDropThrottle, createFirstOccurrenceTracker } = require('../lib/state-sync/drop-throttle');
const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

// The real aggregate attachment authority, not a fabricated WeakMap over the client object --
// the retired `client.subscribedSessions` field production code no longer maintains.
// Fix (an earlier review round): a per-TEST factory, not one authority shared across the whole
// file run -- a shared instance let subscriptions from one test's session/clientId reach
// into another test's, which is exactly the cross-test-contamination risk a fresh registry
// per test is supposed to rule out.
function makeAttachmentFixture() {
  const registry = createSessionAttachmentRegistry({ registry: createSessionRuntimeRegistry() });
  const authority = createSessionAttachmentAuthority({ attachmentRegistry: registry });
  let clientSeq = 0;
  function client(over = {}, attachedSessionIds = ['s1']) {
    clientSeq += 1;
    const value = { clientId: 'c1', socketGeneration: clientSeq, readyState: 1, ...over };
    for (const sessionId of attachedSessionIds) {
      authority.subscribe(value, sessionId, { source: 'test' });
    }
    return value;
  }
  function planFrameFanout(clients, opts = {}) {
    return planFrameFanoutWithAuthority(clients, {
      isSubscribed: (c, sessionId) => authority.isSubscribed(c, sessionId),
      ...opts,
    });
  }
  return { authority, client, planFrameFanout };
}

test('planFrameFanout fails loudly without an attachment authority', () => {
  assert.throws(() => planFrameFanoutWithAuthority([], { sessionId: 's1' }), /isSubscribed authority/);
});

test('planFrameFanout: broadcast (no targetClientId) delivers to every ready, subscribed client', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a' });
  const b = client({ clientId: 'b' });
  const plan = planFrameFanout([a, b], { sessionId: 's1' });
  assert.deepStrictEqual(plan.deliverTo, [a, b]);
  assert.strictEqual(plan.dropReason, null);
});

test('planFrameFanout: a not-ready client is skipped, others still receive it — not a drop', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a', readyState: 0 });
  const b = client({ clientId: 'b' });
  const plan = planFrameFanout([a, b], { sessionId: 's1' });
  assert.deepStrictEqual(plan.deliverTo, [b]);
  assert.strictEqual(plan.dropReason, null, 'delivered to at least one client ⇒ not a whole-frame drop');
});

test('planFrameFanout: every client not-ready/unsubscribed ⇒ subscribed-miss drop', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a', readyState: 0 });
  const b = client({ clientId: 'b' }, ['other-session']);
  const plan = planFrameFanout([a, b], { sessionId: 's1' });
  assert.deepStrictEqual(plan.deliverTo, []);
  assert.strictEqual(plan.dropReason, 'subscribed-miss');
});

test('planFrameFanout: targeted keyframe reaching its target is normal routing, not a drop', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a' });
  const b = client({ clientId: 'b' });
  const plan = planFrameFanout([a, b], { sessionId: 's1', targetClientId: 'b' });
  assert.deepStrictEqual(plan.deliverTo, [b]);
  assert.strictEqual(plan.dropReason, null, 'skipping every OTHER client for a targeted keyframe is expected');
});

test('planFrameFanout: targeted keyframe is exact to one socket generation', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const oldSocket = client({ clientId: 'same-client', socketGeneration: 3 });
  const currentSocket = client({ clientId: 'same-client', socketGeneration: 4 });
  const plan = planFrameFanout([oldSocket, currentSocket], {
    sessionId: 's1',
    targetClientId: 'same-client',
    targetSocketGeneration: 4,
  });
  assert.deepStrictEqual(plan.deliverTo, [currentSocket]);
});

test('planFrameFanout: targeted keyframe whose target is not connected ⇒ target-mismatch drop', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a' });
  const b = client({ clientId: 'b' });
  const plan = planFrameFanout([a, b], { sessionId: 's1', targetClientId: 'stale-client-id' });
  assert.deepStrictEqual(plan.deliverTo, []);
  assert.strictEqual(plan.dropReason, 'target-mismatch');
});

test('planFrameFanout: empty client list is not flagged (genuinely no one to send to, not a routing bug)', () => {
  const { planFrameFanout } = makeAttachmentFixture();
  const plan = planFrameFanout([], { sessionId: 's1' });
  assert.deepStrictEqual(plan.deliverTo, []);
  assert.strictEqual(plan.dropReason, null);
});

// This used to be two near-duplicate tests (one plain, one titled
// "...produces the exact drop reason that feeds the recovery path") asserting the identical
// fact from the identical fixture shape. Folded into one test that both proves the drop
// reason AND documents why it matters: a visible-but-unattached client must never resolve
// to silence.
test('planFrameFanout: a client absent from attachment authority fails closed — subscribed-miss, never silence', () => {
  const { planFrameFanout } = makeAttachmentFixture();
  const visibleButUnattached = { clientId: 'a', socketGeneration: 1, readyState: 1 };
  const plan = planFrameFanout([visibleButUnattached], { sessionId: 's1' });
  assert.deepStrictEqual(plan.deliverTo, []);
  // This is the exact string server.js branches on (see 'structural pin: a subscribed-miss
  // whole-frame drop feeds back to the emitter' below) to fire a 'frame-undeliverable'
  // recovery message to the headless worker -- never a silent empty deliverTo with no signal.
  assert.strictEqual(plan.dropReason, 'subscribed-miss');
});

// (delivery-path reset): the invalid-baseline fence gate is deleted from
// planFrameFanout -- client._invalidBaseline is no longer read at all, for diffs OR keyframes.
// Targeting + subscription are the only eligibility tests left.
test('client._invalidBaseline no longer affects delivery -- diffs and keyframes both reach it', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const formerlyInvalid = client({ clientId: 'formerly-invalid', _invalidBaseline: new Set(['s1']) });
  const healthy = client({ clientId: 'healthy' });
  const diffPlan = planFrameFanout([formerlyInvalid, healthy], { sessionId: 's1', frameKind: 'diff' });
  assert.deepStrictEqual(diffPlan.deliverTo, [formerlyInvalid, healthy]);
  assert.equal(diffPlan.invalidBaselineSkips, undefined, 'the invalid-baseline skip counter is deleted');
  const keyframePlan = planFrameFanout([formerlyInvalid, healthy], { sessionId: 's1', frameKind: 'keyframe' });
  assert.deepStrictEqual(keyframePlan.deliverTo, [formerlyInvalid, healthy]);
});

// Amended: the only
// skip reason left is 'not-eligible' -- invalid-baseline is deleted along with the fence gate
// that used to produce it.
test('planFrameFanout: skippedClients carries only the not-eligible reason now (invalid-baseline is deleted)', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const formerlyInvalid = client({ clientId: 'formerly-invalid', _invalidBaseline: new Set(['s1']) });
  const notReady = client({ clientId: 'not-ready', readyState: 0 });
  const healthy = client({ clientId: 'healthy' });
  const plan = planFrameFanout([formerlyInvalid, notReady, healthy], { sessionId: 's1', frameKind: 'diff' });
  assert.deepStrictEqual(plan.deliverTo, [formerlyInvalid, healthy]);
  assert.deepStrictEqual(plan.skippedClients, [
    { client: notReady, reason: 'not-eligible' },
  ]);
});

test('planFrameFanout: a target-mismatch skip does NOT appear in skippedClients (counter-only, unchanged)', () => {
  const { client, planFrameFanout } = makeAttachmentFixture();
  const a = client({ clientId: 'a' });
  const plan = planFrameFanout([a], { sessionId: 's1', targetClientId: 'stale-client-id' });
  assert.deepStrictEqual(plan.skippedClients, []);
  assert.strictEqual(plan.dropReason, 'target-mismatch');
});

// ── createFirstOccurrenceTracker ────────────────────────────────────────────────────────────

test('createFirstOccurrenceTracker: fires exactly once per key, then never again', () => {
  const tracker = createFirstOccurrenceTracker({ cap: 2048 });
  assert.equal(tracker.noteFirst('s1 client-hidden c1'), true);
  for (let i = 0; i < 25; i += 1) {
    assert.equal(tracker.noteFirst('s1 client-hidden c1'), false);
  }
});

test('createFirstOccurrenceTracker: distinct keys are independent', () => {
  const tracker = createFirstOccurrenceTracker({ cap: 2048 });
  assert.equal(tracker.noteFirst('s1 client-hidden c1'), true);
  assert.equal(tracker.noteFirst('s1 backpressure c1'), true);
  assert.equal(tracker.noteFirst('s1 client-hidden c2'), true);
  assert.equal(tracker.noteFirst('s1 client-hidden c1'), false);
});

test('createFirstOccurrenceTracker: a falsy key is a no-op', () => {
  const tracker = createFirstOccurrenceTracker({ cap: 8 });
  assert.equal(tracker.noteFirst(''), false);
  assert.equal(tracker.noteFirst(null), false);
});

test('createFirstOccurrenceTracker: bounded at cap, oldest evicted so it can fire again', () => {
  const tracker = createFirstOccurrenceTracker({ cap: 2 });
  assert.equal(tracker.noteFirst('a'), true);
  assert.equal(tracker.noteFirst('b'), true);
  assert.equal(tracker.noteFirst('c'), true); // evicts 'a'
  assert.equal(tracker.noteFirst('a'), true, 'evicted key is treated as unseen again');
});

// ── createDropThrottle ──────────────────────────────────────────────────────────────────────

function makeThrottle(overThreshold, overThrottleMs) {
  // Fake clock starts well past 0 — a throttle's internal lastWarnAt also defaults to 0, so
  // starting the clock AT 0 would make the very first warn's `(t - lastWarnAt) >= throttleMs`
  // check spuriously depend on that coincidence rather than on real elapsed time.
  let t = 10_000_000;
  const throttle = createDropThrottle({ threshold: overThreshold ?? 3, throttleMs: overThrottleMs ?? 1000, now: () => t });
  return { throttle, advance: (ms) => { t += ms; }, now: () => t };
}

test('createDropThrottle: stays silent while count <= threshold', () => {
  const { throttle } = makeThrottle(3, 1000);
  assert.strictEqual(throttle.note('s1', 'reasonA'), null); // count 1
  assert.strictEqual(throttle.note('s1', 'reasonA'), null); // count 2
  assert.strictEqual(throttle.note('s1', 'reasonA'), null, 'count 3 == threshold(3), not yet OVER it');
});

test('createDropThrottle: fires once the count exceeds the threshold, then resets', () => {
  const { throttle } = makeThrottle(3, 1000);
  for (let i = 0; i < 3; i++) throttle.note('s1', 'reasonA'); // counts 1,2,3
  const reported = throttle.note('s1', 'reasonA'); // 4th note: count=4 > 3 ⇒ fires
  assert.strictEqual(reported, 4);
  assert.strictEqual(throttle.note('s1', 'reasonA'), null, 'count reset after firing');
});

test('createDropThrottle: throttles repeat fires within throttleMs', () => {
  const { throttle, advance } = makeThrottle(1, 1000);
  throttle.note('s1', 'r'); // count 1, not over threshold(1)
  assert.strictEqual(throttle.note('s1', 'r'), 2, 'count 2 > threshold 1 ⇒ fires');
  for (let i = 0; i < 10; i++) assert.strictEqual(throttle.note('s1', 'r'), null, 'still within throttle window');
  advance(1000);
  assert.notStrictEqual(throttle.note('s1', 'r'), null, 'throttle window elapsed ⇒ fires again');
});

test('createDropThrottle: keys and reasons are independent', () => {
  const { throttle } = makeThrottle(1, 1000);
  throttle.note('s1', 'r1');
  assert.strictEqual(throttle.note('s1', 'r1'), 2);
  // A different reason on the same session starts its own counter.
  throttle.note('s1', 'r2');
  assert.strictEqual(throttle.note('s1', 'r2'), 2);
  // A different session for the same reason also starts its own counter.
  throttle.note('s2', 'r1');
  assert.strictEqual(throttle.note('s2', 'r1'), 2);
});

test('createDropThrottle: a falsy key is a no-op', () => {
  const { throttle } = makeThrottle(0, 1000);
  assert.strictEqual(throttle.note('', 'r'), null);
  assert.strictEqual(throttle.note(null, 'r'), null);
});

// ── structural pin: server.js's frame fan-out handler actually routes through these helpers ────

test('structural pin: the frame fan-out handler consults planFrameFanout + the drop throttle', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.ok(serverSrc.includes("require('./lib/state-sync/frame-fanout')"), 'server.js must require planFrameFanout');
  assert.ok(serverSrc.includes("require('./lib/state-sync/drop-throttle')"), 'server.js must require createDropThrottle');
  const start = serverSrc.indexOf("if (msg.type === 'frame') {");
  const end = serverSrc.indexOf("if (msg.type === 'approval-alert')");
  assert.ok(start >= 0 && end > start, 'anchors must be present');
  const body = serverSrc.slice(start, end);
  assert.ok(body.includes('_stateSyncHoldingRestoreFrames(session)'), 'restore-hold check must still gate first');
  assert.ok(body.includes("_noteStateSyncFrameDrop(msg.sessionId, 'restore-hold')"), 'restore-hold drops must be counted');
  assert.ok(body.includes('planFrameFanout(session.clients'), 'must delegate the delivery decision to planFrameFanout');
  // (typed-text freeze): the drop row also names the frame's target client.
  assert.ok(body.includes("_noteStateSyncFrameDrop(msg.sessionId, plan.dropReason, msg.targetClientId || '')"), 'a whole-frame miss must be counted');
});

// A console line is also expected on restore-hold release when it dropped frames — that
// diagnostic was previously DB-only (recordSessionDiagnostic), invisible when nobody is
// watching session_diagnostics during a live freeze.
test('structural pin: restore-hold release with dropped frames logs a console.warn, not just a DB diagnostic', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf('function _stateSyncReleaseRestoreFrameHold');
  const end = serverSrc.indexOf('function _armStateSyncRestoreHoldBackstop');
  assert.ok(start >= 0 && end > start, 'anchors must be present');
  const body = serverSrc.slice(start, end);
  const droppedBlockStart = body.indexOf('if (hold.dropped) {');
  assert.ok(droppedBlockStart >= 0);
  const droppedBlock = body.slice(droppedBlockStart, body.indexOf('\n  }', droppedBlockStart));
  assert.ok(droppedBlock.includes("recordSessionDiagnostic(sessionId, 'state-sync-restore-hold-released'"),
    'DB diagnostic must still be recorded');
  assert.ok(droppedBlock.includes('console.warn'), 'a dropped restore-hold release must also log to the console');
});

// Failure mode: an attached-but-unsubscribed client ⇒ every frame (including every rescue
// keyframe the client itself requested) dropped as a subscribed-miss, indefinitely. Three wires
// break that deadlock; pin each so none silently regresses.

test('structural pin: keyframe-req auto-subscribes the requesting client (rescue must pass the fan-out gate)', () => {
  // 'keyframe-req' moved verbatim out of
  // server.js's switch into lib/ws/state-sync.js.
  const stateSyncSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'state-sync.js'), 'utf8');
  const start = stateSyncSrc.indexOf('function handleKeyframeReq');
  assert.ok(start >= 0, 'keyframe-req handler must exist');
  // An earlier fix widened the branch (a genuinely-unknown-session gate now sits before
  // the subscribe call, with its own record/note/return), pushing the call a bit further down --
  // window bumped from 1500 to fit without weakening what is actually pinned below. A later
  // change prepended the 'swallow-recovery-keyframe' dev-fault drop
  // branch ahead of that gate, pushing it further still -- window bumped to 2800.
  const body = stateSyncSrc.slice(start, start + 2800);
  assert.ok(body.includes("_subscribeStateSyncClient(ctx.ws, msg.id, 'keyframe-req')"),
    'keyframe-req must restore subscription and worker ownership before forwarding');
});

// (delivery-path reset): a targeted (subscribed-miss/target-mismatch) whole-frame
// drop is never NACKed or posted as frame-undeliverable any more -- it feeds back to the worker
// through the EXISTING detach notification (_postWorkerClientDetached) so the emitter clears
// its in-flight state for that client. A non-targeted broadcast subscribed-miss has no specific
// client to notify and is intentionally left silent (the emitter's noteUndeliverable is already
// a no-op without a clientId).
test('structural pin: a targeted subscribed-miss/target-mismatch whole-frame drop feeds back via detach (probe stand-down)', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf("if (msg.type === 'frame') {");
  const end = serverSrc.indexOf("if (msg.type === 'approval-alert')");
  assert.ok(start >= 0 && end > start, 'anchors must be present');
  const body = serverSrc.slice(start, end);
  const at = body.indexOf("if (msg.targetClientId && (plan.dropReason === 'target-mismatch'");
  assert.ok(at >= 0, 'only a TARGETED zero-subscriber drop feeds back');
  const chunk = body.slice(at, at + 400);
  assert.match(chunk, /_postWorkerClientDetached\(msg\.sessionId,\s*\{/, 'the worker must be told via the existing detach notification, not a new NACK');
  assert.match(chunk, /clientId:\s*msg\.targetClientId/, 'stand-down feedback retains target ownership');
  assert.match(chunk, /socketGeneration:\s*Number\(msg\.targetSocketGeneration \|\| 0\)/, 'stand-down feedback fences reconnect generations');
});

test('state-sync capacity rejection detaches and explicitly notifies the exact client generation', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = serverSrc.indexOf("if (msg.type === 'state-sync-client-rejected') {");
  const end = serverSrc.indexOf("if (msg.type === 'frame') {", start);
  assert.ok(start >= 0 && end > start, 'capacity rejection handler must precede frame routing');
  const body = serverSrc.slice(start, end);
  assert.match(body, /clientId[^\n]*=== rejectedClientId/);
  assert.match(body, /socketGeneration[^\n]*=== rejectedGeneration/);
  // (delivery-path reset): the reply to the client stays, but the fence side effect
  // (detach-as-fenced) is deleted -- a plain detach, no `{ fenced: true }`.
  // (typed-text freeze): the detach names its cause, the capacity cap.
  assert.match(body, /_notifyStateSyncClientDetached\(msg\.sessionId, rejected, \{ source: 'capacity' \}\);/);
  assert.doesNotMatch(body, /_notifyStateSyncClientDetached\(msg\.sessionId, rejected, \{ fenced: true \}\)/);
  assert.doesNotMatch(body, /subscribedSessions/);
  assert.match(body, /type: 'state-sync-client-rejected'/);
  assert.match(body, /retryable: true/);

  // The capacity-retry keyframe heal (and the `_subscribedSessionIds`
  // mirror it and onStateSyncFrame wrote through, ledger ruling) are deleted -- a
  // rejected subscription now falls back to bootstrap instead of a self-directed re-declare/
  // re-request retry ladder.
  const indexSrc = readDashboardClientSource(path.join(__dirname, '..'));
  const rejectionCase = indexSrc.slice(
    indexSrc.indexOf("case 'state-sync-client-rejected':"),
    indexSrc.indexOf("case 'ui-prefs-changed':"),
  );
  assert.doesNotMatch(rejectionCase, /_stateSyncCapacityRetry/);
  assert.doesNotMatch(rejectionCase, /_subscribedSessionIds/);
  assert.match(rejectionCase, /_requestTerminalBootstrap\(rejectedSession, rejectedId\)/);
  const frameHandler = indexSrc.slice(
    indexSrc.indexOf('function onStateSyncFrame(msg)'),
    indexSrc.indexOf('function onStateSyncFrame(msg)') + 700,
  );
  assert.doesNotMatch(frameHandler, /_stateSyncCapacityRetry/);
  assert.doesNotMatch(frameHandler, /_subscribedSessionIds/);
});

// (The zombie viewer stand-down test that lived here was deleted by the delivery-path reset,
// along with _noteAckStallZombieSkip and the rest of the zombie-unsubscribe ladder.)

test('the client frame-liveness watchdog no longer re-subscribes or requests a keyframe -- report only', () => {
  // The watchdog's
  // subscribe call was already deleted (this socket's view is declared synchronously on
  // activation). The watchdog's own keyframe-req heal is also deleted --
  // inferring the server is behind from a client-side stale-frame timer and asking for a
  // keyframe unprompted is exactly the heal-loop class it removes. It is now report-only.
  const indexSrc = readDashboardClientSource(path.join(__dirname, '..'));
  const anchor = indexSrc.indexOf('frame-liveness watchdog fired');
  assert.ok(anchor >= 0, 'watchdog log line must exist');
  const body = indexSrc.slice(anchor, anchor + 3000);
  assert.doesNotMatch(body, /type:\s*'subscribe'/);
  assert.doesNotMatch(body, /_requestStateSyncKeyframe/);
  assert.match(body, /escalation:\s*'report'/, 'the watchdog diagnostic always reports escalation: report');
});
