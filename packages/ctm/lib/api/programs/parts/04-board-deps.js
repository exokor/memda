'use strict';

// The board's
// liveness reader — extracted from parts/02-handle-post.js, which is at its 1 500-line ceiling.
//
// WHAT IT IS. ONE expression over the
// runtime session map here: `S.laneLiveness(S.getSession(id))`. It is used by the resume door and by
// both board doors, so the park predicates live in exactly one module (lib/program/lane-liveness.js),
// and a caller with no session getter gets null — "unknown", never a fabricated 'live'.
//
// WHAT WAS ADDED LATER. The same reader now hands lane-liveness the resume-BLOCK reader
// (`server/parts/33-fire-resume.js#getSessionResumeBlocked`, injected by server/init/14.js through
// configure() beside `getSession`). A session the resume ladder gave up on is not asleep — it cannot be
// woken until its cause is cleared — so the block store, not the runtime record, is the truth; without
// this the board showed `parked` (or `live`) for a quarantined lane and the EM had no way to see why
// its lane never answered. Read through `S._deps` at CALL time, so a late configure() is seen, and
// absent (`null`) for a caller that wired none — every verdict is then exactly what it was before.

const S = require('../state');

/** The block record for one session id, or null — never throws (an unwired store reads "no block"). */
function resumeBlockOfId(id) {
  const reader = S._deps && typeof S._deps.resumeBlockOf === 'function' ? S._deps.resumeBlockOf : null;
  if (!reader) return null;
  const key = String(id === undefined || id === null ? '' : id);
  if (!key) return null;
  return reader(key) || null;
}

/**
 * The lane liveness reader the doors and the board are configured with: `(ctmSessionId) => liveness|null`.
 * @param {string|null|undefined} id the lane's `ctm_session_id`
 * @returns {{state:string, parked_at:number|null, park_reason:string|null}|null} null when no session
 *   getter is wired (the caller gets "unknown", never a fabricated 'live').
 */
function boardLaneLiveness(id) {
  const get = S._deps && typeof S._deps.getSession === 'function' ? S._deps.getSession : null;
  return get ? S.laneLiveness(get(id), { resumeBlockOf: resumeBlockOfId }) : null;
}

module.exports = { boardLaneLiveness, resumeBlockOfId };
