'use strict';

// Byte-bounded chunking for transcript ingest.
//
// Why this exists: the row-store migration (`ingestJsonlFile` → transcript_events +
// FTS) chunked inserts purely by ROW COUNT (250). Giant sessions have giant messages
// (Codex screenshots, big tool outputs), so a 250-row transaction could be many MB and
// hold the cross-process SQLite write lock for seconds — starving the
// single serial db-owner worker, which then degrades (timing out critical ops like
// snapshot prep → the frozen UI). Bounding each transaction by BYTES, not rows, keeps a
// few huge messages from forming one multi-second transaction.

// Cheap per-message size estimate: prefer the JSONL source span (byteEnd-byteStart, which
// is what actually gets read+inserted), fall back to text length. Never throws.
function estimateMessageBytes(msg) {
  if (!msg) return 0;
  const span = Number(msg.byteEnd || 0) - Number(msg.byteStart || 0);
  if (Number.isFinite(span) && span > 0) return span;
  return msg.text ? String(msg.text).length : 0;
}

// End index (exclusive) of the next ingest chunk starting at startIdx, bounded by BOTH
// maxRows and maxBytes. ALWAYS includes at least one message (progress guarantee) even if
// that lone message exceeds maxBytes — a single giant message can't be split, and stalling
// would be worse. maxBytes<=0 disables the byte bound (row-only, legacy behavior).
function nextChunkEnd(messages, startIdx, { maxRows, maxBytes }) {
  const n = messages.length;
  if (startIdx >= n) return startIdx;
  const rowCap = maxRows > 0 ? maxRows : n;
  let end = startIdx + 1; // always take at least one — guarantees forward progress
  let bytes = estimateMessageBytes(messages[startIdx]);
  while (end < n && (end - startIdx) < rowCap) {
    const nextBytes = estimateMessageBytes(messages[end]);
    if (maxBytes > 0 && bytes + nextBytes > maxBytes) break;
    bytes += nextBytes;
    end += 1;
  }
  return end;
}

module.exports = { estimateMessageBytes, nextChunkEnd };
