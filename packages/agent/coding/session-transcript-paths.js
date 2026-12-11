'use strict';

// The primitives that turn a session id into a transcript FILE.
// Extracted from `workspace-replay.js` — which sits against its file-size ratchet and must not grow —
// so its readers share ONE nested-aware implementation instead of a flat `<root>/<id>.jsonl` join.
//
// The agent writes `<sessions root>/<projectSlug(cwd)>/<id>.jsonl`
// (`session-files.js:108-119 resolveSessionFile`); the flat `<root>/<id>.jsonl` is the
// legacy/migrated layout. The id -> file lookup itself is CTM's ONE resolver (`findSessionFile`:
// flat first, then ONE project level) — this module never adds a resolver of its own.

const path = require('node:path');
const transcriptSource = require('@memda/ctm/lib/transcript-source');
const { findSessionFile } = require('@memda/ctm/lib/memda-transcript');

/** `<root>/<id>.jsonl` — the flat path this project CREATES/writes. Throws on an invalid id. */
function sessionPath(rootDir, sessionId) {
  return path.join(rootDir, `${safeSessionId(sessionId)}.jsonl`);
}

/**
 * The file a session's log ALREADY lives in: the flat `<root>/<id>.jsonl` when it is on disk (the
 * common case, ONE stat), else the single nested `<root>/<projectSlug>/<id>.jsonl` the agent writes,
 * else the flat path a caller CREATES. The READ half of `workspace-replay.js`'s sites: a nested log
 * is read where it is instead of being read as "no log". `safeSessionId` still validates the id
 * before any join, so an invalid id throws exactly where it did before.
 */
function existingSessionPath(rootDir, sessionId) {
  const id = safeSessionId(sessionId);
  return findSessionFile(rootDir, id) || sessionPath(rootDir, id);
}

function safeSessionId(sessionId) {
  const id = String(sessionId || '');
  if (!id || id.includes('..') || /[\\/]/.test(id) || !/^[A-Za-z0-9_.:-]+$/.test(id)) {
    throw new Error(`Invalid session id: ${id || '<empty>'}`);
  }
  return id;
}

/** True when ANY readable transcript is at `filePath` (plain, archived, trashed) — CTM's resolver, never a bare stat. */
async function pathExists(filePath) {
  try { return (await transcriptSource.statTranscript(filePath)).exists; }
  catch { return false; /* expected: an unreadable path (EACCES/ELOOP/ENOTDIR) is simply "no transcript" */ }
}

module.exports = {
  sessionPath,
  safeSessionId,
  existingSessionPath,
  pathExists,
};
