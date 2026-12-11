'use strict';

// Provider API keys encrypted at rest.
//
// `model_providers.api_key_encrypted` used to hold the provider key in plaintext.
// This leaf seals it into `v1:<iv_b64>:<tag_b64>:<ct_b64>` — AES-256-GCM, 12-byte
// random IV, full 128-bit authentication tag (`authTagLength`), AAD
// `memda-provider-key-v1` — with a 32-byte key kept OUTSIDE the brain DB at
// `<dataDir>/keys/provider.key` (dir 0700, file 0600), and opens it again on every
// row-returning read, so callers keep seeing plaintext in `api_key_encrypted`.
//
// Dual-read: any value that does not start with `v1:` is legacy plaintext and is
// returned unchanged, so a brain that has not been sealed yet keeps working (and a
// rollback to a build that cannot read `v1:` needs `bin/provider-keys.js
// decrypt-in-place` first).
//
// Custody rules:
//  - The key file is created ONCE, with `fs.openSync(path, 'wx', 0o600)` (O_EXCL),
//    so two processes (daemon, brain owner worker, read worker, eval script) can
//    never mint different keys. On EEXIST the winner's file is read instead.
//  - Only a WRITE (seal) ever creates the key. Reading a legacy plaintext row, or a
//    brain with no `v1:` rows, needs no key at all.
//  - Key bytes are never logged, returned from a status helper, or written anywhere
//    but the 0600 file.
//  - Decision (a spec deviation): the key file only, no OS keychain — no keychain
//    reader for provider keys exists here.
//
// The key source is injectable for tests (`{ keySource: { read(), create() } }`) and
// the data dir is overridable (`{ dataDir }`), so a test never touches live data.
//
// Part 2 (boot cost / kill safety / no plaintext strays):
//  - The pre-seal backup is the `model_providers` ROWS, not the whole brain: the seal
//    rewrites `api_key_encrypted` and nothing else, so a full-brain snapshot only made the
//    boot step cost O(brain size) — ~27 s on a 3.9 GB brain, past CTM's 30 s readiness
//    watchdog — and left a multi-GB copy behind. See writeProviderRowBackup.
//  - Every file this module writes is created with `fs.openSync(path, 'wx', 0o600)` BEFORE
//    SQLite opens it, because SQLite derives the permissions of the `-journal`/`-wal`/`-shm`
//    files it creates beside a database from that database's own mode. The temp is named so
//    the boot/backup sweep in brain.js reclaims it (`.provider-keys-pre-seal-<ts>.db.<pid>.tmp`),
//    and its sidecars are removed after the close/rename.
//  - `sealProviderKeysAtBoot` sweeps stale temps first. The step is synchronous and costs
//    milliseconds whatever the brain's size, so it needs no timer; it never throws, so it is
//    never a boot gate.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SEALED_PREFIX = 'v1:';
const SEAL_AAD = Buffer.from('memda-provider-key-v1', 'utf8');
// Pin the GCM authentication tag to the full 128 bits in both directions.
const GCM_OPTIONS = { authTagLength: 16 };
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;
// The one spelling of a pre-seal backup name: the provider-row backup written here, and the
// legacy full-brain snapshot (`brain-pre-provider-v1-`) an older build wrote. Both hold the
// PLAINTEXT provider rows. Non-dot finals are the operator-visible file; the dot-temp (and
// its SQLite sidecars) is what a killed run strands, and brain.js's STALE_BACKUP_TEMP_RE
// claims the same names.
const PRE_SEAL_BACKUP_NAME_RE = /^\.?(?:provider-keys-pre-seal-|brain-pre-provider-v1-).+\.db(?:\.\d+\.tmp(?:-journal|-wal|-shm)?)?$/;
const SQLITE_SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'];
// fsync is best-effort: an injected test fs, or a filesystem without POSIX sync, must not
// fail the operation — the bytes are already written and the boot sweep still reclaims a stray.
const FS_SYNC_TOLERATED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM', 'EACCES', 'EISDIR', 'EBADF']);

function keyError(code, message) {
  return Object.assign(new Error(message), { code });
}

function providerKeysDir(dataDir) {
  return path.join(dataDir, 'keys');
}

function providerKeyPath(dataDir) {
  return path.join(providerKeysDir(dataDir), 'provider.key');
}

function providerBackupDir(dataDir) {
  return path.join(dataDir, 'backups');
}

// Where the key file lives. This module is deliberately free of any MEMDA_*/CTM_*
// environment read: memda requires this single copy directly (the former byte-identical
// packages/agent/shared/provider-key-at-rest.js twin was removed), and that
// require still cannot reach the repo-root tools/ from packages/agent. The memda entry point
// (packages/agent/lib/provider-key-at-rest.js) pins the MEMDA_DATA_DIR-aware default through
// lib/env-flags.js, and every caller that already holds a handle passes it as `{ db }`
// so the key file is found beside the brain DB that holds the sealed rows.
const DEFAULT_DATA_DIR_SUFFIX = ['', '.memda', 'data'];

function resolveProviderKeyDataDir(env = process.env) {
  if (_defaultDataDir) return _defaultDataDir;
  return path.join(env.HOME || os.homedir(), ...DEFAULT_DATA_DIR_SUFFIX.slice(1));
}

/** The directory that holds `db`'s key file — the brain DB's own directory. */
function dataDirForDb(db) {
  const name = db && db.name;
  if (typeof name !== 'string' || !name || name === ':memory:') return null;
  return path.dirname(path.resolve(name));
}

function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

function _parseKeyBytes(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (buf.length === KEY_BYTES) return buf;
  const text = buf.toString('utf8').trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  const decoded = Buffer.from(text, 'base64');
  if (decoded.length === KEY_BYTES) return decoded;
  throw keyError('PROVIDER_KEY_UNREADABLE', 'provider key file is not a 32-byte key');
}

// In-process overrides for the default key source / data dir (test seam, and the
// memda entry point's MEMDA_DATA_DIR pin).
let _defaultKeySource = null;
let _defaultDataDir = null;
const _fileKeyCache = new Map();

/**
 * Key source backed by `<dataDir>/keys/provider.key`.
 * `read()` → Buffer | null (null when no key file exists); `create()` → Buffer
 * (mint-once, then adopt the winner's key). Both cache the parsed key per path and
 * re-read when ino/mtime/size change, so a key rotated on disk mid-process is
 * picked up on the next read.
 *
 * PUBLICATION IS ATOMIC: `create()` writes the candidate to a unique temp file in
 * the same dir (O_EXCL, 0600, fsync'd), then `linkSync`s it onto `provider.key`.
 * The published name therefore never exists in a partial state — a concurrent
 * reader sees either no file or the complete 32-byte key — and `link` fails EEXIST
 * for a loser of the race, which then adopts the winner's key.
 */
function createFileKeySource({ dataDir, fsImpl = fs, genKey = () => crypto.randomBytes(KEY_BYTES) } = {}) {
  const dir = dataDir || resolveProviderKeyDataDir();
  const keyPath = providerKeyPath(dir);

  function cacheFrom(stat, key) {
    _fileKeyCache.set(keyPath, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, key });
    return key;
  }

  function read() {
    let stat;
    try {
      stat = fsImpl.statSync(keyPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
    const cached = _fileKeyCache.get(keyPath);
    if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.key;
    }
    return cacheFrom(stat, _parseKeyBytes(fsImpl.readFileSync(keyPath)));
  }

  function create() {
    const dirPath = path.dirname(keyPath);
    fsImpl.mkdirSync(dirPath, { recursive: true, mode: KEY_DIR_MODE });
    try {
      fsImpl.chmodSync(dirPath, KEY_DIR_MODE);
    } catch (error) {
      if (error && error.code !== 'EPERM' && error.code !== 'ENOSYS' && error.code !== 'EACCES') throw error;
      /* expected: chmod fails on a filesystem without POSIX modes, or when this
         process is not the dir owner — the O_EXCL create below is the real
         single-writer guard, so a chmod failure must not abort the seal. */
    }
    // 1) stage the candidate in the same dir under a unique name (O_EXCL, 0600) and
    //    fsync it, so its bytes are on disk before it is named `provider.key`;
    // 2) publish with linkSync — atomic, and EEXIST means another process won;
    // 3) always remove the temp, so no partial/duplicate key is ever left behind.
    const candidate = genKey();
    const tmpPath = `${keyPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let published = false;
    try {
      const fd = fsImpl.openSync(tmpPath, 'wx', KEY_FILE_MODE);
      try {
        fsImpl.writeFileSync(fd, candidate);
        if (typeof fsImpl.fsyncSync === 'function') fsImpl.fsyncSync(fd);
      } finally {
        fsImpl.closeSync(fd);
      }
      try {
        fsImpl.linkSync(tmpPath, keyPath);
        published = true;
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        published = false; // lost the race: the winner's key is the authority
      }
    } finally {
      try {
        fsImpl.unlinkSync(tmpPath);
      } catch (error) {
        if (error && error.code !== 'ENOENT') throw error; // RETHROW: a temp we cannot remove must be reported, not left as a stray key file
      }
    }
    if (published) return cacheFrom(fsImpl.statSync(keyPath), candidate);
    const existing = read();
    if (!existing) {
      throw keyError('PROVIDER_KEY_MISSING', `provider key file vanished while creating it: ${keyPath}`);
    }
    return existing;
  }

  return { path: keyPath, dir, read, create };
}

function resolveKeySource(options = {}) {
  if (options.keySource) return options.keySource;
  if (options.db) {
    const dir = dataDirForDb(options.db);
    if (dir) return createFileKeySource({ dataDir: dir });
  }
  if (options.dataDir) return createFileKeySource({ dataDir: options.dataDir });
  if (_defaultKeySource) return _defaultKeySource;
  return createFileKeySource({ dataDir: resolveProviderKeyDataDir() });
}

/** The key bytes for opening, or null when no key exists. Never creates one. */
function readProviderKey(options = {}) {
  const source = resolveKeySource(options);
  return source.read ? source.read() : null;
}

/** The key bytes for sealing, creating the key file on the first write. */
function requireProviderKeyForWrite(options = {}) {
  const source = resolveKeySource(options);
  if (typeof source.create === 'function') return source.create();
  const existing = source.read ? source.read() : null;
  if (!existing) throw keyError('PROVIDER_KEY_MISSING', 'provider key source has no key and cannot create one');
  return existing;
}

/**
 * Seal a plaintext provider key. null/undefined pass through as null and '' as ''
 * (a row with no credential stays a row with no credential). An already-sealed
 * value is opened and re-sealed, so a value copied from another row
 * is never double-sealed.
 */
function sealProviderKey(plaintext, options = {}) {
  if (plaintext === null || plaintext === undefined) return null;
  if (plaintext === '') return '';
  const value = String(plaintext);
  if (isSealed(value)) return sealProviderKey(openProviderKey(value, options), options);
  const key = requireProviderKeyForWrite(options);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, GCM_OPTIONS);
  cipher.setAAD(SEAL_AAD);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${SEALED_PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Open a stored provider key. A value without the `v1:` prefix is legacy plaintext
 * and is returned as-is. A sealed value with no key file throws
 * `PROVIDER_KEY_MISSING`; a sealed value that does not authenticate with the
 * current key throws `PROVIDER_KEY_UNREADABLE`. Never returns ciphertext.
 */
function openProviderKey(stored, options = {}) {
  if (stored === null || stored === undefined) return null;
  if (typeof stored !== 'string') return stored;
  if (!isSealed(stored)) return stored;
  const parts = stored.slice(SEALED_PREFIX.length).split(':');
  if (parts.length !== 3) throw keyError('PROVIDER_KEY_UNREADABLE', 'sealed provider key is malformed');
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || !ciphertext.length) {
    throw keyError('PROVIDER_KEY_UNREADABLE', 'sealed provider key is malformed');
  }
  const key = readProviderKey(options);
  if (!key) {
    throw keyError('PROVIDER_KEY_MISSING', 'provider key file is missing; cannot open a sealed provider credential');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, GCM_OPTIONS);
  decipher.setAAD(SEAL_AAD);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (error) {
    // RETHROW as the named refusal the caller layer switches on: a wrong key or a
    // tampered ciphertext must never degrade into "there was no key".
    throw keyError('PROVIDER_KEY_UNREADABLE', 'sealed provider key does not open with the current key');
  }
}

/**
 * Map ONE provider row so its credential is opened, identity for a legacy plaintext
 * or empty value. This is the single open used by every row-returning helper in
 * brain/models.js and by the pg backend's twin, so the ~40 callers that read
 * `api_key_encrypted` (portkey headers, fingerprints, probes, export) keep seeing the
 * plaintext they saw before the column was sealed. `options` is `{ db }` (the row's
 * own SQLite handle) or `{ keySource }` / `{ dataDir }`.
 */
function openProviderRow(row, options = {}) {
  if (!row || row.api_key_encrypted === undefined || row.api_key_encrypted === null) return row;
  return { ...row, api_key_encrypted: openProviderKey(row.api_key_encrypted, options) };
}

function openProviderRows(rows, options = {}) {
  return rows.map((row) => openProviderRow(row, options));
}

/** Test seam / entry-point pin: the key source every caller that passes no option uses. */
function setDefaultKeySource(source) {
  _defaultKeySource = source || null;
}

/** Entry-point pin: the data dir used when a caller passes neither `db` nor `dataDir`. */
function setDefaultDataDir(dir) {
  _defaultDataDir = dir ? String(dir) : null;
}

function resetProviderKeyState() {
  _defaultKeySource = null;
  _defaultDataDir = null;
  _fileKeyCache.clear();
}

function _timestampStamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function _chmodSync(target, mode, fsImpl) {
  try {
    fsImpl.chmodSync(target, mode);
  } catch (error) {
    if (error && error.code !== 'EPERM' && error.code !== 'ENOSYS' && error.code !== 'EACCES') throw error;
    /* expected: a filesystem without POSIX modes — the file was already created
       0600 by O_EXCL, so a chmod failure must not abort the boot step. */
  }
}

/** fsync one path (a file, or a directory — for which 'r' is the only open mode that works). */
function _fsyncPath(target, fsImpl = fs) {
  if (typeof fsImpl.fsyncSync !== 'function') return;
  let fd = null;
  try {
    fd = fsImpl.openSync(target, 'r');
  } catch (error) {
    if (error && FS_SYNC_TOLERATED.has(error.code)) return;
    throw error; // RETHROW: a path we cannot even open is not "synced"
  }
  try {
    fsImpl.fsyncSync(fd);
  } catch (error) {
    if (!(error && FS_SYNC_TOLERATED.has(error.code))) throw error; // RETHROW: EIO/ENOSPC must not read as durable
  } finally {
    fsImpl.closeSync(fd);
  }
}

/** Unlink the SQLite sidecars of `basePath` (`-journal`, `-wal`, `-shm`). */
function removeSqliteSidecars(basePath, fsImpl = fs) {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try {
      fsImpl.unlinkSync(`${basePath}${suffix}`);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // HANDLE: no sidecar — the normal case after a clean close
      throw error; // RETHROW: a sidecar holding plaintext rows must never be left behind silently
    }
  }
}

/** Fire the `onStep(name)` test seam. Synchronous by design: the kill-safety test kills the
 * process from inside it, and the interesting steps (mid-write, mid-transaction) are sync. */
function _fireStep(onStep, name) {
  if (typeof onStep === 'function') onStep(name);
}

/**
 * The SQLite constructor the row backup is written with. Taken from the caller's own handle
 * (`db.constructor`) instead of `require('better-sqlite3')`: a hard dependency here would
 * drag better-sqlite3 into the pg-backend path that requires this module (this module itself
 * stays dependency-free). `options.Database` overrides it for a double.
 */
function _sqliteCtor(db, override) {
  if (typeof override === 'function') return override;
  const ctor = db ? db.constructor : null;
  if (typeof ctor !== 'function' || ctor === Object) {
    throw keyError('PROVIDER_KEY_BACKUP_UNSUPPORTED',
      'provider-key row backup needs a better-sqlite3 handle (or an explicit { Database } constructor)');
  }
  return ctor;
}

function _quoteColumns(columns) {
  return columns.map((name) => `"${String(name).replace(/"/g, '""')}"`).join(', ');
}

/**
 * Back up the `model_providers` table — the schema statement taken from `sqlite_master`, every
 * column, every row — to `<dataDir>/backups/provider-keys-pre-seal-<ts>.db` (dir 0700, file 0600).
 *
 * The seal only rewrites `api_key_encrypted`, so the in-migration safety net (the rule:
 * "backup only for in-migration failure") needs exactly these rows. A full-brain snapshot
 * would make the boot step cost O(brain size) — 27 s of copying on a 3.9 GB brain — for a
 * migration that touches at most a few dozen rows.
 *
 * Kill safety: the temp is pre-created O_EXCL 0600 so the file and the sidecars SQLite derives
 * from it are owner-only from the first byte, its name is the one brain.js's stale-temp sweep
 * reclaims, and the rename only happens once the copy is complete and closed.
 *
 * Returns `{ path, tmpPath }` (the final, renamed path).
 */
function writeProviderRowBackup({
  db, dir, fsImpl = fs, now = Date.now(), onStep, Database,
} = {}) {
  if (!db) throw new Error('writeProviderRowBackup requires a db handle');
  const backupDir = providerBackupDir(dir);
  fsImpl.mkdirSync(backupDir, { recursive: true, mode: KEY_DIR_MODE });
  _chmodSync(backupDir, KEY_DIR_MODE, fsImpl);
  const DatabaseCtor = _sqliteCtor(db, Database);
  const base = `provider-keys-pre-seal-${_timestampStamp(now)}.db`;
  const tmpPath = path.join(backupDir, `.${base}.${process.pid}.tmp`);
  const finalPath = path.join(backupDir, base);

  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_providers'").get();
  if (!schema || typeof schema.sql !== 'string' || !schema.sql.trim()) {
    throw keyError('PROVIDER_KEY_BACKUP_UNSUPPORTED', 'model_providers has no schema definition to copy');
  }
  const columns = db.pragma('table_info(model_providers)').map((column) => column.name);
  if (!columns.length) throw keyError('PROVIDER_KEY_BACKUP_UNSUPPORTED', 'model_providers has no columns to copy');
  const quoted = _quoteColumns(columns);
  const rows = db.prepare(`SELECT ${quoted} FROM model_providers`).all();

  // O_EXCL 0600 BEFORE SQLite opens it: SQLite copies the database file's mode onto the
  // -journal/-wal/-shm it creates beside it, and those hold the PLAINTEXT rows.
  fsImpl.closeSync(fsImpl.openSync(tmpPath, 'wx', KEY_FILE_MODE));
  _fireStep(onStep, 'after-temp-create');
  const copy = new DatabaseCtor(tmpPath);
  try {
    copy.exec(schema.sql);
    const insert = copy.prepare(`INSERT INTO model_providers (${quoted}) VALUES (${columns.map(() => '?').join(', ')})`);
    copy.transaction((all) => {
      let written = 0;
      for (const row of all) {
        insert.run(...columns.map((column) => row[column]));
        written += 1;
        if (written === 1) _fireStep(onStep, 'mid-backup-write');
      }
      if (written === 0) _fireStep(onStep, 'mid-backup-write');
      return written;
    })(rows);
  } finally {
    copy.close();
  }
  _fsyncPath(tmpPath, fsImpl);
  fsImpl.renameSync(tmpPath, finalPath);
  _fsyncPath(backupDir, fsImpl);
  // SQLite names its sidecars after the file it OPENED — the temp — so renaming the base
  // alone strands `<tmp>-journal/-wal/-shm` (plaintext) under the old name. Nothing has them
  // open once the copy is closed.
  removeSqliteSidecars(tmpPath, fsImpl);
  _fireStep(onStep, 'after-backup-rename');
  return { path: finalPath, tmpPath };
}

/**
 * The pre-seal provider backups sitting in `<dataDir>/backups` — name, size, octal mode and
 * age only, NEVER a value or a byte of content. Operator visibility for
 * `bin/provider-keys.js status`, so the plaintext safety-net copies can be deleted early.
 */
function listPreSealBackups(dataDir, fsImpl = fs) {
  const dir = providerBackupDir(dataDir);
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return []; // HANDLE: no backups dir yet — nothing to list
    throw error; // RETHROW: an unreadable backups dir must not read as "no plaintext backups"
  }
  const now = Date.now();
  const files = [];
  for (const name of names) {
    if (!PRE_SEAL_BACKUP_NAME_RE.test(name)) continue;
    let stat;
    try {
      stat = fsImpl.statSync(path.join(dir, name));
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // HANDLE: pruned between readdir and stat
      throw error; // RETHROW: any other stat failure is a real problem with a plaintext file
    }
    files.push({
      name,
      bytes: stat.size,
      mode: (stat.mode & 0o777).toString(8).padStart(3, '0'),
      age_hours: Number(((now - stat.mtimeMs) / 3600000).toFixed(2)),
    });
  }
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Boot step (owner process): seal every plaintext provider key in `db`.
 *
 * Order: (1) if any `v1:` row exists, prove the current key opens it
 * FIRST — a missing/wrong key is a named refusal and every row stays byte-identical;
 * (2) back up the `model_providers` ROWS to
 * `<dataDir>/backups/provider-keys-pre-seal-<ts>.db` (dir 0700, file 0600) — the
 * migration safety net, and O(1) in brain size (see writeProviderRowBackup);
 * (3) seal all plaintext rows in ONE transaction — any failure rolls back, so
 * either every plaintext row is sealed or none is.
 *
 * `seal` is injectable so a test can prove the rollback; `onStep(name)` is the kill-safety
 * test seam (fired at `after-temp-create`, `mid-backup-write`, `after-backup-rename`,
 * `mid-seal`). The step runs on the boot path, so it never takes a whole-brain snapshot.
 */
async function sealPlaintextProviderKeys({
  db, dataDir, keySource, fsImpl = fs, seal, now = Date.now(), onStep, Database,
} = {}) {
  if (!db) throw new Error('sealPlaintextProviderKeys requires a db handle');
  // With no explicit data dir/key source the key is resolved BESIDE this db — the same
  // resolution every reader/writer in the process uses, so a seal can never land under a
  // different key than the readers look for.
  const options = (dataDir || keySource) ? { dataDir, keySource } : { db };
  const sealOne = seal || ((value) => sealProviderKey(value, options));
  const dir = dataDir || dataDirForDb(db) || resolveProviderKeyDataDir();
  const rows = db.prepare('SELECT id, api_key_encrypted FROM model_providers').all();
  const sealedRows = rows.filter((row) => isSealed(row.api_key_encrypted));
  const plaintextToSeal = rows.filter((row) => row.api_key_encrypted !== null
    && row.api_key_encrypted !== undefined
    && row.api_key_encrypted !== ''
    && !isSealed(row.api_key_encrypted));

  // (1) Refusals come before any write: a refusal never touches a row.
  if (sealedRows.length) {
    const key = readProviderKey(options);
    if (!key) {
      throw keyError('PROVIDER_KEY_MISSING',
        `${sealedRows.length} sealed provider credential(s) exist but ${providerKeyPath(dir)} is missing`);
    }
    const pinned = { read: () => key, create: () => key };
    for (const row of sealedRows) openProviderKey(row.api_key_encrypted, { keySource: pinned });
  }
  if (!plaintextToSeal.length) {
    return {
      status: sealedRows.length ? 'already-sealed' : 'empty',
      sealed: 0, sealedRows: sealedRows.length, backupPath: null,
    };
  }

  // (2) Back up the provider ROWS — they still hold the plaintext credentials, so the
  // backup is only useful alongside the key file (tools/dev.sh and the installer migrator
  // carry keys/provider.key next to the brain DB for exactly this).
  const { path: backupPath } = writeProviderRowBackup({
    db, dir, fsImpl, now, onStep, Database,
  });

  // (3) ONE transaction: every plaintext row is sealed, or none is. The WHERE
  // clause is compare-and-set on the old value, so a row rewritten between the
  // SELECT above and this UPDATE is left alone instead of clobbered.
  const update = db.prepare(
    'UPDATE model_providers SET api_key_encrypted = ? WHERE id = ? AND api_key_encrypted = ?',
  );
  const transaction = db.transaction(() => {
    let sealed = 0;
    for (const row of plaintextToSeal) {
      sealed += update.run(sealOne(row.api_key_encrypted, row), row.id, row.api_key_encrypted).changes;
      if (sealed === 1) _fireStep(onStep, 'mid-seal');
    }
    return sealed;
  });
  const sealed = transaction.immediate ? transaction.immediate() : transaction();
  return { status: 'sealed', sealed, sealedRows: sealedRows.length, backupPath };
}

/**
 * Reverse migration (`bin/provider-keys.js decrypt-in-place`): write every `v1:`
 * row back as plaintext in ONE transaction, so a downgrade to a build that cannot
 * read `v1:` does not lose credentials. Rows written after the seal are opened and
 * rewritten too, so nothing is lost.
 */
function decryptProviderKeysInPlace({ db, dataDir, keySource } = {}) {
  if (!db) throw new Error('decryptProviderKeysInPlace requires a db handle');
  const options = (dataDir || keySource) ? { dataDir, keySource } : { db };
  const rows = db.prepare('SELECT id, api_key_encrypted FROM model_providers').all()
    .filter((row) => isSealed(row.api_key_encrypted));
  if (!rows.length) return { status: 'noop', decrypted: 0 };
  const opened = rows.map((row) => ({
    id: row.id, stored: row.api_key_encrypted, plaintext: openProviderKey(row.api_key_encrypted, options),
  }));
  const update = db.prepare('UPDATE model_providers SET api_key_encrypted = ? WHERE id = ? AND api_key_encrypted = ?');
  const transaction = db.transaction(() => {
    let decrypted = 0;
    for (const row of opened) decrypted += update.run(row.plaintext, row.id, row.stored).changes;
    return decrypted;
  });
  return { status: 'decrypted', decrypted: transaction.immediate ? transaction.immediate() : transaction() };
}

/** `status` for `bin/provider-keys.js` — counts and file metadata only, never a value. */
function providerKeyStatus({ db, dataDir, keySource } = {}) {
  if (!db) throw new Error('providerKeyStatus requires a db handle');
  const counts = { sealed: 0, plaintext: 0, empty: 0 };
  for (const row of db.prepare('SELECT api_key_encrypted FROM model_providers').all()) {
    const value = row.api_key_encrypted;
    if (value === null || value === undefined || value === '') counts.empty += 1;
    else if (isSealed(value)) counts.sealed += 1;
    else counts.plaintext += 1;
  }
  const dir = dataDir || dataDirForDb(db) || resolveProviderKeyDataDir();
  let keyPresent = false;
  let keyError_ = '';
  try {
    keyPresent = !!readProviderKey((dataDir || keySource) ? { dataDir, keySource } : { db });
  } catch (error) {
    // REPORT: a malformed key file is reported in status, never thrown (status is
    // the operator's one read-only look at the column).
    keyError_ = String(error?.code || error?.message || error);
  }
  return {
    ...counts, keyPresent, keyError: keyError_, keyPath: providerKeyPath(dir),
    // The pre-seal backups hold the PLAINTEXT rows: the operator can see them here (name,
    // age, mode, size — never contents) and delete them earlier than the retention window.
    preSealBackups: listPreSealBackups(dir),
  };
}

/**
 * Owner-process boot step: reclaim stale pre-seal temps, back up the provider ROWS, seal
 * (see sealPlaintextProviderKeys). Never throws — a named refusal is logged and the provider
 * layer keeps reading plaintext — so the caller needs exactly one line.
 *
 * The seal is a hardening step, never a boot gate (dual read keeps plaintext rows working).
 * Its cost is a small row file plus one transaction, independent of brain size, so it needs no
 * timer; the seal transaction is atomic, so a kill at any point cannot half-seal.
 */
async function sealProviderKeysAtBoot(brain, options = {}) {
  const log = options.log || console;
  const outcome = await (async () => {
    const db = options.db || brain.getDb();
    const dataDir = options.dataDir
      || (typeof brain.getDbPath === 'function' ? path.dirname(path.resolve(brain.getDbPath())) : undefined);
    // Reclaim dot-temps a killed boot stranded in the backups dir — the same ownership rule as
    // brain.js's own sweep (dead pid, or this process's), handed over on `brain` rather than
    // required from it: this module never depends on brain.js.
    if (dataDir && typeof brain.sweepStaleBackupTemps === 'function') {
      try {
        brain.sweepStaleBackupTemps(providerBackupDir(dataDir));
      } catch (error) {
        // HANDLE: an unsweepable backups dir is a disk leak to fix, not a reason to skip the
        // seal — the named code is logged and boot continues.
        log.warn(`[memda] stale provider-backup sweep skipped: ${error?.code || ''} ${error?.message || error}`);
      }
    }
    return sealPlaintextProviderKeys({ ...options, db, dataDir });
  })().then((value) => ({ value }), (error) => ({ error }));
  if (outcome.error) {
    // HANDLE: the seal is a hardening step, not a boot gate — a missing/wrong key must
    // be visible (named code in the log) without stopping the daemon from serving.
    log.warn(`[memda] provider credential seal skipped: ${outcome.error?.code || ''} ${outcome.error?.message || outcome.error}`);
    return { status: 'skipped', error: String(outcome.error?.code || outcome.error?.message || outcome.error) };
  }
  const result = outcome.value;
  if (result.status === 'sealed') {
    log.log(`[memda] Sealed ${result.sealed} provider credential(s) at rest`
      + (result.backupPath ? ` (pre-seal provider backup: ${result.backupPath})` : ''));
  }
  return result;
}

module.exports = {
  SEALED_PREFIX,
  SEAL_AAD,
  providerKeyPath,
  providerKeysDir,
  providerBackupDir,
  resolveProviderKeyDataDir,
  dataDirForDb,
  createFileKeySource,
  isSealed,
  openProviderRow,
  openProviderRows,
  sealProviderKey,
  openProviderKey,
  readProviderKey,
  setDefaultKeySource,
  setDefaultDataDir,
  resetProviderKeyState,
  sealProviderKeysAtBoot,
  sealPlaintextProviderKeys,
  writeProviderRowBackup,
  listPreSealBackups,
  removeSqliteSidecars,
  decryptProviderKeysInPlace,
  providerKeyStatus,
};
