const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const runMigrations2 = require('./13-run-migrations-2');
const recordSync = require('./14-record-sync');
const longReaderRegistry = require('../../lib/long-reader-registry');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
// The set-completeness verdict + retention sweep (pure) and the daily scheduler (pure, injected
// effects) live in their own modules; the names below are the thin bindings this file exports.
const backupSetCompleteness = require('../../lib/backup-set-completeness');
const { createDailyBackupScheduler, createDailyBackupDriver } = require('../../lib/daily-backup-scheduler');
const envFlags = require('../../lib/env-flags'); const impactRecord = require('../../lib/backup-impact-record');
const { getDailyBackupLedger } = require('../../lib/daily-backup-ledger');
const backupCopy = require('../../lib/backup-copy');
const {
  parseArtifactName: _parseBackupArtifactName, groupBySet: _groupBackupArtifactsBySet,
  classifyBackupSets: _classifyBackupSets, domainBackupNameFor: _domainBackupNameFor,
  domainBackupNameCandidates: _domainBackupNameCandidates,
} = backupSetCompleteness;

function reorderFolders(orderedIds) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  const stmt = d.prepare('UPDATE folders SET sort_order = ? WHERE id = ?');
  const txn = d.transaction(() => {
    for (let i = 0; i < orderedIds.length; i++) {
      stmt.run(i, orderedIds[i]);
    }
    recordSync._maybeEnqueueDomainOutbox(d, 'folders', {
      entityType: 'folder_order',
      entityId: 'folders',
      op: 'reorder',
      payload: { orderedIds: Array.isArray(orderedIds) ? orderedIds.map(String) : [] },
    });
  });
  txn();
  recordSync.flushWal();
  S._settingsShadow.recordWrite('reorderFolders', [orderedIds], { primaryStart });
}

function restorePromptVersion(promptId, versionId) {
  const version = writeLock.getDomainDb('core').prepare('SELECT * FROM prompt_versions WHERE id = ? AND prompt_id = ?').get(versionId, promptId);
  if (!version) throw new Error('Version not found');
  recordSync.updatePrompt(promptId, {
    title: version.title, content: version.content, content_html: version.content_html,
    tags: JSON.parse(version.tags || '[]'), version_message: `Restored from v${version.version}`
  });
}

// --- Folders CRUD ---
function createFolder({ name, parent_id, color }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  const txn = d.transaction(() => {
    const result = d.prepare(
      'INSERT INTO folders (name, parent_id, color) VALUES (?, ?, ?)'
    ).run(name, parent_id || null, color || '#7aa2f7');
    const newId = result.lastInsertRowid;
    recordSync._maybeEnqueueDomainOutbox(d, 'folders', {
      entityType: 'folder',
      entityId: String(newId),
      op: 'upsert',
      payload: { folder: d.prepare('SELECT * FROM folders WHERE id = ?').get(newId) || {} },
    });
    return newId;
  });
  const newId = txn();
  recordSync.flushWal();
  S._settingsShadow.recordWrite('createFolder', [{ name, parent_id, color }, newId], { primaryStart });
  return newId;
}

function updateFolder(id, { name, parent_id, color, sort_order }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  const txn = d.transaction(() => {
    const existing = d.prepare('SELECT * FROM folders WHERE id = ?').get(id);
    if (!existing) throw new Error('Folder not found');
    d.prepare('UPDATE folders SET name=?, parent_id=?, color=?, sort_order=? WHERE id=?')
      .run(name ?? existing.name, parent_id !== undefined ? parent_id : existing.parent_id,
        color ?? existing.color, sort_order ?? existing.sort_order, id);
    recordSync._maybeEnqueueDomainOutbox(d, 'folders', {
      entityType: 'folder',
      entityId: String(id),
      op: 'upsert',
      payload: { folder: d.prepare('SELECT * FROM folders WHERE id = ?').get(id) || {} },
    });
  });
  txn();
  recordSync.flushWal();
  S._settingsShadow.recordWrite('updateFolder', [id, { name, parent_id, color, sort_order }], { primaryStart });
}

function deleteFolder(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  const txn = d.transaction(() => {
    d.prepare('DELETE FROM folders WHERE id = ?').run(id);
    recordSync._maybeEnqueueDomainOutbox(d, 'folders', {
      entityType: 'folder',
      entityId: String(id),
      op: 'delete',
      payload: { folderId: String(id) },
    });
  });
  txn();
  recordSync.flushWal();
  S._settingsShadow.recordWrite('deleteFolder', [id], { primaryStart });
}

function updateSessionModel(sessionId, modelProvider, modelId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  const provider = String(modelProvider || '').trim();
  const model = String(modelId || '').trim();
  const d = writeLock.getDomainDb('core');
  try {
    d.prepare(`
      UPDATE agent_sessions
         SET model_provider = COALESCE(NULLIF(?, ''), model_provider),
             model = COALESCE(NULLIF(?, ''), model),
             updated_at = datetime('now')
       WHERE agent_session_id = ? OR ctm_session_id = ?
    `).run(provider, model, id, id);
  } catch (error) {
    syncOutbox._reportDbError('update-session-model', error, { sessionId: id });
  }
  recordSync.flushWal();
}

// footprintMB is nullable in the sweep cache (no sample yet,
// non-macOS, or a `/usr/bin/footprint` failure) -- write NULL through rather than coercing
// to 0, which would read back as "a real 0 MB session" instead of "no sample available".
function updateSessionLastFootprint(sessionId, footprintMB) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  const value = footprintMB == null ? null : Number(footprintMB);
  const d = writeLock.getDomainDb('core');
  try {
    d.prepare("UPDATE ctm_sessions SET last_footprint_mb = ?, updated_at = datetime('now') WHERE id = ?")
      .run(Number.isFinite(value) ? value : null, id);
  } catch (error) {
    syncOutbox._reportDbError('update-session-last-footprint', error, { sessionId: id });
  }
  recordSync.flushWal();
}

function updateCodingSessionModel(sessionId, modelProvider, modelId, agentSessionId = '', provenance = {}) {
  const id = String(sessionId || '').trim();
  const model = String(modelId || '').trim();
  if (!id || !model) return 0;
  const run = (d) => runMigrations2._updateCodingSessionModelOnHandle(d, id, modelProvider, model, agentSessionId, provenance);
  if (!S.isMainThread) {
    const changed = run(writeLock.getDomainDb('core'));
    if (changed) recordSync.flushWal();
    return changed;
  }
  return writeLock.enqueueOwnerWrite('updateCodingSessionModel', run)
    .then((changed) => {
      if (changed) recordSync.flushWal();
      return changed || 0;
    });
}
function checkpointWal(mode) {
  if (!S.db) return;
  const m = (mode || 'PASSIVE').toUpperCase();
  if (!S._VALID_CHECKPOINT_MODES.has(m)) return;
  try {
    return S.db.pragma(`wal_checkpoint(${m})`);
  } catch {}
}

// PRAGMA shrink_memory — releases as much of the connection's cache
// (up to cache_size) and other allocated-but-unused SQLite heap as possible
// back to the allocator, WITHOUT closing the handle or losing WAL/journal
// state. Best-effort maintenance op: no-op (not a throw) if the handle is
// closed/absent, called from _trimMemoryPressureCaches (server.js) on the
// main handle, and via the db-owner worker's 'shrink-memory' op on its own
// handle (workers/db-owner-worker.js). Read-pool workers already shrink on
// recycle (workers/read-pool-worker.js) -- this covers the two RW handles
// that never recycle.
function shrinkMemory() {
  if (!S.db) return { ok: false, reason: 'no_handle' };
  try {
    S.db.pragma('shrink_memory');
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

// Reclaim free pages and shrink the DB FILE after retiring the duplicate stores (blobs nulled,
// session_messages dropped). VACUUM is EXCLUSIVE + rewrites the whole file — minutes on a large
// DB, and it locks out all readers for the duration. So it is operator-triggered only
// (POST /api/ctm/vacuum) and runs on the db-owner worker so the main loop's CPU isn't the bottleneck;
// it still serializes DB access while it runs. Checkpoints the WAL first. Returns size before/after.
function runVacuum() {
  if (!S.db) throw new Error('Database not initialized');
  const path = S.currentDbPath;
  let before = 0; try { before = require('fs').statSync(path).size; } catch {}
  try { S.db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
  S.db.exec('VACUUM');
  try { S.db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
  let after = 0; try { after = require('fs').statSync(path).size; } catch {}
  return { ok: true, bytesBefore: before, bytesAfter: after, reclaimed: Math.max(0, before - after) };
}

function checkpointWalOrThrow(mode) {
  if (!S.db) throw new Error('Database not initialized');
  const m = (mode || 'PASSIVE').toUpperCase();
  if (!S._VALID_CHECKPOINT_MODES.has(m)) throw new Error(`Invalid WAL checkpoint mode: ${mode}`);
  const rows = S.db.pragma(`wal_checkpoint(${m})`);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const busy = Number(row?.busy ?? row?.[0] ?? 0);
  if (busy > 0) {
    const log = row?.log ?? row?.[1] ?? 'unknown';
    const checkpointed = row?.checkpointed ?? row?.[2] ?? 'unknown';
    // Name the reader snapshot pinning the WAL (lib/long-reader-registry.js); prefix unchanged.
    throw new Error(`WAL checkpoint ${m} could not complete: busy=${busy}, log=${log}, checkpointed=${checkpointed}${longReaderRegistry.busySuffix()}`);
  }
  return rows;
}

// Read exactly `len` bytes at `position`, or null on a short read. Positioned reads on a
// regular file return everything asked for; the loop costs nothing and keeps a caller from
// parsing a half-filled buffer as a header/trailer.
function _readExactSync(fd, len, position) {
  const buf = Buffer.alloc(len);
  let read = 0;
  while (read < len) {
    const n = fs.readSync(fd, buf, read, len - read, position + read);
    if (n <= 0) return null;
    read += n;
  }
  return buf;
}

// True when `gzPath` is a COMPLETE gzip of a file of `expectedBytes` uncompressed bytes.
// This is the `gunzip -t` verdict on the writer's side of the pipe: non-empty, gzip magic
// + deflate compression method + reserved FLG bits clear, and a trailer whose ISIZE
// (uncompressed size mod 2^32, RFC 1952 section 2.3.1) equals the source that was compressed. A
// write that died partway — ENOSPC, a terminated worker, a killed gzip stream — leaves a
// short file whose last four bytes are payload rather than that ISIZE, so it is rejected.
//
// A full re-inflate would additionally catch a mid-stream bit flip, but it doubles the cost
// of every multi-GB set (the daily one is ~80 GB) on the same 15-minute worker budget whose
// expiry is the bug this path exists under; the trailer check is the cheap half of the same
// verdict and covers the truncation class observed in ~/.memda/data/backups. Never throws:
// an unreadable or vanished file is simply not a verified gzip.
function _verifyGzipSync(gzPath, expectedBytes) {
  let fd = null;
  try {
    const stat = fs.lstatSync(gzPath);
    if (!stat.isFile() || stat.size < 18) return false;
    fd = fs.openSync(gzPath, 'r');
    const head = _readExactSync(fd, 4, 0);
    if (!head || head[0] !== 0x1f || head[1] !== 0x8b) return false; // gzip magic
    if (head[2] !== 8) return false;                                  // CM = deflate
    if ((head[3] & 0xe0) !== 0) return false;                         // reserved FLG bits
    if (Number.isFinite(expectedBytes)) {
      const trailer = _readExactSync(fd, 4, stat.size - 4);
      // ToUint32 is exactly "mod 2^32", which is what gzip stores as ISIZE.
      if (!trailer || trailer.readUInt32LE(0) !== (Number(expectedBytes) >>> 0)) return false;
    }
    return true;
  } catch (e) {
    return false; // HANDLE: an unreadable/vanished file is not a verified gzip
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) { /* expected: the read already decided the verdict; a close failure cannot change it */ }
    }
  }
}

// Test seam ONLY (installed by _setBackupTestSeams): a verifier the gzip writers consult so a
// hermetic test can force the "gzip wrote bytes but did not verify" branch, which zlib on a real
// file cannot be made to produce. `null` in production, where _verifyGzipSync is the only verdict.
let _backupGzipVerifier = null;

function _gzipVerified(gzPath, expectedBytes) {
  if (_backupGzipVerifier) return !!_backupGzipVerifier(gzPath, expectedBytes);
  return _verifyGzipSync(gzPath, expectedBytes);
}

// ONE line for a gzip that did not produce a verified .gz. Both gzip helpers keep the
// uncompressed .db and return it, which is right, but until this existed the failure was
// silent: the set then looked "complete" (a .db of the right size) to anything that only
// stat'd the directory. `bytes` is the SOURCE size, so a rate/ratio can be derived from it.
function _logGzipFailure(srcPath, sourceBytes, startedAtMs, reason, err) {
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || '');
  console.error(`[db] backup gzip failed: member=${path.basename(srcPath)} bytes=${sourceBytes}`
    + ` elapsedMs=${Date.now() - startedAtMs} reason=${reason} error=${code} ${message}`);
}

// Gzip a .db file to .db.gz, VERIFY the result, and only then remove the original.
// Returns the actual output path (destPath if gzip+verify succeeded, srcPath if not).
//
// The .db is the backup and the .gz is its packing, so the failure discipline is
// asymmetric on purpose: a gzip that did not verify (or threw) has its own partial .gz
// reclaimed and the uncompressed .db kept, never the other way round.
function _gzipBackup(srcPath, destPath) {
  const startedAt = Date.now();
  let sourceBytes = _fileSizeOrZero(srcPath);
  try {
    const data = fs.readFileSync(srcPath);
    sourceBytes = data.length;
    fs.writeFileSync(destPath, zlib.gzipSync(data, { level: 6 }));
    if (!_gzipVerified(destPath, data.length)) {
      const gzBytes = _fileSizeOrZero(destPath);
      _rmBackupFile(destPath);
      _logGzipFailure(srcPath, sourceBytes, startedAt, 'verify_failed', { message: `unverified gz (${gzBytes} bytes)` });
      return srcPath;
    }
    fs.unlinkSync(srcPath);
    return destPath;
  } catch (e) {
    _rmBackupFile(destPath);
    _logGzipFailure(srcPath, sourceBytes, startedAt, 'error', e);
    return srcPath; // keep the uncompressed .db as-is (listBackups handles both forms)
  }
}

// Async streaming gzip — the deflate runs on the libuv threadpool, so it does NOT
// block the event loop the way _gzipBackup's readFileSync+gzipSync of the whole DB
// did (a ~9s+ main-thread freeze on the multi-hundred-MB prod DB, profiled). Used by
// the async createBackup path (daily/manual/pre-restore). Same verify-then-unlink
// discipline as _gzipBackup: pipeline() resolving proves zlib reached Z_STREAM_END and
// the write flushed, and the on-disk trailer check catches the one case pipeline cannot
// see — a process killed between flush and resolve.
async function _gzipBackupAsync(srcPath, destPath, member) {
  const { pipeline } = require('stream/promises');
  const startedAt = Date.now();
  const sourceBytes = _fileSizeOrZero(srcPath);
  const level = backupCopy.gzipLevelForMember({ member: member || path.basename(srcPath), memberBytes: sourceBytes });
  try {
    await pipeline(
      fs.createReadStream(srcPath),
      zlib.createGzip({ level }),
      fs.createWriteStream(destPath),
    );
    const verified = sourceBytes > 0
      ? _gzipVerified(destPath, sourceBytes)
      : _gzipVerified(destPath);
    if (!verified) {
      const gzBytes = _fileSizeOrZero(destPath);
      _rmBackupFile(destPath);
      _logGzipFailure(srcPath, sourceBytes, startedAt, 'verify_failed', { message: `unverified gz (${gzBytes} bytes)` });
      return srcPath; // keep the uncompressed .db as-is
    }
    fs.unlinkSync(srcPath);
    return destPath;
  } catch (e) {
    _rmBackupFile(destPath);
    _logGzipFailure(srcPath, sourceBytes, startedAt, 'error', e);
    return srcPath; // keep the uncompressed .db as-is
  }
}

// Async, non-blocking image tarball. Spawns `tar` as a child (does NOT block the loop
// like spawnSync did — the ~30s spawnSync('tar') was the dominant boot-backup freeze,
// profiled). Best-effort: resolves on exit, error, or a 30s timeout.
function _spawnTarBackupAsync(imagesBackup) {
  return new Promise((resolve) => {
    try {
      const child = require('child_process').spawn(
        'tar',
        ['-czf', imagesBackup, '-C', path.dirname(S.DEFAULT_IMAGES_DIR), path.basename(S.DEFAULT_IMAGES_DIR)],
        { stdio: 'ignore' },
      );
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 30000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.once('error', () => { clearTimeout(timer); resolve(); });
    } catch { resolve(); }
  });
}

function _backupPaths(label) {
  const now = _backupNow();
  const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tag = label ? `-${label.replace(/[^a-zA-Z0-9_-]/g, '')}` : '';
  return {
    now,
    tmpPath: path.join(S.BACKUP_DIR, `task-manager-${ts}${tag}.db`),
    gzPath: path.join(S.BACKUP_DIR, `task-manager-${ts}${tag}.db.gz`),
    tag,
  };
}

// The sibling domain files that physically exist right now, resolved against the BASE db path
// (never currentDbPath — inside a domain owner-worker that is itself a sibling file).
function _liveDomainSiblingPaths(basePathOverride) {
  const basePath = String(basePathOverride || syncOutbox.getBaseDbPath() || S.currentDbPath || '').trim();
  if (!basePath) return [];
  const dir = path.dirname(basePath);
  const out = [];
  for (const [domain, filename] of S.BACKUP_DOMAIN_FILENAMES) {
    const filePath = path.join(dir, filename);
    if (fs.existsSync(filePath)) out.push({ domain, path: filePath });
  }
  return out;
}

// Sibling members of a backup set that are present on disk.
function _existingDomainBackupMembers(baseBackupName) {
  const out = [];
  for (const [domain] of S.BACKUP_DOMAIN_FILENAMES) {
    for (const name of _domainBackupNameCandidates(baseBackupName, domain)) {
      const full = path.join(S.BACKUP_DIR, name);
      if (fs.existsSync(full)) { out.push({ domain, name, path: full }); break; }
    }
  }
  return out;
}

// Async twin, for listBackupsAsync. BACKUP_DIR lives under the data dir, so probing it
// synchronously cold-faults the main thread — the exact reason listBackupsAsync exists.
async function _existingDomainBackupMembersAsync(baseBackupName) {
  const out = [];
  for (const [domain] of S.BACKUP_DOMAIN_FILENAMES) {
    for (const name of _domainBackupNameCandidates(baseBackupName, domain)) {
      const full = path.join(S.BACKUP_DIR, name);
      try {
        await fs.promises.access(full);
        out.push({ domain, name, path: full });
        break;
      } catch { /* not this compression form */ }
    }
  }
  return out;
}

// Open a readonly source connection for a sibling snapshot. Readonly + fileMustExist matches
// createBackupFromPath's posture: never mutate the source, never create an empty file.
function _openBackupSource(srcPath) {
  const Database = S.loadSqliteDriver({ source: 'backup-domain-sibling' });
  return new Database(srcPath, { readonly: true, fileMustExist: true, timeout: writeLock._sqliteTimeoutMs('CTM_SQLITE_BUSY_TIMEOUT_MS', 1000) });
}

// VACUUM INTO a readonly snapshot of one sibling file — the SYNC prompt-purge path only. The async
// daily/manual path copies with the online backup API (lib/backup-copy.js, with the probe receipts).
function _vacuumSiblingSnapshot(srcPath, tmpPath) {
  fs.rmSync(tmpPath, { force: true });
  const source = _openBackupSource(srcPath);
  try {
    source.prepare('VACUUM INTO ?').run(tmpPath);
  } finally {
    try { source.close(); } catch {}
  }
  const check = pquickCheck._quickCheckFile(tmpPath);
  if (!check.ok) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw new Error(`quick_check failed: ${check.error}`);
  }
}

// The async daily/manual path: copy each live sibling with the online backup API (single-step; a
// multi-step copy is restarted by any concurrent writer, see lib/backup-copy.js) and gzip it,
// emitting one `[backup] member …` line per member. Lives in lib/ to keep this file under its cap.
async function _snapshotDomainSiblingsAsync(ts, tag, basePath) {
  return backupCopy.snapshotDomainSiblingsAsync({
    ts, tag, backupDir: S.BACKUP_DIR, siblings: _liveDomainSiblingPaths(basePath),
    openSource: _openBackupSource, quickCheckFile: pquickCheck._quickCheckFile,
    gzipAsync: _gzipBackupAsync, fileSizeOrZero: _fileSizeOrZero, log: console.error,
  });
}

function _snapshotDomainSiblingsSync(ts, tag, basePath) {
  const produced = [];
  for (const sibling of _liveDomainSiblingPaths(basePath)) {
    const tmpPath = path.join(S.BACKUP_DIR, `${sibling.domain}-${ts}${tag}.db`);
    const gzPath = `${tmpPath}.gz`;
    fs.rmSync(gzPath, { force: true });
    try {
      _vacuumSiblingSnapshot(sibling.path, tmpPath);
    } catch (e) {
      throw new Error(`Backup of domain "${sibling.domain}" failed: ${e.message}`);
    }
    const gzResult = _gzipBackup(tmpPath, gzPath);
    if (gzResult !== gzPath) {
      throw new Error(`Backup of domain "${sibling.domain}" failed: gzip did not produce a verified .gz`
        + ` (member=${path.basename(tmpPath)}, bytes=${_fileSizeOrZero(tmpPath)})`);
    }
    produced.push(path.basename(gzResult));
  }
  return produced;
}

impactRecord.configure({ membersOf: (ts, tag) => _backupSetArtifactNames(ts, tag).filter((n) => /\.(?:db|db\.gz|tar\.gz)$/.test(n)).map((n) => ({ name: n, bytes: _fileSizeOrZero(path.join(S.BACKUP_DIR, n)) })) }); // This file's set members (sidecars excluded) for the impact record in lib/backup-impact-record.js
function _backupSidecarSweepEnabled() { return envFlags.boolFlag('CTM_BACKUP_SIDECAR_SWEEP', true); } // Gate a superseded incomplete set's sidecar removal in the retention sweep (default ON)

// Delete a half-written set so an incomplete backup can never be mistaken for a complete one.
function _discardPartialBackupSet(names) {
  for (const name of names) {
    if (!name) continue;
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(path.join(S.BACKUP_DIR, `${name}${suffix}`), { force: true }); } catch {}
    }
  }
}

// Every name in BACKUP_DIR that belongs to the set named by `<ts><tag>`, of ANY kind and form
// (.db, .db.gz, .tar.gz, plus a stray -journal/-wal/-shm sidecar). The pure matcher (kinds, exact
// `<kind>-<ts><tag>.` prefix, artifact tail) lives in lib/backup-impact-record.js#setMemberNames;
// Only the directory read stays here, so this file's readdirSync site is unchanged.
function _backupSetArtifactNames(ts, tag) {
  if (!ts) return [];
  let names;
  try {
    names = fs.readdirSync(S.BACKUP_DIR);
  } catch (e) {
    return []; // HANDLE: an unreadable/absent backup dir holds no artifacts to discard
  }
  return impactRecord.setMemberNames(names, ts, tag);
}

// Remove EVERY artifact of the set `<ts><tag>` — base, domain siblings, images, sidecars — so a
// run killed at the worker timeout can never leave a set that looks complete. Replaces the
// per-name _discardPartialBackupSet call in the finalizers: on a sibling failure `domainFiles`
// was still `[]`, so earlier-produced members survived next to the destroyed base.
function _discardBackupSetByStamp(ts, tag) {
  impactRecord.emit(ts, tag, 'discarded'); // BEFORE the unlink, so the sizes are the bytes this run wrote
  const names = _backupSetArtifactNames(ts, tag);
  for (const name of names) _rmBackupArtifact(path.join(S.BACKUP_DIR, name));
  if (names.length) console.error(`[db] discarded incomplete backup set ${ts}${tag || ''}: ${names.join(', ')}`);
  return names;
}

// A writer that throws reclaims the destination's whole file set (base + sidecars, via
// lib/sqlite-file-set.js) — including the .db.gz companion when the function writes one.
// Best-effort by construction: the caller rethrows the ORIGINAL error, so a reclaim failure
// must never replace it.
function _reclaimBackupDestinationSet(...paths) {
  for (const target of paths) {
    if (!target) continue;
    try { S.removeSqliteFileSet(target); } catch { /* expected: the reclaim is best-effort and must never mask the original writer error, which the caller rethrows */ }
  }
}

async function copyLiveDatabaseTo(destPath) {
  if (!S.db || !S.currentDbPath) throw new Error('Database not initialized');
  if (!destPath) throw new Error('Destination path required');
  const resolved = path.resolve(String(destPath));
  const destDir = path.dirname(resolved);
  const sourceResolved = path.resolve(S.currentDbPath);
  let sourceReal = '';
  let destCandidateReal = '';
  try { sourceReal = fs.realpathSync.native(S.currentDbPath); } catch {}
  try { destCandidateReal = path.join(fs.realpathSync.native(destDir), path.basename(resolved)); } catch {}
  if (resolved === sourceResolved || (sourceReal && destCandidateReal && sourceReal === destCandidateReal)) {
    throw new Error('Live database copy destination must differ from the open database');
  }
  const tmpPath = path.join(destDir, `.${path.basename(resolved)}.${process.pid}.${Date.now()}.tmp`);
  fs.mkdirSync(destDir, { recursive: true });
  _reclaimBackupDestinationSet(tmpPath);
  try {
    await S.db.backup(tmpPath);
    const check = pquickCheck._quickCheckFile(tmpPath);
    if (!check.ok) throw new Error(`Live database copy quick_check failed: ${check.error}`);
    _reclaimBackupDestinationSet(resolved);
    fs.renameSync(tmpPath, resolved);
    return { path: resolved, size: fs.statSync(resolved).size };
  } catch (err) {
    _reclaimBackupDestinationSet(tmpPath);
    throw err;
  }
}

function listBackups() {
  if (!fs.existsSync(S.BACKUP_DIR)) return [];
  // ONE listing serves both the rows and the whole-set completeness map: the RAW names are the only
  // place a `-journal`/`-wal` sidecar shows up (no artifact-name pattern matches those).
  const files = fs.readdirSync(S.BACKUP_DIR)
    .sort()
    .reverse();
  const byKey = _completenessBySetKey(files, _liveDomainNames());
  const bases = files.filter(f => f.startsWith('task-manager-') && (f.endsWith('.db') || f.endsWith('.db.gz')));

  return bases.map(f => {
    const stat = fs.statSync(path.join(S.BACKUP_DIR, f));
    // Check for matching images archive — strip .db or .db.gz to get the base
    const base = f.replace('task-manager-', 'images-').replace(/\.db(\.gz)?$/, '.tar.gz');
    const hasImages = fs.existsSync(path.join(S.BACKUP_DIR, base));
    const domainMembers = _existingDomainBackupMembers(f);
    const parsed = _parseBackupArtifactName(f);
    const set = parsed ? byKey.get(parsed.setKey) : null;
    return {
      name: f,
      path: path.join(S.BACKUP_DIR, f),
      size: stat.size,
      compressed: f.endsWith('.db.gz'),
      createdAt: stat.mtime.toISOString(),
      hasImages,
      imagesFile: hasImages ? base : null,
      // Sibling domain members of this backup set (empty on pre-split backups).
      domainFiles: domainMembers.map(m => ({ domain: m.domain, name: m.name })),
      // Whole-set verdict (see _classifyBackupSets): a base with a missing domain member or a
      // sidecar is NOT a restorable backup even though it lists here.
      complete: !!(set && set.complete),
    };
  });
}

// Async twin of listBackups (same return shape). BACKUP_DIR lives under the data
// dir, so the sync readdir + per-file statSync cold-faults on main — this variant backs the
// periodic callers (getHostedBackupStatus SWR refresh + startDailyBackup's hourly check); the
// sync listBackups stays for CLI/one-shot paths. A file that disappears between readdir and stat
// is skipped instead of failing the whole listing.
async function listBackupsAsync() {
  let names;
  try {
    names = await fs.promises.readdir(S.BACKUP_DIR);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const files = names
    .filter(f => f.startsWith('task-manager-') && (f.endsWith('.db') || f.endsWith('.db.gz')))
    .sort()
    .reverse();
  const out = [];
  const byKey = _completenessBySetKey(names, await _liveDomainNamesAsync());
  for (const f of files) {
    let stat;
    try { stat = await fs.promises.stat(path.join(S.BACKUP_DIR, f)); } catch { continue; }
    const base = f.replace('task-manager-', 'images-').replace(/\.db(\.gz)?$/, '.tar.gz');
    let hasImages = false;
    try { await fs.promises.access(path.join(S.BACKUP_DIR, base)); hasImages = true; } catch {}
    const parsed = _parseBackupArtifactName(f);
    const set = parsed ? byKey.get(parsed.setKey) : null;
    out.push({
      name: f,
      path: path.join(S.BACKUP_DIR, f),
      size: stat.size,
      compressed: f.endsWith('.db.gz'),
      createdAt: stat.mtime.toISOString(),
      hasImages,
      imagesFile: hasImages ? base : null,
      domainFiles: (await _existingDomainBackupMembersAsync(f)).map(m => ({ domain: m.domain, name: m.name })),
      complete: !!(set && set.complete),
    });
  }
  return out;
}
let _hostedRefreshArgs = null; // a listing whose first statement is a sync binding.readdir runs on a FRESH stack, never the near-exhausted caller's; a failure backs off — lib/fresh-stack-refresh.js
const _hostedRefresh = require('../../lib/fresh-stack-refresh').createFreshStackRefresh({ label: 'backup-status', run: async () => {
  const { cacheKey, env, target } = _hostedRefreshArgs;
  const backups = await listBackupsAsync();
  S._hostedBackupStatusCache = { key: cacheKey, createdAt: Date.now(), value: S.buildHostedBackupStatus({ env, backupDir: S.BACKUP_DIR, target, backups }) };
} });
function _refreshHostedBackupStatusInBackground(cacheKey, env, target) {
  if (!_hostedRefresh.isRunning()) _hostedRefreshArgs = { cacheKey, env, target };
  _hostedRefresh.kick();
}

function getHostedBackupStatus(options = {}) {
  const env = options.env || process.env;
  const target = options.target || process.env.CTM_BACKUP_TARGET || '';
  const cacheTtlMs = Math.max(0, Number(options.cacheTtlMs ?? options.cache_ttl_ms ?? 60000) || 0);
  const cacheable = options.cache !== false
    && options.noCache !== true
    && options.refresh !== true
    && (options.env == null || options.env === process.env);
  const cacheKey = JSON.stringify({
    backupDir: S.BACKUP_DIR,
    target,
    backupEnabled: env.CTM_BACKUP_ENABLED || '',
    litestreamConfig: env.CTM_LITESTREAM_CONFIG || env.LITESTREAM_CONFIG || '',
    litestreamEnabled: env.CTM_LITESTREAM_ENABLED || '',
    litestreamBin: env.CTM_LITESTREAM_BIN || '',
    restoreDrillAt: env.CTM_LAST_RESTORE_DRILL_AT || env.CTM_RESTORE_DRILL_LAST_AT || '',
    backupStaleMs: env.CTM_BACKUP_STALE_MS || '',
  });
  if (cacheable && cacheTtlMs > 0 && S._hostedBackupStatusCache
    && S._hostedBackupStatusCache.key === cacheKey
    && Date.now() - S._hostedBackupStatusCache.createdAt < cacheTtlMs) {
    return S._hostedBackupStatusCache.value;
  }
  // An expired cache with a matching key → serve the stale value NOW and refresh in the
  // background with the async lister. The sync readdir + per-file statSync over the
  // BACKUP_DIR cold-faulted on main via every server-hello's instance manifest (~1/min).
  // CTM_BACKUP_STATUS_SWR=0 restores the legacy synchronous refresh.
  if (cacheable && cacheTtlMs > 0 && S._hostedBackupStatusCache
    && S._hostedBackupStatusCache.key === cacheKey
    && process.env.CTM_BACKUP_STATUS_SWR !== '0') {
    _refreshHostedBackupStatusInBackground(cacheKey, env, target);
    return S._hostedBackupStatusCache.value;
  }
  let backups = [];
  try { backups = listBackups(); } catch {}
  const status = S.buildHostedBackupStatus({
    env,
    backupDir: S.BACKUP_DIR,
    target,
    backups,
  });
  if (cacheable && cacheTtlMs > 0) S._hostedBackupStatusCache = { key: cacheKey, createdAt: Date.now(), value: status };
  return status;
}

// Read the recorded flip state OUT OF a materialized backup candidate — i.e. "which domains
// did this backup believe lived in sibling files?". Drives the completeness check below.
// listFlippedDomains is a pure read that tolerates a missing state table (pre-split backups).
function _flippedDomainsInBackupCandidate(candidatePath) {
  let handle = null;
  try {
    const Database = S.loadSqliteDriver({ source: 'restore-split-state-probe' });
    handle = new Database(candidatePath, { readonly: true, fileMustExist: true });
    return require('../../lib/domain-split-migration').listFlippedDomains(handle);
  } catch {
    return [];
  } finally {
    try { if (handle) handle.close(); } catch {}
  }
}

function deleteBackup(backupName) {
  const backupPath = path.join(S.BACKUP_DIR, path.basename(backupName));
  if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
  // Also delete images archive
  const imagesFile = backupName.replace('task-manager-', 'images-').replace(/\.db(\.gz)?$/, '.tar.gz');
  const imagesPath = path.join(S.BACKUP_DIR, imagesFile);
  if (fs.existsSync(imagesPath)) fs.unlinkSync(imagesPath);
  // ...and the sibling domain members. A backup is a SET; retiring only the base would leak
  // multi-GB telemetry snapshots into the backup dir forever, since cleanOldBackups() prunes
  // by the base listing alone and would never see them again.
  for (const member of _existingDomainBackupMembers(path.basename(backupName))) {
    try { fs.unlinkSync(member.path); } catch {}
  }
}

function _assertPromptPurgeBackupInventoryIsLocal() {
  const resolved = path.resolve(S.BACKUP_DIR);
  if (/(^|[\\/])(CloudStorage|Dropbox|OneDrive|Google Drive)([\\/]|$)/i.test(resolved)) {
    const error = new Error('Cloud-synced backup version history is not enumerable by CTM');
    error.code = 'backup_versions_unverified';
    throw error;
  }
}

async function _promptPurgeBackupVersion(backup) {
  const imagePath = backup.imagesFile ? path.join(S.BACKUP_DIR, backup.imagesFile) : '';
  let imageVersion = '';
  if (imagePath) {
    try {
      const stat = await fs.promises.stat(imagePath);
      imageVersion = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      imageVersion = 'missing';
    }
  }
  const versionId = crypto.createHash('sha256')
    .update(`${backup.name}\0${backup.size}\0${backup.createdAt}\0${imageVersion}`)
    .digest('base64url');
  return {
    key: `ctm-local:${backup.name}`,
    name: backup.name,
    versionId,
    immutable: false,
  };
}

async function listPromptPurgeBackupVersions() {
  _assertPromptPurgeBackupInventoryIsLocal();
  return Promise.all(listBackups().map(_promptPurgeBackupVersion));
}

async function deletePromptPurgeBackupVersion(version = {}) {
  _assertPromptPurgeBackupInventoryIsLocal();
  const name = path.basename(String(version.name || ''));
  const current = (await listPromptPurgeBackupVersions()).find((item) => item.name === name);
  if (!current) return { deleted: false, alreadyAbsent: true };
  if (!version.versionId || current.versionId !== String(version.versionId)) {
    const error = new Error('Backup version changed during prompt purge');
    error.code = 'backup_version_changed';
    throw error;
  }
  deleteBackup(name);
  return { deleted: true };
}

async function restoreAndVerifyPromptPurgeBackupAbsent(baseline = {}, closure = {}) {
  _assertPromptPurgeBackupInventoryIsLocal();
  const name = path.basename(String(baseline.name || ''));
  const version = (await listPromptPurgeBackupVersions()).find((item) => item.name === name);
  if (!version || !baseline.versionId || version.versionId !== String(baseline.versionId)) {
    const error = new Error('Prompt purge backup baseline identity changed');
    error.code = 'backup_baseline_changed';
    throw error;
  }
  const source = path.join(S.BACKUP_DIR, name);
  const restoredPath = path.join(os.tmpdir(), `ctm-prompt-purge-restore-${process.pid}-${crypto.randomUUID()}.db`);
  try {
    pquickCheck._materializeBackupCandidate(source, restoredPath);
    const quickCheck = pquickCheck._quickCheckFile(restoredPath);
    if (!quickCheck.ok) return { absent: false, quickCheck: false };
    const Database = S.loadSqliteDriver({ source: 'prompt-purge-backup-verify' });
    const restored = new Database(restoredPath, { readonly: true, fileMustExist: true });
    try {
      // Injection note: `restored` is a standalone temp file materialized from a
      // single-file legacy prompt-purge backup (createBackupSync/VACUUM INTO on the base
      // handle only — this backup format predates and is independent of the split-aware
      // backup SET work, and has no core.db/telemetry.db sibling). It is not
      // any live db.js module's own handle, so the default resolver (which would reach
      // into the LIVE production core.db, not this snapshot) must not be used here —
      // every table this restored file can possibly contain is in this one file, so
      // resolveDb always returns `restored` itself, matching this backup format's actual
      // (unsplit) shape. (This module is registered as
      // prompt-purge-store's default db.js in _bootEnsuresCatalog, which always runs
      // before initDb() returns -- see that function's comment.)
      const verification = require('../../lib/prompt-purge-store').verifyCtmClosureAbsent(restored, closure, { resolveDb: () => restored });
      return { absent: verification.absent === true, quickCheck: true, hits: verification.hits };
    } finally {
      restored.close();
    }
  } finally {
    await Promise.all(['', '-wal', '-shm'].map(async (suffix) => {
      try { await fs.promises.rm(restoredPath + suffix, { force: true }); } catch {}
    }));
  }
}

// --- Bounding the backup directory -------------------------------------------------
//
// WHY THIS EXISTS (a data dir can fill with unbounded backups).
// A backup is a SET: `task-manager-<stamp><tag>.db[.gz]` plus one `<domain>-<stamp><tag>.db[.gz]`
// per flipped domain (core/telemetry, see BACKUP_DOMAIN_FILENAMES) plus `images-<stamp><tag>.tar.gz`
// — all sharing one `<stamp><tag>` set key. Two gaps let the directory grow without bound:
//
//   1. Retention only ever saw the BASE list, and it ran only at the END of a fully successful
//      backup (`_finalizeBackup{,Async}`). The daily run snapshots a multi-GB core.db AFTER the
//      base is written, on a 15-minute worker budget (lib/online-backup-worker-client.js); when
//      the worker is terminated mid-snapshot, nothing prunes — ever — and the partial
//      `core-<stamp>-daily.db` (+ a truncated `.db.gz`) is left behind. So retention here is
//      computed over EVERY artifact kind from the name's own set key, and the callers prune on
//      the way in as well as on the way out (also from the main thread after a killed worker).
//   2. A failed gzip left the uncompressed `.db` in place (correct — it is the backup), so a
//      stale multi-GB `.db` twin of an already-packed set accumulated. Any set OLDER than the
//      newest is reclaimed to its verified `.gz` alone.
//
// On top of that a free-space floor refuses to start a set the backup dir cannot hold, pruning
// oldest-first (never the newest set) and skipping the backup — logged + reported through
// getBackupRunnerStats() — rather than filling the disk.
//
// Retention policy itself is the shared one: keep every backup from the N most recent UTC days
// that have one (packages/shared/backup-retention.js).

// Absolute free-space floor for the backup directory (bytes), applied once the source set is
// large enough to matter. Below BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES the 2x rule alone gates the
// write, so a fresh install or a test fixture is never refused by a floor meant for a
// multi-GB production data dir.
const BACKUP_SPACE_FLOOR_BYTES = 50 * 1024 ** 3;
const BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES = 1 * 1024 ** 3;

// Test seams for the two things a hermetic test cannot fake for real: the filesystem's free
// space and the clock. Production defaults are `fs.statfsSync` and `Date`. `_setBackupTestSeams()`
// with no argument restores them.
let _backupNow = () => new Date();
let _backupStatfs = (dir) => fs.statfsSync(dir);

function _setBackupTestSeams(seams = {}) {
  _backupNow = typeof seams.now === 'function' ? seams.now : (() => new Date());
  _backupStatfs = typeof seams.statfs === 'function' ? seams.statfs : ((dir) => fs.statfsSync(dir));
  _backupGzipVerifier = typeof seams.gzipVerifier === 'function' ? seams.gzipVerifier : null;
  return { now: _backupNow, statfs: _backupStatfs, gzipVerifier: _backupGzipVerifier, psiReader: impactRecord.setTestSeams(seams) };
}

// Best-effort unlink. removeSqliteFileSet throws on a real failure by design; the sweep must
// not, so every removal funnels through here and a failure is REPORTED rather than swallowed.
function _rmBackupFile(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch (e) {
    console.error(`[db] backup cleanup could not remove ${filePath}: ${e.message}`);
  }
}

// Remove one backup artifact plus any SQLite sidecar it may carry. A COMPLETED copy is
// sidecar-free, but a copy killed partway leaves one: the online backup API (lib/backup-copy.js)
// leaves `<dest>.db-journal`, and VACUUM INTO (the sync prompt-purge path) can too.
function _rmBackupArtifact(artifactPath) {
  for (const suffix of ['', '-journal', '-wal', '-shm']) _rmBackupFile(`${artifactPath}${suffix}`);
}

function _fileSizeOrZero(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (e) {
    return 0; // HANDLE: a file we cannot stat is not a size we can bound against
  }
}

function _readBackupArtifacts(entries) {
  const out = [];
  for (const [name, stat] of entries) {
    const parsed = _parseBackupArtifactName(name);
    if (!parsed || !stat.isFile()) continue;
    out.push({ ...parsed, path: path.join(S.BACKUP_DIR, name), size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return out;
}

// The RAW directory names: the artifact pattern (ARTIFACT_RE, lib/backup-set-completeness.js) does
// not match a `-journal`/`-wal` sidecar, so the sidecar names (needed to prove a set incomplete)
// are only visible here.
function _backupDirNamesSync() {
  let names;
  try {
    if (!fs.existsSync(S.BACKUP_DIR)) return [];
    names = fs.readdirSync(S.BACKUP_DIR);
  } catch (e) {
    console.error(`[db] backup dir listing failed (${S.BACKUP_DIR}): ${e.message}`);
    return [];
  }
  return names;
}

// ONE directory scan yields both the parsed artifacts and the RAW names.
function _readBackupDirSync() {
  const names = _backupDirNamesSync();
  const entries = [];
  for (const name of names) {
    let stat = null;
    try { stat = fs.statSync(path.join(S.BACKUP_DIR, name)); }
    catch (e) { continue; } // HANDLE: a file that vanished mid-scan is not a backup
    entries.push([name, stat]);
  }
  return { artifacts: _readBackupArtifacts(entries), names };
}

function _listBackupArtifacts() {
  return _readBackupDirSync().artifacts;
}

async function _readBackupDirAsync() {
  let names;
  try {
    names = await fs.promises.readdir(S.BACKUP_DIR);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { artifacts: [], names: [] };
    throw e;
  }
  const entries = [];
  for (const name of names) {
    let stat = null;
    try { stat = await fs.promises.stat(path.join(S.BACKUP_DIR, name)); }
    catch (e) { continue; } // HANDLE: a file that vanished mid-scan is not a backup
    entries.push([name, stat]);
  }
  return { artifacts: _readBackupArtifacts(entries), names };
}

async function _listBackupArtifactsAsync() {
  return (await _readBackupDirAsync()).artifacts;
}

// Set completeness + the retention sweep over it live in lib/backup-set-completeness.js (pure). The
// bindings below keep this module's exported names stable for its callers and tests.
const _artifactsFromNames = (names) => backupSetCompleteness.artifactsFromNames(names, S.BACKUP_DIR);
const _completenessBySetKey = (names, liveDomains) => backupSetCompleteness.completenessBySetKey(names, S.BACKUP_DIR, liveDomains);

function _liveDomainNames() {
  return _liveDomainSiblingPaths().map((s) => s.domain);
}

// The async twin avoids a sync existsSync on main; it probes the same sibling files.
async function _liveDomainNamesAsync() {
  const basePath = String(syncOutbox.getBaseDbPath() || S.currentDbPath || '').trim();
  if (!basePath) return [];
  const out = [];
  for (const [domain, filename] of S.BACKUP_DOMAIN_FILENAMES) {
    try { await fs.promises.access(path.join(path.dirname(basePath), filename)); out.push(domain); }
    catch { /* not a live domain sibling on this install */ }
  }
  return out;
}

function _sweepExpiredBackupArtifacts(artifacts, retentionDays, opts = {}) {
  return backupSetCompleteness.sweepExpiredBackupArtifacts({
    artifacts, retentionDays, sidecarNames: opts.sidecarNames, liveDomains: opts.liveDomains,
    removeSupersededSidecars: _backupSidecarSweepEnabled(), // Flag off = today's members-only sweep
    selectExpired: (rows, days) => S.backupRetention.selectExpiredBackups(rows, days),
    removeArtifact: _rmBackupArtifact, log: (...args) => console.error(...args),
  });
}

// An uncompressed `.db` twin of a VERIFIED `.gz` is redundant once the set is no longer the
// newest one — the .gz is the canonical form the writer itself keeps. The newest set is never
// touched (it may be mid-write, and it is the one a restore would reach for).
function _reclaimVerifiedGzipTwins(artifacts) {
  const sets = _groupBackupArtifactsBySet(artifacts);
  const newestKey = sets.length ? sets[sets.length - 1].key : null;
  const reclaimed = [];
  for (const set of sets) {
    if (set.key === newestKey) continue;
    for (const a of set.members) {
      if (!a.name.endsWith('.db')) continue;
      const twin = set.members.find((m) => m.name === `${a.name}.gz`);
      if (!twin) continue;
      if (!_verifyGzipSync(twin.path, a.size)) continue; // only a verified .gz may supersede a .db
      _rmBackupArtifact(a.path);
      reclaimed.push(a.name);
    }
  }
  return reclaimed;
}

// Retention + twin reclamation over every artifact kind. Never throws: it runs from `finally`
// blocks on the backup path, where an operator's backup failure must keep its own error.
function pruneBackupDirSync(retentionDays = S.BACKUP_RETENTION_DAYS) {
  const { artifacts, names } = _readBackupDirSync();
  const removed = _sweepExpiredBackupArtifacts(artifacts, retentionDays, { sidecarNames: names, liveDomains: _liveDomainNames() });
  const remaining = artifacts.filter((a) => !removed.includes(a.name));
  const reclaimed = _reclaimVerifiedGzipTwins(remaining);
  return { removed, reclaimed };
}

// Main-thread twin of pruneBackupDirSync: the daily driver runs on main (the sync
// readdir+stat over the backup dir cold-faults the loop), and it is also the only place
// that can clean up after a worker the client had to terminate.
async function pruneBackupDir(retentionDays = S.BACKUP_RETENTION_DAYS) {
  let artifacts = [];
  let names = [];
  try {
    ({ artifacts, names } = await _readBackupDirAsync());
  } catch (e) {
    console.error(`[db] backup dir listing failed (${S.BACKUP_DIR}): ${e.message}`);
    return { removed: [], reclaimed: [] };
  }
  const removed = _sweepExpiredBackupArtifacts(artifacts, retentionDays, { sidecarNames: names, liveDomains: await _liveDomainNamesAsync() });
  const remaining = artifacts.filter((a) => !removed.includes(a.name));
  return { removed, reclaimed: _reclaimVerifiedGzipTwins(remaining) };
}

function cleanOldBackups(retentionDays = S.BACKUP_RETENTION_DAYS) {
  const { artifacts, names } = _readBackupDirSync();
  return _sweepExpiredBackupArtifacts(artifacts, retentionDays, { sidecarNames: names, liveDomains: _liveDomainNames() });
}

// --- Free-space floor ---------------------------------------------------------------

// Bytes available to unprivileged writers on the filesystem holding `dir`.
function _backupDirFreeBytes(dir) {
  const stat = _backupStatfs(dir);
  return Number(stat.bsize) * Number(stat.bavail);
}

// What a new set will materialize: the source db plus every live domain sibling it snapshots.
function _backupSourceSetBytes(sourcePath) {
  let total = _fileSizeOrZero(sourcePath);
  for (const sibling of _liveDomainSiblingPaths(sourcePath)) total += _fileSizeOrZero(sibling.path);
  return total;
}

// The same figure for the LIVE database dir, for the backup runner's size-scaled budget
// (lib/online-backup-worker-client.js). Resolves from currentDbPath, exactly what the sync
// createBackup path backups.
function getBackupSourceSetBytes() {
  return _backupSourceSetBytes(S.currentDbPath);
}

// max(2x the source set, the absolute floor once the source set is worth guarding). An explicit
// numeric `minFreeBytes` replaces the computation entirely (the test/ops override the migration
// runner also exposes, packages/shared/db-migration-runner.js:141).
function _backupSpaceThresholdBytes(sourceSetBytes, options = {}) {
  if (Number.isFinite(options.minFreeBytes) && options.minFreeBytes >= 0) return Number(options.minFreeBytes);
  const source = Number.isFinite(sourceSetBytes) ? sourceSetBytes : 0;
  const floor = Number.isFinite(options.diskFloorBytes) ? Number(options.diskFloorBytes) : BACKUP_SPACE_FLOOR_BYTES;
  const minSource = Number.isFinite(options.diskFloorMinSourceBytes)
    ? Number(options.diskFloorMinSourceBytes)
    : BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES;
  return Math.max(source * 2, source >= minSource ? floor : 0);
}

// Make room for a new set: prune the oldest sets until the backup dir can hold 2x the source,
// never touching the newest set. Returns { ok, freeBytes, threshold, pruned }; `ok === false`
// means the caller must SKIP the backup (reported via _skipBackupInsufficientSpace) instead of
// writing it into a full disk.
function _enforceBackupSpaceFloor({ sourcePath, backupDir, options = {} } = {}) {
  const dir = backupDir || S.BACKUP_DIR;
  const threshold = _backupSpaceThresholdBytes(_backupSourceSetBytes(sourcePath), options);
  let freeBytes = _backupDirFreeBytes(dir);
  const pruned = [];
  if (freeBytes >= threshold) return { ok: true, freeBytes, threshold, pruned };
  const sets = _groupBackupArtifactsBySet(_listBackupArtifacts());
  const newestKey = sets.length ? sets[sets.length - 1].key : null;
  for (const set of sets) {
    if (freeBytes >= threshold) break;
    if (set.key === newestKey) continue; // never the newest set
    for (const member of set.members) _rmBackupArtifact(member.path);
    pruned.push(set.key);
    freeBytes = _backupDirFreeBytes(dir);
  }
  return { ok: freeBytes >= threshold, freeBytes, threshold, pruned };
}

function _skipBackupInsufficientSpace(report) {
  S._backupRunnerStats = {
    ...S._backupRunnerStats,
    skippedNoSpace: (S._backupRunnerStats.skippedNoSpace || 0) + 1,
    lastSkipReason: 'insufficient_space',
    lastSkipAt: Date.now(),
  };
  console.error('[db] backup skipped: insufficient free space on '
    + `${S.BACKUP_DIR} (free=${report.freeBytes} bytes, need>=${report.threshold} bytes`
    + `${report.pruned.length ? `, pruned ${report.pruned.length} older set(s)` : ''})`);
  return {
    skipped: true,
    reason: 'insufficient_space',
    freeBytes: report.freeBytes,
    threshold: report.threshold,
    prunedSets: report.pruned,
  };
}

// Async companion to _finalizeBackup: gzip + image tar run off-thread so the daily/manual/pre-restore
// backup can't freeze the caller. quick_check is NOT a cheap header probe — pquickCheck._quickCheckFile
// runs a FULL PRAGMA quick_check (page-by-page scan of every b-tree, O(file size)) inline on the caller: it can take many minutes for a cold multi-GB copy, because the device serves small random reads slowly.
async function _finalizeBackupAsync(tmpPath, gzPath, now, tag, basePath, copyInfo) {
  const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const check = pquickCheck._quickCheckFile(tmpPath);
  for (const ext of ['-wal', '-shm']) {
    try { fs.rmSync(tmpPath + ext, { force: true }); } catch {}
  }
  if (!check.ok) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    impactRecord.emit(ts, tag, 'failed'); // This run's impact line, once, on the throw path
    throw new Error(`Backup quick_check failed: ${check.error}`);
  }
  const baseGzipStartedAt = Date.now();
  const actualPath = await _gzipBackupAsync(tmpPath, gzPath, copyInfo?.member || 'task-manager');
  if (copyInfo) console.error(backupCopy.memberLogLine(copyInfo.member || 'task-manager', copyInfo.copyMs, Date.now() - baseGzipStartedAt, copyInfo.bytes));
  const backupName = path.basename(actualPath);

  // Post-flip, the base file alone is NOT a restorable backup — snapshot the sibling
  // domain files into the same set. Any failure discards the whole set (see the
  // "INCOMPLETE SETS FAIL LOUD" note on the helpers above).
  let domainFiles = [];
  try {
    domainFiles = await _snapshotDomainSiblingsAsync(ts, tag, basePath);
  } catch (e) {
    _discardBackupSetByStamp(ts, tag); // every member of THIS set, not just what we saw produced
    throw e;
  }

  const imagesBackup = path.join(S.BACKUP_DIR, `images-${ts}${tag}.tar.gz`);
  try {
    const imageFiles = fs.readdirSync(S.DEFAULT_IMAGES_DIR);
    if (imageFiles.length > 0) await _spawnTarBackupAsync(imagesBackup);
  } catch {}

  pruneBackupDirSync(); // on the way out: retention over every kind + stale-twin reclamation
  impactRecord.emit(ts, tag, 'complete');
  return { backupName, backupPath: actualPath, timestamp: now.toISOString(), domainFiles };
}

function _finalizeBackup(tmpPath, gzPath, now, tag, basePath) {
  const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const check = pquickCheck._quickCheckFile(tmpPath);
  for (const ext of ['-wal', '-shm']) {
    try { fs.rmSync(tmpPath + ext, { force: true }); } catch {}
  }
  if (!check.ok) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    impactRecord.emit(ts, tag, 'failed'); // This run's impact line, once, on the throw path
    throw new Error(`Backup quick_check failed: ${check.error}`);
  }
  const actualPath = _gzipBackup(tmpPath, gzPath);
  const backupName = path.basename(actualPath);

  // Sibling domain files — see _finalizeBackupAsync for why a base-only set is unrestorable.
  let domainFiles = [];
  try {
    domainFiles = _snapshotDomainSiblingsSync(ts, tag, basePath);
  } catch (e) {
    _discardBackupSetByStamp(ts, tag); // see _finalizeBackupAsync
    throw e;
  }

  // Also copy images
  const imagesBackup = path.join(S.BACKUP_DIR, `images-${ts}${tag}.tar.gz`);
  try {

    const imageFiles = fs.readdirSync(S.DEFAULT_IMAGES_DIR);
    if (imageFiles.length > 0) {
      require('child_process').spawnSync('tar', ['-czf', imagesBackup, '-C', path.dirname(S.DEFAULT_IMAGES_DIR), path.basename(S.DEFAULT_IMAGES_DIR)], { timeout: 30000 });
    }
  } catch {}

  pruneBackupDirSync(); // on the way out: retention over every kind + stale-twin reclamation
  impactRecord.emit(ts, tag, 'complete');
  return { backupName, backupPath: actualPath, timestamp: now.toISOString(), domainFiles };
}

async function createBackup(label) {
  if (!S.db || !S.currentDbPath) throw new Error('Database not initialized');
  // On the way in: bound the directory (and free space) BEFORE the expensive copy, so a run
  // that dies partway — exactly the daily one, killed at the worker timeout — has already
  // pruned. Without this, retention only ran on success and never ran at all here.
  const preflight = _enforceBackupSpaceFloor({ sourcePath: S.currentDbPath });
  if (!preflight.ok) return _skipBackupInsufficientSpace(preflight);
  pruneBackupDirSync();
  impactRecord.begin();
  const { now, tmpPath, gzPath, tag } = _backupPaths(label);
  fs.rmSync(tmpPath, { force: true });
  fs.rmSync(gzPath, { force: true });
  try {
    // In-process path (tests / legacy callers): better-sqlite3's multi-step backup. The daily run
    // never takes this branch (server/init/05.js registers the isolated worker runner), so the copy
    // stays multi-step here rather than single-step — single-step on the main connection would block
    // the event loop for the whole multi-GB copy. Same per-member log line as the worker path.
    const copyStartedAt = Date.now();
    await S.db.backup(tmpPath);
    const copyInfo = { member: 'task-manager', copyMs: Date.now() - copyStartedAt, bytes: _fileSizeOrZero(tmpPath) };
    return await _finalizeBackupAsync(tmpPath, gzPath, now, tag, syncOutbox.getBaseDbPath() || S.currentDbPath, copyInfo);
  } catch (err) {
    _reclaimBackupDestinationSet(tmpPath, gzPath);
    throw err;
  } finally {
    pruneBackupDirSync(); // on the way out, success or failure
  }
}

// Live-snapshot entry point for the dedicated backup worker. It intentionally does not call
// initDb/connectDb: those paths install serial-writer machinery and can mutate connection state.
// The copy uses SQLite's online backup API in ONE step (lib/backup-copy.js). Throughput depends on
// the file: an index-heavy core.db copies far faster with a page copy than with VACUUM INTO
// (VACUUM rebuilds every index; a page copy does not), while a small near-index-free fixture was
// ~1.8x FASTER under VACUUM INTO. Correctness is nonetheless the reason to switch:
// one step, one read transaction, and (unlike a multi-step copy) no writer-restart loop mid-copy.
async function createBackupFromPath(sourcePath, label, options = {}) {
  const requestedSource = String(sourcePath || '').trim();
  if (!requestedSource) throw new Error('Backup source database path required');
  const resolvedSource = path.resolve(requestedSource);
  if (options.backupDir) recordSync.setBackupDir(options.backupDir, { persist: false });
  if (options.retentionDays != null) syncOutbox.setBackupRetentionDays(options.retentionDays);

  // Daily/manual path: bound the dir and refuse to start a set the disk cannot hold (see
  // _enforceBackupSpaceFloor). Runs after backupDir/retention are applied so the floor is
  // measured against the directory this set will land in.
  const preflight = _enforceBackupSpaceFloor({
    sourcePath: resolvedSource,
    backupDir: S.BACKUP_DIR,
    options: { minFreeBytes: options.minFreeBytes, skipSpaceCheck: options.skipSpaceCheck },
  });
  if (!preflight.ok) return _skipBackupInsufficientSpace(preflight);
  pruneBackupDirSync();
  impactRecord.begin(); // The PSI reading that has to be taken BEFORE the copy starts

  const { now, tmpPath, gzPath, tag } = _backupPaths(label);
  const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // Announce the set BEFORE the native, uninterruptible copy, so a client that has to
  // terminate this worker still knows which `<ts><tag>` set to discard once terminate() resolves.
  // `ts` is derived from the same `now` _finalizeBackupAsync uses, so it names exactly that set.
  // A callback failure must never fail the backup: report it and carry on.
  if (typeof options.onSetStarted === 'function') {
    try { options.onSetStarted({ ts, tag, backupDir: S.BACKUP_DIR }); }
    catch (e) { console.error(`[db] backup set-start callback failed: ${e.message}`); }
  }
  fs.rmSync(tmpPath, { force: true });
  fs.rmSync(gzPath, { force: true });

  const Database = S.loadSqliteDriver({ source: 'online-backup-worker' });
  const source = new Database(resolvedSource, {
    readonly: true,
    fileMustExist: true,
    timeout: writeLock._sqliteTimeoutMs('CTM_SQLITE_BUSY_TIMEOUT_MS', 1000),
  });
  try {
    // The worker is handed the BASE path, so its siblings resolve from the same directory —
    // this is the path the daily backup actually takes (setBackupRunner -> online-backup-worker).
    const copy = await backupCopy.copyViaBackupApi(source, tmpPath);
    return await _finalizeBackupAsync(tmpPath, gzPath, now, tag, resolvedSource, { member: 'task-manager', ...copy });
  } catch (err) {
    _reclaimBackupDestinationSet(tmpPath, gzPath);
    throw err;
  } finally {
    try { source.close(); } catch {}
    pruneBackupDirSync(); // on the way out, success or failure
  }
}

function createBackupSync(label) {
  if (!S.db || !S.currentDbPath) throw new Error('Database not initialized');
  const preflight = _enforceBackupSpaceFloor({ sourcePath: S.currentDbPath });
  if (!preflight.ok) return _skipBackupInsufficientSpace(preflight);
  pruneBackupDirSync();
  impactRecord.begin();
  const { now, tmpPath, gzPath, tag } = _backupPaths(label);
  fs.rmSync(tmpPath, { force: true });
  fs.rmSync(gzPath, { force: true });
  try {
    S.db.exec(`VACUUM INTO ${pquickCheck._quoteSqlString(tmpPath)}`);
    return _finalizeBackup(tmpPath, gzPath, now, tag, syncOutbox.getBaseDbPath() || S.currentDbPath);
  } catch (err) {
    _reclaimBackupDestinationSet(tmpPath, gzPath);
    throw err;
  } finally {
    pruneBackupDirSync(); // on the way out, success or failure
  }
}

async function createPromptPurgeBackupBaseline(jobId = '') {
  _assertPromptPurgeBackupInventoryIsLocal();
  const suffix = crypto.createHash('sha256').update(String(jobId || '')).digest('hex').slice(0, 12);
  const created = createBackupSync(`prompt-purge-${suffix}`);
  // A skipped backup is not a baseline: the caller's purge-verification needs a real one, so
  // fail loud with the reason instead of inventorying "undefined".
  if (created && created.skipped) {
    const error = new Error(`Prompt purge backup baseline skipped: ${created.reason}`);
    error.code = 'CTM_PROMPT_PURGE_BASELINE_SKIPPED';
    error.skip = created;
    throw error;
  }
  const version = (await listPromptPurgeBackupVersions()).find((item) => item.name === created.backupName);
  if (!version) throw new Error('Prompt purge backup baseline was not inventoried');
  return version;
}
function setBackupRunner(fn) {
  S._backupRunner = typeof fn === 'function' ? fn : null;
}

function getBackupRunnerStats() {
  return { ...S._backupRunnerStats };
}

function _skipBackupWithoutRunner() {
  S._backupRunnerStats = {
    skippedNoRunner: S._backupRunnerStats.skippedNoRunner + 1,
    lastSkipReason: 'runner_unavailable',
    lastSkipAt: Date.now(),
  };
  console.error('[db] daily backup skipped: no external backup runner is registered');
}

function _allowInThreadBackupForTests() {
  return process.env.NODE_ENV === 'test' && process.env.CTM_ALLOW_INTHREAD_BACKUP_FOR_TESTS === '1';
}

// The scheduling policy (in-flight guard, per-day attempt cap, once-per-day prune) lives in
// lib/daily-backup-scheduler.js; this file supplies the clock and the effects. The scheduler is
// built lazily so `_setBackupTestSeams` and `setBackupRunner` are read at tick time.
let _dailyScheduler = null;

function _runDailyBackup(meta = {}) {
  return S._backupRunner
    ? S._backupRunner({ kind: 'create-backup', label: 'daily', attempt: meta.attempt })
    : _allowInThreadBackupForTests()
      ? createBackup('daily')
      : _skipBackupWithoutRunner();
}

function _getDailyScheduler() {
  if (!_dailyScheduler) {
    _dailyScheduler = createDailyBackupScheduler({
      now: () => _backupNow(),
      listBackupsAsync,
      pruneBackupDir,
      runBackup: _runDailyBackup,
      hasDb: () => !!S.db,
      // A durable per-UTC-day attempt ledger plus the boot recovery it drives;
      // the runner in server/init/05.js records the attempts into the SAME instance/singleton.
      ledger: getDailyBackupLedger({ getDbPath: () => S.currentDbPath }),
      backupDir: () => S.BACKUP_DIR,
      fsAsync: fs.promises,
      backupSetKinds: impactRecord.BACKUP_SET_KINDS,
      // Boot recovery discards the WHOLE set of a run killed mid-`VACUUM INTO`: a lone
      // `<kind>-<ts><tag>.db.gz` left behind reads as COMPLETE to lib/backup-set-completeness.js, so
      // the scheduler would think "today already ran". _discardBackupSetByStamp removes every member.
      discardSet: (ts, tag) => _discardBackupSetByStamp(ts, tag),
      log: (...args) => console.error(...args), // late-bound so a test can capture the lines
    });
  }
  return _dailyScheduler;
}

// One scheduler tick, exported so a test can drive it directly (startDailyBackup's setInterval
// would otherwise keep the process alive).
function _dailyBackupTick() {
  return _getDailyScheduler().tick();
}

function _resetDailyBackupState() {
  return _getDailyScheduler().reset();
}

function startDailyBackup() {
  // A wall-clock driver — a boot-relative setInterval starved retries.
  if (S.backupIntervalId && typeof S.backupIntervalId.stop === 'function') S.backupIntervalId.stop();
  S.backupIntervalId = createDailyBackupDriver({ tick: () => _dailyBackupTick(), now: () => _backupNow(), log: (...a) => console.error(...a) });
  S.backupIntervalId.start();
}

function closeDb(options = {}) {
  if (S.backupIntervalId) { if (typeof S.backupIntervalId.stop === 'function') S.backupIntervalId.stop(); else clearInterval(S.backupIntervalId); S.backupIntervalId = null; }
  syncOutbox._invalidateTableExistsMemo(); // A re-init may open a different-schema file
  S._knownDenseSessionRows.clear();
  S.hostedIdentitySnapshot = null;
  syncOutbox._invalidateInstanceIdentityAccessMemo('closeDb');
  S.rowCursorRegistry.clear();
  writeLock._closeOwnerWriteQueueNoDrain();
  syncOutbox._closeDomainHandles();
  syncOutbox._resetBaseDbPathOverride(); // close the cached base-settings reader; re-init may open a different topology
  syncOutbox._clearDomainFlipStickyCache(); // a re-init may open a different DB with a different flip state
  if (S.db) {
    const mode = options.checkpointMode === undefined ? 'PASSIVE' : String(options.checkpointMode || 'NONE').toUpperCase();
    if (mode && mode !== 'NONE') {
      if (mode === 'TRUNCATE') {
        try { checkpointWalOrThrow('TRUNCATE'); } catch (e) { console.error('[db] WAL checkpoint on close failed:', e.message); }
      } else {
        checkpointWal(mode);
      }
    }
    S.db.close();
    S.db = null;
    S.currentDbPath = null;
    syncOutbox._resetHostedPrimarySchemaMemo();
  }
}
exports.reorderFolders = reorderFolders;
exports.restorePromptVersion = restorePromptVersion;
exports.createFolder = createFolder;
exports.updateFolder = updateFolder;
exports.deleteFolder = deleteFolder;
exports.updateSessionModel = updateSessionModel;
exports.updateSessionLastFootprint = updateSessionLastFootprint;
exports.updateCodingSessionModel = updateCodingSessionModel;
exports.checkpointWal = checkpointWal;
exports.shrinkMemory = shrinkMemory;
exports.runVacuum = runVacuum;
exports.checkpointWalOrThrow = checkpointWalOrThrow;
exports._gzipBackup = _gzipBackup;
exports._gzipBackupAsync = _gzipBackupAsync;
exports._spawnTarBackupAsync = _spawnTarBackupAsync;
exports._backupPaths = _backupPaths;
exports._liveDomainSiblingPaths = _liveDomainSiblingPaths;
exports._domainBackupNameFor = _domainBackupNameFor;
exports._domainBackupNameCandidates = _domainBackupNameCandidates;
exports._existingDomainBackupMembers = _existingDomainBackupMembers;
exports._existingDomainBackupMembersAsync = _existingDomainBackupMembersAsync;
exports._vacuumSiblingSnapshot = _vacuumSiblingSnapshot;
exports._snapshotDomainSiblingsAsync = _snapshotDomainSiblingsAsync;
exports._snapshotDomainSiblingsSync = _snapshotDomainSiblingsSync;
exports._discardPartialBackupSet = _discardPartialBackupSet;
exports._discardBackupSetByStamp = _discardBackupSetByStamp;
exports.discardBackupSet = _discardBackupSetByStamp;
exports.getBackupSourceSetBytes = getBackupSourceSetBytes;
exports._reclaimBackupDestinationSet = _reclaimBackupDestinationSet;
exports.copyLiveDatabaseTo = copyLiveDatabaseTo;
exports.listBackups = listBackups;
exports.listBackupsAsync = listBackupsAsync;
exports._refreshHostedBackupStatusInBackground = _refreshHostedBackupStatusInBackground;
exports.getHostedBackupStatus = getHostedBackupStatus;
exports._flippedDomainsInBackupCandidate = _flippedDomainsInBackupCandidate;
exports.deleteBackup = deleteBackup;
exports._assertPromptPurgeBackupInventoryIsLocal = _assertPromptPurgeBackupInventoryIsLocal;
exports._promptPurgeBackupVersion = _promptPurgeBackupVersion;
exports.listPromptPurgeBackupVersions = listPromptPurgeBackupVersions;
exports.deletePromptPurgeBackupVersion = deletePromptPurgeBackupVersion;
exports.restoreAndVerifyPromptPurgeBackupAbsent = restoreAndVerifyPromptPurgeBackupAbsent;
exports.cleanOldBackups = cleanOldBackups;
exports.pruneBackupDir = pruneBackupDir;
exports.pruneBackupDirSync = pruneBackupDirSync;
exports._sweepExpiredBackupArtifacts = _sweepExpiredBackupArtifacts;
exports._reclaimVerifiedGzipTwins = _reclaimVerifiedGzipTwins;
exports._parseBackupArtifactName = _parseBackupArtifactName;
exports._groupBackupArtifactsBySet = _groupBackupArtifactsBySet;
exports._artifactsFromNames = _artifactsFromNames;
exports._classifyBackupSets = _classifyBackupSets;
exports._liveDomainNames = _liveDomainNames;
exports._liveDomainNamesAsync = _liveDomainNamesAsync;
exports._listBackupArtifacts = _listBackupArtifacts;
exports._enforceBackupSpaceFloor = _enforceBackupSpaceFloor;
exports._backupSpaceThresholdBytes = _backupSpaceThresholdBytes;
exports._backupSourceSetBytes = _backupSourceSetBytes;
exports._backupDirFreeBytes = _backupDirFreeBytes;
exports._verifyGzipSync = _verifyGzipSync;
exports._setBackupTestSeams = _setBackupTestSeams;
exports.impactRecord = impactRecord; // record: lib/backup-impact-record.js (begin/emit/seams)
exports.BACKUP_SPACE_FLOOR_BYTES = BACKUP_SPACE_FLOOR_BYTES;
exports.BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES = BACKUP_SPACE_FLOOR_MIN_SOURCE_BYTES;
exports._finalizeBackupAsync = _finalizeBackupAsync;
exports._finalizeBackup = _finalizeBackup;
exports.createBackup = createBackup;
exports.createBackupFromPath = createBackupFromPath;
exports.createBackupSync = createBackupSync;
exports.createPromptPurgeBackupBaseline = createPromptPurgeBackupBaseline;
exports.setBackupRunner = setBackupRunner;
exports.getBackupRunnerStats = getBackupRunnerStats;
exports._skipBackupWithoutRunner = _skipBackupWithoutRunner;
exports._allowInThreadBackupForTests = _allowInThreadBackupForTests;
exports.startDailyBackup = startDailyBackup;
exports._dailyBackupTick = _dailyBackupTick;
exports._resetDailyBackupState = _resetDailyBackupState;
exports.closeDb = closeDb;
