'use strict';

// The ONE sqlite error classifier (lib/route-error.js uses the same one).
const { classifySqliteError } = require('../sqlite-driver');
// The program layer's ONE typed refusal class (a code + message the door maps to its own status).
const { ProgramError } = require('./staffing');

// --- the program READ doors' ONE store refusal ----------------------------------------------------
//
// A program read (the board doors, the staffing read-back) runs NO DDL and never needs the core write
// lock. When one still cannot take the store — the cooperative cross-process core write lock is briefly
// held by a writer (`SQLITE_WRITE_LOCK_BUSY`/`SQLITE_BUSY`, packages/shared/sqlite-write-lock.js), or the
// program tables do not exist yet on a fresh/old database — the door answers a TYPED, RETRYABLE 503
// (`{ ok:false, code, retry_after, next_step }`) instead of a bare 500. Classification reuses the
// driver's ONE predicate (lib/sqlite-driver.js#classifySqliteError), so it cannot drift from the write
// path's own busy test. Every other error is RETHROWn by the caller, exactly as before — no widening.
// Its own module (the responder injected) because lib/api/programs/parts/02-handle-post.js is a split
// part at its line ceiling and may not grow a declaration: one copy, imported there.
const STORE_READ_RETRY_AFTER_S = 2;

/** The typed refusal for a store READ that could not proceed, or null for every other error (the caller
 *  then propagates it unchanged — this is never a swallow). */
function storeReadRefusal(error) {
  const retry_after = STORE_READ_RETRY_AFTER_S;
  // The driver's ONE busy predicate, fed the error itself and — for a typed ProgramError like
  // `staffing_unreadable`, which carries the underlying store failure as a code/message STRING in
  // `cause` — that string as the code too, so a locked core read is still this typed, retryable 503 and
  // never reads as a generic "unreadable".
  const busy = classifySqliteError(error) === 'sqlite_busy'
    || (error && error.cause ? classifySqliteError({ code: String(error.cause) }) === 'sqlite_busy' : false);
  if (busy) {
    return {
      status: 503,
      payload: {
        ok: false, code: 'store_busy', retry_after,
        next_step: `The program store is briefly busy (a CTM write holds the core write lock). Retry in ${retry_after} s.`,
      },
    };
  }
  // Only a PROGRAM table missing is "schema pending" — a fresh or old database whose writer-side boot
  // ensure has not finished. Any other missing relation is a real fault and keeps propagating.
  if (/\bno such table:\s*program_/i.test(String((error && error.message) || error || ''))) {
    return {
      status: 503,
      payload: {
        ok: false, code: 'store_schema_pending', retry_after,
        next_step: `The program store schema is not created yet (the CTM writer is still migrating it). Retry in ${retry_after} s.`,
      },
    };
  }
  return null;
}

/** Answer a store-read refusal through the caller's own responder, `respond(res, deps, status, payload)`
 *  (the api layer's own `respond`), setting `Retry-After` when the response object takes a header.
 *  Returns true when it answered, false for every other error so the caller RETHROWs it unchanged. */
function sendStoreReadRefusal(res, deps, respond, error) {
  const refusal = storeReadRefusal(error);
  if (!refusal) return false;
  if (res && typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Retry-After', String(refusal.payload.retry_after));
  respond(res, deps, refusal.status, refusal.payload);
  return true;
}

/** The two board doors' ONE shared read→404/200 tail: `read()` produces the board; a store read that
 *  cannot proceed answers the typed refusal above; a typed `ProgramError` (e.g. `not_em` — a member that
 *  is not the EM reads the board AS itself) answers `statusOf(code)` with its code and message, exactly as
 *  the staffing read-back maps it, never an uncaught bare 500; every other error RETHROWs as before. */
async function respondBoardRead(res, deps, respond, read, statusOf) {
  let board;
  try {
    board = await read();
  } catch (error) {
    if (sendStoreReadRefusal(res, deps, respond, error)) return undefined;
    if (error instanceof ProgramError && typeof statusOf === 'function') {
      return respond(res, deps, statusOf(error.code), { ok: false, code: error.code, message: error.message });
    }
    throw error; // RETHROW: unchanged for every other error
  }
  if (!board) return respond(res, deps, 404, { ok: false, code: 'program_unknown' });
  return respond(res, deps, 200, { ok: true, ...board });
}

module.exports = { STORE_READ_RETRY_AFTER_S, storeReadRefusal, sendStoreReadRefusal, respondBoardRead };
