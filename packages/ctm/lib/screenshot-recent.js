'use strict';

// The server's short
// memory of recent HOTKEY captures.
//
// Why it exists: the screenshot broadcast goes to every OPEN socket (`readyState === 1` only), so a
// capture that lands while a tab is reconnecting — or that the page failed to open for any reason —
// used to vanish with no trace. The ring keeps the last
// few captures for ten minutes and `GET /api/screenshot/recent` hands the unopened ones back, so a
// refresh, a dead socket or a hidden tab still surfaces the shot.
//
// In-memory only, by design: a CTM restart forgets the ring, which is acceptable because the PNG
// stays on disk in the images directory.
//
// Every function takes an injectable `now` so the TTL and the ordering are unit-testable without
// clock games (the same convention as lib/screenshot-... client-side pure cores).

const SCREENSHOT_RECENT_MAX = 5;
const SCREENSHOT_RECENT_TTL_MS = 10 * 60 * 1000;

// A capture's ring entry state. `pending` is the only state `recent()` returns; the other two mean a
// page already acted on it (opened its editor, or dismissed the card), so it must not resurface.
const PENDING = 'pending';
const OPENED = 'opened';
const DISMISSED = 'dismissed';
const ACK_ACTIONS = new Set([OPENED, DISMISSED]);

// One ring. `remember`/`recent`/`ack` are pure over `now`; the factory exists so a test (or a second
// instance) can hold its own ring rather than sharing the module singleton below.
function createScreenshotRecentStore({ max = SCREENSHOT_RECENT_MAX, ttlMs = SCREENSHOT_RECENT_TTL_MS } = {}) {
  let entries = []; // newest first

  function _prune(now) {
    entries = entries.filter((entry) => (now - entry.ts) <= ttlMs);
  }

  // Record one hotkey capture. Called right after `sessionEvents.emit('screenshot-captured', result)`.
  // A capture with no filename is not rememberable (there is nothing to name back to the page).
  function remember(capture, now = Date.now()) {
    const filename = capture && capture.filename ? String(capture.filename) : '';
    if (!filename) return null;
    const ts = Number.isFinite(capture && capture.ts) ? capture.ts : now;
    entries = entries.filter((entry) => entry.filename !== filename);
    entries.unshift({ filename, ts, openedBy: null, state: PENDING });
    if (entries.length > max) entries = entries.slice(0, max);
    return entries[0];
  }

  // The unopened, unexpired captures, newest first, capped at `max` (already the ring size).
  function recent(now = Date.now()) {
    _prune(now);
    return entries
      .filter((entry) => entry.state === PENDING)
      .slice()
      .sort((a, b) => b.ts - a.ts)
      .map((entry) => ({ filename: entry.filename, ts: entry.ts, ageMs: Math.max(0, now - entry.ts) }));
  }

  // Mark one capture opened (by `clientId`) or dismissed. Returns false when the ring has no such
  // capture — the route answers 404 `unknown_capture` then. Idempotent: a repeat ack is a no-op `true`.
  function ack(filename, action, clientId = null, now = Date.now()) {
    if (!ACK_ACTIONS.has(action)) return false;
    _prune(now);
    const entry = entries.find((candidate) => candidate.filename === String(filename || ''));
    if (!entry) return false;
    entry.state = action;
    if (action === OPENED) entry.openedBy = clientId == null ? 'opened' : String(clientId);
    return true;
  }

  return { remember, recent, ack };
}

// The process-wide ring the hotkey capture path writes and the two HTTP routes read.
const _recentStore = createScreenshotRecentStore();

const _rememberHotkeyCapture = (capture, now) => _recentStore.remember(capture, now);
const _recentHotkeyCaptures = (now) => _recentStore.recent(now);
const _ackHotkeyCapture = (filename, action, clientId, now) => _recentStore.ack(filename, action, clientId, now);

// --- HTTP glue -------------------------------------------------------------------------
// The two routes live here, not in api-prompts.js, because that file is frozen at its line count
// (lint/file-size-freeze.json): the ring is this module's state, so its routes belong beside it.

function _json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function _readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); } // expected: a malformed/empty body is not a route failure — the action check below rejects it
    };
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', done);
    req.on('error', done);
    req.on('aborted', done);
  });
}

/** GET /api/screenshot/recent — the unopened captures younger than the TTL, newest first. */
function handleScreenshotRecent(req, res) {
  _json(res, 200, { captures: _recentHotkeyCaptures() });
}

/** POST /api/screenshot/recent/:filename/ack — body { action: 'opened' | 'dismissed' }. */
async function handleScreenshotRecentAck(req, res, url) {
  const body = await _readJsonBody(req);
  const action = body && body.action;
  if (action !== OPENED && action !== DISMISSED) return _json(res, 400, { error: 'invalid_action' });
  let filename = '';
  try { filename = decodeURIComponent(String(url.pathname).replace('/api/screenshot/recent/', '').replace(/\/ack$/, '')); }
  catch { filename = String(url.pathname); } // expected: a malformed escape never matches a capture — the ack below 404s
  if (!_ackHotkeyCapture(filename, action)) return _json(res, 404, { error: 'unknown_capture' });
  return _json(res, 200, { ok: true });
}

module.exports = {
  SCREENSHOT_RECENT_MAX,
  SCREENSHOT_RECENT_TTL_MS,
  createScreenshotRecentStore,
  handleScreenshotRecent,
  handleScreenshotRecentAck,
  _rememberHotkeyCapture,
  _recentHotkeyCaptures,
  _ackHotkeyCapture,
};
