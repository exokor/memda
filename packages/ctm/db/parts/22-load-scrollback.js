const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const pclassifyDomain = require('./10-classify-domain');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const SCROLLBACK_MAX_CHUNKS = 5000;



function getNextScrollbackSeq(sessionId) {
  if (!writeLock._tableExists('scrollback_log')) return 0;
  const row = syncOutbox.getDb().prepare(
    "SELECT COALESCE(MAX(chunk_seq), -1) + 1 AS next_seq FROM scrollback_log WHERE ctm_session_id = ? AND typeof(chunk_seq) = 'integer'"
  ).get(sessionId);
  return Number(row?.next_seq || 0);
}

function loadScrollback(sessionId) {
  if (!writeLock._tableExists('scrollback_log')) return [];
  return syncOutbox.getDb().prepare(
    "SELECT chunk_seq, data FROM scrollback_log WHERE ctm_session_id = ? AND typeof(chunk_seq) = 'integer' ORDER BY chunk_seq ASC"
  ).all(sessionId);
}

function loadScrollbackTail(sessionId, opts = {}) {
  if (!writeLock._tableExists('scrollback_log')) return [];
  const rawMaxChunks = Number(opts.maxChunks || 0);
  const maxChunks = Math.max(1, Math.min(
    Number.isFinite(rawMaxChunks) && rawMaxChunks > 0 ? Math.floor(rawMaxChunks) : SCROLLBACK_MAX_CHUNKS,
    SCROLLBACK_MAX_CHUNKS + 1
  ));
  const rows = syncOutbox.getDb().prepare(`
    SELECT chunk_seq, data
      FROM (
        SELECT chunk_seq, data
          FROM scrollback_log
         WHERE ctm_session_id = ? AND typeof(chunk_seq) = 'integer'
         ORDER BY chunk_seq DESC
         LIMIT ?
      )
     ORDER BY chunk_seq ASC
  `).all(sessionId, maxChunks);

  const rawMaxBytes = Number(opts.maxBytes || 0);
  const maxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? rawMaxBytes : 0;
  if (!maxBytes || rows.length <= 1) return rows;

  let totalBytes = 0;
  const selected = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const data = String(rows[i]?.data || '');
    const bytes = Buffer.byteLength(data);
    if (selected.length > 0 && totalBytes + bytes > maxBytes) break;
    selected.push(rows[i]);
    totalBytes += bytes;
    if (totalBytes >= maxBytes) break;
  }
  return selected.reverse();
}

function clearScrollback(sessionId) {
  if (!writeLock._tableExists('scrollback_log')) return;
  syncOutbox.getDb().prepare('DELETE FROM scrollback_log WHERE ctm_session_id = ?').run(sessionId);
}

function _hashScrollbackArgs(args) {
  if (!Array.isArray(args)) return '';
  try {
    return crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex');
  } catch {
    return crypto.createHash('sha256').update(String(args)).digest('hex');
  }
}

function _normalizeScrollbackIdentity(identity = {}) {
  const rawAgentType = identity.agentType || identity.agent_type || identity.provider || '';
  const agentType = S.normalizeAgentType(rawAgentType) || String(rawAgentType || '').toLowerCase();
  const argsHash = identity.argsHash || identity.args_hash || _hashScrollbackArgs(identity.args);
  return {
    agent_type: agentType || '',
    agent_session_id: String(identity.agentSessionId || identity.agent_session_id || '').trim(),
    provider_resume_id: String(identity.providerResumeId || identity.provider_resume_id || identity.resumeSessionId || '').trim(),
    cwd: String(identity.cwd || ''),
    cmd: String(identity.cmd || ''),
    args_hash: String(argsHash || ''),
  };
}

function getScrollbackIdentity(sessionId) {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM scrollback_identity WHERE ctm_session_id = ?').get(sessionId) || null;
}

function setScrollbackIdentity(sessionId, identity = {}) {
  const normalized = _normalizeScrollbackIdentity(identity);
  writeLock.getDomainDb('core').prepare(`
    INSERT INTO scrollback_identity (
      ctm_session_id, agent_type, agent_session_id, provider_resume_id, cwd, cmd, args_hash, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      agent_type = excluded.agent_type,
      agent_session_id = excluded.agent_session_id,
      provider_resume_id = excluded.provider_resume_id,
      cwd = excluded.cwd,
      cmd = excluded.cmd,
      args_hash = excluded.args_hash,
      updated_at = datetime('now')
  `).run(
    sessionId,
    normalized.agent_type,
    normalized.agent_session_id,
    normalized.provider_resume_id,
    normalized.cwd,
    normalized.cmd,
    normalized.args_hash
  );
  return normalized;
}

function _scrollbackIdentityIds(identity) {
  return [
    identity?.agent_session_id,
    identity?.provider_resume_id,
  ].map(v => String(v || '').trim()).filter(Boolean);
}

function _scrollbackIdentityMismatch(stored, expected) {
  if (!stored || !expected) return false;
  if (stored.agent_type && expected.agent_type && stored.agent_type !== expected.agent_type) return true;
  if (stored.cwd && expected.cwd && stored.cwd !== expected.cwd) return true;
  if (stored.args_hash && expected.args_hash && stored.args_hash !== expected.args_hash) return true;

  const storedIds = _scrollbackIdentityIds(stored);
  const expectedIds = _scrollbackIdentityIds(expected);
  if (storedIds.length && expectedIds.length && !expectedIds.some(id => storedIds.includes(id))) return true;
  return false;
}

function inspectScrollbackForSession(sessionId, identity = {}, opts = {}) {
  const normalized = _normalizeScrollbackIdentity(identity);
  const existing = getScrollbackIdentity(sessionId);
  const requireIdentity = opts.requireIdentity != null
    ? !!opts.requireIdentity
    : normalized.agent_type === 'codex';
  const deferClear = !!opts.deferClear;
  let reason = null;

  if (requireIdentity && !existing) {
    reason = 'missing_identity';
  } else if (existing && _scrollbackIdentityMismatch(existing, normalized)) {
    reason = 'identity_mismatch';
  }

  const row = writeLock._tableExists('scrollback_log') ? syncOutbox.getDb().prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get(sessionId) : null;
  const rowCountBefore = Number(row?.c || 0);
  const wouldClear = !deferClear && (
    (rowCountBefore > 0 && reason === 'missing_identity') ||
    reason === 'identity_mismatch'
  );

  return {
    restoreAllowed: deferClear ? !reason : !wouldClear,
    cleared: false,
    wouldClear,
    clearDeferred: deferClear && !!reason,
    reason,
    rowCountBefore,
    rowCountAfter: wouldClear ? 0 : rowCountBefore,
    identity: normalized,
  };
}

function prepareScrollbackForSession(sessionId, identity = {}, opts = {}) {
  const normalized = _normalizeScrollbackIdentity(identity);
  const existing = getScrollbackIdentity(sessionId);
  const requireIdentity = opts.requireIdentity != null
    ? !!opts.requireIdentity
    : normalized.agent_type === 'codex';
  const deferClear = !!opts.deferClear;
  let cleared = false;
  let reason = null;

  if (requireIdentity && !existing) {
    reason = 'missing_identity';
  } else if (existing && _scrollbackIdentityMismatch(existing, normalized)) {
    reason = 'identity_mismatch';
  }

  if (deferClear) {
    setScrollbackIdentity(sessionId, normalized);
    return {
      restoreAllowed: !reason,
      cleared: false,
      clearDeferred: !!reason,
      reason,
      rowCountBefore: null,
      rowCountAfter: null,
      identity: normalized,
    };
  }

  const row = writeLock._tableExists('scrollback_log') ? syncOutbox.getDb().prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get(sessionId) : null;
  const rowCountBefore = Number(row?.c || 0);
  if (rowCountBefore > 0 && reason === 'missing_identity') {
    clearScrollback(sessionId);
    cleared = true;
  } else if (reason === 'identity_mismatch') {
    // Verified this is NOT a dead call — scrollback_log is dropped by the schema-v10
    // migration on freshly-migrated DBs (clearScrollback() is then a true no-op, guarded by
    // clearScrollback()'s own `_tableExists('scrollback_log')` check), but a legacy/
    // pre-migration table can still exist and hold real unsafe chunks (see
    // "clears unsafe Codex scrollback..." in tests/db-hardening.test.js, which recreates the
    // table and asserts real rows get deleted here). Keep the call; only the log below
    // (server.js) was actually vestigial (rowCountBefore reads 0 whenever the table really
    // is gone, which mismatched the "cleared N unsafe chunk(s)" wording).
    clearScrollback(sessionId);
    cleared = true;
  }

  setScrollbackIdentity(sessionId, normalized);
  const rowCountAfter = cleared
    ? 0
    : rowCountBefore;
  return {
    restoreAllowed: !cleared,
    cleared,
    reason,
    rowCountBefore,
    rowCountAfter,
    identity: normalized,
  };
}

// --- Hooks ---
function listHooks() {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM hooks ORDER BY created_at').all();
}

function getEnabledHooks(event) {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM hooks WHERE event = ? AND enabled = 1').all(event);
}

function createHook(event, actionType, actionConfig, filter) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const info = writeLock.getDomainDb('core').prepare('INSERT INTO hooks (event, action_type, action_config, filter) VALUES (?, ?, ?, ?)').run(event, actionType, JSON.stringify(actionConfig || {}), filter || null);
  const id = info.lastInsertRowid;
  // Forward the autoincrement id so the Postgres shadow gets the SAME id, keeping
  // id-based toggle/delete aligned across engines.
  S._settingsShadow.recordWrite('createHook', [{ event, actionType, actionConfig, filter }, id], { primaryStart });
  return id;
}

function deleteHook(id) {
  writeLock.getDomainDb('core').prepare('DELETE FROM hooks WHERE id = ?').run(id);
}

function toggleHook(id, enabled) {
  writeLock.getDomainDb('core').prepare('UPDATE hooks SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}
function _hasFtsTable(tableName) {
  if (S._ftsTableCache.has(tableName)) return S._ftsTableCache.get(tableName);
  // Route by the FTS table's OWN domain (dbFor), not the base handle: session_analyses_fts is
  // 'telemetry' (db-domains.js), so once flipped it lives in telemetry.db and a base-handle probe
  // always reads it as absent — which silently no-ops every FTS write/search/backfill for it
  // (upsertAnalysisFts/backfillFts/ftsSearchAnalyses all gate on this). session_messages_fts and
  // session_message_rows_fts are 'firehose' (stay in the base file), so this is a no-op for them.
  // Uses _resolveTableDb (not dbFor) so an UNCLASSIFIED table name falls back to the base
  // handle instead of throwing — this is a generic existence probe, not a routed access.
  const exists = !!writeLock._resolveTableDb(tableName).prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  S._ftsTableCache.set(tableName, exists);
  return exists;
}

function _deleteAnalysisFts(sessionId, options = {}) {
  if (!_hasFtsTable('session_analyses_fts')) return;
  try {
    writeLock.getDomainDb('telemetry').prepare(
      'DELETE FROM session_analyses_fts WHERE rowid IN (SELECT rowid FROM session_analyses WHERE ctm_session_id = ?)'
    ).run(sessionId);
  } catch (e) {
    if (options.throwOnError) throw e;
    console.error('[db] FTS delete error:', e.message);
  }
}

function deleteSessionAnalysis(sessionId) {
  _deleteAnalysisFts(sessionId);
  writeLock.getDomainDb('telemetry').prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?').run(sessionId);
}

function deleteStaleAnalyses(validSessionIds, options = {}) {
  const d = writeLock.getDomainDb('telemetry');
  const existing = d.prepare('SELECT ctm_session_id FROM session_analyses').all().map(r => r.ctm_session_id);
  const validSet = new Set(validSessionIds);
  const deleteAnalysis = d.prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?');
  const deleteTransaction = d.transaction(() => {
    let removed = 0;
    for (const id of existing) {
      if (options.shouldCancel?.()) {
        const error = new Error('stale session analysis deletion cancelled');
        error.code = 'CTM_DB_OWNER_REQUEST_CANCELLED';
        throw error;
      }
      if (!validSet.has(id)) {
        _deleteAnalysisFts(id, { throwOnError: true });
        deleteAnalysis.run(id);
        removed++;
      }
    }
    return removed;
  });
  return deleteTransaction();
}

function upsertAnalysisFts(sessionId, data, options = {}) {
  if (!_hasFtsTable('session_analyses_fts')) return;
  try {
    const d = writeLock.getDomainDb('telemetry');
    const analysis = d.prepare(
      'SELECT rowid FROM session_analyses WHERE ctm_session_id = ?'
    ).get(sessionId);
    if (!analysis) return;
    const rowid = analysis.rowid;
    const topics = Array.isArray(data.topics) ? data.topics.join(', ') : (data.topics || '');
    const skills = Array.isArray(data.skills_used) ? data.skills_used.join(', ') : (data.skills_used || '');

    // Delete old entry first (contentless FTS requires explicit delete)
    try { d.prepare('DELETE FROM session_analyses_fts WHERE rowid = ?').run(rowid); }
    catch (e) {
      if (options.throwOnError) throw e;
      console.error('[db] FTS pre-delete error:', e.message);
    }

    d.prepare(
      'INSERT INTO session_analyses_fts(rowid, title, summary, topics, category, skills_used, first_message, project) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(rowid, data.title || '', data.summary || '', topics, data.category || '', skills, data.first_message || '', data.project || '');
  } catch (e) {
    if (options.throwOnError) throw e;
    // Silently fail — FTS is an optimization, not critical
    if (!e.message.includes('no such table')) console.error('[db] FTS upsert error:', e.message);
  }
}

// --- Session Analyses (Insights) ---
function upsertSessionAnalysis(data, options = {}) {
  const d = writeLock.getDomainDb('telemetry');
  const upsert = d.prepare(`
    INSERT INTO session_analyses (ctm_session_id, project, title, category, topics, skills_used, complexity, summary, pattern, first_message, session_modified_at, analyzed_at, token_count, message_count, prompt_efficiency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      project=excluded.project, title=excluded.title, category=excluded.category,
      topics=excluded.topics, skills_used=excluded.skills_used, complexity=excluded.complexity,
      summary=excluded.summary, pattern=excluded.pattern, first_message=excluded.first_message,
      session_modified_at=excluded.session_modified_at, analyzed_at=excluded.analyzed_at,
      token_count=excluded.token_count, message_count=excluded.message_count,
      prompt_efficiency=excluded.prompt_efficiency
  `);
  const transaction = d.transaction(() => {
    if (options.shouldCancel?.()) {
      const error = new Error('session analysis upsert cancelled');
      error.code = 'CTM_DB_OWNER_REQUEST_CANCELLED';
      throw error;
    }
    upsert.run(
      data.session_id, data.project || '', data.title || '', data.category || '',
      JSON.stringify(data.topics || []), JSON.stringify(data.skills_used || []),
      data.complexity || '', data.summary || '', data.pattern || '',
      data.first_message || '', data.session_modified_at || '',
      data.token_count || 0, data.message_count || 0,
      JSON.stringify(data.prompt_efficiency || {})
    );

    // Keep the analysis row and its FTS representation in one atomic write.
    upsertAnalysisFts(data.session_id, data, { throwOnError: true });
    // The cancellation word can change while SQLite is executing. Recheck before
    // the transaction commits so an input-generation abort rolls back both writes.
    if (options.shouldCancel?.()) {
      const error = new Error('session analysis upsert cancelled');
      error.code = 'CTM_DB_OWNER_REQUEST_CANCELLED';
      throw error;
    }
  });
  return transaction();
}

function invalidateFtsRowidMap() {
  // Compatibility no-op. Analysis FTS rowids are now the durable SQLite
  // rowids from session_analyses, so there is no process-local map to reset.
}

function backfillFts() {
  if (!_hasFtsTable('session_analyses_fts')) return 0;
  try {
    const d = writeLock.getDomainDb('telemetry');
    const analyses = d.prepare('SELECT rowid, * FROM session_analyses ORDER BY rowid').all();
    const ftsRows = d.prepare('SELECT rowid FROM session_analyses_fts ORDER BY rowid').all();
    const rowidsMatch = ftsRows.length === analyses.length
      && analyses.every((analysis, index) => analysis.rowid === ftsRows[index]?.rowid);
    if (rowidsMatch && ftsRows.length > 0) return 0;
    if (ftsRows.length > 0 && process.env.CTM_FTS_ROWID_REINDEX === '0') return 0;

    if (ftsRows.length > 0) d.exec("DELETE FROM session_analyses_fts");

    let indexed = 0;
    for (const a of analyses) {
      upsertAnalysisFts(a.ctm_session_id, a);
      indexed++;
    }
    if (indexed > 0) {
      console.log(`[db] FTS5 backfill: rebuilt ${ftsRows.length} -> ${indexed} session analyses`);
    }
    return indexed;
  } catch (e) {
    console.error('[db] FTS backfill error:', e.message);
    return 0;
  }
}

function ftsSearchAnalyses(query, limit = 50, options = {}) {
  if (!_hasFtsTable('session_analyses_fts')) return [];
  try {
    const { expandQueryFuzzy } = require('../../fuzzy-utils');
    const { ftsQuery, expansions } = expandQueryFuzzy(query, { ...options, prefix: true });
    if (!ftsQuery) return [];

    const rows = writeLock.getDomainDb('telemetry').prepare(`
      SELECT session_analyses_fts.rowid, session_analyses.ctm_session_id AS session_id,
        session_analyses.ctm_session_id, rank,
        highlight(session_analyses_fts, 0, '<mark>', '</mark>') as h_title,
        highlight(session_analyses_fts, 1, '<mark>', '</mark>') as h_summary,
        highlight(session_analyses_fts, 2, '<mark>', '</mark>') as h_topics,
        highlight(session_analyses_fts, 3, '<mark>', '</mark>') as h_category,
        highlight(session_analyses_fts, 4, '<mark>', '</mark>') as h_skills,
        highlight(session_analyses_fts, 5, '<mark>', '</mark>') as h_first_message,
        highlight(session_analyses_fts, 6, '<mark>', '</mark>') as h_project
      FROM session_analyses_fts
      JOIN session_analyses ON session_analyses.rowid = session_analyses_fts.rowid
      WHERE session_analyses_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(ftsQuery, limit);

    return rows.map(r => ({
      ...r,
      _fuzzyExpansions: expansions.length > 0 ? expansions : undefined,
    }));
  } catch (e) {
    if (!e.message.includes('no such table')) console.error('[db] FTS search error:', e.message);
    return [];
  }
}

function _yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function _hashBufferIncremental(buffer) {
  const hash = crypto.createHash('md5');
  if (!buffer || buffer.length <= S.IMAGE_HASH_CHUNK_BYTES) {
    hash.update(buffer || Buffer.alloc(0));
    return hash.digest('hex');
  }
  for (let offset = 0; offset < buffer.length; offset += S.IMAGE_HASH_CHUNK_BYTES) {
    hash.update(buffer.subarray(offset, offset + S.IMAGE_HASH_CHUNK_BYTES));
    if (offset + S.IMAGE_HASH_CHUNK_BYTES < buffer.length) await _yieldToEventLoop();
  }
  return hash.digest('hex');
}

// Hash the bytes + write the deduped file into DEFAULT_IMAGES_DIR. NO database
// access — pure crypto/fs, so it is safe to run on the main thread (the hash is
// chunked + yields, the write streams). Splitting this out of saveImage lets the
// upload path do the file work WITHOUT sitting in the db-owner worker's
// serialized write queue, where image pastes were stuck behind seconds of
// unrelated DB writes (queueMs in the [img-upload] log). Returns the stored name,
// path, and timing; the tiny INSERT is the caller's concern.
async function _writeImageBlob(buffer, filename) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer || []);
  const _t0 = performance.now();
  const ext = pclassifyDomain._imageExtension(filename);
  const hash = await _hashBufferIncremental(buffer);
  const _tHash = performance.now();
  const storedFilename = `${hash}${ext}`;
  const filePath = path.join(S.DEFAULT_IMAGES_DIR, storedFilename);

  let wrote = false;
  if (!(await pclassifyDomain._pathExistsAsync(filePath))) {
    try {
      await pclassifyDomain._writeBufferStream(filePath, buffer);
      wrote = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
  }
  const _tWrite = performance.now();
  return {
    storedFilename, filePath, wrote,
    bytes: buffer.length,
    hashMs: Math.round(_tHash - _t0),
    writeMs: Math.round(_tWrite - _tHash), // incl. the dedup stat on the backup dir
  };
}

// Legacy worker-side save retained for CTM_MEDIA_WRITE_BEHIND=0 and explicit
// worker operations. The normal upload path is lib/media-store.js: blob + journal
// become durable before the response, and this SQLite bookkeeping happens later.
// Do not call enqueueOwnerWrite here because that would post the worker to itself.
async function saveImage(promptId, buffer, filename, mimeType) {
  const blob = await _writeImageBlob(buffer, filename);
  const _t0 = performance.now();
  // Use NULL for prompt_id=0 (queue panel images not tied to a prompt) to avoid FK constraint
  const pid = promptId && promptId > 0 ? promptId : null;
  const result = writeLock.getDomainDb('core').prepare(
    'INSERT INTO images (prompt_id, filename, mime_type, file_path) VALUES (?, ?, ?, ?)'
  ).run(pid, filename, mimeType || 'image/png', blob.filePath);
  return {
    id: result.lastInsertRowid, filename: blob.storedFilename, path: blob.filePath,
    _timing: {
      bytes: blob.bytes, hashMs: blob.hashMs, writeMs: blob.writeMs, wrote: blob.wrote,
      insertMs: Math.round(performance.now() - _t0),
    },
  };
}

// Compatibility path used only when CTM_MEDIA_WRITE_BEHIND=0. The first-class
// media store owns normal upload durability, retry idempotency, and asynchronous
// row projection. deferRow preserves the old response contract for rollback.
async function saveImageDecoupled(promptId, buffer, filename, mimeType, options = {}) {
  const blob = await _writeImageBlob(buffer, filename);
  const pid = promptId && promptId > 0 ? promptId : null;
  const runInsert = () => writeLock.enqueueOwnerWrite('saveImage', (db) => db.prepare(
    'INSERT INTO images (prompt_id, filename, mime_type, file_path) VALUES (?, ?, ?, ?)'
  ).run(pid, filename, mimeType || 'image/png', blob.filePath));

  const baseTiming = { bytes: blob.bytes, hashMs: blob.hashMs, writeMs: blob.writeMs, wrote: blob.wrote };

  if (options.deferRow) {
    // Fire-and-forget: the file is already on disk (served by filename), so the
    // image works immediately; the bookkeeping row lands when the queue drains.
    Promise.resolve().then(runInsert).catch((err) => {
      console.error('[img-upload] deferred INSERT failed:', err && err.message ? err.message : err);
    });
    return {
      id: null, filename: blob.storedFilename, path: blob.filePath,
      _timing: { ...baseTiming, insertMs: 0, deferred: true },
    };
  }

  const _t0 = performance.now();
  const result = await runInsert();
  return {
    id: result.lastInsertRowid, filename: blob.storedFilename, path: blob.filePath,
    _timing: { ...baseTiming, insertMs: Math.round(performance.now() - _t0) },
  };
}

async function _applyTerminalDraftImage(options = {}) {
  const internal = pclassifyDomain.getTerminalDraftImageInternal(options.sessionId, options.attachmentId);
  if (!internal) throw pclassifyDomain._terminalDraftError('CTM_DRAFT_NOT_FOUND', 'Image draft not found');
  const expected = Number(options.expectedRevision || 0);
  if (internal.revision !== expected) throw pclassifyDomain._terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', { current: internal });
  if (['frozen', 'submitted', 'orphaned'].includes(internal.state)) throw pclassifyDomain._terminalDraftError('CTM_DRAFT_FROZEN', 'Image draft can no longer be edited');
  const validated = pclassifyDomain._validateTerminalDraftImage(options.buffer, options.mimeType || 'image/png');
  const hash = crypto.createHash('sha256').update(validated.buffer).digest('hex');
  // A canonical no-op preserves the durable lifecycle version and
  // skips the write entirely (same rule as the media-store lane) instead of bumping the version
  // for a mutation that changed nothing.
  if (hash === String(internal.currentHash || '') && validated.mime === String(internal.mimeType || '')) {
    return pclassifyDomain._terminalDraftPublic(writeLock.getDomainDb('core').prepare(
      'SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(options.attachmentId)));
  }
  // The compatibility SQL lane allocates the lifecycle version when no media-store
  // entity owner is active for this attachment (write-behind off), so a later store boot can never
  // collide with an independently allocated SQL version. Overflow fails before any write.
  const nextStateVersion = S._nextDraftStateVersion(internal.stateVersion);
  const blob = await saveImageDecoupled(0, validated.buffer, options.filename || 'terminal-image.png', validated.mime);
  const revision = expected + 1;
  const previousBytes = await fs.promises.readFile(internal.workingPath);
  await pclassifyDomain._atomicReplaceTerminalDraft(internal.workingPath, validated.buffer);
  let changes = 0;
  try {
    changes = await writeLock.enqueueOwnerWrite('applyTerminalDraftImage', (d) => d.transaction(() => {
      const image = d.prepare('SELECT id FROM images WHERE file_path = ? ORDER BY id DESC LIMIT 1').get(blob.path);
      const result = d.prepare(`UPDATE terminal_draft_images SET current_image_id = ?, current_filename = ?, current_hash = ?,
        mime_type = ?, revision = ?, state_version = ?, updated_at = datetime('now')
        WHERE attachment_id = ? AND session_id = ? AND revision = ?`)
        .run(image?.id || null, blob.filename, hash, validated.mime, revision, nextStateVersion,
          String(options.attachmentId), String(options.sessionId), expected);
      if (!result.changes) return 0;
      d.prepare(`INSERT INTO terminal_draft_image_revisions
        (attachment_id, revision, image_id, filename, content_hash, mime_type) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(String(options.attachmentId), revision, image?.id || null, blob.filename, hash, validated.mime);
      return result.changes;
    })());
  } catch (error) {
    await pclassifyDomain._atomicReplaceTerminalDraft(internal.workingPath, previousBytes).catch(() => {});
    throw error;
  }
  if (!changes) await pclassifyDomain._atomicReplaceTerminalDraft(internal.workingPath, previousBytes);
  if (!changes) throw pclassifyDomain._terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client');
  return pclassifyDomain._terminalDraftPublic(writeLock.getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(options.attachmentId)));
}

function applyTerminalDraftImage(options = {}) {
  return pclassifyDomain._withTerminalDraftMutationLock(options.attachmentId, () => _applyTerminalDraftImage(options));
}

function _messageTextForFts(msg) {
  if (!msg) return { role: null, text: '' };
  const role = msg.role || (msg.type === 'human' ? 'user' : msg.type === 'assistant' ? 'assistant' : null);
  if (!role || (role !== 'user' && role !== 'assistant')) return { role: null, text: '' };

  let text = '';
  if (typeof msg.content === 'string') {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .filter(b => b.type === 'text' || b.type === 'tool_result')
      .map(b => b.text || b.content || '')
      .join('\n');
  } else if (typeof msg.text === 'string') {
    text = msg.text;
  } else if (typeof msg.message === 'string') {
    text = msg.message;
  }

  text = text.trim();
  // A user row's nature is decided ONCE, at ingest. The FTS index reads
  // that decision — it never re-derives it from the text. Rows the store has
  // already typed (user_prompt / context_note) are indexed as written; a row
  // that carries no stamp yet (legacy projection, live-tail event) falls back
  // to the one classifier, never to a private pattern list.
  if (role === 'user') {
    const kind = String(msg.kind || '').trim();
    if (kind) {
      if (kind !== 'user_prompt' && kind !== 'context_note') return { role: null, text: '' };
    } else {
      const stamped = String(msg.provenance || msg?.metadata?.provenance || '');
      const provenance = stamped
        || S.classifyUserProvenance({ provider: 'claude', text }).provenance;
      if (provenance !== 'human') return { role: null, text: '' };
    }
  }
  return { role, text };
}

function _messageSearchTerms(query) {
  try {
    const { normalizeFuzzySearchValue } = require('../../fuzzy-utils');
    return normalizeFuzzySearchValue(query).split(/\s+/).filter(t => t.length >= 2).slice(0, 10);
  } catch {
    return String(query || '').toLowerCase().split(/\s+/).filter(t => t.length >= 2).slice(0, 10);
  }
}

function _messageSearchSnippet(content, query, radius = 100) {
  const raw = String(content || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  const terms = _messageSearchTerms(query);
  let idx = -1;
  let matched = '';
  for (const term of terms) {
    idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) {
      matched = raw.slice(idx, idx + term.length);
      break;
    }
  }
  if (idx < 0) return raw.slice(0, 220) + (raw.length > 220 ? '...' : '');
  const start = Math.max(0, idx - radius);
  const end = Math.min(raw.length, idx + Math.max(matched.length, 1) + radius);
  const before = raw.slice(start, idx);
  const after = raw.slice(idx + matched.length, end);
  return `${start > 0 ? '...' : ''}${before}<mark>${matched}</mark>${after}${end < raw.length ? '...' : ''}`;
}
function getMessageExtractionStats() {
  return JSON.parse(JSON.stringify(S._messageExtractionStats));
}
function resetMessageExtractionStats() {
  S._messageExtractionStats.append = 0;
  S._messageExtractionStats.fullRewrite = 0;
  for (const k of Object.keys(S._messageExtractionStats.fallbackReasons)) S._messageExtractionStats.fallbackReasons[k] = 0;
  S._messageExtractionStats.lastFullRewrite = null;
} // sessionId -> durable row generation

function _sessionRowsGeneration(d, sessionId) {
  try {
    const row = d.prepare(
      'SELECT generation FROM session_message_rows_generations WHERE ctm_session_id = ?'
    ).get(String(sessionId));
    return Number(row?.generation || 0);
  } catch { return -1; }
}

function _markSessionRowsKnownDense(d, sessionId) {
  S._knownDenseSessionRows.set(String(sessionId), _sessionRowsGeneration(d, sessionId));
}

function _sessionRowsKnownDense(d, sessionId) {
  const id = String(sessionId);
  return S._knownDenseSessionRows.has(id)
    && S._knownDenseSessionRows.get(id) === _sessionRowsGeneration(d, id);
}

function _sessionMessageRowsDensity(d, sessionId) {
  if (!sessionId || !writeLock._tableExists('session_message_rows')) {
    return { checked: false, rowCount: 0, minIndex: null, maxIndex: null, dense: false, nonDense: false };
  }
  const row = d.prepare(`
    SELECT COUNT(*) AS rowCount,
           MIN(message_index) AS minIndex,
           MAX(message_index) AS maxIndex
      FROM session_message_rows
     WHERE ctm_session_id = ?
  `).get(sessionId);
  const rowCount = Number(row?.rowCount || 0);
  const minIndex = row?.minIndex == null ? null : Number(row.minIndex);
  const maxIndex = row?.maxIndex == null ? null : Number(row.maxIndex);
  const dense = rowCount > 0 && minIndex === 0 && rowCount === maxIndex + 1;
  if (dense) _markSessionRowsKnownDense(d, sessionId);
  else S._knownDenseSessionRows.delete(String(sessionId));
  return {
    checked: true,
    rowCount,
    minIndex,
    maxIndex,
    dense,
    nonDense: rowCount > 0 && !dense,
  };
}
exports.getNextScrollbackSeq = getNextScrollbackSeq;
exports.loadScrollback = loadScrollback;
exports.loadScrollbackTail = loadScrollbackTail;
exports.clearScrollback = clearScrollback;
exports._hashScrollbackArgs = _hashScrollbackArgs;
exports._normalizeScrollbackIdentity = _normalizeScrollbackIdentity;
exports.getScrollbackIdentity = getScrollbackIdentity;
exports.setScrollbackIdentity = setScrollbackIdentity;
exports._scrollbackIdentityIds = _scrollbackIdentityIds;
exports._scrollbackIdentityMismatch = _scrollbackIdentityMismatch;
exports.inspectScrollbackForSession = inspectScrollbackForSession;
exports.prepareScrollbackForSession = prepareScrollbackForSession;
exports.listHooks = listHooks;
exports.getEnabledHooks = getEnabledHooks;
exports.createHook = createHook;
exports.deleteHook = deleteHook;
exports.toggleHook = toggleHook;
exports._hasFtsTable = _hasFtsTable;
exports._deleteAnalysisFts = _deleteAnalysisFts;
exports.deleteSessionAnalysis = deleteSessionAnalysis;
exports.deleteStaleAnalyses = deleteStaleAnalyses;
exports.upsertAnalysisFts = upsertAnalysisFts;
exports.upsertSessionAnalysis = upsertSessionAnalysis;
exports.invalidateFtsRowidMap = invalidateFtsRowidMap;
exports.backfillFts = backfillFts;
exports.ftsSearchAnalyses = ftsSearchAnalyses;
exports._yieldToEventLoop = _yieldToEventLoop;
exports._hashBufferIncremental = _hashBufferIncremental;
exports._writeImageBlob = _writeImageBlob;
exports.saveImage = saveImage;
exports.saveImageDecoupled = saveImageDecoupled;
exports._applyTerminalDraftImage = _applyTerminalDraftImage;
exports.applyTerminalDraftImage = applyTerminalDraftImage;
exports._messageTextForFts = _messageTextForFts;
exports._messageSearchTerms = _messageSearchTerms;
exports._messageSearchSnippet = _messageSearchSnippet;
exports.getMessageExtractionStats = getMessageExtractionStats;
exports.resetMessageExtractionStats = resetMessageExtractionStats;
exports._sessionRowsGeneration = _sessionRowsGeneration;
exports._markSessionRowsKnownDense = _markSessionRowsKnownDense;
exports._sessionRowsKnownDense = _sessionRowsKnownDense;
exports._sessionMessageRowsDensity = _sessionMessageRowsDensity;
