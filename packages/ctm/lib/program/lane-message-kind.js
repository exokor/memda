'use strict';

// CORRECTIONS THAT STICK — the typed `lane.message`, the ack,
// and the unacked-correction fact the ledger reports.
//
// VERBATIM, because every rule below is one clause of it: "`memda_program_lane_message` gains
// kind: 'correction'|'question'|'decision'|'info', default 'info'." — "info MUST never expect a reply" —
// "A correction MUST be acknowledged: the lane's next report carries ack:[message_id, …], and CTM MUST
// infer the ack when the report's own reply/* derivation fires on that message" — "An unacked
// correction older than 30 min MUST become needs_em in the ledger with reason:'unacked_correction' — a
// ledger fact, not a RIDE alert and not a new push kind."
//
// WHY THIS LEAF EXISTS. `recordReport` (lib/program/report.js) is at its own-line budget, so the whole
// of the logic lives here and report.js makes exactly ONE call into it (`reportAckIds`). The four
// callers, in one place:
//
//   lib/program/program-ops.js#laneMessage    validate the caller's `kind`, put it on the payload
//   lib/program/report.js#recordReport        validate the report's `ack:[message_id]`
//   lib/program/watchdog-wiring.js            read the unacked corrections for the tick
//   tests/program-lane-message-kind.test.js
//
// THE ACK IS DERIVED FROM ROWS, NOT FROM A NEW COLUMN. It names two ways a correction is
// acknowledged — the lane's next report carries the ids, or CTM infers it because the report answers
// the message — and both of them ARE a report the lane wrote after the correction was delivered to it.
// So the durable rule CTM applies is exactly that one (`unackedCorrections` below: a delivered
// `correction` row whose lane has written no report at or after its `delivered_at_ms`), which is the
// same evidence lib/program/watchdog.js#unactedLaneMessageStep already computes for the
// untyped case, and which needs no column on `program_reports` (a migration is outside this change's file
// set). `ack:[…]` is therefore validated and bounded exactly as the quoted rule states, and the ids a TL
// echoes are its own statement of the fact CTM derives — a per-id correlation would need its own
// column and buys nothing the row-level rule does not already answer.
//
// WHY THE TWO WINDOWS ARE LITERALS HERE, NOT `require('./watchdog').UNACTED_LANE_MESSAGE_MS`. This is
// a leaf on the report path: lib/program/watchdog-lane-steps.js requires lib/program/report.js, which
// requires THIS file, so a static require of lib/program/watchdog.js would close the loop
// (watchdog.js -> watchdog-lane-steps.js -> report.js -> this file -> watchdog.js) and hand a partially
// built module a `{}` to destructure — the same failure lib/program/lane-silence.js documents for its
// own two thresholds. "reuse the existing constant" is therefore honoured by PINNING them equal:
// tests/program-lane-message-kind.test.js asserts these two numbers equal
// `UNACTED_LANE_MESSAGE_MS` / `UNACTED_LANE_MESSAGE_MAX_AGE_MS`, so the day either side moves the test
// fails.
//
// THE FLAG. Flag OFF ⇒ nothing here runs: no `kind` on a payload, no
// `ack` validation, no correction fact in the ledger — every payload and every row is byte-for-byte
// what it was before this change.

const { boolFlag, createEnvFlags, registerFlag } = require('../env-flags');
const { ProgramError } = require('./staffing');
const { toEventRow } = require('./store-read');

registerFlag('CTM_PROGRAM_LANE_MESSAGE_KIND', {
  kind: 'bool',
  default: true,
  desc: '`memda_program_lane_message` carries a typed `kind` (correction | question | decision | info, '
    + 'default info) and `memda_program_report` carries `ack:[message_id]`; a `correction` delivered '
    + 'more than 30 minutes ago that the lane never answered surfaces through the ledger as '
    + 'needs_em, reason "unacked_correction". 0 restores the pre-change behaviour exactly: no `kind` on '
    + 'any payload, no ack validation, no unacked-correction fact.',
});

/** The closed set, in its defined order. */
const LANE_MESSAGE_KINDS = Object.freeze(['correction', 'question', 'decision', 'info']);
/** The default `kind`: "type only correction and default the rest to info". */
const DEFAULT_LANE_MESSAGE_KIND = 'info';
/** The bound: a report acknowledges at most this many message ids. */
const REPORT_ACK_MAX = 20;

/**
 * The window — pinned equal to lib/program/watchdog.js#UNACTED_LANE_MESSAGE_MS by tests/program-lane-message-kind.test.js; see the header for why it is spelled here.
 * @type {number}
 */
const UNACKED_CORRECTION_MS = 30 * 60 * 1000;
/** The outer bound, pinned the same way. @type {number} */
const UNACKED_CORRECTION_MAX_AGE_MS = 24 * 3600 * 1000;

/**
 * The switch, read at CALL time (never memoized at load) so a test can flip it per-process and
 * a long-lived server honours what the operator set before boot. An injected env is parsed by its own
 * flags instance — the same parser, never a second reading of the same name (the discipline
 * lib/program/delivery-class.js#wakeBudgetEnabled documents).
 * @param {object} [env]
 * @returns {boolean} true (the source default) = typed lane messages and the unacked-correction fact
 */
function laneMessageKindEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_PROGRAM_LANE_MESSAGE_KIND', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_PROGRAM_LANE_MESSAGE_KIND', true);
}

/**
 * The kind parser. PURE: no flag read, no env, no store — the caller decides whether the field is in play
 * at all, and this answers only "is this a member of the closed set".
 *
 * Unknown kinds: "An unknown kind is refused invalid_request (a typo must not silently become 'info')".
 * An ABSENT value is not a typo — it is `default 'info'` — and so is the empty string a caller
 * sends for "I did not set this". A value of any other type, or one that is not in the set (including a
 * wrong-case spelling), is refused.
 * @param {*} raw the caller's `kind`
 * @returns {{ok:true, kind:string}|{ok:false, value:string}}
 */
function parseLaneMessageKind(raw) {
  if (raw === undefined || raw === null) return { ok: true, kind: DEFAULT_LANE_MESSAGE_KIND };
  // Any other TYPE is a malformed field, not a default: a number, an object or an array is refused
  // rather than silently read as `info` (one refusal rule, applied to the type as well).
  if (typeof raw !== 'string') return { ok: false, value: String(raw) };
  const value = raw.trim();
  if (!value) return { ok: true, kind: DEFAULT_LANE_MESSAGE_KIND };
  if (!LANE_MESSAGE_KINDS.includes(value)) return { ok: false, value };
  return { ok: true, kind: value };
}

/** The typed `kind` of a payload — the reader half of the kind rule (a payload with no `kind` is `info`). PURE. */
function laneMessageKindOf(payload) {
  const parsed = parseLaneMessageKind(payload && typeof payload === 'object' ? payload.kind : undefined);
  return parsed.ok ? parsed.kind : DEFAULT_LANE_MESSAGE_KIND;
}

/**
 * The payload: `{text, kind, from?, from_title?, from_line?}` — the writer half of the kind rule. PURE.
 *
 * The chosen alternative is "type only `correction` and default the rest to `info`", so the field is
 * written exactly when the caller TYPED one: a message that names no kind carries no `kind` key, and
 * every reader defaults it to `info` through `laneMessageKindOf` above — which is the same answer, on
 * the same rows, as writing `info` explicitly, without changing the payload of every untyped message in
 * the fleet (the wire shape an earlier caller and every existing fixture already pin). With the flag OFF
 * the payload is returned UNCHANGED whatever the caller sent (a byte-identical requirement).
 * @param {object} payload the message payload lib/program/program-ops.js#laneMessagePayload built
 * @param {boolean} enabled the flag
 * @param {*} [rawKind] the caller's `kind` (already validated by the door)
 * @returns {object}
 */
function withLaneMessageKind(payload, enabled, rawKind) {
  const base = payload && typeof payload === 'object' ? payload : {};
  if (enabled !== true) return base;
  const typed = parseLaneMessageKind(rawKind);
  if (!typed.ok) return base; // the door refuses this before the payload is built; never invent a kind
  if (rawKind === undefined || rawKind === null || rawKind === '') return base; // the default: no field
  return { ...base, kind: typed.kind };
}

/**
 * The report's `ack:[message_id]`, bounded at REPORT_ACK_MAX ids. PURE.
 *
 * A malformed value — not an array, a non-string/empty id, or more than REPORT_ACK_MAX of them — is
 * refused `invalid_request` field `ack`. An ABSENT value is the ordinary case (most reports
 * acknowledge nothing): no ids, no refusal. An id that names no correction this lane was delivered is
 * NOT refused — the anti-goal is explicit that a lane is never blocked on EM availability, and the
 * durable ack evidence is the report itself (see the header), so an unknown id can only ever be
 * ignored.
 * @param {*} raw
 * @returns {string[]}
 * @throws {ProgramError} invalid_request, field 'ack'
 */
function reportAckIds(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ProgramError('invalid_request', '`ack` must be an array of message ids.', { field: 'ack' });
  }
  if (raw.length > REPORT_ACK_MAX) {
    throw new ProgramError('invalid_request', `\`ack\` names at most ${REPORT_ACK_MAX} message ids.`, {
      field: 'ack', max: REPORT_ACK_MAX, got: raw.length,
    });
  }
  const ids = [];
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (!id) {
      throw new ProgramError('invalid_request', '`ack` entries must be non-empty message ids.', { field: 'ack' });
    }
    ids.push(id);
  }
  return ids;
}

/**
 * The ONE call lib/program/report.js#recordReport makes into this module (that function is at its own-line
 * budget): validate the report's `ack:[message_id]` and hand the ids back. The caller decides whether the
 * field is in play at all (the flag), so this is a pure function of its argument.
 * @param {*} raw
 * @returns {string[]} the acknowledged ids ([] when the report named none)
 * @throws {ProgramError} invalid_request, field 'ack'
 */
function assertReportAck(raw) {
  return reportAckIds(raw);
}

/** Epoch ms from an ISO stamp or a number, or null. Never throws. */
function msOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * FACT, as durable rows: the `correction` messages delivered to this lane that the lane has
 * not answered. A correction counts as ACKED exactly when the lane has written a report at or after its
 * `delivered_at_ms` — "the lane's next report" — which is what both of the ack paths produce.
 *
 * The window is its own pair: older than `windowMs` and younger than `maxAgeMs` (24 h — past it the lane
 * has been ended or rebound long enough ago that the fact is noise about a message nobody can find).
 *
 * Only `kind:'correction'` rows become facts: an `info` message never expects a reply and never
 * becomes needs_em; a `question`/`decision` has its own door. A payload written before this change
 * has no `kind` at all and is therefore never a correction.
 *
 * @param {{db:object, lane:object, reports:Array, nowMs:number, windowMs?:number, maxAgeMs?:number}} args
 *   `db` is the programs read handle; `reports` are the lane's newest-first report rows (the ack
 *   evidence); `nowMs` is the tick clock
 * @returns {Array<{id:number, at:string, delivered_at_ms:number}>} oldest first; [] on any read failure
 */
function unackedCorrections({ db, lane, reports, nowMs, windowMs, maxAgeMs } = {}) {
  const programId = lane && lane.programId ? String(lane.programId) : '';
  const sessionId = lane && lane.ctmSessionId ? String(lane.ctmSessionId) : '';
  const ticketId = lane && lane.ticketId ? String(lane.ticketId) : '';
  const at = msOf(nowMs);
  if (!db || !programId || !sessionId || !ticketId || at === null) return [];
  const window = Number.isFinite(Number(windowMs)) ? Number(windowMs) : UNACKED_CORRECTION_MS;
  const maxAge = Number.isFinite(Number(maxAgeMs)) ? Number(maxAgeMs) : UNACKED_CORRECTION_MAX_AGE_MS;
  // ACK EVIDENCE. Rows, not a column: the newest report is the lane's latest word, so a report at or
  // after the correction's delivery is the acknowledgement the rule requires. A `dropped` report ends the
  // lane, which is why the lane's own ended-ness is not consulted here (the tick never lists an ended
  // lane anyway).
  const ackEvidence = (Array.isArray(reports) ? reports : [])
    .map((report) => msOf(report && report.at))
    .reduce((max, value) => (value !== null && value > max ? value : max), -Infinity);
  let rows = [];
  try {
    rows = db.prepare(`SELECT * FROM program_events
        WHERE program_id = ? AND target_ctm_session_id = ? AND kind = 'lane.message'
          AND state = 'delivered' AND delivered_at_ms IS NOT NULL
          AND delivered_at_ms > ? AND delivered_at_ms <= ?
        ORDER BY delivered_at_ms ASC, id ASC`)
      .all(programId, sessionId, at - maxAge, at - window)
      .map(toEventRow);
  } catch {
    // expected: a database that never ran a program has no program_events table — no fact, never a throw
    return [];
  }
  return rows
    .filter((event) => laneMessageKindOf(event.payload) === 'correction')
    .filter((event) => !(Number(event.deliveredAtMs) <= ackEvidence))
    .map((event) => ({
      id: Number(event.id),
      at: new Date(Number(event.deliveredAtMs)).toISOString(),
      delivered_at_ms: Number(event.deliveredAtMs),
    }));
}

module.exports = {
  laneMessageKindEnabled, parseLaneMessageKind, laneMessageKindOf, withLaneMessageKind,
  reportAckIds, assertReportAck, unackedCorrections,
  LANE_MESSAGE_KINDS, DEFAULT_LANE_MESSAGE_KIND, REPORT_ACK_MAX,
  UNACKED_CORRECTION_MS, UNACKED_CORRECTION_MAX_AGE_MS,
};
