'use strict';

function createProjectionWaiters({ projectionWaiters, assertOpen, trace }) {
  function addProjectionWaiter(journalId) {
    assertOpen();
    return new Promise((resolve, reject) => {
      const waiters = projectionWaiters.get(journalId) || [];
      waiters.push({ resolve, reject });
      projectionWaiters.set(journalId, waiters);
    });
  }

  function settleProjection(journalId, method, value) {
    const waiters = projectionWaiters.get(journalId) || [];
    projectionWaiters.delete(journalId);
    trace('projection-settle', { journalId, method, waiters: waiters.length });
    for (const waiter of waiters) waiter[method](value);
  }
  function rejectProjectionWaiters(error) {
    for (const id of [...projectionWaiters.keys()]) settleProjection(id, 'reject', error);
  }
  return { addProjectionWaiter, settleProjection, rejectProjectionWaiters };
}

module.exports = { createProjectionWaiters };
