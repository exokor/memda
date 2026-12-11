const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const ploadScrollback = require('./22-load-scrollback');
const getSession = require('./23-get-session');



function _defaultSessionTurnStart(message) {
  return !!message
    && String(message.role || '').trim() === 'user'
    && String(message.text || message.content || message.message || '').trim().length > 0;
}

// Newest-first turn page directly from session_message_rows. This mirrors
// lib/message-pagination.paginateMessageTurns(), but fetches only:
//   1. candidate turn-start rows, and
//   2. the contiguous message_index range for the requested turns.
// It avoids materializing multi-thousand-message conversations on the main loop.
function getSessionMessagesTurnPage(sessionId, { offset = 0, limit = 50, isTurnStart = null } = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = syncOutbox.getDb();
  if (getSession._conversationV2HistoryEnabledFor(sessionId)) {
    return require('../../lib/session-messages-page').getMessagesTurnPage(d, { sessionId, offset, limit });
  }
  const empty = { messages: [], total: 0, has_more: false, next_offset: Number(offset) || 0, page_kind: 'turns', turn_count: 0 };
  const shadowArgs = [sessionId, { offset, limit }];
  const finish = (value) => {
    if (typeof isTurnStart !== 'function') {
      S._settingsShadow.recordRead('getSessionMessagesTurnPage', shadowArgs, value, { primaryStart });
    }
    return value;
  };
  if (!writeLock._tableExists('session_message_rows')) return finish(empty);

  const totalMessages = Number(d.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?').get(sessionId).n);
  if (totalMessages <= 0) return finish(empty);

  const predicate = typeof isTurnStart === 'function' ? isTurnStart : _defaultSessionTurnStart;
  // The only system rows a turn-start predicate can accept are subagent
  // prompts (metadata.sourceKind === 'subagent'). Structured-capture rows
  // multiply system+meta rows by orders of magnitude, so the SQL narrows the
  // candidate set; the predicate stays authoritative.
  // POSITIONAL turn boundaries + fetch (row ordinal, not message_index VALUE) — message_index is an
  // event-space index (tool/meta events consume values without becoming rows), so on a non-dense giant
  // value != position and the old value-range fetch broke. See lib/session-messages-page.js
  // getMessagesTurnPage for the full rationale; this main-thread fallback must stay byte-identical.
  const candidateRows = d.prepare(`
    SELECT pos, role, text, timestamp, meta FROM (
      SELECT ROW_NUMBER() OVER (ORDER BY message_index ASC) - 1 AS pos, message_index, role, text, timestamp, meta
        FROM session_message_rows
       WHERE ctm_session_id = ?
    )
     WHERE role = 'user' OR (role = 'system' AND meta LIKE '%"sourceKind":"subagent"%')
     ORDER BY pos ASC
  `).all(sessionId);

  const starts = [];
  for (const row of candidateRows) {
    const message = getSession._messageRowToObject(row);
    try {
      if (predicate(message, row.pos)) starts.push(Number(row.pos));
    } catch {
      // A caller-supplied predicate must not make row pagination unavailable.
      if (_defaultSessionTurnStart(message)) starts.push(Number(row.pos));
    }
  }

  const turns = [];
  if (starts.length === 0) {
    turns.push({ start: 0, end: totalMessages, type: 'setup' });
  } else {
    if (starts[0] > 0) turns.push({ start: 0, end: starts[0], type: 'setup' });
    for (let i = 0; i < starts.length; i += 1) {
      turns.push({
        start: starts[i],
        end: i + 1 < starts.length ? starts[i + 1] : totalMessages,
        type: 'turn',
      });
    }
  }

  const totalTurns = turns.length;
  const lim = Math.max(1, Math.min(1000, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const remaining = Math.max(0, totalTurns - off);
  const take = Math.min(lim, remaining);
  const endTurnIdx = totalTurns - off;
  const startTurnIdx = Math.max(0, endTurnIdx - take);
  const pageTurns = turns.slice(startTurnIdx, endTurnIdx);
  if (!pageTurns.length) return finish({ ...empty, total: totalTurns, has_more: startTurnIdx > 0 });

  const first = pageTurns[0];
  const last = pageTurns[pageTurns.length - 1];
  // POSITIONAL bounds (0-based ordinals) → positional window (LIMIT/OFFSET), gap-agnostic. Dense
  // store: position == message_index, so this returns the SAME rows the old value-range fetch did.
  const startMessage = Math.max(0, Number(first.start) || 0);
  const endMessage = Math.max(startMessage, Number(last.end) || startMessage);
  const messages = d.prepare(`
    SELECT role, text, timestamp, meta
      FROM session_message_rows
     WHERE ctm_session_id = ?
     ORDER BY message_index ASC
     LIMIT ? OFFSET ?
  `).all(sessionId, endMessage - startMessage, startMessage).map(getSession._messageRowToObject);

  return finish({
    messages,
    total: totalTurns,
    has_more: startTurnIdx > 0,
    next_offset: off + pageTurns.length,
    page_kind: 'turns',
    turn_count: pageTurns.length,
    first_turn_index: pageTurns.length ? startTurnIdx : -1,
    last_turn_index: pageTurns.length ? endTurnIdx - 1 : -1,
  });
}

// Off-thread migration entry point (db-owner worker + main-thread fallback): one bounded
// backfill sweep using THIS module's writer + handle, so the worker/scheduler never thread
// the handle through. Idempotent + resumable; returns the sweep summary {swept,migrated,rows,remaining}.
function runContentRowsBackfillSweep(options = {}) {
  // Kept as a no-op compatibility action while old queued jobs drain. Versioned startup
  // migrations own old-install upgrades; runtime code never synthesizes rows from another store.
  const bf = require('../../lib/session-content-backfill');
  return bf.runContentRowsBackfillSweep(syncOutbox.getDb(), options);
}

// Migration completeness for GET /api/ctm/session-rows-status (+ the cutover gate).
function getSessionRowsStatus() {
  const bf = require('../../lib/session-content-backfill');
  return bf.getSessionRowsStatus(syncOutbox.getDb());
}

// Drop the fully-retired legacy message stores (session_messages + FTS) — only when migration is
// complete. Reversible (re-enable dual-write + re-backfill / re-import). Operator-gated upstream.
function retireLegacyStores() {
  const bf = require('../../lib/session-content-backfill');
  return bf.retireLegacyStores(syncOutbox.getDb());
}

// Cheap freshness signal for the prompt-preview cache: the max message_index
// across the given source ids, plus a row count. Uses the UNIQUE(ctm_session_id,
// message_index) covering index, so it's a per-id index probe (no table scan).
// Returns { maxIndex, rows } — when both are unchanged since the last compute,
// the durable prompt list is unchanged and the cached summary can be reused.
// The prompt-preview freshness signal reads from the faithful per-message store
// (session_message_rows) once it exists; falls back to the legacy session_messages on old schemas.
// Either is a valid change-detector — switching source busts the cache once, then it's stable.
function _messageFreshnessStatsForId(id, { userOnly = false } = {}) {
  const d = syncOutbox.getDb();
  const bindId = String(id);
  const whereRole = userOnly ? " AND role = 'user'" : '';
  // The all-message session_message_rows store is DENSE — every message is a row at its array index
  // (the commit kernel reindexes message_index contiguously from 0), so
  // COUNT(*) === MAX(message_index)+1.
  // The per-poll COUNT(*) over a giant session is an O(rows) on-main cost; the query
  // already computes MAX (an O(1) index seek), so deriving rows from it
  // drops that term with NO schema or write-path change — strictly better than a
  // maintained counter (no cross-thread drift). Equivalent as a change-detector: maxIndex moves on
  // every append, and the store is append-only / full-replace (no mid-array deletes), so maxIndex+1
  // changes exactly when the message set does. User-only rows are SPARSE (no density) and the legacy
  // session_messages store isn't guaranteed dense, so both keep the exact COUNT(*).
  const countStats = (table) => d.prepare(
    `SELECT COALESCE(MAX(message_index), -1) AS maxIndex, COUNT(*) AS rows FROM ${table} WHERE ctm_session_id = ?${whereRole}`
  ).get(bindId);
  const exactRowStats = () => {
    const r = d.prepare(
      `SELECT COALESCE(MIN(message_index), -1) AS minIndex,
              COALESCE(MAX(message_index), -1) AS maxIndex,
              COUNT(*) AS rows
         FROM session_message_rows
        WHERE ctm_session_id = ?`
    ).get(bindId);
    const minIndex = Number(r?.minIndex ?? -1);
    const maxIndex = Number(r?.maxIndex ?? -1);
    const rows = Number(r?.rows || 0);
    if (rows > 0 && minIndex === 0 && rows === maxIndex + 1) {
      ploadScrollback._markSessionRowsKnownDense(d, bindId);
    } else {
      S._knownDenseSessionRows.delete(bindId);
    }
    return { maxIndex, rows };
  };
  const denseStats = (table) => {
    const r = d.prepare(
      `SELECT COALESCE(MAX(message_index), -1) AS maxIndex FROM ${table} WHERE ctm_session_id = ?`
    ).get(bindId);
    const maxIndex = Number(r && r.maxIndex != null ? r.maxIndex : -1);
    return { maxIndex, rows: maxIndex + 1 };
  };
  const readStats = (table) =>
    (!userOnly && table === 'session_message_rows')
      ? (ploadScrollback._sessionRowsKnownDense(d, bindId) ? denseStats(table) : exactRowStats())
      : countStats(table);

  // v23: the conversation v2 store is the read source once the session has visible
  // items. It is DENSE by construction (one placement row per visible item, ordered
  // by position_key), so the all-message maxIndex is rows-1 and a user prompt's
  // message_index is its 0-based ordinal among all visible items.
  if (getSession._conversationV2HistoryEnabledFor(bindId)) {
    if (!userOnly) {
      const r = d.prepare(`
        SELECT COUNT(*) AS rows
          FROM conversation_item_placement_v2 p
         WHERE p.session_id = ? AND p.visible = 1
      `).get(bindId);
      const rows = Number(r?.rows || 0);
      return { maxIndex: rows - 1, rows };
    }
    const r = d.prepare(`
      WITH visible AS (
        SELECT p.position_key, i.kind
          FROM conversation_item_placement_v2 p
          JOIN conversation_text_items_v2 i
            ON i.session_id = p.session_id AND i.stable_key = p.stable_key
         WHERE p.session_id = ? AND p.visible = 1
      )
      SELECT (SELECT COUNT(*) FROM visible WHERE kind = 'user_prompt') AS rows,
             (SELECT COUNT(*) FROM visible
               WHERE position_key <= (SELECT MAX(position_key) FROM visible WHERE kind = 'user_prompt')) - 1 AS maxIndex
    `).get(bindId);
    const rows = Number(r?.rows || 0);
    return { maxIndex: rows > 0 ? Number(r?.maxIndex ?? -1) : -1, rows };
  }

  // The row store is the default read source. The legacy filtered session_messages table is
  // retained only behind an emergency read flag during upgrade diagnostics.
  if (writeLock._tableExists('session_message_rows')) {
    const rowStats = readStats('session_message_rows');
    if (Number(rowStats?.rows || 0) > 0 || !require('../../lib/env-flags').boolFlag('CTM_LEGACY_SESSION_MESSAGES_READ', false)) return rowStats;
  }
  if (require('../../lib/env-flags').boolFlag('CTM_LEGACY_SESSION_MESSAGES_READ', false) && writeLock._tableExists('session_messages')) return readStats('session_messages');
  return { maxIndex: -1, rows: 0 };
}

function getSessionMessageIndexFreshness(ids) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (list.length === 0) return { maxIndex: -1, rows: 0 };
  let maxIndex = -1;
  let rows = 0;
  try {
    for (const id of list) {
      const row = _messageFreshnessStatsForId(id);
      if (!row) continue;
      if (Number(row.maxIndex) > maxIndex) maxIndex = Number(row.maxIndex);
      rows += Number(row.rows) || 0;
    }
  } catch (e) {
    console.error('[db] getSessionMessageIndexFreshness error:', e.message);
    return null; // null = caller should not trust the cache (recompute)
  }
  return { maxIndex, rows };
}

// Pure O(sources) user-prompt freshness key for seeded HTTP poll paths. The DB
// owner publishes these fields, so assistant-only growth does not invalidate a
// prompt memo and no user-row COUNT/reduction runs on the main loop.
function getSessionRowRegistryFreshness(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (list.length === 0) return { maxIndex: -1, rows: 0, version: 0 };
  let maxIndex = -1;
  let rows = 0;
  let version = 0;
  for (const id of list) {
    const cursor = S.rowCursorRegistry.get(id);
    if (!cursor) return null;
    maxIndex = Math.max(maxIndex, Number(cursor.maxUserMessageIndex ?? -1));
    rows += Number(cursor.userPromptCount || 0);
    version = Math.max(version, Number(cursor.userPromptVersion || 0));
  }
  return { maxIndex, rows, version };
}
function getSessionUserPromptFreshness(ids) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (list.length === 0) return { maxIndex: -1, rows: 0 };
  let maxIndex = -1;
  let rows = 0;
  try {
    for (const id of list) {
      let row;
      if (S._USER_PROMPT_FRESHNESS_MEMO) {
        // The user-only variant is a role='user' COUNT over the covering index — the residual O(user_rows)
        // cost after the all-message stats went O(1). User prompts are a SUBSET of all messages, so
        // {maxIndex,rows} for role='user' can only
        // change when the all-message set grows/replaces — which moves the DENSE all-message maxIndex, an
        // O(1) MAX probe (the same append-only/full-replace change-detector the row store already relies
        // on). When that anchor is unchanged since we last counted this id, reuse the memo and skip the
        // COUNT. Keyed on the anchor so a stale memo can never outlive a message-set change.
        const anchor = Number(_messageFreshnessStatsForId(id)?.maxIndex ?? -1);
        const hit = S._userPromptFreshnessMemo.get(id);
        if (hit && hit.allMax === anchor) {
          row = hit.stats;
        } else {
          row = _messageFreshnessStatsForId(id, { userOnly: true });
          if (row) {
            S._userPromptFreshnessMemo.set(id, { allMax: anchor, stats: { maxIndex: Number(row.maxIndex), rows: Number(row.rows) || 0 } });
            if (S._userPromptFreshnessMemo.size > 1024) {
              S._userPromptFreshnessMemo.delete(S._userPromptFreshnessMemo.keys().next().value);
            }
          }
        }
      } else {
        row = _messageFreshnessStatsForId(id, { userOnly: true });
      }
      if (!row) continue;
      if (Number(row.maxIndex) > maxIndex) maxIndex = Number(row.maxIndex);
      rows += Number(row.rows) || 0;
    }
  } catch (e) {
    console.error('[db] getSessionUserPromptFreshness error:', e.message);
    return null; // null = caller should not trust the cache (recompute)
  }
  return { maxIndex, rows };
}

function _sessionRowsSearchableStats(sessionId) {
  const rows = syncOutbox.getDb().prepare(`
    SELECT message_index, role, text, timestamp, meta
      FROM session_message_rows
     WHERE ctm_session_id = ?
     ORDER BY message_index
  `).all(sessionId);
  let sourceRows = 0;
  let sourceMax = -1;
  let hasSource = false;
  for (const row of rows) {
    hasSource = true;
    const msg = getSession._messageRowToObject(row);
    const { role, text } = ploadScrollback._messageTextForFts(msg);
    if (!role || text.length < 5) continue;
    sourceRows++;
    sourceMax = Math.max(sourceMax, Number(row.message_index) || 0);
  }
  return { hasSource, sourceRows, sourceMax };
}

function _legacySessionMessagesStats(sessionId) {
  const row = syncOutbox.getDb().prepare(`
    SELECT SUM(CASE WHEN message_index >= 0 THEN 1 ELSE 0 END) AS legacy_rows,
           MAX(CASE WHEN message_index >= 0 THEN message_index ELSE NULL END) AS legacy_max,
           SUM(CASE WHEN message_index = -1 THEN 1 ELSE 0 END) AS sentinel_rows
      FROM session_messages
     WHERE ctm_session_id = ?
  `).get(sessionId) || {};
  return {
    legacyRows: Number(row.legacy_rows || 0),
    legacyMax: row.legacy_max == null ? -1 : Number(row.legacy_max),
    sentinelRows: Number(row.sentinel_rows || 0),
  };
}

function _legacySessionMessagesNeedRefresh(source, legacy) {
  if (!source || !source.hasSource) return false;
  if (source.sourceRows <= 0) return legacy.legacyRows === 0 && legacy.sentinelRows === 0;
  if (legacy.legacyRows <= 0) return true;
  if (legacy.legacyRows < source.sourceRows) return true;
  return legacy.legacyMax < source.sourceMax;
}

function _staleSessionMessageCandidates(limit) {
  const cappedLimit = Math.max(1, Number(limit || 10));
  if (!writeLock._tableExists('session_message_rows') || !writeLock._tableExists('session_messages')) return [];
  try {
    // Legacy session_messages is a sparse FTS/search copy. The canonical source is now
    // session_message_rows, so compare against only rows that can actually become legacy
    // searchable rows; otherwise a trailing tool/system/short row would look stale forever.
    const scanLimit = Math.max(cappedLimit, Math.min(500, cappedLimit * 50));
    const approx = syncOutbox.getDb().prepare(`
      WITH source AS (
        SELECT ctm_session_id,
               COUNT(*) AS source_rows,
               MAX(message_index) AS source_max
          FROM session_message_rows
         WHERE role IN ('user', 'assistant')
           AND length(trim(text)) >= 5
         GROUP BY ctm_session_id
      ),
      source_empty AS (
        SELECT r.ctm_session_id
          FROM session_message_rows r
          LEFT JOIN source s ON s.ctm_session_id = r.ctm_session_id
         WHERE s.ctm_session_id IS NULL
         GROUP BY r.ctm_session_id
      ),
      legacy AS (
        SELECT ctm_session_id,
               SUM(CASE WHEN message_index >= 0 THEN 1 ELSE 0 END) AS legacy_rows,
               MAX(CASE WHEN message_index >= 0 THEN message_index ELSE NULL END) AS legacy_max,
               SUM(CASE WHEN message_index = -1 THEN 1 ELSE 0 END) AS sentinel_rows
          FROM session_messages
         GROUP BY ctm_session_id
      )
      SELECT s.ctm_session_id
        FROM source s
        LEFT JOIN legacy l ON l.ctm_session_id = s.ctm_session_id
       WHERE COALESCE(l.legacy_rows, 0) = 0
          OR COALESCE(l.legacy_rows, 0) < s.source_rows
          OR COALESCE(l.legacy_max, -1) < s.source_max
      UNION ALL
      SELECT e.ctm_session_id
        FROM source_empty e
        LEFT JOIN legacy l ON l.ctm_session_id = e.ctm_session_id
       WHERE COALESCE(l.legacy_rows, 0) = 0
         AND COALESCE(l.sentinel_rows, 0) = 0
      LIMIT ?
    `).all(scanLimit);
    const out = [];
    for (const row of approx) {
      const sessionId = row && row.ctm_session_id;
      if (!sessionId) continue;
      const source = _sessionRowsSearchableStats(sessionId);
      const legacy = _legacySessionMessagesStats(sessionId);
      if (!_legacySessionMessagesNeedRefresh(source, legacy)) continue;
      out.push({ ctm_session_id: sessionId });
      if (out.length >= cappedLimit) break;
    }
    return out;
  } catch {
    return [];
  }
}

function refreshSessionMessagesFromConversation(sessionId) {
  if (!sessionId) return 0;
  if (!writeLock._tableExists('session_message_rows')) return 0;
  try {
    const messages = getSession.getSessionMessagesArray(sessionId);
    if (!Array.isArray(messages)) return 0;
    return getSession.replaceSessionMessagesFromConversation(sessionId, messages);
  } catch (e) {
    console.error('[db] Refresh messages error:', e.message);
    return 0;
  }
}

async function extractSessionMessagesAsync(sessionId, { chunkSize = 250 } = {}) {
  if (!ploadScrollback._hasFtsTable('session_messages_fts')) return 0;
  if (!writeLock._tableExists('session_message_rows')) return 0;
  try {
    const existing = syncOutbox.getDb().prepare('SELECT 1 FROM session_messages WHERE ctm_session_id = ? LIMIT 1').get(sessionId);
    if (existing) return 0;

    await ploadScrollback._yieldToEventLoop();
    const messages = getSession.getSessionMessagesArray(sessionId);
    if (!Array.isArray(messages)) return 0;
    await ploadScrollback._yieldToEventLoop();

    let count = 0;
    const insertMsg = syncOutbox.getDb().prepare(
      'INSERT OR IGNORE INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    const insertFts = syncOutbox.getDb().prepare(
      'INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)'
    );
    const insertChunk = syncOutbox.getDb().transaction((chunk, offset) => {
      for (let i = 0; i < chunk.length; i++) {
        const msg = chunk[i];
        const { role, text } = ploadScrollback._messageTextForFts(msg);
        if (!role || text.length < 5) continue;
        const info = insertMsg.run(sessionId, offset + i, role, text, msg.timestamp || null);
        if (info.changes > 0) {
          try { insertFts.run(info.lastInsertRowid, text); } catch (e) { console.error('[db] message FTS insert error:', e.message); }
          count++;
        }
      }
    });

    for (let offset = 0; offset < messages.length; offset += chunkSize) {
      insertChunk(messages.slice(offset, offset + chunkSize), offset);
      await ploadScrollback._yieldToEventLoop();
    }

    if (count === 0) {
      insertMsg.run(sessionId, -1, 'system', '(no extractable messages)', null);
    }
    return count;
  } catch (e) {
    console.error('[db] Extract messages error:', e.message);
    return 0;
  }
}

function backfillSessionMessages() {
  if (!ploadScrollback._hasFtsTable('session_messages_fts')) return 0;
  if (require('../../lib/env-flags').boolFlag('CTM_SESSION_ROWS', true) && !require('../../lib/env-flags').boolFlag('CTM_DUAL_WRITE_SESSION_MESSAGES', false)) return 0;
  try {
    const sessions = _staleSessionMessageCandidates(10);

    let total = 0;
    for (const s of sessions) {
      total += refreshSessionMessagesFromConversation(s.ctm_session_id);
    }
    if (total > 0) console.log(`[db] Message backfill: extracted ${total} messages from ${sessions.length} sessions`);
    return total;
  } catch (e) {
    console.error('[db] Message backfill error:', e.message);
    return 0;
  }
}

async function backfillSessionMessagesAsync({ limit = 1, chunkSize = 10 } = {}) {
  if (!ploadScrollback._hasFtsTable('session_messages_fts')) return 0;
  // De-dup: when the row store is active (default), the legacy session_messages index is retired —
  // re-populating it here would just resurrect the duplicate (it picks sessions with no
  // session_messages rows, i.e. everything imported after the write was gated off). No-op.
  if (require('../../lib/env-flags').boolFlag('CTM_SESSION_ROWS', true) && !require('../../lib/env-flags').boolFlag('CTM_DUAL_WRITE_SESSION_MESSAGES', false)) return 0;
  // Freeze probe: refreshSessionMessagesFromConversation does a synchronous
  // delete-all + re-insert of every extractable row for a session. A single large
  // session can block the event loop for a noticeable interval; a mis-behaving stale-predicate
  // that re-picks the same session would show as a [freeze-probe] db:backfillRewrite
  // train instead of an anonymous (unknown) block. Lazy require keeps db.js load-order
  // independent of the server perf module.
  let _runSyncProbed = null;
  try { _runSyncProbed = require('../../lib/perf-tracker').runSyncProbed; } catch { /* optional */ }
  try {
    const sessions = _staleSessionMessageCandidates(limit);

    let total = 0;
    for (const s of sessions) {
      const sid = s.ctm_session_id;
      const extract = () => refreshSessionMessagesFromConversation(sid);
      total += _runSyncProbed
        ? _runSyncProbed('db:backfillRewrite', extract, { context: () => ({ sid: String(sid).slice(0, 8) }) })
        : extract();
      await ploadScrollback._yieldToEventLoop();
    }
    if (total > 0) console.log(`[db] Message backfill: extracted ${total} messages from ${sessions.length} sessions`);
    return total;
  } catch (e) {
    console.error('[db] Message backfill error:', e.message);
    return 0;
  }
}

// Keyword message search. Primary index is the faithful per-message store's FTS
// (session_message_rows_fts); the legacy session_messages_fts is unioned in only while it still
// exists (covers any session not yet backfilled into rows). Hits are de-duped by
// (session_id, message_index) — a migrated session appears in both indexes during the transition —
// keeping the better (lower) FTS rank. Once session_messages is retired this is rows-only.
function ftsSearchMessages(query, limit = 50, options = {}) {
  if (writeLock._tableExists('conversation_text_items_v2')) {
    try {
      return S.conversationStoreV2.searchConversationItemsV2(syncOutbox.getDb(), {
        query,
        limit,
        joiner: options.joiner,
      })
        .map((item) => ({
          session_id: item.sessionId,
          role: item.kind === 'user_prompt' ? 'user' : 'assistant',
          kind: item.kind,
          stable_key: item.stableKey,
          turn_id: item.turnId,
          h_content: ploadScrollback._messageSearchSnippet(item.text, query),
          content_length: item.text.length,
        }));
    } catch (error) {
      syncOutbox._reportDbError('conversation-v2-search', error);
      return [];
    }
  }
  const hasRows = ploadScrollback._hasFtsTable('session_message_rows_fts');
  const hasLegacy = ploadScrollback._hasFtsTable('session_messages_fts');
  if (!hasRows && !hasLegacy) return [];
  try {
    const { expandQueryFuzzy } = require('../../fuzzy-utils');
    const { ftsQuery } = expandQueryFuzzy(query, options);
    if (!ftsQuery) return [];
    const db = syncOutbox.getDb();
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    // session_id+message_index → best hit. Rank order is per-index; we keep the row with the
    // lower rank value (FTS rank is ascending = better) and fall back to insertion order.
    const byKey = new Map();
    const consume = (rows, rankBase) => {
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const key = `${r.session_id}\0${r.role}\0${String(r.text != null ? r.text : r.content || '').normalize('NFKC')}`;
        const score = rankBase + i; // preserve per-index rank order, prefer rows-index (rankBase 0)
        const prev = byKey.get(key);
        if (!prev || score < prev.score) {
          byKey.set(key, {
            score,
            hit: {
              session_id: r.session_id,
              role: r.role,
              message_index: r.message_index,
              h_content: ploadScrollback._messageSearchSnippet(r.text != null ? r.text : r.content, query),
              content_length: String((r.text != null ? r.text : r.content) || '').length,
            },
          });
        }
      }
    };

    // Each index is guarded independently: if the legacy table was dropped mid-process (retirement)
    // and the cached _hasFtsTable is stale, its query throws — that must NOT discard the rows hits.
    const queryIndex = (sql, rankBase) => {
      try { consume(db.prepare(sql).all(ftsQuery, lim), rankBase); }
      catch (e) {
        if (!String(e.message).includes('no such table')) console.error('[db] Message FTS search error:', e.message);
      }
    };
    if (hasRows) {
      queryIndex(`
        SELECT r.ctm_session_id AS session_id, r.role, r.message_index, r.text
        FROM session_message_rows_fts fts
        JOIN session_message_rows r ON r.id = fts.rowid
        WHERE session_message_rows_fts MATCH ? ORDER BY fts.rank LIMIT ?
      `, 0); // rows-index preferred
    }
    if (hasLegacy) {
      queryIndex(`
        SELECT sm.ctm_session_id AS session_id, sm.role, sm.message_index, sm.content
        FROM session_messages_fts fts
        JOIN session_messages sm ON sm.id = fts.rowid
        WHERE session_messages_fts MATCH ? ORDER BY fts.rank LIMIT ?
      `, 1_000_000); // legacy only fills gaps (sessions not yet in rows)
    }

    return [...byKey.values()].sort((a, b) => a.score - b.score).slice(0, lim).map(v => v.hit);
  } catch (e) {
    if (!e.message.includes('no such table')) console.error('[db] Message FTS search error:', e.message);
    return [];
  }
}
exports._defaultSessionTurnStart = _defaultSessionTurnStart;
exports.getSessionMessagesTurnPage = getSessionMessagesTurnPage;
exports.runContentRowsBackfillSweep = runContentRowsBackfillSweep;
exports.getSessionRowsStatus = getSessionRowsStatus;
exports.retireLegacyStores = retireLegacyStores;
exports._messageFreshnessStatsForId = _messageFreshnessStatsForId;
exports.getSessionMessageIndexFreshness = getSessionMessageIndexFreshness;
exports.getSessionRowRegistryFreshness = getSessionRowRegistryFreshness;
exports.getSessionUserPromptFreshness = getSessionUserPromptFreshness;
exports._sessionRowsSearchableStats = _sessionRowsSearchableStats;
exports._legacySessionMessagesStats = _legacySessionMessagesStats;
exports._legacySessionMessagesNeedRefresh = _legacySessionMessagesNeedRefresh;
exports._staleSessionMessageCandidates = _staleSessionMessageCandidates;
exports.refreshSessionMessagesFromConversation = refreshSessionMessagesFromConversation;
exports.extractSessionMessagesAsync = extractSessionMessagesAsync;
exports.backfillSessionMessages = backfillSessionMessages;
exports.backfillSessionMessagesAsync = backfillSessionMessagesAsync;
exports.ftsSearchMessages = ftsSearchMessages;
