'use strict';

const sessionEmpty = require('./session-empty');

// Pure selection logic extracted from apiCleanEmptySessions's disk-file loop
// (server.js) so it is testable without booting the server.
// Given the off-thread batch-parse results for a set of session
// files (`_parseSessionMetaBatchOffThread`-shaped: `[{ filePath, parsed | error }]`)
// and the current DB session-row lookup, returns the filePaths that are safe
// to delete: isEmpty (no conversation signal) and small enough (<2048 bytes)
// that deleting it can't lose real content.
function selectSafelyEmptyFiles(parsedResults, sessionsMap) {
  const safe = [];
  for (const result of parsedResults || []) {
    if (!result || result.error || !result.parsed) continue;
    const session = result.parsed;
    const dbRow = (sessionsMap || {})[session.sessionId];
    sessionEmpty.applyRecentSessionEmptyState(session, dbRow);
    if (session.isEmpty && (session.fileSize || 0) < 2048) safe.push(result.filePath);
  }
  return safe;
}

module.exports = { selectSafelyEmptyFiles };
