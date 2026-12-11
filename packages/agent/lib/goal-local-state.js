'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_LOCAL_STATE_BYTES = 1024 * 1024;
const READ_BUFFER_BYTES = MAX_LOCAL_STATE_BYTES + 1;

function stateError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function invalidPath(message = 'local target path is unsafe') {
  return stateError('MEMDA_GOAL_LOCAL_STATE_UNSAFE', message);
}

function normalizeRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 512
      || relativePath.includes('\0') || relativePath.includes('\uFFFD')) {
    throw invalidPath();
  }
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || path.posix.isAbsolute(normalized)) {
    throw invalidPath();
  }
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw invalidPath();
  return { path: parts.join('/'), parts };
}

function insideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function statIdentity(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function sameIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function sameNodeIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

async function resolveLocalProjectRoot(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot || projectRoot.length > 2_048
      || projectRoot.includes('\0') || projectRoot.includes('\uFFFD')
      || /^[A-Za-z]:[\\/]/.test(projectRoot) || !path.isAbsolute(projectRoot)) {
    throw invalidPath('local project root must be an absolute physical directory');
  }
  let physicalRoot;
  try {
    physicalRoot = await fs.realpath(projectRoot);
  } catch {
    throw invalidPath('local project root is unavailable');
  }
  let stat;
  try {
    stat = await fs.stat(physicalRoot, { bigint: true });
  } catch {
    throw invalidPath('local project root is unavailable');
  }
  if (!stat.isDirectory() || path.resolve(physicalRoot) !== physicalRoot) {
    throw invalidPath('local project root is not a canonical directory');
  }
  return physicalRoot;
}

function localRelativePath(projectRoot, targetPath) {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) throw invalidPath();
  const resolved = path.resolve(targetPath);
  if (!insideRoot(projectRoot, resolved)) throw invalidPath('local target is outside the project root');
  const relative = path.relative(projectRoot, resolved).split(path.sep).join('/');
  return normalizeRelativePath(relative).path;
}

async function inspectParents(projectRoot, parts) {
  let current = projectRoot;
  const identities = [];
  const rootStat = await fs.lstat(projectRoot, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw invalidPath('local project root changed');
  identities.push({ path: projectRoot, identity: statIdentity(rootStat), directory: true });
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return { identities, firstMissingPath: current };
      throw error;
    }
    if (stat.isSymbolicLink()) throw invalidPath('local target contains a symbolic link');
    if (!stat.isDirectory()) throw invalidPath('local target parent is not a directory');
    const physical = await fs.realpath(current);
    if (physical !== current) throw invalidPath('local target parent is not physically canonical');
    identities.push({ path: current, identity: statIdentity(stat), directory: true });
  }
  return { identities, firstMissingPath: null };
}

async function recheckParents(identities) {
  for (const entry of identities) {
    let current;
    try {
      current = await fs.lstat(entry.path, { bigint: true });
    } catch {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target path changed during observation');
    }
    if (current.isSymbolicLink() || (entry.directory
      ? !current.isDirectory() || !sameNodeIdentity(entry.identity, statIdentity(current))
      : !sameIdentity(entry.identity, statIdentity(current)))) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target path changed during observation');
    }
    let physical;
    try {
      physical = await fs.realpath(entry.path);
    } catch {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target path changed during observation');
    }
    if (physical !== entry.path) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target path changed during observation');
    }
  }
}

async function readLocalFileState(projectRoot, relativePath) {
  const physicalRoot = await resolveLocalProjectRoot(projectRoot);
  const normalized = normalizeRelativePath(relativePath);
  const targetPath = path.resolve(physicalRoot, ...normalized.parts);
  if (!insideRoot(physicalRoot, targetPath)) throw invalidPath('local target is outside the project root');
  const parentParts = normalized.parts.slice(0, -1);
  const parentState = await inspectParents(physicalRoot, parentParts);
  if (parentState.firstMissingPath) {
    await recheckParents(parentState.identities);
    try {
      await fs.lstat(parentState.firstMissingPath, { bigint: true });
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target parent appeared during observation');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return { exists: false, digest: null };
  }
  let targetStat;
  try {
    targetStat = await fs.lstat(targetPath, { bigint: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await recheckParents(parentState.identities);
    try {
      await fs.lstat(targetPath, { bigint: true });
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target appeared during observation');
    } catch (recheckError) {
      if (recheckError?.code !== 'ENOENT') throw recheckError;
    }
    return { exists: false, digest: null };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) throw invalidPath('local target must be a regular non-symbolic file');
  if (targetStat.size > BigInt(MAX_LOCAL_STATE_BYTES)) {
    throw stateError('MEMDA_GOAL_LOCAL_STATE_TOO_LARGE', 'local target exceeds the 1 MiB observation limit');
  }

  const noFollow = constants.O_NOFOLLOW || 0;
  let handle;
  try {
    handle = await fs.open(targetPath, constants.O_RDONLY | noFollow);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ELOOP') {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target changed before observation');
    }
    throw error;
  }

  try {
    const beforeStat = await handle.stat({ bigint: true });
    if (!beforeStat.isFile() || !sameIdentity(statIdentity(targetStat), statIdentity(beforeStat))) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target changed before observation');
    }
    const knownSize = Number(targetStat.size);
    const buffer = Buffer.alloc(Math.min(READ_BUFFER_BYTES, knownSize + 1));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > MAX_LOCAL_STATE_BYTES) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_TOO_LARGE', 'local target grew beyond the 1 MiB observation limit');
    }
    const afterStat = await handle.stat({ bigint: true });
    if (!sameIdentity(statIdentity(beforeStat), statIdentity(afterStat)) || BigInt(bytesRead) !== afterStat.size) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target changed during observation');
    }
    const currentPathStat = await fs.lstat(targetPath, { bigint: true });
    if (currentPathStat.isSymbolicLink() || !sameIdentity(statIdentity(afterStat), statIdentity(currentPathStat))) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target was replaced during observation');
    }
    const physicalTarget = await fs.realpath(targetPath);
    if (physicalTarget !== targetPath) {
      throw stateError('MEMDA_GOAL_LOCAL_STATE_CHANGED', 'local target path changed during observation');
    }
    await recheckParents(parentState.identities);
    const digest = crypto.createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
    return { exists: true, digest };
  } finally {
    await handle.close();
  }
}

module.exports = {
  MAX_LOCAL_STATE_BYTES,
  localRelativePath,
  readLocalFileState,
  resolveLocalProjectRoot,
};
