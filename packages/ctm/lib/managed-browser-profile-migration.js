'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PROFILE_FORMAT_VERSION = 2;
const FORMAT_MARKER = '.ctm-profile-format.json';
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SOURCE_BYTES = 16 * 1024 * 1024 * 1024;
const DEFAULT_MAX_FILE_COUNT = 250_000;
const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;

async function closeHandle(handle) {
  if (!handle) return;
  try {
    await handle.close();
  } catch (error) {
    if (error?.code !== 'EBADF') throw error;
  }
}

async function unlinkIfExists(fsImpl, filePath) {
  try {
    await fsImpl.unlink(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function migrationError(code, message, status = 503, recoverable = true) {
  return Object.assign(new Error(message), { code, status, recoverable });
}

function inside(root, candidate) {
  const base = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved !== base && resolved.startsWith(`${base}${path.sep}`);
}

function safeContextComponent(contextId) {
  const value = String(contextId || '');
  if (/^[a-zA-Z0-9._-]{1,128}$/.test(value)) return value;
  return `ctx-${crypto.createHash('sha256').update(value).digest('hex')}`;
}

async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fs.promises.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error?.code)) throw error;
  } finally { await closeHandle(handle); }
}

async function writeJsonAtomic(filePath, value) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let handle;
  try {
    handle = await fs.promises.open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(temporary, filePath);
    await fs.promises.chmod(filePath, 0o600);
    await syncDirectory(path.dirname(filePath));
  } finally {
    await closeHandle(handle);
    await unlinkIfExists(fs.promises, temporary);
  }
}

function statIdentity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function validateManagedTree(fsImpl, root, {
  maxSourceBytes = Number.MAX_SAFE_INTEGER,
  maxFileCount = Number.MAX_SAFE_INTEGER,
} = {}) {
  const snapshot = [];
  let totalBytes = 0n;
  let entryCount = 0;
  const walk = async (current, relative) => {
    const before = await fsImpl.lstat(current);
    if (before.isSymbolicLink()) {
      throw migrationError('BROWSER_PROFILE_PATH_INVALID', 'managed browser profile contains a symbolic link', 500, false);
    }
    entryCount += 1;
    if (entryCount > maxFileCount) {
      throw migrationError('BROWSER_PROFILE_MIGRATION_BUDGET_EXCEEDED', 'managed browser profile exceeds the migration file budget');
    }
    if (before.isFile()) {
      totalBytes += BigInt(before.size);
      if (totalBytes > BigInt(maxSourceBytes)) {
        throw migrationError('BROWSER_PROFILE_MIGRATION_BUDGET_EXCEEDED', 'managed browser profile exceeds the migration byte budget');
      }
    }
    snapshot.push(`${relative}\0${statIdentity(before)}`);
    if (!before.isDirectory()) return;

    const names = await fsImpl.readdir(current);
    names.sort();
    for (const name of names) {
      await walk(path.join(current, name), relative ? path.join(relative, name) : name);
    }

    const after = await fsImpl.lstat(current);
    if (after.isSymbolicLink() || statIdentity(before) !== statIdentity(after)) {
      throw migrationError('BROWSER_PROFILE_PATH_INVALID', 'managed browser profile changed during validation', 500, false);
    }
  };
  await walk(root, '');
  Object.defineProperties(snapshot, {
    totalBytes: { value: totalBytes, enumerable: false },
    entryCount: { value: entryCount, enumerable: false },
  });
  return snapshot;
}

function assertTreeUnchanged(before, after) {
  if (before.length !== after.length || before.some((entry, index) => entry !== after[index])) {
    throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile changed during migration');
  }
}

class ManagedBrowserProfileMigration {
  constructor({ dataDir, registry, fsImpl = fs.promises, copyDirectory, now = Date.now,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS, logger = console,
    maxSourceBytes = DEFAULT_MAX_SOURCE_BYTES, maxFileCount = DEFAULT_MAX_FILE_COUNT,
    minFreeBytes = DEFAULT_MIN_FREE_BYTES, statfs = fs.promises.statfs?.bind(fs.promises) } = {}) {
    if (!dataDir || !registry?.listAll || !registry?.getOwned || !registry?.compareAndPut) {
      throw new TypeError('managed browser migration requires dataDir and registry');
    }
    this.dataDir = path.resolve(dataDir);
    this.legacyRoot = path.join(this.dataDir, 'browser-profiles');
    this.v2Root = path.join(this.dataDir, 'managed-browser', 'profiles', 'v2');
    this.markerRoot = path.join(this.dataDir, 'managed-browser', 'profile-migrations');
    this.registry = registry;
    this.fs = fsImpl;
    this.copyDirectory = copyDirectory || ((source, target) => this.fs.cp(source, target, {
      recursive: true, errorOnExist: true, force: false, preserveTimestamps: true,
    }));
    this.now = now;
    this.lockTimeoutMs = Math.max(100, Number(lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
    this.logger = logger;
    for (const [name, value] of Object.entries({ maxSourceBytes, maxFileCount, minFreeBytes })) {
      if (!Number.isSafeInteger(value) || value < 0 || (name !== 'minFreeBytes' && value < 1)) {
        throw new TypeError(`${name} must be a safe non-negative integer`);
      }
    }
    if (typeof statfs !== 'function') throw new TypeError('managed browser migration requires statfs support');
    this.maxSourceBytes = maxSourceBytes;
    this.maxFileCount = maxFileCount;
    this.minFreeBytes = minFreeBytes;
    this.statfs = statfs;
    this.inflight = new Map();
  }

  async _validateSource(source) {
    return validateManagedTree(this.fs, source, {
      maxSourceBytes: this.maxSourceBytes,
      maxFileCount: this.maxFileCount,
    });
  }

  async _assertCopyCapacity(sourceSnapshot) {
    let stats;
    try { stats = await this.statfs(this.dataDir); } catch {
      throw migrationError('BROWSER_PROFILE_MIGRATION_DISK_SPACE_LOW', 'managed browser profile free space could not be verified');
    }
    const available = BigInt(stats?.bavail ?? stats?.bfree ?? -1) * BigInt(stats?.bsize ?? 0);
    const required = BigInt(this.minFreeBytes) + BigInt(sourceSnapshot.totalBytes || 0n);
    if (available < required) {
      throw migrationError('BROWSER_PROFILE_MIGRATION_DISK_SPACE_LOW', 'managed browser profile migration has insufficient free space');
    }
  }

  _paths(contextId) {
    const component = safeContextComponent(contextId);
    return {
      target: path.join(this.v2Root, component),
      marker: path.join(this.markerRoot, `${component}.json`),
      lock: path.join(this.markerRoot, `${component}.lock`),
    };
  }

  _classify(record) {
    if (record?.mode === 'external') return 'external';
    const profileDir = path.resolve(String(record?.profileDir || ''));
    if (inside(this.v2Root, profileDir)) return 'v2';
    if (inside(this.legacyRoot, profileDir)) return 'legacy';
    throw migrationError('BROWSER_PROFILE_PATH_INVALID', 'managed browser profile is outside CTM storage', 500, false);
  }

  async _readJson(filePath) {
    try { return JSON.parse(await this.fs.readFile(filePath, 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return null;
      return null;
    }
  }

  async _acquireLock(lockPath) {
    await this.fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    const deadline = this.now() + this.lockTimeoutMs;
    while (this.now() <= deadline) {
      let handle;
      try {
        handle = await this.fs.open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAtMs: this.now() }));
        await handle.sync();
        return async () => {
          await closeHandle(handle);
          try {
            await unlinkIfExists(this.fs, lockPath);
          } catch (error) {
            this.logger?.warn?.(`[browser-profile-migration] lock cleanup failed (${String(error?.code || 'unknown')})`);
          }
        };
      } catch (error) {
        await closeHandle(handle);
        if (error?.code !== 'EEXIST') throw error;
        const owner = await this._readJson(lockPath);
        let alive = true;
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (probe) { alive = probe?.code === 'EPERM'; }
        }
        if (!alive) {
          await unlinkIfExists(this.fs, lockPath);
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    throw migrationError('BROWSER_PROFILE_MIGRATION_BUSY', 'managed browser profile migration is busy');
  }

  async _writeMarker(markerPath, record, phase, extra = {}) {
    const relativeSource = path.relative(this.dataDir, record.profileDir);
    const relativeTarget = path.relative(this.dataDir, this._paths(record.contextId).target);
    await writeJsonAtomic(markerPath, {
      version: 1,
      contextId: record.contextId,
      fromVersion: 1,
      toVersion: PROFILE_FORMAT_VERSION,
      phase,
      source: relativeSource,
      target: relativeTarget,
      rollbackAvailable: true,
      updatedAtMs: this.now(),
      ...extra,
    });
  }

  async _initializeV2(record) {
    await this.fs.mkdir(record.profileDir, { recursive: true, mode: 0o700 });
    const formatPath = path.join(record.profileDir, FORMAT_MARKER);
    const format = await this._readJson(formatPath);
    if (format?.version === PROFILE_FORMAT_VERSION) {
      await validateManagedTree(this.fs, record.profileDir);
      return record;
    }
    if (format) throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile format is unsupported');
    await validateManagedTree(this.fs, record.profileDir);
    await writeJsonAtomic(formatPath, { version: PROFILE_FORMAT_VERSION, createdAtMs: this.now() });
    await validateManagedTree(this.fs, record.profileDir);
    return record;
  }

  async _cutover(record, target) {
    let current = await this.registry.getOwned(record.contextId, record.ctmSessionId);
    if (!current) throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile record is unavailable');
    if (path.resolve(current.profileDir) === path.resolve(target)) return current;
    if (this._classify(current) !== 'legacy') {
      throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile changed during migration');
    }
    try {
      return await this.registry.compareAndPut({ ...current, profileDir: target }, current.recordRevision);
    } catch (error) {
      if (error?.code !== 'BROWSER_RECORD_REVISION_STALE') throw error;
      current = await this.registry.getOwned(record.contextId, record.ctmSessionId);
      if (current && path.resolve(current.profileDir) === path.resolve(target)) return current;
      throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile cutover lost its revision fence');
    }
  }

  async _validateCutoverTarget(record, target) {
    try {
      await validateManagedTree(this.fs, target);
    } catch (cause) {
      try {
        const current = await this.registry.getOwned(record.contextId, record.ctmSessionId);
        if (current && path.resolve(current.profileDir) === path.resolve(target)) {
          await this.registry.compareAndPut({ ...current, profileDir: record.profileDir }, current.recordRevision);
        }
      } catch (rollbackError) {
        this.logger?.warn?.(`[browser-profile-migration] cutover rollback failed (${String(rollbackError?.code || 'unknown')})`);
      }
      throw cause;
    }
  }

  async _ensureProfile(record) {
    const classification = this._classify(record);
    if (classification === 'external') return record;
    if (classification === 'v2') return this._initializeV2(record);
    const paths = this._paths(record.contextId);
    const release = await this._acquireLock(paths.lock);
    let staging = '';
    try {
      const current = await this.registry.getOwned(record.contextId, record.ctmSessionId);
      if (!current) throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile record is unavailable');
      if (this._classify(current) === 'v2') return this._initializeV2(current);
      const existingFormat = await this._readJson(path.join(paths.target, FORMAT_MARKER));
      if (existingFormat?.version === PROFILE_FORMAT_VERSION) {
        const sourceSnapshot = await this._validateSource(current.profileDir);
        await validateManagedTree(this.fs, paths.target);
        assertTreeUnchanged(sourceSnapshot, await this._validateSource(current.profileDir));
        const cutover = await this._cutover(current, paths.target);
        await this._validateCutoverTarget(current, paths.target);
        await this._writeMarker(paths.marker, record, 'cutover');
        return cutover;
      }
      const sourceSnapshot = await this._validateSource(current.profileDir);
      await this._assertCopyCapacity(sourceSnapshot);
      await this._writeMarker(paths.marker, current, 'copying');
      await this.fs.mkdir(this.v2Root, { recursive: true, mode: 0o700 });
      staging = `${paths.target}.staging-${process.pid}-${crypto.randomUUID()}`;
      await this.copyDirectory(current.profileDir, staging);
      assertTreeUnchanged(sourceSnapshot, await this._validateSource(current.profileDir));
      await validateManagedTree(this.fs, staging);
      await writeJsonAtomic(path.join(staging, FORMAT_MARKER), {
        version: PROFILE_FORMAT_VERSION,
        migratedAtMs: this.now(),
        sourceRetained: true,
      });
      await validateManagedTree(this.fs, staging);
      await this.fs.rename(staging, paths.target);
      staging = '';
      await syncDirectory(this.v2Root);
      assertTreeUnchanged(sourceSnapshot, await this._validateSource(current.profileDir));
      await validateManagedTree(this.fs, paths.target);
      const cutover = await this._cutover(current, paths.target);
      await this._validateCutoverTarget(current, paths.target);
      await this._writeMarker(paths.marker, current, 'cutover');
      return cutover;
    } catch (cause) {
      if (staging) {
        try {
          await this.fs.rm(staging, { recursive: true, force: true });
        } catch (cleanupError) {
          this.logger?.warn?.(`[browser-profile-migration] staging cleanup failed (${String(cleanupError?.code || 'unknown')})`);
        }
      }
      try {
        await this._writeMarker(paths.marker, record, 'failed', {
          errorCode: String(cause?.code || 'copy_failed').slice(0, 128),
        });
      } catch (markerError) {
        this.logger?.warn?.(`[browser-profile-migration] failure marker unavailable (${String(markerError?.code || 'unknown')})`);
      }
      if (['BROWSER_PROFILE_PATH_INVALID', 'BROWSER_PROFILE_MIGRATION_BUDGET_EXCEEDED',
        'BROWSER_PROFILE_MIGRATION_DISK_SPACE_LOW'].includes(cause?.code)) throw cause;
      throw migrationError('BROWSER_PROFILE_MIGRATION_UNAVAILABLE', 'managed browser profile migration is unavailable');
    } finally { await release(); }
  }

  ensureProfile(record) {
    const key = String(record?.contextId || '');
    if (this.inflight.has(key)) return this.inflight.get(key);
    const operation = this._ensureProfile(record).finally(() => this.inflight.delete(key));
    this.inflight.set(key, operation);
    return operation;
  }

  async status() {
    const profiles = [];
    for (const record of await this.registry.listAll()) {
      if (record.mode === 'external') continue;
      let status;
      let errorCode = '';
      try {
        const kind = this._classify(record);
        const marker = kind === 'v2' ? null : await this._readJson(this._paths(record.contextId).marker);
        status = kind === 'v2' ? 'ready' : (marker?.phase || 'pending');
        errorCode = status === 'failed' ? String(marker?.errorCode || '') : '';
      } catch (error) { status = error.code === 'BROWSER_PROFILE_PATH_INVALID' ? 'invalid' : 'unavailable'; }
      profiles.push({ contextId: record.contextId, status, fromVersion: status === 'ready' ? 2 : 1,
        toVersion: PROFILE_FORMAT_VERSION, ...(errorCode ? { errorCode } : {}) });
    }
    return { version: PROFILE_FORMAT_VERSION, profiles };
  }

  async run({ dryRun = false, retry = false } = {}) {
    const before = await this.status();
    if (dryRun) return before;
    const profiles = [];
    for (const summary of before.profiles) {
      const record = (await this.registry.listAll()).find((row) => row.contextId === summary.contextId);
      if (!record) continue;
      if (summary.status === 'ready') { profiles.push(summary); continue; }
      if (summary.status === 'failed' && !retry) { profiles.push(summary); continue; }
      try {
        await this.ensureProfile(record);
        profiles.push({ ...summary, status: 'migrated' });
      } catch (error) {
        profiles.push({ ...summary, status: 'failed', errorCode: String(error?.code || 'migration_failed') });
      }
    }
    return { version: PROFILE_FORMAT_VERSION, profiles };
  }

  startBackground() {
    const operation = this.run({ retry: true }).catch((error) => {
      this.logger?.warn?.(`[browser-profile-migration] background migration unavailable (${String(error?.code || 'unknown')})`);
      return { version: PROFILE_FORMAT_VERSION, profiles: [], unavailable: true };
    });
    return operation;
  }
}

module.exports = {
  ManagedBrowserProfileMigration,
  PROFILE_FORMAT_VERSION,
  FORMAT_MARKER,
  DEFAULT_MAX_SOURCE_BYTES,
  DEFAULT_MAX_FILE_COUNT,
  DEFAULT_MIN_FREE_BYTES,
};
