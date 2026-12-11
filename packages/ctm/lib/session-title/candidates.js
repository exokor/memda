'use strict';

// The title-candidate query,
// run on the read pool's own readonly connection (so it is side-effect-free and off the main loop).
// It replaces the retired auto-title candidate read-pool op.
//
// TWO KINDS, ONE STATEMENT (disjoint by rank, so a row is never both):
//   'first' — rank(stored) <= 10 (titleRankSql), a first message is present, >= 1 user message, and
//             not in backoff (title_ai_next_at NULL/past): the session has no title CTM must respect.
//   'drift' — a stored `ai_title` whose checkpoint rule says re-title. SQL narrows as far as it can
//             (source, the 6-generation cap, the max(2n, n+4) prompt watermark) and dueForDriftRetitle
//             then decides exactly, including the >= 20 min rewrite window. A provider, program or
//             user title (rank 30/40/50, source != ai_title) is never offered.
//
// NOT HERE, ON PURPOSE: the human-prompt verdict and the CTM-internal filter. Both belong to
// lib/session-title/generator.js (S.CTM_PROMPT_PATTERNS lives in server/init/06.js and a worker cannot
// reach it; re-implementing either here is the drift the "one predicate" rule forbids).
// runTitlePass applies both to every row it receives, and callers over-fetch so that still leaves a
// full batch. The recent-prompt read below filters on the STORED provenance (`human` + `visible`),
// which is the classifier's own durable verdict (read stored provenance, never text shape).
//
// FIRST PROMPT: `agent_sessions.first_message` is a DERIVED cache, and its ONE owner is
// `repairCodexSessionMetadataFromConversations` in db/parts/28-get-session-4.js — the read below never
// second-guesses it (an earlier second statement was reverted: it duplicated that owner and starved,
// because it applied its own LIMIT before the store gate). A later fix widened THAT owner to cover
// non-codex rows with an empty `first_message`; a row this read cannot see is a backfill bug, not a
// read bug.
//
// Requires ./policy and node builtins only — nothing that opens a database.

const { titleRankSql, dueForDriftRetitle } = require('./policy');

const TITLE_CANDIDATE_MAX = 40;      // the over-fetch cap; runTitlePass then caps its own batch at 20
const TITLE_CANDIDATE_PROMPTS = 3;   // <= 3 most recent human prompts per row
const TITLE_CANDIDATE_PROMPT_CHARS = 300;
const AI_STATE_COLUMNS = ['title_ai_msg_count', 'title_ai_generations', 'title_ai_attempts', 'title_ai_next_at'];
const AI_TITLE_MAX_GENERATIONS = 6;  // mirrored into SQL below (policy exports the JS rule)

/** Column names of `table`, or null when this schema has no such table. */
function _columns(conn, table) {
  try {
    return new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch { /* expected: a legacy/minimal schema simply has no such table */ return null; }
}

/** The pass's clock, from a millisecond number, an ISO string, or now. */
function _nowMs(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** The <= 3 most recent human prompts per session, newest first, each clipped to 300 chars. */
function _recentPrompts(conn, sessionIds) {
  const out = new Map();
  const itemCols = _columns(conn, 'conversation_text_items_v2');
  if (!itemCols || !itemCols.has('kind') || !itemCols.has('text') || sessionIds.length === 0) return out;
  const provenancePred = itemCols.has('provenance') ? " AND i.provenance = 'human'" : '';
  const orderCol = itemCols.has('created_at_ms') ? 'i.created_at_ms' : 'i.rowid';
  const placementCols = _columns(conn, 'conversation_item_placement_v2');
  const joinPred = placementCols && placementCols.has('visible')
    ? 'JOIN conversation_item_placement_v2 p ON p.session_id = i.session_id AND p.stable_key = i.stable_key AND p.visible = 1'
    : '';
  let rows;
  try {
    rows = conn.prepare(`
      SELECT i.session_id AS session_id, i.text AS text
        FROM conversation_text_items_v2 i
        ${joinPred}
       WHERE i.kind = 'user_prompt'${provenancePred}
         AND i.session_id IN (${sessionIds.map(() => '?').join(',')})
       ORDER BY i.session_id, ${orderCol} DESC
    `).all(...sessionIds);
  } catch { /* expected: an unreadable/legacy conversation store yields no recent prompts */ return out; }
  for (const row of rows) {
    const id = String(row.session_id || '');
    const list = out.get(id) || [];
    if (list.length >= TITLE_CANDIDATE_PROMPTS) continue;
    const text = String(row.text || '');
    if (!text) continue;
    list.push(text.slice(0, TITLE_CANDIDATE_PROMPT_CHARS));
    out.set(id, list);
  }
  return out;
}

/**
 * @param {object} conn a read-pool readonly connection (never written to)
 * @param {{nowMs?:number|string, now?:string, limit?:number, sessionIds?:string[]|null}} [options]
 * @returns {{rows: Array<{id:string, kind:'first'|'drift', provider:string, currentTitle:string,
 *   firstPrompt:string, recentPrompts:string[], userMsgCount:number, titleAiAttempts:number}>}}
 */
function readTitleCandidates(conn, options = {}) {
  const nowMs = _nowMs(options.nowMs !== undefined ? options.nowMs : options.now);
  const limit = Math.max(1, Math.min(TITLE_CANDIDATE_MAX, Number(options.limit) || 20));
  const agentCols = _columns(conn, 'agent_sessions');
  const sessionCols = _columns(conn, 'ctm_sessions');
  if (!agentCols || !sessionCols) return { rows: [] };
  const providerExpr = agentCols.has('provider') ? "COALESCE(NULLIF(a.provider, ''), 'claude')" : "'claude'";
  const aiState = AI_STATE_COLUMNS.every((column) => sessionCols.has(column));
  const requested = Array.isArray(options.sessionIds) && options.sessionIds.length
    ? options.sessionIds.map((id) => String(id)) : [];
  const args = [];
  // Backoff: a row in backoff is not a 'first' candidate until its next_at passes. Skipped entirely
  // (so 'first' is simply never taken) on a pre-v91 schema that has no such column.
  const nextAtPred = aiState
    ? " AND (cs.title_ai_next_at IS NULL OR cs.title_ai_next_at = '' OR cs.title_ai_next_at <= ?)" : '';
  if (nextAtPred) args.push(new Date(nowMs).toISOString());
  const driftPred = aiState
    ? `(cs.title_source = 'ai_title' AND COALESCE(cs.user_renamed, 0) = 0
        AND COALESCE(cs.title_ai_generations, 0) < ${AI_TITLE_MAX_GENERATIONS}
        AND COALESCE(a.user_msg_count, 0) >= MAX(2 * COALESCE(cs.title_ai_msg_count, 0), COALESCE(cs.title_ai_msg_count, 0) + 4))`
    : '0';
  const idPred = requested.length ? ` AND session_id IN (${requested.map(() => '?').join(',')})` : '';
  args.push(...requested, limit);

  const rankSql = titleRankSql('cs');
  // The v91 AI-state columns are selected only when this schema has them (a pre-v91 base would
  // otherwise fail the statement); the JS shaping below reads the same names either way.
  const aiCols = aiState
    ? `COALESCE(cs.title_ai_attempts, 0) AS title_ai_attempts,
          COALESCE(cs.title_ai_msg_count, 0) AS title_ai_msg_count,
          COALESCE(cs.title_ai_generations, 0) AS title_ai_generations,
          cs.title_updated_at AS title_updated_at,`
    : `0 AS title_ai_attempts, 0 AS title_ai_msg_count, 0 AS title_ai_generations, NULL AS title_updated_at,`;
  const rows = conn.prepare(`
    SELECT session_id, kind, provider, current_title, first_message, user_msg_count,
           title_ai_attempts, title_ai_msg_count, title_ai_generations, title_updated_at, title_source
      FROM (
        SELECT
          COALESCE(NULLIF(a.ctm_session_id, ''), a.agent_session_id) AS session_id,
          a.first_message,
          COALESCE(a.user_msg_count, 0) AS user_msg_count,
          ${providerExpr} AS provider,
          COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) AS sort_ts,
          cs.title AS current_title,
          ${aiCols}
          cs.title_source AS title_source,
          CASE WHEN ${rankSql} <= 10 THEN 'first' ELSE 'drift' END AS kind,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(NULLIF(a.ctm_session_id, ''), a.agent_session_id)
            ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC,
                     a.updated_at DESC,
                     a.created_at DESC
          ) AS rn
        FROM agent_sessions a
        LEFT JOIN ctm_sessions cs
          ON cs.id = COALESCE(NULLIF(a.ctm_session_id, ''), a.agent_session_id)
        WHERE COALESCE(a.user_msg_count, 0) >= 1
          AND COALESCE(a.first_message, '') != ''
          AND ((${rankSql} <= 10${nextAtPred}) OR ${driftPred})
      )
     WHERE rn = 1${idPred}
     ORDER BY COALESCE(NULLIF(sort_ts, ''), '') DESC
     LIMIT ?
  `).all(...args);

  const recent = _recentPrompts(conn, rows.map((row) => String(row.session_id || '')));
  const shaped = [];
  for (const row of rows) {
    const id = String(row.session_id || '');
    if (!id) continue;
    const kind = row.kind === 'drift' ? 'drift' : 'first';
    // The SQL watermark is the cheap filter; the policy rule is the exact one (it also enforces the
    // >= 20 min rewrite window and the generation cap).
    if (kind === 'drift' && !dueForDriftRetitle({
      titleSource: row.title_source,
      userMsgCount: row.user_msg_count,
      titleAiMsgCount: row.title_ai_msg_count,
      titleAiGenerations: row.title_ai_generations,
      titleUpdatedAt: row.title_updated_at,
    }, nowMs)) continue;
    shaped.push({
      id,
      kind,
      provider: String(row.provider || ''),
      currentTitle: String(row.current_title || ''),
      firstPrompt: String(row.first_message || ''),
      recentPrompts: recent.get(id) || [],
      userMsgCount: Number(row.user_msg_count) || 0,
      titleAiAttempts: Number(row.title_ai_attempts) || 0,
    });
    if (shaped.length >= limit) break;
  }
  return { rows: shaped };
}

module.exports = { readTitleCandidates, TITLE_CANDIDATE_MAX, TITLE_CANDIDATE_PROMPTS, TITLE_CANDIDATE_PROMPT_CHARS };
