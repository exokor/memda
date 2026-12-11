'use strict';

// The hold/release trace.
//
// Rows can sit `pending` for hours with nothing naming the gate that
// held them — `last_error` is cleared the moment a row is finally delivered, and a drain holds in
// silence. This module is the ONE place that writes the two lines that make a hold attributable:
//
//   * `held(events, code)`       — ONE line per (row id, hold code). Five drains in a row log once, not
//                                  five times; a DIFFERENT code (the gate strengthened) logs once more.
//   * `released(events, channel, nowMs)` — ONE line naming the channel that finally carried the row and
//                                  how long it was held, and only for a row that was actually retried
//                                  (`attemptCount > 0`) — a first-try delivery was never held, so it is
//                                  silent.
//
// The dedupe map is bounded (CAP entries, oldest dropped) and an entry is deleted the moment a row is
// released, so a long-lived process cannot grow it without limit and a re-hold after a release logs
// again. The two helpers are pure with respect to the router: every external fact (`verdictOf`,
// `draftOpen`, `ownerHoldOf`, the sink) is injected, which is what makes them unit-testable alone.

/** Bound on the (row id -> last hold code) dedupe map — past this the oldest entry is dropped. */
const CAP = 5000;

/**
 * @param {object} [deps]
 * @param {(id:string) => ({status:string, reason:string}|null)} [deps.verdictOf] the target's status
 *   ledger verdict, or null — a null/absent answer prints `-/-`.
 * @param {(id:string) => boolean} [deps.draftOpen] whether the owner has a draft open on the target.
 * @param {(id:string) => boolean} [deps.ownerHoldOf] whether the target is under an owner hold.
 * @param {(...args:any[]) => void} [deps.log] the line sink (defaults to `console.log`).
 * @returns {{held: (events:Array<object>, code:string) => void,
 *   released: (events:Array<object>, channel:string, nowMs:number) => void}}
 */
function createHoldTrace({ verdictOf, draftOpen, ownerHoldOf, log = console.log } = {}) {
  const seenByCode = new Map(); // row id -> the hold code last logged for it

  function held(events, code) {
    for (const event of events || []) {
      const target = String(event.targetCtmSessionId);
      if (seenByCode.get(event.id) === code) continue; // one line per (row, hold code) — the whole point
      seenByCode.set(event.id, code);
      if (seenByCode.size > CAP) seenByCode.delete(seenByCode.keys().next().value);
      const verdict = typeof verdictOf === 'function' ? verdictOf(target) : null;
      const draft = typeof draftOpen === 'function' ? Boolean(draftOpen(target)) : '-';
      const hold = typeof ownerHoldOf === 'function' ? Boolean(ownerHoldOf(target)) : '-';
      log(`[program-events] held id=${event.id} kind=${event.kind} target=${target.slice(0, 8)} code=${code} verdict=${verdict ? verdict.status : '-'}/${verdict ? verdict.reason : '-'} draft=${draft} hold=${hold}`);
    }
  }

  function released(events, channel, nowMs) {
    for (const event of events || []) {
      if (!(Number(event.attemptCount) > 0)) continue; // a first-try delivery was never held — silent
      seenByCode.delete(event.id);
      log(`[program-events] released id=${event.id} kind=${event.kind} target=${String(event.targetCtmSessionId).slice(0, 8)} channel=${channel} held_ms=${nowMs - Number(event.createdAtMs)} attempts=${event.attemptCount} last_code=${event.lastError || '-'}`);
    }
  }

  return { held, released };
}

module.exports = { createHoldTrace };
