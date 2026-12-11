const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const currentHosted = require('./06-current-hosted');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');



// --- Domain auto-classification ---
// classifyDomain used to run 6 GLOBAL regex `.match()` passes over the FULL
// `${title} ${content}`.toLowerCase() string on
// every call (createPrompt/updatePrompt/autoTagAllPrompts), re-allocating a fresh RegExp per
// rule per call via `new RegExp(patterns.source, 'gi')`. For multi-hundred-MB `content` (e.g. a
// full session transcript landed as a prompt body) that's two full-string copies (template
// concat + toLowerCase) plus 6 full rescans. NOTE: this path is NOT reachable from a DB-free
// read-pool worker — db.js is never `require`d by workers/read-pool-worker.js (that worker is
// deliberately DB-free; see its file-header comment) or by anything it transitively pulls in.
// It IS a genuine unbounded-regex hazard on the MAIN thread / db-owner path (createPrompt,
// updatePrompt, autoTagAllPrompts), fixed here as a related hardening pass.
//
// Fix: (1) precompile the 6 rule regexes once at module scope instead of per call; (2) sample a
// bounded prefix of the text before matching. Classification here is a coarse keyword-density
// signal (top-2 domains by match count), not an exhaustive count — for these keyword rules,
// density is uniform/dense across normal prompt or transcript text (the rules match common
// terms like "function"/"deploy"/"draft" that recur throughout, not just at the end), so a
// bounded leading sample yields the same top-2 domains as scanning the whole document for every
// realistic input, while making the cost O(sample) instead of O(content size).
// Read fresh per call (like lib/inline-row-bounds.js resolveMaxInlineBytes) rather than cached
// at module scope: the env read itself is negligible next to the regex work it bounds, and
// staying dynamic keeps the flag testable/tunable without a process restart.
function _classifyDomainSampleBoundEnabled() {
  return process.env.CTM_CLASSIFY_DOMAIN_SAMPLE_BOUND !== '0';
}
function _classifyDomainMaxBytes() {
  return Math.max(1024, Number(process.env.CTM_CLASSIFY_DOMAIN_MAX_BYTES) || 65536);
}

function classifyDomain(title, content) {
  const rawText = `${title} ${content}`;
  const maxBytes = _classifyDomainMaxBytes();
  const boundedText = (_classifyDomainSampleBoundEnabled() && rawText.length > maxBytes)
    ? rawText.slice(0, maxBytes)
    : rawText;
  const text = boundedText.toLowerCase();
  const matched = [];
  for (const { domain, re } of S.DOMAIN_RULES) {
    const matches = text.match(re);
    if (matches && matches.length >= 1) matched.push({ domain, score: matches.length });
  }
  matched.sort((a, b) => b.score - a.score);
  // Return top 2 domains max, or ['general'] if none match
  const result = matched.slice(0, 2).map(m => m.domain);
  return result.length > 0 ? result : ['general'];
}

// --- FTS sync helpers ---
// For updates, pass old values to correctly remove stale tokens from the FTS index.
// The 'delete' command must use the OLD column values (pre-update) so FTS knows which tokens to remove.
function _syncPromptFts(id, title, content, tagsJson, previous = null) {
  if (previous) {
    // FTS5 external-content delete commands require a row that is already indexed.
    try {
      writeLock.getDomainDb('core').prepare('INSERT INTO prompts_fts(prompts_fts, rowid, title, content, tags) VALUES(\'delete\', ?, ?, ?, ?)')
        .run(id, previous.title ?? '', previous.content ?? '', previous.tags ?? '[]');
    } catch (error) {
      if (S.classifySqliteError(error) === 'sqlite_missing_relation') syncOutbox._expectedSqlite('prompt-fts:delete-missing');
      else syncOutbox._reportDbError('prompt-fts:delete', error);
    }
  }
  try {
    writeLock.getDomainDb('core').prepare('INSERT INTO prompts_fts(rowid, title, content, tags) VALUES(?, ?, ?, ?)').run(id, title, content, tagsJson);
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_missing_relation') syncOutbox._expectedSqlite('prompt-fts:insert-missing');
    else syncOutbox._reportDbError('prompt-fts:insert', error);
  }
}

function getPrompt(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const row = writeLock.getDomainDb('core').prepare('SELECT p.*, (SELECT COUNT(*) FROM prompts c WHERE c.parent_id = p.id) as child_count FROM prompts p WHERE p.id = ?').get(id);
  S._settingsShadow.recordRead('getPrompt', [id], row, { primaryStart });
  return row;
}

function listPrompts({ folder_id, context_type, search, starred, limit, offset, include_children, lifecycle_status } = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const opts = { folder_id, context_type, search, starred, limit, offset, include_children, lifecycle_status };
  // prompts x prompt_usage join is now intra-core (prompt_usage reclassified core) — route to core.
  const rows = S.queryPrompts(writeLock.getDomainDb('core'), opts);
  S._settingsShadow.recordRead('listPrompts', [opts], rows, { primaryStart });
  return rows;
}

function listChildPrompts(parentId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare(
    'SELECT * FROM prompts WHERE parent_id = ? ORDER BY sort_order ASC, updated_at DESC'
  ).all(parentId);
  S._settingsShadow.recordRead('listChildPrompts', [parentId], rows, { primaryStart });
  return rows;
}

function getPromptVersions(promptId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC').all(promptId);
  S._settingsShadow.recordRead('getPromptVersions', [promptId], rows, { primaryStart });
  return rows;
}

function listFolders() {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM folders ORDER BY sort_order, name').all();
  S._settingsShadow.recordRead('listFolders', [], rows, { primaryStart });
  return rows;
}

// --- Images ---

async function _pathExistsAsync(filePath) {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function _imageExtension(filename, fallback = '.png') {
  const ext = path.extname(String(filename || '')).trim();
  return ext || fallback;
}

async function _writeBufferStream(filePath, buffer) {
  await new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(filePath, { flags: 'wx', highWaterMark: S.IMAGE_HASH_CHUNK_BYTES });
    let offset = 0;
    stream.on('error', reject);
    stream.on('finish', resolve);
    const writeNext = () => {
      let canContinue = true;
      while (offset < buffer.length && canContinue) {
        const nextOffset = Math.min(offset + S.IMAGE_HASH_CHUNK_BYTES, buffer.length);
        canContinue = stream.write(buffer.subarray(offset, nextOffset));
        offset = nextOffset;
      }
      if (offset >= buffer.length) {
        stream.end();
      } else {
        stream.once('drain', writeNext);
      }
    };
    writeNext();
  });
}

async function _removeFileIfPresent(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

function _terminalDraftError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function _validateTerminalDraftImage(buffer, mimeType) {
  return S.validateImageFile(buffer, mimeType);
}

function _terminalDraftIdentity(value, label, options = {}) {
  const normalized = String(value || '').trim();
  if (!normalized && options.optional) return '';
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(normalized)) {
    throw _terminalDraftError('CTM_DRAFT_IDENTITY_INVALID', `${label} is invalid`);
  }
  return normalized;
}

function _assertLocalTerminalDraftOwnerSync(sessionId, options = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw _terminalDraftError('CTM_DRAFT_SESSION_REQUIRED', 'Session id is required');
  const local = currentHosted._currentHostedInstanceId();
  if (options.systemProbe === true
      && /^__ctm_image_canary__:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return local;
  }
  // startup_tasks is CORE — flip-aware handle (reached on the main thread; base has no startup_tasks post-flip).
  const task = writeLock.getDomainDb('core').prepare('SELECT current_owner_instance_id FROM startup_tasks WHERE ctm_session_id = ?').get(id);
  if (!task) throw _terminalDraftError('CTM_DRAFT_SESSION_NOT_FOUND', 'Session not found');
  const owner = String(task.current_owner_instance_id || local).trim() || local;
  // This guard is what the `img-draft op=list code=CTM_SESSION_OWNER_MISMATCH` 409 comes from.
  // A raw `!==` rejects a session stamped with a PRIOR instance id that is provably the same host
  // (the ids ping-pong on a flapping fingerprint) — isSameOwnerLineage accepts the transitive
  // lineage closure while still rejecting a truly unrelated instance id.
  if (owner !== local && !currentHosted.isSameOwnerLineage(owner, local)) {
    throw _terminalDraftError('CTM_SESSION_OWNER_MISMATCH', 'Image drafts can only be changed on the session owner');
  }
  return local;
}

function assertLocalTerminalDraftOwnerSync(sessionId) {
  return _assertLocalTerminalDraftOwnerSync(sessionId);
}

// Backward-compatible worker/boot alias. Request handlers must use the async
// projection-backed resolver in server.js.
function assertLocalTerminalDraftOwner(sessionId) {
  return assertLocalTerminalDraftOwnerSync(sessionId);
}

function _terminalDraftPublic(row) {
  if (!row) return null;
  return {
    attachmentId: row.attachment_id,
    sessionId: row.session_id,
    ownerHostId: row.owner_host_instance_id,
    provider: row.provider || '',
    mode: row.mode === 'path' ? 'path' : 'token',
    ordinal: Number(row.provider_ordinal || 0),
    // The observed acknowledgement label is a distinct, nullable field. It is
    // never inferred from the legacy staging ordinal above.
    stateVersion: S._legacyDraftStateVersion(row.state_version),
    providerOrdinal: row.observed_provider_ordinal == null ? null : Number(row.observed_provider_ordinal),
    providerLabel: String(row.provider_label || ''),
    submittedInputId: String(row.submitted_input_id || ''),
    revision: Number(row.revision || 0),
    etag: `"terminal-draft-${row.attachment_id}-${row.revision}"`,
    state: row.state,
    clientRequestId: row.client_request_id || '',
    deliveryAttemptId: row.delivery_attempt_id || '',
    stateReason: row.state_reason || '',
    deliveryConfirmed: !!row.delivery_confirmed_at,
    deliveryConfirmedAt: row.delivery_confirmed_at || '',
    legacyUnconfirmed: row.mode !== 'path' && row.state === 'attached' && !row.delivery_confirmed_at,
    mimeType: row.mime_type,
    previewUrl: `/api/sessions/${encodeURIComponent(row.session_id)}/image-drafts/${encodeURIComponent(row.attachment_id)}/content?v=${row.revision}`,
    editable: String(row.provider || '').toLowerCase() === 'codex' && !['frozen', 'submitted', 'orphaned'].includes(row.state),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function _atomicReplaceTerminalDraft(filePath, buffer) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.promises.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try { await fs.promises.rename(tempPath, filePath); }
  catch (error) { await _removeFileIfPresent(tempPath); throw error; }
}

function getTerminalDraftImageInternal(sessionId, attachmentId, options = {}) {
  _assertLocalTerminalDraftOwnerSync(sessionId, options);
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE session_id = ? AND attachment_id = ?').get(String(sessionId), String(attachmentId));
  if (!row) return null;
  const resolved = path.resolve(row.working_path);
  const rel = path.relative(path.resolve(S.TERMINAL_DRAFTS_DIR), resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw _terminalDraftError('CTM_DRAFT_PATH_INVALID', 'Draft working path escaped its managed root');
  return { ..._terminalDraftPublic(row), workingPath: resolved };
}

function listTerminalDraftImages(sessionId) {
  _assertLocalTerminalDraftOwnerSync(sessionId);
  return writeLock.getDomainDb('core').prepare("SELECT * FROM terminal_draft_images WHERE session_id = ? AND state NOT IN ('orphaned', 'submitted') ORDER BY created_at, attachment_id")
    .all(String(sessionId)).map(_terminalDraftPublic);
}

function listTerminalDraftImageRevisions(attachmentId) {
  return writeLock.getDomainDb('core').prepare('SELECT attachment_id, revision, image_id, filename, content_hash, mime_type, created_at FROM terminal_draft_image_revisions WHERE attachment_id = ? ORDER BY revision')
    .all(String(attachmentId));
}

function listMediaUploadRequests(dbHandle, limit = 10000) {
  const explicitHandle = dbHandle && typeof dbHandle.prepare === 'function';
  const d = explicitHandle ? dbHandle : writeLock.getDomainDb('core');
  const requestedLimit = explicitHandle ? limit : dbHandle;
  const rows = d.prepare(`SELECT request_id, content_hash, result_json
    FROM media_upload_requests ORDER BY created_at DESC LIMIT ?`)
    .all(Math.max(1, Math.min(100000, Number(requestedLimit) || 10000)));
  return rows.map(row => {
    let result = {};
    try { result = JSON.parse(row.result_json || '{}') || {}; } catch {}
    return { requestId: row.request_id, hash: row.content_hash, result };
  });
}

function loadTerminalDraftRegistry(dbHandle) {
  const d = dbHandle && typeof dbHandle.prepare === 'function' ? dbHandle : writeLock.getDomainDb('core');
  return d.prepare(`
    SELECT d.*, i.file_path AS current_image_path, r1.content_hash AS client_request_hash
      FROM terminal_draft_images d
      LEFT JOIN images i ON i.id = d.current_image_id
      LEFT JOIN terminal_draft_image_revisions r1
        ON r1.attachment_id = d.attachment_id AND r1.revision = 1
     ORDER BY d.created_at, d.attachment_id
  `).all().map(row => ({
    ..._terminalDraftPublic(row),
    ownerHostId: row.owner_host_instance_id,
    workingPath: row.working_path,
    currentFilename: row.current_filename,
    currentHash: row.current_hash,
    clientRequestHash: row.client_request_hash || row.current_hash,
    currentPath: row.current_image_path || '',
    submittedInputId: row.submitted_input_id || '',
  }));
}

function _withTerminalDraftMutationLock(attachmentId, fn) {
  const key = String(attachmentId || '');
  const previous = S._terminalDraftMutationLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  S._terminalDraftMutationLocks.set(key, current);
  return current.finally(() => {
    if (S._terminalDraftMutationLocks.get(key) === current) S._terminalDraftMutationLocks.delete(key);
  });
}

async function _setTerminalDraftImageState(sessionId, attachmentId, state, options = {}) {
  const internal = getTerminalDraftImageInternal(sessionId, attachmentId, options);
  if (!internal) throw _terminalDraftError('CTM_DRAFT_NOT_FOUND', 'Image draft not found');
  const allowed = new Set(['ready', 'delivery_pending', 'attached', 'unconfirmed', 'failed', 'frozen', 'submitted', 'orphaned']);
  if (!allowed.has(state)) throw new TypeError('Invalid terminal draft state');
  const expected = Number(options.expectedRevision || internal.revision);
  // If-Match is validated BEFORE the canonical-no-op decision, so a
  // stale writer that happens to propose the state the row is already in still gets a revision
  // conflict — the no-op cannot be used to launder a stale precondition.
  if (expected !== Number(internal.revision)) {
    throw _terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', { current: internal });
  }
  // A canonical no-op preserves the durable lifecycle version and
  // skips the write entirely (same rule as the media-store lane), instead of bumping the version
  // for a mutation that changed nothing.
  const intended = { ...internal, state, submittedInputId: String(options.submittedInputId || '') };
  if (S.canonicalDraftDiff(internal, intended).length === 0) {
    return _terminalDraftPublic(writeLock.getDomainDb('core').prepare(
      'SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(attachmentId)));
  }
  const nextStateVersion = S._nextDraftStateVersion(internal.stateVersion);
  const result = await writeLock.enqueueOwnerWrite('setTerminalDraftImageState', (d) => d.prepare(`UPDATE terminal_draft_images
    SET state = ?, submitted_input_id = ?, frozen_at = CASE WHEN ? = 'frozen' THEN datetime('now') ELSE frozen_at END,
        state_version = ?, updated_at = datetime('now')
    WHERE session_id = ? AND attachment_id = ? AND revision = ?`)
    .run(state, String(options.submittedInputId || ''), state, nextStateVersion,
      String(sessionId), String(attachmentId), expected));
  if (!result.changes) throw _terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client');
  return _terminalDraftPublic(writeLock.getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(attachmentId)));
}

function setTerminalDraftImageState(sessionId, attachmentId, state, options = {}) {
  return _withTerminalDraftMutationLock(attachmentId, () => _setTerminalDraftImageState(sessionId, attachmentId, state, options));
}

async function _beginTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, options = {}) {
  const attempt = _terminalDraftIdentity(attemptId, 'Delivery attempt id');
  const internal = getTerminalDraftImageInternal(sessionId, attachmentId);
  if (!internal) throw _terminalDraftError('CTM_DRAFT_NOT_FOUND', 'Image draft not found');
  if (internal.state === 'delivery_pending' && internal.deliveryAttemptId === attempt) return internal;
  if (internal.state === 'delivery_pending' && internal.deliveryAttemptId !== attempt
      && String(options.supersedeAttemptId || '') !== internal.deliveryAttemptId) {
    throw _terminalDraftError('CTM_DRAFT_DELIVERY_IN_FLIGHT', 'Another delivery attempt is already in flight for this image');
  }
  if (!['ready', 'failed', 'delivery_pending'].includes(internal.state)) {
    throw _terminalDraftError('CTM_DRAFT_DELIVERY_STATE', 'Image draft cannot start provider delivery from its current state');
  }
  const expected = Number(options.expectedRevision || internal.revision);
  const nextStateVersion = S._nextDraftStateVersion(internal.stateVersion);
  const result = await writeLock.enqueueOwnerWrite('beginTerminalDraftImageDelivery', (d) => d.prepare(`UPDATE terminal_draft_images
    SET state = 'delivery_pending', delivery_attempt_id = ?, state_reason = '', delivery_confirmed_at = NULL,
        state_version = ?, updated_at = datetime('now')
    WHERE session_id = ? AND attachment_id = ? AND revision = ? AND state IN ('ready', 'failed', 'delivery_pending')`)
    .run(attempt, nextStateVersion, String(sessionId), String(attachmentId), expected));
  if (!result.changes) throw _terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client');
  return _terminalDraftPublic(writeLock.getDomainDb('core').prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(String(attachmentId)));
}

function beginTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, options = {}) {
  return _withTerminalDraftMutationLock(attachmentId,
    () => _beginTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, options));
}

async function reconcileStaleTerminalDraftImages(options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  if (sessionId) _assertLocalTerminalDraftOwnerSync(sessionId);
  const staleMs = Math.max(60 * 1000, Number(options.staleMs || 2 * 60 * 1000));
  const before = new Date(Number(options.now || Date.now()) - staleMs).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
  const params = sessionId ? [before, sessionId] : [before];
  const recovered = await writeLock.enqueueOwnerWrite('reconcileStaleTerminalDraftImages', (d) => {
    const select = d.prepare(`SELECT * FROM terminal_draft_images
      WHERE state IN ('delivery_pending', 'frozen') AND updated_at < ?${sessionId ? ' AND session_id = ?' : ''}`);
    const update = d.prepare(`UPDATE terminal_draft_images
      SET state = 'failed', state_reason = 'Image delivery was interrupted. Retry or remove it.',
          delivery_confirmed_at = NULL, state_version = state_version + 1, updated_at = datetime('now')
      WHERE attachment_id = ? AND state IN ('delivery_pending', 'frozen')`);
    const read = d.prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?');
    return d.transaction((queryParams) => select.all(...queryParams).reduce((items, row) => {
      if (S._legacyDraftStateVersion(row.state_version) >= S.CTM_DRAFT_STATE_VERSION_MAX) {
        throw _terminalDraftError('CTM_DRAFT_STATE_VERSION_OVERFLOW', 'Image draft lifecycle version would overflow');
      }
      if (update.run(row.attachment_id).changes > 0) items.push(read.get(row.attachment_id));
      return items;
    }, []))(params);
  });
  return recovered.map(_terminalDraftPublic);
}

function completeTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, outcome, options = {}) {
  return _withTerminalDraftMutationLock(attachmentId,
    () => S._completeTerminalDraftImageDelivery(sessionId, attachmentId, attemptId, outcome, options));
}

function getImage(id) {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM images WHERE id = ?').get(id);
}

function updateImageAnnotations(id, annotations) {
  writeLock.getDomainDb('core').prepare('UPDATE images SET annotations = ? WHERE id = ?').run(JSON.stringify(annotations), id);
}

function listImages(promptId) {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM images WHERE prompt_id = ? ORDER BY created_at').all(promptId);
}


function _sanitizeSessionImageSegment(value, fallback) {
  const clean = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 120);
  return clean || fallback;
}

function _sessionImageTimestampSlug(value) {
  let date = null;
  if (typeof value === 'number' && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    date = Number.isFinite(n) && /^\d+$/.test(value.trim()) ? new Date(n) : new Date(value);
  }
  if (!date || Number.isNaN(date.getTime())) date = new Date();
  return date.toISOString().replace(/[-:.]/g, '').replace(/Z$/, 'Z');
}

function _sessionImagePromptHash(text, fallbackParts = []) {
  const source = String(text || '').trim() || fallbackParts.map(v => String(v || '')).join('|') || String(Date.now());
  return crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
}

function _pathInsideDir(filePath, dirPath) {
  const resolvedFile = path.resolve(filePath || '');
  const resolvedDir = path.resolve(dirPath || '');
  return resolvedFile === resolvedDir || resolvedFile.startsWith(resolvedDir + path.sep);
}

async function purgeTerminalDraftImage(sessionId, attachmentId, options = {}) {
  _assertLocalTerminalDraftOwnerSync(sessionId, options);
  const expectedRevision = Number(options.expectedRevision || 0);
  const purged = await writeLock.enqueueOwnerWrite('purgeTerminalDraftImage', (d) => d.transaction(() => {
    const row = d.prepare(`SELECT revision FROM terminal_draft_images
      WHERE session_id = ? AND attachment_id = ?`).get(String(sessionId), String(attachmentId));
    if (!row) return { deleted: false, workingPath: '', cleanupPaths: [] };
    if (expectedRevision && Number(row.revision) !== expectedRevision) {
      throw _terminalDraftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client');
    }
    return S._purgeTerminalDraftOnHandle(d, {
      sessionId,
      attachmentId,
      revision: Number(row.revision),
      // The direct SQL deletion writes the equivalent permanent purge marker in the
      // same transaction, so a stale journal replay can never resurrect this attachment.
    }, { markerJournalId: `direct-terminal-draft-purge:${String(attachmentId)}` });
  })());
  if (!purged.deleted) return purged;
  const cleanup = [
    { filePath: purged.workingPath, root: S.TERMINAL_DRAFTS_DIR },
    ...(purged.cleanupPaths || []).map(filePath => ({ filePath, root: S.DEFAULT_IMAGES_DIR })),
  ];
  await Promise.allSettled(cleanup.map(({ filePath, root }) => {
    if (!filePath || !_pathInsideDir(filePath, root)) return Promise.resolve();
    return _removeFileIfPresent(path.resolve(filePath));
  }));
  return { deleted: true };
}

function _imageRowForReference(ref, database = writeLock.getDomainDb('core')) {
  const imageId = Number(ref && ref.id || 0);
  if (Number.isInteger(imageId) && imageId > 0) {
    const row = database.prepare('SELECT * FROM images WHERE id = ?').get(imageId);
    if (row) return row;
  }

  const candidate = String(ref && (ref.file_path || ref.path) || '').trim();
  if (candidate && _pathInsideDir(candidate, S.DEFAULT_IMAGES_DIR)) {
    const resolved = path.resolve(candidate);
    const row = database.prepare(
      'SELECT * FROM images WHERE file_path = ? OR file_path LIKE ? ORDER BY id DESC LIMIT 1'
    ).get(resolved, '%/' + path.basename(resolved));
    if (row) return row;
    if (fs.existsSync(resolved)) {
      return {
        id: null,
        filename: path.basename(resolved),
        mime_type: ref && (ref.mimeType || ref.mime_type) || 'image/png',
        file_path: resolved,
      };
    }
  }

  const filename = path.basename(String(ref && ref.filename || '').trim());
  if (filename) {
    const row = database.prepare(
      'SELECT * FROM images WHERE filename = ? OR file_path LIKE ? ORDER BY id DESC LIMIT 1'
    ).get(filename, '%/' + filename);
    if (row) return row;
  }

  return null;
}

function _secureDraftImageForReference(ref, context = {}, database = writeLock.getDomainDb('core')) {
  const attachmentId = String(ref && (ref.attachmentId || ref.attachment_id) || '').trim();
  if (!attachmentId) return null;
  const sessionId = String(context.sessionId || '').trim();
  const submissionId = String(context.submissionId || '').trim();
  const revision = Number(ref && (ref.revision || ref.attachmentRevision || ref.attachment_revision) || 0);
  if (!sessionId) return { secure: true, attachmentId, reason: 'secure_session_required' };
  if (!submissionId) return { secure: true, attachmentId, reason: 'secure_submission_required' };
  if (!Number.isInteger(revision) || revision < 1) {
    return { secure: true, attachmentId, reason: 'secure_revision_required' };
  }

  // The media-write-behind draft store (lib/media-store.js) keeps its own in-memory/journaled
  // rows for terminal image drafts instead of the terminal_draft_image* tables this SQL query
  // targets (see server.js _runTerminalDraftOperation's write-behind branch) -- when it's
  // active, the query below always misses (those tables are never populated), so every
  // submission's secure reference check failed closed ("could not be resolved exactly"),
  // permanently blocking finalization. `context.mediaDrafts` is a plain, pre-resolved
  // Map<attachmentId, {revision, state, submittedInputId, filePath, mimeType, filename}> the
  // caller builds main-thread-side (see handleSessionImageRefs in api-prompts.js, which asks
  // the live media store via runTerminalDraft('internal', ...) before this call crosses the
  // DB-owner-mutation boundary -- a live function reference could not survive that crossing).
  // When an entry exists for this attachmentId it is authoritative and the legacy SQL path
  // below is skipped entirely; when absent (media store unavailable, or legacy/no-write-behind
  // mode) behavior is unchanged.
  const mediaDraft = context.mediaDrafts instanceof Map ? context.mediaDrafts.get(attachmentId) : null;
  if (mediaDraft) {
    if (Number(mediaDraft.revision || 0) !== revision) {
      return { secure: true, attachmentId, revision, reason: 'secure_draft_revision_not_found' };
    }
    if (!['frozen', 'submitted'].includes(String(mediaDraft.state || ''))) {
      return { secure: true, attachmentId, revision, reason: 'secure_draft_not_frozen' };
    }
    if (String(mediaDraft.submittedInputId || '') !== submissionId) {
      return { secure: true, attachmentId, revision, reason: 'secure_submission_mismatch' };
    }
    if (!mediaDraft.filePath) return { secure: true, attachmentId, revision, reason: 'file_path_missing' };
    return {
      secure: true,
      attachmentId,
      revision,
      submissionId,
      contentHash: mediaDraft.contentHash || '',
      row: {
        id: null,
        filename: mediaDraft.filename || '',
        mime_type: mediaDraft.mimeType || '',
        file_path: mediaDraft.filePath,
      },
    };
  }

  const row = database.prepare(`
    SELECT d.attachment_id, d.session_id, d.state, d.submitted_input_id,
           r.revision AS attachment_revision, r.content_hash,
           i.id, i.filename, i.mime_type, i.file_path
      FROM terminal_draft_images d
      JOIN terminal_draft_image_revisions r
        ON r.attachment_id = d.attachment_id AND r.revision = ?
      JOIN images i ON i.id = r.image_id
     WHERE d.session_id = ? AND d.attachment_id = ?
     LIMIT 1
  `).get(revision, sessionId, attachmentId);
  if (!row) return { secure: true, attachmentId, revision, reason: 'secure_draft_revision_not_found' };
  if (!['frozen', 'submitted'].includes(String(row.state || ''))) {
    return { secure: true, attachmentId, revision, reason: 'secure_draft_not_frozen' };
  }
  if (String(row.submitted_input_id || '') !== submissionId) {
    return { secure: true, attachmentId, revision, reason: 'secure_submission_mismatch' };
  }
  return {
    secure: true,
    attachmentId,
    revision,
    submissionId,
    contentHash: row.content_hash || '',
    row,
  };
}

function _resolveSessionImageReference(ref, context = {}, database = writeLock.getDomainDb('core')) {
  const secure = _secureDraftImageForReference(ref, context, database);
  if (secure) return secure;
  const row = _imageRowForReference(ref, database);
  return row ? { secure: false, row } : { secure: false, reason: 'image_not_found' };
}

async function _ensureRelativeSymlink(linkPath, relativeTarget) {
  try {
    const stat = await fs.promises.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      const current = await fs.promises.readlink(linkPath);
      if (current === relativeTarget) return;
    }
    await fs.promises.unlink(linkPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  await fs.promises.symlink(relativeTarget, linkPath);
}

async function _atomicWriteSessionImageManifest(filePath, manifest) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.promises.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    await _removeFileIfPresent(tempPath);
    throw error;
  }
}

async function recordSessionImageRefsOnHandle(database, data = {}, options = {}) {
  if (!database || typeof database.prepare !== 'function') throw new TypeError('database handle required');
  const imagesDir = path.resolve(options.imagesDir || S.DEFAULT_IMAGES_DIR);
  const sessionImagesDir = path.resolve(options.sessionImagesDir || S.SESSION_IMAGES_DIR);
  const sessionId = String(data.sessionId || data.session_id || '').trim();
  if (!sessionId) throw new Error('sessionId required');
  const submissionId = String(data.submissionId || data.submission_id || '').trim();
  const refs = Array.isArray(data.images) ? data.images : Array.isArray(data.attachments) ? data.attachments : [];
  const sessionSlug = _sanitizeSessionImageSegment(sessionId, 'session');
  const timestampSlug = _sessionImageTimestampSlug(data.submittedAt || data.submitted_at || Date.now());
  const promptHash = _sanitizeSessionImageSegment(
    data.promptHash || data.prompt_hash || _sessionImagePromptHash(data.promptText || data.prompt_text || '', [sessionId, timestampSlug]),
    'prompt'
  ).slice(0, 32);
  const refDir = path.join(sessionImagesDir, sessionSlug);

  const links = [];
  const skipped = [];
  const resolvedRefs = refs.map((ref) => {
    const resolution = _resolveSessionImageReference(ref, { sessionId, submissionId, mediaDrafts: options.mediaDrafts }, database);
    let targetPath = null;
    let reason = resolution.reason || '';
    if (resolution.row && resolution.row.file_path) {
      targetPath = path.resolve(resolution.row.file_path);
      if (!_pathInsideDir(targetPath, imagesDir)) {
        targetPath = null;
        reason = 'outside_image_store';
      } else if (!fs.existsSync(targetPath)) {
        targetPath = null;
        reason = 'file_missing';
      }
    } else if (resolution.row) {
      reason = 'file_path_missing';
    }
    return { ref, resolution, targetPath, reason };
  });
  for (const { ref, resolution, targetPath, reason } of resolvedRefs) {
    if (targetPath) continue;
    skipped.push({
      label: ref && ref.label || '',
      attachment_id: resolution.attachmentId || null,
      attachment_revision: resolution.revision || null,
      reason: reason || 'image_not_found',
    });
  }
  const unresolvedSecure = skipped.filter(item => item.attachment_id);
  const resolvedCount = resolvedRefs.filter(item => item.targetPath).length;

  await fs.promises.mkdir(refDir, { recursive: true });
  const seenReferences = new Set();
  let index = 0;
  for (const { ref, resolution, targetPath } of resolvedRefs) {
    const row = resolution.row;
    if (!row || !targetPath) continue;
    const referenceKey = resolution.secure
      ? `secure:${resolution.attachmentId}:${resolution.revision}`
      : `legacy:${targetPath}`;
    if (seenReferences.has(referenceKey)) continue;
    seenReferences.add(referenceKey);
    index += 1;
    const ext = path.extname(targetPath) || path.extname(row.filename || '') || '.png';
    const linkName = `${timestampSlug}-${promptHash}-image-${String(index).padStart(2, '0')}${ext}`;
    const linkPath = path.join(refDir, linkName);
    const relativeTarget = path.relative(refDir, targetPath);
    await _ensureRelativeSymlink(linkPath, relativeTarget);
    links.push({
      label: ref && ref.label || `[Image #${index}]`,
      confirmation: ref && ref.confirmation === 'unconfirmed' ? 'unconfirmed' : 'confirmed',
      image_id: row.id || null,
      filename: row.filename || path.basename(targetPath),
      mime_type: row.mime_type || ref && ref.mimeType || 'image/png',
      link: linkName,
      target: relativeTarget,
      attachment_id: resolution.attachmentId || null,
      attachment_revision: resolution.revision || null,
      content_hash: resolution.contentHash || null,
    });
  }

  const manifestName = `${timestampSlug}-${promptHash}.json`;
  const manifest = {
    schema_version: 2,
    session_id: sessionId,
    submission_id: submissionId || null,
    submitted_at: timestampSlug,
    prompt_hash: promptHash,
    prompt_text_hash: String(data.promptTextHash || data.prompt_text_hash || '').trim()
      || _sessionImagePromptHash(data.promptText || data.prompt_text || '', [sessionId, timestampSlug]),
    created_at: new Date().toISOString(),
    links,
    skipped,
  };
  await _atomicWriteSessionImageManifest(path.join(refDir, manifestName), manifest);
  if (unresolvedSecure.length && resolvedCount === 0) {
    const error = new Error('All secure session image references failed to resolve exactly');
    error.code = 'CTM_SESSION_IMAGE_REF_UNRESOLVED';
    error.details = unresolvedSecure;
    error.manifest = manifestName;
    throw error;
  }
  return {
    sessionId,
    refDir,
    manifest: manifestName,
    links,
    skipped,
    partial: skipped.length > 0,
  };
}

function recordSessionImageRefs(data = {}, options = {}) {
  return recordSessionImageRefsOnHandle(writeLock.getDomainDb('core'), data, options);
}

// Read every session-image manifest recorded for `sessionId` (by
// recordSessionImageRefs) and normalize them into the timestamp-keyed list the
// conversation/review renderer is enriched from. Returns [] when the session
// has no manifest directory. Caller (server.js) joins these to messages by
// submit time — see lib/session-image-refs.js for why label joins don't work.
function readSessionImageRefs(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const refDir = path.join(S.SESSION_IMAGES_DIR, _sanitizeSessionImageSegment(sid, 'session'));
  let names;
  try {
    names = fs.readdirSync(refDir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const manifests = [];
  for (const name of names) {
    try {
      manifests.push(JSON.parse(fs.readFileSync(path.join(refDir, name), 'utf8')));
    } catch {
      // Skip unreadable/corrupt manifests — a bad file must not blank the rest.
    }
  }
  return S.buildSessionImageRefs(manifests);
}
exports._classifyDomainSampleBoundEnabled = _classifyDomainSampleBoundEnabled;
exports._classifyDomainMaxBytes = _classifyDomainMaxBytes;
exports.classifyDomain = classifyDomain;
exports._syncPromptFts = _syncPromptFts;
exports.getPrompt = getPrompt;
exports.listPrompts = listPrompts;
exports.listChildPrompts = listChildPrompts;
exports.getPromptVersions = getPromptVersions;
exports.listFolders = listFolders;
exports._pathExistsAsync = _pathExistsAsync;
exports._imageExtension = _imageExtension;
exports._writeBufferStream = _writeBufferStream;
exports._removeFileIfPresent = _removeFileIfPresent;
exports._terminalDraftError = _terminalDraftError;
exports._validateTerminalDraftImage = _validateTerminalDraftImage;
exports._terminalDraftIdentity = _terminalDraftIdentity;
exports._assertLocalTerminalDraftOwnerSync = _assertLocalTerminalDraftOwnerSync;
exports.assertLocalTerminalDraftOwnerSync = assertLocalTerminalDraftOwnerSync;
exports.assertLocalTerminalDraftOwner = assertLocalTerminalDraftOwner;
exports._terminalDraftPublic = _terminalDraftPublic;
exports._atomicReplaceTerminalDraft = _atomicReplaceTerminalDraft;
exports.getTerminalDraftImageInternal = getTerminalDraftImageInternal;
exports.listTerminalDraftImages = listTerminalDraftImages;
exports.listTerminalDraftImageRevisions = listTerminalDraftImageRevisions;
exports.listMediaUploadRequests = listMediaUploadRequests;
exports.loadTerminalDraftRegistry = loadTerminalDraftRegistry;
exports._withTerminalDraftMutationLock = _withTerminalDraftMutationLock;
exports._setTerminalDraftImageState = _setTerminalDraftImageState;
exports.setTerminalDraftImageState = setTerminalDraftImageState;
exports._beginTerminalDraftImageDelivery = _beginTerminalDraftImageDelivery;
exports.beginTerminalDraftImageDelivery = beginTerminalDraftImageDelivery;
exports.reconcileStaleTerminalDraftImages = reconcileStaleTerminalDraftImages;
exports.completeTerminalDraftImageDelivery = completeTerminalDraftImageDelivery;
exports.getImage = getImage;
exports.updateImageAnnotations = updateImageAnnotations;
exports.listImages = listImages;
exports._sanitizeSessionImageSegment = _sanitizeSessionImageSegment;
exports._sessionImageTimestampSlug = _sessionImageTimestampSlug;
exports._sessionImagePromptHash = _sessionImagePromptHash;
exports._pathInsideDir = _pathInsideDir;
exports.purgeTerminalDraftImage = purgeTerminalDraftImage;
exports._imageRowForReference = _imageRowForReference;
exports._secureDraftImageForReference = _secureDraftImageForReference;
exports._resolveSessionImageReference = _resolveSessionImageReference;
exports._ensureRelativeSymlink = _ensureRelativeSymlink;
exports._atomicWriteSessionImageManifest = _atomicWriteSessionImageManifest;
exports.recordSessionImageRefsOnHandle = recordSessionImageRefsOnHandle;
exports.recordSessionImageRefs = recordSessionImageRefs;
exports.readSessionImageRefs = readSessionImageRefs;
