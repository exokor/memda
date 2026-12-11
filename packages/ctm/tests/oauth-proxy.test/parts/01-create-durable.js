'use strict';
const S = require('../state');



async function createDurableBudget(options) {
  let records = [];
  let storageError = false;
  try { records = await options.store.read(); } catch { storageError = true; }
  const budget = S.createRequestBudget({ ...options, records, storageError });
  // Initialization (a mint clock fault's durable stop, say) is the budget's FIRST
  // serialized mutation, so a caller awaits `ready` before reading the initial terminal snapshot.
  await budget.ready;
  return budget;
}
exports.createDurableBudget = createDurableBudget;
