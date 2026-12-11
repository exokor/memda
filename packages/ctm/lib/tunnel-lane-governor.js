'use strict';

/**
 * Tunnel lane governor + mobile broadcast diet — devtunnel egress truth.
 *
 * A phone's open socket in the LIST view received 2.70 MB/h of WebSocket pushes
 * it mostly cannot use — `session-activity` (1,162 B every 3 s) plus 16,016 B
 * `review-projects-updated` frames the phone has no handler for — and a pathological detail view
 * could spend the month's 5 GB quota in an afternoon. Both halves are deterministic consequences
 * of facts the server already holds: no flag, no setting, no client cooperation.
 *
 *   mobile broadcast diet — `_wsSend` (server.js, the single push funnel; the `frame`
 *        channel bypasses it and is out of scope) drops, for sockets whose
 *        `ws.clientBuild.surface === 'mobile'`, the message types the phone has NO handler for
 *        (the handled set is the union of every `msg.type === '…'` branch in public/m/app.js).
 *        `isMobileDroppedChannel` is that rule; `dropCounters()` is diagnostics only.
 *
 *   tunnel lane governor — for every socket the caller tracks (the tunnel-classified ones)
 *        `ws._socket.bytesWritten` is sampled every GOVERNOR_SAMPLE_MS into a trailing-hour list;
 *        above TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR the socket enters *economy*: stream-class
 *        messages are coalesced to the newest per (socket, sessionId || channel) and flushed every
 *        _ECONOMY_INTERVAL_MS, with exactly one `tunnel-economy` frame on entry and one on
 *        exit (below TUNNEL_ECONOMY_EXIT_RATIO of the budget). Interactive/bulk classes are
 *        untouched. `bytesWritten` is post-compression, the same source the egress ledger samples.
 *
 * Like lib/tunnel-egress-ledger.js this is a dependency-injected core (clock + timers + send) so
 * tests use fake time and fake sockets and nothing here is gated by an env flag.
 */

const { classifyWsPayload } = require('./ws-send-admission');

// The types the phone has NO handler for (public/m/app.js: the union of every `msg.type === '…'`
// branch is approval-refinement-warning, attention-dismiss, auth-error, data-changed,
// delegate-pref-changed, hello, lead-model-request, pong, remote-submission-status,
// server-restarting, session-activity, session.status, sessions, stream-event, stream-init,
// stream-resync, terminal-tail, terminal-tail-error, transport-origin-rotated, memda-error,
// memda-history, memda-model, memda-progress, memda-response, memda-transcript-append, memda-user,
// work-state). `session.status` is deliberately NOT here.
const MOBILE_DROPPED_CHANNELS = Object.freeze(new Set([
  'review-projects-updated',   // server.js _broadcastReviewProjectsUpdated, 16,016 B measured
  'stream-status',             // sessionStream 'status' + the 30 s snapshot timer
  'lifecycle-pressure',        // server.js _sendLifecyclePressureStatus
  'session.needsSetup', 'session.sessionToken', 'subagent', 'terminal.capture', // telemetry receiver fan-out
]));

// A mobile-surface client is served the live-status heartbeat at most once per interval.
const MOBILE_ACTIVITY_INTERVAL_MS = 15_000;
// The trailing-hour egress budget a single tunnel socket may spend before it is coalesced.
const TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR = 15 * 1024 * 1024;
// Coalesced stream payloads are flushed at this cadence while a socket is in economy.
const TUNNEL_ECONOMY_INTERVAL_MS = 5_000;
// Hysteresis — economy ends only once the trailing hour is below this share of the budget.
const TUNNEL_ECONOMY_EXIT_RATIO = 0.5;
// How often ws._socket.bytesWritten is sampled into the trailing-hour window.
const GOVERNOR_SAMPLE_MS = 10_000;

const HOUR_MS = 3600_000;

function _socketBytesWritten(socket) {
  const n = Number(socket && socket.bytesWritten);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// The traffic class of a message, from the channel the caller already resolved (`opts.channel`
// || the decoded `type`) plus the class `_wsSend` may have resolved explicitly (`opts.class` —
// the live-status heartbeat sends `session-activity` as `{ class: 'stream', channel: 'heartbeat' }`).
// The classification is delegated with
// the ACTUAL payload plus the caller's class and channel — a synthetic `{ type: channel }` object
// threw away the lifecycle fields (recordType/partType) that make a memda-transcript-append opener
// a control notification rather than a replaceable sample, which in economy let progress replace a
// queued opener. `classifyWsPayload` stays the one authority for the class split.
function _channelClass(channel, payload, cls) {
  return classifyWsPayload(payload, cls, channel);
}

function createTunnelLaneGovernor({ now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval, send } = {}) {
  const tracked = new Map();
  const dropCounts = {};
  const nowMs = () => (typeof now === 'function' ? Number(now()) || 0 : Date.now());

  function _emit(ws, message) {
    if (typeof send !== 'function') return;
    try { send(ws, JSON.stringify(message)); } catch { /* expected: a transport failure never breaks the governor */ }
  }

  function _economyFrame(active, hourBytes) {
    return {
      type: 'tunnel-economy',
      active,
      reason: 'budget',
      hourBytes: Math.max(0, Math.round(Number(hourBytes) || 0)),
      budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
    };
  }

  // Trailing-hour counter delta. The window keeps the newest sample at/older than the cutoff as its
  // baseline, so `newest.bytes - oldest.bytes` covers ~1 h (never less: the sample cadence is the
  // only slack, and erring high only engages economy earlier — the safe direction for a budget).
  function _hourBytes(entry, atMs) {
    const samples = entry.samples;
    const cutoff = atMs - HOUR_MS;
    let drop = 0;
    while (drop + 1 < samples.length && samples[drop + 1].atMs <= cutoff) drop += 1;
    if (drop > 0) samples.splice(0, drop);
    if (samples.length < 2) return 0;
    return Math.max(0, samples[samples.length - 1].bytes - samples[0].bytes);
  }

  function _flush(ws, entry) {
    if (!entry.pending.size) return;
    const pending = [...entry.pending.values()];
    entry.pending.clear();
    if (!ws || ws.readyState !== 1) return;
    for (const payload of pending) {
      try { send(ws, payload); } catch { /* expected: a transport failure never breaks the flush */ }
    }
  }

  function _stopFlush(entry) {
    if (entry.flushTimer && typeof clearIntervalFn === 'function') clearIntervalFn(entry.flushTimer);
    entry.flushTimer = null;
  }

  function _startFlush(ws, entry) {
    if (entry.flushTimer || typeof setIntervalFn !== 'function') return;
    entry.flushTimer = setIntervalFn(() => _flush(ws, entry), TUNNEL_ECONOMY_INTERVAL_MS);
    if (entry.flushTimer && typeof entry.flushTimer.unref === 'function') entry.flushTimer.unref();
  }

  function _evaluate(ws, entry) {
    const at = nowMs();
    const hourBytes = _hourBytes(entry, at);
    entry.hourBytes = hourBytes;
    if (!entry.economy) {
      if (hourBytes > TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR) {
        entry.economy = true;
        _emit(ws, _economyFrame(true, hourBytes));
        _startFlush(ws, entry);
      }
      return;
    }
    if (hourBytes < TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR * TUNNEL_ECONOMY_EXIT_RATIO) {
      entry.economy = false;
      _stopFlush(entry);
      _flush(ws, entry); // leaving economy flushes immediately — no payload waits on the tick
      _emit(ws, _economyFrame(false, hourBytes));
    }
  }

  function _sample(ws, entry) {
    if (entry.closed) return;
    entry.samples.push({ atMs: nowMs(), bytes: _socketBytesWritten(ws && ws._socket) });
    _evaluate(ws, entry);
  }

  function _drop(ws, entry) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.sampleTimer && typeof clearIntervalFn === 'function') clearIntervalFn(entry.sampleTimer);
    entry.sampleTimer = null;
    _stopFlush(entry);
    entry.pending.clear(); // a closed socket's pending map is dropped, never flushed
    tracked.delete(ws);
  }

  // track(ws): start sampling this socket's post-compression egress; stops and forgets on 'close'.
  function track(ws) {
    if (!ws || tracked.has(ws)) return;
    const entry = {
      samples: [{ atMs: nowMs(), bytes: _socketBytesWritten(ws._socket) }],
      hourBytes: 0,
      economy: false,
      pending: new Map(),
      sampleTimer: null,
      flushTimer: null,
      closed: false,
    };
    tracked.set(ws, entry);
    if (typeof ws.on === 'function') ws.on('close', () => _drop(ws, entry));
    if (typeof setIntervalFn === 'function') {
      entry.sampleTimer = setIntervalFn(() => _sample(ws, entry), GOVERNOR_SAMPLE_MS);
      if (entry.sampleTimer && typeof entry.sampleTimer.unref === 'function') entry.sampleTimer.unref();
    }
  }

  // admit(ws, channel, payload, sessionId, cls): 'send' (untracked, out of economy, or non-stream
  // class) or 'coalesce' — the newest payload per (socket, sessionId || channel) is kept and flushed
  // by the economy tick. `cls` is `_wsSend`'s already-resolved class, when it has one.
  function admit(ws, channel, payload, sessionId, cls) {
    const entry = tracked.get(ws);
    if (!entry || !entry.economy) return 'send';
    if (_channelClass(channel, payload, cls) !== 'stream') return 'send';
    entry.pending.set(String(sessionId || channel || ''), payload);
    return 'coalesce';
  }

  function stateOf(ws) {
    const entry = tracked.get(ws);
    return {
      economy: entry ? entry.economy === true : false,
      hourBytes: entry ? Math.max(0, Number(entry.hourBytes) || 0) : 0,
      budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
    };
  }

  // The mobile-surface diet predicate. Counted per channel for diagnostics only.
  function isMobileDroppedChannel(ws, channel) {
    if (ws?.clientBuild?.surface !== 'mobile') return false;
    const ch = String(channel || '');
    if (!MOBILE_DROPPED_CHANNELS.has(ch)) return false;
    dropCounts[ch] = (dropCounts[ch] || 0) + 1;
    return true;
  }

  function dropCounters() {
    return { ...dropCounts };
  }

  // The two cadence constants ride the instance too, so server.js's heartbeat planner reads the
  // one number without a second require of this module.
  return { track, admit, stateOf, isMobileDroppedChannel, dropCounters, MOBILE_ACTIVITY_INTERVAL_MS, TUNNEL_ECONOMY_INTERVAL_MS };
}

module.exports = {
  createTunnelLaneGovernor,
  MOBILE_DROPPED_CHANNELS,
  MOBILE_ACTIVITY_INTERVAL_MS,
  TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  TUNNEL_ECONOMY_INTERVAL_MS,
  TUNNEL_ECONOMY_EXIT_RATIO,
  GOVERNOR_SAMPLE_MS,
};
