'use strict';

// A deterministic await boundary around the real evidence adapters. The real
// worker, sockets, viewport and kernel sampler still execute; the parent test
// decides when a formerly current controller is allowed to continue.
const qualified = require('../../lib/recovery-qualified-shutdown');
const { sampleProcessBirth } = require('../../lib/process-birth');
const run = qualified.qualifiedRecoveryShutdown;
let heldPhase = 'kernel';
const releases = new Map();
process.on('message', (message) => {
  if (message?.type === 'recovery-test-phase') {
    heldPhase = message.phase;
    process.send({ type: 'recovery-test-phase-ack', phase: heldPhase });
  }
  if (message?.type === 'recovery-test-release') {
    releases.get(message.requestId)?.();
    releases.delete(message.requestId);
  }
});
function hold(phase, requestId) {
  if (phase !== heldPhase) return Promise.resolve();
  return new Promise((resolve) => {
    releases.set(requestId, resolve);
    process.send({ type: 'recovery-test-held', phase, requestId });
  });
}
qualified.qualifiedRecoveryShutdown = (message, adapters) => run(message, {
  ...adapters,
  readViewport: async (id) => {
    const result = await adapters.readViewport(id);
    await hold('viewport', message.requestId);
    return result;
  },
  sampleProcess: async (pid) => {
    const result = await sampleProcessBirth(pid);
    await hold('kernel', message.requestId);
    return result;
  },
});
require('../../workers/session-host-pool-process');
