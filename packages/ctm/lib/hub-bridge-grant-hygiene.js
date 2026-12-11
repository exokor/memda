'use strict';

// The two "can this grant key EVER match a decision?" rules, the in-memory refusal ring the SERVING
// machine exposes at GET /api/hub-bridge/grants, and the one log line every successful grant write
// emits. Everything here is a leaf — the module requires NOTHING — so lib/hub-bridge-access.js,
// lib/hub-bridge.js and lib/api/hub-bridge.js can all take it without adding a lib cycle.
//
// WHY. A defect: an exec grant can land on a key the gate never reads. Two
// key shapes can never be matched by `decide()` (lib/hub-bridge-access.js):
//
//   * `ctm-unknown-host-<port>` — the hostname-derived FALLBACK id a launchd-started box announces
//     when it has no HOSTNAME (already refused on announce). A grant keyed on it names no machine
//     that can ever call, so it is at best a dead row and at worst a misleading one in the access
//     hub's trust file.
//   * a relay PAIR key `A->B` with no live pending ask. The pair form is written by the owner
//     answering a pair-keyed ask (lib/hub-bridge-access.js `decideRelay` → `decide` → a pending row
//     whose `machineId` IS the pair key), and only the ask carries the pair identity forward. A
//     hand-entered pair key with no ask behind it can match nothing either.
//
// Refuses the WRITE for both shapes (`grantGrants` → `grant_key_unmatchable`, HTTP 400); the
// existing rows are never rewritten — `listGrants` merely labels them `unmatchable:true`.

// The hostname-derived fallback id (`lib/instance-manifest.js` `resolveInstanceId`, lines 141-148).
const FALLBACK_ID = /^ctm-unknown-host-\d+$/;
// The pair separator (`lib/hub-bridge-access.js` `RELAY_KEY_SEP`), spelled here so this leaf needs
// no edge back into the store.
const RELAY_KEY_SEP = '->';
// The refusal ring is bounded and in memory only — a restart forgets it, exactly like the
// pending rows it describes.
const REFUSAL_RING_MAX = 20;
// The display-only caller session title — at most 120 characters, no control chars.
const TITLE_MAX = 120;

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * The ONE bound a caller-supplied session title ever gets — control characters
 * dropped, whitespace trimmed to the outside only (a title may hold spaces), then cut to
 * `TITLE_MAX`. Display-only by construction: nothing that reads the result authorizes with it.
 * @param {unknown} value the raw title (from a peer frame, a session row, a trust row)
 * @returns {string} '' for anything blank, else at most 120 characters with no control characters
 */
function boundTitle(value) {
  return _text(value).replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, TITLE_MAX);
}

/**
 * The two sides of a `<actor>-><target>` pair key, or the single id when it is not a pair. A pair key
 * is tested on BOTH sides: `a->ctm-unknown-host-1` is as unmatchable as the bare fallback id.
 */
function _sides(machineId) {
  const id = _text(machineId);
  const at = id.indexOf(RELAY_KEY_SEP);
  return at < 0 ? [id] : [id.slice(0, at), id.slice(at + RELAY_KEY_SEP.length)];
}

/** The pair keys a caller says are live — a Set or an array of machine ids (both accepted). */
function _pendingSet(pendingMachineIds) {
  if (pendingMachineIds instanceof Set) return pendingMachineIds;
  return new Set((Array.isArray(pendingMachineIds) ? pendingMachineIds : []).map(_text));
}

/**
 * WHY this grant key can never match a decision, or '' when it can. Pure and total — the caller
 * (lib/hub-bridge-access.js `grantGrants`) turns a non-empty reason into its named 400 refusal, and
 * answers '' by writing exactly what it writes today.
 *
 * @param {string} machineId the key the grant would be stored under (bare id, or `A->B`)
 * @param {{pendingMachineIds?: Iterable<string>|string[]}} [options] the LIVE pending rows' machine ids
 * @returns {string} '' when the key is matchable, else the reason it never can be
 */
function unmatchableReason(machineId, { pendingMachineIds } = {}) {
  const id = _text(machineId);
  if (_sides(id).some((side) => FALLBACK_ID.test(side))) {
    return 'a fallback machine id (ctm-unknown-host-N) can never match a caller';
  }
  if (id.includes(RELAY_KEY_SEP) && !_pendingSet(pendingMachineIds).has(id)) {
    return 'a relay pair grant is written from its pending ask only';
  }
  return '';
}

/**
 * Is this STORED row keyed on a fallback id? Such a row is listed with `unmatchable:true` and
 * is never rewritten — the owner revokes it. The pair form is deliberately NOT flagged here: a pair
 * row minted from a real ask keeps its meaning after the ask is cleared, so labelling it would be a
 * false positive on every legitimate relay grant.
 */
function isUnmatchableRow(row) {
  return _sides(row && row.machineId).some((side) => FALLBACK_ID.test(side));
}

// ---------------------------------------------------------------------------------------------
// The refusal ring (memory only, newest first, a repeated key bumps its count)
// ---------------------------------------------------------------------------------------------

// Newest first. Each entry carries its own dedupe `key`; `recentRefusals()` never hands that out.
const _ring = [];

/**
 * Record one gate refusal. A repeat of the same (machineId, callerSessionId, tier, code) bumps
 * `count`/`lastAt` and moves the row to the front instead of adding a second one, so a retry storm
 * reads as one row with a count — the same shape the audit dedupe keeps in the file.
 */
function noteRefusal({ machineId, callerSessionId, tier, code, pendingId } = {}, nowMs = Date.now()) {
  const at = Number(nowMs) || 0;
  const key = [_text(machineId), _text(callerSessionId), _text(tier), _text(code)].join('\u0000');
  const found = _ring.findIndex((row) => row.key === key);
  if (found >= 0) {
    const row = _ring.splice(found, 1)[0];
    row.count += 1;
    row.lastAt = at;
    _ring.unshift(row);
    return;
  }
  _ring.unshift({
    key,
    machineId: _text(machineId),
    callerSessionId: _text(callerSessionId),
    tier: _text(tier),
    code: _text(code),
    pendingId: _text(pendingId),
    count: 1,
    firstAt: at,
    lastAt: at,
  });
  if (_ring.length > REFUSAL_RING_MAX) _ring.length = REFUSAL_RING_MAX;
}

/** The ring as `GET /api/hub-bridge/grants` reports it: the exact keys, newest first. */
function recentRefusals() {
  return _ring.map((row) => ({
    machineId: row.machineId,
    callerSessionId: row.callerSessionId,
    tier: row.tier,
    code: row.code,
    pendingId: row.pendingId,
    count: row.count,
    firstAt: row.firstAt,
    lastAt: row.lastAt,
  }));
}

/**
 * ONE line per successful grant write — `[hub-bridge] grant machineId=… session=… tier=…
 * duration=…`. It names the stored key and the duration only: never an origin, a token, a path or any
 * other argument. Returns the row it was handed, so a store can wrap its own `return` in it.
 */
function logGrant(row) {
  const always = row && row.always === true;
  const duration = always ? 'always' : `${Math.max(0, Number((row && row.ttlSec) || 0))}s`;
  console.log(`[hub-bridge] grant machineId=${_text(row && row.machineId)} session=${_text(row && row.callerSessionId)} tier=${_text(row && row.tier)} duration=${duration}`);
  return row;
}

/** Tests only: drop the ring (a fresh process starts empty). */
function _resetForTests() {
  _ring.length = 0;
}

module.exports = {
  FALLBACK_ID,
  RELAY_KEY_SEP,
  REFUSAL_RING_MAX,
  TITLE_MAX,
  boundTitle,
  unmatchableReason,
  isUnmatchableRow,
  noteRefusal,
  recentRefusals,
  logGrant,
  _resetForTests,
  resetForTests: _resetForTests,
};
