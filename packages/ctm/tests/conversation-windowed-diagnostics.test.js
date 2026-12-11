'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Controller = require('../public/js/conversation-timeline-controller');
const Timeline = require('../public/js/conversation-timeline-store');

test('store diagnostics expose counts and verdicts, never turn payloads', () => {
  const store = Timeline.createConversationTimeline('diagnostic-payload');
  store.mergeTurns([{
    turnId: 't1', ordinal: 0, kind: 'human', firstPositionKey: '0001|a', startedAtMs: 1, endedAtMs: 1,
    rowCount: 1, byteCount: 5, prompt: { stableKey: 'p1', text: 'private payload', createdAtMs: 1, provenance: 'human' }, entries: [],
  }], { direction: 'prime', generation: '2', hasOlder: false, turnCount: 1 });
  const diagnostics = store.diagnostics();
  assert.equal(diagnostics.residentTurnCount, 1);
  assert.equal(diagnostics.olderVerdict, false);
  assert.equal(diagnostics.turnCount, 1);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private payload/);
});

test('diagnostics identify an expired synced deadline and disposal removes registry ownership', () => {
  let now = 1_000;
  const registry = Controller.createConversationTimelineRegistry({
    controllerOptions: {
      now: () => now,
      setTimer: () => ({ unref() {} }),
      clearTimer() {},
    },
  });
  const controller = registry.getOrCreate('diagnostic-lifecycle', 1);
  controller.activate({});
  controller.transitionLoading({ state: 'synced', message: 'Up to date' });
  now = 4_000;
  assert.equal(controller.diagnostics().expiredSyncedDeadline, true);
  registry.dispose('diagnostic-lifecycle', 'test');
  assert.equal(registry.diagnostics().controllerCount, 0);
});

// The resident/rendered cap is 400 turns; the selector's only edge signal is a pair of booleans
// from the last server verdict.
test('the 400-turn semantic cap is visible in the published window', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'diagnostic-cap' });
  controller.activate({});
  const turns = Array.from({ length: 450 }, (_, index) => ({
    turnId: `t${index}`, ordinal: index, kind: 'human', firstPositionKey: String(index).padStart(5, '0'),
    startedAtMs: index, endedAtMs: index, rowCount: 1, byteCount: 1,
    prompt: { stableKey: `p${index}`, text: 'x', createdAtMs: index, provenance: 'human' }, entries: [],
  }));
  const result = controller.deliverPage({ contractVersion: 4, status: 'ready', generation: '2', turns, hasOlder: true, turnCount: 450 });
  assert.equal(result.renderWindow.turns.length, 400);
  assert.equal(result.renderWindow.hasOlder, true);
  assert.equal(result.renderWindow.hasNewer, false, 'the tail turns are the ones kept');
  assert.equal(result.renderWindow.turns[0].turnId, 't50', 'the oldest 50 were evicted');
  assert.equal(controller.diagnostics().evictedTurnCount, 50);
  assert.equal(controller.diagnostics().projectedRecordsLastRender, 400);
});
