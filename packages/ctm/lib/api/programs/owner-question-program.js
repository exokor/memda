'use strict';

// The PROGRAM an owner question belongs
// to when the caller names none.
//
// An EM asks its owner through the open route (lib/api/programs/parts/02-handle-post.js
// #handlePostOwnerQuestion). The request body may name `program_id` (the earlier shape);
// a follow-up's owner question links to a program, and the ruling open-items sweep reads a
// question's `program_id` back. A caller that names none is filled in from its OWN `program_members`
// row when that row's role is 'em': the EM IS the program's owner-side voice, so a question it opens
// is the program's. A session that never joined a program (a hub, a lane, or a database that never ran
// a program at all) leaves the column NULL exactly as before — the read is a plain SELECT and never
// throws, so a missing table is "no program", not a 500.
//
// WHY A SEPARATE MODULE. parts/02-handle-post.js sits at its own 1,500-line ceiling (tools/
// file-size-lint.js); this one pure read lives here so the route grows by one call, not by a reader.

const { getMember } = require('../../program/store-read');

/** The program id the caller EXPLICITLY named (`program_id`, else `programId`), or '' when it named none. */
function explicitProgramId(data = {}) {
  const raw = data.program_id === undefined ? data.programId : data.program_id;
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

/**
 * The program id for a new owner question. An explicit `program_id`/`programId` always wins; with
 * none, the caller's own `program_members` row supplies it when its role is 'em'. PURE read — never
 * throws, never writes.
 * @param {object} db the core (program) read handle, already open
 * @param {string} sessionId the caller's session (the route's bearer claim)
 * @param {object} data the request body
 * @returns {string|null}
 */
function emProgramIdFor(db, sessionId, data = {}) {
  const given = explicitProgramId(data);
  if (given) return given;
  if (!db || typeof db.prepare !== 'function' || !sessionId) return null;
  try {
    const member = getMember(db, String(sessionId));
    return member && String(member.role) === 'em' ? String(member.programId) : null;
  } catch {
    /* expected: no program_members table yet — the caller belongs to no program, the same NULL as before */
    return null;
  }
}

module.exports = { emProgramIdFor, explicitProgramId };
