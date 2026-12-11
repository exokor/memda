'use strict';

function retireStartupTask(db, payload = {}) {
  const sessionId = String(payload.sessionId || '');
  if (!sessionId) return { retired: false };
  if (typeof db.markStartupTaskExited === 'function') db.markStartupTaskExited(sessionId);
  // Media-store retirement already committed orphaning through the sole lifecycle allocator.
  // Its receipt forbids a second legacy SQL lifecycle write during startup-row removal.
  db.removeStartupTask(sessionId, { draftsSerializedByMediaStore: payload.draftsSerializedByMediaStore === true });
  return { retired: true };
}

module.exports = { retireStartupTask };
