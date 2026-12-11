// public/js/machine-access-shared.js — the client presenters.
//
// ONE semantic home for the newer machine-access surface copy, split out of
// public/js/machine-pool-shared.js when that file reached its 1500-line cap:
//
//   * the Internet-access presenter (the eight states, the last-known summary, the validated Manage
//     link, the "reached from here via" line) — used by the desktop card and the phone card;
//   * the guided pairing copy and form (the steps, the ONE connection-string field, the Advanced trio,
//     Details, the mapped error sentences) — used by the desktop dialog and the phone sheet.
//
// LOAD ORDER (both index files): machine-pool-shared.js FIRST, then this file, then the page. The pool
// module keeps the machine-format helpers this module consumes (its escaper and its relative-age text);
// the dependency is ONE-WAY — the pool module never requires or reads this file — so there is no cycle.
// In Node the helpers come from the pool module's own exports; in a browser or vm realm they are the
// classic-script globals. The local fallbacks exist so a bare `require` of this file still works.
//
// Pure: nothing here touches the DOM, the network, a timer, storage or a clock — every presenter takes
// its `now`, its already-fetched data and its escaper from the caller.

/** A helper owned by public/js/machine-pool-shared.js: module export in Node, global in a page/vm. */
function accessPoolHelper(name) {
  var fromModule = null;
  try {
    if (typeof module === 'object' && module.exports && typeof require === 'function') {
      var mod = require('./machine-pool-shared.js');
      if (mod && typeof mod[name] === 'function') fromModule = mod[name];
    }
  } catch (error) {
    // HANDLED FALLBACK: a page or vm realm has no `require`, and a broken one must not be a hard
    // failure — the classic-script global below is how every realm that HAS the pool module exposes
    // it. The reason is carried out of the catch (rather than swallowed) so the caller still
    // resolves the helper, and `null` here is the same fact the export path produces when the
    // helper is genuinely absent.
    fromModule = null;
  }
  if (fromModule) return fromModule;
  var glob = (typeof globalThis === 'object' && globalThis) ? globalThis[name] : null;
  return typeof glob === 'function' ? glob : null;
}

var _accessEscHelper = null;
var _accessAgoHelper = null;

/** The escaper a presenter uses: the caller's own, else the pool module's, else the local map. */
function accessEscFor(opts) {
  if (opts && typeof opts.esc === 'function') return opts.esc;
  if (_accessEscHelper === null) _accessEscHelper = accessPoolHelper('machineAccessEsc') || false;
  if (_accessEscHelper) return _accessEscHelper(opts);
  return accessEscapeLocal;
}

/** The pool module's relative age text ("just now" / "5m ago" / …), else the same buckets locally. */
function accessAgoText(at, now) {
  if (_accessAgoHelper === null) _accessAgoHelper = accessPoolHelper('machineAgoText') || false;
  if (_accessAgoHelper) return _accessAgoHelper(at, now);
  var ms = typeof at === 'string' && at && !/^\d+$/.test(at) ? Date.parse(at) : Number(at);
  if (!ms || !Number.isFinite(ms)) return 'never seen';
  var seconds = Math.floor(((now == null ? Date.now() : Number(now)) - ms) / 1000);
  if (seconds < 60) return 'just now';
  var minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.floor(hours / 24) + 'd ago';
}

/** The last-resort escaper, byte-identical to the pool module's map. */
function accessEscapeLocal(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

// ── The pairing copy, written once for BOTH surfaces ─────────────────────────────────
// The desktop Add dialog and the phone Add sheet render these exact strings, and the error wording is
// fixed here ("This computer can't reach that machine yet…", "That connection code is invalid
// or has expired…"). One copy, so the two devices say the same thing.

/** Steps shown for the DEFAULT (guided) path: the operator is on the WRONG machine.
 *  The other machine now clicks "Join a pool" and this one types that code, so the steps say so. */
var MACHINES_PAIR_STEPS = [
  'On the OTHER machine, open Machines.',
  'Choose “Join a pool”.',
  'Read the code it shows and type it above.',
];

/** The actionable sentences, keyed by the server's own error code. */
var MACHINES_PAIR_ERROR_TEXT = {
  machine_unreachable: 'This computer can’t reach that machine yet. Set up internet access on it, or use a configured connection in Advanced.',
  machine_identity_mismatch: 'That address answered as a different machine than this row expects. Check the address, or remove the row and pair it again.',
  pairing_code_invalid: 'That connection code is invalid or has expired. Create a new one on the other machine.',
  pairing_string_invalid: 'That connection string could not be read. Copy it again from “Show a code” on the other machine.',
  pairing_offer_limit: 'The other machine is already showing as many codes as it allows. Close one there and try again.',
  pool_member_exists: 'One of these two machines already belongs to a machine pool. Leave that pool on the machine that joined it first.',
  pool_token_invalid: 'The two machines could not agree on a shared secret. Start again from the other machine.',
  rate_limited: 'Too many pairing attempts just now. Wait a moment, then try again.',
  address_required: 'Enter the machine’s address (http://host:port).',
  machine_url_required: 'Enter the machine’s address (http://host:port).',
  machine_manifest_invalid: 'That address answered, but not like a CTM machine. Check the address.',
  invalid_json: 'The pairing request could not be read. Try again.',
  // The two refusals the ONE-code Join form meets.
  machine_join_code_mismatch: 'That code doesn’t match the machine at that address. Check both and try again.',
  join_code_invalid: 'A join code has 12 letters, like BCDF-GHJK-LMNP.',
  // Discovery found nothing on this network — the address is the last resort.
  machine_join_none_nearby: 'Couldn’t find it on this network. Type the address shown on the other machine.',
};

/** The actionable sentence for a server code; the raw code belongs under Details, not in the headline. */
function machinesPairErrorText(code) {
  var key = String(code || '').trim();
  if (!key) return '';
  return MACHINES_PAIR_ERROR_TEXT[key] || 'That connection could not be completed.';
}

/**
 * What "Show a code" must say when this machine has nothing another machine can dial. A
 * loopback-only listener is a real, explainable state — never a code the operator copies and
 * then watches fail, and never a fake address that looks dialable.
 */
function machinesReachNotice(reach) {
  var state = String((reach && reach.state) || '');
  // Only an explicit `setup_required` is a claim. A server that predates this field (or a fixture
  // that does not answer it) says nothing, and nothing would be worse than a warning we cannot back.
  if (state !== 'setup_required') return { setupRequired: false, text: '', fix: '' };
  var reason = String((reach && reach.reason) || '');
  return {
    setupRequired: true,
    text: reason === 'loopback_only'
      ? 'This machine only listens on itself, so no other machine can reach it yet.'
      : 'This machine has no address another machine can reach yet.',
    fix: 'Set up internet access on this machine, then show a code again — or, on the other machine, '
      + 'open Advanced and type the code plus an address you already have configured.',
  };
}

// ── Internet access ─────────────────────────────────────────────────────────────
// ONE semantic presenter for the "can I reach this machine when I am away" fact, on the self card and
// on every remote card, on BOTH surfaces. It is DOM-free: it returns a VIEW (facts + one validated
// link + the words), and machineAccessFactHtml turns a view into the fragment each surface drops into
// its own facts list. Nothing here issues a request, mutates anything or reads a clock: `now` and the
// already-fetched snapshot/row come in from the caller.
//
// This is the rule the states exist for: connector evidence is the ONLY proof of reachability, so
// "unknown" and "stale" are first-class and NOTHING degrades to "Off" — Off is a policy fact
// (`enabled === false`), never an inference from silence.

// The local Access page (public/index.html's hash router: `#setup&tab=access`), and the diagnostics
// page an absent/unsupported plugin points at instead of promising a setup it cannot perform.
var MACHINE_ACCESS_LOCAL_HREF = '#setup&tab=access';
var MACHINE_ACCESS_DIAGNOSTICS_HREF = '#setup&tab=diagnostics';

/**
 * Where the Access page lives for a given shell. Both hrefs above are DESKTOP hash routes: on `/m/` a
 * bare `#setup&tab=…` hits the phone's own deep-link handler, which knows only
 * status|agents|memda|search|more — so the link would silently do nothing. The phone therefore points at
 * the desktop document on the SAME origin; the desktop keeps its hash-only form.
 */
function machineAccessHrefFor(href, scope) {
  var target = String(href || '');
  if (!target) return '';
  return scope === 'phone' ? '/index.html' + target : target;
}

var MACHINE_ACCESS_STATE_LABELS = Object.freeze({
  off: 'Off',
  setup: 'Setup needed',
  enrolled: 'Enabled · setup incomplete',
  connected: 'Enabled · connected',
  stale: 'Enabled · last known state',
  quota: 'Provider quota reached',
  other_instance: 'Another instance owns it',
  unknown: 'Unknown',
});

/** The verbs a probe path can carry (the kinds) in the words the operator reads. */
var MACHINE_ACCESS_PATH_LABELS = Object.freeze({
  local_network: 'Local network',
  configured_forward: 'Configured forward',
  relay: 'Relay',
  reach: 'Your access machine',
  other: 'Configured address',
  unknown: 'an unclassified address',
});

function machineAccessStateLabel(state) {
  return MACHINE_ACCESS_STATE_LABELS[String(state || 'unknown')] || MACHINE_ACCESS_STATE_LABELS.unknown;
}

function machineProbeKindLabel(kind) {
  return MACHINE_ACCESS_PATH_LABELS[String(kind || '')] || MACHINE_ACCESS_PATH_LABELS.unknown;
}

/** A plugin id as the operator reads it: `relay` → `Relay`, `dev-tunnel` → `Dev tunnel`. */
function machineProviderLabel(pluginId) {
  var raw = String(pluginId == null ? '' : pluginId).trim().replace(/[-_]+/g, ' ');
  if (!raw) return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * "Manage link ONLY to a validated target origin, with no credential and no query". The value is
 * the machine row's own dial address; anything that is not a bare http(s) origin — a non-http scheme, a
 * user:password@, a path, a query or a fragment — yields '' so the caller renders NO link at all. The
 * Access page is then reached by its own hash route on that origin.
 */
function machineManageHref(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.indexOf('@') !== -1) return '';            // no credentials in a link we render
  if (raw.indexOf('?') !== -1 || raw.indexOf('#') !== -1) return '';
  var match = /^(https?):\/\/([^/?#\s]+)\/?$/i.exec(raw);
  if (!match) return '';
  var authority = match[2];
  if (!authority || authority.indexOf('@') !== -1) return '';
  return match[1].toLowerCase() + '://' + authority + '/#setup&tab=access';
}

/**
 * The eight states, derived ONLY from policy + connector evidence + the reason the producer named.
 * Order is the contract: an absent/unsupported method can never be "Off", a quota or ownership reason
 * outranks the connector (the connector may still be running while the provider refuses), and an
 * enabled-and-enrolled method whose connector has not confirmed is "setup incomplete" — never Off.
 */
function machineAccessStateOf(method) {
  var m = method && typeof method === 'object' ? method : null;
  var availability = String((m && m.availability) || 'missing');
  if (!m || availability === 'missing' || availability === 'unsupported') return 'unknown';
  var reason = String(m.reason || '');
  if (reason === 'quota_exceeded') return 'quota';
  // `migration_required` says the POLICY is unreadable/needs migration — it is NOT proof that another
  // service owns the connector, so it stays Unknown. Only a named other-instance owner is "Another
  // instance owns it".
  if (m.service === 'other_instance' || reason === 'service_other_instance') return 'other_instance';
  if (m.enabled === false) return 'off';
  // A policy that needs migration is unreadable, so the STATE stays Unknown even when a stale connector
  // record still says `connected` — the operator is never told "connected" on a corrupt policy. The
  // known foreign owner above and the known `off` policy above keep their own labels.
  if (reason === 'migration_required') return 'unknown';
  if (m.enabled !== true) return 'unknown';
  if (m.enrolled !== true) return 'setup';
  var connector = String(m.connector || 'unknown');
  if (connector === 'connected') return 'connected';
  if (connector === 'stale' || reason === 'connector_stale') return 'stale';
  if (connector === 'unknown') return 'unknown';
  return 'enrolled';
}

/** The public address a method advertises, if any — the machine's own claim, never one we build. */
function _machineAccessAddress(method) {
  var m = method || {};
  return String(m.origin || m.providerOrigin || '');
}

/** Join two operator sentences into one note: no doubled spaces, no leading/trailing whitespace. */
function _machineAccessNoteAppend(note, sentence) {
  var text = String(sentence || '').trim();
  if (!text) return String(note || '');
  var base = String(note || '').trim();
  return base ? base + ' ' + text : text;
}

/**
 * A reason the producer named can be actionable even when the STATE itself is Unknown: the operator is
 * told what to check next, and the state label is left exactly as the evidence gives it — an
 * unknown outcome never becomes "Off" just because we have a sentence for it.
 */
function _machineAccessReasonNote(reason) {
  var value = String(reason || '');
  if (value === 'migration_required') return 'Internet access needs migration; check this machine before changing it.';
  if (value === 'enrollment_outcome_unknown') return 'Enrollment may have completed. Check the saved connection before creating another invitation.';
  // The background job points at a file that is no longer there, so it cannot run.
  if (value === 'service_stale_path') return 'The relay service points at a file that no longer exists — reinstall it.';
  return '';
}

/** The self card's view: this machine's own policy + connector, from the local /api/access/status. */
function machineSelfAccessView(method, opts) {
  var options = opts || {};
  var now = Number(options.now) || 0;
  var m = method && typeof method === 'object' ? method : null;
  var availability = String((m && m.availability) || 'missing');
  var provider = machineProviderLabel((m && m.pluginId) || options.providerName || '');
  var view = {
    scope: 'self',
    state: 'unknown',
    // The fact's own <dt> already reads "Internet access", so the label is the STATE alone — never the
    // same words twice in one row.
    label: machineAccessStateLabel('unknown'),
    detail: '',
    timestamp: null,
    timestampText: 'never checked',
    providerName: provider,
    href: '',
    actionLabel: '',
    diagnostics: '',
    note: '',
  };
  // An absent or unsupported plugin is EXPLAINED, and the only offer is diagnostics — never a
  // setup button that would immediately fail. It is this ACCESS METHOD that is unavailable; a tailnet,
  // an SSH forward or another path the operator already runs is not claimed to be impossible.
  if (!m || availability === 'missing' || availability === 'unsupported') {
    view.diagnostics = availability === 'unsupported'
      ? 'This build has no internet-access plugin, so this internet-access method is unavailable here.'
      : 'The internet-access plugin is not installed on this machine, so this internet-access method is unavailable; another network path may still work.';
    view.href = machineAccessHrefFor(MACHINE_ACCESS_DIAGNOSTICS_HREF, options.scope);
    view.actionLabel = 'Check diagnostics';
    return view;
  }
  var state = machineAccessStateOf(m);
  view.state = state;
  view.label = (provider || 'Relay') + ': ' + machineAccessStateLabel(state);
  view.timestamp = Number(m.checkedAt) || null;
  view.timestampText = view.timestamp ? 'checked ' + accessAgoText(view.timestamp, now) : 'never checked';
  view.detail = _machineAccessAddress(m) || '';
  view.href = machineAccessHrefFor(MACHINE_ACCESS_LOCAL_HREF, options.scope);
  view.actionLabel = state === 'off' || state === 'setup' ? 'Set up internet access' : 'Manage access';
  if (state === 'off') view.note = 'Help: Reach this machine when you are away. Optional.';
  if (state === 'quota') view.note = 'The provider is refusing new connections until its quota resets.';
  if (state === 'other_instance') view.note = 'Another instance or service owns this machine’s connector; nothing here will take it over.';
  view.note = _machineAccessNoteAppend(view.note, _machineAccessReasonNote(m.reason));
  // The certificate is a separate fact from the connector — shown when it is known, never guessed.
  if (Number(m.certificateNotAfter)) {
    view.note = (view.note ? view.note + ' ' : '') + 'Certificate valid until ' + new Date(Number(m.certificateNotAfter)).toISOString().slice(0, 10) + '.';
  }
  // A machine that is reached through the coordinator offers no enrollment here —
  // the fact keeps its words, and the coordinator's own card is where remote access is set up.
  if (options.noAction === true) { view.href = ''; view.actionLabel = ''; }
  return view;
}

/**
 * The remote card's view: the LAST-KNOWN safe summary the hub's sweep read, plus the path this hub
 * actually reached that machine over. `access`/`lastProbePath` come from GET /api/machines (the row
 * projection), so rendering a card never issues a request of its own.
 */
function machineRemoteAccessView(machine, opts) {
  var options = opts || {};
  var now = Number(options.now) || 0;
  var row = machine || {};
  var access = row.access && typeof row.access === 'object' ? row.access : null;
  var methods = access && Array.isArray(access.methods) ? access.methods : [];
  var probe = row.lastProbePath && typeof row.lastProbePath === 'object' ? row.lastProbePath : null;
  var view = {
    scope: 'remote',
    state: 'unknown',
    label: machineAccessStateLabel('unknown'),
    detail: '',
    timestamp: access ? (Number(access.checkedAt) || null) : null,
    timestampText: '',
    providerName: '',
    href: '',
    actionLabel: '',
    diagnostics: '',
    note: '',
    probePathText: probe
      ? 'Reached from here via ' + machineProbeKindLabel(probe.kind) + ' · checked ' + accessAgoText(probe.checkedAt, now)
      : '',
  };
  if (!access) {
    // Never read: say so, and do NOT invent a state for it ("Unknown != Dead").
    view.diagnostics = 'This hub has not read that machine’s internet-access state yet.';
    view.timestampText = '';
  } else if (!methods.length) {
    view.label = machineAccessStateLabel('unknown');
    view.timestampText = view.timestamp ? 'last reported ' + accessAgoText(view.timestamp, now) : '';
  } else {
    var chosen = machinePickAccessMethod(methods);
    view.providerName = machineProviderLabel(chosen && chosen.pluginId);
    view.state = access.unknown ? 'unknown' : machineAccessStateOf(chosen);
    view.label = view.providerName
      ? view.providerName + ': ' + machineAccessStateLabel(view.state)
      : machineAccessStateLabel(view.state);
    view.detail = _machineAccessAddress(chosen);
    view.timestampText = view.timestamp ? 'last reported ' + accessAgoText(view.timestamp, now) : '';
    // A stale or never-confirmed read is LABELLED, using the same freshness window the stats use.
    if (access.stale) view.note = 'Not a live reading — this is the last state this hub read.';
    if (String(chosen.reason || '') === 'outbound_only_machine') {
      view.note = 'This machine dials out; it cannot accept a local relay setup.';
    }
    view.note = _machineAccessNoteAppend(view.note, _machineAccessReasonNote(chosen.reason));
  }
  // The action navigates — there is no remote mutator here. A reach-linked row is reached
  // THROUGH this hub's access machine, so it gets a sentence, never a link that would not work.
  // `noAction` is the caller saying this row is NOT the coordinator — the only machine
  // that keeps a public path — so the fact carries no enrollment link at all.
  if (options.noAction === true) return view;
  if (String(row.transport || '') === 'reach') {
    view.note = [(view.note || ''), 'Available through your access machine.'].filter(Boolean).join(' ');
  } else {
    var candidates = [row.url].concat(Array.isArray(row.urls) ? row.urls : []);
    for (var c = 0; c < candidates.length; c += 1) {
      var href = machineManageHref(candidates[c]);
      if (href) { view.href = href; view.actionLabel = 'Manage on that machine'; break; }
    }
  }
  return view;
}

/**
 * The method a card speaks for: an ENABLED one if any (that is the transport actually in play), else
 * the first. Deterministic and order-preserving — the same rule for the self card and a remote row.
 */
function machinePickAccessMethod(methods) {
  var list = Array.isArray(methods) ? methods : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && list[i].enabled === true) return list[i];
  }
  return list[0] || null;
}

/**
 * The fragment reuses the cards' EXISTING fact structure — `<div class="…-fact"><dt>label</dt><dd>…</dd>`
 * inside the card's own facts list — so it inherits the styling both surfaces already ship and adds no
 * class that has no rules behind it. The only new hooks are the two data attributes below.
 */
var MACHINE_NET_CLASSES = Object.freeze({ fact: 'mpc-fact' });

// The phone's card facts live in the same `mp-facts` list, one class prefix apart.
var MACHINE_NET_CLASSES_PHONE = Object.freeze({ fact: 'mp-fact' });

/**
 * CSS SELECTORS a stylesheet can use (none are added by this change — the fact renders correctly with
 * the existing card styles):
 *   desktop  .machine-page-card .mpc-facts .mpc-fact[data-net-scope="self"|"remote"][data-net-state="…"]
 *   phone    .mp-card .mp-facts .mp-fact[data-net-scope="self"|"remote"][data-net-state="…"]
 *   states   off | setup | enrolled | connected | stale | quota | other_instance | unknown
 * The pairing flow is addressed by the ids the shared renderers emit, unchanged per surface:
 *   desktop  #machine-pair-input, #machine-advanced, #machine-pair-code|url|expected,
 *            #machine-add-error, #machine-add-details, #machine-add-confirm
 *   phone    #mp-pair-input, #mp-advanced, #mp-pair-code|url|expected, #mp-add-error,
 *            #mp-add-details, #mp-add-confirm, #mp-add-close
 */

/**
 * The DOM-free fragment: one fact row ("Internet access" + the sentence + the age/path + the ONE
 * link). Everything a view carries is escaped here; `view` comes from machineSelfAccessView /
 * machineRemoteAccessView, so no surface re-derives a state or builds a URL of its own.
 */
function machineAccessFactHtml(view, opts) {
  var esc = accessEscFor(opts);
  var classes = Object.assign({}, MACHINE_NET_CLASSES, (opts && opts.classes) || {});
  var v = view || {};
  var parts = [esc(String(v.label || machineAccessStateLabel('unknown')))];
  if (v.detail) parts.push('<span>' + esc(String(v.detail)) + '</span>');
  if (v.timestampText) parts.push('<span>' + esc(String(v.timestampText)) + '</span>');
  if (v.probePathText) parts.push('<span>' + esc(String(v.probePathText)) + '</span>');
  var link = v.href
    ? '<a href="' + esc(String(v.href)) + '">' + esc(String(v.actionLabel || 'Manage')) + '</a>'
    : '';
  var note = v.note ? '<span data-net-note>' + esc(String(v.note)) + '</span>' : '';
  var diagnostics = v.diagnostics ? '<span data-net-note>' + esc(String(v.diagnostics)) + '</span>' : '';
  return '<div class="' + esc(classes.fact) + '" data-net-state="' + esc(String(v.state || 'unknown')) + '"'
    + ' data-net-scope="' + esc(String(v.scope || 'remote')) + '">'
    + '<dt>Internet access</dt>'
    + '<dd>' + parts.join(' ') + ' ' + link + ' ' + note + ' ' + diagnostics + '</dd>'
    + '</div>';
}

// ── The ONE Add-a-machine
// progress flow ────────────────────────────────────────────────────────────────────────────────────
// Before this, clicking "Add machine" changed nothing until POST /api/machines/pair answered — up to
// ~25 s — and the two surfaces held a hand-written copy of the same flow each (public/js/app/
// machines-page.js, public/m/machines.js). Both are at a frozen line ceiling, so the flow lives here:
// the step list markup, its timers, the poll and the "Stop waiting" exit. A surface injects only its
// transport (`post`/`get`) and its success/error/stop hooks.
//
// Nothing here reads a DOM at load time and nothing schedules work until `machinesPairRun` is called.
var MACHINES_PAIR_STEP_IDS = Object.freeze(['read', 'reach', 'join', 'save', 'announce']);

/** The fixed step vocabulary. `reach` renders "{host}" once a candidate is known. */
var MACHINES_PAIR_STEP_LABELS = Object.freeze({
  read: 'Check the code',
  reach: 'Reach {host}',
  join: 'Hand over the pool key',
  save: 'Save the machine',
  announce: 'Tell the rest of the pool',
});

/** NN/G silence, then seconds, then an honest upper bound — never a bare spinner. */
var ELAPSED_AFTER_MS = 3000;
var ESTIMATE_AFTER_MS = 10000;

/** The toast "Stop waiting" leaves behind. Claiming a cancel would be a lie — the POST runs on. */
var MACHINES_PAIR_STOP_TEXT = 'Still adding in the background — the machine appears here when it’s done.';

var MACHINES_PAIR_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** One step's label: the fixed sentence, with the dialled host in it once the poll knows one. */
function machinesPairStepLabel(id, host) {
  var label = MACHINES_PAIR_STEP_LABELS[String(id || '')] || String(id || '');
  var name = String(host || '');
  return label.replace('{host}', name || 'the machine');
}

/** The reach step's own text — "Reach host (2 of 3)" while the probe loop walks its candidates. */
function machinesPairReachText(step) {
  var total = Number((step && step.total) || 0);
  var index = Number((step && step.index) || 0);
  var label = machinesPairStepLabel('reach', (step && step.host) || '');
  return total > 1 ? label + ' (' + (index || 1) + ' of ' + total + ')' : label;
}

/** The progress container both surfaces mount in the Add form (`{p}-pair-progress`). */
function machinesPairStepsHtml(idPrefix) {
  var p = accessEscapeLocal(String(idPrefix || 'machine'));
  return '<div id="' + p + '-pair-progress" class="machine-pair-progress" hidden aria-busy="false">'
    + '<ol data-pair-steps>'
    + MACHINES_PAIR_STEP_IDS.map(function (step) {
      return '<li data-step="' + step + '" data-step-status="pending">' + accessEscapeLocal(machinesPairStepLabel(step, '')) + '</li>';
    }).join('')
    + '</ol>'
    + '<p data-pair-elapsed class="dim"></p>'
    + '<span class="visually-hidden" role="status" data-pair-status></span>'
    + '</div>';
}

/** The attempt id — a UUID where the browser has one, else 16 chars of [A-Za-z0-9]. */
function machinesPairRandomId() {
  var c = typeof crypto === 'object' && crypto ? crypto : null;
  if (c && typeof c.randomUUID === 'function') return String(c.randomUUID());
  var bytes = null;
  if (c && typeof c.getRandomValues === 'function') {
    try {
      bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
    } catch (error) {
      bytes = null; // HANDLE: a blocked RNG is still a runnable attempt — the fallback below answers
    }
  }
  var out = '';
  for (var i = 0; i < 16; i += 1) {
    var value = bytes ? bytes[i] : Math.floor(Math.random() * 256);
    out += MACHINES_PAIR_ID_ALPHABET.charAt(value % MACHINES_PAIR_ID_ALPHABET.length);
  }
  return out;
}

/** One element of the progress container (a bare `null` for a surface that did not mount it). */
function machinesPairQuery(progress, selector) {
  return progress && typeof progress.querySelector === 'function' ? progress.querySelector(selector) : null;
}

/** Every step row, read once per run — an absent container is an empty list, never a throw. */
function machinesPairStepNodes(progress) {
  if (!progress || typeof progress.querySelectorAll !== 'function') return [];
  try {
    return Array.prototype.slice.call(progress.querySelectorAll('[data-step]'));
  } catch (error) {
    return []; // HANDLE: the paint is decoration; a container without the API is simply unpaintable
  }
}

function machinesPairStepNode(nodes, id) {
  for (var i = 0; i < nodes.length; i += 1) {
    if (nodes[i] && typeof nodes[i].getAttribute === 'function' && nodes[i].getAttribute('data-step') === id) return nodes[i];
  }
  return null;
}

/**
 * Run one pairing attempt from a surface's dialog object. Resolves `true` when the
 * POST settled ok, `false` on a refusal, a transport failure or "Stop waiting". A second call while a
 * run is in flight returns the SAME promise — the double-submit guard (never a second POST).
 *
 * `opts` = { body, post(body, signal), get(attemptId, signal), onSuccess(data), onError(code, status),
 *            onStopWaiting(), onSnapshot(snapshot), now, setTimer, clearTimer, randomId, pollMs }.
 */
function machinesPairRun(dialog, opts) {
  var o = opts || {};
  if (!dialog) return Promise.resolve(false);
  if (dialog.pairRun) return dialog.pairRun;
  var run = machinesPairStart(dialog, o);
  dialog.pairRun = run;
  var release = function () { if (dialog.pairRun === run) dialog.pairRun = null; };
  run.then(release, release);
  return run;
}

/** The run itself (machinesPairRun's body, split out so the in-flight promise is one object). */
function machinesPairStart(dialog, o) {
  var now = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var setTimer = typeof o.setTimer === 'function' ? o.setTimer : function () { return null; };
  var clearTimer = typeof o.clearTimer === 'function' ? o.clearTimer : function () {};
  var randomId = typeof o.randomId === 'function' ? o.randomId : machinesPairRandomId;
  var pollMs = Number(o.pollMs) > 0 ? Number(o.pollMs) : 500;
  var progress = dialog.progress || null;
  var steps = machinesPairStepNodes(progress);
  var elapsedNode = machinesPairQuery(progress, '[data-pair-elapsed]');
  var statusNode = machinesPairQuery(progress, '[data-pair-status]');
  var inputs = [dialog.pairInput, dialog.codeInput, dialog.urlInput, dialog.expectedInput];
  var confirm = dialog.confirm || null;
  var cancel = dialog.cancel || null;
  var confirmText = confirm ? String(confirm.textContent || '') : '';
  var attemptId = String(randomId());
  var startedAt = Number(now());
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var signal = controller ? controller.signal : undefined;
  var pollTimer = null;
  var snapshot = null;
  var announced = '';
  var done = false;
  var stopped = false;

  function paintStep(id, status, text) {
    var node = machinesPairStepNode(steps, id);
    if (!node) return;
    if (typeof node.setAttribute === 'function') node.setAttribute('data-step-status', status);
    if (text) node.textContent = text;
  }

  /** ONE polite announcement per step change — never a stream of repeats. */
  function announce(phase, text) {
    if (!phase || phase === announced) return;
    announced = phase;
    if (statusNode) statusNode.textContent = text;
  }

  /** Silence before 3 s, "N s" after, and the poll's own remaining bound after 10 s. */
  function paintElapsed() {
    if (!elapsedNode) return;
    var elapsed = Math.max(0, Math.round(Number(now()) - startedAt));
    if (elapsed < ELAPSED_AFTER_MS) { elapsedNode.textContent = ''; return; }
    var text = Math.floor(elapsed / 1000) + ' s';
    var remaining = snapshot ? Number(snapshot.remainingBoundMs) : NaN;
    if (elapsed >= ESTIMATE_AFTER_MS && Number.isFinite(remaining) && remaining >= 0) {
      text += ' · can take up to ' + Math.ceil(remaining / 1000) + ' s more';
    }
    elapsedNode.textContent = text;
  }

  /** The poll only PAINTS. A throw, a non-ok, a 404 or a 400 is ignored outright. */
  function paintSnapshot(snap) {
    var list = Array.isArray(snap.steps) ? snap.steps : [];
    list.forEach(function (step) {
      if (!step || !step.id) return;
      paintStep(String(step.id), String(step.status || 'pending'), step.id === 'reach' ? machinesPairReachText(step) : '');
    });
    var phase = String(snap.phase || '');
    if (!phase) {
      for (var i = 0; i < list.length && !phase; i += 1) if (list[i] && list[i].status === 'active') phase = String(list[i].id);
    }
    var here = null;
    for (var j = 0; j < list.length; j += 1) if (list[j] && String(list[j].id) === phase) here = list[j];
    announce(phase, here && here.id === 'reach' ? machinesPairReachText(here) : machinesPairStepLabel(phase, ''));
  }

  function readSnapshot() {
    if (typeof o.get !== 'function' || done || stopped) return;
    var answer = null;
    try {
      answer = o.get(attemptId, signal);
    } catch (error) {
      return; // expected: an old hub's GET is not a reason to stop painting
    }
    Promise.resolve(answer).then(function (result) {
      if (done || stopped) return;
      if (!result || !result.ok || !result.data || typeof result.data !== 'object') return;
      snapshot = result.data;
      paintSnapshot(snapshot);
      // One generic per-snapshot hook. A surface renders anything the shared painter does not
      // (the cloud form's install log) from HERE, so no second transport or poll is needed.
      if (typeof o.onSnapshot === 'function') o.onSnapshot(snapshot);
      paintElapsed();
    }, function () {
      // HANDLE: the POST is the outcome; a dead poll just leaves the last painted step up.
    });
  }

  /** One timer at a time: paint the elapsed text, ask, re-arm. Cleared on every exit path. */
  function tick() {
    pollTimer = null;
    if (done) return;
    paintElapsed();
    readSnapshot();
    if (!done) pollTimer = setTimer(tick, pollMs);
  }

  function finish() {
    done = true;
    if (pollTimer != null) clearTimer(pollTimer);
    pollTimer = null;
    if (dialog.pairStop === stopWaiting) dialog.pairStop = null;
  }

  function resolveRun(value) { finish(); return value; }

  function succeed(result) {
    MACHINES_PAIR_STEP_IDS.forEach(function (id) { paintStep(id, 'done', ''); });
    resolveRun(true);
    if (typeof o.onSuccess === 'function') o.onSuccess(result.data);
    return true;
  }

  function fail(result, status) {
    var failed = 'read';
    var list = snapshot && Array.isArray(snapshot.steps) ? snapshot.steps : [];
    for (var i = 0; i < list.length; i += 1) if (list[i] && list[i].status === 'active') failed = String(list[i].id);
    paintStep(failed, 'failed', '');
    resolveRun(false);
    if (confirm) { confirm.disabled = false; if (typeof confirm.setAttribute === 'function') confirm.setAttribute('aria-busy', 'false'); confirm.textContent = confirmText; }
    inputs.forEach(function (input) { if (input) input.readOnly = false; });
    if (cancel) cancel.textContent = 'Cancel';
    if (progress && typeof progress.setAttribute === 'function') progress.setAttribute('aria-busy', 'false');
    if (typeof o.onError === 'function') o.onError((result && result.data && result.data.error) || null, status);
    return false;
  }

  /** "Stop waiting" — abort both requests, stop polling, close. It never claims a cancel. */
  function stopWaiting() {
    if (done) return;
    stopped = true;
    resolveRun(false);
    if (controller && typeof controller.abort === 'function') controller.abort();
    if (typeof o.onStopWaiting === 'function') o.onStopWaiting();
  }

  if (progress) {
    progress.hidden = false;
    if (typeof progress.setAttribute === 'function') progress.setAttribute('aria-busy', 'true');
  }
  if (confirm) {
    confirm.disabled = true;
    if (typeof confirm.setAttribute === 'function') confirm.setAttribute('aria-busy', 'true');
    confirm.textContent = 'Adding…';
  }
  inputs.forEach(function (input) { if (input) input.readOnly = true; });
  if (cancel) cancel.textContent = 'Stop waiting';
  if (dialog.error) dialog.error.textContent = '';
  if (dialog.details) dialog.details.hidden = true;
  paintStep('read', 'active', '');
  announce('read', machinesPairStepLabel('read', ''));

  dialog.pairStop = stopWaiting;
  if (cancel && typeof cancel.addEventListener === 'function' && !dialog.pairStopBound) {
    dialog.pairStopBound = true;
    cancel.addEventListener('click', function () { if (typeof dialog.pairStop === 'function') dialog.pairStop(); });
  }
  pollTimer = setTimer(tick, pollMs);

  var posted = null;
  try {
    posted = o.post(Object.assign({}, o.body, { attemptId: attemptId }), signal);
  } catch (error) {
    posted = Promise.reject(error);
  }
  return Promise.resolve(posted).then(function (result) {
    if (done || stopped) return false;
    if (!result || !result.ok) return fail(result, (result && result.status) || 0);
    return succeed(result);
  }, function () {
    if (done || stopped) return false;
    return fail(null, 0); // REPORT: a transport failure is the surface's own sentence (onError)
  });
}

/**
 * The guided Add form as ONE renderer. It was written twice — desktop
 * (public/js/app/machines-page.js) and phone (public/m/machines.js) — and the two copies had already
 * drifted (different field sets, different Advanced content). This is the single semantic source: the
 * same steps, the same ONE connection-string field, the same Advanced trio (code, address, expected
 * machine id), the same Details disclosure and the same actions, with **the same element ids modulo a
 * `{idPrefix}`** (`machine-` desktop, `mp-` phone) so each surface's existing lookups keep working.
 *
 * Only class names differ (the two stylesheets are different files); `classes` carries them.
 */
var MACHINE_ADD_FORM_CLASSES = Object.freeze({
  steps: 'machine-pair-steps',
  label: 'machine-modal-label',
  sub: 'machine-modal-sub',
  input: 'machine-modal-input',
  row: 'machine-modal-row',
  preview: 'machine-pair-preview',
  advanced: 'machine-modal-advanced',
  error: 'machine-modal-error',
  details: 'machine-modal-details',
  actions: 'machine-modal-actions',
  btn: 'mpc-btn',
  btnPrimary: 'mpc-btn mpc-primary',
});

var MACHINE_ADD_FORM_CLASSES_PHONE = Object.freeze({
  steps: 'mp-pair-steps',
  label: 'mp-modal-label',
  sub: 'mp-modal-sub',
  input: 'mp-modal-input',
  row: 'mp-modal-row',
  preview: 'mp-pair-preview',
  advanced: 'mp-modal-advanced',
  error: 'mp-modal-error',
  details: 'mp-modal-details',
  actions: 'mp-modal-actions',
  btn: 'mp-btn',
  btnPrimary: 'mp-btn mp-primary',
});

function machinesAddFormClasses(overrides) {
  if (!overrides || typeof overrides !== 'object') return MACHINE_ADD_FORM_CLASSES;
  return Object.assign({}, MACHINE_ADD_FORM_CLASSES, overrides);
}

/** The form body (steps → actions) for one surface. `opts` = { idPrefix, classes, esc }. */
function machinesAddFormHtml(opts) {
  var o = opts || {};
  var esc = accessEscFor(o);
  var c = machinesAddFormClasses(o.classes);
  var p = String(o.idPrefix || 'machine');
  var id = function (suffix) { return p + '-' + suffix; };
  return '<ol class="' + esc(c.steps) + '">'
    + MACHINES_PAIR_STEPS.map(function (step) { return '<li>' + esc(step) + '</li>'; }).join('')
    + '</ol>'
    // The ONE thing this side types is the code the other machine shows. The dashed
    // groups are the code's own shape (12 symbols), and a pasted ctmpair1: string is accepted in the
    // same field — public/js/machine-join-pool.js decides what the typed value means. UI: the whole
    // code+address half is ONE wrapper, so switching to the cloud mode hides it in one move.
    + '<div id="' + esc(id('code-mode')) + '">'
    + '<label class="' + esc(c.label) + '" for="' + esc(id('join-code')) + '">Code shown on the other machine</label>'
    + '<input id="' + esc(id('join-code')) + '" class="' + esc(c.input) + '" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="XXXX-XXXX-XXXX" aria-describedby="' + esc(id('join-hint')) + '" />'
    + '<label class="' + esc(c.label) + '" for="' + esc(id('join-url')) + '">Address shown on the other machine</label>'
    + '<input id="' + esc(id('join-url')) + '" class="' + esc(c.input) + '" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="https://192.168.x.x:3458" aria-describedby="' + esc(id('join-hint')) + '" />'
    + '<p id="' + esc(id('join-hint')) + '" class="' + esc(c.sub) + '">Leave the address empty to find it on this network.</p>'
    // The discovery hint line. One mount; public/js/machine-join-pool.js paints it
    // ("Nearby: <name>" per candidate, plus one quiet line for the discovery state) and never blocks.
    + '<div id="' + esc(id('nearby')) + '" class="' + esc(c.sub) + '" role="status" aria-live="polite"></div>'
    + '</div>'
    // UI: the second mode. The toggle is a plain button so both shells bind it the same way;
    // the cloud body itself is machine-join-pool.js's builder, mounted into `{p}-cloud-mount` on open.
    + '<button type="button" class="' + esc(c.btn) + '" id="' + esc(id('add-cloud')) + '" aria-pressed="false">Add a cloud machine over SSH</button>'
    + '<div id="' + esc(id('cloud-mount')) + '"></div>'
    + '<details id="' + esc(id('advanced')) + '" class="' + esc(c.advanced) + '">'
    + '<summary>Advanced: connection string, or code and address</summary>'
    + '<p class="' + esc(c.sub) + '">For a machine you can already reach — a configured public address, a '
    + 'tunnel, or a row that predates the pool. The address must answer as the expected machine before any '
    + 'credential is exchanged.</p>'
    // The ctmpair1: string is no longer led with — it sits under Advanced beside the code
    // and address form, and stays accepted exactly as before.
    + '<label class="' + esc(c.label) + '" for="' + esc(id('pair-input')) + '">Connection string</label>'
    + '<textarea id="' + esc(id('pair-input')) + '" class="' + esc(c.input) + '" rows="3" spellcheck="false"'
    + ' placeholder="ctmpair1:…" aria-describedby="' + esc(id('pair-preview')) + '"></textarea>'
    + '<div id="' + esc(id('pair-preview')) + '" class="' + esc(c.preview) + '" role="status" aria-live="polite"></div>'
    + '<div class="' + esc(c.row) + '">'
    + '<input id="' + esc(id('pair-code')) + '" class="' + esc(c.input) + '" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="XXXX-XXXX" aria-label="Pairing code" />'
    + '<input id="' + esc(id('pair-url')) + '" class="' + esc(c.input) + '" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="http://host:port" aria-label="Machine address" />'
    + '</div>'
    + '<label class="' + esc(c.label) + '" for="' + esc(id('pair-expected')) + '">Expected machine id</label>'
    + '<input id="' + esc(id('pair-expected')) + '" class="' + esc(c.input) + '" type="text" autocomplete="off" spellcheck="false"'
    + ' placeholder="(optional) the machine id this address must answer with" aria-label="Expected machine id" />'
    + '</details>'
    + '<div id="' + esc(id('add-error')) + '" class="' + esc(c.error) + '" role="status" aria-live="polite"></div>'
    + '<details id="' + esc(id('add-details')) + '" class="' + esc(c.details) + '" hidden>'
    + '<summary>Details</summary><code id="' + esc(id('add-raw')) + '"></code></details>'
    // The step list rides the shared form, between the error/Details block and the actions,
    // so both surfaces mount the same container with the same ids modulo the prefix.
    + machinesPairStepsHtml(p)
    + '<div class="' + esc(c.actions) + '">'
    + '<button type="button" class="' + esc(c.btn) + '" id="' + esc(id('add-cancel')) + '">Cancel</button>'
    + '<button type="button" class="' + esc(c.btnPrimary) + '" id="' + esc(id('add-confirm')) + '" disabled>Add machine</button>'
    + '</div>';
}

/**
 * The whole guided dialog: the surface's own head (a plain title on the desktop, a title + close row on
 * the phone) around the shared form. `variant` picks only the head SHAPE; every field, id suffix and
 * sentence below it is `machinesAddFormHtml`. The phone's close button is `{idPrefix}-add-close`, so it
 * cannot collide with the form's own Cancel action.
 */
function machinesAddDialogHtml(opts) {
  var o = opts || {};
  var esc = accessEscFor(o);
  var p = String(o.idPrefix || 'machine');
  var classes = machinesAddFormClasses(o.classes);
  var title = 'Add a machine';
  var sub = 'On the other machine, click “Join a pool”, then type the code it shows.';
  var head = o.variant === 'phone'
    ? '<div class="model-picker-head"><div><h2 id="' + esc(p) + '-add-title">' + esc(title) + '</h2>'
      + '<p>' + esc(sub) + '</p></div>'
      + '<button type="button" class="model-picker-close" id="' + esc(p) + '-add-close" aria-label="Close">&times;</button></div>'
    : '<h3 id="' + esc(p) + '-add-title">' + esc(title) + '</h3>'
      + '<p class="' + esc(classes.sub) + '">' + esc(sub) + '</p>';
  var body = head + machinesAddFormHtml(o);
  // The dialog SHELL (role/aria and the surface's own dialog class) is part of the shared markup too —
  // one more thing the two surfaces cannot drift on.
  if (!o.wrapper) return body;
  return '<' + o.wrapper + ' role="dialog" aria-modal="true" aria-labelledby="' + esc(p) + '-add-title">'
    + body + '</' + String(o.wrapper).split(/\s+/)[0] + '>';
}

/** The self card's Internet-access fact, straight from GET /api/access/status (one read per poll). */
function machineSelfNetFactHtml(status, opts) {
  var o = opts || {};
  var methods = status && Array.isArray(status.methods) ? status.methods : [];
  // `scope` reaches the VIEW's options too: it decides which document the Access page href points at;
  // `noAction` drops the enrollment link on a machine that does not need one.
  return machineAccessFactHtml(machineSelfAccessView(machinePickAccessMethod(methods), { now: o.now, scope: o.scope, noAction: o.noAction === true }), o);
}

/** A remote card's fact, straight from the /api/machines row — never a request of its own. */
function machineRemoteNetFactHtml(machine, opts) {
  var o = opts || {};
  return machineAccessFactHtml(machineRemoteAccessView(machine || {}, { now: o.now, noAction: o.noAction === true }), o);
}

/**
 * A card's whole fact list: the surface's own facts, then this hub's view of that machine's access.
 * The `typeof` guard is the same idiom the pages use for every optional shared script — a realm that
 * loaded only one of the two client scripts renders the rest of the card instead of throwing.
 */
function machineCardFactsHtml(baseFactsHtml, machine, opts) {
  var base = String(baseFactsHtml == null ? '' : baseFactsHtml);
  return base + (typeof machineRemoteNetFactHtml === 'function' ? machineRemoteNetFactHtml(machine || {}, machineFactsScopeOpts(opts)) : '');
}

/** The self card's fact list, from the ONE /api/access/status read (machineCardFactsHtml's twin). */
function machineSelfCardFactsHtml(baseFactsHtml, status, opts) {
  var base = String(baseFactsHtml == null ? '' : baseFactsHtml);
  return base + (typeof machineSelfNetFactHtml === 'function' ? machineSelfNetFactHtml(status, machineFactsScopeOpts(opts)) : '');
}

/**
 * `{ scope: 'phone' }` is the class-free way for a surface to say which stylesheet it renders into, so
 * a caller never has to name the class maps (which only exist once this file has loaded).
 */
function machineFactsScopeOpts(opts) {
  var o = opts || {};
  if (o.classes || !o.scope) return o;
  return Object.assign({}, o, { classes: o.scope === 'phone' ? MACHINE_NET_CLASSES_PHONE : MACHINE_NET_CLASSES });
}

/**
 * The ONE self status read, tolerant of a hub that predates the route. A refused or throwing
 * client is `null` — "unknown" — never an "Off" the server never said, and never a failed page load.
 */
function machineReadAccessStatus(read) {
  try {
    return Promise.resolve(read()).then(function (payload) { return payload || null; }, function () { return null; });
  } catch (error) {
    return Promise.resolve(null); // HANDLE: an unrelated throw in the caller's client is still "unknown"
  }
}

// ── the Join dialog, shared ──────────────────────────────────────────────────────────────────
// Same reason the Add form is shared: the phone and the desktop render ONE dialog with two class sets.
// The phone's close sits in the head row and the desktop's in a footer action — that is the only
// structural difference, and it is the `variant`, never a second copy of the copy. Renamed
// "Show a code for this machine" to "Join a pool": the dialog is the JOIN step, and the id set
// (`code-value`, `pair-string`, `code-reach`, `code-address`, `code-firewall`) is unchanged so the
// page seams that already fill it keep working.
var MACHINE_SHOW_CODE_CLASSES = Object.freeze({
  sub: 'machine-modal-sub',
  value: 'machine-code-value',
  input: 'machine-modal-input',
  reach: 'machine-code-reach',
  error: 'machine-modal-error',
  advanced: 'machine-modal-advanced',
  actions: 'machine-modal-actions',
  btn: 'mpc-btn',
});

var MACHINE_SHOW_CODE_CLASSES_PHONE = Object.freeze({
  sub: 'mp-modal-sub',
  value: 'mp-code-value',
  input: 'mp-modal-input',
  reach: 'mp-code-reach',
  error: 'mp-modal-error',
  advanced: 'mp-modal-advanced',
  actions: 'mp-modal-actions',
  btn: 'mp-btn',
});

function machineShowCodeClasses(overrides) {
  if (!overrides || typeof overrides !== 'object') return MACHINE_SHOW_CODE_CLASSES;
  return Object.assign({}, MACHINE_SHOW_CODE_CLASSES, overrides);
}

/** The one-line OS-firewall note that rides the server's LAN verdict. */
var MACHINE_SHOW_CODE_FIREWALL_TEXT = 'If this computer asks whether node may accept incoming connections, allow it.';

/**
 * Paint one Show-a-code dialog's two LAN lines from one offer payload.
 * `nodes` is the dialog's `{ address, firewall }` pair (the two nodes machineShowCodeDialogHtml renders);
 * `data` is the /api/machine-pairing/offers body. The SERVER picks the LAN url — `lanAddress` wins and
 * `candidates[0]` is only the fallback for a hub that has not learned the field; the firewall note rides
 * `lanAddress` ALONE (a fallback is not proof the OS prompt appears), and the address is data, so
 * `textContent` only. Both lines are hidden in the markup and stay hidden when there is nothing to say.
 */
function machineShowCodeFillAddress(nodes, data) {
  var n = nodes || {};
  var payload = data || {};
  var lan = String(payload.lanAddress || '');
  var candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  var address = lan || String(candidates[0] || '');
  if (n.address) { n.address.hidden = !address; n.address.textContent = address ? 'Address: ' + address : ''; }
  if (n.firewall) { n.firewall.hidden = !lan; n.firewall.textContent = lan ? MACHINE_SHOW_CODE_FIREWALL_TEXT : ''; }
}

/** The phone's Add sheet: the shared dialog in the phone's shell and class set (ids are `mp-…`). */
function machinesPhoneAddDialogHtml(esc) {
  return machinesAddDialogHtml({
    idPrefix: 'mp',
    variant: 'phone',
    wrapper: 'section class="model-picker-sheet mp-modal"',
    classes: MACHINE_ADD_FORM_CLASSES_PHONE,
    esc: esc,
  });
}

/** The phone's Join sheet (see machinesPhoneAddDialogHtml). */
function machinePhoneShowCodeDialogHtml(esc) {
  return machinesJoinDialogHtml({
    idPrefix: 'mp',
    variant: 'phone',
    wrapper: 'section class="model-picker-sheet mp-modal"',
    classes: MACHINE_SHOW_CODE_CLASSES_PHONE,
    esc: esc,
  });
}

/**
 * The "Join a pool" dialog markup for one surface:
 * `{ idPrefix, variant, wrapper, classes, esc }`. The code is the headline; the connection string
 * sits under a collapsed Advanced; the joined/already-pooled lines and the Leave button start hidden
 * and are painted by public/js/machine-join-pool.js (the ONE flow both surfaces run).
 */
function machinesJoinDialogHtml(opts) {
  var o = opts || {};
  var esc = accessEscFor(o);
  var c = machineShowCodeClasses(o.classes);
  var p = String(o.idPrefix || 'machine');
  var id = function (suffix) { return p + '-' + suffix; };
  var title = 'Join a pool';
  var sub = 'On a machine already in your pool, click “+ Add machine” and type this code.';
  var phone = o.variant === 'phone';
  var head = phone
    ? '<div class="model-picker-head"><div><h2 id="' + esc(id('code-title')) + '">' + esc(title) + '</h2>'
      + '<p>' + esc(sub) + '</p></div>'
      + '<button type="button" class="model-picker-close" id="' + esc(id('code-close')) + '" aria-label="Close">&times;</button></div>'
    : '<h3 id="' + esc(id('code-title')) + '">' + esc(title) + '</h3>'
      + '<p class="' + esc(c.sub) + '">' + esc(sub) + '</p>';
  var body = '<div id="' + esc(id('code-value')) + '" class="' + esc(c.value) + '" role="status" aria-live="polite">…</div>'
    + '<p id="' + esc(id('code-joined')) + '" class="' + esc(c.sub) + '" hidden></p>'
    // The ctmpair1: string is the fallback for a machine nothing can dial — collapsed, never led with.
    + '<details id="' + esc(id('advanced')) + '" class="' + esc(c.advanced) + '">'
    + '<summary>Advanced: connection string</summary>'
    + '<textarea id="' + esc(id('pair-string')) + '" class="' + esc(c.input) + '" rows="4" readonly spellcheck="false" aria-label="Connection string"></textarea>'
    + '</details>'
    + '<div id="' + esc(id('code-reach')) + '" class="' + esc(c.reach) + '" role="status" aria-live="polite" hidden></div>'
    // The advertised LAN address + its firewall note — hidden until machineShowCodeFillAddress fills them.
    + '<div id="' + esc(id('code-address')) + '" class="dim" hidden></div>'
    + '<div id="' + esc(id('code-firewall')) + '" class="dim" hidden></div>'
    + '<button type="button" class="' + esc(c.btn) + '" id="' + esc(id('code-leave')) + '" hidden>Leave pool…</button>'
    + '<div id="' + esc(id('code-error')) + '" class="' + esc(c.error) + '" role="status" aria-live="polite"></div>';
  var footer = phone
    ? ''
    : '<div class="' + esc(c.actions) + '"><button type="button" class="' + esc(c.btn) + '" id="' + esc(id('code-close')) + '">Close</button></div>';
  return '<' + o.wrapper + ' role="dialog" aria-modal="true" aria-labelledby="' + esc(id('code-title')) + '">'
    + head + body + footer + '</' + String(o.wrapper).split(/\s+/)[0] + '>';
}

/** The earlier name — kept because the two page files and their specs call it (one implementation). */
function machineShowCodeDialogHtml(opts) { return machinesJoinDialogHtml(opts); }

// ── Remote access lives on the coordinator card ───────────
// ONE coordinator is the phone's entry point and the ONE machine that needs a public path.
// Everything below reads facts the page ALREADY holds — the rows' own probe path, the
// access-method snapshots the hub already read and the phone plan the page's own phone-access
// module already fetched. Nothing here fetches, polls or reads a clock.
//
// The sentence set is CLOSED: "On your network" / "Through <coordinator> (coordinator)" /
// "Through the relay" / "Not reachable". The kinds are the server's own (lib/machine-access-status.js
// `classifyProbePath`), recorded on the row as `lastProbePath.kind` — this file never re-classifies a
// URL and never dials anything to find out.

/** The two surfaces' class tokens for the lines below (the same pattern as MACHINE_NET_CLASSES). */
var MACHINE_ACCESS_LINE_CLASSES = Object.freeze({
  line: 'mpc-note mpc-remote-access',
  path: 'mpc-remote-path',
  reach: 'mpc-note mpc-reach-path',
  strip: 'mpc-strip',
});
var MACHINE_ACCESS_LINE_CLASSES_PHONE = Object.freeze({
  line: 'mp-note mp-remote-access',
  path: 'mp-remote-path',
  reach: 'mp-note mp-reach-path',
  strip: 'mp-strip',
});

function machineAccessLineClasses(scope) {
  return scope === 'phone' ? MACHINE_ACCESS_LINE_CLASSES_PHONE : MACHINE_ACCESS_LINE_CLASSES;
}

/** A view-model helper: a global in a page or vm realm (machines-view-model.js loads first). */
function machineAccessVmHelper(name) {
  var g = (typeof globalThis === 'object' && globalThis) ? globalThis : null;
  return g && typeof g[name] === 'function' ? g[name] : null;
}

/**
 * A row's owner-facing name through
 * the view model's ONE label ladder — never its id (a bare realm degrades to the row's own name).
 */
function machineAccessRowName(row) {
  var fn = machineAccessVmHelper('machinesVmRowName');
  if (fn) return String(fn(row, '') || '');
  return String((row && (row.displayName || row.hostname)) || '').trim();
}

/**
 * The phone plan the page's own public/js/app/phone-access.js already fetched (its 15 s poll
 * owns the read — this is a LOOKUP, never a second request). A realm without that module, or one that
 * has not answered yet, holds no plan and the strip renders nothing.
 */
function machinePhonePlanFromPage() {
  var g = (typeof globalThis === 'object' && globalThis) ? globalThis : null;
  var plan = g ? g._phoneAccessPlan : null;
  return plan && typeof plan === 'object' ? plan : null;
}

/** The population assignment's coordinator ids (the rule), read off the self hub block. */
function machineCoordinatorIds(facts) {
  var read = machineAccessVmHelper('machinesVmCoordinatorIds');
  var ids = read ? read(facts) : [];
  return Array.isArray(ids) ? ids : [];
}

/** The coordinator's instance id — the FIRST id (readers use the first and ignore the rest). */
function machineCoordinatorId(facts) {
  var ids = machineCoordinatorIds(facts);
  return ids.length ? String(ids[0]) : '';
}

/**
 * The coordinator's display name on this page, or '' when no coordinator is assigned OR its id cannot
 * be resolved. The third argument is '' so an unresolvable id yields '' — the caller's own
 * fallback then reads "the coordinator", never the literal "A machine".
 */
function machineCoordinatorName(facts) {
  var id = machineCoordinatorId(facts);
  if (!id) return '';
  var name = machineAccessVmHelper('machinesVmNameForId');
  return String((name ? name(id, facts, '') : '') || '');
}

/** The probe path the row already carries: `lastProbePath.kind`, '' when the hub has never read one. */
function machineProbeKind(machine) {
  var probe = machine && machine.lastProbePath;
  return probe && typeof probe === 'object' ? String(probe.kind || '') : '';
}

/** Whether the row's own dial address proves an encrypted path (LAN https + pinned cert). */
function machineReachIsEncrypted(machine) {
  var row = machine || {};
  var probe = row.lastProbePath;
  var url = probe && typeof probe === 'object' ? String(probe.url || '') : '';
  if (!url) url = String(row.url || (Array.isArray(row.urls) ? row.urls[0] : '') || '');
  return /^https:/i.test(url);
}

/**
 * How THIS page reaches the machine, in the words. The row's recorded probe kind decides
 *   local_network      a private / link-local / tailnet address answered → "On your network"
 *                      (" — direct, encrypted" when the address was https)
 *   relay              the plugin-declared relay origin answered          → "Through the relay"
 *   reach              a live box-to-box reach link                       → through the coordinator
 *   configured_forward a loopback forward someone configured              → through the coordinator
 *   other              an address the classifier refuses to name; a public path answered, so the
 *                      product's public-path words are used (reported as a known approximation)
 *   (none)             no probe path was ever recorded: the row's own health is all the evidence
 * A row this page cannot reach at all reads "Not reachable".
 */
function machineReachSentence(machine, facts, opts) {
  var o = opts || {};
  var row = machine || {};
  if (o.self === true) return 'On your network';
  var kind = machineProbeKind(row);
  var transport = String(row.transport || '');
  var coordinatorName = machineCoordinatorName(facts) || 'the coordinator';
  var viaCoordinator = 'Through ' + coordinatorName + ' (coordinator)';
  if (kind === 'local_network') return machineReachIsEncrypted(row) ? 'On your network — direct, encrypted' : 'On your network';
  if (kind === 'relay') return 'Through the relay';
  if (kind === 'other') return 'Through the relay';
  if (kind === 'reach' || kind === 'configured_forward' || transport === 'reach') return viaCoordinator;
  return String(row.health || '') === 'reachable' ? viaCoordinator : 'Not reachable';
}

/** The command the owner runs to retire the forward — the SAME verb `ctm-pool route rm`. */
function machineForwardRemoveCommand(machine) {
  var row = machine || {};
  return 'ctm-pool route rm ' + String(row.instanceId || '');
}

/**
 * The Access section's "the ssh forward is no longer needed" line, shown
 * ONLY for a row the hub has reported `forwardUnused` (the row answered over its own LAN https address
 * for 24 h). '' for every other row, so an ordinary card is byte-for-byte what it was.
 *
 * The page REMOVES NOTHING: `Remove` is a `type="button"` that carries the exact command in
 * `data-forward-remove-command` and REVEALS it as selectable `<code>` beside the sentence. No href, no
 * form, no fetch — a click here cannot reach the server even by accident, and the owner's own
 * `ctm-pool route rm <instanceId>` is the only thing that removes the job.
 */
function machineCardForwardRetireLineHtml(machine, facts, opts) {
  var o = opts || {};
  var row = machine || {};
  if (row.forwardUnused !== true) return '';
  var esc = accessEscFor(o);
  var c = machineAccessLineClasses(o.scope);
  var command = machineForwardRemoveCommand(row);
  return '<div class="' + esc(c.line) + '" data-el="' + esc(o.self === true ? 'A19' : 'B27') + '"'
    + ' data-forward-unused="true">'
    + esc('ssh forward no longer needed · Remove it with ')
    + '<code data-forward-remove-command="' + esc(command) + '">' + esc(command) + '</code></div>';
}

/**
 * The line the card shows when the hub reports `lanListenerUnreachable` — this row
 * ADVERTISED a pinned direct LAN address and the url that answered was not it, which on macOS usually
 * means the owner has not allowed incoming connections for node on that machine yet.
 * '' for every other row.
 */
function machineCardLanUnreachableLineHtml(machine, facts, opts) {
  var o = opts || {};
  var row = machine || {};
  if (row.lanListenerUnreachable !== true) return '';
  var esc = accessEscFor(o);
  var c = machineAccessLineClasses(o.scope);
  var name = machineAccessRowName(row) || 'that machine'; // A name, never the id
  return '<div class="' + esc(c.line) + '" data-el="' + esc(o.self === true ? 'A20' : 'B28') + '"'
    + ' data-lan-listener-unreachable="true">'
    + esc('The direct network address of ' + name + ' did not answer — if it is on this network, allow incoming connections for node on it')
    + '</div>';
}

// The phone-origin fleet fact — MACHINE_PHONE_ORIGIN_STALE_MS,
// MACHINE_PHONE_ORIGIN_REASONS, phoneOriginReasonText, phoneOriginCheckedMs, phoneOriginAttribute,
// renderPhoneOriginLine and machinePhoneOriginLineHtml — MOVED to public/js/machine-phone-origin.js
// (this file's own 1500-line split; it loads immediately after this one on both pages and in the
// phone shell's precache list, and reads the two helpers it borrows from this file at CALL time).
// This module re-exports them below, so every caller keeps reaching them through this module.

/**
 * The page strip above the cards.
 *   coordinator + a public URL  → "Phones connect to <coordinator> at <url>"
 *   `coordinator_not_public`    → "Phones can't reach <coordinator> yet — set up remote access on it"
 *   no coordinator, or no plan  → nothing at all.
 * `plan` is the plan the page's phone-access module already fetched; `facts` the page's fleet facts.
 */
function machinesPhoneStripHtml(plan, facts, opts) {
  var o = opts || {};
  var esc = accessEscFor(o);
  var c = machineAccessLineClasses(o.scope);
  var coordinatorId = machineCoordinatorId(facts);
  var p = plan && typeof plan === 'object' ? plan : null;
  if (!coordinatorId || !p) return '';
  var name = machineCoordinatorName(facts) || 'the coordinator'; // The role word, never the id
  var anchor = p.anchor && typeof p.anchor === 'object' ? p.anchor : null;
  var reason = String(p.anchorReason || (anchor && anchor.anchorReason) || '');
  if (reason === 'coordinator_not_public') {
    return '<div class="' + esc(c.strip) + '" data-phone-anchor="coordinator_not_public">'
      + esc('Phones can’t reach ' + name + ' yet — ')
      + '<a href="' + esc(machineAccessHrefFor(MACHINE_ACCESS_LOCAL_HREF, o.scope)) + '">set up remote access on it</a></div>';
  }
  var anchorId = String((anchor && anchor.instanceId) || '');
  if (anchorId !== coordinatorId) return '';
  var url = String((Array.isArray(anchor.publicUrls) && anchor.publicUrls[0]) || '');
  if (!url) return '';
  return '<div class="' + esc(c.strip) + '" data-phone-anchor="coordinator">'
    + esc('Phones connect to ' + name + ' at ') + '<code>' + esc(url) + '</code></div>';
}

// phone-origin fact: the block above moved to public/js/machine-phone-origin.js (this file's own
// split). Its names are re-exported below, so requiring THIS file alone still returns every name the
// callers used. In a page or vm realm the exports object is never built — the new file's classic-script
// globals are those names, which is exactly what happened before the move.
var phoneOriginModule = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { phoneOriginModule = require('./machine-phone-origin.js'); }
  catch (error) { phoneOriginModule = null; /* expected: the split-out phone-origin module missing from a bare harness — its names degrade to undefined, never throw */ }
}

// Node (tests, tooling): the same presenters the page gets as globals. The pool module's helpers are
// resolved through accessPoolHelper above, so requiring THIS file alone is enough.
if (typeof module === 'object' && module.exports) {
  module.exports = {
    MACHINES_PAIR_STEPS: MACHINES_PAIR_STEPS,
    MACHINES_PAIR_ERROR_TEXT: MACHINES_PAIR_ERROR_TEXT,
    machinesPairErrorText: machinesPairErrorText,
    machinesReachNotice: machinesReachNotice,
    MACHINE_ACCESS_LOCAL_HREF: MACHINE_ACCESS_LOCAL_HREF,
    MACHINE_ACCESS_DIAGNOSTICS_HREF: MACHINE_ACCESS_DIAGNOSTICS_HREF,
    machineAccessHrefFor: machineAccessHrefFor,
    MACHINE_ACCESS_STATE_LABELS: MACHINE_ACCESS_STATE_LABELS,
    MACHINE_ACCESS_PATH_LABELS: MACHINE_ACCESS_PATH_LABELS,
    machineAccessStateLabel: machineAccessStateLabel,
    machineProbeKindLabel: machineProbeKindLabel,
    machineProviderLabel: machineProviderLabel,
    machineManageHref: machineManageHref,
    machineAccessStateOf: machineAccessStateOf,
    machineSelfAccessView: machineSelfAccessView,
    machineRemoteAccessView: machineRemoteAccessView,
    machinePickAccessMethod: machinePickAccessMethod,
    MACHINE_NET_CLASSES: MACHINE_NET_CLASSES,
    MACHINE_NET_CLASSES_PHONE: MACHINE_NET_CLASSES_PHONE,
    machineAccessFactHtml: machineAccessFactHtml,
    MACHINE_ADD_FORM_CLASSES: MACHINE_ADD_FORM_CLASSES,
    MACHINE_ADD_FORM_CLASSES_PHONE: MACHINE_ADD_FORM_CLASSES_PHONE,
    machinesAddFormClasses: machinesAddFormClasses,
    machinesAddFormHtml: machinesAddFormHtml,
    machinesAddDialogHtml: machinesAddDialogHtml,
    // The ONE Add-a-machine progress flow both surfaces call — the step list,
    // its labels, the run, and the two thresholds a spec asserts on.
    machinesPairStepsHtml: machinesPairStepsHtml,
    machinesPairStepLabel: machinesPairStepLabel,
    machinesPairRun: machinesPairRun,
    MACHINES_PAIR_STEP_LABELS: MACHINES_PAIR_STEP_LABELS,
    MACHINES_PAIR_STOP_TEXT: MACHINES_PAIR_STOP_TEXT,
    ELAPSED_AFTER_MS: ELAPSED_AFTER_MS,
    ESTIMATE_AFTER_MS: ESTIMATE_AFTER_MS,
    machineSelfNetFactHtml: machineSelfNetFactHtml,
    machineRemoteNetFactHtml: machineRemoteNetFactHtml,
    machineCardFactsHtml: machineCardFactsHtml,
    machineSelfCardFactsHtml: machineSelfCardFactsHtml,
    machineReadAccessStatus: machineReadAccessStatus,
    MACHINE_SHOW_CODE_CLASSES: MACHINE_SHOW_CODE_CLASSES,
    MACHINE_SHOW_CODE_CLASSES_PHONE: MACHINE_SHOW_CODE_CLASSES_PHONE,
    machineShowCodeClasses: machineShowCodeClasses,
    machineShowCodeDialogHtml: machineShowCodeDialogHtml,
    machineShowCodeFillAddress: machineShowCodeFillAddress,
    MACHINE_SHOW_CODE_FIREWALL_TEXT: MACHINE_SHOW_CODE_FIREWALL_TEXT,
    machinesPhoneAddDialogHtml: machinesPhoneAddDialogHtml,
    machinePhoneShowCodeDialogHtml: machinePhoneShowCodeDialogHtml,
    // The coordinator's public paths, the "not needed" line, the
    // path sentence and the page strip — one implementation for both surfaces.
    MACHINE_ACCESS_LINE_CLASSES: MACHINE_ACCESS_LINE_CLASSES,
    MACHINE_ACCESS_LINE_CLASSES_PHONE: MACHINE_ACCESS_LINE_CLASSES_PHONE,
    machinePhonePlanFromPage: machinePhonePlanFromPage,
    machineCoordinatorIds: machineCoordinatorIds,
    machineCoordinatorId: machineCoordinatorId,
    machineCoordinatorName: machineCoordinatorName,
    machineProbeKind: machineProbeKind,
    machineReachSentence: machineReachSentence,
    // The two Access-section lines the hub's own two facts render —
    // "the ssh forward is no longer needed" and "the direct network address did not answer".
    machineForwardRemoveCommand: machineForwardRemoveCommand,
    machineCardForwardRetireLineHtml: machineCardForwardRetireLineHtml,
    machineCardLanUnreachableLineHtml: machineCardLanUnreachableLineHtml,
    // The coordinator card's phone-origin line
    // and the ONE fact renderer + reason words + staleness threshold behind it — re-exported from
    // public/js/machine-phone-origin.js, where the block moved (same names, same object).
    MACHINE_PHONE_ORIGIN_STALE_MS: phoneOriginModule.MACHINE_PHONE_ORIGIN_STALE_MS,
    MACHINE_PHONE_ORIGIN_REASONS: phoneOriginModule.MACHINE_PHONE_ORIGIN_REASONS,
    phoneOriginReasonText: phoneOriginModule.phoneOriginReasonText,
    phoneOriginCheckedMs: phoneOriginModule.phoneOriginCheckedMs,
    phoneOriginAttribute: phoneOriginModule.phoneOriginAttribute,
    renderPhoneOriginLine: phoneOriginModule.renderPhoneOriginLine,
    machinePhoneOriginLineHtml: phoneOriginModule.machinePhoneOriginLineHtml,
    machinesPhoneStripHtml: machinesPhoneStripHtml,
    // The presenters and the class map the split-out public/js/machine-phone-origin.js borrows
    // at call time (it reaches them through this module under Node, and as page globals in a realm).
    accessEscFor: accessEscFor,
    accessAgoText: accessAgoText,
    machineAccessLineClasses: machineAccessLineClasses,
  };
}
// =====================================================================================================
// The pending trio
// folded in VERBATIM from public/js/machines-pending.js — a file that no longer exists — for the same
// byte-pinned reason as the coordinator section in public/js/fleet-settings-view.js: public/index.html,
// public/m/index.html and public/m/sw.js are byte-pinned companions of the browser split manifests
// (tools/split-file/browser-delivery.js BR-COMPANION), so no new <script> tag may be added.
// LOAD-ORDER CHANGE: these three were formerly loaded BEFORE the view model; this file loads AFTER it
// on both pages, so the view model resolves the trio at CALL time (public/js/machines-view-model.js
// machinesVmPendingFn) instead of at load time. The three names stay page globals — the phone app calls
// machinesPaintPending(...) bare — and the section is flat and self-contained.
// =====================================================================================================
// public/js/machines-pending.js —
// The ONE pending count out of the hub
// bridge's raw rows, its repaint signature, and the page paint both pages share.
//
// These three functions used to live in public/js/machines-view-model.js. They were moved out
// VERBATIM (bodies and comments unchanged) into this file so the view model stays under the 1500-line
// cap (packages/ctm/lint/file-size.config.json `maxFileLines`), and nothing else changed: the
// view model reads them back through its own guarded accessor (`machinesVmPendingFn`), and the phone
// app keeps calling `machinesPaintPending(...)` as a bare global.
//
// HOUSE PATTERN: a flat classic script, exactly like public/js/machines-view-model.js — top-level
// declarations, no UMD wrapper. In the browser those declarations ARE the globals. (this
// section now loads AFTER the view model, so its machinesVmText / machinesVmIsRecord stand-ins win the
// page globals; their fallback bodies are byte-identical to the view model's, so behaviour is unchanged.)
//
// Under Node the three names come back through `module.exports`.

// ── the view model's own coercions, resolved the guarded way ────────────────────────────────────
// The trio calls machinesVmText / machinesVmIsRecord, which are the VIEW MODEL's helpers — read, never
// copied. Same guarded shape as the view model's own reads of machine-pool-shared.js: the module
// object under Node, the classic-script globals in the browser.
var machinesPendingVmModule = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { machinesPendingVmModule = require('./machines-view-model.js'); } catch (e) { machinesPendingVmModule = null; /* expected: a bare harness without the view model — the stand-ins below answer */ }
}

function machinesPendingRoot() {
  if (typeof window !== 'undefined' && window) return window;
  if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
  return null;
}

var machinesPendingRootObject = machinesPendingRoot();

/**
 * A view-model coercion by name: the module object first (Node), then the global the classic script
 * declares (browser). The view model is required FROM this module's sibling while it is still loading,
 * so the read is own-property guarded — probing a half-built exports object would warn (and would
 * never find anything anyway).
 */
function machinesPendingVmFn(name) {
  var m = machinesPendingVmModule;
  if (m && Object.prototype.hasOwnProperty.call(m, name) && typeof m[name] === 'function') return m[name];
  var g = machinesPendingRootObject;
  if (g && typeof g[name] === 'function' && g[name] !== machinesPendingSelf(name)) return g[name];
  return null;
}

/** This file's own binding for a coercion name, so a lookup can never return (and recurse into) it. */
function machinesPendingSelf(name) {
  if (name === 'machinesVmText') return machinesVmText;
  if (name === 'machinesVmIsRecord') return machinesVmIsRecord;
  return null;
}

/**
 * The view model's text coercion, through the guarded lookup above. The stand-in is the same
 * coercion for a realm that has this file but not the view model — never a second implementation of
 * anything else.
 */
function machinesVmText(value) {
  var fn = machinesPendingVmFn('machinesVmText');
  return fn ? fn(value) : String(value == null ? '' : value);
}

/** The view model's record test, through the guarded lookup above (same stand-in rule). */
function machinesVmIsRecord(value) {
  var fn = machinesPendingVmFn('machinesVmIsRecord');
  return fn ? fn(value) : (!!value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * The ONE pending count, out of the hub bridge's raw pending rows (both pages read
 * `GET /api/hub-bridge/grants` and keep its `.pending`). Rows without a machineId are not asks
 * against a machine, so they are skipped; a non-array (a bare realm, a failed read) is no asks. A PAIR key (`<caller>-><target>`) counts against its TARGET — the id after the last `->`.
 */
function machinesVmPendingCounts(rows) {
  var counts = {};
  if (!Array.isArray(rows)) return counts;
  for (var i = 0; i < rows.length; i += 1) {
    var id = machinesVmText(rows[i] && rows[i].machineId);
    if (id.lastIndexOf('->') !== -1) id = id.slice(id.lastIndexOf('->') + 2);
    if (!id) continue;
    counts[id] = (Object.prototype.hasOwnProperty.call(counts, id) ? counts[id] : 0) + 1;
  }
  return counts;
}

/** The count map as a stable string, keys sorted — `''` when nothing is pending. A repaint gate. */
function machinesPendingSignature(rows) {
  var counts = machinesVmPendingCounts(rows);
  return Object.keys(counts).sort().map(function (id) { return id + ':' + counts[id]; }).join(',');
}

/**
 * Hand a page surface ({ state, render }) the raw pending rows; repaint its cards only
 * when the per-machine count changed (the Access badge and its forced-open section live in the card
 * shell), else run `remount` — the page's cheaper Access-block-only repaint.
 */
function machinesPaintPending(surface, rows, remount) {
  var st = surface && machinesVmIsRecord(surface.state) ? surface.state : null;
  var changed = !!st && machinesPendingSignature(st.accessPending) !== machinesPendingSignature(rows);
  if (st) st.accessPending = Array.isArray(rows) ? rows : [];
  if (changed && typeof surface.render === 'function') surface.render();
  else if (typeof remount === 'function') remount();
}


// Node: the trio JOINS this host file's own exports (assigned above) — a folded section may never
// replace its host's module.exports — so the view model's guarded
// require('./machine-access-shared.js') finds all three here.
if (typeof module === 'object' && module.exports) {
  module.exports.machinesVmPendingCounts = machinesVmPendingCounts;
  module.exports.machinesPendingSignature = machinesPendingSignature;
  module.exports.machinesPaintPending = machinesPaintPending;
}
