'use strict';

// The OPTIONAL fields a box's owner-ask frame carries BESIDE its own content, in one leaf module.
//
//   push             `{subscriptions:N}`, this machine's phone-push subscription count.
//   permissionNotes  `Array<{machine,rowId,text}>`, this Mac's per-Mac decline quiet
//                    line, which the hub's `_createNotesField` renders on the Machines card.
//
// WHY A SEPARATE MODULE. The two helpers were `lib/owner-asks.js`'s own module-scope functions, and
// that file sits at the 1,500-line cap with no freeze entry: a new reader cannot grow it. The `push`
// half is byte-for-byte the `_pushFieldFor` it replaced; the notes half is the one new reader. Both
// fields are ABSENT (never `null`, never `[]`) when unread, so a frame from a build without a reader
// stays key-for-key what it was and a hub's `_notesField`/`_pushField` see "no field".
//
// Pure over the injected readers: no globals, no store, no require of lib/owner-asks.js (no cycle).

/**
 * The frame's `push` field (`{subscriptions:N}`) or null when no counter is wired / the
 * count is unreadable.
 *
 * @param {(() => number|null)|null} pushSubscriptions this machine's phone-push subscription count
 * @param {(message: string) => void} log the one-line reporter
 * @returns {{subscriptions: number}|null}
 */
function pushFieldFor(pushSubscriptions, log) {
  if (typeof pushSubscriptions !== 'function') return null;
  try {
    const raw = pushSubscriptions();
    // A count that has never been FILLED is unknown, not zero — the field is
    // omitted, so the surface says nothing about phone alerts instead of a false "alerts are off".
    if (raw === null || raw === undefined) return null;
    const count = Number(raw);
    return Number.isFinite(count) ? { subscriptions: Math.max(0, Math.floor(count)) } : null;
  } catch (error) {
    // REPORT: a push-store read fault omits the field rather than failing the frame; the surface then
    // says nothing about phone alerts instead of claiming they are on.
    log(`[owner-asks] push subscription count failed: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * The frame's `permissionNotes` field — one `{machine,rowId,text}` per declined row
 * whose permission is still missing — or null when no reader is wired, the reader answers nothing, or
 * it throws. A non-array or empty answer is "no field" (never `[]`), so an older hub's merged view is
 * unchanged on a Mac with no decline.
 *
 * @param {(() => Array<object>)|null} permissionNotes the box's own note reader
 *   (`lib/owner-asks-permission.js#permissionNotes`, bound to this machine's id + service)
 * @param {(message: string) => void} log the one-line reporter
 * @returns {Array<object>|null}
 */
function permissionNotesFieldFor(permissionNotes, log) {
  if (typeof permissionNotes !== 'function') return null;
  try {
    const notes = permissionNotes();
    return Array.isArray(notes) && notes.length ? notes : null;
  } catch (error) {
    // REPORT: a broken notes reader omits the field rather than failing the frame.
    log(`[owner-asks] permission notes read failed: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * The frame's optional extra fields, already shaped for `Object.assign(frame, …)`. `{}` when neither
 * reader is wired or both answer nothing — the legacy frame exactly.
 *
 * @param {{pushSubscriptions?: Function|null, permissionNotes?: Function|null, log?: Function}} [deps]
 * @returns {{push?: {subscriptions: number}, permissionNotes?: Array<object>}}
 */
function frameExtrasFor({ pushSubscriptions = null, permissionNotes = null, log = () => {} } = {}) {
  const out = {};
  const push = pushFieldFor(pushSubscriptions, log);
  if (push) out.push = push;
  const notes = permissionNotesFieldFor(permissionNotes, log);
  if (notes) out.permissionNotes = notes;
  return out;
}

module.exports = { frameExtrasFor, pushFieldFor, permissionNotesFieldFor };
