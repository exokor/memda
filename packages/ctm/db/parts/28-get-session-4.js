const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const recordSync = require('./14-record-sync');
const normalizeReview = require('./19-normalize-review');
const updateStartup = require('./20-update-startup');
const getSession3 = require('./25-get-session-3');
const pupsertSession = require('./26-upsert-session');
const { titleRankSql, resolveTitleView } = require('../../lib/session-title/policy');



// Point read of just title_source, for the one call site
// (lib/coding-agent-models.js's on-thread tier-3 live-label writer) that needs to know
// whether an existing title is a tier-2 provider_title BEFORE overwriting it, without
// widening getSessionTitleNew/getSessionTitlesByIds' existing return shape (both have
// callers that deepEqual-assert the exact {title,userRenamed} shape today). Same
// ctm_session_id alias resolution as getSessionTitleNew — an agent_session_id id
// resolves through to its ctm row's title_source.
function getSessionTitleSourceById(id) {
  const d = writeLock.getDomainDb('core');
  let row = d.prepare('SELECT title_source FROM ctm_sessions WHERE id = ?').get(id);
  if (!row) {
    const agent = d.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(id);
    if (agent && agent.ctm_session_id) {
      row = d.prepare('SELECT title_source FROM ctm_sessions WHERE id = ?').get(agent.ctm_session_id);
    }
  }
  return row ? (row.title_source || '') : '';
}

function getSessionTitleNew(id) {
  // Check ctm_sessions directly
  let row = writeLock.getDomainDb('core').prepare('SELECT title, user_renamed, title_source FROM ctm_sessions WHERE id = ?').get(id);
  if (!row) {
    // Maybe id is an agent_session_id
    const agent = writeLock.getDomainDb('core').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(id);
    if (agent && agent.ctm_session_id) {
      row = writeLock.getDomainDb('core').prepare('SELECT title, user_renamed, title_source FROM ctm_sessions WHERE id = ?').get(agent.ctm_session_id);
    }
  }
  // `titleSource` travels beside `userRenamed` so the launch `-n` seed can rank a program
  // (rank 40) row without the legacy flag.
  return row && row.title ? { title: row.title, userRenamed: !!row.user_renamed, titleSource: row.title_source || '' } : null;
}

// --- Session Titles (legacy session_titles table removed — all data lives in sessions table) ---
// Kept as thin wrappers redirecting to the sessions-table functions for any lingering callers.
function getSessionTitle(sessionId) { return getSessionTitleNew(sessionId); }
function isSessionUserRenamed(sessionId) {
  const info = getSessionTitleNew(sessionId);
  return info ? info.userRenamed : false;
}

// Batch form of getSessionTitleNew: resolve titles for many ids in TWO queries instead of N point
// reads, so a per-session gather loop (e.g. model-sync) doesn't block the main loop. Returns a
// Map<id,{title,userRenamed,titleSource}> keyed by the ORIGINAL input id; ids with no title are omitted
// (a miss is `map.get(id) === undefined`, parity with getSessionTitleNew returning null). Precedence
// matches getSessionTitleNew EXACTLY: a direct ctm_sessions row wins — and a titleless direct row
// resolves to a miss WITHOUT falling through to the agent-session-id alias (getSessionTitleNew only
// tries the alias when no ctm row exists for the id). The entry shape is getSessionTitleNew's —
// `titleSource` travels beside `userRenamed` so a rank-40 program row needs no legacy flag.
function getSessionTitlesByIds(ids) {
  const out = new Map();
  const list = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '')).filter(Boolean)));
  if (list.length === 0) return out;
  const db = writeLock.getDomainDb('core');
  const ph = list.map(() => '?').join(',');
  const directRows = db.prepare(`SELECT id, title, user_renamed, title_source FROM ctm_sessions WHERE id IN (${ph})`).all(...list);
  const directById = new Map(directRows.map((r) => [String(r.id), r]));
  // Only ids with NO ctm row at all fall through to the agent_session_id alias.
  const unresolved = list.filter((id) => !directById.has(id));
  let aliasByAgentId = new Map();
  if (unresolved.length) {
    const aph = unresolved.map(() => '?').join(',');
    const aliasRows = db.prepare(
      `SELECT a.agent_session_id AS aid, c.title AS title, c.user_renamed AS user_renamed, c.title_source AS title_source
         FROM agent_sessions a JOIN ctm_sessions c ON c.id = a.ctm_session_id
        WHERE a.agent_session_id IN (${aph})`
    ).all(...unresolved);
    aliasByAgentId = new Map(aliasRows.map((r) => [String(r.aid), r]));
  }
  for (const id of list) {
    if (directById.has(id)) {
      const direct = directById.get(id);
      if (direct && direct.title) out.set(id, { title: direct.title, userRenamed: !!direct.user_renamed, titleSource: direct.title_source || '' });
      continue; // titleless direct row → miss, no alias (matches getSessionTitleNew)
    }
    const alias = aliasByAgentId.get(id);
    if (alias && alias.title) out.set(id, { title: alias.title, userRenamed: !!alias.user_renamed, titleSource: alias.title_source || '' });
  }
  return out;
}

function getSessionDisplayTitleInfo(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const d = writeLock.getDomainDb('core');
  // The agent_sessions subquery is FILTERED to the target ctm session id before the
  // window function runs. Without `WHERE ctm_session_id = ?` the ROW_NUMBER() OVER
  // (PARTITION BY ...) materialized the entire agent_sessions table (full SCAN + temp
  // b-tree) on EVERY call (~4.8ms), and the restore storm calls this thousands of times
  // via broadcastSessionList → _activeSessionTitlePayload — 34s of synchronous .get() on
  // the main loop at boot (the #1 boot freeze, profiled). Filtered, it's an indexed
  // SEARCH (~0.04ms, 119× faster). The id binds twice: subquery filter, then outer WHERE.
  const rowForCtmId = (ctmId) => d.prepare(`
    SELECT
      c.id,
      c.title,
      c.user_renamed,
      c.title_source,
      c.title_status,
      c.title_status_reason,
      c.title_updated_at,
      COALESCE(a.rename_name, '') as rename_name,
      COALESCE(a.first_message, '') as first_message,
      COALESCE(a.last_user_content, '') as last_user_content,
      COALESCE(a.first_assistant_text, '') as first_assistant_text
    FROM ctm_sessions c
    LEFT JOIN (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY ctm_session_id
        ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
          updated_at DESC,
          created_at DESC
      ) as rn
      FROM agent_sessions
      WHERE ctm_session_id = ?
    ) a ON a.ctm_session_id = c.id AND a.rn = 1
    WHERE c.id = ?
    LIMIT 1
  `).get(ctmId, ctmId);

  let row = rowForCtmId(cleanId);
  if (!row) {
    const agent = d.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(cleanId);
    if (agent && agent.ctm_session_id) row = rowForCtmId(agent.ctm_session_id);
  }
  if (!row) return null;
  // The row as stored. Title provenance (userRenamed/titleSource/…) is read from
  // ctm_sessions only — a user-looking startup_tasks.label is never inferred here
  // (store provenance with the value, never infer it).
  // The one resolver produces `titleView`; the legacy fields are derived from it.
  const titleView = resolveTitleView(row);
  return {
    ctmSessionId: row.id,
    titleView,
    title: row.title || '',
    aiTitle: row.user_renamed ? '' : (row.title || ''),
    displayTitle: titleView.text || '',
    userRenamed: !!row.user_renamed,
    titleSource: row.title_source || '',
    titleStatus: row.title_status || '',
    titleStatusReason: row.title_status_reason || '',
    titleUpdatedAt: row.title_updated_at || '',
    renameName: row.rename_name || '',
  };
}

function _normalizeTitleCompare(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function _titleLooksLikePromptFallback(title, prompt) {
  const t = _normalizeTitleCompare(title);
  const p = _normalizeTitleCompare(prompt);
  if (!t || !p) return false;
  if (p.startsWith(t)) return true;
  if (t.startsWith(p.slice(0, Math.min(p.length, 80)))) return true;
  return false;
}

function _titleLooksLikePromptCommand(title) {
  return /^[/$][a-z0-9_-]+(?:\s|$)/i.test(String(title || '').trim());
}

// How recently a row must have been TOUCHED to be re-examined for a stale
// `user_msg_count` even after its `first_message` is already filled. Sized to the sessions the owner is
// actually working in (the 30 s metadata sync rewrites `modified_at` while a session is live, so an
// active row never falls out), not to the backlog — the boot repair and the two `first_message` arms
// still cover everything older.
const DERIVED_REPAIR_RECENCY_MS = 30 * 60 * 1000;

// The ceiling on how many candidate rows the
// `scope: 'recent'` read of `repairCodexSessionMetadataFromConversations` may READ in one tick. The
// periodic session-metadata-repair job (lib/session-title/derived-metadata-repair-job.js) only needs the
// rows it can act on, and the default three-arm read has NO LIMIT, so every tick re-read the whole boot
// backlog —
// measured on a busy box: the already-repaired / prompt-less backlog was re-scanned every 60 s, holding
// the base DB-owner writer for tens of seconds per tick; the phone's device-token writes (30 s budget,
// also writer=base) queued behind it and many expired per hour after a boot. The 30-min recency
// window (the only arm the job actually needs — a session created after boot, or an ACTIVE session's
// new prompts) held a small number of rows. 400 bounds a burst while leaving the window ample headroom; the
// loop's own `limit` still caps the WRITES at 200, so this read-side ceiling never raises the write
// work.
const DERIVED_REPAIR_RECENT_SCAN_CEILING = 400;

/**
 * The store's visible-human-turn counter, as its own named helper (it was
 * inline in `repairCodexSessionMetadataFromConversations`; the extraction is what keeps that
 * function under the file-size budget — no logic changed).
 *
 * Same predicate as the `firstUserMessage` lookup below, counted instead of limited:
 * `user_msg_count` is a DERIVED cache, and the auto-title read (lib/session-title/candidates.js)
 * gates on `user_msg_count >= 1`, so a row whose count is still 0 is invisible to it even after
 * `first_message` landed. The v2 store's `provenance IN ('human','')` is the rule (an unstamped
 * row is the owner's; the machine stamps — peer / task_notification / harness_context / subagent —
 * are not), and `visible = 1` is the placement verdict. The legacy `session_message_rows` fallback
 * predates the provenance column entirely, so its rows are all the owner's.
 *
 * @param {object} firehoseDb the FIREHOSE domain handle (the store is a different file than core)
 * @param {boolean} hasV2History false on a pre-v23 install, which reads the legacy row store
 * @returns {(sessionId:string) => number} a bounded single-row COUNT per session id
 */
function _storeTurnCounter(firehoseDb, hasV2History) {
  const stmt = hasV2History
    ? firehoseDb.prepare(`
      SELECT COUNT(*) AS c
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=?
         AND i.kind='user_prompt'
         AND i.provenance IN ('human','')
         AND p.visible=1
         AND i.text!=''
    `)
    : firehoseDb.prepare(`
      SELECT COUNT(*) AS c
        FROM session_message_rows
       WHERE ctm_session_id=?
         AND role='user'
         AND text!=''
    `);
  return (sessionId) => Number(stmt.get(sessionId)?.c || 0);
}

/**
 * The count `repairCodexSessionMetadataFromConversations` writes for one candidate —
 * the store's own visible human turns, never below the row's existing count (the UPDATE is already
 * a max-guard, so passing the store count can only RAISE it). Identical for both arms: the store is
 * the authority for this cache, and the drift rule needs the true number, not the create path's 0.
 *
 * `ctm_session_id` and `agent_session_id` are both looked up because the store is keyed by CTM id
 * while an imported row can be keyed by the agent id — same COALESCE precedence as the original.
 */
function _effectiveUserMsgCount(cand, storeUserTurns) {
  return Math.max(Number(cand.conversation_user_msg_count || 0), Number(storeUserTurns) || 0);
}

/**
 * The candidate read of
 * `repairCodexSessionMetadataFromConversations`, extracted to its own named helper — like
 * `_storeTurnCounter` above, the extraction is what keeps that function inside its function-size budget.
 *
 * `scope: 'all'` (default) — the THREE ARMS HEAD had: the widening (ANY provider whose
 * `agent_sessions.first_message` is empty while Conversation Store v2 holds a human prompt — a
 * CTM-created claude session), the codex stale-provider-alias arm, and the ACTIVE arm (any row
 * touched inside DERIVED_REPAIR_RECENCY_MS). `scope: 'recent'` — ONLY the recency arm, with a SQL
 * `LIMIT` of DERIVED_REPAIR_RECENT_SCAN_CEILING, so the periodic repair tick reads just the rows it can
 * act on instead of re-scanning the whole boot backlog (arms (a)/(b)) every 60 s — see
 * DERIVED_REPAIR_RECENT_SCAN_CEILING for the measurement.
 *
 * Both scopes ORDER BY the same recency key: without an order the scan returned rows in table order, so
 * a brand-new session waited behind the imported backlog (a new session must be titled on the next
 * tick). `scope: 'all'` deliberately has NO `LIMIT` — the store gate is the JS
 * `conversationFirstMessage === ''` check in the caller (Conversation Store v2 is a different FILE, so
 * it cannot join), and a LIMIT before that gate starves the codex arm the same way it
 * does for candidates.js: measured on a dev instance, most of the newest candidates had no
 * visible human prompt, so a `LIMIT` left very few updates and dropped most of the codex rows.
 * The caller's loop already bounds the work at `cap` updates, which is the bound HEAD had.
 *
 * WHY THE RECENCY ARM EXISTS. The two `first_message` arms stop covering a row the
 * moment that column is filled, so its `user_msg_count` froze at the value the first repair wrote and
 * never followed new prompts (the drift rule reads that count: `user_msg_count >= max(2n, n+4)`). The
 * live lanes cannot fill it either: the jsonl-reconciliation job's EXISTING-file branch
 * (lib/session-jobs.js `refreshExistingMetadata`) sends only file_size/modified_at, and the parse's own
 * firstMessage/userMsgCount are used only for a file the scan has never seen — a CTM-created session is
 * claimed by its tab before the scan gets there. So the counts of every session the owner is USING are
 * refreshed here, from the store, on the tick. The window is a RECENCY filter: an active row keeps
 * re-entering it because agent_sessions.modified_at is rewritten by the 30 s metadata sync.
 * `datetime()` normalises the two stored timestamp shapes ('YYYY-MM-DDTHH:MM:SS.sssZ' and
 * 'YYYY-MM-DD HH:MM:SS'); an unparseable one yields NULL and drops out of THIS arm.
 *
 * @param {object} d the CORE handle
 * @param {string} scope 'all' (three arms) or 'recent' (recency arm only, LIMIT-ed)
 * @param {string} recentCutoff the ISO cutoff for the recency arm
 * @returns {Array<object>} candidate rows, newest-touched first
 */
function _derivedRepairCandidateRows(d, scope, recentCutoff) {
  const recentOnly = String(scope || 'all') === 'recent';
  const recencyArm = "datetime(COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at)) >= datetime(?)";
  const where = recentOnly
    ? recencyArm
    : "COALESCE(a.first_message, '') = ''"
      + " OR lower(COALESCE(NULLIF(a.provider, ''), c.provider, '')) = 'codex'"
      + ` OR ${recencyArm}`;
  const statement = `
    SELECT
      c.id AS ctm_session_id,
      c.title,
      c.user_renamed,
      a.agent_session_id,
      a.first_message AS agent_first_message,
      COALESCE(a.user_msg_count, 0) AS conversation_user_msg_count
    FROM ctm_sessions c
    JOIN agent_sessions a ON a.ctm_session_id = c.id
    WHERE ${where}
    ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC${recentOnly ? '\n    LIMIT ?' : ''}
  `;
  return recentOnly
    ? d.prepare(statement).all(recentCutoff, DERIVED_REPAIR_RECENT_SCAN_CEILING)
    : d.prepare(statement).all(recentCutoff);
}

/**
 * The tick's time accounting, shared by the repair below.
 * `process.hrtime.bigint()` is monotonic, so a wall-clock step cannot make a slow tick look instant.
 */
function _elapsedMsSince(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/** The report's timing fields round to 0.1 ms — sub-tick noise is not evidence about a 30–81 s hold. */
function _msTenths(ms) {
  return Math.round(Number(ms) * 10) / 10;
}

/**
 * Repair rows whose `agent_sessions` metadata has drifted from the conversation store.
 * The faithful session_message_rows store is the conversation authority.
 *
 * THREE ARMS (`scope: 'all'`, the default): a codex stale-provider-alias overwrite, the widening —
 * ANY provider whose `agent_sessions.first_message` is empty while Conversation Store v2 holds a human
 * prompt (a CTM-created claude session) — and the ACTIVE arm, which re-examines any recently touched
 * row for a stale `user_msg_count`. The name is legacy; nothing in the body is codex-specific.
 *
 * `scope: 'recent'` narrows the CANDIDATE READ to the ACTIVE arm only (still bounded by `limit`
 * writes), which is what the periodic session-metadata-repair tick needs: the two backlog arms re-scan
 * the same already-repaired / prompt-less rows every minute and hold the base writer.
 * Boot repair and `GET /api/sessions?rescan=1` keep the default.
 *
 * User-renamed titles are preserved. Prompt-derived auto titles are cleared so
 * display falls back to the real first message and AI title generation can run
 * again with an observable status.
 *
 * `budgetMs` and the tick's own time accounting. `scope` bounds the
 * candidate READ; it does not bound the TICK. A read-only probe on a quiet box measured the op in
 * about a second, yet the SAME op ran for tens of seconds in production on a host under heavy load.
 * Per-lookup cost there is far above the quiet probe and the
 * cause is not established, so the loop is bounded by TIME as well as rows: with `budgetMs > 0` it
 * stops collecting once `elapsed >= budgetMs` and still writes the rows it has. Recency order means a
 * stopped tick only defers the OLDEST in-window rows to the next tick — a new session and an active
 * session are always among the newest, so the job's two targets are never starved by the budget.
 * `budgetMs` defaults to 0 (no budget), so boot repair, `?rescan=1` and every `scope: 'all'` caller
 * stay byte-identical. Every call returns `budgetExhausted` and `timing: { selectMs, lookupMs, writeMs }`
 * (each rounded to 0.1 ms), so the next slow tick names its own cost centre rather than leaving the
 * cause to be guessed.
 */
function repairCodexSessionMetadataFromConversations({ dryRun = false, limit = 500, recentMs = DERIVED_REPAIR_RECENCY_MS, scope = 'all', budgetMs = 0 } = {}) {
  const startedAt = process.hrtime.bigint();
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : 0;
  // CROSS-DOMAIN. The candidate join (ctm_sessions x agent_sessions) and every UPDATE below
  // are CORE, but `conversation_first_message` comes from Conversation Store v2 (with a fallback for
  // pre-v23 fixtures), which is FIREHOSE. Post-flip those live in different files, and a
  // single SQL statement cannot span them (ATTACH is not an option on a write connection:
  // in WAL mode SQLite cannot atomically commit across attached files). So the
  // one statement is split: the core join runs on the core handle, the first-user-message
  // lookup runs on the firehose handle, and the original WHERE is applied in JS. Flag-off /
  // pre-flip both handles are getDb(), so this stays behaviourally identical.
  const d = writeLock.getDomainDb('core');
  const firehoseDb = writeLock.getDomainDb('firehose');
  const tableExists = (tableName) => !!firehoseDb.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
  ).get(tableName);
  const hasV2History = tableExists('conversation_text_items_v2')
    && tableExists('conversation_item_placement_v2');
  const hasLegacyRows = tableExists('session_message_rows');
  if (!hasV2History && !hasLegacyRows) {
    // `timing` and `budgetExhausted` are part of the report for EVERY call, so a caller never has
    // to branch on the shape.
    return {
      checked: 0,
      repaired: 0,
      titlesCleared: 0,
      scanned: 0,
      budgetExhausted: false,
      timing: { selectMs: _msTenths(_elapsedMsSince(startedAt)), lookupMs: 0, writeMs: 0 },
      rows: [],
    };
  }
  const hasTitleStatus = writeLock._tableHasColumn('ctm_sessions', 'title_status');
  const cap = Math.max(1, Number(limit) || 500);
  // The candidate read (three arms by default; the recency arm alone for `scope: 'recent'`) and its
  // full rationale live in `_derivedRepairCandidateRows` above.
  const recentCutoff = new Date(Date.now() - Math.max(0, Number(recentMs) || 0)).toISOString();
  const selectStartedAt = process.hrtime.bigint();
  const candidates = _derivedRepairCandidateRows(d, scope, recentCutoff);
  const selectMs = _elapsedMsSince(selectStartedAt);
  const firstUserMessage = hasV2History
    ? firehoseDb.prepare(`
      SELECT i.text
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=?
         AND i.kind='user_prompt'
         -- Only a user PROMPT row the store did not stamp as machine-origin is the
         -- owner's first message. The empty string is the column's own DEFAULT (an unstamped row),
         -- which the store treats as the owner's; the later provenance stamps (peer / task_notification /
         -- harness_context / subagent / ...) are excluded, exactly as in lib/session-search-query.js
         -- and lib/canonical-conversations-query.js. Without this a session note could become the
         -- session's DURABLE agent_sessions.first_message. The legacy session_message_rows fallback
         -- below predates the column entirely (its rows are all the owner's) and keeps its shape.
         AND i.provenance IN ('human','')
         AND p.visible=1
         AND i.text!=''
       ORDER BY p.position_key
       LIMIT 1
    `)
    : firehoseDb.prepare(`
      SELECT text
        FROM session_message_rows
       WHERE ctm_session_id=?
         AND role='user'
         AND text!=''
       ORDER BY message_index
       LIMIT 1
    `);
  // The count half of the same predicate now lives in `_storeTurnCounter` above (the
  // extraction that keeps this function inside its file-size budget); the `first_message` half stays
  // here because it reads `p.position_key` for the OLDEST visible row.
  const storeTurnCount = _storeTurnCounter(firehoseDb, hasV2History);
  const rows = [];
  let budgetExhausted = false;
  const lookupStartedAt = process.hrtime.bigint();
  for (const cand of candidates) {
    if (rows.length >= cap) break;
    // The TIME bound, checked before each candidate. What is already collected is still written —
    // recency DESC means a stopped tick only defers the OLDEST in-window rows to the next one.
    if (budget > 0 && _elapsedMsSince(startedAt) >= budget) {
      budgetExhausted = true;
      break;
    }
    // COALESCE(by ctm_session_id, by agent_session_id) — same precedence as the original.
    const conversationFirstMessage = String(
      firstUserMessage.get(cand.ctm_session_id)?.text
      || firstUserMessage.get(cand.agent_session_id)?.text
      || '',
    );
    if (conversationFirstMessage === '') continue;
    // The store's visible human turns, read ONCE per candidate and used by both
    // halves — the `first_message` comparison and the count below. (an earlier pass computed it only for a row
    // with an EMPTY first_message, which is what froze the count once that column was filled.)
    const storeUserTurns = Math.max(storeTurnCount(cand.ctm_session_id), storeTurnCount(cand.agent_session_id));
    const title = String(cand.title || '');
    const staleAliasTitle = !cand.user_renamed
      && title !== ''
      && title !== conversationFirstMessage
      && (title.startsWith('$') || title.startsWith('/'));
    const agentFirstMessageStale = String(cand.agent_first_message || '') !== conversationFirstMessage;
    // The store has moved on since this row's count was last written. The count is only ever
    // RAISED (the UPDATE below is a max-guard), so a stale-low count is the only direction that writes.
    const countStale = storeUserTurns > Number(cand.conversation_user_msg_count || 0);
    if (!agentFirstMessageStale && !staleAliasTitle && !countStale) continue;
    rows.push({
      ...cand,
      conversation_first_message: conversationFirstMessage,
      // The count the UPDATE below passes (see `_effectiveUserMsgCount`).
      effective_user_msg_count: _effectiveUserMsgCount(cand, storeUserTurns),
    });
  }
  const lookupMs = _elapsedMsSince(lookupStartedAt);

  const updates = [];
  for (const row of rows) {
    const shouldClearTitle = !row.user_renamed && row.title && (
      _titleLooksLikePromptFallback(row.title, row.agent_first_message)
      || _titleLooksLikePromptFallback(row.title, row.conversation_first_message)
      || _titleLooksLikePromptCommand(row.title)
    );
    updates.push({ ...row, shouldClearTitle });
  }

  let writeMs = 0;
  if (!dryRun && updates.length > 0) {
    const writeStartedAt = process.hrtime.bigint();
    const updateAgent = d.prepare(`
      UPDATE agent_sessions SET
        first_message = ?,
        user_msg_count = CASE WHEN ? > COALESCE(user_msg_count, 0) THEN ? ELSE COALESCE(user_msg_count, 0) END,
        updated_at = datetime('now')
      WHERE agent_session_id = ?
    `);
    const clearTitle = hasTitleStatus
      ? d.prepare(`
        UPDATE ctm_sessions SET
          title = '',
          title_source = 'repair',
          title_status = 'needs_generation',
          title_status_reason = 'stale_alias_mismatch',
          title_updated_at = ?,
          updated_at = datetime('now')
        WHERE id = ? AND ${titleRankSql('ctm_sessions')} <= 20
      `)
      : d.prepare(`
        UPDATE ctm_sessions SET
          title = '',
          updated_at = datetime('now')
        WHERE id = ? AND COALESCE(user_renamed, 0) = 0
      `);
    const markRepaired = hasTitleStatus
      ? d.prepare(`
        UPDATE ctm_sessions SET
          title_source = CASE WHEN COALESCE(title_source, '') = '' THEN 'repair' ELSE title_source END,
          title_status = CASE WHEN COALESCE(title_status, '') = '' THEN 'repaired' ELSE title_status END,
          title_status_reason = CASE WHEN COALESCE(title_status_reason, '') = '' THEN 'first_message_backfilled' ELSE title_status_reason END,
          title_updated_at = COALESCE(title_updated_at, ?),
          updated_at = datetime('now')
        WHERE id = ?
      `)
      : null;
    const txn = d.transaction(() => {
      const now = new Date().toISOString();
      for (const row of updates) {
        updateAgent.run(row.conversation_first_message || '', row.effective_user_msg_count, row.effective_user_msg_count, row.agent_session_id);
        if (row.shouldClearTitle) {
          if (hasTitleStatus) clearTitle.run(now, row.ctm_session_id);
          else clearTitle.run(row.ctm_session_id);
        } else if (markRepaired) {
          markRepaired.run(now, row.ctm_session_id);
        }
      }
    });
    txn();
    recordSync.flushWal();
    writeMs = _elapsedMsSince(writeStartedAt);
  }

  return {
    checked: rows.length,
    repaired: updates.length,
    titlesCleared: updates.filter(r => r.shouldClearTitle).length,
    // Candidate rows READ (before the JS store gate), so a caller can see the read-side bound the
    // `scope: 'recent'` LIMIT imposes — distinct from `checked`, the rows that survived the gate.
    scanned: candidates.length,
    // True only when the TIME budget stopped the loop (never on the default `budgetMs: 0` path).
    budgetExhausted,
    // Where THIS tick's time went, rounded to 0.1 ms — the record the next slow tick needs.
    timing: {
      selectMs: _msTenths(selectMs),
      lookupMs: _msTenths(lookupMs),
      writeMs: _msTenths(writeMs),
    },
    rows: updates.map(r => ({
      ctm_session_id: r.ctm_session_id,
      agent_session_id: r.agent_session_id,
      titleCleared: r.shouldClearTitle,
    })),
  };
}

function _newerTimestamp(a, b) {
  const aMs = Date.parse(String(a || ''));
  const bMs = Date.parse(String(b || ''));
  if (!Number.isFinite(aMs)) return b || '';
  if (!Number.isFinite(bMs)) return a || '';
  return aMs >= bMs ? a : b;
}

function _mergeCodexAgentRow(existing, stale, canonicalId) {
  const resumeAlias = syncOutbox._codexResumeAlias(existing?.provider_resume_id, canonicalId)
    || syncOutbox._codexResumeAlias(stale?.provider_resume_id, canonicalId)
    || syncOutbox._codexResumeAlias(stale?.agent_session_id, canonicalId);
  return {
    ctm_session_id: existing?.ctm_session_id || stale?.ctm_session_id || '',
    provider_resume_id: resumeAlias,
    project_path: existing?.project_path || stale?.project_path || '',
    jsonl_path: existing?.jsonl_path || stale?.jsonl_path || '',
    first_message: existing?.first_message || stale?.first_message || '',
    file_size: Math.max(Number(existing?.file_size || 0), Number(stale?.file_size || 0)),
    modified_at: _newerTimestamp(existing?.modified_at, stale?.modified_at),
    hostname: existing?.hostname || stale?.hostname || '',
    model: existing?.model || stale?.model || '',
    git_branch: existing?.git_branch || stale?.git_branch || '',
    user_msg_count: Math.max(Number(existing?.user_msg_count || 0), Number(stale?.user_msg_count || 0)),
    slug: existing?.slug || stale?.slug || '',
  };
}

function repairCodexRolloutAgentIdentities({ dryRun = false, limit = 1000 } = {}) {
  const d = writeLock.getDomainDb('core');
  const candidates = d.prepare(`
    SELECT *
    FROM agent_sessions
    WHERE jsonl_path LIKE '%rollout-%.jsonl%'
    ORDER BY
      CASE
        WHEN COALESCE(provider, '') != 'codex' THEN 0
        WHEN agent_session_id LIKE 'rollout-%' THEN 0
        WHEN provider_resume_id LIKE 'rollout-%' THEN 0
        ELSE 1
      END,
      updated_at DESC,
      modified_at DESC
    LIMIT ?
  `).all(Math.max(1, Number(limit) || 1000));

  const repairs = [];
  for (const row of candidates) {
    const canonicalId = syncOutbox._codexFileAgentSessionId(row.jsonl_path);
    if (!canonicalId) continue;
    const provider = S.normalizeAgentType(row.provider || '') || String(row.provider || '').toLowerCase();
    if (row.agent_session_id === canonicalId && provider === 'codex') continue;
    repairs.push({ ...row, canonicalId, provider });
  }

  if (!dryRun && repairs.length > 0) {
    const selectAgent = d.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?');
    const updateCanonical = d.prepare(`
      UPDATE agent_sessions SET
        ctm_session_id = COALESCE(NULLIF(?, ''), ctm_session_id),
        provider = 'codex',
        provider_resume_id = ?,
        project_path = COALESCE(NULLIF(?, ''), project_path),
        jsonl_path = COALESCE(NULLIF(?, ''), jsonl_path),
        first_message = COALESCE(NULLIF(?, ''), first_message),
        file_size = CASE WHEN ? > COALESCE(file_size, 0) THEN ? ELSE COALESCE(file_size, 0) END,
        modified_at = COALESCE(NULLIF(?, ''), modified_at),
        hostname = COALESCE(NULLIF(?, ''), hostname),
        model = COALESCE(NULLIF(?, ''), model),
        git_branch = COALESCE(NULLIF(?, ''), git_branch),
        user_msg_count = CASE WHEN ? > COALESCE(user_msg_count, 0) THEN ? ELSE COALESCE(user_msg_count, 0) END,
        slug = COALESCE(NULLIF(?, ''), slug),
        updated_at = datetime('now')
      WHERE agent_session_id = ?
    `);
    const updateInPlace = d.prepare(`
      UPDATE agent_sessions SET
        agent_session_id = ?,
        provider = 'codex',
        provider_resume_id = ?,
        updated_at = datetime('now')
      WHERE agent_session_id = ?
    `);
    const deleteStale = d.prepare('DELETE FROM agent_sessions WHERE agent_session_id = ?');
    const updateCtmProvider = d.prepare(`
      UPDATE ctm_sessions
      SET provider = 'codex', updated_at = datetime('now')
      WHERE id = ? AND COALESCE(provider, '') != 'codex'
    `);

    const txn = d.transaction(() => {
      for (const row of repairs) {
        const canonical = selectAgent.get(row.canonicalId);
        if (canonical && canonical.agent_session_id !== row.agent_session_id) {
          const merged = _mergeCodexAgentRow(canonical, row, row.canonicalId);
          updateCanonical.run(
            merged.ctm_session_id,
            merged.provider_resume_id,
            merged.project_path,
            merged.jsonl_path,
            merged.first_message,
            merged.file_size,
            merged.file_size,
            merged.modified_at,
            merged.hostname,
            merged.model,
            merged.git_branch,
            merged.user_msg_count,
            merged.user_msg_count,
            merged.slug,
            row.canonicalId
          );
          deleteStale.run(row.agent_session_id);
        } else if (row.agent_session_id !== row.canonicalId) {
          const resumeAlias = syncOutbox._codexResumeAlias(row.provider_resume_id, row.canonicalId)
            || syncOutbox._codexResumeAlias(row.agent_session_id, row.canonicalId);
          updateInPlace.run(row.canonicalId, resumeAlias, row.agent_session_id);
        } else {
          updateCanonical.run(
            row.ctm_session_id || '',
            syncOutbox._codexResumeAlias(row.provider_resume_id, row.canonicalId),
            row.project_path || '',
            row.jsonl_path || '',
            row.first_message || '',
            Number(row.file_size || 0),
            Number(row.file_size || 0),
            row.modified_at || '',
            row.hostname || '',
            row.model || '',
            row.git_branch || '',
            Number(row.user_msg_count || 0),
            Number(row.user_msg_count || 0),
            row.slug || '',
            row.canonicalId
          );
        }
        if (row.ctm_session_id) updateCtmProvider.run(row.ctm_session_id);
      }
    });
    txn();
    recordSync.flushWal();
  }

  return {
    checked: candidates.length,
    repaired: repairs.length,
    rows: repairs.map(row => ({
      ctm_session_id: row.ctm_session_id,
      from_agent_session_id: row.agent_session_id,
      to_agent_session_id: row.canonicalId,
      provider: row.provider,
    })),
  };
}

/**
 * Get all session data in old-compatible format (for apiRecentSessions).
 * Returns merged ctm_sessions + agent_sessions rows.
 */
// The query body lives in lib/all-sessions-query.js so the read-pool worker can run
// the exact same logic on a read-only connection (keeping the ~700ms
// recent-sessions rebuild off the main event loop). Pass an explicit handle to run it
// against a different connection (e.g. a worker's read-only one).
function getAllSessionsData(d = writeLock.getDomainDb('core')) {
  return require('../../lib/all-sessions-query').queryAllSessionsData(d);
}

/**
 * Get all agent sessions for a given CTM session.
 */
function getAgentSessions(ctmSessionId) {
  return getSession3._orderedAgentSessionsForCtm(writeLock.getDomainDb('core'), ctmSessionId);
}

/**
 * Get a single agent session by its ID.
 */
function getAgentSession(agentSessionId) {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId) || null;
}

// Read-back for GET /api/sessions/:id/worker-status (lib/api/sessions.js) — the
// worker marker fields (agent_role, parent_agent_session_id) live on agent_sessions, keyed
// by ctm_session_id, not agent_session_id (getAgentSession above).
function getAgentSessionByCtmId(ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  return writeLock.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ?').get(id) || null;
}

// Worker_sessions is the ONE table a delegated worker's identity lives in --
// written only by lib/session-create/delegate-worker.js (createWorkerSession, inside the
// same transaction as its ctm_sessions/agent_sessions row) and, later, the two exit
// branches through one helper. Never written from the Codex thread-link paths.
//
// dbHandle lets a caller already inside a transaction (createSessionWithStartupTask
// above) reuse that SAME connection so the insert commits/rolls back atomically with the
// ctm_sessions/agent_sessions rows -- the identical dbHandle pattern upsertSession uses.
function insertWorkerSession(row, dbHandle) {
  const d = dbHandle || writeLock.dbFor('worker_sessions');
  const ctmSessionId = String(row?.ctm_session_id || '').trim();
  if (!ctmSessionId) throw new Error('insertWorkerSession: ctm_session_id is required');
  d.prepare(`
    INSERT INTO worker_sessions (
      ctm_session_id, parent_ctm_session_id, parent_input, agent, route_alias, model,
      report_path, created_at, launch_json, runtime_json, generation
    ) VALUES (@ctm_session_id, @parent_ctm_session_id, @parent_input, @agent, @route_alias,
      @model, @report_path, @created_at, @launch_json, @runtime_json, @generation)
  `).run({
    ctm_session_id: ctmSessionId,
    parent_ctm_session_id: String(row?.parent_ctm_session_id || ''),
    parent_input: String(row?.parent_input || ''),
    agent: String(row?.agent || ''),
    route_alias: String(row?.route_alias || ''),
    model: String(row?.model || ''),
    report_path: String(row?.report_path || ''),
    created_at: String(row?.created_at || new Date().toISOString()), launch_json: String(row?.launch_json || ''), runtime_json: String(row?.runtime_json || ''), generation: Number.isInteger(row?.generation) && row.generation > 0 ? row.generation : 1,
  });
}

/**
 * Atomically create the startup_tasks row + the ctm_sessions/agent_sessions
 * rows for a new session. Either both writes commit or neither does.
 *
 * Why: callers used to do `addStartupTask(...); upsertSession(...);` in two
 * separate try/catch blocks. If `upsertSession` threw E_CROSS_TAB_CLAIM (two
 * tabs racing for the same agent_session_id) the startup_task row had already
 * landed, leaving an orphan row pointing at no ctm_session — visible on the
 * next restart as a session that "doesn't exist" but has a startup task.
 *
 * Wrapping both in a single SQLite transaction makes the cross-tab failure
 * roll the startup_task back too. better-sqlite3 nests `upsertSession`'s own
 * transaction via SAVEPOINT, so both unwind together on throw — PROVIDED both
 * writes share the exact same connection object. Fix: this used to resolve `d` via
 * bare getDb(), which is the MAIN THREAD's base-file handle. This function is
 * called directly off the main thread (server.js's createSessionWithStartupTaskWithRetry
 * -> _detachOwnerMutation, never dispatched through the DAL/worker routing), so once
 * `core` flips, the base file's startup_tasks/ctm_sessions tables are renamed to
 * _retired_split__* and the insert throws `no such table: startup_tasks` — the root
 * cause of the silent-tab-loss incident this module investigates. Both
 * tables are core-domain, so getDomainDb('core') is the one handle that stays correct
 * both pre- and post-flip; passing it into upsertSession as `dbHandle` (rather than
 * letting upsertSession resolve its own) is what keeps the two writes on one
 * connection so the nested SAVEPOINT still spans both.
 */
function createSessionWithStartupTask(opts) {
  return require('../../lib/storage/session-create-transaction').createSessionTransaction({
    getCoreDb: () => writeLock.getDomainDb('core'), insertStartupTaskRow: normalizeReview._insertStartupTaskRow,
    upsertSession: pupsertSession.upsertSession, insertWorkerSession, leadTokenStore: S.sessionLeadTokenStore,
    // The routed lead's second owner row (`session_lead_route`), written by the same transaction as the
    // token row it rides with (lib/storage/session-create-transaction.js#writeDeferredOwnerRows).
    leadRouteStore: S.sessionLeadRouteStore,
    queueOriginStore: S.sessionQueueOriginStore, flushWal: recordSync.flushWal,
  })(opts);
}

function getWorkerSession(ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  return writeLock.dbFor('worker_sessions').prepare('SELECT * FROM worker_sessions WHERE ctm_session_id = ?').get(id) || null;
}

// The ONE provider transcript
// row for a routed worker. A worker can carry MORE THAN ONE agent_sessions row for the same
// ctm_session_id -- an empty placeholder (provider '', jsonl_path '') plus the real thread -- so
// getAgentSessionByCtmId (an unordered .get()) is ambiguous and must never be used here. Callers
// require length === 1 (0 rows and 2+ rows both refuse the read).
function listWorkerTranscriptRows(ctmSessionId, provider) {
  const id = String(ctmSessionId || '').trim();
  const p = String(provider || '').trim();
  if (!id || !p) return [];
  return writeLock.dbFor('agent_sessions').prepare(
    "SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ? AND provider = ? AND jsonl_path <> ''",
  ).all(id, p);
} function listWorkerSessionsByParent(leadCtmSessionId) { const id = String(leadCtmSessionId || '').trim(); if (!id) return []; return writeLock.dbFor('worker_sessions').prepare("SELECT * FROM worker_sessions WHERE parent_ctm_session_id = ? AND hidden_at = '' ORDER BY created_at ASC").all(id); }

// The OWNERSHIP probe the PostToolUse id scan (`noteLeadReferences`) runs BEFORE it reads a full
// row. A lead's tool input/response is scanned for every UUID-shaped string (up to 32), and the old
// path read the whole ≈19 KB `SELECT *` row for each one just to discard the ones that are not this
// lead's finished workers. This one statement returns only the ids that ARE this lead's TERMINAL rows,
// and just the three columns the scan needs (id, generation, terminal_at) -- so the full row is read
// only for a worker the lead really referenced. The comparison is by exact string, the same one
// `getWorkerSession` and the caller's own `parent_ctm_session_id === parent` check perform. An empty
// id list or an empty parent is no query at all.
function getWorkerOwnership(ids, parent) {
  const parentId = String(parent || '');
  if (!parentId) return [];
  const list = (Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean);
  if (!list.length) return [];
  return writeLock.dbFor('worker_sessions').prepare(
    "SELECT ctm_session_id, generation, terminal_at FROM worker_sessions WHERE ctm_session_id IN (SELECT value FROM json_each(?)) AND parent_ctm_session_id = ? AND terminal_at != ''",
  ).all(JSON.stringify(list), parentId);
} function listLatestTerminalWorkerSessionsByRoute() { return writeLock.dbFor('worker_sessions').prepare("SELECT route_alias, terminal_at, failure_json, ctm_session_id FROM (SELECT route_alias, terminal_at, failure_json, ctm_session_id, ROW_NUMBER() OVER (PARTITION BY route_alias ORDER BY terminal_at DESC, created_at DESC, ctm_session_id DESC) AS rn FROM worker_sessions WHERE terminal_at <> '') WHERE rn = 1").all(); }

// The optional third
// argument is an INTERNAL storage fence, not a patch field and not a general predicate engine.
// `options === undefined` (or omitted) is the unchanged legacy two-argument call; a PROVIDED
// options object must carry EXACTLY the own key expectedGeneration, a positive safe integer, and
// is validated BEFORE any DB access -- a present-but-malformed guard is a programming error, never
// a silent unfenced write. A valid guard appends one bound predicate (never an interpolated
// value) so a stale generation matches zero rows and the existing boolean result already reports
// the refusal. Generation stays a SETtable column: the guard never writes it.
function updateWorkerSession(ctmSessionId, patch = {}, options) {
  let expectedGeneration;
  if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('updateWorkerSession: options must be an object carrying exactly { expectedGeneration }');
    }
    const guardKeys = Reflect.ownKeys(options);
    if (guardKeys.length !== 1 || guardKeys[0] !== 'expectedGeneration') {
      throw new TypeError('updateWorkerSession: options must carry exactly one own key, expectedGeneration');
    }
    expectedGeneration = options.expectedGeneration;
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
      throw new TypeError('updateWorkerSession: expectedGeneration must be a positive safe integer');
    }
  }
  const id = String(ctmSessionId || '').trim();
  if (!id) return false;
  const columns = Object.keys(patch || {}).filter((k) => S._WORKER_SESSION_PATCHABLE_COLUMNS.has(k));
  if (!columns.length) return false;
  const setClause = columns.map((c) => `${c} = @${c}`).join(', ');
  const params = { id };
  for (const c of columns) params[c] = patch[c];
  const generationPredicate = options === undefined ? '' : ' AND generation = @expectedGeneration';
  if (options !== undefined) params.expectedGeneration = expectedGeneration;
  const result = writeLock.dbFor('worker_sessions').prepare(
    `UPDATE worker_sessions SET ${setClause} WHERE ctm_session_id = @id${generationPredicate}`
  ).run(params);
  return result.changes > 0;
}

// Boot reload: every worker row not yet hidden -- the boot-reload block loads
// this ONCE per process start and stamps the in-memory markers (agentRole,
// _parentAgentSessionId, _workerAlias, model_selected, _workerAgent) back onto the live
// session objects.
function listLiveWorkerSessions() {
  return writeLock.dbFor('worker_sessions').prepare(
    "SELECT * FROM worker_sessions WHERE hidden_at = '' ORDER BY created_at ASC"
  ).all();
}

// Read-only, bounded (no terminal_at index): recent terminal workers for the boot rebuild of lead notices.
function listTerminalWorkerSessionsSince(sinceIso) { return writeLock.dbFor('worker_sessions').prepare("SELECT ctm_session_id, parent_ctm_session_id, terminal_at, generation, runtime_json FROM worker_sessions WHERE terminal_at >= ? AND parent_ctm_session_id <> '' ORDER BY terminal_at DESC LIMIT 500").all(String(sinceIso || '')); }
// Hidden workers still owning a startup_tasks row (both 'core' -> one JOIN).
function listWorkerStartupTaskIds() { return writeLock.dbFor('worker_sessions').prepare('SELECT t.ctm_session_id AS id FROM startup_tasks t JOIN worker_sessions w ON w.ctm_session_id = t.ctm_session_id').all().map((r) => r.id); } function listHiddenWorkerStartupTaskIds() { return writeLock.dbFor('worker_sessions').prepare("SELECT t.ctm_session_id AS id FROM startup_tasks t JOIN worker_sessions w ON w.ctm_session_id = t.ctm_session_id WHERE w.hidden_at != ''").all().map((r) => r.id); }

/**
 * Delete a CTM session and all its agent sessions (CASCADE handles agent_sessions).
 * Returns the list of JSONL paths that were linked (for disk cleanup by caller).
 */
function deleteCtmSession(ctmSessionId) {
  // Once core/firehose/telemetry are
  // physically split (CTM_DB_DOMAIN_SPLIT=1), this can no longer be one
  // cross-file transaction (WAL cross-file transactions aren't atomic).
  // Route to the saga instead; the flag-off branch below this `if` is the
  // ORIGINAL single-transaction code, untouched, so behavior with the flag
  // off stays byte-for-byte identical to the pre-split behaviour — see
  // lib/delete-ctm-session-saga.js's header and
  // tests/delete-ctm-session-saga.test.js's parity test.
  if (S.isDomainSplitEnabled()) {
    return S.runDeleteCtmSessionSaga({
      core: writeLock.getDomainDb('core'),
      firehose: writeLock.getDomainDb('firehose'),
      telemetry: writeLock.getDomainDb('telemetry'),
      ctmSessionId,
      tombstone: (id, sourceIds) => S.rowCursorRegistry.tombstoneForCtmSession(id, sourceIds),
    });
  }
  const d = syncOutbox.getDb();
  const txn = d.transaction(() => {
    // Collect JSONL paths before delete (for disk cleanup)
    const agentRows = d.prepare('SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ?').all(ctmSessionId);
    const sourceIds = [ctmSessionId, ...agentRows.map(r => r.agent_session_id).filter(Boolean)]
      .filter((value, index, arr) => value && arr.indexOf(value) === index);
    const jsonlPaths = agentRows.map(r => r.jsonl_path).filter(Boolean);

    // Also clean up child tables without FK constraints before the parent row is removed.
    // One shared cleanup list (the saga's exported CORE_CLEANUP_TABLES), not a second
    // local copy — a duplicated list is how the split and single-file delete paths drift.
    for (const [table, idColumn] of S.CORE_CLEANUP_TABLES) {
      const exists = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (!exists) continue;
      const cols = d.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      const column = cols.includes(idColumn) ? idColumn : (cols.includes('session_id') ? 'session_id' : null);
      if (column) d.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(ctmSessionId);
    }
    const hasDelegatePrefMirror = d.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegate_pref_mirror'"
    ).get();
    if (hasDelegatePrefMirror) {
      d.prepare("DELETE FROM delegate_pref_mirror WHERE scope_key = ?").run(`session:${ctmSessionId}`);
    }
    if (sourceIds.length) {
      const ph = getSession3._sqlPlaceholders(sourceIds.length);
      const cleanupBySource = [
        ['session_message_rows', 'ctm_session_id'],
        ['session_messages', 'ctm_session_id'],
        ['session_message_rows_generations', 'ctm_session_id'],
        ['memda_history_projection_manifests', 'ctm_session_id'],
        ['session_analyses', 'ctm_session_id'],
        ['transcript_events', 'ctm_session_id'],
        ['transcript_row_backfill_cursors', 'ctm_session_id'],
        ['conversation_projection_outbox_v2', 'session_id'],
        ['conversation_item_placement_v2', 'session_id'],
        ['conversation_text_items_v2', 'session_id'],
        ['conversation_turn_index_v2', 'session_id'], ['conversation_session_generation_v2', 'session_id'],
        ['conversation_import_stage_v2', 'session_id'],
        ['conversation_session_cutover_v2', 'session_id'],
      ];

      const hasMessages = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'session_messages'").get();
      const hasMessagesFts = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'session_messages_fts'").get();
      if (hasMessages && hasMessagesFts) {
        // Set-based FTS cleanup: one statement instead of a per-message loop, so a
        // big session delete holds the write lock for O(1) rather than O(messages).
        // (Runs before session_messages rows are removed below.) FTS5 supports a
        // rowid-IN subquery delete.
        d.prepare(
          `DELETE FROM session_messages_fts WHERE rowid IN (SELECT id FROM session_messages WHERE ctm_session_id IN (${ph}))`
        ).run(...sourceIds);
      }

      const hasAnalyses = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'session_analyses'").get();
      const hasAnalysesFts = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'session_analyses_fts'").get();
      if (hasAnalyses && hasAnalysesFts) {
        d.prepare(
          `DELETE FROM session_analyses_fts WHERE rowid IN (SELECT rowid FROM session_analyses WHERE ctm_session_id IN (${ph}))`
        ).run(...sourceIds);
      }

      for (const [table, idColumn] of cleanupBySource) {
        const exists = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
        if (!exists) continue;
        const cols = d.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        const column = cols.includes(idColumn) ? idColumn : (cols.includes('session_id') ? 'session_id' : null);
        if (column) d.prepare(`DELETE FROM ${table} WHERE ${column} IN (${ph})`).run(...sourceIds);
      }

      const hasConversationCursorV2 = d.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_ingest_cursor_v2'",
      ).get();
      if (hasConversationCursorV2) {
        d.prepare('DELETE FROM conversation_ingest_cursor_v2 WHERE source_id = ?')
          .run(`memda:${ctmSessionId}`);
      }

      const hasTranscriptFiles = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'transcript_files'").get();
      if (hasTranscriptFiles) {
        // Ownership is canonical here: do not delete a transcript that has been
        // relinked to another CTM owner merely because an old agent id matches.
        d.prepare('DELETE FROM transcript_files WHERE ctm_session_id = ?').run(ctmSessionId);
      }
    }

    // CASCADE delete: deleting from ctm_sessions cascades to agent_sessions.
    d.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(ctmSessionId);
    return { jsonlPaths, sourceIds };
  });
  const { jsonlPaths, sourceIds } = txn();
  S.rowCursorRegistry.tombstoneForCtmSession(ctmSessionId, sourceIds);
  return jsonlPaths;
}

// Legacy compatibility: upsertSessionIndex is now a no-op (session_index dropped)
function upsertSessionIndex() {}
function deleteAgentSessionIdentity(agentSessionId) {
  const id = String(agentSessionId || '').trim();
  if (!id) return 0;
  return writeLock.getDomainDb('core').prepare('DELETE FROM agent_sessions WHERE agent_session_id = ?').run(id).changes;
}
function clearScrollbackIdentities() {
  return writeLock.getDomainDb('core').prepare('DELETE FROM scrollback_identity').run().changes;
}
function resolveSessionId(id, db) {
  const identity = getSession3.getSessionIdentity(id, db);
  if (!identity) return null;
  return {
    ctm_session_id: identity.ctm_session_id,
    agent_session_id: identity.primary_agent_session_id,
    agent_session_ids: identity.agent_session_ids,
    ...(identity.primaryAgent || {}),
  };
}

function runLegacyRowStoreUpgrade(opts = {}) {
  return S.runLegacyRowStoreUpgradeOnHandle(syncOutbox.getDb(), opts);
}

function ensureConversationStoreV2() {
  return S.conversationStoreV2.ensureConversationStoreV2(syncOutbox.getDb());
}

function commitConversationBatchV2(batch = {}) {
  return S.conversationStoreV2.commitConversationBatchV2(syncOutbox.getDb(), batch);
}

function readConversationItemsV2(opts = {}) {
  return S.conversationStoreV2.readConversationItemsV2(syncOutbox.getDb(), opts);
}
function getConversationCursorV2(opts = {}) {
  return S.conversationStoreV2.getConversationCursorV2(syncOutbox.getDb(), opts);
}
// Goal grounding read: single indexed lookup on the canonical session id.
function readSessionUserPrompts(sessionId, limit = 3) {
  const h = syncOutbox.getDb(); return h.prepare("SELECT text FROM conversation_text_items_v2 WHERE session_id = ? AND kind = 'user_prompt' AND provenance = 'human' ORDER BY created_at_ms DESC LIMIT ?").all(String(sessionId || ''), Math.max(1, Number(limit) || 3));
}
function searchConversationItemsV2(opts = {}) {
  return S.conversationStoreV2.searchConversationItemsV2(syncOutbox.getDb(), opts);
}
function verifyConversationFtsV2() {
  return S.conversationStoreV2.verifyConversationFtsV2(syncOutbox.getDb());
}
function getLegacyRowStoreUpgradeStatus() {
  return S.legacyRowStoreUpgradeStatus(syncOutbox.getDb());
}

function listPendingConversationUpdates(opts = {}) {
  return S.listPendingConversationUpdatesOnHandle(syncOutbox.getDb(), opts);
}

function drainFtsIndexDebt(opts = {}) {
  return S.drainFtsIndexDebtOnHandle(syncOutbox.getDb(), opts);
}

function markConversationUpdatePublished(ctmSessionId, rowHwm) {
  return S.markConversationUpdatePublishedOnHandle(syncOutbox.getDb(), ctmSessionId, rowHwm);
}

function markConversationUpdateUnresolvable(ctmSessionId, rowHwm, maxAttempts) {
  return S.markConversationUpdateUnresolvableOnHandle(
    syncOutbox.getDb(), ctmSessionId, rowHwm, maxAttempts,
  );
}

function redriveConversationSourceDebt(sourceId) {
  return S.conversationSourceRegistry.redriveConversationSourceDebt(syncOutbox.getDb(), sourceId);
}

function getDirectShadowStats() {
  if (S._settingsShadow && typeof S._settingsShadow.snapshotStats === 'function') return S._settingsShadow.snapshotStats();
  return null;
}

// The ONE-SHOT agent-title
// backfill's write half. The read pool did the transcript I/O (workers/read-pool-worker.js's
// 'backfillAgentTitles'); this is the owner-side apply, so it runs on the DB-owner worker's core
// handle and is reached from the main thread through DB_OWNER_MUTATION_ACTIONS like every other
// mutation. Every row goes through lib/agent-title-apply.js — the SINGLE tier-2 apply — so the
// backfill obeys exactly the ingest rules: tier 1 is never rewritten, a custom-title equal to
// title_mirror_value is CTM's own echo (the ai-title wins), and a uuid-like name is not a name.
// A row whose apply lands also moves startup_tasks.label (the restore label and the durable
// title must never disagree).
/**
 * @param {Array<{ id: string, customTitle?: string, aiTitle?: string }>} rows one read-pool page
 * @returns {{ scanned: number, applied: number, reasons: Record<string, number> }}
 */
function applyAgentTitleBackfillRows(rows = []) {
  const coreDb = writeLock.getDomainDb('core');
  const result = { scanned: 0, applied: 0, reasons: {} };
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const id = String(row?.id || '').trim();
    if (!id) continue;
    result.scanned += 1;
    const outcome = S.applyAgentTitleSignals(coreDb, {
      ctmSessionId: id, customTitle: row?.customTitle, aiTitle: row?.aiTitle,
    });
    const reason = String(outcome.reason || 'unknown');
    result.reasons[reason] = (result.reasons[reason] || 0) + 1;
    if (outcome.applied === 'agent' && outcome.title) {
      result.applied += 1;
      try { updateStartup.updateStartupTaskLabel(id, outcome.title); } catch (error) { console.error('[agent-title-backfill] label sync failed:', error.message); }
    }
  }
  return result;
}

function runDbOwnerMutationAction(action, args = []) {
  const mutation = S.DB_OWNER_MUTATION_ACTIONS[String(action || '')];
  if (!mutation) {
    const error = new Error(`Unknown DB-owner mutation action: ${String(action || '')}`);
    error.code = 'CTM_DB_OWNER_MUTATION_NOT_ALLOWED';
    throw error;
  }
  if (!Array.isArray(args)) throw new TypeError('DB-owner mutation args must be an array');
  return mutation(...args);
}
exports.getSessionTitleSourceById = getSessionTitleSourceById;
exports.getSessionTitleNew = getSessionTitleNew;
exports.getSessionTitle = getSessionTitle;
exports.isSessionUserRenamed = isSessionUserRenamed;
exports.getSessionTitlesByIds = getSessionTitlesByIds;
exports.getSessionDisplayTitleInfo = getSessionDisplayTitleInfo;
exports._normalizeTitleCompare = _normalizeTitleCompare;
exports._titleLooksLikePromptFallback = _titleLooksLikePromptFallback;
exports._titleLooksLikePromptCommand = _titleLooksLikePromptCommand;
exports.repairCodexSessionMetadataFromConversations = repairCodexSessionMetadataFromConversations;
exports._newerTimestamp = _newerTimestamp;
exports._mergeCodexAgentRow = _mergeCodexAgentRow;
exports.repairCodexRolloutAgentIdentities = repairCodexRolloutAgentIdentities;
exports.getAllSessionsData = getAllSessionsData;
exports.getAgentSessions = getAgentSessions;
exports.getAgentSession = getAgentSession;
exports.getAgentSessionByCtmId = getAgentSessionByCtmId;
exports.insertWorkerSession = insertWorkerSession;
exports.createSessionWithStartupTask = createSessionWithStartupTask;
exports.getWorkerSession = getWorkerSession;
exports.listWorkerTranscriptRows = listWorkerTranscriptRows;
exports.listWorkerSessionsByParent = listWorkerSessionsByParent;
exports.getWorkerOwnership = getWorkerOwnership;
exports.listLatestTerminalWorkerSessionsByRoute = listLatestTerminalWorkerSessionsByRoute;
exports.updateWorkerSession = updateWorkerSession;
exports.listLiveWorkerSessions = listLiveWorkerSessions;
exports.listTerminalWorkerSessionsSince = listTerminalWorkerSessionsSince;
exports.listWorkerStartupTaskIds = listWorkerStartupTaskIds;
exports.listHiddenWorkerStartupTaskIds = listHiddenWorkerStartupTaskIds;
exports.deleteCtmSession = deleteCtmSession;
exports.upsertSessionIndex = upsertSessionIndex;
exports.deleteAgentSessionIdentity = deleteAgentSessionIdentity;
exports.clearScrollbackIdentities = clearScrollbackIdentities;
exports.resolveSessionId = resolveSessionId;
exports.runLegacyRowStoreUpgrade = runLegacyRowStoreUpgrade;
exports.ensureConversationStoreV2 = ensureConversationStoreV2;
exports.commitConversationBatchV2 = commitConversationBatchV2;
exports.readConversationItemsV2 = readConversationItemsV2;
exports.getConversationCursorV2 = getConversationCursorV2;
exports.readSessionUserPrompts = readSessionUserPrompts;
exports.searchConversationItemsV2 = searchConversationItemsV2;
exports.verifyConversationFtsV2 = verifyConversationFtsV2;
exports.getLegacyRowStoreUpgradeStatus = getLegacyRowStoreUpgradeStatus;
exports.listPendingConversationUpdates = listPendingConversationUpdates;
exports.drainFtsIndexDebt = drainFtsIndexDebt;
exports.markConversationUpdatePublished = markConversationUpdatePublished;
exports.markConversationUpdateUnresolvable = markConversationUpdateUnresolvable;
exports.redriveConversationSourceDebt = redriveConversationSourceDebt;
exports.getDirectShadowStats = getDirectShadowStats;
exports.applyAgentTitleBackfillRows = applyAgentTitleBackfillRows;
exports.runDbOwnerMutationAction = runDbOwnerMutationAction;
