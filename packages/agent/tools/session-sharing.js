// packages/agent/tools/session-sharing.js
// Inspired by OpenCode's SessionShare service
// (https://github.com/anomalyco/opencode, packages/opencode/src/share/session.ts)
// Export/import coding sessions as portable JSON for sharing between agents.
'use strict';

const crypto = require('node:crypto');
const transcriptSource = require('@memda/ctm/lib/transcript-source');
const { findSessionFile } = require('@memda/ctm/lib/memda-transcript');
const { isPartRecordType } = require('@memda/shared/transcript-record-type');
const os = require('node:os');
const path = require('node:path');

/**
 * Session sharing — export coding sessions as JSON and import them back.
 *
 * OpenCode approach: SessionShare.share() publishes a session to a cloud service
 * with a secret URL. Memda adapts this as a local-first JSON export with a
 * UUID secret token for sharing via URL or file.
 *
 * Export format:
 * {
 *   version: 1,
 *   sessionId: string,
 *   shareToken: string,
 *   plan: string,
 *   subtasks: Array<{ id, title, status, startedAt?, completedAt? }>,
 *   events: Array<{ eventType, payload, timestamp }>,
 *   diffs: Array<{ file, patch }>,
 *   createdAt: string (ISO),
 *   exportedAt: string (ISO),
 * }
 */

const EXPORT_VERSION = 1;

/**
 * Export a coding session from the brain DB as a portable JSON object.
 * Pulls active process-memory events and the plan/subtasks recorded for an
 * imported session. Trajectory payloads are never read from or written to SQLite.
 *
 * @param {string} sessionId - The session/task ID to export
 * @param {object} brain - Brain module (must expose getDb())
 * @returns {{ version, sessionId, shareToken, plan, subtasks, events, diffs, createdAt, exportedAt }}
 */
function exportSession(sessionId, brain) {
  if (!sessionId) throw new Error('sessionId is required');
  if (!brain || typeof brain.getDb !== 'function') {
    throw new Error('brain module with getDb() is required');
  }

  const db = brain.getDb();
  const shareToken = crypto.randomUUID();

  // Plan/metadata. The `tasks` table was dropped, so the plan
  // now round-trips through kv_store: `importSession` writes it under
  // `import:<sessionId>` and this reads it back. A session that was never
  // imported simply has no plan, which is what the payload reports.
  let plan = '';
  let createdAt = new Date().toISOString();
  let subtasks = [];

  const imported = _safeKvGet(brain, `import:${sessionId}`);
  if (imported) {
    plan = imported.plan || '';
    createdAt = imported.createdAt || imported.importedAt || createdAt;
    subtasks = imported.subtasks || [];
  }

  const { EventLog } = require('./event-log');
  const events = new EventLog(db).replay(sessionId).map((event) => ({
    eventType: event.eventType,
    payload: event.payload,
    timestamp: event.timestamp,
  }));

  // Extract diffs from events if present
  const diffs = [];
  for (const evt of events) {
    if (evt.eventType === 'file.edited' || evt.eventType === 'diff') {
      const p = evt.payload || {};
      if (p.file || p.filePath) {
        diffs.push({ file: p.file || p.filePath, patch: p.patch || p.diff || '' });
      }
    }
  }

  const transcript = _readMemdaTranscriptMetadata(sessionId);

  // Store the share token in kv_store for later verification
  if (typeof brain.setKv === 'function') {
    brain.setKv(`share:${sessionId}`, JSON.stringify({
      token: shareToken,
      exportedAt: new Date().toISOString(),
    }));
  }

  return {
    version: EXPORT_VERSION,
    sessionId,
    shareToken,
    plan,
    subtasks,
    events,
    parts: transcript.parts,
    compactions: transcript.compactions,
    snapshots: transcript.snapshots,
    transcriptPath: transcript.transcriptPath,
    diffs,
    createdAt,
    exportedAt: new Date().toISOString(),
  };
}

/**
 * Import a previously exported session into the brain DB.
 * Keeps imported events as bounded active process state and records only the
 * user-authored plan text and operational metadata (under the `import:` KV key —
 * the `tasks` row this used to write was dropped).
 *
 * @param {object} data - Exported session JSON
 * @param {object} brain - Brain module
 * @returns {{ sessionId: string, eventsImported: number }}
 */
function importSession(data, brain) {
  if (!data || typeof data !== 'object') throw new Error('Session data object is required');
  if (!data.version || data.version > EXPORT_VERSION) {
    throw new Error(`Unsupported session format version: ${data.version}`);
  }
  if (!data.sessionId) throw new Error('sessionId is required in session data');
  if (!brain || typeof brain.getDb !== 'function') {
    throw new Error('brain module with getDb() is required');
  }

  const db = brain.getDb();
  const { EventLog } = require('./event-log');
  const eventLog = new EventLog(db);

  // Import events
  let eventsImported = 0;
  if (Array.isArray(data.events)) {
    for (const evt of data.events) {
      eventLog.append(
        data.sessionId,
        evt.eventType || 'imported',
        evt.payload || {},
        evt.timestamp
      );
      eventsImported++;
    }
  }

  // Store import metadata. The `tasks` table was dropped, so
  // this is now the ONLY home of the imported session's plan/subtasks — the
  // export side (exportSession) reads them back from here.
  if (typeof brain.setKv === 'function') {
    brain.setKv(`import:${data.sessionId}`, JSON.stringify({
      importedAt: new Date().toISOString(),
      originalExportedAt: data.exportedAt,
      createdAt: data.createdAt || '',
      eventsImported,
      plan: data.plan || '',
      subtasks: data.subtasks || [],
      shareToken: data.shareToken || '',
    }));
  }

  return { sessionId: data.sessionId, eventsImported };
}

/**
 * Verify a share token for a session.
 * @param {string} sessionId
 * @param {string} token
 * @param {object} brain
 * @returns {boolean}
 */
function verifyShareToken(sessionId, token, brain) {
  if (!sessionId || !token || !brain) return false;
  try {
    const stored = brain.getKv(`share:${sessionId}`);
    if (!stored) return false;
    const parsed = JSON.parse(stored);
    return parsed.token === token;
  } catch {
    return false;
  }
}

// ── Helpers ──

/** Read + parse an `import:`/`share:` kv_store record; null when absent or malformed. */
function _safeKvGet(brain, key) {
  try {
    if (typeof brain.getKv !== 'function') return null;
    const raw = brain.getKv(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function _readMemdaTranscriptMetadata(sessionId) {
  const transcriptPath = _findMemdaTranscriptPath(sessionId);
  if (!transcriptPath) return { transcriptPath: '', parts: [], compactions: [], snapshots: [] };

  const parts = [];
  let raw = '';
  try { raw = transcriptSource.readTranscriptBufferSync(transcriptPath).toString('utf8'); } catch { raw = ''; } // An archived log reads through the resolver
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isPartRecordType(row?.type)) continue;
    const part = {
      uuid: row.uuid || '',
      partType: row.partType || 'event',
      timestamp: row.timestamp || '',
      data: row.data || {},
    };
    parts.push(part);
  }
  return {
    transcriptPath,
    parts,
    compactions: parts.filter((part) => part.partType === 'compaction'),
    snapshots: parts.filter((part) => part.partType === 'snapshot'),
  };
}

function _findMemdaTranscriptPath(sessionId) {
  if (!sessionId) return '';
  for (const root of _candidateMemdaSessionRoots()) {
    // Nested-aware (the agent writes <root>/<slug>/<id>.jsonl): the one id -> file helper, flat first.
    try {
      const found = findSessionFile(root, sessionId);
      if (found) return found;
    } catch { /* expected: fs.existsSync can throw EACCES/ELOOP on a candidate root the process cannot traverse (e.g. another user's home); that root simply cannot hold the transcript, so the loop tries the next one and returns '' if none match. */ }
  }
  return '';
}

function _candidateMemdaSessionRoots() {
  const roots = [
    process.env.MEMDA_SESSIONS_DIR,
    process.env.MEMDA_DEV_DIR ? path.join(process.env.MEMDA_DEV_DIR, 'sessions') : '',
    process.env.MEMDA_DATA_DIR ? path.join(process.env.MEMDA_DATA_DIR, 'sessions') : '',
    process.env.CTM_DATA_DIR ? path.join(process.env.CTM_DATA_DIR, 'sessions') : '',
    path.join(os.homedir(), '.memda', 'sessions'),
  ].filter(Boolean);
  return [...new Set(roots)];
}

module.exports = {
  exportSession,
  importSession,
  verifyShareToken,
  EXPORT_VERSION,
  _readMemdaTranscriptMetadata,
  _findMemdaTranscriptPath,
};
