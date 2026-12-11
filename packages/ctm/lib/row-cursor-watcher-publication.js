'use strict';

// Keep the file-watcher publication boundary shared between server wiring and
// integration tests. Callers that persist agent metadata await that owner write
// first; Memda publishes the observed event metadata before its async repersist.
const rowCursorRegistry = require('./row-cursor-registry');

function publishWatcherFileChange({ sourceId, ctmSessionId, fileSize, mtimeMs }) {
  const id = String(sourceId || '').trim();
  if (!id) return null;
  return rowCursorRegistry.updateFileMetadata(id, {
    ...(ctmSessionId ? { ctmSessionId: String(ctmSessionId) } : {}),
    jsonlSize: Math.max(0, Number(fileSize || 0)),
    jsonlMtimeMs: Math.max(0, Number(mtimeMs || 0)),
  });
}

module.exports = { publishWatcherFileChange };
