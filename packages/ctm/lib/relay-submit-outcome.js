'use strict';

// The hub relay's ANSWER for a relayed `submit-prompt` that never reached a ready box socket.
//
// A browser `submit-prompt` for a box-owned (mirror) session is carried by lib/remote-machine-link.js
// over a per-hub-socket "viewer link". Seven exits used to lose that frame with no reply to the
// originating socket. Every one of them now answers with a typed
// `submit-prompt-status` built here, and logs exactly one `[relay-submit]` line.
//
// lib/remote-machine-link.js is at its 1500-line cap (lint/file-size.config.json), so every new
// helper for this lane lives in THIS module — the same precedent set by lib/relay-socket-retirement.js
// and lib/remote-machine-link-helpers.js. The module owns no link, socket or timer: the two settle
// helpers take the relay's own primitives (`sendFrame`) injected, so the relay never has to grow.

const crypto = require('node:crypto');

// the CLOSED vocabulary of relay outcomes a browser can be told. tests/remote-machine-link-
// submit-settle.test.js enumerates this array and requires every member to be produced by some
// scenario, so growing it without a reachable exit fails the test instead of silently shipping.
const RELAY_SUBMIT_REASONS = Object.freeze([
  'relay_link_closed',
  'relay_queue_full',
  'relay_send_failed',
  'relay_no_link',
  'relay_link_closed_unsent',
  'relay_link_closed_inflight',
  'relay_route_expired',
  'relay_refused',
]);

// fixed English strings, one per reason; the browser renders `message` verbatim.
const RELAY_SUBMIT_MESSAGES = Object.freeze({
  relay_link_closed: "The connection to the session's machine closed before the prompt was sent.",
  relay_queue_full: "Too many messages were waiting for the session's machine.",
  relay_send_failed: "The prompt could not be sent to the session's machine.",
  relay_no_link: "The session's machine is not reachable right now.",
  relay_link_closed_unsent: "The connection to the session's machine closed before the prompt was sent.",
  relay_link_closed_inflight: "The connection to the session's machine closed before it confirmed the prompt.",
  relay_route_expired: "The session's machine did not confirm the prompt in time.",
  relay_refused: "The session's machine refused the prompt.",
});

// The same bounds lib/remote-machine-link-helpers.js `_string` applies (200 for ids, 40 for source),
// restated here so this module has no require of the relay back.
const ID_MAX = 200;
const SOURCE_MAX = 40;
const CMID_HASH_CHARS = 12;
// at most one `[relay-submit]` line per (outcome, reason) per second; suppressed lines are
// counted and reported on that key's NEXT printed line.
const LOG_RATE_MS = 1000;

function _bounded(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** build the hub's own `submit-prompt-status` for a relay outcome. Pure. */
function relaySubmitStatus(msg, reason, { code = '', retryable = true, recoveryAction = 'retry' } = {}) {
  return {
    type: 'submit-prompt-status',
    id: _bounded(msg && (msg.id || msg.sessionId), ID_MAX),
    clientMessageId: _bounded(msg && msg.clientMessageId, ID_MAX),
    status: 'needs_attention',
    signal: 'relay',
    reason, // one of RELAY_SUBMIT_REASONS
    code,
    retryable,
    recoveryAction, // 'retry' except relay_refused -> 'review'
    source: _bounded(msg && msg.source, SOURCE_MAX) || 'web',
    message: RELAY_SUBMIT_MESSAGES[reason], // fixed English strings, table above
  };
}

/** The status frame for a pending ENTRY whose original frame was not kept (fallback shape). */
function _statusForEntry(entry, reason, opts) {
  return relaySubmitStatus(entry.msg || {
    type: 'submit-prompt', id: entry.sessionId, clientMessageId: entry.clientMessageId,
  }, reason, opts);
}

// ---------------------------------------------------------------------------------------------
// the one log line per relayed-submit outcome, plus the outcome counters.
// ---------------------------------------------------------------------------------------------

// '<outcome>:<reason>' -> n
const _counters = new Map();
// '<outcome>\u0000<reason>' -> { at, suppressed }
const _rate = new Map();

function _cmidHash(clientMessageId) {
  const id = _bounded(clientMessageId, ID_MAX);
  if (!id) return '-';
  return crypto.createHash('sha256').update(id).digest('hex').slice(0, CMID_HASH_CHARS);
}

function _formatLine(outcome, reason, msg, link, suppressed) {
  const machine = _bounded(link && link.machineInstanceId, ID_MAX) || '-';
  const sessionId = _bounded(msg && (msg.id || msg.sessionId), ID_MAX);
  const ready = link && link.ready ? 1 : 0;
  const gen = Number((link && link.generation) || 0) || 0;
  const suffix = suppressed > 0 ? ` suppressed=${suppressed}` : '';
  return `[relay-submit] outcome=${outcome} reason=${reason || '-'} machine=${machine} `
    + `session=${sessionId ? sessionId.slice(0, 8) : '-'} cmid=${_cmidHash(msg && msg.clientMessageId)} `
    + `ready=${ready} gen=${gen}${suffix}`;
}

/**
 * one line per relayed-submit outcome, rate-limited per (outcome, reason) to 1/s. Suppressed
 * lines are counted and appended to the key's next printed line as ` suppressed=N`. The raw
 * clientMessageId is never logged (only its sha256 prefix) and `msg.data` never is at all.
 * `outcome` is one of forwarded|queued|flushed|settled|refused|dropped. Never throws: a log sink
 * fault must not break the relay.
 */
function logRelaySubmit(log, { outcome, reason, msg, link, now } = {}) {
  const out = _bounded(outcome, 40) || '-';
  const r = _bounded(reason, 60);
  const counterKey = `${out}:${r || '-'}`;
  _counters.set(counterKey, (_counters.get(counterKey) || 0) + 1);
  const t = typeof now === 'number' ? now : Date.now();
  const key = `${out}\u0000${r}`;
  const entry = _rate.get(key);
  if (entry && t - entry.at < LOG_RATE_MS) {
    entry.suppressed += 1;
    return;
  }
  const suppressed = entry ? entry.suppressed : 0;
  _rate.set(key, { at: t, suppressed: 0 });
  const quiet = out === 'forwarded' || out === 'queued' || out === 'flushed';
  const sink = log && (quiet ? log.log : log.warn);
  if (typeof sink !== 'function') return;
  try {
    sink.call(log, _formatLine(out, r, msg, link, suppressed));
  } catch {
    // expected: a log sink fault must never break relayed prompt delivery
  }
}

/** Counters keyed '<outcome>:<reason>' (the reason is '-' when the outcome carries none). */
function relaySubmitCounters() {
  const out = {};
  for (const [key, count] of _counters) out[key] = count;
  return out;
}

/** Test seam: the counters and the rate-limit windows are module state and must not leak. */
function _resetForTests() {
  _counters.clear();
  _rate.clear();
}

// ---------------------------------------------------------------------------------------------
// settle the submit-prompt routes a closing (or expired) route can no longer answer.
// ---------------------------------------------------------------------------------------------

/**
 * settle ONE pending `submit-prompt` entry — answer its ORIGIN ctx with `reason`, to the
 * entry's own ctx only, and never throw. `io` is the relay's seam: `{ sendFrame, log, now, link }`.
 */
function settleSubmitRoute(entry, reason, io = {}) {
  if (!entry) return;
  logRelaySubmit(io.log, { outcome: 'settled', reason, msg: entry.msg, link: io.link, now: io.now });
  io.sendFrame(entry.ctx, _statusForEntry(entry, reason));
}

/**
 * answer a relay failure for a `submit-prompt` to its origin (`io` as above); a no-op (and
 * false) for every other frame type, so the caller's local path is untouched.
 */
function answerSubmitRelayFailure(ctx, msg, reason, io = {}) {
  if (!msg || msg.type !== 'submit-prompt') return false;
  logRelaySubmit(io.log, { outcome: 'dropped', reason, msg, link: io.link, now: io.now });
  io.sendFrame(ctx, relaySubmitStatus(msg, reason));
  return true;
}

/**
 * called FIRST in closeLink — before the link's own teardown drops the queue.
 *
 * 1) every `submit-prompt` still in `link.pendingSends` was NEVER sent upstream: answer its pending
 *    entry's own ctx with `relay_link_closed_unsent` and delete that entry;
 * 2) every remaining `link.pending` entry whose `requestType === 'submit-prompt'` WAS sent but never
 *    reached a terminal status: answer `entry.ctx` with `relay_link_closed_inflight` and delete it;
 * 3) the queue is emptied.
 */
function settleSubmitRoutes(link, { pendingKey, sessionIdsOf, sendFrame, log, now }) {
  if (!link) return;
  const io = { sendFrame, log, now, link };
  for (const queued of link.pendingSends) {
    if (!queued || queued.type !== 'submit-prompt') continue;
    const sessionId = sessionIdsOf(queued)[0] || '';
    const cmid = _bounded(queued.clientMessageId, ID_MAX);
    const exact = pendingKey(sessionId, queued);
    let found = null;
    for (const [key, entry] of link.pending) {
      if (entry.requestType !== 'submit-prompt' || entry.sessionId !== sessionId) continue;
      if (key === exact || entry.clientMessageId === cmid) { found = { key, entry }; break; }
    }
    if (!found) {
      // No remembered route to correlate an origin ctx with: count the outcome, answer nobody (a
      // PENDING_MAX eviction / TTL prune already answered this frame's own entry).
      logRelaySubmit(log, { outcome: 'settled', reason: 'relay_link_closed_unsent', msg: queued, link, now });
      continue;
    }
    link.pending.delete(found.key);
    settleSubmitRoute(found.entry, 'relay_link_closed_unsent', io);
  }
  link.pendingSends.length = 0;
  for (const [key, entry] of [...link.pending]) {
    if (entry.requestType !== 'submit-prompt') continue;
    link.pending.delete(key);
    settleSubmitRoute(entry, 'relay_link_closed_inflight', io);
  }
}

module.exports = {
  RELAY_SUBMIT_REASONS,
  RELAY_SUBMIT_MESSAGES,
  relaySubmitStatus,
  logRelaySubmit,
  relaySubmitCounters,
  settleSubmitRoute,
  settleSubmitRoutes,
  answerSubmitRelayFailure,
  _resetForTests,
};
