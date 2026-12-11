'use strict';

const transcriptSource = require('../transcript-source');
const { StringDecoder } = require('node:string_decoder');

const DEFAULT_CHUNK_BYTES = 1024 * 1024;

// The STRICT proof read must take its bytes and its identity from ONE descriptor, so
// the caller may hand in the reader it already opened (`transcript-source.createTranscriptFileOps`). The
// interface is exactly `openTranscriptReaderSync`'s `readSync(buffer, offset, length, position)`, and the
// ORDINARY read is unchanged: with no injected reader this opens the module's own reader once per call,
// as it always has. Only the injected reader is used for this call's bytes -- never a second path open.
function _resolveReader(filePath, options) {
  const injected = options && options.reader;
  return injected && typeof injected.readSync === 'function'
    ? injected
    : transcriptSource.openTranscriptReaderSync(filePath);
}

function incompleteUtf8SuffixLength(bytes) {
  if (!bytes?.length) return 0;
  let leadIndex = bytes.length - 1;
  while (leadIndex >= 0 && (bytes[leadIndex] & 0xc0) === 0x80) leadIndex -= 1;
  if (leadIndex < 0) return 0;
  const lead = bytes[leadIndex];
  let expected = 1;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  const actual = bytes.length - leadIndex;
  return expected > actual ? actual : 0;
}

function readCompleteLines(filePath, options = {}) {
  const startOffset = Math.max(0, Number(options.startOffset || 0));
  const maxBytes = Math.max(0, Number(options.maxBytes || 0));
  const reader = _resolveReader(filePath, options);
  const decoder = new StringDecoder('utf8');
  const chunkBytes = Math.max(1, Math.min(
    DEFAULT_CHUNK_BYTES,
    Number(options.chunkBytes || DEFAULT_CHUNK_BYTES),
    Math.max(1, maxBytes),
  ));
  const buffer = Buffer.alloc(chunkBytes);
  let position = startOffset;
  let remaining = maxBytes;
  let carry = String(options.partialLine || '');
  let byteCursor = Math.max(0, startOffset - Buffer.byteLength(carry));
  const lines = [];
  let bytesReadTotal = 0;
  let fsReadCalls = 0;
  let leadingTrimmed = !options.trimLeadingPartial;
  let rawTail = Buffer.alloc(0);

  while (remaining > 0) {
    if ((options.deadline > 0 && Date.now() >= options.deadline) || options.shouldCancel?.()) {
      const error = new Error('Transcript parse cancelled');
      error.code = options.deadline > 0 && Date.now() >= options.deadline
        ? 'CTM_READ_POOL_REQUEST_EXPIRED'
        : 'CTM_READ_POOL_REQUEST_CANCELLED';
      throw error;
    }
    const toRead = Math.min(buffer.length, remaining);
    const bytesRead = reader.readSync(buffer, 0, toRead, position);
    fsReadCalls += 1;
    if (bytesRead <= 0) break;
    bytesReadTotal += bytesRead;
    position += bytesRead;
    remaining -= bytesRead;
    rawTail = Buffer.concat([rawTail, buffer.subarray(0, bytesRead)]).subarray(-4);

    let text = carry + decoder.write(buffer.subarray(0, bytesRead));
    carry = '';
    if (!leadingTrimmed) {
      const newline = text.indexOf('\n');
      if (newline === -1) {
        byteCursor += Buffer.byteLength(text);
        continue;
      }
      byteCursor += Buffer.byteLength(text.slice(0, newline + 1));
      text = text.slice(newline + 1);
      leadingTrimmed = true;
    }

    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      if (end === -1) break;
      const line = text.slice(start, end);
      const lineBytes = Buffer.byteLength(line) + 1;
      if (line.trim()) lines.push({ line, byteStart: byteCursor, byteEnd: byteCursor + lineBytes });
      byteCursor += lineBytes;
      start = end + 1;
    }
    carry = text.slice(start);
  }
  const incompleteBytes = incompleteUtf8SuffixLength(rawTail);
  if (incompleteBytes > 0) {
    position -= incompleteBytes;
  } else {
    carry += decoder.end();
  }
  return {
    lines,
    bytesRead: bytesReadTotal,
    fsReadCalls,
    nextOffset: position,
    partialLine: carry,
  };
}

function scanToNextLineBoundary(filePath, options = {}) {
  const startOffset = Math.max(0, Number(options.startOffset || 0));
  const endOffset = Math.max(startOffset, Number(options.endOffset || startOffset));
  const chunkBytes = Math.max(1, Math.min(
    DEFAULT_CHUNK_BYTES,
    Number(options.chunkBytes || DEFAULT_CHUNK_BYTES),
  ));
  const reader = transcriptSource.openTranscriptReaderSync(filePath);
  const buffer = Buffer.alloc(chunkBytes);
  let position = startOffset;
  let bytesReadTotal = 0;
  let fsReadCalls = 0;

  while (position < endOffset) {
    if ((options.deadline > 0 && Date.now() >= options.deadline) || options.shouldCancel?.()) {
      const error = new Error('Transcript boundary scan cancelled');
      error.code = options.deadline > 0 && Date.now() >= options.deadline
        ? 'CTM_READ_POOL_REQUEST_EXPIRED'
        : 'CTM_READ_POOL_REQUEST_CANCELLED';
      throw error;
    }
    const toRead = Math.min(buffer.length, endOffset - position);
    const bytesRead = reader.readSync(buffer, 0, toRead, position);
    fsReadCalls += 1;
    if (bytesRead <= 0) break;
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline >= 0) {
      bytesReadTotal += newline + 1;
      return {
        found: true,
        nextOffset: position + newline + 1,
        bytesRead: bytesReadTotal,
        fsReadCalls,
      };
    }
    position += bytesRead;
    bytesReadTotal += bytesRead;
  }
  return { found: false, nextOffset: startOffset, bytesRead: bytesReadTotal, fsReadCalls };
}

module.exports = {
  DEFAULT_CHUNK_BYTES,
  incompleteUtf8SuffixLength,
  readCompleteLines,
  scanToNextLineBoundary,
};
