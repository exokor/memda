// @a4-section brain/core/4-complete-runtime-work-item -- moved verbatim from ../../brain.js (V lines 2991-4177) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let BACKUP_DIR, BACKUP_DIR_SOURCE, DEFAULT_DB_PATH, DURABLE_CHAT_PART_TYPES, Database, _emitBrainEvent, _kvShadow,
  _loadSqliteVec, _quickCheckFile, _runtimeWorkItemRowToPublic, _shadowPrimaryStart, backupRetention,
  clearInFlight, crypto, currentDbPath, deterministicEntityId, ensureChatThread, fs, getBackupRetentionInfo,
  getDb, getRuntimeWorkItem, logWrite, markInFlight, path, removeSqliteFileSet, runImmediateTransaction,
  sweepStaleBackupTemps, uuidv4;
srv.$mirrors({
  BACKUP_DIR: (v) => { BACKUP_DIR = v; }, BACKUP_DIR_SOURCE: (v) => { BACKUP_DIR_SOURCE = v; },
  DEFAULT_DB_PATH: (v) => { DEFAULT_DB_PATH = v; },
  DURABLE_CHAT_PART_TYPES: (v) => { DURABLE_CHAT_PART_TYPES = v; }, Database: (v) => { Database = v; },
  _emitBrainEvent: (v) => { _emitBrainEvent = v; }, _kvShadow: (v) => { _kvShadow = v; },
  _loadSqliteVec: (v) => { _loadSqliteVec = v; }, _quickCheckFile: (v) => { _quickCheckFile = v; },
  _runtimeWorkItemRowToPublic: (v) => { _runtimeWorkItemRowToPublic = v; },
  _shadowPrimaryStart: (v) => { _shadowPrimaryStart = v; }, backupRetention: (v) => { backupRetention = v; },
  clearInFlight: (v) => { clearInFlight = v; }, crypto: (v) => { crypto = v; },
  currentDbPath: (v) => { currentDbPath = v; }, deterministicEntityId: (v) => { deterministicEntityId = v; },
  ensureChatThread: (v) => { ensureChatThread = v; }, fs: (v) => { fs = v; },
  getBackupRetentionInfo: (v) => { getBackupRetentionInfo = v; }, getDb: (v) => { getDb = v; },
  getRuntimeWorkItem: (v) => { getRuntimeWorkItem = v; }, logWrite: (v) => { logWrite = v; },
  markInFlight: (v) => { markInFlight = v; }, path: (v) => { path = v; },
  removeSqliteFileSet: (v) => { removeSqliteFileSet = v; },
  runImmediateTransaction: (v) => { runImmediateTransaction = v; },
  sweepStaleBackupTemps: (v) => { sweepStaleBackupTemps = v; }, uuidv4: (v) => { uuidv4 = v; },
});
// @a4-prelude-end

function completeRuntimeWorkItem(id, { cursor = null } = {}) {
  const now = Date.now();
  const cursorJson = cursor == null ? null : JSON.stringify(cursor);
  const stmt = cursorJson == null
    ? getDb().prepare(`
        UPDATE runtime_work_items
        SET state = 'completed',
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `)
    : getDb().prepare(`
        UPDATE runtime_work_items
        SET state = 'completed',
            cursor_json = ?,
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = ?,
            updated_at = ?
        WHERE id = ?
      `);
  if (cursorJson == null) stmt.run(now, now, id);
  else stmt.run(cursorJson, now, now, id);
  return getRuntimeWorkItem(id);
}

function failRuntimeWorkItem(id, { error = null, retryAfterMs = 60000 } = {}) {
  const row = getRuntimeWorkItem(id);
  if (!row) return null;
  const now = Date.now();
  const exhausted = Number(row.attempts || 0) >= Number(row.max_attempts || 0);
  getDb().prepare(`
    UPDATE runtime_work_items
    SET state = ?,
        not_before = ?,
        lease_owner = NULL,
        lease_expires_at = NULL,
        last_error = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    exhausted ? 'failed' : 'pending',
    exhausted ? null : now + Math.max(1000, Math.trunc(Number(retryAfterMs) || 60000)),
    String(error && (error.message || error.code) ? (error.message || error.code) : (error || '')).slice(0, 500),
    now,
    id
  );
  return getRuntimeWorkItem(id);
}

function listRuntimeWorkItems({ state = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 50)));
  if (state) {
    return getDb().prepare(`
      SELECT * FROM runtime_work_items
      WHERE state = ?
      ORDER BY lane ASC, priority ASC, updated_at DESC
      LIMIT ?
    `).all(String(state), cap).map(_runtimeWorkItemRowToPublic);
  }
  return getDb().prepare(`
    SELECT * FROM runtime_work_items
    ORDER BY state ASC, lane ASC, priority ASC, updated_at DESC
    LIMIT ?
  `).all(cap).map(_runtimeWorkItemRowToPublic);
}

function summarizeRuntimeWorkItems() {
  const rows = getDb().prepare(`
    SELECT state, lane, COUNT(*) AS count
    FROM runtime_work_items
    GROUP BY state, lane
    ORDER BY state ASC, lane ASC
  `).all();
  const by_state = {};
  const by_lane = {};
  for (const row of rows) {
    by_state[row.state] = (by_state[row.state] || 0) + row.count;
    by_lane[row.lane] = (by_lane[row.lane] || 0) + row.count;
  }
  return { total: rows.reduce((sum, row) => sum + row.count, 0), by_state, by_lane, rows };
}

// -- Backup --

function _backupDirForCurrentDb() {
  const dbDir = path.dirname(currentDbPath || DEFAULT_DB_PATH);
  if (BACKUP_DIR_SOURCE === 'default' && dbDir !== path.dirname(DEFAULT_DB_PATH)) {
    return path.join(dbDir, 'backups');
  }
  return BACKUP_DIR;
}

function _quickCheckBackupFile(filePath) {
  return _quickCheckFile(filePath);
}

// The consistent-snapshot primitive shared by the daily/manual backup
// and the join snapshot route. Copies the LIVE brain to `destPath` through better-sqlite3's online
// backup API — page batches that yield to the event loop (default 100 pages/batch), so a multi-GB
// brain never freezes the loop, unlike the old synchronous `VACUUM INTO` (30-120s blocked). Like
// VACUUM INTO it reads a consistent snapshot via a read transaction and does not force a WAL
// checkpoint that would perturb peer processes; SQLite transparently re-copies any pages a peer
// writes mid-backup. The image is written to a dot-temp beside the destination and validated with
// quick_check before it is renamed into place, so a killed run strands a dot-temp (reclaimed by
// sweepStaleBackupTemps), never a half-written snapshot. Returns { path }.
//
// `signal` — when the caller's AbortSignal is aborted the copy is aborted from
// the progress callback, which unwinds the await and lets the catch below delete the dot-temp
// in-process (the daily backup's child was SIGKILLed 5 s after a cancel it never observed, so a
// 4 GB dot-temp was stranded). `signal` defaults to null: every pre-existing caller is unchanged.
function _backupCancelledError() {
  return Object.assign(new Error('backup cancelled'), { code: 'MEMDA_BACKUP_CANCELLED' });
}

async function createConsistentSnapshot(destPath, { signal = null } = {}) {
  getDb(); // throws if not initialized
  const startedAt = Date.now();
  const dest = path.resolve(destPath);
  const dir = path.dirname(dest);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  // The dest NAME keeps its `memda-brain-…` spelling; the dot-temp uses the ONE home-dir spelling `.memda`.
  const tmpPath = path.join(dir, `.${path.basename(dest).replace(/^memda-/, 'memda-')}.${process.pid}.tmp`);
  // Claim this tmpPath before anything touches the dir: the sweep below (and any overlapping
  // snapshot's own sweep) must skip a temp this process is still writing.
  markInFlight(tmpPath);
  let totalPages = 0;
  let restarts = 0;
  let outcome = 'ok';
  try {
    // A signal already aborted when the snapshot starts is the cancellation case (the task held it
    // the whole time): never begin the copy, and never leave a temp to strand.
    if (signal?.aborted) throw _backupCancelledError();
    // Reclaim anything an earlier run stranded here BEFORE writing: a temp left by a killed run
    // is the leak this exists for, and this run's own tmpPath is removed either way.
    sweepStaleBackupTemps(dir, { keepPath: null });
    removeSqliteFileSet(tmpPath);
    // O_EXCL 0600 before SQLite opens it — its sidecars inherit this mode.
    fs.closeSync(fs.openSync(tmpPath, 'wx', 0o600));
    let previousRemaining = Infinity;
    // Cancellation is a THROW from the progress callback: better-sqlite3 catches it, closes the
    // copy and rejects the backup promise (lib/methods/backup.js `runBackup`), the same mechanism
    // the migration runner relies on (db-migration-runner.js:343-356). The callback fires once per
    // page batch (100), so the unwind starts within one batch of the abort — far inside the 5 s
    // cancel grace. A rising `remainingPages` means a peer write restarted the copy; it is counted
    // (evidence for the restarts question), never treated as a failure — the brain is written continuously.
    await getDb().backup(tmpPath, {
      progress: ({ totalPages: pages, remainingPages }) => {
        // Record the size first: when this very first tick is the one that aborts, the log line
        // still reports how big the copy was (pages=0 then means "the copy never ticked").
        totalPages = pages;
        if (signal && signal.aborted) throw _backupCancelledError();
        if (remainingPages > previousRemaining) restarts += 1;
        previousRemaining = remainingPages;
        return 100;
      },
    });
    const check = _quickCheckBackupFile(tmpPath);
    if (!check.ok) {
      throw new Error(`backup quick_check failed: ${check.error}`);
    }
    fs.renameSync(tmpPath, dest);
    // The rename moved only the base; quick_check's -shm/-wal stay under the temp name.
    removeSqliteFileSet(tmpPath);
  } catch (err) {
    outcome = err && err.code === 'MEMDA_BACKUP_CANCELLED' ? 'cancelled' : 'error';
    try { removeSqliteFileSet(tmpPath); } catch { /* expected: tmp snapshot never materialised when getDb().backup() failed before writing; the snapshot error is rethrown */ }
    throw err;
  } finally {
    clearInFlight(tmpPath);
    // Exactly one line per snapshot (Observability): the live evidence for the
    // restarts question and for "did the cancelled copy clean up".
    const line = `[brain] snapshot dest=${path.basename(dest)} ms=${Date.now() - startedAt} pages=${totalPages} restarts=${restarts} outcome=${outcome}`;
    if (outcome === 'error') console.error(line); else console.log(line);
  }

  return { path: dest };
}

async function createBackup(label, { signal = null } = {}) {
  getDb(); // throws if not initialized
  const backupDir = _backupDirForCurrentDb();

  const timestamp = new Date().toISOString().replace(/:/g, '-');
  const safeLabel = String(label || 'manual').replace(/[^a-z0-9_.-]+/gi, '-').replace(/^-+|-+$/g, '') || 'manual';
  const backupName = `memda-brain-${timestamp}-${safeLabel}.db`;
  const backupPath = path.join(backupDir, backupName);

  await createConsistentSnapshot(backupPath, { signal }); require('./lib/config-backup').snapshotAgentConfig(backupDir, backupName);

  cleanOldBackups(backupDir);

  return { backupName, backupPath, timestamp };
}

function listBackups() {
  const backupDir = _backupDirForCurrentDb();
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter(f => f.startsWith('memda-brain-') && f.endsWith('.db'))
    .sort().reverse()
    .map(f => {
      const stat = fs.statSync(path.join(backupDir, f));
      return { name: f, path: path.join(backupDir, f), size: stat.size, createdAt: stat.mtime.toISOString() };
    });
}

function deleteBackup(backupName) {
  // The whole file set goes: a kept `-wal`/`-shm` beside a deleted base is an unreadable orphan.
  removeSqliteFileSet(path.join(_backupDirForCurrentDb(), path.basename(backupName))); require('./lib/config-backup').removeConfigSnapshot(_backupDirForCurrentDb(), path.basename(backupName));
}

function _assertPromptPurgeBackupInventoryIsLocal() {
  const backupDir = path.resolve(_backupDirForCurrentDb());
  if (/(^|[\\/])(CloudStorage|Dropbox|OneDrive|Google Drive)([\\/]|$)/i.test(backupDir)) {
    const error = new Error('Cloud-synced Memda backup history is not enumerable');
    error.code = 'backup_versions_unverified';
    throw error;
  }
}

function _promptPurgeBackupVersion(backup) {
  const versionId = crypto.createHash('sha256')
    .update(`${backup.name}\0${backup.size}\0${backup.createdAt}`)
    .digest('base64url');
  return {
    key: `memda-local:${backup.name}`,
    name: backup.name,
    versionId,
    immutable: false,
  };
}

function listPromptPurgeBackupVersions() {
  _assertPromptPurgeBackupInventoryIsLocal();
  return listBackups().map(_promptPurgeBackupVersion);
}

function deletePromptPurgeBackupVersion(version = {}) {
  _assertPromptPurgeBackupInventoryIsLocal();
  const name = path.basename(String(version.name || ''));
  const current = listPromptPurgeBackupVersions().find((item) => item.name === name);
  if (!current) return { deleted: false, alreadyAbsent: true };
  if (!version.versionId || current.versionId !== String(version.versionId)) {
    const error = new Error('Memda backup version changed during prompt purge');
    error.code = 'backup_version_changed';
    throw error;
  }
  deleteBackup(name);
  return { deleted: true };
}

async function createPromptPurgeBackupBaseline(jobId = '') {
  _assertPromptPurgeBackupInventoryIsLocal();
  const suffix = crypto.createHash('sha256').update(String(jobId || '')).digest('hex').slice(0, 12);
  const created = await createBackup(`prompt-purge-${suffix}`);
  const version = listPromptPurgeBackupVersions().find((item) => item.name === created.backupName);
  if (!version) throw new Error('Memda prompt purge baseline was not inventoried');
  return version;
}

function restoreAndVerifyPromptPurgeBackupAbsent(baseline = {}, closure = {}) {
  _assertPromptPurgeBackupInventoryIsLocal();
  const name = path.basename(String(baseline.name || ''));
  const version = listPromptPurgeBackupVersions().find((item) => item.name === name);
  if (!version || !baseline.versionId || version.versionId !== String(baseline.versionId)) {
    const error = new Error('Memda prompt purge baseline identity changed');
    error.code = 'backup_baseline_changed';
    throw error;
  }
  const backupPath = path.join(_backupDirForCurrentDb(), name);
  const quickCheck = _quickCheckBackupFile(backupPath);
  if (!quickCheck.ok) return { absent: false, quickCheck: false };
  const restored = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    _loadSqliteVec(restored);
    const verification = require('./conversation/prompt-purge').verifyPromptFamilyAbsent(restored, closure);
    return { absent: verification.absent === true, quickCheck: true, hits: verification.hits };
  } finally {
    restored.close();
  }
}

// Plaintext pre-seal provider backups (row copy + legacy full snapshot); dot-temps are the sweep's.
const PRE_SEAL_PROVIDER_BACKUP_RE = /^(?:provider-keys-pre-seal-|brain-pre-provider-v1-).+\.db$/;

function cleanOldBackups(backupDir = BACKUP_DIR) {
  if (!fs.existsSync(backupDir)) return;
  const rows = [];
  const preSeal = [];
  for (const name of fs.readdirSync(backupDir)) {
    // Non-dot `memda-brain-*.db` only, the same filter listBackups() uses (dot names are -tmp).
    if (name.startsWith('memda-brain-') && name.endsWith('.db')) {
      try {
        rows.push({ name, createdAt: fs.statSync(path.join(backupDir, name)).mtime });
      } catch { /* expected: the base vanished between readdir and stat — a concurrent backup/delete; a missing row is simply not a prune candidate */ }
      continue;
    }
    // Age-based on the same window as daily backups (keep-N-days would keep one forever).
    if (PRE_SEAL_PROVIDER_BACKUP_RE.test(name)) {
      try { preSeal.push({ name, mtimeMs: fs.statSync(path.join(backupDir, name)).mtimeMs }); } catch { /* expected: the base vanished between readdir and stat — a concurrent delete; a missing row is not a prune candidate */ }
    }
  }
  const days = getBackupRetentionInfo().retention_days;
  // Keep EVERY backup from the N most recent UTC days that have one; remove the rest as a set.
  for (const row of backupRetention.selectExpiredBackups(rows, days)) {
    removeSqliteFileSet(path.join(backupDir, row.name)); require('./lib/config-backup').removeConfigSnapshot(backupDir, row.name);
  }
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const row of preSeal) if (row.mtimeMs <= cutoffMs) removeSqliteFileSet(path.join(backupDir, row.name));
}

// Ensure a daily backup exists for today. Idempotent — skips if today's daily backup
// is already present. This is registered as a SCHEDULER job (see agent.js), NOT coupled
// to process boot or a hand-rolled hourly poll: the scheduler owns "run once a day +
// replay if a day was missed during downtime" (persistJobState), and runs it well after
// startup so the backup never blocks port bind / MCP readiness. Returns
// { created: boolean, backupName?, backupPath?, timestamp? }.
//
// The sweep runs FIRST, before the today-check — this is the one place that owns a
// resolved backup dir on the backup path, so a stranded temp is reclaimed on the next hourly tick
// even when today's backup already exists and nothing would otherwise be written. Returns 0 (and
// does nothing) when the dir is missing.
async function ensureDailyBackup({ signal = null } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const backupDir = _backupDirForCurrentDb();
  sweepStaleBackupTemps(backupDir);
  if (fs.existsSync(backupDir)) {
    const files = fs.readdirSync(backupDir);
    const todayPrefix = `memda-brain-${today}`;
    if (files.some(f => f.startsWith(todayPrefix) && f.endsWith('-daily.db'))) {
      return { created: false };
    }
  }
  const result = await createBackup('daily', { signal });
  return { created: true, ...result };
}

// -- People CRUD --

function insertPerson({ name, relationship, aliases, identities, trust_level, notes }) {
  if (!name) throw new Error('Person requires name');
  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO people (id, name, relationship, aliases, identities, trust_level, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, relationship || null, aliases || null, identities || null, trust_level ?? 0.5, notes || null);
  return { id };
}

function getPerson(id) {
  return getDb().prepare('SELECT * FROM people WHERE id = ?').get(id) || null;
}

function listPeople({ relationship, limit } = {}) {
  const conditions = [];
  const params = [];
  if (relationship) {
    conditions.push('relationship = ?');
    params.push(relationship);
  }
  let sql = 'SELECT * FROM people';
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY name';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  return getDb().prepare(sql).all(...params);
}

const PERSON_ALLOWED_FIELDS = ['trust_level', 'trust_reason', 'relationship', 'notes', 'aliases', 'identities', 'interaction_freq', 'last_interaction'];

function updatePerson(id, updates) {
  if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
  const keys = Object.keys(updates);
  if (keys.length === 0) throw new Error('No updates provided');
  const invalid = keys.filter(k => !PERSON_ALLOWED_FIELDS.includes(k));
  if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);

  const sets = keys.map(k => `${k} = ?`);
  const params = keys.map(k => updates[k]);
  params.push(id);
  const result = getDb().prepare(`UPDATE people SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (result.changes === 0) throw new Error(`Person not found: ${id}`);
}

// -- Entity CRUD --

function insertEntity({ canonical_name, entity_type, aliases, properties }) {
  if (!canonical_name) throw new Error('Entity requires canonical_name');
  if (!entity_type) throw new Error('Entity requires entity_type');
  // The id is derived from (lower(canonical_name), entity_type) — the same
  // entity extracted on two machines is the same row, and two spellings that differ only in
  // case are the same entity by construction. INSERT OR IGNORE makes the second insert a
  // no-op instead of a primary-key violation; the caller still gets the id of the live row.
  const id = deterministicEntityId(canonical_name, entity_type);
  const result = getDb().prepare(`
    INSERT OR IGNORE INTO entities (id, canonical_name, entity_type, aliases, properties)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, canonical_name, entity_type, aliases || null, properties || null);
  if (result.changes === 0) {
    // The row is already there (this id, or a legacy row that normalized to it). Returning
    // silently keeps the write log honest: nothing was inserted.
    const existing = getEntity(id) || findEntity(canonical_name);
    return { id: existing ? existing.id : id };
  }
  logWrite('insert', 'entities', { id, subject: canonical_name, category: entity_type });
  return { id };
}

function getEntity(id) {
  return getDb().prepare('SELECT * FROM entities WHERE id = ?').get(id) || null;
}

function findEntity(name) {
  if (!name) return null;
  const lower = name.toLowerCase().trim();
  return getDb().prepare('SELECT * FROM entities WHERE LOWER(canonical_name) = ?').get(lower) || null;
}

function findEntityFuzzy(name, maxDistance = 2) {
  if (!name) return null;
  const lower = name.toLowerCase().trim();
  const exact = findEntity(name);
  if (exact) return exact;
  // Check aliases (exact match). Only the alias column is needed for the scan; pull the
  // full row lazily once we've found the match.
  const aliasRows = getDb().prepare('SELECT id, aliases FROM entities WHERE aliases IS NOT NULL').all();
  for (const e of aliasRows) {
    try {
      const aliases = JSON.parse(e.aliases);
      if (Array.isArray(aliases) && aliases.some(a => a.toLowerCase().trim() === lower)) {
        return getDb().prepare('SELECT * FROM entities WHERE id = ?').get(e.id);
      }
    } catch { /* expected: legacy entity rows whose aliases column is not JSON — that row cannot match by alias and the scan continues */ }
  }
  // LIKE prefix match
  const likeMatch = getDb().prepare('SELECT * FROM entities WHERE LOWER(canonical_name) LIKE ? LIMIT 1').get(`%${lower}%`);
  if (likeMatch) return likeMatch;
  // Levenshtein fuzzy match (catches typos like "Jhon" → "John"). Select only id +
  // canonical_name (not SELECT *), and skip any name whose length differs by more than
  // maxDistance — it can't possibly be within edit distance, so we avoid the O(n*m) DP
  // for the vast majority of rows.
  if (lower.length >= 3) {
    const candidates = getDb().prepare('SELECT id, canonical_name FROM entities').all();
    let bestId = null, bestDist = maxDistance + 1;
    for (const e of candidates) {
      const cn = (e.canonical_name || '').toLowerCase().trim();
      if (Math.abs(cn.length - lower.length) > maxDistance) continue;
      const dist = _editDistance(lower, cn);
      if (dist > 0 && dist <= maxDistance && dist < bestDist) {
        bestId = e.id;
        bestDist = dist;
      }
    }
    if (bestId) return getDb().prepare('SELECT * FROM entities WHERE id = ?').get(bestId);
  }
  return null;
}

// Levenshtein distance (duplicated from contradiction.js to avoid circular dependency)
function _editDistance(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
    }
  }
  return matrix[a.length][b.length];
}

function mergeEntities(keepId, removeId) {
  const db = getDb();
  return runImmediateTransaction(db, (targetKeepId, targetRemoveId) => {
    const keep = db.prepare('SELECT * FROM entities WHERE id = ?').get(targetKeepId);
    const remove = db.prepare('SELECT * FROM entities WHERE id = ?').get(targetRemoveId);
    if (!keep || !remove) throw new Error('Both entities must exist');
    let keepAliases = [], removeAliases = [];
    try { keepAliases = JSON.parse(keep.aliases || '[]'); } catch { /* expected: legacy non-JSON aliases on the kept entity; the merge starts from an empty list and still gains remove.canonical_name */ }
    try { removeAliases = JSON.parse(remove.aliases || '[]'); } catch { /* expected: legacy non-JSON aliases on the removed entity; only its canonical_name is carried over */ }
    const mergedAliases = [...new Set([...keepAliases, ...removeAliases, remove.canonical_name])];
    db.prepare("UPDATE entities SET aliases = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(mergedAliases), targetKeepId);
    db.prepare('UPDATE knowledge SET subject_entity_id = ? WHERE subject_entity_id = ?').run(targetKeepId, targetRemoveId);
    db.prepare('UPDATE knowledge SET object_entity_id = ? WHERE object_entity_id = ?').run(targetKeepId, targetRemoveId);
    db.prepare('DELETE FROM entities WHERE id = ?').run(targetRemoveId);
    return { merged: true, kept: targetKeepId, removed: targetRemoveId, aliases: mergedAliases };
  }, keepId, removeId);
}

function listEntities({ entity_type, limit } = {}) {
  const conditions = [];
  const params = [];
  if (entity_type) { conditions.push('entity_type = ?'); params.push(entity_type); }
  let sql = 'SELECT * FROM entities';
  if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY canonical_name';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return getDb().prepare(sql).all(...params);
}

function getEntityGraph(entityId, depth = 2) {
  const db = getDb();
  const nodes = new Map();
  const edges = [];
  const visited = new Set();
  const queue = [{ id: entityId, d: 0 }];
  while (queue.length > 0) {
    const { id, d } = queue.shift();
    if (visited.has(id) || d > depth) continue;
    visited.add(id);
    const entity = getEntity(id);
    if (!entity) continue;
    nodes.set(id, entity);
    const asSubject = db.prepare("SELECT * FROM knowledge WHERE subject_entity_id = ? AND status = 'active'").all(id);
    const asObject = db.prepare("SELECT * FROM knowledge WHERE object_entity_id = ? AND status = 'active'").all(id);
    for (const k of asSubject) {
      edges.push({ from: id, to: k.object_entity_id, predicate: k.predicate, knowledge_id: k.id });
      if (k.object_entity_id && !visited.has(k.object_entity_id) && d + 1 <= depth) queue.push({ id: k.object_entity_id, d: d + 1 });
    }
    for (const k of asObject) {
      edges.push({ from: k.subject_entity_id, to: id, predicate: k.predicate, knowledge_id: k.id });
      if (k.subject_entity_id && !visited.has(k.subject_entity_id) && d + 1 <= depth) queue.push({ id: k.subject_entity_id, d: d + 1 });
    }
  }
  return { nodes: Array.from(nodes.values()), edges: edges.filter(e => e.from && e.to) };
}

// -- Memory Index --

function insertMemoryIndex({ memory_id, summary, key_entities, key_topics, domain, topic, timestamp }) {
  if (!memory_id) throw new Error('Memory index requires memory_id');
  if (!summary) throw new Error('Memory index requires summary');
  const db = getDb();
  // Upsert: remove existing index for this memory, then insert
  db.prepare('DELETE FROM memory_index WHERE memory_id = ?').run(memory_id);
  const id = uuidv4();
  db.prepare(`
    INSERT INTO memory_index (id, memory_id, summary, key_entities, key_topics, domain, topic, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, memory_id, summary, key_entities || null, key_topics || null, domain || null, topic || null, timestamp);
  return { id };
}

function searchMemoryIndex({ query, domain, topic, limit } = {}) {
  if (!query || !query.trim()) return [];
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const conditions = [];
  const params = [];
  const textConditions = terms.map(() => "(summary LIKE ? ESCAPE '\\' OR key_topics LIKE ? ESCAPE '\\')");
  conditions.push('(' + textConditions.join(' AND ') + ')');
  for (const t of terms) {
    const escaped = '%' + t.replace(/[%_\\]/g, '\\$&') + '%';
    params.push(escaped, escaped);
  }
  if (domain) { conditions.push('domain = ?'); params.push(domain); }
  if (topic) { conditions.push('topic = ?'); params.push(topic); }
  const lim = Math.min(Math.max(limit || 50, 1), 200);
  params.push(lim);
  return getDb().prepare(`SELECT * FROM memory_index WHERE ${conditions.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`).all(...params);
}

function getMemoryIndex(memoryId) {
  return getDb().prepare('SELECT * FROM memory_index WHERE memory_id = ?').get(memoryId) || null;
}

// -- Pending Questions --

function insertQuestion({ question_type, question, context, options, priority }) {
  if (!question_type) throw new Error('Question requires question_type');
  if (!question) throw new Error('Question requires question');
  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO pending_questions (id, question_type, question, context, options, priority)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, question_type, question, context || null, options || null, priority || 'normal');
  return { id };
}

function listQuestions({ status, question_type, limit } = {}) {
  const conditions = [];
  const params = [];
  if (status) {
    conditions.push('status = ?');
    params.push(status);
  }
  if (question_type) {
    conditions.push('question_type = ?');
    params.push(question_type);
  }
  let sql = 'SELECT * FROM pending_questions';
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY created_at DESC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  return getDb().prepare(sql).all(...params);
}

// COUNT variant of listQuestions — avoids materializing every pending row just to count.
function countQuestions({ status, question_type } = {}) {
  const conditions = [];
  const params = [];
  if (status) { conditions.push('status = ?'); params.push(status); }
  if (question_type) { conditions.push('question_type = ?'); params.push(question_type); }
  let sql = 'SELECT count(*) AS c FROM pending_questions';
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  return getDb().prepare(sql).get(...params).c;
}

function answerQuestion(id, { answer, resolution_type, resolution_evidence }) {
  if (!answer) throw new Error('Answer is required');
  if (!resolution_type) throw new Error('Resolution type is required');

  const statusMap = {
    answered: 'answered',
    inferred: 'inferred',
    dismissed: 'dismissed',
    expired: 'expired',
  };
  const newStatus = statusMap[resolution_type];
  if (!newStatus) throw new Error(`Invalid resolution_type: ${resolution_type}. Must be one of: ${Object.keys(statusMap).join(', ')}`);

  const now = new Date().toISOString();
  const result = getDb().prepare(`
    UPDATE pending_questions SET answer = ?, resolution_type = ?, resolution_evidence = ?, status = ?, answered_at = ?
    WHERE id = ?
  `).run(answer, resolution_type, resolution_evidence || null, newStatus, now, id);
  if (result.changes === 0) throw new Error(`Question not found: ${id}`);
}

// -- Knowledge updates --

function supersedeKnowledge(oldId, newId) {
  const primaryStart = _shadowPrimaryStart();
  const now = new Date().toISOString();
  const result = getDb().prepare(
    "UPDATE knowledge SET superseded_by = ?, status = 'superseded', valid_to = ? WHERE id = ?"
  ).run(newId, now, oldId);
  if (result.changes === 0) throw new Error(`Knowledge not found: ${oldId}`);
  _kvShadow.recordWrite('supersedeKnowledge', [oldId, newId, now], { primaryStart });
  logWrite('supersede', 'knowledge', { id: oldId, subject: `superseded_by:${newId}` });
  _emitBrainEvent('knowledge:supersede', { oldId, newId });
}

// Sliced, cursor-based backfill — impl in lib/temporal-backfill.js
// (extracted for the file-size ratchet); was an unbounded write-lock-holding loop.
async function backfillTemporalValidity(options = {}) {
  return require('./lib/temporal-backfill').backfillTemporalValidity(getDb(), options);
}

function updateKnowledgeEntityLinks(knowledgeId, subjectEntityId, objectEntityId) {
  const primaryStart = _shadowPrimaryStart();
  getDb().prepare(
    'UPDATE knowledge SET subject_entity_id = ?, object_entity_id = ? WHERE id = ?'
  ).run(subjectEntityId || null, objectEntityId || null, knowledgeId);
  _kvShadow.recordWrite('updateKnowledgeEntityLinks', [knowledgeId, subjectEntityId, objectEntityId], { primaryStart });
  logWrite('update_links', 'knowledge', { id: knowledgeId });
}

const VALID_KNOWLEDGE_STATUSES = ['active', 'superseded', 'disputed', 'retracted'];

function updateKnowledgeStatus(id, status) {
  if (!VALID_KNOWLEDGE_STATUSES.includes(status)) {
    throw new Error(`Invalid knowledge status: ${status}. Must be one of: ${VALID_KNOWLEDGE_STATUSES.join(', ')}`);
  }
  const primaryStart = _shadowPrimaryStart();
  const result = getDb().prepare("UPDATE knowledge SET status = ?, valid_to = CASE WHEN ? = 'active' THEN NULL ELSE valid_to END WHERE id = ?").run(status, status, id);
  if (result.changes === 0) throw new Error(`Knowledge not found: ${id}`);
  _kvShadow.recordWrite('updateKnowledgeStatus', [id, status], { primaryStart });
  logWrite('update_status', 'knowledge', { id, subject: `status:${status}` });
}

function confirmKnowledge(id) {
  const primaryStart = _shadowPrimaryStart();
  const now = new Date().toISOString();
  const result = getDb().prepare(`
    UPDATE knowledge
    SET status = 'active',
        last_confirmed = ?,
        valid_to = NULL,
        times_confirmed = COALESCE(times_confirmed, 0) + 1
    WHERE id = ?
  `).run(now, id);
  if (result.changes === 0) throw new Error(`Knowledge not found: ${id}`);
  _kvShadow.recordWrite('confirmKnowledge', [id, now], { primaryStart });
  logWrite('confirm', 'knowledge', { id });
  _emitBrainEvent('knowledge:confirm', { id });
}

// -- Stats --

// GetBrainStats runs 5 COUNT(*) scans (memories/knowledge/people/
// patterns/pending_questions) and is called on every dashboard/status poll.
// TTL-cache it like chat.js's _searchTotals. MEMDA_BRAIN_STATS_CACHE_MS
// (default 5000ms; 0 ⇒ uncached, matching the previous always-fresh
// behaviour) — read at call time so tests/callers can flip it live.
let _brainStatsCache = { at: 0, stats: null };
const _brainStatsCacheMetrics = { hits: 0, misses: 0, evictions: 0 };

function _brainStatsCacheMs() {
  const n = Number(process.env.MEMDA_BRAIN_STATS_CACHE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
}

function getBrainStats() {
  const ttlMs = _brainStatsCacheMs();
  if (ttlMs > 0 && _brainStatsCache.stats && (Date.now() - _brainStatsCache.at) < ttlMs) {
    _brainStatsCacheMetrics.hits++;
    return _brainStatsCache.stats;
  }
  _brainStatsCacheMetrics.misses++;
  const d = getDb();
  const memory_count = d.prepare('SELECT count(*) as cnt FROM memories').get().cnt;
  const knowledge_count = d.prepare('SELECT count(*) as cnt FROM knowledge').get().cnt;
  const people_count = d.prepare('SELECT count(*) as cnt FROM people').get().cnt;
  const pattern_count = d.prepare('SELECT count(*) as cnt FROM patterns').get().cnt;
  const pending_question_count = d.prepare("SELECT count(*) as cnt FROM pending_questions WHERE status = 'pending'").get().cnt;
  const stats = { memory_count, knowledge_count, people_count, pattern_count, pending_question_count };
  if (ttlMs > 0) _brainStatsCache = { at: Date.now(), stats };
  return stats;
}

srv.$step(() => { require('./lib/memory-inventory').registerCache('brain.stats', {
  owner: 'brain',
  maxBytes: 64 * 1024,
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: _brainStatsCache.stats ? 1 : 0,
    currentBytes: require('./lib/memory-inventory').estimateBytes(_brainStatsCache),
    ..._brainStatsCacheMetrics,
  }),
  clear: () => { _brainStatsCache = { at: 0, stats: null }; },
}); });

// -- Daily Summaries --

function insertDailySummary(date, summary, stats) {
  if (!date) throw new Error('Daily summary requires date');
  if (!summary) throw new Error('Daily summary requires summary');
  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO daily_summaries (id, date, summary, stats)
    VALUES (?, ?, ?, ?)
  `).run(id, date, summary, stats ? JSON.stringify(stats) : null);
  return { id };
}

function getDailySummary(date) {
  return getDb().prepare('SELECT * FROM daily_summaries WHERE date = ?').get(date) || null;
}

function listDailySummaries(limit) {
  let sql = 'SELECT * FROM daily_summaries ORDER BY date DESC';
  if (limit) {
    sql += ' LIMIT ?';
    return getDb().prepare(sql).all(limit);
  }
  return getDb().prepare(sql).all();
}

// -- Persona CRUD --

function insertPersona({ person_id, persona_type, sharing_rules, tone, boundaries, examples }) {
  if (!person_id) throw new Error('Persona requires person_id');
  const id = uuidv4();
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO personas (id, person_id, persona_type, sharing_rules, tone, boundaries, examples, last_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, person_id, persona_type || null,
    typeof sharing_rules === 'string' ? sharing_rules : JSON.stringify(sharing_rules || {}),
    tone || 'professional',
    typeof boundaries === 'string' ? boundaries : JSON.stringify(boundaries || {}),
    typeof examples === 'string' ? examples : JSON.stringify(examples || []),
    now
  );
  return { id };
}

function getPersonaForPerson(personId) {
  return getDb().prepare('SELECT * FROM personas WHERE person_id = ?').get(personId) || null;
}

function listPersonas() {
  return getDb().prepare(`
    SELECT personas.*, people.name AS person_name, people.relationship AS person_relationship
    FROM personas
    LEFT JOIN people ON personas.person_id = people.id
    ORDER BY people.name
  `).all();
}

const PERSONA_ALLOWED_FIELDS = ['persona_type', 'sharing_rules', 'tone', 'boundaries', 'examples'];

function updatePersona(id, updates) {
  if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
  const keys = Object.keys(updates);
  if (keys.length === 0) throw new Error('No updates provided');
  const invalid = keys.filter(k => !PERSONA_ALLOWED_FIELDS.includes(k));
  if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);

  // Stringify objects
  const processed = {};
  for (const k of keys) {
    const v = updates[k];
    processed[k] = (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
  }

  const sets = keys.map(k => `${k} = ?`);
  sets.push('last_updated = ?');
  const params = keys.map(k => processed[k]);
  params.push(new Date().toISOString());
  params.push(id);
  const result = getDb().prepare(`UPDATE personas SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (result.changes === 0) throw new Error(`Persona not found: ${id}`);
}

// -- Agent Exchanges query --

function listExchanges({ limit, view } = {}) {
  if (view === 'meta') {
    const boundedLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const rows = getDb().prepare(`
      SELECT id, direction, remote_agent_id, person_id, persona_id, topic,
        substr(message_in, 1, 2048) AS message_in,
        substr(message_out, 1, 2048) AS message_out,
        shared_knowledge, withheld, confidence, created_at,
        CASE WHEN length(COALESCE(message_in, '')) > 2048
          OR length(COALESCE(message_out, '')) > 2048 THEN 1 ELSE 0 END AS truncated
      FROM agent_exchanges
      ORDER BY created_at DESC
      LIMIT ?
    `).all(boundedLimit + 1);
    const pageTruncated = rows.length > boundedLimit;
    const data = pageTruncated ? rows.slice(0, boundedLimit) : rows;
    if (pageTruncated && data[0]) {
      data[0] = { ...data[0], truncated: true, collection_truncated: true };
    }
    return data;
  }
  let sql = 'SELECT * FROM agent_exchanges ORDER BY created_at DESC';
  if (limit) {
    sql += ' LIMIT ?';
    return getDb().prepare(sql).all(limit);
  }
  return getDb().prepare(sql).all();
}

// -- Runtime Event Ledger --

const RUNTIME_EVENT_TEXT_LIMIT = 240;

function _safeRuntimeText(value, limit = RUNTIME_EVENT_TEXT_LIMIT) {
  if (value == null) return null;
  return String(value)
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, limit);
}

function _safeRuntimeDuration(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : null;
}

function appendRuntimeEvent(event = {}, dbHandle = null) {
  const d = dbHandle || getDb();
  const id = event.id || uuidv4();
  const eventType = _safeRuntimeText(event.event_type || event.type || 'event', 80) || 'event';
  const source = _safeRuntimeText(event.source || 'memda', 80) || 'memda';
  const occurredAt = event.occurred_at || new Date().toISOString();
  const status = _safeRuntimeText(event.status || event.state, 80);
  const durationMs = _safeRuntimeDuration(event.duration_ms ?? event.durationMs ?? event.elapsedMs);
  d.prepare(`
    INSERT INTO runtime_events (
      id, source, event_type, session_id, channel, turn_id,
      status, duration_ms, occurred_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source=excluded.source,event_type=excluded.event_type,
      session_id=excluded.session_id,channel=excluded.channel,
      turn_id=excluded.turn_id,status=excluded.status,
      duration_ms=excluded.duration_ms
    WHERE runtime_events.source IS NOT excluded.source
       OR runtime_events.event_type IS NOT excluded.event_type
       OR runtime_events.session_id IS NOT excluded.session_id
       OR runtime_events.channel IS NOT excluded.channel
       OR runtime_events.turn_id IS NOT excluded.turn_id
       OR runtime_events.status IS NOT excluded.status
       OR runtime_events.duration_ms IS NOT excluded.duration_ms
  `).run(
    id,
    source,
    eventType,
    _safeRuntimeText(event.session_id || event.sessionId, 120),
    _safeRuntimeText(event.channel, 80),
    _safeRuntimeText(event.turn_id || event.turnId, 120),
    status,
    durationMs,
    occurredAt
  );
  return { id };
}

function listRuntimeEvents({ session_id, channel, event_type, tool_name, limit } = {}) {
  const params = [];
  const conditions = [];
  if (session_id) { conditions.push('session_id = ?'); params.push(session_id); }
  if (channel) { conditions.push('channel = ?'); params.push(channel); }
  if (event_type) { conditions.push('event_type = ?'); params.push(event_type); }
  if (tool_name) return [];
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  params.push(lim);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return getDb().prepare(`
    SELECT * FROM runtime_events
    ${where}
    ORDER BY occurred_at DESC, created_at DESC
    LIMIT ?
  `).all(...params);
}

// ── Chat Messages ──

// The per-assistant-message source list. Normalised HERE, at the one place
// the column is written, so every caller (chat/phases/finalize-run.js today) gets
// the same contract: entries are `{type, id, label, via?}`, de-duplicated on
// `type|id|via`, capped at 20, and serialised to JSON — or NULL when the
// turn injected nothing (never `'[]'`, so a reader can tell "none" from "unset").
const CONTEXT_SOURCES_MAX = 20;
function normalizeContextSources(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const type = raw.type == null ? '' : String(raw.type);
    const id = raw.id == null ? '' : String(raw.id);
    if (!type || !id) continue;
    const via = raw.via == null ? '' : String(raw.via);
    const key = `${type}|${id}|${via}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      type,
      id,
      label: raw.label == null ? '' : String(raw.label),
      ...(via ? { via } : {}),
    });
    if (out.length >= CONTEXT_SOURCES_MAX) break;
  }
  return out.length ? JSON.stringify(out) : null;
}

const STOP_REASONS = new Set(['tool_budget', 'turn_budget', 'timeout']);
function normalizeStopReason(value) {
  if (value == null) return null;
  const text = String(value);
  return STOP_REASONS.has(text) ? text : null;
}

function insertChatMessage({ role, content, channel, session_id, id, parent_uuid, attachments, model_id, model_provider, context_sources, stop_reason }) {
  const messageId = id || uuidv4();
  const normalizedRole = String(role || '').trim().toLowerCase();
  const normalizedContent = String(content || '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
  if (!['user', 'assistant'].includes(normalizedRole) || !normalizedContent) {
    return { id: messageId, skipped: true, reason: 'non-durable-chat-message' };
  }
  void attachments;
  // parent_uuid threads the durable branch tree (the same model the session view uses):
  // each message points at the message it follows. When the caller doesn't specify one,
  // default to the session's current newest message (linear append). An explicit value
  // (incl. null for a root, or a prior message's id for an edit-resend sibling) wins.
  // A client-minted id is idempotent. The conflict predicate is deliberate:
  // exact replay must not dirty the row, indexes, or WAL.
  // model_id / model_provider record which model produced an assistant turn so the
  // conversation log / token badge can attribute it.
  // context_sources / stop_reason are the record of what the turn injected and
  // why it stopped; both are assistant-only in practice but the columns are generic.
  const contextSourcesJson = normalizeContextSources(context_sources);
  const normalizedStopReason = normalizeStopReason(stop_reason);
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const existing = d.prepare('SELECT session_seq,parent_uuid FROM chat_messages WHERE id = ?').get(messageId);
    const parentUuid = parent_uuid !== undefined
      ? (parent_uuid || null)
      : (existing ? existing.parent_uuid : _latestChatMessageId(d, session_id));
    const seq = existing?.session_seq || (session_id
      ? d.prepare('SELECT COALESCE(MAX(session_seq), 0) + 1 AS seq FROM chat_messages WHERE session_id = ?').get(session_id).seq
      : null);
    const written = d.prepare(`
      INSERT INTO chat_messages (
        id, role, content, channel, session_id, parent_uuid,
        model_id, model_provider, session_seq, context_sources_json, stop_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        role=excluded.role,
        content=excluded.content,
        channel=excluded.channel,
        session_id=excluded.session_id,
        parent_uuid=excluded.parent_uuid,
        model_id=excluded.model_id,
        model_provider=excluded.model_provider,
        session_seq=excluded.session_seq,
        context_sources_json=excluded.context_sources_json,
        stop_reason=excluded.stop_reason
      WHERE chat_messages.role IS NOT excluded.role
         OR chat_messages.content IS NOT excluded.content
         OR chat_messages.channel IS NOT excluded.channel
         OR chat_messages.session_id IS NOT excluded.session_id
         OR chat_messages.parent_uuid IS NOT excluded.parent_uuid
         OR chat_messages.model_id IS NOT excluded.model_id
         OR chat_messages.model_provider IS NOT excluded.model_provider
         OR chat_messages.session_seq IS NOT excluded.session_seq
         OR chat_messages.context_sources_json IS NOT excluded.context_sources_json
         OR chat_messages.stop_reason IS NOT excluded.stop_reason
    `).run(
      messageId, normalizedRole, normalizedContent, channel || 'ctm', session_id || null, parentUuid,
      model_id || null, model_provider || null, seq, contextSourcesJson, normalizedStopReason,
    );
    // The thread is created the moment its first message lands. Only on a real
    // write — an exact id replay must not move a thread's updated_at_ms, exactly the
    // reason the conflict predicate above exists. The store is the only writer of
    // `chat_threads`.
    if (written.changes > 0 && session_id) {
      ensureChatThread(d, { id: session_id, title: normalizedRole === 'user' ? normalizedContent : null });
    }
    return { id: messageId, parent_uuid: parentUuid, session_seq: seq };
  });
}

// Chain each session's messages by their parent_uuid in the SAME order the chat displays
// them — listChatMessages renders by (created_at ASC, id ASC), so the tree MUST chain in
// that order too, or the edges contradict the visual order and buildMessageTree's bridge
// invents a spurious fork (when rowid order ≠ created_at
// order for same-second rows). Each row points at its display-predecessor; the first
// displayed row of a session stays NULL = a root.
//
// Default (overwrite:false) only fills NULLs — the one-time forward backfill for upgraders
// whose rows have no parent yet; idempotent and safe to re-run. overwrite:true re-derives
// EVERY row's parent — a corrective pass for a DB that was backfilled in the wrong order
// before this fix. Overwrite is only safe at the tree rollout boundary, where the chat is
// still purely linear (no genuine edit-resend siblings exist yet); migrations run once, so
// branches created AFTER the rollout are never touched. Pass the migrating db handle, or
// omit to use the live db.
function backfillChatMessageParents(db, { overwrite = false } = {}) {
  const d = db || getDb();
  // overwrite: re-derive EVERY row (the display-first row of each session is reset to NULL =
  // root). Default: only fill rows that are still NULL and have a display-predecessor (the
  // first row legitimately stays NULL, so it is left untouched).
  const where = overwrite
    ? ''
    : 'WHERE parent_uuid IS NULL AND (SELECT prev_id FROM ordered o WHERE o.id = chat_messages.id) IS NOT NULL';
  d.exec(`
    WITH ordered AS (
      SELECT id, LAG(id) OVER (PARTITION BY session_id ORDER BY created_at ASC, id ASC) AS prev_id
      FROM chat_messages
    )
    UPDATE chat_messages
    SET parent_uuid = (SELECT prev_id FROM ordered o WHERE o.id = chat_messages.id)
    ${where};
  `);
}

// The newest message id for a session (its current head), used as the default parent
// for a linearly-appended message. Orders by the implicit rowid (true insertion order):
// a new send always has the max rowid AND the max created_at, so this returns the row the
// user sees last — and unlike (created_at, id) it is immune to the same-second tiebreak
// where a user's 'umsg-…' id sorts above the assistant's hex uuid (which would wrongly
// make the user the head and fork the next turn). The one-time historical backfill, by
// contrast, must follow the DISPLAY order — see backfillChatMessageParents.
// Returns null when the session has no messages yet.
function _latestChatMessageId(db, session_id) {
  if (!session_id) return null;
  const row = db.prepare(
    'SELECT id FROM chat_messages WHERE session_id = ? ORDER BY session_seq DESC, rowid DESC LIMIT 1'
  ).get(session_id);
  return row ? row.id : null;
}

function _jsonString(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value == null ? {} : value); } catch (_) { return '{}'; }
}

function _jsonValue(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function _nextChatPartOrdinal({ message_id, session_id }) {
  const db = getDb();
  if (message_id) {
    const row = db.prepare(
      'SELECT COALESCE(MAX(ordinal) + 1, 0) AS next FROM chat_message_parts WHERE message_id = ?'
    ).get(message_id);
    return row?.next || 0;
  }
  if (session_id) {
    const row = db.prepare(
      'SELECT COALESCE(MAX(ordinal) + 1, 0) AS next FROM chat_message_parts WHERE session_id = ? AND message_id IS NULL'
    ).get(session_id);
    return row?.next || 0;
  }
  return 0;
}

function _hydrateChatPart(row) {
  if (!row) return null;
  return {
    ...row,
    data: {},
  };
}

function insertChatMessagePart({
  id,
  session_id,
  message_id,
  parent_message_id,
  turn_id,
  part_type,
  ordinal,
  summary,
  content,
}) {
  const partType = String(part_type || '').trim();
  if (!partType) throw new Error('Chat message part requires part_type');
  const partId = id || uuidv4();
  const normalizedContent = String(content || summary || '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
  if (!DURABLE_CHAT_PART_TYPES.includes(partType) || !normalizedContent) {
    return { id: partId, skipped: true, reason: 'non-durable-chat-part' };
  }
  const ord = Number.isInteger(ordinal)
    ? ordinal
    : _nextChatPartOrdinal({ message_id, session_id });
  getDb().prepare(`
    INSERT INTO chat_message_parts (
      id, session_id, message_id, parent_message_id, turn_id, role, part_type,
      ordinal, content, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      session_id=excluded.session_id,message_id=excluded.message_id,
      parent_message_id=excluded.parent_message_id,turn_id=excluded.turn_id,
      role=excluded.role,part_type=excluded.part_type,
      ordinal=excluded.ordinal,content=excluded.content
    WHERE chat_message_parts.session_id IS NOT excluded.session_id
       OR chat_message_parts.message_id IS NOT excluded.message_id
       OR chat_message_parts.parent_message_id IS NOT excluded.parent_message_id
       OR chat_message_parts.turn_id IS NOT excluded.turn_id
       OR chat_message_parts.role IS NOT excluded.role
       OR chat_message_parts.part_type IS NOT excluded.part_type
       OR chat_message_parts.ordinal IS NOT excluded.ordinal
       OR chat_message_parts.content IS NOT excluded.content
  `).run(
    partId,
    session_id || null,
    message_id || null,
    parent_message_id || null,
    turn_id || null,
    'assistant',
    partType,
    ord,
    normalizedContent,
  );
  return { id: partId, ordinal: ord };
}
// @a4-epilogue-begin
srv.$provide({
  get completeRuntimeWorkItem() { return completeRuntimeWorkItem; },
  get failRuntimeWorkItem() { return failRuntimeWorkItem; },
  get summarizeRuntimeWorkItems() { return summarizeRuntimeWorkItems; },
  get _backupDirForCurrentDb() { return _backupDirForCurrentDb; },
  get createConsistentSnapshot() { return createConsistentSnapshot; },
  get createBackup() { return createBackup; }, get listBackups() { return listBackups; },
  get deleteBackup() { return deleteBackup; },
  get listPromptPurgeBackupVersions() { return listPromptPurgeBackupVersions; },
  get deletePromptPurgeBackupVersion() { return deletePromptPurgeBackupVersion; },
  get createPromptPurgeBackupBaseline() { return createPromptPurgeBackupBaseline; },
  get restoreAndVerifyPromptPurgeBackupAbsent() { return restoreAndVerifyPromptPurgeBackupAbsent; },
  get cleanOldBackups() { return cleanOldBackups; }, get ensureDailyBackup() { return ensureDailyBackup; },
  get insertPerson() { return insertPerson; }, get getPerson() { return getPerson; },
  get listPeople() { return listPeople; }, get updatePerson() { return updatePerson; },
  get insertEntity() { return insertEntity; }, get getEntity() { return getEntity; },
  get findEntity() { return findEntity; }, get findEntityFuzzy() { return findEntityFuzzy; },
  get _editDistance() { return _editDistance; }, get mergeEntities() { return mergeEntities; },
  get listEntities() { return listEntities; }, get getEntityGraph() { return getEntityGraph; },
  get insertMemoryIndex() { return insertMemoryIndex; }, get searchMemoryIndex() { return searchMemoryIndex; },
  get getMemoryIndex() { return getMemoryIndex; }, get insertQuestion() { return insertQuestion; },
  get listQuestions() { return listQuestions; }, get countQuestions() { return countQuestions; },
  get answerQuestion() { return answerQuestion; }, get supersedeKnowledge() { return supersedeKnowledge; },
  get backfillTemporalValidity() { return backfillTemporalValidity; },
  get updateKnowledgeEntityLinks() { return updateKnowledgeEntityLinks; },
  get updateKnowledgeStatus() { return updateKnowledgeStatus; },
  get confirmKnowledge() { return confirmKnowledge; }, get getBrainStats() { return getBrainStats; },
  get insertDailySummary() { return insertDailySummary; }, get getDailySummary() { return getDailySummary; },
  get listDailySummaries() { return listDailySummaries; }, get insertPersona() { return insertPersona; },
  get getPersonaForPerson() { return getPersonaForPerson; }, get listPersonas() { return listPersonas; },
  get updatePersona() { return updatePersona; }, get listExchanges() { return listExchanges; },
  get appendRuntimeEvent() { return appendRuntimeEvent; },
  get listRuntimeEvents() { return listRuntimeEvents; }, get insertChatMessage() { return insertChatMessage; },
  get backfillChatMessageParents() { return backfillChatMessageParents; },
  get _jsonString() { return _jsonString; }, get _jsonValue() { return _jsonValue; },
  get _hydrateChatPart() { return _hydrateChatPart; },
  get insertChatMessagePart() { return insertChatMessagePart; },
}, 'fffffffffffffffffffffffffffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
