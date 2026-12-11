'use strict';

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const {
  createMemdaDeltaCheckpoint,
  foldMemdaIncrementalDelta,
  isMemdaDeltaCheckpoint,
} = require('./memda-ctm-history');

const DEFAULT_GUARD_BYTES = 256;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
// Giant-line livelock fix (see the window-extension block in readMemdaIncrementalDelta): a
// trailing partial line at or above this size triggers extending the read through its newline.
// Kept well under the 1 MiB durable-checkpoint envelope so a carried tail can never dominate it.
const PARTIAL_TAIL_EXTEND_BYTES = 128 * 1024;
const EXTEND_STEP_BYTES = 1024 * 1024;
// Hard ceiling on how much of one line the extension will chase — a backstop against a
// pathological multi-hundred-MB line exhausting memory. Beyond this the tail carries as before.
const MAX_EXTENDED_LINE_BYTES = 64 * 1024 * 1024;

// Memory safety-belt: before allocating a read window, check heapUsed against a budget well below the
// hosting worker's old-gen cap (the db-owner worker that runs conversation import is capped at
// 512MB). If heap is already over
// budget, shrink this window toward a floor instead of allocating into the ceiling. Forward
// progress is still guaranteed: the caller's byte cursor still advances by however many bytes
// this (smaller) window reads, it just does more, smaller reads while memory is tight. Self
// -contained: only the effective maxBytes for THIS call changes; no caller changes required, and
// a smaller window is always a safe substitute for a larger one.
const DEFAULT_HEAP_BUDGET_MB = 384;
const HEAP_GUARD_FLOOR_BYTES = 256 * 1024;

function _heapGuardEnabled() {
  return process.env.CTM_IMPORT_HEAP_GUARD !== '0';
}

function _clampMaxBytesForHeapHeadroom(requestedMaxBytes) {
  if (!_heapGuardEnabled()) return { maxBytes: requestedMaxBytes, clamped: false };
  let heapUsed = 0;
  try { heapUsed = Number(process.memoryUsage().heapUsed) || 0; } catch { return { maxBytes: requestedMaxBytes, clamped: false }; }
  const budgetMb = Math.max(1, Number(process.env.CTM_IMPORT_HEAP_BUDGET_MB) || DEFAULT_HEAP_BUDGET_MB);
  if (heapUsed < budgetMb * 1024 * 1024) return { maxBytes: requestedMaxBytes, clamped: false };
  const clampedMaxBytes = Math.min(requestedMaxBytes, HEAP_GUARD_FLOOR_BYTES);
  return { maxBytes: Math.max(1, clampedMaxBytes), clamped: clampedMaxBytes < requestedMaxBytes };
}

async function readRange(filePath, start, end, metrics) {
  const startedAt = Date.now();
  const length = Math.max(0, Number(end || 0) - Number(start || 0));
  if (length === 0) return Buffer.alloc(0);
  metrics.fsCalls += 1;
  try {
    return await transcriptSource.readTranscriptSpan(filePath, Number(start || 0), Number(end || 0));
  } finally {
    metrics.fsCalls += 1;
    metrics.readMs += Math.max(0, Date.now() - startedAt);
  }
}

async function guardAt(filePath, endOffset, metrics, guardBytes = DEFAULT_GUARD_BYTES) {
  const end = Math.max(0, Number(endOffset || 0));
  if (end === 0) return 'empty';
  const start = Math.max(0, end - Math.max(1, Number(guardBytes || DEFAULT_GUARD_BYTES)));
  const bytes = await readRange(filePath, start, end, metrics);
  metrics.prefixBytesRead += bytes.length;
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function checkpointIdentity(stat) {
  // Device-free: macOS device ids change across reboots (see memda-history-source-fingerprint.js).
  return `${String(stat?.ino ?? '')}:${Math.floor(Number(stat?.birthtimeMs || 0))}`;
}

async function readMemdaIncrementalDelta(options = {}) {
  const startedAt = Date.now();
  const filePath = String(options.filePath || '');
  if (!filePath) throw new Error('filePath is required');
  const metrics = {
    sourceBytesRead: 0,
    prefixBytesRead: 0,
    fsCalls: 0,
    rowsParsed: 0,
    statMs: 0,
    readMs: 0,
    parseMs: 0,
    totalMs: 0,
  };
  const beforeStatAt = Date.now();
  const before = await transcriptSource.statTranscriptOrThrow(filePath);
  metrics.statMs += Math.max(0, Date.now() - beforeStatAt);
  metrics.fsCalls += 1;
  if (!before.isFile()) throw new Error('Memda source is not a file');

  let checkpoint = isMemdaDeltaCheckpoint(options.checkpoint)
    ? options.checkpoint
    : createMemdaDeltaCheckpoint();
  const consumedBytes = Math.max(0, Number(checkpoint.consumedBytes || 0));
  let resetReason = '';
  if (consumedBytes > Number(before.size || 0)) {
    resetReason = 'source-truncated';
  } else if (consumedBytes > 0) {
    const identity = String(checkpoint.fileIdentity || '');
    if (identity && identity !== checkpointIdentity(before)) {
      resetReason = 'source-identity-changed';
    } else {
      const actualGuard = await guardAt(filePath, consumedBytes, metrics);
      if (!checkpoint.prefixGuard || actualGuard !== checkpoint.prefixGuard) {
        resetReason = 'prefix-mismatch';
      }
    }
  }
  if (resetReason) {
    metrics.totalMs = Math.max(0, Date.now() - startedAt);
    return {
      status: 'reset-required',
      resetReason,
      bytesRead: 0,
      messages: [],
      removedMessages: [],
      checkpoint,
      hasMore: true,
      metrics,
      fileSize: Number(before.size || 0),
      mtimeMs: Number(before.mtimeMs || 0),
    };
  }

  const requestedMaxBytes = Math.max(1, Number(options.maxBytes || DEFAULT_MAX_BYTES));
  const { maxBytes, clamped: heapGuardClamped } = _clampMaxBytesForHeapHeadroom(requestedMaxBytes);
  metrics.heapGuardClamped = heapGuardClamped;
  // Fingerprint-race fix: when the caller
  // captured a source size at open time (`capturedSize`), never read past it — the caller treats
  // the file as if it ended there for this pass, regardless of how far it has grown live since.
  // Growth is picked up on the caller's NEXT pass with a freshly captured size; it is never lost.
  const hasCapturedSize = options.capturedSize !== undefined && options.capturedSize !== null;
  const capturedSize = hasCapturedSize ? Math.max(0, Number(options.capturedSize) || 0) : null;
  const endOffset = capturedSize === null
    ? Math.min(Number(before.size || 0), consumedBytes + maxBytes)
    : Math.min(Number(before.size || 0), consumedBytes + maxBytes, capturedSize);
  let chunk = await readRange(filePath, consumedBytes, endOffset, metrics);
  // Giant-line livelock fix: a window that ends inside a
  // LARGE line carries the incomplete line in checkpoint.partialTailBase64 — and a single line
  // larger than the durable checkpoint envelope (memda-history-cutover-v2's hard 1 MiB) can then
  // NEVER be persisted, wedging the import at that offset forever (a huge
  // context_snapshot line → checkpoint_too_large repeatedly → checkpoint_too_large_stuck). When the
  // trailing partial line is already large and more source bytes exist within this pass's
  // horizon, extend the window through that line's newline so it folds NOW instead of becoming
  // checkpoint state. Small partial tails keep the bounded-window behavior unchanged. If the
  // line's newline lies beyond the horizon (a giant line still being written at EOF), the tail
  // still carries — that case self-heals on a later pass once the writer finishes the line.
  const readHorizon = capturedSize === null ? Number(before.size || 0)
    : Math.min(Number(before.size || 0), capturedSize);
  if (consumedBytes + chunk.length < readHorizon) {
    const lastNewline = chunk.lastIndexOf(0x0a);
    let tailLength = lastNewline === -1 ? chunk.length : chunk.length - (lastNewline + 1);
    if (tailLength >= PARTIAL_TAIL_EXTEND_BYTES) {
      const extension = [];
      let cursor = consumedBytes + chunk.length;
      while (cursor < readHorizon && tailLength < MAX_EXTENDED_LINE_BYTES) {
        const step = await readRange(
          filePath, cursor, Math.min(readHorizon, cursor + EXTEND_STEP_BYTES), metrics,
        );
        if (!step.length) break;
        const newlineAt = step.indexOf(0x0a);
        if (newlineAt !== -1) {
          extension.push(step.subarray(0, newlineAt + 1));
          break;
        }
        extension.push(step);
        cursor += step.length;
        tailLength += step.length;
      }
      if (extension.length) chunk = Buffer.concat([chunk, ...extension]);
    }
  }
  metrics.sourceBytesRead = chunk.length;
  const committedEnd = consumedBytes + chunk.length;
  const prefixGuard = await guardAt(filePath, committedEnd, metrics);
  const parseStartedAt = Date.now();
  const folded = foldMemdaIncrementalDelta(checkpoint, chunk, {
    consumedBytes: committedEnd,
    prefixGuard,
  });
  metrics.parseMs += Math.max(0, Date.now() - parseStartedAt);
  metrics.rowsParsed = folded.rowsParsed;
  folded.checkpoint.fileIdentity = checkpointIdentity(before);
  const afterStatAt = Date.now();
  const after = await transcriptSource.statTranscriptOrThrow(filePath);
  metrics.statMs += Math.max(0, Date.now() - afterStatAt);
  metrics.fsCalls += 1;
  metrics.totalMs = Math.max(0, Date.now() - startedAt);
  return {
    status: 'delta',
    resetReason: '',
    bytesRead: chunk.length,
    messages: folded.messages,
    removedMessages: folded.removedMessages,
    checkpoint: folded.checkpoint,
    hasMore: committedEnd < Number(after.size || 0),
    partial: committedEnd < Number(after.size || 0),
    metrics,
    fileSize: Number(after.size || 0),
    mtimeMs: Number(after.mtimeMs || 0),
  };
}

module.exports = {
  createMemdaDeltaCheckpoint,
  guardAt,
  readMemdaIncrementalDelta,
  _clampMaxBytesForHeapHeadroomForTests: _clampMaxBytesForHeapHeadroom,
};
