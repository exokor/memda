'use strict';

// The lane-number SUGGESTION rule, whole — resolve, admit, refuse,
// record, change. Moved verbatim out of lib/program/lane-create.js (remote-lane placement) because that file sits at its 1,500-line cap
// and every later change needs a line there; the names, the refusals and the exports are
// UNCHANGED, and lane-create.js re-exports every one of them so no caller moves.
//
// The number the `laneSuggestionOf` resolver returns is a SUGGESTION: at or above it a create is
// refused `lane_cap_reached` unless the caller carries the owner's own words (`over_suggestion_said`),
// so it is overridable per call AND changeable per program (`PUT /api/programs/:id/lane-suggestion`)
// and per CTM (the `program_lane_suggestion` setting).

const { ProgramError } = require('./staffing');
const { getProgram, getMember, listLanes } = require('./store-read');

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function requireDep(deps, name) {
  const value = deps && deps[name];
  if (typeof value !== 'function') throw new TypeError(`program/lane-create: deps.${name} is required`);
  return value;
}

/** A Date / ISO string / epoch number as an ISO string (the ONE stamp the program rows carry). */
function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

// The lane-number SUGGESTION has no ceiling of its own any more — only a sanity bound on both inputs
// (a value outside it is ignored and the next source answers), and the CTM-wide setting that carries
// the machine-wide suggestion.
const LANE_SUGGESTION_SETTING_KEY = 'program_lane_suggestion';
const SUGGESTION_MIN = 1;
const SUGGESTION_MAX = 999;
const DEFAULT_MAX_LANES = 16;
// The minimum for `over_suggestion_said`: the owner's words, long enough to be words (the same
// 3..2000 the PUT /api/programs/:id/lane-suggestion body enforces on its `said`).
const OVERRIDE_SAID_MIN = 3;
const OVERRIDE_SAID_MAX = 2000;
// The `said` ledger is bounded like staffing.js#SET_BY_MAX: the newest entries are the ones that count.
const SAID_LEDGER_MAX = 50;

/**
 * One suggestion input as an integer inside the sanity bound, or null. A non-number, a non-integer
 * (`'x'`, `4.5`, `true`, `NaN`), and anything outside 1..999 is IGNORED — never clamped, so the
 * resolver falls through to the next source rather than inventing a value the owner never set.
 */
function suggestionValue(raw) {
  const numeric = typeof raw === 'number' ? raw
    : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isInteger(numeric)) return null;
  if (numeric < SUGGESTION_MIN || numeric > SUGGESTION_MAX) return null;
  return numeric;
}

/**
 * The program lane SUGGESTION — one resolver, three sources, most specific
 * first. The number it returns is a SUGGESTION: at or above it a create is refused `lane_cap_reached`
 * unless the caller carries the owner's own words (`over_suggestion_said`), so it is overridable per
 * call AND changeable per program (`PUT /api/programs/:id/lane-suggestion`) and per CTM (the
 * `program_lane_suggestion` setting).
 *
 *   1. `charter.max_lanes`, an integer 1..999 -> { value, source: 'program' }
 *   2. the CTM setting `program_lane_suggestion`, an integer 1..999 -> { value, source: 'setting' }
 *   3. `DEFAULT_MAX_LANES` (16) -> { value, source: 'default' }
 *
 * @param {object|null} charter the program's charter (`chrome.max_lanes` is the per-program value)
 * @param {object|number|null} [settings] `{ program_lane_suggestion: n }`, or the raw value
 * @returns {{value:number, source:'program'|'setting'|'default'}}
 */
function laneSuggestionOf(charter, settings = {}) {
  const raw = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? settings[LANE_SUGGESTION_SETTING_KEY]
    : settings;
  const fromCharter = suggestionValue(charter && charter.max_lanes);
  if (fromCharter !== null) return { value: fromCharter, source: 'program' };
  const fromSetting = suggestionValue(raw);
  if (fromSetting !== null) return { value: fromSetting, source: 'setting' };
  return { value: DEFAULT_MAX_LANES, source: 'default' };
}

/**
 * The CTM-wide suggestion read through the caller's own settings seam — the SAME `getSetting` the
 * staffing row is read with (lib/api/programs/parts/02-handle-post.js passes it as `staffingDeps`), so
 * there is no second DB read pattern. A missing seam or a refused read is "no setting" (the resolver's
 * next source answers): a suggestion must never take a program route down.
 * @returns {number|string|null|undefined}
 */
function readLaneSuggestionSetting(getSetting) {
  if (typeof getSetting !== 'function') return undefined;
  try {
    return getSetting(LANE_SUGGESTION_SETTING_KEY, null);
  } catch (error) {
    // REPORT: an unreadable settings row leaves the suggestion at the program/default value. The
    // conservative direction — it can only refuse a create the setting would have allowed, never
    // admit one it would have refused.
    console.error('[program-lane-create] could not read the program_lane_suggestion setting:', (error && error.message) || error);
    return undefined;
  }
}

/**
 * `over_suggestion_said` as the EM wrote it. Absent (undefined/null) is "no override"; anything
 * else must be a STRING whose trimmed length is 3..2000 — a caller that supplies one is claiming the
 * the caller said it, so a blank or truncated one is `invalid_request`, never a silent override.
 * @returns {{ok:boolean, said:string}}
 */
function readOverrideSaid(raw) {
  if (raw === undefined || raw === null) return { ok: true, said: '' };
  if (typeof raw !== 'string') return { ok: false, said: '' };
  const said = raw.trim();
  if (said.length < OVERRIDE_SAID_MIN || said.length > OVERRIDE_SAID_MAX) return { ok: false, said: '' };
  return { ok: true, said };
}

/** The refusal's message — it is a suggestion, and it says how to go past it. */
function suggestionRefusalMessage(suggestion, live) {
  return `This program has ${live} live lanes, the suggested number (${suggestionSourceLabel(suggestion.source)}). `
    + 'To start another, pass over_suggestion_said with the owner\'s own words, or raise the suggestion.';
}

function suggestionSourceLabel(source) {
  if (source === 'program') return 'program setting';
  if (source === 'setting') return 'CTM setting';
  return 'default';
}

/**
 * The refusal every caller matches on. The code stays `lane_cap_reached` (older callers and the
 * HTTP maps name it) and it now says what it is: a suggestion, with the live count, the value, where
 * the value came from, and the one field that goes past it.
 */
function laneCapReachedRefusal(suggestion, live, extra = {}) {
  return refuse('lane_cap_reached', suggestionRefusalMessage(suggestion, live), {
    cap: suggestion.value,
    live,
    suggestion: suggestion.value,
    source: suggestion.source,
    override: 'over_suggestion_said',
    ...extra,
  });
}

/**
 * Record the owner's own words durably and visibly, the way `staffing_set` records its `said` —
 * appended to the program's OWN row (`programs.charter_json`, through the same one-line
 * `programUpdate` the program store already offers), so the board shows them and no new table,
 * column or migration is needed.
 *
 * `options.charter` is the base to write (a caller that also changes `max_lanes` passes the ALREADY
 * updated charter, so the value and the reason land in ONE write); `options.extra` rides the same
 * `programUpdate` (the `charterVersion` bump). A failed write is REPORTED and never undone: the lane
 * is live and the suggestion is unchanged, only the ledger row is missing.
 * @returns {Promise<void>}
 */
async function recordSuggestionSaid(mutate, program, entry, options = {}) {
  const base = options.charter || (program && program.charter);
  const charter = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  const ledger = Array.isArray(charter.lane_suggestion_said) ? charter.lane_suggestion_said.slice() : [];
  ledger.push(entry);
  charter.lane_suggestion_said = ledger.slice(-SAID_LEDGER_MAX);
  try {
    await mutate('programUpdate', {
      id: program.id, charterJson: JSON.stringify(charter), ...(options.extra || {}),
    });
  } catch (error) {
    // REPORT: the suggestion override stands — the lane is live and the value is unchanged; only the
    // ledger row is missing.
    console.error('[program-lane-create] could not record the lane-suggestion said:', (error && error.message) || error);
  }
}

/** The caller's `deps.staffingDeps.getSetting` seam, or undefined (the ONE place it is reached for). */
function suggestionSettingOf(deps = {}) {
  return deps.staffingDeps && deps.staffingDeps.getSetting;
}

/** The caller's clock (`deps.now`) as an ISO string; no clock wired means "now". */
function stampOf(now) {
  return toIso(typeof now === 'function' ? now() : new Date());
}

/** The refusal both admissions raise for a `said` that is present but is not the owner's words. */
function invalidOverrideRefusal() {
  return refuse(
    'invalid_request',
    `over_suggestion_said must be the owner's own words, ${OVERRIDE_SAID_MIN}..${OVERRIDE_SAID_MAX} characters.`,
    { field: 'over_suggestion_said' },
  );
}

/**
 * The CREATE-side admission, in one call: the suggestion the program is at, the live lanes, their
 * per-machine counts (placement's own input) and whether the caller carried the owner's own words.
 * Throws exactly what the create door must — `invalid_request` for a said that is present but is not
 * the owner's words, `lane_cap_reached` at or over the suggestion without one — so `createLane`'s own
 * step 3 is one call and the rule stays in one place (this file is at its function-size budget).
 * @returns {{live:Array, liveCount:number, laneCounts:object, suggestion:{value:number,source:string},
 *   override:{ok:boolean,said:string}}}
 */
function admitLaneCreation({ db, program, args = {}, getSetting }) {
  const suggestion = laneSuggestionOf(program.charter, readLaneSuggestionSetting(getSetting));
  const live = listLanes(db, program.id).filter((lane) => !lane.ended);
  const override = readOverrideSaid(args.over_suggestion_said === undefined ? args.overSuggestionSaid : args.over_suggestion_said);
  if (!override.ok) throw invalidOverrideRefusal();
  if (live.length >= suggestion.value && !override.said) throw laneCapReachedRefusal(suggestion, live.length);
  const laneCounts = {};
  for (const lane of live) {
    const key = String(lane.machineId == null ? '' : lane.machineId);
    laneCounts[key] = (laneCounts[key] || 0) + 1;
  }
  return { live, liveCount: live.length, laneCounts, suggestion, override };
}

/**
 * The REOPEN-side admission: null when the reopen needs no override, else the `{said, live,
 * suggestion}` the ledger row needs once the lane really reopened. Same two refusals as the create
 * path — reopening an ended lane makes it count again, so the suggestion is read BEFORE anything is
 * woken.
 * @returns {{said:string, live:number, suggestion:{value:number,source:string}}|null}
 */
function admitLaneReopen({ db, program, ticketId, args = {}, getSetting }) {
  const suggestion = laneSuggestionOf(program.charter, readLaneSuggestionSetting(getSetting));
  const open = listLanes(db, program.id).filter((entry) => !entry.ended).length;
  if (open < suggestion.value) return null;
  const override = readOverrideSaid(args.overSuggestionSaid === undefined ? args.over_suggestion_said : args.overSuggestionSaid);
  if (!override.ok) throw invalidOverrideRefusal();
  if (!override.said) throw laneCapReachedRefusal(suggestion, open, { ticket_id: ticketId });
  return { said: override.said, live: open, suggestion };
}

/**
 * The ledger row for a create/reopen that went past the suggestion — written only once the lane
 * really started (the caller reaches this after the row, the launch or the un-end), so the ledger never
 * claims an override that produced nothing.
 */
async function recordLaneOverride(mutate, program, { said, suggestion, live, ticketId, at }) {
  if (!said) return;
  await recordSuggestionSaid(mutate, program, {
    kind: 'override',
    said,
    at: at || stampOf(),
    live: typeof live === 'number' ? live : (Array.isArray(live) ? live.length : 0),
    suggestion: suggestion.value,
    source: suggestion.source,
    ticket_id: ticketId,
  });
}

/** `max_lanes` as an integer 1..999, null (clear), or the caller's 400. */
function parseLaneSuggestionValue(raw) {
  if (raw === null) return null;
  const numeric = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isInteger(numeric) || numeric < SUGGESTION_MIN || numeric > SUGGESTION_MAX) {
    throw refuse('invalid_request', `max_lanes must be an integer ${SUGGESTION_MIN}..${SUGGESTION_MAX}, or null to clear it.`, { field: 'max_lanes' });
  }
  return numeric;
}

/** The program's EM, or the owner (`ownerAuth` is lib/program/owner-auth.js#ownerAuthOf). */
function requireEmOrOwner(db, callerSessionId, programId, ownerAuth) {
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (member && member.role === 'em' && String(member.programId) === String(programId)) return member;
  if (ownerAuth && ownerAuth.ok === true) return null;
  throw refuse('not_em', "Only the program's EM (or the owner) may change the lane suggestion.", {
    ctmSessionId: callerSessionId, program_id: programId,
  });
}

/**
 * `PUT /api/programs/:id/lane-suggestion`. The per-program value the lane
 * SUGGESTION is read from (`charter.max_lanes`) — the field a charter originally fixed at start
 * ("a charter cannot be edited later"), now changeable after start, which is exactly what makes the
 * number a suggestion rather than a wall. `max_lanes: null` CLEARS it, so the CTM setting (else 16)
 * answers again. The caller is the program's EM, or the owner; `said` is the owner's own words and is
 * recorded on the program's row the way `staffing_set` records its `said` — a value that moved without
 * a reason is what the next reader cannot reconstruct.
 * @param {{program_id?:string, programId?:string, callerSessionId:string, maxLanes?:number|null,
 *          max_lanes?:number|null, said:string, ownerAuth?:{ok:boolean}}} args
 * @returns {Promise<{ok:true, program_id:string, suggestion:{value:number, source:string}}>}
 * @throws {ProgramError} program_unknown | not_em | invalid_request
 */
async function setLaneSuggestion(args = {}, deps = {}) {
  const db = deps.db;
  if (!db) throw new TypeError('program/lane-create: deps.db is required');
  const mutate = requireDep(deps, 'mutate');
  const programId = String(args.programId || args.program_id || '').trim();
  const program = programId ? getProgram(db, programId) : null;
  if (!program) throw refuse('program_unknown', `No program ${programId}.`, { program_id: programId });
  requireEmOrOwner(db, String(args.callerSessionId || '').trim(), programId, args.ownerAuth);

  const said = String(args.said === undefined || args.said === null ? '' : args.said).trim();
  if (said.length < OVERRIDE_SAID_MIN || said.length > OVERRIDE_SAID_MAX) {
    throw refuse('invalid_request', `said must be the owner's own words, ${OVERRIDE_SAID_MIN}..${OVERRIDE_SAID_MAX} characters.`, { field: 'said' });
  }
  const raw = args.maxLanes === undefined ? args.max_lanes : args.maxLanes;
  if (raw === undefined) throw refuse('invalid_request', `max_lanes is required: an integer ${SUGGESTION_MIN}..${SUGGESTION_MAX}, or null to clear it.`, { field: 'max_lanes' });
  const value = parseLaneSuggestionValue(raw);

  const nextCharter = program.charter && typeof program.charter === 'object' && !Array.isArray(program.charter)
    ? { ...program.charter } : {};
  if (value === null) delete nextCharter.max_lanes; else nextCharter.max_lanes = value;
  // The value and the reason land in ONE write ("changeable after start" made concrete), and the
  // charter version moves with them: the row changed, so a reader can tell which revision it read.
  await recordSuggestionSaid(mutate, program, { kind: 'set', said, at: stampOf(deps.now), max_lanes: value }, {
    charter: nextCharter, extra: { charterVersion: Number(program.charterVersion || 0) + 1 },
  });
  return {
    ok: true,
    program_id: programId,
    suggestion: laneSuggestionOf(nextCharter, readLaneSuggestionSetting(suggestionSettingOf(deps))),
  };
}

module.exports = {
  // The lane-suggestion rule, whole — resolve, admit, refuse, record, change.
  // `suggestionRefusalMessage`/`recordSuggestionSaid` stay exported for callers that need the pieces.
  laneSuggestionOf, readLaneSuggestionSetting, readOverrideSaid, laneCapReachedRefusal,
  recordSuggestionSaid, recordLaneOverride, admitLaneCreation, admitLaneReopen, suggestionRefusalMessage,
  parseLaneSuggestionValue, requireEmOrOwner, setLaneSuggestion, suggestionSettingOf,
  DEFAULT_MAX_LANES,
  LANE_SUGGESTION_SETTING_KEY, SUGGESTION_MIN, SUGGESTION_MAX, OVERRIDE_SAID_MIN, OVERRIDE_SAID_MAX,
  SAID_LEDGER_MAX,
};
