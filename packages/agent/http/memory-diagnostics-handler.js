'use strict';

function failureEnvelope(error) {
  return {
    error: String(error?.message || error),
    code: 'MEMDA_MEMORY_INVENTORY_FAILED',
  };
}

function handleMemoryDiagnostics(res, jsonResponse, options = {}) {
  const loadInventory = options.loadInventory || (() => require('../lib/memory-inventory'));
  try {
    Promise.resolve(loadInventory().snapshotWithProcessRss())
      .then(inventory => jsonResponse(res, inventory))
      .catch(error => jsonResponse(res, failureEnvelope(error), 500));
  } catch (error) {
    jsonResponse(res, failureEnvelope(error), 500);
  }
  return true;
}

module.exports = { handleMemoryDiagnostics };
