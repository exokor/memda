'use strict';

const {
  admitDurableText,
  contentHash,
} = require('@memda/shared/conversation-admission');
const { invalidateProjectionArtifacts } = require('./projection-artifacts');
// The ONE trusted projection-custody door. Its seal is
// module-local, so only this module and the closed owner operation can hand a binding map to a write.
const {
  MAX_PROJECTION_BINDINGS,
  UNKNOWN_AUTHORITY,
  readSealedProjectionBinding,
  readStoredProjectionAuthority,
  retainableProjectionAuthority,
  boundedProjectionAuthority,
} = require('./conversation-projection-custody');

function ensureConversationProjectionV2(db) {
  if (!db) throw new TypeError('db is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_projection_v2 (
      projection_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt',
        'assistant_final',
        'assistant_progress_summary',
        'assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0),
      content_hash BLOB NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      created_at_ms INTEGER NOT NULL,
      position_key TEXT NOT NULL,
      visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
      content_version INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER,
      UNIQUE(session_id, stable_key),
      UNIQUE(session_id, position_key)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS conversation_projection_v2_session_turn
      ON conversation_projection_v2(session_id, turn_id, position_key);

    CREATE VIRTUAL TABLE IF NOT EXISTS conversation_projection_fts_v2 USING fts5(
      text,
      content='conversation_projection_v2',
      content_rowid='projection_id',
      tokenize='unicode61'
    );

    CREATE TABLE IF NOT EXISTS conversation_projection_metrics_v2 (
      metric TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0)
    ) WITHOUT ROWID, STRICT;
    INSERT INTO conversation_projection_metrics_v2(metric,value)
      VALUES ('fts_insert',0),('fts_update',0),('fts_delete',0)
      ON CONFLICT(metric) DO NOTHING;

    CREATE TRIGGER IF NOT EXISTS conversation_projection_v2_ai
    AFTER INSERT ON conversation_projection_v2 BEGIN
      INSERT INTO conversation_projection_fts_v2(rowid,text) VALUES (new.projection_id,new.text);
      UPDATE conversation_projection_metrics_v2 SET value=value+1 WHERE metric='fts_insert';
    END;

    CREATE TRIGGER IF NOT EXISTS conversation_projection_v2_ad
    AFTER DELETE ON conversation_projection_v2 BEGIN
      INSERT INTO conversation_projection_fts_v2(conversation_projection_fts_v2,rowid,text)
      VALUES ('delete',old.projection_id,old.text);
      UPDATE conversation_projection_metrics_v2 SET value=value+1 WHERE metric='fts_delete';
    END;

    CREATE TRIGGER IF NOT EXISTS conversation_projection_v2_au
    AFTER UPDATE OF text ON conversation_projection_v2
    WHEN old.text IS NOT new.text
    BEGIN
      INSERT INTO conversation_projection_fts_v2(conversation_projection_fts_v2,rowid,text)
      VALUES ('delete',old.projection_id,old.text);
      INSERT INTO conversation_projection_fts_v2(rowid,text) VALUES (new.projection_id,new.text);
      UPDATE conversation_projection_metrics_v2 SET value=value+1 WHERE metric='fts_update';
    END;

    CREATE TABLE IF NOT EXISTS conversation_embedding_cache_v2 (
      model TEXT NOT NULL,
      content_hash BLOB NOT NULL,
      vector BLOB NOT NULL,
      dimensions INTEGER NOT NULL CHECK (dimensions > 0),
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY(model,content_hash)
    ) WITHOUT ROWID, STRICT;

    CREATE TABLE IF NOT EXISTS conversation_projection_origins_v2 (
      stable_key TEXT PRIMARY KEY,
      origin TEXT NOT NULL CHECK (origin IN ('ctm','memda')),
      FOREIGN KEY(stable_key) REFERENCES conversation_projection_v2(stable_key) ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;
  `);
// `provenance` and `authority_json` are the memda v109 integrity
  // columns. They are declared by EXACTLY ONE DDL owner — brain/agent-memory-integrity-schema.js,
  // reached from the numbered migration (existing brains) and from the runner's ensures entry (fresh
  // installs, which never replay a migration body). Calling that same sanctioned ensure here, AFTER this
  // module's own CREATEs, is what lets a bare fixture store (a test or a tool that only ever calls this
  // function) gain the columns instead of drifting from production. No DDL is duplicated here and no
  // schema version or field changes.
  //
  // It PROBES the handle (PRAGMA/table_info), so it is reached only on a handle that can be probed at
  // all. The fresh-install baseline's exec-only DDL sink
  // (tests/brain-migrations-module.test/init/01.js) has no store to migrate and no probe to run — this is
  // a capability check on the handle, never a swallowed failure: production passes the real brain handle.
  if (typeof db.prepare === 'function') {
    require('../brain/agent-memory-integrity-schema').ensureAgentMemoryIntegritySchema(db);
  }
}

// Brain migration 78: the subscriber's extraction ledger,
// bootstrap desired-set, extract index and the memories.extraction_attempts counter. DDL only
// and rerun-safe. Runs from the numbered migration (existing DBs) and from
// createTaskLedgerTables's tail (the fresh-install baseline stamps SCHEMA_VERSION without
// replaying bodies). exec()-only: the baseline handle in tests/brain-migrations-module.test.js
// supports nothing else.
function ensureConversationSubscriberSchema(db) {
  ensureConversationProjectionV2(db); // the extract index and FK parents need these tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_projection_extraction_v2 (
      stable_key    TEXT PRIMARY KEY,
      status        TEXT NOT NULL CHECK (status IN ('done','failed')),
      attempts      INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
      updated_at_ms INTEGER NOT NULL,
      FOREIGN KEY(stable_key) REFERENCES conversation_projection_v2(stable_key) ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE IF NOT EXISTS conversation_subscriber_desired_v2 (
      stable_key TEXT PRIMARY KEY
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS conversation_projection_v2_extract
      ON conversation_projection_v2(created_at_ms DESC, projection_id)
      WHERE visible = 1 AND kind IN ('user_prompt','assistant_final');
  `);
  try {
    db.exec('ALTER TABLE memories ADD COLUMN extraction_attempts INTEGER DEFAULT 0');
  } catch (err) {
    if (!/duplicate column name/i.test(String(err && err.message))) throw err;
    /* expected: rerun — the column already exists */
  }
}

function _hashBytes(item) {
  return Buffer.from(contentHash(item.kind, item.text), 'hex');
}

function _sameBytes(left, right) {
  return Buffer.isBuffer(left) && left.equals(right);
}

function _normalizeItems(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const byKey = new Map();
  for (const item of items) {
    const admitted = admitDurableText(item);
    if (admitted.action !== 'persist_text') {
      throw new TypeError(`conversation projection item is not admissible: ${admitted.reason}`);
    }
    const durable = admitted.item;
    const prior = byKey.get(durable.stableKey);
    if (prior && (prior.text !== durable.text || prior.positionKey !== durable.positionKey)) {
      throw new TypeError(`conflicting projection item for stable key ${durable.stableKey}`);
    }
    byKey.set(durable.stableKey, durable);
  }
  return [...byKey.values()];
}

function _rowEqual(row, item, hash, authorityJson) {
  return !!row
    && row.session_id === item.sessionId
    && row.turn_id === item.turnId
    && row.kind === item.kind
    && _sameBytes(row.content_hash, hash)
    && row.provider === item.provider
    && row.model === item.model
    && Number(row.created_at_ms) === item.createdAtMs
    && row.position_key === item.positionKey
    && Number(row.visible) === 1
    // Custody and provenance are part of the row's identity. Leaving them out of this
    // comparison is exactly how an authority-only correction would be swallowed by the noop fast path.
    && row.provenance === item.provenance
    && row.authority_json === authorityJson;
}

// The exact values the write door may check a stored document against for one row about to be written.
function _itemView(item) {
  return {
    stableKey: item.stableKey, sessionId: item.sessionId, text: item.text,
    kind: item.kind, provenance: item.provenance,
  };
}

// A refused map (not a Map, oversized, or carrying one unacceptable entry) contributes NO authority —
// not a convenient accepted subset — but it is never an early return: the ordinary clearing rule still
// drops any proof this batch's own content correction invalidated.
function _resolveBindings(trustedProjectionBindings) {
  if (trustedProjectionBindings === undefined || trustedProjectionBindings === null) {
    return { ok: true, map: null };
  }
  if (!(trustedProjectionBindings instanceof Map)) return { ok: false, map: null };
  if (trustedProjectionBindings.size > MAX_PROJECTION_BINDINGS) return { ok: false, map: null };
  return { ok: true, map: trustedProjectionBindings };
}

// The custody that will be stored for one row. `supplied` is the prevalidated sealed map (already
// whole-map refused if any entry failed); with no supplied entry, an EXISTING proof survives only while
// the row's own exact values still validate it — so a changed text, a changed kind or another root
// clears it, while unchanged content with no new authority keeps it.
function _nextAuthority(item, prior, supplied) {
  if (supplied !== null && supplied.has(item.stableKey)) return supplied.get(item.stableKey);
  const stored = prior && typeof prior.authority_json === 'string' ? prior.authority_json : UNKNOWN_AUTHORITY;
  if (stored === UNKNOWN_AUTHORITY) return UNKNOWN_AUTHORITY;
  return readStoredProjectionAuthority(stored, _itemView(item));
}

// Prevalidate every supplied entry against the EXACT row it claims, writing nothing. One unacceptable
// entry refuses the WHOLE map (a caller never gets the convenient subset of its own claims).
function _prevalidateSupplied(items, resolved) {
  const supplied = new Map();
  if (!resolved.ok || resolved.map === null) return supplied;
  for (const item of items) {
    const entry = resolved.map.get(item.stableKey);
    if (entry === undefined) continue;
    const sealed = readSealedProjectionBinding(entry, _itemView(item));
    if (sealed === null) return new Map();
    supplied.set(item.stableKey, sealed.authority === null
      ? UNKNOWN_AUTHORITY
      : (retainableProjectionAuthority(sealed.authority, _itemView(item)) ? sealed.retained : UNKNOWN_AUTHORITY));
  }
  return supplied;
}

// Remove this exact source's extraction mark, so a row that was already extracted under an unknown
// (or otherwise superseded) custody becomes eligible again for the EXISTING think tick. Guarded by a
// table probe: a bare fixture without the v78 ledger has nothing to clear.
function _clearExtractionMark(db, stableKey) {
  const present = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='conversation_projection_extraction_v2'",
  ).get();
  if (!present) return 0;
  return db.prepare('DELETE FROM conversation_projection_extraction_v2 WHERE stable_key=?').run(stableKey).changes;
}

function commitConversationProjectionV2(db, candidates, { nowMs = Date.now(), trustedProjectionBindings } = {}) {
  if (!db) throw new TypeError('db is required');
  ensureConversationProjectionV2(db);
  const items = _normalizeItems(candidates);
  const timestamp = Number(nowMs);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new TypeError('nowMs must be a non-negative safe integer');
  const select = db.prepare(`
    SELECT stable_key,session_id,turn_id,kind,content_hash,provider,model,created_at_ms,position_key,visible,
           provenance,authority_json
      FROM conversation_projection_v2 WHERE stable_key=?
  `);
  const resolved = _resolveBindings(trustedProjectionBindings);
  const supplied = _prevalidateSupplied(items, resolved);
  const plans = items.map((item) => ({ item, hash: _hashBytes(item) }));
  // The text-only fast path, extended to the row's WHOLE identity: custody and provenance are compared
  // too, so an authority-only correction can never be swallowed by a noop check that looked at content
  // alone, and a true replay still returns before any transaction is opened.
  const settled = items.every((item) => {
    const prior = select.get(item.stableKey);
    return _rowEqual(prior, item, _hashBytes(item), _nextAuthority(item, prior, supplied));
  });
  if (settled) return _result('noop');

  const run = db.transaction(() => {
    const selectAtPosition = db.prepare(`
      SELECT stable_key,position_key FROM conversation_projection_v2
       WHERE session_id=? AND position_key=?
    `);
    const parkPlacement = db.prepare(`
      UPDATE conversation_projection_v2 SET position_key=? WHERE stable_key=?
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_projection_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,provider,model,created_at_ms,position_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const correct = db.prepare(`
      UPDATE conversation_projection_v2
         SET turn_id=?,kind=?,text=?,content_hash=?,provenance=?,authority_json=?,provider=?,model=?,
             created_at_ms=?,position_key=?,visible=1,content_version=content_version+1,updated_at_ms=?
       WHERE stable_key=? AND (content_hash IS NOT ? OR kind IS NOT ?)
    `);
    const updatePlacement = db.prepare(`
      UPDATE conversation_projection_v2 SET position_key=?,visible=1
       WHERE stable_key=? AND (position_key IS NOT ? OR visible IS NOT 1)
    `);
    const updateMetadata = db.prepare(`
      UPDATE conversation_projection_v2
         SET turn_id=?,provenance=?,authority_json=?,provider=?,model=?,created_at_ms=?
       WHERE stable_key=?
         AND (turn_id IS NOT ? OR provenance IS NOT ? OR authority_json IS NOT ?
              OR provider IS NOT ? OR model IS NOT ? OR created_at_ms IS NOT ?)
    `);
    let inserted = 0;
    let corrected = 0;
    let placementChanged = 0;
    let metadataChanged = 0;
    let custodyChanged = 0;
    const desiredPositions = new Map(plans.map(({ item }) => [item.stableKey, item.positionKey]));
    const blockers = new Set();
    for (const { item } of plans) {
      const occupied = selectAtPosition.get(item.sessionId, item.positionKey);
      if (!occupied || occupied.stable_key === item.stableKey) continue;
      const blockerTarget = desiredPositions.get(occupied.stable_key);
      if (blockerTarget != null && blockerTarget !== occupied.position_key) {
        blockers.add(occupied.stable_key);
      }
    }
    for (const stableKey of blockers) {
      parkPlacement.run(`\u0001moving:${stableKey}`, stableKey);
    }
    for (const { item, hash } of plans) {
      const prior = select.get(item.stableKey);
      if (prior && prior.session_id !== item.sessionId) {
        throw new Error(`projection stable key ${item.stableKey} belongs to another session`);
      }
      // Resolved INSIDE the transaction, from the row as this transaction sees it: the custody a caller
      // supplied is item-checked, and the custody already stored is re-validated against the row about to
      // be written, so a write can never act on a row image read before the write lock was taken.
      const authority = _nextAuthority(item, prior, supplied);
      if (!prior) {
        inserted += insert.run(
          item.stableKey,item.sessionId,item.turnId,item.kind,item.text,hash,item.provenance,authority,
          item.provider,item.model,item.createdAtMs,item.positionKey,
        ).changes;
        continue;
      }
      // An EFFECTIVE provenance/custody change — in either direction, and even when the text
      // is byte-identical — invalidates the notes derived from this exact source and clears its extraction
      // mark, so a late unknown -> owner completion is re-extracted by the existing think tick. An
      // unchanged replay does neither. Both happen BEFORE the source's own columns move, inside this page's
      // one transaction, so a failure rolls page rows, custody, artifact deletion, the extraction mark and
      // the subscriber state back together.
      const proofChanged = authority !== prior.authority_json || item.provenance !== prior.provenance;
      // A note that quoted this source is invalidated IN THIS TRANSACTION, before the quoted
      // text/kind/turn can move under it. Placement-only and provider/model/time-only updates change
      // no quote, so they preserve the note.
      if (!_sameBytes(prior.content_hash, hash) || prior.kind !== item.kind) {
        invalidateProjectionArtifacts(db, [item.stableKey]);
        if (proofChanged) { _clearExtractionMark(db, item.stableKey); custodyChanged += 1; }
        corrected += correct.run(
          item.turnId,item.kind,item.text,hash,item.provenance,authority,item.provider,item.model,
          item.createdAtMs,item.positionKey,timestamp,item.stableKey,hash,item.kind,
        ).changes;
        continue;
      }
      if (prior.turn_id !== item.turnId || proofChanged) invalidateProjectionArtifacts(db, [item.stableKey]);
      if (proofChanged) { _clearExtractionMark(db, item.stableKey); custodyChanged += 1; }
      placementChanged += updatePlacement.run(item.positionKey,item.stableKey,item.positionKey).changes;
      metadataChanged += updateMetadata.run(
        item.turnId,item.provenance,authority,item.provider,item.model,item.createdAtMs,item.stableKey,
        item.turnId,item.provenance,authority,item.provider,item.model,item.createdAtMs,
      ).changes;
    }
    const result = inserted ? 'new' : (corrected ? 'corrected'
      : (placementChanged ? 'placement'
        : ((metadataChanged || custodyChanged) ? 'metadata' : 'noop')));
    return { result, inserted, corrected, placementChanged, metadataChanged, custodyChanged };
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}

function _result(result) {
  return { result, inserted: 0, corrected: 0, placementChanged: 0, metadataChanged: 0, custodyChanged: 0 };
}

function _rowToItem(row) {
  return {
    stableKey: row.stable_key, sessionId: row.session_id, turnId: row.turn_id,
    kind: row.kind, text: row.text, provider: row.provider, model: row.model,
    createdAtMs: Number(row.created_at_ms), positionKey: row.position_key,
  };
}

function readConversationProjectionV2(db, { sessionId, limit = 500 } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw new TypeError('sessionId is required');
  const bounded = Math.max(1, Math.min(2000, Number(limit) || 500));
  return db.prepare(`
    SELECT stable_key,session_id,turn_id,kind,text,provider,model,created_at_ms,position_key
      FROM conversation_projection_v2
     WHERE session_id=? AND visible=1 ORDER BY position_key LIMIT ?
  `).all(id,bounded).map(_rowToItem);
}

function _ftsQuery(query, joiner = ' AND ') {
  return String(query || '').normalize('NFKC').trim().split(/\s+/).filter(Boolean).slice(0,16)
    .map((token) => `"${token.replace(/"/g,'""')}"`).join(joiner);
}

// match: 'all' (every term, today's behaviour) | 'any' (OR — the recall readers' semantics).
function searchConversationProjectionV2(db, { query, sessionId = null, limit = 100, match: matchMode = 'all' } = {}) {
  const match = _ftsQuery(query, matchMode === 'any' ? ' OR ' : ' AND ');
  if (!match) return [];
  const conditions = ['conversation_projection_fts_v2 MATCH ?','p.visible=1'];
  const params = [match];
  if (sessionId != null && String(sessionId).trim()) {
    conditions.push('p.session_id=?');
    params.push(String(sessionId).trim());
  }
  params.push(Math.max(1,Math.min(1000,Number(limit)||100)));
  return db.prepare(`
    SELECT p.stable_key,p.session_id,p.turn_id,p.kind,p.text,p.provider,p.model,p.created_at_ms,p.position_key
      FROM conversation_projection_fts_v2 f
      JOIN conversation_projection_v2 p ON p.projection_id=f.rowid
     WHERE ${conditions.join(' AND ')} ORDER BY bm25(conversation_projection_fts_v2) LIMIT ?
  `).all(...params).map(_rowToItem);
}

// ── Position adoption (conversation-storage v2 backfill re-key) ───────────────────────────────────
//
// A projection row's identity is its stable_key, which folds in the provider label; its
// (session_id, position_key) does not. When that label (or the turn derivation) changes, an
// already-projected source row re-derives a NEW stable key while its position is unchanged, so a
// fresh INSERT hits UNIQUE(session_id, position_key) and takes the whole boot migration down with
// SQLITE_CONSTRAINT_UNIQUE. The occupant already in the store IS that same source row, so it is
// adopted in place: re-keyed, with every reference moved with it.
//
// A differing occupant is adopted only when it is provably the same source row: it is not a
// CTM-origin projection (the CTM view is rebuilt, never re-keyed), its kind equals the incoming
// item's kind, and no row already holds the incoming stable key. Anything else is a real conflict
// and is refused BEFORE any write of the batch, with the counts that produced the refusal.
const PROJECTION_SOURCE_PREFIX = 'conversation-v2:';

// The non-FK holders of a projection stable key the projection code writes by hand. FK holders
// (conversation_projection_origins_v2, conversation_projection_extraction_v2, ...) are found by
// census at runtime; these are the ones no foreign key points at. `mode`: 'raw' = the bare stable
// key; 'raw-set' = a set whose rows are interchangeable; 'prefixed' = 'conversation-v2:<key>';
// 'json' = JSON text that embeds the prefixed source id.
const EXPLICIT_PROJECTION_REFERENCE_HOLDERS = Object.freeze([
  { table: 'conversation_subscriber_desired_v2', column: 'stable_key', mode: 'raw-set' },
  { table: 'conversation_artifact_provenance', column: 'source_message_id', mode: 'prefixed' },
  { table: 'knowledge', column: 'source_memory_ids', mode: 'json' },
  { table: 'knowledge', column: 'metadata_json', mode: 'json' },
]);

function _quoted(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function _columnPresent(db, table, column) {
  return !!db.prepare('SELECT 1 AS present FROM pragma_table_info(?) WHERE name=?').get(table, column);
}

// The census: every table/column in this store that carries a projection stable key — the foreign
// keys targeting conversation_projection_v2(stable_key), plus the explicit non-FK holders above.
function projectionReferenceHolders(db) {
  const holders = [];
  const seen = new Set();
  const add = (table, column, mode) => {
    const id = `${table}\u0000${column}`;
    if (seen.has(id)) return;
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      && _columnPresent(db, table, column);
    if (!exists) return;
    seen.add(id);
    holders.push({ table, column, mode });
  };
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).all();
  for (const { name } of tables) {
    if (String(name) === 'conversation_projection_v2') continue;
    const foreignKeys = db.prepare(
      'SELECT "table" AS parent, "from" AS child_column, "to" AS parent_column FROM pragma_foreign_key_list(?)',
    ).all(String(name));
    for (const fk of foreignKeys) {
      if (fk.parent === 'conversation_projection_v2' && fk.parent_column === 'stable_key') {
        add(String(name), String(fk.child_column), 'raw');
      }
    }
  }
  for (const holder of EXPLICIT_PROJECTION_REFERENCE_HOLDERS) add(holder.table, holder.column, holder.mode);
  return holders;
}

// Move ONE projection's key from `fromKey` to `toKey` in every holder. Runs inside the caller's
// transaction; `PRAGMA defer_foreign_keys` is what lets the parent row and its FK children move in
// either order without an intermediate violation.
function _moveProjectionReferences(db, holders, fromKey, toKey) {
  const fromSource = `${PROJECTION_SOURCE_PREFIX}${fromKey}`;
  const toSource = `${PROJECTION_SOURCE_PREFIX}${toKey}`;
  for (const holder of holders) {
    const table = _quoted(holder.table);
    const column = _quoted(holder.column);
    if (holder.mode === 'prefixed') {
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(toSource, fromSource);
    } else if (holder.mode === 'json') {
      db.prepare(`UPDATE ${table} SET ${column}=replace(${column},?,?) WHERE instr(${column},?)>0`)
        .run(fromSource, toSource, fromSource);
    } else if (holder.mode === 'raw-set') {
      db.prepare(`INSERT OR IGNORE INTO ${table}(${column}) SELECT ? WHERE EXISTS(SELECT 1 FROM ${table} WHERE ${column}=?)`)
        .run(toKey, fromKey);
      db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(fromKey);
    } else {
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(toKey, fromKey);
    }
  }
}

// Adopt every item whose (session_id, position_key) an earlier projection already holds for the
// SAME source row, and report how many rows were re-keyed. Performs no BEGIN of its own: the caller
// owns the transaction, so a conflict on a later item leaves nothing behind when it throws.
function adoptProjectionPositionsV2(db, items, { nativeOrigin = 'memda' } = {}) {
  if (!db) throw new TypeError('db is required');
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { adopted: 0, sessions: 0 };
  ensureConversationProjectionV2(db);
  const atPosition = db.prepare(
    'SELECT stable_key,kind FROM conversation_projection_v2 WHERE session_id=? AND position_key=?',
  );
  const knownKey = db.prepare('SELECT 1 AS present FROM conversation_projection_v2 WHERE stable_key=?');
  const knownOrigin = db.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?');
  const plans = [];
  const conflictSessions = new Set();
  let conflicts = 0;
  for (const item of list) {
    const occupant = atPosition.get(item.sessionId, item.positionKey);
    if (!occupant || occupant.stable_key === item.stableKey) continue;
    const origin = knownOrigin.get(occupant.stable_key);
    const sameSourceRow = !(origin && origin.origin === 'ctm')
      && occupant.kind === item.kind
      && !knownKey.get(item.stableKey);
    if (!sameSourceRow) { conflicts += 1; conflictSessions.add(item.sessionId); continue; }
    plans.push({ fromKey: occupant.stable_key, item });
  }
  if (conflicts) {
    const error = new Error(
      `conversation projection position conflict: ${conflicts} row(s) across ${conflictSessions.size} `
      + 'session(s) already hold a different projection at the backfill position',
    );
    error.code = 'conversation_migration_projection_position_conflict';
    error.rows = conflicts;
    error.sessions = conflictSessions.size;
    throw error;
  }
  if (!plans.length) return { adopted: 0, sessions: 0 };
  const holders = projectionReferenceHolders(db);
  const rekey = db.prepare(
    'UPDATE conversation_projection_v2 SET stable_key=?,provider=?,turn_id=? WHERE stable_key=?',
  );
  const markOrigin = db.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key,origin)
    VALUES (?,?) ON CONFLICT(stable_key) DO UPDATE SET origin=excluded.origin`);
  const sessions = new Set();
  for (const plan of plans) {
    rekey.run(plan.item.stableKey, plan.item.provider, plan.item.turnId, plan.fromKey);
    _moveProjectionReferences(db, holders, plan.fromKey, plan.item.stableKey);
    markOrigin.run(plan.item.stableKey, nativeOrigin);
    sessions.add(plan.item.sessionId);
  }
  return { adopted: plans.length, sessions: sessions.size };
}

// Adopt + commit + stamp the batch's origin label, in ONE transaction (deferred foreign keys, so a
// re-keyed parent and its child references may move in any order). Returns { ...commitResult,
// adopted }: `adopted` is the number of rows already present under another key that were re-keyed
// rather than inserted. A conflicted position throws before any write of the batch.
function commitConversationProjectionBatchV2(db, items, { nowMs = Date.now(), origin = 'memda' } = {}) {
  if (!db) throw new TypeError('db is required');
  const list = _normalizeItems(items);
  ensureConversationProjectionV2(db);
  const markOrigin = db.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key,origin)
    VALUES (?,?) ON CONFLICT(stable_key) DO UPDATE SET origin=excluded.origin`);
  const run = db.transaction(() => {
    db.pragma('defer_foreign_keys = ON');
    const adoption = adoptProjectionPositionsV2(db, list, { nativeOrigin: origin });
    const committed = commitConversationProjectionV2(db, list, { nowMs });
    for (const item of list) markOrigin.run(item.stableKey, origin);
    return { ...committed, adopted: adoption.adopted, adoptedSessions: adoption.sessions };
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}

// Suffixes a colliding position_key exactly as rebuildMemdaFromCtm used to
// (tools/conversation-storage-v2-migration.js): when another stable key already holds
// (session_id, position_key) the key becomes `<positionKey>\u0001ctm:<stableKey>:<n>`.
function placeCtmItems(db, items) {
  const occupiedAtPosition = db.prepare(`SELECT stable_key FROM conversation_projection_v2
    WHERE session_id=? AND position_key=?`);
  return items.map((item) => {
    let positionKey = item.positionKey;
    let attempt = 0;
    while (true) {
      const occupied = occupiedAtPosition.get(item.sessionId, positionKey);
      if (!occupied || occupied.stable_key === item.stableKey) break;
      attempt += 1;
      positionKey = `${item.positionKey}\u0001ctm:${item.stableKey}:${attempt}`;
    }
    return positionKey === item.positionKey ? item : { ...item, positionKey };
  });
}

// Deletes only rows whose origins row is 'ctm' (origin 'memda' and unmarked rows are
// never touched). With stableKey it removes that one row, otherwise every CTM row of the
// session. Returns the number of projection rows removed.
function deleteCtmProjectionRows(db, { sessionId, stableKey = null } = {}) {
  const session = String(sessionId || '').trim();
  if (!session) throw new TypeError('sessionId is required');
  const keys = stableKey == null
    ? db.prepare(`SELECT p.stable_key FROM conversation_projection_v2 p
        JOIN conversation_projection_origins_v2 o ON o.stable_key=p.stable_key
       WHERE p.session_id=? AND o.origin='ctm'`).all(session).map((row) => row.stable_key)
    : db.prepare(`SELECT p.stable_key FROM conversation_projection_v2 p
        JOIN conversation_projection_origins_v2 o ON o.stable_key=p.stable_key
       WHERE p.session_id=? AND p.stable_key=? AND o.origin='ctm'`).all(session, String(stableKey)).map((row) => row.stable_key);
  if (!keys.length) return 0;
  const removeOrigin = db.prepare("DELETE FROM conversation_projection_origins_v2 WHERE stable_key=? AND origin='ctm'");
  const removeRow = db.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key=?');
  const run = db.transaction(() => {
    // The cited source is about to disappear, so every note registered against it goes first,
    // inside this same transaction.
    invalidateProjectionArtifacts(db, keys);
    let changes = 0;
    for (const key of keys) {
      removeOrigin.run(key);
      changes += removeRow.run(key).changes;
    }
    return changes;
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}

// Memory-shaped rows for the think loop's extraction batch: visible user_prompt
// rows (assistant output is never extracted) created at or after sinceMs that are not 'done' and have fewer than
// maxAttempts failed attempts. Requires conversation_projection_extraction_v2 (brain v78).
//
// The row also carries the ACTUAL stored `provenance` and its bounded
// `authority_json`, so the later pure capture parser can validate source authority itself. Neither field
// is classified here: `provenance: 'human'` is NOT owner proof, and a returned row says nothing about
// whether its custody is proved. The selection, limits, ids and row types are unchanged, and an
// oversized/unparseable stored value reads as unknown rather than being truncated.
function listUnextractedProjection(db, { sinceMs = 0, limit = 20, maxAttempts = 3 } = {}) {
  const bounded = Math.max(1, Math.min(1000, Number(limit) || 20));
  return db.prepare(`
    SELECT p.stable_key,p.session_id,p.turn_id,p.kind,p.text,p.provenance,p.authority_json,
           p.provider,p.model,p.created_at_ms,
           COALESCE(x.attempts,0) AS attempts
      FROM conversation_projection_v2 p
      LEFT JOIN conversation_projection_extraction_v2 x ON x.stable_key=p.stable_key
     WHERE p.visible=1 AND p.kind = 'user_prompt'
       AND p.created_at_ms>=?
       AND (x.stable_key IS NULL OR (x.status='failed' AND x.attempts<?))
     ORDER BY p.created_at_ms DESC,p.projection_id LIMIT ?
  `).all(Number(sinceMs) || 0, Math.max(1, Number(maxAttempts) || 3), bounded).map((row) => ({
    id: `conversation-v2:${row.stable_key}`,
    source: 'ctm',
    source_id: row.stable_key,
    memory_type: row.kind === 'user_prompt' ? 'coding_session_user_message' : 'coding_session_assistant_message',
    subject: row.session_id,
    content: row.text,
    provenance: typeof row.provenance === 'string' ? row.provenance : '',
    authority_json: boundedProjectionAuthority(row.authority_json),
    timestamp: new Date(Number(row.created_at_ms)).toISOString(),
    stable_key: row.stable_key,
    session_id: row.session_id,
    turn_id: row.turn_id,
    kind: row.kind,
    provider: row.provider,
    model: row.model,
    created_at_ms: Number(row.created_at_ms),
    attempts: Number(row.attempts),
  }));
}

function _contentHashBytes(value) {
  if (Buffer.isBuffer(value) && value.length === 32) return value;
  const text = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text,'hex');
  throw new TypeError('contentHash must be a 32-byte buffer or SHA-256 hex string');
}

function putCachedConversationEmbeddingV2(db, { model, contentHash: hash, vector, dimensions, nowMs = Date.now() } = {}) {
  const cleanModel = String(model || '').trim();
  const hashBytes = _contentHashBytes(hash);
  const vectorBytes = Buffer.isBuffer(vector) ? vector : Buffer.from(vector || []);
  const dims = Number(dimensions);
  const timestamp = Number(nowMs);
  if (!cleanModel || !vectorBytes.length || !Number.isSafeInteger(dims) || dims <= 0
      || !Number.isSafeInteger(timestamp) || timestamp < 0) throw new TypeError('invalid embedding cache entry');
  return db.prepare(`
    INSERT INTO conversation_embedding_cache_v2(model,content_hash,vector,dimensions,created_at_ms)
    VALUES (?,?,?,?,?)
    ON CONFLICT(model,content_hash) DO UPDATE SET vector=excluded.vector,dimensions=excluded.dimensions
    WHERE vector IS NOT excluded.vector OR dimensions IS NOT excluded.dimensions
  `).run(cleanModel,hashBytes,vectorBytes,dims,timestamp);
}

function getCachedConversationEmbeddingV2(db, { model, contentHash: hash } = {}) {
  const row = db.prepare(`
    SELECT vector,dimensions FROM conversation_embedding_cache_v2 WHERE model=? AND content_hash=?
  `).get(String(model || '').trim(),_contentHashBytes(hash));
  return row ? { vector: row.vector, dimensions: Number(row.dimensions) } : null;
}

module.exports = {
  adoptProjectionPositionsV2,
  commitConversationProjectionBatchV2,
  commitConversationProjectionV2,
  ensureConversationProjectionV2,
  deleteCtmProjectionRows,
  ensureConversationSubscriberSchema,
  getCachedConversationEmbeddingV2,
  listUnextractedProjection,
  placeCtmItems,
  projectionReferenceHolders,
  putCachedConversationEmbeddingV2,
  readConversationProjectionV2,
  searchConversationProjectionV2,
};
