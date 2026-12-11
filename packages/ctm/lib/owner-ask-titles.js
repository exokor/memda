'use strict';

// The ONE spelling of an ACCESS ask's card title — the shared cue an agent quotes and the owner
// reads on the card, so the two screens never drift.
//
// WHY IT EXISTS. The incident: an agent told the owner to "approve ask <uuid>", a string the UI
// never prints. Every refusal names the ask the way the card does — its TITLE and its
// `#<8-hex ref>` — and this module is where that title is built. It mirrors, byte for byte, the
// non-browser branch of `accessAsks`'s `title` in lib/owner-asks.js:
//
//     `${who} wants to ${verb}[ and read files] on ${machineName}`
//
// `accessAsks` is owned by another lane and stays the renderer; this leaf is the requester-side copy,
// and tests/owner-asks-outbox.test.js asserts the two agree for the same row (drift fails a test).
//
// PURE and TOTAL: no clock, no store, no I/O; any input answers a bounded string.
//
// A PAIR-KEYED (relay) row names a DIFFERENT
// machine for the requester and the target, so its sentence is `"<who> wants to <verb>[ and read files]
// on <target>"` with `<target>` the relay TARGET's display name and `<who>` the caller session's title
// (plus the actor machine) when known, else the actor machine's display name. lib/relay-ask-names.js
// holds that `<who>` spelling, so this leaf and lib/owner-asks.js `accessAsks` render the ONE string.
const { relayWho } = require('./relay-ask-names');

// The same two bounds lib/owner-asks.js uses: the caller label is bounded to the detail width before
// it is composed, and the composed title is bounded to the title width.
const TITLE_MAX = 160;
const LABEL_MAX = 400;

// The verb a tier reads as. A tier with no verb of
// its own says its own name rather than nothing — mirrored here so the helper is a leaf.
const ACCESS_TIER_VERB = Object.freeze({
  read: 'read files',
  exec: 'run commands',
  browser: 'use the browser',
});

function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The `_bounded` spelling of lib/owner-asks.js: collapse whitespace, trim, ellipsize past `max`. */
function _bounded(value, max) {
  const clean = _text(value).replace(/\s+/g, ' ').trim();
  const limit = Math.max(0, Math.floor(Number(max)) || 0);
  if (clean.length <= limit) return clean;
  return limit > 0 ? clean.slice(0, limit - 1) + '…' : '';
}

/**
 * The access-card title for one ask, exactly as `accessAsks` renders a non-browser row (a merged
 * exec+read card says "… and read files").
 *
 * @param {{callerSessionTitle?: string, callerMachineName?: string, tier?: string, machineName?: string,
 *          mergedRead?: boolean, relay?: {actorName?: string, targetName?: string}|null}} [ask]
 *   `callerSessionTitle` — the caller session's own display title (the frame's display-only field);
 *   `callerMachineName` — the caller machine's display name (the `machineNameFor` reader's answer, else
 *     the row's own name); `tier` — the access tier; `machineName` — the SERVING machine's display name;
 *     `mergedRead` — true when this exec row absorbs an open read row; `relay` — the two display
 *     names of a PAIR-KEYED relay row (`lib/relay-ask-names.js` `relayNamesFor`); null/absent for every
 *     other row, whose output is byte-for-byte what it always was.
 * @returns {string} the bounded card title
 */
function accessAskTitle({ callerSessionTitle = '', callerMachineName = '', tier = '', machineName = '', mergedRead = false, relay = null } = {}) {
  const verb = ACCESS_TIER_VERB[tier] || tier;
  // A relay row names the TARGET where a plain row names the serving machine; its `<who>` is the shared
  // `relayWho` spelling (session title on the actor machine, else the actor machine's name).
  const relayTarget = relay ? _bounded(relay.targetName, LABEL_MAX) : '';
  const who = relay
    ? relayWho(callerSessionTitle, relay.actorName)
    : (_bounded(callerSessionTitle, LABEL_MAX) || _text(callerMachineName).trim() || 'A session');
  const on = relayTarget || _text(machineName).trim();
  return _bounded(mergedRead
    ? `${who} wants to ${verb} and read files on ${on}`
    : `${who} wants to ${verb} on ${on}`, TITLE_MAX);
}

// SEC (pre-public review finding, lib/hub-bridge-ops.js `fs.read`/`fs.list` ~:706 and `exec` ~:799):
// those ops accept ANY host path and run ANY command as the CTM process user — an intentional
// capability, but full host access, and an approval card that only said "read files" / "run commands"
// made the grant look narrower than it is. This is the ONE plain-language name for such a grant, so it
// is never mistaken for a narrower one: `browser` is per ORIGIN, and an unknown/absent tier is not host
// access at all. It lives here (the access-ask text leaf) so lib/owner-asks.js — which renders the ask —
// and lib/hub-bridge-ops.js — which declares the ops and re-exports these names — derive it from ONE
// source without pulling hub-bridge-ops' import closure into owner-asks' reach set
// (lint/test-reach-baseline.json).
const FULL_HOST_ACCESS_LABEL = 'Full host access';
const FULL_HOST_ACCESS_DETAIL = Object.freeze({
  read: 'reads any file as the CTM user on this computer',
  // `exec` also implies `read` (lib/hub-bridge-access.js IMPLIES), so its line says both.
  exec: 'reads any file and runs any command as the CTM user on this computer',
});

/**
 * The scope line an approval card shows for a host-access GRANT, or '' for a tier that is not full host
 * access (a `browser` grant is per ORIGIN; an unknown/absent tier is not host access either). A scoped
 * grant (a future allowed-roots / allowed-commands list) would answer a narrower line here; today every
 * `read`/`exec` grant is unscoped, so it reads "Full host access — …". Pure and total, like
 * `ACCESS_TIER_VERB`.
 * @param {string} tier the access tier (`read` | `exec` | `browser` | …)
 * @returns {string} the scope sentence, or ''
 */
function fullHostAccessNotice(tier) {
  const word = String(tier || '');
  if (word !== 'read' && word !== 'exec') return '';
  return `${FULL_HOST_ACCESS_LABEL} — ${FULL_HOST_ACCESS_DETAIL[word]}`;
}

/**
 * The full-host-access notice for an access ask of `tier` — "Full host access — …" for `read`/`exec`,
 * '' for a `browser` ask (per ORIGIN) or any other tier. The twin of the row's own `scopeNotice`
 * (lib/owner-asks.js) and of the client mirror (public/js/machine-pool-hub-bridge.js); all three read
 * `fullHostAccessNotice` above, the ONE derivation.
 * @param {string} tier the access tier
 * @returns {string} the notice, or ''
 */
function accessAskScopeNotice(tier) {
  return fullHostAccessNotice(tier);
}

module.exports = {
  accessAskTitle,
  accessAskScopeNotice,
  fullHostAccessNotice,
  FULL_HOST_ACCESS_LABEL,
  FULL_HOST_ACCESS_DETAIL,
  ACCESS_TIER_VERB,
  TITLE_MAX,
};
