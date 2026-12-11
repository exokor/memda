'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const controllerModule = require('../public/js/memda-history-operation-controller');

function createHarness(options = {}) {
  let now = 100;
  let timerSeq = 0;
  const timers = new Map();
  const cleared = [];
  const controller = controllerModule.createHistoryOperationController({
    sessionId: 'session-1',
    terminalRetention: options.terminalRetention,
    now: () => now,
    setTimer(callback, delay) {
      const handle = ++timerSeq;
      timers.set(handle, { callback, delay });
      return handle;
    },
    clearTimer(handle) {
      cleared.push(handle);
      timers.delete(handle);
    },
    onTransition: options.onTransition,
  });
  return {
    controller,
    timers,
    cleared,
    setNow(value) { now = value; },
    fire(handle) {
      const timer = timers.get(handle);
      assert.ok(timer, `timer ${handle} must be armed`);
      timers.delete(handle);
      timer.callback();
    },
  };
}

function spec(overrides = {}) {
  return {
    lane: 'history',
    mode: 'replace',
    transport: 'websocket',
    cursor: null,
    requestedGeneration: 7,
    requestedOrderingGeneration: 3,
    timelineIdentity: 'timeline-1',
    newCycle: true,
    timeoutMs: 15_000,
    ...overrides,
  };
}

function reply(operation, overrides = {}) {
  return {
    id: operation.sessionId,
    historyRequestId: operation.requestId,
    historyContractVersion: operation.contractVersion,
    historyCycleId: operation.cycleId,
    historyMode: operation.mode,
    requestedCursor: operation.cursor,
    requestedGeneration: operation.requestedGeneration,
    requestedOrderingGeneration: operation.requestedOrderingGeneration,
    timeline: { identity: operation.timelineIdentity },
    ...overrides,
  };
}

test('content epochs supersede old work without rewinding request or cycle identity', () => {
  const harness = createHarness();
  const first = harness.controller.dispatch(spec()).operation;
  const firstTimer = harness.controller.diagnostics().deadlines[0].handle;

  harness.controller.beginContentEpoch('content_generation_changed');
  const second = harness.controller.dispatch(spec()).operation;

  assert.ok(second.requestId > first.requestId);
  assert.ok(second.cycleId > first.cycleId);
  assert.equal(harness.timers.has(firstTimer), false);
  assert.equal(harness.controller.admit(reply(first)).accepted, false);
  assert.equal(harness.controller.admit(reply(second)).accepted, true);
});

test('one hundred content resets preserve strictly monotonic identities', () => {
  const harness = createHarness();
  const requestIds = [];
  const cycleIds = [];
  for (let index = 0; index < 100; index += 1) {
    const operation = harness.controller.dispatch(spec()).operation;
    requestIds.push(operation.requestId);
    cycleIds.push(operation.cycleId);
    harness.controller.beginContentEpoch(`reset-${index}`);
  }
  assert.equal(new Set(requestIds).size, requestIds.length);
  assert.equal(requestIds.every((id, index) => index === 0 || id > requestIds[index - 1]), true);
  assert.equal(cycleIds.every((id, index) => index === 0 || id > cycleIds[index - 1]), true);
  assert.equal(harness.timers.size, 0);
});

test('same-lane supersession clears the displaced deadline synchronously', () => {
  const harness = createHarness();
  const first = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', cursor: 'a', newCycle: false,
  })).operation;
  const firstTimer = harness.controller.diagnostics().deadlines[0].handle;

  const second = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', cursor: 'b', newCycle: false,
  })).operation;

  assert.equal(harness.timers.has(firstTimer), false);
  assert.equal(harness.controller.operation(first.requestId).status, 'superseded');
  assert.equal(harness.controller.isLanePending('older'), true);
  assert.equal(harness.controller.pendingOperations()[0].requestId, second.requestId);
});

test('older and newer lanes own independent deadlines and settlement', () => {
  const harness = createHarness();
  const base = harness.controller.dispatch(spec()).operation;
  const baseAdmission = harness.controller.admit(reply(base));
  harness.controller.settle(baseAdmission.ticket, { status: 'succeeded', reason: 'loaded' });
  const older = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', cursor: 'older', newCycle: false,
  })).operation;
  const newer = harness.controller.dispatch(spec({
    lane: 'newer', mode: 'newer', cursor: 'newer', newCycle: false,
  })).operation;

  assert.equal(harness.timers.size, 2);
  harness.controller.settle(
    harness.controller.admit(reply(older)).ticket,
    { status: 'succeeded', reason: 'loaded' },
  );
  assert.equal(harness.controller.isLanePending('older'), false);
  assert.equal(harness.controller.isLanePending('newer'), true);
  assert.equal(harness.controller.operation(newer.requestId).status, 'pending');
  assert.equal(harness.timers.size, 1);
});

test('mismatched replies are inert and keep the exact deadline armed', () => {
  const harness = createHarness();
  const operation = harness.controller.dispatch(spec()).operation;
  const before = harness.controller.diagnostics();
  const admission = harness.controller.admit(reply(operation, { requestedCursor: 'wrong' }));

  assert.equal(admission.accepted, false);
  assert.equal(admission.reason, 'cursor_mismatch');
  assert.equal(harness.controller.operation(operation.requestId).status, 'pending');
  assert.equal(harness.timers.size, 1);
  assert.equal(harness.controller.diagnostics().terminalCount, before.terminalCount);
});

test('admission tickets settle only their exact pending operation', () => {
  const harness = createHarness();
  const operation = harness.controller.dispatch(spec()).operation;
  const admission = harness.controller.admit(reply(operation));

  const result = harness.controller.settle(admission.ticket, {
    status: 'succeeded', reason: 'projection_committed',
  });

  assert.equal(result.changed, true);
  assert.equal(result.operation.status, 'succeeded');
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.controller.settle(admission.ticket, { status: 'failed' }).changed, false);
});

test('timeout returns the immutable source operation for a fresh fallback dispatch', () => {
  const harness = createHarness();
  const websocket = harness.controller.dispatch(spec({ cursor: 'cursor-a' })).operation;
  const timedOut = harness.controller.timeout(websocket.requestId);
  const fallback = harness.controller.dispatch({
    ...spec({
      transport: 'http',
      cursor: timedOut.operation.cursor,
      newCycle: false,
    }),
  }).operation;

  assert.equal(timedOut.changed, true);
  assert.equal(timedOut.operation.status, 'timed_out');
  assert.ok(fallback.requestId > websocket.requestId);
  assert.equal(fallback.cursor, websocket.cursor);
  assert.equal(harness.controller.admit(reply(websocket)).accepted, false);
});

test('timeline generation fencing leaves the controller identity allocator intact', () => {
  const harness = createHarness();
  const older = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', newCycle: false,
  })).operation;
  const result = harness.controller.beginTimelineGeneration({
    identity: 'timeline-1', generation: 8, orderingGeneration: 4,
  });
  const replacement = harness.controller.dispatch(spec({
    requestedGeneration: 8, requestedOrderingGeneration: 4,
  })).operation;

  assert.deepEqual(result.superseded.map((item) => item.requestId), [older.requestId]);
  assert.ok(replacement.requestId > older.requestId);
  assert.ok(replacement.cycleId > older.cycleId);
});

test('terminal operation retention remains bounded under sustained dispatch', () => {
  const harness = createHarness({ terminalRetention: 128 });
  for (let index = 0; index < 10_000; index += 1) {
    const operation = harness.controller.dispatch(spec()).operation;
    const admission = harness.controller.admit(reply(operation));
    harness.controller.settle(admission.ticket, { status: 'succeeded', reason: 'loaded' });
  }
  assert.ok(harness.controller.diagnostics().retainedOperationCount <= 128);
  assert.equal(harness.timers.size, 0);
});

test('dispose cancels pending work, clears retained state, and rejects future replies', () => {
  const harness = createHarness();
  const older = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', newCycle: false,
  })).operation;
  harness.controller.dispatch(spec({
    lane: 'newer', mode: 'newer', newCycle: false,
  }));

  const result = harness.controller.dispose('session_removed');

  assert.equal(result.cancelled.length, 2);
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.controller.pendingOperations().length, 0);
  assert.equal(harness.controller.diagnostics().retainedOperationCount, 0);
  assert.equal(harness.controller.admit(reply(older)).reason, 'controller_disposed');
  assert.throws(() => harness.controller.dispatch(spec()), /disposed/i);
});

test('diagnostics expose content-free selector and deadline truth', () => {
  const transitions = [];
  const { controller } = createHarness({
    onTransition: (effect) => transitions.push(effect),
  });
  const older = controller.dispatch({ mode: 'prepend', lane: 'older', timeoutMs: 20 }).operation;
  controller.dispatch({ mode: 'newer', lane: 'newer', timeoutMs: 20 });

  let diagnostics = controller.diagnostics();
  assert.equal(diagnostics.deadlineCount, 2);
  assert.deepEqual(diagnostics.pendingByLane, { history: false, older: true, newer: true });
  assert.equal(diagnostics.counters.transitions, 0);
  assert.equal(diagnostics.counters.rejectedReplies, 0);

  controller.fail(older.requestId, 'test-failure');
  controller.admit({ historyRequestId: 999 });
  diagnostics = controller.diagnostics();
  assert.equal(diagnostics.deadlineCount, 1);
  assert.equal(diagnostics.pendingByLane.older, false);
  assert.equal(diagnostics.pendingByLane.newer, true);
  assert.equal(diagnostics.counters.transitions, 1);
  assert.equal(diagnostics.counters.rejectedReplies, 1);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].operation.status, 'failed');
  assert.equal('content' in transitions[0], false);
});

test('transition observers cannot interrupt terminal cleanup', () => {
  const harness = createHarness({
    onTransition() {
      throw new Error('telemetry unavailable');
    },
  });
  const operation = harness.controller.dispatch(spec()).operation;
  const admission = harness.controller.admit(reply(operation));

  assert.doesNotThrow(() => {
    harness.controller.settle(admission.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    });
  });
  assert.equal(harness.controller.operation(operation.requestId).status, 'succeeded');
  assert.equal(harness.controller.diagnostics().deadlineCount, 0);
  assert.equal(harness.controller.diagnostics().counters.observerFailures, 1);
  assert.equal(harness.timers.size, 0);
});

// Terminal retirement (H2/D4/D6). `dispose` is the controller's own publication
// boundary: the moment it notifies observers about a cancelled operation, the
// controller must already be unusable, so an observer (or anything it drives)
// cannot dispatch fresh work into a controller that is in the middle of being
// torn down. The observation below never asserts inside the observer — a throw
// there would be swallowed as an observer failure and hide the real signal.
test('dispose retires the controller before the first cancelled observer runs', () => {
  const observed = [];
  let dispatchError = null;
  let sawFirstCancelled = false;
  const harness = createHarness({
    onTransition(effect) {
      if (sawFirstCancelled || effect.operation.status !== 'cancelled') return;
      sawFirstCancelled = true;
      observed.push({
        disposed: harness.controller.diagnostics().disposed,
        deadlineCount: harness.controller.diagnostics().deadlineCount,
      });
      try {
        harness.controller.dispatch(spec());
      } catch (error) {
        dispatchError = error;
      }
    },
  });
  const older = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', newCycle: false,
  })).operation;
  const newer = harness.controller.dispatch(spec({
    lane: 'newer', mode: 'newer', newCycle: false,
  })).operation;
  assert.equal(harness.timers.size, 2, 'two genuine deadlines are armed before disposal');

  const result = harness.controller.dispose('session_removed');

  assert.equal(observed.length, 1, 'dispose notified observers for its first cancelled operation');
  assert.equal(observed[0].disposed, true, 'the controller is retired during the first cancelled transition');
  assert.ok(dispatchError instanceof Error, 'dispatch is rejected during the first cancelled transition');
  assert.match(dispatchError.message, /disposed/i);
  assert.equal(result.cancelled.length, 2, 'both pending operations are still cancelled');
  assert.deepEqual(
    result.cancelled.map((operation) => operation.requestId).sort((left, right) => left - right),
    [older.requestId, newer.requestId].sort((left, right) => left - right),
    'each pending operation is cancelled exactly once',
  );
  const diagnostics = harness.controller.diagnostics();
  assert.equal(diagnostics.counters.cancelled, 2, 'cancellation accounting is intact');
  assert.equal(diagnostics.counters.transitions, 2);
  assert.equal(diagnostics.counters.observerFailures, 0);
  assert.equal(diagnostics.deadlineCount, 0, 'every owned deadline was cleared');
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.cleared.length, 2, 'each genuine timer was cleared exactly once');
  assert.equal(harness.controller.admit(reply(older)).accepted, false);
  assert.equal(harness.controller.admit(reply(older)).reason, 'controller_disposed');
});

// A reentrant `dispose` from inside a cancelled observer is the same publication
// boundary reached twice. The nested call must be a bounded no-op: the outer
// call still cancels each of its original pending operations exactly once, no
// observer failure is recorded, and no deadline is left dangling. The explicit
// local guard is what keeps the recursion bounded, so this test can never hang.
test('a reentrant dispose from a cancelled observer is a bounded no-op', () => {
  let entered = false;
  let nested = null;
  const harness = createHarness({
    onTransition(effect) {
      if (entered || effect.operation.status !== 'cancelled') return;
      entered = true;
      nested = harness.controller.dispose('reentrant-dispose');
    },
  });
  const older = harness.controller.dispatch(spec({
    lane: 'older', mode: 'prepend', newCycle: false,
  })).operation;
  const newer = harness.controller.dispatch(spec({
    lane: 'newer', mode: 'newer', newCycle: false,
  })).operation;

  const result = harness.controller.dispose('session_removed');

  assert.equal(entered, true, 'the observer genuinely reentered dispose');
  assert.ok(nested && Array.isArray(nested.cancelled), 'the nested dispose returned a cancellation record');
  assert.equal(nested.cancelled.length, 0, 'the nested dispose is a no-op');
  assert.equal(result.cancelled.length, 2, 'both original pending operations are cancelled');
  const requestIds = result.cancelled.map((operation) => operation.requestId);
  assert.deepEqual(
    requestIds.slice().sort((left, right) => left - right),
    [older.requestId, newer.requestId].sort((left, right) => left - right),
  );
  assert.equal(new Set(requestIds).size, 2, 'each pending operation cancels exactly once');
  const diagnostics = harness.controller.diagnostics();
  assert.equal(diagnostics.counters.cancelled, 2);
  assert.equal(diagnostics.counters.observerFailures, 0, 'no observer failure is recorded');
  assert.equal(diagnostics.deadlineCount, 0, 'no dangling deadline remains');
  assert.equal(harness.timers.size, 0);
});

// Content-epoch and timeline-generation transitions are the two other doors into
// the controller's identity allocator. Once the controller is retired they must
// be refused *before* any identity moves. `beginContentEpoch` is the sharp one:
// it advances its own `contentEpoch` counter before `beginCycle` runs its active
// check, so a refused call can still leave the retired controller's published
// diagnostics mutated. All assertions are outside any observer.
test('a retired controller refuses content-epoch and timeline-generation transitions without mutation', () => {
  const harness = createHarness();
  const operation = harness.controller.dispatch(spec()).operation;
  assert.equal(operation.status, 'pending');
  assert.equal(harness.timers.size, 1, 'the dispatched operation armed its genuine deadline');

  harness.controller.dispose('session_removed');
  assert.equal(harness.timers.size, 0, 'disposal cleared the pre-disposal timer');

  const retired = harness.controller.diagnostics();
  const retiredTimerHandles = Array.from(harness.timers.keys());

  let contentEpochError = null;
  try {
    harness.controller.beginContentEpoch('retired-content-epoch');
  } catch (error) {
    contentEpochError = error;
  }
  let timelineGenerationError = null;
  try {
    harness.controller.beginTimelineGeneration({
      identity: 'timeline-1', generation: 9, orderingGeneration: 5,
    });
  } catch (error) {
    timelineGenerationError = error;
  }

  assert.ok(contentEpochError instanceof Error, 'beginContentEpoch is refused after retirement');
  assert.match(contentEpochError.message, /disposed/i);
  assert.ok(timelineGenerationError instanceof Error, 'beginTimelineGeneration is refused after retirement');
  assert.match(timelineGenerationError.message, /disposed/i);

  const after = harness.controller.diagnostics();
  assert.equal(after.contentEpoch, retired.contentEpoch, 'contentEpoch is not advanced by a refused call');
  assert.equal(after.cycleSeq, retired.cycleSeq, 'cycleSeq is not advanced by a refused call');
  assert.equal(after.requestSeq, retired.requestSeq, 'requestSeq is not advanced by a refused call');
  assert.deepEqual(after.counters, retired.counters, 'counters are not mutated by a refused call');
  assert.deepEqual(after.deadlines, retired.deadlines, 'no deadline is registered by a refused call');
  assert.deepEqual(Array.from(harness.timers.keys()), retiredTimerHandles, 'no timer is armed by a refused call');
  assert.equal(after.disposed, true, 'the controller stays retired');
});

// ---------------------------------------------------------------------------
// Local transport ownership (D4/H2 history continuation). The controller owns
// the *local* transport that dispatched an operation; a reply's transport is
// whatever channel actually delivered it. `admit(reply, actualTransport)` names
// that local origin explicitly. The second argument is a local string — it is
// NEVER read from the reply — so a wire-supplied `source`/`transport` field
// cannot re-label a delivery. Omitting the argument keeps the pre-existing leaf
// contract for callers that do not yet name a local origin.
// ---------------------------------------------------------------------------

const localTransportDirections = [
  { operationTransport: 'websocket', foreignTransport: 'http' },
  { operationTransport: 'http', foreignTransport: 'websocket' },
];

const replyContractShapes = [
  { label: 'contract 3', replyOverrides: {} },
  { label: 'legacy', replyOverrides: { historyContractVersion: 0 } },
];

for (const direction of localTransportDirections) {
  for (const shape of replyContractShapes) {
    test(`a ${shape.label} reply delivered from the ${direction.foreignTransport} origin cannot own a ${direction.operationTransport} operation`, () => {
      const harness = createHarness();
      const operation = harness.controller.dispatch(spec({
        transport: direction.operationTransport,
      })).operation;
      const before = harness.controller.diagnostics();
      const forged = reply(operation, {
        ...shape.replyOverrides,
        // Wire-supplied provenance: these fields claim the foreign transport but
        // must never be able to choose the local adapter.
        source: direction.foreignTransport === 'http' ? 'http-fallback' : 'memda-history',
        transport: direction.foreignTransport,
      });

      const refused = harness.controller.admit(forged, direction.foreignTransport);

      assert.equal(refused.accepted, false, 'a foreign local origin is refused');
      assert.equal(refused.reason, 'transport_mismatch');
      assert.equal(refused.ticket == null, true, 'a refused origin issues no admission ticket');
      assert.equal(
        harness.controller.operation(operation.requestId).status, 'pending',
        'the genuine pending operation survives the refused delivery',
      );
      assert.equal(harness.controller.isLanePending(operation.lane), true);
      const after = harness.controller.diagnostics();
      assert.equal(after.deadlineCount, before.deadlineCount, 'the genuine deadline is still armed');
      assert.equal(harness.timers.size, 1, 'exactly the genuine deadline timer remains');
      assert.equal(after.terminalCount, before.terminalCount, 'a refused delivery settles nothing');

      const admitted = harness.controller.admit(
        reply(operation, shape.replyOverrides),
        direction.operationTransport
      );
      assert.equal(admitted.accepted, true, 'the matching local origin still admits');
      assert.ok(admitted.ticket, 'the matching local origin issues an admission ticket');
      const settled = harness.controller.settle(admitted.ticket, {
        status: 'succeeded', reason: 'projection_committed',
      });
      assert.equal(settled.changed, true, 'the matching origin settles its operation');
      assert.equal(settled.operation.status, 'succeeded');
      assert.equal(
        harness.controller.settle(admitted.ticket, { status: 'succeeded' }).changed, false,
        'the ticket settles exactly once',
      );
      assert.equal(harness.timers.size, 0, 'settlement cleared the genuine deadline');
    });
  }
}

test('wire-supplied source and transport fields never choose the local transport owner', () => {
  const websocketHarness = createHarness();
  const websocketOperation = websocketHarness.controller.dispatch(spec()).operation;
  const forgedHttpReply = reply(websocketOperation, {
    source: 'http-fallback', transport: 'http',
  });

  const refusedAsHttp = websocketHarness.controller.admit(forgedHttpReply, 'http');
  assert.equal(refusedAsHttp.accepted, false, 'the forged fields cannot re-label a websocket delivery');
  assert.equal(refusedAsHttp.reason, 'transport_mismatch');
  assert.equal(websocketHarness.controller.operation(websocketOperation.requestId).status, 'pending');

  const admittedAsWebsocket = websocketHarness.controller.admit(forgedHttpReply, 'websocket');
  assert.equal(admittedAsWebsocket.accepted, true, 'the forged fields cannot make a websocket delivery look foreign');
  assert.ok(admittedAsWebsocket.ticket);

  const httpHarness = createHarness();
  const httpOperation = httpHarness.controller.dispatch(spec({ transport: 'http' })).operation;
  const forgedWebsocketReply = reply(httpOperation, {
    source: 'memda-history', transport: 'websocket',
  });

  const refusedAsWebsocket = httpHarness.controller.admit(forgedWebsocketReply, 'websocket');
  assert.equal(refusedAsWebsocket.accepted, false, 'the forged fields cannot re-label an HTTP delivery');
  assert.equal(refusedAsWebsocket.reason, 'transport_mismatch');
  assert.equal(httpHarness.controller.operation(httpOperation.requestId).status, 'pending');

  const admittedAsHttp = httpHarness.controller.admit(forgedWebsocketReply, 'http');
  assert.equal(admittedAsHttp.accepted, true, 'the forged fields cannot make an HTTP delivery look foreign');
  assert.ok(admittedAsHttp.ticket);
});

test('an omitted local origin keeps leaf compatibility while an explicit invalid origin is refused', () => {
  const websocketHarness = createHarness();
  const websocketOperation = websocketHarness.controller.dispatch(spec()).operation;
  const omitted = websocketHarness.controller.admit(reply(websocketOperation));
  assert.equal(omitted.accepted, true, 'an omitted origin retains the pre-existing leaf admission contract');
  assert.ok(omitted.ticket, 'the omitted-origin contract still issues a ticket');
  assert.equal(
    websocketHarness.controller.settle(omitted.ticket, { status: 'succeeded' }).changed, true,
  );

  const httpHarness = createHarness();
  const httpOperation = httpHarness.controller.dispatch(spec({ transport: 'http' })).operation;
  const omittedHttp = httpHarness.controller.admit(reply(httpOperation));
  assert.equal(omittedHttp.accepted, true, 'an omitted origin admits an HTTP-dispatched operation too');
  assert.ok(omittedHttp.ticket);

  for (const origin of [null, '', 'HTTP', 'carrier-pigeon', 42, {}]) {
    const harness = createHarness();
    const operation = harness.controller.dispatch(spec()).operation;
    const refused = harness.controller.admit(reply(operation), origin);
    assert.equal(
      refused.accepted, false,
      `an explicit ${JSON.stringify(origin)} origin must not admit`
    );
    assert.equal(refused.reason, 'transport_mismatch');
    assert.equal(refused.ticket == null, true, 'an invalid origin issues no admission ticket');
    assert.equal(harness.controller.operation(operation.requestId).status, 'pending');
    assert.equal(harness.timers.size, 1, 'the genuine deadline survives the refused origin');
    assert.equal(harness.controller.diagnostics().deadlineCount, 1);
  }
});

// ---------------------------------------------------------------------------
// Controller incarnation correlation (H2). Each controller owns a module-scoped
// incarnation (`instanceSeq`) that `diagnostics().instanceId` publishes and the
// settlement ticket already carries. Request and cycle sequences restart per
// controller, so a reply whose only correlation inputs are numbers and strings
// cannot separate a retired controller's delayed same-socket response from the
// live operation of the controller that replaced it. The cases below pin the
// incarnation half of that contract onto the EXISTING `instanceId` — no second
// identity is allocated, and the wire shape is a reply field plus two published
// scalars:
//
//   * `dispatch().operation.controllerInstanceId` and
//     `dispatch().envelope.historyControllerInstanceId` are the controller's own
//     `diagnostics().instanceId`, frozen and unaffected by caller-supplied spec
//     values.
//   * `admit(reply, localTransport)` compares an OWN
//     `historyControllerInstanceId` on the reply against that same scalar. Any
//     own value that is not that exact primitive number (no coercion) is refused
//     with `controller_instance_mismatch`, settles nothing, and leaves the
//     genuine deadline armed.
//   * A reply carrying NO own `historyControllerInstanceId` stays UNFENCED
//     legacy/leaf traffic on the pre-existing content-admission path.
//
// All assertions live outside observers and caught callbacks, and every failure
// mode is observed through the public surface only.
// ---------------------------------------------------------------------------

test('a retired controller reply cannot admit a recreated owner with reused request and cycle numbers', () => {
  const retiredHarness = createHarness();
  const retiredOperation = retiredHarness.controller.dispatch(spec()).operation;
  const retiredInstanceId = retiredHarness.controller.diagnostics().instanceId;
  retiredHarness.controller.dispose('session_removed');

  const recreatedHarness = createHarness();
  const recreatedOperation = recreatedHarness.controller.dispatch(spec()).operation;
  const recreatedInstanceId = recreatedHarness.controller.diagnostics().instanceId;

  // The recreated controller reuses the retired one's request and cycle numbers,
  // and every pre-existing correlation input matches the stale reply exactly.
  assert.equal(retiredOperation.requestId, recreatedOperation.requestId);
  assert.equal(retiredOperation.cycleId, recreatedOperation.cycleId);
  const oldReply = reply(retiredOperation, {
    historyControllerInstanceId: retiredInstanceId,
  });
  assert.equal(oldReply.id, recreatedOperation.sessionId);
  assert.equal(oldReply.timeline.identity, recreatedOperation.timelineIdentity);
  assert.equal(oldReply.historyRequestId, recreatedOperation.requestId);
  assert.equal(oldReply.historyCycleId, recreatedOperation.cycleId);
  assert.equal(oldReply.historyMode, recreatedOperation.mode);
  assert.equal(oldReply.requestedCursor, recreatedOperation.cursor);
  assert.equal(oldReply.requestedGeneration, recreatedOperation.requestedGeneration);
  assert.equal(oldReply.requestedOrderingGeneration, recreatedOperation.requestedOrderingGeneration);
  assert.equal(oldReply.historyContractVersion, recreatedOperation.contractVersion);

  // The only input that differs is the incarnation.
  assert.notEqual(retiredInstanceId, recreatedInstanceId, 'the two controllers own distinct incarnations');

  // Causal assertion first: the stale reply must not be admitted.
  const deadlineHandlesBefore = Array.from(recreatedHarness.timers.keys());
  const before = recreatedHarness.controller.diagnostics();
  const refused = recreatedHarness.controller.admit(oldReply, 'websocket');
  assert.equal(refused.accepted, false, 'a reply from the retired incarnation must not be admitted');
  assert.equal(refused.reason, 'controller_instance_mismatch');
  assert.equal(refused.ticket == null, true, 'a refused incarnation issues no admission ticket');
  assert.equal(recreatedHarness.controller.operation(recreatedOperation.requestId).status, 'pending');
  assert.equal(recreatedHarness.controller.isLanePending(recreatedOperation.lane), true);
  assert.equal(recreatedHarness.timers.size, 1, 'exactly the genuine deadline remains armed');
  assert.deepEqual(
    Array.from(recreatedHarness.timers.keys()), deadlineHandlesBefore,
    'no genuine deadline handle was replaced or re-armed',
  );
  const after = recreatedHarness.controller.diagnostics();
  assert.equal(after.deadlineCount, before.deadlineCount, 'the genuine deadline is untouched');
  assert.equal(after.terminalCount, before.terminalCount, 'a refused incarnation settles nothing');

  // The recreated owner's own marker admits and settles exactly once.
  const admitted = recreatedHarness.controller.admit(
    reply(recreatedOperation, { historyControllerInstanceId: recreatedInstanceId }),
    'websocket'
  );
  assert.equal(admitted.accepted, true, 'the live incarnation still admits its own reply');
  assert.ok(admitted.ticket, 'the live incarnation issues an admission ticket');
  const settled = recreatedHarness.controller.settle(admitted.ticket, {
    status: 'succeeded', reason: 'projection_committed',
  });
  assert.equal(settled.changed, true, 'the live incarnation settles its own operation');
  assert.equal(settled.operation.status, 'succeeded');
  assert.equal(
    recreatedHarness.controller.settle(admitted.ticket, { status: 'succeeded' }).changed, false,
    'the recreated owner ticket settles exactly once',
  );
  assert.equal(recreatedHarness.timers.size, 0, 'settlement cleared the recreated owner deadline');
});

test('an explicit malformed controller marker never becomes omitted legacy correlation', () => {
  // Every entry is an OWN `historyControllerInstanceId` on an otherwise matching
  // reply. None of them is the live incarnation as a primitive number, so none
  // may reach the legacy content-admission path, and none may be coerced into a
  // match (a numeric string is not the number, `NaN`/`Infinity` are not ids).
  const malformedMarkers = [
    { label: 'null', value: () => null },
    { label: 'undefined', value: () => undefined },
    { label: 'zero', value: () => 0 },
    { label: 'negative one', value: () => -1 },
    { label: 'the fraction 1.5', value: () => 1.5 },
    { label: 'NaN', value: () => NaN },
    { label: 'Infinity', value: () => Infinity },
    { label: 'a numeric string of the live incarnation', value: (instanceId) => String(instanceId) },
    { label: 'a plain object', value: () => ({}) },
    { label: 'an array', value: () => [] },
  ];

  for (const marker of malformedMarkers) {
    const harness = createHarness();
    const operation = harness.controller.dispatch(spec()).operation;
    const instanceId = harness.controller.diagnostics().instanceId;
    const malformedReply = reply(operation, {
      historyControllerInstanceId: marker.value(instanceId),
    });
    // An own `undefined` is an explicit malformed marker, not the absence of one.
    assert.equal(
      Object.prototype.hasOwnProperty.call(malformedReply, 'historyControllerInstanceId'), true,
      `the ${marker.label} marker must be an own reply property`,
    );

    const before = harness.controller.diagnostics();
    const refused = harness.controller.admit(malformedReply, 'websocket');
    assert.equal(refused.accepted, false, `an explicit ${marker.label} marker must not admit`);
    assert.equal(refused.reason, 'controller_instance_mismatch');
    assert.equal(refused.ticket == null, true, 'a malformed marker issues no admission ticket');
    assert.equal(harness.controller.operation(operation.requestId).status, 'pending');
    assert.equal(harness.controller.isLanePending(operation.lane), true);
    assert.equal(harness.timers.size, 1, 'the genuine deadline survives the refused marker');
    assert.equal(harness.controller.diagnostics().deadlineCount, before.deadlineCount);
    assert.equal(harness.controller.diagnostics().terminalCount, before.terminalCount);

    // The very next delivery of the real marker is still admitted, so the refusal
    // above consumed nothing and poisoned nothing.
    const admitted = harness.controller.admit(
      reply(operation, { historyControllerInstanceId: instanceId }),
      'websocket'
    );
    assert.equal(admitted.accepted, true, `an exact numeric marker still admits after ${marker.label}`);
    assert.ok(admitted.ticket, 'the exact numeric marker issues an admission ticket');
    const settled = harness.controller.settle(admitted.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    });
    assert.equal(settled.changed, true);
    assert.equal(settled.operation.requestId, operation.requestId, 'exactly the owned operation settles');
    assert.equal(
      harness.controller.settle(admitted.ticket, { status: 'succeeded' }).changed, false,
      'the exact numeric marker settles exactly once',
    );
    assert.equal(harness.timers.size, 0, 'the owned deadline was cleared');
  }
});

test('controller snapshots and request envelopes capture the existing private instance', () => {
  const harness = createHarness();
  const dispatch = harness.controller.dispatch(spec({
    // Caller-forged identity: the controller publishes its own private
    // incarnation instead of echoing anything the spec supplied.
    controllerInstanceId: -11,
    historyControllerInstanceId: -12,
  }));
  const operation = dispatch.operation;
  const instanceId = harness.controller.diagnostics().instanceId;

  assert.notEqual(instanceId, -11);
  assert.notEqual(instanceId, -12);
  assert.equal(
    operation.controllerInstanceId, instanceId,
    'the operation snapshot carries the live private incarnation',
  );
  assert.equal(
    dispatch.envelope.historyControllerInstanceId, instanceId,
    'the request envelope carries the live private incarnation',
  );
  assert.equal(Object.isFrozen(operation), true, 'the operation snapshot is frozen');
  assert.equal(Object.isFrozen(dispatch.envelope), true, 'the request envelope is frozen');
  assert.equal(
    Reflect.set(operation, 'controllerInstanceId', -99), false,
    'the snapshot incarnation cannot be rewritten',
  );
  assert.equal(
    Reflect.set(dispatch.envelope, 'historyControllerInstanceId', -99), false,
    'the envelope incarnation cannot be rewritten',
  );
  assert.equal(operation.controllerInstanceId, instanceId, 'the snapshot incarnation survived the rewrite attempt');
  assert.equal(
    dispatch.envelope.historyControllerInstanceId, instanceId,
    'the envelope incarnation survived the rewrite attempt',
  );

  // The retained and pending views expose the same owned scalar, not a copy that
  // a later dispatch could move.
  assert.equal(
    harness.controller.operation(operation.requestId).controllerInstanceId, instanceId,
    'the retained operation keeps the same owned incarnation',
  );
  const pending = harness.controller.pendingOperations();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requestId, operation.requestId);
  assert.equal(pending[0].controllerInstanceId, instanceId, 'the pending view keeps the same owned incarnation');
  assert.equal(Object.isFrozen(pending[0]), true, 'the pending view is frozen');

  const admitted = harness.controller.admit(
    reply(operation, { historyControllerInstanceId: instanceId }),
    operation.transport
  );
  assert.equal(admitted.accepted, true, 'a genuine own-incarnation reply still admits');
  assert.ok(admitted.ticket, 'a genuine own-incarnation reply issues a ticket');
  assert.equal(
    harness.controller.settle(admitted.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    }).changed, true,
    'a genuine own-incarnation reply settles its operation',
  );
  assert.equal(harness.timers.size, 0, 'settlement cleared the owned deadline');
});

test('controller incarnation and local adapter class must both match', () => {
  const directions = [
    { operationTransport: 'websocket', foreignTransport: 'http' },
    { operationTransport: 'http', foreignTransport: 'websocket' },
  ];

  for (const direction of directions) {
    const harness = createHarness();
    const operation = harness.controller.dispatch(spec({
      transport: direction.operationTransport,
    })).operation;
    const instanceId = harness.controller.diagnostics().instanceId;
    const foreignInstanceId = instanceId + 1;
    assert.notEqual(foreignInstanceId, instanceId);

    // Right local adapter class, wrong incarnation.
    const wrongIncarnation = harness.controller.admit(
      reply(operation, { historyControllerInstanceId: foreignInstanceId }),
      direction.operationTransport
    );
    assert.equal(wrongIncarnation.accepted, false, 'the right class cannot rescue a foreign incarnation');
    assert.equal(wrongIncarnation.reason, 'controller_instance_mismatch');
    assert.equal(wrongIncarnation.ticket == null, true, 'a foreign incarnation issues no ticket');
    assert.equal(harness.controller.operation(operation.requestId).status, 'pending');
    assert.equal(harness.controller.diagnostics().deadlineCount, 1, 'the genuine deadline is still armed');
    assert.equal(harness.timers.size, 1);

    // Right incarnation, wrong local adapter class: the pre-existing refusal wins.
    const wrongClass = harness.controller.admit(
      reply(operation, { historyControllerInstanceId: instanceId }),
      direction.foreignTransport
    );
    assert.equal(wrongClass.accepted, false, 'the right incarnation cannot rescue a foreign local origin');
    assert.equal(wrongClass.reason, 'transport_mismatch');
    assert.equal(wrongClass.ticket == null, true, 'a foreign local origin issues no ticket');
    assert.equal(harness.controller.operation(operation.requestId).status, 'pending');
    assert.equal(harness.controller.diagnostics().deadlineCount, 1);
    assert.equal(harness.timers.size, 1);

    // Both match: admitted, and the exact ticket settles exactly once.
    const admitted = harness.controller.admit(
      reply(operation, { historyControllerInstanceId: instanceId }),
      direction.operationTransport
    );
    assert.equal(admitted.accepted, true, 'matching incarnation and class admit');
    assert.ok(admitted.ticket, 'matching incarnation and class issue a ticket');
    const settled = harness.controller.settle(admitted.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    });
    assert.equal(settled.changed, true);
    assert.equal(settled.operation.status, 'succeeded');
    assert.equal(
      harness.controller.settle(admitted.ticket, { status: 'succeeded' }).changed, false,
      'the matching ticket settles exactly once',
    );
    assert.equal(harness.timers.size, 0, 'settlement cleared the genuine deadline');
  }

  // The omitted-origin leaf contract is untouched by the incarnation check.
  const leafHarness = createHarness();
  const leafOperation = leafHarness.controller.dispatch(spec()).operation;
  const leafAdmission = leafHarness.controller.admit(reply(leafOperation));
  assert.equal(leafAdmission.accepted, true, 'an omitted local origin still admits');
  assert.ok(leafAdmission.ticket);
  assert.equal(
    leafHarness.controller.settle(leafAdmission.ticket, { status: 'succeeded' }).changed, true,
  );
  assert.equal(leafHarness.timers.size, 0);
});

// Deliberately UNFENCED compatibility control. A reply that carries no own
// `historyControllerInstanceId` property keeps the pre-existing v3 and legacy
// content-admission contract, so omitted-marker traffic is not broken by the
// incarnation check. This is compatibility, NOT proof that stale legacy traffic
// from a retired incarnation is safe: only an own, matching marker is fenced.
test('omitted incarnation markers preserve v3 and legacy content admission', () => {
  const shapes = [
    { label: 'contract 3', replyOverrides: {}, legacy: false },
    { label: 'contract 0', replyOverrides: { historyContractVersion: 0 }, legacy: true },
    { label: 'contract 2', replyOverrides: { historyContractVersion: 2 }, legacy: true },
  ];

  for (const shape of shapes) {
    const harness = createHarness();
    const operation = harness.controller.dispatch(spec()).operation;
    const omitted = reply(operation, shape.replyOverrides);
    assert.equal(
      Object.prototype.hasOwnProperty.call(omitted, 'historyControllerInstanceId'), false,
      `the ${shape.label} control reply must not carry an own incarnation marker`,
    );

    const admitted = harness.controller.admit(omitted, operation.transport);
    assert.equal(admitted.accepted, true, `an omitted marker still admits ${shape.label}`);
    assert.equal(admitted.operation.requestId, operation.requestId);
    assert.equal(admitted.legacy, shape.legacy, `the ${shape.label} legacy classification is unchanged`);
    assert.ok(admitted.ticket, `an omitted marker still issues a ${shape.label} ticket`);
    const settled = harness.controller.settle(admitted.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    });
    assert.equal(settled.changed, true, `the ${shape.label} control operation settles`);
    assert.equal(settled.operation.status, 'succeeded');
    assert.equal(harness.timers.size, 0, 'settlement cleared the control deadline');
  }
});

// ---------------------------------------------------------------------------
// Incarnation ownership across EVERY escape surface. Fencing a single `admit`
// call is not enough: the controller also hands snapshots out through
// transitions, timeout, supersession, content/timeline rollover, disposal and
// admission, and a snapshot that silently dropped the owner would make a retired
// operation indistinguishable from a live one again. What is under test is
// that the controller threads its EXISTING `instanceId` into the existing
// registry state/records/snapshot — no second identity, no second registry — so
// every escaping snapshot carries the same owned scalar, while an unknown
// request id still resolves to `null` instead of a marker-only record.
//
// The helpers below are local to this case. Callbacks only capture; every
// assertion runs outside them.
// ---------------------------------------------------------------------------

test('every escaping controller operation retains its incarnation and unknown lookup remains null', () => {
  function createLocalHarness(options = {}) {
    // Load the ACTUAL controller module (same module cache as the shared helper).
    const localModule = require('../public/js/memda-history-operation-controller');
    let now = 100;
    let timerSeq = 0;
    const timers = new Map();
    const transitions = [];
    const timeouts = [];
    const controller = localModule.createHistoryOperationController({
      sessionId: 'session-1',
      terminalRetention: options.terminalRetention,
      now: () => now,
      setTimer(callback, delay) {
        const handle = ++timerSeq;
        timers.set(handle, { callback, delay });
        return handle;
      },
      clearTimer(handle) {
        timers.delete(handle);
      },
      onTransition: (effect) => { transitions.push(effect); },
      onTimeout: (operation) => { timeouts.push(operation); },
    });
    return {
      controller,
      timers,
      transitions,
      timeouts,
      fire(handle) {
        const timer = timers.get(handle);
        if (!timer) throw new Error(`timer ${handle} is not armed`);
        timers.delete(handle);
        timer.callback();
      },
    };
  }

  function assertOwned(operation, harness) {
    const instanceId = harness.controller.diagnostics().instanceId;
    assert.ok(operation, 'an escaping snapshot must be present');
    assert.equal(
      operation.controllerInstanceId, instanceId,
      'an escaping snapshot carries the live incarnation',
    );
    assert.equal(Object.isFrozen(operation), true, 'an escaping snapshot is frozen');
    assert.equal(
      Reflect.set(operation, 'controllerInstanceId', -999), false,
      'an escaping snapshot cannot be re-marked',
    );
    assert.equal(
      operation.controllerInstanceId, instanceId,
      'the incarnation survived the rewrite attempt',
    );
  }

  function runScenario(name, body) {
    const harness = createLocalHarness();
    try {
      assert.equal(
        harness.controller.operation(999999), null,
        `${name}: an unknown request id is null before any transition`,
      );
      body(harness);
      harness.transitions.forEach((effect) => {
        assertOwned(effect.operation, harness);
      });
      assert.equal(
        harness.controller.operation(999999), null,
        `${name}: an unknown request id is still null after the transition`,
      );
    } finally {
      harness.controller.dispose(`teardown:${name}`);
    }
    // Teardown publishes its own cancellations; they are owned too.
    harness.transitions.forEach((effect) => {
      assertOwned(effect.operation, harness);
    });
    assert.equal(
      harness.controller.operation(999999), null,
      `${name}: an unknown request id is still null after teardown`,
    );
  }

  runScenario('dispatch snapshots', (harness) => {
    const dispatch = harness.controller.dispatch(spec());
    assertOwned(dispatch.operation, harness);
    assertOwned(harness.controller.operation(dispatch.operation.requestId), harness);
    const pending = harness.controller.pendingOperations();
    assert.equal(pending.length, 1);
    assertOwned(pending[0], harness);
    const instanceId = harness.controller.diagnostics().instanceId;
    assert.equal(
      dispatch.envelope.historyControllerInstanceId, instanceId,
      'the request envelope carries the same owned incarnation',
    );
    assert.equal(Object.isFrozen(dispatch.envelope), true, 'the request envelope is frozen');
    assert.equal(
      Reflect.set(dispatch.envelope, 'historyControllerInstanceId', -999), false,
      'the request envelope incarnation cannot be re-marked',
    );
    assert.equal(dispatch.envelope.historyControllerInstanceId, instanceId);
  });

  runScenario('same-lane supersession', (harness) => {
    harness.controller.dispatch(spec({ newCycle: false }));
    const second = harness.controller.dispatch(spec({ newCycle: false }));
    assert.equal(second.superseded.length, 1, 'the displaced same-lane owner is reported');
    second.superseded.forEach((operation) => assertOwned(operation, harness));
  });

  runScenario('cycle rollover supersession', (harness) => {
    // The controller exposes no public `beginCycle`; a new-cycle dispatch is the
    // public entry point into the same rollover supersession path.
    harness.controller.dispatch(spec({ newCycle: false }));
    const rollover = harness.controller.dispatch(spec({ newCycle: true }));
    assert.equal(rollover.superseded.length, 1, 'the previous-cycle owner is reported');
    rollover.superseded.forEach((operation) => assertOwned(operation, harness));
  });

  runScenario('content epoch supersession', (harness) => {
    harness.controller.dispatch(spec());
    const result = harness.controller.beginContentEpoch('content_generation_changed');
    assert.equal(result.superseded.length, 1);
    result.superseded.forEach((operation) => assertOwned(operation, harness));
  });

  runScenario('timeline generation supersession', (harness) => {
    harness.controller.dispatch(spec());
    const result = harness.controller.beginTimelineGeneration({
      identity: 'timeline-1', generation: 8, orderingGeneration: 4,
    });
    assert.equal(result.superseded.length, 1);
    result.superseded.forEach((operation) => assertOwned(operation, harness));
  });

  runScenario('failure transition', (harness) => {
    const operation = harness.controller.dispatch(spec()).operation;
    const result = harness.controller.fail(operation.requestId, 'test-failure');
    assert.equal(result.changed, true);
    assertOwned(result.operation, harness);
  });

  runScenario('timeout transition', (harness) => {
    const operation = harness.controller.dispatch(spec()).operation;
    const result = harness.controller.timeout(operation.requestId);
    assert.equal(result.changed, true);
    assertOwned(result.operation, harness);
  });

  runScenario('genuine deadline fire', (harness) => {
    harness.controller.dispatch(spec());
    const handle = harness.controller.diagnostics().deadlines[0].handle;
    harness.fire(handle);
    assert.equal(harness.timeouts.length, 1, 'the fired deadline handed its operation to onTimeout');
    assertOwned(harness.timeouts[0], harness);
    assert.equal(harness.timers.size, 0, 'the fired deadline left the timer map');
  });

  runScenario('admission snapshot', (harness) => {
    const operation = harness.controller.dispatch(spec()).operation;
    const admission = harness.controller.admit(reply(operation), operation.transport);
    assert.equal(admission.accepted, true);
    assertOwned(admission.operation, harness);
  });

  runScenario('settlement snapshot', (harness) => {
    const operation = harness.controller.dispatch(spec()).operation;
    const admission = harness.controller.admit(reply(operation), operation.transport);
    const settled = harness.controller.settle(admission.ticket, {
      status: 'succeeded', reason: 'projection_committed',
    });
    assert.equal(settled.changed, true);
    assertOwned(settled.operation, harness);
  });

  runScenario('disposal cancellations', (harness) => {
    harness.controller.dispatch(spec({ lane: 'older', mode: 'prepend', newCycle: false }));
    harness.controller.dispatch(spec({ lane: 'newer', mode: 'newer', newCycle: false }));
    const result = harness.controller.dispose('session_removed');
    assert.equal(result.cancelled.length, 2);
    result.cancelled.forEach((operation) => assertOwned(operation, harness));
  });
});

// The owner belongs to the registry state, not to the caller's spec object: a
// spec may carry a forged `controllerInstanceId`, and a caller may keep mutating
// the options object after construction. Only the identity field is immutable —
// the live record's status must stay writable so the normal transition path
// keeps working. An owner-less (legacy) registry keeps the pre-existing
// admission contract, which is intentionally UNFENCED and is not a safety proof.
test('registry captures the supplied controller owner immutably instead of a mutable spec', () => {
  const registryModule = require('../public/js/memda-history-request-registry');

  const options = { controllerInstanceId: 123 };
  const state = registryModule.createHistoryRegistryState(options);
  options.controllerInstanceId = 456;
  assert.equal(state.controllerInstanceId, 123, 'the registry captured the owner by value');
  assert.equal(
    Reflect.set(state, 'controllerInstanceId', 789), false,
    'the published owner cannot be rewritten',
  );
  assert.equal(state.controllerInstanceId, 123, 'the owner survived the rewrite attempt');

  const registration = registryModule.registerHistoryOperation(state, {
    ...spec(),
    sessionId: 'session-1',
    controllerInstanceId: -11,
  });
  const operation = registration.operation;
  assert.equal(
    operation.controllerInstanceId, 123,
    'the record carries the registry owner, not the forged spec value',
  );
  assert.equal(
    Reflect.set(operation, 'controllerInstanceId', -11), false,
    'the record owner cannot be rewritten',
  );
  assert.equal(operation.controllerInstanceId, 123, 'the record owner survived the rewrite attempt');
  const snapshot = registryModule.snapshotHistoryOperation(operation);
  assert.equal(snapshot.controllerInstanceId, 123, 'the snapshot exposes the registry owner');
  assert.equal(Object.isFrozen(snapshot), true, 'the snapshot is frozen');

  const admitted = registryModule.admitHistoryReply(
    state, reply(operation, { historyControllerInstanceId: 123 }), operation.transport
  );
  assert.equal(admitted.accepted, true, 'the matching owner admits');
  assert.equal(admitted.operation.requestId, operation.requestId);

  const refusedMarkers = [
    { label: 'an explicit null', value: null },
    { label: 'the wrong owner 456', value: 456 },
  ];
  for (const marker of refusedMarkers) {
    const refused = registryModule.admitHistoryReply(
      state, reply(operation, { historyControllerInstanceId: marker.value }), operation.transport
    );
    assert.equal(refused.accepted, false, `${marker.label} marker must not admit`);
    assert.equal(refused.reason, 'controller_instance_mismatch');
    assert.equal(
      registryModule.pendingHistoryOperations(state).length, 1,
      'a refused marker leaves the operation pending',
    );
  }

  // Only the identity is frozen: the record still transitions normally.
  const transition = registryModule.transitionHistoryOperation(
    state, operation.requestId, 'succeeded', 'projection_committed', 100
  );
  assert.equal(transition.changed, true, 'the record remains mutable for normal transitions');
  assert.equal(transition.operation.status, 'succeeded');
  assert.equal(transition.operation.controllerInstanceId, 123, 'the transition snapshot keeps the owner');

  // Direct legacy control: an owner-less registry keeps admitting unmarked
  // replies, and no explicit marker can ever qualify as an unknown owner. This is
  // deliberately UNFENCED compatibility, not full safety for stale traffic.
  const legacyState = registryModule.createHistoryRegistryState();
  const legacyRegistration = registryModule.registerHistoryOperation(legacyState, {
    ...spec(),
    sessionId: 'session-1',
  });
  const legacyOperation = legacyRegistration.operation;
  const legacyAdmitted = registryModule.admitHistoryReply(
    legacyState, reply(legacyOperation), legacyOperation.transport
  );
  assert.equal(legacyAdmitted.accepted, true, 'an owner-less registry keeps the unfenced contract');
  assert.equal(legacyAdmitted.operation.requestId, legacyOperation.requestId);

  const legacyMarkers = [
    { label: 'null', value: null },
    { label: 'zero', value: 0 },
    { label: 'a positive number', value: 123 },
  ];
  for (const marker of legacyMarkers) {
    const refused = registryModule.admitHistoryReply(
      legacyState,
      reply(legacyOperation, { historyControllerInstanceId: marker.value }),
      legacyOperation.transport
    );
    assert.equal(
      refused.accepted, false,
      `an explicit ${marker.label} marker must never qualify an unknown owner`,
    );
    assert.equal(refused.reason, 'controller_instance_mismatch');
  }
});
