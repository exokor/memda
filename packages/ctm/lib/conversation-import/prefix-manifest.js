'use strict';

const crypto = require('node:crypto');
const transcriptSource = require('../transcript-source');

const MANIFEST_PREFIX = 'full-manifest-v1:';
const PROGRESS_PREFIX = 'full-progress-v1:';
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function encode(prefix, value) {
  return `${prefix}${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
}

function decode(prefix, value) {
  if (!String(value || '').startsWith(prefix)) return null;
  try { return JSON.parse(Buffer.from(String(value).slice(prefix.length), 'base64url').toString('utf8')); }
  catch { return null; }
}

function manifestRoot(offset, chunks, receipt = null) {
  const hash = crypto.createHash('sha256');
  hash.update('ctm-prefix-manifest-v1\0');
  hash.update(String(offset));
  hash.update('\0');
  hash.update(JSON.stringify(receipt));
  for (const chunk of chunks) {
    hash.update('\0');
    hash.update(String(chunk.length));
    hash.update(':');
    hash.update(chunk.sha256);
  }
  return hash.digest('hex');
}

function createManifestGuard(offset, chunks, receipt = null) {
  return encode(MANIFEST_PREFIX, {
    version: 1,
    offset: Number(offset),
    chunks: chunks.map(({ length, sha256 }) => ({ length: Number(length), sha256: String(sha256) })),
    receipt,
    root: manifestRoot(offset, chunks, receipt),
  });
}

function parseManifestGuard(guard) {
  const value = decode(MANIFEST_PREFIX, guard);
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.offset) || value.offset < 0
      || !Array.isArray(value.chunks) || value.chunks.some((chunk) => (
        !Number.isSafeInteger(chunk.length) || chunk.length <= 0 || chunk.length > DEFAULT_CHUNK_BYTES
        || !/^[a-f0-9]{64}$/.test(String(chunk.sha256 || ''))
      ))) return null;
  if (value.chunks.reduce((sum, chunk) => sum + chunk.length, 0) !== value.offset
      || value.root !== manifestRoot(value.offset, value.chunks, value.receipt ?? null)) return null;
  return { offset: value.offset, chunks: value.chunks, root: value.root, receipt: value.receipt ?? null };
}

function sourceFence(stat) {
  return {
    state: String(stat.state || ''), size: Number(stat.size || 0), mtimeMs: Number(stat.mtimeMs || 0),
    dev: String(stat.dev ?? ''), ino: String(stat.ino ?? ''), sha256: String(stat.sha256 || ''),
  };
}

function sameFence(left, right) {
  return left.state === right.state && left.size === right.size && left.mtimeMs === right.mtimeMs
    && left.dev === right.dev && left.ino === right.ino && left.sha256 === right.sha256;
}

function progressFromGuard(value) {
  return decode(PROGRESS_PREFIX, value);
}

function resumablePrefixGuard(filePath, targetOffset, metrics = null, options = {}) {
  const target = Math.max(0, Math.floor(Number(targetOffset || 0)));
  const requestedBudget = Math.max(1, Math.floor(Number(options.maxBytes || DEFAULT_CHUNK_BYTES)));
  let progress = progressFromGuard(options.progress);
  const before = transcriptSource.statTranscriptSync(filePath);
  if (!before.exists || target > Number(before.size || 0)) {
    throw codedError('CTM_CURSOR_PREFIX_UNAVAILABLE', 'transcript cursor prefix is unavailable');
  }
  const fence = sourceFence(before);
  if (!progress) {
    const base = options.baseGuard ? parseManifestGuard(options.baseGuard) : null;
    if (options.baseGuard && !base) throw codedError('CTM_CURSOR_PREFIX_UNAVAILABLE', 'base cursor manifest is invalid');
    if (base && Number(options.baseOffset) !== base.offset) throw codedError('CTM_CURSOR_PREFIX_CHANGED', 'base cursor manifest offset changed');
    progress = {
      version: 1, targetOffset: target, baseGuard: String(options.baseGuard || ''), baseOffset: Number(options.baseOffset || 0),
      fence, nextOffset: 0, verifyIndex: 0, chunks: base ? base.chunks.slice() : [],
      baseChunkCount: base ? base.chunks.length : 0,
      context: options.context || {},
    };
  } else if (progress.version !== 1 || progress.targetOffset !== target || !sameFence(progress.fence, fence)) {
    throw codedError('CTM_CURSOR_PREFIX_CHANGED', 'transcript changed during resumable prefix verification');
  }

  const largestBaseChunk = progress.chunks.slice(0, progress.baseChunkCount).reduce((largest, chunk) => Math.max(largest, chunk.length), 0);
  const budget = Math.min(DEFAULT_CHUNK_BYTES, Math.max(requestedBudget, largestBaseChunk));
  let remaining = budget;
  let bytesRead = 0;
  let readCalls = 0;
  const readSegment = (length, expected = null) => {
    const bytes = transcriptSource.readTranscriptRangeSync(filePath, progress.nextOffset, progress.nextOffset + length);
    if (bytes.length !== length) throw codedError('CTM_CURSOR_PREFIX_SHORT_READ', 'transcript cursor prefix ended before the committed offset');
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    if (expected && digest !== expected.sha256) throw codedError('CTM_CURSOR_PREFIX_CHANGED', 'transcript cursor prefix no longer matches its manifest');
    if (!expected) progress.chunks.push({ length, sha256: digest });
    progress.nextOffset += length;
    bytesRead += length;
    readCalls += 1;
    remaining -= length;
  };
  while (progress.verifyIndex < progress.baseChunkCount && remaining > 0) {
    if (options.deadline && Date.now() >= Number(options.deadline)) break;
    const expected = progress.chunks[progress.verifyIndex];
    if (expected.length > remaining) break;
    readSegment(expected.length, expected);
    progress.verifyIndex += 1;
  }
  while (progress.verifyIndex >= progress.baseChunkCount && progress.nextOffset < target && remaining > 0) {
    if (options.deadline && Date.now() >= Number(options.deadline)) break;
    const length = Math.min(DEFAULT_CHUNK_BYTES, target - progress.nextOffset, remaining);
    readSegment(length);
  }
  const after = transcriptSource.statTranscriptSync(filePath);
  if (!after.exists || !sameFence(progress.fence, sourceFence(after))) {
    throw codedError('CTM_CURSOR_PREFIX_CHANGED', 'transcript changed while verifying its consumed prefix');
  }
  if (metrics) {
    metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytesRead;
    metrics.fullPrefixBytesRead = Number(metrics.fullPrefixBytesRead || 0) + bytesRead;
    metrics.guard_bytes_read = Number(metrics.guard_bytes_read || 0) + bytesRead;
    metrics.full_prefix_bytes_read = Number(metrics.full_prefix_bytes_read || 0) + bytesRead;
    metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + readCalls;
  }
  if (progress.nextOffset < target) return { status: 'pending', progress: encode(PROGRESS_PREFIX, progress), bytesRead, context: progress.context };
  const baseManifest = progress.baseGuard ? parseManifestGuard(progress.baseGuard) : null;
  const receipt = baseManifest && target === progress.baseOffset ? baseManifest.receipt : null;
  const guard = createManifestGuard(target, progress.chunks, receipt);
  if (progress.baseGuard && target === progress.baseOffset && guard !== progress.baseGuard) {
    throw codedError('CTM_CURSOR_PREFIX_CHANGED', 'transcript cursor manifest does not match the consumed prefix');
  }
  return { status: 'complete', guard, progress: '', bytesRead, fence: progress.fence, context: progress.context };
}

function bindManifestReceipt(guard, receipt) {
  const manifest = parseManifestGuard(guard);
  if (!manifest) return '';
  return createManifestGuard(manifest.offset, manifest.chunks, receipt);
}

module.exports = {
  DEFAULT_CHUNK_BYTES,
  bindManifestReceipt,
  MANIFEST_PREFIX,
  PROGRESS_PREFIX,
  createManifestGuard,
  parseManifestGuard,
  progressFromGuard,
  resumablePrefixGuard,
};
