'use strict';

const crypto = require('node:crypto');
const { HISTORY_LIFETIME_COLUMN_SQL } = require('./conversation-session-generation-schema');
const {
  providerMessageDigestFor,
  timelineIndexForProviderMessageDigest,
  truncateStableKeyRefusal,
} = require('./conversation-provider-message-identity');
const { ensureTurnIndexSchema, refreshTurnIndexAfterBatch } = require('./conversation-turn-index');

const {
  admitDurableText,
  contentHash,
} = require('@memda/shared/conversation-admission');

const DEFAULT_READ_LIMIT = 500;
const MAX_READ_LIMIT = 2_000;

// The clock's tables are migration v61's; its helpers are lib/conversation-item-clock.js.
const {
  stampConversationBatchClock, seedConversationClockPage,
} = require('./conversation-item-clock');
const { ensureConversationItemClockSchema } = require('./migrations/v61-conversation-item-clock');
// Canonical source custody (v63) — the sanctioned ensure owns the column/index DDL.
const { ensureConversationOriginCustodySchema } = require('./migrations/v63-conversation-origin-custody');
const {
  applyConversationOriginCustody, conversationItemsInvalidateCustody,
} = require('./conversation-origin-custody');

// These triggers keep the external-content FTS index in sync; table rebuilds recreate them transactionally (v25 migration).
const CONVERSATION_FTS_TRIGGERS_DDL = `
    CREATE TRIGGER IF NOT EXISTS conversation_text_v2_ai
    AFTER INSERT ON conversation_text_items_v2 BEGIN
      INSERT INTO conversation_text_fts_v2(rowid, text) VALUES (new.item_id, new.text);
      UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_insert';
    END;

    CREATE TRIGGER IF NOT EXISTS conversation_text_v2_ad
    AFTER DELETE ON conversation_text_items_v2 BEGIN
      INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rowid, text)
      VALUES ('delete', old.item_id, old.text);
      UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_delete';
    END;

    CREATE TRIGGER IF NOT EXISTS conversation_text_v2_au
    AFTER UPDATE OF text ON conversation_text_items_v2
    WHEN old.text IS NOT new.text
    BEGIN
      INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rowid, text)
      VALUES ('delete', old.item_id, old.text);
      INSERT INTO conversation_text_fts_v2(rowid, text) VALUES (new.item_id, new.text);
      UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_update';
    END;
`;

// The two indexes on conversation_text_items_v2, for the same reason.
const CONVERSATION_ITEM_INDEXES_DDL = `
    CREATE INDEX IF NOT EXISTS conversation_text_items_v2_session_turn
      ON conversation_text_items_v2(session_id, turn_id, created_at_ms, item_id);

    -- The per-batch replay probe for Codex resume-child rollouts.
    CREATE INDEX IF NOT EXISTS conversation_text_items_v2_session_digest
      ON conversation_text_items_v2(session_id, provider_message_digest);
`;

// PARTIAL, and separate from the block above, because `provenance` is owned by
// the migration ladder (v25) -- on a handle the ladder has not reached, the
// column does not exist and this DDL cannot be run. It covers the hot ingest
// lane's per-tick owner lookup (lib/transcript-store.js `_storedHumanTurns`),
// which without it scans every row of the session on every tick.
const CONVERSATION_ITEM_HUMAN_PROMPT_INDEX_DDL = `
    CREATE INDEX IF NOT EXISTS conversation_text_items_v2_session_human_prompt
      ON conversation_text_items_v2(session_id, stable_key)
      WHERE kind='user_prompt' AND provenance='human';
`;

function ensureConversationStoreV2(db) {
  if (!db) throw new TypeError('db is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt',
        'context_note',
        'assistant_final',
        'assistant_progress',
        'assistant_reasoning',
        'reasoning_hidden',
        'activity_summary', -- RETIRED: purged by v27, refused by admission; kept in the CHECK so live tables need no rebuild
        'assistant_progress_summary',
        'assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden'),
      content_hash BLOB NOT NULL,
      provenance TEXT NOT NULL DEFAULT '' CHECK (provenance IN (
        '', 'human', 'peer', 'task_notification', 'local_command', 'skill_load',
        'compaction', 'interrupted', 'harness_context', 'subagent'
      )),
      provider TEXT NOT NULL,
      model TEXT,
      source_event_digest TEXT NOT NULL DEFAULT '',
      provider_message_digest TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      content_version INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER,
      UNIQUE (session_id, stable_key)
    ) STRICT;

    ${CONVERSATION_ITEM_INDEXES_DDL}

    CREATE TABLE IF NOT EXISTS conversation_item_placement_v2 (
      session_id TEXT NOT NULL,
      stable_key TEXT NOT NULL,
      position_key TEXT NOT NULL,
      visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
      PRIMARY KEY (session_id, stable_key),
      UNIQUE (session_id, position_key),
      FOREIGN KEY (session_id, stable_key)
        REFERENCES conversation_text_items_v2(session_id, stable_key)
        ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;

    CREATE TABLE IF NOT EXISTS conversation_ingest_cursor_v2 (
      source_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
      source_size INTEGER NOT NULL CHECK (source_size >= 0),
      parser_version INTEGER NOT NULL CHECK (parser_version >= 0),
      accepted_digest BLOB NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID, STRICT;

    CREATE TABLE IF NOT EXISTS conversation_session_generation_v2 (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 2 CHECK (generation >= 2),
      source_id TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      parser_version INTEGER NOT NULL CHECK (parser_version >= 0),
      updated_at_ms INTEGER NOT NULL,
      ${HISTORY_LIFETIME_COLUMN_SQL}
    ) WITHOUT ROWID, STRICT;

    CREATE TABLE IF NOT EXISTS conversation_projection_outbox_v2 (
      event_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      change_kind TEXT NOT NULL CHECK (change_kind IN ('new', 'corrected', 'placement', 'deleted')),
      content_hash BLOB NOT NULL,
      created_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER,
      FOREIGN KEY (stable_key) REFERENCES conversation_text_items_v2(stable_key)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS conversation_projection_outbox_v2_pending
      ON conversation_projection_outbox_v2(published_at_ms, event_id);

    CREATE INDEX IF NOT EXISTS conversation_projection_outbox_v2_session_event
      ON conversation_projection_outbox_v2(session_id, event_id, change_kind);

    CREATE TABLE IF NOT EXISTS conversation_storage_metrics_v2 (
      metric TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0)
    ) WITHOUT ROWID, STRICT;

    INSERT INTO conversation_storage_metrics_v2(metric, value)
      VALUES ('fts_insert', 0), ('fts_update', 0), ('fts_delete', 0)
      ON CONFLICT(metric) DO NOTHING;

    CREATE VIRTUAL TABLE IF NOT EXISTS conversation_text_fts_v2 USING fts5(
      text,
      content='conversation_text_items_v2',
      content_rowid='item_id',
      tokenize='unicode61'
    );

    ${CONVERSATION_FTS_TRIGGERS_DDL}
  `);
  // Reached here too, so a store built outside the ladder still has the clock tables.
  ensureConversationItemClockSchema({ getDb: () => db });
  // Same DDL owner as migration v63, so a fresh store and a migrated one cannot drift.
  ensureConversationOriginCustodySchema(db);
  ensureTurnIndexSchema(db);
  const textColumns = new Set(db.prepare('PRAGMA table_info(conversation_text_items_v2)').all().map((row) => row.name));
  if (!textColumns.has('source_event_digest')) {
    db.exec("ALTER TABLE conversation_text_items_v2 ADD COLUMN source_event_digest TEXT NOT NULL DEFAULT ''");
  }
  if (!textColumns.has('provider_message_digest')) {
    db.exec("ALTER TABLE conversation_text_items_v2 ADD COLUMN provider_message_digest TEXT NOT NULL DEFAULT ''");
  }
  // The ladder owns `provenance` (migration v25), and v25 re-creates this index
  // itself after its table swap. On a handle that has already been through the
  // ladder this is a no-op; on one that has not, the column is genuinely absent
  // and there is nothing to index yet.
  if (textColumns.has('provenance')) db.exec(CONVERSATION_ITEM_HUMAN_PROMPT_INDEX_DDL);
}

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _hashBytes(hex) {
  return Buffer.from(hex, 'hex');
}

function _sameBytes(value, expected) {
  return Buffer.isBuffer(value) && value.equals(expected);
}

function _acceptedDigest(items, removals = []) {
  const hash = crypto.createHash('sha256').update('conversation-batch-v2\0');
  for (const entry of [...items].sort((a, b) => a.item.stableKey.localeCompare(b.item.stableKey))) {
    hash.update(entry.item.stableKey).update('\0');
    hash.update(entry.hash).update('\0');
    hash.update(entry.item.positionKey).update('\0');
  }
  // Preserve the legacy digest byte-for-byte for ordinary additive batches.
  // Existing cursors therefore remain true no-ops after this capability ships.
  if (removals.length) {
    hash.update('removals\0');
    for (const removal of removals) {
      hash.update(removal.sessionId).update('\0');
      hash.update(removal.stableKey).update('\0');
    }
  }
  return hash.digest();
}

function _normalizeCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') throw new TypeError('cursor is required');
  const normalized = {
    sourceId: String(cursor.sourceId || '').trim(),
    provider: String(cursor.provider || '').trim().toLowerCase(),
    sourceFingerprint: String(cursor.sourceFingerprint || '').trim(),
    byteOffset: Number(cursor.byteOffset),
    sourceSize: Number(cursor.sourceSize),
    parserVersion: Number(cursor.parserVersion),
  };
  if (!normalized.sourceId || !normalized.provider || !normalized.sourceFingerprint
      || !Number.isSafeInteger(normalized.byteOffset) || normalized.byteOffset < 0
      || !Number.isSafeInteger(normalized.sourceSize) || normalized.sourceSize < 0
      || !Number.isSafeInteger(normalized.parserVersion) || normalized.parserVersion < 0
      || normalized.byteOffset > normalized.sourceSize) {
    throw new TypeError('invalid conversation ingest cursor');
  }
  return normalized;
}

function _normalizeItems(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const byStableKey = new Map();
  for (const candidate of items) {
    const sourceEventKey = String(candidate?.sourceEventKey || '');
    const providerMessageId = String(candidate?.providerMessageId || '');
    const sourceEventDigest = String(candidate?.sourceEventDigest || '');
    const providerMessageDigest = String(candidate?.providerMessageDigest || '');
    for (const [name, digest] of [
      ['sourceEventDigest', sourceEventDigest],
      ['providerMessageDigest', providerMessageDigest],
    ]) {
      if (digest && !/^[a-f0-9]{64}$/.test(digest)) throw new TypeError(`${name} must be a SHA-256 hex digest`);
    }
    const admissionCandidate = { ...candidate };
    delete admissionCandidate.sourceEventKey;
    delete admissionCandidate.providerMessageId;
    delete admissionCandidate.sourceEventDigest;
    delete admissionCandidate.providerMessageDigest;
    const admitted = admitDurableText(admissionCandidate);
    if (admitted.action !== 'persist_text') {
      throw new TypeError(`conversation item is not admissible: ${admitted.reason}`);
    }
    const durable = {
      ...admitted.item,
      sourceEventDigest: sourceEventDigest || (sourceEventKey
        ? crypto.createHash('sha256').update(sourceEventKey).digest('hex') : ''),
      providerMessageDigest: providerMessageDigest || providerMessageDigestFor(providerMessageId),
    };
    const hash = contentHash(durable.kind, durable.text);
    const prior = byStableKey.get(durable.stableKey);
    if (prior && (prior.hash !== hash || prior.item.positionKey !== durable.positionKey)) {
      throw new TypeError(`conflicting durable item for stable key ${durable.stableKey}`);
    }
    byStableKey.set(durable.stableKey, { item: durable, hash });
  }
  return [...byStableKey.values()];
}

function _normalizeRemovals(removals) {
  if (removals == null) return [];
  if (!Array.isArray(removals)) throw new TypeError('removals must be an array');
  const byIdentity = new Map();
  for (const candidate of removals) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new TypeError('conversation removal must be an object');
    }
    const extraFields = Object.keys(candidate)
      .filter((field) => field !== 'sessionId' && field !== 'stableKey');
    if (extraFields.length) throw new TypeError(`conversation removal has unknown field ${extraFields[0]}`);
    if (typeof candidate.sessionId !== 'string' || typeof candidate.stableKey !== 'string') {
      throw new TypeError('conversation removal identities must be strings');
    }
    const sessionId = candidate.sessionId.trim();
    const stableKey = candidate.stableKey.trim();
    if (!sessionId || !stableKey) throw new TypeError('conversation removal identities are required');
    byIdentity.set(`${sessionId}\0${stableKey}`, { sessionId, stableKey });
  }
  return [...byIdentity.values()].sort((a, b) => (
    a.sessionId.localeCompare(b.sessionId) || a.stableKey.localeCompare(b.stableKey)
  ));
}

function _coalesceEquivalentItems(db, items) {
  if (!items.length) return items;
  const migrationCursor = db.prepare(`
    SELECT updated_at_ms FROM conversation_ingest_cursor_v2
     WHERE source_id='migration:session_message_rows:v2'
  `).get();
  if (!migrationCursor) return items;
  const migrationCutoffMs = Math.max(0, Number(migrationCursor.updated_at_ms) || 0);
  const selectExisting = db.prepare(`
    SELECT stable_key FROM conversation_text_items_v2
     WHERE stable_key=?
        OR (session_id=? AND kind=? AND content_hash=? AND created_at_ms=? AND provider=?)
     ORDER BY (stable_key=?) DESC,item_id LIMIT 2
  `);
  return items.map((entry) => {
    // Only historical rows that existed when the legacy backfill finished can
    // overlap that migration. New live tail items stay on the one-query-free
    // path and keep normal source identity semantics.
    if (entry.item.createdAtMs > migrationCutoffMs) return entry;
    const existing = selectExisting.all(
      entry.item.stableKey,
      entry.item.sessionId,
      entry.item.kind,
      _hashBytes(entry.hash),
      entry.item.createdAtMs,
      entry.item.provider,
      entry.item.stableKey,
    );
    if (existing.some((row) => row.stable_key === entry.item.stableKey)) return entry;
    if (existing.length !== 1) return entry;
    return {
      ...entry,
      item: { ...entry.item, stableKey: existing[0].stable_key },
    };
  });
}

function _cursorMatches(row, cursor, acceptedDigest) {
  return !!row
    && row.provider === cursor.provider
    && row.source_fingerprint === cursor.sourceFingerprint
    && Number(row.byte_offset) === cursor.byteOffset
    && Number(row.source_size) === cursor.sourceSize
    && Number(row.parser_version) === cursor.parserVersion
    && _sameBytes(row.accepted_digest, acceptedDigest);
}

function _cursorPositionMatches(row, cursor) {
  return !!row
    && row.provider === cursor.provider
    && row.source_fingerprint === cursor.sourceFingerprint
    && Number(row.byte_offset) === cursor.byteOffset
    && Number(row.source_size) === cursor.sourceSize
    && Number(row.parser_version) === cursor.parserVersion;
}

// A Codex resume child replays its parent's messages verbatim, under
// fresh stable keys. An item whose provider_message_digest is ALREADY stored
// for this session under a DIFFERENT stable key is that replay — skip it
// instead of storing a second copy of the same provider message. One indexed
// probe per (session, batch), never one per item.
// The probe's IN (…) list is chunked rather than built from the whole batch:
// an unbounded list is one `SQLITE_MAX_VARIABLE_NUMBER` away from throwing
// "too many SQL variables" mid-ingest. Measured on this build the ceiling is
// 32766 (older/other builds ship 999), and a first ingest of a large rollout is
// exactly the batch that approaches it — so the bound is the code's, not the
// driver's.
const REPLAY_PROBE_CHUNK = 500;

function _dropProviderReplays(db, entries) {
  const digestsBySession = new Map();
  for (const entry of entries) {
    const { sessionId, providerMessageDigest } = entry.item;
    if (!providerMessageDigest) continue;
    if (!digestsBySession.has(sessionId)) digestsBySession.set(sessionId, new Set());
    digestsBySession.get(sessionId).add(providerMessageDigest);
  }
  if (!digestsBySession.size) return { items: entries, replayDeduped: 0 };

  // `${sessionId}\0${digest}` -> Set(stable keys already stored for it)
  const stored = new Map();
  for (const [sessionId, digests] of digestsBySession) {
    const list = [...digests];
    for (let at = 0; at < list.length; at += REPLAY_PROBE_CHUNK) {
      const chunk = list.slice(at, at + REPLAY_PROBE_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db.prepare(
        'SELECT stable_key,provider_message_digest FROM conversation_text_items_v2'
        + ` WHERE session_id=? AND provider_message_digest IN (${placeholders})`,
      ).all(sessionId, ...chunk);
      for (const row of rows) {
        const key = `${sessionId}\0${row.provider_message_digest}`;
        if (!stored.has(key)) stored.set(key, new Set());
        stored.get(key).add(row.stable_key);
      }
    }
  }

  // A resume child can replay a provider message the parent contributed to the
  // SAME batch, so the in-batch winner has to be chosen here too: earliest
  // position key wins (it is the copy the reader will show first), every later
  // copy is the replay. Without this, one batch could persist two rows for one
  // provider message and the stored-row probe above would never see them.
  const winnerByDigest = new Map();
  for (const entry of entries) {
    const { sessionId, providerMessageDigest, positionKey } = entry.item;
    if (!providerMessageDigest) continue;
    const key = `${sessionId}\0${providerMessageDigest}`;
    const incumbent = winnerByDigest.get(key);
    if (!incumbent || String(positionKey) < String(incumbent.item.positionKey)) {
      winnerByDigest.set(key, entry);
    }
  }

  let replayDeduped = 0;
  const items = entries.filter((entry) => {
    const { sessionId, stableKey, providerMessageDigest } = entry.item;
    if (!providerMessageDigest) return true;
    const key = `${sessionId}\0${providerMessageDigest}`;
    if (winnerByDigest.get(key) !== entry) {
      replayDeduped += 1;
      return false;
    }
    const owners = stored.get(key);
    // The item's OWN stored row must still take its ordinary correction path.
    if (!owners || owners.has(stableKey)) return true;
    replayDeduped += 1;
    return false;
  });
  return { items, replayDeduped };
}

// A removal re-added in the same batch is a re-placement; add wins.
function partitionReplacedRemovals(removals, admittedIdentities) {
  const isReplaced = (r) => admittedIdentities.has(`${r.sessionId}\0${r.stableKey}`);
  return { removals: removals.filter((r) => !isReplaced(r)), replaced: removals.filter(isReplaced) };
}

// The receiver's delete (deleteConversationItemsByStableKeyV2) moved to lib/prompt-purge-v2.js.

function commitConversationBatchV2(db, batch = {}) {
  if (!db) throw new TypeError('db is required');
  if (!_tableExists(db, 'conversation_text_items_v2')
      || !_tableExists(db, 'conversation_session_generation_v2')) {
    ensureConversationStoreV2(db);
  }
  const normalizedItems = _coalesceEquivalentItems(db, _normalizeItems(batch.items));
  const { items, replayDeduped } = _dropProviderReplays(db, normalizedItems);
  const admittedIdentities = new Set(items.map(({ item: d }) => `${d.sessionId}\0${d.stableKey}`));
  const { removals, replaced } = partitionReplacedRemovals(_normalizeRemovals(batch.removals), admittedIdentities);
  const cursor = _normalizeCursor(batch.cursor);
  const snapshotComplete = batch.snapshotComplete === true;
  const snapshotSessionId = String(
    batch.snapshotSessionId || items[0]?.item?.sessionId || removals[0]?.sessionId || '',
  ).trim();
  if (snapshotComplete && !snapshotSessionId) {
    throw new TypeError('snapshotSessionId is required for a complete snapshot');
  }
  if (snapshotComplete && items.some((entry) => entry.item.sessionId !== snapshotSessionId)) {
    throw new TypeError('complete snapshot items must belong to snapshotSessionId');
  }
  const nowMs = Number(batch.nowMs ?? Date.now());
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError('nowMs must be a non-negative safe integer');
  const acceptedDigest = _acceptedDigest(items, removals);
  const priorCursor = db.prepare('SELECT * FROM conversation_ingest_cursor_v2 WHERE source_id=?').get(cursor.sourceId);

  // A content-empty batch parked at this exact cursor position must keep the PRIOR accepted digest: an
  // ordinary end-of-file replay of an unchanged source is a true zero-write operation, never a rewrite of
  // the last non-empty batch digest with the empty-batch digest (which would make the next identical
  // content batch look like new content).
  const contentEmptyAtCursor = !snapshotComplete && items.length === 0 && removals.length === 0;
  const preserveAcceptedDigest = contentEmptyAtCursor && _cursorPositionMatches(priorCursor, cursor);
  // A batch that SUPPLIES a sealed origin-binding map is never a pure cursor/digest no-op. An
  // authority-only completion of a row an earlier batch admitted has to enter the transaction, so its
  // metadata change is atomic with exactly one outbox row and one clock seq — and an identical replay of
  // that binding still writes nothing. A batch with no bindings keeps the historical no-op byte for byte.
  const bindingCount = batch.originBindings instanceof Map ? batch.originBindings.size : 0;
  const fastPath = !snapshotComplete && bindingCount === 0
    && (_cursorMatches(priorCursor, cursor, acceptedDigest) || preserveAcceptedDigest);
  // The accepted digest covers CONTENT (key/hash/position) and the content hash is contentHash(kind, text)
  // — it does NOT cover provenance. So a batch whose only difference is a provenance tighten would match
  // the digest and be swallowed here, leaving an owner proof on a row that is no longer a human prompt.
  // The custody module answers, bounded and read-only, whether any stored proof this batch carries would
  // stop describing its row; an overflow answers conservatively (bypass). No bindings + nothing to
  // invalidate remains a true zero-write no-op, exactly as before.
  if (fastPath && !conversationItemsInvalidateCustody(db, { items }).invalidating) {
    return { ..._result('noop'), replayDeduped };
  }

  const run = db.transaction(() => {
    const selectItem = db.prepare(`
      SELECT stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
             source_event_digest,provider_message_digest,created_at_ms
        FROM conversation_text_items_v2 WHERE stable_key=?
    `);
    const insertItem = db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
         source_event_digest,provider_message_digest,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const correctItem = db.prepare(`
      UPDATE conversation_text_items_v2
         SET turn_id=?,kind=?,text=?,content_hash=?,provenance=?,provider=?,model=?,
             source_event_digest=?,provider_message_digest=?,created_at_ms=?,
             content_version=content_version+1,updated_at_ms=?
       WHERE stable_key=? AND (content_hash IS NOT ? OR kind IS NOT ?)
    `);
    // `provenance` rides the metadata path, not the correction path: it can
    // change without the text or the kind changing (peer -> harness_context on
    // a re-classify), and correctItem only fires on a content/kind change.
    const updateItemMetadata = db.prepare(`
      UPDATE conversation_text_items_v2
         SET turn_id=?,provenance=?,provider=?,model=?,source_event_digest=?,provider_message_digest=?,created_at_ms=?
       WHERE stable_key=?
         AND (turn_id IS NOT ? OR provenance IS NOT ? OR provider IS NOT ? OR model IS NOT ?
           OR source_event_digest IS NOT ? OR provider_message_digest IS NOT ? OR created_at_ms IS NOT ?)
    `);
    const selectPlacement = db.prepare(`
      SELECT position_key,visible FROM conversation_item_placement_v2
       WHERE session_id=? AND stable_key=?
    `);
    const selectPlacementAtPosition = db.prepare(`
      SELECT stable_key,position_key FROM conversation_item_placement_v2
       WHERE session_id=? AND position_key=?
    `);
    const parkPlacement = db.prepare(`
      UPDATE conversation_item_placement_v2 SET position_key=?
       WHERE session_id=? AND stable_key=?
    `);
    const upsertPlacement = db.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
      VALUES (?,?,?,1)
      ON CONFLICT(session_id,stable_key) DO UPDATE SET
        position_key=excluded.position_key,
        visible=excluded.visible
      WHERE position_key IS NOT excluded.position_key OR visible IS NOT excluded.visible
    `);
    const selectRemovalPlacement = db.prepare(`
      SELECT p.position_key,p.visible,i.content_hash
        FROM conversation_item_placement_v2 p
        JOIN conversation_text_items_v2 i ON i.stable_key=p.stable_key
       WHERE p.session_id=? AND p.stable_key=?
    `);
    const hidePlacement = db.prepare(`
      UPDATE conversation_item_placement_v2
         SET position_key=?,visible=0
       WHERE session_id=? AND stable_key=?
         AND (position_key IS NOT ? OR visible IS NOT 0)
    `);
    const insertOutbox = db.prepare(`
      INSERT INTO conversation_projection_outbox_v2
        (stable_key,session_id,change_kind,content_hash,created_at_ms)
      VALUES (?,?,?,?,?)
    `);
    const selectGeneration = db.prepare(`
      SELECT generation,source_id,source_fingerprint,parser_version
        FROM conversation_session_generation_v2 WHERE session_id=?
    `);
    const selectMaxVisiblePosition = db.prepare(`
      SELECT position_key
        FROM conversation_item_placement_v2
       WHERE session_id=? AND visible=1
       ORDER BY position_key DESC,stable_key DESC
       LIMIT 1
    `);
    const insertGeneration = db.prepare(`
      INSERT INTO conversation_session_generation_v2
        (session_id,generation,source_id,source_fingerprint,parser_version,updated_at_ms,history_lifetime_id)
      VALUES (?,2,?,?,?,?,lower(hex(randomblob(16))))
    `);
    const bumpGeneration = db.prepare(`
      UPDATE conversation_session_generation_v2
         SET generation=generation+1,source_id=?,source_fingerprint=?,parser_version=?,updated_at_ms=?
       WHERE session_id=?
    `);
    const refreshGenerationSource = db.prepare(`
      UPDATE conversation_session_generation_v2
         SET source_id=?,source_fingerprint=?,parser_version=?,updated_at_ms=?
       WHERE session_id=?
    `);

    let contentChanges = 0, placementChanges = 0, supersededPlacements = 0, removalChanges = 0, outboxChanges = 0;
    const insertionStats = { inserted: 0, corrected: 0, insertedUserPrompts: 0,
      insertedAssistantItems: 0, maxInsertedItemId: 0 };
    const changed = new Map(), invalidatedSessionIds = new Set();
    const priorMaxPositionBySession = new Map();

    for (const { item: durable } of items) {
      if (priorMaxPositionBySession.has(durable.sessionId)) continue;
      priorMaxPositionBySession.set(
        durable.sessionId,
        selectMaxVisiblePosition.get(durable.sessionId)?.position_key || null,
      );
    }

    for (const removal of removals) {
      const placement = selectRemovalPlacement.get(removal.sessionId, removal.stableKey);
      if (!placement || Number(placement.visible) !== 1) continue;
      const tombstonePosition = `\u0001deleted:${removal.stableKey}`;
      const info = hidePlacement.run(
        tombstonePosition,
        removal.sessionId,
        removal.stableKey,
        tombstonePosition,
      );
      placementChanges += info.changes;
      removalChanges += info.changes;
      if (info.changes) {
        invalidatedSessionIds.add(removal.sessionId);
        changed.set(removal.stableKey, {
          kind: 'deleted',
          hashBytes: placement.content_hash,
          sessionId: removal.sessionId,
        });
      }
    }

    if (snapshotComplete) {
      const acceptedKeys = new Set(items.map((entry) => entry.item.stableKey));
      const existingPlacements = db.prepare(`
        SELECT p.stable_key,p.position_key,p.visible,i.content_hash
          FROM conversation_item_placement_v2 p
          JOIN conversation_text_items_v2 i ON i.stable_key=p.stable_key
         WHERE p.session_id=?
      `).all(snapshotSessionId);
      for (const placement of existingPlacements) {
        if (acceptedKeys.has(placement.stable_key)) continue;
        const tombstonePosition = `\u0001deleted:${placement.stable_key}`;
        const info = hidePlacement.run(
          tombstonePosition,
          snapshotSessionId,
          placement.stable_key,
          tombstonePosition,
        );
        placementChanges += info.changes;
        removalChanges += info.changes;
        if (info.changes) {
          invalidatedSessionIds.add(snapshotSessionId);
          changed.set(placement.stable_key, {
            kind: 'deleted',
            hashBytes: placement.content_hash,
            sessionId: snapshotSessionId,
          });
        }
      }
    }

    // SQLite unique constraints are immediate, so a direct A<->B position
    // swap would fail on the first UPDATE. Park only the rows that currently
    // block another moving item, then apply every final position below. The
    // text table and its FTS triggers are untouched by this narrow maneuver.
    const desiredPositions = new Map(items.map(({ item: durable }) => [
      `${durable.sessionId}\0${durable.stableKey}`,
      durable.positionKey,
    ]));
    const blockers = new Map();
    for (const { item: durable } of items) {
      const occupied = selectPlacementAtPosition.get(durable.sessionId, durable.positionKey);
      if (!occupied || occupied.stable_key === durable.stableKey) continue;
      const blockerKey = `${durable.sessionId}\0${occupied.stable_key}`;
      const blockerTarget = desiredPositions.get(blockerKey);
      if (blockerTarget != null && blockerTarget !== occupied.position_key) {
        blockers.set(blockerKey, { sessionId: durable.sessionId, stableKey: occupied.stable_key });
      }
    }
    for (const blocker of blockers.values()) {
      parkPlacement.run(
        `\u0001moving:${blocker.stableKey}`,
        blocker.sessionId,
        blocker.stableKey,
      );
    }

    for (const entry of items) {
      const durable = entry.item;
      const hashBytes = _hashBytes(entry.hash);
      const prior = selectItem.get(durable.stableKey);
      if (prior && prior.session_id !== durable.sessionId) {
        throw new Error(`stable key ${durable.stableKey} is already owned by another session`);
      }
      if (!prior) {
        const insertInfo = insertItem.run(
          durable.stableKey,
          durable.sessionId,
          durable.turnId,
          durable.kind,
          durable.text,
          hashBytes,
          durable.provenance,
          durable.provider,
          durable.model,
          durable.sourceEventDigest,
          durable.providerMessageDigest,
          durable.createdAtMs,
        );
        contentChanges += 1;
        insertionStats.inserted += 1;
        if (durable.kind === 'user_prompt') insertionStats.insertedUserPrompts += 1;
        else insertionStats.insertedAssistantItems += 1;
        insertionStats.maxInsertedItemId = Math.max(insertionStats.maxInsertedItemId,
          Number(insertInfo.lastInsertRowid || 0));
        changed.set(durable.stableKey, { kind: 'new', hashBytes, sessionId: durable.sessionId });
      } else if (!_sameBytes(prior.content_hash, hashBytes) || prior.kind !== durable.kind) {
        const info = correctItem.run(
          durable.turnId,
          durable.kind,
          durable.text,
          hashBytes,
          durable.provenance,
          durable.provider,
          durable.model,
          durable.sourceEventDigest,
          durable.providerMessageDigest,
          durable.createdAtMs,
          nowMs,
          durable.stableKey,
          hashBytes,
          durable.kind,
        );
        contentChanges += info.changes;
        insertionStats.corrected += info.changes;
        if (info.changes) {
          invalidatedSessionIds.add(durable.sessionId);
          changed.set(durable.stableKey, { kind: 'corrected', hashBytes, sessionId: durable.sessionId });
        }
      } else {
        if (prior.turn_id !== durable.turnId
            || prior.provenance !== durable.provenance
            || prior.provider !== durable.provider
            || prior.model !== durable.model
            || prior.source_event_digest !== durable.sourceEventDigest
            || prior.provider_message_digest !== durable.providerMessageDigest
            || Number(prior.created_at_ms) !== durable.createdAtMs) {
          invalidatedSessionIds.add(durable.sessionId);
        }
        const meta = updateItemMetadata.run(
          durable.turnId,
          durable.provenance,
          durable.provider,
          durable.model,
          durable.sourceEventDigest,
          durable.providerMessageDigest,
          durable.createdAtMs,
          durable.stableKey,
          durable.turnId,
          durable.provenance,
          durable.provider,
          durable.model,
          durable.sourceEventDigest,
          durable.providerMessageDigest,
          durable.createdAtMs,
        ); if (meta.changes && !changed.has(durable.stableKey)) changed.set(durable.stableKey, { kind: 'corrected', hashBytes, sessionId: durable.sessionId }); // A metadata-only change still reaches the feed
      }

      const priorPosition = selectPlacement.get(durable.sessionId, durable.stableKey);
      if (!priorPosition || priorPosition.position_key !== durable.positionKey || Number(priorPosition.visible) !== 1) {
        // Re-identified twin:
        // a position key embeds the source event's order key, so ONE position == ONE source
        // event. An incumbent at the target position with a DIFFERENT stable key that the park
        // maneuver above did not move (it only parks in-batch movers) is the same event under a
        // superseded identity (e.g. session_message_rows.message_uuid rewritten by an identity
        // migration after the first admission — observed once: a row 0, provider uuid
        // vs 40-hex row hash). The newcomer carries the CURRENT recipe and must win or every
        // re-migration crashes forever on UNIQUE(session_id, position_key); tombstone the
        // incumbent (hidden, outboxed 'deleted') so exactly one copy stays visible.
        const occupiedAtTarget = selectPlacementAtPosition.get(durable.sessionId, durable.positionKey);
        if (occupiedAtTarget && occupiedAtTarget.stable_key !== durable.stableKey) {
          const incumbent = selectRemovalPlacement.get(durable.sessionId, occupiedAtTarget.stable_key);
          const supersededPosition = `\u0001superseded:${occupiedAtTarget.stable_key}`;
          const hidden = hidePlacement.run(
            supersededPosition,
            durable.sessionId,
            occupiedAtTarget.stable_key,
            supersededPosition,
          );
          placementChanges += hidden.changes;
          if (hidden.changes) {
            supersededPlacements += 1;
            invalidatedSessionIds.add(durable.sessionId);
            changed.set(occupiedAtTarget.stable_key, {
              kind: 'deleted',
              hashBytes: incumbent ? incumbent.content_hash : null,
              sessionId: durable.sessionId,
            });
          }
        }
        const info = upsertPlacement.run(durable.sessionId, durable.stableKey, durable.positionKey);
        placementChanges += info.changes;
        const priorMaxPosition = priorMaxPositionBySession.get(durable.sessionId);
        if (info.changes && (priorPosition
            || (priorMaxPosition !== null && durable.positionKey < priorMaxPosition))) {
          invalidatedSessionIds.add(durable.sessionId);
        }
        if (info.changes && !changed.has(durable.stableKey)) {
          changed.set(durable.stableKey, { kind: 'placement', hashBytes, sessionId: durable.sessionId });
        }
      }
    }

    // Custody rides THIS transaction; only a process-local shared-binder seal can set it.
    const custody = applyConversationOriginCustody(db, { items, originBindings: batch.originBindings, changed });
    for (const [stableKey, change] of changed) {
      insertOutbox.run(stableKey, change.sessionId, change.kind, change.hashBytes, nowMs);
      outboxChanges += 1;
    }

    // Clock every key this batch changed (live or tombstone). The clock module owns the
    // local-vs-replica seq semantics — see stampConversationBatchClock.
    stampConversationBatchClock(db, { changed, replication: batch.replication, nowMs });

    const generationSessionIds = new Set(items.map((entry) => entry.item.sessionId));
    for (const removal of removals) generationSessionIds.add(removal.sessionId);
    if (snapshotSessionId) generationSessionIds.add(snapshotSessionId);
    for (const sessionId of generationSessionIds) {
      const priorGeneration = selectGeneration.get(sessionId);
      if (!priorGeneration) {
        insertGeneration.run(
          sessionId,
          cursor.sourceId,
          cursor.sourceFingerprint,
          cursor.parserVersion,
          nowMs,
        );
        continue;
      }
      if (!require('./transcript-source-identity').sameSourceGeneration(priorGeneration.source_id, cursor.sourceId)
          || Number(priorGeneration.parser_version) !== cursor.parserVersion
          || invalidatedSessionIds.has(sessionId)) {
        bumpGeneration.run(
          cursor.sourceId,
          cursor.sourceFingerprint,
          cursor.parserVersion,
          nowMs,
          sessionId,
        );
      } else if (priorGeneration.source_fingerprint !== cursor.sourceFingerprint) {
        refreshGenerationSource.run(
          cursor.sourceId,
          cursor.sourceFingerprint,
          cursor.parserVersion,
          nowMs,
          sessionId,
        );
      }
    }
    refreshTurnIndexAfterBatch(db, { items, changed, invalidatedSessionIds, snapshotComplete, removals, nowMs });
    const cursorInfo = db.prepare(`
      INSERT INTO conversation_ingest_cursor_v2
        (source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET
        provider=excluded.provider,
        source_fingerprint=excluded.source_fingerprint,
        byte_offset=excluded.byte_offset,
        source_size=excluded.source_size,
        parser_version=excluded.parser_version,
        accepted_digest=excluded.accepted_digest,
        updated_at_ms=excluded.updated_at_ms
      WHERE provider IS NOT excluded.provider
         OR source_fingerprint IS NOT excluded.source_fingerprint
         OR byte_offset IS NOT excluded.byte_offset
         OR source_size IS NOT excluded.source_size
         OR parser_version IS NOT excluded.parser_version
         OR accepted_digest IS NOT excluded.accepted_digest
    `).run(
      cursor.sourceId,
      cursor.provider,
      cursor.sourceFingerprint,
      cursor.byteOffset,
      cursor.sourceSize,
      cursor.parserVersion,
      preserveAcceptedDigest ? priorCursor.accepted_digest : acceptedDigest,
      nowMs,
    );

    // An authority-only update is a real correction even though no content column moved, so it
    // must not be reported as 'noop'/'cursor_only'.
    const custodyChanges = custody.applied + custody.cleared;
    const result = insertionStats.inserted > 0 ? 'new'
      : (insertionStats.corrected + custodyChanges > 0 ? 'corrected'
        : (placementChanges > 0 ? 'placement'
          : (cursorInfo.changes > 0 ? 'cursor_only' : 'noop')));
    return {
      result,
      contentChanges,
      ...insertionStats,
      replayDeduped,
      replacedRemovals: replaced.length,
      placementChanges,
      supersededPlacements,
      removalChanges,
      cursorChanges: cursorInfo.changes,
      outboxChanges,
      changedStableKeys: [...changed.keys()],
    };
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}
function _result(result) {
  return {
    result,
    contentChanges: 0,
    replayDeduped: 0,
    inserted: 0, corrected: 0, insertedUserPrompts: 0, insertedAssistantItems: 0,
    maxInsertedItemId: 0,
    placementChanges: 0,
    removalChanges: 0,
    cursorChanges: 0,
    outboxChanges: 0,
    changedStableKeys: [],
  };
}

function _limit(value) {
  const parsed = Number(value ?? DEFAULT_READ_LIMIT);
  if (!Number.isFinite(parsed)) return DEFAULT_READ_LIMIT;
  return Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(parsed)));
}

function _rowToItem(row) {
  return {
    stableKey: row.stable_key,
    sessionId: row.session_id,
    turnId: row.turn_id,
    kind: row.kind,
    text: row.text,
    provenance: row.provenance == null ? '' : row.provenance,
    provider: row.provider,
    model: row.model,
    createdAtMs: Number(row.created_at_ms),
    positionKey: row.position_key,
  };
}

function readConversationItemsV2(db, { sessionId, limit = DEFAULT_READ_LIMIT, beforePositionKey = null } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw new TypeError('sessionId is required');
  const params = [id];
  let beforeSql = '';
  if (beforePositionKey != null && String(beforePositionKey).trim()) {
    beforeSql = 'AND p.position_key < ?';
    params.push(String(beforePositionKey));
  }
  params.push(_limit(limit));
  return db.prepare(`
    SELECT i.stable_key,i.session_id,i.turn_id,i.kind,i.text,i.provenance,i.provider,i.model,
           i.created_at_ms,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1 ${beforeSql}
     ORDER BY p.position_key ASC
     LIMIT ?
  `).all(...params).map(_rowToItem);
}

function getConversationCursorV2(db, { sourceId, provider } = {}) {
  const cleanSourceId = String(sourceId || '').trim();
  const cleanProvider = String(provider || '').trim().toLowerCase();
  if (!cleanSourceId || !cleanProvider) throw new TypeError('sourceId and provider are required');
  const row = db.prepare(`
    SELECT source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,
           accepted_digest,updated_at_ms
      FROM conversation_ingest_cursor_v2 WHERE source_id=? AND provider=?
  `).get(cleanSourceId, cleanProvider);
  if (!row) return null;
  return {
    sourceId: row.source_id,
    provider: row.provider,
    sourceFingerprint: row.source_fingerprint,
    byteOffset: Number(row.byte_offset),
    sourceSize: Number(row.source_size),
    parserVersion: Number(row.parser_version),
    acceptedDigest: Buffer.from(row.accepted_digest).toString('hex'),
    rejectedBytes: 0,
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function _ftsQuery(query, { joiner = 'AND' } = {}) {
  const tokens = String(query || '').normalize('NFKC').match(/[\p{L}\p{N}_-]+/gu) || [];
  if (!tokens.length) return '';
  const operator = String(joiner || '').toUpperCase() === 'OR' ? ' OR ' : ' AND ';
  return tokens.slice(0, 16).map((token) => `"${token.replace(/"/g, '""')}"`).join(operator);
}

function searchConversationItemsV2(db, {
  query,
  sessionId = null,
  turnId = null,
  limit = 100,
  joiner = 'AND',
} = {}) {
  const match = _ftsQuery(query, { joiner });
  if (!match) return [];
  const where = ['conversation_text_fts_v2 MATCH ?', 'p.visible=1'];
  const params = [match];
  if (sessionId != null && String(sessionId).trim()) {
    where.push('i.session_id=?');
    params.push(String(sessionId).trim());
  }
  if (turnId != null && String(turnId).trim()) {
    where.push('i.turn_id=?');
    params.push(String(turnId).trim());
  }
  params.push(_limit(limit));
  return db.prepare(`
    SELECT i.stable_key,i.session_id,i.turn_id,i.kind,i.text,i.provenance,i.provider,i.model,
           i.created_at_ms,p.position_key
      FROM conversation_text_fts_v2
      JOIN conversation_text_items_v2 i ON i.item_id=conversation_text_fts_v2.rowid
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE ${where.join(' AND ')}
     ORDER BY bm25(conversation_text_fts_v2), i.created_at_ms, i.item_id
     LIMIT ?
  `).all(...params).map(_rowToItem);
}

function verifyConversationFtsV2(db) {
  db.prepare(`
    INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rank)
    VALUES ('integrity-check', 1)
  `).run();
  const itemCount = Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n);
  const ftsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_fts_v2').get().n);
  if (itemCount !== ftsCount) throw new Error(`conversation FTS count mismatch: items=${itemCount} fts=${ftsCount}`);
  return { ok: true, itemCount, ftsCount };
}


// Shadow-verification twin of the commit path's equivalence coalescing (see
// _coalesceEquivalentItems): the auto-migration's shadowDatabase derives EXPECTED stable keys
// by re-admitting legacy rows, but the commit may have coalesced a re-identified twin onto an
// existing item's stable key — without applying the SAME mapping, every coalesced twin registers
// as a phantom "missing" key and fails the shadow (missing keys on a copy of the
// production DB, all coalesced twins). Takes raw items (the
// pre-normalize shape backfillCtmLegacy builds) and returns them with equivalence-resolved
// stable keys; items with no existing equivalent pass through unchanged.
function resolveCoalescedConversationItems(db, rawItems) {
  // Items resolve INDEPENDENTLY (a one-item normalize each), not as one batch:
  // _normalizeItems' cross-item conflict check throws on a legitimately-duplicated source key
  // with two text variants — a shape the shadow's expected table tolerates by design (its
  // PRIMARY KEY(stable_key,kind,text_hash) admits every variant and the changed-check accepts
  // any of them). The shadow needs the equivalence mapping, not the commit's batch contract.
  const out = [];
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const normalized = _coalesceEquivalentItems(db, _normalizeItems([raw]));
    if (normalized.length) out.push(normalized[0].item);
  }
  return out;
}

module.exports = {
  CONVERSATION_FTS_TRIGGERS_DDL,
  CONVERSATION_ITEM_INDEXES_DDL,
  CONVERSATION_ITEM_HUMAN_PROMPT_INDEX_DDL,
  commitConversationBatchV2,
  partitionReplacedRemovals,
  resolveCoalescedConversationItems,
  ensureConversationStoreV2,
  getConversationCursorV2,
  providerMessageDigestFor,
  timelineIndexForProviderMessageDigest,
  truncateStableKeyRefusal,
  readConversationItemsV2,
  searchConversationItemsV2,
  verifyConversationFtsV2,
  // Re-exported for callers that still reach the seed through the store (lib/memory-sync.js).
  seedConversationClockPage,
};
