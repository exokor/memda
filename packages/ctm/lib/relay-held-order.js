'use strict';

// The BOX-side arbiter for a HELD relayed keystroke.
//
// When the relay link to this box is lost, the hub holds the keys and replays them once the link
// returns. Meanwhile a person can type DIRECTLY at this box (its own page, or a phone / remote-api
// send) or through ANOTHER lineage (a second hub tab / link). The rule is latest write wins,
// decided where the fresher data is — the box, at admission — and makes an UNPROVABLE order
// a SUPERSEDE: the key is shown as not delivered, never applied by guess and never dropped silently.
//
// NO CLOCK CROSSES THE LINK. The hub stamps each ledger entry on its own monotonic clock and
// sends `relayInput.ageMs` (how long ago the user typed it) plus `relayInput.rttMs` (the measured link
// round trip). The box places the key on ITS monotonic clock inside a bounded window:
//     keyMono ∈ [ recvMono - ageMs - rttMs , recvMono - ageMs ]
// (the transit time is at most the measured RTT, so the true typing instant is bracketed and
// no clock sync is needed — a DURATION on two monotonic clocks needs no shared epoch, and a hub wall
// clock stepping under NTP during the very outage we care about cannot move it).
//
// The direct-input map is `session._directInputMono: Map<sourceKey, mono>`, stamped on this box's
// monotonic clock (`performance.now()`), LRU-bounded. It is deliberately NOT `_ownerInputAt` /
// `_userActiveAt`: both of those also fire for hub-relayed keys, because a relayed `input`
// frame is dispatched with EMPTY options (lib/ws/input.js:143), so neither can tell "direct" from
// "relayed" — exactly the distinction the precedence needs.
//
// WHAT COUNTS AS DIRECT:
//   (a) this box's own page keystroke        — WS input with no `relayInput`, not `trustedInternal` → 'page'
//   (b) the phone / remote-api send           — `authenticatedRemote: true`, no automated source    → 'phone'
//   (c) relayed input from another lineage    — keyed by that lineage                          → 'lineage:<L>'
// NEVER counts: AUTOMATED_SOURCES (program-events / program-lane / session-ask / landing-rewake),
// approvals, device-query answers, restore/park replay, resume auto-answers, image writes and
// provider-login codes — all of which write the PTY WITHOUT passing the WS `input` admission — and pure
// mouse reports (the box's own mouse/non-mouse split, server/parts/26-record-lifecycle.js:724-733).
//
// Design-rule card answer B: the WHOLE held run. The per-key verdict
// decides only WHETHER a run loses; once any held frame of a run is superseded, every later held frame of
// that run is superseded too. The run is the hub's (`relayInput.heldRunId`, minted by the ledger
// read here, never minted): the ledger survives a reconnect, the link lineage does not, so the run cannot
// be keyed on the lineage. Per session `session._supersededHeldRuns: Set<heldRunId>` (LRU ≤ 16). A frame
// of the run already written to the PTY before the first supersede STAYS written (it cannot be unwritten);
// with seq-ordered replay that only happens if a new direct input lands mid-replay. A held frame with no
// `heldRunId` (an older hub) keeps the per-key verdict. The whole-run rule lives in the ONE function
// `decide`, exactly as asked.

const { AUTOMATED_SOURCES } = require('./automated-submission-index');
// The mouse/non-mouse split is the SAME predicate the PTY write leaf uses
// (server/parts/26-record-lifecycle.js:726) — reuse it, never re-derive it.
const { isPureMouseReportInput } = require('../public/js/mouse-input-class');

const MAX_DIRECT_SOURCES = 32; // session._directInputMono holds at most this many sources, LRU.
const SOURCE_KEY_MAX = 200;    // a hub lineage is a long compound tag; the key is bounded anyway.
const DEFAULT_RTT_MS = 1000;   // rttMs when the hub has measured no probe round trip yet.
const MAX_SUPERSEDED_RUNS = 16; // session._supersededHeldRuns holds at most this many runs, LRU.

/** The session's direct-input map, created lazily and bounded (LRU by insertion order). */
function _directMap(session) {
  if (!(session._directInputMono instanceof Map)) session._directInputMono = new Map();
  return session._directInputMono;
}

/** The session's superseded-held-run set, created lazily and bounded (LRU by insertion order). */
function _supersededRuns(session) {
  if (!(session._supersededHeldRuns instanceof Set)) session._supersededHeldRuns = new Set();
  return session._supersededHeldRuns;
}

/** The run id a held frame carries ('' when an older hub never stamped one). */
function _heldRunId(relayInput) {
  return String((relayInput && relayInput.heldRunId) || '').trim().slice(0, SOURCE_KEY_MAX);
}

/**
 * Has this held run already lost? A blank run id (an older hub) is never "already superseded" — it
 * gets the per-key verdict on every frame.
 */
function isHeldRunSuperseded(session, heldRunId) {
  const id = typeof heldRunId === 'string' ? heldRunId.trim().slice(0, SOURCE_KEY_MAX) : '';
  return !!(id && session && session._supersededHeldRuns instanceof Set && session._supersededHeldRuns.has(id));
}

/**
 * Mark a held run as lost, so every later frame of it is superseded without re-judging. Idempotent;
 * re-marking moves the run to the young end, so a churning set evicts the least-recently-marked run.
 * A blank run id is a no-op (an older hub's frames are judged per key, never run-tracked).
 */
function markHeldRunSuperseded(session, heldRunId) {
  const id = typeof heldRunId === 'string' ? heldRunId.trim().slice(0, SOURCE_KEY_MAX) : '';
  if (!session || !id) return false;
  const set = _supersededRuns(session);
  set.delete(id);
  set.add(id);
  while (set.size > MAX_SUPERSEDED_RUNS) set.delete(set.values().next().value);
  return true;
}

/**
 * Stamp one direct-input source on this box's monotonic clock. A blank key or a non-finite clock
 * is a no-op (a partial frame never throws). Re-stamping an existing key moves it to the young end, so
 * a churning map evicts the least-recently-stamped source.
 */
function noteDirectInput(session, sourceKey, monoNow) {
  const key = typeof sourceKey === 'string' ? sourceKey.trim().slice(0, SOURCE_KEY_MAX) : '';
  if (!session || !key || !Number.isFinite(monoNow)) return false;
  const map = _directMap(session);
  map.delete(key);
  map.set(key, monoNow);
  while (map.size > MAX_DIRECT_SOURCES) map.delete(map.keys().next().value);
  return true;
}

/**
 * The freshest direct-input stamp from any source OTHER than `excludeKey`, or null when none.
 * `excludeKey` is this held frame's own source key, so a lineage never counts its own earlier frames.
 */
function directMonoFor(session, excludeKey = '') {
  const map = session && session._directInputMono instanceof Map ? session._directInputMono : null;
  if (!map || map.size === 0) return null;
  let max = null;
  for (const [key, mono] of map) {
    if (key === excludeKey) continue;
    if (Number.isFinite(mono) && (max === null || mono > max)) max = mono;
  }
  return max;
}

/**
 * The source key a frame writes under, or '' when the frame is not direct human input at this box.
 *
 * @param {object} msg      the input frame
 * @param {{ trustedInternal?: boolean, authenticatedRemote?: boolean, automatedSource?: string }} [options]
 * @param {{ isPureMouse?: (data: string) => boolean }} [deps] override the mouse predicate for tests
 */
function directSourceKey(msg, options = {}, deps = {}) {
  const isPureMouse = typeof deps.isPureMouse === 'function' ? deps.isPureMouse : isPureMouseReportInput;
  if (isPureMouse(String(msg && msg.data || ''))) return ''; // A mouse report is not typing
  const relayInput = msg && msg.relayInput;
  if (relayInput && typeof relayInput === 'object') {
    const lineage = String(relayInput.lineage || '');
    return lineage ? `lineage:${lineage}`.slice(0, SOURCE_KEY_MAX) : '';
  }
  if (options.trustedInternal === true) return ''; // a server-internal write is never "the user typed"
  if (options.authenticatedRemote === true) {
    // (b): the phone / remote-api send counts, but CTM's OWN submission sources do not.
    return AUTOMATED_SOURCES.includes(String(options.automatedSource || '')) ? '' : 'phone';
  }
  return 'page'; // (a): this box's own page keystroke
}

/** The hub's measured RTT, or DEFAULT_RTT_MS when absent/invalid. */
function _rttMs(relayInput) {
  const n = Number(relayInput && relayInput.rttMs);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RTT_MS;
}

/** How long ago the user typed the key (hub monotonic), or 0 when absent/invalid. */
function _ageMs(relayInput) {
  const n = Number(relayInput && relayInput.ageMs);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** The map key this frame's own lineage stamps under ('' when it has none). */
function _lineageKey(relayInput) {
  const lineage = String(relayInput && relayInput.lineage || '');
  return lineage ? `lineage:${lineage}`.slice(0, SOURCE_KEY_MAX) : '';
}

/**
 * The precedence verdict for one input frame.
 *
 * Only a frame with `relayInput.held === true` is ever judged; EVERY other frame is `applied` (the
 * healthy-link path is byte-identical). A held frame is superseded when it was provably typed
 * before the freshest direct input (upper bound < directMono) OR when the order cannot be proven
 * (the window straddles directMono, default); it is applied only when it was provably typed after
 * (lower bound > directMono). With no direct input recorded since, it is applied.
 *
 * (Answer B): a held frame whose run already lost (`relayInput.heldRunId` in the session's
 * superseded set) is superseded outright, and the per-key verdict that supersedes a run's first loser
 * MARKS that run, so every later frame of it is superseded too. A held frame with no `heldRunId` (an
 * older hub) keeps the per-key verdict and never marks a run.
 *
 * @returns {{ apply: boolean, reason: 'applied'|'relay_superseded' }}
 */
function decide(session, msg, deps = {}) {
  const relayInput = msg && msg.relayInput;
  if (!relayInput || typeof relayInput !== 'object' || relayInput.held !== true) {
    return { apply: true, reason: 'applied' }; // never judged — a local frame / a live relay
  }
  const runId = _heldRunId(relayInput);
  if (isHeldRunSuperseded(session, runId)) return { apply: false, reason: 'relay_superseded' }; // run already lost
  const monoNow = typeof deps.monoNow === 'function' ? deps.monoNow() : Number(deps.monoNow);
  if (!Number.isFinite(monoNow)) return { apply: true, reason: 'applied' }; // no clock → cannot judge → apply
  const ageMs = _ageMs(relayInput);
  const rttMs = _rttMs(relayInput);
  const keyMonoUpper = monoNow - ageMs;         // latest the key could have been typed at this box
  const keyMonoLower = monoNow - ageMs - rttMs; // earliest it could have been typed (transit ≤ RTT)
  const directMono = directMonoFor(session, _lineageKey(relayInput));
  if (directMono === null) return { apply: true, reason: 'applied' }; // no direct input since → applied
  if (keyMonoUpper < directMono) { markHeldRunSuperseded(session, runId); return { apply: false, reason: 'relay_superseded' }; } // typed before
  if (keyMonoLower > directMono) return { apply: true, reason: 'applied' };           // provably after
  markHeldRunSuperseded(session, runId); // within the transit uncertainty → supersede → mark the run
  return { apply: false, reason: 'relay_superseded' };
}

module.exports = {
  decide,
  noteDirectInput,
  directMonoFor,
  directSourceKey,
  isHeldRunSuperseded,
  markHeldRunSuperseded,
  _lineageKey,
  _heldRunId,
  MAX_DIRECT_SOURCES,
  MAX_SUPERSEDED_RUNS,
  SOURCE_KEY_MAX,
  DEFAULT_RTT_MS,
};
