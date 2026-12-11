'use strict';

// The RECEIPT-COVERAGE rule and the ONE
// patch-id definition — as a LEAF module.
//
// WHY IT IS ITS OWN FILE (cut by a lint, not by taste). `lib/landing/submit.js` is
// reached by about a quarter of this repo's test files, so every module it imports becomes as hot as it
// is. The gate originally imported these three symbols from `lib/lane-review/final-review.js`, which
// drags in the whole review machinery (`../program/staffing`, `../program/store-read`,
// `../lane-trial/store`, `../lane-trial/checkpoint`, `../lane-trial/checkpoint-brief`) — a reach
// overage for no behavioural reason. This module requires ONLY `./constants` plus node built-ins, so a
// caller that just wants "does this receipt cover this tip?" pays for nothing else.
//
// `final-review.js` imports and RE-EXPORTS all three, so every existing caller (`patchIdOf`, the door,
// the tests) keeps working unchanged. ONE definition, two entry points, never a second spelling.

const { FINAL_RECEIPT_KIND } = require('./constants');

/**
 * The patch-id is ONE definition — this argv plus `firstPatchIdField` below — used by the door's
 * ASYNC `patchIdOf` (CTM's serving loop) AND by the landing gate's SYNC computation
 * (`lib/landing/final-review-gate.js`, which runs inside the synchronous submit path and cannot await).
 * The two runners differ; what a patch-id IS does not. `--stable` is load-bearing: without it the same
 * patch can hash differently across invocations, and the coverage would flap.
 */
const PATCH_ID_ARGS = Object.freeze(['patch-id', '--stable']);

/**
 * The first field of `git patch-id --stable`'s stdout — the patch-id. `''` when git emitted nothing
 * (an empty patch has no id); pure, so both runners parse identically.
 * @param {string} stdout
 * @returns {string}
 */
function firstPatchIdField(stdout) {
  return String(stdout || '').trim().split(/\s+/)[0] || '';
}

/** A non-empty string. Local: this module must stay free of every other import. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The reviewer slot a receipt belongs to — 2 for a slot-2 receipt (`reviewer_slot`
 * 2), 1 for everything else. A receipt with NO `reviewer_slot` key is slot 1: every 'final' receipt
 * predates the column, and the contract reserves 2 for the second blind reviewer of a 'final2' head.
 * PURE, and the ONE place the file-content rule is spelled, so the gate and the door agree.
 * @param {object} receipt the parsed receipt file
 * @returns {1|2}
 */
function receiptSlot(receipt) {
  return receipt && Number(receipt.reviewer_slot) === 2 ? 2 : 1;
}

/**
 * PURE `receiptCovers`: does `receipt` cover the tip `T`? by head (`T === head`) or by patch-id
 * (`patchId(mergeBase(target,T)..T) === patch_id`). An unreadable receipt is `invalid`; a receipt that
 * covers `T` but whose verdict is `request_changes` is `verdict_request_changes`.
 *
 * ORDER MATTERS (vs the request_changes-only case). The COVERAGE test runs BEFORE the
 * verdict test, so a `request_changes` receipt for some OTHER head (the author amended after the
 * findings, so the tip is a new commit) is a `mismatch` — nothing covers the tip — and the gate says
 * `final_review_required`. Reporting `verdict_request_changes` for a receipt that does not cover the
 * tip at all would blame the author for findings raised against a commit that is no longer the tip.
 *
 * @param {object} receipt the parsed receipt file
 * @param {{tip:string, tipPatchId?:string}} args
 * @returns {{ok:true, by:'head'|'patch_id'} | {ok:false, reason:'verdict_request_changes'|'mismatch'|'invalid'}}
 */
function receiptCovers(receipt, { tip, tipPatchId } = {}) {
  if (!receipt || typeof receipt !== 'object' || receipt.kind !== FINAL_RECEIPT_KIND || receipt.version !== 1) {
    return { ok: false, reason: 'invalid' };
  }
  const head = String(receipt.head || '');
  if (!head) return { ok: false, reason: 'invalid' };
  const byHead = nonEmptyString(tip) && String(tip) === head;
  const patchId = String(receipt.patch_id || '');
  const byPatchId = !byHead && nonEmptyString(tipPatchId) && Boolean(patchId) && String(tipPatchId) === patchId;
  if (!byHead && !byPatchId) return { ok: false, reason: 'mismatch' };
  if (String(receipt.verdict || '') !== 'approve') return { ok: false, reason: 'verdict_request_changes' };
  return { ok: true, by: byHead ? 'head' : 'patch_id' };
}

module.exports = { PATCH_ID_ARGS, firstPatchIdField, receiptCovers, receiptSlot };
