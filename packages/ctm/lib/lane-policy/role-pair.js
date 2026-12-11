'use strict';

// The lane's ROLE PAIR —
// the STRONG lead resolved from the program's own staffing row, and the ECONOMY (delegate-default) pick —
// reduced to the ONE stable key a lane marker records. A later reader can then answer "did this lane run
// two distinct roles, or the same one twice?" from the marker alone, without re-reading the staffing
// ladder or the delegate mirror that resolved at create time.
//
// PURE. No I/O, no clock, no environment: the caller hands in the two ALREADY-RESOLVED picks and this
// module only normalises them and derives the key. The key is a one-way digest of the two role ids, so a
// marker never carries a second spelling of an id that could drift from the row it came from.
//
// NAMING. This file names no model, vendor or product: the two role ids are whatever the caller
// resolved. A census test guards that (tests/lane-policy-role-pair.test.js).

const crypto = require('node:crypto');

/** The one shape a pair key takes: `p_` + 12 lowercase hex digits. The marker writer shares this grammar
 *  (`lib/program/lane-marker.js`), so the writer and this module can never disagree about a valid key. */
const PAIR_KEY_RE = /^p_[0-9a-f]{12}$/;

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A trimmed route id, or null — a role that runs on the CLI's own rows carries no route. */
function routeOf(pick) {
  if (!pick || typeof pick !== 'object') return null;
  return text(pick.route) || null;
}

/**
 * The stable role-pair key — `p_` + the first 12 hex of sha256(strong + NUL + economy). The NUL
 * separator keeps `('ab', 'c')` and `('a', 'bc')` distinct, so two different role splits can never
 * collide onto one key. `economyModel` may be `''` (the lane has no economy pick).
 * @param {string} strongModel
 * @param {string} economyModel
 * @returns {string} a `/^p_[0-9a-f]{12}$/` key
 */
function pairKeyOf(strongModel, economyModel) {
  const strong = typeof strongModel === 'string' ? strongModel : '';
  const economy = typeof economyModel === 'string' ? economyModel : '';
  const digest = crypto.createHash('sha256').update(`${strong}\u0000${economy}`, 'utf8').digest('hex');
  return `p_${digest.slice(0, 12)}`;
}

/**
 * Resolve the `(strong, economy)` role pair from the two already-resolved picks.
 *
 * DEGENERATE means the pair cannot describe two DISTINCT roles: there is no strong lead, there is no
 * economy pick, or both roles resolved to the SAME model (the "the delegate default IS the staffing
 * default" state). `pairKey` is null ONLY when there is no strong model to key on — otherwise it is
 * computed with `''` for an absent economy pick, so a lane with one role still carries a stable key.
 *
 * @param {{strong?:{model?:string, route?:string|null}|null, economy?:{model?:string, route?:string|null}|null}} [input]
 * @returns {{strong:{model:string, route:string|null}|null, economy:{model:string, route:string|null}|null,
 *   pairKey:string|null, degenerate:boolean}}
 */
function resolveRolePair(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const strongModel = text(source.strong && source.strong.model);
  if (!strongModel) return { strong: null, economy: null, pairKey: null, degenerate: true };

  const strong = { model: strongModel, route: routeOf(source.strong) };
  const economyModel = text(source.economy && source.economy.model);
  if (!economyModel) {
    return { strong, economy: null, pairKey: pairKeyOf(strongModel, ''), degenerate: true };
  }
  return {
    strong,
    economy: { model: economyModel, route: routeOf(source.economy) },
    pairKey: pairKeyOf(strongModel, economyModel),
    degenerate: economyModel === strongModel,
  };
}

module.exports = { pairKeyOf, resolveRolePair, PAIR_KEY_RE };
