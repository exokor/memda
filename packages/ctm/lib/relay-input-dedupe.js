'use strict';

// The
// BOX-side half of the input ledger — effectively-once delivery of a replayed keystroke.
//
// The hub settles for AT-LEAST-ONCE: a frame can reach the box while
// its pong is lost on the way back (inbound path dead, outbound alive), so the hub will re-send it. On a
// terminal an input byte stream is ordered and non-idempotent — one duplicated key corrupts the row just
// as one lost key does — so the box dedupes by id
//
//
//   HIGH-WATER MARK. DEDUPE is per (session, lineage): a `Map<lineage, hwm>` on the session (LRU, ≤32
//   lineages, dropped with the session). A relayed input whose `seq <= hwm` for its lineage was already
//   applied: dropped and counted — correctness depends on this staying per session, because each session's
//   seq SUBSEQUENCE is what makes a replay a dup.
//
//   GAP COUNTING is per LINEAGE (link), not per session: the hub stamps ONE
//   seq counter per link ledger, shared by every session that link views (lib/relay-input-ledger.js), so a
//   per-session comparison counts every switch between sessions — and any session whose first frame on a
//   lineage has seq > 1 — as a gap, which made `gap` useless as a loss signal. A frame is a gap iff
//   `seq > linkHwm + 1` on the box's own module-level `Map<lineage, linkHwm>` (LRU). It is accepted either
//   way; only the counter moves.
//
//   FIRST SIGHT. A lineage the box has not seen (its process restarted, or the entry was LRU-evicted)
//   never counts a gap. A lineage is `${hubInstanceTag}:${machineInstanceId}:${bootNonce}:${linkSerial}`
//   the boot nonce and the serial belong to the HUB process, and the
//   hub's ledger keeps `nextSeq` across a box restart and across every reconnect (`stamp` never resets it,
//   `_forceReconnect` reuses the same link). So a first-seen lineage's seq is NOT guaranteed to start at 1,
//   and a first frame at seq 500 is normal continued typing — counted as no gap, with the link hwm seeded at
//   that seq. An hour of normal typing across two sessions after a box restart showing `gap: 0` depends
//   on this.
//
//   CURRENT-SOCKET GATE. The box records the socket that announced a lineage (the hub's client-info
//   `terminalCapabilities.relayInputLineage`). Relayed input bearing a lineage, arriving on any OTHER
//   socket, is dropped (`staleSocket`) before any PTY write. Half-open old sockets could otherwise deliver
//   a higher seq before the replay delivers a lower one, and would then drop the lower one as a dup —
//   which is loss. The hub already treats that socket as abandoned, so the frame
//   is unconfirmed and will be replayed on the current socket.
//
// A frame with NO `relayInput` (a local page, an older hub) is untouched: `{ accept: true }` and the
// existing byte-identical input path runs. The module never requires the box server back.

const MAX_LINEAGES = 32; // Session._relayInputHwm holds at most this many lineages, LRU; the link-hwm map reuses the same cap.

// `_currentSockets` is ONE process-wide map for EVERY session, and a live entry must NOT be evicted by
// other lineages' churn — evicting the current socket for a lineage would silently turn off the gate for
// it. So it gets its OWN, much larger cap, decoupled from the per-session hwm LRU above (many tabs/hubs).
const MAX_CURRENT_SOCKETS = 1024; // current-socket map cap (process-wide, all sessions) — never the hwm cap.

// the current socket per lineage, process-lifetime and shared across sessions (one hub link serves
// every session that link views). WeakRef so a closed socket is never retained; an entry is also removed
// on the socket's own `close`.
const _currentSockets = new Map(); // lineage -> WeakRef<ws>

// The box's per-LINEAGE (link) high-water mark, used ONLY to decide whether a frame
// is a gap. Process-wide — one entry per hub link this box has seen — and bounded by MAX_LINEAGES.
// The small cap is safe for gap counting because eviction is benign: an evicted lineage is
// simply first-seen again, which never counts a gap, so eviction cannot manufacture
// the false `gap: 1` this change removes. It is deliberately NOT the per-(session, lineage) dedupe map — dedupe
// must stay per session for its own correctness.
const _linkHwm = new Map(); // lineage -> seq (the last accepted relayed seq on that link)

const _counters = { dup: 0, staleSocket: 0, malformed: 0, gap: 0 };

/** Hand one outcome to the caller's rollup sink; a sink fault never breaks input. */
function _emit(emit, kind, lineage) {
  if (!emit) return;
  try { emit(kind, lineage); } catch { /* expected: a rollup sink fault must never break relayed input */ }
}

/**
 * Called from the box's client-info handler (beside lib/relay-socket-retirement.js's
 * supersedeOnClientInfo), with the lineage the hub announced. A blank lineage or a missing socket is a
 * no-op — an older hub simply never calls this.
 */
function noteCurrentRelaySocket(lineage, ws) {
  const key = typeof lineage === 'string' ? lineage.trim().slice(0, 200) : '';
  if (!key || !ws) return;
  // Insertion order is the LRU order: re-inserting on every note moves a lineage to the young end.
  _currentSockets.delete(key);
  _currentSockets.set(key, new WeakRef(ws));
  try {
    if (typeof ws.once === 'function') {
      ws.once('close', () => { const ref = _currentSockets.get(key); if (ref && ref.deref() === ws) _currentSockets.delete(key); });
    }
  } catch {
    // expected: a test double without a working `once` — the WeakRef still lets the entry be collected
  }
  while (_currentSockets.size > MAX_CURRENT_SOCKETS) _currentSockets.delete(_currentSockets.keys().next().value);
}

/** The socket currently announcing `lineage`, or null when none is recorded / it has been collected. */
function currentSocketFor(lineage) {
  const ref = _currentSockets.get(lineage);
  return ref ? (ref.deref() || null) : null;
}

/** the session's per-lineage high-water map, created lazily and bounded (LRU by insertion order). */
function _hwmMap(session) {
  if (!(session._relayInputHwm instanceof Map)) session._relayInputHwm = new Map();
  return session._relayInputHwm;
}

function _setHwm(hwm, lineage, seq) {
  hwm.delete(lineage);
  hwm.set(lineage, seq);
  while (hwm.size > MAX_LINEAGES) hwm.delete(hwm.keys().next().value);
}

/**
 * Bump the process-wide per-lineage link high-water mark after an accepted frame.
 * `max` so a late-but-accepted lower seq can never pull the link hwm back (the session hwm already
 * refused it, but the invariant is worth stating). LRU by insertion order, bounded by MAX_LINEAGES.
 */
function _setLinkHwm(lineage, seq) {
  const previous = Number(_linkHwm.get(lineage));
  _setHwm(_linkHwm, lineage, Number.isFinite(previous) ? Math.max(previous, seq) : seq);
}

/**
 * Admit or drop one relayed input frame.
 *
 * @param {object} session the box session the frame names (or null/undefined)
 * @param {object} ws      the receiving socket
 * @param {object} msg     the input frame
 * @param {{ currentSocketFor?: (lineage: string) => object|null,
 *           onEvent?: (kind: 'dup'|'staleSocket'|'gap'|'malformed', lineage: string) => void }} [deps]
 *        `onEvent` is the box rollup seam — one observation per outcome (a gap is an
 *        ACCEPT, so it is observed without changing the return). Omitted by every existing caller, so
 *        the module's behaviour and return shape are byte-identical.
 * @returns {{ accept: true } | { accept: false, reason: 'dup'|'staleSocket'|'malformed' }}
 */
function admitRelayedInput(session, ws, msg, deps = {}) {
  const emit = typeof deps.onEvent === 'function' ? deps.onEvent : null;
  const relayInput = msg && msg.relayInput;
  if (!relayInput || typeof relayInput !== 'object') return { accept: true }; // local page older hub — untouched
  const lineage = typeof relayInput.lineage === 'string' ? relayInput.lineage : '';
  const seq = Number(relayInput.seq);
  if (!lineage || !Number.isInteger(seq) || seq < 1) { _counters.malformed += 1; _emit(emit, 'malformed', lineage); return { accept: false, reason: 'malformed' }; }
  const resolve = typeof deps.currentSocketFor === 'function' ? deps.currentSocketFor : currentSocketFor;
  const current = resolve(lineage);
  if (current && current !== ws) { _counters.staleSocket += 1; _emit(emit, 'staleSocket', lineage); return { accept: false, reason: 'staleSocket' }; }
  if (!session) return { accept: true }; // no session to key the hwm on; the existing path answers session_not_found
  const hwm = _hwmMap(session);
  const previous = Number(hwm.get(lineage)) || 0;
  if (seq <= previous) { _counters.dup += 1; _emit(emit, 'dup', lineage); return { accept: false, reason: 'dup' }; }
  // A gap is measured on the LINK (lineage) counter, never the per-session subsequence. A
  // first-seen lineage (undefined) is never a gap — its seq is not guaranteed to start at 1.
  const linkPrevious = _linkHwm.get(lineage);
  if (linkPrevious !== undefined && seq > linkPrevious + 1) { _counters.gap += 1; _emit(emit, 'gap', lineage); } // creates legitimate gaps; accept and count
  _setHwm(hwm, lineage, seq);
  _setLinkHwm(lineage, seq);
  return { accept: true };
}

/**
 * record a seq the box
 * REFUSED — a held keystroke its precedence arbiter (lib/relay-held-order.js) superseded — as
 * CONSUMED, without ever writing it to the PTY. Both high-water marks advance exactly as an accept
 * advances them (the per-(session, lineage) dedupe hwm and the per-lineage link hwm), so a later
 * re-send of the same seq is a `dup` — never re-judged, never double-applied — while the gap counter
 * is NOT moved: the frame DID arrive, and a supersede is not a loss.
 *
 * Idempotent (`max` semantics) and a no-op for a blank lineage or a non-positive/non-integer seq.
 * @returns {boolean} true when a seq was recorded
 */
function consumeRelayedInput(session, lineage, seq) {
  const key = typeof lineage === 'string' ? lineage.trim().slice(0, 200) : '';
  const n = Number(seq);
  if (!session || !key || !Number.isInteger(n) || n < 1) return false;
  const hwm = _hwmMap(session);
  const previous = Number(hwm.get(key)) || 0;
  _setHwm(hwm, key, Math.max(previous, n));
  _setLinkHwm(key, n); // `max` inside, so a lower late seq can never pull the link hwm back
  return true;
}

/** Test seam: the current-socket map, the per-lineage link hwm and the counters are module state
 * (mirrors relay-upstream-health.js). */
function _resetForTests() {
  _currentSockets.clear();
  _linkHwm.clear();
  _counters.dup = 0; _counters.staleSocket = 0; _counters.malformed = 0; _counters.gap = 0;
}

module.exports = { admitRelayedInput, consumeRelayedInput, noteCurrentRelaySocket, currentSocketFor, MAX_LINEAGES, MAX_CURRENT_SOCKETS, stats: () => ({ ..._counters }), _resetForTests };
