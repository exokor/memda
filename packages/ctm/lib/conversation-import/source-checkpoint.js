'use strict';

const crypto = require('node:crypto');
const MAX_PREFIX_GUARD_BYTES = 256 * 1024 * 1024;
// Anchor guard: identity of a committed prefix from at most two
// 4 KiB windows, computed from content only. No stat field (dev/ino/size/mtime)
// participates, so an append or a reboot can never invalidate a valid cursor.
const ANCHOR_PREFIX = 'anchor-v1:';
const ANCHOR_WINDOW_BYTES = 4096;
const ANCHOR_HEAD_SHA = /^[a-f0-9]{64}$/;
const transcriptSource = require('../transcript-source');
const prefixManifest = require('./prefix-manifest');

function anchorCodedError(code, message) {
  return Object.assign(new Error(message), { code });
}

// The computed { v, offset, headLen, head, tailLen, tail } for a committed prefix: at most two
// 4 KiB reads (empty windows at offset 0), no stat field compared. Shared by the writer
// (cursorAnchorGuard) and the verifier (verifyCursorAnchor) so their definitions cannot drift.
function anchorWindows(filePath, offset, metrics) {
  const end = Math.max(0, Math.floor(Number(offset || 0)));
  if (!Number.isSafeInteger(end)) {
    throw anchorCodedError('CTM_CURSOR_PREFIX_UNAVAILABLE', 'transcript cursor offset is not a safe integer');
  }
  const stat = transcriptSource.statTranscriptSync(filePath);
  if (!stat.exists || end > Number(stat.size || 0)) {
    throw anchorCodedError('CTM_CURSOR_PREFIX_UNAVAILABLE', 'transcript cursor prefix is unavailable');
  }
  const window = Math.min(end, ANCHOR_WINDOW_BYTES);
  const digest = (start, length) => {
    if (!length) return '';
    const bytes = transcriptSource.readTranscriptRangeSync(filePath, start, start + length);
    if (metrics) {
      metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytes.length;
      metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
    }
    if (bytes.length !== length) {
      throw anchorCodedError('CTM_CURSOR_PREFIX_SHORT_READ', 'transcript cursor prefix ended before the committed offset');
    }
    return crypto.createHash('sha256').update(bytes).digest('hex');
  };
  return {
    v: 1,
    offset: end,
    headLen: window,
    head: digest(0, window),
    tailLen: window,
    tail: digest(end - window, window),
  };
}

/**
 * The O(1) anchor guard for a consumed prefix: `anchor-v1:` + base64url(JSON) holding
 * offset, headLen = tailLen = min(offset, ANCHOR_WINDOW_BYTES), and the sha256 hex of
 * [0, headLen) and [offset - tailLen, offset). Offset 0 reads nothing.
 * Throws CTM_CURSOR_PREFIX_UNAVAILABLE when the file is missing or shorter than offset,
 * CTM_CURSOR_PREFIX_SHORT_READ when a window read comes back short.
 */
function cursorAnchorGuard(filePath, offset, metrics = null) {
  const value = anchorWindows(filePath, offset, metrics);
  return `${ANCHOR_PREFIX}${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
}

/**
 * Parse an anchor guard back into { offset, headLen, head, tailLen, tail }, or null for
 * any non-anchor-v1 or malformed value (bad version, non-safe-integer offset/lengths,
 * lengths that are not exactly min(offset, 4096), or a digest that is not 64 hex chars
 * when the window is non-empty).
 */
function parseAnchorGuard(guard) {
  const text = String(guard || '');
  if (!text.startsWith(ANCHOR_PREFIX)) return null;
  let value = null;
  try { value = JSON.parse(Buffer.from(text.slice(ANCHOR_PREFIX.length), 'base64url').toString('utf8')); }
  catch { return null; }
  if (!value || typeof value !== 'object' || value.v !== 1) return null;
  if (!Number.isSafeInteger(value.offset) || value.offset < 0) return null;
  const expected = Math.min(value.offset, ANCHOR_WINDOW_BYTES);
  if (!Number.isSafeInteger(value.headLen) || value.headLen !== expected) return null;
  if (!Number.isSafeInteger(value.tailLen) || value.tailLen !== expected) return null;
  for (const key of ['head', 'tail']) {
    const digest = String(value[key] ?? '');
    if (expected === 0 ? digest !== '' : !ANCHOR_HEAD_SHA.test(digest)) return null;
  }
  return {
    offset: value.offset, headLen: value.headLen, head: String(value.head),
    tailLen: value.tailLen, tail: String(value.tail),
  };
}

/**
 * True iff the guard parses, its offset equals the caller's offset, the file exists at
 * least that large, and both stored windows re-hash equal. Never throws for
 * UNAVAILABLE/SHORT_READ (returns false); anything else propagates.
 */
function verifyCursorAnchor(filePath, offset, guard, metrics = null) {
  const parsed = parseAnchorGuard(guard);
  if (!parsed || parsed.offset !== Math.max(0, Math.floor(Number(offset || 0)))) return false;
  try {
    const live = anchorWindows(filePath, parsed.offset, metrics);
    return live.head === parsed.head && live.tail === parsed.tail;
  } catch (error) {
    if (['CTM_CURSOR_PREFIX_UNAVAILABLE', 'CTM_CURSOR_PREFIX_SHORT_READ'].includes(error?.code)) return false;
    throw error;
  }
}

// Identity is the inode only. st_dev changes across a reboot and must
// not invalidate a verified cursor; an empty stored ino still means "unknown -> true".
function sameFileIdentity(row, stat) {
  if (!row) return false;
  if (!row.ino) return true;
  return String(row.ino) === String(stat.ino ?? '');
}

function sourceHeadFingerprint(filePath, stat, metrics = null) {
  const size = Math.max(0, Number(stat?.size || 0));
  if (size === 0) return crypto.createHash('sha256').update('empty').digest('hex');
  const sampleBytes = Math.min(64 * 1024, size);
  const head = transcriptSource.readTranscriptRangeSync(filePath, 0, sampleBytes);
  const headRead = head.length;
  if (metrics) {
    metrics.prefixBytesRead = Number(metrics.prefixBytesRead || 0) + headRead;
    metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
  }
  const bytes = head.subarray(0, headRead);
  const newline = bytes.indexOf(0x0a);
  const identityBytes = newline >= 0 ? bytes.subarray(0, newline + 1) : bytes;
  return crypto.createHash('sha256').update(identityBytes).digest('hex');
}

function cursorTailGuard(filePath, offset, metrics = null) {
  const end = Math.max(0, Number(offset || 0));
  const length = Math.min(256, end);
  if (!length) return 'empty';
  const buffer = transcriptSource.readTranscriptRangeSync(filePath, end - length, end);
  const bytesRead = buffer.length;
  if (metrics) {
    metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytesRead;
    metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
  }
  return crypto.createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
}

function cursorFullGuard(filePath, offset, metrics = null, options = {}) {
  const end = Math.max(0, Math.floor(Number(offset || 0)));
  const maxBytes = Math.max(0, Number(options.maxBytes ?? MAX_PREFIX_GUARD_BYTES));
  if (end > maxBytes) {
    const error = new Error('transcript consumed prefix exceeds the synchronous verification budget');
    error.code = 'CTM_CURSOR_PREFIX_DEFERRED';
    throw error;
  }
  const before = transcriptSource.statTranscriptSync(filePath);
  if (!before.exists || end > Number(before.size || 0)) {
    const error = new Error('transcript cursor prefix is unavailable');
    error.code = 'CTM_CURSOR_PREFIX_UNAVAILABLE';
    throw error;
  }
  const reader = transcriptSource.openTranscriptReaderSync(filePath);
  if (reader.size < end) {
    const error = new Error('transcript cursor prefix is shorter than the committed offset');
    error.code = 'CTM_CURSOR_PREFIX_SHORT_READ';
    throw error;
  }
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  let position = 0;
  while (position < end) {
    if (options.deadline && Date.now() >= Number(options.deadline)) {
      const error = new Error('transcript consumed prefix verification exceeded its service deadline');
      error.code = 'CTM_CURSOR_PREFIX_DEFERRED';
      throw error;
    }
    const bytesRead = reader.readSync(buffer, 0, Math.min(buffer.length, end - position), position);
    if (!bytesRead) {
      const error = new Error('transcript cursor prefix ended before the committed offset');
      error.code = 'CTM_CURSOR_PREFIX_SHORT_READ';
      throw error;
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (metrics) {
      metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytesRead;
      metrics.fullPrefixBytesRead = Number(metrics.fullPrefixBytesRead || 0) + bytesRead;
      metrics.guard_bytes_read = Number(metrics.guard_bytes_read || 0) + bytesRead;
      metrics.full_prefix_bytes_read = Number(metrics.full_prefix_bytes_read || 0) + bytesRead;
      metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
    }
  }
  const after = transcriptSource.statTranscriptSync(filePath);
  const identityChanged = before.state === 'plain'
    ? String(after.dev) !== String(before.dev) || String(after.ino) !== String(before.ino)
    : String(after.sha256 || '') !== String(before.sha256 || '');
  if (!after.exists || after.state !== before.state || Number(after.size) !== Number(before.size)
    || Number(after.mtimeMs) !== Number(before.mtimeMs) || identityChanged) {
    const error = new Error('transcript changed while verifying its consumed prefix');
    error.code = 'CTM_CURSOR_PREFIX_CHANGED';
    throw error;
  }
  return `full-${hash.digest('hex')}`;
}

function resolveMemberFingerprint({ filePath, stat, cursorRow, member, parserVersion, metrics }) {
  let guardMatches = false;
  let guardDisposition = 'missing-guard';
  try {
    const guard = String(cursorRow?.cursor_guard || '');
    guardMatches = guard.startsWith('full-')
      ? (prefixManifest.parseManifestGuard(guard)
        ? cursorManifestGuard(filePath, guard, metrics) === guard
        : cursorFullGuard(filePath, Number(cursorRow.offset || 0), metrics) === guard)
      : !!guard && cursorTailGuard(filePath, Number(cursorRow.offset || 0), metrics) === guard;
    guardDisposition = guardMatches ? 'verified' : 'mismatch';
  } catch (error) {
    const expectedReadErrors = new Set([
      'CTM_CURSOR_PREFIX_DEFERRED',
      'CTM_CURSOR_PREFIX_UNAVAILABLE',
      'CTM_CURSOR_PREFIX_SHORT_READ',
      'CTM_CURSOR_PREFIX_CHANGED',
      'ENOENT',
      'ARCHIVE_INDEX_INVALID',
      'ARCHIVE_VERIFY_FAILED',
    ]);
    if (!expectedReadErrors.has(String(error?.code || ''))) throw error;
    guardDisposition = String(error.code);
  }
  const reusable = !!member?.fingerprint
    && !!cursorRow
    && Number(cursorRow.parser_version || 0) === Number(parserVersion || 0)
    && sameFileIdentity(cursorRow, stat)
    && Number(stat?.size || 0) >= Number(cursorRow.offset || 0)
    && guardMatches;
  if (reusable) return { fingerprint: member.fingerprint, enrolled: true, guardDisposition };
  return { fingerprint: sourceHeadFingerprint(filePath, stat, metrics), enrolled: false, guardDisposition };
}

function resolveStartCursor(row, stat, parserVersion, options = {}) {
  const fileSize = Number(stat.size || 0);
  if (!row) {
    return {
      offset: 0, partialLine: '', trimLeadingPartial: false, resetReason: 'cold-full',
    };
  }

  const offset = Math.max(0, Number(row.offset || 0));
  if (Number(row.parser_version || 0) !== Number(parserVersion || 0)) {
    return { offset: 0, partialLine: '', trimLeadingPartial: false, resetReason: 'identity-reset-parser' };
  }
  if (fileSize < offset) {
    return { offset: 0, partialLine: '', trimLeadingPartial: false, resetReason: 'identity-reset-shrunk' };
  }

  const filePath = String(options.filePath || '');
  const storedGuard = String(row.cursor_guard || '');
  // Anchor branch: content-only validation, O(1), no deferral. Placed after
  // the shrink check and before the PROGRESS_PREFIX check; every other branch is unchanged.
  if (storedGuard.startsWith(ANCHOR_PREFIX)) {
    return verifyCursorAnchor(filePath, offset, storedGuard, options.metrics)
      ? {
        offset, partialLine: row.partial_line || '', trimLeadingPartial: false, resetReason: '',
        identityRestamp: false, guardAdopted: false, cursorGuard: storedGuard, anchorVerified: true,
      }
      : { offset: 0, partialLine: '', trimLeadingPartial: false, resetReason: 'identity-reset-anchor-mismatch' };
  }
  if (storedGuard.startsWith(prefixManifest.PROGRESS_PREFIX)) return {
    offset, partialLine: row.partial_line || '', trimLeadingPartial: false,
    resetReason: 'cursor-prefix-verification-progress', deferred: true,
    deferredReason: 'cursor-prefix-verification-in-progress',
  };
  if (offset > 0 && !storedGuard.startsWith('full-')) return {
    offset: 0, partialLine: '', trimLeadingPartial: false, resetReason: 'identity-reset-legacy-prefix-replay',
  };
  let guardMatches = false;
  let verifiedGuard = '';
  if (options.verifiedGuard && options.verifiedGuard === storedGuard) {
    guardMatches = true;
    verifiedGuard = storedGuard;
  } else if (filePath && storedGuard) {
    try {
      if (storedGuard.startsWith('full-')) {
        verifiedGuard = prefixManifest.parseManifestGuard(storedGuard)
          ? cursorManifestGuard(filePath, storedGuard, options.metrics, { maxBytes: options.maxPrefixBytes, deadline: options.deadline })
          : cursorFullGuard(filePath, offset, options.metrics, { maxBytes: options.maxPrefixBytes, deadline: options.deadline });
        guardMatches = verifiedGuard === storedGuard;
      } else {
        guardMatches = cursorTailGuard(filePath, offset, options.metrics) === storedGuard;
      }
    }
    catch (error) {
      if (error?.code === 'CTM_CURSOR_PREFIX_DEFERRED') return {
        offset, partialLine: row.partial_line || '', trimLeadingPartial: false,
        resetReason: 'cursor-prefix-deferred', deferred: true, deferredReason: 'cursor-prefix-over-sync-budget',
      };
      guardMatches = false;
    }
  }
  const identityMatches = sameFileIdentity(row, stat);
  if (guardMatches || (!storedGuard && identityMatches)) {
    const devChanged = String(row.dev ?? '') !== String(stat.dev ?? '');
    const inoChanged = String(row.ino ?? '') !== String(stat.ino ?? '');
    let adoptedGuard = '';
    if (!storedGuard && filePath) adoptedGuard = cursorFullGuard(filePath, offset, options.metrics, { maxBytes: options.maxPrefixBytes, deadline: options.deadline });
    return {
      offset,
      partialLine: row.partial_line || '',
      trimLeadingPartial: false,
      resetReason: '',
      identityRestamp: devChanged || inoChanged,
      guardAdopted: !storedGuard && !!adoptedGuard,
      cursorGuard: adoptedGuard || verifiedGuard || storedGuard,
    };
  }
  return {
    offset: 0, partialLine: '', trimLeadingPartial: false,
    resetReason: storedGuard ? 'identity-reset-guard-mismatch' : 'identity-reset-unverified',
  };
}

function cursorManifestGuard(filePath, guard, metrics = null, options = {}) {
  const manifest = prefixManifest.parseManifestGuard(guard);
  if (!manifest) throw Object.assign(new Error('transcript cursor manifest is invalid'), { code: 'CTM_CURSOR_PREFIX_UNAVAILABLE' });
  const maxBytes = Number(options.maxBytes ?? MAX_PREFIX_GUARD_BYTES);
  if (manifest.offset > maxBytes) throw Object.assign(new Error('transcript consumed prefix exceeds the synchronous verification budget'), { code: 'CTM_CURSOR_PREFIX_DEFERRED' });
  let verified = prefixManifest.resumablePrefixGuard(filePath, manifest.offset, metrics, {
    maxBytes,
    baseGuard: guard,
    baseOffset: manifest.offset,
    deadline: options.deadline,
  });
  while (verified.status === 'pending') verified = prefixManifest.resumablePrefixGuard(filePath, manifest.offset, metrics, {
    maxBytes, progress: verified.progress, deadline: options.deadline,
  });
  return verified.guard;
}

function verifyCursorGuard(filePath, offset, guard, metrics = null, options = {}) {
  const expected = String(guard || '');
  const manifest = prefixManifest.parseManifestGuard(expected);
  if (manifest && options.receiptRequired) {
    const receipt = manifest.receipt;
    const stat = transcriptSource.statTranscriptSync(filePath);
    const context = options.receiptContext || {};
    const fenceMatches = !!receipt && stat.exists && Number(offset) === manifest.offset
      && Number(receipt.offset) === manifest.offset
      && String(receipt.filePath || '') === String(filePath)
      && String(receipt.dev) === String(stat.dev) && String(receipt.ino) === String(stat.ino)
      && Number(receipt.size) === Number(stat.size) && Math.abs(Number(receipt.mtimeMs) - Number(stat.mtimeMs)) < 1
      && String(receipt.sourceId || '') === String(context.sourceId || '')
      && String(receipt.sourceFingerprint || '') === String(context.sourceFingerprint || '')
      && Number(receipt.parserVersion) === Number(context.parserVersion)
      && Number(receipt.generation) === Number(context.generation);
    if (!fenceMatches) return false;
    if (Number.isSafeInteger(options.anchorOffset) && options.anchorOffset >= 0 && options.anchorOffset < manifest.offset) {
      let start = 0;
      const chunk = manifest.chunks.find((part) => {
        const contains = options.anchorOffset >= start && options.anchorOffset < start + part.length;
        if (!contains) start += part.length;
        return contains;
      });
      if (!chunk) return false;
      const bytes = transcriptSource.readTranscriptRangeSync(filePath, start, start + chunk.length);
      if (bytes.length !== chunk.length) throw Object.assign(new Error('transcript cursor prefix ended before the committed offset'), { code: 'CTM_CURSOR_PREFIX_SHORT_READ' });
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== chunk.sha256) return false;
      if (metrics) {
        metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytes.length;
        metrics.fullPrefixBytesRead = Number(metrics.fullPrefixBytesRead || 0) + bytes.length;
        metrics.guard_bytes_read = Number(metrics.guard_bytes_read || 0) + bytes.length;
        metrics.full_prefix_bytes_read = Number(metrics.full_prefix_bytes_read || 0) + bytes.length;
        metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
      }
    }
    return true;
  }
  if (manifest) return cursorManifestGuard(filePath, expected, metrics, options) === expected;
  return cursorFullGuard(filePath, offset, metrics, options) === expected;
}

function planTailFirstRecovery(options = {}) {
  const cursor = options.cursor || {};
  const fileSize = Math.max(0, Number(options.fileSize || 0));
  const thresholdBytes = Math.max(1, Number(options.thresholdBytes || 8 * 1024 * 1024));
  const tailBytes = Math.max(1, Number(options.tailBytes || thresholdBytes));
  const oldOffset = Math.max(0, Math.min(fileSize, Number(cursor.offset || 0)));
  if (fileSize - oldOffset <= thresholdBytes) return { ...cursor, backfillRange: null };
  const tailStart = Math.max(oldOffset, fileSize - tailBytes);
  if (tailStart <= oldOffset) return { ...cursor, backfillRange: null };
  return {
    ...cursor,
    offset: tailStart,
    partialLine: '',
    trimLeadingPartial: tailStart > 0,
    backfillRange: {
      startOffset: oldOffset,
      endOffset: tailStart,
      partialLine: String(cursor.partialLine || ''),
    },
  };
}

function alignToNextRecordBoundary(filePath, offset, fileSize, metrics = null) {
  const start = Math.max(0, Math.min(Number(fileSize || 0), Number(offset || 0)));
  if (start <= 0 || start >= Number(fileSize || 0)) return start;
  const reader = transcriptSource.openTranscriptReaderSync(filePath);
  let position = start;
  const buffer = Buffer.alloc(64 * 1024);
  while (position < Number(fileSize || 0)) {
    const bytesRead = reader.readSync(buffer, 0, Math.min(buffer.length, Number(fileSize) - position), position);
    if (metrics) {
      metrics.guardBytesRead = Number(metrics.guardBytesRead || 0) + bytesRead;
      metrics.fsReadCalls = Number(metrics.fsReadCalls || 0) + 1;
    }
    if (!bytesRead) return Number(fileSize || 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline >= 0) return position + newline + 1;
    position += bytesRead;
  }
  return Number(fileSize || 0);
}

module.exports = {
  MAX_PREFIX_GUARD_BYTES,
  ANCHOR_PREFIX,
  ANCHOR_WINDOW_BYTES,
  cursorAnchorGuard,
  parseAnchorGuard,
  verifyCursorAnchor,
  cursorFullGuard,
  cursorManifestGuard,
  verifyCursorGuard,
  cursorTailGuard,
  alignToNextRecordBoundary,
  planTailFirstRecovery,
  resolveMemberFingerprint,
  resolveStartCursor,
  sameFileIdentity,
  sourceHeadFingerprint,
  resumablePrefixGuard: prefixManifest.resumablePrefixGuard,
  bindManifestReceipt: prefixManifest.bindManifestReceipt,
  prefixManifestGuard: prefixManifest.parseManifestGuard,
  prefixGuardProgress: prefixManifest.progressFromGuard,
  PREFIX_MANIFEST_PROGRESS: prefixManifest.PROGRESS_PREFIX,
};
