'use strict';

// the
// program publication hold's ONE WRITE, lifted out of lib/storage/program-store.js whole (bin/file-size-
// lint.js file-size view: that file sits at its 1500-line cap, so the op body moves here and
// program-store.js keeps only the registration). Behaviour is byte-identical to the inline version.
//
// factory receives the store's `ctx` — its already-ensured `handle` — so no
// store helper is duplicated here and this leaf requires no store internals (it cannot cycle back into
// program-store.js). The pure field helpers (`normalizeReason`, `nowMsOf`) come from
// lib/program/publication-hold.js, which stays reader-only, so the stored shape is defined in one place.
//
// ONLY THE OPS TABLE REACHES IT. program-store.js composes this set into the single `programStoreMutate`
// surface db.js binds, so the serving process never holds a raw `programs` write handle — the exact shape
// lib/storage/session-edit-paths-store.js uses (main-write-owner-migration: no raw SQL write on the
// main-thread request path).

const { normalizeReason, nowMsOf } = require('../program/publication-hold');

/**
 * The publication hold's write op, bound to a caller's `handle()`.
 * @param {{handle:Function}} ctx the store's own closure: `handle()` → an already-ensured core handle
 * @returns {{programPublicationHoldSet:Function}} the op, keyed as PROGRAM_OPS names it
 */
function createPublicationHoldOps(ctx) {
  const { handle } = ctx;
  return { programPublicationHoldSet: (args = {}) => setPublicationHoldRow(handle(), args) };
}

/**
 * The program publication hold's ONE WRITE — set or release
 * `programs.publication_hold_json`. Runs INSIDE the DB-owner worker, so the caller never holds a write
 * handle (main-write-owner-migration).
 * @param {object} db an already-ensured core handle (the caller's `handle()`)
 * @param {{programId:string, held?:boolean, bySession?:string|null, reason?:string, now?:Function|number}} args
 * @returns {{held:boolean, at:string|null, by_session:string|null, reason:string}} the stored object
 * @throws Error `.code = 'program_not_found'` when the id matches no `programs` row
 */
function setPublicationHoldRow(db, args = {}) {
  const id = String(args.programId == null ? '' : args.programId);
  const exists = db.prepare('SELECT id FROM programs WHERE id = ?').get(id);
  if (!exists) {
    const error = new Error(`program_not_found: ${id}`);
    error.name = 'ProgramStoreError';
    error.code = 'program_not_found';
    error.programId = id;
    throw error;
  }
  const stored = {
    held: args.held === true,
    at: new Date(nowMsOf(args.now)).toISOString(),
    by_session: args.bySession === undefined || args.bySession === null ? null : String(args.bySession),
    reason: normalizeReason(args.reason),
  };
  db.prepare('UPDATE programs SET publication_hold_json = ? WHERE id = ?').run(JSON.stringify(stored), id);
  return stored;
}

module.exports = { createPublicationHoldOps };
