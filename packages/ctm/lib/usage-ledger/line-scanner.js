'use strict';

// Byte-level line scanner for provider transcripts.
//
// Splits a logical transcript into newline-terminated lines and hands every COMPLETE
// line to `onLine` (when it carries one of `markers`). Memory stays bounded at one chunk
// plus a carry line of at most `maxLineBytes`: a line longer than that is never buffered
// to completion -- its carry is dropped, the bytes are discarded to the next newline, and
// the line is counted in `linesSkippedOversize` instead of being delivered.
//
// Reads go exclusively through lib/transcript-source.js (tools/transcript-open-lint.js);
// this module never imports fs.
//
// `markers`, when given, is a prefilter: the marker search runs on the LINE slice only
// (the bytes between lineStart and the newline), never on the whole chunk from `lineStart`.
// The unbounded form scans the chunk once per line and went quadratic in the prototype.

const { readTranscriptChunksSync } = require('../transcript-source');

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

// Strings become Buffers once, here, so the per-line search never re-encodes.
function normalizeMarkers(markers) {
  if (markers == null) return null;
  const list = Array.isArray(markers) ? markers : [markers];
  const out = [];
  for (const marker of list) {
    if (marker == null) continue;
    out.push(Buffer.isBuffer(marker) ? marker : Buffer.from(String(marker), 'utf8'));
  }
  return out.length ? out : null;
}

function lineMatches(line, markers) {
  for (let i = 0; i < markers.length; i += 1) {
    if (line.indexOf(markers[i]) !== -1) return true;
  }
  return false;
}

function scanLines(filePath, options, onLine) {
  const opts = options || {};
  const from = Math.max(0, Math.floor(Number(opts.from) || 0));
  const maxBytes = opts.maxBytes == null ? Infinity : Number(opts.maxBytes);
  const maxLineBytes = opts.maxLineBytes == null
    ? MAX_LINE_BYTES
    : Math.max(0, Math.floor(Number(opts.maxLineBytes)));
  const chunkBytes = Math.max(1, Math.floor(Number(opts.chunkBytes) || DEFAULT_CHUNK_BYTES));
  const markers = normalizeMarkers(opts.markers);
  const emit = typeof onLine === 'function' ? onLine : null;

  let endOffset = from;
  let bytesRead = 0;
  let linesSeen = 0;
  let linesSkippedOversize = 0;
  let unterminatedTail = false;

  // A partial line is a list of zero-copy segments (subarray views into the chunks that
  // carried it). The carry is bounded by maxLineBytes, so it pins at most
  // ceil(maxLineBytes/chunkBytes)+1 chunks; the final line is materialised once in
  // Buffer.concat only when its newline arrives.
  let carryParts = null;
  let carryLength = 0;
  let carryStart = from;
  let skipping = false;

  let stop = false;
  let chunkOffset = from;

  for (const chunk of readTranscriptChunksSync(filePath, chunkBytes, { from })) {
    bytesRead += chunk.length;
    let i = 0;

    // An oversize line already in progress: discard to its newline (ignoring maxBytes).
    if (skipping) {
      const nl = chunk.indexOf(NEWLINE);
      if (nl === -1) { chunkOffset += chunk.length; continue; }
      linesSkippedOversize += 1;
      endOffset = chunkOffset + nl + 1;
      skipping = false;
      i = nl + 1;
    }

    while (i < chunk.length) {
      const nl = chunk.indexOf(NEWLINE, i);

      if (nl === -1) {
        const segLen = chunk.length - i;
        if (carryLength + segLen > maxLineBytes) {
          // Over the cap before the line ended: drop the carry and skip to the next newline.
          carryParts = null; carryLength = 0; skipping = true; i = chunk.length; break;
        }
        if (!carryParts) { carryParts = []; carryStart = chunkOffset + i; }
        carryParts.push(chunk.subarray(i));
        carryLength += segLen;
        i = chunk.length;
        break;
      }

      const segLen = nl - i;
      if (carryLength + segLen > maxLineBytes) {
        // Oversize line terminated in this chunk: count it, never deliver it.
        carryParts = null; carryLength = 0;
        linesSkippedOversize += 1;
        endOffset = chunkOffset + nl + 1;
        i = nl + 1;
        continue;
      }

      const lineStart = carryParts ? carryStart : chunkOffset + i;
      let line;
      if (carryParts) {
        carryParts.push(chunk.subarray(i, nl));
        line = Buffer.concat(carryParts, carryLength + segLen);
        carryParts = null; carryLength = 0;
      } else {
        line = chunk.subarray(i, nl);
      }
      endOffset = chunkOffset + nl + 1;
      linesSeen += 1;
      if (emit && (!markers || lineMatches(line, markers))) emit(line, lineStart, endOffset);
      i = nl + 1;

      // Soft limit: only checked at a complete-line boundary. Skip mode above never
      // reaches this point, so an oversize line already in flight always runs to its
      // newline (or EOF) before the budget can stop the scan.
      if (bytesRead >= maxBytes) { stop = true; break; }
    }

    chunkOffset += chunk.length;
    if (stop) {
      // Bytes past the last consumed newline were read but left unterminated.
      if (chunkOffset > endOffset) unterminatedTail = true;
      break;
    }
  }

  if (!stop) unterminatedTail = skipping || carryLength > 0;

  return { endOffset, bytesRead, linesSeen, linesSkippedOversize, unterminatedTail };
}

module.exports = { scanLines, MAX_LINE_BYTES };
