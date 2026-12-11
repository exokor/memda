'use strict';

// The READ half of the one-shot
// agent-title backfill — one bounded page of Claude candidates CTM has never been given an agent
// name for, plus each row's transcript TAIL (last <=64 KiB, one positional range; never a
// whole-file read). The apply is the db-owner's (db.js applyAgentTitleBackfillRows ->
// lib/agent-title-apply.js), so this stays a pure read on the caller's read-only WAL handle.
// Called by the read-pool worker op 'backfillAgentTitles'; the caller (server/boot.js) owns the
// page loop and the once-per-install marker.

const transcriptSource = require('./transcript-source');

function readAgentTitleBackfillPage(conn, payload = {}) {
  const { extractTitleSignalFromRecord } = require('./session-title-signals');
  // The EOF→last title-record distance is well under the per-row cap;
  // 64 KiB is that bound with headroom and is the hard per-row ceiling.
  const MAX_ROWS = 20;
  const TAIL_BYTES = 64 * 1024;
  const explicitIds = (Array.isArray(payload.ids) ? payload.ids : [])
    .map((id) => String(id || '').trim()).filter(Boolean).slice(0, MAX_ROWS);
  const limit = Math.max(1, Math.min(MAX_ROWS, Number(payload.limit) || MAX_ROWS));
  const tailBytes = Math.max(1024, Math.min(TAIL_BYTES, Number(payload.tailBytes) || TAIL_BYTES));
  // An explicit id list (bin/repair-resume-echo-titles.js) has already re-stated the row's
  // tier itself, so those pages drop the tier filters; the default page keeps them.
  const tierFilter = explicitIds.length ? '' : `
     AND COALESCE(c.user_renamed, 0) = 0
     AND COALESCE(c.title_source, '') <> 'provider_title'`;
  const idFilter = explicitIds.length ? ` AND c.id IN (${explicitIds.map(() => '?').join(',')})` : '';
  // Run-scoped walk cursor: the caller accumulates the ids this page ALREADY read and hands
  // them back, so a row whose transcript turns out to carry no title record cannot make the
  // walk loop forever (rows that DO get a title also leave the candidate set on their own).
  const skipIds = (Array.isArray(payload.skipIds) ? payload.skipIds : [])
    .map((id) => String(id || '').trim()).filter(Boolean).slice(0, 4000);
  const skipFilter = skipIds.length ? ` AND c.id NOT IN (${skipIds.map(() => '?').join(',')})` : '';
  // "The row's transcript" is the LATEST agent_sessions row, the same rule the display path
  // uses (db.js getSessionDisplayTitleInfo's ROW_NUMBER() OVER … rn = 1), not MAX(jsonl_path):
  // a stitched compaction continuation adds a second row, and the freshest file is the one
  // Claude is still appending ai-titles to.
  const candidates = conn.prepare(`
    SELECT c.id AS id, a.jsonl_path AS jsonl_path
      FROM ctm_sessions c
      JOIN (
        SELECT ctm_session_id, jsonl_path, modified_at, updated_at, created_at,
               ROW_NUMBER() OVER (
                 PARTITION BY ctm_session_id
                 ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
                   updated_at DESC, created_at DESC
               ) AS rn
          FROM agent_sessions
      ) a ON a.ctm_session_id = c.id AND a.rn = 1
     WHERE lower(COALESCE(c.provider, '')) = 'claude'
       AND COALESCE(a.jsonl_path, '') <> ''${tierFilter}${idFilter}${skipFilter}
     ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at, '') DESC
     LIMIT ?
  `).all(...explicitIds, ...skipIds, limit);
  const rows = [];
  const scannedIds = [];
  for (const candidate of candidates) {
    const id = String(candidate.id || '');
    scannedIds.push(id);
    const jsonlPath = String(candidate.jsonl_path || '');
    let view = null;
    try { view = transcriptSource.statTranscriptSync(jsonlPath, { db: conn }); } catch { view = null; /* expected: a transcript rotated away between the row read and the stat — skip the row, never fatal */ }
    if (!view || view.state === 'missing' || !(Number(view.size) > 0)) continue;
    const size = Number(view.size);
    const from = Math.max(0, size - tailBytes);
    let buf = null;
    try { buf = transcriptSource.readTranscriptRangeSync(jsonlPath, from, size, { db: conn }); } catch { continue; /* expected: an unreadable/rotating transcript — skip the row */ }
    // Both records are kept independently; which one wins is the applier's decision,
    // because Claude keeps re-appending ai-titles under a custom title.
    const lines = buf.toString('utf8').split('\n');
    if (from > 0) lines.shift(); // the window started mid-record
    let customTitle = '';
    let aiTitle = '';
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let entry = null;
      try { entry = JSON.parse(text); } catch { continue; /* expected: a window-edge partial line or a non-record line */ }
      const signal = extractTitleSignalFromRecord(entry);
      if (signal.userTitle) customTitle = signal.userTitle;
      else if (signal.providerTitle) aiTitle = signal.providerTitle;
    }
    if (!customTitle && !aiTitle) continue;
    // `jsonlPath` is the file this page actually read — the repair script prints it instead of
    // re-deriving "the row's transcript" and risking a different answer.
    rows.push({ id, jsonlPath, customTitle, aiTitle, tailBytes: size - from });
  }
  return { rows, scanned: candidates.length, scannedIds, limit };
}

module.exports = { readAgentTitleBackfillPage };
