// packages/agent/tools/file-tracker.js
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/file/time.ts
// Tracks mtime/size per session to detect stale edits.
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

// Map<sessionId, Map<filePath, { mtime: number, size: number }>>
const sessions = new Map();
const MAX_SESSIONS = 256;
const MAX_FILES_PER_SESSION = 2048;
const trackerMetrics = { hits: 0, misses: 0, evictions: 0 };

function sessionMap(sessionId, create = false) {
  const existing = sessions.get(sessionId);
  if (existing) {
    sessions.delete(sessionId);
    sessions.set(sessionId, existing);
    return existing;
  }
  if (!create) return null;
  const map = new Map();
  sessions.set(sessionId, map);
  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
    trackerMetrics.evictions += 1;
  }
  return map;
}

/**
 * Record the current mtime and size of a file when it is read.
 * Called from readFile() in local-tools.js.
 * @param {string} filePath - Absolute path
 * @param {string} sessionId - Coding session ID
 */
async function recordRead(filePath, sessionId) {
  return recordCurrent(filePath, sessionId);
}

/**
 * Record the current mtime and size of a file after this session writes it.
 * This keeps stale-edit protection focused on external races, not on the
 * agent's own prior successful edits.
 * @param {string} filePath - Absolute path
 * @param {string} sessionId - Coding session ID
 */
async function recordCurrent(filePath, sessionId) {
  if (!sessionId) return;
  const resolved = path.resolve(filePath);
  const stat = await fsp.stat(resolved);
  const files = sessionMap(sessionId, true);
  if (files.has(resolved)) files.delete(resolved);
  files.set(resolved, {
    mtime: stat.mtimeMs,
    size: stat.size,
  });
  while (files.size > MAX_FILES_PER_SESSION) {
    files.delete(files.keys().next().value);
    trackerMetrics.evictions += 1;
  }
}

/**
 * Forget a tracked file after this session deletes it.
 * @param {string} filePath - Absolute path
 * @param {string} sessionId - Coding session ID
 */
function forgetFile(filePath, sessionId) {
  if (!sessionId) return;
  const resolved = path.resolve(filePath);
  const files = sessionMap(sessionId);
  if (files) files.delete(resolved);
}

/**
 * Assert a file has not changed since the last recordRead().
 * Called from editFile()/writeFile() in local-tools.js before writing.
 * Throws if the file was modified externally.
 * @param {string} filePath - Absolute path
 * @param {string} sessionId - Coding session ID
 */
async function assertUnchanged(filePath, sessionId) {
  const resolved = path.resolve(filePath);
  const files = sessionMap(sessionId);
  if (!files) { trackerMetrics.misses += 1; return; }
  const recorded = files.get(resolved);
  if (!recorded) { trackerMetrics.misses += 1; return; }
  files.delete(resolved);
  files.set(resolved, recorded);
  trackerMetrics.hits += 1;

  let current;
  try {
    current = await fsp.stat(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      // File was deleted since read
      throw new Error(`File ${filePath} was deleted since last read. Re-read before editing.`);
    }
    throw err;
  }

  if (current.mtimeMs !== recorded.mtime || current.size !== recorded.size) {
    throw new Error(
      `File ${filePath} was modified since last read. Re-read before editing.\n` +
      `Recorded: mtime=${new Date(recorded.mtime).toISOString()}, size=${recorded.size}\n` +
      `Current:  mtime=${new Date(current.mtimeMs).toISOString()}, size=${current.size}`
    );
  }
}

/**
 * Clear all file tracking state for a session.
 * Called when a coding session ends.
 * @param {string} sessionId
 */
function clearSession(sessionId) {
  sessions.delete(sessionId);
}

module.exports = { recordRead, recordCurrent, forgetFile, assertUnchanged, clearSession };

require('../lib/memory-inventory').registerCache('tools.file-tracker', {
  owner: 'tool-process',
  maxBytes: 8 * 1024 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('../lib/memory-inventory').estimateBytes(sessions),
      entries: [...sessions.values()].reduce((sum, files) => sum + files.size, 0),
      ...trackerMetrics,
    };
  },
  clear() {
    trackerMetrics.evictions += sessions.size;
    sessions.clear();
  },
});
