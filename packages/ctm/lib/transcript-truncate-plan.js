'use strict';

// Read-only preparation for the truncate route. Main retains request/path validation, the stableKey
// admission guard, plain-write guard, backup/apply and cache invalidation. No provider writes here.
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const { _parseJsonlIntoMessages } = require('./jsonl-conversation-parser');
const { sortTimelineMessagesInPlace } = require('./timeline-order');
const { timelineIndexForProviderMessageDigest } = require('./conversation-store-v2');

const MAX_BYTES = 512 * 1024 * 1024;
const FENCE_FIELDS = ['state', 'dev', 'ino', 'size', 'mtimeMs'];
const CANCEL_CODES = new Set(['CTM_READ_POOL_REQUEST_CANCELLED', 'CTM_READ_POOL_REQUEST_EXPIRED', 'ABORT_ERR']);

function refusal(statusCode, message, code = 'truncate_target_unresolved') {
  return { error: { statusCode, code, message } };
}

function sourceChanged() {
  return refusal(409, 'Session JSONL changed while preparing truncation', 'source_changed');
}

function fingerprint(stat) {
  return Object.fromEntries(FENCE_FIELDS.map((key) => [key, stat[key]]));
}

function sameFingerprint(a, b) {
  return FENCE_FIELDS.every((key) => a[key] === b[key]);
}

function readFailure(err) {
  if (err && (err.name === 'AbortError' || CANCEL_CODES.has(err.code))) throw err;
  if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
    return refusal(404, 'Session JSONL not found for truncation');
  }
  // Never include the underlying exception's message: it can contain provider bytes or paths.
  return refusal(500, 'Unable to read session JSONL for truncation', 'truncate_failed');
}

async function readStat(filePath, db, assertLive) {
  assertLive();
  let stat;
  try {
    stat = await transcriptSource.statTranscript(filePath, { db });
  } catch (err) {
    assertLive();
    return readFailure(err);
  }
  assertLive();
  if (!stat.exists) return refusal(404, 'Session JSONL not found for truncation');
  return { stat, fence: fingerprint(stat) };
}

async function readStableBuffer(filePath, db, expectedFence, assertLive) {
  const before = await readStat(filePath, db, assertLive);
  assertLive();
  if (before.error) return before.error.statusCode === 404 ? sourceChanged() : before;
  if (!sameFingerprint(before.fence, expectedFence)) return sourceChanged();
  assertLive();
  let buffer;
  try {
    buffer = await transcriptSource.readTranscriptBuffer(filePath, { db, maxBytes: MAX_BYTES });
  } catch (err) {
    assertLive();
    const failure = readFailure(err);
    return failure.error.statusCode === 404 ? sourceChanged() : failure;
  }
  assertLive();
  const after = await readStat(filePath, db, assertLive);
  assertLive();
  if (after.error) return after.error.statusCode === 404 ? sourceChanged() : after;
  if (!sameFingerprint(before.fence, after.fence) || buffer.length !== before.fence.size) return sourceChanged();
  return { buffer, fence: after.fence };
}

function resolveStableIndex(db, sessionId, stableKey, messages) {
  let row;
  try {
    row = db.prepare(`SELECT provider_message_digest AS digest
      FROM conversation_text_items_v2 WHERE session_id=? AND stable_key=?`).get(sessionId, stableKey);
  } catch (err) {
    return readFailure(err);
  }
  if (!row) {
    return refusal(404, `Truncate stableKey "${stableKey}" not found in the durable store for session ${sessionId}`);
  }
  const digest = String(row.digest || '');
  if (!digest) {
    return refusal(409, `Truncate stableKey "${stableKey}" has no provider message id recorded (a synthesized row `
      + 'with no JSONL line of its own); it can never be resolved to a JSONL cut point by stableKey');
  }
  const index = timelineIndexForProviderMessageDigest(messages, digest);
  if (index < 0) {
    return refusal(404, `Truncate stableKey "${stableKey}" does not resolve to any message in this session's JSONL timeline`);
  }
  return { index };
}

function retainedLineCount(rawLines, targetLineIdx, cutFrom) {
  if (cutFrom) return targetLineIdx;
  for (let i = targetLineIdx + 1; i < rawLines.length; i++) {
    if (!rawLines[i].trim()) continue;
    let entry;
    try {
      entry = JSON.parse(rawLines[i]);
    } catch {
      continue; // expected: malformed raw lines count as content but cannot identify the next user
    }
    if (entry && entry.type === 'user' && entry.message?.role === 'user') return i;
  }
  return rawLines.length;
}

function prefixEndForLines(buffer, count) {
  if (count === 0) return 0;
  let offset = -1;
  for (let i = 0; i < count; i++) {
    offset = buffer.indexOf(0x0a, offset + 1);
    if (offset < 0) return buffer.length;
  }
  return offset; // exclude the retained prefix's last LF; main appends exactly one LF
}

async function prepareTranscriptTruncatePlan({ db, files, sessionId, targetMsgIndex, stableKey = '', cutFrom } = {}, assertLive = () => {}) {
  assertLive();
  if (!Array.isArray(files) || files.some((file) => typeof file !== 'string' || !file.trim())) {
    return refusal(400, 'Invalid transcript files for truncation');
  }
  const filePaths = [...new Set(files.map((file) => path.resolve(file)))];
  if (!filePaths.length) return refusal(404, 'Session JSONL not found for truncation');
  const candidates = [];
  for (const filePath of filePaths) {
    const observed = await readStat(filePath, db, assertLive);
    assertLive();
    if (observed.error) return observed;
    candidates.push({ filePath, birthtimeMs: observed.stat.birthtimeMs, fence: observed.fence });
  }
  candidates.sort((a, b) => a.birthtimeMs - b.birthtimeMs);
  const messages = [];
  const fingerprints = new Map();
  for (const candidate of candidates) {
    const read = await readStableBuffer(candidate.filePath, db, candidate.fence, assertLive);
    assertLive();
    if (read.error) return read;
    // Keep canonical objects intact across parser calls: cross-file assistant merging/dedup is part
    // of the existing route's behavior. Per-file raw buffers/text are not retained after this parse.
    _parseJsonlIntoMessages(read.buffer.toString('utf8'), messages, { sourceFile: candidate.filePath });
    assertLive();
    fingerprints.set(candidate.filePath, read.fence);
  }
  sortTimelineMessagesInPlace(messages);
  assertLive();
  let index = targetMsgIndex;
  if (stableKey) {
    const resolved = resolveStableIndex(db, sessionId, String(stableKey), messages);
    assertLive();
    if (resolved.error) return resolved;
    index = resolved.index;
  }
  let target = index == null ? null : messages[index];
  if (!target || !fingerprints.has(target._sourceFile) || !Number.isInteger(target._sourceLine) || target._sourceLine < 0) {
    return refusal(400, 'Message index not found');
  }
  const filePath = target._sourceFile;
  const targetLineIdx = target._sourceLine;
  messages.length = 0;
  target = null;
  const selected = await readStableBuffer(filePath, db, fingerprints.get(filePath), assertLive);
  assertLive();
  if (selected.error) return selected;
  const rawLines = selected.buffer.toString('utf8').split('\n');
  if (targetLineIdx >= rawLines.length) return sourceChanged();
  const count = retainedLineCount(rawLines, targetLineIdx, cutFrom);
  let keptLines = 0;
  let removedLines = 0;
  for (let i = 0; i < rawLines.length; i++) {
    if (!rawLines[i].trim()) continue;
    if (i < count) keptLines += 1;
    else removedLines += 1;
  }
  const prefixEnd = prefixEndForLines(selected.buffer, count);
  assertLive();
  return { plan: { filePath, targetLineIdx, prefixEnd, appendNewline: true, keptLines, removedLines, fence: selected.fence } };
}

module.exports = { prepareTranscriptTruncatePlan };
