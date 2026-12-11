'use strict';

const { modelProcessGenerationMetadata, modelStorageRootsMetadata, launchEnvironmentMetadata } = require('./host-handoff');
const { modelExecutionRecipeMetadata } = require('./model-execution-recipe-metadata');

function applyModelHostReceipt(target, { sessionId, modelProcessGeneration, modelStorageRoots, modelExecutionRecipe, launchEnvironment } = {}) {
  if (!target || typeof target !== 'object') throw new TypeError('model host receipt target is required');
  delete target.modelExecutionRecipe;
  delete target._modelExecutionRecipe;
  // A receipt without a valid record clears any stale one -- a host reply is authoritative.
  delete target.launchEnvironment;
  Object.assign(target,
    modelProcessGenerationMetadata(modelProcessGeneration),
    modelStorageRootsMetadata(modelStorageRoots),
    modelExecutionRecipeMetadata(modelExecutionRecipe, { sessionId, processGeneration: modelProcessGeneration }),
    launchEnvironmentMetadata(launchEnvironment));
  return target;
}

function applyStartedModelHostReceipt(target, receipt) {
  if (!target || typeof target !== 'object' || !target._events || typeof target._events.emit !== 'function') {
    throw new TypeError('started host receipt requires an event-emitting adapter');
  }
  target.started = true;
  target.pid = receipt.pid || target.pid || target.hostPid;
  target.cols = receipt.cols || target.cols;
  target.rows = receipt.rows || target.rows;
  applyModelHostReceipt(target, receipt);
  target._events.emit('started', receipt);
  return target;
}

module.exports = { applyModelHostReceipt, applyStartedModelHostReceipt };
