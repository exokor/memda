'use strict';

const { expandQueryFuzzy, normalizeFuzzySearchValue } = require('../fuzzy-utils');
const SearchRanking = require('../session-search-ranking');

// The FTS corpus
// reply's conversationRows previously carried EVERY column queryCanonicalSessionConversations
// selects, including full-length first_message. That first_message column can dwarf the rest of
// the row and push the reply past the read-pool's 8 MiB default bound. Project down to only
// what session search actually renders.
const SEARCH_CONVERSATION_ROW_FIELDS = Object.freeze([
  'ctm_session_id', 'project_path', 'title', 'first_message', 'git_branch', 'file_size',
  'session_created_at', 'imported_at', 'hostname', 'model_provider', 'model_id', 'user_msg_count',
]);
const SEARCH_FIRST_MESSAGE_CHARS = 240;

function projectSearchConversationRow(row) {
  const source = row || {};
  const out = {};
  for (const field of SEARCH_CONVERSATION_ROW_FIELDS) {
    const value = source[field];
    if (field === 'first_message') {
      out.first_message = String(value == null ? '' : value).slice(0, SEARCH_FIRST_MESSAGE_CHARS);
    } else if (field === 'file_size' || field === 'user_msg_count') {
      out[field] = Number(value) || 0;
    } else {
      out[field] = value == null ? '' : value;
    }
  }
  return out;
}

function _tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}

function _messageSearchTerms(query) {
  return normalizeFuzzySearchValue(query)
    .split(/\s+/)
    .filter((term) => term.length >= 2)
    .slice(0, 10);
}

function _messageSearchSnippet(content, query, radius = 100) {
  const raw = String(content || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  let index = -1;
  let matched = '';
  for (const term of _messageSearchTerms(query)) {
    index = lower.indexOf(term.toLowerCase());
    if (index >= 0) {
      matched = raw.slice(index, index + term.length);
      break;
    }
  }
  if (index < 0) return raw.slice(0, 220) + (raw.length > 220 ? '...' : '');
  const start = Math.max(0, index - radius);
  const end = Math.min(raw.length, index + Math.max(matched.length, 1) + radius);
  return `${start > 0 ? '...' : ''}${raw.slice(start, index)}<mark>${matched}</mark>${raw.slice(index + matched.length, end)}${end < raw.length ? '...' : ''}`;
}

function queryMessageFtsRows(db, query, limit = 50, options = {}) {
  const hasV2 = _tableExists(db, 'conversation_text_fts_v2')
    && _tableExists(db, 'conversation_text_items_v2')
    && _tableExists(db, 'conversation_item_placement_v2');
  const hasRows = _tableExists(db, 'session_message_rows_fts');
  const hasLegacy = _tableExists(db, 'session_messages_fts');
  if (!hasV2 && !hasRows && !hasLegacy) return [];
  const { ftsQuery } = expandQueryFuzzy(query, options);
  if (!ftsQuery) return [];
  const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  const coverageTerms = Array.isArray(options.terms) && options.terms.length > 0
    ? options.terms
    : _messageSearchTerms(query);
  const byKey = new Map();
  const consume = (rows, rankBase) => {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const key = `${row.session_id}\0${row.message_index}`;
      const score = rankBase + index;
      const previous = byKey.get(key);
      if (!previous || score < previous.score) {
        const text = row.text != null ? row.text : row.content;
        byKey.set(key, {
          score,
          hit: {
            session_id: row.session_id,
            role: row.role,
            message_index: row.message_index,
            h_content: _messageSearchSnippet(text, query),
            content_length: String(text || '').length,
            term_hits: SearchRanking.countSearchTermHits(text, coverageTerms),
          },
        });
      }
    }
  };
  const queryIndex = (sql, rankBase) => {
    try {
      consume(db.prepare(sql).all(ftsQuery, boundedLimit), rankBase);
    } catch (error) {
      if (!String(error?.message || '').includes('no such table')) throw error;
    }
  };
  if (hasV2) {
    queryIndex(`
      SELECT i.session_id, CASE WHEN i.kind='user_prompt' AND i.provenance IN ('human','') THEN 'user' ELSE 'assistant' END AS role, -- Only a human/unstamped prompt row is a "user" message (see lib/canonical-conversations-query.js)
             i.item_id AS message_index, i.text
        FROM conversation_text_fts_v2 fts
        JOIN conversation_text_items_v2 i ON i.item_id=fts.rowid
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE conversation_text_fts_v2 MATCH ? AND p.visible=1
       ORDER BY fts.rank LIMIT ?
    `, 0);
    return [...byKey.values()]
      .sort((left, right) => left.score - right.score)
      .slice(0, boundedLimit)
      .map((entry) => entry.hit);
  }
  if (hasRows) {
    queryIndex(`
      SELECT r.ctm_session_id AS session_id, r.role, r.message_index, r.text
      FROM session_message_rows_fts fts
      JOIN session_message_rows r ON r.id = fts.rowid
      WHERE session_message_rows_fts MATCH ? ORDER BY fts.rank LIMIT ?
    `, 0);
  }
  if (hasLegacy) {
    queryIndex(`
      SELECT sm.ctm_session_id AS session_id, sm.role, sm.message_index, sm.content
      FROM session_messages_fts fts
      JOIN session_messages sm ON sm.id = fts.rowid
      WHERE session_messages_fts MATCH ? ORDER BY fts.rank LIMIT ?
    `, 1_000_000);
  }
  return [...byKey.values()]
    .sort((left, right) => left.score - right.score)
    .slice(0, boundedLimit)
    .map((entry) => entry.hit);
}

function queryTranscriptEventFtsRows(db, query, limit = 50, options = {}) {
  if (_tableExists(db, 'conversation_text_items_v2')) return [];
  if (!_tableExists(db, 'transcript_events_fts') || !_tableExists(db, 'transcript_events')) return [];
  const { ftsQuery } = expandQueryFuzzy(query, options);
  if (!ftsQuery) return [];
  const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  return db.prepare(`
    SELECT
      e.id,
      e.ctm_session_id,
      e.agent_session_id,
      e.provider,
      e.role,
      e.timestamp,
      e.created_at,
      e.content,
      f.size AS file_size,
      highlight(transcript_events_fts, 0, '<mark>', '</mark>') AS h_content
    FROM transcript_events_fts fts
    JOIN transcript_events e ON e.id = fts.rowid
    LEFT JOIN transcript_files f ON f.jsonl_path = e.jsonl_path
    WHERE transcript_events_fts MATCH ?
    ORDER BY fts.rank
    LIMIT ?
  `).all(ftsQuery, boundedLimit).map((row) => {
    const highlighted = String(row.h_content || row.content || '').replace(/<[^>]+>/g, '');
    const { content: _content, ...metadata } = row;
    return {
      ...metadata,
      h_content: _messageSearchSnippet(highlighted, query),
      session_id: row.ctm_session_id || row.agent_session_id,
    };
  });
}

function queryAnalysisFtsRows(db, query, limit = 50, options = {}) {
  if (!_tableExists(db, 'session_analyses_fts') || !_tableExists(db, 'session_analyses')) return [];
  const { ftsQuery, expansions } = expandQueryFuzzy(query, { ...options, prefix: true });
  if (!ftsQuery) return [];
  return db.prepare(`
    SELECT session_analyses_fts.rowid, session_analyses.ctm_session_id AS session_id,
      session_analyses.ctm_session_id, rank,
      highlight(session_analyses_fts, 0, '<mark>', '</mark>') AS h_title,
      highlight(session_analyses_fts, 1, '<mark>', '</mark>') AS h_summary,
      highlight(session_analyses_fts, 2, '<mark>', '</mark>') AS h_topics,
      highlight(session_analyses_fts, 3, '<mark>', '</mark>') AS h_category,
      highlight(session_analyses_fts, 4, '<mark>', '</mark>') AS h_skills,
      highlight(session_analyses_fts, 5, '<mark>', '</mark>') AS h_first_message,
      highlight(session_analyses_fts, 6, '<mark>', '</mark>') AS h_project
    FROM session_analyses_fts
    JOIN session_analyses ON session_analyses.rowid = session_analyses_fts.rowid
    WHERE session_analyses_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(ftsQuery, Math.max(1, Math.min(500, Number(limit) || 50)))
    .map(row => ({
      ...row,
      _fuzzyExpansions: expansions.length > 0 ? expansions : undefined,
    }));
}

function queryReferenceRows(db, terms, limit) {
  const cleanTerms = (Array.isArray(terms) ? terms : [])
    .map(term => String(term || '').trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 12);
  if (cleanTerms.length === 0) return [];
  const escaped = cleanTerms.map(term => term.replace(/[\\%_]/g, match => `\\${match}`));
  const params = escaped.map(term => `%${term}%`);
  const boundedLimit = Math.max(25, Math.min(500, Number(limit) || 400));
  if (_tableExists(db, 'conversation_text_items_v2')) {
    return queryMessageFtsRows(db, cleanTerms.join(' '), boundedLimit, {
      joiner: 'OR',
      terms: cleanTerms,
    }).map((row) => ({
      session_id: row.session_id,
      agent_session_id: null,
      role: row.role,
      content: row.h_content,
      timestamp: '',
      message_index: row.message_index,
      source: 'conversation_text_items_v2',
    }));
  }
  const contentWhere = escaped.map(() => "lower(content) LIKE ? ESCAPE '\\'").join(' OR ');
  const textWhere = escaped.map(() => "lower(text) LIKE ? ESCAPE '\\'").join(' OR ');
  const rows = [];
  const append = (table, sql) => {
    if (!_tableExists(db, table)) return;
    rows.push(...db.prepare(sql).all(...params, boundedLimit));
  };
  append('session_message_rows', `
    SELECT ctm_session_id AS session_id, NULL AS agent_session_id, role, text AS content,
      timestamp, message_index, 'session_message_rows' AS source
    FROM session_message_rows WHERE ${textWhere} ORDER BY id DESC LIMIT ?
  `);
  append('session_messages', `
    SELECT ctm_session_id AS session_id, NULL AS agent_session_id, role, content,
      created_at AS timestamp, message_index, 'session_messages' AS source
    FROM session_messages WHERE ${contentWhere} ORDER BY id DESC LIMIT ?
  `);
  append('transcript_events', `
    SELECT COALESCE(ctm_session_id, agent_session_id) AS session_id, agent_session_id, role,
      content, COALESCE(timestamp, created_at) AS timestamp, seq AS message_index,
      'transcript_events' AS source
    FROM transcript_events WHERE ${contentWhere} ORDER BY id DESC LIMIT ?
  `);
  return rows;
}

// MIXED-DOMAIN corpus: message/transcript FTS, fts_index_debt and conversation_sources are
// FIREHOSE (the `db` handle), session_analyses_fts is TELEMETRY, and the canonical
// conversation rows are CORE. Post-flip each lives in its own file, so callers pass the
// sibling handles; both default back to `db`, which is the same handle flag-off and pre-flip.
function querySessionSearchFtsCorpus(db, {
  query = '',
  terms = [],
  descriptive = false,
  messageLimit = 50,
  eventLimit = 400,
  referenceTerms = [],
  referenceLimit = 400,
  coreDb,
  telemetryDb,
  byteBound,
} = {}) {
  const telemetry = telemetryDb || db;
  const core = coreDb || db;
  const messageRows = queryMessageFtsRows(db, query, messageLimit, { terms });
  const eventRows = queryTranscriptEventFtsRows(db, query, eventLimit);
  const analysisFtsRows = queryAnalysisFtsRows(telemetry, query, messageLimit);
  const cleanTerms = (Array.isArray(terms) ? terms : []).map(String).filter(Boolean);
  if (descriptive && cleanTerms.length >= 2) {
    const orQuery = cleanTerms.join(' ');
    messageRows.push(...queryMessageFtsRows(db, orQuery, messageLimit, { joiner: 'OR', terms: cleanTerms }));
    eventRows.push(...queryTranscriptEventFtsRows(db, orQuery, eventLimit, { joiner: 'OR' }));
    analysisFtsRows.push(...queryAnalysisFtsRows(telemetry, orQuery, messageLimit, { joiner: 'OR' }));
  }
  let ftsLagRows = 0;
  if (_tableExists(db, 'fts_index_debt')) {
    const debt = db.prepare(`
      SELECT COALESCE(SUM(remaining_rows), 0) AS lagRows
        FROM fts_index_debt
    `).get();
    ftsLagRows = Math.max(0, Number(debt?.lagRows) || 0);
  }
  let conversationRows = [];
  if (_tableExists(db, 'conversation_sources')) {
    const { queryCanonicalSessionConversations } = require('./canonical-conversations-query');
    // countsFromRows:false — the pure CORE relation (agent_sessions x ctm_sessions).
    const rawConversationRows = queryCanonicalSessionConversations(core, { allDevices: true, countsFromRows: false });
    // Project to the 12 fields session search renders, BEFORE charging the byte bound, so an
    // oversize corpus throws CTM_READ_POOL_OUTPUT_TOO_LARGE at the row that crosses the bound
    // instead of after the full (un-projected) result has already been materialized.
    conversationRows = rawConversationRows.map((row) => {
      const projected = projectSearchConversationRow(row);
      return byteBound ? byteBound.charge(projected) : projected;
    });
  }
  // session_analyses lives in the TELEMETRY database (not the firehose `db` handle that
  // messageRows/eventRows/fts_index_debt/conversation_sources read from) — see the
  // MIXED-DOMAIN comment above. Reading it off `db` always returned [], silently dropping
  // every analysis-FTS hit later in server.js's `if (!a) continue;`.
  const analysisRows = _tableExists(telemetry, 'session_analyses')
    ? telemetry.prepare('SELECT * FROM session_analyses ORDER BY analyzed_at DESC').all()
    : [];
  return {
    messageRows,
    eventRows,
    analysisFtsRows,
    analysisRows,
    conversationRows,
    referenceRows: queryReferenceRows(db, referenceTerms, referenceLimit),
    ftsLagRows,
  };
}

module.exports = {
  queryMessageFtsRows,
  queryAnalysisFtsRows,
  queryReferenceRows,
  querySessionSearchFtsCorpus,
  queryTranscriptEventFtsRows,
  projectSearchConversationRow,
  SEARCH_CONVERSATION_ROW_FIELDS,
  SEARCH_FIRST_MESSAGE_CHARS,
};
