'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SCHEMA_VERSION = 1;
const DEFAULT_RETENTION_DAYS = 30;
const SECRET_KEY = /(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|password|passwd|secret|credential|private[_-]?key)/i;
const SECRET_VALUE = /(?:bearer\s+[a-z0-9._~+\/-]{8,}|sk-[a-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/ig;

function _redact(value, key = '', seen = new WeakSet()) {
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => _redact(item, '', seen));
  const result = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    result[childKey] = _redact(childValue, childKey, seen);
  }
  return result;
}

function _safeSegment(value, fallback) {
  const clean = String(value || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  return clean || fallback;
}

function writeTrajectoryArtifact({
  enabled = false,
  root,
  provider,
  runId,
  events,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  capturePolicy = 'training-eval-opt-in',
} = {}) {
  if (!enabled) return { result: 'disabled' };
  const targetRoot = path.resolve(String(root || ''));
  if (!root || targetRoot === path.parse(targetRoot).root) throw new TypeError('a dedicated artifact root is required');
  const timestamp = Number(nowMs);
  const days = Number(retentionDays);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !Number.isFinite(days) || days <= 0) {
    throw new TypeError('invalid artifact retention or timestamp');
  }
  if (!Array.isArray(events) || events.length === 0) throw new TypeError('events must be a non-empty array');

  fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(targetRoot, 0o700);
  const artifactId = crypto.randomUUID();
  const stem = `${_safeSegment(provider, 'unknown')}-${_safeSegment(runId, 'run')}-${artifactId}`;
  const dataName = `${stem}.jsonl.gz`;
  const manifestName = `${stem}.manifest.json`;
  const dataPath = path.join(targetRoot, dataName);
  const manifestPath = path.join(targetRoot, manifestName);
  const body = events.map((event) => JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    capturedAtMs: timestamp,
    event: _redact(event),
  })).join('\n') + '\n';
  const compressed = zlib.gzipSync(Buffer.from(body), { level: zlib.constants.Z_BEST_SPEED });
  fs.writeFileSync(dataPath, compressed, { mode: 0o600, flag: 'wx' });
  const manifest = {
    artifactId,
    schemaVersion: SCHEMA_VERSION,
    provider: _safeSegment(provider, 'unknown'),
    runId: _safeSegment(runId, 'run'),
    capturePolicy,
    createdAtMs: timestamp,
    expiresAtMs: timestamp + Math.round(days * 86_400_000),
    eventCount: events.length,
    encoding: 'jsonl+gzip',
    dataFile: dataName,
    sha256: crypto.createHash('sha256').update(compressed).digest('hex'),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return { result: 'written', artifactId, dataPath, manifestPath, expiresAtMs: manifest.expiresAtMs };
}

function pruneExpiredTrajectoryArtifacts(root, { nowMs = Date.now() } = {}) {
  const targetRoot = path.resolve(String(root || ''));
  if (!root || !fs.existsSync(targetRoot)) return { manifestsRemoved: 0, dataFilesRemoved: 0 };
  let manifestsRemoved = 0;
  let dataFilesRemoved = 0;
  for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.manifest.json')) continue;
    const manifestPath = path.join(targetRoot, entry.name);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
    if (!Number.isFinite(Number(manifest.expiresAtMs)) || Number(manifest.expiresAtMs) > Number(nowMs)) continue;
    const dataName = path.basename(String(manifest.dataFile || ''));
    if (dataName) {
      const dataPath = path.join(targetRoot, dataName);
      if (fs.existsSync(dataPath)) { fs.unlinkSync(dataPath); dataFilesRemoved += 1; }
    }
    fs.unlinkSync(manifestPath);
    manifestsRemoved += 1;
  }
  return { manifestsRemoved, dataFilesRemoved };
}

module.exports = {
  DEFAULT_RETENTION_DAYS,
  SCHEMA_VERSION,
  pruneExpiredTrajectoryArtifacts,
  writeTrajectoryArtifact,
};
