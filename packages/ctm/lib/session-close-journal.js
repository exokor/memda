'use strict';

// ONE persistent record per
// ACCEPTED session close, written through the shared lifecycle journaller BEFORE any teardown
// (the `_closing` flag, the close broadcast, the PTY signal, the startup-task retirement).
//
// Why this exists: a hub close was visible in the logs but nothing recorded WHO asked for it —
// not the browser ×, not a
// peer CTM, not an internal pass. This module answers that observability question and nothing else: it
// is not a permission, not a veto, and not a claim that an unwanted close can no longer happen.
//
// What it deliberately does NOT do:
//   * it never reads a field from the incoming message — `source` is a static server call-site label
//     and `reason` is the caller's own close label, so a spoofed wire field changes nothing;
//   * it keeps `source` and `triggerSource` distinct: a program cascade relabels the immediate
//     `source` per session (`program-close-cascade`/`program-close-em`) but carries the ORIGINAL
//     caller's `source` forward as `triggerSource`, so a cleanup request and a group request that
//     both arrive with `ws === null` do not collapse to the same record;
//   * it never dumps `auth` (no tokenLabel, tokenHashPrefix, grantedPeerIds, scopes, …), a request
//     body, headers, an IP, a URL, a cwd or a session title — only the six auth scalars below;
//   * it never calls the database and never blocks a close: one synchronous append, exactly like the
//     lifecycle breadcrumbs (lib/lifecycle-journal.js), which owns the 8 MiB single rotation.
//
// Persistence honesty: `appendFileSync` returns once the line is handed to the OS, so this is
// RESTART-persistent, not power-loss-proof, and not an fsync guarantee. A write failure returns false
// through the existing journaller (warn-once) and never changes what the close itself does.

const path = require('path');
const { getDataDir } = require('./data-dir');
const { appendLifecycleLine } = require('./lifecycle-journal');
const { isPeerSocket } = require('./remote-machine-link-helpers');

const JOURNAL_FILENAME = 'session-close-journal.jsonl';
const SCHEMA_VERSION = 1;
const EVENT_NAME = 'session-close-accepted';
const MAX_FIELD_CHARS = 128;
const DEFAULT_REASON = 'kill';
const DEFAULT_SOURCE = 'close-session-by-owner';

/**
 * A bounded scalar string, or null. Only a real string is accepted (`String(42)` is NOT a label), it
 * is trimmed so a blank or whitespace-only value reads as "unknown", and it is truncated to
 * MAX_FIELD_CHARS so one close can never write an unbounded line.
 * @returns {string|null}
 */
function _boundedString(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, MAX_FIELD_CHARS) : null;
}

/**
 * The socket generation as a safe finite number, or null when it is missing/unparseable. A number or a
 * non-blank numeric string is accepted; `null`, `''`, an object and `NaN`/`Infinity` are all "unknown".
 * @returns {number|null}
 */
function _socketGeneration(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The server-resolved provenance of the closing request. `ws === null` is an INTERNAL
 * caller (a server pass, a program cascade lane); an `isPeerSocket` socket is a PEER CTM (another
 * machine's viewer/control/reach link); anything else is a plain SOCKET — which says the transport,
 * never that a human pressed ×. Missing auth stays `null` ("unknown"), never `false`: an unauthenticated
 * socket is not the same statement as an unknown one.
 */
function _actorOf(ws) {
  const actor = {
    kind: 'internal',
    authenticated: null,
    isLoopback: null,
    source: null,
    transport: null,
    peerInstanceId: null,
    deviceId: null,
    clientId: null,
    socketGeneration: null,
  };
  if (!ws || typeof ws !== 'object') return actor;
  actor.kind = isPeerSocket(ws) ? 'peer' : 'socket';
  const auth = ws.auth && typeof ws.auth === 'object' ? ws.auth : null;
  if (auth) {
    if (typeof auth.authenticated === 'boolean') actor.authenticated = auth.authenticated;
    if (typeof auth.isLoopback === 'boolean') actor.isLoopback = auth.isLoopback;
    actor.source = _boundedString(auth.source);
    actor.transport = _boundedString(auth.transport);
    // A sync peer carries `peerInstanceId`; a reach principal carries `reachPeerInstanceId`
    // (lib/auth-context.js) — the same fallback lib/remote-machine-link.js uses for its audit row.
    actor.peerInstanceId = _boundedString(auth.peerInstanceId) || _boundedString(auth.reachPeerInstanceId);
    actor.deviceId = _boundedString(auth.deviceId);
  }
  actor.clientId = _boundedString(ws.clientId);
  actor.socketGeneration = _socketGeneration(ws.socketGeneration);
  return actor;
}

/** The server's own observation instant as ISO 8601, from the injected clock (never from a message). */
function _isoAt(now) {
  let ms = null;
  try {
    ms = typeof now === 'function' ? Number(now()) : null;
  } catch {
    ms = null; // expected: an injected clock that throws is "no reading", not a failed close
  }
  const instant = Number.isFinite(ms) ? ms : Date.now();
  return new Date(instant).toISOString();
}

/**
 * Append ONE accepted-close record. Returns true when the line was written, false on any failure or on
 * an unusable `sessionId` — it NEVER throws, so a journaller fault can never change what a
 * close does.
 *
 * @param {{sessionId:string, reason?:string, source?:string, ws?:object|null}} args `reason` is the
 *   caller's own close label and `source` its static call-site label; neither is ever read from a
 *   message. `triggerSource` defaults to `source` and is what a program CASCADE preserves: the lane
 *   and EM closes keep their own immediate `source` (`program-close-cascade`/`program-close-em`)
 *   while `triggerSource` still names the server pass that asked for the whole close.
 *   `ws` is the closing socket, or null for an internal caller.
 * @param {{journalPath?:string, fsModule?:object, now?:Function}} [opts] test seams only: the journal
 *   path, the filesystem, and the clock. Production passes none of them.
 * @returns {boolean}
 */
function appendSessionCloseRecord(args, opts) {
  try {
    const {
      sessionId, reason = DEFAULT_REASON, source = DEFAULT_SOURCE, triggerSource = source, ws = null,
    } = args || {};
    const { journalPath, fsModule, now = Date.now } = opts || {};
    // No session id, no record: an accepted close always names the session it closes.
    const id = _boundedString(sessionId);
    if (!id) return false;
    const filePath = typeof journalPath === 'string' && journalPath
      ? journalPath
      : path.join(getDataDir(), JOURNAL_FILENAME);
    const record = {
      schema: SCHEMA_VERSION,
      event: EVENT_NAME,
      id,
      at: _isoAt(now),
      reason: _boundedString(reason) || DEFAULT_REASON,
      source: _boundedString(source) || DEFAULT_SOURCE,
      triggerSource: _boundedString(triggerSource) || DEFAULT_SOURCE,
      actor: _actorOf(ws),
    };
    return appendLifecycleLine(filePath, record, fsModule ? { fsModule } : {}) === true;
  } catch {
    return false; // a close must never be lost to its own diagnostic
  }
}

module.exports = {
  JOURNAL_FILENAME,
  SCHEMA_VERSION,
  EVENT_NAME,
  MAX_FIELD_CHARS,
  DEFAULT_REASON,
  DEFAULT_SOURCE,
  appendSessionCloseRecord,
};
