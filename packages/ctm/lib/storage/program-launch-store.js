'use strict';

// Remote-lane placement: the BOX side
// of a remote lane create — the launch RECEIPT reader/writer the box answers a resend from.
//
// THE SCHEMA IS NOT HERE. The DDL (`program_launch_receipts` + `program_member_claims.origin`) lives in
// lib/migrations/v103-program-launch.js — the sanctioned DDL home (lint/ddl-outside-runner.config.json)
// and a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js), exactly as v66-program-peer.js owns the
// program tables beside it. This module is the thin store on top: it holds NO raw DDL and calls the
// migration's ensure-only guard on first use.
//
// WHO CALLS THIS. lib/program/peer-handlers-lane.js#laneLaunchHandler — the box's own launch handler. It
// runs `ensureProgramLaunchStore(db)` on its program handle BEFORE its first mutate (so the receipt table
// and the claim's `origin` column exist even on a box whose FIRST program op is a launch), reads the
// stored receipt through `readLaunchReceipt`, and writes through the store ops. This module is the
// ENSURE + READER side; the receipt UPSERT that must ride the claim transaction lives with the op that
// owns that transaction (lib/storage/program-peer-store.js#_writeLaunchReceipt, plain DML).
//
// WHY THE OPS DO NOT REQUIRE THIS MODULE (and this module stops being a schema home). program-peer-store.js
// is on the `packages/ctm/db.js` FORWARD closure (tools/test-reach-lint.js `dbForwardClosure`, ceiling
// 662); a require from there to here would drag this file AND v103 into that closure. The ops therefore
// hold the UPSERT themselves — `INSERT ... ON CONFLICT` is DML, not DDL — and the ensure reaches them
// through the caller, the only side allowed to touch lib/migrations/**.
//
// ENSURE-ONLY, NO BOOT CALL. Nothing calls this module at boot (there is no ladder step — the ladder is
// frozen); a machine that never receives a `program.lane_launch` never grows the table. The ensure is
// idempotent and remembered per handle by v103 itself, so a caller may ensure on every write.
//
// WHAT THE TABLE IS FOR ("idempotent, re-checked launch"). The home sends `program.lane_launch` with
// `delivery_id = 'launch:' + ticket_id` and may resend it (the reconciler's backoff, a lost answer, a
// restart). The box must answer the SAME receipt every time and must never cut a second worktree or spawn
// a second session. Three states, written in three places:
//   * `in_progress` — step 3, BEFORE the workspace step, so a concurrent duplicate that arrives while the
//     first launch runs sees it and answers `{ok:true, state:'in_progress'}` instead of racing a worktree.
//   * `launched`    — step 7, in the SAME transaction as the claim (lib/storage/program-peer-store.js
//     #programClaimApply), carrying the receipt the home applies.
//   * `refused`     — a failure after the workspace step (or a not_feasible filter), so a resend returns
//     the same refusal instead of re-running it.
//
// DOMAIN. `program_launch_receipts` is classified 'core' in lib/db-domain-tables.js: a receipt
// names a LOCAL claim (program_member_claims), a LOCAL ctm_sessions row and its home machine, so one core
// handle serves the whole feature.

const { ensureProgramLaunchSchema, PROGRAM_LAUNCH_DDL, ENSURE_ONLY_CLAIM_COLUMNS } = require('../migrations/v103-program-launch');

/** The idempotent ensure on a raw handle — v103 remembers the handle, so this is cheap on a repeat call. */
function ensureProgramLaunchStore(db) {
  if (db) ensureProgramLaunchSchema({ getDb: () => db });
  return db;
}

/** One parsed receipt row, or null. A hand-edited/garbled `result_json` reads as `null` result, never a throw. */
function toReceiptRow(row) {
  if (!row) return null;
  let result = null;
  try {
    result = JSON.parse(String(row.result_json));
  } catch {
    result = null; // expected: a corrupt payload column is "no receipt", never a throw
  }
  return {
    ticket_id: String(row.ticket_id || ''),
    home_instance_id: String(row.home_instance_id || ''),
    state: String(row.state || ''),
    result,
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
  };
}

/**
 * The stored receipt for one ticket, or null. The home's `delivery_id` is `'launch:' + ticket_id`, so a
 * caller holding only a delivery id passes the ticket id it parsed out of it.
 * @param {object} db an already-ensured core handle
 * @param {string} ticketId
 * @returns {{ticket_id:string, home_instance_id:string, state:string, result:object|null}|null}
 */
function readLaunchReceipt(db, ticketId) {
  const wanted = String(ticketId || '').trim();
  if (!wanted || !db || typeof db.prepare !== 'function') return null;
  try {
    return toReceiptRow(db.prepare('SELECT * FROM program_launch_receipts WHERE ticket_id = ?').get(wanted));
  } catch {
    return null; // expected: no receipts table on an old/partial database -> nothing stored
  }
}

/**
 * Upsert one receipt. Written on step 3 (`in_progress`), and — inside the claim transaction — on step 7
 * (`launched`) or on a stored refusal. `state` is validated against the three the CHECK declares.
 * @param {object} db an already-ensured core handle
 * @param {{ticketId:string, homeInstanceId?:string, state:string, result?:object|string, nowMs?:number}} input
 * @returns {{ticket_id:string, state:string}}
 */
function writeLaunchReceipt(db, input = {}) {
  const ticketId = String(input.ticketId || '').trim();
  if (!ticketId) throw new Error('writeLaunchReceipt: ticketId is required');
  const state = String(input.state || '');
  if (!['in_progress', 'launched', 'refused'].includes(state)) {
    throw new Error(`writeLaunchReceipt: unknown state ${state}`);
  }
  const resultJson = typeof input.result === 'string' ? input.result : JSON.stringify(input.result === undefined ? {} : input.result);
  const ms = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
  const date = new Date(ms);
  const at = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  db.prepare(`INSERT INTO program_launch_receipts (ticket_id, home_instance_id, state, result_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET
        home_instance_id = excluded.home_instance_id,
        state = excluded.state,
        result_json = excluded.result_json,
        updated_at = excluded.updated_at`).run(
    ticketId,
    String(input.homeInstanceId == null ? '' : input.homeInstanceId),
    state,
    resultJson,
    at,
    at,
  );
  return { ticket_id: ticketId, state };
}

module.exports = {
  // The schema module, re-exported so a caller that only knows this store still gets the ensure and the
  // two DDL constants (the migration and this store are one feature; the split is the DDL home's).
  ensureProgramLaunchSchema,
  ensureProgramLaunchStore,
  readLaunchReceipt,
  writeLaunchReceipt,
  toReceiptRow,
  PROGRAM_LAUNCH_DDL,
  ENSURE_ONLY_CLAIM_COLUMNS,
};
