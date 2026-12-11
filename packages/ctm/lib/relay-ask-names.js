'use strict';

// The PAIR-KEYED (relay) ask's display
// names — the one place that turns a relay row back into "who asked" and "on what" in DISPLAY-NAME
// terms, so the owner's card and the requester's refusal can never disagree and neither ever shows a
// raw instance id or the internal "<actor> -> <target>" pair key.
//
// WHY HERE. A relay ask is keyed by the PAIR (`lib/hub-bridge-access.js` `relayKey(actor, target)` =
// `<actorId>-><targetId>`, stored as the pending row's `machineId`), because a pair grant is what the
// owner's Allow writes. The row therefore names NO single machine, so `machineNameFor(pairKey)` answers
// '' and every name reader behind the renderer is useless for it. This leaf parses the pair key back
// into its two ids and resolves each through the renderer's OWN name reader — the same
// `machineNameFor` the card already uses, which resolves this machine's own name too
// (`lib/hub-bridge-browser-access.js` `machineNameFor`).
//
// PURE and TOTAL: no clock, no store, no I/O. It reaches the durable machine-id alias graph through
// lib/machine-identity-continuity's SYNCHRONOUS `canonicalMachineId` (itself a leaf over ./env-flags),
// so the "is this pair the same machine?" check below needs no store read and adds no load-order cycle.

const { canonicalMachineId } = require('./machine-identity-continuity');
// An id is never a display name. When the
// injected reader cannot name a relay end, the card says the policy's fixed word (`another machine`), never
// the raw instance id.
const { ANOTHER } = require('@memda/shared/machine-owner-label');

// The pair key's separator, spelled exactly as lib/hub-bridge-access.js `relayKey` spells it. Instance
// ids are opaque strings that never carry this separator, so a `machineId` containing it IS a pair key.
const RELAY_KEY_SEP = '->';
const NAME_MAX = 160;

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** Collapse whitespace, trim and bound — the same shape lib/owner-ask-titles.js `_bounded` uses. */
function _bounded(value, max) {
  const clean = _text(value).replace(/\s+/g, ' ').trim();
  const limit = Math.max(0, Math.floor(Number(max)) || 0);
  if (clean.length <= limit) return clean;
  return limit > 0 ? clean.slice(0, limit - 1) + '…' : '';
}

/**
 * Parse a relay pair key into its two instance ids, or null when `machineId` is not one. Both sides
 * must be non-empty: a half-formed key (`'->x'`, `'x->'`) is not a pair and reads as a plain id, which
 * is what keeps a malformed row from being rendered as a relay.
 *
 * @param {string} machineId the pending row's `machineId` (a pair key for a relay ask)
 * @returns {{actorId: string, targetId: string}|null}
 */
function relayPairParts(machineId) {
  const id = _text(machineId);
  const at = id.indexOf(RELAY_KEY_SEP);
  if (at <= 0) return null;
  const actorId = id.slice(0, at);
  const targetId = id.slice(at + RELAY_KEY_SEP.length);
  if (!actorId || !targetId) return null;
  return { actorId, targetId };
}

/**
 * The two DISPLAY names of a relay row, resolved through a caller-supplied id -> display-name reader
 * (the renderer's own `machineNameFor`). An id the reader cannot name falls back to the policy's fixed
 * word (`another machine`) — never the id itself, never the pair string, and never empty. `null` for a
 * non-relay row, so the caller keeps its existing single-machine path byte for byte.
 *
 * @param {string} machineId the pending row's `machineId`
 * @param {(machineId: string) => (string|undefined|null)} [nameFor] the reader; a throw reads as unknown
 * @returns {{actorId: string, targetId: string, actorName: string, targetName: string}|null}
 */
function relayNamesFor(machineId, nameFor) {
  const parts = relayPairParts(machineId);
  if (!parts) return null;
  const name = (id) => {
    if (typeof nameFor !== 'function') return '';
    try {
      return _bounded(nameFor(id), NAME_MAX);
    } catch {
      /* expected: a roster read fault names no machine; the fixed word (ANOTHER) names it instead */
      return '';
    }
  };
  // The ids stay in the machine-readable fields; the display names are labels, never ids.
  return {
    actorId: parts.actorId,
    targetId: parts.targetId,
    actorName: name(parts.actorId) || ANOTHER,
    targetName: name(parts.targetId) || ANOTHER,
  };
}

/**
 * The `<who>` half of a relay ask's sentence (both builders call this, so the spelling is ONE):
 * `"<session title> on <actor machine>"` when the session title is known — so the owner sees BOTH which
 * session and where it runs — and the actor machine's display name alone otherwise. Never a raw
 * instance id (the caller resolves a name first) and never the internal pair label.
 *
 * @param {string} callerSessionTitle the caller session's own display title, when the row carries one
 * @param {string} actorName the actor machine's display name
 * @returns {string} the `<who>` half, bounded, never empty
 */
function relayWho(callerSessionTitle, actorName) {
  const title = _bounded(callerSessionTitle, NAME_MAX);
  const actor = _text(actorName).trim();
  if (title) return actor ? `${title} on ${actor}` : title;
  return actor || 'A session';
}

/**
 * does this relay pair key name the
 * SAME machine at BOTH ends — the exact instance id, or a PROVEN prior id of it (the local alias
 * graph)? A pair that resolves equal is a machine asking ITSELF across a re-mint, and a self-access
 * card must never be rendered for it. `false` for any value that is not a pair key (a plain machine
 * id, or a half-formed one), so a non-relay row is never affected.
 *
 * @param {string} machineId the pending row's `machineId` (a pair key for a relay ask)
 * @returns {boolean}
 */
function relayPairIsSameMachine(machineId) {
  const parts = relayPairParts(machineId);
  if (!parts) return false;
  return canonicalMachineId(parts.actorId) === canonicalMachineId(parts.targetId);
}

module.exports = { RELAY_KEY_SEP, relayPairParts, relayNamesFor, relayWho, relayPairIsSameMachine };
