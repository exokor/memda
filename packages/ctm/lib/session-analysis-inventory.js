'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INVENTORY_SCHEMA_VERSION = 1;
const INVENTORY_PREFIX = 'session-analysis-inventory-';
const MAX_INVENTORY_BYTES = 16 * 1024 * 1024;
const MAX_INVENTORY_IDS = 100_000;
const MAX_INVENTORY_ID_CHARS = 240;
const INVENTORY_TTL_MS = 60 * 60_000;

function _inventoryError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function _validateCurrentSessionIds(value) {
  if (!Array.isArray(value) || value.length > MAX_INVENTORY_IDS) {
    throw _inventoryError(
      `session analysis inventory must contain at most ${MAX_INVENTORY_IDS} IDs`,
      value?.length > MAX_INVENTORY_IDS
        ? 'CTM_ANALYSIS_INVENTORY_TOO_LARGE'
        : 'CTM_ANALYSIS_INVENTORY_INVALID',
    );
  }
  const seen = new Set();
  for (const sessionId of value) {
    if (typeof sessionId !== 'string'
        || sessionId.trim().length === 0
        || sessionId.length > MAX_INVENTORY_ID_CHARS
        || seen.has(sessionId)) {
      throw _inventoryError(
        `session analysis inventory contains an invalid or duplicate ID (max ${MAX_INVENTORY_ID_CHARS} characters)`,
        'CTM_ANALYSIS_INVENTORY_INVALID',
      );
    }
    seen.add(sessionId);
  }
  return value;
}

async function _pruneExpiredArtifacts(artifactDir, now) {
  let entries;
  try {
    entries = await fs.promises.readdir(artifactDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  await Promise.all(entries.filter((entry) => (
    entry.isFile() && entry.name.startsWith(INVENTORY_PREFIX)
  )).map(async (entry) => {
    const filePath = path.join(artifactDir, entry.name);
    let stat;
    try { stat = await fs.promises.stat(filePath); }
    catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (now - stat.mtimeMs <= INVENTORY_TTL_MS) return;
    try { await fs.promises.unlink(filePath); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }));
}

async function persistSessionAnalysisInventory({ artifactDir, currentSessionIds, generation = 0, now = Date.now() }) {
  const ids = _validateCurrentSessionIds(currentSessionIds);
  const payload = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    generation: Math.max(0, Math.trunc(Number(generation) || 0)),
    complete: true,
    currentSessionIds: ids,
  };
  const body = Buffer.from(`${JSON.stringify(payload)}\n`);
  if (body.length > MAX_INVENTORY_BYTES) {
    throw _inventoryError(
      `session analysis inventory exceeds ${MAX_INVENTORY_BYTES} bytes`,
      'CTM_ANALYSIS_INVENTORY_TOO_LARGE',
    );
  }
  const directory = path.resolve(String(artifactDir || ''));
  if (!directory || directory === path.parse(directory).root) {
    throw _inventoryError('session analysis inventory directory is invalid', 'CTM_ANALYSIS_INVENTORY_PATH_INVALID');
  }
  await fs.promises.mkdir(directory, { recursive: true });
  await _pruneExpiredArtifacts(directory, Number(now) || Date.now());
  const name = `${INVENTORY_PREFIX}${payload.generation}-${process.pid}-${crypto.randomUUID()}.json`;
  const finalPath = path.join(directory, name);
  const temporaryPath = `${finalPath}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, body, { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(temporaryPath, finalPath);
  } catch (error) {
    try { await fs.promises.unlink(temporaryPath); }
    catch (cleanupError) { if (cleanupError?.code !== 'ENOENT') error.cleanupError = cleanupError; }
    throw error;
  }
  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    path: finalPath,
    count: ids.length,
    generation: payload.generation,
    byteLength: body.length,
    complete: true,
  };
}

function _validatedArtifactPath(descriptor, artifactDir) {
  const expectedDir = path.resolve(String(artifactDir || ''));
  const artifactPath = path.resolve(String(descriptor?.path || ''));
  if (!expectedDir || expectedDir === path.parse(expectedDir).root
      || path.dirname(artifactPath) !== expectedDir
      || !path.basename(artifactPath).startsWith(INVENTORY_PREFIX)) {
    throw _inventoryError('session analysis inventory path is outside its owner directory', 'CTM_ANALYSIS_INVENTORY_PATH_INVALID');
  }
  return artifactPath;
}

async function loadSessionAnalysisInventoryArtifact(descriptor, { artifactDir } = {}) {
  if (descriptor?.complete !== true) {
    throw _inventoryError(
      'session analysis inventory is not marked complete',
      'CTM_ANALYSIS_INVENTORY_INCOMPLETE',
    );
  }
  const artifactPath = _validatedArtifactPath(descriptor, artifactDir);
  if (descriptor.schemaVersion !== INVENTORY_SCHEMA_VERSION
      || !Number.isSafeInteger(descriptor.count)
      || descriptor.count < 0
      || descriptor.count > MAX_INVENTORY_IDS
      || !Number.isSafeInteger(descriptor.generation)
      || descriptor.generation < 0
      || !Number.isSafeInteger(descriptor.byteLength)
      || descriptor.byteLength <= 0
      || descriptor.byteLength > MAX_INVENTORY_BYTES) {
    throw _inventoryError('session analysis inventory descriptor is invalid', 'CTM_ANALYSIS_INVENTORY_INVALID');
  }
  const handle = await fs.promises.open(artifactPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INVENTORY_BYTES) {
      throw _inventoryError('session analysis inventory file has an invalid size', 'CTM_ANALYSIS_INVENTORY_TOO_LARGE');
    }
    if (stat.size !== descriptor.byteLength) {
      throw _inventoryError('session analysis inventory descriptor size mismatch', 'CTM_ANALYSIS_INVENTORY_INVALID');
    }
    const buffer = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length) {
      throw _inventoryError('session analysis inventory changed during read', 'CTM_ANALYSIS_INVENTORY_CHANGED');
    }
    const parsed = JSON.parse(buffer.toString('utf8'));
    if (parsed?.schemaVersion !== INVENTORY_SCHEMA_VERSION
        || parsed.complete !== true
        || !Number.isSafeInteger(parsed.generation)
        || parsed.generation < 0
        || !Array.isArray(parsed.currentSessionIds)
        || parsed.generation !== descriptor.generation
        || parsed.currentSessionIds.length !== descriptor.count) {
      throw _inventoryError('session analysis inventory descriptor mismatch', 'CTM_ANALYSIS_INVENTORY_INVALID');
    }
    return _validateCurrentSessionIds(parsed.currentSessionIds);
  } finally {
    await handle.close();
  }
}

async function removeSessionAnalysisInventoryArtifact(descriptor, { artifactDir } = {}) {
  const artifactPath = _validatedArtifactPath(descriptor, artifactDir);
  try { await fs.promises.unlink(artifactPath); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

module.exports = {
  INVENTORY_SCHEMA_VERSION,
  MAX_INVENTORY_BYTES,
  MAX_INVENTORY_ID_CHARS,
  MAX_INVENTORY_IDS,
  loadSessionAnalysisInventoryArtifact,
  persistSessionAnalysisInventory,
  removeSessionAnalysisInventoryArtifact,
};
