'use strict';

const transcriptSource = require('./transcript-source');
const claudeDesktopSessions = require('./claude-desktop-sessions');
const { isTrueGhost, loadTrashIndex, defaultTrashRoot } = require('./session-identity-guard');

const SKIPPED_CAP = 50;

function _tableExists(db, table) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function _tableHasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function _isReadableFile(storedPath) {
  if (!storedPath) return false;
  return transcriptSource.statTranscriptSync(claudeDesktopSessions.sourcePathForStat(storedPath)).exists;
}

function _boundedLimit(value) {
  const n = Number(value);
  return Math.max(1, Math.min(500, Number.isFinite(n) ? Math.floor(n) : 50));
}

// `opts.textDb`: a separate handle for conversation_text_items_v2 / source_archive_manifest when `db` is a
// plain domain handle (the read-pool worker passes a routed handle that needs no override).
function queryGhostReaperCandidates(db, input = {}, opts = {}) {
  const limit = _boundedLimit(input.limit);
  const result = {
    tables: [],
    checked: 0,
    legacyIds: [],
    agentIds: [],
    legacyCursor: '',
    agentCursor: '',
    partial: false,
    ghostsSkipped: 0,
    skipped: [],
  };
  // Unreadable file is only a candidate; a row with stored text, manifest row, pin or trash entry is kept.
  let trashIndex;
  try { trashIndex = loadTrashIndex(opts.trashRoot || defaultTrashRoot(opts.dataDir)); } catch { /* expected: unreadable trash -> per-row guard_error keeps the row */ }
  const keepOrReap = (id, ident) => {
    const verdict = isTrueGhost(db, ident, { textDb: opts.textDb || db, trashIndex });
    if (verdict.ghost) return true;
    result.ghostsSkipped += 1;
    if (result.skipped.length < SKIPPED_CAP) result.skipped.push({ id, reasons: verdict.reasons });
    return false;
  };

  if (_tableExists(db, 'sessions')) {
    result.tables.push('sessions');
    const rows = db.prepare(`
      SELECT id, jsonl_path
      FROM sessions
      WHERE jsonl_path != '' AND jsonl_path IS NOT NULL
        AND (user_msg_count = 0 OR user_msg_count IS NULL)
        AND id > ?
      ORDER BY id
      LIMIT ?
    `).all(String(input.legacyCursor || ''), limit + 1);
    const page = rows.slice(0, limit);
    result.checked += page.length;
    result.legacyIds = page
      .filter((row) => !_isReadableFile(row.jsonl_path))
      .filter((row) => keepOrReap(row.id, { ctmSessionId: row.id, agentSessionId: '', jsonlPath: row.jsonl_path }))
      .map((row) => row.id);
    if (rows.length > limit) result.legacyCursor = String(page[page.length - 1].id);
  }

  if (_tableExists(db, 'agent_sessions')) {
    result.tables.push('agent_sessions');
    const providerExpr = _tableHasColumn(db, 'agent_sessions', 'provider')
      ? 'provider'
      : "'' AS provider";
    const rows = db.prepare(`
      SELECT agent_session_id, jsonl_path, ctm_session_id, ${providerExpr}
      FROM agent_sessions
      WHERE jsonl_path != '' AND jsonl_path IS NOT NULL
        AND agent_session_id > ?
      ORDER BY agent_session_id
      LIMIT ?
    `).all(String(input.agentCursor || ''), limit + 1);
    const page = rows.slice(0, limit);
    result.checked += page.length;
    result.agentIds = page
      .filter((row) => !_isReadableFile(row.jsonl_path))
      .filter((row) => keepOrReap(row.agent_session_id, {
        ctmSessionId: row.ctm_session_id, agentSessionId: row.agent_session_id, jsonlPath: row.jsonl_path,
      }))
      .map((row) => row.agent_session_id);
    if (rows.length > limit) result.agentCursor = String(page[page.length - 1].agent_session_id);
  }

  result.partial = Boolean(result.legacyCursor || result.agentCursor);
  return result;
}

module.exports = { queryGhostReaperCandidates };
