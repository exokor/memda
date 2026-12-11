'use strict';

// The hub's UPSTREAM (page -> box) delivery truth, in one module.
//
// The failure mode: keys typed into a box session stopped reaching the box while box -> hub
// frames still flowed. The hub dropped page -> box frames silently and never logged a link close, so
// nothing named the exit, and the hub's only liveness probe was a slow heartbeat — far longer than a
// person waits.
//
// Two mechanisms, both hub-only (the box, the frame protocol and the input byte path are untouched):
//
//   PROVE. A WebSocket ping travels the SAME ordered byte stream as the data written
//   before it (ws 8.22 ws/lib/sender.js ping() enqueues behind pending frames), and the peer's ws
//   answers it automatically (autoPong). So a pong is the far end's receipt for every frame written
//   before its ping — the one signal that crosses every hop.
//   After an owner-input write the hub pings and arms a 4 s deadline. At most ONE probe is in flight
//   per link, so each RTT carries at most one ping; a write while one is in flight sets `reprobe` and
//   the pong sends the next ping at once. A deadline records `relay-upstream-stall`, logs one line and
//   calls the relay's existing `_forceReconnect` exactly once. `bufferedAmount` is RECORDED, never the
//   trigger: the hub's socket goes to a live local ssh client over loopback, which keeps reading,
//   so a stall inside the ssh channel or on the box never shows up there.
//
//   RECORD. The closed-link, full-queue, mirror-miss and no-link exits
//   each record `relay-upstream-drop {machine, site, type, dropped}` for an owner-input type, throttled
//   to one row per (machine, session, type, site) per 60 s, and every link close/reconnect logs one
//   `[machine-link]` line beside the existing `[machine-link] open` line (lib/remote-machine-link.js).
//
// Why a module and not the relay: lib/remote-machine-link.js sits exactly at its 1500-line ceiling
// (tools/file-size-lint.js), so all new logic lives here and the relay keeps call sites only. The relay's
// throttle twin lives in lib/remote-machine-link-delivery.js (_noteUpstreamRefused) and this module
// copies its shape deliberately: same key (machine \0 session \0 type \0 site), same
// `d.recordDiagnostic(sessionId, event, details)` call, same swallowed sink fault.

const { _string, _frameSessionId } = require('./remote-machine-link-helpers');
// The
// pong RTT histogram. The probe already measures the hub -> box round trip; this module keeps it per
// (machine, minute) so the relayed rollup can report it.
const relayLinkRtt = require('./relay-link-rtt');
// The two
// transitions this module OWNS — "silent past the probe deadline" and "open on the pong" — are
// reported to the link-state module (which pushes the page frame). One-way: it never requires this
// module back, so lib/** stays acyclic.
const linkState = require('./relay-link-state');
// The
// probe's deadlines now FOLLOW the box's measured RTT. With CTM_LINK_QUALITY_ADAPT on (the default) a
// probe arms TWO timers from the per-box estimator — slowAfterMs = clamp(rto, 2500, 10000) pushes the
// link state `slow` (keys held and shown, NO reconnect), and only the same probe still unanswered at
// hardAfterMs = clamp(3·rto, 12000, 30000) calls the relay's ONE recovery action, reason
// 'probe-hard-deadline'. The fixed 4 s deadline below tore a live link down 15 times in
// 51 min (13 of 14 kills had box data < 4 s earlier). Flag OFF: exactly the one 4000 ms timer.
const lqWiring = require('./link-quality-wiring');

const PROBE_DEADLINE_MS = 4000; // flag-OFF only (CTM_LINK_QUALITY_ADAPT=0): the original fixed deadline. The on-path uses the estimator's slowAfterMs()/hardAfterMs.
const PROBE_PING_PAYLOAD = 'p'; // the adaptive probe's ping payload — its pong echoes it, so a heartbeat pong (empty payload) is never mistaken for this probe's receipt
const DROP_THROTTLE_MS = 60000; // one relay-upstream-drop row per key per minute.

// the owner-input class. Writing one of these arms a probe; every other type (the catalog's
// `list`, `client-info`, `view`, content frames) is idle-link traffic and costs nothing.
const PROBED_TYPES = Object.freeze(new Set([
  'input', 'ack', 'nack', 'frame-receipt', 'submit-prompt', 'keyframe-req', 'resize',
  'terminal-geometry-claim-v2', 'interrupt-session', 'choice', 'approval-resolve',
]));

/** keyframe-req is a READ whose reply is the largest frame on the link — its pong queues behind
 *  the deflate of that reply (a self-feeding loop), so with the adapt flag on it arms nothing. */
const UNPROBED_WHEN_ADAPTIVE = Object.freeze(new Set(['keyframe-req']));

/** Flag. `CTM_RELAY_DELIVERY_PROBE=0` disables pings and deadlines. */
function probeEnabled(env = process.env) { return env.CTM_RELAY_DELIVERY_PROBE !== '0'; }

// ---------------------------------------------------------------------------------------------
// The delivery probe. State lives on the link (`link.probe`), so a link that is replaced
// (closeLink/_forceReconnect/_onSocketGone) drops its probe with it; nothing is global but the
// throttle ledger below.
// ---------------------------------------------------------------------------------------------

function _socketOf(link) { return (link && link.socket) || null; }

function _clearOneTimer(probe, field, d) {
  if (!probe || probe[field] == null) return;
  try {
    if (d && typeof d.clearTimeoutFn === 'function') d.clearTimeoutFn(probe[field]);
  } catch {
    // expected: the injected timeout is already cleared (a mock harness or a double teardown)
  }
  probe[field] = null;
}

/** Clears every timer a probe owns: the flag-off deadline, or the adaptive slow + hard pair. */
function _clearProbeTimer(probe, d) {
  _clearOneTimer(probe, 'deadlineTimer', d);
  _clearOneTimer(probe, 'slowTimer', d);
  _clearOneTimer(probe, 'hardTimer', d);
}

function _armTimer(d, fn, ms) {
  const timer = d.setTimeoutFn(fn, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

/** Ping now and arm the 4 s deadline. `probe` is captured by the timer, so a stale deadline can
 *  never act on a probe that replaced it. */
function _armProbe(link, type, sessionId, d) {
  // the pong is the receipt, so a probe exists only once its ping is on the wire. A socket with
  // no ping() (a test double, a non-ws transport) or one that throws on ping can never answer —
  // arming a deadline there would reconnect a link for a question that was never asked.
  const socket = _socketOf(link);
  if (!socket || typeof socket.ping !== 'function') return;
  const adaptive = lqWiring.enabled();
  try {
    if (adaptive) socket.ping(PROBE_PING_PAYLOAD); else socket.ping();
  } catch {
    return; // expected: the socket died between the send and the ping — _onSocketGone owns that close
  }
  const probe = {
    pingAt: d.now(),
    deadlineTimer: null,
    reprobe: false,
    writes: 1,
    firstType: type,
    lastType: type,
    sessionId: _string(sessionId, 200),
    // The ledger's last seq
    // when this ping was written — the ping rides the same ordered byte stream as the data frames
    // before it, so its pong is the receipt for every ledger entry with `seq <= markSeq`.
    markSeq: link.inputLedger ? link.inputLedger.markForProbe() : 0,
    // The generation this probe was armed against. The deadline fires only for THIS
    // generation; a link that moved on has already dropped the probe, and this is the belt to that
    // brace (a deadline that survived teardown must not reconnect a healthy link).
    generation: Number(link.generation) || 0,
    // The adaptive probe's two timers and the deadlines they were armed with (read from the
    // box's estimator at arm time). `slow` flips once, when the slow timer fires.
    adaptive,
    slowTimer: null,
    hardTimer: null,
    slowAfterMs: 0,
    hardAfterMs: 0,
    slow: false,
  };
  link.probe = probe;
  if (!adaptive) {
    probe.deadlineTimer = _armTimer(d, () => onProbeDeadline(link, d, d.forceReconnect, probe), PROBE_DEADLINE_MS);
    return;
  }
  const est = lqWiring.estimatorFor(link, d);
  probe.slowAfterMs = est.slowAfterMs();
  probe.hardAfterMs = est.hardAfterMs();
  probe.slowTimer = _armTimer(d, () => onProbeSlow(link, d, probe), probe.slowAfterMs);
  probe.hardTimer = _armTimer(d, () => onProbeDeadline(link, d, d.forceReconnect, probe), probe.hardAfterMs);
}

/**
 * Called by `_sendUpstream` after a successful `socket.send`. No-op unless the frame's
 * type is a PROBED type and the probe flag is on.
 *
 * `frameOrType` is the frame just written (its `type` and session id are recorded on the probe) or a
 * bare type string — names the parameter `type` and passes `frame.type`; the frame itself is
 * passed so the stall record can name the session the last write belonged to (`sessionIdOfLastWrite`).
 */
function noteUpstreamWrite(link, frameOrType, d) {
  if (!link) return;
  const type = typeof frameOrType === 'string' ? frameOrType : _string(frameOrType && frameOrType.type, 60);
  if (!PROBED_TYPES.has(type)) return;
  if (UNPROBED_WHEN_ADAPTIVE.has(type) && lqWiring.enabled()) return; // a read request never arms the probe
  if (!probeEnabled(d && d.env)) return; // only when probeEnabled()
  const sessionId = typeof frameOrType === 'string' ? '' : _frameSessionId(frameOrType);
  const probe = link.probe;
  if (probe) {
    // A probe is already in flight: this write is covered by the NEXT ping, sent the moment the
    // pong for the current one lands (so each RTT still carries at most one ping).
    probe.reprobe = true;
    probe.writes += 1;
    probe.lastType = type;
    if (sessionId) probe.sessionId = sessionId;
    return;
  }
  if (!_socketOf(link)) return; // nothing was written (a send that never reached a socket)
  _armProbe(link, type, sessionId, d);
}

/**
 * Called from the relay's existing `socket.on('pong')` handler, beside the pingMisses
 * reset (the heartbeat keeps its own contract; any pong clears both).
 */
function notePong(link, d, data) {
  lqWiring.notePongInbound(link, d); // every pong (heartbeat or probe) is bytes read — flag-off no-op
  const probe = link && link.probe;
  if (!probe) return;
  // the adaptive probe pinged with PROBE_PING_PAYLOAD, so a pong that echoes anything else
  // (the heartbeat's empty ping) is not this probe's receipt — it confirms nothing and is no RTT sample.
  // `data === undefined` (a transport that does not hand the payload over) keeps today's attribution.
  if (probe.adaptive && Buffer.isBuffer(data) && data.toString('latin1') !== PROBE_PING_PAYLOAD) return;
  // Keep this pong's round trip for the minute before the probe is cleared — the
  // probe measured it and threw it away. Only probe pongs reach here (a heartbeat pong carries no
  // `link.probe`), so a heartbeat ping is never counted as an owner-input round trip.
  relayLinkRtt.noteProbeRtt(link.machineInstanceId, Math.max(0, d.now() - Number(probe.pingAt)), d);
  _clearProbeTimer(probe, d);
  link.probe = null;
  // The estimator's sample — Karn: only for a probe armed on the link's CURRENT
  // generation. A probe that went slow is STILL sampled (dropping late samples is how a fixed deadline
  // hid that the RTT was 2–4 s). Fed before the OPEN note below so that frame carries the new estimate.
  if (probe.adaptive) {
    const est = lqWiring.estimatorFor(link, d);
    est.observeRtt(Math.max(0, d.now() - Number(probe.pingAt)), { generation: probe.generation, currentGeneration: Number(link.generation) || 0 });
    if (probe.slow) est.noteProbeOverdue(false);
  }
  // The pong is the receipt for every relayed `input` the ledger recorded with
  // `seq <= probe.markSeq` — free those entries (the ones written before this ping crossed).
  if (link.inputLedger) { link.inputLedger.noteRtt(Math.max(0, d.now() - Number(probe.pingAt))); if (probe.markSeq) link.inputLedger.confirmThrough(probe.markSeq); } // Remember this pong's round trip so a later held frame carries a real rttMs (1000 until then); the confirmThrough receipt is unchanged.
  // Confirmation is the ONE thing that clears a held-key state. The page
  // learns the link is open again here — after the ledger freed the entries the pong receipted.
  linkState.noteState(link, { state: linkState.LINK_STATE.OPEN }, d);
  // At least one write landed while this probe was in flight — send the next ping immediately.
  if (probe.reprobe) _armProbe(link, probe.lastType || probe.firstType, probe.sessionId, d);
}

/** Drop any probe without firing — the link is closing, reconnecting or gone. */
function clearProbe(link, d) {
  const probe = link && link.probe;
  if (!probe) return;
  link.probe = null;
  _clearProbeTimer(probe, d);
  if (probe.slow) lqWiring.estimatorFor(link, d).noteProbeOverdue(false); // the overdue probe died with its socket
}

/**
 * The adaptive probe is past slowAfterMs. Records `relay-upstream-slow`, pushes the
 * link state `slow` (keys held and visible) and marks the box's estimator overdue (tier poor). It
 * NEVER reconnects and the probe stays armed: its pong clears it to open and is sampled; only the hard
 * timer recovers. Exported so a mock-timer test can drive it; a stale timer (another probe, another
 * generation) is a no-op.
 */
function onProbeSlow(link, d, probe = link && link.probe) {
  if (!link || !probe || link.probe !== probe || probe.slow) return;
  if (probe.generation !== (Number(link.generation) || 0)) return;
  probe.slow = true;
  probe.slowTimer = null;
  const now = d.now();
  const ageMs = Math.max(0, now - probe.pingAt);
  const lastInboundAt = Number(link.lastInboundAt);
  const est = lqWiring.estimatorFor(link, d);
  est.noteProbeOverdue(true);
  try {
    if (typeof d.recordDiagnostic === 'function') {
      d.recordDiagnostic(_string(probe.sessionId, 200), 'relay-upstream-slow', {
        machine: _string(link.machineInstanceId, 200),
        kind: _string(link.kind, 20),
        ageMs,
        sinceInboundMs: Number.isFinite(lastInboundAt) ? Math.max(0, now - lastInboundAt) : null,
        rtoMs: est.rtoMs(),
        tier: est.tier(),
      });
    }
  } catch {
    // expected: a diagnostics-sink fault must never break the state push the slow record describes
  }
  linkState.noteState(link, { state: linkState.LINK_STATE.SLOW, silentForMs: ageMs }, d);
}

/**
 * The deadline expired. Exported so a mock-timer test can drive it directly; the
 * timer path passes its own `probe` so a stale deadline is a no-op against a newer generation.
 */
function onProbeDeadline(link, d, forceReconnect, probe = link && link.probe) {
  if (!link || !probe) return;
  // Clear the probe FIRST: the record, the log line and the reconnect below all run with no
  // probe armed, so a re-entrant write cannot reprobe a link that is being torn down.
  if (link.probe === probe) link.probe = null;
  _clearProbeTimer(probe, d);
  if (probe.generation !== (Number(link.generation) || 0)) return; // Never act on a newer generation
  if (probe.slow) lqWiring.estimatorFor(link, d).noteProbeOverdue(false); // the probe is gone; the reconnect's churn now speaks for the tier
  const now = d.now();
  const machine = _string(link.machineInstanceId, 200);
  const kind = _string(link.kind, 20);
  const ageMs = Math.max(0, now - probe.pingAt);
  const bufferedAmount = _socketOf(link) ? _socketOf(link).bufferedAmount : undefined;
  const lastInboundAt = Number(link.lastInboundAt);
  const openedAt = Number(link.openedAt);
  try {
    if (typeof d.recordDiagnostic === 'function') {
      d.recordDiagnostic(_string(probe.sessionId, 200), 'relay-upstream-stall', {
        machine,
        kind,
        ageMs,
        writes: probe.writes,
        firstType: probe.firstType,
        bufferedAmount,
        sinceInboundMs: Number.isFinite(lastInboundAt) ? Math.max(0, now - lastInboundAt) : null,
        linkAgeMs: Number.isFinite(openedAt) && openedAt > 0 ? Math.max(0, now - openedAt) : null,
        generation: probe.generation,
      });
    }
  } catch {
    // expected: a diagnostics-sink fault must never break the recovery the stall record describes
  }
  _log(d, `[machine-link] stall id=${machine} kind=${kind} ageMs=${ageMs} writes=${probe.writes} buffered=${bufferedAmount}`);
  // The probe deadline is the "link silent" fact. The page gets ONE frame
  // carrying how long it has been silent and how many keys the ledger is still holding; it ticks the
  // seconds locally from there. `d` carries the relay's `sendFrame` (lib/remote-machine-link.js).
  linkState.noteState(link, { state: linkState.LINK_STATE.SILENT, silentForMs: ageMs }, d);
  // exactly ONE recovery action, and it is the relay's existing one — never a second path. The
  // adaptive probe names its hard cap; the flag-off probe keeps today's reason string.
  if (typeof forceReconnect === 'function') forceReconnect(link, d, probe.adaptive ? 'probe-hard-deadline' : 'probe-deadline');
}

// ---------------------------------------------------------------------------------------------
// Every silent exit records. One row per (machine, session, type, site) per DROP_THROTTLE_MS,
// carrying the frames dropped since the previous row (the shape of _noteUpstreamRefused in
// lib/remote-machine-link-delivery.js).
// ---------------------------------------------------------------------------------------------

// `${machine}\u0000${sessionId}\u0000${type}\u0000${site}` -> { count, total, sinceMs, lastReportMs }
const _drops = new Map(); const DROP_LEDGER_MAX = 1024; // bounded: the oldest key is evicted first (Map keeps insertion order), so a long-lived hub never grows this per session forever

/**
 * Is `id` one of THIS hub's own sessions (never a mirror)? The relay's mirror lookup
 * already answers "local" for a keystroke — this is the cheap second half the mirror-miss exit needs before it
 * records, and it is deliberately fail-CLOSED: a missing dep, or a sessions map that throws, reads as
 * "local" so a frame that reached the local handler is never recorded as dropped. Only a dep that
 * answers and answers falsy (an id this hub neither owns nor mirrors) counts as a miss.
 */
function isLocalSession(d, id) {
  try {
    if (!d || typeof d.localSession !== 'function') return true;
    return !!d.localSession(id);
  } catch {
    return true; // expected: an unreadable sessions map is not proof of a drop
  }
}

/**
 * `linkOrNull` is the link the frame was refused for — null at mirror-miss/no-link, where the
 * frame never reached one (a mirror or the caller's machine row is passed instead, so the machine is
 * still named). `site` is 'link-closed' | 'queue-full' | 'mirror-miss' | 'no-link'.
 */
function noteUpstreamDrop(linkOrNull, sessionId, type, site, d) {
  if (!PROBED_TYPES.has(type)) return; // gated BEFORE any allocation: this is on the local-session path's sibling
  const machine = _string(linkOrNull && linkOrNull.machineInstanceId, 200);
  const sid = _string(sessionId, 200);
  const key = `${machine}\u0000${sid}\u0000${type}\u0000${site}`;
  const now = d.now();
  let entry = _drops.get(key);
  if (!entry) {
    if (_drops.size >= DROP_LEDGER_MAX) _drops.delete(_drops.keys().next().value);
    entry = { count: 0, total: 0, sinceMs: now, lastReportMs: null };
    _drops.set(key, entry);
  }
  entry.count += 1;
  entry.total += 1;
  if (entry.lastReportMs != null && now - entry.lastReportMs < DROP_THROTTLE_MS) return;
  try {
    if (typeof d.recordDiagnostic === 'function') {
      d.recordDiagnostic(sid, 'relay-upstream-drop', { machine, site, type, dropped: entry.count });
    }
  } catch {
    // expected: a diagnostics-sink fault must never break relayed frame delivery
  }
  entry.count = 0;
  entry.lastReportMs = now;
  entry.sinceMs = now;
}

/** Test seam: the throttle ledger is process-lifetime module state (mirrors resetRelayDeliveryCounters). */
function resetForTests() { _drops.clear(); }

// ---------------------------------------------------------------------------------------------
// Link lifecycle log lines. The other half of the relay's `[machine-link] open` line: the
// logs showed four new viewer links whose predecessors were never logged as closed.
// ---------------------------------------------------------------------------------------------

function _log(d, line) {
  if (d && d.log && typeof d.log.log === 'function') d.log.log(line);
}

function _ageMs(link, d) {
  const openedAt = Number(link && link.openedAt);
  if (!Number.isFinite(openedAt) || openedAt <= 0) return 0;
  const now = d && typeof d.now === 'function' ? d.now() : Date.now();
  return Math.max(0, now - openedAt);
}

function logLinkClose(link, reason, d) {
  _log(d, `[machine-link] close id=${_string(link && link.machineInstanceId, 200)}`
    + ` kind=${_string(link && link.kind, 20)} reason=${_string(reason, 120)} ageMs=${_ageMs(link, d)}`);
}

function logLinkReconnect(link, reason, d) {
  _log(d, `[machine-link] reconnect id=${_string(link && link.machineInstanceId, 200)}`
    + ` kind=${_string(link && link.kind, 20)} reason=${_string(reason, 120)}`
    + ` ageMs=${_ageMs(link, d)} attempts=${Number(link && link.attempts) || 0}`);
}

module.exports = {
  PROBE_DEADLINE_MS,
  PROBE_PING_PAYLOAD,
  DROP_THROTTLE_MS,
  PROBED_TYPES,
  probeEnabled,
  noteUpstreamWrite,
  notePong,
  clearProbe,
  onProbeDeadline,
  onProbeSlow,
  noteUpstreamDrop,
  isLocalSession,
  logLinkClose,
  logLinkReconnect,
  resetForTests,
};
