// public/js/machine-pool-hub-bridge.js — the hub-bridge access surface, split out of
// public/js/machine-pool-shared.js when that file reached its 1500-line ceiling.
//
// Same UMD sibling shape as public/js/history-seek.js. public/index.html and public/m/index.html load
// THIS file IMMEDIATELY BEFORE machine-pool-shared.js, which binds every name below once at its top
// (this global in a page or vm realm, require('./machine-pool-hub-bridge.js') under Node). The
// dependency is one-way -- this block reads nothing from the pool module or from any other script.
//
// Holds the whole hub-bridge access surface: the audit section and its delegated wiring, the approval
// banner, the request bodies, the trust/deny/revoke row builders, the grant copy, and the
// machine-folder facts. Pure: nothing here touches the network, a timer or a clock -- every presenter
// takes its `now`, its document and its escaper from the caller.

// ── hub-bridge access ─
// ONE copy of the Access block's DOM-free half: the effective policy, the three row texts
// (grants / open asks / audit), the block and banner markup, and the request bodies the writes send.
// The desktop Machines page (js/app/machines-page.js) and the phone Machines card (m/app.js) both
// call these; each passes its own escaper and its own class names, because the two DOM trees have
// always used different prefixes (`mpc-*` vs `mp-*`) and neither class set is styled anywhere.
//
// Everything here is pure: no DOM, no fetch, no clock (every caller passes `now`). The delegated
// event wiring, the fetches and the toast copy stay in the surface that owns them.

var MACHINES_PAGE_AUDIT_LIMIT = 20;
var MACHINES_PAGE_TRUST_VALUES = ['ask', 'always', 'never'];
var MACHINES_PAGE_TRUST_DEFAULT = 'ask';
// The timed grant — the TTL a pending ask's "For 1 hour" buttons are answered with.
var MACHINES_PAGE_GRANT_TTL_SEC = 3600;
var HUB_BRIDGE_DENY_LABEL = 'Deny';
var HUB_BRIDGE_REVOKE_LABEL = 'Revoke';
// The four answers to an ask are
// the product of a SCOPE (this session / every session of the asking machine) and a DURATION (1 hour,
// held in memory / always, persisted in the trust file). The machine scope travels as the `'*'` caller
// id on the wire, in memory and on disk. No answer writes machine trust, so none changes the mesh.
var HUB_BRIDGE_ALL_SESSIONS = '*';
var HUB_BRIDGE_GRANT_GROUPS = [
  { key: 'hour', label: 'For 1 hour', choices: ['session-hour', 'machine-hour'] },
  { key: 'always', label: 'Always', choices: ['session-always', 'machine-always'] },
];
var HUB_BRIDGE_GRANT_CHOICES = {
  'session-hour': { scope: 'session', always: false, label: 'This session', primary: true },
  'machine-hour': { scope: 'machine', always: false, label: 'All sessions' },
  'session-always': { scope: 'session', always: true, label: 'This session' },
  'machine-always': { scope: 'machine', always: true, label: 'All sessions' },
};
// An ORIGIN-LESS browser row — the
// generic gate's ask, not the per-origin door card — takes all four answers like a read/exec row, plus
// this one dim line so the owner knows what the wider answer does NOT cover. The Chrome door still
// grants one origin at a time (lib/hub-bridge-browser-access.js `grantFor`), which is why the note
// exists at all; a row that IS a browser ask (an origin) renders its own card instead.
var HUB_BRIDGE_BROWSER_SITES_NOTE = 'Sites in your Chrome still ask one at a time';
// What a REFUSED hub-bridge
// write says. The four refusals the write itself can come back with — the browser scope the server will
// not take, a grant shape it will not save, its own storage failure, and a remembered deny — get one
// sentence each, here beside the code that sends the write, so the Machines page (js/app/machines-page.js)
// can say WHY instead of blaming the network. The visible string never carries the raw code;
// that rides the toast's `data-code`.
var HUB_BRIDGE_ERROR_TEXT = {
  grant_invalid: "That access can't be granted this way — grant it to this session for a time",
  access_grant_invalid: "That grant isn't one this machine can save — pick the session and a time for it",
  hub_bridge_error: "The hub couldn't save that grant — check the hub's log",
  hub_grant_denied: 'You denied this; it stays denied for an hour unless you grant it',
};

/**
 * The sentence for a hub-bridge refusal code, or `''` when this map does not own that code — the caller's
 * own fallback then decides (js/app/machines-page.js keeps its own map for everything else). The
 * server's compound `"<code>: <detail>"` shape (lib/api/hub-bridge.js) resolves on its code.
 */
function hubBridgeErrorText(code) {
  var key = String(code == null ? '' : code).trim().split(/[\s:]/)[0];
  return Object.prototype.hasOwnProperty.call(HUB_BRIDGE_ERROR_TEXT, key) ? HUB_BRIDGE_ERROR_TEXT[key] : '';
}
var HUB_BRIDGE_TIER_VERBS = { read: 'read files', exec: 'run commands', browser: 'use the browser' };
// Security note (lib/hub-bridge-ops.js `createFsReadOp`/`createExecOp`): a read/exec
// grant is FULL HOST ACCESS — any file readable, any command runnable as the CTM user. The approval
// surface says only "read files" / "run commands", which makes the grant look narrower than it is.
// This is the ONE plain-language line those surfaces add, and the MIRROR of lib/hub-bridge-ops.js's
// FULL_HOST_ACCESS_LABEL / FULL_HOST_ACCESS_DETAIL: a classic browser script cannot `require` the
// server module, so the two strings live once, here, and a test pins them equal to the server's.
// `browser` (per ORIGIN) and every other tier carry no such line.
var HUB_BRIDGE_FULL_HOST_LABEL = 'Full host access';
var HUB_BRIDGE_FULL_HOST_DETAIL = {
  read: 'reads any file as the CTM user on this computer',
  exec: 'reads any file and runs any command as the CTM user on this computer',
};

/** The full-host-access scope line for `tier`, or '' for a tier that is not host access. Pure, total. */
function hubBridgeFullHostNotice(tier) {
  var word = String(tier || '');
  if (word !== 'read' && word !== 'exec') return '';
  return HUB_BRIDGE_FULL_HOST_LABEL + ' — ' + HUB_BRIDGE_FULL_HOST_DETAIL[word];
}
var HUB_BRIDGE_FOOT_NOTE = 'Change later on the Machines page';
// The head's lock: an inline SVG (14 px, stroke currentColor) — no emoji, no external asset.
var HUB_BRIDGE_LOCK_SVG = '<svg class="hbb-lock" width="14" height="14" viewBox="0 0 24 24" fill="none"'
  + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
  + ' aria-hidden="true" focusable="false"><rect x="4" y="10" width="16" height="11" rx="2"></rect>'
  + '<path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>';

// The desktop's class names. A caller overrides what it needs through `opts.classes`.
var MACHINE_ACCESS_CLASSES = Object.freeze({
  block: 'mpc-access',
  head: 'mpc-access-head',
  list: 'mpc-access-list',
  rowPending: 'mpc-pending',
  rowGrant: 'mpc-grant',
  rowAudit: 'mpc-audit',
  rowAuditFailed: 'mpc-audit-failed',
  text: 'mpc-access-text',
  btn: 'mpc-btn mpc-access-btn',
  btnDanger: 'mpc-btn mpc-access-btn mpc-danger',
  trust: 'mpc-trust',
  trustSelect: 'mpc-trust-select',
  trustAll: 'mpc-trust-all',
  // The audit list is a native <details>, collapsed by default.
  auditDetails: 'mpc-audit-log',
  auditSummary: 'mpc-audit-summary',
  auditFail: 'mpc-audit-fail',
  // The approval prompt's own structural classes. They are `hbb-*` on BOTH surfaces — the two
  // surfaces differ only in the stylesheet that dresses them (public/css/app.css vs public/m/app.css).
  // NOTE: `bannerHead` (not `head`) because `head` above is the Access block's own header row.
  grants: 'hbb-grants',
  grantLabel: 'hbb-label',
  grantSeg: 'hbb-seg',
  grantBtn: 'hbb-btn',
  grantPrimary: 'hbb-primary',
  detail: 'hbb-detail',
  deny: 'hbb-deny',
  foot: 'hbb-foot',
  note: 'hbb-note',
  bannerHead: 'hbb-head',
  icon: 'hbb-icon',
  tier: 'hbb-tier',
});

// The phone's class names (public/m/app.js). Same structure, same hooks, different prefix.
var MACHINE_ACCESS_CLASSES_PHONE = Object.freeze(Object.assign({}, MACHINE_ACCESS_CLASSES, {
  block: 'mp-access',
  head: 'mp-access-head',
  list: 'mp-access-list',
  rowPending: 'mp-access-row mp-access-pending',
  rowGrant: 'mp-access-row mp-access-grant',
  rowAudit: 'mp-access-row mp-access-audit',
  rowAuditFailed: 'mp-audit-failed',
  text: 'mp-access-text',
  btn: 'mp-btn',
  btnDanger: 'mp-btn mp-danger',
  trust: 'mp-access-trust',
  trustSelect: '',
  trustAll: 'mp-access-trust-all',
  auditDetails: 'mp-audit-log',
  auditSummary: 'mp-audit-summary',
  auditFail: 'mp-audit-fail',
}));

function machineAccessClasses(overrides) {
  if (!overrides || typeof overrides !== 'object') return MACHINE_ACCESS_CLASSES;
  return Object.assign({}, MACHINE_ACCESS_CLASSES, overrides);
}

// The escaper a caller hands in is the surface's own (desktop mEsc / phone esc). This fallback is
// the phone's own map, so a bare vm realm still renders escaped text rather than raw server bytes.
function machineEscape(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

function machineAccessEsc(opts) {
  return (opts && typeof opts.esc === 'function') ? opts.esc : machineEscape;
}

/** "45s" / "12m" / "3h" — the age/ttl unit every Access row prints. */
function machineSpanText(totalSeconds) {
  var secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (secs < 60) return secs + 's';
  if (secs < 3600) return Math.round(secs / 60) + 'm';
  return Math.round(secs / 3600) + 'h';
}

/** The session short id every Access row prints (8 chars, like the tab strip). */
function machineShortId(value) {
  return String(value || '').slice(0, 8);
}

/** A machine's effective policy — its own row when it is one of the three values, else the default. */
function machineEffectiveTrust(trust, instanceId) {
  var id = String(instanceId || '');
  if (trust && trust.machines && Object.prototype.hasOwnProperty.call(trust.machines, id)) {
    var own = String(trust.machines[id]);
    if (MACHINES_PAGE_TRUST_VALUES.indexOf(own) !== -1) return own;
  }
  var dflt = trust && String(trust.default || '');
  return MACHINES_PAGE_TRUST_VALUES.indexOf(dflt) !== -1 ? dflt : MACHINES_PAGE_TRUST_DEFAULT;
}

function machineTrustOptionsHtml(trust, instanceId, opts) {
  var esc = machineAccessEsc(opts);
  var current = machineEffectiveTrust(trust, instanceId);
  return [['ask', 'Ask'], ['always', 'Always'], ['never', 'Never']].map(function (pair) {
    return '<option value="' + esc(pair[0]) + '"' + (pair[0] === current ? ' selected' : '') + '>' + esc(pair[1]) + '</option>';
  }).join('');
}

// The per-machine select. The id rides a data attribute (not an inline handler), so one delegated
// listener per surface serves every render, and a repaint can never strand a handler.
function machineTrustSelectHtml(instanceId, trust, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var cls = classes.trustSelect ? ' class="' + esc(classes.trustSelect) + '"' : '';
  return '<label class="' + esc(classes.trust) + '">Can use this computer:'
    + '<select' + cls + ' data-hub-bridge-trust="' + esc(String(instanceId || '')) + '"'
    + ' aria-label="Can use this computer">'
    + machineTrustOptionsHtml(trust, instanceId, opts) + '</select></label>';
}

/** The page switch: 'always' on, 'ask' off. */
function machineTrustAllHtml(trust, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var on = !!(trust && String(trust.default || '') === 'always');
  return '<label class="' + esc(classes.trustAll) + '">'
    + '<input type="checkbox"' + (on ? ' checked' : '') + ' data-hub-bridge-trust-all> Trust all my machines</label>';
}

/**
 * One active grant: tier, whose session it covers, how long is left, [Revoke]. A machine-scope row is
 * written `'*'` on the wire, so the row says "all sessions"; an `always` row has no ttl at all.
 */
function machineGrantRowHtml(row, now, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var left = Math.max(0, Math.round((Number(r.expiresAt || 0) - Number(now || 0)) / 1000));
  var who = String(r.callerSessionId || '') === HUB_BRIDGE_ALL_SESSIONS ? 'all sessions' : machineShortId(r.callerSessionId);
  var when = r.always === true ? 'always' : machineSpanText(left) + ' left';
  var text = String(r.tier || '') + ' · ' + who + ' · ' + when;
  return '<div class="' + esc(classes.rowGrant) + '" data-grant-tier="' + esc(r.tier) + '">'
    + '<span class="' + esc(classes.text) + '">' + esc(text) + '</span>'
    + '<button type="button" class="' + esc(classes.btn) + '" data-hub-bridge="revoke"'
    + ' data-machine-id="' + esc(r.machineId) + '"'
    + ' data-session-id="' + esc(r.callerSessionId) + '"'
    + ' data-tier="' + esc(r.tier) + '">' + esc(HUB_BRIDGE_REVOKE_LABEL) + '</button>'
    + '</div>';
}

/** The verb the sentence and every title use for a tier; an unknown tier is shown as its raw word. */
function hubBridgeTierVerb(tier) {
  var word = String(tier || '');
  return HUB_BRIDGE_TIER_VERBS[word] || word;
}

/** The asking machine's name, or the same fallback the sentence uses. */
function hubBridgeMachineName(row) {
  return String((row || {}).machineName || '') || 'another machine';
}

/**
 * The full answer one grant button spells out, e.g. "Allow this session to read files on this Mac
 * for 1 hour" / "Allow every session on Box-1 to run commands on this Mac until revoked". An unknown or
 * empty key is the narrowest grant (session + 1 hour), so a stale button can never widen a permission.
 */
function hubBridgeGrantTitle(row, key) {
  var r = row || {};
  var choice = HUB_BRIDGE_GRANT_CHOICES[key] || HUB_BRIDGE_GRANT_CHOICES['session-hour'];
  var who = choice.scope === 'machine' ? 'every session on ' + hubBridgeMachineName(r) : 'this session';
  var when = choice.always ? 'until revoked' : 'for 1 hour';
  return 'Allow ' + who + ' to ' + hubBridgeTierVerb(r.tier) + ' on this computer ' + when;
}

/**
 * The scope×duration groups a row may be answered with. Every row — read, exec and browser alike —
 * keeps all four answers, because the SERVER was made to
 * accept `callerSessionId:'*'` and `always:true` for an ORIGIN-LESS (`tier:'browser'`) mint, so the
 * client no longer hides the three it used to refuse. A door row (`kind:'browser'` + origin) never
 * reaches this builder — `machinePendingRowHtml` routes it to its own per-origin card first. Pure; a
 * caller renders exactly what this returns.
 */
function hubBridgeGrantGroupsFor(row) {
  return HUB_BRIDGE_GRANT_GROUPS;
}

/**
 * The two labelled segmented pairs: "For 1 hour" and "Always", each [This session | All
 * sessions]. 1 hour · This session is filled. Each pair is a role="group" labelled by the span beside
 * it, whose id is unique per pending row, so a page full of asks still names each pair once.
 *
 * An ORIGIN-LESS `tier:'browser'` row —
 * the generic gate's ask, NOT the per-origin door card — renders the same four answers, plus ONE dim
 * note saying what they do not cover. A door row never reaches here (it is routed to its own card), so
 * the note is the row's own honest line and never doubles up.
 */
function hubBridgeGrantChoicesHtml(row, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var id = String(r.id || '');
  var body = hubBridgeGrantGroupsFor(r).map(function (group) {
    var labelId = 'hbg-' + id + '-' + group.key;
    return '<span class="' + esc(classes.grantLabel) + '" id="' + esc(labelId) + '">' + esc(group.label) + '</span>'
      + '<div class="' + esc(classes.grantSeg) + '" role="group" aria-labelledby="' + esc(labelId) + '">'
      + group.choices.map(function (key) {
        var choice = HUB_BRIDGE_GRANT_CHOICES[key];
        var title = hubBridgeGrantTitle(r, key);
        return '<button type="button" class="' + esc(classes.grantBtn) + (choice.primary ? ' ' + esc(classes.grantPrimary) : '') + '"'
          + ' data-hub-bridge="allow" data-grant="' + esc(key) + '" data-pending-id="' + esc(id) + '"'
          + ' title="' + esc(title) + '" aria-label="' + esc(title) + '">' + esc(choice.label) + '</button>';
      }).join('')
      + '</div>';
  }).join('');
  // The note rides INSIDE the grants box, on its own grid row (the stylesheets' own rule), so the
  // four buttons keep their columns and the line reads under them on every surface.
  var note = (String(r.tier || '') === 'browser' && !hubBridgeIsBrowserAsk(r))
    ? '<span class="' + esc(classes.note) + '" data-grant-sites-note>' + esc(HUB_BRIDGE_BROWSER_SITES_NOTE) + '</span>'
    : '';
  // Security note: a read/exec grant is full host access — spell it out beside the answers, on
  // both surfaces this one builder feeds (the pending row and the tab banner). Empty for every other
  // tier, so a browser or unknown row is byte-for-byte what it always was.
  var hostNotice = hubBridgeFullHostNotice(r.tier);
  var scope = hostNotice
    ? '<span class="' + esc(classes.note) + '" data-full-host-access>' + esc(hostNotice) + '</span>'
    : '';
  return '<div class="' + esc(classes.grants) + '">' + body + note + scope + '</div>';
}

/** One open ask: the text line as before, the two grant groups, and Deny set apart. */
function machinePendingRowHtml(row, opts) {
  // A browser
  // ask is answered per ORIGIN, not by the four scope×duration answers, so it renders its own card.
  if (hubBridgeIsBrowserAsk(row)) return machineBrowserPendingRowHtml(row, opts);
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var id = String(r.id || '');
  var text = String(r.tier || '') + ' · ' + String(r.op || '') + (r.summary ? ' · ' + String(r.summary) : '');
  return '<div class="' + esc(classes.rowPending) + '" data-pending-id="' + esc(id) + '">'
    + '<span class="' + esc(classes.text) + '">' + esc(text) + '</span>'
    + hubBridgeGrantChoicesHtml(r, opts)
    + '<button type="button" class="' + esc(classes.deny) + '" data-hub-bridge="deny"'
    + ' data-pending-id="' + esc(id) + '">' + esc(HUB_BRIDGE_DENY_LABEL) + '</button>'
    + '</div>';
}

// ── The browser grant card, the "Add browser access" action and the Chrome row ─────────────
//
// A browser ask is what a refused `ctm-chrome` call leaves behind (lib/hub-bridge-access.js
// requestBrowserPending): "this session wanted to act on <origin>". It is answered on its own terms —
// a list of exact origins (pre-filled from the refusal, editable), a mode (observe / act), an explicit
// developer toggle that is OFF by default and carries its own warning, optional owner-shared tabs, and
// a TTL — never by the four scope×duration buttons the read/exec asks use, because a browser grant has
// no machine scope and its authority is per ORIGIN.

//
// The card markup:
// the card leads with ONE sentence — `<b>session</b> wants to <b>verb host</b>` — one
// identity line, one primary `Allow <host>`, a 2-way duration segment and Deny. Everything else (extra
// origins, the mode override, developer mode, its warning, shared tabs) lives behind one "More options"
// disclosure; the warning is `hidden` until the developer box is ticked.
var HUB_BRIDGE_BROWSER_APPROVE_LABEL = 'Allow browser access';
var HUB_BRIDGE_BROWSER_ADD_LABEL = 'Give a session browser access…';
var HUB_BRIDGE_BROWSER_MORE_LABEL = 'More options';
var HUB_BRIDGE_BROWSER_CANCEL_LABEL = 'Cancel';
var HUB_BRIDGE_BROWSER_ORIGIN_ADD_LABEL = '+ Add origin';
var HUB_BRIDGE_BROWSER_DEVELOPER_LABEL = 'Developer mode';
var HUB_BRIDGE_BROWSER_DEVELOPER_WARNING = 'Developer mode lets the agent run scripts inside the page. Leave it off unless you trust this site that far.';
var HUB_BRIDGE_BROWSER_MODE_CHOICES = Object.freeze([
  { value: 'observe', label: 'Read only' },
  { value: 'act', label: 'Read, click and type' },
]);
// Exactly two durations, `1 hour` SELECTED (= the server's DEFAULT 3600) and `8 hours`
// (= the server's maximum). The 30-minute and 2-hour options are gone; the server still clamps.
var HUB_BRIDGE_BROWSER_TTL_CHOICES = Object.freeze([
  { value: 3600, label: '1 hour' },
  { value: 28800, label: '8 hours' },
]);
var HUB_BRIDGE_BROWSER_TTL_DEFAULT_SEC = 3600;
var HUB_BRIDGE_BROWSER_MODE_DEFAULT = 'act';
// The verb mirrors lib/hub-bridge-browser-access.js `browserAskSentence` exactly (a page-opening
// tool says "open"; otherwise the refused tool's tier word). The default is the act word.
var HUB_BRIDGE_BROWSER_VERBS = Object.freeze({ observe: 'read', act: 'click and type on', developer: 'run scripts on' });
var HUB_BRIDGE_BROWSER_OPEN_TOOLS = Object.freeze(['new_page', 'navigate_page']);
// The manual card's Session control is fed by this route, never typed into.
var HUB_BRIDGE_BROWSER_SESSIONS_PATH = '/api/hub-bridge/machine-sessions';
var HUB_BRIDGE_BROWSER_SESSIONS_LOADING = 'Loading sessions…';
var HUB_BRIDGE_BROWSER_SESSIONS_NONE = 'No live sessions on this machine';
var HUB_BRIDGE_BROWSER_SESSIONS_PICK = 'Choose a session…';
var HUB_BRIDGE_BROWSER_ORIGIN_ERROR = 'Enter one site, like https://example.com — no path or query';
var HUB_BRIDGE_BROWSER_ORIGIN_MISSING = 'Enter the site this session may use';
var HUB_BRIDGE_BROWSER_SESSION_ERROR = 'Pick the session this browser access is for';
var HUB_BRIDGE_BROWSER_GRANT_FALLBACK = "That browser access wasn't saved — try again";
// The hooks the ONE delegated binder below matches on.
var HUB_BRIDGE_BROWSER_APPROVE_HOOK = '[data-hub-bridge="browser-allow"]';
var HUB_BRIDGE_BROWSER_ORIGIN_ADD_HOOK = '[data-hub-bridge="browser-origin-add"]';
var HUB_BRIDGE_CHROME_ROW_HOOK = '[data-chrome-row]';

/** Is this pending row a browser ask? (The browser-ask row shape.) */
function hubBridgeIsBrowserAsk(row) {
  var r = row || {};
  return String(r.kind || '') === 'browser' || (String(r.tier || '') === 'browser' && !!String(r.origin || ''));
}

/** The origins a browser ask names: its own list where the store kept one, else the single refusal origin. */
function hubBridgeBrowserOrigins(row) {
  var r = row || {};
  var list = Array.isArray(r.origins) && r.origins.length ? r.origins : (r.origin ? [r.origin] : []);
  var out = [];
  for (var i = 0; i < list.length; i += 1) {
    var value = String(list[i] || '').trim();
    if (value && out.indexOf(value) === -1) out.push(value);
  }
  return out;
}

/** The verb for a refused tool — `open` for a page-opening tool, else the tool tier's own word. */
function hubBridgeBrowserVerb(op, toolTier) {
  var tool = String(op == null ? '' : op);
  if (HUB_BRIDGE_BROWSER_OPEN_TOOLS.indexOf(tool) !== -1) return 'open';
  var tier = String(toolTier == null ? '' : toolTier);
  return HUB_BRIDGE_BROWSER_VERBS[tier] || HUB_BRIDGE_BROWSER_VERBS.act;
}

/** `host` from the ask's origin — `new URL(origin).host`, or the raw value when it will not parse. */
function hubBridgeBrowserHost(origin) {
  var raw = String(origin == null ? '' : origin).trim();
  if (!raw) return '';
  try {
    var parsed = new URL(raw);
    return parsed.host || raw;
  } catch (error) {
    // HANDLE: an origin the store kept verbatim is shown verbatim — the card never loses the site.
    return raw;
  }
}

/** The ask's session name — its title, else `session <short id>`, never an empty string. */
function hubBridgeBrowserSessionLabel(row) {
  var r = row || {};
  var title = String(r.sessionTitle == null ? '' : r.sessionTitle).trim();
  if (title) return title;
  var id = String(r.callerSessionId || r.leadSessionId || '');
  return id ? 'session ' + machineShortId(id) : 'this session';
}

/** The ONE primary button's label — `Allow <host>`, or the generic label when no origin is named. */
function hubBridgeBrowserAllowLabel(row) {
  var host = hubBridgeBrowserHost(hubBridgeBrowserOrigins(row)[0] || '');
  return host ? 'Allow ' + host : HUB_BRIDGE_BROWSER_APPROVE_LABEL;
}

/** The mode defaults to the ASKED tool's tier — observe → observe, anything else → act. */
function hubBridgeBrowserModeFor(toolTier) {
  return String(toolTier == null ? '' : toolTier) === 'observe' ? 'observe' : HUB_BRIDGE_BROWSER_MODE_DEFAULT;
}

/** The identity line — agent · machine · "worker of <lead>" (only with a lead) · the short id. */
function hubBridgeBrowserWhoHtml(row, esc) {
  var r = row || {};
  var parts = [];
  var agent = String(r.agent == null ? '' : r.agent).trim();
  if (agent) parts.push(esc(agent));
  var machine = String(r.machineName == null ? '' : r.machineName).trim();
  if (machine) parts.push(esc(machine));
  if (String(r.leadSessionId || '').trim()) {
    var lead = String(r.leadTitle == null ? '' : r.leadTitle).trim() || ('session ' + machineShortId(r.leadSessionId));
    parts.push('worker of <b>' + esc(lead) + '</b>');
  }
  parts.push('<code>' + esc(machineShortId(r.callerSessionId || r.leadSessionId)) + '</code>');
  return '<p class="hbb-browser-who">' + parts.join(' · ') + '</p>';
}

/**
 * The client-side mirror of the server's `normalizeOrigin` (lib/hub-bridge-browser-access.js):
 * an exact `http(s)://host[:port]` ORIGIN — no path, no query, no hash, no `null` origin. Returns the
 * sentence to show, or `''` when the value is acceptable. The server stays the authority.
 */
function hubBridgeBrowserOriginError(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return HUB_BRIDGE_BROWSER_ORIGIN_ERROR;
  var parsed = null;
  try {
    parsed = new URL(raw);
  } catch (error) {
    // HANDLE: not a URL at all — the same refusal the server gives a non-origin string.
    parsed = null;
  }
  if (!parsed) return HUB_BRIDGE_BROWSER_ORIGIN_ERROR;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return HUB_BRIDGE_BROWSER_ORIGIN_ERROR;
  if (parsed.origin === 'null' || parsed.hostname === '') return HUB_BRIDGE_BROWSER_ORIGIN_ERROR;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return HUB_BRIDGE_BROWSER_ORIGIN_ERROR;
  return '';
}

/** The first bad origin in a card's list, or `''` when every one of them is a real origin. */
function hubBridgeBrowserOriginsError(origins) {
  var list = Array.isArray(origins) ? origins : [];
  if (!list.length) return HUB_BRIDGE_BROWSER_ORIGIN_MISSING;
  for (var i = 0; i < list.length; i += 1) {
    var bad = hubBridgeBrowserOriginError(list[i]);
    if (bad) return bad;
  }
  return '';
}

/** ONE editable origin input. `value` is escaped; the input is the only place the owner types an origin. */
function hubBridgeBrowserOriginInputHtml(value, opts) {
  var esc = machineAccessEsc(opts);
  return '<input type="text" class="hbb-origin-input" data-browser-origin value="' + esc(String(value || '')) + '"'
    + ' placeholder="https://example.com" spellcheck="false" autocomplete="off" aria-label="Origin">';
}

/** The owner-shared tab picker: rendered ONLY when the ask carries a page list (otherwise omitted). */
function hubBridgeBrowserTabsHtml(row, opts) {
  var esc = machineAccessEsc(opts);
  var pages = (row && Array.isArray(row.pages)) ? row.pages : [];
  if (!pages.length) return '';
  return '<fieldset class="' + esc('hbb-tabs') + '"><legend>Shared tabs</legend>'
    + pages.map(function (page) {
      var id = Number(page && page.pageId);
      if (!Number.isInteger(id)) return '';
      var label = String((page && (page.title || page.url)) || ('tab ' + id));
      return '<label><input type="checkbox" data-browser-tab value="' + esc(String(id)) + '">' + esc(label) + '</label>';
    }).join('')
    + '</fieldset>';
}

/** The Mode control's own options, with `mode` selected (never "Observe and act" by accident). */
function hubBridgeBrowserModeOptionsHtml(mode, opts) {
  var esc = machineAccessEsc(opts);
  var want = String(mode) === 'observe' ? 'observe' : HUB_BRIDGE_BROWSER_MODE_DEFAULT;
  return HUB_BRIDGE_BROWSER_MODE_CHOICES.map(function (choice) {
    return '<option value="' + esc(choice.value) + '"' + (choice.value === want ? ' selected' : '') + '>'
      + esc(choice.label) + '</option>';
  }).join('');
}

/**
 * The ONE duration segment — a 2-way radiogroup whose buttons ARE the value carriers
 * (`data-browser-ttl` + `value`), with `1 hour` checked by default. `machineBrowserCardValues` reads
 * the checked one, so the submitted `ttlSec` is exactly what the owner sees selected.
 */
function hubBridgeBrowserTtlSegHtml(opts) {
  var esc = machineAccessEsc(opts);
  return '<span class="' + esc('hbb-seg') + '" role="radiogroup" aria-label="For how long">'
    + HUB_BRIDGE_BROWSER_TTL_CHOICES.map(function (choice) {
      var on = choice.value === HUB_BRIDGE_BROWSER_TTL_DEFAULT_SEC;
      return '<button type="button" role="radio" class="' + esc('hbb-btn') + '" aria-checked="' + (on ? 'true' : 'false') + '"'
        + ' data-browser-ttl="' + esc(String(choice.value)) + '" value="' + esc(String(choice.value)) + '">'
        + esc(choice.label) + '</button>';
    }).join('')
    + '</span>';
}

/**
 * Everything the one-tap card does not need — extra origins, the mode override, developer
 * mode and its warning, and any shared tabs — behind ONE disclosure. The warning renders `hidden`; the
 * binder's `change` listener on `[data-browser-developer]` is what uncovers it.
 */
function hubBridgeBrowserMoreHtml(row, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var origins = hubBridgeBrowserOrigins(r);
  return '<details class="' + esc('hbb-browser-more') + '"><summary>' + esc(HUB_BRIDGE_BROWSER_MORE_LABEL) + '</summary>'
    + '<div class="hbb-browser-fields">'
    + '<div class="hbb-browser-origins">'
    + (origins.length ? origins.map(function (origin) { return hubBridgeBrowserOriginInputHtml(origin, opts); }).join('')
      : hubBridgeBrowserOriginInputHtml('', opts))
    + '<button type="button" class="' + esc(classes.grantBtn) + '" data-hub-bridge="browser-origin-add">'
    + esc(HUB_BRIDGE_BROWSER_ORIGIN_ADD_LABEL) + '</button>'
    + '</div>'
    + '<label class="' + esc(classes.grantLabel) + '">Mode'
    + '<select data-browser-mode>' + hubBridgeBrowserModeOptionsHtml(hubBridgeBrowserModeFor(r.toolTier), opts) + '</select></label>'
    + '<label class="' + esc(classes.grantLabel) + ' hbb-browser-dev"><input type="checkbox" data-browser-developer> '
    + esc(HUB_BRIDGE_BROWSER_DEVELOPER_LABEL) + '</label>'
    + '</div>'
    + '<p class="' + esc(classes.note) + ' hbb-browser-warning" data-browser-developer-warning hidden>'
    + esc(HUB_BRIDGE_BROWSER_DEVELOPER_WARNING) + '</p>'
    + hubBridgeBrowserTabsHtml(r, opts)
    + '</details>';
}

/** The card's own inline error line: hidden until the binder has something to say. */
function hubBridgeBrowserErrorHtml(opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  return '<p class="' + esc(classes.note) + ' hbb-browser-error" data-browser-error hidden></p>';
}

/** The row of answers — the ONE primary `Allow <host>`, the duration segment, and Deny. */
function hubBridgeBrowserActionsHtml(row, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var id = String((row || {}).id || '');
  return '<div class="hbb-browser-actions">'
    + '<button type="button" class="' + esc(classes.grantBtn) + ' ' + esc(classes.grantPrimary) + '"'
    + ' data-hub-bridge="browser-allow" data-pending-id="' + esc(id) + '">' + esc(hubBridgeBrowserAllowLabel(row)) + '</button>'
    + hubBridgeBrowserTtlSegHtml(opts)
    + '<button type="button" class="' + esc(classes.deny) + '" data-hub-bridge="deny"'
    + ' data-pending-id="' + esc(id) + '">' + esc(HUB_BRIDGE_DENY_LABEL) + '</button>'
    + '</div>';
}

/**
 * The browser grant card for ONE open ask. The card is a VERTICAL block (not the read/exec
 * ask's one flex row): the lead sentence, the identity line, the answers, then More options.
 */
function machineBrowserPendingRowHtml(row, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var id = String(r.id || '');
  var host = hubBridgeBrowserHost(hubBridgeBrowserOrigins(r)[0] || '');
  var verb = hubBridgeBrowserVerb(r.op, r.toolTier);
  return '<div class="' + esc(classes.rowPending) + ' hbb-browser-card" data-browser-ask="1"'
    + ' data-pending-id="' + esc(id) + '"'
    + ' data-machine-id="' + esc(String(r.machineId || '')) + '"'
    + ' data-session-id="' + esc(String(r.callerSessionId || '')) + '"'
    + ' data-lead-session-id="' + esc(String(r.leadSessionId || '')) + '"'
    + ' data-tool-tier="' + esc(String(r.toolTier || '')) + '">'
    + '<p class="hbb-browser-ask"><b>' + esc(hubBridgeBrowserSessionLabel(r)) + '</b> wants to <b>'
    + esc(verb + (host ? ' ' + host : '')) + '</b></p>'
    + hubBridgeBrowserWhoHtml(r, esc)
    + hubBridgeBrowserActionsHtml(r, opts)
    + hubBridgeBrowserErrorHtml(opts)
    + hubBridgeBrowserMoreHtml(r, opts)
    + '</div>';
}

/**
 * The Machines page's Chrome row for the machine that owns the owner's Chrome. THREE sentences,
 * exactly, and nothing else — read-only, no timer of its own (the page's own refresh
 * cadence owns the read).
 */
function machineChromeRowHtml(chrome, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var payload = chrome || {};
  if (payload.chromeHost !== true) return '';
  var status = payload.status && typeof payload.status === 'object' ? payload.status : null;
  var port = status ? Number(status.port) : NaN;
  var text;
  var tone = 'off';
  if (!status || status.userEnabled !== true) {
    text = 'Remote debugging off — open chrome://inspect/#remote-debugging and turn it on';
  } else if (status.listening === true && Number.isInteger(port) && port > 0) {
    text = 'Remote debugging on — port ' + port;
    tone = 'on';
  } else {
    text = 'Chrome not running';
  }
  return '<div class="' + esc(classes.note) + '" data-chrome-row="1" data-chrome-state="' + esc(tone) + '">'
    + '<span data-chrome-text>' + esc(text) + '</span></div>';
}

/** The row for a payload this page has not read yet. Keeps the container's height honest. */
function machineChromeRowPendingHtml(opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  return '<div class="' + esc(classes.note) + '" data-chrome-row="1" data-chrome-state="pending">'
    + '<span data-chrome-text>Checking Chrome…</span></div>';
}

/**
 * The ONE card-wide reader: every value the browser grant body is built from, taken from the card's
 * own controls at click time (the owner's edits are the grant).
 *
 * @returns {{origins:string[], mode:string, developer:boolean, ttlSec:number, sharedPageIds:number[]}}
 */
function machineBrowserCardValues(card) {
  var out = { origins: [], mode: HUB_BRIDGE_BROWSER_MODE_DEFAULT, developer: false, ttlSec: HUB_BRIDGE_BROWSER_TTL_DEFAULT_SEC, sharedPageIds: [] };
  if (!card || typeof card.querySelectorAll !== 'function') return out;
  var inputs = card.querySelectorAll('[data-browser-origin]');
  for (var i = 0; i < inputs.length; i += 1) {
    var value = String((inputs[i] && inputs[i].value) || '').trim();
    if (value && out.origins.indexOf(value) === -1) out.origins.push(value);
  }
  var mode = card.querySelector('[data-browser-mode]');
  if (mode && String(mode.value) === 'observe') out.mode = 'observe';
  var developer = card.querySelector('[data-browser-developer]');
  out.developer = !!(developer && developer.checked);
  // The duration comes from the SEGMENT the owner has checked — never from a stale default.
  var segs = card.querySelectorAll('[data-browser-ttl]');
  for (var s = 0; s < segs.length; s += 1) {
    var seg = segs[s];
    var checked = seg && typeof seg.getAttribute === 'function' ? String(seg.getAttribute('aria-checked') || '') : '';
    if (checked !== 'true') continue;
    var seconds = Number(typeof seg.getAttribute === 'function' ? seg.getAttribute('data-browser-ttl') : seg.value);
    if (HUB_BRIDGE_BROWSER_TTL_CHOICES.some(function (choice) { return choice.value === seconds; })) out.ttlSec = seconds;
  }
  var tabs = card.querySelectorAll('[data-browser-tab]');
  for (var t = 0; t < tabs.length; t += 1) {
    if (tabs[t] && tabs[t].checked) out.sharedPageIds.push(Number(tabs[t].value));
  }
  return out;
}

/** The browser grant's body for a set of card values. Never carries a machine scope. */
function hubBridgeBrowserGrantBody(machineId, sessionId, values, leadSessionId) {
  var v = values || {};
  var body = {
    machineId: String(machineId || ''),
    callerSessionId: String(sessionId || ''),
    tier: 'browser',
    origins: Array.isArray(v.origins) ? v.origins : [],
    mode: v.mode === 'observe' ? 'observe' : 'act',
    developer: v.developer === true,
    ttlSec: Number(v.ttlSec) > 0 ? Number(v.ttlSec) : HUB_BRIDGE_BROWSER_TTL_DEFAULT_SEC,
  };
  if (Array.isArray(v.sharedPageIds) && v.sharedPageIds.length) body.sharedPageIds = v.sharedPageIds;
  // The derivation link — the session the ask came from, so revoking the lead revokes this too.
  if (leadSessionId) body.leadSessionId = String(leadSessionId);
  return body;
}

/** The Session `<select>`'s own options — a title, its short id in parentheses, or the empty state. */
function hubBridgeBrowserSessionOptionsHtml(sessions, esc) {
  var list = (Array.isArray(sessions) ? sessions : []).filter(function (session) { return !!(session && String(session.id || '')); });
  if (!list.length) {
    return '<option value="" disabled selected>' + esc(HUB_BRIDGE_BROWSER_SESSIONS_NONE) + '</option>';
  }
  return '<option value="">' + esc(HUB_BRIDGE_BROWSER_SESSIONS_PICK) + '</option>'
    + list.map(function (session) {
      var id = String(session.id);
      var short = machineShortId(id);
      var title = String(session.title == null ? '' : session.title).trim();
      return '<option value="' + esc(id) + '">' + esc(title ? title + ' (' + short + ')' : short) + '</option>';
    }).join('');
}

/** The `{sessions:[…]}` payload of either surface's request adapter (`{ok,data}` desktop, body phone). */
function hubBridgeBrowserSessionsOf(result) {
  var payload = result && result.data !== undefined ? result.data : result;
  if (!payload || typeof payload !== 'object') return [];
  return Array.isArray(payload.sessions) ? payload.sessions : [];
}

/** Fill one blank card's Session `<select>` from `GET /api/hub-bridge/machine-sessions`. */
function machineBrowserFillSessions(host, machineId, request, esc) {
  if (!host || typeof host.querySelector !== 'function' || typeof request !== 'function') return;
  var select = host.querySelector('[data-browser-session]');
  if (!select) return;
  Promise.resolve(request(HUB_BRIDGE_BROWSER_SESSIONS_PATH + '?machineId=' + encodeURIComponent(String(machineId || ''))))
    .then(function (result) {
      select.innerHTML = hubBridgeBrowserSessionOptionsHtml(hubBridgeBrowserSessionsOf(result), esc);
    })
    .catch(function () {
      // HANDLE: an unreadable list is shown as the empty state, never as a half-filled picker.
      select.innerHTML = hubBridgeBrowserSessionOptionsHtml([], esc);
    });
}

/** The server's own refusal for a grant POST, in the caller's words (`{error:{code,message}}`). */
function hubBridgeBrowserGrantError(result) {
  var payload = result && result.data !== undefined ? result.data : result;
  var error = payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object' ? payload.error : null;
  var code = String((error && error.code) || (payload && payload.code) || '').trim();
  var message = String((error && error.message) || (payload && payload.message) || '').trim();
  return { code: code, message: message || hubBridgeErrorText(code) || HUB_BRIDGE_BROWSER_GRANT_FALLBACK };
}

/** The card's own error line, or null when this card carries none. */
function hubBridgeBrowserErrorNode(card) {
  if (!card || typeof card.querySelector !== 'function') return null;
  return card.querySelector('[data-browser-error]');
}

function hubBridgeBrowserShowError(node, message) {
  if (!node) return;
  node.textContent = String(message || '');
  node.hidden = false;
}

/**
 * The ONE delegated binder for the browser card's own actions, called by machineAuditBind beside its
 * audit listeners (so no surface needs a new call site). `ctx.request(path, init)` is the surface's
 * own authenticated request; `ctx.onCleared()` is its own repaint; `ctx.onError(error)` its report path.
 *
 * Three behaviours live here: the duration segment's own selection, the
 * developer warning bound to its checkbox (`change`), and the manual card's Session `<select>` +
 * client-side origin validation (the server is still the authority).
 */
function machineBrowserBind(doc, ctx) {
  if (!doc || typeof doc.addEventListener !== 'function') return false;
  if (doc.__ctmBrowserAskBound) return false;
  doc.__ctmBrowserAskBound = true;
  var request = (ctx && typeof ctx.request === 'function') ? ctx.request : null;
  var repaint = (ctx && typeof ctx.onCleared === 'function') ? ctx.onCleared : null;
  var onError = (ctx && typeof ctx.onError === 'function') ? ctx.onError : null;
  var esc = machineEscape;
  doc.addEventListener('click', function (event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== 'function') return;
    var seg = target.closest('[data-browser-ttl]');
    if (seg) {
      // The segment is the value — exactly one radio is checked, and it is the one clicked.
      var group = typeof seg.closest === 'function' ? (seg.closest('.hbb-seg') || seg.closest('.hbb-browser-card')) : null;
      var peers = group && typeof group.querySelectorAll === 'function' ? group.querySelectorAll('[data-browser-ttl]') : [];
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      for (var p = 0; p < peers.length; p += 1) {
        if (peers[p] && typeof peers[p].setAttribute === 'function') {
          peers[p].setAttribute('aria-checked', peers[p] === seg ? 'true' : 'false');
        }
      }
      return;
    }
    var add = target.closest(HUB_BRIDGE_BROWSER_ORIGIN_ADD_HOOK);
    if (add) {
      var card = (typeof add.closest === 'function') ? add.closest('[data-browser-ask], [data-browser-new]') : null;
      var host = card && typeof card.querySelector === 'function' ? card.querySelector('.hbb-browser-origins') : null;
      if (!host || typeof doc.createElement !== 'function') return;
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      var input = doc.createElement('input');
      input.type = 'text';
      input.className = 'hbb-origin-input';
      input.setAttribute('data-browser-origin', '');
      input.setAttribute('placeholder', 'https://example.com');
      input.setAttribute('aria-label', 'Origin');
      if (typeof host.insertBefore === 'function') host.insertBefore(input, add);
      return;
    }
    // "Give a session browser access…" opens the blank card in the host BESIDE the button (a sibling
    // inside `.hbb-browser-add`, not an ancestor of the button — `closest()` can never find it).
    var open = target.closest('[data-hub-bridge="browser-add"]');
    if (open) {
      var wrapper = typeof open.closest === 'function' ? open.closest('.hbb-browser-add') : null;
      var openHost = (wrapper && typeof wrapper.querySelector === 'function') ? wrapper.querySelector('[data-browser-host]') : null;
      if (openHost) {
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        openHost.innerHTML = machineBrowserNewCardHtml(open.getAttribute('data-machine-id'), ctx);
        openHost.hidden = false;
        machineBrowserFillSessions(openHost, open.getAttribute('data-machine-id'), request, esc);
      }
      return;
    }
    var close = target.closest('[data-hub-bridge="browser-cancel"]');
    if (close) {
      var blank = typeof close.closest === 'function' ? close.closest('[data-browser-new]') : null;
      var closeHost = blank ? blank.parentNode : null;
      if (closeHost && closeHost.hasAttribute && closeHost.hasAttribute('data-browser-host')) {
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        closeHost.innerHTML = '';
        closeHost.hidden = true;
      }
      return;
    }
    var node = target.closest(HUB_BRIDGE_BROWSER_APPROVE_HOOK);
    if (!node || !request) return;
    var cardNode = (typeof node.closest === 'function') ? node.closest('[data-browser-ask], [data-browser-new]') : null;
    if (!cardNode) return;
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    var machineId = String(cardNode.getAttribute('data-machine-id') || '');
    var sessionField = (typeof cardNode.querySelector === 'function') ? cardNode.querySelector('[data-browser-session]') : null;
    var row = {
      machineId: machineId,
      callerSessionId: String(cardNode.getAttribute('data-session-id') || '') || String((sessionField && sessionField.value) || '').trim(),
      leadSessionId: String(cardNode.getAttribute('data-lead-session-id') || ''),
    };
    var values = machineBrowserCardValues(cardNode);
    var errorNode = hubBridgeBrowserErrorNode(cardNode);
    // The client mirrors the server's origin rules and BLOCKS Allow while an origin is bad —
    // the owner learns here, not from a round trip that stores nothing.
    var badOrigin = hubBridgeBrowserOriginsError(values.origins);
    if (badOrigin) { hubBridgeBrowserShowError(errorNode, badOrigin); return; }
    // A browser grant is never machine-scoped, and a worker's ask is granted at its lead when the
    // card names one.
    var sessionId = row.leadSessionId || row.callerSessionId;
    if (!sessionId) { hubBridgeBrowserShowError(errorNode, HUB_BRIDGE_BROWSER_SESSION_ERROR); return; }
    if (errorNode) { errorNode.textContent = ''; errorNode.hidden = true; }
    var body = hubBridgeBrowserGrantBody(machineId, sessionId, values, row.leadSessionId ? row.leadSessionId : undefined);
    Promise.resolve(request('/api/hub-bridge/grants', { method: 'POST', body: body }))
      .then(function (result) {
        // A refusal is the server's own words, inline on the card, and stores nothing.
        var refusal = (result && result.ok === false) ? hubBridgeBrowserGrantError(result) : null;
        if (refusal) {
          hubBridgeBrowserShowError(errorNode, refusal.message);
          if (onError) onError(Object.assign(new Error(refusal.message), { code: refusal.code, status: result.status }));
          return;
        }
        if (repaint) repaint();
      })
      .catch(function (error) {
        // HANDLE: the surface's own report path (toast/console); the card is left standing, its own
        // error line showing the refusal when the adapter carried one.
        hubBridgeBrowserShowError(errorNode, hubBridgeBrowserGrantError(error).message);
        if (onError) onError(error);
      });
  }, true);
  // The developer warning is `hidden` until its own checkbox is ticked — and hides again when it
  // is unticked. One `change` listener per document, on the capture phase like the click listener.
  doc.addEventListener('change', function (event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== 'function') return;
    var box = target.closest('[data-browser-developer]');
    if (!box) return;
    var card = typeof box.closest === 'function' ? box.closest('[data-browser-ask], [data-browser-new]') : null;
    var warning = card && typeof card.querySelector === 'function' ? card.querySelector('[data-browser-developer-warning]') : null;
    if (warning) warning.hidden = box.checked !== true;
  }, true);
  return true;
}

/**
 * The Access block's own browser-access action. It is a TEXT-STYLE link, not a
 * full-width button (the old bar read as a divider), and it renders the host its click fills so
 * the card is built by the SAME builder a pending ask uses.
 */
function machineBrowserAddHtml(machineId, opts) {
  var esc = machineAccessEsc(opts);
  var id = String(machineId || '');
  if (!id) return '';
  return '<div class="' + esc('hbb-browser-add') + '">'
    + '<button type="button" class="' + esc('hbb-browser-link') + '" data-hub-bridge="browser-add"'
    + ' data-machine-id="' + esc(id) + '">' + esc(HUB_BRIDGE_BROWSER_ADD_LABEL) + '</button>'
    + '<div class="hbb-browser-host" data-browser-host hidden></div></div>';
}

/**
 * The blank card the "Give a session browser access…" click fills. The Session control is a
 * `<select>` fed by `GET /api/hub-bridge/machine-sessions` (never a typed id — there is no
 * `input[type=text][data-browser-session]` anywhere), and the origin field is validated client-side
 * with the server's own rules before Allow is allowed to post.
 */
function machineBrowserNewCardHtml(machineId, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var id = String(machineId || '');
  return '<div class="' + esc(classes.rowPending) + ' hbb-browser-card" data-browser-new="1" data-machine-id="' + esc(id) + '">'
    + '<p class="hbb-browser-ask"><b>Give a session browser access</b></p>'
    + '<p class="hbb-browser-who">One site, for one session, until the time runs out</p>'
    + '<div class="hbb-browser-fields">'
    + '<label class="' + esc(classes.grantLabel) + '">Session'
    + '<select data-browser-session aria-label="Session">'
    + '<option value="">' + esc(HUB_BRIDGE_BROWSER_SESSIONS_LOADING) + '</option></select></label>'
    + '<div class="hbb-browser-origins">'
    + hubBridgeBrowserOriginInputHtml('', opts)
    + '<button type="button" class="' + esc(classes.grantBtn) + '" data-hub-bridge="browser-origin-add">'
    + esc(HUB_BRIDGE_BROWSER_ORIGIN_ADD_LABEL) + '</button>'
    + '</div>'
    + '<label class="' + esc(classes.grantLabel) + '">Mode'
    + '<select data-browser-mode>' + hubBridgeBrowserModeOptionsHtml(HUB_BRIDGE_BROWSER_MODE_DEFAULT, opts) + '</select></label>'
    + '<label class="' + esc(classes.grantLabel) + ' hbb-browser-dev"><input type="checkbox" data-browser-developer> '
    + esc(HUB_BRIDGE_BROWSER_DEVELOPER_LABEL) + '</label>'
    + '</div>'
    + '<p class="' + esc(classes.note) + ' hbb-browser-warning" data-browser-developer-warning hidden>'
    + esc(HUB_BRIDGE_BROWSER_DEVELOPER_WARNING) + '</p>'
    + hubBridgeBrowserErrorHtml(opts)
    + '<div class="hbb-browser-actions">'
    + '<button type="button" class="' + esc(classes.grantBtn) + ' ' + esc(classes.grantPrimary) + '"'
    + ' data-hub-bridge="browser-allow" data-machine-id="' + esc(id) + '">' + esc(HUB_BRIDGE_BROWSER_APPROVE_LABEL) + '</button>'
    + hubBridgeBrowserTtlSegHtml(opts)
    + '<button type="button" class="' + esc(classes.grantBtn) + '" data-hub-bridge="browser-cancel">'
    + esc(HUB_BRIDGE_BROWSER_CANCEL_LABEL) + '</button>'
    + '</div>'
    + '</div>';
}

// ── The Chrome row's own read (the ONE impure piece of this file) ───────────────────
// It is a read of the page's own route with the page's own authenticated request, coalesced to ONE
// in-flight call, and it is driven by the page's render cadence (machine-hub-controls' paint hook) —
// no timer, no interval, nothing faster than the refresh the page already runs.
var MACHINE_CHROME_STATUS_PATH = '/api/hub-bridge/chrome-status';
var _machineChromeStatus = null;
var _machineChromeStatusInFlight = null;

/** The last payload painted, or null before the first answer. */
function machineChromeStatusCached() { return _machineChromeStatus; }

/** One coalesced read. Resolves to the payload (or null on refusal/fault); never rejects. */
function machineChromeStatusLoad(request) {
  if (!request) return Promise.resolve(_machineChromeStatus);
  if (_machineChromeStatusInFlight) return _machineChromeStatusInFlight;
  _machineChromeStatusInFlight = Promise.resolve(request(MACHINE_CHROME_STATUS_PATH))
    .then(function (result) {
      // The page's own adapter answers `{ ok, data }`; anything else is not a payload this row reads.
      _machineChromeStatus = (result && result.ok !== false && result.data) ? result.data : null;
      return _machineChromeStatus;
    }, function () {
      // HANDLE: a transport fault leaves the last honest paint in place and the next render retries.
      return _machineChromeStatus;
    })
    .then(function (value) { _machineChromeStatusInFlight = null; return value; });
  return _machineChromeStatusInFlight;
}

/** Fill every `[data-chrome-row]` host under `container` from one payload. */
function machineChromeRowPaint(container, chrome, opts) {
  if (!container || typeof container.querySelectorAll !== 'function') return 0;
  var hosts = container.querySelectorAll('[data-chrome-row-host]');
  var html = chrome ? machineChromeRowHtml(chrome, opts) : machineChromeRowPendingHtml(opts);
  for (var i = 0; i < hosts.length; i += 1) hosts[i].innerHTML = html;
  return hosts.length;
}

/**
 * The page-side hook (called once per render from machine-hub-controls): paint what we know NOW, then
 * refresh. `adapter.request` is the surface's own authenticated request.
 */
function machineChromeDoorPaint(container, adapter) {
  var ctx = adapter || {};
  var request = typeof ctx.request === 'function' ? ctx.request : null;
  machineChromeRowPaint(container, _machineChromeStatus, ctx);
  machineChromeStatusLoad(request).then(function (value) { machineChromeRowPaint(container, value, ctx); });
  return true;
}

/** Tests only: forget the last payload and any in-flight read. */
function machineChromeDoorReset() {
  _machineChromeStatus = null;
  _machineChromeStatusInFlight = null;
}

/** One audit line: op, [label], session short id, ok/code, age[, × N]. A failure carries the danger class. */
function machineAuditRowHtml(row, now, opts, count) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var age = machineSpanText((Number(now || 0) - (Number(r.at) || 0)) / 1000);
  var verdict = r.ok === true ? 'ok' : ('fail' + (r.code ? ' ' + String(r.code) : ''));
  // The redacted label (a program name, never the command). Absent on old rows and on ops with
  // nothing safe to derive, so the segment is simply left out.
  var label = String(r.label || '');
  // A run of identical rows is ONE line — the repeat count closes the text ("… 1s ago × 5").
  var repeat = Math.round(Number(count) || 1) > 1 ? ' × ' + Math.round(Number(count) || 1) : '';
  var text = String(r.op || '') + (label ? ' · ' + label : '') + ' · ' + machineShortId(r.callerSessionId)
    + ' · ' + verdict + ' · ' + age + ' ago' + repeat;
  var cls = classes.rowAudit + (r.ok === true ? '' : ' ' + classes.rowAuditFailed);
  return '<div class="' + esc(cls) + '" data-audit-ok="' + (r.ok === true ? 'true' : 'false') + '">'
    + '<span class="' + esc(classes.text) + '">' + esc(text) + '</span>'
    + '</div>';
}

/**
 * Collapse CONSECUTIVE rows that say the same thing — equal `op`, `callerSessionId` and verdict
 * (`ok`, or `fail <code>`) — into one group. The list is newest-first, so a group's FIRST row is its
 * newest, and that is the row the line renders (its age, its label). The verdict is compared as the
 * rendered string, so a code change starts a new group exactly where the eye sees a new line.
 */
function machineAuditGroups(rows) {
  var list = Array.isArray(rows) ? rows : [];
  var groups = [];
  for (var i = 0; i < list.length; i += 1) {
    var r = list[i] || {};
    var key = String(r.op || '') + '\u0000' + String(r.callerSessionId || '') + '\u0000'
      + (r.ok === true ? 'ok' : 'fail ' + String(r.code || ''));
    var last = groups.length ? groups[groups.length - 1] : null;
    if (last && last.key === key) last.count += 1;
    else groups.push({ key: key, row: r, count: 1 });
  }
  return groups;
}

// ── The collapsed audit section ──────────────────────────────────────────────────────
// The <details> is native, so opening and closing costs no handler; `_machineAuditOpen` only remembers
// which ones were open so a repaint (a WS frame, a refresh) re-opens the same sections.
var _machineAuditOpen = new Set();

/**
 * The summary sentence's fields. Kept apart from the sentence so the failure count can be its
 * own span (the danger colour must cover the count alone), which is why `fails` is returned rather
 * than folded in. `mode` is 'none' | 'cleared' | 'counts'.
 */
function machineAuditSummaryFields(summary, now) {
  var s = summary || null;
  var nowMs = Number(now || 0);
  var lastAt = (s && s.lastAt != null) ? (Number(s.lastAt) || 0) : 0;
  var clearedAt = (s && s.clearedAt != null) ? (Number(s.clearedAt) || 0) : 0;
  var mode = (!s || (!lastAt && !clearedAt)) ? 'none' : ((!lastAt || clearedAt > lastAt) ? 'cleared' : 'counts');
  return {
    mode: mode,
    calls: s ? Math.max(0, Math.round(Number(s.calls24h) || 0)) : 0,
    fails: s ? Math.max(0, Math.round(Number(s.fails24h) || 0)) : 0,
    // The hub's tool-list poll tally (an older hub sends none → 0, and the segment is left out).
    polls: s ? Math.max(0, Math.round(Number(s.polls24h) || 0)) : 0,
    lastAt: lastAt,
    clearedAt: clearedAt,
    now: nowMs,
  };
}

// "1 call" / "N calls" — the copy rule, in one place.
function machineAuditCallsPart(fields) {
  return 'Access log · ' + fields.calls + (fields.calls === 1 ? ' call' : ' calls') + ' in 24 h';
}

/** " · N tool-list checks" ("1 tool-list check"), omitted entirely at zero. */
function machineAuditPollsPart(fields) {
  var polls = Math.round(Number(fields.polls) || 0);
  if (polls <= 0) return '';
  return ' · ' + polls + (polls === 1 ? ' tool-list check' : ' tool-list checks');
}

function machineAuditLastPart(fields) {
  return ' · last ' + machineSpanText((fields.now - fields.lastAt) / 1000) + ' ago';
}

/**
 * The ONE summary sentence — what the collapsed section says without being opened. Order:
 * nothing ever → "no access yet"; a clear newer than the last call → "history cleared <age> ago";
 * otherwise the counts, with the failure count dropped when there were none.
 *
 * The tool-list tally goes right after the call count, so the sentence reads
 * "Access log · 3 calls in 24 h · 100 tool-list checks · last 2m ago".
 */
function machineAuditSummaryText(summary, now) {
  var fields = machineAuditSummaryFields(summary, now);
  if (fields.mode === 'none') return 'Access log · no access yet';
  if (fields.mode === 'cleared') {
    return 'Access log · history cleared ' + machineSpanText((fields.now - fields.clearedAt) / 1000) + ' ago';
  }
  return machineAuditCallsPart(fields) + machineAuditPollsPart(fields)
    + (fields.fails ? ' · ' + fields.fails + ' failed' : '') + machineAuditLastPart(fields);
}

/**
 * The section: a native <details>, collapsed unless `_machineAuditOpen` says this machine's was
 * open, with the newest rows inside and one [Clear history] button below them. `rows` are already
 * fetched and this machine's own; `summary` is the hub's {calls24h, fails24h, lastAt, …, clearedAt}.
 *
 * Rows are grouped first (consecutive equal op/session/verdict → one "× N" line) and the 20-row
 * limit is applied AFTER grouping — the cap is 20 LINES, so 20 identical polls read as one.
 */
function machineAuditSectionHtml(machineId, rows, summary, now, opts) {
  var id = String(machineId || '');
  if (!id) return '';
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var fields = machineAuditSummaryFields(summary, now);
  // The marker rows are the log's own paper trail, never "access"; the list shows calls only.
  var body = machineAuditGroups((Array.isArray(rows) ? rows : [])
    .filter(function (row) { return !row || String(row.op || '') !== 'audit.cleared'; }))
    .slice(0, MACHINES_PAGE_AUDIT_LIMIT)
    .map(function (group) { return machineAuditRowHtml(group.row, Number(now || 0), opts, group.count); }).join('');
  var text = function (value) { return '<span class="' + esc(classes.text) + '">' + esc(value) + '</span>'; };
  // The failure count sits between the call count and "last …", exactly where the sentence puts it —
  // in its own span, so the danger colour never bleeds onto the rest of the line. (The tool-list
  // tally rides the call-count segment, the same place the sentence puts it.)
  var head = fields.mode === 'counts' && fields.fails
    ? text(machineAuditCallsPart(fields) + machineAuditPollsPart(fields) + ' · ')
      + '<span class="' + esc(classes.auditFail) + '">' + esc(fields.fails + ' failed') + '</span>'
      + text(machineAuditLastPart(fields))
    : text(machineAuditSummaryText(summary, now));
  return '<details class="' + esc(classes.auditDetails) + '" data-audit-for="' + esc(id) + '"'
    + (_machineAuditOpen.has(id) ? ' open' : '') + '>'
    + '<summary class="' + esc(classes.auditSummary) + '">' + head + '</summary>'
    + '<div class="' + esc(classes.list) + '">' + body + '</div>'
    + '<button type="button" class="' + esc(classes.btnDanger) + '" data-audit-clear="' + esc(id) + '">'
    + esc(MACHINES_PAGE_CLEAR_LABEL) + '</button>'
    + '</details>';
}

/**
 * The Access block. `data` is already-fetched: { trust, grants, pending, audit, auditSummary, now },
 * all of it filtered to this machine by the caller (or by machineAccessRowsFor below).
 */
function machineAccessBlockHtml(machineId, data, opts) {
  var id = String(machineId || '');
  if (!id) return '';
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var input = data || {};
  var now = Number(input.now || 0);
  // A pending BROWSER ask leads the machine card in its own region above Details — this
  // block keeps trust, grants, the read/exec asks and the log, and never renders the same ask twice.
  var pending = (Array.isArray(input.pending) ? input.pending : [])
    .filter(function (row) { return !hubBridgeIsBrowserAsk(row); })
    .map(function (row) { return machinePendingRowHtml(row, opts); }).join('');
  var grants = (Array.isArray(input.grants) ? input.grants : []).map(function (row) { return machineGrantRowHtml(row, now, opts); }).join('');
  // Backward compatibility: a hub that predates the audit summary sends no summary AND an old client has no rows —
  // that pair renders nothing at all, so the block is exactly the trust select (as it was before the audit section).
  var auditRows = Array.isArray(input.audit) ? input.audit : [];
  var audit = (input.auditSummary === undefined && !auditRows.length)
    ? ''
    : machineAuditSectionHtml(id, auditRows, input.auditSummary, now, opts);
  return '<div class="' + esc(classes.block) + '" data-machine-id="' + esc(id) + '">'
    + '<div class="' + esc(classes.head) + '">' + machineTrustSelectHtml(id, input.trust, opts) + '</div>'
    + (pending ? '<div class="' + esc(classes.list) + '">' + pending + '</div>' : '')
    + (grants ? '<div class="' + esc(classes.list) + '">' + grants + '</div>' : '')
    // The browser's own action, beside the grants it lists.
    + machineBrowserAddHtml(id, opts)
    + audit
    + '</div>';
}

/**
 * The OPEN ASKS of the machine the page is on — the same rows the
 * Access block lists, without the block's trust select, grant rows, add action or audit.
 *
 * This is what THIS machine's own card mounts. Its card deliberately carries no trust select (that
 * policy is per OTHER machine), but an ask recorded for this machine — the door records every ask
 * against the machine that runs it, so in practice all of them — is exactly what the owner has to
 * answer here, and the card's own "N waiting" badge would otherwise lead nowhere.
 *
 * `rows` are already this machine's (the caller filters with `machineAccessRowsFor`); an empty list
 * renders nothing at all, so a card with no asks is byte-identical to the earlier markup. The
 * wrapper carries the block class (`.mpc-access` / `.mp-access`) because the browser card's own CSS is
 * scoped to it on both surfaces.
 */
function machinePendingBlockHtml(rows, opts) {
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var list = (Array.isArray(rows) ? rows : []).filter(function (row) { return !!row; });
  if (!list.length) return '';
  return '<div class="' + esc(classes.block) + ' mpc-self-asks" data-machine-asks="1">'
    + '<div class="' + esc(classes.list) + '">'
    + list.map(function (row) { return machinePendingRowHtml(row, opts); }).join('')
    + '</div></div>';
}

/** One machine's rows. A pair key `a->b` (hub-bridge-access.js relayKey) belongs to its target b. */
function machineAccessRowsFor(rows, machineId) {
  var id = String(machineId || '');
  return (Array.isArray(rows) ? rows : []).filter(function (row) {
    var rid = row ? String(row.machineId || '') : '', at = rid.lastIndexOf('->');
    return !!row && (rid === id || (at !== -1 && rid.slice(at + 2) === id));
  });
}

/** The audit route's query for one machine (the card shows MACHINES_PAGE_AUDIT_LIMIT rows). */
function machineAuditQuery(machineId) {
  return 'machineId=' + encodeURIComponent(String(machineId || '')) + '&limit=' + MACHINES_PAGE_AUDIT_LIMIT;
}

/**
 * Read every member's newest audit rows AND its 24 h summary in one round of reads (never
 * This Mac's own), into the caller's two maps. `fetchAudit(id)` is the surface's own authenticated
 * request (desktop machinesPageJson, phone api) resolving to the route's JSON body or null. One
 * desktop+phone copy, so the two pages cannot drift.
 */
function machineLoadAccessAudits(machines, fetchAudit, audit, summary) {
  var ids = (Array.isArray(machines) ? machines : []).filter(function (m) { return m && m.instanceId; })
    .map(function (m) { return String(m.instanceId); });
  return Promise.all(ids.map(function (id) {
    return Promise.resolve().then(function () { return fetchAudit(id); }).then(function (body) {
      audit[id] = (body && Array.isArray(body.entries)) ? body.entries : [];
      summary[id] = body ? body.summary : undefined;
    }, function () {
      // HANDLE: one machine's history is decoration; its card still renders from the other reads.
      audit[id] = [];
      summary[id] = undefined;
    });
  }));
}

// ── The delegated wiring for the audit section (one bind per document) ─────────────────────
// Each surface calls machineAuditBind ONCE beside its own access listeners, passing its authenticated
// request path and its repaint; the collapsed section's open-tracking and [Clear history] live here.
var MACHINES_PAGE_CLEAR_LABEL = 'Clear history';
var MACHINES_PAGE_CLEAR_CONFIRM = 'Clear the access history for this machine? Its rows are deleted; a "cleared" marker is kept.';
var MACHINE_AUDIT_DETAILS_HOOK = 'details[data-audit-for]';
var MACHINE_AUDIT_CLEAR_HOOK = '[data-audit-clear]';

/**
 * One-time bind per document. `ctx.request(path, init)` is the surface's own authenticated
 * request (desktop machinesPageJson, phone api) and `ctx.onCleared(machineId)` re-reads the audit and
 * repaints. Both listeners are on the capture phase — a control inside a card must never also open the
 * card — and `toggle` does not bubble, which is exactly why capture is what makes it observable here.
 */
function machineAuditBind(doc, ctx) {
  if (!doc || typeof doc.addEventListener !== 'function') return false;
  // The browser card's own two actions ride the SAME one-time bind, so neither surface needs a
  // new call site for them.
  machineBrowserBind(doc, ctx);
  // The page's load-time banner seed runs BEFORE the session panes
  // exist, so an ask that was open then painted nothing until the next frame. Repaint when a pane is
  // added; the page owns the paint and publishes it under its own global, so this stays one binder.
  machineHubBridgeWatchPanes(doc, function () {
    var root = (typeof globalThis !== 'undefined') ? globalThis : null;
    if (root && typeof root.machinesPagePaintHubBridgeBanners === 'function') {
      try {
        return root.machinesPagePaintHubBridgeBanners();
      } catch (error) {
        // HANDLE: reported on the console — a repaint fault never breaks the pane just added.
        if (typeof console !== 'undefined' && console && typeof console.warn === 'function') console.warn('hub-bridge banner repaint failed:', (error && error.message) || error);
        return 0;
      }
    }
    return 0;
  });
  if (doc.__ctmAuditBound) return false;
  doc.__ctmAuditBound = true;
  var request = (ctx && typeof ctx.request === 'function') ? ctx.request : null;
  var onCleared = (ctx && typeof ctx.onCleared === 'function') ? ctx.onCleared : null;
  var onError = (ctx && typeof ctx.onError === 'function') ? ctx.onError : null;
  doc.addEventListener('toggle', function (event) {
    var node = event && event.target;
    if (!node || typeof node.getAttribute !== 'function' || !node.getAttribute('data-audit-for')) return;
    var id = String(node.getAttribute('data-audit-for') || '');
    if (!id) return;
    if (node.open) _machineAuditOpen.add(id);
    else _machineAuditOpen.delete(id);
  }, true);
  doc.addEventListener('click', function (event) {
    var node = event && event.target && typeof event.target.closest === 'function'
      ? event.target.closest(MACHINE_AUDIT_CLEAR_HOOK) : null;
    if (!node || typeof node.getAttribute !== 'function') return;
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    var id = String(node.getAttribute('data-audit-clear') || '');
    if (!id) return;
    var confirmFn = (typeof confirm === 'function') ? confirm : null;
    if (confirmFn && !confirmFn(MACHINES_PAGE_CLEAR_CONFIRM)) return;
    if (!request) return;
    Promise.resolve(request('/api/hub-bridge/audit?machineId=' + encodeURIComponent(id), { method: 'DELETE' }))
      .then(function () { if (onCleared) onCleared(id); })
      .catch(function (error) {
        // HANDLE: the caller owns the report (toast/console); the section is left as it was.
        if (onError) onError(error);
      });
  }, true);
  return true;
}

/**
 * A hub-bridge ask banner is painted into the SESSION's
 * own pane (`.term-container[data-session-id]`), and the page's load-time seed runs BEFORE those panes
 * exist — so an ask that was already open when the page loaded painted nothing until the next frame
 * arrived. This watches for a pane being ADDED and asks the page to repaint its banners.
 *
 * Guarded three ways: ONE observer per document (the flag lives on the document), only installed when the
 * page hands a repaint in, and the callback is wrapped — a repaint fault is reported on the console and
 * never breaks the pane that was just added. A realm without MutationObserver is simply not watched.
 */
function machineHubBridgeWatchPanes(doc, repaint) {
  var d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || typeof d.getElementById !== 'function' || typeof repaint !== 'function') return false;
  if (d.__ctmHubBridgePanesWatched) return false;
  var Observer = (typeof MutationObserver === 'function') ? MutationObserver : null;
  var target = d.getElementById('terminal-area') || d.body;
  if (!Observer || !target) return false;
  d.__ctmHubBridgePanesWatched = true;
  var observer = new Observer(function (records) {
    for (var i = 0; i < records.length; i += 1) {
      var added = (records[i] && records[i].addedNodes) || [];
      for (var j = 0; j < added.length; j += 1) {
        var node = added[j];
        if (!node || node.nodeType !== 1) continue;
        if (String(node.className || '').indexOf('term-container') === -1) continue;
        try {
          repaint();
        } catch (error) {
          // HANDLE: reported on the console — the pane that was just added is never broken by a repaint.
          if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
            console.warn('hub-bridge banner repaint after a pane was created failed:', (error && error.message) || error);
          }
        }
        return; // ONE repaint per batch: the page paints every banner it knows about
      }
    }
  });
  observer.observe(target, { childList: true });
  d.__ctmHubBridgePaneObserver = observer;
  return true;
}

// Publish the ONE namespace global the pages and Node both read. The declarations above are the
// same classic-script top-level ones the file they were split out of carries, so a vm realm sees an
// identical surface; this block only names them.
(function publishMachinePoolHubBridge(root) {
  var api = {
    MACHINES_PAGE_AUDIT_LIMIT: MACHINES_PAGE_AUDIT_LIMIT,
    MACHINES_PAGE_TRUST_VALUES: MACHINES_PAGE_TRUST_VALUES,
    MACHINES_PAGE_TRUST_DEFAULT: MACHINES_PAGE_TRUST_DEFAULT,
    MACHINES_PAGE_GRANT_TTL_SEC: MACHINES_PAGE_GRANT_TTL_SEC,
    HUB_BRIDGE_DENY_LABEL: HUB_BRIDGE_DENY_LABEL,
    HUB_BRIDGE_REVOKE_LABEL: HUB_BRIDGE_REVOKE_LABEL,
    HUB_BRIDGE_ALL_SESSIONS: HUB_BRIDGE_ALL_SESSIONS,
    HUB_BRIDGE_GRANT_GROUPS: HUB_BRIDGE_GRANT_GROUPS,
    HUB_BRIDGE_GRANT_CHOICES: HUB_BRIDGE_GRANT_CHOICES,
    HUB_BRIDGE_BROWSER_SITES_NOTE: HUB_BRIDGE_BROWSER_SITES_NOTE,
    HUB_BRIDGE_ERROR_TEXT: HUB_BRIDGE_ERROR_TEXT,
    hubBridgeErrorText: hubBridgeErrorText,
    HUB_BRIDGE_TIER_VERBS: HUB_BRIDGE_TIER_VERBS,
    HUB_BRIDGE_FULL_HOST_LABEL: HUB_BRIDGE_FULL_HOST_LABEL,
    HUB_BRIDGE_FULL_HOST_DETAIL: HUB_BRIDGE_FULL_HOST_DETAIL,
    hubBridgeFullHostNotice: hubBridgeFullHostNotice,
    HUB_BRIDGE_FOOT_NOTE: HUB_BRIDGE_FOOT_NOTE,
    HUB_BRIDGE_LOCK_SVG: HUB_BRIDGE_LOCK_SVG,
    MACHINE_ACCESS_CLASSES: MACHINE_ACCESS_CLASSES,
    MACHINE_ACCESS_CLASSES_PHONE: MACHINE_ACCESS_CLASSES_PHONE,
    machineAccessClasses: machineAccessClasses,
    machineEscape: machineEscape,
    machineAccessEsc: machineAccessEsc,
    machineSpanText: machineSpanText,
    machineShortId: machineShortId,
    machineEffectiveTrust: machineEffectiveTrust,
    machineTrustOptionsHtml: machineTrustOptionsHtml,
    machineTrustSelectHtml: machineTrustSelectHtml,
    machineTrustAllHtml: machineTrustAllHtml,
    machineGrantRowHtml: machineGrantRowHtml,
    hubBridgeTierVerb: hubBridgeTierVerb,
    hubBridgeMachineName: hubBridgeMachineName,
    hubBridgeGrantTitle: hubBridgeGrantTitle,
    hubBridgeGrantChoicesHtml: hubBridgeGrantChoicesHtml,
    hubBridgeGrantGroupsFor: hubBridgeGrantGroupsFor,
    machinePendingRowHtml: machinePendingRowHtml,
    // The browser grant card, its own two actions, and the Chrome row.
    HUB_BRIDGE_BROWSER_APPROVE_LABEL: HUB_BRIDGE_BROWSER_APPROVE_LABEL,
    HUB_BRIDGE_BROWSER_ADD_LABEL: HUB_BRIDGE_BROWSER_ADD_LABEL,
    HUB_BRIDGE_BROWSER_DEVELOPER_LABEL: HUB_BRIDGE_BROWSER_DEVELOPER_LABEL,
    HUB_BRIDGE_BROWSER_DEVELOPER_WARNING: HUB_BRIDGE_BROWSER_DEVELOPER_WARNING,
    HUB_BRIDGE_BROWSER_TTL_CHOICES: HUB_BRIDGE_BROWSER_TTL_CHOICES,
    HUB_BRIDGE_BROWSER_MODE_CHOICES: HUB_BRIDGE_BROWSER_MODE_CHOICES,
    HUB_BRIDGE_BROWSER_MORE_LABEL: HUB_BRIDGE_BROWSER_MORE_LABEL,
    HUB_BRIDGE_BROWSER_SESSIONS_PATH: HUB_BRIDGE_BROWSER_SESSIONS_PATH,
    HUB_BRIDGE_BROWSER_SESSIONS_LOADING: HUB_BRIDGE_BROWSER_SESSIONS_LOADING,
    HUB_BRIDGE_BROWSER_SESSIONS_NONE: HUB_BRIDGE_BROWSER_SESSIONS_NONE,
    HUB_BRIDGE_BROWSER_ORIGIN_ERROR: HUB_BRIDGE_BROWSER_ORIGIN_ERROR,
    HUB_BRIDGE_BROWSER_SESSION_ERROR: HUB_BRIDGE_BROWSER_SESSION_ERROR,
    HUB_BRIDGE_CHROME_ROW_HOOK: HUB_BRIDGE_CHROME_ROW_HOOK,
    hubBridgeIsBrowserAsk: hubBridgeIsBrowserAsk,
    hubBridgeBrowserVerb: hubBridgeBrowserVerb,
    hubBridgeBrowserHost: hubBridgeBrowserHost,
    hubBridgeBrowserSessionLabel: hubBridgeBrowserSessionLabel,
    hubBridgeBrowserAllowLabel: hubBridgeBrowserAllowLabel,
    hubBridgeBrowserModeFor: hubBridgeBrowserModeFor,
    hubBridgeBrowserOriginError: hubBridgeBrowserOriginError,
    hubBridgeBrowserOriginsError: hubBridgeBrowserOriginsError,
    hubBridgeBrowserTtlSegHtml: hubBridgeBrowserTtlSegHtml,
    hubBridgeBrowserSessionOptionsHtml: hubBridgeBrowserSessionOptionsHtml,
    hubBridgeBrowserSessionsOf: hubBridgeBrowserSessionsOf,
    hubBridgeBrowserGrantError: hubBridgeBrowserGrantError,
    machineBrowserFillSessions: machineBrowserFillSessions,
    hubBridgeBrowserOrigins: hubBridgeBrowserOrigins,
    hubBridgeBrowserOriginInputHtml: hubBridgeBrowserOriginInputHtml,
    hubBridgeBrowserTabsHtml: hubBridgeBrowserTabsHtml,
    machineBrowserPendingRowHtml: machineBrowserPendingRowHtml,
    machineBrowserAddHtml: machineBrowserAddHtml,
    machineBrowserNewCardHtml: machineBrowserNewCardHtml,
    machineBrowserCardValues: machineBrowserCardValues,
    hubBridgeBrowserGrantBody: hubBridgeBrowserGrantBody,
    machineBrowserBind: machineBrowserBind,
    machineChromeRowHtml: machineChromeRowHtml,
    machineChromeRowPendingHtml: machineChromeRowPendingHtml,
    machineChromeRowPaint: machineChromeRowPaint,
    machineChromeDoorPaint: machineChromeDoorPaint,
    machineChromeStatusCached: machineChromeStatusCached,
    machineChromeStatusLoad: machineChromeStatusLoad,
    machineChromeDoorReset: machineChromeDoorReset,
    MACHINE_CHROME_STATUS_PATH: MACHINE_CHROME_STATUS_PATH,
    machineAuditRowHtml: machineAuditRowHtml,
    machineAuditGroups: machineAuditGroups,
    _machineAuditOpen: _machineAuditOpen,
    machineAuditSummaryFields: machineAuditSummaryFields,
    machineAuditCallsPart: machineAuditCallsPart,
    machineAuditPollsPart: machineAuditPollsPart,
    machineAuditLastPart: machineAuditLastPart,
    machineAuditSummaryText: machineAuditSummaryText,
    machineAuditSectionHtml: machineAuditSectionHtml,
    machineAccessBlockHtml: machineAccessBlockHtml,
    machineAccessRowsFor: machineAccessRowsFor,
    machinePendingBlockHtml: machinePendingBlockHtml,
    machineAuditQuery: machineAuditQuery,
    machineLoadAccessAudits: machineLoadAccessAudits,
    MACHINES_PAGE_CLEAR_LABEL: MACHINES_PAGE_CLEAR_LABEL,
    MACHINES_PAGE_CLEAR_CONFIRM: MACHINES_PAGE_CLEAR_CONFIRM,
    MACHINE_AUDIT_DETAILS_HOOK: MACHINE_AUDIT_DETAILS_HOOK,
    MACHINE_AUDIT_CLEAR_HOOK: MACHINE_AUDIT_CLEAR_HOOK,
    machineAuditBind: machineAuditBind,
    machineHubBridgeWatchPanes: machineHubBridgeWatchPanes,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root) root.MachinePoolHubBridge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
