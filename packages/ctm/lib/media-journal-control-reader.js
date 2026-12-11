'use strict';

// READ-ONLY recovery reader for the media journal's terminal draft request cancellations.
//
// It preserves lib/media-journal.js's framing contract exactly: an LF-delimited line is decoded with
// its own StringDecoder, JS-trimmed at both ends, blank lines are skipped, and a committed non-blank
// line that is not valid JSON FAILS the read -- it is never skipped. What it adds is that only the
// five root fields this lane owns are ever materialized, so an unselected multi-megabyte value costs
// one 64KiB window instead of a tree.
//
// Two bounded positional passes on ONE read-only FileHandle per file: a framing pass finds each LF
// and the exact byte range JS-trim keeps, then a parse pass re-reads just that range through the raw
// stream-json lexer (validation) and its Assembler (selected values only). Lexer, selector and IO
// errors all propagate; nothing is swallowed. Doubled IO, bounded content memory.

const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

// Both are ESM-only, BSD-3-Clause packages; Node 25.2.1's require(esm) is what lets this CJS module
// use their public exports (never a private prototype path).
const { jsonParser } = require('stream-json/core/parser.js');
const { Assembler } = require('stream-json/assembler.js');
const { none, isMany, getManyValues } = require('stream-chain/core');

const { JOURNAL_READ_WINDOW_BYTES, readCursor, readJournalWindow } = require('./media-journal');

// The canonical kind this lane exists for, compared exactly as the SQL validator compares it.
const TERMINAL_DRAFT_REQUEST_CANCEL = 'terminal-draft-request-cancel';

// The five root fields this lane owns. A published entry carries these and only these; a field the
// record lacks stays missing, so the real validator decides whether an incomplete cancellation is
// usable.
const CONTROL_ROOT_FIELDS = ['journalId', 'kind', 'sessionId', 'clientRequestId', 'tsMs'];

const JOURNAL_FILE_NAME = /^journal-.*\.jsonl$/;
const LF_BYTE = 0x0a;
const READER_CLOSED = 'CTM_MEDIA_JOURNAL_READER_CLOSED';

// Packed values are deliberately OFF: the raw lexer then emits start/…Chunk/end frames, so an
// unselected string or number is validated without ever being concatenated into a value.
const RAW_PARSER_OPTIONS = Object.freeze({
  packKeys: false,
  packStrings: false,
  packNumbers: false,
  jsonStreaming: false,
});

// Bounded positional window reader shared by both passes: never a whole-file and never a whole-line
// read, and never more than one window in flight beyond the caller's own buffer.
async function readWindowRange({ handle, filePath, from, to, checkpoint, onWindow }) {
  let position = from;
  while (position < to) {
    await checkpoint();
    const window = await readJournalWindow(handle, filePath, position,
      Math.min(JOURNAL_READ_WINDOW_BYTES, to - position));
    await checkpoint();
    await onWindow(window, position);
    position += window.length;
  }
}

// Narrow the live root-field candidates against one key chunk. Candidates are compared character by
// character, so an unknown key of any length is rejected without ever being concatenated into a
// string, and a key longer than the longest field literal is rejected outright.
function narrowFieldCandidates(selector, chunk) {
  const offset = selector.fieldOffset;
  const next = [];
  for (const field of selector.fieldCandidates) {
    if (field.length < offset + chunk.length) continue;
    let matches = true;
    for (let index = 0; index < chunk.length; index += 1) {
      if (field.charCodeAt(offset + index) !== chunk.charCodeAt(index)) { matches = false; break; }
    }
    if (matches) next.push(field);
  }
  selector.fieldOffset = offset + chunk.length;
  selector.fieldCandidates = next.length ? next : null;
}

// Selector for ONE record: tracks the root object, the nesting depth and the five root field
// literals, and assembles ONLY the selected root values. Every other token is consumed for
// validation and dropped, so an unselected value of any size or depth is never materialized.
class ControlRecordSelector {
  constructor() {
    this.entry = {};
    this.depth = 0;
    this.rootIsObject = false;
    this.fieldCandidates = null;
    this.fieldOffset = 0;
    this.field = null;
    this.selection = null;
  }

  accept(token) {
    const name = token.name;

    // A selected root value is open: every token belongs to it until the value completes.
    if (this.selection) {
      this.pack(token);
      switch (name) {
        case 'startObject':
        case 'startArray':
          this.depth += 1;
          break;
        case 'endObject':
        case 'endArray':
          this.depth -= 1;
          // The selected value started as a child of the root object, so its own container closing
          // returns the depth to 1; a container nested inside it returns to 2 or deeper.
          if (this.depth === 1) this.finishSelection();
          break;
        case 'endString':
        case 'endNumber':
          if (this.selection.type === 'scalar') this.finishSelection();
          break;
        default:
          break;
      }
      return;
    }

    switch (name) {
      case 'startObject':
      case 'startArray':
        if (this.depth === 0) {
          // A root container: an array root has no field names, so it can never be a cancellation.
          this.rootIsObject = name === 'startObject';
          this.depth = 1;
          return;
        }
        if (this.depth === 1 && this.field !== null) this.beginSelection(name, token);
        this.depth += 1;
        return;
      case 'endObject':
      case 'endArray':
        this.depth -= 1;
        return;
      case 'startKey':
        this.field = null;
        if (this.depth === 1 && this.rootIsObject) {
          this.fieldCandidates = CONTROL_ROOT_FIELDS;
          this.fieldOffset = 0;
        }
        return;
      case 'endKey': {
        if (!this.fieldCandidates) return;
        const offset = this.fieldOffset;
        this.field = this.fieldCandidates.find(field => field.length === offset) || null;
        this.fieldCandidates = null;
        return;
      }
      case 'stringChunk':
        // Key text arrives as stringChunk framed by startKey/endKey (this library has no keyChunk);
        // an unselected value's text is validated by the lexer and dropped here.
        if (this.fieldCandidates) narrowFieldCandidates(this, token.value);
        return;
      case 'startString':
      case 'startNumber':
        if (this.depth === 1 && this.field !== null) this.beginSelection('scalar', token);
        return;
      case 'trueValue':
      case 'falseValue':
      case 'nullValue':
        if (this.depth === 1 && this.field !== null) {
          this.beginSelection('scalar', token);
          this.finishSelection();
        }
        return;
      default:
        return;
    }
  }

  beginSelection(type, token) {
    this.selection = {
      type,
      field: this.field,
      assembler: new Assembler(),
      inKey: false,
      keyParts: null,
      scalar: null,
    };
    this.field = null;
    this.pack(token);
  }

  finishSelection() {
    const { field, assembler } = this.selection;
    this.selection = null;
    // A duplicate root key keeps the LAST value, exactly like JSON.parse.
    this.entry[field] = assembler.current;
  }

  // Bridges the raw lexer's frames into the packed tokens the upstream Assembler consumes:
  // startString/…/endString -> stringValue, startNumber/…/endNumber -> numberValue,
  // startKey/…/endKey -> keyValue. Structural and literal tokens pass straight through.
  pack(token) {
    const selection = this.selection;
    switch (token.name) {
      case 'startKey':
        selection.inKey = true;
        selection.keyParts = [];
        return;
      case 'endKey':
        selection.inKey = false;
        selection.assembler.consume({ name: 'keyValue', value: selection.keyParts.join('') });
        selection.keyParts = null;
        return;
      case 'startString':
        selection.scalar = { name: 'stringValue', parts: [] };
        return;
      case 'startNumber':
        selection.scalar = { name: 'numberValue', parts: [] };
        return;
      case 'stringChunk':
      case 'numberChunk':
        if (selection.inKey) selection.keyParts.push(token.value);
        else if (selection.scalar) selection.scalar.parts.push(token.value);
        return;
      case 'endString':
      case 'endNumber': {
        const scalar = selection.scalar;
        selection.scalar = null;
        selection.assembler.consume({ name: scalar.name, value: scalar.parts.join('') });
        return;
      }
      default:
        selection.assembler.consume(token);
        return;
    }
  }
}

// Same global order as the journal's own pendingEntries(): durable timestamp, then file path, then
// the record's own byte offset. Applied ONCE, after the whole IO snapshot has been scanned.
function compareControlRecords(a, b) {
  return Number(a.entry.tsMs || 0) - Number(b.entry.tsMs || 0)
    || a.filePath.localeCompare(b.filePath)
    || a.startOffset - b.startOffset;
}

function createMediaJournalControlReader(options = {}) {
  const directory = String(options.directory || '');
  const assertCurrent = options.assertCurrent;
  if (!directory) throw new TypeError('Media journal control reader requires a directory');
  if (typeof assertCurrent !== 'function') throw new TypeError('Media journal control reader requires an assertCurrent function');
  const root = path.resolve(directory);

  // Owned resource ledger: the ACTUAL FileHandle objects this reader opened and has not positively
  // closed -- never file descriptors and never pids.
  const owned = new Set();
  const releases = new Map();
  let readOp = null;
  let closeOp = null;
  let retired = false;

  function closedError(message) {
    return Object.assign(new Error(message || 'Media journal control reader is closed'), { code: READER_CLOSED });
  }

  // The one boundary check: a retired reader stops a pending read before the next await and again
  // before any byte is read or any token is processed or published.
  async function checkpoint() {
    if (retired) throw closedError('Media journal control reader was closed while reading');
    await assertCurrent();
    if (retired) throw closedError('Media journal control reader was closed while reading');
  }

  // One close attempt per handle per call, joined (never duplicated) while an attempt is in flight.
  // A close that cannot be confirmed leaves the object in the ledger; it is never retried in a loop.
  function release(handle) {
    const inFlight = releases.get(handle);
    if (inFlight) return inFlight;
    const attempt = Promise.resolve().then(() => handle.close()).then(
      () => { owned.delete(handle); return { ok: true }; },
      error => ({ ok: false, error }),
    ).finally(() => { releases.delete(handle); });
    releases.set(handle, attempt);
    return attempt;
  }

  // Second pass: re-read exactly one committed record's trimmed byte range and assemble only the
  // root fields this lane owns. Validation is the library lexer's job; a syntax error propagates.
  async function parseControlRecord(handle, filePath, from, to) {
    const selector = new ControlRecordSelector();
    const decoder = new StringDecoder('utf8');
    const lexer = jsonParser(RAW_PARSER_OPTIONS);
    const accept = (out) => {
      if (out === none) return;
      if (isMany(out)) {
        for (const token of getManyValues(out)) selector.accept(token);
        return;
      }
      selector.accept(out);
    };
    await readWindowRange({
      handle,
      filePath,
      from,
      to,
      checkpoint,
      onWindow: (window) => {
        const text = decoder.write(window);
        if (text) accept(lexer(text));
      },
    });
    const tail = decoder.end();
    if (tail) accept(lexer(tail));
    // The single flush, at the known committed LF the range was framed against.
    accept(lexer(none));
    return selector.entry;
  }

  // First pass: find every LF, track the exact byte range JS-trim would keep, and hand each
  // discovered record straight to the parse pass -- no array of boundaries, no whole-line buffer.
  async function frameControlRecords(handle, filePath, start, size, results) {
    let decoder = new StringDecoder('utf8');
    let lineStart = start;
    let hasContent = false;
    let leadingTrimBytes = 0;
    let trailingTrimBytes = 0;

    // Trim runs are reconstructed from complete decoded chunks: a whitespace character is never
    // split across chunks (the decoder holds incomplete sequences), and only REMOVED whitespace is
    // ever measured in bytes, so a replacement character is never counted as trimmed.
    const noteText = (text) => {
      if (!text) return;
      const leading = text.length - text.trimStart().length;
      if (leading === text.length) {
        // All trim whitespace: it extends the leading run while no content has been seen, and the
        // trailing run afterwards.
        if (hasContent) trailingTrimBytes += Buffer.byteLength(text, 'utf8');
        else leadingTrimBytes += Buffer.byteLength(text, 'utf8');
        return;
      }
      if (!hasContent) {
        leadingTrimBytes += Buffer.byteLength(text.slice(0, leading), 'utf8');
        hasContent = true;
      }
      const trailing = text.length - text.trimEnd().length;
      trailingTrimBytes = Buffer.byteLength(text.slice(text.length - trailing), 'utf8');
    };

    await readWindowRange({
      handle,
      filePath,
      from: start,
      to: size,
      checkpoint,
      onWindow: async (window, windowStart) => {
        let pieceStart = 0;
        for (let index = 0; index < window.length; index += 1) {
          if (window[index] !== LF_BYTE) continue;
          noteText(decoder.write(window.subarray(pieceStart, index)));
          noteText(decoder.end());
          const lfOffset = windowStart + index;
          if (hasContent) {
            // The trimmed range this LF commits. Reported offsets stay the raw line span below, so
            // the journal cursor contract is unchanged.
            const entry = await parseControlRecord(handle, filePath,
              lineStart + leadingTrimBytes, lfOffset - trailingTrimBytes);
            if (String(entry.kind || '').trim() === TERMINAL_DRAFT_REQUEST_CANCEL) {
              results.push({ entry, filePath, startOffset: lineStart, endOffset: lfOffset + 1 });
            }
          }
          decoder = new StringDecoder('utf8');
          lineStart = lfOffset + 1;
          hasContent = false;
          leadingTrimBytes = 0;
          trailingTrimBytes = 0;
          pieceStart = index + 1;
        }
        // An unterminated tail is decoded but never committed: no LF, no record, no flush.
        noteText(decoder.write(window.subarray(pieceStart)));
      },
    });
  }

  async function scanJournalFile(filePath, results) {
    await checkpoint();
    const handle = await fs.promises.open(filePath, 'r');
    owned.add(handle);
    let failed = false;
    let failure;
    try {
      await checkpoint();
      // The ONE captured length for this file: every window is clamped to it, so bytes appended
      // after this snapshot are never claimed as consumed.
      const { size } = await handle.stat();
      await checkpoint();
      const cursor = await readCursor(filePath);
      await checkpoint();
      const start = Math.min(size, Math.max(0, Number(cursor) || 0));
      await frameControlRecords(handle, filePath, start, size, results);
    } catch (error) {
      failed = true;
      failure = error;
    }
    // The reader owns this handle either way: released exactly once, here.
    const closed = await release(handle);
    if (failed) {
      if (!closed.ok) {
        throw new AggregateError([failure, closed.error],
          'Media journal control read and owned handle cleanup both failed', { cause: failure });
      }
      throw failure;
    }
    if (!closed.ok) throw closed.error;
  }

  async function read() {
    await checkpoint();
    if (readOp) return readOp;
    const operation = (async () => {
      await checkpoint();
      let names;
      try {
        names = await fs.promises.readdir(root);
      } catch (error) {
        // A directory that has never existed is the empty journal; every other IO failure is not.
        if (error?.code === 'ENOENT') { await checkpoint(); return []; }
        throw error;
      }
      await checkpoint();
      const results = [];
      for (const name of names.filter(name => JOURNAL_FILE_NAME.test(name)).sort()) {
        await checkpoint();
        await scanJournalFile(path.join(root, name), results);
      }
      await checkpoint();
      return results.sort(compareControlRecords);
    })();
    // A failed scan stays the reader's answer: a later read() re-delivers THIS failure instead of
    // opening a second handle beside one whose close may not have been confirmed. Only close() ever
    // touches a real handle again.
    readOp = operation.then((ordered) => {
      if (retired) throw closedError();
      return ordered;
    });
    return readOp;
  }

  function close() {
    retired = true;
    if (closeOp) return closeOp;
    closeOp = (async () => {
      const pending = readOp;
      if (pending) {
        try {
          await pending;
        } catch (readError) {
          // The read caller already receives this failure; close reports only unconfirmed handles.
          void readError;
        }
      }
      readOp = null;
      const failures = [];
      for (const handle of [...owned]) {
        const closed = await release(handle);
        if (!closed.ok) failures.push(closed.error);
      }
      if (failures.length) {
        throw new AggregateError(failures, 'Media journal control reader left unconfirmed descriptors');
      }
    })().finally(() => { closeOp = null; });
    return closeOp;
  }

  return { read, close };
}

module.exports = { createMediaJournalControlReader };
