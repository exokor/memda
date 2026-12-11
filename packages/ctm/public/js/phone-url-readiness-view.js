// public/js/phone-url-readiness-view.js — the phone-URL READINESS surface.
//
// SERVER SIDE, lib/phone-url-readiness.js answers "can this machine hold the phone URL?" and every
// machine publishes the verdict inside its manifest `hub` block (`phoneOriginReadiness`), read by every
// hub as `row.hub.phoneOriginReadiness`; lib/api/coordinator-switch.js reads the TARGET's copy BEFORE
// the fence and refuses with `phone_url_will_not_follow` unless the owner acknowledged. THIS file is
// the client half, split into its own classic script for the same reason public/js/machine-phone-origin.js
// was (public/js/machine-access-shared.js reached its 1500-line cap): the plain words, the standby
// card's LINE, and the switch dialog's WARNING + confirmation checkbox.
//
// LOAD ORDER (both index files, the phone shell's precache list and the vm test harness): it loads
// AFTER public/js/machine-phone-origin.js and public/js/machine-join-pool.js, and before the page. The
// helpers it borrows from public/js/machine-access-shared.js (`accessEscFor`, `accessAgoText`,
// `machineAccessLineClasses`, `machineCoordinatorIds`) are read at CALL time — the shared module under
// Node, the classic-script globals in a page — through `_phoneUrlSharedHelper`, so this file never
// reads that module at load and no load-time cycle can form.
//
// The readiness fact now ALSO carries the standby-takeover pair
// (`standbyTakeover: {enabled, state}`, lib/phone-url-readiness.js#localPhoneUrlReadiness), and the
// standby's card gains a SECOND line — "Takes over automatically: …" — rendered by
// `phoneUrlTakesOverAutomaticallyText`. It is a SIBLING `<div>` (its own `data-phone-url-takeover`
// hook), never appended to the readiness sentence above, so the two hooks and the two sentences stay
// independently readable. Everything else here still reads only the fields it knows (`ready`,
// `reason`) and ignores the rest, so a later revision can add to the fact without touching this file.
//
// HOUSE PATTERN: a flat classic script, exactly like public/js/machine-phone-origin.js — top-level
// declarations, no UMD wrapper. In the browser those declarations ARE the page globals.

/**
 * A machine-access-shared helper: its module export under Node, its classic-script global in a page
 * (public/js/machine-access-shared.js loads first on both pages). Resolved at CALL time, so requiring
 * this file from that module never sees a half-built exports object.
 */
function _phoneUrlSharedHelper(name) {
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    var mod = require('./machine-access-shared.js');
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  var glob = (typeof globalThis === 'object' && globalThis) ? globalThis[name] : null;
  return typeof glob === 'function' ? glob : null;
}

/** The surface's escaper (machine-access-shared's accessEscFor), or null in a realm without it. */
function _phoneUrlEscFor(opts) {
  var esc = _phoneUrlSharedHelper('accessEscFor');
  return esc ? esc(opts) : null;
}

/** The line-class map (machine-access-shared's machineAccessLineClasses), or null in a bare realm. */
function _phoneUrlLineClasses(scope) {
  var classes = _phoneUrlSharedHelper('machineAccessLineClasses');
  return classes ? classes(scope) : null;
}

/** The population assignment's coordinator ids (machine-access-shared's machineCoordinatorIds). */
function _phoneUrlCoordinatorIds(facts) {
  var read = _phoneUrlSharedHelper('machineCoordinatorIds');
  var ids = read ? read(facts || {}) : [];
  return Array.isArray(ids) ? ids.map(function (id) { return String(id == null ? '' : id); }).filter(Boolean) : [];
}

// ── The phone-URL readiness fact ──────────────────────────────────────
// The coordinator switch's defect is that a hand failover can move the coordinator to a machine
// that is NOT enrolled in the relay, so the phone name silently stays on the dead box. Every machine
// publishes `{ready, reason, checkedAt}` about ITSELF (lib/phone-url-readiness.js); this is the ONE
// renderer of it, so the standby's card and the switch dialog cannot drift.

/** The readiness reasons in plain words (a card never shows a raw `snake_case` code). */
var PHONE_URL_READINESS_REASONS = {
  relay_disabled: 'the relay follow is switched off on it',
  relay_not_enrolled: 'not enrolled in the relay',
  tunnel_not_connected: 'its relay tunnel is not connected',
  unknown: 'its readiness is unknown',
};

/** The switch dialog's acknowledgement checkbox — the id `checkedAck('phone-url')` reads. */
var PHONE_URL_ACK_FIELD_ID = 'machine-hub-field-phone-url-ack';

/** One reason code as plain words; an unknown code reads as its own words, never a bare token. */
function phoneUrlReadinessReasonText(reason) {
  var code = String(reason == null ? '' : reason).trim();
  if (!code) return 'the reason is unknown';
  return PHONE_URL_READINESS_REASONS[code] || code.replace(/_/g, ' ');
}

/**
 * The readiness fact for ONE card: this machine's own verdict (`selfHub.phoneOriginReadiness`) or —
 * on every other hub — the fact the machine published in its own manifest (`row.hub.phoneOriginReadiness`).
 * `null` when neither carries a readable one, never a guessed state.
 */
function phoneUrlReadinessFor(row, self, facts) {
  var f = facts && typeof facts === 'object' ? facts : {};
  var selfHub = f.selfHub && typeof f.selfHub === 'object' ? f.selfHub : null;
  var hub = row && row.hub && typeof row.hub === 'object' ? row.hub : null;
  var fact = self === true ? (selfHub ? selfHub.phoneOriginReadiness : null) : (hub ? hub.phoneOriginReadiness : null);
  return fact && typeof fact === 'object' && !Array.isArray(fact) ? fact : null;
}

/** The fact's own answer as a styling/test hook: `yes`, `no`, or `unknown` (never a guessed one). */
function phoneUrlReadinessAttribute(readiness) {
  var f = readiness && typeof readiness === 'object' ? readiness : null;
  if (!f || typeof f.ready !== 'boolean') return 'unknown';
  return f.ready === true ? 'yes' : 'no';
}

/**
 * The ONE sentence — "Can take over the phone URL: yes", "…: no (not enrolled in the
 * relay)", or "…: unknown" when the machine published no readable fact (an older build). Never ''.
 */
function phoneUrlCanTakeOverText(readiness) {
  var f = readiness && typeof readiness === 'object' ? readiness : null;
  if (!f || typeof f.ready !== 'boolean') return 'Can take over the phone URL: unknown';
  if (f.ready === true) return 'Can take over the phone URL: yes';
  return 'Can take over the phone URL: no (' + phoneUrlReadinessReasonText(f.reason) + ')';
}

/** The standby-takeover states in plain words (a card never shows a raw `snake_case` code). */
var PHONE_URL_TAKEOVER_REASONS = {
  standby_serving: 'this machine is serving the phone URL now',
  standby_held: 'this machine is standing by for the phone URL',
  standby_waiting: 'this machine is waiting for the relay edge',
  standby_off: 'takeover is switched off on this machine',
  not_coordinator: 'this machine is not the pool standby',
};

/** One takeover state as plain words; an unknown code reads as its own words, never a bare token. */
function phoneUrlTakeoverReasonText(reason) {
  var code = String(reason == null ? '' : reason).trim();
  if (!code) return 'its takeover state is unknown';
  return PHONE_URL_TAKEOVER_REASONS[code] || code.replace(/_/g, ' ');
}

/** The takeover pair off a readiness fact (`{enabled, state}`), or `null` when absent/bad. */
function _phoneUrlTakeoverPair(readiness) {
  var f = readiness && typeof readiness === 'object' ? readiness : null;
  var t = f && f.standbyTakeover;
  return t && typeof t === 'object' && !Array.isArray(t) ? t : null;
}

/**
 * The standby card's SECOND line — does this machine take the phone URL over
 * AUTOMATICALLY, and why not when it does not? `yes` ONLY for the two serving states (`standby_held`,
 * `standby_serving`: the states in which the guard would actually let this box serve the phone URL).
 * Every other state names its reason in plain words; a fact that carries no takeover pair at all (an
 * older publisher) says so, never a guessed `yes`. Never ''.
 */
function phoneUrlTakesOverAutomaticallyText(readiness) {
  var t = _phoneUrlTakeoverPair(readiness);
  var state = t && typeof t.state === 'string' ? t.state : '';
  if (state === 'standby_held' || state === 'standby_serving') return 'Takes over automatically: yes';
  if (!t) return 'Takes over automatically: no (it published no takeover state)';
  if (t.enabled !== true) return 'Takes over automatically: no (takeover is switched off on it)';
  return 'Takes over automatically: no (' + phoneUrlTakeoverReasonText(state) + ')';
}

/** The takeover verdict as a styling/test hook: `yes`, `no`, or `unknown`. */
function phoneUrlTakeoverAttribute(readiness) {
  var t = _phoneUrlTakeoverPair(readiness);
  if (!t) return 'unknown';
  var state = typeof t.state === 'string' ? t.state : '';
  return state === 'standby_held' || state === 'standby_serving' ? 'yes' : 'no';
}

/** This card's machine id — the row's own, else the hub's own identity on the self card. */
function _phoneUrlRowId(row, self, facts) {
  var id = String((row && row.instanceId) || '');
  if (id) return id;
  var f = facts && typeof facts === 'object' ? facts : {};
  var selfHub = f.selfHub && typeof f.selfHub === 'object' ? f.selfHub : null;
  return self === true && selfHub ? String(selfHub.instanceId || '') : '';
}

/**
 * Is this card's machine the assignment's STANDBY — a coordinator id that is NOT the first? The
 * readiness line is the standby's own (the current coordinator already holds the phone URL, and a box
 * that is not a takeover candidate is not asked the question), so every other card renders nothing.
 */
function phoneUrlIsStandby(row, self, facts) {
  var ids = _phoneUrlCoordinatorIds(facts);
  if (ids.length < 2) return false;
  var id = _phoneUrlRowId(row, self, facts);
  return !!id && ids.indexOf(id) > 0;
}

/** The fact as the standby card's own line (escaped). Takes the ROW + the page facts, not the page. */
function machinePhoneUrlCanTakeOverLineHtml(row, self, facts, opts) {
  var o = opts || {};
  if (!phoneUrlIsStandby(row, self, facts)) return '';
  var esc = _phoneUrlEscFor(o);
  var c = _phoneUrlLineClasses(o.scope);
  if (!esc || !c) return '';
  var readiness = phoneUrlReadinessFor(row, self, facts);
  return '<div class="' + esc(c.line) + '" data-phone-url-readiness="' + esc(phoneUrlReadinessAttribute(readiness)) + '">'
    + esc(phoneUrlCanTakeOverText(readiness)) + '</div>'
    + '<div class="' + esc(c.line) + '" data-phone-url-takeover="' + esc(phoneUrlTakeoverAttribute(readiness)) + '">'
    + esc(phoneUrlTakesOverAutomaticallyText(readiness)) + '</div>';
}

/**
 * The switch/takeover dialog's warning + confirmation checkbox, from the preflight's
 * `phoneUrl` decision (`{ok, reason, needsAck}` — lib/phone-url-readiness.js#phoneUrlPreflight).
 * '' when the target is ready (nothing to warn about). The checkbox id and the `data-coordinator-ack`
 * hook are what public/js/fleet-settings-view.js's own change handler and `checkedAck` read, exactly
 * like the takeover acknowledgement beside it, so the owner must tick it before Confirm can send.
 */
function phoneUrlPreflightWarningHtml(decision, opts) {
  var o = opts || {};
  var esc = _phoneUrlEscFor(o);
  if (!esc) return '';
  if (!phoneUrlNeedsAck(decision)) return '';
  var reason = phoneUrlReadinessReasonText(decision.reason);
  return '<div class="machine-hub-line" data-phone-url-warning="' + esc(String(decision.reason || 'unknown')) + '">'
    + esc('Phone URL will not follow: ' + reason) + '</div>'
    + '<label class="machine-hub-choice"><input type="checkbox" id="' + esc(PHONE_URL_ACK_FIELD_ID) + '"'
    + ' data-machine-hub-focus="' + esc(PHONE_URL_ACK_FIELD_ID) + '" data-coordinator-ack="phone-url">'
    + ' I understand the phone URL will not follow to this machine</label>';
}

/** True when a preflight `phoneUrl` decision needs the owner's acknowledgement (a not-ready target). */
function phoneUrlNeedsAck(decision) {
  return !!(decision && typeof decision === 'object' && decision.needsAck === true);
}

// Node (tests, tooling): the same names the page gets as globals.
if (typeof module === 'object' && module.exports) {
  module.exports = {
    PHONE_URL_READINESS_REASONS: PHONE_URL_READINESS_REASONS,
    PHONE_URL_ACK_FIELD_ID: PHONE_URL_ACK_FIELD_ID,
    phoneUrlReadinessReasonText: phoneUrlReadinessReasonText,
    phoneUrlReadinessFor: phoneUrlReadinessFor,
    phoneUrlReadinessAttribute: phoneUrlReadinessAttribute,
    phoneUrlCanTakeOverText: phoneUrlCanTakeOverText,
    PHONE_URL_TAKEOVER_REASONS: PHONE_URL_TAKEOVER_REASONS,
    phoneUrlTakeoverReasonText: phoneUrlTakeoverReasonText,
    phoneUrlTakesOverAutomaticallyText: phoneUrlTakesOverAutomaticallyText,
    phoneUrlTakeoverAttribute: phoneUrlTakeoverAttribute,
    phoneUrlIsStandby: phoneUrlIsStandby,
    machinePhoneUrlCanTakeOverLineHtml: machinePhoneUrlCanTakeOverLineHtml,
    phoneUrlPreflightWarningHtml: phoneUrlPreflightWarningHtml,
    phoneUrlNeedsAck: phoneUrlNeedsAck,
  };
}
