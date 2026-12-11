'use strict';

//
// the resume preflight predicts a Claude worker's transcript path from (cwd, agent_session_id)
// when agent_sessions.jsonl_path is empty, and must VERIFY the prediction before it links it --
// a predicted path is not evidence. This module is the one place that verification happens.
//
// It is the only module besides lib/transcript-source.js that names a transcript path, and it
// touches that path ONLY through transcript-source functions: `require('fs')` here would be a
// new site for tools/transcript-open-lint.js (the read has to stay on the one sanctioned reader,
// so archive/trash states, sibling `.zst` archives and the manifest all resolve identically).

const transcriptSource = require('./transcript-source');

// 64 KiB: enough to reach the session id in Claude Code's first record while never pulling a
// multi-megabyte transcript into memory. It is NOT a bound on the first LINE: a real transcript
// can start with a single `queue-operation` record far larger than this window, so the head
// routinely ends mid-record. Only the `sessionId` key is read out of it
// (a bounded scan, never a JSON.parse of the whole record, which such a line would fail).
const HEAD_BYTES = 65536;

// Claude Code writes `"sessionId"` before any user content in the first record, at a fixed small
// offset. The value is a session uuid, so no escapes are possible.
const SESSION_ID_RE = /"sessionId"\s*:\s*"([^"]*)"/;

/**
 * Verify that `derivedPath` really is the transcript of `agentSessionId`.
 *
 * States (the caller reports them verbatim in a refusal, so the lead can tell "the file is not
 * where Claude writes it" from "the file is there but belongs to someone else"):
 *   plain       -- a local file whose first JSON line names this session (ok: true)
 *   missing     -- nothing at the path (or the resolver itself threw)
 *   archived    -- resolved to an archived/trashed source; resume restores those by path, so a
 *                  predicted path that is not plain is never linked
 *   unreadable  -- the head could not be read, or its first line names no sessionId at all
 *                  (empty file, non-JSON bytes, a record without the key)
 *   id-mismatch -- readable, but its sessionId is a different session
 *
 * @returns {Promise<{ok: boolean, state: string, headSessionId: string|null}>}
 */
async function verifyClaudeTranscriptAt(derivedPath, agentSessionId, {
  resolveTranscriptSource = transcriptSource.resolveTranscriptSource,
  readTranscriptHead = transcriptSource.readTranscriptHead,
} = {}) {
  let source = null;
  try {
    source = await resolveTranscriptSource(derivedPath);
  } catch {
    // expected: an unreadable/absent path is exactly the "no transcript there" answer
    return { ok: false, state: 'missing', headSessionId: null };
  }
  if (!source || source.state === 'missing') return { ok: false, state: 'missing', headSessionId: null };
  // Anything not plain (archived, trashed, ...) is reported as archived: the resolve path below
  // restores an archived transcript at the LINKED path, and a derived path has no link yet.
  if (source.state !== 'plain') return { ok: false, state: 'archived', headSessionId: null };

  let head = '';
  try {
    head = String(await readTranscriptHead(derivedPath, HEAD_BYTES));
  } catch {
    // expected: an unreadable/absent file -- unverifiable, never a link
    return { ok: false, state: 'unreadable', headSessionId: null };
  }

  // Scan the first line only (or the whole head when it is one unterminated line, i.e. the record
  // is longer than HEAD_BYTES). Never parse the record: a first line over 64 KiB is normal and
  // would throw. The key precedes user content, so the first match is the record's own session id.
  const firstLine = head.split('\n')[0];
  const match = SESSION_ID_RE.exec(firstLine);
  if (!match) return { ok: false, state: 'unreadable', headSessionId: null };

  const headSessionId = match[1];
  if (headSessionId !== String(agentSessionId || '')) return { ok: false, state: 'id-mismatch', headSessionId };
  return { ok: true, state: 'plain', headSessionId };
}

module.exports = { verifyClaudeTranscriptAt };
