'use strict';

// The ONE resolver that names
// the session behind a cross-session message — its title, its role, its program and the machine it
// runs on — in the exact form the renderers print.
//
// WHY IT EXISTS. measured a box's store: most asks/replies named their sender by a raw
// 36-character session UUID, although every one of those sessions has a title. The cause was the live
// readers: `lib/api/session-asks.js#defaultSessionFacts.title` returned `runtime.session.title || ''`
// for a LIVE session and never read the `ctm_sessions` row (whose title IS set, `user_renamed=1`).
// The five `|| callerSessionId` fallbacks downstream were each correct; the reader was not.
//
// So the title order is the documented one, applied to BOTH sources: a `ctm_sessions` row the user
// renamed wins, then the runtime `title`, then the runtime `label` (the pair production reads —
// lib/session-create/response.js:1084), then the row's own title, then `session <id8>`. A candidate
// that is a raw UUID or empty counts as ABSENT, and no path here ever returns a 36-char UUID.
//
// EVERY DEP IS OPTIONAL AND NOTHING THROWS. Each reader is called through `readDep`, so a caller that
// wired only a session getter (or none at all) still gets a title, and a reader that throws loses its
// field rather than failing the delivery it was naming. The module performs no I/O of its own.

/** A title that is a raw session UUID counts as ABSENT. */
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function textOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * One optional dep, read at CALL time; a reader that throws yields `undefined` (that field is omitted)
 * instead of taking the caller's delivery down with it.
 * @param {*} fn the dep, when the caller wired one
 * @param {string} arg
 * @returns {*} the reader's answer, or undefined
 */
function readDep(fn, arg) {
  if (typeof fn !== 'function') return undefined;
  try {
    return fn(arg);
  } catch {
    /* expected: an optional reader that throws names nothing — the next candidate answers */
    return undefined;
  }
}

/** A candidate worth printing: trimmed, non-empty and not a raw session UUID. '' means "absent". */
function usable(value) {
  const text = textOf(value).trim();
  if (!text) return '';
  return UUID_SHAPED.test(text) ? '' : text;
}

/**
 * The session's display title. `null` is never returned — an unnamed session reads
 * `session <id8>`, so a caller can use the answer as a payload field unguarded.
 * @param {string} ctmSessionId
 * @param {{ runtimeSession?: (id)=>object|null, dbRow?: (id)=>({title, user_renamed}|null) }} [deps]
 * @returns {string}
 */
function senderTitle(ctmSessionId, deps = {}) {
  const id = textOf(ctmSessionId).trim();
  const readers = deps && typeof deps === 'object' ? deps : {};
  const session = readDep(readers.runtimeSession, id);
  const runtime = session && typeof session === 'object' ? session : null;
  const row = readDep(readers.dbRow, id);
  const dbRow = row && typeof row === 'object' ? row : null;
  // The documented order: the user's rename on the row, then the runtime pair, then the row's
  // own title. `user_renamed` arrives as 0/1 from SQLite and as a boolean from a test fixture.
  for (const candidate of [
    dbRow && dbRow.user_renamed ? dbRow.title : '',
    runtime ? runtime.title : '',
    runtime ? runtime.label : '',
    dbRow ? dbRow.title : '',
  ]) {
    const title = usable(candidate);
    if (title) return title;
  }
  return `session ${id.slice(0, 8)}`;
}

/**
 * The whole identity — the title, the role the session holds (EM/TL member, `watched` for a
 * watched non-member, else `session`), the program label, the remote machine ('' when local) and the
 * ONE rendered `line` every envelope prints.
 * @param {string} ctmSessionId
 * @param {{ runtimeSession?:Function, dbRow?:Function, member?:Function, programLabel?:Function,
 *           watchedBy?:Function, machineOf?:Function }} [deps]
 * @returns {{id:string, title:string, role:'EM'|'TL'|'watched'|'session',
 *            program_label:string|null, machine:string|null, line:string}}
 */
function senderIdentity(ctmSessionId, deps = {}) {
  const id = textOf(ctmSessionId).trim();
  const readers = deps && typeof deps === 'object' ? deps : {};
  const title = senderTitle(id, readers);

  const member = readDep(readers.member, id);
  let role = '';
  let programLabel = '';
  if (member && typeof member === 'object') {
    const memberRole = textOf(member.role).trim().toLowerCase();
    if (memberRole === 'em' || memberRole === 'tl') {
      role = memberRole.toUpperCase();
      programLabel = usable(readDep(readers.programLabel, member.programId));
    }
  }
  if (!role) {
    // A session the owner handed to a program without adopting it is `watched`, named by the
    // program's label — a watch is not membership (that separation is the whole `program_watches` table).
    const watched = usable(readDep(readers.watchedBy, id));
    if (watched) {
      role = 'watched';
      programLabel = watched;
    }
  }
  if (!role) role = 'session';

  const machine = textOf(readDep(readers.machineOf, id)).trim();
  const line = `"${title}" (${role}`
    + `${programLabel ? ` of program "${programLabel}"` : ''}`
    + `${machine ? `, on ${machine}` : ''})`;
  return {
    id,
    title,
    role,
    program_label: programLabel || null,
    machine: machine || null,
    line,
  };
}

module.exports = { senderIdentity, senderTitle };
