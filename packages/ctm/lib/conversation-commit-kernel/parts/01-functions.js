'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const MAX_MUTATIONS = 500;
const MEMDA_ORDINAL_CEILING_SLACK = 10_000;
const MEMDA_ORDINAL_CEILING_FALLBACK = 10_000_000;



// Default ON per repo flag convention (`!== '0'`).
function _projectionSourceHwmEnabled() {
  return process.env.CTM_PROJECTION_SOURCE_HWM !== '0';
}

function memdaLineageGroup(logicalSessionKey) {
  return `memda:${String(logicalSessionKey || '').trim()}`;
}

function _projectionAuthority(value) {
  return Number(value) === S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT
    ? S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT
    : S.PROJECTION_AUTHORITY.CANONICAL_PROVIDER_PROJECTION;
}

// The
// optimistic 'live-submit' row and the authoritative transcript rows are different writers
// (different memberOrder), so a member-rank-primary order key sorts the newest prompt to the
// front the instant _reindexDense() runs. Chronological ordering (timestamp-primary) fixes it
// because both writers stamp the same turn with the same timestamp. The chronological format is
// default-on; CTM_CHRONOLOGICAL_ORDER_KEY=0 remains only as the rollout escape hatch.
function isChronologicalOrderKeyEnabled() {
  return process.env.CTM_CHRONOLOGICAL_ORDER_KEY !== '0';
}
function chronologicalOrderBy(direction = 'ASC') {
  const dir = direction === 'DESC' ? 'DESC' : 'ASC';
  return S.CHRONOLOGICAL_ORDER_COLUMNS.map((column) => `${column} ${dir}`).join(', ');
}

function _hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function _stableRowUuid(delta, mutation) {
  const canonical = String(mutation.messageUuid || '').trim();
  if (canonical) return canonical;
  const providerId = String(mutation.providerMessageId || '').trim();
  const identity = providerId
    ? `provider:${providerId}`
    : `semantic:${mutation.semanticMessageKey || mutation.sourceEventKey}`;
  return _hash(`ctm-conversation-row\0${delta.provider}\0${delta.lineageGroup || delta.sourceId}\0${identity}`);
}

function _contentHash(mutation) {
  return _hash(JSON.stringify({
    role: mutation.role,
    text: mutation.text,
    timestamp: mutation.timestamp || '',
    parentUuid: mutation.parentUuid || '',
    meta: mutation.structuredMeta || {},
    renderObject: mutation.renderObject || null,
  }));
}

function _rowMeta(mutation) {
  const metadata = mutation.structuredMeta && typeof mutation.structuredMeta === 'object'
    && !Array.isArray(mutation.structuredMeta)
    ? mutation.structuredMeta
    : {};
  const renderObject = mutation.renderObject && typeof mutation.renderObject === 'object'
    && !Array.isArray(mutation.renderObject)
    ? mutation.renderObject
    : null;
  if (renderObject) {
    const standard = new Set(['role', 'text', 'timestamp', 'parentUuid', 'metadata', 'content']);
    const hasProviderRenderFields = Object.keys(renderObject).some((key) => !standard.has(key));
    if (hasProviderRenderFields) return JSON.stringify(renderObject);
  }
  const carry = { tcol: 1 };
  if (mutation.parentUuid) carry.parentUuid = String(mutation.parentUuid);
  if (Object.keys(metadata).length) carry.metadata = metadata;
  return JSON.stringify(carry);
}

function classifyConversationRowKind(mutation) {
  return S.classifyMemdaRowKind(mutation);
}

function _orderKey(mutation, index) {
  if (mutation.orderKey != null) return String(mutation.orderKey);
  const position = mutation.sourcePosition || {};
  const sequence = Number.isFinite(Number(position.sequence)) ? Number(position.sequence) : index;
  const tiebreak = `${String(position.memberOrder || 0).padStart(6, '0')}:${String(sequence).padStart(16, '0')}:${mutation.sourceEventKey}`;
  if (!isChronologicalOrderKeyEnabled()) return tiebreak;
  // Mirror _reindexDense's ORDER BY (chronologicalOrderBy) so inserts and reindex agree
  // on the same key. The member/sequence/eventKey tiebreak still breaks ties within one
  // timestamp — e.g. a.bak segment and its live continuation landing on the same instant.
  const timestamp = String(mutation.timestamp || '').trim();
  const bucket = timestamp ? '0' : '1';
  return `${bucket}:${timestamp}:${tiebreak}`;
}

function _validate(delta) {
  const required = ['sourceId', 'provider', 'adapterKind', 'canonicalSessionId'];
  for (const key of required) {
    if (!String(delta?.[key] || '').trim()) throw Object.assign(new Error(`${key} is required`), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
  }
  if (!Number.isInteger(Number(delta.baseSourceVersion)) || Number(delta.baseSourceVersion) < 0) {
    throw Object.assign(new Error('baseSourceVersion must be a non-negative integer'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
  }
  if (!Number.isInteger(Number(delta.generation)) || Number(delta.generation) < 1) {
    throw Object.assign(new Error('generation must be a positive integer'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
  }
  if (delta.contentGeneration != null
      && (!Number.isInteger(Number(delta.contentGeneration)) || Number(delta.contentGeneration) < 1)) {
    throw Object.assign(new Error('contentGeneration must be a positive integer'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
  }
  if (!Array.isArray(delta.mutations) || delta.mutations.length > MAX_MUTATIONS) {
    throw Object.assign(new Error(`mutations must contain at most ${MAX_MUTATIONS} items`), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
  }
  const seen = new Set();
  for (const mutation of delta.mutations) {
    if (!['upsert', 'delete'].includes(mutation?.op)) throw Object.assign(new Error('mutation op is invalid'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
    const eventKey = String(mutation.sourceEventKey || '').trim();
    if (!eventKey || seen.has(eventKey)) throw Object.assign(new Error('sourceEventKey must be non-empty and unique in a delta'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
    seen.add(eventKey);
    if (mutation.op === 'upsert' && (!String(mutation.role || '') || mutation.text == null)) {
      throw Object.assign(new Error('upsert role and text are required'), { code: 'CTM_CONVERSATION_DELTA_INVALID' });
    }
    if (mutation.op === 'delete' && !delta.snapshotComplete && delta.correctionProof !== 'provider-fold') {
      throw Object.assign(new Error('delete requires a complete snapshot or provider-fold proof'), { code: 'CTM_CONVERSATION_DELETE_UNPROVEN' });
    }
  }
}

function _inject(options, phase) {
  if (options?.failAfter === phase) throw new Error(`Injected conversation commit failure: ${phase}`);
}

function orderKeyMigrationEnabled(options = {}) {
  if (options.enabled !== undefined) return options.enabled !== false;
  return process.env.CTM_ORDER_KEY_MIGRATION !== '0';
}

// Default ON. When
// on, _loadReindexRows/_maybeReindexDense may bound their scan to the per-session
// reindex_low_water watermark instead of the whole session, for the common append-only case.
// CTM_REINDEX_BOUNDED_LOAD=0 is the rollout escape hatch — forces an unconditional full-session
// load on every call, byte-identical to the original behavior.
function _reindexBoundedLoadEnabled() {
  return process.env.CTM_REINDEX_BOUNDED_LOAD !== '0';
}

// Default ON. When
// on, commitConversationDelta treats the dense reindex as best-effort (Phase B): a failure there
// is caught and recorded as reindex debt instead of rolling back the whole commit, so the row
// inserts and the durable byte-cursor advance (Phase A) are never discarded by a poisoned
// reindex. CTM_IMPORT_CURSOR_DECOUPLE=0 restores the earlier single-failure-domain behavior.
function _cursorDecoupleEnabled() {
  return process.env.CTM_IMPORT_CURSOR_DECOUPLE !== '0';
}

function _isCanonicalOrderKey(value) {
  const key = String(value || '');
  return (key.startsWith('0:') || key.startsWith('1:'));
}

function _memdaOrdinalCeiling(db, sessionId) {
  try {
    const source = S.getConversationSource(db, `memda:${String(sessionId || '')}`);
    if (!source) return MEMDA_ORDINAL_CEILING_FALLBACK;
    let continuation = null;
    try { continuation = source.continuation ? JSON.parse(source.continuation) : null; } catch { /* expected: continuation JSON can be absent/malformed for a source enrolled before nextSourceOrdinal was persisted — fall back to the static ceiling */ }
    const nextOrdinal = Number(continuation?.nextSourceOrdinal);
    if (Number.isFinite(nextOrdinal) && nextOrdinal >= 0) return nextOrdinal + MEMDA_ORDINAL_CEILING_SLACK;
  } catch { /* expected: the memda conversation source lookup is best-effort here — any failure falls back to the static ceiling rather than blocking the migration */ }
  return MEMDA_ORDINAL_CEILING_FALLBACK;
}

function _orderKeyLaunderGuardBlockedCount() {
  return S._laundryGuardBlockedCount;
}

function _resetOrderKeyLaunderGuardBlockedCountForTest() {
  S._laundryGuardBlockedCount = 0;
  S._laundryGuardWarnedSessions.clear();
}

function _normalizedOrderKey(row, ceiling = MEMDA_ORDINAL_CEILING_FALLBACK, sessionId = '') {
  const previous = String(row.order_key || '');
  if (_isCanonicalOrderKey(previous)) return previous;
  const timestamp = String(row.timestamp || '').trim();
  if (!timestamp) return `1::${previous || `row:${row.id}`}`;
  const sequence = Math.max(0, Number(row.source_seq) || 0);
  if (sequence > ceiling) {
    // Refuse to launder: this source_seq is implausible as an ordinal (almost certainly a byte
    // offset from the earlier submit writer) — mint a provisional `1:` key instead of a canonical
    // `0:` key so a later re-normalization pass (once the real ordinal identity is known via the
    // importer's promotion) can still fix it, and it never silently becomes a false canonical key.
    S._laundryGuardBlockedCount += 1;
    if (sessionId && !S._laundryGuardWarnedSessions.has(sessionId)) {
      S._laundryGuardWarnedSessions.add(sessionId);
      console.warn(`[conversation-commit-kernel] order-key laundering guard: refused to canonicalize source_seq=${sequence} (ceiling=${ceiling}) for session ${sessionId} — row.id=${row.id}`);
    }
    return `1:${timestamp}:launder:${String(sequence).padStart(16, '0')}`;
  }
  const member = /^([0-9]{6}):/.exec(previous)?.[1] || '000000';
  const paddedSequence = String(sequence).padStart(16, '0');
  const eventKey = String(row.source_event_key || row.message_uuid || row.id);
  return `0:${timestamp}:${member}:${paddedSequence}:${eventKey}`;
}

function _legacyBackfillIdentityKey(role, timestamp, text) {
  return `${String(role || '')}\0${String(timestamp || '')}\0${_hash(text)}`;
}

function seedConversationOrderKeyMigrationDebt(db, options = {}) {
  if (!db) throw new Error('db is required');
  S.ensureConversationKernelTables(db);
  if (!orderKeyMigrationEnabled(options)) return { enabled: false, seeded: 0, sessionIds: [] };
  const requested = String(options.ctmSessionId || '').trim();
  if (requested && db.prepare(`SELECT order_key_state FROM conversation_projection_state
    WHERE ctm_session_id=?`).get(requested)?.order_key_state === 'complete') {
    return { enabled: true, seeded: 0, sessionIds: [] };
  }
  if (requested && db.prepare(`SELECT 1 FROM conversation_reindex_debt
    WHERE ctm_session_id=?`).get(requested)) {
    return { enabled: true, seeded: 0, sessionIds: [] };
  }
  const limit = Math.max(1, Math.min(100, Number(options.limit || 1)));
  const candidates = requested
    ? [{ ctm_session_id: requested }]
    : db.prepare(`SELECT p.ctm_session_id
        FROM conversation_projection_state p
       WHERE COALESCE(p.order_key_state, 'unknown')!='complete'
         AND NOT EXISTS (SELECT 1 FROM conversation_reindex_debt d
           WHERE d.ctm_session_id=p.ctm_session_id)
         AND EXISTS (SELECT 1 FROM session_message_rows r
           WHERE r.ctm_session_id=p.ctm_session_id
             AND NOT (substr(r.order_key, 2, 1)=':' AND substr(r.order_key, 1, 1) IN ('0','1')))
       LIMIT ?`).all(limit);
  const sessionIds = [];
  const seed = db.transaction(() => {
    for (const candidate of candidates) {
      const sessionId = String(candidate.ctm_session_id || '').trim();
      if (!sessionId) continue;
      const hasLegacy = db.prepare(`SELECT 1 FROM session_message_rows
        WHERE ctm_session_id=?
          AND NOT (substr(order_key, 2, 1)=':' AND substr(order_key, 1, 1) IN ('0','1'))
        LIMIT 1`).get(sessionId);
      if (!hasLegacy) {
        db.prepare(`UPDATE conversation_projection_state SET order_key_state='complete',
          updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
        continue;
      }
      db.prepare(`INSERT INTO conversation_projection_state
        (ctm_session_id, state, order_key_state, updated_at)
        VALUES (?, 'ready', 'pending', datetime('now'))
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          order_key_state='pending', updated_at=datetime('now')`).run(sessionId);
      const phase = _hasOpenTranscriptGap(db, sessionId) ? 'waiting_backfill' : 'key_migrate';
      db.prepare(`INSERT INTO conversation_reindex_debt
        (ctm_session_id, phase, dirty, reason, last_error, recorded_at, updated_at)
        VALUES (?, ?, 0, 'key-migration', '', datetime('now'), datetime('now'))
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          phase=CASE
            WHEN conversation_reindex_debt.phase IN ('stage','apply') THEN conversation_reindex_debt.phase
            ELSE excluded.phase END,
          dirty=CASE WHEN conversation_reindex_debt.phase IN ('stage','apply') THEN 1 ELSE 0 END,
          reason='key-migration', last_error='', updated_at=datetime('now')
      `).run(sessionId, phase);
      sessionIds.push(sessionId);
    }
  });
  if (typeof seed.immediate === 'function') seed.immediate();
  else seed();
  return { enabled: true, seeded: sessionIds.length, sessionIds };
}

// `lowWater` bounds the scan to rows at/after a proven-dense watermark instead of the
// whole session — the fix for "O(all-session-rows) per 2 MB chunk". Callers that don't know a
// safe watermark (or run with CTM_REINDEX_BOUNDED_LOAD=0) pass 0, reproducing the original
// unconditional full-session load. See _maybeReindexDense for how a watermark is verified safe
// before it's ever passed in here — this function trusts whatever it's given.
function _loadReindexRows(db, sessionId, metrics = null, lowWater = 0) {
  const bounded = Math.max(0, Number(lowWater) || 0);
  const rows = bounded > 0
    ? db.prepare(`
        SELECT id, message_index FROM session_message_rows
         WHERE ctm_session_id = ? AND message_index >= ?
         ORDER BY ${S.REINDEX_ORDER_BY}
      `).all(sessionId, bounded)
    : db.prepare(`
        SELECT id, message_index FROM session_message_rows
         WHERE ctm_session_id = ?
         ORDER BY ${S.REINDEX_ORDER_BY}
      `).all(sessionId);
  if (metrics) metrics.rowsScanned += rows.length;
  return rows;
}

// `baseIndex` is the target message_index of rows[0] when `rows` is a bounded suffix — 0
// for a full-session load (today's shape). A bounded suffix's dense-check must compare against
// baseIndex + position, not position alone, or every row would look "out of place".
function _reindexBoundary(rows, baseIndex = 0) {
  return rows.findIndex((row, index) => Number(row.message_index) !== baseIndex + index);
}

// Was 2xN individual `.run()` calls (one negative-pass + one positive-pass PER
// touched row) — for a giant, out-of-order session that is O(N) statements in
// ONE db.transaction(), which holds the write-lock for the whole span and starves every other db-owner
// op behind it (saveImage, queue reads, checkpoints).
//
// A first rewrite dropped the statement count to O(1) via `UPDATE... FROM
// json_each(?)`, but that REGRESSED wall-clock on a real large session.
// `EXPLAIN QUERY PLAN` showed why: `json_each` is an unindexed virtual table, so the join drove
// from the real rows and did a full unindexed SCAN of the json_each table for
// EACH one — O(N^2). Fixed below by staging the mapping into a real (indexed) TEMP TABLE
// instead of a virtual table: `_reindex_dense_plan(id INTEGER PRIMARY KEY, pos INTEGER)`. Because
// `id` is a real PRIMARY KEY (B-tree, not a virtual-table scan), the join now plans as `SEARCH
// ... USING INTEGER PRIMARY KEY` on both sides regardless of which table drives — verified via
// EXPLAIN QUERY PLAN and timed on a real large session, down from the naive statement count
// above. Populating the temp table itself (`INSERT... SELECT... FROM json_each(?)`) is
// still fine to do via json_each: that's a plain linear scan of the json array with no join
// against the big table, so it's O(N), not O(N^2).
//
// Collision safety: (ctm_session_id, message_index) is UNIQUE (db.js `session_message_rows`
// table def) — SQLite checks that constraint as each row is touched WITHIN a single UPDATE
// statement, not deferred to end-of-statement, so a same-statement positional swap (row A's
// target is row B's current value) can violate it mid-statement. This is exactly why the OLD
// code did a negative-pass-then-positive-pass dance instead of one assignment; the rewrite keeps
// that same two-phase shape, just batched:
//   1. OFFSET pass sets every touched row to -(targetIndex + 1). No real row ever holds a
//      negative message_index, so these values can never collide with an in-flight/not-yet-
//      updated row's current (non-negative) value, and they're pairwise distinct because
//      targetIndex is.
//   2. FINAL pass sets every touched row to its real targetIndex (>= 0). Untouched rows keep
//      their original 0..boundary-1 indices, disjoint from this pass's boundary..rows.length-1
//      targets; touched rows are all still negative (from pass 1) until this statement updates
//      them, so no not-yet-updated touched row can equal an already-updated row's new
//      non-negative target either.
// The id -> targetIndex mapping is computed ONCE in JS from the `rows` array (a snapshot from
// BEFORE either UPDATE runs) and staged verbatim into the temp table for BOTH passes to read —
// it must NOT be recomputed via a fresh ROW_NUMBER() query against session_message_rows after
// pass 1, because a row lacking an order_key falls back to `printf('%020d', message_index)` in
// the ORDER BY, which would then sort against its own already-mutated (offset) value instead of
// the original one. Staging into a table we control sidesteps that risk entirely — the plan is
// immutable once written, unlike message_index itself.
function _reindexDense(db, sessionId, metrics = null, loadedRows = null, baseIndex = 0, options = {}) {
  const rows = loadedRows || _loadReindexRows(db, sessionId, metrics, baseIndex);
  const boundary = _reindexBoundary(rows, baseIndex);
  if (boundary < 0) return 0;
  const rowsWritten = rows.length - boundary;
  if (metrics) {
    metrics.rowsWritten += rowsWritten;
    // DELETE (clear any stale plan) + INSERT (stage this call's plan) + 2x UPDATE (offset, final)
    // — O(1) statements regardless of row count, same as the json_each version; only the join
    // strategy changed (indexed temp table instead of an unindexed virtual table).
    metrics.updateStatements += 4;
  }
  const mapping = {};
  for (let i = boundary; i < rows.length; i += 1) mapping[rows[i].id] = baseIndex + i;
  const mappingJson = JSON.stringify(mapping);

  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS _reindex_dense_plan (
      id INTEGER PRIMARY KEY,
      pos INTEGER NOT NULL
    )
  `);
  // Cleared up front (not just at the end) so a plan left behind by an exception mid-call (e.g.
  // a later assertion in the surrounding transaction) can never leak into the next invocation.
  db.prepare('DELETE FROM _reindex_dense_plan').run();
  db.prepare(`
    INSERT INTO _reindex_dense_plan (id, pos)
    SELECT CAST(key AS INTEGER), CAST(value AS INTEGER) FROM json_each(?)
  `).run(mappingJson);

  db.prepare(`
    UPDATE session_message_rows AS t
       SET message_index = -(1 + r.pos)
      FROM _reindex_dense_plan AS r
     WHERE t.id = r.id AND t.ctm_session_id = ?
  `).run(sessionId);
  // Test-only fault injection: throws AFTER the offset pass has already parked touched rows at
  // negative message_index but BEFORE the final pass restores them — the exact partial-write
  // window commitConversationDelta's SAVEPOINT exists to undo. Mirrors the
  // options.injectReindexFailureFor/injectReindexMidPassFailureFor hooks used elsewhere in this
  // file so this can be exercised deterministically without engineering a real mid-statement
  // failure.
  if (options.injectReindexMidPassFailureFor
      && String(options.injectReindexMidPassFailureFor) === sessionId) {
    throw new Error(`Injected mid-pass reindex failure for ${sessionId}`);
  }
  db.prepare(`
    UPDATE session_message_rows AS t
       SET message_index = r.pos
      FROM _reindex_dense_plan AS r
     WHERE t.id = r.id AND t.ctm_session_id = ?
  `).run(sessionId);
  return rowsWritten;
}

// This upsert is ONLY a queue marker ('a session needs a reindex') — it must never
// reset drain progress. Under the pre-fix staged/apply machinery, resetting phase='prepare' here
// on every new-row-during-debt commit meant an active session (rows landing every few seconds)
// could never finish a multi-thousand-row plan before being reset back to 'prepare' — the
// livelock. With the atomic drain
// (_reindexDense runs the ENTIRE session in one transaction, see drainConversationReindexDebt
// below) there is no mid-flight plan left to protect, so this only needs to (re)set dirty=1 and
// leave everything else — including the legacy phase/stage_base/total_rows/rows_staged/
// rows_applied columns the old fallback path still reads — untouched. consecutive_failures/
// quarantined/last_error are also deliberately NOT touched here: those track DRAIN ATTEMPT
// failures (see _recordReindexFailure), not "a new row arrived", and must survive across any
// number of new-row-during-debt calls so the failure streak stays accurate.
function _recordReindexDebt(db, sessionId, reason = 'dense-order') {
  const orderKeyState = String(db.prepare(`SELECT order_key_state
    FROM conversation_projection_state WHERE ctm_session_id=?`).get(sessionId)?.order_key_state || '');
  const usesStagedPlan = !_reindexAtomicDrainEnabled()
    || ['pending', 'normalizing', 'reindexing'].includes(orderKeyState);
  if (!usesStagedPlan) {
    db.prepare(`
      INSERT INTO conversation_reindex_debt
        (ctm_session_id, phase, dirty, reason, recorded_at, updated_at)
      VALUES (?, 'prepare', 1, ?, datetime('now'), datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        dirty=1, reason=excluded.reason, updated_at=datetime('now')
    `).run(sessionId, reason);
    return;
  }
  db.prepare(`
    INSERT INTO conversation_reindex_debt
      (ctm_session_id, phase, dirty, reason, recorded_at, updated_at)
    VALUES (?, 'prepare', 1, ?, datetime('now'), datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      phase=CASE WHEN conversation_reindex_debt.phase='parked' THEN 'plan'
        ELSE conversation_reindex_debt.phase END,
      dirty=1, reason=excluded.reason,
      rows_staged=CASE WHEN conversation_reindex_debt.phase='parked' THEN 0
        ELSE conversation_reindex_debt.rows_staged END,
      rows_applied=CASE WHEN conversation_reindex_debt.phase='parked' THEN 0
        ELSE conversation_reindex_debt.rows_applied END,
      total_rows=CASE WHEN conversation_reindex_debt.phase='parked' THEN 0
        ELSE conversation_reindex_debt.total_rows END,
      last_error=CASE WHEN conversation_reindex_debt.phase='parked' THEN ''
        ELSE conversation_reindex_debt.last_error END,
      updated_at=datetime('now')
  `).run(sessionId, reason);
}

function _resolveInlineMaxRows(options = {}) {
  // Raised 2000 -> 20000. With the atomic set-based _reindexDense (~134ms of UPDATE
  // work for 53k rows, not the old O(N) per-row loop) most sessions never need to enter debt at
  // all — the inline path can absorb a much larger out-of-order span within one commit's own
  // transaction without holding the write lock materially longer.
  const configured = Number(options.reindexInlineMaxRows
    ?? process.env.CTM_REINDEX_INLINE_MAX_ROWS ?? 20000);
  return Math.max(0, Number.isFinite(configured) ? configured : 20000);
}

function _nextAppendIndex(db, sessionId) {
  return Number(db.prepare(`
    SELECT COALESCE(MAX(candidate), -1) + 1 AS next_index
      FROM (
        SELECT MAX(message_index) AS candidate
          FROM session_message_rows WHERE ctm_session_id=? AND message_index >= 0
        UNION ALL
        SELECT MAX(target_index) AS candidate
          FROM conversation_reindex_plan WHERE ctm_session_id=? AND applied=0
      )
  `).get(sessionId, sessionId)?.next_index || 0);
}

function _maybeReindexDense(db, sessionId, metrics, options = {}) {
  const existingDebt = db.prepare(`SELECT phase FROM conversation_reindex_debt
    WHERE ctm_session_id=?`).get(sessionId);
  if (existingDebt) {
    const tailOnly = Number(options.insertedRows || 0) > 0
      && options.tailAppendSafe === true
      && Number(options.deletedRows || 0) === 0
      && Number(options.repositionedRows || 0) === 0;
    if (tailOnly && ['plan', 'stage', 'apply', 'finalize'].includes(existingDebt.phase)) {
      if (existingDebt.phase === 'plan') {
        db.prepare(`UPDATE conversation_reindex_debt SET total_rows=total_rows+?,
          updated_at=datetime('now') WHERE ctm_session_id=?`)
          .run(Number(options.insertedRows || 0), sessionId);
      }
      return { rowsReindexed: 0, deferred: true, planPreserved: true };
    }
    _recordReindexDebt(db, sessionId, 'new-row-during-debt');
    return { rowsReindexed: 0, deferred: true };
  }
  // options.reindexLowWater is only ever non-zero when the caller (commitConversationDelta)
  // has already verified THIS commit's mutations preserve the watermark's dense-prefix guarantee
  // (no delete/reposition, no out-of-order insert against the watermark boundary) — see the
  // boundedLoadSafe computation there. Everything below still re-verifies the load itself before
  // trusting it, rather than assuming the caller got it right.
  const requestedLowWater = _reindexBoundedLoadEnabled() ? Math.max(0, Number(options.reindexLowWater || 0)) : 0;
  let rows = _loadReindexRows(db, sessionId, metrics, requestedLowWater);
  let baseIndex = requestedLowWater;
  // Defensive gap check: a bounded suffix load is only valid if its rows' message_index values
  // form the CONTIGUOUS numeric range [baseIndex, baseIndex + rows.length). Note `rows` is sorted
  // by REINDEX_ORDER_BY (chronological), not by message_index — an out-of-order suffix (exactly
  // the case a reindex exists to fix) can legitimately have rows[0].message_index far from
  // baseIndex, so the check below looks at the numeric MIN across the whole suffix, never at
  // rows[0] specifically. If the minimum isn't exactly baseIndex — e.g. a row below the watermark
  // vanished some other way, or the watermark is stale — fall back to a full load rather than
  // risk silently skipping rows. Never trust an unverified watermark for correctness; a wrong
  // watermark that skips out-of-order rows is data corruption.
  if (baseIndex > 0) {
    let minMessageIndex = rows.length ? Infinity : null;
    for (const row of rows) {
      const value = Number(row.message_index);
      if (value < minMessageIndex) minMessageIndex = value;
    }
    if (minMessageIndex !== baseIndex) {
      rows = _loadReindexRows(db, sessionId, metrics, 0);
      baseIndex = 0;
    }
  }
  // newLowWater is only ever a real number when bounded loading is enabled — while
  // CTM_REINDEX_BOUNDED_LOAD=0, this feature must stay entirely inert, including never writing a
  // value into conversation_projection_state.reindex_low_water (the column then simply keeps
  // whatever it already had, normally the untouched DEFAULT 0).
  const boundary = _reindexBoundary(rows, baseIndex);
  if (boundary < 0) {
    return {
      rowsReindexed: 0, deferred: false,
      newLowWater: _reindexBoundedLoadEnabled() ? baseIndex + rows.length : null,
    };
  }
  const span = rows.length - boundary;
  const inlineMaxRows = _resolveInlineMaxRows(options);
  if (span > inlineMaxRows) {
    _recordReindexDebt(db, sessionId, `rewrite-span:${span}`);
    return { rowsReindexed: 0, deferred: true, span };
  }
  // Test-only fault injection (mirrors options.injectReindexFailureFor used by the atomic drain,
  // see _drainConversationReindexDebtAtomic) so cursor-decouple catch in
  // commitConversationDelta can be exercised deterministically without engineering a real
  // UNIQUE-constraint collision.
  if (options.injectReindexFailureFor && String(options.injectReindexFailureFor) === sessionId) {
    throw new Error(`Injected conversation commit reindex failure for ${sessionId}`);
  }
  const rowsReindexed = _reindexDense(db, sessionId, metrics, rows, baseIndex, options);
  return {
    rowsReindexed, deferred: false, span,
    newLowWater: _reindexBoundedLoadEnabled() ? baseIndex + rows.length : null,
  };
}

function _tableExists(db, name) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

function _hasOpenTranscriptGap(db, sessionId) {
  if (!_tableExists(db, 'transcript_byte_backfill_ranges')) return false;
  return !!db.prepare(`SELECT 1 FROM transcript_byte_backfill_ranges
    WHERE ctm_session_id=? AND next_offset < end_offset LIMIT 1`).get(sessionId);
}

// Kill switch: default ON. Set
// CTM_REINDEX_ATOMIC_DRAIN=0 to restore the durable stage/apply plan below. The order-key
// migration also uses that bounded plan, so it is maintained as a first-class recovery path.
function _reindexAtomicDrainEnabled() {
  return process.env.CTM_REINDEX_ATOMIC_DRAIN !== '0';
}

function _giantSessionRowCap(options = {}) {
  const configured = Number(options.giantSessionRowCap ?? process.env.CTM_REINDEX_GIANT_SESSION_ROW_CAP ?? 100_000);
  return Math.max(1, Number.isFinite(configured) ? configured : 100_000);
}

// Mirrors giant-session-lifecycle.js's shouldDeferBackgroundIngest 'active' concept (an idle-mtime
// threshold) but keyed on THIS table's own updated_at instead of a source file's mtime, since a
// giant session's debt row is re-touched by _recordReindexDebt ('new-row-during-debt') every time
// a commit lands while it's active — exactly the same signal a byte-ingest source file's mtime
// gives for "still being written". Defaults to 10 minutes of no new debt activity.
function _giantSessionIdleMs(options = {}) {
  const configured = Number(options.giantSessionIdleMs ?? process.env.CTM_REINDEX_GIANT_SESSION_IDLE_MS ?? 10 * 60_000);
  return Math.max(0, Number.isFinite(configured) ? configured : 10 * 60_000);
}

function _quarantineThreshold(options = {}) {
  const configured = Number(options.quarantineThreshold ?? process.env.CTM_REINDEX_QUARANTINE_THRESHOLD ?? 5);
  return Math.max(1, Number.isFinite(configured) ? configured : 5);
}

function _rowCountForSession(db, sessionId) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM session_message_rows
    WHERE ctm_session_id=?`).get(sessionId)?.n || 0);
}

// A session whose atomic drain attempt throws is NOT retried inline (unlike the old
// job-level backoff, which blindly retried the SAME poisoned session forever — see
// db-owner-cooperative-scheduler.js's step-failure backoff).
// Instead the failure is tallied per-session on the debt row itself; once it reaches
// quarantineThreshold consecutive failures the row is marked quarantined and excluded from future
// selection (see the WHERE quarantined=0 clause below) until an operator clears it. This call runs
// OUTSIDE the failed (rolled-back) transaction, in its own tiny auto-commit statement, since the
// counter must survive the very rollback that triggered it.
function _recordReindexFailure(db, sessionId, error, quarantineThreshold) {
  const prior = Number(db.prepare(`SELECT consecutive_failures FROM conversation_reindex_debt
    WHERE ctm_session_id=?`).get(sessionId)?.consecutive_failures || 0);
  const failures = prior + 1;
  const quarantined = failures >= quarantineThreshold ? 1 : 0;
  const message = String(error?.message || error || '').slice(0, 500);
  db.prepare(`UPDATE conversation_reindex_debt
    SET consecutive_failures=?, quarantined=?, last_error=?, updated_at=datetime('now')
    WHERE ctm_session_id=?`).run(failures, quarantined, message, sessionId);
  if (quarantined) {
    console.error(`[reindex-debt] session=${sessionId} quarantined after ${failures} consecutive drain failures — a poisoned session must not monopolize the job: ${message}`);
  } else {
    console.error(`[reindex-debt] session=${sessionId} atomic drain attempt failed (#${failures}/${quarantineThreshold}): ${message}`);
  }
  return { failures, quarantined: !!quarantined };
}

// The preferred core fix: replace the durable, cross-transaction stage/apply plan with
// ONE atomic call to the set-based _reindexDense per session per drain tick, wholly inside a
// single db.transaction(). There is no plan that can be seen half-applied by another writer and no
// negative-parked row that can outlive this transaction — one defect (phase reset by new rows) and
// a second (stage_base digging deeper each replan) both require a plan to SURVIVE across
// transactions while writes interleave; that window no longer exists. A third (nextMessageIndex
// depressed by parked rows) is closed separately, in commitConversationDelta — it
// matters for prod ROWS ALREADY parked negative by the old code, which this atomic path must also
// recover correctly (see REINDEX_ORDER_BY: it orders by order_key, not message_index, so
// pre-existing negative parking never scrambles the recovered order — see
// tests/conversation-reindex-atomic-drain.test.js for the mixed
// negative/positive recovery shape proof).
function _drainConversationReindexDebtAtomic(db, options = {}) {
  const requestedSessionId = String(options.ctmSessionId || '').trim();
  const giantRowCap = _giantSessionRowCap(options);
  const giantIdleMs = _giantSessionIdleMs(options);
  const quarantineThreshold = _quarantineThreshold(options);
  const startedAt = Date.now();
  const now = Date.now();

  function isEligible(candidate) {
    if (String(candidate.reason || '').startsWith('waiting-backfill')
        && _hasOpenTranscriptGap(db, candidate.ctm_session_id)) {
      return false; // still waiting on a transcript byte-gap to close; nothing changed since last time
    }
    const rowCount = _rowCountForSession(db, candidate.ctm_session_id);
    if (rowCount > giantRowCap) {
      // A session this large is never drained in a normal slice — each attempt would
      // hold the single db-owner worker for however long a full-session _reindexDense scan takes
      // at that scale. Only drain it once it has gone quiet (no new debt activity for
      // giantIdleMs) — the same "active" gate giant-session-lifecycle.js uses for byte-ingest.
      // conversation_reindex_debt.updated_at is sqlite's datetime('now'): 'YYYY-MM-DD HH:MM:SS',
      // UTC but with no zone marker — append 'Z' so Date.parse treats it as UTC instead of local.
      const updatedMs = Date.parse(`${candidate.updated_at}Z`) || 0;
      if (now - updatedMs < giantIdleMs) return false;
    }
    return true;
  }

  let sessionId = '';
  if (requestedSessionId) {
    const candidate = db.prepare(`SELECT * FROM conversation_reindex_debt
      WHERE ctm_session_id=? AND quarantined=0`).get(requestedSessionId);
    if (candidate && isEligible(candidate)) sessionId = candidate.ctm_session_id;
    else if (!candidate) {
      return { hasMore: false, rowsWritten: 0, sessionsCompleted: 0, remaining: 0 };
    }
  } else {
    const candidates = options.excludeOrderKeyMigrationDebt
      ? db.prepare(`SELECT d.* FROM conversation_reindex_debt d
          LEFT JOIN conversation_projection_state p ON p.ctm_session_id=d.ctm_session_id
          WHERE d.quarantined=0
            AND d.reason!='key-migration'
            AND COALESCE(p.order_key_state, '') NOT IN ('pending','normalizing','reindexing')
          ORDER BY d.updated_at, d.ctm_session_id LIMIT 25`).all()
      : db.prepare(`SELECT * FROM conversation_reindex_debt
          WHERE quarantined=0 ORDER BY updated_at, ctm_session_id LIMIT 25`).all();
    const chosen = candidates.find(isEligible);
    if (chosen) sessionId = chosen.ctm_session_id;
  }

  if (!sessionId) {
    const debtCounts = _reindexDebtCounts(db, options);
    return {
      hasMore: false, rowsWritten: 0, sessionsCompleted: 0, remaining: debtCounts.total,
      disabledMigrationRemaining: debtCounts.disabledMigration,
      deferredGiantOrWaitingBackfill: debtCounts.actionable > 0,
    };
  }

  let result;
  try {
    const runSlice = db.transaction(() => {
      const debt = db.prepare(`SELECT 1 FROM conversation_reindex_debt WHERE ctm_session_id=?`).get(sessionId);
      if (!debt) return { rowsWritten: 0, sessionsCompleted: 0 };
      // Test-only fault injection (mirrors _inject/options.failAfter used elsewhere in this file)
      // so the quarantine path can be exercised deterministically without needing to
      // engineer a real UNIQUE-constraint collision.
      if (options.injectReindexFailureFor && String(options.injectReindexFailureFor) === sessionId) {
        throw new Error(`Injected atomic reindex failure for ${sessionId}`);
      }
      const metrics = { rowsScanned: 0, rowsWritten: 0, updateStatements: 0 };
      const rowsWritten = _reindexDense(db, sessionId, metrics);
      if (_hasOpenTranscriptGap(db, sessionId)) {
        // Mirrors the legacy 'waiting_backfill' phase: rows are correctly dense for everything
        // known so far, but a transcript byte-gap is still filling in — leave the debt row (so it
        // still shows up as outstanding) rather than finalize/epoch-bump prematurely; isEligible()
        // above skips it on future ticks until the gap closes or a new commit re-dirties it.
        db.prepare(`UPDATE conversation_reindex_debt SET dirty=0, reason='waiting-backfill',
          consecutive_failures=0, updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
        return { rowsWritten, sessionsCompleted: 0, waitingBackfill: true };
      }
      db.prepare('DELETE FROM conversation_reindex_debt WHERE ctm_session_id=?').run(sessionId);
      // This call is always a full (baseIndex=0) load, so metrics.rowsScanned is exactly
      // the session's total row count and the whole session is now provably dense — refresh the
      // watermark unconditionally (not just when rowsWritten>0) so a per-commit bounded load
      // right after this drain gets a fresh, trustworthy watermark instead of a stale pre-drain
      // value that would otherwise only get caught by _maybeReindexDense's defensive gap check.
      if (_reindexBoundedLoadEnabled()) {
        db.prepare(`UPDATE conversation_projection_state SET reindex_low_water=?,
          updated_at=datetime('now') WHERE ctm_session_id=?`).run(metrics.rowsScanned, sessionId);
      }
      if (rowsWritten > 0) {
        db.prepare(`UPDATE conversation_projection_state
          SET projection_epoch=projection_epoch+1, ordering_epoch=ordering_epoch+1,
              updated_at=datetime('now') WHERE ctm_session_id=?`).run(sessionId);
        db.prepare(`UPDATE conversation_update_outbox SET projection_epoch=projection_epoch+1,
          reason='deferred-reindex-complete', published_at=NULL, committed_at=datetime('now')
          WHERE ctm_session_id=?`).run(sessionId);
      }
      return { rowsWritten, sessionsCompleted: 1 };
    });
    result = typeof runSlice.immediate === 'function' ? runSlice.immediate() : runSlice();
  } catch (e) {
    // The failed transaction rolled back everything, including any partial reindex — record the
    // failure in its own statement (see _recordReindexFailure) and move on; never rethrow, so a
    // single poisoned session cannot trip the coop scheduler's job-level backoff and stall every
    // OTHER session's drain behind it too.
    const { quarantined } = _recordReindexFailure(db, sessionId, e, quarantineThreshold);
    const debtCounts = _reindexDebtCounts(db, options);
    return {
      hasMore: debtCounts.actionable > 0, rowsWritten: 0, sessionsCompleted: 0,
      remaining: debtCounts.total, disabledMigrationRemaining: debtCounts.disabledMigration,
      ctmSessionId: sessionId, error: e?.message || String(e), quarantined,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const debtCounts = _reindexDebtCounts(db, options);
  return {
    ...result,
    hasMore: debtCounts.actionable > 0,
    remaining: debtCounts.total,
    disabledMigrationRemaining: debtCounts.disabledMigration,
    ctmSessionId: sessionId,
    elapsedMs: Date.now() - startedAt,
  };
}

function _readReindexCompletionStats(db, sessionId) {
  return db.prepare(`SELECT COALESCE(MAX(id), 0) AS hwm,
    COALESCE(MAX(message_index), -1) AS max_index,
    COALESCE(MAX(timestamp), '') AS latest_timestamp
    FROM session_message_rows WHERE ctm_session_id=?`).get(sessionId) || {};
}

function _completeReindexDebt(db, sessionId, prefetchedStats = null) {
  const state = db.prepare(`SELECT projection_epoch, ordering_epoch, order_key_state
    FROM conversation_projection_state WHERE ctm_session_id=?`).get(sessionId) || {};
  const keyMigration = state.order_key_state === 'reindexing';
  // Deferred reindex callers prefetch these aggregates before BEGIN IMMEDIATE.
  // Keep the fallback for the small inline repair callers that already own a
  // transaction and do not expose this helper directly.
  const stats = prefetchedStats || _readReindexCompletionStats(db, sessionId);
  db.prepare(`INSERT INTO conversation_projection_state
    (ctm_session_id, projection_epoch, ordering_epoch, order_key_state, state, updated_at)
    VALUES (?, 1, 1, ?, 'ready', datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      projection_epoch=conversation_projection_state.projection_epoch+1,
      ordering_epoch=conversation_projection_state.ordering_epoch+1,
      order_key_state=excluded.order_key_state,
      updated_at=datetime('now')
  `).run(sessionId, keyMigration ? 'complete' : String(state.order_key_state || 'unknown'));
  const projectionEpoch = Number(db.prepare(`SELECT projection_epoch FROM conversation_projection_state
    WHERE ctm_session_id=?`).get(sessionId)?.projection_epoch || 0);
  db.prepare(`INSERT INTO conversation_update_outbox
    (ctm_session_id, latest_row_hwm, latest_message_index, latest_timestamp,
     projection_epoch, reason, committed_at, published_at, attempts)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'), NULL, 0)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      latest_row_hwm=excluded.latest_row_hwm,
      latest_message_index=excluded.latest_message_index,
      latest_timestamp=excluded.latest_timestamp,
      projection_epoch=excluded.projection_epoch,
      reason=excluded.reason, published_at=NULL, committed_at=datetime('now')
  `).run(
    sessionId, Number(stats.hwm || 0), Number(stats.max_index ?? -1),
    String(stats.latest_timestamp || ''), projectionEpoch,
    keyMigration ? 'order-key-migration-complete' : 'deferred-reindex-complete',
  );
  db.prepare('DELETE FROM conversation_reindex_plan WHERE ctm_session_id=?').run(sessionId);
  db.prepare('DELETE FROM conversation_reindex_debt WHERE ctm_session_id=?').run(sessionId);
  return { rowsWritten: 0, sessionsCompleted: 1, keyMigrationCompleted: keyMigration };
}

function _reindexDebtSnapshotMatches(current, snapshot) {
  if (!current) return false;
  for (const field of ['phase', 'dirty', 'rows_staged', 'rows_applied', 'stage_base']) {
    if (String(current[field]) !== String(snapshot[field])) return false;
  }
  if (snapshot.phase === 'plan' && Number(snapshot.dirty || 0) === 0) {
    // A proven newer-tail append may extend an open plan without invalidating
    // rows already sorted. Older/equal appends set dirty=1 and fail above.
    return Number(current.total_rows || 0) >= Number(snapshot.total_rows || 0);
  }
  return Number(current.total_rows || 0) === Number(snapshot.total_rows || 0);
}

function _readReindexPlanProgress(db, sessionId, debt = null) {
  const progress = db.prepare(`SELECT COUNT(*) AS total,
    SUM(CASE WHEN staged=1 THEN 1 ELSE 0 END) AS staged,
    SUM(CASE WHEN applied=1 THEN 1 ELSE 0 END) AS applied
    FROM conversation_reindex_plan WHERE ctm_session_id=?`).get(sessionId) || {};
  return {
    total: Number(progress.total || 0),
    // New plans use the debt cursors as the sole write authority. MAX keeps
    // interrupted plans created by the older per-row marker implementation
    // resumable during rollout.
    staged: Math.max(Number(progress.staged || 0), Number(debt?.rows_staged || 0)),
    applied: Math.max(Number(progress.applied || 0), Number(debt?.rows_applied || 0)),
  };
}

function _deletePreparedPlanRows(db, sessionId, rows) {
  if (!rows.length) return 0;
  const placeholders = rows.map(() => '?').join(',');
  return Number(db.prepare(`DELETE FROM conversation_reindex_plan
    WHERE ctm_session_id=? AND row_id IN (${placeholders})`)
    .run(sessionId, ...rows.map((row) => row.row_id)).changes || 0);
}

function _prepareReindexSlice(db, debt, maxRows, options) {
  const sessionId = debt.ctm_session_id;
  const orderKeyState = String(db.prepare(`SELECT order_key_state FROM conversation_projection_state
    WHERE ctm_session_id=?`).get(sessionId)?.order_key_state || 'unknown');
  if (orderKeyMigrationEnabled(options)
      && ['pending', 'normalizing'].includes(orderKeyState)
      && !['stage', 'apply'].includes(debt.phase)) {
    return {
      kind: 'key_migrate',
      orderKeyState,
      rows: db.prepare(`SELECT id, timestamp, order_key, source_seq,
        source_event_key, message_uuid FROM session_message_rows
        WHERE ctm_session_id=?
          AND NOT (substr(order_key, 2, 1)=':' AND substr(order_key, 1, 1) IN ('0','1'))
        ORDER BY order_key, message_uuid LIMIT ?`).all(sessionId, maxRows),
    };
  }

  let effectivePhase = debt.phase;
  let resumeProgress = null;
  if (debt.phase === 'prepare' && Number(debt.dirty || 0) === 1) {
    const progress = _readReindexPlanProgress(db, sessionId, debt);
    if (progress.total > 0 && (progress.staged > 0 || progress.applied > 0)) {
      effectivePhase = progress.staged >= progress.total ? 'apply' : 'stage';
      resumeProgress = progress;
    } else if (progress.total > 0) {
      return {
        kind: 'discard_plan',
        planRows: db.prepare(`SELECT row_id FROM conversation_reindex_plan
          WHERE ctm_session_id=? ORDER BY row_id LIMIT ?`).all(sessionId, Math.min(maxRows, 500)),
        planCount: progress.total,
      };
    }
  }
  if (debt.phase === 'plan' && Number(debt.dirty || 0) === 1) {
    const progress = _readReindexPlanProgress(db, sessionId, debt);
    return {
      kind: 'discard_plan',
      planRows: db.prepare(`SELECT row_id FROM conversation_reindex_plan
        WHERE ctm_session_id=? ORDER BY row_id LIMIT ?`).all(sessionId, Math.min(maxRows, 500)),
      planCount: progress.total,
    };
  }

  if (effectivePhase === 'finalize') {
    const progress = _readReindexPlanProgress(db, sessionId, debt);
    const planRows = db.prepare(`SELECT row_id FROM conversation_reindex_plan
      WHERE ctm_session_id=? ORDER BY row_id LIMIT ?`).all(sessionId, Math.min(maxRows, 500));
    return {
      kind: 'finalize',
      planCount: progress.total,
      planRows,
      completionStats: planRows.length >= progress.total
        ? _readReindexCompletionStats(db, sessionId) : null,
    };
  }

  if (effectivePhase === 'prepare' || effectivePhase === 'waiting_backfill') {
    const progress = _readReindexPlanProgress(db, sessionId, debt);
    if (progress.total > 0) {
      return {
        kind: 'discard_plan',
        planRows: db.prepare(`SELECT row_id FROM conversation_reindex_plan
          WHERE ctm_session_id=? ORDER BY row_id LIMIT ?`).all(sessionId, Math.min(maxRows, 500)),
        planCount: progress.total,
      };
    }
    const totalRows = Number(db.prepare(`SELECT COUNT(*) AS n FROM session_message_rows
      WHERE ctm_session_id=?`).get(sessionId)?.n || 0);
    if (totalRows === 0) {
      return { kind: 'complete_empty', completionStats: _readReindexCompletionStats(db, sessionId) };
    }
    const rows = db.prepare(`SELECT id, message_index FROM session_message_rows
      WHERE ctm_session_id=? ORDER BY ${S.REINDEX_ORDER_BY} LIMIT ?`).all(sessionId, maxRows);
    return {
      kind: 'plan',
      initializePlan: true,
      offset: 0,
      totalRows,
      planCount: 0,
      minIndex: Number(db.prepare(`SELECT COALESCE(MIN(message_index), 0) AS n
        FROM session_message_rows WHERE ctm_session_id=?`).get(sessionId)?.n || 0),
      completionStats: rows.length >= totalRows ? _readReindexCompletionStats(db, sessionId) : null,
      rows,
    };
  }

  if (effectivePhase === 'plan') {
    const offset = Math.max(0, Number(debt.rows_staged || 0));
    const rows = db.prepare(`SELECT id, message_index FROM session_message_rows
      WHERE ctm_session_id=? ORDER BY ${S.REINDEX_ORDER_BY} LIMIT ? OFFSET ?`)
      .all(sessionId, maxRows, offset);
    return {
      kind: 'plan',
      initializePlan: false,
      offset,
      totalRows: Number(debt.total_rows || 0),
      planCount: Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_reindex_plan
        WHERE ctm_session_id=?`).get(sessionId)?.n || 0),
      minIndex: Number(db.prepare(`SELECT COALESCE(MIN(message_index), 0) AS n
        FROM session_message_rows WHERE ctm_session_id=?`).get(sessionId)?.n || 0),
      completionStats: offset + rows.length >= Number(debt.total_rows || 0)
        ? _readReindexCompletionStats(db, sessionId) : null,
      rows,
    };
  }

  if (effectivePhase === 'stage') {
    const offset = Math.max(0, Number(resumeProgress?.staged ?? debt.rows_staged ?? 0));
    return {
      kind: 'stage',
      resumeProgress,
      rows: db.prepare(`SELECT row_id, target_index FROM conversation_reindex_plan
        WHERE ctm_session_id=? ORDER BY target_index LIMIT ? OFFSET ?`)
        .all(sessionId, maxRows, offset),
    };
  }

  const progress = _readReindexPlanProgress(db, sessionId, debt);
  const appliedOffset = Math.max(0, Number(resumeProgress?.applied ?? debt.rows_applied ?? 0));
  const remainingPlan = Math.max(0, progress.total - appliedOffset);
  const rows = db.prepare(`SELECT row_id, target_index FROM conversation_reindex_plan
    WHERE ctm_session_id=? ORDER BY target_index LIMIT ? OFFSET ?`)
    .all(sessionId, maxRows, appliedOffset);
  return {
    kind: 'apply',
    resumeProgress,
    remainingPlan,
    hasOpenGap: _hasOpenTranscriptGap(db, sessionId),
    completionStats: rows.length >= remainingPlan ? _readReindexCompletionStats(db, sessionId) : null,
    rows,
  };
}

function _reindexDebtCounts(db, options = {}) {
  const counts = options.excludeOrderKeyMigrationDebt
    ? db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN d.phase!='parked' AND d.quarantined=0
          AND d.reason!='key-migration'
          AND COALESCE(p.order_key_state, '') NOT IN ('pending','normalizing','reindexing')
          THEN 1 ELSE 0 END) AS actionable,
        SUM(CASE WHEN d.reason='key-migration'
          OR p.order_key_state IN ('pending','normalizing','reindexing')
          THEN 1 ELSE 0 END) AS disabled_migration,
        SUM(CASE WHEN d.phase='parked' THEN 1 ELSE 0 END) AS parked
      FROM conversation_reindex_debt d
      LEFT JOIN conversation_projection_state p ON p.ctm_session_id=d.ctm_session_id`).get()
    : db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN phase!='parked' AND quarantined=0 THEN 1 ELSE 0 END) AS actionable,
        0 AS disabled_migration,
        SUM(CASE WHEN phase='parked' THEN 1 ELSE 0 END) AS parked
      FROM conversation_reindex_debt`).get();
  return {
    total: Number(counts?.total || 0),
    actionable: Number(counts?.actionable || 0),
    disabledMigration: Number(counts?.disabled_migration || 0),
    parked: Number(counts?.parked || 0),
  };
}
exports._projectionSourceHwmEnabled = _projectionSourceHwmEnabled;
exports.memdaLineageGroup = memdaLineageGroup;
exports._projectionAuthority = _projectionAuthority;
exports.isChronologicalOrderKeyEnabled = isChronologicalOrderKeyEnabled;
exports.chronologicalOrderBy = chronologicalOrderBy;
exports._hash = _hash;
exports._stableRowUuid = _stableRowUuid;
exports._contentHash = _contentHash;
exports._rowMeta = _rowMeta;
exports.classifyConversationRowKind = classifyConversationRowKind;
exports._orderKey = _orderKey;
exports._validate = _validate;
exports._inject = _inject;
exports.orderKeyMigrationEnabled = orderKeyMigrationEnabled;
exports._reindexBoundedLoadEnabled = _reindexBoundedLoadEnabled;
exports._cursorDecoupleEnabled = _cursorDecoupleEnabled;
exports._isCanonicalOrderKey = _isCanonicalOrderKey;
exports._memdaOrdinalCeiling = _memdaOrdinalCeiling;
exports._orderKeyLaunderGuardBlockedCount = _orderKeyLaunderGuardBlockedCount;
exports._resetOrderKeyLaunderGuardBlockedCountForTest = _resetOrderKeyLaunderGuardBlockedCountForTest;
exports._normalizedOrderKey = _normalizedOrderKey;
exports._legacyBackfillIdentityKey = _legacyBackfillIdentityKey;
exports.seedConversationOrderKeyMigrationDebt = seedConversationOrderKeyMigrationDebt;
exports._loadReindexRows = _loadReindexRows;
exports._reindexBoundary = _reindexBoundary;
exports._reindexDense = _reindexDense;
exports._recordReindexDebt = _recordReindexDebt;
exports._resolveInlineMaxRows = _resolveInlineMaxRows;
exports._nextAppendIndex = _nextAppendIndex;
exports._maybeReindexDense = _maybeReindexDense;
exports._tableExists = _tableExists;
exports._hasOpenTranscriptGap = _hasOpenTranscriptGap;
exports._reindexAtomicDrainEnabled = _reindexAtomicDrainEnabled;
exports._giantSessionRowCap = _giantSessionRowCap;
exports._giantSessionIdleMs = _giantSessionIdleMs;
exports._quarantineThreshold = _quarantineThreshold;
exports._rowCountForSession = _rowCountForSession;
exports._recordReindexFailure = _recordReindexFailure;
exports._drainConversationReindexDebtAtomic = _drainConversationReindexDebtAtomic;
exports._readReindexCompletionStats = _readReindexCompletionStats;
exports._completeReindexDebt = _completeReindexDebt;
exports._reindexDebtSnapshotMatches = _reindexDebtSnapshotMatches;
exports._readReindexPlanProgress = _readReindexPlanProgress;
exports._deletePreparedPlanRows = _deletePreparedPlanRows;
exports._prepareReindexSlice = _prepareReindexSlice;
exports._reindexDebtCounts = _reindexDebtCounts;
