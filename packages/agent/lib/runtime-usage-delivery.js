'use strict';

const runtimeExecutionContext = require('./runtime-execution-context');

function startRuntimeUsageDelivery({ parentBrainOwner, dbPath, startDefaultUsageDelivery }) {
  if (!parentBrainOwner?.isAvailable?.() || !dbPath) return null;
  return startDefaultUsageDelivery({
    dbPath,
    isDegraded: () => false,
    brainCall(method, args) {
      return runtimeExecutionContext.run({}, () => parentBrainOwner.brainCall(method, args, { bestEffort: true }));
    },
  });
}

async function closeRuntimeUsageDelivery(closeDefaultUsageDelivery) {
  return closeDefaultUsageDelivery();
}

module.exports = { startRuntimeUsageDelivery, closeRuntimeUsageDelivery };
