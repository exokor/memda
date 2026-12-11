'use strict';

// mouse-state gap fix: a fresh page/reload or a post-restart
// resume attaches via THIS bootstrap protocol, which -- unlike a frame -- carried no mouse state,
// so an idle session's wheel had nothing to route on until the app next produced output. The
// bootstrap result now carries the mirror's own tracking/encoding from the SAME serialize() call
// that produced `ansi` (one authority, one instant), reusing the exact normalizers the frame path
// (lib/state-sync/frame-emitter.js) already uses so both paths can only ever mint the same shape.
const { normalizeMouseTracking, normalizeMouseEncoding } = require('./state-sync/surface-mouse');
// The keyframe bootstrap
// body is the frame emitter's own repaint, so it is built from the SAME two modules the frame path
// uses -- one diff core, one empty-grid constant, no second implementation of either.
const { computeAnsiPatch } = require('./state-sync/cell-diff');
const { EMPTY_GRID } = require('./state-sync/frame-emitter');

// Cold terminal bootstrap is deliberately a standalone protocol.  It neither
// carries activation ownership metadata nor shares the legacy keyframe shape.
// A base bootstrap now carries the
// mirror's own scrollback (up to MIRROR_FOREGROUND_ROWS = 2000 rows), not just the viewport, so a
// wide/tall session's serialize() can exceed 256 KiB on its own. 1 MiB comfortably covers a
// 2000-row x 200-col serialize while staying a bounded, defensive cap (never unbounded).
const MAX_TERMINAL_BOOTSTRAP_BYTES = 1024 * 1024;

function _object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(label + ' must be an object');
  return value;
}

function _onlyKeys(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError('unexpected ' + key);
  }
}

function _id(value) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('id must be a non-empty string');
  return value;
}

function _sequence(value, field) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(field + ' must be a non-negative safe integer');
  return parsed;
}

function _grid(value, field) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new TypeError(field + ' must be a positive finite integer');
  }
  return parsed;
}

function _bounded(result) {
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TERMINAL_BOOTSTRAP_BYTES) {
    throw new RangeError('terminal bootstrap result exceeds 1 MiB');
  }
  return result;
}

function _ansiTokenEnds(text) {
  const value = String(text || '');
  const ends = [0];
  for (let index = 0; index < value.length;) {
    if (value.charCodeAt(index) === 0x1b) {
      const next = value.charCodeAt(index + 1);
      if (next === 0x5b) { // CSI: ESC [ ... final byte
        let cursor = index + 2;
        while (cursor < value.length && (value.charCodeAt(cursor) < 0x40 || value.charCodeAt(cursor) > 0x7e)) cursor += 1;
        if (cursor >= value.length) break; // never expose a torn CSI
        index = cursor + 1;
        ends.push(index);
        continue;
      }
      if (next === 0x5d) { // OSC: ESC ] ... BEL or ST
        let cursor = index + 2;
        let terminated = false;
        while (cursor < value.length) {
          if (value.charCodeAt(cursor) === 0x07) { cursor += 1; terminated = true; break; }
          if (value.charCodeAt(cursor) === 0x1b && value.charCodeAt(cursor + 1) === 0x5c) {
            cursor += 2; terminated = true; break;
          }
          cursor += 1;
        }
        if (!terminated) break; // never expose a torn OSC
        index = cursor;
        ends.push(index);
        continue;
      }
      if (index + 1 >= value.length) break; // lone ESC is torn
      index += 2; // two-byte ESC family; preserve only the complete token
      ends.push(index);
      continue;
    }
    const codePoint = value.codePointAt(index);
    index += codePoint > 0xffff ? 2 : 1;
    ends.push(index);
  }
  return ends;
}

// Calls makeResult at whole ANSI/Unicode boundaries only. `makeResult` owns the
// final JSON byte cap, so metadata is charged exactly once rather than guessed.
//
// Keeps the TAIL, not the head. A base
// bootstrap payload is a mirror serialize() -- oldest scrollback rows first, the live viewport
// last -- so an oversized payload must drop the OLDEST rows and keep the viewport, or a truncated
// base would show the client a stale/empty screen instead of its current one. `_ansiTokenEnds`
// walks the string from position 0 and only ever records a boundary directly after a complete
// CSI/OSC/two-byte-ESC/UTF-16 token, so every recorded offset is equally safe as either an END
// (head-keeping slice) or a START (tail-keeping slice) -- the same boundary set works for both
// directions. Binary search here finds the SMALLEST start offset (i.e. the LARGEST suffix) whose
// makeResult(...) still fits the byte cap.
function truncateBootstrapAnsi(input, makeResult) {
  if (typeof makeResult !== 'function') throw new TypeError('makeResult is required');
  const text = String(input || '');
  try { return makeResult(text); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  const ends = _ansiTokenEnds(text);
  let low = 0;
  let high = ends.length - 1;
  let best = ends.length - 1; // worst case: the empty suffix, guaranteed to fit
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    try {
      makeResult(text.slice(ends[middle]));
      best = middle;
      high = middle - 1; // this start offset fits -- try an earlier (bigger) suffix
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      low = middle + 1; // this suffix is still too big -- start later (smaller suffix)
    }
  }
  return makeResult(text.slice(ends[best]));
}

function parseTerminalBootstrapRequest(input) {
  const request = _object(input, 'terminal bootstrap request');
  _onlyKeys(request, new Set(['type', 'id', 'lastAppliedSeq', 'knownProcessGeneration', 'focused', 'clientBufferLength']));
  if (request.type !== 'terminal-bootstrap') throw new TypeError('type must be terminal-bootstrap');
  // `focused` (optional): the client's own statement that this request is for its active tab
  // or a split-visible pane. On a cold selection the request leaves in afterPaint BEFORE the
  // subscription/visibility traffic that would otherwise let the server see the session as
  // visible, so the deferred revive needs the hint to be carried in-band.
  if (request.focused !== undefined && typeof request.focused !== 'boolean') throw new TypeError('focused must be a boolean');
  // `clientBufferLength` (optional): the client's own xterm normal-buffer row
  // count at request time. Absent/0 means "nothing to preserve" (cold client) and the server
  // answers `mode:'base'` exactly as before; > rows means the client already holds scrollback
  // that a RIS-based base would destroy, so the server answers `mode:'keyframe'` instead.
  return {
    type: 'terminal-bootstrap',
    id: _id(request.id),
    lastAppliedSeq: _sequence(request.lastAppliedSeq, 'lastAppliedSeq'),
    knownProcessGeneration: _sequence(request.knownProcessGeneration, 'knownProcessGeneration'),
    focused: request.focused === true,
    clientBufferLength: request.clientBufferLength === undefined
      ? 0 : _sequence(request.clientBufferLength, 'clientBufferLength'),
  };
}

function parseTerminalBootstrapAck(input) {
  const ack = _object(input, 'terminal bootstrap ACK');
  _onlyKeys(ack, new Set(['type', 'id', 'baseSeq']));
  if (ack.type !== 'terminal-bootstrap-ack') throw new TypeError('type must be terminal-bootstrap-ack');
  return {
    type: 'terminal-bootstrap-ack',
    id: _id(ack.id),
    baseSeq: _sequence(ack.baseSeq, 'baseSeq'),
  };
}

function parseTerminalBootstrapReady(input) {
  const ready = _object(input, 'terminal bootstrap ready');
  _onlyKeys(ready, new Set(['type', 'id', 'baseSeq']));
  if (ready.type !== 'terminal-bootstrap-ready') throw new TypeError('type must be terminal-bootstrap-ready');
  return {
    type: 'terminal-bootstrap-ready',
    id: _id(ready.id),
    baseSeq: _sequence(ready.baseSeq, 'baseSeq'),
  };
}

function parseTerminalBootstrapFlushComplete(input) {
  const complete = _object(input, 'terminal bootstrap flush complete');
  _onlyKeys(complete, new Set(['type', 'id', 'baseSeq', 'throughSeq']));
  if (complete.type !== 'terminal-bootstrap-flush-complete') throw new TypeError('type must be terminal-bootstrap-flush-complete');
  const baseSeq = _sequence(complete.baseSeq, 'baseSeq');
  const throughSeq = _sequence(complete.throughSeq, 'throughSeq');
  if (throughSeq < baseSeq) throw new TypeError('throughSeq must be greater than or equal to baseSeq');
  return { type: 'terminal-bootstrap-flush-complete', id: _id(complete.id), baseSeq, throughSeq };
}

// Same wire shape isValidSurfaceMouse enforces (exactly the two named keys), normalized with
// the same normalizers frame-emitter.js uses -- never a copy of the fold logic.
function _mouse(value) {
  const mouse = _object(value, 'mouse');
  _onlyKeys(mouse, new Set(['tracking', 'encoding']));
  return { tracking: normalizeMouseTracking(mouse.tracking), encoding: normalizeMouseEncoding(mouse.encoding) };
}

function _archiveRow0(value) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError('archiveRow0 must be a non-negative safe integer or null');
  return parsed;
}

function composeTerminalBootstrapResult(input) {
  const source = _object(input, 'terminal bootstrap result');
  const unchanged = source.unchanged === true;
  _onlyKeys(source, unchanged
    ? new Set(['id', 'baseSeq', 'unchanged', 'gridRevision', 'surfaceEpoch', 'mouse'])
    : new Set(['id', 'baseSeq', 'cols', 'rows', 'ansi', 'mode', 'archiveRow0', 'gridRevision', 'surfaceEpoch', 'mouse']));
  // The reservation's own gridRevision/surfaceEpoch ride the bootstrap result
  // so the browser can commit a real baseline tuple from the seed instead of forcing a keyframe
  // (frame-emitter.js's activateBootstrap no longer sets baselineInvalid). Numbers only,
  // validated exactly like baseSeq.
  const common = {
    type: 'terminal-bootstrap-result',
    id: _id(source.id),
    baseSeq: _sequence(source.baseSeq, 'baseSeq'),
    gridRevision: _sequence(source.gridRevision, 'gridRevision'),
    surfaceEpoch: _sequence(source.surfaceEpoch, 'surfaceEpoch'),
  };
  if (unchanged) {
    const unchangedResult = { ...common, mode: 'unchanged' };
    if (source.mouse !== undefined) unchangedResult.mouse = _mouse(source.mouse);
    return _bounded(unchangedResult);
  }
  if (typeof source.ansi !== 'string') throw new TypeError('ansi must be a string');
  if (source.mode !== undefined && source.mode !== 'base' && source.mode !== 'keyframe') {
    throw new TypeError('mode must be base or keyframe');
  }
  // 'keyframe' is a full-viewport ANSI repaint (CUP+SGR0+EL2 per row) built from
  // computeAnsiPatch(EMPTY_GRID, grid, { keyframe: true }) -- it never carries RIS (\x1bc) or
  // ESC[3J, so applying it never wipes a client's already-populated scrollback. 'base' keeps the
  // legacy addon-serialize RIS+snapshot shape for a cold client with nothing to preserve.
  const mode = source.mode === 'keyframe' ? 'keyframe' : 'base';
  // The client identity-seam anchor,
  // carried ONLY on a 'base' bootstrap -- a 'keyframe' leaves the client's already-populated
  // buffer (and whatever identity it already holds) untouched, so there is nothing new to
  // anchor. `source.archiveRow0` is undefined for any caller that never supplies it (the
  // field is simply omitted from the wire shape, same absent-otherwise convention as
  // `mode` itself); explicitly `null` when the worker reports the identity unknown.
  const result = {
    ...common,
    mode,
    cols: _grid(source.cols, 'cols'),
    rows: _grid(source.rows, 'rows'),
    ansi: source.ansi,
  };
  if (mode === 'base' && source.archiveRow0 !== undefined) result.archiveRow0 = _archiveRow0(source.archiveRow0);
  if (source.mouse !== undefined) result.mouse = _mouse(source.mouse);
  return _bounded(result);
}

// A repaint is not complete until the cursor is placed. This is the server-side
// twin of the client's frame rule (public/js/state-sync-client.js:938-942): CUP to the mirror's
// 1-based row/col, then DECTCEM ?25h/?25l for visibility. An absent cursor -- or a non-positive,
// non-integer row/col -- appends nothing, exactly the client's own guard, so a grid with no cursor
// mints byte-identical bytes and this can never invent a position the mirror did not state.
function appendBootstrapCursor(bodyAnsi, cursor) {
  if (!cursor || typeof cursor !== 'object') return bodyAnsi;
  const row = cursor.row;
  const col = cursor.col;
  if (!Number.isInteger(row) || row <= 0 || !Number.isInteger(col) || col <= 0) return bodyAnsi;
  return bodyAnsi + '\x1b[' + row + ';' + col + 'H' + (cursor.visible === false ? '\x1b[?25l' : '\x1b[?25h');
}

// The keyframe bootstrap ansi: the full-viewport repaint (CUP+SGR0+EL2 per row, no RIS/ESC[3J) with
// the cursor tail appended from the SAME grid object the body was computed from -- one extract, one
// instant, so the body and the tail can never describe two different frames.
function keyframeBootstrapAnsi(grid) {
  return appendBootstrapCursor(
    computeAnsiPatch(EMPTY_GRID, grid, { keyframe: true }).ansi,
    grid && grid.cursor,
  );
}

module.exports = {
  MAX_TERMINAL_BOOTSTRAP_BYTES,
  parseTerminalBootstrapRequest,
  parseTerminalBootstrapAck,
  parseTerminalBootstrapReady,
  parseTerminalBootstrapFlushComplete,
  composeTerminalBootstrapResult,
  truncateBootstrapAnsi,
  appendBootstrapCursor,
  keyframeBootstrapAnsi,
};
