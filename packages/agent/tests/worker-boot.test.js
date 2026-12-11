'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { EventName, FailureClass } = require('../coding/lane-events');
const {
  StartupFailure,
  WorkerBootTracker,
  WorkerEvent,
  WorkerStatus,
} = require('../agent-runtime/worker-boot');
const {
  AgentRuntimeRegistry,
  AgentSessionStore,
  spawnAgentSession,
} = require('../agent-runtime');

test('WorkerBootTracker records readiness, prompt delivery, and terminal evidence', () => {
  const tracker = new WorkerBootTracker({
    sessionId: 's1',
    runnerId: 'codex',
    providerType: 'openai',
    model: 'gpt-test',
    cwd: '/repo',
    clock: fixedClock(),
  });

  tracker.observe({ type: WorkerEvent.SPAWNING });
  tracker.observe({ type: WorkerEvent.READY_FOR_PROMPT });
  tracker.observe({ type: WorkerEvent.PROMPT_SENT });
  tracker.observe({ type: WorkerEvent.PROMPT_ACCEPTED });
  tracker.observe({ type: WorkerEvent.FINISHED });

  const snapshot = tracker.snapshot();
  assert.equal(snapshot.status, WorkerStatus.FINISHED);
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.evidence.promptSent, true);
  assert.equal(snapshot.evidence.promptAccepted, true);
  assert.equal(tracker.toLaneEvent().name, EventName.SESSION_FINISHED);
});

test('WorkerBootTracker classifies prompt misdelivery as a lane failure', () => {
  const tracker = new WorkerBootTracker({ sessionId: 's1' });
  tracker.observe({ type: WorkerEvent.PROMPT_MISDELIVERED, reason: 'prompt appeared in parent pane' });

  const snapshot = tracker.snapshot();
  const lane = tracker.toLaneEvent();
  assert.equal(snapshot.status, WorkerStatus.FAILED);
  assert.equal(snapshot.failureKind, StartupFailure.PROMPT_DELIVERY);
  assert.equal(lane.name, EventName.PROMPT_MISDELIVERED);
  assert.equal(lane.failureClass, FailureClass.PROMPT_DELIVERY);
});

test('spawnAgentSession attaches worker boot evidence to traces', async () => {
  const store = new AgentSessionStore();
  const registry = new AgentRuntimeRegistry();
  registry.registerRuntime({
    id: 'mock',
    run: async () => ({ success: true, output: 'ok' }),
  });

  const result = await spawnAgentSession({
    runtime: 'mock',
    runnerId: 'codex',
    providerType: 'openai',
    prompt: 'work',
  }, { registry, sessionStore: store });

  assert.equal(result.success, true);
  assert.equal(result.trace.workerBoot.status, WorkerStatus.FINISHED);
  assert.equal(result.trace.workerBoot.evidence.promptSent, true);
  assert.equal(result.trace.workerBoot.evidence.promptAccepted, true);
});

function fixedClock() {
  let n = 0;
  return () => `2026-05-08T10:00:0${n++}.000Z`;
}
