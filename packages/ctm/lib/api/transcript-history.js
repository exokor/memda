'use strict';

const VERSION = 2;
const PAINT_AFTER_WRITE_MS = 2000; // Rows painted within this much BEFORE the file's last write may not be in it yet: the boundary is asked at mtime - this, so a mistake repeats a row and never drops one
const MAX_ANCHOR_ITEM_ID_BYTES = 1024;

// The read-pool codes that mean "the pool itself was
// too busy/timed out/cancelled the request to answer" -- retry the SAME request later, as
// opposed to every other CTM_* code, which means the request was answered and refused (no
// point retrying without a different source). Grepped from lib/read-pool-client.js /
// lib/read-pool-op-registry.js / workers/read-pool-worker.js: CTM_READ_POOL_REQUEST_EXPIRED
// (client-side timeout), CTM_READ_POOL_REQUEST_CANCELLED (aborted, e.g. client disconnect),
// QUEUE_FULL (the request class's queue is saturated), CTM_READ_POOL_INACTIVE (pool shutting
// down/not yet started). None of the *_TOO_LARGE / *_UNDECLARED_OP / *_BAD_PROJECTION /
// *_UNSUPPORTED_OP codes belong here -- those are answered refusals, not retryable pool state.
const RETRYABLE_CODES = new Set([
  'CTM_READ_POOL_REQUEST_EXPIRED', 'CTM_READ_POOL_REQUEST_CANCELLED', 'QUEUE_FULL', 'CTM_READ_POOL_INACTIVE',
]);

// One console.warn per session per minute -- a wedged session refusing on every poll must not
// spam the log. Capped at 1000 entries (oldest evicted first) so a long-lived process serving
// many distinct sessions can't grow this Map without bound.
const MAX_WARN_MAP_ENTRIES = 1000;
const WARN_REARM_MS = 60000;
const _lastWarnAt = new Map();

function _warnRefusalOnce(sessionId, code, reason) {
  const now = Date.now();
  const last = _lastWarnAt.get(sessionId) || 0;
  if (now - last < WARN_REARM_MS) return;
  _lastWarnAt.set(sessionId, now);
  if (_lastWarnAt.size > MAX_WARN_MAP_ENTRIES) {
    _lastWarnAt.delete(_lastWarnAt.keys().next().value);
  }
  console.warn(`[transcript-history] refused ${code}: ${reason} session=${String(sessionId || '').slice(0, 8)}`);
}

function _int(searchParams, name, fallback, min, max) {
  const parsed = Number.parseInt(searchParams.get(name) || '', 10);
  return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback));
}

async function serveTranscriptHistoryV2(options) {
  const { req, res, url, sessionId, provider, defaultCols, dbPath,
    cursorSecret, runReadPoolOp, timeoutMs, recordSessionDiagnostic, cliVersion, askPaintedAfter } = options;
  const requestStartedAt = Date.now();
  const direction = ['older', 'newer', 'around'].includes(url.searchParams.get('direction'))
    ? url.searchParams.get('direction') : 'older';
  const cursor = String(url.searchParams.get('cursor') || '');
  if (cursor.length > 16 * 1024) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, version: VERSION, source: 'transcript',
      state: 'cursor-expired', error: 'invalid_cursor' }));
    return;
  }
  const rawAnchorItemId = url.searchParams.get('anchorItemId');
  const rawAnchorFragmentOffset = url.searchParams.get('anchorFragmentOffset');
  const anchorRequested = rawAnchorItemId !== null || rawAnchorFragmentOffset !== null;
  const rawSeekRatio = url.searchParams.get('seekRatio');
  const seekRequested = rawSeekRatio !== null;
  let seekRatio;
  if (seekRequested) {
    const validSeek = direction === 'around' && cursor && !anchorRequested
      && rawSeekRatio.trim() !== '';
    seekRatio = validSeek ? Number(rawSeekRatio) : NaN;
    if (!Number.isFinite(seekRatio) || seekRatio < 0 || seekRatio > 1) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, version: VERSION, source: 'transcript',
        state: 'cursor-expired', error: 'invalid_seek' }));
      return;
    }
  }
  let anchorFragmentOffset;
  if (anchorRequested) {
    const validOffset = rawAnchorFragmentOffset !== null
      && /^(0|[1-9][0-9]*)$/.test(rawAnchorFragmentOffset);
    anchorFragmentOffset = validOffset ? Number(rawAnchorFragmentOffset) : NaN;
    const validAnchor = direction === 'around' && cursor
      && rawAnchorItemId !== null && rawAnchorItemId.length > 0
      && Buffer.byteLength(rawAnchorItemId, 'utf8') <= MAX_ANCHOR_ITEM_ID_BYTES
      && Number.isSafeInteger(anchorFragmentOffset);
    if (!validAnchor) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, version: VERSION, source: 'transcript',
        state: 'cursor-expired', error: 'invalid_anchor' }));
      return;
    }
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('history request disconnected'));
  req.once('aborted', abort);
  res.once('close', abort);
  try {
    const result = await runReadPoolOp('readTranscriptHistoryWindow', {
      dbPath,
      sessionId,
      provider: String(provider || ''),
      direction,
      cursor,
      maxRows: _int(url.searchParams, 'maxRows', 100, 1, 500),
      maxBytes: _int(url.searchParams, 'maxBytes', 64 * 1024, 4096, 256 * 1024),
      cols: _int(url.searchParams, 'cols', Math.max(1, Number(defaultCols) || 120), 1, 1000),
      // Minutes east of UTC. Defaults to the server's own offset when absent/unparseable
      // (`tz=abc`) -- `_int` already falls back on a non-finite parse.
      tzOffsetMinutes: _int(url.searchParams, 'tz', -new Date().getTimezoneOffset(), -840, 840),
      cursorSecret,
      // The session's known Codex CLI version selects the TUI-parity style table for the raw Codex
      // lane; '' (no live session) renders with the default table.
      cliVersion: String(cliVersion || ''),
      ...(anchorRequested ? { anchorItemId: rawAnchorItemId, anchorFragmentOffset } : {}),
      ...(seekRequested ? { seekRatio } : {}),
    }, {
      requestClass: 'interactive',
      timeoutMs,
      telemetryReason: 'transcript-history-window-v2',
      signal: controller.signal,
    });
    if (controller.signal.aborted || res.destroyed) return;
    // The newest page carries the first painted row the transcript file cannot be assumed to hold ({ epoch, index, fence }; index/fence null when every
    // known row is older) -- the first painted row painted after the file's last write minus 2 s (the draw start) and the boundary asked at the
    // write itself, no slack (`fence`): only rows in [index, fence) may be twinned. `fence` is absent when the host does not answer with it (older host).
    // Absent when the host has no recorder or does not answer: the page never fails for it.
    // `fence` STAYS on the wire for compatibility -- an older client still reads it, and dropping a field is
    // not what the wire contract asks for -- but a client that joins by content ignores it: the seam join is proven by CONTENT (row-join.js findJoin), never
    // by paint time, so the boundary only ever places the painted DRAW start (`index`), never a proof.
    if (result && result.ok === true && typeof askPaintedAfter === 'function' && Number.isFinite(result.snapshot && result.snapshot.mtimeMs)) {
      // The proof belongs to the WINDOW, not to the request
      // shape. The newest window is the one whose answer reaches the transcript's tail -- `newerCursor === null` (the Claude
      // lane sets exactly that when `reachedSnapshotTail`), whether or not the request carried a cursor. The client's
      // ladder re-asks page 0 one second later CURSORED (`refreshSeamPage`: `cursor = raw.olderCursor`, direction `newer`) --
      // the same newest window -- and joins that answer exactly like the entry landing, so an answer that reaches the tail
      // must carry the proof either way: without it the join falls back to the store's contiguous start and 259 un-anchored
      // rows appear below page 0 while scrollTop stays, dropping the live terminal. A cursored answer that still has a
      // `newerCursor` is an older window (or a `newer` page that did not reach the tail) the client never joins: no ask for
      // it. A host that answers with no `newerCursor` field at all predates it, and there the request shape is the only tail
      // signal there is: `!cursor`, exactly as before.
      const windowReachesTail = 'newerCursor' in result ? result.newerCursor === null : !cursor;
      if (windowReachesTail) {
        const reply = await askPaintedAfter(sessionId, result.snapshot.mtimeMs - PAINT_AFTER_WRITE_MS, result.snapshot.mtimeMs).catch(() => null /* expected: the proof is optional; no field is the honest answer */);
        if (reply && reply.known === true && Number.isFinite(reply.epoch)) result.paintedAfter = { epoch: reply.epoch, index: Number.isFinite(reply.paintedAfter) ? reply.paintedAfter : null, ...('paintedFence' in reply ? { fence: Number.isFinite(reply.paintedFence) ? reply.paintedFence : null } : {}) };
        if (controller.signal.aborted || res.destroyed) return;
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return;
    // Carry the refusal's real cause instead of discarding it -- `error.code`/
    // `error.message` used to be dropped here with nothing logged, so a wedged session
    // toasted the same generic string forever with no way to tell why from the server side.
    const code = /^CTM_[A-Z_]+$/.test(String(error && error.code || '')) ? error.code : 'history_window_unavailable';
    const reason = String(error && error.message || '').slice(0, 120);
    const state = RETRYABLE_CODES.has(error && error.code) ? 'retryable-error' : 'source-missing';
    const ms = Date.now() - requestStartedAt;
    if (typeof recordSessionDiagnostic === 'function') {
      recordSessionDiagnostic(sessionId, 'transcript-history-refused', { code, reason, httpStatus: 503, ms });
    }
    _warnRefusalOnce(sessionId, code, reason);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ ok: false, version: VERSION, source: 'transcript',
      state, error: code, reason }));
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
}

module.exports = { serveTranscriptHistoryV2 };
