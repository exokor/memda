'use strict';

// Shared canonical-session-conversations list query.
//
// Used by db.js (`_listCanonicalSessionConversations`, main thread) AND the
// read-pool worker (`case 'listSessionRowMetadata'`) so both run IDENTICAL SQL
// — parity by construction, the same discipline as lib/all-sessions-query.js.
//
// THE PERF TRAP this file exists to contain:
//   The per-session message counts (user_msg_count / assistant_msg_count /
//   last_message_at) come from a GROUP BY over the ENTIRE session_message_rows
//   table (SUM(CASE role) + MAX(timestamp)). The only index on that table is
//   (ctm_session_id, message_index) — it does NOT cover `role` or `timestamp`,
//   so SQLite reads role+timestamp off the base table for EVERY row: an
//   O(all-rows) scan. For a user with giant sessions that is 5-9s of synchronous
//   main-loop time. This query runs on the per-keystroke session-search corpus
//   path (`_loadSearchCorpusSessions`) and on `/api/conversations` — a CPU profile
//   of the live primary attributed 55s / 85% of a freeze window to it.
//
//   `countsFromRows: false` OMITS the subquery entirely. The query then becomes
//   O(sessions) over the indexed agent_sessions join. `user_msg_count` falls back
//   to the stored `a.user_msg_count` column (already the COALESCE fallback);
//   `assistant_msg_count` becomes 0 and `last_message_at` falls back to
//   `a.modified_at`. The search corpus consumer only reads `user_msg_count`, so
//   the cheap path is exact for it. Callers that must display assistant counts
//   (the /api/conversations list UI) keep `countsFromRows: true` but should run
//   this off the main thread (read-pool) so the O(all-rows) scan never freezes it.

function tableExists(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

// A v2 items table carries `provenance` from migration v25 (its rebuild adds it; the fresh DDL in
// lib/conversation-store-v2.js has it too). The same authority-detection discipline as tableExists
// keeps this module honest against a store/handle that predates the column — the count
// then falls back to the pre-v25 SQL instead of failing the whole query.
function tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((col) => col.name === column);
  } catch {
    return false;
  }
}

function conversationCountsSql(authority, { humanPrompt = true } = {}) {
  if (authority === 'v2') {
    return `
      -- A "user message" is a user PROMPT row the store did not stamp as machine-origin.
      -- The empty string is the column's own DEFAULT (an unstamped row), and such a row is rated the
      -- owner's unless its text carries an anchored delivery header — so it counts here too. Newer
      -- stamps (peer / task_notification / harness_context / subagent) are excluded; the pre-stamp legacy
      -- deliveries stay counted (accepted residue).
      SELECT i.session_id AS ctm_session_id,
             SUM(CASE WHEN i.kind='user_prompt'${humanPrompt ? " AND i.provenance IN ('human','')" : ''} THEN 1 ELSE 0 END) AS user_msg_count,
             SUM(CASE WHEN i.kind!='user_prompt' THEN 1 ELSE 0 END) AS assistant_msg_count,
             COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',MAX(i.created_at_ms)/1000.0,'unixepoch'),'')
               AS last_message_at
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE p.visible=1
       GROUP BY i.session_id
    `;
  }
  return `
    SELECT ctm_session_id,
           SUM(CASE WHEN role='user' THEN 1 ELSE 0 END) AS user_msg_count,
           SUM(CASE WHEN role='assistant' THEN 1 ELSE 0 END) AS assistant_msg_count,
           MAX(CASE WHEN timestamp IS NOT NULL AND timestamp!='' THEN timestamp ELSE '' END)
             AS last_message_at
      FROM session_message_rows
     GROUP BY ctm_session_id
  `;
}

function normalizeSessionSearchValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/(^|[\s([{])[$/]+(?=[a-z0-9_-])/g, '$1')
    .replace(/\s+/g, ' ');
}

// The SQL title COALESCE above prefers the stored title
// (c.title → a.title → a.first_message). A STORED TITLE that is a harness/provider envelope
// (`<recommended_plugins>`, or the underscore-stripped `<recommendedplugins>` the old title writer
// produced) is not a title: it is dropped here in JS — not in SQL — by the policy module's ONE
// structural rule, and the row falls through. The old read-side text inference is deleted.
// `first_message` is a MESSAGE, not a title, so it keeps the owner predicate that
// lib/recent-catalog-query.js applies before its own resolver call — a harness envelope stored as the
// first message is not the owner's prompt, and the row falls through to the next candidate. The two
// lists therefore cannot disagree.
const { isEnvelopeTitle } = require('./session-title/policy');
const { messageOrigin } = require('../public/js/core/message-origin');

/** The owner's own prompt, or '' when `value` is a harness/system line. */
function _ownerText(value) {
  const text = String(value || '');
  if (!text) return '';
  return messageOrigin({ role: 'user', text }).origin === 'owner' ? text : '';
}

/** The stored title when it is a real title, else the next candidate ('' when none is set). */
function guardedStoredTitle(row) {
  const title = String(row?.title || '');
  if (title && !isEnvelopeTitle(title)) return title;
  const first = _ownerText(row?.first_message);
  if (first) return first;
  return row?.last_user_content || row?.first_assistant_text || '';
}

// CROSS-DOMAIN. The main relation (agent_sessions LEFT JOIN ctm_sessions) is CORE, but the
// optional per-session message counts aggregate session_message_rows, which is FIREHOSE.
// Post-flip those are separate files, so `d` must be the CORE handle and `firehoseDb` the
// base handle. When both are given and differ, the counts subquery is lifted out of the SQL
// and computed on the firehose handle, then merged in JS — the aggregate is a standalone
// GROUP BY (it never affects WHERE, ORDER BY or LIMIT), so results and paging are identical
// to the single-file join. Omit firehoseDb (or pass the same handle) and the original
// single-statement join is used verbatim — flag-off and pre-flip behaviour is unchanged.
function queryCanonicalSessionConversations(
  d,
  { search, limit, offset, hostname, allDevices, countsFromRows = true, firehoseDb } = {}
) {
  const countsDb = firehoseDb || d;
  const countsAuthority = tableExists(countsDb, 'conversation_text_items_v2')
      && tableExists(countsDb, 'conversation_item_placement_v2')
    ? 'v2'
    : (tableExists(countsDb, 'session_message_rows') ? 'legacy' : '');
  if (!countsAuthority) countsFromRows = false;
  const countsHumanOnly = countsAuthority !== 'v2'
    || tableHasColumn(countsDb, 'conversation_text_items_v2', 'provenance');
  const splitCounts = !!(countsFromRows && firehoseDb && firehoseDb !== d);
  if (splitCounts) countsFromRows = false; // build the no-counts SQL; counts merged below
  const params = [];
  let where = 'WHERE 1=1';
  if (!allDevices && hostname) {
    where += ' AND (a.hostname = ? OR a.hostname = \'\' OR a.hostname IS NULL)';
    params.push(hostname);
  }
  if (search) {
    where += ` AND (
      c.title LIKE ? OR a.first_message LIKE ? OR a.last_user_content LIKE ?
      OR a.project_path LIKE ? OR c.project_path LIKE ?
    )`;
    const q = `%${normalizeSessionSearchValue(search) || search}%`;
    params.push(q, q, q, q, q);
  }
  const lim = Number(limit) > 0 ? Math.max(1, Number(limit)) : null;
  const off = Number(offset) > 0 ? Math.max(0, Number(offset)) : null;

  const countsSelect = countsFromRows
    ? `COALESCE(r.user_msg_count, a.user_msg_count, 0) AS user_msg_count,
      COALESCE(r.assistant_msg_count, 0) AS assistant_msg_count,`
    : `COALESCE(a.user_msg_count, 0) AS user_msg_count,
      0 AS assistant_msg_count,`;
  const lastMessageSelect = countsFromRows
    ? `COALESCE(r.last_message_at,
        CASE WHEN LOWER(COALESCE(a.provider, '')) = 'memda' THEN NULL ELSE NULLIF(a.modified_at, '') END,
        CASE WHEN LOWER(COALESCE(a.provider, '')) = 'memda' THEN NULL ELSE NULLIF(a.updated_at, '') END,
        '') AS last_message_at,`
    : `COALESCE(
        CASE WHEN LOWER(COALESCE(a.provider, '')) = 'memda' THEN NULL ELSE NULLIF(a.modified_at, '') END,
        CASE WHEN LOWER(COALESCE(a.provider, '')) = 'memda' THEN NULL ELSE NULLIF(a.updated_at, '') END,
        '') AS last_message_at,`;
  const countsJoin = countsFromRows
    ? `LEFT JOIN (${conversationCountsSql(countsAuthority, { humanPrompt: countsHumanOnly })})
         r ON r.ctm_session_id=COALESCE(a.ctm_session_id,a.agent_session_id)`
    : '';

  let sql = `
    SELECT
      NULL AS id,
      COALESCE(NULLIF(a.agent_session_id, ''), c.id) AS ctm_session_id,
      COALESCE(NULLIF(a.project_path, ''), c.project_path, c.cwd, '') AS project_path,
      ${countsSelect}
      COALESCE(NULLIF(c.title, ''), NULLIF(a.title, ''), NULLIF(a.first_message, ''), '') AS title,
      COALESCE(a.first_message, '') AS first_message,
      COALESCE(a.last_user_content, '') AS last_user_content,
      COALESCE(a.first_assistant_text, '') AS first_assistant_text,
      COALESCE(a.rename_name, '') AS rename_name,
      COALESCE(a.git_branch, '') AS git_branch,
      COALESCE(a.file_size, 0) AS file_size,
      COALESCE(c.created_at, a.created_at, '') AS session_created_at,
      ${lastMessageSelect}
      COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) AS imported_at,
      COALESCE(a.hostname, '') AS hostname,
      COALESCE(NULLIF(a.model_provider, ''), a.provider, c.provider, '') AS model_provider,
      COALESCE(a.model, '') AS model_id,
      COALESCE(a.model_selected, '') AS model_selected,
      COALESCE(a.model_source, '') AS model_source,
      COALESCE(a.model_observed_at, 0) AS model_observed_at,
      COALESCE(a.model_last_turn, '') AS model_last_turn,
      0 AS import_parser_version
    FROM agent_sessions a
    LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
    ${countsJoin}
    ${where}
    ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC
  `;
  if (splitCounts) {
    // The join key the lifted-out aggregate matched on, so JS can merge by the same value.
    sql = sql.replace('    SELECT\n      NULL AS id,', '    SELECT\n      COALESCE(a.ctm_session_id, a.agent_session_id) AS __counts_key,\n      NULL AS id,');
  }
  if (lim) { sql += ' LIMIT ?'; params.push(lim); }
  if (off) { sql += ' OFFSET ?'; params.push(off); }
  let rows;
  try { rows = d.prepare(sql).all(...params); }
  catch { return []; }
  // Drop a stored envelope title after the read (the SQL COALESCE stays as it is).
  for (const row of rows) row.title = guardedStoredTitle(row);
  if (!splitCounts) return rows;
  try {
    const counts = new Map();
    const aggregate = firehoseDb.prepare(conversationCountsSql(countsAuthority, { humanPrompt: countsHumanOnly })).all();
    for (const row of aggregate) counts.set(row.ctm_session_id, row);
    for (const row of rows) {
      const hit = counts.get(row.__counts_key);
      if (hit) {
        // Mirrors COALESCE(r.user_msg_count, a.user_msg_count, 0) / COALESCE(r.assistant..., 0)
        // / COALESCE(r.last_message_at, a.modified_at,...): a matched aggregate row wins
        // outright, including a '' last_message_at, exactly as the SQL COALESCE would.
        if (hit.user_msg_count != null) row.user_msg_count = hit.user_msg_count;
        row.assistant_msg_count = hit.assistant_msg_count || 0;
        row.last_message_at = hit.last_message_at;
      }
      delete row.__counts_key;
    }
  } catch {
    for (const row of rows) delete row.__counts_key; // counts unavailable — keep the core rows
  }
  return rows;
}

module.exports = { queryCanonicalSessionConversations, normalizeSessionSearchValue };
