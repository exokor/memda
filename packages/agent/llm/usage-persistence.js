'use strict';

function createUsagePersistenceTracker() {
  let accepted = 0; let rejected = 0; let committed = 0;
  return {
    observeReceipt(rowCount, receipt) {
      const rows = Math.max(0, Number(rowCount) || 0);
      const acknowledged = Math.min(rows, Math.max(0, Number(receipt?.accepted) || 0) + Math.max(0, Number(receipt?.duplicates) || 0));
      accepted += acknowledged;
      rejected += Math.max(Math.max(0, Number(receipt?.rejected) || 0), rows - acknowledged);
      if (receipt?.committed === true && acknowledged === rows) committed += rows;
    },
    snapshot() { return { accepted, rejected, committed }; },
  };
}
function snapshotStatus(snapshot) {
  const accepted = Number(snapshot?.accepted) || 0;
  const rejected = Number(snapshot?.rejected) || 0;
  const committed = Number(snapshot?.committed) || 0;
  if (rejected === 0 && accepted > 0 && committed === accepted) return 'committed';
  if (rejected === 0 && accepted > 0) return 'journaled';
  return 'unavailable';
}
module.exports = { createUsagePersistenceTracker, snapshotStatus };
