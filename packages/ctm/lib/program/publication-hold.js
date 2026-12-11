'use strict';

// The program publication HOLD — its durable state and the ONE pure landing-publish
// decision.
//
// WHY THIS EXISTS. The program rule says a lane may not publish without an owner grant, but the only
// machine guard for it is the PreToolUse lane push guard, which parses the TEXT of a Bash `git push`
// (lib/api/permissions.js → lib/program/push-guard.js#decidePush). This repo's landing queue
// AUTO-PUBLISHES (.ctm.json publish.auto === true), so `land submit` — which contains no `git push` —
// reaches origin/main with no program guard seeing it (an unordered land submit bypasses the push guard).
//
// THE HOLD IS STATE. A program is held iff `programs.publication_hold_json` parses to
// `{held:true,…}`; absent/NULL/`{held:false}` means not held. The column is ENSURE-ONLY
// (lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS), so a database that predates it reads as
// "not held" (never a throw) — exactly the contract lib/storage/program-criteria-store.js keeps.
//
// THE DECISION is PURE and is what the server and CLI entry points wire in.
// It reuses the push guard's OWN grant matching (`matchPushGrant`), so a landing
// publish and a `git push` are admitted by the same rule. Nothing here reads process.env
// directly: the switch goes through lib/env-flags.js#boolFlag (tools/flag-lint.js), default ON.

// (import-graph reach): the push-guard matcher, the ref canonicaliser and the standing-grant
// switch this decision needs are INJECTED through `decideLandingPublish`'s `deps` argument, not
// required here. WHY. This module sits on the landing-batch path (`lib/landing/batch-runner` →
// `publication-hold-queue` → here) and the `land` CLI path (`bin/land.js` → `publication-hold-cli`
// → here), both reached by the whole landing integration test population. Following
// `./push-guard` from here drags the program tail (push-guard → owner-questions → events-render →
// session-asks → staffing → launch-model-override → native-lead-settings-argv) into that population
// and pushes those files over tools/test-reach-lint.js's hub threshold; `./grants` pulls store-read /
// membership / pool-flag the same way. The one caller that reaches this scope,
// lib/program/landing-publication-guard.js, already sits on the program side and supplies them.
const { boolFlag, registerFlag } = require('../env-flags');

// The one switch. Default ON in source (`boolFlag`'s falsy set is `'0'`/false/no/off);
// read at CALL time, never memoized, so a long-lived server picks up what the operator set before boot
// and a test can flip it per-process. Registered on the module every CTM flag reader already requires,
// so the name has one definition (the same shape lib/program/lane-criteria-flag.js uses).
const PUBLICATION_HOLD_FLAG = 'CTM_PROGRAM_PUBLICATION_HOLD';

registerFlag(PUBLICATION_HOLD_FLAG, {
  kind: 'bool',
  default: true,
  desc: 'A program '
    + 'under a publication hold cannot publish to origin through the landing queue — a held lane\'s land '
    + 'submit is refused unless a usable git_push grant covers {remote, ref, sha} (or the owner-directed '
    + 'merge is used). The EM sets/releases the hold. `0` disables the guard (today\'s behaviour: every '
    + 'held lane submits as before).',
});

/** The source default is ON; `'0'` (and false/no/off) turns the guard off. */
function publicationHoldEnabled() {
  return boolFlag(PUBLICATION_HOLD_FLAG, true);
}

// The stored/read shape, and the one default every unreadable path answers with. A fresh
// object each call, so no caller can mutate a shared default out from under another.
function notHeld() {
  return { held: false, at: null, by_session: null, reason: '' };
}

/** One JSON column as plain data, or `null`. A hand-edited / half-written column is "nothing stored". */
function parseHoldColumn(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    /* expected: a corrupt/legacy JSON column is "not held", never a throw (REPORT: value) */
    return null;
  }
}

/**
 * The stored object's four fields, coerced to their declared types, from whatever was parsed.
 * A stored `{held:false, at, by_session, reason}` (a RELEASE) keeps its audit fields — `held` is the
 * only boolean the caller acts on; the rest is the trail. Anything that is not a JSON object (NULL, a
 * corrupt string, an array) is the bare `notHeld()` default.
 */
function shapeHold(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return notHeld();
  return {
    held: parsed.held === true,
    at: parsed.at === undefined || parsed.at === null ? null : String(parsed.at),
    by_session: parsed.by_session === undefined || parsed.by_session === null ? null : String(parsed.by_session),
    reason: parsed.reason === undefined || parsed.reason === null ? '' : String(parsed.reason),
  };
}

/**
 * The program's publication hold. NEVER throws on a NULL value, a missing column (a database
 * that predates the ensure-only ALTER) or unparsable JSON — every one of those is "not held".
 * @param {object} db an open core handle
 * @param {string} programId
 * @returns {{held:boolean, at:string|null, by_session:string|null, reason:string}}
 */
function readPublicationHold(db, programId) {
  if (!db || typeof db.prepare !== 'function' || !programId) return notHeld();
  let row = null;
  try {
    row = db.prepare('SELECT publication_hold_json FROM programs WHERE id = ?').get(String(programId));
  } catch {
    /* expected: no program tables / no column yet — "not held" (REPORT: value) */
    return notHeld();
  }
  return shapeHold(parseHoldColumn(row && row.publication_hold_json));
}

/** The injected clock: a function, a number, or absent (→ Date.now()). */
function nowMsOf(now) {
  const value = typeof now === 'function' ? now() : now;
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

/** Reason trimmed and capped at 500 chars; null/undefined → ''. */
function normalizeReason(reason) {
  return String(reason == null ? '' : reason).trim().slice(0, 500);
}

// NOTE: the WRITE (`UPDATE programs SET publication_hold_json = ?`) is NOT here. It is the
// program-store op `programPublicationHoldSet` (lib/storage/program-store.js — an approved owner
// execution zone), reached on the main-thread request path only through the closed
// `programStoreMutate` owner mutation (lib/api/program-publication-hold.js#handlePost), exactly as
// every other program write is. This module keeps the READ (`readPublicationHold`) and the pure
// helpers the op reuses (`normalizeReason`, `nowMsOf`) — no statement here writes.

// The reason vocabulary. `pass` reasons are the cheap facts read before any grant; `allow` is the
// single owner-grant admission; the two `deny` reasons are the refusal codes.
const REASON = Object.freeze({
  PASS_FLAG_OFF: 'flag_off',
  PASS_NOT_PROGRAM_MEMBER: 'not_program_member',
  PASS_NOT_HELD: 'not_held',
  PASS_QUEUE_DOES_NOT_PUBLISH: 'queue_does_not_publish',
  ALLOW_OWNER_GRANT: 'owner_grant',
  DENY_HELD: 'program_publication_held',
  DENY_UNVERIFIED: 'program_publication_hold_unverified',
});

/**
 * The ONE next step a refusal names — "report ready with push {remote_url, ref, sha} and wait for
 * the owner's grant, or ask the EM to release the hold". Exported so the server route's
 * 409 body and the CLI's typed refusal carry the identical sentence without a second copy.
 */
const NEXT_STEP = "report ready with push {remote_url, ref, sha} and wait for the owner's grant, or ask the EM to release the hold.";

/**
 * The refusal text. It names the program, the `<publish.remote>/<publish.branch>` target and the
 * next step, so the lane knows exactly what to report ready with and where to ask for the release.
 */
function refusalText({ programId, remote, branch, unverified }) {
  const target = remote || branch ? `${remote}/${branch}` : 'the configured publish target';
  const head = unverified
    ? `Program ${programId || '(unknown)'} is under a publication hold and its publish target (${target}) could not be resolved`
    : `Program ${programId || '(unknown)'} is under a publication hold; publishing to ${target} needs the owner's grant`;
  return `${head}. ${NEXT_STEP}`;
}

/**
 * The ONE pure landing-publish decision. Cheap facts first, in this order: flag → lane →
 * hold → publish policy (no grant read for a pass) → URL/tip present (else the `…_unverified` refusal)
 * → role `tl` and grants → `matchPushGrant`. A local-path publish remote is NOT exempt: the
 * resolved URL is handed to the matcher as it stands.
 * @param {object} i
 * @param {{isProgram:boolean, role:string, sessionId:string, programId:string}|null} [i.lane]
 * @param {{held:boolean}|null} [i.hold]
 * @param {{remote:string, branch:string, auto:boolean}|null} [i.publish] the TARGET policy's `publish`
 * @param {string|null} [i.remoteUrl] the resolved URL of `publish.remote` (null = unresolved)
 * @param {string|null} [i.tip] the 40-hex submitted tip (null = unresolved)
 * @param {Array} [i.grants] @param {Array} [i.readyTargets] @param {Function|null} [i.consume]
 * @param {number} [i.now] @param {boolean} [i.standingEnabled] @param {boolean} [i.enabled]
 * @param {object} [deps] the program-side values injected by the caller (see the require-block note):
 *   `matchPushGrant` and `pushNoMatchingGrant` from lib/program/push-guard.js, `canonicalRef` from
 *   lib/program/ref-canonical.js, `standingGrantsEnabled` from lib/program/grants.js. A pass verdict
 *   returns before any of them is read, so a caller that never reaches this scope may omit them.
 * @returns {Promise<{decision:'pass'|'allow'|'deny', reason:string, grant_id?:string, standing?:boolean, message?:string, mismatch?:object}>}
 */
async function decideLandingPublish(i = {}, deps = {}) {
  const enabled = i.enabled === undefined ? publicationHoldEnabled() : i.enabled === true;
  if (!enabled) return { decision: 'pass', reason: REASON.PASS_FLAG_OFF };

  const lane = i.lane && typeof i.lane === 'object' ? i.lane : null;
  if (!lane || lane.isProgram !== true) return { decision: 'pass', reason: REASON.PASS_NOT_PROGRAM_MEMBER };

  const hold = i.hold && typeof i.hold === 'object' ? i.hold : null;
  if (!hold || hold.held !== true) return { decision: 'pass', reason: REASON.PASS_NOT_HELD };

  const publish = i.publish && typeof i.publish === 'object' ? i.publish : null;
  if (!publish || publish.auto !== true) return { decision: 'pass', reason: REASON.PASS_QUEUE_DOES_NOT_PUBLISH };

  const programId = lane.programId === undefined || lane.programId === null ? '' : String(lane.programId);
  const remote = publish.remote === undefined || publish.remote === null ? '' : String(publish.remote);
  const branch = publish.branch === undefined || publish.branch === null ? '' : String(publish.branch);
  const denial = () => refusalText({ programId, remote, branch });

  // Inside this scope an unreadable fact refuses (fail closed). A missing publish URL or tip is
  // exactly that — the target cannot be compared to a grant, and "cannot compare" must not read as
  // "matches" — so it is the `…_unverified` refusal, checked BEFORE any grant is read.
  const remoteUrl = typeof i.remoteUrl === 'string' && i.remoteUrl ? i.remoteUrl : null;
  const tip = typeof i.tip === 'string' && i.tip ? i.tip : null;
  if (!remoteUrl || !tip) {
    return {
      decision: 'deny',
      reason: REASON.DENY_UNVERIFIED,
      message: refusalText({ programId, remote, branch, unverified: true }),
    };
  }

  // (permissions.js:784): the EM has no grant path — every non-TL member is held outright.
  if (String(lane.role || '') !== 'tl') {
    return { decision: 'deny', reason: REASON.DENY_HELD, message: denial() };
  }

  // The SAME matcher the push guard uses, on the publish target {remote URL, ref, tip}.
  // The matcher and the ref canonicaliser arrive from the caller (see the require-block note); a pass
  // verdict returned above without reading them, so only an in-scope call must have supplied them.
  const matchPushGrant = typeof deps.matchPushGrant === 'function' ? deps.matchPushGrant : null;
  const canonicalRef = typeof deps.canonicalRef === 'function' ? deps.canonicalRef : null;
  const standingGrantsEnabled = typeof deps.standingGrantsEnabled === 'function' ? deps.standingGrantsEnabled : null;
  if (!matchPushGrant || !canonicalRef) {
    throw new TypeError('program/publication-hold: deps.matchPushGrant and deps.canonicalRef are required under a publication hold');
  }
  const result = await matchPushGrant({
    lane,
    want: { remoteUrl, ref: canonicalRef(branch), sha: String(tip) },
    grants: Array.isArray(i.grants) ? i.grants : [],
    readyTargets: Array.isArray(i.readyTargets) ? i.readyTargets : [],
    consume: typeof i.consume === 'function' ? i.consume : null,
    now: Number.isFinite(Number(i.now)) ? Number(i.now) : Date.now(),
    // Same default the push guard uses: standing grants are in play unless the caller says no.
    standingEnabled: i.standingEnabled === undefined
      ? (standingGrantsEnabled ? standingGrantsEnabled() : true)
      : i.standingEnabled === true,
  });
  if (result.ok) {
    return { decision: 'allow', reason: REASON.ALLOW_OWNER_GRANT, grant_id: result.grant_id, standing: result.standing === true };
  }
  // "EM or no match gives program_publication_held". A matcher that found NO usable grant is the
  // hold refusal (its `mismatch` payload rides along); a standing grant that matched but could
  // not be spent keeps its own precise reason (standing_grant_needs_ready_report, …). The
  // matcher's own `NO_MATCHING_GRANT` code rides in with the injected matcher (deps.pushNoMatchingGrant).
  if (result.reason === deps.pushNoMatchingGrant) {
    return { decision: 'deny', reason: REASON.DENY_HELD, message: denial(), ...(result.mismatch ? { mismatch: result.mismatch } : {}) };
  }
  return { decision: 'deny', reason: result.reason, message: denial() };
}

module.exports = {
  PUBLICATION_HOLD_FLAG,
  publicationHoldEnabled,
  readPublicationHold,
  // Pure helpers the program-store op reuses, so the write's field shape stays defined in one place.
  normalizeReason,
  nowMsOf,
  decideLandingPublish,
  REASON,
  NEXT_STEP,
};
