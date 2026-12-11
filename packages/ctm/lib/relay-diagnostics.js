'use strict';

// The hub relay's diagnostics, in memory only, no control-flow change.
// lib/remote-machine-link.js reports into it; /api/diagnostics/session-viewers reads it (`relay`).
//   keyframeReq: one outcome per relayed browser keyframe-req (forwarded / queued while the link
//                dials / swallowed as the first view / no link), plus the last one per session.
//   frames:      box content frame arrival -> hand-off to a hub browser socket, and that socket's
//                bufferedAmount at send. The arrival stamp is on the same synchronous path as the
//                send, so arriveToSendMs reads ~0; bufferedAmount is the hub-side backlog signal.
// relaySubmit: one counter
//                per relayed `submit-prompt` outcome, keyed '<outcome>:<reason>'. The counters and
//                their rate limiter live in lib/relay-submit-outcome.js; this module only publishes
//                the snapshot on the SAME object the route already reads.
//   viewReconcile: one outcome per full-set
//                `view` the hub relay reconciles for a viewer link — `sent` (the box took it),
//                `droppedNotReady` (the link was still dialing; the frame is held in `link.lastView`
//                and replayed on hello) or `replayedOnHello` (that replay just happened). A `view`
//                the hub never reconciled at all is not counted here.
// upstreamRefused:
//                every box `auth-error` on a hub link is a REFUSED upstream
//                frame — counted by `${type}|${code}` (type = the refused message type), newest 32
//                kept. NO refusal on this lane is "routine noise": unrecorded, the
//                `client-info insufficient_scope` verdict hid 8 000+ refused frames since.
//                The COUNTER lives here; the refusal SESSION row has exactly ONE emitter, the
//                delivery module's `_noteUpstreamRefused` (10 s window per machine+session+type).
//   frameNoViewer: a box CONTENT frame arrived for a session no
//                viewer on that link declares (`count`), and the link's last full-set `view` was
//                re-sent upstream because the box contradicted it (`reasserted`).
//   strayNoViewer: a stray NON-content frame on the hub relay bootstrap-reply route — one for a
//                session the link declares no viewer for — counted by its `type` (truncated to 64
//                chars, newest 64 labels kept). `delivered` counts the terminal-bootstrap HANDSHAKE
//                REPLIES handed to the link's own page socket (`link.viewerCtx`; see
//                lib/remote-machine-link-view.js BOOTSTRAP_REPLY_TYPES). A non-content frame dropped
//                here used to be completely invisible: the box's bootstrap reply to a page that had
//                just switched tabs was discarded with no trace and the page's bootstrap client sat
//                in `await-ready` until its 12 s attempt deadline.
// Writers: lib/remote-machine-link.js and lib/remote-machine-link-view.js
// /api/diagnostics/session-viewers publishes both.

const relaySubmitOutcome = require('./relay-submit-outcome');
// The relay's own pure reader, so a counter key is shaped exactly like the relay shapes it.
// A leaf module that requires nothing back; lib/** stays acyclic.
const { _string } = require('./remote-machine-link-helpers');

const KEYFRAME_REQ_LAST_MAX = 64;
const RELAY_LAST_SLOW_MAX = 16;
const SLOW_ARRIVE_TO_SEND_MS = 250;
const SLOW_BUFFERED_BYTES = 262144;
const RELAY_ARRIVE_MS_EDGES = [0, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, Infinity];
const RELAY_BUFFERED_EDGES = [0, 4096, 65536, 262144, 1048576, Infinity];
const KEYFRAME_REQ_OUTCOMES = ['forwarded', 'queuedNotReady', 'swallowedFirstView', 'noLink'];
const VIEW_RECONCILE_OUTCOMES = ['sent', 'droppedNotReady', 'replayedOnHello'];
// How many refusals the `last` ring keeps (the `byKey` counter itself is never capped).
const UPSTREAM_REFUSED_LAST_MAX = 32;
// How many distinct stray-frame `type` labels the byType counter keeps (the LABEL is bounded
// to 64 chars; this bounds the label SET, so a box that invents types cannot grow the snapshot).
const STRAY_NO_VIEWER_TYPES_MAX = 64;

const histogram = (edges) => ({ edges, counts: edges.map(() => 0) });
const keyframeReq = { forwarded: 0, queuedNotReady: 0, swallowedFirstView: 0, noLink: 0, lastBySession: new Map() };
const frames = {
  count: 0,
  maxArriveToSendMs: 0,
  lastSlow: [],
  arriveToSendMs: histogram(RELAY_ARRIVE_MS_EDGES),
  sendBufferedBytes: histogram(RELAY_BUFFERED_EDGES),
};
const arrivedAt = new WeakMap();
// The per-`view` reconcile outcome counters (lib/remote-machine-link.js is the only writer).
const viewReconcile = { sent: 0, droppedNotReady: 0, replayedOnHello: 0 };
// `${type}|${code}` -> count, plus the newest UPSTREAM_REFUSED_LAST_MAX refusals.
const upstreamRefused = { byKey: new Map(), last: [] };
// Box content frames for a session this link declares no viewer for, and the re-asserts.
const frameNoViewer = { count: 0, reasserted: 0, last: null };
// Stray NON-content frames by `type` (`count`), and how many of them were a bootstrap
// handshake reply actually handed to the link's own page socket (`delivered`).
const strayNoViewer = { count: 0, delivered: 0, byType: new Map(), last: null };

function bump(hist, value) {
  for (let i = 0; i < hist.edges.length; i += 1) {
    if (value <= hist.edges[i]) { hist.counts[i] += 1; return; }
  }
}

/** exactly one outcome per relayed keyframe-req; lastBySession is insertion-ordered, capped at 64. */
function noteKeyframeReq(sessionId, outcome, msg, now) {
  if (!KEYFRAME_REQ_OUTCOMES.includes(outcome)) throw new Error(`relay-diagnostics: unknown keyframe-req outcome ${outcome}`);
  keyframeReq[outcome] += 1;
  const last = keyframeReq.lastBySession;
  if (!last.has(sessionId) && last.size >= KEYFRAME_REQ_LAST_MAX) last.delete(last.keys().next().value);
  last.set(sessionId, {
    at: now,
    outcome,
    haveSeq: Number.isSafeInteger(msg && msg.haveSeq) ? msg.haveSeq : null,
    reason: String((msg && msg.reason) || '').slice(0, 48),
  });
}

/** Exactly one outcome per reconciled full-set `view` (see VIEW_RECONCILE_OUTCOMES). */
function noteViewReconcile(outcome) {
  if (!VIEW_RECONCILE_OUTCOMES.includes(outcome)) throw new Error(`relay-diagnostics: unknown view-reconcile outcome ${outcome}`);
  viewReconcile[outcome] += 1;
}

/** the hub received a box content frame. */
function noteFrameArrived(frame, now) {
  if (frame && typeof frame === 'object') arrivedAt.set(frame, now);
}

/**
 * One box `auth-error` on a hub link — a REFUSED upstream frame. `type` is the
 * refused message type (`messageType` in the box's payload) and `code` its verdict code; the count
 * is keyed `${type}|${code}` and `last` keeps the newest 32 refusals. `now` is the injected clock.
 */
function noteUpstreamRefused({ machineInstanceId, type, code } = {}, now) {
  const refusedType = _string(type, 40);
  const refusedCode = _string(code, 40);
  const key = `${refusedType}|${refusedCode}`;
  upstreamRefused.byKey.set(key, (upstreamRefused.byKey.get(key) || 0) + 1);
  upstreamRefused.last.push({ at: now, machineInstanceId: _string(machineInstanceId, 200), type: refusedType, code: refusedCode });
  if (upstreamRefused.last.length > UPSTREAM_REFUSED_LAST_MAX) upstreamRefused.last.shift();
}

/**
 * Record ONE box `auth-error` received on `link` — the COUNTER above,
 * and nothing else. The refusal SESSION row has exactly ONE emitter, `_noteUpstreamRefused` in
 * lib/remote-machine-link-delivery.js (per machine+session+type, 10 s window), so this path never
 * writes a second row of the same name; `d` supplies the link's clock.
 */
function noteRefusedFrame(link, frame, d) {
  noteUpstreamRefused({
    machineInstanceId: _string(link && link.machineInstanceId, 200),
    type: _string(frame && frame.messageType, 40),
    code: _string(frame && frame.code, 40),
  }, d.now());
}

/** A box CONTENT frame arrived for a session this link declares no viewer for. */
function noteFrameNoViewer({ machineInstanceId, sessionId, now } = {}) {
  frameNoViewer.count += 1;
  frameNoViewer.last = { at: now, machineInstanceId: _string(machineInstanceId, 200), sessionId: _string(sessionId, 200) };
}

/** This link's last full-set `view` was re-sent because the box contradicted it. */
function noteFrameReasserted() {
  frameNoViewer.reasserted += 1;
}

/**
 * A stray NON-content frame on the hub relay bootstrap-reply route — one for a session this link
 * declares no viewer for — counted by its `type` (bounded to 64 chars; the label SET is capped at
 * STRAY_NO_VIEWER_TYPES_MAX, oldest evicted). `delivered` is true when the frame was a
 * terminal-bootstrap handshake reply handed to `link.viewerCtx` (the ONE hub page socket that owns a
 * viewer link), false when it was dropped — today's silent drop is what the counter makes visible.
 */
function noteStrayNoViewer({ machineInstanceId, sessionId, type, delivered = false, now } = {}) {
  const label = _string(type, 64);
  if (!strayNoViewer.byType.has(label) && strayNoViewer.byType.size >= STRAY_NO_VIEWER_TYPES_MAX) {
    strayNoViewer.byType.delete(strayNoViewer.byType.keys().next().value); // evict the oldest label
  }
  strayNoViewer.count += 1;
  if (delivered === true) strayNoViewer.delivered += 1;
  strayNoViewer.byType.set(label, (strayNoViewer.byType.get(label) || 0) + 1);
  strayNoViewer.last = {
    at: now, machineInstanceId: _string(machineInstanceId, 200), sessionId: _string(sessionId, 200),
    type: label, delivered: delivered === true,
  };
}

/** one arrived box frame handed to one hub browser socket. */
function noteFrameSend({ ws, frame, sessionId, bytes, now }) {
  if (!arrivedAt.has(frame)) return;
  const bufferedAmount = Number(ws && ws.bufferedAmount) || 0;
  const arriveToSendMs = Math.max(0, now - arrivedAt.get(frame));
  frames.count += 1;
  if (arriveToSendMs > frames.maxArriveToSendMs) frames.maxArriveToSendMs = arriveToSendMs;
  bump(frames.arriveToSendMs, arriveToSendMs);
  bump(frames.sendBufferedBytes, bufferedAmount);
  if (arriveToSendMs < SLOW_ARRIVE_TO_SEND_MS && bufferedAmount < SLOW_BUFFERED_BYTES) return;
  frames.lastSlow.push({
    sessionId,
    seq: Number.isSafeInteger(frame && frame.seq) ? frame.seq : null,
    arriveToSendMs,
    bufferedAmount,
    bytes,
    at: now,
  });
  if (frames.lastSlow.length > RELAY_LAST_SLOW_MAX) frames.lastSlow.shift();
}

/** The read seam for /api/diagnostics/session-viewers. */
function relayDiagnostics() {
  const { lastBySession, ...counters } = keyframeReq;
  return {
    keyframeReq: { ...counters, lastBySession: [...lastBySession].map(([sessionId, entry]) => ({ sessionId, ...entry })) },
    frames,
    relaySubmit: relaySubmitOutcome.relaySubmitCounters(),
    // The per-`view` reconcile outcomes, beside keyframeReq (the same snapshot, the same route).
    viewReconcile: { ...viewReconcile },
    // The box-refusal counters and the stray-content-frame counters, on the SAME
    // snapshot the route already publishes.
    upstreamRefused: { byKey: Object.fromEntries(upstreamRefused.byKey), last: upstreamRefused.last.map((entry) => ({ ...entry })) },
    frameNoViewer: { ...frameNoViewer },
    // The stray non-content frames, by type, beside frameNoViewer (the same snapshot).
    strayNoViewer: { ...strayNoViewer, byType: Object.fromEntries(strayNoViewer.byType) },
  };
}

function resetRelayDiagnostics() {
  for (const outcome of KEYFRAME_REQ_OUTCOMES) keyframeReq[outcome] = 0;
  keyframeReq.lastBySession.clear();
  frames.count = 0;
  frames.maxArriveToSendMs = 0;
  frames.lastSlow.length = 0;
  for (const hist of [frames.arriveToSendMs, frames.sendBufferedBytes]) hist.counts.fill(0);
  for (const outcome of VIEW_RECONCILE_OUTCOMES) viewReconcile[outcome] = 0;
  // The refusal counter + its ring, and the stray-content-frame counters.
  upstreamRefused.byKey.clear();
  upstreamRefused.last.length = 0;
  frameNoViewer.count = 0;
  frameNoViewer.reasserted = 0;
  frameNoViewer.last = null;
  // The stray non-content-frame counter, its label set and its last entry.
  strayNoViewer.count = 0;
  strayNoViewer.delivered = 0;
  strayNoViewer.byType.clear();
  strayNoViewer.last = null;
  relaySubmitOutcome._resetForTests(); // The relayed-submit counters + rate windows are state too
}

module.exports = {
  noteKeyframeReq,
  noteViewReconcile,
  noteFrameArrived,
  noteFrameSend,
  noteUpstreamRefused,
  noteRefusedFrame,
  noteFrameNoViewer,
  noteFrameReasserted,
  noteStrayNoViewer,
  relayDiagnostics,
  resetRelayDiagnostics,
  UPSTREAM_REFUSED_LAST_MAX,
};
