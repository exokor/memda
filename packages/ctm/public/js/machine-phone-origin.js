// public/js/machine-phone-origin.js — the phone-origin fleet fact.
//
// Split out of public/js/machine-access-shared.js when that file reached its 1500-line cap
// (packages/ctm/lint/file-size.config.json `maxFileLines`). The phone-origin block moved
// here VERBATIM — the staleness threshold, the reason words, the `checkedAt`/`data-phone-origin`
// readers and the ONE renderer — and nothing else changed, so this file's globals are exactly the
// names the moved block used to declare.
//
// LOAD ORDER (both index files and the phone shell's precache list): machine-pool-shared.js, then
// public/js/machine-access-shared.js, then THIS file, then the page. The two helpers it borrows from
// machine-access-shared.js (`accessEscFor`, `accessAgoText`) and the class map
// (`machineAccessLineClasses`) are read at CALL time — through `_phoneOriginSharedHelper`, which is
// the shared module under Node and the classic-script global in a page — so this file never reads
// that module at load and the two cannot form a load-time cycle. In Node the names come back through
// `module.exports`, and machine-access-shared.js re-exports whatever this module holds, so every
// caller that reaches them through that module (the tests) keeps working unchanged.
//
// HOUSE PATTERN: a flat classic script, exactly like public/js/machine-access-shared.js — top-level
// declarations, no UMD wrapper. In the browser those declarations ARE the page globals.

/**
 * A machine-access-shared helper: its module export under Node, its classic-script global in a page
 * (public/js/machine-access-shared.js loads first on both pages). Resolved at CALL time, so requiring
 * this file from that module never sees a half-built exports object.
 */
function _phoneOriginSharedHelper(name) {
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    var mod = require('./machine-access-shared.js');
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  var glob = (typeof globalThis === 'object' && globalThis) ? globalThis[name] : null;
  return typeof glob === 'function' ? glob : null;
}

/** The surface's escaper (machine-access-shared's accessEscFor), or null in a realm without it. */
function _phoneOriginEscFor(opts) {
  var esc = _phoneOriginSharedHelper('accessEscFor');
  return esc ? esc(opts) : null;
}

/** The relative-age text (machine-access-shared's accessAgoText), or '' in a realm without it. */
function _phoneOriginAgoText(checkedMs, now) {
  var ago = _phoneOriginSharedHelper('accessAgoText');
  return ago ? ago(checkedMs, now) : '';
}

/** The line-class map (machine-access-shared's machineAccessLineClasses), or null in a bare realm. */
function _phoneOriginLineClasses(scope) {
  var classes = _phoneOriginSharedHelper('machineAccessLineClasses');
  return classes ? classes(scope) : null;
}

// ── The phone-origin fleet fact ─────────────────────────────────────
// The coordinator's phone-origin follow (lib/phone-origin-follow.js) publishes ONE compact fact —
// {state, slug, hostname, epoch, reason|null, checkedAt, machineId} (`phoneOriginFact`) — as this
// machine's `selfHub.phoneOrigin` and, through the manifest hub block, as `row.hub.phoneOrigin` on
// every OTHER hub. `renderPhoneOriginLine` is its ONE renderer, so the two cannot drift.

/** The follow ticks once a minute; three misses is "not running". Named ONCE. */
var MACHINE_PHONE_ORIGIN_STALE_MS = 3 * 60 * 1000;

/** The follow's reason codes in plain words (a card never shows a raw `snake_case` code). */
var MACHINE_PHONE_ORIGIN_REASONS = {
  flag_off: 'the follow is switched off on the coordinator',
  relay_not_enrolled: 'not enrolled in the relay',
  relay_unavailable: 'no relay client on the coordinator',
  relay_unreachable: 'the relay could not be reached',
  relay_timeout: 'the relay timed out',
  relay_error: 'the relay reported an error',
  alias_stale_epoch: 'the phone name is held at a newer revision',
  alias_claim_failed: 'the coordinator could not claim the phone name',
  claim_failed: 'the coordinator could not claim the phone name',
  no_certificate: 'the certificate is still being issued',
  certificate_pending: 'the certificate is still being issued',
  error: 'the follow check failed',
  // (the follow states and reasons, additive): the standby's own words. The two REASON
  // codes are what the follow actually publishes (`lib/phone-origin-follow.js#_runStandby`); the two
  // STATE keys are the fallback when a fact carries a stale/absent reason.
  standby_not_enabled: 'standby takeover is switched off on this machine',
  standby_epoch_mismatch: 'the phone name is held at a different revision',
  standby_off: 'standby takeover is switched off on this machine',
  standby_waiting: 'this machine is the standby and is waiting for the relay edge',
  // The standby's certificate round ran out of time (a bounded 15-minute window, then a
  // 1 h→12 h stand-down) — the phone name stays with the coordinator until a later round succeeds.
  standby_certificate_failed: 'this machine could not get a certificate for the phone name',
};

/** One reason code as plain words; an unknown code reads as its own words, never a bare token. */
function phoneOriginReasonText(reason) {
  var code = String(reason == null ? '' : reason).trim();
  if (!code) return 'the reason is unknown';
  return MACHINE_PHONE_ORIGIN_REASONS[code] || code.replace(/_/g, ' ');
}

/** The fact's `checkedAt` (ISO or epoch ms) as ms — 0 when absent/unparsable. */
function phoneOriginCheckedMs(fact) {
  var raw = fact && fact.checkedAt;
  if (raw === undefined || raw === null || raw === '') return 0;
  var ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

/** The fact's `data-phone-origin` hook: `missing`, `stale`, or its own state. */
function phoneOriginAttribute(fact, now) {
  var f = fact && typeof fact === 'object' ? fact : null;
  if (!f) return 'missing';
  var checkedMs = phoneOriginCheckedMs(f);
  if (now != null && checkedMs && (Number(now) - checkedMs) > MACHINE_PHONE_ORIGIN_STALE_MS) return 'stale';
  return String(f.state || 'unknown');
}

/**
 * The phone-origin line for ONE coordinator card, as plain text ('' when there
 * is nothing true to say). held → "Phone URL <host> → this machine|<name>"; claiming/claimed →
 * "Phone URL: moving here…|to <name>…"; blocked → "…is not on the coordinator: <plain words>"; ANY
 * state older than the threshold → "Phone URL follow check not running (last checked <age>)"; a
 * MISSING fact renders that "not running" line only when `opts.required` (the card IS the
 * coordinator, so a missing verdict is news). `opts.self`/`opts.name` name the arrow's target and the
 * second argument (or `opts.now`) is the caller's clock, so staleness is a pure function of the fact
 * and that clock — no timer. `not_coordinator` renders nothing: that card is not the coordinator's.
 */
function renderPhoneOriginLine(fact, now, opts) {
  var o = opts || {};
  var f = fact && typeof fact === 'object' ? fact : null;
  if (!f) return o.required === true ? 'Phone URL follow check not running' : '';
  var state = String(f.state || '');
  if (state === 'not_coordinator' || !state) return '';
  // The caller's clock is the second argument (the card's own read); `opts.now` is accepted too, so
  // the `<div>` wrapper below can hand its own options object straight through.
  var clock = now == null ? (o.now == null ? null : o.now) : now;
  var checkedMs = phoneOriginCheckedMs(f);
  if (clock != null && checkedMs && (Number(clock) - checkedMs) > MACHINE_PHONE_ORIGIN_STALE_MS) {
    return 'Phone URL follow check not running (last checked ' + _phoneOriginAgoText(checkedMs, clock) + ')';
  }
  var target = o.self === true ? 'this machine' : (String(o.name || '').trim() || 'the coordinator');
  var host = String(f.hostname || f.slug || '').trim() || 'the phone URL';
  if (state === 'held') return 'Phone URL ' + host + ' → ' + target;
  if (state === 'claiming' || state === 'claimed') return 'Phone URL: moving ' + (o.self === true ? 'here' : 'to ' + target) + '…';
  if (state === 'blocked') return 'Phone URL is not on the coordinator: ' + phoneOriginReasonText(f.reason);
  // The pool STANDBY's own verdict while the relay edge serves (or
  // pre-holds) the phone name for it. The coordinator's name comes from the caller (`o.coordinatorName`
  // / `o.name`), never guessed; the host is the fact's own `hostname` (falling back to its `slug`).
  if (state === 'standby_serving') {
    var coordinatorName = String(o.coordinatorName || o.name || '').trim() || 'the coordinator';
    return 'Serving the phone URL ' + host + ' while ' + coordinatorName + ' is away';
  }
  if (state === 'standby_held') return 'Standing by for the phone URL ' + host;
  // The standby is waiting for the ENGINE to write the certificate pair inside a window.
  if (state === 'standby_claiming') return 'Getting the certificate for the phone URL ' + host;
  if (state === 'standby_off' || state === 'standby_waiting') {
    return 'Phone URL standby is not serving: ' + phoneOriginReasonText(f.reason || state);
  }
  return '';
}

/** The fact as the card's own `<div>` line (escaped). Takes the FACT, not the page. */
function machinePhoneOriginLineHtml(fact, opts) {
  var o = opts || {};
  var esc = _phoneOriginEscFor(o);
  var c = _phoneOriginLineClasses(o.scope);
  if (!esc || !c) return '';
  var text = renderPhoneOriginLine(fact, o.now, o);
  if (!text) return '';
  return '<div class="' + esc(c.line) + '" data-phone-origin="' + esc(phoneOriginAttribute(fact, o.now)) + '">' + esc(text) + '</div>';
}

// Node (tests, tooling): the same names the page gets as globals. machine-access-shared.js re-exports
// these under the names it used to declare itself, so a caller keeps requiring that one module.
if (typeof module === 'object' && module.exports) {
  module.exports = {
    MACHINE_PHONE_ORIGIN_STALE_MS: MACHINE_PHONE_ORIGIN_STALE_MS,
    MACHINE_PHONE_ORIGIN_REASONS: MACHINE_PHONE_ORIGIN_REASONS,
    phoneOriginReasonText: phoneOriginReasonText,
    phoneOriginCheckedMs: phoneOriginCheckedMs,
    phoneOriginAttribute: phoneOriginAttribute,
    renderPhoneOriginLine: renderPhoneOriginLine,
    machinePhoneOriginLineHtml: machinePhoneOriginLineHtml,
  };
}
