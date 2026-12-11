'use strict';

const fs = require('node:fs');
const path = require('node:path');

const AUTHORITY_REASON_TAGS = Object.freeze([
  'routing-read-failed',
  'routing-state-invalid',
  'core-path-unavailable',
  'core-handle-unavailable',
  'path-mismatch',
]);
const FLIPPED_OWNER_AUTH_BASES = new Set();

function authorityUnavailable(reason = 'core-handle-unavailable') {
  const tag = AUTHORITY_REASON_TAGS.includes(reason) ? reason : 'core-handle-unavailable';
  const error = new Error(`Owner authentication database authority is unavailable [${tag}]`);
  error.code = 'CTM_OWNER_AUTHORITY_UNAVAILABLE';
  error.ownerAuthReason = tag;
  return error;
}

function ownerAuthBaseDbPath(payload = {}) {
  const baseDbPath = Object.prototype.hasOwnProperty.call(payload, 'baseDbPath')
    ? payload.baseDbPath
    : payload.dbPath;
  if (typeof baseDbPath !== 'string' || !baseDbPath.trim()) {
    throw authorityUnavailable('core-path-unavailable');
  }
  return baseDbPath;
}

async function physicalDatabaseFileIdentity(databaseFilePath) {
  if (typeof databaseFilePath !== 'string' || !databaseFilePath) {
    throw authorityUnavailable('core-path-unavailable');
  }
  try {
    const canonicalDatabaseFilePath = await fs.promises.realpath(databaseFilePath);
    const stat = await fs.promises.stat(databaseFilePath, { bigint: true });
    if (!stat.isFile()) throw authorityUnavailable('core-path-unavailable');
    return { canonicalPath: canonicalDatabaseFilePath, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE') throw error;
    throw authorityUnavailable('core-path-unavailable');
  }
}

function samePhysicalDatabaseFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function authoritativeCoreWriteHandle(db) {
  let basePath;
  let baseIdentity;
  let flipped;
  let currentIdentity;
  let baseHandle = null;
  let ownsBaseHandle = false;
  try {
    basePath = String(db?.getBaseDbPath?.() || '');
    if (!basePath) throw authorityUnavailable('core-path-unavailable');
    baseIdentity = await physicalDatabaseFileIdentity(basePath);
    const currentHandle = db.getDb();
    const currentMain = currentHandle.prepare('PRAGMA database_list').all().find((row) => row.name === 'main');
    currentIdentity = await physicalDatabaseFileIdentity(currentMain?.file);
    if (samePhysicalDatabaseFile(currentIdentity, baseIdentity)) {
      baseHandle = currentHandle;
    } else {
      const { loadSqliteDriver } = require('./sqlite-driver');
      const Database = loadSqliteDriver({ source: 'db-owner-owner-auth-routing' });
      baseHandle = new Database(basePath, { readonly: true, fileMustExist: true });
      ownsBaseHandle = true;
      baseHandle.pragma('busy_timeout = 5000');
      baseHandle.pragma('query_only = ON');
    }
    const row = baseHandle.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
    const authorityKey = `${baseIdentity.dev}:${baseIdentity.ino}`;
    if (!row) {
      if (FLIPPED_OWNER_AUTH_BASES.has(authorityKey)) {
        throw authorityUnavailable('path-mismatch');
      }
      flipped = false;
    } else {
      let routeValue;
      try {
        routeValue = JSON.parse(row.value);
      } catch {
        throw authorityUnavailable('routing-state-invalid');
      }
      flipped = routeValue === 'flipped';
      if (!flipped) throw authorityUnavailable('routing-state-invalid');
      FLIPPED_OWNER_AUTH_BASES.add(authorityKey);
    }
  } catch (error) {
    if (error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE') throw error;
    throw authorityUnavailable('routing-read-failed');
  } finally {
    if (ownsBaseHandle && baseHandle) {
      try { baseHandle.close(); } catch { /* expected: release the temporary base authority reader */ }
    }
  }

  let expectedPath;
  let expectedIdentity;
  try {
    const { resolveDomainDbPath } = require('./domain-db-paths');
    expectedPath = resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped });
    expectedIdentity = await physicalDatabaseFileIdentity(expectedPath);
  } catch {
    throw authorityUnavailable('core-path-unavailable');
  }
  if (flipped && samePhysicalDatabaseFile(expectedIdentity, baseIdentity)) {
    throw authorityUnavailable('path-mismatch');
  }
  // The worker's own connection must already be attached to the authoritative
  // file. Opening the core sibling from a base worker would create a second
  // writer outside that domain's queue, so reject before asking getDomainDb().
  if (!samePhysicalDatabaseFile(currentIdentity, expectedIdentity)) {
    throw authorityUnavailable('path-mismatch');
  }

  let handle;
  try {
    handle = db.getDomainDb('core');
  } catch {
    throw authorityUnavailable('core-handle-unavailable');
  }
  if (!handle) throw authorityUnavailable('core-handle-unavailable');

  let main;
  try {
    main = handle.prepare('PRAGMA database_list').all().find((row) => row.name === 'main');
  } catch {
    throw authorityUnavailable('core-path-unavailable');
  }
  let actualIdentity;
  try {
    actualIdentity = await physicalDatabaseFileIdentity(main?.file);
  } catch {
    throw authorityUnavailable('core-path-unavailable');
  }
  if (!samePhysicalDatabaseFile(actualIdentity, expectedIdentity)) {
    throw authorityUnavailable('path-mismatch');
  }
  return handle;
}

async function authoritativeCoreReadHandle({ baseDbPath, baseHandle, flippedBasePaths, coreHandles } = {}) {
  if (typeof baseDbPath !== 'string' || !baseDbPath || !baseHandle
    || !(flippedBasePaths instanceof Set) || !(coreHandles instanceof Map)) {
    throw authorityUnavailable('core-handle-unavailable');
  }
  const authorityKey = path.resolve(baseDbPath);
  let routeRow;
  try {
    routeRow = baseHandle.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
  } catch {
    throw authorityUnavailable('routing-read-failed');
  }
  if (!routeRow) {
    if (flippedBasePaths.has(authorityKey)) throw authorityUnavailable('routing-state-invalid');
    return baseHandle;
  }

  let routing;
  try {
    routing = JSON.parse(routeRow.value);
  } catch {
    throw authorityUnavailable('routing-state-invalid');
  }
  if (routing !== 'flipped') throw authorityUnavailable('routing-state-invalid');
  flippedBasePaths.add(authorityKey);

  let corePath;
  try {
    const { resolveDomainDbPath } = require('./domain-db-paths');
    corePath = resolveDomainDbPath('core', baseDbPath, { splitEnabled: true, flipped: true });
  } catch {
    throw authorityUnavailable('core-path-unavailable');
  }
  if (!corePath) throw authorityUnavailable('core-path-unavailable');
  const baseIdentity = await physicalDatabaseFileIdentity(baseDbPath);
  const coreIdentity = await physicalDatabaseFileIdentity(corePath);
  if (samePhysicalDatabaseFile(baseIdentity, coreIdentity)) throw authorityUnavailable('path-mismatch');

  const key = `${authorityKey}::owner-core`;
  const cached = coreHandles.get(key);
  if (cached && samePhysicalDatabaseFile(cached.identity, coreIdentity)) return cached.handle;
  if (cached) {
    try { cached.handle.close(); } catch { throw authorityUnavailable('core-handle-unavailable'); }
    coreHandles.delete(key);
  }

  let handle = null;
  try {
    const { loadSqliteDriver } = require('./sqlite-driver');
    const Database = loadSqliteDriver({ source: 'read-pool-worker-owner-core' });
    handle = new Database(corePath, { readonly: true, fileMustExist: true });
    handle.pragma('busy_timeout = 5000');
    handle.pragma('query_only = ON');
    const main = handle.prepare('PRAGMA database_list').all().find((row) => row.name === 'main');
    const openedIdentity = await physicalDatabaseFileIdentity(main?.file);
    if (!samePhysicalDatabaseFile(coreIdentity, openedIdentity)) {
      throw authorityUnavailable('path-mismatch');
    }
    coreHandles.set(key, { handle, identity: openedIdentity });
    return handle;
  } catch (error) {
    try { handle?.close(); } catch { /* expected: release a partially opened core reader */ }
    if (error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE') throw error;
    throw authorityUnavailable('core-handle-unavailable');
  }
}

async function runOwnerAuthMutation(db, action, args) {
  const handle = await authoritativeCoreWriteHandle(db);
  return require('./owner-auth-store').runOwnerAuthMutation(handle, action, args);
}

module.exports = {
  authorityUnavailable,
  authoritativeCoreReadHandle,
  authoritativeCoreWriteHandle,
  ownerAuthBaseDbPath,
  physicalDatabaseFileIdentity,
  runOwnerAuthMutation,
  samePhysicalDatabaseFile,
};
