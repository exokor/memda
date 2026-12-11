'use strict';

// Discovery cursor identity and required project preparation share the same
// provider boundaries. The walk retains discovery order and array annotations.
const path = require('node:path');
const memdaTranscript = require('./memda-transcript');
const claudeDesktopSessions = require('./claude-desktop-sessions');
// The exclusion membership test below asks the shared family reader for every
// spelling of each non-Claude-project entry, instead of spelling one literal per entry. The
// DIRECTION is deliberate: the window can only WIDEN this set, so an entry labelled with the other
// family's spelling is ALSO excluded from the prepared batch — the same direction api-prompts.js's
// import-path tests widen, so the walk and the import agree. Closed, the set is byte-identical.
const { tolerantSpellings } = require('@memda/shared/brand-family');

// The keyset key for an entry, keyed per segment: Claude project = file basename; `'__memda__'` =
// basename; `'codex'` = absolute filePath (rollouts live in nested date dirs); `'claude-desktop'` =
// sessionId. Shared by the walk's `afterFile` cursor and api-prompts.js's mid-page resume.
function discoveryCursorKey(entry) {
  if (entry.projectEntry === 'codex') return entry.filePath;
  if (entry.projectEntry === claudeDesktopSessions.DESKTOP_PROJECT_ENTRY) return entry.sessionId;
  return path.basename(entry.filePath);
}

function projectPreparationUnavailable(error) {
  if (error && typeof error.code === 'string' && error.code) return error;
  return Object.assign(new Error('Claude project metadata is unavailable; retry shortly'), {
    code: 'READ_POOL_UNAVAILABLE', statusCode: 503,
  });
}

// Prepare exactly the projects this walk emitted, after discovery/cursor accounting.
// No-option worker/admin callers keep their legacy decoder; main passes a required callback.
async function applyPreparedProjectEntries(results, opts) {
  if (typeof opts.projectEntriesBatch !== 'function') return results;
  const excluded = new Set([
    ...tolerantSpellings('codex'),
    ...tolerantSpellings(memdaTranscript.MEMDA_PROJECT_ENTRY),
    ...tolerantSpellings(claudeDesktopSessions.DESKTOP_PROJECT_ENTRY),
  ]);
  const projects = new Map();
  for (const row of results) {
    if (!excluded.has(row.projectEntry) && !projects.has(row.projectEntry)) {
      projects.set(row.projectEntry, { projectEntry: row.projectEntry, projectDir: path.dirname(row.filePath) });
    }
  }
  if (projects.size === 0) return results;
  let prepared;
  try { prepared = await opts.projectEntriesBatch([...projects.values()]); }
  catch (error) { throw projectPreparationUnavailable(error); }
  if (!Array.isArray(prepared) || prepared.length !== projects.size) throw projectPreparationUnavailable();
  const paths = new Map();
  for (const row of prepared) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !projects.has(row.projectEntry)
      || paths.has(row.projectEntry) || typeof row.projectPath !== 'string' || !row.projectPath.trim()) {
      throw projectPreparationUnavailable();
    }
    paths.set(row.projectEntry, row.projectPath);
  }
  for (const row of results) if (paths.has(row.projectEntry)) row.projectPath = paths.get(row.projectEntry);
  return results;
}

module.exports = { discoveryCursorKey, applyPreparedProjectEntries };
